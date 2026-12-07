/**
 * Unconditional test harness preload: guarantees no test can accidentally touch the developer's
 * real ~/.relembra database even if it omits an explicit temporary RELEMBRA_HOME.
 */
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const isolatedRoot = mkdtempSync(join(tmpdir(), "relembra-test-home-"));
if (process.platform !== "win32") chmodSync(isolatedRoot, 0o700);
process.env["RELEMBRA_HOME"] = join(isolatedRoot, "home");

process.once("exit", () => {
  try {
    rmSync(isolatedRoot, { recursive: true, force: true });
  } catch {
    // Best-effort cleanup at process teardown.
  }
});
