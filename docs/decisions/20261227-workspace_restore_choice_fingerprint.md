---
status: Accepted
id: workspace_restore_choice_fingerprint
date: "2026-12-27"
level: L2
decider: Engineer
ruling: "ENG-RESTORE-WORDS-FP-1227, 2026-12-27"
discussion: "Restore wording and fingerprint review, 2026-12-27"
supersedes: "none"
---

# Bind reviewed Workspace restore facts into the existing command request fingerprint

## Question

Should the stored command request fingerprint (`inputHash`) for `workspace.backup-restore` also cover the compared restore facts that the administrator reviewed—copy identity and capture time, target generation and revision, losses, access changes, unknowns, and resets—without adding a new stored fingerprint column or field?

## Options

- Keep the prior request fingerprint covering only `workspaceId`, `backupId`, a bare `acknowledgeLostSafety` boolean, and optional `acceptDamagedState`. Rejected because a change to live content, access, or unknowns between review and replacement could silently proceed under stale consent.
- Add a separate persisted fingerprint column or stored summary table for restore decisions. Rejected because it creates a second durable authority that can drift from canonical records and violates the no-new-stored-field boundary.
- Bind the canonical reviewed choice (`confirmedChoice`, excluding elapsed age) into the existing command request hash without adding any new stored field, and require explicit review again for any earlier unfinished restore started without a confirmed choice. Chosen because it prevents stale consent and conflicting retries while keeping the persisted schema unchanged.

## Criteria

Engineering Doctrine D-P4, D-P6, and D-P15. Product Vision backup and restore direction. Core anchors A-PRT-103 through A-PRT-108, A-STO-30, A-STO-31, and A-POL-60.

## Choice

`workspace.backup-restore` deletes the bare `acknowledgeLostSafety` boolean switch and requires `confirmedChoice` from `workspace.backup-restore-preview`. The canonical choice binds the exact copy, capture timestamp, target generation and registry revision, predecessor status, losses digest, access-changes digest, unknowns digest, and resets digest—strictly excluding relative elapsed age—into the existing command `inputHash` without adding a new stored column or stored summary. Any change before replacement under writer exclusion fails with a conflict requiring fresh review, and any unfinished restore started before this change must be reviewed again before replacement.

## Premises

1. Elapsed relative age changes continuously and must remain a display-only value outside the canonical choice hash so an unchanged Workspace can still be confirmed after reading.
2. Damage acceptance (`acceptDamagedState`) remains a separate explicit acknowledgment from the canonical choice and is only valid when damage is actually observed.
3. Persisted W1 capture evidence lets exact completed retries return the proved historical outcome even after the source backup is removed, paired with separately sampled current holds.

## Effects

- `packages/app-api-schemas/src/workspace-snapshot-operations.ts` adds read-only `workspace.backup-restore-preview`, replaces bare `acknowledgeLostSafety` with required `confirmedChoice` on `workspace.backup-restore`, pins `workspace.recovery-finish` and `workspace.recovery-abandon` to exact `(restoreOriginalKey, w7Revision)` attempts, and returns the unified `WorkspaceRestoreResultSchema` across restore and recovery operations.
- `apps/nanocore/src/workspace/restore-report.ts` owns comparison, choice validation, and unified result rendering across Web and the administrator CLI using M1 read-only evidence and choice-bound switch ports.
- `apps/nanocore/src/workspace/workspace-operations.ts` removes direct unconfirmed restore and bare recovery-report bypasses so all Workspace restore and recovery operations flow through `restore-report.ts`.

## Reasoning

Binding the exact reviewed facts into the existing request hash guarantees that an administrator only authorizes what they actually reviewed, rejects stale decisions and conflicting retries deterministically, and adds zero new stored fields or summary drift.
