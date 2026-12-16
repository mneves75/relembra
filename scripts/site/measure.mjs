/** Run from the repository root with playwright-core on NODE_PATH and Chrome installed. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { gzipSync } from "node:zlib";

const { chromium } = createRequire(import.meta.url)("playwright-core");
const samples = Number(process.argv[2] ?? 3);
const revision = process.argv[3];
if (revision) assert(/^[a-f0-9]{7,40}$/.test(revision));
assert(Number.isInteger(samples) && samples > 0);
// Prepare both revisions in memory before timing any browser requests.
const files = new Map();
function add(path, type, compressed = true) {
  const data = path.endsWith(".vtt")
    ? execFileSync("git", ["show", `origin/gh-pages:${path}`])
    : revision
      ? execFileSync("git", ["show", `${revision}:site/${path}`])
      : readFileSync(`site/${path}`);
  files.set(path, { type, compressed, body: compressed ? gzipSync(data, { level: 9 }) : data });
  return data;
}
const html = add("index.html", "text/html").toString();
if (html.includes("assets/site.min.css")) add("assets/site.min.css", "text/css");
else add("assets/site.css", "text/css");
add("assets/site.min.js", "text/javascript");
add("assets/relembra.js", "text/javascript");
add("assets/favicon.svg", "image/svg+xml");
add("assets/fonts/instrument-display.woff2", "font/woff2", false);
add("assets/video/relembra-explicacao.en.vtt", "text/vtt");
add("assets/video/relembra-explicacao.pt-BR.vtt", "text/vtt");
if (html.includes("assets/poster.webp")) add("assets/poster.webp", "image/webp", false);
else add("assets/poster.svg", "image/svg+xml");
const video = execFileSync(
  "git",
  ["show", "origin/gh-pages:assets/video/relembra-explicacao.mp4"],
  { maxBuffer: 32 * 1024 * 1024 },
);
const server = createServer((req, res) => {
  const path = new URL(req.url, "http://localhost").pathname.slice(1) || "index.html";
  if (path === "assets/video/relembra-explicacao.mp4") {
    const offset = Number(req.headers.range?.match(/^bytes=(\d+)-/)?.[1] ?? 0);
    res.writeHead(206, {
      "Content-Type": "video/mp4",
      "Content-Length": video.length - offset,
      "Content-Range": `bytes ${offset}-${video.length - 1}/${video.length}`,
    });
    return res.end(video.subarray(offset));
  }
  const file = files.get(path);
  if (!file) return res.writeHead(404).end();
  const { type, body, compressed } = file;
  res.setHeader("Content-Type", type);
  res.setHeader("Content-Length", body.length);
  if (compressed) res.setHeader("Content-Encoding", "gzip");
  res.end(body);
});
const browser = await chromium.launch({ channel: "chrome" });
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
async function run(width, lang, sample) {
  const page = await browser.newPage({
    viewport: { width, height: width === 390 ? 844 : 900 },
    permissions: ["clipboard-write"],
  });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("response", (r) => {
    if (!r.ok()) errors.push(`${r.status()} ${r.url()}`);
  });
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Network.enable");
  await cdp.send("Network.setCacheDisabled", { cacheDisabled: true });
  await cdp.send("Network.emulateNetworkConditions", {
    offline: false,
    latency: 400,
    downloadThroughput: 62500,
    uploadThroughput: 62500,
  });
  let sent = 0,
    received = 0,
    requests = 0;
  cdp.on("Network.requestWillBeSentExtraInfo", ({ headers }) => {
    sent += Buffer.byteLength(
      Object.entries(headers)
        .map(([k, v]) => `${k}: ${v}\r\n`)
        .join(""),
    );
    requests++;
  });
  cdp.on("Network.loadingFinished", ({ encodedDataLength }) => {
    received += encodedDataLength;
  });
  await page.addInitScript(() => {
    window.phase = "load";
    window.shifts = [];
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries())
        window.shifts.push({
          phase: window.phase,
          input: entry.hadRecentInput,
          score: entry.value,
          nodes: entry.sources.map((s) => s.node?.id || s.node?.className || s.node?.nodeName),
        });
    }).observe({ type: "layout-shift", buffered: true });
  });
  await page.goto(`http://127.0.0.1:${server.address().port}/?lang=${lang}`, {
    waitUntil: "networkidle",
  });
  const initial = {
    sent,
    received,
    requests,
    ...(await page.evaluate(() => ({
      fcp: performance.getEntriesByName("first-contentful-paint")[0].startTime,
      ready: Math.round(performance.getEntriesByType("navigation")[0].domContentLoadedEventEnd),
      resources: performance
        .getEntriesByType("resource")
        .map((r) => [r.name.split("/").pop(), r.encodedBodySize]),
    }))),
  };
  const step = async (selector, fn = (loc) => loc.click()) => {
    await page.evaluate((s) => {
      window.phase = s;
    }, selector);
    await fn(page.locator(selector).first());
    await page.waitForTimeout(175);
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), selector);
  };
  for (const example of ["secret", "invisible", "ok"]) {
    await step(`[data-example=${example}]`);
    assert.equal(await page.locator("#try-save").isEnabled(), example === "ok");
  }
  await step("#try-save");
  await step("[data-who=b]");
  for (const query of ["", "deploy"]) await step("[data-find]", (l) => l.fill(query));
  await step("[data-peek]");
  for (const key of ["Home", "End"]) await step("#budget", (l) => l.press(key));
  for (const act of ["retract", "redact", "deliver", "reset"])
    await step(`[data-erase-act=${act}]`);
  await step("#slice-max", (l) => l.press("Home"));
  for (const act of ["next", "prev", "next", "reset"]) await step(`[data-slice-act=${act}]`);
  await step(".cmd__copy");
  await step(".film", (l) => l.scrollIntoViewIfNeeded());
  await step("summary");
  await step("#perguntas details:nth-of-type(2) summary");
  await step("summary");
  await step(`[data-set-lang="${lang === "en" ? "pt-BR" : "en"}"]`);
  await page.waitForTimeout(750);
  const shifts = await page.evaluate(() => window.shifts);
  console.log(
    JSON.stringify({ sample, width, lang, initial, sent, received, requests, errors, shifts }),
  );
  assert.deepEqual(errors, []);
  if (revision) assert(shifts.every((s) => s.phase === "summary" && s.input));
  else assert.deepEqual(shifts, []);
  if (!revision) {
    const resources = await page.evaluate(() =>
      performance.getEntriesByType("resource").map((r) => r.name),
    );
    assert(resources.some((name) => name.endsWith("/poster.svg")));
    assert(!resources.some((name) => /\.(?:vtt|mp4|woff2)$/.test(name)));
  }
  if (sample === 1 && lang === "pt-BR") {
    // The last click selected English. Separate deliberate video traffic from browsing.
    await cdp.send("Network.emulateNetworkConditions", {
      offline: false,
      latency: 0,
      downloadThroughput: -1,
      uploadThroughput: -1,
    });
    await page.locator(".film").scrollIntoViewIfNeeded();
    await page.locator(".film").evaluate(async (film) => {
      film.muted = true;
      await film.play();
    });
    await page.waitForFunction(() =>
      Array.from(document.querySelector("video").textTracks).some(
        (track) => track.language === "en" && track.mode === "showing" && track.cues?.length > 0,
      ),
    );
    assert.deepEqual(errors, []);
  }
  await page.context().close();
}
try {
  for (let sample = 1; sample <= samples; sample++)
    await Promise.all(
      [390, 1440].flatMap((width) => ["en", "pt-BR"].map((lang) => run(width, lang, sample))),
    );
} finally {
  await browser.close();
  server.close();
}
