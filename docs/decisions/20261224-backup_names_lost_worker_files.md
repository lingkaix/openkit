---
status: Accepted
id: backup_names_lost_worker_files
date: "2026-12-24"
level: L1
decider: CLEAN-BASE-1222 primary 6fea68ab
ruling: "brief backup-names-missing-files-1223, with the answer of the primary to the plan of the unit"
discussion: "CLEAN-BASE-1222, unit backup-names-missing-files"
supersedes: none
---

# A backup is made without the lost files of a finished Worker, and names them

## Question

Core keeps files of the work of a Worker outside the database: what the Worker got to read, the search that chose its Knowledge pages, and its transcript. When one of them was lost on disk, every later backup of the Workspace was refused. Nobody can write such a file again, so one bad sector ended all backups of everything else. What must a backup do then?

## Options

- Refuse the backup, as `worker_took_its_context` says. Rejected. It protects a file that is already lost, and gives up all that is still there.
- Leave the file out and write a line in the log. Rejected. A-STO-30 forbids a silent omission, and the person who asks for a backup or a restore does not read the log.
- Mark the file as lost in the database of the Workspace. Rejected. It needs a new stored field and a person or a job that sets it, and the file can come back.
- Name the file among the omissions of the manifest, and in each answer about the backup. Chosen.

## Criteria

Engineering Doctrine D-P5, D-P13 and D-P15. `docs/core/storage.md` A-STO-30 and A-STO-95.

## Choice

A backup names each file that Core kept of a finished Turn and that is missing or does not hold the bytes of its record. `coverage.lostWorkerFiles` holds the Turn, the path and the state in the answers of `workspace.backup-capture`, `workspace.backup-verify` and `workspace.backup-restore`. The Audit event of a backup, which is the list of backups, has the severity `warning` and the number of these files.

The owners of the records read the copy before its manifest is written. A sealed backup that lost a file which its manifest does not name is not a good backup, and neither is a restore that lost one.

Only these files can be named: the record, the index and the files of a Context Package that a Worker took, the search trace that it names, and the transcript files of a Worker, each of a Turn that has ended. Anything else that is damaged refuses the backup as before, and so does an export of a Workspace with a lost file, because its reader has no place to learn of the loss.

When the index of a package is lost, nobody can tell which of its files were there. The backup then names the index.

Nothing marks a file as lost. Each backup looks again, so a file that is back, or that its owner let go, is not named any more.

## Premises

1. A Context Package is read by its Worker only while its Turn runs. After that, it is evidence.
2. The manifest of a backup has held a list of omissions, each with `what` and `reason`, since before 0.2.0-rc.4. A reader that does not know this kind of omission still finds its name and its reason there.

## Effects

- The sentence of `worker_took_its_context` that a backup is refused after the loss of a file no longer holds. Its rule on what counts as taken stays.
- `WorkspaceSnapshotReportSchema`: `capture.coverage.lostWorkerFiles`.
- The manifest of a Workspace backup: `omissions` can name `worker-file:<turnId>:<path>` with the reason `missing` or `damaged`. No stored field is new.
- `apps/nanocore/src/storage/backup-names-lost-worker-files.contract.test.ts`: owns these rules.

## Reasoning

A backup is there to save what can still be saved. The honest answer to a loss is its name at the moment when a person can still act on it, not a refusal that lets the next loss take everything.
