/**
 * The MCP server in process, over the memory store, for what the binary cannot show: every
 * rendering tool (find, brief, wake) goes through the host's egress filter and is measured after
 * it, and a denying filter is a tool refusal.
 */

import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { MAX_PENDING_REQUESTS, type McpHost, OVERLOADED, serveMcp } from "../src/cli/mcp.js";
import { CLI_TOOL_MANIFEST } from "../src/cli/mcp-tools.js";
import {
  listMcpTools,
  MCP_DEFAULT_BUDGET_BYTES,
  MCP_INSTRUCTIONS,
  MCP_MAX_FIND_LIMIT,
  MCP_SUPPORTED_VERSIONS,
  MCP_TOOL_MANIFEST,
} from "../src/mcp-manifest.js";
import type { Principal } from "../src/model.js";
import type { Carrier, EgressFilter, Exposure, Store } from "../src/ports.js";
import { createRelembra, MAX_FIND_LIMIT, type Relembra } from "../src/relembra.js";
import { DEFAULT_BUDGET_BYTES } from "../src/render.js";
import { createMemoryStore } from "../src/testing/index.js";
import {
  call,
  initialize,
  legacyRequest,
  parseResponses,
  type Response,
  request,
  toolText,
} from "./cli/mcp-support.js";

describe("response parsing only permits explicitly expected legacy results and batch lines", () => {
  const legacy = { jsonrpc: "2.0", id: "legacy", result: {} } as const;
  const modern = { jsonrpc: "2.0", id: "modern", result: { resultType: "complete" } } as const;
  const line = (value: unknown) => `${JSON.stringify(value)}\n`;

  test("legacy results require their own id opt-in; modern responses remain strict in mixed output", () => {
    expect(() => parseResponses(line(legacy))).toThrow();
    expect(parseResponses(line(legacy), { legacyIds: ["legacy"] })).toEqual([legacy]);
    expect(parseResponses(line(legacy) + line(modern), { legacyIds: ["legacy"] })).toEqual([
      legacy,
      modern,
    ]);
    expect(() =>
      parseResponses(line({ ...modern, result: {} }), { legacyIds: ["legacy"] }),
    ).toThrow();
    expect(parseResponses(line(modern), { legacyIds: ["legacy"] })).toEqual([modern]);
  });

  test("batches require their exact line opt-in and each element still has its era checked", () => {
    const stdout = line([legacy, modern]);
    expect(() => parseResponses(stdout, { legacyIds: ["legacy"] })).toThrow();
    expect(parseResponses(stdout, { legacyIds: ["legacy"], batchLines: [0] })).toEqual([
      legacy,
      modern,
    ]);
    expect(() =>
      parseResponses(line([legacy, { ...modern, result: {} }]), {
        legacyIds: ["legacy"],
        batchLines: [0],
      }),
    ).toThrow();
    expect(() => parseResponses(line(modern), { batchLines: [0] })).toThrow();
    expect(() => parseResponses(line([]), { batchLines: [0] })).toThrow();
    expect(() => parseResponses(line([modern]) + line([modern]), { batchLines: [0] })).toThrow();
    expect(parseResponses(line(modern) + line([modern]), { batchLines: [1] })).toEqual([
      modern,
      modern,
    ]);
  });

  test("legacy opt-in still rejects modern result metadata and malformed envelopes", () => {
    const expected = { legacyIds: ["legacy"], batchLines: [0] };
    for (const field of ["resultType", "_meta", "ttlMs", "cacheScope"]) {
      expect(() =>
        parseResponses(line([{ ...legacy, result: { [field]: "unexpected" } }]), expected),
      ).toThrow();
    }
    for (const value of [
      null,
      7,
      { ...legacy, jsonrpc: "1.0" },
      { ...legacy, method: "ping" },
      { ...legacy, error: { code: -32600, message: "Invalid request" } },
    ]) {
      expect(() => parseResponses(line([value]), expected)).toThrow();
    }
    expect(parseResponses(line([legacy]), expected)).toEqual([legacy]);
  });
});

const SCOPE = "test/mcp";
const principal: Principal = {
  id: "uid-1",
  readable: [SCOPE],
  writable: [SCOPE],
  promotable: [],
  pinnable: [SCOPE],
  owned: [SCOPE],
  trustCeiling: "agent",
};

const CARRIER: Carrier = { id: "mcp:test-process", kind: "mcp" };

function host(egress: EgressFilter, store: Store = createMemoryStore()): McpHost {
  return {
    relembra: createRelembra<null>({ store, policy: () => principal, egress }),
    scope: SCOPE,
    provenance: { agent: "a", harness: "mcp", model: "m", host: "h" },
    carrier: CARRIER,
  };
}

async function session(target: McpHost, ...messages: string[]): Promise<Response[]> {
  const encoder = new TextEncoder();
  async function* input() {
    for (const message of messages) yield encoder.encode(`${message}\n`);
  }
  let stdout = "";
  const logs: string[] = [];
  await serveMcp(
    input(),
    {
      write: async (line) => {
        stdout += line;
      },
      log: (message) => logs.push(message),
    },
    target,
  );
  return parseResponses(stdout);
}

const byId = (responses: readonly Response[], id: string | number) =>
  responses.find((response) => response.id === id) as Response;

const masking: EgressFilter = (text) => ({
  allow: true,
  text: text.replaceAll("hunter", "[masked]"),
});

describe("find, brief and wake leave through the host's egress filter", () => {
  test("a masking filter applies to every rendering tool; the identity filter is the control", async () => {
    for (const [filter, expected] of [
      [masking, "[masked]"],
      [((text) => ({ allow: true, text })) as EgressFilter, "hunter"],
    ] as const) {
      const responses = await session(
        host(filter),
        call(1, "note", { text: "the guard dog is named hunter" }),
        call(2, "find", { query: "guard dog" }),
        call(3, "brief", { topic: "guard dog" }),
        call(4, "wake"),
      );
      for (const id of [2, 3, 4]) {
        const text = toolText(byId(responses, id));
        expect(text).toContain(expected);
        if (expected !== "hunter") expect(text).not.toContain("hunter");
      }
    }
  });

  test("an expanding filter is measured after filtering: whole entries go, the budget holds", async () => {
    const expanding: EgressFilter = (text) => ({ allow: true, text: text.replaceAll("x", "xxxx") });
    const notes = Array.from({ length: 6 }, (_, i) =>
      call(`n${i}`, "note", { text: `lantern ${i} ${"x".repeat(60)}` }),
    );
    const budget = 600;
    const responses = await session(
      host(expanding),
      ...notes,
      call("f", "find", { query: "lantern", budget }),
      call("b", "brief", { topic: "lantern", budget }),
      call("w", "wake", { budget }),
    );
    for (const id of ["f", "b", "w"]) {
      const text = toolText(byId(responses, id));
      expect(new TextEncoder().encode(text).length).toBeLessThanOrEqual(budget);
      expect(text.split("\n").length).toBeGreaterThan(2);
      expect(text.split("\n").length).toBeLessThan(8);
    }
  });

  test("a denying filter is a tool refusal that names no text", async () => {
    const deny: EgressFilter = () => ({ allow: false, reason: "policy says hunter" });
    const responses = await session(
      host(deny),
      call(1, "note", { text: "hunter" }),
      call(2, "find", { query: "hunter" }),
      call(3, "wake"),
    );
    for (const id of [2, 3]) {
      const response = byId(responses, id);
      expect(response.result.isError).toBe(true);
      expect(toolText(response)).toBe("refused: egress-denied");
    }
    expect(byId(responses, 1).result.isError).toBe(false);
  });
});

describe("find, brief and wake record what the client received under the server's carrier", () => {
  const allow: EgressFilter = (text) => ({ allow: true, text });

  test("each rendering tool records exactly the memories in its text", async () => {
    const base = createMemoryStore();
    const calls: Exposure[] = [];
    const store: Store = {
      ...base,
      recordExposure(exposure) {
        calls.push(exposure);
        return base.recordExposure(exposure);
      },
    };
    const responses = await session(
      host(allow, store),
      call(1, "note", { text: "the lantern is in the shed" }),
      call(2, "note", { text: "the ladder is in the barn" }),
      call(3, "find", { query: "lantern" }),
      call(4, "brief", { topic: "ladder" }),
      call(5, "wake"),
      call(6, "find", { query: "nothing matches this" }),
    );
    const lantern = byId(responses, 1).result.structuredContent.memoryId as string;
    const ladder = byId(responses, 2).result.structuredContent.memoryId as string;
    expect(toolText(byId(responses, 3))).toContain("lantern");

    expect(calls.map(({ carrier, memoryIds }) => ({ carrier, memoryIds }))).toEqual([
      { carrier: CARRIER, memoryIds: [lantern] },
      { carrier: CARRIER, memoryIds: [ladder] },
      { carrier: CARRIER, memoryIds: [lantern, ladder].sort() },
    ]);
  });

  test("a denied rendering records nothing; a rendering that cannot be recorded is an internal error", async () => {
    const base = createMemoryStore();
    let recorded = 0;
    const failing: Store = {
      ...base,
      recordExposure: async () => {
        recorded++;
        throw new Error("exposures unavailable");
      },
    };
    const denied = await session(
      host(() => ({ allow: false, reason: "no" }), failing),
      call(1, "note", { text: "the lantern is in the shed" }),
      call(2, "wake"),
    );
    expect(toolText(byId(denied, 2))).toBe("refused: egress-denied");
    expect(recorded).toBe(0);

    const responses = await session(
      host(allow, failing),
      call(3, "wake"),
      call(4, "find", { query: "lantern" }),
    );
    for (const id of [3, 4]) {
      expect(byId(responses, id).error?.code).toBe(-32603);
      expect(JSON.stringify(byId(responses, id))).not.toContain("lantern");
    }
    expect(recorded).toBe(2);
  });

  test("a memory redacted on every try is refused as redacted, naming no text", async () => {
    const base = createMemoryStore();
    const racing: Store = { ...base, recordExposure: async (exposure) => exposure.memoryIds };
    const responses = await session(
      host(allow, racing),
      call(1, "note", { text: "the lantern is in the shed" }),
      call(2, "wake"),
    );
    expect(toolText(byId(responses, 2))).toBe("refused: redacted");
  });
});

/**
 * A host whose first wake waits until `release()`, so every later request stays queued behind it:
 * what is queued and what is refused is then decided by the count alone, not by timing.
 */
function heldHost(): { target: McpHost; release: () => void } {
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let first = true;
  const relembra = {
    async wake() {
      if (first) {
        first = false;
        await gate;
      }
      return { text: "<wake>\n</wake>", memoryIds: [] };
    },
  } as unknown as Relembra<null>;
  return { target: { ...host((text) => ({ allow: true, text })), relembra }, release };
}

const wakes = (ids: readonly number[]) => ids.map((id) => `${call(id, "wake")}\n`).join("");
const range = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => from + i);
const turn = () => new Promise<void>((resolve) => setImmediate(resolve));

describe("the request queue is bounded", () => {
  test("the cap is 64 requests queued or running", () => {
    expect(MAX_PENDING_REQUESTS).toBe(64);
  });

  test("cap + N requests at once while the first is held: N overload errors at once, the rest answered", async () => {
    const { target, release } = heldHost();
    const extra = 5;
    const ids = range(1, MAX_PENDING_REQUESTS + extra + 1);
    let stdout = "";
    let before: Response[] = [];
    async function* input() {
      yield new TextEncoder().encode(wakes(ids));
      // The chunk has been read; the first request is still held, so nothing was answered yet
      // except what was refused without being queued.
      before = parseResponses(stdout);
      release();
    }
    await serveMcp(
      input(),
      {
        write: async (line) => {
          stdout += line;
        },
        log: () => {},
      },
      target,
    );
    expect(before).toHaveLength(extra);
    for (const response of before) {
      expect(response.error?.code).toBe(OVERLOADED);
      expect(response.error?.data).toEqual({ maxPending: MAX_PENDING_REQUESTS });
    }
    expect(before.map((r) => r.id)).toEqual(ids.slice(MAX_PENDING_REQUESTS));
    const after = parseResponses(stdout).slice(extra);
    expect(after.map((r) => r.id)).toEqual(ids.slice(0, MAX_PENDING_REQUESTS));
    for (const response of after) expect(response.result.isError).toBe(false);
  });

  test("control: exactly the cap at once while the first is held is all queued and answered", async () => {
    const { target, release } = heldHost();
    const ids = range(1, MAX_PENDING_REQUESTS + 1);
    let stdout = "";
    let before: Response[] = [];
    async function* input() {
      yield new TextEncoder().encode(wakes(ids));
      before = parseResponses(stdout);
      release();
    }
    await serveMcp(
      input(),
      {
        write: async (line) => {
          stdout += line;
        },
        log: () => {},
      },
      target,
    );
    expect(before).toHaveLength(0);
    expect(parseResponses(stdout).map((r) => r.id)).toEqual(ids);
  });

  test("the cap counts what is pending, not a lifetime: once the queue drains, requests are taken again", async () => {
    const { target, release } = heldHost();
    const ids = range(1, MAX_PENDING_REQUESTS + 2);
    let stdout = "";
    async function* input() {
      yield new TextEncoder().encode(wakes(ids));
      release();
      while (parseResponses(stdout).length < ids.length) await turn();
      yield new TextEncoder().encode(`${request("later", "tools/list")}\n`);
    }
    await serveMcp(
      input(),
      {
        write: async (line) => {
          stdout += line;
        },
        log: () => {},
      },
      target,
    );
    const later = parseResponses(stdout).find((r) => r.id === "later");
    expect(later?.result.tools).toHaveLength(10);
  });

  test("a client that stops reading its responses stops being read: unflushed responses stay at the cap", async () => {
    const { target, release } = heldHost();
    const total = MAX_PENDING_REQUESTS * 2 + 10;
    let pulled = 0;
    let unflushed = 0;
    const flushers: (() => void)[] = [];
    async function* input() {
      for (const id of range(1, total + 1)) {
        pulled++;
        yield new TextEncoder().encode(`${call(id, "wake")}\n`);
      }
    }
    const served = serveMcp(
      input(),
      {
        write: () =>
          new Promise<void>((resolve) => {
            unflushed++;
            flushers.push(() => {
              unflushed--;
              resolve();
            });
          }),
        log: () => {},
      },
      target,
    );
    while (unflushed < MAX_PENDING_REQUESTS) await turn();
    for (let i = 0; i < 20; i++) await turn();
    // 64 requests queued behind the held one, 64 overload errors written and not read: reading
    // waits there, so nothing past them was taken from the input.
    expect(unflushed).toBe(MAX_PENDING_REQUESTS);
    expect(pulled).toBe(MAX_PENDING_REQUESTS * 2);
    release();
    let done = false;
    served.then(() => {
      done = true;
    });
    while (!done) {
      for (const flush of flushers.splice(0)) flush();
      await turn();
    }
    expect(pulled).toBe(total);
    expect(unflushed).toBe(0);
  });

  test("one chunk of many malformed lines leaves no more than the cap unread", async () => {
    const { target } = heldHost();
    const lines = MAX_PENDING_REQUESTS * 3;
    let unflushed = 0;
    const flushers: (() => void)[] = [];
    async function* input() {
      yield new TextEncoder().encode("x\n".repeat(lines));
    }
    const served = serveMcp(
      input(),
      {
        write: () =>
          new Promise<void>((resolve) => {
            unflushed++;
            flushers.push(() => {
              unflushed--;
              resolve();
            });
          }),
        log: () => {},
      },
      target,
    );
    for (let i = 0; i < 20; i++) await turn();
    expect(unflushed).toBe(MAX_PENDING_REQUESTS);
    let done = false;
    let written = 0;
    served.then(() => {
      done = true;
    });
    while (!done) {
      const batch = flushers.splice(0);
      written += batch.length;
      for (const flush of batch) flush();
      await turn();
    }
    expect(written).toBe(lines);
  });
});

/**
 * Lines that arrive while the worker is blocked writing its first answer: a modern discover, then
 * `lines`. Returns every written line, parsed, once the session ends.
 */
async function behindHeldWrite(lines: readonly string[]): Promise<unknown[]> {
  let release = () => {};
  let started = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const writing = new Promise<void>((resolve) => {
    started = resolve;
  });
  const written: unknown[] = [];
  const encoder = new TextEncoder();
  async function* input() {
    yield encoder.encode(`${request("discover", "server/discover")}\n`);
    await writing;
    yield encoder.encode(lines.map((line) => `${line}\n`).join(""));
    release();
  }
  await serveMcp(
    input(),
    {
      write: async (line) => {
        const parsed = JSON.parse(line) as { id?: unknown };
        written.push(parsed);
        if (parsed.id === "discover") {
          started();
          await held;
        }
      },
      log: () => {},
    },
    host((text) => ({ allow: true, text })),
  );
  return written;
}

const pings = (count: number) =>
  `[${range(0, count)
    .map((id) => legacyRequest(id, "ping"))
    .join(",")}]`;

describe("a batch read before negotiation counts against the cap only if it can become valid", () => {
  for (const [label, version] of [
    ["an initialize requesting 2025-11-25", "2025-11-25"],
    [
      "an initialize requesting an unsupported revision (it falls back to 2025-11-25)",
      "1999-01-01",
    ],
  ] as const) {
    test(`${label}: the batch is one -32600 and takes no request slot`, async () => {
      const written = await behindHeldWrite([
        initialize("init", version),
        pings(MAX_PENDING_REQUESTS),
        legacyRequest("after", "ping"),
      ]);
      // biome-ignore lint/suspicious/noExplicitAny: the server's JSON, checked field by field.
      const objects = written.filter((line) => !Array.isArray(line)) as any[];
      expect(written.filter(Array.isArray)).toEqual([]);
      expect(objects.find((r) => r.id === "after")).toMatchObject({ result: {} });
      const refused = objects.filter((r) => r.error?.code === -32600);
      expect(refused).toHaveLength(1);
      // The batch line's single refusal carries no id.
      expect(refused[0].id).toBeUndefined();
    });
  }

  test("an initialize refused for its protocolVersion does not decide; the next one queued does", async () => {
    const written = await behindHeldWrite([
      legacyRequest("bad", "initialize", { protocolVersion: 42 }),
      initialize("init", "2025-03-26"),
      pings(3),
    ]);
    // biome-ignore lint/suspicious/noExplicitAny: the server's JSON, checked field by field.
    const objects = written.filter((line) => !Array.isArray(line)) as any[];
    expect(objects.find((r) => r.id === "bad").error.code).toBe(-32602);
    expect(objects.find((r) => r.id === "init").result.protocolVersion).toBe("2025-03-26");
    // biome-ignore lint/suspicious/noExplicitAny: as above.
    const batches = written.filter(Array.isArray) as any[][];
    expect(batches).toHaveLength(1);
    expect(batches[0]?.map((r) => r.result)).toEqual([{}, {}, {}]);
  });

  test("control: an initialize requesting 2025-03-26 lets the batch hold its slots", async () => {
    const written = await behindHeldWrite([
      initialize("init", "2025-03-26"),
      pings(MAX_PENDING_REQUESTS),
      legacyRequest("after", "ping"),
    ]);
    // biome-ignore lint/suspicious/noExplicitAny: the server's JSON, checked field by field.
    const [batch] = written.filter(Array.isArray) as any[][];
    expect(batch).toHaveLength(MAX_PENDING_REQUESTS);
    // biome-ignore lint/suspicious/noExplicitAny: as above.
    const after = (written as any[]).find((r) => !Array.isArray(r) && r.id === "after");
    expect(after.error.code).toBe(OVERLOADED);
  });

  test("an initialize the client already cancelled does not decide: the batch is one -32600", async () => {
    const written = await behindHeldWrite([
      initialize("init", "2025-03-26"),
      cancel("init"),
      pings(MAX_PENDING_REQUESTS),
      // No initialize runs, so the session stays modern: ask for something it serves unnegotiated.
      request("after", "server/discover"),
    ]);
    // biome-ignore lint/suspicious/noExplicitAny: the server's JSON, checked field by field.
    const objects = written.filter((line) => !Array.isArray(line)) as any[];
    expect(written.filter(Array.isArray)).toEqual([]);
    const after = objects.find((r) => r.id === "after");
    expect(after.error).toBeUndefined();
    expect(after.result).toBeDefined();
    const refused = objects.filter((r) => r.error?.code === -32600);
    expect(refused).toHaveLength(1);
    expect(refused[0].id).toBeUndefined();
    // A cancelled request gets no further message.
    expect(objects.find((r) => r.id === "init")).toBeUndefined();
  });

  test("a cancelled initialize does not decide; the next one queued does", async () => {
    const written = await behindHeldWrite([
      initialize("a", "2025-03-26"),
      cancel("a"),
      initialize("b", "2025-03-26"),
      pings(3),
    ]);
    // biome-ignore lint/suspicious/noExplicitAny: the server's JSON, checked field by field.
    const objects = written.filter((line) => !Array.isArray(line)) as any[];
    expect(objects.find((r) => r.id === "a")).toBeUndefined();
    expect(objects.find((r) => r.id === "b").result.protocolVersion).toBe("2025-03-26");
    // biome-ignore lint/suspicious/noExplicitAny: as above.
    const batches = written.filter(Array.isArray) as any[][];
    expect(batches).toHaveLength(1);
    expect(batches[0]?.map((r) => r.result)).toEqual([{}, {}, {}]);
  });
});

describe("2025-03-26 batches obey MAX_PENDING_REQUESTS and backpressure weight", () => {
  test("2025-03-26 batches exceeding MAX_PENDING_REQUESTS are refused with one -32600", async () => {
    const oversized = JSON.stringify(Array.from({ length: MAX_PENDING_REQUESTS + 1 }, () => 0));
    const huge = JSON.stringify(Array.from({ length: 1_000 }, () => 0));
    const written = await behindHeldWrite([initialize("init", "2025-03-26"), oversized, huge]);
    expect(written.filter(Array.isArray)).toEqual([]);
    // biome-ignore lint/suspicious/noExplicitAny: checking JSON-RPC error envelope fields
    const errors = (written as any[]).filter((r) => r.error?.code === -32600);
    expect(errors).toHaveLength(2);
    for (const err of errors) {
      expect(err.id).toBeUndefined();
      expect(err.error.message).toContain("batch too large");
      expect(err.error.data).toEqual({ maxBatch: MAX_PENDING_REQUESTS });
    }
  });

  test("2025-03-26 invalid-element batches count against unflushed backpressure", async () => {
    const encoder = new TextEncoder();
    const invalidBatch = `${JSON.stringify(Array.from({ length: MAX_PENDING_REQUESTS }, () => 0))}\n`;
    let pulled = 0;
    let releaseFirstWrite!: () => void;
    const firstWriteHeld = new Promise<void>((resolve) => {
      releaseFirstWrite = resolve;
    });
    let firstStarted!: () => void;
    const onFirstStart = new Promise<void>((resolve) => {
      firstStarted = resolve;
    });
    async function* input() {
      yield encoder.encode(`${initialize("init", "2025-03-26")}\n`);
      for (let i = 0; i < 10; i++) {
        pulled++;
        yield encoder.encode(invalidBatch);
      }
    }
    let writes = 0;
    const serving = serveMcp(
      input(),
      {
        write: async () => {
          writes++;
          if (writes === 1) {
            firstStarted();
            await firstWriteHeld;
          }
        },
        log: () => {},
      },
      host((text) => ({ allow: true, text })),
    );
    await onFirstStart;
    await new Promise((r) => setTimeout(r, 30));
    // One 64-element invalid batch saturates unflushed (64 >= MAX_PENDING_REQUESTS) and pauses
    // reading before all 10 batches can queue.
    expect(pulled).toBeLessThanOrEqual(2);
    releaseFirstWrite();
    await serving;
    expect(writes).toBe(11);
  });
});

const cancel = (requestId: string) =>
  JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId } });

describe("MCP_TOOL_MANIFEST is zero-driver and drives every protocol revision", () => {
  test("imports zero bare specifiers, Node modules, or storage drivers", () => {
    const root = resolve(import.meta.dir, "..");
    const entry = join(root, "src", "mcp-manifest.ts");
    const seen = new Set<string>();
    const bare = new Set<string>();
    const pattern =
      /\b(?:import|export)\b[^"'`;]*?\bfrom\s*["']([^"']+)["']|\bimport\s*\(?\s*["']([^"']+)["']/g;
    const visit = (file: string) => {
      if (seen.has(file)) return;
      seen.add(file);
      for (const match of readFileSync(file, "utf8").matchAll(pattern)) {
        const spec = match[1] ?? match[2] ?? "";
        if (!spec.startsWith(".")) {
          bare.add(spec);
          continue;
        }
        const next = resolve(dirname(file), spec.replace(/\.js$/, ".ts"));
        expect(existsSync(next)).toBe(true);
        visit(next);
      }
    };
    visit(entry);
    expect([...bare]).toEqual([]);
    expect([...seen]).toEqual([entry]);
    expect(MCP_DEFAULT_BUDGET_BYTES).toBe(DEFAULT_BUDGET_BYTES);
    expect(MCP_MAX_FIND_LIMIT).toBe(MAX_FIND_LIMIT);
    expect(Object.isFrozen(MCP_TOOL_MANIFEST)).toBe(true);
    expect(MCP_INSTRUCTIONS).toContain("<memory>");
  });

  test("listMcpTools matches serveMcp tools/list across every supported revision", async () => {
    for (const version of MCP_SUPPORTED_VERSIONS) {
      const messages =
        version === "2026-07-28"
          ? [request("list", "tools/list")]
          : [initialize("init", version), legacyRequest("list", "tools/list")];
      const encoder = new TextEncoder();
      async function* input() {
        for (const msg of messages) yield encoder.encode(`${msg}\n`);
      }
      let stdout = "";
      await serveMcp(
        input(),
        {
          write: async (line) => {
            stdout += line;
          },
          log: () => {},
        },
        host((text) => ({ allow: true, text })),
      );
      const responses = parseResponses(
        stdout,
        version === "2026-07-28" ? {} : { legacyIds: ["init", "list"] },
      );
      const listed = responses.find((r) => r.id === "list")?.result as { tools?: unknown };
      expect(listed?.tools).toEqual(listMcpTools(version, CLI_TOOL_MANIFEST));
    }
  });

  test("tools/call invokes host.syncStore before executing a tool", async () => {
    const order: string[] = [];
    const baseStore = createMemoryStore();
    const watchedHost: McpHost = {
      ...host((text) => ({ allow: true, text }), baseStore),
      syncStore: async () => {
        order.push("syncStore");
      },
    };
    const origNote = watchedHost.relembra.note.bind(watchedHost.relembra);
    const relembraProxy = {
      ...watchedHost.relembra,
      note: async (...args: Parameters<Relembra<null>["note"]>) => {
        order.push("note");
        return origNote(...args);
      },
    };
    await session(
      { ...watchedHost, relembra: relembraProxy },
      call(1, "note", { text: "Sync boundary check." }),
    );
    expect(order).toEqual(["syncStore", "note"]);
  });
});
