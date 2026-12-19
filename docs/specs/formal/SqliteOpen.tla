---------------------------- MODULE SqliteOpen ----------------------------
(***************************************************************************)
(* M3: opening a SQLite store (src/sqlite/database.ts openDatabase, with  *)
(* readOnlySchemaVersion, switchToWalVerified, closeKeepingWal; and       *)
(* src/sqlite/migrations.ts migrate) while other processes use the file.  *)
(*                                                                         *)
(* Versions are abstract: Old < Cur < New. Cur is this relembra's latest  *)
(* migration (MIGRATIONS.length), New is a newer relembra's. Our         *)
(* processes run openDatabase; one newer process N may open the file,     *)
(* migrate it to New, and then crash (its WAL frames stay) or close.      *)
(*                                                                         *)
(* SQLite facts the model relies on: the last connection to close a WAL   *)
(* file checkpoints the WAL into the main file and deletes the WAL; a     *)
(* read-only connection with a read-only -shm counts as a connection and  *)
(* never checkpoints; BEGIN IMMEDIATE waits for the write lock up to the *)
(* busy timeout and then fails with SQLITE_BUSY.                          *)
(*                                                                         *)
(* The property the code and test/sqlite-crash.test.ts state: this       *)
(* relembra never changes a file that holds a newer schema (no           *)
(* checkpoint, no mode switch, no migration commit) when it refuses it or *)
(* fails to open it.                                                      *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets

CONSTANTS
  Procs,          \* our relembra processes
  GuardWrites, GuardClose,
  FixedFailClose  \* TRUE: a failed open closes keeping the WAL (the fix), except after
                  \* a failed owner-only check

Old == 1
Cur == 2
New == 3
N == "newer"

VARIABLES
  ver,      \* the committed schema version (main file plus WAL)
  mainVer,  \* the version the main file alone holds (before checkpointing)
  mode,     \* "rollback" or "wal"
  conns,    \* processes holding an open connection
  lock,     \* the write lock holder, or "none"
  pc,       \* our processes' steps
  nState,   \* the newer process: "idle", "open", "migrating", "crashed", "closed"
  loose,    \* the files fail checkOwnerOnly (mode, owner or type)
  commits,  \* ghost: migration commits by our processes
  touched,  \* ghost: a refused or failed open of ours changed a file at version New
  touchedByOpen \* ghost: an open store wrote or checkpointed a newer file

vars == <<ver, mainVer, mode, conns, lock, pc, nState, loose, commits, touched, touchedByOpen>>

Init ==
  /\ \/ ver \in {Old, Cur} /\ mainVer = ver
     \/ ver = New /\ mainVer \in {Cur, New}   \* a newer writer crashed, or closed cleanly
  /\ mode \in {"rollback", "wal"}
  /\ (mainVer # ver) => mode = "wal"         \* uncheckpointed frames live in a WAL
  /\ conns = {} /\ lock = "none"
  /\ pc = [p \in Procs |-> "probe"]
  /\ loose \in BOOLEAN
  \* Assumption: no relembra writes files that fail the owner-only check, so a newer
  \* schema is only ever found in files that pass it.
  /\ loose => ver < New
  /\ nState = IF ver = New THEN "crashed" ELSE "idle"
  /\ commits = 0 /\ touched = FALSE /\ touchedByOpen = FALSE

Go(p, s) == pc' = [pc EXCEPT ![p] = s]

(* A connection closes. The last one on a WAL file checkpoints it into the main file. *)
CloseNormally(p) ==
  /\ conns' = conns \ {p}
  /\ IF conns' = {} /\ mode = "wal"
       THEN /\ mainVer' = ver
            /\ touched' = (touched \/ (p \in Procs /\ ver = New /\ mainVer # ver))
       ELSE UNCHANGED <<mainVer, touched>>

(* closeKeepingWal: a read-only holder keeps the WAL open while `p` closes, then closes *)
(* without checkpointing. With no WAL there is no holder, and the close is a plain one, *)
(* which on a rollback-journal file changes nothing.                                  *)
CloseKeepingWal(p) ==
  /\ conns' = conns \ {p}
  /\ UNCHANGED <<mainVer, touched>>

-----------------------------------------------------------------------------
(* readOnlySchemaVersion: no connection that can change the file. A lock-free read *)
(* may see the main file without the WAL (an older version than committed).         *)
Probe(p) ==
  /\ pc[p] = "probe"
  /\ \E seen \in {ver, mainVer} :
       Go(p, IF seen > Cur THEN "refused" ELSE "switch")
  /\ UNCHANGED <<ver, mainVer, mode, conns, lock, nState, loose, commits, touched, touchedByOpen>>

(* switchToWalVerified, only when the header says rollback: under one exclusive lock, *)
(* read the version, refuse a newer one, else switch to WAL.                         *)
SwitchVerified(p) ==
  /\ pc[p] = "switch"
  /\ IF mode = "wal"
       THEN Go(p, "open") /\ UNCHANGED <<mode, lock>>
       ELSE \/ /\ lock = "none"
               /\ IF ver > Cur
                    THEN Go(p, "refused") /\ UNCHANGED mode
                    ELSE Go(p, "open") /\ mode' = "wal"
               /\ UNCHANGED lock
            \/ /\ lock # "none"                \* StoreBusyError; no handle stayed open
               /\ Go(p, "failed") /\ UNCHANGED <<mode, lock>>
  /\ UNCHANGED <<ver, mainVer, conns, nState, loose, commits, touched, touchedByOpen>>

(* The write-capable connection opens and checks the version, without a lock. *)
OpenAndCheck(p) ==
  /\ pc[p] = "open"
  /\ conns' = conns \cup {p}
  /\ Go(p, IF ver > Cur THEN "refuseKeep" ELSE "pragmas")
  /\ UNCHANGED <<ver, mainVer, mode, lock, nState, loose, commits, touched, touchedByOpen>>

(* switchToWal, synchronous and secure_delete may fail (busy, an old SQLite). *)
Pragmas(p) ==
  /\ pc[p] = "pragmas"
  /\ \/ Go(p, "migrate")
     \/ Go(p, "failClose")
  /\ UNCHANGED <<ver, mainVer, mode, conns, lock, nState, loose, commits, touched, touchedByOpen>>

(* migrate(): nothing to do at Cur; else BEGIN IMMEDIATE, which waits or times out. *)
MigrateBegin(p) ==
  /\ pc[p] = "migrate"
  /\ IF ver = Cur
       THEN Go(p, "checks") /\ UNCHANGED lock
       ELSE IF ver > Cur
         THEN Go(p, "refuseKeep") /\ UNCHANGED lock     \* checkedVersion throws first
         ELSE \/ lock = "none" /\ lock' = p /\ Go(p, "migrating")
              \/ lock # "none" /\ Go(p, "failClose") /\ UNCHANGED lock  \* SQLITE_BUSY
  /\ UNCHANGED <<ver, mainVer, mode, conns, nState, loose, commits, touched, touchedByOpen>>

(* Under the lock: read the version again; refuse a newer one, else apply and commit. *)
MigrateCommit(p) ==
  /\ pc[p] = "migrating"
  /\ lock' = "none"
  /\ IF ver > Cur
       THEN Go(p, "refuseKeep") /\ UNCHANGED <<ver, commits>>
       ELSE /\ ver' = Cur
            /\ commits' = commits + (IF ver < Cur THEN 1 ELSE 0)
            /\ Go(p, "checks")
  /\ UNCHANGED <<mainVer, mode, conns, nState, loose, touched, touchedByOpen>>

(* checkOwnerOnly after migrate: it fails exactly when the files are loose, and then *)
(* closes plainly in both versions, removing the sidecars SQLite made with that mode. *)
Checks(p) ==
  /\ pc[p] = "checks"
  /\ IF loose
       THEN CloseNormally(p) /\ Go(p, "failed")
       ELSE Go(p, "opened") /\ UNCHANGED <<conns, mainVer, touched>>
  /\ UNCHANGED <<ver, mode, lock, nState, loose, commits, touchedByOpen>>

(* openDatabase's catch before the owner-only check. The code before the fix closed     *)
(* keeping the WAL only for SchemaTooNewError and with db.close() for anything else.   *)
FailClose(p) ==
  /\ pc[p] = "failClose"
  /\ IF FixedFailClose THEN CloseKeepingWal(p) ELSE CloseNormally(p)
  /\ Go(p, "failed")
  /\ UNCHANGED <<ver, mode, lock, nState, loose, commits, touchedByOpen>>

RefuseKeep(p) ==
  /\ pc[p] = "refuseKeep"
  /\ CloseKeepingWal(p)
  /\ Go(p, "refused")
  /\ UNCHANGED <<ver, mode, lock, nState, loose, commits, touchedByOpen>>

(* The version check and the mutation share BEGIN IMMEDIATE. The newer *)
(* writer cannot commit between them, so one step represents both. *)
WriteOpened(p) ==
  /\ pc[p] = "opened" /\ lock = "none"
  /\ touchedByOpen' = (touchedByOpen \/ (~GuardWrites /\ ver = New))
  /\ UNCHANGED <<ver, mainVer, mode, conns, lock, pc, nState, loose, commits, touched>>

(* A close checks the visible version and holds a read-only connection *)
(* if it is newer. This models a completed upgrade before close, not a *)
(* racing upgrade between the final version read and SQLite's close. *)
CloseOpened(p) ==
  /\ pc[p] = "opened"
  /\ conns' = conns \ {p}
  /\ IF conns' = {} /\ mode = "wal" /\ ~(GuardClose /\ ver = New)
       THEN /\ mainVer' = ver
            /\ touchedByOpen' = (touchedByOpen \/ (ver = New /\ mainVer # ver))
       ELSE UNCHANGED <<mainVer, touchedByOpen>>
  /\ Go(p, "closed")
  /\ UNCHANGED <<ver, mode, lock, nState, loose, commits, touched>>

-----------------------------------------------------------------------------
(* The newer relembra: opens a WAL file (it switches a rollback one), migrates to New *)
(* holding the write lock for a while, then crashes or closes. It refuses loose files. *)
NOpen ==
  /\ nState = "idle" /\ lock = "none" /\ ~loose
  /\ nState' = "open" /\ conns' = conns \cup {N} /\ mode' = "wal"
  /\ UNCHANGED <<ver, mainVer, lock, pc, loose, commits, touched, touchedByOpen>>

NBegin ==
  /\ nState = "open" /\ lock = "none" /\ ver < New
  /\ lock' = N /\ nState' = "migrating"
  /\ UNCHANGED <<ver, mainVer, mode, conns, pc, loose, commits, touched, touchedByOpen>>

NCommit ==
  /\ nState = "migrating"
  /\ ver' = New /\ lock' = "none" /\ nState' = "open"
  /\ UNCHANGED <<mainVer, mode, conns, pc, loose, commits, touched, touchedByOpen>>

NCrash ==
  /\ nState \in {"open", "migrating"}
  /\ nState' = "crashed" /\ conns' = conns \ {N}
  /\ lock' = IF lock = N THEN "none" ELSE lock
  /\ UNCHANGED <<ver, mainVer, mode, pc, loose, commits, touched, touchedByOpen>>

NClose ==
  /\ nState = "open"
  /\ CloseNormally(N)
  /\ nState' = "closed"
  /\ UNCHANGED <<ver, mode, lock, pc, loose, commits, touchedByOpen>>

Done ==
  /\ \A p \in Procs : pc[p] \in {"refused", "failed", "closed"}
  /\ nState \in {"idle", "crashed", "closed"}
  /\ UNCHANGED vars

Next ==
  \/ \E p \in Procs :
       \/ Probe(p) \/ SwitchVerified(p) \/ OpenAndCheck(p) \/ Pragmas(p)
       \/ MigrateBegin(p) \/ MigrateCommit(p) \/ Checks(p) \/ FailClose(p)
       \/ RefuseKeep(p) \/ WriteOpened(p) \/ CloseOpened(p)
  \/ NOpen \/ NBegin \/ NCommit \/ NCrash \/ NClose
  \/ Done

Spec == Init /\ [][Next]_vars

-----------------------------------------------------------------------------
TypeOK ==
  /\ ver \in {Old, Cur, New} /\ mainVer \in {Old, Cur, New} /\ mainVer <= ver
  /\ mode \in {"rollback", "wal"}
  /\ lock \in Procs \cup {N, "none"}
  /\ loose \in BOOLEAN

(* This relembra never changes a file that holds a newer schema on a refused or failed open. *)
NeverTouchNewer == ~touched

OpenStoreNeverTouchesNewer == ~touchedByOpen

(* The migration to Cur is committed at most once, however many processes open the file. *)
MigratesOnce == commits <= 1

(* The version never goes down. *)
Monotone == [][ver' >= ver]_vars
=============================================================================
