/**
 * Shared disposable-repository fixture helpers for scripts/ci.sh, scripts/gate-manifest.ts, and
 * scripts/check-release.sh tests. Repository initialization is cached once per worker and cloned
 * with cpSync so each test starts cleanly without paying repeated `git init/add/commit` forks.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { RELEASE } from "../bench/acceptance.js";
import type { Snapshot } from "../scripts/evidence.js";

export const ROOT = join(import.meta.dir, "..");
const templateScratch = realpathSync(mkdtempSync(join(tmpdir(), "relembra-gate-tpl-")));
process.on("exit", () => rmSync(templateScratch, { recursive: true, force: true }));

const which = (name: string) =>
  spawnSync("sh", ["-c", `command -v ${name}`], { encoding: "utf8" }).stdout.trim();
const REAL_GIT = which("git");
const REAL_NODE = spawnSync("node", ["-p", "process.execPath"], { encoding: "utf8" }).stdout.trim();

export const STEPS = [
  "identity",
  "install",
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
  "identity-after",
];

export function write(path: string, text: string, mode = 0o644): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  chmodSync(path, mode);
}

/** One shell snippet per faked call; each default succeeds and leaves what the real tool would. */
export const DEFAULTS = {
  install: "exit 0",
  lint: "exit 0",
  typecheck: "exit 0",
  gitleaks: "exit 0",
  zizmor: "exit 0",
  cli: `mkdir -p bin && printf 'fake relembra\\n' >bin/relembra && '${REAL_NODE}' -e 'const c = require("node:crypto"), f = require("node:fs"); f.writeFileSync("bin/relembra.sha256", c.createHash("sha256").update(f.readFileSync("bin/relembra")).digest("hex") + "  relembra\\n")'`,
  tests: `echo "tests REQUIRE=$RELEMBRA_REQUIRE_BINARY BINARY=$RELEMBRA_BINARY URL=$RELEMBRA_POSTGRES_URL" >>"$LOG"`,
  nodeTests: "exit 0",
  packCheck: "exit 0",
  nodeConsumer: "exit 0",
  bunConsumer: "exit 0",
  eval: `mkdir -p "$4" && echo '{}' >"$4/results-fake.json"`,
  // A passing strict record naming the candidate as it is now (bench_record, below).
  bench: 'bench_record "$4"',
  // Runs before the real `gate-manifest.ts finish`; a planted `exit 0` skips it.
  finish: ":",
};

/** A commit landing between the gate and the benchmark: clean, and another candidate. */
export const GAP_COMMIT = `printf ' ' >>src/a.ts && git -c user.name=t -c user.email=t@example.invalid -c commit.gpgsign=false commit -qam gap`;
export type Plan = Partial<typeof DEFAULTS>;

/**
 * A complete strict benchmark record with planted samples, no timing: the pinned corpus, the
 * release sampling, both runtimes, an intact store. `identity` is filled in when it is written.
 */
export function plantedRecord(options: { findMs?: number; samples?: boolean } = {}) {
  const set = (n: number, ms: number) => Array.from({ length: n }, () => ms);
  const runtime = () => ({
    warm: {
      find: set(RELEASE.warm, options.findMs ?? 10),
      wake: set(RELEASE.warm, 12),
      brief: set(RELEASE.warm, 14),
    },
    cold: {
      find: set(RELEASE.cold, 90),
      wake: set(RELEASE.cold, 95),
      brief: set(RELEASE.cold, 99),
    },
  });
  return {
    complete: true,
    parameters: {
      memories: RELEASE.memories,
      seed: RELEASE.seed,
      warm: { warmup: RELEASE.warmup, measured: RELEASE.warm },
      cold: { warmup: 3, measured: RELEASE.cold },
    },
    corpus: { textSha256: RELEASE.corpusSha256 },
    store: { identicalRebuild: true, unchangedByReads: true, integrity: "ok" },
    samples: options.samples === false ? {} : { bun: runtime(), node: runtime() },
    identity: { before: null as Snapshot | null, after: null as Snapshot | null },
    errors: [] as string[],
    check: { passed: true, failures: [] as string[] },
  };
}

/** The fake tools for one test, in a directory outside its repository; returns PATH. */
export function tools(
  dir: string,
  planned: Plan = {},
  realBun = false,
  record = plantedRecord(),
): string {
  const p = { ...DEFAULTS, ...planned };
  const bin = join(dir, "bin");
  const head = `#!/bin/sh\nLOG='${join(dir, "calls.log")}'\n`;
  write(join(dir, "record.json"), JSON.stringify(record));
  write(
    join(dir, "make-record.ts"),
    `import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const { snapshot } = await import(join(process.cwd(), "scripts", "evidence.ts"));
const [out, passed] = process.argv.slice(2);
const record = JSON.parse(readFileSync(${JSON.stringify(join(dir, "record.json"))}, "utf8"));
const now = snapshot(process.cwd());
record.identity = { before: now, after: now };
if (passed === "false") record.check.passed = false;
writeFileSync(out, JSON.stringify(record, null, 2) + "\\n");
`,
  );
  if (realBun) {
    mkdirSync(bin, { recursive: true });
    symlinkSync(process.execPath, join(bin, "bun"));
  } else {
    write(
      join(bin, "bun"),
      `${head}case "$1 $2" in "scripts/gate-manifest.ts finish") ${p.finish} ;; esac
case "$1" in scripts/evidence.ts|scripts/gate-manifest.ts) exec '${process.execPath}' "$@" ;; esac
bench_record() {
  mkdir -p "$1/bench-fake" || exit 1
  '${process.execPath}' '${join(dir, "make-record.ts")}' "$1/bench-fake/bench.json" "\${2:-true}"
}
echo "bun $*" >>"$LOG"
case "$*" in
  "install --frozen-lockfile") ${p.install} ;;
  "run lint") ${p.lint} ;;
  "run typecheck") ${p.typecheck} ;;
  "build/cli.ts --force") ${p.cli} ;;
  "run test:all") ${p.tests} ;;
  "run test:node") ${p.nodeTests} ;;
  "scripts/pack-smoke.ts --tarball "*) ${p.bunConsumer} ;;
  "run eval --out "*) ${p.eval} ;;
  "bench/eval-latency.ts --check "*) ${p.bench} ;;
  *) echo "unexpected: bun $*" >&2; exit 97 ;;
esac
`,
      0o755,
    );
  }
  write(
    join(bin, "node"),
    `${head}case "$1" in -e|-p) exec '${REAL_NODE}' "$@" ;; esac
echo "node $*" >>"$LOG"
case "$*" in
  "scripts/pack-check.ts") ${p.packCheck} ;;
  "scripts/pack-smoke.ts --tarball "*) ${p.nodeConsumer} ;;
  *) echo "unexpected: node $*" >&2; exit 97 ;;
esac
`,
    0o755,
  );
  write(
    join(bin, "npm"),
    `${head}echo "npm $*" >>"$LOG"
case "$*" in
  "pack --ignore-scripts --pack-destination "*) printf 'fake tarball\\n' >"$4/relembra-0.0.0.tgz" ;;
  "sbom --sbom-format cyclonedx") echo '{"bomFormat":"CycloneDX"}' ;;
  *) echo "unexpected: npm $*" >&2; exit 97 ;;
esac
`,
    0o755,
  );
  write(join(bin, "gitleaks"), `${head}echo "gitleaks $*" >>"$LOG"\n${p.gitleaks}\n`, 0o755);
  write(join(bin, "zizmor"), `${head}echo "zizmor $*" >>"$LOG"\n${p.zizmor}\n`, 0o755);
  write(
    join(bin, "docker"),
    `${head}echo "docker $*" >>"$LOG"
case "$1" in
  run|exec|rm) exit 0 ;;
  port) echo "127.0.0.1:55432" ;;
  *) exit 97 ;;
esac
`,
    0o755,
  );
  symlinkSync(REAL_GIT, join(bin, "git"));
  return `${bin}:/usr/bin:/bin:/usr/sbin:/sbin`;
}

export function git(root: string, ...args: string[]): string {
  const result = spawnSync(
    REAL_GIT,
    [
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@example.invalid",
      "-c",
      "commit.gpgsign=false",
      ...args,
    ],
    { cwd: root, encoding: "utf8", env: { PATH: "/usr/bin:/bin", HOME: templateScratch } },
  );
  if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

let committedTemplate: string | undefined;
let uncommittedTemplate: string | undefined;

function ensureTemplate(commit: boolean): string {
  const existing = commit ? committedTemplate : uncommittedTemplate;
  if (existing !== undefined) return existing;
  const root = join(templateScratch, commit ? "committed" : "uncommitted");
  for (const script of ["ci.sh", "check-release.sh", "with-postgres.sh"]) {
    mkdirSync(join(root, "scripts"), { recursive: true });
    cpSync(join(ROOT, "scripts", script), join(root, "scripts", script));
    chmodSync(join(root, "scripts", script), 0o755);
  }
  for (const path of [
    "scripts/evidence.ts",
    "scripts/gate-manifest.ts",
    "bench/acceptance.ts",
    "eval/generate.ts",
    "eval/prng.ts",
    "eval/set.ts",
  ]) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    cpSync(join(ROOT, path), join(root, path));
  }
  const scripts = [
    "lint",
    "typecheck",
    "build:cli",
    "test:all",
    "test:node",
    "eval",
    "check:pack",
    "test:pack",
  ];
  write(
    join(root, "package.json"),
    `${JSON.stringify({ scripts: Object.fromEntries(scripts.map((s) => [s, "exit 1"])) }, null, 2)}\n`,
  );
  write(join(root, "tsconfig.json"), "{}\n");
  write(join(root, "src", "a.ts"), "export const a = 1;\n");
  write(join(root, "test", "a.test.ts"), "// a test\n");
  write(join(root, ".github", "workflows", "ci.yml"), "name: ci\n");
  if (commit) {
    git(root, "init", "-q");
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "fixture");
    committedTemplate = root;
  } else {
    uncommittedTemplate = root;
  }
  return root;
}

export function createGateScratch(): {
  scratch: string;
  fixture: (commit?: boolean) => { dir: string; root: string };
} {
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), "relembra-gate-")));
  let fixtures = 0;
  const fixture = (commit = true) => {
    const dir = join(scratch, `case-${++fixtures}`);
    const root = join(dir, "repo");
    cpSync(ensureTemplate(commit), root, { recursive: true });
    return { dir, root };
  };
  return { scratch, fixture };
}

export const baseEnv = (path: string, scratch: string) => ({
  PATH: path,
  HOME: scratch,
  TMPDIR: process.env["TMPDIR"] ?? "/tmp",
});

export function runGate(
  root: string,
  script: string,
  path: string,
  scratch: string,
  args: string[] = [],
  env: Record<string, string> = {},
) {
  return spawnSync(join(root, "scripts", script), args, {
    cwd: root,
    encoding: "utf8",
    env: { ...baseEnv(path, scratch), ...env },
    timeout: 120_000,
  });
}

export interface Manifest {
  verdict: string;
  complete: boolean;
  candidate: { commit: string; digest: string } | null;
  steps: {
    name: string;
    status: string;
    exitCode: number | null;
    command: string | null;
    log: string | null;
  }[];
  artifacts: {
    name: string;
    path: string | null;
    verified: boolean;
    sha256Before: string | null;
  }[];
  outputs: { name: string; path: string; sha256: string }[];
  failures: string[];
}

export const attempts = (root: string): string[] => {
  const dir = join(root, ".scratch", "ci");
  return existsSync(dir)
    ? readdirSync(dir)
        .sort()
        .map((name) => join(dir, name))
    : [];
};
export const releases = (root: string): string[] =>
  readdirSync(join(root, ".scratch", "release"))
    .sort()
    .map((name) => join(root, ".scratch", "release", name));
export const manifestIn = (attempt: string): Manifest =>
  JSON.parse(readFileSync(join(attempt, "manifest.json"), "utf8")) as Manifest;
export const hex = (bytes: string | Buffer): string =>
  createHash("sha256").update(bytes).digest("hex");
export const step = (m: Manifest, name: string) => m.steps.find((s) => s.name === name);
export const calls = (dir: string): string =>
  existsSync(join(dir, "calls.log")) ? readFileSync(join(dir, "calls.log"), "utf8") : "";
