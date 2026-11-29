import { describe, expect, test } from "bun:test";
import { findGuardViolation, MAX_MEMORY_BYTES } from "../../src/guard.js";
import { DIGITS, forAll, type Gen, LOWER, UPPER } from "./support.js";

// Bug class: the credential guard's assignment scanner (bf090d9). docs/specs/bug-properties.md.

const SECRET_NAMES = ["password", "db_password", "API_KEY", "token", "secret", "access-key", "pwd"];
const QUOTES = ['"', "'", "`"];
const ALNUM = LOWER + UPPER + DIGITS;

/** A value the guard must treat as a secret: 8 to 30 characters, at least one digit. */
function secretValue(rng: Gen): string {
  return rng.chars(ALNUM, rng.between(7, 29)) + rng.pick([...DIGITS]);
}

function words(rng: Gen, count: number): string {
  return Array.from({ length: count }, () => rng.word()).join(" ");
}

function guard(text: string) {
  return findGuardViolation(text, MAX_MEMORY_BYTES);
}

describe("guard: assignment values (bf090d9)", () => {
  test("a secret after an opening quote that never closes is a credential", async () => {
    await forAll("guard-unclosed-quote", 400, (rng) => {
      const name = rng.pick(SECRET_NAMES);
      const sep = rng.pick(["=", ": ", " = "]);
      const tail = rng.bool() ? ` ${words(rng, rng.between(1, 4))}` : "";
      const text = `${words(rng, rng.between(1, 4))} ${name}${sep}${rng.pick(QUOTES)}${secretValue(rng)}${tail}`;
      expect(guard(text)).toBe("credential");
    });
  });

  test("a quote inside an unquoted secret does not cut the value short", async () => {
    await forAll("guard-embedded-quote", 400, (rng) => {
      const name = rng.pick(SECRET_NAMES);
      const head = rng.chars(LOWER + UPPER, rng.between(1, 3));
      const text = `${words(rng, rng.between(1, 3))} ${name}=${head}${rng.pick(QUOTES)}${secretValue(rng)}`;
      expect(guard(text)).toBe("credential");
    });
  });

  test("a URL or colon-structured name with short segments is not a credential", async () => {
    await forAll("guard-structured-segments", 400, (rng) => {
      const segment = () => rng.chars(LOWER, 2) + rng.chars(UPPER, 2) + rng.chars(DIGITS, 2);
      const parts = Array.from({ length: rng.between(3, 5) }, segment);
      const value = rng.bool()
        ? `${rng.pick(["https", "http", "git+ssh"])}://${rng.word()}.example/${parts.join("/")}`
        : `${rng.word()}:${parts.join(":")}`;
      const text = `${words(rng, rng.between(1, 3))} ${value} ${words(rng, rng.between(0, 3))}`;
      expect(guard(text.trim())).toBeUndefined();
    });
  });
});
