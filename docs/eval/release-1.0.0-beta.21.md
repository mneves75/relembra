# Local acceptance for 1.0.0-beta.21

Candidate `aa4c6a57274b66b1aaab37138bf25ee29f6f0ae5`, input digest
`261f238c4b16ca4b31ba295ef9dd1cd237e79f26b74d8b26eabeb629c571191c`.
This record covers local checks only. Compare any later commit with the candidate
using the [release input list](../../AGENTS.md#checks) before reusing the results.

## 18 December 2026, macOS 27.4 arm64

`env -u NODE_OPTIONS -u NODE_PATH -u BUN_OPTIONS scripts/check-release.sh` exited 0.
The 114-second gate passed all 13 steps. The parallel lane passed 1,934 tests with 25
platform skips. Postgres passed 128 and Node passed 140. Both consumers installed the
retained tarball. Both synthetic stores passed with zero misses and zero leaks, and
all deliberately faulty controls failed.

The 20,000-memory benchmark passed on both runtimes. A Chrome check overlapped part
of the first benchmark. A separate `bun bench/eval-latency.ts --check` with no
concurrent browser check also exited 0. Both records passed the manifest's candidate
check. These runs establish acceptance against the 50 ms warm find p95 limit.
Variation between the runs precludes a claim of lower overall latency.

| Warm p95, 500 readings (ms) | Bun find | Node find | Bun wake | Node wake | Bun brief | Node brief |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Release wrapper | 2.33 | 4.67 | 0.77 | 1.09 | 2.50 | 4.46 |
| Separate run | 3.62 | 6.58 | 1.31 | 1.61 | 3.90 | 5.46 |

Chrome visited the page in English and Brazilian Portuguese at 390 and 1440 px,
one visit per pair, using `node scripts/site/measure.mjs 1`. Each visit recorded
zero shifts, zero errors and 46,930 response bytes plus 4,220 estimated request
header bytes before playback.

## SHA-256 evidence

Paths relative to `release-20261218-232632-FoLiBP` unless noted.

| Record | SHA-256 |
| --- | --- |
| Bun 1.4.6 revision 3519f569ae3dbc1cb0f9a9076325c32068a3a701, SQLite 3.54.0 | `d110f6a26acad249dac0dec660b5971a29066c224d13b0fb9f88fdd0f4beb6f7` |
| Node v26.15.0, SQLite 3.54.1 | `01664f317e265db40aafb46abcc7c3800fda6f315a07349219d9041da0722e8b` |
| `gate/manifest.json` | `272112f37a6e3efe93141e7db4bdee4156ba0a1f73bbc743b06ca0a0b70a55ce` |
| `bench/bench-2026-12-18-232826-N14le3/bench.json` | `aff7589205ce04dc0eef870e41d029ad069ea483685e7c797a7af13c839c2a2b` |
| Separate `bench/bench-2026-12-18-232905-NLwSCZ/bench.json` | `9572c69ee55ccfed4a5153c38e828a2938955d1b42c45e78e8ebdce726d136f2` |
| `gate/package/relembra-1.0.0-beta.21.tgz` | `1b11aa1a05dfbd3d8c3c57ef87cab12f13e55ab954fb678c17f9d239788e8870` |
| Local `bin/relembra` | `a5714d7819e8f5b27a3ae7c615ac9f8995f6c93bf2d31ae135af0d87f082f883` |
