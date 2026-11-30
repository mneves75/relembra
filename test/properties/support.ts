import { createHash } from "node:crypto";
import { createRng, type Rng } from "../../eval/prng.js";

/**
 * Seeded property runs for the bug-history properties (docs/specs/bug-properties.md). Each
 * property runs `runs` cases; case `i` uses seed `start + i`, where `start` is derived from the
 * property's name, so every run is the same until a test changes. A failing case names its seed:
 *
 *   RELEMBRA_PROPERTY_SEED=<seed> RELEMBRA_PROPERTY_RUNS=1 bun test test/properties/<file>
 *
 * replays exactly that case. RELEMBRA_PROPERTY_RUNS alone scales every property (a longer soak).
 */
export async function forAll(
  name: string,
  runs: number,
  body: (rng: Gen, seed: number) => void | Promise<void>,
): Promise<void> {
  const seedEnv = process.env["RELEMBRA_PROPERTY_SEED"];
  const runsEnv = process.env["RELEMBRA_PROPERTY_RUNS"];
  const start = seedEnv === undefined ? nameSeed(name) : Number(seedEnv) >>> 0;
  const count = runsEnv === undefined ? runs : Math.max(1, Number(runsEnv) | 0);
  for (let i = 0; i < count; i++) {
    const seed = (start + i) >>> 0;
    try {
      await body(gen(createRng(seed)), seed);
    } catch (error) {
      const replay = `RELEMBRA_PROPERTY_SEED=${seed} RELEMBRA_PROPERTY_RUNS=1`;
      console.error(`property "${name}" failed at seed ${seed}; replay with ${replay}`);
      throw new Error(`property "${name}" failed at seed ${seed} (${replay})`, { cause: error });
    }
  }
}

function nameSeed(name: string): number {
  return createHash("sha256").update(name).digest().readUInt32BE(0);
}

/** The seeded generator with the few shapes these properties draw. */
export interface Gen extends Rng {
  /** An integer in [lo, hi]. */
  between(lo: number, hi: number): number;
  bool(): boolean;
  /** `length` characters drawn from `alphabet`. */
  chars(alphabet: string, length: number): string;
  /** A copy of `items` in a seeded order. */
  shuffle<T>(items: readonly T[]): T[];
  /** An ordinary lowercase word, 3 to 9 letters. */
  word(): string;
}

function gen(rng: Rng): Gen {
  const between = (lo: number, hi: number) => lo + rng.int(hi - lo + 1);
  const chars = (alphabet: string, length: number) =>
    Array.from({ length }, () => alphabet[rng.int(alphabet.length)]).join("");
  return {
    ...rng,
    between,
    bool: () => rng.int(2) === 1,
    chars,
    shuffle(items) {
      const copy = [...items];
      for (let i = copy.length - 1; i > 0; i--) {
        const j = rng.int(i + 1);
        [copy[i], copy[j]] = [copy[j] as (typeof copy)[number], copy[i] as (typeof copy)[number]];
      }
      return copy;
    },
    word: () => chars("abcdefghijklmnopqrstuvwxyz", between(3, 9)),
  };
}

export const LOWER = "abcdefghijklmnopqrstuvwxyz";
export const UPPER = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
export const DIGITS = "0123456789";
