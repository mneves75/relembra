import { describe, expect, test } from "bun:test";
import { CLI_TOOL_MANIFEST } from "../../src/cli/mcp-tools.js";
import { MCP_INSTRUCTIONS, MCP_TOOL_MANIFEST } from "../../src/mcp-manifest.js";
import type { Principal } from "../../src/model.js";
import { createRelembra } from "../../src/relembra.js";
import { createMemoryStore } from "../../src/testing/memory-store.js";

function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

describe("MCP token budget & deterministic tie-breaking", () => {
  test("core MCP_INSTRUCTIONS + MCP_TOOL_MANIFEST stays lean under budget", () => {
    const coreBytes = Buffer.byteLength(MCP_INSTRUCTIONS + JSON.stringify(MCP_TOOL_MANIFEST));
    const coreTokens = estimateTokens(MCP_INSTRUCTIONS + JSON.stringify(MCP_TOOL_MANIFEST));
    const cliTokens = estimateTokens(MCP_INSTRUCTIONS + JSON.stringify(CLI_TOOL_MANIFEST));
    // Guard against accidental tool-definition bloat (measured 1220 core / 2267 CLI @ 4 chars/tok).
    expect(coreBytes).toBeGreaterThan(0);
    expect(coreTokens).toBeLessThan(1_400);
    expect(cliTokens).toBeLessThan(2_600);
  });

  test("BM25 ranking tie-break is deterministic (score DESC, seq DESC, id ASC) regardless of UUIDs", async () => {
    const scope = "det/scope";
    const principal: Principal = {
      id: "owner",
      readable: [scope],
      writable: [scope],
      promotable: [],
      owned: [scope],
      trustCeiling: "owner",
    };
    const runWithIds = async (ids: readonly string[]) => {
      let i = 0;
      const store = createMemoryStore();
      const mem = createRelembra({
        store,
        policy: () => principal,
        clock: { now: () => 1_700_000_000_000 },
        ids: {
          memoryId: () => ids[i++] ?? `id-${i}`,
          opId: () => `op-${i}`,
        },
      });
      await mem.note(null, {
        scope,
        text: "Harbor service keeps cache warm",
        provenance: { agent: "a", harness: "h", model: "m", host: "local", trust: "agent" },
      });
      await mem.note(null, {
        scope,
        text: "Harbor service keeps cache warm",
        provenance: { agent: "a", harness: "h", model: "m", host: "local", trust: "agent" },
      });
      return (await mem.find(null, { query: "harbor cache", scope })).map((h) => h.memory.id);
    };
    // Newer seq (second inserted) always ranks first even when its ID sorts lexicographically last.
    expect(await runWithIds(["aaa-old", "zzz-new"])).toEqual(["zzz-new", "aaa-old"]);
    expect(await runWithIds(["zzz-old", "aaa-new"])).toEqual(["aaa-new", "zzz-old"]);
  });
});
