import minimist from "minimist";
import pkg from "../package.json" with { type: "json" };

const argv = minimist(process.argv.slice(2));

/** Chave global (stdio, ou HTTP de um tenant só). No HTTP multi-tenant ela vem em cada requisição. */
export const apiKey: string | undefined = argv.key || process.env.WHALLET_API_KEY;

export function validateApiKey(): string {
  return apiKey?.trim() ?? "";
}

/** Sobrescrevível para apontar o servidor a uma API local (ex.: http://localhost:3001/v1). */
export const WHALLET_API_BASE = (process.env.WHALLET_API_BASE ?? "https://api.whallet.org/v1").replace(/\/$/, "");

export const SERVER_NAME = "whallet-mcp";
export const SERVER_VERSION: string = pkg.version;
export const USER_AGENT = `${SERVER_NAME}/${SERVER_VERSION}`;

// Endereço público do servidor HTTP. É dele que saem o issuer e as URLs dos
// /.well-known — nunca dos headers da requisição. Localmente:
// MCP_PUBLIC_URL=http://localhost:3002.
export const PUBLIC_BASE_URL = (process.env.MCP_PUBLIC_URL ?? "https://mcp.whallet.org").replace(/\/$/, "");

/** Tela de chaves de API do dashboard, para onde a página de autorização manda o lojista. */
export const API_KEYS_URL = process.env.WHALLET_API_KEYS_URL ?? "https://app.whallet.org/api-keys";
