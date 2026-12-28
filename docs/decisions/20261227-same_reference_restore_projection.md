---
status: Accepted
id: same_reference_restore_projection
date: "2026-12-27"
level: L1
decider: LINE-M under CONNECT-LEAD's Workspace restore rulings
ruling: "CONNECT-LEAD 70e81870 and d852ae00; LINE-M a94b0a1d, 2026-12-27"
discussion: "Workspace restore review of competing versions of one reference, 2026-12-27"
supersedes: none
---

# Distinguish a returned reference from a change to an existing one

## Question

Does a zero count of copy-only references mean that present content stays unchanged?

## Options

Comparing ID sets misses a newer copied version or a copied withdrawal. A single change flag hides which outcome occurred. Choosing the side that has content on a version tie would change the merge and could restore a stored value against the present evidence.

## Criteria

Engineering Doctrine D-P6 and D-P15 and Vault A-VLT-30 apply.

## Choice

Count outcomes from the winning row and material metadata in the private preview. Keep the merge, the grant ending and the retained record unchanged.

## Premises

The existing Workspace copy tests distinguish a missing value on an active item from a reference already marked unbound. After a tie leaves an item unbound, another restore can select content from an intact copy. Rebinding creates another reference, not another version on the unbound ID.

## Effects

- `apps/nanocore/src/vault/vault-restore-merge.ts`: `WorkspaceSavedSecrets` and `projectWorkspaceSavedSecrets` distinguish `regainedSecretContentCount`, `withdrawnByCopySecretCount`, `replacedByCopySecretCount` and `missingCurrentSecretContentCount` from `usableCopyOnlySecretCount` and `missingCopySecretContentCount`.
- `apps/nanocore/src/storage/vault-port.contract.test.ts` compares each outcome and two successive restores to `keepCurrentVault` through the public Vault port.

## Reasoning

The shared version and withdrawal decision already selects the row. A side without reliable evidence has no comparable count. No count implies permission to use a value.
