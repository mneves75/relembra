# Changelog

All notable changes to relembra. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and the project uses [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [1.0.0-beta.24] - 2027-01-02

### Upgrading from beta.23

- Update the library or replace the CLI as usual. SQLite schema 6, PostgreSQL
  schema 4 and the Blood store protocol are unchanged. Existing stores need
  no migration or index rebuild.

### Faster SQLite reads

- Score `find` and `brief` from postings joined directly to document lengths,
  sequence numbers and IDs. Skip a stem list when every matching document
  already has the exact spelling. Ranking and tie breaks are unchanged.
- Check metadata byte lengths for `wake` and `brief` without converting each
  ID and scope to a BLOB twice.

## [1.0.0-beta.23] - 2026-12-30

- Add `relembra/blood` for Node and Bun hosts that choose Blood 0.5.0 explicitly.
  One native process owns SQLite or libpq transactions while the host supplies
  `createRelembra` policies and callbacks. Existing imports and schemas stay valid.
- Add the instructions, setup and memory audit commands. Harden handoff validation
  and support read-only SQLite observations with an up-to-date schema.
- Keep the public demo usable with large text and touch input. Preserve emoji
  boundaries and the position of the save button when examples change.
- Say in each MCP and pi-durable tool description what the tool returns, which scopes it can
  change, how `find` differs from `brief`, that each branch keeps its own handoff checkpoint, and
  that a stale handoff revision is refused. `retract` and `supersede` say that a session outside a
  project can change the global scope itself. Tool names, inputs and behavior are unchanged.

## [1.0.0-beta.22] - 2026-12-19

### Upgrading from npm beta.15

- Stop older clients and back up the database before upgrading. Postgres schema 4
  widens revision numbers and can rewrite the memories table under an exclusive
  lock. Allow time and disk space for the rewrite. Older clients refuse schema 4.
- If you use the optional `@earendil-works/pi-durable` peer, install exactly
  `1.10.0` and use a nonblank host namespace of at most 495 UTF-8 bytes.

### Changes since beta.20

- Fix a SQLite term-index buffer-growth regression (`C2-TERM-1`, introduced in
  source-only `beta.21`) where the first query on a fresh handle crossing the
  2,048-slot scratch buffer boundary could write a posting count to the replaced
  array and drop or under-score a matching memory.
- Retry SQLite busy errors during the initial schema-version check in `backup()`
  so callers receive `StoreBusyError` instead of a raw SQLite error.
- Include all `beta.21` changes (never published): stale-handle SQLite write,
  backup and WAL close guards after peer schema upgrades, shared snapshot helper
  for ranked reads, single-pass posting counts with stem reuse and universal-exact
  stem skipping, three test shards per Windows architecture, and updated MCP test
  client, Bun types, TypeScript and development lockfile.

## [1.0.0-beta.21] - 2026-12-18

### Upgrading from npm beta.15

- Stop older clients and back up the database before upgrading. Postgres schema 4
  widens revision numbers and can rewrite the memories table under an exclusive
  lock. Allow time and disk space for the rewrite. Older clients refuse schema 4.
- If you use the optional `@earendil-works/pi-durable` peer, install exactly
  `1.10.0` and use a nonblank host namespace of at most 495 UTF-8 bytes.

### Changes since beta.20

- Refuse stale SQLite writes and backup publication after another handle upgrades the
  schema. Preserve an observed newer WAL at close. Stop older processes before upgrading.
- Share one SQLite snapshot helper for ranked reads. Count matches per posting list,
  reuse stem results and skip stem reads for terms present exactly in every document.
- Run three test shards per Windows architecture, keeping both required checks.
- Update the MCP test client, Bun types, TypeScript and the development lockfile.

## [1.0.0-beta.20] - 2026-12-16

### Upgrading from beta.15

- Back up Postgres and stop older clients before opening the store. Schema 4 widens
  revision numbers and can rewrite the memories table under an exclusive lock. Allow
  time and disk space for the rewrite. Older clients refuse the new schema.
- If you use the optional `@earendil-works/pi-durable` peer, install exactly `1.10.0`.
  Use a nonblank host namespace of at most 495 UTF-8 bytes.
- The changes since beta.15 include local CLI and MCP handoffs, atomic MCP `supersede`,
  Git scope resolution, fixes for fragmented MCP input, lower rendering overhead,
  SQLite/Postgres read-path optimizations, and formal verification of `Handoff.tla`.
  See the beta.16 through beta.19 entries below for details.

### Performance

- Add lazy per-connection prepared-statement caching (`lazyStmt`), bounded batch position
  fetching (`createPosBatchFetcher`), handle-local `scopeCache` keyed by `data_version`
  and `localWriteGen`, and reusable typed-array scratch buffers for BM25 term scoring in
  the SQLite store, cutting warm `wake` and `brief` read overhead while preserving identical
  scoring and validation behavior (`src/sqlite/index.ts`, `src/sqlite/term-index.ts`,
  `src/ranking.ts`).
- Optimize Postgres term-index reads (`src/postgres/term-index.ts`) and build a minified
  landing-page stylesheet (`site/assets/site.min.css`), removing four unused font files
  and their license text from `site/assets/fonts/`.

### Fixed

- Validate stored checkpoint rows with `readCheckpoint` before `handoff save --rev`
  modifies a row so corrupt checkpoints fail closed without being overwritten
  (`src/cli/handoff.ts`), and eliminate FAQ accordion layout shifts on the landing page
  using fixed answer-stage geometry and `scrollbar-gutter: stable`.

### Verification & CI

- Formalize M11 `Handoff.tla` (`docs/specs/formal/Handoff.tla`) alongside negative
  controls (`Handoff-no-cas.cfg`, `Handoff-corrupt-claim.cfg`) verified with EveryState
  `0.4.12`, and add mutation-verified SQLite scope-cache and handoff properties in
  `test/properties/sqlite-cache.test.ts` and `test/properties/handoff.test.ts`
  (`docs/specs/bug-properties.md`).
- Update Biome and GitHub Actions dependencies and parallelize test/site build scripts for
  faster CI feedback.

## [1.0.0-beta.19] - 2026-12-15

### Upgrading from beta.15

- Back up Postgres and stop older clients before opening the store. Schema 4 widens
  revision numbers and can rewrite the memories table under an exclusive lock. Allow
  time and disk space for the rewrite. Older clients refuse the new schema.
- If you use the optional `@earendil-works/pi-durable` peer, install exactly `1.10.0`.
  Use a nonblank host namespace of at most 495 UTF-8 bytes.
- The changes since beta.15 include local CLI and MCP handoffs, atomic MCP `supersede`,
  Git scope resolution, fixes for fragmented MCP input and lower rendering overhead.
  See the beta.16 through beta.18 entries below for details.

### Fixed

- Reject malformed checkpoint revisions before resuming or taking work. Recheck the
  branch after Git inspection so a switch cannot silently mix two checkouts' state.
- Verify the npm channel against the retained package before deploying the site.
  An unexpected prerelease channel now stops publication of the site.

## [1.0.0-beta.18] - 2026-12-14

- Preserve portable revision numbers above 2,147,483,647 on Postgres. Schema 4 widens
  the column on first open. Stop older writers and allow time for a table rewrite.
- Refuse incomplete handoff checkpoints without claiming them. Reject Git identities
  with invalid UTF-8 and report unknown drift for undecodable dirty paths or Git status warnings.
- Keep segmented controls readable while changing language or selecting a different project.
- Reject blank pi-durable host namespaces and document the 495-byte maximum.
- Continue pending work across agents with worktree-local checkpoints in the CLI and
  stdio MCP server. Session start signals pending work without injecting its contents.
- Add atomic `supersede` to the local MCP server and expose `resolveGitScope` from `relembra/git`.

## [1.0.0-beta.17] - 2026-12-12

- Stop constructing text once the rendering budget runs out. Continue checking metadata
  on every omitted row and retain the wake index. Test byte boundaries against a seeded
  reference implementation. Skip emoji scans for strings without invisible characters.
- Reduce landing page transfers with a vector poster and on-demand captions.
- Run Windows ARM tests in two independent shards. The original required status check
  now requires both shards to pass. Use Bun 1.4.5 for stable CI jobs.

## [1.0.0-beta.16] - 2026-12-11

- Fixed partial MCP lines changing when a transport reuses its input buffer. Complete lines
  decode in place and fragmented lines grow in bounded, owned storage. Added seeded framing
  and negotiation properties and a bounded TLA+ model with a failing aliasing control.
- Reduced first-load transfers and late layout changes on the bilingual site with a subset
  display font, system body fonts, and a WebP video poster.
- Run lint and type checking concurrently in CI. Reuse a pristine build for independent
  build-cache fixtures. The optional pi-durable peer now requires exactly 1.10.0.
  Updated the MCP test client to 2.5.0 and refreshed pinned development tools and overrides.

## [1.0.0-beta.15] - 2026-12-07

### Library & Store APIs

- Added `sliceUtf8` / `MIN_UTF8_RANGE_BYTES` (`src/utf8-range.ts`): UTF-8 scalar-aligned slicing
  with downward start alignment, `ignoreBOM: true`, lone-surrogate/invalid-budget checks, and
  `nextOffset` continuation.
- Added opaque scope-bound `rlmc1_` event cursors (`encodeEventCursor`, `decodeEventCursor`,
  `CursorError`), keyset pushdown (`afterSeq` / `limit`) on SQLite, Postgres, and Memory stores,
  `exportJsonlPage` in `relembra`, and `relembra export --after <cursor> --limit <n>` in the CLI.
- Extracted zero-import, deep-frozen `MCP_TOOL_MANIFEST`, `MCP_INSTRUCTIONS`, and `listMcpTools`
  (`src/mcp-manifest.ts`) covering all five protocol revisions (`2024-11-05` through `2026-07-28`),
  exported directly from `relembra`.
- Added `SqliteStore.dataVersion()` with persistent pending-scrub retry tracking across external
  commits and read-snapshot releases (wired into `relembra mcp` at every `tools/call` boundary),
  and linearizable owner-only `SqliteStore.backup(destPath)` (`VACUUM INTO` inside `0700` /
  protected-ACL staging verified under `BEGIN IMMEDIATE` before atomic `linkSync`).

### CLI, Site & Test Isolation

- Added `relembra mcp-config [--env-vars]` and strictly read-only `relembra doctor` (using
  `inspectReadOnlyDatabase` with `?mode=ro&readonly_shm=1` / `?mode=ro&immutable=1` / in-memory
  `walImage` replay so missing, older-schema, or WAL-blocked stores are never created or mutated).
- Upgraded `site/` into a 2×2 demo grid (`#fatia` live UTF-8 slicing + `exportJsonlPage` cursor
  pagination), WebMCP registration (`document.modelContext` + `navigator.modelContext` +
  `window.relembraAgent`) with unconditional `confirm === true` gating on `redact_demo`, and clean
  `relembra mcp-config` onboarding defaults within the 131,000-byte first-load budget.
- Added unconditional `test/preload.ts` (`bunfig.toml`) so unit tests isolate `RELEMBRA_HOME` /
  `HOME` / `RELEMBRA_SCOPE` before any test file loads.

### Performance

- Core query paths (`find`, `wake`, `brief`): added exact MaxScore upper-bound pruning in SQLite's
  term index (`findTopByTerms`), bounded single-snapshot `briefCandidates` (SQLite and Postgres),
  and bounded `wakeCandidates` (SQLite and Postgres) with full metadata validation and exact
  byte-for-byte output parity. On a 20,000-memory SQLite store (CPU p50), Bun `find` dropped
  46.7% (5.25 → 2.80 ms), `wake` dropped 81.8% (32.52 → 5.91 ms), and `brief` dropped 94.8%
  (126.50 → 6.53 ms); Node 26 dropped 28.8% (`find`), 90.0% (`wake`), and 93.1% (`brief`).
- Landing page (`site/`): normalized fallback font metrics (`font-size-adjust: from-font`),
  deferred below-the-fold rendering (`content-visibility: auto` with `contain-intrinsic-size`),
  lazy-loaded video, and declarative Invoker Commands (`command="--copy"`) with WCAG 2.5.3
  Label-in-Name external `.cmd__tip` status regions.
- CI pipeline: decoupled Unix and Windows CLI builds (`cli-unix`, `cli-windows`) and Linux/Windows
  Bun test lanes (`bun-linux-arm`, `bun-windows`) while preserving all 21 required status checks on
  `main`, plus single-spawn Windows `create-checked` ACL verification under the creation mutex.

### Security

- Postgres store open & queries (`PG-OWNER-01`, `PG-PATH-01`): included foreign tables
  (`relkind = 'f'`) in `checkSchemaOwnership`, verified `schema_version` is an owned ordinary table
  (`relkind = 'r'`) in `pg_catalog.pg_class` before any `SELECT` (and pinned with `ACCESS SHARE`
  inside the migration transaction), and qualified built-in Postgres functions with `pg_catalog.`
  plus explicit `0::bigint` on `hashtextextended` so a lower-trust role on `search_path` cannot
  intercept calls via an exact-match overload.
- Pages checks the gated commit SHA before building (`PAGE-GATE-01`), so a concurrent merge cannot
  change which commit the dispatch publishes.
- Updated transitive devDependency `cross-spawn` (`@modelcontextprotocol/client`) from `7.0.6` to
  `7.1.2`, resolving `GHSA-ghv9-86vm-4v8m` (`bun audit`: 0 vulnerabilities across 135 packages).
- Updated devDependency override `ws` from `8.21.0` to `8.23.1`, resolving `GHSA-37g9-w4hg-h9qr`
  (`bun audit --json`: 0 vulnerabilities).
- CLI MCP server: retained store ownership until `serveStdio` completes so stdin errors still run
  `store.close()` and final SQLite WAL scrubbing.
- Security audit (`docs/security/AUDIT-2026-12.md`): six-phase audit completed on `1.0.0-beta.15`
  (`RLM-2026-12-01`..`03` fixed before release).
- CLI scope: read `.git` / `commondir` pointer files non-blockingly with a 64 KiB cap
  (`MAX_GITFILE_BYTES`), reject NUL bytes, resolve symlinks cleanly (`realpathSync.native`), and
  extend `hostGit` enclosing-checkout fencing across `.git` directory symlinks, regular
  `.git/commondir` directories, and ancestors of linked worktrees' main checkouts.
- CLI MCP: enforce `2025-03-26` `MAX_PENDING_REQUESTS` batch size (`-32600`, `maxBatch: 64`) and
  weighted backpressure for invalid batch elements, and wire cooperative `dataVersion()` WAL scrub
  sync on `tools/call`.
- SQLite `walImage`: linear two-pass WAL replay capped at `mainPages + committedFrames + 1`, with
  handle cleanup on `imageSchemaVersion` failure.
- Site assemble script: stage tarball extraction via a temporary tar file without shell pipe
  masking.
- Windows store creation: validated all existing ancestors under the creation mutex before adopting
  a concurrently created store file, and prefixed all PowerShell script globals with `$G_` and
  helpers with `F_` to prevent case-insensitive local or built-in alias shadowing.

### Formal Verification & Testing

- Added 3 TLA+ formal models (`TransferReplay.tla`, `WalScrub.tla`, `PostgresMigration.tla`) plus
  3 negative-control mutant configurations verified in `everystate 0.4.1`, and refactored
  `src/transfer.ts:write` (cognitive complexity 61 → 3) and lifecycle handles into explicit state
  machines.
- Added 17 seeded bug-history property tests across 5 files (`ranking`, `wake-order`, `wal-image`,
  `mcp-lines`, `scope-and-boundaries`; 44/44 passing, 43,854 assertions, 32/32 mutations verified).
- Simplified 6 core modules (`args`, `errors`, `mcp`, `postgres/migrations`, `cli/main`, `guard`),
  cutting their cognitive complexity from 715 (max 44) to 586 (max 19) and overall max cyclomatic
  complexity from 40 to 29.

### Documentation

- The README, `docs/ARCHITECTURE.md`, the landing page and the `relembra/pi-durable` header
  name the pi-durable peer the package pins and tests, `1.5.2`, instead of `1.4.0`.
- Updated `docs/RELEASE.md` to reference `cli-unix`, `cli-windows`, `bun-linux-arm`, and
  `bun-windows`.

## [1.0.0-beta.14] - 2026-11-29

Erasure accounting for the session-start hook, signed build provenance for the hosted binaries, a
SQLite open fix found by a TLA+ model, faster session starts and CI, and a lighter landing page.
The export format, the SQLite and Postgres schemas, and the CLI exit codes are unchanged.

### Security

- CLI hook: `relembra hook` records each wake it prints as an exposure under the carrier
  `hook:session-start` (kind `hook`) before printing it, so a later redaction lists the
  session-start hook as a pending carrier in `relembra check`. It used to record nothing, so
  `check` reported no pending erasure while every session since held the text (audit
  RLM-2026-11-01). A session start writes only when its wake carries a memory not yet recorded;
  if that write cannot happen (a busy or read-only store), the hook prints no wake (with `--json`,
  `data` is `null`), where it used to print the wake.
- CLI scope: the `.git` file of a linked worktree or submodule, and its `commondir`, are read only
  when they are regular files, through an open that never waits and is checked on the open
  descriptor. A FIFO there used to block every command run below that folder, the session-start
  hook included, before git's 2 s timeout could apply (K-35, from the beta.13 review); a FIFO or a
  device is now passed over, as an unreadable file was.
- Release: the `ci` push to `main` signs SLSA build provenance for every CLI binary it builds (a
  separate `attest` job with `actions/attest`), and `scripts/deploy.sh hmo` refuses a Linux or
  Windows binary whose `gh attestation verify` fails for this repository's `ci.yml`, the release
  commit and `main`. Check a download with `gh attestation verify <file> --repo
  mneves75/relembra` (README). The macOS binary is built on the release machine and has no
  attestation (audit RLM-2026-11-02).
- Audit: `docs/security/AUDIT-2026-11.md`, the 2026-11 audit of every layer, with both findings'
  resolution.

### Changed

- CLI scope: asks git for the origin first (`remote get-url origin`) and runs
  `rev-parse --git-common-dir` only when the key or name needs it (no origin, or an origin with no
  last segment) or to classify a failure, so a session start in a repository with
  an origin runs one git instead of two. With no `.git` above the folder, `rev-parse` goes first,
  so a session start outside any repository still runs one git. Keys, names and error codes are unchanged; a repository
  whose path git prints with a control character is now refused only when that path is used, not
  when the origin alone keys the scope. Measured `relembra hook` wall time at heavy load: min
  145→113 ms with Homebrew git, 353→238 ms with `/usr/bin/git` first on PATH.
- Wake: orders the scope in one pass, skips the coverage map when no summary is live, and checks
  id and scope bounds without encoding short values; the same rendering, about 10% fewer
  instructions for a 20,000-memory scope. A differential test pins both against the earlier
  implementation.
- CI: `bun-native` no longer repeats the build toolchain tests that `bun-toolchain` already runs
  (`RELEMBRA_SKIP_BUILD_TOOLCHAIN=1`); `node-windows` installs no Bun and no dev dependencies; the
  Windows store tests and the SQLite round-trip seeds get headroom for slow hosted runners
  (60 s).
- Landing page: the first visit is 9.5% smaller (137 KB to 124 KB with gzip). Martian Mono ships
  without its unused weights under 400, and the page loads a minified build of its script
  (`site/assets/site.min.js`, from `bun run build:site`). A test holds the first-load bytes to a
  budget; full-page screenshots differ by at most 0.01% of pixels, each by 1/255.

### Fixed

- SQLite: an open that fails for any reason other than a newer schema (the migration lock busy, a
  pragma failing) closes keeping the WAL. A newer relembra can commit its schema after our last
  version read and exit; the plain close was then the last connection and checkpointed that newer
  WAL into the main file. A failed owner-only check still closes normally, removing the sidecars
  SQLite created with the file's loose mode. Found by `docs/specs/formal/SqliteOpen.tla`.

### Added

- `test/properties/`: seeded, replayable property tests for 28 fixed bugs whose fix an in-process
  property can express (27 properties; each of 37 mutations that reintroduce a bug fails one).
  `docs/specs/bug-properties.md` maps each bug to its property and lists the fixes left to example,
  backend and platform tests.
- `docs/specs/formal/`: TLA+ models of the MCP session, the memory lifecycle, erasure delivery on
  SQLite and Postgres, and the SQLite open, checked with everystate, with each run's state count,
  the mutations each catches, and what is left unmodeled.

## [1.0.0-beta.13] - 2026-11-26

Security-audit hardening across the CLI, core guard and transfer, SQLite and Postgres stores, and
CI workflow, plus configurable wake budgets on `relembra hook`. The export format, SQLite and
Postgres schemas, and CLI exit codes are unchanged.

### Added

- CLI hook: `relembra hook` accepts `--budget` and `RELEMBRA_WAKE_BUDGET` to cap the emitted
  `additionalContext` UTF-8 bytes (#37).

### Fixed

- CLI output and scope: escapes every stored field printed by `relembra zoom` and `relembra redact`
  (provenance, ids, scope, origin, sources, redacted and derived lists); refuses bare repositories
  and `HEAD`+`commondir` layouts before invoking `git` (`bare-repository`) and passes
  `-c safe.bareRepository=explicit` (deliberate bare repositories now require `RELEMBRA_SCOPE`);
  fences every enclosing checkout, bare layout, and linked worktree's main checkout (preserving
  trailing spaces in gitfiles and `commondir`) from `hostGit`'s `PATH`; enforces `RELEMBRA_HOME`
  directory type, owner-only mode, and UID checks on `init` and every store command (#43).
- Core transfer and guard: validates file cap, line 1 header, scope ownership/write rights, and
  bounds in `importJsonl` before opening `store.transaction` and checks event scopes against a
  `Set`; replaces backtracking assignment regex and recursive compound-token rescanning in
  `guard.ts` with a linear scanner (#43).
- SQLite and Postgres: verifies POSIX `st_uid` on SQLite store files and `-wal`/`-shm`/`-journal`
  sidecars (`StoreFileOwnerError`, CLI `store-file`/`owner`); verifies Postgres schema and relation
  ownership (`pg_namespace.nspowner` and `pg_class.relowner` via
  `pg_has_role(current_user, owner, 'MEMBER')`) in one atomic `pg_catalog` query before reading
  `schema_version` and again under the migration lock (`SchemaOwnershipError`) (#43).
- CI and tests: excludes the informational `pi-durable@latest` probe from `push` runs in `ci.yml`
  (`if: github.event_name != 'push'`), prunes duplicate/implementation-bound tests (#43), and bumps
  `zizmor-action` (#28) and dev dependencies (#29).

## [1.0.0-beta.12] - 2026-11-24

Repository-wide hardening across the core library, SQLite and Postgres adapters, CLI, MCP server,
`pi-durable` integration, and release/CI tooling. The export format, SQLite and Postgres schemas,
and CLI exit codes are unchanged.

### Fixed

- Guard: assignment scanning now handles unclosed and embedded quotes explicitly and inspects URL
  query parameters and colon-delimited identifiers by component (case-insensitive URL schemes),
  reducing false positives on ordinary URLs and store names while closing quoted-assignment bypasses.
- Core & transfer: rejects host clock readings outside valid epoch milliseconds, guards generated
  memory-id collisions, enforces current pin rights on `supersede` replay (including when the
  superseded original was later redacted), rejects sparse source arrays, bounds `maxAgeDays`,
  closes the `awaitingTombstone` live overwrite gap, compares sources/origin order-independently on
  idempotent replay, floors summarize/promote trust via `trustOf`, fixes export byte-cap boundary
  without a trailing newline, clamps import skew to `MAX_EPOCH_MS`, and preserves `principalId: null`
  on tombstone-only retention-cascade source redacts.
- OptMem import: pre-screens plain and dated store sources before writes, skips trailing zero blocks
  in one pass while preserving crash-cut tails, rejects misaligned or embedded-newline chunks as
  `not-optmem`, and checks `MAX_IMPORT_EVENTS` before scanning.
- SQLite & Postgres: resolves parent directories via `realpathSync.native` while keeping leaf
  symlink checks, opens every SQLite handle via `pathToFileURL`, validates `-journal` sidecars,
  fixes read-only WAL schema-version retries and `switchToWalVerified` error rollback, prepares
  statements under `busyTimeoutMs`, memoizes concurrent `close()`, checks full WAL truncation
  counters, locks `store_lock` before Postgres upgrade backfills, and treats SQLSTATE `40003` as
  commit-unknown.
- CLI, MCP & `pi-durable`: fails closed on git errors, broken worktrees, and damaged bare repos
  under `LC_ALL=C`; validates `check` home directories before opening; surfaces `WalScrubError` on
  `redact`, `sweep`, `import`, and `hook` without hiding committed outputs of non-redacting
  commands; rejects `--json` / `--` inside value-flag slots; handles short writes, `EAGAIN`, and
  hangup on `/dev/tty`; scopes `2025-03-26` MCP batch cancellations to negotiated sessions and
  prior pending keys; and skips `pi-durable` exposure recording when `relembra_memory` is absent.
- Release, build & CI: strips ANSI codes in `build/cli.ts` flag detection (`FORCE_COLOR=1`), binds
  `deploy.sh hmo` to `manifest.candidate.digest`, hardens security-gate record selection and
  timestamp sorting, exempts the informational `pi-durable` CI job, enforces prerelease/stable
  npm dist-tag policy and rejects SemVer-range or malformed tags, includes `site/` in input
  identity, isolates implicit eval runs in temporary directories, and hardens `assemble.sh`,
  `bun-toolchain.sh`, `init.sh`, `install.sh`, `with-postgres.sh`, `pack-check.ts`,
  `gate-manifest.ts`, and `.githooks/pre-push`.

## [1.0.0-beta.11] - 2026-11-17

Documentation and a new latency record. The library, the CLI, the export format and the SQLite
and Postgres schemas are unchanged from 1.0.0-beta.10.

### Fixed

- Docs: `docs/CLI.md` gives `invalid-argument`'s rule as `<field>:<rule>` for every identifier
  (`memory-id:ill-formed` included), not for memory ids only; `docs/ARCHITECTURE.md` lists every
  CLI command, the MCP server's five protocol revisions and the Windows binaries; the site and
  `PRODUCT.md` state the Node floor as `package.json` does; `GLOSSARY.md`, `docs/FORMAT.md` and
  `docs/ARCHITECTURE.md` drop stale v0.1/v0.3 qualifiers (there is no un-retract and no
  pruning); the site's MCP row lists the revisions served through `initialize` (2025-11-25 back
  to 2024-11-05).

### Added

- `docs/eval/bench-2026-11-17-v1.0.0-beta.10.md`: the strict latency benchmark on 1.0.0-beta.10's
  inputs, passed (warm find p95 Bun 5.04 ms, Node 20.59 ms). The site quotes this release's own
  strict run instead (Bun 5.92 ms, Node 11.35 ms; `docs/eval/release-1.0.0-beta.11.md`).

## [1.0.0-beta.10] - 2026-11-16

Raises the Node floor. The export format, the SQLite and Postgres schemas and the CLI are unchanged.

### Changed

- The library now requires Node 24.16 or later in 24, or 26.1 or later (`engines`:
  `>=24.16 <25 || >=26.1`; it was `>=24.14`). Those are the first releases whose `node:sqlite` has
  `DatabaseSync#deserialize`, which reading a store left with a WAL and no `-shm` needs; Node
  24.14–24.15, 25 and 26.0 lack it. Bun 1.4 and the CLI binary are unaffected.

## [1.0.0-beta.9] - 2026-11-15

Closes the items 1.0.0-beta.8 left open. The export format, the SQLite and Postgres schemas and
the CLI's exit codes are unchanged.

### Fixed

- Postgres: hosts sharing one connection pool can open a new schema at the same moment. A pooled
  connection that had already looked the schema up could still see it as absent after waiting
  for the migration lock, and failed with a duplicate-key error (`23505`).
- Import: a second retract of a memory the file holds only in redacted form is skipped, as it is
  for a stored memory; before, it wrote a second retract event.
- Import: a redacted-form note, summarize or promote line over a stored memory that still has its
  text must be followed by its redact line, as it must when the store lacks the memory. A file
  cut between the two is refused `malformed` instead of importing with the text kept.
- Import: a retract, supersede or redact naming an id that only another scope holds is refused
  as an unknown id (`malformed`), not `conflict`, so it no longer tells that the id exists.

### Added

- CLI: `relembra <command> --help`, `-h` and `relembra help [command]` print one command's help
  or the full help; `relembra --version` prints the version. The help ends with the link to this
  version's `docs/CLI.md` on GitHub instead of a repository path.

### Changed

- Windows: a new store is refused when another account holds more than read and execute on the
  deepest existing folder above it (docs/specs/w-nv1/spec.md, rule 3). Write access there is
  enough to turn that empty folder into a junction. After creating the folders, the helper also
  checks again that this folder is not a reparse point.
- Windows: if the security step reports a store created but left no store file, the store is
  refused, instead of a file being created with the folder's own permissions.
- CLI: `-h` anywhere before `--` now prints help, as `--help` already did. So
  `relembra note x --agent -h` prints help; `--agent=-h` still passes the value.

## [1.0.0-beta.8] - 2026-11-14

Fixes from a second full read of the repository, and a pass over its comments: about 100 of
2,560 comment blocks were wrong, stale or restated the code, and were rewritten or removed. The
export format, the SQLite schema and the CLI's exit codes are unchanged.

### Fixed

- Windows: a new store under a path with non-ASCII characters (such as `C:\Users\João`) is
  created. The request to the PowerShell helper is now pure ASCII; before, the console code page
  garbled the path.
- `exportJsonl`: a principal whose `owned` lists a scope twice exports a file `importJsonl`
  accepts. The header used to repeat the scope, and the import refused the file.
- Postgres: the schema identifier is quoted, so reserved words such as `user` or `select` work as
  schema names; a name starting with `pg_` is refused with the name check's `RangeError` instead
  of a Postgres error.
- Postgres: `recordExposure` throws `StoreRetryError` after `maxAttempts`, as a transaction does,
  instead of the driver's serialization error.
- SQLite: a WAL header that names page size 1 is refused as malformed (the WAL header holds 65536
  literally; only the database header encodes 64 KiB as 1).
- `relembra/testing`: the in-memory store's `erasures()` returns rows in seq order, as the store
  port promises.
- MCP: the server instructions and the `find` tool's description say that reads also cover the
  global scope when the host sets one.
- Docs: `docs/FORMAT.md` says where an import checks its file (inside the transaction, before the
  first write); `docs/CLI.md` lists the `denied:promote`, `malformed:copy-replacement` and
  `malformed:summary-promote` import rules; the `sweep`, `sweepPreview` and `pending` docs name
  promoted copies and the trust condition.

### Changed

- A wake renders memories only as far as its byte budget holds, so a large scope costs no more
  than the budget; the output is byte-identical.
- `relembra/testing`: the conformance suite runs the `events` and import-checkpoint cases on
  non-durable adapters too, requires `erasures()` in seq order, requires every scanned surface to
  hold the text before a promote/redact, and requires a transaction handle to accept writes while
  its transaction is open. A third-party adapter can newly fail these cases.
- The latency benchmark's ten queries alternate pt-BR and English (they were all pt-BR); the
  corpus is unchanged.
- A sealed eval set kept in `eval/sealed/`, where `eval/README.md` says to keep it, no longer
  stops the release gate.
- Hosted Windows CI no longer runs six diagnostic PowerShell probes whose results were ignored.

## [1.0.0-beta.7] - 2026-11-11

One MCP hardening and four landing-page fixes. The library API, the store schemas, the export
format and the CLI's exit codes are unchanged.

### Fixed

- MCP server: when the client cancels a queued `initialize`, a JSON-RPC batch that arrives before
  negotiation is judged against the next `initialize` still queued, not the cancelled one. A batch
  is accepted early only when that `initialize` asks for `2025-03-26`.
- Landing page: saving the same fact twice in the demo keeps one memory and says it was already
  saved (the demo now passes an op id, as an integration would).
- Landing page: the erase demo keeps its state (retracted, redacted, delivered) across a language
  switch; Restart still resets it.
- Landing page: at 320 px the header bar fits inside the content margins.
- Landing page: the ruler ticks and hatches draw the same in Firefox and WebKit as in Chromium.

## [1.0.0-beta.6] - 2026-11-11

Fixes from a full read of the repository, a rebuilt landing page and a smaller npm package. The
store schemas and the export format are unchanged. The CLI gains one refusal code,
`summary-supersede`; a script that treated exit 3 from `supersede` on a summary as a store error
now sees exit 1.

### Changed

- `relembra --help` opens with a Commands table, one line per command saying what it does, before
  the usage lines.
- The landing page is rebuilt as a measuring instrument: dark only, the live note line with a byte
  ruler in the first viewport, the scope, wake-budget and erasure demos in one row, one proof table,
  Instrument Sans and Martian Mono self-hosted (`PRODUCT.md`, `DESIGN.md`).
- `.claude/settings.json` (new) makes two contributor rules code for agents: the retired OptMem checkout is never
  read, and merging a pull request asks first. A Stop hook runs `typecheck`, `lint` and `bun test` (Postgres
  skipped) when the tree changed since the last green run.

### Removed

- The npm package no longer ships `dist/cli/` (20 files): no export pointed at it, and the CLI
  ships as a native binary.

### Fixed

- `relembra supersede` on a summary is refused with the new code `summary-supersede` (exit 1); it
  was reported as `internal` (exit 3).
- A memory id holding a lone surrogate is refused as `invalid-argument` (`memory-id:ill-formed`);
  over MCP it was an Internal error (`-32603`).
- `relembra zoom` lists a summary's source as not visible only when the principal may not see it;
  a store failure while reading one is now reported instead of hidden.
- Opening a SQLite store reads the 20-byte header to check for WAL instead of the whole file,
  which Node refused outright for a store of 2 GiB or more.
- pi-durable: `memory_note`'s description states the 280-byte limit.
- `relembra mcp` negotiates initialize-based versions 2025-11-25, 2025-06-18, 2025-03-26 and
  2024-11-05 alongside stateless 2026-07-28 requests, falling back to 2025-11-25 for unknown
  initialize versions. Fields and input-validation errors follow the selected revision;
  JSON-RPC batching is supported only for 2025-03-26. Scope and principal still come only from
  the launch environment.
- `scripts/deploy.sh hmo` no longer leaves a temporary file behind when it refuses while reading
  the CI run.
- `scripts/deploy.sh prd` finds the `release.yml` and `pages.yml` runs from GitHub's clock (the
  `Date` header) instead of the local one, so a local clock ahead of GitHub's no longer misses them
  after publication; a header it cannot read is refused before publishing.

## [1.0.0-beta.5] - 2026-11-04

Release tooling only. The library, the CLI, the store schemas and the export format are unchanged.

### Added

- `scripts/deploy.sh`: the publication section of `docs/RELEASE.md` as a program. `hmo` binds HEAD
  to the release check, the hosted CI run and the security gate record, downloads and checks the
  hosted binaries and lays out the release assets with `SHA256SUMS` and notes, writing nothing
  outside `.scratch/deploy/<version>/`; `prd` tags, publishes, follows the npm stage and Pages
  runs, and checks what was published.
- `scripts/init.sh`: a fresh checkout's setup (tools and versions, `bun install --frozen-lockfile`,
  `bun run build:cli`); `--check` only reports.
- `scripts/check-release.sh` writes `release-check.json` after its last check, naming the pinned
  gate manifest and the benchmark record, so a later step can tell a finished run from an
  interrupted one.
- `docs/agents/notes.md`: working notes on the tooling and releases, linked from `AGENTS.md`.

## [1.0.0-beta.4] - 2026-11-04

Windows stores are created private from birth, and two processes opening a missing store at
once both succeed. The library, the store schemas and the export format are otherwise
unchanged from 1.0.0-beta.3.

### Security

- Windows: read ancestor owners and access lists directly through .NET Framework, without
  temporary ACL files. Create missing store directories with a protected descriptor at birth.
  A new database now requires an absent leaf directory; preexisting uninitialized directories
  are refused without changing their ownership or grants. Also refuse foreign attribute-write
  rights that could turn an empty ancestor into a reparse point. Existing stores are unchanged.
  Current permissions cannot attest to historical ancestor handles; that boundary remains
  explicit in [docs/CLI.md](docs/CLI.md#windows).
- Windows: two processes opening a missing store at once both succeed. The creators of one
  store are serialised by a named mutex (per account and folder, with its own private
  descriptor, verified before use), and the empty database is created under it, so the second
  finds the first's file instead of refusing its folder. The database is created through .NET
  under that lock, so it carries the folder's grants as inherited entries, as SQLite's sidecars
  do; the store folder takes the auto-inherit model.

## [1.0.0-beta.3] - 2026-11-02

Windows store protection checks the store folder's whole path. The library, the store schemas
and the export format are otherwise unchanged from 1.0.0-beta.2.

### Security

- Windows: before a new store's folder is secured by path, relembra reads the access list of
  every folder from its parent up to the drive root (`icacls /save`, by SID). No store is created
  when another account may:
  - rename, delete or re-permission one of those folders, or delete what one holds;
  - make folders in the store folder's parent;
  - get more than read access to a new folder there.

  A link on the path is refused too. This replaces the 1.0.0-beta.2 limit "protected only when no
  other account can change its folder or the folder's parent". A store under a shared or
  world-writable folder is now refused when it is created; existing stores are untouched. Not
  checked: folder owners, and `TEMP`, where the access lists are written. `TEMP` must give other
  accounts no access to what is made in it, as the default under the profile does
  ([docs/CLI.md](docs/CLI.md#windows)).

## [1.0.0-beta.2] - 2026-11-02

The CLI for Linux and Windows. The library, the store schemas and the export format are
unchanged from 1.0.0-beta.1.

### Added

- Native CLI binaries on the GitHub release for Linux x64 and arm64 (glibc) and Windows x64 and
  arm64, beside macOS arm64. `--aot` builds only for the platform it runs on, so each is built on
  its own platform in the hosted CI. Every platform uses one Bun canary, pinned by its immutable
  npm package and sha512 (`build/bun-toolchain.txt`, `scripts/bun-toolchain.sh`): the revision
  that built 1.0.0-beta.1.
- Windows support ([docs/CLI.md](docs/CLI.md#windows)):
  - The scope's user part is `sid-<SID>`, since Windows has no uid: the logon account's security
    identifier as `whoami /user` prints it, one per account like a uid, never `%USERNAME%`.
  - A new store's folder gets an owner-only ACL (the user's SID, SYSTEM, Administrators, and no
    other grant, explicit or inherited), in place of the POSIX mode checks Windows cannot apply.
    The user takes ownership of the folder first (or no store is created); a folder that grants
    another account access explicitly, a sidecar left there without its store, and a folder that
    is a junction or link, are refused. Known limit: these steps work on paths, so the store is
    protected only when no other account can change its folder or the folder's parent; the
    default under the user's profile meets that ([docs/CLI.md](docs/CLI.md#windows)).
  - git is found as `git.exe`, and paths are compared case-blind by their canonical real path.
  - A local origin is keyed by its real path written with forward slashes, a drive path
    (`C:\…`) is local as git reads it, and a `file:///C:/…` URL names `C:/…`, so the project name
    beside the hash is the upstream's folder, never the whole path.
  - The session hook runs in Git Bash, as Claude Code does on Windows.
  - Not yet on Windows: owner trust, which needs `/dev/tty` (those actions are refused as
    `no-tty`), and the release tooling (gate, benchmarks, `install.sh`), which stays on macOS and
    Linux.

### Fixed

- A store whose `-wal` has no `-shm` beside it has its schema version read from the in-memory
  WAL image straight away. On Windows a read-only connection there created the `-shm`, so a store
  from a newer relembra was refused only after a file had changed, and a WAL it could not replay
  failed with SQLite's `SQLITE_PROTOCOL` instead of `StoreUnverifiedError`.
- `.gitattributes` keeps every text file LF in every checkout: Windows' default CRLF made the
  guard refuse the fixtures and changed every digest.

## [1.0.0-beta.1] - 2026-11-01

The first public release, a beta: on npm under the `beta` dist-tag (`npm install relembra@beta`),
with a macOS arm64 CLI binary on the GitHub release. The API, the store schemas and the export
format may still change before 1.0.0; any such change will be listed here with its migration.
Stores and exports written by the private 0.x pre-releases open unchanged (SQLite schema 6,
Postgres schema 3, export format 2).

### Added

- Library core (`relembra`): `note`, `find`, `wake`, `brief`, `zoom`, `retract`, `redact`,
  `supersede`, `promote`, `pending`/`submitSummary` and retention `sweep`, behind a host policy
  that maps the host's authenticated context to a principal with readable, writable, pinnable,
  promotable and owned scopes. Every write is idempotent under an op id, with its outcome
  persisted; an authority fence (key and epoch) orders hosts with more than one writer.
- Guard: refuses blank, over-long, multi-line or ill-formed text, bidirectional, zero-width,
  control, format and invisible characters, and credentials, in memory text and in every
  identifier (scope, memory id, principal id, fence key, carrier). Errors name the rule and never
  echo the text. Renderings write any character the guard refuses as a numeric reference.
- Trust tiers (`owner`, `agent`, `untrusted`) with a per-principal ceiling, a trust floor for
  summaries, and escaped rendering of every memory line.
- Ranked find: BM25 as specified in `docs/specs/ranking-algorithm.md`, over a term index the store
  keeps in the same transaction as each write. `wake`, `brief` and `findRendering` render through
  the egress filter and a byte budget (9,500 bytes by default for the wake).
- Promotion across scopes: a principal with promote rights copies a live memory it may read into
  another scope at the exact revision it read; the copy keeps its origin and never exceeds the
  origin's trust.
- Erasure: a redaction turns the text into a tombstone everywhere, with the summaries and promoted
  copies derived from it, in one transaction, then scrubs the SQLite WAL. `sweepPreview` and
  `redactionPreview` show what will change; an approved plan aborts with `PlanChangedError` if the
  affected set changes before commit. Renderings given a carrier record which carriers received
  which memories, and `deliverErasures(hook)` hands each redaction's carriers to the host until it
  answers `acknowledged` or `unsupported` per carrier; nothing reports an external copy as erased.
- Stores: SQLite (`relembra/sqlite`, on `node:sqlite`: WAL, `synchronous=FULL`, `secure_delete`,
  defensive mode, files created 0600, versioned migrations that refuse a newer schema); Postgres
  (`relembra/postgres`, over a SQL client the host passes, so relembra installs no driver; writers
  on every machine serialized behind a lock row, lost commits resolved from the persisted op
  record, the database clock for time); and `relembra/testing`, an in-memory store with the
  conformance suite every adapter must pass. `examples/shared-postgres` shares one memory between
  two hosts with their own policies.
- pi-durable integration (`relembra/pi-durable`, optional peer `@earendil-works/pi-durable`
  exactly 1.4.0): the `memory_note`, `memory_find` and `memory_brief` tools and a wake section in
  the system prompt, crash-safe through op ids.
- JSONL export and import (format 2, header, preserved tombstones, checked replay) and an OptMem
  import (records as OptMem 1.3.5 writes them, the date moved to provenance). Imports grant no
  trust or pins and are bounded (`docs/FORMAT.md`).
- CLI (`relembra`), a Bun AOT binary: scope from the git repository, principal from the OS user,
  owner trust only after a code typed at the terminal, a `--json` envelope with stable error
  codes, `init` to print the session hook, `RELEMBRA_GLOBAL_SCOPE` for a scope every session also
  reads, and `relembra mcp`, an MCP server over stdio (protocol revision 2026-07-28) with the tools
  `note`, `find`, `brief`, `wake` and `retract`. `install.sh` verifies the checksum before it
  installs (`docs/CLI.md`).
- Evaluation harness (`bun run eval`): a JSON-lines candidate protocol, a seeded synthetic corpus,
  gates for leaks, scope denial, hit@5, wake coverage, label violations and superseded memories
  served, and control candidates that must fail. Results in `docs/eval/`.
- Release checks: `scripts/ci.sh`, the whole gate on one committed candidate, with a manifest
  binding the candidate to the tested binary and package hashes; `scripts/check-release.sh`, the
  gate followed by the strict latency benchmark (raw warm find p95 at most 50 ms on Bun and Node
  over 20,000 memories); a pre-push hook; hosted CI on every push to `main` and pull request.
- A bilingual landing page (`site/`, pt-BR and English, light and dark, with a Motion switch
  that defaults to the system's reduced-motion setting) whose demos run the real library in the
  browser. `?lang=en` or `?lang=pt-BR` in the URL chooses the language.
- Releases reach npm through trusted publishing: publishing a GitHub release stages its retained
  archive on npm, after checking it against the release's `SHA256SUMS`, and the owner approves
  the staged version with their two-factor key. No npm token is stored anywhere.
- The site deploys to GitHub Pages from a manually run workflow with OIDC
  (`actions/deploy-pages`), so no stored token can change it. `scripts/site/assemble.sh` builds
  what ships from a commit's `site/` and the checked video.

### Security

Every ticket and release was reviewed by a second model before merge; the rounds are recorded in the progress
table of `docs/specs/IMPLEMENTATION-PLAN.md`. Known residuals are documented in `docs/FORMAT.md`
(import id existence) and `docs/CLI.md` (same-user trust model). Report vulnerabilities as
[SECURITY.md](SECURITY.md) describes.

[1.0.0-beta.16]: https://github.com/mneves75/relembra/compare/v1.0.0-beta.15...v1.0.0-beta.16
[1.0.0-beta.15]: https://github.com/mneves75/relembra/releases/tag/v1.0.0-beta.15
[1.0.0-beta.14]: https://github.com/mneves75/relembra/releases/tag/v1.0.0-beta.14
[1.0.0-beta.13]: https://github.com/mneves75/relembra/releases/tag/v1.0.0-beta.13
[1.0.0-beta.12]: https://github.com/mneves75/relembra/releases/tag/v1.0.0-beta.12
[1.0.0-beta.11]: https://github.com/mneves75/relembra/releases/tag/v1.0.0-beta.11
[1.0.0-beta.10]: https://github.com/mneves75/relembra/releases/tag/v1.0.0-beta.10
[1.0.0-beta.9]: https://github.com/mneves75/relembra/releases/tag/v1.0.0-beta.9
[1.0.0-beta.8]: https://github.com/mneves75/relembra/releases/tag/v1.0.0-beta.8
[1.0.0-beta.7]: https://github.com/mneves75/relembra/releases/tag/v1.0.0-beta.7
[1.0.0-beta.6]: https://github.com/mneves75/relembra/releases/tag/v1.0.0-beta.6
[1.0.0-beta.5]: https://github.com/mneves75/relembra/releases/tag/v1.0.0-beta.5
[1.0.0-beta.4]: https://github.com/mneves75/relembra/releases/tag/v1.0.0-beta.4
[1.0.0-beta.3]: https://github.com/mneves75/relembra/releases/tag/v1.0.0-beta.3
[1.0.0-beta.2]: https://github.com/mneves75/relembra/releases/tag/v1.0.0-beta.2
[1.0.0-beta.1]: https://github.com/mneves75/relembra/releases/tag/v1.0.0-beta.1
