---
status: Accepted
id: restore_point_in_time_knowledge_masks
date: "2026-12-27"
level: L2
decider: Engineer
ruling: "ENG-RESTORE-POINT-IN-TIME-1227 and ENG-RESTORE-ACCESS-CHANNELS-1227, 2026-12-27"
discussion: "Restore direction v5 and P0 re-check, 2026-12-27"
supersedes: "notebook_edits_versions_and_forgetting Workspace live-mask carry-over during restore"
---

# Return captured Knowledge masks together with the backup on restore

## Question

When an administrator restores a Workspace from a backup, should Knowledge masks made after the backup be merged from the live Workspace into the restored state, or should the backup's Knowledge pages and masks return together as one point in time?

## Options

- Carry live active masks over into the restored Workspace and conservatively mask backup pages when live masks cannot be read. Rejected because mixing live mask state with an older notebook state breaks point-in-time consistency for agents and contradicts ENG-RESTORE-POINT-IN-TIME-1227.
- Return the backup's captured Knowledge pages, masks and Scope Schema together as one point in time, and show later mask losses and unknowns before confirmation. Chosen because every internal part of the restored scope agrees at the capture point so agents work stably on it.

## Criteria

Engineering Doctrine D-P4, D-P6 and D-P15. Product Vision backup and restore direction. Core anchors A-KNW-27, A-KNW-28 and A-KNW-29.

## Choice

Workspace restore no longer merges live masks into the staged backup or conservatively masks backup pages when live mask records are damaged. The backup's captured `notebook_suppressions` and `notebook_heads` return as captured, alongside the existing Scope Schema comparison under A-KNW-29. Pre-replacement comparison and the restore report name the backup capture time, later mask losses, and any unreadable live state before acceptance.

## Premises

1. Knowledge pages, masks, forgets and Scope Schema are internal Workspace state inside the restored scope, not outside-edge credentials or external actions.
2. Restore is an explicit informed choice by an administrator who reviews lost post-backup changes before replacement.
3. Page-level restoration and package import remain governed by A-KNW-27 and continue to honor current masks and forgets.

## Effects

- `docs/core/knowledge.md` updates `A-KNW-27` and `A-KNW-28` so Workspace restore returns captured Knowledge pages and masks as one point in time rather than merging live masks.
- `apps/nanocore/src/knowledge/knowledge-copy.ts` retires live-mask carry-over, unreadable-live-mask conservative masking, and staged-head mask pruning during Workspace restore while retaining the `A-KNW-29` Scope Schema comparison.
- `apps/nanocore/src/contract/a-restored-workspace-keeps-its-masks.test.ts` and `apps/nanocore/src/storage/workspace-knowledge-restore.test.ts` verify point-in-time restoration of captured masks and Scope Schema reporting.

## Reasoning

Point-in-time restore guarantees that every internal record in the restored Workspace agrees at the capture moment so agents behave predictably after recovery. Post-capture mask losses are surfaced before confirmation rather than silently altering the restored notebook.
