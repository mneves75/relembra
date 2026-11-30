import { describe, expect, test } from "bun:test";
import { ImportError, importJsonl, type Principal, ScopeDeniedError, type Store } from "relembra";
import { createMemoryStore } from "../../src/testing/memory-store.js";
import { MAX_IMPORT_BYTES, MAX_IMPORT_EVENTS, MAX_IMPORT_LINE_BYTES } from "../../src/transfer.js";
import { RELEMBRA_VERSION } from "../../src/version.js";
import { OTHER_SCOPE, SCOPE } from "../support.js";
import { forAll, type Gen } from "./support.js";

// Bug class: what an import checks before it takes the store's write lock (c3a7b8b, bf090d9).
// docs/specs/bug-properties.md.

function header(scopes: readonly string[]): string {
  return JSON.stringify({ export: "relembra", format: 2, relembra: RELEMBRA_VERSION, scopes });
}

async function refusal(run: () => unknown): Promise<unknown> {
  try {
    await run();
  } catch (error) {
    return error;
  }
  return undefined;
}

/** `store`, counting the transactions opened on it. */
function counted(store: Store): { store: Store; transactions: () => number } {
  let opened = 0;
  const wrapped = new Proxy(store, {
    get(target, prop) {
      const value = Reflect.get(target, prop);
      if (typeof value !== "function") return value;
      if (prop === "transaction") {
        return (...args: unknown[]) => {
          opened++;
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
      }
      return value.bind(target);
    },
  });
  return { store: wrapped, transactions: () => opened };
}

/** Event lines no import would accept: malformed, oversized or too many. */
function body(rng: Gen): string[] {
  return rng.pick([
    () => Array.from({ length: rng.between(1, 5) }, () => `{"kind":"${rng.word()}"`),
    () => ["x".repeat(MAX_IMPORT_LINE_BYTES + rng.between(1, 100))],
    () => Array.from({ length: MAX_IMPORT_EVENTS + rng.between(1, 3) }, () => "{}"),
    () => [],
  ])();
}

describe("import: rights before the lock (c3a7b8b)", () => {
  test("an importer without own or write on a header scope never opens a transaction", async () => {
    await forAll("import-rights-before-lock", 40, async (rng) => {
      const scopes = rng.shuffle([SCOPE, OTHER_SCOPE]).slice(0, rng.between(1, 2));
      const denied = rng.pick(scopes);
      const lacks = rng.pick(["own", "write"] as const);
      const importer: Principal = {
        id: "importer",
        readable: scopes,
        writable: lacks === "write" ? scopes.filter((s) => s !== denied) : scopes,
        promotable: [],
        owned: lacks === "own" ? scopes.filter((s) => s !== denied) : scopes,
      };
      const { store, transactions } = counted(createMemoryStore());
      const jsonl = [header(scopes), ...body(rng)].join("\n");
      const error = await refusal(() => importJsonl(store, importer, jsonl));
      expect(error).toBeInstanceOf(ScopeDeniedError);
      expect((error as ScopeDeniedError).access).toBe(lacks);
      expect(transactions()).toBe(0);
    });
  });
});

describe("import: the file cap counts bytes that are there (bf090d9)", () => {
  test("a file is too large exactly when its UTF-8 bytes exceed the cap", async () => {
    await forAll("import-file-cap-boundary", 1, async (rng) => {
      const first = header([SCOPE]);
      const fillers = rng.between(257, 270);
      const sizes: [number, boolean][] = [
        // The case the bug refused: exactly the cap, no trailing newline.
        [MAX_IMPORT_BYTES, false],
        [MAX_IMPORT_BYTES + 1, rng.bool()],
        [MAX_IMPORT_BYTES - rng.between(0, 1), true],
      ];
      for (const [total, trailing] of sizes) {
        // Line 1, then `fillers` lines, each ending in a newline except, maybe, the last.
        let rest = total - first.length - fillers - (trailing ? 1 : 0);
        const lines = [first];
        for (let i = fillers; i > 0; i--) {
          const bytes = Math.ceil(rest / i);
          rest -= bytes;
          // Two-byte characters make the UTF-16 length and the UTF-8 size differ.
          const wide = Math.min(rng.int(200), Math.floor(bytes / 2));
          lines.push("é".repeat(wide) + "x".repeat(bytes - 2 * wide));
        }
        const jsonl = lines.join("\n") + (trailing ? "\n" : "");
        expect(Buffer.byteLength(jsonl)).toBe(total);
        const error = await refusal(() =>
          importJsonl(
            createMemoryStore(),
            { id: "o", readable: [SCOPE], writable: [SCOPE], promotable: [], owned: [SCOPE] },
            jsonl,
          ),
        );
        expect(error).toBeInstanceOf(ImportError);
        const { reason, line, detail } = error as ImportError;
        expect({ total, trailing, reason, line, detail }).toEqual(
          total > MAX_IMPORT_BYTES
            ? { total, trailing, reason: "too-large", line: 0, detail: "file" }
            : { total, trailing, reason: "malformed", line: 2, detail: undefined },
        );
      }
    });
  });
});
