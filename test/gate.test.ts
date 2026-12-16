/**
 * scripts/ci.sh, scripts/gate-manifest.ts, and benchProblems in disposable repositories.
 * scripts/check-release.sh lives in gate-release.test.ts and gate-release-tamper.test.ts so all
 * three suites run across parallel workers.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Snapshot } from "../scripts/evidence.js";
import { benchProblems } from "../scripts/gate-manifest.js";
import {
  attempts,
  baseEnv,
  calls,
  createGateScratch,
  git,
  hex,
  manifestIn,
  plantedRecord,
  ROOT,
  runGate,
  STEPS,
  step,
  tools,
  write,
} from "./gate-support.js";
import { NO_RELEASE_TOOLING } from "./platform-support.js";

const { scratch, fixture } = createGateScratch();
afterAll(() => rmSync(scratch, { recursive: true, force: true }), 30_000);
const run = (root: string, script: string, path: string, args: string[] = [], env = {}) =>
  runGate(root, script, path, scratch, args, env);

describe.skipIf(NO_RELEASE_TOOLING)("scripts/ci.sh", () => {
  test("every required step passes: the manifest says so, with the candidate and its artifacts", () => {
    const { dir, root } = fixture();
    // Set but empty is no override and no skip.
    const ci = run(root, "ci.sh", tools(dir), [], {
      BUN_OPTIONS: "",
      RELEMBRA_SKIP_BUILD_TOOLCHAIN: "",
    });
    expect(ci.stderr).toBe("");
    expect(ci.status).toBe(0);
    const [attempt] = attempts(root);
    expect(attempt).toBeDefined();
    expect(ci.stdout).toContain(`manifest: ${attempt}/manifest.json`);
    const m = manifestIn(attempt as string);
    expect(m).toMatchObject({ verdict: "pass", complete: true, failures: [] });
    expect(m.candidate?.commit).toBe(git(root, "rev-parse", "HEAD"));
    expect(m.steps.map((s) => s.name)).toEqual(STEPS);
    for (const s of m.steps) {
      expect(s).toMatchObject({ status: "pass", exitCode: 0 });
      expect(existsSync(s.log as string)).toBe(true);
    }
    expect(m.artifacts.map((a) => [a.name, a.verified])).toEqual([
      ["cli", true],
      ["package", true],
    ]);
    expect(m.outputs.map((o) => o.name)).toEqual(["sbom", "eval/results-fake.json"]);

    const log = calls(dir);
    expect(log).toContain("bun build/cli.ts --force");
    expect(log).toContain(
      `tests REQUIRE=1 BINARY=${root}/bin/relembra URL=postgres://postgres:relembra-test@127.0.0.1:55432/postgres`,
    );
    const tarball = `${attempt}/package/relembra-0.0.0.tgz`;
    expect(m.artifacts[1]?.path).toBe(tarball);
    expect(log).toContain(`node scripts/pack-smoke.ts --tarball ${tarball}`);
    expect(log).toContain(`bun scripts/pack-smoke.ts --tarball ${tarball}`);
    expect(readFileSync(tarball, "utf8")).toBe("fake tarball\n");
  }, 60_000);

  test("generated output does not change the candidate", () => {
    const { dir, root } = fixture();
    const path = tools(dir, {
      tests:
        "mkdir -p dist docs/eval eval/out && echo x >dist/gen.js && echo x >docs/eval/r.json && echo x >eval/out/r",
    });
    const ci = run(root, "ci.sh", path);
    expect(ci.status).toBe(0);
    expect(manifestIn(attempts(root)[0] as string).verdict).toBe("pass");
  }, 60_000);

  test("a failed step fails the gate, and every attempt keeps its manifest", () => {
    const { dir, root } = fixture();
    const path = tools(dir, { lint: "echo 'lint found 1 error' >&2; exit 1" });
    const first = run(root, "ci.sh", path);
    expect(first.status).toBe(1);
    const [attempt] = attempts(root);
    const kept = readFileSync(join(attempt as string, "manifest.json"), "utf8");
    const m = manifestIn(attempt as string);
    expect(m.verdict).toBe("fail");
    expect(step(m, "lint")).toMatchObject({ status: "fail", exitCode: 1 });
    expect(step(m, "typecheck")).toMatchObject({ status: "pass", exitCode: 0 });
    expect(m.failures).toContain("lint: exit 1");
    expect(first.stdout).toContain("lint found 1 error");

    expect(run(root, "ci.sh", path).status).toBe(1);
    expect(attempts(root)).toHaveLength(2);
    expect(readFileSync(join(attempt as string, "manifest.json"), "utf8")).toBe(kept);
  }, 60_000);

  test("a manifest step that exits 0 without writing the verdict cannot pass", () => {
    const { dir, root } = fixture();
    const ci = run(root, "ci.sh", tools(dir, { finish: "exit 0" }));
    expect(ci.status).toBe(1);
    expect(manifestIn(attempts(root)[0] as string)).toMatchObject({
      verdict: "pending",
      complete: false,
    });
  }, 60_000);

  test("a step killed before it finished is missing, never a pass", () => {
    const { dir, root } = fixture();
    const ci = run(root, "ci.sh", tools(dir, { typecheck: 'kill -KILL "$PPID"' }));
    expect(ci.status).toBe(1);
    const m = manifestIn(attempts(root)[0] as string);
    expect(step(m, "typecheck")).toMatchObject({ status: "missing", exitCode: null });
    expect(m.failures).toContain("typecheck: did not finish");
    expect(m.verdict).toBe("fail");
  }, 60_000);

  test("a failed dependency leaves the steps after it skipped, each one explicit", () => {
    const { dir, root } = fixture();
    const ci = run(root, "ci.sh", tools(dir, { install: "exit 3" }));
    expect(ci.status).toBe(1);
    const m = manifestIn(attempts(root)[0] as string);
    expect(step(m, "install")).toMatchObject({ status: "fail", exitCode: 3 });
    for (const name of [
      "lint",
      "typecheck",
      "gitleaks",
      "zizmor",
      "cli",
      "tests",
      "node",
      "pack",
      "sbom",
      "eval",
    ]) {
      expect(step(m, name)).toMatchObject({ status: "skipped", exitCode: null, command: null });
      expect(m.failures).toContain(`${name}: skipped`);
    }
    expect(calls(dir)).not.toContain("bun run lint");
    expect(m.verdict).toBe("fail");
  }, 60_000);

  test("an input changed during the gate fails it: a test or a configuration file", () => {
    for (const [plan, file] of [
      [{ lint: "printf '// changed\\n' >>test/a.test.ts" }, "test/a.test.ts"],
      [{ typecheck: "printf ' ' >>tsconfig.json" }, "tsconfig.json"],
    ] as const) {
      const { dir, root } = fixture();
      const ci = run(root, "ci.sh", tools(dir, plan));
      expect(ci.status).toBe(1);
      const m = manifestIn(attempts(root)[0] as string);
      expect(step(m, "identity-after")).toMatchObject({ status: "fail" });
      expect(m.failures).toContain(`changed during the gate: ${file} changed`);
      expect(m.verdict).toBe("fail");
    }
  }, 60_000);

  test("an uncommitted input stops the gate before any step", () => {
    const { dir, root } = fixture();
    write(join(root, "src", "b.ts"), "export {};\n");
    const ci = run(root, "ci.sh", tools(dir));
    expect(ci.status).toBe(1);
    const m = manifestIn(attempts(root)[0] as string);
    expect(step(m, "identity")).toMatchObject({ status: "fail" });
    expect(step(m, "install")).toMatchObject({ status: "skipped" });
    expect(m.failures).toContain("before: src/b.ts is not in HEAD");
    expect(calls(dir)).toBe("");
  }, 60_000);

  test("an artifact changed after its hash was taken is not verified", () => {
    for (const [plan, name] of [
      [{ tests: "printf x >>bin/relembra" }, "cli"],
      [{ bunConsumer: 'printf x >>"$3"' }, "package"],
    ] as const) {
      const { dir, root } = fixture();
      const ci = run(root, "ci.sh", tools(dir, plan));
      expect(ci.status).toBe(1);
      const m = manifestIn(attempts(root)[0] as string);
      expect(m.artifacts.find((a) => a.name === name)?.verified).toBe(false);
      expect(m.failures.join("\n")).toContain(`${name}: changed after it was recorded`);
      expect(m.verdict).toBe("fail");
    }
  }, 60_000);

  test("an inherited skip or runtime override is refused by name before anything runs", () => {
    const { dir, root } = fixture();
    const path = tools(dir);
    for (const [name, value] of [
      ["RELEMBRA_SKIP_BUILD_TOOLCHAIN", "1"],
      ["BUN_OPTIONS", "--smol"],
      ["BUN_BE_BUN", "1"],
      ["BUN_BYTECODE_ORDER_OUT", join(dir, "order")],
      ["NODE_OPTIONS", "--max-old-space-size=4099"],
      ["NODE_PATH", "/elsewhere"],
      ["BUN_JSC_useJIT", "0"],
      ["JSC_useJIT", "0"],
    ] as const) {
      const ci = run(root, "ci.sh", path, [], { [name]: value });
      expect(ci.status).toBe(2);
      expect(ci.stderr).toContain(name);
      expect(ci.stderr).not.toContain(value);
    }
    expect(attempts(root)).toEqual([]);
    expect(calls(dir)).toBe("");
  }, 60_000);

  test("BUN_OPTIONS=--version cannot pass the gate through the real Bun's early exit", () => {
    const { dir, root } = fixture();
    const ci = run(root, "ci.sh", tools(dir, {}, true), [], { BUN_OPTIONS: "--version" });
    expect(ci.status).toBe(2);
    expect(ci.stderr).toContain("BUN_OPTIONS");
    expect(attempts(root)).toEqual([]);
  }, 60_000);

  test("the gate enters its own repository whatever CDPATH says, and refuses a non-repository", () => {
    const { dir, root } = fixture();
    const decoy = join(dir, "decoy");
    mkdirSync(join(decoy, "scripts"), { recursive: true });
    const ci = spawnSync("scripts/ci.sh", [], {
      cwd: root,
      encoding: "utf8",
      env: { ...baseEnv(tools(dir), scratch), CDPATH: decoy },
      timeout: 120_000,
    });
    expect(ci.status).toBe(0);
    expect(attempts(root)).toHaveLength(1);
    expect(existsSync(join(decoy, ".scratch"))).toBe(false);

    const plain = fixture(false);
    const outside = run(plain.root, "ci.sh", tools(plain.dir));
    expect(outside.status).toBe(1);
    const m = manifestIn(attempts(plain.root)[0] as string);
    expect(step(m, "identity")).toMatchObject({ status: "fail" });
    expect(step(m, "install")).toMatchObject({ status: "skipped" });
    expect(m.failures.join("\n")).toContain("before: inputs unavailable");
    expect(calls(plain.dir)).toBe("");
  }, 60_000);
});

describe.skipIf(NO_RELEASE_TOOLING)("scripts/gate-manifest.ts", () => {
  const manifestCli = (...args: string[]) =>
    spawnSync(process.execPath, [join(ROOT, "scripts", "gate-manifest.ts"), ...args], {
      encoding: "utf8",
      timeout: 30_000,
    });

  test("an empty attempt directory fails: every required step skipped, nothing inferred", () => {
    const attempt = join(scratch, "empty-attempt");
    mkdirSync(attempt);
    const finish = manifestCli("finish", attempt);
    expect(finish.status).toBe(1);
    const m = manifestIn(attempt);
    expect(m.verdict).toBe("fail");
    expect(m.steps.map((s) => [s.name, s.status, s.exitCode])).toEqual(
      STEPS.map((name) => [name, "skipped", null]),
    );
    expect(m.failures).toContain("no identity before the gate");
    expect(m.failures).toContain("cli: not recorded");
  });

  test("an exit code file it cannot read is a failure, not a pass", () => {
    const attempt = join(scratch, "garbled-attempt");
    mkdirSync(attempt);
    writeFileSync(join(attempt, "lint.cmd"), "bun run lint\n");
    writeFileSync(join(attempt, "lint.rc"), "zero\n");
    manifestCli("finish", attempt);
    expect(step(manifestIn(attempt), "lint")).toMatchObject({ status: "fail", exitCode: null });
  });

  test("record refuses a second hash under one name and anything but a regular file", () => {
    const attempt = join(scratch, "record-attempt");
    mkdirSync(attempt);
    const file = join(attempt, "artifact");
    writeFileSync(file, "bytes\n");
    expect(manifestCli("record", attempt, "cli", file).status).toBe(0);
    expect(manifestCli("record", attempt, "cli", file).status).toBe(1);
    expect(manifestCli("record", attempt, "package", attempt).status).toBe(1);
    expect(manifestCli("record", attempt, "package", join(attempt, "absent")).status).toBe(1);
    expect(readFileSync(join(attempt, "artifacts.tsv"), "utf8").split("\n")).toHaveLength(2);
  });

  function gated(name: string) {
    const dir = join(scratch, name);
    const cli = join(dir, "bin", "relembra");
    const pkg = join(dir, "package", "relembra-0.0.0.tgz");
    write(cli, "tested binary\n");
    write(`${cli}.sha256`, `${hex("tested binary\n")}  relembra\n`);
    write(pkg, "tested package\n");
    const entry = (artifact: string, path: string, text: string) => ({
      name: artifact,
      path,
      sha256Before: hex(text),
      sha256After: hex(text),
      verified: true,
    });
    const manifest = {
      verdict: "pass",
      complete: true,
      artifacts: [
        entry("cli", cli, "tested binary\n"),
        entry("package", pkg, "tested package\n"),
      ] as const,
    };
    return { dir, cli, pkg, manifest, path: join(dir, "manifest.json") };
  }
  const writeManifest = (path: string, value: unknown) => {
    const text = typeof value === "string" ? value : `${JSON.stringify(value, null, 2)}\n`;
    writeFileSync(path, text);
    return hex(text);
  };

  test("pin prints a passed manifest's sha256; artifacts then accepts it and names its bytes", () => {
    const g = gated("pinned-ok");
    const pinned = writeManifest(g.path, g.manifest);
    const pin = manifestCli("pin", g.path);
    expect(pin.stderr).toBe("");
    expect(pin.status).toBe(0);
    expect(pin.stdout).toBe(`${pinned}\n`);
    const check = manifestCli("artifacts", g.path, pinned);
    expect(check.stderr).toBe("");
    expect(check.status).toBe(0);
    expect(check.stdout).toContain(`cli: ${g.cli} (sha256 ${hex("tested binary\n")})`);
    expect(check.stdout).toContain(`package: ${g.pkg} (sha256 ${hex("tested package\n")})`);
    writeFileSync(join(g.dir, "package", "notes.txt"), "notes\n");
    expect(manifestCli("artifacts", g.path, pinned).status).toBe(0);
  });

  test("artifacts refuses a manifest other than the pinned one, though its own hashes agree", () => {
    const g = gated("pinned-forged");
    const pinned = writeManifest(g.path, g.manifest);
    const forged = join(g.dir, "forged", "relembra-0.0.0.tgz");
    write(forged, "forged package\n");
    const [cli, pkg] = g.manifest.artifacts;
    const rewritten = {
      ...g.manifest,
      artifacts: [
        cli,
        {
          ...pkg,
          path: forged,
          sha256Before: hex("forged package\n"),
          sha256After: hex("forged package\n"),
        },
      ],
    };
    const forgedSha = writeManifest(g.path, rewritten);
    const check = manifestCli("artifacts", g.path, pinned);
    expect(check.status).toBe(1);
    expect(check.stderr).toContain(
      `is not the pinned gate manifest (sha256 ${forgedSha}, pinned ${pinned})`,
    );
    expect(check.stdout).toBe("");
    expect(manifestCli("artifacts", g.path, forgedSha).status).toBe(0);
    expect(manifestCli("artifacts", g.path, "abc").status).toBe(1);
    expect(manifestCli("artifacts", g.path, forgedSha.toUpperCase()).status).toBe(1);
    expect(manifestCli("artifacts", g.path).status).toBe(2);
  });

  test("a malformed manifest fails pin, and artifacts even when pinned to its exact bytes", () => {
    const g = gated("pinned-malformed");
    const [cli, pkg] = g.manifest.artifacts;
    const notPassed = "is not a passed gate manifest";
    const noArtifact = (name: string) => `${name}: no verified original artifact`;
    for (const [what, value, reason] of [
      ["not JSON", "{", notPassed],
      ["a failed verdict", { ...g.manifest, verdict: "fail" }, notPassed],
      ["not complete", { ...g.manifest, complete: false }, notPassed],
      ["no artifact list", { ...g.manifest, artifacts: {} }, notPassed],
      ["a duplicate entry", { ...g.manifest, artifacts: [cli, cli, pkg] }, noArtifact("cli")],
      ["a missing entry", { ...g.manifest, artifacts: [cli] }, noArtifact("package")],
      [
        "a malformed hash",
        { ...g.manifest, artifacts: [cli, { ...pkg, sha256Before: "x" }] },
        noArtifact("package"),
      ],
      [
        "before and after disagreeing",
        { ...g.manifest, artifacts: [{ ...cli, sha256After: hex("other\n") }, pkg] },
        noArtifact("cli"),
      ],
      [
        "an unverified entry",
        { ...g.manifest, artifacts: [cli, { ...pkg, verified: false }] },
        noArtifact("package"),
      ],
      [
        "an empty path",
        { ...g.manifest, artifacts: [{ ...cli, path: "" }, pkg] },
        noArtifact("cli"),
      ],
    ] as const) {
      const pinned = writeManifest(g.path, value);
      const pin = manifestCli("pin", g.path);
      expect(pin.status, what).toBe(1);
      expect(pin.stdout, what).toBe("");
      const check = manifestCli("artifacts", g.path, pinned);
      expect(check.status, what).toBe(1);
      expect(check.stderr, what).toContain(reason);
    }
    const pinned = writeManifest(g.path, g.manifest);
    expect(manifestCli("pin", g.path).stdout).toBe(`${pinned}\n`);
    expect(manifestCli("artifacts", g.path, pinned).status).toBe(0);
  });

  test("artifacts rechecks the bytes: changed package, or a second archive beside it, fail", () => {
    const g = gated("pinned-files");
    const pinned = writeManifest(g.path, g.manifest);
    const extra = join(g.dir, "package", "a-extra.tgz");
    writeFileSync(extra, "extra\n");
    const second = manifestCli("artifacts", g.path, pinned);
    expect(second.status).toBe(1);
    expect(second.stderr).toContain("a-extra.tgz");
    expect(second.stdout).toBe("");
    rmSync(extra);
    expect(manifestCli("artifacts", g.path, pinned).status).toBe(0);
    writeFileSync(g.pkg, "changed\n");
    const changed = manifestCli("artifacts", g.path, pinned);
    expect(changed.status).toBe(1);
    expect(changed.stderr).toContain("package: changed after it was recorded");
  });

  test("artifacts refuses a symlink or directory replacing a recorded artifact", () => {
    const g = gated("pinned-symlink");
    const pinned = writeManifest(g.path, g.manifest);
    const target = join(g.dir, "real-pkg");
    writeFileSync(target, "tested package\n");
    rmSync(g.pkg);
    symlinkSync(target, g.pkg);
    const link = manifestCli("artifacts", g.path, pinned);
    expect(link.status).toBe(1);
    expect(link.stderr).toContain("is not a regular file");
    rmSync(g.pkg);
    mkdirSync(g.pkg);
    const dir = manifestCli("artifacts", g.path, pinned);
    expect(dir.status).toBe(1);
    expect(dir.stderr).toContain("is not a regular file");
  });
});

describe.skipIf(NO_RELEASE_TOOLING)("benchProblems", () => {
  const runtime = (path: string) => ({
    path,
    version: "1",
    sqlite: "3.54.0",
    sha256: "e".repeat(64),
  });
  const GATE: Snapshot = {
    inputs: {
      available: true,
      clean: true,
      commit: "a".repeat(40),
      digest: "b".repeat(64),
      files: { "src/a.ts": `100644 ${"c".repeat(40)}` },
      dirty: [],
      untracked: [],
      errors: [],
    },
    runtimes: { available: true, bun: runtime("/bun"), node: runtime("/node"), errors: [] },
  };
  const measured = (options: Parameters<typeof plantedRecord>[0] = {}) => ({
    ...plantedRecord(options),
    identity: { before: GATE, after: GATE },
  });

  test("a complete passed record of the gated candidate, with valid samples, is a pass", () => {
    expect(benchProblems(GATE, measured())).toEqual([]);
  });

  test("the passed flag alone is never trusted: the strict verdict reruns on the record", () => {
    const bare = {
      complete: true,
      check: { passed: true },
      identity: { before: GATE, after: GATE },
    };
    expect(benchProblems(GATE, bare).length).toBeGreaterThan(0);
    expect(benchProblems(GATE, measured({ samples: false })).join("\n")).toContain(
      "strict verdict: bun warm find: no samples",
    );
    expect(benchProblems(GATE, measured({ findMs: 50.004 })).join("\n")).toContain(
      "strict verdict: bun warm find p95 is 50.004 ms, over the 50 ms budget",
    );
  });

  test("a gate snapshot that is not clean evidence, or a malformed record, fails", () => {
    const dirty = { ...GATE, inputs: { ...GATE.inputs, clean: false, untracked: ["src/b.ts"] } };
    expect(
      benchProblems(dirty, { ...measured(), identity: { before: dirty, after: dirty } }),
    ).toContain("gate snapshot: src/b.ts is not in HEAD");
    for (const malformed of [
      null,
      "record",
      { complete: true, check: { passed: true }, parameters: 1 },
    ]) {
      expect(benchProblems(GATE, malformed).length).toBeGreaterThan(0);
    }
    expect(benchProblems({} as Snapshot, measured()).length).toBeGreaterThan(0);
  });
});
