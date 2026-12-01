/**
 * Builds the landing page's generated assets, each loaded directly by site/index.html (so the page
 * also works opened from the file system):
 * - site/assets/relembra.js: the library and its in-memory store as one IIFE, with `node:crypto`
 *   and `node:util` replaced by the stand-ins beside this file;
 * - site/assets/site.min.js: site/assets/site.js, the page's own script, minified;
 * - site/assets/site.min.css: site/assets/site.css, the page's stylesheet, minified.
 * Run with `bun run build:site`; test/site.test.ts fails while a committed file differs from a
 * fresh build.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const here = fileURLToPath(new URL(".", import.meta.url));
const assets = fileURLToPath(new URL("../../site/assets/", import.meta.url));

async function only(result: Bun.BuildOutput, what: string): Promise<string> {
  const [output] = result.outputs;
  if (!result.success || output === undefined) {
    throw new AggregateError(result.logs, `${what} did not build`);
  }
  return output.text();
}

export async function buildSiteBundle(): Promise<string> {
  const result = await Bun.build({
    entrypoints: [`${here}entry.ts`],
    target: "browser",
    format: "iife",
    minify: true,
    plugins: [
      {
        name: "browser-stand-ins",
        setup(build) {
          build.onResolve({ filter: /^node:crypto$/ }, () => ({ path: `${here}crypto.ts` }));
          build.onResolve({ filter: /^node:util$/ }, () => ({ path: `${here}util.ts` }));
        },
      },
    ],
  });
  const header = "/* relembra (MIT), bundled from src/ by scripts/site/build.ts. Do not edit. */\n";
  return header + (await only(result, "the site bundle"));
}

/** site.js is already one IIFE with no imports, so minifying it changes its bytes, not its code. */
export async function buildSiteScript(): Promise<string> {
  const result = await Bun.build({
    entrypoints: [`${assets}site.js`],
    target: "browser",
    minify: true,
  });
  const header =
    "/* relembra (MIT), minified from site/assets/site.js by scripts/site/build.ts. Do not edit. */\n";
  // Bun 1.4.4 drops the IIFE's "use strict" when minifying and 1.4.6 keeps it, so the directive is
  // stated once, first in the file: the same bytes, and a strict script, on every Bun.
  const code = (await only(result, "the page script")).replace(
    /^\(\(\)=>\{"use strict";/,
    "(()=>{",
  );
  if (!code.startsWith("(()=>{")) throw new Error("site/assets/site.js must stay one arrow IIFE");
  return `${header}"use strict";${code}`;
}

/**
 * Deterministic, runtime-independent CSS minifier so every Bun and Node version emits byte-for-byte
 * identical `site/assets/site.min.css` (no cross-version bundler serializer drift). Strips comments
 * and non-significant whitespace while preserving strings, `calc()`/`+`/`-` operators, descendant
 * pseudo-class spaces (space before `:`), and every CSS value/color verbatim.
 */
export function minifyCss(source: string): string {
  const n = source.length;
  let out = "";
  let i = 0;
  let space = false;
  let commentSep = false;
  let lastEscaped = false;
  const isHex = (ch: string) =>
    (ch >= "0" && ch <= "9") || (ch >= "a" && ch <= "f") || (ch >= "A" && ch <= "F");
  const isWs = (ch: string) =>
    ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f";
  const isIdentOrNum = (ch: string) =>
    (ch >= "a" && ch <= "z") ||
    (ch >= "A" && ch <= "Z") ||
    (ch >= "0" && ch <= "9") ||
    ch === "_" ||
    ch === "-" ||
    ch.charCodeAt(0) >= 0x80;
  const trimPrevSpace = (ch: string) =>
    ch === "{" || ch === "}" || ch === ";" || ch === "," || ch === ">" || ch === ")";
  const suppressAfter = (ch: string) =>
    !lastEscaped &&
    (ch === "{" ||
      ch === "}" ||
      ch === ";" ||
      ch === "," ||
      ch === ":" ||
      ch === ">" ||
      ch === "(");
  const flushSpace = (nextCh: string) => {
    if (out.length === 0) return;
    const prev = out[out.length - 1] as string;
    if (space) {
      if (!trimPrevSpace(nextCh) && !suppressAfter(prev)) out += " ";
    } else if (commentSep && isIdentOrNum(prev) && isIdentOrNum(nextCh)) {
      // Comments do not inject whitespace (so `a/**/.b` stays `a.b`), except when stripping one
      // would merge two adjacent identifier/number tokens (e.g. `foo/*c*/bar` -> `foo bar`).
      out += " ";
    }
  };
  while (i < n) {
    const ch = source[i] as string;
    if (ch === "/" && source[i + 1] === "*") {
      const end = source.indexOf("*/", i + 2);
      i = end === -1 ? n : end + 2;
      commentSep = true;
      continue;
    }
    if (isWs(ch)) {
      space = true;
      i += 1;
      continue;
    }
    if (ch === "\\") {
      flushSpace(ch);
      space = false;
      commentSep = false;
      // Consume CSS escape verbatim: backslash + 1-6 hex digits + optional single terminator ws,
      // or backslash + one character, so escape-terminating whitespace is never collapsed.
      let j = i + 1;
      let hexCount = 0;
      while (j < n && hexCount < 6 && isHex(source[j] as string)) {
        j += 1;
        hexCount += 1;
      }
      if (hexCount > 0) {
        if (j < n && source[j] === "\r" && source[j + 1] === "\n") j += 2;
        else if (j < n && isWs(source[j] as string)) j += 1;
      } else if (j < n) {
        j += 1;
      }
      out += source.slice(i, j);
      lastEscaped = true;
      i = j;
      continue;
    }
    if (ch === '"' || ch === "'") {
      flushSpace(ch);
      space = false;
      commentSep = false;
      let j = i + 1;
      while (j < n && source[j] !== ch) j += source[j] === "\\" ? 2 : 1;
      out += source.slice(i, Math.min(n, j + 1));
      lastEscaped = false;
      i = j + 1;
      continue;
    }
    if (ch === "}" && out.endsWith(";")) out = out.slice(0, -1);
    flushSpace(ch);
    space = false;
    commentSep = false;
    lastEscaped = false;
    out += ch;
    i += 1;
  }
  return out;
}

export async function buildSiteCss(): Promise<string> {
  const header =
    "/* relembra (MIT), minified from site/assets/site.css by scripts/site/build.ts. Do not edit. */\n";
  return `${header}${minifyCss(readFileSync(`${assets}site.css`, "utf8"))}\n`;
}

if (import.meta.main) {
  for (const [name, build] of [
    ["relembra.js", buildSiteBundle],
    ["site.min.js", buildSiteScript],
    ["site.min.css", buildSiteCss],
  ] as const) {
    const text = await build();
    await Bun.write(`${assets}${name}`, text);
    console.log(`site/assets/${name}: ${text.length} bytes`);
  }
}
