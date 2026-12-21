import { WHALLET_API_BASE, USER_AGENT } from "../config.js";
import { resolveApiKey } from "../utils/api-key.js";

function normalizePath(path: string): string {
  return path.startsWith("/") ? path : `/${path}`;
}

function buildErrorMessage(status: number, bodyText: string): string {
  let detail = bodyText;
  try {
    const parsed = JSON.parse(bodyText) as { error?: string };
    if (parsed?.error && typeof parsed.error === "string") {
      detail = parsed.error;
    }
  } catch {
    // use raw body
  }
  return `HTTP ${status}: ${detail}`;
}

const COLD_START_STATUSES = new Set([502, 503, 504]);
const COLD_START_DELAYS_MS = [1000, 2000, 4000, 8000];

/**
 * fetch na API da Whallet. Com escala zero, a API responde 502/503 (ou recusa a conexão) enquanto
 * sobe; só GET repete, porque um POST pode ter chegado antes do erro e repetir duplicaria a cobrança.
 */
export async function fetchWhallet(
  url: string,
  init: RequestInit & { attemptTimeoutMs?: number },
  delaysMs: readonly number[] = COLD_START_DELAYS_MS,
): Promise<Response> {
  const { attemptTimeoutMs, ...rest } = init;
  const attempt = () =>
    fetch(url, attemptTimeoutMs ? { ...rest, signal: AbortSignal.timeout(attemptTimeoutMs) } : rest);
  if ((rest.method ?? "GET").toUpperCase() !== "GET") return attempt();

  for (const delay of delaysMs) {
    try {
      const response = await attempt();
      if (!COLD_START_STATUSES.has(response.status)) return response;
      await response.body?.cancel();
    } catch {
      // conexão recusada ou timeout: a API ainda está subindo
    }
    await Bun.sleep(delay);
  }
  return attempt();
}

export type MakeWhalletRequestOptions = {
  path: string;
  apiKey?: string;
  /** MCP streamable session id (HTTP); stdio typically omits. */
  sessionId?: string;
} & Omit<RequestInit, "headers"> & {
    headers?: HeadersInit;
  };

export async function makeWhalletRequest<T = unknown>(
  options: MakeWhalletRequestOptions
): Promise<T> {
  const {
    path,
    apiKey: apiKeyOverride,
    sessionId,
    headers: userHeaders,
    ...fetchInit
  } = options;
  const url = `${WHALLET_API_BASE}${normalizePath(path)}`;
  const authKey = resolveApiKey(sessionId, apiKeyOverride);
  if (!authKey) {
    throw new Error(
      "API key é obrigatória. No HTTP, use Authorization: Bearer ou X-API-Key; em stdio use WHALLET_API_KEY ou --key; opcionalmente passe apiKey na ferramenta."
    );
  }

  const headers: Record<string, string> = {
    Authorization: `Bearer ${authKey}`,
    "Content-Type": "application/json",
    "User-Agent": USER_AGENT,
  };
  if (userHeaders && typeof userHeaders === "object" && !Array.isArray(userHeaders)) {
    Object.assign(headers, userHeaders as Record<string, string>);
  }

  const response = await fetchWhallet(url, {
    ...fetchInit,
    headers,
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(buildErrorMessage(response.status, errorText));
  }

  return response.json() as Promise<T>;
}
