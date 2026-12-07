# Release evidence: 1.0.0-beta.15

Keyset `rlmc1_` export cursors (`exportJsonlPage`, `relembra export --after --limit`), codepoint-safe `sliceUtf8` byte-budget windowing, pure `MCP_TOOL_MANIFEST` / `listMcpTools`, `McpHost.syncStore`, `SqliteStore.dataVersion()` WAL scrub retry and linearizable `SqliteStore.backup()`, strictly read-only `relembra doctor` (`inspectReadOnlyDatabase`), fail-closed `hostGit` checkout fencing (`readRegular` 64 KiB cap), `test/preload.ts` test isolation, `ws` dev override `8.23.1`, December 2026 security audit (`RLM-2026-12-01`..`03`), and the agent-ready `#fatia` + WebMCP landing page (`CHANGELOG.md`).

This record states what was observed; anything not observed is listed as open. Paths are relative to the checkout that ran the release check.

## Candidate

| Item | Value |
|---|---|
| Gated candidate | `8e7e0ab16ea44373e506d18ac98ffc155ecc9b7a` (PR #62, 4 commits on `e75657b`) |
| Release commit | `c6b227e34d432e2575a72e3d4276cdb768ba391e` (squash of PR #62), tree `2a9548eb6bcc73bc2d21b8566e4804b29229566f` (identical tree) |
| Input digest (`scripts/evidence.ts`) | `4c6bc38b3641fb948fda1911f7df216ab9b30387c7c4f1eb8b32ae5001511748` |
| Runtimes | Bun 1.4.6 (`97931a5cdc73c77268cf875f52ebd20955182aa5`, SQLite 3.54.0), Node v26.13.1 (SQLite 3.54.1) |
| Machine | Apple M5 Pro, 18 cores, macOS 27.3 arm64 |

## Local acceptance

`scripts/check-release.sh` passed on `8e7e0ab` (attempt `.scratch/release/release-20261207-184151-B6kb6S/`):
- **Gate manifest:** sha256 `0c9ddf67c535265adffc8829a716d6525d867b9bf4cb4d545456ceb7ebe10b5c`,
  verdict `pass`, all 13 steps exited 0 (`91s`).
- **Tests:**
  - parallel lane: 1851 pass, 25 skip (Windows-only), 0 fail (110 files, 83663 expects);
  - Postgres lane (`postgres:17.11`): 176 pass, 0 fail (10 files, 50880 expects);
  - Node: 139 pass, 0 fail (3 suites).
- **Eval:** release gates passed on synthetic set (0 leaks across find/brief/wake, 0 misses on both
  SQLite and Memory stores); every faulty control candidate failed its gate.
- **Pack:** 68 files, every export present; the retained archive installed and ran in Node v26.13.1
  and Bun 1.4.6 consumers.
- **Strict benchmark:** passed. Raw nearest-rank warm find p95 was Bun 2.33 ms and Node 5.14 ms,
  against a 50 ms budget, with n = 500 each. One-minute load averages were 6.49 before and 6.19
  after the benchmark, on 18 cores.
- **Artifacts:** `bin/relembra` sha256
  `859d68c8838c8134d5f959f3fc93302c09d00452c59661caac469cb242ffe154` (43,757,234 bytes); retained
  archive `relembra-1.0.0-beta.15.tgz` sha256
  `c58e9637c0db3f3991f2c63784d506df236e1f17d96aa72ec6987d8a2b315f9f` (68 files).

## Review and verification

- **Hosted CI on PR #62 at `8e7e0ab`:** 26 checks green (including CodeQL and both Linux/macOS/Windows Bun/Node matrices), `attest` skipped (it runs only on pushes to `main`).
- **Formal models & property tests:** `everystate` TLA+ models (`McpSession.cfg`, `SqliteOpen-fixed.cfg`, `WalScrub.cfg`) passed after Wave 1 adjustments; seeded property coverage expanded for `utf8-range`, `rlmc1_` cursors, `hostGit`, and read-only WAL replay.

## Native builds

| Item | Observed |
|---|---|
| Release commit | `c6b227e34d432e2575a72e3d4276cdb768ba391e`, tree `2a9548eb6bcc73bc2d21b8566e4804b29229566f` |
| Hosted CI on the release commit | run `47927308772` (push to `main`): completed success, including `attest cli binaries` (`pi-durable (latest, informational)` skipped on push) |
| Artifacts | `scripts/deploy.sh hmo --run 47927308772 --release-check .scratch/release/release-20261207-184151-B6kb6S` verified every hosted binary against its `relembra.sha256` entry and its build-provenance attestation (repository, `ci.yml` signer workflow, source digest `c6b227e`, `refs/heads/main`, GitHub-hosted runner), and bound `bin/relembra` and the retained archive to the gate manifest by sha256. The hosted macOS arm64 build differed from the locally gated binary; per `docs/RELEASE.md`, the release ships the locally gated binary (`859d68c8…`) |
| Attestation controls | by hand: `gh attestation verify` of `relembra-linux-x64` with `--source-digest c6b227e34d432e2575a72e3d4276cdb768ba391e` exited 0; with `--source-digest e75657ba1af3fc9fc0ebe1beb399d4d6eb291510` it exited 1 (`expected SourceRepositoryDigest`); `relembra-darwin-arm64` exited 1 (no attestation, HTTP 404) |

## Security deploy gate (production)

- **Verdict:** WAIVED (`SEC-20`, `SEC-18`, `C9.3-K2`, `RLM-02-R`) on tree `2a9548eb…`, open
  blockers 0.
- Six-phase audit of the 51-file delta from `e75657b` (`docs/security/AUDIT-2026-12.md`):
  `RLM-2026-12-01`..`03` fixed before release (including fail-closed `readRegular` above 64 KiB for
  `.git` and `commondir` pointer files, defensive `before === undefined` backup lock guard, and
  deep-frozen `window.relembraAgent.tools`). Dev override `ws` bumped to `8.23.1` for
  `GHSA-37g9-w4hg-h9qr` (`bun audit --json` returned `{}`); `gitleaks git` scanned 126 commits
  with zero leaks; offline `zizmor` reported zero findings (2 suppressed).
- **Independent acceptance (`claude-opus-5-5`, fresh read-only context, different model from the builder):** `ACCEPT (WAIVED)` on `8e7e0ab16ea44373e506d18ac98ffc155ecc9b7a` across all six frozen criteria (C1–C6), zero open blockers.

## Publication (`scripts/deploy.sh prd`)

| Step | Observed |
|---|---|
| Tag | `v1.0.0-beta.15` (annotated, message `v1.0.0-beta.15; security gate: WAIVED SEC-20 SEC-18 C9.3-K2 RLM-02-R`) -> `c6b227e`. GitHub answered the push with the ruleset-bypass notice for restricted tag creation |
| GitHub release | https://github.com/mneves75/relembra/releases/tag/v1.0.0-beta.15, published 2026-12-07T21:58:48Z, prerelease, immutable, 7 assets verified against `SHA256SUMS` before and after publication |
| npm | `release.yml` run `47928942190` staged `relembra@1.0.0-beta.15` with tag `beta`, stage id `9cba6868-ab92-4c97-a8c0-73670d997b8e`, shasum `807367844f55fdf560887c3d40b3ffcb8560e4b7`, integrity `sha512-KOZMJihk7xnNlx+4uho2BHgArDXBRIGVUy2FBm5ppGi3OdGQZDlq7qd02dIYyohsxMlatIVbgQv9DU0ESi/jkA==`. Waiting for the owner's 2FA approval |
| Pages | run `47929039045`; https://mneves75.github.io/relembra/ answered HTTP 200 naming `1.0.0-beta.15` 6 times; separate live checks: HTTP 301 -> HTTPS 200, project-path `.well-known/security.txt` 200, `assets/site.min.js` 200; live Chrome at 1440 and 390 px wide rendered cleanly (`scrollWidth === innerWidth`), registered 5 WebMCP tools (`window.relembraAgent` deep-frozen), stepped `#fatia` pagination (`rlmc1_…`), and raised zero console or page errors |

| Asset | sha256 |
|---|---|
| `relembra-darwin-arm64` (locally gated binary) | `859d68c8838c8134d5f959f3fc93302c09d00452c59661caac469cb242ffe154` |
| `relembra-linux-x64` | `e730c36c1973ffa9a2664426aacaecd60772413422aa3dc0fbfe53fb2b512b71` |
| `relembra-linux-arm64` | `0cff45510dea9feec4d6529f38637fce62547f4206992c31f3cf26e23363aeeb` |
| `relembra-windows-x64.exe` | `0b2500aa2cbba060afbfddd0528d09024138c337746f3c2ec33a9564eb702760` |
| `relembra-windows-arm64.exe` | `b6420edeb3e871928ed13d6e3a37a1ea301ab3723c4428a7385798baceea72aa` |
| `relembra-1.0.0-beta.15.tgz` (the retained gate archive) | `c58e9637c0db3f3991f2c63784d506df236e1f17d96aa72ec6987d8a2b315f9f` |

## Installation

- **Maintainer's Mac (macOS arm64):** upgraded `~/.local/bin/relembra` with `sh install.sh relembra-darwin-arm64 SHA256SUMS` from published release assets (`859d68c8…`, 43,757,234 bytes, `relembra --version` -> `relembra 1.0.0-beta.15`); verified in a disposable `0700` store (`init`, `note`, `find`, `wake`, `hook --json`, `doctor --json`, `mcp-config`, `export --limit 1` header `"relembra":"1.0.0-beta.15"`, plus blank exit 1, synthetic key exit 1, invalid cursor exit 2, unknown flag exit 2); `bun bench/cli.ts` (20,000 memories, seed 20261031, 50 runs): `help` p95 9.83 ms, `wake` p95 24.24 ms, `hook` p95 20.37 ms, `find` p95 14.57 ms, `libraryFind` p95 0.88 ms.
- **Secondary macOS arm64 host:** upgraded `~/.local/bin/relembra` with `sh install.sh relembra-darwin-arm64 SHA256SUMS` (`859d68c8…`, `relembra --version` -> `relembra 1.0.0-beta.15`).

## Open

- **npm:** `dist-tags.beta` moves to `1.0.0-beta.15` when the owner approves stage `9cba6868-ab92-4c97-a8c0-73670d997b8e`.
- **Waivers:** `SEC-18` to `2027-01-31`; `SEC-20`, `C9.3-K2` and `RLM-02-R` to `2027-02-28`.
