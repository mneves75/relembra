/**
 * wakeOrder, coveredIds and the metadata bound against a frozen copy of their earlier, plainer
 * implementations, over seeded random scopes: the faster versions must give the same order, the
 * same covered set (in the same iteration order) and refuse exactly the same memories.
 */
import { describe, expect, test } from "bun:test";
import { createRng, type Rng } from "../eval/prng.js";
import type { Memory, Trust } from "../src/model.js";
import {
  coveredIds,
  isSummary,
  MAX_ID_BYTES,
  MAX_SCOPE_BYTES,
  newestFirst,
  renderMemory,
  trustOf,
  wakeOrder,
} from "../src/render.js";

const RANK: Record<Trust, number> = { untrusted: 0, agent: 1, owner: 2 };

function referenceCovered(memories: readonly Memory[]): Set<string> {
  const byId = new Map(memories.map((memory) => [memory.id, memory]));
  const covered = new Set<string>();
  for (const summary of memories) {
    for (const { memoryId, revision } of summary.sources ?? []) {
      const source = byId.get(memoryId);
      if (source === undefined || source.revision.number !== revision) continue;
      if (RANK[trustOf(summary)] >= RANK[trustOf(source)]) covered.add(source.id);
    }
  }
  return covered;
}

function referenceOrder(memories: readonly Memory[]): Memory[] {
  const trustedFirst = (list: readonly Memory[]) => {
    const untrusted = (m: Memory) => trustOf(m) === "untrusted";
    return [...list.filter((m) => !untrusted(m)), ...list.filter(untrusted)];
  };
  const sorted = [...memories].sort(newestFirst);
  const isPinned = (m: Memory) => m.pinned && trustOf(m) !== "untrusted";
  const covered = referenceCovered(sorted);
  const isCovered = (m: Memory) => covered.has(m.id);
  const rest = sorted.filter((m) => !isPinned(m));
  const uncovered = rest.filter((m) => !isCovered(m));
  const summaries = uncovered
    .filter(isSummary)
    .sort((a, b) => RANK[trustOf(b)] - RANK[trustOf(a)] || newestFirst(a, b));
  return [
    ...sorted.filter(isPinned),
    ...trustedFirst([
      ...uncovered.filter((m) => !isSummary(m)),
      ...summaries,
      ...rest.filter(isCovered),
    ]),
  ];
}

const TRUSTS = ["owner", "agent", "untrusted", "bogus"] as const;

function randomScope(rng: Rng, size: number): Memory[] {
  const memories: Memory[] = [];
  // Ids repeat now and then: a store bug, but ordering must still agree.
  const id = () => `m-${rng.int(size + 2)}`;
  for (let i = 0; i < size; i++) {
    const summary = rng.int(4) === 0;
    const sources = summary
      ? Array.from({ length: 1 + rng.int(4) }, () => ({
          memoryId: id(),
          revision: 1 + rng.int(3),
        }))
      : undefined;
    memories.push({
      id: id(),
      scope: "s",
      seq: rng.int(size * 2),
      pinned: rng.int(5) === 0,
      notedAt: 0,
      revision: {
        number: 1 + rng.int(3),
        text: "t",
        at: 0,
        provenance: {
          agent: "a",
          harness: "h",
          model: "m",
          host: "x",
          trust: rng.pick(TRUSTS) as Trust,
          opId: "o",
        },
      },
      status: "live",
      ...(sources === undefined ? {} : { sources }),
    });
  }
  return memories;
}

describe("wake order matches the reference implementation", () => {
  test("random scopes, with and without summaries", () => {
    for (let seed = 1; seed <= 400; seed++) {
      const rng = createRng(seed);
      const memories = randomScope(rng, rng.int(40));
      const plain = seed % 5 === 0 ? memories.filter((m) => !isSummary(m)) : memories;
      const ids = (list: readonly Memory[]) => list.map((m) => `${m.id}@${m.seq}`);
      expect({ seed, order: ids(wakeOrder(plain)) }).toEqual({
        seed,
        order: ids(referenceOrder(plain)),
      });
      expect({ seed, covered: [...coveredIds(plain)] }).toEqual({
        seed,
        covered: [...referenceCovered(plain)],
      });
    }
  });
});

describe("the metadata bound matches an exact UTF-8 count", () => {
  const encoder = new TextEncoder();
  const ALPHABET = ["a", "é", "€", "😀", "\ud800", "\udc00", "\u0000"];
  const memory = (id: string, scope: string): Memory => ({
    id,
    scope,
    seq: 1,
    pinned: false,
    notedAt: 0,
    revision: {
      number: 1,
      text: "t",
      at: 0,
      provenance: { agent: "a", harness: "h", model: "m", host: "x", trust: "agent", opId: "o" },
    },
    status: "live",
  });
  test("ids and scopes around the limits", () => {
    const outcomes = new Set<boolean>();
    for (let seed = 1; seed <= 2_000; seed++) {
      const rng = createRng(seed);
      const field = seed % 2 === 0 ? "id" : "scope";
      const max = field === "id" ? MAX_ID_BYTES : MAX_SCOPE_BYTES;
      let value = "";
      const target = rng.int(max / 4) + max / 4;
      while (value.length < target) value += rng.pick(ALPHABET);
      const fits = value !== "" && encoder.encode(value).length <= max;
      const subject = field === "id" ? memory(value, "s") : memory("m", value);
      const run = () => renderMemory(subject);
      if (fits) expect(run).not.toThrow();
      else expect(run).toThrow(TypeError);
      outcomes.add(fits);
    }
    expect([...outcomes].sort()).toEqual([false, true]);
  });
});
