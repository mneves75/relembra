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
