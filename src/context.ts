import { createHash } from "node:crypto";

/** De quem é a requisição: a chave de API e se o acesso é só de leitura. */
export interface Principal {
  apiKey: string;
  readOnly: boolean;
  /** Veio num token deste servidor, que só sai depois de a API aceitar a chave. */
  proven?: boolean;
}

/** Identifica o dono sem expor a chave: serve para log e para prender a sessão a quem a abriu. */
export function principalId({ apiKey, readOnly }: Principal): string {
  const hash = createHash("sha256").update(`whallet-mcp:${apiKey}`).digest("hex").slice(0, 16);
  return readOnly ? `${hash}:read` : hash;
}

/** Per MCP streamable session id → API key (HTTP multi-tenant). */
const sessionApiKeys = new Map<string, string>();

export function setSessionApiKey(sessionId: string, apiKey: string): void {
  sessionApiKeys.set(sessionId, apiKey);
}

export function getSessionApiKey(sessionId: string | undefined): string | undefined {
  if (!sessionId) return undefined;
  return sessionApiKeys.get(sessionId);
}

export function clearSessionApiKey(sessionId: string): void {
  sessionApiKeys.delete(sessionId);
}
