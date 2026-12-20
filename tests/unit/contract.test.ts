import { afterEach, describe, expect, test } from "bun:test";
import { z } from "zod";
import { collectTools, type CollectedTool } from "./helpers/harness.js";
import { restoreFetch, stubFetch } from "./helpers/fetch-stub.js";
import { registerCheckoutTools } from "../../src/tools/checkouts.js";
import { registerDisputeTools } from "../../src/tools/disputes.js";
import { registerPaymentLinkTools } from "../../src/tools/payment-links.js";
import { registerPayoutTools } from "../../src/tools/payouts.js";
import { registerSubscriptionTools } from "../../src/tools/subscriptions.js";
import { registerTransparentTools } from "../../src/tools/transparents.js";
import { registerWebhookTools } from "../../src/tools/webhooks.js";

const KEY = "whk_test_secret_123";
const BASE = "https://api.whallet.org/v1";
afterEach(() => restoreFetch());

/** Validates params the way the MCP server does before calling the handler. */
function accepts(tool: CollectedTool, params: Record<string, unknown>): boolean {
  return z.object(tool.schema as z.ZodRawShape).safeParse(params).success;
}

function tool(register: Parameters<typeof collectTools>[0], name: string): CollectedTool {
  const found = collectTools(register).get(name);
  if (!found) throw new Error(`tool ${name} not registered`);
  return found;
}

function body(call: { init: RequestInit }) {
  return JSON.parse(String(call.init.body));
}

const items = [{ id: "prod_1", quantity: 1 }];

describe("checkouts and payment links", () => {
  test("createCheckout offers only PIX and BOLETO, and no card options", () => {
    const create = tool(registerCheckoutTools, "createCheckout");
    expect(accepts(create, { items, methods: ["PIX", "BOLETO"] })).toBe(true);
    expect(accepts(create, { items, methods: ["CARD"] })).toBe(false);
    expect("card" in create.schema).toBe(false);
  });

  test("createCheckout sends the Pix discount and the customer", async () => {
    const create = tool(registerCheckoutTools, "createCheckout");
    const pix = { discount: { kind: "PERCENTAGE", value: 500, stackWithCoupons: false } };
    expect(accepts(create, { items, pix, customerId: "cust_1" })).toBe(true);
    const calls = stubFetch({ data: { id: "bill_1", url: "https://pay/bill_1", status: "PENDING", amount: 1000 } });
    await create.handler({ apiKey: KEY, items, pix, customerId: "cust_1", coupons: [] }, {});
    expect(calls[0].url).toBe(`${BASE}/checkouts/create`);
    expect(body(calls[0])).toEqual({ items, customerId: "cust_1", pix });
  });

  test("payment links take no customerId and list without keyword", () => {
    const tools = collectTools(registerPaymentLinkTools);
    expect("customerId" in tools.get("createPaymentLink")!.schema).toBe(false);
    expect("customerId" in tools.get("getPaymentLink")!.schema).toBe(false);
    expect("keyword" in tools.get("listPaymentLinks")!.schema).toBe(false);
    expect("keyword" in tool(registerCheckoutTools, "listCheckouts").schema).toBe(false);
  });
});

describe("transparents", () => {
  test("createTransparentPix has no splits and sends the coupon inside data", async () => {
    const create = tool(registerTransparentTools, "createTransparentPix");
    expect("splits" in create.schema).toBe(false);
    const calls = stubFetch({ data: { id: "pix_char_1", status: "PENDING", brCode: "000201", brCodeBase64: "data:" } });
    await create.handler({ apiKey: KEY, amount: 1000, coupon: "DESC10" }, {});
    expect(body(calls[0])).toEqual({ method: "PIX", data: { amount: 1000, coupon: "DESC10" } });
  });

  test("createTransparentBoleto requires the payer address", () => {
    const create = tool(registerTransparentTools, "createTransparentBoleto");
    const address = { zipCode: "01001000", street: "Praça da Sé", number: "1", neighborhood: "Sé", city: "São Paulo", state: "SP" };
    expect(accepts(create, { amount: 1000, customer: { name: "Ana", taxId: "52998224725" } })).toBe(false);
    expect(accepts(create, { amount: 1000, customer: { name: "Ana", taxId: "52998224725", address } })).toBe(true);
    expect(accepts(create, { amount: 299, customer: { name: "Ana", taxId: "52998224725", address } })).toBe(false);
  });
});

describe("subscriptions", () => {
  test("createSubscription offers only Pix Automático", () => {
    const create = tool(registerSubscriptionTools, "createSubscription");
    expect(accepts(create, { items, methods: ["PIX"] })).toBe(true);
    expect(accepts(create, { items, methods: ["CARD"] })).toBe(false);
    expect("card" in create.schema).toBe(false);
  });
});

describe("money", () => {
  test("createPayout refuses less than R$ 3,50", () => {
    const create = tool(registerPayoutTools, "createPayout");
    const pix = { type: "CNPJ", key: "12345678000190" };
    expect(accepts(create, { amount: 349, pix })).toBe(false);
    expect(accepts(create, { amount: 350, pix })).toBe(true);
  });
});

describe("webhooks", () => {
  test("createWebhook takes the pix_key events and a secret of 32+ characters", () => {
    const create = tool(registerWebhookTools, "createWebhook");
    const params = { name: "erp", endpoint: "https://erp.example/hook", events: ["pix_key.received"] };
    expect(accepts(create, { ...params, secret: "x".repeat(31) })).toBe(false);
    expect(accepts(create, { ...params, secret: "x".repeat(32) })).toBe(true);
  });
});

describe("disputes", () => {
  test("listDisputes repeats status in the query", async () => {
    const list = tool(registerDisputeTools, "listDisputes");
    const calls = stubFetch({ data: [], pagination: { hasMore: false } });
    await list.handler({ apiKey: KEY, status: ["ACCEPTED", "REJECTED"], limit: 5 }, {});
    expect(calls[0].url).toBe(`${BASE}/disputes/list?limit=5&status=ACCEPTED&status=REJECTED`);
  });

  test("submitDisputeEvidence reserves, uploads the exact bytes and confirms", async () => {
    const submit = tool(registerDisputeTools, "submitDisputeEvidence");
    const content = Buffer.from("%PDF-1.4 comprovante");
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (url: unknown, init: RequestInit = {}) => {
      calls.push({ url: String(url), init });
      if (String(url).endsWith("/disputes/evidence")) {
        return Response.json({ data: { id: "devi_1", uploadUrl: "https://files.example/upload?sig=1" } });
      }
      if (String(url).startsWith("https://files.example")) return new Response(null, { status: 200 });
      return Response.json({ data: { id: "devi_1", status: "QUEUED" } });
    }) as typeof globalThis.fetch;
    try {
      const result = await submit.handler(
        { apiKey: KEY, disputeId: "dsp_1", fileName: "comprovante.pdf", contentType: "application/pdf", contentBase64: content.toString("base64") },
        {},
      );
      expect(calls.map((c) => c.url)).toEqual([
        `${BASE}/disputes/evidence`,
        "https://files.example/upload?sig=1",
        `${BASE}/disputes/evidence/confirm`,
      ]);
      expect(body(calls[0])).toEqual({ disputeId: "dsp_1", fileName: "comprovante.pdf", contentType: "application/pdf", fileSize: content.length });
      expect(Buffer.from(calls[1].init.body as Uint8Array).equals(content)).toBe(true);
      expect(body(calls[2])).toEqual({ id: "devi_1" });
      expect(result.content[0].text).toContain("QUEUED");
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  test("submitDisputeEvidence refuses an extension that does not match the type, before any call", async () => {
    const submit = tool(registerDisputeTools, "submitDisputeEvidence");
    const calls = stubFetch({ data: {} });
    const result = (await submit.handler(
      { apiKey: KEY, disputeId: "dsp_1", fileName: "foto.png", contentType: "application/pdf", contentBase64: "AAAA" },
      {},
    )) as { isError?: boolean };
    expect(result.isError).toBe(true);
    expect(calls).toHaveLength(0);
  });
});
