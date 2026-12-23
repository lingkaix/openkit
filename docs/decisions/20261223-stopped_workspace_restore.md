---
status: Accepted
id: stopped_workspace_restore
date: "2026-12-23"
level: L1
decider: CLEAN-BASE-1222 primary
ruling: "CLEAN-BASE-1222 primary 6fea68ab, 2026-12-23, brief of unit T1-RECOVERY-1222"
discussion: "Unit T1-RECOVERY-1222 of CLEAN-BASE-1222"
supersedes: none
---

# A person finishes or abandons a stopped restore, and sets an untrusted Workspace aside

## Question

A restore can stop between its start and its result, and the start of Core cannot always undo it. Core also closes a Workspace whose data fails a check. How does a person deal with both, without a guess about what happened?

## Options

- Leave both to the start of Core. Rejected. It already tries this, and what is left is exactly what it could not settle.
- Go on with whatever files the stopped restore had built. Rejected. Nothing proves that they are complete.
- Put the files back first, build the restore again from the same verified backup, or put the Workspace back for good. Chosen.
- Delete a Workspace that Core cannot trust. Rejected. A-STO-100 keeps its data and holds, and nobody could verify a last copy of it.

## Criteria

Engineering Doctrine D-P13 and D-P15. Core anchors A-FLT-57, A-FLT-58, A-FLT-64 and A-STO-100.

## Choice

The record of the restore in the Core database decides what happened, never the files alone. `workspace.recovery-inspect` changes nothing and tells whether the restore is done, undone or stopped, why, and what a person can do. When Core cannot tell which files belong to the Workspace, it keeps everything and offers no action.

`workspace.recovery-finish` completes the restore only from the backup and the request that it started with. It stays the restore of the person who asked for it, so their repeated request gets its result. Audit names the person who finished it. `workspace.recovery-abandon` takes the lifecycle step back to Archived (W2). Both answer a repeated call from the recorded result.

`workspace.retire-quarantined` closes for good an Active Workspace that Core holds after a failed check. It deletes, moves and reclaims nothing. No lifecycle step and no other fact changes the registry row afterwards, and every start keeps the Workspace closed.

These operations and the backup operations are decided by the authority over the server alone. Core reads no member of the named Workspace for them, because its database can be the thing that is broken.

`workspace.deleted-recover` refuses before any effect: an administrator and the owner that the registry names get `deleted_workspace_final`, and everybody else is denied. Deleted is a final state in the lifecycle contract. Whether a deleted Workspace can come back is an open question for the engineer.

## Premises

1. The start of a restore (W7) records its request, its backup and the kept copy of the replaced Workspace.
2. A backup that passes its verification again has not changed since the restore started.

## Effects

- `workspace.recovery-inspect`, `workspace.recovery-finish` and `workspace.recovery-abandon`: the optional output `reason`.
- `WorkspaceFactPatch` in `apps/nanocore/src/storage/lifecycle-bindings-workspace.ts`: the fact `retired`, which sets the existing status of an Active Workspace.
- The recorded intent of W7: the additive optional member `acceptDamagedState`. The recorded intent of W1: the additive optional member `finishedBy`. The recorded intent of W2 names the person and the request when a person abandons a restore.
- The refusals `workspace_not_quarantined` and `deleted_workspace_final`.
- `apps/nanocore/src/workspace-recovery.test.ts`: owns the cases.

## Reasoning

A stopped restore has two safe ends, and both start from the same place: the files of the Workspace as they were. Building the copy again costs seconds, and it removes every question about how far the first attempt came.
