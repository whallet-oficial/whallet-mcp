import { validateApiKey } from "../config.js";
import { getSessionApiKey } from "../context.js";

const KEY_PREFIX = "whk_";

/** Modelos às vezes preenchem `apiKey` com texto de exemplo; só vale o que tem cara de chave da Whallet. */
function looksLikeApiKey(value: string): boolean {
  return value.startsWith(KEY_PREFIX) && value.length > KEY_PREFIX.length + 8 && !/\s/.test(value);
}

/**
 * 1) Tool param (com formato de chave) → 2) session registry → 3) global env/argv
 */
export function resolveApiKey(
  sessionId: string | undefined,
  paramApiKey?: string
): string | null {
  const fromParam = paramApiKey?.trim();
  if (fromParam && looksLikeApiKey(fromParam)) return fromParam;

  const fromSession = getSessionApiKey(sessionId);
  if (fromSession?.trim()) return fromSession;

  return validateApiKey() || null;
}
