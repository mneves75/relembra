/**
 * Opaque, scope-bound pagination cursors for event exports (`rlmc1_...`). Designed with zero
 * Node-only dependencies so both server transfer APIs and browser verification tools share it.
 */
import { CursorError } from "./errors.js";

const CURSOR_PREFIX = "rlmc1_";
const MAX_CURSOR_LENGTH = 256;
const CURSOR_VERSION = 1;
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export interface EventCursorInput {
  readonly seq: number;
  readonly scopes: readonly string[];
}

interface ParsedCursorPayload {
  readonly v: number;
  readonly s: number;
  readonly h: string;
}

const B64URL = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

function encodeBase64Url(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i] as number;
    const hasB1 = i + 1 < bytes.length;
    const hasB2 = i + 2 < bytes.length;
    const b1 = hasB1 ? (bytes[i + 1] as number) : 0;
    const b2 = hasB2 ? (bytes[i + 2] as number) : 0;
    const triple = (b0 << 16) | (b1 << 8) | b2;
    out += B64URL[(triple >> 18) & 63];
    out += B64URL[(triple >> 12) & 63];
    if (hasB1) out += B64URL[(triple >> 6) & 63];
    if (hasB2) out += B64URL[triple & 63];
  }
  return out;
}

function decodeBase64UrlStrict(encoded: string): Uint8Array | undefined {
  if (encoded.length === 0 || encoded.length % 4 === 1) return undefined;
  const out: number[] = [];
  for (let i = 0; i < encoded.length; i += 4) {
    const rem = Math.min(4, encoded.length - i);
    const c0 = B64URL.indexOf(encoded[i] as string);
    const c1 = B64URL.indexOf(encoded[i + 1] as string);
    const c2 = rem >= 3 ? B64URL.indexOf(encoded[i + 2] as string) : 0;
    const c3 = rem === 4 ? B64URL.indexOf(encoded[i + 3] as string) : 0;
    if (c0 < 0 || c1 < 0 || c2 < 0 || c3 < 0) return undefined;
    const triple = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3;
    out.push((triple >> 16) & 0xff);
    if (rem >= 3) out.push((triple >> 8) & 0xff);
    if (rem === 4) out.push(triple & 0xff);
  }
  const bytes = new Uint8Array(out);
  // Reject non-canonical trailing unused bits in the final base64url sextet.
  return encodeBase64Url(bytes) === encoded ? bytes : undefined;
}

function hashScopes(scopes: readonly string[]): string {
  const unique = [...new Set(scopes)];
  if (
    unique.length === 0 ||
    unique.some((scope) => typeof scope !== "string" || !scope.isWellFormed())
  ) {
    throw new TypeError("cursor scopes must be a non-empty list of well-formed strings");
  }
  unique.sort();
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b1;
  for (const scope of unique) {
    const bytes = encoder.encode(scope);
    const lenPrefix = encoder.encode(`${bytes.length}:`);
    for (const part of [lenPrefix, bytes]) {
      for (const byte of part) {
        h1 = Math.imul(h1 ^ byte, 0x01000193) >>> 0;
        h2 = Math.imul(h2 ^ byte, 0x85ebca6b) >>> 0;
        h2 = ((h2 << 13) | (h2 >>> 19)) >>> 0;
      }
    }
  }
  return `${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}`;
}

function parsePayload(raw: string): ParsedCursorPayload | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
  const obj = parsed as { readonly v?: unknown; readonly s?: unknown; readonly h?: unknown };
  const keys = Object.keys(obj);
  if (
    keys.length !== 3 ||
    !Object.hasOwn(obj, "v") ||
    !Object.hasOwn(obj, "s") ||
    !Object.hasOwn(obj, "h")
  ) {
    return undefined;
  }
  if (
    obj.v !== CURSOR_VERSION ||
    typeof obj.s !== "number" ||
    !Number.isSafeInteger(obj.s) ||
    obj.s < 1 ||
    typeof obj.h !== "string" ||
    !/^[0-9a-f]{16}$/.test(obj.h)
  ) {
    return undefined;
  }
  return { v: obj.v, s: obj.s, h: obj.h };
}

/** Encodes a scope-bound opaque cursor representing the last exported event `seq`. */
export function encodeEventCursor(input: EventCursorInput): string {
  if (!Number.isSafeInteger(input.seq) || input.seq < 1) {
    throw new RangeError("cursor seq must be a positive safe integer");
  }
  const payload = JSON.stringify({
    v: CURSOR_VERSION,
    s: input.seq,
    h: hashScopes(input.scopes),
  });
  return `${CURSOR_PREFIX}${encodeBase64Url(encoder.encode(payload))}`;
}

/**
 * Decodes and validates an opaque event cursor against `expectedScopes`, refusing tampered strings
 * (`malformed`) or cursors issued for a different scope set (`scope-mismatch`).
 */
export function decodeEventCursor(cursor: string, expectedScopes: readonly string[]): number {
  const expectedHash = hashScopes(expectedScopes);
  if (
    typeof cursor !== "string" ||
    cursor.length > MAX_CURSOR_LENGTH ||
    !cursor.startsWith(CURSOR_PREFIX)
  ) {
    throw new CursorError("malformed");
  }
  const bytes = decodeBase64UrlStrict(cursor.slice(CURSOR_PREFIX.length));
  if (bytes === undefined) throw new CursorError("malformed");
  let jsonText: string;
  try {
    jsonText = decoder.decode(bytes);
  } catch {
    throw new CursorError("malformed");
  }
  const payload = parsePayload(jsonText);
  if (payload === undefined) throw new CursorError("malformed");
  if (payload.h !== expectedHash) throw new CursorError("scope-mismatch");
  return payload.s;
}
