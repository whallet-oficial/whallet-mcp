#!/usr/bin/env bun
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { apiKey, READ_ONLY } from "./config.js";
import { createServer } from "./server.js";

async function main() {
  if (!apiKey) {
    console.error("WHALLET_API_KEY não definida: passe a chave no bloco env da configuração do cliente MCP ou com --key.");
  }
  const server = createServer({ readOnly: READ_ONLY });
  await server.connect(new StdioServerTransport());
  console.error("Whallet MCP Server rodando em stdio");
}

main().catch((error) => {
  console.error("Erro fatal:", error);
  process.exit(1);
});
