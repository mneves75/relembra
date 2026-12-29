import { afterEach, describe, expect } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, closeSync, openSync, statSync, writeSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import {
  BINARY,
  cliTest,
  HOOK_SHELL,
  hookSilence,
  ok,
  type RunOptions,
  run,
  type Sandbox,
  sandbox,
  sandboxEnv,
} from "./support.js";

let box: Sandbox;
afterEach(() => {
  try {
    chmodSync(box.store, 0o600);
  } catch {}
  box.remove();
});

/** The hook in text and JSON mode: exit 0, nothing in the session's context. */
function expectSilent(options: RunOptions = {}, args: string[] = []) {
  const text = run(box, ["hook", ...args], options);
  expect({ status: text.status, stdout: text.stdout }).toEqual({ status: 0, stdout: "" });
  const json = run(box, ["hook", "--json", ...args], options);
  expect({ status: json.status, json: json.json }).toEqual({
    status: 0,
    json: { ok: true, data: null },
  });
}

describe("the session-start hook fails open: whatever goes wrong, exit 0 and no context", () => {
  cliTest("an invalid RELEMBRA_SCOPE (it once exited 2)", () => {
    box = sandbox();
    ok(box, ["init"]);
    expectSilent({ env: { RELEMBRA_SCOPE: "a\nb" } });
  });

  cliTest("a corrupt store (it once exited 3 with diagnostics)", () => {
    box = sandbox();
    ok(box, ["init"]);
    ok(box, ["note", "a fact"]);
    const size = statSync(box.store).size;
    const fd = openSync(box.store, "r+");
    writeSync(fd, Buffer.alloc(size, 0xa5), 0, size, 0);
    closeSync(fd);
    expectSilent();
  });

  cliTest("a newer schema, a loose store, an unknown flag", () => {
    box = sandbox();
    ok(box, ["init"]);
    const raw = new DatabaseSync(box.store);
    raw.prepare("INSERT INTO schema_version (version, applied_at) VALUES (?, ?)").run(999, 0);
    raw.close();
    expectSilent();
    chmodSync(box.store, 0o644);
    expectSilent();
    chmodSync(box.store, 0o600);
    expectSilent({}, ["--bogus"]);
  });

  cliTest(
    "the hook command init prints clears Bun's startup variables before the binary runs",
    () => {
      box = sandbox();
      const command = ok(box, ["init"]).hooks.claudeCode.hooks.SessionStart[0].hooks[0].command;
      ok(box, ["note", "Deploys go through staging."]);
      const viaHarness = (extra: Record<string, string>) =>
        spawnSync(HOOK_SHELL, ["-c", command], {
          cwd: box.repo,
          env: sandboxEnv(box, extra),
          encoding: "utf8",
          timeout: 30_000,
        });
      // Regression: Bun acts on these before relembra's code, so no in-binary check can refuse them.
      const direct = spawnSync(BINARY, ["hook"], {
        cwd: box.repo,
        env: sandboxEnv(box, { BUN_OPTIONS: "--version" }),
        encoding: "utf8",
      });
      expect(direct.stdout).not.toContain("SessionStart");
      for (const extra of [
        { BUN_OPTIONS: "--version" },
        { BUN_BE_BUN: "1" },
        { BUN_OPTIONS: "--help" },
      ]) {
        const result = viaHarness(extra);
        expect({ extra, status: result.status }).toEqual({ extra, status: 0 });
        expect(hookSilence(box, command, result.stdout, extra)).toBe("printed");
        expect(JSON.parse(result.stdout).hookSpecificOutput.additionalContext).toContain(
          "Deploys go through staging.",
        );
      }
      // The host's RELEMBRA_* variables still reach the binary through it.
      const elsewhere = viaHarness({ RELEMBRA_SCOPE: "someone-else/other" });
      expect(elsewhere.status).toBe(0);
      expect(JSON.parse(elsewhere.stdout).hookSpecificOutput.additionalContext).not.toContain(
        "Deploys go through staging.",
      );
    },
  );

  cliTest("positive control: a healthy store's hook carries the wake", () => {
    box = sandbox();
    ok(box, ["init"]);
    ok(box, ["note", "Deploys go through staging."]);
    const result = run(box, ["hook"]);
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout).hookSpecificOutput.additionalContext).toContain(
      "Deploys go through staging.",
    );
  });

  cliTest("hook --budget and RELEMBRA_WAKE_BUDGET cap additionalContext UTF-8 bytes", () => {
    box = sandbox();
    const command = ok(box, ["init"]).hooks.claudeCode.hooks.SessionStart[0].hooks[0].command;
    expect(command).toContain('RELEMBRA_WAKE_BUDGET="$RELEMBRA_WAKE_BUDGET"');
    // Exceed the byte budgets with multibyte text and few CLI startups on Windows.
    for (let i = 0; i < 8; i++) {
      ok(box, ["note", `Fact ${i}: ${"á".repeat(130)}`]);
    }
    const full = JSON.parse(run(box, ["hook"]).stdout).hookSpecificOutput
      .additionalContext as string;
    expect(Buffer.byteLength(full, "utf8")).toBeGreaterThan(2000);

    const byFlag = run(box, ["hook", "--budget", "900"]);
    expect(byFlag.status).toBe(0);
    const flagCtx = JSON.parse(byFlag.stdout).hookSpecificOutput.additionalContext as string;
    expect(Buffer.byteLength(flagCtx, "utf8")).toBeLessThanOrEqual(900);
    expect(flagCtx).toContain("<wake>");

    const byEnv = run(box, ["hook"], { env: { RELEMBRA_WAKE_BUDGET: "800" } });
    expect(byEnv.status).toBe(0);
    const envCtx = JSON.parse(byEnv.stdout).hookSpecificOutput.additionalContext as string;
    expect(Buffer.byteLength(envCtx, "utf8")).toBeLessThanOrEqual(800);
    expect(envCtx).toContain("<wake>");

    // Explicit --budget overrides RELEMBRA_WAKE_BUDGET
    const override = run(box, ["hook", "--budget", "1400"], {
      env: { RELEMBRA_WAKE_BUDGET: "500" },
    });
    expect(override.status).toBe(0);
    const overCtx = JSON.parse(override.stdout).hookSpecificOutput.additionalContext as string;
    expect(Buffer.byteLength(overCtx, "utf8")).toBeGreaterThan(500);
    expect(Buffer.byteLength(overCtx, "utf8")).toBeLessThanOrEqual(1400);

    // init hook command passes RELEMBRA_WAKE_BUDGET through env -i
    const viaInit = spawnSync(HOOK_SHELL, ["-c", command], {
      cwd: box.repo,
      env: sandboxEnv(box, { RELEMBRA_WAKE_BUDGET: "750" }),
      encoding: "utf8",
      timeout: 30_000,
    });
    expect(viaInit.status).toBe(0);
    const initCtx = JSON.parse(viaInit.stdout).hookSpecificOutput.additionalContext as string;
    expect(Buffer.byteLength(initCtx, "utf8")).toBeLessThanOrEqual(750);
    expect(initCtx).toContain("<wake>");
  });

  cliTest("bad --budget or bad RELEMBRA_WAKE_BUDGET fails open on hook", () => {
    box = sandbox();
    ok(box, ["init"]);
    ok(box, ["note", "Deploys go through staging."]);
    for (const bad of ["0", "-5", "abc", "1000001", "10", "$(id)"]) {
      expectSilent({}, ["--budget", bad]);
      expectSilent({ env: { RELEMBRA_WAKE_BUDGET: bad } });
    }
    // Empty env counts as unset
    const empty = run(box, ["hook"], { env: { RELEMBRA_WAKE_BUDGET: "" } });
    expect(empty.status).toBe(0);
    expect(JSON.parse(empty.stdout).hookSpecificOutput.additionalContext).toContain(
      "Deploys go through staging.",
    );
  });
});

describe("erasure: what a session-start hook put in a session is recorded under the hook's carrier", () => {
  cliTest(
    "a redaction after a hook lists the hook as a pending carrier; repeated hooks record once",
    () => {
      box = sandbox();
      ok(box, ["init"]);
      const id = ok(box, ["note", "The lantern is in the shed."]).memory.id as string;
      // Positive control: a hook that carried nothing yet leaves nothing pending.
      expect(ok(box, ["check"]).erasurePending).toEqual({ work: 0, carriers: 0 });

      for (let i = 0; i < 3; i++) {
        const result = run(box, ["hook"]);
        expect(result.status).toBe(0);
        expect(result.stdout).toContain("lantern");
      }
      const db = new DatabaseSync(box.store);
      try {
        // One stable carrier: three session starts, one row per memory.
        expect(db.prepare("SELECT carrier_id, carrier_kind FROM exposures").all()).toEqual([
          { carrier_id: "hook:session-start", carrier_kind: "hook" },
        ]);
      } finally {
        db.close();
      }
      ok(box, ["redact", id]);
      expect(ok(box, ["check"]).erasurePending).toEqual({ work: 1, carriers: 1 });
    },
  );

  cliTest(
    "hook --status-only emits compact prompt-cache-safe line without recording exposures",
    () => {
      box = sandbox();
      ok(box, ["init"]);
      ok(box, ["note", "The lantern is in the shed."]);
      const result = run(box, ["hook", "--status-only"]);
      expect(result.status).toBe(0);
      const parsed = JSON.parse(result.stdout) as {
        hookSpecificOutput: { additionalContext: string };
      };
      expect(parsed.hookSpecificOutput.additionalContext).toContain("1 live memory");
      expect(parsed.hookSpecificOutput.additionalContext).not.toContain("lantern");
      const db = new DatabaseSync(box.store);
      try {
        expect(db.prepare("SELECT count(*) AS n FROM exposures").get()).toEqual({ n: 0 });
      } finally {
        db.close();
      }
    },
  );
});
