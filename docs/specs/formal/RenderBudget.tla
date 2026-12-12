--------------------------- MODULE RenderBudget ---------------------------
EXTENDS Naturals, Sequences
CONSTANTS Limit, Rows, CheckTail
VARIABLES phase, remaining, wake, seen, written, invalid, refused
vars == <<phase, remaining, wake, seen, written, invalid, refused>>

Init == /\ phase = "full" /\ remaining = Limit /\ wake \in BOOLEAN
        /\ seen = 0 /\ written = <<>> /\ invalid = FALSE /\ refused = FALSE

(* Each cost includes the line separator. A failed full line may still fit as an id. *)
Read(full, index, bad) ==
  LET fits == phase = "full" /\ full <= remaining
      indexed == ~fits /\ wake /\ phase # "validate" /\ index <= remaining
      cost == IF fits THEN full ELSE IF indexed THEN index ELSE 0
  IN /\ seen < Rows /\ ~refused
     /\ seen' = seen + 1 /\ UNCHANGED wake
     /\ invalid' = (invalid \/ bad)
     /\ refused' = (bad /\ (phase # "validate" \/ CheckTail))
     /\ phase' = IF fits THEN "full" ELSE IF indexed THEN "index" ELSE "validate"
     /\ remaining' = remaining - cost
     /\ written' = IF cost = 0 THEN written ELSE Append(written, <<seen + 1, cost>>)

Next == (\E f \in 1..4, i \in 1..3, b \in BOOLEAN : Read(f, i, b))
        \/ ((refused \/ seen = Rows) /\ UNCHANGED vars)
Spec == Init /\ [][Next]_vars

RECURSIVE Used(_)
Used(s) == IF s = <<>> THEN 0 ELSE Head(s)[2] + Used(Tail(s))
Conserved == remaining \in 0..Limit /\ remaining + Used(written) = Limit
Prefix == \A k \in 1..Len(written) : written[k][1] = k
ValidateAll == invalid => refused
=============================================================================
