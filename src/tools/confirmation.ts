import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { RequestHandlerExtra } from "@modelcontextprotocol/sdk/shared/protocol.js";
import { ElicitResultSchema, type ServerNotification, type ServerRequest } from "@modelcontextprotocol/sdk/types.js";
import { createHash } from "node:crypto";
import { z } from "zod";
import { UserFacingError } from "../errors.js";
import { open, seal } from "../oauth/crypto.js";
import { memory } from "../oauth/store.js";
import { revealInvisible } from "../redact.js";
import { resolveApiKey } from "../utils/api-key.js";

const TTL_MS = 5 * 60 * 1000;
const MAX_SHOWN_VALUE = 1000;
const used = memory();

export const confirmationParam = {
  confirmationToken: z
    .string()
    .max(1000)
    .optional()
    .describe("Só na segunda chamada: o código que a primeira devolveu, depois que o usuário confirmou."),
};

interface ConfirmationRequest {
  server: McpServer;
  name: string;
  args: Record<string, unknown>;
  confirmationToken: unknown;
  extra: RequestHandlerExtra<ServerRequest, ServerNotification>;
}

/** Prende o código à conta, à ferramenta e aos argumentos exatos que o usuário viu. */
function fingerprint(name: string, args: Record<string, unknown>, sessionId: string | undefined): string {
  return createHash("sha256").update(JSON.stringify([resolveApiKey(sessionId), name, args])).digest("base64url");
}

function describe(name: string, args: Record<string, unknown>): string {
  const lines = Object.entries(args).map(([field, value]) => {
    if (field === "secret") return `- ${field}: [oculto]`;
    if (field === "contentBase64") return `- ${field}: (arquivo)`;
    const text = revealInvisible(JSON.stringify(value));
    // O corte aparece: ninguém aprova sem saber que havia mais.
    const hidden = text.length - MAX_SHOWN_VALUE;
    return `- ${field}: ${hidden > 0 ? `${text.slice(0, MAX_SHOWN_VALUE)}… (+${hidden} caracteres não mostrados)` : text}`;
  });
  return [`${name}`, ...lines].join("\n");
}

function supportsForm(server: McpServer): boolean {
  const elicitation = server.server.getClientCapabilities()?.elicitation as { form?: unknown; url?: unknown } | undefined;
  return Boolean(elicitation && (elicitation.form || !elicitation.url));
}

/**
 * Só volta se a operação foi confirmada. Com elicitation, o cliente pergunta direto à pessoa, sem
 * passar pelo modelo. Sem ela, a primeira chamada não executa nada e devolve um código de uso único:
 * o servidor garante que o que roda é o que foi mostrado, mas quem mostra é o assistente.
 */
export async function requireConfirmation({ server, name, args, confirmationToken, extra }: ConfirmationRequest): Promise<void> {
  const expected = fingerprint(name, args, extra.sessionId);

  if (typeof confirmationToken === "string") {
    const data = open<{ f: string; exp: number }>("confirm", confirmationToken);
    const valid = data && data.f === expected && data.exp > Date.now() && !used.has(confirmationToken);
    if (!valid) {
      throw new UserFacingError("Confirmação inválida, vencida, já usada ou de outros argumentos. Nada foi executado: chame de novo sem confirmationToken.");
    }
    used.add(confirmationToken, data.exp);
    return;
  }

  if (supportsForm(server)) {
    const answer = await extra.sendRequest(
      {
        method: "elicitation/create",
        params: {
          message: `Confirma esta operação na sua conta Whallet?\n\n${describe(name, args)}`,
          requestedSchema: {
            type: "object",
            properties: { confirm: { type: "boolean", title: "Sim, executar" } },
            required: ["confirm"],
          },
        },
      },
      ElicitResultSchema,
      { timeout: TTL_MS, signal: extra.signal },
    ).catch(() => undefined);
    if (!extra.signal.aborted && answer?.action === "accept" && answer.content?.confirm === true) return;
    throw new UserFacingError("O usuário não confirmou. Nada foi executado.");
  }

  const token = seal("confirm", { f: expected, exp: Date.now() + TTL_MS });
  throw new UserFacingError(
    `CONFIRMAÇÃO NECESSÁRIA. Nada foi executado ainda.\n\n${describe(name, args)}\n\n` +
      `Mostre isto ao usuário e pergunte se ele confirma. Só depois do sim, chame ${name} de novo com os mesmos argumentos e ` +
      `confirmationToken="${token}" (vale 5 minutos e uma vez).`,
  );
}
