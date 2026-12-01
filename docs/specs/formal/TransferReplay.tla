--------------------------- MODULE TransferReplay ---------------------------
(***************************************************************************)
(* Import replay state machine (src/transfer.ts Replay.write / finish).    *)
(*                                                                         *)
(* Models per-memory replay states across a single atomic import           *)
(* transaction:                                                            *)
(*   absent, live, retracted, superseded, redacted,                        *)
(*   awaiting_tombstone, awaiting_redact.                                  *)
(*                                                                         *)
(* When a memory is in awaiting_tombstone, subStatus tracks its logical     *)
(* status ("live" | "retracted" | "superseded") across logOnly retract and *)
(* supersede lines until its redact line writes the tombstone.             *)
(* When a memory is in awaiting_redact (a redacted-form line arrived over  *)
(* a stored non-redacted memory), subStatus tracks the underlying stored   *)
(* status ("live" | "retracted" | "superseded" | "redacted" via cascade)   *)
(* until the memory's own redact line arrives.                             *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets

CONSTANTS Ids, Scopes, EnforceAwait

NoId == "none"
Kinds == {"none", "note", "summary", "copy"}
States == {
  "absent",
  "live",
  "retracted",
  "superseded",
  "redacted",
  "awaiting_tombstone",
  "awaiting_redact"
}
SubStatuses == {"none", "live", "retracted", "superseded", "redacted"}

VARIABLES
  state,
  subStatus,
  kind,
  scope,
  sources,
  origin,
  finished,
  owedTombstone,  \* ghost: redacted-form seen and explicit redact not yet applied
  wasNonLive,     \* ghost: memory has been non-live or awaiting tombstone
  wasRedacted     \* ghost: memory reached redacted state

vars == <<state, subStatus, kind, scope, sources, origin, finished,
          owedTombstone, wasNonLive, wasRedacted>>

AnyScope == CHOOSE s \in Scopes : TRUE

Init ==
  /\ state = [m \in Ids |-> "absent"]
  /\ subStatus = [m \in Ids |-> "none"]
  /\ kind = [m \in Ids |-> "none"]
  /\ scope = [m \in Ids |-> AnyScope]
  /\ sources = [m \in Ids |-> {}]
  /\ origin = [m \in Ids |-> NoId]
  /\ finished = FALSE
  /\ owedTombstone = [m \in Ids |-> FALSE]
  /\ wasNonLive = [m \in Ids |-> FALSE]
  /\ wasRedacted = [m \in Ids |-> FALSE]

StoredInStore(m) ==
  state[m] \in {"live", "retracted", "superseded", "redacted", "awaiting_redact"}

StoredStatus(m) ==
  IF state[m] = "awaiting_redact" THEN subStatus[m] ELSE state[m]

EffectiveStatus(m) ==
  IF state[m] \in {"awaiting_tombstone", "awaiting_redact"}
    THEN subStatus[m]
    ELSE state[m]

DerivesFrom(d, x) ==
  StoredInStore(d) /\ (x \in sources[d] \/ origin[d] = x)

StepAll(X) ==
  X \cup {d \in Ids \ X :
    /\ StoredInStore(d)
    /\ StoredStatus(d) # "redacted"
    /\ \E x \in X : DerivesFrom(d, x)}

RECURSIVE ReachAll(_, _)
ReachAll(X, n) == IF n = 0 THEN X ELSE ReachAll(StepAll(X), n - 1)
Closure(m) == ReachAll({m}, Cardinality(Ids)) \ {m}

StepSummaries(X) ==
  X \cup {d \in Ids \ X :
    /\ StoredInStore(d)
    /\ StoredStatus(d) # "redacted"
    /\ kind[d] # "copy"
    /\ \E x \in X : DerivesFrom(d, x)}

RECURSIVE ReachSummaries(_, _)
ReachSummaries(X, n) == IF n = 0 THEN X ELSE ReachSummaries(StepSummaries(X), n - 1)
LiveDerived(m) ==
  {d \in ReachSummaries({m}, Cardinality(Ids)) \ {m} : StoredStatus(d) = "live"}

CanWriteLive(m) ==
  IF EnforceAwait
    THEN state[m] = "absent"
    ELSE state[m] \in {"absent", "awaiting_tombstone"}

-----------------------------------------------------------------------------
Note(m, s) ==
  /\ ~finished
  /\ CanWriteLive(m)
  /\ state' = [state EXCEPT ![m] = "live"]
  /\ subStatus' = [subStatus EXCEPT ![m] = "none"]
  /\ kind' = [kind EXCEPT ![m] = "note"]
  /\ scope' = [scope EXCEPT ![m] = s]
  /\ sources' = [sources EXCEPT ![m] = {}]
  /\ origin' = [origin EXCEPT ![m] = NoId]
  /\ UNCHANGED <<finished, owedTombstone, wasNonLive, wasRedacted>>

Summarize(m, S, s) ==
  /\ ~finished
  /\ CanWriteLive(m)
  /\ S # {} /\ m \notin S
  /\ \A x \in S : StoredInStore(x) /\ StoredStatus(x) = "live" /\ scope[x] = s
  /\ state' = [state EXCEPT ![m] = "live"]
  /\ subStatus' = [subStatus EXCEPT ![m] = "none"]
  /\ kind' = [kind EXCEPT ![m] = "summary"]
  /\ scope' = [scope EXCEPT ![m] = s]
  /\ sources' = [sources EXCEPT ![m] = S]
  /\ origin' = [origin EXCEPT ![m] = NoId]
  /\ UNCHANGED <<finished, owedTombstone, wasNonLive, wasRedacted>>

Promote(m, o, s) ==
  /\ ~finished
  /\ CanWriteLive(m) /\ m # o
  /\ StoredInStore(o) /\ StoredStatus(o) = "live" /\ kind[o] # "summary" /\ scope[o] # s
  /\ state' = [state EXCEPT ![m] = "live"]
  /\ subStatus' = [subStatus EXCEPT ![m] = "none"]
  /\ kind' = [kind EXCEPT ![m] = "copy"]
  /\ scope' = [scope EXCEPT ![m] = s]
  /\ sources' = [sources EXCEPT ![m] = {}]
  /\ origin' = [origin EXCEPT ![m] = o]
  /\ UNCHANGED <<finished, owedTombstone, wasNonLive, wasRedacted>>

RedactedForm(m, k, s) ==
  /\ ~finished
  /\ k \in {"note", "summary", "copy"}
  /\ \/ /\ state[m] = "absent"
        /\ state' = [state EXCEPT ![m] = "awaiting_tombstone"]
        /\ subStatus' = [subStatus EXCEPT ![m] = "live"]
        /\ kind' = [kind EXCEPT ![m] = k]
        /\ scope' = [scope EXCEPT ![m] = s]
        /\ owedTombstone' = [owedTombstone EXCEPT ![m] = TRUE]
        /\ wasNonLive' = [wasNonLive EXCEPT ![m] = TRUE]
        /\ UNCHANGED <<sources, origin, finished, wasRedacted>>
     \/ /\ StoredInStore(m)
        /\ scope[m] = s
        /\ StoredStatus(m) # "redacted"
        /\ owedTombstone' = [owedTombstone EXCEPT ![m] = TRUE]
        /\ IF EnforceAwait
             THEN /\ state' = [state EXCEPT ![m] = "awaiting_redact"]
                  /\ subStatus' = [subStatus EXCEPT ![m] = StoredStatus(m)]
             ELSE UNCHANGED <<state, subStatus>>
        /\ UNCHANGED <<kind, scope, sources, origin, finished, wasNonLive, wasRedacted>>

Retract(m, s) ==
  /\ ~finished
  /\ \/ /\ state[m] = "awaiting_tombstone"
        /\ scope[m] = s
        /\ subStatus[m] = "live"
        /\ subStatus' = [subStatus EXCEPT ![m] = "retracted"]
        /\ UNCHANGED <<state, kind, scope, sources, origin, finished,
                       owedTombstone, wasNonLive, wasRedacted>>
     \/ /\ StoredInStore(m)
        /\ scope[m] = s
        /\ StoredStatus(m) = "live"
        /\ LET targets == {m} \cup LiveDerived(m) IN
             /\ state' = [x \in Ids |->
                  IF x \in targets /\ state[x] # "awaiting_redact"
                    THEN "retracted"
                    ELSE state[x]]
             /\ subStatus' = [x \in Ids |->
                  IF x \in targets /\ state[x] = "awaiting_redact"
                    THEN "retracted"
                    ELSE subStatus[x]]
             /\ wasNonLive' = [x \in Ids |-> wasNonLive[x] \/ (x \in targets)]
        /\ UNCHANGED <<kind, scope, sources, origin, finished, owedTombstone, wasRedacted>>

Supersede(m, r, s) ==
  /\ ~finished
  /\ m # r
  /\ scope[m] = s
  /\ kind[m] # "summary"
  /\ EffectiveStatus(r) = "live"
  /\ scope[r] = s
  /\ kind[r] = "note"
  /\ \/ /\ state[m] = "awaiting_tombstone"
        /\ subStatus[m] = "live"
        /\ subStatus' = [subStatus EXCEPT ![m] = "superseded"]
        /\ UNCHANGED <<state, kind, scope, sources, origin, finished,
                       owedTombstone, wasNonLive, wasRedacted>>
     \/ /\ StoredInStore(m)
        /\ StoredStatus(m) = "live"
        /\ LET derived == LiveDerived(m) IN
             /\ state' = [x \in Ids |->
                  IF x = m /\ state[x] # "awaiting_redact" THEN "superseded"
                  ELSE IF x \in derived /\ state[x] # "awaiting_redact" THEN "retracted"
                  ELSE state[x]]
             /\ subStatus' = [x \in Ids |->
                  IF x = m /\ state[x] = "awaiting_redact" THEN "superseded"
                  ELSE IF x \in derived /\ state[x] = "awaiting_redact" THEN "retracted"
                  ELSE subStatus[x]]
             /\ wasNonLive' = [x \in Ids |-> wasNonLive[x] \/ (x = m) \/ (x \in derived)]
        /\ UNCHANGED <<kind, scope, sources, origin, finished, owedTombstone, wasRedacted>>

Redact(m, s) ==
  /\ ~finished
  /\ \/ /\ state[m] = "awaiting_tombstone"
        /\ scope[m] = s
        /\ state' = [state EXCEPT ![m] = "redacted"]
        /\ subStatus' = [subStatus EXCEPT ![m] = "none"]
        /\ owedTombstone' = [owedTombstone EXCEPT ![m] = FALSE]
        /\ wasNonLive' = [wasNonLive EXCEPT ![m] = TRUE]
        /\ wasRedacted' = [wasRedacted EXCEPT ![m] = TRUE]
        /\ UNCHANGED <<kind, scope, sources, origin, finished>>
     \/ /\ StoredInStore(m)
        /\ scope[m] = s
        /\ LET derived == IF StoredStatus(m) = "redacted" THEN {} ELSE Closure(m) IN
             /\ state' = [x \in Ids |->
                  IF x = m THEN "redacted"
                  ELSE IF x \in derived /\ state[x] # "awaiting_redact" THEN "redacted"
                  ELSE state[x]]
             /\ subStatus' = [x \in Ids |->
                  IF x = m THEN "none"
                  ELSE IF x \in derived /\ state[x] = "awaiting_redact" THEN "redacted"
                  ELSE subStatus[x]]
             /\ owedTombstone' = [owedTombstone EXCEPT ![m] = FALSE]
             /\ wasNonLive' = [x \in Ids |-> wasNonLive[x] \/ (x = m) \/ (x \in derived)]
             /\ wasRedacted' = [x \in Ids |->
                  wasRedacted[x] \/ (x = m) \/ (x \in derived /\ state[x] # "awaiting_redact")]
        /\ UNCHANGED <<kind, scope, sources, origin, finished>>

Finish ==
  /\ ~finished
  /\ \A m \in Ids : state[m] \notin {"awaiting_tombstone", "awaiting_redact"}
  /\ finished' = TRUE
  /\ UNCHANGED <<state, subStatus, kind, scope, sources, origin,
                 owedTombstone, wasNonLive, wasRedacted>>

Next ==
  \/ \E m \in Ids, s \in Scopes : Note(m, s) \/ Retract(m, s) \/ Redact(m, s)
  \/ \E m \in Ids, S \in SUBSET Ids, s \in Scopes : Summarize(m, S, s)
  \/ \E m, o \in Ids, s \in Scopes : Promote(m, o, s)
  \/ \E m \in Ids, k \in {"note", "summary", "copy"}, s \in Scopes : RedactedForm(m, k, s)
  \/ \E m, r \in Ids, s \in Scopes : Supersede(m, r, s)
  \/ Finish

Spec == Init /\ [][Next]_vars

-----------------------------------------------------------------------------
TypeOK ==
  /\ state \in [Ids -> States]
  /\ subStatus \in [Ids -> SubStatuses]
  /\ kind \in [Ids -> Kinds]
  /\ scope \in [Ids -> Scopes]
  /\ sources \in [Ids -> SUBSET Ids]
  /\ origin \in [Ids -> Ids \cup {NoId}]
  /\ finished \in BOOLEAN
  /\ owedTombstone \in [Ids -> BOOLEAN]
  /\ wasNonLive \in [Ids -> BOOLEAN]
  /\ wasRedacted \in [Ids -> BOOLEAN]

NoResurrection ==
  \A m \in Ids : wasNonLive[m] => state[m] # "live"

NoLiveOverAwaitingTombstone ==
  \A m \in Ids : owedTombstone[m] => state[m] # "live"

FinishLeavesNoOwedTombstones ==
  finished => \A m \in Ids :
    /\ ~owedTombstone[m]
    /\ state[m] \notin {"awaiting_tombstone", "awaiting_redact"}

RedactedIsFinal ==
  \A m \in Ids : wasRedacted[m] => state[m] = "redacted"
=============================================================================
