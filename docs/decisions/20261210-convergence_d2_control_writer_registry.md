---
status: Accepted
id: convergence_d2_control_writer_registry
date: "2026-12-10"
level: L1
decider: primary (SUPERVISOR), under engineer ruling ENG-DELETE-FIRST-1210
ruling: D2-SHAPE-R1, D2-READY-HEAD, SUP-D2-D1-1210
discussion: "Convergence Phase D, D2 design section 9 and the D2-READY-HEAD and SUP-D2-D1-1210 review rulings"
supersedes: none
---
# Commit One Control Writer Request at a Time (Convergence Phase D, D2)

## Question

Which parts of the control writer remain when Phase D removes the multi-request transaction mechanism?

## Options

- Remove the off-Main writer pool and restore it later. Rejected: it removes an already bounded physical owner that the next phase needs.
- Keep the pool and shared transactions with per-request savepoints. Rejected: siblings need no common transaction, and the extra layer hides the owning mutation boundary.
- Keep the pool and run one ready request in one FULL transaction. Dispatch through a typed handler registry that lifts the existing operation bodies. Chosen.

## Criteria

- ENG-DELETE-FIRST-1210: remove the mechanism before redesigning any needed replacement.
- Engineering Doctrine D-P6, D-P8 and D-P15: one physical writer, one owner for the effect, and fail closed when commit is uncertain.
- `docs/core/storage.md`: preserve the physical writer, current authority and free-space admission; acknowledge only after the covering commit.

## Choice

Keep five hosts and the pinned database owners. Select the first eligible causal head without passing an earlier slot of the same lane or an owner-wide barrier. Each SQL request keeps its complete mutation, receipt and Audit tuple. A deliberate protocol refusal can commit only its required Audit. Preserve physical reservations, opening witnesses, Policy borrow and return, reply correlation, and commit uncertainty. Remove the generic per-request savepoint, shared commit selection, the private cohort entry, batch-only shortcuts and duplicate operation structural decoders. Keep admission guards and native operation owners.

Map the resulting handler locations in the structure baseline. Do not change the detector or module map. Independent review checks the source mapping. The baseline mapping is temporary until the Database module re-home in Phase M3.

## Premises

- D2-P1: a physical database needs one off-Main writer, not one writer per operation family.
- D2-P2: independent Threads and AgentSessions in the same Workspace need no common logical order; shared facts still require their original SQL predicates and barriers.
- D2-P3: the current multi-module file classification counts extracted handlers as new units even when they lift existing code. Phase M3 owns the re-home.

## Effects

- `scripts/structure-baseline.json` D1 multi-module-unit for `control-store-worker.ts` +81/-22 (move-only registry; removed at Phase M3 re-home).
- `scripts/structure-baseline.json` also drops the vanished `productsCohort` key and two vanished protocol value edges. It adds no other baseline key.
- `apps/nanocore/src/storage/README.md`: document causal selection, owning FULL transactions and dispatch, and remove the batch placement descriptions.

## Reasoning

The pool and guards own resources and physical authority. Shared commit selection and sibling savepoints do not. Removing only the transaction layer keeps the safety obligations and lets the existing transaction primitive own the whole operation. The registry mapping records the source relocation without weakening any detector or covering new operation families.
