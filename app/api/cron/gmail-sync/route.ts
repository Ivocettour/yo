import { NextResponse, type NextRequest } from "next/server";
import { revalidatePath } from "next/cache";
import { safeEqual } from "@/lib/crypto";
import { syncAllAutoConnections } from "@/lib/integrations/gmail/sync";

export const dynamic = "force-dynamic";
// La sincronización lee varios mails por cuenta: le damos margen de tiempo.
export const maxDuration = 60;

/**
 * Cron diario (Vercel): importa los recibos de Uber nuevos de todas las cuentas
 * con sincronización automática activada.
 *
 * Se protege con CRON_SECRET: Vercel lo manda en `Authorization: Bearer <secreto>`.
 */
export async function GET(request: NextRequest) {
  const secret = process.env.CRON_SECRET;
  if (!secret) {
    return NextResponse.json({ error: "CRON_SECRET no está configurado." }, { status: 503 });
  }
  const header = request.headers.get("authorization") ?? "";
  const provided = header.startsWith("Bearer ") ? header.slice(7) : "";
  if (!safeEqual(provided, secret)) {
    return NextResponse.json({ error: "No autorizado" }, { status: 401 });
  }

  const summary = await syncAllAutoConnections();
  if (summary.imported > 0) revalidatePath("/", "layout");
  return NextResponse.json({ ok: true, ...summary }, { headers: { "Cache-Control": "no-store" } });
}
