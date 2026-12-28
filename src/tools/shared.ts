import type { ZodRawShapeCompat } from "@modelcontextprotocol/sdk/server/zod-compat.js";
import { z } from "zod";
import { UserFacingError } from "../errors.js";
import { scrubText } from "../redact.js";
import { audit } from "../telemetry.js";

/** O que os registerXxxTools usam do McpServer: registrar com nome, descrição, schema e handler. */
export type ToolRegistrar = {
  tool(name: string, description: string, schema: ZodRawShapeCompat, handler: (...args: any[]) => unknown): unknown;
};

export const dateParam = z.string().optional().describe("YYYY-MM-DD, horário de Brasília (inclusive).");

/** after/before/limit/startDate/endDate das rotas de listagem. */
export const listParams = {
  after: z.string().optional().describe("Cursor: pagination.next da página anterior."),
  before: z.string().optional().describe("Cursor: pagination.before da página atual."),
  limit: z.number().int().min(1).max(100).optional(),
  startDate: dateParam,
  endDate: dateParam,
};

/** Status aceitos no filtro de checkouts (`bill_...`). `PAID` inclui os pagos em disputa. */
export const checkoutStatus = z.enum(["PENDING", "PAID", "REFUNDED", "REDEEMED", "EXPIRED", "ACTIVE", "CANCELLED"]);

/** Métodos que filtram checkouts e links no get/list: casa quem oferece o método, mesmo oferecendo outros. */
export const checkoutMethodFilter = z.enum(["PIX", "BOLETO"]);

export const metadataStrings = z
  .record(z.string(), z.string())
  .describe("Pares chave/valor; os valores precisam ser texto.");

const checkoutItem = z
  .object({
    id: z.string().describe("ID público do produto na loja (prod_...)."),
    quantity: z.number().int().min(1).max(10000).default(1),
  })
  .strict();

/** Campos de criação comuns ao checkout de pagamento único e ao link de pagamento. */
export const checkoutCreateShape = {
  items: z
    .array(checkoutItem)
    .min(1)
    .describe("Produtos já cadastrados. O total (preço × quantidade) é calculado pela Whallet; mínimo R$ 1,00."),
  methods: z
    .array(checkoutMethodFilter)
    .min(1)
    .optional()
    .describe("Padrão: [\"PIX\"]. Cartão, Apple Pay e Google Pay ainda não estão disponíveis."),
  returnUrl: z.string().url().optional().describe("Para onde o botão \"Voltar\" leva (http ou https)."),
  completionUrl: z.string().url().optional().describe("Para onde o cliente vai depois de pagar (http ou https)."),
  coupons: z.array(z.string()).max(50).optional().describe("Códigos de cupom já cadastrados que a página aceita."),
  externalId: z
    .string()
    .optional()
    .describe("ID no seu sistema. Se já existe um com o mesmo externalId, a API devolve o existente e ignora os dados novos."),
  upSellProductId: z
    .string()
    .optional()
    .describe("id ou externalId de um produto avulso ativo, oferecido com um clique na tela de sucesso."),
  dueDate: z
    .string()
    .optional()
    .describe("Vencimento do boleto (YYYY-MM-DD), entre hoje e 365 dias; exige BOLETO em methods. Padrão: 3 dias úteis."),
  interest: z
    .object({ value: z.number().int().min(0) })
    .strict()
    .optional()
    .describe("Juros por atraso do boleto; exige BOLETO em methods."),
  fine: z
    .object({ value: z.number().int().min(0), type: z.enum(["PERCENTAGE", "FIXED"]) })
    .strict()
    .optional()
    .describe("Multa por atraso do boleto; exige BOLETO em methods."),
  pix: z
    .object({
      discount: z
        .object({
          kind: z.enum(["PERCENTAGE", "FIXED"]),
          value: z.number().int().min(1).describe("PERCENTAGE: centésimos de ponto percentual (500 = 5%). FIXED: centavos."),
          stackWithCoupons: z.boolean().describe("Se o desconto no Pix soma com cupom."),
        })
        .strict(),
    })
    .strict()
    .optional()
    .describe("Desconto para quem paga com Pix. Exige PIX em methods e o recurso habilitado na loja."),
  metadata: z.record(z.string(), z.unknown()).optional().describe("Campo livre (até 10.000 caracteres em JSON)."),
};

type CheckoutCreateParams = Partial<Record<keyof typeof checkoutCreateShape, unknown>>;

/** Corpo do POST de criação: só os campos preenchidos. */
export function checkoutCreateBody(p: CheckoutCreateParams, extra: Record<string, unknown> = {}): Record<string, unknown> {
  const filled = Object.entries(p).filter(
    ([key, value]) =>
      key in checkoutCreateShape &&
      value !== undefined &&
      value !== null &&
      value !== "" &&
      !(Array.isArray(value) && value.length === 0),
  );
  return { ...Object.fromEntries(filled), items: p.items, ...extra };
}

export type Pagination = {
  hasMore?: boolean;
  next?: string | null;
  before?: string | null;
};

export function paginationHint(pagination: Pagination | undefined): string {
  if (!pagination) return "";
  const parts: string[] = [];
  if (pagination.hasMore && pagination.next) {
    parts.push(`Próxima página: use after="${pagination.next}".`);
  }
  if (pagination.before) {
    parts.push(`Anterior: before="${pagination.before}".`);
  }
  return parts.length ? `\n\n📄 **Paginação:** ${parts.join(" ")}` : "";
}

export function buildQuery(
  params: Record<string, string | number | undefined | null>
): string {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === "") continue;
    q.set(k, String(v));
  }
  const s = q.toString();
  return s ? `?${s}` : "";
}

/**
 * Erro de ferramenta: `isError` faz o cliente mostrar a falha ao modelo como falha, não como resultado.
 * Só a mensagem de UserFacingError sai; o resto é erro nosso e vai para o log.
 */
export function toolError(e: unknown): { content: Array<{ type: "text"; text: string }>; isError: true } {
  const known = e instanceof UserFacingError;
  if (!known) audit("tool.internal_error", { error: e instanceof Error ? scrubText(`${e.name}: ${e.message}`).slice(0, 300) : typeof e });
  return {
    content: [
      {
        type: "text",
        text: known ? e.message : "Erro interno do servidor MCP. A operação pode não ter sido concluída: consulte antes de repetir.",
      },
    ],
    isError: true,
  };
}
