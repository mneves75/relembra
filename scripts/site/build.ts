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

function isCssSpace(ch: string | undefined): boolean {
  return ch === " " || ch === "\t" || ch === "\r" || ch === "\n" || ch === "\f";
}

function minifyCss(css: string): string {
  const raw: { text: string; quoted: boolean }[] = [];
  let pendingSpace = false;
  let code = "";
  let i = 0;

  const flushCode = () => {
    if (code.length > 0) {
      raw.push({ text: code, quoted: false });
      code = "";
    }
  };

  while (i < css.length) {
    const ch = css[i];
    if (ch === '"' || ch === "'") {
      if (pendingSpace && (raw.length > 0 || code.length > 0)) code += " ";
      pendingSpace = false;
      flushCode();
      const quote = ch;
      let j = i + 1;
      while (j < css.length && css[j] !== quote) {
        if (css[j] === "\\") j++;
        j++;
      }
      raw.push({ text: css.slice(i, Math.min(j + 1, css.length)), quoted: true });
      i = j + 1;
    } else if (ch === "/" && css[i + 1] === "*") {
      const close = css.indexOf("*/", i + 2);
      i = close === -1 ? css.length : close + 2;
      pendingSpace = true;
    } else if (isCssSpace(ch)) {
      pendingSpace = true;
      i++;
    } else {
      if (pendingSpace && (raw.length > 0 || code.length > 0)) code += " ";
      pendingSpace = false;
      code += ch;
      i++;
    }
  }
  flushCode();

  // Flatten unquoted chunks and strip whitespace next to safe CSS punctuators (keep space before `:`).
  const joined: string[] = [];
  for (let idx = 0; idx < raw.length; idx++) {
    const seg = raw[idx];
    if (!seg) continue;
    if (seg.quoted) {
      joined.push(seg.text);
      continue;
    }
    const s = seg.text;
    const prevSeg = raw[idx - 1];
    const nextSeg = raw[idx + 1];
    const trimAfter = /^[{};,>:]$/;
    const trimBefore = /^[{};,>]$/;
    let out = "";
    for (let k = 0; k < s.length; k++) {
      const c = s[k];
      if (c === " ") {
        const prevChar =
          k > 0 ? s[k - 1] : prevSeg && !prevSeg.quoted ? prevSeg.text.at(-1) : undefined;
        const nextChar =
          k + 1 < s.length ? s[k + 1] : nextSeg && !nextSeg.quoted ? nextSeg.text[0] : undefined;
        if ((prevChar && trimAfter.test(prevChar)) || (nextChar && trimBefore.test(nextChar))) {
          continue;
        }
      }
      out += c;
    }
    joined.push(out.replace(/;}/g, "}"));
  }
  return joined.join("").trim();
}

export async function buildSiteCss(): Promise<string> {
  const header =
    "/* relembra (MIT), minified from site/assets/site.css by scripts/site/build.ts. Do not edit. */\n";
  return header + minifyCss(readFileSync(`${assets}site.css`, "utf8"));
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
