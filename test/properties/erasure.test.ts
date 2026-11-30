import { describe, expect, test } from "bun:test";
import type { ErasureWork } from "relembra";
import { createMemoryStore } from "../../src/testing/memory-store.js";
import { forAll } from "./support.js";

// Bug class: the in-memory store's erasure outbox order (CHANGELOG 1.0.0-beta.8, e813db7).
// docs/specs/bug-properties.md.

describe("the in-memory store's erasure outbox is in seq order (e813db7)", () => {
  test("erasures() and pendingErasures() give seq order whatever the write order", async () => {
    await forAll("erasure-outbox-order", 300, async (rng) => {
      const store = createMemoryStore();
      const seqs = rng.shuffle(Array.from({ length: rng.between(2, 12) }, (_, i) => (i + 1) * 3));
      const works: ErasureWork[] = seqs.map((seq) => ({
        seq,
        memoryId: `memory-${seq}`,
        carriers: Array.from({ length: rng.between(1, 3) }, (_, i) => ({
          id: `carrier-${i}`,
          kind: "test",
        })),
      }));
      // Written in random order, across one or more transactions.
      let at = 0;
      while (at < works.length) {
        const batch = works.slice(at, at + rng.between(1, works.length));
        at += batch.length;
        await store.transaction(async (tx) => {
          for (const work of batch) await tx.putErasure(work);
        });
      }
      // Settle some carriers so pending work is a filtered view of the outbox.
      await store.transaction(async (tx) => {
        for (const work of works) {
          for (const carrier of work.carriers) {
            if (rng.int(3) !== 0) continue;
            await tx.settle({
              seq: work.seq,
              carrierId: carrier.id,
              status: "acknowledged",
              at: 1,
            });
          }
        }
      });
      const sorted = [...seqs].sort((x, y) => x - y);
      expect((await store.erasures()).map((work) => work.seq)).toEqual(sorted);
      const pending = await store.pendingErasures({ limit: 100 });
      const pendingSeqs = pending.map((work) => work.seq);
      expect(pendingSeqs).toEqual([...pendingSeqs].sort((x, y) => x - y));
      // A page after a seq holds exactly the pending rows above it.
      const after = rng.pick(sorted);
      const page = await store.pendingErasures({ after, limit: rng.between(1, 4) });
      const expected = pendingSeqs.filter((seq) => seq > after).slice(0, page.length);
      expect(page.map((work) => work.seq)).toEqual(expected);
    });
  });
});
