import "server-only";
import { prisma } from "@/lib/db";
import { fromDbDate, parseISO, todayInTimezone, toDbDate, type ISODate } from "@/lib/utils/dates";
import { monthRange } from "@/lib/utils/periods";
import { round2 } from "@/lib/utils/money";
import { UBER_CATEGORY_KEY } from "@/lib/utils/stats";
import { isGmailConfigured } from "@/lib/integrations/gmail/oauth";
import { GMAIL_SOURCE } from "@/lib/integrations/gmail/sync";

export interface GmailState {
  /** La app tiene credenciales de Google cargadas (GOOGLE_CLIENT_ID/SECRET). */
  configured: boolean;
  connection: {
    email: string;
    autoSync: boolean;
    syncSince: ISODate;
    defaultPaymentMethodId: string | null;
    lastSyncAt: string | null;
    lastSyncStatus: string | null;
    lastSyncError: string | null;
    lastImportedCount: number;
    totalImportedCount: number;
  } | null;
  /** Gastos de Uber del mes en curso (importados + cargados a mano). */
  currentMonth: { total: number; count: number; importedCount: number; importedTotal: number; label: ISODate };
}

export async function getGmailState(userId: string, timezone: string): Promise<GmailState> {
  const today = todayInTimezone(timezone);
  const { year, month } = parseISO(today);
  const range = monthRange(year, month);

  const [connection, monthRows] = await Promise.all([
    prisma.gmailConnection.findUnique({ where: { userId } }),
    prisma.expense.findMany({
      where: {
        userId,
        category: { key: UBER_CATEGORY_KEY },
        date: { gte: toDbDate(range.from), lte: toDbDate(range.to) },
      },
      select: { amount: true, source: true },
    }),
  ]);

  let total = 0;
  let importedTotal = 0;
  let importedCount = 0;
  for (const row of monthRows) {
    const amount = Number(row.amount);
    total += amount;
    if (row.source === GMAIL_SOURCE) {
      importedTotal += amount;
      importedCount += 1;
    }
  }

  return {
    configured: isGmailConfigured(),
    connection: connection
      ? {
          email: connection.email,
          autoSync: connection.autoSync,
          syncSince: fromDbDate(connection.syncSince),
          defaultPaymentMethodId: connection.defaultPaymentMethodId,
          lastSyncAt: connection.lastSyncAt?.toISOString() ?? null,
          lastSyncStatus: connection.lastSyncStatus,
          lastSyncError: connection.lastSyncError,
          lastImportedCount: connection.lastImportedCount,
          totalImportedCount: connection.totalImportedCount,
        }
      : null,
    currentMonth: {
      total: round2(total),
      count: monthRows.length,
      importedCount,
      importedTotal: round2(importedTotal),
      label: range.from,
    },
  };
}

/** Resumen corto para el panel de inicio: ultima sincronizacion de Gmail. */
export async function getGmailBadge(userId: string): Promise<{ connected: boolean; lastSyncAt: string | null; needsReauth: boolean } | null> {
  const connection = await prisma.gmailConnection.findUnique({
    where: { userId },
    select: { lastSyncAt: true, lastSyncStatus: true },
  });
  if (!connection) return null;
  return {
    connected: true,
    lastSyncAt: connection.lastSyncAt?.toISOString() ?? null,
    needsReauth: connection.lastSyncStatus === "reauth",
  };
}
