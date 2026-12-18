import { describe, expect, it } from "vitest";
import {
  decodeEntities,
  extractMessageText,
  findPaymentHint,
  findTotalAmount,
  findTripAddresses,
  htmlToText,
  parseUberReceipt,
  receiptDescription,
  type GmailMessage,
} from "@/lib/integrations/gmail/uber-parser";

const b64 = (text: string) => Buffer.from(text, "utf8").toString("base64url");

function message(options: {
  text?: string;
  html?: string;
  subject?: string;
  from?: string;
  internalDate?: string;
  snippet?: string;
  id?: string;
}): GmailMessage {
  const headers = [
    { name: "Subject", value: options.subject ?? "Tu viaje del viernes por la noche" },
    { name: "From", value: options.from ?? "Uber Recibos <noreply@uber.com>" },
    { name: "Date", value: "Fri, 18 Sep 2026 23:05:00 -0300" },
  ];
  const parts = [];
  if (options.text) parts.push({ mimeType: "text/plain", body: { data: b64(options.text) } });
  if (options.html) parts.push({ mimeType: "text/html", body: { data: b64(options.html) } });
  return {
    id: options.id ?? "msg-1",
    internalDate: options.internalDate ?? "1789790700000",
    snippet: options.snippet,
    payload: { mimeType: "multipart/alternative", headers, parts },
  };
}

const RECIBO_AR = `Gracias por viajar, Alan

Total $8.500,00

18 de septiembre de 2026

Viaje $7.200,00
Tarifa dinámica $1.300,00
Subtotal $8.500,00

Pagos
Visa ••••4321 $8.500,00

23:05 Av. Corrientes 1234, Buenos Aires
23:28 Av. Santa Fe 4321, Buenos Aires`;

describe("findTotalAmount", () => {
  it("toma el total en formato argentino", () => {
    expect(findTotalAmount(RECIBO_AR)).toBe(8500);
  });
  it("no confunde Subtotal con Total", () => {
    expect(findTotalAmount("Subtotal $999,00\nTotal $1.250,50")).toBe(1250.5);
  });
  it("acepta variantes de etiqueta, moneda y separadores", () => {
    expect(findTotalAmount("Total: ARS 12.340,00")).toBe(12340);
    expect(findTotalAmount("TOTAL $ 980")).toBe(980);
    expect(findTotalAmount("Trip total $12.34")).toBe(12.34);
    expect(findTotalAmount("Total del viaje AR$ 3.500")).toBe(3500);
  });
  it("acepta el importe en la linea siguiente", () => {
    expect(findTotalAmount("Total\n$ 4.600,00")).toBe(4600);
  });
  it("devuelve null si no hay total", () => {
    expect(findTotalAmount("Tu viaje fue cancelado sin cargo")).toBeNull();
    expect(findTotalAmount("Total $0,00")).toBeNull();
  });
});

describe("findTripAddresses", () => {
  it("extrae origen y destino de las lineas con hora", () => {
    expect(findTripAddresses(RECIBO_AR)).toEqual({
      origin: "Av. Corrientes 1234, Buenos Aires",
      destination: "Av. Santa Fe 4321, Buenos Aires",
    });
  });
  it("acepta la direccion en la linea siguiente a la hora", () => {
    expect(findTripAddresses("22:10\nFacultad de Ingeniería\n22:35\nCasa, Palermo")).toEqual({
      origin: "Facultad de Ingeniería",
      destination: "Casa, Palermo",
    });
  });
  it("ignora importes y textos muy cortos", () => {
    expect(findTripAddresses("23:05 $8.500,00\n23:28 Av. Santa Fe 4321")).toEqual({
      origin: "Av. Santa Fe 4321",
      destination: null,
    });
  });
  it("devuelve nulls cuando no hay direcciones", () => {
    expect(findTripAddresses("Total $900")).toEqual({ origin: null, destination: null });
  });
});

describe("findPaymentHint", () => {
  it("detecta el medio de pago", () => {
    expect(findPaymentHint("Pagos\nMercado Pago $8.500")).toBe("mercadopago");
    expect(findPaymentHint("Pagado en efectivo")).toBe("cash");
    expect(findPaymentHint("Tarjeta de débito ••••1111")).toBe("debit");
    expect(findPaymentHint("Visa ••••4321")).toBe("credit");
    expect(findPaymentHint("Sin datos de pago")).toBeNull();
  });
  it("prioriza Mercado Pago sobre la tarjeta asociada", () => {
    expect(findPaymentHint("Mercado Pago (Visa ••••4321)")).toBe("mercadopago");
  });
});

describe("html y entidades", () => {
  it("convierte html en texto legible", () => {
    const html = "<style>p{color:red}</style><p>Total&nbsp;$8.500,00</p><div>23:05&nbsp;Av. Corrientes 1234</div>";
    expect(htmlToText(html)).toBe("Total $8.500,00\n23:05 Av. Corrientes 1234");
  });
  it("decodifica entidades numericas y con nombre", () => {
    expect(decodeEntities("Caf&eacute; &amp; m&#225;s &#x24;100")).toBe("Café & más $100");
  });
  it("usa el html cuando no hay parte de texto plano", () => {
    const msg = message({ html: "<p>Total $1.500,00</p>" });
    expect(extractMessageText(msg)).toBe("Total $1.500,00");
  });
  it("cae al snippet si el mensaje no trae cuerpo", () => {
    const msg: GmailMessage = { id: "x", snippet: "Total $2.000,00", payload: { headers: [] } };
    expect(extractMessageText(msg)).toBe("Total $2.000,00");
  });
});

describe("parseUberReceipt", () => {
  it("arma el recibo completo", () => {
    const receipt = parseUberReceipt(message({ text: RECIBO_AR, id: "abc123" }));
    expect(receipt).toMatchObject({
      messageId: "abc123",
      amount: 8500,
      timestamp: 1789790700000,
      origin: "Av. Corrientes 1234, Buenos Aires",
      destination: "Av. Santa Fe 4321, Buenos Aires",
      paymentHint: "credit",
      subject: "Tu viaje del viernes por la noche",
    });
  });

  it("ignora los pedidos de Uber Eats", () => {
    const msg = message({
      subject: "Tu pedido de Uber Eats",
      text: "Gracias por tu pedido\nTotal $12.000,00\nRestaurante La Esquina",
    });
    expect(parseUberReceipt(msg)).toBeNull();
  });

  it("ignora mails sin importe (promos, encuestas)", () => {
    expect(parseUberReceipt(message({ subject: "Califica tu viaje", text: "Contanos cómo estuvo" }))).toBeNull();
    expect(parseUberReceipt(message({ text: "20% de descuento en tu próximo viaje" }))).toBeNull();
  });

  it("ignora remitentes que no son de Uber", () => {
    expect(parseUberReceipt(message({ from: "Cabify <no-reply@cabify.com>", text: "Total $5.000,00" }))).toBeNull();
  });

  it("usa el header Date cuando falta internalDate", () => {
    const msg = message({ text: "Total $1.000,00", internalDate: "" });
    expect(parseUberReceipt(msg)?.timestamp).toBe(Date.parse("Fri, 18 Sep 2026 23:05:00 -0300"));
  });

  it("funciona con recibos en ingles", () => {
    const receipt = parseUberReceipt(
      message({
        subject: "Your Friday evening trip with Uber",
        text: "Thanks for riding\nTotal $24.50\n11:05 PM 123 Main St\n11:28 PM 456 Oak Ave\nVisa ••••4321",
      }),
    );
    expect(receipt).toMatchObject({ amount: 24.5, origin: "123 Main St", destination: "456 Oak Ave" });
  });
});

describe("receiptDescription", () => {
  it("describe el trayecto cuando hay direcciones", () => {
    expect(receiptDescription({ origin: "Facultad", destination: "Casa" })).toBe("Facultad → Casa");
    expect(receiptDescription({ origin: null, destination: "Casa" })).toBe("Viaje a Casa");
    expect(receiptDescription({ origin: "Facultad", destination: null })).toBe("Viaje desde Facultad");
    expect(receiptDescription({ origin: null, destination: null })).toBe("Viaje en Uber");
  });
});
