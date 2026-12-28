import { Elysia } from "elysia";
import { apiKey as globalApiKey } from "../config.js";
import { serverBase } from "../oauth/routes.js";
import { ACCESS_TOKEN_PREFIX, resolveAccessToken } from "../oauth/store.js";
import { jsonRpcError } from "./json-rpc.js";

function unauthorized(message: string, invalidToken = false): Response {
  const resourceMetadataUrl = `${serverBase()}/.well-known/oauth-protected-resource`;
  const error = invalidToken ? ', error="invalid_token"' : "";
  return jsonRpcError(401, -32001, message, {
    "WWW-Authenticate": `Bearer realm="whallet-mcp"${error}, resource_metadata="${resourceMetadataUrl}"`,
  });
}

/**
 * Extract API key from Authorization (Bearer) or X-API-Key, else global config.
 * OAuth access tokens (mcp_at_…) are resolved to the API key they were issued for;
 * anything else is taken as the API key itself.
 */
function resolveRequestApiKey(headers: Headers): string | Response {
  const authHeader = headers.get("authorization");
  const fromRequest = authHeader?.startsWith("Bearer ") ? authHeader.slice(7) : headers.get("x-api-key");
  const key = fromRequest?.trim() || globalApiKey?.trim() || "";

  if (key.startsWith(ACCESS_TOKEN_PREFIX)) {
    return resolveAccessToken(key)
      ?? unauthorized("Unauthorized: access token is invalid or was revoked. Reconnect via OAuth.", true);
  }
  return key || unauthorized("Unauthorized: connect via OAuth or pass Authorization: Bearer <key>.");
}

/** Rotas registradas depois deste plugin exigem credencial e recebem `validatedApiKey`. */
export const apiKeyAuth = new Elysia({ name: "api-key-auth" })
  .derive({ as: "scoped" }, ({ request }) => ({ credential: resolveRequestApiKey(request.headers) }))
  .onBeforeHandle({ as: "scoped" }, ({ credential }) => {
    if (credential instanceof Response) return credential;
  })
  .resolve({ as: "scoped" }, ({ credential }) => ({ validatedApiKey: credential as string }));
