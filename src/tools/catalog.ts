import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { createHash } from "node:crypto";
import { createServer, INSTRUCTIONS } from "../server.js";

/** As ferramentas exatamente como um cliente as recebe em tools/list. */
export async function listCatalog(options: { readOnly?: boolean } = {}): Promise<Tool[]> {
  const server = createServer(options);
  const client = new Client({ name: "catalog", version: "1.0.0" });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  const { tools } = await client.listTools();
  await client.close();
  return tools;
}

/** Vai no log de start: mostra qual catálogo cada build publicou. */
export async function catalogHash(): Promise<string> {
  return createHash("sha256").update(JSON.stringify([INSTRUCTIONS, await listCatalog()])).digest("hex").slice(0, 16);
}
