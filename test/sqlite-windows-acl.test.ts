/**
 * Windows new-store directories are created private, with owner SIDs read directly through
 * .NET. Independent icacls observations check the resulting access. Windows-only filesystem
 * tests complement the POSIX mode checks in sqlite.test.ts.
 *
 * Bun's mkdirSync and mkdtempSync give a folder an explicit owner-only ACL, so a folder they make
 * would pass these tests with or without relembra's ACL. The tests use a parent that grants
 * Everyone read to everything made in it, and folders made by cmd, which inherit that grant.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createOwnerOnly, storeFolderAccounts, windowsSystem32 } from "../src/sqlite/database.js";
import { openSqliteStore } from "../src/sqlite/index.js";
import {
  type ChainFolder,
  chainRefusal,
  storeFolderChain,
  trustedAccounts,
} from "../src/sqlite/windows-acl.js";
import {
  checkWindowsChains,
  createCheckedWindowsStore,
  createStoreUnderLock,
  readWindowsChain,
} from "../src/sqlite/windows-security.js";
import { windowsSid, windowsTool } from "./platform-support.js";

const WINDOWS = process.platform === "win32";
const EVERYONE_READS = "*S-1-1-0:(OI)(CI)R";
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const acl = (path: string) => windowsTool("icacls.exe", [path]);

/** The grant lines icacls lists for `path`, the path itself removed. */
const grants = (path: string) =>
  acl(path)
    .split(/\r?\n/)
    .map((line) => line.replace(path, "").trim())
    .filter((line) => line.includes(":("));

/** A temporary folder whose ACL lets Everyone read whatever is made in it. */
function leakyParent(): string {
  const parent = mkdtempSync(join(tmpdir(), "relembra-acl-"));
  dirs.push(parent);
  windowsTool("icacls.exe", [parent, "/grant", EVERYONE_READS]);
  return parent;
}

/**
 * The owner of the folder `name` in `parent`, as `dir /q` names it (`BUILTIN\Users`). Windows
 * PowerShell's Get-Acl hung at times on the arm runner (run 41391564103), so no test runs it.
 * `dir /q` cuts a long owner name to its column, which then runs into the folder's name with no
 * space (run 41392460250), so the owner is what lies between `<DIR>` and the name, and a caller
 * compares it by prefix.
 */
function ownerOf(parent: string, name: string): string {
  const listing = windowsTool("cmd.exe", ["/d", "/c", "dir", "/q", "/a:d", parent]);
  const line = listing
    .split(/\r?\n/)
    .find((entry) => entry.includes("<DIR>") && entry.endsWith(name));
  if (line === undefined) throw new Error(`dir /q did not list ${name}:\n${listing}`);
  return line.slice(line.indexOf("<DIR>") + "<DIR>".length, -name.length).trim();
}

/** A folder made by cmd, so it inherits its parent's ACL as any program's folder would. */
function plainFolder(path: string): string {
  windowsTool("cmd.exe", ["/d", "/c", "mkdir", path]);
  return path;
}

/** The store's folder and file grant the user, SYSTEM and Administrators, and nobody else. */
function expectOwnerOnly(home: string, store: string) {
  const folder = grants(home);
  expect(folder.join("\n")).not.toMatch(/Everyone|Authenticated Users|BUILTIN\\Users|\(I\)/);
  expect(folder).toHaveLength(3);
  const file = grants(store);
  expect(file.join("\n")).not.toContain("Everyone");
  expect(file).toHaveLength(3);
  expect(file.every((line) => line.includes("(I)"))).toBe(true);
}

describe("the System32 folder whoami and icacls run from", () => {
  test("SystemRoot names it when it is a drive path", () => {
    expect(windowsSystem32("D:\\Win")).toBe("D:\\Win\\System32");
  });

  test("an unset, empty or relative SystemRoot is C:\\Windows, never the working directory", () => {
    for (const root of [undefined, "", "Windows", ".\\Windows", "\\Windows"]) {
      expect({ root, system32: windowsSystem32(root) }).toEqual({
        root,
        system32: "C:\\Windows\\System32",
      });
    }
  });
});

describe("the accounts a store folder grants", () => {
  test("a user's folder grants the user, SYSTEM and Administrators", () => {
    expect(storeFolderAccounts("S-1-5-21-1-2-3-1001")).toEqual([
      "S-1-5-21-1-2-3-1001",
      "S-1-5-18",
      "S-1-5-32-544",
    ]);
  });

  test("LocalSystem is SYSTEM: two accounts, so a foreign grant cannot pass as a third", () => {
    expect(storeFolderAccounts("S-1-5-18")).toEqual(["S-1-5-18", "S-1-5-32-544"]);
  });
});

describe("the store file after the Windows creation step", () => {
  const home = () => {
    const dir = mkdtempSync(join(tmpdir(), "relembra-step-"));
    dirs.push(dir);
    return dir;
  };

  test("a step that answers without making the file is refused, and no file is left", () => {
    const store = join(home(), "relembra.db");
    expect(() => createOwnerOnly(store, () => {})).toThrow(/no store is created/);
    expect(existsSync(store)).toBe(false);
  });

  test("positive control: the file the step made opens", () => {
    const store = join(home(), "relembra.db");
    createOwnerOnly(store, (path) => writeFileSync(path, "", { flag: "wx", mode: 0o600 }));
    expect(lstatSync(store).isFile()).toBe(true);
  });
});

describe.skipIf(!WINDOWS)("Windows store ACL", () => {
  test("positive control: a folder made in the leaky parent inherits Everyone's read", () => {
    const home = plainFolder(join(leakyParent(), "home"));
    expect(acl(home)).toMatch(/Everyone:\(I\)/);
  });

  test("a new store folder under inheritable Everyone read grants only the three", () => {
    const home = join(leakyParent(), "home");
    const store = join(home, "relembra.db");
    createOwnerOnly(store);
    expectOwnerOnly(home, store);
    expect(windowsSid()).toMatch(/^S-1-5-21-/);
  });

  test("an existing home with an explicit grant to Everyone is refused before the store exists", () => {
    const home = plainFolder(join(leakyParent(), "home"));
    windowsTool("icacls.exe", [home, "/grant", EVERYONE_READS]);
    // Positive control: the grant is explicit, so dropping inheritance alone keeps it.
    expect(acl(home)).toMatch(/Everyone:\(OI\)/);
    const store = join(home, "relembra.db");
    const before = acl(home);
    expect(() => createOwnerOnly(store)).toThrow(/already exists/);
    expect(existsSync(store)).toBe(false);
    expect(acl(home)).toBe(before);
  });

  test("opening an existing store never restores inherited grants", () => {
    const home = join(leakyParent(), "home");
    const store = join(home, "relembra.db");
    createOwnerOnly(store);
    createOwnerOnly(store);
    expectOwnerOnly(home, store);
  });

  test("a preexisting folder with an open writable handle is refused without changing its ACL", () => {
    const home = plainFolder(join(leakyParent(), "home"));
    const held = join(home, "held.txt");
    const handle = openSync(held, "wx");
    const before = acl(home);
    const store = join(home, "relembra.db");
    try {
      expect(existsSync(held)).toBe(true);
      expect(() => createOwnerOnly(store)).toThrow(/already exists/);
      expect(existsSync(store)).toBe(false);
      expect(acl(home)).toBe(before);
    } finally {
      closeSync(handle);
    }
  });

  test("creating nested private folders does not depend on TEMP or TMP being writable", () => {
    const parent = leakyParent();
    const unavailable = join(parent, "missing-temp");
    const previous = { TEMP: process.env["TEMP"], TMP: process.env["TMP"] };
    process.env["TEMP"] = unavailable;
    process.env["TMP"] = unavailable;
    try {
      expect(() => mkdtempSync(join(tmpdir(), "control-"))).toThrow();
      // Control: whether Windows PowerShell's own startup makes a missing TEMP (CI run
      // 41762474475 found it present after a store was created). Measured with no store involved,
      // so what relembra adds to it, if anything, is told apart from what PowerShell does.
      windowsTool("WindowsPowerShell\\v1.0\\powershell.exe", [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "exit 0",
      ]);
      const powershellMakesTemp = existsSync(unavailable);
      if (powershellMakesTemp) rmSync(unavailable, { recursive: true, force: true });
      const home = join(parent, "new", "nested");
      const store = join(home, "relembra.db");
      createOwnerOnly(store);
      expectOwnerOnly(home, store);
      expect(grants(join(parent, "new"))).toHaveLength(3);
      expect(existsSync(unavailable)).toBe(powershellMakesTemp);
      // Nothing of relembra's in it: no folder, no store or sidecar.
      const left = powershellMakesTemp ? readdirSync(unavailable, { withFileTypes: true }) : [];
      expect(
        left
          .filter((entry) => entry.isDirectory() || /\.db$|-wal$|-shm$|-journal$/.test(entry.name))
          .map((entry) => entry.name),
      ).toEqual([]);
    } finally {
      for (const key of ["TEMP", "TMP"] as const) {
        if (previous[key] === undefined) delete process.env[key];
        else process.env[key] = previous[key];
      }
    }
  });

  test("a folder name containing PowerShell syntax is data", () => {
    const home = join(leakyParent(), "home'; throw 'injected");
    const store = join(home, "relembra.db");
    createOwnerOnly(store);
    expectOwnerOnly(home, store);
  });

  test("a store under a folder named with an accent is created private and opens", async () => {
    const parent = leakyParent();
    // Positive control: the same flow under a plain ASCII name.
    for (const name of ["Joao", "João"]) {
      const home = join(parent, name);
      const store = join(home, "relembra.db");
      const opened = openSqliteStore({ path: store });
      await opened.close();
      expectOwnerOnly(home, store);
    }
  });

  test("an ancestor owned by another account is refused even without a grant to it", () => {
    const parent = leakyParent();
    const home = plainFolder(join(parent, "home"));
    // BUILTIN\Users stands in for another account: an owner may always rewrite the ACL.
    windowsTool("icacls.exe", [home, "/setowner", "*S-1-5-32-545"]);
    // Positive control: the owner really changed.
    expect(ownerOf(parent, "home")).toBe("BUILTIN\\Users");
    expect(acl(home)).not.toContain("BUILTIN\\Users:");
    const before = acl(home);
    const store = join(home, "new", "relembra.db");
    expect(() => createOwnerOnly(store)).toThrow(/owned by another account \(S-1-5-32-545\)/);
    expect(existsSync(store)).toBe(false);
    expect(acl(home)).toBe(before);
    expect(ownerOf(parent, "home")).toBe("BUILTIN\\Users");
  });

  test("a store folder that is a junction is refused, its target untouched", () => {
    const parent = leakyParent();
    const target = plainFolder(join(parent, "target"));
    const home = join(parent, "home");
    windowsTool("cmd.exe", ["/d", "/c", "mklink", "/J", home, target]);
    // Positive control: the runtime sees the junction as a link.
    expect(lstatSync(home).isSymbolicLink()).toBe(true);
    const before = acl(target);
    const store = join(home, "relembra.db");
    expect(() => createOwnerOnly(store)).toThrow(/is a link/);
    expect(existsSync(join(target, "relembra.db"))).toBe(false);
    expect(acl(target)).toBe(before);
  });

  // The path to the store folder (docs/specs/w-nv1/spec.md): BUILTIN\Users stands in for another
  // account. Each grant is read back first, so a refusal is the rule's and not an empty ACL's.
  const USERS = "*S-1-5-32-545";
  const refusedFor = (folder: string, grant: string, shown: RegExp) => {
    windowsTool("icacls.exe", [folder, "/grant", `${USERS}:${grant}`]);
    expect(acl(folder)).toMatch(shown);
  };

  test("R1: a folder above the store folder that another account may re-permission is refused", () => {
    const above = leakyParent();
    const parent = plainFolder(join(above, "parent"));
    refusedFor(above, "(WDAC)", /BUILTIN\\Users:\(WDAC\)/);
    const store = join(parent, "home", "relembra.db");
    expect(() => createOwnerOnly(store)).toThrow(
      /\(S-1-5-32-545\) rename, delete or re-permission it/,
    );
    expect(existsSync(store)).toBe(false);
  });

  test("R2: a folder above the store folder whose entries another account may delete is refused", () => {
    const above = leakyParent();
    const parent = plainFolder(join(above, "parent"));
    refusedFor(above, "(DC)", /BUILTIN\\Users:\(DC\)/);
    const store = join(parent, "home", "relembra.db");
    expect(() => createOwnerOnly(store)).toThrow(
      /\(S-1-5-32-545\) rename or delete the folders in it/,
    );
    expect(existsSync(store)).toBe(false);
  });

  test("R3: a parent where another account may make folders is refused", () => {
    const parent = leakyParent();
    refusedFor(parent, "(AD)", /BUILTIN\\Users:\(AD\)/);
    const store = join(parent, "home", "relembra.db");
    expect(() => createOwnerOnly(store)).toThrow(/\(S-1-5-32-545\) create the store folder first/);
    expect(existsSync(store)).toBe(false);
  });

  test("R4: a parent that gives another account write on new folders is refused", () => {
    const parent = leakyParent();
    refusedFor(parent, "(OI)(CI)(IO)(M)", /BUILTIN\\Users:\(OI\)\(CI\)\(IO\)\(M\)/);
    const store = join(parent, "home", "relembra.db");
    expect(() => createOwnerOnly(store)).toThrow(/\(S-1-5-32-545\) open the new store folder/);
    expect(existsSync(store)).toBe(false);
  });

  test("an empty parent where another account may write attributes is refused", () => {
    const parent = leakyParent();
    refusedFor(parent, "(WA)", /BUILTIN\\Users:\(WA\)/);
    const store = join(parent, "home", "relembra.db");
    expect(() => createOwnerOnly(store)).toThrow(/attributes or turn it into a reparse point/);
    expect(existsSync(join(parent, "home"))).toBe(false);
  });

  test("a junction above the store folder is refused, its target untouched", () => {
    const parent = leakyParent();
    const target = plainFolder(join(parent, "target"));
    const link = join(parent, "link");
    windowsTool("cmd.exe", ["/d", "/c", "mklink", "/J", link, target]);
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    const store = join(link, "home", "relembra.db");
    expect(() => createOwnerOnly(store)).toThrow(/link is a link/);
    expect(existsSync(join(target, "home", "relembra.db"))).toBe(false);
  });

  test("a sidecar without its store is refused before the store's first byte", () => {
    for (const suffix of ["-wal", "-shm", "-journal"]) {
      const home = plainFolder(join(leakyParent(), "home"));
      const store = join(home, "relembra.db");
      writeFileSync(`${store}${suffix}`, "");
      expect(() => createOwnerOnly(store)).toThrow(/already exists/);
      expect(existsSync(store)).toBe(false);
    }
  });

  test("a dangling link as a sidecar is refused too, before the store's first byte", () => {
    const parent = leakyParent();
    const home = plainFolder(join(parent, "home"));
    const store = join(home, "relembra.db");
    // The target is missing, so existsSync, which follows links, would call the sidecar absent.
    symlinkSync(join(parent, "elsewhere.wal"), `${store}-wal`, "file");
    expect(existsSync(`${store}-wal`)).toBe(false);
    expect(lstatSync(`${store}-wal`).isSymbolicLink()).toBe(true);
    expect(() => createOwnerOnly(store)).toThrow(/already exists/);
    expect(existsSync(store)).toBe(false);
  });

  test("an existing store's folder is left as it is", () => {
    const home = join(leakyParent(), "home");
    const store = join(home, "relembra.db");
    createOwnerOnly(store);
    const before = acl(home);
    createOwnerOnly(store);
    expect(acl(home)).toBe(before);
  });
});

// The creation step itself, called as database.ts calls it, for the cases a race or a failure
// reaches: another creator's finished store, and a failure after this run made its folder.
describe.skipIf(!WINDOWS)("the Windows creation step under its lock", () => {
  const powershell = () =>
    join(windowsSystem32(process.env["SystemRoot"]), "WindowsPowerShell", "v1.0", "powershell.exe");
  const chainOf = (folder: string) =>
    readWindowsChain(powershell(), storeFolderChain(folder).filter(existsSync).reverse());
  const create = (store: string, folder: string) =>
    createStoreUnderLock(
      powershell(),
      store,
      folder,
      [folder],
      chainOf(folder),
      windowsSid(),
      storeFolderAccounts(windowsSid()),
    );

  /**
   * A folder made the way relembra makes one, by .NET with the descriptor at creation: the three
   * grants, protected, and either the NT 4 model (`P`) or the auto-inherit model (`PAI`, which
   * SetAccessControl applies, as relembra does). With `file`, an empty file made in it by .NET.
   */
  function dotnetFolder(path: string, control: "P" | "PAI", file?: string) {
    const sid = windowsSid();
    const sddl = `O:${sid}D:${control}(A;OICI;FA;;;${sid})(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)`;
    const steps = [
      `$s = [Security.AccessControl.DirectorySecurity]::new(); $s.SetSecurityDescriptorSddlForm('${sddl}')`,
      `[void][IO.Directory]::CreateDirectory('${path}', $s)`,
    ];
    if (control === "PAI") {
      steps.push(
        `$a = [Security.AccessControl.DirectorySecurity]::new(); $a.SetSecurityDescriptorSddlForm('${sddl}')`,
        `[IO.Directory]::SetAccessControl('${path}', $a)`,
      );
    }
    if (file !== undefined) {
      steps.push(`[IO.FileStream]::new('${file}', [IO.FileMode]::CreateNew).Dispose()`);
    }
    windowsTool("WindowsPowerShell\\v1.0\\powershell.exe", [
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      steps.join("; "),
    ]);
  }

  test("another creator's finished store is accepted only with the exact folder model", () => {
    const parent = leakyParent();
    // Positive control: the folder relembra would have made, store inside, is another creator's.
    const done = join(parent, "done");
    dotnetFolder(done, "PAI", join(done, "relembra.db"));
    expect(create(join(done, "relembra.db"), done)).toBe("exists");
    // The same grants under the NT 4 model are not what relembra makes: refused, untouched.
    const stale = join(parent, "stale");
    dotnetFolder(stale, "P", join(stale, "relembra.db"));
    const before = acl(stale);
    expect(() => create(join(stale, "relembra.db"), stale)).toThrow(/auto-inherit model/);
    expect(acl(stale)).toBe(before);
    expect(existsSync(join(stale, "relembra.db"))).toBe(true);
  });

  test("a store folder made through a junction is refused after creation, and removed", () => {
    const parent = leakyParent();
    const target = plainFolder(join(parent, "target"));
    const link = join(parent, "link");
    windowsTool("cmd.exe", ["/d", "/c", "mklink", "/J", link, target]);
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    // The chain read before creation stops at the junction's parent, as if the junction had been
    // made after it: only the re-read after creation can see it.
    const home = join(link, "home");
    const chain = readWindowsChain(powershell(), storeFolderChain(link).reverse());
    const step = (folder: string) =>
      createStoreUnderLock(
        powershell(),
        join(folder, "relembra.db"),
        folder,
        [folder],
        chain,
        windowsSid(),
        storeFolderAccounts(windowsSid()),
      );
    expect(() => step(home)).toThrow(/link is a link or reparse point/);
    expect(existsSync(join(target, "home"))).toBe(false);
    // Positive control: the same chain, under a plain folder beside the junction, is created.
    expect(step(join(parent, "home"))).toBe("created");
  });

  test("a failure after the folder is made removes what this run made, so a retry can succeed", () => {
    const parent = leakyParent();
    const home = join(parent, "home");
    // `*` is illegal in a Windows file name: the folder is made, then the file's creation throws.
    expect(() => create(join(home, "bad*name.db"), home)).toThrow(/Windows store security failed/);
    expect(existsSync(home)).toBe(false);
    // Positive control: the same leaf is free for the next attempt.
    expect(create(join(home, "relembra.db"), home)).toBe("created");
    expectOwnerOnly(home, join(home, "relembra.db"));
  });

  test("single-spawn create-checked adopts finished store, refuses junctions, and cleans up on failure", () => {
    const parent = leakyParent();
    const sid = windowsSid();
    const accounts = storeFolderAccounts(sid);
    const existing = storeFolderChain(join(parent, "x")).filter(existsSync).reverse();

    const done = join(parent, "checked-done");
    dotnetFolder(done, "PAI", join(done, "relembra.db"));
    expect(
      createCheckedWindowsStore(
        powershell(),
        join(done, "relembra.db"),
        done,
        [done],
        existing,
        sid,
        accounts,
      ),
    ).toBe("exists");

    const stale = join(parent, "checked-stale");
    dotnetFolder(stale, "P", join(stale, "relembra.db"));
    expect(() =>
      createCheckedWindowsStore(
        powershell(),
        join(stale, "relembra.db"),
        stale,
        [stale],
        existing,
        sid,
        accounts,
      ),
    ).toThrow(/auto-inherit model/);

    const target = plainFolder(join(parent, "checked-target"));
    const link = join(parent, "checked-link");
    windowsTool("cmd.exe", ["/d", "/c", "mklink", "/J", link, target]);
    expect(() =>
      createCheckedWindowsStore(
        powershell(),
        join(link, "home", "relembra.db"),
        join(link, "home"),
        [join(link, "home")],
        [...existing, link],
        sid,
        accounts,
      ),
    ).toThrow(/is a link or reparse point/);
    expect(existsSync(join(target, "home"))).toBe(false);

    const home = join(parent, "checked-retry");
    expect(() =>
      createCheckedWindowsStore(
        powershell(),
        join(home, "bad*name.db"),
        home,
        [home],
        existing,
        sid,
        accounts,
      ),
    ).toThrow(/Windows store security failed/);
    expect(existsSync(home)).toBe(false);
    expect(
      createCheckedWindowsStore(
        powershell(),
        join(home, "relembra.db"),
        home,
        [home],
        existing,
        sid,
        accounts,
      ),
    ).toBe("created");
    expectOwnerOnly(home, join(home, "relembra.db"));
  });

  test("create-checked handles deny ACEs, unprotected DACLs, and null/empty DACLs", () => {
    const parent = leakyParent();
    const sid = windowsSid();
    const setDacl = (path: string, sddl: string) => {
      windowsTool("WindowsPowerShell\\v1.0\\powershell.exe", [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `$s = [Security.AccessControl.DirectorySecurity]::new(); $s.SetSecurityDescriptorSddlForm('${sddl}'); [IO.Directory]::SetAccessControl('${path}', $s)`,
      ]);
    };

    const denyDir = plainFolder(join(parent, "deny-only"));
    setDacl(
      denyDir,
      `O:${sid}D:PAI(A;OICI;FA;;;${sid})(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(D;OICI;FA;;;BU)`,
    );
    const denyHome = join(denyDir, "home");
    createOwnerOnly(join(denyHome, "relembra.db"));
    expectOwnerOnly(denyHome, join(denyHome, "relembra.db"));

    const emptyDaclDir = plainFolder(join(parent, "empty-dacl"));
    setDacl(emptyDaclDir, `O:${sid}D:P`);
    const emptyHome = join(emptyDaclDir, "home");
    createOwnerOnly(join(emptyHome, "relembra.db"));
    expectOwnerOnly(emptyHome, join(emptyHome, "relembra.db"));

    const unprotDir = plainFolder(join(parent, "unprotected-foreign"));
    setDacl(
      unprotDir,
      `O:${sid}D:AI(A;OICI;FA;;;${sid})(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;;LC;;;AU)`,
    );
    expect(() => createOwnerOnly(join(unprotDir, "home", "relembra.db"))).toThrow(
      /\(S-1-5-11\) create the store folder first/,
    );
  });

  test("PowerShell create-checked rules match chainRefusal on every acceptance and refusal case", () => {
    const USER = "S-1-5-21-1-2-3-1001";
    const ADMIN = "S-1-5-21-1-2-3-500";
    const PROFILE = `D:P(A;OICIID;FA;;;SY)(A;OICIID;FA;;;BA)(A;OICIID;FA;;;${USER})`;
    const USERS =
      "D:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;;0x1200a9;;;BU)(A;OICIIO;GRGX;;;BU)(A;;0x1200a9;;;WD)(A;OICIIO;GRGX;;;WD)";
    const ROOT =
      "D:PAI(A;OICI;FA;;;BA)(A;OICI;FA;;;SY)(A;OICI;0x1200a9;;;BU)(A;OICIIO;SDGXGWGR;;;AU)(A;;LC;;;AU)";
    const RUNNER_ROOT =
      "D:AI(A;;0x1000a1;;;S-1-15-3-65536-1888954469-739942743-1668119174-2468466756-4239452838-1296943325-355587736-700089176)(A;;LC;;;AU)(A;OICIIO;SDGXGWGR;;;AU)(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;0x1200a9;;;BU)";
    const makeChain = (parent: string, ...above: string[]): ChainFolder[] => [
      { path: "C:\\Users\\me\\AppData", dacl: parent, ownerSid: USER, holdsStoreFolder: true },
      ...above.map((dacl, i) => ({
        path: `C:\\up${i}`,
        dacl,
        ownerSid: USER,
        holdsStoreFolder: false,
      })),
    ];

    const cases: {
      label: string;
      userSid: string;
      chain: ChainFolder[];
      expectsParseError?: boolean;
    }[] = [
      {
        label: "default profile chain",
        userSid: USER,
        chain: makeChain(PROFILE, PROFILE, USERS, ROOT),
      },
      {
        label: "runner root chain",
        userSid: USER,
        chain: makeChain(PROFILE, PROFILE, USERS, RUNNER_ROOT),
      },
      { label: "empty protected DACL", userSid: USER, chain: makeChain("D:P") },
      {
        label: "trusted accounts and deny ACE",
        userSid: USER,
        chain: makeChain(
          `D:(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;${USER})(A;OICIIO;GA;;;CO)(A;OICI;FA;;;S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464)(D;OICI;FA;;;BU)`,
        ),
      },
      {
        label: "read+execute only on parent",
        userSid: USER,
        chain: makeChain(`${PROFILE}(A;;0x1200a9;;;BU)(A;;FR;;;WD)(A;;FX;;;BU)(A;;GRGX;;;BU)`),
      },
      {
        label: "non-CI inherit-only FA on parent",
        userSid: USER,
        chain: makeChain(`${PROFILE}(A;OICI;GRGX;;;WD)(A;OIIO;FA;;;BU)`),
      },
      {
        label: "inherit-only FA above parent",
        userSid: USER,
        chain: makeChain(PROFILE, "D:(A;OICIIO;FA;;;BU)"),
      },
      {
        label: "LC/DC/0x2/0x4 above parent",
        userSid: USER,
        chain: makeChain(PROFILE, "D:(A;;LC;;;BU)(A;;DC;;;BU)(A;;0x2;;;BU)(A;;0x4;;;BU)"),
      },
      {
        label: "LA trusted for RID 500",
        userSid: ADMIN,
        chain: makeChain("D:(A;OICI;FA;;;LA)").map((f) => ({ ...f, ownerSid: ADMIN })),
      },
      { label: "LA refused for non-500", userSid: USER, chain: makeChain("D:(A;OICI;FA;;;LA)") },
      {
        label: "foreign owner",
        userSid: USER,
        chain: makeChain(PROFILE, USERS).map((f, i) =>
          i === 1 ? { ...f, ownerSid: "S-1-5-21-9-8-7-1002" } : f,
        ),
      },
      {
        label: "empty owner",
        userSid: USER,
        chain: makeChain(PROFILE).map((f) => ({ ...f, ownerSid: "" })),
      },
      {
        label: "CREATOR OWNER as owner",
        userSid: USER,
        chain: makeChain(PROFILE).map((f) => ({ ...f, ownerSid: "S-1-3-0" })),
      },
      { label: "R1 SD/WD/WO/GA", userSid: USER, chain: makeChain(PROFILE, "D:(A;;SD;;;BU)") },
      { label: "R1 generic write", userSid: USER, chain: makeChain(PROFILE, "D:(A;;GW;;;BU)") },
      {
        label: "R1 write attributes",
        userSid: USER,
        chain: makeChain(PROFILE, "D:(A;;0x100;;;BU)"),
      },
      {
        label: "R2 delete child",
        userSid: USER,
        chain: makeChain(PROFILE, PROFILE, "D:(A;;DT;;;AU)"),
      },
      { label: "R3 add subdirectory", userSid: USER, chain: makeChain(`${PROFILE}(A;;LC;;;BU)`) },
      { label: "R3 DC on parent", userSid: USER, chain: makeChain(`${PROFILE}(A;OI;DC;;;BU)`) },
      {
        label: "R4 inherited modify",
        userSid: USER,
        chain: makeChain(`${PROFILE}(A;OICIIO;SDGXGWGR;;;AU)`),
      },
      { label: "null DACL", userSid: USER, chain: makeChain(PROFILE, "D:NO_ACCESS_CONTROL") },
      { label: "OWNER RIGHTS", userSid: USER, chain: makeChain(PROFILE, "D:(A;;WD;;;OW)") },
      { label: "runner root as parent", userSid: USER, chain: makeChain(RUNNER_ROOT) },
      {
        label: "conditional ACE with quoted parens",
        userSid: USER,
        chain: makeChain(
          'D:(XA;;FR;;;SY;(@User.Title=="("))(A;;FA;;;BU)(XA;;FR;;;SY;(@User.Title==")"))',
        ),
      },
      {
        label: "unknown right fails closed",
        userSid: USER,
        chain: makeChain("D:(A;;ZZ;;;BU)"),
        expectsParseError: true,
      },
      {
        label: "unknown ACE type fails closed",
        userSid: USER,
        chain: makeChain("D:(Q;;FA;;;BU)"),
        expectsParseError: true,
      },
      {
        label: "trailing SACL fails closed",
        userSid: USER,
        chain: makeChain(`${RUNNER_ROOT}S:PAI(ML;OINPIO;NW;;;HI)`),
        expectsParseError: true,
      },
    ];

    const psResults = checkWindowsChains(
      powershell(),
      cases.map((c) => ({ userSid: c.userSid, chain: c.chain })),
    );

    for (const [i, c] of cases.entries()) {
      const ps = psResults[i];
      if (c.expectsParseError) {
        let tsErr: string | undefined;
        try {
          chainRefusal(c.chain, trustedAccounts(c.userSid));
        } catch (error) {
          tsErr = error instanceof Error ? error.message : String(error);
        }
        expect({ label: c.label, ps, tsErr }).toEqual({ label: c.label, ps: tsErr ?? "", tsErr });
      } else {
        const ts = chainRefusal(c.chain, trustedAccounts(c.userSid)) ?? null;
        expect({ label: c.label, ps }).toEqual({ label: c.label, ps: ts });
      }
    }
  });
});
