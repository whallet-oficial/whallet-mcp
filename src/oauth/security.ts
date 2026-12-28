import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { stripInvisible } from "../redact.js";
import { setInterval } from "node:timers";

// ---------------------------------------------------------------------------
// Client IP
//
// No Azure Container Apps o envoy da ingress acrescenta o IP de quem conectou no fim do
// X-Forwarded-For; o resto do header veio do cliente e pode ser forjado. Só a última entrada vale,
// e só com MCP_TRUST_PROXY=1 (sem proxy na frente, o header inteiro é do cliente).
// ---------------------------------------------------------------------------

type IpSource = { requestIP(request: Request): { address: string } | null };

export function getClientIp(req: Request, server: IpSource | null): string {
  if (process.env.MCP_TRUST_PROXY === "1") {
    const hops = req.headers.get("x-forwarded-for")?.split(",").map((hop) => hop.trim()).filter(Boolean);
    const last = hops?.at(-1);
    if (last) return last;
  }
  return server?.requestIP(req)?.address ?? "unknown";
}

// ---------------------------------------------------------------------------
// Rate limiting — sliding window, per IP, with a bounded store
// ---------------------------------------------------------------------------

export const RATE_LIMIT_MAX = 10;
export const RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000;
export const RATE_LIMIT_MAX_ENTRIES = 10_000;

export const rateLimitStore = new Map<string, number[]>();

/** Drops timestamps outside the window and IPs left with none. */
export function sweepRateLimitStore(now = Date.now()): void {
  for (const [ip, times] of rateLimitStore) {
    const recent = times.filter((t) => t > now - RATE_LIMIT_WINDOW_MS);
    if (recent.length) rateLimitStore.set(ip, recent);
    else rateLimitStore.delete(ip);
  }
}

setInterval(() => sweepRateLimitStore(), 60_000).unref();

export function isRateLimited(ip: string, now = Date.now()): boolean {
  const recent = (rateLimitStore.get(ip) ?? []).filter((t) => t > now - RATE_LIMIT_WINDOW_MS);
  if (recent.length >= RATE_LIMIT_MAX) {
    rateLimitStore.set(ip, recent);
    return true;
  }

  if (!rateLimitStore.has(ip) && rateLimitStore.size >= RATE_LIMIT_MAX_ENTRIES) {
    sweepRateLimitStore(now);
    // Still full: evict the oldest IPs (Map keeps insertion order).
    for (const oldest of rateLimitStore.keys()) {
      if (rateLimitStore.size < RATE_LIMIT_MAX_ENTRIES) break;
      rateLimitStore.delete(oldest);
    }
  }

  rateLimitStore.set(ip, [...recent, now]);
  return false;
}

// ---------------------------------------------------------------------------
// CSRF — double submit: random token in a SameSite=Strict cookie on GET
// /authorize, echoed in a hidden field and compared on POST.
// ---------------------------------------------------------------------------

export const CSRF_COOKIE = "mcp_oauth_csrf";
const CSRF_MAX_AGE_SECONDS = 15 * 60;

export function newCsrfToken(): string {
  return randomBytes(32).toString("base64url");
}

export function csrfCookie(token: string, secure: boolean): string {
  const attrs = [
    `${CSRF_COOKIE}=${token}`,
    "Path=/authorize",
    `Max-Age=${CSRF_MAX_AGE_SECONDS}`,
    "HttpOnly",
    "SameSite=Strict",
  ];
  if (secure) attrs.push("Secure");
  return attrs.join("; ");
}

export function readCookie(req: Request, name: string): string | undefined {
  const raw = req.headers.get("cookie");
  if (!raw) return undefined;
  for (const part of raw.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return undefined;
}

export function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

export function verifyCsrf(req: Request, submitted: string | undefined): boolean {
  const cookie = readCookie(req, CSRF_COOKIE);
  return Boolean(cookie && submitted && safeEqual(cookie, submitted));
}

// ---------------------------------------------------------------------------
// PKCE (S256)
// ---------------------------------------------------------------------------

export function verifyPkce(verifier: string, challenge: string): boolean {
  // RFC 7636 §4.1: 43 a 128 caracteres; menos que isso dá para adivinhar.
  if (!/^[\w.~-]{43,128}$/.test(verifier)) return false;
  const computed = createHash("sha256").update(verifier).digest("base64url");
  return safeEqual(computed, challenge);
}

// ---------------------------------------------------------------------------
// Dynamic Client Registration metadata (RFC 7591 / RFC 8252)
// ---------------------------------------------------------------------------

export const MAX_REDIRECT_URIS = 10;
const MAX_REDIRECT_URI_LENGTH = 2048;
/** O client_id carrega as redirect_uris seladas e vai na query do /authorize: precisa caber numa URL. */
export const MAX_REDIRECT_URIS_TOTAL_LENGTH = 2048;
const MAX_CLIENT_NAME_LENGTH = 100;

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
/** Apps que registram um esquema curto. Os outros usam o formato da RFC 8252 (com.empresa.app:). */
const APP_SCHEMES = new Set([
  "cursor:", "vscode:", "vscode-insiders:", "windsurf:", "claude:", "zed:", "kiro:", "goose:", "raycast:", "warp:", "jetbrains:", "chatgpt:",
]);

function isAppScheme(protocol: string): boolean {
  return APP_SCHEMES.has(protocol) || /^[a-z][a-z0-9-]*\.[a-z0-9.-]+:$/.test(protocol);
}

/**
 * https anywhere; http only on loopback (native apps, RFC 8252 §7.3);
 * private-use schemes only for known apps and reverse-domain names (RFC 8252 §7.1):
 * Windows runs some of the others (ms-msdt:, search-ms:). Returns the error, or null when valid.
 */
export function redirectUriError(raw: unknown): string | null {
  if (typeof raw !== "string" || !raw || raw.length > MAX_REDIRECT_URI_LENGTH) {
    return "redirect_uris must be non-empty strings";
  }

  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return `invalid redirect_uri: ${raw}`;
  }

  if (url.username || url.password) return "redirect_uri must not contain credentials";
  if (url.hash) return "redirect_uri must not contain a fragment";

  if (url.protocol === "https:") return url.hostname ? null : `invalid redirect_uri: ${raw}`;
  if (url.protocol === "http:") {
    return LOOPBACK_HOSTS.has(url.hostname) ? null : "http redirect_uri is only allowed for loopback";
  }
  if (!isAppScheme(url.protocol)) return `redirect_uri scheme not allowed: ${url.protocol}`;
  return null;
}

export function sanitizeClientName(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const name = stripInvisible(raw).replace(/\s+/g, " ").trim().slice(0, MAX_CLIENT_NAME_LENGTH);
  return name || undefined;
}

/** What the consent page shows as the destination of the API key. */
export function redirectTarget(redirectUri: string): string {
  const url = new URL(redirectUri);
  return url.protocol === "https:" || url.protocol === "http:" ? url.host : `${url.protocol}//${url.host}`;
}
