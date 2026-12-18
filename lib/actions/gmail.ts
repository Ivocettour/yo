"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { requireUserForAction } from "@/lib/auth/current-user";
import { decryptSecret } from "@/lib/crypto";
import { revokeToken } from "@/lib/integrations/gmail/oauth";
import { syncGmailForUser, type SyncResult } from "@/lib/integrations/gmail/sync";
import { formDataToObject, isoDateSchema, issuesToFieldErrors } from "@/lib/validation/common";
import { fail, GENERIC_ERROR, UNAUTHORIZED_MESSAGE, type ActionResult } from "./types";

function handleError(e: unknown): ActionResult<never> {
  if (e instanceof Error && e.message === "UNAUTHORIZED") return fail(UNAUTHORIZED_MESSAGE);
  console.error(e);
  return fail(GENERIC_ERROR);
}

/** Mensaje legible del resultado de una sincronizacion (no se exporta: este modulo es "use server"). */
function describeSync(result: SyncResult): string {
  if (result.status !== "ok") return result.error ?? "No se pudo sincronizar con Gmail.";
  if (result.imported === 0) {
    return result.scanned === 0 ? "No hay recibos nuevos de Uber." : "Todo al día: no había viajes nuevos para importar.";
  }
  const base = `Se importaron ${result.imported} viaje${result.imported === 1 ? "" : "s"} de Uber.`;
  return result.hasMore ? `${base} Quedan más recibos: volvé a sincronizar para seguir.` : base;
}

export async function syncGmailNow(): Promise<ActionResult<SyncResult>> {
  try {
    const user = await requireUserForAction();
    const result = await syncGmailForUser(user.id);
    revalidatePath("/", "layout");
    if (result.status !== "ok") return fail(describeSync(result));
    return { ok: true, data: result, message: describeSync(result) };
  } catch (e) {
    return handleError(e);
  }
}

export async function setGmailAutoSync(enabled: boolean): Promise<ActionResult<undefined>> {
  try {
    const user = await requireUserForAction();
    const res = await prisma.gmailConnection.updateMany({ where: { userId: user.id }, data: { autoSync: enabled } });
    if (res.count === 0) return fail("No hay una cuenta de Gmail conectada.");
    revalidatePath("/", "layout");
    return {
      ok: true,
      data: undefined,
      message: enabled ? "Sincronización automática activada." : "Sincronización automática desactivada.",
    };
  } catch (e) {
    return handleError(e);
  }
}

const settingsSchema = z.object({
  syncSince: isoDateSchema,
  defaultPaymentMethodId: z
    .string()
    .trim()
    .optional()
    .transform((v) => (v ? v : null)),
});

export async function updateGmailSettings(_prev: unknown, formData: FormData): Promise<ActionResult<undefined>> {
  try {
    const user = await requireUserForAction();
    const parsed = settingsSchema.safeParse(formDataToObject(formData));
    if (!parsed.success) return fail("Revisá los campos.", issuesToFieldErrors(parsed.error));
    const { syncSince, defaultPaymentMethodId } = parsed.data;
    if (defaultPaymentMethodId) {
      const method = await prisma.paymentMethod.findFirst({
        where: { id: defaultPaymentMethodId, userId: user.id },
        select: { id: true },
      });
      if (!method) return fail("Elegí un método de pago válido.", { defaultPaymentMethodId: "Método inválido." });
    }
    const res = await prisma.gmailConnection.updateMany({
      where: { userId: user.id },
      data: { syncSince: new Date(`${syncSince}T00:00:00.000Z`), defaultPaymentMethodId },
    });
    if (res.count === 0) return fail("No hay una cuenta de Gmail conectada.");
    revalidatePath("/", "layout");
    return { ok: true, data: undefined, message: "Preferencias guardadas." };
  } catch (e) {
    return handleError(e);
  }
}

/**
 * Desconecta la cuenta: revoca el permiso en Google y borra los tokens.
 * Los gastos ya importados se conservan (son gastos reales).
 */
export async function disconnectGmail(): Promise<ActionResult<undefined>> {
  try {
    const user = await requireUserForAction();
    const connection = await prisma.gmailConnection.findUnique({ where: { userId: user.id } });
    if (!connection) return fail("No hay una cuenta de Gmail conectada.");
    try {
      await revokeToken(decryptSecret(connection.refreshToken));
    } catch {
      // Si Google no responde igual borramos la conexion local.
    }
    await prisma.gmailConnection.delete({ where: { id: connection.id } });
    revalidatePath("/", "layout");
    return { ok: true, data: undefined, message: "Cuenta de Gmail desconectada." };
  } catch (e) {
    return handleError(e);
  }
}
