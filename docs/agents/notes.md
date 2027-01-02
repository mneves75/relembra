# Working notes

What worked and what did not in this repository's tooling and releases, for the next session.
Dated entries, newest first. Keep out secrets, local paths, private names and session identifiers;
the repository is public. Code and procedure live in their own files; this file holds only what
those files cannot say: the mistake, the dead end, the thing that turned out to matter.

## 2027-01-02: SQLite ranking

The upper bound based on a one-token document admitted every candidate
on the pinned 20k workload. Count rows crossing into JavaScript as well as
time spent scoring. Deferring ID reads until the final heap saved some
time on broad searches but cost extra queries for rare terms and ties.
Keep the exact-match shortcut local to one spelling. Another spelling in
the same query can still need that stem's full document frequency.

## 2026-12-30: cross-runtime acceptance

The reference checkout can advance without changing the package version. Rebuild
the reference from its commit. Use separate executable paths, native version
expectations and independent raw database observers for both durable stores.

## 2026-12-19: scratch buffer reallocation during indexed assignment

- JavaScript evaluates the target object (`scratchCounts`) before the computed index expression.
  Never call a function that can grow and replace a typed-array scratch buffer inside its own
  index expression; bind `const idx = getOrAddDocIdx(...)` first, and exercise fresh handles
  across the initial capacity boundary in property tests.

## 2026-12-18: SQLite and build checks

- A version check before waiting for the write lock leaves a migration window. Check after
  acquiring the lock. Compare both the main file and the WAL after closing the stale handle.
- Bun 1.5.0 emits different JavaScript for both site bundles. Update the compiler and the
  generated assets together only when all test runners can reproduce the same bytes.

## 2026-12-15: publication candidates

- Keep Git discovery out of open-stdin timing checks. Two Git subprocesses can together
  exceed the three-second assertion before stdin is read. Supplying the sandbox's scope
  leaves the original deadline and the oversized-input, stalled-input and valid-write
  controls intact. Tests for Git discovery still run with no explicit scope.
- A source tag can exist without a GitHub release or an npm version. Compare the last
  published release and the npm beta channel when collecting upgrade instructions.
  Creating the candidate tag at merge time prevents the publisher from preparing it.
- Simulate a second prerelease channel as well as `latest` when testing npm staging.
  Comparing only the prerelease flag misses a mix-up between `beta` and `next`.

## 2026-12-14: portability checks

- A portable revision above the signed 32-bit boundary needs both a wide Postgres column
  and a wide parameter cast. Test the last 32-bit value, its successor and the last safe integer.
- Git can emit non-UTF-8 bytes on POSIX. Test malformed byte sequences alongside a literal
  replacement character to distinguish decoding failure from a valid filename.

## 2026-12-12: measuring budgeted rendering

- Compare the complete output with an eager reference across UTF-8 boundaries. A small
  byte budget still requires checking metadata after the last visible entry. Measure CPU
  for this step separately from retrieval and egress.

## 2026-12-11: MCP framing

- A Node Buffer is a Uint8Array whose `slice()` aliases the producer's memory. Test reusable
  input by overwriting the buffer between reads. Retain owned partial bytes only, and time
  both complete and fragmented lines because they exercise different paths.

## 2026-12-07: preparing 1.0.0-beta.15

- **Global vs per-project MCP onboarding (`mcp-config`):** Showing `--env-vars` in quickstart
  examples pushes users to paste a fixed `RELEMBRA_SCOPE` into global client configs, collapsing
  every repository into one scope. Default quickstarts should advertise plain `relembra mcp-config`
  and reserve `--env-vars` for per-project configs with an explicit warning in `docs/CLI.md`.
- **`TextDecoder` BOM & UTF-8 start alignment:** `new TextDecoder("utf-8", { fatal: true })` strips
  leading `U+FEFF` by default, which corrupts sub-slice byte accounting on strings starting with a
  BOM; pass `ignoreBOM: true` explicitly and align mid-scalar offsets downward so every scalar stays
  reachable.
- **WAL scrub retries across static `data_version`:** SQLite's `PRAGMA data_version` increments on
  commits, not when a blocking read snapshot releases. Cooperative scrubbers (`dataVersion()`)
  must retain a local pending flag across calls until `wal_scrub` clears.
- **Unconditional `RELEMBRA_HOME` isolation in `bunfig.toml`:** Test preloads run unconditionally
  before any test file resolves `os.homedir()` so developer stores are never opened by unit suites.

## 2026-11-30: publishing 1.0.0-beta.14

- `scripts/deploy.sh` finds the security gate record only under the running checkout's
  `.scratch/security-gate/`, and `release-check.json` names its manifest by absolute path. When
  the release check ran in a worktree, run `hmo` and `prd` there with a copy of the gate record,
  and keep the release, deploy and gate directories after the worktree goes.
- The independent acceptance took ten attempts, five of them only on the accuracy of the private
  gate record. What converged: a verifier pass that lists every statement broader than its
  evidence (no verdict), then a rewrite that cuts rather than explains, with a `file:line` or a
  retained log behind each claim and every cited commit an ancestor of the candidate.

## 2026-11-29: performance hillclimb (1.0.0-beta.14)

Measured with instructions retired (`/usr/bin/time -l`) and in-process CPU time, interleaved,
because wall time at a load average of 100 to 600 varied 3x for the same command.

- The floor is the process: `relembra --help` retires about 95M instructions; `find` on a
  20,000-memory scope about 158M, `wake` about 475M, on a 300-memory scope about 137M. A 100x
  gain per invocation is impossible while the CLI is a process per call; a resident server
  (`relembra mcp`) already avoids it.
- Lazy builtin imports, stubbing `node:crypto` and `node:child_process`, and a light projection for
  the wake's select gained nothing measurable or kept the cost O(N). Rejected.
- `git` dominates a session start's wall time, not relembra: the `/usr/bin/git` shim costs 0.45-1 s
  per call at load, Homebrew git 0.03-0.15 s. Asking for the origin first saves one git call per
  session start (`src/cli/scope.ts`).
- Wake at 20,000 is SQL about 11 ms and JS about 20 ms warm; the one-pass order cut about 10%. An
  O(budget) wake needs a new optional Store port method; it pays only for scopes far above a
  thousand memories, so it is not done.
- Find: the `term_postings` to `term_docs` join is about 75% of the read. Splitting it gained
  about 3% of a CLI find; `PRAGMA mmap_size` read faster but turns an I/O error into SIGBUS, which
  breaks the hook's exit-0 contract. The order-of-magnitude lever is top-k BM25 (WAND or MaxScore
  with per-term maximum scores), a ranking change for a later release.
- Dead code: `knip` finds no unused export in `src`; the unused files it lists are eval
  candidates and examples loaded by path and site assets. Nothing was deleted on its word.
- `everystate` exits 12 for a broken invariant and 13 for a broken action property; long model
  runs go in a script file, since the shell guard times out on long commands.

## 2026-11-29: hosted CI timing

Source: `gh run view <id> --json jobs` step times over eight runs (26 to 29 November) and the
per-test times in the Windows job logs. Wall time is about 7 min. The critical path is
`cli binary (windows-11-arm)` (83-98 s), then `bun (windows-11-arm)` (305-344 s), whose
`test:all` step is 257-266 s.

- **Windows is throughput-bound:** on windows-11-arm the parallel lane holds about 904 s of test
  time on four workers and takes 265 s, so cutting work helps there and reordering files does
  not. Most of that time is PowerShell: each new SQLite store spawns it twice
  (`readWindowsChain`, then `createStoreUnderLock`), about 1.5 s each under load, while the same
  files take milliseconds on Linux. It cannot drop to one spawn per process while
  `openSqliteStore` is synchronous. Running it once per store means moving `chainRefusal` into
  the PowerShell program, which is a security change in its own right.
- **The Windows failures on main (45857160179, 45899125451) were load, not code:** the same
  tests failed both times. The optmem "redacted record ... sqlite store" test (three stores, about
  10 s normally) hit the 20 s default, a CLI `beforeAll` `init` was killed at the same limit
  (`status null`), and round-trip seed 1000 (11 s normally) hit its own 30 s. Those runners were
  1.1-1.4x slower overall, and their store-making tests 2-3x slower. `scripts/test.ts` now
  gives Windows a 60 s default, and round-trip's sqlite seeds get 60 s too.
- **The build toolchain tests ran twice:** `bun-native` runs the same pinned canary on the same
  platforms as `cli`, and ran `build-cache`/`build-flags` again (about 40 s of test time on
  windows-11-arm). They now run once, in `cli`. Expected saving: about 10 s on the critical path
  (40 s of work across four workers).
- **`node-windows` installs nothing now:** `test:node` imports only `node:*` and the sources,
  which was checked by running it with no `node_modules` (139/139 pass). Each of the four jobs
  saves its `bun install` (11-37 s) and `setup-bun`. These jobs are off the critical path.
- **Dead ends:**
  - Defender is already off on the hosted Windows images, windows-11-arm included (runner-images
    `Configure-WindowsDefender.ps1`).
  - A dependency cache does not help: Linux installs the same 112 packages in under 1 s, while
    Windows spends its 11-37 s writing about 260 MB to NTFS, which a cache restore writes too.
  - Dropping `bun install` from `cli` changes the release binary: the JS bundle is
    byte-identical without `node_modules`, but the `--aot` executable is not (deterministic
    either way, pinned canary, darwin-arm64).
  - Concurrency with `cancel-in-progress` for pull requests was already in place.
  - `bun test --timings` would gain little, because the Windows lane is already packed.

## 2026-11-24: 1.0.0-beta.12 (hardening)

- **`FORCE_COLOR=1` in parallel Bun test workers:** `bun test --parallel` can inject ANSI color
  escapes into `bun build --help` output, breaking substring flag checks unless stripped with
  `stripVTControlCharacters` (`build/cli.ts`, `test/build-flags.test.ts`).
- **Bun `fs.realpathSync` vs `fs.realpathSync.native`:** Bun's `fs.realpathSync` can lexically
  collapse `link/..` before OS symlink resolution. Use `realpathSync.native(dirname(path))` when
  canonicalizing store parent directories while preserving leaf symlink checks
  (`src/sqlite/database.ts`).
- **Disposable smoke directories with `relembra check`:** `check` now calls `checkStoreHome` before
  opening the store, so disposable test directories need `mkdir -m 700` on POSIX.

## 2026-11-17: docs refresh and a latency record

- **Strict benchmark alone:** `bun bench/eval-latency.ts --check --out <dir>` runs without the
  gate on a clean checkout (about four minutes) and passed at load 24 to 48. Its JSON holds the
  Bun and Node executables' absolute paths: replace both before committing a record.
- **gitleaks:** `gitleaks dir a b c` scans the working directory, `node_modules` included, and
  reports over a hundred third-party hits. Scan one path per call.
- **Site proof table:** its caption and `.source` line cover every row, so a new latency number
  needs both re-dated, not only the two cells.

## 2026-11-17: 1.0.0-beta.11 (docs)

- **Two gates, one word:** "gate pass" in a session's notes can mean `scripts/ci.sh` (the gate
  manifest) or the `mneves-security` deploy gate. `hmo` needs the second, found by `tree` in a
  `production.json`; check for it before planning a publication, not when `hmo` refuses.
- **A docs-only delta still needs its own gate record:** the tree changed, so the earlier record
  does not bind. A reuse record over the delta, with independent acceptance, took one verifier
  pass when the brief named the exact changed files and how to show the rest is byte-identical.
- **GitHub 5xx:** `hmo` stopped on an HTTP 502 from the run's jobs API. It writes only under
  `.scratch/deploy/`, so a plain retry is safe; `prd` is not retried blindly.

## 2026-11-16: 1.0.0-beta.10 (Node floor)

- **Node version claims:** check the version an API arrived in by probing the official build
  (`typeof new DatabaseSync(":memory:").deserialize`), not a code comment. The comment said 24.22;
  the method is in 24.16.
- **Required checks:** renaming a CI matrix value renames required checks in the
  `main protection` ruleset. Update the ruleset in the same release, with the owner's approval, or
  the PR cannot merge.
- **During a running release check:** do not edit or commit. It checks the candidate's identity
  before and after, and `autoreview` aborts too. Use `git stash`, since dcg blocks `git checkout --`.
- **Acceptance briefs:** inherited criteria go stale. A briefed waiver count (C9.1) and a literal
  "only X changes" (C11.3) each cost a round. Restate counts and scopes for the candidate.

## 2026-11-15: 1.0.0-beta.9 (open items of beta.8)

- **Postgres:** `pg_advisory_xact_lock` does not make a backend read catalog invalidations. A
  pooled connection that had already resolved a schema name keeps seeing it as absent after the
  wait, so its `CREATE SCHEMA IF NOT EXISTS` collides (`23505`). Taking a relation lock does read
  them: `LOCK TABLE pg_catalog.pg_namespace IN ACCESS SHARE MODE`.
- **Postgres privileges:** `CREATE SCHEMA IF NOT EXISTS` checks `CREATE` on the database even when
  the schema exists.
- **Strict benchmark under load:**
  - It is the step that fails when other work loads the machine: warm find p95 went over 50 ms
    at load 66 to 100.
  - It passed at load 28 to 45.
  - There is no bench-only mode, so each retry reruns the whole gate.
  - Wait for quieter load; never stop other projects' processes.
- **Codex acceptance:**
  - Its sandbox's `gh` has no login, so job logs answer 403. Download the full logs with an
    authenticated `gh run view <run> --job <id> --log` and hand them over with their checksums.
  - A waiver for a disclosure criterion must name every tracked place that states the detail,
    comments and their compiled copies included. A paragraph-only waiver cost a round.
  - Tell it not to run repository test files, whose fixtures write under the OS temporary folder.

## 2026-11-14: 1.0.0-beta.8 (comment pass, second audit)

- About 4% of the 2,560 comment blocks were removable; most explain a platform quirk or a spec
  rule. Count by mechanical inventory first, then classify in context; a guessed share misleads.
- A change to `src` that the site bundle includes (the library, the memory store) needs
  `bun run build:site` in the same branch. Resolve a conflict in `site/assets/relembra.js` by
  rebuilding, never by hand.
- `scripts/pack-smoke-consumer.js` pins the Postgres store's statement text. Quoting the schema
  changed it, and only `test/pack-smoke.test.ts` noticed; run it after any SQL text change.
- `test/pack-smoke.test.ts` calls the checkout's `node_modules/.bin/tsc`: in a worktree without
  its own install it fails with `tsc: undefinedundefined`.
- Windows PowerShell reads a redirected stdin in the console code page, not UTF-8. Send it
  ASCII-only JSON (`\uXXXX` escapes); setting `[Console]::InputEncoding` depends on host state.
- Codex's sandbox denies `/dev/tty`, so the 11 pseudo-terminal tests cannot run there; a
  verifier that must run them needs Codex without its sandbox. Agent admission answers exit 75
  when all Codex slots are busy: retry, it is not a verdict.
- A behaviour only hosted Windows can show is proved red-then-green by a throwaway branch with
  only the fix reverted, run through `workflow_dispatch`; delete the branch afterwards.
- The released `relembra-darwin-arm64` is the locally gated binary, built by the host's Bun
  (`process.execPath`), not by the pin in `build/bun-toolchain.txt`, which only the hosted builds
  use. Record the host Bun in the release evidence.
- The security gate binds a tree: even a one-line CHANGELOG fix after the audit needs a new
  record and a new acceptance. Fix public wording before the gate, not after.

## 2026-11-11: 1.0.0-beta.7 (H-19, site fixes)

- The strict benchmark failed on a sound candidate at a 1-minute load near 230 on 18 cores, with
  this release's own verifiers running beside it: warm find p95 92.5 ms, while p50 stayed normal.
  Check `uptime` and run nothing else of yours during `scripts/check-release.sh`; the rerun at load
  20 gave 4.79 ms.
- Independent gate acceptance rejected twice on wording, each time with every behavioural check
  passing: a refusal said to carry a rule when not-found has none, a write inventory that called
  itself complete, a blanket "no home path in any tracked file" that synthetic Windows test
  fixtures contradict, and a fix that appended a sentence instead of removing the wrong claim.
  Scope every "no X anywhere" claim to what was searched, and replace a wrong sentence rather than
  qualifying it.
- Firefox drops `repeating-linear-gradient` stripes when a stop is an OKLCH colour; `in srgb`
  fixes it. Tiles of a single gradient doubled columns in Chromium.

## 2026-11-11: 1.0.0-beta.6 (audit fixes, the rebuilt site)

- `npm deprecate "relembra@<1.0.0-beta.6" …` also matched `0.0.0-stage`: npm's range match for
  deprecation takes prereleases of every version, where a strict semver check says that range
  excludes it. Dry-run and read the whole list, not its last lines. The command needs the
  owner's interactive terminal: from a shell without one it fails with `EOTP`.
- Owner decision, 2026-11-11, for the next gate: W-NV1 is closed as a documented boundary
  (`docs/specs/w-nv1/spec.md`), and the SEC-20 waiver is renewed to 2027-02-28. Releases through
  1.0.0-beta.6 keep the waivers they shipped with; their records are not rewritten.

- Scratch for a verifier or a second checkout goes outside the repository, or under an ignored
  path. A checkout nested in the tree brings its own `biome.json`, and `bun run lint` then fails
  on a nested root; `.gitignore` now lists `/.claude/worktrees/` for that reason.
- `scripts/pack-smoke.ts` installs its consumer under the temporary directory and asserts that the
  optional peer cannot be resolved. With `TMPDIR` inside the checkout, Node finds the peer in the
  checkout's own `node_modules` and the smoke test fails: a layout fault, not a package fault.
- The pseudo-terminal tests (`test/cli/race.test.ts`, `test/cli/trust.test.ts`) need a real
  terminal as well as python3. In a sandbox without one they fail with `no-tty`; that is the
  environment's answer, not the code's.
- Two store-building tests take 11 to 32 s on a good hosted Windows run and two to three times
  that on a bad one. Their limits are scaled on `win32` only; a red `bun (windows-latest)` lane
  with only those two timeouts is the runner.
- A full-page screenshot of the site taken while an entrance animation runs shows blank bands and
  a half-drawn highlight. Measure `document.documentElement.scrollHeight` and capture after the
  page settles before calling anything a defect.
- A hosted build job that fails at the pinned-Bun download (`curl: (35) … Connection was reset`)
  is the registry, not the repository: `gh run rerun <id> --failed` re-runs it and the lanes
  skipped behind it, and `hmo` then accepts the run on its second attempt.
- An acceptance brief that says more than was measured gets rejected on that sentence even when
  the candidate is sound ("all four tests fail on the old code" when two are controls). State what
  each test does on the old code, one by one.
- An audit claim about a script is checked by reading what the script calls, not only the script:
  `deploy.sh` never names `tar`, and still needs it through `scripts/stage-release.ts`.

## 2026-11-10: deploy.sh follow-ups

- A bare `mktemp` on this macOS ignores `TMPDIR`, so a test that points `TMPDIR` at an empty
  directory and checks it stays empty passes whether or not the script leaks. A `mktemp` shim
  first on PATH that writes into the test's directory and logs each file is the reliable check.
- `prd`'s `since` comes from the `Date` header of `gh api -i rate_limit`, which the `gh` shim
  serves from `date-header` in the fixtures; a fake `date` ahead of real time is how the skew is
  tested.

## 2026-11-04: release tooling (scripts/deploy.sh, scripts/init.sh)

- First real use (1.0.0-beta.5, the same day): `hmo` and `prd` ran end to end with no refusal
  and no manual step, about four minutes for `prd`, most of it waiting for `release.yml` and
  `pages.yml`. Real `gh` output matched the shim. The one message the tests did not model is
  GitHub's "Bypassed rule violations for refs/tags/v…: Cannot create ref due to creations being
  restricted" on the tag push: the ruleset restricts tag creation and the owner's role bypasses
  it. The clock was 1 s off GitHub's `Date` header; `prd` now reads that header itself (G-6).
- Hosted CI red while the Mac is green usually means the test, not the script: a test name that
  touched `spawnSync("/bin/bash").stdout` where there is no `/bin/bash` (Windows collects skipped
  files too), a PATH that hid `/usr/bin` to remove one tool (Linux keeps everything there), and
  process-spawning tests over Bun's 5 s default on two-core runners (`setDefaultTimeout`). A
  `node:24-bookworm` container with `npm i -g bun` reproduces the Linux lane in a minute.
- Three releases (beta.2 to beta.4) were published by hand from `docs/RELEASE.md`, and two
  sessions once held the same "go" for the same tag at the same time. The immutable tag is the one
  step that cannot be undone, so `scripts/deploy.sh hmo` refuses a tag that exists on origin before
  anything else, and `prd` checks again right before tagging. Ask who holds a release before
  touching its tag.
- A squash merge keeps the tree and changes the commit, so a release check bound to a commit would
  refuse the release commit. `hmo` binds HEAD to the release check by the relevant inputs
  (`scripts/evidence.ts`, `inputs.files`), not by commit; the gate record is found by tree.
- Security gate records sit under a commit's name in some folders and a tree's in others. Find them
  by content (`production.json`'s `tree`), never by directory name.
- The `release.yml` log prints the npm integrity abbreviated (`sha512-…[...]…`). Bind the staged
  archive by the full `npm notice shasum` (sha1) and compute the SRI locally for the record.
- `gh workflow run` and a release event give no run id back. Find the run by workflow, event,
  `headSha` and `createdAt` after the dispatch, then `gh run watch --exit-status`.
- Hosted CI's `cli binary` job logs do not print the Bun revision; the pin in
  `build/bun-toolchain.txt` is the record.
- Tests of a shell script that drives `gh`: a `gh` shim first on PATH that serves fixtures and logs
  every call, a bare repository as origin, and `realpath` on the temporary directory (macOS's
  temp dir is a symlink, and `git rev-parse --show-toplevel` returns the real path). A fixture
  `package.json` without `"type": "module"` makes Node print a MODULE_TYPELESS warning on stderr.
- The first review of `deploy.sh` found three classes of defect worth remembering in any shell
  tool: a checksum file verified against itself vouches for nothing (bind bytes to a record the
  file cannot rewrite, here `plan.json`); a function that `exit`s inside `$(...)` ends only the
  subshell, so every `x=$(...)` that can fail needs its own `|| refuse`, and a poll loop must not
  live in a subshell; and dates compared as strings accept `"undefined"` and day-first dates as
  the future. Also: a stock Mac's `/usr/bin/env bash` is 3.2, where `${x^^}` is a bad substitution
  and `"${empty[@]}"` is unbound under `set -u`; the tests run the script with `/bin/bash` too.
- The second review (Sol) added four: a checksum file verified as a whole need not name the file
  you are about to ship (read the entry for that name, as `install.sh` does); `Date.parse` turns
  2027-02-29 into March 1, so a date is valid only when it round-trips; when publishing fails and
  the read-back fails too, the state is unknown and no undo may be offered; and `gh workflow run
  --ref main` deploys what the remote's `main` is at that moment, so `prd` must check that
  `origin/main` is still the planned commit before it publishes, and again right before the
  dispatch, since npm staging takes minutes. A third pass added that a plan saved by `hmo` is
  stale evidence: `prd` re-runs the gate record check, because a waiver can expire in between.
  A fourth: a substring match on the site (`grep -F 1.2.3`) is satisfied by a stale page naming
  `1.2.3-beta.1`; count the whole version, with boundaries on both sides.
- `check-release.sh` used to leave no proof that it finished: `identity-final.json` was created by
  redirection before the last checks ran. It now writes `release-check.json` last, naming the
  pinned manifest's sha256, and `deploy.sh` requires it.

## 2026-11-03: Windows store folders (1.0.0-beta.4)

- `Directory.CreateDirectory(path, DirectorySecurity)` on .NET Framework writes the protected DACL
  without the auto-inherit mark (`D:P`, not `D:PAI`); re-apply it with `SetAccessControl` and
  assert the read-back. A file written by the runtime's `openSync` carried its own explicit DACL,
  which first looked like a folder problem.
- Two processes creating the same store at once: refusing every existing leaf folder breaks the
  loser. The creators are serialised by a named mutex and the loser adopts the winner's folder
  after verifying its descriptor (`docs/specs/w-nv1/spec.md`).
- `ConvertFrom-Json` timed out on the arm64 Windows runner; `JavaScriptSerializer` did not.
- Node 24.14 prints an ExperimentalWarning for `node:sqlite` on a child's stderr; a test that
  expects an empty stderr from a killed child must filter it (`test/platform-support.ts`).

## 2026-11-02: path precondition (1.0.0-beta.3)

- A drive root's `icacls /save` output has no name line and its SACL sits on the DACL's line.
- Under Bun, `mkdtemp` on Windows gives explicit user, SYSTEM and Administrators entries, so a
  read-back counts 3 entries, not 1.
- `autoreview` discards its review when a commit lands during the run: commit before or after,
  never during.
