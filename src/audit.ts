import type { Memory, MemoryId, Principal, StoredMemory } from "./model.js";
import type { PendingErasureCount, Store } from "./ports.js";
import { documentTerms } from "./ranking.js";
import { trustOf } from "./render.js";

/** One broken, cyclic, or inactive-terminal supersession chain found by `audit`. */
export interface SupersessionIssue {
  readonly memoryId: MemoryId;
  readonly scope: string;
  readonly kind: "cycle" | "missing-target" | "retracted-target" | "redacted-target";
  readonly chain: readonly MemoryId[];
}

/** One live summary whose source revision is missing, changed, retracted, redacted, or superseded. */
export interface StaleSummaryIssue {
  readonly summaryId: MemoryId;
  readonly scope: string;
  readonly sourceId: MemoryId;
  readonly expectedRevision: number;
  readonly reason: "missing" | "revision-changed" | "retracted" | "redacted" | "superseded";
}

/** Advisory pair of live memories in the same scope with high lexical token overlap. */
export interface OverlapLead {
  readonly scope: string;
  readonly memoryIds: readonly [MemoryId, MemoryId];
  readonly jaccard: number;
  readonly texts: readonly [string, string];
}

/** Advisory flag for a live memory whose wording looks like a one-time tactical approval. */
export interface PossibleOneTimeLead {
  readonly memoryId: MemoryId;
  readonly scope: string;
  readonly text: string;
  readonly rule: "en-one-time" | "pt-one-time";
}

/** Complete read-only hygiene report returned by `auditMemories` and `runAudit`. */
export interface AuditReport {
  readonly scopes: readonly string[];
  readonly totalMemories: number;
  readonly liveMemories: number;
  readonly supersessionIssues: readonly SupersessionIssue[];
  readonly staleSummaries: readonly StaleSummaryIssue[];
  readonly pendingErasures: PendingErasureCount;
  readonly overlapLeads: readonly OverlapLead[];
  readonly possibleOneTime: readonly PossibleOneTimeLead[];
}

export interface AuditOptions {
  /** Minimum normalized token Jaccard similarity to emit an overlap lead. Default 0.6. */
  readonly overlapThreshold?: number;
  /** Maximum number of overlap leads returned. Default 20. */
  readonly maxOverlapLeads?: number;
}

const DEFAULT_OVERLAP_THRESHOLD = 0.6;
const DEFAULT_MAX_OVERLAP_LEADS = 20;

// Advisory-only heuristics for English and Portuguese tactical one-offs. Never used to refuse writes.
const EN_ONE_TIME =
  /^(?:(?:yes|ok|okay|sure|lgtm|sgtm|approved?)[,!.\s]+)?(?:(?:merged?|land(?:ed)?|rebased?|cherry-pick(?:ed)?|closed?|approved?|deleted?|dropped?)\s+(?:the\s+|this\s+)?(?:pr|pull\s+request|branch|worktree|issue)\b(?:\s*#?\d+)?|(?:deploy(?:ed)?|ship(?:ped)?)\s+(?:this|it|now|the\s+worker)\b)/i;
const PT_ONE_TIME =
  /^(?:(?:sim|ok|beleza|pode\s+ir|aprovado)[,!.\s]+)?(?:pode\s+fazer\s+(?:o\s+)?merge|faz\s+merge|apaguei\s+a\s+branch|deletar?\s+esta?\s+branch|fechei\s+a\s+issue|subi(?:u)?\s+em\s+prod|merg(?:ei|eado)\s+(?:o\s+)?pr\b|pr\s*#?\d+\s+aprovado)/i;

function tokenSet(text: string): Set<string> {
  const { lengthKept, exact } = documentTerms(text);
  if (lengthKept === 0) return new Set();
  const kept = new Set<string>();
  for (const [term, counts] of exact) {
    if (counts.kept > 0) kept.add(term);
  }
  return kept;
}

function jaccardSimilarity(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  for (const term of small) {
    if (large.has(term)) shared += 1;
  }
  const union = a.size + b.size - shared;
  return union === 0 ? 0 : shared / union;
}

function traceSupersession(
  start: Memory,
  byId: ReadonlyMap<MemoryId, StoredMemory>,
): SupersessionIssue | undefined {
  if (start.status !== "superseded" || start.supersededBy === undefined) return undefined;
  const chain: MemoryId[] = [start.id];
  const seen = new Set<MemoryId>([start.id]);
  let nextId: MemoryId | undefined = start.supersededBy;
  while (nextId !== undefined) {
    if (seen.has(nextId)) {
      chain.push(nextId);
      return { memoryId: start.id, scope: start.scope, kind: "cycle", chain };
    }
    chain.push(nextId);
    seen.add(nextId);
    const target = byId.get(nextId);
    if (target === undefined) {
      return { memoryId: start.id, scope: start.scope, kind: "missing-target", chain };
    }
    if (target.status === "redacted") {
      return { memoryId: start.id, scope: start.scope, kind: "redacted-target", chain };
    }
    if (target.status === "retracted") {
      return { memoryId: start.id, scope: start.scope, kind: "retracted-target", chain };
    }
    if (target.status === "superseded") {
      nextId = target.supersededBy;
      continue;
    }
    return undefined;
  }
  return undefined;
}

/**
 * Pure deterministic hygiene audit over memories visible to `principal` (no I/O, no mutations).
 * All findings are strictly advisory.
 */
export function auditMemories(
  records: readonly StoredMemory[],
  scopes: readonly string[],
  pendingErasures: PendingErasureCount,
  options: AuditOptions = {},
): AuditReport {
  const threshold = options.overlapThreshold ?? DEFAULT_OVERLAP_THRESHOLD;
  const maxOverlapLeads = options.maxOverlapLeads ?? DEFAULT_MAX_OVERLAP_LEADS;
  const allowed = new Set(scopes);
  const byId = new Map<MemoryId, StoredMemory>();
  for (const record of records) {
    if (allowed.has(record.scope)) byId.set(record.id, record);
  }

  const scoped = [...byId.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const live: Memory[] = [];
  const supersessionIssues: SupersessionIssue[] = [];
  const staleSummaries: StaleSummaryIssue[] = [];
  const possibleOneTime: PossibleOneTimeLead[] = [];

  for (const record of scoped) {
    if (record.status === "redacted") continue;
    const chainIssue = traceSupersession(record, byId);
    if (chainIssue !== undefined) supersessionIssues.push(chainIssue);
    if (record.status !== "live") continue;
    live.push(record);

    if (record.sources !== undefined) {
      for (const source of record.sources) {
        const target = byId.get(source.memoryId);
        let reason: StaleSummaryIssue["reason"] | undefined;
        if (target === undefined) reason = "missing";
        else if (target.status === "redacted") reason = "redacted";
        else if (target.status === "retracted") reason = "retracted";
        else if (target.status === "superseded") reason = "superseded";
        else if (target.revision.number !== source.revision) reason = "revision-changed";
        if (reason !== undefined) {
          staleSummaries.push({
            summaryId: record.id,
            scope: record.scope,
            sourceId: source.memoryId,
            expectedRevision: source.revision,
            reason,
          });
        }
      }
    }

    const text = record.revision.text.trim();
    if (trustOf(record) !== "owner") {
      if (EN_ONE_TIME.test(text)) {
        possibleOneTime.push({
          memoryId: record.id,
          scope: record.scope,
          text,
          rule: "en-one-time",
        });
      } else if (PT_ONE_TIME.test(text)) {
        possibleOneTime.push({
          memoryId: record.id,
          scope: record.scope,
          text,
          rule: "pt-one-time",
        });
      }
    }
  }

  // Group live non-summary memories by scope to surface high-overlap review leads.
  const byScope = new Map<string, { memory: Memory; tokens: Set<string> }[]>();
  for (const memory of live) {
    if (memory.sources !== undefined) continue;
    const list = byScope.get(memory.scope) ?? [];
    list.push({ memory, tokens: tokenSet(memory.revision.text) });
    byScope.set(memory.scope, list);
  }

  const leads: OverlapLead[] = [];
  for (const [scope, items] of [...byScope.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    for (let i = 0; i < items.length; i++) {
      const left = items[i] as { memory: Memory; tokens: Set<string> };
      if (left.tokens.size < 2) continue;
      for (let j = i + 1; j < items.length; j++) {
        const right = items[j] as { memory: Memory; tokens: Set<string> };
        if (right.tokens.size < 2) continue;
        const jaccard = jaccardSimilarity(left.tokens, right.tokens);
        if (jaccard >= threshold) {
          leads.push({
            scope,
            memoryIds: [left.memory.id, right.memory.id],
            jaccard: Math.round(jaccard * 1000) / 1000,
            texts: [left.memory.revision.text, right.memory.revision.text],
          });
        }
      }
    }
  }
  leads.sort(
    (a, b) =>
      b.jaccard - a.jaccard ||
      (a.memoryIds[0] < b.memoryIds[0] ? -1 : a.memoryIds[0] > b.memoryIds[0] ? 1 : 0) ||
      (a.memoryIds[1] < b.memoryIds[1] ? -1 : a.memoryIds[1] > b.memoryIds[1] ? 1 : 0),
  );

  return {
    scopes: [...new Set(scopes)].sort(),
    totalMemories: scoped.length,
    liveMemories: live.length,
    supersessionIssues,
    staleSummaries,
    pendingErasures,
    overlapLeads: leads.slice(0, maxOverlapLeads),
    possibleOneTime,
  };
}

/** Runs `auditMemories` read-only over `store` for `principal.readable`. */
export async function runAudit(
  store: Store,
  principal: Principal,
  options: AuditOptions = {},
): Promise<AuditReport> {
  const scopes = [...new Set(principal.readable)];
  const owned = new Set(principal.owned ?? []);
  const retracted = scopes.filter((scope) => owned.has(scope));
  const pendingErasures = await store.pendingErasureCount();
  const records =
    store.auditRecords !== undefined
      ? await store.auditRecords({
          scopes,
          ...(retracted.length === 0 ? {} : { retracted }),
        })
      : await store.recall({
          scopes,
          limit: 100_000,
          ...(retracted.length === 0 ? {} : { retracted }),
        });
  return auditMemories(records, scopes, pendingErasures, options);
}

/** Formats an `AuditReport` as concise human-readable Markdown. */
export function formatAuditMarkdown(report: AuditReport): string {
  const lines: string[] = [
    "# relembra audit",
    "",
    `- Scopes: ${report.scopes.length > 0 ? report.scopes.join(", ") : "(none)"}`,
    `- Memories inspected: ${report.totalMemories} (${report.liveMemories} live)`,
    `- Supersession issues: ${report.supersessionIssues.length}`,
    `- Stale summaries: ${report.staleSummaries.length}`,
    `- Pending erasures: ${report.pendingErasures.work} redaction(s), ${report.pendingErasures.carriers} carrier(s)`,
    `- Overlap review leads (advisory): ${report.overlapLeads.length}`,
    `- Possible one-time notes (advisory): ${report.possibleOneTime.length}`,
  ];
  if (report.supersessionIssues.length > 0) {
    lines.push("", "## Supersession issues");
    for (const issue of report.supersessionIssues) {
      lines.push(`- \`${issue.memoryId}\` (${issue.kind}): ${issue.chain.join(" -> ")}`);
    }
  }
  if (report.staleSummaries.length > 0) {
    lines.push("", "## Stale summaries");
    for (const issue of report.staleSummaries) {
      lines.push(
        `- \`${issue.summaryId}\` source \`${issue.sourceId}@${issue.expectedRevision}\` (${issue.reason})`,
      );
    }
  }
  if (report.overlapLeads.length > 0) {
    lines.push("", "## Overlap review leads (advisory, similarity is not contradiction)");
    for (const lead of report.overlapLeads) {
      lines.push(
        `- \`${lead.memoryIds[0]}\` & \`${lead.memoryIds[1]}\` (jaccard ${lead.jaccard.toFixed(3)}, scope \`${lead.scope}\`)`,
      );
    }
  }
  if (report.possibleOneTime.length > 0) {
    lines.push("", "## Possible one-time notes (advisory)");
    for (const item of report.possibleOneTime) {
      lines.push(`- \`${item.memoryId}\` (${item.rule}, scope \`${item.scope}\`): ${item.text}`);
    }
  }
  return lines.join("\n");
}
