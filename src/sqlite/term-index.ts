import type { DatabaseSync, SQLInputValue, StatementSync } from "node:sqlite";
import type { TermCounts, TermIndexRead, TermPosting } from "../ports.js";
import { BM25_B, BM25_K1, BM25_STEM_WEIGHT, documentTerms, type QueryTerm } from "../ranking.js";

export interface LazyStatement {
  get(...params: SQLInputValue[]): ReturnType<StatementSync["get"]>;
  all(...params: SQLInputValue[]): ReturnType<StatementSync["all"]>;
  run(...params: SQLInputValue[]): ReturnType<StatementSync["run"]>;
}

/** Defers sqlite statement preparation until first execution so cold reads compile only what they run. */
export function lazyStmt(db: DatabaseSync, sql: string): LazyStatement {
  let compiled: StatementSync | undefined;
  const stmt = () => {
    if (compiled === undefined) compiled = db.prepare(sql);
    return compiled;
  };
  return {
    get: (...params) => stmt().get(...params),
    all: (...params) => stmt().all(...params),
    run: (...params) => stmt().run(...params),
  };
}

/** Queries integer primary keys with fixed prepared `IN` buckets (<= 64) compiled lazily per bucket. */
export function createPosBatchFetcher<Row>(
  db: DatabaseSync,
  sqlPrefix: string,
  sqlSuffix = "",
): (positions: readonly number[]) => Row[] {
  const buckets: Record<number, StatementSync | undefined> = {};
  let fallback: StatementSync | undefined;
  const stmtFor = (size: number): StatementSync => {
    let stmt = buckets[size];
    if (stmt === undefined) {
      stmt = db.prepare(
        `${sqlPrefix} IN (${Array.from({ length: size }, () => "?").join(", ")})${sqlSuffix}`,
      );
      buckets[size] = stmt;
    }
    return stmt;
  };
  return (positions) => {
    const count = positions.length;
    if (count === 0) return [];
    if (count > 64) {
      fallback ??= db.prepare(`${sqlPrefix} IN (SELECT value FROM json_each(?))${sqlSuffix}`);
      return fallback.all(JSON.stringify(positions)) as Row[];
    }
    const bucket = count === 1 ? 1 : count <= 4 ? 4 : count <= 16 ? 16 : 64;
    const stmt = stmtFor(bucket);
    if (count === bucket) return stmt.all(...positions) as Row[];
    const fill = positions[0] as number;
    const args: number[] = Array(bucket);
    for (let i = 0; i < count; i++) args[i] = positions[i] as number;
    for (let i = count; i < bucket; i++) args[i] = fill;
    return stmt.all(...args) as Row[];
  };
}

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
  /** The highest scoring live memories, with the same tie breaks as the full scan. */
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
  const insertDoc = lazyStmt(
    db,
    "INSERT INTO term_docs (position, memory_id, scope, seq, length_all, length_kept) VALUES (?, ?, ?, ?, ?, ?)",
  );
  const addToScope = lazyStmt(
    db,
    `INSERT INTO term_scopes (scope, memories, length_all, length_kept) VALUES (?, 1, ?, ?)
     ON CONFLICT (scope) DO UPDATE SET
       memories = memories + 1,
       length_all = length_all + excluded.length_all,
       length_kept = length_kept + excluded.length_kept`,
  );
  const insertPosting = lazyStmt(
    db,
    "INSERT INTO term_postings (scope, form, term, position, count_all, count_kept) VALUES (?, ?, ?, ?, ?, ?)",
  );
  const selectDoc = lazyStmt(
    db,
    "SELECT scope, length_all, length_kept FROM term_docs WHERE position = ?",
  );
  const deletePostings = lazyStmt(db, "DELETE FROM term_postings WHERE position = ?");
  const deleteDoc = lazyStmt(db, "DELETE FROM term_docs WHERE position = ?");
  const removeFromScope = lazyStmt(
    db,
    `UPDATE term_scopes
     SET memories = memories - 1, length_all = length_all - ?, length_kept = length_kept - ?
     WHERE scope = ?`,
  );
  const deleteEmptyScope = lazyStmt(db, "DELETE FROM term_scopes WHERE scope = ? AND memories = 0");
  const selectStatistics = lazyStmt(
    db,
    `SELECT coalesce(sum(memories), 0) AS memories,
            coalesce(sum(length_all), 0) AS length_all,
            coalesce(sum(length_kept), 0) AS length_kept
     FROM term_scopes WHERE scope IN (SELECT value FROM json_each(?))`,
  );
  const selectStatisticsOne = lazyStmt(
    db,
    `SELECT coalesce(sum(memories), 0) AS memories,
            coalesce(sum(length_all), 0) AS length_all,
            coalesce(sum(length_kept), 0) AS length_kept
     FROM term_scopes WHERE scope = ?`,
  );
  const selectPostingsOnly = lazyStmt(
    db,
    `SELECT position, count_all, count_kept
     FROM term_postings
     WHERE scope = ? AND form = ? AND term = ?`,
  );
  // Read the posting and its scoring fields in one pass. The primary-key lookup
  // stays inside SQLite, without sending the positions back through json_each.
  const selectRanked = (kind: "all" | "kept") => {
    let statement: StatementSync | undefined;
    return (scope: string, form: number, key: string): RankedPosting[] => {
      if (statement === undefined) {
        statement = db.prepare(
          `SELECT position, count_${kind}, length_${kind}, seq, memory_id
           FROM term_postings AS p JOIN term_docs USING (position)
           WHERE p.scope = ? AND form = ? AND term = ? AND count_${kind} > 0`,
        );
        statement.setReturnArrays(true);
      }
      return statement.all(scope, form, key) as unknown as RankedPosting[];
    };
  };
  const selectAll = selectRanked("all");
  const selectKept = selectRanked("kept");
  const countStem = lazyStmt(
    db,
    "SELECT count(*) AS n FROM term_postings WHERE scope = ? AND form = ? AND term = ?",
  );
  const fetchDocsByPos = createPosBatchFetcher<DocMetaRow>(
    db,
    "SELECT position, memory_id, seq, length_all, length_kept FROM term_docs WHERE position",
  );

  const readStats = (scopes: readonly string[]): StatisticsRow => {
    const single = scopes.length === 1 ? scopes[0] : undefined;
    return (single !== undefined
      ? selectStatisticsOne.get(single)
      : selectStatistics.get(JSON.stringify(scopes))) as unknown as StatisticsRow;
  };

  const search = (
    scopes: readonly string[],
    terms: readonly QueryTerm[],
    keepStopWords: boolean,
    limit: number,
    collectPositions: boolean,
  ): TopTermSearch => {
    if (scopes.length === 0 || terms.length === 0 || limit <= 0) {
      return { hits: [], matchedPositions: [] };
    }
    const statistics = readStats(scopes);
    const n = statistics.memories;
    if (n === 0) return { hits: [], matchedPositions: [] };
    const totalLength = keepStopWords ? statistics.length_all : statistics.length_kept;
    if (totalLength === 0) return { hits: [], matchedPositions: [] };
    const avgdl = totalLength / n;

    const byPosition = new Map<number, ScoredDoc>();
    const read = keepStopWords ? selectAll : selectKept;
    const scan = (form: number, key: string): RankedPosting[] => {
      if (scopes.length === 1) return read(scopes[0] as string, form, key);
      return scopes.flatMap((scope) => read(scope, form, key));
    };
    const score = (rows: RankedPosting[], termIndex: number, weight: number) => {
      const df = rows.length;
      const idf = Math.log(1 + (n - df + 0.5) / (df + 0.5));
      for (const [position, count, length, seq, memoryId] of rows) {
        let doc = byPosition.get(position);
        if (doc === undefined) {
          doc = { position, seq, memoryId, score: 0, lastTerm: -1 };
          byPosition.set(position, doc);
        }
        // Exact runs first for each term. A stem can add to this document
        // for another query term, but never twice for the same one.
        if (doc.lastTerm === termIndex) continue;
        doc.lastTerm = termIndex;
        const norm = BM25_K1 * (1 - BM25_B + (BM25_B * length) / avgdl);
        doc.score += weight * ((idf * count * (BM25_K1 + 1)) / (count + norm));
      }
    };
    const sharedStems = new Map<string, RankedPosting[]>();
    for (const [i, term] of terms.entries()) {
      const exact = scan(EXACT, term.exact);
      score(exact, i, 1);
      if (exact.length === n) continue;
      let rows = sharedStems.get(term.stem);
      if (rows === undefined) {
        // Every exact posting also has a stem posting. Equal cardinality
        // proves there are no stem-only documents, even counting stop words.
        // The proof applies only to this spelling, not its siblings.
        if (exact.length > 0) {
          let size = 0;
          for (const scope of scopes)
            size += (countStem.get(scope, STEM, term.stem) as { n: number }).n;
          if (size === exact.length) continue;
        }
        rows = scan(STEM, term.stem);
        if (terms.some((other, j) => j > i && other.stem === term.stem)) {
          sharedStems.set(term.stem, rows);
        }
      }
      score(rows, i, BM25_STEM_WEIGHT);
    }
    const heap: TopTermHit[] = [];
    for (const doc of byPosition.values()) {
      if (doc.score > 0) pushTopHit(heap, doc, limit);
    }
    const hits = heap.sort(compareTopHitsDesc).map(({ position, memoryId, seq, score }) => ({
      position,
      memoryId,
      seq,
      score,
    }));
    return { hits, matchedPositions: collectPositions ? [...byPosition.keys()] : [] };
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
      const docs = fetchDocsByPos([...byPosition.keys()]);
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
      return search(scopes, terms, keepStopWords, limit, false).hits;
    },

    findTopWithMatched(scopes, terms, keepStopWords, limit) {
      return search(scopes, terms, keepStopWords, limit, true);
    },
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

type RankedPosting = [
  position: number,
  count: number,
  length: number,
  seq: number,
  memoryId: string,
];

interface ScoredDoc extends TopTermHit {
  lastTerm: number;
  score: number;
}

interface DocMetaRow {
  readonly position: number;
  readonly memory_id: string;
  readonly seq: number;
  readonly length_all: number;
  readonly length_kept: number;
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
