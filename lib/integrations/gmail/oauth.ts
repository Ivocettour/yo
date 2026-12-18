import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

/**
 * OAuth con Google para leer Gmail (solo lectura).
 *
 * La app pide el scope `gmail.readonly`, guarda el refresh token cifrado y
 * renueva el access token cuando hace falta.
 */

export const GMAIL_SCOPE = "https://www.googleapis.com/auth/gmail.readonly";
const AUTH_ENDPOINT = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";
const REVOKE_ENDPOINT = "https://oauth2.googleapis.com/revoke";

const STATE_TTL_MS = 10 * 60 * 1000;

export function isGmailConfigured(): boolean {
  return Boolean(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET);
}

function credentials(): { clientId: string; clientSecret: string } {
  const clientId = process.env.GOOGLE_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
  if (!clientId || !clientSecret) {
    throw new Error("Faltan GOOGLE_CLIENT_ID y GOOGLE_CLIENT_SECRET para conectar Gmail.");
  }
  return { clientId, clientSecret };
}

/** URL publica de la app; se usa para armar el redirect_uri registrado en Google. */
export function getAppUrl(requestUrl?: string): string {
  const configured = process.env.APP_URL || process.env.NEXT_PUBLIC_APP_URL;
  if (configured) return configured.replace(/\/$/, "");
  const vercel = process.env.VERCEL_PROJECT_PRODUCTION_URL;
  if (vercel) return `https://${vercel}`;
  if (requestUrl) return new URL(requestUrl).origin;
  return "http://localhost:3000";
}

export function getRedirectUri(requestUrl?: string): string {
  return `${getAppUrl(requestUrl)}/api/integrations/gmail/callback`;
}

// ---------------------------------------------------------------------------
// state firmado (proteccion CSRF del callback)
// ---------------------------------------------------------------------------

function stateSecret(): string {
  const secret = process.env.SESSION_SECRET;
  if (!secret || secret.length < 16) throw new Error("SESSION_SECRET no esta configurado.");
  return secret;
}

export function createOAuthState(userId: string): string {
  const payload = `${userId}.${Date.now()}.${randomBytes(8).toString("hex")}`;
  const signature = createHmac("sha256", stateSecret()).update(payload).digest("base64url");
  return `${Buffer.from(payload).toString("base64url")}.${signature}`;
}

/** Devuelve el userId si el state es valido, no expiro y la firma coincide. */
export function verifyOAuthState(state: string | null): string | null {
  if (!state) return null;
  const [payloadB64, signature] = state.split(".");
  if (!payloadB64 || !signature) return null;
  const payload = Buffer.from(payloadB64, "base64url").toString("utf8");
  const expected = createHmac("sha256", stateSecret()).update(payload).digest("base64url");
  const a = Buffer.from(signature);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  const [userId, issuedAt] = payload.split(".");
  if (!userId || !issuedAt) return null;
  if (Date.now() - Number(issuedAt) > STATE_TTL_MS) return null;
  return userId;
}

// ---------------------------------------------------------------------------
// Intercambio y renovacion de tokens
// ---------------------------------------------------------------------------

export function buildAuthUrl(state: string, requestUrl?: string): string {
  const { clientId } = credentials();
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: getRedirectUri(requestUrl),
    response_type: "code",
    scope: `${GMAIL_SCOPE} https://www.googleapis.com/auth/userinfo.email`,
    // offline + consent para recibir siempre un refresh token.
    access_type: "offline",
    prompt: "consent",
    include_granted_scopes: "true",
    state,
  });
  return `${AUTH_ENDPOINT}?${params.toString()}`;
}

export interface TokenResponse {
  accessToken: string;
  refreshToken: string | null;
  expiresAt: Date;
  scope: string;
}

async function requestToken(body: Record<string, string>): Promise<TokenResponse> {
  const response = await fetch(TOKEN_ENDPOINT, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(body).toString(),
    cache: "no-store",
  });
  const data = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (!response.ok) {
    const code = typeof data.error === "string" ? data.error : `http_${response.status}`;
    throw new GoogleTokenError(code);
  }
  return {
    accessToken: String(data.access_token ?? ""),
    refreshToken: typeof data.refresh_token === "string" ? data.refresh_token : null,
    expiresAt: new Date(Date.now() + Number(data.expires_in ?? 3600) * 1000),
    scope: typeof data.scope === "string" ? data.scope : "",
  };
}

const TOKEN_ERROR_MESSAGES: Record<string, string> = {
  invalid_client: "Las credenciales de Google no son válidas. Revisá GOOGLE_CLIENT_ID y GOOGLE_CLIENT_SECRET.",
  invalid_grant: "Google revocó el permiso. Volvé a conectar tu cuenta de Gmail.",
  unauthorized_client: "La app no tiene permiso para usar esta cuenta. Volvé a conectar tu cuenta de Gmail.",
  invalid_request: "Google rechazó la solicitud de acceso. Probá conectar la cuenta de nuevo.",
};

/** Error de Google al pedir/renovar tokens; `needsReconnect` indica que hay que volver a autorizar. */
export class GoogleTokenError extends Error {
  readonly code: string;
  constructor(code: string) {
    super(TOKEN_ERROR_MESSAGES[code] ?? `Google rechazó la solicitud de token (${code}).`);
    this.name = "GoogleTokenError";
    this.code = code;
  }
  get needsReconnect(): boolean {
    return this.code === "invalid_grant" || this.code === "unauthorized_client";
  }
}

export async function exchangeCodeForTokens(code: string, requestUrl?: string): Promise<TokenResponse> {
  const { clientId, clientSecret } = credentials();
  return requestToken({
    code,
    client_id: clientId,
    client_secret: clientSecret,
    redirect_uri: getRedirectUri(requestUrl),
    grant_type: "authorization_code",
  });
}

export async function refreshAccessToken(refreshToken: string): Promise<TokenResponse> {
  const { clientId, clientSecret } = credentials();
  return requestToken({
    refresh_token: refreshToken,
    client_id: clientId,
    client_secret: clientSecret,
    grant_type: "refresh_token",
  });
}

/** Revoca el permiso en Google (best effort: si falla, igual borramos la conexion local). */
export async function revokeToken(token: string): Promise<void> {
  await fetch(`${REVOKE_ENDPOINT}?token=${encodeURIComponent(token)}`, { method: "POST", cache: "no-store" }).catch(
    () => undefined,
  );
}
