import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { isSessionUnverified, principalId } from "../context.js";
import { UserFacingError } from "../errors.js";
import { scrubText, stripInvisible } from "../redact.js";
import { audit, safeArgs, sessionRef } from "../telemetry.js";
import { resolveApiKey } from "../utils/api-key.js";
import { registerBankStatementTools } from "./bank-statement.js";
import { registerCheckoutTools } from "./checkouts.js";
import { registerCouponTools } from "./coupons.js";
import { registerCustomerPortalTools } from "./customer-portal.js";
import { registerCustomerTools } from "./customers.js";
import { registerDisputeTools } from "./disputes.js";
import { registerPaymentLinkTools } from "./payment-links.js";
import { registerPayoutTools } from "./payouts.js";
import { registerPixSendTools } from "./pix-send.js";
import { registerProductTools } from "./products.js";
import { registerStoreTools } from "./store.js";
import { registerSubscriptionTools } from "./subscriptions.js";
import { registerTransparentTools } from "./transparents.js";
import { confirmationParam, requireConfirmation } from "./confirmation.js";
import { toolError, type ToolRegistrar } from "./shared.js";
import { registerWebhookTools } from "./webhooks.js";

/** read: só consulta. write: cria ou altera. destructive: apaga, cancela, estorna ou tira dinheiro da conta. */
type ToolKind = "read" | "write" | "destructive";

export const TOOL_KINDS = {
  createCustomer: "write",
  listCustomers: "read",
  getCustomer: "read",
  deleteCustomer: "destructive",
  createCoupon: "write",
  listCoupons: "read",
  getCoupon: "read",
  deleteCoupon: "destructive",
  toggleCoupon: "write",
  createProduct: "write",
  listProducts: "read",
  getProduct: "read",
  deleteProduct: "destructive",
  createCheckout: "write",
  listCheckouts: "read",
  getCheckout: "read",
  deleteCheckout: "destructive",
  refundCheckout: "destructive",
  createPaymentLink: "write",
  listPaymentLinks: "read",
  getPaymentLink: "read",
  deletePaymentLink: "destructive",
  refundPaymentLink: "destructive",
  createTransparentPix: "write",
  createTransparentBoleto: "write",
  getTransparent: "read",
  checkTransparentPix: "read",
  simulateTransparentPixPayment: "write",
  listTransparent: "read",
  refundTransparent: "destructive",
  createPayout: "destructive",
  getPayout: "read",
  listPayouts: "read",
  sendPix: "destructive",
  getPixTransaction: "read",
  listPixTransactions: "read",
  createSubscription: "write",
  listSubscriptions: "read",
  getSubscription: "read",
  getSubscriptionCheckout: "read",
  listSubscriptionCheckouts: "read",
  deleteSubscriptionCheckout: "destructive",
  cancelSubscription: "destructive",
  changeSubscriptionPlan: "write",
  recordSubscriptionUsage: "write",
  createCustomerPortal: "write",
  listBankStatement: "read",
  getStore: "read",
  listStores: "read",
  createWebhook: "write",
  listWebhooks: "read",
  getWebhook: "read",
  deleteWebhook: "destructive",
  listDisputes: "read",
  getDispute: "read",
  listDisputeEvidence: "read",
  submitDisputeEvidence: "write",
} as const satisfies Record<string, ToolKind>;

function annotationsFor(kind: ToolKind): ToolAnnotations {
  switch (kind) {
    case "read":
      return { readOnlyHint: true, openWorldHint: true };
    case "write":
      return { readOnlyHint: false, destructiveHint: false, openWorldHint: true };
    case "destructive":
      return { readOnlyHint: false, destructiveHint: true, openWorldHint: true };
    default: {
      const unhandled: never = kind;
      throw new Error(`ToolKind desconhecido: ${String(unhandled)}`);
    }
  }
}

/** Além das destrutivas: um webhook manda os eventos da loja para o endereço que o modelo escolher. */
const ALSO_CONFIRMED = new Set(["createWebhook"]);

export function needsConfirmation(name: string, kind: ToolKind): boolean {
  return kind === "destructive" || ALSO_CONFIRMED.has(name);
}

const MAX_ARGS_LENGTH = 64 * 1024;

/** O arquivo em base64 tem o próprio limite; o resto dos argumentos é texto curto. */
function argsTooLong(args: Record<string, unknown>): boolean {
  return JSON.stringify({ ...args, contentBase64: undefined }).length > MAX_ARGS_LENGTH;
}

type ToolResult = { content: Array<{ type: "text"; text: string }>; isError?: boolean };

/**
 * Registra as ferramentas (só as de consulta com readOnly), cada uma com as annotations do seu
 * TOOL_KINDS. As annotations são só dica para o cliente; o que o servidor garante está aqui: argumento
 * desconhecido é recusado, operação sensível passa por confirmação e toda chamada vai para o log.
 */
export function registerAllTools(server: McpServer, { readOnly = false }: { readOnly?: boolean } = {}) {
  const kinds = new Map<string, ToolKind>(Object.entries(TOOL_KINDS));
  const registrar: ToolRegistrar = {
    tool(name, description, schema, handler) {
      const kind = kinds.get(name);
      if (!kind) throw new Error(`Ferramenta ${name} sem classificação em TOOL_KINDS`);
      if (readOnly && kind !== "read") return;

      const confirmed = needsConfirmation(name, kind);
      const inputSchema = z.strictObject({ ...(schema as z.ZodRawShape), ...(confirmed ? confirmationParam : {}) });

      server.registerTool(name, { description, inputSchema, annotations: annotationsFor(kind) }, async (params, extra) => {
        const { confirmationToken, ...args } = params as Record<string, unknown>;
        const started = performance.now();
        const run = async (): Promise<ToolResult> => {
          if (argsTooLong(args)) throw new UserFacingError("Argumentos grandes demais.");
          if (confirmed) await requireConfirmation({ server, name, args, confirmationToken, extra });
          return (await handler(args, extra)) as ToolResult;
        };
        const result = await run().catch(toolError);
        const content = result.content.map((part) => ({ ...part, text: stripInvisible(part.text) }));

        const apiKey = resolveApiKey(extra.sessionId);
        audit("tool.call", {
          tool: name,
          kind,
          principal: apiKey ? principalId({ apiKey, readOnly }) : null,
          session: sessionRef(extra.sessionId),
          args: safeArgs(args),
          outcome: result.isError ? "error" : "ok",
          // Só a primeira linha: o pedido de confirmação mostra os argumentos nas seguintes.
          error: result.isError ? scrubText(content[0]?.text.split("\n")[0] ?? "").slice(0, 200) : undefined,
          responseChars: content.reduce((sum, part) => sum + part.text.length, 0),
          ms: Math.round(performance.now() - started),
        }, isSessionUnverified(extra.sessionId));
        return { ...result, content };
      });
    },
  };

  registerCustomerTools(registrar);
  registerCouponTools(registrar);
  registerProductTools(registrar);
  registerCheckoutTools(registrar);
  registerPaymentLinkTools(registrar);
  registerTransparentTools(registrar);
  registerPayoutTools(registrar);
  registerPixSendTools(registrar);
  registerSubscriptionTools(registrar);
  registerCustomerPortalTools(registrar);
  registerBankStatementTools(registrar);
  registerStoreTools(registrar);
  registerWebhookTools(registrar);
  registerDisputeTools(registrar);
}
