import { randomUUID } from "node:crypto";
import { existsSync, lstatSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { GuardError, StoreBusyError } from "../errors.js";
import { findGuardViolation } from "../guard.js";
import { sha256 } from "../ops.js";
import { createOwnerOnly, isBusy, OWNER_MODES } from "../sqlite/database.js";
import { CliError, usage } from "../workspace/errors.js";
import { type CliEnv, checkout, storePath } from "../workspace/scope.js";
import { flagValue, type Parsed } from "./args.js";
import { readStdinText } from "./stdin.js";

const MAX_BYTES = 8192;
const MIN_TTL_MS = 60_000;
const MAX_TTL_MS = 30 * 24 * 60 * 60_000;
const HINT = "Pending work in this checkout. Inspect with relembra handoff resume.";
export type Action = "save" | "resume" | "take" | "done";
type Request = {
  action: Action;
  revision?: string | undefined;
  agent?: string | undefined;
  text?: string | undefined;
  ttlMs?: number | undefined;
};
export type Workspace = { env: CliEnv; cwd: string; scope: string };
type Snapshot = ReturnType<ReturnType<typeof checkout>["snapshot"]>;
type Checkpoint = {
  revision: string;
  state: "open" | "claimed";
  agent: string;
  text: string;
  savedAt: string;
  expiresAt?: string | undefined;
  snapshot: Snapshot | null;
};

/** Parses a bounded TTL duration (`60s`..`30d`), e.g. `30m`, `2h`, `7d`, `3600s`. */
export function parseTtlDuration(raw: string): number {
  const match = /^([1-9][0-9]{0,7})([smhd])$/.exec(raw.trim());
  if (match === null) {
    throw usage("bad-value", "--ttl takes a duration like 30m, 2h, 7d or 3600s (60s to 30d)");
  }
  const amount = Number(match[1]);
  const unit = match[2] as "s" | "m" | "h" | "d";
  const mult = unit === "s" ? 1_000 : unit === "m" ? 60_000 : unit === "h" ? 3_600_000 : 86_400_000;
  const ms = amount * mult;
  if (!Number.isSafeInteger(ms) || ms < MIN_TTL_MS || ms > MAX_TTL_MS) {
    throw usage("bad-value", "--ttl must be between 60s and 30d");
  }
  return ms;
}

function isExpired(checkpoint: Pick<Checkpoint, "expiresAt">, now = Date.now()): boolean {
  return checkpoint.expiresAt !== undefined && Date.parse(checkpoint.expiresAt) <= now;
}

function validate(text: string, limit: number) {
  const rule = findGuardViolation(text, limit);
  if (rule) throw new GuardError(rule);
}

function validateText(text: string) {
  if (Buffer.byteLength(text) > MAX_BYTES) throw new GuardError("too-long");
  if (!text.trim()) throw new GuardError("blank");
  for (const line of text.split(/\r?\n/)) if (line !== "") validate(line, MAX_BYTES);
}

const fileFor = ({ env, cwd }: Workspace) =>
  join(dirname(storePath(env, cwd)), "handoffs", "active.db");

function location({ env, cwd, scope }: Workspace) {
  const tree = checkout(env, cwd);
  return { key: sha256(JSON.stringify([scope, tree.root, tree.branch])), tree };
}

// This disposable state never enters memory exports, backups, ranking or retention.
// The private directory also gives Windows its own ACL-protected creation boundary.
function open(file: string, readOnly: boolean) {
  const dir = lstatSync(dirname(file), { throwIfNoEntry: false });
  if (
    dir &&
    (!dir.isDirectory() ||
      (OWNER_MODES && (dir.uid !== process.getuid?.() || (dir.mode & 0o077) !== 0)))
  )
    throw new CliError("store-file", "handoff directory must be private");
  const path = createOwnerOnly(file);
  const db = new DatabaseSync(pathToFileURL(path).href, { readOnly, defensive: true });
  try {
    db.exec("PRAGMA busy_timeout=1000");
    if (readOnly) {
      if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='active'").get())
        throw missing();
    } else {
      db.exec(`PRAGMA synchronous=FULL;
        PRAGMA secure_delete=ON;
        CREATE TABLE IF NOT EXISTS active (
          location TEXT PRIMARY KEY, revision TEXT NOT NULL, body TEXT NOT NULL
        ) WITHOUT ROWID`);
    }
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export function handoffHint(workspace: Workspace): string | undefined {
  const file = fileFor(workspace);
  if (!existsSync(file)) return;
  try {
    const db = open(file, true);
    try {
      // The file outlives the last task. Avoid two Git probes when nobody has pending work.
      if (!db.prepare("SELECT 1 FROM active LIMIT 1").get()) return;
      const { key } = location(workspace);
      const row = db.prepare("SELECT revision,body FROM active WHERE location=?").get(key);
      if (!row) return undefined;
      try {
        const parsed = readCheckpoint(db, key);
        return isExpired(parsed) ? undefined : HINT;
      } catch {
        return HINT;
      }
    } finally {
      db.close();
    }
  } catch {
    // Optional discovery must not suppress the session's durable memories.
    return;
  }
}

const conflict = () =>
  new CliError("op-conflict", "checkpoint changed; inspect with relembra handoff resume");
const missing = () => new CliError("not-found", "no pending handoff for this checkout and branch");

function validSnapshot(value: Snapshot | null): boolean {
  return (
    value === null ||
    (Number.isSafeInteger(value.files) &&
      value.files >= 0 &&
      (value.head === null ||
        (typeof value.head === "string" && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value.head))) &&
      typeof value.digest === "string" &&
      /^[0-9a-f]{64}$/.test(value.digest))
  );
}

function readCheckpoint(db: DatabaseSync, key: string): Checkpoint {
  const row = db.prepare("SELECT revision,body FROM active WHERE location=?").get(key);
  if (!row) throw missing();
  try {
    const { revision, text, agent, savedAt, expiresAt, state, snapshot } = JSON.parse(
      row["body"] as string,
    ) as Checkpoint;
    if (
      typeof revision === "string" &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(revision) &&
      revision === row["revision"] &&
      typeof text === "string" &&
      typeof agent === "string" &&
      typeof savedAt === "string" &&
      new Date(savedAt).toISOString() === savedAt &&
      (expiresAt === undefined ||
        (typeof expiresAt === "string" && new Date(expiresAt).toISOString() === expiresAt)) &&
      (state === "claimed" || state === "open") &&
      validSnapshot(snapshot)
    ) {
      validateText(text);
      validate(agent, 128);
      return {
        revision,
        text,
        agent,
        savedAt,
        ...(expiresAt === undefined ? {} : { expiresAt }),
        state,
        snapshot,
      };
    }
  } catch {
    // Parser diagnostics may include private checkpoint text.
  }
  throw new CliError("integrity", "invalid local checkpoint");
}

function snapshotOf(tree: ReturnType<typeof checkout>) {
  try {
    return tree.snapshot();
  } catch (error) {
    if (error instanceof CliError && error.code === "op-conflict") throw error;
    // A slow or very dirty checkout must not make the last checkpoint unreadable.
    return null;
  }
}

export function handoff(workspace: Workspace, request: Request) {
  try {
    return runHandoff(workspace, request);
  } catch (error) {
    if (isBusy(error)) throw new StoreBusyError(1000, { cause: error });
    throw error;
  }
}

function runHandoff(workspace: Workspace, request: Request) {
  const { action, text, revision } = request;
  const agent = request.agent ?? workspace.env.RELEMBRA_AGENT ?? "unknown";
  if (action === "save" || action === "take") validate(agent, 128);
  if (action === "save") validateText(text ?? "");
  if ((action === "take" || action === "done") && !revision)
    throw usage("missing-value", "take and done require --rev");
  const file = fileFor(workspace);
  const { key, tree } = location(workspace);
  if (action !== "save" && !existsSync(file)) throw missing();
  const db = open(file, action === "resume");
  try {
    const now = Date.now();
    if (action === "done") {
      if (!revision) throw conflict();
      let old: Checkpoint | undefined;
      try {
        old = readCheckpoint(db, key);
      } catch (error) {
        if (
          !(error instanceof CliError && (error.code === "integrity" || error.code === "not-found"))
        ) {
          throw error;
        }
      }
      if (old && isExpired(old, now)) {
        db.prepare("DELETE FROM active WHERE location=? AND revision=?").run(key, old.revision);
        throw missing();
      }
      const result = db
        .prepare("DELETE FROM active WHERE location=? AND revision=?")
        .run(key, revision);
      if (!result.changes) throw conflict();
      return { state: "done" };
    }
    let current: ReturnType<typeof snapshotOf>;
    let next: Checkpoint;
    let replaceExpiredRevision: string | undefined;
    if (action === "save") {
      if (revision !== undefined) {
        let old: Checkpoint;
        try {
          old = readCheckpoint(db, key);
        } catch (error) {
          if (error instanceof CliError && error.code === "not-found") throw conflict();
          throw error;
        }
        if (isExpired(old, now) || old.revision !== revision) throw conflict();
      } else {
        try {
          const old = readCheckpoint(db, key);
          if (isExpired(old, now)) replaceExpiredRevision = old.revision;
        } catch (error) {
          if (!(error instanceof CliError && error.code === "not-found")) throw error;
        }
      }
      current = snapshotOf(tree);
      next = {
        revision: randomUUID(),
        agent,
        text: text ?? "",
        state: "open",
        savedAt: new Date(now).toISOString(),
        ...(request.ttlMs === undefined
          ? {}
          : { expiresAt: new Date(now + request.ttlMs).toISOString() }),
        snapshot: current,
      };
    } else {
      const old = readCheckpoint(db, key);
      if (isExpired(old, now)) {
        if (action === "take") {
          db.prepare("DELETE FROM active WHERE location=? AND revision=?").run(key, old.revision);
        }
        throw missing();
      }
      if (action === "take" && old.revision !== revision) throw conflict();
      // Most automatic lookups miss. Only inspect dirty files for an existing checkpoint.
      current = snapshotOf(tree);
      next = action === "take" ? { ...old, revision: randomUUID(), agent, state: "claimed" } : old;
    }
    if (action !== "resume") {
      // Git inspection happens before locking. A competing save, take or done wins at most once.
      const body = JSON.stringify(next);
      const expectedRev = revision ?? replaceExpiredRevision;
      const result =
        expectedRev !== undefined
          ? db
              .prepare("UPDATE active SET revision=?,body=? WHERE location=? AND revision=?")
              .run(next.revision, body, key, expectedRev)
          : db
              .prepare("INSERT INTO active VALUES(?,?,?) ON CONFLICT(location) DO NOTHING")
              .run(key, next.revision, body);
      if (!result.changes) throw conflict();
    }
    return {
      ...next,
      current,
      changed:
        next.snapshot && current
          ? next.snapshot.head !== current.head || next.snapshot.digest !== current.digest
          : null,
    };
  } finally {
    db.close();
  }
}

export async function handoffCommand(workspace: Workspace, parsed: Parsed) {
  const [action, body] = parsed.positionals;
  const revision = flagValue(parsed, "--rev");
  const agent = flagValue(parsed, "--agent");
  const rawTtl = flagValue(parsed, "--ttl");
  if (
    (action !== "save" && action !== "resume" && action !== "take" && action !== "done") ||
    (action !== "save" && body !== undefined) ||
    (action === "resume" && revision !== undefined) ||
    ((action === "resume" || action === "done") && agent !== undefined) ||
    (action !== "save" && rawTtl !== undefined)
  )
    throw usage("bad-value", parsed.command.usage);
  const ttlMs = rawTtl === undefined ? undefined : parseTtlDuration(rawTtl);
  const text = action === "save" ? (body ?? (await readStdinText(MAX_BYTES))) : undefined;
  const data = handoff(workspace, { action, agent, revision, text, ttlMs });
  return { data, text: JSON.stringify(data, null, 2) };
}
