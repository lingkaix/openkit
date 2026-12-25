---
status: Accepted
id: notebook_storage_reset_and_server_knowledge_store
date: "2026-12-25"
level: L2
decider: Engineer
ruling: "Single last-before-v0.2.0 baseline reset for Core, User, and Workspace SQLite databases, unified four-table notebook storage across all three scopes, and a separate Server Knowledge database (`server/knowledge/knowledge.sqlite`) that is never created on reads"
discussion: "Sprint K storage reset and Server Knowledge isolation"
supersedes: none
---
# Unified notebook storage reset and separate Server Knowledge store

## Question

Workspace Knowledge, User Memory, and Server Knowledge previously kept parallel SQLite tables, sidecar Markdown Proposal files, JSON Review files, JSONL forgotten-page files, and on-disk copies of `scope-schema.yaml`, while Server Knowledge stored its heads and Proposals inside `server/db/core.sqlite`. Before v0.2.0 final freezes retained SQLite schemas, should the three notebooks move to one shared four-table SQLite model, isolate Server Knowledge into its own database file, and fold the pre-v0.2.0 migration chains into single baselines?

## Options

- A. Reset `core`, `user`, and `workspace` to single `0000_baseline` migrations carrying one unified four-table notebook schema (`notebook_heads`, `notebook_proposals`, `notebook_decisions`, `notebook_suppressions`), create `server/knowledge/knowledge.sqlite` under `services/server-knowledge` with the same four tables plus Audit and receipt tables, and delete the legacy parallel tables and sidecar files. Chosen.
- B. Keep incremental migrations on top of prerelease baselines and leave Server Knowledge tables inside `server/db/core.sqlite`. Rejected. Prerelease data is disposable before v0.2.0 final, incremental tables keep obsolete columns and divergent shapes across scopes, and storing Server Knowledge in `core.sqlite` couples Server Knowledge damage to Core boot.

## Criteria

Engineering Doctrine D-P4 (no compatibility shims above retained data), D-P5 and D-P6 (one home per fact, one mechanism across the three notebooks), and D-P15 (damage in one scope stays in that scope without blocking sign-in or unrelated Workspaces).

## Choice

1. `core`, `user`, and `workspace` each carry one `0000_baseline` SQLite migration with a new timestamp later than all prerelease migrations. Light App and NanoHost journals remain unchanged. Core refuses backups and Data Roots whose ledger belongs to a different OpenKit version before modifying any live file.
2. Workspace Knowledge (`workspace.sqlite`), User Memory (`user.sqlite`), and Server Knowledge (`server/knowledge/knowledge.sqlite`) share the same four tables (`notebook_heads`, `notebook_proposals`, `notebook_decisions`, `notebook_suppressions`) and one off-Main storage module (`apps/nanocore/src/storage-operations/knowledge.ts`). Page text and `schema/scope-schema.yaml` live only inside the SHA-256 Git tree; Proposal Markdown files, Review JSON files, JSONL suppression files, and on-disk schema copies are removed.
3. Server Knowledge owns `server/knowledge/knowledge.sqlite` alongside `server/knowledge/notebook.git` and records its existence under `storage.server-owner:server-knowledge` in `core.sqlite`. Reads never create the file; first write creates it atomically. Missing or damaged Server Knowledge storage holds only `service:server-knowledge` while sign-in, Workspaces, and User Memory continue. Server Audit reads merge `core.sqlite` and `server/knowledge/knowledge.sqlite` when present and fail closed when a recorded Server Knowledge store is lost or damaged.
4. Suppression records use their own entity ID prefix (`ksup_`) distinct from Knowledge Sources (`ks_`), decision state is derived from structural decision invariants without relying on wall-clock order or implicit rowids, and SQLite `CHECK` constraints use case-sensitive `GLOB` rules for `usr_?*` actors and `sha256:*` page digests.

## Premises

1. Pre-v0.2.0 prerelease Data Roots and backups are disposable; v0.2.0 final begins the additive-only SQLite compatibility obligation.
2. `notebook_suppressions` intentionally carries no foreign key to `notebook_heads` so restoring a Workspace backup made before a notebook existed still carries over active masks.
3. Deployment backups record whether Server Knowledge existed in `core.sqlite`; restoring a backup taken before first use cleanly leaves Server Knowledge unused, while a backup whose `core.sqlite` records Server Knowledge without its database file is refused.

## Effects

- `apps/nanocore/drizzle/core/`, `apps/nanocore/drizzle/user/`, `apps/nanocore/drizzle/workspace/`, `apps/nanocore/drizzle/services/server-knowledge/`: single `0000_baseline` migration files and journals.
- `apps/nanocore/src/storage/schema/knowledge.ts`, `apps/nanocore/src/storage-operations/knowledge.ts`, `apps/nanocore/src/knowledge/knowledge-records.ts`: unified four-table schema, codecs, and storage operations.
- `apps/nanocore/src/storage/boot-preparation.ts`, `apps/nanocore/src/storage/storage-worker.ts`, `apps/nanocore/src/storage/data-root-backup.ts`, `apps/nanocore/src/audit-events.ts`: Server Knowledge database lifecycle, isolation, backup admission, and Audit merging.
- `packages/protocol/src/common/entity-id.ts`: `ksup` entity kind for forget and mask records.
- `docs/core/retained-format-register.json`: updated journal entries and unified Knowledge format families.

## Reasoning

Unifying the three notebooks on one table layout and one storage module removes three diverging copies of Proposal, Review, and suppression state, keeps Server Knowledge failures out of `core.sqlite`, and establishes a clean single baseline immediately before v0.2.0 final freezes retained SQLite formats.
