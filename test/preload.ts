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

// A filesystem monitor can outlive its temporary repository. Keep the override
// in test subprocesses and preserve any Git settings supplied by the runner.
const configIndex = Number(process.env["GIT_CONFIG_COUNT"] ?? 0);
process.env[`GIT_CONFIG_KEY_${configIndex}`] = "core.fsmonitor";
process.env[`GIT_CONFIG_VALUE_${configIndex}`] = "false";
process.env["GIT_CONFIG_COUNT"] = String(configIndex + 1);

process.once("exit", () => {
  try {
    rmSync(isolatedRoot, { recursive: true, force: true });
  } catch {
    // Best-effort cleanup at process teardown.
  }
});
