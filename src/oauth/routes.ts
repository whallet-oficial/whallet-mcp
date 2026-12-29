import { Elysia } from "elysia";
import { API_KEYS_URL, MCP_PATHS, PUBLIC_BASE_URL, resourceMetadataPath, RESOURCE_URL } from "../config.js";
import { principalId } from "../context.js";
import { checkApiKey } from "../http/api.js";
import { bodyParser } from "../http/body.js";
import { maskIp } from "../redact.js";
import { audit } from "../telemetry.js";
import { looksLikeApiKey } from "../utils/api-key.js";
import {
  csrfCookie,
  getClientIp,
  isRateLimited,
  MAX_REDIRECT_URIS,
  MAX_REDIRECT_URIS_TOTAL_LENGTH,
  newCsrfToken,
  redirectTarget,
  redirectUriError,
  sanitizeClientName,
  verifyCsrf,
  verifyPkce,
} from "./security.js";
import {
  ACCESS_TOKEN_TTL_SECONDS,
  consumeAuthCode,
  createAuthCode,
  getClient,
  issueTokens,
  peekRefreshToken,
  registerClient,
  revokeToken,
  rotateRefreshToken,
  type Scope,
  type TokenPair,
} from "./store.js";

/** Os campos do OAuth são curtos; o Express também parava o formulário em 100 KB. */
const parseBody = bodyParser(100 * 1024);

const CORS_HEADERS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": "Content-Type, Authorization",
  "access-control-max-age": "86400",
};

/** Endpoints que um cliente no navegador chama por fetch. /authorize é página: não entra. */
const CORS_PATHS = new Set([
  ...MCP_PATHS.map(resourceMetadataPath),
  "/.well-known/oauth-authorization-server",
  "/register",
  "/token",
  "/revoke",
]);

const PAGE_HEADERS = {
  "Content-Type": "text/html; charset=utf-8",
  "Cache-Control": "no-store",
  "X-Frame-Options": "DENY",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  // Sem form-action: o Chrome o aplica ao redirect depois do envio e barraria a volta ao cliente.
  "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
};

export const oauthRoutes = new Elysia({ name: "oauth" })
  // CORS — the OAuth endpoints must be reachable from browser contexts. onRequest is global in Elysia.
  .onRequest(({ request, set }) => {
    if (!CORS_PATHS.has(new URL(request.url).pathname)) return;
    Object.assign(set.headers, CORS_HEADERS);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS_HEADERS });
  })

  // RFC 9728 — OAuth 2.0 Protected Resource Metadata
  .get(resourceMetadataPath("/"), () => resourceMetadata(PUBLIC_BASE_URL))
  .get(resourceMetadataPath("/mcp"), () => resourceMetadata(RESOURCE_URL))

  // RFC 8414 — OAuth 2.0 Authorization Server Metadata
  .get("/.well-known/oauth-authorization-server", () => {
    const base = serverBase();
    return {
      issuer: base,
      authorization_endpoint: `${base}/authorize`,
      token_endpoint: `${base}/token`,
      registration_endpoint: `${base}/register`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      scopes_supported: ["mcp", "mcp:read"],
      revocation_endpoint: `${base}/revoke`,
    };
  })

  // Dynamic Client Registration (RFC 7591)
  .post("/register", ({ body }) => {
    const { redirect_uris, client_name } = (body ?? {}) as Record<string, unknown>;

    if (!Array.isArray(redirect_uris) || redirect_uris.length === 0) {
      return oauthError("invalid_redirect_uri", "redirect_uris is required");
    }
    if (redirect_uris.length > MAX_REDIRECT_URIS) {
      return oauthError("invalid_redirect_uri", `at most ${MAX_REDIRECT_URIS} redirect_uris are allowed`);
    }
    if (JSON.stringify(redirect_uris).length > MAX_REDIRECT_URIS_TOTAL_LENGTH) {
      return oauthError(
        "invalid_redirect_uri",
        `redirect_uris together must fit in ${MAX_REDIRECT_URIS_TOTAL_LENGTH} characters`,
      );
    }
    for (const uri of redirect_uris) {
      const uriError = redirectUriError(uri);
      if (uriError) return oauthError("invalid_redirect_uri", uriError);
    }

    const client = registerClient(redirect_uris as string[], sanitizeClientName(client_name));
    audit("oauth.register", { client: client.clientName, redirects: client.redirectUris.map(redirectTarget) });

    return Response.json({
      client_id: client.clientId,
      redirect_uris: client.redirectUris,
      client_name: client.clientName,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }, { status: 201 });
  }, { parse: parseBody })

  // Authorization endpoint — GET (show form)
  .get("/authorize", ({ request }) => {
    const {
      client_id, redirect_uri, code_challenge,
      code_challenge_method, state, response_type,
      scope, resource,
    } = stringFields(Object.fromEntries(new URL(request.url).searchParams));

    const paramError = validateAuthorizeParams({ client_id, redirect_uri, code_challenge, code_challenge_method, response_type, resource });
    if (paramError) return htmlPage(errorPage(paramError), 400);

    // redirectUriError also covers clients registered before redirect_uris were validated.
    const client = getClient(client_id!)!;
    if (!client.redirectUris.includes(redirect_uri!) || redirectUriError(redirect_uri)) {
      return htmlPage(errorPage("Invalid client or redirect URI."), 400);
    }

    const csrfToken = newCsrfToken();
    return htmlPage(authorizePage({
      clientName: client.clientName,
      csrfToken,
      clientId: client_id!,
      redirectUri: redirect_uri!,
      codeChallenge: code_challenge!,
      state,
      scope,
    }), 200, {
      "Set-Cookie": csrfCookie(csrfToken, PUBLIC_BASE_URL.startsWith("https:")),
    });
  })

  // Authorization endpoint — POST (process API key submission)
  .post("/authorize", async ({ request, server, body }) => {
    const ip = getClientIp(request, server);
    const denied = (reason: string) => audit("oauth.authorize", { outcome: "denied", reason, ip: maskIp(ip) });

    if (isRateLimited(ip)) {
      denied("rate_limited");
      return oauthError("too_many_requests", "Too many authorization attempts. Try again in 15 minutes.", 429);
    }

    const { client_id, redirect_uri, code_challenge, state, api_key, scope, access, csrf_token } = stringFields(body);

    if (!verifyCsrf(request, csrf_token)) {
      denied("csrf");
      return htmlPage(errorPage("Sessão de autorização expirada. Volte ao seu assistente e conecte de novo."), 400);
    }

    if (!client_id || !redirect_uri || !code_challenge || !isCodeChallenge(code_challenge) || !api_key) {
      return htmlPage(errorPage("Missing required fields."), 400);
    }

    const client = getClient(client_id);
    if (!client || !client.redirectUris.includes(redirect_uri) || redirectUriError(redirect_uri)) {
      return htmlPage(errorPage("Invalid client or redirect URI."), 400);
    }

    const keyCheck = looksLikeApiKey(api_key) ? await checkApiKey(api_key) : "invalid";
    if (keyCheck !== "valid") {
      denied(`key_${keyCheck}`);
      return htmlPage(authorizePage({
        clientName: client.clientName,
        csrfToken: csrf_token!,
        clientId: client_id,
        redirectUri: redirect_uri,
        codeChallenge: code_challenge,
        state,
        scope,
        error: keyCheck === "invalid"
          ? "Chave de API inválida ou inativa. Confira a chave no dashboard da Whallet."
          : "Não conseguimos validar sua chave agora. Tente de novo em instantes.",
      }), 200);
    }

    // Só vale o acesso completo que o lojista marcou na tela e que o cliente pediu.
    const granted: Scope = access === "full" && !onlyReadRequested(scope) ? "mcp" : "mcp:read";
    const code = createAuthCode(client_id, redirect_uri, code_challenge, api_key, granted);
    audit("oauth.authorize", {
      outcome: "ok",
      client: client.clientName,
      redirect: redirectTarget(redirect_uri),
      scope: granted,
      principal: principalId({ apiKey: api_key, readOnly: granted !== "mcp" }),
      ip: maskIp(ip),
    });

    const redirectUrl = new URL(redirect_uri);
    redirectUrl.searchParams.set("code", code);
    redirectUrl.searchParams.set("iss", serverBase());   // RFC 9207 — issuer identification
    if (state) redirectUrl.searchParams.set("state", state);

    return new Response(null, { status: 302, headers: { Location: redirectUrl.toString() } });
  }, { parse: parseBody })

  // Token endpoint — exchange a code or a refresh token
  .post("/token", async ({ body }) => {
    const { grant_type, code, redirect_uri, code_verifier, client_id, resource, refresh_token } = stringFields(body);

    // RFC 8707: the only resource this server issues tokens for is itself
    if (resource && !isOwnResource(resource)) {
      return tokenError("invalid_target", "resource must be this MCP server");
    }

    if (grant_type === "refresh_token") {
      if (!refresh_token || !client_id) return tokenError("invalid_request", "Missing required parameters");
      // Antes de gastar o token: chave revogada no dashboard não renova.
      const apiKey = peekRefreshToken(refresh_token);
      const revoked = apiKey !== undefined && (await checkApiKey(apiKey, true)) === "invalid";
      const tokens = revoked ? undefined : rotateRefreshToken(refresh_token, client_id);
      if (!tokens) return tokenError("invalid_grant", "Refresh token is invalid, expired or was already used");
      return tokenResponse(tokens, "refresh_token");
    }

    if (grant_type !== "authorization_code") return tokenError("unsupported_grant_type");

    if (!code || !redirect_uri || !code_verifier || !client_id) {
      return tokenError("invalid_request", "Missing required parameters");
    }

    const entry = consumeAuthCode(code, client_id);
    if (!entry) return tokenError("invalid_grant", "Authorization code is invalid or expired");

    if (entry.redirectUri !== redirect_uri) {
      return tokenError("invalid_grant", "client_id or redirect_uri mismatch");
    }

    if (!verifyPkce(code_verifier, entry.codeChallenge)) {
      return tokenError("invalid_grant", "PKCE verification failed");
    }

    return tokenResponse(issueTokens(entry.clientId, entry.apiKey, entry.scope), "authorization_code");
  }, { parse: parseBody })

  // Token revocation (RFC 7009) — always 200, even for unknown tokens.
  .post("/revoke", ({ body }) => {
    const { token } = stringFields(body);
    if (token && revokeToken(token)) audit("oauth.revoke");
    return new Response(null, { status: 200 });
  }, { parse: parseBody });

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Fixed public URL — never derived from Host / X-Forwarded-* (RFC 8414 issuer). */
export function serverBase(): string {
  return PUBLIC_BASE_URL;
}

function oauthError(error: string, description?: string, status = 400): Response {
  return Response.json({ error, error_description: description }, { status });
}

const NO_STORE = { "Cache-Control": "no-store" };

function tokenError(error: string, description?: string): Response {
  audit("oauth.token", { outcome: "denied", reason: error });
  return Response.json({ error, error_description: description }, { status: 400, headers: NO_STORE });
}

function tokenResponse(tokens: TokenPair, grant: string): Response {
  audit("oauth.token", { outcome: "ok", grant, scope: tokens.scope });
  return Response.json({
    access_token: tokens.accessToken,
    token_type: "bearer",
    expires_in: ACCESS_TOKEN_TTL_SECONDS,
    refresh_token: tokens.refreshToken,
    scope: tokens.scope,
  }, { headers: NO_STORE });
}

function resourceMetadata(resource: string) {
  return {
    resource,
    authorization_servers: [serverBase()],
    bearer_methods_supported: ["header"],
    resource_documentation: "https://github.com/whallet-oficial/whallet-mcp",
    scopes_supported: ["mcp", "mcp:read"],
  };
}

function isOwnResource(resource: string): boolean {
  return [PUBLIC_BASE_URL, RESOURCE_URL].includes(resource.replace(/\/$/, ""));
}

/** O cliente pediu só mcp:read: a tela não oferece o acesso completo. */
function onlyReadRequested(scope: string | undefined): boolean {
  const scopes = scope?.split(" ") ?? [];
  return scopes.includes("mcp:read") && !scopes.includes("mcp");
}

/** S256 em base64url: sempre 43 caracteres. */
function isCodeChallenge(value: string): boolean {
  return /^[\w-]{43}$/.test(value);
}

function htmlPage(html: string, status: number, headers: Record<string, string> = {}): Response {
  return new Response(html, { status, headers: { ...PAGE_HEADERS, ...headers } });
}

/** O corpo pode vir em JSON: só passa o que é texto, que é o que o OAuth define. */
function stringFields(body: unknown): Record<string, string | undefined> {
  if (typeof body !== "object" || body === null) return {};
  return Object.fromEntries(Object.entries(body).filter(([, value]) => typeof value === "string"));
}

interface AuthorizePageOptions {
  clientName?: string;
  csrfToken: string;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  state?: string;
  scope?: string;
  error?: string;
}

function validateAuthorizeParams(params: Record<string, string | undefined>): string | null {
  if (!params.client_id) return "Missing client_id.";
  if (!params.redirect_uri) return "Missing redirect_uri.";
  if (!params.code_challenge) return "Missing code_challenge.";
  if (params.code_challenge_method !== "S256") return "Only S256 code_challenge_method is supported.";
  if (!isCodeChallenge(params.code_challenge)) return "Invalid code_challenge.";
  if (params.resource && !isOwnResource(params.resource)) return "resource must be this MCP server.";
  if (params.response_type !== "code") return "Only response_type=code is supported.";
  if (!getClient(params.client_id)) return "Unknown client_id. Please reconnect the MCP client.";
  return null;
}

const LOGO_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="48" height="32" viewBox="281 208 800 540" aria-hidden="true"><path fill="currentColor" d="M 626,458 C 624,411 619,371 580,340 C 529,299 447,290 369,259 C 337,247 316,235 306,220 C 295,204 286,215 287,236 C 286,299 298,360 323,401 C 350,445 389,481 425,522 C 484,590 545,652 586,720 C 596,737 606,744 624,743 C 644,742 654,730 661,706 C 669,680 674,653 681,634 C 688,653 693,680 701,706 C 708,730 718,742 738,743 C 756,744 766,737 776,720 C 817,652 878,590 937,522 C 973,481 1012,445 1039,401 C 1064,360 1076,299 1075,236 C 1076,215 1067,204 1056,220 C 1046,235 1025,247 993,259 C 915,290 833,299 782,340 C 743,371 738,411 736,458 C 748,405 768,375 810,352 C 852,329 919,321 985,309 C 1008,305 1026,304 1022,334 C 1014,380 966,430 920,476 C 865,531 805,586 758,643 C 746,658 738,670 731,653 C 723,629 716,587 709,565 C 704,548 695,540 681,540 C 667,540 658,548 653,565 C 646,587 639,629 631,653 C 624,670 616,658 604,643 C 557,586 497,531 442,476 C 396,430 348,380 340,334 C 336,304 354,305 377,309 C 443,321 510,329 552,352 C 594,375 614,405 626,458 Z"/></svg>`;

const PAGE_STYLE = `
    *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: #0b0d0c;
      color: #f4f4f5;
      display: flex;
      align-items: center;
      justify-content: center;
      min-height: 100vh;
      padding: 1rem;
    }
    .card {
      background: #141716;
      border: 1px solid #232826;
      border-radius: 16px;
      padding: 2.5rem 2rem;
      max-width: 440px;
      width: 100%;
    }
    .logo { color: #45d483; display: flex; justify-content: center; margin-bottom: 1rem; }
    h1 { font-size: 1.25rem; font-weight: 700; text-align: center; margin-bottom: 0.25rem; }
    .subtitle { font-size: 0.875rem; color: #a1a1aa; text-align: center; margin-bottom: 1.75rem; }
    label { display: block; font-size: 0.8125rem; font-weight: 600; margin-bottom: 0.375rem; }
    input[type="password"] {
      width: 100%;
      padding: 0.625rem 0.875rem;
      background: #0b0d0c;
      color: #f4f4f5;
      border: 1.5px solid #2e3431;
      border-radius: 8px;
      font-size: 0.9375rem;
      outline: none;
    }
    input:focus { border-color: #45d483; }
    fieldset { border: none; margin-bottom: 1rem; }
    legend { font-size: 0.8125rem; font-weight: 600; margin-bottom: 0.375rem; }
    .choice { display: flex; gap: 0.625rem; align-items: flex-start; font-weight: 400; padding: 0.375rem 0; cursor: pointer; }
    .choice input { margin-top: 0.1875rem; accent-color: #45d483; }
    .choice strong { display: block; }
    .choice span { color: #a1a1aa; }
    .choice span strong { color: #f4f4f5; }
    .error, .warning, .client {
      border-radius: 8px;
      padding: 0.625rem 0.875rem;
      font-size: 0.8125rem;
      margin-bottom: 1rem;
    }
    .error { background: #2a1214; color: #fca5a5; border: 1px solid #5b1d22; }
    .warning { background: #211c0f; color: #fcd34d; border: 1px solid #4a3a12; }
    .client { border: 1px solid #232826; }
    .row { display: flex; justify-content: space-between; gap: 1rem; padding: 0.125rem 0; }
    .row span { color: #a1a1aa; }
    .row strong { word-break: break-all; text-align: right; }
    button {
      display: block;
      width: 100%;
      margin-top: 1.25rem;
      padding: 0.75rem;
      background: #45d483;
      color: #0b0d0c;
      font-size: 1rem;
      font-weight: 600;
      border: none;
      border-radius: 8px;
      cursor: pointer;
    }
    button:hover { background: #3bbd73; }
    .help { font-size: 0.8125rem; color: #a1a1aa; text-align: center; margin-top: 1.25rem; }
    .help a { color: #45d483; text-decoration: none; }
    .help a:hover { text-decoration: underline; }
`;

function authorizePage(opts: AuthorizePageOptions): string {
  const { clientName, csrfToken, clientId, redirectUri, codeChallenge, state, scope, error } = opts;
  const errorHtml = error ? `<p class="error">${esc(error)}</p>` : "";
  const fullAccessHtml = onlyReadRequested(scope)
    ? ""
    : `<label class="choice"><input type="radio" name="access" value="full" required />
        <span><strong>Acesso completo</strong> Também cria cobranças, estorna, apaga e move dinheiro.</span></label>`;
  const nameHtml = clientName
    ? `<div class="row"><span>Aplicativo</span><strong>${esc(clientName)}</strong></div>`
    : "";

  return `<!DOCTYPE html>
<html lang="pt-BR">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta name="robots" content="noindex" />
  <title>Whallet — Conectar assistente</title>
  <style>${PAGE_STYLE}</style>
</head>
<body>
  <div class="card">
    <div class="logo">${LOGO_SVG}</div>
    <h1>Conectar à Whallet</h1>
    <p class="subtitle">Cole sua chave de API para autorizar o assistente de IA a usar a sua conta.</p>
    <div class="client">
      ${nameHtml}
      <div class="row"><span>Acesso enviado para</span><strong>${esc(redirectTarget(redirectUri))}</strong></div>
    </div>
    <p class="warning">
      Com acesso completo, esse aplicativo age na sua conta como a sua chave de API, inclusive em estornos
      e saques. Uma chave <strong>whk_test_</strong> (Modo Teste) não mexe
      em dinheiro de verdade. Só continue se foi você que pediu essa conexão, agora, no seu assistente —
      e se reconhece o endereço acima.
    </p>
    ${errorHtml}
    <form method="POST" action="/authorize" autocomplete="off">
      <input type="hidden" name="csrf_token" value="${esc(csrfToken)}" />
      <input type="hidden" name="client_id" value="${esc(clientId)}" />
      <input type="hidden" name="redirect_uri" value="${esc(redirectUri)}" />
      <input type="hidden" name="code_challenge" value="${esc(codeChallenge)}" />
      <input type="hidden" name="state" value="${esc(state ?? "")}" />
      <input type="hidden" name="scope" value="${esc(scope ?? "")}" />
      <fieldset>
        <legend>O que ele pode fazer</legend>
        <label class="choice"><input type="radio" name="access" value="read" required />
        <span><strong>Só consultar</strong> Vê vendas, clientes, extrato e disputas. Não altera nada.</span></label>
        ${fullAccessHtml}
      </fieldset>
      <label for="api_key">Chave de API</label>
      <input type="password" id="api_key" name="api_key" placeholder="whk_..." required autofocus />
      <button type="submit">Autorizar</button>
    </form>
    <p class="help">
      Crie ou copie sua chave em
      <a href="${esc(API_KEYS_URL)}" target="_blank" rel="noopener">Dashboard → Chaves de API</a>.
    </p>
  </div>
</body>
</html>`;
}

function errorPage(message: string): string {
  return `<!DOCTYPE html>
<html lang="pt-BR">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta name="robots" content="noindex" />
  <title>Erro — Whallet</title>
  <style>${PAGE_STYLE}</style>
</head>
<body>
  <div class="card">
    <div class="logo">${LOGO_SVG}</div>
    <h1>Erro de autorização</h1>
    <p class="subtitle">${esc(message)}</p>
  </div>
</body>
</html>`;
}

function esc(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}
