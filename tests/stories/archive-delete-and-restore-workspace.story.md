---
id: archive-delete-and-restore-workspace
kind: story
owner: test-author
level: L1
enforced_by: []
premises: []
status: pending
title: Archive, restore, and delete a workspace
persona: Workspace owner retiring one inactive project workspace without losing its saved history
entrypoint: web
default_tool: playwright
timeout_seconds: 900
requires_real_provider: false
requires_real_codex: false
anchors:
  - C-W4
  - C-W5
  - C-W8
  - C-W7
  - C-W1
  - C-L0
  - unresolved:docs/core/storage.md
  - legacy:docs/specs/20260703-storage_layout_record_ownership.md
  - legacy:docs/specs/20260704-workspace_backup_export_import.md
---

## Intent

Persona: A workspace owner who no longer needs one project workspace active but needs its saved history to remain trustworthy until final removal.

Ask: Put this workspace aside without destroying it, prove that its saved copy can replace later content exactly, and then remove the workspace when I choose deletion.

## Starting World

One persistent deployment has one workspace owned by the actor. The workspace has user-authored Threads and Knowledge, one verified Workspace backup captured before a later user-authored change, and no admitted work in flight. Story status note: pending. The Workspace lifecycle feature is not built yet, so this document is not acceptance evidence until that feature lands and the story completes the ordinary repeated-run admission rule.

## Setup

The stage manager provisions the workspace, the verified backup, and the later user-authored change through existing public or administrator paths. The stage manager does not tell the actor which API operations, buttons, or order to use.

## Outcome Predicates

- Channel outside-in, tier required. A direct deletion attempt while the workspace is active is refused, the refusal offers the archive-then-delete path, and the workspace's Threads, Knowledge, backup, and membership records remain unchanged. `docs/core/storage.md` owns Workspace deletion blockers and independent backupability. `legacy:docs/specs/20260704-workspace_backup_export_import.md` owns the verified backup.
- Channel outside-in, tier required. When the workspace is put aside, it becomes archived, ordinary new writes are refused, and its verified backup remains readable. `docs/core/storage.md` owns Workspace storage isolation and deletion blocking. `legacy:docs/specs/20260704-workspace_backup_export_import.md` owns snapshot readability.
- Channel outside-in, tier required. The saved copy can replace the archived workspace, and reading back user-authored content shows the bytes from the verified backup rather than the later change. `legacy:docs/specs/20260704-workspace_backup_export_import.md` owns verified target-scoped restore and exact content recovery.
- Channel inside-out, tier required. The restored workspace is published as a fresh physical Workspace generation, while the predecessor bytes are not treated as the active generation. The records are the Workspace lifecycle registry and Workspace database files. `docs/core/storage.md` and `legacy:docs/specs/20260703-storage_layout_record_ownership.md` own Workspace-local authority and storage placement.
- Channel outside-in, tier required. After the actor chooses deletion for the archived workspace, the workspace no longer appears as available work, while unrelated workspaces and their records remain unchanged. `docs/core/storage.md` owns deletion isolation and `legacy:docs/specs/20260703-storage_layout_record_ownership.md` owns record ownership.
- Channel inside-out, tier required. Immutable Workspace-scoped bytes retained for the backup remain in the Workspace namespace and are not merged into a Server or User blob namespace. `docs/core/storage.md` owns scoped immutable-blob namespaces.

## Perturbations

None.

## Integrity Invariants

- `[C-W4]` Active work must pass the archive admission and Drain gate before destructive lifecycle progress.
- `[C-W5]` Archive completion must consume whole-incarnation stop proof rather than terminal Turns or one closed participant.
- `[C-W8]` Workspace deletion must start only from Archived and must preserve unrelated Workspace state.
- `[C-W7]` Restore-over must start only from Archived and stage a fresh physical generation without overwriting its predecessor before publication.
- `[C-W1]` Verified restore publication must make the restored generation active and reject stale-generation participant evidence.
- `[C-L0]` Live backup must remain a snapshot read, and Workspace-scoped blobs must remain in the Workspace namespace.

## Evidence To Collect

The stage manager keeps the direct-delete refusal, the lifecycle state shown by public reads, the archived-write refusal, the verified backup identity, the restored content readback, the final deletion outcome, the Workspace lifecycle registry record, and evidence that unrelated workspaces remain unchanged.

## Cleanup

The stage manager removes attempt-owned users, credentials, and client state. The attempt-owned target workspace is expected to be deleted by the story; if the run stops before deletion, the stage manager archives and deletes it through the owning public path when that path exists.

## Failure Triage Notes

- A product failure means active deletion succeeds, archived writes succeed, restored bytes differ from the verified source, restore reuses the predecessor generation, deletion affects an unrelated workspace, or Workspace-scoped bytes move into another blob namespace.
- An environment failure means the deployment, owner, workspace, or verified backup is missing before the actor starts.
- A tool failure means the browser-control tool fails on its own.
- An inconclusive result means the lifecycle state, restored bytes, or final deletion outcome cannot be proved from product records.
- The likely lower layer is the Workspace lifecycle witness coverage owned by the U1 test lane and the backup/restore integration tests under `legacy:docs/specs/20260704-workspace_backup_export_import.md`.
