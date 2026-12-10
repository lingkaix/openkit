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

At boot every attempt that is not `closed` is held for the life of the process. An open attempt with no operation and a definite no-effect close still closes `not_accepted` as before. Every other attempt moves to `closing` with cause `restart-interrupted` (an already closing attempt keeps its cause) in one Core transaction that revokes its run-bound tokens; a failure of that write stops boot. Its unfinished Turn is published `interrupted` through the Workspace owner; maintenance retries a failed publication. Maintenance never inspects or cancels a held attempt, and the idle-cleanup reconciler never advances its resources, including the release-refusal path. A Sandbox or Harness that exists only on disk is never adopted into memory: the lookup refuses. A retained Task checkpoint of a held attempt returns a recovery refusal. The boot NanoHost classification, reconnect census, Worker-final wake hook, boot recovery binding, restart closeout and durable session restore, periodic checkpoint classification and same-Epoch idle Harness rehydration are deleted. Live cleanup, live Task closeout, the pre-effect predicates, the cleanup continuation, `expectResultOnly`, `settleNanoHostCorrelatedResult` and every live `classifyRecovery` variant stay. The unused `closeout/` module and its structural-fitness registry entry are deleted. Storage-side recovery operations lose their callers and are removed after the storage worker change (D2) lands.

## Premises

- No present user depends on a Turn surviving a NanoCore restart between rc builds; main is not deployed during Phase D.
- Held resources have no automatic exit until Phase R; the next Turn on a held work slot is refused as occupied, and no bytes are released or overwritten.

## Effects

- Boot phase `scheduler-restart-recovery`: interrupt-and-hold behavior; degraded outcome only for unpublished Turns.
- `scheduler-attempt-maintenance-service.ts`: stages `scheduler` and `native` only.
- `scripts/check-structure.mjs` registry entry `sandbox-closeout-decider` and its detector removed; `docs/toolchain.md` registry row removed; `scripts/structure-baseline.json` keys removed.
- `apps/nanocore/README.md` restart paragraphs; `apps/nanocore/src/runtime/README.md` restart, maintenance and adoption paragraphs.

## Reasoning

Core's only facts about pre-restart work are its own rows, and the external runtime is a separate effect domain. Without the deleted proofs, the safe default is to record the interruption, revoke authority, keep exclusion and refuse reuse. Kubernetes treats a lost node the same way: pods become Unknown and volumes stay attached until the node is fenced or force-detached; there is no in-place re-adoption. The rebuilt recovery in Phase R gives the held resources their exit.
