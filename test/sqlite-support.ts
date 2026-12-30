import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Event, Store } from "relembra";
import { openSqliteStore } from "relembra/sqlite";
import type { ConformanceTarget } from "relembra/testing";

/** A fresh temporary directory, removed by the returned function. */
export function tempDir(): { readonly path: string; remove(): void } {
  const path = mkdtempSync(join(tmpdir(), "relembra-sqlite-"));
  return { path, remove: () => rmSync(path, { recursive: true, force: true }) };
}

type ClosableStore = Store & { close(): Promise<void> };

/** Opens each conformance case on its own SQLite file, deleted when the case ends. */
export function sqliteTargetFor(
  connect: (path: string) => ClosableStore | Promise<ClosableStore>,
): ConformanceTarget {
  return {
    durable: true,
    async open() {
      const dir = tempDir();
      const path = join(dir.path, "store", "relembra.db");
      const handles: ClosableStore[] = [];
      async function reopen() {
        const handle = await connect(path);
        handles.push(handle);
        return handle;
      }
      return {
        store: await reopen().catch((error) => {
          dir.remove();
          throw error;
        }),
        inspectEvents() {
          // A separate connection, so nothing goes through the store under test. Not readOnly: a
          // read-only connection cannot open a WAL file once every handle has closed (no -shm).
          const raw = new DatabaseSync(path);
          try {
            const rows = raw.prepare("SELECT seq, body FROM events ORDER BY seq").all() as {
              seq: number;
              body: string;
            }[];
            return rows.map((row): Event => ({ ...JSON.parse(row.body), seq: row.seq }));
          } finally {
            raw.close();
          }
        },
        rawBytes() {
          // The files as they are on disk: no checkpoint, so the store's own WAL handling is tested.
          const files = [path, `${path}-wal`, `${path}-shm`].filter((file) => existsSync(file));
          return Buffer.concat(files.map((file) => readFileSync(file)));
        },
        reopen,
        async close() {
          try {
            for (const handle of handles) await handle.close();
          } finally {
            dir.remove();
          }
        },
      };
    },
  };
}
export const sqliteTarget = sqliteTargetFor((path) => openSqliteStore({ path }));
