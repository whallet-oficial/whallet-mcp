import { clearSessionApiKey } from "../context.js";

/**
 * Sessões do Streamable HTTP, em memória. Cada uma segura um transport e um McpServer com todas
 * as tools registradas (~1 MB), e o cliente quase nunca manda DELETE: Claude.ai, ChatGPT e
 * automações abrem a sessão e somem. Sem expirar, o Map só cresce até a máquina de 512 MB parar
 * de atender — foi o que derrubou o mcp.whallet.org três dias depois do deploy de 13/10.
 *
 * Duas travas:
 * - sessão parada há mais de `idleTtlMs` é fechada na varredura;
 * - acima de `maxSessions`, abrir uma nova fecha a que está parada há mais tempo.
 *
 * Fechar uma sessão que o cliente ainda queria é seguro: o próximo request dele recebe 404 e
 * ele abre outra sozinho (ver unknownSession em http-server.ts).
 */

export interface ClosableSession {
  close(): Promise<void> | void;
}

interface Entry {
  parts: ClosableSession[];
  lastSeen: number;
  /** principalId de quem abriu */
  owner: string;
}

export interface SessionStoreOptions {
  idleTtlMs: number;
  maxSessions: number;
  /** Teto por dono: uma chave só não expulsa as sessões dos outros */
  maxPerOwner?: number;
  now?: () => number;
}

export function createSessionStore<T extends ClosableSession>(options: SessionStoreOptions) {
  const now = options.now ?? Date.now;
  const entries = new Map<string, Entry & { transport: T }>();
  let closedSinceLastCheck = 0;

  async function close(sessionId: string): Promise<void> {
    const entry = entries.get(sessionId);
    if (!entry) return;
    entries.delete(sessionId);
    clearSessionApiKey(sessionId);
    closedSinceLastCheck++;
    for (const part of entry.parts) {
      try {
        await part.close();
      } catch {
        // transport/servidor já fechado: nada a liberar
      }
    }
  }

  function countOf(owner: string): number {
    let count = 0;
    for (const entry of entries.values()) if (entry.owner === owner) count++;
    return count;
  }

  function oldest(owner?: string): string | undefined {
    let found: string | undefined;
    let at = Number.POSITIVE_INFINITY;
    for (const [id, entry] of entries) {
      if (entry.lastSeen < at && (owner === undefined || entry.owner === owner)) {
        at = entry.lastSeen;
        found = id;
      }
    }
    return found;
  }

  return {
    /** Abre espaço pra uma sessão nova: fecha a mais parada do dono, e depois a de todos, se o teto foi atingido */
    async makeRoom(owner: string): Promise<void> {
      while (countOf(owner) >= (options.maxPerOwner ?? options.maxSessions)) {
        const id = oldest(owner);
        if (!id) break;
        await close(id);
      }
      while (entries.size >= options.maxSessions) {
        const id = oldest();
        if (!id) return;
        await close(id);
      }
    },

    /** `parts`: o que fechar junto com a sessão (o transport e o McpServer dela) */
    add(sessionId: string, transport: T, parts: ClosableSession[], owner: string): void {
      entries.set(sessionId, { transport, parts, owner, lastSeen: now() });
    },

    /** Devolve o transport e marca a sessão como ativa agora. De outro dono, é como se não existisse. */
    get(sessionId: string, owner: string): T | undefined {
      const entry = entries.get(sessionId);
      if (!entry || entry.owner !== owner) return undefined;
      entry.lastSeen = now();
      return entry.transport;
    },

    /** Chamado no onclose do transport (DELETE do cliente ou conexão encerrada) */
    forget(sessionId: string): void {
      entries.delete(sessionId);
      clearSessionApiKey(sessionId);
    },

    close,

    /** Fecha as sessões paradas há mais de idleTtlMs; devolve quantas fechou */
    async sweep(): Promise<number> {
      const limit = now() - options.idleTtlMs;
      const idle = [...entries].filter(([, entry]) => entry.lastSeen < limit).map(([id]) => id);
      for (const id of idle) await close(id);
      return idle.length;
    },

    /** Quantas sessões foram fechadas (por expiração ou teto) desde a última chamada */
    takeClosedCount(): number {
      const count = closedSinceLastCheck;
      closedSinceLastCheck = 0;
      return count;
    },

    get size(): number {
      return entries.size;
    },

    async closeAll(): Promise<void> {
      for (const id of [...entries.keys()]) await close(id);
    },
  };
}
