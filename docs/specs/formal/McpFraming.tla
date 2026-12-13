--------------------------- MODULE McpFraming --------------------------
EXTENDS Naturals, Sequences
CONSTANTS Cap, OwnBytes
VARIABLES phase, held, expected
vars == <<phase, held, expected>>

\* Two representative bytes suffice to distinguish ownership from aliasing.
Init == /\ phase = "accumulating" /\ held = <<>> /\ expected = <<>>

Receive(b) ==
    /\ phase = "accumulating"
    /\ IF Len(held) = Cap
          THEN /\ phase' = "discarding" /\ held' = <<>> /\ expected' = <<>>
          ELSE /\ phase' = phase /\ held' = Append(held, b) /\ expected' = Append(expected, b)

\* Once push returns the producer may reuse its storage. Model a write to one byte.
Reuse ==
    /\ ~OwnBytes
    /\ \E i \in 1..Len(held) : held' = [held EXCEPT ![i] = 1 - @]
    /\ UNCHANGED <<phase, expected>>

\* Either newline or EOF resets the splitter. Decoding is checked separately.
Reset == /\ phase' = "accumulating" /\ held' = <<>> /\ expected' = <<>>
Next == (\E b \in {0, 1} : Receive(b)) \/ Reuse \/ Reset
Spec == Init /\ [][Next]_vars

Bounded == /\ phase \in {"accumulating", "discarding"} /\ Len(held) <= Cap
           /\ (phase = "discarding" => held = <<>>)
Owned == held = expected
=============================================================================
