/**
 * Contract tests for .github/workflows/ci.yml: every required status check on main keeps its exact
 * name, and Unix test jobs never wait for Windows CLI builds.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

interface WorkflowJob {
  readonly name?: string;
  readonly "runs-on"?: string;
  readonly if?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly steps?: readonly {
    readonly run?: string;
    readonly env?: Readonly<Record<string, string>>;
  }[];
  readonly needs?: string | readonly string[];
  readonly strategy?: {
    readonly matrix?: Readonly<Record<string, unknown>>;
  };
}

interface Workflow {
  readonly jobs: Readonly<Record<string, WorkflowJob>>;
}

const REQUIRED_CHECKS = [
  "bun (macos-latest)",
  "bun (ubuntu-24.04-arm)",
  "bun (ubuntu-latest, postgres)",
  "bun (windows-11-arm)",
  "bun (windows-latest)",
  "check",
  "cli binary (macos-latest)",
  "cli binary (ubuntu-24.04-arm)",
  "cli binary (ubuntu-latest)",
  "cli binary (windows-11-arm)",
  "cli binary (windows-latest)",
  "eval (synthetic set)",
  "gitleaks",
  "node (24.16)",
  "node (26)",
  "node (windows-11-arm, 24.16)",
  "node (windows-11-arm, 26)",
  "node (windows-latest, 24.16)",
  "node (windows-latest, 26)",
  "sbom",
  "zizmor",
] as const;

function expandMatrix(matrix: Readonly<Record<string, unknown>>): Record<string, string>[] {
  if (Array.isArray(matrix["include"])) {
    return matrix["include"].map((entry) =>
      Object.fromEntries(
        Object.entries(entry as Record<string, unknown>).map(([k, v]) => [k, String(v)]),
      ),
    );
  }
  const axes = Object.entries(matrix).map(([key, values]) =>
    (values as readonly unknown[]).map((value) => [key, String(value)] as const),
  );
  return axes.reduce<Record<string, string>[]>(
    (rows, axis) => rows.flatMap((row) => axis.map(([key, val]) => ({ ...row, [key]: val }))),
    [{}],
  );
}

function expandJobNames(jobId: string, job: WorkflowJob): string[] {
  const template = job.name ?? jobId;
  const rows = job.strategy?.matrix ? expandMatrix(job.strategy.matrix) : [{}];
  return rows.map((row) =>
    template.replace(/\$\{\{\s*matrix\.([a-zA-Z0-9_]+)\s*\}\}/g, (_, key: string) => {
      if (!(key in row)) throw new Error(`missing matrix key ${key} in ${jobId}`);
      return row[key] ?? "";
    }),
  );
}

function loadWorkflow(): Workflow {
  const raw = readFileSync(join(import.meta.dir, "..", ".github", "workflows", "ci.yml"), "utf8");
  return Bun.YAML.parse(raw) as Workflow;
}

describe("contract: ci.yml required checks and DAG", () => {
  test("all 21 required status check names on main match character-for-character", () => {
    const workflow = loadWorkflow();
    const expanded = Object.entries(workflow.jobs).flatMap(([id, job]) => expandJobNames(id, job));
    for (const check of REQUIRED_CHECKS) {
      expect(expanded).toContain(check);
    }
    expect(expanded).toContain("attest cli binaries");
    expect(expanded).toContain("pi-durable (latest, informational)");
    expect(new Set(expanded).size).toBe(expanded.length);
  });

  for (const [job, os, platform] of [
    ["bun-windows", "windows-latest", "windows-x64"],
    ["bun-windows-arm", "windows-11-arm", "windows-aarch64"],
  ] as const) {
    test(`${os} runs every shard and its required check fails closed`, () => {
      const { jobs } = loadWorkflow();
      const tests = jobs[job];
      expect(tests?.needs).toBe("cli-windows");
      expect(tests?.["runs-on"]).toBe(os);
      expect(tests?.env?.["PLATFORM"]).toBe(platform);
      expect(tests?.env?.["SHARD"]).toBe(`\${{ matrix.shard }}`);
      expect(tests?.strategy?.matrix?.["shard"]).toEqual(["1/3", "2/3", "3/3"]);
      expect(
        tests?.steps?.some((step) => step.run?.includes('bun run test:all --shard="$SHARD"')),
      ).toBe(true);
      const check = jobs[`${job}-result`];
      expect(check?.name).toBe(`bun (${os})`);
      expect(check?.needs).toBe(job);
      expect(check?.if).toBe("always()");
      expect(check?.steps?.[0]?.env?.["RESULT"]).toBe(`\${{ needs.${job}.result }}`);
      expect(check?.steps?.[0]?.run).toBe('test "$RESULT" = success');
    });
  }

  test("Unix test jobs depend only on cli-unix, attest on both", () => {
    const { jobs } = loadWorkflow();
    expect(jobs["bun-linux"]?.needs).toBe("cli-unix");
    expect(jobs["bun-macos"]?.needs).toBe("cli-unix");
    expect(jobs["bun-linux-arm"]?.needs).toBe("cli-unix");
    expect(jobs["attest"]?.needs).toEqual(["cli-unix", "cli-windows"]);
  });
});
