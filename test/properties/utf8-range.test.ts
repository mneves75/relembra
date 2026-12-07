import { describe, expect, test } from "bun:test";
import { MIN_UTF8_RANGE_BYTES, sliceUtf8 } from "../../src/utf8-range.js";
import { forAll } from "./support.js";

const encoder = new TextEncoder();

// Mix of 1-byte ASCII, 2-byte Latin, 3-byte symbols/CJK/BOM, and 4-byte / ZWJ sequences.
const TOKENS = ["a", " ", "ç", "ã", "é", "—", "€", "漢", "\uFEFF", "😀", "🧪", "👩🏽‍🔬"] as const;

function randomMultibyteText(
  rng: Parameters<Parameters<typeof forAll>[2]>[0],
  maxLen = 28,
): string {
  const count = rng.between(0, maxLen);
  let out = "";
  for (let i = 0; i < count; i++) out += rng.pick(TOKENS);
  return out;
}

describe("sliceUtf8: byte-boundary slicing never splits a code point", () => {
  test("every byte offset and budget yields well-formed slices matching exact UTF-8 spans", async () => {
    await forAll("utf8-slice-bounds", 300, (rng) => {
      const text = randomMultibyteText(rng);
      const fullBytes = encoder.encode(text);
      const offsetBytes = rng.between(0, fullBytes.length + 5);
      const maxBytes = rng.between(MIN_UTF8_RANGE_BYTES, 48);

      const slice = sliceUtf8(text, { offsetBytes, maxBytes });
      expect(slice.totalBytes).toBe(fullBytes.length);
      expect(slice.startByte).toBeGreaterThanOrEqual(0);
      expect(slice.startByte).toBeLessThanOrEqual(slice.endByte);
      expect(slice.endByte).toBeLessThanOrEqual(fullBytes.length);
      expect(slice.byteLength).toBe(slice.endByte - slice.startByte);
      expect(slice.byteLength).toBeLessThanOrEqual(maxBytes);
      expect(slice.text.isWellFormed()).toBe(true);
      expect(slice.text.includes("\uFFFD")).toBe(false);
      expect(encoder.encode(slice.text)).toEqual(
        fullBytes.subarray(slice.startByte, slice.endByte),
      );
      expect(slice.truncatedBefore).toBe(slice.startByte > 0);
      expect(slice.truncatedAfter).toBe(slice.endByte < fullBytes.length);
      expect(slice.nextOffset).toBe(slice.truncatedAfter ? slice.endByte : undefined);
    });
  });

  test("stepping pages via nextOffset reconstructs the exact original string with zero byte loss", async () => {
    await forAll("utf8-slice-pagination", 200, (rng) => {
      const text = randomMultibyteText(rng, 32);
      const maxBytes = rng.between(MIN_UTF8_RANGE_BYTES, 16);
      const pages: ReturnType<typeof sliceUtf8>[] = [];
      let offsetBytes: number | undefined = 0;
      for (let guard = 0; guard < 200; guard++) {
        const page = sliceUtf8(text, { offsetBytes, maxBytes });
        pages.push(page);
        if (page.nextOffset === undefined) break;
        expect(page.truncatedAfter).toBe(true);
        expect(page.nextOffset).toBe(page.endByte);
        expect(page.nextOffset).toBeGreaterThan(offsetBytes);
        offsetBytes = page.nextOffset;
      }
      expect(pages.at(-1)?.truncatedAfter).toBe(false);
      expect(pages.at(-1)?.nextOffset).toBeUndefined();
      for (let i = 1; i < pages.length; i++) {
        expect(pages[i]?.startByte).toBe(pages[i - 1]?.endByte);
      }
      expect(pages.map((p) => p.text).join("")).toBe(text);
    });
  });

  test("rounds mid-scalar offsets down to the leading byte and exposes nextOffset", () => {
    for (const midOffset of [0, 1, 2, 3]) {
      expect(sliceUtf8("😀A", { offsetBytes: midOffset, maxBytes: 4 })).toEqual({
        text: "😀",
        startByte: 0,
        endByte: 4,
        byteLength: 4,
        totalBytes: 5,
        truncatedBefore: false,
        truncatedAfter: true,
        nextOffset: 4,
      });
    }
    expect(sliceUtf8("😀A", { offsetBytes: 4, maxBytes: 4 })).toEqual({
      text: "A",
      startByte: 4,
      endByte: 5,
      byteLength: 1,
      totalBytes: 5,
      truncatedBefore: true,
      truncatedAfter: false,
      nextOffset: undefined,
    });
  });

  test("preserves U+FEFF at offset 0 and internal offsets without dropping BOM bytes", () => {
    expect(sliceUtf8("\uFEFFabc", { offsetBytes: 0, maxBytes: 4 })).toEqual({
      text: "\uFEFFa",
      startByte: 0,
      endByte: 4,
      byteLength: 4,
      totalBytes: 6,
      truncatedBefore: false,
      truncatedAfter: true,
      nextOffset: 4,
    });
    expect(sliceUtf8("a\uFEFFbc", { offsetBytes: 1, maxBytes: 4 })).toEqual({
      text: "\uFEFFb",
      startByte: 1,
      endByte: 5,
      byteLength: 4,
      totalBytes: 6,
      truncatedBefore: true,
      truncatedAfter: true,
      nextOffset: 5,
    });
  });

  test("refuses lone surrogates, invalid offsets and budgets smaller than MIN_UTF8_RANGE_BYTES", () => {
    expect(MIN_UTF8_RANGE_BYTES).toBe(4);
    expect(sliceUtf8("", { maxBytes: MIN_UTF8_RANGE_BYTES })).toEqual({
      text: "",
      startByte: 0,
      endByte: 0,
      byteLength: 0,
      totalBytes: 0,
      truncatedBefore: false,
      truncatedAfter: false,
      nextOffset: undefined,
    });
    expect(() => sliceUtf8("\uD800", { maxBytes: 8 })).toThrow(TypeError);
    expect(() => sliceUtf8(42 as unknown as string, { maxBytes: 8 })).toThrow(TypeError);
    for (const badOffset of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => sliceUtf8("abc", { offsetBytes: badOffset, maxBytes: 4 })).toThrow(RangeError);
    }
    for (const badMax of [0, 3, 3.5, -4, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => sliceUtf8("abc", { maxBytes: badMax })).toThrow(RangeError);
    }
  });
});
