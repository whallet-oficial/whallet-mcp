import { createHash, randomUUID } from "node:crypto";
import { setTimeout } from "node:timers";
import { RESOURCE_URL } from "../config.js";
import type { Principal } from "../context.js";
import { open, seal } from "./crypto.js";

// ---------------------------------------------------------------------------
// OAuth sem banco: o servidor não guarda a chave de API de ninguém.
//
// - client_id: os metadados do cliente (redirect_uris, nome) selados. Qualquer réplica abre.
// - code: client, redirect_uri, PKCE e a chave de API selados, válidos por 5 minutos.
// - access token: a chave de API selada, válida por 1 hora e só para este servidor (audience).
// - refresh token: 30 dias, trocado a cada uso. Reapresentar um já usado derruba a família inteira.
//
// Revogar a chave no dashboard mata tudo, porque toda chamada passa pela API. "Usado" e "revogado"
// ficam na memória desta instância: um restart esquece os dois, até o prazo de cada token.
//
// A chave que sela tudo é MCP_TOKEN_KEY: trocá-la invalida todos os clientes e tokens emitidos.
// ---------------------------------------------------------------------------

const CLIENT_PREFIX = "mcp_c_";
export const ACCESS_TOKEN_PREFIX = "mcp_at_";
const CODE_TTL_MS = 5 * 60 * 1000;
export const ACCESS_TOKEN_TTL_SECONDS = 60 * 60;
const REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const REFRESH_TOKEN_PREFIX = "mcp_rt_";

/** mcp: todas as ferramentas. mcp:read: só as de consulta. */
export type Scope = "mcp" | "mcp:read";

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
  scope: Scope;
}

type SealedClient = { r: string[]; n?: string };
type SealedCode = { c: string; r: string; ch: string; k: string; exp: number; s: Scope };
/** f: família (uma autorização e tudo o que nasce dela). aud: o recurso para o qual vale. */
type SealedToken = { c: string; k: string; s: Scope; exp: number; aud: string; f: string };

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("base64url");
}

/** Lembra hashes até `expiresAt`, com teto: a mais antiga sai primeiro (Map mantém a ordem). */
export function memory() {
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
const usedRefreshTokens = memory();
const revokedFamilies = memory();

// ---------------------------------------------------------------------------
// Clients
// ---------------------------------------------------------------------------

export function registerClient(redirectUris: string[], clientName?: string): OAuthClient {
  const sealed: SealedClient = { r: redirectUris, ...(clientName ? { n: clientName } : {}) };
  return { clientId: CLIENT_PREFIX + seal("client", sealed), redirectUris, clientName };
}

export function getClient(clientId: string): OAuthClient | undefined {
  if (!clientId.startsWith(CLIENT_PREFIX)) return undefined;
  const data = open<SealedClient>("client", clientId.slice(CLIENT_PREFIX.length));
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
  scope: Scope,
): string {
  const sealed: SealedCode = {
    c: sha256(clientId),
    r: redirectUri,
    ch: codeChallenge,
    k: apiKey,
    exp: Date.now() + CODE_TTL_MS,
    s: scope,
  };
  return seal("code", sealed);
}

/**
 * Abre o code e o marca como usado, ou undefined se adulterado, expirado ou já usado. O code fica
 * queimado mesmo se o PKCE falhar depois, como manda o RFC 6749 §4.1.2. "Usado" vale por instância.
 */
export function consumeAuthCode(code: string, clientId: string): AuthCode | undefined {
  const data = open<SealedCode>("code", code);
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
  };
}

// ---------------------------------------------------------------------------
// Access and refresh tokens
// ---------------------------------------------------------------------------

export interface TokenPair {
  accessToken: string;
  refreshToken: string;
  scope: Scope;
}

export function issueTokens(clientId: string, apiKey: string, scope: Scope, family: string = randomUUID()): TokenPair {
  const claims = { c: sha256(clientId), k: apiKey, s: scope, aud: RESOURCE_URL, f: family };
  const access: SealedToken = { ...claims, exp: Date.now() + ACCESS_TOKEN_TTL_SECONDS * 1000 };
  const refresh: SealedToken = { ...claims, exp: Date.now() + REFRESH_TOKEN_TTL_MS };
  return {
    accessToken: ACCESS_TOKEN_PREFIX + seal("token", access),
    refreshToken: REFRESH_TOKEN_PREFIX + seal("refresh", refresh),
    scope,
  };
}

/** Tokens de antes da validade e da audience não têm `exp` nem `aud`: caem aqui e o cliente reconecta. */
function openToken(purpose: "token" | "refresh", token: string): SealedToken | undefined {
  const prefix = purpose === "token" ? ACCESS_TOKEN_PREFIX : REFRESH_TOKEN_PREFIX;
  if (!token.startsWith(prefix)) return undefined;
  const data = open<SealedToken>(purpose, token.slice(prefix.length));
  if (!data || data.aud !== RESOURCE_URL || !(data.exp > Date.now()) || revokedFamilies.has(data.f)) return undefined;
  return data;
}

/** Quem está por trás do token, ou undefined se adulterado, vencido, de outro servidor ou revogado. */
export function resolveAccessToken(token: string): Principal | undefined {
  const data = openToken("token", token);
  return data && { apiKey: data.k, readOnly: data.s !== "mcp", proven: true };
}

function revokeFamily(family: string): void {
  revokedFamilies.add(family, Date.now() + REFRESH_TOKEN_TTL_MS);
}

/** A chave de API de um refresh token que ainda pode ser usado, sem gastá-lo. */
export function peekRefreshToken(token: string): string | undefined {
  return openToken("refresh", token)?.k;
}

/**
 * Quando o access token vence no meio de chamadas paralelas, o cliente renova várias vezes com o
 * mesmo refresh token. Nessa janela a resposta é o mesmo par; só depois dela a repetição é roubo.
 */
const ROTATION_GRACE_MS = 30_000;
const recentRotations = new Map<string, { tokens: TokenPair; until: number }>();

/** Troca o refresh token por um par novo. Já usado: alguém tem uma cópia, então a família toda cai. */
export function rotateRefreshToken(token: string, clientId: string): TokenPair | undefined {
  const data = openToken("refresh", token);
  if (!data || data.c !== sha256(clientId)) return undefined;
  const hash = sha256(token);
  const recent = recentRotations.get(hash);
  if (recent && recent.until > Date.now()) return recent.tokens;
  if (usedRefreshTokens.has(hash)) {
    revokeFamily(data.f);
    return undefined;
  }
  usedRefreshTokens.add(hash, data.exp);
  const tokens = issueTokens(clientId, data.k, data.s, data.f);
  recentRotations.set(hash, { tokens, until: Date.now() + ROTATION_GRACE_MS });
  setTimeout(() => recentRotations.delete(hash), ROTATION_GRACE_MS).unref();
  return tokens;
}

/** Derruba a autorização inteira: o access e o refresh token de uma mesma conexão caem juntos. */
export function revokeToken(token: string): boolean {
  const data = openToken("token", token) ?? openToken("refresh", token);
  if (data) revokeFamily(data.f);
  return data !== undefined;
}
