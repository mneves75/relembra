# Local agent handoff

Status: shipped in source

## Recovery contract

A fresh agent in the same Git worktree can inspect the last committed checkpoint even
when the writer received no shutdown callback. The host or agent saves before starting
work and at milestones. Neither quota detection nor a transcript parser is required.
Work since the last save can only be inferred from the checkout and other evidence.

## Identity and lifetime

One active checkpoint belongs to the tuple of session scope, canonical worktree root and
symbolic HEAD. Detached HEAD uses a separate slot. Subdirectories share the same root.
Identical remotes share durable knowledge across clones, while each checkout keeps its
own pending work. Renaming or moving a checkout changes the key.

The host chooses the store and working directory. MCP arguments cannot redirect either.
The CLI and stdio host share one local SQLite database beside the memory store. The
primary key is a hash of the tuple. Only the latest checkpoint is retained for each key.
No transcript, patch, remote URL or path list is collected. The agent supplies the text.

## Transitions

| Action | Precondition | Result |
|---|---|---|
| save | Absent, or matching revision | Open with fresh revision and snapshot |
| resume | Present | Read current revision and compare Git state |
| take | Matching revision, open or claimed | Claimed with fresh revision, original snapshot |
| done | Matching revision | Absent |

SQLite applies the revision check in the mutation itself. Fresh random revisions prevent
an old request matching a newly created task. A claim can itself be handed over after a
second interruption. This coordinates checkpoint updates. It cannot lock a working tree.

## Cost and failure handling

Session start reads only a presence signal. The reminder is constant text within the wake
budget. No pending text enters the hook, memory export, search index or memory summaries.
Explicit inspection hashes bounded Git status output and stats dirty paths. An undecodable
Git root or branch cannot identify a slot. A failed snapshot, including a status warning or a
dirty path outside UTF-8, yields unknown drift. Resume and take require a complete saved
checkpoint, including a matching UUID v4 revision, a timestamp and either a full snapshot
or explicit null. Check the symbolic HEAD again after inspection, even when status fails.
A detected branch change aborts the operation before any checkpoint update.

Run `RELEMBRA_REQUIRE_BINARY=1 bun test test/cli/handoff.test.ts` to exercise the compiled
CLI and MCP in temporary repositories. See the [CLI contract](../../CLI.md#relembra-handoff)
for input limits, sharing rules and recovery steps.
