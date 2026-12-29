import { Elysia } from "elysia";
import { isOn, PUBLIC_BASE_URL, resourceMetadataPath } from "../config.js";
import type { Principal } from "../context.js";
import { getClientIp } from "../oauth/security.js";
import { ACCESS_TOKEN_PREFIX, resolveAccessToken } from "../oauth/store.js";
import { maskIp } from "../redact.js";
import { audit } from "../telemetry.js";
import { looksLikeApiKey } from "../utils/api-key.js";
import { jsonRpcError } from "./json-rpc.js";
import { corsHeaders, originError } from "./origin.js";

/** Por que a credencial foi recusada; só para o log. */
const reasons = new WeakMap<Response, string>();

export function unauthorized(request: Request, message: string, reason: string, invalidToken = false): Response {
  const error = invalidToken ? ', error="invalid_token"' : "";
  const response = jsonRpcError(401, -32001, message, {
    "WWW-Authenticate": `Bearer realm="whallet-mcp"${error}, resource_metadata="${PUBLIC_BASE_URL}${resourceMetadataPath(new URL(request.url).pathname)}"`,
  });
  reasons.set(response, reason);
  return response;
}

/**
 * Quem está chamando, ou a resposta de recusa. Duas credenciais valem: o access token emitido por
 * este servidor (mcp_at_…) e a chave de API da Whallet (whk_…), em Authorization ou X-API-Key.
 * Qualquer outro token é recusado aqui, sem ser repassado à API.
 */
export function authorizeRequest(request: Request): Principal | Response {
  const refused = originError(request);
  if (refused) {
    const response = jsonRpcError(403, -32001, `Forbidden: ${refused} not allowed`);
    reasons.set(response, refused);
    return response;
  }

  const { headers } = request;
  const bearer = /^Bearer (.+)$/i.exec(headers.get("authorization") ?? "")?.[1];
  const credential = (bearer ?? headers.get("x-api-key") ?? "").trim();
  if (!credential) {
    return unauthorized(request, "Unauthorized: connect via OAuth or pass Authorization: Bearer <key>.", "missing");
  }

  // Quem manda o header só reduz o próprio acesso, nunca aumenta.
  const readOnly = isOn(headers.get("x-mcp-read-only"));

  if (credential.startsWith(ACCESS_TOKEN_PREFIX)) {
    const principal = resolveAccessToken(credential);
    if (principal) return { ...principal, readOnly: principal.readOnly || readOnly };
    return unauthorized(request, "Unauthorized: access token is invalid, expired or was revoked.", "invalid_token", true);
  }
  if (looksLikeApiKey(credential)) return { apiKey: credential, readOnly };
  return unauthorized(request, "Unauthorized: this server only accepts its own access tokens or a Whallet API key.", "foreign_token", true);
}

export function auditDenied(response: Response, request: Request, server: Parameters<typeof getClientIp>[1]): Response {
  audit("auth.denied", { reason: reasons.get(response), ip: maskIp(getClientIp(request, server)) });
  return response;
}

/** Rotas registradas depois deste plugin exigem credencial e recebem `principal`. */
export const apiKeyAuth = new Elysia({ name: "api-key-auth" })
  .derive({ as: "scoped" }, ({ request, set }) => {
    Object.assign(set.headers, corsHeaders(request));
    return { credential: authorizeRequest(request) };
  })
  .onBeforeHandle({ as: "scoped" }, ({ credential, request, server }) => {
    if (!(credential instanceof Response)) return;
    return auditDenied(credential, request, server);
  })
  .resolve({ as: "scoped" }, ({ credential }) => ({ principal: credential as Principal }));
