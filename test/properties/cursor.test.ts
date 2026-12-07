import { describe, expect, test } from "bun:test";
import { decodeEventCursor, encodeEventCursor } from "../../src/cursor.js";
import { CursorError } from "../../src/errors.js";
import type { Event, Principal } from "../../src/model.js";
import { createRelembra } from "../../src/relembra.js";
import { createMemoryStore } from "../../src/testing/index.js";
import {
  exportJsonl,
  exportJsonlPage,
  importJsonl,
  MAX_EXPORT_PAGE_LIMIT,
} from "../../src/transfer.js";
import { forAll } from "./support.js";

const toBase64Url = (text: string): string =>
  Buffer.from(text, "utf8")
    .toString("base64")
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");

describe("event cursors: opaque, scope-bound and strictly validated", () => {
  test("round-trips positive safe integers and treats scope order/duplicates as the same scope set", async () => {
    await forAll("cursor-round-trip", 200, (rng) => {
      const seq = rng.between(1, 10_000_000);
      const count = rng.between(1, 4);
      const scopes = Array.from({ length: count }, (_, i) => `org/${rng.word()}-${i}`);
      const cursor = encodeEventCursor({ seq, scopes });
      expect(cursor.startsWith("rlmc1_")).toBe(true);
      expect(cursor).not.toContain("=");
      expect(decodeEventCursor(cursor, rng.shuffle([...scopes, scopes[0] as string]))).toBe(seq);
    });
  });

  test("refuses malformed, raw-integer, padded, non-canonical and tampered cursors", () => {
    const valid = encodeEventCursor({ seq: 7, scopes: ["proj/a"] });
    const rawPayload = valid.slice("rlmc1_".length);
    const parsed = JSON.parse(Buffer.from(rawPayload, "base64url").toString("utf8")) as {
      v: number;
      s: number;
      h: string;
    };

    // Flip ONLY bit 0 of the final base64url character: valid length (51 chars = 38 bytes), valid
    // JSON after naive base64url decode, but non-zero unused trailing padding bits.
    const b64url = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    const lastIdx = b64url.indexOf(valid.at(-1) as string);
    const flippedLastChar = `${valid.slice(0, -1)}${b64url[lastIdx ^ 1]}`;

    const badCursors = [
      "",
      "7",
      "0",
      rawPayload,
      `other_${rawPayload}`,
      `${valid}=`,
      `${valid}!`,
      "rlmc1_A", // impossible length % 4 === 1
      `rlmc1_${flippedLastChar.slice("rlmc1_".length)}`,
      `rlmc1_${"a".repeat(300)}`,
      `rlmc1_${toBase64Url("not-json")}`,
      `rlmc1_${toBase64Url(JSON.stringify({ ...parsed, v: 2 }))}`,
      `rlmc1_${toBase64Url(JSON.stringify({ ...parsed, s: 0 }))}`,
      `rlmc1_${toBase64Url(JSON.stringify({ ...parsed, s: -3 }))}`,
      `rlmc1_${toBase64Url(JSON.stringify({ ...parsed, s: Number.MAX_SAFE_INTEGER + 1 }))}`,
      `rlmc1_${toBase64Url(JSON.stringify({ ...parsed, h: "zz" }))}`,
      `rlmc1_${toBase64Url(JSON.stringify({ ...parsed, extra: 1 }))}`,
    ];

    for (const bad of badCursors) {
      let caught: unknown;
      try {
        decodeEventCursor(bad, ["proj/a"]);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(CursorError);
      expect((caught as CursorError).rule).toBe("malformed");
    }
  });

  test("refuses valid cursors reused across different scope sets", () => {
    const scopeA = encodeEventCursor({ seq: 5, scopes: ["proj/a"] });
    const both = encodeEventCursor({ seq: 5, scopes: ["proj/a", "proj/b"] });

    for (const [cursor, target] of [
      [scopeA, ["proj/b"]],
      [scopeA, ["proj/a", "proj/b"]],
      [both, ["proj/a"]],
      // Length-prefix collision guard: ["a\0b"] vs ["a", "b"].
      [encodeEventCursor({ seq: 1, scopes: ["a\0b"] }), ["a", "b"]],
    ] as const) {
      let caught: unknown;
      try {
        decodeEventCursor(cursor, target);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(CursorError);
      expect((caught as CursorError).rule).toBe("scope-mismatch");
    }
  });
});

describe("exportJsonlPage: resumable cursor pagination matching full exportJsonl", () => {
  const provenance = { agent: "a", harness: "h", model: "m", host: "h" };

  test("walks pages across mixed event kinds and replays identically into an empty store", async () => {
    const scopeA = "page/alpha";
    const scopeB = "page/beta";
    const owner: Principal = {
      id: "owner-1",
      readable: [scopeA, scopeB],
      writable: [scopeA, scopeB],
      promotable: [],
      pinnable: [scopeA, scopeB],
      owned: [scopeA, scopeB],
    };
    const source = createMemoryStore();
    const relembra = createRelembra({ store: source, policy: () => owner });
    const m1 = await relembra.note(null, {
      scope: scopeA,
      text: "First note in alpha.",
      provenance,
    });
    const m2 = await relembra.note(null, {
      scope: scopeB,
      text: "Second note in beta.",
      provenance,
    });
    const m3 = await relembra.note(null, { scope: scopeA, text: "To be redacted.", provenance });
    const m4 = await relembra.note(null, { scope: scopeA, text: "To be retracted.", provenance });
    await relembra.redact(null, { memoryId: m3.id });
    await relembra.retract(null, { memoryId: m4.id });
    await relembra.supersede(null, {
      memoryId: m1.id,
      text: "Superseding alpha note.",
      provenance,
    });
    expect(m2.id).toBeTruthy();

    const full = await exportJsonl(source, owner);
    const fullEvents = full
      .split("\n")
      .slice(1, -1)
      .map((line) => JSON.parse(line) as Event);
    expect(fullEvents.length).toBeGreaterThanOrEqual(7);

    // Check every page size 1..5, including exact divisor boundaries (e.g. total length).
    for (const limit of [1, 2, 3, fullEvents.length, fullEvents.length + 1]) {
      const collected: Event[] = [];
      let after: string | undefined;
      for (;;) {
        const page = await exportJsonlPage(source, owner, { limit, after });
        expect(page.jsonl.endsWith("\n")).toBe(true);
        const lines = page.jsonl.split("\n").slice(0, -1);
        expect(lines.length).toBe(page.events.length + 1);
        collected.push(...page.events);
        if (!page.hasMore) {
          expect(page.nextCursor).toBeUndefined();
          break;
        }
        expect(page.nextCursor).toBeDefined();
        after = page.nextCursor;
      }
      expect(collected).toEqual(fullEvents);
    }

    // Reassembling pages (header once + each page's event lines) produces the exact JSONL for importJsonl.
    const assembledLines: string[] = [];
    let after: string | undefined;
    for (;;) {
      const page = await exportJsonlPage(source, owner, { limit: 2, after });
      const pageLines = page.jsonl.split("\n").slice(0, -1);
      if (assembledLines.length === 0) assembledLines.push(...pageLines);
      else assembledLines.push(...pageLines.slice(1));
      if (!page.hasMore) break;
      after = page.nextCursor;
    }
    const target = createMemoryStore();
    await importJsonl(target, owner, `${assembledLines.join("\n")}\n`);
    const targetRelembra = createRelembra({ store: target, policy: () => owner });
    expect(await targetRelembra.recall(null, { includeRetracted: true })).toEqual(
      await relembra.recall(null, { includeRetracted: true }),
    );

    // Cross-scope cursor or invalid limits are refused cleanly.
    const alphaPage = await exportJsonlPage(source, owner, { scope: scopeA, limit: 1 });
    await expect(
      exportJsonlPage(source, owner, { scope: scopeB, after: alphaPage.nextCursor }),
    ).rejects.toThrow(CursorError);
    for (const badLimit of [0, -1, 1.5, MAX_EXPORT_PAGE_LIMIT + 1]) {
      await expect(exportJsonlPage(source, owner, { limit: badLimit })).rejects.toThrow(RangeError);
    }
  });
});
