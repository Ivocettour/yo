/**
 * Lectura de recibos de viaje de Uber que llegan por mail.
 *
 * Todo lo de este archivo son funciones puras (no tocan red ni base de datos):
 * reciben un mensaje tal como lo devuelve la API de Gmail y devuelven el gasto
 * que representa, o null si el mail no es un recibo de viaje.
 */

import { parseAmountInput } from "@/lib/utils/money";

export interface GmailHeader {
  name: string;
  value: string;
}

export interface GmailMessagePart {
  mimeType?: string;
  filename?: string;
  headers?: GmailHeader[];
  body?: { data?: string; size?: number };
  parts?: GmailMessagePart[];
}

export interface GmailMessage {
  id: string;
  threadId?: string;
  /** Fecha de recepcion en epoch ms (viene como string en la API). */
  internalDate?: string;
  snippet?: string;
  payload?: GmailMessagePart;
}

/** Metodo de pago sugerido por el recibo; coincide con las `key` de PaymentMethod. */
export type PaymentHint = "cash" | "credit" | "debit" | "mercadopago";

export interface UberReceipt {
  messageId: string;
  /** Monto total del viaje. */
  amount: number;
  /** Momento del mail en epoch ms (se convierte a la zona horaria del usuario al importar). */
  timestamp: number;
  subject: string | null;
  origin: string | null;
  destination: string | null;
  paymentHint: PaymentHint | null;
}

const MAX_REASONABLE_AMOUNT = 10_000_000;

export function getHeader(message: GmailMessage, name: string): string | null {
  const headers = message.payload?.headers ?? [];
  const found = headers.find((h) => h.name.toLowerCase() === name.toLowerCase());
  return found?.value ?? null;
}

function decodeBase64Url(data: string): string {
  try {
    return Buffer.from(data, "base64url").toString("utf8");
  } catch {
    return "";
  }
}

const ENTITIES: Record<string, string> = {
  nbsp: " ",
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  aacute: "á",
  eacute: "é",
  iacute: "í",
  oacute: "ó",
  uacute: "ú",
  ntilde: "ñ",
  uuml: "ü",
  middot: "·",
  hellip: "…",
  mdash: "—",
  ndash: "–",
  bull: "•",
};

export function decodeEntities(text: string): string {
  return text
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => safeFromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec: string) => safeFromCodePoint(Number(dec)))
    .replace(/&([a-z]+);/gi, (match, name: string) => ENTITIES[name.toLowerCase()] ?? match);
}

function safeFromCodePoint(code: number): string {
  if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return "";
  try {
    return String.fromCodePoint(code);
  } catch {
    return "";
  }
}

/** Convierte el HTML del mail en texto plano conservando los saltos de linea utiles. */
export function htmlToText(html: string): string {
  return decodeEntities(
    html
      .replace(/<!--[\s\S]*?-->/g, " ")
      .replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/(p|div|tr|td|th|li|h[1-6]|table)>/gi, "\n")
      .replace(/<[^>]+>/g, " "),
  )
    .replace(/[ \t ]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Texto legible del mensaje: prefiere text/plain y cae a text/html. */
export function extractMessageText(message: GmailMessage): string {
  const plain: string[] = [];
  const html: string[] = [];

  const walk = (part: GmailMessagePart | undefined, depth = 0) => {
    if (!part || depth > 12) return;
    const mime = (part.mimeType ?? "").toLowerCase();
    const data = part.body?.data;
    // Los adjuntos (con filename) no aportan nada al recibo.
    if (data && !part.filename) {
      if (mime.startsWith("text/plain")) plain.push(decodeBase64Url(data));
      else if (mime.startsWith("text/html")) html.push(decodeBase64Url(data));
    }
    for (const child of part.parts ?? []) walk(child, depth + 1);
  };
  walk(message.payload);

  const text = plain.length ? plain.join("\n") : html.length ? htmlToText(html.join("\n")) : "";
  const normalized = text.replace(/\r\n?/g, "\n").trim();
  return normalized || decodeEntities(message.snippet ?? "").trim();
}

/** Mails de Uber que no son viajes y no queremos importar en la categoria Uber. */
function isNonTripEmail(text: string, subject: string): boolean {
  const haystack = `${subject}\n${text}`.toLowerCase();
  // Uber Eats es comida, no transporte: se deja afuera a proposito.
  if (/uber\s*eats|ubereats/.test(haystack)) return true;
  if (/tu pedido|your order|pedido de comida|restaurante|restaurant/.test(haystack)) return true;
  // Promociones, encuestas y avisos sin cargo real.
  if (/califica tu viaje|rate your trip|encuesta|promoci[oó]n exclusiva|cup[oó]n de descuento/.test(haystack)) return true;
  if (/invita a un amigo|invite a friend|restablecer.*contrase|password reset|c[oó]digo de verificaci[oó]n/.test(haystack)) {
    return true;
  }
  return false;
}

/**
 * Busca el total del recibo. Ignora "Subtotal" y toma el primer "Total" con importe.
 * Acepta "Total $8.500,00", "Total: ARS 8.500,00" y el importe en la linea siguiente.
 */
export function findTotalAmount(text: string): number | null {
  const re =
    /(?<![a-záéíóúüñ])(?:total|importe total|monto total|total del viaje|total charged|trip total)\b[^\S\n]*[:\-–]?[^\S\n]*(?:\n[^\S\n]*)?(?:ar\$|us\$|ars|usd|\$)?[^\S\n]*([\d][\d.,]*)/gi;
  for (const match of text.matchAll(re)) {
    const amount = parseAmountInput(match[1]);
    if (amount !== null && amount > 0 && amount <= MAX_REASONABLE_AMOUNT) return amount;
  }
  return null;
}

/** Direcciones de origen y destino: lineas que empiezan con una hora. */
export function findTripAddresses(text: string): { origin: string | null; destination: string | null } {
  const lines = text.split("\n").map((l) => l.trim());
  const found: string[] = [];
  const timeOnly = /^(\d{1,2}:\d{2})\s*(?:[ap]\.?\s?m\.?)?$/i;
  const timeAndText = /^(\d{1,2}:\d{2})\s*(?:[ap]\.?\s?m\.?)?\s*[|·•\-–]?\s*(.+)$/i;

  for (let i = 0; i < lines.length && found.length < 2; i++) {
    const line = lines[i];
    let candidate: string | null = null;
    if (timeOnly.test(line)) {
      candidate = lines[i + 1] ?? null;
    } else {
      const m = line.match(timeAndText);
      if (m) candidate = m[2];
    }
    if (!candidate) continue;
    const address = candidate.trim().replace(/\s{2,}/g, " ");
    // Descartamos importes, titulos y lineas demasiado cortas o largas.
    if (address.length < 5 || address.length > 120) continue;
    if (/^\$|\btotal\b|^\d+[.,]\d{2}$/i.test(address)) continue;
    found.push(address);
  }

  return { origin: found[0] ?? null, destination: found[1] ?? null };
}

export function findPaymentHint(text: string): PaymentHint | null {
  if (/mercado\s*pago/i.test(text)) return "mercadopago";
  if (/\befectivo\b|\bcash\b/i.test(text)) return "cash";
  if (/d[ée]bito|\bdebit\b|maestro/i.test(text)) return "debit";
  if (/visa|mastercard|master\s?card|amex|american express|cr[ée]dito|\bcredit\b|tarjeta/i.test(text)) return "credit";
  return null;
}

/** Devuelve el recibo si el mensaje es un viaje de Uber con importe; si no, null. */
export function parseUberReceipt(message: GmailMessage): UberReceipt | null {
  const from = (getHeader(message, "From") ?? "").toLowerCase();
  if (from && !from.includes("uber")) return null;

  const subject = getHeader(message, "Subject");
  const text = extractMessageText(message);
  if (!text) return null;
  if (isNonTripEmail(text, subject ?? "")) return null;

  const amount = findTotalAmount(text);
  if (amount === null) return null;

  const timestamp = Number(message.internalDate);
  const fallbackDate = Date.parse(getHeader(message, "Date") ?? "");
  const when = Number.isFinite(timestamp) && timestamp > 0 ? timestamp : fallbackDate;
  if (!Number.isFinite(when)) return null;

  const { origin, destination } = findTripAddresses(text);

  return {
    messageId: message.id,
    amount,
    timestamp: when,
    subject,
    origin,
    destination,
    paymentHint: findPaymentHint(text),
  };
}

/** Descripcion que se guarda en el gasto importado. */
export function receiptDescription(receipt: Pick<UberReceipt, "origin" | "destination">): string {
  if (receipt.origin && receipt.destination) return `${receipt.origin} → ${receipt.destination}`;
  if (receipt.destination) return `Viaje a ${receipt.destination}`;
  if (receipt.origin) return `Viaje desde ${receipt.origin}`;
  return "Viaje en Uber";
}
