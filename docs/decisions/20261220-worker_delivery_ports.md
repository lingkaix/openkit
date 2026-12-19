---
status: Accepted
id: worker_delivery_ports
date: "2026-12-20"
level: L1
decider: SUPERVISOR
ruling: SUP-MODULE-MAP-WRITER-1220 under SUP-WORKER-RECEIVER-1220
discussion: WORKER-DELIVERY-FIX-1220
supersedes: none
---

# Worker outcome delivery across Execution and History

## Question

How can History settle the exact frozen Worker batch after a crash without taking authority over the execution proof?

## Options

- Reading the execution journal directly from History introduces a reverse dependency and duplicates the interpretation of the original grant.
- Publishing a result from the native start acknowledgement loses the outcome if the Worker stops before processing.
- Execution reads the committed finding and History compares its input reference with the ordered Workspace rows. Entry supplies the same reader at boot and during active delivery.

## Criteria

[Engineering Doctrine](../engineering-doctrine.md) D-P6, D-P8, D-P11 and D-P15, [Protocol](../core/protocol.md#pending-request-semantics) and [Fault Tolerance](../core/fault-tolerance.md#input-read-back-and-scoped-release) govern the decision.

## Choice

The third option preserves the current dependency directions. The existing Worker control record handler verifies the Native receipt privately. The execution journal commits the proof. This keeps the Native writer dependencies off the Main import path. As with the accepted NanoHost final receipt, the Core writer verifies the original Native publication before recording its decision.

## Premises

- P1. The original execution grant identifies the attempt and generation.
- P2. The frozen manifest identifies the ordered inputs and their digests.
- P3. A crash can separate the Core decision from the Workspace projection.

## Effects

- In `docs/core/module-map.json`, Execution owns `apps/nanocore/src/runtime/worker-outcome-delivery.ts` and `apps/nanocore/src/runtime/worker-outcome-input.ts`.
- History P06 adds `projectWorkerInputFinding` and `WorkerOutcomeStore`. History P131 adds `readFrozenWorkerManifest`. Execution P181 exposes only `readWorkerInputFinding` in `runtime/worker-outcome-delivery.ts`.
- In `scripts/storage-access-baseline.json`, the fingerprint for the existing `admitNanoHostFirstSubmissionInDb` transaction in `storage/core-journal-native.ts` changes from `3580e20b` to `8fa0fcda`. Admission now binds the ordered input obligation inside the same transaction before contact. The file retains 73 sites.
- `apps/nanocore/src/runtime/worker-outcome-delivery-proof.test.ts` checks original admission, authenticated consumption, refusal and recovery.

## Reasoning

The same committed decision supports an exact retry and a restart. A missing proof leaves the original input inspectable. A stale proof cannot authorize clearing another batch.
