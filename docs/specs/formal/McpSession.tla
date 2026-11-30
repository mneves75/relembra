---------------------------- MODULE McpSession ----------------------------
(***************************************************************************)
(* M5: the `relembra mcp` stdio session (src/cli/mcp.ts, serveMcp).       *)
(*                                                                         *)
(* Two processes share the session state: the reader (the `for await`     *)
(* loop over stdin, which runs receive/triage/notify for one whole line at *)
(* a time) and the worker (which runs queued requests one at a time, in    *)
(* order). A request's tool call is asynchronous, so the reader can read   *)
(* a cancellation between the worker starting a request and writing its   *)
(* answer.                                                                 *)
(*                                                                         *)
(* Abstractions: answers carry no content; MAX_PENDING_REQUESTS is         *)
(* MaxPending; legacy versions are "B" (2025-03-26, the batching one), "O" *)
(* (any other legacy revision) and "X" (a non-string protocolVersion,      *)
(* refused). Modern stateless requests do not touch the session state and  *)
(* are modeled as "call". One batch element runs in one step (its respond  *)
(* and drop check), since the single-request path already models a cancel *)
(* read in between.                                                        *)
(***************************************************************************)
EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS
  MaxIds,       \* request ids are 1..MaxIds
  MaxPending,   \* MAX_PENDING_REQUESTS
  MaxMsgs,      \* lines the client sends before closing stdin
  CancelInit    \* TRUE: the client may cancel initialize (MCP forbids it)

Ids == 1..MaxIds
None == [k |-> "none"]

VARIABLES
  legacy,      \* legacyVersion: "none", "B" or "O"
  queue,       \* queued jobs: requests and batches
  running,     \* the request the worker has started and not finished, or None
  pending,     \* pendingByKey: id -> count of queued or running requests
  pcount,      \* pendingCount
  cancelled,   \* the cancelled set
  replies,     \* immediate replies written and not yet read by the client
  batches,     \* batch lines queued and not yet handled by the worker
               \* (the code's `unflushed` is replies + batches)
  ended,       \* stdin ended
  msgs, nextId, initIds,
  \* ghosts, never read by the implementation's actions
  resp,        \* id -> answers written for it
  accepted,    \* ids that took a request slot
  dropped,     \* ids settled without an answer because they were cancelled
  rejected,    \* ids settled without an answer because their batch was refused
  early,       \* ids whose cancellation was read while they were pending
  earlyQueued, \* ids whose cancellation was read while they were still queued
  executed,    \* ids whose method ran (respond(), the tool call)
  inits        \* initializes that negotiated

vars == <<legacy, queue, running, pending, pcount, cancelled, replies, batches, ended,
          msgs, nextId, initIds, resp, accepted, dropped, rejected, early, earlyQueued, executed, inits>>

Init ==
  /\ legacy = "none" /\ queue = <<>> /\ running = None
  /\ pending = [i \in Ids |-> 0] /\ pcount = 0 /\ cancelled = {}
  /\ replies = 0 /\ batches = 0 /\ ended = FALSE /\ msgs = 0 /\ nextId = 1 /\ initIds = {}
  /\ resp = [i \in Ids |-> 0] /\ accepted = {} /\ dropped = {} /\ rejected = {}
  /\ early = {} /\ earlyQueued = {} /\ executed = {} /\ inits = 0

(* A client never reuses a request id (MCP basic/index: an id MUST NOT have been used before *)
(* in the session), so every request takes the next one.                                    *)
NewIds == {nextId}
Used(i) == nextId + 1
CanSend == ~ended /\ msgs < MaxMsgs /\ replies + batches < MaxPending
Sent == msgs' = msgs + 1

(* settle(key) *)
Settle(p, i) == [p EXCEPT ![i] = @ - 1]
SettleCancelled(p, c, i) == IF p[i] = 1 THEN c \ {i} ELSE c

(* An immediate reply, written at once and flushed when the client reads it. *)
Reply == replies' = replies + 1

-----------------------------------------------------------------------------
(* Reader: one single-line request (initialize or another method). *)
SendRequest(kind, v) ==
  /\ CanSend
  /\ \E i \in NewIds :
       /\ i <= MaxIds
       /\ nextId' = Used(i)
       /\ initIds' = IF kind = "init" THEN initIds \cup {i} ELSE initIds
       /\ IF pcount >= MaxPending
            THEN \* OVERLOADED, never queued
                 /\ Reply /\ resp' = [resp EXCEPT ![i] = @ + 1]
                 /\ UNCHANGED <<queue, pending, pcount, accepted>>
            ELSE /\ queue' = Append(queue, [k |-> kind, id |-> i, v |-> v])
                 /\ pending' = [pending EXCEPT ![i] = @ + 1]
                 /\ pcount' = pcount + 1
                 /\ accepted' = accepted \cup {i}
                 /\ UNCHANGED <<replies, resp>>
  /\ Sent
  /\ UNCHANGED <<legacy, running, cancelled, batches, ended, dropped, rejected, early,
                 earlyQueued, executed, inits>>

(* Reader: notifications/cancelled on its own line (notify). *)
SendCancel ==
  /\ CanSend
  /\ \E i \in 1..(nextId - 1) :
       /\ CancelInit \/ i \notin initIds
       /\ cancelled' = IF pending[i] > 0 THEN cancelled \cup {i} ELSE cancelled
       /\ early' = IF pending[i] > 0 THEN early \cup {i} ELSE early
       /\ earlyQueued' = IF pending[i] > 0 /\ (running = None \/ running.id # i)
                          THEN earlyQueued \cup {i} ELSE earlyQueued
  /\ Sent
  /\ UNCHANGED <<legacy, queue, running, pending, pcount, replies, batches, ended, nextId,
                 initIds, resp, accepted, dropped, rejected, executed, inits>>

(* The revision the first queued initialize that will negotiate sets (the lookahead). *)
Upcoming ==
  LET deciding == {j \in 1..Len(queue) :
                     /\ queue[j].k = "init" /\ queue[j].id \notin cancelled
                     /\ queue[j].v # "X"}
  IN IF deciding = {} THEN "none"
     ELSE queue[CHOOSE j \in deciding : \A l \in deciding : j <= l].v

(* Batch shapes: up to two elements, calls with new ids, cancels of any id sent. *)
Call(i) == [t |-> "call", id |-> i]
Cancel(i) == [t |-> "cancel", id |-> i]
Shapes ==
  LET n == nextId IN
  {<<Call(n)>>, <<Call(n), Call(n + 1)>>, <<Call(n), Cancel(n)>>}
  \cup {<<Cancel(i)>> : i \in 1..(n - 1)}
  \cup {<<Cancel(i), Call(n)>> : i \in 1..(n - 1)}
  \cup {<<Call(n), Cancel(i)>> : i \in 1..(n - 1)}

CallsIn(s) == {s[j].id : j \in {l \in 1..Len(s) : s[l].t = "call"}}

(* Reader: a batch line. *)
SendBatch ==
  /\ CanSend
  /\ \E s \in Shapes :
       /\ \A i \in CallsIn(s) : i <= MaxIds
       /\ \A j \in 1..Len(s) : s[j].t = "cancel" =>
             (CancelInit \/ s[j].id \notin initIds)
       /\ LET mayAccept == legacy = "B" \/ (legacy = "none" /\ Upcoming = "B")
              n == Len(s)
              \* triage in order: which calls take a slot, which are OVERLOADED
              slot1 == s[1].t = "call" /\ pcount < MaxPending
              c1 == IF slot1 THEN 1 ELSE 0
              slot2 == n = 2 /\ s[2].t = "call" /\ pcount + c1 < MaxPending
              slots == {s[j].id : j \in {l \in 1..n :
                          (l = 1 /\ slot1) \/ (l = 2 /\ slot2)}}
              overloaded == CallsIn(s) \ slots
              \* eager cancellations, only once 2025-03-26 is negotiated
              eager == IF legacy = "B"
                         THEN {s[j].id : j \in {l \in 1..n :
                                 s[l].t = "cancel" /\ pending[s[l].id] > 0}}
                         ELSE {}
              elems == [j \in 1..n |-> [t |-> s[j].t, id |-> s[j].id,
                                         slot |-> s[j].id \in slots]]
          IN IF mayAccept
               THEN /\ queue' = Append(queue, [k |-> "batch", elems |-> elems])
                    /\ pending' = [i \in Ids |-> IF i \in slots THEN pending[i] + 1
                                                 ELSE pending[i]]
                    /\ pcount' = pcount + Cardinality(slots)
                    /\ accepted' = accepted \cup slots
                    /\ cancelled' = cancelled \cup eager
                    /\ early' = early \cup eager
                    /\ earlyQueued' = earlyQueued \cup
                         {i \in eager : running = None \/ running.id # i}
                    \* OVERLOADED element answers go out with the batch
                    /\ resp' = [i \in Ids |-> IF i \in overloaded THEN resp[i] + 1
                                              ELSE resp[i]]
                    /\ UNCHANGED rejected
               ELSE \* judged ineligible: no slot, no triage, one error for the line
                    /\ queue' = Append(queue, [k |-> "batch", elems |-> <<>>])
                    /\ rejected' = rejected \cup CallsIn(s)
                    /\ UNCHANGED <<pending, pcount, accepted, cancelled, early, earlyQueued,
                                   resp>>
       /\ nextId' = nextId + Cardinality(CallsIn(s))
  /\ batches' = batches + 1
  /\ Sent
  /\ UNCHANGED <<legacy, running, replies, ended, initIds, dropped, executed, inits>>

(* The client reads one immediate reply. *)
Flush ==
  /\ replies > 0
  /\ replies' = replies - 1
  /\ UNCHANGED <<legacy, queue, running, pending, pcount, cancelled, batches, ended, msgs,
                 nextId, initIds, resp, accepted, dropped, rejected, early, earlyQueued,
                 executed, inits>>

EndInput ==
  /\ ~ended
  /\ ended' = TRUE
  /\ UNCHANGED <<legacy, queue, running, pending, pcount, cancelled, replies, batches, msgs,
                 nextId, initIds, resp, accepted, dropped, rejected, early, earlyQueued,
                 executed, inits>>

-----------------------------------------------------------------------------
(* Worker: take the next single request (runRequest up to its first await). *)
StartRequest ==
  /\ running = None /\ queue # <<>> /\ Head(queue).k # "batch"
  /\ LET r == Head(queue) IN
     /\ queue' = Tail(queue)
     /\ IF r.id \in cancelled
          THEN \* cancelled while queued: settled, no answer
               /\ pending' = Settle(pending, r.id)
               /\ pcount' = pcount - 1
               /\ cancelled' = SettleCancelled(pending, cancelled, r.id)
               /\ dropped' = dropped \cup {r.id}
               /\ UNCHANGED <<running, legacy, inits, executed>>
          ELSE \* respond(): initialize changes the session synchronously
               /\ running' = r
               /\ executed' = executed \cup {r.id}
               /\ IF r.k = "init" /\ legacy = "none" /\ r.v # "X"
                    THEN legacy' = r.v /\ inits' = inits + 1
                    ELSE UNCHANGED <<legacy, inits>>
               /\ UNCHANGED <<pending, pcount, cancelled, dropped>>
  /\ UNCHANGED <<replies, batches, ended, msgs, nextId, initIds, resp, accepted, rejected,
                 early, earlyQueued>>

(* Worker: after the await, the drop check, settle, and the answer. *)
FinishRequest ==
  /\ running # None
  /\ LET r == running IN
     /\ pending' = Settle(pending, r.id)
     /\ pcount' = pcount - 1
     /\ cancelled' = SettleCancelled(pending, cancelled, r.id)
     /\ IF r.id \in cancelled
          THEN dropped' = dropped \cup {r.id} /\ UNCHANGED resp
          ELSE resp' = [resp EXCEPT ![r.id] = @ + 1] /\ UNCHANGED dropped
  /\ running' = None
  /\ UNCHANGED <<legacy, queue, replies, batches, ended, msgs, nextId, initIds, accepted,
                 rejected, early, earlyQueued, executed, inits>>

(* The calls a batch's own cancellations name: only preceding elements. *)
InBatchCancelled(e) ==
  {e[j].id : j \in {l \in 1..Len(e) : e[l].t = "call" /\
     \E m \in (l + 1)..Len(e) : e[m].t = "cancel" /\ e[m].id = e[l].id}}

(* Worker: runBatch, all of it; element answers are written together at the end. *)
RunBatch ==
  /\ running = None /\ queue # <<>> /\ Head(queue).k = "batch"
  /\ LET e == Head(queue).elems
         reqs == {e[j].id : j \in {l \in 1..Len(e) : e[l].t = "call" /\ e[l].slot}}
         inb == InBatchCancelled(e)
         drop == {i \in reqs : i \in inb \/ i \in cancelled}
         answered == reqs \ drop
     IN /\ queue' = Tail(queue)
        /\ pending' = [i \in Ids |-> IF i \in reqs THEN pending[i] - 1 ELSE pending[i]]
        /\ pcount' = pcount - Cardinality(reqs)
        /\ cancelled' = {i \in cancelled : i \in reqs => pending[i] > 1}
        /\ IF legacy # "B" \/ Len(e) = 0
             THEN \* "Invalid request" for the whole line
                  /\ rejected' = rejected \cup reqs
                  /\ UNCHANGED <<resp, dropped, executed>>
             ELSE /\ resp' = [i \in Ids |-> IF i \in answered THEN resp[i] + 1 ELSE resp[i]]
                  /\ dropped' = dropped \cup drop
                  /\ executed' = executed \cup answered
                  /\ UNCHANGED rejected
  /\ batches' = batches - 1
  /\ UNCHANGED <<legacy, running, replies, ended, msgs, nextId, initIds, accepted, early,
                 earlyQueued, inits>>

Done ==
  /\ ended /\ queue = <<>> /\ running = None /\ replies = 0 /\ batches = 0
  /\ UNCHANGED vars

Next ==
  \/ SendRequest("init", "B") \/ SendRequest("init", "O") \/ SendRequest("init", "X")
  \/ SendRequest("call", "-")
  \/ SendCancel \/ SendBatch \/ Flush \/ EndInput
  \/ StartRequest \/ FinishRequest \/ RunBatch
  \/ Done

Spec == Init /\ [][Next]_vars

-----------------------------------------------------------------------------
(* Invariants *)
TypeOK ==
  /\ legacy \in {"none", "B", "O"}
  /\ pcount \in 0..MaxPending
  /\ replies \in 0..MaxPending /\ batches \in 0..MaxPending
  /\ replies + batches <= MaxPending

(* pendingCount is the number of requests queued or running, and is bounded. *)
QueuedOrRunning ==
  LET singles == {j \in 1..Len(queue) : queue[j].k # "batch"}
      inBatch(j) == Cardinality({l \in 1..Len(queue[j].elems) :
                       queue[j].elems[l].t = "call" /\ queue[j].elems[l].slot})
      batchSlots[j \in 0..Len(queue)] ==
        IF j = 0 THEN 0
        ELSE batchSlots[j - 1] + (IF queue[j].k = "batch" THEN inBatch(j) ELSE 0)
  IN Cardinality(singles) + batchSlots[Len(queue)] + (IF running = None THEN 0 ELSE 1)

PendingAccounting ==
  /\ pcount = QueuedOrRunning
  /\ pcount <= MaxPending

(* Cancellations only mark requests still pending. *)
CancelledArePending == \A i \in cancelled : pending[i] > 0

(* The session negotiates at most once. *)
NegotiatesOnce == inits <= 1

(* No request is answered twice. *)
AtMostOneAnswer == \A i \in Ids : resp[i] <= 1

(* A request whose cancellation the server read while it was pending gets no answer. *)
CancelledGetNoAnswer == \A i \in early : resp[i] = 0

(* A request whose cancellation was read while it was still queued never runs. *)
CancelledQueuedNeverRun == earlyQueued \cap executed = {}

(* A negotiated session answered its initialize (fails only if a client cancels it). *)
InitAnswered ==
  (legacy # "none" /\ running = None) => \E i \in initIds : resp[i] >= 1

(* At the end of input every request that took a slot was answered, dropped as cancelled, *)
(* or refused with its batch line.                                                         *)
NothingLost ==
  (ended /\ queue = <<>> /\ running = None) =>
    /\ pcount = 0
    /\ \A i \in accepted : resp[i] >= 1 \/ i \in dropped \/ i \in rejected
=============================================================================
