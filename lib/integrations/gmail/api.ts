import type { GmailMessage } from "./uber-parser";

/** Cliente minimo de la API de Gmail (solo lo que necesitamos para leer recibos). */
export interface GmailApi {
  listMessageIds(query: string, pageToken?: string): Promise<{ ids: string[]; nextPageToken?: string }>;
  getMessage(id: string): Promise<GmailMessage>;
  getProfileEmail(): Promise<string>;
}

const BASE = "https://gmail.googleapis.com/gmail/v1/users/me";

/** El access token caduco o se revoco el permiso: hay que renovar o reconectar. */
export class GmailAuthError extends Error {
  constructor(message = "Gmail rechazó el token de acceso.") {
    super(message);
    this.name = "GmailAuthError";
  }
}

export class GmailApiError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "GmailApiError";
    this.status = status;
  }
}

async function request<T>(url: string, accessToken: string, attempt = 0): Promise<T> {
  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${accessToken}` },
    cache: "no-store",
  });
  if (response.status === 401 || response.status === 403) {
    throw new GmailAuthError();
  }
  if ((response.status === 429 || response.status >= 500) && attempt < 2) {
    // Backoff corto ante limite de cuota o error temporal.
    await new Promise((resolve) => setTimeout(resolve, 400 * (attempt + 1)));
    return request<T>(url, accessToken, attempt + 1);
  }
  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw new GmailApiError(response.status, `Gmail respondio ${response.status}: ${body.slice(0, 200)}`);
  }
  return (await response.json()) as T;
}

export function createGmailApi(accessToken: string): GmailApi {
  return {
    async listMessageIds(query, pageToken) {
      const params = new URLSearchParams({ q: query, maxResults: "100" });
      if (pageToken) params.set("pageToken", pageToken);
      const data = await request<{ messages?: { id: string }[]; nextPageToken?: string }>(
        `${BASE}/messages?${params.toString()}`,
        accessToken,
      );
      return { ids: (data.messages ?? []).map((m) => m.id), nextPageToken: data.nextPageToken };
    },
    async getMessage(id) {
      return request<GmailMessage>(`${BASE}/messages/${encodeURIComponent(id)}?format=full`, accessToken);
    },
    async getProfileEmail() {
      const data = await request<{ emailAddress?: string }>(`${BASE}/profile`, accessToken);
      return data.emailAddress ?? "";
    },
  };
}

/** Consulta de Gmail para traer los mails de Uber desde una fecha (formato YYYY/MM/DD). */
export function buildUberQuery(sinceISODate: string): string {
  const [year, month, day] = sinceISODate.split("-");
  return `from:uber.com after:${year}/${month}/${day}`;
}
