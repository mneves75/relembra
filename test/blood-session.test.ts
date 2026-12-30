import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { openBloodStore } from "relembra/blood";
import { tempDir } from "./sqlite-support.js";

// A real pipe peer that can disappear after accepting COMMIT. A positive
// control distinguishes a lost reply from an executable that never started.
const pipeTest = test.skipIf(process.platform === "win32");
pipeTest("closing a failed native handle preserves the uncertain commit outcome", async () => {
  const dir = tempDir();
  const executable = join(dir.path, "peer");
  try {
    writeFileSync(
      executable,
      `#!/bin/sh
echo '{"ok":true,"data":{"protocol":1,"runtime":"fixture"}}'
while IFS= read -r line; do
  case "$line" in
    *'"op":"commit"'*) case "$RELEMBRA_HOME" in */lost) exit 0 ;; esac ;;
  esac
  echo '{"ok":true,"data":null}'
done
`,
      { mode: 0o700 },
    );
    async function commit(outcome: string) {
      const store = await openBloodStore({
        backend: "sqlite",
        executable,
        home: join(dir.path, outcome),
      });
      try {
        return await store.transaction(async () => "committed");
      } finally {
        await store.close();
      }
    }
    expect(await commit("healthy")).toBe("committed");
    await expect(commit("lost")).rejects.toMatchObject({ code: "commit-unknown" });
  } finally {
    dir.remove();
  }
});
