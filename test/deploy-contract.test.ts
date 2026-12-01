/**
 * The review's cases for scripts/deploy.sh, written from docs/RELEASE.md and the release request:
 * what hmo must refuse, what prd must not publish, what a failed prd step must report, and
 * portability.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  type Artifact,
  cleanupFixtures,
  editManifest,
  editRecord,
  type Fixture,
  fixture,
  fullRun,
  ghCalls,
  git,
  hmo,
  pathEnv,
  planDir,
  prd,
  RUN,
  regenerateSums,
  runView,
  sha256,
  TAG,
  tagged,
  toolsEnv,
  VERSION,
} from "./deploy-support.js";
import { NO_RELEASE_TOOLING } from "./platform-support.js";

afterEach(cleanupFixtures);
// Each test spawns the script, which spawns git, node and bun many times; on a loaded runner
// (two cores, parallel workers) a run takes well over Bun's 5 s default.
setDefaultTimeout(60_000);

describe.skipIf(NO_RELEASE_TOOLING)("contract: hmo refuses a candidate it must not accept", () => {
  test("positive control: the unmodified fixture is accepted", () => {
    const f = fixture();
    const run = hmo(f);
    expect(run.stderr).toBe("");
    expect(run.status).toBe(0);
  });

  const refusals: [string, (f: Fixture) => void, string][] = [
    [
      "a manifest whose cli artifact is not verified",
      (f) =>
        editManifest(f, (m) => {
          (m.artifacts[0] as Artifact).verified = false;
        }),
      "no verified cli",
    ],
    [
      "a manifest whose package hash changed between before and after",
      (f) =>
        editManifest(f, (m) => {
          (m.artifacts[1] as Artifact).sha256After = "e".repeat(64);
        }),
      "no verified package",
    ],
    [
      "a gate record whose target is not production",
      (f) =>
        editRecord(f, (r) => {
          r.target = "staging";
        }),
      "no security gate record for tree",
    ],
    [
      "a waived gate record with no waivers array",
      (f) =>
        editRecord(f, (r) => {
          delete r.waivers;
        }),
      "waived with no waivers",
    ],
    [
      "a waiver with no expiry",
      (f) =>
        editRecord(f, (r) => {
          const [first] = r.waivers ?? [];
          if (first) delete first.expires;
        }),
      "waiver SEC-20 has no valid expiry",
    ],
    [
      // Compared as text, "3" > "2" would make a past day-first date read as the future.
      "a waiver whose expiry is a past date written day first",
      (f) =>
        editRecord(f, (r) => {
          const [first] = r.waivers ?? [];
          if (first) first.expires = "31/12/2025";
        }),
      "waiver SEC-20 has no valid expiry",
    ],
    [
      "a hosted run with zero jobs",
      (f) =>
        writeFileSync(join(f.fixtures, `run-view-${RUN}.json`), runView(f.commit, { jobs: [] })),
      `run ${RUN} has no jobs`,
    ],
    [
      "a hosted run whose JSON has no jobs key",
      (f) => {
        const view = JSON.parse(runView(f.commit));
        delete view.jobs;
        writeFileSync(join(f.fixtures, `run-view-${RUN}.json`), JSON.stringify(view));
      },
      `run ${RUN} has no jobs`,
    ],
    [
      "a release check with no gate/identity-before.json",
      (f) => rmSync(join(f.attempt, "gate", "identity-before.json")),
      "cannot compare the inputs",
    ],
    [
      "a tag that exists only in this checkout",
      (f) => git(f.repo, "tag", TAG),
      "already exists in this checkout",
    ],
    [
      "a retained archive named for another version",
      (f) => {
        const right = join(f.attempt, "gate", "package", `relembra-${VERSION}.tgz`);
        const wrong = join(f.attempt, "gate", "package", "relembra-9.9.9.tgz");
        copyFileSync(right, wrong);
        rmSync(right);
        editManifest(f, (m) => {
          (m.artifacts[1] as Artifact).path = wrong;
        });
      },
      "relembra-9.9.9.tgz, not relembra-1.2.3-test.1.tgz",
    ],
    [
      "a release check whose marker says it did not pass",
      (f) =>
        writeFileSync(
          join(f.attempt, "release-check.json"),
          JSON.stringify({ passed: false, manifestSha256: "0".repeat(64) }),
        ),
      "release check did not pass",
    ],
    [
      // A checksum file that names other files, each correct, vouches for nothing about relembra.
      "a hosted artifact whose checksum file names another file",
      (f) => {
        const dir = join(f.fixtures, "artifacts", "relembra-cli-linux-x64");
        writeFileSync(join(dir, "other"), "x");
        writeFileSync(join(dir, "relembra.sha256"), `${sha256("x")}  other\n`);
        writeFileSync(join(dir, "relembra"), "altered binary\n");
      },
      "relembra-cli-linux-x64: relembra.sha256 has no entry for relembra",
    ],
    [
      // Date.parse turns 2027-02-29 into March 1; a date that does not exist is not an expiry.
      "a waiver expiring on an impossible calendar date",
      (f) =>
        editRecord(f, (r) => {
          const [first] = r.waivers ?? [];
          if (first) first.expires = "2027-02-29T00:00:00Z";
        }),
      "waiver SEC-20 has no valid expiry",
    ],
    [
      "a waiver expiring at an hour with an offset, not UTC",
      (f) =>
        editRecord(f, (r) => {
          const [first] = r.waivers ?? [];
          if (first) first.expires = "2999-01-01T00:00:00-03:00";
        }),
      "waiver SEC-20 has no valid expiry",
    ],
    [
      "a gate manifest whose candidate digest disagrees even if identity-before.json matches disk",
      (f) =>
        editManifest(f, (m) => {
          (m as unknown as { candidate: { digest: string } }).candidate.digest = "f".repeat(64);
        }),
      "inputs changed since the release check",
    ],
    [
      "a hosted artifact whose checksum file has duplicate entries for the binary",
      (f) => {
        const dir = join(f.fixtures, "artifacts", "relembra-cli-linux-x64");
        const sum = sha256(readFileSync(join(dir, "relembra")));
        writeFileSync(
          join(dir, "relembra.sha256"),
          `${sum}  relembra\n${"0".repeat(64)}  relembra\n`,
        );
      },
      "duplicate entries for relembra",
    ],
    [
      "a hosted run containing only the informational pi-durable job",
      (f) =>
        writeFileSync(
          join(f.fixtures, `run-view-${RUN}.json`),
          runView(f.commit, {
            jobs: [{ name: "pi-durable (latest, informational)", conclusion: "failure" }],
          }),
        ),
      `run ${RUN} has no required jobs`,
    ],
  ];
  for (const [name, arrange, message] of refusals) {
    test(`refuses ${name}`, () => {
      const f = fixture();
      arrange(f);
      const run = hmo(f);
      expect(run.stderr).toContain(message);
      expect({ status: run.status, plan: existsSync(join(planDir(f), "plan.json")) }).toEqual({
        status: 1,
        plan: false,
      });
    });
  }

  test("accepts a hosted run where only the informational pi-durable job failed", () => {
    const f = fixture();
    const view = JSON.parse(runView(f.commit));
    view.jobs.push({ name: "pi-durable (latest, informational)", conclusion: "failure" });
    writeFileSync(join(f.fixtures, `run-view-${RUN}.json`), JSON.stringify(view));
    const run = hmo(f);
    expect(run.stderr).toBe("");
    expect(run.status).toBe(0);
  });

  test("gate_check ignores a corrupt unrelated sibling, refuses corrupt current commit record, and prefers dated records at equal priority", () => {
    const f = fixture();
    const badDir = join(f.repo, ".scratch", "security-gate", "0000000-corrupt");
    mkdirSync(badDir, { recursive: true });
    writeFileSync(join(badDir, "production.json"), "{not valid json");
    // Give both tree-matching records non-HEAD commits (equal commit priority) so date order decides.
    const tree = git(f.repo, "rev-parse", "HEAD^{tree}");
    const undatedDir = join(f.repo, ".scratch", "security-gate", "1111111-undated");
    mkdirSync(undatedDir, { recursive: true });
    writeFileSync(
      join(undatedDir, "production.json"),
      JSON.stringify({
        schema: 1,
        target: "production",
        commit: "1".repeat(40),
        tree,
        verdict: "blocked",
        independent_acceptance: "blocked",
        created_at: "2026-11-20T00:00:00Z",
      }),
    );
    editRecord(f, (r) => {
      (r as unknown as { commit: string }).commit = "2".repeat(40);
      // Fractional seconds must sort newer than the same whole second without fractional seconds.
      (r as unknown as { created_at?: string }).created_at = "2026-11-20T00:00:00.500Z";
    });
    const run = hmo(f);
    expect(run.stderr).toBe("");
    expect(run.status).toBe(0);

    // Corrupting the current commit's own record must be refused rather than falling back to a sibling.
    const backup = join(f.repo, ".scratch", "security-gate", "2222222-valid");
    mkdirSync(backup, { recursive: true });
    copyFileSync(
      join(f.repo, ".scratch", "security-gate", f.commit, "production.json"),
      join(backup, "production.json"),
    );
    writeFileSync(
      join(f.repo, ".scratch", "security-gate", f.commit, "production.json"),
      "{corrupt current commit",
    );
    rmSync(planDir(f), { recursive: true, force: true });
    const corruptCurrent = hmo(f);
    expect(corruptCurrent.status).toBe(1);
    expect(corruptCurrent.stderr).toContain("is unreadable");
  });
});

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
      // The release is public; telling the operator to delete it and its tag would be wrong.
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

    // G-6: runs are kept only from `since` on. A local clock ahead of GitHub's must not hide the
    // release's own runs, so `since` is GitHub's time, read before anything is published.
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
          // A date first on PATH whose UTC clock runs 10 minutes ahead; anything else is the real one.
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

    // A node first on PATH that, for the clock reading only, adds a stderr line or replaces stdout.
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
      // While the release.yml run is watched, someone else's merge reaches main.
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

    test("refuses a prerelease staged under latest and a stable release staged under beta", () => {
      const pre = fixture();
      expect(hmo(pre).status).toBe(0);
      writeFileSync(
        join(pre.fixtures, "log-900.txt"),
        readFileSync(join(pre.fixtures, "log-900.txt"), "utf8").replace(
          "with tag beta",
          "with tag latest",
        ),
      );
      const preRun = prd(pre);
      expect(preRun.status).toBe(1);
      expect(preRun.stderr).toContain("staged under latest");
      expect(preRun.stderr).toContain("npm stage reject");

      const stable = fixture({ version: "1.2.3" });
      expect(hmo(stable).status).toBe(0);
      writeFileSync(
        join(stable.fixtures, "log-900.txt"),
        readFileSync(join(stable.fixtures, "log-900.txt"), "utf8").replace(
          "with tag latest",
          "with tag beta",
        ),
      );
      const stableRun = prd(stable);
      expect(stableRun.status).toBe(1);
      expect(stableRun.stderr).toContain("staged under beta, not latest");
      expect(stableRun.stderr).toContain("npm stage reject");
    });

    test("refuses when origin/main moved since hmo, before tagging", () => {
      const f = fixture();
      expect(hmo(f).status).toBe(0);
      // The remote advances; this checkout stays on the planned commit.
      git(f.repo, "commit", "-q", "--allow-empty", "-m", "someone else's merge");
      git(f.repo, "push", "-q", "origin", "main");
      git(f.repo, "reset", "-q", "--hard", "HEAD~1");
      expect(git(f.repo, "rev-parse", "HEAD")).toBe(f.commit);
      writeFileSync(f.log, "");
      const run = prd(f);
      expect(run.status).toBe(1);
      expect(run.stderr).toContain("origin/main is now");
      expect(run.stderr).toContain("pages.yml would publish it");
      expect({ tagged: tagged(f), gh: ghCalls(f) }).toEqual({ tagged: false, gh: [] });
    });
  },
);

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

  // The shebang is `/usr/bin/env bash`, which on a stock Mac is bash 3.2: the script runs there.
  // Collected on every platform, so the name must not touch stdout where /bin/bash is absent.
  const system = spawnSync("/bin/bash", ["-c", 'echo "$BASH_VERSINFO"'], { encoding: "utf8" });
  const major = system.status === 0 ? system.stdout.trim() : "absent";
  test.skipIf(system.status !== 0)(`the system /bin/bash (major ${major})`, () => {
    const f = fixture({ version: "1.2.3" });
    expect(fullRun(f, f.env, "/bin/bash")).toEqual({ hmo: 0, prd: 0, stderr: "" });
  });
});

describe("contract: ci.yml release-artifact run never installs @latest", () => {
  test("every job installing @latest or running bun add excludes push events", () => {
    const ci = readFileSync(join(import.meta.dir, "..", ".github", "workflows", "ci.yml"), "utf8");
    const jobsSection = ci.slice(ci.indexOf("\njobs:\n") + "\njobs:\n".length);
    const jobBlocks = jobsSection.split(/\n(?= {2}[a-zA-Z0-9_-]+:\n)/);
    const unpinned = jobBlocks.filter((block) => /\bbun add\b|@latest\b/.test(block));
    expect(unpinned.length).toBeGreaterThan(0);
    for (const block of unpinned) {
      expect(block).toMatch(/^ {4}if: github\.event_name != 'push'$/m);
    }
  });
});

// pages.yml deploys the tip of main at dispatch time. Unless the run is bound to the gated
// commit, a merge between deploy.sh's origin/main check and the dispatch would publish an
// ungated tree.
describe.skipIf(NO_RELEASE_TOOLING)(
  "contract: pages.yml publishes only the dispatched commit",
  () => {
    type Step = { uses?: string; run?: string; env?: Record<string, string> };
    const pages = Bun.YAML.parse(
      readFileSync(join(import.meta.dir, "..", ".github", "workflows", "pages.yml"), "utf8"),
    ) as {
      on: { workflow_dispatch: { inputs?: Record<string, { required?: boolean; type?: string }> } };
      jobs: { build: { steps: Step[] }; deploy: { needs: string } };
    };
    const steps = pages.jobs.build.steps;
    const guard = steps[0] as Step;
    const SHA = "0123456789abcdef0123456789abcdef01234567";
    const runGuard = (githubSha: string, input: string, githubRef = "refs/heads/main") =>
      spawnSync("bash", ["-e", "-c", guard.run ?? "exit 0"], {
        env: {
          PATH: process.env["PATH"] ?? "",
          GITHUB_REF: githubRef,
          GITHUB_SHA: githubSha,
          EXPECTED_SHA: input,
        },
        encoding: "utf8",
      });

    test("the dispatch requires a sha input, checked before checkout, and deploy needs the build", () => {
      expect(pages.on.workflow_dispatch.inputs?.["sha"]).toMatchObject({
        required: true,
        type: "string",
      });
      expect(guard.uses).toBeUndefined();
      // biome-ignore lint/suspicious/noTemplateCurlyInString: GitHub Actions expression syntax
      expect(guard.env?.["EXPECTED_SHA"]).toBe("${{ inputs.sha }}");
      // The input reaches the script only through env, never interpolated into it.
      for (const step of steps) expect(step.run ?? "").not.toContain("${{");
      expect(steps.findIndex((s) => s.uses?.startsWith("actions/checkout@"))).toBeGreaterThan(0);
      expect(pages.jobs.deploy.needs).toBe("build");
    });

    test("the guard passes the gated commit on refs/heads/main and fails any other ref or SHA", () => {
      expect(runGuard(SHA, SHA).status).toBe(0);
      for (const badRef of ["", "refs/heads/release/1.0.0-beta.15", "refs/tags/v1.0.0-beta.15"]) {
        const wrongRef = runGuard(SHA, SHA, badRef);
        expect(wrongRef.status).not.toBe(0);
        expect(wrongRef.stdout + wrongRef.stderr).toContain("not refs/heads/main");
      }
      const other = runGuard(SHA, `${SHA.slice(0, 39)}8`);
      expect(other.status).not.toBe(0);
      expect(other.stdout + other.stderr).toContain("not the gated commit");
      for (const bad of ["", SHA.slice(0, 7), SHA.toUpperCase(), `${SHA}\n`, `${SHA} `]) {
        expect(runGuard(SHA, bad).status).not.toBe(0);
      }
    });
  },
);
