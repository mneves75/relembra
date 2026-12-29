import { afterEach, expect } from "bun:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { call, lines, mcp } from "./mcp-support.js";
import {
  BINARY,
  cliTest,
  exportedText,
  git,
  ok,
  posixCliTest,
  refused,
  type Sandbox,
  sandbox,
  sandboxEnv,
} from "./support.js";

let box: Sandbox;
function start() {
  box = sandbox();
  ok(box, ["init"]);
}
afterEach(() => box?.remove());

const text = "Goal: ship search\nDone: add index\nNext: check ranking";
const save = ["handoff", "save", "--agent", "claude"];
const resume = ["handoff", "resume"];
const hook = () => ok(box, ["hook"]).hookSpecificOutput.additionalContext;

cliTest(
  "an acknowledged MCP checkpoint survives abrupt termination without a shutdown hook",
  async () => {
    start();
    const server = spawn(BINARY, ["mcp"], { cwd: box.repo, env: sandboxEnv(box) });
    const replies = createInterface({ input: server.stdout });
    const exited = once(server, "exit");
    try {
      const response = once(replies, "line", { signal: AbortSignal.timeout(10_000) });
      server.stdin.write(lines(call(1, "handoff_save", { agent: "claude", text })));
      const [line] = await response;
      const saved = JSON.parse(line).result.structuredContent;
      expect(saved.state).toBe("open");
      expect(server.kill("SIGKILL")).toBe(true);
      await exited;
      expect(hook()).toContain("relembra handoff resume");
      expect(ok(box, resume)).toMatchObject({ revision: saved.revision, text, agent: "claude" });
    } finally {
      replies.close();
      if (server.exitCode === null && server.signalCode === null) server.kill();
      await exited;
    }
  },
);

cliTest(
  "a fresh process recovers a checkpoint without a final callback, even from a subdirectory",
  () => {
    start();
    const before = hook();
    const saved = ok(box, save, { input: text });
    expect(saved.state).toBe("open");
    expect(hook()).toContain("relembra handoff resume");
    expect(hook()).not.toContain("ranking");
    expect(exportedText(box)).not.toContain("ranking");
    expect(ok(box, ["recall"]).memories).toEqual([]);
    const nested = join(box.repo, "src");
    mkdirSync(nested);
    expect(ok(box, resume, { cwd: nested })).toMatchObject({
      text,
      agent: "claude",
      changed: false,
    });
    writeFileSync(join(nested, "new.ts"), "work after checkpoint");
    const read = ok(box, resume);
    expect(read.changed).toBe(true);
    expect(read.revision).toBe(saved.revision);
    const claim = ok(box, ["handoff", "take", "--agent", "codex", "--rev", saved.revision]);
    expect(claim).toMatchObject({ state: "claimed", agent: "codex", changed: true, text });
    refused(box, [...save, "--rev", saved.revision, "late"], 1, "op-conflict");
    refused(box, [...save, "late"], 1, "op-conflict");
    refused(box, ["handoff", "done", "--rev", saved.revision], 1, "op-conflict");
    const next = ok(box, [
      "handoff",
      "save",
      "new plan",
      "--rev",
      claim.revision,
      "--agent",
      "codex",
    ]);
    expect(ok(box, resume)).toMatchObject({ text: "new plan", changed: false });
    expect(ok(box, ["handoff", "done", "--rev", next.revision])).toEqual({ state: "done" });
    expect(hook()).toBe(before);
    refused(box, resume, 1, "not-found");
    ok(box, [...save, "new task"]);
    refused(box, ["handoff", "done", "--rev", next.revision], 1, "op-conflict");
  },
);

cliTest("the same scope never crosses branches, checkouts or detached HEAD", () => {
  start();
  git(box.repo, "commit", "--allow-empty", "-m", "initial");
  ok(box, [...save, text]);
  git(box.repo, "checkout", "-b", "parallel");
  refused(box, resume, 1, "not-found");
  expect(hook()).not.toContain("handoff");
  git(box.repo, "checkout", "-");
  git(box.repo, "commit", "--allow-empty", "-m", "moved");
  expect(ok(box, resume).changed).toBe(true);
  const linked = join(box.home, "other");
  git(box.repo, "worktree", "add", "--detach", linked, "HEAD");
  git(box.repo, "checkout", "--detach");
  refused(box, resume, 1, "not-found");
  ok(box, [...save, "detached"]);
  refused(box, resume, 1, "not-found", { cwd: linked });
  refused(box, resume, 1, "not-found", { env: { RELEMBRA_SCOPE: "another" } });
  refused(box, resume, 2, "no-scope", { cwd: box.home, env: { RELEMBRA_SCOPE: box.scope } });
});

posixCliTest("a warning about an unreadable directory makes checkout drift unknown", () => {
  start();
  ok(box, [...save, text]);
  expect(ok(box, resume).changed).toBe(false);
  const dir = join(box.repo, "inaccessible");
  mkdirSync(dir);
  writeFileSync(join(dir, "dirty"), "changed");
  chmodSync(dir, 0o000);
  try {
    expect(ok(box, resume)).toMatchObject({ current: null, changed: null });
  } finally {
    chmodSync(dir, 0o700);
  }
  expect(ok(box, resume).changed).toBe(true);
});

if (process.platform === "linux") {
  cliTest("a dirty filename outside UTF-8 makes the handoff comparison unavailable", () => {
    start();
    ok(box, [...save, text]);
    writeFileSync(join(box.repo, "valid-�"), "changed");
    expect(ok(box, resume).changed).toBe(true);
    writeFileSync(
      Buffer.concat([Buffer.from(join(box.repo, "invalid-")), Buffer.from([0xff])]),
      "other",
    );
    expect(ok(box, resume)).toMatchObject({ current: null, changed: null });
  });
}

cliTest("partial setup is recoverable and a damaged checkpoint never echoes raw bytes", () => {
  start();
  const dir = join(box.relembraHome, "handoffs");
  const file = join(dir, "active.db");
  mkdirSync(dir, { mode: 0o700 });
  writeFileSync(file, "", { mode: 0o600 });
  refused(box, resume, 1, "not-found");
  const saved = ok(box, [...save, text]);
  const db = new DatabaseSync(file);
  try {
    db.exec("UPDATE active SET body='damaged-private-data'");
  } finally {
    db.close();
  }
  expect(refused(box, resume, 3, "integrity").stdout).not.toContain("damaged-private-data");
  ok(box, ["handoff", "done", "--rev", saved.revision]);
});

cliTest("resume and take reject incomplete checkpoints without updating the revision", () => {
  start();
  const saved = ok(box, [...save, text]);
  const db = new DatabaseSync(join(box.relembraHome, "handoffs", "active.db"));
  try {
    const row = db.prepare("SELECT body FROM active WHERE revision=?").get(saved.revision);
    const original = JSON.parse(String(row?.["body"]));
    const write = db.prepare("UPDATE active SET body=? WHERE revision=?");
    for (const patch of [
      { savedAt: undefined },
      { savedAt: "yesterday" },
      { snapshot: { digest: original.snapshot.digest } },
      { snapshot: { ...original.snapshot, files: -1 } },
      { snapshot: { ...original.snapshot, head: "truncated" } },
      { snapshot: { ...original.snapshot, digest: "partial" } },
    ]) {
      write.run(JSON.stringify({ ...original, ...patch }), saved.revision);
      refused(box, resume, 3, "integrity");
      refused(box, ["handoff", "take", "--rev", saved.revision], 3, "integrity");
    }
    const replace = db.prepare("UPDATE active SET revision=?, body=?");
    for (const revision of [
      "truncated",
      `${saved.revision.slice(0, 14)}5${saved.revision.slice(15)}`,
      `${saved.revision.slice(0, 19)}0${saved.revision.slice(20)}`,
    ]) {
      const body = JSON.stringify({ ...original, revision });
      replace.run(revision, body);
      refused(box, resume, 3, "integrity");
      refused(box, ["handoff", "take", "--rev", revision], 3, "integrity");
      refused(box, [...save, "--rev", revision, "overwrite"], 3, "integrity");
      expect(db.prepare("SELECT revision,body FROM active").get()).toEqual({ revision, body });
    }
    const broken = JSON.stringify({ ...original, state: "broken" });
    replace.run(saved.revision, broken);
    refused(box, [...save, "--rev", saved.revision, "overwrite"], 3, "integrity");
    expect(db.prepare("SELECT revision,body FROM active").get()).toEqual({
      revision: saved.revision,
      body: broken,
    });
    replace.run(saved.revision, JSON.stringify({ ...original, snapshot: null }));
    expect(ok(box, resume)).toMatchObject({
      revision: saved.revision,
      snapshot: null,
      changed: null,
    });
    write.run(row?.["body"] as string, saved.revision);
    expect(ok(box, resume)).toMatchObject({ revision: saved.revision, changed: false });
  } finally {
    db.close();
  }
});

cliTest("two processes competing for the same revision have one winner", async () => {
  start();
  const saved = ok(box, [...save, text]);
  const children = ["first", "second"].map((agent) =>
    Bun.spawn([BINARY, "handoff", "take", "--agent", agent, "--rev", saved.revision, "--json"], {
      env: sandboxEnv(box),
      cwd: box.repo,
      stdout: "pipe",
      stderr: "pipe",
    }),
  );
  const results = await Promise.all(
    children.map(async (child) => ({
      exit: await child.exited,
      out: await new Response(child.stdout).json(),
    })),
  );
  expect(results.map((r) => r.exit).sort()).toEqual([0, 1]);
  expect(results.find((r) => r.exit === 1)?.out).toMatchObject({ error: { code: "op-conflict" } });
  expect(results.find((r) => r.exit === 0)?.out).toMatchObject({
    data: { revision: ok(box, resume).revision },
  });
});

cliTest("editing an already dirty path changes the digest without storing file names", () => {
  start();
  const file = join(box.repo, "a dirty file");
  writeFileSync(file, "one");
  const saved = ok(box, [...save, text]);
  expect(saved.snapshot.files).toBe(1);
  writeFileSync(file, "two more");
  expect(ok(box, resume).changed).toBe(true);
  expect(JSON.stringify(ok(box, resume))).not.toContain("a dirty file");
  git(box.repo, "config", "filter.odd name.clean", "false");
  expect(ok(box, resume)).toMatchObject({ changed: null, current: null, text });
});

cliTest("bounded, screened input and budgets", () => {
  start();
  refused(box, [...save, "goal\npassword=not-a-real-password-123"], 1, "guard");
  refused(box, save, 1, "guard", { input: "é".repeat(4097) });
  refused(box, ["handoff", "done"], 2, "usage");
  ok(box, save, { input: "é".repeat(4096) });
  expect(
    Buffer.byteLength(ok(box, ["hook", "--budget", "36"]).hookSpecificOutput.additionalContext),
  ).toBeLessThanOrEqual(36);
});

cliTest("MCP and CLI share state and compare revisions, with no scope or path argument", () => {
  start();
  const invoke = (name: string, args: Record<string, unknown> = {}) =>
    mcp(box, lines(call(1, name, args))).byId(1);
  const saved = invoke("handoff_save", { text, agent: "claude" }).result.structuredContent;
  expect(ok(box, resume).revision).toBe(saved.revision);
  expect(invoke("handoff_resume").result.structuredContent.text).toBe(text);
  expect(invoke("handoff_resume", { scope: "global" }).error?.code).toBe(-32602);
  const take = invoke("handoff_take", { revision: saved.revision, agent: "codex" }).result
    .structuredContent;
  expect(invoke("handoff_done", { revision: saved.revision }).result.isError).toBe(true);
  expect(invoke("handoff_done", { revision: take.revision }).result.structuredContent.state).toBe(
    "done",
  );
  const original = ok(box, ["note", "first"]).memory;
  const replacement = invoke("supersede", { memoryId: original.id, text: "second", pin: true });
  expect(ok(box, ["recall"]).memories).toMatchObject([
    {
      id: replacement.result.structuredContent.memoryId,
      revision: { text: "second" },
      pinned: true,
    },
  ]);
});

cliTest("handoff --ttl validates duration and expires hints/resume/take cleanly", () => {
  start();
  refused(box, [...save, "--ttl", "10s", text], 2, "usage");
  refused(box, [...save, "--ttl", "999d", text], 2, "usage");
  refused(box, [...save, "--ttl", "bogus", text], 2, "usage");
  const saved = ok(box, [...save, "--ttl", "5m", text]);
  expect(typeof saved.expiresAt).toBe("string");
  expect(ok(box, resume).expiresAt).toBe(saved.expiresAt);
  expect(ok(box, ["hook"]).hookSpecificOutput.additionalContext).toContain("handoff resume");

  // Force expiration directly in the disposable SQLite checkpoint DB.
  const dbPath = join(box.relembraHome, "handoffs", "active.db");
  const db = new DatabaseSync(dbPath);
  const expiredBody = JSON.stringify({
    revision: saved.revision,
    agent: "unknown",
    text,
    state: "open",
    savedAt: "2020-01-01T00:00:00.000Z",
    expiresAt: "2020-01-01T00:05:00.000Z",
    snapshot: saved.snapshot,
  });
  db.prepare("UPDATE active SET body = ? WHERE revision = ?").run(expiredBody, saved.revision);
  db.close();

  expect(ok(box, ["hook"]).hookSpecificOutput.additionalContext).not.toContain("handoff resume");
  refused(box, resume, 1, "not-found");
  // Saving without --rev cleanly replaces an expired checkpoint.
  const replacement = ok(box, [...save, "fresh after expiry"]);
  expect(replacement.text).toBe("fresh after expiry");
});
