/**
 * The stdio framing of MCP 2026-07-28 (basic/transports/stdio): one JSON-RPC message per line,
 * delimited by newlines, UTF-8. Split on bytes, so a chunk boundary inside a multi-byte character
 * changes nothing, with a cap on what one line may hold.
 */

/**
 * The most bytes one message line may hold before its newline, a trailing CR included: 1 MiB.
 * The largest message this server takes is a tools/call of at most a few KiB (a 280-byte note,
 * a 1,000-character query, `_meta` with client info); the cap leaves room for a client that puts
 * icons in its client info, and bounds what one line can make the server hold in memory.
 */
export const MAX_MESSAGE_BYTES = 1_048_576;

export type Frame =
  /** A complete line, decoded, without its newline or a trailing CR. */
  | { readonly kind: "line"; readonly text: string }
  /** A complete line that is not well-formed UTF-8. */
  | { readonly kind: "ill-formed" }
  /** A line longer than the cap; its bytes were discarded as they arrived. */
  | { readonly kind: "oversized" };

const NEWLINE = 0x0a;
const CR = 0x0d;

export type SplitterState = "accumulating" | "discarding";

export class LineSplitter {
  readonly #maxBytes: number;
  readonly #decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  #buffer: Uint8Array | undefined;
  #size = 0;
  /** Inside a normal line or discarding bytes up to the next newline once past the cap. */
  #state: SplitterState = "accumulating";

  constructor(maxBytes: number = MAX_MESSAGE_BYTES) {
    this.#maxBytes = maxBytes;
  }

  /** The frames `chunk` completes, in order. */
  push(chunk: Uint8Array): Frame[] {
    const frames: Frame[] = [];
    let start = 0;
    while (start < chunk.length) {
      const end = chunk.indexOf(NEWLINE, start);
      const stop = end < 0 ? chunk.length : end;
      if (this.#state === "accumulating") {
        const size = this.#size + stop - start;
        if (size > this.#maxBytes) {
          this.#reset("discarding");
        } else if (end >= 0 && this.#size === 0) {
          // A complete line can be decoded before the caller reuses the input.
          frames.push(this.#line(chunk.subarray(start, end)));
          start = end + 1;
          continue;
        } else {
          this.#append(chunk.subarray(start, stop), size);
        }
      }
      if (end < 0) break;
      frames.push(
        this.#buffer ? this.#line(this.#buffer.subarray(0, this.#size)) : { kind: "oversized" },
      );
      this.#reset("accumulating");
      start = end + 1;
    }
    return frames;
  }

  /**
   * The input ended. An unterminated final line is not a message (the stdio binding delimits
   * messages by newlines), so it is dropped, never decoded or executed; its size is returned for
   * the log. A line being discarded for its size counts as nothing held.
   */
  end(): { partialBytes: number } {
    const partialBytes = this.#state === "discarding" ? 0 : this.#size;
    this.#reset("accumulating");
    return { partialBytes };
  }

  #append(piece: Uint8Array, size: number): void {
    // Buffer.slice() aliases the input. Own partial lines and grow geometrically even on byte-sized reads.
    if (!this.#buffer || this.#buffer.length < size) {
      const capacity = Math.min(this.#maxBytes, Math.max(size, this.#size * 2, 256));
      const next = new Uint8Array(capacity);
      if (this.#buffer) next.set(this.#buffer);
      this.#buffer = next;
    }
    this.#buffer.set(piece, this.#size);
    this.#size = size;
  }

  #reset(state: SplitterState): void {
    this.#state = state;
    this.#buffer = undefined;
    this.#size = 0;
  }

  #line(bytes: Uint8Array): Frame {
    if (bytes.length > 0 && bytes[bytes.length - 1] === CR) bytes = bytes.subarray(0, -1);
    try {
      return { kind: "line", text: this.#decoder.decode(bytes) };
    } catch {
      return { kind: "ill-formed" };
    }
  }
}
