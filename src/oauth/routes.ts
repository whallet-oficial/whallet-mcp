import express from "express";
import type { NextFunction, Request, RequestHandler, Response } from "express";
import { API_KEYS_URL, PUBLIC_BASE_URL, USER_AGENT, WHALLET_API_BASE } from "../config.js";
import { fetchWhallet } from "../http/api.js";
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
  ACCESS_TOKEN_PREFIX,
  consumeAuthCode,
  createAuthCode,
  getClient,
  issueAccessToken,
  registerClient,
  revokeAccessToken,
} from "./store.js";

type ExpressWithParsers = {
  json: (opts?: object) => RequestHandler;
  urlencoded: (opts?: object) => RequestHandler;
};
const _express = express as unknown as ExpressWithParsers;
const jsonParser = _express.json();
const urlencodedParser = _express.urlencoded({ extended: false });

type BodyRequest = Request & { body?: unknown };

export const oauthRouter = express.Router();

// ---------------------------------------------------------------------------
// CORS — all OAuth endpoints must be reachable from browser contexts
// ---------------------------------------------------------------------------
oauthRouter.use((req: Request, res: Response, next: NextFunction) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
  res.setHeader("Access-Control-Max-Age", "86400");
  if (req.method === "OPTIONS") {
    res.status(204).end();
    return;
  }
  next();
});

// ---------------------------------------------------------------------------
// RFC 9728 — OAuth 2.0 Protected Resource Metadata
// ---------------------------------------------------------------------------
oauthRouter.get("/.well-known/oauth-protected-resource", (_req: Request, res: Response) => {
  const base = serverBase();
  res.json({
    resource: `${base}/mcp`,
    authorization_servers: [base],
    bearer_methods_supported: ["header"],
    resource_documentation: "https://github.com/whallet-oficial/whallet-mcp",
    scopes_supported: ["mcp"],
  });
});

// ---------------------------------------------------------------------------
// RFC 8414 — OAuth 2.0 Authorization Server Metadata
// ---------------------------------------------------------------------------
oauthRouter.get("/.well-known/oauth-authorization-server", (_req: Request, res: Response) => {
  const base = serverBase();
  res.json({
    issuer: base,
    authorization_endpoint: `${base}/authorize`,
    token_endpoint: `${base}/token`,
    registration_endpoint: `${base}/register`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    scopes_supported: ["mcp"],
    revocation_endpoint: `${base}/revoke`,
  });
});

// ---------------------------------------------------------------------------
// Dynamic Client Registration (RFC 7591)
// ---------------------------------------------------------------------------
oauthRouter.post("/register", jsonParser, (req: Request, res: Response) => {
  const body = ((req as BodyRequest).body ?? {}) as Record<string, unknown>;
  const { redirect_uris, client_name } = body;

  if (!Array.isArray(redirect_uris) || redirect_uris.length === 0) {
    res.status(400).json({
      error: "invalid_redirect_uri",
      error_description: "redirect_uris is required",
    });
    return;
  }

  if (redirect_uris.length > MAX_REDIRECT_URIS) {
    res.status(400).json({
      error: "invalid_redirect_uri",
      error_description: `at most ${MAX_REDIRECT_URIS} redirect_uris are allowed`,
    });
    return;
  }

  if (JSON.stringify(redirect_uris).length > MAX_REDIRECT_URIS_TOTAL_LENGTH) {
    res.status(400).json({
      error: "invalid_redirect_uri",
      error_description: `redirect_uris together must fit in ${MAX_REDIRECT_URIS_TOTAL_LENGTH} characters`,
    });
    return;
  }

  for (const uri of redirect_uris) {
    const uriError = redirectUriError(uri);
    if (uriError) {
      res.status(400).json({ error: "invalid_redirect_uri", error_description: uriError });
      return;
    }
  }

  const client = registerClient(redirect_uris as string[], sanitizeClientName(client_name));

  res.status(201).json({
    client_id: client.clientId,
    redirect_uris: client.redirectUris,
    client_name: client.clientName,
    grant_types: ["authorization_code"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  });
});

// ---------------------------------------------------------------------------
// Authorization endpoint — GET (show form)
// ---------------------------------------------------------------------------
oauthRouter.get("/authorize", (req: Request, res: Response) => {
  const q = req.query as Record<string, string | undefined>;
  const {
    client_id, redirect_uri, code_challenge,
    code_challenge_method, state, response_type,
    scope, resource,
  } = q;

  const paramError = validateAuthorizeParams({ client_id, redirect_uri, code_challenge, code_challenge_method, response_type });
  if (paramError) {
    res.status(400).send(errorPage(paramError));
    return;
  }

  // redirectUriError also covers clients registered before redirect_uris were validated.
  const client = getClient(client_id!)!;
  if (!client.redirectUris.includes(redirect_uri!) || redirectUriError(redirect_uri)) {
    res.status(400).send(errorPage("Invalid client or redirect URI."));
    return;
  }

  const csrfToken = newCsrfToken();
  res.setHeader("Set-Cookie", csrfCookie(csrfToken, PUBLIC_BASE_URL.startsWith("https:")));
  setFormSecurityHeaders(res);
  res.send(authorizePage({
    clientName: client.clientName,
    csrfToken,
    clientId: client_id!,
    redirectUri: redirect_uri!,
    codeChallenge: code_challenge!,
    state,
    scope,
    resource,
  }));
});

// ---------------------------------------------------------------------------
// Authorization endpoint — POST (process API key submission)
// ---------------------------------------------------------------------------
oauthRouter.post("/authorize", urlencodedParser, async (req: Request, res: Response) => {
  if (isRateLimited(getClientIp(req))) {
    res.status(429).json({
      error: "too_many_requests",
      error_description: "Too many authorization attempts. Try again in 15 minutes.",
    });
    return;
  }

  const body = ((req as BodyRequest).body ?? {}) as Record<string, string | undefined>;
  const { client_id, redirect_uri, code_challenge, state, api_key, scope, resource, csrf_token } = body;

  if (!verifyCsrf(req, csrf_token)) {
    setFormSecurityHeaders(res);
    res.status(400).send(errorPage("Sessão de autorização expirada. Volte ao seu assistente e conecte de novo."));
    return;
  }

  if (!client_id || !redirect_uri || !code_challenge || !api_key) {
    setFormSecurityHeaders(res);
    res.status(400).send(errorPage("Missing required fields."));
    return;
  }

  const client = getClient(client_id);
  if (!client || !client.redirectUris.includes(redirect_uri) || redirectUriError(redirect_uri)) {
    setFormSecurityHeaders(res);
    res.status(400).send(errorPage("Invalid client or redirect URI."));
    return;
  }

  const keyCheck = await validateWhalletKey(api_key);
  if (keyCheck !== "valid") {
    setFormSecurityHeaders(res);
    res.send(authorizePage({
      clientName: client.clientName,
      csrfToken: csrf_token!,
      clientId: client_id,
      redirectUri: redirect_uri,
      codeChallenge: code_challenge,
      state,
      scope,
      resource,
      error: keyCheck === "invalid"
        ? "Chave de API inválida ou inativa. Confira a chave no dashboard da Whallet."
        : "Não conseguimos validar sua chave agora. Tente de novo em instantes.",
    }));
    return;
  }

  const code = createAuthCode(client_id, redirect_uri, code_challenge, api_key, scope, resource);

  const base = serverBase();
  const redirectUrl = new URL(redirect_uri);
  redirectUrl.searchParams.set("code", code);
  redirectUrl.searchParams.set("iss", base);   // RFC 9207 — issuer identification
  if (state) redirectUrl.searchParams.set("state", state);

  res.redirect(redirectUrl.toString());
});

// ---------------------------------------------------------------------------
// Token endpoint — exchange code for access token
// ---------------------------------------------------------------------------
oauthRouter.post("/token", urlencodedParser, jsonParser, (req: Request, res: Response) => {
  const body = ((req as BodyRequest).body ?? {}) as Record<string, string | undefined>;
  const { grant_type, code, redirect_uri, code_verifier, client_id, resource } = body;

  if (grant_type !== "authorization_code") {
    res.status(400).json({ error: "unsupported_grant_type" });
    return;
  }

  if (!code || !redirect_uri || !code_verifier || !client_id) {
    res.status(400).json({
      error: "invalid_request",
      error_description: "Missing required parameters",
    });
    return;
  }

  const entry = consumeAuthCode(code, client_id);
  if (!entry) {
    res.status(400).json({
      error: "invalid_grant",
      error_description: "Authorization code is invalid or expired",
    });
    return;
  }

  if (entry.redirectUri !== redirect_uri) {
    res.status(400).json({
      error: "invalid_grant",
      error_description: "client_id or redirect_uri mismatch",
    });
    return;
  }

  // RFC 8707: resource sent in token request must match what was authorized
  if (entry.resource && resource && entry.resource !== resource) {
    res.status(400).json({
      error: "invalid_target",
      error_description: "resource parameter does not match the authorized resource",
    });
    return;
  }

  if (!verifyPkce(code_verifier, entry.codeChallenge)) {
    res.status(400).json({
      error: "invalid_grant",
      error_description: "PKCE verification failed",
    });
    return;
  }

  const tokenResponse: Record<string, string> = {
    access_token: issueAccessToken(entry.clientId, entry.apiKey, entry.scope),
    token_type: "bearer",
  };
  if (entry.scope) tokenResponse.scope = entry.scope;

  res.json(tokenResponse);
});

// ---------------------------------------------------------------------------
// Token revocation (RFC 7009) — always 200, even for unknown tokens.
// ---------------------------------------------------------------------------
oauthRouter.post("/revoke", urlencodedParser, jsonParser, (req: Request, res: Response) => {
  const body = ((req as BodyRequest).body ?? {}) as Record<string, string | undefined>;
  if (body.token?.startsWith(ACCESS_TOKEN_PREFIX)) revokeAccessToken(body.token);
  res.status(200).end();
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Fixed public URL — never derived from Host / X-Forwarded-* (RFC 8414 issuer). */
export function serverBase(): string {
  return PUBLIC_BASE_URL;
}

function setFormSecurityHeaders(res: Response): void {
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Content-Security-Policy", "frame-ancestors 'none'");
}

async function validateWhalletKey(apiKey: string): Promise<"valid" | "invalid" | "unavailable"> {
  try {
    const resp = await fetchWhallet(`${WHALLET_API_BASE}/stores/get`, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "User-Agent": USER_AGENT,
      },
      attemptTimeoutMs: 8000,
    });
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

interface AuthorizePageOptions {
  clientName?: string;
  csrfToken: string;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  state?: string;
  scope?: string;
  resource?: string;
  error?: string;
}

function validateAuthorizeParams(params: Record<string, string | undefined>): string | null {
  if (!params.client_id) return "Missing client_id.";
  if (!params.redirect_uri) return "Missing redirect_uri.";
  if (!params.code_challenge) return "Missing code_challenge.";
  if (params.code_challenge_method !== "S256") return "Only S256 code_challenge_method is supported.";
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
  const { clientName, csrfToken, clientId, redirectUri, codeChallenge, state, scope, resource, error } = opts;
  const errorHtml = error ? `<p class="error">${esc(error)}</p>` : "";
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
      Esse aplicativo vai poder agir na sua conta como a sua chave de API: consultar vendas e clientes,
      criar cobranças, estornar e fazer saques. Uma chave <strong>whk_test_</strong> (Modo Teste) não mexe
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
      <input type="hidden" name="resource" value="${esc(resource ?? "")}" />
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
