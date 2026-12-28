import { afterEach, describe, expect, test } from "bun:test";
import { startAxiom, toLogRecord } from "../../src/axiom.js";
import { audit } from "../../src/telemetry.js";
import { restoreFetch, stubFetch } from "./helpers/fetch-stub.js";

afterEach(() => restoreFetch());

describe("Axiom", () => {
  test("a denied event is a WARN, with args as one JSON column", () => {
    const record = toLogRecord({ ts: new Date(1000), event: "tool.call", fields: { outcome: "error", ms: 12, args: { id: "x" }, error: undefined } });
    expect(record).toMatchObject({ timeUnixNano: "1000000000", severityText: "WARN", body: { stringValue: "tool.call" } });
    expect(record.attributes).toEqual([
      { key: "mcp.event", value: { stringValue: "tool.call" } },
      { key: "mcp.outcome", value: { stringValue: "error" } },
      { key: "mcp.ms", value: { intValue: "12" } },
      { key: "mcp.args", value: { stringValue: '{"id":"x"}' } },
    ]);
  });

  test("batches go to the logs dataset; a 503 keeps the events for the next flush", async () => {
    const flush = startAxiom("token", "logs");
    let calls = stubFetch({}, 503);
    audit("one");
    audit("two");
    await flush();
    expect(calls).toHaveLength(1);

    restoreFetch();
    calls = stubFetch({});
    await flush();
    await flush();
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://api.axiom.co/v1/logs");
    expect(calls[0].init.headers).toMatchObject({ "X-Axiom-Dataset": "logs", Authorization: "Bearer token" });
    expect(JSON.parse(String(calls[0].init.body)).resourceLogs[0].scopeLogs[0].logRecords).toHaveLength(2);
  });
});
