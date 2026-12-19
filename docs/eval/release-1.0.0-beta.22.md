# Local acceptance for 1.0.0-beta.22

Candidate `af092d706d180390a17fe0c7279781167794e316` (tree `3180229fbb0f3b12c1c2b063ff75aff85bbccdd9`)
has release input digest `2466958222ee660472313c7b795422c6d478a49b6a8ee9e28d3d6dfda1a52ff4`.
Only this evidence commit in `docs/eval` follows that candidate. Compare any later commit with the
measured inputs using the [release input list](../../AGENTS.md#checks) before reusing the results.

## Triggering defect (`C2-TERM-1`)

The independent security gate acceptance for source-only `1.0.0-beta.21` (`7931102`) returned
`BLOCK` after reproducing a lost posting count in `src/sqlite/term-index.ts:347`: JavaScript reads
the `scratchCounts` array reference before evaluating `getOrAddDocIdx(row.position)`, which can
reallocate and replace `scratchCounts` at `floor(2048 / (2 * terms)) + 1` matching documents on a
fresh handle. `1.0.0-beta.20` was not affected; `source/v1.0.0-beta.21` is preserved unchanged.

- Failing-first checks added in `test/properties/sqlite-cache.test.ts` failed before the fix:
  - Deterministic 8-term fresh-handle `openSqliteStore` regression dropped doc 129 from `#1` out
    of the top 10.
  - Seeded property `sqlite-term-index-grow` failed at seed `2644874125`
    (`RELEMBRA_PROPERTY_SEED=2644874125 RELEMBRA_PROPERTY_RUNS=1`), dropping `d95` from rank 20 to
    rank 48.
- Fix binds `const idx = getOrAddDocIdx(row.position)` before assigning `scratchCounts[...]`.
- Non-blocking hardening from the same review wraps the initial `checkVersion()` call in
  `backup()` with `withBusyRetry(busyTimeoutMs, checkVersion)`.

## Verification on 19 December 2026

`env -u NODE_OPTIONS -u NODE_PATH -u BUN_OPTIONS scripts/check-release.sh` exited `0` on an
18-core Apple M5 Pro (`macOS 27.4` arm64, 64 GB RAM) with Bun `1.4.6`
(`3519f569ae3dbc1cb0f9a9076325c32068a3a701`, SQLite `3.54.0`) and Node `v26.15.0`
(SQLite `3.54.1`). Load average before/after the benchmark was `7.76` / `6.97`.

- All 13 gate steps in `release-20261219-033440-0Z1X4w` passed in `91s` total:
  - Postgres serial lane: `128` pass, `0` fail across `7` files (`20.24s`).
  - Parallel Bun lane: `1,936` pass, `25` Windows-only skips, `0` fail across `122` files
    (`87.92s`, `92,461` assertions).
  - Node conformance: `140` pass, `0` fail across `3` suites (`1,246.77 ms`).
  - `pack` installed the retained tarball in Node and Bun consumers; `sbom` passed; `gitleaks`
    and `zizmor` passed.
  - Synthetic evaluation (`2026-12-19`): `relembra-sqlite` and `relembra-memory` both passed
    (`0` leaks, `1.0` scope denial / hit@5 / wake coverage / MRR / abstention), and all `17`
    faulty controls failed as expected.
- Strict latency acceptance (`bulkCorpus`, seed `20261030`, `20,000` memories, `500` warm samples
  and `30` cold samples per cell, `2026-12-19T06:36:11.488Z`):
  - Store SHA-256 (change counter and migration times zeroed):
    `01a6b73a365c08a473164ed8cdfd788c4530983238fb13d690a6bc0eb05ef585` (matched on rebuild;
    unchanged by reads; integrity `ok`).
  - Warm `find` p95 meets the `<= 50 ms` budget on both runtimes. Cold values are diagnostic.

| Runtime | Mode | Op | p50 (ms) | p95 (ms) | p99 (ms) | Min (ms) | Max (ms) | n |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| bun | warm | find | 1.29 | 2.53 | 2.86 | 1.06 | 3.60 | 500 |
| bun | warm | wake | 0.44 | 1.00 | 1.31 | 0.36 | 1.92 | 500 |
| bun | warm | brief | 1.58 | 2.91 | 3.33 | 1.14 | 22.39 | 500 |
| bun | cold | find | 28.28 | 36.38 | 37.64 | 24.61 | 37.64 | 30 |
| bun | cold | wake | 38.71 | 69.25 | 80.95 | 35.61 | 80.95 | 30 |
| bun | cold | brief | 42.03 | 50.02 | 54.40 | 36.97 | 54.40 | 30 |
| node | warm | find | 2.42 | 4.83 | 5.88 | 1.96 | 6.52 | 500 |
| node | warm | wake | 0.85 | 1.29 | 1.52 | 0.75 | 1.69 | 500 |
| node | warm | brief | 2.30 | 4.67 | 5.16 | 2.05 | 5.96 | 500 |
| node | cold | find | 42.57 | 45.67 | 45.86 | 39.72 | 45.86 | 30 |
| node | cold | wake | 42.98 | 45.41 | 45.97 | 41.49 | 45.97 | 30 |
| node | cold | brief | 50.57 | 68.75 | 69.48 | 45.22 | 69.48 | 30 |

## SHA-256 evidence

Archived from `release-20261219-033440-0Z1X4w`:

| Record | SHA-256 |
| --- | --- |
| `gate/manifest.json` | `0d1a76075624abb55a04b6dd4f7392d6a43f6174adb58fd51e13aea8043cb5e9` |
| `bench/bench-2026-12-19-033611-4EJFMd/bench.json` | `b20e5b8e532657de5dacd363f3541d04d0639372eaadb29946ad53c416eb855c` |
| Bun `1.4.6` executable | `d110f6a26acad249dac0dec660b5971a29066c224d13b0fb9f88fdd0f4beb6f7` |
| Node `v26.15.0` executable | `01664f317e265db40aafb46abcc7c3800fda6f315a07349219d9041da0722e8b` |
| `bin/relembra` (release name `relembra-darwin-arm64`) | `4bd0689ba11295f98bbfbc9a01402ea9672b27332afd386bbce85aee62cf3acf` |
| `gate/package/relembra-1.0.0-beta.22.tgz` | `62bc4a664487a484d3e9b8bc67223ccfd2b98b663885e1a0aeb3ada6ea4f596b` |

Package archive SRI (`sha512`):
`sha512-DwbuYSwDWfupQO43t1lu1RJ9XVV+5aYAf5EU1KrYWy8PZIKGQllDdckbZnkFPIlWgeD0aOwxAmGp8UNwmLvz1A==`.

Note: local acceptance covers only macOS arm64 with the runtimes above. Linux x64/arm64, Windows
x64/arm64 and Node 24.16/26 coverage, plus SLSA provenance attestation, come from hosted CI.
