/**
 * `migrate` through a host client that answers every statement with no rows: the fake client
 * `scripts/pack-smoke-consumer.js` hands the installed package, which is how a host without a
 * driver may drive the store. "No rows" is an unknown answer, never evidence of a foreign schema:
 * the ownership check refuses only on a conclusive one. Checked here, without Postgres, because
 * the pack smoke builds and installs a tarball, so a regression reaches the gate late.
 */
import { describe, expect, test } from "bun:test";
import type { SqlClient } from "../src/postgres/client.js";
import { MIGRATIONS, migrate } from "../src/postgres/migrations.js";

describe("migrate with a client that answers no rows", () => {
  test("creates the schema and applies every migration instead of refusing it", async () => {
    const statements: string[] = [];
    const answer = <Row>(text: string): Promise<readonly Row[]> => {
      statements.push(text);
      return Promise.resolve([]);
    };
    const client: SqlClient = {
      query: (text) => answer(text),
      transaction: (work) => work({ query: (text) => answer(text) }),
    };

    await migrate(client, "smoke", 5_000);

    // Positive control: it got past the ownership checks and wrote the whole schema.
    expect(
      statements.some((text) =>
        text.startsWith('CREATE TABLE IF NOT EXISTS "smoke".schema_version'),
      ),
    ).toBe(true);
    expect(
      statements.filter((text) => text.startsWith('INSERT INTO "smoke".schema_version')).length,
    ).toBe(MIGRATIONS.length);
  });
});
