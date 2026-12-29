import minimist from "minimist";
import pkg from "../package.json" with { type: "json" };

const argv = minimist(process.argv.slice(2));

/** Chave do stdio. No HTTP ela é ignorada: cada requisição traz a sua credencial. */
export const apiKey: string | undefined = argv.key || process.env.WHALLET_API_KEY;

export function validateApiKey(): string {
  return apiKey?.trim() ?? "";
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

export function isLoopback(hostname: string): boolean {
  return LOOPBACK_HOSTS.has(hostname);
}

/** A chave de API vai para este endereço: fora da própria máquina, só por HTTPS. */
function apiBase(): string {
  const url = new URL(process.env.WHALLET_API_BASE ?? "https://api.whallet.org/v1");
  if (url.protocol !== "https:" && !isLoopback(url.hostname)) throw new Error("WHALLET_API_BASE precisa ser https.");
  return url.href.replace(/\/$/, "");
}

/** Sobrescrevível para apontar o servidor a uma API local (ex.: http://localhost:3001/v1). */
export const WHALLET_API_BASE = apiBase();

/** Onde a API guarda as evidências de disputa (Cloudflare R2). */
export const UPLOAD_HOST_SUFFIX = ".r2.cloudflarestorage.com";

/** Sem MCP_HOST, só a própria máquina alcança o servidor. A imagem Docker define 0.0.0.0. */
export const BIND_HOST = process.env.MCP_HOST ?? "127.0.0.1";

/** Trava de segurança: qualquer valor liga, menos os que dizem claramente que não. */
export function isOn(value: string | null | undefined): boolean {
  return !["", "0", "false", "no", "off"].includes((value ?? "").trim().toLowerCase());
}

/** stdio: WHALLET_MCP_READ_ONLY=1 registra só as ferramentas de consulta. */
export const READ_ONLY = isOn(process.env.WHALLET_MCP_READ_ONLY);

export const SERVER_NAME = "whallet-mcp";
export const SERVER_VERSION: string = pkg.version;
export const USER_AGENT = `${SERVER_NAME}/${SERVER_VERSION}`;

// Endereço público do servidor HTTP. É dele que saem o issuer e as URLs dos
// /.well-known — nunca dos headers da requisição. Localmente:
// MCP_PUBLIC_URL=http://localhost:3002.
export const PUBLIC_BASE_URL = (process.env.MCP_PUBLIC_URL ?? "https://mcp.whallet.org").replace(/\/$/, "");

/** O recurso que os tokens OAuth autorizam (RFC 8707). */
export const RESOURCE_URL = `${PUBLIC_BASE_URL}/mcp`;

/** O MCP atende na raiz e em /mcp, com as mesmas regras. São o mesmo recurso: um token vale nos dois. */
export const MCP_PATHS = ["/", "/mcp"] as const;

/** RFC 9728: cada endereço tem a sua descrição, e o cliente confere se ela cita o endereço que ele usou. */
export function resourceMetadataPath(path: string): string {
  return `/.well-known/oauth-protected-resource${path.replace(/\/$/, "")}`;
}

/** Origens de navegador aceitas no /mcp além da própria, separadas por vírgula. */
export const ALLOWED_ORIGINS = new Set(
  (process.env.MCP_ALLOWED_ORIGINS ?? "").split(",").map((origin) => origin.trim()).filter(Boolean),
);

/** Tela de chaves de API do dashboard, para onde a página de autorização manda o lojista. */
export const API_KEYS_URL = process.env.WHALLET_API_KEYS_URL ?? "https://app.whallet.org/api-keys";
