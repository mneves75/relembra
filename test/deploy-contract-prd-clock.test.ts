/**
 * scripts/deploy.sh prd GitHub clock, Pages watch, and site version-verification contracts.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  cleanupFixtures,
  type Fixture,
  fixture,
  ghCalls,
  hmo,
  pathEnv,
  planDir,
  prd,
  TAG,
} from "./deploy-support.js";
import { NO_RELEASE_TOOLING } from "./platform-support.js";

afterEach(cleanupFixtures);
setDefaultTimeout(60_000);

describe.skipIf(NO_RELEASE_TOOLING)(
  "contract: a failed prd step is reported with its state (clock and pages)",
  () => {
    const seconds = (ms: number) => new Date(ms).toISOString().replace(/\.\d+Z$/, "Z");
    const shells = ["bash", "/bin/bash"];
    for (const shell of shells) {
      test.skipIf(shell !== "bash" && !existsSync(shell))(
        `a local clock 10 minutes ahead of GitHub's still finds the release's runs (${shell})`,
        () => {
          const f = fixture();
          expect(hmo(f, f.env, shell).status).toBe(0);
          const now = Date.now();
          writeFileSync(join(f.fixtures, "date-header"), new Date(now - 5_000).toUTCString());
          const run = (databaseId: number, event: string) => ({
            databaseId,
            headSha: f.commit,
            event,
            createdAt: seconds(now),
            status: "completed",
            conclusion: "success",
          });
          writeFileSync(
            join(f.fixtures, "run-list-release.yml.json"),
            JSON.stringify([run(900, "release")]),
          );
          writeFileSync(
            join(f.fixtures, "run-list-pages.yml.json"),
            JSON.stringify([run(901, "workflow_dispatch")]),
          );
          const realDate = spawnSync("sh", ["-c", "command -v date"], { encoding: "utf8" });
          const shim = join(f.fixtures, "..", "fast-clock");
          mkdirSync(shim);
          writeFileSync(
            join(shim, "date"),
            `#!/bin/sh\ncase "$1" in -u) echo '${seconds(now + 600_000)}' ;; *) exec '${realDate.stdout.trim()}' "$@" ;; esac\n`,
          );
          chmodSync(join(shim, "date"), 0o755);
          const env = pathEnv(f, [shim], []);
          expect(spawnSync("sh", ["-c", "date -u +%Y"], { env, encoding: "utf8" }).stdout).toBe(
            `${seconds(now + 600_000)}\n`,
          );
          const result = prd(f, env, shell);
          expect(result.stderr).toBe("");
          expect(result.status).toBe(0);
          expect(ghCalls(f)).toContain("run watch 900 --exit-status");
        },
      );
    }

    const clockNode = (f: Fixture, body: string) => {
      const realNode = spawnSync("sh", ["-c", "command -v node"], { encoding: "utf8" });
      const dir = join(f.fixtures, "..", "clock-node");
      mkdirSync(dir);
      writeFileSync(
        join(dir, "node"),
        `#!/bin/sh\ncase "$*" in *"no valid Date header"*) ${body} ;; esac\nexec '${realNode.stdout.trim()}' "$@"\n`,
      );
      chmodSync(join(dir, "node"), 0o755);
      return pathEnv(f, [dir], []);
    };
    for (const shell of shells) {
      test.skipIf(shell !== "bash" && !existsSync(shell))(
        `a warning node prints on stderr while reading GitHub's clock does not hide the runs (${shell})`,
        () => {
          const f = fixture();
          expect(hmo(f, f.env, shell).status).toBe(0);
          const env = clockNode(f, "echo 'Debugger listening on ws://127.0.0.1:9229/x' >&2");
          const run = prd(f, env, shell);
          expect(run.stderr).toContain("Debugger listening");
          expect(run.stderr).not.toContain("no release.yml run");
          expect(run.status).toBe(0);
          expect(ghCalls(f)).toContain("run watch 900 --exit-status");
        },
      );

      test.skipIf(shell !== "bash" && !existsSync(shell))(
        `a clock reading that is not one UTC timestamp is refused before publishing (${shell})`,
        () => {
          const f = fixture();
          expect(hmo(f, f.env, shell).status).toBe(0);
          const env = clockNode(f, "printf '2026-11-10T20:00:00Z\\nextra'; exit 0");
          const run = prd(f, env, shell);
          expect(run.status).toBe(1);
          expect(run.stderr).toContain("cannot read GitHub's clock");
          expect(run.stderr).toContain("nothing is published");
          expect(existsSync(join(f.fixtures, "state-published"))).toBe(false);
          expect(ghCalls(f)).not.toContainEqual(`release edit ${TAG} --draft=false`);
        },
      );
    }

    const badDates: [string, (f: Fixture) => void, string][] = [
      [
        "GitHub's clock cannot be read",
        (f) => writeFileSync(join(f.fixtures, "fail-api"), ""),
        "HTTP 502",
      ],
      [
        "a Date header that is not an HTTP date",
        (f) => writeFileSync(join(f.fixtures, "date-header"), "yesterday"),
        "cannot read GitHub's clock",
      ],
      [
        "a Date header for a day that does not exist",
        (f) => writeFileSync(join(f.fixtures, "date-header"), "Mon, 30 Feb 2026 10:00:00 GMT"),
        "cannot read GitHub's clock",
      ],
    ];
    for (const [name, arrange, message] of badDates) {
      test(`${name}: refused before publishing, with the rollback`, () => {
        const f = fixture();
        expect(hmo(f).status).toBe(0);
        arrange(f);
        const run = prd(f);
        expect(run.status).toBe(1);
        expect(run.stderr).toContain(message);
        expect(run.stderr).toContain("nothing is published");
        expect(existsSync(join(f.fixtures, "state-published"))).toBe(false);
        expect(ghCalls(f)).not.toContainEqual(`release edit ${TAG} --draft=false`);
      });
    }

    test("no pages.yml run in time fails prd and writes no published.json", {
      timeout: 20_000,
    }, () => {
      const f = fixture();
      expect(hmo(f).status).toBe(0);
      writeFileSync(join(f.fixtures, "run-list-pages.yml.json"), "[]");
      const run = prd(f);
      expect(run.stderr).toContain("no pages.yml run for");
      expect({
        status: run.status,
        published: existsSync(join(planDir(f), "published.json")),
      }).toEqual({ status: 1, published: false });
      expect(ghCalls(f)).not.toContainEqual("run watch  --exit-status");
    });

    test("a site still naming only a prerelease does not count as naming the stable version", () => {
      const f = fixture({ version: "1.2.3" });
      expect(hmo(f).status).toBe(0);
      writeFileSync(
        join(f.fixtures, "page.html"),
        "<html><body>Version 1.2.3-beta.1. Also 1.2.34 and 1.2.3.9 and v1.2.3x.</body></html>",
      );
      const run = prd(f);
      expect(run.status).toBe(1);
      expect(run.stderr).toContain("the site does not name 1.2.3");
      expect(existsSync(join(planDir(f, "1.2.3"), "published.json"))).toBe(false);
    });

    test("the stable version is counted whole, with punctuation around it", () => {
      const f = fixture({ version: "1.2.3" });
      expect(hmo(f).status).toBe(0);
      writeFileSync(
        join(f.fixtures, "page.html"),
        '<html><body>Version 1.2.3. Install relembra 1.2.3, or "1.2.3"; not 1.2.3-beta.1.</body></html>',
      );
      const run = prd(f);
      expect(run.stderr).toBe("");
      expect(run.status).toBe(0);
      expect(
        JSON.parse(readFileSync(join(planDir(f, "1.2.3"), "published.json"), "utf8"))
          .siteVersionMentions,
      ).toBe(3);
    });
  },
);
