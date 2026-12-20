---
status: Accepted
id: u05_create_evidence_reader_detachment
date: "2026-12-20"
level: L1
decider: SUPERVISOR
ruling: SUP-MTMOD-RULING-1220
discussion: "MODULE-1220 U05 extracting read-only NanoHost Create evidence predicates out of nanohost-create-settlement.ts"
supersedes: none
---
# Separate read-only NanoHost Create evidence from journal settlement

## Question

How should the C2A read worker evaluate Create receipt subjects, live Create application, and Create retirement eligibility without bundling `runtime/nanohost-create-settlement.ts` and its `new FsStore` constructors?

## Options

- Substitute a read-only fake for `FsStore` inside `nanohost-create-settlement.ts`. Rejected because it violates the single-owner read boundary and still drags settlement and mutation wiring into the read worker.
- Extract the read-only Create evidence predicates (`readJournalCreateSubject`, `CreateReceiptSubject`, `hasAppliedLiveCreate`, `mayRetireCreateReceipt`, `hasRetainedCreateDisposition`) into Execution `runtime/nanohost-create-evidence.ts` and retarget `storage/core-write-reads.ts`, `runtime/nanohost-prior-epoch.ts`, `bootstrap/nanohost-recovery.ts`, and `runtime/nanohost-create-settlement.ts` to it. Chosen.

## Criteria

Engineering doctrine D-P6, D-P8, and D-P11 and AGENTS.md Q-2/Q-3 require the C2A read worker to execute bounded reads without loading `lib/store.ts` or settlement writers, while preserving the exact SQL cut, fences, and one-to-one site accounting.

## Choice

Add Execution `apps/nanocore/src/runtime/nanohost-create-evidence.ts` with the read-only Create evidence predicates using existing History P31, Database P65, and Supply P60 (`aep-snapshot-ledger.ts`, narrowed to `runtime/nanohost-create-evidence.ts`). Re-key the single moved `query:prepare` site (`2a8f9bfe9a0acddf335373149c6f373a1dde4fce8c3e3dcbd7ad81bff48ca518` in `readJournalCreateSubject`, identical SQL and owner) one-to-one from `nanohost-create-settlement.ts` to `nanohost-create-evidence.ts`.

## Premises

`storage/core-write-reads.ts` only invokes the read-only Create evidence predicates and never invokes mutating Create settlement or `FsStore`.

## Effects

- `docs/core/module-map.json`: register `apps/nanocore/src/runtime/nanohost-create-evidence.ts` under Execution and add a narrowed Execution -> Supply `allowedDependencies` edge from `apps/nanocore/src/runtime/nanohost-create-evidence.ts` to `apps/nanocore/src/runtime/aep-snapshot-ledger.ts` (P60).
- `scripts/main-sync-api-allowlist.json` and `scripts/storage-access-baseline.json`: one-to-one path rekey of unchanged `query:prepare` key `2a8f9bfe9a0acddf335373149c6f373a1dde4fce8c3e3dcbd7ad81bff48ca518` from `apps/nanocore/src/runtime/nanohost-create-settlement.ts` to `apps/nanocore/src/runtime/nanohost-create-evidence.ts` (net count delta 0).
- `scripts/module-boundary-baseline.json`: shrink removed `privateImports` and `wrongDirection` allowances on `nanohost-create-settlement.ts`.
- Zero runtime behavior, SQL, or persisted format change.

## Reasoning

Moving the four read-only evidence functions into `runtime/nanohost-create-evidence.ts` eliminates the last `lib/store.ts` value edge from the C2A read worker bundle (`reader storeInputs: 1 -> 0`) while leaving mutating recovery and settlement untouched in `nanohost-create-settlement.ts`.
