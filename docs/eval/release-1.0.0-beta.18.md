# Local acceptance for 1.0.0-beta.18

Candidate `43f421276012b2a41234e091608614e0703696d7` has release input digest
`fc8ba4a47e3d3459b5ee6525c3c68b9a87f88fb0fdb47249fd2cc1d8461d46a4`.
Compare the source tag `v1.0.0-beta.18^{commit}` to this candidate using the input list
in [AGENTS.md](../../AGENTS.md#checks). The follow-up commit contains only reports under
`docs/eval`. This record covers local checks. GitHub release assets and npm publication
have separate acceptance steps.

## Verification on 14 December 2026

Both runs used `env -u NODE_OPTIONS -u NODE_PATH -u BUN_OPTIONS scripts/check-release.sh`
on an 18-core Apple M5 Pro running macOS 27.3 arm64, Bun 1.4.6
(`3519f569ae3dbc1cb0f9a9076325c32068a3a701`, SQLite 3.54.0) and Node 26.15.0
(SQLite 3.54.1).

- The first run in `.scratch/release/release-20261214-195518-t2Oynd` passed on
  `82be00e8217e3b52e53368632ee729870ef3833c`. Review then found that Git can report
  success with a warning about an unreadable directory. The CLI regression reproduced
  a false unchanged result. The corrected comparison returns unknown until access
  returns. This supersedes the first candidate.
- The final run in `.scratch/release/release-20261214-200432-9PDbFs` exited 0.
  All 13 gate steps passed in 167 seconds. The parallel lane passed 1,871 tests with
  25 skips. Postgres passed 178 tests, including a populated schema 3 upgrade and a
  revision above the old integer range. Node passed 139 tests. Both stores passed
  the [synthetic evaluation](results-2026-12-14.md). The faulty controls failed as expected.
- The strict benchmark passed read integrity, deterministic rebuild and latency checks.
  Over 500 warm finds on 20,000 memories per runtime, nearest-rank p95 was
  5.065332999999782 ms on Bun and 8.224125000000186 ms on Node. The limit is 50 ms.
- The PostgresMigration model passed and removing its migration lock produced the
  expected counterexample. Chrome exercised both site languages at 390 and 1,440 pixels.

| Final run evidence | SHA-256 |
| --- | --- |
| `gate/manifest.json` | `69a2dd666ae414a0b74fdffd4ea2dded8db131afa3ce8c277190617082552e17` |
| `bench/bench-2026-12-14-200719-CXEO8f/bench.json` | `a47a9522854cd009bc7c2f482c8bc0c75b1d4c731816fb5ee1a3a8d70d1baa31` |
| `bin/relembra` (Darwin arm64) | `00d017527052049ba81b87d35ccb60b8f1e77c34d94e834ba8c121ef69323745` |
| `gate/package/relembra-1.0.0-beta.18.tgz` | `8cedd45e706e300d968da3298a692c21208a803892b6c995f1bc025217ac7202` |
