/**
 * The relembra CLI (docs/CLI.md). Built as a Bun AOT binary by build/cli.ts.
 *
 * Policy, the single-user trust model: the OS user running the binary is the principal and owns
 * the scope the environment names. It may read, write, pin, retract, redact and supersede there,
 * and it may also read the global scope RELEMBRA_GLOBAL_SCOPE names (docs/CLI.md, Scope).
 * Its trust ceiling is `agent`: owner trust (`--trust owner`, or changing a memory written with
 * owner trust) needs a person at the controlling terminal to type a code (confirm.ts), so a flag
 * from a prompt-injected agent cannot grant it. Any process running as the same user can still
 * open the store directly: the CLI gives scoped organization, not isolation (IMPLEMENTATION-PLAN
 * §3, invariant 2; §4.1; docs/CLI.md, Trust).
 */

import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { hostname } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { formatAuditMarkdown, runAudit } from "../audit.js";
import { ImportError, MemoryNotFoundError, PlanChangedError, StoreBusyError } from "../errors.js";
import { guardText } from "../guard.js";
import { MCP_PROTOCOL_VERSION } from "../mcp-manifest.js";
import {
  LATEST_EVENT_FORMAT,
  type Memory,
  type Principal,
  type StoredMemory,
  TRUSTS,
  type Trust,
} from "../model.js";
import { importOptmem } from "../optmem.js";
import { parseQuery } from "../ranking.js";
import {
  checkMemoryId,
  createRelembra,
  MAX_FIND_LIMIT,
  MAX_SUMMARY_SOURCES,
  type NoteProvenance,
} from "../relembra.js";
import {
  DEFAULT_BUDGET_BYTES,
  escapeText,
  frameBytes,
  identityEgress,
  renderMemory,
} from "../render.js";
import { inspectReadOnlyDatabase, OWNER_MODES } from "../sqlite/database.js";
import { openSqliteStore, openSqliteStoreReadOnly, type SqliteStore } from "../sqlite/index.js";
import { MIGRATIONS, SchemaTooNewError, schemaVersion } from "../sqlite/migrations.js";
import {
  exportJsonlPage,
  type ImportReport,
  importJsonl,
  MAX_EXPORT_PAGE_LIMIT,
  MAX_IMPORT_BYTES,
} from "../transfer.js";
import { RELEMBRA_VERSION } from "../version.js";
import { CliError, toCliError, usage } from "../workspace/errors.js";
import {
  type CliEnv,
  osUser,
  probeGit,
  resolveScope,
  resolveScopes,
  type SessionScopes,
  storePath,
} from "../workspace/scope.js";
import {
  flagValue,
  hasFlag,
  intFlag,
  type Parsed,
  parseArgs,
  parsePositiveInt,
  wantsJson,
} from "./args.js";
import { ENV_VARS, usageText } from "./commands.js";
import { confirmOwner } from "./confirm.js";
import { handoffCommand, handoffHint } from "./handoff.js";
import { AGENT_INSTRUCTIONS_TEXT } from "./instructions.js";
import { serveMcp } from "./mcp.js";
import { CLI_TOOL_MANIFEST } from "./mcp-tools.js";
import { runSetup } from "./setup.js";
import { readStdinText } from "./stdin.js";
import { composeWake } from "./wake.js";

interface Output {
  readonly data: unknown;
  readonly text: string;
}

interface Context {
  readonly parsed: Parsed;
  readonly env: CliEnv;
  readonly cwd: string;
}

/** The documented SessionStart output for Claude Code and Codex hooks (docs/CLI.md, hook). */
interface HookOutput {
  readonly hookSpecificOutput: {
    readonly hookEventName: "SessionStart";
    readonly additionalContext: string;
  };
}

const MAX_RECALL_LIMIT = 100_000;
const MAX_BUDGET = 1_000_000;
const MAX_AGE_DAYS = 36_500;

/** Reads the session's scope and the global one; writes, pins and owns the session's only. */
function principalFor(env: CliEnv, scopes: SessionScopes, trustCeiling: Trust): Principal {
  const scope = scopes.session;
  return {
    id: osUser(env),
    readable: scopes.global === undefined ? [scope] : [scope, scopes.global],
    writable: [scope],
    promotable: [],
    pinnable: [scope],
    owned: [scope],
    trustCeiling,
  };
}

/**
 * Export and import run at agent trust, never raised: an import grants at most agent trust
 * (docs/FORMAT.md), and no confirmation prompt covers the lines of a file. So a replayed
 * retract, supersede or redact that would change an owner memory is refused
 * (`denied:above-ceiling`), as it would be without the owner's confirmation. Export needs
 * ownership only, not trust.
 */
function transferPrincipal(env: CliEnv, scope: string): Principal {
  return principalFor(env, { session: scope }, "agent");
}

const envOr = (value: string | undefined, fallback: string) =>
  value === undefined || value === "" ? fallback : value;

function envProvenance(
  env: CliEnv,
  defaultHarness: string,
  parsed?: Parsed,
): Omit<NoteProvenance, "trust" | "source"> {
  const pick = (flag: string, variable: string | undefined, fallback: string) =>
    (parsed ? flagValue(parsed, flag) : undefined) ?? envOr(variable, fallback);
  return {
    agent: pick("--agent", env.RELEMBRA_AGENT, "unknown"),
    harness: pick("--harness", env.RELEMBRA_HARNESS, defaultHarness),
    model: pick("--model", env.RELEMBRA_MODEL, "unknown"),
    host: hostname() || "unknown",
  };
}

function provenanceFrom(context: Context): NoteProvenance {
  const { parsed, env } = context;
  const trust = flagValue(parsed, "--trust");
  if (trust !== undefined && !TRUSTS.includes(trust as Trust)) {
    throw usage("bad-value", "--trust takes owner, agent or untrusted");
  }
  return {
    ...envProvenance(env, "cli", parsed),
    ...opt("source", flagValue(parsed, "--source")),
    ...(trust === undefined ? {} : { trust: trust as Trust }),
  };
}

const hasOwnerTrust = (memory: StoredMemory): memory is Memory =>
  memory.status !== "redacted" && memory.revision.provenance.trust === "owner";

/**
 * The owner-trust memories a command would change, from the library's plan (redactionPreview):
 * for redact, the memory and every derived summary/copy it erases; for retract and supersede,
 * only when the target is live (and for supersede, not a summary), together with the live
 * derived summaries in its scope (never promoted copies).
 */
function ownersIn(plan: readonly Memory[], mode: "redact" | "retract" | "supersede"): Memory[] {
  const [target, ...derived] = plan;
  if (target === undefined) return [];
  if (mode === "redact") return [target, ...derived].filter(hasOwnerTrust);
  if (target.status !== "live") return [];
  if (mode === "supersede" && target.sources !== undefined) return [];
  const summaries = derived.filter(
    (m) => m.status === "live" && m.scope === target.scope && m.origin === undefined,
  );
  return [target, ...summaries].filter(hasOwnerTrust);
}

/** How many plans a gated command previews before it gives up with plan-changed. */
const PLAN_ATTEMPTS = 3;

/**
 * Runs a gated mutation until the plan it previewed is the plan it applies. Each attempt
 * previews, confirms when it must, and hands the preview to the library as `expect`, which
 * aborts with PlanChangedError when another process changed the plan in between; the next
 * attempt shows the person the new plan. `retry` is true from the second attempt on.
 */
async function untilPlanHolds<T>(attempt: (retry: boolean) => Promise<T>): Promise<T> {
  for (let n = 1; ; n++) {
    try {
      return await attempt(n > 1);
    } catch (error) {
      if (!(error instanceof PlanChangedError) || n === PLAN_ATTEMPTS) throw error;
    }
  }
}

/** Prompt lines naming the owner memories a command would change: three, then a count. */
function changeLines(verb: string, owners: readonly Memory[]): string[] {
  const shown = owners.slice(0, 3).map((memory) => `${verb}: ${renderMemory(memory)}`);
  return owners.length > 3 ? [...shown, `and ${owners.length - 3} more with owner trust`] : shown;
}

const opt = <K extends string, V>(key: K, value: V | undefined) =>
  (value === undefined ? {} : { [key]: value }) as { [P in K]?: V };

const opIdFrom = (parsed: Parsed) => opt("opId", flagValue(parsed, "--op-id"));

const lines = (memories: readonly Memory[]) =>
  memories
    .map((memory) =>
      memory.status === "live"
        ? renderMemory(memory)
        : `[${memory.status}] ${renderMemory(memory)}`,
    )
    .join("\n");

/** Every stored string is escaped like the memory line: provenance and ids are writer-supplied. */
function zoomText(memory: StoredMemory, sources: readonly ZoomSource[]): string {
  const e = escapeText;
  if (memory.status === "redacted") {
    return `id: ${e(memory.id)}\nscope: ${e(memory.scope)}\nstatus: redacted`;
  }
  const p = memory.revision.provenance;
  const out = [
    renderMemory(memory),
    `status: ${memory.status}${memory.supersededBy === undefined ? "" : ` by ${e(memory.supersededBy)}`}`,
    `pinned: ${memory.pinned}`,
    `noted: ${new Date(memory.notedAt).toISOString()}`,
    `trust: ${p.trust}`,
    `agent: ${e(p.agent)}`,
    `harness: ${e(p.harness)}`,
    `model: ${e(p.model)}`,
    `host: ${e(p.host)}`,
  ];
  if (p.source !== undefined) out.push(`source: ${e(p.source)}`);
  out.push(`op: ${e(p.opId)}`);
  if (memory.origin !== undefined) {
    out.push(`origin: ${e(memory.origin.memoryId)}@${memory.origin.revision}`);
  }
  for (const s of sources) {
    out.push(
      `source memory: ${e(s.memoryId)}@${s.revision} ${s.memory === null ? "not visible" : s.memory.status}`,
    );
  }
  return out.join("\n");
}

interface ZoomSource {
  readonly memoryId: string;
  readonly revision: number;
  readonly memory: StoredMemory | null;
}

/**
 * The sources of a summary, each as `zoom` gives it. One this principal may not see is listed with
 * no memory; any other failure (a busy store) is the command's failure.
 */
export async function zoomSources(
  zoom: (memoryId: string) => Promise<StoredMemory>,
  memory: StoredMemory,
): Promise<ZoomSource[]> {
  const sources: ZoomSource[] = [];
  if (memory.status === "redacted") return sources;
  for (const { memoryId, revision } of memory.sources ?? []) {
    const source = await zoom(memoryId).catch((error: unknown) => {
      if (error instanceof MemoryNotFoundError) return null;
      throw error;
    });
    sources.push({ memoryId, revision, memory: source });
  }
  return sources;
}

function shellQuote(path: string): string {
  return /^[A-Za-z0-9_./-]+$/.test(path) ? path : `'${path.replaceAll("'", "'\\''")}'`;
}

/** The SessionStart registration for both harnesses; the same shape in each (docs/CLI.md). */
function hookSnippet(): object {
  return {
    hooks: {
      SessionStart: [
        {
          matcher: "startup|resume|clear|compact|fork",
          hooks: [{ type: "command", command: hookCommand() }],
        },
      ],
    },
  };
}

/**
 * The hook's command line: the binary under `/usr/bin/env -i`, handed only the variables it reads
 * apart from Bun's (an unset one arrives empty, which counts as unset). Bun acts on BUN_OPTIONS,
 * BUN_BE_BUN and its other startup variables before relembra's code runs, so only a launcher that
 * never passes them on can keep the hook from running something else (docs/CLI.md, hook).
 */
function hookCommand(): string {
  const passed = ENV_VARS.filter((name) => !name.startsWith("BUN_"));
  return [
    "/usr/bin/env -i",
    ...passed.map((name) => `${name}="$${name}"`),
    shellQuote(process.execPath),
    "hook",
  ].join(" ");
}

/**
 * Serves MCP over stdin and stdout until stdin ends (src/cli/mcp.ts). The principal is the CLI's,
 * at the agent ceiling for the whole process; provenance comes from the environment, as for note,
 * with harness `mcp` by default. Log lines go to stderr; stdout carries protocol messages only.
 */
async function serveStdio(
  cwd: string,
  env: CliEnv,
  scopes: SessionScopes,
  store: SqliteStore,
): Promise<void> {
  const principal = principalFor(env, scopes, "agent");
  const relembra = createRelembra<null>({ store, policy: () => principal, egress: identityEgress });
  // A write to a closed pipe is reported through the write callback; without listeners on both
  // stdout and stderr, an EPIPE error event would end the process before the store closes.
  process.stdout.on("error", () => {});
  process.stderr.on("error", () => {});
  await serveMcp(
    process.stdin,
    {
      write: (line) =>
        new Promise((resolve, reject) => {
          process.stdout.write(line, (error) => (error ? reject(error) : resolve()));
        }),
      log: (message) => process.stderr.write(`relembra mcp: ${message}\n`),
    },
    {
      relembra,
      workspace: { env, cwd, scope: scopes.session },
      scope: scopes.session,
      ...(scopes.global === undefined ? {} : { globalScope: scopes.global }),
      // One carrier per server process, for both protocol eras: a fresh id per process names it
      // as the carrier of everything it rendered (docs/CLI.md, relembra mcp, Exposure).
      carrier: { id: `mcp:${randomUUID()}`, kind: "mcp" },
      provenance: envProvenance(env, "mcp"),
      syncStore: async () => {
        await store.dataVersion();
      },
    },
  );
}

function wakeBudget(context: Context): number | undefined {
  const flag = intFlag(context.parsed, "--budget", MAX_BUDGET);
  if (flag !== undefined) return flag;
  const raw = context.env.RELEMBRA_WAKE_BUDGET;
  return raw === undefined || raw === ""
    ? undefined
    : parsePositiveInt(raw, "RELEMBRA_WAKE_BUDGET", MAX_BUDGET);
}

/** Every session started through `relembra hook` (docs/CLI.md, relembra hook, Exposure). */
const HOOK_CARRIER = { id: "hook:session-start", kind: "hook" } as const;

const renderOutput = (rendering: {
  text: string;
  memoryIds: readonly string[];
  emptyQueryTerms?: boolean;
}): Output => ({
  data: {
    text: rendering.text,
    memoryIds: rendering.memoryIds,
    ...(rendering.emptyQueryTerms ? { emptyQueryTerms: true } : {}),
  },
  text: rendering.emptyQueryTerms
    ? `${rendering.text}\nnotice: query yielded no searchable terms (distinct from 0 matching memories)`
    : rendering.text,
});

const memoryOut = (memory: Memory): Output => ({ data: { memory }, text: memory.id });
const listOut = (memories: readonly Memory[]): Output => ({
  data: { memories },
  text: lines(memories),
});

async function runStoreCommand(
  context: Context,
  scopes: SessionScopes,
  store: SqliteStore,
  path: string,
): Promise<Output> {
  const { parsed } = context;
  const scope = scopes.session;
  const name = parsed.command.name;
  const [first, second] = parsed.positionals;
  const maxAgeDays = name === "sweep" ? intFlag(parsed, "--max-age-days", MAX_AGE_DAYS) : undefined;
  if (name === "sweep" && maxAgeDays === undefined) {
    throw usage("missing-value", "sweep needs --max-age-days");
  }
  // Raised to owner only after the person at the terminal confirms (requireOwner).
  let ceiling: Trust = "agent";
  const requireOwner = (promptLines: readonly string[]) => {
    confirmOwner(promptLines);
    ceiling = "owner";
  };
  const relembra = createRelembra<null>({
    store,
    policy: () => principalFor(context.env, scopes, ceiling),
    ...(maxAgeDays === undefined ? {} : { retention: [{ scope, maxAgeDays }] }),
  });
  const confirmedText = (
    text: string,
    provenance: NoteProvenance,
    promptLines: readonly string[],
  ) => {
    if (provenance.trust === "owner") {
      guardText(text);
      requireOwner(promptLines);
    }
  };
  const gated = <T>(attempt: (changed: readonly string[]) => Promise<T>) =>
    untilPlanHolds((retry) => {
      ceiling = "agent";
      return attempt(retry ? ["(changed since the last prompt)"] : []);
    });

  const gatedRedaction = async (mode: "retract" | "redact"): Promise<Output> => {
    const memoryId = first as string;
    const result = await gated(async (changed) => {
      const expect = await relembra.redactionPreview(null, { memoryId });
      const owners = ownersIn(expect, mode);
      if (owners.length > 0) requireOwner([...changed, ...changeLines(mode, owners)]);
      return mode === "retract"
        ? relembra.retract(null, { memoryId, expect })
        : relembra.redact(null, { memoryId, expect });
    });
    return mode === "retract"
      ? { data: { memoryId }, text: memoryId }
      : {
          data: result,
          text: redactionText(
            result as { redacted: readonly string[]; derived: readonly string[] },
          ),
        };
  };

  const writeFact = async (
    label: string,
    writeFn: (text: string, provenance: NoteProvenance) => Promise<Memory>,
  ) => {
    const provenance = provenanceFrom(context);
    const text = first ?? (await readStdinText());
    confirmedText(text, provenance, [`${label}: ${text}`]);
    return memoryOut(await writeFn(text, provenance));
  };

  const handlers: Record<string, () => Promise<Output>> = {
    handoff: () => handoffCommand({ env: context.env, cwd: context.cwd, scope }, parsed),
    note: () =>
      writeFact("note", (text, provenance) =>
        relembra.note(null, {
          scope,
          text,
          provenance,
          pinned: hasFlag(parsed, "--pin"),
          ...opIdFrom(parsed),
        }),
      ),
    async find() {
      const query = parsed.positionals.join(" ");
      const results = await relembra.find(null, {
        query,
        ...opt("limit", intFlag(parsed, "--limit", MAX_FIND_LIMIT)),
      });
      const emptyQueryTerms = results.length === 0 && parseQuery(query).terms.length === 0;
      const data = emptyQueryTerms ? { results, emptyQueryTerms: true } : { results };
      const text = emptyQueryTerms
        ? "notice: query yielded no searchable terms (distinct from 0 matching memories)"
        : lines(results.map((r) => r.memory));
      return { data, text };
    },
    recall: async () =>
      listOut(
        await relembra.recall(null, {
          includeRetracted: hasFlag(parsed, "--retracted"),
          ...opt("limit", intFlag(parsed, "--limit", MAX_RECALL_LIMIT)),
        }),
      ),
    wake: async () =>
      renderOutput(await composeWake(relembra, scopes, opt("budgetBytes", wakeBudget(context)))),
    brief: async () =>
      renderOutput(
        await relembra.brief(null, {
          topic: parsed.positionals.join(" "),
          ...opt("budgetBytes", intFlag(parsed, "--budget", MAX_BUDGET)),
        }),
      ),
    zoom: async () => {
      const memoryId = first as string;
      const principal = principalFor(context.env, scopes, ceiling);
      const getById = async (id: string) => {
        checkMemoryId(id);
        if (store.getMemory === undefined) return relembra.zoom(null, { memoryId: id });
        const raw = await store.getMemory(id);
        if (raw === undefined) throw new MemoryNotFoundError();
        const isOwned = (principal.owned ?? []).includes(raw.scope);
        const isReadable = principal.readable.includes(raw.scope);
        if (!isOwned && (!isReadable || raw.status !== "live")) throw new MemoryNotFoundError();
        return raw;
      };
      const memory = await getById(memoryId);
      const sources = await zoomSources(getById, memory);
      return { data: { memory, sources }, text: zoomText(memory, sources) };
    },
    audit: async () => {
      const principal = principalFor(context.env, scopes, "owner");
      const report = await runAudit(store, principal);
      const md = formatAuditMarkdown(report);
      const mdPath = flagValue(parsed, "--md");
      if (mdPath !== undefined) {
        const target = resolve(context.cwd, mdPath);
        const existing = lstatSync(target, { throwIfNoEntry: false });
        if (existing !== undefined && (existing.isSymbolicLink() || !existing.isFile())) {
          throw usage("bad-value", "--md target must be a regular file path, not a symlink");
        }
        writeFileSync(target, `${md}\n`, { encoding: "utf8", mode: 0o600 });
      }
      return { data: report, text: md };
    },
    retract: () => gatedRedaction("retract"),
    redact: () => gatedRedaction("redact"),
    supersede: async () => {
      const memoryId = first as string;
      const provenance = provenanceFrom(context);
      const text = second ?? (await readStdinText());
      return memoryOut(
        await gated(async (changed) => {
          const expect = await relembra.redactionPreview(null, { memoryId });
          const owners = ownersIn(expect, "supersede");
          if (owners.length > 0) {
            guardText(text);
            requireOwner([...changed, ...changeLines("replace", owners), `with: ${text}`]);
          } else confirmedText(text, provenance, [...changed, `replace with: ${text}`]);
          return relembra.supersede(null, {
            memoryId,
            text,
            provenance,
            pinned: hasFlag(parsed, "--pin"),
            expect,
            ...opIdFrom(parsed),
          });
        }),
      );
    },
    pending: async () =>
      listOut(
        await relembra.pending(null, {
          scope,
          ...opt("limit", intFlag(parsed, "--limit", MAX_RECALL_LIMIT)),
        }),
      ),
    summarize: () => {
      const sources = (parsed.flags.get("--of") ?? []).map(parseSource);
      if (sources.length === 0)
        throw usage("missing-value", "summarize needs --of <id>@<revision>");
      if (sources.length > MAX_SUMMARY_SOURCES) {
        throw usage("bad-value", `summarize takes at most ${MAX_SUMMARY_SOURCES} --of sources`);
      }
      return writeFact("summary", (text, provenance) =>
        relembra.submitSummary(null, { scope, sources, text, provenance, ...opIdFrom(parsed) }),
      );
    },
    async sweep() {
      const now = Date.now();
      // Expiring an owner memory changes it too: confirm first, over exactly what sweep(now)
      // redacts (superseded memories and derived summaries included).
      const redaction = await gated(async (changed) => {
        const expect = await relembra.sweepPreview(now);
        const owners = expect.filter(hasOwnerTrust);
        if (owners.length > 0) {
          requireOwner([
            ...changed,
            `sweep: redact every memory first noted more than ${maxAgeDays} days ago`,
            ...changeLines("including", owners),
          ]);
        }
        return relembra.sweep(now, { expect });
      });
      return { data: redaction, text: redactionText(redaction) };
    },
    check: () => check(scope, store, path),
    async export() {
      const after = flagValue(parsed, "--after");
      const limit = intFlag(parsed, "--limit", MAX_EXPORT_PAGE_LIMIT);
      const page = await exportJsonlPage(store, transferPrincipal(context.env, scope), {
        scope,
        ...opt("after", after),
        ...opt("limit", limit),
      });
      const [header, ...events] = page.jsonl
        .split("\n")
        .slice(0, -1)
        .map((l) => JSON.parse(l) as unknown);
      const paged = after !== undefined || limit !== undefined;
      return {
        data: paged
          ? { header, events, nextCursor: page.nextCursor ?? null, hasMore: page.hasMore }
          : { header, events },
        text: page.jsonl,
      };
    },
    async import() {
      const optmem = flagValue(parsed, "--optmem");
      if ((optmem === undefined) === (first === undefined)) {
        throw usage("missing-argument", "import takes a file, or --optmem <dir>, not both");
      }
      const report =
        optmem === undefined
          ? await importJsonl(
              store,
              transferPrincipal(context.env, scope),
              readImportFile(context, first as string),
            )
          : await importFromOptmem(context, scope, store, optmem);
      return { data: report, text: reportText(report) };
    },
    async hook() {
      // The harness puts the wake in a session the CLI cannot name, so every session start shares
      // one carrier: a redaction names it pending, and once every memory a wake carries has been
      // recorded, a session start writes nothing (docs/CLI.md, relembra hook).
      const statusOnly = hasFlag(parsed, "--status-only");
      const hint = handoffHint({ env: context.env, cwd: context.cwd, scope });
      if (statusOnly) {
        const live = await store.liveMemories({
          scopes: scopes.global === undefined ? [scope] : [scope, scopes.global],
        });
        const statusLine = `relembra: ${plural(live.length, "live memory")} in ${scopes.session}${scopes.global === undefined ? "" : ` (+ global ${scopes.global})`}. Call find/brief/wake on demand.`;
        const additionalContext = hint ? `${hint}\n${statusLine}` : statusLine;
        const output: HookOutput = {
          hookSpecificOutput: { hookEventName: "SessionStart", additionalContext },
        };
        return { data: output, text: JSON.stringify(output) };
      }
      const budget = wakeBudget(context) ?? DEFAULT_BUDGET_BYTES;
      const minimum = scopes.global === undefined ? frameBytes("wake") : 2 * frameBytes("wake") + 1;
      const prefix = hint && Buffer.byteLength(hint) + 1 + minimum <= budget ? `${hint}\n` : "";
      const rendering = await composeWake(relembra, scopes, {
        carrier: HOOK_CARRIER,
        budgetBytes: budget - Buffer.byteLength(prefix),
      });
      const additionalContext = prefix + rendering.text;
      const output: HookOutput = {
        hookSpecificOutput: { hookEventName: "SessionStart", additionalContext },
      };
      return { data: output, text: JSON.stringify(output) };
    },
  };

  const handler = handlers[name];
  if (handler === undefined) throw new CliError("internal", `command ${name} has no handler`);
  return handler();
}

/** An export file's text: UTF-8, read whole. Unreadable or not UTF-8 is a usage error. */
function readImportFile(context: Context, path: string): string {
  const bytes = readRegularFile(resolve(context.cwd, path), "the import file");
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw usage("bad-value", "the import file is not UTF-8");
  }
}

/**
 * Imports `<dir>/LOG.txt`, or `<dir>/memory/LOG.txt` (an OptMem home), into the scope. The store
 * is named by the first 16 hex characters of the sha256 of the log directory's real path.
 */
async function importFromOptmem(
  context: Context,
  scope: string,
  store: SqliteStore,
  dir: string,
): Promise<ImportReport> {
  const base = resolve(context.cwd, dir);
  const logDir = [base, join(base, "memory")].find((candidate) =>
    existsSync(join(candidate, "LOG.txt")),
  );
  if (logDir === undefined) throw usage("bad-value", "--optmem names no directory holding LOG.txt");
  let real: string;
  try {
    real = realpathSync(logDir);
  } catch {
    throw usage("bad-value", "the OptMem log cannot be read");
  }
  const log = readRegularFile(join(real, "LOG.txt"), "the OptMem log");
  return importOptmem(store, transferPrincipal(context.env, scope), {
    scope,
    store: createHash("sha256").update(real).digest("hex").slice(0, 16),
    log,
    provenance: envProvenance(context.env, "cli", context.parsed),
  });
}

const READ_CHUNK = 64 * 1024;

function readFdBounded(fd: number, what: string): Uint8Array {
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw usage("bad-value", `${what} is not a regular file`);
    if (stat.size > MAX_IMPORT_BYTES) throw new ImportError("too-large", 0, "file");
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const chunk = new Uint8Array(READ_CHUNK);
      const read = readSync(fd, chunk, 0, READ_CHUNK, null);
      if (read === 0) break;
      total += read;
      if (total > MAX_IMPORT_BYTES) throw new ImportError("too-large", 0, "file");
      chunks.push(chunk.subarray(0, read));
    }
    return Buffer.concat(chunks, total);
  } catch (error) {
    if (error instanceof CliError || error instanceof ImportError) throw error;
    throw usage("bad-value", `${what} cannot be read`);
  } finally {
    closeSync(fd);
  }
}

/**
 * The bytes of the regular file at `path` (a symlink to one is followed), at most
 * MAX_IMPORT_BYTES (`too-large:file` otherwise). A FIFO, device, socket or directory is refused
 * (`bad-value`) before it is opened for reading, and the open itself does not block, so a FIFO
 * swapped in after that check cannot hang the import either: the open descriptor is checked
 * again, and is what is read. A file that grows past the cap while read is refused the same way.
 */
function readRegularFile(path: string, what: string): Uint8Array {
  let fd: number;
  try {
    if (!statSync(path).isFile()) throw usage("bad-value", `${what} is not a regular file`);
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch (error) {
    if (error instanceof CliError) throw error;
    throw usage("bad-value", `${what} cannot be read`);
  }
  return readFdBounded(fd, what);
}

function reportText(report: ImportReport): string {
  return [
    `imported: ${report.imported}`,
    `skipped: ${report.skipped}`,
    ...report.refused.map(({ line, rule }) => `refused: line ${line} (${rule})`),
  ].join("\n");
}

function redactionText(redaction: { redacted: readonly string[]; derived: readonly string[] }) {
  return [
    `redacted: ${redaction.redacted.map(escapeText).join(" ")}`,
    `derived: ${redaction.derived.map(escapeText).join(" ")}`,
  ]
    .map((line) => line.trimEnd())
    .join("\n");
}

/** `<id>@<revision>`, split at the last `@` so an id may contain one. */
function parseSource(value: string): { memoryId: string; revision: number } {
  const at = value.lastIndexOf("@");
  const memoryId = value.slice(0, at);
  const revision = value.slice(at + 1);
  if (at <= 0 || !/^[1-9][0-9]{0,14}$/.test(revision)) {
    throw usage("bad-value", "--of takes <id>@<revision>, the revision a whole number from 1");
  }
  return { memoryId, revision: Number(revision) };
}

/** Verifies the store's parent directory is a real, owner-only directory owned by the user before any open. */
function checkStoreHome(path: string): void {
  const homeStat = lstatSync(dirname(path));
  if (!homeStat.isDirectory()) {
    throw new CliError("store-file", "the store's directory is not a regular directory", "type");
  }
  if (OWNER_MODES) {
    const uid = process.getuid?.();
    if (uid !== undefined && homeStat.uid !== uid) {
      throw new CliError("store-file", "the store's directory is owned by another user", "owner");
    }
    const homeMode = Number(homeStat.mode) & 0o777;
    if ((homeMode & 0o077) !== 0) {
      throw new CliError(
        "store-file",
        "the store's directory grants group or others access",
        "mode",
      );
    }
  }
}

function readStoreSnapshotFromDb(db: DatabaseSync) {
  const version = schemaVersion(db);
  if (version > MIGRATIONS.length) throw new SchemaTooNewError(version, MIGRATIONS.length);
  const integrity = db.prepare("PRAGMA integrity_check").all() as { integrity_check: string }[];
  if (integrity.length !== 1 || integrity[0]?.integrity_check !== "ok") {
    throw new CliError("integrity", "SQLite's integrity check failed", "sqlite");
  }
  if (version === 0) {
    return {
      schemaVersion: 0,
      events: 0,
      memories: 0,
      walScrubPending: false,
      erasurePending: { work: 0, carriers: 0 },
    };
  }
  let events = 0;
  for (const row of db.prepare("SELECT body FROM events").iterate() as Iterable<{ body: string }>) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.body);
    } catch {
      throw new CliError("integrity", "an event is not valid JSON", "event-json");
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new CliError("integrity", "an event is not a JSON object", "event-json");
    }
    const format = (parsed as { format?: unknown }).format;
    // Format 1 events, and format 2 promote events a library host may have written.
    if (
      !Number.isSafeInteger(format) ||
      (format as number) < 1 ||
      (format as number) > LATEST_EVENT_FORMAT
    ) {
      throw new CliError("integrity", "an event has an unknown format", "event-format");
    }
    events++;
  }
  const memories = (db.prepare("SELECT count(*) AS n FROM memories").get() as { n: number }).n;
  let walScrubPending = false;
  if (version >= 2) {
    const scrub = db.prepare("SELECT redacted, scrubbed FROM wal_scrub WHERE id = 1").get() as
      | { redacted: number; scrubbed: number }
      | undefined;
    walScrubPending = scrub !== undefined && scrub.redacted > scrub.scrubbed;
  }
  // Counts only: an outbox row's memory id and carrier ids may belong to other scopes.
  const erasurePending =
    version >= 6
      ? (db
          .prepare("SELECT count(DISTINCT seq) AS work, count(*) AS carriers FROM erasure_pending")
          .get() as { work: number; carriers: number })
      : version >= 2
        ? (db
            .prepare(
              "SELECT count(*) AS work, coalesce(sum(json_array_length(carriers)), 0) AS carriers FROM erasure_outbox",
            )
            .get() as { work: number; carriers: number })
        : { work: 0, carriers: 0 };
  return { schemaVersion: version, events, memories, walScrubPending, erasurePending };
}

/**
 * The store's integrity: the open itself checks the store directory, file types, ownership and
 * modes, the schema version and SQLite's verification; then SQLite's integrity_check and every
 * event's JSON and format. Any failure is a store error.
 */
async function check(scope: string, store: SqliteStore, path: string): Promise<Output> {
  const { walScrubPending: _ignored, ...snapshot } = inspectReadOnlyDatabase(
    path,
    1000,
    readStoreSnapshotFromDb,
  );
  const walScrubPending = await store.walScrubPending();
  const { schemaVersion: version, events, memories, erasurePending } = snapshot;
  const data = {
    scope,
    store: path,
    integrity: "ok",
    schemaVersion: version,
    events,
    memories,
    erasurePending,
    walScrubPending,
  };
  const textLines = [
    `store: ${path}`,
    `scope: ${scope}`,
    "integrity: ok",
    `schema version: ${version}`,
    `events: ${events}`,
    `memories: ${memories}`,
  ];
  if (walScrubPending) {
    textLines.push("wal scrub: pending (a redaction's old pages may remain in the WAL)");
  }
  if (erasurePending.carriers > 0) {
    textLines.push(
      `erasure pending: ${plural(erasurePending.work, "redaction")}, ${plural(erasurePending.carriers, "carrier")} not acknowledged by a host`,
    );
  }
  return { data, text: textLines.join("\n") };
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

function safeScopes(
  env: CliEnv,
  cwd: string,
): { readonly scopes: SessionScopes | undefined; readonly errorRule?: string } {
  try {
    return { scopes: resolveScopes(env, cwd) };
  } catch (error) {
    if (error instanceof CliError && error.code === "no-scope") {
      return {
        scopes: undefined,
        ...(error.rule === undefined ? { errorRule: "no-scope" } : { errorRule: error.rule }),
      };
    }
    throw error;
  }
}

function mcpConfig(parsed: Parsed, env: CliEnv, cwd: string): Output {
  const includeEnv = hasFlag(parsed, "--env-vars");
  const path = storePath(env, cwd);
  const { scopes } = safeScopes(env, cwd);
  const envMap: Record<string, string> = {};
  if (includeEnv) {
    envMap["RELEMBRA_HOME"] = dirname(path);
    if (scopes !== undefined) {
      envMap["RELEMBRA_SCOPE"] = scopes.session;
      if (scopes.global !== undefined) envMap["RELEMBRA_GLOBAL_SCOPE"] = scopes.global;
    }
    for (const [key, value] of [
      ["RELEMBRA_AGENT", env.RELEMBRA_AGENT],
      ["RELEMBRA_HARNESS", env.RELEMBRA_HARNESS],
      ["RELEMBRA_MODEL", env.RELEMBRA_MODEL],
    ] as const) {
      if (value !== undefined && value !== "") envMap[key] = value;
    }
  }
  const serverEntry = {
    command: process.execPath,
    args: ["mcp"],
    ...(includeEnv ? { env: envMap } : {}),
  };
  const config = { mcpServers: { relembra: serverEntry } };
  return {
    data: {
      server: "relembra",
      command: process.execPath,
      args: ["mcp"],
      store: path,
      scope: scopes?.session ?? null,
      config,
    },
    text: JSON.stringify(config, null, 2),
  };
}

function doctor(env: CliEnv, cwd: string): Output {
  const path = storePath(env, cwd);
  if (lstatSync(dirname(path), { throwIfNoEntry: false }) !== undefined) checkStoreHome(path);
  const runtime = process.versions.bun ? `bun ${process.versions.bun}` : `node ${process.version}`;
  const git = probeGit(env, cwd);
  const { scopes, errorRule } = safeScopes(env, cwd);
  const mcp = {
    server: "relembra",
    command: process.execPath,
    args: ["mcp"],
    tools: CLI_TOOL_MANIFEST.length,
    protocol: MCP_PROTOCOL_VERSION,
  };
  const storePresent = lstatSync(path, { throwIfNoEntry: false }) !== undefined;
  let snapshot: ReturnType<typeof readStoreSnapshotFromDb> | undefined;
  let storeBusy = false;
  if (storePresent) {
    try {
      snapshot = inspectReadOnlyDatabase(path, 1000, readStoreSnapshotFromDb);
    } catch (error) {
      if (error instanceof StoreBusyError) storeBusy = true;
      else throw error;
    }
  }
  const storeInfo = !storePresent
    ? { store: path, exists: false }
    : storeBusy
      ? { store: path, exists: true, integrity: "busy" }
      : { store: path, exists: true, integrity: "ok", ...snapshot };
  const data = {
    version: RELEMBRA_VERSION,
    runtime,
    git,
    scope: scopes?.session ?? null,
    globalScope: scopes?.global ?? null,
    ...(errorRule === undefined ? {} : { scopeError: errorRule }),
    mcp,
    store: storeInfo,
  };
  const storeStatus = !storePresent
    ? "not initialized: run relembra init"
    : storeBusy
      ? "busy: locked by another process"
      : "ok";
  const textLines = [
    `relembra: ${RELEMBRA_VERSION}`,
    `runtime: ${runtime}`,
    `git: ${git.available ? (git.version ?? "available") : "unavailable"}`,
    `scope: ${scopes?.session ?? `none (${errorRule ?? "no-scope"})`}`,
    ...(scopes?.global === undefined ? [] : [`global scope: ${scopes.global}`]),
    `mcp: ${mcp.command} mcp (${mcp.tools} tools, ${mcp.protocol})`,
    `store: ${path} (${storeStatus})`,
    ...(snapshot === undefined
      ? []
      : [
          `schema version: ${snapshot.schemaVersion}`,
          `events: ${snapshot.events}`,
          `memories: ${snapshot.memories}`,
          `wal scrub: ${snapshot.walScrubPending ? "pending" : "clean"}`,
          `erasure pending: ${plural(snapshot.erasurePending.work, "redaction")}, ${plural(snapshot.erasurePending.carriers, "carrier")}`,
        ]),
  ];
  return { data, text: textLines.join("\n") };
}

function init(env: CliEnv, cwd: string): { output: Output; store: SqliteStore } {
  const path = storePath(env, cwd);
  // If the store directory already exists (including as a symlink), verify it before opening or creating.
  if (lstatSync(dirname(path), { throwIfNoEntry: false }) !== undefined) checkStoreHome(path);
  const created = !existsSync(path);
  let scope: string | null;
  try {
    scope = resolveScope(env, cwd) ?? null;
  } catch (error) {
    // init still creates the store when git cannot answer; the scope is shown as none.
    if (!(error instanceof CliError && error.code === "no-scope")) throw error;
    scope = null;
  }
  // Opening creates the directory (0700) and the file (0600), and migrates it.
  const store = openSqliteStore({ path });
  const snippet = hookSnippet();
  const snippetJson = JSON.stringify(snippet, null, 2);
  const output: Output = {
    data: { scope, store: path, created, hooks: { claudeCode: snippet, codex: snippet } },
    text: [
      `store: ${path} (${created ? "created" : "already there"})`,
      `scope: ${scope ?? "none here: run inside a git repository, or set RELEMBRA_SCOPE or RELEMBRA_GLOBAL_SCOPE"}`,
      "",
      "To wake every Claude Code session, add to .claude/settings.json (or ~/.claude/settings.json):",
      snippetJson,
      "",
      "To wake every Codex session, add to .codex/hooks.json (or ~/.codex/hooks.json):",
      snippetJson,
    ].join("\n"),
  };
  return { output, store };
}

/**
 * Whether Bun was handed startup options through the environment: BUN_OPTIONS can move the cwd
 * (and so the scope) or change the runtime, and BUN_BYTECODE_ORDER_OUT makes it write a file.
 * Options that reached the runtime show in execArgv, which a plain run leaves empty.
 */
function unsafeRuntime(env: CliEnv, execArgv: readonly string[]): boolean {
  return (
    envOr(env.BUN_OPTIONS, "") !== "" ||
    envOr(env.BUN_BYTECODE_ORDER_OUT, "") !== "" ||
    execArgv.length > 0
  );
}

const writeStream = (stream: NodeJS.WriteStream, text: string) => {
  if (text !== "") stream.write(text.endsWith("\n") ? text : `${text}\n`);
};

const formatCliError = (prefix: string, error: CliError) =>
  `${prefix}: ${error.message}${error.rule === undefined ? "" : ` (${error.rule})`}`;

async function finishStoreCommand(
  store: SqliteStore,
  name: string,
  hook: boolean,
  output: Output,
  succeed: (output: Output) => number,
): Promise<number> {
  // Commands that can redact (and hook) fail through the normal error path when WAL scrub cannot
  // finish; other commands report their committed output first so a pending scrub from an
  // earlier redaction never hides a committed memory id or causes duplicate retries.
  if (name === "redact" || name === "sweep" || name === "import" || hook) {
    await store.close();
    return succeed(output);
  }
  const code = succeed(output);
  try {
    await store.close();
  } catch (error) {
    const failure = toCliError(error);
    if (name !== "check" || failure.code !== "wal-scrub") {
      writeStream(process.stderr, `relembra: ${failure.message}`);
    }
  }
  return code;
}

const hookQuiet = (json: boolean): number => {
  if (json) writeStream(process.stdout, JSON.stringify({ ok: true, data: null }));
  return 0;
};

function handleMainError(error: unknown, hook: boolean, server: boolean, json: boolean): number {
  const failure = toCliError(error);
  if (hook) {
    writeStream(process.stderr, `relembra hook: skipped (${failure.code})`);
    return hookQuiet(json);
  }
  if (server) {
    writeStream(process.stderr, formatCliError("relembra mcp", failure));
    return failure.exit;
  }
  if (json) {
    const body =
      failure.rule === undefined
        ? { code: failure.code }
        : { code: failure.code, rule: failure.rule };
    writeStream(process.stdout, JSON.stringify({ ok: false, error: body }));
  } else {
    writeStream(process.stderr, formatCliError("relembra", failure));
  }
  return failure.exit;
}

/** Runs one invocation and returns its exit code. */
export async function main(
  argv: readonly string[],
  env: CliEnv,
  cwd: string,
  execArgv: readonly string[] = [],
): Promise<number> {
  const json = wantsJson(argv);
  const firstCmd = argv.find((arg) => arg !== "--json");
  // The session-start hook must never break a session: whatever goes wrong, it exits 0 with
  // nothing for the session's context, and at most one line on stderr.
  const hook = firstCmd === "hook";
  // The MCP server's stdout carries protocol messages only, so it reports a failure to start on
  // stderr, with the CLI's exit code, whatever --json says (docs/CLI.md, mcp).
  const server = firstCmd === "mcp";
  const succeed = (output: Output) => {
    writeStream(
      process.stdout,
      json ? JSON.stringify({ ok: true, data: output.data }) : output.text,
    );
    return 0;
  };
  let store: SqliteStore | undefined;
  try {
    if (unsafeRuntime(env, execArgv)) {
      throw new CliError(
        "unsafe-runtime-env",
        "refusing to run with BUN_OPTIONS or BUN_BYTECODE_ORDER_OUT set: unset them",
      );
    }
    const result = parseArgs(argv);
    if (result.kind === "help") {
      const text = usageText(result.command);
      return succeed({ data: { usage: text }, text });
    }
    if (result.kind === "version") {
      return succeed({ data: { version: RELEMBRA_VERSION }, text: `relembra ${RELEMBRA_VERSION}` });
    }
    const { parsed } = result;
    const name = parsed.command.name;
    if (name === "init") {
      const opened = init(env, cwd);
      await opened.store.close();
      return succeed(opened.output);
    }
    if (name === "instructions") {
      return succeed({
        data: { instructions: AGENT_INSTRUCTIONS_TEXT },
        text: AGENT_INSTRUCTIONS_TEXT,
      });
    }
    if (name === "setup") {
      const report = runSetup({
        cwd,
        command: process.execPath,
        agents: parsed.flags.get("--agent") ?? [],
        apply: hasFlag(parsed, "--apply"),
        uninstall: hasFlag(parsed, "--uninstall"),
        statusOnly: hasFlag(parsed, "--status-only"),
      });
      const text = report.actions
        .map((a) => `${a.agent}: ${a.status} (${a.path}) — ${a.detail}`)
        .join("\n");
      return succeed({ data: report, text });
    }
    if (name === "mcp-config") return succeed(mcpConfig(parsed, env, cwd));
    if (name === "doctor") return succeed(doctor(env, cwd));
    const scopes = resolveScopes(env, cwd);
    const path = storePath(env, cwd);
    // No scope or no store yet is the hook's ordinary quiet case, not an error.
    if (hook && (scopes === undefined || !existsSync(path))) return hookQuiet(json);
    if (scopes === undefined) {
      throw new CliError(
        "no-scope",
        "no scope: run inside a git repository, or set RELEMBRA_SCOPE or RELEMBRA_GLOBAL_SCOPE",
      );
    }
    if (!existsSync(path)) throw new CliError("no-store", `no store at ${path}: run relembra init`);
    checkStoreHome(path);
    const observational =
      name === "audit" ||
      name === "find" ||
      name === "recall" ||
      name === "zoom" ||
      (name === "hook" && hasFlag(parsed, "--status-only"));
    store =
      (observational ? openSqliteStoreReadOnly({ path }) : undefined) ?? openSqliteStore({ path });
    if (server) {
      await serveStdio(cwd, env, scopes, store);
      const closing = store;
      store = undefined;
      try {
        await closing.close();
      } catch (error) {
        writeStream(process.stderr, `relembra mcp: ${toCliError(error).message}`);
      }
      return 0;
    }
    const output = await runStoreCommand({ parsed, env, cwd }, scopes, store, path);
    const closing = store;
    store = undefined;
    return await finishStoreCommand(closing, name, hook, output, succeed);
  } catch (error) {
    return handleMainError(error, hook, server, json);
  } finally {
    if (store !== undefined) {
      try {
        await store.close();
      } catch (error) {
        // Primary operation error takes precedence; report close failures on stderr only.
        if (!hook) writeStream(process.stderr, `relembra: ${toCliError(error).message}`);
      }
    }
  }
}

if (import.meta.main) {
  // Only the variables docs/CLI.md lists are read.
  const {
    RELEMBRA_HOME,
    RELEMBRA_SCOPE,
    RELEMBRA_GLOBAL_SCOPE,
    RELEMBRA_AGENT,
    RELEMBRA_HARNESS,
    RELEMBRA_MODEL,
    RELEMBRA_WAKE_BUDGET,
    BUN_OPTIONS,
    BUN_BYTECODE_ORDER_OUT,
    PATH,
    HOME,
    XDG_CONFIG_HOME,
    SystemRoot,
  } = process.env;
  const env: CliEnv = {
    RELEMBRA_HOME,
    RELEMBRA_SCOPE,
    RELEMBRA_GLOBAL_SCOPE,
    RELEMBRA_AGENT,
    RELEMBRA_HARNESS,
    RELEMBRA_MODEL,
    RELEMBRA_WAKE_BUDGET,
    BUN_OPTIONS,
    BUN_BYTECODE_ORDER_OUT,
    PATH,
    HOME,
    XDG_CONFIG_HOME,
    SystemRoot,
  };
  process.exitCode = await main(process.argv.slice(2), env, process.cwd(), process.execArgv);
}
