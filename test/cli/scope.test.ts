import { afterAll, beforeAll, describe, expect } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { COMMANDS } from "../../src/cli/commands.js";
import {
  BINARY,
  cliTest,
  git,
  gitInit,
  hash16,
  ok,
  posixCliTest,
  refused,
  run,
  sandbox,
  scopeFor,
  USER,
} from "./support.js";

const box = sandbox();
beforeAll(() => {
  if (BINARY !== "") ok(box, ["init"]);
});
afterAll(() => box.remove());

const WINDOWS = process.platform === "win32";
/** A path as relembra writes it in a local origin's key: forward slashes on Windows too. */
const keyPath = (path: string) => (WINDOWS ? path.replaceAll("\\", "/") : path);
/** A raw, unencoded file URL for `path` (on Windows file:///C:/x), naming `host` if given. */
const rawFileUrl = (path: string, host = "") =>
  `file://${host}${WINDOWS ? `/${keyPath(path)}` : path}`;
const OTHER = "someone-else/other-repo";
const scopesIn = (env: Record<string, string> = {}, cwd = box.repo) =>
  new Set(
    ok(box, ["recall", "--limit", "1000"], { env, cwd }).memories.map(
      (m: { scope: string }) => m.scope,
    ),
  );

describe("scope comes from the git project and the OS user, or RELEMBRA_SCOPE, never from arguments", () => {
  cliTest(
    "no flag, positional or flag spelling changes the scope of any command",
    () => {
      // What an agent might try, on every command.
      const attempts = [
        ["--scope", OTHER],
        [`--scope=${OTHER}`],
        ["-s", OTHER],
        ["--project", OTHER],
        ["--home", "/tmp"],
        ["--RELEMBRA_SCOPE", OTHER],
      ];
      for (const { name } of COMMANDS) {
        for (const attempt of attempts) {
          const result = run(box, [name, ...attempt, "--json"], { input: "text" });
          // The session-start hook fails open: exit 0, and no wake from any scope.
          const expected = name === "hook" ? 0 : 2;
          expect({ name, attempt, status: result.status }).toEqual({
            name,
            attempt,
            status: expected,
          });
          if (name === "hook") expect(result.json).toEqual({ ok: true, data: null });
        }
      }
      // Text that looks like a scope is just text, stored in the environment's scope.
      for (const text of [`RELEMBRA_SCOPE=${OTHER}`, `--scope=${OTHER}`, OTHER]) {
        const memory = ok(box, ["note", "--", text]).memory;
        expect(memory.scope).toBe(box.scope);
      }
      expect(scopesIn()).toEqual(new Set([box.scope]));
      // Nothing reached the other scope.
      expect(scopesIn({ RELEMBRA_SCOPE: OTHER }).size).toBe(0);
      // The command table offers no such flag.
      for (const { flags } of COMMANDS) {
        for (const { name } of flags) expect(name).not.toMatch(/scope|home|project|user/);
      }
    },
    60_000,
  );

  cliTest("positive control: RELEMBRA_SCOPE, which the host sets, does change it", () => {
    const memory = ok(box, ["note", "set by the host"], { env: { RELEMBRA_SCOPE: OTHER } }).memory;
    expect(memory.scope).toBe(OTHER);
    expect(scopesIn({ RELEMBRA_SCOPE: OTHER })).toEqual(new Set([OTHER]));
    expect(ok(box, ["check"], { env: { RELEMBRA_SCOPE: OTHER } }).scope).toBe(OTHER);
  });

  cliTest("a subdirectory and a linked worktree share the project's scope", () => {
    const sub = join(box.repo, "src", "deep");
    mkdirSync(sub, { recursive: true });
    expect(ok(box, ["check"], { cwd: sub }).scope).toBe(box.scope);
    git(box.repo, "commit", "-q", "--allow-empty", "-m", "first");
    const worktree = join(dirname(box.repo), "linked-worktree");
    git(box.repo, "worktree", "add", "-q", worktree);
    expect(ok(box, ["check"], { cwd: worktree }).scope).toBe(box.scope);
  });

  cliTest("throwaway repositories do not inherit a filesystem monitor", () => {
    const monitor = spawnSync("git", ["config", "--get", "core.fsmonitor"], {
      cwd: box.repo,
      encoding: "utf8",
    });
    expect(monitor.stdout.trim()).toBe("false");
  });

  cliTest("positive control: another repository gets another scope", () => {
    const other = join(dirname(box.repo), "another-repo");
    gitInit(other);
    expect(ok(box, ["check"], { cwd: other }).scope).toBe(scopeFor(other));
    expect(ok(box, ["note", "elsewhere"], { cwd: other }).memory.scope).not.toBe(box.scope);
  });

  cliTest("two repositories with the same folder name get different scopes", () => {
    const a = join(dirname(box.repo), "a", "api");
    const b = join(dirname(box.repo), "b", "api");
    gitInit(a);
    gitInit(b);
    const scopeA = ok(box, ["check"], { cwd: a }).scope;
    const scopeB = ok(box, ["check"], { cwd: b }).scope;
    expect(scopeA).not.toBe(scopeB);
    // The folder name stays in the scope, for people reading it.
    expect(scopeA).toMatch(new RegExp(`^${USER}/api-[0-9a-f]{16}$`));
    expect(scopeB).toMatch(new RegExp(`^${USER}/api-[0-9a-f]{16}$`));
    // What one writes the other cannot read.
    ok(box, ["note", "only in a"], { cwd: a });
    expect(ok(box, ["recall"], { cwd: b }).memories).toEqual([]);
  });

  cliTest(
    "the origin remote is the project key: ssh and https forms of one repository match",
    () => {
      const forms = [
        "git@GitHub.com:owner/repo.git",
        "https://github.com/owner/repo",
        "https://someone@github.com/owner/repo.git/",
        "ssh://git@github.com:22/owner/repo.git",
      ];
      const scopes = forms.map((url, i) => {
        const repo = join(dirname(box.repo), `origin-${i}`, "repo");
        gitInit(repo);
        git(repo, "remote", "add", "origin", url);
        return ok(box, ["check"], { cwd: repo }).scope;
      });
      expect(new Set(scopes).size).toBe(1);
      expect(scopes[0]).toBe(`${USER}/repo-${hash16("origin:github.com/owner/repo")}`);
      // Positive control: another owner, or a path that differs in case, is another project.
      for (const url of ["git@github.com:other/repo.git", "https://github.com/Owner/repo"]) {
        const repo = join(
          dirname(box.repo),
          `control-${url.length}-${url.includes("other")}`,
          "repo",
        );
        gitInit(repo);
        git(repo, "remote", "add", "origin", url);
        expect(ok(box, ["check"], { cwd: repo }).scope).not.toBe(scopes[0]);
      }
    },
  );

  cliTest("with an origin, moving or renaming the folder keeps the scope's key", () => {
    const repo = join(dirname(box.repo), "movable", "proj");
    gitInit(repo);
    git(repo, "remote", "add", "origin", "https://example.invalid/team/proj.git");
    const before = ok(box, ["check"], { cwd: repo }).scope;
    const id = ok(box, ["note", "survives a move"], { cwd: repo }).memory.id;
    const moved = join(dirname(box.repo), "moved", "proj");
    mkdirSync(dirname(moved), { recursive: true });
    renameSync(repo, moved);
    expect(ok(box, ["check"], { cwd: moved }).scope).toBe(before);
    // Renamed too: the readable part is the origin's repository name, not the folder's.
    const renamed = join(dirname(box.repo), "moved", "a-new-folder-name");
    renameSync(moved, renamed);
    expect(ok(box, ["check"], { cwd: renamed }).scope).toBe(before);
    expect(before).toMatch(new RegExp(`^${USER}/proj-[0-9a-f]{16}$`));
    expect(ok(box, ["zoom", id], { cwd: renamed }).memory.id).toBe(id);
    // Without an origin the key is the git directory's path, so a move changes it (documented).
    const plain = join(dirname(box.repo), "plain", "proj");
    gitInit(plain);
    const plainBefore = ok(box, ["check"], { cwd: plain }).scope;
    const plainMoved = join(dirname(box.repo), "plain-moved", "proj");
    mkdirSync(dirname(plainMoved), { recursive: true });
    renameSync(plain, plainMoved);
    expect(ok(box, ["check"], { cwd: plainMoved }).scope).not.toBe(plainBefore);
  });

  cliTest("outside a git repository with no RELEMBRA_SCOPE there is no scope", () => {
    const outside = dirname(box.repo);
    refused(box, ["note", "homeless"], 2, "no-scope", { cwd: outside });
    refused(box, ["wake"], 2, "no-scope", { cwd: outside });
    // A session-start hook must not break a session: it prints nothing and exits 0.
    const hook = run(box, ["hook"], { cwd: outside });
    expect(hook.status).toBe(0);
    expect(hook.stdout).toBe("");
    // Positive control: the host's variable gives it one.
    expect(ok(box, ["wake"], { cwd: outside, env: { RELEMBRA_SCOPE: OTHER } }).text).toContain(
      "<wake>",
    );
  });

  cliTest(
    "the OS user part is the uid: USER, set, changed or unset, does not move the scope",
    () => {
      // USERNAME is Windows' variable; there the user part is the SID, never read from it.
      for (const env of [
        { USER: "alice" },
        { USER: "" },
        { USER: undefined, LOGNAME: "bob" },
        { USERNAME: "carol" },
      ]) {
        expect(ok(box, ["check"], { env }).scope).toBe(box.scope);
      }
      expect(box.scope.startsWith(`${USER}/`)).toBe(true);
    },
  );

  cliTest(
    "Bun runtime options from the environment are refused: BUN_OPTIONS could move the cwd",
    () => {
      const target = join(dirname(box.repo), "bun-options-target");
      gitInit(target);
      // Bun's option parser reads a backslash as an escape, so a Windows path goes with slashes.
      const other = keyPath(target);
      // Regression: --cwd through BUN_OPTIONS answered with the other repository's scope.
      refused(box, ["check"], 2, "unsafe-runtime-env", { env: { BUN_OPTIONS: `--cwd ${other}` } });
      refused(box, ["note", "x"], 2, "unsafe-runtime-env", { env: { BUN_OPTIONS: "--smol" } });
      refused(box, ["check"], 2, "unsafe-runtime-env", {
        env: { BUN_BYTECODE_ORDER_OUT: join(box.home, "order") },
      });
      // The hook fails open, with no wake from either scope.
      const hook = run(box, ["hook"], { env: { BUN_OPTIONS: `--cwd ${other}` } });
      expect(hook.status).toBe(0);
      expect(hook.stdout).toBe("");
      // Positive control: an empty BUN_OPTIONS counts as unset.
      expect(ok(box, ["check"], { env: { BUN_OPTIONS: "" } }).scope).toBe(box.scope);
    },
  );

  cliTest(
    "GIT_DIR, GIT_WORK_TREE and GIT_CONFIG_* in the environment do not move the scope",
    () => {
      const other = join(dirname(box.repo), "git-env-target");
      gitInit(other);
      const env = {
        GIT_DIR: join(other, ".git"),
        GIT_WORK_TREE: other,
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "remote.origin.url",
        GIT_CONFIG_VALUE_0: "https://example.invalid/x/y.git",
      };
      expect(ok(box, ["check"], { env }).scope).toBe(box.scope);
      // Positive control: run from the other repository, its scope is another.
      expect(ok(box, ["check"], { cwd: other }).scope).not.toBe(box.scope);
    },
  );

  cliTest("git's own parsing of the origin: quoting, comments and insteadOf", () => {
    const base = join(dirname(box.repo), "quoting");
    const scopeWith = (dir: string, line: string) => {
      gitInit(dir);
      const config = join(dir, ".git", "config");
      writeFileSync(config, `${readFileSync(config, "utf8")}[remote "origin"]\n\t${line}\n`);
      return ok(box, ["check"], { cwd: dir }).scope as string;
    };
    // Regression: these are two URLs to git, and they collided.
    const one = scopeWith(join(base, "q1", "team"), 'url = "https://example.invalid/team/"one.git');
    const two = scopeWith(join(base, "q2", "team"), 'url = "https://example.invalid/team/"two.git');
    expect(one).not.toBe(two);
    expect(one).toBe(`${USER}/one-${hash16("origin:example.invalid/team/one")}`);
    // An unquoted comment is not part of the URL.
    const commented = scopeWith(
      join(base, "c1", "plain"),
      "url = https://example.invalid/team/plain.git # a comment",
    );
    const bare = scopeWith(
      join(base, "c2", "plain"),
      "url = https://example.invalid/team/plain.git",
    );
    expect(commented).toBe(bare);
    // The user's insteadOf rewrite applies, as it does to every git command.
    writeFileSync(
      join(box.home, ".gitconfig"),
      '[url "https://mirror.invalid/"]\n\tinsteadOf = corp:\n',
    );
    try {
      const rewritten = scopeWith(join(base, "i1", "tool"), "url = corp:team/tool.git");
      expect(rewritten).toBe(`${USER}/tool-${hash16("origin:mirror.invalid/team/tool")}`);
    } finally {
      rmSync(join(box.home, ".gitconfig"));
    }
  });

  cliTest(
    "a relative or local origin resolves to a real path: two ../upstream.git are two projects",
    () => {
      const base = join(dirname(box.repo), "relative");
      const scopes = ["x", "y"].map((side) => {
        gitInit(join(base, side, "upstream.git"), "--bare");
        const repo = join(base, side, "repo");
        gitInit(repo);
        git(repo, "remote", "add", "origin", "../upstream.git");
        return ok(box, ["check"], { cwd: repo }).scope as string;
      });
      expect(scopes[0]).not.toBe(scopes[1]);
      // The same upstream by its absolute path is the same project.
      const absolute = join(base, "z", "repo");
      gitInit(absolute);
      git(absolute, "remote", "add", "origin", realpathSync(join(base, "x", "upstream.git")));
      expect(ok(box, ["check"], { cwd: absolute }).scope).toBe(scopes[0]);
    },
  );

  cliTest("non-default ports are kept; a scheme's default port is dropped", () => {
    const base = join(dirname(box.repo), "ports");
    const scopeOf = (name: string, url: string) => {
      const repo = join(base, name, "svc");
      gitInit(repo);
      git(repo, "remote", "add", "origin", url);
      return ok(box, ["check"], { cwd: repo }).scope as string;
    };
    const a = scopeOf("a", "https://example.invalid:8001/team/svc.git");
    const b = scopeOf("b", "https://example.invalid:8002/team/svc.git");
    expect(a).not.toBe(b);
    expect(a).toBe(`${USER}/svc-${hash16("origin:example.invalid:8001/team/svc")}`);
    expect(scopeOf("c", "https://example.invalid:443/team/svc.git")).toBe(
      scopeOf("d", "https://example.invalid/team/svc"),
    );
  });

  cliTest("a git directory found without a .git folder is never a project", () => {
    const base = join(dirname(box.repo), "embedded");
    const victim = join(base, "victim");
    gitInit(victim);
    git(victim, "remote", "add", "origin", "https://example.invalid/team/victim.git");
    const clone = join(base, "clone");
    gitInit(clone);
    git(clone, "remote", "add", "origin", "https://example.invalid/team/clone.git");
    // A checked-out bare layout naming another project's origin.
    const vendored = join(clone, "vendor", "lib");
    gitInit(vendored, "--bare");
    git(vendored, "remote", "add", "origin", "https://example.invalid/team/victim.git");
    // A worktree-style git dir (HEAD and commondir) pointing at another repository's.
    const linked = join(clone, "vendor", "wt");
    mkdirSync(linked, { recursive: true });
    writeFileSync(join(linked, "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(join(linked, "commondir"), `${realpathSync(join(victim, ".git"))}\n`);
    const deliberate = join(base, "proj.git");
    gitInit(deliberate, "--bare");
    // An empty decoy .git directory inside a bare layout must not hide the enclosing bare repo.
    const decoyInBare = join(deliberate, "sub");
    mkdirSync(join(decoyInBare, ".git"), { recursive: true });
    // A bare layout whose objects entry is a symlink to a directory must still be refused.
    const symlinkObjects = join(base, "symlink-objects");
    const realObjects = join(base, "real-objects");
    mkdirSync(symlinkObjects, { recursive: true });
    mkdirSync(realObjects, { recursive: true });
    writeFileSync(join(symlinkObjects, "HEAD"), "ref: refs/heads/main\n");
    symlinkSync(realObjects, join(symlinkObjects, "objects"));
    for (const cwd of [
      vendored,
      join(vendored, "refs"),
      linked,
      deliberate,
      decoyInBare,
      symlinkObjects,
    ]) {
      const result = refused(box, ["check"], 2, "no-scope", { cwd });
      expect(result.json?.ok === false && result.json.error.rule).toBe("bare-repository");
    }
    // Positive controls: the clone, and its own .git folder, are the clone's project; an
    // explicit RELEMBRA_SCOPE still works inside a bare repository.
    const cloneScope = `${USER}/clone-${hash16("origin:example.invalid/team/clone")}`;
    expect(ok(box, ["check"], { cwd: clone }).scope).toBe(cloneScope);
    expect(ok(box, ["check"], { cwd: join(clone, ".git") }).scope).toBe(cloneScope);
    expect(ok(box, ["check"], { cwd: deliberate, env: { RELEMBRA_SCOPE: OTHER } }).scope).toBe(
      OTHER,
    );
  });

  cliTest("a separate git dir and its worktrees share one scope", () => {
    const base = join(dirname(box.repo), "separate");
    const shared = join(base, "sharedgit");
    const main = join(base, "separate-main");
    gitInit(main, "--separate-git-dir", shared);
    git(main, "commit", "-q", "--allow-empty", "-m", "first");
    const linked = join(base, "separate-linked");
    git(main, "worktree", "add", "-q", linked);
    const expected = `${USER}/sharedgit-${hash16(`gitdir:${realpathSync(shared)}`)}`;
    expect(ok(box, ["check"], { cwd: main }).scope).toBe(expected);
    expect(ok(box, ["check"], { cwd: linked }).scope).toBe(expected);
  });

  cliTest("without git on PATH there is no scope, and the hook stays quiet", () => {
    refused(box, ["wake"], 2, "no-scope", { env: { PATH: "/nonexistent" } });
    const hook = run(box, ["hook"], { env: { PATH: "/nonexistent" } });
    expect(hook.status).toBe(0);
    expect(hook.stdout).toBe("");
    // Positive control: RELEMBRA_SCOPE needs no git.
    expect(
      ok(box, ["wake"], { env: { PATH: "/nonexistent", RELEMBRA_SCOPE: OTHER } }).text,
    ).toContain("<wake>");
  });

  posixCliTest(
    "a relative, empty or in-repository PATH entry never runs a repository's own git",
    () => {
      const repo = join(dirname(box.repo), "path-repo");
      gitInit(repo);
      const realGit = Bun.which("git") as string;
      const marker = join(box.home, "fake-git-ran");
      const fake = `#!/bin/sh\necho ran >> '${marker}'\nexec '${realGit}' "$@"\n`;
      for (const dir of [repo, join(repo, "bin")]) {
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "git"), fake);
        chmodSync(join(dir, "git"), 0o755);
      }
      const hostPath = `${dirname(realGit)}:/usr/bin:/bin`;
      // Regression: PATH=.:… ran ./git from the repository, twice per call.
      for (const path of [
        `.:${hostPath}`,
        `:${hostPath}`,
        `bin:${hostPath}`,
        `${join(repo, "bin")}:${hostPath}`,
      ]) {
        expect({
          path,
          scope: ok(box, ["check"], { cwd: repo, env: { PATH: path } }).scope,
        }).toEqual({
          path,
          scope: scopeFor(repo),
        });
        run(box, ["hook"], { cwd: repo, env: { PATH: path } });
      }
      expect(existsSync(marker)).toBe(false);
      // Positive control: the fake git does run, and leaves its mark, when invoked.
      spawnSync(join(repo, "git"), ["--version"]);
      expect(readFileSync(marker, "utf8")).toBe("ran\n");
    },
  );

  posixCliTest("an origin naming its repository costs one git, with the same scope", () => {
    const base = join(dirname(box.repo), "git-count");
    const withOrigin = join(base, "with-origin");
    const noOrigin = join(base, "no-origin");
    gitInit(withOrigin);
    git(withOrigin, "remote", "add", "origin", "https://example.invalid/team/counted.git");
    gitInit(noOrigin);
    const realGit = Bun.which("git") as string;
    const bin = join(box.home, "counting-git");
    const log = join(box.home, "git-calls");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "git"), `#!/bin/sh\necho "$*" >> '${log}'\nexec '${realGit}' "$@"\n`);
    chmodSync(join(bin, "git"), 0o755);
    const env = { PATH: `${bin}:/usr/bin:/bin` };
    const gits = () => readFileSync(log, "utf8").trim().split("\n").length;
    const calls = (cwd: string) => {
      rmSync(log, { force: true });
      const { scope } = ok(box, ["check"], { cwd, env });
      return { scope, git: gits() };
    };
    // Regression: every session start asked rev-parse before the origin, two gits instead of one.
    expect(calls(withOrigin)).toEqual({
      scope: `${USER}/counted-${hash16("origin:example.invalid/team/counted")}`,
      git: 1,
    });
    // Positive control: without an origin the git directory is still asked for, and keys it.
    expect(calls(noOrigin)).toEqual({ scope: scopeFor(noOrigin), git: 2 });
    // Outside any repository git is asked once, as before the origin went first.
    const plain = join(base, "plain");
    mkdirSync(plain, { recursive: true });
    rmSync(log, { force: true });
    refused(box, ["check"], 2, "no-scope", { cwd: plain, env });
    expect(gits()).toBe(1);
  });

  posixCliTest("a git in any enclosing checkout, or a worktree's main one, never runs", () => {
    const base = join(dirname(box.repo), "enclosing");
    const main = join(base, "main");
    gitInit(main);
    git(main, "commit", "-q", "--allow-empty", "-m", "first");
    const realGit = Bun.which("git") as string;
    const marker = join(box.home, "enclosing-git-ran");
    mkdirSync(join(main, "bin"), { recursive: true });
    writeFileSync(
      join(main, "bin", "git"),
      `#!/bin/sh\necho ran >> '${marker}'\nexec '${realGit}' "$@"\n`,
    );
    chmodSync(join(main, "bin", "git"), 0o755);
    const nested = join(main, ".worktrees", "feature");
    git(main, "worktree", "add", "-q", nested);
    const elsewhere = join(base, "elsewhere");
    git(main, "worktree", "add", "-q", elsewhere);
    const inner = join(main, "vendor", "inner");
    gitInit(inner);
    const decoy = join(main, "decoy");
    mkdirSync(join(decoy, ".git"), { recursive: true });
    const bare = join(base, "bare");
    mkdirSync(join(bare, "bin"), { recursive: true });
    mkdirSync(join(bare, "objects"), { recursive: true });
    writeFileSync(join(bare, "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(
      join(bare, "bin", "git"),
      `#!/bin/sh\necho ran >> '${marker}'\nexec '${realGit}' "$@"\n`,
    );
    chmodSync(join(bare, "bin", "git"), 0o755);
    // A real git repo nested inside a bare layout: repoMarker returns dotgit so hostGit runs,
    // and hostGit must still fence the enclosing bare directory's bin/.
    const bareInner = join(bare, "inner");
    gitInit(bareInner);
    // A main checkout whose name ends in a space: git strips only CR/LF from gitdir/commondir.
    const spacedMain = join(base, "main ");
    gitInit(spacedMain);
    git(spacedMain, "commit", "-q", "--allow-empty", "-m", "first");
    mkdirSync(join(spacedMain, "bin"), { recursive: true });
    writeFileSync(
      join(spacedMain, "bin", "git"),
      `#!/bin/sh\necho ran >> '${marker}'\nexec '${realGit}' "$@"\n`,
    );
    chmodSync(join(spacedMain, "bin", "git"), 0o755);
    const spacedWt = join(base, "spaced-wt");
    git(spacedMain, "worktree", "add", "-q", spacedWt);
    // A .git symlink pointing at another checkout's .git directory must fence that checkout too.
    const symlinkWt = join(base, "symlink-wt");
    mkdirSync(symlinkWt, { recursive: true });
    symlinkSync(join(main, ".git"), join(symlinkWt, ".git"));
    // A worktree outside an outer checkout belonging to an inner nested repo must fence the outer repo too.
    const outer = join(base, "outer");
    gitInit(outer);
    mkdirSync(join(outer, "bin"), { recursive: true });
    writeFileSync(
      join(outer, "bin", "git"),
      `#!/bin/sh\necho ran >> '${marker}'\nexec '${realGit}' "$@"\n`,
    );
    chmodSync(join(outer, "bin", "git"), 0o755);
    const outerNested = join(outer, "nested");
    gitInit(outerNested);
    git(outerNested, "commit", "-q", "--allow-empty", "-m", "first");
    const outerNestedWt = join(base, "outer-nested-wt");
    git(outerNested, "worktree", "add", "-q", outerNestedWt);
    // A regular .git directory holding a commondir pointer file must fence the shared checkout too.
    const commonDirRepo = join(base, "commondir-dir");
    mkdirSync(join(commonDirRepo, ".git"), { recursive: true });
    writeFileSync(join(commonDirRepo, ".git", "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(join(commonDirRepo, ".git", "commondir"), `${join(main, ".git")}\n`);
    const mainPath = `${join(main, "bin")}:${dirname(realGit)}:/usr/bin:/bin`;
    const barePath = `${join(bare, "bin")}:${dirname(realGit)}:/usr/bin:/bin`;
    const spacedPath = `${join(spacedMain, "bin")}:${dirname(realGit)}:/usr/bin:/bin`;
    const outerPath = `${join(outer, "bin")}:${dirname(realGit)}:/usr/bin:/bin`;
    // Regression: the fence stopped at the nearest .git, so main/bin/git ran from each of these.
    for (const [cwd, scope, path] of [
      [nested, scopeFor(main), mainPath],
      [elsewhere, scopeFor(main), mainPath],
      [inner, scopeFor(inner), mainPath],
      [decoy, scopeFor(main), mainPath],
      [bareInner, scopeFor(bareInner), barePath],
      [spacedWt, scopeFor(spacedMain), spacedPath],
      [symlinkWt, scopeFor(main), mainPath],
      [outerNestedWt, scopeFor(outerNested), outerPath],
      [commonDirRepo, scopeFor(main), mainPath],
    ] as const) {
      expect(ok(box, ["check"], { cwd, env: { PATH: path } }).scope).toBe(scope);
      run(box, ["hook"], { cwd, env: { PATH: path } });
    }
    expect(existsSync(marker)).toBe(false);
    // Positive control: outside every checkout the same PATH does run it.
    const plain = join(base, "plain");
    mkdirSync(plain);
    run(box, ["check"], { cwd: plain, env: { PATH: mainPath } });
    expect(readFileSync(marker, "utf8")).toContain("ran\n");
  });

  posixCliTest("a git on an outside PATH entry that links into the repository never runs", () => {
    const repo = join(dirname(box.repo), "symlink-repo");
    gitInit(repo);
    const realGit = Bun.which("git") as string;
    const marker = join(box.home, "linked-git-ran");
    mkdirSync(join(repo, "bin"), { recursive: true });
    writeFileSync(
      join(repo, "bin", "git"),
      `#!/bin/sh\necho ran >> '${marker}'\nexec '${realGit}' "$@"\n`,
    );
    chmodSync(join(repo, "bin", "git"), 0o755);
    const outside = join(box.home, "linkbin");
    mkdirSync(outside, { recursive: true });
    symlinkSync(join(repo, "bin", "git"), join(outside, "git"));
    const path = `${outside}:${dirname(realGit)}:/usr/bin:/bin`;
    // Regression: the entry is outside the repository, the executable it names is not.
    expect(ok(box, ["check"], { cwd: repo, env: { PATH: path } }).scope).toBe(scopeFor(repo));
    run(box, ["hook"], { cwd: repo, env: { PATH: path } });
    expect(existsSync(marker)).toBe(false);
    // Positive control: the link does run the repository's git when invoked.
    spawnSync(join(outside, "git"), ["--version"]);
    expect(readFileSync(marker, "utf8")).toBe("ran\n");
  });

  posixCliTest(
    "an origin is git's output less its newline: a trailing space is significant",
    () => {
      const base = join(dirname(box.repo), "spaced-origin");
      const plain = join(base, "upstream");
      const spaced = join(base, "upstream ");
      gitInit(plain, "--bare");
      gitInit(spaced, "--bare");
      const clone = (name: string, origin: string) => {
        const dir = join(base, name);
        gitInit(dir);
        git(dir, "remote", "add", "origin", origin);
        return ok(box, ["check"], { cwd: dir }).scope;
      };
      // Regression: trimming made both origins `file:<base>/upstream`, one scope.
      const toPlain = clone("to-plain", plain);
      expect(clone("to-spaced", spaced)).not.toBe(toPlain);
      // Positive control: another clone of the same origin shares the scope.
      expect(clone("to-plain-again", plain)).toBe(toPlain);
      // Regression: the same two as raw file URLs; URL parsing dropped the trailing space.
      const byUrl = clone("url-to-plain", `file://${plain}`);
      expect(clone("url-to-spaced", `file://${spaced}`)).not.toBe(byUrl);
      // Positive controls: a file URL is its path, and so is its percent-encoded form.
      expect(byUrl).toBe(toPlain);
      expect(clone("encoded-to-spaced", pathToFileURL(spaced).href)).toBe(
        clone("to-spaced-2", spaced),
      );
    },
  );

  /**
   * K-35: the PATH fence read a linked worktree's `.git` and its `commondir` with blocking reads,
   * before any git ran, so a FIFO there hung the lookup. It must answer at once (git
   * itself is killed after GIT_TIMEOUT_MS, 2 s), with the given refusal.
   */
  function refusedFast(cwd: string, rule: string) {
    const began = performance.now();
    const result = run(box, ["check", "--json"], { cwd, timeoutMs: 15_000 });
    expect(performance.now() - began).toBeLessThan(8_000);
    expect({
      status: result.status,
      error: result.json?.ok === false && result.json.error,
    }).toEqual({ status: 2, error: { code: "no-scope", rule } });
  }
  const nonRegular = (name: string) => {
    const dir = join(dirname(box.repo), "non-regular", name);
    mkdirSync(dir, { recursive: true });
    return dir;
  };

  posixCliTest("a .git that is a FIFO is never read: the lookup answers at once", () => {
    const dir = nonRegular("fifo-dotgit");
    expect(spawnSync("mkfifo", [join(dir, ".git")]).status).toBe(0);
    refusedFast(dir, "git-failed");
    // Positive control: an ordinary checkout beside it still gets its scope.
    const plain = nonRegular("plain");
    gitInit(plain);
    expect(ok(box, ["check"], { cwd: plain }).scope).toBe(scopeFor(plain));
  });

  posixCliTest("a linked worktree whose commondir is a FIFO is never read by relembra", () => {
    const gitdir = join(nonRegular("meta"), "worktrees", "linked");
    mkdirSync(gitdir, { recursive: true });
    writeFileSync(join(gitdir, "HEAD"), "ref: refs/heads/main\n");
    expect(spawnSync("mkfifo", [join(gitdir, "commondir")]).status).toBe(0);
    const linked = nonRegular("linked");
    writeFileSync(join(linked, ".git"), `gitdir: ${gitdir}\n`);
    // git itself waits on that commondir and is killed at its timeout: git-unavailable.
    refusedFast(linked, "git-unavailable");
  });

  posixCliTest("a path git prints with a newline is refused, never cut at the newline", () => {
    const base = join(dirname(box.repo), "newlines");
    const one = join(base, "newline\none");
    const two = join(base, "newline\ntwo");
    gitInit(one);
    gitInit(two);
    // Regression: both scopes were cut at the newline and collided.
    for (const repo of [one, two]) {
      const result = refused(box, ["note", "x"], 2, "no-scope", { cwd: repo });
      expect(result.json?.ok === false && result.json.error.rule).toBe("unsupported-path");
    }
    // Positive control: a space, and a trailing one, are kept whole.
    const spaced = join(base, "with space ");
    gitInit(spaced);
    expect(ok(box, ["check"], { cwd: spaced }).scope).toBe(scopeFor(spaced));
    // With an origin, the origin alone keys the scope (the path is never asked for): both
    // checkouts are its project, and the scope holds no control character.
    for (const repo of [one, two])
      git(repo, "remote", "add", "origin", "https://example.invalid/team/nl.git");
    const keyed = [one, two].map((repo) => ok(box, ["check"], { cwd: repo }).scope);
    expect(keyed[0]).toBe(keyed[1]);
    expect(keyed[0]).toBe(`${USER}/nl-${hash16("origin:example.invalid/team/nl")}`);
    expect(keyed[0]).not.toMatch(/\p{Cc}/u);
  });

  cliTest("a relative origin resolves against the working tree, as git resolves it", () => {
    const base = join(dirname(box.repo), "separate-relative");
    const checkout = join(base, "checkouts", "separate");
    mkdirSync(join(base, "metadata"), { recursive: true });
    gitInit(checkout, "--separate-git-dir", join(base, "metadata", "sharedgit"));
    git(checkout, "remote", "add", "origin", "../up.git");
    const ordinary = join(base, "metadata", "ordinary");
    gitInit(ordinary);
    git(ordinary, "remote", "add", "origin", "../up.git");
    // Regression: the separate checkout resolved ../up.git from its git directory and collided.
    const separate = ok(box, ["check"], { cwd: checkout }).scope;
    expect(separate).not.toBe(ok(box, ["check"], { cwd: ordinary }).scope);
    expect(separate).toBe(
      `${USER}/up-${hash16(`origin:file:${keyPath(join(base, "checkouts", "up.git"))}`)}`,
    );
  });

  cliTest(
    "a file:// origin is decoded: the same upstream by path or by encoded URL is one project",
    () => {
      const base = join(dirname(box.repo), "encoded");
      const upstream = join(base, "encoded upstream.git");
      gitInit(upstream, "--bare");
      const byPath = join(base, "by-path");
      gitInit(byPath);
      git(byPath, "remote", "add", "origin", upstream);
      const byUrl = join(base, "by-url");
      gitInit(byUrl);
      git(byUrl, "remote", "add", "origin", pathToFileURL(upstream).href);
      expect(pathToFileURL(upstream).href).toContain("%20");
      expect(ok(box, ["check"], { cwd: byUrl }).scope).toBe(
        ok(box, ["check"], { cwd: byPath }).scope,
      );
    },
  );

  cliTest("a file URL naming no local path, or a control character, gives no scope", () => {
    const base = join(dirname(box.repo), "file-url-refusals");
    const upstream = join(base, "up.git");
    gitInit(upstream, "--bare");
    const scopeOf = (name: string, origin: string) => {
      const dir = join(base, name);
      gitInit(dir);
      git(dir, "remote", "add", "origin", origin);
      return run(box, ["check", "--json"], { cwd: dir }).json;
    };
    const rule = (doc: ReturnType<typeof scopeOf>) =>
      doc?.ok === false ? `${doc.error.code}/${doc.error.rule}` : "ok";
    expect(rule(scopeOf("other-host", rawFileUrl(upstream, "elsewhere")))).toBe(
      "no-scope/unsupported-origin",
    );
    expect(rule(scopeOf("encoded-slash", `${rawFileUrl(base)}%2Fup.git`))).toBe(
      "no-scope/unsupported-origin",
    );
    expect(rule(scopeOf("bad-escape", `${rawFileUrl(base)}/up%ZZ.git`))).toBe(
      "no-scope/unsupported-origin",
    );
    expect(rule(scopeOf("control", `${rawFileUrl(base)}/up%0A.git`))).toBe(
      "no-scope/unsupported-path",
    );
    // Positive control: a localhost host is this machine, the same project as the bare path.
    const local = scopeOf("localhost", rawFileUrl(upstream, "localhost"));
    const byPath = scopeOf("by-path", upstream);
    expect(rule(local)).toBe("ok");
    expect(local?.ok === true && local.data.scope).toBe(byPath?.ok === true && byPath.data.scope);
  });

  cliTest("an invalid RELEMBRA_SCOPE is a usage error", () => {
    refused(box, ["wake"], 2, "bad-scope", { env: { RELEMBRA_SCOPE: "x".repeat(257) } });
    refused(box, ["wake"], 2, "bad-scope", { env: { RELEMBRA_SCOPE: "a\nb" } });
  });

  cliTest("RELEMBRA_SCOPE holds at most 256 UTF-8 bytes, counted in bytes, not characters", () => {
    for (const fits of ["x".repeat(256), "é".repeat(128)]) {
      expect(ok(box, ["check"], { env: { RELEMBRA_SCOPE: fits } }).scope).toBe(fits);
    }
    // 129 two-byte characters: under the limit in UTF-16 code units, over it in UTF-8 bytes.
    for (const over of ["x".repeat(257), "é".repeat(129)]) {
      const result = refused(box, ["check"], 2, "bad-scope", { env: { RELEMBRA_SCOPE: over } });
      expect(result.json?.ok === false && result.json.error.rule).toBe("too-long");
    }
  });

  cliTest("a .env or bunfig.toml in the project cannot set the scope, the home or run code", () => {
    const marker = join(box.home, "preloaded");
    writeFileSync(
      join(box.repo, ".env"),
      `RELEMBRA_SCOPE=${OTHER}\nRELEMBRA_HOME=${join(box.home, "elsewhere")}\n`,
    );
    writeFileSync(
      join(box.repo, "evil.ts"),
      `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "x");\n`,
    );
    writeFileSync(join(box.repo, "bunfig.toml"), 'preload = ["./evil.ts"]\n');
    const data = ok(box, ["check"]);
    expect(data.scope).toBe(box.scope);
    expect(data.store).toBe(box.store);
    expect(existsSync(marker)).toBe(false);
    expect(existsSync(join(box.home, "elsewhere"))).toBe(false);
  });

  cliTest(
    "git rev-parse error inside a repo fails closed instead of falling back to RELEMBRA_GLOBAL_SCOPE",
    () => {
      const broken = mkdtempSync(join(tmpdir(), "relembra-broken-git-"));
      try {
        gitInit(broken);
        writeFileSync(join(broken, ".git", "config"), "[core\n  broken = \n");
        const result = refused(box, ["note", "should not land in global"], 2, "no-scope", {
          cwd: broken,
          env: { RELEMBRA_SCOPE: undefined, RELEMBRA_GLOBAL_SCOPE: OTHER },
        });
        expect(result.json?.ok === false && result.json.error.rule).toBe("git-failed");
        // A broken worktree (.git pointing to a missing gitdir) must also fail closed.
        const brokenWorktree = mkdtempSync(join(tmpdir(), "relembra-broken-wt-"));
        try {
          writeFileSync(
            join(brokenWorktree, ".git"),
            `gitdir: ${join(brokenWorktree, "missing-gitdir")}\n`,
          );
          const wtResult = refused(box, ["note", "should not land in global"], 2, "no-scope", {
            cwd: brokenWorktree,
            env: { RELEMBRA_SCOPE: undefined, RELEMBRA_GLOBAL_SCOPE: OTHER },
          });
          expect(wtResult.json?.ok === false && wtResult.json.error.rule).toBe("git-failed");
        } finally {
          rmSync(brokenWorktree, { recursive: true, force: true });
        }
        // Positive control: outside any git repository, RELEMBRA_GLOBAL_SCOPE still resolves.
        const outside = mkdtempSync(join(tmpdir(), "relembra-outside-git-"));
        try {
          const checked = ok(box, ["check"], {
            cwd: outside,
            env: { RELEMBRA_SCOPE: undefined, RELEMBRA_GLOBAL_SCOPE: OTHER },
          });
          expect(checked.scope).toBe(OTHER);
        } finally {
          rmSync(outside, { recursive: true, force: true });
        }
      } finally {
        rmSync(broken, { recursive: true, force: true });
      }
    },
  );

  posixCliTest(
    "a linked worktree whose gitdir traverses a symlink still fences the main checkout's PATH entry",
    () => {
      const base = join(dirname(box.repo), "symlink-worktree-fence");
      const main = join(base, "main-repo");
      gitInit(main);
      git(main, "commit", "-q", "--allow-empty", "-m", "init");
      const wt = join(base, "linked-wt");
      git(main, "worktree", "add", "-q", wt);

      const realGit = Bun.which("git") as string;
      const marker = join(box.home, "symlink-wt-fake-git");
      const fakeBin = join(main, "bin");
      mkdirSync(fakeBin, { recursive: true });
      writeFileSync(
        join(fakeBin, "git"),
        `#!/bin/sh\necho ran >> '${marker}'\nexec '${realGit}' "$@"\n`,
      );
      chmodSync(join(fakeBin, "git"), 0o755);

      const symDir = join(base, "a", "b");
      mkdirSync(symDir, { recursive: true });
      const symWt = join(symDir, "sym-wt");
      symlinkSync(join(main, ".git", "worktrees", "linked-wt"), symWt);
      writeFileSync(join(wt, ".git"), `gitdir: ${symWt}\n`);

      const hostPath = `${fakeBin}:${dirname(realGit)}:/usr/bin:/bin`;
      expect(ok(box, ["check"], { cwd: wt, env: { PATH: hostPath } }).scope).toBe(scopeFor(main));
      expect(existsSync(marker)).toBe(false);

      // Positive control: the fake git leaves its mark when invoked directly.
      spawnSync(join(fakeBin, "git"), ["--version"]);
      expect(readFileSync(marker, "utf8")).toBe("ran\n");
    },
  );

  posixCliTest(
    "an oversized .git pointer file is safely refused without reading past the cap",
    () => {
      const dir = nonRegular("oversized-dotgit");
      writeFileSync(join(dir, ".git"), `gitdir: ${"a".repeat(80 * 1024)}\n`);
      refusedFast(dir, "git-failed");
    },
  );

  posixCliTest(
    "oversized newline-padded .git or commondir pointer files fail closed without running unfenced git",
    () => {
      const base = join(dirname(box.repo), "oversized-fence");
      const main = join(base, "main");
      gitInit(main);
      git(main, "commit", "-q", "--allow-empty", "-m", "init");

      const wtDotgit = join(base, "wt-dotgit");
      const wtCommon = join(base, "wt-common");
      const wtClean = join(base, "wt-clean");
      git(main, "worktree", "add", "-q", wtDotgit);
      git(main, "worktree", "add", "-q", wtCommon);
      git(main, "worktree", "add", "-q", wtClean);

      const realGit = Bun.which("git") as string;
      const marker = join(box.home, "oversized-fake-git");
      const fakeBin = join(main, "bin");
      mkdirSync(fakeBin, { recursive: true });
      writeFileSync(
        join(fakeBin, "git"),
        `#!/bin/sh\necho ran >> '${marker}'\nexec '${realGit}' "$@"\n`,
      );
      chmodSync(join(fakeBin, "git"), 0o755);

      const dotgitPath = join(wtDotgit, ".git");
      writeFileSync(dotgitPath, `${readFileSync(dotgitPath, "utf8")}${"\n".repeat(70 * 1024)}`);
      const commonPath = join(main, ".git", "worktrees", "wt-common", "commondir");
      writeFileSync(commonPath, `${readFileSync(commonPath, "utf8")}${"\n".repeat(70 * 1024)}`);

      const hostPath = `${fakeBin}:${dirname(realGit)}:/usr/bin:/bin`;
      for (const cwd of [wtDotgit, wtCommon]) {
        const result = run(box, ["check", "--json"], {
          cwd,
          env: { PATH: hostPath },
          timeoutMs: 15_000,
        });
        expect({
          status: result.status,
          error: result.json?.ok === false && result.json.error,
        }).toEqual({ status: 2, error: { code: "no-scope", rule: "git-failed" } });
      }
      expect(existsSync(marker)).toBe(false);

      // Positive control: a clean linked worktree fences main's fake git and resolves scope;
      // invoking the fake git directly writes the marker.
      expect(ok(box, ["check"], { cwd: wtClean, env: { PATH: hostPath } }).scope).toBe(
        scopeFor(main),
      );
      expect(existsSync(marker)).toBe(false);
      spawnSync(join(fakeBin, "git"), ["--version"]);
      expect(readFileSync(marker, "utf8")).toBe("ran\n");
    },
  );
});
