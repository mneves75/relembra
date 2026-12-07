/**
 * Safe UTF-8 byte-range slicing over well-formed Unicode strings. Used by evidence rendering and
 * chunked UI instruments so a byte-capped slice never cuts inside a multi-byte UTF-8 sequence.
 */

/** Minimum byte cap required to guarantee every valid Unicode scalar value fits in a non-empty slice. */
export const MIN_UTF8_RANGE_BYTES = 4;

export interface Utf8SliceOptions {
  /** Zero-based byte offset to begin near; rounded down to the containing scalar's leading byte when mid-character. */
  readonly offsetBytes?: number | undefined;
  /** Maximum UTF-8 bytes to include; must be an integer >= MIN_UTF8_RANGE_BYTES (4). */
  readonly maxBytes: number;
}

export interface Utf8Slice {
  readonly text: string;
  readonly startByte: number;
  readonly endByte: number;
  readonly byteLength: number;
  readonly totalBytes: number;
  readonly truncatedBefore: boolean;
  readonly truncatedAfter: boolean;
  readonly nextOffset: number | undefined;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

const isContinuationByte = (byte: number | undefined): boolean =>
  byte !== undefined && (byte & 0xc0) === 0x80;

function checkSliceInput(text: string, options: Utf8SliceOptions): { offset: number; max: number } {
  if (typeof text !== "string" || !text.isWellFormed()) {
    throw new TypeError("text must be a well-formed UTF-16 string");
  }
  const offset = options.offsetBytes ?? 0;
  if (!Number.isSafeInteger(offset) || offset < 0) {
    throw new RangeError("offsetBytes must be a non-negative safe integer");
  }
  const max = options.maxBytes;
  if (!Number.isSafeInteger(max) || max < MIN_UTF8_RANGE_BYTES) {
    throw new RangeError(`maxBytes must be an integer >= ${MIN_UTF8_RANGE_BYTES}`);
  }
  return { offset, max };
}

/**
 * Extracts a byte-bounded slice from `text`, aligning both endpoints to complete UTF-8 scalar
 * boundaries without allocating lone surrogates or replacement characters.
 */
export function sliceUtf8(text: string, options: Utf8SliceOptions): Utf8Slice {
  const { offset, max } = checkSliceInput(text, options);
  const bytes = encoder.encode(text);
  const totalBytes = bytes.length;
  let startByte = Math.min(offset, totalBytes);
  while (startByte > 0 && isContinuationByte(bytes[startByte])) {
    startByte--;
  }
  let endByte = Math.min(startByte + max, totalBytes);
  while (endByte < totalBytes && endByte > startByte && isContinuationByte(bytes[endByte])) {
    endByte--;
  }
  return {
    text: startByte === endByte ? "" : decoder.decode(bytes.subarray(startByte, endByte)),
    startByte,
    endByte,
    byteLength: endByte - startByte,
    totalBytes,
    truncatedBefore: startByte > 0,
    truncatedAfter: endByte < totalBytes,
    nextOffset: endByte < totalBytes ? endByte : undefined,
  };
}
