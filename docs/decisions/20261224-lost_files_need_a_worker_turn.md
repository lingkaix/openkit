---
status: Accepted
id: lost_files_need_a_worker_turn
date: "2026-12-24"
level: L1
decider: CLEAN-BASE-1222 primary 6fea68ab
ruling: "brief backup-names-missing-files-1223, repaired after the review of 78f8f2753 by c5d9253c (A1)"
discussion: "CLEAN-BASE-1222, unit backup-names-missing-files"
supersedes: none
---

# A file that the disk does not give back is one of a Worker only in a Turn that a Worker did

## Question

`lost_worker_files_are_proven` lets a backup name an unreadable file when it lies in the package or among the searches of a Turn that has ended. Agents inside Core, such as the Knowledge Manager, also keep their searches in a Turn of their own, at the same place. A backup therefore left out a search of the Knowledge Manager as if a Worker had lost it. What shows that a Worker did the Turn?

## Options

1. The place of the file and the end of the Turn. Rejected: every agent keeps its searches there.
2. Name lost searches of agents inside Core too. Rejected here: the agreed exception covers finished Workers, and a wider one is a decision about scope.
3. What Core stored about the Worker of the Turn.

## Criteria

Engineering doctrine D-P15: Core reports a loss as a loss, and never leaves out something of its own without a word. `A-STO-30`.

## Choice

A Turn is one of a Worker when the Worker took its package, and Core holds the launch package of this Turn or a checkpoint that names the package. Only in such a Turn, once it has ended, does the place of an unreadable file or a damaged search make it a lost file of the Worker. A search that a Worker asked for in its own Turn is part of the work of this Worker. For every other unreadable file the backup is refused.

## Premises

1. Core stores a launch package only for a Worker, and a start of a Worker always stores one.
2. A search that running work asks for is kept in the Turn of that work.

## Effects

- `lost_worker_files_are_proven`: its Choice stays, except that the Turn of an unreadable file must be one that a Worker did.
- `apps/nanocore/src/storage/backup-names-lost-worker-files.contract.test.ts`: owns this rule.

## Reasoning

The launch package is written before the Worker starts and is checked by the backup itself, so it is evidence that does not depend on the lost file.
