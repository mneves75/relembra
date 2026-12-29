import { describe, expect, test } from "bun:test";
import type { Principal } from "../src/model.js";
import { createRelembra } from "../src/relembra.js";
import { createMemoryStore } from "../src/testing/memory-store.js";

describe("exact-ID fast path and emptyQueryTerms signal", () => {
  test("exact live id resolves directly within readable scopes, hiding retracted/redacted/foreign", async () => {
    const store = createMemoryStore();
    const owner: Principal = {
      id: "owner",
      readable: ["a", "b"],
      writable: ["a", "b"],
      promotable: [],
      owned: ["a", "b"],
      trustCeiling: "owner",
    };
    const readerA: Principal = {
      id: "reader-a",
      readable: ["a"],
      writable: [],
      promotable: [],
    };
    let mode: "owner" | "reader-a" = "owner";
    const mem = createRelembra({ store, policy: () => (mode === "owner" ? owner : readerA) });
    const prov = { agent: "a", harness: "h", model: "m", host: "local", trust: "agent" as const };
    const inA = await mem.note(null, { scope: "a", text: "Alpha fact", provenance: prov });
    const inB = await mem.note(null, { scope: "b", text: "Beta secret", provenance: prov });
    const retracted = await mem.note(null, { scope: "a", text: "Hidden fact", provenance: prov });
    await mem.retract(null, { memoryId: retracted.id });

    mode = "reader-a";
    const hitA = await mem.find(null, { query: inA.id });
    expect(hitA.map((r) => r.memory.id)).toEqual([inA.id]);
    const renderA = await mem.findRendering(null, { query: `  ${inA.id}  ` });
    expect(renderA.memoryIds).toEqual([inA.id]);
    expect(renderA.emptyQueryTerms).toBeUndefined();

    // Foreign-scope and retracted memories are never returned.
    expect(await mem.find(null, { query: inB.id })).toEqual([]);
    expect(await mem.find(null, { query: retracted.id })).toEqual([]);
  });

  test("punctuation and blank queries return emptyQueryTerms: true; stopword fallback and normal misses do not", async () => {
    const store = createMemoryStore();
    const principal: Principal = {
      id: "u",
      readable: ["a"],
      writable: ["a"],
      promotable: [],
    };
    const mem = createRelembra({ store, policy: () => principal });
    await mem.note(null, {
      scope: "a",
      text: "PostgreSQL pool size is 16",
      provenance: { agent: "a", harness: "h", model: "m", host: "local", trust: "agent" },
    });

    // parseQuery intentionally falls back to keepStopWords: true when all tokens are stopwords.
    const stopFind = await mem.findRendering(null, { query: "the and de da" });
    expect(stopFind.text).toBe("<find>\n</find>");
    expect(stopFind.emptyQueryTerms).toBeUndefined();

    for (const emptyQuery of ["???", "!@# ", "   "]) {
      const findEmpty = await mem.findRendering(null, { query: emptyQuery });
      expect(findEmpty.text).toBe("<find>\n</find>");
      expect(findEmpty.emptyQueryTerms).toBe(true);

      const briefEmpty = await mem.brief(null, { topic: emptyQuery });
      expect(briefEmpty.text).toBe("<brief>\n</brief>");
      expect(briefEmpty.emptyQueryTerms).toBe(true);
    }

    const normalMiss = await mem.findRendering(null, { query: "nonexistentterm" });
    expect(normalMiss.text).toBe("<find>\n</find>");
    expect(normalMiss.emptyQueryTerms).toBeUndefined();
  });
});
