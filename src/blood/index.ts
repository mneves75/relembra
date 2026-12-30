import { resolve } from "node:path";
import type { Memory, StoredMemory } from "../model.js";
import type { Store, StoreTransaction, TermIndexRead } from "../ports.js";
import { BloodStoreError, type BloodStoreOptions, type StoreCall, start } from "./session.js";

export { BloodStoreError, type BloodStoreOptions };

export interface BloodStore extends Store {
  /** Waits for accepted work to finish and closes the native process. */
  close(): Promise<void>;
}

/** SQLite maintenance errors carry BloodStoreError codes, including wal-scrub. */
export interface BloodSqliteStore extends BloodStore {
  walScrubPending(): Promise<boolean>;
  dataVersion(): Promise<number>;
  backup(destPath: string): Promise<void>;
}

function transactionPort(call: StoreCall, now: number | undefined): StoreTransaction {
  return {
    ...(now === undefined ? {} : { now: async () => now }),
    append: (event) => call("append", event),
    putMemory: (memory) => call("putMemory", memory),
    memory: (id) => call("memory", { id }),
    derived: (id) => call("derived", { id }),
    expiring: (scope, before) => call("expiring", { scope, before }),
    redact: (tombstone) => call("redact", tombstone),
    putErasure: (work) => call("putErasure", work),
    exposures: (id) => call("exposures", { id }),
    settle: (settlement) => call("settle", settlement),
    op: (principalId, opId) => call("op", { principalId, opId }),
    putOp: (record) => call("putOp", record),
    fenceEpoch: (key) => call("fenceEpoch", { key }),
    putFence: (fence) => call("putFence", fence),
    checkpoint: (source) => call("checkpoint", { source }),
    putCheckpoint: (checkpoint) => call("putCheckpoint", checkpoint),
  };
}

type Mode = "read" | "write" | "exposure";

async function run<T>(
  request: StoreCall,
  mode: Mode,
  work: (call: StoreCall, now: number | undefined) => Promise<T>,
): Promise<T> {
  const now = await request<number | undefined>("begin", { mode });
  // Calls inside a callback may be concurrent. An error aborts the whole sequence,
  // even when the callback catches it or returns before awaiting its last write.
  let active = true;
  let queue = Promise.resolve();
  const call: StoreCall = <R>(op: string, args?: object) => {
    if (!active) return Promise.reject(new BloodStoreError("transaction-ended"));
    const result = queue.then(() => request<R>(op, args));
    queue = result.then(() => undefined);
    queue.catch(() => undefined);
    return result;
  };
  let value: T;
  try {
    value = await work(call, now);
    active = false;
    await queue;
  } catch (error) {
    active = false;
    await queue.catch(() => undefined);
    await request("rollback").catch(() => undefined);
    throw error;
  }
  await request("commit");
  return value;
}

/**
 * Opens the selected database in Blood. No database path or credential is taken
 * from the ambient environment. Use one handle per independently scheduled
 * transaction stream. Inside a transaction use only the supplied transaction port.
 */
export function openBloodStore(
  options: Extract<BloodStoreOptions, { backend: "sqlite" }>,
): Promise<BloodSqliteStore>;
export function openBloodStore(options: BloodStoreOptions): Promise<BloodStore>;
export async function openBloodStore(options: BloodStoreOptions): Promise<BloodStore> {
  const sqlite = options.backend === "sqlite";
  const writable = sqlite && !options.readOnly;
  const session = await start(options);
  let last = Promise.resolve();
  let closing: Promise<void> | undefined;
  function enqueue<T>(perform: () => Promise<T>): Promise<T> {
    if (closing) return Promise.reject(new BloodStoreError("closed"));
    const result = last.then(perform);
    last = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
  function schedule<T>(
    mode: Mode,
    work: (call: StoreCall, now: number | undefined) => Promise<T>,
  ): Promise<T> {
    return enqueue(() => run(session.request, mode, work));
  }
  const read: StoreCall = (op, args) => schedule("read", (call) => call(op, args));
  const store: BloodStore = {
    close: () => (closing ??= last.then(() => session.close(writable))),
    getMemory: (id) => read("memory", { id }),
    transaction: (work) => schedule("write", (call, now) => work(transactionPort(call, now))),
    recall: (query) => read("recall", query),
    liveMemories: (query) => read("liveMemories", query),
    auditRecords: (query) => read("auditRecords", query),
    events: (query) => read("events", query),
    erasures: () => read("erasures"),
    settlements: () => read("settlements"),
    pendingErasures: (query) => read("pendingErasures", query),
    pendingErasureCount: () => read("pendingErasureCount"),
    recordExposure: (exposure) => schedule("exposure", (call) => call("recordExposure", exposure)),
    findByTerms: ({ scopes, terms, choose }) =>
      schedule("read", async (call) => {
        const index = await call<TermIndexRead>("termIndex", { scopes, terms });
        const hits: Memory[] = [];
        for (const id of choose(index)) {
          const memory = await call<StoredMemory | undefined>("memory", { id });
          if (memory?.status === "live" && scopes.includes(memory.scope)) hits.push(memory);
        }
        return Object.freeze(hits);
      }),
  };
  if (!sqlite) return store;
  const local: BloodSqliteStore = {
    ...store,
    walScrubPending: () => enqueue(() => session.request("walScrubPending")),
    dataVersion: () => enqueue(() => session.request("dataVersion")),
    backup: (destPath) =>
      enqueue(async () => {
        if (
          typeof destPath !== "string" ||
          destPath === "" ||
          !destPath.isWellFormed() ||
          destPath.includes("\0")
        ) {
          throw new BloodStoreError("invalid-destination");
        }
        try {
          await session.request("backup", { destPath: resolve(destPath) });
        } catch (error) {
          if (error instanceof BloodStoreError && error.code === "op-conflict") {
            throw new BloodStoreError("EEXIST");
          }
          throw error;
        }
      }),
  };
  return local;
}
