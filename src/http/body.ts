import { clearTimeout, setTimeout } from "node:timers";

/** Evidência de disputa chega em base64: 10 MB de arquivo viram ~13,4 MB de JSON. */
export const MAX_BODY_BYTES = 15 * 1024 * 1024;
/** Para quem ainda não provou que a chave vale: um initialize tem menos de 2 KB. */
export const MAX_UNVERIFIED_BODY_BYTES = 64 * 1024;

const LARGE_BODY_BYTES = 1024 * 1024;
/** Em memória um corpo ocupa ~4x o tamanho, e o container tem 512 MB. */
const MAX_LARGE_BODIES = 2;
/** Uma resposta que nunca termina não segura a vaga para sempre. */
const LARGE_BODY_HOLD_MS = 3 * 60 * 1000;
const READ_TIMEOUT_MS = 60_000;
const SMALL_READ_TIMEOUT_MS = 10_000;

export class BodyTooLargeError extends Error {}
export class InvalidJsonError extends Error {}
export class BodyTimeoutError extends Error {}
export class ServerBusyError extends Error {}

/** Um por dono: uma chave só não ocupa todas as vagas. */
const largeBodyOwners = new Set<string>();
const holds = new WeakMap<Request, () => void>();

function holdLargeBody(request: Request, owner: string): void {
  if (holds.has(request)) return;
  if (largeBodyOwners.size >= MAX_LARGE_BODIES || largeBodyOwners.has(owner)) throw new ServerBusyError();
  largeBodyOwners.add(owner);
  const release = () => {
    if (!holds.delete(request)) return;
    clearTimeout(timer);
    largeBodyOwners.delete(owner);
  };
  const timer = setTimeout(release, LARGE_BODY_HOLD_MS).unref();
  holds.set(request, release);
}

/** Devolve a vaga do corpo grande quando a resposta termina, e não quando o handler retorna. */
export function releaseWhenSent(request: Request, response: Response): Response {
  const release = holds.get(request);
  if (!release) return response;
  if (!response.body) {
    release();
    return response;
  }
  const reader = response.body.getReader();
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (!done) return controller.enqueue(value);
        controller.close();
      } catch (error) {
        controller.error(error);
      }
      release();
    },
    async cancel(reason) {
      release();
      await reader.cancel(reason);
    },
  });
  return new Response(body, response);
}

/** Conta os bytes enquanto lê: o Content-Length pode faltar (chunked) ou mentir. */
async function readText(request: Request, maxBytes: number, owner: string): Promise<string> {
  const declared = Number(request.headers.get("content-length") ?? 0);
  if (declared > maxBytes) throw new BodyTooLargeError();
  if (!request.body) return "";
  if (declared > LARGE_BODY_BYTES) holdLargeBody(request, owner);

  const reader = request.body.getReader();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    void reader.cancel().catch(() => undefined);
  }, maxBytes > LARGE_BODY_BYTES ? READ_TIMEOUT_MS : SMALL_READ_TIMEOUT_MS);

  try {
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (timedOut) throw new BodyTimeoutError();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) throw new BodyTooLargeError();
      if (size > LARGE_BODY_BYTES) holdLargeBody(request, owner);
      chunks.push(value);
    }
    return Buffer.concat(chunks).toString("utf8");
  } catch (error) {
    holds.get(request)?.();
    void reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

type Parser = (context: { request: Request }, owner?: string) => Promise<unknown>;

/**
 * Parser do Elysia para JSON e formulário. Devolve null quando não há corpo ou o tipo é outro:
 * undefined faria o Elysia tentar o parser padrão dele, sem o limite de tamanho.
 */
export function bodyParser(maxBytes: number): Parser {
  return async ({ request }, owner = "anonymous") => {
    const type = request.headers.get("content-type")?.split(";")[0].trim().toLowerCase();

    if (type === "application/json") {
      const text = await readText(request, maxBytes, owner);
      if (!text) return null;
      try {
        return JSON.parse(text);
      } catch {
        holds.get(request)?.();
        throw new InvalidJsonError();
      }
    }

    if (type === "application/x-www-form-urlencoded") {
      return Object.fromEntries(new URLSearchParams(await readText(request, maxBytes, owner)));
    }

    return null;
  };
}
