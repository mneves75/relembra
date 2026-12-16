/**
 * scripts/deploy.sh prd failure-reporting and state safety contracts.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  cleanupFixtures,
  editRecord,
  fixture,
  ghCalls,
  git,
  hmo,
  planDir,
  prd,
  TAG,
  tagged,
  VERSION,
} from "./deploy-support.js";
import { NO_RELEASE_TOOLING } from "./platform-support.js";

afterEach(cleanupFixtures);
setDefaultTimeout(60_000);

describe.skipIf(NO_RELEASE_TOOLING)(
  "contract: a failed prd step is reported with its state",
  () => {
    test("a failed draft download names the rollback and publishes nothing", () => {
      const f = fixture();
      expect(hmo(f).status).toBe(0);
      writeFileSync(join(f.fixtures, "fail-draft-download"), "");
      const run = prd(f);
      expect(run.status).toBe(1);
      expect(run.stderr).toContain("HTTP 502");
      expect(run.stderr).toContain("nothing is published");
      expect(run.stderr).toContain(`gh release delete ${TAG} --yes`);
      expect(run.stderr).toContain(`git push --delete origin ${TAG}`);
      expect(existsSync(join(f.fixtures, "state-published"))).toBe(false);
      expect(ghCalls(f)).not.toContainEqual(`release edit ${TAG} --draft=false`);
    });

    test("a failed edit that GitHub did not apply names the rollback", () => {
      const f = fixture();
      expect(hmo(f).status).toBe(0);
      writeFileSync(join(f.fixtures, "fail-edit"), "");
      const run = prd(f);
      expect(run.status).toBe(1);
      expect(run.stderr).toContain("HTTP 500");
      expect(run.stderr).toContain("nothing is published");
      expect(existsSync(join(planDir(f), "published.json"))).toBe(false);
    });

    test("a failed edit that GitHub did apply says the release is live, not that nothing is", () => {
      const f = fixture();
      expect(hmo(f).status).toBe(0);
      writeFileSync(join(f.fixtures, "fail-edit-applied"), "");
      const run = prd(f);
      expect(run.status).toBe(1);
      expect(existsSync(join(f.fixtures, "state-published"))).toBe(true);
      expect(run.stderr).not.toContain("nothing is published");
      expect(run.stderr).toContain("the release is live");
      expect(run.stderr).toContain("release.yml");
    });

    test("no release.yml run in time stops before watching a run", { timeout: 20_000 }, () => {
      const f = fixture();
      expect(hmo(f).status).toBe(0);
      writeFileSync(join(f.fixtures, "run-list-release.yml.json"), "[]");
      const run = prd(f);
      expect(run.status).toBe(1);
      expect(run.stderr).toContain("no release.yml run for");
      expect(ghCalls(f)).not.toContainEqual("run watch  --exit-status");
      expect(ghCalls(f).some((c) => c.startsWith("workflow run pages.yml"))).toBe(false);
    });

    test("a failed release.yml run is reported with the rerun command", () => {
      const f = fixture();
      expect(hmo(f).status).toBe(0);
      writeFileSync(join(f.fixtures, "fail-watch-900"), "");
      const run = prd(f);
      expect(run.status).toBe(1);
      expect(run.stderr).toContain("release.yml run 900 failed");
      expect(run.stderr).toContain("gh run rerun 900");
    });

    test("a failed edit whose readback also fails is an unknown state, not a rollback", () => {
      const f = fixture();
      expect(hmo(f).status).toBe(0);
      writeFileSync(join(f.fixtures, "fail-edit-applied"), "");
      writeFileSync(join(f.fixtures, "fail-view"), "");
      const run = prd(f);
      expect(run.status).toBe(1);
      expect(run.stderr).toContain("state is unknown");
      expect(run.stderr).toContain(`gh release view ${TAG}`);
      expect(run.stderr).not.toContain("nothing is published");
      expect(run.stderr).not.toContain("git push --delete");
    });

    test("stops before the Pages dispatch when origin/main moves during publication", () => {
      const f = fixture();
      expect(hmo(f).status).toBe(0);
      writeFileSync(
        join(f.fixtures, "on-watch"),
        `#!/bin/sh\nset -e\ncd '${f.repo}'\ngit commit -q --allow-empty -m "merged meanwhile"\ngit push -q origin main\ngit reset -q --hard HEAD~1\n`,
      );
      chmodSync(join(f.fixtures, "on-watch"), 0o755);
      const run = prd(f);
      expect(run.status).toBe(1);
      expect(run.stderr).toContain("origin/main moved");
      expect(run.stderr).toContain("the release is live");
      expect(ghCalls(f).some((c) => c.startsWith("workflow run pages.yml"))).toBe(false);
      expect(existsSync(join(planDir(f), "published.json"))).toBe(false);
    });

    test("refuses to publish when a waiver expired since hmo", () => {
      const f = fixture();
      expect(hmo(f).status).toBe(0);
      editRecord(f, (r) => {
        const [first] = r.waivers ?? [];
        if (first) first.expires = "2026-01-01T00:00:00Z";
      });
      writeFileSync(f.log, "");
      const run = prd(f);
      expect(run.status).toBe(1);
      expect(run.stderr).toContain("waiver SEC-20 expired 2026-01-01T00:00:00Z");
      expect({ tagged: tagged(f), gh: ghCalls(f) }).toEqual({ tagged: false, gh: [] });
    });

    test("refuses to publish when the gate record changed since hmo", () => {
      const f = fixture();
      expect(hmo(f).status).toBe(0);
      editRecord(f, (r) => {
        r.waivers = [{ id: "SEC-20", expires: "2999-01-01T00:00:00Z" }];
      });
      const run = prd(f);
      expect(run.status).toBe(1);
      expect(run.stderr).toContain("security gate record changed since hmo");
      expect(tagged(f)).toBe(false);
    });

    for (const [version, expected, observed] of [
      [VERSION, "beta", "latest"],
      [VERSION, "beta", "next"],
      ["1.2.3", "latest", "beta"],
    ] as const) {
      test(`refuses ${version} staged under ${observed} instead of ${expected}`, () => {
        const f = fixture({ version });
        expect(hmo(f).status).toBe(0);
        const log = join(f.fixtures, "log-900.txt");
        writeFileSync(
          log,
          readFileSync(log, "utf8").replace(`with tag ${expected}`, `with tag ${observed}`),
        );
        const run = prd(f);
        expect(run.status).toBe(1);
        expect(run.stderr).toContain(`staged under ${observed}, not ${expected}`);
        expect(run.stderr).toContain("npm stage reject");
        expect(ghCalls(f).some((c) => c.startsWith("workflow run pages.yml"))).toBe(false);
      });
    }

    test("refuses when origin/main moved since hmo, before tagging", () => {
      const f = fixture();
      expect(hmo(f).status).toBe(0);
      git(f.repo, "commit", "-q", "--allow-empty", "-m", "someone else's merge");
      git(f.repo, "push", "-q", "origin", "main");
      git(f.repo, "reset", "-q", "--hard", "HEAD~1");
      expect(git(f.repo, "rev-parse", "HEAD")).toBe(f.commit);
      writeFileSync(f.log, "");
      const run = prd(f);
      expect(run.status).toBe(1);
      expect(run.stderr).toContain("origin/main is now");
      expect(run.stderr).toContain("redo hmo on the new main");
      expect({ tagged: tagged(f), gh: ghCalls(f) }).toEqual({ tagged: false, gh: [] });
    });
  },
);
