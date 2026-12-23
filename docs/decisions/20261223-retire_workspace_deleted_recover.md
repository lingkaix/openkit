---
status: Accepted
id: retire_workspace_deleted_recover
date: "2026-12-23"
level: L1
decider: CLEAN-BASE-1222 primary
ruling: "ENG-DELETED-FINAL-1223 (engineer, option A)"
discussion: "CLEAN-BASE-1222, unit T1-RECOVERY-1222"
supersedes: stopped_workspace_restore (only its disposition of `workspace.deleted-recover`; every other decision of it stays in force)
---

# Retire `workspace.deleted-recover`

## Question

Deleted is a final state in the lifecycle contract, but the published operation `workspace.deleted-recover` promised to restore the original deleted Workspace. Should Core give Deleted an exit, refuse the operation, or retire it?

## Options

- Add a lifecycle step from Deleted back to Restoring. Rejected. A deletion that can be undone is a second form of archive, and a person could not rely on it to remove data.
- Keep the operation and refuse every call by name. Rejected. It publishes a promise that no version keeps, and the Web offered it as a button.
- Retire the operation. Chosen.

## Criteria

Engineering Doctrine D-P5, D-P6 and Non-goals; A-EVO-42 and A-EVO-44.

## Choice

A deleted Workspace stays deleted. Archive is the step that a person can take back. `workspace.deleted-recover` leaves the operation catalog, and a call fails with `unsupported_operation`. Its identity stays `retired` in `scripts/operation-stability.json` and is not used again. A person gets data back only by restoring a backup into a new Workspace.

This record replaces the named refusal of `workspace.deleted-recover` in `20261223-stopped_workspace_restore.md`, with its refusal code `deleted_workspace_final`, and answers the question that it left open. Every other decision of that record stays.

## Premises

1. The v0.1 releases published the operation as settled. A later release may retire a settled operation (A-EVO-42), and v0.2.0 is not tagged yet.

## Effects

- `packages/protocol/src/operations.ts`: removes `workspace.deleted-recover` and the target kind `deleted-workspace`.
- `packages/app-api-schemas`: removes the operation definition and the `RecoverDeletedWorkspace*` schemas and types.
- `apps/nanocore/src/policy/workspace-access.ts`, `apps/nanocore/src/auth/operation-authorizer.ts`: remove the grant that only this operation used.
- `scripts/operation-stability.json`: `workspace.deleted-recover` changes from `active` to `retired`.
- `apps/nanocore/openapi/app-api.openapi.json`, `skills/openkit-ops/scripts/openkit`: generated without the operation.
- `release-notes/v0.2.0-breaking-list.txt`: names the retirement.
- Web settings: the button that recovered a deleted Workspace is gone, and the deletion dialog says that deletion cannot be undone.

## Reasoning

People need one step that they can take back and one that is final. Archive and delete are these two steps, so an operation between them has no meaning of its own.
