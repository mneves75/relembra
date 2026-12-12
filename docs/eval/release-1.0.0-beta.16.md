# Local acceptance for 1.0.0-beta.16

PR #64 candidate `5e929d70e5c9b4573b2001c607cf586170cf4c89` has release input digest
`5cd9a40a76b244c39c98ac596e952cdd5585ff5ab8046fcd8bb5a3593c643bb1`.
Only reports under `docs/eval` followed this check. Compare the source tag
`v1.0.0-beta.16^{commit}` with the candidate using the input list in AGENTS.md.
This record covers local acceptance. It makes no claim of npm or GitHub publication.

## Verification on 12 December 2026

The host was an 18-core Apple M5 Pro running macOS 27.3 arm64, Bun 1.4.6
(`3519f569ae3dbc1cb0f9a9076325c32068a3a701`, SQLite 3.54.0) and Node 26.15.0 (SQLite 3.54.1).
Both attempts used `env -u NODE_OPTIONS -u NODE_PATH -u BUN_OPTIONS scripts/check-release.sh`.

- The first run in `.scratch/release/release-20261211-235029-0Z7FqI` failed during concurrent
  test runs. Three timing checks failed in import-bounds, guard and eval-score. An isolated
  rerun of those three files passed all 153 tests.
- The second run in `.scratch/release/release-20261212-001106-F5bh5y` exited 0.
  All 13 gate steps passed in 104 seconds. The parallel lane passed 1,854 tests with 25
  skips, Postgres passed 176 and Node passed 139. Both stores passed the
  [synthetic evaluation](results-2026-12-12.md) with zero leaks and misses.
  All intentionally faulty controls failed as expected.
- The strict benchmark exited 0. For 500 warm finds over 20,000 memories, raw p95
  measured 2.6964159999999993 ms on Bun and 5.335332999999991 ms on Node.
  Both cleared the 50 ms budget. Read integrity and deterministic rebuild checks passed.

| Evidence from the second run | SHA-256 |
| --- | --- |
| `gate/manifest.json` | `d817d31a745f5101dce7c522b231f742b77fc9cbf211ac4bfd6001262a6839cb` |
| `bench/bench-2026-12-12-001250-zri8r2/bench.json` | `ce1bf7350b993028610fe5120d138f275720353f448b2cf5d96c0961e6ea089f` |
| `bin/relembra` (Darwin arm64) | `0b75ab6410b64d94fd8fc6668f164ebbcea694d6515502800da5fbddcccb28af` |
| `gate/package/relembra-1.0.0-beta.16.tgz` | `43ccdd2bfbfea3a398c1a63a135aa471b8c66fa08f7d4044a050b5103d7d9667` |

## Performance observations

Local medians for framing a 128 KiB line split into one-byte chunks fell from 109.813 to
29.361 ms on Bun and 46.349 to 17.698 ms on Node. For 1,200 lines of 4 KiB in 512-byte
chunks, Bun went from 11.462 to 7.506 ms and Node from 18.555 to 13.835 ms.
For 25,600 complete 256-byte lines, Bun went from 12.045 to 12.382 ms and Node from
37.629 to 19.622 ms. These benchmarks isolate framing, including ownership of partial input.

Seven alternating local runs reduced lint and typecheck wall time from 3.189 to 2.038 s.
The build fixture reduced CPU time from 5.60 to 3.23 s, with little change in elapsed time
(10.48 to 10.34 s). Hosted workflow duration depends on runner and queue times.

In Chrome with cache disabled, 400 ms latency and 500 kbit/s download, the bilingual site's
cold responses fell from 131,202 to 64,294 bytes. Including estimated request headers,
the total fell from 134,422 to 66,993 bytes. Response bytes through the interaction flow
fell from 281,246 to 106,057. With local gzip and the site's media, 28 final visits
at widths from 320 to 1,440 px showed no unexpected shifts. Of 96 interactions at
390 and 1,440 px, opening and closing native FAQ details moved the following content
as intended (recent-input scores 0.05822 and 0.01208). See DESIGN.md for the font,
poster dimensions and layout decisions.
