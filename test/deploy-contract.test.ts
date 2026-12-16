/**
 * The review's cases for scripts/deploy.sh, written from docs/RELEASE.md and the release request:
 * what hmo must refuse, what prd must not publish, what a failed prd step must report, and
 * portability.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  type Artifact,
  cleanupFixtures,
  editManifest,
  editRecord,
  type Fixture,
  fixture,
  git,
  hmo,
  planDir,
  RUN,
  runView,
  sha256,
  TAG,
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
