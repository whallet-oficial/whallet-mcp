import { createHash } from "node:crypto";
import { loadTokenKey, open, seal } from "./crypto.js";

// ---------------------------------------------------------------------------
// OAuth sem banco: o servidor não guarda a chave de API de ninguém.
//
// - client_id: os metadados do cliente (redirect_uris, nome) selados. Qualquer réplica abre.
// - code: client, redirect_uri, PKCE e a chave de API selados, válidos por 5 minutos.
// - access token: a chave de API selada. Revogar a chave no dashboard mata o token, porque toda
//   chamada passa pela API; /revoke só derruba o token nesta instância (lista em memória).
//
// A chave que sela tudo é MCP_TOKEN_KEY: trocá-la invalida todos os clientes e tokens emitidos.
// ---------------------------------------------------------------------------

const key = loadTokenKey();

const CLIENT_PREFIX = "mcp_c_";
export const ACCESS_TOKEN_PREFIX = "mcp_at_";
const CODE_TTL_MS = 5 * 60 * 1000;
const MAX_REMEMBERED = 10_000;

export interface OAuthClient {
  clientId: string;
  redirectUris: string[];
  clientName?: string;
}

export interface AuthCode {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  apiKey: string;
  expiresAt: number;
  scope?: string;
  resource?: string;
}

type SealedClient = { r: string[]; n?: string };
type SealedCode = { c: string; r: string; ch: string; k: string; exp: number; s?: string; res?: string };
type SealedToken = { c: string; k: string; s?: string };

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("base64url");
}

/** Lembra hashes até `expiresAt`, com teto: a mais antiga sai primeiro (Map mantém a ordem). */
function memory() {
  const entries = new Map<string, number>();
  return {
    has(hash: string, now = Date.now()): boolean {
      const until = entries.get(hash);
      if (until === undefined) return false;
      if (until < now) {
        entries.delete(hash);
        return false;
      }
      return true;
    },
    add(hash: string, expiresAt: number): void {
      if (entries.size >= MAX_REMEMBERED) {
        const oldest = entries.keys().next().value;
        if (oldest !== undefined) entries.delete(oldest);
      }
      entries.set(hash, expiresAt);
    },
  };
}

const usedCodes = memory();
const revokedTokens = memory();

// ---------------------------------------------------------------------------
// Clients
// ---------------------------------------------------------------------------

export function registerClient(redirectUris: string[], clientName?: string): OAuthClient {
  const sealed: SealedClient = { r: redirectUris, ...(clientName ? { n: clientName } : {}) };
  return { clientId: CLIENT_PREFIX + seal("client", sealed, key), redirectUris, clientName };
}

export function getClient(clientId: string): OAuthClient | undefined {
  if (!clientId.startsWith(CLIENT_PREFIX)) return undefined;
  const data = open<SealedClient>("client", clientId.slice(CLIENT_PREFIX.length), key);
  if (!data || !Array.isArray(data.r)) return undefined;
  return { clientId, redirectUris: data.r, clientName: data.n };
}

// ---------------------------------------------------------------------------
// Auth codes
// ---------------------------------------------------------------------------

export function createAuthCode(
  clientId: string,
  redirectUri: string,
  codeChallenge: string,
  apiKey: string,
  scope?: string,
  resource?: string,
): string {
  const sealed: SealedCode = {
    c: sha256(clientId),
    r: redirectUri,
    ch: codeChallenge,
    k: apiKey,
    exp: Date.now() + CODE_TTL_MS,
    ...(scope ? { s: scope } : {}),
    ...(resource ? { res: resource } : {}),
  };
  return seal("code", sealed, key);
}

/**
 * Abre o code e o marca como usado, ou undefined se adulterado, expirado ou já usado. O code fica
 * queimado mesmo se o PKCE falhar depois, como manda o RFC 6749 §4.1.2. "Usado" vale por instância.
 */
export function consumeAuthCode(code: string, clientId: string): AuthCode | undefined {
  const data = open<SealedCode>("code", code, key);
  if (!data) return undefined;
  const hash = sha256(code);
  if (usedCodes.has(hash) || Date.now() > data.exp) return undefined;
  usedCodes.add(hash, data.exp);
  if (data.c !== sha256(clientId)) return undefined;
  return {
    clientId,
    redirectUri: data.r,
    codeChallenge: data.ch,
    apiKey: data.k,
    expiresAt: data.exp,
    scope: data.s,
    resource: data.res,
  };
}

// ---------------------------------------------------------------------------
// Access tokens
// ---------------------------------------------------------------------------

export function issueAccessToken(clientId: string, apiKey: string, scope?: string): string {
  const sealed: SealedToken = { c: sha256(clientId), k: apiKey, ...(scope ? { s: scope } : {}) };
  return ACCESS_TOKEN_PREFIX + seal("token", sealed, key);
}

/** A chave de API por trás do token, ou undefined se adulterado, de outra MCP_TOKEN_KEY ou revogado aqui. */
export function resolveAccessToken(token: string): string | undefined {
  if (!token.startsWith(ACCESS_TOKEN_PREFIX)) return undefined;
  if (revokedTokens.has(sha256(token))) return undefined;
  return open<SealedToken>("token", token.slice(ACCESS_TOKEN_PREFIX.length), key)?.k;
}

/** Só tokens que abrem entram na lista, para que /revoke com lixo não empurre os revogados para fora do teto. */
export function revokeAccessToken(token: string): void {
  if (resolveAccessToken(token) === undefined) return;
  revokedTokens.add(sha256(token), Number.POSITIVE_INFINITY);
}
