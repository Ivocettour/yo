import { beforeAll, describe, expect, it } from "vitest";
import { decryptSecret, encryptSecret, safeEqual } from "@/lib/crypto";

beforeAll(() => {
  process.env.SESSION_SECRET ??= "test-secret-test-secret-test-secret";
});

describe("cifrado de secretos", () => {
  it("cifra y descifra de ida y vuelta", () => {
    const token = "1//0gRefreshTokenDeGoogle-con_simbolos.y.puntos";
    const encrypted = encryptSecret(token);
    expect(encrypted).not.toContain(token);
    expect(encrypted.startsWith("v1.")).toBe(true);
    expect(decryptSecret(encrypted)).toBe(token);
  });

  it("usa un IV distinto en cada cifrado", () => {
    expect(encryptSecret("mismo valor")).not.toBe(encryptSecret("mismo valor"));
  });

  it("rechaza un texto cifrado alterado", () => {
    const encrypted = encryptSecret("token");
    const [v, iv, tag, data] = encrypted.split(".");
    const tampered = [v, iv, tag, Buffer.from("otra cosa").toString("base64url")].join(".");
    expect(() => decryptSecret(tampered)).toThrow();
    expect(() => decryptSecret(`${data}`)).toThrow(/formato desconocido/i);
  });

  it("compara secretos sin filtrar longitud", () => {
    expect(safeEqual("abc", "abc")).toBe(true);
    expect(safeEqual("abc", "abd")).toBe(false);
    expect(safeEqual("abc", "abcd")).toBe(false);
    expect(safeEqual("", "")).toBe(true);
  });
});
