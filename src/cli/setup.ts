import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { CliError, usage } from "../workspace/errors.js";

export type SetupAgent = "claude-code" | "codex" | "cursor" | "gemini" | "antigravity" | "opencode";

export const SETUP_AGENTS: readonly SetupAgent[] = [
  "claude-code",
  "codex",
  "cursor",
  "gemini",
  "antigravity",
  "opencode",
];

const TOML_BEGIN = "# relembra:begin";
const TOML_END = "# relembra:end";

export interface SetupAction {
  readonly agent: SetupAgent;
  readonly path: string;
  readonly status:
    | "would-write"
    | "written"
    | "unchanged"
    | "would-remove"
    | "removed"
    | "conflict"
    | "skipped";
  readonly detail: string;
}

export interface SetupOptions {
  readonly cwd: string;
  readonly command: string;
  readonly agents: readonly SetupAgent[];
  readonly apply: boolean;
  readonly uninstall: boolean;
  readonly statusOnly: boolean;
}

function resolveAgentList(raw: readonly string[]): SetupAgent[] {
  if (raw.length === 0) return ["claude-code", "codex"];
  const out: SetupAgent[] = [];
  for (const item of raw) {
    const normalized = item.trim().toLowerCase() as SetupAgent;
    if (!SETUP_AGENTS.includes(normalized)) {
      throw usage(
        "bad-value",
        `unknown setup agent: ${item.slice(0, 40)} (expected one of ${SETUP_AGENTS.join(", ")})`,
      );
    }
    if (!out.includes(normalized)) out.push(normalized);
  }
  return out;
}

function hookCommandString(command: string, statusOnly: boolean): string {
  return statusOnly ? `${command} hook --status-only` : `${command} hook`;
}

function atomicWritePreservingMode(targetPath: string, content: string): void {
  let finalPath = targetPath;
  let mode = 0o600;
  const stat = lstatSync(targetPath, { throwIfNoEntry: false });
  if (stat !== undefined) {
    if (stat.isSymbolicLink()) {
      finalPath = realpathSync(targetPath);
      const realStat = lstatSync(finalPath);
      if (!realStat.isFile()) {
        throw new CliError("store-file", `setup target ${targetPath} does not resolve to a file`);
      }
      mode = Number(realStat.mode) & 0o777;
    } else if (!stat.isFile()) {
      throw new CliError("store-file", `setup target ${targetPath} is not a regular file`);
    } else {
      mode = Number(stat.mode) & 0o777;
    }
  } else {
    mkdirSync(dirname(finalPath), { recursive: true });
  }
  const tmp = `${finalPath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  writeFileSync(tmp, content, { flag: "wx", mode });
  try {
    chmodSync(tmp, mode);
    renameSync(tmp, finalPath);
  } catch (error) {
    try {
      unlinkSync(tmp);
    } catch {
      // ignore cleanup failure
    }
    throw error;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseExistingJson(filePath: string): {
  exists: boolean;
  raw: string;
  data: Record<string, unknown>;
} {
  if (!existsSync(filePath)) return { exists: false, raw: "", data: {} };
  const raw = readFileSync(filePath, "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw usage("bad-value", `refusing to modify unparseable JSON file: ${filePath}`);
  }
  if (!isPlainObject(parsed)) {
    throw usage("bad-value", `refusing to modify non-object JSON file: ${filePath}`);
  }
  return { exists: true, raw, data: parsed };
}

function matchesOwnedServer(entry: unknown, command: string): boolean {
  if (!isPlainObject(entry) || Object.keys(entry).length !== 2) return false;
  const args = entry["args"];
  return (
    entry["command"] === command && Array.isArray(args) && args.length === 1 && args[0] === "mcp"
  );
}

function matchesOwnedOpenCodeServer(entry: unknown, command: string): boolean {
  if (!isPlainObject(entry) || Object.keys(entry).length !== 2) return false;
  const cmd = entry["command"];
  return (
    entry["type"] === "local" &&
    Array.isArray(cmd) &&
    cmd.length === 2 &&
    cmd[0] === command &&
    cmd[1] === "mcp"
  );
}

function matchesOwnedHookGroup(entry: unknown, command: string): boolean {
  if (!isPlainObject(entry) || Object.keys(entry).length !== 1) return false;
  const hooks = entry["hooks"];
  if (!Array.isArray(hooks) || hooks.length !== 1) return false;
  const first = hooks[0];
  if (!isPlainObject(first) || Object.keys(first).length !== 2 || first["type"] !== "command") {
    return false;
  }
  const cmd = first["command"];
  return (
    typeof cmd === "string" &&
    (cmd === `${command} hook` || cmd === `${command} hook --status-only`)
  );
}

function referencesRelembraHook(entry: unknown, command: string): boolean {
  if (!isPlainObject(entry)) return false;
  const hooks = entry["hooks"];
  if (!Array.isArray(hooks)) return false;
  const prefix = `${command} hook`;
  return hooks.some((h) => {
    if (!isPlainObject(h)) return false;
    const cmd = h["command"];
    return (
      typeof cmd === "string" &&
      (cmd === prefix || cmd === `${prefix} --status-only` || cmd.startsWith(`${prefix} `))
    );
  });
}

function applyJsonConfig(
  agent: SetupAgent,
  filePath: string,
  command: string,
  options: {
    apply: boolean;
    uninstall: boolean;
    includeHook: boolean;
    statusOnly: boolean;
    mcpKey?: "mcpServers" | "mcp";
  },
): SetupAction {
  const { exists, raw, data } = parseExistingJson(filePath);
  const mcpKey = options.mcpKey ?? "mcpServers";
  const next = structuredClone(data);
  const desiredServer =
    mcpKey === "mcp" ? { type: "local", command: [command, "mcp"] } : { command, args: ["mcp"] };
  const hookCmd = `${hookCommandString(command, options.statusOnly)}`;
  const desiredHookGroup = {
    hooks: [{ type: "command", command: hookCmd }],
  };

  if (options.uninstall) {
    if (!exists) return { agent, path: filePath, status: "skipped", detail: "file does not exist" };
    let changed = false;
    const conflicts: string[] = [];

    const servers = next[mcpKey];
    if (isPlainObject(servers) && Object.hasOwn(servers, "relembra")) {
      const entry = servers["relembra"];
      const owned =
        mcpKey === "mcp"
          ? matchesOwnedOpenCodeServer(entry, command)
          : matchesOwnedServer(entry, command);
      if (owned) {
        delete servers["relembra"];
        if (Object.keys(servers).length === 0) delete next[mcpKey];
        changed = true;
      } else {
        conflicts.push(`${mcpKey}.relembra was modified by user or points to another binary`);
      }
    }

    if (
      options.includeHook &&
      isPlainObject(next["hooks"]) &&
      Array.isArray(next["hooks"]["SessionStart"])
    ) {
      const list = next["hooks"]["SessionStart"] as unknown[];
      const kept = list.filter((entry) => !matchesOwnedHookGroup(entry, command));
      if (kept.length !== list.length) {
        changed = true;
        if (kept.length === 0) delete next["hooks"]["SessionStart"];
        else next["hooks"]["SessionStart"] = kept;
        if (Object.keys(next["hooks"]).length === 0) delete next["hooks"];
      }
      if (kept.some((entry) => referencesRelembraHook(entry, command))) {
        conflicts.push("hooks.SessionStart relembra entry was modified by user");
      }
    }

    if (conflicts.length > 0 && !changed) {
      return { agent, path: filePath, status: "conflict", detail: conflicts.join("; ") };
    }
    if (!changed) {
      return { agent, path: filePath, status: "unchanged", detail: "no relembra entry found" };
    }
    const serialized = `${JSON.stringify(next, null, 2)}\n`;
    if (options.apply) atomicWritePreservingMode(filePath, serialized);
    const conflictNote = conflicts.length > 0 ? ` (kept modified: ${conflicts.join("; ")})` : "";
    return {
      agent,
      path: filePath,
      status: options.apply ? "removed" : "would-remove",
      detail: `removed owned relembra entries${conflictNote}`,
    };
  }

  let changed = false;
  const currentServers = isPlainObject(next[mcpKey]) ? next[mcpKey] : {};
  if (Object.hasOwn(currentServers, "relembra")) {
    const existing = currentServers["relembra"];
    if (JSON.stringify(existing) !== JSON.stringify(desiredServer)) {
      const owned =
        mcpKey === "mcp"
          ? matchesOwnedOpenCodeServer(existing, command)
          : matchesOwnedServer(existing, command);
      if (!owned) {
        return {
          agent,
          path: filePath,
          status: "conflict",
          detail: `existing ${mcpKey}.relembra entry is customized; leaving untouched`,
        };
      }
      currentServers["relembra"] = desiredServer;
      changed = true;
    }
  } else {
    currentServers["relembra"] = desiredServer;
    changed = true;
  }
  next[mcpKey] = currentServers;

  if (options.includeHook) {
    const hooksObj = isPlainObject(next["hooks"]) ? next["hooks"] : {};
    const list = Array.isArray(hooksObj["SessionStart"]) ? [...hooksObj["SessionStart"]] : [];
    const existingIdx = list.findIndex((entry) => matchesOwnedHookGroup(entry, command));
    if (existingIdx >= 0) {
      if (JSON.stringify(list[existingIdx]) !== JSON.stringify(desiredHookGroup)) {
        list[existingIdx] = desiredHookGroup;
        changed = true;
      }
    } else {
      if (list.some((entry) => referencesRelembraHook(entry, command))) {
        return {
          agent,
          path: filePath,
          status: "conflict",
          detail: "existing SessionStart hook for relembra is customized; leaving untouched",
        };
      }
      list.push(desiredHookGroup);
      changed = true;
    }
    hooksObj["SessionStart"] = list;
    next["hooks"] = hooksObj;
  }

  if (!changed && exists) {
    return { agent, path: filePath, status: "unchanged", detail: "already configured" };
  }
  const serialized = `${JSON.stringify(next, null, 2)}\n`;
  if (exists && serialized === raw) {
    return { agent, path: filePath, status: "unchanged", detail: "already configured" };
  }
  if (options.apply) atomicWritePreservingMode(filePath, serialized);
  return {
    agent,
    path: filePath,
    status: options.apply ? "written" : "would-write",
    detail: options.includeHook
      ? `configured ${mcpKey}.relembra and SessionStart hook`
      : `configured ${mcpKey}.relembra`,
  };
}

function renderCodexBlock(command: string): string {
  return [
    TOML_BEGIN,
    "[mcp_servers.relembra]",
    `command = ${JSON.stringify(command)}`,
    'args = ["mcp"]',
    TOML_END,
    "",
  ].join("\n");
}

function applyCodexToml(
  filePath: string,
  command: string,
  options: { apply: boolean; uninstall: boolean },
): SetupAction {
  const exists = existsSync(filePath);
  const raw = exists ? readFileSync(filePath, "utf8") : "";
  const beginIdx = raw.indexOf(TOML_BEGIN);
  const endIdx = raw.indexOf(TOML_END);
  if (beginIdx >= 0 !== endIdx >= 0 || (beginIdx >= 0 && endIdx < beginIdx)) {
    return {
      agent: "codex",
      path: filePath,
      status: "conflict",
      detail: "malformed relembra markers in config.toml; leaving untouched",
    };
  }
  const block = renderCodexBlock(command);

  if (options.uninstall) {
    if (!exists || beginIdx < 0) {
      return {
        agent: "codex",
        path: filePath,
        status: exists ? "unchanged" : "skipped",
        detail: exists ? "no managed relembra block found" : "file does not exist",
      };
    }
    const afterEnd = raw.indexOf("\n", endIdx);
    const sliceEnd = afterEnd < 0 ? raw.length : afterEnd + 1;
    const existingBlock = raw.slice(beginIdx, sliceEnd);
    const normalizedExisting = existingBlock.endsWith("\n") ? existingBlock : `${existingBlock}\n`;
    if (normalizedExisting !== block) {
      return {
        agent: "codex",
        path: filePath,
        status: "conflict",
        detail: "managed relembra block was modified; leaving untouched",
      };
    }
    const stripped = `${raw.slice(0, beginIdx)}${raw.slice(sliceEnd)}`.replace(/\n{3,}/g, "\n\n");
    if (options.apply) atomicWritePreservingMode(filePath, stripped);
    return {
      agent: "codex",
      path: filePath,
      status: options.apply ? "removed" : "would-remove",
      detail: "removed managed relembra block",
    };
  }

  if (beginIdx < 0 && /^\[mcp_servers\.relembra\]/m.test(raw)) {
    return {
      agent: "codex",
      path: filePath,
      status: "conflict",
      detail: "unmanaged [mcp_servers.relembra] table already exists; leaving untouched",
    };
  }
  if (beginIdx >= 0) {
    const afterEnd = raw.indexOf("\n", endIdx);
    const sliceEnd = afterEnd < 0 ? raw.length : afterEnd + 1;
    const existingBlock = raw.slice(beginIdx, sliceEnd);
    const normalizedExisting = existingBlock.endsWith("\n") ? existingBlock : `${existingBlock}\n`;
    if (normalizedExisting !== block) {
      return {
        agent: "codex",
        path: filePath,
        status: "conflict",
        detail: "managed relembra block was modified; leaving untouched",
      };
    }
    return { agent: "codex", path: filePath, status: "unchanged", detail: "already configured" };
  }
  const sep = raw === "" || raw.endsWith("\n\n") ? "" : raw.endsWith("\n") ? "\n" : "\n\n";
  const next = `${raw}${sep}${block}`;
  if (options.apply) atomicWritePreservingMode(filePath, next);
  return {
    agent: "codex",
    path: filePath,
    status: options.apply ? "written" : "would-write",
    detail: "configured [mcp_servers.relembra]",
  };
}

/** Plans or applies ownership-aware, lossless agent config setup under `cwd`. */
export function runSetup(rawOptions: {
  cwd: string;
  command: string;
  agents: readonly string[];
  apply: boolean;
  uninstall: boolean;
  statusOnly: boolean;
}): {
  readonly mode: "dry-run" | "apply";
  readonly uninstall: boolean;
  readonly actions: readonly SetupAction[];
} {
  const agents = resolveAgentList(rawOptions.agents);
  const root = resolve(rawOptions.cwd);
  const opts = {
    apply: rawOptions.apply,
    uninstall: rawOptions.uninstall,
    statusOnly: rawOptions.statusOnly,
  };
  const actions: SetupAction[] = [];

  for (const agent of agents) {
    switch (agent) {
      case "claude-code":
        actions.push(
          applyJsonConfig(agent, join(root, ".claude", "settings.json"), rawOptions.command, {
            ...opts,
            includeHook: true,
          }),
        );
        break;
      case "codex":
        actions.push(applyCodexToml(join(root, ".codex", "config.toml"), rawOptions.command, opts));
        break;
      case "cursor":
        actions.push(
          applyJsonConfig(agent, join(root, ".cursor", "mcp.json"), rawOptions.command, {
            ...opts,
            includeHook: false,
          }),
        );
        break;
      case "gemini":
        actions.push(
          applyJsonConfig(agent, join(root, ".gemini", "settings.json"), rawOptions.command, {
            ...opts,
            includeHook: true,
          }),
        );
        break;
      case "antigravity":
        actions.push(
          applyJsonConfig(agent, join(root, ".antigravity", "mcp.json"), rawOptions.command, {
            ...opts,
            includeHook: false,
          }),
        );
        break;
      case "opencode":
        actions.push(
          applyJsonConfig(agent, join(root, "opencode.json"), rawOptions.command, {
            ...opts,
            includeHook: false,
            mcpKey: "mcp",
          }),
        );
        break;
    }
  }

  return {
    mode: rawOptions.apply ? "apply" : "dry-run",
    uninstall: rawOptions.uninstall,
    actions,
  };
}
