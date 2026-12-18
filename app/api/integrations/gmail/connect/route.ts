import { NextResponse, type NextRequest } from "next/server";
import { getCurrentUser } from "@/lib/auth/current-user";
import { buildAuthUrl, createOAuthState, getAppUrl, isGmailConfigured } from "@/lib/integrations/gmail/oauth";

export const dynamic = "force-dynamic";

/** Inicia el flujo de OAuth con Google para leer los recibos de Uber en Gmail. */
export async function GET(request: NextRequest) {
  const user = await getCurrentUser();
  const appUrl = getAppUrl(request.url);
  if (!user) {
    return NextResponse.redirect(new URL("/login?next=/configuracion/gmail", appUrl));
  }
  if (!isGmailConfigured()) {
    return NextResponse.redirect(new URL("/configuracion/gmail?error=sin-credenciales", appUrl));
  }
  const state = createOAuthState(user.id);
  return NextResponse.redirect(buildAuthUrl(state, request.url));
}
