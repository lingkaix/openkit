---
status: Accepted
id: worker_turn_journal_owner
date: "2026-12-20"
level: L1
decider: MODULE-1220 implementation under SUP-MTMOD-RULING-1220
ruling: SUP-MTMOD-RULING-1220
discussion: "MOD-U15 extract Worker Turn journal operations from worker-governance-turn-executor.ts"
supersedes: none
---
# Extract Worker Turn Journal Operations into `worker-turn-journal.ts`

## Question

How should Worker Turn execution-journal operations (`prepareWorkerTurnJournalIntents`, `hasCompletedWorkerTurnCollection`, `beginWorkerTurnJournalStep`, `endWorkerTurnMaterialization`, `endWorkerTurnJournalRelease`, and private `readWorkerTurnJournalObligation`) be separated from `apps/nanocore/src/runtime/worker-governance-turn-executor.ts` without breaking S1 or `lib/simulator.ts` caller imports or introducing a runtime `FsStore` dependency?

## Options

- Keep all six Turn journal helpers inline in `worker-governance-turn-executor.ts`. Rejected because the executor carries both live turn orchestration and the standalone Turn journal contract, coupling journal callers to the full executor file and its `FsStore` dependency.
- Extract individual write calls or absorb context prepare/accept into the same module. Rejected because exposing partial steps weakens obligation ordering and absorbing context preparation couples the simulator and real executor for different reasons.
- Move the Turn journal operations into `apps/nanocore/src/runtime/worker-turn-journal.ts` (owned by `Execution`) behind a structural `WorkerTurnJournalWriter` interface, narrow `endWorkerTurnJournalStep` in `nanohost-create-settlement.ts` to match without importing `FsStore` into the journal module, and re-export the five journal functions directly from `worker-governance-turn-executor.ts`. Chosen.

## Criteria

Engineering Doctrine D-P5, D-P8, and D-P11 provide the criteria for minimal, boundary-clear, check-enforced structural separation. Sprint ruling SUP-MTMOD-RULING-1220 sets the local constraints for this unit: behavior-free extraction with zero new module-map ports, zero new boundary violations, zero runtime `FsStore` dependency in `worker-turn-journal.ts`, and unchanged public caller imports for S1 and `lib/simulator.ts`.

## Choice

Extract the Worker Turn journal operations into `apps/nanocore/src/runtime/worker-turn-journal.ts` under the `Execution` owner in `docs/core/module-map.json` behind the structural `WorkerTurnJournalWriter` interface, narrow `endWorkerTurnJournalStep` to that settlement contract, and preserve direct named function re-exports on `worker-governance-turn-executor.ts`.

## Premises

`apps/nanocore/src/runtime/nanohost-create-settlement.ts` already defines `readWorkerTurnJournal` and `endWorkerTurnJournalStep` inside `Execution` using existing ports `P03`, `P65`, and `P101`. Separating the five Turn journal operations into `worker-turn-journal.ts` removes 526 lines and seven journal-only imports from `worker-governance-turn-executor.ts` while preserving identical runtime semantics and caller entry points.

## Effects

- `docs/core/module-map.json` registers `apps/nanocore/src/runtime/worker-turn-journal.ts` in the `Execution` module `pathGlobs` with zero new ports and zero baseline growth.
- `apps/nanocore/src/runtime/worker-turn-journal.ts` owns `WorkerTurnJournalWriter`, `prepareWorkerTurnJournalIntents`, `hasCompletedWorkerTurnCollection`, `beginWorkerTurnJournalStep`, `endWorkerTurnMaterialization`, `endWorkerTurnJournalRelease`, and private `readWorkerTurnJournalObligation`.
- `apps/nanocore/src/runtime/nanohost-create-settlement.ts` narrows `endWorkerTurnJournalStep` to the structural `settleWorkspaceExecutionJournalStep` writer, and `apps/nanocore/src/runtime/worker-governance-turn-executor.ts` re-exports the five journal functions directly from `./worker-turn-journal.js`.

## Reasoning

Keeping the five Worker Turn journal operations in one dedicated `Execution` module behind the structural `WorkerTurnJournalWriter` interface decouples Turn journal orchestration from `FsStore` and the rest of `worker-governance-turn-executor.ts` without introducing new ports, behavior changes, or caller breakage.
