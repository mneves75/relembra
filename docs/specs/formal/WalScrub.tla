------------------------------ MODULE WalScrub ------------------------------
(***************************************************************************)
(* WAL scrub counter and handle lifecycle state machine                    *)
(* (src/sqlite/index.ts: openSqliteStore, scrubWal, transaction, close).   *)
(*                                                                         *)
(* Two concurrent handles share one SQLite WAL file and the single         *)
(* wal_scrub(redacted, scrubbed) row. A redaction raises `redacted` inside *)
(* its transaction, leaving pre-redaction page images in `walFrames`. A    *)
(* scrubber reads `redacted` BEFORE running PRAGMA wal_checkpoint(TRUNCATE)*)
(* and raises `scrubbed` only to max(scrubbed, before), so a redaction     *)
(* committed after the truncation stays pending (`redacted > scrubbed`).   *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets

CONSTANTS
  Handles,
  MaxRedactions,
  BuggyClear    \* TRUE: clearScrub writes current `redacted` instead of `before`

HandleStates == {"open", "closing", "closed"}
Pcs == {
  "idle",
  "in_redact_tx",
  "scrub_read",
  "scrub_truncate",
  "scrub_clear",
  "scrub_retruncate",
  "scrub_check",
  "closed"
}

VARIABLES
  redacted,
  scrubbed,
  walFrames,
  writeLock,
  readerActive,
  hState,
  pc,
  before,
  isClosing,
  truncatedClean,
  closeThrewError,
  missedPendingOnClose

vars == <<redacted, scrubbed, walFrames, writeLock, readerActive, hState, pc,
          before, isClosing, truncatedClean, closeThrewError, missedPendingOnClose>>

Init ==
  /\ redacted = 0
  /\ scrubbed = 0
  /\ walFrames = {}
  /\ writeLock = "none"
  /\ readerActive = FALSE
  /\ hState = [h \in Handles |-> "open"]
  /\ pc = [h \in Handles |-> "idle"]
  /\ before = [h \in Handles |-> 0]
  /\ isClosing = [h \in Handles |-> FALSE]
  /\ truncatedClean = [h \in Handles |-> FALSE]
  /\ closeThrewError = [h \in Handles |-> FALSE]
  /\ missedPendingOnClose = FALSE

ReaderStart ==
  /\ ~readerActive
  /\ readerActive' = TRUE
  /\ UNCHANGED <<redacted, scrubbed, walFrames, writeLock, hState, pc,
                 before, isClosing, truncatedClean, closeThrewError, missedPendingOnClose>>

ReaderRelease ==
  /\ readerActive
  /\ readerActive' = FALSE
  /\ UNCHANGED <<redacted, scrubbed, walFrames, writeLock, hState, pc,
                 before, isClosing, truncatedClean, closeThrewError, missedPendingOnClose>>

BeginRedact(h) ==
  /\ hState[h] = "open"
  /\ pc[h] = "idle"
  /\ redacted < MaxRedactions
  /\ writeLock = "none"
  /\ writeLock' = h
  /\ pc' = [pc EXCEPT ![h] = "in_redact_tx"]
  /\ UNCHANGED <<redacted, scrubbed, walFrames, readerActive, hState,
                 before, isClosing, truncatedClean, closeThrewError, missedPendingOnClose>>

CommitRedact(h) ==
  /\ pc[h] = "in_redact_tx"
  /\ writeLock = h
  /\ redacted' = redacted + 1
  /\ walFrames' = walFrames \cup {redacted + 1}
  /\ writeLock' = "none"
  /\ pc' = [pc EXCEPT ![h] = "scrub_read"]
  /\ isClosing' = [isClosing EXCEPT ![h] = FALSE]
  /\ UNCHANGED <<scrubbed, readerActive, hState, before, truncatedClean,
                 closeThrewError, missedPendingOnClose>>

(* A non-redaction commit (or background check) notices pending > 0 and runs scrubWal. *)
CommitOtherScrub(h) ==
  /\ hState[h] = "open"
  /\ pc[h] = "idle"
  /\ redacted > scrubbed
  /\ pc' = [pc EXCEPT ![h] = "scrub_read"]
  /\ isClosing' = [isClosing EXCEPT ![h] = FALSE]
  /\ UNCHANGED <<redacted, scrubbed, walFrames, writeLock, readerActive, hState,
                 before, truncatedClean, closeThrewError, missedPendingOnClose>>

BeginClose(h) ==
  /\ hState[h] = "open"
  /\ pc[h] = "idle"
  /\ IF redacted > scrubbed
       THEN /\ hState' = [hState EXCEPT ![h] = "closing"]
            /\ pc' = [pc EXCEPT ![h] = "scrub_read"]
            /\ isClosing' = [isClosing EXCEPT ![h] = TRUE]
            /\ UNCHANGED <<closeThrewError, missedPendingOnClose>>
       ELSE /\ hState' = [hState EXCEPT ![h] = "closed"]
            /\ pc' = [pc EXCEPT ![h] = "closed"]
            /\ isClosing' = [isClosing EXCEPT ![h] = FALSE]
            /\ closeThrewError' = [closeThrewError EXCEPT ![h] = FALSE]
            /\ missedPendingOnClose' = (missedPendingOnClose \/ (walFrames # {}))
  /\ UNCHANGED <<redacted, scrubbed, walFrames, writeLock, readerActive,
                 before, truncatedClean>>

ScrubRead(h) ==
  /\ pc[h] = "scrub_read"
  /\ before' = [before EXCEPT ![h] = redacted]
  /\ truncatedClean' = [truncatedClean EXCEPT ![h] = FALSE]
  /\ pc' = [pc EXCEPT ![h] = "scrub_truncate"]
  /\ UNCHANGED <<redacted, scrubbed, walFrames, writeLock, readerActive, hState,
                 isClosing, closeThrewError, missedPendingOnClose>>

ScrubTruncate(h) ==
  /\ pc[h] = "scrub_truncate"
  /\ IF ~readerActive /\ writeLock = "none"
       THEN /\ walFrames' = {}
            /\ truncatedClean' = [truncatedClean EXCEPT ![h] = TRUE]
            /\ pc' = [pc EXCEPT ![h] = "scrub_clear"]
       ELSE /\ truncatedClean' = [truncatedClean EXCEPT ![h] = FALSE]
            /\ pc' = [pc EXCEPT ![h] = "scrub_check"]
            /\ UNCHANGED walFrames
  /\ UNCHANGED <<redacted, scrubbed, writeLock, readerActive, hState,
                 before, isClosing, closeThrewError, missedPendingOnClose>>

ScrubClear(h) ==
  /\ pc[h] = "scrub_clear"
  /\ writeLock = "none"
  /\ LET target == IF BuggyClear THEN redacted ELSE before[h] IN
       scrubbed' = IF target > scrubbed THEN target ELSE scrubbed
  /\ pc' = [pc EXCEPT ![h] = "scrub_retruncate"]
  /\ UNCHANGED <<redacted, walFrames, writeLock, readerActive, hState,
                 before, isClosing, truncatedClean, closeThrewError, missedPendingOnClose>>

ScrubRetruncate(h) ==
  /\ pc[h] = "scrub_retruncate"
  /\ IF ~readerActive /\ writeLock = "none"
       THEN walFrames' = {}
       ELSE UNCHANGED walFrames
  /\ pc' = [pc EXCEPT ![h] = "scrub_check"]
  /\ UNCHANGED <<redacted, scrubbed, writeLock, readerActive, hState,
                 before, isClosing, truncatedClean, closeThrewError, missedPendingOnClose>>

ScrubCheck(h) ==
  /\ pc[h] = "scrub_check"
  /\ LET pending == (redacted > scrubbed) IN
       IF isClosing[h]
         THEN /\ hState' = [hState EXCEPT ![h] = "closed"]
              /\ pc' = [pc EXCEPT ![h] = "closed"]
              /\ closeThrewError' = [closeThrewError EXCEPT ![h] = pending]
              /\ missedPendingOnClose' = (missedPendingOnClose \/ (~pending /\ walFrames # {}))
              /\ isClosing' = [isClosing EXCEPT ![h] = FALSE]
         ELSE /\ pc' = [pc EXCEPT ![h] = "idle"]
              /\ UNCHANGED <<hState, closeThrewError, missedPendingOnClose, isClosing>>
  /\ UNCHANGED <<redacted, scrubbed, walFrames, writeLock, readerActive,
                 before, truncatedClean>>

Reopen(h) ==
  /\ hState[h] = "closed"
  /\ pc[h] = "closed"
  /\ hState' = [hState EXCEPT ![h] = "open"]
  /\ closeThrewError' = [closeThrewError EXCEPT ![h] = FALSE]
  /\ isClosing' = [isClosing EXCEPT ![h] = FALSE]
  /\ pc' = [pc EXCEPT ![h] = IF redacted > scrubbed THEN "scrub_read" ELSE "idle"]
  /\ UNCHANGED <<redacted, scrubbed, walFrames, writeLock, readerActive,
                 before, truncatedClean, missedPendingOnClose>>

Next ==
  \/ ReaderStart
  \/ ReaderRelease
  \/ \E h \in Handles :
       \/ BeginRedact(h)
       \/ CommitRedact(h)
       \/ CommitOtherScrub(h)
       \/ BeginClose(h)
       \/ ScrubRead(h)
       \/ ScrubTruncate(h)
       \/ ScrubClear(h)
       \/ ScrubRetruncate(h)
       \/ ScrubCheck(h)
       \/ Reopen(h)

Spec == Init /\ [][Next]_vars

-----------------------------------------------------------------------------
TypeOK ==
  /\ redacted \in 0..MaxRedactions
  /\ scrubbed \in 0..MaxRedactions
  /\ walFrames \subseteq (1..MaxRedactions)
  /\ writeLock \in Handles \cup {"none"}
  /\ readerActive \in BOOLEAN
  /\ hState \in [Handles -> HandleStates]
  /\ pc \in [Handles -> Pcs]
  /\ before \in [Handles -> 0..MaxRedactions]
  /\ isClosing \in [Handles -> BOOLEAN]
  /\ truncatedClean \in [Handles -> BOOLEAN]
  /\ closeThrewError \in [Handles -> BOOLEAN]
  /\ missedPendingOnClose \in BOOLEAN

ScrubbedNeverExceedsRedacted ==
  scrubbed <= redacted

NoLostScrub ==
  \A k \in walFrames : k > scrubbed

TruncatedImpliesNoUnscrubbedBeforeMark ==
  \A k \in (1..MaxRedactions) : k <= scrubbed => k \notin walFrames

PendingDetectedAfterFailedClose ==
  ~missedPendingOnClose
=============================================================================
