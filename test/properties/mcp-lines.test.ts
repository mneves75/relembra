import { describe, expect, test } from "bun:test";
import { type Frame, LineSplitter } from "../../src/cli/mcp-lines.js";
import { forAll, type Gen } from "./support.js";

// Bug class: MCP stdio byte-stream framing across arbitrary chunk boundaries, UTF-8 validity,
// CRLF handling, oversized discarding, and end() reset. docs/specs/bug-properties.md.

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

const VALID_SNIPPETS = [
  "",
  "a",
  '{"jsonrpc":"2.0","id":1}',
  "café",
  "ação",
  "€",
  "😀🎉",
  "\ufeffBOM",
  "hello\rworld",
  "  spaces  ",
];

const INVALID_UTF8_SEQS = [
  new Uint8Array([0xff]),
  new Uint8Array([0x80]),
  new Uint8Array([0xc3, 0x28]),
  new Uint8Array([0xe2, 0x82]),
  new Uint8Array([0xf0, 0x9f, 0x98]),
  new Uint8Array([0xed, 0xa0, 0x80]), // UTF-16 high surrogate encoded in CESU-8
  new Uint8Array([0xc0, 0xaf]), // overlong slash
];

function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, p) => sum + p.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function buildStream(rng: Gen, maxBytes: number): Uint8Array {
  const parts: Uint8Array[] = [];
  const lineCount = rng.between(0, 12);
  for (let i = 0; i < lineCount; i++) {
    const kind = rng.int(5);
    let body: Uint8Array;
    if (kind === 0) {
      // Empty line.
      body = new Uint8Array(0);
    } else if (kind === 1) {
      // Invalid UTF-8 embedded in valid text.
      const prefix = encoder.encode(rng.pick(VALID_SNIPPETS));
      const bad = rng.pick(INVALID_UTF8_SEQS);
      const suffix = encoder.encode(rng.pick(VALID_SNIPPETS));
      body = concatBytes([prefix, bad, suffix]);
    } else if (kind === 2) {
      // Boundary around maxBytes: maxBytes - 1, maxBytes, maxBytes + 1, or much larger.
      const targetLen = rng.pick([
        Math.max(0, maxBytes - 1),
        maxBytes,
        maxBytes + 1,
        maxBytes + rng.between(2, 40),
      ]);
      const base = encoder.encode("é😀a");
      body = new Uint8Array(targetLen);
      for (let j = 0; j < targetLen; j++) {
        // If testing oversized, allow occasional invalid UTF-8 too (oversized still wins).
        body[j] = targetLen > maxBytes && rng.int(4) === 0 ? 0xff : (base[j % base.length] ?? 0x61);
      }
      // Make sure boundary <= maxBytes lines are valid UTF-8 unless invalid was chosen.
      if (targetLen <= maxBytes) {
        body = new Uint8Array(targetLen).fill(0x61);
      }
    } else {
      const text = Array.from({ length: rng.between(1, 4) }, () => rng.pick(VALID_SNIPPETS)).join(
        " ",
      );
      body = encoder.encode(text);
    }
    parts.push(body);
    if (rng.bool()) parts.push(new Uint8Array([0x0d])); // CR before LF
    parts.push(new Uint8Array([0x0a]));
  }

  // Optional unterminated trailing bytes (either within cap or oversized).
  if (rng.bool()) {
    const mode = rng.int(4);
    if (mode === 0) {
      parts.push(new Uint8Array(maxBytes).fill(0x62));
    } else if (mode === 1) {
      parts.push(new Uint8Array(maxBytes + rng.between(1, 25)).fill(0x63));
    } else if (mode === 2) {
      parts.push(new Uint8Array([0x0d]));
    } else {
      parts.push(encoder.encode(rng.pick(VALID_SNIPPETS)));
    }
  }
  return concatBytes(parts);
}

function oracle(stream: Uint8Array, maxBytes: number): { frames: Frame[]; partialBytes: number } {
  const frames: Frame[] = [];
  let start = 0;
  while (start < stream.length) {
    const nl = stream.indexOf(0x0a, start);
    if (nl < 0) break;
    let line = stream.subarray(start, nl);
    if (line.length > maxBytes) {
      frames.push({ kind: "oversized" });
    } else {
      if (line.length > 0 && line[line.length - 1] === 0x0d) {
        line = line.subarray(0, -1);
      }
      try {
        frames.push({ kind: "line", text: decoder.decode(line) });
      } catch {
        frames.push({ kind: "ill-formed" });
      }
    }
    start = nl + 1;
  }
  const trailingLen = stream.length - start;
  const partialBytes = trailingLen > maxBytes ? 0 : trailingLen;
  return { frames, partialBytes };
}

function feedPartitioned(
  splitter: LineSplitter,
  stream: Uint8Array,
  cuts: readonly number[],
  mutateAfterPush = false,
): { frames: Frame[]; partialBytes: number } {
  const frames: Frame[] = [];
  let prev = 0;
  for (const cut of [...cuts, stream.length]) {
    const chunk = stream.subarray(prev, cut).slice();
    frames.push(...splitter.push(chunk));
    if (mutateAfterPush) chunk.fill(0x00);
    prev = cut;
  }
  const { partialBytes } = splitter.end();
  return { frames, partialBytes };
}

describe("mcp-lines: LineSplitter chunk-partition invariance and end() reset", () => {
  test("produces the exact same Frame sequence across arbitrary chunk splits and 1-byte chunks", async () => {
    await forAll("mcp-lines-chunk-invariance", 300, (rng) => {
      const maxBytes = rng.between(4, 48);
      const stream = buildStream(rng, maxBytes);
      const expected = oracle(stream, maxBytes);

      // 1. Whole stream in one chunk.
      const whole = feedPartitioned(new LineSplitter(maxBytes), stream, []);
      expect(whole).toEqual(expected);

      // 2. Random chunk boundaries (including empty chunks and buffer mutation after push).
      const cuts: number[] = [];
      let pos = 0;
      while (pos < stream.length) {
        pos += rng.between(0, 7);
        if (pos < stream.length) cuts.push(pos);
      }
      const randomSplit = feedPartitioned(new LineSplitter(maxBytes), stream, cuts, true);
      expect(randomSplit).toEqual(expected);

      // 3. 1-byte chunks (every byte boundary, including inside multi-byte UTF-8 and CRLF).
      const singleByteCuts = Array.from(
        { length: Math.max(0, stream.length - 1) },
        (_, i) => i + 1,
      );
      const oneByte = feedPartitioned(new LineSplitter(maxBytes), stream, singleByteCuts);
      expect(oneByte).toEqual(expected);
    });
  });

  test("reusing a Node Buffer cannot overwrite an unterminated line", async () => {
    await forAll("mcp-lines-buffer-ownership", 128, (rng) => {
      const text = rng.word() + rng.pick(VALID_SNIPPETS);
      const bytes = Buffer.from(`${text}\n`);
      const cut = rng.between(1, bytes.length - 1);
      const first = bytes.subarray(0, cut);
      const splitter = new LineSplitter(bytes.length - 1);
      expect(splitter.push(first)).toEqual([]);
      first.fill(0);
      expect(splitter.push(bytes.subarray(cut))).toEqual([{ kind: "line", text }]);
    });
  });

  test("end() returns partialBytes === 0 when discarding oversized lines, exact buffered size otherwise, and resets cleanly for reuse", async () => {
    await forAll("mcp-lines-end-and-reuse", 250, (rng) => {
      const maxBytes = rng.between(4, 32);
      const splitter = new LineSplitter(maxBytes);

      const firstStream = buildStream(rng, maxBytes);
      const firstExpected = oracle(firstStream, maxBytes);
      const cuts1: number[] = [];
      for (let i = rng.between(1, 5); i < firstStream.length; i += rng.between(1, 6)) {
        cuts1.push(i);
      }
      const firstActual = feedPartitioned(splitter, firstStream, cuts1);
      expect(firstActual).toEqual(firstExpected);

      // Calling end() a second time immediately yields 0 partialBytes.
      expect(splitter.end()).toEqual({ partialBytes: 0 });

      // Reuse the same instance on an independent second stream.
      const secondStream = buildStream(rng, maxBytes);
      const secondExpected = oracle(secondStream, maxBytes);
      const cuts2: number[] = [];
      for (let i = rng.between(1, 4); i < secondStream.length; i += rng.between(1, 5)) {
        cuts2.push(i);
      }
      const secondActual = feedPartitioned(splitter, secondStream, cuts2);
      expect(secondActual).toEqual(secondExpected);
    });
  });
});
