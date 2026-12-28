import { ALLOWED_ORIGINS, BIND_HOST, isLoopback, PUBLIC_BASE_URL } from "../config.js";

const PUBLIC = new URL(PUBLIC_BASE_URL);
const LOCAL_ONLY = isLoopback(BIND_HOST);

/**
 * O spec do MCP manda validar o Origin (DNS rebinding). Clientes fora do navegador não mandam o
 * header; os de navegador precisam estar em MCP_ALLOWED_ORIGINS.
 */
function isAllowedOrigin(origin: string): boolean {
  return origin === PUBLIC.origin || ALLOWED_ORIGINS.has(origin);
}

/** Servidor local: um Host que não é a própria máquina é um domínio apontado para 127.0.0.1. */
function isAllowedHost(host: string | null): boolean {
  if (!LOCAL_ONLY) return true;
  if (!host || !URL.canParse(`http://${host}`)) return false;
  const { hostname } = new URL(`http://${host}`);
  return isLoopback(hostname) || hostname === PUBLIC.hostname;
}

/** Por que a requisição é recusada antes de olhar a credencial, ou null se passa. */
export function originError(request: Request): string | null {
  const origin = request.headers.get("origin");
  if (origin !== null && !isAllowedOrigin(origin)) return "origin";
  return isAllowedHost(request.headers.get("host")) ? null : "host";
}

export function corsHeaders(request: Request): Record<string, string> {
  const origin = request.headers.get("origin");
  if (!origin || !isAllowedOrigin(origin)) return {};
  return {
    "access-control-allow-origin": origin,
    "access-control-expose-headers": "Mcp-Session-Id, WWW-Authenticate",
    vary: "Origin",
  };
}

export function preflight(request: Request): Response {
  if (originError(request)) return new Response(null, { status: 403 });
  return new Response(null, {
    status: 204,
    headers: {
      ...corsHeaders(request),
      "access-control-allow-methods": "GET, POST, DELETE",
      "access-control-allow-headers":
        "Content-Type, Accept, Authorization, X-API-Key, X-MCP-Read-Only, Mcp-Session-Id, Mcp-Protocol-Version, Last-Event-ID",
      "access-control-max-age": "86400",
    },
  });
}
