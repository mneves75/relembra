import { describe, expect, test } from "bun:test";
import type { Memory, SourceRevision, Trust } from "../../src/model.js";
import {
  briefSummaries,
  coveredIds,
  isSummary,
  newestFirst,
  trustOf,
  wakeOrder,
} from "../../src/render.js";
import { forAll, type Gen } from "./support.js";

// Bug class: wake composition order, untrusted isolation, summary trust-ceiling coverage, and
// brief summary selection. docs/specs/bug-properties.md.

const TRUST_CHOICES = ["owner", "agent", "untrusted", "bogus"] as const;
const TRUST_RANK: Readonly<Record<Trust, number>> = { untrusted: 0, agent: 1, owner: 2 };

function makeMemory(
  id: string,
  seq: number,
  pinned: boolean,
  revisionNumber: number,
  trust: Trust,
  sources?: readonly SourceRevision[],
): Memory {
  return {
    id,
    scope: "prop/wake",
    seq,
    pinned,
    notedAt: 0,
    status: "live",
    revision: {
      number: revisionNumber,
      text: `text-${id}`,
      at: 0,
      provenance: {
        agent: "a",
        harness: "h",
        model: "m",
        host: "x",
        trust,
        opId: `op-${id}`,
      },
    },
    ...(sources === undefined ? {} : { sources }),
  };
}

function randomScope(rng: Gen, count: number): Memory[] {
  const ids = Array.from({ length: count }, (_, i) => `m-${i}`);
  const seqs = rng.shuffle(Array.from({ length: count }, (_, i) => i + 1));
  const revisions = ids.map(() => rng.between(1, 3));
  const memories: Memory[] = [];

  for (let i = 0; i < count; i++) {
    const id = ids[i] as string;
    const summary = rng.int(3) === 0;
    const sources: SourceRevision[] | undefined = summary
      ? Array.from({ length: rng.between(1, 4) }, () => {
          const targetIdx = rng.int(count);
          const revOffset = rng.pick([0, 0, 0, 1, -1]);
          return {
            memoryId: ids[targetIdx] as string,
            revision: Math.max(1, (revisions[targetIdx] ?? 1) + revOffset),
          };
        })
      : undefined;
    memories.push(
      makeMemory(
        id,
        seqs[i] ?? i + 1,
        rng.int(4) === 0,
        revisions[i] ?? 1,
        rng.pick(TRUST_CHOICES) as Trust,
        sources,
      ),
    );
  }
  return memories;
}

describe("wakeOrder: permutation invariance, trust isolation, and coveredIds trust-ceiling", () => {
  test("wakeOrder is permutation-invariant, keeps untrusted out of pinned and after trusted, and respects coveredIds trust-ceiling", async () => {
    await forAll("wake-order-invariants", 300, (rng) => {
      const memories = randomScope(rng, rng.between(0, 32));
      const ordered = wakeOrder(memories);
      const shuffled = wakeOrder(rng.shuffle(memories));

      expect(shuffled.map((m) => m.id)).toEqual(ordered.map((m) => m.id));
      expect(ordered.length).toBe(memories.length);

      // 1. Pinned prefix contains only pinned trusted memories, newestFirst.
      let seenNonPinned = false;
      let seenUntrusted = false;
      const pinnedIds = new Set<string>();
      for (const m of ordered) {
        const isTrusted = trustOf(m) !== "untrusted";
        const isTrustedPinned = m.pinned && isTrusted;
        if (!isTrustedPinned) {
          seenNonPinned = true;
        } else {
          expect(seenNonPinned).toBe(false);
          pinnedIds.add(m.id);
        }
        if (!isTrusted) {
          seenUntrusted = true;
          // An untrusted memory is never in the pinned prefix even if pinned === true.
          expect(seenNonPinned).toBe(true);
        } else {
          // No untrusted memory ever appears ahead of any trusted memory.
          expect(seenUntrusted).toBe(false);
        }
      }

      // 2. coveredIds trust-ceiling: a memory is covered iff a summary cites its current revision
      //    with trust >= source trust.
      const covered = coveredIds(memories);
      const byId = new Map(memories.map((m) => [m.id, m]));
      for (const m of memories) {
        const hasQualifiedSummary = memories.some(
          (s) =>
            isSummary(s) &&
            TRUST_RANK[trustOf(s)] >= TRUST_RANK[trustOf(m)] &&
            (s.sources ?? []).some(
              (src) => src.memoryId === m.id && src.revision === m.revision.number,
            ),
        );
        expect(covered.has(m.id)).toBe(hasQualifiedSummary);
      }

      // 3. Within the unpinned trusted body, order is:
      //    uncovered recent (newestFirst) -> uncovered summaries (trust desc, newestFirst) -> covered (newestFirst).
      const unpinnedTrusted = ordered.filter(
        (m) => !pinnedIds.has(m.id) && trustOf(m) !== "untrusted",
      );
      let phase = 0; // 0: uncovered recent, 1: uncovered summary, 2: covered
      let prev: Memory | undefined;
      for (const m of unpinnedTrusted) {
        const nextPhase = covered.has(m.id) ? 2 : isSummary(m) ? 1 : 0;
        expect(nextPhase).toBeGreaterThanOrEqual(phase);
        if (nextPhase === phase && prev !== undefined) {
          if (phase === 1) {
            const cmp =
              TRUST_RANK[trustOf(prev)] !== TRUST_RANK[trustOf(m)]
                ? TRUST_RANK[trustOf(m)] - TRUST_RANK[trustOf(prev)]
                : newestFirst(prev, m);
            expect(cmp).toBeLessThanOrEqual(0);
          } else {
            expect(newestFirst(prev, m)).toBeLessThanOrEqual(0);
          }
        }
        phase = nextPhase;
        prev = m;
      }

      // Explicitly verify that no covered source in the unpinned trusted group has only lower-trust
      // summaries citing it.
      for (const id of covered) {
        const source = byId.get(id);
        if (source === undefined) throw new Error(`missing source ${id}`);
        const coveringSummaries = memories.filter(
          (s) =>
            isSummary(s) &&
            (s.sources ?? []).some(
              (src) => src.memoryId === source.id && src.revision === source.revision.number,
            ),
        );
        expect(
          coveringSummaries.some((s) => TRUST_RANK[trustOf(s)] >= TRUST_RANK[trustOf(source)]),
        ).toBe(true);
      }
    });
  });

  test("briefSummaries excludes ranked ids, requires matching (memoryId, revision), and orders trusted before untrusted", async () => {
    await forAll("brief-summaries-invariants", 300, (rng) => {
      const live = randomScope(rng, rng.between(0, 30));
      const ranked = live.filter(() => rng.int(3) === 0);

      const result = briefSummaries(ranked, live);
      const shuffledResult = briefSummaries(rng.shuffle(ranked), rng.shuffle(live));
      expect(shuffledResult.map((m) => m.id)).toEqual(result.map((m) => m.id));

      const rankedById = new Map(ranked.map((m) => [m.id, m]));
      const expected = live.filter((m) => {
        if (!isSummary(m) || rankedById.has(m.id)) return false;
        return (m.sources ?? []).some((src) => {
          const hit = rankedById.get(src.memoryId);
          return hit !== undefined && hit.revision.number === src.revision;
        });
      });

      expect(new Set(result.map((m) => m.id))).toEqual(new Set(expected.map((m) => m.id)));
      expect(result.length).toBe(expected.length);

      let seenUntrusted = false;
      let prevTrusted: Memory | undefined;
      let prevUntrusted: Memory | undefined;
      for (const s of result) {
        expect(isSummary(s)).toBe(true);
        expect(rankedById.has(s.id)).toBe(false);
        const matchesRanked = (s.sources ?? []).some((src) => {
          const hit = rankedById.get(src.memoryId);
          return hit !== undefined && hit.revision.number === src.revision;
        });
        expect(matchesRanked).toBe(true);

        if (trustOf(s) === "untrusted") {
          seenUntrusted = true;
          if (prevUntrusted !== undefined)
            expect(newestFirst(prevUntrusted, s)).toBeLessThanOrEqual(0);
          prevUntrusted = s;
        } else {
          expect(seenUntrusted).toBe(false);
          if (prevTrusted !== undefined) expect(newestFirst(prevTrusted, s)).toBeLessThanOrEqual(0);
          prevTrusted = s;
        }
      }
    });
  });
});
