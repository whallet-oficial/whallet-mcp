import { randomUUID } from "node:crypto";
import { setInterval } from "node:timers";
import { gc } from "bun";
import { heapStats } from "bun:jsc";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { Elysia } from "elysia";
import { SERVER_VERSION } from "./config.js";
import { setSessionApiKey } from "./context.js";
import { apiKeyAuth } from "./http/auth.js";
import { BodyTooLargeError, InvalidJsonError, parseBody } from "./http/body.js";
import { jsonRpcError } from "./http/json-rpc.js";
import { createSessionStore } from "./http/sessions.js";
import { oauthRoutes } from "./oauth/routes.js";
import { createServer } from "./server.js";

/**
 * Sessions live in memory, so every deploy/restart drops them. The spec says an
 * unknown session ID gets 404, which makes the client start a new session; a 400
 * leaves it stuck until the user reconnects.
 */
function unknownSession(): Response {
  return jsonRpcError(404, -32001, "Session not found");
}

function plainText(status: number, text: string): Response {
  return new Response(text, { status, headers: { "Content-Type": "text/plain; charset=utf-8" } });
}

/** Sessão parada há mais que isso é fechada (o cliente reabre sozinho ao receber 404) */
const SESSION_IDLE_TTL_MS = Number(process.env.MCP_SESSION_IDLE_TTL_MS ?? 30 * 60 * 1000);
/** Teto de sessões abertas: ~1 MB cada */
const MAX_SESSIONS = Number(process.env.MCP_MAX_SESSIONS ?? 200);
const SWEEP_INTERVAL_MS = 60 * 1000;
/** Máximo do Bun. O keep-alive do SSE sai a cada 15 s; o padrão de 10 s do Bun cortaria o stream antes. */
const IDLE_TIMEOUT_SECONDS = 255;

type Transport = WebStandardStreamableHTTPServerTransport;
type SessionStore = ReturnType<typeof createSessionStore<Transport>>;

async function openSession(sessions: SessionStore, apiKey: string): Promise<Transport> {
  await sessions.makeRoom();

  const server = createServer();
  const transport: Transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: () => randomUUID(),
    onsessioninitialized: (sid) => {
      sessions.add(sid, transport, [transport, server]);
      setSessionApiKey(sid, apiKey);
    },
  });
  transport.onclose = () => {
    if (transport.sessionId) sessions.forget(transport.sessionId);
  };

  await server.connect(transport);
  return transport;
}

function mcpRoutes(sessions: SessionStore) {
  const handleSessionRequest = ({ request, validatedApiKey }: { request: Request; validatedApiKey: string }) => {
    const sessionId = request.headers.get("mcp-session-id");
    if (!sessionId) return plainText(400, "Invalid or missing session ID");

    const transport = sessions.get(sessionId);
    if (!transport) return unknownSession();
    setSessionApiKey(sessionId, validatedApiKey);
    return transport.handleRequest(request);
  };

  return new Elysia({ name: "mcp" })
    .use(apiKeyAuth)
    .post("/mcp", async ({ request, body, validatedApiKey }) => {
      const parsedBody = body ?? undefined;
      const sessionId = request.headers.get("mcp-session-id");

      if (sessionId) {
        const transport = sessions.get(sessionId);
        if (!transport) return unknownSession();
        setSessionApiKey(sessionId, validatedApiKey);
        return transport.handleRequest(request, { parsedBody });
      }

      if (!isInitializeRequest(parsedBody)) {
        return jsonRpcError(400, -32000, "Bad Request: No valid session ID provided");
      }
      const transport = await openSession(sessions, validatedApiKey);
      return transport.handleRequest(request, { parsedBody });
    }, { parse: parseBody })
    .get("/mcp", handleSessionRequest)
    .delete("/mcp", handleSessionRequest);
}

export function createApp() {
  const sessions = createSessionStore<Transport>({
    idleTtlMs: SESSION_IDLE_TTL_MS,
    maxSessions: MAX_SESSIONS,
  });

  const app = new Elysia({ serve: { idleTimeout: IDLE_TIMEOUT_SECONDS } })
    .onError(({ code, error }) => {
      // O Elysia embrulha o que o parser lança num ParseError.
      const cause = error instanceof Error && error.cause ? error.cause : error;
      if (cause instanceof BodyTooLargeError) return jsonRpcError(413, -32600, "Request too large");
      if (cause instanceof InvalidJsonError || code === "PARSE") {
        return jsonRpcError(400, -32700, "Parse error: invalid JSON");
      }
      if (code === "NOT_FOUND") return plainText(404, "Not Found");
      console.error("Erro não tratado:", error);
      return jsonRpcError(500, -32603, "Internal error");
    })
    .get("/health", () => {
      const mb = (bytes: number) => Math.round(bytes / 1024 / 1024);
      return {
        status: "ok",
        version: SERVER_VERSION,
        sessions: sessions.size,
        memory: { rssMb: mb(process.memoryUsage().rss), heapMb: mb(heapStats().heapSize) },
      };
    })
    .use(oauthRoutes)
    .use(mcpRoutes(sessions));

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

  const port = parseInt(process.env.MCP_PORT || process.env.PORT || "3002", 10);
  app.listen(port, () => {
    console.error(`Whallet MCP Server ${SERVER_VERSION} em http://localhost:${port}/mcp`);
  });

  const shutdown = async () => {
    await sessions.closeAll();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

if (import.meta.main) main();
