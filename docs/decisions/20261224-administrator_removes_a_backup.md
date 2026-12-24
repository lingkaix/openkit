---
status: Accepted
id: administrator_removes_a_backup
date: "2026-12-24"
level: L1
decider: CLEAN-BASE-1222 primary 6fea68ab
ruling: "CLEAN-BASE-1222, plan row backup-remove-op-1223: an administrator can remove one backup of a Workspace, also the last one of a deleted Workspace; it counts as removed only with proof that the bytes are gone, and otherwise the answer is unknown"
discussion: "Unit brief brief-temp-backup-remove-op-1223"
supersedes: none
---

# An administrator can remove a backup of a Workspace

## Question

Core keeps each backup that a person asked for, and the last copy of each deleted Workspace, for ever. Nobody could remove one through Core, so the content of a deleted Workspace stayed on the disk, and an operator had to delete files by hand. How can a person remove a backup, and when may Core say that it is gone?

## Options

- Let the deletion of a Workspace remove its backups too. Rejected. The last copy is what a person can still examine after a deletion by mistake, and Core itself needs it until nothing is left at the place of the Workspace.
- Remove backups by age. Rejected. Nobody asked for a time limit, and a limit that Core chooses can remove the only copy of something.
- Give one operation that removes one named backup, for administrators. Chosen.

## Criteria

Engineering Doctrine D-P6, D-P13 and D-P15. Core anchors A-STO-101 and A-FLT-57.

## Choice

- `workspace.backup-remove` names one Workspace and one backup, and needs a confirmation that names the backup again. Only a current deployment administrator can use it.
- One owner decides whether a backup may go and removes it. The clean-up of the daily backups uses the same owner.
- A backup stays while a restore of its Workspace runs or has stopped. This holds for every backup of that Workspace: the restore can still need its source to finish, and the copy of what it replaced to be undone. A legal hold and a running download keep it too. The last copy of a deleted Workspace stays until Core has recorded that nothing is left at the place of the Workspace.
- Core records the request with the person before the first file goes, and the result afterwards. `removed` and the outcome `succeeded` need proof that no file is left. Otherwise both say `unknown`. The same request, sent again, settles it.
- The answer of a deletion names the backups that are left.

## Premises

1. The ID of a backup can be used again after its removal. So one request takes a backup off its shelf at most once. A repeat answers from the audit or settles what is already off the shelf. When a backup with the ID stands on the shelf again, the repeat is refused, and only a new request can remove that one.
2. The first step of a removal takes the whole backup off its shelf. So a removal that stopped leaves no backup that somebody could restore in part.

## Effects

- `packages/protocol/src/operations.ts` and `packages/app-api-schemas/src/workspace-snapshot-operations.ts`: the added operation `workspace.backup-remove`.
- `packages/app-api-schemas/src/workspace-sharing.ts` and `workspace-operations.ts`: the added optional member `remainingBackupIds` in the answers of `workspace.delete` and `workspace.archive`. `release-notes/v0.2.0-breaking-list.txt` names the changed digest of `workspace.delete`.
- No retained format changes. The request receipt and the audit events use the existing tables.
- `apps/nanocore/src/storage/a-backup-is-removed-for-good.contract.test.ts` owns the behavior.

## Reasoning

A removal that cannot be undone needs a person, an exact name and a record. A failure in the middle is not a removal, and a person who has to prove that data is gone must be able to trust the word `removed`.
