import { auditMemories } from "../src/audit.js";
import type { Principal } from "../src/model.js";
import { createRelembra } from "../src/relembra.js";
import { createMemoryStore } from "../src/testing/memory-store.js";

export interface ChangedDecisionPair {
  readonly id: string;
  readonly lang: "en" | "pt-BR";
  readonly oldText: string;
  readonly newText: string;
  readonly query: string;
}

/** Deterministic 24-pair bilingual (12 en + 12 pt-BR) changed-decision benchmark. */
export const CHANGED_DECISION_PAIRS: readonly ChangedDecisionPair[] = [
  {
    id: "en-01",
    lang: "en",
    oldText: "Billing stores totals as integer cents in Postgres.",
    newText: "Billing stores totals using decimal.js strings in Postgres.",
    query: "how does billing store totals",
  },
  {
    id: "en-02",
    lang: "en",
    oldText: "API rate limit is 60 requests per minute per key.",
    newText: "API rate limit is 120 requests per minute per key.",
    query: "API rate limit per key",
  },
  {
    id: "en-03",
    lang: "en",
    oldText: "Unit tests run with Jest in CI.",
    newText: "Unit tests run with Bun test in CI.",
    query: "which runner executes unit tests in CI",
  },
  {
    id: "en-04",
    lang: "en",
    oldText: "Session cookies expire after 24 hours.",
    newText: "Session cookies expire after 7 days.",
    query: "session cookie expiration",
  },
  {
    id: "en-05",
    lang: "en",
    oldText: "Primary cache backend uses Memcached cluster.",
    newText: "Primary cache backend uses Redis sentinel cluster.",
    query: "primary cache backend",
  },
  {
    id: "en-06",
    lang: "en",
    oldText: "Background jobs retry up to 3 times.",
    newText: "Background jobs retry up to 5 times.",
    query: "background jobs retry count",
  },
  {
    id: "en-07",
    lang: "en",
    oldText: "Queue payloads serialize as JSON envelopes.",
    newText: "Queue payloads serialize as Protobuf envelopes.",
    query: "queue payload serialization format",
  },
  {
    id: "en-08",
    lang: "en",
    oldText: "HTTP service listens on port 3000 locally.",
    newText: "HTTP service listens on port 8080 locally.",
    query: "local HTTP service port",
  },
  {
    id: "en-09",
    lang: "en",
    oldText: "Auth tokens sign with RS256 certificates.",
    newText: "Auth tokens sign with Ed25519 keys.",
    query: "auth token signing algorithm",
  },
  {
    id: "en-10",
    lang: "en",
    oldText: "Image uploads compress as JPEG quality 80.",
    newText: "Image uploads compress as WebP quality 82.",
    query: "image upload compression format",
  },
  {
    id: "en-11",
    lang: "en",
    oldText: "Default log verbosity in staging is info.",
    newText: "Default log verbosity in staging is debug.",
    query: "default log verbosity in staging",
  },
  {
    id: "en-12",
    lang: "en",
    oldText: "Search pagination returns 25 items per page.",
    newText: "Search pagination returns 50 items per page.",
    query: "search pagination page size",
  },
  {
    id: "pt-01",
    lang: "pt-BR",
    oldText: "Cobranca salva valores em centavos inteiros no Postgres.",
    newText: "Cobranca salva valores usando decimal.js no Postgres.",
    query: "como cobranca salva valores",
  },
  {
    id: "pt-02",
    lang: "pt-BR",
    oldText: "Limite da API permite 60 requisicoes por minuto.",
    newText: "Limite da API permite 120 requisicoes por minuto.",
    query: "limite da API por minuto",
  },
  {
    id: "pt-03",
    lang: "pt-BR",
    oldText: "Testes unitarios rodam com Jest na integracao continua.",
    newText: "Testes unitarios rodam com Bun test na integracao continua.",
    query: "executor de testes unitarios",
  },
  {
    id: "pt-04",
    lang: "pt-BR",
    oldText: "Cookies de sessao expiram apos 24 horas.",
    newText: "Cookies de sessao expiram apos 7 dias.",
    query: "expiracao de cookies de sessao",
  },
  {
    id: "pt-05",
    lang: "pt-BR",
    oldText: "Cache principal utiliza cluster Memcached.",
    newText: "Cache principal utiliza cluster Redis sentinel.",
    query: "backend de cache principal",
  },
  {
    id: "pt-06",
    lang: "pt-BR",
    oldText: "Tarefas em fila tentam novamente ate 3 vezes.",
    newText: "Tarefas em fila tentam novamente ate 5 vezes.",
    query: "tentativas de tarefas em fila",
  },
  {
    id: "pt-07",
    lang: "pt-BR",
    oldText: "Mensagens da fila serializam em formato JSON.",
    newText: "Mensagens da fila serializam em formato Protobuf.",
    query: "formato de serializacao da fila",
  },
  {
    id: "pt-08",
    lang: "pt-BR",
    oldText: "Servico HTTP escuta na porta 3000 local.",
    newText: "Servico HTTP escuta na porta 8080 local.",
    query: "porta local do servico HTTP",
  },
  {
    id: "pt-09",
    lang: "pt-BR",
    oldText: "Tokens de autenticacao assinam com RS256.",
    newText: "Tokens de autenticacao assinam com Ed25519.",
    query: "algoritmo de assinatura de tokens",
  },
  {
    id: "pt-10",
    lang: "pt-BR",
    oldText: "Imagens enviadas comprimem em JPEG qualidade 80.",
    newText: "Imagens enviadas comprimem em WebP qualidade 82.",
    query: "formato de compressao de imagens",
  },
  {
    id: "pt-11",
    lang: "pt-BR",
    oldText: "Nivel padrao de logs em homologacao e info.",
    newText: "Nivel padrao de logs em homologacao e debug.",
    query: "nivel padrao de logs em homologacao",
  },
  {
    id: "pt-12",
    lang: "pt-BR",
    oldText: "Paginacao da busca retorna 25 itens por pagina.",
    newText: "Paginacao da busca retorna 50 itens por pagina.",
    query: "tamanho de pagina na paginacao da busca",
  },
];

export interface ChangedDecisionMetrics {
  readonly pairs: number;
  readonly explicitSupersede: {
    readonly newFirst: number;
    readonly oldServed: number;
  };
  readonly unsignaledSaveAgain: {
    readonly newFirst: number;
    readonly oldAlsoReturned: number;
    readonly auditOverlapDetected: number;
  };
}

/** Measures explicit `supersede` vs unsignaled save-again across all 24 bilingual pairs. */
export async function runChangedDecisionEval(): Promise<ChangedDecisionMetrics> {
  const scope = "eval/changed";
  const principal: Principal = {
    id: "eval-owner",
    readable: [scope],
    writable: [scope],
    promotable: [],
    owned: [scope],
    trustCeiling: "owner",
  };
  const provenance = {
    agent: "eval",
    harness: "bench",
    model: "none",
    host: "local",
    trust: "agent" as const,
  };

  let expNewFirst = 0;
  let expOldServed = 0;
  let unsNewFirst = 0;
  let unsOldReturned = 0;
  let unsOverlapDetected = 0;

  for (const pair of CHANGED_DECISION_PAIRS) {
    // (a) Explicit supersede
    {
      let tick = 1_700_000_000_000;
      const store = createMemoryStore();
      const mem = createRelembra({ store, policy: () => principal, clock: { now: () => ++tick } });
      const oldMem = await mem.note(null, { scope, text: pair.oldText, provenance });
      const newMem = await mem.supersede(null, {
        memoryId: oldMem.id,
        text: pair.newText,
        provenance,
      });
      const hits = await mem.find(null, { query: pair.query, scope, limit: 5 });
      if (hits[0]?.memory.id === newMem.id) expNewFirst += 1;
      if (hits.some((h) => h.memory.id === oldMem.id)) expOldServed += 1;
    }

    // (b) Unsignaled save-again
    {
      let tick = 1_700_000_000_000;
      const store = createMemoryStore();
      const mem = createRelembra({ store, policy: () => principal, clock: { now: () => ++tick } });
      const oldMem = await mem.note(null, { scope, text: pair.oldText, provenance });
      const newMem = await mem.note(null, { scope, text: pair.newText, provenance });
      const hits = await mem.find(null, { query: pair.query, scope, limit: 5 });
      if (hits[0]?.memory.id === newMem.id) unsNewFirst += 1;
      if (hits.some((h) => h.memory.id === oldMem.id)) unsOldReturned += 1;
      const live = await store.liveMemories({ scopes: [scope] });
      const report = auditMemories(live, [scope], { work: 0, carriers: 0 });
      if (
        report.overlapLeads.some(
          (l) =>
            (l.memoryIds[0] === oldMem.id && l.memoryIds[1] === newMem.id) ||
            (l.memoryIds[0] === newMem.id && l.memoryIds[1] === oldMem.id),
        )
      ) {
        unsOverlapDetected += 1;
      }
    }
  }

  return {
    pairs: CHANGED_DECISION_PAIRS.length,
    explicitSupersede: { newFirst: expNewFirst, oldServed: expOldServed },
    unsignaledSaveAgain: {
      newFirst: unsNewFirst,
      oldAlsoReturned: unsOldReturned,
      auditOverlapDetected: unsOverlapDetected,
    },
  };
}
