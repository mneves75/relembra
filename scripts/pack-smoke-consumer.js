// A consumer of the packed relembra tarball. scripts/pack-smoke.ts copies it into a fresh
// directory outside the repository, next to node_modules/relembra, and runs it there.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createRelembra,
  exportJsonlPage,
  MCP_TOOL_MANIFEST,
  ScopeDeniedError,
  sliceUtf8,
} from "relembra";
import { openBloodStore } from "relembra/blood";
import { createMemoryExtension } from "relembra/pi-durable";
import { openPostgresStore } from "relembra/postgres";
import { openSqliteStore } from "relembra/sqlite";
import { createMemoryStore } from "relembra/testing";

const SCOPE = "smoke/packed";
const principal = { id: "smoke", readable: [SCOPE], writable: [SCOPE], promotable: [] };
const policy = () => principal;
const provenance = { agent: "smoke-agent", harness: "pack-smoke", model: "none", host: "ci" };
const runtime = process.versions.bun ? `bun ${process.versions.bun}` : `node ${process.version}`;

const dir = mkdtempSync(join(tmpdir(), "relembra-smoke-"));
try {
  const path = join(dir, "home", "relembra.db");
  const store = openSqliteStore({ path });
  const relembra = createRelembra({ store, policy });
  const build = await relembra.note(
    {},
    { scope: SCOPE, text: "The packed build runs from dist.", provenance },
  );
  const other = await relembra.note(
    {},
    { scope: SCOPE, text: "Deploys wait for the release branch.", provenance },
  );

  const found = await relembra.find({}, { query: "packed dist", scope: SCOPE });
  assert.deepEqual(
    found.map((result) => result.memory.id),
    [build.id],
  );
  const recalled = await relembra.recall({}, { scope: SCOPE });
  assert.deepEqual(
    recalled.map((memory) => memory.id),
    [other.id, build.id],
  );
  await assert.rejects(relembra.recall({}, { scope: "smoke/elsewhere" }), ScopeDeniedError);
  await store.close();

  // The SQLite file keeps what was written.
  const reopened = openSqliteStore({ path });
  const again = await createRelembra({ store: reopened, policy }).recall({}, { scope: SCOPE });
  assert.deepEqual(
    again.map((memory) => memory.revision.text),
    ["Deploys wait for the release branch.", "The packed build runs from dist."],
  );
  const backedPath = join(dir, "home", "smoke-backup.db");
  await reopened.backup(backedPath);
  const v = await reopened.dataVersion();
  assert.equal(typeof v, "number");
  await reopened.close();

  const executable = process.env.RELEMBRA_BLOOD_TEST_BINARY;
  if (executable !== undefined) {
    const digest = () => createHash("sha256").update(readFileSync(executable)).digest("hex");
    const before = digest();
    const options = { executable, backend: "sqlite", home: join(dir, "home") };
    const native = await openBloodStore(options);
    const snapshot = join(dir, "native.db");
    try {
      const api = createRelembra({ store: native, policy });
      assert.equal((await api.find({}, { scope: SCOPE, query: "packed" }))[0].memory.id, build.id);
      const note = {
        scope: SCOPE,
        text: "A commit from native storage.",
        provenance,
        opId: "packed",
      };
      const saved = await api.note({}, note);
      assert.equal((await api.note({}, note)).id, saved.id);
      const reader = await openBloodStore({ ...options, readOnly: true });
      try {
        assert.equal((await reader.getMemory(saved.id)).revision.text, note.text);
        await assert.rejects(
          reader.transaction((tx) => tx.putMemory(saved)),
          { code: "read-only" },
        );
      } finally {
        await reader.close();
      }
      await native.backup(snapshot);
      if (process.platform !== "win32") assert.equal(statSync(snapshot).mode & 0o777, 0o600);
      await assert.rejects(native.backup(snapshot), { code: "EEXIST" });
      // Raw Store rows can hold Unicode separators even though the public
      // note guard accepts only one line. They are data inside a JSON frame.
      const text = "first\u2028second\u2029third";
      await native.transaction((tx) =>
        tx.putMemory({ ...saved, revision: { ...saved.revision, text } }),
      );
      assert.equal((await native.getMemory(saved.id)).revision.text, text);
    } finally {
      await native.close();
    }
    const copy = openSqliteStore({ path: snapshot });
    try {
      const items = await copy.recall({ scopes: [SCOPE], limit: 3 });
      assert.equal(items[0].revision.text, "A commit from native storage.");
      assert.equal(items.length, 3);
    } finally {
      await copy.close();
    }
    assert.equal(digest(), before);
    console.log(`Blood SQLite passed on ${runtime} (read-only, backup, Unicode), sha256 ${before}`);
  }

  const backed = openSqliteStore({ path: backedPath });
  try {
    const paged = await exportJsonlPage(
      backed,
      { id: "smoke", readable: [SCOPE], writable: [], promotable: [], owned: [SCOPE] },
      { limit: 1 },
    );
    assert.equal(paged.hasMore, true);
    assert.ok(paged.nextCursor?.startsWith("rlmc1_"));
  } finally {
    await backed.close();
  }
  assert.equal(sliceUtf8("Olá 😀", { maxBytes: 4 }).text, "Olá");
  assert.equal(MCP_TOOL_MANIFEST.length, 5);

  // relembra/testing: the in-memory store behind the same API.
  const memory = createRelembra({ store: createMemoryStore(), policy });
  const noted = await memory.note({}, { scope: SCOPE, text: "In memory.", provenance });
  assert.deepEqual(
    (await memory.recall({}, { scope: SCOPE })).map((m) => m.id),
    [noted.id],
  );

  // relembra/postgres: loads without a driver and drives the host's client. This fake client
  // answers every statement with no rows, enough to open a new schema and read one fence.
  const statements = [];
  const fake = {
    query: async (text) => {
      statements.push(text);
      return [];
    },
  };
  const client = { ...fake, transaction: (work) => work(fake) };
  const postgres = await openPostgresStore({ client, schema: "smoke" });
  statements.length = 0;
  assert.equal(await postgres.transaction((tx) => tx.fenceEpoch("smoke")), undefined);
  assert.equal(statements[0], "SET TRANSACTION ISOLATION LEVEL READ COMMITTED");
  assert.equal(statements[1], "SET LOCAL search_path = pg_catalog, pg_temp");
  assert.match(statements[3], /^SELECT id FROM "smoke"\.store_lock WHERE id = 1 FOR UPDATE$/);

  // relembra/pi-durable loads without its optional peer installed: it imports pi-durable's types only.
  assert.throws(() => import.meta.resolve("@earendil-works/pi-durable"));
  const extension = createMemoryExtension({
    relembra: memory,
    hostNamespace: "smoke/journal",
    resolve: () => ({ context: {}, scope: SCOPE, provenance }),
  });
  assert.deepEqual(
    extension.tools.map((tool) => tool.name),
    ["memory_note", "memory_find", "memory_brief"],
  );

  console.log(
    `pack smoke passed on ${runtime}: note, find, recall, the pi-durable extension and the postgres store from the installed tarball`,
  );
} finally {
  rmSync(dir, { recursive: true, force: true });
}
