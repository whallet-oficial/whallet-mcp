import { afterEach, expect, setSystemTime, test } from "bun:test";
import { audit, onAudit, type AuditEvent } from "../../src/telemetry.js";

afterEach(() => setSystemTime());

test("anonymous refusals are capped per minute, and the next window says how many were dropped", () => {
  // Longe da janela dos outros arquivos de teste, que usam o mesmo processo.
  setSystemTime(new Date("2030-01-01T00:00:00Z"));
  const events: AuditEvent[] = [];
  const stop = onAudit((event) => events.push(event));
  for (let i = 0; i < 150; i++) audit("auth.denied");
  audit("oauth.token", { outcome: "ok" });
  expect(events).toHaveLength(121);
  setSystemTime(new Date("2030-01-01T00:01:01Z"));
  audit("auth.denied");
  stop();
  expect(events.find((e) => e.event === "audit.suppressed")?.fields).toEqual({ of: "auth.denied", dropped: 30 });
});
