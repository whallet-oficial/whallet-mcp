import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { Elysia } from "elysia";
import { PUBLIC_BASE_URL, WHALLET_API_BASE } from "../../src/config.js";
import { apiKeyAuth } from "../../src/http/auth.js";
import { seal } from "../../src/oauth/crypto.js";
import { oauthRoutes } from "../../src/oauth/routes.js";
import * as security from "../../src/oauth/security.js";

const VICTIM_KEY = "whk_victim_key_123";
const SCOPED_KEY = "whk_scoped_key_123";

// Calls to the Whallet API are answered here; everything else hits the local test server.
let apiStatus = 200;
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
  if (String(input).startsWith(WHALLET_API_BASE)) {
    const auth = new Headers(init?.headers).get("authorization");
    if (auth === `Bearer ${SCOPED_KEY}`) {
      return new Response(JSON.stringify({ success: false, code: "INSUFFICIENT_PERMISSIONS" }), { status: 401 });
    }
    const status = auth === `Bearer ${VICTIM_KEY}` ? apiStatus : 401;
    return new Response(JSON.stringify({ success: false, code: "UNAUTHENTICATED" }), { status });
  }
  return realFetch(input as RequestInfo, init);
}) as typeof globalThis.fetch;

let server: Bun.Server<unknown>;
let base = "";

beforeAll(async () => {
  const app = new Elysia()
    .use(oauthRoutes)
    .use(apiKeyAuth)
    .get("/mcp", ({ principal }) => ({ key: principal.apiKey, readOnly: principal.readOnly }));
  app.listen(0);
  server = app.server!;
  base = `http://127.0.0.1:${server.port}`;
});

afterAll(async () => {
  await server?.stop(true);
  globalThis.fetch = realFetch;
});

beforeEach(() => {
  apiStatus = 200;
  security.rateLimitStore.clear();
});

async function register(redirect_uris: unknown, client_name?: unknown) {
  return fetch(`${base}/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ redirect_uris, client_name }),
  });
}

function pkce() {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

async function openConsent(clientId: string, redirectUri: string, challenge: string) {
  const qs = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    code_challenge: challenge,
    code_challenge_method: "S256",
    response_type: "code",
    state: "xyz",
  });
  const res = await fetch(`${base}/authorize?${qs}`);
  const html = await res.text();
  const cookie = (res.headers.get("set-cookie") ?? "").split(";")[0];
  const csrf = /name="csrf_token"\s+value="([^"]+)"/.exec(html)?.[1] ?? "";
  return { res, html, cookie, csrf };
}

async function submitConsent(
  fields: Record<string, string>,
  headers: Record<string, string> = {},
) {
  return fetch(`${base}/authorize`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", ...headers },
    body: new URLSearchParams(fields),
    redirect: "manual",
  });
}

describe("metadata", () => {
  test("issuer and endpoints ignore X-Forwarded-Host / Proto", async () => {
    const headers = { "X-Forwarded-Host": "evil.example", "X-Forwarded-Proto": "http" };
    const as = await (await fetch(`${base}/.well-known/oauth-authorization-server`, { headers })).json();
    expect(as.issuer).toBe(PUBLIC_BASE_URL);
    expect(as.authorization_endpoint).toBe(`${PUBLIC_BASE_URL}/authorize`);
    expect(as.registration_endpoint).toBe(`${PUBLIC_BASE_URL}/register`);

    for (const path of ["", "/mcp"]) {
      const pr = await (await fetch(`${base}/.well-known/oauth-protected-resource${path}`, { headers })).json();
      expect(pr.resource).toBe(`${PUBLIC_BASE_URL}${path}`);
      expect(pr.authorization_servers).toEqual([PUBLIC_BASE_URL]);
    }
  });

  test("401 from /mcp points at the fixed resource metadata URL", async () => {
    const res = await fetch(`${base}/mcp`, { headers: { "X-Forwarded-Host": "evil.example" } });
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain(`${PUBLIC_BASE_URL}/.well-known/oauth-protected-resource/mcp"`);
  });
});

describe("dynamic client registration", () => {
  test.each([
    ["http://insecure.example/cb"],
    ["not a url"],
    ["javascript:alert(1)"],
    ["ms-msdt:/id"],
    ["search-ms:query=x"],
    ["smb://evil/x"],
    ["data:text/html,hi"],
    ["https://user:pass@example.com/cb"],
    ["https://example.com/cb#frag"],
  ])("rejects %s", async (uri) => {
    const res = await register([uri]);
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe("invalid_redirect_uri");
  });

  test("rejects more than the allowed number of redirect_uris", async () => {
    const uris = Array.from({ length: security.MAX_REDIRECT_URIS + 1 }, (_, i) => `https://a.example/${i}`);
    expect((await register(uris)).status).toBe(400);
  });

  test("accepts https, loopback http and native app schemes, without issuing a secret", async () => {
    const uris = ["https://claude.ai/api/mcp/auth_callback", "http://127.0.0.1:33418/cb", "cursor://anysphere.cursor-mcp/oauth/callback"];
    const res = await register(uris, "x".repeat(500));
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.redirect_uris).toEqual(uris);
    expect(body.client_secret).toBeUndefined();
    expect(body.client_name).toHaveLength(100);
  });
});

describe("authorization flow", () => {
  const redirectUri = "https://client.example/cb";
  let clientId = "";

  beforeAll(async () => {
    clientId = (await (await register([redirectUri], "Cliente <b>Teste</b>")).json()).client_id;
  });

  test("consent page names the client and the destination, and sets the CSRF cookie", async () => {
    const { res, html, cookie, csrf } = await openConsent(clientId, redirectUri, pkce().challenge);
    expect(res.status).toBe(200);
    expect(html).toContain("Cliente &lt;b&gt;Teste&lt;/b&gt;");
    expect(html).toContain("client.example");
    expect(csrf).not.toBe("");
    expect(cookie).toBe(`${security.CSRF_COOKIE}=${csrf}`);
    expect(res.headers.get("set-cookie")).toContain("SameSite=Strict");
    expect(res.headers.get("set-cookie")).toContain("HttpOnly");
  });

  test("POST without the CSRF cookie is refused", async () => {
    const { challenge } = pkce();
    const { csrf } = await openConsent(clientId, redirectUri, challenge);
    const res = await submitConsent({ client_id: clientId, redirect_uri: redirectUri, code_challenge: challenge, api_key: VICTIM_KEY, access: "full", csrf_token: csrf });
    expect(res.status).toBe(400);
  });

  test("POST with a CSRF token that doesn't match the cookie is refused", async () => {
    const { challenge } = pkce();
    const { cookie } = await openConsent(clientId, redirectUri, challenge);
    const res = await submitConsent(
      { client_id: clientId, redirect_uri: redirectUri, code_challenge: challenge, api_key: VICTIM_KEY, access: "full", csrf_token: "forged" },
      { Cookie: cookie },
    );
    expect(res.status).toBe(400);
  });

  test("API error while validating the key does not issue a code", async () => {
    apiStatus = 500;
    const { challenge } = pkce();
    const { cookie, csrf } = await openConsent(clientId, redirectUri, challenge);
    const res = await submitConsent(
      { client_id: clientId, redirect_uri: redirectUri, code_challenge: challenge, api_key: VICTIM_KEY, access: "full", csrf_token: csrf },
      { Cookie: cookie },
    );
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("Não conseguimos validar sua chave agora");
  });

  test("issues an opaque token that resolves to the key on /mcp and dies on /revoke", async () => {
    const { verifier, challenge } = pkce();
    const { cookie, csrf } = await openConsent(clientId, redirectUri, challenge);
    const authorized = await submitConsent(
      { client_id: clientId, redirect_uri: redirectUri, code_challenge: challenge, api_key: VICTIM_KEY, access: "full", state: "xyz", csrf_token: csrf },
      { Cookie: cookie, "X-Forwarded-Host": "evil.example" },
    );
    expect(authorized.status).toBe(302);
    const location = new URL(authorized.headers.get("location")!);
    expect(location.origin).toBe("https://client.example");
    expect(location.searchParams.get("iss")).toBe(PUBLIC_BASE_URL);

    const tokenRes = await fetch(`${base}/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: location.searchParams.get("code")!,
        redirect_uri: redirectUri,
        code_verifier: verifier,
        client_id: clientId,
      }),
    });
    expect(tokenRes.status).toBe(200);
    const { access_token } = await tokenRes.json();
    expect(access_token).not.toBe(VICTIM_KEY);
    expect(access_token).not.toContain(VICTIM_KEY);
    expect(access_token.startsWith("mcp_at_")).toBe(true);

    const mcp = await fetch(`${base}/mcp`, { headers: { Authorization: `Bearer ${access_token}` } });
    expect((await mcp.json()).key).toBe(VICTIM_KEY);

    await fetch(`${base}/revoke`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: access_token }),
    });
    const revoked = await fetch(`${base}/mcp`, { headers: { Authorization: `Bearer ${access_token}` } });
    expect(revoked.status).toBe(401);
    expect(revoked.headers.get("www-authenticate")).toContain('error="invalid_token"');
  });

  test("a raw API key still works as bearer on /mcp", async () => {
    const res = await fetch(`${base}/mcp`, { headers: { Authorization: `Bearer ${VICTIM_KEY}` } });
    expect((await res.json()).key).toBe(VICTIM_KEY);
  });

  async function authorize(apiKey: string, access = "full") {
    const { verifier, challenge } = pkce();
    const { cookie, csrf } = await openConsent(clientId, redirectUri, challenge);
    const res = await submitConsent(
      { client_id: clientId, redirect_uri: redirectUri, code_challenge: challenge, api_key: apiKey, access, csrf_token: csrf },
      { Cookie: cookie },
    );
    const location = res.headers.get("location");
    return { res, verifier, code: location ? new URL(location).searchParams.get("code")! : "" };
  }

  function exchange(code: string, verifier: string, client = clientId) {
    return fetch(`${base}/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: redirectUri, code_verifier: verifier, client_id: client }),
    });
  }

  test("a scoped key without STORE:READ is accepted at consent", async () => {
    const { res, code } = await authorize(SCOPED_KEY);
    expect(res.status).toBe(302);
    expect(code).not.toBe("");
  });

  test("the code does not carry the API key in clear text", async () => {
    const { code } = await authorize(VICTIM_KEY);
    expect(code).not.toContain(VICTIM_KEY);
    expect(Buffer.from(code, "base64url").toString("latin1")).not.toContain(VICTIM_KEY);
  });

  test("a code works once, even after a failed PKCE check", async () => {
    const { code, verifier } = await authorize(VICTIM_KEY);
    expect((await exchange(code, "wrong-verifier")).status).toBe(400);
    expect((await exchange(code, verifier)).status).toBe(400);

    const second = await authorize(VICTIM_KEY);
    expect((await exchange(second.code, second.verifier)).status).toBe(200);
    expect((await exchange(second.code, second.verifier)).status).toBe(400);
  });

  test("a code issued to one client is refused for another", async () => {
    const other = (await (await register([redirectUri])).json()).client_id;
    const { code, verifier } = await authorize(VICTIM_KEY);
    const res = await exchange(code, verifier, other);
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe("invalid_grant");
  });

  function refresh(refresh_token: string, client = clientId) {
    return fetch(`${base}/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token, client_id: client }),
    });
  }
  const mcpStatus = async (token: string) => (await fetch(`${base}/mcp`, { headers: { Authorization: `Bearer ${token}` } })).status;

  test("the token response is short-lived and not cacheable", async () => {
    const { code, verifier } = await authorize(VICTIM_KEY);
    const res = await exchange(code, verifier);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toMatchObject({ expires_in: 3600, scope: "mcp" });
  });

  test("an access token stops working after an hour", async () => {
    const { code, verifier } = await authorize(VICTIM_KEY);
    const { access_token } = await (await exchange(code, verifier)).json();
    setSystemTime(new Date(Date.now() + 61 * 60 * 1000));
    try {
      expect(await mcpStatus(access_token)).toBe(401);
    } finally {
      setSystemTime();
    }
  });

  test("a token sealed for another resource, or before audiences existed, is refused", async () => {
    const claims = { c: "x", k: VICTIM_KEY, s: "mcp", f: "fam", exp: Date.now() + 60_000 };
    expect(await mcpStatus(`mcp_at_${seal("token", { ...claims, aud: "https://other.example/mcp" })}`)).toBe(401);
    expect(await mcpStatus(`mcp_at_${seal("token", { c: "x", k: VICTIM_KEY })}`)).toBe(401);
    expect(await mcpStatus(`mcp_at_${seal("token", { ...claims, aud: `${PUBLIC_BASE_URL}/mcp` })}`)).toBe(200);
  });

  test("a refresh token is not an access token", async () => {
    const { code, verifier } = await authorize(VICTIM_KEY);
    expect(await mcpStatus((await (await exchange(code, verifier)).json()).refresh_token)).toBe(401);
  });

  test("replaying a used refresh token takes down the whole family", async () => {
    const { code, verifier } = await authorize(VICTIM_KEY);
    const first = await (await exchange(code, verifier)).json();
    const second = await (await refresh(first.refresh_token)).json();
    expect(await mcpStatus(second.access_token)).toBe(200);
    setSystemTime(new Date(Date.now() + 31_000));
    try {
      expect((await refresh(first.refresh_token)).status).toBe(400);
      expect(await mcpStatus(second.access_token)).toBe(401);
      expect((await refresh(second.refresh_token)).status).toBe(400);
    } finally {
      setSystemTime();
    }
  });

  test("parallel refreshes with the same token get the same pair", async () => {
    const { code, verifier } = await authorize(VICTIM_KEY);
    const { refresh_token } = await (await exchange(code, verifier)).json();
    const pairs = await Promise.all([1, 2, 3].map(async () => (await refresh(refresh_token)).json()));
    expect(new Set(pairs.map((p) => p.access_token)).size).toBe(1);
    expect(await mcpStatus(pairs[0].access_token)).toBe(200);
  });

  test.each(["=", "==", "!", " ", "\n"])("a code or token with %j appended is not the same credential again", async (junk) => {
    const { code, verifier } = await authorize(VICTIM_KEY);
    const tokens = await (await exchange(code, verifier)).json();
    expect((await exchange(code + junk, verifier)).status).toBe(400);
    expect((await refresh(tokens.refresh_token + junk)).status).toBe(400);
  });

  test("a refresh is refused to another client and when the API key was revoked", async () => {
    const other = (await (await register([redirectUri])).json()).client_id;
    const { code, verifier } = await authorize(VICTIM_KEY);
    const { refresh_token } = await (await exchange(code, verifier)).json();
    expect((await refresh(refresh_token, other)).status).toBe(400);
    apiStatus = 401;
    expect((await refresh(refresh_token)).status).toBe(400);
  });

  test.each(["", "/", "/mcp", "/mcp/"])("the server accepts its own address as the resource: %p", async (path) => {
    const qs = new URLSearchParams({ client_id: clientId, redirect_uri: redirectUri, code_challenge: pkce().challenge, code_challenge_method: "S256", response_type: "code", resource: PUBLIC_BASE_URL + path });
    expect((await fetch(`${base}/authorize?${qs}`)).status).toBe(200);
  });

  test("the resource must be this server, at /authorize and at /token", async () => {
    const qs = new URLSearchParams({ client_id: clientId, redirect_uri: redirectUri, code_challenge: pkce().challenge, code_challenge_method: "S256", response_type: "code", resource: "https://other.example/mcp" });
    expect((await fetch(`${base}/authorize?${qs}`)).status).toBe(400);
    const res = await fetch(`${base}/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "authorization_code", resource: "https://other.example/mcp" }),
    });
    expect((await res.json()).error).toBe("invalid_target");
  });

  test("access is read-only unless full was chosen on the page", async () => {
    for (const [access, scope] of [["read", "mcp:read"], ["", "mcp:read"], ["full", "mcp"]]) {
      const { code, verifier } = await authorize(VICTIM_KEY, access);
      expect((await (await exchange(code, verifier)).json()).scope).toBe(scope);
    }
  });

  test("a token of another service is refused, not forwarded", async () => {
    expect(await mcpStatus("ghp_someoneelsestoken123")).toBe(401);
  });

  test("a forged client_id is unknown", async () => {
    const res = await fetch(`${base}/authorize?${new URLSearchParams({
      client_id: `${clientId.slice(0, -4)}AAAA`,
      redirect_uri: redirectUri,
      code_challenge: pkce().challenge,
      code_challenge_method: "S256",
      response_type: "code",
    })}`);
    expect(res.status).toBe(400);
  });

  test("a tampered access token is refused", async () => {
    const { code, verifier } = await authorize(VICTIM_KEY);
    const { access_token } = await (await exchange(code, verifier)).json();
    const tampered = `${access_token.slice(0, -2)}${access_token.endsWith("A") ? "B" : "A"}A`;
    const res = await fetch(`${base}/mcp`, { headers: { Authorization: `Bearer ${tampered}` } });
    expect(res.status).toBe(401);
  });

  test("registration refuses redirect_uris too long to fit in a client_id", async () => {
    const uris = Array.from({ length: 3 }, (_, i) => `https://a.example/${i}/${"x".repeat(900)}`);
    const res = await register(uris);
    expect(res.status).toBe(400);
  });

  test("rotating X-Forwarded-For does not get around the rate limit", async () => {
    const statuses: number[] = [];
    for (let i = 0; i < security.RATE_LIMIT_MAX + 4; i++) {
      const res = await submitConsent({ client_id: "nope" }, { "X-Forwarded-For": `198.51.100.${i}` });
      statuses.push(res.status);
    }
    expect(statuses.filter((s) => s === 429)).toHaveLength(4);
  });
});

describe("client IP", () => {
  function req(headers: Record<string, string>) {
    return new Request("http://localhost/authorize", { headers });
  }
  const direct = { requestIP: () => ({ address: "10.0.0.9" }) };

  afterEach(() => {
    delete process.env.MCP_TRUST_PROXY;
  });

  test("without MCP_TRUST_PROXY, X-Forwarded-For is ignored", () => {
    expect(security.getClientIp(req({ "X-Forwarded-For": "1.2.3.4" }), direct)).toBe("10.0.0.9");
  });

  test("behind the Container Apps ingress, only the hop the proxy appended counts", () => {
    process.env.MCP_TRUST_PROXY = "1";
    expect(security.getClientIp(req({ "X-Forwarded-For": "6.6.6.6, 1.2.3.4" }), direct)).toBe("1.2.3.4");
    expect(security.getClientIp(req({}), direct)).toBe("10.0.0.9");
  });
});

test("the client name on the consent page has no hidden characters or line breaks", () => {
  expect(security.sanitizeClientName("Claude\u202e\u200b\n  Oficial")).toBe("Claude Oficial");
});

describe("rate limit store", () => {
  test("stays bounded under many distinct IPs", () => {
    const now = Date.now();
    for (let i = 0; i < security.RATE_LIMIT_MAX_ENTRIES + 500; i++) security.isRateLimited(`ip-${i}`, now);
    expect(security.rateLimitStore.size).toBeLessThanOrEqual(security.RATE_LIMIT_MAX_ENTRIES);
  });

  test("sweep drops IPs whose attempts left the window", () => {
    const old = Date.now() - security.RATE_LIMIT_WINDOW_MS - 1;
    security.isRateLimited("stale", old);
    security.isRateLimited("fresh");
    security.sweepRateLimitStore();
    expect(security.rateLimitStore.has("stale")).toBe(false);
    expect(security.rateLimitStore.has("fresh")).toBe(true);
  });
});

describe("pkce", () => {
  test("verifies S256 and rejects a wrong verifier", () => {
    const { verifier, challenge } = pkce();
    expect(security.verifyPkce(verifier, challenge)).toBe(true);
    expect(security.verifyPkce("wrong", challenge)).toBe(false);
  });
});
