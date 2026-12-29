# whallet-mcp

Servidor [MCP](https://modelcontextprotocol.io) da [Whallet](https://whallet.org). Dá a assistentes de IA (Claude, Cursor, ChatGPT e outros clientes MCP) acesso à API `/v1` da sua conta: clientes, produtos, cupons, checkouts, links de pagamento, Pix e boleto transparentes, assinaturas, saques, envio de Pix, extrato, webhooks e disputas.

Cada chamada usa a sua chave de API (`whk_...`). Com uma chave `whk_test_` (Modo Teste) nada mexe em dinheiro de verdade.

## Servidor remoto (recomendado)

URL: `https://mcp.whallet.org` (Streamable HTTP). `https://mcp.whallet.org/mcp` também funciona.

Clientes com OAuth (Claude, ChatGPT, Cursor) abrem uma página da Whallet onde você cola a chave de API; o cliente recebe um token que só funciona neste servidor. Clientes sem OAuth mandam a chave direto no header:

```json
{
  "mcpServers": {
    "whallet": {
      "url": "https://mcp.whallet.org",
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

A chave também pode ir como argumento (`--key whk_...`). `WHALLET_MCP_READ_ONLY=1` registra só as ferramentas de consulta.

## Ferramentas

Apagar, estornar, cancelar, mover dinheiro e criar webhook só rodam depois de confirmados (ver Segurança). Valores em dinheiro são sempre em centavos.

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
bun run start:http   # ou: docker build -t whallet-mcp . && docker run -p 3002:3002 whallet-mcp
```

| Variável | Para quê |
| --- | --- |
| `WHALLET_API_KEY` | Chave usada no stdio. O HTTP a ignora: cada requisição traz a sua credencial |
| `WHALLET_API_BASE` | Base da API, padrão `https://api.whallet.org/v1` |
| `MCP_PORT` / `PORT` | Porta HTTP, padrão `3002` |
| `MCP_HOST` | Interface em que o servidor escuta, padrão `127.0.0.1`. A imagem Docker usa `0.0.0.0` |
| `MCP_ALLOWED_ORIGINS` | Origens de navegador aceitas no `/mcp` além da pública, separadas por vírgula |
| `AXIOM_TOKEN` e `AXIOM_LOGS_DATASET` | Com as duas, a auditoria vai também para o Axiom |
| `MCP_PUBLIC_URL` | URL pública do servidor (issuer do OAuth), padrão `https://mcp.whallet.org` |
| `MCP_TOKEN_KEY` | 64 caracteres hex que selam client_id, codes e tokens do OAuth. Sem ela, cada processo sorteia uma chave e os tokens morrem no restart |
| `MCP_TRUST_PROXY` | `1` atrás de um proxy confiável: o IP do cliente vem do último salto do `X-Forwarded-For` |
| `MCP_MAX_SESSIONS` | Sessões simultâneas, padrão `200` |
| `MCP_MAX_SESSIONS_PER_KEY` | Sessões simultâneas por chave, padrão `20` |
| `MCP_SESSION_IDLE_TTL_MS` | Tempo até uma sessão ociosa expirar |
| `WHALLET_API_KEYS_URL` | Link para a página de chaves na tela de consentimento |

O OAuth não guarda estado: client_id, authorization code e tokens são selados com AES-256-GCM sob `MCP_TOKEN_KEY`. Todas as réplicas precisam da mesma chave.

## Segurança

- **Tokens**: OAuth 2.1 com PKCE S256. O access token dura 1 hora e só vale para este servidor (`resource`). O refresh token dura 30 dias, é trocado a cada uso, e reapresentar um já usado (passados 30 segundos) derruba a conexão. Tokens de outros serviços são recusados, nunca repassados.
- **Escopo**: na tela de conexão, o lojista escolhe entre só consultar (`mcp:read`) e acesso completo (`mcp`). Quem usa a chave no header pode mandar `X-MCP-Read-Only: 1`.
- **Confirmação**: se o cliente suporta elicitation, a pergunta vai direto à pessoa. Se não, a primeira chamada só devolve um código de uso único, preso aos argumentos. Nesse caso quem mostra a pergunta é o assistente: o servidor não tem como provar que uma pessoa respondeu.
- **Sessão**: presa à credencial que a abriu.
- **Dados**: CPF, telefone e segredos saem mascarados. Nome e e-mail de clientes não: é por eles que se encontra um cliente.
- **Auditoria**: um JSON por evento no stderr (e no Axiom), com versão, commit e hash do catálogo. Os argumentos entram sem dados pessoais; das respostas ficam só o resultado e o tamanho.
- **Catálogo**: `tests/unit/__snapshots__` guarda nomes, descrições e schemas. Mudou, o CI falha até alguém revisar e atualizar o snapshot.

"Usado" e "revogado" ficam na memória do processo. Quando ele para (deploy, ou a escala a zero depois de um tempo sem uso), um token revogado volta a valer até vencer: 1 hora o access token, 30 dias o refresh token. Para cortar o acesso de vez, revogue a chave de API.

## Desenvolvimento

```bash
bun run dev:http     # HTTP com watch
bun run inspector    # MCP Inspector no stdio
bun run typecheck && bun run lint && bun run test
```
