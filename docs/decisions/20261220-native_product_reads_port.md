---
status: Accepted
id: native_product_reads_port
date: "2026-12-20"
level: L1
decider: MODULE-1220 implementation under SUP-MTMOD-RULING-1220
ruling: SUP-MTMOD-RULING-1220
discussion: "MOD-U12 borrowed native product read capability and Storage Worker bundle isolation"
supersedes: none
---
# Extract Borrowed Native Product Read Capability P183

## Question

How should native Knowledge schema application inside the Storage Write Worker read Workspace metadata, Threads, Turns, Knowledge Sources, and Workspace resource policy without constructing `FsStore` or bundling `lib/store.ts` and `@openkit/app-api-schemas` into the Storage Worker?

## Options

- Keep `new FsStore` in `apps/nanocore/src/knowledge/schema-application.ts` behind a narrow `Pick<FsStore, ...>` type alias. Rejected because the runtime constructor still bundles `lib/store.ts` and `@openkit/app-api-schemas` into the Storage Write Worker.
- Let `apps/nanocore/src/lib/native-product-reads.ts` import Knowledge modules directly for Knowledge Source pointer decoding. Rejected because that creates a runtime Workspace <-> Knowledge cycle.
- Extract Workspace port `P183` (`apps/nanocore/src/lib/native-product-reads.ts`) exporting `NativeProductReads`, `NativeWorkspaceMetadata`, and `createNativeProductReads`, share its durable read helpers with `apps/nanocore/src/lib/store.ts`, pass caller-bound Knowledge Source and policy callbacks from `knowledge/schema-application.ts`, and mechanically guard both Storage Worker bundles against `lib/store.ts` and `@openkit/app-api-schemas`. Chosen.

## Criteria

Engineering Doctrine D-P5, D-P8, and D-P11 require a minimal, mechanically enforced Storage Worker bundle boundary with one owner per durable read branch, no Workspace <-> Knowledge runtime cycle, and unchanged transaction visibility, refusal precedence, and cross-Workspace handoff discovery.

## Choice

Add Workspace port `P183` (`apps/nanocore/src/lib/native-product-reads.ts`) exporting `NativeProductReads`, `NativeWorkspaceMetadata`, and `createNativeProductReads`, extend Entry port `P98` (`apps/nanocore/src/bootstrap/readiness.ts`) with `isScopeAdmitted`, `refuseScope`, `scopeAdmissionFailures`, and `ScopeAdmissionFailure`, add narrow `allowedDependencies` rules for the Knowledge, Supply, and History consumers of `P183` and for `lib/native-product-reads.ts` to read `P31` and `P98`, and reject any `lib/store.ts` or `@openkit/app-api-schemas` input in `apps/nanocore/scripts/build-control-store-worker.mjs`.

## Premises

`knowledge/schema-application.ts` is the sole remaining runtime path pulling `lib/store.ts` (and through it `@openkit/app-api-schemas`) into `control-store-worker.bundle.mjs`. `FsStore` already satisfies `NativeProductReads` structurally and retains host-only synchronous helpers, in-memory paths, and mutations while delegating durable read branches to the shared helpers in `lib/native-product-reads.ts`.

## Effects

- `docs/core/module-map.json` and `docs/core/module-map.md` register `apps/nanocore/src/lib/native-product-reads.ts` under Workspace as port `P183`, extend Entry port `P98`, and add narrowed dependency allowances for the exact consumers and ports.
- `scripts/module-boundary-baseline.json` shrinks `privateImports` (`4977 -> 4940`) and `wrongDirection` (`2134 -> 2132`); `scripts/structure-baseline.json` shrinks to `0 shrinkable`; `scripts/main-sync-api-allowlist.json` relocates three existing entries (`fs:lstatSync` x2, `handle:openCoreReadDb` x1) and `scripts/storage-access-baseline.json` relocates one existing entry (`handle:openCoreReadDb`) 1-to-1 from `lib/store.ts` to `lib/native-product-reads.ts` with zero net growth.
- `apps/nanocore/scripts/build-control-store-worker.mjs` and `apps/nanocore/src/storage/control-store-worker-bundle.test.ts` enforce zero `lib/store.ts` and zero `@openkit/app-api-schemas` inputs on both `control-store-worker.bundle.mjs` and `core-write-c2a-read-worker.bundle.mjs`.

## Reasoning

Sharing the durable read helpers between `lib/native-product-reads.ts` and `lib/store.ts` avoids a parallel SQL reader while allowing `knowledge/schema-application.ts` to drop `new FsStore` completely. Passing the Knowledge Source and policy callbacks from `knowledge/schema-application.ts` preserves exact current policy, pointer decoding, and refusal behavior without introducing a Workspace <-> Knowledge cycle, and unblocks off-loop host read migration in `MAINTHREAD-1220` Unit 05.
