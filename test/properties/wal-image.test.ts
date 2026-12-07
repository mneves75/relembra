import { describe, expect, test } from "bun:test";
import { walImage } from "../../src/sqlite/wal-image.js";
import { forAll, type Gen } from "./support.js";

// Bug class: SQLite WAL header validation, cumulative checksums, salt fencing, and committed
// frame replay without -shm (e813db7, 2b56945). docs/specs/bug-properties.md.

const WAL_HEADER = 32;
const FRAME_HEADER = 24;
const MAGIC_LITTLE = 0x377f0682;
const MAGIC_BIG = 0x377f0683;
const VALID_PAGE_SIZES = [512, 1024, 2048, 4096, 8192] as const;

function walChecksum(
  bytes: Uint8Array,
  bigEndian: boolean,
  start: readonly [number, number] = [0, 0],
): [number, number] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  let s0 = start[0];
  let s1 = start[1];
  for (let i = 0; i + 8 <= bytes.length; i += 8) {
    s0 = (s0 + view.getUint32(i, !bigEndian) + s1) >>> 0;
    s1 = (s1 + view.getUint32(i + 4, !bigEndian) + s0) >>> 0;
  }
  return [s0, s1];
}

function buildHeader(
  magic: number,
  pageSize: number,
  salt1: number,
  salt2: number,
  bigEndianForChecksum: boolean,
): Uint8Array {
  const header = new Uint8Array(WAL_HEADER);
  const view = new DataView(header.buffer);
  view.setUint32(0, magic);
  view.setUint32(4, 3007000);
  view.setUint32(8, pageSize);
  view.setUint32(12, 0);
  view.setUint32(16, salt1);
  view.setUint32(20, salt2);
  const [s0, s1] = walChecksum(header.subarray(0, 24), bigEndianForChecksum);
  view.setUint32(24, s0);
  view.setUint32(28, s1);
  return header;
}

function randomBytes(rng: Gen, length: number): Uint8Array {
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i++) out[i] = rng.int(256);
  return out;
}

function u32(rng: Gen): number {
  return ((rng.int(65536) << 16) | rng.int(65536)) >>> 0;
}

describe("walImage: header validation, salt/checksum termination, and committed frame replay", () => {
  test("refuses malformed magic or invalid page size even under a valid header checksum, and returns main on short or stale header", async () => {
    await forAll("wal-header-bounds", 250, (rng) => {
      const main = randomBytes(rng, 512 * rng.between(1, 3));
      const salt1 = u32(rng);
      const salt2 = u32(rng);

      const mode = rng.int(4);
      if (mode === 0) {
        // Short WAL (< 32 bytes) returns main.
        const shortWal = randomBytes(rng, rng.between(0, WAL_HEADER - 1));
        expect(walImage(main, shortWal)).toEqual(main);
        return;
      }

      if (mode === 1) {
        // Unknown magic is always refused as undefined.
        let badMagic = u32(rng);
        if (badMagic === MAGIC_LITTLE || badMagic === MAGIC_BIG) badMagic = 0xdeadbeef;
        const header = buildHeader(badMagic, 4096, salt1, salt2, rng.bool());
        expect(walImage(main, header)).toBeUndefined();
        return;
      }

      if (mode === 2) {
        // Invalid page size (1, 0, <512, >65536, or non-power-of-2) is undefined even with valid checksum.
        const magic = rng.pick([MAGIC_LITTLE, MAGIC_BIG]);
        const bigEndian = magic === MAGIC_BIG;
        const badPageSize = rng.pick([
          0,
          1,
          2,
          256,
          511,
          513,
          1000,
          4095,
          4097,
          65535,
          65537,
          131072,
          rng.between(513, 4095) | 1,
        ]);
        const header = buildHeader(magic, badPageSize, salt1, salt2, bigEndian);
        expect(walImage(main, header)).toBeUndefined();
        return;
      }

      // Valid magic & page size but corrupted header checksum returns main.
      const magic = rng.pick([MAGIC_LITTLE, MAGIC_BIG]);
      const bigEndian = magic === MAGIC_BIG;
      const pageSize = rng.pick(VALID_PAGE_SIZES);
      const header = buildHeader(magic, pageSize, salt1, salt2, bigEndian);
      const view = new DataView(header.buffer);
      const wordOffset = rng.bool() ? 24 : 28;
      view.setUint32(wordOffset, (view.getUint32(wordOffset) ^ (1 << rng.int(32))) >>> 0);
      expect(walImage(main, header)).toEqual(main);
    });
  });

  test("applies only committed frames before the first salt mismatch, bad checksum, or torn frame", async () => {
    await forAll("wal-frame-replay", 250, (rng) => {
      const pageSize = rng.pick([512, 1024, 2048, 4096]);
      const mainPages = rng.between(1, 5);
      const main = randomBytes(rng, mainPages * pageSize);

      const magic = rng.pick([MAGIC_LITTLE, MAGIC_BIG]);
      const bigEndian = magic === MAGIC_BIG;
      const salt1 = u32(rng);
      const salt2 = u32(rng);
      const header = buildHeader(magic, pageSize, salt1, salt2, bigEndian);

      const frameCount = rng.between(1, 14);
      const wal = new Uint8Array(WAL_HEADER + frameCount * (FRAME_HEADER + pageSize));
      wal.set(header, 0);

      let sum = walChecksum(header.subarray(0, 24), bigEndian);
      const faultAt = rng.int(4) === 0 ? rng.between(0, frameCount - 1) : -1;
      const faultKind = rng.pick(["salt", "header-sum", "data-bit", "torn"] as const);

      const staged = new Map<number, Uint8Array>();
      let committed = new Map<number, Uint8Array>();
      let committedSize: number | undefined;
      let committedFrames = 0;
      let broken = false;
      let actualWalLen = wal.length;

      for (let i = 0; i < frameCount; i++) {
        const offset = WAL_HEADER + i * (FRAME_HEADER + pageSize);
        const frame = new DataView(wal.buffer, offset, FRAME_HEADER);
        const pageNo = rng.between(1, 8);
        // Ensure some commits and some uncommitted frames (including an uncommitted tail if i is last).
        const isLast = i === frameCount - 1;
        const sizeAfterCommit = isLast && rng.bool() ? 0 : rng.int(3) === 0 ? rng.between(1, 7) : 0;

        const data = randomBytes(rng, pageSize);
        const frameSalt1 = i === faultAt && faultKind === "salt" ? (salt1 ^ 1) >>> 0 : salt1;

        frame.setUint32(0, pageNo);
        frame.setUint32(4, sizeAfterCommit);
        frame.setUint32(8, frameSalt1);
        frame.setUint32(12, salt2);
        wal.set(data, offset + FRAME_HEADER);

        sum = walChecksum(wal.subarray(offset, offset + 8), bigEndian, sum);
        sum = walChecksum(data, bigEndian, sum);
        frame.setUint32(16, sum[0]);
        frame.setUint32(20, sum[1]);

        if (i === faultAt) {
          if (faultKind === "header-sum") {
            frame.setUint32(16, (sum[0] ^ 0x100) >>> 0);
          } else if (faultKind === "data-bit") {
            const byteIdx = offset + FRAME_HEADER + rng.int(pageSize);
            wal[byteIdx] = ((wal[byteIdx] ?? 0) ^ 0xff) >>> 0;
          } else if (faultKind === "torn") {
            actualWalLen = offset + FRAME_HEADER + rng.between(0, pageSize - 1);
          }
          broken = true;
        }

        if (!broken) {
          staged.set(pageNo, data);
          if (sizeAfterCommit !== 0) {
            committed = new Map(staged);
            committedSize = sizeAfterCommit;
            committedFrames = i + 1;
          }
        }
      }

      const finalWal = wal.subarray(0, actualWalLen);
      const result = walImage(main, finalWal);
      const maxPages = mainPages + committedFrames + 1;

      if (committedSize === undefined) {
        expect(result).toEqual(main);
      } else if (committedSize > maxPages) {
        expect(result).toBeUndefined();
      } else {
        const expected = new Uint8Array(committedSize * pageSize);
        expected.set(main.subarray(0, Math.min(main.length, expected.length)));
        for (const [page, data] of committed) {
          if (page >= 1 && page <= committedSize) {
            expected.set(data, (page - 1) * pageSize);
          }
        }
        expect(result).toEqual(expected);
      }
    });
  });

  test("accepts 64 KiB pageSize in WAL header", async () => {
    await forAll("wal-64k-page", 10, (rng) => {
      const pageSize = 65_536;
      const main = randomBytes(rng, pageSize);
      const magic = rng.pick([MAGIC_LITTLE, MAGIC_BIG]);
      const bigEndian = magic === MAGIC_BIG;
      const salt1 = u32(rng);
      const salt2 = u32(rng);
      const header = buildHeader(magic, pageSize, salt1, salt2, bigEndian);
      const wal = new Uint8Array(WAL_HEADER + FRAME_HEADER + pageSize);
      wal.set(header, 0);

      const frame = new DataView(wal.buffer, WAL_HEADER, FRAME_HEADER);
      const pageData = randomBytes(rng, pageSize);
      frame.setUint32(0, 1);
      frame.setUint32(4, 1);
      frame.setUint32(8, salt1);
      frame.setUint32(12, salt2);
      wal.set(pageData, WAL_HEADER + FRAME_HEADER);

      let sum = walChecksum(header.subarray(0, 24), bigEndian);
      sum = walChecksum(wal.subarray(WAL_HEADER, WAL_HEADER + 8), bigEndian, sum);
      sum = walChecksum(pageData, bigEndian, sum);
      frame.setUint32(16, sum[0]);
      frame.setUint32(20, sum[1]);

      expect(walImage(main, wal)).toEqual(pageData);
    });
  });
});
