---
status: Accepted
id: nanohost_cancel_unjoined_pinning
date: "2026-12-13"
level: L1
decider: supervisor
ruling: SUP-HOST-X2-1213
discussion: "reframe-compare-1213 section X2; SUP-HOST-X2-1213"
supersedes: none
---
# NanoHost Unjoined Cancel Pinning and Late-Tick Retention

## Question

Should NanoHost end the entire Runtime Epoch generation when a single cancelled executor fails to join within `cancelJoinGraceMs` (`T14`, `T23`) or when an owner review tick arrives late (`T24`), or should it keep the unjoined task's resource tokens pinned until actual exit while preserving healthy sibling work on the Host?

## Options

- Keep `T14`, `T23`, and `T24` ending the Host generation on cancel-join grace expiry or a late owner tick. Rejected: a single slow or stuck backend call or one transient owner-loop scheduling delay tears down every healthy Sandbox on the Host, violating `ENG-CAPABILITY-FIRST-1206` even though executors already enforce their own absolute `deadline_at` at every physical contact gate.
- Release the unjoined task's resource tokens when `cancelJoinGraceMs` expires so waiting objects can reuse the slot or volume immediately. Rejected: violates [Fault Tolerance](../core/fault-tolerance.md) Release By Proof; an unjoined task may still mutate the Sandbox or volume, so tokens must never be released by elapsed time alone.
- Keep all resource claims (`exec:aggregate`, executor kind pools, `obj:*`, `sandbox-io:*`, and Sandbox standing `slot:sandbox` and `vol:*`) pinned until the task really exits (`T14` transitions `attempting` to `unknown` with `cancel_unjoined`, `T23` stays in `releasing` with `step = "cancel_unjoined"`), and delete `T24` and `ownerReviewMaxIntervalMs` so a late tick simply processes overdue deadlines without ending the generation. Chosen.

## Criteria

- Ruling `SUP-HOST-X2-1213` (three-way reframe comparison `reframe-compare-1213.md`, section X2) and `ENG-CAPABILITY-FIRST-1206`.
- [Product Vision](../product-vision.md) and [Engineering Doctrine](../engineering-doctrine.md) principles `D-P5`, `D-P6`, `D-P11`, `D-P13`, and `D-P15`, and ranked trade-off `RT-1`.
- [Fault Tolerance](../core/fault-tolerance.md) Release By Proof, Occupancy And Limits, and One Owner And One Deadline Per Operation.
- Root `AGENTS.md` `DA-1`, `P-12`, and `P-13`.

## Choice

Update `docs/core/nanohost-object-contract.json` so `T14` transitions `attempting` to `unknown` (`actions: ["retain_all_claims_until_join", "record_cancel_unjoined", "send_sync"]`) and `T23` keeps `releasing` (`actions: ["retain_all_claims_until_join", "record_cancel_unjoined", "send_sync"]`) with no generation end, and delete `T24` and `bounds.ownerReviewMaxIntervalMs`. Mirror those rules in `apps/nanohost/src/object_contract.rs` and `apps/nanohost/src/host_kernel.rs` by removing `OWNER_REVIEW_MAX_INTERVAL_MS` and the `owner_review_missed` generation-end check, adding `ObjectPhaseState::UnknownCancelUnjoined` (carrying the live `exec_id` so `active_executor_count`, `transient_pools`, `standing_pools`, and `verify_matching_exec` remain pinned until the executor actually finishes and `can_forget` stays false), and tracking `unjoined: bool` on cancelling `ReleasingState` variants so `T23` records `step = "cancel_unjoined"` once while keeping all claims pinned and allowing healthy sibling objects to progress.

## Premises

- Every off-loop executor checks its immutable absolute `deadline_at` at its post-lock Effect-Start Gate (`ExecCtx` / `EffectGate`), so a delayed reducer tick cannot cause late physical contact.
- The wire `HostObjectInventory.health.ownerReviewLagMs` observation field and all persisted receipt formats remain unchanged.
- An explicit Host restart (parent process exit / Epoch replacement) remains the sole non-join release path for a permanently wedged task.

## Effects

- [`docs/core/nanohost-object-contract.json`](../core/nanohost-object-contract.json):
  - `bounds.ownerReviewMaxIntervalMs`: deleted.
  - `transitions[T14]`: target changed from `generation_end` to `unknown`, actions changed to `["retain_all_claims_until_join", "record_cancel_unjoined", "send_sync"]`.
  - `transitions[T23]`: target changed from `generation_end` to `releasing`, actions changed to `["retain_all_claims_until_join", "record_cancel_unjoined", "send_sync"]`.
  - `transitions[T24]`: deleted (`tick_owner_review_missed`).
- `apps/nanohost/src/object_contract.rs`: removes `OWNER_REVIEW_MAX_INTERVAL_MS`.
- `apps/nanohost/src/host_kernel.rs`: removes `T24` `owner_review_missed` generation end, implements `T14` (`ObjectPhaseState::UnknownCancelUnjoined`) and `T23` (`Releasing` with `step = "cancel_unjoined"`) without `EndGeneration` while keeping all resource tokens pinned until real executor exit.
- [`apps/nanohost/README.md`](../../apps/nanohost/README.md): documents `(id, exec_id)` cancel handles, post-lock Effect-Start Gates, and unjoined cancel pinning (`T14`/`T23`).
- [`docs/INDEX.md`](../INDEX.md): regenerated to index this decision record.

## Reasoning

Ending the entire Host generation on a single slow cancellation or delayed tick turns an isolated backend stall into a whole-Host outage for unrelated healthy Sandboxes. Because each executor independently fences physical contact against its absolute `deadline_at` inside the Effect-Start Gate and `HostKernel` holds every standing and transient token until the active `exec_id` actually joins (or an explicit Host restart replaces the Epoch), isolating unjoined cancellations at the object level preserves every Release-By-Proof and occupancy invariant while letting unrelated work continue safely.
