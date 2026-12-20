import { z } from "zod";
import { makeWhalletRequest } from "../http/api.js";
import {
  apiKeyParam,
  buildQuery,
  checkoutCreateBody,
  checkoutCreateShape,
  checkoutMethodFilter,
  paginationHint,
  toolError,
  type ToolRegistrar,
} from "./shared.js";

export function registerPaymentLinkTools(server: ToolRegistrar) {
  server.tool(
    "createPaymentLink",
    "Cria link de pagamento reutilizável (MULTIPLE_PAYMENTS) com produtos já cadastrados. Não aceita customerId: cada pagamento identifica o próprio cliente.",
    {
      apiKey: apiKeyParam(),
      ...checkoutCreateShape,
    },
    async (params, extra) => {
      const p = params as any;
      try {
        const body = checkoutCreateBody(p);

        const res = await makeWhalletRequest<any>({
          path: "/payment-links/create",
          apiKey: p.apiKey,
          sessionId: extra.sessionId,
          method: "POST",
          body: JSON.stringify(body),
        });
        const d = res.data;
        return {
          content: [{ type: "text", text: `Link: ${d.id}\n${d.url}\nstatus: ${d.status}` }],
        };
      } catch (e) {
        return toolError(e);
      }
    }
  );

  server.tool(
    "listPaymentLinks",
    "Lista links de pagamento.",
    {
      apiKey: apiKeyParam(),
      after: z.string().optional(),
      before: z.string().optional(),
      limit: z.number().min(1).max(100).optional(),
      id: z.string().optional(),
      status: z.enum(["ACTIVE", "CANCELLED"]).optional().describe("CANCELLED = link desativado."),
      externalId: z.string().optional(),
      method: checkoutMethodFilter.optional(),
      startDate: z.string().optional().describe("YYYY-MM-DD"),
      endDate: z.string().optional().describe("YYYY-MM-DD"),
    },
    async (params, extra) => {
      const p = params as any;
      try {
        const res = await makeWhalletRequest<any>({
          path: `/payment-links/list${buildQuery({
            after: p.after,
            before: p.before,
            limit: p.limit,
            id: p.id,
            status: p.status,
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
          res.data?.map((b: any, i: number) => `${i + 1}. ${b.id} — ${b.status}`).join("\n") || "Nenhum link.";
        return { content: [{ type: "text", text: `${rows}${paginationHint(res.pagination)}` }] };
      } catch (e) {
        return toolError(e);
      }
    }
  );

  server.tool(
    "getPaymentLink",
    "Busca link de pagamento por id, externalId ou method.",
    {
      apiKey: apiKeyParam(),
      id: z.string().optional(),
      externalId: z.string().optional(),
      method: checkoutMethodFilter.optional(),
    },
    async (params, extra) => {
      const p = params as any;
      try {
        const res = await makeWhalletRequest<any>({
          path: `/payment-links/get${buildQuery({
            id: p.id,
            externalId: p.externalId,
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
    "deletePaymentLink",
    "Remove um link de pagamento (irreversível).",
    {
      apiKey: apiKeyParam(),
      id: z.string(),
    },
    async (params, extra) => {
      const p = params as any;
      try {
        const res = await makeWhalletRequest<any>({
          path: `/payment-links/delete${buildQuery({ id: p.id })}`,
          apiKey: p.apiKey,
          sessionId: extra.sessionId,
          method: "POST",
          body: "{}",
        });
        return { content: [{ type: "text", text: `Link removido: ${res.data?.id ?? p.id}` }] };
      } catch (e) {
        return toolError(e);
      }
    }
  );

  server.tool(
    "refundPaymentLink",
    "Reembolsa integralmente um pagamento Pix feito por um link, devolvendo o dinheiro ao cliente. Use o pix_char_ do pagamento, não o bill_ do link; boleto não pode ser reembolsado.",
    {
      apiKey: apiKeyParam(),
      id: z.string().describe("ID público do pagamento (char_/pix_char_/card_)."),
      reason: z.string().max(500).optional().describe("Motivo do reembolso."),
    },
    async (params, extra) => {
      const p = params as any;
      try {
        const body: Record<string, unknown> = { id: p.id };
        if (p.reason) body.reason = p.reason;
        const res = await makeWhalletRequest<any>({
          path: "/payment-links/refund",
          apiKey: p.apiKey,
          sessionId: extra.sessionId,
          method: "POST",
          body: JSON.stringify(body),
        });
        const d = res.data;
        return {
          content: [{ type: "text", text: `Link reembolsado\nrefund: ${d?.id}\nstatus: ${d?.status}` }],
        };
      } catch (e) {
        return toolError(e);
      }
    }
  );
}
