# Release evidence: 1.0.0-beta.15

The 2026-11 six-phase source security audit's six findings, each with its regression test, the
Pages dispatch bound to a gated `main` commit, and accessibility, semantics and CLS work on the
landing page (`CHANGELOG.md`). The export format, the SQLite and Postgres schemas and the CLI exit
codes are unchanged from 1.0.0-beta.14.

**Status: interim.** The candidate is committed, its focused checks and hosted CI pass; the full
local gate and the strict benchmark are open (see [Open](#open)), because this machine ran at a
one-minute load average of 280-990 for the whole session.

This record states what was observed; anything not observed is listed as open. Paths are relative
to the checkout that ran the checks.

## Candidate

| Item | Value |
|---|---|
| Candidate | `f37d9ef5db618d545a945bbe03e37d97ada8a413` (`da5b4cb` release commit, plus `a97b40f`, `26d537f` and `f37d9ef`) |
| Input digest (`scripts/evidence.ts`) | `249bb633d36f11ad28a164842dff75db5f56a0a661878f8a39ea3ff0515f91d1` for `26d537f`; `f37d9ef` changes only `test/postgres-store.test.ts`, so the digest must be recomputed by the next gate run |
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

Three attempts; none completed green, all blocked by host load rather than by the candidate:

- `.scratch/ci/ci-20261130-163829-vxErbh/` on `a97b40f`: `identity`, `install`, `lint`,
  `typecheck`, `gitleaks`, `zizmor`, `cli`, `node`, `sbom`, `eval`, `identity-after` pass; `pack`
  fails on the regression below; `tests` fails on one assertion, `guard: credentials` measured
  185 ms against a 150 ms linear-scaling budget (about 20 ms idle).
- `.scratch/ci/ci-20261130-170033-UYYIqQ/` on `26d537f`: `pack` passes (59 s); the Postgres lane
  times out 22 of 178 tests at a load average near 900.
- `.scratch/ci/ci-20261130-180058-SahPn3/` on `26d537f`: every step except `tests` passes within
  10 minutes; the test lane was stopped when the load average reached 990.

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

## Regression the hosted CI caught

`bun (ubuntu-latest, postgres)` failed on `26d537f` in three lost-commit tests: opening a store now
runs the `READ ONLY` fast-path transaction that pins `schema_version`, so the tests' instrumented
`beforeCommit`/`afterCommit` hooks fired on the migration's COMMIT instead of the write's (one test
then redacted a memory that had not been written yet and got `MemoryNotFoundError`). `f37d9ef` arms
those hooks after the store opens, keeping the scenario and its positive controls. Rerun:
`test/postgres-store.test.ts` against `postgres:17.11`, 21 pass, 0 fail.

## Hosted CI

Run `46521893444` (push of `f37d9ef` to the pull request): **26 checks pass**, `attest cli
binaries` skipped (it runs only on a push to `main`). That includes the full suite with Postgres on
`ubuntu-latest`, the full suite on `macos-latest`, `ubuntu-24.04-arm`, `windows-latest` and
`windows-11-arm`, `node (24.16)` and `node (26)` on Linux and Windows, the five CLI binaries,
eval, gitleaks, SBOM, zizmor and CodeQL.

## Open

- A green `scripts/ci.sh` on this candidate, and then `scripts/check-release.sh` (the gate plus the
  strict latency benchmark) — both need an idle host; neither has run green on this candidate.
- Hosted CI on the release commit (the push to `main` after the merge, which also runs `attest`
  and produces the binaries the release ships); the pull request's run on `f37d9ef` is green,
  but local evidence attests only this platform.
- Tag, npm publication, hosted binaries and the Pages dispatch: the owner's, per
  `docs/RELEASE.md`.
