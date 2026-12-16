import { expect } from "bun:test";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { cliTest, ok, refused, sandbox } from "../cli/support.js";
import { forAll } from "./support.js";

cliTest("take leaves incomplete checkpoints and matching malformed revisions intact", async () => {
  const box = sandbox();
  try {
    ok(box, ["init"]);
    const saved = ok(box, ["handoff", "save", "check indexing"]);
    const db = new DatabaseSync(join(box.relembraHome, "handoffs", "active.db"));
    try {
      const read = db.prepare("SELECT revision,body FROM active");
      const write = db.prepare("UPDATE active SET revision=?,body=?");
      const original = JSON.parse(String(read.get()?.["body"]));
      await forAll("handoff-incomplete", 6, (rng) => {
        const damaged = Object.fromEntries(rng.shuffle(Object.entries(original)).slice(1));
        const truncated = saved.revision.slice(0, rng.between(1, 35));
        for (const [revision, body] of [
          [saved.revision, JSON.stringify(damaged)],
          [truncated, JSON.stringify({ ...original, revision: truncated })],
        ] as const) {
          write.run(revision, body);
          refused(box, ["handoff", "take", "--rev", revision], 3, "integrity");
          refused(
            box,
            ["handoff", "save", "--rev", revision, "--agent", "claude", "overwrite"],
            3,
            "integrity",
          );
          expect(read.get()).toEqual({ revision, body });
        }
      });
      write.run(saved.revision, JSON.stringify(original));
      expect(ok(box, ["handoff", "take", "--rev", saved.revision]).state).toBe("claimed");
    } finally {
      db.close();
    }
  } finally {
    box.remove();
  }
});
