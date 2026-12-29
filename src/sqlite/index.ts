import { randomUUID } from "node:crypto";
import { chmodSync, linkSync, lstatSync, mkdirSync, rmSync, unlinkSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { SQLInputValue } from "node:sqlite";
import { detachEvent } from "../frozen.js";
import {
  type Event,
  type ImportCheckpoint,
  type Memory,
  type MemoryStatus,
  type OpRecord,
  type Provenance,
  redactedEvent,
  type SourceRevision,
  type StoredMemory,
} from "../model.js";
import type {
  Carrier,
  CarrierOutcome,
  CarrierSettlement,
  ErasureWork,
  Store,
  StoreTransaction,
} from "../ports.js";
import {
  hasSufficientWakeCandidates,
  MAX_ID_BYTES,
  MAX_SCOPE_BYTES,
  utf8Bytes,
} from "../render.js";
import {
  checkBusyTimeout,
  closeKeepingWal,
  createOwnerOnly,
  isBusy,
  OWNER_MODES,
  openDatabase,
  openReadOnlyLiveDatabase,
  resolveStorePath,
  StoreBusyError,
  StoreFileTypeError,
} from "./database.js";
import { MIGRATIONS, SchemaTooNewError } from "./migrations.js";
import { createPosBatchFetcher, type LazyStatement, lazyStmt, termIndex } from "./term-index.js";

export {
  StoreBusyError,
  StoreFileModeError,
  StoreFileOwnerError,
  StoreFileTypeError,
  StoreUnverifiedError,
} from "./database.js";
export { SchemaTooNewError };

export interface SqliteStoreOptions {
  /**
   * The database file. On POSIX, missing directories are created 0700 and the file 0600; on
   * Windows a new store needs an absent folder, created private (docs/CLI.md, Windows).
   */
  readonly path: string;
  /** How long a write waits for another writer's lock before it fails. Default 5000. */
  readonly busyTimeoutMs?: number;
}

export interface SqliteStore extends Store {
  /**
   * Waits for queued work, then closes the file. Rejects with WalScrubError, after closing,
   * when a redaction's old page images could not be truncated from the WAL.
   */
  close(): Promise<void>;
  /**
   * Whether a committed redaction's old page images may still be in the WAL, because a reader
   * held an older snapshot. Each later commit, close and open retries the truncation.
   */
  walScrubPending(): Promise<boolean>;
  /**
   * Returns SQLite's `PRAGMA data_version` for this connection, synchronously detecting commits by
   * other connections and cooperatively running a pending WAL scrub when external writes occur.
   */
  dataVersion(): Promise<number>;
  /**
   * Creates a self-contained, owner-only SQLite snapshot at `destPath` via `VACUUM INTO`. Refuses
   * pre-existing destinations (`EEXIST`), active store paths, or unresolved pending WAL scrubs
   * (`WalScrubError`) so redacted bytes never reach the backup.
   */
  backup(destPath: string): Promise<void>;
}

/**
 * A redaction committed, but its old page images could not be truncated from the WAL file within
 * the busy timeout, because a reader held an older snapshot. The text is gone from every read; it
 * may still be on disk until a later commit, close or open completes the truncation.
 */
export class WalScrubError extends Error {
  override readonly name = "WalScrubError";
  constructor(path: string) {
    super(`a redaction's old page images may remain in ${path}-wal until a reader lets go`);
  }
}

const DEFAULT_BUSY_TIMEOUT_MS = 5000;
const MEMORY_COLUMNS =
  "id, scope, seq, pinned, noted_at, revision_number, text, revised_at, provenance, status, superseded_by, sources, origin";

/** Opens (and creates or migrates) a relembra store in one SQLite file, through node:sqlite. */
export function openSqliteStore(options: SqliteStoreOptions): SqliteStore {
  const busyTimeoutMs = checkBusyTimeout(options.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS);
  const path = createOwnerOnly(options.path);

  const db = openDatabase(path, busyTimeoutMs, { keepBusyTimeout: true });

  let prepared: ReturnType<typeof prepareStatements>;
  let initialDataVersion: number;
  try {
    prepared = prepareStatements(db);
    initialDataVersion = Number(
      (prepared.selectDataVersion.get() as { data_version: number | bigint }).data_version,
    );
    db.exec("PRAGMA busy_timeout = 0");
  } catch (error) {
    closeKeepingWal(db, path);
    if (isBusy(error)) throw new StoreBusyError(busyTimeoutMs, { cause: error });
    throw error;
  }
  const {
    insertEvent,
    upsertMemory,
    selectMemory,
    terms,
    selectLiveByIds,
    unindex,
    selectTombstone,
    selectDerived,
    selectExpiring,
    deleteMemory,
    insertTombstone,
    selectMemoryEvents,
    updateEventBody,
    scrubOps,
    insertErasure,
    selectErasures,
    selectExposures,
    countExposed,
    insertExposures,
    selectTombstoned,
    insertPending,
    deletePending,
    selectPending,
    countPending,
    insertSettlement,
    selectSettlements,
    checkpoint,
    markScrub,
    selectScrub,
    clearScrub,
    selectOp,
    insertOp,
    selectFence,
    upsertFence,
    selectRecall,
    selectAuditMemories,
    selectAuditTombstones,
    selectEvents,
    selectEventsPage,
    selectCheckpoint,
    upsertCheckpoint,
    selectLive,
    selectLiveSummaries,
    selectLiveSummariesOne,
    fetchBadMetadataByPositions,
    selectBadLiveMetaOne,
    selectBadSummary,
    selectBadSummaryOne,
    selectWakeTopByScope,
    selectWakeScanByScope,
    fetchMemoriesByPositions,
    selectDataVersion,
    vacuumInto,
  } = prepared;

  // A peer can migrate an already-open store. Check inside the write lock so
  // the version cannot change between the check and the mutation.
  const versionRow = lazyStmt(db, "SELECT max(version) AS version FROM schema_version");
  const checkVersion = () => {
    const { version } = versionRow.get() as { version: number };
    if (version > MIGRATIONS.length) throw new SchemaTooNewError(version, MIGRATIONS.length);
  };
  const beginWrite = () => {
    db.exec("BEGIN IMMEDIATE");
    try {
      checkVersion();
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  };
  const writeStatement = (write: () => void) =>
    withBusyRetry(busyTimeoutMs, () => {
      beginWrite();
      try {
        write();
        db.exec("COMMIT");
      } catch (error) {
        if (db.isTransaction) db.exec("ROLLBACK");
        throw error;
      }
    });

  // One handle runs one thing at a time: a transaction's work can await, and anything else on
  // this connection meanwhile would join its transaction or read its uncommitted writes.
  type HandleState = "open" | "closing" | "closed";
  type ScrubPhase = "reading_mark" | "truncating" | "clearing_mark" | "retruncating" | "checked";
  type ScrubRow = { redacted: number; scrubbed: number };

  let queue: Promise<unknown> = Promise.resolve();
  let handleState: HandleState = "open";
  let closing: Promise<void> | undefined;
  // A committed redaction's old page images may still sit in the WAL. The wal_scrub row counts
  // redactions (`redacted`, raised by each redaction's own transaction) and the count the WAL was
  // last truncated after (`scrubbed`); a scrub is pending while redacted > scrubbed. Every handle
  // reads the row (not a flag of the handle that redacted), so neither another handle nor a
  // restart misses it, and it truncates the WAL after its commits, at close and at open, until it
  // succeeds. A scrubber reads `redacted` before truncating and raises `scrubbed` only to that
  // value, so a redaction committed after its truncation stays pending. Then it truncates once
  // more, so the row's own update leaves no frame behind either.
  const scrubRow = async () =>
    (await withBusyRetry(busyTimeoutMs, () => selectScrub.get())) as ScrubRow;
  const pendingIn = (row: ScrubRow | undefined) => row !== undefined && row.redacted > row.scrubbed;
  const marked = async () => pendingIn(await scrubRow());
  // Unknown counts as pending: a scrub is attempted, never skipped, when the row cannot be read.
  const maybeMarked = () => marked().catch(() => true);
  /** Truncates the WAL and records it; resolves whether a scrub is still pending. Never rejects. */
  const scrubWal = async (): Promise<boolean> => {
    let phase: ScrubPhase = "reading_mark";
    let before: ScrubRow | undefined;
    while (phase !== "checked") {
      switch (phase) {
        case "reading_mark":
          before = await scrubRow().catch(() => undefined);
          phase = "truncating";
          break;
        case "truncating":
          phase =
            (await truncateWal(checkpoint, busyTimeoutMs, checkVersion)) && before !== undefined
              ? "clearing_mark"
              : "checked";
          break;
        case "clearing_mark":
          try {
            await writeStatement(() => clearScrub.run((before as ScrubRow).redacted));
            phase = "retruncating";
          } catch {
            // `scrubbed` stays behind, and the next commit, close or open truncates again: harmless.
            phase = "checked";
          }
          break;
        case "retruncating":
          await truncateWal(checkpoint, busyTimeoutMs, checkVersion);
          phase = "checked";
          break;
      }
    }
    return maybeMarked();
  };
  // Before any read: a store that closed with a scrub pending finishes it first, using async busy retry.
  let scrubNeeded = false;
  const runScrub = async (): Promise<boolean> => {
    scrubNeeded = await scrubWal();
    return scrubNeeded;
  };
  queue = maybeMarked()
    .then((pending) => (pending ? runScrub() : false))
    .catch(() => {
      scrubNeeded = true;
    });
  const readDataVersion = () =>
    Number((selectDataVersion.get() as { data_version: number | bigint }).data_version);
  let lastDataVersion = initialDataVersion;
  const syncExternalChanges = async (): Promise<number> => {
    const current = await withBusyRetry(busyTimeoutMs, readDataVersion);
    if (current !== lastDataVersion) {
      lastDataVersion = current;
      if (await maybeMarked()) scrubNeeded = true;
    }
    if (scrubNeeded) {
      await runScrub();
    }
    return current;
  };
  interface WakeTailCache {
    readonly verifiedMinPos: number;
    readonly verifiedCutoffSeq: number;
    readonly memories: readonly Memory[];
    readonly hasBadMeta: boolean;
  }
  interface ScopeMetaCache {
    summaries?: readonly Memory[];
    hasBadSummary?: boolean;
    briefReads?: number;
    hasAnyBadMeta?: boolean;
    wakeTail?: WakeTailCache;
  }
  let localWriteGen = 0;
  let cacheDataVersion = initialDataVersion;
  let cacheWriteGen = -1;
  const scopeCache = new Map<string, ScopeMetaCache>();
  const syncScopeCacheInTx = () => {
    const currentDv = readDataVersion();
    if (currentDv !== cacheDataVersion || localWriteGen !== cacheWriteGen) {
      scopeCache.clear();
      cacheDataVersion = currentDv;
      cacheWriteGen = localWriteGen;
    }
  };
  const scopeEntry = (scope: string): ScopeMetaCache => {
    let entry = scopeCache.get(scope);
    if (entry === undefined) {
      entry = {};
      scopeCache.set(scope, entry);
    }
    return entry;
  };

  const enqueue = <T>(run: () => Promise<T>): Promise<T> => {
    if (handleState !== "open") return Promise.reject(new Error("the store is closed"));
    const next = queue.then(run);
    queue = next.catch(() => undefined);
    return next;
  };
  // Ranking and row loading must see one WAL snapshot, including on a busy retry.
  const readSnapshot = <T>(read: () => T) =>
    enqueue(() =>
      withBusyRetry(busyTimeoutMs, () => {
        db.exec("BEGIN");
        try {
          const result = read();
          db.exec("COMMIT");
          return result;
        } catch (error) {
          if (db.isTransaction) db.exec("ROLLBACK");
          throw error;
        }
      }),
    );
  const beginClose = (): Promise<void> => {
    if (handleState !== "open") return closing as Promise<void>;
    handleState = "closing";
    closing = (async () => {
      try {
        await queue;
        const pending = (await maybeMarked()) && (await scrubWal());
        try {
          checkVersion();
        } catch (error) {
          closeKeepingWal(db, path);
          if (error instanceof SchemaTooNewError && !pending) return;
          throw error;
        }
        db.close();
        if (pending) throw new WalScrubError(options.path);
      } finally {
        handleState = "closed";
      }
    })();
    return closing;
  };

  return {
    getMemory(id) {
      return enqueue(() =>
        withBusyRetry(busyTimeoutMs, () => {
          const row = selectMemory.get(id) as unknown as MemoryRow | undefined;
          if (row !== undefined) return memoryFromRow(row);
          const tomb = selectTombstone.get(id) as
            | { id: string; scope: string; seq: number }
            | undefined;
          return tomb === undefined
            ? undefined
            : { id: tomb.id, scope: tomb.scope, seq: tomb.seq, status: "redacted" as const };
        }),
      );
    },

    transaction<T>(work: (tx: StoreTransaction) => Promise<T>): Promise<T> {
      return enqueue(async () => {
        localWriteGen += 1;
        await withBusyRetry(busyTimeoutMs, beginWrite);
        let open = true;
        let redacting = false;
        const assertOpen = () => {
          if (!open) throw new Error("store transaction used after it ended");
        };
        const tx: StoreTransaction = {
          async append(event) {
            assertOpen();
            const result = insertEvent.run(
              event.kind,
              event.memoryId,
              event.scope,
              JSON.stringify(event),
            );
            return detachEvent(event, Number(result.lastInsertRowid));
          },
          async putMemory(memory) {
            assertOpen();
            // Whatever the status change, the index ends up holding the memory exactly when live.
            unindex(memory.id);
            const { position } = upsertMemory.get(...memoryRow(memory)) as { position: number };
            if (memory.status === "live") {
              terms.add(position, { ...memory, text: memory.revision.text });
            }
          },
          async memory(id) {
            assertOpen();
            const row = selectMemory.get(id) as MemoryRow | undefined;
            if (row !== undefined) return memoryFromRow(row);
            const tombstone = selectTombstone.get(id) as TombstoneRow | undefined;
            return tombstone === undefined ? undefined : { ...tombstone, status: "redacted" };
          },
          async derived(id) {
            assertOpen();
            return (selectDerived.all(id) as { id: string }[]).map((row) => row.id);
          },
          async expiring(scope, before) {
            assertOpen();
            return (selectExpiring.all(scope, before) as unknown as MemoryRow[]).map(memoryFromRow);
          },
          async redact({ id, scope, seq }) {
            assertOpen();
            // secure_delete (set when the file is opened) zeroes the freed bytes in the pages,
            // the index's term rows included.
            unindex(id);
            deleteMemory.run(id);
            insertTombstone.run(id, scope, seq);
            for (const row of selectMemoryEvents.all(id) as { seq: number; body: string }[]) {
              const event = { ...JSON.parse(row.body), seq: row.seq } as Event;
              const rewritten = redactedEvent(event);
              if (rewritten === event) continue;
              const { seq: _seq, ...body } = rewritten;
              updateEventBody.run(JSON.stringify(body), row.seq);
            }
            scrubOps.run(id);
            markScrub.run();
            redacting = true;
          },
          async putErasure(work) {
            assertOpen();
            const carriers = work.carriers.map(({ id, kind }) => ({ id, kind }));
            insertErasure.run(work.seq, work.memoryId, JSON.stringify(carriers));
            for (const { id, kind } of carriers) insertPending.run(work.seq, id, kind);
          },
          async exposures(memoryId) {
            assertOpen();
            // BEGIN IMMEDIATE holds the write lock: no recorder commits while this is open.
            return (
              selectExposures.all(memoryId) as { carrier_id: string; carrier_kind: string }[]
            ).map((row) => ({ id: row.carrier_id, kind: row.carrier_kind }));
          },
          async settle({ seq, carrierId, status, at }) {
            assertOpen();
            insertSettlement.run(seq, carrierId, status, at);
            deletePending.run(seq, carrierId);
          },
          async op(principalId, opId) {
            assertOpen();
            const row = selectOp.get(principalId, opId) as OpRow | undefined;
            return row === undefined ? undefined : opFromRow(row);
          },
          async putOp(record) {
            assertOpen();
            // The primary key refuses a second record for the same principal and op id.
            insertOp.run(
              record.principalId,
              record.opId,
              record.fingerprint ?? null,
              record.memoryId,
              record.at,
              record.seq,
            );
          },
          async fenceEpoch(key) {
            assertOpen();
            const row = selectFence.get(key) as { epoch: number } | undefined;
            return row?.epoch;
          },
          async putFence({ key, epoch }) {
            assertOpen();
            upsertFence.run(key, epoch);
          },
          async checkpoint(source) {
            assertOpen();
            const row = selectCheckpoint.get(source) as ImportCheckpoint | undefined;
            return row === undefined ? undefined : { ...row };
          },
          async putCheckpoint({ source, bytes, width }) {
            assertOpen();
            upsertCheckpoint.run(source, bytes, width);
          },
        };
        try {
          const result = await work(tx);
          open = false;
          await withBusyRetry(busyTimeoutMs, () => db.exec("COMMIT"));
          if (redacting || (await maybeMarked())) await runScrub();
          return result;
        } catch (error) {
          if (db.isTransaction) db.exec("ROLLBACK");
          throw error;
        } finally {
          open = false;
          localWriteGen += 1;
        }
      });
    },

    recall({ scopes, limit, retracted = [] }) {
      return enqueue(() =>
        withBusyRetry(busyTimeoutMs, () =>
          (
            selectRecall.all(
              JSON.stringify(scopes),
              JSON.stringify(retracted),
              limit,
            ) as unknown as MemoryRow[]
          ).map(memoryFromRow),
        ),
      );
    },

    auditRecords({ scopes, retracted = [] }) {
      return readSnapshot(() => {
        const scopesJson = JSON.stringify(scopes);
        const memories = (
          selectAuditMemories.all(scopesJson, JSON.stringify(retracted)) as unknown as MemoryRow[]
        ).map(memoryFromRow);
        const tombs = (selectAuditTombstones.all(scopesJson) as unknown as TombstoneRow[]).map(
          (tomb): StoredMemory => ({
            id: tomb.id,
            scope: tomb.scope,
            seq: tomb.seq,
            status: "redacted",
          }),
        );
        return [...memories, ...tombs];
      });
    },

    erasures() {
      return enqueue(() =>
        withBusyRetry(busyTimeoutMs, () =>
          (selectErasures.all() as { seq: number; memory_id: string; carriers: string }[]).map(
            (row): ErasureWork => ({
              seq: row.seq,
              memoryId: row.memory_id,
              carriers: JSON.parse(row.carriers) as Carrier[],
            }),
          ),
        ),
      );
    },

    settlements() {
      return enqueue(() =>
        withBusyRetry(busyTimeoutMs, () =>
          (
            selectSettlements.all() as {
              seq: number;
              carrier_id: string;
              status: string;
              settled_at: number;
            }[]
          ).map(
            (row): CarrierSettlement => ({
              seq: row.seq,
              carrierId: row.carrier_id,
              status: row.status as CarrierOutcome,
              at: row.settled_at,
            }),
          ),
        ),
      );
    },

    pendingErasures({ after = 0, limit }) {
      return enqueue(() =>
        withBusyRetry(busyTimeoutMs, () =>
          groupPending(selectPending.all(after, limit) as unknown as PendingRow[]),
        ),
      );
    },

    pendingErasureCount() {
      return enqueue(() =>
        withBusyRetry(busyTimeoutMs, () => {
          const { work, carriers } = countPending.get() as { work: number; carriers: number };
          return { work, carriers };
        }),
      );
    },

    recordExposure({ carrier, memoryIds, at }) {
      const ids = JSON.stringify(memoryIds);
      // Through the handle's queue, so the insert never joins a transaction open on this handle.
      return enqueue(async () => {
        const { n } = (await withBusyRetry(busyTimeoutMs, () =>
          countExposed.get(carrier.id, ids),
        )) as { n: number };
        // The insert and redaction share the same writer lock.
        if (n < memoryIds.length) {
          await writeStatement(() => insertExposures.run(carrier.id, carrier.kind, at, ids));
        }
        const rows = (await withBusyRetry(busyTimeoutMs, () => selectTombstoned.all(ids))) as {
          id: string;
        }[];
        const redacted = new Set(rows.map((row) => row.id));
        return memoryIds.filter((id) => redacted.has(id));
      });
    },

    events({ scopes, afterSeq, limit }) {
      return enqueue(() =>
        withBusyRetry(busyTimeoutMs, () => {
          const rows =
            afterSeq === undefined && limit === undefined
              ? (selectEvents.all(JSON.stringify(scopes)) as { seq: number; body: string }[])
              : (selectEventsPage.all(JSON.stringify(scopes), afterSeq ?? 0, limit ?? -1) as {
                  seq: number;
                  body: string;
                }[]);
          return rows.map((row) => ({ ...JSON.parse(row.body), seq: row.seq }) as Event);
        }),
      );
    },

    liveMemories({ scopes }) {
      return enqueue(() =>
        withBusyRetry(busyTimeoutMs, () =>
          (selectLive.all(JSON.stringify(scopes)) as unknown as MemoryRow[]).map(memoryFromRow),
        ),
      );
    },

    briefCandidates({ scopes, terms: queryTerms, keepStopWords, maxEntries }) {
      const unique = scopes.length <= 1 ? scopes : [...new Set(scopes)];
      if (unique.length === 0 || queryTerms.length === 0) {
        return Promise.resolve({ ranked: [], summaries: [] });
      }
      const single = unique.length === 1 ? unique[0] : undefined;
      return readSnapshot(() => {
        syncScopeCacheInTx();
        const { hits, matchedPositions } = terms.findTopWithMatched(
          unique,
          queryTerms,
          keepStopWords,
          maxEntries,
        );
        if (hits.length === 0) {
          return { ranked: [], summaries: [] };
        }
        let allCleanMeta = true;
        for (const s of unique) {
          const entry = scopeEntry(s);
          const reads = (entry.briefReads ?? 0) + 1;
          entry.briefReads = reads;
          if (entry.hasAnyBadMeta === undefined && reads >= 2) {
            entry.hasAnyBadMeta = selectBadLiveMetaOne.get(s) !== undefined;
          }
          if (entry.hasAnyBadMeta !== false) allCleanMeta = false;
        }
        if (!allCleanMeta && fetchBadMetadataByPositions(matchedPositions).length > 0) {
          return undefined;
        }
        const rows = fetchMemoriesByPositions(hits.map((hit) => hit.position));
        const byPos = new Map<number, WakeRow>();
        for (const row of rows) byPos.set(row.position, row);
        const ranked: Memory[] = [];
        for (const hit of hits) {
          const row = byPos.get(hit.position);
          if (row !== undefined) ranked.push(memoryFromRow(row));
        }
        if (hits.length < maxEntries) {
          if (single !== undefined) {
            const entry = scopeEntry(single);
            if (entry.summaries === undefined) {
              const summaryRows = selectLiveSummariesOne.all(single) as unknown as MemoryRow[];
              entry.summaries = summaryRows.map(memoryFromRow);
            }
            return { ranked, summaries: [...entry.summaries] };
          }
          const uncached = unique.some((s) => scopeCache.get(s)?.summaries === undefined);
          if (!uncached) {
            const summaries: Memory[] = [];
            for (const s of unique) summaries.push(...(scopeCache.get(s)?.summaries ?? []));
            return { ranked, summaries };
          }
          const summaryRows = selectLiveSummaries.all(
            JSON.stringify(unique),
          ) as unknown as MemoryRow[];
          const byScope = new Map<string, Memory[]>();
          for (const s of unique) byScope.set(s, []);
          const summaries: Memory[] = [];
          for (const row of summaryRows) {
            const mem = memoryFromRow(row);
            summaries.push(mem);
            byScope.get(mem.scope)?.push(mem);
          }
          for (const [s, mems] of byScope) scopeEntry(s).summaries = mems;
          return { ranked, summaries };
        }
        if (single !== undefined) {
          const entry = scopeEntry(single);
          if (entry.hasBadSummary === undefined) {
            entry.hasBadSummary = selectBadSummaryOne.get(single) !== undefined;
          }
          const bad = entry.hasBadSummary;
          return bad ? undefined : { ranked, summaries: [] };
        }
        let anyCachedTrue = false;
        let allCached = true;
        for (const s of unique) {
          const cached = scopeCache.get(s)?.hasBadSummary;
          if (cached === true) {
            anyCachedTrue = true;
            break;
          }
          if (cached === undefined) allCached = false;
        }
        if (anyCachedTrue) {
          return undefined;
        }
        if (allCached) {
          return { ranked, summaries: [] };
        }
        const badSummary = selectBadSummary.get(JSON.stringify(unique));
        if (badSummary !== undefined) return undefined;
        for (const s of unique) scopeEntry(s).hasBadSummary = false;
        return { ranked, summaries: [] };
      });
    },

    wakeCandidates({ scopes, maxEntries }) {
      const unique = scopes.length <= 1 ? scopes : [...new Set(scopes)];
      if (unique.length === 0) return Promise.resolve([]);
      const fetchLimit = maxEntries + 32;
      return readSnapshot(() => {
        syncScopeCacheInTx();
        const byId = new Map<string, Memory>();
        const frontier: WakeRow[] = [];
        const cursorPos = new Map<string, number>();
        for (const scope of unique) {
          const rows = selectWakeTopByScope.all(scope, fetchLimit) as unknown as WakeRow[];
          for (const row of rows) frontier.push(row);
          const last = rows.at(-1);
          if (rows.length === fetchLimit && last !== undefined) {
            cursorPos.set(scope, last.position);
          }
        }
        if (cursorPos.size === 0) {
          for (const row of frontier) byId.set(row.id, memoryFromRow(row));
          return [...byId.values()];
        }
        frontier.sort((a, b) =>
          a.seq !== b.seq ? b.seq - a.seq : a.id === b.id ? 0 : a.id < b.id ? -1 : 1,
        );
        const cutoffRow = frontier[Math.min(frontier.length, fetchLimit) - 1];
        if (cutoffRow === undefined) {
          return undefined;
        }
        const cutoffSeq = cutoffRow.seq;
        for (const row of frontier) {
          if (hasBadMetadataRow(row)) {
            return undefined;
          }
          byId.set(row.id, memoryFromRow(row));
        }
        for (const [scope, minPos] of cursorPos) {
          const entry = scopeEntry(scope);
          const cachedTail = entry.wakeTail;
          if (
            cachedTail !== undefined &&
            cachedTail.verifiedMinPos === minPos &&
            cachedTail.verifiedCutoffSeq === cutoffSeq
          ) {
            if (cachedTail.hasBadMeta) {
              return undefined;
            }
            for (const memory of cachedTail.memories) {
              if (!byId.has(memory.id)) byId.set(memory.id, memory);
            }
            continue;
          }
          const rows = selectWakeScanByScope.all(scope, minPos, cutoffSeq) as unknown as WakeRow[];
          const cachedMemories: Memory[] = [];
          for (const row of rows) {
            if (hasBadMetadataRow(row)) {
              entry.wakeTail = {
                verifiedMinPos: minPos,
                verifiedCutoffSeq: cutoffSeq,
                memories: [],
                hasBadMeta: true,
              };
              return undefined;
            }
            const memory = memoryFromRow(row);
            cachedMemories.push(memory);
            if (!byId.has(memory.id)) byId.set(memory.id, memory);
          }
          entry.wakeTail = {
            verifiedMinPos: minPos,
            verifiedCutoffSeq: cutoffSeq,
            memories: cachedMemories,
            hasBadMeta: false,
          };
        }
        const missingSources = new Set<string>();
        for (const memory of byId.values()) {
          if (memory.sources === undefined) continue;
          for (const src of memory.sources) {
            if (!byId.has(src.memoryId)) missingSources.add(src.memoryId);
          }
        }
        if (missingSources.size > 0) {
          const sourceRows = selectLiveByIds.all(
            JSON.stringify([...missingSources]),
            JSON.stringify(unique),
          ) as unknown as MemoryRow[];
          for (const row of sourceRows) {
            if (hasBadMetadataRow(row)) {
              return undefined;
            }
            if (!byId.has(row.id)) byId.set(row.id, memoryFromRow(row));
          }
        }
        const candidates = [...byId.values()];
        if (!hasSufficientWakeCandidates(candidates, maxEntries, cutoffSeq)) {
          return undefined;
        }
        return candidates;
      });
    },

    findByTerms({ scopes, terms: queryTerms, choose }) {
      const unique = [...new Set(scopes)];
      return readSnapshot(() => {
        const chosen = choose(terms.read(unique, queryTerms));
        const rows = selectLiveByIds.all(
          JSON.stringify(chosen),
          JSON.stringify(unique),
        ) as unknown as MemoryRow[];
        const byId = new Map(rows.map((row) => [row.id, row]));
        return chosen.flatMap((id) => {
          const row = byId.get(id);
          return row === undefined ? [] : [memoryFromRow(row)];
        });
      });
    },

    findTopByTerms({ scopes, terms: queryTerms, keepStopWords, limit }) {
      const unique = scopes.length <= 1 ? scopes : [...new Set(scopes)];
      return readSnapshot(() => {
        const hits = terms.findTop(unique, queryTerms, keepStopWords, limit);
        if (hits.length === 0) {
          return [];
        }
        const rows = fetchMemoriesByPositions(hits.map((hit) => hit.position));
        const byPos = new Map(rows.map((row) => [row.position, row]));
        return hits.flatMap((hit) => {
          const row = byPos.get(hit.position);
          return row === undefined ? [] : [{ memory: memoryFromRow(row), score: hit.score }];
        });
      });
    },

    close() {
      return beginClose();
    },

    walScrubPending() {
      return enqueue(marked);
    },

    dataVersion() {
      return enqueue(syncExternalChanges);
    },

    backup(destPath: string) {
      if (
        typeof destPath !== "string" ||
        destPath === "" ||
        !destPath.isWellFormed() ||
        destPath.includes("\0")
      ) {
        return Promise.reject(
          new TypeError("backup destination must be a non-empty well-formed path"),
        );
      }
      const leaf = basename(destPath);
      if (leaf === "" || leaf === "." || leaf === "..") {
        return Promise.reject(new StoreFileTypeError(destPath));
      }
      if (lstatSync(destPath, { throwIfNoEntry: false }) !== undefined) {
        return Promise.reject(eexistError());
      }
      return enqueue(async () => {
        await withBusyRetry(busyTimeoutMs, checkVersion);
        await syncExternalChanges();
        if ((await maybeMarked()) && (await runScrub())) {
          throw new WalScrubError(options.path);
        }
        const before = await scrubRow();
        if (pendingIn(before)) throw new WalScrubError(options.path);
        if (lstatSync(destPath, { throwIfNoEntry: false }) !== undefined) {
          throw eexistError();
        }
        if (OWNER_MODES) mkdirSync(dirname(destPath), { recursive: true, mode: 0o700 });
        else mkdirSync(dirname(destPath), { recursive: true });
        const canonicalDest = resolveStorePath(destPath);
        if (
          canonicalDest === path ||
          canonicalDest === `${path}-wal` ||
          canonicalDest === `${path}-shm` ||
          canonicalDest === `${path}-journal`
        ) {
          throw new StoreFileTypeError(canonicalDest);
        }
        if (lstatSync(canonicalDest, { throwIfNoEntry: false }) !== undefined) {
          throw eexistError();
        }
        const stageDir = join(dirname(canonicalDest), `.relembra-backup-${randomUUID()}`);
        try {
          if (OWNER_MODES) {
            mkdirSync(stageDir, { mode: 0o700 });
            chmodSync(stageDir, 0o700);
          } else {
            const seed = createOwnerOnly(join(stageDir, "seed.db"));
            unlinkSync(seed);
          }
          const stageFile = join(stageDir, "backup.db");
          await withBusyRetry(busyTimeoutMs, () => vacuumInto.run(stageFile));
          if (OWNER_MODES) chmodSync(stageFile, 0o600);
          // Hold a writer lock across the post-snapshot check and publication so no concurrent
          // redaction can commit against the older revision copied into stageFile.
          await withBusyRetry(busyTimeoutMs, beginWrite);
          try {
            const after = selectScrub.get() as ScrubRow | undefined;
            if (
              before === undefined ||
              after === undefined ||
              after.redacted !== before.redacted ||
              pendingIn(after)
            ) {
              db.exec("ROLLBACK");
              throw new WalScrubError(options.path);
            }
            linkSync(stageFile, canonicalDest);
            db.exec("COMMIT");
          } catch (error) {
            if (db.isTransaction) db.exec("ROLLBACK");
            throw error;
          }
        } finally {
          rmSync(stageDir, { recursive: true, force: true });
        }
      });
    },
  };
}

/**
 * Opens an existing store strictly read-only for observational CLI reads when the schema is current
 * and no WAL scrub is pending. Returns `undefined` when the caller should fall back to
 * `openSqliteStore` (missing file, WAL without sidecars, migration needed, or pending WAL scrub).
 */
export function openSqliteStoreReadOnly(options: SqliteStoreOptions): SqliteStore | undefined {
  const busyTimeoutMs = checkBusyTimeout(options.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS);
  const opened = openReadOnlyLiveDatabase(options.path, busyTimeoutMs);
  if (opened === undefined) return undefined;
  const { db } = opened;
  const terms = termIndex(db);
  const selectMemory = lazyStmt(db, `SELECT ${MEMORY_COLUMNS} FROM memories WHERE id = ?`);
  const selectTombstone = lazyStmt(db, "SELECT id, scope, seq FROM tombstones WHERE id = ?");
  const selectRecall = lazyStmt(
    db,
    `
    SELECT ${MEMORY_COLUMNS}
    FROM memories
    WHERE (scope IN (SELECT value FROM json_each(?)) AND status = 'live')
       OR (scope IN (SELECT value FROM json_each(?)) AND status = 'retracted')
    ORDER BY seq DESC, id ASC
    LIMIT ?
  `,
  );
  const selectAuditMemories = lazyStmt(
    db,
    `
    SELECT ${MEMORY_COLUMNS}
    FROM memories
    WHERE scope IN (SELECT value FROM json_each(?))
      AND (status IN ('live', 'superseded')
        OR (status = 'retracted' AND scope IN (SELECT value FROM json_each(?))))
    ORDER BY position
  `,
  );
  const selectAuditTombstones = lazyStmt(
    db,
    `
    SELECT id, scope, seq
    FROM tombstones
    WHERE scope IN (SELECT value FROM json_each(?))
    ORDER BY seq, id
  `,
  );
  const selectLive = lazyStmt(
    db,
    `
    SELECT ${MEMORY_COLUMNS}
    FROM memories
    WHERE scope IN (SELECT value FROM json_each(?)) AND status = 'live'
    ORDER BY position
  `,
  );
  const selectLiveByIds = lazyStmt(
    db,
    `
    SELECT ${MEMORY_COLUMNS}
    FROM memories
    WHERE id IN (SELECT value FROM json_each(?))
      AND scope IN (SELECT value FROM json_each(?))
      AND status = 'live'
  `,
  );
  const fetchMemoriesByPositions = createPosBatchFetcher<WakeRow>(
    db,
    `SELECT position, ${MEMORY_COLUMNS} FROM memories WHERE position`,
  );
  const selectErasures = lazyStmt(
    db,
    "SELECT seq, memory_id, carriers FROM erasure_outbox ORDER BY seq",
  );
  const selectPending = lazyStmt(
    db,
    `
    SELECT p.seq, o.memory_id, p.carrier_id, p.carrier_kind
    FROM erasure_pending AS p JOIN erasure_outbox AS o ON o.seq = p.seq
    WHERE p.seq IN (
      SELECT DISTINCT seq FROM erasure_pending WHERE seq > ? ORDER BY seq LIMIT ?)
    ORDER BY p.seq, p.carrier_id
  `,
  );
  const countPending = lazyStmt(
    db,
    "SELECT count(DISTINCT seq) AS work, count(*) AS carriers FROM erasure_pending",
  );
  const selectSettlements = lazyStmt(
    db,
    "SELECT seq, carrier_id, status, settled_at FROM erasure_deliveries",
  );
  const selectEvents = lazyStmt(
    db,
    "SELECT seq, body FROM events WHERE scope IN (SELECT value FROM json_each(?)) ORDER BY seq",
  );
  const selectEventsPage = lazyStmt(
    db,
    "SELECT seq, body FROM events WHERE scope IN (SELECT value FROM json_each(?)) AND seq > ? ORDER BY seq LIMIT ?",
  );
  const selectDataVersion = lazyStmt(db, "PRAGMA data_version");

  const readOnlyError = () =>
    Promise.reject(new Error("read-only store handle cannot perform writes"));
  let queue: Promise<unknown> = Promise.resolve();
  let closed = false;
  const enqueue = <T>(work: () => Promise<T>): Promise<T> => {
    if (closed) return Promise.reject(new Error("store is closed"));
    const next = queue.then(() => {
      if (closed) throw new Error("store is closed");
      return work();
    });
    queue = next.catch(() => undefined);
    return next;
  };
  const runRead = <T>(work: () => T): Promise<T> =>
    enqueue(() => withBusyRetry(busyTimeoutMs, work));
  const readSnapshot = <T>(read: () => T): Promise<T> =>
    enqueue(() =>
      withBusyRetry(busyTimeoutMs, () => {
        db.exec("BEGIN");
        try {
          const result = read();
          db.exec("COMMIT");
          return result;
        } catch (error) {
          if (db.isTransaction) db.exec("ROLLBACK");
          throw error;
        }
      }),
    );

  return {
    getMemory(id) {
      return readSnapshot(() => {
        const row = selectMemory.get(id) as unknown as MemoryRow | undefined;
        if (row !== undefined) return memoryFromRow(row);
        const tomb = selectTombstone.get(id) as TombstoneRow | undefined;
        return tomb === undefined
          ? undefined
          : { id: tomb.id, scope: tomb.scope, seq: tomb.seq, status: "redacted" as const };
      });
    },
    transaction: () => readOnlyError(),
    recordExposure: () => readOnlyError(),
    backup: () => readOnlyError(),
    recall({ scopes, limit, retracted = [] }) {
      return runRead(() =>
        (
          selectRecall.all(
            JSON.stringify(scopes),
            JSON.stringify(retracted),
            limit,
          ) as unknown as MemoryRow[]
        ).map(memoryFromRow),
      );
    },
    auditRecords({ scopes, retracted = [] }) {
      return readSnapshot(() => {
        const scopesJson = JSON.stringify(scopes);
        const memories = (
          selectAuditMemories.all(scopesJson, JSON.stringify(retracted)) as unknown as MemoryRow[]
        ).map(memoryFromRow);
        const tombs = (selectAuditTombstones.all(scopesJson) as unknown as TombstoneRow[]).map(
          (tomb): StoredMemory => ({
            id: tomb.id,
            scope: tomb.scope,
            seq: tomb.seq,
            status: "redacted",
          }),
        );
        return [...memories, ...tombs];
      });
    },
    liveMemories({ scopes }) {
      return runRead(() =>
        (selectLive.all(JSON.stringify(scopes)) as unknown as MemoryRow[]).map(memoryFromRow),
      );
    },
    findByTerms({ scopes, terms: queryTerms, choose }) {
      const unique = [...new Set(scopes)];
      return readSnapshot(() => {
        const chosen = choose(terms.read(unique, queryTerms));
        const rows = selectLiveByIds.all(
          JSON.stringify(chosen),
          JSON.stringify(unique),
        ) as unknown as MemoryRow[];
        const byId = new Map(rows.map((row) => [row.id, row]));
        return chosen.flatMap((id) => {
          const row = byId.get(id);
          return row === undefined ? [] : [memoryFromRow(row)];
        });
      });
    },
    findTopByTerms({ scopes, terms: queryTerms, keepStopWords, limit }) {
      const unique = scopes.length <= 1 ? scopes : [...new Set(scopes)];
      return readSnapshot(() => {
        const hits = terms.findTop(unique, queryTerms, keepStopWords, limit);
        if (hits.length === 0) return [];
        const rows = fetchMemoriesByPositions(hits.map((hit) => hit.position));
        const byPos = new Map(rows.map((row) => [row.position, row]));
        return hits.flatMap((hit) => {
          const row = byPos.get(hit.position);
          return row === undefined ? [] : [{ memory: memoryFromRow(row), score: hit.score }];
        });
      });
    },
    erasures() {
      return runRead(() =>
        (selectErasures.all() as { seq: number; memory_id: string; carriers: string }[]).map(
          (row) => ({
            seq: row.seq,
            memoryId: row.memory_id,
            carriers: JSON.parse(row.carriers) as Carrier[],
          }),
        ),
      );
    },
    settlements() {
      return runRead(() =>
        (
          selectSettlements.all() as {
            seq: number;
            carrier_id: string;
            status: CarrierOutcome;
            settled_at: number;
          }[]
        ).map((row) => ({
          seq: row.seq,
          carrierId: row.carrier_id,
          status: row.status,
          at: row.settled_at,
        })),
      );
    },
    pendingErasures({ after = 0, limit }) {
      return runRead(() =>
        groupPending(selectPending.all(after, limit) as unknown as PendingRow[]),
      );
    },
    pendingErasureCount() {
      return runRead(() => {
        const { work, carriers } = countPending.get() as { work: number; carriers: number };
        return { work, carriers };
      });
    },
    events({ scopes, afterSeq, limit }) {
      return runRead(() => {
        const rows =
          afterSeq === undefined && limit === undefined
            ? (selectEvents.all(JSON.stringify(scopes)) as { seq: number; body: string }[])
            : (selectEventsPage.all(JSON.stringify(scopes), afterSeq ?? 0, limit ?? -1) as {
                seq: number;
                body: string;
              }[]);
        return rows.map((row) => ({ ...JSON.parse(row.body), seq: row.seq }) as Event);
      });
    },
    walScrubPending() {
      return Promise.resolve(false);
    },
    dataVersion() {
      return runRead(() =>
        Number((selectDataVersion.get() as { data_version: number | bigint }).data_version),
      );
    },
    async close() {
      if (closed) return;
      closed = true;
      await queue;
      db.close();
    },
  };
}

function eexistError(): NodeJS.ErrnoException {
  return Object.assign(new Error("EEXIST: backup destination already exists"), {
    code: "EEXIST",
  });
}

function prepareStatements(db: ReturnType<typeof openDatabase>) {
  const insertEvent = lazyStmt(
    db,
    "INSERT INTO events (kind, memory_id, scope, body) VALUES (?, ?, ?, ?)",
  );
  const upsertMemory = lazyStmt(
    db,
    `
    INSERT INTO memories (${MEMORY_COLUMNS})
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (id) DO UPDATE SET
      scope = excluded.scope,
      seq = excluded.seq,
      pinned = excluded.pinned,
      noted_at = excluded.noted_at,
      revision_number = excluded.revision_number,
      text = excluded.text,
      revised_at = excluded.revised_at,
      provenance = excluded.provenance,
      status = excluded.status,
      superseded_by = excluded.superseded_by,
      sources = excluded.sources,
      origin = excluded.origin
    RETURNING position
  `,
  );
  const selectMemory = lazyStmt(db, `SELECT ${MEMORY_COLUMNS} FROM memories WHERE id = ?`);
  const selectPosition = lazyStmt(db, "SELECT position FROM memories WHERE id = ?");
  const terms = termIndex(db);
  const selectLiveByIds = lazyStmt(
    db,
    `
    SELECT ${MEMORY_COLUMNS}
    FROM memories
    WHERE id IN (SELECT value FROM json_each(?))
      AND scope IN (SELECT value FROM json_each(?))
      AND status = 'live'
  `,
  );
  const unindex = (id: string) => {
    const row = selectPosition.get(id) as { position: number } | undefined;
    if (row !== undefined) terms.remove(row.position);
  };
  const selectTombstone = lazyStmt(db, "SELECT id, scope, seq FROM tombstones WHERE id = ?");
  const selectDerived = lazyStmt(
    db,
    `
    SELECT id FROM memories
    WHERE position IN (
      SELECT position FROM memories
      WHERE sources IS NOT NULL
        AND EXISTS (SELECT 1 FROM json_each(memories.sources) WHERE json_extract(value, '$.memoryId') = ?1)
      UNION
      SELECT position FROM memories
      WHERE origin IS NOT NULL AND json_extract(origin, '$.memoryId') = ?1
    )
    ORDER BY position
  `,
  );
  const selectExpiring = lazyStmt(
    db,
    `SELECT ${MEMORY_COLUMNS} FROM memories WHERE scope = ? AND noted_at < ? ORDER BY position`,
  );
  const deleteMemory = lazyStmt(db, "DELETE FROM memories WHERE id = ?");
  const insertTombstone = lazyStmt(db, "INSERT INTO tombstones (id, scope, seq) VALUES (?, ?, ?)");
  const selectMemoryEvents = lazyStmt(db, "SELECT seq, body FROM events WHERE memory_id = ?");
  const updateEventBody = lazyStmt(db, "UPDATE events SET body = ? WHERE seq = ?");
  const scrubOps = lazyStmt(db, "UPDATE ops SET fingerprint = NULL WHERE memory_id = ?");
  const insertErasure = lazyStmt(
    db,
    "INSERT INTO erasure_outbox (seq, memory_id, carriers) VALUES (?, ?, ?)",
  );
  const selectErasures = lazyStmt(
    db,
    "SELECT seq, memory_id, carriers FROM erasure_outbox ORDER BY seq",
  );
  const selectExposures = lazyStmt(
    db,
    "SELECT carrier_id, carrier_kind FROM exposures WHERE memory_id = ?",
  );
  const countExposed = lazyStmt(
    db,
    "SELECT count(*) AS n FROM exposures WHERE carrier_id = ? AND memory_id IN (SELECT value FROM json_each(?))",
  );
  const insertExposures = lazyStmt(
    db,
    `
    INSERT INTO exposures (carrier_id, memory_id, carrier_kind, first_seen)
    SELECT ?1, value, ?2, ?3 FROM json_each(?4) WHERE true
    ON CONFLICT (carrier_id, memory_id) DO NOTHING
  `,
  );
  const selectTombstoned = lazyStmt(
    db,
    "SELECT id FROM tombstones WHERE id IN (SELECT value FROM json_each(?))",
  );
  const insertPending = lazyStmt(
    db,
    "INSERT INTO erasure_pending (seq, carrier_id, carrier_kind) VALUES (?, ?, ?)",
  );
  const deletePending = lazyStmt(
    db,
    "DELETE FROM erasure_pending WHERE seq = ? AND carrier_id = ?",
  );
  const selectPending = lazyStmt(
    db,
    `
    SELECT p.seq, o.memory_id, p.carrier_id, p.carrier_kind
    FROM erasure_pending AS p JOIN erasure_outbox AS o ON o.seq = p.seq
    WHERE p.seq IN (
      SELECT DISTINCT seq FROM erasure_pending WHERE seq > ? ORDER BY seq LIMIT ?)
    ORDER BY p.seq, p.carrier_id
  `,
  );
  const countPending = lazyStmt(
    db,
    "SELECT count(DISTINCT seq) AS work, count(*) AS carriers FROM erasure_pending",
  );
  const insertSettlement = lazyStmt(
    db,
    `
    INSERT INTO erasure_deliveries (seq, carrier_id, status, settled_at) VALUES (?, ?, ?, ?)
    ON CONFLICT (seq, carrier_id) DO NOTHING
  `,
  );
  const selectSettlements = lazyStmt(
    db,
    "SELECT seq, carrier_id, status, settled_at FROM erasure_deliveries",
  );
  const checkpoint = lazyStmt(db, "PRAGMA wal_checkpoint(TRUNCATE)");
  const markScrub = lazyStmt(db, "UPDATE wal_scrub SET redacted = redacted + 1 WHERE id = 1");
  const selectScrub = lazyStmt(db, "SELECT redacted, scrubbed FROM wal_scrub WHERE id = 1");
  const clearScrub = lazyStmt(db, "UPDATE wal_scrub SET scrubbed = max(scrubbed, ?) WHERE id = 1");
  const selectOp = lazyStmt(
    db,
    "SELECT principal_id, op_id, fingerprint, memory_id, at, seq FROM ops WHERE principal_id = ? AND op_id = ?",
  );
  const insertOp = lazyStmt(
    db,
    "INSERT INTO ops (principal_id, op_id, fingerprint, memory_id, at, seq) VALUES (?, ?, ?, ?, ?, ?)",
  );
  const selectFence = lazyStmt(db, "SELECT epoch FROM fences WHERE key = ?");
  const upsertFence = lazyStmt(
    db,
    "INSERT INTO fences (key, epoch) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET epoch = excluded.epoch",
  );
  const selectRecall = lazyStmt(
    db,
    `
    SELECT ${MEMORY_COLUMNS}
    FROM memories
    WHERE scope IN (SELECT value FROM json_each(?))
      AND (status = 'live' OR (status = 'retracted' AND scope IN (SELECT value FROM json_each(?))))
    ORDER BY position DESC
    LIMIT ?
  `,
  );
  const selectAuditMemories = lazyStmt(
    db,
    `
    SELECT ${MEMORY_COLUMNS}
    FROM memories
    WHERE scope IN (SELECT value FROM json_each(?))
      AND (status IN ('live', 'superseded')
        OR (status = 'retracted' AND scope IN (SELECT value FROM json_each(?))))
    ORDER BY position
  `,
  );
  const selectAuditTombstones = lazyStmt(
    db,
    `
    SELECT id, scope, seq
    FROM tombstones
    WHERE scope IN (SELECT value FROM json_each(?))
    ORDER BY seq, id
  `,
  );
  const selectEvents = lazyStmt(
    db,
    `
    SELECT seq, body FROM events
    WHERE scope IN (SELECT value FROM json_each(?))
    ORDER BY seq
  `,
  );
  const selectEventsPage = lazyStmt(
    db,
    `
    SELECT seq, body FROM events
    WHERE scope IN (SELECT value FROM json_each(?))
      AND seq > ?
    ORDER BY seq
    LIMIT ?
  `,
  );
  const selectCheckpoint = lazyStmt(
    db,
    "SELECT source, bytes, width FROM import_checkpoints WHERE source = ?",
  );
  const upsertCheckpoint = lazyStmt(
    db,
    `
    INSERT INTO import_checkpoints (source, bytes, width) VALUES (?, ?, ?)
    ON CONFLICT (source) DO UPDATE SET bytes = excluded.bytes, width = excluded.width
  `,
  );
  const selectLive = lazyStmt(
    db,
    `
    SELECT ${MEMORY_COLUMNS}
    FROM memories
    WHERE scope IN (SELECT value FROM json_each(?)) AND status = 'live'
  `,
  );
  const selectLiveSummaries = lazyStmt(
    db,
    `
    SELECT ${MEMORY_COLUMNS}
    FROM memories
    WHERE scope IN (SELECT value FROM json_each(?)) AND status = 'live' AND sources IS NOT NULL
  `,
  );
  const selectLiveSummariesOne = lazyStmt(
    db,
    `
    SELECT ${MEMORY_COLUMNS}
    FROM memories
    WHERE scope = ? AND status = 'live' AND sources IS NOT NULL
  `,
  );
  const badMetadataPredicate = `
    length(CAST(id AS BLOB)) = 0 OR length(CAST(id AS BLOB)) > 128
    OR length(CAST(scope AS BLOB)) = 0 OR length(CAST(scope AS BLOB)) > 256
    OR revision_number < 1 OR revision_number > 9007199254740991
    OR revised_at < -8640000000000000 OR revised_at > 8640000000000000
  `;
  const fetchBadMetadataByPositions = createPosBatchFetcher<{ readonly x: number }>(
    db,
    "SELECT 1 AS x FROM memories WHERE position",
    ` AND (${badMetadataPredicate}) LIMIT 1`,
  );
  const selectBadLiveMetaOne = lazyStmt(
    db,
    `
    SELECT 1 AS x
    FROM memories
    WHERE scope = ?
      AND status = 'live'
      AND (${badMetadataPredicate})
    LIMIT 1
  `,
  );
  const selectBadSummary = lazyStmt(
    db,
    `
    SELECT 1 AS x
    FROM memories
    WHERE scope IN (SELECT value FROM json_each(?))
      AND status = 'live'
      AND sources IS NOT NULL
      AND (${badMetadataPredicate})
    LIMIT 1
  `,
  );
  const selectBadSummaryOne = lazyStmt(
    db,
    `
    SELECT 1 AS x
    FROM memories
    WHERE scope = ?
      AND status = 'live'
      AND sources IS NOT NULL
      AND (${badMetadataPredicate})
    LIMIT 1
  `,
  );
  const selectWakeTopByScope = lazyStmt(
    db,
    `
    SELECT position, ${MEMORY_COLUMNS}
    FROM memories
    WHERE scope = ? AND status = 'live'
    ORDER BY position DESC
    LIMIT ?
  `,
  );
  const selectWakeScanByScope = lazyStmt(
    db,
    `
    SELECT position, ${MEMORY_COLUMNS}
    FROM memories
    WHERE scope = ? AND status = 'live'
      AND (sources IS NOT NULL
        OR pinned = 1
        OR (position < ? AND seq >= ?)
        OR ${badMetadataPredicate})
  `,
  );
  const fetchMemoriesByPositions = createPosBatchFetcher<WakeRow>(
    db,
    `SELECT position, ${MEMORY_COLUMNS} FROM memories WHERE position`,
  );
  const selectDataVersion = lazyStmt(db, "PRAGMA data_version");
  const vacuumInto = lazyStmt(db, "VACUUM INTO ?");
  return {
    insertEvent,
    upsertMemory,
    selectMemory,
    terms,
    selectLiveByIds,
    unindex,
    selectTombstone,
    selectDerived,
    selectExpiring,
    deleteMemory,
    insertTombstone,
    selectMemoryEvents,
    updateEventBody,
    scrubOps,
    insertErasure,
    selectErasures,
    selectExposures,
    countExposed,
    insertExposures,
    selectTombstoned,
    insertPending,
    deletePending,
    selectPending,
    countPending,
    insertSettlement,
    selectSettlements,
    checkpoint,
    markScrub,
    selectScrub,
    clearScrub,
    selectOp,
    insertOp,
    selectFence,
    upsertFence,
    selectRecall,
    selectAuditMemories,
    selectAuditTombstones,
    selectEvents,
    selectEventsPage,
    selectCheckpoint,
    upsertCheckpoint,
    selectLive,
    selectLiveSummaries,
    selectLiveSummariesOne,
    fetchBadMetadataByPositions,
    selectBadLiveMetaOne,
    selectBadSummary,
    selectBadSummaryOne,
    selectWakeTopByScope,
    selectWakeScanByScope,
    fetchMemoriesByPositions,
    selectDataVersion,
    vacuumInto,
  };
}

/** A pending carrier joined to its outbox row, as the pending read returns it. */
interface PendingRow {
  readonly seq: unknown;
  readonly memory_id: string;
  readonly carrier_id: string;
  readonly carrier_kind: string;
}

/** Rows in seq order, grouped into one ErasureWork per seq. */
function groupPending(rows: readonly PendingRow[]): ErasureWork[] {
  const work: { seq: number; memoryId: string; carriers: Carrier[] }[] = [];
  for (const row of rows) {
    const seq = Number(row.seq);
    const last = work.at(-1);
    const carrier = { id: row.carrier_id, kind: row.carrier_kind };
    if (last?.seq === seq) last.carriers.push(carrier);
    else work.push({ seq, memoryId: row.memory_id, carriers: [carrier] });
  }
  return work;
}

/**
 * Checkpoints the whole WAL into the main file and truncates the WAL to zero bytes, so page
 * images written before a redaction (which hold the redacted text) leave the disk. A reader that
 * still holds an older snapshot blocks it; it is retried until `timeoutMs` has passed. Resolves
 * false when it could not complete; it never rejects, because the redaction has committed.
 */
async function truncateWal(
  checkpoint: LazyStatement,
  timeoutMs: number,
  checkVersion: () => void,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (let delay = 1; ; delay = Math.min(delay * 2, 32)) {
    try {
      checkVersion();
      const { busy, log, checkpointed } = checkpoint.get() as {
        busy: number;
        log: number;
        checkpointed: number;
      };
      if (busy === 0 && log === 0 && checkpointed === 0) return true;
    } catch (error) {
      if (!isBusy(error)) return false;
    }
    if (Date.now() >= deadline) return false;
    await new Promise((done) => setTimeout(done, delay + Math.random() * delay));
  }
}

/** Runs `step`, retrying while SQLite reports SQLITE_BUSY, until `timeoutMs` has passed. */
async function withBusyRetry<T>(timeoutMs: number, step: () => T): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (let delay = 1; ; delay = Math.min(delay * 2, 32)) {
    try {
      return step();
    } catch (error) {
      if (!isBusy(error)) throw error;
      if (Date.now() >= deadline) throw new StoreBusyError(timeoutMs, { cause: error });
      await new Promise((done) => setTimeout(done, delay + Math.random() * delay));
    }
  }
}

function memoryRow(memory: Memory): SQLInputValue[] {
  return [
    memory.id,
    memory.scope,
    memory.seq,
    memory.pinned ? 1 : 0,
    memory.notedAt,
    memory.revision.number,
    memory.revision.text,
    memory.revision.at,
    JSON.stringify(memory.revision.provenance),
    memory.status,
    memory.supersededBy ?? null,
    memory.sources === undefined ? null : JSON.stringify(memory.sources),
    memory.origin === undefined
      ? null
      : JSON.stringify({ memoryId: memory.origin.memoryId, revision: memory.origin.revision }),
  ];
}

/** A memories row as the selects return it (STRICT tables guarantee the column types). */
interface MemoryRow {
  readonly id: string;
  readonly scope: string;
  readonly seq: number;
  readonly pinned: number;
  readonly noted_at: number;
  readonly revision_number: number;
  readonly text: string;
  readonly revised_at: number;
  readonly provenance: string;
  readonly status: string;
  readonly superseded_by: string | null;
  readonly sources: string | null;
  readonly origin: string | null;
}

interface WakeRow extends MemoryRow {
  readonly position: number;
}

function hasBadMetadataRow(row: MemoryRow): boolean {
  return (
    row.id === "" ||
    (row.id.length * 3 > MAX_ID_BYTES && utf8Bytes(row.id) > MAX_ID_BYTES) ||
    row.scope === "" ||
    (row.scope.length * 3 > MAX_SCOPE_BYTES && utf8Bytes(row.scope) > MAX_SCOPE_BYTES) ||
    !Number.isSafeInteger(row.revision_number) ||
    row.revision_number < 1 ||
    !Number.isFinite(row.revised_at) ||
    Math.abs(row.revised_at) > 8.64e15
  );
}

interface TombstoneRow {
  readonly id: string;
  readonly scope: string;
  readonly seq: number;
}

function memoryFromRow(row: MemoryRow): Memory {
  return {
    id: row.id,
    scope: row.scope,
    seq: row.seq,
    pinned: row.pinned === 1,
    notedAt: row.noted_at,
    revision: {
      number: row.revision_number,
      text: row.text,
      at: row.revised_at,
      provenance: JSON.parse(row.provenance) as Provenance,
    },
    status: row.status as MemoryStatus,
    ...(row.superseded_by === null ? {} : { supersededBy: row.superseded_by }),
    ...(row.sources === null ? {} : { sources: JSON.parse(row.sources) as SourceRevision[] }),
    ...(row.origin === null ? {} : { origin: JSON.parse(row.origin) as SourceRevision }),
  };
}

/** An ops row (STRICT tables guarantee the column types). */
interface OpRow {
  readonly principal_id: string;
  readonly op_id: string;
  readonly fingerprint: string | null;
  readonly memory_id: string;
  readonly at: number;
  readonly seq: number;
}

function opFromRow(row: OpRow): OpRecord {
  return {
    principalId: row.principal_id,
    opId: row.op_id,
    ...(row.fingerprint === null ? {} : { fingerprint: row.fingerprint }),
    memoryId: row.memory_id,
    at: row.at,
    seq: row.seq,
  };
}
