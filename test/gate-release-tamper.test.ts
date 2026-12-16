/**
 * Artifact tamper-rejection matrix for scripts/check-release.sh (mutated or deleted before or
 * after the benchmark record).
 */
import { afterAll, describe, expect, test } from "bun:test";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createGateScratch, manifestIn, releases, runGate, tools } from "./gate-support.js";
import { NO_RELEASE_TOOLING } from "./platform-support.js";

const { scratch, fixture } = createGateScratch();
afterAll(() => rmSync(scratch, { recursive: true, force: true }), 30_000);
const run = (root: string, script: string, path: string, args: string[] = [], env = {}) =>
  runGate(root, script, path, scratch, args, env);

describe.skipIf(NO_RELEASE_TOOLING)("scripts/check-release.sh artifact tampering", () => {
  for (const when of ["before", "after"] as const) {
    for (const [name, change, reason] of [
      ["binary mutation", "printf changed >bin/relembra", "cli: changed after it was recorded"],
      [
        "checksum mutation",
        "printf changed >bin/relembra.sha256",
        "does not name the tested binary",
      ],
      [
        "package mutation",
        'printf changed >"$4/../gate/package/relembra-0.0.0.tgz"',
        "package: changed after it was recorded",
      ],
      ["binary deletion", "rm bin/relembra", "is gone"],
      ["checksum deletion", "rm bin/relembra.sha256", "does not name the tested binary"],
      ["package deletion", 'rm "$4/../gate/package/relembra-0.0.0.tgz"', "is gone"],
    ] as const) {
      test(`rejects ${name} ${when} the benchmark record without rewriting gate evidence`, () => {
        const { dir, root } = fixture();
        const preserve =
          'mkdir -p "$4" && cp "$4/../gate/manifest.json" "$4/../manifest-original.json" && cp "$4/../gate/artifacts.tsv" "$4/../artifacts-original.tsv"';
        const bench =
          when === "before"
            ? `${preserve} && ${change} && bench_record "$4"`
            : `${preserve} && bench_record "$4" && ${change}`;
        const release = run(root, "check-release.sh", tools(dir, { bench }));
        expect(release.status, `${release.stdout}\n${release.stderr}`).toBe(1);
        expect(release.stderr).toContain("release check FAILED: artifacts");
        expect(release.stderr).toContain(reason);
        expect(release.stdout).not.toContain("release check passed");
        const attempt = releases(root)[0] as string;
        expect(readFileSync(join(attempt, "gate/manifest.json"), "utf8")).toBe(
          readFileSync(join(attempt, "manifest-original.json"), "utf8"),
        );
        expect(readFileSync(join(attempt, "gate/artifacts.tsv"), "utf8")).toBe(
          readFileSync(join(attempt, "artifacts-original.tsv"), "utf8"),
        );
        expect(manifestIn(join(attempt, "gate")).verdict).toBe("pass");
      }, 60_000);
    }
  }
});
