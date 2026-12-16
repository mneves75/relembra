import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  accessSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { findGuardViolation } from "../guard.js";
import { MAX_SCOPE_BYTES } from "../render.js";
import { windowsUserSid } from "../sqlite/database.js";
import { CliError } from "./errors.js";
/** The scopes a session reads: its own, and the global scope when that is another one. */
export interface SessionScopes {
  /** Where every write, pin and maintenance command goes; the principal owns it. */
  readonly session: string;
  /** Read beside the session's scope; never the session's scope itself. */
  readonly global?: string;
}

/** The environment the CLI reads (docs/CLI.md, Environment). Nothing here comes from arguments. */
export interface CliEnv {
  readonly RELEMBRA_HOME?: string | undefined;
  readonly RELEMBRA_SCOPE?: string | undefined;
  readonly RELEMBRA_GLOBAL_SCOPE?: string | undefined;
  readonly RELEMBRA_AGENT?: string | undefined;
  readonly RELEMBRA_HARNESS?: string | undefined;
  readonly RELEMBRA_MODEL?: string | undefined;
  readonly RELEMBRA_WAKE_BUDGET?: string | undefined;
  /** Bun startup options: refused when set (main.ts), since they could move the cwd. */
  readonly BUN_OPTIONS?: string | undefined;
  readonly BUN_BYTECODE_ORDER_OUT?: string | undefined;
  /** Passed to git, and only these: where to find it and the user's own git configuration. */
  readonly PATH?: string | undefined;
  readonly HOME?: string | undefined;
  readonly XDG_CONFIG_HOME?: string | undefined;
  /** Windows only: the Windows folder, whose System32 holds whoami.exe; default `C:\Windows`. */
  readonly SystemRoot?: string | undefined;
}

/**
 * The OS user, as `uid-<uid>`. Not the user name: Bun's os.userInfo().username reads $USER and
 * answers "unknown" when it is unset (measured on Bun 1.4.4; Node asks getpwuid), so a hook run
 * without USER would land in a second scope. The uid is the same in every environment.
 */
export function osUser(env: CliEnv): string {
  if (process.platform === "win32") return windowsUser(env.SystemRoot);
  const uid = process.getuid?.();
  if (uid === undefined) throw new CliError("no-scope", "this platform has no OS user id");
  return `uid-${uid}`;
}

/**
 * Windows has no uid: the user is `sid-<SID>`, the logon account's security identifier, which,
 * like a uid, is one per account (`PC\alex` and `CORP\alex` differ) and survives a rename. It
 * comes from the process token through whoami, never from os.userInfo(): Bun reads that from
 * %USERNAME% on Windows (seen on the hosted runners), which the hook's `env -i` clears and any
 * caller can set. An account whoami cannot name is refused, never mapped to a shared scope.
 * windowsUserSid runs whoami once per process, though the policy builds a principal for every
 * operation.
 */
function windowsUser(systemRoot: string | undefined): string {
  try {
    return `sid-${windowsUserSid(systemRoot)}`;
  } catch {
    throw new CliError("no-scope", "no scope: the OS did not name the user; set RELEMBRA_SCOPE");
  }
}

/** The store file: RELEMBRA_HOME/relembra.db, RELEMBRA_HOME defaulting to ~/.relembra. */
export function storePath(env: CliEnv, cwd: string): string {
  const home = env.RELEMBRA_HOME;
  const dir = home === undefined || home === "" ? join(homedir(), ".relembra") : home;
  return join(isAbsolute(dir) ? dir : resolve(cwd, dir), "relembra.db");
}

/** The global scope RELEMBRA_GLOBAL_SCOPE names, checked like RELEMBRA_SCOPE; undefined unset. */
function resolveGlobalScope(env: CliEnv): string | undefined {
  const given = env.RELEMBRA_GLOBAL_SCOPE;
  return given === undefined || given === "" ? undefined : checkScope(given);
}

/**
 * The session's scope: RELEMBRA_SCOPE when the host sets it, otherwise
 * `<OS user>/<name>-<first 16 hex of sha256(project key)>`, the project being the git repository
 * containing `cwd`, as git itself sees it (docs/CLI.md, Scope). The name is for people reading
 * the scope; the hash keeps two projects with the same name apart. Outside a repository it is the
 * global scope (RELEMBRA_GLOBAL_SCOPE), undefined when that is unset too; a no-scope error when
 * git cannot answer, never the global scope, since the working directory may be in a project.
 * Never derived from arguments. A bad RELEMBRA_GLOBAL_SCOPE is refused even when unused.
 */
export function resolveScope(env: CliEnv, cwd: string): string | undefined {
  const global = resolveGlobalScope(env);
  const given = env.RELEMBRA_SCOPE;
  if (given !== undefined && given !== "") return checkScope(given);
  return resolveGitScope(env, cwd) ?? global;
}

/** Always derive the project from Git. Never fall back to a global or configured scope. */
export function resolveGitScope(env: CliEnv, cwd: string): string | undefined {
  const found = gitProject(env, cwd);
  if (found === undefined) return undefined;
  const hash = createHash("sha256").update(found.key).digest("hex").slice(0, 16);
  return checkScope(`${osUser(env)}/${found.name}-${hash}`);
}

/**
 * The scopes the session reads (src/cli/wake.ts): its own (resolveScope) and the global scope
 * when that is another one; the same scope named twice is one. Undefined with no session scope.
 */
export function resolveScopes(env: CliEnv, cwd: string): SessionScopes | undefined {
  const session = resolveScope(env, cwd);
  if (session === undefined) return undefined;
  const global = resolveGlobalScope(env);
  return global === undefined || global === session ? { session } : { session, global };
}

/** Checks whether an outside, fenced `git` executable on PATH responds to `--version`. */
export function probeGit(
  env: CliEnv,
  cwd: string,
): { readonly available: boolean; readonly version?: string } {
  try {
    const found = hostGit(env, cwd);
    const out = runGit(found, env, ["--version"]);
    return out.status === 0
      ? { available: true, ...(out.stdout === "" ? {} : { version: out.stdout.trim() }) }
      : { available: false };
  } catch {
    return { available: false };
  }
}

const WINDOWS = process.platform === "win32";

/** Git's file name: Windows runs only files named .exe. */
const GIT = WINDOWS ? "git.exe" : "git";

/** Git gets this long to answer each question before the scope is refused. */
const GIT_TIMEOUT_MS = 2_000;

/** Characters a path or URL from git may not hold: control characters, a newline among them. */
const UNSUPPORTED = /\p{Cc}/u;

const noGit = () =>
  new CliError(
    "no-scope",
    "no scope: git did not answer (is it installed on an absolute PATH entry?); or set RELEMBRA_SCOPE",
    "git-unavailable",
  );

/**
 * The git to run: the first executable `git` on PATH, taking only absolute entries outside the
 * working directory and every enclosing repository (including a linked worktree's or submodule's
 * main checkout). An empty or relative entry (`.`, `bin`) names a folder the current directory
 * chooses, and an entry inside any enclosing repository holds whatever is checked out there:
 * either would let a checked-out `git` run on every session start. The executable is judged, and
 * run, by its real path, so a `git` link on an outside entry that points into a fenced checkout is
 * passed over too. The same filtered list is git's own PATH.
 */
function hostGit(env: CliEnv, cwd: string): { git: string; path: string } {
  // Every enclosing repository, not only the nearest: a linked worktree or a nested repository
  // may sit inside another checkout, or belong to a main checkout elsewhere, whose files a PATH
  // entry can name. Walking ancestors of each discovered main checkout closes enclosing repos
  // above nested checkouts and symlinked .git directories.
  const fenceSet = new Set<string>([safeRealpath(cwd)]);
  const queue = [safeRealpath(cwd)];
  const walked = new Set<string>();
  while (queue.length > 0) {
    for (let dir = queue.pop() as string; !walked.has(dir); dir = dirname(dir)) {
      walked.add(dir);
      const hasDotGit = lstatSync(join(dir, ".git"), { throwIfNoEntry: false }) !== undefined;
      if (hasDotGit || markerAt(dir) !== undefined) {
        fenceSet.add(dir);
        const main = mainCheckout(dir);
        if (main !== undefined && !fenceSet.has(main)) {
          fenceSet.add(main);
          queue.push(main);
        }
      }
      if (dirname(dir) === dir) break;
    }
  }
  const fences = [...fenceSet];
  // Windows paths ignore case, so a fence compared by bytes would let C:\REPO\bin past C:\repo.
  const fold = (path: string) => (WINDOWS ? path.toLowerCase() : path);
  const inside = (dir: string) => {
    const folded = fold(dir);
    return fences.some((f) => {
      const target = fold(f);
      const prefix = target.endsWith(sep) ? target : `${target}${sep}`;
      return folded === target || folded.startsWith(prefix);
    });
  };
  const entries = (env.PATH ?? "")
    .split(delimiter)
    .filter((entry) => isAbsolute(entry) && !inside(safeRealpath(entry)));
  for (const entry of entries) {
    try {
      const candidate = realpath(join(entry, GIT));
      if (inside(candidate)) continue;
      if (statSync(candidate).isFile()) {
        accessSync(candidate, constants.X_OK);
        return { git: candidate, path: entries.join(delimiter) };
      }
    } catch {
      // Not there, or not executable: keep looking.
    }
  }
  throw noGit();
}

/**
 * Runs git with no shell, a timeout and an environment built from scratch: the filtered PATH,
 * HOME and XDG_CONFIG_HOME only, so GIT_DIR, GIT_WORK_TREE, GIT_CONFIG_* and the rest cannot
 * point it at another repository or inject configuration. The system configuration still applies
 * (no GIT_CONFIG_NOSYSTEM): only an administrator can write it, and the scope must follow the same
 * configuration (an insteadOf rewrite, say) as the user's own git commands. The answer is git's
 * whole output less its final newline; one holding another newline or a control character is
 * refused, never cut, since a cut path could name another repository.
 */
function runGit(
  git: { git: string; path: string },
  env: CliEnv,
  args: readonly string[],
  format: "line" | "records" = "line",
): { status: number; stdout: string; stderr: string } {
  const gitEnv: Record<string, string> = { PATH: git.path, LC_ALL: "C", LANGUAGE: "C" };
  for (const name of ["HOME", "XDG_CONFIG_HOME"] as const) {
    const value = env[name];
    if (value !== undefined && value !== "") gitEnv[name] = value;
  }
  // Git 2.38 and later then refuse a bare repository found by walking up, as repoMarker does.
  const result = spawnSync(git.git, ["-c", "safe.bareRepository=explicit", ...args], {
    env: gitEnv,
    timeout: GIT_TIMEOUT_MS,
    killSignal: "SIGKILL",
    stdio: ["ignore", "pipe", "pipe"],
    shell: false,
    maxBuffer: format === "records" ? 1024 * 1024 : 64 * 1024,
  });
  if (result.error !== undefined || result.status === null) throw noGit();
  // Replacement decoding could collapse distinct Git names into the same checkout key.
  let raw: string;
  try {
    raw = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(result.stdout);
  } catch {
    throw new CliError("no-scope", "git returned a name outside UTF-8", "unsupported-path");
  }
  const stderr = result.stderr?.toString("utf8") ?? "";
  if (format === "records") return { status: result.status, stdout: raw, stderr };
  const stdout = raw.endsWith("\n") ? raw.slice(0, -1) : raw;
  if (result.status === 0 && UNSUPPORTED.test(stdout)) {
    throw new CliError(
      "no-scope",
      "no scope: git named a path or URL with a line break or control character; set RELEMBRA_SCOPE",
      "unsupported-path",
    );
  }
  return { status: result.status, stdout, stderr };
}

/**
 * What git would find walking up from `startDir`: a folder holding `.git` (`"dotgit"`), or first a
 * folder laid out as a git directory itself (`"bare"`). A git directory inside a `.git` folder
 * (the folder itself, its worktrees and modules) counts as `"dotgit"`. A bare layout is anything
 * a checkout can carry, so the CLI never takes a project from one, on every git version; git 2.38
 * and later refuse it too (`safe.bareRepository=explicit`, see runGit).
 */
function repoMarker(startDir: string): "dotgit" | "bare" | undefined {
  for (let dir = resolve(startDir); ; dir = dirname(dir)) {
    const marker = markerAt(dir);
    if (marker !== undefined || dirname(dir) === dir) return marker;
  }
}

/**
 * Whether `dir` has a git directory layout: `HEAD` beside an `objects` directory (following
 * symlinks) or `commondir`; when `allowConfigOnly` is true (bare preflight), `config` also counts
 * so partial bare layouts still fail closed.
 */
function isGitDir(dir: string, allowConfigOnly: boolean): boolean {
  const at = (name: string) => lstatSync(join(dir, name), { throwIfNoEntry: false });
  if (at("HEAD") === undefined) return false;
  if (at("commondir") !== undefined) return true;
  if (allowConfigOnly && at("config") !== undefined) return true;
  try {
    return statSync(join(dir, "objects")).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Whether `dir/.git` is an entry git stops at: a directory with `HEAD` plus `objects` or
 * `commondir`, or a regular file carrying a `gitdir:` line. Invalid decoys (such as an empty `.git`
 * or `HEAD`+`config` alone) are ignored so `repoMarker` walks past them just as git does.
 */
function isValidDotGit(dir: string): boolean {
  const dotgit = join(dir, ".git");
  let stats: ReturnType<typeof statSync>;
  try {
    stats = statSync(dotgit);
  } catch {
    return false;
  }
  if (stats.isDirectory()) return isGitDir(dotgit, false);
  const text = readRegular(dotgit);
  if (text === undefined) return false;
  const line = stripCrlf(text);
  return line.startsWith("gitdir: ") && line.length > "gitdir: ".length;
}

/** Ceiling on `.git` and `commondir` pointer files read before invoking git (paths are far smaller). */
const MAX_GITFILE_BYTES = 64 * 1024;

const oversizedPointer = () =>
  new CliError(
    "no-scope",
    "no scope: git pointer file exceeds 64 KiB; set RELEMBRA_SCOPE",
    "git-failed",
  );

/**
 * The text of the regular file at `path` (a symlink to one is followed), or undefined for anything
 * else: missing, unreadable, a folder, a FIFO, a device. Regular pointer files larger than
 * `MAX_GITFILE_BYTES` fail closed with `CliError("no-scope", ..., "git-failed")` so an oversized
 * padded pointer cannot skip `mainCheckout` fencing. The open does not block and the type is checked
 * on the open descriptor, which is what is read, so a FIFO swapped in after any earlier check
 * cannot hang the lookup before git's timeout applies. Reads are capped at `MAX_GITFILE_BYTES`
 * bytes so a large regular `.git` file cannot exhaust memory. No error leaves it, the close's
 * included.
 */
function readRegular(path: string): string | undefined {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch {
    return undefined;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) return undefined;
    if (stat.size > MAX_GITFILE_BYTES) throw oversizedPointer();
    const buffer = Buffer.allocUnsafe(MAX_GITFILE_BYTES + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const read = readSync(fd, buffer, offset, buffer.length - offset, null);
      if (read === 0) break;
      offset += read;
    }
    if (offset > MAX_GITFILE_BYTES) throw oversizedPointer();
    return buffer.subarray(0, offset).toString("utf8");
  } catch (error) {
    if (error instanceof CliError) throw error;
    return undefined;
  } finally {
    try {
      closeSync(fd);
    } catch {
      // Nothing to answer for: the text, or undefined, is already decided.
    }
  }
}

/**
 * Resolves `target` relative to `base` without collapsing `..` lexically across symlinks, matching
 * how the OS and git resolve `gitdir:` and `commondir` pointers. Falls back to lexical resolution
 * when the target does not exist on disk.
 */
function followPath(base: string, target: string): string {
  if (target === "") return safeRealpath(base);
  const raw = isAbsolute(target)
    ? target
    : base.endsWith(sep)
      ? `${base}${target}`
      : `${base}${sep}${target}`;
  try {
    return realpathSync.native(raw);
  } catch {
    return safeRealpath(resolve(base, target));
  }
}

/** Strips only trailing CR and LF, matching git's gitfile and commondir parsers (keeping spaces). */
function stripCrlf(value: string): string {
  return value.replace(/[\r\n]+$/, "");
}

/** repoMarker's test for one folder. */
function markerAt(dir: string): "dotgit" | "bare" | undefined {
  if (isValidDotGit(dir)) return "dotgit";
  if (!isGitDir(dir, true)) return undefined;
  return dir.split(sep).includes(".git") ? "dotgit" : "bare";
}

function resolveCommonCheckout(gitdir: string): string | undefined {
  const commondirFile = join(gitdir, "commondir");
  const commondir = readRegular(commondirFile);
  // A commondir that is there but is no readable regular file: nothing further, as before.
  if (commondir === undefined && existsSync(commondirFile)) return undefined;
  const rawCommon = commondir === undefined ? undefined : stripCrlf(commondir);
  if (rawCommon?.includes("\0")) return undefined;
  const common = rawCommon === undefined ? gitdir : followPath(gitdir, rawCommon);
  const parts = safeRealpath(common).split(sep);
  const dotgit = parts.indexOf(".git");
  return dotgit < 0 ? parts.join(sep) : parts.slice(0, dotgit).join(sep) || sep;
}

/**
 * For a folder whose `.git` is a file (a linked worktree, a submodule), a regular `.git` directory,
 * a symlink to a `.git` directory, or a git directory itself, the checkout that owns its common
 * git directory: `gitdir:` / target then `commondir` followed as git follows them (resolving symlinks
 * before `..`), cut before the first `.git` component (the git directory itself when it has none).
 * Undefined otherwise.
 */
function mainCheckout(dir: string): string | undefined {
  const dotgitPath = join(dir, ".git");
  const gitfile = readRegular(dotgitPath);
  if (gitfile !== undefined) {
    const line = stripCrlf(gitfile);
    if (!line.startsWith("gitdir: ")) return undefined;
    const rawGitdir = line.slice("gitdir: ".length);
    if (rawGitdir.includes("\0")) return undefined;
    return resolveCommonCheckout(followPath(dir, rawGitdir));
  }
  const entry = lstatSync(dotgitPath, { throwIfNoEntry: false });
  if (entry === undefined) {
    return markerAt(dir) !== undefined ? resolveCommonCheckout(dir) : undefined;
  }
  if (!entry.isDirectory() && !entry.isSymbolicLink()) return undefined;
  try {
    if (!statSync(dotgitPath).isDirectory()) return undefined;
  } catch {
    return undefined;
  }
  return resolveCommonCheckout(safeRealpath(dotgitPath));
}

/**
 * The project key and the name shown beside its hash, from questions to git:
 * `remote get-url` for the effective origin URL and `rev-parse --git-common-dir` for the
 * repository (every worktree, and a bare repository, has one). With an origin the key is
 * `origin:` and the normalized URL, named by its last segment, so every clone shares a scope
 * however its folder is moved or renamed. Otherwise it is `gitdir:` and the real path of the
 * common git directory, named by that repository's folder. The origin is asked first: with one
 * that names its repository, the key needs nothing else, so a session start runs one git, not
 * two. Any other answer (no origin, a failure, not a repository) asks for the git directory,
 * which classifies it as before. With no `.git` found walking up, the git directory is asked
 * first: outside a repository that one answer is the whole lookup. A local origin costs another question, `rev-parse
 * --show-toplevel`, for the folder git resolves it against.
 *
 * `remote get-url` rather than `ls-remote --get-url`: both apply insteadOf, but with no origin
 * `ls-remote --get-url origin` prints "origin" and exits 0, which reads like a relative remote;
 * `remote get-url` exits 2 (git 2.30 and later).
 */
function gitProject(env: CliEnv, cwd: string): { key: string; name: string } | undefined {
  const marker = repoMarker(safeRealpath(cwd));
  if (marker === "bare") {
    throw new CliError(
      "no-scope",
      "no scope: a git directory without a .git folder (a bare repository) is not a project; set RELEMBRA_SCOPE",
      "bare-repository",
    );
  }
  const git = hostGit(env, cwd);
  // The real path of the common git directory, asked once and only when needed; undefined
  // outside a repository.
  let common: { dir: string } | undefined;
  const commonDir = (): string | undefined => {
    if (common !== undefined) return common.dir;
    const answer = runGit(git, env, [
      "-C",
      cwd,
      "rev-parse",
      "--path-format=absolute",
      "--git-common-dir",
    ]);
    if (answer.status !== 0) {
      if (/not a git repository \(or any /i.test(answer.stderr) && marker === undefined) {
        return undefined;
      }
      throw new CliError(
        "no-scope",
        "no scope: git failed to inspect the repository; set RELEMBRA_SCOPE",
        "git-failed",
      );
    }
    if (answer.stdout === "") {
      throw new CliError(
        "no-scope",
        "no scope: git returned an empty repository path; set RELEMBRA_SCOPE",
        "git-failed",
      );
    }
    common = { dir: safeRealpath(answer.stdout) };
    return common.dir;
  };
  // Git answered the origin, so this is a repository: a missing git directory is git failing.
  const knownDir = (): string => {
    const dir = commonDir();
    if (dir !== undefined) return dir;
    throw new CliError(
      "no-scope",
      "no scope: git failed to inspect the repository; set RELEMBRA_SCOPE",
      "git-failed",
    );
  };
  // The repository's folder, for its name: the one holding .git, or the git directory itself
  // (bare, or a separate git dir).
  const repoName = (dir: string) => {
    const repoDir = basename(dir) === ".git" ? dirname(dir) : dir;
    return basename(repoDir).replace(/\.git$/, "") || basename(repoDir);
  };
  // With no .git found walking up, the likeliest answer is no repository: one question settles it.
  if (marker === undefined && commonDir() === undefined) return undefined;
  const origin = runGit(git, env, ["-C", cwd, "remote", "get-url", "origin"]);
  if (origin.status !== 0 || origin.stdout === "") {
    const dir = commonDir();
    if (dir === undefined) return undefined;
    if (origin.status === 2) return { key: `gitdir:${dir}`, name: repoName(dir) };
    throw new CliError("no-scope", "no scope: git could not read the origin remote", "git-failed");
  }
  // Git resolves a relative remote from the working tree's top (the git directory when bare).
  const base = () => {
    const top = runGit(git, env, ["-C", cwd, "rev-parse", "--show-toplevel"]);
    return top.status === 0 && top.stdout !== "" ? safeRealpath(top.stdout) : knownDir();
  };
  const normalized = normalizeRemote(origin.stdout, base);
  const last = normalized.slice(normalized.lastIndexOf("/") + 1).replace(/\.git$/, "");
  return { key: `origin:${normalized}`, name: last || repoName(knownDir()) };
}

/** Ports git uses when a URL names none: a URL naming its scheme's default is the same URL. */
const DEFAULT_PORTS: Readonly<Record<string, string>> = {
  ssh: "22",
  "git+ssh": "22",
  "ssh+git": "22",
  https: "443",
  http: "80",
  git: "9418",
};

/**
 * A remote URL as `host[:port]/owner/repo`: the scheme, any `user@`, a default port, a trailing
 * `.git` and slashes removed and the host lowercased, so the ssh, scp-like and https forms of one
 * repository match; a non-default port is kept. The path keeps its case. A local path, or a
 * `file://` URL decoded to its path, becomes `file:` and its real path, a relative one resolved
 * against `base()` (asked only then). `url` is git's answer as runGit returns it; a space in it,
 * leading or trailing, is part of the URL and kept.
 */
function normalizeRemote(url: string, base: () => string): string {
  const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):\/\//.exec(url);
  let host: string;
  let port = "";
  let path: string;
  if (scheme !== null) {
    const name = (scheme[1] as string).toLowerCase();
    if (name === "file") return localKey(filePath(url.slice(scheme[0].length)), base);
    const after = url.slice(scheme[0].length);
    const slash = after.indexOf("/");
    const authority = slash < 0 ? after : after.slice(0, slash);
    path = slash < 0 ? "" : after.slice(slash + 1);
    const hostPort = authority.slice(authority.lastIndexOf("@") + 1);
    const split = /^(\[[^\]]*\]|[^:]*)(?::([0-9]*))?$/.exec(hostPort);
    host = split?.[1] ?? hostPort;
    port = split?.[2] ?? "";
    if (port === DEFAULT_PORTS[name]) port = "";
  } else if (WINDOWS && /^[A-Za-z]:[\\/]/.test(url)) {
    // A drive path, which git on Windows reads as local, never as an scp-like host "C".
    return localKey(url, base);
  } else {
    // scp-like `[user@]host:path`, as git reads it: a colon before any slash.
    const scp = /^(?:[^@/]+@)?(\[[^\]]*\]|[^/:]+):(.*)$/.exec(url);
    if (scp === null) return localKey(url, base);
    host = scp[1] as string;
    path = scp[2] as string;
  }
  path = path
    .replace(/\/+$/, "")
    .replace(/\.git$/, "")
    .replace(/^\/+/, "");
  return `${host.toLowerCase()}${port === "" ? "" : `:${port}`}/${path}`;
}

/**
 * The local path a `file://` URL names, from git's raw string, the scheme already cut: an empty or
 * `localhost` host, then the path percent-decoded byte for byte. Not fileURLToPath: URL parsing
 * trims spaces at the ends, so `file:///x/upstream ` would name `/x/upstream`, another repository.
 * Another host, an encoded `/` or a malformed escape names no local path; a decoded control
 * character is refused like one in git's output.
 */
function filePath(afterScheme: string): string {
  const slash = afterScheme.indexOf("/");
  const host = slash < 0 ? afterScheme : afterScheme.slice(0, slash);
  const encoded = slash < 0 ? "" : afterScheme.slice(slash);
  let path: string | undefined;
  if (encoded !== "" && (host === "" || host.toLowerCase() === "localhost")) {
    if (!/%2f/i.test(encoded)) {
      try {
        path = decodeURIComponent(encoded);
      } catch {
        // A malformed escape or bytes that are not UTF-8: no path.
      }
    }
  }
  if (path === undefined) {
    throw new CliError(
      "no-scope",
      "no scope: the origin is a file URL that names no local path; set RELEMBRA_SCOPE",
      "unsupported-origin",
    );
  }
  if (UNSUPPORTED.test(path)) {
    throw new CliError(
      "no-scope",
      "no scope: the origin's file URL decodes to a control character; set RELEMBRA_SCOPE",
      "unsupported-path",
    );
  }
  // On Windows a drive path is written /C:/x in the URL; the path is C:/x.
  return WINDOWS && /^\/[A-Za-z]:\//.test(path) ? path.slice(1) : path;
}

/**
 * The key of a local origin: `file:` and its real path, with forward slashes on Windows too, so
 * the project name beside the hash is the last folder, never the whole path.
 */
function localKey(path: string, base: () => string): string {
  const absolute = isAbsolute(path) ? path : resolve(base(), path);
  const real = safeRealpath(absolute);
  return `file:${(WINDOWS ? real.replaceAll("\\", "/") : real).replace(/(?<=.)\/+$/, "")}`;
}

/**
 * The real path. On Windows the native call, which also gives the canonical case and long names,
 * so one folder reached as C:\Repo and c:\repo is one project and one fence.
 */
function realpath(path: string): string {
  return WINDOWS ? realpathSync.native(path) : realpathSync(path);
}

function safeRealpath(path: string): string {
  try {
    return realpath(path);
  } catch {
    return resolve(path);
  }
}

function checkScope(scope: string): string {
  // The guard's character rules, so a scope renders as plainly as the text it holds.
  const rule = findGuardViolation(scope, MAX_SCOPE_BYTES);
  if (rule !== undefined) {
    throw new CliError(
      "bad-scope",
      `the scope must be 1 to ${MAX_SCOPE_BYTES} UTF-8 bytes on one line of visible characters`,
      rule,
    );
  }
  return scope;
}

/** The hook needs only the identity. Never walk dirty files on session start. */
export function checkout(env: CliEnv, cwd: string) {
  const git = hostGit(env, cwd);
  const top = runGit(git, env, ["-C", cwd, "rev-parse", "--show-toplevel"]);
  if (top.status !== 0 || !top.stdout)
    throw new CliError("no-scope", "handoff requires a Git worktree");
  const root = realpath(top.stdout);
  function readBranch() {
    const ref = runGit(git, env, ["-C", root, "symbolic-ref", "-q", "HEAD"]);
    if (ref.status !== 0 && ref.status !== 1) throw noGit();
    return ref.status === 1 ? null : ref.stdout;
  }
  const branch = readBranch();
  const switched = () => new CliError("op-conflict", "checkout changed during inspection; retry");
  function inspect() {
    // Status can invoke configured filters. Disable external clean/process filters
    // instead of running repository-defined programs from an agent's tool call.
    const filters = runGit(
      git,
      env,
      ["-C", root, "config", "--name-only", "--get-regexp", "^filter[.].*[.](clean|process)$"],
      "records",
    );
    if (filters.status !== 1 && filters.status !== 0) throw noGit();
    const overrides: string[] = [];
    for (const key of new Set(filters.stdout.split("\n").filter(Boolean))) {
      if (!/^filter[.][a-zA-Z0-9._-]+[.](clean|process)$/.test(key)) throw noGit();
      overrides.push("-c", `${key}=`, "-c", `${key.slice(0, key.lastIndexOf("."))}.required=false`);
    }
    const result = runGit(
      git,
      env,
      [
        "-C",
        root,
        "--no-optional-locks",
        "-c",
        "core.fsmonitor=false",
        ...overrides,
        "status",
        "--porcelain=v2",
        "--branch",
        "--no-ahead-behind",
        "--ignore-submodules=all",
        "--no-renames",
        "--untracked-files=all",
        "-z",
      ],
      "records",
    );
    // Git exits successfully even when it warns that it could not scan a directory.
    if (result.status !== 0 || result.stderr.trim() !== "") throw noGit();
    const rows = result.stdout.split("\0");
    const oid = rows[0]?.match(/^# branch\.oid ([0-9a-f]{40}|[0-9a-f]{64}|\(initial\))$/)?.[1];
    if (
      !oid ||
      rows[1] !==
        `# branch.head ${branch === null ? "(detached)" : branch.replace(/^refs\/heads\//, "")}`
    )
      throw switched();
    const hash = createHash("sha256");
    let files = 0;
    for (const row of rows) {
      if (!row || row.startsWith("# ")) continue;
      hash.update(row).update("\0");
      files++;
      // Porcelain alone cannot tell two edits to the same dirty file apart.
      const fields = row.startsWith("1 ") ? 8 : row.startsWith("u ") ? 10 : 1;
      const name = row.split(" ").slice(fields).join(" ");
      const info = lstatSync(join(root, name), { bigint: true, throwIfNoEntry: false });
      if (info) hash.update(`${info.size}:${info.mtimeNs}:${info.ctimeNs}\0`);
    }
    return { head: oid === "(initial)" ? null : oid, files, digest: hash.digest("hex") };
  }
  return {
    root,
    branch,
    snapshot() {
      let result: ReturnType<typeof inspect>;
      try {
        result = inspect();
      } catch (error) {
        if (error instanceof CliError && error.code === "op-conflict") throw error;
        // Even an unavailable snapshot must not let a handoff follow a branch switch.
        if (readBranch() !== branch) throw switched();
        throw error;
      }
      if (readBranch() !== branch) throw switched();
      return result;
    },
  };
}
