import { z } from "zod";
import { isLoopback, WHALLET_API_BASE } from "../config.js";
import { UserFacingError } from "../errors.js";
import { makeWhalletRequest } from "../http/api.js";
import { buildQuery, paginationHint, toolError, type ToolRegistrar } from "./shared.js";

const disputeStatus = z.enum(["PENDING", "ACCEPTED", "REJECTED", "EXPIRED"]);
const MAX_EVIDENCE_BYTES = 10 * 1024 * 1024;

const EXTENSIONS: Record<string, string[]> = {
  "image/jpeg": [".jpg", ".jpeg"],
  "image/png": [".png"],
  "application/pdf": [".pdf"],
};

const UPLOAD_TIMEOUT_MS = 120_000;

/** O arquivo só sobe para um host público por HTTPS; com a API na própria máquina, também para ela. */
function uploadTarget(raw: unknown): string {
  const url = URL.canParse(String(raw)) ? new URL(String(raw)) : undefined;
  if (url && isLoopback(url.hostname) && isLoopback(new URL(WHALLET_API_BASE).hostname)) return url.href;
  const isIp = !url || url.hostname.startsWith("[") || /^[\d.]+$/.test(url.hostname);
  const isInternal = !url?.hostname.includes(".") || /\.(local|internal|localhost)\.?$/.test(url.hostname);
  if (!url || url.protocol !== "https:" || isIp || isInternal) {
    throw new UserFacingError("A API devolveu um endereço de upload inválido; nada foi enviado.");
  }
  return url.href;
}

export function registerDisputeTools(server: ToolRegistrar) {
  server.tool(
    "listDisputes",
    "Lista disputas (MED no Pix, chargeback no cartão) abertas sobre vendas da loja.",
    {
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
      id: z.string(),
    },
    async (params, extra) => {
      const p = params as any;
      try {
        const res = await makeWhalletRequest<any>({
          path: `/disputes/get${buildQuery({ id: p.id })}`,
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
          throw new UserFacingError(`fileName precisa terminar em ${extensions.join(" ou ")} para ${p.contentType}.`);
        }
        const bytes = Buffer.from(p.contentBase64, "base64");
        if (bytes.length === 0 || bytes.length > MAX_EVIDENCE_BYTES) {
          throw new UserFacingError("O arquivo precisa ter entre 1 byte e 10 MB.");
        }

        const reserved = await makeWhalletRequest<any>({
          path: "/disputes/evidence",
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

        const upload = await fetch(uploadTarget(evidence.uploadUrl), {
          method: "PUT",
          redirect: "error",
          signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
          headers: { "Content-Type": p.contentType },
          body: bytes,
        });
        if (!upload.ok) throw new UserFacingError(`Upload da evidência ${evidence.id} recusado: HTTP ${upload.status}`);

        const confirmed = await makeWhalletRequest<any>({
          path: "/disputes/evidence/confirm",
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
