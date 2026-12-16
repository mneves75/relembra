import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IdentifierError, IllFormedStringError } from "../../src/index.js";
import { openPostgresStore, type SqlClient } from "../../src/postgres/index.js";
import { checkCarrier, checkFence } from "../../src/relembra.js";
import {
  type ChainFolder,
  chainRefusal,
  parseDacl,
  trustedAccounts,
} from "../../src/sqlite/windows-acl.js";
import { storeLockName } from "../../src/sqlite/windows-security.js";
import { CliError } from "../../src/workspace/errors.js";
import { checkout, resolveScope, resolveScopes, storePath } from "../../src/workspace/scope.js";
import { DIGITS, forAll, type Gen, LOWER, UPPER } from "./support.js";

// Bug class: scope/remote normalization, authority fence & carrier bounds, Windows SDDL ACL
// parsing/chain refusal, and Postgres schema validation boundaries
// (c3a7b8b, e0b50a3, bf090d9, 7c2b3a2, ab8f6b1). docs/specs/bug-properties.md.

const ALNUM = LOWER + UPPER + DIGITS;

function utf8Bytes(text: string): number {
  return new TextEncoder().encode(text).length;
}

class ReachedClientError extends Error {
  constructor() {
    super("reached client");
  }
}

const sentinelClient: SqlClient = {
  async query() {
    throw new ReachedClientError();
  },
  async transaction() {
    throw new ReachedClientError();
  },
};

const SCHEME_DEFAULT_PORT: Readonly<Record<string, string>> = {
  https: "443",
  http: "80",
  ssh: "22",
  "git+ssh": "22",
  "ssh+git": "22",
  git: "9418",
};

const POSIX = process.platform !== "win32";

function mixedCase(rng: Gen, text: string): string {
  return [...text].map((ch) => (rng.bool() ? ch.toUpperCase() : ch.toLowerCase())).join("");
}

describe("scope-and-boundaries: CLI scope and remote normalization", () => {
  const scratchRoot = POSIX
    ? realpathSync(mkdtempSync(join(tmpdir(), "relembra-prop-scope-")))
    : "";
  const fakeBin = POSIX ? join(scratchRoot, "bin") : "";
  const fakeRepo = POSIX ? join(scratchRoot, "work", "repo") : "";
  const remoteFile = POSIX ? join(fakeBin, "remote-url") : "";

  if (POSIX) {
    mkdirSync(fakeBin, { recursive: true });
    mkdirSync(join(fakeRepo, ".git", "objects"), { recursive: true });
    writeFileSync(join(fakeRepo, ".git", "HEAD"), "ref: refs/heads/main\n");
    const gitStub = join(fakeBin, "git");
    writeFileSync(
      gitStub,
      [
        "#!/bin/sh",
        'case "$*" in',
        `  *"--show-toplevel"*) printf '%s\\n' "${fakeRepo}" ;;`,
        `  *"symbolic-ref -q HEAD"*) /bin/cat "${fakeBin}/branch" ;;`,
        '  *"status --porcelain=v2"*)',
        `    /bin/cat "${fakeBin}/status"`,
        `    if [ -s "${fakeBin}/warning" ]; then echo warning >&2; fi`,
        `    if [ -s "${fakeBin}/switch" ]; then echo -next >> "${fakeBin}/branch"; fi ;;`,
        `  *"remote get-url origin"*) IFS= read -r line < "${remoteFile}" && printf '%s\\n' "$line" ;;`,
        `  *"--git-common-dir"*) printf '%s\\n' "${join(fakeRepo, ".git")}" ;;`,
        "  *) exit 1 ;;",
        "esac",
        "",
      ].join("\n"),
    );
    chmodSync(gitStub, 0o755);
  }

  afterAll(() => {
    if (scratchRoot !== "") rmSync(scratchRoot, { recursive: true, force: true });
  });

  const posixTest = POSIX ? test : test.skip;

  posixTest("Git checkout identity and dirty paths never substitute malformed UTF-8", async () => {
    const tree = () => checkout({ PATH: fakeBin }, fakeRepo);
    const branch = join(fakeBin, "branch");
    const status = join(fakeBin, "status");
    await forAll("git-checkout-encoding", 5, (rng) => {
      const name = `tâche-${rng.word()}-�`;
      const records = `# branch.oid (initial)\0# branch.head ${name}\0? ${name}`;
      const bad = Buffer.from([rng.between(0xf5, 0xff)]);
      writeFileSync(branch, `refs/heads/${name}\n`);
      writeFileSync(status, `${records}\0`);
      expect(tree().snapshot().files).toBe(1);
      writeFileSync(status, Buffer.concat([Buffer.from(records), bad, Buffer.from([0])]));
      expect(() => tree().snapshot()).toThrow(CliError);
      writeFileSync(branch, Buffer.concat([Buffer.from("refs/heads/test-"), bad]));
      expect(tree).toThrow(CliError);
    });
  });

  for (const warning of [false, true]) {
    posixTest(`Git branch switches after status conflict (warning=${warning})`, async () => {
      await forAll("git-checkout-switch", 3, (rng) => {
        const name = rng.word();
        const tree = () => checkout({ PATH: fakeBin }, fakeRepo);
        writeFileSync(join(fakeBin, "branch"), `refs/heads/${name}`);
        writeFileSync(
          join(fakeBin, "status"),
          `# branch.oid (initial)\0# branch.head ${name}\0? dirty\0`,
        );
        writeFileSync(join(fakeBin, "warning"), warning ? "yes" : "");
        try {
          if (!warning) expect(tree().snapshot().files).toBe(1);
          writeFileSync(join(fakeBin, "switch"), "yes");
          expect(() => tree().snapshot()).toThrow(expect.objectContaining({ code: "op-conflict" }));
        } finally {
          writeFileSync(join(fakeBin, "warning"), "");
          writeFileSync(join(fakeBin, "switch"), "");
        }
      });
    });
  }

  posixTest("Git object IDs have exactly 40 or 64 hex digits", async () => {
    writeFileSync(join(fakeBin, "branch"), "refs/heads/test\n");
    await forAll("git-checkout-oid", 3, (rng) => {
      const tree = checkout({ PATH: fakeBin }, fakeRepo);
      for (const length of [40, 64, rng.between(41, 63)]) {
        const oid = rng.chars("abcdef0123456789", length);
        writeFileSync(join(fakeBin, "status"), `# branch.oid ${oid}\0# branch.head test\0`);
        if (length === 40 || length === 64) expect(tree.snapshot().head).toBe(oid);
        else expect(() => tree.snapshot()).toThrow(CliError);
      }
    });
  });

  posixTest(
    "resolveScope normalizes equivalent SCP, HTTPS, and SSH origin URLs identically regardless of host case, user@, default port, or .git",
    async () => {
      await forAll("scope-remote-normalization", 10, (rng) => {
        const host = `${rng.word()}.${rng.pick(["example", "github", "gitlab"])}.invalid`;
        const owner = rng.word();
        const repo = `${rng.word()}-${rng.between(1, 99)}`;
        const user = rng.word();
        const slashes = "/".repeat(rng.between(1, 3));

        const urls = [
          `https://${mixedCase(rng, host)}/${owner}/${repo}`,
          `https://${user}@${mixedCase(rng, host)}:443/${owner}/${repo}.git${slashes}`,
          `ssh://git@${mixedCase(rng, host)}:22/${owner}/${repo}.git`,
          `git+ssh://${mixedCase(rng, host)}/${owner}/${repo}`,
          `ssh+git://git@${mixedCase(rng, host)}:22/${owner}/${repo}.git/`,
          `git@${mixedCase(rng, host)}:${owner}/${repo}.git`,
          `${mixedCase(rng, host)}:${owner}/${repo}`,
        ];

        const scopes = urls.map((url) => {
          writeFileSync(remoteFile, `${url}\n`);
          return resolveScope({ PATH: fakeBin }, fakeRepo);
        });
        expect(new Set(scopes).size).toBe(1);

        // Positive controls: different path case or non-default port changes the scope.
        const scheme = rng.pick(Object.keys(SCHEME_DEFAULT_PORT));
        const defaultPort = SCHEME_DEFAULT_PORT[scheme] ?? "443";
        const nonDefaultPort = String(Number(defaultPort) + rng.between(1, 100));
        writeFileSync(remoteFile, `${scheme}://${host}:${nonDefaultPort}/${owner}/${repo}.git\n`);
        expect(resolveScope({ PATH: fakeBin }, fakeRepo)).not.toBe(scopes[0]);

        writeFileSync(remoteFile, `https://${host}/${owner.toUpperCase()}/${repo}.git\n`);
        expect(resolveScope({ PATH: fakeBin }, fakeRepo)).not.toBe(scopes[0]);
      });
    },
  );

  test("resolveScope and resolveScopes validate RELEMBRA_SCOPE / RELEMBRA_GLOBAL_SCOPE and deduplicate equal scopes", async () => {
    await forAll("scope-env-validation", 200, (rng) => {
      const validScope = () => `${rng.word()}/${rng.word()}-${rng.between(1, 999)}`;
      const session = validScope();

      // Bad RELEMBRA_GLOBAL_SCOPE is refused even when RELEMBRA_SCOPE is valid.
      const badScope = rng.pick([
        () => `${rng.word()}\n${rng.word()}`,
        () => `${rng.word()}\u202e${rng.word()}`,
        () => `${rng.word()}\ud800`,
        () => "s".repeat(257 + rng.int(20)),
        () => "   ",
        () => `api_key=${rng.chars(ALNUM, 12)}1`,
      ])();

      expect(() =>
        resolveScope({ RELEMBRA_SCOPE: session, RELEMBRA_GLOBAL_SCOPE: badScope }, process.cwd()),
      ).toThrow(CliError);

      // Equal session and global scopes collapse to { session }.
      expect(
        resolveScopes({ RELEMBRA_SCOPE: session, RELEMBRA_GLOBAL_SCOPE: session }, process.cwd()),
      ).toEqual({ session });

      // Distinct global scope is kept.
      const other = `${session}-global`;
      expect(
        resolveScopes({ RELEMBRA_SCOPE: session, RELEMBRA_GLOBAL_SCOPE: other }, process.cwd()),
      ).toEqual({ session, global: other });

      // storePath resolves relative RELEMBRA_HOME against cwd.
      const rel = join(rng.word(), rng.word());
      expect(storePath({ RELEMBRA_HOME: rel }, scratchRoot || process.cwd())).toBe(
        join(scratchRoot || process.cwd(), rel, "relembra.db"),
      );
    });
  });
});

describe("scope-and-boundaries: checkFence and checkCarrier boundaries", () => {
  test("checkFence accepts valid keys (<=256 UTF-8 bytes) and safe non-negative integer epochs, and refuses every invalid boundary", async () => {
    await forAll("boundary-check-fence", 250, (rng) => {
      const validKey = Array.from({ length: rng.between(1, 5) }, () => rng.word()).join("-");
      const validEpoch = rng.pick([0, 1, rng.between(2, 100_000), Number.MAX_SAFE_INTEGER]);
      const checked = checkFence({ key: validKey, epoch: validEpoch });
      expect(checked).toEqual({ key: validKey, epoch: validEpoch });
      expect(Object.isFrozen(checked)).toBe(true);

      // Exact UTF-8 boundary: 256 bytes accepted, 257 refused.
      const exact256 = "é".repeat(128);
      expect(utf8Bytes(exact256)).toBe(256);
      expect(checkFence({ key: exact256, epoch: 0 }).key).toBe(exact256);
      expect(() => checkFence({ key: `${exact256}a`, epoch: 0 })).toThrow(IdentifierError);

      // Malformed keys.
      expect(() => checkFence({ key: "", epoch: 0 })).toThrow(TypeError);
      expect(() => checkFence({ key: 123 as unknown as string, epoch: 0 })).toThrow(TypeError);
      expect(() => checkFence({ key: `${rng.word()}\ud800`, epoch: 0 })).toThrow(
        IllFormedStringError,
      );
      expect(() => checkFence({ key: `${rng.word()}\u200b`, epoch: 0 })).toThrow(IdentifierError);

      // Malformed epochs.
      const badEpoch = rng.pick([
        -1,
        -rng.between(2, 1000),
        0.5,
        Number.NaN,
        Number.POSITIVE_INFINITY,
        Number.MAX_SAFE_INTEGER + 1,
      ]);
      expect(() => checkFence({ key: validKey, epoch: badEpoch })).toThrow(RangeError);
    });
  });

  test("checkCarrier enforces id (<=512B), kind (<=64B), well-formedness, and object shape", async () => {
    await forAll("boundary-check-carrier", 250, (rng) => {
      expect(checkCarrier(undefined)).toBeUndefined();

      const id = `${rng.word()}-${rng.between(1, 999)}`;
      const kind = rng.word();
      const checked = checkCarrier({ id, kind });
      expect(checked).toEqual({ id, kind });
      expect(Object.isFrozen(checked)).toBe(true);

      // Byte caps: id 512B ok / 513B refused; kind 64B ok / 65B refused.
      const id512 = "a".repeat(512);
      const kind64 = "k".repeat(64);
      expect(checkCarrier({ id: id512, kind: kind64 })).toEqual({ id: id512, kind: kind64 });
      expect(() => checkCarrier({ id: `${id512}x`, kind })).toThrow(IdentifierError);
      expect(() => checkCarrier({ id, kind: `${kind64}x` })).toThrow(IdentifierError);

      // Bad types and ill-formed/guard failures.
      expect(() => checkCarrier(null as unknown as undefined)).toThrow(TypeError);
      expect(() => checkCarrier({ id: 1 as unknown as string, kind })).toThrow(TypeError);
      expect(() => checkCarrier({ id: `${id}\udc00`, kind })).toThrow(IllFormedStringError);
      expect(() => checkCarrier({ id, kind: `${kind}\n` })).toThrow(IdentifierError);
      expect(() => checkCarrier({ id: `token=${rng.chars(ALNUM, 12)}1`, kind })).toThrow(
        IdentifierError,
      );
    });
  });
});

describe("scope-and-boundaries: Windows SDDL DACL parser, chainRefusal, and storeLockName", () => {
  const USER_ADMIN = "S-1-5-21-1000-2000-3000-500";
  const USER_NORMAL = "S-1-5-21-1000-2000-3000-1001";
  const FOREIGN_SIDS = ["S-1-5-32-545", "S-1-5-11", "S-1-1-0", "BU", "AU", "WD", "OW"] as const;
  const TRUSTED_SIDS = ["SY", "BA", "CO", "S-1-5-18", "S-1-5-32-544"] as const;

  test("parseDacl parses valid SDDL (including conditional ACEs and unsigned masks) and rejects malformed SDDL", async () => {
    await forAll("windows-parse-dacl", 250, (rng) => {
      const prefix = rng.pick(["D:", "D:P", "D:PAI", "D:PAR"]);
      if (rng.int(6) === 0) {
        expect(parseDacl(`D:${rng.pick(["", "P", "AI"])}NO_ACCESS_CONTROL`)).toBeNull();
      }

      const aceCount = rng.between(0, 6);
      const entries: string[] = [];
      let expectedAllows = 0;
      for (let i = 0; i < aceCount; i++) {
        const isCallback = rng.bool();
        const isAllow = rng.bool();
        const type = isCallback ? (isAllow ? "XA" : "XD") : isAllow ? "A" : "D";
        if (isAllow) expectedAllows++;
        const flags = rng.pick(["", "OI", "CI", "OICI", "OICIIO", "ID", "OICIID"]);
        const rights = rng.pick(["FA", "FR", "FX", "GRGX", "RCSDWDWO", "0x1200a9", "0x1f01ff"]);
        const sid = rng.pick([...TRUSTED_SIDS, ...FOREIGN_SIDS]);
        const cond =
          isCallback && rng.bool()
            ? rng.pick([
                "(Member_of {SID(BA)})",
                '(@User.Title==";)(")',
                "((@Device.Managed)&&(Exists @User.Dept))",
              ])
            : "";
        entries.push(
          cond === ""
            ? `(${type};${flags};${rights};;;${sid})`
            : `(${type};${flags};${rights};;;${sid};${cond})`,
        );
      }

      const dacl = `${prefix}${entries.join("")}`;
      const parsed = parseDacl(dacl);
      if (parsed === null) throw new Error("expected non-null parsed DACL");
      expect(parsed).toHaveLength(aceCount);
      expect(parsed.filter((a) => a.allow)).toHaveLength(expectedAllows);
      for (const ace of parsed) {
        expect(ace.mask).toBeGreaterThanOrEqual(0);
      }

      // Malformed SDDL must throw, never skip an unrecognized entry.
      const badDacl = rng.pick([
        () => `${dacl}S:PAI(ML;OINPIO;NW;;;HI)`,
        () => `${dacl}O:BA`,
        () => `${dacl}(A;;FA;;;BA`,
        () => `${dacl}(Q;;FA;;;BA)`,
        () => `${dacl}(A;;FA;;;BAD)`, // invalid SID (not S-1-... or 2-letter alias)
        () => `${dacl}(A;;FA;;;S-2-1)`, // non-S-1 SID
        () => `${dacl}(A;;ZZ;;;BA)`, // unknown right
        () => `${dacl}(A;ZZ;FA;;;BA)`, // unknown flag
        () => `${dacl}(A;;FA;;;BA;(cond))`, // non-callback with condition
        () => `${dacl}(XA;;FA;;;BA;unparenthesized)`, // callback condition without parens
      ])();
      expect(() => parseDacl(badDacl)).toThrow();
    });
  });

  test("chainRefusal refuses any foreign allow ACE beyond read-execute, null DACL, or foreign owner", async () => {
    await forAll("windows-chain-refusal", 250, (rng) => {
      const isRid500 = rng.bool();
      const userSid = isRid500 ? USER_ADMIN : USER_NORMAL;
      const trusted = trustedAccounts(userSid);
      expect(trusted.has("LA")).toBe(isRid500);

      const safeParent: ChainFolder = {
        path: "C:\\Users\\test",
        ownerSid: userSid,
        dacl: "D:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(D;;0x10000;;;WD)",
        holdsStoreFolder: false,
      };
      const safeLeaf: ChainFolder = {
        path: "C:\\Users\\test\\AppData",
        ownerSid: rng.pick([userSid, "S-1-5-18", "S-1-5-32-544"]),
        dacl: `D:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;${userSid})(A;;FRFX;;;BU)(A;OICIIO;GRGX;;;WD)`,
        holdsStoreFolder: true,
      };
      expect(chainRefusal([safeParent, safeLeaf], trusted)).toBeUndefined();

      // Any foreign allow ACE with dangerous rights on ancestor or non-RX on leaf must be refused.
      // Domain-relative aliases like DA (Domain Admins) are never trusted even for RID-500.
      const foreignSid = rng.pick(["BU", "AU", "WD", "OW", "DA", "S-1-5-21-9-9-9-1002"]);
      const violation = rng.int(6);
      let badChain: ChainFolder[];
      if (violation === 0) {
        badChain = [{ ...safeParent, ownerSid: "S-1-5-21-9-9-9-1002" }, safeLeaf];
      } else if (violation === 1) {
        badChain = [{ ...safeParent, ownerSid: "S-1-3-0" }, safeLeaf]; // CREATOR_OWNER
      } else if (violation === 2) {
        badChain = [safeParent, { ...safeLeaf, dacl: "D:NO_ACCESS_CONTROL" }];
      } else if (violation === 3) {
        const right = rng.pick(["SD", "WD", "WO", "GA", "GW", "CR", "DT"]);
        badChain = [
          { ...safeParent, dacl: `${safeParent.dacl}(A;;${right};;;${foreignSid})` },
          safeLeaf,
        ];
      } else if (violation === 4) {
        // On holdsStoreFolder, ADD_SUBDIRECTORY (0x4) or FILE_ADD_FILE (0x2) is refused.
        const right = rng.pick(["0x4", "0x2", "FA"]);
        badChain = [
          safeParent,
          { ...safeLeaf, dacl: `${safeLeaf.dacl}(A;;${right};;;${foreignSid})` },
        ];
      } else {
        // On holdsStoreFolder, containerInherit with > READ_EXECUTE (even with IO) is refused.
        badChain = [
          safeParent,
          { ...safeLeaf, dacl: `${safeLeaf.dacl}(A;CIIO;FA;;;${foreignSid})` },
        ];
      }
      expect(chainRefusal(badChain, trusted)).toBeDefined();

      // storeLockName is invariant to path ASCII case and always matches Global\relembra-<64 hex>.
      const folder = `C:\\Users\\${rng.word()}\\AppData\\relembra`;
      const lock1 = storeLockName(userSid, folder);
      const lock2 = storeLockName(userSid, mixedCase(rng, folder));
      expect(lock1).toBe(lock2);
      expect(lock1).toMatch(/^Global\\relembra-[0-9a-f]{64}$/);
      expect(storeLockName(userSid, `${folder}2`)).not.toBe(lock1);
    });
  });
});

describe("scope-and-boundaries: Postgres schema and option boundaries", () => {
  test("openPostgresStore validates schema names (no pg_*, no uppercase, <=63 chars) and numeric options before touching client", async () => {
    await forAll("postgres-schema-boundaries", 250, async (rng) => {
      const validSchema = rng.pick([
        () => "relembra",
        () => "user",
        () => "select",
        () => "_",
        () => rng.chars(LOWER, 1) + rng.chars(`${LOWER + DIGITS}_`, rng.between(0, 62)),
        () => `a${"_".repeat(62)}`,
      ])();

      // Avoid accidentally generating a pg_ prefix in the random branch.
      const safeValid = validSchema.startsWith("pg_") ? `x${validSchema}` : validSchema;
      if (safeValid.length <= 63) {
        await expect(
          openPostgresStore({ client: sentinelClient, schema: safeValid }),
        ).rejects.toBeInstanceOf(ReachedClientError);
      }

      // Invalid schemas must throw RangeError BEFORE calling client.
      const invalidSchema = rng.pick([
        () => "",
        () => `pg_${rng.word()}`,
        () => "pg_",
        () => `${rng.chars(DIGITS, 1)}${rng.word()}`,
        () => `${rng.word()}${rng.chars(UPPER, 1)}${rng.word()}`,
        () => `${rng.word()}-${rng.word()}`,
        () => `${rng.word()}.${rng.word()}`,
        () => `${rng.word()} ${rng.word()}`,
        () => `${rng.word()}"`,
        () => "a".repeat(64 + rng.int(20)),
      ])();
      await expect(
        openPostgresStore({ client: sentinelClient, schema: invalidSchema }),
      ).rejects.toBeInstanceOf(RangeError);

      // Invalid lockTimeoutMs or maxAttempts also throw RangeError BEFORE calling client.
      const badLockTimeout = rng.pick([0, -1, 1.5, Number.NaN, 2_147_483_648]);
      await expect(
        openPostgresStore({ client: sentinelClient, lockTimeoutMs: badLockTimeout }),
      ).rejects.toBeInstanceOf(RangeError);

      const badAttempts = rng.pick([0, -1, 2.5, Number.NaN, Number.POSITIVE_INFINITY]);
      await expect(
        openPostgresStore({ client: sentinelClient, maxAttempts: badAttempts }),
      ).rejects.toBeInstanceOf(RangeError);
    });
  });
});
