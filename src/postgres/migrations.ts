import { SchemaTooNewError } from "../errors.js";
import type { SqlClient, SqlQuery } from "./client.js";

/**
 * The Postgres schema, or a table, sequence or view in it, is owned by a role `current_user` is
 * not a member of. Refused before any write so another database role cannot pre-create a schema
 * and read, tamper with or drop this store's tables.
 */
export class SchemaOwnershipError extends Error {
  override readonly name = "SchemaOwnershipError";
  readonly schema: string;
  constructor(schema: string) {
    super(
      `store schema "${schema}" or a relation in it is owned by a role the connecting user is not a member of`,
    );
    this.schema = schema;
  }
}

/**
 * One forward-only schema step: statements run one at a time (a host's driver may not accept
 * several in one query), each given the store's quoted schema identifier. Versions start at 1 and
 * increase by 1.
 */
export interface Migration {
  readonly version: number;
  readonly statements: (schema: string) => readonly string[];
}

/**
 * Version 1 is SQLite's version 4, the first Postgres schema: the event log, the derived view,
 * tombstones, op records, fences, the erasure outbox, import checkpoints, ticket 19's term index,
 * and the store-lock row every mutation takes first (IMPLEMENTATION-PLAN §4.4). Version 2 is
 * SQLite's 5, version 3 SQLite's 6. Version 4 widens only the Postgres revision column.
 */
export const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    statements: (s) => [
      `CREATE TABLE ${s}.store_lock (id integer PRIMARY KEY CHECK (id = 1))`,
      `INSERT INTO ${s}.store_lock (id) VALUES (1)`,
      `CREATE TABLE ${s}.events (
        seq bigint PRIMARY KEY,
        kind text NOT NULL,
        memory_id text NOT NULL,
        scope text NOT NULL,
        body text NOT NULL
      )`,
      `CREATE INDEX events_by_memory ON ${s}.events (memory_id)`,
      `CREATE INDEX events_by_scope ON ${s}.events (scope, seq)`,
      `CREATE TABLE ${s}.memories (
        position bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        id text NOT NULL UNIQUE,
        scope text NOT NULL,
        seq bigint NOT NULL,
        pinned boolean NOT NULL,
        noted_at bigint NOT NULL,
        revision_number integer NOT NULL,
        text text NOT NULL,
        revised_at bigint NOT NULL,
        provenance text NOT NULL,
        status text NOT NULL CHECK (status IN ('live', 'retracted', 'superseded')),
        superseded_by text,
        sources text
      )`,
      `CREATE INDEX memories_by_scope ON ${s}.memories (scope, position)`,
      `CREATE TABLE ${s}.tombstones (
        id text PRIMARY KEY,
        scope text NOT NULL,
        seq bigint NOT NULL
      )`,
      `CREATE TABLE ${s}.ops (
        principal_id text NOT NULL,
        op_id text NOT NULL,
        fingerprint text,
        memory_id text NOT NULL,
        at bigint NOT NULL,
        seq bigint NOT NULL,
        PRIMARY KEY (principal_id, op_id)
      )`,
      `CREATE INDEX ops_by_memory ON ${s}.ops (memory_id)`,
      `CREATE TABLE ${s}.fences (
        key text PRIMARY KEY,
        epoch bigint NOT NULL
      )`,
      `CREATE TABLE ${s}.erasure_outbox (
        seq bigint PRIMARY KEY,
        memory_id text NOT NULL,
        carriers text NOT NULL
      )`,
      `CREATE TABLE ${s}.import_checkpoints (
        source text PRIMARY KEY,
        bytes bigint NOT NULL,
        width integer NOT NULL
      )`,
      `CREATE TABLE ${s}.term_scopes (
        scope text PRIMARY KEY,
        memories bigint NOT NULL,
        length_all bigint NOT NULL,
        length_kept bigint NOT NULL
      )`,
      `CREATE TABLE ${s}.term_docs (
        position bigint PRIMARY KEY,
        memory_id text NOT NULL,
        scope text NOT NULL,
        seq bigint NOT NULL,
        length_all integer NOT NULL,
        length_kept integer NOT NULL
      )`,
      `CREATE TABLE ${s}.term_postings (
        scope text NOT NULL,
        form smallint NOT NULL,
        term text NOT NULL,
        position bigint NOT NULL,
        count_all integer NOT NULL,
        count_kept integer NOT NULL,
        PRIMARY KEY (scope, form, term, position)
      )`,
      `CREATE INDEX term_postings_by_position ON ${s}.term_postings (position)`,
    ],
  },
  {
    // SQLite's version 5 (ticket 17): a promoted copy's origin, read by `derived` so redaction
    // reaches the copy. Each index matches one arm of `derived`'s OR (src/postgres/queries.ts):
    // with only one, the planner cannot combine them and scans the table.
    version: 2,
    statements: (s) => [
      `ALTER TABLE ${s}.memories ADD COLUMN origin text`,
      `CREATE INDEX memories_by_origin ON ${s}.memories (((origin::jsonb) ->> 'memoryId'))
        WHERE origin IS NOT NULL`,
      `CREATE INDEX memories_by_sources ON ${s}.memories
        USING gin ((sources::jsonb) jsonb_path_ops) WHERE sources IS NOT NULL`,
    ],
  },
  {
    // SQLite's version 6 (ticket 16): which carriers received which memories (ids only), and each
    // carrier's outcome per outbox row.
    version: 3,
    statements: (s) => [
      `CREATE TABLE ${s}.exposures (
        carrier_id text NOT NULL,
        memory_id text NOT NULL,
        carrier_kind text NOT NULL,
        first_seen bigint NOT NULL,
        PRIMARY KEY (carrier_id, memory_id)
      )`,
      `CREATE INDEX exposures_by_memory ON ${s}.exposures (memory_id)`,
      `CREATE TABLE ${s}.erasure_deliveries (
        seq bigint NOT NULL,
        carrier_id text NOT NULL,
        status text NOT NULL CHECK (status IN ('acknowledged', 'unsupported')),
        settled_at bigint NOT NULL,
        PRIMARY KEY (seq, carrier_id)
      )`,
      `CREATE TABLE ${s}.erasure_pending (
        seq bigint NOT NULL,
        carrier_id text NOT NULL,
        carrier_kind text NOT NULL,
        PRIMARY KEY (seq, carrier_id)
      )`,
      `INSERT INTO ${s}.erasure_pending (seq, carrier_id, carrier_kind)
        SELECT o.seq, c.value ->> 'id', c.value ->> 'kind'
        FROM ${s}.erasure_outbox AS o, pg_catalog.jsonb_array_elements(o.carriers::jsonb) AS c(value)`,
    ],
  },
  {
    version: 4,
    statements: (s) => [`ALTER TABLE ${s}.memories ALTER COLUMN revision_number TYPE bigint`],
  },
];

/** Explicit phases of `migrate()`, matching docs/specs/formal/PostgresMigration.tla. */
type MigrationPhase = "preflight" | "acquiring_lock" | "preparing_schema" | "applying" | "done";

/**
 * Brings `schema` up to the last migration (IMPLEMENTATION-PLAN §4.5). A schema newer than
 * `migrations` is refused before anything is written. Otherwise one transaction takes migration
 * ownership (a transaction-level advisory lock on the schema's name), creates the schema and the
 * version table if missing, rereads the version, and applies every pending migration with its
 * version row, so a failure leaves the schema as it was and concurrent openers apply each step
 * once.
 */
export async function migrate(
  client: SqlClient,
  schema: string,
  lockTimeoutMs: number,
  migrations: readonly Migration[] = MIGRATIONS,
): Promise<void> {
  migrations.forEach((migration, index) => {
    if (migration.version !== index + 1) throw new Error("migration versions must be 1, 2, 3, …");
  });
  const latest = migrations.length;
  if ((await preflightMigration(client, schema, latest)) === "done") return;

  const s = quoted(schema);
  await client.transaction(async (q) => {
    let phase: Exclude<MigrationPhase, "preflight"> = "acquiring_lock";
    let current = 0;
    while (phase !== "done") {
      switch (phase) {
        case "acquiring_lock":
          // READ COMMITTED whatever the client's default, so the reread after the lock sees a migration
          // another opener committed while this one waited. Pin search_path to pg_catalog before
          // pg_temp so neither user schemas nor pg_temp can hijack operators, types, or functions.
          await q.query("SET TRANSACTION ISOLATION LEVEL READ COMMITTED");
          await q.query("SET LOCAL search_path = pg_catalog, pg_temp");
          await q.query(`SET LOCAL lock_timeout = '${lockTimeoutMs}ms'`);
          await q.query(
            "SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended($1::text, 0::bigint))",
            [`relembra migrate ${schema}`],
          );
          phase = "preparing_schema";
          break;
        case "preparing_schema":
          // Taking an advisory lock does not make the backend read catalog invalidations, so a pooled
          // connection that had already looked the schema up still holds it as absent, and its CREATE
          // SCHEMA IF NOT EXISTS collides with the one it waited for (23505). A relation lock does read them.
          await q.query("LOCK TABLE pg_catalog.pg_namespace IN ACCESS SHARE MODE");
          await q.query(`CREATE SCHEMA IF NOT EXISTS ${s}`);
          // Re-check inside the migration lock before creating or altering any table: another role may
          // have pre-created the schema (with USAGE+CREATE) or populated tables in it.
          await checkSchemaOwnership(q, schema);
          await q.query(
            `CREATE TABLE IF NOT EXISTS ${s}.schema_version (version integer PRIMARY KEY, applied_at bigint NOT NULL)`,
          );
          // Another opener may have migrated between the first read and the lock.
          current = checked(await lockedSchemaVersion(q, schema), latest);
          phase = current < latest ? "applying" : "done";
          break;
        case "applying":
          await applyPendingMigrations(q, s, current, migrations);
          phase = "done";
          break;
      }
    }
  });
}

async function applyPendingMigrations(
  q: SqlQuery,
  s: string,
  current: number,
  migrations: readonly Migration[],
): Promise<void> {
  // Serialize upgrade backfills (such as v2->v3 erasure_pending) against any in-flight store
  // transaction; rolling upgrades from already-open older handles remain out of scope.
  if (current >= 1) {
    await q.query(`SELECT id FROM ${s}.store_lock WHERE id = 1 FOR UPDATE`);
  }
  for (const migration of migrations.slice(current)) {
    for (const statement of migration.statements(s)) await q.query(statement);
    await q.query(
      `INSERT INTO ${s}.schema_version (version, applied_at)
       VALUES ($1::integer, pg_catalog.floor(extract(epoch FROM pg_catalog.clock_timestamp()) OPERATOR(pg_catalog.*) 1000::numeric)::bigint)`,
      [migration.version],
    );
  }
}

async function preflightMigration(
  client: SqlClient,
  schema: string,
  latest: number,
): Promise<Extract<MigrationPhase, "acquiring_lock" | "done">> {
  // Preflight stays strictly SELECT-only (no BEGIN/SET, never touching a newer schema). Every
  // table, type, function, and operator in checkSchemaOwnership() and schemaVersion() is explicitly
  // pg_catalog-qualified so even a caller search_path placing a writable schema before pg_catalog
  // cannot intercept preflight resolution.
  if (await checkSchemaOwnership(client, schema)) {
    if (checked(await schemaVersion(client, schema), latest) === latest) {
      if (!(await checkSchemaOwnership(client, schema))) throw new SchemaOwnershipError(schema);
      return "done";
    }
  }
  return "acquiring_lock";
}

/**
 * Returns whether `schema` exists, throwing `SchemaOwnershipError` if the namespace or any
 * relation in it (table, partitioned table, sequence, view, materialized view, foreign table) is
 * owned by a role `current_user` is not a member of. Queries only `pg_catalog` in one atomic
 * snapshot so a foreign view or foreign table inside `schema` can never execute before refusal; a
 * stub client returning no rows returns `false`.
 */
export async function checkSchemaOwnership(client: SqlQuery, schema: string): Promise<boolean> {
  const [row] = await client.query<{
    exists: boolean;
    schema_ok: boolean;
    foreign_relation: boolean;
  }>(
    `SELECT
       EXISTS (
         SELECT 1 FROM pg_catalog.pg_namespace n
         WHERE n.nspname OPERATOR(pg_catalog.=) $1::pg_catalog.text
       ) AS exists,
       EXISTS (
         SELECT 1 FROM pg_catalog.pg_namespace n
         WHERE n.nspname OPERATOR(pg_catalog.=) $1::pg_catalog.text
           AND pg_catalog.pg_has_role(current_user, n.nspowner, 'MEMBER'::pg_catalog.text)
       ) AS schema_ok,
       EXISTS (
         SELECT 1 FROM pg_catalog.pg_class c
         JOIN pg_catalog.pg_namespace n ON n.oid OPERATOR(pg_catalog.=) c.relnamespace
         WHERE n.nspname OPERATOR(pg_catalog.=) $1::pg_catalog.text
           AND c.relkind OPERATOR(pg_catalog.=) ANY (ARRAY['r','p','S','v','m','f']::pg_catalog.char[])
           AND NOT pg_catalog.pg_has_role(current_user, c.relowner, 'MEMBER'::pg_catalog.text)
       ) AS foreign_relation`,
    [schema],
  );
  if (row === undefined || !row.exists) return false;
  if (!row.schema_ok || row.foreign_relation) throw new SchemaOwnershipError(schema);
  return true;
}

async function schemaVersionMeta(
  client: SqlQuery,
  schema: string,
): Promise<{ readonly relkind: string; readonly owned: boolean } | undefined> {
  const [row] = await client.query<{ relkind: string; owned: boolean }>(
    `SELECT c.relkind::pg_catalog.text AS relkind,
            pg_catalog.pg_has_role(current_user, c.relowner, 'MEMBER'::pg_catalog.text) AS owned
     FROM pg_catalog.pg_class c
     JOIN pg_catalog.pg_namespace n ON n.oid OPERATOR(pg_catalog.=) c.relnamespace
     WHERE n.nspname OPERATOR(pg_catalog.=) $1::pg_catalog.text
       AND c.relname OPERATOR(pg_catalog.=) 'schema_version'::pg_catalog.name`,
    [schema],
  );
  return row;
}

/**
 * Reads `schema_version` inside an open transaction after pinning it with `ACCESS SHARE` and
 * re-verifying that it is an ordinary table (`relkind = 'r'`) owned by `current_user` (or a role
 * it is a member of).
 */
async function lockedSchemaVersion(q: SqlQuery, schema: string): Promise<number> {
  const before = await schemaVersionMeta(q, schema);
  if (before === undefined) return 0;
  if (before.relkind !== "r" || !before.owned) throw new SchemaOwnershipError(schema);
  await q.query(`LOCK TABLE ${quoted(schema)}.schema_version IN ACCESS SHARE MODE`);
  const after = await schemaVersionMeta(q, schema);
  if (after === undefined || after.relkind !== "r" || !after.owned) {
    throw new SchemaOwnershipError(schema);
  }
  const [row] = await q.query<{ version: unknown }>(
    `SELECT coalesce(pg_catalog.max(version), 0) AS version FROM ${quoted(schema)}.schema_version`,
  );
  return Number(row?.version ?? 0);
}

/** The highest applied version of `schema`, 0 when it has no version table. */
export async function schemaVersion(client: SqlQuery, schema: string): Promise<number> {
  const rel = await schemaVersionMeta(client, schema);
  if (rel === undefined) return 0;
  if (rel.relkind !== "r" || !rel.owned) throw new SchemaOwnershipError(schema);
  const [row] = await client.query<{ version: unknown }>(
    `SELECT coalesce(pg_catalog.max(version), 0) AS version FROM ${quoted(schema)}.schema_version`,
  );
  return Number(row?.version ?? 0);
}

/** `schema` as a quoted identifier; openPostgresStore admits no name with a `"` in it. */
export function quoted(schema: string): string {
  return `"${schema}"`;
}

function checked(version: number, latest: number): number {
  if (version > latest) throw new SchemaTooNewError(version, latest);
  return version;
}
