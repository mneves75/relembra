import { describe, expect, test } from "bun:test";
import { auditMemories, formatAuditMarkdown } from "../src/audit.js";
import type { Memory, StoredMemory } from "../src/model.js";

function mem(id: string, text: string, overrides: Partial<Memory> = {}): Memory {
  return {
    id,
    scope: "proj/a",
    seq: 1,
    pinned: false,
    notedAt: 1_700_000_000_000,
    revision: {
      number: 1,
      text,
      at: 1_700_000_000_000,
      provenance: {
        agent: "a",
        harness: "h",
        model: "m",
        host: "local",
        trust: "agent",
        opId: `op-${id}`,
      },
    },
    status: "live",
    ...overrides,
  };
}

describe("auditMemories (deterministic read-only hygiene)", () => {
  test("detects supersession cycles, missing/inactive terminals, stale summaries, overlap leads, and bilingual one-time notes", () => {
    const records: StoredMemory[] = [
      mem("c1", "cycle one", { status: "superseded", supersededBy: "c2" }),
      mem("c2", "cycle two", { status: "superseded", supersededBy: "c1" }),
      mem("miss", "missing target", { status: "superseded", supersededBy: "nope" }),
      mem("ret-src", "old retracted", { status: "retracted" }),
      mem("to-ret", "points to retracted", { status: "superseded", supersededBy: "ret-src" }),
      { id: "red-src", scope: "proj/a", seq: 2, status: "redacted" },
      mem("to-red", "points to redacted", { status: "superseded", supersededBy: "red-src" }),
      mem("sum1", "summary over redacted", {
        sources: [{ memoryId: "red-src", revision: 1 }],
      }),
      mem("dup1", "Billing service stores invoice totals in Postgres database."),
      mem("dup2", "Billing service stores invoice totals in Postgres cluster."),
      mem("one-en", "Yes, merged PR #42 as requested"),
      mem("one-pt", "Ok, pode fazer o merge do PR #19"),
      mem("owner-ok", "Merged PRs require two approvals.", {
        revision: {
          number: 1,
          text: "Merged PRs require two approvals.",
          at: 1_700_000_000_000,
          provenance: {
            agent: "a",
            harness: "h",
            model: "m",
            host: "local",
            trust: "owner",
            opId: "op-owner",
          },
        },
      }),
    ];

    const report = auditMemories(records, ["proj/a"], { work: 1, carriers: 2 });
    expect(report.supersessionIssues.map((i) => `${i.memoryId}:${i.kind}`).sort()).toEqual([
      "c1:cycle",
      "c2:cycle",
      "miss:missing-target",
      "to-red:redacted-target",
      "to-ret:retracted-target",
    ]);
    expect(report.staleSummaries).toHaveLength(1);
    expect(report.staleSummaries[0]?.reason).toBe("redacted");
    expect(report.pendingErasures).toEqual({ work: 1, carriers: 2 });
    expect(
      report.overlapLeads.some((l) => l.memoryIds[0] === "dup1" && l.memoryIds[1] === "dup2"),
    ).toBe(true);
    expect(report.possibleOneTime.map((p) => `${p.memoryId}:${p.rule}`).sort()).toEqual([
      "one-en:en-one-time",
      "one-pt:pt-one-time",
    ]);

    const md = formatAuditMarkdown(report);
    expect(md).toContain("# relembra audit");
    expect(md).toContain("similarity is not contradiction");
  });
});
