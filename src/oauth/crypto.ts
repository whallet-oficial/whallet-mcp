import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

const ALGORITHM = "aes-256-gcm";
const IV_LEN = 12;
const TAG_LEN = 16;

/**
 * 32 bytes de MCP_TOKEN_KEY (64 hex). Sem a variável, uma chave aleatória por processo:
 * serve para desenvolvimento, mas todo token emitido morre quando o processo reinicia.
 */
function loadTokenKey(): Buffer {
  const fromEnv = process.env.MCP_TOKEN_KEY?.trim();
  if (!fromEnv) {
    return randomBytes(32);
  }
  const key = Buffer.from(fromEnv, "hex");
  if (key.length !== 32) throw new Error("MCP_TOKEN_KEY precisa ter exatamente 64 caracteres hex (32 bytes).");
  return key;
}

const key = loadTokenKey();

/**
 * AES-256-GCM de um JSON, em base64url: IV(12) + TAG(16) + CIPHERTEXT. `purpose` entra como AAD,
 * então um valor selado como code não abre como token (nem o contrário).
 */
export function seal(purpose: string, payload: unknown): string {
  const iv = randomBytes(IV_LEN);
  const cipher = createCipheriv(ALGORITHM, key, iv);
  cipher.setAAD(Buffer.from(purpose));
  const body = Buffer.concat([cipher.update(JSON.stringify(payload), "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64url");
}

/** Abre um valor de `seal`; undefined se foi adulterado, é de outro propósito ou de outra chave. */
export function open<T>(purpose: string, sealed: string): T | undefined {
  try {
    const data = Buffer.from(sealed, "base64url");
    // Decodificar base64url ignora lixo ("=", "!", espaço): sem isto, um token usado "mudaria" de hash.
    if (data.toString("base64url") !== sealed) return undefined;
    if (data.length <= IV_LEN + TAG_LEN) return undefined;
    const decipher = createDecipheriv(ALGORITHM, key, data.subarray(0, IV_LEN));
    decipher.setAAD(Buffer.from(purpose));
    decipher.setAuthTag(data.subarray(IV_LEN, IV_LEN + TAG_LEN));
    const plain = Buffer.concat([decipher.update(data.subarray(IV_LEN + TAG_LEN)), decipher.final()]);
    return JSON.parse(plain.toString("utf8")) as T;
  } catch {
    return undefined;
  }
}
