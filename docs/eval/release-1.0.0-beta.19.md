# Local acceptance for 1.0.0-beta.19

Candidate `b4f331e304f665b94941aca8bb66c0e999548c95` has release input digest
`6db5d4fd34753c2b4b74f622f9abb1590bf1e3b09fc31cc984fcb5f500914465`. Only the reports in
`docs/eval` follow this candidate. Compare the merged tree with the measured inputs
using [the release checklist](../../AGENTS.md#checks). The publisher verifies the
hosted binaries and creates the tag after approval. Keep `v1.0.0-beta.18` intact.

## Verification on 15 December 2026

Each attempt ran `env -u NODE_OPTIONS -u NODE_PATH -u BUN_OPTIONS scripts/check-release.sh`.
The final machine was an 18-core Apple M5 Pro on macOS 27.4 arm64 with Bun 1.4.6
(`3519f569ae3dbc1cb0f9a9076325c32068a3a701`, SQLite 3.54.0) and Node 26.15.0
(SQLite 3.54.1). The synthetic reports use the local date in their filenames and
UTC for their timestamps.

- `.scratch/release/release-20261215-214922-zLffNe` passed on `ea80a6b` (exit 0).
  The publisher's header comment then changed.
- `.scratch/release/release-20261215-215344-QcNrID` passed on `d9b7d11` (exit 0).
  The [Windows job](https://github.com/mneves75/relembra/actions/runs/49689295223/job/153059090240)
  on the subsequent reports commit measured 3,716 ms against a 3,000 ms limit.
  Delaying two Git probes reproduced the open-stdin failure in 3,314 ms.
  Setting the sandbox scope isolated the timing check. The delayed test passed
  with unchanged limits, as did all 25 CLI input and help tests.
- `.scratch/release/release-20261215-221235-HIbYtG` on `b4f331e` exited 1.
  All 13 steps passed, but the strict benchmark failed with warm find p95 of
  81.02099999999973 ms on Bun and 76.38000000000011 ms on Node. The one-minute
  load average at the start was 103.75. The binary and archive hashes were
  unchanged. This failed measurement is retained separately.
- `.scratch/release/release-20261215-222157-2PXGVp` on the same commit exited 0.
  All 13 steps exited 0. The parallel suite passed 1,877 tests with 25 skips.
  Postgres passed 178 and Node passed 139. Both stores and the perfect control
  passed the [synthetic evaluation](results-2026-12-15.md). All faulty controls failed.
  The strict check verified the deterministic rebuild, read integrity and the
  50 ms limit. Over 500 warm finds per runtime on 20,000 records, nearest-rank
  p95 was 2.865167000000042 ms on Bun and 5.123457999999999 ms on Node.

The PostgresMigration model checked 598 distinct states. Its unlocked control
violated `NeverTouchNewer` as expected. Chrome exercised English and Brazilian
Portuguese at 390 and 1,440 pixels. The simulated publisher refused a wrong npm
channel before Pages and accepted both matching prerelease and stable channels.

| Final local evidence | SHA-256 |
| --- | --- |
| `gate/manifest.json` | `5dc807ee6e7a88664a73d84a4ff74793f8f58e71988c2cc30ffc875aaa130294` |
| `bench/bench-2026-12-15-222529-t791Zq/bench.json` | `ad06355f723754a37566a2cefc1c87f55c475952132708b278c58a5e881ed2e9` |
| Bun executable | `d110f6a26acad249dac0dec660b5971a29066c224d13b0fb9f88fdd0f4beb6f7` |
| Node executable | `01664f317e265db40aafb46abcc7c3800fda6f315a07349219d9041da0722e8b` |
| `bin/relembra` (release name `relembra-darwin-arm64`) | `0368510475bd046d43d4b46076ae4d7a501cefd4d6b76c8c84d218165400d8f3` |
| `gate/package/relembra-1.0.0-beta.19.tgz` | `fc4aee45a6cf058a749442159ea1015ee5c5f72f785fb38040eb1df2bf3908f0` |
