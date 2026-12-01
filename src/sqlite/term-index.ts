import type { DatabaseSync } from "node:sqlite";
import type { TermCounts, TermIndexRead, TermPosting } from "../ports.js";
import { BM25_B, BM25_K1, BM25_STEM_WEIGHT, documentTerms, type QueryTerm } from "../ranking.js";

/**
 * Ticket 19's term index, in the same file as the memories (schema version 4). Only live
 * memories are indexed, and every row is written in the transaction that changes the memory.
 * - `term_scopes`: per scope, N (`memories`) and the sums of the lengths, the integers find
 *   divides once for avgdl.
 * - `term_docs`: per indexed memory, keyed by its `memories.position`, its id, scope, seq and
 *   lengths.
 * - `term_postings`: per indexed memory and distinct term, in its exact form (`form` 0) and as a
 *   stem (`form` 1), the counts with and without stop words. df is the number of a term's rows.
 */
export const TERM_INDEX_SQL = `
  CREATE TABLE term_scopes (
    scope TEXT PRIMARY KEY,
    memories INTEGER NOT NULL,
    length_all INTEGER NOT NULL,
    length_kept INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE term_docs (
    position INTEGER PRIMARY KEY,
    memory_id TEXT NOT NULL,
    scope TEXT NOT NULL,
    seq INTEGER NOT NULL,
    length_all INTEGER NOT NULL,
    length_kept INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE term_postings (
    scope TEXT NOT NULL,
    form INTEGER NOT NULL,
    term TEXT NOT NULL,
    position INTEGER NOT NULL,
    count_all INTEGER NOT NULL,
    count_kept INTEGER NOT NULL,
    PRIMARY KEY (scope, form, term, position)
  ) STRICT, WITHOUT ROWID;
  CREATE INDEX term_postings_by_position ON term_postings (position);
`;

const EXACT = 0;
const STEM = 1;

/** The fields of a live memory the index needs. */
export interface IndexedMemory {
  readonly id: string;
  readonly scope: string;
  readonly seq: number;
  readonly text: string;
}

export interface TopTermHit {
  readonly position: number;
  readonly memoryId: string;
  readonly seq: number;
  readonly score: number;
}

export interface TopTermSearch {
  readonly hits: TopTermHit[];
  readonly matchedPositions: readonly number[];
}

export interface TermIndex {
  /** Indexes the live memory stored at `position`. It must not be indexed already. */
  add(position: number, memory: IndexedMemory): void;
  /** Removes whatever the index holds for `position`; nothing when it holds nothing. */
  remove(position: number): void;
  /** The statistics over `scopes` (each once) and the postings of `terms` in them. */
  read(scopes: readonly string[], terms: readonly QueryTerm[]): TermIndexRead;
  /**
   * Top `limit` live memories in `scopes` for `(terms, keepStopWords)` using exact MaxScore
   * upper-bound pruning so `term_docs` is only read for candidate positions that can reach top-K.
   */
  findTop(
    scopes: readonly string[],
    terms: readonly QueryTerm[],
    keepStopWords: boolean,
    limit: number,
  ): TopTermHit[];
  /** Same as `findTop`, also returning every matched document position for metadata validation. */
  findTopWithMatched(
    scopes: readonly string[],
    terms: readonly QueryTerm[],
    keepStopWords: boolean,
    limit: number,
  ): TopTermSearch;
}

/** The index's statements on `db`, whose schema must be version 4 or later. */
export function termIndex(db: DatabaseSync): TermIndex {
  const insertDoc = db.prepare(
    "INSERT INTO term_docs (position, memory_id, scope, seq, length_all, length_kept) VALUES (?, ?, ?, ?, ?, ?)",
  );
  const addToScope = db.prepare(`
    INSERT INTO term_scopes (scope, memories, length_all, length_kept) VALUES (?, 1, ?, ?)
    ON CONFLICT (scope) DO UPDATE SET
      memories = memories + 1,
      length_all = length_all + excluded.length_all,
      length_kept = length_kept + excluded.length_kept
  `);
  const insertPosting = db.prepare(
    "INSERT INTO term_postings (scope, form, term, position, count_all, count_kept) VALUES (?, ?, ?, ?, ?, ?)",
  );
  const selectDoc = db.prepare(
    "SELECT scope, length_all, length_kept FROM term_docs WHERE position = ?",
  );
  const deletePostings = db.prepare("DELETE FROM term_postings WHERE position = ?");
  const deleteDoc = db.prepare("DELETE FROM term_docs WHERE position = ?");
  const removeFromScope = db.prepare(`
    UPDATE term_scopes
    SET memories = memories - 1, length_all = length_all - ?, length_kept = length_kept - ?
    WHERE scope = ?
  `);
  const deleteEmptyScope = db.prepare("DELETE FROM term_scopes WHERE scope = ? AND memories = 0");
  const selectStatistics = db.prepare(`
    SELECT coalesce(sum(memories), 0) AS memories,
           coalesce(sum(length_all), 0) AS length_all,
           coalesce(sum(length_kept), 0) AS length_kept
    FROM term_scopes WHERE scope IN (SELECT value FROM json_each(?))
  `);
  const selectStatisticsOne = db.prepare(`
    SELECT coalesce(sum(memories), 0) AS memories,
           coalesce(sum(length_all), 0) AS length_all,
           coalesce(sum(length_kept), 0) AS length_kept
    FROM term_scopes WHERE scope = ?
  `);
  const selectPostingsOnly = db.prepare(`
    SELECT position, count_all, count_kept
    FROM term_postings
    WHERE scope = ? AND form = ? AND term = ?
  `);
  const selectPostingsAll = db.prepare(`
    SELECT position, count_all AS c
    FROM term_postings
    WHERE scope = ? AND form = ? AND term = ? AND count_all > 0
  `);
  const selectPostingsKept = db.prepare(`
    SELECT position, count_kept AS c
    FROM term_postings
    WHERE scope = ? AND form = ? AND term = ? AND count_kept > 0
  `);
  const selectDocsByPos = db.prepare(`
    SELECT position, memory_id, seq, length_all, length_kept
    FROM term_docs
    WHERE position IN (SELECT value FROM json_each(?))
  `);

  const readStats = (scopes: readonly string[]): StatisticsRow => {
    const single = scopes.length === 1 ? scopes[0] : undefined;
    return (single !== undefined
      ? selectStatisticsOne.get(single)
      : selectStatistics.get(JSON.stringify(scopes))) as unknown as StatisticsRow;
  };

  const findTopWithMatched = (
    scopes: readonly string[],
    terms: readonly QueryTerm[],
    keepStopWords: boolean,
    limit: number,
  ): TopTermSearch => {
    const termCount = terms.length;
    if (scopes.length === 0 || termCount === 0 || limit <= 0) {
      return { hits: [], matchedPositions: [] };
    }
    const statistics = readStats(scopes);
    const n = statistics.memories;
    if (n === 0) return { hits: [], matchedPositions: [] };
    const totalLength = keepStopWords ? statistics.length_all : statistics.length_kept;
    if (totalLength === 0) return { hits: [], matchedPositions: [] };
    const avgdl = totalLength / n;

    const exactGroups = new Map<string, number[]>();
    const stemGroups = new Map<string, number[]>();
    for (let i = 0; i < termCount; i++) {
      const term = terms[i];
      if (term === undefined) continue;
      const eg = exactGroups.get(term.exact);
      if (eg === undefined) exactGroups.set(term.exact, [i]);
      else eg.push(i);
      const sg = stemGroups.get(term.stem);
      if (sg === undefined) stemGroups.set(term.stem, [i]);
      else sg.push(i);
    }

    const stride = termCount * 2;
    let counts = new Int32Array(256 * stride);
    const posToIdx = new Map<number, number>();
    const positions: number[] = [];
    const exactDf = new Int32Array(termCount);
    const stemDf = new Int32Array(termCount);
    const stmt = keepStopWords ? selectPostingsAll : selectPostingsKept;

    const scanForm = (
      form: number,
      groups: Map<string, number[]>,
      offset: number,
      dfArr: Int32Array,
    ) => {
      for (const [key, indices] of groups) {
        const singleIdx = indices.length === 1 ? indices[0] : undefined;
        for (const scope of scopes) {
          for (const row of stmt.all(scope, form, key) as unknown as PostingCountRow[]) {
            let idx = posToIdx.get(row.position);
            if (idx === undefined) {
              idx = positions.length;
              positions.push(row.position);
              posToIdx.set(row.position, idx);
              if (positions.length * stride > counts.length) {
                const grown = new Int32Array(counts.length * 2);
                grown.set(counts);
                counts = grown;
              }
            }
            const rowBase = idx * stride + offset;
            const c = row.c;
            if (singleIdx !== undefined) {
              counts[rowBase + singleIdx] = c;
              dfArr[singleIdx] = (dfArr[singleIdx] ?? 0) + 1;
            } else {
              for (const ti of indices) {
                counts[rowBase + ti] = c;
                dfArr[ti] = (dfArr[ti] ?? 0) + 1;
              }
            }
          }
        }
      }
    };

    scanForm(EXACT, exactGroups, 0, exactDf);
    scanForm(STEM, stemGroups, termCount, stemDf);

    const docCount = positions.length;
    if (docCount === 0) return { hits: [], matchedPositions: [] };

    const exactIdf = new Float64Array(termCount);
    const stemIdf = new Float64Array(termCount);
    for (let i = 0; i < termCount; i++) {
      const ed = exactDf[i] ?? 0;
      const sd = stemDf[i] ?? 0;
      exactIdf[i] = Math.log(1 + (n - ed + 0.5) / (ed + 0.5));
      stemIdf[i] = Math.log(1 + (n - sd + 0.5) / (sd + 0.5));
    }

    const docScore = (base: number, norm: number): number => {
      let total = 0;
      for (let i = 0; i < termCount; i++) {
        const ef = counts[base + i] ?? 0;
        if (ef > 0) {
          total += ((exactIdf[i] ?? 0) * ef * (BM25_K1 + 1)) / (ef + norm);
          continue;
        }
        const sf = counts[base + termCount + i] ?? 0;
        if (sf > 0) {
          total += BM25_STEM_WEIGHT * (((stemIdf[i] ?? 0) * sf * (BM25_K1 + 1)) / (sf + norm));
        }
      }
      return total;
    };

    const heap: TopTermHit[] = [];
    const scoreBatch = (batchIndices: readonly number[]) => {
      if (batchIndices.length === 0) return;
      const batchPositions: number[] = [];
      for (const idx of batchIndices) {
        const pos = positions[idx];
        if (pos !== undefined) batchPositions.push(pos);
      }
      const docs = selectDocsByPos.all(JSON.stringify(batchPositions)) as unknown as DocMetaRow[];
      for (const doc of docs) {
        const idx = posToIdx.get(doc.position);
        if (idx === undefined) continue;
        const length = keepStopWords ? doc.length_all : doc.length_kept;
        const norm = BM25_K1 * (1 - BM25_B + (BM25_B * length) / avgdl);
        const score = docScore(idx * stride, norm);
        if (score > 0) {
          pushTopHit(
            heap,
            { position: doc.position, memoryId: doc.memory_id, seq: doc.seq, score },
            limit,
          );
        }
      }
    };

    if (docCount <= limit) {
      const allIndices: number[] = [];
      for (let idx = 0; idx < docCount; idx++) allIndices.push(idx);
      scoreBatch(allIndices);
      return { hits: heap.sort(compareTopHitsDesc), matchedPositions: positions };
    }

    const normMin = BM25_K1 * (1 - BM25_B + BM25_B / avgdl);
    const ub = new Float64Array(docCount);
    for (let idx = 0; idx < docCount; idx++) {
      ub[idx] = docScore(idx * stride, normMin);
    }

    const seen = new Uint8Array(docCount);
    const firstBatchSize = Math.min(docCount, Math.max(limit * 2, 32));
    const firstBatch = topIndicesByUb(ub, docCount, firstBatchSize);
    for (const idx of firstBatch) seen[idx] = 1;
    scoreBatch(firstBatch);

    let threshold = heap.length === limit ? (heap[0]?.score ?? 0) * (1 - 1e-12) : 0;
    const rest: number[] = [];
    for (let idx = 0; idx < docCount; idx++) {
      if (seen[idx] === 0 && (ub[idx] ?? 0) >= threshold) rest.push(idx);
    }
    if (rest.length > 512) {
      const secondBatch = topSubsetByUb(ub, rest, 256);
      for (const idx of secondBatch) seen[idx] = 1;
      scoreBatch(secondBatch);
      threshold = heap.length === limit ? (heap[0]?.score ?? 0) * (1 - 1e-12) : 0;
      const filtered: number[] = [];
      for (const idx of rest) {
        if (seen[idx] === 0 && (ub[idx] ?? 0) >= threshold) filtered.push(idx);
      }
      scoreBatch(filtered);
    } else if (rest.length > 0) {
      scoreBatch(rest);
    }
    return { hits: heap.sort(compareTopHitsDesc), matchedPositions: positions };
  };

  return {
    add(position, { id, scope, seq, text }) {
      const terms = documentTerms(text);
      insertDoc.run(position, id, scope, seq, terms.lengthAll, terms.lengthKept);
      addToScope.run(scope, terms.lengthAll, terms.lengthKept);
      for (const [term, counts] of terms.exact) {
        insertPosting.run(scope, EXACT, term, position, counts.all, counts.kept);
      }
      for (const [term, counts] of terms.stems) {
        insertPosting.run(scope, STEM, term, position, counts.all, counts.kept);
      }
    },

    remove(position) {
      const doc = selectDoc.get(position) as DocRow | undefined;
      if (doc === undefined) return;
      // secure_delete (set when the file is opened) zeroes the freed term bytes.
      deletePostings.run(position);
      deleteDoc.run(position);
      removeFromScope.run(doc.length_all, doc.length_kept, doc.scope);
      deleteEmptyScope.run(doc.scope);
    },

    read(scopes, terms) {
      const statistics = readStats(scopes);
      const byPosition = new Map<number, { exact: TermCounts[]; stem: TermCounts[] }>();
      for (const scope of scopes) {
        for (let i = 0; i < terms.length; i++) {
          const term = terms[i];
          if (term === undefined) continue;
          for (const form of [EXACT, STEM] as const) {
            const key = form === EXACT ? term.exact : term.stem;
            for (const row of selectPostingsOnly.all(
              scope,
              form,
              key,
            ) as unknown as PostingOnlyRow[]) {
              let entry = byPosition.get(row.position);
              if (entry === undefined) {
                entry = {
                  exact: terms.map(() => NONE),
                  stem: terms.map(() => NONE),
                };
                byPosition.set(row.position, entry);
              }
              (form === EXACT ? entry.exact : entry.stem)[i] = {
                all: row.count_all,
                kept: row.count_kept,
              };
            }
          }
        }
      }
      if (byPosition.size === 0) {
        return {
          memories: statistics.memories,
          lengthAll: statistics.length_all,
          lengthKept: statistics.length_kept,
          postings: [],
        };
      }
      const docs = selectDocsByPos.all(
        JSON.stringify([...byPosition.keys()]),
      ) as unknown as DocMetaRow[];
      const postings: Posting[] = [];
      for (const doc of docs) {
        const counts = byPosition.get(doc.position);
        if (counts === undefined) continue;
        postings.push({
          memoryId: doc.memory_id,
          seq: doc.seq,
          lengthAll: doc.length_all,
          lengthKept: doc.length_kept,
          exact: counts.exact,
          stem: counts.stem,
        });
      }
      return {
        memories: statistics.memories,
        lengthAll: statistics.length_all,
        lengthKept: statistics.length_kept,
        postings,
      };
    },

    findTop(scopes, terms, keepStopWords, limit) {
      return findTopWithMatched(scopes, terms, keepStopWords, limit).hits;
    },

    findTopWithMatched,
  };
}

/** Indexes every live memory of a store that has none indexed: migration 4's backfill. */
export function backfillTermIndex(db: DatabaseSync): void {
  const index = termIndex(db);
  const live = db
    .prepare("SELECT position, id, scope, seq, text FROM memories WHERE status = 'live'")
    .all() as unknown as (IndexedMemory & { position: number })[];
  for (const memory of live) index.add(memory.position, memory);
}

const NONE: TermCounts = Object.freeze({ all: 0, kept: 0 });

type Posting = TermPosting & { exact: TermCounts[]; stem: TermCounts[] };

interface DocRow {
  readonly scope: string;
  readonly length_all: number;
  readonly length_kept: number;
}

interface StatisticsRow {
  readonly memories: number;
  readonly length_all: number;
  readonly length_kept: number;
}

interface PostingOnlyRow {
  readonly position: number;
  readonly count_all: number;
  readonly count_kept: number;
}

interface PostingCountRow {
  readonly position: number;
  readonly c: number;
}

interface DocMetaRow {
  readonly position: number;
  readonly memory_id: string;
  readonly seq: number;
  readonly length_all: number;
  readonly length_kept: number;
}

function pushUbHeap(heap: number[], ub: Float64Array, idx: number, k: number): void {
  const val = ub[idx] ?? 0;
  if (heap.length < k) {
    heap.push(idx);
    let i = heap.length - 1;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      const pIdx = heap[parent] ?? 0;
      if ((ub[pIdx] ?? 0) <= val) break;
      heap[parent] = idx;
      heap[i] = pIdx;
      i = parent;
    }
    return;
  }
  const rootIdx = heap[0] ?? 0;
  if (val <= (ub[rootIdx] ?? 0)) return;
  heap[0] = idx;
  let i = 0;
  const len = heap.length;
  for (;;) {
    const left = i * 2 + 1;
    if (left >= len) break;
    const right = left + 1;
    let smallest = left;
    if (right < len && (ub[heap[right] ?? 0] ?? 0) < (ub[heap[left] ?? 0] ?? 0)) {
      smallest = right;
    }
    const targetIdx = heap[smallest] ?? 0;
    if (val <= (ub[targetIdx] ?? 0)) break;
    heap[i] = targetIdx;
    heap[smallest] = idx;
    i = smallest;
  }
}

function topIndicesByUb(ub: Float64Array, count: number, k: number): number[] {
  const heap: number[] = [];
  for (let idx = 0; idx < count; idx++) pushUbHeap(heap, ub, idx, k);
  return heap;
}

function topSubsetByUb(ub: Float64Array, subset: readonly number[], k: number): number[] {
  const heap: number[] = [];
  for (const idx of subset) pushUbHeap(heap, ub, idx, k);
  return heap;
}

function compareTopHitsDesc(a: TopTermHit, b: TopTermHit): number {
  if (a.score !== b.score) return b.score - a.score;
  if (a.seq !== b.seq) return b.seq - a.seq;
  if (a.memoryId === b.memoryId) return 0;
  return a.memoryId < b.memoryId ? -1 : 1;
}

/** True when `a` ranks strictly ahead of `b` (min-heap puts the worst element at index 0). */
function isBetterTopHit(a: TopTermHit, b: TopTermHit): boolean {
  return compareTopHitsDesc(a, b) < 0;
}

function pushTopHit(heap: TopTermHit[], candidate: TopTermHit, limit: number): void {
  if (heap.length < limit) {
    heap.push(candidate);
    let i = heap.length - 1;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      const p = heap[parent];
      const cur = heap[i];
      if (p === undefined || cur === undefined || !isBetterTopHit(p, cur)) break;
      heap[parent] = cur;
      heap[i] = p;
      i = parent;
    }
    return;
  }
  const worst = heap[0];
  if (worst === undefined || !isBetterTopHit(candidate, worst)) return;
  heap[0] = candidate;
  let i = 0;
  const len = heap.length;
  for (;;) {
    const left = i * 2 + 1;
    if (left >= len) break;
    const right = left + 1;
    let smallest = left;
    const rightItem = right < len ? heap[right] : undefined;
    const leftItem = heap[left];
    if (rightItem !== undefined && leftItem !== undefined && isBetterTopHit(leftItem, rightItem)) {
      smallest = right;
    }
    const cur = heap[i];
    const target = heap[smallest];
    if (cur === undefined || target === undefined || !isBetterTopHit(cur, target)) break;
    heap[i] = target;
    heap[smallest] = cur;
    i = smallest;
  }
}
