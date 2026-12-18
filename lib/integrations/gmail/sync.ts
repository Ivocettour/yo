import "server-only";
import { prisma } from "@/lib/db";
import { decryptSecret, encryptSecret } from "@/lib/crypto";
import { dateInTimezone, fromDbDate, timeInTimezone, toDbDate, type ISODate } from "@/lib/utils/dates";
import { UBER_CATEGORY_KEY } from "@/lib/utils/stats";
import { buildUberQuery, createGmailApi, GmailAuthError, type GmailApi } from "./api";
import { GoogleTokenError, refreshAccessToken } from "./oauth";
import { parseUberReceipt, receiptDescription, type UberReceipt } from "./uber-parser";

/** Prefijo del `externalId` del gasto; identifica el mensaje de Gmail de origen. */
export const GMAIL_SOURCE = "gmail";
export const externalIdFor = (messageId: string) => `${GMAIL_SOURCE}:${messageId}`;

/** Tope de mensajes que se leen por corrida, para no agotar el tiempo de la funcion. */
const DEFAULT_MAX_MESSAGES = 120;

export interface SyncResult {
  status: "ok" | "reauth" | "error";
  /** Mensajes de Uber leidos en esta corrida. */
  scanned: number;
  /** Gastos nuevos creados. */
  imported: number;
  /** Mensajes que ya estaban importados o que no son recibos de viaje. */
  skipped: number;
  /** Quedaron mensajes sin revisar por el tope de la corrida. */
  hasMore: boolean;
  error?: string;
}

/** La conexion necesita que el usuario vuelva a autorizar el acceso. */
export class GmailReauthRequired extends Error {
  constructor() {
    super("Gmail pide volver a conectar la cuenta.");
    this.name = "GmailReauthRequired";
  }
}

type ConnectionRow = {
  id: string;
  userId: string;
  refreshToken: string;
  accessToken: string | null;
  accessTokenExpiresAt: Date | null;
  syncSince: Date;
  defaultPaymentMethodId: string | null;
};

/**
 * Devuelve un access token valido, renovandolo contra Google si hace falta.
 * Guarda el token renovado cifrado para reutilizarlo en la proxima corrida.
 */
async function getAccessToken(connection: ConnectionRow): Promise<string> {
  const stillValid =
    connection.accessToken && connection.accessTokenExpiresAt && connection.accessTokenExpiresAt.getTime() - Date.now() > 120_000;
  if (stillValid) {
    return decryptSecret(connection.accessToken!);
  }
  try {
    const tokens = await refreshAccessToken(decryptSecret(connection.refreshToken));
    await prisma.gmailConnection.update({
      where: { id: connection.id },
      data: {
        accessToken: encryptSecret(tokens.accessToken),
        accessTokenExpiresAt: tokens.expiresAt,
        ...(tokens.refreshToken ? { refreshToken: encryptSecret(tokens.refreshToken) } : {}),
      },
    });
    return tokens.accessToken;
  } catch (e) {
    if (e instanceof GoogleTokenError && e.needsReconnect) throw new GmailReauthRequired();
    throw e;
  }
}

async function resolveUberCategoryId(userId: string): Promise<string> {
  const existing = await prisma.category.findFirst({ where: { userId, key: UBER_CATEGORY_KEY }, select: { id: true } });
  if (existing) return existing.id;
  const created = await prisma.category.create({
    data: { userId, name: "Uber", key: UBER_CATEGORY_KEY, icon: "🚗", color: "#111827" },
    select: { id: true },
  });
  return created.id;
}

interface PaymentMethodRow {
  id: string;
  key: string | null;
  active: boolean;
}

/** Elige el metodo de pago del gasto: el que sugiere el recibo, el configurado, o uno razonable. */
export function pickPaymentMethodId(
  hint: string | null,
  methods: PaymentMethodRow[],
  defaultPaymentMethodId: string | null,
): string | null {
  const active = methods.filter((m) => m.active);
  if (hint) {
    const match = active.find((m) => m.key === hint);
    if (match) return match.id;
  }
  if (defaultPaymentMethodId && methods.some((m) => m.id === defaultPaymentMethodId)) return defaultPaymentMethodId;
  return active.find((m) => m.key === "other")?.id ?? active[0]?.id ?? methods[0]?.id ?? null;
}

export interface SyncOptions {
  /** Cliente de Gmail ya autenticado; si no se pasa, se resuelve con los tokens guardados. */
  api?: GmailApi;
  maxMessages?: number;
}

/**
 * Lee los recibos de Uber del Gmail conectado y crea los gastos que falten.
 *
 * Es idempotente: cada gasto guarda `externalId = "gmail:<id del mensaje>"`, asi que
 * volver a correr la sincronizacion no duplica nada.
 */
export async function syncGmailForUser(userId: string, options: SyncOptions = {}): Promise<SyncResult> {
  const connection = await prisma.gmailConnection.findUnique({ where: { userId } });
  if (!connection) {
    return { status: "error", scanned: 0, imported: 0, skipped: 0, hasMore: false, error: "No hay una cuenta de Gmail conectada." };
  }
  const user = await prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { timezone: true } });
  const maxMessages = options.maxMessages ?? DEFAULT_MAX_MESSAGES;
  const since = fromDbDate(connection.syncSince);

  const markResult = async (result: SyncResult) => {
    await prisma.gmailConnection.update({
      where: { id: connection.id },
      data: {
        lastSyncAt: new Date(),
        lastSyncStatus: result.status,
        lastSyncError: result.error ?? null,
        lastImportedCount: result.imported,
        totalImportedCount: { increment: result.imported },
      },
    });
    return result;
  };

  let api: GmailApi;
  try {
    api = options.api ?? createGmailApi(await getAccessToken(connection));
  } catch (e) {
    if (e instanceof GmailReauthRequired) {
      return markResult({
        status: "reauth",
        scanned: 0,
        imported: 0,
        skipped: 0,
        hasMore: false,
        error: "Google revocó el permiso. Volvé a conectar tu cuenta de Gmail.",
      });
    }
    return markResult({
      status: "error",
      scanned: 0,
      imported: 0,
      skipped: 0,
      hasMore: false,
      error: e instanceof Error ? e.message : "No se pudo renovar el acceso a Gmail.",
    });
  }

  try {
    // 1. Ids de los mails de Uber desde la fecha configurada.
    const ids: string[] = [];
    let pageToken: string | undefined;
    let hasMore = false;
    do {
      const page = await api.listMessageIds(buildUberQuery(since), pageToken);
      ids.push(...page.ids);
      pageToken = page.nextPageToken;
      if (ids.length >= maxMessages) {
        hasMore = Boolean(pageToken) || ids.length > maxMessages;
        break;
      }
    } while (pageToken);
    const pending = ids.slice(0, maxMessages);

    // 2. Descartamos los que ya estan importados sin pedirlos de nuevo.
    const alreadyImported = new Set(
      (
        await prisma.expense.findMany({
          where: { userId, externalId: { in: pending.map(externalIdFor) } },
          select: { externalId: true },
        })
      ).map((e) => e.externalId!),
    );
    const toFetch = pending.filter((id) => !alreadyImported.has(externalIdFor(id)));
    let skipped = alreadyImported.size;

    // 3. Leemos y parseamos cada recibo.
    const receipts: UberReceipt[] = [];
    for (const id of toFetch) {
      const message = await api.getMessage(id);
      const receipt = parseUberReceipt(message);
      if (receipt) receipts.push(receipt);
      else skipped += 1;
    }

    if (receipts.length === 0) {
      return markResult({ status: "ok", scanned: pending.length, imported: 0, skipped, hasMore });
    }

    // 4. Creamos los gastos en la categoria Uber.
    const [categoryId, paymentMethods] = await Promise.all([
      resolveUberCategoryId(userId),
      prisma.paymentMethod.findMany({ where: { userId }, select: { id: true, key: true, active: true } }),
    ]);

    const rows = [];
    for (const receipt of receipts) {
      const when = new Date(receipt.timestamp);
      const date: ISODate = dateInTimezone(when, user.timezone);
      if (date < since) {
        skipped += 1;
        continue;
      }
      const paymentMethodId = pickPaymentMethodId(receipt.paymentHint, paymentMethods, connection.defaultPaymentMethodId);
      if (!paymentMethodId) {
        skipped += 1;
        continue;
      }
      rows.push({
        userId,
        categoryId,
        paymentMethodId,
        amount: receipt.amount,
        date: toDbDate(date),
        time: timeInTimezone(when, user.timezone),
        description: receiptDescription(receipt).slice(0, 200),
        origin: receipt.origin?.slice(0, 120) ?? null,
        destination: receipt.destination?.slice(0, 120) ?? null,
        notes: receipt.subject ? `Importado de Gmail · ${receipt.subject}`.slice(0, 1000) : "Importado de Gmail",
        source: GMAIL_SOURCE,
        externalId: externalIdFor(receipt.messageId),
      });
    }

    let imported = 0;
    if (rows.length) {
      const created = await prisma.expense.createMany({ data: rows, skipDuplicates: true });
      imported = created.count;
      skipped += rows.length - created.count;
    }

    return markResult({ status: "ok", scanned: pending.length, imported, skipped, hasMore });
  } catch (e) {
    if (e instanceof GmailAuthError || e instanceof GmailReauthRequired) {
      return markResult({
        status: "reauth",
        scanned: 0,
        imported: 0,
        skipped: 0,
        hasMore: false,
        error: "Gmail rechazó el acceso. Volvé a conectar tu cuenta.",
      });
    }
    console.error("[gmail-sync]", e);
    return markResult({
      status: "error",
      scanned: 0,
      imported: 0,
      skipped: 0,
      hasMore: false,
      error: e instanceof Error ? e.message.slice(0, 300) : "Error desconocido al sincronizar.",
    });
  }
}

export interface BulkSyncSummary {
  connections: number;
  imported: number;
  failed: number;
}

/** Sincroniza todas las cuentas con sincronizacion automatica activada (cron diario). */
export async function syncAllAutoConnections(maxMessagesPerUser = 60): Promise<BulkSyncSummary> {
  const connections = await prisma.gmailConnection.findMany({
    where: { autoSync: true },
    select: { userId: true },
  });
  const summary: BulkSyncSummary = { connections: connections.length, imported: 0, failed: 0 };
  for (const { userId } of connections) {
    const result = await syncGmailForUser(userId, { maxMessages: maxMessagesPerUser });
    summary.imported += result.imported;
    if (result.status !== "ok") summary.failed += 1;
  }
  return summary;
}
