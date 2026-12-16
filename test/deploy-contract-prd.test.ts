/**
 * scripts/deploy.sh prd byte-binding and quoting/portability contracts.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  cleanupFixtures,
  fixture,
  fullRun,
  ghCalls,
  git,
  hmo,
  pathEnv,
  planDir,
  prd,
  regenerateSums,
  tagged,
  toolsEnv,
  VERSION,
} from "./deploy-support.js";
import { NO_RELEASE_TOOLING } from "./platform-support.js";

afterEach(cleanupFixtures);
setDefaultTimeout(60_000);

describe.skipIf(NO_RELEASE_TOOLING)("contract: prd publishes only hmo's bytes", () => {
  for (const asset of [
    "relembra-linux-x64",
    "relembra-darwin-arm64",
    `relembra-${VERSION}.tgz`,
    "relembra-windows-arm64.exe",
  ]) {
    test(`refuses ${asset} swapped after hmo with SHA256SUMS regenerated, before tagging`, () => {
      const f = fixture();
      expect(hmo(f).status).toBe(0);
      writeFileSync(join(planDir(f), asset), "other bytes\n");
      regenerateSums(planDir(f));
      writeFileSync(f.log, "");
      const run = prd(f);
      expect(run.stderr).toContain(asset);
      expect({ status: run.status, tagged: tagged(f), gh: ghCalls(f) }).toEqual({
        status: 1,
        tagged: false,
        gh: [],
      });
    });
  }

  test("refuses a SHA256SUMS rewritten with the same entries in another order", () => {
    const f = fixture();
    expect(hmo(f).status).toBe(0);
    const sums = join(planDir(f), "SHA256SUMS");
    const text = readFileSync(sums, "utf8");
    writeFileSync(sums, `${text.trimEnd().split("\n").reverse().join("\n")}\n`);
    const run = prd(f);
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("SHA256SUMS");
    expect(tagged(f)).toBe(false);
  });

  test("refuses a deleted notes.md, before tagging", () => {
    const f = fixture();
    expect(hmo(f).status).toBe(0);
    rmSync(join(planDir(f), "notes.md"));
    const run = prd(f);
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("notes.md is missing");
    expect(tagged(f)).toBe(false);
  });

  test("refuses HEAD moved to another commit with the same tree, pushed", () => {
    const f = fixture();
    expect(hmo(f).status).toBe(0);
    git(f.repo, "commit", "-q", "--allow-empty", "-m", "same tree");
    git(f.repo, "push", "-q", "origin", "main");
    expect(git(f.repo, "rev-parse", "HEAD^{tree}")).toBe(git(f.repo, "rev-parse", "HEAD~1^{tree}"));
    const run = prd(f);
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("plan is for");
    expect(tagged(f)).toBe(false);
  });
});

describe.skipIf(NO_RELEASE_TOOLING)("contract: quoting and portability", () => {
  test("a checkout under a path with spaces", () => {
    const f = fixture({ parent: "with space/and  two" });
    expect(fullRun(f, f.env)).toEqual({ hmo: 0, prd: 0, stderr: "" });
  });

  test("the shasum branch (no sha256sum or sha1sum on PATH)", { timeout: 120_000 }, () => {
    const f = fixture();
    const env = toolsEnv(f, ["sha256sum", "sha1sum"]);
    expect(spawnSync("bash", ["-c", "command -v sha256sum"], { env }).status).not.toBe(0);
    expect(spawnSync("bash", ["-c", "command -v shasum"], { env }).status).toBe(0);
    expect(fullRun(f, env)).toEqual({ hmo: 0, prd: 0, stderr: "" });
  });

  test("the sha256sum branch, with only the tools the script names", { timeout: 120_000 }, () => {
    const f = fixture();
    const env = toolsEnv(f, []);
    if (spawnSync("bash", ["-c", "command -v sha256sum"], { env }).status !== 0) return;
    expect(fullRun(f, env)).toEqual({ hmo: 0, prd: 0, stderr: "" });
  });

  const gnu = ["/opt/homebrew/bin/gsha256sum", "/opt/homebrew/bin/gsha1sum"];
  test.skipIf(!gnu.every((p) => existsSync(p)))("GNU coreutils sha256sum and sha1sum", () => {
    const f = fixture();
    const shim = join(f.fixtures, "..", "gnu");
    mkdirSync(shim);
    for (const p of gnu) symlinkSync(p, join(shim, (p.split("/").pop() as string).slice(1)));
    const env = pathEnv(f, [shim], []);
    const which = spawnSync("bash", ["-c", "sha256sum --version"], { env, encoding: "utf8" });
    expect(which.stdout).toContain("GNU coreutils");
    expect(fullRun(f, env)).toEqual({ hmo: 0, prd: 0, stderr: "" });
  });

  const system = spawnSync("/bin/bash", ["-c", 'echo "$BASH_VERSINFO"'], { encoding: "utf8" });
  const major = system.status === 0 ? system.stdout.trim() : "absent";
  test.skipIf(system.status !== 0)(`the system /bin/bash (major ${major})`, () => {
    const f = fixture({ version: "1.2.3" });
    expect(fullRun(f, f.env, "/bin/bash")).toEqual({ hmo: 0, prd: 0, stderr: "" });
  });
});
