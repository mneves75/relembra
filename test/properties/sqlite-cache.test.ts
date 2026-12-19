import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createRelembra, type Memory, type Principal } from "relembra";
import { rank } from "../../src/ranking.js";
import { openSqliteStore } from "../../src/sqlite/index.js";
import { MIGRATIONS } from "../../src/sqlite/migrations.js";
import { createMemoryStore } from "../../src/testing/memory-store.js";
import { upgradeWhileOpen } from "../sqlite-race-support.js";
import { tempDir } from "../sqlite-support.js";
import { OTHER_SCOPE, provenance, SCOPE } from "../support.js";
import { forAll, type Gen } from "./support.js";

// Bug class: SQLite scope/tail caches and fixed-arity batch fetchers must remain equivalent to
// full uncached evaluation across local writes, cross-handle writes, and corrupt metadata rows.
// docs/specs/bug-properties.md.

const owner: Principal = {
  id: "owner",
  readable: [SCOPE, OTHER_SCOPE],
  writable: [SCOPE, OTHER_SCOPE],
  promotable: [SCOPE, OTHER_SCOPE],
  pinnable: [SCOPE, OTHER_SCOPE],
  owned: [SCOPE, OTHER_SCOPE],
};

const TOPICS = ["alpha", "beta", "gamma", "delta"];

function textFor(rng: Gen, forcedTopic?: string): string {
  const words = Array.from({ length: rng.between(3, 12) }, () => rng.word());
  words.splice(rng.int(words.length), 0, forcedTopic ?? rng.pick(TOPICS));
  return words.join(" ");
}

function normalizeText(text: string, pairs: ReadonlyMap<string, string>): string {
  let out = text;
  for (const [sqlId, memId] of pairs) out = out.replaceAll(sqlId, memId);
  return out;
}

describe("SQLite scope cache and batch-fetcher equivalence", () => {
  test("find, brief, and wake on warm cached handles match uncached memory store across writes and cross-handle mutations", async () => {
    await forAll("sqlite-scope-cache-parity", 10, async (rng) => {
      const dir = mkdtempSync(join(tmpdir(), "rlm-prop-cache-"));
      try {
        const dbPath = join(dir, "store", "store.db");
        let frozenNow = 1_700_000_000_000;
        const stepClock = { now: () => frozenNow };

        const primaryStore = await openSqliteStore({ path: dbPath });
        const peerStore = await openSqliteStore({ path: dbPath });
        const memStore = createMemoryStore();

        try {
          const primary = createRelembra({
            store: primaryStore,
            policy: () => owner,
            clock: stepClock,
          });
          const peer = createRelembra({ store: peerStore, policy: () => owner, clock: stepClock });
          const oracle = createRelembra({ store: memStore, policy: () => owner, clock: stepClock });

          // Map SQLite memory id -> oracle MemoryStore id so rendered strings compare exact bytes.
          const sqlToMemId = new Map<string, string>();
          const sqlLiveByScope: Record<string, Memory[]> = { [SCOPE]: [], [OTHER_SCOPE]: [] };
          const memLiveByScope: Record<string, Memory[]> = { [SCOPE]: [], [OTHER_SCOPE]: [] };

          const addPair = (sqlMem: Memory, memMem: Memory) => {
            sqlToMemId.set(sqlMem.id, memMem.id);
            sqlLiveByScope[sqlMem.scope]?.push(sqlMem);
            memLiveByScope[memMem.scope]?.push(memMem);
          };

          const seedCount = rng.between(8, 16);
          for (let i = 0; i < seedCount; i++) {
            frozenNow += 1000;
            const scope = rng.bool() ? SCOPE : OTHER_SCOPE;
            const text = textFor(rng, i < 4 ? "alpha" : undefined);
            const pinned = rng.int(4) === 0;
            const sMem = await primary.note(null, { scope, text, provenance, pinned });
            const oMem = await oracle.note(null, { scope, text, provenance, pinned });
            addPair(sMem, oMem);
          }

          const pruneDerived = (scope: string, sourceId: string, oracleId: string) => {
            sqlLiveByScope[scope] = (sqlLiveByScope[scope] ?? []).filter(
              (m) => !m.sources?.some((s) => s.memoryId === sourceId),
            );
            memLiveByScope[scope] = (memLiveByScope[scope] ?? []).filter(
              (m) => !m.sources?.some((s) => s.memoryId === oracleId),
            );
          };

          const ops = rng.between(8, 14);
          for (let step = 0; step < ops; step++) {
            frozenNow += 1000;
            const action = rng.int(6);
            const scope = rng.bool() ? SCOPE : OTHER_SCOPE;
            if (action === 0) {
              const text = textFor(rng, "alpha");
              const pinned = rng.int(5) === 0;
              const writer = rng.bool() ? primary : peer;
              const sMem = await writer.note(null, { scope, text, provenance, pinned });
              const oMem = await oracle.note(null, { scope, text, provenance, pinned });
              addPair(sMem, oMem);
            } else if (action === 1) {
              const sPlains = (sqlLiveByScope[scope] ?? []).filter((m) => m.sources === undefined);
              const oPlains = (memLiveByScope[scope] ?? []).filter((m) => m.sources === undefined);
              if (sPlains.length > 0 && oPlains.length > 0) {
                const idx = rng.int(sPlains.length);
                const sTarget = sPlains[idx] as Memory;
                const oTarget = oPlains[idx] as Memory;
                const text = textFor(rng, "beta");
                const writer = rng.bool() ? primary : peer;
                const sNext = await writer.supersede(null, {
                  memoryId: sTarget.id,
                  text,
                  provenance,
                });
                const oNext = await oracle.supersede(null, {
                  memoryId: oTarget.id,
                  text,
                  provenance,
                });
                const sPos = sqlLiveByScope[scope]?.findIndex((m) => m.id === sTarget.id) ?? -1;
                const oPos = memLiveByScope[scope]?.findIndex((m) => m.id === oTarget.id) ?? -1;
                if (sPos !== -1) sqlLiveByScope[scope]?.splice(sPos, 1, sNext);
                if (oPos !== -1) memLiveByScope[scope]?.splice(oPos, 1, oNext);
                pruneDerived(scope, sTarget.id, oTarget.id);
                sqlToMemId.set(sNext.id, oNext.id);
              }
            } else if (action === 2) {
              const sPlains = (sqlLiveByScope[scope] ?? []).filter((m) => m.sources === undefined);
              const oPlains = (memLiveByScope[scope] ?? []).filter((m) => m.sources === undefined);
              if (sPlains.length >= 2 && oPlains.length >= 2) {
                const sPair = sPlains.slice(0, 2) as [Memory, Memory];
                const oPair = oPlains.slice(0, 2) as [Memory, Memory];
                const text = textFor(rng, "alpha");
                const sSum = await primary.submitSummary(null, {
                  scope,
                  sources: [
                    { memoryId: sPair[0].id, revision: sPair[0].revision.number },
                    { memoryId: sPair[1].id, revision: sPair[1].revision.number },
                  ],
                  text,
                  provenance,
                });
                const oSum = await oracle.submitSummary(null, {
                  scope,
                  sources: [
                    { memoryId: oPair[0].id, revision: oPair[0].revision.number },
                    { memoryId: oPair[1].id, revision: oPair[1].revision.number },
                  ],
                  text,
                  provenance,
                });
                addPair(sSum, oSum);
              }
            } else if (action === 3 && (sqlLiveByScope[scope]?.length ?? 0) > 0) {
              const idx = rng.int(sqlLiveByScope[scope]?.length ?? 1);
              const sTarget = sqlLiveByScope[scope]?.splice(idx, 1)[0] as Memory;
              const oTarget = memLiveByScope[scope]?.splice(idx, 1)[0] as Memory;
              const writer = rng.bool() ? primary : peer;
              if (rng.bool()) {
                await writer.retract(null, { memoryId: sTarget.id });
                await oracle.retract(null, { memoryId: oTarget.id });
              } else {
                await writer.redact(null, { memoryId: sTarget.id });
                await oracle.redact(null, { memoryId: oTarget.id });
              }
              pruneDerived(scope, sTarget.id, oTarget.id);
            } else {
              // Two back-to-back reads on primary so second call exercises populated scopeCache & wakeTail.
              const queryScope = rng.int(3) === 0 ? undefined : scope;
              const topic = rng.pick(TOPICS);
              const budgetBytes = rng.pick([260, 480, 1200]);
              const scopeOpt = queryScope === undefined ? {} : { scope: queryScope };
              for (let warm = 0; warm < 2; warm++) {
                const sFind = await primary.find(null, { query: topic, ...scopeOpt });
                const oFind = await oracle.find(null, { query: topic, ...scopeOpt });
                expect(sFind.map((r) => sqlToMemId.get(r.memory.id))).toEqual(
                  oFind.map((r) => r.memory.id),
                );
                expect(sFind.map((r) => r.score)).toEqual(oFind.map((r) => r.score));

                const sBrief = await primary.brief(null, {
                  topic,
                  ...scopeOpt,
                  budgetBytes,
                });
                const oBrief = await oracle.brief(null, {
                  topic,
                  ...scopeOpt,
                  budgetBytes,
                });
                expect(normalizeText(sBrief.text, sqlToMemId)).toBe(oBrief.text);

                const sWake = await primary.wake(null, { ...scopeOpt, budgetBytes });
                const oWake = await oracle.wake(null, { ...scopeOpt, budgetBytes });
                expect(normalizeText(sWake.text, sqlToMemId)).toBe(oWake.text);
              }
            }
          }
        } finally {
          await peerStore.close();
          await primaryStore.close();
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  test("warm scopeCache detects both local invalidations and post-warm external corruptions via data_version", async () => {
    await forAll("sqlite-cache-corrupt-detection", 8, async (rng) => {
      const dir = mkdtempSync(join(tmpdir(), "rlm-prop-corrupt-"));
      try {
        const dbPath = join(dir, "store", "store.db");
        const store = await openSqliteStore({ path: dbPath });
        try {
          const relembra = createRelembra({ store, policy: () => owner });
          const clean1 = await relembra.note(null, {
            scope: SCOPE,
            text: "alpha clean one",
            provenance,
          });
          const clean2 = await relembra.note(null, {
            scope: SCOPE,
            text: "alpha clean two",
            provenance,
          });
          const unrelated = await relembra.note(null, {
            scope: SCOPE,
            text: "unrelated zzz row",
            provenance,
          });
          const sum = await relembra.submitSummary(null, {
            scope: SCOPE,
            sources: [
              { memoryId: clean1.id, revision: clean1.revision.number },
              { memoryId: clean2.id, revision: clean2.revision.number },
            ],
            text: "alpha summary row",
            provenance,
          });

          // Warm brief 3 times so briefReads >= 2 populates hasAnyBadMeta = false and summaries cache.
          for (let i = 0; i < 3; i++) {
            const b = await relembra.brief(null, {
              topic: "alpha",
              scope: SCOPE,
              budgetBytes: 9500,
            });
            expect(b.text).toContain("alpha clean one");
          }

          // Local write must invalidate cached summaries via localWriteGen (mutant dropping localWriteGen fails here).
          await relembra.redact(null, { memoryId: sum.id });
          const afterRedact = await relembra.brief(null, {
            topic: "alpha",
            scope: SCOPE,
            budgetBytes: 9500,
          });
          expect(afterRedact.text).not.toContain("alpha summary row");

          // External peer summary write & redact must invalidate cached summaries via PRAGMA data_version
          // even when localWriteGen does not change!
          const peerStore = await openSqliteStore({ path: dbPath });
          try {
            const peer = createRelembra({ store: peerStore, policy: () => owner });
            const peerSum = await peer.submitSummary(null, {
              scope: SCOPE,
              sources: [
                { memoryId: clean1.id, revision: clean1.revision.number },
                { memoryId: clean2.id, revision: clean2.revision.number },
              ],
              text: "peer summary fresh",
              provenance,
            });
            const afterPeerSum = await relembra.brief(null, {
              topic: "alpha",
              scope: SCOPE,
              budgetBytes: 9500,
            });
            expect(afterPeerSum.text).toContain("peer summary fresh");

            await peer.redact(null, { memoryId: peerSum.id });
            const afterPeerRedact = await relembra.brief(null, {
              topic: "alpha",
              scope: SCOPE,
              budgetBytes: 9500,
            });
            expect(afterPeerRedact.text).not.toContain("peer summary fresh");
          } finally {
            await peerStore.close();
          }

          // Warm twice again so hasAnyBadMeta = false is cached under current data_version.
          await relembra.brief(null, { topic: "alpha", scope: SCOPE, budgetBytes: 9500 });
          await relembra.brief(null, { topic: "alpha", scope: SCOPE, budgetBytes: 9500 });

          // External handle corrupts either matched clean1 or unrelated row:
          // - PRAGMA data_version invalidates hasAnyBadMeta = false so clean1 triggers TypeError on brief
          // - unrelated triggers TypeError on wake (and clears hasAnyBadMeta to true)
          const targetId = rng.bool() ? clean1.id : unrelated.id;
          const peerMutate = new DatabaseSync(dbPath);
          try {
            if (rng.bool()) {
              peerMutate
                .prepare("UPDATE memories SET revision_number = 0 WHERE id = ?")
                .run(targetId);
            } else {
              peerMutate
                .prepare("UPDATE memories SET revised_at = ? WHERE id = ?")
                .run(8.64e15 + rng.between(1, 1000), targetId);
            }
          } finally {
            peerMutate.close();
          }
          if (targetId === clean1.id) {
            await expect(
              relembra.brief(null, { topic: "alpha", scope: SCOPE, budgetBytes: 9500 }),
            ).rejects.toThrow(TypeError);
          }
          await expect(relembra.wake(null, { scope: SCOPE, budgetBytes: 9500 })).rejects.toThrow(
            TypeError,
          );
        } finally {
          await store.close();
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });
});

test("an upgrade after open prevents stale writes and close checkpoints", async () => {
  const dir = tempDir();
  try {
    await forAll("sqlite-upgrade-after-open", 4, async (rng, seed) => {
      await upgradeWhileOpen(
        join(dir.path, `store-${seed}`, "relembra.db"),
        MIGRATIONS.length + rng.between(1, 1000),
      );
    });
  } finally {
    dir.remove();
  }
});

test("universal exact matches preserve the scores of other terms sharing their stem", async () => {
  const dir = tempDir();
  const store = openSqliteStore({ path: join(dir.path, "store", "terms.db") });
  try {
    const api = createRelembra({ store, policy: () => owner });
    await forAll("sqlite-universal-exact", 12, async (rng) => {
      const text = rng.bool() ? "agent agents" : "agent deployment";
      await api.note(null, { scope: SCOPE, text, provenance });
      const live = await store.liveMemories({ scopes: [SCOPE] });
      for (const query of ["agents agent", "agent agents", "agent"]) {
        expect(await api.find(null, { query, limit: 100 })).toEqual(
          rank(query, live).slice(0, 100),
        );
      }
    });
  } finally {
    await store.close();
    dir.remove();
  }
});
