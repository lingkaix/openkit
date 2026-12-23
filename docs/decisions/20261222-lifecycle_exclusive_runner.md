---
status: Accepted
id: lifecycle_exclusive_runner
date: "2026-12-22"
level: L1
decider: SUPERVISOR
ruling: CR-LIFECYCLE-ENF-1222
discussion: "CR-LIFECYCLE-ENF-1222 exclusive lifecycle runner with blanket write barrier and Gate vertical slice"
supersedes: none
---

# Enforce Lifecycle State Exclusively Through Runner-Generated Writes

## Question

How should the shared off-Main SQLite transaction runner enforce lifecycle invariants across all stateful objects so that owner SQL cannot bypass transitions, mutate another subject, or silently delete a colliding neighbor via `INSERT OR REPLACE` or similar conflict clauses?

## Options

- Keep per-table observer TEMP triggers and callback certification (`apply`, `changedRows`, `touched`, `enterLifecycleGuard`/`exitLifecycleGuard`). Rejected: observer triggers reconstruct logical actions after physical mutations and cannot stop replacement deletes on colliding keys under `recursive_triggers=OFF`.
- Open a second SQLite connection to police the primary connection, or parse owner SQL with a SQL parser / expanding leading-verb scanner. Rejected: breaks single-connection transaction isolation and remains fragile against SQL syntax variants.
- Give the shared runner exclusive write authority over all protected lifecycle tables and success-evidence tables (`pending_requests`, `control_turns`, `control_product_entries`, reserved unbound lifecycle tables, `lifecycle_original_commits`, `idempotency_requests`, `receipt_prune_horizon`) via ONE blanket connection-local TEMP write barrier backed by a private non-deterministic scalar function `_openkit_lp_allow(table, action)`, and generate fixed `UPDATE OR ABORT` / plain `INSERT OR ABORT` statements from pure declarative per-object bindings while removing callback certification and proof-only `gate.read-turn`. Chosen.

## Criteria

Engineering Doctrine D-P5, D-P6, D-P8, D-P11, D-P13, `docs/core/storage.md` (`A-STO-10`..`15`, `17`, `61`..`67`), and `docs/core/lifecycle-contract.json` v3.1 require single-writer lifecycle ownership, atomic related records, append-only `Item` history, and zero false acknowledgement within the 20 ms p99 and 50 ms p99.9 Main-loop budgets.

## Choice

Install one blanket `BEFORE INSERT` / `BEFORE UPDATE` / `BEFORE DELETE` barrier across the protected-relation inventory in `apps/nanocore/src/storage/control-store.ts`, audit all `main` triggers on protected tables against exact reviewed baseline SQL, execute runner-generated statements exclusively through `executeRunnerStatement` with narrow per-statement permits and zero owner callbacks, replace callback certification in `apps/nanocore/src/storage/lifecycle-commit-p03.ts` (`P21`) with declarative bindings for `Gate`, `Turn`, and `Item` plus `appendControlProductEvent`, convert `apps/nanocore/src/runtime/gate.ts` (`P190`) to zero raw protected SQL writes, replace proof-only `gate.read-turn` with `gate.list-due` (`sweepExpiredGates` / `startGateExpirySweep`), and add the narrowed `History -> Entry` import edge for `WORKSPACE_ACCESS_DENIED` (`operation-error.ts`) in `docs/core/module-map.json`.

## Premises

A-1. `CR-LIFECYCLE-ENF-1222` (`design-lifecycle-enforcement-1222.md`, `gaps-lifecycle-enforcement-1222.md`, `compare-lifecycle-enf-1222.md`) established exclusive runner writes and a blanket write barrier as the accepted invariant 4 enforcement shape for `CLEAN-BASE-1222`.

## Effects

- [docs/core/module-map.json](../core/module-map.json) updates `P21` (`lifecycle-commit-p03.ts`), `P190` (`runtime/gate.ts`), `operations.entries` (replacing `gate.read-turn` with `gate.list-due`), and the narrowed `History -> Entry` edge for `operation-error.ts`.
- `apps/nanocore/src/storage/control-store.ts`, `apps/nanocore/src/storage/core-write-operation-table.ts`, `apps/nanocore/src/storage/lifecycle-commit-p03.ts`, `apps/nanocore/src/runtime/gate.ts`, `apps/nanocore/src/pending-request-operations.ts`, `apps/nanocore/src/operation-composition.ts`, and `apps/nanocore/src/storage/gate-contract.test.ts` implement and verify the blanket barrier, exclusive runner writes, and Gate vertical slice.

## Reasoning

Withholding write authority on protected relations from owner SQL closes the entire class of conflict-replace, wrong-subject, CTE, UPSERT, and indirect-trigger bypasses at the database engine boundary, while keeping ordinary SQL available for non-protected ancillary data inside the same transaction.
