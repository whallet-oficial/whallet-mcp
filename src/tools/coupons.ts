import { z } from "zod";
import { makeWhalletRequest } from "../http/api.js";
import { apiKeyParam, buildQuery, paginationHint, toolError, type ToolRegistrar } from "./shared.js";

const couponStatus = z.enum(["ACTIVE", "DISABLED"]);

export function registerCouponTools(server: ToolRegistrar) {
  server.tool(
    "createCoupon",
    "Cria cupom de desconto.",
    {
      apiKey: apiKeyParam(),
      code: z.string().describe("Código que o cliente digita no checkout; diferencia maiúsculas e vira o id do cupom."),
      discountKind: z.enum(["PERCENTAGE", "FIXED"]),
      discount: z
        .number()
        .int()
        .min(0)
        .describe("PERCENTAGE: centésimos de ponto percentual (100 = 1%, 1000 = 10%, máx. 10000). FIXED: centavos."),
      notes: z.string().optional(),
      maxRedeems: z.number().int().min(-1).optional().describe("-1 para ilimitado. Padrão: -1 se omitido."),
      startsAt: z.string().optional().describe("Início da validade em ISO 8601. A partir de amanhã, no horário de Brasília."),
      expiresAt: z.string().optional().describe("Fim da validade em ISO 8601. A partir de amanhã e depois de startsAt."),
    },
    async (params, extra) => {
      const p = params as any;
      try {
        const body: Record<string, unknown> = {
          code: p.code,
          discountKind: p.discountKind,
          discount: p.discount,
          // The API requires maxRedeems in the body; -1 (unlimited) is a sane default when omitted.
          maxRedeems: p.maxRedeems ?? -1,
        };
        if (p.notes != null) body.notes = p.notes;
        if (p.startsAt) body.startsAt = p.startsAt;
        if (p.expiresAt) body.expiresAt = p.expiresAt;

        const res = await makeWhalletRequest<any>({
          path: "/coupons/create",
          apiKey: p.apiKey,
          sessionId: extra.sessionId,
          method: "POST",
          body: JSON.stringify(body),
        });
        const d = res.data;
        return {
          content: [{ type: "text", text: `Cupom: ${d.id} — ${d.discountKind} ${d.discount} — ${d.status}` }],
        };
      } catch (e) {
        return toolError(e);
      }
    }
  );

  server.tool(
    "listCoupons",
    "Lista cupons.",
    {
      apiKey: apiKeyParam(),
      after: z.string().optional(),
      before: z.string().optional(),
      limit: z.number().min(1).max(100).optional(),
      id: z.string().optional(),
      status: couponStatus.optional(),
      startDate: z.string().optional().describe("YYYY-MM-DD"),
      endDate: z.string().optional().describe("YYYY-MM-DD"),
    },
    async (params, extra) => {
      const p = params as any;
      try {
        const res = await makeWhalletRequest<any>({
          path: `/coupons/list${buildQuery({
            after: p.after,
            before: p.before,
            limit: p.limit,
            id: p.id,
            status: p.status,
            startDate: p.startDate,
            endDate: p.endDate,
          })}`,
          apiKey: p.apiKey,
          sessionId: extra.sessionId,
          method: "GET",
        });
        const rows =
          res.data?.map((c: any, i: number) => `${i + 1}. ${c.id} — ${c.discountKind} — ${c.status}`).join("\n") ||
          "Nenhum cupom.";
        return { content: [{ type: "text", text: `${rows}${paginationHint(res.pagination)}` }] };
      } catch (e) {
        return toolError(e);
      }
    }
  );

  server.tool(
    "getCoupon",
    "Busca cupom por id.",
    {
      apiKey: apiKeyParam(),
      id: z.string().describe("ID do cupom."),
      status: z.enum(["ACTIVE", "DISABLED", "DELETED"]).optional(),
    },
    async (params, extra) => {
      const p = params as any;
      try {
        const res = await makeWhalletRequest<any>({
          path: `/coupons/get${buildQuery({ id: p.id, status: p.status })}`,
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
    "deleteCoupon",
    "Remove cupom.",
    {
      apiKey: apiKeyParam(),
      id: z.string(),
    },
    async (params, extra) => {
      const p = params as any;
      try {
        const res = await makeWhalletRequest<any>({
          path: `/coupons/delete${buildQuery({ id: p.id })}`,
          apiKey: p.apiKey,
          sessionId: extra.sessionId,
          method: "POST",
          body: "{}",
        });
        return { content: [{ type: "text", text: `Cupom removido: ${res.data?.id ?? p.id}` }] };
      } catch (e) {
        return toolError(e);
      }
    }
  );

  server.tool(
    "toggleCoupon",
    "Alterna cupom entre ativo (ACTIVE) e desativado (DISABLED).",
    {
      apiKey: apiKeyParam(),
      id: z.string(),
    },
    async (params, extra) => {
      const p = params as any;
      try {
        const res = await makeWhalletRequest<any>({
          path: "/coupons/toggle",
          apiKey: p.apiKey,
          sessionId: extra.sessionId,
          method: "POST",
          body: JSON.stringify({ id: p.id }),
        });
        return { content: [{ type: "text", text: `Status: ${res.data?.status}` }] };
      } catch (e) {
        return toolError(e);
      }
    }
  );
}
