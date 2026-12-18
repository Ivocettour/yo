import { createHmac } from "node:crypto";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  buildAuthUrl,
  createOAuthState,
  getAppUrl,
  getRedirectUri,
  GMAIL_SCOPE,
  GoogleTokenError,
  isGmailConfigured,
  verifyOAuthState,
} from "@/lib/integrations/gmail/oauth";
import { buildUberQuery } from "@/lib/integrations/gmail/api";

beforeAll(() => {
  process.env.SESSION_SECRET ??= "test-secret-test-secret-test-secret";
});

const originalEnv = { ...process.env };
afterEach(() => {
  process.env.GOOGLE_CLIENT_ID = originalEnv.GOOGLE_CLIENT_ID;
  process.env.GOOGLE_CLIENT_SECRET = originalEnv.GOOGLE_CLIENT_SECRET;
  process.env.APP_URL = originalEnv.APP_URL;
});

describe("state de OAuth", () => {
  it("vuelve a dar el userId que firmo", () => {
    const state = createOAuthState("user-123");
    expect(verifyOAuthState(state)).toBe("user-123");
  });
  it("rechaza un state alterado, vacio o de otra firma", () => {
    const state = createOAuthState("user-123");
    const [payload] = state.split(".");
    expect(verifyOAuthState(`${payload}.firma-falsa`)).toBeNull();
    expect(verifyOAuthState(null)).toBeNull();
    expect(verifyOAuthState("cualquier-cosa")).toBeNull();
  });
  it("rechaza un state vencido", () => {
    const expired = Buffer.from(`user-123.${Date.now() - 11 * 60 * 1000}.abcd`).toString("base64url");
    // Firmado correctamente pero viejo: se arma a mano con el mismo secreto.
    const payload = Buffer.from(expired, "base64url").toString("utf8");
    const signature = createHmac("sha256", process.env.SESSION_SECRET!).update(payload).digest("base64url");
    expect(verifyOAuthState(`${expired}.${signature}`)).toBeNull();
  });
});

describe("configuracion y URLs", () => {
  it("detecta si hay credenciales cargadas", () => {
    process.env.GOOGLE_CLIENT_ID = "";
    process.env.GOOGLE_CLIENT_SECRET = "";
    expect(isGmailConfigured()).toBe(false);
    process.env.GOOGLE_CLIENT_ID = "abc.apps.googleusercontent.com";
    process.env.GOOGLE_CLIENT_SECRET = "secreto";
    expect(isGmailConfigured()).toBe(true);
  });

  it("arma el redirect_uri a partir de APP_URL", () => {
    process.env.APP_URL = "https://gastos.vercel.app/";
    expect(getAppUrl()).toBe("https://gastos.vercel.app");
    expect(getRedirectUri()).toBe("https://gastos.vercel.app/api/integrations/gmail/callback");
  });

  it("arma la URL de autorizacion con scope de solo lectura y refresh token", () => {
    process.env.GOOGLE_CLIENT_ID = "abc.apps.googleusercontent.com";
    process.env.GOOGLE_CLIENT_SECRET = "secreto";
    process.env.APP_URL = "https://gastos.vercel.app";
    const url = new URL(buildAuthUrl("el-state"));
    expect(url.origin + url.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    expect(url.searchParams.get("scope")).toContain(GMAIL_SCOPE);
    expect(url.searchParams.get("access_type")).toBe("offline");
    expect(url.searchParams.get("prompt")).toBe("consent");
    expect(url.searchParams.get("state")).toBe("el-state");
    expect(url.searchParams.get("redirect_uri")).toBe("https://gastos.vercel.app/api/integrations/gmail/callback");
  });

  it("explica los errores de Google en castellano", () => {
    expect(new GoogleTokenError("invalid_client").message).toMatch(/credenciales de Google/i);
    expect(new GoogleTokenError("invalid_grant").needsReconnect).toBe(true);
    expect(new GoogleTokenError("rate_limited").needsReconnect).toBe(false);
  });
});

describe("consulta de Gmail", () => {
  it("busca solo mails de Uber desde la fecha configurada", () => {
    expect(buildUberQuery("2026-12-01")).toBe("from:uber.com after:2026/12/01");
  });
});
