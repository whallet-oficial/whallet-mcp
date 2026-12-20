import type { McpServer, ToolCallback } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ZodRawShapeCompat } from "@modelcontextprotocol/sdk/server/zod-compat.js";
import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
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
import type { ToolRegistrar } from "./shared.js";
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

/** Registra todas as ferramentas, cada uma com as annotations do seu TOOL_KINDS. */
export function registerAllTools(server: McpServer) {
  const kinds = new Map<string, ToolKind>(Object.entries(TOOL_KINDS));
  const registrar: ToolRegistrar = {
    tool(name, description, schema, handler) {
      const kind = kinds.get(name);
      if (!kind) throw new Error(`Ferramenta ${name} sem classificação em TOOL_KINDS`);
      return server.tool(name, description, schema, annotationsFor(kind), handler as ToolCallback<ZodRawShapeCompat>);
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
