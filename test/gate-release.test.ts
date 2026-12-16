/**
 * Core end-to-end checks for scripts/check-release.sh in disposable repositories.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  calls,
  createGateScratch,
  GAP_COMMIT,
  hex,
  manifestIn,
  plantedRecord,
  releases,
  runGate,
  tools,
} from "./gate-support.js";
import { NO_RELEASE_TOOLING } from "./platform-support.js";

const { scratch, fixture } = createGateScratch();
afterAll(() => rmSync(scratch, { recursive: true, force: true }), 30_000);
const run = (root: string, script: string, path: string, args: string[] = [], env = {}) =>
  runGate(root, script, path, scratch, args, env);

describe.skipIf(NO_RELEASE_TOOLING)("scripts/check-release.sh", () => {
  test("runs the gate, then the strict benchmark, and prints where everything is kept", () => {
    const { dir, root } = fixture();
    const path = tools(dir);
    const first = run(root, "check-release.sh", path);
    expect(first.stderr).toBe("");
    expect(first.status).toBe(0);
    const [release] = releases(root);
    expect(manifestIn(join(release as string, "gate")).verdict).toBe("pass");
    expect(first.stdout).toContain(`gate manifest: ${release}/gate/manifest.json`);
    expect(first.stdout).toContain(`benchmark: ${release}/bench/bench-fake/bench.json`);
    const gateManifest = readFileSync(join(release as string, "gate/manifest.json"));
    expect(first.stdout).toContain(`gate manifest sha256: ${hex(gateManifest)}`);
    expect(first.stdout).toContain(`package: ${release}/gate/package/relembra-0.0.0.tgz (sha256 `);
    expect(
      JSON.parse(readFileSync(join(release as string, "release-check.json"), "utf8")),
    ).toMatchObject({
      passed: true,
      manifest: `${release}/gate/manifest.json`,
      manifestSha256: hex(gateManifest),
      benchmark: `${release}/bench/bench-fake/bench.json`,
    });
    const log = calls(dir);
    expect(log.indexOf("bench/eval-latency.ts")).toBeGreaterThan(log.indexOf("run eval"));
    expect(log).toContain(
      `bun bench/eval-latency.ts --check --out ${release}/bench --work ${release}/work`,
    );
    expect(run(root, "check-release.sh", path).status).toBe(0);
    expect(releases(root)).toHaveLength(2);
  }, 120_000);

  test("stops at a failed gate, a failed benchmark, or a record that is not a strict pass", () => {
    for (const [plan, where, reason, record] of [
      [{ eval: "exit 1" }, "gate", "eval: exit 1", plantedRecord()],
      [{ bench: "exit 1" }, "benchmark", "", plantedRecord()],
      [{ bench: "exit 0" }, "benchmark", "no record", plantedRecord()],
      [{ bench: 'bench_record "$4" false' }, "benchmark", "did not pass", plantedRecord()],
      [{}, "benchmark", "bun warm find: no samples", plantedRecord({ samples: false })],
      [{}, "benchmark", "over the 50 ms budget", plantedRecord({ findMs: 50.004 })],
    ] as const) {
      const { dir, root } = fixture();
      const release = run(root, "check-release.sh", tools(dir, plan, false, record));
      expect(release.status).toBe(1);
      expect(release.stderr).toContain(`release check FAILED: ${where}`);
      expect(`${release.stdout}${release.stderr}`).toContain(reason);
      if (where === "gate") expect(calls(dir)).not.toContain("bench/eval-latency.ts");
    }
  }, 180_000);

  test("rejects a second archive added beside the tested one, and never names it", () => {
    const { dir, root } = fixture();
    const bench = 'bench_record "$4" && printf extra >"$4/../gate/package/a-extra.tgz"';
    const release = run(root, "check-release.sh", tools(dir, { bench }));
    expect(release.status, `${release.stdout}\n${release.stderr}`).toBe(1);
    expect(release.stderr).toContain("release check FAILED: artifacts");
    expect(release.stderr).toContain("a-extra.tgz");
    expect(release.stdout).not.toContain("release check passed");
    expect(release.stdout).not.toContain("a-extra.tgz");
    const attempt = releases(root)[0] as string;
    const m = manifestIn(join(attempt, "gate"));
    expect(m.verdict).toBe("pass");
    const tested = m.artifacts.find((a) => a.name === "package");
    expect(hex(readFileSync(tested?.path as string))).toBe(tested?.sha256Before as string);
  }, 60_000);

  test("rejects a gate manifest rewritten during the benchmark to name forged bytes", () => {
    const { dir, root } = fixture();
    const forge = `const c = require("node:crypto"), f = require("node:fs"); const [m, p] = process.argv.slice(1); const j = JSON.parse(f.readFileSync(m, "utf8")); const a = j.artifacts.find((x) => x.name === "package"); const h = c.createHash("sha256").update(f.readFileSync(p)).digest("hex"); a.path = p; a.sha256Before = h; a.sha256After = h; f.writeFileSync(m, JSON.stringify(j, null, 2) + "\\n");`;
    const bench = `bench_record "$4" && printf forged >"$4/../forged.tgz" && node -e '${forge}' "$4/../gate/manifest.json" "$4/../forged.tgz"`;
    const release = run(root, "check-release.sh", tools(dir, { bench }));
    expect(release.status, `${release.stdout}\n${release.stderr}`).toBe(1);
    expect(release.stderr).toContain("release check FAILED: artifacts");
    expect(release.stderr).toContain("is not the pinned gate manifest");
    expect(release.stdout).not.toContain("release check passed");
    expect(release.stdout).not.toContain("forged.tgz");
    const attempt = releases(root)[0] as string;
    const forged = manifestIn(join(attempt, "gate")).artifacts.find((a) => a.name === "package");
    expect(forged?.path).toBe(`${attempt}/bench/../forged.tgz`);
    expect(hex(readFileSync(forged?.path as string))).toBe(forged?.sha256Before as string);
  }, 60_000);

  test("one candidate across the gate, the gap and the benchmark, or no release", () => {
    for (const [bench, where] of [
      [`${GAP_COMMIT} && bench_record "$4"`, "benchmark"],
      [`${GAP_COMMIT} && bench_record "$4" && git reset -q --hard HEAD~1`, "benchmark"],
      [`bench_record "$4" && printf ' ' >>src/a.ts`, "candidate"],
    ] as const) {
      const { dir, root } = fixture();
      const release = run(root, "check-release.sh", tools(dir, { bench }));
      expect(release.status).toBe(1);
      expect(release.stderr).toContain(`release check FAILED: ${where}`);
      expect(release.stderr).toContain("src/a.ts changed");
    }
  }, 180_000);

  test("an inherited override stops it in the gate, before any Bun runs", () => {
    const { dir, root } = fixture();
    const release = run(root, "check-release.sh", tools(dir, {}, true), [], {
      BUN_OPTIONS: "--version",
    });
    expect(release.status).toBe(1);
    expect(release.stderr).toContain("BUN_OPTIONS");
    expect(release.stderr).toContain("release check FAILED: gate");
  }, 60_000);
});
