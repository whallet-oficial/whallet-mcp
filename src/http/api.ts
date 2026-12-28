import { WHALLET_API_BASE, USER_AGENT } from "../config.js";
import { UserFacingError } from "../errors.js";
import { redact, scrubText } from "../redact.js";
import { resolveApiKey } from "../utils/api-key.js";

function normalizePath(path: string): string {
  return path.startsWith("/") ? path : `/${path}`;
}

/** Só repassa o `error` do contrato da API; corpo cru (HTML, stack trace) não sai daqui. */
function buildErrorMessage(status: number, bodyText: string): string {
  try {
    const parsed = JSON.parse(bodyText) as { error?: unknown };
    if (typeof parsed?.error === "string") return `HTTP ${status}: ${scrubText(parsed.error).slice(0, 500)}`;
  } catch {
    // corpo que não é JSON
  }
  return `HTTP ${status}: a API da Whallet recusou a chamada sem detalhar o motivo.`;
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
    // redirect: "error": a API não redireciona, e seguir um redirect levaria a chamada a outro endereço.
    fetch(url, { ...rest, redirect: "error", ...(attemptTimeoutMs ? { signal: AbortSignal.timeout(attemptTimeoutMs) } : {}) });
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

const REQUEST_TIMEOUT_MS = 60_000;

export type MakeWhalletRequestOptions = {
  path: string;
  /** MCP streamable session id (HTTP); stdio não tem. */
  sessionId?: string;
  method: "GET" | "POST";
  body?: string;
};

export async function makeWhalletRequest<T = unknown>(options: MakeWhalletRequestOptions): Promise<T> {
  const { path, sessionId, method, body } = options;
  const apiKey = resolveApiKey(sessionId);
  if (!apiKey) {
    throw new UserFacingError("API key é obrigatória. No HTTP, conecte por OAuth ou use Authorization: Bearer; em stdio use WHALLET_API_KEY ou --key.");
  }

  let response: Response;
  try {
    response = await fetchWhallet(`${WHALLET_API_BASE}${normalizePath(path)}`, {
      method,
      body,
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        "User-Agent": USER_AGENT,
      },
      attemptTimeoutMs: REQUEST_TIMEOUT_MS,
    });
  } catch {
    throw new UserFacingError(
      method === "GET"
        ? "Não foi possível falar com a API da Whallet. Tente de novo em instantes."
        : "A API da Whallet não respondeu e a operação pode ter sido feita. Consulte o resultado antes de repetir.",
    );
  }

  if (!response.ok) throw new UserFacingError(buildErrorMessage(response.status, await response.text()));

  const payload: unknown = await response.json().catch(() => null);
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
    throw new UserFacingError("A API da Whallet respondeu num formato inesperado.");
  }
  return redact(payload) as T;
}

/**
 * Pergunta à API se a chave vale. `quick` faz uma tentativa curta, para não segurar a abertura da
 * sessão enquanto a API sobe (o Core escala a zero); o padrão insiste por alguns segundos.
 */
export async function checkApiKey(apiKey: string, quick = false): Promise<"valid" | "invalid" | "unavailable"> {
  try {
    const resp = await fetchWhallet(`${WHALLET_API_BASE}/stores/get`, {
      method: "GET",
      headers: { Authorization: `Bearer ${apiKey}`, "User-Agent": USER_AGENT },
      attemptTimeoutMs: quick ? 3000 : 8000,
    }, quick ? [] : undefined);
    if (resp.status === 200) return "valid";
    if (resp.status === 401 || resp.status === 403) {
      // Chave com escopo sem STORE:READ: autenticou, só não pode ler a loja.
      const body = (await resp.json().catch(() => null)) as { code?: unknown } | null;
      return body?.code === "INSUFFICIENT_PERMISSIONS" ? "valid" : "invalid";
    }
    return "unavailable";
  } catch {
    return "unavailable";
  }
}
