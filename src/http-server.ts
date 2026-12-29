import { randomUUID } from "node:crypto";
import { setInterval } from "node:timers";
import { gc } from "bun";
import { heapStats } from "bun:jsc";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { Elysia } from "elysia";
import { startAxiom } from "./axiom.js";
import { BIND_HOST, SERVER_VERSION, MCP_PATHS } from "./config.js";
import { isSessionUnverified, keyId, principalId, setSessionApiKey, type Principal } from "./context.js";
import { checkApiKey } from "./http/api.js";
import { apiKeyAuth, auditDenied, authorizeRequest, unauthorized } from "./http/auth.js";
import {
  BodyTimeoutError,
  BodyTooLargeError,
  bodyParser,
  InvalidJsonError,
  MAX_BODY_BYTES,
  MAX_UNVERIFIED_BODY_BYTES,
  releaseWhenSent,
  ServerBusyError,
} from "./http/body.js";
import { jsonRpcError } from "./http/json-rpc.js";
import { createSessionStore } from "./http/sessions.js";
import { preflight } from "./http/origin.js";
import { oauthRoutes } from "./oauth/routes.js";
import { scrubText } from "./redact.js";
import { createServer } from "./server.js";
import { audit, BUILD, safeArgs, sessionRef } from "./telemetry.js";
import { catalogHash } from "./tools/catalog.js";

/**
 * Sessions live in memory, so every deploy/restart drops them. The spec says an
 * unknown session ID gets 404, which makes the client start a new session; a 400
 * leaves it stuck until the user reconnects.
 */
function unknownSession(principal: Principal): Response {
  audit("session.unknown", { principal: principalId(principal) });
  return jsonRpcError(404, -32001, "Session not found");
}

function plainText(status: number, text: string): Response {
  return new Response(text, { status, headers: { "Content-Type": "text/plain; charset=utf-8" } });
}

/** Sessão parada há mais que isso é fechada (o cliente reabre sozinho ao receber 404) */
const SESSION_IDLE_TTL_MS = Number(process.env.MCP_SESSION_IDLE_TTL_MS ?? 30 * 60 * 1000);
/** Teto de sessões abertas: ~1 MB cada */
const MAX_SESSIONS = Number(process.env.MCP_MAX_SESSIONS ?? 200);
/** Uma chave só não pode expulsar as sessões das outras */
const MAX_SESSIONS_PER_KEY = Number(process.env.MCP_MAX_SESSIONS_PER_KEY ?? 20);
/** Abertas com a API fora do ar, antes de conferir a chave */
const MAX_UNVERIFIED_SESSIONS = 20;
const SWEEP_INTERVAL_MS = 60 * 1000;
/** Máximo do Bun. O keep-alive do SSE sai a cada 15 s; o padrão de 10 s do Bun cortaria o stream antes. */
const IDLE_TIMEOUT_SECONDS = 255;

type Transport = WebStandardStreamableHTTPServerTransport;
type SessionStore = ReturnType<typeof createSessionStore<Transport>>;

const verifying = new Set<string>();

/** Confere em segundo plano a chave que entrou com a API fora do ar. Se ela não voltou, o próximo pedido tenta de novo. */
async function verifyLater(sessions: SessionStore, sessionId: string, apiKey: string): Promise<void> {
  if (verifying.has(sessionId)) return;
  verifying.add(sessionId);
  const keyCheck = await checkApiKey(apiKey);
  verifying.delete(sessionId);
  if (keyCheck === "valid") sessions.markVerified(sessionId);
  if (keyCheck === "invalid") await sessions.close(sessionId);
}

async function openSession(sessions: SessionStore, principal: Principal, verified: boolean): Promise<Transport | undefined> {
  const owner = principalId(principal);
  if (!(await sessions.makeRoom(owner, verified))) return undefined;

  const server = createServer({ readOnly: principal.readOnly });
  const transport: Transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: () => randomUUID(),
    onsessioninitialized: (sid) => {
      sessions.add(sid, transport, [transport, server], owner, verified);
      setSessionApiKey(sid, principal.apiKey);
      audit("session.open", { principal: owner, session: sessionRef(sid), verified }, !verified);
      if (!verified) void verifyLater(sessions, sid, principal.apiKey);
    },
  });
  transport.onclose = () => {
    if (transport.sessionId) sessions.forget(transport.sessionId);
  };

  await server.connect(transport);
  return transport;
}

/** O SDK recusa lotes maiores que este. */
const MAX_AUDITED_BATCH = 100;

/** O pedido como chegou, antes da validação: a chamada recusada pelo schema também fica registrada. */
function auditRequest(body: unknown, principal: Principal, sessionId: string | null): void {
  for (const message of (Array.isArray(body) ? body : [body]).slice(0, MAX_AUDITED_BATCH)) {
    if (message?.method !== "tools/call") continue;
    audit("tool.request", {
      tool: String(message.params?.name).slice(0, 64),
      args: safeArgs(message.params?.arguments),
      principal: principalId(principal),
      session: sessionRef(sessionId),
    }, isSessionUnverified(sessionId ?? undefined));
  }
}

const parseVerified = bodyParser(MAX_BODY_BYTES);
const parseUnverified = bodyParser(MAX_UNVERIFIED_BODY_BYTES);

function mcpRoutes(sessions: SessionStore, path: (typeof MCP_PATHS)[number]) {
  const handleSessionRequest = ({ request, principal }: { request: Request; principal: Principal }) => {
    const sessionId = request.headers.get("mcp-session-id");
    if (!sessionId) return plainText(400, "Invalid or missing session ID");

    const transport = sessions.get(sessionId, principalId(principal));
    if (!transport) return unknownSession(principal);
    return transport.handleRequest(request);
  };

  return new Elysia({ name: `mcp:${path}` })
    .options(path, ({ request }) => preflight(request))
    .use(apiKeyAuth)
    .post(path, async ({ request, body, principal, server }) => {
      const parsedBody = body ?? undefined;
      const sessionId = request.headers.get("mcp-session-id");

      if (sessionId) {
        const transport = sessions.get(sessionId, principalId(principal));
        if (!transport) return unknownSession(principal);
        // Só depois de achar a sessão: antes, uma chave inventada encheria o log.
        auditRequest(parsedBody, principal, sessionId);
        if (!sessions.isVerified(sessionId)) void verifyLater(sessions, sessionId, principal.apiKey);
        return releaseWhenSent(request, await transport.handleRequest(request, { parsedBody }));
      }

      if (!isInitializeRequest(parsedBody)) {
        return jsonRpcError(400, -32000, "Bad Request: No valid session ID provided");
      }
      const keyCheck = await checkApiKey(principal.apiKey, true);
      if (keyCheck === "invalid") {
        return auditDenied(unauthorized(request, "Unauthorized: the API key was refused by Whallet.", "key_refused", true), request, server);
      }
      const transport = await openSession(sessions, principal, keyCheck === "valid" || principal.proven === true);
      if (!transport) return jsonRpcError(503, -32000, "Too many sessions, try again shortly", { "Retry-After": "10" });
      return transport.handleRequest(request, { parsedBody });
    }, {
      // O parser roda antes da autenticação: sem credencial, o corpo nem é lido.
      // Uma sessão verificada prova que a chave vale; antes disso o limite é o de um initialize.
      parse: (context) => {
        const principal = authorizeRequest(context.request);
        if (principal instanceof Response) return null;
        const sessionId = context.request.headers.get("mcp-session-id");
        const owner = principalId(principal);
        // Sessão desconhecida: o handler responde 404, que faz o cliente reconectar, seja qual for o tamanho do corpo.
        if (sessionId !== null && !sessions.get(sessionId, owner)) return null;
        const verified = sessionId !== null && sessions.isVerified(sessionId);
        return (verified ? parseVerified : parseUnverified)(context, keyId(principal));
      },
    })
    .get(path, handleSessionRequest)
    .delete(path, handleSessionRequest);
}

export function createApp() {
  const sessions = createSessionStore<Transport>({
    idleTtlMs: SESSION_IDLE_TTL_MS,
    maxSessions: MAX_SESSIONS,
    maxPerOwner: MAX_SESSIONS_PER_KEY,
    maxUnverified: MAX_UNVERIFIED_SESSIONS,
  });

  const app = new Elysia({ serve: { idleTimeout: IDLE_TIMEOUT_SECONDS } })
    .onError(({ code, error }) => {
      // O Elysia embrulha o que o parser lança num ParseError.
      const cause = error instanceof Error && error.cause ? error.cause : error;
      if (cause instanceof BodyTooLargeError) return jsonRpcError(413, -32600, "Request too large");
      if (cause instanceof BodyTimeoutError) return jsonRpcError(408, -32600, "Request body timed out");
      if (cause instanceof ServerBusyError) {
        return jsonRpcError(503, -32000, "Too many large requests, try again shortly", { "Retry-After": "10" });
      }
      if (cause instanceof InvalidJsonError || code === "PARSE") {
        return jsonRpcError(400, -32700, "Parse error: invalid JSON");
      }
      if (code === "NOT_FOUND") return plainText(404, "Not Found");
      audit("http.internal_error", { error: error instanceof Error ? scrubText(`${error.name}: ${error.message}`).slice(0, 300) : String(code) });
      return jsonRpcError(500, -32603, "Internal error");
    })
    .get("/health", () => {
      const mb = (bytes: number) => Math.round(bytes / 1024 / 1024);
      return {
        status: "ok",
        version: SERVER_VERSION,
        build: BUILD,
        sessions: sessions.size,
        memory: { rssMb: mb(process.memoryUsage().rss), heapMb: mb(heapStats().heapSize) },
      };
    })
    .use(oauthRoutes)
    .use(MCP_PATHS.map((path) => mcpRoutes(sessions, path)));

  return { app, sessions };
}

function main(): void {
  const { app, sessions } = createApp();

  setInterval(async () => {
    await sessions.sweep();
    // O GC do Bun é preguiçoso: sem forçar, o que foi fechado continua ocupando memória.
    // Só roda quando alguma sessão saiu desde a última volta.
    if (sessions.takeClosedCount() > 0) gc(true);
  }, SWEEP_INTERVAL_MS).unref();

  const { AXIOM_TOKEN, AXIOM_LOGS_DATASET } = process.env;
  const flushLogs = AXIOM_TOKEN && AXIOM_LOGS_DATASET ? startAxiom(AXIOM_TOKEN, AXIOM_LOGS_DATASET) : undefined;

  if (!process.env.MCP_TOKEN_KEY?.trim()) {
    console.error("MCP_TOKEN_KEY não definida: usando uma chave temporária; os tokens OAuth não sobrevivem a um restart.");
  }

  const port = parseInt(process.env.MCP_PORT || process.env.PORT || "3002", 10);
  app.listen({ port, hostname: BIND_HOST }, () => {
    console.error(`Whallet MCP Server ${SERVER_VERSION} em http://${BIND_HOST}:${port}/mcp`);
    void catalogHash().then((catalog) => audit("server.start", { catalog, host: BIND_HOST, port }));
  });

  const shutdown = async () => {
    await sessions.closeAll();
    await flushLogs?.();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

if (import.meta.main) main();
