------------------------- MODULE PostgresMigration -------------------------
(***************************************************************************)
(* Concurrent Postgres schema opening and forward-only migration           *)
(* (src/postgres/migrations.ts: migrate, checkSchemaOwnership,             *)
(* schemaVersion).                                                         *)
(*                                                                         *)
(* Models concurrent openers racing preflight ownership/version checks,    *)
(* SET TRANSACTION ISOLATION LEVEL READ COMMITTED, pg_advisory_xact_lock,  *)
(* LOCK TABLE pg_catalog.pg_namespace IN ACCESS SHARE MODE (clearing stale *)
(* pooled catalog lookups), CREATE SCHEMA IF NOT EXISTS, in-lock           *)
(* ownership re-check, in-lock version re-read, and forward-only apply,    *)
(* alongside an optional newer relembra opener and foreign schema creation.*)
(***************************************************************************)
EXTENDS Naturals, FiniteSets

CONSTANTS
  Procs,
  UseAdvisoryLock   \* TRUE in production; FALSE in unlocked positive control

Cur == 2
New == 3

Pcs == {
  "preflight_owner",
  "preflight_ver",
  "preflight_recheck",
  "begin_tx",
  "adv_lock",
  "lock_ns",
  "create_schema",
  "check_owner_tx",
  "create_ver_table",
  "read_ver",
  "apply",
  "done",
  "refused_owner",
  "refused_new",
  "failed_23505"
}

VARIABLES
  schemaExists,
  schemaOwner,
  ver,
  advLock,
  pc,
  staleCatalog,
  localVer,
  newerDone,
  applyCount,
  touchedNewer,
  wroteForeign

vars == <<schemaExists, schemaOwner, ver, advLock, pc, staleCatalog,
          localVer, newerDone, applyCount, touchedNewer, wroteForeign>>

Init ==
  /\ \/ /\ schemaExists = FALSE /\ schemaOwner = "none" /\ ver = 0
     \/ /\ schemaExists = TRUE /\ schemaOwner = "us" /\ ver \in {0, 1, Cur, New}
     \/ /\ schemaExists = TRUE /\ schemaOwner = "foreign" /\ ver \in {0, 1, Cur}
  /\ advLock = "none"
  /\ pc = [p \in Procs |-> "preflight_owner"]
  /\ staleCatalog = [p \in Procs |-> FALSE]
  /\ localVer = [p \in Procs |-> 0]
  /\ newerDone = (ver = New)
  /\ applyCount = [v \in 1..Cur |-> IF v <= ver THEN 1 ELSE 0]
  /\ touchedNewer = FALSE
  /\ wroteForeign = FALSE

PreflightOwner(p) ==
  /\ pc[p] = "preflight_owner"
  /\ IF ~schemaExists
       THEN pc' = [pc EXCEPT ![p] = "begin_tx"]
       ELSE IF schemaOwner = "foreign"
         THEN pc' = [pc EXCEPT ![p] = "refused_owner"]
         ELSE pc' = [pc EXCEPT ![p] = "preflight_ver"]
  /\ UNCHANGED <<schemaExists, schemaOwner, ver, advLock, staleCatalog,
                 localVer, newerDone, applyCount, touchedNewer, wroteForeign>>

PreflightVer(p) ==
  /\ pc[p] = "preflight_ver"
  /\ IF ver > Cur
       THEN pc' = [pc EXCEPT ![p] = "refused_new"]
       ELSE IF ver = Cur
         THEN pc' = [pc EXCEPT ![p] = "preflight_recheck"]
         ELSE pc' = [pc EXCEPT ![p] = "begin_tx"]
  /\ UNCHANGED <<schemaExists, schemaOwner, ver, advLock, staleCatalog,
                 localVer, newerDone, applyCount, touchedNewer, wroteForeign>>

PreflightRecheck(p) ==
  /\ pc[p] = "preflight_recheck"
  /\ IF ~schemaExists \/ schemaOwner = "foreign"
       THEN pc' = [pc EXCEPT ![p] = "refused_owner"]
       ELSE pc' = [pc EXCEPT ![p] = "done"]
  /\ UNCHANGED <<schemaExists, schemaOwner, ver, advLock, staleCatalog,
                 localVer, newerDone, applyCount, touchedNewer, wroteForeign>>

BeginTx(p) ==
  /\ pc[p] = "begin_tx"
  /\ staleCatalog' = [staleCatalog EXCEPT ![p] = ~schemaExists]
  /\ pc' = [pc EXCEPT ![p] = "adv_lock"]
  /\ UNCHANGED <<schemaExists, schemaOwner, ver, advLock,
                 localVer, newerDone, applyCount, touchedNewer, wroteForeign>>

AcquireAdvLock(p) ==
  /\ pc[p] = "adv_lock"
  /\ IF UseAdvisoryLock
       THEN /\ advLock = "none"
            /\ advLock' = p
       ELSE UNCHANGED advLock
  /\ pc' = [pc EXCEPT ![p] = "lock_ns"]
  /\ UNCHANGED <<schemaExists, schemaOwner, ver, staleCatalog,
                 localVer, newerDone, applyCount, touchedNewer, wroteForeign>>

LockNamespace(p) ==
  /\ pc[p] = "lock_ns"
  /\ staleCatalog' = [staleCatalog EXCEPT ![p] = FALSE]
  /\ pc' = [pc EXCEPT ![p] = "create_schema"]
  /\ UNCHANGED <<schemaExists, schemaOwner, ver, advLock,
                 localVer, newerDone, applyCount, touchedNewer, wroteForeign>>

CreateSchema(p) ==
  /\ pc[p] = "create_schema"
  /\ IF ~schemaExists
       THEN /\ schemaExists' = TRUE
            /\ schemaOwner' = "us"
            /\ pc' = [pc EXCEPT ![p] = "check_owner_tx"]
            /\ UNCHANGED advLock
       ELSE IF staleCatalog[p]
         THEN /\ pc' = [pc EXCEPT ![p] = "failed_23505"]
              /\ advLock' = IF advLock = p THEN "none" ELSE advLock
              /\ UNCHANGED <<schemaExists, schemaOwner>>
         ELSE /\ pc' = [pc EXCEPT ![p] = "check_owner_tx"]
              /\ UNCHANGED <<schemaExists, schemaOwner, advLock>>
  /\ UNCHANGED <<ver, staleCatalog, localVer, newerDone, applyCount, touchedNewer, wroteForeign>>

CheckOwnerTx(p) ==
  /\ pc[p] = "check_owner_tx"
  /\ IF schemaOwner = "foreign"
       THEN /\ advLock' = IF advLock = p THEN "none" ELSE advLock
            /\ pc' = [pc EXCEPT ![p] = "refused_owner"]
       ELSE /\ pc' = [pc EXCEPT ![p] = "create_ver_table"]
            /\ UNCHANGED advLock
  /\ UNCHANGED <<schemaExists, schemaOwner, ver, staleCatalog,
                 localVer, newerDone, applyCount, touchedNewer, wroteForeign>>

CreateVerTable(p) ==
  /\ pc[p] = "create_ver_table"
  /\ wroteForeign' = (wroteForeign \/ (schemaOwner = "foreign"))
  /\ pc' = [pc EXCEPT ![p] = "read_ver"]
  /\ UNCHANGED <<schemaExists, schemaOwner, ver, advLock, staleCatalog,
                 localVer, newerDone, applyCount, touchedNewer>>

ReadVer(p) ==
  /\ pc[p] = "read_ver"
  /\ localVer' = [localVer EXCEPT ![p] = ver]
  /\ IF ver > Cur
       THEN /\ advLock' = IF advLock = p THEN "none" ELSE advLock
            /\ pc' = [pc EXCEPT ![p] = "refused_new"]
       ELSE /\ pc' = [pc EXCEPT ![p] = "apply"]
            /\ UNCHANGED advLock
  /\ UNCHANGED <<schemaExists, schemaOwner, ver, staleCatalog,
                 newerDone, applyCount, touchedNewer, wroteForeign>>

Apply(p) ==
  /\ pc[p] = "apply"
  /\ touchedNewer' = (touchedNewer \/ (ver > Cur))
  /\ wroteForeign' = (wroteForeign \/ (schemaOwner = "foreign"))
  /\ applyCount' = [v \in 1..Cur |-> IF v > localVer[p] THEN applyCount[v] + 1 ELSE applyCount[v]]
  /\ ver' = IF ver < Cur THEN Cur ELSE ver
  /\ advLock' = IF advLock = p THEN "none" ELSE advLock
  /\ pc' = [pc EXCEPT ![p] = "done"]
  /\ UNCHANGED <<schemaExists, schemaOwner, staleCatalog, localVer, newerDone>>

NewerMigrate ==
  /\ ~newerDone
  /\ ver < New
  /\ schemaOwner # "foreign"
  /\ advLock = "none"
  /\ schemaExists' = TRUE
  /\ schemaOwner' = "us"
  /\ ver' = New
  /\ newerDone' = TRUE
  /\ UNCHANGED <<advLock, pc, staleCatalog, localVer, applyCount, touchedNewer, wroteForeign>>

ForeignPrecreate ==
  /\ ~schemaExists
  /\ advLock = "none"
  /\ schemaExists' = TRUE
  /\ schemaOwner' = "foreign"
  /\ ver' = 0
  /\ UNCHANGED <<advLock, pc, staleCatalog, localVer, newerDone, applyCount, touchedNewer, wroteForeign>>

Next ==
  \/ NewerMigrate
  \/ ForeignPrecreate
  \/ \E p \in Procs :
       \/ PreflightOwner(p)
       \/ PreflightVer(p)
       \/ PreflightRecheck(p)
       \/ BeginTx(p)
       \/ AcquireAdvLock(p)
       \/ LockNamespace(p)
       \/ CreateSchema(p)
       \/ CheckOwnerTx(p)
       \/ CreateVerTable(p)
       \/ ReadVer(p)
       \/ Apply(p)

Spec == Init /\ [][Next]_vars

-----------------------------------------------------------------------------
TypeOK ==
  /\ schemaExists \in BOOLEAN
  /\ schemaOwner \in {"none", "us", "foreign"}
  /\ ver \in 0..New
  /\ advLock \in Procs \cup {"none"}
  /\ pc \in [Procs -> Pcs]
  /\ staleCatalog \in [Procs -> BOOLEAN]
  /\ localVer \in [Procs -> 0..New]
  /\ newerDone \in BOOLEAN
  /\ applyCount \in [1..Cur -> Nat]
  /\ touchedNewer \in BOOLEAN
  /\ wroteForeign \in BOOLEAN

AppliedOnce ==
  \A v \in 1..Cur : applyCount[v] <= 1

NeverTouchNewer ==
  ~touchedNewer

ForeignSchemaRefused ==
  ~wroteForeign

Monotone ==
  [][ver' >= ver]_vars
=============================================================================
