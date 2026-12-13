---
status: Accepted
id: nanohost_release_recut
date: "2026-12-13"
level: L1
decider: supervisor
ruling: SUP-STAGE3-RECUT-1213
discussion: "cleanroom-host-release-1213; SUP-STAGE3-CLEANROOM-1213; SUP-STAGE3-RECUT-1213"
supersedes: none
---
# NanoHost Stage-3 Release Re-Cut

## Question

How should NanoHost represent internal object release states, standing versus transient resource pool claims, executor cancellation handles, and ambiguous release-transition edges so that every release-by-proof, bounded-escalation, and fencing invariant holds without wire or persisted-format changes?

## Options

- Keep the flat `ReleasingKind`, single `held_pools` vector, and scattered `(FailureResidue, release_attempted)` boolean patches across `HostKernel` and `ObjectExecutorRuntime`, adding one more special case for each review counterexample. Rejected: two patch rounds failed review on the same defect class (`P-15`), because conflating `T12` attempt cancellation into `Releasing`, mixing standing and transient pools, and omitting Stop cancel handles make invalid state combinations representable.
- Reserve one dedicated Stop slot inside `slots + 2` and add wire fields to distinguish pre-release from post-release `unknown` in the same change. Rejected: violates incremental scope (`ENG-ADD-BACK-1212`) and requires a wire-format decision (`L2`); reserved Stop headroom is tracked as a separate follow-up unit while existing `what` and `inspection` fields already distinguish pre-release and post-release `unknown`.
- Re-cut the Host-internal release state sum type, standing/transient pool ledger split, reducer choke points, and `(id, ExecPhase)` off-loop cancel registry behind the unchanged `HostKernel::decide` and wire `HostObjectStatus` boundaries, and clarify the affected `docs/core/nanohost-object-contract.json` rows under `SUP-STAGE3-RECUT-1213`. Chosen.

## Criteria

- Rulings `SUP-STAGE3-CLEANROOM-1213`, `SUP-STAGE3-RECUT-1213`, `ENG-HOST-SCHED-1212`, `ENG-HOST-OFF-LOOP-1212`, `ENG-CLEANROOM-REMIND-1212`, and `ENG-ADD-BACK-1212`.
- [Product Vision](../product-vision.md) and [Engineering Doctrine](../engineering-doctrine.md) principles `D-P1`, `D-P5`, `D-P6`, `D-P8`, `D-P11`, `D-P13`, `D-P15`, and `D-P16`, and ranked trade-offs `RT-1` and `RT-5`.
- [Fault Tolerance](../core/fault-tolerance.md) Release By Proof, Occupancy And Limits, One Owner And One Deadline Per Operation, and Collection Before Loss.
- Root `AGENTS.md` `S-2`, `DA-1`, `Q-2`, `W-12`, `P-12`, `P-13`, and `P-15`.

## Choice

Replace `HostKernel`'s internal release representation with explicit sum-type states (`ReleasingState::{CancellingAttempt, StopQueued, StopRunning, CancellingStopRunning, CancellingStopQueued}`, `Attempting.cancelling_grace_ms`, `UnknownPreRelease`, and `UnknownReleaseFailed`) and split `ManagedObject` pools into `standing_pools` (Sandbox `slot:sandbox` and `vol:*`, released exclusively by `T20` on active absence proof) and `transient_pools` (released whenever the active executor task joins, including `T08`, `T09`, `T10`, `T11`, `T19`, `T20`, and `T21`). Route all withdrawals through one choke point (`advance_toward_absent`) where every Sandbox that ever left `Queued` unconditionally queues `sandbox.release` regardless of `FailureResidue::None`, run-to-completion objects in `unknown` remain `unknown` on `desired_absent`, `desired_absent` is edge-triggered on want advance so `UnknownReleaseFailed` never loops, and `desired_forget` while standing claims are held drives withdrawal until `T20` before deleting. Enforce two-phase `T22 -> T23` deadline escalation uniformly across `StopRunning` and `StopQueued` without extending armed `T12` grace on `T13`, keep `T06` omission revocation permanent for that object ID, fence all executor completions by active `(attempt, ExecPhase)`, key `ObjectExecutorRuntime::cancels` by `(id, ExecPhase)` so `StopObject` registers an off-loop cancel handle woken via `tokio::sync::Notify` within its remaining `deadline_ms` budget, fall back to `spec.storage` and settled pre-materialization Create receipts during `run_sandbox_stop`, and classify pre-mutation cancelled attempts with `want == run` as `Failed { cause: "cancelled", residue: None }` rather than `Absent`.

## Premises

- `HostKernel::decide`, wire `HostObjectStatus` (`attempt: 1`), session/revision validation, and the ReceiptStore persisted format remain unchanged across this re-cut.
- No NanoCore producer relies on re-presenting an omitted `Queued` object ID with `want == run` to undo `T06` revocation; Core derives desired sets solely from durable `nanohost_desired_objects` rows.
- `sandbox.release` shares the existing `configured_slots + 2` aggregate executor cap (`exec:aggregate`) in Stop-first then FIFO order without taking `sandbox-io:*` or extra `vol:*` claims; reserved Stop headroom against long non-Sandbox jobs is deferred to a separate follow-up unit.

## Effects

- [`docs/core/nanohost-object-contract.json`](../core/nanohost-object-contract.json):
  - `resourcePools["exec:aggregate"]`: declares the existing `configured_slots + 2` aggregate concurrent executor cap (`OQ-2`).
  - `transitions[T06]`: marks omission start revocation permanent (`revoke_future_start_permanently`, `OQ-7`).
  - `transitions[T10]`: retains standing Sandbox claims and releases only transient executor claims on `Failed` (`OQ-3`, `I2`, `I3`).
  - `transitions[T13]`: cancels attempt and arms `cancelJoinGraceMs` only when not already cancelling/armed by `T12` (`OQ-5`, `I7`).
  - `transitions[T15]`: routes standing withdrawal through `queue_release` and `schedule_pending` (`I4`, `I5`).
  - `transitions[T17]` and `transitions[T17b]`: splits standing pre-release `failed|unknown -> releasing` (edge-triggered on want advance) from run-to-completion `succeeded|failed -> absent`, keeping run-to-completion `unknown` as `unknown` (`OQ-1`, `OQ-6`).
  - `transitions[T19]` and `transitions[T19b]`: extends cancelling-attempt join to all primary completion events (`effect_done_cancelled_join|effect_done_running|effect_done_succeeded|effect_done_failed|effect_done_unknown`) and omits `start_release` for run-to-completion kinds (`OQ-3`).
  - `transitions[T21]`: adds `release_transient_executors` and `schedule_pending` so a joined failed/cancelled Stop releases its executor slot while retaining standing claims (`OQ-1`).
- `apps/nanohost/src/host_kernel.rs`, `apps/nanohost/src/object_executors.rs`, and `apps/nanohost/src/receipt_store.rs`: implement the re-cut state set, standing/transient pool split, reducer choke points, `(id, ExecPhase)` cancel registry, bounded cancellable `run_sandbox_stop`, and pre-materialization Create receipt lookup.
- [`apps/nanohost/README.md`](../../apps/nanohost/README.md): documents the `exec:aggregate` cap, standing/transient pool split, and cancellable Stop execution.

## Reasoning

Following [`docs/core/lifecycle-contract.json`](../core/lifecycle-contract.json) (transition table as data with explicit guards and actions) and NanoCore's single-writer Control Kernel discipline ([`docs/core/runtime-model.md`](../core/runtime-model.md)), making each control sub-state of `releasing` and pre- versus post-release `unknown` a distinct reducer variant and splitting standing claims from transient executor claims converts all ten invariants (`I1`–`I10`) from ad-hoc boolean checks into structural choke points (`transition_to_absent`, `release_standing_pools`, `advance_toward_absent`, `verify_matching_exec`, `check_deadlines`, `schedule`, and `ObjectExecutorRuntime::register_cancel`) with zero wire or persisted-format churn.
