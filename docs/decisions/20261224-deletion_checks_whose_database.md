---
status: Accepted
id: deletion_checks_whose_database
date: "2026-12-24"
level: L1
decider: CLEAN-BASE-1222 primary 6fea68ab
ruling: "CLEAN-BASE-1222, 12-23 20:00Z: once absence is on record there is nothing left that this deletion may erase; keep what stands there later, tell the operator, and do not claim absence"
discussion: "Review of a10198b08 by c5d9253c, finding B1"
supersedes: none
---

# Before absence is on record, a deletion removes only a database of its own Workspace

## Question

[Core records when nothing of a deleted Workspace is left](20261224-deleted_workspace_is_recorded_gone.md) and removes nothing at that place afterwards. Its second premise says that the comparison with the last copy decides before the record. For the database that comparison is only its name. An older release can have finished a deletion without the record, and somebody can put another database there before the first start of this release. How does Core know that the database is a part of the Workspace?

## Options

- Compare the bytes with the last copy. Rejected. The database of a Workspace changes after the copy was made, for example when SQLite writes back its log, so its own database would stop the removal.
- Write the record for each deletion of an older release without a look at the place. Rejected. A removal that a crash interrupted would then never be finished.
- Read which Workspace the database names. Chosen.

## Criteria

Engineering Doctrine D-P5, D-P13 and D-P15. Core anchor A-STO-101.

## Choice

- Before Core removes anything at the place of a deleted Workspace, it opens the database there read-only and reads the Workspace that it names. A database of another Workspace, of another program, or one that cannot be read stops the whole removal, like any other file that is not proved to be a part of the Workspace.
- The creation of a Workspace that failed can leave a database without a row. Core removes it as before.
- A Light App database is still known by its name in the last copy.

## Premises

1. The database of a Workspace names exactly one Workspace from its creation on.
2. An older state of the same Workspace passes this check. It can only be there before the record, and then it cannot be told from the rest of an interrupted removal.

## Effects

- `docs/core/retained-format-register.json`: the reader boundary of the record says what Core compares for each kind of file. No change of a retained format.
- `apps/nanocore/src/storage/workspace-deletion-cleanup.test.ts` owns the behavior.

## Reasoning

The identity is already in the database, so nothing new has to be stored. The check costs one read of a file that is about to be removed.
