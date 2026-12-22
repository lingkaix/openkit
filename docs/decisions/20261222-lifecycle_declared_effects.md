---
status: Accepted
id: lifecycle_declared_effects
date: "2026-12-22"
level: L1
decider: CLEAN-BASE-1222 primary
ruling: SUP-MECH-OWNER-1222
discussion: "CLEAN-BASE-1222 Gate slice review: an operation could move another subject than the admitted one, or report success without the move"
supersedes: none
---

# Require Each Lifecycle Operation to Declare Its Effects

## Question

How does the storage worker know that a registered write operation moved exactly the lifecycle objects that its request was admitted for, and that it did not report success without the move?

## Options

- Trust each handler and cover it with tests. Rejected: every new operation can repeat the fault, and no test sees all of them.
- Let the handler return the list of what it changed. Rejected: the same code would make the change and vouch for it.
- Derive the list from the request, before the handler runs, and compare it with what the runner stored. Chosen.

## Criteria

Engineering Doctrine D-P6, D-P11, D-P13 and D-P15.

## Choice

An operation that names stateful lifecycle objects supplies `effects`. It runs after authorization and before the handler, on a read view of the same transaction, and names each subject, the states it may end in, and the version that the request expects. The runner refuses a write to a subject that is not named or on another version. Before the receipt, every named subject must have been written and be stored in one of its named states; an effect marked optional may be absent. Otherwise nothing is committed and the operation fails as an integrity fault.

## Premises

A-1. The runner is the only writer of the protected tables ([lifecycle_exclusive_runner](20261222-lifecycle_exclusive_runner.md)), so it sees every such write.

## Effects

- [docs/core/module-map.json](../core/module-map.json) adds `P210` and `P211` for History writes and extends `P209` with `storeContentBody`.
- `apps/nanocore/src/storage/core-write-operation-table.ts` and `apps/nanocore/src/storage/lifecycle-commit-p03.ts` hold the mechanism.

## Reasoning

The declaration depends only on the request and the records before the change, so a handler cannot widen it. The final comparison reads the stored state and does not rely on what the handler returned.
