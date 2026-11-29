-------------------------- MODULE ErasureDelivery --------------------------
(***************************************************************************)
(* M2: erasure of one memory's text from the carriers that received it.   *)
(*                                                                         *)
(* Exposure (src/relembra.ts exposed): a reader renders, then the store    *)
(* records that its carrier received the memory (recordExposure), then    *)
(* the reader returns the text only if the memory was not redacted by     *)
(* then; otherwise it renders again, at most MaxAttempts times.           *)
(* Redaction (redactOne): in one store transaction, read the memory's     *)
(* exposures, write the tombstone and the outbox row naming them, and one *)
(* pending row per carrier (putErasure).                                  *)
(*   - SQLite (src/sqlite/index.ts recordExposure): the insert is one      *)
(*     autocommit statement behind the write lock that the redaction's    *)
(*     BEGIN IMMEDIATE holds; the tombstone check is a later statement.    *)
(*     Exposure rows are never deleted, so the count read before the      *)
(*     insert can only make it skip rows that exist for good.             *)
(*   - Postgres (src/postgres/index.ts): recorders hold a shared advisory  *)
(*     lock from before the insert to their commit, after the tombstone   *)
(*     check; the redaction's exposures read takes it exclusively, under  *)
(*     READ COMMITTED, so that read sees every recorder that committed.   *)
(*   - "none": no lock at all, the positive control.                      *)
(*                                                                         *)
(* Delivery (deliverErasures): read the pending carriers, call the hook,  *)
(* then in one transaction settle each carrier it answered: insert the    *)
(* outcome ON CONFLICT DO NOTHING and delete the pending row.             *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets

CONSTANTS
  Carriers,     \* one reader per carrier
  Deliverers,   \* concurrent deliverErasures calls
  Lock,         \* "sqlite", "postgres" or "none"
  MaxAttempts   \* MAX_RENDER_ATTEMPTS

Outcomes == {"acknowledged", "unsupported"}

VARIABLES
  redacted,   \* the tombstone is committed
  exposures,  \* committed exposure rows (carriers)
  rpc,        \* reader steps
  attempts,
  shared,     \* Postgres: readers holding the shared advisory lock
  dpc,        \* the redaction: "idle", "locked", "read", "done"
  captured,   \* the exposures the redaction read
  outbox,     \* carriers the outbox row names (empty before the redaction commits)
  pending,    \* erasure_pending rows
  settled,    \* erasure_deliveries: carrier -> outcome, or "none"
  vpc,        \* deliverers' steps
  work,       \* the carriers a deliverer read as pending
  answer,     \* the hook's receipt: carrier -> outcome, or "none"
  received,   \* ghost: carriers a reader returned the text to
  doubleSent, \* ghost: two deliverers held the same carrier's work at once
  disagree    \* ghost: a settle's answer differed from the outcome already stored

vars == <<redacted, exposures, rpc, attempts, shared, dpc, captured, outbox, pending,
          settled, vpc, work, answer, received, doubleSent, disagree>>

Init ==
  /\ redacted = FALSE /\ exposures = {}
  /\ rpc = [c \in Carriers |-> "render"] /\ attempts = [c \in Carriers |-> 1]
  /\ shared = {}
  /\ dpc = "idle" /\ captured = {} /\ outbox = {} /\ pending = {}
  /\ settled = [c \in Carriers |-> "none"]
  /\ vpc = [d \in Deliverers |-> "idle"]
  /\ work = [d \in Deliverers |-> {}]
  /\ answer = [d \in Deliverers |-> [c \in Carriers |-> "none"]]
  /\ received = {} /\ doubleSent = FALSE /\ disagree = FALSE

RedactionHoldsLock == dpc \in {"locked", "read"}

ReaderVars == <<rpc, attempts, shared, exposures, received>>
RedactionVars == <<redacted, dpc, captured, outbox, pending>>
DeliveryVars == <<settled, vpc, work, answer, doubleSent, disagree>>

-----------------------------------------------------------------------------
(* render(): a rendering without the memory once it is redacted needs no recording. *)
Render(c) ==
  /\ rpc[c] = "render"
  /\ rpc' = [rpc EXCEPT ![c] = IF redacted THEN "done"
                                ELSE IF Lock = "postgres" THEN "lock" ELSE "insert"]
  /\ UNCHANGED <<attempts, shared, exposures, received, RedactionVars, DeliveryVars>>

LockShared(c) ==
  /\ rpc[c] = "lock" /\ ~RedactionHoldsLock
  /\ shared' = shared \cup {c}
  /\ rpc' = [rpc EXCEPT ![c] = "insert"]
  /\ UNCHANGED <<attempts, exposures, received, RedactionVars, DeliveryVars>>

Insert(c) ==
  /\ rpc[c] = "insert"
  /\ Lock = "sqlite" => ~RedactionHoldsLock      \* waits for the write lock
  /\ exposures' = exposures \cup {c}
  /\ rpc' = [rpc EXCEPT ![c] = "check"]
  /\ UNCHANGED <<attempts, shared, received, RedactionVars, DeliveryVars>>

(* The tombstone check, then (Postgres) commit and release the shared lock. *)
Check(c) ==
  /\ rpc[c] = "check"
  /\ shared' = shared \ {c}
  /\ IF redacted
       THEN /\ rpc' = [rpc EXCEPT ![c] = IF attempts[c] = MaxAttempts THEN "failed" ELSE "render"]
            /\ attempts' = [attempts EXCEPT ![c] = IF @ < MaxAttempts THEN @ + 1 ELSE @]
            /\ UNCHANGED received
       ELSE /\ rpc' = [rpc EXCEPT ![c] = "done"]
            /\ received' = received \cup {c}
            /\ UNCHANGED attempts
  /\ UNCHANGED <<exposures, RedactionVars, DeliveryVars>>

-----------------------------------------------------------------------------
RedactBegin ==
  /\ dpc = "idle"
  /\ Lock = "postgres" => shared = {}            \* the exclusive advisory lock
  /\ dpc' = "locked"
  /\ UNCHANGED <<redacted, captured, outbox, pending, ReaderVars, DeliveryVars>>

RedactRead ==
  /\ dpc = "locked"
  /\ captured' = exposures
  /\ dpc' = "read"
  /\ UNCHANGED <<redacted, outbox, pending, ReaderVars, DeliveryVars>>

RedactCommit ==
  /\ dpc = "read"
  /\ redacted' = TRUE /\ outbox' = captured /\ pending' = captured
  /\ dpc' = "done"
  /\ UNCHANGED <<captured, ReaderVars, DeliveryVars>>

-----------------------------------------------------------------------------
(* pendingErasures: a row is read only while it has pending carriers. *)
DeliverRead(d) ==
  /\ vpc[d] = "idle" /\ pending # {}
  /\ work' = [work EXCEPT ![d] = pending]
  /\ doubleSent' = (doubleSent \/ \E e \in Deliverers \ {d} : work[e] \cap pending # {})
  /\ vpc' = [vpc EXCEPT ![d] = "hook"]
  /\ UNCHANGED <<settled, answer, disagree, ReaderVars, RedactionVars>>

(* The hook answers an outcome or nothing per carrier; a throw answers nothing at all. *)
Hook(d) ==
  /\ vpc[d] = "hook"
  /\ \E r \in [Carriers -> Outcomes \cup {"none"}] :
       /\ \A c \in Carriers \ work[d] : r[c] = "none"
       /\ answer' = [answer EXCEPT ![d] = r]
  /\ vpc' = [vpc EXCEPT ![d] = "settle"]
  /\ UNCHANGED <<settled, work, doubleSent, disagree, ReaderVars, RedactionVars>>

(* One transaction: insert each outcome ON CONFLICT DO NOTHING, delete its pending row. *)
Settle(d) ==
  /\ vpc[d] = "settle"
  /\ LET said == {c \in work[d] : answer[d][c] # "none"} IN
       /\ settled' = [c \in Carriers |->
                        IF c \in said /\ settled[c] = "none" THEN answer[d][c] ELSE settled[c]]
       /\ pending' = pending \ said
       /\ disagree' = (disagree \/ \E c \in said :
                         settled[c] # "none" /\ settled[c] # answer[d][c])
  /\ vpc' = [vpc EXCEPT ![d] = "idle"]
  /\ work' = [work EXCEPT ![d] = {}]
  /\ answer' = [answer EXCEPT ![d] = [c \in Carriers |-> "none"]]
  /\ UNCHANGED <<doubleSent, redacted, dpc, captured, outbox, ReaderVars>>

Next ==
  \/ \E c \in Carriers : Render(c) \/ LockShared(c) \/ Insert(c) \/ Check(c)
  \/ RedactBegin \/ RedactRead \/ RedactCommit
  \/ \E d \in Deliverers : DeliverRead(d) \/ Hook(d) \/ Settle(d)

Spec == Init /\ [][Next]_vars

-----------------------------------------------------------------------------
TypeOK ==
  /\ redacted \in BOOLEAN /\ exposures \subseteq Carriers /\ received \subseteq Carriers
  /\ outbox \subseteq Carriers /\ pending \subseteq Carriers
  /\ settled \in [Carriers -> Outcomes \cup {"none"}]
  /\ attempts \in [Carriers -> 1..MaxAttempts]

(* The erasure guarantee: once the memory is redacted, its outbox row names every carrier *)
(* that was given its text.                                                              *)
OutboxNamesEveryCarrier == redacted => received \subseteq outbox

(* Every carrier the outbox names is pending or settled, never both. *)
Accounted ==
  /\ pending \subseteq outbox
  /\ \A c \in Carriers : settled[c] # "none" => c \in outbox /\ c \notin pending
  /\ redacted => \A c \in outbox : c \in pending \/ settled[c] # "none"

(* A stored outcome never changes: the first settle wins. *)
SettledOnce ==
  [][\A c \in Carriers : settled[c] # "none" => settled'[c] = settled[c]]_vars

(* Not guarantees: shown violated by ErasureDelivery-concurrent.cfg, as documented. *)
NoConcurrentSend == ~doubleSent
SettledAsAnswered == ~disagree
=============================================================================
