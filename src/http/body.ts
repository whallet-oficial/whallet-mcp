/** Evidência de disputa chega em base64: 10 MB de arquivo viram ~13,4 MB de JSON. */
export const MAX_BODY_BYTES = 15 * 1024 * 1024;

export class BodyTooLargeError extends Error {}
export class InvalidJsonError extends Error {}

/** Conta os bytes enquanto lê: o Content-Length pode faltar (chunked) ou mentir. */
async function readText(request: Request, maxBytes: number): Promise<string> {
  if (Number(request.headers.get("content-length") ?? 0) > maxBytes) throw new BodyTooLargeError();
  if (!request.body) return "";

  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of request.body) {
    size += chunk.byteLength;
    if (size > maxBytes) throw new BodyTooLargeError();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

type Parser = (context: { request: Request }) => Promise<unknown>;

/**
 * Parser do Elysia para JSON e formulário. Devolve null quando não há corpo ou o tipo é outro:
 * undefined faria o Elysia tentar o parser padrão dele, sem o limite de tamanho.
 */
export function bodyParser(maxBytes: number): Parser {
  return async ({ request }) => {
    const type = request.headers.get("content-type")?.split(";")[0].trim().toLowerCase();

    if (type === "application/json") {
      const text = await readText(request, maxBytes);
      if (!text) return null;
      try {
        return JSON.parse(text);
      } catch {
        throw new InvalidJsonError();
      }
    }

    if (type === "application/x-www-form-urlencoded") {
      return Object.fromEntries(new URLSearchParams(await readText(request, maxBytes)));
    }

    return null;
  };
}
