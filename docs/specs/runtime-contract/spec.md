# Native storage for a JavaScript host

Status: In progress

A Node or Bun host can pass a native Blood store to `createRelembra`, including when
using policy, identity, egress, retention, transfer or the pi-durable adapter. The host
selects an absolute executable and one explicit destination. No selection by prompt,
Git discovery, network service or silently chosen database is allowed. The ordinary
CLI and its storage defaults are unchanged.

The store executes fixed commands in one native process per handle. SQL, clocks,
term indexing, the PostgreSQL advisory locks, SQLite cleanup and transaction boundaries
belong to the native store. Host callbacks and projections stay in the JavaScript library.
A leaked transaction must fail. A process that disappears during commit can leave an
unknown outcome. A host must reconcile the operation ID before retrying.

Acceptance requires the durable store suite on both databases using independent readers,
a packaged Node and Bun consumer, mixed-client writes and reads, failure controls,
and release checks for both projects. Verify mobile behavior of the public documentation
and preserve the separately versioned binary identities.

## Integrating the host

Use `openBloodStore` from `relembra/blood`, then pass the returned store into
`createRelembra` or a compatible integration. Only the trusted host supplies
absolute paths, PostgreSQL configuration, authenticated identity and scope.
The executable runs as the current OS user with the selected database settings.
There is no listening socket, runtime download, search for a default executable,
SQL string parameter or backend switch. The local protocol is private to the pair.

The binding supports the required Store methods and the optional single-record
and audit readers. The core uses its existing fallback for optional top-K, wake
and brief optimizations. A JavaScript ranking callback sees postings from exactly
one snapshot. A transaction callback must not call the outer handle or hold a
database lock while waiting for a person. The child uses the PostgreSQL database
clock for write acceptance. Exposure recording takes the shared side of the same
lock used by other PostgreSQL clients for redaction.

SQLite handles implement `BloodSqliteStore`. Their `BloodStoreError` codes include
`wal-scrub`, `schema-too-new`, `snapshot-unavailable`, `read-only` and `EEXIST`.
SQLite handles also expose `backup`, `dataVersion` and `walScrubPending`. Opening
with `readOnly: true` refuses unavailable snapshots. No writable retry is automatic.
On a pending scrub, release stale readers and close the writer before retrying
the backup. For a caller-managed SQL client use the existing Postgres adapter.
The native process uses libpq with its own connection and timeout policy.

Applications can use the existing Git scope resolver, in-memory test store,
pi-durable integration and pure helpers without changing imports. The JavaScript
package supplies these APIs. Standalone native CLI and MCP commands require
neither a JavaScript runtime nor an npm installation.

See [native compatibility](../../RELEASE.md#native-compatibility) for reproducible checks.
