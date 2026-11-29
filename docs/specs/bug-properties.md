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
| Budget measured before the egress filter (IMPLEMENTATION-PLAN §10) | wake, brief and find text is within budget after the filter, or `BudgetError` | render › wake, brief and find stay within budget after the egress filter, or refuse | no post-filter size check | yes |
| An empty rendering recorded exposures (IMPLEMENTATION-PLAN ticket 16) | Filtered text that is empty or white space carries no memory id | render › (same test) | `memoryIds` ignores the filtered text | yes |
| The in-memory store's `erasures()` was not in seq order (e813db7, beta.8) | `erasures()` and `pendingErasures()` are in seq order whatever the write order; a page after a seq holds the next pending rows | erasure › erasures() and pendingErasures() give seq order whatever the write order | `erasures()` unsorted; `pendingErasures()` unsorted | yes; yes |

28 bugs, 27 properties (one test holds two invariants), 37 mutations: all 37 fail without their fix.
The `pendingErasures()` mutation removes a sort that predates beta.8; it is the same invariant, kept
as a control.

## Gaps

These fixes have no property here. Example tests already cover most of them, or they need something a
seeded in-process property cannot supply:

- Windows store protection: non-ASCII paths (beta.8), `normalizeRemote` and path folding, ACLs. These
  need a Windows host and are covered by the Windows CI jobs.
- SQLite and Postgres: ownership, WAL header and page size, concurrency, reserved schema names
  (beta.8, c3a7b8b, e0b50a3). These need real backends and processes. `test/sqlite-*`,
  `test/postgres-*` and the conformance suite cover them.
- MCP batching and negotiation (13a8229, 6048d46, e0b50a3). This is protocol framing over stdio.
  `test/mcp*.test.ts` covers it.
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
- Bugs before beta.1. Their commits were squashed, so only the plan's findings could be traced. Two
  are here; the rest are covered by the plan's tickets and their example tests.
- Overlap. Many of these bugs also have an example test from their fix. The properties generalize
  them over random inputs; they replace none.
