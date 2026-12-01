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

export async function buildSiteCss(): Promise<string> {
  const result = await Bun.build({
    entrypoints: [`${assets}site.css`],
    minify: true,
    external: ["*.woff2"],
  });
  const header =
    "/* relembra (MIT), minified from site/assets/site.css by scripts/site/build.ts. Do not edit. */\n";
  // Bun 1.4.4 omits quotes around `format(woff2)` while 1.4.6 keeps `format("woff2")`; normalize
  // so every Bun version produces identical bytes.
  const css = (await only(result, "the page stylesheet")).replace(
    /\bformat\(woff2\)/g,
    'format("woff2")',
  );
  return header + css;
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
