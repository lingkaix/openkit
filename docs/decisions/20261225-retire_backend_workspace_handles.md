---
status: Accepted
id: retire_backend_workspace_handles
date: "2026-12-25"
level: L1
decider: CLEAN-BASE-1222 primaries 28e5fe96, 922239df, and 9967722a
ruling: "Retire sync.backend-handle-list, its protocol and App API shapes, and its Workspace changes section together with dropping the zero-writer backend_workspace_handles table."
discussion: "scope-moves-1224 review by 28e5fe96 (2026-12-25 21:04Z) and S-14 approval by 922239df (2026-12-25 21:34Z)"
supersedes: none
---

# Retire sync.backend-handle-list together with the unused backend_workspace_handles table

## Question

`docs/decisions/20261223-worker_context_delivery_proof.md` ended writes to `backend_workspace_handles` because Sandbox records of Execution own Worker environment release, while noting that `sync.backend-handle-list` would stay readable for existing rows. Now `scope-moves-1224` drops `backend_workspace_handles` as a zero-writer table. Should `sync.backend-handle-list` remain as a dead operation that always answers an empty list, or retire completely?

## Options

- Keep `sync.backend-handle-list` returning an empty list and keep the Backend handles section on Workspace changes. Rejected. A permanent empty read endpoint and dead UI section contradict DA-1 and Q-2 once the backing table is dropped.
- Retire `sync.backend-handle-list`, remove its protocol and App API schemas, and remove the Backend handles section from Workspace changes in the same landing that drops `backend_workspace_handles`. Chosen.

## Criteria

Engineering Doctrine D-P4, D-P5, and D-P6, and root `AGENTS.md` DA-1 and Q-2.

## Choice

`sync.backend-handle-list` is retired in `scripts/operation-stability.json` so its identity cannot be reused, and its definition, schemas, Core handler, and Web Workspace changes section are removed. Execution Sandbox records remain the sole owner of Worker environment release state.

## Premises

1. No production path writes to `backend_workspace_handles`, and the sealed `v0.2.0-rc.7` Data Root holds zero rows in it.
2. `sync.backend-handle-list` is a `release-coupled` operation with no settled-contract obligation.

## Effects

- `docs/decisions/20261223-worker_context_delivery_proof.md`: replaces the effect line "`sync.backend-handle-list` gets no new entries. Its stored rows stay readable."
- `docs/core/retained-format-register.json` and `tests/retained-format-register.test.mjs`: drops Family 6 ("Original NanoHost retirement inspection") and Family 9 ("Workspace capture protection"), removes `harness_handle_image_digests` and `worker_control_rejected_evidence` from Family 19, updates Family 51 and stale Workspace database paths and predecessor locations, records the Core Audit Workspace-reference and User store `userId` guard limits, and registers the six new migration tags in `Native migration journals`.
- `apps/nanocore/drizzle/` and `apps/nanocore/src/storage/nanohost-store-descriptor.ts`: drops the five zero-writer tables (`workspace_capture_records`, `resolved_agent_setups`, and `backend_workspace_handles` in `workspace/0001_scope_owner_guards_and_drop_unused.sql`; `harness_handle_image_digests` and `worker_control_rejected_evidence` in `extensions/nanohost/0004_drop_unused_tables.sql` and `nanoHostStoreDescriptor.requiredTables`) and installs single-owner SQL triggers across `core/0001_scope_owner_guards.sql`, `user/0001_scope_owner_guards.sql`, `workspace/0001_scope_owner_guards_and_drop_unused.sql`, `services/server-knowledge/0001_scope_owner_guards.sql`, and `app/0002_scope_owner_guards.sql`.
- `scripts/operation-stability.json`: `sync.backend-handle-list` moves from `active` to `retired`.
- `release-notes/v0.2.0-breaking-list.txt`: records the retirement of `sync.backend-handle-list`.
- `scripts/check-replaced-error-cause.mjs`: removes one stale baseline allowance for the retired operation.
- `packages/protocol`, `packages/app-api-schemas`, `packages/core-client`, `apps/nanocore`, `apps/web`, `apps/nanocore/openapi/app-api.openapi.json`, and `skills/openkit-ops/scripts/openkit`: removes `sync.backend-handle-list`, `BackendWorkspaceHandleSchema`, `BackendWorkspaceHandleReaderSchema`, `BackendWorkspaceTransportRefSchema`, `ListBackendWorkspaceHandlesResponseSchema`, dead zero-writer readers and copy helpers, and the Workspace changes Backend handles UI section.
- `apps/nanocore/src/storage/worker-records-agree.contract.test.ts` and `apps/nanocore/src/storage/workspace-sync-visibility.contract.test.ts` (V-5 test disposition): retires the test case whose sole purpose was reading rows from the dropped `backend_workspace_handles` table and removes `backend_workspace_handles` and `sync.backend-handle-list` assertions while keeping all live sync visibility checks intact.

## Reasoning

First-party APIs and UI surfaces carry no compatibility obligation once the retained data has no producer and no rows; removing the operation and its empty section leaves one true owner for Worker environment release.
