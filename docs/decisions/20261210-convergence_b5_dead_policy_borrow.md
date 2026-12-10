---
status: Accepted
id: convergence_b5_dead_policy_borrow
date: "2026-12-10"
level: L1
decider: primary (SUPERVISOR) under engineer ruling ENG-DELETE-FIRST-1210
ruling: SUPERVISOR follow-up to SUP-D3R-B5-PATHS-1210 (dead borrow scaffolding)
discussion: "D3R-VAULT caller census after Login Policy proof removal"
supersedes: none
---
# Remove the Unused Policy Borrow Transport

## Question

Does the private borrow and return transport still have a consumer after B-5 removes the Login replacement entry?

## Options

- Keep the unused reader slots, frame handlers, and reservation fences for a future consumer. Rejected: no production request can create a borrower, and Phase R does not inherit the retired transport by default.
- Remove only the unused transport and keep loaded Policy publication, acknowledgement, and readiness. Chosen.

## Criteria

- Engineering Doctrine D-P5, D-P6 and D-P15; AGENTS.md Q-2 and S-2; ENG-DELETE-FIRST-1210.
- Ordinary Core activation and readiness still use their real native owner and original FIFO.

## Choice

Remove the borrow and return frame family, its optional Vault envelope, and its per-opening reader tracking. Keep `runtime-policy-publication` and its loaded publication identity and transition checks. This cleanup does not change how an existing Policy publication succeeds, refuses, or becomes unknown.

## Premises

- The deleted Login activation entry was the sole production constructor for a borrower. The remaining frame handlers call each other but have no initiating request. Tests of the removed transport do not qualify a replacement transport.

## Effects

- `control-store-worker-protocol.ts`: remove the `policyRead` Vault envelope, `ControlPolicyBorrowerSchema`, `ControlPolicyBindingSchema`, `ControlPolicyGrantSchema` and `ControlPolicyBridgeMessageSchema`; keep the publication command and result.
- `control-store-worker-client.ts` and `control-store-worker.ts`: remove `PolicyCall`, `PolicyReadResource`, `NativePolicyRead`, `policyReadState`, per-opening reservation/drain tracking, and borrow/return frame dispatch. Keep ordinary close, commit, owner retirement and readiness handling.
- `scripts/structure-baseline.json`: remove the 21 vanished `multi-module-unit` entries for native borrower preparation, return and completion, and client borrow relay, budgeting and drain. No detector or baseline increase.
- `apps/nanocore/src/storage/README.md`: remove the dead bridge projection.

## Reasoning

Delete the orphaned mechanism after its sole entrance disappears, as in the D3 storage-side cleanup. A shorter close path does not remove a live reservation, because no current request can create one.
