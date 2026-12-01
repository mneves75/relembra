import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import type { ChainFolder } from "./windows-acl.js";

/**
 * Windows PowerShell uses .NET Framework: this overload supplies the descriptor to mkdir, and a
 * named mutex serialises the creators of one store, so two first opens both succeed.
 */
const PROGRAM = String.raw`
$ErrorActionPreference='Stop';$ProgressPreference='SilentlyContinue'
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
[void][Reflection.Assembly]::Load('System.Web.Extensions, Version=4.0.0.0, Culture=neutral, PublicKeyToken=31bf3856ad364e35')
$G_SER=[Web.Script.Serialization.JavaScriptSerializer]::new()
$G_ACS=[Security.AccessControl.AccessControlSections]
$G_SI=[Security.Principal.SecurityIdentifier]
$G_FA=[IO.FileAttributes]
$G_DIR=[IO.Directory];$G_FILE=[IO.File]
function F_H(){[hashtable]::new([StringComparer]::Ordinal)}
function F_S([string]$c){$h=F_H;foreach($k in $c.Split(',')){$h[$k]=$true};$h}
function F_RM([string]$s,[string]$p){[regex]::IsMatch($s,$p)}
$G_AL=F_H;foreach($p in 'AC=15-2-1,AN=5-7,AO=5-32-548,AU=5-11,BA=5-32-544,BG=5-32-546,BO=5-32-551,BU=5-32-545,CG=3-1,CO=3-0,ED=5-9,IU=5-4,LS=5-19,NO=5-32-556,NS=5-20,NU=5-2,OW=3-4,PS=5-10,PU=5-32-547,RC=5-12,RD=5-32-555,RU=5-32-554,SO=5-32-549,SU=5-6,SY=5-18,WD=1-0,WR=5-33'.Split(',')){$k,$v=$p.Split('=');$G_AL[$k]="S-1-$v"}
$G_RT=F_H;foreach($p in 'GA=10000000,GX=20000000,GW=40000000,GR=80000000,RC=20000,SD=10000,WD=40000,WO=80000,FA=1f01ff,FR=120089,FW=120116,FX=1200a0,KA=f003f,KR=20019,KW=20006,KX=20019,CC=1,DC=2,LC=4,SW=8,RP=10,WP=20,DT=40,LO=80,CR=100'.Split(',')){$k,$v=$p.Split('=');$G_RT[$k]=[int64]([Convert]::ToUInt32($v,16))}
$G_FL=F_S 'OI,CI,NP,IO,ID,SA,FA,TP,CR'
$G_AT=F_S 'A,XA,OA,ZA'
$G_DT=F_S 'D,XD,OD'
$G_CT=F_S 'XA,XD,ZA'
$G_NRE=[int64]4294967295 -bxor ([int64]0x1200a9 -bor ([int64]1 -shl 31) -bor [int64]0x20000000)
function F_TR([string]$u){
$t=F_H;foreach($k in @($u,'S-1-5-18','S-1-5-32-544','S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464','S-1-3-0')){$t[$k]=$true}
if(F_RM $u '\AS-1-5-21-[0-9-]+-500\z'){$t['LA']=$true}
$t
}
function F_PR([string]$r,[string]$x){
if(F_RM $r '\A0x[0-9a-fA-F]+\z'){$h=$r.Substring(2);if($h.Length -gt 8){$h=$h.Substring($h.Length-8)};return [int64]([Convert]::ToUInt32($h,16))}
if($r.Length -eq 0 -or ($r.Length%2) -ne 0){throw "unknown access rights: ($x)"}
$m=[int64]0;for($i=0;$i -lt $r.Length;$i+=2){$l=$r.Substring($i,2);if(-not $G_RT.ContainsKey($l)){throw "unknown access right $($l): ($x)"};$m=$m -bor $G_RT[$l]};$m
}
function F_PA([string]$x){
$f=$x.Split([char]';');$tp,$fl,$r,$og,$ig,$s,$_=@($f)+@('','','','','','')
$aw=$G_AT.ContainsKey($tp)
if(-not $aw -and -not $G_DT.ContainsKey($tp)){throw "unknown access entry type: ($x)"}
$c=if($f.Length -gt 6){[string]::Join(';',$f,6,$f.Length-6)}else{''}
$ok=if($G_CT.ContainsKey($tp)){($f.Length -eq 6) -or ($c.StartsWith('(') -and $c.EndsWith(')'))}else{$f.Length -eq 6}
if($f.Length -lt 6 -or -not $ok){throw "malformed access entry: ($x)"}
foreach($g in @($og,$ig)){if($g -cne '' -and -not (F_RM $g '\A[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}\z')){throw "malformed GUID in access entry: ($x)"}}
if(($fl.Length%2) -ne 0){throw "unknown access entry flags: ($x)"}
$io=$false;$ci=$false
for($i=0;$i -lt $fl.Length;$i+=2){$fg=$fl.Substring($i,2);if(-not $G_FL.ContainsKey($fg)){throw "unknown access entry flags: ($x)"};if($fg -ceq 'IO'){$io=$true}elseif($fg -ceq 'CI'){$ci=$true}}
if(-not (F_RM $s '\A(?:S-1-[0-9-]+|[A-Z]{2})\z')){throw "unknown SID in access entry: ($x)"}
if($G_AL.ContainsKey($s)){$s=$G_AL[$s]}
@{aw=$aw;io=$io;ci=$ci;m=F_PR $r $x;s=$s}
}
function F_PD([string]$sd){
$m=[regex]::Match($sd.Trim(),'(?s)\AD:((?:P|AI|AR|NO_ACCESS_CONTROL)*)(.*)\z')
if(-not $m.Success){throw "not an SDDL access list: $sd"}
$cf=$m.Groups[1].Value;$rs=$m.Groups[2].Value
if($cf.Contains('NO_ACCESS_CONTROL')){return @{a=$null}}
$ac=[Collections.Generic.List[object]]::new();$i=0
while($i -lt $rs.Length){
if($rs[$i] -cne '('){throw "unexpected text in access list: $($rs.Substring($i))"}
$d=0;$qu=$false;$e=$i
for(;$e -lt $rs.Length;$e++){$ch=$rs[$e];if($ch -ceq '"'){$qu=-not $qu}elseif($qu){continue}elseif($ch -ceq '('){$d++}elseif($ch -ceq ')'){$d--;if($d -eq 0){break}}}
if($d -ne 0 -or $qu){throw "unclosed entry in access list: $($rs.Substring($i))"}
$ac.Add((F_PA $rs.Substring($i+1,$e-$i-1)));$i=$e+1
}
@{a=$ac}
}
function F_LA($p,$s,$w){throw "$p lets another account ($s) $w"}
function F_CC($fl,[bool]$hl,[hashtable]$tr){
$o=[string]$fl.ownerSid;$p=$fl.path
if(-not (F_RM $o '\AS-1-[0-9]+(?:-[0-9]+)+\z') -or $o -ceq 'S-1-3-0'){throw "$p has an unverifiable owner"}
if(-not $tr.ContainsKey($o)){throw "$p is owned by another account ($o)"}
$pd=F_PD ([string]$fl.dacl)
if($null -eq $pd.a){if(-not $tr.ContainsKey('S-1-1-0')){F_LA $p 'S-1-1-0' 'rename, delete or re-permission it'};return}
foreach($a in $pd.a){
if(-not $a.aw -or $tr.ContainsKey($a.s)){continue}
$w=if($a.io){[int64]0}else{$a.m};$s=$a.s
if($w -band 0x100d0000){F_LA $p $s 'rename, delete or re-permission it'}
if($w -band 0x40000100){F_LA $p $s 'change its attributes or turn it into a reparse point'}
if($w -band 0x40){F_LA $p $s 'rename or delete the folders in it'}
if(-not $hl){continue}
if($w -band 0x4){F_LA $p $s 'create the store folder first'}
if($a.ci -and ($a.m -band $G_NRE)){F_LA $p $s 'open the new store folder before its ACL is set'}
if($w -band $G_NRE){F_LA $p $s 'write to it, and so turn it into a reparse point'}
}
}
function F_RF([string]$p){
$a=$G_FILE::GetAttributes($p)
if(($a -band $G_FA::ReparsePoint) -ne 0){throw "$p is a link or reparse point"}
if(($a -band $G_FA::Directory) -eq 0){throw "$p is not a directory"}
$acl=$G_DIR::GetAccessControl($p,($G_ACS::Owner -bor $G_ACS::Access))
$o=$acl.GetOwner($G_SI)
@{path=$p;ownerSid=if($null -ne $o){$o.Value}else{''};dacl=$acl.GetSecurityDescriptorSddlForm($G_ACS::Access)}
}
function F_TE([string]$p){$G_DIR::Exists($p) -or $G_FILE::Exists($p)}
function F_AR($a){@($a.GetAccessRules($true,$true,$G_SI))}
function F_CR($acl,[string]$w,[string[]]$ow){
$rs=F_AR $acl
if($ow -notcontains $acl.GetOwner($G_SI).Value -or $rs.Count -ne $G_QA.Count){throw "$w is not private"}
$sn=@{}
foreach($r in $rs){
$s=$r.IdentityReference.Value
if($G_QA -notcontains $s -or $sn.ContainsKey($s) -or $r.AccessControlType -ne 'Allow' -or [int]$r.FileSystemRights -ne 0x1f01ff){throw "$w has unexpected access rules"}
$sn[$s]=$true
}
$rs
}
function F_CF([string]$p,[bool]$md){
$f=F_RF $p;$acl=$G_DIR::GetAccessControl($p)
if(-not $acl.AreAccessRulesProtected){throw "$p was not created private"}
foreach($r in (F_CR $acl $p @($G_QO))){
if($r.IsInherited -or [int]$r.InheritanceFlags -ne 3 -or [int]$r.PropagationFlags -ne 0){throw "$p has unexpected access rules"}
}
if($md -and -not $f.dacl.StartsWith('D:PAI')){throw "$p did not take the auto-inherit model"}
}
function F_CFL([string]$p){
if(($G_FILE::GetAttributes($p) -band ($G_FA::ReparsePoint -bor $G_FA::Directory)) -ne 0){throw "$p is not a regular file"}
[void](F_CR ($G_FILE::GetAccessControl($p)) $p $G_QA)
}
function F_CL($lk){
$acl=$lk.GetAccessControl()
if($acl.GetOwner($G_SI).Value -ne $G_QO){throw 'the store creation lock is owned by another account'}
$rs=F_AR $acl;$msg='the store creation lock grants another account access'
if($rs.Count -ne $G_QA.Count){throw $msg}
foreach($r in $rs){if($G_QA -notcontains $r.IdentityReference.Value -or $r.AccessControlType -ne 'Allow' -or [int]$r.MutexRights -ne 0x1f0001){throw $msg}}
}
function F_DS([string]$s){$x=[Security.AccessControl.DirectorySecurity]::new();$x.SetSecurityDescriptorSddlForm($s);$x}
function F_NP($rq){
if($rq.paths.Count -eq 0){throw 'no store folder to create'}
foreach($p in $rq.paths){if(F_TE $p){throw "$p already exists; a new Windows store requires a new folder"}}
$cr=@();$fc=$false
try{
foreach($p in $rq.paths){
[void]$G_DIR::CreateDirectory($p,(F_DS $rq.sddl));$cr+=$p;F_CF $p $false
if(-not (F_RF $p).dacl.StartsWith('D:PAI')){$G_DIR::SetAccessControl($p,(F_DS $rq.sddl))}
F_CF $p $true
}
[void](F_RF ([IO.Path]::GetDirectoryName($rq.paths[0])))
foreach($sc in $rq.sidecars){if(F_TE $sc){throw "$sc exists without its store; no store is created beside it"}}
[IO.FileStream]::new($rq.store,[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::None).Dispose();$fc=$true
F_CFL $rq.store
}catch{
$fl=$_.Exception
if($fc){try{$G_FILE::Delete($rq.store)}catch{}}
for($i=$cr.Count-1;$i -ge 0;$i--){try{$G_DIR::Delete($cr[$i])}catch{}}
throw $fl
}
'created'
}
try{
$q=$G_SER.DeserializeObject([Console]::In.ReadToEnd());$m=$q.mode
if($m -eq 'read'){
$res=@(foreach($p in $q.paths){F_RF $p});[Console]::Write($G_SER.Serialize([object[]]$res))
}elseif($m -eq 'check-chain'){
$res=@(foreach($it in $q.cases){$tr=F_TR ([string]$it.userSid);$rf=$null;try{$c=$it.chain.Count;for($i=0;$i -lt $c;$i++){F_CC $it.chain[$i] ([bool]$it.chain[$i].holdsStoreFolder) $tr}}catch{$rf=$_.Exception.Message};$rf})
[Console]::Write($G_SER.Serialize([object[]]$res))
}elseif($m -eq 'create' -or $m -eq 'create-checked'){
$G_QA=$q.accounts;$G_QO=$q.ownerSid
if($q.lockName -notmatch '^Global\\relembra-[0-9a-f]{64}$'){throw 'invalid store creation lock name'}
$ls=[Security.AccessControl.MutexSecurity]::new();$ls.SetSecurityDescriptorSddlForm($q.lockSddl)
$cn=$false;$lk=[Threading.Mutex]::new($false,$q.lockName,[ref]$cn,$ls);$hd=$false
try{
F_CL $lk
try{$hd=$lk.WaitOne(10000)}catch [Threading.AbandonedMutexException]{$hd=$true}
if(-not $hd){throw 'another process is still creating the store folder'}
if($m -eq 'create-checked'){
$tr=F_TR $G_QO;$ec=$q.existing.Count
for($i=0;$i -lt $ec;$i++){$ac=F_RF $q.existing[$i];F_CC $ac ($i -eq ($ec-1)) $tr}
}
if(F_TE $q.store){
F_CFL $q.store;F_CF $q.folder $true;$res='exists'
}else{
if($m -eq 'create'){
foreach($ex in $q.chain){$ac=F_RF $ex.path;if($ac.ownerSid -ne $ex.ownerSid -or $ac.dacl -cne $ex.dacl){throw 'the store folder ancestry changed during verification'}}
}
$res=F_NP $q
}
}finally{if($hd){$lk.ReleaseMutex()};$lk.Dispose()}
[Console]::Write($G_SER.Serialize($res))
}else{throw 'unknown security operation'}
}catch{
[Console]::Error.WriteLine($_.Exception.Message);exit 1
}
`;

/** Strips indentation, blank lines, and `#` comment lines so `-EncodedCommand` stays well below CreateProcessW's 32,767-char cap. */
export function compactProgram(source: string): string {
  return source
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"))
    .join("\n");
}

const ENCODED_PROGRAM = Buffer.from(compactProgram(PROGRAM), "utf16le").toString("base64");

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
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", ENCODED_PROGRAM],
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

export { ENCODED_PROGRAM as WINDOWS_SECURITY_ENCODED_PROGRAM, PROGRAM as WINDOWS_SECURITY_PROGRAM };
