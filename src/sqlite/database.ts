import { spawnSync } from "node:child_process";
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  unlinkSync,
} from "node:fs";
import { basename, dirname, join, win32 } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { StoreBusyError } from "../errors.js";
import { MIGRATIONS, migrate, SchemaTooNewError, schemaVersion } from "./migrations.js";

export { StoreBusyError };

import { walImage } from "./wal-image.js";
import { storeFolderChain } from "./windows-acl.js";
import { createCheckedWindowsStore } from "./windows-security.js";

/** Thrown when an existing store file, or its -wal or -shm file, grants group or others access. */
export class StoreFileModeError extends Error {
  override readonly name = "StoreFileModeError";
  readonly mode: number;
  constructor(path: string, mode: number) {
    super(`store file ${path} has mode ${mode.toString(8)}; relembra requires 600 or stricter`);
    this.mode = mode;
  }
}

/** Thrown when an existing store file, or its -wal, -shm or -journal file, is owned by another OS user. */
export class StoreFileOwnerError extends Error {
  override readonly name = "StoreFileOwnerError";
  readonly uid: number;
  constructor(path: string, uid: number) {
    super(`store file ${path} is owned by uid ${uid}; relembra requires the current user`);
    this.uid = uid;
  }
}

/**
 * Thrown when the store path, or its -wal or -shm file, is a symbolic link or anything else that is
 * not a regular file: a link could send SQLite's writes to a file the mode checks never saw.
 */
export class StoreFileTypeError extends Error {
  override readonly name = "StoreFileTypeError";
  constructor(path: string) {
    super(`store file ${path} is not a regular file; relembra refuses symbolic links`);
  }
}

/**
 * Thrown when the store's schema version could not be read without a connection that can change
 * the file: its WAL could not be replayed read-only. relembra never opens such a file for writing,
 * since it may come from a newer relembra. Open it with a newer relembra, or recover it manually.
 */
export class StoreUnverifiedError extends Error {
  override readonly name = "StoreUnverifiedError";
  constructor(path: string, options?: { cause: unknown }) {
    super(
      `could not verify the schema version of ${path} without writing to it; open it with a newer relembra or recover it manually`,
      options,
    );
  }
}

/** True for SQLITE_BUSY and its extended codes. */
export function isBusy(error: unknown): boolean {
  const code = (error as { errcode?: unknown } | null)?.errcode;
  return typeof code === "number" && (code & 0xff) === 5;
}

/** The largest busy timeout SQLite keeps: PRAGMA busy_timeout takes a 32-bit signed int. */
const MAX_BUSY_TIMEOUT_MS = 2_147_483_647;

/** Refuses a busy timeout that would make waits unbounded or meaningless. */
export function checkBusyTimeout(busyTimeoutMs: number): number {
  if (
    !Number.isSafeInteger(busyTimeoutMs) ||
    busyTimeoutMs < 0 ||
    busyTimeoutMs > MAX_BUSY_TIMEOUT_MS
  ) {
    throw new RangeError(`busyTimeoutMs must be an integer from 0 to ${MAX_BUSY_TIMEOUT_MS}`);
  }
  return busyTimeoutMs;
}

/** Whether file modes say who may read a file: every platform but Windows. */
export const OWNER_MODES = process.platform !== "win32";

/**
 * Resolves the parent directory through the filesystem while keeping the leaf name unfollowed,
 * so lexical `..` normalization in `pathToFileURL` can never diverge from OS path traversal when
 * an intermediate symlink is present, and a symlinked leaf still fails the leaf type check.
 */
export function resolveStorePath(path: string): string {
  const leaf = basename(path);
  if (leaf === "" || leaf === "." || leaf === "..") throw new StoreFileTypeError(path);
  return join(realpathSync.native(dirname(path)), leaf);
}

/**
 * Creates POSIX directories as 0700 and files as 0600. On Windows a new store needs an absent
 * directory, created with a private descriptor, and the empty store file is made in it under the
 * same lock. Existing files keep their existing checks. Returns the canonical parent + leaf path.
 */
export function createOwnerOnly(
  path: string,
  // Tests stand in for the Windows creation step; the store always uses its own.
  windowsStep: ((path: string) => void) | undefined = OWNER_MODES ? undefined : createWindowsStore,
): string {
  if (windowsStep === undefined) mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  if (isSymbolicLink(path)) throw new StoreFileTypeError(path);
  // Windows ignores the modes: the directory must be private from creation, before any file.
  const stepRan = windowsStep !== undefined && !existsSync(path);
  if (stepRan) windowsStep(path);
  const canonical = resolveStorePath(path);
  if (isSymbolicLink(canonical)) throw new StoreFileTypeError(canonical);
  let made = false;
  try {
    // O_EXCL never follows a link, so a link made since the check fails here with EEXIST.
    closeSync(openSync(canonical, "wx", 0o600));
    made = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  // After the Windows step the file exists, made under the store's lock with the folder's grants;
  // one made here instead carries whatever the folder gives.
  if (made && stepRan) {
    unlinkSync(canonical);
    throw new Error(
      `the Windows store security step left no store file at ${canonical}; no store is created`,
    );
  }
  checkOwnerOnly(canonical);
  return canonical;
}

/**
 * Windows' System32 folder under `systemRoot` (%SystemRoot%). An empty or relative value falls
 * back to `C:\Windows`: a relative executable path would be resolved against the working
 * directory, which may be a repository's.
 */
export function windowsSystem32(systemRoot: string | undefined): string {
  const root =
    systemRoot !== undefined && win32.isAbsolute(systemRoot) && /^[A-Za-z]:/.test(systemRoot)
      ? systemRoot
      : "C:\\Windows";
  return win32.join(root, "System32");
}

function runSystemTool(systemRoot: string | undefined, exe: string, args: string[]): string {
  const result = spawnSync(win32.join(windowsSystem32(systemRoot), exe), args, {
    encoding: "utf8",
    shell: false,
    windowsHide: true,
    timeout: 10_000,
  });
  if (result.status !== 0) {
    throw new Error(`${exe} failed (exit ${result.status}): ${result.stderr || result.stdout}`);
  }
  return result.stdout;
}

let userSid: string | undefined;

/**
 * The logon account's SID, from the process token as whoami prints it. Thrown when none. The
 * account cannot change while the process runs, so whoami runs once: the CLI's scope and a new
 * store's ACL both ask.
 */
export function windowsUserSid(systemRoot: string | undefined): string {
  if (userSid !== undefined) return userSid;
  // `"HOST\user","S-1-5-21-..."`: the SID is the last quoted field.
  const printed = runSystemTool(systemRoot, "whoami.exe", ["/user", "/fo", "csv", "/nh"]);
  const sid = /"(S-1-[0-9-]+)"\s*$/.exec(printed)?.[1];
  if (sid === undefined) throw new Error("whoami did not print the user's SID");
  userSid = sid;
  return sid;
}

/**
 * Creates an absent Windows store folder with its private descriptor supplied to mkdir, then the
 * empty store file in it, under a mutex named for the account and folder: two processes opening
 * a missing store at once both succeed, the second finding the first's file. Whether an existing
 * folder is another creator's or a preexisting uninitialized one is decided under that lock, by
 * the store file's presence: the latter is refused, since changing an ACL cannot revoke old
 * handles. A sidecar without its store (a file another account could read, since Windows opens
 * a file by its path whatever the folder grants) is refused there too, before the first byte.
 */
function createWindowsStore(path: string): void {
  const store = win32.resolve(path);
  const folder = win32.dirname(store);
  if (!/^[A-Za-z]:\\/.test(store) || store.slice(2).includes(":")) {
    throw new Error("a Windows store requires a local drive path without alternate streams");
  }
  if (hasEntry(folder) && lstatSync(folder).isSymbolicLink())
    throw new Error(`${folder} is a link`);
  const systemRoot = process.env["SystemRoot"];
  const sid = windowsUserSid(systemRoot);
  const executable = win32.join(
    windowsSystem32(systemRoot),
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );
  const ancestors = storeFolderChain(folder);
  const missing = [folder];
  const existing: string[] = [];
  for (const ancestor of ancestors) {
    if (hasEntry(ancestor)) existing.push(ancestor);
    else if (existing.length === 0) missing.push(ancestor);
    else throw new Error("the Windows store ancestry changed during verification");
  }
  createCheckedWindowsStore(
    executable,
    store,
    folder,
    missing.reverse(),
    existing.reverse(),
    sid,
    storeFolderAccounts(sid),
  );
}

/**
 * The accounts a store folder grants full control: the user, SYSTEM and Administrators, each once.
 * A process running as LocalSystem is SYSTEM itself, so its folder holds two entries; counting
 * three would let a foreign grant pass as the third.
 */
export function storeFolderAccounts(userSid: string): string[] {
  return [...new Set([userSid, "S-1-5-18", "S-1-5-32-544"])];
}

/**
 * The store file must exist. It and any -wal or -shm file must be regular files (lstat never
 * follows a symbolic link) that grant group and others nothing. A loose file is refused, never
 * chmodded: someone else may already have read it.
 */
function checkOwnerOnly(path: string): void {
  for (const file of [path, `${path}-wal`, `${path}-shm`, `${path}-journal`]) {
    let stats: ReturnType<typeof lstatSync>;
    try {
      stats = lstatSync(file);
    } catch (error) {
      // Only a sidecar may be missing: SQLite creates it later, with the store file's mode.
      if ((error as NodeJS.ErrnoException).code === "ENOENT" && file !== path) continue;
      throw error;
    }
    if (!stats.isFile()) throw new StoreFileTypeError(file);
    // Windows has no mode bits: Node and Bun report 0o666 for every writable file, whatever its
    // access control list grants. A new store's folder is created private (createWindowsStore);
    // an existing one keeps its folder's ACL (docs/CLI.md, Windows).
    if (OWNER_MODES) {
      const uid = process.getuid?.();
      if (uid !== undefined && stats.uid !== uid) throw new StoreFileOwnerError(file, stats.uid);
      const mode = Number(stats.mode) & 0o777;
      if ((mode & 0o077) !== 0) throw new StoreFileModeError(file, mode);
    }
  }
}

function isSymbolicLink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

/** Whether a directory entry exists at `path`: a link counts, even one whose target is missing. */
function hasEntry(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

/**
 * True for SQLITE_CANTOPEN (14) and SQLITE_READONLY (8), with their extended codes: what a
 * read-only connection answers when only a write-capable one could proceed, for example
 * SQLITE_READONLY_RECOVERY for a -shm that needs recovery while another connection holds it.
 */
function needsWriter(error: unknown): boolean {
  const code = (error as { errcode?: unknown } | null)?.errcode;
  return typeof code === "number" && ((code & 0xff) === 14 || (code & 0xff) === 8);
}

/**
 * True for SQLITE_CORRUPT (11) and SQLITE_NOTADB (26), with their extended codes: what a read that
 * takes no locks answers when it meets pages another process is still writing.
 */
function isTorn(error: unknown): boolean {
  const code = (error as { errcode?: unknown } | null)?.errcode;
  return typeof code === "number" && ((code & 0xff) === 11 || (code & 0xff) === 26);
}

/**
 * The schema version, read without any connection that can change a file.
 * - With a -wal or -shm present, commits may sit in the WAL: the connection is read-only with the
 *   -shm opened read-only too (`readonly_shm`), so it neither checkpoints, nor deletes the WAL,
 *   nor writes read marks.
 * - With neither, the main file holds every commit. A read-only connection to a WAL store would
 *   fail there, and Node's SQLite leaves an empty -wal behind when it does, so the file is read as
 *   `immutable`, which takes no locks and creates nothing. Without locks the read can meet pages
 *   that another process is still writing (creating and migrating the file, or switching it to
 *   WAL), and SQLite then reports the file as malformed (SQLITE_CORRUPT or SQLITE_NOTADB). So such
 *   a read is retried, choosing the connection again each time since the writer may have created
 *   the sidecars meanwhile, with a synchronous backoff until `busyTimeoutMs` has passed. A file
 *   still malformed then is refused with SQLite's own error: after that long it is most likely
 *   damaged, not busy. The retries and a later read's busy_timeout are separate waits, since
 *   SQLite applies busy_timeout to each lock wait on its own, so opening can take about twice
 *   `busyTimeoutMs`: with 1,000 ms the worst case measured 2,033 ms. A read that holds locks (the
 *   sidecar case) is not retried this way: that connection takes locks, so a malformed result
 *   there is not a torn read. A torn read can also return an older version than the writer
 *   commits; the checks on the write-capable connection, and migrate() under the write lock,
 *   catch that.
 * - When only a write-capable connection could read it (the -shm is missing or needs recovery),
 *   the committed WAL frames are replayed over the main file's bytes in memory and the version is
 *   read from that image. A write-capable handle never opens a file whose version is unverified:
 *   closing one checkpoints the WAL into the main file and deletes the WAL and -shm.
 */
function readOnlySchemaVersion(path: string, busyTimeoutMs: number): number {
  return withReadOnlyConnection(path, busyTimeoutMs, schemaVersion);
}

/**
 * Inspects an existing store through a strictly read-only SQLite connection (or in-memory WAL
 * replay when only `-wal` exists), after validating file type, ownership, and owner-only mode.
 * Never migrates schemas, creates WAL/SHM sidecars, or triggers a checkpoint.
 */
export function inspectReadOnlyDatabase<T>(
  rawPath: string,
  busyTimeoutMs: number,
  inspect: (db: DatabaseSync) => T,
): T {
  const checkedTimeout = checkBusyTimeout(busyTimeoutMs);
  const path = resolveStorePath(rawPath);
  checkOwnerOnly(path);
  try {
    return withReadOnlyConnection(path, checkedTimeout, inspect);
  } catch (error) {
    if (isBusy(error)) throw new StoreBusyError(checkedTimeout, { cause: error });
    throw error;
  }
}

function withReadOnlyConnection<T>(
  path: string,
  busyTimeoutMs: number,
  use: (db: DatabaseSync) => T,
): T {
  const deadline = Date.now() + busyTimeoutMs;
  for (let delay = 1; ; delay = Math.min(delay * 2, 32)) {
    // A -wal without its -shm: only a writer could rebuild the index, so the snapshot comes from
    // the image straight away. A read-only connection would refuse it on POSIX, but on Windows it
    // creates the -shm or answers SQLITE_PROTOCOL.
    const tryImage = () => {
      try {
        return imageInspect(path, use);
      } catch (error) {
        if (isRetryableImageError(error) && Date.now() < deadline) return undefined;
        throw error;
      }
    };
    if (existsSync(`${path}-wal`) && !existsSync(`${path}-shm`)) {
      const result = tryImage();
      if (result !== undefined) return result;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay);
      continue;
    }
    const sidecars = existsSync(`${path}-wal`) || existsSync(`${path}-shm`);
    const parameters = sidecars ? "mode=ro&readonly_shm=1" : "mode=ro&immutable=1";
    let db: DatabaseSync | undefined;
    try {
      db = new DatabaseSync(`${pathToFileURL(path).href}?${parameters}`, { readOnly: true });
      db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
      return use(db);
    } catch (error) {
      if (needsWriter(error)) {
        const result = tryImage();
        if (result !== undefined) return result;
      } else if (sidecars || !isTorn(error) || Date.now() >= deadline) {
        throw error;
      }
    } finally {
      // Closed even after a failed read: Node keeps the file locked otherwise.
      db?.close();
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay);
  }
}

function isRetryableImageError(error: unknown): boolean {
  return (
    error instanceof StoreUnverifiedError || (error as NodeJS.ErrnoException)?.code === "ENOENT"
  );
}

/**
 * Inspects the store as its committed WAL frames leave it, read from an in-memory image. Reads the
 * main file before the WAL so a concurrent checkpoint cannot overlay stale WAL frames onto newer
 * main pages. Refuses with StoreUnverifiedError when the image cannot be built or deserialized.
 */
function imageInspect<T>(path: string, use: (db: DatabaseSync) => T): T {
  const main = readFileSync(path);
  let wal: Uint8Array;
  try {
    wal = readFileSync(`${path}-wal`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") wal = new Uint8Array();
    else throw error;
  }
  let memory: DatabaseSync | undefined;
  let imageReady = false;
  try {
    const image = walImage(main, wal);
    if (image === undefined) throw new StoreUnverifiedError(path);
    memory = new DatabaseSync(":memory:");
    if (image.length > 0) {
      const copy = new Uint8Array(image);
      // Header bytes 18 and 19 say WAL (2); the in-memory image has no WAL, so it reads as rollback.
      if (copy.length >= 20) copy.fill(1, 18, 20);
      memory.deserialize(copy);
    }
    imageReady = true;
    return use(memory);
  } catch (error) {
    if (error instanceof StoreUnverifiedError) throw error;
    if (!imageReady) throw new StoreUnverifiedError(path, { cause: error });
    throw error;
  } finally {
    memory?.close();
  }
}

/**
 * Switches the file to WAL. SQLite answers SQLITE_BUSY to this pragma without calling the busy
 * handler while another connection is switching the same new file, so it is retried here, with a
 * synchronous backoff (opening is synchronous), until `timeoutMs` has passed.
 */
function switchToWal(db: DatabaseSync, timeoutMs: number): void {
  const deadline = Date.now() + timeoutMs;
  for (let delay = 1; ; delay = Math.min(delay * 2, 32)) {
    try {
      const { journal_mode: mode } = db.prepare("PRAGMA journal_mode = WAL").get() as {
        journal_mode?: unknown;
      };
      if (mode !== "wal")
        throw new Error(`could not switch the store to WAL (got ${String(mode)})`);
      return;
    } catch (error) {
      if (!isBusy(error) || Date.now() >= deadline) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay);
    }
  }
}

/** Whether the store file's header says WAL (bytes 18 and 19 are 2). A new, empty file does not. */
export function walInHeader(path: string): boolean {
  // The header only: the file is the whole store, and every open comes through here.
  const header = new Uint8Array(20);
  const fd = openSync(path, "r");
  try {
    return readSync(fd, header, 0, 20, 0) === 20 && header[18] === 2 && header[19] === 2;
  } finally {
    closeSync(fd);
  }
}

/**
 * Switches a rollback-journal (or new) file to WAL only after checking its schema version, under
 * one exclusive lock that no upgrader can commit through. BEGIN EXCLUSIVE takes the lock; with the
 * journal mode read inside it, a file that is already WAL (another process switched it) is left to
 * the normal path. Otherwise the version is read, and the connection turns to exclusive locking
 * mode before COMMIT, so the lock is kept after it, through the journal-mode switch, until the
 * connection closes. A newer version is refused with the file unchanged: a rollback-journal
 * connection that wrote nothing leaves no journal. Exclusive mode is never set on a WAL file,
 * which other processes may be using, and the connection closes without checkpointing a WAL that
 * another process left.
 */
function switchToWalVerified(path: string, busyTimeoutMs: number): void {
  const db = new DatabaseSync(pathToFileURL(path).href, { defensive: true });
  try {
    db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
    db.exec("BEGIN EXCLUSIVE");
    let version: number;
    let mode: unknown;
    let committed = false;
    try {
      ({ journal_mode: mode } = db.prepare("PRAGMA journal_mode").get() as {
        journal_mode?: unknown;
      });
      version = schemaVersion(db);
      if (mode !== "wal") db.exec("PRAGMA locking_mode = EXCLUSIVE");
      db.exec("COMMIT");
      committed = true;
    } finally {
      if (!committed && db.isTransaction) db.exec("ROLLBACK");
    }
    if (version > MIGRATIONS.length) throw new SchemaTooNewError(version, MIGRATIONS.length);
    if (mode !== "wal") switchToWal(db, busyTimeoutMs);
  } finally {
    // A file another process switched to WAL meanwhile may hold its commits in the WAL, a newer
    // schema among them: this close must not checkpoint them. After this connection's own switch
    // it still holds the exclusive lock, so no holder can open and the close is a plain one.
    closeKeepingWal(db, path);
  }
}

/**
 * Opens the file defensively, refuses a newer schema before changing anything, then switches to
 * WAL with synchronous=FULL and migrates. Busy errors on the way become StoreBusyError.
 */
export function openDatabase(
  rawPath: string,
  busyTimeoutMs: number,
  options?: { readonly keepBusyTimeout?: boolean },
): DatabaseSync {
  const path = resolveStorePath(rawPath);
  // A store written by a newer relembra is refused before a write-capable handle exists: closing
  // one checkpoints a crashed writer's WAL into the main file and deletes the WAL and SHM. An
  // unverifiable version is refused too (StoreUnverifiedError).
  let stored: number;
  try {
    stored = readOnlySchemaVersion(path, busyTimeoutMs);
  } catch (error) {
    if (isBusy(error)) throw new StoreBusyError(busyTimeoutMs, { cause: error });
    throw error;
  }
  if (stored > MIGRATIONS.length) {
    throw new SchemaTooNewError(stored, MIGRATIONS.length);
  }
  try {
    if (!walInHeader(path)) switchToWalVerified(path, busyTimeoutMs);
  } catch (error) {
    if (isBusy(error)) throw new StoreBusyError(busyTimeoutMs, { cause: error });
    throw error;
  }
  // Defensive mode blocks writes that can corrupt the file (writable_schema, schema_version).
  // pathToFileURL prevents raw `file:` or `:memory:` paths from bypassing the checks above.
  const db = new DatabaseSync(pathToFileURL(path).href, { defensive: true });
  let checkingFiles = false;
  try {
    // Opening is synchronous, so SQLite's own busy handler may wait here.
    db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
    // Again, for a writer that committed a newer schema since the probe; migrate() checks once
    // more when it owns the write lock.
    const version = schemaVersion(db);
    if (version > MIGRATIONS.length) throw new SchemaTooNewError(version, MIGRATIONS.length);
    switchToWal(db, busyTimeoutMs);
    // Every commit is synced to disk, not only at checkpoints (Bun's WAL default is NORMAL).
    db.exec("PRAGMA synchronous = FULL");
    // Deleted content is overwritten with zeros, so a redacted memory's text does not stay in
    // the file's free space (the store truncates the WAL after a redaction for the old pages).
    db.exec("PRAGMA secure_delete = ON");
    const { secure_delete: secureDelete } = db.prepare("PRAGMA secure_delete").get() as {
      secure_delete?: unknown;
    };
    if (secureDelete !== 1) throw new Error("this SQLite cannot turn on secure_delete");
    migrate(db);
    if (!options?.keepBusyTimeout) {
      // After opening, waits happen asynchronously (the store's busy retry), so a writer never
      // blocks the event loop while another handle in the same process holds the lock.
      db.exec("PRAGMA busy_timeout = 0");
    }
    // SQLite has created the -wal and -shm files by now: check them, and the store file, again.
    checkingFiles = true;
    checkOwnerOnly(path);
    return db;
  } catch (error) {
    // A failed open leaves the file as it is. Not only for a newer schema seen here: a busy
    // migrate() can follow a newer relembra's commit, made after the last version read, by a
    // process that has gone since, and a plain close would then be the last one and checkpoint
    // that newer WAL (docs/specs/formal/SqliteOpen.tla). The one plain close is for files that
    // fail the owner-only check: it removes the sidecars SQLite just made with the file's loose
    // mode, and no relembra writes a file that fails that check.
    if (checkingFiles) db.close();
    else closeKeepingWal(db, path);
    if (isBusy(error)) throw new StoreBusyError(busyTimeoutMs, { cause: error });
    throw error;
  }
}

/**
 * Opens an existing store strictly read-only for observational reads when the schema is current and
 * no WAL scrub is pending. Never uses `immutable=1` and never creates sidecars: returns `undefined`
 * when the store is WAL-mode without sidecars, needs migration, needs recovery, or has a pending
 * WAL scrub so the caller falls back to `openDatabase`.
 */
export function openReadOnlyLiveDatabase(
  rawPath: string,
  busyTimeoutMs: number,
): { readonly path: string; readonly db: DatabaseSync } | undefined {
  const checkedTimeout = checkBusyTimeout(busyTimeoutMs);
  const path = resolveStorePath(rawPath);
  if (!existsSync(path)) return undefined;
  checkOwnerOnly(path);
  const sidecars = existsSync(`${path}-wal`) || existsSync(`${path}-shm`);
  if (!sidecars && walInHeader(path)) return undefined;
  if (existsSync(`${path}-wal`) && !existsSync(`${path}-shm`)) return undefined;
  const parameters = sidecars ? "mode=ro&readonly_shm=1" : "mode=ro";
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(`${pathToFileURL(path).href}?${parameters}`, {
      readOnly: true,
      defensive: true,
    });
    db.exec(`PRAGMA busy_timeout = ${checkedTimeout}`);
    const version = schemaVersion(db);
    if (version !== MIGRATIONS.length) {
      db.close();
      return undefined;
    }
    const scrub = db.prepare("SELECT redacted, scrubbed FROM wal_scrub WHERE id = 1").get() as
      | { redacted: number; scrubbed: number }
      | undefined;
    if (scrub !== undefined && scrub.redacted > scrub.scrubbed) {
      db.close();
      return undefined;
    }
    return { path, db };
  } catch (error) {
    db?.close();
    if (needsWriter(error)) return undefined;
    if (isBusy(error)) throw new StoreBusyError(checkedTimeout, { cause: error });
    throw error;
  }
}

/**
 * Closes a write-capable connection that is refusing the file without letting that close change
 * it. The last connection to close a WAL store checkpoints the WAL into the main file and deletes
 * the WAL and -shm: for a newer schema that another process committed after the read-only probe,
 * that would rewrite a file this relembra refuses. So a read-only connection (with a read-only
 * -shm, which neither checkpoints nor deletes anything when it closes) holds the WAL open while
 * the writable one closes, and closes after it.
 */
export function closeKeepingWal(db: DatabaseSync, path: string): void {
  let holder: DatabaseSync | undefined;
  try {
    holder = new DatabaseSync(`${pathToFileURL(path).href}?mode=ro&readonly_shm=1`, {
      readOnly: true,
    });
    // A read maps the -shm and takes its shared lock, which marks this connection as open.
    holder.prepare("SELECT count(*) FROM sqlite_master").get();
  } catch {
    // No holder could open (no WAL yet, for one): the close below is then the only one.
    holder?.close();
    holder = undefined;
  }
  try {
    db.close();
  } finally {
    holder?.close();
  }
}
