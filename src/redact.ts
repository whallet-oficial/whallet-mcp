const SECRET_FIELDS = new Set(["secret", "webhookSecret", "apiKey", "password", "token", "accessToken"]);
const API_KEY = /whk_[\w-]{8,}/g;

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
  if (typeof value === "string") {
    if (name === "taxId") return maskTaxId(value);
    if (name === "cellphone" || name === "phone") return maskPhone(value);
    if (name === "key" && parent.type === "CPF") return maskTaxId(value);
    if (name === "key" && parent.type === "PHONE") return maskPhone(value);
  }
  return redact(value);
}

/** Tira segredos e mascara CPF e telefone do que a API devolve, antes de chegar ao modelo. */
export function redact(value: unknown): unknown {
  if (typeof value === "string") return value.replace(API_KEY, "whk_[oculto]");
  if (Array.isArray(value)) return value.map(redact);
  if (typeof value === "object" && value !== null) {
    const source = value as Record<string, unknown>;
    return Object.fromEntries(Object.entries(source).map(([name, field]) => [name, redactField(name, field, source)]));
  }
  return value;
}

function isInvisible(char: string): boolean {
  if (char === "\n" || char === "\t") return false;
  const code = char.codePointAt(0) ?? 0;
  const control = code < 0x20 || (code >= 0x7f && code < 0xa0);
  const bidi = (code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069);
  const tag = code >= 0xe0000 && code <= 0xe007f;
  return control || bidi || tag;
}

/** Tira o que o usuário não vê mas o modelo lê: controles, inversão de direção e tags Unicode. */
export function stripInvisible(text: string): string {
  return Array.from(text).filter((char) => !isInvisible(char)).join("");
}
