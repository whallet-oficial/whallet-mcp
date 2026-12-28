import { SERVER_NAME, SERVER_VERSION } from "./config.js";
import { scrubText } from "./redact.js";

/** SHA do commit da imagem (ver Dockerfile); "dev" fora dela. */
export const BUILD = process.env.MCP_BUILD_SHA || "dev";

export interface AuditEvent {
  ts: Date;
  event: string;
  fields: Record<string, unknown>;
}

const listeners = new Set<(event: AuditEvent) => void>();

/** Quem mais recebe os eventos além do stderr. Devolve como parar de ouvir. */
export function onAudit(listener: (event: AuditEvent) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

const WINDOW_MS = 60_000;
const MAX_ANONYMOUS_PER_WINDOW = 120;
/** Eventos que qualquer um provoca sem uma credencial válida. Sem teto, encheriam o log e a cota do Axiom. */
const ANONYMOUS = new Set(["auth.denied", "oauth.register", "oauth.authorize", "oauth.token", "session.unknown"]);
const windows = new Map<string, { start: number; count: number }>();

/** true: descarta. A janela seguinte registra quantos caíram. */
function overLimit(event: string): boolean {
  const now = Date.now();
  const window = windows.get(event);
  if (window && now - window.start < WINDOW_MS) return ++window.count > MAX_ANONYMOUS_PER_WINDOW;
  windows.set(event, { start: now, count: 1 });
  const dropped = (window?.count ?? 0) - MAX_ANONYMOUS_PER_WINDOW;
  if (dropped > 0) audit("audit.suppressed", { of: event, dropped });
  return false;
}

/**
 * Um evento de auditoria. Nunca passe chave, token ou valor de argumento sem safeArgs.
 * `unverified`: veio de uma chave ainda não conferida, então entra no teto.
 */
export function audit(event: string, fields: Record<string, unknown> = {}, unverified = false): void {
  const anonymous = ANONYMOUS.has(event) && fields.outcome !== "ok";
  if ((anonymous || unverified) && overLimit(event)) return;
  const ts = new Date();
  // stderr: no stdio, o stdout é o canal do protocolo.
  console.error(JSON.stringify({ ts: ts.toISOString(), service: SERVER_NAME, version: SERVER_VERSION, build: BUILD, event, ...fields }));
  for (const listener of listeners) listener({ ts, event, fields });
}

/** O id da sessão dá acesso a ela junto com a chave: no log vai só um pedaço. */
export function sessionRef(sessionId: string | undefined | null): string | undefined {
  return sessionId?.slice(0, 8);
}

/** Argumentos cujo valor ajuda a investigar e não identifica ninguém. Os outros entram só com o tipo. */
const LOGGED_ARGS = new Set(["id", "disputeId", "amount", "limit", "method", "methods", "status", "events", "contentType"]);

export function safeArgs(args: unknown): Record<string, unknown> {
  if (typeof args !== "object" || args === null) return {};
  return Object.fromEntries(
    Object.entries(args).slice(0, 50).map(([name, value]) => [
      name.slice(0, 64),
      LOGGED_ARGS.has(name) ? scrubText(JSON.stringify(value) ?? "").slice(0, 200) : `<${Array.isArray(value) ? "array" : typeof value}>`,
    ]),
  );
}
