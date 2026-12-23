---
status: Accepted
id: deleted_workspace_is_recorded_gone
date: "2026-12-24"
level: L1
decider: CLEAN-BASE-1222 primary 6fea68ab
ruling: "CLEAN-BASE-1222, 12-23 20:00Z: once absence is on record there is nothing left that this deletion may erase; keep what stands there later, tell the operator, and do not claim absence"
discussion: "Review of 0862fc72d by c5d9253c, finding A1"
supersedes: none
---

# Core records when nothing of a deleted Workspace is left

## Question

Core removes the files of a deleted Workspace, and looks again each time it starts, because a crash can interrupt the removal. Somebody can put other files at the same place later. Core compared the files with the last copy of the Workspace, but it recognized the database only by its name. A different database with that name was erased. How does Core know that what stands there is not the rest of its own removal?

## Options

- Read the database and compare its content with the last copy. Rejected. An operator can also put an older state of the same Workspace there on purpose, and that content would pass.
- Stop looking after the first removal. Rejected. A crash would then leave files of a deleted Workspace for good.
- Record it once when nothing is left, and remove nothing at that place afterwards. Chosen.

## Criteria

Engineering Doctrine D-P5, D-P13 and D-P15. Core anchor A-STO-101.

## Choice

- When nothing of a deleted Workspace is left at its place, Core records that in its database.
- Before the record, a start of Core or a repeated request goes on with the removal, and one file that is not proved to be a part of the Workspace still stops it.
- After the record, Core removes nothing there. If something stands at the place, Core names it in its log at each start, and a repeated request for the deletion answers `deleted` and not `cleaned`.

## Premises

1. A deletion is final and the ID of a Workspace is never used again, so one record for each Workspace is enough.
2. A crash between the end of the removal and the record is made good at the next start, which finds nothing and records it. Until then the comparison with the last copy decides.

## Effects

- Retained format, one added family of keys in an existing table: `storage.workspace-gone:<workspaceId>` in `server_settings`. `docs/core/retained-format-register.json` lists it.
- `apps/nanocore/src/storage/workspace-deletion-cleanup.test.ts` owns the behavior.

## Reasoning

The same table already records that a User database exists, so that its later absence is a loss. This record is the reverse: what is there later is not a remainder.
