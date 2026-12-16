# Local acceptance for 1.0.0-beta.20

Candidate `b8b5405d69c2d8fdd4f05bd9489d7b5a70a8e495` has release input digest
`7639cbcf4e06a494443895cb4a9707dc0b6ad8e072df18c8af61cbc5f66c8ac9`. Only this evidence commit
in `docs/eval` follows that candidate. Compare the merged tree with the measured inputs using
[the release checklist](../../AGENTS.md#checks). Keep `v1.0.0-beta.15` intact.

## Verification on 16 December 2026

The release gate ran `env -u NODE_OPTIONS -u NODE_PATH -u BUN_OPTIONS scripts/check-release.sh`
on an 18-core Apple M5 Pro (`macOS 27.4` arm64) with Bun `1.4.6`
(`3519f569ae3dbc1cb0f9a9076325c32068a3a701`, SQLite `3.54.0`) and Node `v26.15.0`
(SQLite `3.54.1`). Synthetic eval reports use the UTC timestamp `2026-12-16T06:52:46.877Z`.

- `.scratch/release/release-20261216-035244-zmR1y5` passed on `b8b5405` (exit 0, total 131s).
  All 13 gate steps passed: Postgres serial tests passed `128/128` across 7 files (`26.87s`),
  the parallel Bun suite passed `1,930` tests (`25` Windows-only skips, `0` fails) across 122
  files (`126.55s`), Node conformance passed `139/139` across 3 suites, `pack-smoke` installed the
  retained tarball on Node and Bun, SBOM generated, and both stores plus `perfect` passed
  [the synthetic evaluation](results-2026-12-16.md) while all 17 faulty controls failed.
- Strict latency acceptance on 20,000 records (seed `20261030`, 500 warm queries, 30 cold queries):
  - Warm `find`: Bun `1.98 ms` p50 / `3.73 ms` p95; Node `3.54 ms` p50 / `7.01 ms` p95 (`<= 50 ms` limit).
  - Warm `wake`: Bun `0.67 ms` p50 / `1.32 ms` p95; Node `1.41 ms` p50 / `1.76 ms` p95.
  - Warm `brief`: Bun `2.08 ms` p50 / `3.86 ms` p95; Node `3.75 ms` p50 / `7.15 ms` p95.
  - Store SHA-256 (change counter & migration times zeroed) `01a6b73a365c08a473164ed8cdfd788c4530983238fb13d690a6bc0eb05ef585` matched across rebuild determinism.
- `everystate` `0.4.12` checked `Handoff.tla` (`67,310` generated / `14,852` distinct states, depth `9`, exit `0`), `Handoff-no-cas.cfg` (violated `SingleWinnerPerRevision`, exit `12`), and `Handoff-corrupt-claim.cfg` (violated `CorruptNotOverwrittenBySave`, exit `12`).
- Headless Google Chrome (`scripts/site/measure.mjs 3`, 12 runs across `390px`/`1440px` and `en`/`pt-BR`) recorded `46,103` initial bytes (`5` requests), `0` errors, and `0` layout shifts.

| Final local evidence | SHA-256 |
| --- | --- |
| `gate/manifest.json` | `225ba7449abae394873ba344b3177ad905cf39464da9fb7ae781aaf426678374` |
| `bench/bench-2026-12-16-035455-zPgoUo/bench.json` | `3ee72244422b8b3ca44830e477592d4ebc932d1850517d5d7d62f271f4b68a22` |
| Bun executable | `d110f6a26acad249dac0dec660b5971a29066c224d13b0fb9f88fdd0f4beb6f7` |
| Node executable | `01664f317e265db40aafb46abcc7c3800fda6f315a07349219d9041da0722e8b` |
| `bin/relembra` (release name `relembra-darwin-arm64`) | `9d7b7c096148b40dd8c682cb99f4f5f08ee58c891945a486430c5ed3ca6e2ae1` |
| `gate/package/relembra-1.0.0-beta.20.tgz` | `c97a56d0a45b3cbf1e3111a620321b706799ed8aa9bac4fcb4bccf1f3f44453e` |
