---
status: Accepted
id: u01_store_utility_detachment
date: "2026-12-20"
level: L1
decider: SUPERVISOR
ruling: SUP-MTMOD-RULING-1220
discussion: "MODULE-1220 U01 removing lib/store.ts as a utility dependency from worker-reachable modules"
supersedes: none
---
# Retarget worker-reachable utility imports from lib/store.ts to their definers

## Question

How should worker-reachable modules obtain `commandRequestKey`, `commandRequestExpiresAt`, `StoreRecordNotFoundError`, and `quickChatWorkspaceIdForUser` without pulling `apps/nanocore/src/lib/store.ts` into the Storage Worker module graphs?

## Options

- Keep importing these helpers through `lib/store.ts` and rely on bundler tree-shaking. Rejected because `lib/store.ts` has top-level module evaluation edges and pulls runtime store dependencies into both Storage Worker bundles.
- Expose the existing definers on named ports and retarget the eight worker-reachable importers directly to those definers while leaving type-only `lib/store.ts` imports type-only. Chosen.

## Criteria

Engineering doctrine D-P6, D-P8, and D-P11 and AGENTS.md Q-3 require callers to import each contract directly from its accountable owner through a public port without adding compatibility layers or changing behavior.

## Choice

Expose `commandRequestKey` and `commandRequestExpiresAt` on Database P70 (`apps/nanocore/src/storage/command-request-records.ts`), add Database P172 for `StoreRecordNotFoundError` (`apps/nanocore/src/lib/store-errors.ts`), and add narrowed `allowedDependencies` edges from History `apps/nanocore/src/runtime/goal-owner.ts` and Execution `apps/nanocore/src/storage/control-store-admission.ts` to Workspace P51 (`apps/nanocore/src/storage/workspace-owner-records.ts`). Retarget the eight importers directly and shrink `scripts/module-boundary-baseline.json`.

## Premises

The four helpers are already defined in `storage/command-request-records.ts`, `lib/store-errors.ts`, and `storage/workspace-owner-records.ts`, and `lib/store.ts` merely re-exported them.

## Effects

- `docs/core/module-map.json` and `docs/core/module-map.md`: extend Database P70 with `commandRequestKey` and `commandRequestExpiresAt`, add Database P172 (`apps/nanocore/src/lib/store-errors.ts`, `StoreRecordNotFoundError`), document Workspace P51 in the Workspace row, and add narrowed History -> Workspace (`runtime/goal-owner.ts`) and Execution -> Workspace (`storage/control-store-admission.ts`) edges to `storage/workspace-owner-records.ts`.
- `scripts/module-boundary-baseline.json`: shrink removed `privateImports`, `wrongDirection`, and `cycleEdges` allowances after retargeting the eight importers.
- No runtime behavior, persisted format, wire contract, or existing `lib/store.ts` export changes.

## Reasoning

Importing each helper from its actual definer eliminates eight of nine writer value edges and one of two reader value edges to `lib/store.ts` and breaks the `runtime/idempotent-command.ts -> lib/store.ts` runtime cycle with zero behavior change.
