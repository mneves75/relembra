import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import type { ChainFolder } from "./windows-acl.js";

/**
 * Windows PowerShell uses .NET Framework: this overload supplies the descriptor to mkdir, and a
 * named mutex serialises the creators of one store, so two first opens both succeed.
 */
const PROGRAM = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
[void][Reflection.Assembly]::Load('System.Web.Extensions, Version=4.0.0.0, Culture=neutral, PublicKeyToken=31bf3856ad364e35')
$serializer = [System.Web.Script.Serialization.JavaScriptSerializer]::new()
$ALIASES = [hashtable]::new([StringComparer]::Ordinal)
$ALIASES['AC'] = 'S-1-15-2-1'
$ALIASES['AN'] = 'S-1-5-7'
$ALIASES['AO'] = 'S-1-5-32-548'
$ALIASES['AU'] = 'S-1-5-11'
$ALIASES['BA'] = 'S-1-5-32-544'
$ALIASES['BG'] = 'S-1-5-32-546'
$ALIASES['BO'] = 'S-1-5-32-551'
$ALIASES['BU'] = 'S-1-5-32-545'
$ALIASES['CG'] = 'S-1-3-1'
$ALIASES['CO'] = 'S-1-3-0'
$ALIASES['ED'] = 'S-1-5-9'
$ALIASES['IU'] = 'S-1-5-4'
$ALIASES['LS'] = 'S-1-5-19'
$ALIASES['NO'] = 'S-1-5-32-556'
$ALIASES['NS'] = 'S-1-5-20'
$ALIASES['NU'] = 'S-1-5-2'
$ALIASES['OW'] = 'S-1-3-4'
$ALIASES['PS'] = 'S-1-5-10'
$ALIASES['PU'] = 'S-1-5-32-547'
$ALIASES['RC'] = 'S-1-5-12'
$ALIASES['RD'] = 'S-1-5-32-555'
$ALIASES['RU'] = 'S-1-5-32-554'
$ALIASES['SO'] = 'S-1-5-32-549'
$ALIASES['SU'] = 'S-1-5-6'
$ALIASES['SY'] = 'S-1-5-18'
$ALIASES['WD'] = 'S-1-1-0'
$ALIASES['WR'] = 'S-1-5-33'

$RIGHTS = [hashtable]::new([StringComparer]::Ordinal)
$RIGHTS['GA'] = [int64]0x10000000
$RIGHTS['GX'] = [int64]0x20000000
$RIGHTS['GW'] = [int64]0x40000000
$RIGHTS['GR'] = ([int64]1 -shl 31)
$RIGHTS['RC'] = [int64]0x20000
$RIGHTS['SD'] = [int64]0x10000
$RIGHTS['WD'] = [int64]0x40000
$RIGHTS['WO'] = [int64]0x80000
$RIGHTS['FA'] = [int64]0x1f01ff
$RIGHTS['FR'] = [int64]0x120089
$RIGHTS['FW'] = [int64]0x120116
$RIGHTS['FX'] = [int64]0x1200a0
$RIGHTS['KA'] = [int64]0xf003f
$RIGHTS['KR'] = [int64]0x20019
$RIGHTS['KW'] = [int64]0x20006
$RIGHTS['KX'] = [int64]0x20019
$RIGHTS['CC'] = [int64]0x1
$RIGHTS['DC'] = [int64]0x2
$RIGHTS['LC'] = [int64]0x4
$RIGHTS['SW'] = [int64]0x8
$RIGHTS['RP'] = [int64]0x10
$RIGHTS['WP'] = [int64]0x20
$RIGHTS['DT'] = [int64]0x40
$RIGHTS['LO'] = [int64]0x80
$RIGHTS['CR'] = [int64]0x100

$FLAGS = [hashtable]::new([StringComparer]::Ordinal)
foreach ($f in @('OI', 'CI', 'NP', 'IO', 'ID', 'SA', 'FA', 'TP', 'CR')) { $FLAGS[$f] = $true }
$ALLOW_TYPES = [hashtable]::new([StringComparer]::Ordinal)
foreach ($t in @('A', 'XA', 'OA', 'ZA')) { $ALLOW_TYPES[$t] = $true }
$DENY_TYPES = [hashtable]::new([StringComparer]::Ordinal)
foreach ($t in @('D', 'XD', 'OD')) { $DENY_TYPES[$t] = $true }
$CALLBACK_TYPES = [hashtable]::new([StringComparer]::Ordinal)
foreach ($t in @('XA', 'XD', 'ZA')) { $CALLBACK_TYPES[$t] = $true }

$WRITE_ATTRIBUTES = [int64]0x100
$DELETE = [int64]0x10000
$WRITE_DAC = [int64]0x40000
$WRITE_OWNER = [int64]0x80000
$DELETE_CHILD = [int64]0x40
$ADD_SUBDIRECTORY = [int64]0x4
$GENERIC_ALL = [int64]0x10000000
$GENERIC_WRITE = [int64]0x40000000
$READ_EXECUTE = [int64]0x1200a9 -bor ([int64]1 -shl 31) -bor [int64]0x20000000
$NOT_READ_EXECUTE = [int64]4294967295 -bxor $READ_EXECUTE

function New-TrustedSet([string] $userSid) {
  $trusted = [hashtable]::new([StringComparer]::Ordinal)
  $trusted[$userSid] = $true
  $trusted['S-1-5-18'] = $true
  $trusted['S-1-5-32-544'] = $true
  $trusted['S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464'] = $true
  $trusted['S-1-3-0'] = $true
  if ([regex]::IsMatch($userSid, '\AS-1-5-21-[0-9-]+-500\z')) { $trusted['LA'] = $true }
  $trusted
}
function Parse-Rights([string] $rights, [string] $text) {
  if ([regex]::IsMatch($rights, '\A0x[0-9a-fA-F]+\z')) {
    $hex = $rights.Substring(2)
    if ($hex.Length -gt 8) { $hex = $hex.Substring($hex.Length - 8) }
    return [int64]([Convert]::ToUInt32($hex, 16))
  }
  if ($rights.Length -eq 0 -or ($rights.Length % 2) -ne 0) {
    throw "unknown access rights: ($text)"
  }
  $mask = [int64]0
  for ($i = 0; $i -lt $rights.Length; $i += 2) {
    $letter = $rights.Substring($i, 2)
    if (-not $RIGHTS.ContainsKey($letter)) {
      throw "unknown access right $($letter): ($text)"
    }
    $mask = $mask -bor $RIGHTS[$letter]
  }
  $mask
}
function Parse-Ace([string] $text) {
  $fields = $text.Split([char]';')
  $type = if ($fields.Length -gt 0) { $fields[0] } else { '' }
  $flags = if ($fields.Length -gt 1) { $fields[1] } else { '' }
  $rights = if ($fields.Length -gt 2) { $fields[2] } else { '' }
  $objectGuid = if ($fields.Length -gt 3) { $fields[3] } else { '' }
  $inheritGuid = if ($fields.Length -gt 4) { $fields[4] } else { '' }
  $sid = if ($fields.Length -gt 5) { $fields[5] } else { '' }
  $allow = $ALLOW_TYPES.ContainsKey($type)
  if (-not $allow -and -not $DENY_TYPES.ContainsKey($type)) {
    throw "unknown access entry type: ($text)"
  }
  $condition = if ($fields.Length -gt 6) { [string]::Join(';', $fields, 6, $fields.Length - 6) } else { '' }
  $conditionOk = if ($CALLBACK_TYPES.ContainsKey($type)) {
    ($fields.Length -eq 6) -or ($condition.StartsWith('(') -and $condition.EndsWith(')'))
  } else {
    $fields.Length -eq 6
  }
  if ($fields.Length -lt 6 -or -not $conditionOk) {
    throw "malformed access entry: ($text)"
  }
  foreach ($guid in @($objectGuid, $inheritGuid)) {
    if ($guid -cne '' -and -not [regex]::IsMatch($guid, '\A[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}\z')) {
      throw "malformed GUID in access entry: ($text)"
    }
  }
  if (($flags.Length % 2) -ne 0) { throw "unknown access entry flags: ($text)" }
  $inheritOnly = $false
  $containerInherit = $false
  for ($i = 0; $i -lt $flags.Length; $i += 2) {
    $flag = $flags.Substring($i, 2)
    if (-not $FLAGS.ContainsKey($flag)) { throw "unknown access entry flags: ($text)" }
    if ($flag -ceq 'IO') { $inheritOnly = $true }
    elseif ($flag -ceq 'CI') { $containerInherit = $true }
  }
  if (-not [regex]::IsMatch($sid, '\A(?:S-1-[0-9-]+|[A-Z]{2})\z')) {
    throw "unknown SID in access entry: ($text)"
  }
  if ($ALIASES.ContainsKey($sid)) { $sid = $ALIASES[$sid] }
  @{
    allow = $allow
    inheritOnly = $inheritOnly
    containerInherit = $containerInherit
    mask = Parse-Rights $rights $text
    sid = $sid
  }
}
function Parse-Dacl([string] $sddl) {
  $match = [regex]::Match($sddl.Trim(), '(?s)\AD:((?:P|AI|AR|NO_ACCESS_CONTROL)*)(.*)\z')
  if (-not $match.Success) { throw "not an SDDL access list: $sddl" }
  $controlFlags = $match.Groups[1].Value
  $rest = $match.Groups[2].Value
  if ($controlFlags.Contains('NO_ACCESS_CONTROL')) {
    return @{ isNull = $true; aces = $null }
  }
  $aces = [System.Collections.Generic.List[object]]::new()
  $index = 0
  while ($index -lt $rest.Length) {
    if ($rest[$index] -cne '(') {
      throw "unexpected text in access list: $($rest.Substring($index))"
    }
    $depth = 0
    $quoted = $false
    $end = $index
    for (; $end -lt $rest.Length; $end++) {
      $char = $rest[$end]
      if ($char -ceq '"') { $quoted = -not $quoted }
      elseif ($quoted) { continue }
      elseif ($char -ceq '(') { $depth++ }
      elseif ($char -ceq ')') {
        $depth--
        if ($depth -eq 0) { break }
      }
    }
    if ($depth -ne 0 -or $quoted) {
      throw "unclosed entry in access list: $($rest.Substring($index))"
    }
    $aces.Add((Parse-Ace $rest.Substring($index + 1, $end - $index - 1)))
    $index = $end + 1
  }
  @{ isNull = $false; aces = $aces }
}
function Confirm-ChainFolder($folder, [bool] $holdsStoreFolder, [hashtable] $trusted) {
  $ownerSid = [string]$folder.ownerSid
  if (-not [regex]::IsMatch($ownerSid, '\AS-1-[0-9]+(?:-[0-9]+)+\z') -or $ownerSid -ceq 'S-1-3-0') {
    throw "$($folder.path) has an unverifiable owner"
  }
  if (-not $trusted.ContainsKey($ownerSid)) {
    throw "$($folder.path) is owned by another account ($ownerSid)"
  }
  $parsed = Parse-Dacl ([string]$folder.dacl)
  $aces = if ($parsed.isNull) {
    @(@{ allow = $true; inheritOnly = $false; containerInherit = $true; mask = [int64]0x1f01ff; sid = 'S-1-1-0' })
  } else {
    $parsed.aces
  }
  foreach ($ace in $aces) {
    if (-not $ace.allow -or $trusted.ContainsKey($ace.sid)) { continue }
    $own = if ($ace.inheritOnly) { [int64]0 } else { $ace.mask }
    if (($own -band ($DELETE -bor $WRITE_DAC -bor $WRITE_OWNER -bor $GENERIC_ALL)) -ne 0) {
      throw "$($folder.path) lets another account ($($ace.sid)) rename, delete or re-permission it"
    }
    if (($own -band ($WRITE_ATTRIBUTES -bor $GENERIC_WRITE)) -ne 0) {
      throw "$($folder.path) lets another account ($($ace.sid)) change its attributes or turn it into a reparse point"
    }
    if (($own -band $DELETE_CHILD) -ne 0) {
      throw "$($folder.path) lets another account ($($ace.sid)) rename or delete the folders in it"
    }
    if (-not $holdsStoreFolder) { continue }
    if (($own -band $ADD_SUBDIRECTORY) -ne 0) {
      throw "$($folder.path) lets another account ($($ace.sid)) create the store folder first"
    }
    if ($ace.containerInherit -and (($ace.mask -band $NOT_READ_EXECUTE) -ne 0)) {
      throw "$($folder.path) lets another account ($($ace.sid)) open the new store folder before its ACL is set"
    }
    if (($own -band $NOT_READ_EXECUTE) -ne 0) {
      throw "$($folder.path) lets another account ($($ace.sid)) write to it, and so turn it into a reparse point"
    }
  }
}
function Read-Folder([string] $path) {
  $attributes = [IO.File]::GetAttributes($path)
  if (($attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw "$path is a link or reparse point" }
  if (($attributes -band [IO.FileAttributes]::Directory) -eq 0) { throw "$path is not a directory" }
  $sections = [Security.AccessControl.AccessControlSections]::Owner -bor [Security.AccessControl.AccessControlSections]::Access
  $acl = [IO.Directory]::GetAccessControl($path, $sections)
  $owner = $acl.GetOwner([Security.Principal.SecurityIdentifier])
  @{
    path = $path
    ownerSid = if ($null -ne $owner) { $owner.Value } else { '' }
    dacl = $acl.GetSecurityDescriptorSddlForm([Security.AccessControl.AccessControlSections]::Access)
  }
}
function Test-Entry([string] $path) {
  [IO.Directory]::Exists($path) -or [IO.File]::Exists($path)
}
# Exactly one full-control allow per account, nothing else: a folder's own entries, a file's
# inherited ones. A folder is owned by the user, whose SID its descriptor names; a file by the
# token's default owner, which is Administrators for an administrator, so any of the accounts.
function Confirm-Rules($acl, [string] $what, [string[]] $owners) {
  $rules = @($acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))
  if ($owners -notcontains $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -or $rules.Count -ne $request.accounts.Count) {
    throw "$what is not private"
  }
  $seen = @{}
  foreach ($rule in $rules) {
    $sid = $rule.IdentityReference.Value
    if ($request.accounts -notcontains $sid -or $seen.ContainsKey($sid) -or
        $rule.AccessControlType -ne 'Allow' -or
        $rule.FileSystemRights -ne [Security.AccessControl.FileSystemRights]::FullControl) {
      throw "$what has unexpected access rules"
    }
    $seen[$sid] = $true
  }
  $rules
}
# With $model, the folder must also carry the auto-inherit model (AI), under which the files made
# in it carry its grants as inherited entries.
function Confirm-Folder([string] $path, [bool] $model) {
  $folder = Read-Folder $path
  $acl = [IO.Directory]::GetAccessControl($path)
  if (-not $acl.AreAccessRulesProtected) { throw "$path was not created private" }
  foreach ($rule in (Confirm-Rules $acl $path @($request.ownerSid))) {
    if ($rule.IsInherited -or
        $rule.InheritanceFlags -ne ([Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [Security.AccessControl.InheritanceFlags]::ObjectInherit) -or
        $rule.PropagationFlags -ne [Security.AccessControl.PropagationFlags]::None) {
      throw "$path has unexpected access rules"
    }
  }
  if ($model -and -not $folder.dacl.StartsWith('D:PAI')) { throw "$path did not take the auto-inherit model" }
}
function Confirm-File([string] $path) {
  $attributes = [IO.File]::GetAttributes($path)
  if (($attributes -band ([IO.FileAttributes]::ReparsePoint -bor [IO.FileAttributes]::Directory)) -ne 0) { throw "$path is not a regular file" }
  [void](Confirm-Rules ([IO.File]::GetAccessControl($path)) $path $request.accounts)
}
# The lock is ours only when its owner and every grant are: a squatted name is refused, never
# re-permissioned.
function Confirm-Lock($lock) {
  $acl = $lock.GetAccessControl()
  if ($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $request.ownerSid) { throw 'the store creation lock is owned by another account' }
  $rules = @($acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))
  if ($rules.Count -ne $request.accounts.Count) { throw 'the store creation lock grants another account access' }
  foreach ($rule in $rules) {
    if ($request.accounts -notcontains $rule.IdentityReference.Value -or $rule.AccessControlType -ne 'Allow' -or
        $rule.MutexRights -ne [System.Security.AccessControl.MutexRights]::FullControl) {
      throw 'the store creation lock grants another account access'
    }
  }
}
function New-PrivateStore($request) {
  if ($request.paths.Count -eq 0) { throw 'no store folder to create' }
  foreach ($path in $request.paths) {
    if (Test-Entry $path) { throw "$path already exists; a new Windows store requires a new folder" }
  }
  # What this run made is removed when a later step fails, so a retry finds the leaf absent;
  # nothing that existed before is ever removed.
  $created = @()
  $fileCreated = $false
  try {
    foreach ($path in $request.paths) {
      # A fresh descriptor per call: Persist clears what a reused one would apply again.
      $security = [Security.AccessControl.DirectorySecurity]::new()
      $security.SetSecurityDescriptorSddlForm($request.sddl)
      [void][IO.Directory]::CreateDirectory($path, $security)
      $created += $path
      Confirm-Folder $path $false
      # Files made in the folder carry its grants as inherited entries only under the
      # auto-inherit model (AI). Creation may hand the kernel a descriptor without it; setting
      # the same descriptor again goes through SetNamedSecurityInfo, which adopts the model.
      if (-not (Read-Folder $path).dacl.StartsWith('D:PAI')) {
        $again = [Security.AccessControl.DirectorySecurity]::new()
        $again.SetSecurityDescriptorSddlForm($request.sddl)
        [IO.Directory]::SetAccessControl($path, $again)
      }
      Confirm-Folder $path $true
    }
    # The deepest existing ancestor was empty until the first folder was made in it: had it
    # become a junction after the re-read above, the folders now lie elsewhere. Read-Folder
    # refuses a reparse point; once it holds a folder it can no longer become one.
    [void](Read-Folder ([IO.Path]::GetDirectoryName($request.paths[0])))
    foreach ($sidecar in $request.sidecars) {
      if (Test-Entry $sidecar) { throw "$sidecar exists without its store; no store is created beside it" }
    }
    [IO.FileStream]::new($request.store, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None).Dispose()
    $fileCreated = $true
    Confirm-File $request.store
  } catch {
    $failure = $_.Exception
    if ($fileCreated) { try { [IO.File]::Delete($request.store) } catch { } }
    for ($i = $created.Count - 1; $i -ge 0; $i--) { try { [IO.Directory]::Delete($created[$i]) } catch { } }
    throw $failure
  }
  'created'
}
try {
  $request = $serializer.DeserializeObject([Console]::In.ReadToEnd())
  if ($request.mode -eq 'read') {
    $result = @(foreach ($path in $request.paths) { Read-Folder $path })
    [Console]::Write($serializer.Serialize([object[]]$result))
  } elseif ($request.mode -eq 'check-chain') {
    $results = @(foreach ($item in $request.cases) {
      $trusted = New-TrustedSet ([string]$item.userSid)
      $refusal = $null
      try {
        $count = $item.chain.Count
        for ($i = 0; $i -lt $count; $i++) {
          Confirm-ChainFolder $item.chain[$i] ([bool]$item.chain[$i].holdsStoreFolder) $trusted
        }
      } catch {
        $refusal = $_.Exception.Message
      }
      $refusal
    })
    [Console]::Write($serializer.Serialize([object[]]$results))
  } elseif ($request.mode -eq 'create' -or $request.mode -eq 'create-checked') {
    if ($request.lockName -notmatch '^Global\\relembra-[0-9a-f]{64}$') { throw 'invalid store creation lock name' }
    $lockSecurity = [System.Security.AccessControl.MutexSecurity]::new()
    $lockSecurity.SetSecurityDescriptorSddlForm($request.lockSddl)
    $createdNew = $false
    $lock = [System.Threading.Mutex]::new($false, $request.lockName, [ref] $createdNew, $lockSecurity)
    $held = $false
    try {
      Confirm-Lock $lock
      try { $held = $lock.WaitOne(10000) } catch [System.Threading.AbandonedMutexException] { $held = $true }
      if (-not $held) { throw 'another process is still creating the store folder' }
      if (Test-Entry $request.store) {
        # Another creator finished under this lock: its folder must be exactly what this one would
        # have made, model included. An abandoned lock never adopts an unfinished folder: the
        # store is absent then.
        Confirm-File $request.store
        Confirm-Folder $request.folder $true
        $result = 'exists'
      } else {
        if ($request.mode -eq 'create') {
          foreach ($expected in $request.chain) {
            $actual = Read-Folder $expected.path
            if ($actual.ownerSid -ne $expected.ownerSid -or $actual.dacl -cne $expected.dacl) {
              throw 'the store folder ancestry changed during verification'
            }
          }
        } else {
          $trusted = New-TrustedSet $request.ownerSid
          $existingCount = $request.existing.Count
          for ($i = 0; $i -lt $existingCount; $i++) {
            $actual = Read-Folder $request.existing[$i]
            Confirm-ChainFolder $actual ($i -eq ($existingCount - 1)) $trusted
          }
        }
        $result = New-PrivateStore $request
      }
    } finally {
      if ($held) { $lock.ReleaseMutex() }
      $lock.Dispose()
    }
    [Console]::Write($serializer.Serialize($result))
  } else { throw 'unknown security operation' }
} catch {
  [Console]::Error.WriteLine($_.Exception.Message)
  exit 1
}
`;

/**
 * The request as pure-ASCII JSON: Windows PowerShell decodes stdin with the console's code page,
 * not UTF-8, so every non-ASCII code unit travels as a `\uXXXX` escape, which JavaScriptSerializer
 * decodes. A path such as `C:\Users\João` then arrives intact whatever the code page.
 */
export function requestJson(request: unknown): string {
  return JSON.stringify(request).replace(
    /[\u0080-\uffff]/g,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

function run(executable: string, request: unknown): unknown {
  const child = spawnSync(
    executable,
    [
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-EncodedCommand",
      Buffer.from(PROGRAM, "utf16le").toString("base64"),
    ],
    {
      input: requestJson(request),
      encoding: "utf8",
      shell: false,
      windowsHide: true,
      timeout: 30_000,
    },
  );
  if (child.error !== undefined || child.status !== 0) {
    throw new Error(
      `Windows store security failed: ${child.error?.message ?? child.stderr.trim()}; no store is created`,
    );
  }
  try {
    return JSON.parse(child.stdout.replace(/^﻿/, ""));
  } catch (cause) {
    throw new Error("Windows store security returned invalid JSON; no store is created", { cause });
  }
}

/** No Get-Acl provider, compiled helper, or temporary file participates in these reads. */
export function readWindowsChain(executable: string, paths: readonly string[]): ChainFolder[] {
  const result = run(executable, { mode: "read", paths });
  if (!Array.isArray(result) || result.length !== paths.length) {
    throw new Error("Windows store security did not return the complete folder chain");
  }
  return result.map((value: unknown, index): ChainFolder => {
    if (
      typeof value !== "object" ||
      value === null ||
      !("path" in value) ||
      typeof value.path !== "string" ||
      value.path !== paths[index] ||
      !("ownerSid" in value) ||
      typeof value.ownerSid !== "string" ||
      !("dacl" in value) ||
      typeof value.dacl !== "string"
    ) {
      throw new Error("Windows store security returned an invalid folder descriptor");
    }
    return {
      path: value.path,
      ownerSid: value.ownerSid,
      dacl: value.dacl,
      holdsStoreFolder: index === paths.length - 1,
    };
  });
}

/**
 * The name of the mutex that serialises the creators of one store: one per account and store
 * folder, compared as Windows compares paths, without case. A long and a short (8.3) spelling
 * of one folder take two names, so two such creators refuse each other, never both create.
 */
export function storeLockName(ownerSid: string, folder: string): string {
  const digest = createHash("sha256").update(`${ownerSid}\n${folder.toLowerCase()}`).digest("hex");
  return `Global\\relembra-${digest}`;
}

/** The mutex's own descriptor: full control (0x1f0001) for the accounts, nothing else. */
export function storeLockSddl(ownerSid: string, accounts: readonly string[]): string {
  return `O:${ownerSid}D:P${accounts.map((sid) => `(A;;0x1f0001;;;${sid})`).join("")}`;
}

/**
 * The store folder's descriptor: protected, so nothing is inherited into it, and auto-inherited
 * (`AI`), so what is made in it carries its grants as inherited entries, as a folder set with
 * icacls does. Without `AI` Windows copies the grants into new files unmarked.
 */
export function storeFolderSddl(ownerSid: string, accounts: readonly string[]): string {
  return `O:${ownerSid}D:PAI${accounts.map((sid) => `(A;OICI;FA;;;${sid})`).join("")}`;
}

function runStoreCreation(
  executable: string,
  store: string,
  folder: string,
  paths: readonly string[],
  ownerSid: string,
  accounts: readonly string[],
  modeRequest:
    | { mode: "create"; chain: readonly ChainFolder[] }
    | { mode: "create-checked"; existing: readonly string[] },
): "created" | "exists" {
  const result = run(executable, {
    ...modeRequest,
    store,
    folder,
    paths,
    sidecars: [`${store}-wal`, `${store}-shm`, `${store}-journal`],
    ownerSid,
    accounts,
    sddl: storeFolderSddl(ownerSid, accounts),
    lockName: storeLockName(ownerSid, folder),
    lockSddl: storeLockSddl(ownerSid, accounts),
  });
  if (result !== "created" && result !== "exists") {
    throw new Error("Windows store security did not confirm private store creation");
  }
  return result;
}

/**
 * Creates the absent folders with protected inheritable grants before they become visible, then
 * the empty store file in the last, all under the store's lock. Returns `exists` when another
 * creator finished the same store under that lock meanwhile.
 */
export function createStoreUnderLock(
  executable: string,
  store: string,
  folder: string,
  paths: readonly string[],
  chain: readonly ChainFolder[],
  ownerSid: string,
  accounts: readonly string[],
): "created" | "exists" {
  return runStoreCreation(executable, store, folder, paths, ownerSid, accounts, {
    mode: "create",
    chain,
  });
}

/**
 * Reads and verifies the existing ancestry, creates the absent folders with protected inheritable
 * grants, and creates the empty store file in one PowerShell process under the store's lock.
 * Returns `exists` when another creator finished the same store under that lock meanwhile.
 */
export function createCheckedWindowsStore(
  executable: string,
  store: string,
  folder: string,
  paths: readonly string[],
  existing: readonly string[],
  ownerSid: string,
  accounts: readonly string[],
): "created" | "exists" {
  return runStoreCreation(executable, store, folder, paths, ownerSid, accounts, {
    mode: "create-checked",
    existing,
  });
}

export interface WindowsChainCheckCase {
  readonly userSid: string;
  readonly chain: readonly ChainFolder[];
}

/**
 * Evaluates PowerShell's ancestor chain rules against synthetic descriptors for parity testing
 * against `chainRefusal`.
 */
export function checkWindowsChains(
  executable: string,
  cases: readonly WindowsChainCheckCase[],
): (string | null)[] {
  const result = run(executable, { mode: "check-chain", cases });
  if (
    !Array.isArray(result) ||
    result.length !== cases.length ||
    result.some((entry) => entry !== null && typeof entry !== "string")
  ) {
    throw new Error("Windows store security returned an invalid chain check result");
  }
  return result as (string | null)[];
}

export { PROGRAM as WINDOWS_SECURITY_PROGRAM };
