import { describe, expect, test } from "bun:test";
import { runChangedDecisionEval } from "../eval/changed-decisions.js";

describe("bilingual changed-decision benchmark (24 pairs: 12 en + 12 pt-BR)", () => {
  test("explicit supersede is 24/24 new-first with 0 stale; unsignaled metrics reported", async () => {
    const metrics = await runChangedDecisionEval();
    console.log("changed-decisions metrics:", JSON.stringify(metrics));
    expect(metrics.pairs).toBe(24);
    expect(metrics.explicitSupersede.newFirst).toBe(24);
    expect(metrics.explicitSupersede.oldServed).toBe(0);
    // Unsignaled save-again keeps both live (no silent auto-supersede), and newest seq wins ties.
    expect(metrics.unsignaledSaveAgain.oldAlsoReturned).toBe(24);
    // Measured baseline on the 24-pair corpus: 18 new-first, 15 audit overlap leads (Jaccard >= 0.6).
    expect(metrics.unsignaledSaveAgain.newFirst).toBeGreaterThanOrEqual(15);
    expect(metrics.unsignaledSaveAgain.auditOverlapDetected).toBeGreaterThanOrEqual(15);
  });
});
