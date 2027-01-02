# SQLite reads in 1.0.0-beta.24

- Profiled the fixed 20,000-memory corpus on both runtimes. Moved document
  lookups into SQLite and verified scores against the full scan.
- Replayed the lost-count mutation at seed 2644874125. Both the fixed
  boundary case and the generated multi-scope case caught it.
- Passed the local [release check](docs/eval/release-1.0.0-beta.24.md).
  The native Blood checks, hosted builds and publication are separate.

# Runtime compatibility

- Updated the checkout to the current remote main before branching.
- Reproduced the missing storage binding with Blood 0.4.0. The reference is the
  published Store contract, including rollback, redaction and reopening.
- Implemented the native Store binding and documented the integration contract.
- Type checking, lint and CLI documentation checks passed.
- Reproduced a lost COMMIT reply, a reset SQLite data version and stale page
  versions. The adapter now preserves uncertainty and frames input on LF only.
- Applied the five mobile review passes in order. Verified the regenerated page
  and documented the browser measurements and device limits.
- Built the pinned TypeScript CLI and verified all 137 optional native store
  cases against Blood 0.5.0. The two backends ran separately with disposable data.
- An overloaded machine timed out in the parallel tests. Retained that
  attempt, then ran the full gate on a separate arm64 Mac with a disposable
  PostgreSQL 17.11 fixture. All 13 steps passed and both runtimes met the
  50 ms budget on 20,000 synthetic memories.
- Confirmed the exact native executable from inside both package consumers.
  Replayed the previous release as a negative control in Node and Bun.
  See [release evidence](docs/eval/release-1.0.0-beta.23.md) and `tests.json`.
