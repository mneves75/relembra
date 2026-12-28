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
    const dbPath = join(dir, "memory.db");
    try {
      const rw = openSqliteStore({ path: dbPath });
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
      await rw.close();

      // After clean close (rollback/no WAL), openSqliteStoreReadOnly returns undefined for WAL-header DB without sidecars
      // so let's keep an RW handle open (producing live -wal/-shm sidecars) to test true live read-only opens.
      const writer = openSqliteStore({ path: dbPath });
      const beforeMtime = statSync(dbPath).mtimeMs;
      const ro = openSqliteStoreReadOnly({ path: dbPath });
      if (ro === undefined) throw new Error("expected read-only store handle");
      try {
        if (ro.getMemory === undefined || ro.findTopByTerms === undefined) {
          throw new Error("expected read-only query helpers");
        }
        expect((await ro.getMemory(saved.id))?.status).toBe("live");
        const found = await ro.findTopByTerms({
          scopes: ["s"],
          terms: [{ exact: "harbor", stem: "harbor" }],
          keepStopWords: false,
          limit: 5,
        });
        expect(found.map((f) => f.memory.id)).toEqual([saved.id]);
        await expect(ro.transaction(async () => undefined)).rejects.toThrow(/read-only/);
        expect(statSync(dbPath).mtimeMs).toBe(beforeMtime);
      } finally {
        await ro.close();
      }

      // Simulate pending wal_scrub: openSqliteStoreReadOnly must return undefined so caller falls back to RW!
      const raw = new DatabaseSync(dbPath);
      raw.exec("UPDATE wal_scrub SET redacted = scrubbed + 1 WHERE id = 1");
      raw.close();
      expect(openSqliteStoreReadOnly({ path: dbPath })).toBeUndefined();
      await writer.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
