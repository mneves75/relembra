# Release evidence: 1.0.0-beta.15

The 2026-11 six-phase source security audit's six findings, each with its regression test, the
Pages dispatch bound to a gated `main` commit, and accessibility, semantics and CLS work on the
landing page (`CHANGELOG.md`). The export format, the SQLite and Postgres schemas and the CLI exit
codes are unchanged from 1.0.0-beta.14.

**Status: interim.** The candidate is committed; its focused checks, the full local gate and
hosted CI pass. The strict latency benchmark ran and missed its budget on this host, which carried
one-minute load averages of 280-990 from other sessions' fleets for the whole session (see
[Open](#open)).

This record states what was observed; anything not observed is listed as open. Paths are relative
to the checkout that ran the checks.

## Candidate

| Item | Value |
|---|---|
| Candidate | the release commit `da5b4cb` plus `a97b40f`, `26d537f`, `f37d9ef`, `377a186` and the docs commits after them; the code head is `377a186` |
| Input digest (`scripts/evidence.ts`) | each gate attempt records its own; the digest in `.scratch/ci/ci-20261130-191033-Sd0VlQ/identity-before.json` is for `b372570`, before the site-assembly fix |
| Runtimes | Bun 1.4.6 (`618c2546e60bb59832ece3a522da4a3eda7c06bf`, SQLite 3.54.0), Node v26.13.1 (SQLite 3.54.1) |
| Machine | Apple M5 Pro, 18 cores, macOS 27.3 arm64 |

## Checks on the candidate

| Check | Observed |
|---|---|
| `bun run lint` | pass, 225 files |
| `bunx tsc --noEmit` | pass, no output |
| `test/postgres-migrations.test.ts` (`postgres:17.11`, pinned digest) | 22 pass, 0 fail (7.05 s), including the `postgres_fdw` foreign-table refusal and both schema_version race tests |
| `test/postgres-stub-client.test.ts` | 1 pass; fails with the removed post-lock wrapper restored |
| `test/site.test.ts` | 31 pass; the two new invariants fail with the site changes reverted |
| `test/wal-image.test.ts`, `test/mcp.test.ts`, `test/site.test.ts`, `test/site-assemble.test.ts` | 68 pass, 0 fail |
| `test/cli/scope.test.ts`, `test/deploy-contract.test.ts` | 92 pass; one test with a 20 s budget timed out under host load and passed in 12.5 s on rerun |
| `node scripts/pack-smoke.ts` | pass on node v26.13.1 (note, find, recall, pi-durable, Postgres store) |
| `bun scripts/pack-smoke.ts` | pass on bun 1.4.6 |
| `bun run eval` (gate step, attempt below) | every candidate's gate as expected, 0 leaks, both stores; corpus `12ec6da2…` |
| `McpSession.cfg` (everystate 0.4.1) | pass, 71,894 generated / 32,962 distinct, depth 14 |
| `SqliteOpen-fixed.cfg` (everystate 0.4.1) | pass, 6,130 generated / 2,333 distinct, depth 20 |

The two models were rerun because the change touches the MCP session's batch path and the SQLite
WAL image the open path reads (`AGENTS.md`, "Rules").

## Full gate (`scripts/ci.sh`)

**Pass on `377a186`** (`.scratch/ci/ci-20261130-192637-CaTtzU/`, 440 s): every required step exit 0,
verdict `pass`, candidate digest `e1ced26c367a09ed9f2a551167aa1d787b44b9a874a04bc94d6416b7251682ee`,
manifest sha256 `d5215b72d7d6a3cb9d62433afcfe08fd135f99352604d66b9803fc4dfdb94acd`. Artifacts as
tested: `bin/relembra` sha256 `f269e2c0f104bf3397496a3379618c4619aab47666f171da89cdcea7c9eb0bf1`;
`relembra-1.0.0-beta.15.tgz` sha256 `00462481ba4d9d62c05281cd7a99ac4bf20273099640a07deb992d30676b2964`.

Earlier attempts, kept:

- `.scratch/ci/ci-20261130-163829-vxErbh/` on `a97b40f`: `identity`, `install`, `lint`,
  `typecheck`, `gitleaks`, `zizmor`, `cli`, `node`, `sbom`, `eval`, `identity-after` pass; `pack`
  fails on the regression below; `tests` fails on one assertion, `guard: credentials` measured
  185 ms against a 150 ms linear-scaling budget (about 20 ms idle).
- `.scratch/ci/ci-20261130-170033-UYYIqQ/` on `26d537f`: `pack` passes (59 s); the Postgres lane
  times out 22 of 178 tests at a load average near 900.
- `.scratch/ci/ci-20261130-180058-SahPn3/` on `26d537f`: every step except `tests` passes within
  10 minutes; the test lane was stopped when the load average reached 990.
- `.scratch/ci/ci-20261130-191033-Sd0VlQ/` on `b372570`: six failures, five of them the site
  assembly SIGPIPE below and one a 5 s timeout.

For the whole session the host carried about 550 runnable processes on 18 cores from other
sessions' GUI-automation and end-to-end fleets. The suite's 5 s per-test default, its 20 s and
30 s budgets and the 150 ms scaling assertion do not survive that: the same guard assertion
measured 1,107 ms at load ~900.

## Regression the gate caught

The first attempt's `pack` step failed on a real regression in `migrate`: the new post-lock
ownership check treated `checkSchemaOwnership`'s `false` — what a host client that answers no rows
returns, which is exactly the fake client `scripts/pack-smoke-consumer.js` hands the installed
package — as foreign ownership and refused. `26d537f` drops that wrapper; the call itself throws
on a conclusive foreign answer, and `ACCESS SHARE` on `schema_version` still refuses a view or
foreign table with SQLSTATE 42809 before anything reads it (checked directly on postgres:17.11).
`test/postgres-stub-client.test.ts` pins the no-row path in the parallel lane, without Postgres.

## Regressions the gate and the hosted CI caught

Attempt `.scratch/ci/ci-20261130-191033-Sd0VlQ/` (on `b372570`, this host) failed six tests: five
`site assembly` tests exited 141. `scripts/site/assemble.sh` unpacked with
`git archive "$tree" | tar -x` under `set -o pipefail`; macOS bsdtar exits at the archive's
end-of-file marker and a git still writing behind it dies of SIGPIPE, so the pipeline fails after
extracting everything (verified directly: `PIPESTATUS` `141 0`, five of five runs). `377a186`
writes the archive to the script's temp file and unpacks that; `test/site-assemble.test.ts` is
8 pass, 0 fail. The sixth failure was a 5 s timeout (`a candidate's identity in the reports`).


`bun (ubuntu-latest, postgres)` failed on `26d537f` in three lost-commit tests: opening a store now
runs the `READ ONLY` fast-path transaction that pins `schema_version`, so the tests' instrumented
`beforeCommit`/`afterCommit` hooks fired on the migration's COMMIT instead of the write's (one test
then redacted a memory that had not been written yet and got `MemoryNotFoundError`). `f37d9ef` arms
those hooks after the store opens, keeping the scenario and its positive controls. Rerun:
`test/postgres-store.test.ts` against `postgres:17.11`, 21 pass, 0 fail.

## Release check (`scripts/check-release.sh`)

Run in `.scratch/release/release-20261130-194538-Gkh339/` on `0ac0315` (the docs commit; the input
digest `e1ced26c…` is the same as `377a186`):

- **Gate:** pass, 421 s, 13/13 required steps exit 0, manifest sha256
  `c9508e16221ac169c4646b4f0c613db3d948828692a9581074ff51a1fedee264` (pinned by the wrapper).
- **Benchmark:** FAIL. Raw nearest-rank warm find p95 was **76.49 ms on Bun** and **123.19 ms on
  Node**, over the 50 ms budget, with the host's one-minute load averages at 406.99 / 386.41 /
  383.19 before the run. The previous release measured 3.09 ms (Bun) and 18.51 ms (Node) on this
  machine at load 11.53. The benchmark's contract is an idle host; nothing in this run's samples
  bounds the code to a regression, and nothing here proves it fast either. The record of that run
  is kept; a rerun on an idle host is open.

## Hosted CI

Run `46521893444` (push of `f37d9ef` to the pull request): **26 checks pass**, `attest cli
binaries` skipped (it runs only on a push to `main`). That includes the full suite with Postgres on
`ubuntu-latest`, the full suite on `macos-latest`, `ubuntu-24.04-arm`, `windows-latest` and
`windows-11-arm`, `node (24.16)` and `node (26)` on Linux and Windows, the five CLI binaries,
eval, gitleaks, SBOM, zizmor and CodeQL.

## Open

- The strict latency benchmark (raw warm find p95 <=50 ms on Bun and Node, rebuild determinism,
  read integrity) on an idle host: measured at 76.49 ms / 123.19 ms under load, so not accepted.
- Hosted CI on the release commit (the push to `main` after the merge, which also runs `attest`
  and produces the binaries the release ships); the pull request's run on `f37d9ef` is green,
  but local evidence attests only this platform.
- Tag, npm publication, hosted binaries and the Pages dispatch: the owner's, per
  `docs/RELEASE.md`.
