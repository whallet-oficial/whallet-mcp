import { z } from "zod";
import { makeWhalletRequest } from "../http/api.js";
import { apiKeyParam, buildQuery, listParams, paginationHint, toolError, type ToolRegistrar } from "./shared.js";

const pixDest = z
  .object({
    type: z.enum(["CPF", "CNPJ", "PHONE", "EMAIL", "RANDOM", "BR_CODE"]),
    key: z.string(),
  })
  .strict();

export function registerPixSendTools(server: ToolRegistrar) {
  server.tool(
    "sendPix",
    "MOVE DINHEIRO: com uma chave de produção (whk_ sem test_), envia um PIX real e irreversível. Confirme valor e chave de destino com o usuário antes. Envia PIX para a chave de um terceiro (fornecedor, parceiro); para sacar para a própria conta, use createPayout. A taxa é descontada do valor. Repetir o mesmo externalId com o mesmo valor devolve o envio que já existe, em qualquer status, em vez de mandar outro PIX: depois de um timeout, chame de novo com o mesmo externalId. Com outro valor dá erro. Se o envio voltou FAILED, tente de novo com outro externalId. No Modo Teste nenhum PIX sai: o pedido é validado e, se válido, responde 400.",
    {
      apiKey: apiKeyParam(),
      externalId: z
        .string()
        .describe("Obrigatório: identificador único no seu sistema; é ele que evita envio em dobro."),
      amount: z.number().int().min(100).describe("Valor em centavos, mínimo 100."),
      pix: pixDest,
      description: z.string().optional(),
    },
    async (params, extra) => {
      const p = params as any;
      try {
        const body: Record<string, unknown> = {
          externalId: p.externalId,
          amount: p.amount,
          pix: p.pix,
        };
        if (p.description) body.description = p.description;

        const res = await makeWhalletRequest<any>({
          path: "/pix/send",
          apiKey: p.apiKey,
          sessionId: extra.sessionId,
          method: "POST",
          body: JSON.stringify(body),
        });
        return { content: [{ type: "text", text: JSON.stringify(res.data, null, 2) }] };
      } catch (e) {
        return toolError(e);
      }
    }
  );

  server.tool(
    "getPixTransaction",
    "Busca um envio PIX pelo id (obrigatório); externalId é apenas informativo adicional.",
    {
      apiKey: apiKeyParam(),
      id: z.string(),
      externalId: z.string().optional(),
    },
    async (params, extra) => {
      const p = params as any;
      try {
        const res = await makeWhalletRequest<any>({
          path: `/pix/get${buildQuery({ id: p.id, externalId: p.externalId })}`,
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
    "listPixTransactions",
    "Lista os PIX enviados a terceiros, com paginação.",
    {
      apiKey: apiKeyParam(),
      ...listParams,
      id: z.string().optional(),
      externalId: z.string().optional(),
    },
    async (params, extra) => {
      const p = params as any;
      try {
        const res = await makeWhalletRequest<any>({
          path: `/pix/list${buildQuery({
            after: p.after,
            before: p.before,
            limit: p.limit,
            startDate: p.startDate,
            endDate: p.endDate,
            id: p.id,
            externalId: p.externalId,
          })}`,
          apiKey: p.apiKey,
          sessionId: extra.sessionId,
          method: "GET",
        });
        const rows =
          res.data?.map((t: any, i: number) => `${i + 1}. ${t.id} — ${t.status}`).join("\n") || "Nenhuma.";
        return { content: [{ type: "text", text: `${rows}${paginationHint(res.pagination)}` }] };
      } catch (e) {
        return toolError(e);
      }
    }
  );
}
