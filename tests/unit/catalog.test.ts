import { describe, expect, test } from "bun:test";
import { INSTRUCTIONS } from "../../src/server.js";
import { listCatalog } from "../../src/tools/catalog.js";
import { needsConfirmation, TOOL_KINDS } from "../../src/tools/index.js";

describe("tool catalog", () => {
  // Nome, descrição e schema são o que o modelo obedece: mudança aqui pede revisão de segurança.
  // Revisada, atualize com `bun test tests/unit/catalog.test.ts -u`.
  test("matches the reviewed snapshot", async () => {
    expect(await listCatalog()).toMatchSnapshot();
  });

  test("the server instructions match the reviewed snapshot", () => {
    expect(INSTRUCTIONS).toMatchSnapshot();
  });

  test("every input is closed and none takes an API key", async () => {
    for (const tool of await listCatalog()) {
      expect(tool.inputSchema.additionalProperties).toBe(false);
      expect(Object.keys(tool.inputSchema.properties ?? {})).not.toContain("apiKey");
    }
  });

  test("exactly the sensitive tools ask for confirmation", async () => {
    const asking = (await listCatalog()).filter((t) => "confirmationToken" in (t.inputSchema.properties ?? {})).map((t) => t.name);
    const expected = Object.entries(TOOL_KINDS).filter(([name, kind]) => needsConfirmation(name, kind)).map(([name]) => name);
    expect(asking.sort()).toEqual(expected.sort());
  });
});
