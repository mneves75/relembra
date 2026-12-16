# Local acceptance for 1.0.0-beta.20

Candidate `8d7532b514b1bc8ccc646fa45b957f92bc14906a` has release input digest
`80c222e15db26ef471fd15d6ce5ba29d7844ffc2c547f8b7ca25c7e3d4bd30fc`. Only this evidence commit
in `docs/eval` follows that candidate. Compare the merged tree with the measured inputs using
[the release checklist](../../AGENTS.md#checks). Keep `v1.0.0-beta.15` intact.

## Verification on 16 December 2026

All release checks ran `env -u NODE_OPTIONS -u NODE_PATH -u BUN_OPTIONS scripts/check-release.sh`
on an 18-core Apple M5 Pro (`macOS 27.4` arm64) with Bun `1.4.6`
(`3519f569ae3dbc1cb0f9a9076325c32068a3a701`, SQLite `3.54.0`) and Node `v26.15.0`
(SQLite `3.54.1`). Synthetic eval reports use the UTC timestamp `2026-12-16T07:18:41.418Z`.

- `.scratch/release/release-20261216-035244-zmR1y5` passed on prior candidate `b8b5405` (exit 0,
  131s). Follow-up commit `8d7532b` subsequently eliminated `wakeOrder` argument spread limits,
  moved `buildSiteCss` to a deterministic Bun-independent minifier, isolated Windows SQLite
  property store subdirectories, and reconciled changelog wording.
- `.scratch/release/release-20261216-041839-ioAlAk` passed on final candidate `8d7532b` (exit 0,
  total 91s gate). All 13 gate steps passed: Postgres serial tests passed `128/128` across 7 files
  (`18.01s`), parallel Bun suite passed `1,931` tests (`25` Windows-only skips, `0` fails) across
  122 files (`87.45s`), Node conformance passed `139/139` across 3 suites (`1.55s`), `pack-smoke`
  installed the retained tarball on Node and Bun, SBOM generated, and both stores plus `perfect`
  passed [the synthetic evaluation](results-2026-12-16.md) while all 17 faulty controls failed.
- Strict latency acceptance on 20,000 records (seed `20261030`, 500 warm queries, 30 cold queries):
  - Warm `find`: Bun `1.11 ms` p50 / `2.32 ms` p95; Node `2.02 ms` p50 / `3.98 ms` p95 (`<= 50 ms` limit).
  - Warm `wake`: Bun `0.38 ms` p50 / `0.76 ms` p95; Node `0.77 ms` p50 / `0.93 ms` p95.
  - Warm `brief`: Bun `1.20 ms` p50 / `2.42 ms` p95; Node `2.14 ms` p50 / `4.11 ms` p95.
  - Store SHA-256 (change counter & migration times zeroed) `01a6b73a365c08a473164ed8cdfd788c4530983238fb13d690a6bc0eb05ef585` matched across rebuild determinism.
- `everystate` `0.4.12` checked `Handoff.tla` (`67,310` generated / `14,852` distinct states, depth `9`, exit `0`), `Handoff-no-cas.cfg` (violated `SingleWinnerPerRevision`, exit `12`), and `Handoff-corrupt-claim.cfg` (violated `CorruptNotOverwrittenBySave`, exit `12`).
- Headless Google Chrome (`scripts/site/measure.mjs 3`, 12 runs across `390px`/`1440px` and `en`/`pt-BR`) recorded `45,814` initial bytes (`5` requests, `5,435 B` gzipped `site.min.css`), `0` errors, and `0` layout shifts.

| Final local evidence | SHA-256 |
| --- | --- |
| `gate/manifest.json` | `934179c5cf4b5e1bfcb78865084f0fb5621154b25598a869887cc81a079d8552` |
| `bench/bench-2026-12-16-042010-UJpsoS/bench.json` | `6aa19882a18d28a0cfc6f2301262db42de4e1c3c0a0ded23c0c15def2993da3b` |
| Bun executable | `d110f6a26acad249dac0dec660b5971a29066c224d13b0fb9f88fdd0f4beb6f7` |
| Node executable | `01664f317e265db40aafb46abcc7c3800fda6f315a07349219d9041da0722e8b` |
| `bin/relembra` (release name `relembra-darwin-arm64`) | `522fd099286e57f829f6fc8a6fed1e73643eb112f8354d3e8b92a05f296a96f7` |
| `gate/package/relembra-1.0.0-beta.20.tgz` | `9d4aca84d76c122aa6a7a283b5ecb972aff44cbecdd0632a40b0e080498c3a06` |
