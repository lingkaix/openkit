---
status: Accepted
id: u13_workspace_mutation_admission
date: "2026-12-20"
level: L1
decider: SUPERVISOR
ruling: SUP-MTMOD-RULING-1220
discussion: "MODULE-1220 U13 isolating process-local Workspace mutation admission, freeze ownership, recovery bindings, and deletion tails in Database storage/workspace-mutation-admission.ts"
supersedes: none
---
# Give process-local Workspace mutation admission one owner

## Question

How should process-local Workspace mutation admission (resolved-root map, gate state, capture closure, blocker checks, lease counts, drain waiters, recovery bindings, and deletion tails) be separated from `storage/control-store-worker-client.ts` without changing the public client surface, splitting the canonical-root map, or weakening `check-core-write-recut.mjs` entry-copy proofs?

## Options

- Move only the owner-binding interfaces out of `storage/control-store-worker-client.ts`. Rejected because it leaves all shared mutation admission machinery inside the client.
- Move the owner adapter closures with mutation admission. Rejected because it would export transport internals and create a return cycle to the client.
- Extract `WorkspaceMutationAdmission` and its process-local `workspaceMutationOwners` map into Database `storage/workspace-mutation-admission.ts` with an `onFreezeRelease` callback for per-client lifecycle registration invalidation, delegate the client's public and internal scope methods to one instance, and keep the client's public export surface and `check-core-write-recut.mjs` entry-copy proof unchanged. Chosen.

## Criteria

Engineering doctrine D-P6, D-P8, and D-P11 and AGENTS.md Q-2/Q-3 require one owner for process-local mutation admission with zero return import to `storage/control-store-worker-client.ts`, zero protocol import outside entry owners, and zero new cross-owner ports past `P03`.

## Choice

1. **Database (`storage/workspace-mutation-admission.ts`)**: Create `WorkspaceMutationAdmission`, exporting `WorkspaceMutationAdmission`, `WorkspaceMutationScope`, `WorkspaceMutationLease`, `ControlRecoveryNativeBinding`, `WorkspaceFreezeAdmission`, `WorkspaceFrozenAdmission`, `WorkspaceRecoveryFreezeOrigin`, `WorkspaceMutationLatePublisher`, and `WORKSPACE_MUTATION_LATE_PUBLISHERS`. Keep `workspaceMutationOwners` module-private so all clients share one map per canonical data root. Provide `scopeFor`, `gateFor`, `enterScope`, and `isScopeClosed` for client-internal calls and an `onFreezeRelease` callback for `#workspaceLifecycleRegistry` invalidation. Keep `ControlRecoveryNativeBinding` parameterized over `TCommand extends { readonly dataRoot?: string }` so the module does not import `storage/control-store-worker-protocol.ts`.
2. **Database (`storage/control-store-worker-client.ts`)**: Instantiate one `#workspaceAdmission = new WorkspaceMutationAdmission({ onFreezeRelease })`, delegate all public freeze/resume/transfer/restore/ownership/binding/enter/late-enter/close/reopen/inspection/exclusive-deletion methods and internal `#workspaceMutations`/`#workspaceGate`/`#enterScope`/`#isScopeClosed` call sites to it, and preserve the exact exported types/constants and `freezeEntry`/`freezeBlockers` entry-copy checks.
3. **Module map (`docs/core/module-map.json`)**: Register `apps/nanocore/src/storage/workspace-mutation-admission.ts` under Database `pathGlobs` with no new port past `P03`.

## Premises

All freeze/drain/resume/recovery-binding/deletion-tail semantics, canonical-root map sharing across clients, token invalidation, and once-only release behavior remain identical. No wire format, persisted format, or public port changes.

## Effects

- `docs/core/module-map.json`: register `apps/nanocore/src/storage/workspace-mutation-admission.ts` in Database `pathGlobs`.
- `scripts/structure-baseline.json`: shrink removed `multi-module-unit` allowances from `storage/control-store-worker-client.ts`.

## Reasoning

Separating `WorkspaceMutationAdmission` removes ~470 lines of process-local admission state and gate mechanics from `control-store-worker-client.ts` into a cohesive Database module with zero dependency on the worker protocol or client lifecycle.
