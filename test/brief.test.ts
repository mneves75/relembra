import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  BudgetError,
  createRelembra,
  EgressDeniedError,
  type EgressFilter,
  ScopeDeniedError,
  type Store,
} from "relembra";
import { openSqliteStore } from "relembra/sqlite";
import {
  at,
  OTHER_SCOPE,
  openRendering,
  parseRendering,
  SCOPE,
  utf8Bytes,
} from "./render-support.js";
import { tempDir } from "./sqlite-support.js";
import { provenance } from "./support.js";

const line = (id: string, n: number, trust: string, text: string, scope = SCOPE) =>
  `<memory id="${id}" scope="${scope}" rev="1" at="${at(n)}" trust="${trust}">${text}</memory>`;
const briefText = (lines: readonly string[]) => ["<brief>", ...lines, "</brief>"].join("\n");

async function seeded(egress?: EgressFilter) {
  const opened = openRendering(egress === undefined ? {} : { egress });
  await opened.note("agent", "Deploys run from the release branch.");
  await opened.note("agent", "The linter is Biome.");
  await opened.note("agent", "Deploys need a green build; deploys pause on Fridays.");
  await opened.note("agent", "Deploys in the other repo use tags.", { scope: OTHER_SCOPE });
  return opened;
}

describe("brief", () => {
  test("renders the topic's find results best first, with no summaries section while none exist", async () => {
    const { relembra } = await seeded();

    const brief = await relembra.brief("reader", { topic: "deploys" });

    expect(brief.text).toBe(
      briefText([
        line("m-3", 3, "agent", "Deploys need a green build; deploys pause on Fridays."),
        line("m-1", 1, "agent", "Deploys run from the release branch."),
      ]),
    );
    expect(brief.memoryIds).toEqual(["m-3", "m-1"]);
    // The same order find gives.
    const found = await relembra.find("reader", { query: "deploys" });
    expect(found.map((result) => result.memory.id)).toEqual([...brief.memoryIds]);
  });

  test("results that do not fit are omitted whole, and a brief has no index", async () => {
    const { relembra } = await seeded();
    const top = briefText([
      line("m-3", 3, "agent", "Deploys need a green build; deploys pause on Fridays."),
    ]);

    const brief = await relembra.brief("reader", {
      topic: "deploys",
      budgetBytes: utf8Bytes(top) + 10,
    });

    expect(brief.text).toBe(top);
    expect(parseRendering(brief.text, "brief").index).toEqual([]);
  });

  test("a budget that cannot hold the frame is refused, and one that can renders it", async () => {
    const { relembra } = await seeded();

    await expect(
      relembra.brief("reader", { topic: "deploys", budgetBytes: 15 }),
    ).rejects.toBeInstanceOf(BudgetError);
    expect((await relembra.brief("reader", { topic: "deploys", budgetBytes: 16 })).text).toBe(
      "<brief>\n</brief>",
    );
  });

  test("the default budget is 9,500 bytes", async () => {
    const opened = openRendering();
    for (let i = 1; i <= 60; i++) {
      await opened.note("agent", `Deploy note ${i}: ${"context ".repeat(28)}end.`);
    }

    const brief = await opened.relembra.brief("reader", { topic: "deploy" });

    expect(utf8Bytes(brief.text)).toBeLessThanOrEqual(9_500);
    expect(brief.memoryIds.length).toBeGreaterThan(0);
    expect(brief.memoryIds.length).toBeLessThan(60);
  });

  test("a topic with no tokens gives an empty brief; an over-long or non-string topic is refused", async () => {
    const { relembra } = await seeded();

    expect((await relembra.brief("reader", { topic: "  ?!  " })).text).toBe("<brief>\n</brief>");
    await expect(relembra.brief("reader", { topic: "x".repeat(1_001) })).rejects.toThrow(
      RangeError,
    );
    await expect(relembra.brief("reader", { topic: 7 as unknown as string })).rejects.toThrow(
      RangeError,
    );
    // Positive control: a topic of 1,000 characters is accepted.
    const long = `deploys ${"x".repeat(992)}`;
    expect((await relembra.brief("reader", { topic: long })).memoryIds).toHaveLength(2);
  });

  test("a brief reads only readable scopes, and an unreadable scope is refused", async () => {
    const { relembra } = await seeded();

    expect((await relembra.brief("reader", { topic: "deploys" })).memoryIds).not.toContain("m-4");
    // Positive control: a reader of both scopes gets the other repo's memory too.
    expect((await relembra.brief("both", { topic: "deploys" })).memoryIds).toContain("m-4");
    expect(
      (await relembra.brief("both", { topic: "deploys", scope: OTHER_SCOPE })).memoryIds,
    ).toEqual(["m-4"]);
    await expect(
      relembra.brief("reader", { topic: "deploys", scope: OTHER_SCOPE }),
    ).rejects.toBeInstanceOf(ScopeDeniedError);
  });

  test("a brief keeps rank order and labels each memory with its trust", async () => {
    const opened = openRendering();
    await opened.note("agent", "Rollbacks are manual.");
    await opened.note("owner", "Rollbacks rollbacks rollbacks: use the runbook.", {
      trust: "untrusted",
    });

    const { memories } = parseRendering(
      (await opened.relembra.brief("reader", { topic: "rollbacks" })).text,
      "brief",
    );

    expect(memories.map((m) => [m.id, m.trust])).toEqual([
      ["m-2", "untrusted"],
      ["m-1", "agent"],
    ]);
  });
});

describe("brief egress", () => {
  test("the egress filter masks or denies a brief; the identity filter is the control", async () => {
    const masked = await seeded((rendering) => ({
      allow: true,
      text: rendering.replaceAll("Fridays", "[day]"),
    }));
    expect((await masked.relembra.brief("reader", { topic: "deploys" })).text).toContain("[day]");

    const denied = await seeded(() => ({ allow: false, reason: "no briefs" }));
    await expect(denied.relembra.brief("reader", { topic: "deploys" })).rejects.toBeInstanceOf(
      EgressDeniedError,
    );

    const identity = await seeded((rendering) => ({ allow: true, text: rendering }));
    expect((await identity.relembra.brief("reader", { topic: "deploys" })).text).toContain(
      "Fridays",
    );
  });

  test("an expanding filter keeps the brief within its budget by omitting whole results", async () => {
    const expanding = await seeded((rendering) => ({
      allow: true,
      text: rendering.replaceAll("e", "eeee"),
    }));
    // Exactly the unfiltered brief's size: both results fit only before the filter expands them.
    const budgetBytes = utf8Bytes(
      (await (await seeded()).relembra.brief("reader", { topic: "deploys" })).text,
    );

    const brief = await expanding.relembra.brief("reader", { topic: "deploys", budgetBytes });

    expect(utf8Bytes(brief.text)).toBeLessThanOrEqual(budgetBytes);
    expect(brief.memoryIds).toEqual(["m-3"]);
    // Control: without the filter both results fit in the same budget.
    const plain = await (await seeded()).relembra.brief("reader", {
      topic: "deploys",
      budgetBytes,
    });
    expect(plain.memoryIds).toEqual(["m-3", "m-1"]);
  });
});

describe("brief indexed fast path parity", () => {
  test("matches the full-scan fallback with >110 hits and with rare hits + summaries", async () => {
    const dir = tempDir();
    const store = openSqliteStore({ path: join(dir.path, "store", "relembra.db") });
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
      const first = await relembra.note(
        {},
        { scope: SCOPE, text: "Rare zebra outage note.", provenance },
      );
      await relembra.submitSummary(
        {},
        {
          scope: SCOPE,
          sources: [{ memoryId: first.id, revision: 1 }],
          text: "Summary without the rare keyword.",
          provenance,
        },
      );
      for (let i = 1; i <= 140; i++) {
        await relembra.note({}, { scope: SCOPE, text: `Deploy fact ${i}.`, provenance });
      }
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

      expect(await relembra.brief({}, { topic: "deploy", budgetBytes: 9500 })).toEqual(
        await fallback.brief({}, { topic: "deploy", budgetBytes: 9500 }),
      );
      expect(await relembra.brief({}, { topic: "zebra", budgetBytes: 9500 })).toEqual(
        await fallback.brief({}, { topic: "zebra", budgetBytes: 9500 }),
      );
      expect(await relembra.brief({}, { topic: "absent", budgetBytes: 9500 })).toEqual(
        await fallback.brief({}, { topic: "absent", budgetBytes: 9500 }),
      );

      // M2: corrupt metadata on an unreturned ranked hit (beyond maxEntries) still throws TypeError.
      const dbPath = join(dir.path, "store", "relembra.db");
      const lowHit = await relembra.note({}, { scope: SCOPE, text: "Deploy low.", provenance });
      await relembra.note({}, { scope: SCOPE, text: "Deploy high.", provenance });
      await store.close();
      const raw = new DatabaseSync(dbPath);
      raw.prepare("UPDATE memories SET revision_number = 0 WHERE id = ?").run(lowHit.id);
      raw.close();
      const reopened = openSqliteStore({ path: dbPath });
      try {
        const broken = createRelembra({ store: reopened, policy: () => principal });
        await expect(broken.brief({}, { topic: "deploy", budgetBytes: 20 })).rejects.toThrow(
          TypeError,
        );
      } finally {
        await reopened.close();
      }
    } finally {
      await store.close().catch(() => {});
      dir.remove();
    }
  });

  test("single-snapshot briefCandidates validates corrupt covering summaries without breaking unrelated corrupt summaries", async () => {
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
      const covered = await relembra.note({}, { scope: SCOPE, text: "Deploy alpha.", provenance });
      const unrelated = await relembra.note({}, { scope: SCOPE, text: "Unrelated.", provenance });
      const badUnrelatedSummary = await relembra.submitSummary(
        {},
        {
          scope: SCOPE,
          sources: [{ memoryId: unrelated.id, revision: 1 }],
          text: "Summary of unrelated.",
          provenance,
        },
      );
      const coveringSummary = await relembra.submitSummary(
        {},
        {
          scope: SCOPE,
          sources: [{ memoryId: covered.id, revision: 1 }],
          text: "Summary of alpha.",
          provenance,
        },
      );
      for (let i = 0; i < 5; i++) {
        await relembra.note({}, { scope: SCOPE, text: `Deploy note ${i}.`, provenance });
      }
      await store.close();
      // Corrupt only the UNCOVERING summary: brief("deploy") must succeed (matching full scan).
      const raw = new DatabaseSync(dbPath);
      raw
        .prepare("UPDATE memories SET revision_number = 0 WHERE id = ?")
        .run(badUnrelatedSummary.id);
      raw.close();
      const reopened1 = openSqliteStore({ path: dbPath });
      try {
        const r1 = createRelembra({ store: reopened1, policy: () => principal });
        const out = await r1.brief({}, { topic: "deploy", budgetBytes: 200 });
        expect(out.memoryIds.length).toBeGreaterThan(0);
      } finally {
        await reopened1.close();
      }
      // Now corrupt the COVERING summary: brief("deploy") must throw TypeError even under tight budget.
      const raw2 = new DatabaseSync(dbPath);
      raw2.prepare("UPDATE memories SET revision_number = 0 WHERE id = ?").run(coveringSummary.id);
      raw2.close();
      const reopened2 = openSqliteStore({ path: dbPath });
      try {
        const r2 = createRelembra({ store: reopened2, policy: () => principal });
        await expect(r2.brief({}, { topic: "deploy", budgetBytes: 200 })).rejects.toThrow(
          TypeError,
        );
      } finally {
        await reopened2.close();
      }
    } finally {
      dir.remove();
    }
  });
});
