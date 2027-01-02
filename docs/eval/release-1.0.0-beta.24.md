# Release evidence for 1.0.0-beta.24

The comparison starts at `b2005f419390f051169c9199dacfa66c694acfa5` on
macOS arm64, Apple M5 Pro, 18 cores, 64 GiB. The data are synthetic.
The release benchmark uses seed 20261030, 20,000 memories and ten queries.

## Where the time went

On the baseline, the average query returned 6,508 posting rows and then
3,253 rows of document metadata. The upper bound computed with a document
length of one let every candidate through. The second trip included building
a position list, encoding it as JSON for large batches and decoding it in
SQLite. The joined scan returns 3,254 rows plus two stem counts on average.
Both paths read the same scope statistics. These counts measure rows crossing
the SQLite API, not total heap allocations.

Each exact match is also a stem match. If the unfiltered stem count equals
the number of eligible exact matches, there is no remaining document to score
for that spelling. With multiple spellings, each gets its own check.
The seeded tests compare every score with the full scan, including queries
in both spelling orders, one scope and two scopes.

## Machine limits

The 30,560,256-byte database occupies 7,461 SQLite pages of 4,096 bytes.
Copying that buffer in 0.922 ms gave 33.2 GB/s of payload throughput.
Reading the file with a warm OS cache took 5.74 ms, or 5.3 GB/s including
allocation. At those rates a page takes about 0.12 or 0.77 microseconds
respectively in a sequential stream. Random B-tree lookups and JavaScript
row conversion have additional costs.

With the pinned Bun, subtracting process and corpus setup from macOS
`/usr/bin/time -l` counts gave about 1,286 cycles per two-term query,
5,025 per indexed text and 11,381 per 3,254 BM25 contributions on contiguous
numeric arrays. The last number isolates arithmetic. It excludes lookup,
allocation, tie breaking and rendering. The single-threaded SQLite read
cannot divide that work by 18. No storage setting or query budget changed.

## Acceptance on 2027-01-02 UTC

Candidate `d3986a47e40a50e638fbcb003d13b33f25a5fc56` passed
`scripts/check-release.sh` with input digest
`ed1fe9fb9e19e6c6362327082087a7767f0d6a182764319e23d3554b90793879`. The reporting changes
are outside the 309 release inputs. The retained run is
`.scratch/release/release-20270102-061702-qHJkuN/`.

- `scripts/ci.sh` exited 0. All 13 required steps exited 0, including
  PostgreSQL, the native Mac CLI, both package consumers and the SBOM.
  Bun passed 128 serial and 1,955 parallel tests. The optional Blood
  integration and 25 Windows tests were skipped. Node passed 140 tests.
- [Synthetic eval](results-2027-01-02.md) passed on memory and SQLite.
  Perfect passed and the empty, leaky and hollow controls failed as expected.
- `bun bench/eval-latency.ts --check` exited 0. Raw nearest-rank warm
  find p95 was 6.655541000000085 ms on Bun and 9.364917000000105 ms on Node.
  Both met the 50 ms limit. The normalized rebuild matched, reads preserved
  the database and SQLite integrity returned `ok`.
- The wrapper exited 0 after rechecking identity and artifact hashes.
  The native Blood matrix, hosted platforms and publication have separate
  acceptance steps.

The earlier `.scratch/release/release-20270102-053814-wqkgVI/` on the
same commit failed before benchmarking. The assembly test for a missing
local font and an unterminated manifest line ran for 5,074.57 ms against
its 5,000 ms deadline. The assembly file replay timed out in fixture
setup under heavy host load. An isolated replay also hit the deadline.
The isolated check immediately before this run passed. The subsequent
full gate passed without changing the deadline, tests or source.
The failed run supplies no accepted artifact.

## Paired diagnostics

The release job held the default exclusive build lock. The host still had
substantial background load. The one-minute average moved from
123.48 to 46.56 during the strict run.
Treat process timings as diagnostics on a shared machine.

To isolate ranking, both implementations also ran in the same process
on one read snapshot, alternating order across 14 measured rounds after
four warm-ups. The median round time per query went from 1.867
to 1.255 ms on Bun and 3.764 to 1.468 ms on Node.
The full top ten, exact scores and matched position sets agreed.

Values are p50 / p95 in milliseconds. Both revisions used the same fixed
database and queries. Warm reads used one store, 50 warm-ups and 500 calls.
Cold reads used a new process each time, 3 warm-ups and 30 calls, with
the OS page cache warm. Each note series wrote into its own database copy.
These diagnostic samples are separate from the strict gate above.

| Library operation | beta.23 | beta.24 |
| --- | ---: | ---: |
| Bun find warm | 2.639 / 5.220 | 1.358 / 3.197 |
| Bun find cold | 157.204 / 239.694 | 96.880 / 169.957 |
| Bun wake warm | 1.107 / 2.065 | 0.881 / 1.783 |
| Bun wake cold | 119.321 / 412.345 | 64.240 / 130.600 |
| Bun brief warm | 6.098 / 12.366 | 3.259 / 6.965 |
| Bun brief cold | 62.273 / 70.537 | 43.203 / 49.913 |
| Bun note warm | 0.786 / 2.216 | 0.304 / 1.060 |
| Node find warm | 13.483 / 32.459 | 1.209 / 2.295 |
| Node find cold | 235.592 / 419.390 | 59.253 / 64.523 |
| Node wake warm | 1.880 / 2.440 | 1.084 / 1.384 |
| Node wake cold | 296.606 / 480.073 | 62.784 / 70.293 |
| Node brief warm | 5.182 / 10.407 | 1.102 / 2.010 |
| Node brief cold | 111.095 / 464.899 | 63.300 / 67.881 |
| Node note warm | 0.282 / 0.648 | 0.203 / 0.524 |

The CLI comparison alternated both binaries with an explicit scope, 5
warm-ups and 30 new processes per command. Cold MCP includes initialization,
one find and exit. Warm MCP measures one find round trip over stdio on the
same server, 50 warm-ups and 500 calls. Both binaries used the pinned Bun.
Their sizes were 40,893,442 and 40,876,930 bytes. Peak RSS for a
CLI find was 33,505,280 and 32,555,008
bytes respectively, the median of five separate macOS `time -l` runs.

| CLI operation | beta.23 | beta.24 |
| --- | ---: | ---: |
| --help | 25.815 / 39.869 | 27.250 / 42.654 |
| find | 80.926 / 140.830 | 83.455 / 113.414 |
| wake | 73.304 / 153.121 | 75.396 / 145.770 |
| brief | 27.246 / 32.162 | 27.062 / 32.813 |
| MCP cold | 43.441 / 57.177 | 38.967 / 61.517 |
| note | 37.001 / 56.408 | 38.117 / 70.154 |
| MCP warm | 3.103 / 5.695 | 1.700 / 2.962 |

## SHA-256

| Artifact | Digest |
| --- | --- |
| Bun 1.4.4 (da867c60bf0bcbf9d6d36994f8ca0efa42075115), SQLite 3.54.0 | `256c4f08d81ae8d5c0e445c637b424ba780e0514374b5328dd3db7a953e1aac5` |
| Node v26.15.0, SQLite 3.54.1 | `01664f317e265db40aafb46abcc7c3800fda6f315a07349219d9041da0722e8b` |
| `gate/manifest.json` | `71bc24d106daf65fc02e69bfcb12e49a8fbdddc68a6820cf0a889f050c7b21df` |
| `bench/bench-2027-01-02-062231-DxySiD/bench.json` | `d460e4052aff0e28666ae3f2562f98948ec6a1ddc28532b5e31c71c9079dd27f` |
| `release-check.json` | `ebbe29fc4a78f6808c713a46c18d30d9af7f6d37189eb89ec7996c67b54b457a` |
| `gate/relembra.cdx.json` | `96f736e30319c106c97c61da0f3d5ff8ac15b0ee1d439e14913425ed70694413` |
| `gate/package/relembra-1.0.0-beta.24.tgz` | `66f4a3031a6a4875a61d129a7d37bda6efc5b44c3d038560b3554fcaa3f9e911` |
| `bin/relembra (relembra-darwin-arm64)` | `3e66cf7b775fd5d86887a3f52c76c36a3b5c000bd791abfa1463308f35c7700b` |
