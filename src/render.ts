import { BudgetError, EgressDeniedError } from "./errors.js";
import { replaceUnseen } from "./guard.js";
import type { Memory, MemoryId, Principal, Trust } from "./model.js";
import type { EgressFilter } from "./ports.js";

/**
 * What a wake, brief or find rendering hands the host: the text, and the memories it carried in
 * full.
 */
export interface Rendering {
  /** The frame and its lines, after the egress filter, within the byte budget. */
  readonly text: string;
  /**
   * The memories whose text the rendering carries, in rendering order. Index lines carry none, and
   * a rendering the egress filter left empty (or only white space) carries none.
   */
  readonly memoryIds: readonly MemoryId[];
  /** True when the query/topic yielded zero indexable search terms (distinct from 0 matches). */
  readonly emptyQueryTerms?: boolean;
}

/** Which rendering a frame wraps. `find` is ranked find results (`findRendering`, `relembra mcp`). */
export type RenderingKind = "wake" | "brief" | "find";

/** A memory's trust, read fail-closed: anything that is not a tier renders as `untrusted`. */
export function trustOf(memory: Memory): Trust {
  const trust = memory.revision.provenance.trust;
  return trust === "owner" || trust === "agent" ? trust : "untrusted";
}

/** The most UTF-8 bytes a rendered memory id may have. */
export const MAX_ID_BYTES = 128;
/** The most UTF-8 bytes a rendered scope may have. */
export const MAX_SCOPE_BYTES = 256;
/** The largest magnitude a Date accepts, in epoch milliseconds. */
const MAX_TIME = 8.64e15;

const ESCAPES: Readonly<Record<string, string>> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
};

/**
 * Escapes `&`, `<`, `>` and `"`, so evidence cannot open, close or forge an element or attribute.
 * Line breaks and every other code point the guard refuses as unseen (controls, bidi, zero-width
 * and other invisible characters, lone surrogates), which the guard and the import keep out of
 * new memories and ids but a store may still hold, become decimal references, so every element
 * stays on its own line and shows no raw invisible character. What the guard accepts (the emoji
 * joiners and selectors included) is escaped exactly as eval/PROTOCOL.md's rendering says.
 */
function isAscii(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) > 0x7f) return false;
  }
  return true;
}

export function escapeText(value: string): string {
  let hasNonPrintableOrNonAscii = false;
  let hasMarkup = false;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code >= 0x7f) {
      hasNonPrintableOrNonAscii = true;
      break;
    }
    if (code === 38 || code === 60 || code === 62 || code === 34) {
      hasMarkup = true;
    }
  }
  if (!hasNonPrintableOrNonAscii) {
    return hasMarkup ? value.replace(/[&<>"]/g, (char) => ESCAPES[char] as string) : value;
  }
  const markup = value.replace(/[&<>"]/g, (char) => ESCAPES[char] as string);
  return replaceUnseen(markup, (char) => `&#${char.codePointAt(0)};`);
}

const encoder = new TextEncoder();

export function utf8Bytes(text: string): number {
  return isAscii(text) ? text.length : encoder.encode(text).length;
}

/**
 * `<memory id="…" scope="…" rev="…" at="…" trust="…">text</memory>`, one line. A memory whose
 * metadata is out of bounds is refused (a store or host bug), never truncated: a cut id would
 * point at another memory. The error names the field, never the value.
 */
export function renderMemory(memory: Memory): string {
  checkMetadata(memory);
  const { id, scope, revision } = memory;
  const time = new Date(revision.at).toISOString();
  return `<memory id="${escapeText(id)}" scope="${escapeText(scope)}" rev="${revision.number}" at="${time}" trust="${trustOf(memory)}">${escapeText(revision.text)}</memory>`;
}

function checkMetadata(memory: Memory): void {
  const { number, at } = memory.revision;
  bounded("id", memory.id, MAX_ID_BYTES);
  bounded("scope", memory.scope, MAX_SCOPE_BYTES);
  if (!Number.isSafeInteger(number) || number < 1) {
    throw new TypeError("a stored memory's rev is not a positive integer");
  }
  if (!Number.isFinite(at) || Math.abs(at) > MAX_TIME) {
    throw new TypeError("a stored memory's at is not a time");
  }
}

function bounded(field: "id" | "scope", value: unknown, maxBytes: number): void {
  // A UTF-16 code unit is at most 3 UTF-8 bytes (a surrogate pair is 4 for 2), so a short value
  // fits without encoding it.
  if (
    typeof value !== "string" ||
    value === "" ||
    (value.length * 3 > maxBytes && utf8Bytes(value) > maxBytes)
  ) {
    throw new TypeError(`a stored memory's ${field} is not 1 to ${maxBytes} UTF-8 bytes`);
  }
}

export function frame(kind: RenderingKind, lines: readonly string[]): string {
  return lines.length === 0
    ? `<${kind}>\n</${kind}>`
    : `<${kind}>\n${lines.join("\n")}\n</${kind}>`;
}

/** Store order, newest first; memory id ascending breaks a tie, so the order is total. */
export function newestFirst(a: Memory, b: Memory): number {
  if (a.seq !== b.seq) return b.seq - a.seq;
  if (a.id === b.id) return 0;
  return a.id < b.id ? -1 : 1;
}

export function isSummary(memory: Memory): boolean {
  return memory.sources !== undefined;
}

/** Trusted (owner and agent) memories first, then untrusted ones, keeping each group's order. */
function trustedFirst(memories: readonly Memory[]): Memory[] {
  const trusted: Memory[] = [];
  const untrusted: Memory[] = [];
  for (const memory of memories) {
    (trustOf(memory) === "untrusted" ? untrusted : trusted).push(memory);
  }
  return untrusted.length === 0 ? trusted : trusted.concat(untrusted);
}

const TRUST_RANK: Readonly<Record<Trust, number>> = { untrusted: 0, agent: 1, owner: 2 };

/**
 * The ids of the memories among `memories` that a summary among them covers: the summary lists
 * the memory at its current revision, and the summary's trust is at least the memory's. A less
 * trusted summary never displaces what it summarizes in a wake, nor makes it not due in pending.
 */
export function coveredIds(memories: readonly Memory[]): Set<MemoryId> {
  const covered = new Set<MemoryId>();
  const summaries = memories.filter(isSummary);
  if (summaries.length === 0) return covered;
  // Only a memory some summary lists can be covered. The last of a repeated id wins, as it would
  // in a Map of every memory.
  const listed = new Set(
    summaries.flatMap((summary) => (summary.sources ?? []).map((s) => s.memoryId)),
  );
  const byId = new Map<MemoryId, Memory>();
  for (const memory of memories) if (listed.has(memory.id)) byId.set(memory.id, memory);
  for (const summary of summaries) {
    for (const { memoryId, revision } of summary.sources ?? []) {
      const source = byId.get(memoryId);
      if (source === undefined || source.revision.number !== revision) continue;
      if (TRUST_RANK[trustOf(summary)] >= TRUST_RANK[trustOf(source)]) covered.add(source.id);
    }
  }
  return covered;
}

/**
 * The wake's memories in composition order:
 * 1. pinned memories, unless untrusted, newest first;
 * 2. recent memories, not summaries, that no summary covers (see coveredIds), newest first;
 * 3. summaries that no summary covers, most trusted first, then newest first, so a summary of a
 *    summary never goes ahead of a more trusted one it summarizes;
 * 4. the memories the summaries cover, summaries among them, newest first, so under a tight
 *    budget they are the first to fall to the index.
 * After the pinned memories, every trusted memory of groups 2 to 4 comes before every untrusted
 * one, each part in group order: an untrusted memory is never pinned and never ahead of a
 * trusted one.
 */
export function wakeOrder(memories: readonly Memory[]): Memory[] {
  const sorted = [...memories].sort(newestFirst);
  const covered = coveredIds(sorted);
  const pinned: Memory[] = [];
  const recent: Memory[] = [];
  const summaries: Memory[] = [];
  const coveredMemories: Memory[] = [];
  for (const memory of sorted) {
    if (memory.pinned && trustOf(memory) !== "untrusted") pinned.push(memory);
    else if (covered.has(memory.id)) coveredMemories.push(memory);
    else if (isSummary(memory)) summaries.push(memory);
    else recent.push(memory);
  }
  summaries.sort((a, b) => TRUST_RANK[trustOf(b)] - TRUST_RANK[trustOf(a)] || newestFirst(a, b));
  const tail = trustedFirst(recent.concat(summaries, coveredMemories));
  for (const memory of tail) pinned.push(memory);
  return pinned;
}

/**
 * The summaries among `live` that cover any of the `ranked` memories and are not ranked
 * themselves, newest first, trusted before untrusted: a brief's summary slot.
 */
export function briefSummaries(ranked: readonly Memory[], live: readonly Memory[]): Memory[] {
  if (ranked.length === 0 || live.length === 0) return [];
  const shownRevisions = new Map<MemoryId, number>();
  for (const memory of ranked) shownRevisions.set(memory.id, memory.revision.number);
  const covering = live
    .filter((memory) => {
      if (!isSummary(memory) || shownRevisions.has(memory.id)) return false;
      for (const s of memory.sources ?? []) {
        if (shownRevisions.get(s.memoryId) === s.revision) return true;
      }
      return false;
    })
    .sort(newestFirst);
  return trustedFirst(covering);
}

/** The default byte budget of a wake, brief or find rendering. */
export const DEFAULT_BUDGET_BYTES = 9_500;

export function checkBudget(budgetBytes: number): number {
  if (!Number.isSafeInteger(budgetBytes) || budgetBytes < 1) {
    throw new RangeError("budgetBytes must be a positive integer");
  }
  return budgetBytes;
}

/** One line of a rendering, and the memory whose text it carries, if any. */
export interface Entry {
  readonly line: string;
  readonly carries?: MemoryId;
}

function fullEntry(memory: Memory): Entry {
  return { line: renderMemory(memory), carries: memory.id };
}

/** A memory in the index: `<index id="…"/>`, its id and no text. */
export function indexEntry(memory: Memory): Entry {
  bounded("id", memory.id, MAX_ID_BYTES);
  return { line: `<index id="${escapeText(memory.id)}"/>` };
}

/** The fewest UTF-8 bytes a rendered `<memory ...></memory>` entry plus its newline can take. */
export const MIN_MEMORY_LINE_BYTES = 87;
/** The fewest UTF-8 bytes a rendered `<index .../>` entry plus its newline can take. */
export const MIN_INDEX_LINE_BYTES = 16;

/**
 * Whether `candidates` holds at least `maxEntries` memories guaranteed to sit ahead of every
 * unpinned memory with `seq < cutoffSeq`: all pinned trusted memories plus all uncovered trusted
 * non-summary memories with `seq >= cutoffSeq`.
 */
export function hasSufficientWakeCandidates(
  candidates: readonly Memory[],
  maxEntries: number,
  cutoffSeq: number,
): boolean {
  const covered = coveredIds(candidates);
  let count = 0;
  for (const memory of candidates) {
    if (trustOf(memory) === "untrusted") continue;
    if (
      memory.pinned ||
      (memory.seq >= cutoffSeq && !isSummary(memory) && !covered.has(memory.id))
    ) {
      count += 1;
      if (count >= maxEntries) return true;
    }
  }
  return false;
}

const FRAME_BYTES: Readonly<Record<RenderingKind, number>> = {
  wake: utf8Bytes(frame("wake", [])),
  brief: utf8Bytes(frame("brief", [])),
  find: utf8Bytes(frame("find", [])),
};

export function frameBytes(kind: RenderingKind): number {
  return FRAME_BYTES[kind];
}

/** The core's default egress filter: every rendering leaves as it is. */
export const identityEgress: EgressFilter = (rendering) => ({ allow: true, text: rendering });

/**
 * The rendering of the longest prefix of `entries` whose text, after the host's egress filter,
 * fits in `budgetBytes`. `entries` already fit before filtering, so the filter runs once unless it
 * expands the text; then fewer entries are tried, halving the range each time (exact for a filter
 * whose output never shrinks as entries are added), so a slow filter runs O(log n) times. A deny
 * on any attempt refuses the rendering: an entry is never dropped to get past a deny. When not
 * even the empty frame fits after filtering, BudgetError. A filtered text that is empty or only
 * white space carries no memory, so its `memoryIds` is empty and a carrier records nothing.
 */
export async function fitRendering(
  kind: RenderingKind,
  entries: readonly Entry[],
  budgetBytes: number,
  egress: EgressFilter,
  principal: Principal,
): Promise<Rendering> {
  const filtered = async (count: number): Promise<string | undefined> => {
    const lines = entries.slice(0, count).map((entry) => entry.line);
    const text = await egressText(egress, frame(kind, lines), principal);
    return utf8Bytes(text) <= budgetBytes ? text : undefined;
  };
  // A filter that leaves no text leaves no memory in it: the rendering carries none.
  const rendering = (count: number, text: string): Rendering => ({
    text,
    memoryIds: text.trim() === "" ? [] : carried(entries.slice(0, count)),
  });

  const all = await filtered(entries.length);
  if (all !== undefined) return rendering(entries.length, all);
  let fits = 0;
  let best = entries.length === 0 ? undefined : await filtered(0);
  if (best === undefined) throw new BudgetError(budgetBytes);
  let overflows = entries.length;
  while (overflows - fits > 1) {
    const middle = Math.floor((fits + overflows) / 2);
    const text = await filtered(middle);
    if (text === undefined) {
      overflows = middle;
    } else {
      fits = middle;
      best = text;
    }
  }
  return rendering(fits, best);
}

/** Runs the filter once and reads its decision once; anything but `allow: true` is a deny. */
async function egressText(
  egress: EgressFilter,
  rendering: string,
  principal: Principal,
): Promise<string> {
  const decision = await egress(rendering, principal);
  if (decision.allow !== true) throw new EgressDeniedError(String(decision.reason));
  const { text } = decision;
  if (typeof text !== "string") throw new TypeError("the egress filter allowed a non-string text");
  return text;
}

function carried(entries: readonly Entry[]): MemoryId[] {
  return entries.flatMap((entry) => (entry.carries === undefined ? [] : [entry.carries]));
}

/**
 * Fill the longest whole-line prefix, switching from full text to ids only for a wake.
 * Even after the first overflow in each part, corrupt metadata must still fail the read.
 */
function budgetedEntries(
  kind: RenderingKind,
  budgetBytes: number,
  ...groups: (readonly Memory[])[]
): Entry[] {
  let room = budgetBytes - frameBytes(kind);
  const entries: Entry[] = [];
  const tryAppend = (entry: Entry) => {
    const bytes = utf8Bytes(entry.line) + 1;
    if (bytes > room) return false;
    room -= bytes;
    entries.push(entry);
    return true;
  };
  let phase: "full" | "index" | "validate" = "full";
  for (const memories of groups) {
    for (const memory of memories) {
      if (phase === "full") {
        if (tryAppend(fullEntry(memory))) continue;
        phase = kind === "wake" ? "index" : "validate";
      } else {
        checkMetadata(memory);
      }
      if (phase === "index" && !tryAppend(indexEntry(memory))) phase = "validate";
    }
  }
  return entries;
}

export function wakeEntries(ordered: readonly Memory[], budgetBytes: number): Entry[] {
  return budgetedEntries("wake", budgetBytes, ordered);
}

export function briefEntries(
  ranked: readonly Memory[],
  summaries: readonly Memory[],
  budgetBytes: number,
): Entry[] {
  return budgetedEntries("brief", budgetBytes, ranked, summaries);
}

export function findEntries(ranked: readonly Memory[], budgetBytes: number): Entry[] {
  return budgetedEntries("find", budgetBytes, ranked);
}
