import { expect, test } from "bun:test";
import { serveMcp } from "../../src/cli/mcp.js";
import { createRelembra } from "../../src/relembra.js";
import { createMemoryStore } from "../../src/testing/index.js";
import {
  initialize,
  legacyRequest,
  parseResponses,
  SUPPORTED_VERSIONS,
} from "../cli/mcp-support.js";
import { forAll } from "./support.js";

test("only the first valid initialize decides whether a pipelined batch is accepted", async () => {
  await forAll("mcp-negotiated-batch", 100, async (rng) => {
    const requested = rng.pick([...SUPPORTED_VERSIONS, rng.word()]);
    const version = SUPPORTED_VERSIONS.slice(1).find((v) => v === requested) ?? "2025-11-25";
    const accepts = version === "2025-03-26";
    const ids = Array.from({ length: rng.between(1, 10) }, (_, i) => i);
    const lines = [
      initialize("bad", rng.pick([42, null, false])),
      initialize("first", requested),
      initialize("again", accepts ? "2025-11-25" : "2025-03-26"),
      `[${ids.map((id) => legacyRequest(id, "ping")).join(",")}]`,
      legacyRequest("after", "ping"),
    ];
    const input = Buffer.from(`${lines.join("\n")}\n`);
    async function* chunks() {
      const cut = rng.between(1, input.length);
      yield input.subarray(0, cut);
      yield input.subarray(cut);
    }
    let stdout = "";
    await serveMcp(
      chunks(),
      {
        write: async (line) => {
          stdout += line;
        },
        log: (line) => {
          throw new Error(line);
        },
      },
      {
        relembra: createRelembra<null>({
          store: createMemoryStore(),
          policy: () => {
            throw new Error("no tool was requested");
          },
        }),
        scope: "test",
        provenance: { agent: "a", harness: "mcp", model: "m", host: "h" },
        carrier: { id: "test", kind: "mcp" },
      },
    );
    const answers = parseResponses(stdout, {
      legacyIds: ["first", "after", ...ids],
      batchLines: accepts ? [3] : [],
    });
    expect(answers.map((a) => a.id)).toEqual([
      "bad",
      "first",
      "again",
      ...(accepts ? ids : [undefined]),
      "after",
    ]);
    expect(answers[0]?.error?.code).toBe(-32602);
    expect(answers[1]?.result.protocolVersion).toBe(version);
    expect(answers[2]?.error?.code).toBe(-32600);
    if (!accepts) expect(answers[3]?.error?.code).toBe(-32600);
    for (const answer of answers.slice(accepts ? 3 : 4)) expect(answer.result).toEqual({});
  });
});
