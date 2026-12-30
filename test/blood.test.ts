import { describe, test } from "bun:test";
import { dirname } from "node:path";
import { openBloodStore } from "relembra/blood";
import { storeConformanceCases } from "relembra/testing";
import { describePostgres, postgresTarget, postgresUrl } from "./postgres-support.js";
import { sqliteTargetFor } from "./sqlite-support.js";

// Cross-repository acceptance is opt-in. Use the exact release binary and the same
// independent event and raw-byte observers as the built-in adapters.
const executable = process.env["RELEMBRA_BLOOD_TEST_BINARY"];
if (executable) {
  describe("Blood / SQLite", () => {
    const target = sqliteTargetFor((path) =>
      openBloodStore({ executable, backend: "sqlite", home: dirname(path) }),
    );
    for (const c of storeConformanceCases(target)) test(c.name, c.run);
  });
  describePostgres("Blood / PostgreSQL", () => {
    const target = postgresTarget({}, (schema) =>
      openBloodStore({ executable, backend: "postgres", url: postgresUrl(), schema }),
    );
    for (const c of storeConformanceCases(target)) test(c.name, c.run);
  });
}
