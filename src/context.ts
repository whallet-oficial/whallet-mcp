import { createHash } from "node:crypto";

/** De quem é a requisição: a chave de API e se o acesso é só de leitura. */
export interface Principal {
  apiKey: string;
  readOnly: boolean;
  /** Veio num token deste servidor, que só sai depois de a API aceitar a chave. */
  proven?: boolean;
}

/** Identifica a chave sem expor o valor, seja qual for o acesso. */
export function keyId({ apiKey }: Principal): string {
  return createHash("sha256").update(`whallet-mcp:${apiKey}`).digest("hex").slice(0, 16);
}

/** Identifica o dono, chave e acesso: serve para log e para prender a sessão a quem a abriu. */
export function principalId(principal: Principal): string {
  const hash = keyId(principal);
  return principal.readOnly ? `${hash}:read` : hash;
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
