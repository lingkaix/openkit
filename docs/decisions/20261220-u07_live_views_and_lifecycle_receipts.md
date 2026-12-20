---
status: Accepted
id: u07_live_views_and_lifecycle_receipts
date: "2026-12-20"
level: L1
decider: SUPERVISOR
ruling: SUP-MTMOD-RULING-1220
discussion: "MODULE-1220 U07 removing live catalog operationView, NanoHost status projection, and Workspace sharing operation views from Storage Worker reachable paths"
supersedes: none
---
# Separate live catalog, NanoHost status, and Workspace sharing operation views from worker-reachable owners

## Question

How should `catalog/action-registry.ts`, `runtime/nanohost-runtime-target-records.ts`, and native Workspace lifecycle writers avoid pulling the static App operation registry, live NanoHost status response schema, and live Workspace sharing operation views into the Storage Worker bundles?

## Options

- Move the live discovery, status, and list views into `@openkit/protocol`. Rejected because live App discovery, transport status responses, and sharing list projections are not durable retained models.
- Move `operationView` into Gateway `administration/server-mcp-operations.ts` (`actionDiscovery`, P170), extract `readConfiguredNanoHostRuntimeTargetStatusAsync` and `NanoHostRuntimeTargetStatusObservation` into Hosts `runtime/nanohost-runtime-target-status.ts` (P178), and extract Workspace lifecycle receipt/retirement helpers into Workspace `storage/workspace-lifecycle-receipts.ts` (P179), retargeting all native callers directly. Chosen.

## Criteria

Engineering doctrine D-P6, D-P8, and D-P11 and AGENTS.md Q-2/Q-3 require removing live App registry and response projections from worker-reachable modules without creating duplicate owners, changing behavior, or adding new SQLite sites.

## Choice

1. **Gateway**: Move `operationView` and its `@openkit/app-api-schemas` static registry imports (`ACTION_OPERATION_DEFINITIONS`, `OPERATION_DEFINITIONS`, `isJsonOperationId`, `operationMcpEligible`) out of `catalog/action-registry.ts` (P168) and `catalog/resource-catalog.ts` (P169) directly into `administration/server-mcp-operations.ts` (`actionDiscovery.operationView`, P170).
2. **Hosts**: Extract `readConfiguredNanoHostRuntimeTargetStatusAsync` and `NanoHostRuntimeTargetStatusObservation` from `runtime/nanohost-runtime-target-records.ts` (P81) into `runtime/nanohost-runtime-target-status.ts` (P178) with narrowed Hosts -> Entry (`config/mode.ts`, P107 `CoreMode`) and Hosts -> Execution (`storage/core-write-reads.ts`, P87 `AsyncReadResult`) edges, and retarget `auth/nanohost-operations.ts`, `diagnostics/readiness.ts`, and `runtime/nanohost-runtime-target.ts`.
3. **Workspace**: Extract `CORE_RECEIPT_OWNER`, `accessDenied`, `recoveryRequired`, `requireRetirementAdministrator`, `requireRetirableRegistryVersion`, `requireNoRetirementDeletion`, `requireNoLifecycleAudit`, `recordLifecycleAudit`, `requireDisabledUser`, and `applyControlWorkspaceRetirement` into `storage/workspace-lifecycle-receipts.ts` (P179) using existing Database P33/P64/P70, Identity P04, Policy P57, and Entry P34/P53 (`auditEventFromRow`, `recordServerAuditEvent`), and retarget `storage/workspace-sharing-native.ts`, `storage/workspace-recovery-target-native.ts`, `storage/control-store-admission.ts`, `auth/user-disable-native.ts`, and `workspace-sharing-operations.ts`. Re-key the two unchanged `query:prepare` SQLite sites (`requireNoLifecycleAudit` and `requireDisabledUser`) one-to-one from `workspace-sharing-operations.ts` to `storage/workspace-lifecycle-receipts.ts` in `scripts/main-sync-api-allowlist.json` and `scripts/storage-access-baseline.json` (net count delta 0).

## Premises

All moved functions keep identical logic, error classes/codes/causes, SQL queries, and authorization checks. No runtime behavior or persisted format changes.

## Effects

- `docs/core/module-map.json` and `docs/core/module-map.md`: register `runtime/nanohost-runtime-target-status.ts` (Hosts, P178) and `storage/workspace-lifecycle-receipts.ts` (Workspace, P179), update P53/P57/P81/P107/P168/P170, and add exact narrowed cross-owner edges.
- `scripts/module-boundary-baseline.json`: shrink removed `privateImports` and `wrongDirection` allowances.
- `scripts/main-sync-api-allowlist.json` and `scripts/storage-access-baseline.json`: one-to-one path rekey of the two unchanged `query:prepare` sites in `requireNoLifecycleAudit` and `requireDisabledUser` from `workspace-sharing-operations.ts` to `storage/workspace-lifecycle-receipts.ts` (net delta 0).

## Reasoning

Separating these three live view projections cuts three major `@openkit/app-api-schemas` branches (`action-registry`, `nanohost-runtime-target-records`, and `workspace-sharing-operations`) out of the Storage Worker dependency graph while keeping every owner boundary single-source and clean.
