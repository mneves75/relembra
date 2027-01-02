# Bug-history properties

Each bug relembra has fixed, where a property can express what the fix made true, has a seeded
property test under `test/properties/`. The bugs come from the fix commits in `git log`, the
CHANGELOG "Fixed" sections and `docs/agents/notes.md`; history before 1.0.0-beta.1 was squashed into
`2b56945`, so those bugs are cited by `docs/specs/IMPLEMENTATION-PLAN.md`.

## How the properties run

`forAll(name, runs, body)` in `test/properties/support.ts` runs `body` with a seeded generator built on
`eval/prng.ts`. The start seed comes from the property's name, so every run is the same; case `i` uses
seed `start + i`. A failure prints the seed and the exact replay:

```sh
RELEMBRA_PROPERTY_SEED=<seed> RELEMBRA_PROPERTY_RUNS=1 bun test test/properties/<file> -t "<test>"
```

`RELEMBRA_PROPERTY_RUNS` alone changes the run count, for a longer search. Each file runs in under
3 s on a loaded machine. `bun test test/properties` runs them all.

## Fails without the fix

Each property was checked against a mutation of `src` that undoes its fix (the fix's own lines
reverted, or the smallest change that brings the bug back). The property was run, `src` restored
byte for byte, and `git diff --stat src` confirmed empty. "Yes" means the property failed under the
mutation and printed a replayable seed. Every mutation was run again on the final test files.

| Bug (ref) | Invariant | Test (file › name) | Mutation | Fails without fix |
| --- | --- | --- | --- | --- |
| Term-index lost a posting count when `scratchCounts` grew (C2-TERM-1, beta.22) | Fresh handles crossing the 2,048-slot boundary preserve exact ID order and BM25 scores matching `rank()` | sqlite-cache › fresh handle preserves doc 129 best match across 8-term growth and brief, and doc 1025 for 1 term; seeded fresh termIndex handles match rank() across large multi-scope queries | skip the first score contribution when the new document count reaches `Math.floor(1024 / terms.length) + 1` | Yes (seed 2644874125) |
| Peer upgraded an open SQLite store (beta.21) | Stale writes and backups are refused, main file and WAL survive close | sqlite-cache › an upgrade after open | Original unguarded transaction entered the callback | Yes |
| Guard skipped an assignment whose quote never closes (bf090d9, beta.12) | A secret name, `=`, an opening quote and a secret value with no closing quote is `credential` | guard › a secret after an opening quote that never closes is a credential | skip unclosed quotes | yes |
| Guard cut an unquoted value at an embedded quote (bf090d9, beta.12) | `name=ab"<secret>` is `credential` | guard › a quote inside an unquoted secret does not cut the value short | end the unquoted value at a quote | yes |
| Guard flagged ordinary URLs and colon-structured names (bf090d9, beta.12) | URLs and `a:b:c` names whose segments are short or mixed are not refused | guard › a URL or colon-structured name with short segments is not a credential | URL branch off; colon branch off | yes; yes |
| `--json` inside the arguments changed the parse (e0b50a3, beta.12) | Moving `--json` between whole argument groups gives the same parse | args › --json between whole arguments changes nothing | drop the `--json` skip | yes |
| A value flag took `--json` or `--` as its value (e0b50a3, beta.12) | A value flag followed by `--json` or `--` is `usage`/`missing-value` | args › a value flag followed by --json or -- is refused as missing its value | check only for a missing argument | yes |
| A host clock outside epoch milliseconds was accepted (bf090d9, beta.12) | note, supersede, summarize and promote throw `RangeError` and append nothing | core › a clock reading outside epoch milliseconds is refused and writes nothing | `checkEpochMs` passes everything | yes |
| `maxAgeDays` had no upper bound (bf090d9, beta.12) | `RangeError` exactly when `maxAgeDays > MAX_RETENTION_DAYS` | core › maxAgeDays is accepted exactly up to the last day a Date can hold | drop the upper bound | yes |
| Sparse source arrays were accepted (bf090d9, beta.12) | A summary whose sources have a hole throws `RangeError` and writes nothing | core › a summary's sources with a hole are refused and nothing is written | holes skipped | yes |
| A generated memory id could overwrite a taken one (bf090d9, beta.12) | A colliding id throws `RangeError`; the first memory keeps its text | core › a generated memory id that is already taken is refused and changes nothing | no collision check at note; summary; promote | yes; yes; yes |
| `supersede` replay skipped current pin rights (bf090d9, beta.12) | A replay throws `pin` exactly when the original or target is pinned, including after the target was redacted | core › a supersede replayed after losing pin rights is refused when a pin is involved | no replay pin check; redacted-target pin never checked | yes; yes |
| A lone surrogate in a memory id was an internal error (9a654c1, beta.6) | retract, redact, zoom, supersede and promote map it to `invalid-argument` `memory-id:ill-formed` | core › a memory id holding a lone surrogate is invalid-argument memory-id:ill-formed | no `IllFormedStringError` branch | yes |
| A summary could be superseded (9a654c1, beta.6) | `SummarySupersedeError`, CLI code `summary-supersede`, summary stays live | core › superseding a summary is refused and the summary stays live | no `isSummary` check | yes |
| Import overwrote a live memory awaiting its tombstone (bf090d9, beta.12) | A live line for an id awaiting its redact line is refused | transfer › a live line for an id awaiting its redact line is refused | no `awaitingTombstone` check on notes | yes |
| A second retract of a redacted-only memory failed import (720974b, beta.9) | It is skipped | transfer › a retract repeated for a memory known only in redacted form is skipped | no second-retract skip | yes |
| A redacted-form line over a live memory needed no redact line (720974b, beta.9) | The import is refused until its redact line comes | transfer › a redacted-form line over a stored live memory needs its redact line | redact line never awaited | yes |
| A source redact lost `principalId: null` (bf090d9, beta.12) | Exported and imported, it stays `null` | transfer › a source redact with no principal keeps principalId null | principal filled in | yes |
| An id held only in another scope leaked as `conflict` (720974b, beta.9) | Same error as for an unknown id: `malformed` | transfer › a retract, supersede or redact of an id only another scope holds is malformed | other scope's memory reported as conflict | yes |
| Duplicate owned scope made an export unrestorable (e813db7, beta.8) | Its export imports | transfer › an export for a principal that owns a scope twice imports | header scopes not deduplicated | yes |
| Idempotent replay depended on key order (bf090d9, beta.12) | Re-importing a store's own export imports 0, whatever key order the store reads | transfer › re-importing a store's own export skips every line, whatever key order it reads | sources by `JSON.stringify`; origin by `JSON.stringify` | yes; yes |
| Summarize and promote did not floor trust (bf090d9, beta.12) | Stored trust is a tier no higher than `trustOf` of the source | transfer › an imported summary or copy is never more trusted than its source reads | raw trust in summarize; in promote | yes; yes |
| Import skew passed `MAX_EPOCH_MS` (bf090d9, beta.12) | A revision after the last valid ms is `future-time`; one at or before it imports | transfer › near the end of time, a revision after the last valid epoch ms is future-time | no clamp | yes |
| Import took the store lock before checking rights (c3a7b8b, beta.13) | No own/write on a header scope gives `ScopeDeniedError` with no transaction, however bad the body | import-bounds › an importer without own or write on a header scope never opens a transaction | rights checked inside the transaction | yes |
| Byte cap off by one without a trailing newline (bf090d9, beta.12) | `too-large` exactly when the UTF-8 bytes exceed `MAX_IMPORT_FILE_BYTES` | import-bounds › a file is too large exactly when its UTF-8 bytes exceed the cap | always count a newline | yes |
| OptMem import misread the log's end (bf090d9, beta.12) | Zero padding and crash-cut tails import exactly the whole records; an embedded newline or an unterminated non-final chunk is `not-optmem` | optmem › crash tails are dropped; misaligned or unterminated chunks are not-optmem | old tail loop; no newline check; no unterminated check | yes; yes; yes |
| Wake checked only the memories it showed (e813db7, beta.8) | A row with bad metadata anywhere in the scope is a `TypeError` | render › a wake refuses a store row with bad metadata wherever it falls | final `checkMetadata` loop removed | yes |
| Brief and find rendered every candidate before applying the byte budget | Return the same whole-line prefix at exact UTF-8 boundaries, read text through the first overflow only and reject invalid metadata even after overflow | render › brief and find stop reading text at the first overflow but check all metadata | eager rendering from beta.16, then removal of tail validation | yes, both |
| Stored invisible characters can break a rendered line | Keep visible Unicode and valid emoji sequences intact, escape isolated hidden characters as decimal references | render › escaping preserves visible Unicode and emoji but quotes isolated invisible characters | bypass `replaceUnseen` | yes |
| Budget measured before the egress filter (IMPLEMENTATION-PLAN §10) | wake, brief and find text is within budget after the filter, or `BudgetError` | render › wake, brief and find stay within budget after the egress filter, or refuse | no post-filter size check | yes |
| An empty rendering recorded exposures (IMPLEMENTATION-PLAN ticket 16) | Filtered text that is empty or white space carries no memory id | render › (same test) | `memoryIds` ignores the filtered text | yes |
| The in-memory store's `erasures()` was not in seq order (e813db7, beta.8) | `erasures()` and `pendingErasures()` are in seq order whatever the write order; a page after a seq holds the next pending rows | erasure › erasures() and pendingErasures() give seq order whatever the write order | `erasures()` unsorted; `pendingErasures()` unsorted | yes; yes |
| Indexed BM25 could diverge from full-scan `rank()` (IMPLEMENTATION-PLAN ticket 19) | `scoreIndex(parseQuery(q), indexFromDocs)` matches `rank(q, memories)` in exact ID order and IEEE-754 scores | ranking › scoreIndex(parseQuery(q), indexFromDocs) matches rank(q, memories) in order and IEEE-754 scores | drop `STEM_WEIGHT` in `scoreIndex` | yes |
| Query term cap, stop-word fallback, and supplementary codepoint count (ranking spec §2–§5) | `parseQuery` keeps `<= 32` distinct terms in order, sets `keepStopWords` iff all tokens are stop words, and counts code points | ranking › parseQuery enforces MAX_QUERY_TERMS = 32 distinct terms in order and stop-word fallback | raise slice cap to 64; force `keepStopWords = false`; use UTF-16 `.length` in `characters` | yes; yes; yes |
| Candidate order could affect tie-breaking in `rank()` (ranking spec §5) | `rank()` is permutation-invariant with total order `(score desc, seq desc, id asc)` | ranking › rank is invariant to candidate permutation and breaks ties by score desc, seq desc, id asc | invert `seq` tie-break | yes |
| Untrusted memories or lower-trust summaries could outrank trusted ones in `wakeOrder` (IMPLEMENTATION-PLAN) | `wakeOrder` is permutation-invariant, keeps untrusted out of pinned and behind trusted, and enforces `coveredIds` trust-ceiling | wake-order › wakeOrder is permutation-invariant, keeps untrusted out of pinned and after trusted, and respects coveredIds trust-ceiling | allow untrusted in `pinned`; drop `trustedFirst`; drop `coveredIds` trust check | yes; yes; yes |
| `briefSummaries` selection, revision matching, and trust ordering (IMPLEMENTATION-PLAN) | `briefSummaries` excludes ranked ids, matches `(memoryId, revision)`, and orders trusted before untrusted | wake-order › briefSummaries excludes ranked ids, requires matching (memoryId, revision), and orders trusted before untrusted | include ranked ids; drop revision from key; drop `trustedFirst` | yes; yes; yes |
| WAL header with page size 1 or unknown magic read as valid/empty (e813db7, beta.8) | `walImage` returns `undefined` on unknown magic or invalid page size (`1`, non-power-of-2, `<512`, `>65536`), and `main` on `<32` bytes or bad header checksum | wal-image › refuses malformed magic or invalid page size even under a valid header checksum, and returns main on short or stale header | allow `pageSize === 1` | yes |
| WAL 64 KiB page size (`65536`) rejected (e813db7, beta.8) | `walImage` accepts `65536` in WAL header and replays committed frames | wal-image › accepts 64 KiB pageSize in WAL header | reject `pageSize >= 65_536` | yes |
| WAL replay with salt mismatch, bad checksum, torn frame, or uncommitted tail (2b56945, beta.1) | `walImage` stops at first salt mismatch, checksum failure, or torn frame and applies only frames up to the last commit | wal-image › applies only committed frames before the first salt mismatch, bad checksum, or torn frame | skip salt check; skip frame checksum; apply uncommitted `pages` | yes; yes; yes |
| MCP batch acceptance and version negotiation (13a8229, 6048d46, e0b50a3) | The first valid initialize decides the session. Only 2025-03-26 accepts batches | mcp-session › only the first valid initialize decides whether a pipelined batch is accepted | fallback to 2025-03-26 instead of 2025-11-25, or reject batching for 2025-03-26 | yes, seeds 2535984296 and 2535984307 |
| Producer reuse of a Node `Buffer` overwrote a partial MCP line (beta.16) | A split line survives mutation of the first input buffer | mcp-lines › reusing a Node Buffer cannot overwrite an unterminated line | retain `Buffer.slice()` as in beta.15 | yes, seed 1470563780 |
| MCP stdio framing across chunk boundaries, CR strip, and buffer reuse (2b56945, beta.1) | `LineSplitter` emits identical `Frame`s regardless of chunk splits (including 1-byte chunks) and buffer mutation | mcp-lines › produces the exact same Frame sequence across arbitrary chunk splits and 1-byte chunks | drop trailing `CR` strip; push uncopied `piece` | yes; yes |
| `LineSplitter.end()` partial byte accounting and reset on oversized lines (2b56945, beta.1) | `end()` returns `0` when discarding oversized lines, exact partial bytes otherwise, and resets state for reuse | mcp-lines › end() returns partialBytes === 0 when discarding oversized lines, exact buffered size otherwise, and resets cleanly for reuse | drop `#size = 0` in `end()`; drop `#discarding = false` in `end()` | yes; yes |
| Git names could collapse to one replacement character (beta.18) | Accept literal U+FFFD and refuse malformed bytes in a branch or dirty path | scope-and-boundaries › Git checkout identity and dirty paths never substitute malformed UTF-8 | permissive stdout decoding | yes |
| Matching malformed checkpoint revisions could be claimed (beta.19) | Reject truncated revisions and omitted fields without updating the row | handoff › take leaves incomplete checkpoints and matching malformed revisions intact | check only that the two stored revisions agree | yes |
| A branch switch after Git status could escape detection (beta.19) | Recheck the symbolic branch even when Git reports a warning | scope-and-boundaries › Git branch switches after status conflict (warning=false and warning=true) | rely only on the branch in the status output | yes |
| Git object IDs of intermediate length made saved snapshots unreadable (beta.19) | Only accept 40 or 64 hexadecimal digits for an existing commit | scope-and-boundaries › Git object IDs have exactly 40 or 64 hex digits | accept any length from 40 through 64 | yes |
| Equivalent SCP/HTTPS/SSH git remotes differed by host case or `.git` (2b56945, beta.1) | `resolveScope` maps equivalent SCP/HTTPS/SSH origins to one scope regardless of host case, `user@`, default port, or `.git` | scope-and-boundaries › resolveScope normalizes equivalent SCP, HTTPS, and SSH origin URLs identically regardless of host case, user@, default port, or .git | drop `.toLowerCase()` on host; drop `.git` strip | yes; yes |
| Invalid `RELEMBRA_GLOBAL_SCOPE` ignored when `RELEMBRA_SCOPE` set, or duplicate scope kept (e0b50a3, beta.12) | `resolveScope` validates `RELEMBRA_GLOBAL_SCOPE` even when `RELEMBRA_SCOPE` is set; `resolveScopes` deduplicates equal scopes | scope-and-boundaries › resolveScope and resolveScopes validate RELEMBRA_SCOPE / RELEMBRA_GLOBAL_SCOPE and deduplicate equal scopes | return `RELEMBRA_SCOPE` before `resolveGlobalScope`; skip `global === session` dedup | yes; yes |
| `checkFence` and `checkCarrier` accepted out-of-bounds epochs or unvalidated carrier fields (bf090d9, 2b56945) | `checkFence` enforces key bounds (`<=256B`) and safe non-negative integer epochs; `checkCarrier` enforces id (`<=512B`) and kind (`<=64B`) | scope-and-boundaries › checkFence accepts valid keys (<=256 UTF-8 bytes) and safe non-negative integer epochs, and refuses every invalid boundary; checkCarrier enforces id (<=512B), kind (<=64B), well-formedness, and object shape | allow negative epoch in `checkFence`; skip `checkName("carrier kind")` | yes; yes |
| Windows SDDL parser could skip unknown ACEs or misread `NO_ACCESS_CONTROL` (ab8f6b1, beta.3) | `parseDacl` returns `null` for `NO_ACCESS_CONTROL`, parses valid/conditional ACEs, and throws on any unknown or malformed entry | scope-and-boundaries › parseDacl parses valid SDDL (including conditional ACEs and unsigned masks) and rejects malformed SDDL | skip unknown ACE type; return `[]` on `NO_ACCESS_CONTROL` | yes; yes |
| Windows ancestor ACL rules and lock-name case folding (7c2b3a2, ab8f6b1, beta.3–beta.4) | `chainRefusal` refuses foreign owners, null DACLs, and foreign allow ACEs beyond read-execute; `storeLockName` folds folder ASCII case | scope-and-boundaries › chainRefusal refuses any foreign allow ACE beyond read-execute, null DACL, or foreign owner | drop leaf `READ_EXECUTE` check; drop `.toLowerCase()` in `storeLockName` | yes; yes |
| Postgres schema name validation accepted `pg_*` or overlong identifiers (c3a7b8b, e0b50a3) | `openPostgresStore` refuses `pg_*`, uppercase, >63 chars, and invalid `lockTimeoutMs`/`maxAttempts` before touching `client` | scope-and-boundaries › openPostgresStore validates schema names (no pg_*, no uppercase, <=63 chars) and numeric options before touching client | drop `schema.startsWith("pg_")`; widen `SCHEMA_NAME` to 100 chars | yes; yes |
| `handoff save --rev` could overwrite a damaged checkpoint row (`ec97854`, beta.20) | Refuse `save --rev` with exit `3` (`integrity`) on corrupt rows without overwriting stored data | handoff › take leaves incomplete checkpoints and matching malformed revisions intact | skip `readCheckpoint` in `save --rev` branch | yes |
| SQLite `scopeCache` could serve stale summaries/tail across local or external writes (`d5c6a38`, beta.20) | `find`, `brief`, and `wake` on warm `SqliteStore` match uncached `MemoryStore` identically across local writes and cross-handle mutations | sqlite-cache › find, brief, and wake on warm cached handles match uncached memory store across writes and cross-handle mutations; warm scopeCache detects both local invalidations and post-warm external corruptions via data_version | drop `localWriteGen += 1`; drop `PRAGMA data_version` check | yes; yes |
| SQLite `fetchMemoriesByPositions` fixed-arity batcher could omit matched hits (`d5c6a38`, beta.20) | Every matched hit position returned by fixed-arity `IN` / `json_each` batchers preserves exact hits and ranking | sqlite-cache › find, brief, and wake on warm cached handles match uncached memory store across writes and cross-handle mutations | return only the first hit row from batcher | yes |

The historical 69 mutation checks are supplemented by the three MCP controls above and
the rendering controls in the table.
The new controls exercised a producer that reuses a Node Buffer, the wrong version fallback
and a batch rejected after negotiating 2025-03-26.
The `pendingErasures()` mutation removes a sort that predates beta.8; it is the same invariant, kept
as a control.

## Gaps

These fixes have no property here. Example tests already cover most of them, or they need something a
seeded in-process property cannot supply:

- Windows store protection on a live host: non-ASCII PowerShell invocation (beta.8), Windows path
  case-folding in `hostGit`/`realpathSync.native`, and live NTFS/mutex ACL enforcement. These need a
  Windows host and are covered by the Windows CI jobs (`test/sqlite-windows-acl.test.ts`,
  `test/windows-security.test.ts`).
- SQLite and Postgres live runtime behavior: POSIX `st_uid`/sidecar ownership, concurrent migration
  locks, role membership ownership (`pg_catalog`), and statement-level retries (beta.8, c3a7b8b,
  e0b50a3). These need real backends and processes. `test/sqlite-*`, `test/postgres-*` and the
  conformance suite cover them.
- CLI zoom and redact output escaping. `zoomText` is private, so it is reachable only through the
  binary.
- The private `inside()` fence in the host git lookup. It is reachable only through the CLI and a git
  checkout.
- The host git lookup reading a `.git` or `commondir` that is a FIFO (K-35, beta.14). It needs a
  FIFO and the binary: `test/cli/scope.test.ts` has one test for each, both checked to hang on the
  unfixed source and pass on the fix.
- Guard linear time. Input is capped at 280 bytes, so a timing property would measure noise.
- Release, deploy, CI and eval tooling (sealed sets, manifests, benchmark queries). These are scripts,
  not library invariants.
- Bugs before beta.1. Their commits were squashed, so only the plan's findings could be traced. Several
  library invariants (ranking, wake ordering, WAL image, MCP framing) are now covered here; the rest
  are covered by the plan's tickets and their example tests.
- Overlap. Many of these bugs also have an example test from their fix. The properties generalize
  them over random inputs; they replace none.
