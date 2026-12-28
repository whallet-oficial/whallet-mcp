import { hostname } from "node:os";
import { setInterval } from "node:timers";
import { SERVER_NAME, SERVER_VERSION } from "./config.js";
import { BUILD, onAudit, type AuditEvent } from "./telemetry.js";

// O mesmo dataset e formato (OTLP) dos logs do Core. Sem o SDK do OpenTelemetry: aqui só há logs, e
// este servidor lida com chaves de API, então cada dependência a menos conta.
const AXIOM_LOGS_URL = "https://api.axiom.co/v1/logs";
const FLUSH_INTERVAL_MS = 5000;
const FLUSH_TIMEOUT_MS = 10_000;
const MAX_BATCH = 512;
/** Com o Axiom fora do ar, os mais antigos caem; a linha no stderr continua existindo. */
const MAX_QUEUE = 2048;

const FAILURE_EVENTS = new Set(["auth.denied", "tool.internal_error", "http.internal_error"]);

type OtlpValue = { stringValue: string } | { intValue: string } | { doubleValue: number } | { boolValue: boolean };

function otlpValue(value: unknown): OtlpValue {
  if (typeof value === "boolean") return { boolValue: value };
  if (typeof value === "number") return Number.isInteger(value) ? { intValue: String(value) } : { doubleValue: value };
  return { stringValue: typeof value === "string" ? value : JSON.stringify(value) };
}

function attributes(fields: Record<string, unknown>) {
  return Object.entries(fields)
    .filter(([, value]) => value !== undefined && value !== null)
    .map(([key, value]) => ({ key, value: otlpValue(value) }));
}

export function toLogRecord({ ts, event, fields }: AuditEvent) {
  const failed = FAILURE_EVENTS.has(event) || fields.outcome === "denied" || fields.outcome === "error";
  return {
    timeUnixNano: `${ts.getTime()}000000`,
    severityNumber: failed ? 13 : 9,
    severityText: failed ? "WARN" : "INFO",
    body: { stringValue: event },
    // Um prefixo só: args vai como um JSON, para um argumento novo não virar coluna no dataset.
    attributes: attributes({
      "mcp.event": event,
      ...Object.fromEntries(Object.entries(fields).map(([name, value]) => [`mcp.${name}`, value])),
    }),
  };
}

const RESOURCE = attributes({
  "service.name": SERVER_NAME,
  "service.version": SERVER_VERSION,
  "service.instance.id": `${hostname()}-${process.pid}`,
  "service.commit_sha": BUILD,
  "deployment.environment.name": process.env.NODE_ENV === "production" ? "production" : "development",
});

/** Manda a auditoria para o Axiom em lotes. Devolve o flush, para o desligamento. */
export function startAxiom(token: string, dataset: string): () => Promise<void> {
  let queue: AuditEvent[] = [];
  let failing = false;

  async function send(batch: AuditEvent[]): Promise<"sent" | "retry" | "refused"> {
    try {
      const response = await fetch(AXIOM_LOGS_URL, {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(FLUSH_TIMEOUT_MS),
        headers: { Authorization: `Bearer ${token}`, "X-Axiom-Dataset": dataset, "Content-Type": "application/json" },
        body: JSON.stringify({
          resourceLogs: [{
            resource: { attributes: RESOURCE },
            scopeLogs: [{ scope: { name: SERVER_NAME }, logRecords: batch.map(toLogRecord) }],
          }],
        }),
      });
      if (response.ok) return "sent";
      return response.status === 429 || response.status >= 500 ? "retry" : "refused";
    } catch {
      return "retry";
    }
  }

  async function flush(): Promise<void> {
    while (queue.length > 0) {
      const batch = queue.slice(0, MAX_BATCH);
      queue = queue.slice(MAX_BATCH);
      const result = await send(batch);
      if (result !== "sent" && !failing) console.error(`Axiom: envio de logs falhou (${result}).`);
      failing = result !== "sent";
      if (result === "retry") {
        queue = [...batch, ...queue].slice(-MAX_QUEUE);
        return;
      }
    }
  }

  let running: Promise<void> | undefined;
  const flushOnce = () => (running ??= flush().finally(() => (running = undefined)));

  onAudit((event) => {
    queue.push(event);
    if (queue.length > MAX_QUEUE) queue.shift();
    if (queue.length >= MAX_BATCH && !failing) void flushOnce();
  });
  setInterval(() => void flushOnce(), FLUSH_INTERVAL_MS).unref();

  return async () => {
    await running;
    await flushOnce();
  };
}
