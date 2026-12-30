import { describe, test } from "bun:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { advanceFence } from "relembra";
import { openBloodStore } from "relembra/blood";
import { openPostgresStore } from "relembra/postgres";
import { storeConformanceCases } from "relembra/testing";
import {
  bunClient,
  describePostgres,
  dropSchema,
  freshSchema,
  pool,
  postgresTarget,
  postgresUrl,
} from "./postgres-support.js";
import { sqliteTargetFor, tempDir } from "./sqlite-support.js";

// Cross-repository acceptance is opt-in. Use the exact release binary and the same
// independent event and raw-byte observers as the built-in adapters.
const executable = process.env["RELEMBRA_BLOOD_TEST_BINARY"];
if (executable) {
  describe("Blood / SQLite", () => {
    test("rollback preserves peer changes and later commits retry outstanding WAL cleanup", async () => {
      const dir = tempDir();
      try {
        const home = join(dir.path, "home");
        const store = await openBloodStore({ executable, backend: "sqlite", home });
        try {
          const before = await store.dataVersion();
          const peer = new DatabaseSync(join(home, "relembra.db"));
          try {
            peer.exec("INSERT INTO fences VALUES ('peer',1)");
            await assert.rejects(
              store.transaction(async () => {
                throw new Error("abort");
              }),
              /abort/,
            );
            assert.notEqual(await store.dataVersion(), before);
            peer.exec("UPDATE wal_scrub SET redacted=redacted+1 WHERE id=1");
            assert.equal(await store.walScrubPending(), true);
            await advanceFence(store, { key: "peer", epoch: 2 });
            assert.equal(await store.walScrubPending(), false);
          } finally {
            peer.close();
          }
        } finally {
          await store.close();
        }
      } finally {
        dir.remove();
      }
    });
    test("an older handle leaves an upgraded database and its WAL untouched", async () => {
      const dir = tempDir();
      try {
        const home = join(dir.path, "home");
        const path = join(home, "relembra.db");
        const store = await openBloodStore({ executable, backend: "sqlite", home });
        try {
          const expose = (id: string) =>
            store.recordExposure({ carrier: { id, kind: "mcp" }, at: 1, memoryIds: ["m"] });
          await expose("before");
          const peer = new DatabaseSync(path);
          try {
            peer.exec("INSERT INTO schema_version VALUES (9999,0)");
          } finally {
            peer.close();
          }
          const files = () => [readFileSync(path), readFileSync(`${path}-wal`)];
          const original = files();
          const refusal = { code: "schema-too-new" };
          await assert.rejects(
            store.transaction(async () => assert.fail("stale transaction")),
            refusal,
          );
          await assert.rejects(expose("after"), refusal);
          await assert.rejects(store.backup(join(home, "backup.db")), refusal);
          await store.close();
          assert.deepEqual(files(), original);
        } finally {
          await store.close();
        }
      } finally {
        dir.remove();
      }
    });
    const target = sqliteTargetFor((path) =>
      openBloodStore({ executable, backend: "sqlite", home: dirname(path) }),
    );
    for (const c of storeConformanceCases(target)) test(c.name, c.run);
  });
  describePostgres("Blood / PostgreSQL", () => {
    test("native and host clients serialize concurrent updates to a shared fence", async () => {
      const schema = freshSchema();
      const client = pool();
      try {
        const peer = await openPostgresStore({ schema, client: bunClient(client) });
        const native = await openBloodStore({
          executable,
          backend: "postgres",
          url: postgresUrl(),
          schema,
        });
        try {
          const increment = (store: typeof peer) =>
            store.transaction(async (tx) => {
              const epoch = (await tx.fenceEpoch("shared")) ?? 0;
              await tx.putFence({ key: "shared", epoch: epoch + 1 });
            });
          await Promise.all([increment(peer), increment(native)]);
          for (const handle of [peer, native]) {
            assert.equal(await handle.transaction((tx) => tx.fenceEpoch("shared")), 2);
          }
        } finally {
          await native.close();
        }
      } finally {
        try {
          await dropSchema(client, schema);
        } finally {
          await client.close();
        }
      }
    });
    const target = postgresTarget({}, (schema) =>
      openBloodStore({ executable, backend: "postgres", url: postgresUrl(), schema }),
    );
    for (const c of storeConformanceCases(target)) test(c.name, c.run);
  });
} else {
  test.skip("Blood interoperability requires RELEMBRA_BLOOD_TEST_BINARY", () => {});
}
