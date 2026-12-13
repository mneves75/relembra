/**
 * The stdio round trip through an independent conforming client: the official MCP TypeScript SDK
 * client, @modelcontextprotocol/client 2.4.0 (a devDependency, pinned exactly), pinned to protocol
 * revision 2026-07-28 so it neither falls back to the legacy initialize handshake nor accepts a
 * result without `resultType`. The README names this as the qualified client version.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { SUPPORTED_VERSIONS } from "./mcp-support.js";
import { BINARY, cliTest, ok, sandbox, sandboxEnv } from "./support.js";

const { PATH } = process.env;
const PINNED = { versionNegotiation: { mode: { pin: SUPPORTED_VERSIONS[0] } } } as const;
const box = sandbox();
afterAll(() => box.remove());

function client(): Client {
  return new Client({ name: "relembra-round-trip", version: "1" }, PINNED);
}

function fakeServer(env: Record<string, string>): StdioClientTransport {
  return new StdioClientTransport({
    command: process.execPath,
    args: [join(import.meta.dir, "mcp-fake-server.ts")],
    env: { PATH: PATH ?? "/usr/bin:/bin", ...env },
    stderr: "pipe",
  });
}

describe("relembra mcp ends with its client", () => {
  cliTest(
    "stdin ending while the server waits on it ends the server, exit 0",
    async () => {
      ok(box, ["init"]);
      const server = Bun.spawn([BINARY, "mcp"], {
        cwd: box.repo,
        env: sandboxEnv(box),
        stdin: "pipe",
        stdout: "ignore",
        stderr: "ignore",
      });
      // By now the server waits on stdin: the end arrives on a pipe it reads, as a client closes it.
      await Bun.sleep(500);
      expect(server.exitCode).toBeNull();
      server.stdin.end();
      const code = await Promise.race([server.exited, Bun.sleep(10_000).then(() => "running")]);
      if (code === "running") server.kill("SIGKILL");
      expect(code).toBe(0);
    },
    30_000,
  );
});

describe("a legacy stdio round trip through the official MCP client 2.4.0", () => {
  cliTest(
    "negotiates 2025-11-25 with initialize and lists all ten tools",
    async () => {
      const legacyBox = sandbox();
      const mcp = new Client(
        { name: "relembra-legacy-round-trip", version: "1" },
        {
          versionNegotiation: { mode: "legacy" },
          supportedProtocolVersions: [SUPPORTED_VERSIONS[1]],
        },
      );
      try {
        ok(legacyBox, ["init"]);
        const transport = new StdioClientTransport({
          command: BINARY,
          args: ["mcp"],
          cwd: legacyBox.repo,
          env: sandboxEnv(legacyBox),
          stderr: "pipe",
        });
        await mcp.connect(transport);
        expect(mcp.getProtocolEra()).toBe("legacy");
        expect(mcp.getNegotiatedProtocolVersion()).toBe(SUPPORTED_VERSIONS[1]);
        expect((await mcp.listTools()).tools.map((tool) => tool.name)).toEqual([
          "note",
          "find",
          "brief",
          "wake",
          "retract",
          "supersede",
          "handoff_save",
          "handoff_resume",
          "handoff_take",
          "handoff_done",
        ]);
      } finally {
        await mcp.close();
        legacyBox.remove();
      }
    },
    30_000,
  );
});

describe("a stdio round trip through the official MCP client, pinned to 2026-07-28", () => {
  cliTest(
    "discover, list, note, find, brief, wake and retract over the real binary",
    async () => {
      ok(box, ["init"]);
      const transport = new StdioClientTransport({
        command: BINARY,
        args: ["mcp"],
        cwd: box.repo,
        env: sandboxEnv(box),
        stderr: "pipe",
      });
      let stderr = "";
      transport.stderr?.on("data", (chunk) => {
        stderr += chunk;
      });
      const mcp = client();
      await mcp.connect(transport);
      // What reached the client, so a call that never settles names its last answers.
      const received: string[] = [];
      const deliver = transport.onmessage;
      transport.onmessage = (message) => {
        received.push(JSON.stringify(message).slice(0, 300));
        deliver?.(message);
      };
      try {
        const { tools } = await mcp.listTools();
        expect(tools.map((tool) => tool.name)).toEqual([
          "note",
          "find",
          "brief",
          "wake",
          "retract",
          "supersede",
          "handoff_save",
          "handoff_resume",
          "handoff_take",
          "handoff_done",
        ]);

        const noted = await mcp.callTool({
          name: "note",
          arguments: { text: "the round trip reached the store", idempotencyKey: "rt-1" },
        });
        expect(noted.isError).toBe(false);
        const memoryId = (noted.structuredContent as { memoryId: string }).memoryId;
        expect(typeof memoryId).toBe("string");

        const again = await mcp.callTool({
          name: "note",
          arguments: { text: "the round trip reached the store", idempotencyKey: "rt-1" },
        });
        expect((again.structuredContent as { memoryId: string }).memoryId).toBe(memoryId);

        const text = (result: Awaited<ReturnType<Client["callTool"]>>) =>
          (result.content as { type: string; text: string }[])[0]?.text ?? "";
        const found = await mcp.callTool({ name: "find", arguments: { query: "round trip" } });
        expect(text(found)).toContain(`id="${memoryId}"`);
        const brief = await mcp.callTool({ name: "brief", arguments: { topic: "store" } });
        expect(text(brief)).toStartWith("<brief>");
        const wake = await mcp.callTool({ name: "wake", arguments: { budget: 2000 } });
        expect(text(wake)).toContain(memoryId);

        const refused = await mcp.callTool({ name: "note", arguments: { text: "a\nb" } });
        expect(refused.isError).toBe(true);
        expect(text(refused)).toBe("refused: guard (multi-line)");

        const retracted = await mcp.callTool({ name: "retract", arguments: { memoryId } });
        expect(retracted.isError).toBe(false);
        const after = await mcp.callTool({ name: "find", arguments: { query: "round trip" } });
        expect(text(after)).toBe("<find>\n</find>");

        // An argument the tool does not take is a -32602 error, which the client rejects. Settled
        // here, not through expect().rejects: that form never ended on the Windows runners, though
        // this same call rejects at once there.
        const outcome = await Promise.race([
          mcp.callTool({ name: "note", arguments: { text: "x", scope: "y" } }).then(
            () => "resolved",
            () => "rejected",
          ),
          Bun.sleep(10_000).then(() => "unsettled"),
        ]);
        const settled = outcome === "rejected";
        expect({
          outcome,
          received: settled ? [] : received.slice(-2),
          stderr: settled ? "" : stderr.slice(-500),
        }).toEqual({ outcome: "rejected", received: [], stderr: "" });
      } finally {
        await mcp.close();
      }
      expect(ok(box, ["recall", "--retracted"]).memories).toHaveLength(1);
      expect(stderr).not.toContain("{");
    },
    60_000,
  );

  test("negative control: the client rejects a server that leaves resultType out", async () => {
    const mcp = client();
    await mcp.connect(fakeServer({ DROP_RESULT_TYPE: "1" }));
    try {
      await expect(mcp.listTools()).rejects.toThrow(/resultType/);
    } finally {
      await mcp.close();
    }
  }, 30_000);

  test("positive control: the same fake server with resultType passes", async () => {
    const mcp = client();
    await mcp.connect(fakeServer({}));
    try {
      expect((await mcp.listTools()).tools.map((tool) => tool.name)).toEqual(["echo"]);
    } finally {
      await mcp.close();
    }
  }, 30_000);
});
