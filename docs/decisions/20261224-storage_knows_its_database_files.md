---
status: Accepted
id: storage_knows_its_database_files
date: "2026-12-24"
level: L1
decider: CLEAN-BASE-1222 primary 6fea68ab
ruling: "primary 6fea68ab, 12-24: the identity of the file outlives a close, and only an actual restore transition changes what generation is selected; reviewed fixes A1-A3 applied 12-25"
discussion: "CLEAN-BASE-1222 replaced-file-after-close-1224; found when a backup close fell between swapping and returning a database file, refined by review2-bk-opus-af0eecf82.md"
supersedes: none
---

# The storage knows its database files also after it closed them

## Question

The storage worker compared the file of a database with the file that it had opened, but only while its connection was open. A backup or hold closes the connection, and cold checkpoints and initial Light App publication opened writable databases outside `ensureOpen`. When another file was placed at that path, the next read, write, or backup admitted it silently, refused the original when it returned, and could publish a replacement inside a deployment backup. When does the storage worker accept a file for its database?

## Options

- Close and reopen whenever the file changes. Rejected: another file can lack committed records and silently split state.
- Persist device and inode identities in the Core database. Rejected: moving or restoring a Data Root across filesystems legitimately changes device and inode numbers.
- Allow callers of `withWorkspaceFreeze` to pass a `replacesFiles` flag that skips checks and forgets tracked identities on `thaw`. Rejected after review (A1): a refused or interrupted restore preflight cleared known identities and made Core admit a replacement for the old generation.
- Remember the physical file identity (`dev:ino`) per database key and generation in the storage worker across every open, cold checkpoint, held read, and Light App publication, verify it before freezes, holds, and missing-App re-creation, and rely on durable Workspace lifecycle state (`restoring` vs next selected generation `n + 1`) rather than a caller flag. Chosen.

## Criteria

D-P13 and D-P15. A-FLT-1, A-STO-15, A-STO-19, A-STO-21, A-STO-24, and A-STO-34.

## Choice

- The storage worker keeps the resolved path, generation, and `dev:ino` of the file it last opened, cold-checkpointed, held-read, or published for each database (`core`, `nanohost`, `user:<id>`, `workspace:<id>`, and `app:<ws>:<app>`), also after closing the handle.
- Opening an existing file, closing a database for a hold (`withDatabaseHold` / `closeDb` with `checkpoint !== false` and `dbKey !== '*'`), freezing a non-restoring Workspace (`freezeWorkspace`), or repeating `kernel.apps.create` when a known App database at the current generation is missing refuses with `ControlStoreWorkerError('replaced', 'not-committed')` before closing open handles, touching files, or recreating directories.
- No caller flag clears tracked identities. When Core's registry records `lifecycle_state = 'restoring'`, `freezeWorkspace` and `closeColdDatabase` allow recovery to finish or abandon without forgetting the predecessor generation's identities: abandoning returns the original files with their tracked `dev:ino`, while committing `W1` selects generation `n + 1`, which naturally admits the new generation's files on first open.
- `projectOperationError` maps `replaced` to `503 recovery_required` (`"A database file is not the one that Core opened. Put the original file back."`) and logs `operation.storage_file_replaced`. `until-stored.ts` classifies `replaced` as a `database` refusal so Worker Turn closeout retries once the original file returns.

## Premises

1. One storage worker per Core process owns every writable SQLite open and Light App publication.
2. Within a running Core process, no same-generation database file is legitimately replaced in place; Workspace restores commit `W1` to advance `active_db_generation` from `n` to `n + 1`, and Light App snapshot restores copy rows in place inside the live SQLite connection.

## Effects

- `ControlWorkerFailureCode` includes `'replaced'`. No stored format or public schema changes.
- Tracking lives in storage-worker memory only and resets cleanly on Core restart.

## Reasoning

Every writable path in the storage worker now shares one file-identity boundary without caller-controlled bypasses, preventing both silent acceptance of swapped files and deployment backups of replaced stores.
