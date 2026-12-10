---
status: Accepted
id: convergence_d3_restart_interrupt_hold
date: "2026-12-10"
level: L1
decider: primary (SUPERVISOR) with pro advisor consensus, under engineer ruling ENG-DELETE-FIRST-1210
ruling: ENG-DELETE-FIRST-1210, CONV-CONSENSUS-1210 (M1, M3, M7, M9 rows), D3 cluster consensus
discussion: "Convergence Phase D inventory and the D3 restart cluster advisor round"
supersedes: none
---
# A Restart Interrupts and Holds Unfinished Work (Convergence Phase D, D3 Restart Cluster)

## Question

At boot, NanoCore classified each unfinished NanoHost attempt, armed a reconnect window, restored retained Sandboxes, Harnesses and sessions into memory, waited for accepted Worker finals, and drove physical cleanup and closeout through proof chains. The `closeout/` decision lattice that was meant to own these decisions had no production caller. Should Phase D keep, fix, or remove this restart continuation?

## Options

- Keep the continuation and its proofs. Rejected: it is the mechanism family that Phase D removes, and ENG-DELETE-FIRST-1210 orders deletion before redesign.
- Close every unfinished attempt at boot and release its resources. Rejected by the advisor review: `closed` releases exclusion (Turn, Thread and session uniqueness, the scheduler busy check, the Workspace backup exclusion) while the old Sandbox may still write.
- Interrupt and hold: keep the attempt `closing`, revoke its run authority, publish its Turn `interrupted`, keep every resource occupied, adopt nothing from disk, and leave the exit to the rebuilt recovery. Chosen.

## Criteria

- Engineer ruling ENG-DELETE-FIRST-1210 (delete first; a needed mechanism is redesigned and reimplemented clean).
- Engineering Doctrine D-P15 and AGENTS.md S-1, S-2 and S-5: no inferred stop or atomicity across effect domains; an uncertain outcome stays unknown and fails closed.
- `docs/core/fault-tolerance.md`: a new incarnation adopts no child of its predecessor; an unproved continuation stops with a truthful state; an unreachable attempt keeps its exclusion while its Turn shows interrupted.

## Choice

At boot an open attempt in an admitted Workspace closes `not_accepted` only when the existing NanoHost pre-effect predicate proves that the attempt has no operation, backend session, Worker Control evidence or runtime binding. Contradictory or unreadable evidence leaves the attempt held. Every other unfinished attempt moves to `closing` with cause `restart-interrupted` (an already closing attempt keeps its cause) in one Core transaction that revokes its run-bound tokens. A failure of that write stops boot. The Workspace owner publishes the unfinished Turn as `interrupted` and maintenance retries a failed publication. The held set lasts for the life of the process. Scheduler maintenance and the idle-cleanup reconciler skip held attempts, including the release-refusal path. The same held-ID check refuses Sandbox eviction and excludes held attempts from Create receipt queries. Admission refuses a Sandbox or Harness with no current-process owner and keeps its storage occupied. A retained Task checkpoint of a held attempt returns a recovery refusal. The boot NanoHost classification, reconnect census, Worker-final wake hook, boot recovery binding, restart closeout and durable session restore, periodic checkpoint classification and same-Epoch idle Harness rehydration are deleted. Live eviction, cleanup, Create receipt handling across a same-process reconnect, Task closeout, the pre-effect predicates, the cleanup continuation, `expectResultOnly`, `settleNanoHostCorrelatedResult` and every live `classifyRecovery` variant stay. The unused `closeout/` module and its structural-fitness registry entry are deleted. Storage-side recovery operations lose their callers and are removed after the storage worker change (D2) lands.

## Premises

- No present user depends on a Turn surviving a NanoCore restart between rc builds; main is not deployed during Phase D.
- Held Sandbox and Harness residents, backend sessions and attached or reserved storage remain occupied for the life of the process. A new Turn on a held work slot receives an occupied refusal. Phase R owns the exit.

## Effects

- Boot phase `scheduler-restart-recovery`: interrupt-and-hold behavior; degraded outcome only for unpublished Turns.
- NanoHost admission and Create receipt recovery share the boot held-ID predicate used by the idle-cleanup reconciler.
- `scheduler-attempt-maintenance-service.ts`: stages `scheduler` and `native` only.
- `scripts/check-structure.mjs` registry entry `sandbox-closeout-decider` and its detector removed; `docs/toolchain.md` registry row removed; `scripts/structure-baseline.json` keys removed.
- `apps/nanocore/README.md` restart paragraphs; `apps/nanocore/src/runtime/README.md` restart, maintenance and adoption paragraphs.
- `docs/core/convergence-inventory.json`: test citations of the deleted restart-continuation witnesses removed; `worker_retirement_coverage`, `worker_collection_loss` and `worker_collection_loss_observation` keep only read-side or negative witnesses (cover write and replay, and the positive loss record and its report, wait for Phase R); `nanohost_original_stop_proof` has no test until Phase R rebuilds the original Stop correlation proof; `docs/core/convergence-baseline.json` `truth-index.conceptsWithoutTest` 0 -> 1, `module-deps` and `test-governance` counts lowered.
- `docs/core/convergence-baseline.json` `test-governance.nanoCoreRawSqlWrites` 1019 -> 1007 after the D3 test dispositions.
- `scripts/structure-baseline.json`: drop seven vanished D1 entries for the deleted orphan Audit and retained Delete restoration helpers. No detector or baseline increase.

## Reasoning

Core's only facts about pre-restart work are its own rows, and the external runtime is a separate effect domain. Without the deleted proofs, the safe default is to record the interruption, revoke authority, keep exclusion and refuse reuse. Kubernetes treats a lost node the same way: pods become Unknown and volumes stay attached until the node is fenced or force-detached; there is no in-place re-adoption. The rebuilt recovery in Phase R gives the held resources their exit.
