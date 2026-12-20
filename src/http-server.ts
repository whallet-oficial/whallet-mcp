import express from "express";
import type { ErrorRequestHandler, Express, Request, RequestHandler, Response } from "express";
import { randomUUID } from "node:crypto";
import { setInterval } from "node:timers";
import { gc } from "bun";
import { heapStats } from "bun:jsc";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { SERVER_VERSION } from "./config.js";
import { setSessionApiKey } from "./context.js";
import {
  type RequestWithValidatedApiKey,
  validateApiKeyMiddleware,
} from "./http/middleware.js";
import { createSessionStore } from "./http/sessions.js";
import { oauthRouter } from "./oauth/routes.js";
import { createServer } from "./server.js";

function jsonRpcError(res: Response, status: number, code: number, message: string): void {
  res.status(status).json({ jsonrpc: "2.0", error: { code, message }, id: null });
}

/**
 * Sessions live in memory, so every deploy/restart drops them. The spec says an
 * unknown session ID gets 404, which makes the client start a new session; a 400
 * leaves it stuck until the user reconnects.
 */
function unknownSession(res: Response): void {
  jsonRpcError(res, 404, -32001, "Session not found");
}

/** Sessão parada há mais que isso é fechada (o cliente reabre sozinho ao receber 404) */
const SESSION_IDLE_TTL_MS = Number(process.env.MCP_SESSION_IDLE_TTL_MS ?? 30 * 60 * 1000);
/** Teto de sessões abertas: ~1 MB cada */
const MAX_SESSIONS = Number(process.env.MCP_MAX_SESSIONS ?? 200);
const SWEEP_INTERVAL_MS = 60 * 1000;

export function createApp(): { app: Express; sessions: ReturnType<typeof createSessionStore<StreamableHTTPServerTransport>> } {
  const app = express();
  app.disable("x-powered-by");

  const sessions = createSessionStore<StreamableHTTPServerTransport>({
    idleTtlMs: SESSION_IDLE_TTL_MS,
    maxSessions: MAX_SESSIONS,
  });

  app.get("/health", (_req: Request, res: Response) => {
    const mb = (bytes: number) => Math.round(bytes / 1024 / 1024);
    res.json({
      status: "ok",
      version: SERVER_VERSION,
      sessions: sessions.size,
      memory: { rssMb: mb(process.memoryUsage().rss), heapMb: mb(heapStats().heapSize) },
    });
  });

  // Evidência de disputa chega em base64: 10 MB de arquivo viram ~13,4 MB de JSON.
  app.use((express as unknown as { json: (opts?: object) => RequestHandler }).json({ limit: "15mb" }));

  app.use(oauthRouter);
  app.use("/mcp", validateApiKeyMiddleware);

  app.post("/mcp", async (req: Request, res: Response) => {
    const validatedApiKey = (req as RequestWithValidatedApiKey).validatedApiKey;
    if (!validatedApiKey) {
      jsonRpcError(res, 403, -32001, "Forbidden: missing API key");
      return;
    }

    const sessionIdHeader = req.headers["mcp-session-id"];
    const sessionId = typeof sessionIdHeader === "string" ? sessionIdHeader : undefined;

    let transport: StreamableHTTPServerTransport | undefined;
    if (sessionId) {
      transport = sessions.get(sessionId);
      if (!transport) {
        unknownSession(res);
        return;
      }
      setSessionApiKey(sessionId, validatedApiKey);
    }

    const body = (req as Request & { body?: unknown }).body;
    if (!transport && !sessionId && body !== undefined && isInitializeRequest(body)) {
      await sessions.makeRoom();

      const server = createServer();
      const newTransport: StreamableHTTPServerTransport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (sid) => {
          sessions.add(sid, newTransport, [newTransport, server]);
          setSessionApiKey(sid, validatedApiKey);
        },
      });

      newTransport.onclose = () => {
        const sid = newTransport.sessionId;
        if (sid) sessions.forget(sid);
      };

      await server.connect(newTransport);
      transport = newTransport;
    }

    if (!transport) {
      jsonRpcError(res, 400, -32000, "Bad Request: No valid session ID provided");
      return;
    }

    await transport.handleRequest(req, res, body);
  });

  const handleSessionRequest = async (req: Request, res: Response) => {
    const validatedApiKey = (req as RequestWithValidatedApiKey).validatedApiKey;
    if (!validatedApiKey) {
      res.status(403).send("Forbidden: missing API key");
      return;
    }

    const sessionIdHeader = req.headers["mcp-session-id"];
    const sessionId = typeof sessionIdHeader === "string" ? sessionIdHeader : undefined;
    if (!sessionId) {
      res.status(400).send("Invalid or missing session ID");
      return;
    }

    const transport = sessions.get(sessionId);
    if (!transport) {
      unknownSession(res);
      return;
    }
    setSessionApiKey(sessionId, validatedApiKey);
    await transport.handleRequest(req, res);
  };

  app.get("/mcp", handleSessionRequest);
  app.delete("/mcp", handleSessionRequest);

  // Corpo que não é JSON: erro JSON-RPC, não a página HTML padrão do Express com stack trace.
  const onError: ErrorRequestHandler = (err, _req, res, next) => {
    if (res.headersSent) {
      next(err);
      return;
    }
    const { type } = err as { type?: string };
    if (type === "entity.parse.failed") {
      jsonRpcError(res, 400, -32700, "Parse error: invalid JSON");
      return;
    }
    if (type === "entity.too.large") {
      jsonRpcError(res, 413, -32600, "Request too large");
      return;
    }
    console.error("Erro não tratado:", err);
    jsonRpcError(res, 500, -32603, "Internal error");
  };
  app.use(onError);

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
