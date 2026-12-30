# Local acceptance for 1.0.0-beta.23

The candidate `9d199e99abf598b5e1e5730f9c0bdcb87ad4554b` passed on 2026-12-30 UTC.
Its release input digest is `eebd3cc200cb22f57c907a624c2b3100421cb76624026eff196c6729a756ccd6`.
The evidence-only commit and a squash may change the commit ID. Deployment
must recheck the digest, the complete input file list and the artifact bytes.
The annotated tag `v1.0.0-beta.23` must resolve to the accepted main commit.
Local checks do not establish publication, remote attestations or npm approval.

## Commands and results

Ran `RELEMBRA_BLOOD_TEST_BINARY="$BLOOD_BIN" scripts/check-release.sh` on
macOS arm64, Apple M4 with 10 cores and 16 GiB. The release directory was
`.scratch/release/release-20261229-230521-IGWizd/`. The pinned PostgreSQL
17.11 container used tmpfs in a temporary VM without shared directories.

- `scripts/ci.sh` exited 0 in 117 seconds. All 13 steps exited 0. The initial
  identity, frozen install, lint, types, gitleaks, zizmor, CLI build, Bun,
  Node, packed consumers, SBOM, synthetic eval and final identity passed.
- Bun ran 265 serial tests and 1,955 parallel tests successfully. The 25
  Windows-only checks were skipped on macOS. Node passed 140 tests.
- [Synthetic eval](results-2026-12-29.md) passed on memory and SQLite.
  The perfect control passed. Empty, leaky and hollow controls failed as
  intended. The filenames use the machine's local date.
- `bun bench/eval-latency.ts --check` exited 0. Seed 20261030, 20,000
  memories, 50 warm-ups and 500 measurements, plus 3 cold warm-ups and 30
  measurements. Raw warm find p95 was 2.674166000000014 ms for Bun and
  5.092624999999998 ms for Node. The limit is 50 ms per runtime.
  Normalized rebuild, unchanged reads and SQLite integrity passed.
- The wrapper exited 0 and verified the unchanged candidate before and
  after benchmarking. The earlier `release-20261229-224345-6DSTKm` on
  `837c8b0` failed the parallel suite under contention. Several tests
  timed out and the remaining workers were stopped when changing the queue.
  That attempt supplied neither accepted artifacts nor a benchmark.

## Native integration

The companion [Blood candidate](https://github.com/mneves75/relembra-blood/commit/e678ea4b60704a7741bf016ec62bff079bb0ebbc)
runs storage in a separate process. Of the 265 serial tests, 69 exercised
Blood SQLite and 68 exercised Blood PostgreSQL. The standalone native CLI
also passed 282 reference CLI tests. JavaScript host policies and callbacks
still run in the host. This does not attest other executable platforms.

Both `node scripts/pack-smoke.ts --tarball "$TARBALL"` and
`bun scripts/pack-smoke.ts --tarball "$TARBALL"` exited 0 with the explicit
Blood path and the same retained archive. Each reported the executable hash
from inside the native check after read-only access, private backup, no
overwrite, reopen and Unicode framing. Both exited nonzero with Blood 0.4.0
and emitted no native success line.

## SHA-256

| Input or artifact | Digest |
| --- | --- |
| Bun 1.4.4 revision da867c60bf0bcbf9d6d36994f8ca0efa42075115, SQLite 3.54.0 | `256c4f08d81ae8d5c0e445c637b424ba780e0514374b5328dd3db7a953e1aac5` |
| Node 26.15.0, SQLite 3.54.1 | `01664f317e265db40aafb46abcc7c3800fda6f315a07349219d9041da0722e8b` |
| `gate/manifest.json` | `88dee38991a06e3a670f59ba6b210892df3a1f400726a876b55b040a16b8e468` |
| `bench/bench-2026-12-29-230720-NaEtRc/bench.json` | `150748c90063a7e913dd55b3767f034df260791bfa9058731a947eab1ab02d2d` |
| `release-check.json` | `58ea3c746d8c50b233c2e93069570cdfd20323e5eab6e4d4a1f04125acb3233a` |
| `gate/relembra.cdx.json` | `02de12db2731d68c2003fc3311c3206223a2956bbfa4eabe4d592c994ec71955` |
| `gate/package/relembra-1.0.0-beta.23.tgz` | `46a6815b4e066796bd1c0789a3dcae04e1dd011cc6415f390b74cac0f82e2952` |
| `bin/relembra` for macOS arm64 | `1fa264aae9a1efe36eee332ce9a6234e4dc00f4daf1c41a38047dd9024ab4e22` |
| Blood 0.5.0 for macOS arm64 | `5ea6097a35fa0f5f47da2b9d564dc147c2cb35bab6b115e8fe113284fa98e1cc` |
