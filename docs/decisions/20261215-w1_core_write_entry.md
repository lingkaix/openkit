---
status: Accepted
id: w1_core_write_entry
date: "2026-12-15"
level: L1
decider: primary (SUPERVISOR) under ENG-REFRAME-AS-RECOMMENDED-1213 and ENG-RC-DATA-1213
ruling: W1 clean rooms A + B 2026-12-15 (A-1 through A-7 and B-1 through B-5), SUP-W1-A-MODULE-MAP-1215, SUP-W1-A-RATCHET-DISPOSITION-1215, SUP-W1-A-D2-MOVES-1215, SUP-W1-A-RATCHET-B-1215, SUP-W1-A-AUDIENCE-COMMIT-1215, SUP-W1-A-R1-APPROVE-1215, SUP-W1-A-R1-C127-1215, SUP-W1-A-R2-PORTS-1215, SUP-W1-A-R2-DISPUTES-1215, SUP-W1-A-R2-WRONGDIR-1215, SUP-W1-A-R2-SCHEMA-PORT-1215, SUP-W1-A-R2-D1-TOKEN-1215, SUP-W1-A-CHECKPOINT-REREAD-1215, SUP-W1-A-R3-1215, SUP-W1-A-BOOT-SERVING-1216, SUP-W1-A-LAND-PLAN-1216, SUP-W1-A-GOV-PORTS-1216, SUP-W1-A-REFUSAL-FLOOR-R7-1216, W1-A-REFUSAL-FLOOR-R8 (2026-12-16 02:31Z approval of all 18 keys)
discussion: "W1 entry compare 2026-12-14, W1 clean rooms A and B 2026-12-15, Core write coordination 2026-12-15 (12:19Z A-F2 and 22:19Z B-2 and B-5)"
supersedes: none
---
# Seal the Core write entry and verify Host settlement against retained evidence

## Question

How can a caller request one Core operation, recover its result after a lost reply and observe the participating databases without acquiring the writer's authority?

## Options

- Give Main an opening, a database callback or a complete Worker command. Rejected because each lets a caller choose a read or a decision outside the admitted operation.
- Keep a volatile Sync cursor and cache alongside the durable receipt. Rejected because reattachment can forget an accepted sequence and a stale connection can answer a retry incorrectly.
- Treat a Host result or a queued Native handoff as completion. Rejected because neither proves that the original execution reached its terminal step or that the intended effect occurred.
- Route every symbol through a common entry file. Rejected because a value import could load Worker SQL on Main or add a reverse dependency. The existing P33 and P86 ports cover command hashing, freezing and shared types. The remaining symbols use named exports at their definitions, with the existing schema entry carrying the explicit Scheduler export.
- Use one sealed entry, a registered read for each observation and independent evidence for each effect. Chosen.

## Criteria

Engineering Doctrine D-P4, D-P6, D-P8, D-P11, D-P13 and D-P15, and repository rules S-1, S-5, DA-1, Q-2, Q-3, Q-7 and V-5.

## Choice

Extend the entry's input copying, freezing and decision-cell registry. The operation table determines the receipt address. The writer checks durable history before live tenure, while a fresh decision requires the active connection. Each new Sync sequence persists its coordinate and receipt, even for an unchanged heartbeat. An exact retry returns the original reply and can drive outstanding deliveries.

The reader Worker obtains the admitted database set together. A caller timeout ends its wait while the registration survives until physical completion. The desired-object owner decides from validated rows and applies only that decision. Core and Native verify each other's committed evidence independently.

## Premises

- A-1, A-3, A-7. A lost reply can outlive both a connection and a writer generation. The durable coordinate orders requests, and the receipt identifies the exact reply.
- A-2, A-6. A callback, a mutable input or a partially acquired peer set lets a caller affect the operation after admission.
- B-2, B-5. A Host stop authorizes local release. The stop, the Native receipt and Core completion can survive different crash boundaries.

## Effects

### Entry and evidence

- In `docs/core/object-model.json`, the `contradictory-final-proof` hold cites the retained final inspection in `storage/core-journal-native.ts`. In `docs/core/convergence-inventory.json`, `worker_collection_loss` follows the `lossSchema` declaration and `worker_storage_bindings` cites the purge recovery case that keeps the Volume in Deleting. These citation updates preserve the existing decisions and checks.

- `storage/core-write-entry.ts` and `storage/control-store-worker-client.ts` narrow `runOperation` to the operation, publication and closeout. The entry owns cancellation, database admission, commit notices and reopen observations. `storage/core-write-operation-table.ts` owns the allocation and close occurrence codecs and receipt domains.
- `runtime/nanohost-object-exchange.ts` orders each Sync, delivery and renewal by both physical connection and data root with target. A replacement invalidates old decisions. `packages/protocol/src/common/sandbox-participant.ts` allows `NanoHostCleanupCarriage.admit` and `assertCurrent` to return a promise. The wire stays unchanged.
- SUP-W1-A-W7-KEY-1215 scopes the internal W7 deciding key to command, Workspace, stage and W2 revision. The public W1 receipt stays unchanged. SUP-W1-A-SCHEMA-OCC-1215 keeps the admission ticket while preparing a read set, then takes the forecast exclusions and rechecks versions, identities and receipt before writing history.
- SUP-W1-A-CAPTURE-READ-1215 and SUP-W1-A-RETIRING-PEER-1215 separate anchor discovery from verification with the exact Workspace peers, including a read-only retiring peer. The D4 terminal ruling shares `runtime/runtime-evidence.ts` between recovery and `workspace.terminal-publication`.
- SUP-W1-A-TURN-ROOT-ASYNC-1215 and SUP-W1-A-SETTLE-ASYNC-1215 move Turn root selection and submission settlement to awaited reads. SUP-W1-A-STORAGE-AUDIENCE-1215 selects the authorized contributor prefix from the admitted Workspace and Core snapshot and checks the expected contributors when reserving storage. SUP-W1-A-AUDIENCE-COMMIT-1215 is a code fix (b) in `worker-storage-binding`. The writer binds the attempt and launch to the original lineage, checks the installed Workspace policy revision and reuses `readWorkerStorageAudience` to compare the contributor order and digest of consulted Thread and policy facts.
- SUP-W1-A-IDLE-RELEASE-AUTH-1215 uses the exact stop and pending sandbox-runtime projection for the open Delete to authorize Native release. Core completes the original Delete after verifying the Native receipt. SUP-W1-B-DELIVERY-ISOLATE-1215 lets each outstanding row proceed independently on Sync or replay.
- SUP-W1-B-BAD-RESULT-ISOLATE-1215 and SUP-W1-B-SANDBOX-CONTRADICTORY-1215 isolate a contradictory final to its object and withdraw Run for every kind. A pinned withdrawal checks the current Ready identity. Both withdrawal entries refuse after Forget.
- Under the existing fresh-install exception ENG-RC-DATA-1213, `apps/nanocore/drizzle/core/0000_baseline.sql` adds `host_desired_revisions.last_sent_revision` to the Sync coordinate. The Host desired objects (FORMAT-02) entry in `docs/core/retained-format-register.json` changes `predecessorLocation`, `predecessorOwner`, `versionMarkerOrIdentity` and `readerBoundary` for the all-or-none FORMAT-01 coordinate, per-kind sent revisions and verified FORMAT-03 blobs.

- The R2 code fixes (b) keep binding projection in the Worker control gateway, reuse the existing Workspace registry status read, place the two Server ledger reads in Gateway, share the ordered Execution journal scan, and keep the issuance count in the Native Hosts owner. The Native reader uses the same token lookup and retained decoder as the other Hosts readers. The late idle release path verifies the original journal occurrence once. Memory uses asynchronous file probes before first use and for replay. The synchronous decision check stays adjacent to the atomic review replacement.

- SUP-W1-A-CHECKPOINT-REREAD-1215 restores the replay checkpoint check after the asynchronous Native proof in `mode-entry-routes.ts`. A collected checkpoint leaves verification to the receipt and terminal Turn. A changed checkpoint refuses repair.
- SUP-W1-A-R3-1215 restores the original short circuit in `knowledge/source-publication.ts`. Only a missing Notebook without a root or captures can require the initialization query on Main. The User reader materializes both fields while holding the verified database.
- SUP-W1-A-BOOT-SERVING-1216 keeps the Core object captured during boot. Copying the reader fields alone left the object bound to the closed migration connection. Weakening the identity check would accept a substituted connection. The Database owner instead checks both issued lifetimes, closes the idle writer and transfers the same-file reader registration before policy publication. The temporary reader object loses its registration.

### Module owners and ports

The following entries change in `docs/core/module-map.json`. The Hosts and Database rows of `docs/core/module-map.md` follow P07 and P65. The operation registry drops `nanohost-owner/capture-gate` and adds `user-notebook-stage` under Knowledge for the User file. Allowed directions stay unchanged. Short paths start at `apps/nanocore/src/`.

- P137 `runtime/workspace-reconciliation-records.ts`. Add `readAbandonedWorkspaceCapture`.
- P138 `runtime/workspace-snapshot-chain.ts`. Add `WorkspaceCollectionIdentity`, `WorkspaceCollectionIdentitySchema`, `WorkspaceSnapshotCursor`, `readWorkspaceBaselineIdentity`, `readWorkspaceCollection`, `readWorkspaceSnapshotCursor`, `requireWorkspaceBaselineInitialization`.
- P84 `runtime/workspace-reconciliation-read.ts`. Add `listWorkspaceReconciliationRecords`.
- Database selectors. Add `apps/nanocore/src/storage/exact-changes.ts`, `apps/nanocore/src/storage/user-memory-records.ts`, `apps/nanocore/src/storage/user-notebook-stage.ts`.
- P101 `storage/main-read-handles.ts`. Add `currentScopeLifetime`.
- P105 `storage/nanohost-desired-objects-codecs.ts`. Add `CallerSettlementMeta`, `ParsedOutboxImagePreparedProjection`, `StoredSettlementMeta`.
- P106 `storage/server-owner-bindings.ts`. Add `initializeUserStorage`. Remove `openInitializedUserReadDb`, `openServerOwnerReadDb`.
- P108 `storage/exact-changes.ts`. Add `ExactRowCountError`, `runExactChanges`.
- P112 `bootstrap/lock.ts`. Add `DataRootLock`.
- P145 `storage/control-store-read-metadata.ts`. Add `listWorkspaceExecutionIdsByWorkId`, `readSandboxResidentByBindingRefs`.
- P147 `storage/core-write-c2a-read-worker.ts`. Add `OwnerReadQueries`.
- P148 `storage/desired-object-decide.ts`. Add `DesiredAuthoritativeReadyContext`, `DesiredBoundObligation`.
- P153 `storage/schema/index.ts`. Add `schedulerExecutionAttempts`.
- P162 `storage/user-memory-records.ts`. Add `MemoryUser`, `UserScope`, `readNotebookAdmissionRows`, `readPriorSourceAdmission`, `readProposalDecisionRows`, `readSourceEvidence`, `userProductQueries`.
- P40 `storage/fs-layout.ts`. Add `coreDbPath`, `ensureUserLayout`, `userDbPath`.
- P65 `storage/db.ts`. Add `WorkspaceDb`, `openCoreReadDb`, `readWorkspaceRegistryStatus` and `finishCoreBoot`. Only `index.ts` calls `finishCoreBoot`.
- P70 `storage/command-request-records.ts`. Add `readAppliedNanoHostPhysicalEpochFence`.
- P71 `storage/nanohost-desired-objects-native.ts`. Add `readNanoHostLastSync`.
- P74 `storage/command-request-codecs.ts`. Add `commandRequestOwner`.
- P86 `storage/core-write-ports.ts`. Add `formatAllocationOccurrenceKey`, `formatCloseOccurrenceKey`, `freezeTransportAdmission`.
- P111 `auth/workspace-membership-context.ts`. Add `registerWorkspaceMembershipReader`, `workspaceMemberReadColumns`.
- P154 `storage/schema/workspace-membership.ts`. Add `workspaceMembers`.
- P161 `storage/thread-read-membership-native.ts`. Add `readThreadReadReceipt`, `readThreadReadReceiptByteSize`.
- P110 `auth/thread-visibility.ts`. Add `canDiscloseThreadToAudience`, `isThreadVisible`.
- P119 `policy/permission-decisions.ts`. Add `readPolicyStatementUseCount`.
- P57 `auth/operation-authorizer.ts`. Add `DeploymentAdminRequiredError`, `currentScheduledTurnWorkspaceAuthority`, `currentWorkerLineageWorkspaceAuthority`, `readCurrentWorkspacePolicy`.
- P116 `evidence-bundles.ts`. Add `listStoredWorkspaceEvidenceBundles`.
- P130 `runtime/pending-request-disclosure.ts`. Add `needsApprovalEvidence`, `prepareApprovalEvidence`.
- P131 `runtime/pending-requests.ts`. Add `PendingRequestRecord`.
- P133 `runtime/runtime-evidence.ts`. Add `readWorkerTerminalFacts`, `readWorkerTerminalFence`.
- P144 `storage/control-store-products.ts`. Add `nativeUserDb`.
- P156 `storage/server-thread-records.ts`. Add `serverWorkProductQueries`.
- P158 `storage/server-work-evidence.ts`. Add `inspectServerWorkContainmentEvidence`.
- P160 `storage/server-work-product-reads.ts`. Add `ServerWorkProducts`, `readServerWorkProducts`.
- P164 `storage/work-observations.ts`. Add `readAdmittedObservationCutoff`, `readControlWorkObservationTurnBinding`, `readControlWorkObservations`.
- P31 `storage/control-store-product-records.ts`. Add `readProduct`, `readProductSelector`, `readThreadItemPosition`, `readWorkspaceKind`.
- P41 `storage/workspace-task-native.ts`. Add `readAdmittedTaskForTurn`.
- P52 `runtime/goal-native.ts`. Add `advanceGoalRevision`.
- P07 `storage/nanohost-transport-owner.ts`. Replace `apps/nanocore/src/runtime/nanohost-runtime-target.ts`. Add `transitionAdmittedNanoHostRuntimeTarget`. Remove `HostsPort`.
- P109 `auth/nanohost-transport-native.ts`. Add `readNanoHostIssuanceGeneration`.
- P150 `storage/nanohost-observation.ts`. Add `requireNanoHostSnapshot`.
- P78 `auth/nanohost-transport-token-store.ts`. Add `isNanoHostTransportIdentityActive`.
- P81 `runtime/nanohost-runtime-target-records.ts`. Add `requireNanoHostPhysicalEpoch`.
- P89 `storage/nanohost-epoch-invalidation-native.ts`. Add `readClosedNanoHostEpochCoverage`.
- P90 `storage/nanohost-epoch-invalidation.ts`. Add `readNanoHostPhysicalEpochHistory`.
- P121 `runtime/administrator-cleanup-view.ts`. Add `CleanupProjectionInput`.
- P122 `runtime/execution-attempt-records.ts`. Add `requireSchedulerExecutionAttempt`.
- P123 `runtime/execution-journal.ts`. Add `WORKSPACE_WORKER_TURN_EXECUTION_DEFINITION`, `decodeExecutionJournalSpan`, `readExecutionJournalEndedSteps`, `readExecutionJournalInvocation`, `readExecutionJournalLinkedInspections`, `readExecutionJournalRoot`.
- P124 `runtime/execution-step-journal.ts`. Add `ExecutionStepKind`.
- P127 `runtime/idempotent-command.ts`. Add `IdempotentCommandReceipt`.
- P128 `runtime/nanohost-attempt-recovery.ts`. Add `hasNanoHostAttemptPreEffectProof`.
- P129 `runtime/nanohost-effect-identity.ts`. Add `deriveNanoHostSandboxDeleteRequestId`, `nanoHostExactDeleteDigest`.
- P134 `runtime/types.ts`. Add `TaskSteerAvailability`.
- P142 `storage/control-store-admission.ts`. Add `applyControlAdmission`.
- P146 `storage/core-journal-native.ts`. Add `captureSecurityCanaryAuditObservation`, `hasCoreWorkerFinalIntake`, `nanoHostTerminalReleaseWorkspaceStep`, `readCoreWorkerFailureClose`.
- P149 `storage/host-desired-obligations.ts`. Add `DesiredFactQuery`, `DesiredJournalWrite`, `DesiredObjectFacts`, `DesiredReportJournal`.
- P151 `storage/nanohost-submitted-lease.ts`. Add `readRetainedNanoHostSubmission`.
- P159 `storage/server-work-intents.ts`. Add `isServerWorkPublished`, `readServerTurnAdmission`, `readServerWorkIntent`, `readServerWorkLocalReceipt`, `readStagedServerWork`.
- P38 `storage/control-store-admission-codecs.ts`. Add `CommandReceiptSchema`.
- P59 `runtime/nanohost-attempt-records.ts`. Add `hasNoWorkerPlacement`, `readResidentWorker`. Remove `observeResidentWorker`.
- P83 `runtime/worker-image-settlements-records.ts`. Add `WorkerImageSettlementDeferred`.
- P85 `storage/core-journal-codecs.ts`. Add `ControlNanoHostFirstSubmissionInputSchema`.
- P87 `storage/core-write-reads.ts`. Add `CommunicationSnapshotRead`, `NanoHostSnapshotQuery`, `NanoHostSnapshotRead`, `RetainedReadCut`, `membershipQueries`, `nanoHostQueries`, `pairedQueries`, `projectRuntimeCleanupView`, `readWorkerTerminalInvocation`, `retainedWorkspaceQueries`, `workerRefusalPredecessor`, `workspaceQueries`.
- P88 `storage/nanohost-core-reads.ts`. Add `readWorkerStorageAudience`, `runInVerifiedShortSnapshot`. Remove `executeCaptureGateRead`.
- P28 `lib/store.ts`. Add `TerminalTurnPublication`.
- P29 `storage/workspace-file-records.ts`. Add `AgentEnvironmentSnapshotReadError`, `WorkspaceSystemRecordSchema`, `readNativeProduct`, `readNativeThreadItem`, `readNativeThreadTurnPages`, `readNativeTurnWriteHead`.
- P51 `storage/workspace-owner-records.ts`. Add `quickChatWorkspaceIdForUser`.
- P125 `runtime/harness-login-authority.ts`. Add `readHarnessLoginBinding`.
- P126 `runtime/harness-login-selection.ts`. Add `assertCurrentSchedulerRetirementSelection`, `readHarnessLoginThread`.
- P132 `runtime/provider-credential-binding.ts`. Add `WorkerProviderAccessShapeReader`, `WorkerProviderCredentialBinding`.
- P136 `runtime/worker-credential-authority.ts`. Add `assertCurrentWorkerCredentialAuthority`.
- P152 `storage/native-thread-login.ts`. Add `NATIVE_THREAD_LOGIN_FEATURE`, `NativeThreadLoginSchema`.
- P163 `storage/vault-native-codecs.ts`. Add `getVaultInjectionPlan`, `getVaultInjectionReceipt`, `listVaultInjectionReceipts`.
- P135 `runtime/worker-control-gateway.ts`. Add `WorkerBindingProof`, `WorkerControlLineage`, `projectWorkerBinding`.
- P143 `storage/control-store-capability.ts`. Add `applyControlUserPolicyCommand`.
- P157 `storage/server-work-call.ts`. Add `readServerCallUsageIds`, `serverWorkLedgerQueries`.
- P118 `notifications/attention.ts`. Add `getAttentionForRecipientInDb`, `pageAttentionForRecipientInDb`.
- P139 `storage/communication-disclosure-native.ts`. Add `readCommunicationDisclosure`.
- P140 `storage/communication-inbound-native.ts`. Add `readChannelInboundProof`.
- P141 `storage/communication-pairing-native.ts`. Add `readCommunicationBinding`, `readCommunicationBindingForAccount`, `readPairingChallengeUser`, `readPendingPairingAuditInDb`.
- P113 `context/worker-context-authorities.ts`. Add `createWorkerContextPackageAuthorityStepReader`.
- P114 `context/worker-context-package.ts`. Add `verifyPortableWorkerContextPackageTraceSteps`.
- P115 `context/worker-context-projection.ts`. Add `readCurrentWorkerContextTrace`, `withWorkerContextHandoffs`, `writeCurrentWorkerContextTrace`.
- P60 `runtime/aep-snapshot-ledger.ts`. Add `findNamedAgentEnvironmentPackageSnapshot`.
- P117 `knowledge/memory-forget.ts`. Add `prepareMemoryForgetEvidence`.
- P120 `retrieval-knowledge-adapter.ts`. Add `prepareAuthorizedMemoryUser`.
- P155 `storage/scoped-notebook-sql-codecs.ts`. Add `UserNotebookStage`, `UserNotebookStageSchema`.
- P53 `audit-events.ts`. Add `auditEventFromRow`.

### Mechanical checks

- `docs/core/convergence-baseline.json` lowers `test-governance.nanoCoreRawSqlWrites` from 892 to 890. The test ports moved setup and evidence to storage owners. The convergence check measured the net change across the merged suite. The scan rules stay the same.
- `scripts/check-core-write-recut.mjs` retains owner rules a–e and checks A1a and A1b for receipt order and refusal authority, A2i–A2v for the port, frozen input, reader boundary, single ticket and cancellation, A3 for connection replacement and serialized Sync, A4 for close identity, A5 for notices, A6 for registered reads and A7 for trusted keys. The paired cases live in `scripts/check-core-write-recut.entry-samples.mjs`.
- The same check covers B-1 through B-5 with `scripts/check-core-write-recut.store-samples.mjs`. B-2 follows `canDischargeToForget` through release proof, duty and pending-handoff checks. B-5 follows the same-transaction reload through `resolveImageFacts` and checks `verifyNativeHandoffReceipt` against the pending projection before completion. This removes the obsolete `stepTerminalVerified` branch.

### Typed refusal checks

The `refusals` entries in `scripts/object-model-baseline.json` follow the same conditions across moved functions, erased TypeScript assertions and consolidated guards. The check identifies a constructor by file, enclosing function, class and printed call hash. The entries below use paths under `apps/nanocore/src`. Removing the stale keys alone would leave the replacement calls unprotected. The transfer changes 307 keys covering 316 sites to 304 covering 312. Writer and hold entries stay unchanged.

| Owner and condition | Change to the refusal floor | Evidence |
| --- | --- | --- |
| `storage/core-journal-native.ts` · `applyControlCoreImageResult` | Move `CoreJournalRefusal` to `storage/core-journal-obligations.ts` · `applyCoreImageResultInDb`. Keep one each for `e5da90f7e0e08493`, `b21b19e7a1cd5c84`, `e1c8d25efae5fc96` and `66736757b335d237`, plus two for `bd9ea386b5c1e7d5`. | `storage/core-journal-obligations.test.ts` covers the transaction guard, missing and conflicting invocations, candidate or target conflict, and both replay conflicts. |
| `storage/nanohost-epoch-invalidation-native.ts` | Move `readTransitionTarget` (`d0288dcf8cf4d9ae`), `assertRetiringTarget` (`61f3bd8f31066668`) and `readRetirement` (`5ca84ceb832d7801`, `80acc7976f5a2e02`, `2b92c53bbc74cd4d`, `4d03275254fbb5ad`, `95d2d7037ec86efa`) to `storage/nanohost-epoch-transition-prep.ts`, one site each. | `storage/control-store-worker-client.test.ts:3310` reaches `4d03275254fbb5ad` through exact applied coverage and retired generations. The six cases in `storage/nanohost-epoch-transition-prep.test.ts` reach the other six guards. |
| `storage/control-store-worker-client.ts` · `ControlStoreWorkerClient.executionAttempt` | Replace `d2c5264b3fd462fe` with `9c519a0b20d738ea` for the same placement refusal. | `runtime/turn-executor-factory.test.ts:15708,15898` exercises a younger Task passing a deferred Task and the deferred Task reclaiming its turn. |
| `storage/control-store-worker-client.ts` · `ControlStoreWorkerClient.securityTrigger` | Replace `11ac1200a86f4341` with `ce0868fe1ff2421d`. The type assertion leaves the runtime call unchanged. | The caller audit found only a type member, the method and the accessor probe in `storage/w1-entry-public-surface.test.ts`. The production facade in `security/trigger.ts` refuses enable and stop locally. |
| `bootstrap/nanohost-recovery.ts` · `cleanupNanoHostPreparation.observeUnused` | Reduce `cd9984b8b1196376` from two to one. The Worker read returns no proof for a changed attempt, missing package or absent evidence. The caller rechecks the attempt after the read. | `bootstrap/nanohost-recovery.test.ts` verifies `unused-preparation-unproved` for a restart before effects. |
| `storage/worker-control-heartbeat-native.ts` · `applyControlWorkerHeartbeat` | Remove the unreachable `56e07090c232bd98`, `b555f75ca721bbb0` and `7e13dba9ab786a5a` entries. Keep the existing `refuseReconnectReadback` floors for `acb6a8107b2e5bde`, `b596ddad9c416212` and `7e13dba9ab786a5a`. | `worker-control-routes.test.ts:1131` covers already accepted, stale and conflicting reconnects through the admitted heartbeat path. |

### Earlier storage access changes

The 02:26 UTC storage access ruling on December 15 covered the following changes in query sites at the consolidation of receipt reads. The columns show the original per-file delta at that step. Files are relative to `apps/nanocore/src/`. The Main graph lost ten sites overall.

| File | Reachable from Main | Added | Removed |
|---|---|---:|---:|
| `auth/operation-authorizer.ts` | Yes | 0 | 1 |
| `runtime/cancelled-admission-checkpoint-cleanup.ts` | No | 1 | 2 |
| `runtime/goal-owner.ts` | Yes | 0 | 1 |
| `runtime/scheduler-dispatch-loop.ts` | Yes | 0 | 3 |
| `runtime/turn-executor-factory.ts` | Yes | 0 | 1 |
| `runtime/worker-checkpoints.ts` | Yes | 0 | 1 |
| `runtime/worker-governance-turn-executor.ts` | Yes | 0 | 2 |
| `runtime/worker-storage-bindings.ts` | Yes | 0 | 1 |
| `runtime/worker-turn-loop.ts` | Yes | 1 | 1 |
| `storage/command-request-records.ts` | Yes | 13 | 8 |
| `storage/control-store-admission.ts` | No | 0 | 1 |
| `storage/control-store-checkpoints.ts` | Yes | 1 | 1 |
| `storage/control-store-product-records.ts` | Yes | 0 | 1 |
| `storage/control-store-products.ts` | Yes | 0 | 1 |
| `storage/control-store-worker.ts` | No | 3 | 3 |
| `storage/core-journal-native.ts` | Yes | 1 | 1 |
| `storage/core-write-readback-worker.ts` | No | 4 | 0 |
| `storage/harness-lifecycle-native.ts` | No | 1 | 0 |
| `storage/lifecycle-commit-p03.ts` | Yes | 2 | 3 |
| `storage/main-read-handles.ts` | Yes | 1 | 0 |
| `storage/nanohost-core-reads.ts` | No | 8 | 4 |
| `storage/nanohost-desired-objects-native.ts` | No | 1 | 0 |
| `storage/receipt-table-writes.ts` | No | 18 | 0 |
| `storage/thread-dashboard-records.ts` | Yes | 0 | 1 |
| `storage/workspace-lifecycle.ts` | Yes | 0 | 2 |
| `storage/workspace-recovery-target-native.ts` | No | 0 | 1 |

### Baseline entries

The exact entry set for each member below is the keyed difference from `3b6659e0f` to the tree introducing this record. Each affected key and its before and after allowance are recoverable with `git diff --unified=0 3b6659e0f <record-commit> -- <file>`. Unchanged keys, permitted directions and detector definitions are outside the change.

- `scripts/module-boundary-baseline.json` changes `privateImports` at 569 reduced or removed keys and 0 added or increased keys. The identity includes importer, target and symbol.
- `scripts/module-boundary-baseline.json` changes `wrongDirection` at 27 reduced or removed keys and 75 added or increased keys. The identity includes importer and target. The change is reviewed across the entire module baseline.
- `scripts/module-boundary-baseline.json` changes `cycleEdges` at 93 reduced or removed keys and 0 added or increased keys. All changes remove cycle edges.
- `scripts/structure-baseline.json` changes `D1` at 128 reduced or removed keys and 48 added or increased keys. The changes cover 46 private-field renames, `FsStore.getServerWorkReadScope` moving to `FsStore.getServerWorkProducts`, and replacing the duplicate `getNanoHostTransportTokenRecord` unit in `auth/nanohost-transport-native.ts` with `readNanoHostIssuanceGeneration`.
- `scripts/structure-baseline.json` changes `D2` at 120 reduced or removed keys and 0 added or increased keys. All changes remove cycle allowances or reduce their bounds.
- `scripts/storage-access-baseline.json` changes `sites` at 121 reduced or removed keys and 61 added or increased keys. Each site is keyed by file, operation and normalized expression.
- `scripts/storage-access-baseline.json` changes `moduleDomains.worker-runtime.crossDirectoryImports` from 11 to 10.
- `scripts/main-sync-api-allowlist.json` changes `sites` at 221 reduced or removed keys and 41 added or increased keys. Each site is keyed by file, operation and normalized expression.

## Reasoning

Discovery identifies the peers needed for a decision. Rechecking the facts while holding those peers prevents stale observations from granting authority. Separating release authorization from receipt verification avoids a circular wait after a warm reuse. An exact Native receipt also lets recovery finish the Core row without repeating the external effect.

The independent review identified limits of the static checks. B-5 matches source text. A future image-only bypass could escape the check if the shared receipt call remained elsewhere. B-2 checks the Forget gate and its call sites but does not inspect the body of `retainedReleaseEvidence`. At review, `desired-object-decide.test.ts` lines 436, 447, 1860, 1877, 2480 and 2541 and `w1-b-recut-facts.test.ts` line 582 still supplied the removed field. The test authors own those fixture changes.


### Findings at the integration cut

- Seven first-final cases in `runtime/worker-first-release-faults.test.ts` timed out while waiting for image acquisition on the original Ready connection. The modeled exchange fixture needs to serve that connection.
- The storage tests that inspect opening references or retained progress credit still rely on private fields. Lost-reply observations must distinguish replacement opens from mutation posts. A repeated Sync with the same coordinate returns the original decision.
- The Material trace fixture needs the admitted Native backend handoff read. The session admission fixture needs the live policy publication after setup and reopen. The Memory fixtures using raw User handles still lack the admitted Source evidence.
