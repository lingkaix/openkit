---
status: Accepted
id: storage_registry_one_shape
date: "2026-12-22"
level: L1
decider: SUPERVISOR
ruling: CLEAN-BASE-1222
discussion: "CLEAN-BASE-1222 shared off-Main storage path alignment (CR-STORAGE-INV-1222 and reclass-087ae12d0 B4)"
supersedes: none
---

# Align Module Map Active Storage Registry and Ports to the One Off-Main Shape

## Question

How should `docs/core/module-map.json`, `docs/core/module-map.md`, and Database ports `P21` and `P188` reflect the single Entry-composed off-Main storage registry before wide owner migration?

## Options

- Keep the 118 legacy per-domain worker operation entries in `docs/core/module-map.json` alongside the 9 active Gate operations and retain `runSingleFileTransaction` on `P21`. Rejected: conflates the migration backlog with active enforcement and leaves an independent transaction escape hatch on a public port, violating Invariant 3 (`CR-STORAGE-INV-1222`) and `Q-3`.
- Move `storageOperationRegistry` into `Database` so `Database` imports domain owner bundles directly. Rejected: violates `Q-3` and `module-map.md`, which forbid `Database` from importing domain owners.
- Reconcile `docs/core/module-map.json` `operations` to match ONLY the active sealed `storageOperationRegistry` assembled in Entry `apps/nanocore/src/storage-worker-entry.ts` and the five active storage families (`app`, `core`, `nanohost`, `user`, `workspace`), remove `runSingleFileTransaction` from `P21` and `lifecycle-commit-p03.ts`, update `P188` and `P190` exports to match the actual confined-handle and authority-checked public symbols, prune deleted files from `bridgeFiles`, and track the remaining migration backlog outside the active registry in the sprint evidence ledger. Chosen.

## Criteria

Engineering Doctrine D-P5, D-P6, D-P8, and D-P11, together with `CR-STORAGE-INV-1222` Invariants 2 and 3, require one active registry truth, zero independent transaction bypasses on public ports, and exact alignment between the module map and the live Entry composition boundary.

## Choice

Remove `runSingleFileTransaction` from `apps/nanocore/src/storage/lifecycle-commit-p03.ts` and `P21`, replace the removed `StorageReplayAuthorizer` on `P188` with the actual confined-handle, authority-decision, and closed-refusal exports (`StorageReadTx`, `StorageWriteTx`, `StoredIdempotencyReceipt`, `StorageAuthorityDecision`, `StorageOperationRefusalError`, `APPROVED_STORAGE_REFUSALS`, and codecs), add `GateReadCaller` to `P190`, restrict `docs/core/module-map.json` `operations.entries` to the 9 active operations assembled by `apps/nanocore/src/storage-worker-entry.ts` over the 5 surviving families (`app`, `core`, `nanohost`, `user`, `workspace`), and remove deleted legacy files from `bridgeFiles`.

## Premises

A-1. During `CLEAN-BASE-1222`, the former per-domain worker files (`control-store-worker.ts`, `control-store-worker-client.ts`, `control-store-recovery.ts`, `lib/store.ts`, `cancelled-admission-checkpoint-cleanup.ts`) and split `communication` / `server-work` / `unscoped` families were retired onto the single generic `open`/`close`/`write`/`read` worker transport.

A-2. Every migrating owner adds its sealed bundle to `apps/nanocore/src/storage-worker-entry.ts` and adds its corresponding entries to `docs/core/module-map.json` `operations.entries` in the same change (`Q-5`).

## Effects

- [docs/core/module-map.json](../core/module-map.json) updates `P21` (removes `runSingleFileTransaction`), updates `P188` (removes `StorageReplayAuthorizer`, exports `StorageReadTx`, `StorageWriteTx`, `StoredIdempotencyReceipt`, `StorageAuthorityDecision`, `StorageOperationRefusalError`, `APPROVED_STORAGE_REFUSALS`, and registry helpers), updates `P190` (adds `GateReadCaller`), removes 5 deleted paths from `bridgeFiles`, and aligns `operations.families` and `operations.entries` with `apps/nanocore/src/storage-worker-entry.ts`.
- [docs/core/module-map.md](../core/module-map.md) updates the `Database` port summary to match `P21` and `P188`.
- `apps/nanocore/src/storage/lifecycle-commit-p03.ts` removes the exported `runSingleFileTransaction` helper so all registered writes run solely under `ControlStore.write`.
- `docs/core/truth-index.json` is regenerated and verified current.

## Reasoning

Keeping `docs/core/module-map.json` strictly synchronized with the live Entry composition point guarantees that unmigrated legacy operations are never mistaken for active enforcement, eliminates the independent transaction bypass on `P21`, and makes every cross-owner port export verifiable before wide owner migration begins.
