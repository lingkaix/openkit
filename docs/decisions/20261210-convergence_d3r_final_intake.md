---
status: Accepted
id: convergence_d3r_final_intake
date: "2026-12-10"
level: L1
decider: primary (SUPERVISOR), under engineer ruling ENG-DELETE-FIRST-1210
ruling: SUP-D3R-EXEC-SCOPE-1210 and SUP-D3R-EXEC-WIRING-1210
supersedes: none
discussion: "Convergence Phase D remaining execution deletion brief"
---
# Refuse an Unapplied Worker Final Without Holding Its Intake

## Question

Which Worker final occurrences can the Core owner acknowledge before Phase R adds distinct outcome rows?

## Options

- Resume an incomplete intake or pass a diagnostic hold to the close owner. Rejected: neither is an applied result or a durable outcome for a new arrival.
- Apply the first eligible final, read back the exact applied result on retry, and refuse the rest. Chosen.

## Criteria

- M6b: the existing ledger and its receipt still decide applied results.
- S-1 and B-5 (`SUP-D3RE-REPLAY-AUTH-1210`): a retry must still pass current authorization before readback.
- M2 and D3: do not replay a retained intent. Do not change held exclusion on restart.
- DA-1 and DA-2: keep retained evidence readable; do not change record shapes.

## Choice

The NanoHost binding verifies the original Core and Native evidence before posting a write. A first eligible final takes the existing Core intake, Native settlement, and Core observation path. The Worker sees success only after the applied receipt commits. An exact retry reads the original applied receipt and the two sequence results without posting. An incomplete, stale, unknown, or conflicting final is refused. A valid final for a closing cancellation still requires its original cancellation evidence. The Core writer repeats the preflight before it records intake.

## Premises

- D3R-M6B-P1: the Core receipt and Native final tuple together identify the applied result. A Core intake without the completed result does not identify one.
- D3R-M6B-P2: the simulator already uses a separate final writer and does not require this preflight.

## Effects

- The Core final owner checks the original grant deadline at transaction entry before either first intake or applied readback. An exact retry at or after that deadline is refused without a post.
- The composition root passes the shared Core verifier to `NanoHostOwnerReaders`. A missing verifier refuses intake. There is no new value import from the worker client to the Core journal.
- The final evidence reader returns a verified result or refuses. A missing Native final row alone proves no absence of other evidence. Live closeout keeps the original placement, lineage, sequence, and receipt checks.
- Non-final callers use their own recovery dispositions when the final-evidence reader refuses. Recovery close and administrator abandonment do not classify that refusal as a SQL failure. Grant removal reports completed revocation and cleanup. If final evidence is unavailable, it keeps the already-stale Session under the original Turn's close owner and does not change attempt exclusions.
- The simulator path, admitted cancellation path, and retained result shapes stay in place. `scripts/structure-baseline.json` drops the vanished final-readback hold unit.

## Reasoning

An acknowledged result is durable. A lost acknowledgement must not force a write to settle the same final again. Missing evidence must not grant another attempt at the effect or replace a committed result.
