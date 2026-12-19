# Formal models of relembra's state machines

TLA+ models of the state machines in `src/` whose correctness depends on interleaving: concurrent
processes, an asynchronous worker, or transactions that race. Each one is checked by exhaustive
breadth-first search over bounded constants. A pass therefore means "no violation within these
bounds". It is not a proof for every size.

## Every state machine

| Machine | States | Transitions | Code | Modeled | Why |
| --- | --- | --- | --- | --- | --- |
| M5 MCP stdio session | `legacyVersion` none / 2025-03-26 / other; per request queued, running, answered, dropped, rejected; `pendingCount` up to `MAX_PENDING_REQUESTS`; the `cancelled` set; `unflushed` | receive/triage/notify (reader), runRequest/runBatch (worker), negotiate, the lookahead `upcoming`, end of input | `src/cli/mcp.ts:41` negotiate, `:77` cap, `:481` cancellationKey, `:488` batchCancellations, `:666` serveMcp, `:730` respond, `:747` runRequest, `:762` runBatch, `:784` worker, `:804` receive, `:872` triage, `:904` notify | yes, `McpSession.tla` | Two concurrent loops share the pending, cancelled and negotiation state |
| M1 memory lifecycle | none, live, retracted, superseded, redacted; summaries over sources; promoted copies over an origin | note, submitSummary, promote, retract, supersede, redact, sweep, import replay | `src/relembra.ts:483` note, `:521` supersede, `:611` sweep, `:666` submitSummary, `:755` promote, `:881` retract, `:907` redact, `:1330` derivedClosure, `:1385` redactionPlan, `:1499` redactWithDerived, `:1537` liveDerived, `:1542` retractAll; `src/transfer.ts` | yes, `MemoryLifecycle.tla` | The cascades over derived memories are where a mistake would leave a fact live |
| M2 erasure and delivery | exposure rows; tombstone; outbox row; pending, acknowledged, unsupported per carrier | exposed (render, recordExposure, re-render), redactOne, deliverErasures, settle | `src/relembra.ts:431` exposed, `:991` deliverErasures, `:1510` redactOne; `src/sqlite/index.ts:242-259`, `:378`, `:523-550`; `src/postgres/index.ts:264-307`, `:515` | yes, `ErasureDelivery.tla` | Readers race redactions, and deliverers race each other |
| M3 SQLite open | rollback or WAL; schema version older, current, newer; main file versus WAL; write lock holder | readOnlySchemaVersion, switchToWalVerified, openDatabase, migrate, closeKeepingWal | `src/sqlite/database.ts:334`, `:388`, `:420`, `:438`, `:460`, `:493` openDatabase, `:571` closeKeepingWal; `src/sqlite/migrations.ts:158` migrate, `:197` checkedVersion | yes, `SqliteOpen.tla` | Several processes and versions open one file; a close can checkpoint |
| M6 transfer replay | `ReplayState` per memory (`absent`, `live`, `retracted`, `superseded`, `redacted`, `awaiting_tombstone`, `awaiting_redact`) + `subStatus` | note, summarize, promote, redactedForm, retract, supersede, redact, finish | `src/transfer.ts` `Replay.replayState`, `write`, `writeLive`, `writeRedactedForm`, `writeRetract`, `writeSupersede`, `writeRedact`, `finish` | yes, `TransferReplay.tla` | Redacted-form events reserve cross-scope identity and owe a trailing redact line before commit |
| M7 WAL scrub | `wal_scrub.redacted` and `scrubbed` counters; `HandleState` (`open`, `closing`, `closed`) and `ScrubPhase` | redaction commit (`markScrub`), `scrubWal` (`reading_mark`, `truncating`, `clearing_mark`, `retruncating`), `beginClose`, reopen | `src/sqlite/index.ts` `scrubWal`, `beginClose`, `enqueue`, `:239` `markScrub`, `:556-558` | yes, `WalScrub.tla` | Concurrent handles and readers race WAL checkpoints; `clearScrub` must advance only to the count read before truncation |
| M8 Postgres migration | `schemaExists`, `schemaOwner`, `ver`, `advLock`, `staleCatalog`, `MigrationPhase` (`preflight`, `acquiring_lock`, `preparing_schema`, `applying`, `done`) | `preflightMigration`, `pg_advisory_xact_lock`, `LOCK TABLE pg_catalog.pg_namespace`, `CREATE SCHEMA IF NOT EXISTS`, `checkSchemaOwnership`, `schemaVersion`, `applyPendingMigrations` | `src/postgres/migrations.ts` `migrate`, `preflightMigration`, `applyPendingMigrations`, `checkSchemaOwnership`, `schemaVersion` | yes, `PostgresMigration.tla` | Pooled openers race schema creation, catalog invalidations, ownership checks, and version upgrades |
| pi-durable takeover and crash | none of its own: the store's fence epoch per key, and op-id replay | advanceFence, enforceFence, integrationOpId | `src/relembra.ts:1107`, `:1113`; `src/pi-durable/index.ts:313` | no | A takeover is one monotone epoch, compared and raised inside the store transaction it guards. Each write is one transaction keyed by its op id. With no interleaving inside the library, a model would restate the code. `test/pi-durable-takeover.test.ts` and `test/pi-durable-crash.test.ts` cover it |
| M9 MCP line splitter | `SplitterState` (accumulating, discarding), owned partial bytes | receive, producer buffer reuse, newline or EOF reset | `src/cli/mcp-lines.ts` `LineSplitter` | yes, `McpFraming.tla` | A producer may overwrite a read buffer after each push |
| M10 Rendering budget | Full → optional wake index → validate only | Accept a whole row, try a shorter index, or stop emitting | `src/render.ts` `budgetedEntries` | yes, `RenderBudget.tla` | Tail corruption must still refuse the read |
| M11 Checkout handoff | `absent`, `open`, `claimed`, `corrupt` per `(repo, branch)` location | `FreshSave`, `StartTake`/`CommitTake`, `StartSaveRev`/`CommitSaveRev`, `Corrupt`, `Done` | `src/cli/handoff.ts` `runHandoff`, `readCheckpoint` | yes, `Handoff.tla` | Concurrent agents race CAS `--rev` claims and damaged rows must fail closed |

## How to run

The checker is [everystate](https://github.com/mattzcarey/everystate) 0.4.9. It is a TLC
re-implementation with TLC's config format, exit codes (0 pass, 12 invariant violated, 13 action
property violated) and output. It is not a dependency of this repository. Install it in an
empty directory outside the checkout, then run, for example:

```sh
npm install everystate@0.4.9
npx everystate -workers 4 -config <repo>/docs/specs/formal/McpSession.cfg <repo>/docs/specs/formal/McpSession.tla
```

Each `.cfg` runs with its own `.tla` (the cfg name starts with the module name). The results
below are everystate's own counts, from that command with each config.

| Config | Result | States generated / distinct | Depth |
| --- | --- | --- | --- |
| `RenderBudget.cfg` | pass | 6,186 / 690 | 6 |
| `RenderBudget-skipped.cfg` | `ValidateAll` violated (control, exit 12) | 535 / 146 | 4 |
| `McpFraming.cfg` | pass | 1,535 / 512 | 10 |
| `McpFraming-aliased.cfg` | `Owned` violated (control, exit 12) | 7 / 6 | 3 |
| `McpSession.cfg` | pass | 71,894 / 32,962 | 14 |
| `McpSession-large.cfg` | pass | 14,408,635 / 6,541,926 | 20 |
| `McpSession-cancel-init.cfg` | `InitAnswered` violated (control, exit 12) | 3,205 / 1,781 | 5 |
| `MemoryLifecycle.cfg` | pass | 1,885,065 / 471,553 | 9 |
| `ErasureDelivery-sqlite.cfg` | pass | 68,665 / 18,740 | 22 |
| `ErasureDelivery-postgres.cfg` | pass | 5,074 / 1,874 | 22 |
| `ErasureDelivery-unlocked.cfg` | `OutboxNamesEveryCarrier` violated (control, exit 12) | 129 / 78 | 7 |
| `ErasureDelivery-concurrent.cfg` | `NoConcurrentSend` violated (documented, exit 12) | 142 / 97 | 8 |
| `SqliteOpen.cfg` | `NeverTouchNewer` violated (control, exit 12) | 1,966 / 861 | 10 |
| `SqliteOpen-fixed.cfg` | pass | 6,415 / 2,296 | 20 |
| `SqliteOpen-open-store.cfg` | pass | 424 / 213 | 13 |
| `SqliteOpen-stale-write.cfg` | `OpenStoreNeverTouchesNewer` violated (control, exit 12) | 383 / 201 | 11 |
| `SqliteOpen-stale-close.cfg` | `OpenStoreNeverTouchesNewer` violated (control, exit 12) | 407 / 209 | 12 |
| `TransferReplay.cfg` | pass | 480,258 / 56,708 | 10 |
| `TransferReplay-no-await.cfg` | `NoLiveOverAwaitingTombstone` violated (control, exit 12) | 37 / 37 | 3 |
| `WalScrub.cfg` | pass | 49,219 / 15,282 | 30 |
| `WalScrub-buggy-clear.cfg` | `NoLostScrub` violated (control, exit 12) | 397 / 203 | 8 |
| `PostgresMigration.cfg` | pass | 952 / 598 | 22 |
| `PostgresMigration-unlocked.cfg` | `NeverTouchNewer` violated (control, exit 12) | 913 / 470 | 11 |
| `Handoff.cfg` | pass | 67,310 / 14,852 | 9 |
| `Handoff-no-cas.cfg` | `SingleWinnerPerRevision` violated (control, exit 12) | 1,975 / 953 | 6 |
| `Handoff-corrupt-claim.cfg` | `CorruptNotOverwrittenBySave` violated (control, exit 12) | 509 / 305 | 5 |

Each passing model also has mutations as positive controls. Each mutation is one textual change
that breaks one rule of the code, and it must make the checker fail. These mutants are not
committed. Each row gives the change, so it can be reapplied.

| Model | Mutation | Caught by |
| --- | --- | --- |
| M5 | StartRequest ignores `cancelled` | `CancelledQueuedNeverRun` |
| M5 | FinishRequest ignores `cancelled` (no drop check) | `CancelledGetNoAnswer` |
| M5 | FinishRequest does not settle `pendingCount` | `PendingAccounting` |
| M5 | a rejected batch keeps its slots | not caught: the state count is unchanged, so a conforming client never gets a batch accepted and then rejected |
| M1 | redaction's closure skips promoted copies | `RedactionCoversDerived` |
| M1 | the closure traverses only live memories | `RedactionCoversDerived` |
| M1 | retract does not cascade to summaries | `LiveSummarySourcesLive` |
| M1 | submitSummary accepts a retracted source | `LiveSummarySourcesLive` |
| M2 | the reader returns the text without the tombstone check | `OutboxNamesEveryCarrier` |
| M2 | SQLite: the exposure insert ignores the redaction's write lock | `OutboxNamesEveryCarrier` |
| M2 | Postgres: recorders skip the shared advisory lock | `OutboxNamesEveryCarrier` |
| M2 | settle overwrites a stored outcome | `SettledOnce` (exit 13) |
| M2 | settle keeps the pending row | `Accounted` |
| M2 | (control) the stored outcome equals every deliverer's answer | `SettledAsAnswered` violated, as documented |
| M3 | the newer relembra also writes files that fail the owner-only check | `NeverTouchNewer`, so the model's assumption is needed |
| M6 | `EnforceAwait = FALSE` (`TransferReplay-no-await.cfg`: skips `awaiting_tombstone` and `awaiting_redact` guards) | `NoLiveOverAwaitingTombstone` (exit 12) |
| M7 | `BuggyClear = TRUE` (`WalScrub-buggy-clear.cfg`: `clearScrub` writes current `redacted` instead of `before.redacted`) | `NoLostScrub` (exit 12) |
| M8 | `UseAdvisoryLock = FALSE` (`PostgresMigration-unlocked.cfg`: skips `pg_advisory_xact_lock`) | `NeverTouchNewer` (exit 12) |
| M11 | `EnforceCas = FALSE` (`Handoff-no-cas.cfg`: unguarded `UPDATE WHERE location=?`) | `SingleWinnerPerRevision` (exit 12) |
| M11 | `RejectCorruptSaveRev = FALSE` (`Handoff-corrupt-claim.cfg`: skips `readCheckpoint` on `save --rev`) | `CorruptNotOverwrittenBySave` (exit 12) |

## M9: MCP partial-line ownership (`McpFraming.tla`)

A line that spans reads must retain exactly the bytes the producer supplied. With two byte
values and a cap of eight, the model checks every held prefix, discarding after overflow,
and reset at a delimiter or EOF. The aliasing control finds a three-state counterexample:
receive a zero, let the producer change it to one, and observe that the retained byte changed.
This happens with Node's `Buffer.slice()`. The parser now copies partial lines into its own
growing array and decodes complete lines synchronously. The model abstracts UTF-8 decoding,
CR stripping, and frame emission. The seeded tests in `test/properties/mcp-lines.test.ts`
check those against a whole-stream oracle and reproduce producer reuse.

## M5: MCP stdio session (`McpSession.tla`)

The reader runs one whole line per step. The worker starts a request (up to its first await) and
finishes it in two steps, so a cancellation can be read in between. A batch runs in one step.

Invariants:

- `PendingAccounting`: `pendingCount` equals the slots held by queued and running requests.
- `CancelledArePending`: the cancelled set only names pending requests.
- `NegotiatesOnce`: the session negotiates at most once.
- `AtMostOneAnswer`: no request is answered twice.
- `CancelledGetNoAnswer`: a request whose cancellation was read while it was pending gets no
  answer.
- `CancelledQueuedNeverRun`: a request whose cancellation was read while it was still queued never
  runs.
- `InitAnswered`: a negotiated session answered its initialize.
- `NothingLost`: at the end of input, every request that took a slot was answered, dropped as
  cancelled, or refused with its batch line.
- `TypeOK`.

Bounds: `McpSession.cfg` uses 4 ids, 2 pending slots and 4 lines. `McpSession-large.cfg` uses 6,
3 and 6.

The client is assumed to follow MCP: it never reuses a request id, and it never cancels
`initialize`. Three behaviours appear only when a client breaks those rules. None is fixed here.

- `McpSession-cancel-init.cfg` drops the second rule. Trace: initialize (2025-03-26) is queued;
  the worker starts it; the client cancels it; the worker drops the answer. The session is then
  negotiated, but the client never got an initialize answer.
- If ids are reused, a stale cancellation stays on the key while an older request with the same id
  is still pending.
- A batch read before 2025-03-26 is negotiated (accepted on the lookahead) defers its
  cancellations to the worker. The worker applies them only to earlier elements of the same batch,
  never to requests queued before it. The comment "defer to the worker" reads as if they were
  applied later; the spec's SHOULD allows ignoring them.

## M1: memory lifecycle (`MemoryLifecycle.tla`)

Every transition is one store transaction, and both stores serialize writing transactions, so
the model is sequential. Scope rights, pins, trust ceilings, approvals and the fence can only
refuse a transition, so leaving them out keeps every reachable state of the code reachable.
`derivedClosure` is modeled as the code runs it: redacted memories are neither listed nor
traversed, and without `copies`, neither are promoted copies. `src/transfer.ts` replays the same
transitions with the same helpers. Its tombstone for a memory known only from the import file is
the `Tombstone` action.

Invariants:

- `LiveSummarySourcesLive`: every source of a live summary is live.
- `RedactionCoversDerived`: everything derived from a redacted memory is redacted, copies included.
  `promote`'s replay relies on this ("the origin is never redacted while its copy is not").
- `SummariesShareScope`: a summary is in its sources' scope.
- `SupersededWellFormed`: a superseded memory is not a summary, and its replacement is a note in
  the same scope.
- `NoResurrection` (action property): no status returns to live, and redacted is final.
- `RetractStaysInScope` (action property): retract and supersede change only live memories, to
  retracted (besides the target), and never a promoted copy.
- `TypeOK`.

Bounds: 4 ids and 2 scopes, which is enough for summaries of summaries, copies of copies and
summaries of copies. Result: pass, with no finding.

## M2: erasure and delivery (`ErasureDelivery.tla`)

One memory, two carriers (one reader each) and two concurrent deliverers. A redaction of several
memories reads every exposure under the same lock in one transaction, so a single memory covers
the ordering argument. The `Lock` constant selects the store:

- `"sqlite"`: the exposure transaction waits for the same writer lock, which
  the redaction holds from `BEGIN IMMEDIATE` to commit. The tombstone check is a later statement.
  The count read before the insert is not modeled. Exposure rows are never deleted, so the count
  can only make the insert skip rows that exist for good.
- `"postgres"`: recorders hold the shared advisory lock from before the insert until their commit.
  The redaction takes it exclusively at its exposures read. Store transactions run READ COMMITTED
  (`src/postgres/index.ts:145`), so that read sees every recorder that committed first.
- `"none"`: no lock at all, as a positive control.

Invariants:

- `OutboxNamesEveryCarrier`: once the memory is redacted, its outbox row names every carrier that
  was given its text. This is the erasure guarantee.
- `Accounted`: every carrier in the outbox is pending or settled, never both, and nothing else is.
- `SettledOnce` (action property): a stored outcome never changes.
- `TypeOK`.

Results: both stores pass. Without the lock, the checker finds the race the lock exists for:
render, redaction reads the exposures, insert, tombstone check (not yet redacted), the text is
returned, then the redaction commits without that carrier.

`ErasureDelivery-concurrent.cfg` shows two documented behaviours. Two deliveries running at once
may both send the same carrier (`ErasureHook`, `src/ports.ts:108-112`). When their answers
differ, the first settle wins (`SettledAsAnswered`), while each delivery's counts report what its
own hook answered (`ErasureDelivery`, `src/relembra.ts:259-267`). Neither is a bug.

Not checked: liveness, that pending work is eventually settled when the hook eventually answers.
That needs fairness assumptions on the hook, and no liveness property was run.

## M3: SQLite open (`SqliteOpen.tla`)

Versions are abstract: Old < Cur (this relembra's latest migration) < New (a newer relembra's).
One newer process may open the file, migrate it to New holding the write lock, and then crash
(its WAL frames stay) or close. The model relies on these SQLite rules: the last connection to
close a WAL file checkpoints it into the main file; a read-only connection with a read-only
`-shm` counts as a connection and never checkpoints; `BEGIN IMMEDIATE` waits up to the busy
timeout. It also assumes that no relembra writes files that fail the owner-only check. The last
mutation above shows that assumption is needed.

Invariants:

- `NeverTouchNewer`: a refused or failed open never changes a file that holds a newer schema (no
  checkpoint, no mode switch, no migration commit).
- `MigratesOnce`: the migration to Cur commits at most once, however many processes open the file.
- `Monotone` (action property): the version never goes down.
- `TypeOK`.

### Bug found and fixed: a failed open checkpointed a newer schema

Before the fix, `openDatabase`'s catch closed with `closeKeepingWal` only for
`SchemaTooNewError`. Every other error got a plain `db.close()`. `SqliteOpen.cfg` (the code
before the fix) is violated in 10 states:

1. This relembra probes the file (older schema), passes `switchToWalVerified` and opens the
   write-capable handle.
2. A newer relembra opens the file, takes the write lock, commits its migration and crashes,
   leaving the newer schema in the WAL.
3. This relembra's open fails after its last version read: a failing pragma in the shortest
   trace, or `BEGIN IMMEDIATE` timing out against the newer writer (the trace before the pragma
   step was modeled, one step longer).
4. The plain close is now the last one. It checkpoints the newer WAL into the main file and
   deletes the WAL.

This breaks the rule `test/sqlite-crash.test.ts` states for newer schemas: relembra never changes
such a file.

The fix (`src/sqlite/database.ts`, openDatabase's catch): every failure closes with
`closeKeepingWal`, except a failed owner-only check. That check runs last. Its plain close removes
the `-wal` and `-shm` that SQLite just created with the file's loose mode, and the next open
depends on that ("the files are checked again once SQLite has opened them",
`test/sqlite.test.ts`). `SqliteOpen-fixed.cfg` passes.

The test is "a newer schema committed while the open waits for the migration lock is left
unchanged by the busy failure" (`test/sqlite.test.ts`). An in-process connection holds
`BEGIN IMMEDIATE` on an older-schema WAL store. When the open's `BEGIN IMMEDIATE` fails busy, that
connection commits a newer schema and closes. The test then checks that the WAL survives, that
the main file and WAL bytes are unchanged, and that the next open refuses the file with
`SchemaTooNewError`. It fails without the fix, because the WAL is gone and the main file has
changed, and passes with it.

### A peer upgrades an open store

`WriteOpened` represents a schema check and mutation under the same writer lock.
A stale handle cannot enter the caller's transaction, insert exposures, clear scrub
marks or publish a backup after the upgrade commits. At close, a handle observing a
newer schema uses a read-only holder to preserve the WAL. Removing either guard
independently violates `OpenStoreNeverTouchesNewer` in EveryState 0.4.13.

The close step assumes the upgrade is visible by the final check and the holder can
open. SQLite cannot run a checkpoint inside the writer transaction. A migration
between a version read and a checkpoint or native close remains outside the model.
Stop old processes before upgrading. The Bun property and Node smoke test compare
the main file and WAL byte for byte after a peer has committed.

## M6: transfer replay (`TransferReplay.tla`)

Per-memory replay state machine for `src/transfer.ts` (`Replay.write` and `Replay.finish`).
Each memory id moves across `absent`, `live`, `retracted`, `superseded`, `redacted`,
`awaiting_tombstone` (when a redacted-form event arrives for an absent memory and `subStatus`
tracks `live` / `retracted` / `superseded` across `logOnly` events until its `redact` line
writes the tombstone), and `awaiting_redact` (when a redacted-form event arrives over a stored
non-redacted memory and `subStatus` tracks the underlying stored status, including cascade
redactions, until the memory's own `redact` line arrives).

Invariants:

- `NoResurrection`: checks the outer replay state — no memory whose outer state became non-live
  (`retracted`, `superseded`, `redacted`, or `awaiting_tombstone`) ever returns to outer state
  `live`. (A redacted-form event over an existing live row enters outer state `awaiting_redact`
  while preserving `subStatus = "live"` until its matching `redact` event arrives.)
- `NoLiveOverAwaitingTombstone`: checks the outer replay state — once a redacted-form line owes a
  tombstone or redact, the memory's outer state cannot remain or become `live` before its `redact`
  line arrives (`awaiting_redact` keeps `subStatus` only to track the pre-existing stored status).
- `FinishLeavesNoOwedTombstones`: once `Finish` succeeds, no memory owes a tombstone or remains in
  `awaiting_tombstone` or `awaiting_redact`.
- `RedactedIsFinal`: once `redacted`, a memory stays `redacted`.
- `TypeOK`.

Bounds: `TransferReplay.cfg` uses 3 ids (`a`, `b`, `c`) and 2 scopes (`s`, `t`), covering
summaries, cross-scope promotions, supersedes, cascade redactions, and awaiting states.
`TransferReplay-no-await.cfg` (`EnforceAwait = FALSE`) fails `NoLiveOverAwaitingTombstone` at
depth 3 (exit 12).

## M7: WAL scrub (`WalScrub.tla`)

Two concurrent handles (`h1`, `h2`) and an external read-only snapshot reader sharing one SQLite
WAL and `wal_scrub(redacted, scrubbed)`. Handles cycle through `HandleState` (`open`, `closing`,
`closed`) and `scrubWal`'s phases (`scrub_read`, `scrub_truncate`, `scrub_clear`,
`scrub_retruncate`, `scrub_check`).

Invariants:

- `ScrubbedNeverExceedsRedacted`: `scrubbed <= redacted`.
- `NoLostScrub`: every redaction whose old page frames remain in `walFrames` has `k > scrubbed`.
- `TruncatedImpliesNoUnscrubbedBeforeMark`: no redaction `<= scrubbed` still has frames in
  `walFrames`.
- `PendingDetectedAfterFailedClose`: a handle closing while `walFrames` is non-empty at its final
  check never closes cleanly without throwing `WalScrubError`.
- `TypeOK`.

Bounds: `WalScrub.cfg` uses 2 handles and `MaxRedactions = 3`. `WalScrub-buggy-clear.cfg`
(`BuggyClear = TRUE`, writing current `redacted` instead of `before.redacted`) fails
`NoLostScrub` at depth 8 (exit 12) when `h2` commits redaction 2 between `h1`'s truncation and
`clearScrub`.

## M8: Postgres migration (`PostgresMigration.tla`)

Two concurrent Postgres openers (`p1`, `p2`) racing preflight ownership/version checks,
`SET TRANSACTION ISOLATION LEVEL READ COMMITTED`, `pg_advisory_xact_lock`,
`LOCK TABLE pg_catalog.pg_namespace IN ACCESS SHARE MODE` (clearing stale pooled catalog
lookups), `CREATE SCHEMA IF NOT EXISTS`, in-lock `checkSchemaOwnership`, `schemaVersion`, and
forward-only migration, alongside an optional newer-version opener (`NewerMigrate`) and a
foreign-role pre-created schema (`ForeignPrecreate`).

Invariants and properties:

- `AppliedOnce`: every migration `1..Cur` commits at most once.
- `NeverTouchNewer`: no opener writes to a schema whose version is above `Cur`.
- `ForeignSchemaRefused`: no opener creates tables or applies migrations in a foreign-owned
  schema.
- `Monotone` (action property): `ver' >= ver`.
- `TypeOK`.

Bounds: `PostgresMigration.cfg` uses 2 openers with `Old = 1`, `Cur = 2`, `New = 3`.
`PostgresMigration-unlocked.cfg` (`UseAdvisoryLock = FALSE`) fails `NeverTouchNewer` at depth 11
(exit 12).

## M10: Rendering budget

`RenderBudget.tla` starts after the empty frame has been paid for. It explores five rows
and six remaining byte units. Full entries cost one to four units, index entries one to
three, including separators. Only a wake can switch to the index. Each row may have
invalid metadata. The invariants check that emitted rows form a prefix, that their
total cost plus the remaining space stays constant, and that invalid metadata refuses
the result even after overflow. UTF-8 encoding, filtering and retrieval are outside the
model. The seeded rendering tests compare actual UTF-8 boundaries to eager output.

With tail validation removed, a three-unit row fits, a four-unit row overflows, and a
third row carries invalid metadata. The unchecked reader accepts that input. The
negative control detects the violation at depth four.

## M11: Checkout handoff (`Handoff.tla`)

`Handoff.tla` models local checkout/branch handoffs (`src/cli/handoff.ts`) across two
isolated location keys (`main`, `feat`), two competing agents (`a1`, `a2`), and a
three-revision bound (`MaxRevs = 3`). States per location are `absent`, `open`, `claimed`,
and `corrupt`.

Invariants checked (`CHECK_DEADLOCK TRUE`):

- `RevisionStateConsistent`: `state[l] = "absent"` iff `rev[l] = 0` and `owner[l] = "none"`.
- `SingleWinnerPerRevision`: at most one `take --rev` can commit against any revision on a
  given location key.
- `CorruptNotOverwrittenBySave`: `save --rev` must validate existing checkpoints via
  `readCheckpoint` and fail closed on corrupt rows rather than overwriting them; only
  `done --rev` matching the stored revision clears a row.

Negative controls: `Handoff-no-cas.cfg` (`EnforceCas = FALSE`) violates
`SingleWinnerPerRevision` at depth 6; `Handoff-corrupt-claim.cfg`
(`RejectCorruptSaveRev = FALSE`) violates `CorruptNotOverwrittenBySave` at depth 5.
