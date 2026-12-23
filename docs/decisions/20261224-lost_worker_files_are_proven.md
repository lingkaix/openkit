---
status: Accepted
id: lost_worker_files_are_proven
date: "2026-12-24"
level: L1
decider: CLEAN-BASE-1222 primary 6fea68ab
ruling: "brief backup-names-missing-files-1223, repaired after the review of d91c7d413 by c5d9253c (A1, A2, A3)"
discussion: "CLEAN-BASE-1222, unit backup-names-missing-files"
supersedes: none
---

# A backup names a lost Worker file only when something proves that Core kept it

## Question

`backup_names_lost_worker_files` lets a backup name the lost files of a finished Worker. Two kinds of damage did not fit. A record or an index of a Context Package with one changed bit is often still JSON, and then names a file or a search that never was: the backup listed an invented file, or was refused. And a file that the disk does not give back stopped the backup before anybody asked whose file it was. What may a backup believe, and what does it say?

## Options

- Believe a description that can still be read. Rejected. It reported files that no Worker ever got.
- Name the record and the index both, whenever they disagree. Rejected. One of them is whole, and a person would look for damage that is not there.
- Look up the owner of a file before it is copied. Rejected. The owners read a closed copy, and a second way to ask them would have to agree with the first.
- Prove each description by a digest that lies elsewhere, and leave an unreadable file out of the copy so that the owners judge its loss like any other. Chosen.

## Criteria

Engineering Doctrine D-P5, D-P13 and D-P15. `docs/core/storage.md` A-STO-30 and A-STO-95.

## Choice

The launch package that Core keeps holds a digest over every file that was placed for the Worker, with the bytes of the index among them. This proves the index without the record. A proven index, or an index that agrees with the record, then proves the record. A backup names single files of a package only from a proven index, and a search only from a record that agrees with its index.

When a description is lost, the backup names this description alone, as `missing` or `damaged`. A second loss that only this description could have shown is not named, because nothing proves it. When both can be read, disagree, and no digest from elsewhere exists, the backup names the directory of the package.

A file that the disk does not give back is left out of the copy and is `missing` there, in the manifest and in a restore alike. The log of Core has the error. Such a file belongs to a finished Worker when a proven record names it, or when it lies in the package or among the searches of a Turn that has ended and no proven index says otherwise. For any other unreadable file the backup is refused, and so it is when a file changes during the copy or when the backup cannot be written.

## Premises

1. The digest of the placed files has had one form since 0.1.1: the path, size and digest of each file that Core keeps, of the index and of each original.
2. An error such as `EIO`, `EBADMSG` or `EACCES` from opening or reading a source file says that its bytes are not available. An error without such a code says nothing about the file.

## Effects

- `backup_names_lost_worker_files`: its Choice stays. Its sentence on a lost index now also holds for a damaged one and for the record.
- The omissions of a Workspace backup manifest: `worker-file:<turnId>:<path>` can name the directory of a Context Package. No stored field is new.
- `apps/nanocore/src/storage/backup-names-lost-worker-files.contract.test.ts`: owns these rules.

## Reasoning

A list of losses is only useful when a person can act on each line. A line that damage invented costs trust in all others, and a missing line for something that nobody can prove costs less than a false one, as long as the description that would have shown it is named.
