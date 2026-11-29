import { describe, expect, test } from "bun:test";
import {
  createRelembra,
  exportJsonl,
  ImportError,
  importJsonl,
  type Principal,
  type SourceRevision,
  type Store,
  type StoredMemory,
  type StoreTransaction,
  type Trust,
} from "relembra";
import { MAX_EPOCH_MS } from "../../src/relembra.js";
import { createMemoryStore } from "../../src/testing/memory-store.js";
import { MAX_IMPORT_SKEW_MS } from "../../src/transfer.js";
import { RELEMBRA_VERSION } from "../../src/version.js";
import { OTHER_SCOPE, provenance, SCOPE } from "../support.js";
import { forAll, type Gen } from "./support.js";

// Bug classes: JSONL export/import replay and bounds (bf090d9, 720974b, e813db7, c3a7b8b).
// docs/specs/bug-properties.md.

const SCOPES = [SCOPE, OTHER_SCOPE];
const TRUSTS = ["owner", "agent", "untrusted"];

function principal(scopes: readonly string[] = SCOPES, id = "owner"): Principal {
  return {
    id,
    readable: scopes,
    writable: scopes,
    promotable: scopes,
    pinnable: scopes,
    owned: scopes,
    trustCeiling: "owner",
  };
}

type Line = Record<string, unknown>;

/** Builds event lines; `file` numbers them in order, so tests reorder freely. */
function lines(rng: Gen, at = 1_700_000_000_000) {
  let op = 0;
  let id = 0;
  const revision = (text: string) => ({
    number: 1,
    text,
    at,
    provenance: {
      agent: "a",
      harness: "h",
      model: "m",
      host: "x",
      trust: "agent",
      opId: `op-${op++}`,
    },
  });
  const words = () => Array.from({ length: rng.between(2, 5) }, () => rng.word()).join(" ");
  const base = (kind: string, memoryId: string, scope: string, format = 1) => ({
    format,
    kind,
    memoryId,
    scope,
    principalId: "owner",
  });
  return {
    freshId: () => `m-${rng.word()}-${id++}`,
    note: (memoryId: string, scope: string, text = words()): Line => ({
      ...base("note", memoryId, scope),
      pinned: false,
      revision: revision(text),
    }),
    redactedNote: (memoryId: string, scope: string): Line => ({
      ...base("note", memoryId, scope),
      pinned: false,
      redacted: true,
    }),
    redactedSummary: (memoryId: string, scope: string, sources: readonly string[]): Line => ({
      ...base("summarize", memoryId, scope),
      sources: sources.map((source) => ({ memoryId: source, revision: 1 })),
      redacted: true,
    }),
    summary: (memoryId: string, scope: string, sources: readonly string[]): Line => ({
      ...base("summarize", memoryId, scope),
      sources: sources.map((source) => ({ memoryId: source, revision: 1 })),
      revision: revision(words()),
    }),
    promote: (memoryId: string, scope: string, origin: string, text: string): Line => ({
      ...base("promote", memoryId, scope, 2),
      origin: { memoryId: origin, revision: 1 },
      revision: revision(text),
    }),
    retract: (memoryId: string, scope: string): Line => base("retract", memoryId, scope),
    supersede: (memoryId: string, scope: string, by: string): Line => ({
      ...base("supersede", memoryId, scope),
      by,
    }),
    redact: (
      memoryId: string,
      scope: string,
      cause = "request",
      principalId: string | null = "owner",
    ): Line => ({
      ...base("redact", memoryId, scope),
      cause,
      principalId,
    }),
    words,
  };
}

function file(scopes: readonly string[], events: readonly Line[]): string {
  const header = { export: "relembra", format: 2, relembra: RELEMBRA_VERSION, scopes };
  const body = events.map((event, i) => JSON.stringify({ ...event, seq: i + 1 }));
  return `${[JSON.stringify(header), ...body].join("\n")}\n`;
}

async function refusal(run: () => unknown): Promise<unknown> {
  try {
    await run();
  } catch (error) {
    return error;
  }
  return undefined;
}

function importRule(error: unknown) {
  expect(error).toBeInstanceOf(ImportError);
  const { reason, line, detail } = error as ImportError;
  return { reason, line, detail };
}

async function storeEvents(store: Store) {
  return store.events({ scopes: SCOPES });
}

/** `count` live notes in random scopes, as unrelated history around the lines under test. */
function noise(rng: Gen, build: ReturnType<typeof lines>, count: number): Line[] {
  return Array.from({ length: count }, () => build.note(build.freshId(), rng.pick(SCOPES)));
}

/** Inserts `items` in order at random places in `around`. */
function interleave(rng: Gen, around: readonly Line[], items: readonly Line[]): Line[] {
  const out = [...around];
  let floor = 0;
  for (const item of items) {
    const at = rng.between(floor, out.length);
    out.splice(at, 0, item);
    floor = at + 1;
  }
  return out;
}

describe("import replay of redacted forms (bf090d9, 720974b)", () => {
  test("a live line for an id awaiting its redact line is refused", async () => {
    await forAll("import-awaiting-tombstone", 100, async (rng) => {
      const build = lines(rng);
      const id = build.freshId();
      const scope = rng.pick(SCOPES);
      const liveScope = rng.pick(SCOPES);
      const live = rng.bool()
        ? build.note(id, liveScope)
        : build.summary(id, liveScope, [build.freshId()]);
      const events = interleave(rng, noise(rng, build, rng.between(0, 5)), [
        build.redactedNote(id, scope),
        live,
        build.redact(id, scope),
      ]);
      const store = createMemoryStore();
      const error = await refusal(() => importJsonl(store, principal(), file(SCOPES, events)));
      expect(importRule(error)).toEqual({
        reason: liveScope === scope ? "malformed" : "conflict",
        line: events.indexOf(live) + 2,
        detail: undefined,
      });
      expect(await storeEvents(store)).toEqual([]);
    });
  });

  test("a retract repeated for a memory known only in redacted form is skipped", async () => {
    await forAll("import-second-retract", 100, async (rng) => {
      const build = lines(rng);
      const id = build.freshId();
      const scope = rng.pick(SCOPES);
      const retracts = rng.between(2, 4);
      const events = interleave(rng, noise(rng, build, rng.between(0, 5)), [
        build.redactedNote(id, scope),
        ...Array.from({ length: retracts }, () => build.retract(id, scope)),
        build.redact(id, scope),
      ]);
      const store = createMemoryStore();
      const report = await importJsonl(store, principal(), file(SCOPES, events));
      expect(report.skipped).toBe(retracts - 1);
      const kinds = (await storeEvents(store)).filter((e) => e.memoryId === id).map((e) => e.kind);
      expect(kinds).toEqual(["note", "retract", "redact"]);
    });
  });

  test("a redacted-form line over a stored live memory needs its redact line", async () => {
    await forAll("import-redacted-over-live", 100, async (rng) => {
      const build = lines(rng);
      const id = build.freshId();
      const scope = rng.pick(SCOPES);
      const store = createMemoryStore();
      await importJsonl(store, principal(), file(SCOPES, [build.note(id, scope)]));
      const withRedact = rng.bool();
      const own = [build.redactedNote(id, scope), ...(withRedact ? [build.redact(id, scope)] : [])];
      const events = interleave(rng, noise(rng, build, rng.between(0, 5)), own);
      const run = () => importJsonl(store, principal(), file(SCOPES, events));
      if (withRedact) {
        await run();
        const stored = await store.transaction((tx) => tx.memory(id));
        expect(stored?.status).toBe("redacted");
      } else {
        expect(importRule(await refusal(run))).toEqual({
          reason: "malformed",
          line: events.indexOf(own[0] as Line) + 2,
          detail: undefined,
        });
      }
    });
  });

  test("a source redact with no principal keeps principalId null", async () => {
    await forAll("import-source-redact-principal", 100, async (rng) => {
      const build = lines(rng);
      const source = build.freshId();
      const summary = build.freshId();
      const scope = rng.pick(SCOPES);
      const fileCause = rng.pick(["request", "retention"]);
      const summaryPrincipal = rng.bool() ? null : "owner";
      const events = interleave(rng, noise(rng, build, rng.between(0, 4)), [
        build.redactedNote(source, scope),
        build.redactedSummary(summary, scope, [source]),
        build.redact(source, scope, fileCause, fileCause === "retention" ? null : "owner"),
        build.redact(summary, scope, "source", summaryPrincipal),
      ]);
      const store = createMemoryStore();
      await importJsonl(store, principal(SCOPES, "importer"), file(SCOPES, events));
      const redact = (await storeEvents(store)).find(
        (e) => e.kind === "redact" && e.memoryId === summary,
      ) as { principalId?: unknown } | undefined;
      expect(redact?.principalId).toBe(summaryPrincipal === null ? null : "importer");
    });
  });
});

describe("import never tells one scope about another (720974b)", () => {
  test("a retract, supersede or redact of an id only another scope holds is malformed", async () => {
    await forAll("import-cross-scope-id", 80, async (rng) => {
      const build = lines(rng);
      const hidden = build.freshId();
      const store = createMemoryStore();
      await importJsonl(
        store,
        principal([OTHER_SCOPE], "neighbour"),
        file([OTHER_SCOPE], [build.note(hidden, OTHER_SCOPE)]),
      );
      const attempt = (id: string) => {
        const by = build.freshId();
        const line = rng.pick([
          () => build.retract(id, SCOPE),
          () => build.redact(id, SCOPE),
          () => build.supersede(id, SCOPE, by),
        ])();
        const before = [build.note(by, SCOPE), ...noise(rng, build, rng.between(0, 3))];
        return [...before, line].map((event) => ({ ...event, scope: SCOPE }));
      };
      const events = attempt(hidden);
      const control = events.map((event) =>
        "memoryId" in event && event.memoryId === hidden
          ? { ...event, memoryId: build.freshId() }
          : event,
      );
      const importer = principal([SCOPE], "importer");
      const hiddenError = importRule(
        await refusal(() => importJsonl(store, importer, file([SCOPE], events))),
      );
      const controlError = importRule(
        await refusal(() => importJsonl(createMemoryStore(), importer, file([SCOPE], control))),
      );
      expect(hiddenError).toEqual(controlError);
      expect(hiddenError.reason).toBe("malformed");
    });
  });
});

/** `store` with `memory` reads rewritten by `read`, as another backend might return them. */
function rereading(store: Store, read: (memory: StoredMemory) => StoredMemory): Store {
  const bound = (target: object, prop: string | symbol) => {
    const value = Reflect.get(target, prop);
    return typeof value === "function" ? value.bind(target) : value;
  };
  const wrapTx = (tx: StoreTransaction): StoreTransaction =>
    new Proxy(tx, {
      get(target, prop) {
        if (prop !== "memory") return bound(target, prop);
        return async (id: string) => {
          const memory = await target.memory(id);
          return memory === undefined ? undefined : read(memory);
        };
      },
    });
  return new Proxy(store, {
    get(target, prop) {
      if (prop !== "transaction") return bound(target, prop);
      return <T>(work: (tx: StoreTransaction) => Promise<T>) =>
        target.transaction((tx) => work(wrapTx(tx)));
    },
  });
}

/** A random history in both scopes: notes, summaries, copies, retracts and redacts. */
async function history(rng: Gen, store: Store): Promise<void> {
  const relembra = createRelembra({ store, policy: () => principal() });
  const live: { id: string; scope: string }[] = [];
  for (let i = rng.between(3, 10); i > 0; i--) {
    const text = Array.from({ length: rng.between(2, 5) }, () => rng.word()).join(" ");
    const action = live.length === 0 ? 0 : rng.int(5);
    if (action <= 1) {
      const scope = rng.pick(SCOPES);
      live.push({ id: (await relembra.note(null, { scope, text, provenance })).id, scope });
    } else if (action === 2) {
      // A summary's sources are in its own scope.
      const { scope } = rng.pick(live);
      const inScope = live.filter((memory) => memory.scope === scope);
      const sources = rng.shuffle(inScope).slice(0, rng.between(1, Math.min(3, inScope.length)));
      // A retract cascades to summaries, so `live` may name one that is gone: then nothing.
      const summary = relembra.submitSummary(null, {
        scope,
        sources: sources.map(({ id }) => ({ memoryId: id, revision: 1 })),
        text,
        provenance,
      });
      const memory = await summary.catch(() => undefined);
      if (memory !== undefined) live.push({ id: memory.id, scope });
    } else if (action === 3) {
      const origin = rng.pick(live);
      const scope = SCOPES.find((s) => s !== origin.scope) as string;
      await refusal(() =>
        relembra.promote(null, { memoryId: origin.id, revision: 1, scope, provenance }),
      );
    } else {
      const target = rng.pick(live);
      live.splice(live.indexOf(target), 1);
      await refusal(() =>
        rng.bool()
          ? relembra.retract(null, { memoryId: target.id })
          : relembra.redact(null, { memoryId: target.id }),
      );
    }
  }
}

describe("export and idempotent re-import (e813db7, bf090d9)", () => {
  test("an export for a principal that owns a scope twice imports", async () => {
    await forAll("export-duplicate-owned", 50, async (rng) => {
      const store = createMemoryStore();
      await history(rng, store);
      const owned = rng.shuffle([...SCOPES, ...SCOPES.filter(() => rng.bool())]);
      const exported = await exportJsonl(store, { ...principal(), owned });
      const report = await importJsonl(createMemoryStore(), principal(), exported);
      expect(report.imported + report.skipped).toBe(exported.trimEnd().split("\n").length - 1);
    });
  });

  test("re-importing a store's own export skips every line, whatever key order it reads", async () => {
    await forAll("import-idempotent-key-order", 60, async (rng) => {
      const store = createMemoryStore();
      await history(rng, store);
      const exported = await exportJsonl(store, principal());
      const flip = (link: SourceRevision): SourceRevision =>
        rng.bool() ? { revision: link.revision, memoryId: link.memoryId } : link;
      const reordered = rereading(store, (memory) =>
        memory.status === "redacted"
          ? memory
          : {
              ...memory,
              ...(memory.sources === undefined ? {} : { sources: memory.sources.map(flip) }),
              ...(memory.origin === undefined ? {} : { origin: flip(memory.origin) }),
            },
      );
      const report = await importJsonl(reordered, principal(), exported);
      expect(report.imported).toBe(0);
    });
  });
});

describe("import trust and time bounds (bf090d9)", () => {
  test("an imported summary or copy is never more trusted than its source reads", async () => {
    await forAll("import-trust-floor", 200, async (rng) => {
      const build = lines(rng);
      const source = build.freshId();
      const text = build.words();
      const scope = rng.pick(SCOPES);
      const store = createMemoryStore();
      await importJsonl(store, principal(), file(SCOPES, [build.note(source, scope, text)]));
      // A row whose trust is not a tier (damaged, or written by a foreign tool) reads as untrusted.
      const stored = rng.pick([...TRUSTS, "bogus", ""]);
      const damaged = rereading(store, (memory) =>
        memory.id !== source || memory.status === "redacted"
          ? memory
          : {
              ...memory,
              revision: {
                ...memory.revision,
                provenance: { ...memory.revision.provenance, trust: stored as Trust },
              },
            },
      );
      const derived = build.freshId();
      const line = rng.bool()
        ? build.summary(derived, scope, [source])
        : build.promote(derived, SCOPES.find((s) => s !== scope) as string, source, text);
      await importJsonl(damaged, principal(), file(SCOPES, [line]));
      const memory = await store.transaction((tx) => tx.memory(derived));
      const trust = memory?.status === "redacted" ? undefined : memory?.revision.provenance.trust;
      const floor = stored === "owner" || stored === "agent" ? stored : "untrusted";
      expect(TRUSTS).toContain(trust as string);
      expect(TRUSTS.indexOf(trust as string)).toBeGreaterThanOrEqual(TRUSTS.indexOf(floor));
    });
  });

  test("near the end of time, a revision after the last valid epoch ms is future-time", async () => {
    await forAll("import-skew-clamp", 200, async (rng) => {
      const now = MAX_EPOCH_MS - rng.between(0, MAX_IMPORT_SKEW_MS);
      const at = rng.bool()
        ? MAX_EPOCH_MS + rng.between(1, MAX_IMPORT_SKEW_MS)
        : rng.between(now - 1_000_000, MAX_EPOCH_MS);
      const build = lines(rng, at);
      const run = () =>
        importJsonl(
          createMemoryStore(),
          principal(),
          file(SCOPES, [build.note(build.freshId(), SCOPE)]),
          {
            clock: { now: () => now },
          },
        );
      if (at > MAX_EPOCH_MS) {
        expect(importRule(await refusal(run))).toEqual({
          reason: "future-time",
          line: 2,
          detail: undefined,
        });
      } else expect((await run()).imported).toBe(1);
    });
  });
});
