---
status: Accepted
id: read_worker_workspace_product_projection
date: "2026-12-20"
level: L1
decider: MAINTHREAD-1220 implementation under SUP-MTMOD-RULING-1220
ruling: SUP-MTMOD-RULING-1220
discussion: "MT-05 off-Main Workspace metadata, count, and dashboard product projections via Storage Read Worker"
supersedes: none
---
# Route Workspace Metadata, Count, and Dashboard Projections Through the Storage Read Worker

## Question

How should `workspace.list`, `workspace.read`, `workspace.dashboard`, and `workspace.resources` obtain verified Workspace metadata, list totals, and viewer-filtered Thread/Artifact/dashboard projections without running synchronous Main `readNativeProductPages`, lazy `FsStore.getWorkspace` getters, or Main `openAdmittedWorkspaceReadDb` review reads?

## Options

- Keep `store.getWorkspace` and `listOutputArtifacts` synchronous on Main and cache per-Workspace counts in process memory. Rejected because `MAINTHREAD-1220` prohibits process-wide response caches and stale counts on changed revisions.
- Import `auth/thread-visibility.ts` directly into `storage/workspace-file-records.ts` or `storage/core-write-c2a-read-worker.ts`. Rejected because `auth/thread-visibility.ts` depends on `storage/workspace-owner-records.ts`, which creates an import cycle back into `storage/workspace-file-records.ts` and pulls Main store/database chains into the worker graph.
- Export pure `evaluateThreadVisibility` and `readThreadPolicyFacts` from existing Policy port `P05` (`apps/nanocore/src/auth/policy-port.ts`), delegate `auth/thread-visibility.ts` to that single Policy Kernel predicate, export `readWorkspaceProductProjectionInWorker` and its input/result types from existing Workspace port `P29` (`apps/nanocore/src/storage/workspace-file-records.ts`), add `storage/core-write-c2a-read-worker.ts` to the existing narrowed `Database -> Workspace` allowance for `workspace-file-records.ts`, and dispatch `workspace.product-projection` through `readWorkspaceSnapshotAtRoot` on the Storage Read Worker. Chosen.

## Criteria

Engineering Doctrine D-P4, D-P5, D-P8, and D-P11 require eliminating the remaining Main-thread `readNativeProductPages` prepares and lazy count/metadata reads on the four Workspace read operations while preserving exact list-versus-viewer count differences, exact Policy Kernel Thread and output-Artifact visibility, exact dashboard ordering and tie-breaking, zero new port IDs, zero import cycles, and zero `lib/store.ts` or `@openkit/app-api-schemas` inputs in both Storage Worker bundles.

## Choice

Extend Policy port `P05` (`apps/nanocore/src/auth/policy-port.ts`) with `evaluateThreadVisibility` and `readThreadPolicyFacts`, extend Workspace port `P29` (`apps/nanocore/src/storage/workspace-file-records.ts`) with `readWorkspaceProductProjectionInWorker`, `WorkspaceProductProjectionInput`, and `WorkspaceProductProjectionResult`, add `apps/nanocore/src/storage/core-write-c2a-read-worker.ts` to the existing narrowed `Database -> Workspace` rule targeting `apps/nanocore/src/storage/workspace-file-records.ts`, and serve `workspace.product-projection` inside `runInVerifiedShortSnapshot` in `apps/nanocore/src/storage/core-write-c2a-read-worker.ts` alongside Drizzle-validated `staged_workspace_reviews` filtering.

## Premises

`Workspace -> Policy` is already an allowed dependency direction in `docs/core/module-map.json`, and `apps/nanocore/src/auth/policy-port.ts` depends only on `policy/workspace-access.ts` and `auth/thread-policy-ancestors.ts`, keeping the Policy Kernel visibility evaluator cycle-free and bundle-safe. Capturing `personalWorkspaceId` inside the existing `core.workspace-authority-read` Core snapshot (`MT-03`) also avoids Main `openCoreReadDb` calls on personal Workspaces.

## Effects

- `docs/core/module-map.json` and `docs/core/module-map.md` extend existing ports `P05` and `P29` and add `storage/core-write-c2a-read-worker.ts` to the existing `Database -> Workspace` allowance for `storage/workspace-file-records.ts`, adding zero new port IDs and shrinking `wrongDirection` by one (`2132 -> 2131`).
- `apps/nanocore/src/workspace-operation-implementations.ts`, `apps/nanocore/src/workspace-sharing-operations.ts`, `apps/nanocore/src/app-dashboard.ts`, `apps/nanocore/src/retrieval-knowledge-adapter.ts`, and `apps/nanocore/src/lib/store.ts` consume fully materialized read-worker projections after admission recheck for `workspace.list`, `workspace.read`, `workspace.dashboard`, and `workspace.resources` without triggering lazy counts or Main `readNativeProductPages`.
- `apps/nanocore/src/auth/workspace-membership-context.ts`, `apps/nanocore/src/auth/workspace-membership-native.ts`, and `apps/nanocore/src/storage/workspace-owner-records.ts` carry `personalWorkspaceId` in the existing `core.workspace-authority-read` user fact so `quickChatWorkspaceIdForUser` requires no synchronous Main Core read during admitted operations.

## Reasoning

Reusing existing ports `P05` and `P29` keeps one Policy Kernel visibility owner and one Workspace product reader, eliminates every Main SQLite page prepare on the K=4 Workspace read workload, avoids adding any new port ID or compatibility layer, and preserves exact Bundle Gate B compliance (`0 lib/store.ts`, `0 @openkit/app-api-schemas`) on both compiled Storage Workers.
