---
status: Accepted
---
# Module Map

This document records the current NanoCore and NanoHost module projection used by the v0.2.1 convergence baseline. It makes the present implementation boundaries visible; it does not move ownership, approve the present coupling, or create a new runtime mechanism. The machine-readable projection is `docs/core/module-map.json`, and `scripts/check-module-deps.mjs` is its executable check.

This document does not own product behavior, object lifecycle, wire contracts, storage formats, or the target design of later convergence slices. Those decisions remain with their existing Core aspects and accepted owners.

## Purpose

The projection names nine convergence modules, their present file scope, their public entry points, the objects they own for convergence accounting, and the dependency directions allowed by the convergence baseline. It exists so later changes can be compared with the present state instead of with an idealized state.

The map is intentionally honest about incomplete coverage and duplicate ownership. A high count is a measurement of the current tree, not a failure of the check.

## Module Inventory

| Module | Present responsibility assigned in this projection | Owned convergence objects |
| --- | --- | --- |
| M1 ProtocolAndDbKernel | Shared protocol, canonical encoding, database opening, durable file, identity, and control-store kernel code. | None in the object map. |
| M2 WorkspaceOwner | Workspace lifecycle, membership, deletion, recovery, synchronization, capture, quarantine, and Workspace persistence. | O01-O08 Workspace registry, control, deletion, capture, quarantine, reconciliation, membership, and invitation objects. |
| M3 TurnAndSessionOwner | Turn, Thread, AgentSession, pending request, checkpoint, Goal, recurring-work, and server-work coordination. | O09-O15 Turn, Thread, AgentSession, checkpoint, pending request, terminal fact, and server-work objects; O46 recurring schedule objects. |
| M4 SchedulerAndAttemptOwner | Scheduler queue entries, execution attempts, Worker backend sessions, Worker control, dispatch, and execution grants. | O16-O23 scheduler admission, execution attempt, Worker backend session, start binding, Worker control, and image settlement objects. |
| M5 CloseoutCoordinator | Execution journals, command-request evidence, closeout, restart recovery, administrator cleanup, and the data-root lock. | O35-O38 execution journal, idempotency, data-root lock, and active Policy quarantine objects. |
| M6 SandboxAndVolumeOwner | Sandbox incarnation, Harness, runtime binding, work-slot Volume attachment, drain, release, and purge state. | O24-O30 Sandbox runtime, Harness, runtime binding, and worker storage objects. |
| M7 TransportAndVaultOwner | NanoHost transport admission and dispatch, Host Epoch records, Vault references and grants, access tokens, and Harness Login authority. | O31-O34 RuntimeTarget, integration identity, transport Token, and credential slot objects; O39-O45 Vault and access-token objects. |
| M8 HostEpochRuntime | The Rust NanoHost epoch coordinator and execution-host runtime. | None in the NanoCore object map; the Rust host runtime is outside those durable object rows. |
| M9 TableDrivenTestSupport | Test support, stock Host peers, fixtures, and owner-driven test builders. | None |

The JSON uses the object-map row names exactly rather than the shorter conceptual C1 nouns. This keeps the lane output joinable with the C1 object model.

## Public Entry Points

The JSON projection lists the entry-point name, kind, path, and line for each module. The checker validates that each cited file exists and that each cited line is inside that file. A file containing one listed public entry point is treated as a public entry-point file for dependency counting.

The current principal entry-point files are:

| Module | Entry-point files |
| --- | --- |
| M1 | `packages/protocol/src/common/canonical-json.ts`, `packages/protocol/src/common/string-order.ts`, `apps/nanocore/src/runtime/nanohost-effect-identity.ts`, `apps/nanocore/src/storage/db.ts`, `apps/nanocore/src/storage/app-db.ts` |
| M2 | `apps/nanocore/src/workspace-sharing.ts`, `apps/nanocore/src/runtime/workspace-sync-operations.ts` |
| M3 | `apps/nanocore/src/runtime/orchestrator.ts`, `apps/nanocore/src/runtime/pending-requests.ts`, `apps/nanocore/src/runtime/worker-checkpoints.ts`, `apps/nanocore/src/storage/control-store-products.ts` |
| M4 | `apps/nanocore/src/scheduler-records.ts`, `apps/nanocore/src/runtime/execution-attempts.ts`, `apps/nanocore/src/runtime/scheduler-dispatch-service.ts` |
| M5 | `apps/nanocore/src/runtime/execution-journal.ts`, `apps/nanocore/src/runtime/execution-reconciler.ts`, `apps/nanocore/src/bootstrap/lock.ts` |
| M6 | `apps/nanocore/src/runtime/nanohost-harness-records.ts`, `apps/nanocore/src/runtime/worker-storage-binding-records.ts` |
| M7 | `apps/nanocore/src/runtime/nanohost-session-dispatch.ts`, `apps/nanocore/src/auth/nanohost-transport-admission.ts`, `apps/nanocore/src/runtime/harness-login-authority.ts`, `apps/nanocore/src/vault/vault-grants.ts`, `apps/nanocore/src/vault/vault-references.ts` |
| M8 | `apps/nanohost/src/epoch_coordinator.rs` |
| M9 | `apps/nanocore/src/test-support/admitted-nanohost.ts`, `apps/nanocore/src/test-support/native-task-admission.ts`, `apps/nanocore/src/test-support/scheduler-admissions.ts`, `apps/nanocore/src/test-support/store.ts`, `apps/nanocore/src/test-support/nanohost-owner.ts` |

## Allowed Dependency Directions

The JSON field `allowedDependencies` uses `from` for the importing module and `to` for the imported module. A module may always use itself. The current TypeScript allowance is:

- M2, M3, M6, and M7 may import M1.
- M7 may import M3 for the Thread Login projection.
- M4 may import M1, M2, M3, M6, and M7.
- M5 may import M1, M2, M3, M4, M6, and M7.
- M9 may import M1 through M8 because it is test-only support.

No peer dependency is allowed between M2, M3, M6, and M7 except the named M7 to M3 projection. M8 is outside the TypeScript import graph because NanoCore reaches it through the NanoHost transport rather than a TypeScript import.

## Check Semantics

The checker scans reusable `.ts` modules below `apps/nanocore/src`. It excludes declaration files and test entrypoint files whose names end in `.test.ts` or `.test-d.ts`; those test entrypoints are leaves rather than reusable modules. Test-support and fixture modules remain in the graph and can belong to M9. It reads static `import` and `export ... from` specifiers only, resolves relative specifiers including the TypeScript use of `.js` specifiers for `.ts` files, and ignores package, runtime, dynamic-import, and unresolved specifiers.

The checker prints these counts as JSON:

- `filesWithoutModule`: scanned files matched by no module glob.
- `filesInTwoModules`: scanned files matched by more than one module glob.
- `forbiddenEdges`: definite cross-module import edges with no allowed module pair.
- `nonPublicCrossModuleImports`: definite cross-module import edges whose target file is not a public entry-point file in any target module.

An edge is definite only when the importer module set and target module set are disjoint. When a file belongs to several modules, an edge can have an internal explanation that the checker cannot disprove; the checker therefore keeps the edge counts as lower bounds and exposes the ambiguity through `filesInTwoModules`.

## Current Multi-Module Files

The current projection intentionally assigns these files to more than one module because the inspected implementation or input convergence evidence shows cross-owner responsibility:

| File | Modules |
| --- | --- |
| `apps/nanocore/src/lib/store.ts` | M2, M3 |
| `apps/nanocore/src/runtime/cancelled-admission-checkpoint-cleanup.ts` | M3, M4, M5 |
| `apps/nanocore/src/runtime/turn-executor-factory.ts` | M3, M4, M6, M7 |
| `apps/nanocore/src/runtime/worker-governance-turn-executor.ts` | M3, M4, M6 |
| `apps/nanocore/src/storage/control-store-recovery.ts` | M2, M3, M5 |
| `apps/nanocore/src/storage/control-store-worker-client.ts` | M1, M2, M3, M4, M5, M6, M7 |
| `apps/nanocore/src/storage/control-store-worker.ts` | M1, M2, M3, M4, M5, M6, M7 |
| `apps/nanocore/src/storage/core-journal-native.ts` | M4, M5, M6 |
| `apps/nanocore/src/storage/vault-native.ts` | M3, M7 |

## Maintenance Boundary

A change that moves code across these boundaries or changes a public entry point updates `docs/core/module-map.json` in the same change. The Markdown projection is a reading aid only; the JSON file is the input consumed by the checker. This map does not authorize new compatibility layers, duplicate writers, or temporary mechanisms.
