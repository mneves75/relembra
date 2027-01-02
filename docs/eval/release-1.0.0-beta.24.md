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
