---
status: Accepted
id: read_worker_workspace_authority
date: "2026-12-20"
level: L1
decider: MAINTHREAD-1220 implementation under SUP-MTMOD-RULING-1220
ruling: SUP-MTMOD-RULING-1220
discussion: "MT-03 off-Main Workspace membership and Core authority reads via dedicated read worker"
supersedes: none
---
# Route Workspace Membership and Core Authority Reads Through the Dedicated Read Worker

## Question

How should Main-thread Workspace reads obtain generation-pinned membership snapshots and current Core authority facts without routing read-only queries through the writer's capacity reservation path (`client.coreSharing`) or running synchronous `authorizeWorkspace` SQLite prepares on Main?

## Options

- Keep `workspace.membership.query` on writer `client.coreSharing` and add a separate read-only flag to skip capacity reservation. Rejected because read-only queries still serialize behind writes on the writer worker and still leave `authorizeWorkspace` SQLite prepares on Main.
- Add a new Identity port and a six-part read admission controller in `CoreWriteEntry`. Rejected because existing Identity ports `P04` and `P44` already own request-scoped membership context and worker-side membership reads, and a client-side in-flight ordinary read cap with a readback bypass bounds the read worker without extra broker state.
- Export `readWorkspaceAuthorityInWorker` from existing Identity port `P44` (`apps/nanocore/src/auth/workspace-membership-native.ts`), add a narrowed `Database -> Identity` edge from `storage/core-write-c2a-read-worker.ts` to `P44`, export `resolveWorkspaceAuthoritySnapshot` and its plain-data types from existing Identity port `P04` (`apps/nanocore/src/auth/identity-port.ts`), dispatch `core.workspace-authority-read` through `readCoreSnapshotAtRoot` on `CoreWriteC1ReadWorkerClient` with a client-side 64-read ordinary cap and readback bypass, and delete the writer `workspace.membership.query` branch. Chosen.

## Criteria

Engineering Doctrine D-P4, D-P5, D-P8, and D-P11 require eliminating the writer capacity probes and synchronous Main authorization prepares on the K=4 read path while keeping `workspace-membership-native.ts` worker-only, preserving single-decision AsyncLocalStorage revocation binding, avoiding new port allocations, and keeping both Storage Worker bundles free of `lib/store.ts` and `@openkit/app-api-schemas`.

## Choice

Extend Identity port `P44` (`apps/nanocore/src/auth/workspace-membership-native.ts`) with `readWorkspaceAuthorityInWorker`, add a narrowed `Database -> Identity` allowance in `docs/core/module-map.json` exclusively for `apps/nanocore/src/storage/core-write-c2a-read-worker.ts` -> `apps/nanocore/src/auth/workspace-membership-native.ts`, extend Identity port `P04` (`apps/nanocore/src/auth/identity-port.ts`) with `resolveWorkspaceAuthoritySnapshot` and its plain-data snapshot types, enforce a client-side 64-read cap for ordinary reads with a readback bypass in `CoreWriteC1ReadWorkerClient`, add read-only entry runtime queue/host observation points in `core-write-test-points.ts`, and delete `workspace.membership.query` from `workspace-sharing-codecs.ts`, `workspace-sharing-native.ts`, and `control-store-worker.ts`.

## Premises

`CoreWriteC1ReadWorkerClient` already serves bounded WAL snapshot reads on Core openings via `readCoreSnapshotAtRoot` with verified physical identity, opening generation checks, and backup-hold coordination. Each `core.workspace-authority-read` call pins one Core opening and snapshot for Core authority facts, reads each selected Workspace's members and invitations on a separate generation-pinned Workspace handle, and (when listing more than one page of Workspaces) fetches subsequent pages in separate worker calls while keeping the first page's Core facts (re-checked after awaits at disclosure). This eliminates writer `statfsSync` probes and live Main authorization prepares without adding a process-wide cache or claiming a single cross-database or cross-page transaction.

## Effects

- `docs/core/module-map.json` and `docs/core/module-map.md` extend existing ports `P04` and `P44` and add a single narrowed `Database -> Identity` allowance for `storage/core-write-c2a-read-worker.ts` -> `auth/workspace-membership-native.ts` with zero new port IDs and zero baseline growth.
- `apps/nanocore/src/auth/workspace-membership-worker-read.ts` queries `core.workspace-authority-read` via `readCoreSnapshotAtRoot`, and `workspace-sharing-codecs.ts`, `workspace-sharing-native.ts`, and `control-store-worker.ts` drop the dead writer `workspace.membership.query` path.
- `apps/nanocore/src/storage/core-write-c1-reconciler.ts` caps ordinary in-flight reads at 64 on the client while letting `readProductReadback` bypass the cap, and `core-write-entry.ts` / `core-write-test-seams.ts` / `core-write-test-points.ts` expose read-only entry runtime queue/host observation.

## Reasoning

Reusing `readCoreSnapshotAtRoot`, `P04`, and `P44` removes both K=4 bottlenecks in one cut without touching `control-store-worker-client.ts`'s bridge surface, without pulling `workspace-membership-native.ts` into Main's import graph, and without relaxing Policy Kernel evaluation or mid-request revocation rechecks.
