import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// build/cli.ts skips the build when bin/relembra.stamp matches. A skipped build must still leave a
// binary and a bin/relembra.sha256 that belong together and to these sources, because install.sh
// trusts that pair. Each test runs the real build/cli.ts on a one-line CLI in a throwaway project,
// so the repository's own bin/ is never touched. Build a pristine project once. Every mutation
// uses a private copy, so no test can repair the files another test is meant to exercise.

// Stable Bun has no --aot, so CI's stable-Bun jobs cannot build; see test/build-flags.test.ts.
const { RELEMBRA_SKIP_BUILD_TOOLCHAIN } = process.env;
const SKIP = RELEMBRA_SKIP_BUILD_TOOLCHAIN === "1";
if (SKIP) console.warn("build cache test SKIPPED: RELEMBRA_SKIP_BUILD_TOOLCHAIN=1");

const TIMEOUT = 120_000;
let root = "";
const NAME = process.platform === "win32" ? "relembra.exe" : "relembra";
const bin = () => join(root, "bin", NAME);
const sums = () => join(root, "bin", "relembra.sha256");
const stamp = () => join(root, "bin", "relembra.stamp");
const main = () => join(root, "src", "cli", "main.ts");

function sha256(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function build(): { status: number | null; out: string } {
  const run = spawnSync(process.execPath, [join(root, "build", "cli.ts")], {
    cwd: root,
    encoding: "utf8",
    timeout: TIMEOUT,
  });
  return { status: run.status, out: `${run.stdout}${run.stderr}` };
}

/**
 * Changes the binary's bytes by writing a new file and renaming it into place, as an update does.
 * Writing into the file itself fails on Linux with ETXTBSY while the probe that just ran it has not
 * fully released it.
 */
function changeBinary(): void {
  const next = `${bin()}.next`;
  writeFileSync(next, Buffer.concat([readFileSync(bin()), Buffer.from("x")]), { mode: 0o755 });
  renameSync(next, bin());
}

/** A real build: exit 0, a sha256 file in `sha256sum` format that matches, a binary that runs. */
function expectBuilt(result: { status: number | null; out: string }): void {
  expect(result.out).toContain("built bin/relembra");
  expect(result.status).toBe(0);
  expect(readFileSync(sums(), "utf8")).toBe(`${sha256(bin())}  ${NAME}\n`);
  expect(spawnSync(bin(), { cwd: root, encoding: "utf8" }).stdout).toBe("probe\n");
}

describe.skipIf(SKIP)("the CLI build cache", () => {
  let pristine = "";
  let firstBuild: ReturnType<typeof build>;
  beforeAll(() => {
    pristine = mkdtempSync(join(tmpdir(), "relembra-build-cache-"));
    root = pristine;
    mkdirSync(join(root, "src", "cli"), { recursive: true });
    mkdirSync(join(root, "build"));
    writeFileSync(main(), 'console.log("probe");\n');
    copyFileSync(join(import.meta.dir, "..", "build", "cli.ts"), join(root, "build", "cli.ts"));
    firstBuild = build();
  }, TIMEOUT);
  afterAll(() => {
    if (pristine) rmSync(pristine, { recursive: true, force: true });
  });
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "relembra-build-case-"));
    cpSync(pristine, root, { recursive: true });
    expectBuilt(firstBuild);
  }, TIMEOUT);
  afterEach(() => {
    if (root) rmSync(root, { recursive: true, force: true });
  });

  test(
    "a first build writes the binary and its sha256 file",
    () => {
      expect(readFileSync(stamp(), "utf8")).toContain(sha256(bin()));
    },
    TIMEOUT,
  );

  // The positive control for every rebuild below: nothing changed, so nothing is rebuilt.
  test(
    "an unchanged build is skipped and leaves every file as it was",
    () => {
      const before = [sha256(bin()), readFileSync(sums(), "utf8"), readFileSync(stamp(), "utf8")];
      const result = build();
      expect(result.out).toContain(`bin/${NAME} is up to date`);
      expect(result.status).toBe(0);
      expect([sha256(bin()), readFileSync(sums(), "utf8"), readFileSync(stamp(), "utf8")]).toEqual(
        before,
      );
    },
    TIMEOUT,
  );

  test(
    "a binary changed after the build is rebuilt",
    () => {
      changeBinary();
      expectBuilt(build());
    },
    TIMEOUT,
  );

  test(
    "a sha256 file that does not match the binary is rebuilt",
    () => {
      writeFileSync(sums(), `deadbeef  ${NAME}\n`);
      expectBuilt(build());
    },
    TIMEOUT,
  );

  test(
    "a sha256 file that names another file is rebuilt",
    () => {
      writeFileSync(sums(), `${sha256(bin())}  other\n`);
      expectBuilt(build());
    },
    TIMEOUT,
  );

  test(
    "a binary replaced together with a matching sha256 file is rebuilt",
    () => {
      changeBinary();
      writeFileSync(sums(), `${sha256(bin())}  ${NAME}\n`);
      expectBuilt(build());
    },
    TIMEOUT,
  );

  // A stable and a canary Bun share Bun.version; only Bun.revision tells them apart.
  test(
    "a build stamped by another Bun revision is rebuilt",
    () => {
      const recorded = readFileSync(stamp(), "utf8");
      expect(recorded).toContain(Bun.revision);
      writeFileSync(stamp(), recorded.replace(Bun.revision, "0".repeat(Bun.revision.length)));
      expectBuilt(build());
    },
    TIMEOUT,
  );

  test(
    "a failed rebuild exits nonzero",
    () => {
      writeFileSync(main(), 'import "./missing.ts";\n');
      const result = build();
      expect(result.out).toContain("bun build failed");
      expect(result.status).not.toBe(0);
    },
    TIMEOUT,
  );
});
