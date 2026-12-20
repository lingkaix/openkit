---
status: Accepted
id: history_worker_graph_isolation
date: "2026-12-20"
level: L1
decider: MAINTHREAD-1220 implementation under SUP-MTMOD-RULING-1220
ruling: SUP-MTMOD-RULING-1220
discussion: "MT-08a worker-only History writer isolation from Main module graph"
supersedes: none
---
# Isolate Worker-Only History Writers from the Main Module Graph

## Question

How should NanoCore remove worker-only History SQLite writers (`apps/nanocore/src/storage/control-store-products.ts` and `apps/nanocore/src/storage/control-store-pending.ts`) from the Main-thread value-import graph without rewriting their SQL, duplicating codecs, or adding new module-map port IDs?

## Options

- Duplicate `ControlEventAppendSchema`, item-attribution checks, and terminal comparators between Main and worker files. Rejected because `DM-1` requires a single owner for every contract and validation rule.
- Copy worker-only review, goal, and recovery command handlers along with their raw SQLite `.prepare` calls into new files. Rejected because moving unchanged raw SQL across files grows `scripts/storage-access-baseline.json` and `scripts/module-boundary-baseline.json` for new importer files.
- Move pure codecs, validators, and capability lookup onto existing ports `P33` (`apps/nanocore/src/storage/control-store-input.ts`), `P49` (`apps/nanocore/src/storage/workspace-terminal-publication.ts`), and `Database`-internal `apps/nanocore/src/storage/control-store-publication-codecs.ts`; expose `prepareRetainedControlEntries` and `remapControlThreadOwners` on existing History port `P144` (`apps/nanocore/src/storage/control-store-products.ts`); and inject the worker-only product and pending writers from `apps/nanocore/src/storage/control-store-worker.ts` into the worker-only command entry points of `artifact-reviews.ts`, `runtime/goal-owner.ts`, and `storage/control-store-recovery.ts`. Chosen.

## Criteria

Engineering Doctrine D-P5, D-P8, and D-P11 and `MAINTHREAD-1220` §3.A.6 require removing worker-only SQLite implementations from Main's reachability graph without rewriting their SQL, while adding zero new module-map port IDs, zero compatibility layers, and strictly shrinking `scripts/main-sync-api-allowlist.json` and `scripts/module-boundary-baseline.json`.

## Choice

Extend existing Database port `P33` (`apps/nanocore/src/storage/control-store-input.ts`) with `ControlItemAppendError`, `assertImmutableItemAttribution`, `nativeUserDatabasePath`, `preparedControlEntryPayloads`, and `readPreparedControlEntry`; move `StagedControlEventAppendSchema`, `ControlEventAppendSchema`, `ControlEventAppend`, and `ControlEventAppendResult` into `apps/nanocore/src/storage/control-store-publication-codecs.ts`; extend existing History port `P49` (`apps/nanocore/src/storage/workspace-terminal-publication.ts`) with `checkControlItemAppend`, `eventAgreesWithSealedTurnOutcome`, `eventConflictsWithSealedTurnOutcome`, `terminalEventMatchesTerminal`, `terminalSnapshotItemMatches`, `terminalSnapshotMatchesRecord`, and `loadControlTerminalProofOwners`; extend existing History port `P144` (`apps/nanocore/src/storage/control-store-products.ts`) with `prepareRetainedControlEntries` and `remapControlThreadOwners`; and inject the worker-only writers from `apps/nanocore/src/storage/control-store-worker.ts` into `artifact-reviews.ts`, `runtime/goal-owner.ts`, and `storage/control-store-recovery.ts`.

## Premises

All 55 SQLite sites in `apps/nanocore/src/storage/control-store-products.ts` and all 3 SQLite sites in `apps/nanocore/src/storage/control-store-pending.ts` execute exclusively inside the pinned storage writer worker, and `apps/nanocore/src/storage/control-store-worker.ts` already imports both files. Moving the 4 pure Knowledge record type definitions from `apps/nanocore/src/lib/store.ts` to `apps/nanocore/src/storage/workspace-file-records.ts` also breaks the `workspace-file-records.ts -> lib/store.ts` type-import cycle.

## Effects

- `docs/core/module-map.json` and `docs/core/module-map.md` extend existing ports `P33`, `P49`, and `P144`, adding zero new port IDs and shrinking `scripts/module-boundary-baseline.json` (`privateImports` `-19`, `cycleEdges` `-9`).
- `apps/nanocore/src/storage/control-store-products.ts` and `apps/nanocore/src/storage/control-store-pending.ts` leave NanoCore's Main-thread reachability graph completely, shrinking `scripts/main-sync-api-allowlist.json` by 58 sites (`2074 -> 2016`).
- `apps/nanocore/src/storage/control-store-worker.ts`, `apps/nanocore/src/artifact-reviews.ts`, `apps/nanocore/src/runtime/goal-owner.ts`, `apps/nanocore/src/runtime/pending-requests.ts`, `apps/nanocore/src/storage/control-store-recovery.ts`, and `apps/nanocore/src/lib/store.ts` preserve identical runtime and worker-transaction semantics with zero compatibility shims.

## Reasoning

Reusing existing ports `P33`, `P49`, and `P144` and injecting worker-only writers from the storage worker removes 58 worker-only Main sync API sites and 9 import-cycle edges in one minimal, behavior-preserving cut while keeping every SQL writer intact at its single owner.
