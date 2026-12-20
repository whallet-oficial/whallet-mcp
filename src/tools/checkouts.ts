import { z } from "zod";
import { makeWhalletRequest } from "../http/api.js";
import {
  apiKeyParam,
  buildQuery,
  checkoutCreateBody,
  checkoutCreateShape,
  checkoutMethodFilter,
  checkoutStatus,
  paginationHint,
  toolError,
  type ToolRegistrar,
} from "./shared.js";

export function registerCheckoutTools(server: ToolRegistrar) {
  server.tool(
    "createCheckout",
    "Cria checkout de pagamento único (ONE_TIME) com produtos já cadastrados e devolve a URL da página de pagamento.",
    {
      apiKey: apiKeyParam(),
      ...checkoutCreateShape,
      customerId: z.string().optional().describe("Cliente já cadastrado (cust_...); com nome e CPF/CNPJ, a página não pede os dados."),
    },
    async (params, extra) => {
      const p = params as any;
      try {
        const body = checkoutCreateBody(p, p.customerId ? { customerId: p.customerId } : {});

        const res = await makeWhalletRequest<any>({
          path: "/checkouts/create",
          apiKey: p.apiKey,
          sessionId: extra.sessionId,
          method: "POST",
          body: JSON.stringify(body),
        });
        const d = res.data;
        return {
          content: [
            {
              type: "text",
              text: `Checkout criado\nID: ${d.id}\nURL: ${d.url}\nStatus: ${d.status}\nValor (centavos): ${d.amount}`,
            },
          ],
        };
      } catch (e) {
        return toolError(e);
      }
    }
  );

  server.tool(
    "listCheckouts",
    "Lista checkouts (pagamento único).",
    {
      apiKey: apiKeyParam(),
      after: z.string().optional(),
      before: z.string().optional(),
      limit: z.number().min(1).max(100).optional(),
      id: z.string().optional(),
      status: checkoutStatus.optional(),
      customerId: z.string().optional(),
      externalId: z.string().optional(),
      method: checkoutMethodFilter.optional(),
      startDate: z.string().optional().describe("YYYY-MM-DD"),
      endDate: z.string().optional().describe("YYYY-MM-DD"),
    },
    async (params, extra) => {
      const p = params as any;
      try {
        const res = await makeWhalletRequest<any>({
          path: `/checkouts/list${buildQuery({
            after: p.after,
            before: p.before,
            limit: p.limit,
            id: p.id,
            status: p.status,
            customerId: p.customerId,
            externalId: p.externalId,
            method: p.method,
            startDate: p.startDate,
            endDate: p.endDate,
          })}`,
          apiKey: p.apiKey,
          sessionId: extra.sessionId,
          method: "GET",
        });
        const rows =
          res.data?.map((b: any, i: number) => `${i + 1}. ${b.id} — ${b.status} — R$ ${(b.amount / 100).toFixed(2)}`).join(
            "\n"
          ) || "Nenhum checkout.";
        return { content: [{ type: "text", text: `${rows}${paginationHint(res.pagination)}` }] };
      } catch (e) {
        return toolError(e);
      }
    }
  );

  server.tool(
    "getCheckout",
    "Obtém um checkout de pagamento único por id, externalId, customerId ou method. Checkout de assinatura: use getSubscriptionCheckout.",
    {
      apiKey: apiKeyParam(),
      id: z.string().optional(),
      externalId: z.string().optional(),
      customerId: z.string().optional(),
      method: checkoutMethodFilter.optional(),
    },
    async (params, extra) => {
      const p = params as any;
      try {
        const res = await makeWhalletRequest<any>({
          path: `/checkouts/get${buildQuery({
            id: p.id,
            externalId: p.externalId,
            customerId: p.customerId,
            method: p.method,
          })}`,
          apiKey: p.apiKey,
          sessionId: extra.sessionId,
          method: "GET",
        });
        return { content: [{ type: "text", text: JSON.stringify(res.data, null, 2) }] };
      } catch (e) {
        return toolError(e);
      }
    }
  );

  server.tool(
    "deleteCheckout",
    "Remove um checkout (irreversível).",
    {
      apiKey: apiKeyParam(),
      id: z.string(),
    },
    async (params, extra) => {
      const p = params as any;
      try {
        const res = await makeWhalletRequest<any>({
          path: `/checkouts/delete${buildQuery({ id: p.id })}`,
          apiKey: p.apiKey,
          sessionId: extra.sessionId,
          method: "POST",
          body: "{}",
        });
        return { content: [{ type: "text", text: `Checkout removido: ${res.data?.id ?? p.id}` }] };
      } catch (e) {
        return toolError(e);
      }
    }
  );

  server.tool(
    "refundCheckout",
    "Reembolsa integralmente um checkout pago com Pix, devolvendo o dinheiro ao cliente. Reembolso parcial e boleto não são suportados.",
    {
      apiKey: apiKeyParam(),
      id: z.string().describe("O bill_ do checkout ou o pix_char_ do pagamento Pix."),
      reason: z.string().max(500).optional().describe("Motivo do reembolso."),
    },
    async (params, extra) => {
      const p = params as any;
      try {
        const body: Record<string, unknown> = { id: p.id };
        if (p.reason) body.reason = p.reason;
        const res = await makeWhalletRequest<any>({
          path: "/checkouts/refund",
          apiKey: p.apiKey,
          sessionId: extra.sessionId,
          method: "POST",
          body: JSON.stringify(body),
        });
        const d = res.data;
        return {
          content: [{ type: "text", text: `Checkout reembolsado\nrefund: ${d?.id}\nstatus: ${d?.status}` }],
        };
      } catch (e) {
        return toolError(e);
      }
    }
  );
}
