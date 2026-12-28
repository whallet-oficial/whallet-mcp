import { validateApiKey } from "../config.js";
import { getSessionApiKey } from "../context.js";

const KEY_PREFIX = "whk_";

/** Só o que tem cara de chave da Whallet segue para a API: token de outro serviço nunca é repassado. */
export function looksLikeApiKey(value: string): boolean {
  return value.startsWith(KEY_PREFIX) && value.length > KEY_PREFIX.length + 8 && value.length <= 256 && /^[\w-]+$/.test(value);
}

/**
 * HTTP: a chave da sessão, e só ela. stdio (sem sessão): a de WHALLET_API_KEY ou --key.
 * A chave nunca vem de argumento de ferramenta: o modelo poderia ser induzido a trocar de conta.
 */
export function resolveApiKey(sessionId: string | undefined): string | null {
  if (sessionId) return getSessionApiKey(sessionId) ?? null;
  return validateApiKey() || null;
}
