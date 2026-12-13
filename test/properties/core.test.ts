import { describe, expect, test } from "bun:test";
import {
  createRelembra,
  type Ids,
  type Principal,
  ScopeDeniedError,
  type Store,
  SummarySupersedeError,
} from "relembra";
import { MAX_EPOCH_MS } from "../../src/relembra.js";
import { createMemoryStore } from "../../src/testing/memory-store.js";
import { toCliError } from "../../src/workspace/errors.js";
import { OTHER_SCOPE, provenance, SCOPE } from "../support.js";
import { forAll, type Gen } from "./support.js";

// Bug classes: host inputs the core must check before any write (bf090d9, 9a654c1).
// docs/specs/bug-properties.md.

const DAY_MS = 86_400_000;
const MAX_RETENTION_DAYS = Math.floor(MAX_EPOCH_MS / DAY_MS);

interface Rights {
  pin: boolean;
}

function owner(rights: Rights = { pin: true }): Principal {
  return {
    id: "owner",
    readable: [SCOPE, OTHER_SCOPE],
    writable: [SCOPE, OTHER_SCOPE],
    promotable: [SCOPE, OTHER_SCOPE],
    pinnable: rights.pin ? [SCOPE, OTHER_SCOPE] : [],
    owned: [SCOPE, OTHER_SCOPE],
    trustCeiling: "owner",
  };
}

async function caught(run: () => unknown): Promise<unknown> {
  try {
    await run();
  } catch (error) {
    return error;
  }
  return undefined;
}

async function eventCount(store: Store): Promise<number> {
  return (await store.events({ scopes: [SCOPE, OTHER_SCOPE] })).length;
}

function text(rng: Gen): string {
  return Array.from({ length: rng.between(2, 6) }, () => rng.word()).join(" ");
}

/** A clock reading no Date or int64 column can hold. */
function badReading(rng: Gen): number {
  return rng.pick([
    () => MAX_EPOCH_MS + rng.between(1, 1_000_000),
    () => -rng.between(1, 1_000_000),
    () => rng.between(0, 1_000_000) + 0.5,
    () => Number.NaN,
    () => Number.POSITIVE_INFINITY,
  ])();
}

describe("core: host inputs are checked before any write (bf090d9)", () => {
  test("a clock reading outside epoch milliseconds is refused and writes nothing", async () => {
    await forAll("core-clock-range", 150, async (rng) => {
      let now = rng.between(0, 2_000_000_000_000);
      const store = createMemoryStore();
      const relembra = createRelembra({ store, policy: () => owner(), clock: { now: () => now } });
      const first = await relembra.note(null, { scope: SCOPE, text: text(rng), provenance });
      const before = await eventCount(store);
      now = badReading(rng);
      const write = rng.pick([
        () => relembra.note(null, { scope: SCOPE, text: text(rng), provenance }),
        () => relembra.supersede(null, { memoryId: first.id, text: text(rng), provenance }),
        () =>
          relembra.submitSummary(null, {
            scope: SCOPE,
            sources: [{ memoryId: first.id, revision: 1 }],
            text: text(rng),
            provenance,
          }),
        () =>
          relembra.promote(null, {
            memoryId: first.id,
            revision: 1,
            scope: OTHER_SCOPE,
            provenance,
          }),
      ]);
      expect(await caught(write)).toBeInstanceOf(RangeError);
      expect(await eventCount(store)).toBe(before);
    });
  });

  test("maxAgeDays is accepted exactly up to the last day a Date can hold", async () => {
    await forAll("core-retention-days", 300, async (rng) => {
      const maxAgeDays = rng.pick([
        () => rng.between(1, 10_000),
        () => MAX_RETENTION_DAYS - rng.between(0, 1_000),
        () => MAX_RETENTION_DAYS + rng.between(1, 1_000_000_000),
      ])();
      const open = () =>
        createRelembra({
          store: createMemoryStore(),
          policy: () => owner(),
          retention: [{ scope: SCOPE, maxAgeDays }],
        });
      if (maxAgeDays > MAX_RETENTION_DAYS) {
        expect(await caught(open)).toBeInstanceOf(RangeError);
      } else {
        const sweep = await open().sweep(rng.between(0, MAX_EPOCH_MS));
        expect(sweep.redacted).toEqual([]);
      }
    });
  });

  test("a summary's sources with a hole are refused and nothing is written", async () => {
    await forAll("core-sparse-sources", 150, async (rng) => {
      const store = createMemoryStore();
      const relembra = createRelembra({ store, policy: () => owner() });
      const notes = [];
      for (let i = rng.between(1, 4); i > 0; i--) {
        notes.push(await relembra.note(null, { scope: SCOPE, text: text(rng), provenance }));
      }
      const length = notes.length + rng.between(1, 3);
      const sources = new Array(length);
      const slots = rng.shuffle([...Array(length).keys()]);
      notes.forEach((memory, i) => {
        sources[slots[i] as number] = { memoryId: memory.id, revision: 1 };
      });
      const before = await eventCount(store);
      const error = await caught(() =>
        relembra.submitSummary(null, { scope: SCOPE, sources, text: text(rng), provenance }),
      );
      expect(error).toBeInstanceOf(RangeError);
      expect(await eventCount(store)).toBe(before);
    });
  });

  test("a generated memory id that is already taken is refused and changes nothing", async () => {
    await forAll("core-id-collision", 120, async (rng) => {
      const pool = Array.from({ length: rng.between(2, 4) }, (_, i) => `memory-${i}`);
      let op = 0;
      const ids: Ids = { memoryId: () => rng.pick(pool), opId: () => `op-${op++}` };
      const store = createMemoryStore();
      const relembra = createRelembra({ store, policy: () => owner(), ids });
      const firstText = new Map<string, string>();
      for (let i = rng.between(3, 8); i > 0; i--) {
        const body = text(rng);
        const sources = [...firstText.keys()].map((memoryId) => ({ memoryId, revision: 1 }));
        const kind = sources.length > 0 ? rng.pick(["note", "summary", "promote"]) : "note";
        const before = await eventCount(store);
        const error = await caught(async () => {
          const written =
            kind === "note"
              ? await relembra.note(null, { scope: SCOPE, text: body, provenance })
              : kind === "summary"
                ? await relembra.submitSummary(null, {
                    scope: SCOPE,
                    sources: sources.slice(0, 1),
                    text: body,
                    provenance,
                  })
                : await relembra.promote(null, {
                    ...(sources[0] as { memoryId: string; revision: number }),
                    scope: OTHER_SCOPE,
                    provenance,
                  });
          expect(firstText.has(written.id)).toBe(false);
          firstText.set(written.id, written.revision.text);
        });
        if (error !== undefined) {
          expect(error).toBeInstanceOf(RangeError);
          expect(await eventCount(store)).toBe(before);
        }
      }
      for (const [memoryId, first] of firstText) {
        const stored = await store.transaction((tx) => tx.memory(memoryId));
        expect(stored?.status === "redacted" ? first : stored?.revision.text).toBe(first);
      }
    });
  });

  test("a supersede replayed after losing pin rights is refused when a pin is involved", async () => {
    await forAll("core-supersede-replay-pin", 150, async (rng) => {
      const rights: Rights = { pin: true };
      const store = createMemoryStore();
      const relembra = createRelembra({ store, policy: () => owner(rights) });
      const targetPinned = rng.bool();
      const pinned = rng.bool();
      const target = await relembra.note(null, {
        scope: SCOPE,
        text: text(rng),
        provenance,
        pinned: targetPinned,
      });
      const input = { memoryId: target.id, text: text(rng), provenance, pinned, opId: "op-replay" };
      const replacement = await relembra.supersede(null, input);
      if (rng.bool()) await relembra.redact(null, { memoryId: target.id });
      rights.pin = false;
      const replay = await caught(async () => {
        expect((await relembra.supersede(null, input)).id).toBe(replacement.id);
      });
      if (pinned || targetPinned) {
        expect(replay).toBeInstanceOf(ScopeDeniedError);
        expect((replay as ScopeDeniedError).access).toBe("pin");
      } else expect(replay).toBeUndefined();
    });
  });
});

describe("core: refusals name their cause (9a654c1)", () => {
  test("a memory id holding a lone surrogate is invalid-argument memory-id:ill-formed", async () => {
    await forAll("core-lone-surrogate", 200, async (rng) => {
      const relembra = createRelembra({ store: createMemoryStore(), policy: () => owner() });
      const base = rng.word() + rng.word();
      const at = rng.between(0, base.length);
      const name =
        base.slice(0, at) + rng.pick(["\uD800", "\uDBFF", "\uDC00", "\uDFFF"]) + base.slice(at);
      const [rule, run] = rng.pick([
        ["memory-id:ill-formed", () => relembra.retract(null, { memoryId: name })],
        ["memory-id:ill-formed", () => relembra.redact(null, { memoryId: name })],
        ["memory-id:ill-formed", () => relembra.zoom(null, { memoryId: name })],
        [
          "memory-id:ill-formed",
          () => relembra.supersede(null, { memoryId: name, text: text(rng), provenance }),
        ],
        [
          "memory-id:ill-formed",
          () => relembra.promote(null, { memoryId: name, revision: 1, scope: SCOPE, provenance }),
        ],
      ] as const);
      const cli = toCliError(await caught(run));
      expect({ code: cli.code, rule: cli.rule }).toEqual({ code: "invalid-argument", rule });
    });
  });

  test("superseding a summary is refused and the summary stays live", async () => {
    await forAll("core-supersede-summary", 120, async (rng) => {
      const relembra = createRelembra({ store: createMemoryStore(), policy: () => owner() });
      const sources = [];
      for (let i = rng.between(1, 3); i > 0; i--) {
        const memory = await relembra.note(null, { scope: SCOPE, text: text(rng), provenance });
        sources.push({ memoryId: memory.id, revision: 1 });
      }
      const summary = await relembra.submitSummary(null, {
        scope: SCOPE,
        sources,
        text: text(rng),
        provenance,
      });
      const error = await caught(() =>
        relembra.supersede(null, { memoryId: summary.id, text: text(rng), provenance }),
      );
      expect(error).toBeInstanceOf(SummarySupersedeError);
      expect(toCliError(error).code).toBe("summary-supersede");
      expect((await relembra.zoom(null, { memoryId: summary.id })).status).toBe("live");
    });
  });
});
