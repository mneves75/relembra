import { describe, expect, test } from "bun:test";
import { ImportError, type Principal } from "relembra";
import { importOptmem } from "../../src/optmem.js";
import { createMemoryStore } from "../../src/testing/memory-store.js";
import { provenance, SCOPE } from "../support.js";
import { forAll, type Gen } from "./support.js";

// Bug class: where a fixed-width OptMem log ends (bf090d9). docs/specs/bug-properties.md.

const importer: Principal = {
  id: "importer",
  readable: [SCOPE],
  writable: [SCOPE],
  promotable: [],
  owned: [SCOPE],
};

const encoder = new TextEncoder();

/** `count` plain records of `width` bytes: words, space padding, a newline. */
function records(rng: Gen, width: number, count: number): Uint8Array[] {
  return Array.from({ length: count }, () => {
    let text = rng.word();
    while (text.length < width - 12) text += ` ${rng.word()}`;
    const padded = text
      .slice(0, width - 2)
      .trimEnd()
      .padEnd(width - 1, " ");
    return encoder.encode(`${padded}\n`);
  });
}

function concat(parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, part) => n + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

/** `length` non-zero bytes with no newline: a record a crash cut short. */
function cut(rng: Gen, length: number): Uint8Array {
  return encoder.encode(rng.chars("abcdefghij ", length));
}

type Tail = "zeros" | "cut" | "cut-then-zeros" | "embedded-newline" | "unterminated-then-cut";

/** What a crash can leave after the last whole record, and two tails no crash leaves. */
function tail(rng: Gen, width: number, kind: Tail): Uint8Array {
  const zeros = (n: number) => new Uint8Array(n);
  switch (kind) {
    case "zeros":
      return zeros(rng.between(1, width * rng.between(1, 4)));
    case "cut":
      return cut(rng, rng.between(1, width - 1));
    case "cut-then-zeros": {
      const length = rng.between(1, width - 1);
      return concat([cut(rng, length), zeros(width - length + rng.between(0, width * 2))]);
    }
    case "embedded-newline": {
      // A short record: its newline sits inside a chunk, so every boundary after it is off.
      const length = rng.between(1, width - 2);
      const after = rng.between(1, width - length - 1);
      return concat([cut(rng, length), encoder.encode("\n"), cut(rng, after)]);
    }
    case "unterminated-then-cut":
      // A whole chunk with no newline, then the cut final record: not the last chunk, not a crash.
      return concat([cut(rng, width), cut(rng, rng.between(1, width - 1))]);
  }
}

describe("optmem import: the end of a log (bf090d9)", () => {
  test("crash tails are dropped; misaligned or unterminated chunks are not-optmem", async () => {
    await forAll("optmem-log-tail", 300, async (rng) => {
      const width = rng.between(24, 72);
      const count = rng.between(1, 6);
      const kind = rng.pick<Tail>([
        "zeros",
        "cut",
        "cut-then-zeros",
        "embedded-newline",
        "unterminated-then-cut",
      ]);
      const log = concat([...records(rng, width, count), tail(rng, width, kind)]);
      const run = () =>
        importOptmem(createMemoryStore(), importer, {
          scope: SCOPE,
          store: "notes",
          log,
          clock: { now: () => 1_700_000_000_000 },
          provenance,
        });
      if (kind === "embedded-newline" || kind === "unterminated-then-cut") {
        let error: unknown;
        try {
          await run();
        } catch (caught) {
          error = caught;
        }
        expect(error).toBeInstanceOf(ImportError);
        expect((error as ImportError).reason).toBe("not-optmem");
      } else {
        const report = await run();
        expect({ imported: report.imported, refused: report.refused }).toEqual({
          imported: count,
          refused: [],
        });
      }
    });
  });
});
