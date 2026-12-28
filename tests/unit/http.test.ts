import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { WHALLET_API_BASE } from "../../src/config.js";
import { createApp } from "../../src/http-server.js";
import { MAX_BODY_BYTES } from "../../src/http/body.js";
import { TOOL_KINDS } from "../../src/tools/index.js";

const KEY = "whk_test_http_123";

// Calls to the Whallet API are answered here; everything else hits the local test server.
const apiCalls: Array<{ url: string; auth: string | null }> = [];
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
  if (String(input).startsWith(WHALLET_API_BASE)) {
    apiCalls.push({ url: String(input), auth: new Headers(init?.headers).get("authorization") });
    return Response.json({ data: { id: "store_1", name: "Loja", balance: { available: 100 } }, success: true, error: null });
  }
  return realFetch(input as RequestInfo, init);
}) as typeof globalThis.fetch;

let server: Bun.Server<unknown>;
let base = "";
let closeSessions: () => Promise<void>;

beforeAll(async () => {
  const { app, sessions } = createApp();
  closeSessions = () => sessions.closeAll();
  app.listen(0);
  server = app.server!;
  base = `http://127.0.0.1:${server.port}`;
});

afterAll(async () => {
  await closeSessions();
  await server?.stop(true);
  globalThis.fetch = realFetch;
});

async function connect(): Promise<Client> {
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${KEY}` } },
    }),
  );
  return client;
}

describe("MCP over Streamable HTTP", () => {
  test("lists exactly the classified tools, with annotations from their kind", async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(Object.keys(TOOL_KINDS).sort());

    const byName = new Map(tools.map((t) => [t.name, t]));
    expect(byName.get("listCustomers")!.annotations).toMatchObject({ readOnlyHint: true });
    expect(byName.get("sendPix")!.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    expect(byName.get("createPayout")!.annotations).toMatchObject({ destructiveHint: true });
    expect(byName.get("createCustomer")!.annotations).toMatchObject({ destructiveHint: false });
    await client.close();
  });

  test("a tool call goes to /v1 with the key of the session", async () => {
    const client = await connect();
    apiCalls.length = 0;
    const result = await client.callTool({ name: "getStore", arguments: {} });
    expect(apiCalls).toEqual([{ url: `${WHALLET_API_BASE}/stores/get`, auth: `Bearer ${KEY}` }]);
    expect((result.content as Array<{ text: string }>)[0].text).toContain("store_1");
    await client.close();
  });

  test("invalid arguments come back as a tool error, without calling the API", async () => {
    const client = await connect();
    apiCalls.length = 0;
    const result = await client.callTool({ name: "createPayout", arguments: { amount: 10 } });
    expect(result.isError).toBe(true);
    expect(apiCalls).toHaveLength(0);
    await client.close();
  });
});

describe("HTTP edges", () => {
  test("health answers without auth", async () => {
    const res = await fetch(`${base}/health`);
    expect(res.status).toBe(200);
    expect((await res.json()).status).toBe("ok");
  });

  test("no credentials → 401 pointing at the OAuth metadata", async () => {
    const res = await fetch(`${base}/mcp`, { method: "POST" });
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain("resource_metadata=");
  });

  test("invalid JSON → JSON-RPC parse error, not an HTML page", async () => {
    const res = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { Authorization: `Bearer ${KEY}`, "Content-Type": "application/json" },
      body: "{nope",
    });
    expect(res.status).toBe(400);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect((await res.json()).error.code).toBe(-32700);
  });

  test("unknown session → 404 so the client starts a new one", async () => {
    const res = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${KEY}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "mcp-session-id": "00000000-0000-0000-0000-000000000000",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(res.status).toBe(404);
  });

  test("body over the limit → 413, even without Content-Length", async () => {
    const chunk = new Uint8Array(1024 * 1024).fill(32);
    const chunks = MAX_BODY_BYTES / chunk.byteLength + 1;
    const res = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { Authorization: `Bearer ${KEY}`, "Content-Type": "application/json" },
      body: new ReadableStream({
        start(controller) {
          for (let i = 0; i < chunks; i++) controller.enqueue(chunk);
          controller.close();
        },
      }),
    });
    expect(res.status).toBe(413);
    expect((await res.json()).error.code).toBe(-32600);
  });

  test("CORS preflight is answered on every route, without auth", async () => {
    for (const path of ["/mcp", "/token", "/register"]) {
      const res = await fetch(`${base}${path}`, { method: "OPTIONS" });
      expect(res.status).toBe(204);
      expect(res.headers.get("access-control-allow-origin")).toBe("*");
    }
  });

  test("unknown route → 404 in plain text", async () => {
    const res = await fetch(`${base}/nope`);
    expect(res.status).toBe(404);
    expect(res.headers.get("content-type")).toContain("text/plain");
  });
});
