import { z } from "zod";
import { makeWhalletRequest } from "../http/api.js";
import { apiKeyParam, buildQuery, paginationHint, toolError, type ToolRegistrar } from "./shared.js";

const pixDest = z
  .object({
    type: z.enum(["CPF", "CNPJ", "PHONE", "EMAIL", "RANDOM", "BR_CODE"]),
    key: z.string(),
  })
  .strict();

export function registerPayoutTools(server: ToolRegistrar) {
  server.tool(
    "createPayout",
    "MOVE DINHEIRO: com uma chave de produção (whk_ sem test_), saca saldo real. Confirme valor e chave com o usuário antes. Saca o saldo da conta Whallet para uma chave PIX do mesmo CNPJ da conta; para pagar um terceiro, use sendPix. Repetir o mesmo externalId com o mesmo valor devolve o saque que já existe, em qualquer status, em vez de sacar de novo: depois de um timeout, chame de novo com o mesmo externalId. Com outro valor dá erro. Se o saque voltou FAILED, tente de novo com outro externalId. Sem externalId não há essa proteção.",
    {
      apiKey: apiKeyParam(),
      amount: z.number().int().min(350).describe("Valor em centavos, mínimo 350 (R$ 3,50). A taxa é descontada desse valor."),
      pix: pixDest.describe("Chave PIX de destino, do mesmo CNPJ da conta."),
      externalId: z
        .string()
        .optional()
        .describe("Seu identificador do saque. Mande sempre: é ele que evita saque em dobro quando a chamada é repetida."),
      description: z.string().optional(),
    },
    async (params, extra) => {
      const p = params as any;
      try {
        const body: Record<string, unknown> = {
          amount: p.amount,
          pix: p.pix,
        };
        if (p.externalId) body.externalId = p.externalId;
        if (p.description) body.description = p.description;

        const res = await makeWhalletRequest<any>({
          path: "/payouts/create",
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
              text: `Payout ${d.id} — ${d.status} — ${d.amount} centavos — ext ${d.externalId ?? "—"}`,
            },
          ],
        };
      } catch (e) {
        return toolError(e);
      }
    }
  );

  server.tool(
    "getPayout",
    "Busca payout por id ou externalId.",
    {
      apiKey: apiKeyParam(),
      id: z.string().optional(),
      externalId: z.string().optional(),
    },
    async (params, extra) => {
      const p = params as any;
      try {
        const res = await makeWhalletRequest<any>({
          path: `/payouts/get${buildQuery({ id: p.id, externalId: p.externalId })}`,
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
    "listPayouts",
    "Lista payouts.",
    {
      apiKey: apiKeyParam(),
      after: z.string().optional(),
      before: z.string().optional(),
      limit: z.number().min(1).max(100).optional(),
      id: z.string().optional(),
      startDate: z.string().optional().describe("YYYY-MM-DD"),
      endDate: z.string().optional().describe("YYYY-MM-DD"),
    },
    async (params, extra) => {
      const p = params as any;
      try {
        const res = await makeWhalletRequest<any>({
          path: `/payouts/list${buildQuery({
            after: p.after,
            before: p.before,
            limit: p.limit,
            id: p.id,
            startDate: p.startDate,
            endDate: p.endDate,
          })}`,
          apiKey: p.apiKey,
          sessionId: extra.sessionId,
          method: "GET",
        });
        const rows =
          res.data?.map((t: any, i: number) => `${i + 1}. ${t.id} — ${t.status} — ${t.externalId ?? "—"}`).join("\n") ||
          "Nenhum payout.";
        return { content: [{ type: "text", text: `${rows}${paginationHint(res.pagination)}` }] };
      } catch (e) {
        return toolError(e);
      }
    }
  );
}
