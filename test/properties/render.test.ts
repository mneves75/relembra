import { describe, expect, test } from "bun:test";
import {
  BudgetError,
  createRelembra,
  type EgressFilter,
  type Memory,
  type Principal,
  type Store,
} from "relembra";
import { briefEntries, escapeText, findEntries, frame, renderMemory } from "../../src/render.js";
import { createMemoryStore } from "../../src/testing/memory-store.js";
import { provenance, SCOPE } from "../support.js";
import { forAll, type Gen } from "./support.js";

// Bug class: what a rendering (wake, brief, find) checks and carries.
// docs/specs/bug-properties.md.

const reader: Principal = {
  id: "reader",
  readable: [SCOPE],
  writable: [SCOPE],
  promotable: [],
  pinnable: [SCOPE],
  owned: [SCOPE],
};

const TOPICS = ["alpha", "beta", "gamma", "delta"];

function sentence(rng: Gen): string {
  const words = Array.from({ length: rng.between(3, 20) }, () => rng.word());
  words.splice(rng.int(words.length), 0, rng.pick(TOPICS));
  return words.join(" ");
}

async function seeded(rng: Gen, count: number) {
  const store = createMemoryStore();
  const relembra = createRelembra({ store, policy: () => reader });
  for (let i = 0; i < count; i++) {
    await relembra.note(null, {
      scope: SCOPE,
      text: sentence(rng),
      provenance,
      pinned: rng.int(5) === 0,
    });
  }
  return store;
}

/** `store`, with `liveMemories` results rewritten by `rewrite`, as a damaged backend might. */
function rewriting(store: Store, rewrite: (memories: readonly Memory[]) => Memory[]): Store {
  return new Proxy(store, {
    get(target, prop) {
      const value = Reflect.get(target, prop);
      if (typeof value !== "function") return value;
      if (prop !== "liveMemories") return value.bind(target);
      return async (query: unknown) => rewrite(await value.call(target, query));
    },
  });
}

/** One way a stored memory's metadata can be wrong. */
function corrupt(rng: Gen, memory: Memory): Memory {
  return rng.pick([
    () => ({ ...memory, id: "i".repeat(129 + rng.int(50)) }),
    () => ({ ...memory, scope: "" }),
    () => ({ ...memory, revision: { ...memory.revision, number: rng.pick([0, -1, 1.5]) } }),
    () => ({ ...memory, revision: { ...memory.revision, at: 8.64e15 + rng.between(1, 1e6) } }),
  ])();
}

async function outcome(run: () => Promise<unknown>): Promise<unknown> {
  try {
    return await run();
  } catch (error) {
    return error;
  }
}

describe("wake checks every memory, not only those it shows (e813db7)", () => {
  test("a wake refuses a store row with bad metadata wherever it falls", async () => {
    await forAll("render-metadata-beyond-budget", 120, async (rng) => {
      const count = rng.between(4, 30);
      const damaged = rng.bool();
      const store = rewriting(await seeded(rng, count), (memories) => {
        const out = [...memories];
        if (damaged) {
          const at = rng.int(out.length);
          out[at] = corrupt(rng, out[at] as Memory);
        }
        return out;
      });
      const relembra = createRelembra({ store, policy: () => reader });
      const result = await outcome(() =>
        relembra.wake(null, { budgetBytes: rng.between(200, 1_500) }),
      );
      if (damaged) expect(result).toBeInstanceOf(TypeError);
      else expect(result).toHaveProperty("text");
    });
  });
});

/** Egress filters a host might run: expanding, or leaving nothing. */
function egressFor(rng: Gen): { filter: EgressFilter; empties: boolean } {
  const pad = "é".repeat(rng.between(1, 4));
  return rng.pick([
    () => ({
      filter: ((text) => ({
        allow: true,
        text: text.replaceAll("\n", `${pad}\n`),
      })) as EgressFilter,
      empties: false,
    }),
    () => ({
      filter: ((text) => ({
        allow: true,
        text: `${text}${pad.repeat(rng.between(1, 40))}`,
      })) as EgressFilter,
      empties: false,
    }),
    () => ({
      filter: (() => ({ allow: true, text: rng.pick(["", " ", "\n\t"]) })) as EgressFilter,
      empties: true,
    }),
  ])();
}

describe("a rendering's budget and exposure follow the filtered text (IMPLEMENTATION-PLAN §10, ticket 16)", () => {
  test("wake, brief and find stay within budget after the egress filter, or refuse", async () => {
    await forAll("render-budget-after-egress", 120, async (rng) => {
      const store = await seeded(rng, rng.between(1, 20));
      const { filter, empties } = egressFor(rng);
      const relembra = createRelembra({ store, policy: () => reader, egress: filter });
      const budgetBytes = rng.between(40, 2_000);
      const carrier = { id: `carrier-${rng.int(1000)}`, kind: "test" };
      const topic = rng.pick(TOPICS);
      const result = await outcome(() =>
        rng.pick([
          () => relembra.wake(null, { budgetBytes, carrier }),
          () => relembra.brief(null, { topic, budgetBytes, carrier }),
          () => relembra.findRendering(null, { query: topic, budgetBytes, carrier }),
        ])(),
      );
      if (result instanceof BudgetError) return;
      const { text, memoryIds } = result as { text: string; memoryIds: readonly string[] };
      expect(Buffer.byteLength(text)).toBeLessThanOrEqual(budgetBytes);
      if (empties || text.trim() === "") expect(memoryIds).toEqual([]);
      for (const id of memoryIds) expect(text).toContain(id);
    });
  });
});

test("brief and find stop reading text at the first overflow but check all metadata", async () => {
  await forAll("render-ranked-prefix", 64, async (rng) => {
    const store = await seeded(rng, rng.between(4, 12));
    const rows = await store.liveMemories({ scopes: [SCOPE] });
    const split = rng.int(rows.length + 1);
    const memories = rows.map((row) => ({
      ...row,
      revision: {
        ...row.revision,
        text: rng.pick(["🧪", "ação", '<a & "b">']).repeat(rng.between(1, 24)),
      },
    }));
    const lines = memories.map(renderMemory);
    for (const kind of ["brief", "find"] as const) {
      const count = rng.between(1, rows.length - 2);
      const delta = rng.pick([-1, 0, 1]);
      const budget = Buffer.byteLength(frame(kind, lines.slice(0, count))) + delta;
      const expected = memories.slice(0, delta < 0 ? count - 1 : count).map((row) => ({
        line: renderMemory(row),
        carries: row.id,
      }));
      let reads = 0;
      const lazy = memories.map(({ revision, ...row }) => ({
        ...row,
        revision: {
          ...revision,
          get text() {
            reads++;
            return revision.text;
          },
        },
      }));
      const render = (items: Memory[]) =>
        kind === "find"
          ? findEntries(items, budget)
          : briefEntries(items.slice(0, split), items.slice(split), budget);
      expect(render(lazy)).toEqual(expected);
      expect(reads).toBe(expected.length + 1);
      lazy.pop();
      expect(() => render([...lazy, corrupt(rng, rows.at(-1) as Memory)])).toThrow(TypeError);
    }
  });
});

test("escaping preserves visible Unicode and emoji but quotes isolated invisible characters", async () => {
  await forAll("render-visible-unicode", 128, (rng) => {
    const safe = rng.pick(["ação", "漢字", "👩🏽‍🔬", "1️⃣", "☀️"]);
    const hidden = rng.pick(["\u200d", "\n", "\u202e", "\ufeff", "\u2028", "\ud800", "\ufe0f"]);
    const input = `${safe}x${hidden}y${safe}`;
    expect(escapeText(safe)).toBe(safe);
    expect(escapeText(input)).toBe(`${safe}x&#${hidden.charCodeAt(0)};y${safe}`);
  });
});
