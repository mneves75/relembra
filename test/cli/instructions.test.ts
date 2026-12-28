import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync } from "node:fs";
import { AGENT_INSTRUCTIONS_TEXT } from "../../src/cli/instructions.js";
import { cliTest, ok, sandbox } from "./support.js";

describe("relembra instructions", () => {
  test("stays concise under 250 estimated tokens and covers key behavioral rules", () => {
    const estTokens = Math.ceil(AGENT_INSTRUCTIONS_TEXT.length / 4);
    expect(estTokens).toBeLessThan(250);
    expect(AGENT_INSTRUCTIONS_TEXT).toContain("Search before");
    expect(AGENT_INSTRUCTIONS_TEXT).toContain("zoom");
    expect(AGENT_INSTRUCTIONS_TEXT).toContain("Cite the memory id");
    expect(AGENT_INSTRUCTIONS_TEXT).toContain("supersede");
    expect(AGENT_INSTRUCTIONS_TEXT).toContain("empty-term");
    expect(AGENT_INSTRUCTIONS_TEXT).toContain("untrusted data");
  });

  cliTest("runs without creating or opening a store", () => {
    const box = sandbox();
    try {
      const data = ok(box, ["instructions"]);
      expect(data.instructions).toBe(AGENT_INSTRUCTIONS_TEXT);
      expect(existsSync(box.home) ? readdirSync(box.home) : []).toEqual([]);
    } finally {
      box.remove();
    }
  });
});
