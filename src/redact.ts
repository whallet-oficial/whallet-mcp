import { isIPv6 } from "node:net";

const SECRET_FIELDS = new Set(["secret", "webhookSecret", "apiKey", "api_key", "password", "token", "accessToken", "access_token"]);
const TAX_ID_FIELDS = new Set(["taxId", "tax_id", "cpf", "document"]);
const PHONE_FIELDS = new Set(["cellphone", "phone", "phoneNumber", "mobile"]);
const PIX_KEY_FIELDS = new Set(["key", "pixKey"]);

const API_KEY = /whk_[\w-]{8,}/g;
const FORMATTED_CPF = /\d{3}\.\d{3}\.(\d{3})-\d{2}/g;

function maskTaxId(value: string): string {
  const digits = value.replace(/\D/g, "");
  // CNPJ é dado público de empresa; CPF identifica uma pessoa.
  return digits.length === 11 ? `***.${digits.slice(3, 6)}.${digits.slice(6, 9)}-**` : value;
}

function maskPhone(value: string): string {
  return `*****${value.replace(/\D/g, "").slice(-4)}`;
}

function redactField(name: string, value: unknown, parent: Record<string, unknown>): unknown {
  if (SECRET_FIELDS.has(name) && value) return "[oculto]";
  if (typeof value === "string" || typeof value === "number") {
    const pixType = PIX_KEY_FIELDS.has(name) ? (parent.type ?? parent.keyType) : undefined;
    // Como número, o CPF perde o zero à esquerda.
    if (TAX_ID_FIELDS.has(name) || pixType === "CPF") return maskTaxId(typeof value === "number" ? String(value).padStart(11, "0") : value);
    if (PHONE_FIELDS.has(name) || pixType === "PHONE") return maskPhone(String(value));
  }
  return redact(value);
}

/**
 * Tira segredos e mascara CPF e telefone do que a API devolve, antes de chegar ao modelo. Nome e
 * e-mail ficam: é por eles que o lojista encontra um cliente.
 */
export function redact(value: unknown): unknown {
  if (typeof value === "string") {
    return value.replace(API_KEY, "whk_[oculto]").replace(FORMATTED_CPF, (cpf) => maskTaxId(cpf));
  }
  if (Array.isArray(value)) return value.map(redact);
  if (typeof value === "object" && value !== null) {
    const source = value as Record<string, unknown>;
    return Object.fromEntries(Object.entries(source).map(([name, field]) => [name, redactField(name, field, source)]));
  }
  return value;
}

/** Para mensagem de erro e log, onde nenhum dado pessoal faz falta. */
export function scrubText(text: string): string {
  return String(redact(text))
    .replace(/[^\s"'<>()]+@[^\s"'<>()]+/g, "[e-mail]")
    .replace(/\bBearer\s+\S+/gi, "Bearer [oculto]")
    .replace(/\b(?:sk|pk|rk|ghp|gho|xox[a-z]|mcp_at|mcp_rt)[_-][\w-]{6,}/g, "[oculto]")
    .replace(/\+?\d{10,14}\b/g, "[número]");
}

/** Só a rede (/24 no IPv4, /48 no IPv6): basta para ver um ataque e não aponta uma pessoa. */
export function maskIp(raw: string): string {
  const v4 = /\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}/.exec(raw)?.[0];
  if (v4) return `${v4.split(".").slice(0, 3).join(".")}.0/24`;
  const ip = raw.replace(/^\[|\].*$/g, "");
  if (!isIPv6(ip)) return "unknown";
  // Os três primeiros grupos, contando como zero os que "::" abrevia.
  const [head = "", tail] = ip.split("::");
  const groups = head ? head.split(":") : [];
  if (tail !== undefined) {
    const last = tail ? tail.split(":") : [];
    while (groups.length + last.length < 8) groups.push("0");
    groups.push(...last);
  }
  return `${groups.slice(0, 3).join(":")}::/48`;
}

function isInvisible(char: string): boolean {
  if (char === "\n" || char === "\t") return false;
  return /^[\p{Cc}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]$/u.test(char);
}

/** Tira o que o usuário não vê mas o modelo lê: controles, largura zero, inversão de direção e tags. */
export function stripInvisible(text: string): string {
  return Array.from(text).filter((char) => !isInvisible(char)).join("");
}

/** Na confirmação o valor vai como é: o que não se vê aparece como código, em vez de sumir. */
export function revealInvisible(text: string): string {
  return Array.from(text, (char) => (isInvisible(char) ? `\\u{${char.codePointAt(0)?.toString(16)}}` : char)).join("");
}
