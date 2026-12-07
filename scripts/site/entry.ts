/**
 * What the landing page's browser bundle exposes, as `globalThis.relembraDemo`: the library itself
 * and its in-memory store, so every demo on the page runs the real code in src/.
 */
import { decodeEventCursor, encodeEventCursor } from "../../src/cursor.js";
import { findGuardViolation, MAX_MEMORY_BYTES } from "../../src/guard.js";
import { createRelembra, integrationOpId } from "../../src/index.js";
import { listMcpTools, MCP_TOOL_MANIFEST } from "../../src/mcp-manifest.js";
import { createMemoryStore } from "../../src/testing/memory-store.js";
import { exportJsonlPage } from "../../src/transfer.js";
import { MIN_UTF8_RANGE_BYTES, sliceUtf8 } from "../../src/utf8-range.js";
import { RELEMBRA_VERSION } from "../../src/version.js";

export const demo = {
  createRelembra,
  createMemoryStore,
  decodeEventCursor,
  encodeEventCursor,
  exportJsonlPage,
  findGuardViolation,
  integrationOpId,
  listMcpTools,
  MAX_MEMORY_BYTES,
  MCP_TOOL_MANIFEST,
  MIN_UTF8_RANGE_BYTES,
  RELEMBRA_VERSION,
  sliceUtf8,
};

(globalThis as { relembraDemo?: typeof demo }).relembraDemo = demo;
