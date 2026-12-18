import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from "node:crypto";

/**
 * Cifrado simetrico para secretos que guardamos en la base (tokens de Gmail).
 * AES-256-GCM con clave derivada de ENCRYPTION_KEY (o SESSION_SECRET como respaldo).
 *
 * Formato: "v1.<iv base64url>.<tag base64url>.<ciphertext base64url>".
 */

const VERSION = "v1";
const IV_BYTES = 12;

function getKey(): Buffer {
  const secret = process.env.ENCRYPTION_KEY || process.env.SESSION_SECRET;
  if (!secret || secret.length < 16) {
    throw new Error("Falta ENCRYPTION_KEY o SESSION_SECRET (minimo 16 caracteres) para cifrar tokens.");
  }
  // sha256 del secreto + sal fija: deriva 32 bytes estables sin depender de parametros de scrypt.
  return createHash("sha256").update(`gastos:token-encryption:${secret}`).digest();
}

export function encryptSecret(plain: string): string {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", getKey(), iv);
  const ciphertext = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [VERSION, iv.toString("base64url"), tag.toString("base64url"), ciphertext.toString("base64url")].join(".");
}

export function decryptSecret(payload: string): string {
  const parts = payload.split(".");
  if (parts.length !== 4 || parts[0] !== VERSION) {
    throw new Error("Secreto cifrado con un formato desconocido.");
  }
  const [, ivB64, tagB64, dataB64] = parts;
  const decipher = createDecipheriv("aes-256-gcm", getKey(), Buffer.from(ivB64, "base64url"));
  decipher.setAuthTag(Buffer.from(tagB64, "base64url"));
  return Buffer.concat([decipher.update(Buffer.from(dataB64, "base64url")), decipher.final()]).toString("utf8");
}

/** Comparacion en tiempo constante para secretos (cron, webhooks). */
export function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}
