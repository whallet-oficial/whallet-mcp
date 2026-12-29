import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { WHALLET_API_BASE } from "../../src/config.js";
import { createApp } from "../../src/http-server.js";
import { issueTokens } from "../../src/oauth/store.js";
import { onAudit, type AuditEvent } from "../../src/telemetry.js";
import { MAX_BODY_BYTES, MAX_UNVERIFIED_BODY_BYTES } from "../../src/http/body.js";
import { TOOL_KINDS } from "../../src/tools/index.js";

const KEY = "whk_test_http_123";
const OTHER_KEY = "whk_test_other_123";
const DOWN_KEY = "whk_test_down_123";
const REFUSED_KEY = "whk_test_refused_123";
const PIX = { amount: 500, pix: { type: "CPF", key: "52998224725" } };

// Calls to the Whallet API are answered here; everything else hits the local test server.
const apiCalls: Array<{ url: string; auth: string | null }> = [];
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
  if (String(input).startsWith(WHALLET_API_BASE)) {
    if (new Headers(init?.headers).get("authorization") === `Bearer ${REFUSED_KEY}`) return Response.json({ code: "UNAUTHENTICATED" }, { status: 401 });
    if (new Headers(init?.headers).get("authorization") === `Bearer ${DOWN_KEY}`) return new Response("", { status: 500 });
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

async function connect(headers: Record<string, string> = {}, client = new Client({ name: "test", version: "1.0.0" })) {
  const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${KEY}`, ...headers } },
  });
  await client.connect(transport);
  return Object.assign(client, { sessionId: transport.sessionId! });
}

const INITIALIZE = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } },
};

const textOf = (result: unknown) => (result as { content: Array<{ text: string }> }).content[0].text;

function post(headers: Record<string, string>, body: unknown) {
  return fetch(`${base}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...headers },
    body: JSON.stringify(body),
  });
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

describe("security", () => {
  test("a session answers only to the credential that opened it", async () => {
    const client = await connect();
    const list = { jsonrpc: "2.0", id: 1, method: "tools/list" };
    const stolen = await post({ Authorization: `Bearer ${OTHER_KEY}`, "mcp-session-id": client.sessionId }, list);
    expect(stolen.status).toBe(404);
    apiCalls.length = 0;
    await client.callTool({ name: "getStore", arguments: {} });
    expect(apiCalls[0].auth).toBe(`Bearer ${KEY}`);
    await client.close();
  });

  test("a foreign Origin or Host is refused before the credential is read", async () => {
    const init = { jsonrpc: "2.0", id: 1, method: "tools/list" };
    expect((await post({ Authorization: `Bearer ${KEY}`, Origin: "https://evil.example" }, init)).status).toBe(403);
    expect((await post({ Authorization: `Bearer ${KEY}`, Host: "evil.example" }, init)).status).toBe(403);
  });

  test("a key the API refuses opens no session", async () => {
    await expect(connect({ Authorization: `Bearer ${REFUSED_KEY}` })).rejects.toThrow();
  });

  test("with the API down (cold start), OAuth tokens and raw keys still open a session, fast", async () => {
    const { accessToken } = issueTokens("client", DOWN_KEY, "mcp");
    for (const credential of [accessToken, DOWN_KEY]) {
      const started = performance.now();
      const client = await connect({ Authorization: `Bearer ${credential}` });
      expect(performance.now() - started).toBeLessThan(1000);
      await client.close();
    }
  });

  test("a session opened with an unverified key keeps the small body limit; an OAuth one does not", async () => {
    const big = { jsonrpc: "2.0", id: 9, method: "ping", params: { _meta: { pad: "x".repeat(MAX_UNVERIFIED_BODY_BYTES) } } };
    const { accessToken } = issueTokens("client", DOWN_KEY, "mcp");
    for (const [credential, status] of [[DOWN_KEY, 413], [accessToken, 200]] as const) {
      const { headers } = await post({ Authorization: `Bearer ${credential}` }, INITIALIZE);
      const res = await post({ Authorization: `Bearer ${credential}`, "mcp-session-id": headers.get("mcp-session-id")! }, big);
      expect(res.status).toBe(status);
      await res.body?.cancel();
    }
  });

  test("once the API is back, the next request verifies the session, or closes it if the key is bad", async () => {
    const ping = { jsonrpc: "2.0", id: 9, method: "ping" };
    const answers = [500, 200, 401];
    const patched = globalThis.fetch;
    const key = "whk_test_recovering_1";
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      const ours = new Headers(init?.headers).get("authorization") === `Bearer ${key}` && String(input).startsWith(WHALLET_API_BASE);
      return ours ? Response.json({}, { status: apiUp ? answers[good ? 1 : 2] : answers[0] }) : patched(input as RequestInfo, init);
    }) as typeof globalThis.fetch;
    let apiUp = false;
    let good = true;
    try {
      for (good of [true, false]) {
        apiUp = false;
        const { headers } = await post({ Authorization: `Bearer ${key}` }, INITIALIZE);
        const session = { Authorization: `Bearer ${key}`, "mcp-session-id": headers.get("mcp-session-id")! };
        apiUp = true;
        await (await post(session, ping)).text();
        await Bun.sleep(50);
        const res = await post(session, { ...ping, params: { _meta: { pad: "x".repeat(MAX_UNVERIFIED_BODY_BYTES) } } });
        expect(res.status).toBe(good ? 200 : 404);
        await res.body?.cancel();
      }
    } finally {
      globalThis.fetch = patched;
    }
  });

  test("calls on an unknown session are not logged one by one", async () => {
    const events: AuditEvent[] = [];
    const stop = onAudit((event) => events.push(event));
    const call = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "getStore", arguments: {} } };
    await post({ Authorization: `Bearer ${KEY}`, "mcp-session-id": crypto.randomUUID() }, Array.from({ length: 100 }, () => call));
    stop();
    expect(events.map((e) => e.event)).toEqual(["session.unknown"]);
  });

  test("the root address is the same MCP server as /mcp, behind the same authentication", async () => {
    const refused = await realFetch(`${base}/`, { method: "POST", body: "{}" });
    expect(refused.status).toBe(401);
    expect(refused.headers.get("www-authenticate")).toContain('/.well-known/oauth-protected-resource"');
    expect((await realFetch(`${base}/`)).status).toBe(401);
    expect((await realFetch(`${base}/`, { method: "POST", body: "{}", headers: { Origin: "https://evil.example", Authorization: `Bearer ${KEY}` } })).status).toBe(403);

    const transport = new StreamableHTTPClientTransport(new URL(base), { requestInit: { headers: { Authorization: `Bearer ${KEY}` } } });
    const client = new Client({ name: "test", version: "1.0.0" });
    await client.connect(transport);
    expect((await client.listTools()).tools.length).toBeGreaterThan(50);
    // Uma sessão só: aberta na raiz, vale em /mcp, e continua presa a quem a abriu.
    const ping = { jsonrpc: "2.0", id: 9, method: "ping" };
    const session = { "mcp-session-id": transport.sessionId! };
    const same = await post({ Authorization: `Bearer ${KEY}`, ...session }, ping);
    expect(same.status).toBe(200);
    await same.body?.cancel();
    expect((await post({ Authorization: `Bearer ${OTHER_KEY}`, ...session }, ping)).status).toBe(404);
    await client.close();
  });

  test("calls on an unverified session are capped; on a verified one they are all logged", async () => {
    const batch = Array.from({ length: 100 }, (_, id) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "nope", arguments: {} } }));
    const requests = async (key: string) => {
      const events: AuditEvent[] = [];
      const auth = { Authorization: `Bearer ${key}` };
      const { headers } = await post(auth, INITIALIZE);
      const stop = onAudit((event) => events.push(event));
      for (let i = 0; i < 3; i++) await (await post({ ...auth, "mcp-session-id": headers.get("mcp-session-id")! }, batch)).text();
      stop();
      return events.filter((e) => e.event === "tool.request").length;
    };
    expect(await requests(KEY)).toBe(300);
    expect(await requests(DOWN_KEY)).toBeLessThanOrEqual(120);
  });

  test("one key holds one large-body slot, whatever its access", async () => {
    const readOnly = { Authorization: `Bearer ${KEY}`, "X-MCP-Read-Only": "1" };
    const full = { Authorization: `Bearer ${KEY}` };
    const open = async (headers: Record<string, string>) => ({ ...headers, "mcp-session-id": (await post(headers, INITIALIZE)).headers.get("mcp-session-id")! });
    const [a, b, other] = await Promise.all([open(full), open(readOnly), open({ Authorization: `Bearer ${OTHER_KEY}` })]);
    const chunk = new Uint8Array(1.5 * 1024 * 1024).fill(32);
    let finish = () => {};
    const stalled = fetch(`${base}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...a },
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(chunk);
          finish = () => {
            controller.enqueue(new TextEncoder().encode('{"jsonrpc":"2.0","id":1,"method":"ping"}'));
            controller.close();
          };
        },
      }),
    });
    await Bun.sleep(100);
    const big = { jsonrpc: "2.0", id: 2, method: "ping", params: { _meta: { pad: "x".repeat(1.5 * 1024 * 1024) } } };
    expect((await post(b, big)).status).toBe(503);
    expect((await post(other, big)).status).toBe(200);
    finish();
    expect((await stalled).status).toBe(200);
  });

  test("a large body on an expired session gets the 404 that makes the client reconnect", async () => {
    const res = await post({ Authorization: `Bearer ${KEY}`, "mcp-session-id": crypto.randomUUID() }, { pad: "x".repeat(200_000) });
    expect(res.status).toBe(404);
  });

  test("before a session proves the key, the body limit is 64 KB", async () => {
    const res = await post({ Authorization: `Bearer ${KEY}` }, { pad: "x".repeat(MAX_UNVERIFIED_BODY_BYTES) });
    expect(res.status).toBe(413);
  });

  test("large bodies wait their turn, and the slot comes back", async () => {
    const client = await connect();
    const send = () => post({ Authorization: `Bearer ${KEY}`, "mcp-session-id": client.sessionId }, { jsonrpc: "2.0", id: 9, method: "ping", params: { _meta: { pad: "x".repeat(3 * 1024 * 1024) } } });
    const drain = async (res: Response) => (await res.text(), res.status);
    const statuses = await Promise.all(Array.from({ length: 8 }, async () => drain(await send())));
    expect(statuses.every((s) => s === 200 || s === 503)).toBe(true);
    expect(statuses).toContain(200);
    for (let i = 0; i < 4; i++) expect(await drain(await send())).toBe(200);
    await client.close();
  });

  test("the confirmation shows hidden characters and what was cut", async () => {
    const client = await connect();
    const asked = await client.callTool({ name: "createPayout", arguments: { amount: 500, pix: { type: "EMAIL", key: `a\u200b@b.co${"x".repeat(2000)}` } } });
    expect(textOf(asked)).toContain("\\u{200b}");
    expect(textOf(asked)).toContain("caracteres não mostrados");
    await client.close();
  });

  test("without a credential the body is not even parsed", async () => {
    const res = await fetch(`${base}/mcp`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{nope" });
    expect(res.status).toBe(401);
  });

  test("unknown arguments, including apiKey, are refused", async () => {
    const client = await connect();
    apiCalls.length = 0;
    const result = await client.callTool({ name: "getStore", arguments: { apiKey: OTHER_KEY } });
    expect(result.isError).toBe(true);
    expect(apiCalls).toHaveLength(0);
    await client.close();
  });

  test.each(["1", "true"])("read-only sessions (%s) neither list nor run write tools", async (value) => {
    const client = await connect({ "X-MCP-Read-Only": value });
    const { tools } = await client.listTools();
    expect(tools.length).toBeGreaterThan(0);
    expect(tools.every((t) => t.annotations?.readOnlyHint)).toBe(true);
    apiCalls.length = 0;
    expect((await client.callTool({ name: "createPayout", arguments: PIX })).isError).toBe(true);
    expect(apiCalls).toHaveLength(0);
    await client.close();
  });

  test("without elicitation, moving money takes a second call with a code bound to the arguments", async () => {
    const client = await connect();
    apiCalls.length = 0;
    const asked = await client.callTool({ name: "createPayout", arguments: PIX });
    expect(asked.isError).toBe(true);
    const confirmationToken = /confirmationToken="([^"]+)"/.exec(textOf(asked))![1];

    const changed = await client.callTool({ name: "createPayout", arguments: { ...PIX, amount: 99_999, confirmationToken } });
    expect(changed.isError).toBe(true);
    expect(apiCalls).toHaveLength(0);

    expect((await client.callTool({ name: "createPayout", arguments: { ...PIX, confirmationToken } })).isError).toBeFalsy();
    expect(apiCalls).toHaveLength(1);
    for (const junk of ["", "=", "==", "!", " ", "\n"]) {
      expect((await client.callTool({ name: "createPayout", arguments: { ...PIX, confirmationToken: confirmationToken + junk } })).isError).toBe(true);
    }
    expect(apiCalls).toHaveLength(1);
    await client.close();
  });

  test.each([["accept", 1], ["decline", 0]] as const)("with elicitation, the person answers: %s", async (action, expected) => {
    const eliciting = new Client({ name: "test", version: "1.0.0" }, { capabilities: { elicitation: {} } });
    eliciting.setRequestHandler(ElicitRequestSchema, () => (action === "accept" ? { action, content: { confirm: true } } : { action }));
    const client = await connect({}, eliciting);
    apiCalls.length = 0;
    await client.callTool({ name: "createPayout", arguments: PIX });
    expect(apiCalls).toHaveLength(expected);
    await client.close();
  });

  test("the audit trail has the calls and none of the secrets", async () => {
    const events: AuditEvent[] = [];
    const stop = onAudit((event) => events.push(event));
    const client = await connect();
    await client.callTool({ name: "createPayout", arguments: PIX });
    await client.close();
    await post({ Authorization: "Bearer ghp_someoneelsestoken123" }, {});
    await connect({ Authorization: `Bearer ${REFUSED_KEY}` }).catch(() => undefined);
    stop();
    expect(events.map((e) => e.event)).toEqual(expect.arrayContaining(["session.open", "tool.request", "tool.call", "auth.denied"]));
    expect(events.filter((e) => e.event === "auth.denied").map((e) => e.fields.reason)).toEqual(["foreign_token", "key_refused"]);
    const text = JSON.stringify(events);
    for (const secret of [KEY, REFUSED_KEY, PIX.pix.key, "ghp_someoneelsestoken123", client.sessionId]) expect(text).not.toContain(secret);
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
    const client = await connect();
    const chunk = new Uint8Array(1024 * 1024).fill(32);
    const chunks = MAX_BODY_BYTES / chunk.byteLength + 1;
    const res = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { Authorization: `Bearer ${KEY}`, "Content-Type": "application/json", "mcp-session-id": client.sessionId },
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

  test("OAuth endpoints answer the preflight of any origin; /mcp does not", async () => {
    for (const path of ["/token", "/register"]) {
      const res = await fetch(`${base}${path}`, { method: "OPTIONS" });
      expect(res.status).toBe(204);
      expect(res.headers.get("access-control-allow-origin")).toBe("*");
    }
    const mcp = await fetch(`${base}/mcp`, { method: "OPTIONS", headers: { Origin: "https://evil.example" } });
    expect(mcp.status).toBe(403);
    expect(mcp.headers.get("access-control-allow-origin")).toBeNull();
  });

  test("unknown route → 404 in plain text", async () => {
    const res = await fetch(`${base}/nope`);
    expect(res.status).toBe(404);
    expect(res.headers.get("content-type")).toContain("text/plain");
  });
});
