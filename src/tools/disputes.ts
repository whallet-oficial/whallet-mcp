import { z } from "zod";
import { makeWhalletRequest } from "../http/api.js";
import { apiKeyParam, buildQuery, paginationHint, toolError, type ToolRegistrar } from "./shared.js";

const disputeStatus = z.enum(["PENDING", "ACCEPTED", "REJECTED", "EXPIRED"]);
const MAX_EVIDENCE_BYTES = 10 * 1024 * 1024;

const EXTENSIONS: Record<string, string[]> = {
  "image/jpeg": [".jpg", ".jpeg"],
  "image/png": [".png"],
  "application/pdf": [".pdf"],
};

export function registerDisputeTools(server: ToolRegistrar) {
  server.tool(
    "listDisputes",
    "Lista disputas (MED no Pix, chargeback no cartão) abertas sobre vendas da loja.",
    {
      apiKey: apiKeyParam(),
      after: z.string().optional(),
      before: z.string().optional(),
      limit: z.number().int().min(1).max(100).optional(),
      id: z.string().optional(),
      status: z.array(disputeStatus).optional().describe("PENDING aberta, ACCEPTED ganha, REJECTED perdida."),
      paymentMethodKind: z.enum(["PIX", "PIX_QRCODE", "CARD", "BOLETO"]).optional(),
    },
    async (params, extra) => {
      const p = params as any;
      try {
        const query = new URLSearchParams(
          buildQuery({ after: p.after, before: p.before, limit: p.limit, id: p.id, paymentMethodKind: p.paymentMethodKind }).slice(1),
        );
        for (const status of p.status ?? []) query.append("status", status);
        const qs = query.toString();
        const res = await makeWhalletRequest<any>({
          path: `/disputes/list${qs ? `?${qs}` : ""}`,
          apiKey: p.apiKey,
          sessionId: extra.sessionId,
          method: "GET",
        });
        const rows =
          res.data
            ?.map(
              (d: any, i: number) =>
                `${i + 1}. ${d.id} — ${d.status ?? "—"} — ${d.amount ?? "—"} centavos — ${d.reasonLabel ?? d.reason ?? ""} — prazo: ${d.expiresAt ?? "—"}${d.canSubmitEvidence ? " — aceita evidência" : ""}`,
            )
            .join("\n") || "Nenhuma disputa.";
        return { content: [{ type: "text", text: `${rows}${paginationHint(res.pagination)}` }] };
      } catch (e) {
        return toolError(e);
      }
    }
  );

  server.tool(
    "getDispute",
    "Busca uma disputa pelo id (dsp_...), com a venda contestada e se ainda aceita evidência.",
    {
      apiKey: apiKeyParam(),
      id: z.string(),
    },
    async (params, extra) => {
      const p = params as any;
      try {
        const res = await makeWhalletRequest<any>({
          path: `/disputes/get${buildQuery({ id: p.id })}`,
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
    "listDisputeEvidence",
    "Lista as evidências enviadas para uma disputa e o status de cada uma.",
    {
      apiKey: apiKeyParam(),
      disputeId: z.string(),
      after: z.string().optional(),
      before: z.string().optional(),
      limit: z.number().int().min(1).max(100).optional(),
    },
    async (params, extra) => {
      const p = params as any;
      try {
        const res = await makeWhalletRequest<any>({
          path: `/disputes/evidence/list${buildQuery({
            disputeId: p.disputeId,
            after: p.after,
            before: p.before,
            limit: p.limit,
          })}`,
          apiKey: p.apiKey,
          sessionId: extra.sessionId,
          method: "GET",
        });
        const rows =
          res.data?.map((e: any, i: number) => `${i + 1}. ${e.id} — ${e.fileName} — ${e.status}`).join("\n") ||
          "Nenhuma evidência.";
        return { content: [{ type: "text", text: `${rows}${paginationHint(res.pagination)}` }] };
      } catch (e) {
        return toolError(e);
      }
    }
  );

  server.tool(
    "submitDisputeEvidence",
    "Envia um arquivo de evidência (JPG, PNG ou PDF até 10 MB) para uma disputa que aceita evidência (canSubmitEvidence em getDispute). Reserva o envio, sobe o arquivo e confirma.",
    {
      apiKey: apiKeyParam(),
      disputeId: z.string(),
      fileName: z.string().min(1).max(200).describe("Nome com extensão .jpg, .jpeg, .png ou .pdf, combinando com contentType."),
      contentType: z.enum(["image/jpeg", "image/png", "application/pdf"]),
      contentBase64: z.string().min(1).describe("Conteúdo do arquivo em base64."),
    },
    async (params, extra) => {
      const p = params as any;
      try {
        const extensions = EXTENSIONS[p.contentType] ?? [];
        if (!extensions.some((ext) => p.fileName.toLowerCase().endsWith(ext))) {
          throw new Error(`fileName precisa terminar em ${extensions.join(" ou ")} para ${p.contentType}.`);
        }
        const bytes = Buffer.from(p.contentBase64, "base64");
        if (bytes.length === 0 || bytes.length > MAX_EVIDENCE_BYTES) {
          throw new Error("O arquivo precisa ter entre 1 byte e 10 MB.");
        }

        const reserved = await makeWhalletRequest<any>({
          path: "/disputes/evidence",
          apiKey: p.apiKey,
          sessionId: extra.sessionId,
          method: "POST",
          body: JSON.stringify({
            disputeId: p.disputeId,
            fileName: p.fileName,
            contentType: p.contentType,
            fileSize: bytes.length,
          }),
        });
        const evidence = reserved.data;

        const upload = await fetch(evidence.uploadUrl, {
          method: "PUT",
          headers: { "Content-Type": p.contentType },
          body: bytes,
        });
        if (!upload.ok) throw new Error(`Upload da evidência ${evidence.id} recusado: HTTP ${upload.status}`);

        const confirmed = await makeWhalletRequest<any>({
          path: "/disputes/evidence/confirm",
          apiKey: p.apiKey,
          sessionId: extra.sessionId,
          method: "POST",
          body: JSON.stringify({ id: evidence.id }),
        });
        return {
          content: [
            { type: "text", text: `Evidência ${confirmed.data?.id ?? evidence.id} enviada — status: ${confirmed.data?.status}` },
          ],
        };
      } catch (e) {
        return toolError(e);
      }
    }
  );
}
