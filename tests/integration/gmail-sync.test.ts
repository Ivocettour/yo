/**
 * Importacion de recibos de Uber desde Gmail contra la base real.
 * La API de Gmail se reemplaza por una falsa: no se sale a internet.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { prisma } from "@/lib/db";
import { createUserWithDefaults } from "@/lib/auth/bootstrap";
import type { GmailApi } from "@/lib/integrations/gmail/api";
import { GmailAuthError } from "@/lib/integrations/gmail/api";
import { externalIdFor, pickPaymentMethodId, syncGmailForUser } from "@/lib/integrations/gmail/sync";
import type { GmailMessage } from "@/lib/integrations/gmail/uber-parser";
import { listExpenses } from "@/lib/queries/expenses";
import { addMonths, startOfMonth, todayInTimezone, toDbDate } from "@/lib/utils/dates";

const TZ = "America/Argentina/Buenos_Aires";
const stamp = Date.now();
const today = todayInTimezone(TZ);
const monthStart = startOfMonth(today);

let userA: { id: string };
let userB: { id: string };

const b64 = (text: string) => Buffer.from(text, "utf8").toString("base64url");

/** Mensaje de Gmail con un recibo de Uber. */
function receipt(id: string, options: { amount: string; at: Date; payment?: string; subject?: string; body?: string }): GmailMessage {
  const text =
    options.body ??
    `Gracias por viajar\nTotal ${options.amount}\n\nPagos\n${options.payment ?? "Visa ••••4321"}\n\n21:40 Facultad de Ingeniería\n22:05 Casa, Palermo`;
  return {
    id,
    internalDate: String(options.at.getTime()),
    payload: {
      mimeType: "multipart/alternative",
      headers: [
        { name: "Subject", value: options.subject ?? "Tu viaje del jueves" },
        { name: "From", value: "Uber Recibos <noreply@uber.com>" },
      ],
      parts: [{ mimeType: "text/plain", body: { data: b64(text) } }],
    },
  };
}

function fakeApi(messages: GmailMessage[], options: { authError?: boolean } = {}): GmailApi {
  return {
    async listMessageIds() {
      if (options.authError) throw new GmailAuthError();
      return { ids: messages.map((m) => m.id) };
    },
    async getMessage(id) {
      const found = messages.find((m) => m.id === id);
      if (!found) throw new Error(`mensaje inexistente: ${id}`);
      return found;
    },
    async getProfileEmail() {
      return "test@gmail.com";
    },
  };
}

async function connect(userId: string, since = monthStart) {
  await prisma.gmailConnection.create({
    data: {
      userId,
      email: "test@gmail.com",
      refreshToken: "cifrado-falso",
      syncSince: toDbDate(since),
    },
  });
}

beforeAll(async () => {
  userA = await createUserWithDefaults({ email: `gmail-a-${stamp}@test.local`, name: "A", password: "password123" });
  userB = await createUserWithDefaults({ email: `gmail-b-${stamp}@test.local`, name: "B", password: "password123" });
});

afterAll(async () => {
  await prisma.user.deleteMany({ where: { email: { endsWith: `-${stamp}@test.local` } } });
  await prisma.$disconnect();
});

beforeEach(async () => {
  await prisma.expense.deleteMany({ where: { userId: { in: [userA.id, userB.id] } } });
  await prisma.gmailConnection.deleteMany({ where: { userId: { in: [userA.id, userB.id] } } });
});

describe("pickPaymentMethodId", () => {
  const methods = [
    { id: "cash", key: "cash", active: true },
    { id: "credit", key: "credit", active: true },
    { id: "mp", key: "mercadopago", active: false },
    { id: "other", key: "other", active: true },
  ];
  it("usa el metodo que sugiere el recibo", () => {
    expect(pickPaymentMethodId("credit", methods, null)).toBe("credit");
  });
  it("ignora metodos desactivados y cae al configurado", () => {
    expect(pickPaymentMethodId("mercadopago", methods, "cash")).toBe("cash");
  });
  it("sin pistas usa 'Otro'", () => {
    expect(pickPaymentMethodId(null, methods, null)).toBe("other");
  });
  it("sin metodos devuelve null", () => {
    expect(pickPaymentMethodId("credit", [], null)).toBeNull();
  });
});

describe("sincronizacion con Gmail", () => {
  it("falla con un mensaje claro si no hay cuenta conectada", async () => {
    const result = await syncGmailForUser(userA.id, { api: fakeApi([]) });
    expect(result.status).toBe("error");
    expect(result.error).toMatch(/no hay una cuenta/i);
  });

  it("importa los recibos como gastos de Uber", async () => {
    await connect(userA.id);
    const at = new Date(`${today}T22:05:00-03:00`);
    const result = await syncGmailForUser(userA.id, {
      api: fakeApi([receipt("m1", { amount: "$8.500,00", at }), receipt("m2", { amount: "$6.200,50", at, payment: "Mercado Pago" })]),
    });

    expect(result).toMatchObject({ status: "ok", imported: 2, scanned: 2, hasMore: false });

    const page = await listExpenses(userA.id, {});
    expect(page.total).toBe(2);
    // Los dos comparten fecha y hora, asi que buscamos por monto en vez de confiar en el orden.
    const first = page.items.find((e) => e.amount === 8500)!;
    expect(first).toMatchObject({
      amount: 8500,
      date: today,
      source: "gmail",
      category: { key: "uber" },
      description: "Facultad de Ingeniería → Casa, Palermo",
      origin: "Facultad de Ingeniería",
      destination: "Casa, Palermo",
    });
    expect(first.notes).toContain("Importado de Gmail");

    // El medio de pago sale del recibo.
    const byAmount = Object.fromEntries(page.items.map((e) => [e.amount, e.paymentMethod.name]));
    expect(byAmount[8500]).toBe("Crédito");
    expect(byAmount[6200.5]).toBe("Mercado Pago");
  });

  it("no duplica si se sincroniza de nuevo", async () => {
    await connect(userA.id);
    const at = new Date(`${today}T10:00:00-03:00`);
    const api = fakeApi([receipt("m1", { amount: "$1.000,00", at })]);

    const first = await syncGmailForUser(userA.id, { api });
    const second = await syncGmailForUser(userA.id, { api });

    expect(first.imported).toBe(1);
    expect(second.imported).toBe(0);
    expect(second.skipped).toBe(1);
    expect((await listExpenses(userA.id, {})).total).toBe(1);

    const expense = await prisma.expense.findFirst({ where: { userId: userA.id }, select: { externalId: true } });
    expect(expense?.externalId).toBe(externalIdFor("m1"));
  });

  it("ignora mails que no son viajes", async () => {
    await connect(userA.id);
    const at = new Date(`${today}T12:00:00-03:00`);
    const result = await syncGmailForUser(userA.id, {
      api: fakeApi([
        receipt("ok", { amount: "$2.000,00", at }),
        receipt("eats", { amount: "$9.000,00", at, subject: "Tu pedido de Uber Eats" }),
        receipt("promo", { amount: "", at, body: "Tenés 20% off en tu próximo viaje" }),
      ]),
    });
    expect(result).toMatchObject({ imported: 1, skipped: 2 });
  });

  it("respeta la fecha desde la que se importa", async () => {
    await connect(userA.id, monthStart);
    const viejo = new Date(`${startOfMonth(addMonths(today, -2))}T12:00:00-03:00`);
    const nuevo = new Date(`${today}T12:00:00-03:00`);
    const result = await syncGmailForUser(userA.id, {
      api: fakeApi([receipt("viejo", { amount: "$5.000,00", at: viejo }), receipt("nuevo", { amount: "$3.000,00", at: nuevo })]),
    });
    expect(result).toMatchObject({ imported: 1, skipped: 1 });
    const page = await listExpenses(userA.id, {});
    expect(page.items.map((e) => e.amount)).toEqual([3000]);
  });

  it("corta en el tope de mensajes y avisa que quedan mas", async () => {
    await connect(userA.id);
    const at = new Date(`${today}T08:00:00-03:00`);
    const many = Array.from({ length: 5 }, (_, i) => receipt(`m${i}`, { amount: "$1.000,00", at }));
    const result = await syncGmailForUser(userA.id, { api: fakeApi(many), maxMessages: 3 });
    expect(result.imported).toBe(3);
    expect(result.hasMore).toBe(true);
  });

  it("marca que hay que reconectar cuando Gmail rechaza el token", async () => {
    await connect(userA.id);
    const result = await syncGmailForUser(userA.id, { api: fakeApi([], { authError: true }) });
    expect(result.status).toBe("reauth");
    const connection = await prisma.gmailConnection.findUnique({ where: { userId: userA.id } });
    expect(connection?.lastSyncStatus).toBe("reauth");
    expect(connection?.lastSyncError).toMatch(/volvé a conectar/i);
  });

  it("guarda el resultado de la ultima sincronizacion", async () => {
    await connect(userA.id);
    const at = new Date(`${today}T09:00:00-03:00`);
    await syncGmailForUser(userA.id, { api: fakeApi([receipt("m1", { amount: "$1.500,00", at })]) });
    const connection = await prisma.gmailConnection.findUnique({ where: { userId: userA.id } });
    expect(connection).toMatchObject({ lastSyncStatus: "ok", lastImportedCount: 1, totalImportedCount: 1 });
    expect(connection?.lastSyncAt).toBeInstanceOf(Date);
  });

  it("cada usuario importa solo en su cuenta", async () => {
    await connect(userA.id);
    await connect(userB.id);
    const at = new Date(`${today}T19:00:00-03:00`);
    await syncGmailForUser(userA.id, { api: fakeApi([receipt("m1", { amount: "$4.000,00", at })]) });

    expect((await listExpenses(userB.id, {})).total).toBe(0);

    // El mismo id de mensaje en otra cuenta se importa igual (son buzones distintos).
    const resultB = await syncGmailForUser(userB.id, { api: fakeApi([receipt("m1", { amount: "$4.000,00", at })]) });
    expect(resultB.imported).toBe(1);
    expect((await listExpenses(userA.id, {})).total).toBe(1);
    expect((await listExpenses(userB.id, {})).total).toBe(1);
  });

  it("crea la categoria Uber si el usuario la borro", async () => {
    await connect(userA.id);
    await prisma.category.deleteMany({ where: { userId: userA.id, key: "uber" } });
    const at = new Date(`${today}T20:00:00-03:00`);
    const result = await syncGmailForUser(userA.id, { api: fakeApi([receipt("m1", { amount: "$2.500,00", at })]) });
    expect(result.imported).toBe(1);
    const category = await prisma.category.findFirst({ where: { userId: userA.id, key: "uber" } });
    expect(category?.name).toBe("Uber");
  });
});
