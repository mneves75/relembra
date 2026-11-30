# Release evidence: 1.0.0-beta.14

Session-start and wake latency work, a SQLite failed-open fix found by a TLA+ model, the
2026-11 security audit's fixes (hook erasure accounting, build-provenance attestation for hosted
binaries, `K-35`), seeded bug-history properties, faster hosted CI, and a smaller landing page
(`CHANGELOG.md`). The export format, SQLite and Postgres schemas, and CLI exit codes are unchanged
from 1.0.0-beta.13.

This record states what was observed; anything not observed is listed as open. Paths are relative
to the checkout that ran the release check.

## Candidate

| Item | Value |
|---|---|
| Gated candidate | `54942a42abad048a9d727a689873511f46e8dadb` (PR #47, 23 commits on `840e9d9`) |
| Release commit | `d3a2ccf3c710eaa8321a191de4fdbc52a77f80bd` (squash of PR #47), tree `2fc241a1aaf36cf2f7ab1b62181be80b6fc40a33` (identical tree) |
| Input digest (`scripts/evidence.ts`) | `c573b4175cc4a5c33083e48e82e3e1626c6449c06f9329c2cee7a0d66ebc99e1` |
| Runtimes | Bun 1.4.6 (`618c2546e60bb59832ece3a522da4a3eda7c06bf`, SQLite 3.54.0), Node v26.13.1 (SQLite 3.54.1) |
| Machine | Apple M5 Pro, 18 cores, macOS 27.3 arm64 |

## Local acceptance

`scripts/check-release.sh` passed on `54942a4` (attempt `.scratch/release/release-20261129-214143-LMuzRu/`):
- **Gate manifest:** sha256 `faa7c4790d7bffc0e62ec750847bf6e670fdb064da993f3a4c1f1ad8759ad106`,
  verdict `pass`, all 13 steps exited 0.
- **Tests:**
  - parallel lane: 1795 pass, 22 skip, 0 fail (102 files, 38162 expects);
  - Postgres lane (`postgres:17.11`): 175 pass, 0 fail (10 files);
  - Node: 139 pass, 0 fail.
- **Eval:** release gates passed (40 questions, 0 leaks across find/brief/wake, 0 misses); every
  faulty control candidate failed its gate.
- **Pack:** 62 files, every export present; the retained archive installed and ran in Node v26.13.1
  and Bun 1.4.6 consumers.
- **Strict benchmark:** passed. Raw nearest-rank warm find p95 was Bun 3.09 ms (`3.091708 ms`) and
  Node 18.51 ms (`18.512666 ms`), against a 50 ms budget, with n = 500 each. One-minute load
  averages were 11.53 before and 20.24 after the benchmark, on 18 cores.
- **Artifacts:** `bin/relembra` sha256
  `2812a02632862c28918dd475cb3a2fd2daae856cadfd971266b711db6c3e304b` (42,978,978 bytes); retained
  archive `relembra-1.0.0-beta.14.tgz` sha256
  `4a296ee6396a311e8aa43072e93440b7a1c4864184334ee1258618682d709767` (62 files).

## Review and verification

- **Hosted CI on PR #47 at `54942a4`:** 26 checks green, `attest` skipped (it runs only on pushes
  to `main`).
- **Formal models:** the TLA+ models in `docs/specs/formal/` (MCP session, memory lifecycle,
  erasure on SQLite and Postgres, SQLite open), each with the mutations it must catch; the SQLite
  open model found the failed-open checkpoint fixed in `1069d68`, with its failing test first in
  `96cb512`.
- **Bug-history properties:** 27 seeded properties in `test/properties/`; each of 37 mutations
  that reintroduce a fixed bug fails one (`docs/specs/bug-properties.md`).

## Native builds

| Item | Observed |
|---|---|
| Release commit | `d3a2ccf3c710eaa8321a191de4fdbc52a77f80bd`, tree `2fc241a1aaf36cf2f7ab1b62181be80b6fc40a33` |
| Hosted CI on the release commit | run `46336174960` (push to `main`): completed success, including `attest cli binaries` (`pi-durable (latest, informational)` skipped on push) |
| Artifacts | `scripts/deploy.sh hmo --run 46336174960 --release-check .scratch/release/release-20261129-214143-LMuzRu` verified every hosted binary against its `relembra.sha256` entry and its build-provenance attestation (repository, `ci.yml` signer workflow, source digest `d3a2ccf`, `refs/heads/main`, GitHub-hosted runner), and bound `bin/relembra` and the retained archive to the gate manifest by sha256. The hosted macOS arm64 build differed from the locally gated binary; per `docs/RELEASE.md`, the release ships the locally gated binary (`2812a026…`) |
| Attestation controls | by hand: `gh attestation verify` of `relembra-linux-x64` with `--source-digest d3a2ccf…` exited 0; with `--source-digest 840e9d9…` it exited 1 (`expected SourceRepositoryDigest`); `relembra-darwin-arm64` exited 1 (no attestation, HTTP 404) |

## Security deploy gate (production)

- **Verdict:** WAIVED (`SEC-20`, `SEC-18`, `C9.3-K2`, `RLM-02-R`) on tree `2fc241a1…`, open
  blockers 0.
- Full audit of the 60-file delta from `840e9d9`, with the 2026-11 audit's findings
  (`docs/security/AUDIT-2026-11.md`): RLM-2026-11-01 fixed in `6467a87`; RLM-2026-11-02 fixed for
  the hosted Linux and Windows binaries, its residual (the checksum-only install and the
  unattested, locally built macOS binary) waived as `RLM-02-R` to 2027-02-28 by the owner; `K-35`
  fixed for FIFOs in `747cc2b` and `54942a4`, each FIFO case failing on the unfixed source and
  passing on the fix. Gitleaks scanned the 23 commits and `src`, `site`, `docs` and `scripts`
  (one report per directory) with zero findings; `bun audit --json` returned `{}`; ShellCheck
  returned no findings.
- **Independent acceptance (Codex `gpt-6.2-sol`, fresh read-only context, different model from
  the builder):** `ACCEPT (WAIVED)` on `54942a4` across the six frozen criteria (C1–C6), no new
  findings, on attempt 10. Attempts 1–9 were rejected: three on disclosure and scope (answered by
  owner decisions), one on `K-35` (fixed), and five on the accuracy of the private gate record
  only.

## Publication (`scripts/deploy.sh prd`, approved by the owner for this release)

| Step | Observed |
|---|---|
| Tag | `v1.0.0-beta.14` (annotated, message `v1.0.0-beta.14; security gate: WAIVED SEC-20 SEC-18 C9.3-K2 RLM-02-R`) -> `d3a2ccf`. GitHub answered the push with the ruleset-bypass notice for restricted tag creation |
| GitHub release | https://github.com/mneves75/relembra/releases/tag/v1.0.0-beta.14, published 2026-11-30T01:59:29Z, prerelease, immutable, 7 assets verified against `SHA256SUMS` before and after publication |
| npm | `release.yml` run `46338100423` staged `relembra@1.0.0-beta.14` with tag `beta`, stage id `c22f2c7c-187b-446e-bc15-fe5da5c77047`, shasum `9406ff86228bf1b626e27dc9e0302601d4ca72a0`, integrity `sha512-Pm8+dmHz1g2oxaE53o5Fwg01+fkQT3thb3km4n/4EtjPecBEMd4jYIw2ClC60NcMdwzgH4FiC1b2WgQJwu1fag==`. Waiting for the owner's 2FA approval |
| Pages | run `46338185552`; https://mneves75.github.io/relembra/ answered HTTP 200 naming `1.0.0-beta.14` 6 times; separate live checks: HTTP 301 -> HTTPS 200, project-path `.well-known/security.txt` 200, `assets/site.min.js` 200 (19,566 bytes); in a real browser at 1280 and 390 px wide the page rendered with no page errors and the guard demo ran |

| Asset | sha256 |
|---|---|
| `relembra-darwin-arm64` (locally gated binary) | `2812a02632862c28918dd475cb3a2fd2daae856cadfd971266b711db6c3e304b` |
| `relembra-linux-x64` | `351cdd85415ebe06b96988364387f0fafc3fb38ad8adbbb124e45904e2a80147` |
| `relembra-linux-arm64` | `f4d07f2f5bdbd8d1bc129ea8472338d5a993cddcf124c813afdd5136874cae53` |
| `relembra-windows-x64.exe` | `c01b4cf0da6138944fe3070b84ac4e71e824aac8eb846a9ec7b4805c0dde8d38` |
| `relembra-windows-arm64.exe` | `195a82b796fc63bb18b071dd183a2a390e4301bf30c881048a03f033b9434fe3` |
| `relembra-1.0.0-beta.14.tgz` (the retained gate archive) | `4a296ee6396a311e8aa43072e93440b7a1c4864184334ee1258618682d709767` |

## Installation

- **Maintainer's Mac (macOS arm64):** upgraded with `sh install.sh relembra-darwin-arm64 SHA256SUMS`
  from the published release assets (`2812a026…`, beta.13 binary kept for rollback,
  `relembra --version` -> `relembra 1.0.0-beta.14`); verified in a disposable `0700` store
  (`init`, `note`, `find`, `wake`, `hook --json`, `export` header `"relembra":"1.0.0-beta.14"`,
  `check` `integrity:"ok"`, plus blank exit 1, synthetic credential exit 1, and unknown-flag
  exit 2).
- **One Linux x64 host:** upgraded the same way from `relembra-linux-x64` (`351cdd85…`, beta.13
  binary kept for rollback, `relembra --version` -> `relembra 1.0.0-beta.14`).

## Open

- **npm:** `dist-tags.beta` moves to `1.0.0-beta.14` when the owner approves stage
  `c22f2c7c-187b-446e-bc15-fe5da5c77047`.
- **Installation:** three more Linux hosts wait for the owner (their SSH keys need interactive
  approval).
- **Waivers:** `SEC-18` to `2027-01-31`; `SEC-20`, `C9.3-K2` and `RLM-02-R` to `2027-02-28`.
- **Carried from beta.13:** one follow-up and two `needs-validation` items in the private gate
  record.
