import { NextResponse, type NextRequest } from "next/server";
import { prisma } from "@/lib/db";
import { getCurrentUser } from "@/lib/auth/current-user";
import { encryptSecret } from "@/lib/crypto";
import { createGmailApi } from "@/lib/integrations/gmail/api";
import {
  exchangeCodeForTokens,
  getAppUrl,
  GMAIL_SCOPE,
  isGmailConfigured,
  verifyOAuthState,
} from "@/lib/integrations/gmail/oauth";
import { addMonths, startOfMonth, todayInTimezone, toDbDate } from "@/lib/utils/dates";

export const dynamic = "force-dynamic";

const SETTINGS_PATH = "/configuracion/gmail";

/** Vuelta de Google: canjea el código por tokens y guarda la conexión. */
export async function GET(request: NextRequest) {
  const appUrl = getAppUrl(request.url);
  const back = (params: string) => NextResponse.redirect(new URL(`${SETTINGS_PATH}?${params}`, appUrl));

  const url = new URL(request.url);
  const error = url.searchParams.get("error");
  if (error) return back(`error=${encodeURIComponent(error === "access_denied" ? "permiso-denegado" : error)}`);
  if (!isGmailConfigured()) return back("error=sin-credenciales");

  const code = url.searchParams.get("code");
  const stateUserId = verifyOAuthState(url.searchParams.get("state"));
  const user = await getCurrentUser();
  // El state debe estar firmado por nosotros y pertenecer a la sesión actual.
  if (!code || !stateUserId || !user || user.id !== stateUserId) {
    return back("error=estado-invalido");
  }

  try {
    const tokens = await exchangeCodeForTokens(code, request.url);
    if (!tokens.scope.includes(GMAIL_SCOPE)) return back("error=permiso-insuficiente");
    if (!tokens.refreshToken) {
      // Sin refresh token no podemos sincronizar sin el usuario presente.
      return back("error=sin-refresh-token");
    }

    const email = await createGmailApi(tokens.accessToken)
      .getProfileEmail()
      .catch(() => "");

    // Por defecto importamos desde el primer día del mes pasado: alcanza para el
    // resumen del mes en curso y la comparación con el anterior.
    const today = todayInTimezone(user.timezone);
    const defaultSince = startOfMonth(addMonths(today, -1));

    const existing = await prisma.gmailConnection.findUnique({ where: { userId: user.id }, select: { id: true } });
    const data = {
      email: email || user.email,
      refreshToken: encryptSecret(tokens.refreshToken),
      accessToken: encryptSecret(tokens.accessToken),
      accessTokenExpiresAt: tokens.expiresAt,
      lastSyncStatus: null,
      lastSyncError: null,
    };
    if (existing) {
      await prisma.gmailConnection.update({ where: { id: existing.id }, data });
    } else {
      await prisma.gmailConnection.create({
        data: { userId: user.id, syncSince: toDbDate(defaultSince), ...data },
      });
    }
    return back("conectado=1");
  } catch (e) {
    console.error("[gmail-callback]", e);
    return back("error=no-se-pudo-conectar");
  }
}
