-------------------------- MODULE MemoryLifecycle --------------------------
(***************************************************************************)
(* M1: a memory's status and what derives from it (src/relembra.ts:       *)
(* note, submitSummary, promote, retract, supersede, redact and sweep, via *)
(* derivedClosure, liveDerived, retractAll, redactionPlan and             *)
(* redactWithDerived; src/transfer.ts replays the same transitions with   *)
(* the same helpers).                                                     *)
(*                                                                         *)
(* Every transition runs in one store transaction, and both stores        *)
(* serialize writing transactions (SQLite's write lock, Postgres's lock   *)
(* row), so each action here is atomic and the model is sequential. Scope *)
(* rights, pins, trust ceilings, approvals and the fence only refuse a    *)
(* transition; they never change one, so leaving them out keeps every    *)
(* reachable state of the code reachable here. Every revision is 1 (no    *)
(* edit path), so the revision checks reduce to the status checks.        *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets

CONSTANTS Ids, Scopes

NoId == "none"
Kinds == {"note", "summary", "copy"}
Statuses == {"none", "live", "retracted", "superseded", "redacted"}

VARIABLES
  status,   \* "none" until the id is used
  kind,
  scope,
  sources,  \* a summary's sources
  origin,   \* a promoted copy's origin, or NoId
  by,       \* a superseded memory's replacement, or NoId
  last      \* ghost: <<action, memory>> of the last transition

vars == <<status, kind, scope, sources, origin, by, last>>

Init ==
  /\ status = [m \in Ids |-> "none"]
  /\ kind = [m \in Ids |-> "note"]
  /\ scope = [m \in Ids |-> CHOOSE s \in Scopes : TRUE]
  /\ sources = [m \in Ids |-> {}]
  /\ origin = [m \in Ids |-> NoId]
  /\ by = [m \in Ids |-> NoId]
  /\ last = <<"init", NoId>>

DerivesFrom(d, x) == x \in sources[d] \/ origin[d] = x

(* derivedClosure(tx, m, copies), src/relembra.ts: breadth first over tx.derived; a       *)
(* redacted memory is neither listed nor traversed, nor, without copies, a promoted copy. *)
Step(X, copies) ==
  X \cup {d \in Ids \ X :
            /\ status[d] \notin {"none", "redacted"}
            /\ (copies \/ kind[d] # "copy")
            /\ \E x \in X : DerivesFrom(d, x)}

RECURSIVE Reach(_, _, _)
Reach(X, copies, n) == IF n = 0 THEN X ELSE Reach(Step(X, copies), copies, n - 1)

Closure(m, copies) == Reach({m}, copies, Cardinality(Ids)) \ {m}

(* liveDerived: what retract and supersede retract besides the memory. *)
LiveDerived(m) == {d \in Closure(m, FALSE) : status[d] = "live"}

SetStatus(targets, to) ==
  status' = [x \in Ids |-> IF x \in targets THEN to ELSE status[x]]

-----------------------------------------------------------------------------
Note(m, s) ==
  /\ status[m] = "none"
  /\ status' = [status EXCEPT ![m] = "live"]
  /\ kind' = [kind EXCEPT ![m] = "note"]
  /\ scope' = [scope EXCEPT ![m] = s]
  /\ last' = <<"note", m>>
  /\ UNCHANGED <<sources, origin, by>>

(* submitSummary: live sources at their revision, all in the summary's scope. *)
Summarize(m, S, s) ==
  /\ status[m] = "none"
  /\ S # {} /\ m \notin S
  /\ \A x \in S : status[x] = "live" /\ scope[x] = s
  /\ status' = [status EXCEPT ![m] = "live"]
  /\ kind' = [kind EXCEPT ![m] = "summary"]
  /\ scope' = [scope EXCEPT ![m] = s]
  /\ sources' = [sources EXCEPT ![m] = S]
  /\ last' = <<"summarize", m>>
  /\ UNCHANGED <<origin, by>>

(* promote: a live origin that is not a summary, into another scope. *)
Promote(m, o, s) ==
  /\ status[m] = "none" /\ m # o
  /\ status[o] = "live" /\ kind[o] # "summary" /\ scope[o] # s
  /\ status' = [status EXCEPT ![m] = "live"]
  /\ kind' = [kind EXCEPT ![m] = "copy"]
  /\ scope' = [scope EXCEPT ![m] = s]
  /\ origin' = [origin EXCEPT ![m] = o]
  /\ last' = <<"promote", m>>
  /\ UNCHANGED <<sources, by>>

(* retract: a live memory and its live derived summaries (retractAll). *)
Retract(m) ==
  /\ status[m] = "live"
  /\ SetStatus({m} \cup LiveDerived(m), "retracted")
  /\ last' = <<"retract", m>>
  /\ UNCHANGED <<kind, scope, sources, origin, by>>

(* supersede: a live memory that is not a summary, by a new note in its scope, in the *)
(* same transaction; its live derived summaries are retracted.                        *)
Supersede(m, r) ==
  /\ status[m] = "live" /\ kind[m] # "summary" /\ status[r] = "none"
  /\ LET L == LiveDerived(m) IN
       status' = [x \in Ids |->
                    IF x = m THEN "superseded"
                    ELSE IF x = r THEN "live"
                    ELSE IF x \in L THEN "retracted"
                    ELSE status[x]]
  /\ kind' = [kind EXCEPT ![r] = "note"]
  /\ scope' = [scope EXCEPT ![r] = scope[m]]
  /\ by' = [by EXCEPT ![m] = r]
  /\ last' = <<"supersede", m>>
  /\ UNCHANGED <<sources, origin>>

(* redact and sweep: any memory that is not redacted, with its whole derived closure, *)
(* promoted copies included (redactionPlan, redactWithDerived).                       *)
Redact(m) ==
  /\ status[m] \notin {"none", "redacted"}
  /\ SetStatus({m} \cup Closure(m, TRUE), "redacted")
  /\ last' = <<"redact", m>>
  /\ UNCHANGED <<kind, scope, sources, origin, by>>

(* An import's redact line for a memory known only from the file: a tombstone with no *)
(* text, which nothing in the store derives from (src/transfer.ts, redact case).       *)
Tombstone(m, s) ==
  /\ status[m] = "none"
  /\ status' = [status EXCEPT ![m] = "redacted"]
  /\ scope' = [scope EXCEPT ![m] = s]
  /\ last' = <<"tombstone", m>>
  /\ UNCHANGED <<kind, sources, origin, by>>

Next ==
  \/ \E m \in Ids, s \in Scopes : Note(m, s) \/ Tombstone(m, s)
  \/ \E m \in Ids, S \in SUBSET Ids, s \in Scopes : Summarize(m, S, s)
  \/ \E m, o \in Ids, s \in Scopes : Promote(m, o, s)
  \/ \E m \in Ids : Retract(m) \/ Redact(m)
  \/ \E m, r \in Ids : Supersede(m, r)

Spec == Init /\ [][Next]_vars

-----------------------------------------------------------------------------
TypeOK ==
  /\ status \in [Ids -> Statuses]
  /\ kind \in [Ids -> Kinds]
  /\ scope \in [Ids -> Scopes]
  /\ sources \in [Ids -> SUBSET Ids]
  /\ origin \in [Ids -> Ids \cup {NoId}]
  /\ by \in [Ids -> Ids \cup {NoId}]

(* A live summary carries only live facts: every source of it is live. *)
LiveSummarySourcesLive ==
  \A d \in Ids : (status[d] = "live" /\ kind[d] = "summary") =>
                   \A x \in sources[d] : status[x] = "live"

(* A redaction reaches everything derived from the memory, transitively, copies included. *)
(* promote's replay relies on it: "the origin is never redacted while its copy is not".   *)
RedactionCoversDerived ==
  \A x, d \in Ids : (status[x] = "redacted" /\ DerivesFrom(d, x)) => status[d] = "redacted"

(* Nothing is derived from a memory that was not live when the derived one was written. *)
SummariesShareScope ==
  \A d \in Ids : kind[d] = "summary" => \A x \in sources[d] : scope[x] = scope[d]

SupersededWellFormed ==
  \A m \in Ids : status[m] = "superseded" =>
    /\ kind[m] # "summary"
    /\ by[m] \in Ids /\ status[by[m]] # "none"
    /\ kind[by[m]] = "note" /\ scope[by[m]] = scope[m]

(* No status ever goes back to live, and redacted is final. *)
NoResurrection ==
  [][\A m \in Ids :
       /\ status[m] \in {"retracted", "superseded", "redacted"} => status'[m] # "live"
       /\ status[m] = "redacted" => status'[m] = "redacted"]_vars

(* Retract and supersede change only live memories, to retracted (or the target to       *)
(* superseded), and never a promoted copy other than the target: a copy lives in a scope  *)
(* with its own owners.                                                                    *)
RetractStaysInScope ==
  [][last'[1] \in {"retract", "supersede"} =>
       \A x \in Ids : status'[x] # status[x] =>
         \/ x = last'[2]
         \/ (last'[1] = "supersede" /\ status[x] = "none")
         \/ (status[x] = "live" /\ status'[x] = "retracted" /\ kind[x] # "copy")]_vars
=============================================================================
