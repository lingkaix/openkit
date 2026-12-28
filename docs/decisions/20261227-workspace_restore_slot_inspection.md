---
status: Accepted
id: workspace_restore_slot_inspection
date: "2026-12-27"
level: L1
decider: CONNECT-LEAD
ruling: "Workspace restore inspection, 2026-12-27, ee9e7a64, confirmed by the storage owner a94a05c6"
discussion: "Inspection of a stopped Workspace restore when a known slot cannot be read, 2026-12-27"
supersedes: "none"
---

# Distinguish an unreadable restore slot from absent files

## Question

What can an administrator learn when Core identifies the exact restore but cannot check a file in its restore slot?

## Options

- Report absence. This confuses a failed check with a verified absence and can imply the wrong effect of abandoning the restore.
- Refuse every inspection. This hides the known request and the reason why the Workspace remains closed.
- Return the verified facts, mark each unreadable item as unknown and direct the administrator to inspect again. Chosen because uncertainty prevents a write without hiding the stopped restore.

## Criteria

Engineering Doctrine D-P8 and D-P15. A-FLT-57 and A-FLT-64.

## Choice

A known slot can have unreadable contents. The report distinguishes an unknown file from a file that Core verified was absent. A statement that OpenKit keeps everything describes the action, not the integrity of the files.

## Premises

1. The restore attempt and the slot revision can be identified without reading the slot's children.
2. The current inspection is not a retained record.

## Effects

- `packages/app-api-schemas/src/workspace-snapshot-operations.ts` makes `WorkspaceRestoreResultSchema.outcome.hasCandidateStage` and `hasPredecessorStage`, and `WorkspaceRestoreCurrentHoldsSchema.leftoverRestoreSlots[].hasCandidate` and `hasPredecessor`, nullable. `unreadableState` identifies the reason.
- `apps/nanocore/src/workspace/restore-report.ts` recommends inspection when slot contents are unknown.

## Reasoning

The administrator needs the exact attempt to repair the storage. Neither finishing nor abandoning the restore is safe until the files can be checked.
