import { describe, expect, test } from "bun:test";
import type { Memory, TermCounts, TermIndexRead, TermPosting } from "../../src/index.js";
import { documentTerms, MAX_QUERY_TERMS, parseQuery, rank, scoreIndex } from "../../src/ranking.js";
import { forAll, type Gen } from "./support.js";

// Bug class: BM25 ranking, tokenization, stemming, stop-word fallback, and index equivalence
// (docs/specs/ranking-algorithm.md). docs/specs/bug-properties.md.

const PT_WORDS = [
  "migração",
  "migrações",
  "migracao",
  "memória",
  "memórias",
  "MEMÓRIA",
  "ação",
  "ações",
  "café",
  "cafe\u0301",
  "canal",
  "canais",
  "papel",
  "papéis",
  "item",
  "itens",
  "servidor",
  "servidores",
  "coração",
  "corações",
  "avião",
  "aviões",
];

const EN_WORDS = [
  "query",
  "queries",
  "release",
  "releases",
  "agent",
  "agents",
  "class",
  "bus",
  "city",
  "cities",
  "box",
  "boxes",
  "rose",
  "roses",
  "fuzz",
  "fuzzes",
  "doe",
  "does",
];

const UNICODE_AND_NUMS = [
  "ﬁle",
  "file",
  "𝒜gent",
  "𐐨",
  "𐐨bs",
  "𐐨bcs",
  "𐐷𐐷s",
  "7",
  "42",
  "0",
  "x",
  "y",
  "v1_2",
];

const STOP_WORDS_SAMPLE = [
  "de",
  "do",
  "da",
  "dos",
  "das",
  "em",
  "para",
  "com",
  "sem",
  "que",
  "nao",
  "não",
  "sao",
  "são",
  "ela",
  "elas",
  "pelo",
  "pelos",
  "the",
  "and",
  "or",
  "to",
  "in",
  "is",
  "it",
  "this",
  "these",
  "does",
];

const ALL_VOCAB = [...PT_WORDS, ...EN_WORDS, ...UNICODE_AND_NUMS, ...STOP_WORDS_SAMPLE];
const SEPARATORS = [" ", " ", ", ", ". ", "-", "/", "; ", " #", "\t"];
const ZERO_COUNTS: TermCounts = { all: 0, kept: 0 };

function makeMemory(id: string, seq: number, text: string): Memory {
  return {
    id,
    scope: "prop/ranking",
    seq,
    pinned: false,
    notedAt: 0,
    status: "live",
    revision: {
      number: 1,
      text,
      at: 0,
      provenance: {
        agent: "a",
        harness: "h",
        model: "m",
        host: "x",
        trust: "agent",
        opId: `op-${id}`,
      },
    },
  };
}

function randomText(rng: Gen, pool: readonly string[], minLen = 0, maxLen = 14): string {
  const count = rng.between(minLen, maxLen);
  if (count === 0) return rng.pick(["", "...", "---", "x y"]);
  let out = rng.pick(pool);
  for (let i = 1; i < count; i++) {
    out += rng.pick(SEPARATORS) + rng.pick(pool);
  }
  return out;
}

function indexFromDocs(
  rng: Gen,
  memories: readonly Memory[],
  terms: ReturnType<typeof parseQuery>["terms"],
): TermIndexRead {
  let lengthAll = 0;
  let lengthKept = 0;
  const postings: TermPosting[] = [];
  for (const memory of memories) {
    const doc = documentTerms(memory.revision.text);
    lengthAll += doc.lengthAll;
    lengthKept += doc.lengthKept;
    const matches = terms.some((t) => doc.exact.has(t.exact) || doc.stems.has(t.stem));
    if (!matches) continue;
    postings.push({
      memoryId: memory.id,
      seq: memory.seq,
      lengthAll: doc.lengthAll,
      lengthKept: doc.lengthKept,
      exact: terms.map((t) => doc.exact.get(t.exact) ?? ZERO_COUNTS),
      stem: terms.map((t) => doc.stems.get(t.stem) ?? ZERO_COUNTS),
    });
  }
  return {
    memories: memories.length,
    lengthAll,
    lengthKept,
    postings: rng.shuffle(postings),
  };
}

describe("ranking: index equivalence, query bounds, and tie-breaking", () => {
  test("scoreIndex(parseQuery(q), indexFromDocs) matches rank(q, memories) in order and IEEE-754 scores", async () => {
    await forAll("ranking-score-index-equiv", 250, (rng) => {
      const docCount = rng.between(0, 24);
      const memories: Memory[] = [];
      // Force occasional duplicate texts and tied seqs to exercise tie-breaking.
      const sharedText = randomText(rng, ALL_VOCAB, 2, 8);
      for (let i = 0; i < docCount; i++) {
        const id = `m-${rng.between(0, 999)}-${i}`;
        const seq = rng.bool() ? rng.between(1, 5) : i + 1;
        const text =
          rng.int(5) === 0
            ? sharedText
            : rng.int(8) === 0
              ? randomText(rng, STOP_WORDS_SAMPLE, 1, 8)
              : randomText(rng, ALL_VOCAB, 0, 16);
        memories.push(makeMemory(id, seq, text));
      }

      const queryMode = rng.int(5);
      const query =
        queryMode === 0
          ? randomText(rng, STOP_WORDS_SAMPLE, 1, 10)
          : queryMode === 1
            ? rng.pick(["", "   ", "...", "a x"])
            : queryMode === 2
              ? Array.from({ length: rng.between(34, 48) }, (_, idx) => `tok${idx}`).join(" ")
              : randomText(rng, ALL_VOCAB, 1, 12);

      const expected = rank(query, memories);
      const parsed = parseQuery(query);
      const actual = scoreIndex(parsed, indexFromDocs(rng, memories, parsed.terms));

      expect(actual.length).toBe(expected.length);
      for (let i = 0; i < expected.length; i++) {
        const exp = expected[i];
        const act = actual[i];
        if (exp === undefined || act === undefined) throw new Error("unexpected missing rank");
        expect(act.memoryId).toBe(exp.memory.id);
        expect(Object.is(act.score, exp.score)).toBe(true);
      }
    });
  });

  test("parseQuery enforces MAX_QUERY_TERMS = 32 distinct terms in order and stop-word fallback", async () => {
    await forAll("ranking-parse-query-bounds", 250, (rng) => {
      const onlyStops = rng.int(3) === 0;
      const nonStops = Array.from({ length: 45 }, (_, i) => `term${i}s`);
      const tokens: string[] = [];
      const count = rng.between(0, 80);
      for (let i = 0; i < count; i++) {
        if (onlyStops) {
          tokens.push(rng.pick(STOP_WORDS_SAMPLE));
        } else if (rng.bool()) {
          tokens.push(rng.pick(STOP_WORDS_SAMPLE));
        } else {
          tokens.push(rng.pick(nonStops));
        }
      }
      // Also mix supplementary-plane 1-, 3-, and 4-codepoint tokens (NFKD-stable Deseret letter)
      // to verify character counting (not UTF-16 code units).
      if (!onlyStops && rng.int(4) === 0) {
        tokens.unshift("𐐨", "𐐨bs", "𐐨bcs");
      }
      const query = tokens.join(rng.pick([" ", ", ", " - "]));
      const parsed = parseQuery(query);

      expect(parsed.terms.length).toBeLessThanOrEqual(MAX_QUERY_TERMS);
      expect(MAX_QUERY_TERMS).toBe(32);

      const normalizedTokens = tokens
        .flatMap((t) =>
          t
            .normalize("NFKD")
            .replace(/\p{Mn}/gu, "")
            .toLowerCase()
            .split(/[^\p{L}\p{N}]+/u),
        )
        .filter((t) => [...t].length > 1 || /^\p{Nd}$/u.test(t));

      const stopSet = new Set(
        STOP_WORDS_SAMPLE.map((s) =>
          s
            .normalize("NFKD")
            .replace(/\p{Mn}/gu, "")
            .toLowerCase(),
        ),
      );
      const nonStopTokens = normalizedTokens.filter((t) => !stopSet.has(t));
      const expectKeepStops = nonStopTokens.length === 0;
      expect(parsed.keepStopWords).toBe(expectKeepStops);

      const expectedDistinct = [
        ...new Set(expectKeepStops ? normalizedTokens : nonStopTokens),
      ].slice(0, MAX_QUERY_TERMS);
      expect(parsed.terms.map((t) => t.exact)).toEqual(expectedDistinct);

      expect(parsed.terms.some((t) => t.exact === "𐐨")).toBe(false);
      const asg = parsed.terms.find((t) => t.exact === "𐐨bs");
      if (asg !== undefined) expect(asg.stem).toBe("𐐨bs");
      const abcs = parsed.terms.find((t) => t.exact === "𐐨bcs");
      if (abcs !== undefined) expect(abcs.stem).toBe("𐐨bc");
    });
  });

  test("rank is invariant to candidate permutation and breaks ties by score desc, seq desc, id asc", async () => {
    await forAll("ranking-permutation-and-ties", 200, (rng) => {
      const count = rng.between(2, 20);
      const memories: Memory[] = [];
      const baseText = randomText(rng, [...PT_WORDS, ...EN_WORDS], 2, 6);
      for (let i = 0; i < count; i++) {
        // Mix exact-same text (guaranteed score tie) with varied texts, seqs, and id shapes.
        const text = rng.bool() ? baseText : randomText(rng, ALL_VOCAB, 1, 8);
        const seq = rng.between(1, 4);
        const id = rng.pick([`a-${i}`, `b-${count - i}`, `Z-${i}`, `m-${rng.word()}-${i}`]);
        memories.push(makeMemory(id, seq, text));
      }
      // Ensure unique ids so total tie-breaking order is uniquely determined.
      const unique = [...new Map(memories.map((m) => [m.id, m])).values()];
      const query = randomText(rng, [...PT_WORDS, ...EN_WORDS, ...STOP_WORDS_SAMPLE], 1, 6);

      const baseline = rank(query, unique);
      const shuffled = rank(query, rng.shuffle(unique));

      expect(shuffled.map((r) => [r.memory.id, r.score])).toEqual(
        baseline.map((r) => [r.memory.id, r.score]),
      );

      for (let i = 1; i < baseline.length; i++) {
        const prev = baseline[i - 1];
        const curr = baseline[i];
        if (prev === undefined || curr === undefined) throw new Error("unexpected missing rank");
        expect(prev.score).toBeGreaterThanOrEqual(curr.score);
        if (prev.score === curr.score) {
          expect(prev.memory.seq).toBeGreaterThanOrEqual(curr.memory.seq);
          if (prev.memory.seq === curr.memory.seq) {
            expect(prev.memory.id < curr.memory.id).toBe(true);
          }
        }
      }
    });
  });
});
