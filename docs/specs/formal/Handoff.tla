------------------------------ MODULE Handoff ------------------------------
(***************************************************************************)
(* Explicit state machine for local checkout/branch handoffs (src/cli/     *)
(* handoff.ts). Models slot state transitions per location key across      *)
(* save, save --rev, take --rev, resume, done --rev, and body corruption.  *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets

CONSTANTS Agents, MaxRevs, EnforceCas, RejectCorruptSaveRev

Locations == {"main", "feat"}

VARIABLES
  state,             \* [Locations -> {"absent", "open", "claimed", "corrupt"}]
  rev,               \* [Locations -> 0..MaxRevs]
  owner,             \* [Locations -> Agents \cup {"none"}]
  pendLoc,           \* [Agents -> Locations \cup {"none"}]
  pendRev,           \* [Agents -> 0..MaxRevs]
  pendKind,          \* [Agents -> {"none", "take", "save"}]
  nextRev,           \* 1..(MaxRevs + 1)
  claimLog,          \* set of <<loc, seenRev, agent>> that committed CAS take
  corruptOverwritten \* ghost: a save --rev overwrote a corrupt row

vars == <<state, rev, owner, pendLoc, pendRev, pendKind, nextRev, claimLog, corruptOverwritten>>

Init ==
  /\ state = [l \in Locations |-> "absent"]
  /\ rev = [l \in Locations |-> 0]
  /\ owner = [l \in Locations |-> "none"]
  /\ pendLoc = [a \in Agents |-> "none"]
  /\ pendRev = [a \in Agents |-> 0]
  /\ pendKind = [a \in Agents |-> "none"]
  /\ nextRev = 1
  /\ claimLog = {}
  /\ corruptOverwritten = FALSE

\* Fresh `handoff save` uses INSERT ... ON CONFLICT DO NOTHING (fails if row exists).
FreshSave(l, a) ==
  /\ state[l] = "absent"
  /\ nextRev <= MaxRevs
  /\ state' = [state EXCEPT ![l] = "open"]
  /\ rev' = [rev EXCEPT ![l] = nextRev]
  /\ owner' = [owner EXCEPT ![l] = a]
  /\ nextRev' = nextRev + 1
  /\ UNCHANGED <<pendLoc, pendRev, pendKind, claimLog, corruptOverwritten>>

\* Agent reads current checkpoint before take --rev or save --rev.
StartTake(a, l) ==
  /\ pendKind[a] = "none"
  /\ state[l] \in {"open", "claimed"}
  /\ pendLoc' = [pendLoc EXCEPT ![a] = l]
  /\ pendRev' = [pendRev EXCEPT ![a] = rev[l]]
  /\ pendKind' = [pendKind EXCEPT ![a] = "take"]
  /\ UNCHANGED <<state, rev, owner, nextRev, claimLog, corruptOverwritten>>

StartSaveRev(a, l) ==
  /\ pendKind[a] = "none"
  /\ state[l] \in {"open", "claimed"}
  /\ pendLoc' = [pendLoc EXCEPT ![a] = l]
  /\ pendRev' = [pendRev EXCEPT ![a] = rev[l]]
  /\ pendKind' = [pendKind EXCEPT ![a] = "save"]
  /\ UNCHANGED <<state, rev, owner, nextRev, claimLog, corruptOverwritten>>

\* CommitTake models SQL UPDATE ... WHERE location=? AND revision=? (when EnforceCas).
CommitTake(a) ==
  /\ pendKind[a] = "take"
  /\ LET l == pendLoc[a]
         r == pendRev[a]
     IN IF nextRev <= MaxRevs /\ state[l] \in {"open", "claimed"} /\ (~EnforceCas \/ rev[l] = r)
          THEN /\ state' = [state EXCEPT ![l] = "claimed"]
               /\ owner' = [owner EXCEPT ![l] = a]
               /\ rev' = [rev EXCEPT ![l] = nextRev]
               /\ nextRev' = nextRev + 1
               /\ claimLog' = claimLog \cup {<<l, r, a>>}
          ELSE /\ UNCHANGED <<state, rev, owner, nextRev, claimLog>>
  /\ pendLoc' = [pendLoc EXCEPT ![a] = "none"]
  /\ pendRev' = [pendRev EXCEPT ![a] = 0]
  /\ pendKind' = [pendKind EXCEPT ![a] = "none"]
  /\ UNCHANGED corruptOverwritten

\* CommitSaveRev models `handoff save --rev`: readCheckpoint must guard corrupt rows.
CommitSaveRev(a) ==
  /\ pendKind[a] = "save"
  /\ LET l == pendLoc[a]
         r == pendRev[a]
         validCorrupt == (~RejectCorruptSaveRev /\ state[l] = "corrupt")
         validLive == state[l] \in {"open", "claimed"}
     IN IF nextRev <= MaxRevs /\ (validLive \/ validCorrupt) /\ (~EnforceCas \/ rev[l] = r)
          THEN /\ state' = [state EXCEPT ![l] = "open"]
               /\ owner' = [owner EXCEPT ![l] = a]
               /\ rev' = [rev EXCEPT ![l] = nextRev]
               /\ nextRev' = nextRev + 1
               /\ corruptOverwritten' = (corruptOverwritten \/ state[l] = "corrupt")
          ELSE /\ UNCHANGED <<state, rev, owner, nextRev, corruptOverwritten>>
  /\ pendLoc' = [pendLoc EXCEPT ![a] = "none"]
  /\ pendRev' = [pendRev EXCEPT ![a] = 0]
  /\ pendKind' = [pendKind EXCEPT ![a] = "none"]
  /\ UNCHANGED claimLog

\* Disk/body corruption leaves row present with state "corrupt" and same raw SQL revision.
Corrupt(l) ==
  /\ state[l] \in {"open", "claimed"}
  /\ state' = [state EXCEPT ![l] = "corrupt"]
  /\ UNCHANGED <<rev, owner, pendLoc, pendRev, pendKind, nextRev, claimLog, corruptOverwritten>>

\* `handoff done --rev` deletes matching revision row (including corrupt row repair).
Done(l) ==
  /\ state[l] # "absent"
  /\ state' = [state EXCEPT ![l] = "absent"]
  /\ rev' = [rev EXCEPT ![l] = 0]
  /\ owner' = [owner EXCEPT ![l] = "none"]
  /\ UNCHANGED <<pendLoc, pendRev, pendKind, nextRev, claimLog, corruptOverwritten>>

BoundReached ==
  /\ nextRev > MaxRevs
  /\ \A a \in Agents : pendKind[a] = "none"
  /\ UNCHANGED vars

Next ==
  \/ \E l \in Locations, a \in Agents : FreshSave(l, a)
  \/ \E a \in Agents, l \in Locations : StartTake(a, l) \/ StartSaveRev(a, l)
  \/ \E a \in Agents : CommitTake(a) \/ CommitSaveRev(a)
  \/ \E l \in Locations : Corrupt(l) \/ Done(l)
  \/ BoundReached

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ state \in [Locations -> {"absent", "open", "claimed", "corrupt"}]
  /\ rev \in [Locations -> 0..MaxRevs]
  /\ owner \in [Locations -> Agents \cup {"none"}]
  /\ pendKind \in [Agents -> {"none", "take", "save"}]
  /\ nextRev \in 1..(MaxRevs + 1)

RevisionStateConsistent ==
  \A l \in Locations : (state[l] = "absent") <=> (rev[l] = 0 /\ owner[l] = "none")

SingleWinnerPerRevision ==
  \A l \in Locations, r \in 1..MaxRevs :
    Cardinality({e \in claimLog : e[1] = l /\ e[2] = r}) <= 1

CorruptNotOverwrittenBySave == ~corruptOverwritten
=============================================================================
