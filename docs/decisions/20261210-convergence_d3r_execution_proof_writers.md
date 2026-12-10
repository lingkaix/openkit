---
status: Accepted
id: convergence_d3r_execution_proof_writers
date: "2026-12-10"
level: L1
decider: primary (SUPERVISOR), under engineer ruling ENG-DELETE-FIRST-1210
ruling: SUP-D3R-EXEC-SCOPE-1210
supersedes: none
discussion: "Convergence Phase D remaining execution deletion brief"
---
# Remove Extra Execution Proof Writers

## Question

Which execution proof steps can be removed without dropping a send claim, losing an accepted result, or authorizing an effect without proof?

## Options

- Delete steps by kind. Rejected: both internal proofs and effect records use the same kinds.
- Remove the extra writer routes and keep the authority and retained readers. Chosen.

## Criteria

- M2: no durable claim means no send. Do not replay or rewrite retained history.
- D3: restart interrupts and keeps exclusion.
- DA-1 and DA-2: no persisted shape or reader change.

## Choice

Remove the new Sandbox release-refusal fence writer. Its optional poll route refuses before it records a fence, drains a Sandbox, or dispatches an operation. Keep readers and guarded handoff of an existing order. Remove the uncalled Workspace writers that synthesized covered collection loss and cancelled a sealed inspection in two stages. Keep the exact Stop outcome writer and the readers of old loss and sealed-inspection evidence.

Keep the scheduler claim and all lifecycle rows used to project the latest clock, outcome, fence, and `resolve-setup` retirement selection. Keep outbound intent and accepted inbound outcome writers even when they use an inspection or release kind.

## Premises

- D3R-M2-P1: the two removed Workspace commands have no serving caller. Their evidence readers do not require either writer.
- D3R-M2-P2: the optional bound-refusal route cannot drain or dispatch if the Core owner refuses to order retirement.
- D3R-M2-P3: the attempt projection derives authority facts from the retained lifecycle rows. Step kind alone does not identify dead bookkeeping.

## Effects

- `ControlExecutionJournalInputSchema` no longer admits covered-collection-loss or sealed-inspection settlement commands. Retained step decoders and collection-loss evidence readers remain unchanged.
- The Core and Native admission path still refuses an incompatible poll before carriage. The optional order route returns the existing owner-unavailable response rather than creating a fence.
- `scripts/structure-baseline.json` drops the two vanished release-refusal writer units. No baseline count increases.

## Reasoning

A removed proof writer must not turn uncertainty into permission. The retained outcome evidence can still support its independent, exact reader without authorizing a new proof or send.
