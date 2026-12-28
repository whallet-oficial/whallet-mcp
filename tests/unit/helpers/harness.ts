import { setSessionApiKey } from "../../../src/context.js";

const SESSION = "sess_harness";

export type ToolHandler = (
  params: Record<string, unknown>,
  extra: { sessionId?: string; signal?: AbortSignal; authInfo?: unknown }
) => Promise<{ content: Array<{ type: "text"; text: string }> }>;

export type CollectedTool = {
  description: string;
  schema: Record<string, unknown>;
  handler: ToolHandler;
};

/** Runs a registerXxxTools function against a fake McpServer and returns a name→tool Map. */
export function collectTools(
  register: (server: { tool: (...args: any[]) => void }) => void
): Map<string, CollectedTool> {
  setSessionApiKey(SESSION, "whk_test_secret_123");
  const tools = new Map<string, CollectedTool>();
  const fakeServer = {
    tool(name: string, description: string, schema: Record<string, unknown>, handler: ToolHandler) {
      tools.set(name, { description, schema, handler: (params, extra) => handler(params, { sessionId: SESSION, ...extra }) });
    },
  };
  register(fakeServer);
  return tools;
}
