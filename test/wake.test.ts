import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createRelembra, ScopeDeniedError, type Store } from "relembra";
import { openSqliteStore } from "relembra/sqlite";
import { createMemoryStore } from "../src/testing/memory-store.js";
import { at, OTHER_SCOPE, openRendering, parseRendering, SCOPE } from "./render-support.js";
import { tempDir } from "./sqlite-support.js";
import { provenance } from "./support.js";

const line = (id: string, n: number, trust: string, text: string, scope = SCOPE) =>
  `<memory id="${id}" scope="${scope}" rev="1" at="${at(n)}" trust="${trust}">${text}</memory>`;

describe("wake composition", () => {
  test("pinned memories come first, then recent ones newest first, one memory per line, with no summaries section while none exist", async () => {
    const { relembra, note } = openRendering();
    await note("owner", "Always run the linter.", { pinned: true, trust: "owner" });
    await note("agent", "The build uses Bun.");
    await note("agent", "Tests run with bun test.");

    const wake = await relembra.wake("reader");

    expect(wake.text).toBe(
      [
        "<wake>",
        line("m-1", 1, "owner", "Always run the linter."),
        line("m-3", 3, "agent", "Tests run with bun test."),
        line("m-2", 2, "agent", "The build uses Bun."),
        "</wake>",
      ].join("\n"),
    );
    expect(wake.memoryIds).toEqual(["m-1", "m-3", "m-2"]);
  });

  test("untrusted memories never enter the pinned section and come after trusted ones in the recent section", async () => {
    const { relembra, note } = openRendering();
    await note("owner", "Pinned but untrusted.", { pinned: true, trust: "untrusted" });
    await note("agent", "First trusted.");
    await note("owner", "Plain untrusted.", { trust: "untrusted" });
    await note("agent", "Second trusted.");
    await note("owner", "Pinned and owned.", { pinned: true, trust: "owner" });

    const { memories } = parseRendering((await relembra.wake("reader")).text, "wake");

    expect(memories.map((m) => [m.id, m.trust])).toEqual([
      ["m-5", "owner"],
      ["m-4", "agent"],
      ["m-2", "agent"],
      ["m-3", "untrusted"],
      ["m-1", "untrusted"],
    ]);
  });

  test("a pinned agent memory is pinned: trusted means owner or agent", async () => {
    const { relembra, note } = openRendering();
    await note("owner", "Pinned by the owner at agent trust.", { pinned: true, trust: "agent" });
    await note("agent", "Newer and unpinned.");

    const { memories } = parseRendering((await relembra.wake("reader")).text, "wake");

    expect(memories.map((m) => m.id)).toEqual(["m-1", "m-2"]);
  });

  test("wake reads every readable scope, an explicit scope narrows it, and an unreadable one is refused", async () => {
    const { relembra, note } = openRendering();
    await note("agent", "In the example repo.");
    await note("agent", "In the other repo.", { scope: OTHER_SCOPE });

    const ids = async (user: "both" | "reader" | "outsider", scope?: string) =>
      parseRendering(
        (await relembra.wake(user, scope === undefined ? {} : { scope })).text,
        "wake",
      ).memories.map((m) => m.id);

    expect(await ids("both")).toEqual(["m-2", "m-1"]);
    expect(await ids("both", SCOPE)).toEqual(["m-1"]);
    expect(await ids("reader")).toEqual(["m-1"]);
    expect(await ids("outsider")).toEqual(["m-2"]);
    await expect(relembra.wake("reader", { scope: OTHER_SCOPE })).rejects.toBeInstanceOf(
      ScopeDeniedError,
    );
    await expect(relembra.wake("reader", { scope: OTHER_SCOPE })).rejects.toMatchObject({
      access: "read",
    });
  });

  test("a principal with nothing to read gets an empty frame", async () => {
    const { relembra, note } = openRendering();
    await note("agent", "Only in the example repo.");

    const wake = await relembra.wake("outsider");

    expect(wake).toEqual({ text: "<wake>\n</wake>", memoryIds: [] });
  });

  test("the same store gives the same bytes, whatever order the store returns memories in", async () => {
    const { store, relembra, note } = openRendering();
    await note("owner", "Pinned rule.", { pinned: true, trust: "owner" });
    for (let i = 1; i <= 5; i++) await note("agent", `Fact ${i}.`);
    const first = await relembra.wake("reader");

    const reversing: Store = {
      transaction: (work) => store.transaction(work),
      recall: (query) => store.recall(query),
      liveMemories: async (query) => [...(await store.liveMemories(query))].reverse(),
      erasures: () => store.erasures(),
      settlements: () => store.settlements(),
      pendingErasures: (query) => store.pendingErasures(query),
      pendingErasureCount: () => store.pendingErasureCount(),
      recordExposure: (exposure) => store.recordExposure(exposure),
      events: (query) => store.events(query),
      findByTerms: (query) => store.findByTerms(query),
    };
    const again = await openRendering({ store: reversing }).relembra.wake("reader");

    expect(again.text).toBe(first.text);
    expect(await relembra.wake("reader")).toEqual(first);
  });

  test("a store with no memories still renders the frame", async () => {
    const { relembra } = openRendering({ store: createMemoryStore() });

    expect((await relembra.wake("reader")).text).toBe("<wake>\n</wake>");
  });
});

describe("wakeCandidates fast path parity", () => {
  test("matches full-scan wake with pinned, summaries, old covered sources, untrusted flood, multi-scope, and out-of-order seq", async () => {
    const dir = tempDir();
    const dbPath = join(dir.path, "store", "relembra.db");
    const store = openSqliteStore({ path: dbPath });
    try {
      let tick = 0;
      const principal = {
        id: "owner",
        readable: [SCOPE, OTHER_SCOPE],
        writable: [SCOPE, OTHER_SCOPE],
        promotable: [],
        pinnable: [SCOPE, OTHER_SCOPE],
        owned: [SCOPE, OTHER_SCOPE],
        trustCeiling: "owner" as const,
      };
      const relembra = createRelembra({
        store,
        policy: () => principal,
        clock: { now: () => ++tick },
      });
      const first = await relembra.note(
        {},
        { scope: SCOPE, text: "Oldest covered fact.", provenance },
      );
      const second = await relembra.note(
        {},
        {
          scope: SCOPE,
          text: "Early pinned rule.",
          pinned: true,
          provenance: { ...provenance, trust: "owner" },
        },
      );
      await relembra.submitSummary(
        {},
        {
          scope: SCOPE,
          sources: [{ memoryId: first.id, revision: 1 }],
          text: "Summary of old fact.",
          provenance,
        },
      );
      for (let i = 1; i <= 90; i++) {
        await relembra.note(
          {},
          {
            scope: i % 3 === 0 ? OTHER_SCOPE : SCOPE,
            text: `Fact ${i}`,
            provenance: { ...provenance, trust: i > 70 ? "untrusted" : "agent" },
          },
        );
      }
      // Update the earliest memory's seq out of position order via putMemory.
      await store.transaction((tx) =>
        tx.putMemory({ ...first, seq: 999, revision: { ...first.revision, number: 2 } }),
      );
      const fallbackStore: Store = {
        transaction: (work) => store.transaction(work),
        recall: (q) => store.recall(q),
        liveMemories: (q) => store.liveMemories(q),
        findByTerms: (q) => store.findByTerms(q),
        erasures: () => store.erasures(),
        settlements: () => store.settlements(),
        pendingErasures: (q) => store.pendingErasures(q),
        pendingErasureCount: () => store.pendingErasureCount(),
        recordExposure: (e) => store.recordExposure(e),
        events: (q) => store.events(q),
      };
      const fallback = createRelembra({ store: fallbackStore, policy: () => principal });

      for (const budgetBytes of [250, 900, 9_500]) {
        expect(await relembra.wake({}, { budgetBytes })).toEqual(
          await fallback.wake({}, { budgetBytes }),
        );
        expect(await relembra.wake({}, { scope: SCOPE, budgetBytes })).toEqual(
          await fallback.wake({}, { scope: SCOPE, budgetBytes }),
        );
      }
      expect(second.pinned).toBe(true);

      // Corrupt metadata beyond budget is still refused with TypeError.
      await store.close();
      const raw = new DatabaseSync(dbPath);
      raw.prepare("UPDATE memories SET revision_number = 0 WHERE id = ?").run(first.id);
      raw.close();
      const reopened = openSqliteStore({ path: dbPath });
      try {
        const broken = createRelembra({ store: reopened, policy: () => principal });
        await expect(broken.wake({}, { budgetBytes: 250 })).rejects.toThrow(TypeError);
      } finally {
        await reopened.close();
      }
    } finally {
      dir.remove();
    }
  });

  test("SQLite wake catches NUL-containing overlong IDs outside the candidate window (M3) and keeps fast path with one untrusted newest note (M5)", async () => {
    const dir = tempDir();
    const dbPath = join(dir.path, "store", "relembra.db");
    const store = openSqliteStore({ path: dbPath });
    try {
      let tick = 0;
      const principal = {
        id: "owner",
        readable: [SCOPE],
        writable: [SCOPE],
        promotable: [],
        owned: [SCOPE],
      };
      const relembra = createRelembra({
        store,
        policy: () => principal,
        clock: { now: () => ++tick },
      });
      const oldest = await relembra.note({}, { scope: SCOPE, text: "Oldest note.", provenance });
      for (let i = 1; i <= 80; i++) {
        await relembra.note({}, { scope: SCOPE, text: `Trusted fact ${i}.`, provenance });
      }
      await relembra.note(
        {},
        {
          scope: SCOPE,
          text: "Single untrusted newest note.",
          provenance: { ...provenance, trust: "untrusted" },
        },
      );
      // M5: 320-byte budget has maxEntries = 20; 1 untrusted newest note must NOT force full-scan fallback.
      const candidates = await store.wakeCandidates?.({ scopes: [SCOPE], maxEntries: 20 });
      expect(candidates).toBeDefined();
      const fallbackStore: Store = {
        transaction: (work) => store.transaction(work),
        recall: (q) => store.recall(q),
        liveMemories: (q) => store.liveMemories(q),
        findByTerms: (q) => store.findByTerms(q),
        erasures: () => store.erasures(),
        settlements: () => store.settlements(),
        pendingErasures: (q) => store.pendingErasures(q),
        pendingErasureCount: () => store.pendingErasureCount(),
        recordExposure: (e) => store.recordExposure(e),
        events: (q) => store.events(q),
      };
      const fallback = createRelembra({ store: fallbackStore, policy: () => principal });
      expect(await relembra.wake({}, { budgetBytes: 320 })).toEqual(
        await fallback.wake({}, { budgetBytes: 320 }),
      );

      // M3: NUL-containing >128B id on an older row outside the candidate window still throws TypeError.
      await store.close();
      const raw = new DatabaseSync(dbPath);
      raw
        .prepare("UPDATE memories SET id = ? WHERE id = ?")
        .run(`a\0${"x".repeat(130)}`, oldest.id);
      raw.close();
      const reopened = openSqliteStore({ path: dbPath });
      try {
        const broken = createRelembra({ store: reopened, policy: () => principal });
        await expect(broken.wake({}, { budgetBytes: 320 })).rejects.toThrow(TypeError);
      } finally {
        await reopened.close();
      }
    } finally {
      await store.close().catch(() => {});
      dir.remove();
    }
  });
});
