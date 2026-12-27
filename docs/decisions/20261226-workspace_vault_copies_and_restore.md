---
status: Accepted
id: workspace_vault_copies_and_restore
date: "2026-12-26"
level: L2
decider: Engineer
ruling: "ENG-SIGNOFF-VAULT-CHANNEL-1225, ENG-VAULT-TEXTS-YES-1226 and ENG-DROP-OLD-NOW-1226, 2026-12-26"
discussion: "Workspace restore, credential ownership and retained format review, 2026-12-26"
supersedes: "damaged_workspace_restore premise 2 for readable Vault records and vault_owner_ports P66 for Workspace backups"
---

# Keep current Vault records through a Workspace restore

## Question

What should a person find in the Vault after restoring an older Workspace or taking a copy elsewhere?

## Options

- Omit values from every copy. A person who lost the active database could no longer recover the values from a backup.
- Restore the Vault exactly as it was in the backup. A withdrawal or replacement after the backup would disappear.
- Keep encrypted values in backups, reconcile readable records and end the grants on restore. Chosen. A person can recover the values and decide again who can use them.

## Criteria

Engineering Doctrine D-P4, D-P5, D-P6, D-P8 and D-P15. A-VLT-23, A-VLT-30, A-STO-31 and A-STO-40.

## Choice

The existing private restore step combines records before the new generation is published. An unreadable predecessor leaves a record in Core with the time of the backup and the identity of the restore. The first confirmation and its Audit event are recorded together. A restore reads values only from the database that supplied the winning item. Two histories can have different values at the same version. If the winning item lacks a value, the restore reports it as unbound. A transferable copy keeps history and excludes values. Supplying a new value for an unbound reference creates a separate item.

## Premises

1. A credential issuer and its holders have histories independent of a Workspace backup.
2. The record of a withdrawal, an arrival or the end of a holder can be readable even when the members of the Workspace are unreadable.
3. A permission names a specific item. A new item needs its own permission.

## Effects

- In `docs/core/vault.md`, A-VLT-23 and A-VLT-30 cover encrypted backups, later facts and confirmation. This replaces premise 2 of `docs/decisions/20261223-damaged_workspace_restore.md` for readable Vault history and port P66 of `docs/decisions/20261212-vault_owner_ports.md` for backups.
- In `docs/core/storage.md`, A-STO-31 and A-STO-40 distinguish a backup from a transferable copy. Together with A-VLT-23 they succeed line 117 of the archived `legacy:docs/specs/20260704-workspace_backup_export_import.md` for transferred secrets.
- `docs/core/retained-format-register.json` describes Vault values, use records, the Workspace restore original, the existing Core restore table and the lifetime of Worker storage contributors.
- `packages/protocol/src/models/workspace-sync.ts` and the retained entry point add the optional Vault report to the capture. The operation catalog, Workspace schemas and stability table add `workspace.restore-confirm`. The default Policy applies the operations delegation check. Withdrawal answers in `vault-admin.ts` identify earlier backups.
- `workspace-snapshot-operations.ts` retires the uncomposed `workspace.move-out`, `workspace.move-in` and `workspace.move-reactivate` definitions. The bundle purpose remains. `vault.reference-rebind` returns the new reference ID.
- `workspace-vault-copy.contract.test.ts`, `workspace-restore-confirm.contract.test.ts`, `stored-secrets.test.ts` and `vault-interrupted-secret-changes.contract.test.ts` check the stored and public results.

## Reasoning

The Workspace already has a private candidate and a Core activation transaction. Those two boundaries keep the copy invisible until its Vault history and confirmation record are ready. A repeated confirmation has the same identity as the first and adds no authority.
