---
status: Accepted
id: mt_cut0_worker_import_detachment
date: "2026-12-20"
level: L1
decider: SUPERVISOR
ruling: SUP-MTMOD-RULING-1220
discussion: "MAINTHREAD-1220 Cut 0 pure codec, error, and dead-reexport detachment from Main and read worker"
supersedes: none
---
# Detach worker-only SQLite modules from Main and decouple command-request-records from Vault codecs

## Question

How should Main and the C2A read worker stop evaluating worker-only SQLite modules (`communication-*-native.ts`, `worker-image-settlements-records.ts`, `thread-read-membership-native.ts`, `workspace-stage-review-records.ts`) and `storage/vault-native-codecs.ts` when they only need pure Zod codecs, error classes, or unused re-exports?

## Options

- Leave these modules in Main's runtime graph until later behavioral migrations rewrite every consumer. Rejected because these files are already worker-only at runtime and keeping their codecs/re-exports attached inflates the Main sync allowlist and pulls Vault codecs into the C2A read worker.
- Extract pure schemas/errors into codec modules on existing owners, remove unused Main re-exports of worker-only readers/writers, and move `VaultEpochPlacementSchema` and `NanoHostEpochInvalidationSchema` to Database P74 (`storage/command-request-codecs.ts`). Chosen.

## Criteria

Engineering doctrine D-P5, D-P6, D-P8, and D-P11 and AGENTS.md Q-2/Q-3 require behavior-preserving import detachment with shrink-only ratchets and zero new compatibility shims or direction violations.

## Choice

Add Channels `storage/communication-writer-codecs.ts` (P173) for the pure communication writer/retention/inbound/pairing/disclosure/attention schemas and retarget `app.ts` and `communication-discord.ts` to it; move `WorkerImageSettlement{IdentitySchema,Schema,Conflict,Deferred}` to runtime-neutral Contracts `runtime/worker-image-settlements-codecs.ts` (P174); remove unused Main value re-exports in `storage/thread-read-receipts.ts` and `runtime/workspace-sync-records.ts`; and move `VaultEpochPlacementSchema`, `VaultEpochPlacement`, and `NanoHostEpochInvalidationSchema` into Database `storage/command-request-codecs.ts` (P74) so `storage/command-request-records.ts` no longer imports `storage/vault-native-codecs.ts`.

## Premises

None of the detached SQLite functions are called on Main during serving, and `VaultEpochPlacementSchema` / `NanoHostEpochInvalidationSchema` carry no Vault implementation dependency.

## Effects

- `docs/core/module-map.json` and `docs/core/module-map.md`: register `apps/nanocore/src/storage/communication-writer-codecs.ts` under Channels with P173; register `apps/nanocore/src/runtime/worker-image-settlements-codecs.ts` under Contracts with P174; extend Database P74 (`apps/nanocore/src/storage/command-request-codecs.ts`) with `VaultEpochPlacementSchema`, `VaultEpochPlacement`, and `NanoHostEpochInvalidationSchema`.
- `scripts/main-sync-api-allowlist.json` and `scripts/module-boundary-baseline.json`: shrink removed Main sync sites, `privateImports`, and `wrongDirection` allowances.
- Zero runtime behavior, persisted format, or wire contract change.

## Reasoning

Separating pure schemas and errors from worker-only SQLite modules removes 60 synchronous allowlist sites across 8 worker-only files from Main and removes the `command-request-records.ts -> vault-native-codecs.ts` edge from the C2A read worker before behavioral migrations begin.
