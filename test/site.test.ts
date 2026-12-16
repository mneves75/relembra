/**
 * The landing page in site/: the browser bundle of the library it runs, the two Node modules that
 * bundle replaces, and the page's own invariants (both languages, same-origin assets, anchors, CSP).
 *
 * Ways it can fail, each pinned below:
 * - the SHA-256 or deep-equal stand-in disagrees with Node, so the page runs a different library;
 * - site/assets/relembra.js is stale: src changed and `bun run build:site` was not run;
 * - the bundle needs a Node global or module, or is an ES module that file:// pages cannot load;
 * - a text exists in one language only, so the other language shows a hole;
 * - an asset is fetched from another origin or from an absolute path, which breaks the Content
 *   Security Policy or the GitHub Pages subpath;
 * - an in-page link points at an id that does not exist;
 * - an inline script is not covered by the CSP hash, so the browser blocks it;
 * - a personal project or a private name reaches the public page;
 * - site/assets/site.min.js is stale, or the first visit outgrows its byte budget.
 */
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { runInNewContext } from "node:vm";
import { buildSiteBundle, buildSiteCss, buildSiteScript } from "../scripts/site/build.js";
import { createHash as siteCreateHash } from "../scripts/site/crypto.js";
import { isDeepStrictEqual as siteDeepEqual } from "../scripts/site/util.js";

const root = join(import.meta.dir, "..");
const site = join(root, "site");
const html = readFileSync(join(site, "index.html"), "utf8");

describe("site: the SHA-256 stand-in", () => {
  const node = (input: string | Uint8Array) =>
    createHash("sha256")
      .update(input as never)
      .digest("hex");
  const ours = (input: string | Uint8Array) =>
    typeof input === "string"
      ? siteCreateHash("sha256").update(input, "utf8").digest("hex")
      : siteCreateHash("sha256").update(input).digest("hex");

  test("matches node:crypto on every length around the block and padding edges", () => {
    for (let length = 0; length <= 200; length++) {
      const text = "a".repeat(length);
      expect(ours(text)).toBe(node(text));
    }
  });

  test("matches node:crypto on multi-byte text, a lone surrogate and bytes", () => {
    const inputs = [
      "As migrações rodam com `bun run migrate`, nunca na mão.",
      "😀👍🏽 ação ✓ 中文",
      "\ud800 alone",
      JSON.stringify([1, "note", "projeto-a", "agente-a", "Testes precisam de TZ=UTC.", false]),
    ];
    for (const input of inputs) expect(ours(input)).toBe(node(input));
    const bytes = new Uint8Array(300).map((_, i) => (i * 37) % 256);
    expect(ours(bytes)).toBe(node(bytes));
  });

  test("refuses what the library never asks for", () => {
    expect(() => siteCreateHash("md5")).toThrow();
    expect(() =>
      siteCreateHash("sha256")
        .update("x")
        .digest("base64" as "hex"),
    ).toThrow();
  });
});

describe("site: the deep-equal stand-in", () => {
  const memory = {
    id: "m1",
    scope: "projeto-a",
    seq: 3,
    pinned: false,
    notedAt: 1,
    revision: { number: 1, text: "x", at: 1, provenance: { agent: "a", trust: "agent" } },
    status: "live",
  };
  const pairs: [unknown, unknown][] = [
    [memory, structuredClone(memory)],
    [memory, { ...memory, revision: { ...memory.revision, text: "y" } }],
    [memory, { ...memory, supersededBy: undefined }],
    [
      { a: 1, b: 2 },
      { b: 2, a: 1 },
    ],
    [Number.NaN, Number.NaN],
    [0, -0],
    // a hole is not an undefined element
    [[1, undefined, 3], Object.assign(new Array(3), { 0: 1, 2: 3 })],
    [[1, 2], { 0: 1, 1: 2 }],
    [null, {}],
    [{ a: [1, { b: null }] }, { a: [1, { b: null }] }],
    [{ a: [1, { b: null }] }, { a: [1, { b: undefined }] }],
    ["1", 1],
    [Object.create(null), {}],
  ];
  test("agrees with node:util on every pair", () => {
    for (const [a, b] of pairs) expect(siteDeepEqual(a, b)).toBe(isDeepStrictEqual(a, b));
  });

  test("refuses types the library never compares", () => {
    expect(() => siteDeepEqual(new Map(), new Map())).toThrow();
    expect(() => siteDeepEqual(new Date(0), new Date(0))).toThrow();
  });
});

describe("site: the browser bundle", () => {
  test("site/assets/relembra.js is a fresh build of src (run `bun run build:site`)", async () => {
    const committed = readFileSync(join(site, "assets", "relembra.js"), "utf8");
    expect(committed === (await buildSiteBundle())).toBe(true);
  });

  test("is a classic script with no module syntax and no Node module", async () => {
    const bundle = await buildSiteBundle();
    expect(bundle.includes("handoff_save")).toBe(false);
    expect(bundle.includes("Note a memory")).toBe(true);
    expect(bundle).not.toMatch(/\bnode:[a-z]/);
    expect(bundle).not.toMatch(/^\s*(import|export)\b/m);
    expect(bundle).not.toMatch(/\brequire\(/);
  });

  test("site/assets/site.min.js is a fresh minified build of site.js (run `bun run build:site`)", async () => {
    const committed = readFileSync(join(site, "assets", "site.min.js"), "utf8");
    const fresh = await buildSiteScript();
    expect(committed === fresh).toBe(true);
    // the page loads the minified script, never the source beside it
    expect(html).toContain('<script defer src="assets/site.min.js"></script>');
    expect(html).not.toContain('src="assets/site.js"');
    // still one classic script, strict from its first statement (whatever Bun's minifier keeps of
    // the IIFE's own directive), then the IIFE; no module syntax
    expect(fresh).toMatch(/^\/\*[^\n]*\*\/\n"use strict";\(\(\)=>\{(?!"use strict")/);
    expect(fresh).not.toMatch(/(^|[;}])\s*(import|export)\b/m);
  });

  test("site/assets/site.min.css is a fresh minified build of site.css (run `bun run build:site`)", async () => {
    const committed = readFileSync(join(site, "assets", "site.min.css"), "utf8");
    const fresh = await buildSiteCss();
    expect(committed === fresh).toBe(true);
    expect(html).toContain('<link rel="stylesheet" href="assets/site.min.css">');
    expect(html).not.toContain('href="assets/site.css"');
    expect(fresh).toMatch(/url\(["']?fonts\/instrument-display\.woff2["']?\)/);
  });

  test("runs the library with browser globals only", async () => {
    const bundle = await buildSiteBundle();
    // The globals a browser has and a bare JavaScript realm lacks; nothing from Node.
    const sandbox: { relembraDemo?: unknown; [global: string]: unknown } = {
      TextEncoder,
      TextDecoder,
      structuredClone,
      crypto: { randomUUID: () => crypto.randomUUID() },
    };
    runInNewContext(bundle, sandbox);
    const lib = sandbox.relembraDemo as typeof import("../scripts/site/entry.js").demo;
    expect(lib).toBeDefined();

    const scopes = ["projeto-a", "projeto-b", "global"];
    const principals = {
      owner: { id: "dono", readable: scopes, writable: scopes, promotable: [], owned: scopes },
      a: {
        id: "agente-a",
        readable: ["projeto-a", "global"],
        writable: ["projeto-a"],
        promotable: [],
      },
      b: {
        id: "agente-b",
        readable: ["projeto-b", "global"],
        writable: ["projeto-b"],
        promotable: [],
      },
    };
    type Who = keyof typeof principals;
    const memory = lib.createRelembra<Who>({
      store: lib.createMemoryStore(),
      policy: (who) => principals[who],
    });
    const provenance = { agent: "demo", harness: "site", model: "none", host: "browser" };
    const note = (who: Who, scope: string, text: string, opId?: string) =>
      memory.note(who, { scope, text, provenance, ...(opId === undefined ? {} : { opId }) });

    const first = await note("a", "projeto-a", "Os testes precisam de TZ=UTC.", "op-1");
    const retry = await note("a", "projeto-a", "Os testes precisam de TZ=UTC.", "op-1");
    expect(retry.id).toBe(first.id);
    expect(retry.notedAt).toBe(first.notedAt);
    expect(note("a", "projeto-a", "Outro texto.", "op-1")).rejects.toMatchObject({
      name: "OpConflictError",
    });

    const secret = ["pass", "word=", "hunter2-example"].join("");
    expect(note("a", "projeto-a", secret)).rejects.toMatchObject({ rule: "credential" });
    expect(lib.findGuardViolation("linha um\nlinha dois", lib.MAX_MEMORY_BYTES)).toBe("multi-line");
    expect(note("a", "projeto-b", "Escrita fora do escopo.")).rejects.toMatchObject({
      name: "ScopeDeniedError",
    });

    await note("b", "projeto-b", "O app iOS precisa do Xcode 27.");
    expect((await memory.find("b", { query: "TZ" })).length).toBe(0);
    expect((await memory.find("a", { query: "TZ" }))[0]?.memory.id).toBe(first.id);

    const wake = await memory.wake("a", { scope: "projeto-a", budgetBytes: 9500 });
    expect(wake.text).toContain("Os testes precisam de TZ=UTC.");
    expect(new TextEncoder().encode(wake.text).length).toBeLessThanOrEqual(9500);

    await memory.redact("owner", { memoryId: first.id });
    const after = await memory.wake("a", { scope: "projeto-a" });
    expect(after.text).not.toContain("TZ=UTC");

    // Wave 3 browser exports: UTF-8 range slicing, opaque scope-bound cursor, zero-driver manifest.
    const sample = "Migração de sexta — revisão UTF-8 🧪😀";
    const s1 = lib.sliceUtf8(sample, { offsetBytes: 0, maxBytes: 16 });
    expect(s1.byteLength).toBeLessThanOrEqual(16);
    expect(s1.truncatedAfter).toBe(true);
    expect(s1.text.isWellFormed()).toBe(true);
    const cursor = lib.encodeEventCursor({ seq: 1, scopes: ["projeto-a"] });
    expect(cursor).toMatch(/^rlmc1_/);
    expect(lib.decodeEventCursor(cursor, ["projeto-a"])).toBe(1);
    expect(lib.MCP_TOOL_MANIFEST.map((m) => m.name)).toEqual([
      "note",
      "find",
      "brief",
      "wake",
      "retract",
    ]);
    expect(lib.listMcpTools("2025-03-26")).toHaveLength(5);
  });

  test("the #fatia instrument and WebMCP redact_demo contract fail closed even without DOM markers", async () => {
    const html = readFileSync(join(site, "index.html"), "utf8");
    expect(html).toContain('id="fatia"');
    expect(html).toContain('data-erase-act="redact" data-agent-confirm="explicit"');

    const libBundle = await buildSiteBundle();
    const script = await buildSiteScript();
    const fakeEl = () => ({
      className: "",
      textContent: "",
      value: "",
      dataset: {},
      style: { setProperty: () => {} },
      classList: { toggle: () => {} },
      setAttribute: () => {},
      getAttribute: () => null,
      removeAttribute: () => {},
      addEventListener: () => {},
      append: () => {},
      replaceChildren: () => {},
    });
    const fakeDoc = {
      documentElement: { lang: "pt-BR" },
      title: "",
      querySelector: (selector: string) =>
        selector.includes("redact")
          ? null
          : { ...fakeEl(), value: selector.includes("slice") ? "36" : "600" },
      querySelectorAll: () => [],
      addEventListener: () => {},
      createElement: () => fakeEl(),
    };
    const registered: string[] = [];
    const sandbox: Record<string, unknown> = {
      document: fakeDoc,
      TextEncoder,
      TextDecoder,
      URL,
      navigator: {
        language: "pt-BR",
        modelContext: {
          provideContext: ({ tools }: { tools: { name: string }[] }) => {
            registered.push(...tools.map((t) => t.name));
          },
        },
      },
      structuredClone,
      crypto: { randomUUID: () => crypto.randomUUID() },
      setTimeout,
      clearTimeout,
    };
    sandbox["window"] = sandbox;
    runInNewContext(`${libBundle}\n${script}`, sandbox);
    const agent = sandbox["relembraAgent"] as {
      tools: readonly { name: string; inputSchema: { required?: readonly string[] } }[];
      act: (name: string, args?: Record<string, unknown>) => Promise<Record<string, unknown>>;
    };
    expect(agent).toBeDefined();
    expect(registered).toContain("redact_demo");
    const redactTool = agent.tools.find((t) => t.name === "redact_demo");
    expect(redactTool?.inputSchema.required).toEqual(["confirm"]);
    expect(Object.isFrozen(agent.tools[0]?.inputSchema)).toBe(true);
    expect(Object.isFrozen(redactTool?.inputSchema.required)).toBe(true);
    // Even with querySelector() returning null (no DOM attribute present), redact_demo refuses.
    expect(await agent.act("redact_demo", {})).toEqual({
      ok: false,
      error: "confirmation-required",
    });
    expect(await agent.act("redact_demo", { confirm: false })).toEqual({
      ok: false,
      error: "confirmation-required",
    });
    // Wait briefly for startWorlds() async seeding so utf8_slice_demo exercises exportJsonlPage.
    await new Promise((r) => setTimeout(r, 40));
    interface SliceDemoResult {
      readonly ok: boolean;
      readonly slice: { readonly nextOffset?: number; readonly totalBytes: number };
      readonly cursor: string | null;
      readonly hasMore: boolean;
    }
    const page1 = (await agent.act("utf8_slice_demo", {
      offsetBytes: 1,
      maxBytes: 16,
    })) as unknown as SliceDemoResult;
    expect(page1.ok).toBe(true);
    expect(page1.slice.nextOffset).toBeGreaterThan(0);
    expect(typeof page1.cursor).toBe("string");
    expect(page1.cursor).toMatch(/^rlmc1_/);
    expect(page1.hasMore).toBe(true);
    const page2 = (await agent.act("utf8_slice_demo", {
      offsetBytes: page1.slice.nextOffset,
      maxBytes: 16,
      after: page1.cursor,
    })) as unknown as SliceDemoResult;
    expect(page2.ok).toBe(true);
    expect(page2.cursor).not.toBe(page1.cursor);

    // Malformed / out-of-range agent arguments clamp safely or fail closed; snapshot is read-only.
    expect(
      await (agent.act as (n: string, a: unknown) => Promise<Record<string, unknown>>)(
        "wake_preview",
        null,
      ),
    ).toMatchObject({ ok: true });
    expect(await agent.act("wake_preview", { budgetBytes: Number.NaN })).toMatchObject({
      ok: true,
      budgetBytes: 600,
    });
    expect(await agent.act("utf8_slice_demo", { maxBytes: 1, offsetBytes: -5 })).toMatchObject({
      ok: true,
    });
    const snap = (agent as unknown as { snapshot: () => Record<string, unknown> }).snapshot();
    expect(snap["redactRequiresConfirm"]).toBe(false);

    // document.modelContext (Chrome 152+) takes precedence and rejected promises are swallowed safely.
    const docRegistered: string[] = [];
    const docSandbox: Record<string, unknown> = {
      document: {
        ...fakeDoc,
        modelContext: {
          registerTool: (tool: { name: string }) => {
            docRegistered.push(tool.name);
            return Promise.reject(new Error("simulated host rejection"));
          },
        },
      },
      TextEncoder,
      TextDecoder,
      URL,
      navigator: {
        language: "pt-BR",
        modelContext: {
          provideContext: () => {
            throw new Error(
              "should not call navigator.modelContext when document.modelContext exists",
            );
          },
        },
      },
      structuredClone,
      crypto: { randomUUID: () => crypto.randomUUID() },
      setTimeout,
      clearTimeout,
    };
    docSandbox["window"] = docSandbox;
    runInNewContext(`${libBundle}\n${script}`, docSandbox);
    expect(docRegistered).toHaveLength(5);
    expect(docRegistered).toContain("redact_demo");
    await new Promise((r) => setTimeout(r, 20));
  });

  test("the hero's save is idempotent: the same text in the same scope is one memory", async () => {
    const sandbox: { relembraDemo?: unknown; [global: string]: unknown } = {
      TextEncoder,
      TextDecoder,
      structuredClone,
      crypto: { randomUUID: () => crypto.randomUUID() },
    };
    runInNewContext(await buildSiteBundle(), sandbox);
    const lib = sandbox.relembraDemo as typeof import("../scripts/site/entry.js").demo;
    const scopes = ["projeto-a"];
    const memory = lib.createRelembra({
      store: lib.createMemoryStore(),
      policy: () => ({ id: "agente-a", readable: scopes, writable: scopes, promotable: [] }),
    });
    const provenance = { agent: "demo", harness: "site", model: "none", host: "browser" };
    // the derivation site.js uses for a visitor's save
    const save = (text: string) =>
      memory.note(null, {
        scope: "projeto-a",
        text,
        provenance,
        opId: lib.integrationOpId("relembra-site", "projeto-a", "note", text),
      });

    const first = await save("O Redis local escuta na 6380.");
    for (let i = 0; i < 3; i++)
      expect((await save("O Redis local escuta na 6380.")).id).toBe(first.id);
    const other = await save("O Redis local escuta na 6381.");
    expect(other.id).not.toBe(first.id); // positive control: a different text is a new memory
    expect((await memory.recall(null, { scope: "projeto-a" })).length).toBe(2);

    const js = readFileSync(join(site, "assets", "site.js"), "utf8");
    expect(js).toContain('lib.integrationOpId("relembra-site", base.scopes.a, "note", text)');
    // a repeat says so in both languages, in words distinct from the first save's
    expect(js.match(/^ {6}alreadySaved: \(id\) =>/gm)?.length).toBe(2);
    expect(js.match(/^ {6}saved: \(id\) =>/gm)?.length).toBe(2);
    expect(js).toMatch(/`Já estava guardado como \$\{shortId\(id\)\}\./);
    expect(js).toMatch(/`Already saved as \$\{shortId\(id\)\}\./);
  });

  test("the erase demo keeps its state across a language switch, as the other demos do", () => {
    const js = readFileSync(join(site, "assets", "site.js"), "utf8");
    const build = js.slice(
      js.indexOf("async function buildErase()"),
      js.indexOf("async function renderErase("),
    );
    // the rebuilt demo replays the actions taken, after the carriers' wakes
    expect(build.indexOf("for (const act of eraseSteps)")).toBeGreaterThan(
      build.indexOf("mcpWake"),
    );
    // the switch paints the replayed outcome in the new language instead of blanking it
    const start = js.slice(
      js.indexOf("async function startWorlds()"),
      js.indexOf("function switchWorlds("),
    );
    expect(start).toContain("eraseOut.textContent = eraseMessage(erase.outcome);");
    expect(start).not.toContain('eraseOut.textContent = "";');
    // positive control: restart clears the record
    expect(js).toContain("eraseSteps.length = 0;");
  });
});

/** Elements in document order, with their attributes and the path of open parents. */
async function elements(source: string) {
  const found: { tag: string; attrs: Map<string, string>; parent: number; index: number }[] = [];
  const stack: number[] = [];
  // the HTML void elements the page uses, plus the SVG shapes it writes without a closing tag
  const voids = new Set([
    "meta",
    "link",
    "img",
    "input",
    "br",
    "hr",
    "source",
    "track",
    "path",
    "rect",
  ]);
  let index = 0;
  const rewriter = new HTMLRewriter().on("*", {
    element(element) {
      const me = index++;
      found.push({
        tag: element.tagName,
        attrs: new Map(element.attributes),
        parent: stack.at(-1) ?? -1,
        index: me,
      });
      if (voids.has(element.tagName) || element.selfClosing) return;
      stack.push(me);
      element.onEndTag(() => {
        stack.pop();
      });
    },
  });
  await rewriter.transform(new Response(source)).text();
  return found;
}

describe("site: the page", () => {
  test("every text has both languages, as adjacent pt-BR and en siblings", async () => {
    const all = await elements(html);
    const byParent = new Map<number, string[]>();
    for (const el of all) {
      const lang = el.attrs.get("lang");
      if (el.tag === "html" || (lang !== "pt-BR" && lang !== "en")) continue;
      byParent.set(el.parent, [...(byParent.get(el.parent) ?? []), lang]);
    }
    expect(byParent.size).toBeGreaterThan(50);
    const unpaired = [...byParent].filter(
      ([, langs]) =>
        langs.length % 2 !== 0 || langs.some((l, i) => l !== (i % 2 === 0 ? "pt-BR" : "en")),
    );
    expect(unpaired.map(([parent]) => all[parent]?.attrs.get("id") ?? all[parent]?.tag)).toEqual(
      [],
    );
  });

  test("loads every asset from its own folder, by relative path", async () => {
    const all = await elements(html);
    const loads = all.flatMap((el) => {
      if (el.tag === "a") return [];
      return ["src", "href", "poster"].flatMap((name) => el.attrs.get(name) ?? []);
    });
    expect(loads.length).toBeGreaterThan(3);
    expect(loads.filter((url) => /^([a-z]+:|\/)/i.test(url))).toEqual([]);
    const css = readFileSync(join(site, "assets", "site.css"), "utf8");
    expect([...css.matchAll(/url\(\s*["']?([^"')]+)/g)].map((m) => m[1])).not.toContainEqual(
      expect.stringMatching(/^([a-z]+:|\/)/i),
    );
    expect(css).not.toMatch(/@import/);
  });

  test("every in-page link has a target", async () => {
    const all = await elements(html);
    const ids = new Set(all.flatMap((el) => el.attrs.get("id") ?? []));
    const targets = all.flatMap((el) => {
      const href = el.attrs.get("href");
      return href?.startsWith("#") && href.length > 1 ? [href.slice(1)] : [];
    });
    expect(targets.length).toBeGreaterThan(5);
    expect(targets.filter((id) => !ids.has(id))).toEqual([]);
  });

  test("the Content Security Policy allows exactly the inline scripts the page has", () => {
    const policy = /http-equiv="Content-Security-Policy"\s+content="([^"]+)"/.exec(html)?.[1];
    expect(policy).toBeDefined();
    expect(policy).toContain("default-src 'self'");
    const inline = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1] ?? "");
    expect(inline.length).toBeGreaterThan(0);
    for (const code of inline) {
      const hash = createHash("sha256").update(code, "utf8").digest("base64");
      expect(policy).toContain(`'sha256-${hash}'`);
    }
    expect(policy).not.toContain("unsafe-inline");
  });

  test("names no personal project and no private deployment", () => {
    // The words are kept as SHA-256 digests of their lowercase form, so this file names none of
    // them; every window of each length is hashed, so a word inside a longer one is found too.
    const forbidden = new Set([
      "8ca3e7efe0956df3a6f92163bf77e33bf17086335245fab9fde857dd29c717f9",
      "fb38a93fd89e1a5fc7852a5d7109e321d23a721a1899292273ac5a21dc4db378",
    ]);
    const lengths = [6];
    const found = (text: string) => {
      const lower = text.toLowerCase();
      const hits = new Set<string>();
      for (const length of lengths) {
        for (let at = 0; at + length <= lower.length; at++) {
          const word = lower.slice(at, at + length);
          if (forbidden.has(createHash("sha256").update(word).digest("hex"))) hits.add(word);
        }
      }
      return [...hits];
    };
    // positive control: a planted word is found inside a longer one, whatever its case
    expect(found("Imported from the XOptMemY log.")).toEqual(["optmem"]);
    const files = readdirSync(site, { recursive: true, encoding: "utf8" }).filter((f) =>
      /\.(html|css|js|txt|svg|vtt)$/.test(f),
    );
    // positive control: the scan reads the page, its script and security.txt
    expect(files).toEqual(
      expect.arrayContaining([
        "index.html",
        join("assets", "site.js"),
        join(".well-known", "security.txt"),
      ]),
    );
    for (const file of files) {
      expect({ file, found: found(readFileSync(join(site, file), "utf8")) }).toEqual({
        file,
        found: [],
      });
    }
  });

  test("every version the page states is the one package.json publishes", () => {
    const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    const stated = [
      ...html.matchAll(/\b(?:[Vv]ersão|[Vv]ersion) (\d+\.\d+\.\d+(?:-[0-9A-Za-z.]*[0-9A-Za-z])?)/g),
    ].map((m) => m[1]);
    // At least one mention (scripts/deploy.sh's live-site check needs one), and all equal.
    expect(stated.length).toBeGreaterThanOrEqual(1);
    expect(new Set(stated)).toEqual(new Set([version]));
  });

  test("demo email addresses use domains reserved for documentation", () => {
    const js = readFileSync(join(site, "assets", "site.js"), "utf8");
    const domains = [...`${html}\n${js}`.matchAll(/[\w.+-]+@([a-z0-9-]+(?:\.[a-z0-9-]+)+)/gi)].map(
      (m) => m[1]?.toLowerCase(),
    );
    // positive control: the redaction demo has addresses in both languages
    expect(domains.length).toBeGreaterThanOrEqual(4);
    expect(
      domains.filter((d) => !/^example\.(com|org|net)$|\.(example|invalid|test)$/.test(d ?? "")),
    ).toEqual([]);
  });

  test("security.txt names the reporting channel, an expiry and its own URL (RFC 9116)", () => {
    const text = readFileSync(join(site, ".well-known", "security.txt"), "utf8");
    const fields = new Map(
      text
        .split("\n")
        .filter((line) => line && !line.startsWith("#"))
        .map((line) => [
          line.slice(0, line.indexOf(":")),
          line.slice(line.indexOf(":") + 1).trim(),
        ]),
    );
    expect(fields.get("Contact")).toBe(
      "https://github.com/mneves75/relembra/security/advisories/new",
    );
    expect(fields.get("Policy")).toBe("https://github.com/mneves75/relembra/security/policy");
    expect(fields.get("Canonical")).toBe(
      "https://mneves75.github.io/relembra/.well-known/security.txt",
    );
    const expires = fields.get("Expires") ?? "";
    expect(expires).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    expect(Number.isNaN(Date.parse(expires))).toBe(false);
  });

  // Extract the first inline <script> body without regex tag filtering.
  function inlineScript(documentHtml: string): string {
    const open = "<script>";
    const close = "</script>";
    const start = documentHtml.indexOf(open);
    if (start < 0) return "";
    const bodyStart = start + open.length;
    const end = documentHtml.indexOf(close, bodyStart);
    return end < 0 ? "" : documentHtml.slice(bodyStart, end);
  }

  test("the first paint skips optional web fonts on constrained connections", () => {
    const boot = inlineScript(html);
    for (const [connection, skip] of [
      [undefined, false],
      [{ effectiveType: "4g" }, false],
      [{ effectiveType: "4g", saveData: true }, true],
      ...["slow-2g", "2g", "3g"].map((effectiveType) => [{ effectiveType }, true] as const),
    ] as const) {
      const classes = new Set<string>();
      runInNewContext(boot, {
        document: { documentElement: { classList: classes } },
        navigator: { language: "en", connection },
      });
      expect(classes.has("system-type")).toBe(skip);
    }
    expect(html).not.toContain('as="font"');
    expect(readFileSync(join(site, "assets", "site.css"), "utf8")).toMatch(
      /\.system-type\s*\{[^}]*--display:\s*var\(--sans\)/,
    );
  });

  test("theme and motion: the bootstrap sets neither, and the page has no toggle for them", async () => {
    const boot = inlineScript(html);
    // positive control: the bootstrap exists and still sets the language
    expect(boot).toContain("d.lang=l");
    const attrs = new Map<string, string>();
    const element = {
      classList: { add() {} },
      lang: "",
      setAttribute: (name: string, value: string) => attrs.set(name, value),
    };
    runInNewContext(boot, {
      document: { documentElement: element },
      localStorage: { getItem: () => "dark" },
      matchMedia: () => ({ matches: true }),
      navigator: { language: "pt-BR" },
    });
    expect(element.lang).toBe("pt-BR");
    expect([...attrs.keys()]).toEqual([]);
    const all = await elements(html);
    // positive control: the language switch is found by the same scan
    expect(all.filter((el) => el.attrs.has("data-set-lang")).length).toBe(2);
    expect(
      all.filter(
        (el) => ["theme"].includes(el.attrs.get("id") ?? "") || el.attrs.has("data-motion-toggle"),
      ),
    ).toEqual([]);
  });

  test("language: ?lang= in the link wins, then a saved choice, then the browser", () => {
    const boot = inlineScript(html);
    const langFor = (search: string, stored: string | null, browser: string) => {
      const element = { classList: { add() {} }, lang: "", setAttribute() {} };
      runInNewContext(boot, {
        document: { documentElement: element },
        localStorage: { getItem: (key: string) => (key === "relembra-lang" ? stored : null) },
        matchMedia: () => ({ matches: false }),
        navigator: { language: browser },
        location: { search },
        URLSearchParams,
      });
      return element.lang;
    };
    // positive control: without a parameter the browser and the saved choice decide, as before
    expect(langFor("", null, "pt-BR")).toBe("pt-BR");
    expect(langFor("", null, "en-US")).toBe("en");
    expect(langFor("", "en", "pt-BR")).toBe("en");
    // a shared link names its language, whatever the browser or an earlier visit chose
    expect(langFor("?lang=en", "pt-BR", "pt-BR")).toBe("en");
    expect(langFor("?lang=pt-BR", "en", "en-US")).toBe("pt-BR");
    // anything else in the parameter is ignored
    expect(langFor("?lang=fr", null, "pt-BR")).toBe("pt-BR");
    expect(langFor("?lang=<b>", "en", "pt-BR")).toBe("en");
  });

  // With no motion toggle, the stylesheet honours the system's reduced-motion preference itself,
  // with every transition behind it.
  test("motion: every transition and animation sits behind prefers-reduced-motion", () => {
    const css = readFileSync(join(site, "assets", "site.css"), "utf8");
    const js = readFileSync(join(site, "assets", "site.js"), "utf8");
    const gate = "@media (prefers-reduced-motion: no-preference) {";
    // positive control: the gate exists and holds transitions
    const at = css.indexOf(gate);
    expect(at).toBeGreaterThan(-1);
    const outside = css.slice(0, at);
    expect(css.slice(at)).toMatch(/\btransition\s*:/);
    // nothing moves before the gate, and nothing keys on the old attribute
    expect(outside).not.toMatch(/\b(transition|animation)\s*:/);
    expect(`${html}\n${css}\n${js}`).not.toContain("data-motion");
  });

  test("ticks and hatches: every repeating gradient interpolates in sRGB", () => {
    // Firefox draws no stripe for a repeating gradient interpolated in OKLab, the default once a
    // stop is an oklch() colour, as every token is; a hard stop looks the same in either space.
    const css = readFileSync(join(site, "assets", "site.css"), "utf8");
    const gradients = css.match(/repeating-linear-gradient\([^,]*,/g) ?? [];
    expect(gradients.length).toBeGreaterThanOrEqual(6); // positive control: the motif is there
    expect(
      gradients.filter((g) => !/^repeating-linear-gradient\(\d+deg in srgb,$/.test(g)),
    ).toEqual([]);
    // The ruler's 28 minor ticks are one solid layer each, on the ruler and on its fill: a
    // repeating gradient's fractional period (the width / 28) drops ticks in WebKit.
    const block = (selector: string) =>
      css.slice(css.indexOf(`${selector} {`)).split("\n}")[0] ?? "";
    for (const selector of [".ruler", ".ruler__fill"]) {
      const layers = block(selector).match(/var\(--minor\) calc\(100% \* (\d+) \/ 28\)/g) ?? [];
      expect({ selector, layers: layers.length }).toEqual({ selector, layers: 28 });
    }
  });

  test("table parts keep explicit roles, since phone CSS changes their display", async () => {
    // Safari with VoiceOver drops table semantics from a table element whose display CSS changes;
    // the roles in the markup restore them.
    const expected: Record<string, string> = {
      table: "table",
      thead: "rowgroup",
      tbody: "rowgroup",
      tr: "row",
      td: "cell",
    };
    const all = await elements(html);
    const parts = all.filter((el) => el.tag in expected || el.tag === "th");
    // positive control: the proof table and its 27 data rows are found
    expect(parts.filter((el) => el.tag === "tr").length).toBe(29);
    const wrong = parts.filter((el) => {
      const role = el.attrs.get("role");
      if (el.tag !== "th") return role !== expected[el.tag];
      return role !== (el.attrs.get("scope") === "col" ? "columnheader" : "rowheader");
    });
    expect(wrong.map((el) => el.tag)).toEqual([]);
  });

  test("every output echoing typed or returned text sits in a column that wraps any word", async () => {
    // A visitor can type a 1,000-character word; it must wrap inside its column, never push the
    // page sideways. overflow-wrap is inherited, so the rule lives on the containers.
    const css = readFileSync(join(site, "assets", "site.css"), "utf8");
    const rules = [...css.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(
      ([, selectors, body]) => ({
        selectors: (selectors ?? "").split(",").map((s) => s.trim()),
        body: body ?? "",
      }),
    );
    const classesWith = (declaration: RegExp) =>
      new Set(
        rules
          .filter((rule) => declaration.test(rule.body))
          .flatMap((rule) => rule.selectors)
          .filter((s) => /^\.[\w-]+$/.test(s))
          .map((s) => s.slice(1)),
      );
    const wraps = classesWith(/overflow-wrap:\s*anywhere/);
    const shrinks = classesWith(/min-inline-size:\s*0/);
    const echoes = [
      "data-saved",
      "data-find-out",
      "data-drawers",
      "data-wake-sum",
      "data-wakelist",
      "data-erase",
      "data-carriers",
      "data-erase-out",
    ];
    const all = await elements(html);
    const outputs = all.filter(
      (el) =>
        echoes.some((name) => el.attrs.has(name)) ||
        el.attrs.get("id") === "try-verdict" ||
        (el.attrs.get("class") ?? "").split(/\s+/).includes("sl--wake"),
    );
    // positive control: every echo point is found, once (plus the verdict and the wake line)
    expect(outputs.length).toBe(echoes.length + 2);
    const column = (el: (typeof all)[number]) => {
      for (let at = el.parent; at !== -1; at = all[at]?.parent ?? -1) {
        const classes = (all[at]?.attrs.get("class") ?? "").split(/\s+/);
        const hit = classes.find((name) => wraps.has(name));
        if (hit) return hit;
      }
      return null;
    };
    const loose = outputs.filter((el) => {
      const hit = column(el);
      return !hit || !shrinks.has(hit);
    });
    expect(loose.map((el) => [...el.attrs.keys()].join(" "))).toEqual([]);
  });

  test("every focusable code block has a name in both languages", async () => {
    const all = await elements(html);
    const blocks = all.filter((el) => el.tag === "pre" && el.attrs.has("tabindex"));
    // positive control: the try-it line, the four commands, the note's output and the UTF-8 slice box
    expect(blocks.length).toBe(7);
    const unnamed = blocks.filter((el) => {
      const pt = el.attrs.get("data-label-pt") ?? "";
      const en = el.attrs.get("data-label-en") ?? "";
      // a bare pre is generic, which may not carry a name: the group role lets it
      return (
        !pt ||
        !en ||
        pt === en ||
        el.attrs.get("aria-label") !== pt ||
        el.attrs.get("role") !== "group"
      );
    });
    expect(unnamed.map((el) => el.attrs.get("class"))).toEqual([]);
  });

  test("explains plainly without naming the method it borrows", () => {
    const page = readFileSync(join(site, "index.html"), "utf8");
    // Positive control: the "how it works" section this rule guards.
    expect(page).toContain('id="como"');
    expect(page.match(/[^<>]{0,40}feynman[^<>]{0,40}/gi)).toBeNull();
  });

  test("copy buttons use declarative invoker commands, distinct bilingual names and external status regions", async () => {
    const all = await elements(html);
    const copyButtons = all.filter(
      (el) => el.tag === "button" && el.attrs.get("command") === "--copy",
    );
    expect(copyButtons.length).toBe(4);
    const targets = new Set(copyButtons.map((el) => el.attrs.get("commandfor")));
    expect(targets.size).toBe(4);
    const ids = new Set(all.flatMap((el) => el.attrs.get("id") ?? []));
    for (const target of targets) expect(ids.has(target ?? "")).toBe(true);
    const ptNames = new Set(copyButtons.map((el) => el.attrs.get("data-label-pt")));
    const enNames = new Set(copyButtons.map((el) => el.attrs.get("data-label-en")));
    expect(ptNames.size).toBe(4);
    expect(enNames.size).toBe(4);
    for (const btn of copyButtons) {
      expect(btn.attrs.get("aria-label")).toBe(btn.attrs.get("data-label-pt"));
      expect(btn.attrs.get("data-label-pt")).toMatch(/^Copiar /);
      expect(btn.attrs.get("data-label-en")).toMatch(/^Copy /);
      const statusSibling = all.find(
        (el) =>
          el.parent === btn.parent && el.index > btn.index && el.attrs.get("role") === "status",
      );
      expect(statusSibling).toBeDefined();
    }
    const js = readFileSync(join(site, "assets", "site.js"), "utf8");
    const reportFn = js.slice(
      js.indexOf("function reportCopy("),
      js.indexOf("async function copyCommand("),
    );
    // Keep button text intact (WCAG 2.5.3 Label in Name) and cancel pending rAF on replace/clear.
    expect(reportFn).not.toContain("button.textContent");
    expect(reportFn).toContain("cancelAnimationFrame(copyRafs.get(button))");
    const mainEl = all.find((el) => el.tag === "main");
    expect(mainEl?.attrs.get("id")).toBe("main");
    expect(mainEl?.attrs.get("tabindex")).toBe("-1");
  });

  test("stylesheet normalizes fallback font metrics and defers only below-the-fold sections", () => {
    const css = readFileSync(join(site, "assets", "site.css"), "utf8");
    expect(css).toMatch(/html\s*\{[^}]*font-size-adjust:\s*from-font/);
    expect(css).toMatch(/code,\s*pre,\s*\.num\s*\{[^}]*font-size-adjust:\s*from-font/);
    // Above-the-fold hero must never defer rendering.
    expect(css).not.toMatch(/#teste\s*\{[^}]*content-visibility:\s*auto/);
    for (const sel of ["#medido", "#caixa", "#perguntas", ".foot"]) {
      const escaped = sel.replace(".", "\\.");
      expect(css).toMatch(
        new RegExp(
          `${escaped}\\s*\\{[^}]*content-visibility:\\s*auto;[^}]*contain-intrinsic-size:\\s*auto none auto`,
        ),
      );
    }
  });
});

describe("site: first-load bytes", () => {
  // What a first visit fetches from site/ before any interaction: the page, its stylesheet, its
  // scripts, the optional font and the icon (the video poster loads on scroll). GitHub Pages
  // sends text gzipped and woff2 as it is. Keep this below half of the original 129.8 KB.
  const BUDGET = 64_000;

  async function firstLoad(read: (path: string) => Uint8Array<ArrayBuffer>) {
    const page = new TextDecoder().decode(read("index.html"));
    const loads = (await elements(page)).flatMap((el) => {
      const rel = el.attrs.get("rel") ?? "";
      if (el.tag === "script") return el.attrs.get("src") ?? [];
      if (el.tag === "link" && /^(stylesheet|preload|icon)$/.test(rel))
        return el.attrs.get("href") ?? [];
      return [];
    });
    const sizes = new Map<string, number>();
    for (const path of ["index.html", ...new Set(loads), "assets/fonts/instrument-display.woff2"]) {
      const bytes = read(path);
      sizes.set(
        path,
        path.endsWith(".woff2") ? bytes.length : Bun.gzipSync(bytes, { level: 9 }).length,
      );
    }
    return { sizes, total: [...sizes.values()].reduce((a, b) => a + b, 0) };
  }
  const fromSite = (path: string) => new Uint8Array(readFileSync(join(site, path)));

  test("the page, its stylesheet, scripts, optional font and icon stay within the budget", async () => {
    const { sizes, total } = await firstLoad(fromSite);
    // positive control: the scan finds every first-load asset, and no latin-ext face
    expect([...sizes.keys()].sort()).toEqual([
      "assets/favicon.svg",
      "assets/fonts/instrument-display.woff2",
      "assets/relembra.js",
      "assets/site.min.css",
      "assets/site.min.js",
      "index.html",
    ]);
    expect(total).toBeLessThanOrEqual(BUDGET);
    expect(total - fromSite("assets/fonts/instrument-display.woff2").length).toBeLessThan(46_000);
    const css = readFileSync(join(site, "assets", "site.css"), "utf8");
    expect([...css.matchAll(/url\("fonts\/(.*?)"\)/g)].map((match) => match[1])).toEqual([
      "instrument-display.woff2",
    ]);
    expect(css).toContain("font-display: optional");
  });

  test("the lazy film keeps its aspect ratio and a small poster", async () => {
    const film = (await elements(html)).find((element) => element.tag === "video");
    expect(film?.attrs.get("loading")).toBe("lazy");
    expect(film?.attrs.get("preload")).toBe("none");
    expect(film?.attrs.get("width")).toBe("1280");
    expect(film?.attrs.get("height")).toBe("720");
    expect(film?.attrs.get("poster")).toBe("assets/poster.svg");
    const poster = fromSite("assets/poster.svg");
    expect(poster.length).toBeLessThan(2_000);
    expect(new TextDecoder().decode(poster)).toContain('viewBox="0 0 1280 720"');
  });

  test("positive control: 8 KB more of incompressible script breaks the budget", async () => {
    const noise = crypto.getRandomValues(new Uint8Array(8192));
    const { total } = await firstLoad((path) =>
      path === "assets/site.min.js"
        ? new Uint8Array([...fromSite(path), ...noise])
        : fromSite(path),
    );
    expect(total).toBeGreaterThan(BUDGET);
  });
});
