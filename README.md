# whallet-mcp

Servidor [MCP](https://modelcontextprotocol.io) da [Whallet](https://whallet.org). Dá a assistentes de IA (Claude, Cursor, ChatGPT e outros clientes MCP) acesso à API `/v1` da sua conta: clientes, produtos, cupons, checkouts, links de pagamento, Pix e boleto transparentes, assinaturas, saques, envio de Pix, extrato, webhooks e disputas.

Cada chamada usa a sua chave de API (`whk_...`). Com uma chave `whk_test_` (Modo Teste) nada mexe em dinheiro de verdade.

## Servidor remoto (recomendado)

URL: `https://mcp.whallet.org/mcp` (Streamable HTTP).

Clientes com OAuth (Claude, ChatGPT, Cursor) abrem uma página da Whallet onde você cola a chave de API; o cliente recebe um token que só funciona neste servidor. Clientes sem OAuth mandam a chave direto no header:

```json
{
  "mcpServers": {
    "whallet": {
      "url": "https://mcp.whallet.org/mcp",
      "headers": { "Authorization": "Bearer whk_..." }
    }
  }
}
```

## Local (stdio)

Requer [Bun](https://bun.sh).

```bash
git clone https://github.com/whallet-oficial/whallet-mcp.git
cd whallet-mcp && bun install
```

```json
{
  "mcpServers": {
    "whallet": {
      "command": "bun",
      "args": ["/caminho/para/whallet-mcp/src/index.ts"],
      "env": { "WHALLET_API_KEY": "whk_..." }
    }
  }
}
```

A chave também pode ir como argumento (`--key whk_...`) ou, por ferramenta, no parâmetro opcional `apiKey`.

## Ferramentas

Cada ferramenta declara `readOnlyHint` ou `destructiveHint`, para o cliente pedir confirmação antes de apagar, estornar ou tirar dinheiro da conta. Valores em dinheiro são sempre em centavos.

| Área | Ferramentas |
| --- | --- |
| Clientes | `createCustomer`, `listCustomers`, `getCustomer`, `deleteCustomer` |
| Cupons | `createCoupon`, `listCoupons`, `getCoupon`, `toggleCoupon`, `deleteCoupon` |
| Produtos | `createProduct`, `listProducts`, `getProduct`, `deleteProduct` |
| Checkouts | `createCheckout`, `listCheckouts`, `getCheckout`, `deleteCheckout`, `refundCheckout` |
| Links de pagamento | `createPaymentLink`, `listPaymentLinks`, `getPaymentLink`, `deletePaymentLink`, `refundPaymentLink` |
| Pix e boleto transparentes | `createTransparentPix`, `createTransparentBoleto`, `getTransparent`, `checkTransparentPix`, `simulateTransparentPixPayment`, `listTransparent`, `refundTransparent` |
| Saques | `createPayout`, `getPayout`, `listPayouts` |
| Envio de Pix | `sendPix`, `getPixTransaction`, `listPixTransactions` |
| Assinaturas | `createSubscription`, `listSubscriptions`, `getSubscription`, `cancelSubscription`, `changeSubscriptionPlan`, `recordSubscriptionUsage`, `listSubscriptionCheckouts`, `getSubscriptionCheckout`, `deleteSubscriptionCheckout`, `createCustomerPortal` |
| Conta | `getStore`, `listStores`, `listBankStatement` |
| Webhooks | `createWebhook`, `listWebhooks`, `getWebhook`, `deleteWebhook` |
| Disputas | `listDisputes`, `getDispute`, `listDisputeEvidence`, `submitDisputeEvidence` |

## Rodando o servidor HTTP

```bash
bun run start:http   # ou: docker build -t whallet-mcp . && docker run -p 3000:3000 whallet-mcp
```

| Variável | Para quê |
| --- | --- |
| `WHALLET_API_KEY` | Chave usada no stdio (e fallback global no HTTP) |
| `WHALLET_API_BASE` | Base da API, padrão `https://api.whallet.org/v1` |
| `MCP_PORT` / `PORT` | Porta HTTP, padrão `3000` |
| `MCP_PUBLIC_URL` | URL pública do servidor (issuer do OAuth), padrão `https://mcp.whallet.org` |
| `MCP_TOKEN_KEY` | 64 caracteres hex que selam client_id, codes e tokens do OAuth. Sem ela, cada processo sorteia uma chave e os tokens morrem no restart |
| `MCP_TRUST_PROXY` | `1` atrás de um proxy confiável: o IP do cliente vem do último salto do `X-Forwarded-For` |
| `MCP_MAX_SESSIONS` | Sessões simultâneas, padrão `200` |
| `MCP_SESSION_IDLE_TTL_MS` | Tempo até uma sessão ociosa expirar |
| `WHALLET_API_KEYS_URL` | Link para a página de chaves na tela de consentimento |

O OAuth não guarda estado: client_id, authorization code e access token são selados com AES-256-GCM sob `MCP_TOKEN_KEY`. Todas as réplicas precisam da mesma chave.

## Desenvolvimento

```bash
bun run dev:http     # HTTP com watch
bun run inspector    # MCP Inspector no stdio
bun run typecheck && bun run lint && bun run test
```

Derivado do [abacatepay-mcp](https://github.com/AbacatePay/abacatepay-mcp) (MIT).
