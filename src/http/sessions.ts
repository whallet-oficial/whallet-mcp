import { clearSessionApiKey, setSessionVerified } from "../context.js";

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
 * Com a API fora do ar não dá para conferir uma chave crua, e recusá-la derrubaria todo mundo
 * durante o cold start. Essas sessões abrem como não verificadas: são poucas e nunca tiram o lugar
 * de uma verificada, senão chaves inventadas expulsariam os clientes reais.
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
  /** A API já aceitou a chave desta sessão */
  verified: boolean;
}

export interface SessionStoreOptions {
  idleTtlMs: number;
  maxSessions: number;
  /** Teto por dono: uma chave só não expulsa as sessões dos outros */
  maxPerOwner?: number;
  maxUnverified?: number;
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

  type Filter = (entry: Entry) => boolean;
  const unverified: Filter = (entry) => !entry.verified;

  function count(matches: Filter): number {
    return [...entries.values()].filter(matches).length;
  }

  function oldest(matches: Filter = () => true): string | undefined {
    let found: string | undefined;
    let at = Number.POSITIVE_INFINITY;
    for (const [id, entry] of entries) {
      if (entry.lastSeen < at && matches(entry)) {
        at = entry.lastSeen;
        found = id;
      }
    }
    return found;
  }

  return {
    /**
     * Abre espaço pra uma sessão nova, fechando a mais parada: do dono, das não verificadas e, só se
     * a nova for verificada, de todas. false: não há lugar.
     */
    async makeRoom(owner: string, verified = true): Promise<boolean> {
      const sameOwner: Filter = (entry) => entry.owner === owner;
      while (count(sameOwner) >= (options.maxPerOwner ?? options.maxSessions)) await close(oldest(sameOwner)!);
      if (!verified) {
        while (count(unverified) >= (options.maxUnverified ?? options.maxSessions)) await close(oldest(unverified)!);
      }
      while (entries.size >= options.maxSessions) {
        const id = oldest(unverified) ?? (verified ? oldest() : undefined);
        if (!id) return false;
        await close(id);
      }
      return true;
    },

    /** `parts`: o que fechar junto com a sessão (o transport e o McpServer dela) */
    add(sessionId: string, transport: T, parts: ClosableSession[], owner: string, verified = true): void {
      setSessionVerified(sessionId, verified);
      entries.set(sessionId, { transport, parts, owner, verified, lastSeen: now() });
    },

    /** Devolve o transport e marca a sessão como ativa agora. De outro dono, é como se não existisse. */
    get(sessionId: string, owner: string): T | undefined {
      const entry = entries.get(sessionId);
      if (!entry || entry.owner !== owner) return undefined;
      entry.lastSeen = now();
      return entry.transport;
    },

    isVerified(sessionId: string): boolean {
      return entries.get(sessionId)?.verified ?? false;
    },

    markVerified(sessionId: string): void {
      const entry = entries.get(sessionId);
      if (!entry) return;
      entry.verified = true;
      setSessionVerified(sessionId, true);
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
