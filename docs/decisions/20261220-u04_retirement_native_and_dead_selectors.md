---
status: Accepted
id: u04_retirement_native_and_dead_selectors
date: "2026-12-20"
level: L1
decider: SUPERVISOR
ruling: SUP-MTMOD-RULING-1220
discussion: "MODULE-1220 U04 retirement membership, inspection, and coverage extraction into nanohost-retirement-native plus SUP-MAP-HANDOFF-H32-1220 dead pathGlobs selector cleanup and validator ratchet"
supersedes: none
---
# Isolate NanoHost retirement membership, inspection, and coverage in nanohost-retirement-native and reject dead pathGlobs selectors

## Question

How should NanoHost retirement membership, inspection, and coverage reads and writers be separated from `storage/core-journal-native.ts` without introducing a return edge or weakening protected Core journal writer checks, and how should `docs/core/module-map.json` prevent deleted files from remaining in `pathGlobs`?

## Options

- Move only retirement inspection SQL out of `storage/core-journal-native.ts`. Rejected because it separates the guarded proof from disposal.
- Move original Stop pin selection (`core-journal-native.ts:6065-6493`) together with retirement coverage. Rejected because Stop selectors require final and placement authority in `core-journal-native.ts`, creating a return edge.
- Move retirement membership, inspection, and coverage into the existing Execution owner `storage/nanohost-retirement-native.ts` (P180), move `requireNanoHostJournalResultReplay` to Execution `storage/core-journal-codecs.ts`, map `openAdmittedWorkspaceReadDb` on Database P65, retarget `scripts/check-workspace-lifecycle-writers.mjs`, delete the five dead exact `pathGlobs` selectors, and tighten `scripts/check-module-deps.mjs` to reject nonexistent exact paths and zero-match globs. Chosen.

## Criteria

Engineering doctrine D-P5, D-P6, D-P8, and D-P11 and AGENTS.md Q-2/Q-3/Q-5 require cohesive single-owner modules, exact one-way dependencies, preserved refusal and SQLite ratchets, and machine-enforced alignment between `docs/core/module-map.json` and the files on disk.

## Choice

1. **Execution (`storage/nanohost-retirement-native.ts`)**: Move `NativeDb`, `WorkerRetirementCoverRequest`, `readRetirementMembers`, `readOriginalWorkerRetirementMemberClaim`, `readOriginalWorkerRetirementPin`, `readWorkerRetirementCoverRequest`, `readRetirementInspectionScope`, `admitRetirementInspectionInDb`, `receiveRetirementInspectionInDb`, `readOriginalWorkerRetirementCover`, `readOriginalWorkerRetirementCoverOnRoot`, `applyOriginalNanoHostRetirement`, and their private helpers from `storage/core-journal-native.ts` into `storage/nanohost-retirement-native.ts`. Keep non-consumed helpers private, use `deriveNanoHostSandboxDeleteRequestId` from `runtime/nanohost-effect-identity.ts`, export port `P180` for the five cross-owner functions imported by `storage/control-store-worker.ts`, and add a narrowed `Database -> Execution` edge permitting only `storage/control-store-worker.ts` to import `storage/nanohost-retirement-native.ts`.
2. **Execution (`storage/core-journal-codecs.ts`)**: Move `requireNanoHostJournalResultReplay` from `storage/core-journal-native.ts` beside `CoreJournalRefusal` so both `core-journal-native.ts` and `nanohost-retirement-native.ts` call it without importing each other back.
3. **Database (`P65`)**: Add `openAdmittedWorkspaceReadDb` to Database port `P65` (`apps/nanocore/src/storage/db.ts`) rather than substituting `borrowAdmittedWorkspaceReadDb`.
4. **Protected writer checker (`scripts/check-workspace-lifecycle-writers.mjs`)**: Retarget `admitRetirementInspectionInDb`, `receiveRetirementInspectionInDb`, and `applyWorkerRetirementCoverage` to `storage/nanohost-retirement-native.ts` and allow both `core-journal-native.ts` and `nanohost-retirement-native.ts` alongside `execution-journal.ts`/`core-journal-records.ts` for `writeRetirementInspectionStep`, `settleRetirementInspectionResult`, and `settleCoreIdleDeleteReceipt`, while keeping original Stop and protected frame restrictions unchanged.
5. **Module-map dead-selector cleanup and ratchet (`SUP-MAP-HANDOFF-H32-1220`)**: Remove five nonexistent exact `pathGlobs` selectors from `docs/core/module-map.json` (`storage/attention-attempt-claim-codecs.ts`, `storage/attention-attempt-claim-native.ts`, `storage/attention-attempt-completion-native.ts` in Channels while keeping live `storage/attention-attempt-completion-codecs.ts`; `storage/nanohost-core-reads-factory.ts` in Execution; `runtime/worker-mcp-capture.ts` in Gateway) and reject nonexistent exact paths and zero-match globs in `scripts/check-module-deps.mjs` (`assignOwners`), covered by `tests/check-module-deps.test.mjs`. Note for the Channels owner: `apps/nanocore/src/channels/discord-codecs.ts` has zero importers and is intentionally left untouched in this sprint.

## Premises

All moved functions preserve identical observer, generation, failure-replay, target, cover, member-identity, proof-before-release, transaction-nesting, and Workspace consumption behavior. No persisted format or public API changes.

## Effects

- `docs/core/module-map.json` and `docs/core/module-map.md`: add Execution port `P180` on `storage/nanohost-retirement-native.ts`, add narrowed `Database -> Execution` rule for `storage/control-store-worker.ts`, add `openAdmittedWorkspaceReadDb` to Database `P65`, remove the five dead exact `pathGlobs` selectors, and document the dead-selector rule.
- `scripts/check-module-deps.mjs` and `tests/check-module-deps.test.mjs`: fail `assignOwners` when an exact selector does not exist on disk or a glob matches no perimeter file.
- `scripts/check-workspace-lifecycle-writers.mjs`: retarget named retirement inspection and coverage writers to `storage/nanohost-retirement-native.ts`.
- `scripts/module-boundary-baseline.json` and `scripts/structure-baseline.json`: shrink removed `privateImports` (5006 -> 4977) and removed `multi-module-unit`/`sandbox-delete-effect` allowances (-71 entries).
- `scripts/storage-access-baseline.json` and `scripts/object-model-baseline.json`: one-to-one path rekey of 16 unchanged SQLite sites to `storage/nanohost-retirement-native.ts` and 8 unchanged `CoreJournalRefusal` sites (1 to `storage/core-journal-codecs.ts`, 7 to `storage/nanohost-retirement-native.ts`), with unchanged passing witnesses (`runtime/execution-step-journal`, `runtime/custody-warm-switch-witnesses`, `storage/nanohost-recovery-native`, `storage/core-journal-obligations`).

## Reasoning

Extracting the retirement membership, inspection, and coverage subsystem removes ~1,580 lines and 71 structure-baseline entries from `core-journal-native.ts` while preserving one-way calls from original Stop code into membership and keeping `P146` untouched. Tightening `assignOwners` against dead `pathGlobs` selectors ensures future file deletions update `docs/core/module-map.json` in the same change.
