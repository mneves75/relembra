import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runSetup } from "../../src/cli/setup.js";

function withTempDir(work: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "relembra-setup-"));
  try {
    work(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("relembra setup (ownership-aware lossless config splicing)", () => {
  test("dry-run writes nothing; apply configures JSON and TOML idempotently", () => {
    withTempDir((dir) => {
      const dry = runSetup({
        cwd: dir,
        command: "/usr/local/bin/relembra",
        agents: ["claude-code", "codex"],
        apply: false,
        uninstall: false,
        statusOnly: false,
      });
      expect(dry.mode).toBe("dry-run");
      expect(dry.actions.map((a) => a.status)).toEqual(["would-write", "would-write"]);
      expect(existsSync(join(dir, ".claude", "settings.json"))).toBe(false);

      mkdirSync(join(dir, ".claude"), { recursive: true });
      writeFileSync(
        join(dir, ".claude", "settings.json"),
        JSON.stringify(
          {
            permissions: { allow: ["Read"] },
            hooks: { SessionStart: [{ hooks: [{ type: "command", command: "echo hi" }] }] },
          },
          null,
          2,
        ),
      );

      const applied = runSetup({
        cwd: dir,
        command: "/usr/local/bin/relembra",
        agents: ["claude-code", "codex"],
        apply: true,
        uninstall: false,
        statusOnly: true,
      });
      expect(applied.actions.map((a) => a.status)).toEqual(["written", "written"]);

      const claude = JSON.parse(readFileSync(join(dir, ".claude", "settings.json"), "utf8"));
      expect(claude.permissions).toEqual({ allow: ["Read"] });
      expect(claude.hooks.SessionStart).toHaveLength(2);
      expect(claude.hooks.SessionStart[1].hooks[0].command).toBe(
        "/usr/local/bin/relembra hook --status-only",
      );

      const again = runSetup({
        cwd: dir,
        command: "/usr/local/bin/relembra",
        agents: ["claude-code", "codex"],
        apply: true,
        uninstall: false,
        statusOnly: true,
      });
      expect(again.actions.map((a) => a.status)).toEqual(["unchanged", "unchanged"]);
    });
  });

  test("uninstall preserves unrelated edits made after apply and detects modified owned entries", () => {
    withTempDir((dir) => {
      runSetup({
        cwd: dir,
        command: "/usr/local/bin/relembra",
        agents: ["claude-code", "codex"],
        apply: true,
        uninstall: false,
        statusOnly: false,
      });

      // User adds a new setting after setup; uninstall must keep it instead of overwriting from backup.
      const claudePath = join(dir, ".claude", "settings.json");
      const claude = JSON.parse(readFileSync(claudePath, "utf8"));
      claude.userAddedKey = "keep-me";
      writeFileSync(claudePath, JSON.stringify(claude, null, 2));

      // User modifies codex block; uninstall must report conflict and leave it untouched.
      const codexPath = join(dir, ".codex", "config.toml");
      writeFileSync(
        codexPath,
        readFileSync(codexPath, "utf8").replace('args = ["mcp"]', 'args = ["mcp", "--custom"]'),
      );

      const removed = runSetup({
        cwd: dir,
        command: "/usr/local/bin/relembra",
        agents: ["claude-code", "codex"],
        apply: true,
        uninstall: true,
        statusOnly: false,
      });
      expect(removed.actions.map((a) => a.status)).toEqual(["removed", "conflict"]);
      const afterClaude = JSON.parse(readFileSync(claudePath, "utf8"));
      expect(afterClaude.userAddedKey).toBe("keep-me");
      expect(afterClaude.mcpServers).toBeUndefined();
      expect(readFileSync(codexPath, "utf8")).toContain("--custom");
    });
  });

  test("refuses malformed JSON without altering file", () => {
    withTempDir((dir) => {
      mkdirSync(join(dir, ".cursor"), { recursive: true });
      const badPath = join(dir, ".cursor", "mcp.json");
      writeFileSync(badPath, "{ broken json");
      expect(() =>
        runSetup({
          cwd: dir,
          command: "/usr/local/bin/relembra",
          agents: ["cursor"],
          apply: true,
          uninstall: false,
          statusOnly: false,
        }),
      ).toThrow(/unparseable JSON/);
      expect(readFileSync(badPath, "utf8")).toBe("{ broken json");
    });
  });

  test("treats server and hook entries with extra user properties as conflicts on apply and uninstall", () => {
    withTempDir((dir) => {
      mkdirSync(join(dir, ".cursor"), { recursive: true });
      const cursorPath = join(dir, ".cursor", "mcp.json");
      const customCursor = JSON.stringify(
        {
          mcpServers: {
            relembra: {
              command: "/usr/local/bin/relembra",
              args: ["mcp"],
              env: { FOO: "1" },
            },
          },
        },
        null,
        2,
      );
      writeFileSync(cursorPath, customCursor);

      const opencodePath = join(dir, "opencode.json");
      const customOpenCode = JSON.stringify(
        {
          mcp: {
            relembra: {
              type: "local",
              command: ["/usr/local/bin/relembra", "mcp"],
              env: { FOO: "1" },
            },
          },
        },
        null,
        2,
      );
      writeFileSync(opencodePath, customOpenCode);

      mkdirSync(join(dir, ".claude"), { recursive: true });
      const claudePath = join(dir, ".claude", "settings.json");
      const customClaude = JSON.stringify(
        {
          hooks: {
            SessionStart: [
              {
                matcher: "startup",
                hooks: [{ type: "command", command: "/usr/local/bin/relembra hook" }],
              },
            ],
          },
        },
        null,
        2,
      );
      writeFileSync(claudePath, customClaude);

      const applyRes = runSetup({
        cwd: dir,
        command: "/usr/local/bin/relembra",
        agents: ["cursor", "opencode", "claude-code"],
        apply: true,
        uninstall: false,
        statusOnly: false,
      });
      expect(applyRes.actions.map((a) => a.status)).toEqual(["conflict", "conflict", "conflict"]);
      expect(readFileSync(cursorPath, "utf8")).toBe(customCursor);
      expect(readFileSync(opencodePath, "utf8")).toBe(customOpenCode);
      expect(readFileSync(claudePath, "utf8")).toBe(customClaude);

      const uninstallRes = runSetup({
        cwd: dir,
        command: "/usr/local/bin/relembra",
        agents: ["cursor", "opencode", "claude-code"],
        apply: true,
        uninstall: true,
        statusOnly: false,
      });
      expect(uninstallRes.actions.map((a) => a.status)).toEqual([
        "conflict",
        "conflict",
        "conflict",
      ]);
      expect(readFileSync(cursorPath, "utf8")).toBe(customCursor);
      expect(readFileSync(opencodePath, "utf8")).toBe(customOpenCode);
      expect(readFileSync(claudePath, "utf8")).toBe(customClaude);
    });
  });
});
