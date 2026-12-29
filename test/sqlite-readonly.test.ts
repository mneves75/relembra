import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createRelembra } from "../src/relembra.js";
import { openSqliteStore, openSqliteStoreReadOnly } from "../src/sqlite/index.js";

describe("openSqliteStoreReadOnly", () => {
  test("reads cleanly without mutating DB and refuses writes; falls back when wal_scrub is pending", async () => {
    const dir = mkdtempSync(join(tmpdir(), "relembra-ro-"));
    const dbPath = join(dir, "store", "memory.db");
    try {
      let savedId: string;
      const rw = openSqliteStore({ path: dbPath });
      try {
        const principal = {
          id: "u",
          readable: ["s"],
          writable: ["s"],
          promotable: [],
          owned: ["s"],
          trustCeiling: "agent" as const,
        };
        const mem = createRelembra({ store: rw, policy: () => principal });
        const saved = await mem.note(null, {
          scope: "s",
          text: "Harbor uses port 8080.",
          provenance: { agent: "a", harness: "h", model: "m", host: "local", trust: "agent" },
        });
        savedId = saved.id;
      } finally {
        await rw.close();
      }

      // After clean close (rollback/no WAL), openSqliteStoreReadOnly returns undefined for WAL-header DB without sidecars
      // so let's keep an RW handle open (producing live -wal/-shm sidecars) to test true live read-only opens.
      const writer = openSqliteStore({ path: dbPath });
      try {
        const beforeMtime = statSync(dbPath).mtimeMs;
        const ro = openSqliteStoreReadOnly({ path: dbPath });
        if (ro === undefined) throw new Error("expected read-only store handle");
        try {
          if (ro.getMemory === undefined || ro.findTopByTerms === undefined) {
            throw new Error("expected read-only query helpers");
          }
          expect((await ro.getMemory(savedId))?.status).toBe("live");
          const found = await ro.findTopByTerms({
            scopes: ["s"],
            terms: [{ exact: "harbor", stem: "harbor" }],
            keepStopWords: false,
            limit: 5,
          });
          expect(found.map((f) => f.memory.id)).toEqual([savedId]);
          await expect(ro.transaction(async () => undefined)).rejects.toThrow(/read-only/);
          expect(statSync(dbPath).mtimeMs).toBe(beforeMtime);
        } finally {
          await ro.close();
        }

        // Simulate pending wal_scrub: openSqliteStoreReadOnly must return undefined so caller falls back to RW!
        const raw = new DatabaseSync(dbPath);
        try {
          raw.exec("UPDATE wal_scrub SET redacted = scrubbed + 1 WHERE id = 1");
        } finally {
          raw.close();
        }
        expect(openSqliteStoreReadOnly({ path: dbPath })).toBeUndefined();
      } finally {
        await writer.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("pendingErasures paginates by distinct seq instead of truncating carriers", async () => {
    const dir = mkdtempSync(join(tmpdir(), "relembra-ro-page-"));
    const dbPath = join(dir, "store", "memory.db");
    try {
      const rw = openSqliteStore({ path: dbPath });
      try {
        const principal = {
          id: "u",
          readable: ["s"],
          writable: ["s"],
          promotable: [],
          owned: ["s"],
          trustCeiling: "agent" as const,
        };
        const mem = createRelembra({ store: rw, policy: () => principal });
        const saved = await mem.note(null, {
          scope: "s",
          text: "Temporary secret token note.",
          provenance: { agent: "a", harness: "h", model: "m", host: "local", trust: "agent" },
        });
        await rw.recordExposure({
          carrier: { id: "carrier-a", kind: "mcp" },
          memoryIds: [saved.id],
          at: Date.now(),
        });
        await rw.recordExposure({
          carrier: { id: "carrier-b", kind: "mcp" },
          memoryIds: [saved.id],
          at: Date.now(),
        });
        const second = await mem.note(null, {
          scope: "s",
          text: "Another temporary note.",
          provenance: { agent: "a", harness: "h", model: "m", host: "local", trust: "agent" },
        });
        await rw.recordExposure({
          carrier: { id: "carrier-c", kind: "mcp" },
          memoryIds: [second.id],
          at: Date.now(),
        });
        await mem.redact(null, { memoryId: saved.id });
        await mem.redact(null, { memoryId: second.id });

        const ro = openSqliteStoreReadOnly({ path: dbPath });
        if (ro === undefined) throw new Error("expected read-only store handle");
        try {
          const page1 = await ro.pendingErasures({ after: 0, limit: 1 });
          expect(page1).toHaveLength(1);
          const first = page1[0];
          if (first === undefined) throw new Error("expected first pending erasure row");
          expect(first.carriers.map((c) => c.id)).toEqual(["carrier-a", "carrier-b"]);

          const page2 = await ro.pendingErasures({ after: first.seq, limit: 1 });
          expect(page2).toHaveLength(1);
          expect(page2[0]?.carriers.map((c) => c.id)).toEqual(["carrier-c"]);

          // An already-enqueued read must drain cleanly while close() awaits queue; new calls reject.
          if (ro.getMemory === undefined) throw new Error("expected getMemory");
          const inflight = ro.getMemory(saved.id);
          const closing = ro.close();
          expect((await inflight)?.status).toBe("redacted");
          await closing;
          await expect(ro.getMemory(saved.id)).rejects.toThrow(/closed/);
        } finally {
          await ro.close();
        }
      } finally {
        await rw.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
