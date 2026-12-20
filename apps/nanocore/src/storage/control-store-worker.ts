import { randomUUID } from 'node:crypto';
import { channel } from 'node:diagnostics_channel';
import {
  type BigIntStats,
  closeSync,
  constants,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { isMainThread, MessagePort, parentPort, workerData } from 'node:worker_threads';
import { PROTOCOL_VERSION, RequestIdSchema, writeRetainedV1 } from '@openkit/protocol';
import { policyDigest, sha256CanonicalJson } from '@openkit/protocol/digest';
import {
  changeVerifiedFileMode,
  copyFileForCut,
  createPrivateTree,
  createPrivateTreeSync,
  ensureCanonicalDirectory,
  publishVerifiedFileReplacement,
  readCanonicalFile,
  removePrivateTree,
  removePrivateTreeSync,
  syncCanonicalDirectory,
  writeCanonicalFileAtomic,
} from '@openkit/storage';
import type { HostObjectStatus } from '@openkit/worker-protocol';
import Database from 'better-sqlite3';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { ZodError } from 'zod';
import { ArtifactReviewError } from '../artifact-review-codecs.js';
import {
  applyControlReviewCommand,
  type PreparedControlReviewCommand,
  prepareControlReviewCommand,
  readControlReviewMaterialId,
} from '../artifact-reviews.js';
import {
  prepareAuditEvent,
  prepareAuditEventStatement,
  recordServerAuditEvent,
} from '../audit-events.js';
import { applyControlAccessTokenLifecycle } from '../auth/access-token-lifecycle-native.js';
import {
  accessTokenActor,
  getOpenKitAccessTokenRecord,
  recordVerifiedOpenKitAccessTokenUse,
  setDefaultServerAdminTokenId,
} from '../auth/access-token-store.js';
import { applyControlAdminRecovery } from '../auth/admin-recovery-native.js';
import { BETTER_AUTH_REFUSALS, BetterAuthNativeError } from '../auth/better-auth-codecs.js';
import { applyControlBetterAuth } from '../auth/better-auth-native.js';
import { applyControlBootstrapEnsure } from '../auth/bootstrap-ensure-native.js';
import { applyControlBootstrapConsume } from '../auth/bootstrap-token.js';
import {
  isCanonicalUserActive,
  setUserPersonalWorkspaceIdInDb,
} from '../auth/canonical-user-records.js';
import { applyControlLocalIdentity } from '../auth/identity.js';
import { isNanoHostTransportAuditInput } from '../auth/nanohost-physical-connections.js';
import { isNanoHostTransportAdminRefusal } from '../auth/nanohost-transport-codecs.js';
import {
  applyControlNanoHostTransport,
  applyNanoHostTransportMutation,
} from '../auth/nanohost-transport-native.js';
import { assertWritable, mapAppSqliteError } from '../generative-kernel/app-model.js';
import { KernelCommandError } from '../generative-kernel/errors.js';
import {
  type ControlAppInput,
  ControlAppInputSchema,
  type ControlAppScope,
} from '../generative-kernel/native-command-codecs.js';
import {
  applyControlApp,
  assertCommittedControlAppRollback,
  assertControlAppReceipt,
  type PreparedControlApp,
  prepareControlApp,
} from '../generative-kernel/native-command-worker.js';
import { readLightAppSnapshots } from '../generative-kernel/snapshots.js';
import {
  applyControlGenerativePresentation,
  type PreparedControlGenerativePresentation,
  prepareControlGenerativePresentation,
} from '../generative-ui/native-publication.js';
import { NotebookError } from '../knowledge/notebook.js';
import {
  NativeSchemaReadsetConflict,
  type PreparedNativeSchemaApplication,
  prepareNativeSchemaApplication,
} from '../knowledge/schema-application.js';
import { ItemDeltaProtocolError } from '../lib/item-delta-validation.js';
import { AttentionError } from '../notifications/attention-error.js';
import {
  IdempotencyKeyConflictError,
  OperationError,
  projectControlCapabilityFailure,
} from '../operation-error.js';
import {
  findNamedAgentEnvironmentPackageSnapshot,
  recordAgentEnvironmentPackageSnapshot,
  requireAgentEnvironmentPackageSnapshot,
} from '../runtime/aep-snapshot-ledger.js';
import {
  readSandboxReleaseRefusalOrder,
  recordCoreIdleHarnessConsumptionInDb,
} from '../runtime/core-journal-records.js';
import {
  readReleasedSandboxRefusalPredecessor,
  requireSchedulerExecutionAttempt,
} from '../runtime/execution-attempt-records.js';
import {
  applyControlExecutionJournal,
  decodeExecutionJournalIntent,
  decodeExecutionJournalSettlement,
  readExecutionJournalInvocation,
  readExecutionJournalRoot,
  readKernelSchedulerGrantInDb,
  WORKSPACE_WORKER_TURN_EXECUTION_DEFINITION,
} from '../runtime/execution-journal.js';
import { readConsumedIdleDelete } from '../runtime/execution-reconciler.js';
import type { ExecutionJournalIntent } from '../runtime/execution-step-journal.js';
import { GoalCommandError } from '../runtime/goal-error.js';
import { advanceGoalRevision } from '../runtime/goal-native.js';
import {
  applyControlGoalCommand,
  type PreparedControlGoalCommand,
  prepareControlGoalCommand,
} from '../runtime/goal-owner.js';
import { StoredGoalCompletionCandidateV1Schema } from '../runtime/goal-retained-v1.js';
import { hasNoWorkerPlacement } from '../runtime/nanohost-attempt-records.js';
import { hasNanoHostAttemptPreEffectProof } from '../runtime/nanohost-attempt-recovery.js';
import {
  acknowledgeNanoHostHarnessResult,
  drainNanoHostSandboxAdmission,
  inspectNanoHostIdleCloseConsumption,
  readNanoHostReadyBindingCleanup,
  readNanoHostRecoveredHarnessClose,
  removeNanoHostSandboxRuntimeByBinding,
} from '../runtime/nanohost-harness-records.js';
import { getNanoHostRuntimeTarget } from '../runtime/nanohost-runtime-target-records.js';
import { PendingRequestCommandError } from '../runtime/pending-request-error.js';
import {
  applyControlPendingCommand,
  assertControlPendingArchive,
  type ControlPendingCommandInput,
  type PreparedControlPendingCommand,
  pendingRequestItemId,
  readPendingRequest,
} from '../runtime/pending-requests.js';
import {
  listWorkspaceRuntimeEvidence,
  workerBackendTeardownEvidenceId,
} from '../runtime/runtime-evidence.js';
import { ProjectWorkerBackendCleanupCommandSchema } from '../runtime/worker-backend-cleanup-codecs.js';
import { projectWorkerBackendCleanupInDb } from '../runtime/worker-backend-cleanup-projection.js';
import {
  getWorkerBackendSession,
  pinNanoHostOriginalReservation,
  readNanoHostCreatorForSession,
} from '../runtime/worker-backend-session-records.js';
import {
  settleAdmittedWorkerImageInTransaction,
  WorkerImageSettlementConflict,
} from '../runtime/worker-image-settlements-records.js';
import { WorkerRawOutputAuthorityError } from '../runtime/worker-raw-output.js';
import {
  prepareWorkerRuntimeProvenance,
  readRetainedRuntimeProvenance,
  recordWorkerRuntimeProvenanceMetadata,
} from '../runtime/worker-runtime-provenance.js';
import {
  getWorkerStorageBindingForSandbox,
  readWorkspaceStorageCleanupCensus,
  WorkerStorageBindingError,
} from '../runtime/worker-storage-binding-records.js';
import { WorkspaceCollectionError } from '../runtime/workspace-collect-wire.js';
import {
  PreservedWorkspaceCaptureRefusal,
  type RawWorkspaceCapture,
  WorkspaceCaptureRecoveryRequired,
} from '../runtime/workspace-snapshot-chain.js';
import { requireSchedulerExecutionAttemptAdmissionContext } from '../scheduler-records.js';
import {
  applyControlMaterialCommand,
  type ControlMaterialCommandInput,
  prepareControlMaterialCommand,
  WorkspaceMaterialError,
} from '../workspace-materials.js';
import { getWorkspaceRegistryLifecycleFact } from '../workspace-sharing.js';
import { ADMIN_RECOVERY_REQUIRED, AdminRecoveryError } from './admin-recovery-codecs.js';
import {
  type AppDb,
  assertAppAuthority,
  assertAppDefinitionDigestMatches,
  lightAppDbPath,
  openAppDbReadOnly,
} from './app-db.js';
import { applyAutomationScannerInDb } from './automation-scanner-native.js';
import {
  hasActiveCommandRequestRow,
  inspectChannelInboundReceipt,
  inspectNanoHostEpochFenceReceipt,
  inspectPairingAuditReceipt,
  inspectServerWorkReceipt,
} from './command-request-records.js';
import { inspectPendingDecision } from './communication-inbound.js';
import { readChannelInboundProof } from './communication-inbound-native.js';
import { readPendingPairingAuditInDb } from './communication-pairing-native.js';
import {
  applyCommunicationWriterCommand,
  type CommunicationWriterCommand,
  CommunicationWriterCommandSchema,
} from './communication-writer.js';
import { hasExecutionRoot } from './control-execution-presence.js';
import { CONTROL_PRODUCT_LIMITS } from './control-product-limits.js';
import {
  assertControlProductWriter,
  ControlProductPreconditionError,
} from './control-product-writer.js';
import {
  ControlStoreBusyError,
  type ControlStoreDecisionCutpoint,
  ControlStoreNoSpaceError,
  controlStoreDriverFailure,
  controlStoreFor,
} from './control-store.js';
import {
  applyControlAdmission,
  bindChannelInboundOriginInDb,
  decideServerWorkInDb,
  relayPairingAuditInDb,
  reserveChannelInboundInDb,
  settleChannelInboundInDb,
} from './control-store-admission.js';
import {
  AutomationMutationError,
  AutomationRecordNotFoundError,
  type ControlAdmissionResult,
  type ControlCommandReceiptAdmission,
  ControlCommandReceiptAdmissionSchema,
  type ControlKnowledgeAdmissionResult,
  type CoreSchedulerInput,
  CoreSchedulerInputSchema,
  CoreSchedulerRefusalSchema,
  type CoreSchedulerResult,
  SchedulerAdmissionTransitionError,
} from './control-store-admission-codecs.js';
import {
  applyControlCapabilityCommand,
  applyControlCoreCapabilityCommand,
  applyControlMcpItemSettlement,
  applyControlUserPolicyCommand,
  type ControlCapabilityCommandInput,
  CoreCapabilityRefusal,
  isUserPolicyCommand,
  prepareControlCapabilityCommand,
} from './control-store-capability.js';
import { closeColdVaultUser } from './control-store-cold-vault-close.js';
import { commandInputHash, readControlScalarText } from './control-store-input.js';
import {
  applyControlPendingTransition,
  prepareControlPendingArchive,
  prepareControlPendingCommands,
} from './control-store-pending.js';
import {
  applyControlPendingPlan,
  createWorkLifecycleOwner,
  type PreparedControlPendingPlan,
  prepareControlPendingPlan,
} from './control-store-pending-plan-worker.js';
import { ControlStorePressureTelemetry } from './control-store-pressure-telemetry.js';
import {
  type ControlProductContentMount,
  type ControlProductOwner,
  type ControlProductTransition,
  decode as decodeControlProduct,
  readProduct,
} from './control-store-product-records.js';
import {
  applyControlProducts,
  applyControlPublication,
  applyControlTerminal,
  type ControlContentPreparation,
  ControlItemAppendError,
  type ControlPublicationInput,
  type ControlTerminalTransition,
  nativeUserDb,
  type PreparedControlEntry,
  type PreparedControlPublication,
  type PreparedControlTerminal,
  prepareControlEntries,
  prepareControlEventAppend,
  prepareControlItemAppend,
  prepareControlPublication,
  prepareControlTerminal,
} from './control-store-products.js';
import {
  applyControlRecoveryCapture,
  applyControlRecoveryCapturePin,
  applyControlRecoveryCleanup,
  applyControlRecoveryHistory,
  applyControlRecoveryMoveOut,
  applyControlRecoverySafety,
  type PreparedControlRecoveryHistory,
  type PreparedControlRecoverySafety,
  prepareControlRecoveryCleanup,
  prepareControlRecoveryHistory,
  prepareControlRecoverySafety,
} from './control-store-recovery.js';
import { verifyServerWorkDecision } from './control-store-server-work-authority.js';
import {
  CONTROL_WORKER_LIMITS,
  CONTROL_WORKER_VERSION,
  type CommunicationKernelReply,
  ControlPhysicalForecastDecisionSchema,
  type ControlPhysicalForecastFiles,
  ControlPhysicalForecastSchema,
  ControlSchemaApplicationRefusalSchema,
  type ControlSqlResult,
  type ControlSqlRow,
  type ControlSqlStatement,
  type ControlSqlValue,
  type ControlWorkerDomainRefusal,
  type ControlWorkerFailureCode,
  type ControlWorkerReply,
  type ControlWorkerRequest,
  type CoreWriteOriginalSlotWireMessage,
  type CoreWriteTestSeamControlMessage,
  type CoreWriteTestSeamEventMessage,
  type CoreWriteWireBarrierMessage,
  type CoreWriteWireBarrierReplyMessage,
  type CoreWriteWireHostCensusReplyMessage,
  hashNanoHostFinalDecision,
  hashNanoHostRecoveryObservation,
  isControlWorkerReply,
  isControlWorkerRequest,
  isCoreWriteOriginalSlotWireMessage,
  isCoreWriteTestSeamControlMessage,
  isCoreWriteWireActiveConnectionMessage,
  isCoreWriteWireBarrierMessage,
  isCoreWriteWireCommandRequest,
  isCoreWriteWireHostCensusQueryMessage,
  type NanoHostOwnerMutation,
  type NanoHostOwnerMutationResult,
  NanoHostOwnerRefusalSchema,
  type NanoHostProofPeers,
  openTargetIsSupported,
  readControlSchemaApplicationInput,
  type ServerOwnerDescriptor,
  type ServerWorkKernelReply,
  type UnscopedOpenFile,
} from './control-store-worker-protocol.js';
import { applyRepairWorkerCommand } from './control-store-worker-repair.js';
import {
  applyServerWorkOwnerMutation,
  prepareServerWorkOwnerMutation,
} from './control-store-worker-server-work.js';
import {
  ControlCoreIdleHarnessConsumptionInputSchema,
  type ControlCoreJournalInput,
  ControlCoreNanoHostFinalInputSchema,
  ControlNanoHostFirstSubmissionInputSchema,
  CoreJournalRefusal,
  type CoreJournalWorkerHooks,
  isNanoHostResultInput,
} from './core-journal-codecs.js';
import {
  admitNanoHostFirstSubmissionInDb,
  admitNanoHostWorkerFinalInDb,
  applyControlCoreJournal,
  applyCoreIdleDeleteResult,
  applyCoreNanoHostAttemptAbandonmentInDb,
  applyCoreNanoHostRecoveryReleaseInDb,
  applyUndeliveredRefusalSuccessorInDb,
  captureSecurityCanaryAuditObservation,
  decideUndeliveredRefusalSuccessorInDb,
  detachSandboxReleaseRefusalInDb,
  handoffSandboxReleaseRefusalInDb,
  inspectAcceptedNanoHostFinalInDb,
  observeAcceptedNanoHostFinalInDb,
  readCoreIdleDeleteScope,
  readNanoHostFinalCloseDecision,
  refuseOrdinaryLinkedBackendFinish,
  releaseCoreNanoHostTerminalInDb,
  retainOriginalNanoHostStopInWorkspace,
  verifyNanoHostCleanupSubmitPlacement,
} from './core-journal-native.js';
import { createCoreJournalDesiredBridge, PARTICIPANT_OWNER } from './core-journal-obligations.js';
import type { OriginalSlotMessage } from './core-write-command.js';
import {
  type CommandFinalAck,
  type CoreWriteCommitStageKind,
  type DecisionCellRef,
  type DecisionWordFinalStateName,
  type MultiStageDecisionPlan,
  readDecisionWord,
  type StageCommitOutcome,
  sealDecisionFinal,
  tryWorkerDecide,
} from './core-write-decision-word.js';
import type {
  OpeningGeneration,
  WorkerBarrierEntry,
  WorkerBarrierReply,
} from './core-write-lifecycle.js';
import {
  deriveTableOriginalKey,
  formatAllocationOccurrenceKey,
  parseCloseOccurrenceKey,
} from './core-write-operation-table.js';
import type { CoreWriteOriginalKey } from './core-write-original-key.js';
import { sameCoreWriteOriginalKey } from './core-write-original-key.js';
import {
  type CoreWriteClassifiedOutcome,
  classifyOutcomeFromAckEvidence,
} from './core-write-outcomes.js';
import type {
  CoreWriteCrossPortOrder,
  CoreWritePortKind,
  CoreWriteWireCommandEnvelope,
  CoreWriteWireReplyEnvelope,
} from './core-write-ports.js';
import {
  isCoreImageIntentStepState,
  parseCoreImageIntentAdmissionResult,
} from './core-write-ports.js';
import {
  acknowledgeDecidingReceiptsInTx,
  CoreWriteReceiptConflictError,
  type CoreWriteReceiptOwnerKind,
  DEFAULT_CORE_WRITE_RECEIPT_RETENTION_MS,
  extractReplayReplyFromReceipt,
  lookupDecidingReceiptInTx,
  pruneSettledDecidingReceiptsInTx,
  readDecidingReceiptRow,
  readReceiptPruneHorizon,
  recordDecidingReceiptInTx,
} from './core-write-receipts.js';
import {
  type CurrentHostReadyFacts,
  HOST_AUTHORITY_OPERATION_DISCIPLINE,
  type HostTenureBinding,
  type HostTenureFailureCode,
  type HostTenurePredicateRegistry,
  resolveHostAuthorityWriteFamily,
} from './core-write-tenure.js';
import type {
  LostReplyLiveWorkerObservation,
  PostCommitKillObservation,
  WorkerPauseCutpoint,
  WorkerPauseObservation,
  WorkerSeamTarget,
} from './core-write-test-seams.js';
import {
  type AbsoluteMonotonicDeadline,
  hasRemainingTime,
  nowMonotonicMs,
} from './core-write-time.js';
import {
  ALWAYS_TRUE,
  buildCandidateClassifiedOutcome,
  buildReplyNotRetainedOkReply,
  type CoreWriteV101Context,
  createCoreJournalHandoffHooks,
  createHostReadyFactsReader,
  createVerifiedNoWritePredicate,
  createWorkerSeamRuntime,
  dispatchWorkerOpenBarrier,
  enforceHostTenureInTxHelper,
  enforceWorkspaceLifecycleInTxHelper,
  finalizeCellPreDecidingNotCommitted,
  HostTenureCheckRefusalError,
  isCoreCommittedImageHandoffValid,
  makeEarlyResponder,
  makeMaintainReplySender,
  makeMigrationRevokeWindowCloser,
  observeWorkerPressure,
  primarySqlStageFor,
  reportUnclassifiedWorkerFailure,
  type StageDecisionPermit,
  StagePreCommitAbortedError,
  selectReadyPendingRequest,
  stageCellFor,
  summarizeEarlierStages,
  trackOwnerPreparation,
} from './core-write-worker-helpers.js';
import { workspaceRecoveryCandidateDigest } from './data-root-backup.js';
import {
  bindCoreSqlite,
  bindWorkspaceSqlite,
  type CoreDb,
  inspectServerOwnerFile,
  openAdmittedWorkspaceReadDb,
  openCoreReadDb,
  openSupportedScopeReadOnlySqlite,
  readWorkspaceLifecycle,
  serverStoragePath,
  type WorkspaceDb,
} from './db.js';
import { EvaluationCandidateCommandError } from './evaluation-candidate-codecs.js';
import { applyControlEvaluationCandidate } from './evaluation-candidate-native.js';
import {
  type ControlExecutionAttemptResult,
  ExecutionAttemptRefusal,
} from './execution-attempt-codecs.js';
import {
  applyControlExecutionAttempt,
  controlExecutionAttemptLanes,
} from './execution-attempt-native.js';
import {
  coreDbPath,
  readDataRootLayoutMarker,
  workspaceDbPath,
  workspaceFileDbPath,
  workspaceGenerationPath,
} from './fs-layout.js';
import { HarnessLifecycleRefusal } from './harness-lifecycle-codecs.js';
import { applyControlHarnessLifecycle } from './harness-lifecycle-native.js';
import { pendingPlanStagePath, prepareRetainedProductJson } from './immutable-content.js';
import { closeWorkspaceProductReadHandles } from './main-read-handles.js';
import {
  applyAppMigrations,
  applyNativeScopeMigrations,
  applyServerOwnerJournal,
  assertCurrentServerOwnerSchema,
  assertSupportedNativeLedger,
  readServerOwnerJournal,
  ServerOwnerAdmissionError,
} from './migrate.js';
import {
  createNanoHostCoreReads,
  isAdmittedWorkerStorageContributorAuthorized,
  readWorkerStorageAudience,
} from './nanohost-core-reads.js';
import {
  NanoHostDesiredObjectsRefusal,
  type StoredHostDesiredSyncCoordinates,
} from './nanohost-desired-objects-codecs.js';
import {
  readNanoHostDesiredObject,
  readNanoHostLastSync,
} from './nanohost-desired-objects-native.js';
import { readNanoHostPhysicalEpochHistory } from './nanohost-epoch-invalidation.js';
import {
  applyNanoHostRuntimeTargetMutation,
  beginNanoHostEpochRetirement,
  HOST_TENURE_PREDICATE_REGISTRY,
  settleNanoHostEpochInvalidation,
  stageNanoHostEpochInvalidation,
  verifyNanoHostRetiringPlacement,
  verifyNanoHostStagedEpochInvalidation,
} from './nanohost-epoch-invalidation-native.js';
import type { NanoHostEpochKernelReply } from './nanohost-epoch-kernel-codecs.js';
import { prepareNanoHostRuntimeTargetTransition } from './nanohost-epoch-transition-prep.js';
import {
  applyNanoHostCleanupOnlyMutation,
  applyNanoHostRecoveryMutation,
  matchesNanoHostCleanupInspection,
  NanoHostRecoveryRefusal,
  readNanoHostCleanupOnly,
  readNanoHostInitialImageDecision,
  readNanoHostPreparationOccurrence,
  readNanoHostRecoveryLease,
  readRestartUnusedNanoHostPreparation,
  readUnenqueuedNanoHostCleanup,
  verifyNanoHostTerminalDrainAndRevocation,
} from './nanohost-recovery-native.js';
import {
  admitRetirementInspectionInDb,
  applyOriginalNanoHostRetirement,
  readOriginalWorkerRetirementCover,
  readRetirementInspectionScope,
  receiveRetirementInspectionInDb,
} from './nanohost-retirement-native.js';
import { applyNanoHostSimulatorFinalStatus } from './nanohost-simulator-final.js';
import { readRetainedNanoHostSubmission } from './nanohost-submitted-lease.js';
import {
  inspectNanoHostWorkerBinding,
  nanoHostWorkerBindingLiveness,
  readOriginalNanoHostWorkerCoordinates,
} from './nanohost-worker-binding.js';
import { PrivateWorkspaceMessageSchema } from './private-workspace-codecs.js';
import { applyControlPrivateWorkspaceInDb } from './private-workspace-native.js';
import {
  applyControlWriteReceiptActionInTx,
  CONTROL_RECEIPT_WRITERS,
  insertKernelRequest,
  insertWorkspaceCommandRequestRowInTx,
  recordWorkspaceDeletionReceiptInDb,
} from './receipt-table-writes.js';
import {
  applyResolvedAgentSetupInDb,
  type PreparedResolvedAgentSetup,
  prepareResolvedAgentSetup,
} from './resolved-agent-setup-native.js';
import {
  applyRuntimePolicyPublicationWithDecision,
  createNativeRuntimePolicyPublication,
  type NativeRuntimePolicyPublication,
} from './runtime-policy-publication.js';
import { RuntimeTargetRefusal } from './runtime-target-codecs.js';
import {
  retireUnusedSandboxTurnReservation,
  sealTaskParticipantIngress,
} from './sandbox-participant-native.js';
import { applyScopedNotebookSqlInDb } from './scoped-notebook-sql-native.js';
import { SECURITY_TRIGGER_REFUSALS, SecurityTriggerRefusal } from './security-trigger-codecs.js';
import { applySecurityTriggerInDb } from './security-trigger-native.js';
import { readStagedServerWork } from './server-work-intents.js';
import {
  type ControlStandaloneAuditInput,
  ControlStandaloneAuditInputSchema,
} from './standalone-audit-codecs.js';
import { applyStandaloneAuditInDb } from './standalone-audit-native.js';
import {
  readSandboxTurnAdmission,
  readSandboxTurnSession,
  readTaskIngressProof,
} from './task-execution-census.js';
import {
  THREAD_READ_RECEIPT_INVALID,
  ThreadReadItemIdsSchema,
} from './thread-read-membership-codecs.js';
import { applyControlThreadReadReceipt } from './thread-read-membership-native.js';
import { handleUserNotebookStage } from './user-notebook-stage.js';
import { takeVaultUserHomes } from './vault-home-readers.js';
import {
  runWithActiveVaultStageContext,
  VaultTenantStagePreCommitAbortError,
} from './vault-home-transaction.js';
import {
  applyControlVault,
  fenceNanoHostEpochInDb,
  reserveVaultEpochFenceInDb,
} from './vault-native.js';
import { controlVaultRefusal, vaultNanoHostPeerScope } from './vault-native-codecs.js';
import { OBSERVATION_POSITION_CONFLICT } from './work-observation-collection.js';
import {
  applyControlWorkObservation,
  type ControlWorkObservationInput,
  prepareControlWorkObservationCommand,
} from './work-observations.js';
import { BackendSessionRefusal } from './worker-backend-session-codecs.js';
import {
  applyControlBackendSession,
  controlBackendSessionLanes,
} from './worker-backend-session-native.js';
import {
  readWorkerFinalEvidenceOrNull,
  WorkerFinalStatusRefusal,
} from './worker-control-final-status-codecs.js';
import { applyControlWorkerFinalStatus } from './worker-control-final-status-native.js';
import {
  ControlWorkerHeartbeatPayloadSchema,
  WorkerHeartbeatRefusal,
} from './worker-control-heartbeat-codecs.js';
import { applyControlWorkerHeartbeat } from './worker-control-heartbeat-native.js';
import { ControlWorkerRecordPayloadSchema } from './worker-control-record-codecs.js';
import { applyControlWorkerRecord } from './worker-control-record-native.js';
import { applyControlWorkerImage } from './worker-image-native.js';
import { applyControlWorkerStorageBinding } from './worker-storage-binding-native.js';
import { WorkspaceApplyPlanConflictError } from './workspace-apply-plan-codecs.js';
import { recordWorkspaceApplyPlanInDb } from './workspace-apply-plan-records.js';
import { WorkspaceBackendHandoffRefusal } from './workspace-backend-handoff-codecs.js';
import { applyWorkspaceBackendHandoffInDb } from './workspace-backend-handoff-native.js';
import { applyWorkspaceBaselineInDb } from './workspace-baseline-native.js';
import {
  ControlWorkspaceCaptureRefusalSchema,
  WORKSPACE_CAPTURE_MESSAGES,
} from './workspace-capture-codecs.js';
import { applyWorkspaceCaptureInDb, prepareWorkspaceCapture } from './workspace-capture-native.js';
import { applyControlWorkspaceDeletion } from './workspace-deletion-native.js';
import {
  AgentEnvironmentSnapshotPreparationError,
  syncCanonicalTree,
} from './workspace-file-records.js';
import { requireCompleteBackendWorkspaceHandleHandoff } from './workspace-handoff-read.js';
import { WorkspaceOwnerMembershipRemovedError } from './workspace-owner-records.js';
import {
  commitWorkspaceQueueInputBatch,
  prepareWorkspaceQueueInput,
} from './workspace-queue-inputs.js';
import { ControlRecoverySourceReactivationRefusalSchema } from './workspace-reactivation-codecs.js';
import { applyControlRecoverySourceReactivation } from './workspace-reactivation-native.js';
import { WorkspaceRecoveryDecisionRefusal } from './workspace-recovery-decision-codecs.js';
import { applyWorkspaceRecoveryDecisionInDb } from './workspace-recovery-decision-native.js';
import { WorkspaceRecoveryError } from './workspace-recovery-error.js';
import { ControlRecoveryTargetRegistrationRefusalSchema } from './workspace-recovery-target-codecs.js';
import {
  applyControlRecoveryTargetPreparation,
  applyControlRecoveryTargetRegistration,
  applyWorkspaceRestorePublicationInDb,
  prepareControlRecoveryTargetPreparation,
} from './workspace-recovery-target-native.js';
import {
  WORKSPACE_REVIEW_REFUSALS,
  WorkspaceReviewDecisionRefusal,
} from './workspace-review-codecs.js';
import { applyWorkspaceReviewFinishInDb } from './workspace-review-finish.js';
import { applyWorkspaceReviewDecisionInDb } from './workspace-review-records.js';
import { ControlCoreSharingRefusalSchema } from './workspace-sharing-codecs.js';
import { applyControlCoreSharing } from './workspace-sharing-native.js';
import { WorkspaceStageReviewRefusal } from './workspace-stage-review-codecs.js';
import { applyWorkspaceStageReviewInDb } from './workspace-stage-review-native.js';
import {
  ControlWorkspaceTakeoverRefusalSchema,
  WorkspaceTakeoverRefusal,
} from './workspace-takeover-codecs.js';
import { applyWorkspaceTakeoverInDb } from './workspace-takeover-native.js';

if (isMainThread || parentPort === null) {
  throw new Error('The database writer entrypoint requires a dedicated worker thread.');
}
const port = parentPort;

const workerHostIndex: 0 | 1 | 2 | 3 | 4 =
  typeof workerData?.hostIndex === 'number' &&
  workerData.hostIndex >= 0 &&
  workerData.hostIndex <= 4
    ? (workerData.hostIndex as 0 | 1 | 2 | 3 | 4)
    : 0;
const workerHostIncarnation: string =
  typeof workerData?.hostIncarnation === 'string' && workerData.hostIncarnation.length > 0
    ? workerData.hostIncarnation
    : `host-${workerHostIndex}-${process.pid}-${randomUUID().slice(0, 8)}`;

/** Exhaustive D1-W11-4 inventory of every commit boundary in the storage worker layer. */
const CORE_WRITE_COMMIT_STAGE_INVENTORY: Readonly<Record<CoreWriteCommitStageKind, string>> =
  Object.freeze({
    'outer-core-sql': 'control-store.ts:commitWithDecisionWord + control-store-worker.ts:flush',
    'vault-tenant-sql': 'vault-home-transaction.ts:writeVaultHome',
    'app-candidate-commit': 'control-store-worker.ts:maintainDatabase(app-kernel:candidate)',
    'app-final-file-replace': 'control-store-worker.ts:maintainDatabase(app-kernel:file-replace)',
    migration: 'control-store-worker.ts:openDatabase(provision/migrate)',
    'history-publication': 'control-store-worker.ts:flush(prepared.publishHistory)',
    'policy-state': 'runtime-policy-publication.ts:applyRuntimePolicyPublicationWithDecision',
    'refusal-audit': 'control-store-worker.ts:flush(protocolAudit/transportAudit)',
    'nanohost-native-sql':
      'control-store.ts:commitWithDecisionWord + control-store-worker.ts:flush',
    'workspace-sql': 'control-store.ts:commitWithDecisionWord + control-store-worker.ts:flush',
  });
void CORE_WRITE_COMMIT_STAGE_INVENTORY;

/** A queued transition, not a durable request or a second command receipt. */
type WriteCommand = Extract<
  ControlWorkerRequest,
  {
    operation:
      | 'write'
      | 'recovery-cleanup'
      | 'recovery-capture'
      | 'recovery-capture-pin'
      | 'recovery-move-out'
      | 'recovery-history'
      | 'recovery-safety'
      | 'transition'
      | 'products'
      | 'item'
      | 'event'
      | 'publication'
      | 'project-cleanup'
      | 'app-kernel'
      | 'schema-application'
      | 'worker-storage-binding'
      | 'workspace-apply-plan'
      | 'automation-scanner'
      | 'security-trigger'
      | 'workspace-review-decision'
      | 'private-workspace'
      | 'workspace-review-finish'
      | 'workspace-stage-review'
      | 'workspace-backend-handoff'
      | 'workspace-baseline'
      | 'workspace-capture'
      | 'workspace-takeover'
      | 'workspace-recovery-decision'
      | 'harness-lifecycle'
      | 'execution-attempt'
      | 'core-journal'
      | 'worker-image'
      | 'runtime-target'
      | 'backend-session'
      | 'remote-mcp-audit'
      | 'local-identity'
      | 'bootstrap-consume'
      | 'bootstrap-ensure'
      | 'access-token-lifecycle'
      | 'server-admin-token-default'
      | 'access-token-verification'
      | 'worker-control-final-status'
      | 'worker-control-heartbeat'
      | 'worker-control-record'
      | 'thread-read-membership'
      | 'boot-audit'
      | 'standalone-audit'
      | 'workspace-queue-input'
      | 'resolved-agent-setup'
      | 'scoped-notebook-sql'
      | 'user-notebook-stage'
      | 'admin-recovery'
      | 'better-auth'
      | 'vault'
      | 'runtime-policy-publication'
      | 'communication-owner'
      | 'communication-kernel'
      | 'nanohost-owner'
      | 'server-work-owner'
      | 'nanohost-epoch-kernel'
      | 'nanohost-first-submission'
      | 'nanohost-terminal-release'
      | 'repair-kernel'
      | 'server-work-kernel'
      | 'nanohost-transport'
      | 'worker-control-evidence'
      | 'generative-presentation'
      | 'evaluation-candidate'
      | 'recovery-target-registration'
      | 'recovery-target-preparation'
      | 'recovery-source-reactivation'
      | 'workspace-deletion'
      | 'core-sharing'
      | 'provenance'
      | 'observation'
      | 'capability'
      | 'pending'
      | 'journal'
      | 'goal'
      | 'material'
      | 'review'
      | 'terminal';
  }
>;

/** One slot is reserved before preparation; readiness never changes admitted causal order. */
type WriteRequest = WriteCommand & {
  readonly lanes: ReadonlySet<string>;
  /** Schema capture yields first; the same slot becomes a barrier before final publication. */
  barrier: boolean;
  readonly settled: Promise<void>;
  readonly finish: () => void;
  preparation?: Promise<void>;
  /** Reply to the original request's physical forecast; no new queue entry is admitted. */
  physicalForecast?: { readonly resolve: () => void; readonly reject: (error: unknown) => void };
  ready: boolean;
  predecessorFailed: boolean;
  refusal?: ControlWorkerReply;
  /** Only a redacted diagnostic commits when fresh protocol publication is refused. */
  protocolAudit?: ReturnType<typeof prepareAuditEventStatement>;
  readonly preparedWorkspaceCapture?: RawWorkspaceCapture | null;
  readonly preparedApp?: PreparedControlApp;
  readonly preparedSchemaApplication?: PreparedNativeSchemaApplication;
  readonly appInput?: ControlAppInput;
  readonly preparedSchedulerAdmission?: CoreSchedulerInput;
  readonly preparedCommunication?: CommunicationWriterCommand;
  readonly preparedServerWork?: Awaited<ReturnType<typeof prepareServerWorkOwnerMutation>>;
  readonly preparedCommandReceipt?: ControlCommandReceiptAdmission;
  readonly preparedStandaloneAudit?: ControlStandaloneAuditInput;
  readonly preparedThreadReadItemIds?: readonly string[];
  readonly preparedGenerativePresentation?: PreparedControlGenerativePresentation;
  readonly preparedPublication?: PreparedControlPublication | undefined;
  readonly preparedEvent?: Awaited<ReturnType<typeof prepareControlEventAppend>> | undefined;
  readonly preparedItem?: Awaited<ReturnType<typeof prepareControlItemAppend>> | undefined;
  readonly itemPublication?: ControlPublicationInput | undefined;
  readonly preparedEntries?: readonly PreparedControlEntry[] | undefined;
  readonly preparedPending?: PreparedControlPendingCommand | undefined;
  readonly preparedPlan?: PreparedControlPendingPlan;
  readonly preparedWorkspaceQueueInput?: ReturnType<typeof prepareWorkspaceQueueInput> | undefined;
  readonly preparedGoal?: PreparedControlGoalCommand | undefined;
  readonly preparedMaterial?: ControlMaterialCommandInput | undefined;
  readonly preparedCapability?: ControlCapabilityCommandInput | undefined;
  readonly preparedReview?: PreparedControlReviewCommand | undefined;
  readonly preparedTerminal?: PreparedControlTerminal | undefined;
  readonly preparedRecoveryHistory?: PreparedControlRecoveryHistory | undefined;
  readonly preparedRecoverySafety?: PreparedControlRecoverySafety | undefined;
  readonly preparedTargetProof?: ReturnType<typeof prepareControlRecoveryTargetPreparation>;
  readonly preparedProvenance?: Awaited<ReturnType<typeof prepareWorkerRuntimeProvenance>>;
  readonly preparedObservation?: ControlWorkObservationInput | undefined;
  readonly retainedProvenanceBytes?: number | undefined;
  readonly preparedResolvedSetup?: PreparedResolvedAgentSetup;
  /** Verified NEW parent paths are synchronized once for this request's FULL SQL transaction. */
  readonly preparedDirectories?: readonly string[];
  readonly preparedPublications?: readonly string[];
  /** Present on v101 `CoreWriteWireCommandEnvelope` commands; absent on legacy pre-merge requests. */
  readonly v101?: CoreWriteV101Context | undefined;
  /** Non-blocking pause handle held when `before-dequeue` test seam matches this request. */
  pausedBeforeDequeueGate?:
    | { readonly handleId: string; readonly gateView: Int32Array }
    | undefined;
};

/** One worker-owned writable connection and its finite, disposable pending work. */
interface OwnedDatabase {
  readonly sqlite: Database.Database;
  /** Concrete domain handle, including ORM access on this exact worker-owned connection. */
  readonly scopeDb: CoreDb | WorkspaceDb | undefined;
  readonly writer: ReturnType<typeof controlStoreFor>;
  readonly pressureTelemetry: ControlStorePressureTelemetry | undefined;
  readonly path: string;
  readonly identity: string;
  readonly privateWorkspaceBootstrap?: true;
  readonly productOwner: ControlProductOwner | undefined;
  readonly physicalScope: ControlAppScope | undefined;
  readonly serverOwner: ServerOwnerDescriptor['owner'] | undefined;
  readonly communication:
    | {
        readonly dataRoot: string;
        readonly expiryPolicy: BigInt64Array | undefined;
      }
    | undefined;
  readonly contentMount: ControlProductContentMount | undefined;
  readonly serverOwnerDataRoot: string | undefined;
  readonly pending: WriteRequest[];
  readonly publications: ControlContentPreparation['publications'];
  /** Accepted native-local preparation shares this finite scope lifetime, before SQL. */
  readonly preparations: Set<Promise<void>>;
  /** Readiness belongs to this physical Core opening, not a process-level Policy cache. */
  readonly runtimePolicy: NativeRuntimePolicyPublication | undefined;
  readonly openingRequestId: number;
  readonly openingGeneration: OpeningGeneration;
  barrierEpoch: number;
  readonly completedCommandIds: Set<number>;
  /** Latest accepted-Sync untracked Host census per target, held strictly in worker memory (01:46Z T25). */
  readonly hostCensusByTarget: Map<
    string,
    {
      readonly lastSync: StoredHostDesiredSyncCoordinates;
      readonly untrackedObjects: readonly HostObjectStatus[];
    }
  >;

  readonly activeConnectionByTarget: Map<string, string>;
  readonly connectionSlots: Map<
    string,
    { state: 'active' | 'closed'; readonly issuedBinding: HostTenureBinding }
  >;
  closing: boolean;
  immediate: ReturnType<typeof setImmediate> | null;
  poisoned: boolean;
}

const workLifecycleOwner = createWorkLifecycleOwner();
const databases = new Map<string, OwnedDatabase>();
const revokedConnectionIds = new Set<string>();
const paths = new Set<string>();
const identities = new Set<string>();
/** An existing OPEN keeps its original admitted slot through private authority inspection. */
type OpenRequest = Extract<ControlWorkerRequest, { operation: 'open' }> & {
  preparation?: Promise<void>;
  physicalForecast?: WriteRequest['physicalForecast'];
  /** Only private inspection failures prove the selected source was never opened. */
  inspectingApp?: boolean;
  readonly ready: false;
  readonly openingGeneration?: OpeningGeneration | undefined;
  readonly v101?: CoreWriteV101Context | undefined;
  readonly barrierContext?:
    | {
        readonly hostIncarnation: string;
        readonly barrier: Extract<WorkerBarrierEntry, { readonly barrierKind: 'open' }>;
      }
    | undefined;
};
const pendingIds = new Map<number, OpenRequest | null>();
const {
  maybePauseSyncAtCutpoint,
  isPausedBeforeDequeue,
  handleTestSeamControl,
  replyV101,
  emitBarrierReply,
  emitOriginalSlotMessage,
  makeDecisionCutpointHook,
} = createWorkerSeamRuntime({
  port,
  workerHostIndex,
  pendingIds,
  databases,
  schedule,
});
let shutdownPhase: 'draining' | 'readers-closed' | undefined;

/** Binds the admitted physical App to this exact existing owner connection. */
function appDatabase(owner: OwnedDatabase): AppDb {
  const scope = owner.physicalScope;
  const physical = lstatSync(owner.path);
  if (
    !physical.isFile() ||
    physical.isSymbolicLink() ||
    physical.nlink !== 1 ||
    realpathSync(owner.path) !== owner.path ||
    `${physical.dev}:${physical.ino}` !== owner.identity
  )
    throw new ControlProductPreconditionError();
  if (!scope) throw new ControlProductPreconditionError();
  const dataRoot = dirname(dirname(dirname(dirname(dirname(owner.path)))));
  if (lightAppDbPath(dataRoot, scope.workspaceId, scope.appId) !== owner.path)
    throw new ControlProductPreconditionError();
  return {
    scope: 'app',
    sqlite: owner.sqlite,
    dataRoot,
    workspaceId: scope.workspaceId,
    appId: scope.appId,
  };
}

/** Keeps the admitted slot while Main synchronously reserves the exact post-predecessor copy. */
function admitPhysicalPublication(
  owner: OwnedDatabase | undefined,
  request: WriteRequest | OpenRequest,
  files: ControlPhysicalForecastFiles
): Promise<void> {
  if (
    request.physicalForecast ||
    request.ready ||
    (owner ? databases.get(request.database) !== owner : pendingIds.get(request.id) !== request)
  )
    throw new ControlProductPreconditionError();
  return new Promise<void>((resolve, reject) => {
    request.physicalForecast = { resolve, reject };
    try {
      if (request.v101) {
        emitOriginalSlotMessage(request.v101.hostIncarnation, {
          slotKind: 'forecast',
          id: request.id,
          database: request.database,
          files,
        });
      } else {
        port.postMessage(
          ControlPhysicalForecastSchema.parse({
            version: CONTROL_WORKER_VERSION,
            id: request.id,
            database: request.database,
            status: 'physical-forecast',
            files,
          })
        );
      }
    } catch (error) {
      delete request.physicalForecast;
      reject(error);
    }
  });
}

/** Drops one request's references without discarding work still joined by another admitted request. */
function releaseContentPublications(
  publications: ControlContentPreparation['publications'],
  paths: Iterable<string>
): void {
  for (const path of paths) {
    const publication = publications.get(path);
    if (publication && --publication.references === 0) publications.delete(path);
  }
}

/** Refusal waits for every started file operation before releasing its bounded native lifetime. */
async function releaseContentPreparation(preparation: ControlContentPreparation): Promise<void> {
  await Promise.allSettled(
    [...preparation.published].map((path) => preparation.publications.get(path)?.result)
  );
  releaseContentPublications(preparation.publications, preparation.published);
}

/** Marks a failed SQL condition without leaking statement text or bound data. */
class PreconditionError extends Error {}

/** Posts a reply without claiming that an absent acknowledgement implies rollback. */
function reply(value: ControlWorkerReply): void {
  pendingIds.delete(value.id);
  port.postMessage(value);
}

/** Sends only closed error facts; native diagnostics can contain secrets in SQL bindings. */
function failure(
  id: number,
  code: ControlWorkerFailureCode,
  commit: 'not-committed' | 'unknown' = 'not-committed'
): Extract<ControlWorkerReply, { status: 'error' }> {
  return { version: CONTROL_WORKER_VERSION, id, status: 'error', code, commit };
}

/** Projects only declared owner refusals; SQLite diagnostics never enter this trusted projection. */
function domainRefusal(
  operation: string,
  error: unknown,
  request?: ControlWorkerRequest | WriteRequest
): ControlWorkerDomainRefusal | undefined {
  if (
    error instanceof ItemDeltaProtocolError &&
    [
      'event',
      'products',
      'transition',
      'terminal',
      'publication',
      'pending',
      'server-work-owner',
    ].includes(operation)
  )
    return {
      operation: operation as
        | 'event'
        | 'products'
        | 'transition'
        | 'terminal'
        | 'publication'
        | 'pending'
        | 'server-work-owner',
      code: error.code,
      message: error.message,
      status: error.status,
    };
  const schedulerWork =
    request?.operation === 'transition' &&
    'kind' in request.transition &&
    request.transition.kind === 'scheduler-work';
  if (
    operation === 'resolved-agent-setup' &&
    error instanceof TypeError &&
    error.message === 'Unsupported retained record format.'
  )
    return { operation, code: 'unsupported_retained_format' };

  if (operation === 'recovery-source-reactivation' && error instanceof WorkspaceRecoveryError) {
    const parsed = ControlRecoverySourceReactivationRefusalSchema.safeParse({
      operation,
      code: error.code,
      message: error.message,
      status: 409,
    });
    if (parsed.success) return parsed.data;
  }
  if (
    (operation === 'recovery-target-registration' || operation === 'recovery-target-preparation') &&
    (error instanceof WorkspaceRecoveryError || error instanceof OperationError)
  ) {
    const parsed = ControlRecoveryTargetRegistrationRefusalSchema.safeParse({
      operation,
      code: error.code,
      message: error.message,
      status: error instanceof WorkspaceRecoveryError ? 409 : error.status,
    });
    if (parsed.success) return parsed.data;
  }
  if (operation === 'schema-application') {
    const code =
      error instanceof NotebookError ||
      error instanceof OperationError ||
      error instanceof NativeSchemaReadsetConflict ||
      error instanceof IdempotencyKeyConflictError
        ? error.code
        : undefined;
    if (code) {
      const parsed = ControlSchemaApplicationRefusalSchema.safeParse({
        operation,
        code,
        message: `Schema application ${code.replaceAll('_', ' ')}.`,
        status:
          code === 'invalid_request'
            ? 400
            : code === 'workspace_access_denied'
              ? 403
              : code === 'operation_storage_unavailable'
                ? 503
                : 409,
        ...(error instanceof OperationError && error.details !== undefined
          ? { details: error.details }
          : {}),
      });
      if (parsed.success) return parsed.data;
    }
  }
  if (operation === 'app-kernel') {
    const mapped = mapAppSqliteError(error);
    if (mapped instanceof KernelCommandError) {
      const { path, limit, maximum, expectedRevision, currentRevision } = mapped;
      return {
        operation,
        code: mapped.code,
        message: mapped.message,
        status: mapped.status,
        appDetails: { path, limit, maximum, expectedRevision, currentRevision },
      };
    }
    if (mapped && typeof mapped === 'object' && 'code' in mapped && mapped.code === 'EEXIST')
      return {
        operation,
        code: 'EEXIST',
        message: 'App snapshot destination already exists.',
        status: 409,
      };
  }
  if (
    operation === 'thread-read-membership' &&
    error instanceof Error &&
    error.message === THREAD_READ_RECEIPT_INVALID
  )
    return {
      operation,
      code: 'recovery_required',
      message: THREAD_READ_RECEIPT_INVALID,
      status: 409,
    };
  if (
    operation === 'evaluation-candidate' &&
    (error instanceof EvaluationCandidateCommandError ||
      error instanceof IdempotencyKeyConflictError)
  )
    return { operation, code: error.code, message: error.message, status: error.status };
  if (operation === 'worker-control-heartbeat' && error instanceof WorkerHeartbeatRefusal)
    return { operation, code: error.code, message: error.message, status: error.status };
  if (operation === 'worker-control-heartbeat' && error instanceof NanoHostRecoveryRefusal)
    return {
      operation,
      message: error.message,
      ...(error.reason === 'missing-lease'
        ? { code: 'worker_control_lease_not_live', status: 403 }
        : { code: 'worker_control_identity_conflict', status: 409 }),
    };
  if (operation === 'worker-control-record' && error instanceof WorkerHeartbeatRefusal)
    return { operation, code: error.code, message: error.message, status: error.status };
  if (operation === 'worker-control-final-status' && error instanceof WorkerFinalStatusRefusal)
    return { operation, code: error.code, message: error.message, status: error.status };
  if (request?.operation === 'nanohost-owner') {
    const kind =
      request.mutation.kind === 'backend-session-materialize'
        ? 'backend-session'
        : request.mutation.kind === 'prepared-image-result'
          ? 'worker-image'
          : request.mutation.kind === 'harness-turn-lifecycle'
            ? 'harness-lifecycle'
            : request.mutation.kind === 'worker-storage-purge'
              ? 'worker-storage-binding'
              : request.mutation.kind === 'transport'
                ? 'nanohost-transport'
                : request.mutation.kind;
    if (
      kind === 'harness-lifecycle' ||
      kind === 'worker-image' ||
      kind === 'backend-session' ||
      kind === 'worker-storage-binding' ||
      kind === 'nanohost-transport'
    ) {
      const domain = domainRefusal(kind, error);
      if (domain?.operation === kind) {
        const projected = NanoHostOwnerRefusalSchema.safeParse({
          ...domain,
          operation: 'nanohost-owner',
        });
        if (projected.success) return projected.data;
      }
    }
  }
  if (
    operation === 'backend-session' &&
    (error instanceof BackendSessionRefusal ||
      error instanceof SyntaxError ||
      (error instanceof TypeError && error.message === 'Unsupported retained record format.'))
  )
    return {
      operation,
      code: 'backend_session_refused',
      message: error.message,
      errorName:
        error.name === 'TypeError'
          ? 'TypeError'
          : error.name === 'SyntaxError'
            ? 'SyntaxError'
            : 'Error',
      status: 409,
    };
  if (operation === 'core-journal' && error instanceof CoreJournalRefusal)
    return {
      operation: 'core-journal',
      code: 'core_journal_refused',
      message: error.message,
      status: 409,
      ...(error.reasonCode ? { reasonCode: error.reasonCode } : {}),
    };
  if (operation === 'core-journal' && error instanceof NanoHostDesiredObjectsRefusal)
    return {
      operation: 'core-journal',
      code: 'core_journal_refused',
      message: error.message,
      status: error.status,
      reasonCode: error.code,
    };

  if (
    operation === 'worker-image' &&
    error instanceof TypeError &&
    error.message === 'Unsupported retained record format.'
  )
    return {
      operation: 'worker-image',
      code: 'unsupported_retained_format',
      message: 'Unsupported retained record format.',
      status: 409,
    };
  if (operation === 'security-trigger' && error instanceof SecurityTriggerRefusal) {
    const fixed = SECURITY_TRIGGER_REFUSALS[error.code];
    return { operation, code: error.code, message: fixed.message, status: fixed.status };
  }
  if (
    operation === 'automation-scanner' &&
    (error instanceof AutomationMutationError || error instanceof AutomationRecordNotFoundError)
  ) {
    const missing = error instanceof AutomationRecordNotFoundError;
    return {
      operation,
      code: missing ? 'automation_missing' : 'automation_conflict',
      message: error.message,
      status: missing ? 404 : 409,
    };
  }
  if (
    operation === 'automation-scanner' &&
    error instanceof TypeError &&
    error.message === 'Unsupported retained record format.'
  )
    return { operation, code: 'unsupported_retained_format', message: error.message, status: 409 };
  if (operation === 'worker-image' && error instanceof WorkerImageSettlementConflict)
    return {
      operation: 'worker-image',
      code: 'worker_image_conflict',
      message: 'Worker image settlement conflicts with its immutable result.',
      status: 409,
    };
  if (operation === 'private-workspace') {
    if (error instanceof WorkspaceOwnerMembershipRemovedError)
      return {
        operation,
        code: 'membership_removed',
        message: 'Workspace owner membership has been removed.',
        status: 409,
      };
    if (error instanceof Error) {
      const message = PrivateWorkspaceMessageSchema.safeParse(error.message);
      if (message.success)
        return {
          operation,
          code: 'personal_workspace_refused',
          message: message.data,
          status: 409,
        };
    }
  }
  if (operation === 'workspace-stage-review' && error instanceof WorkspaceStageReviewRefusal)
    return {
      operation,
      code: error.code,
      recordId: error.recordId,
      message: error.message,
      status: 409,
    };
  if (
    operation === 'workspace-recovery-decision' &&
    error instanceof WorkspaceRecoveryDecisionRefusal
  )
    return {
      operation,
      code: error.code,
      message: 'Workspace recovery decision was refused.',
      status: error.code === 'capture_source' || error.code === 'unsupported_decision' ? 409 : 404,
    };
  if (operation === 'workspace-takeover' && error instanceof WorkspaceTakeoverRefusal) {
    const value = {
      operation,
      code: 'incomplete_handoff',
      snapshotId: error.snapshotId,
      message: error.message,
      status: 409,
    };
    const parsed = ControlWorkspaceTakeoverRefusalSchema.safeParse(value);
    if (parsed.success) return parsed.data;
  }
  if (operation === 'workspace-capture') {
    let value: unknown;
    if (error instanceof TypeError && error.message === 'Unsupported retained record format.')
      value = {
        operation,
        code: 'unsupported_retained_format',
        message: error.message,
        status: 409,
      };
    else if (error instanceof PreservedWorkspaceCaptureRefusal)
      value = {
        operation,
        code: 'preserved_refused',
        message: 'Workspace capture SQL body was refused.',
        status: 409,
      };
    else if (error instanceof WorkspaceCollectionError && error.outcome === 'recovery_required')
      value = {
        operation,
        code: 'collection_refused',
        cause: error.cause,
        message: error.message,
        status: 409,
      };
    else if (
      error instanceof Error &&
      WORKSPACE_CAPTURE_MESSAGES.some((message) => message === error.message)
    )
      value = {
        operation,
        code: error instanceof WorkspaceCaptureRecoveryRequired ? 'recovery_required' : 'refused',
        message: error.message,
        status: 409,
      };
    const parsed = ControlWorkspaceCaptureRefusalSchema.safeParse(value);
    if (parsed.success) return parsed.data;
  }
  if (operation === 'workspace-baseline') {
    if (
      error instanceof WorkspaceCollectionError &&
      error.outcome === 'recovery_required' &&
      (error.cause === 'accepted_base_unknown' ||
        error.cause === 'baseline_source_unavailable' ||
        error.cause === 'baseline_mismatch')
    )
      return {
        operation,
        code: 'collection_refused',
        cause: error.cause,
        message: error.message,
        status: 409,
      };
    if (error instanceof TypeError && error.message === 'Unsupported retained record format.')
      return {
        operation,
        code: 'unsupported_retained_format',
        message: error.message,
        status: 409,
      };
    if (
      error instanceof Error &&
      error.message === 'Workspace baseline identity conflicts with the retained cursor.'
    )
      return { operation, code: 'cursor_conflict', message: error.message, status: 409 };
  }
  if (operation === 'workspace-backend-handoff' && error instanceof WorkspaceBackendHandoffRefusal)
    return {
      operation,
      code: error.code,
      recordId: error.recordId,
      message: error.message,
      status: 409,
    };
  if (
    (operation === 'runtime-target' || operation === 'nanohost-owner') &&
    error instanceof RuntimeTargetRefusal
  )
    return { operation, code: 'runtime_target_refused', message: error.message, status: 409 };
  if (operation === 'communication-owner') {
    if (error instanceof AttentionError)
      return { operation, kind: 'attention', code: error.code, message: error.code, status: 409 };
    if (
      error instanceof OperationError &&
      (error.status === 400 ||
        error.status === 403 ||
        error.status === 404 ||
        error.status === 409 ||
        error.status === 503)
    )
      return {
        operation,
        kind: 'operation',
        code: error.code,
        message: error.message,
        status: error.status,
      };
  }
  if (
    (operation === 'execution-attempt' || operation === 'nanohost-first-submission') &&
    error instanceof ExecutionAttemptRefusal
  )
    return {
      operation,
      code: 'attempt_refused',
      message: error.message,
      status: 409,
      ...(error.reason ? { reason: error.reason } : {}),
    };
  if (operation === 'harness-lifecycle' && error instanceof HarnessLifecycleRefusal)
    return {
      operation,
      code: 'harness_refused',
      message: error.message,
      status: 409,
      ...(error.exhaustedBound ? { exhaustedBound: error.exhaustedBound } : {}),
    };
  if (
    (operation === 'workspace-review-decision' || operation === 'workspace-review-finish') &&
    error instanceof WorkspaceReviewDecisionRefusal
  )
    return { operation, code: error.code, ...WORKSPACE_REVIEW_REFUSALS[error.code] };
  if (operation === 'workspace-apply-plan' && error instanceof WorkspaceApplyPlanConflictError)
    return {
      operation,
      code: 'workspace_sync_review_failed',
      message: 'Workspace apply plan replay conflict.',
      status: 404,
    };
  if (
    operation === 'workspace-apply-plan' &&
    error instanceof TypeError &&
    error.message === 'Unsupported retained record format.'
  )
    return { operation, code: 'unsupported_retained_format', message: error.message, status: 409 };
  if (operation === 'worker-storage-binding' && error instanceof WorkerStorageBindingError)
    return { operation, code: error.code, message: error.message, status: 409 };
  if (
    operation === 'transition' &&
    schedulerWork &&
    (error instanceof SyntaxError || error instanceof ZodError)
  )
    return {
      operation,
      kind: 'decoder',
      code: 'invalid_request',
      message: 'The record could not be processed.',
      status: 400,
    };
  if (schedulerWork && error instanceof SchedulerAdmissionTransitionError) {
    const domain = {
      operation,
      kind: 'transition' as const,
      code: error.reason,
      message: error.message,
      status: 400 as const,
    };
    return Buffer.byteLength(JSON.stringify(domain)) <= CONTROL_PRODUCT_LIMITS.metadataBytes
      ? (domain as ControlWorkerDomainRefusal)
      : undefined;
  }
  if (schedulerWork && error instanceof OperationError) {
    for (const kind of ['authority', 'turn'] as const) {
      const parsed = CoreSchedulerRefusalSchema.safeParse({
        operation,
        kind,
        code: error.code,
        message: error.message,
        status: error.status,
      });
      if (parsed.success) return parsed.data;
    }
  }
  if (operation === 'core-sharing' && error instanceof ZodError)
    return {
      operation,
      code: 'invalid_request',
      message: 'The retained record could not be read.',
      status: 400,
    };
  if (
    operation === 'core-sharing' &&
    (error instanceof OperationError || error instanceof IdempotencyKeyConflictError)
  ) {
    const projected = ControlCoreSharingRefusalSchema.safeParse({
      operation,
      code: error.code,
      message: error.message,
      status: error.status,
      ...('details' in error && error.details ? { details: error.details } : {}),
    });
    return projected.success ? projected.data : undefined;
  }
  if (
    operation === 'nanohost-transport' &&
    error instanceof OperationError &&
    isNanoHostTransportAdminRefusal(error.code, error.message, error.status)
  )
    return { operation, code: error.code, message: error.message, status: error.status };
  if (operation === 'vault') return controlVaultRefusal(error);
  if (operation === 'better-auth' && error instanceof BetterAuthNativeError) {
    const refusal = BETTER_AUTH_REFUSALS[error.code];
    return { operation, code: error.code, message: refusal.message, status: refusal.status };
  }
  let domain: ControlWorkerDomainRefusal | undefined;
  if (
    operation === 'admin-recovery' &&
    error instanceof AdminRecoveryError &&
    error.code === 'recovery_required' &&
    error.message === ADMIN_RECOVERY_REQUIRED
  )
    return { operation, code: error.code, message: error.message, status: 409 };

  if (
    operation === 'generative-presentation' &&
    (error instanceof IdempotencyKeyConflictError ||
      (error instanceof KernelCommandError &&
        error.code === 'recovery_required' &&
        [
          'Interrupted presentation publication requires recovery.',
          'Interrupted answer publication requires recovery.',
        ].includes(error.message)))
  )
    return {
      operation,
      code: error instanceof IdempotencyKeyConflictError ? 'idempotency_key_conflict' : error.code,
      message: error.message,
      status: 409,
    };
  if (
    operation === 'observation' &&
    error instanceof OperationError &&
    error.code === OBSERVATION_POSITION_CONFLICT.code &&
    error.message === OBSERVATION_POSITION_CONFLICT.message
  )
    return OBSERVATION_POSITION_CONFLICT;
  if (
    operation === 'provenance' &&
    error instanceof OperationError &&
    error.code === 'conflict' &&
    ['Runtime evidence replay conflict.', 'Runtime provenance replay conflict.'].includes(
      error.message
    )
  )
    return { operation: 'provenance', code: 'conflict', message: error.message, status: 409 };
  if ((operation === 'item' || operation === 'event') && error instanceof ControlItemAppendError)
    return { operation, code: 'conflict', message: error.message, status: 409 };
  if (
    (operation === 'pending' ||
      (['products', 'transition'].includes(operation) &&
        error instanceof PendingRequestCommandError &&
        ['request_executing', 'thread_busy', 'conflict'].includes(error.code))) &&
    (error instanceof PendingRequestCommandError || error instanceof IdempotencyKeyConflictError)
  )
    return {
      operation: operation as 'pending' | 'products' | 'transition',
      code: error.code,
      message: error.message,
      status: error.status,
    };
  // Retained format refusal is a fixed owner message, not an arbitrary TypeError diagnostic.
  if (
    (operation === 'goal' || operation === 'capability') &&
    error instanceof TypeError &&
    error.message === 'Unsupported retained record format.'
  ) {
    domain = {
      operation,
      code: 'unsupported_retained_format',
      message: 'Unsupported retained record format.',
      status: 409,
    };
  } else if (
    operation === 'goal' &&
    (error instanceof GoalCommandError || error instanceof IdempotencyKeyConflictError)
  ) {
    domain = { operation, code: error.code, message: error.message, status: error.status };
  } else if (operation === 'capability' && error instanceof CoreCapabilityRefusal) {
    domain = {
      operation,
      kind: 'ledger',
      code: 'capability_ledger_refused',
      message: error.message,
      status: 409,
    };
  } else if (operation === 'capability') {
    const projected = projectControlCapabilityFailure(error);
    if (projected) domain = { operation, ...projected };
    else if (error instanceof PendingRequestCommandError)
      domain = {
        operation,
        kind: 'pending',
        code: error.code,
        message: error.message,
        status: error.status,
      };
    else if (error instanceof GoalCommandError || error instanceof IdempotencyKeyConflictError)
      domain = { operation, code: error.code, message: error.message, status: error.status };
  } else if (
    operation === 'material' &&
    (error instanceof WorkspaceMaterialError ||
      error instanceof OperationError ||
      error instanceof IdempotencyKeyConflictError)
  ) {
    domain = { operation, code: error.code, message: error.message, status: error.status };
  } else if (
    operation === 'review' &&
    (error instanceof ArtifactReviewError || error instanceof IdempotencyKeyConflictError)
  ) {
    domain = { operation, code: error.code, message: error.message, status: error.status };
  } else if (operation === 'transition') {
    if (error instanceof IdempotencyKeyConflictError)
      domain = { operation, code: error.code, message: error.message, status: error.status };
    else if (
      error instanceof NotebookError &&
      (error.code === 'invalid_request' || error.code === 'recovery_required')
    )
      domain = {
        operation,
        code: error.code,
        message: new NotebookError(error.code).message,
        status: error.code === 'invalid_request' ? 400 : 409,
      };
  }
  return domain && isControlWorkerReply({ ...failure(0, 'precondition'), domain })
    ? domain
    : undefined;
}

const refusalObservation = channel('openkit.control-store.refusal');
/** Passive LOAD observation only; no SQL, paths, bodies or changed refusal semantics. */
function observeRefusal(
  ids: readonly number[],
  origin: 'checkpoint-pressure' | 'sqlite-lock' | 'queue-count',
  databasePending?: number
): void {
  if (refusalObservation.hasSubscribers)
    refusalObservation.publish({
      ids,
      origin,
      scope: 'request',
      at: performance.timeOrigin + performance.now(),
      pending: pendingIds.size,
      databasePending,
    });
}

/** Classifies a native failure without publishing its message, SQL or parameters. */
function failureCode(
  error: unknown,
  request: ControlWorkerRequest | WriteRequest
): ControlWorkerFailureCode {
  if (error instanceof ServerOwnerAdmissionError) {
    switch (error.reason) {
      case 'corrupt':
        return 'integrity';
      case 'full':
        return 'no-space';
      case 'migration-failed':
        return 'migration_failed';
      default:
        return `owner-${error.reason}`;
    }
  }
  if (error instanceof AgentEnvironmentSnapshotPreparationError)
    return 'snapshot-preparation-failed';
  if (
    error instanceof PreconditionError ||
    error instanceof ControlProductPreconditionError ||
    (request.operation === 'nanohost-owner' &&
      request.mutation.kind === 'transport' &&
      error instanceof OperationError &&
      isNanoHostTransportAdminRefusal(error.code, error.message, error.status)) ||
    error instanceof WorkerRawOutputAuthorityError ||
    error instanceof CoreWriteReceiptConflictError ||
    error instanceof HostTenureCheckRefusalError
  )
    return 'precondition';
  const original =
    error !== null && typeof error === 'object' && 'code' in error ? error.code : null;
  if (
    original === 'migration_missing' ||
    original === 'migration_failed' ||
    original === 'migration_unsupported_core' ||
    original === 'migration_unsupported_user' ||
    original === 'migration_unsupported_workspace' ||
    original === 'migration_unsupported_app'
  )
    return original;
  const code = controlStoreDriverFailure(error);
  if (code instanceof ControlStoreBusyError) {
    observeRefusal([request.id], 'checkpoint-pressure');
    return 'busy';
  }
  if (code instanceof ControlStoreNoSpaceError || code === 'ENOSPC' || code === 'SQLITE_FULL')
    return 'no-space';
  if (code === 'SQLITE_NOTADB' || code?.startsWith('SQLITE_CORRUPT')) return 'integrity';
  if (code?.startsWith('SQLITE_CONSTRAINT')) return 'constraint';
  if (code && /^SQLITE_(BUSY|LOCKED)(_|$)/.test(code)) {
    observeRefusal([request.id], 'sqlite-lock');
    return 'busy';
  }
  // Keep the statement owner and numeric Worker locations for operators. Native text can contain row data.
  try {
    reportUnclassifiedWorkerFailure(error, request, code, [
      Database.SqliteError,
      ZodError,
      HarnessLifecycleRefusal,
      NanoHostDesiredObjectsRefusal,
      CoreJournalRefusal,
      TypeError,
      RangeError,
      SyntaxError,
      Error,
    ]);
  } catch {
    // A diagnostic failure cannot change the original refusal.
  }
  return 'sql-failed';
}

/** Accepts only cloneable SQLite scalars, with binary values restored to native buffers. */
function parameter(value: ControlSqlValue): string | number | bigint | Buffer | null {
  if (value instanceof Uint8Array && !(value.buffer instanceof SharedArrayBuffer))
    return Buffer.from(value);
  if (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'bigint' ||
    (typeof value === 'number' && Number.isFinite(value))
  )
    return value;
  throw new ControlProductPreconditionError();
}

/**
 * Executes the whole read/check/write body without a main-thread round trip.
 *
 * Conditions, dependent records and the original request receipt must be in this one program. SQL must bound row work and returned values; get materializes at most one row. No iterator, transaction callback or external wait can escape.
 */
function apply(
  sqlite: Database.Database,
  statements: readonly ControlSqlStatement[]
): ControlSqlResult[] {
  return statements.map((step) => {
    const statement = sqlite.prepare(step.sql).safeIntegers(true);
    const parameters = step.parameters.map(parameter);
    if (step.mode === 'run') {
      const result = statement.run(...parameters);
      if (step.expectChanges !== undefined && result.changes !== step.expectChanges) {
        throw new PreconditionError();
      }
      return { mode: 'run', ...result };
    }
    const row = statement.get(...parameters) as ControlSqlRow | undefined;
    if (
      (step.expectRow === 'present' && row === undefined) ||
      (step.expectRow === 'absent' && row !== undefined)
    ) {
      throw new PreconditionError();
    }
    return { mode: 'get', row: row ?? null };
  });
}

/** Additional root obligations require the exact Core release and native Workspace predecessor fence. */
function requireOriginalWorkspaceTurnOwner(
  db: WorkspaceDb,
  intent: ExecutionJournalIntent,
  launchId: string
): void {
  const { control, carriage, execution } = intent;
  if (
    execution.definitionVersion !== WORKSPACE_WORKER_TURN_EXECUTION_DEFINITION ||
    !['materialize', 'terminal-publication', 'release'].includes(control.kind) ||
    carriage.operation !== `worker.${control.kind}`
  )
    return;
  const existing = db.sqlite
    .prepare(`SELECT step_id AS id FROM control_execution_steps
    WHERE execution_id=? AND json_extract(invocation_json,'$.carriage.operation')=?
    AND json_extract(control_json,'$.attemptId') IS NOT ?`)
    .all(execution.ref.executionId, carriage.operation, control.attemptId) as { id: string }[];
  if (existing.length === 0 && control.kind !== 'materialize') return;
  if (existing.length > 1 || !control.attemptId)
    throw new Error('Workspace successor conflicts with its original obligations.');
  const core = openCoreReadDb(db.dataRoot);
  try {
    const attempt = requireSchedulerExecutionAttempt(core, control.attemptId);
    if (existing.length === 0) {
      if (
        attempt.workspaceId !== db.workspaceId ||
        attempt.turnId !== execution.workId ||
        attempt.launchId !== launchId ||
        !isDeepStrictEqual(control.authorityRefs, [execution.workId, launchId, attempt.attemptId])
      )
        throw new Error('Workspace intent does not name the original Worker launch.');
      return;
    }
    const prior = readReleasedSandboxRefusalPredecessor(core, attempt, attempt.attemptId);
    const steps = db.sqlite
      .prepare(`SELECT step_id AS id FROM control_execution_steps
      WHERE execution_id=? AND json_extract(control_json,'$.attemptId')=?
      AND json_extract(invocation_json,'$.carriage.operation') IN ('worker.terminal-publication','worker.release')`)
      .all(execution.ref.executionId, prior?.attemptId ?? null) as { id: string }[];
    const proofs = steps.map(({ id }) =>
      readExecutionJournalInvocation(db, { execution: execution.ref, stepId: id })
    );
    if (
      !prior ||
      !prior.launchId ||
      !prior.fenceRef ||
      prior.workspaceId !== db.workspaceId ||
      prior.threadId !== attempt.threadId ||
      prior.turnId !== execution.workId ||
      prior.launchId !== launchId ||
      attempt.phase !== 'open' ||
      attempt.turnId !== execution.workId ||
      attempt.workspaceId !== db.workspaceId ||
      !attempt.launchId ||
      attempt.launchId === prior.launchId ||
      !isDeepStrictEqual(control.authorityRefs, [
        execution.workId,
        attempt.launchId,
        attempt.attemptId,
      ]) ||
      !attempt.inputRef ||
      !control.inputRefs.includes(attempt.inputRef) ||
      carriage.bindingRef !== attempt.bindingRef ||
      attempt.bindingRef === prior.bindingRef ||
      proofs.length !== 2 ||
      !proofs.some(
        (proof) => proof.control.kind === 'terminal-publication' && proof.state === 'cancelled'
      ) ||
      !proofs.some((proof) => proof.control.kind === 'release' && proof.state === 'completed') ||
      proofs.some((proof) => !isDeepStrictEqual(proof.control.outputRefs, [prior.fenceRef]))
    )
      throw new Error('Workspace successor lacks the original native release and terminal fence.');
  } finally {
    core.sqlite.close();
  }
}

/** Uses the exact current Core opening for receipt inspection and authority. */
function requireCurrentKernelOpening(owner: OwnedDatabase, openingRequestId: number): CoreDb {
  const db = owner.scopeDb;
  if (db?.scope !== 'core' || owner.openingRequestId !== openingRequestId)
    throw new ControlProductPreconditionError();
  const coreFile = lstatSync(owner.path, { throwIfNoEntry: false });
  if (
    !coreFile?.isFile() ||
    coreFile.nlink !== 1 ||
    `${coreFile.dev}:${coreFile.ino}` !== owner.identity ||
    realpathSync(owner.path) !== owner.path
  )
    throw new ServerOwnerAdmissionError('recovery-required');
  return db;
}

/** The Core decision reads the exact admitted Native placement while holding its own transaction. */
function applyNanoHostEpochKernel(
  owner: OwnedDatabase,
  request: Extract<WriteRequest, { operation: 'nanohost-epoch-kernel' }>
): NanoHostEpochKernelReply {
  const core = requireCurrentKernelOpening(owner, request.openingRequestId);
  const { input } = request;
  if (input.kind === 'inspect')
    return {
      kind: input.kind,
      value:
        input.intent.deploymentId === readDataRootLayoutMarker(core.dataRoot).deploymentId
          ? inspectNanoHostEpochFenceReceipt(core, input.intent, true)
          : { state: 'conflict' },
    };

  return withCurrentPeerRead(
    serverStoragePath(core.dataRoot, 'nanohost'),
    input.ownerIdentity,
    (sqlite) =>
      input.kind === 'reserve'
        ? {
            kind: input.kind,
            value: reserveVaultEpochFenceInDb(core, input.placement, true, (original) =>
              verifyNanoHostRetiringPlacement(sqlite, original)
            ),
          }
        : {
            kind: input.kind,
            value: fenceNanoHostEpochInDb(core, input.intent, true, (original) =>
              verifyNanoHostStagedEpochInvalidation(sqlite, original)
            ),
          }
  );
}

/** Borrows the acknowledged Native and Workspace files for the original deciding Core writer. */
function withNanoHostDecisionPeers<Value>(
  owner: OwnedDatabase,
  request: Extract<
    WriteRequest,
    { operation: 'nanohost-first-submission' | 'nanohost-terminal-release' }
  >,
  apply: (core: CoreDb, nanoHost: Database.Database, workspace: WorkspaceDb) => Value
): Value {
  const core = requireCurrentKernelOpening(owner, request.openingRequestId);
  const { workspaceId } = requireSchedulerExecutionAttempt(core, request.input.attemptId);
  return withCurrentPeerRead(
    serverStoragePath(core.dataRoot, 'nanohost'),
    request.peers.nanoHostIdentity,
    (nanoHost) =>
      withCurrentPeerRead(
        workspaceDbPath(core.dataRoot, workspaceId),
        request.peers.workspaceIdentity,
        (workspace) =>
          apply(core, nanoHost, bindWorkspaceSqlite(workspace, core.dataRoot, workspaceId))
      )
  );
}

/** Borrows an exact query-only file reserved by the acknowledged peer writer. */
function withCurrentPeerRead<Value>(
  path: string,
  ownerIdentity: string,
  read: (sqlite: Database.Database) => Value
): Value {
  const { sqlite, close } = openCurrentPeerRead(path, ownerIdentity);
  try {
    return read(sqlite);
  } finally {
    close();
  }
}

/** Selects a registered original Workspace before its ordinary journal writer opens. */
function readOriginalStopWorkspace(
  core: CoreDb,
  input: Extract<
    ControlCoreJournalInput,
    { kind: 'read-original-stop-workspace' | 'read-original-create-workspace' }
  >
): string {
  const attempt = requireSchedulerExecutionAttempt(core, input.attemptId);
  if (
    attempt.workspaceId !== input.workspaceId ||
    (input.kind === 'read-original-stop-workspace' && attempt.phase !== 'closing') ||
    (input.kind === 'read-original-create-workspace' && attempt.backendId !== 'nanohost')
  )
    throw new ControlProductPreconditionError();
  const { path, ...file } = readActiveWorkspaceFile(core, input.workspaceId);
  return JSON.stringify(file);
}

/** Identifies the admitted file of a currently registered Workspace on the storage worker. */
function readActiveWorkspaceFile(core: CoreDb, workspaceId: string) {
  const lifecycle = readWorkspaceLifecycle(core.sqlite, workspaceId);
  if (
    getWorkspaceRegistryLifecycleFact(core, workspaceId)?.status !== 'active' ||
    lifecycle?.state !== 'active' ||
    lifecycle.generation === null
  )
    throw new ControlProductPreconditionError();
  const generation = lifecycle.generation;
  const path = workspaceGenerationPath(
    join(core.dataRoot, 'workspaces', workspaceId),
    workspaceId,
    generation
  );
  const file = lstatSync(path, { throwIfNoEntry: false });
  if (!file?.isFile() || file.nlink !== 1 || realpathSync(path) !== path)
    throw new ServerOwnerAdmissionError('recovery-required');
  return { workspaceId, generation, path, workspaceIdentity: `${file.dev}:${file.ino}` };
}

/** Keeps one query-only peer connection so a yielding reader can compare its own revisions. */
function openCurrentPeerRead(path: string, ownerIdentity?: string, assertOpening?: () => void) {
  const assertCurrent = () => {
    assertOpening?.();
    const file = lstatSync(path, { throwIfNoEntry: false });
    if (
      !file?.isFile() ||
      file.nlink !== 1 ||
      (ownerIdentity !== undefined && `${file.dev}:${file.ino}` !== ownerIdentity) ||
      realpathSync(path) !== path
    )
      throw new ServerOwnerAdmissionError('recovery-required');
  };
  assertCurrent();
  const sqlite = new Database(path, { readonly: true, fileMustExist: true, timeout: 5 });
  try {
    sqlite.pragma('query_only = ON');
    assertCurrent();
    return { sqlite, assertCurrent, close: () => sqlite.close() };
  } catch (error) {
    sqlite.close();
    throw error;
  }
}

/** Reads the admitted Core and Native owners while the Workspace write holds both. */
function withWorkspaceNanoHostProof<Value>(
  db: WorkspaceDb,
  peers: NanoHostProofPeers,
  apply: (proof: { core: CoreDb; native: Database.Database }) => Value
): Value {
  return withCurrentPeerRead(coreDbPath(db.dataRoot), peers.coreIdentity, (core) =>
    withCurrentPeerRead(
      serverStoragePath(db.dataRoot, 'nanohost'),
      peers.nanoHostIdentity,
      (native) => apply({ core: bindCoreSqlite(core, db.dataRoot), native })
    )
  );
}

/**
 * K8b: the deciding capture write rechecks the final proof that it consumes. It reads the
 * pinned Core and Native files query-only. Their writers are held by the caller through this commit.
 */
function requireNanoHostFinalCommitment(
  dataRoot: string,
  request: Extract<WriteRequest, { operation: 'workspace-capture' }>,
  guard: NonNullable<
    Extract<WriteRequest, { operation: 'workspace-capture' }>['nanoHostFinalGuard']
  >
): void {
  let current: string | undefined;
  try {
    const root = realpathSync(dataRoot);
    current = withCurrentPeerRead(coreDbPath(root), guard.coreIdentity, (core) =>
      core
        .transaction(() =>
          withCurrentPeerRead(
            serverStoragePath(root, 'nanohost'),
            guard.nanoHostIdentity,
            (nanoHost) =>
              nanoHost
                .transaction(() => {
                  const db = bindCoreSqlite(core, root);
                  const { input } = request;
                  const expectedAbsence =
                    guard.commitmentHash === hashNanoHostFinalDecision({ state: 'absent' });
                  const session = expectedAbsence
                    ? getWorkerBackendSession({ sqlite: nanoHost }, guard.attemptId)
                    : null;
                  if (
                    expectedAbsence &&
                    (!session ||
                      !('anchor' in input) ||
                      session.attemptId !== input.anchor.attemptId ||
                      session.backendSessionId !== input.anchor.backendSessionId)
                  )
                    return undefined;
                  const proof = session
                    ? readNanoHostFinalCloseDecision(db, nanoHost, guard.attemptId, session)
                    : inspectAcceptedNanoHostFinalInDb(db, nanoHost, guard.attemptId);
                  const lineage =
                    proof.state === 'settled'
                      ? proof.lineage
                      : proof.state === 'absent'
                        ? session
                        : null;
                  if (
                    !lineage ||
                    lineage.workspaceId !== input.identity.workspaceId ||
                    lineage.threadId !== input.identity.threadId ||
                    lineage.turnId !== input.identity.turnId ||
                    lineage.launchId !== input.identity.launchId ||
                    lineage.packageSnapshotId !== input.identity.packageSnapshotId
                  )
                    return undefined;
                  return hashNanoHostFinalDecision(proof);
                })
                .deferred()
          )
        )
        .deferred()
    );
  } catch {
    current = undefined;
  }
  if (current !== guard.commitmentHash)
    throw new WorkspaceCaptureRecoveryRequired(
      'Workspace capture final proof changed before publication.'
    );
}

/** Reads the matching Core file without changing the selected Native opening. */
function withNanoHostCore<Value>(
  owner: OwnedDatabase,
  identity: string | undefined,
  run: (db: CoreDb) => Value
): Value {
  const dataRoot = owner.serverOwnerDataRoot;
  if (owner.serverOwner !== 'nanohost' || !dataRoot || !identity)
    throw new ServerOwnerAdmissionError('recovery-required');
  const file = lstatSync(owner.path, { throwIfNoEntry: false });
  if (
    !file?.isFile() ||
    file.nlink !== 1 ||
    `${file.dev}:${file.ino}` !== owner.identity ||
    realpathSync(owner.path) !== owner.path
  )
    throw new ServerOwnerAdmissionError('recovery-required');
  return withCurrentPeerRead(coreDbPath(dataRoot), identity, (sqlite) =>
    sqlite.transaction(() => run(bindCoreSqlite(sqlite, dataRoot))).deferred()
  );
}

/** The internal self-check uses the same physical admission checks. */
function withSimulatorCore<Value>(
  owner: OwnedDatabase,
  identity: string | undefined,
  run: (db: CoreDb) => Value
): Value {
  if (process.env.OPENKIT_INTERNAL_SELF_CHECK_EXECUTOR !== '1')
    throw new ServerOwnerAdmissionError('recovery-required');
  return withNanoHostCore(owner, identity, run);
}

/** Selects the exact Core preparation and distinguishes absent lineage from closed authority. */
function requireNanoHostMaterialization(
  coreDb: CoreDb,
  input: Extract<Parameters<typeof applyControlBackendSession>[1], { kind: 'materializing' }>
) {
  const { workspaceId, threadId, turnId } = input.lineage;
  const row = coreDb.sqlite
    .prepare(
      `SELECT attempt_id AS attemptId, phase FROM scheduler_execution_attempts
      WHERE workspace_id=? AND thread_id=? AND turn_id=? AND launch_id=?
        AND input_ref=? AND binding_ref=?
      ORDER BY (phase = 'open') DESC LIMIT 1`
    )
    .get(
      workspaceId,
      threadId,
      turnId,
      input.identity.launchId,
      input.identity.packageSnapshotId,
      input.sandboxBindingRef
    ) as { attemptId: string; phase: string } | undefined;
  if (!row)
    throw new BackendSessionRefusal(
      'execution attempt binding does not match worker backend session lineage.'
    );
  if (row.phase !== 'open')
    throw new BackendSessionRefusal(
      'execution attempt is not live for worker backend materialization.'
    );
  return { coreDb, attempt: requireSchedulerExecutionAttempt(coreDb, row.attemptId) };
}

/** Resolves only the granted submission retained by the current Core attempt owner. */
function requireNanoHostRecoveryLease(core: CoreDb, attemptId: string) {
  const attempt = requireSchedulerExecutionAttempt(core, attemptId);
  const { operationId, inputRef, bindingRef, launchId } = attempt;
  const grant =
    operationId &&
    readKernelSchedulerGrantInDb(
      core,
      { owner: { kind: 'server' }, executionId: attempt.attemptId },
      operationId
    );
  if (!grant || !grant.deadline || !inputRef || !bindingRef || !launchId)
    throw new ServerOwnerAdmissionError('recovery-required');
  return { grant, attempt: { ...attempt, launchId, inputRef, bindingRef } };
}

/** Decides a recovery close only for the exact observation pinned by the Native opening. */
function applyNanoHostRecoveryClose(
  owner: OwnedDatabase,
  request: Extract<WriteRequest, { operation: 'execution-attempt' }>
) {
  const captured = request.nanoHostRecoveryClose;
  if (!captured || request.input.kind !== 'closing') throw new ControlProductPreconditionError();
  const core = requireCurrentKernelOpening(owner, captured.coreOpeningRequestId);
  const input = request.input;
  const lease = requireNanoHostRecoveryLease(core, input.attemptId);
  const { attempt } = lease;
  return withCurrentPeerRead(
    serverStoragePath(core.dataRoot, 'nanohost'),
    captured.ownerIdentity,
    (sqlite) =>
      sqlite.transaction(() => {
        const { session, proof } = readNanoHostRecoveryLease(sqlite, lease);
        if (hashNanoHostRecoveryObservation({ lease, session, proof }) !== captured.observationHash)
          throw new ServerOwnerAdmissionError('recovery-required');
        // K8b: consume the exact final commitment at close. Native cleanup makes its own
        // first-effect decision because a close ACK can preserve cancellation eligibility.
        if (captured.finalHash !== undefined) {
          const final = readWorkerFinalEvidenceOrNull(
            readNanoHostFinalCloseDecision,
            core,
            sqlite,
            input.attemptId,
            session
          );
          if (
            !final ||
            (final.state === 'native-only' &&
              (input.observedAt === undefined || input.observedAt < lease.grant.deadline)) ||
            hashNanoHostFinalDecision(final) !== captured.finalHash
          )
            throw new ServerOwnerAdmissionError('recovery-required');
        }
        if (
          attempt.phase !== 'open' &&
          attempt.terminalCause === input.cause &&
          (input.outcomeRef === undefined || attempt.outcomeRef === input.outcomeRef)
        )
          return attempt;
        if (attempt.phase !== captured.expectedPhase || attempt.phase === 'closed')
          throw new ServerOwnerAdmissionError('recovery-required');
        return applyControlExecutionAttempt(core, input);
      })()
  );
}

/** Reads a Server draft only from the physical file admitted by the owner worker. */
function applyServerWorkKernel(
  owner: OwnedDatabase,
  request: Extract<WriteRequest, { operation: 'server-work-kernel' }>
): ServerWorkKernelReply {
  const db = requireCurrentKernelOpening(owner, request.openingRequestId);
  const { input } = request;
  if (input.kind === 'inspect') {
    const currentDeployment = readDataRootLayoutMarker(db.dataRoot).deploymentId;
    return {
      kind: input.kind,
      value:
        input.intent.deploymentId === currentDeployment
          ? inspectServerWorkReceipt(db, input.intent, true)
          : { state: 'conflict' },
    };
  }

  const path = serverStoragePath(db.dataRoot, 'server-work');
  const assertCurrentOwner = () => {
    const file = lstatSync(path, { throwIfNoEntry: false });
    if (
      !file?.isFile() ||
      file.nlink !== 1 ||
      `${file.dev}:${file.ino}` !== input.ownerIdentity ||
      realpathSync(path) !== path
    )
      throw new ServerOwnerAdmissionError('recovery-required');
  };
  assertCurrentOwner();
  const sqlite = new Database(path, { readonly: true, fileMustExist: true, timeout: 5 });
  try {
    sqlite.pragma('query_only = ON');
    assertCurrentOwner();
    let staged: ReturnType<typeof readStagedServerWork> | undefined;
    return {
      kind: input.kind,
      value: decideServerWorkInDb(
        db,
        input.intent,
        true,
        (requestId) => {
          staged = readStagedServerWork(sqlite, requestId);
          return staged;
        },
        (intent) => {
          if (!staged) return { state: 'unknown' };
          return verifyServerWorkDecision(
            db,
            sqlite,
            intent,
            staged.payload,
            owner.runtimePolicy?.state === 'active',
            CONTROL_RECEIPT_WRITERS
          );
        }
      ),
    };
  } finally {
    sqlite.close();
  }
}

/** Resolves the original admitted Communication file while the Core transaction owns the receipt. */
function applyCommunicationKernel(
  owner: OwnedDatabase,
  request: Extract<WriteRequest, { operation: 'communication-kernel' }>
): CommunicationKernelReply {
  const db = owner.scopeDb;
  if (db?.scope !== 'core' || owner.openingRequestId !== request.openingRequestId)
    throw new ControlProductPreconditionError();

  const { input } = request;
  const key =
    'envelope' in input
      ? input.envelope
      : 'origin' in input
        ? input.origin.envelope
        : 'key' in input
          ? input.key
          : input.intent;
  if (key.deploymentId !== readDataRootLayoutMarker(db.dataRoot).deploymentId)
    throw new ControlProductPreconditionError();

  const path = serverStoragePath(db.dataRoot, 'communication');
  const isCurrent = () => {
    const file = lstatSync(path, { throwIfNoEntry: false });
    return (
      file?.isFile() &&
      file.nlink === 1 &&
      `${file.dev}:${file.ino}` === request.communicationIdentity &&
      realpathSync(path) === path
    );
  };
  if (!isCurrent()) throw new ServerOwnerAdmissionError('recovery-required');

  const communication = new Database(path, { readonly: true, fileMustExist: true, timeout: 5 });
  try {
    communication.pragma('query_only = ON');
    if (!isCurrent()) throw new ServerOwnerAdmissionError('recovery-required');
    switch (input.kind) {
      case 'inspect':
        return { kind: input.kind, value: inspectChannelInboundReceipt(db, input.key, true) };
      case 'inspect-audit':
        return { kind: input.kind, value: inspectPairingAuditReceipt(db, input.intent, true) };
      case 'reserve': {
        const existing = inspectChannelInboundReceipt(db, input.envelope, true);
        if (
          existing.state === 'absent' &&
          !readChannelInboundProof(communication, input.envelope, null)
        )
          return { kind: input.kind, value: { state: 'unknown' } };
        return { kind: input.kind, value: reserveChannelInboundInDb(db, input.envelope, true) };
      }
      case 'bind': {
        const proof = readChannelInboundProof(communication, input.origin.envelope, input.origin);
        if (!proof?.inputHash || proof.refusalCode)
          return { kind: input.kind, value: { state: 'unknown' } };
        return { kind: input.kind, value: bindChannelInboundOriginInDb(db, input.origin, true) };
      }
      case 'settle':
        return {
          kind: input.kind,
          value: settleChannelInboundInDb(db, input.envelope, input.outcome, true, (origin) => {
            const proof = readChannelInboundProof(communication, origin.envelope, origin);
            if (!proof?.inputHash || proof.refusalCode) return null;
            const workspace = openAdmittedWorkspaceReadDb(db.dataRoot, origin.workspaceId);
            try {
              return inspectPendingDecision(
                workspace,
                origin,
                new Date().toISOString(),
                proof.inputHash
              );
            } finally {
              workspace.sqlite.close();
            }
          }),
        };
      case 'relay-audit': {
        const original = readPendingPairingAuditInDb(communication);
        if (
          !isDeepStrictEqual(original?.relay, input.intent) ||
          !isDeepStrictEqual(original?.audit, input.event)
        )
          return { kind: input.kind, value: { state: 'unknown' } };
        return {
          kind: input.kind,
          value: relayPairingAuditInDb(db, input.intent, input.event, true),
        };
      }
    }
  } finally {
    communication.close();
  }
}

/** Finishes the exact Core order inside the Native writer. The parent alone is not proof. */
function applySandboxReleaseRefusalDrain(
  owner: { readonly sqlite: Database.Database },
  core: CoreDb,
  executionId: string
): void {
  assertControlProductWriter(owner.sqlite);
  owner.sqlite
    .transaction(() => {
      const refuse = (): never => {
        throw new ControlProductPreconditionError();
      };
      const order = readSandboxReleaseRefusalOrder(core, executionId) ?? refuse();
      const target = getNanoHostRuntimeTarget(owner, order.targetId);
      if (
        !target?.ready ||
        !target.predecessorFenced ||
        !target.freshEmpty ||
        target.physicalEpoch !== order.physicalEpoch
      )
        refuse();
      const parent = owner.sqlite.prepare(`SELECT lifecycle_state AS lifecycle,
      health_state AS health, drain_state AS drain, cleanup_state AS cleanup
      FROM sandbox_runtime_records WHERE sandbox_runtime_id=? AND sandbox_binding_ref=?
        AND runtime_target_id=? AND origin_physical_epoch=?`);
      const read = () =>
        parent.get(order.runtimeId, order.bindingRef, order.targetId, order.physicalEpoch) as
          | { lifecycle: string; health: string; drain: string; cleanup: string }
          | undefined;
      const resident = read();
      if (
        !resident ||
        resident.lifecycle !== 'open' ||
        resident.health !== 'ready' ||
        resident.cleanup !== 'clean'
      )
        refuse();
      const incomplete = () =>
        owner.sqlite
          .prepare(`SELECT 1 FROM harness_instance_records
      WHERE sandbox_runtime_id=? AND (lifecycle_state <> 'failed' OR drain_state <> 'draining')
      LIMIT 1`)
          .get(order.runtimeId) !== undefined;
      if (resident?.drain === 'draining' && !incomplete()) return;
      drainNanoHostSandboxAdmission(owner, {
        sandboxBindingRef: order.bindingRef,
        originPhysicalEpoch: order.physicalEpoch,
      });
      if (read()?.drain !== 'draining' || incomplete()) refuse();
    })
    .immediate();
}

/** Applies one local owner tuple. Host history survives until lawful target deletion. */
function applyNanoHostOwnerMutation(
  owner: OwnedDatabase,
  openingRequestId: number,
  mutation: NanoHostOwnerMutation
): NanoHostOwnerMutationResult {
  const file = lstatSync(owner.path, { throwIfNoEntry: false });
  if (
    owner.openingRequestId !== openingRequestId ||
    !file?.isFile() ||
    file.nlink !== 1 ||
    `${file.dev}:${file.ino}` !== owner.identity ||
    realpathSync(owner.path) !== owner.path
  )
    throw new ServerOwnerAdmissionError('recovery-required');

  const { sqlite } = owner;
  switch (mutation.kind) {
    case 'transport': {
      const input = mutation.input;
      if (input.kind === 'lifecycle-audit' || input.kind === 'decommission-audit')
        throw new ControlProductPreconditionError();
      if (mutation.coreIdentity !== undefined) {
        if (!('actor' in input) || !input.actor) throw new ControlProductPreconditionError();
        return {
          kind: mutation.kind,
          value: withNanoHostCore(
            owner,
            mutation.coreIdentity,
            applyNanoHostTransportMutation.bind(undefined, sqlite, input)
          ),
        };
      }
      if ('actor' in input && input.actor !== undefined)
        throw new ControlProductPreconditionError();
      return { kind: mutation.kind, value: applyNanoHostTransportMutation(sqlite, input) };
    }
    case 'runtime-target':
      return {
        kind: mutation.kind,
        value: applyNanoHostRuntimeTargetMutation(sqlite, mutation.input, CONTROL_RECEIPT_WRITERS),
      };
    case 'runtime-target-close': {
      const prepared = prepareNanoHostRuntimeTargetTransition(
        sqlite,
        {
          kind: 'close',
          targetId: mutation.targetId,
          closedGeneration: mutation.closedGeneration,
          authoritativeGeneration: mutation.authoritativeGeneration,
          observedAt: new Date().toISOString(),
        },
        mutation.occurrenceId
      );
      return {
        kind: mutation.kind,
        value: applyNanoHostRuntimeTargetMutation(sqlite, prepared, CONTROL_RECEIPT_WRITERS),
      };
    }
    case 'begin-retirement':
      beginNanoHostEpochRetirement(sqlite, mutation.input);
      return { kind: mutation.kind, value: null };
    case 'stage-invalidation':
      stageNanoHostEpochInvalidation(sqlite, mutation.input);
      return { kind: mutation.kind, value: null };
    case 'settle-invalidation':
      settleNanoHostEpochInvalidation(sqlite, mutation.input, mutation.coveredPlacement);
      return { kind: mutation.kind, value: null };
    case 'harness-lifecycle': {
      if (
        mutation.input.kind === 'runtime.create' ||
        mutation.input.kind === 'session-binding.open'
      )
        throw new ControlProductPreconditionError();
      const value = applyControlHarnessLifecycle({ sqlite }, mutation.input);
      if (
        mutation.input.kind === 'sandbox.remove-by-binding' ||
        mutation.input.kind === 'sandbox.remove-for-harness'
      ) {
        return { kind: mutation.kind, value: 'incomplete' };
      }
      if (mutation.input.kind === 'sandbox.reserve-delete-repeat') {
        if (
          typeof value !== 'string' ||
          value === 'settled' ||
          value === 'replayed' ||
          value === 'released' ||
          value === 'incomplete'
        ) {
          throw new ControlProductPreconditionError();
        }
        return { kind: mutation.kind, value };
      }
      if (value !== null) throw new ControlProductPreconditionError();
      return { kind: mutation.kind, value };
    }
    case 'task-ingress-close':
    case 'harness-turn-lifecycle':
      return withNanoHostCore(owner, mutation.coreIdentity, (coreDb) => {
        if (mutation.kind === 'task-ingress-close') {
          const input = mutation.input;
          if (
            readWorkspaceLifecycle(coreDb.sqlite, input.workspaceId)?.generation !==
            input.dbGeneration
          )
            throw new ControlProductPreconditionError();
          if (readTaskIngressProof(sqlite, input)) return { kind: mutation.kind, value: null };
          // This explicit close command, not the poll/result path, rechecks the original Workspace stop.
          return withCurrentPeerRead(
            workspaceDbPath(coreDb.dataRoot, input.workspaceId),
            mutation.workspaceIdentity,
            (workspace) => {
              workLifecycleOwner.requireTaskStop(workspace, input);
              sealTaskParticipantIngress(
                sqlite,
                { ...input, timestamp: new Date().toISOString() },
                (turnId, reservedRevision) =>
                  workLifecycleOwner.originalTaskTurnNeverStarted(
                    workspace,
                    input,
                    turnId,
                    reservedRevision
                  )
              );
              return { kind: mutation.kind, value: null };
            }
          );
        }
        const input = mutation.input;
        if (input.kind === 'sandbox.retire-unused-turn') {
          const attempt = requireSchedulerExecutionAttempt(coreDb, input.attemptId);
          const retirableAttempt =
            (attempt.phase === 'closing' &&
              (attempt.terminalCause === 'restart-interrupted' ||
                attempt.terminalCause === 'execution-failed')) ||
            (attempt.phase === 'closed' &&
              attempt.operationId === null &&
              attempt.terminalCause === 'turn-start-failed');
          if (attempt.backendId !== 'nanohost' || !retirableAttempt || attempt.deadline !== null)
            throw new ControlProductPreconditionError();
          const file = readActiveWorkspaceFile(coreDb, attempt.workspaceId);
          if (mutation.workspaceIdentity !== file.workspaceIdentity)
            throw new ControlProductPreconditionError();
          const retired = withCurrentPeerRead(file.path, file.workspaceIdentity, (workspace) =>
            workspace
              .transaction(() =>
                retireUnusedSandboxTurnReservation(
                  sqlite,
                  { ...attempt, dbGeneration: file.generation, timestamp: input.timestamp },
                  (reservation) =>
                    workLifecycleOwner.wasSandboxTurnNeverAdmitted(
                      workspace,
                      attempt.turnId,
                      attempt.threadId,
                      reservation.expectedTurnRevision
                    ) &&
                    // Closing fences new grants. Check the original before recording the BIND release.
                    (reservation.kind === 'join' ||
                      !hasExecutionRoot(coreDb.sqlite, attempt.attemptId))
                )
              )
              .deferred()
          );
          return { kind: mutation.kind, value: retired ? 'settled' : 'incomplete' };
        }
        if (
          input.kind === 'sandbox.remove-by-binding' ||
          input.kind === 'sandbox.remove-for-harness'
        ) {
          const workspaceId =
            input.proof?.workspaceCleanupReceipts[0]?.receipt.step.execution.owner.workspaceId;
          if (!mutation.workspaceIdentity || !workspaceId)
            return { kind: mutation.kind, value: 'incomplete' };
          const value = withCurrentPeerRead(
            workspaceDbPath(coreDb.dataRoot, workspaceId),
            mutation.workspaceIdentity,
            (peer) =>
              peer
                .transaction(() =>
                  applyControlHarnessLifecycle({ sqlite }, input, {
                    coreDb,
                    releaseWorkspace: bindWorkspaceSqlite(peer, coreDb.dataRoot, workspaceId),
                    readReleaseHostProof: (sessions, proof) =>
                      applyOriginalNanoHostRetirement(
                        coreDb,
                        { sqlite },
                        {
                          kind: 'sandbox.read-held-release',
                          workspace: bindWorkspaceSqlite(peer, coreDb.dataRoot, workspaceId),
                          sessions,
                          proof,
                        },
                        PARTICIPANT_OWNER
                      ) ?? false,
                  })
                )
                .deferred()
          );
          if (value !== 'released' && value !== 'incomplete')
            throw new ControlProductPreconditionError();
          return { kind: mutation.kind, value };
        }
        if (
          input.kind === 'sandbox.seal-stopped-ingress' ||
          input.kind === 'worker-retirement.cover' ||
          input.kind === 'sandbox.dispose-idle-members'
        ) {
          applyOriginalNanoHostRetirement(coreDb, { sqlite }, input, PARTICIPANT_OWNER);
          return { kind: mutation.kind, value: null };
        }
        if (input.kind === 'operation.queue' && input.runAdmission?.phase === 'publish') {
          const { original } = input.runAdmission;
          const workspace = readActiveWorkspaceFile(coreDb, original.workspaceId);
          requireSchedulerExecutionAttempt(coreDb, original.attemptId, 'runtime.launch');
          const proof = readSandboxTurnAdmission(sqlite, original);
          if (
            mutation.workspaceIdentity !== workspace.workspaceIdentity ||
            original.dbGeneration !== workspace.generation ||
            !proof
          )
            throw new ControlProductPreconditionError();
          const value = withCurrentPeerRead(workspace.path, workspace.workspaceIdentity, (peer) =>
            peer
              .transaction(() => {
                workLifecycleOwner.assertSandboxTurnRunning(peer, original, proof.participantId);
                return applyControlHarnessLifecycle({ sqlite }, input, { coreDb });
              })
              .deferred()
          );
          if (value === undefined) throw new ControlProductPreconditionError();
          return { kind: mutation.kind, value };
        }
        const value = applyControlHarnessLifecycle({ sqlite }, input, { coreDb });
        if (value === undefined) throw new ControlProductPreconditionError();
        return { kind: mutation.kind, value };
      });
    case 'sandbox-release-refusal-drain':
      return withNanoHostCore(owner, mutation.coreIdentity, (coreDb) => {
        applySandboxReleaseRefusalDrain({ sqlite }, coreDb, mutation.executionId);
        return { kind: mutation.kind, value: null };
      });
    case 'sandbox-release-refusal-detach':
      return withNanoHostCore(owner, mutation.coreIdentity, (core) => {
        const workspaceId = mutation.input.workspaceFence.workspaceId;
        return withCurrentPeerRead(
          workspaceDbPath(core.dataRoot, workspaceId),
          mutation.workspaceIdentity,
          (workspace) => {
            detachSandboxReleaseRefusalInDb(
              core,
              sqlite,
              bindWorkspaceSqlite(workspace, core.dataRoot, workspaceId),
              mutation.input,
              mutation.attachment,
              PARTICIPANT_OWNER
            );
            return { kind: mutation.kind, value: null };
          }
        );
      });
    case 'undelivered-refusal-successor':
      return withNanoHostCore(owner, mutation.coreIdentity, (core) => {
        const { workspaceId } = mutation.input;
        return withCurrentPeerRead(
          workspaceDbPath(core.dataRoot, workspaceId),
          mutation.workspaceIdentity,
          (workspace) => {
            applyUndeliveredRefusalSuccessorInDb(
              core,
              sqlite,
              bindWorkspaceSqlite(workspace, core.dataRoot, workspaceId),
              mutation.input,
              PARTICIPANT_OWNER
            );
            return { kind: mutation.kind, value: null };
          }
        );
      });
    case 'harness-idle-sandbox':
      return withNanoHostCore(owner, mutation.coreIdentity, (coreDb) => {
        const value = applyControlHarnessLifecycle({ sqlite }, mutation.input, {
          coreDb,
          idleSandbox: {
            target: mutation.authority.target,
            ...(mutation.authority.rollback ? { rollback: mutation.authority.rollback } : {}),
          },
        });
        if (value !== null) throw new ControlProductPreconditionError();
        return { kind: mutation.kind, value };
      });
    case 'worker-image':
      if (mutation.input.kind !== 'environment') {
        throw new ControlProductPreconditionError();
      }
      return {
        kind: mutation.kind,
        value: applyControlWorkerImage({ sqlite }, mutation.input),
      };
    case 'prepared-image-result': {
      const { settlement, target, acquisitionDecisionDigest } = mutation.input;
      // WB3 / DB14 / UB8: Native prepared-image receipt requires a matching committed Core handoff
      // (including original execution identity when present) for `(target.targetId, settlement.requestId)`.
      if (
        owner.serverOwnerDataRoot &&
        !isCoreCommittedImageHandoffValid(
          openCurrentPeerRead,
          owner.serverOwnerDataRoot,
          target.targetId,
          settlement
        )
      ) {
        throw new ControlProductPreconditionError();
      }
      settleAdmittedWorkerImageInTransaction(
        { sqlite },
        {
          settlement,
          target,
          ...(acquisitionDecisionDigest === undefined ? {} : { acquisitionDecisionDigest }),
        }
      );
      return { kind: mutation.kind, value: null };
    }
    case 'backend-session': {
      const input = mutation.input;
      if (
        (input.kind === 'transition' && input.toState === 'cleaned') ||
        input.kind === 'handoff'
      ) {
        return withNanoHostCore(owner, mutation.coreIdentity, (core) => {
          if (input.kind === 'transition') {
            refuseOrdinaryLinkedBackendFinish(core, input.attemptId);
          } else {
            const session = getWorkerBackendSession({ sqlite }, input.attemptId);
            if (
              !session ||
              session.workspaceId.length === 0 ||
              session.launchId.length === 0 ||
              session.packageSnapshotId.length === 0
            ) {
              throw new ControlProductPreconditionError();
            }
            let workspace: ReturnType<typeof openAdmittedWorkspaceReadDb> | undefined;
            try {
              workspace = openAdmittedWorkspaceReadDb(core.dataRoot, session.workspaceId);
              const record = findNamedAgentEnvironmentPackageSnapshot(
                workspace,
                session.workspaceId,
                session.launchId,
                session.packageSnapshotId
              );
              const pkg = record?.snapshot;
              if (
                !pkg ||
                pkg.scope.turnId !== session.turnId ||
                pkg.scope.threadId !== session.threadId
              ) {
                throw new ServerOwnerAdmissionError('recovery-required');
              }
              requireCompleteBackendWorkspaceHandleHandoff(workspace, pkg, {
                backendKind: session.backendKind,
                backendVersion: session.backendVersion,
                workerSessionId: session.backendSessionId,
              });
            } catch (error) {
              if (error instanceof ServerOwnerAdmissionError) throw error;
              throw new ServerOwnerAdmissionError('recovery-required');
            } finally {
              workspace?.sqlite.close();
            }
          }
          return { kind: mutation.kind, value: applyControlBackendSession({ sqlite }, input) };
        });
      }
      return {
        kind: mutation.kind,
        value: applyControlBackendSession({ sqlite }, mutation.input),
      };
    }
    case 'backend-session-materialize':
      return withNanoHostCore(owner, mutation.coreIdentity, (core) => ({
        kind: mutation.kind,
        value: applyControlBackendSession(
          { sqlite },
          mutation.input,
          requireNanoHostMaterialization(core, mutation.input)
        ),
      }));
    case 'recovery-classification': {
      const input = mutation.input;
      if (serverStoragePath(input.dataRoot, 'nanohost') !== owner.path)
        throw new ServerOwnerAdmissionError('recovery-required');
      return withCurrentPeerRead(coreDbPath(input.dataRoot), input.coreIdentity, (coreSqlite) =>
        coreSqlite.transaction(() => {
          const core = bindCoreSqlite(coreSqlite, input.dataRoot);
          if (input.classification.kind === 'finish-cleanup')
            refuseOrdinaryLinkedBackendFinish(core, input.attemptId);
          const lease = requireNanoHostRecoveryLease(core, input.attemptId);
          const { session, proof } = readNanoHostRecoveryLease(sqlite, lease);
          if (
            lease.attempt.phase !== input.expectedPhase ||
            hashNanoHostRecoveryObservation({ lease, session, proof }) !== input.observationHash
          )
            throw new ServerOwnerAdmissionError('recovery-required');
          const classification = input.classification;
          const expected = {
            lease,
            expectedSession: input.expectedSession,
            expectedRecovery: input.expectedRecovery,
            observedAt: input.observedAt,
          };
          const verifyPlacement = (session: typeof input.expectedSession) =>
            verifyNanoHostCleanupSubmitPlacement(core, sqlite, lease, session);
          const apply = (workspace?: WorkspaceDb) => {
            const closeResult =
              classification.kind === 'transition' &&
              classification.toState === 'physical-cleaned' &&
              classification.cleanupResult?.kind === 'harness-close'
                ? classification.cleanupResult
                : undefined;
            const close =
              closeResult && classification.kind === 'transition' && workspace
                ? readNanoHostRecoveredHarnessClose(
                    core,
                    { sqlite },
                    workspace,
                    lease,
                    classification.target,
                    proof.cleanupUnknownAt
                  )
                : null;
            const value = applyNanoHostRecoveryMutation(
              sqlite,
              { ...classification, ...expected },
              verifyPlacement,
              {
                verifyHarnessClose: () =>
                  !!close &&
                  close.operationId === closeResult?.operationId &&
                  close.sequence === closeResult.sequence &&
                  (!close.absence ||
                    !getWorkerStorageBindingForSandbox(
                      { sqlite },
                      {
                        sandboxBindingRef: session.sandboxBindingRef,
                      }
                    )),
                readIdleDelete: (session) => {
                  const creator = readNanoHostCreatorForSession({ sqlite }, session);
                  return creator && readConsumedIdleDelete(core, session, creator);
                },
                readRetirementCover: (acknowledgement) => {
                  if (!workspace || !sqlite.inTransaction) return null;
                  const covered = readOriginalWorkerRetirementCover(
                    { sqlite },
                    workspace,
                    lease.attempt
                  );
                  if (!covered || !isDeepStrictEqual(covered.acknowledgement, acknowledgement))
                    return null;
                  const { stop, observer } = covered.proof;
                  if (
                    stop.proofKind === 'exact' &&
                    (proof.cleanupOccurrence?.deleteRequestId !== stop.requestId ||
                      proof.cleanupOccurrence.physicalEpoch !== stop.originPhysicalEpoch ||
                      proof.cleanupOccurrence.connectionGeneration !==
                        observer.connectionGeneration)
                  )
                    return null;
                  return {
                    connectionGeneration: observer.connectionGeneration,
                    physicalEpoch: stop.observingPhysicalEpoch,
                  };
                },
                verifyWorkspaceCleanup: (proof, exactSession) =>
                  workspace !== undefined &&
                  matchesNanoHostCleanupInspection(workspace, proof, exactSession, 'completed'),
              }
            );
            if (close?.absence)
              removeNanoHostSandboxRuntimeByBinding(
                { sqlite },
                session.sandboxBindingRef,
                PARTICIPANT_OWNER
              );
            return value;
          };
          const workspaceId = lease.attempt.workspaceId;
          return {
            kind: mutation.kind,
            value: input.workspaceIdentity
              ? withCurrentPeerRead(
                  workspaceDbPath(core.dataRoot, workspaceId),
                  input.workspaceIdentity,
                  (peer) =>
                    peer
                      .transaction(() =>
                        apply(bindWorkspaceSqlite(peer, core.dataRoot, workspaceId))
                      )
                      .deferred()
                )
              : apply(),
          };
        })()
      );
    }
    case 'cleanup-only-classification': {
      const input = mutation.input;
      return withNanoHostCore(owner, input.coreIdentity, (core) => {
        if (core.dataRoot !== input.dataRoot) throw new ControlProductPreconditionError();
        const attempt = requireSchedulerExecutionAttempt(core, input.attemptId);
        if (
          (input.classification.kind === 'retire-unused') !==
          (attempt.terminalCause === 'restart-before-effects')
        )
          throw new ControlProductPreconditionError();
        const coordinates = readNanoHostCleanupOnly(sqlite, attempt);
        if (!coordinates || commandInputHash({ attempt, ...coordinates }) !== input.observationHash)
          throw new ControlProductPreconditionError();
        const { session } = coordinates;
        const admission = requireSchedulerExecutionAttemptAdmissionContext(core, attempt.attemptId);
        const grant = readRetainedNanoHostSubmission(core, attempt.attemptId);
        if (
          admission.status !== 'admitted' ||
          (input.unenqueued &&
            (input.readyBinding ||
              input.unenqueued.requestId !== (admission.requestId ?? null) ||
              String(input.unenqueued.connectionGeneration) !== grant?.lease.grant.generation)) ||
          (attempt.deadline === null
            ? hasExecutionRoot(core.sqlite, attempt.attemptId)
            : !grant ||
              !verifyNanoHostCleanupSubmitPlacement(core, sqlite, grant.lease, session)) ||
          core.sqlite
            .prepare(`SELECT 1 FROM scheduler_execution_attempts
            WHERE attempt_id<>? AND phase<>'closed' AND
              (turn_id=? OR launch_id=? OR binding_ref=?) LIMIT 1`)
            .get(attempt.attemptId, attempt.turnId, attempt.launchId, attempt.bindingRef)
        )
          throw new ControlProductPreconditionError();
        return withCurrentPeerRead(
          workspaceDbPath(core.dataRoot, attempt.workspaceId),
          input.workspaceIdentity,
          (peer) =>
            peer
              .transaction(() => {
                const workspace = bindWorkspaceSqlite(peer, core.dataRoot, attempt.workspaceId);
                const pkg = findNamedAgentEnvironmentPackageSnapshot(
                  workspace,
                  attempt.workspaceId,
                  session.launchId,
                  session.packageSnapshotId
                );
                if (
                  !pkg ||
                  pkg.snapshot.scope.turnId !== attempt.turnId ||
                  pkg.snapshot.scope.threadId !== attempt.threadId ||
                  pkg.snapshot.scope.requestId !== (admission.requestId ?? null) ||
                  pkg.snapshot.agent.agentId !== admission.requestedAgentId ||
                  !isDeepStrictEqual(pkg.snapshot.scope.triggerActor, admission.triggerActor)
                )
                  throw new ControlProductPreconditionError();
                if (
                  input.classification.kind === 'retire-unused' &&
                  (input.readyBinding ||
                    input.unenqueued ||
                    !readRestartUnusedNanoHostPreparation(
                      core,
                      sqlite,
                      workspace,
                      pkg.snapshot,
                      attempt
                    ))
                )
                  throw new ControlProductPreconditionError();
                const readyBindingProof = input.unenqueued
                  ? readUnenqueuedNanoHostCleanup(
                      sqlite,
                      attempt,
                      coordinates,
                      input.target,
                      input.unenqueued
                    )
                  : input.readyBinding === true
                    ? readNanoHostReadyBindingCleanup(
                        core,
                        sqlite,
                        workspace,
                        pkg.snapshot,
                        attempt,
                        coordinates,
                        input.target
                      )
                    : undefined;
                if ((input.readyBinding || input.unenqueued) && !readyBindingProof)
                  throw new ControlProductPreconditionError();
                const completeHandoffBeforeSubmit =
                  input.classification.kind === 'claim' &&
                  !readyBindingProof &&
                  session.workspaceHandoffState === 'complete' &&
                  attempt.phase === 'closing' &&
                  attempt.operationId !== null &&
                  attempt.deadline === null &&
                  !grant;
                const handoffCleanup = completeHandoffBeforeSubmit
                  ? attempt.terminalCause === 'authority-revoked' &&
                    attempt.disposition === 'accepted'
                    ? 'revoked-before-submit'
                    : attempt.terminalCause === 'restart-native-recovery'
                      ? 'restart-before-submit'
                      : undefined
                  : undefined;
                if (handoffCleanup) {
                  try {
                    requireCompleteBackendWorkspaceHandleHandoff(workspace, pkg.snapshot, {
                      backendKind: session.backendKind,
                      backendVersion: session.backendVersion,
                      workerSessionId: session.backendSessionId,
                    });
                  } catch {
                    throw new ControlProductPreconditionError();
                  }
                }
                if (
                  !readyBindingProof &&
                  attempt.operationId !== null &&
                  attempt.deadline === null
                ) {
                  const occurrence = readNanoHostPreparationOccurrence(
                    workspace,
                    sqlite,
                    pkg.snapshot,
                    attempt,
                    session,
                    input.target,
                    coordinates,
                    handoffCleanup ?? 'current'
                  );
                  if (
                    !occurrence ||
                    (occurrence === 'image'
                      ? input.classification.kind === 'image'
                        ? readNanoHostInitialImageDecision(
                            workspace,
                            pkg.snapshot,
                            attempt,
                            session,
                            input.target,
                            input.observedAt
                          ) !== input.classification.decision
                        : input.classification.kind !== 'finish' ||
                          !coordinates.proof?.imageDecision
                      : occurrence === 'create-failed'
                        ? input.classification.kind !== 'create-failed' &&
                          input.classification.kind !== 'finish'
                        : input.classification.kind === 'image' ||
                          input.classification.kind === 'create-failed')
                  )
                    throw new ControlProductPreconditionError();
                }
                if (
                  input.classification.kind === 'finish' &&
                  !listWorkspaceRuntimeEvidence(workspace, attempt.workspaceId).some(
                    (evidence) =>
                      evidence.phase === 'teardown' &&
                      evidence.id === workerBackendTeardownEvidenceId(session.packageSnapshotId) &&
                      evidence.turnId === attempt.turnId &&
                      evidence.launchId === session.launchId &&
                      evidence.outcome === 'succeeded' &&
                      evidence.completedAt === session.physicalCleanedAt
                  )
                )
                  throw new ControlProductPreconditionError();
                return {
                  kind: mutation.kind,
                  value: applyNanoHostCleanupOnlyMutation(
                    sqlite,
                    attempt,
                    input.classification,
                    input.target,
                    input.observedAt,
                    readyBindingProof,
                    handoffCleanup !== undefined
                  ),
                };
              })
              .deferred()
        );
      });
    }
    case 'worker-storage-binding': {
      const { reservation, attachmentAuthority: authority, purgeAuthority } = mutation;
      const original = reservation ?? authority;
      if (!original) {
        if (
          !(
            (mutation.input.kind === 'release' && mutation.input.cleanupProved) ||
            mutation.input.kind === 'mark-unknown' ||
            mutation.input.kind === 'purge-settle'
          )
        ) {
          throw new ControlProductPreconditionError();
        }
        if (
          mutation.requireSandboxBindingRef &&
          (mutation.input.kind !== 'release' ||
            typeof mutation.input.sandboxBindingRef !== 'string')
        ) {
          throw new ControlProductPreconditionError();
        }
      }
      const coreIdentity = original?.coreIdentity ?? purgeAuthority?.coreIdentity;
      if (coreIdentity) {
        return withNanoHostCore(owner, coreIdentity, (coreDb) => {
          if (!original) {
            const actor = purgeAuthority!.actor;
            const adminTokenId =
              actor.kind === 'session'
                ? actor.adminTokenId
                : actor.kind === 'token' && actor.tokenScope === 'server-admin'
                  ? actor.tokenId
                  : undefined;
            const tokenRecord =
              actor.kind === 'local'
                ? null
                : adminTokenId
                  ? getOpenKitAccessTokenRecord(coreDb, adminTokenId)
                  : undefined;
            const adminAuthorized =
              isCanonicalUserActive(coreDb, actor.userId) &&
              (actor.kind === 'local' ||
                (tokenRecord !== null &&
                  tokenRecord !== undefined &&
                  tokenRecord.ownerUserId === actor.userId &&
                  tokenRecord.scope === 'server-admin' &&
                  tokenRecord.revokedAt === null &&
                  (tokenRecord.expiresAt === null ||
                    Date.parse(tokenRecord.expiresAt) > Date.now())));
            const workspace = readWorkspaceLifecycle(coreDb.sqlite, purgeAuthority!.workspaceId);
            if (!adminAuthorized || workspace?.state !== 'active') {
              throw new WorkerStorageBindingError(
                'authorization_denied',
                'Worker storage purge is not authorized.'
              );
            }
            return {
              kind: mutation.kind,
              value: applyControlWorkerStorageBinding(
                { sqlite },
                mutation.input,
                {
                  coreDb,
                  purgeWorkspaceCheck: {
                    workspaceId: purgeAuthority!.workspaceId,
                    requirePurgePending: true,
                    ...(purgeAuthority!.expectedBinding
                      ? { expectedBinding: purgeAuthority!.expectedBinding }
                      : {}),
                  },
                },
                apply
              ),
            };
          }
          const attempt = requireSchedulerExecutionAttempt(coreDb, original.attemptId);
          const workspace = readWorkspaceLifecycle(coreDb.sqlite, attempt.workspaceId);
          const pre = authority?.precondition;
          if (
            'authorizedContributorRefs' in mutation.input &&
            !pre?.expectedContributors?.contributors.length
          )
            throw new ControlProductPreconditionError();
          if (pre) {
            if (
              (pre.expectedAttemptOperationId !== undefined &&
                (attempt.phase === 'closed' ||
                  attempt.operationId !== pre.expectedAttemptOperationId)) ||
              (pre.expectedAttemptBindingRef !== undefined &&
                attempt.bindingRef !== pre.expectedAttemptBindingRef) ||
              (pre.expectedAttemptInputRef !== undefined &&
                attempt.inputRef !== pre.expectedAttemptInputRef) ||
              (pre.expectedAttemptLaunchId !== undefined &&
                attempt.launchId !== pre.expectedAttemptLaunchId) ||
              (pre.expectedAttemptBackendId !== undefined &&
                (attempt.phase !== 'open' ||
                  attempt.deadline !== null ||
                  attempt.backendId !== pre.expectedAttemptBackendId))
            ) {
              throw new ControlProductPreconditionError();
            }
            if (pre.expectedTarget) {
              const currentTarget = getNanoHostRuntimeTarget(
                { sqlite },
                pre.expectedTarget.targetId
              );
              if (
                !currentTarget?.ready ||
                !currentTarget.predecessorFenced ||
                currentTarget.connectionGeneration !== pre.expectedTarget.connectionGeneration ||
                currentTarget.deploymentId !== pre.expectedTarget.deploymentId ||
                currentTarget.identityId !== pre.expectedTarget.identityId ||
                currentTarget.physicalEpoch !== pre.expectedTarget.physicalEpoch ||
                ('runtimeTargetId' in mutation.input &&
                  mutation.input.runtimeTargetId !== pre.expectedTarget.targetId) ||
                ('deploymentId' in mutation.input &&
                  mutation.input.deploymentId !== pre.expectedTarget.deploymentId)
              ) {
                throw new ControlProductPreconditionError();
              }
            }
            if (pre.expectedContributors) {
              const { contributors, proof } = pre.expectedContributors;
              if (
                mutation.input.kind !== 'activate' &&
                'authorizedContributorRefs' in mutation.input &&
                mutation.input.authorizedContributorRefs.length !== contributors.length
              ) {
                throw new WorkerStorageBindingError(
                  'authorization_denied',
                  'Worker storage contributor is not currently authorized.'
                );
              }
              if (contributors.length > 0) {
                if (workspace?.state !== 'active') {
                  throw new WorkerStorageBindingError(
                    'authorization_denied',
                    'Worker storage contributor is not currently authorized.'
                  );
                }
                let wsRead: ReturnType<typeof openAdmittedWorkspaceReadDb> | undefined;
                try {
                  wsRead = openAdmittedWorkspaceReadDb(coreDb.dataRoot, attempt.workspaceId);
                  if ('authorizedContributorRefs' in mutation.input) {
                    // The Core opening owns the installed policy revision. The selection only supplies its candidate document.
                    const publication = databases.get(
                      `core:${coreDbPath(coreDb.dataRoot)}`
                    )?.runtimePolicy;
                    const lineage = proof?.lineage;
                    if (
                      !proof ||
                      !lineage ||
                      proof.attemptId !== attempt.attemptId ||
                      lineage.workspaceId !== attempt.workspaceId ||
                      lineage.threadId !== attempt.threadId ||
                      lineage.turnId !== attempt.turnId ||
                      lineage.launchId !== attempt.launchId ||
                      lineage.packageSnapshotId !== attempt.inputRef ||
                      mutation.input.workspaceId !== attempt.workspaceId ||
                      mutation.input.threadId !== attempt.threadId ||
                      publication?.state !== 'active' ||
                      publication.identity?.workspaceRevisions.find(
                        (row) => row.workspaceId === attempt.workspaceId
                      )?.revision !== policyDigest(proof.policy)
                    )
                      throw new ControlProductPreconditionError();
                    const current = readWorkerStorageAudience(
                      { core: coreDb, workspaceDb: wsRead },
                      attempt.workspaceId,
                      lineage,
                      proof.policy,
                      contributors.map(({ workspaceId, threadId, contributorRef }) => ({
                        workspaceId,
                        threadId,
                        contributorRef,
                      }))
                    );
                    if (
                      !current.proof ||
                      current.proof.digest !== proof.digest ||
                      !isDeepStrictEqual(
                        current.authorizedContributorRefs,
                        mutation.input.authorizedContributorRefs
                      )
                    )
                      throw new ControlProductPreconditionError();
                  }
                  for (const contributor of contributors) {
                    if (
                      contributor.workspaceId !== attempt.workspaceId ||
                      !isCanonicalUserActive(coreDb, contributor.responsibleUserId)
                    ) {
                      throw new WorkerStorageBindingError(
                        'authorization_denied',
                        'Worker storage contributor is not currently authorized.'
                      );
                    }
                    const memberRow = wsRead.sqlite
                      .prepare(
                        'SELECT status FROM workspace_members WHERE workspace_id = ? AND user_id = ?'
                      )
                      .get(attempt.workspaceId, contributor.responsibleUserId) as
                      | { readonly status: string }
                      | undefined;
                    if (
                      memberRow?.status !== 'active' &&
                      !isAdmittedWorkerStorageContributorAuthorized(
                        coreDb,
                        attempt.attemptId,
                        contributor.responsibleUserId
                      )
                    ) {
                      throw new WorkerStorageBindingError(
                        'authorization_denied',
                        'Worker storage contributor is not currently authorized.'
                      );
                    }
                  }
                } finally {
                  wsRead?.sqlite.close();
                }
              }
            }
          }
          const admitted = {
            coreDb,
            attemptId: attempt.attemptId,
            liveCreateAuthority:
              attempt.phase === 'open' &&
              attempt.backendId === 'nanohost' &&
              attempt.terminalCause === null &&
              attempt.deadline === null &&
              workspace?.state === 'active',
            ...(pre &&
            (pre.expectedPriorRevision !== undefined ||
              pre.expectedAttachmentGeneration !== undefined ||
              pre.expectedSandboxBindingRef !== undefined)
              ? {
                  storagePrecondition: {
                    expectedPriorRevision: pre.expectedPriorRevision,
                    expectedAttachmentGeneration: pre.expectedAttachmentGeneration,
                    expectedSandboxBindingRef: pre.expectedSandboxBindingRef,
                  },
                }
              : {}),
          };
          if (!reservation) {
            return {
              kind: mutation.kind,
              value: applyControlWorkerStorageBinding({ sqlite }, mutation.input, admitted, apply),
            };
          }
          return {
            kind: mutation.kind,
            value: applyControlWorkerStorageBinding({ sqlite }, mutation.input, {
              ...admitted,
              // The Native dispatcher joins the two owners without an M6-to-M4 dependency.
              pinOriginalReservation(binding) {
                if (!binding.reservationLaunchId || !binding.currentThreadId)
                  throw new ControlProductPreconditionError();
                try {
                  pinNanoHostOriginalReservation({ sqlite }, coreDb, {
                    attemptId: reservation.attemptId,
                    incarnationId: reservation.incarnationId,
                    sandboxId: reservation.sandboxId,
                    workspaceId: binding.workspaceId,
                    launchId: binding.reservationLaunchId,
                    threadId: binding.currentThreadId,
                    runtimeTargetId: binding.runtimeTargetId,
                    attachment: {
                      kind: 'attached',
                      volumeId: binding.storageRef,
                      volumeGeneration: binding.attachmentGeneration,
                      storageRef: binding.storageRef,
                      attachmentGeneration: binding.attachmentGeneration,
                    },
                  });
                } catch (error) {
                  if (error instanceof BackendSessionRefusal)
                    throw new WorkerStorageBindingError('revision_conflict', error.message);
                  throw error;
                }
              },
            }),
          };
        });
      }
      return {
        kind: mutation.kind,
        value: applyControlWorkerStorageBinding({ sqlite }, mutation.input, undefined, apply),
      };
    }
    case 'worker-storage-purge':
      // The Scheduler census and admin/workspace authority are rechecked on the pinned Core peer inside this deciding commit.
      return withNanoHostCore(owner, mutation.coreIdentity, (coreDb) => {
        if (mutation.purgeAuthority) {
          const actor = mutation.purgeAuthority.actor;
          const adminTokenId =
            actor.kind === 'session'
              ? actor.adminTokenId
              : actor.kind === 'token' && actor.tokenScope === 'server-admin'
                ? actor.tokenId
                : undefined;
          const tokenRecord =
            actor.kind === 'local'
              ? null
              : adminTokenId
                ? getOpenKitAccessTokenRecord(coreDb, adminTokenId)
                : undefined;
          const adminAuthorized =
            isCanonicalUserActive(coreDb, actor.userId) &&
            (actor.kind === 'local' ||
              (tokenRecord !== null &&
                tokenRecord !== undefined &&
                tokenRecord.ownerUserId === actor.userId &&
                tokenRecord.scope === 'server-admin' &&
                tokenRecord.revokedAt === null &&
                (tokenRecord.expiresAt === null ||
                  Date.parse(tokenRecord.expiresAt) > Date.now())));
          const workspace = readWorkspaceLifecycle(
            coreDb.sqlite,
            mutation.purgeAuthority.workspaceId
          );
          if (!adminAuthorized || workspace?.state !== 'active') {
            throw new WorkerStorageBindingError(
              'authorization_denied',
              'Worker storage purge is not authorized.'
            );
          }
        }
        return {
          kind: mutation.kind,
          value: applyControlWorkerStorageBinding({ sqlite }, mutation.input, {
            coreDb,
            ...(mutation.purgeAuthority
              ? { purgeWorkspaceCheck: { workspaceId: mutation.purgeAuthority.workspaceId } }
              : {}),
          }),
        };
      });
  }
}

/** Verifies the admitted native Server-work opening before preparing or applying mutations. */
function assertCurrentServerWorkOwner(owner: OwnedDatabase, openingRequestId: number): void {
  const file = lstatSync(owner.path, { throwIfNoEntry: false });
  if (
    owner.serverOwner !== 'server-work' ||
    owner.openingRequestId !== openingRequestId ||
    !file?.isFile() ||
    file.nlink !== 1 ||
    `${file.dev}:${file.ino}` !== owner.identity ||
    realpathSync(owner.path) !== owner.path
  )
    throw new ServerOwnerAdmissionError('recovery-required');
}

/** Clears only this owner's scheduling handles; no other Workspace is paused. */
function unschedule(owner: OwnedDatabase): void {
  if (owner.immediate !== null) clearImmediate(owner.immediate);
  owner.immediate = null;
}

/** Identifies existing standalone metadata tuples; complete closeout uses the terminal/Pending owner. */
function archivedThreads(request: WriteCommand): string[] {
  return (request.operation === 'products' || request.operation === 'transition') &&
    'products' in request.transition
    ? request.transition.products
        .filter((input) => input.kind === 'thread' && input.record.status === 'archived')
        .map((input) => String(input.record.id))
    : [];
}

/** Collects only actions which publish or associate state with the named Turn. */
function pendingTurns(command: ControlPendingCommandInput, turns: Set<string>): void {
  if (command.action === 'raise') turns.add(command.input.raisingTurnId);
  else if (command.action === 'closeout') turns.add(command.closeoutTurnId);
  else if ('turnId' in command) turns.add(command.turnId);
}

/** Orders Turn publication and physical launch operations on their respective owners. */
function requestLanes(owner: OwnedDatabase, request: WriteCommand): ReadonlySet<string> {
  const lanes = new Set<string>();
  const add = (transition: Pick<ControlProductTransition, 'products' | 'entries'>) => {
    for (const product of transition.products) {
      if (product.kind !== 'turn') continue;
      if (!owner.productOwner) throw new ControlProductPreconditionError();
      const turn = decodeControlProduct('turn', product.record, owner.productOwner);
      lanes.add(turn.id as string);
    }
    for (const entry of transition.entries) lanes.add(entry.turnId);
  };
  const pending = (commands: readonly ControlPendingCommandInput[] = []) => {
    for (const command of commands) pendingTurns(command, lanes);
  };
  const terminal = (input: ControlTerminalTransition) => {
    add({ products: [input.turn, ...input.products], entries: input.entries });
    pending(input.pending);
  };
  const journal = (input: Extract<WriteCommand, { operation: 'journal' }>['input']) => {
    if (
      input.kind === 'aep-snapshot-record' ||
      input.kind === 'aep-snapshot-read-named' ||
      input.kind === 'aep-snapshot-require-by-id'
    ) {
      lanes.add(
        input.kind === 'aep-snapshot-record'
          ? `aep-snapshot:${input.environmentPackage.snapshotId}`
          : `aep-snapshot:${input.snapshotId}`
      );
      return;
    }
    if (input.kind === 'admit-sandbox-turn' || input.kind === 'record-sandbox-turn-session') {
      lanes.add(input.reservation.turnId);
      return;
    }
    if (input.kind === 'task-retirement') {
      lanes.add(`task:${input.taskId}`);
      return;
    }
    if (input.kind === 'retain-original-stop' || input.kind === 'retain-original-create') {
      lanes.add(input.turnId);
      return;
    }
    if (input.kind === 'intent') {
      lanes.add(decodeExecutionJournalIntent(input.inputJson).execution.workId);
      return;
    }
    if (!owner.scopeDb) throw new ControlProductPreconditionError();
    const ref = decodeExecutionJournalSettlement(input.inputJson).ref.execution;
    let workId: string | undefined;
    if (hasExecutionRoot(owner.sqlite, ref.executionId))
      workId = readExecutionJournalRoot(owner.scopeDb, ref).workId;
    // An earlier admitted intent is a causal dependency, never a replacement for its SQL root.
    for (const earlier of owner.pending) {
      const intents =
        earlier.operation === 'products'
          ? (earlier.transition.journalIntents ?? [])
          : earlier.operation === 'journal' && earlier.input.kind === 'intent'
            ? [earlier.input.inputJson]
            : [];
      for (const json of intents) {
        const execution = decodeExecutionJournalIntent(json).execution;
        if (!isDeepStrictEqual(execution.ref, ref)) continue;
        if (workId !== undefined && workId !== execution.workId)
          throw new ControlProductPreconditionError();
        workId = execution.workId;
      }
    }
    if (workId === undefined) throw new ControlProductPreconditionError();
    lanes.add(workId);
  };
  switch (request.operation) {
    case 'worker-control-record':
    case 'worker-control-heartbeat':
    case 'worker-control-final-status':
      lanes.add(request.input.lineage.turnId);
      lanes.add(`session:${request.input.lineage.launchId}`);
      break;
    case 'core-journal':
      if (request.input.kind === 'idle-delete-result') {
        lanes.add(request.input.receipt.result.requestId);
      } else if (
        request.input.kind === 'idle-delete-scope' ||
        request.input.kind === 'retirement-inspection-scope'
      ) {
        lanes.add(request.input.requestId);
      } else if (request.input.kind === 'retirement-inspection-result') {
        lanes.add(request.input.receipt.requestId);
      } else if (request.input.kind === 'retirement-inspection-intent') {
        lanes.add(request.input.incarnationId);
      } else if (request.input.kind === 'read-original-allocation') {
        lanes.add(request.input.key.createRequestId);
      } else if (
        request.input.kind === 'read-original-stop-workspace' ||
        request.input.kind === 'read-original-create-workspace'
      ) {
        if (owner.scopeDb?.scope !== 'core') throw new ControlProductPreconditionError();
        lanes.add(requireSchedulerExecutionAttempt(owner.scopeDb, request.input.attemptId).turnId);
      } else if (
        request.input.kind === 'containment-inspect' ||
        request.input.kind === 'containment-check' ||
        request.input.kind === 'containment-settle' ||
        request.input.kind === 'containment-cancel' ||
        request.input.kind === 'containment-outcome' ||
        request.input.kind === 'containment-review' ||
        request.input.kind === 'containment-stop' ||
        request.input.kind === 'containment-stop-outcome'
      ) {
        lanes.add('security-containment');
      } else if (request.input.kind === 'image-abandon' || request.input.kind === 'image-result') {
        if (!owner.scopeDb) throw new ControlProductPreconditionError();
        lanes.add(readExecutionJournalRoot(owner.scopeDb, request.input.ref.execution).workId);
      } else if (request.input.kind === 'sandbox-release-refusal') {
        lanes.add(`runtime-target:${request.input.target.targetId}`);
      } else if (request.input.kind === 'undelivered-refusal-successor') {
        if (owner.scopeDb?.scope !== 'core') throw new ControlProductPreconditionError();
        lanes.add(requireSchedulerExecutionAttempt(owner.scopeDb, request.input.attemptId).turnId);
      } else if (request.input.kind === 'sandbox-release-refusal-handoff') {
        lanes.add(request.input.ref.execution.executionId);
      } else if (request.input.kind === 'host-desired-objects') {
        lanes.add(`host-desired:${request.input.mutation.targetId}`);
      } else if (request.input.kind === '__internal-pump-native-handoff-outbox') {
        lanes.add(`host-desired:${request.input.targetId}`);
      } else if (request.input.kind === 'image-intent') {
        lanes.add(request.input.workId);
      } else lanes.add(decodeExecutionJournalIntent(request.input.intentJson).execution.workId);
      break;
    case 'server-work-owner': {
      const mutation = request.mutation;
      if (mutation.kind === 'publish-containment' || mutation.kind === 'stage-knowledge') break;
      const intent =
        mutation.kind === 'stage'
          ? mutation.intent
          : mutation.kind === 'publish-turn-progress' || mutation.kind === 'append-observation'
            ? mutation.admission
            : mutation.receipt.intent;
      if ('turnId' in intent.target && typeof intent.target.turnId === 'string')
        lanes.add(intent.target.turnId);
      if ('threadId' in intent.target && intent.target.threadId)
        lanes.add(`thread:${intent.target.threadId}`);
      if ('callId' in intent.target) lanes.add(`server-call:${intent.target.callId}`);
      break;
    }
    case 'worker-image':
      lanes.add('worker-image');
      break;
    case 'runtime-target':
      lanes.add(
        'targetId' in request.input ? `runtime-target:${request.input.targetId}` : 'runtime-target'
      );
      break;
    case 'nanohost-owner':
      if (request.mutation.kind === 'backend-session-materialize') {
        lanes.add(request.mutation.input.lineage.turnId);
        lanes.add(`session:${request.mutation.input.identity.launchId}`);
      } else if (
        request.mutation.kind === 'backend-session' ||
        request.mutation.kind === 'recovery-classification' ||
        request.mutation.kind === 'cleanup-only-classification'
      ) {
        const { attemptId } = request.mutation.input;
        lanes.add(`attempt:${attemptId}`);
        const session = getWorkerBackendSession({ sqlite: owner.sqlite }, attemptId);
        if (session) {
          lanes.add(session.turnId);
          lanes.add(`session:${session.launchId}`);
        }
      }
      break;
    case 'backend-session': {
      if (!request.simulatorCoreIdentity) throw new ControlProductPreconditionError();
      const selected = withSimulatorCore(owner, request.simulatorCoreIdentity, (core) =>
        controlBackendSessionLanes(core, request.input)
      );
      for (const lane of selected) lanes.add(lane);
      break;
    }
    case 'nanohost-first-submission':
    case 'nanohost-terminal-release': {
      const core = requireCurrentKernelOpening(owner, request.openingRequestId);
      const { turnId, launchId } = requireSchedulerExecutionAttempt(core, request.input.attemptId);
      lanes.add(turnId);
      if (launchId) lanes.add(`session:${launchId}`);
      break;
    }
    case 'execution-attempt': {
      const selected =
        request.input.kind === 'simulator-final'
          ? withSimulatorCore(owner, request.simulatorCoreIdentity, (core) =>
              controlExecutionAttemptLanes(core, request.input)
            )
          : owner.scopeDb?.scope === 'core' &&
            controlExecutionAttemptLanes(owner.scopeDb, request.input);
      if (!selected) throw new ControlProductPreconditionError();
      for (const lane of selected) lanes.add(lane);
      break;
    }
    case 'app-kernel':
      if (
        !owner.physicalScope ||
        owner.physicalScope.appId !== request.input.appId ||
        owner.physicalScope.workspaceId !== request.input.workspaceId
      )
        throw new ControlProductPreconditionError();
      lanes.add(`app:${request.input.appId}`);
      break;
    case 'item':
    case 'event': {
      const turnId =
        request.operation === 'item'
          ? 'stagedItem' in request.input
            ? request.input.stagedItem.turnId
            : request.input.item.turnId
          : request.input.turnId;
      lanes.add(turnId);
      break;
    }
    case 'transition':
    case 'products':
      if ('kind' in request.transition) {
        if (request.transition.kind === 'knowledge-work')
          lanes.add(request.transition.input.turnId);
        break;
      }
      add(request.transition);
      if (request.operation === 'transition' && request.transition.receipt.command === 'task.steer')
        lanes.add(request.transition.receipt.response.id);
      pending(request.transition.pending);
      if (request.operation === 'products')
        for (const inputJson of request.transition.journalIntents ?? [])
          journal({ kind: 'intent', inputJson });
      break;
    case 'review':
      if (request.input.mode === 'submit') {
        add({ products: [], entries: request.input.transition.entries });
        if (request.input.artifact.origin.kind === 'turn-output')
          lanes.add(request.input.artifact.origin.turnId);
      }
      break;
    case 'workspace-queue-input':
      lanes.add(request.input.turnId);
      break;
    case 'pending':
      // A grouped decision is a sole barrier; its private plan names no lane before preparation.
      if ('plan' in request.input) break;
      add(request.input);
      pending([request.input.input]);
      if (request.input.admission) add(request.input.admission);
      if (request.input.terminal) terminal(request.input.terminal);
      break;
    case 'terminal':
      terminal(request.input);
      break;
    case 'publication':
    case 'observation':
    case 'worker-control-evidence':
    case 'generative-presentation':
    case 'provenance':
    case 'project-cleanup':
      lanes.add(request.input.turnId);
      break;
    case 'capability': {
      const input = request.input;
      if (isUserPolicyCommand(input)) break;
      const addCall = (callId: string) => {
        const call = owner.sqlite
          .prepare('SELECT turn_id, launch_id FROM capability_calls WHERE call_id=?')
          .get(callId) as
          | {
              turn_id: string | null;
              launch_id: string | null;
            }
          | undefined;
        if (call?.turn_id) lanes.add(call.turn_id);
        if (call?.launch_id) lanes.add(`session:${call.launch_id}`);
      };
      if (
        input.kind === 'finish' ||
        input.kind === 'attribution' ||
        input.kind === 'server-finish' ||
        input.kind === 'server-attribution'
      ) {
        addCall(input.callId);
        break;
      }
      if (input.kind === 'participant-audit') {
        if (input.event.capabilityCallId) addCall(input.event.capabilityCallId);
        if (input.event.turnId) lanes.add(input.event.turnId);
        if (input.event.launchId) lanes.add(`session:${input.event.launchId}`);
        const process = input.event.policyInvocation?.subject.process;
        if (process) lanes.add(process.turnId);
        break;
      }
      const context =
        input.kind === 'server-permission'
          ? input.stage.kind === 'record'
            ? (input.stage.decision.mediation?.subject.process ??
              input.stage.decision.contextSummary)
            : undefined
          : input.kind === 'server-admit'
            ? input.context
            : input.kind === 'server-usage'
              ? input.call.context
              : input.kind === 'mcp-schema'
                ? input.environmentPackage.scope
                : input.kind === 'checkpoint'
                  ? input.input
                  : input.kind === 'admit'
                    ? input.context
                    : input.kind === 'usage-finish'
                      ? input.call.context
                      : input.kind === 'permission'
                        ? (input.decision.mediation?.subject.process ??
                          input.decision.contextSummary)
                        : input;
      if (typeof context?.turnId === 'string') lanes.add(context.turnId);
      if (context && 'launchId' in context && typeof context.launchId === 'string')
        lanes.add(`session:${context.launchId}`);
      break;
    }
    case 'journal':
      journal(request.input);
      break;
    case 'goal':
      if ('kind' in request.input) {
        lanes.add(request.input.turnId);
        break;
      }
      if (
        request.input.command.operation === 'goal.plan.propose' &&
        !request.input.context.coordinatorTurnId &&
        request.input.proposalTurnId
      )
        lanes.add(request.input.proposalTurnId);
      for (const entry of request.input.pendingAdmission?.entries ?? []) lanes.add(entry.turnId);
      pending(request.input.pendingAdmission?.pending);
      if (request.input.pendingItem) lanes.add(request.input.pendingItem.entry.turnId);
      break;
    case 'write':
    case 'recovery-cleanup':
    case 'recovery-capture':
    case 'recovery-capture-pin':
    case 'recovery-move-out':
    case 'recovery-history':
    case 'recovery-safety':
    case 'material':
      break;
  }
  return lanes;
}

/** A grouped decision reaches SQL only after its whole plan was prepared. */
function throwPlanUnprepared(): never {
  throw new ControlProductPreconditionError();
}

/** Returns only Pending commands executed by this request's actual owner branch. */
function pendingCommands(request: WriteCommand): readonly ControlPendingCommandInput[] {
  if (request.operation === 'transition' || request.operation === 'products')
    return 'pending' in request.transition ? (request.transition.pending ?? []) : [];
  if (request.operation === 'terminal') return request.input.pending ?? [];
  if (request.operation === 'pending')
    return 'plan' in request.input
      ? []
      : [request.input.input, ...(request.input.terminal?.pending ?? [])];
  if (request.operation === 'goal')
    return 'kind' in request.input ? [] : (request.input.pendingAdmission?.pending ?? []);
  return [];
}

/** Captures existing Pending selectors before expanding their retained Item dependencies. */
function pendingScope(owner: OwnedDatabase, request: WriteCommand, expand = true) {
  const ids = new Set<string>();
  const threads = new Set<string>();
  const goals = new Set<string>();
  const deliveries = new Set<string>();
  for (const command of pendingCommands(request)) {
    for (const expected of command.expected ?? []) ids.add(expected.requestId);
    if ('requestId' in command) ids.add(command.requestId);
    if ('threadId' in command) threads.add(command.threadId);
    if ('turnId' in command) deliveries.add(command.turnId);
    if (command.action === 'raise') ids.add(command.input.requestId);
    if (command.action === 'associate-invalidation')
      for (const id of command.requestIds) ids.add(id);
    if (
      expand &&
      (command.action === 'delivery-prove' ||
        command.action === 'delivery-release' ||
        command.action === 'delivery-unknown')
    ) {
      const rows = owner.sqlite
        .prepare(
          "SELECT request_id FROM pending_requests WHERE delivery='frozen' AND delivery_turn_id=?"
        )
        .all(command.turnId) as { request_id: string }[];
      for (const row of rows) ids.add(row.request_id);
    }
  }
  if (request.operation === 'goal' && !('kind' in request.input)) {
    const args = request.input.command.arguments;
    if ('pendingRequestId' in args && args.pendingRequestId) ids.add(args.pendingRequestId);
    if ('goalId' in args && args.goalId) goals.add(args.goalId);
    if ('threadId' in args) threads.add(args.threadId);
    if (
      request.input.command.operation === 'goal.plan.propose' ||
      (request.input.command.operation === 'goal.completion.accept' &&
        'candidate' in args &&
        Boolean(args.candidate))
    )
      ids.add(`ap_${request.input.command.arguments.requestId}`);
  }
  if (expand)
    for (const id of ids) {
      const record = readPendingRequest(owner.sqlite, id);
      if (record) {
        threads.add(record.threadId);
        if (record.deliveryTurnId) deliveries.add(record.deliveryTurnId);
        if (typeof record.governedIntent?.goalId === 'string')
          goals.add(record.governedIntent.goalId);
      }
    }
  return { ids, threads, goals, deliveries };
}

/** Names the exact Review version; no source Turn is inferred from provenance. */
function reviewVersion(request: WriteCommand): string | undefined {
  if (request.operation !== 'review') return undefined;
  const input = request.input;
  if (input.mode === 'submit') return `${input.artifact.id}:${input.artifact.version}`;
  const target =
    input.mode === 'judgement'
      ? input.judgement.target.kind === 'artifact-version'
        ? input.judgement.target
        : undefined
      : input.input;
  return target ? `${target.artifactId}:${target.artifactVersion}` : undefined;
}

/** An independent administrative capture has no SQL effect or causal lane before promotion. */
function yieldingSchema(request: WriteRequest): boolean {
  return (
    request.operation === 'schema-application' &&
    !request.barrier &&
    !request.ready &&
    !request.refusal &&
    !request.predecessorFailed &&
    request.lanes.size === 0
  );
}

/** A definite administrative refusal supplies no failed canonical predecessor to other work. */
function isolatedSchemaRefusal(
  owner: OwnedDatabase,
  failed: WriteRequest,
  refusal = failed.refusal
): boolean {
  if (
    owner.poisoned ||
    databases.get(failed.database) !== owner ||
    failed.predecessorFailed ||
    failed.operation !== 'schema-application' ||
    refusal?.status !== 'error' ||
    refusal.code !== 'precondition' ||
    refusal.commit !== 'not-committed' ||
    refusal.domain?.operation !== 'schema-application' ||
    !ControlSchemaApplicationRefusalSchema.safeParse(refusal.domain).success
  )
    return false;
  return (
    refusal.domain.code === 'schema_readset_changed' || (!failed.barrier && failed.lanes.size === 0)
  );
}

/** Waits only the admitted writers of canonical proof; original expected values are never refreshed. */
async function prepareAfterPredecessors(
  owner: OwnedDatabase,
  queued: WriteRequest,
  earlier: readonly WriteRequest[]
): Promise<void> {
  const overlaps = (left: ReadonlySet<string>, right: ReadonlySet<string>) =>
    [...left].some((id) => right.has(id));
  const wait = async (predicate: (request: WriteRequest) => boolean) => {
    await Promise.all(earlier.filter(predicate).map((request) => request.settled));
    if (queued.predecessorFailed || owner.poisoned) throw new ControlProductPreconditionError();
  };
  await wait(
    (request) =>
      !yieldingSchema(request) &&
      (request.barrier || queued.barrier || overlaps(queued.lanes, request.lanes))
  );
  const commands = pendingCommands(queued);
  const goalPending =
    queued.operation === 'goal' &&
    !('kind' in queued.input) &&
    'pendingRequestId' in queued.input.command.arguments
      ? queued.input.command.arguments.pendingRequestId
      : undefined;
  if (commands.length || goalPending) {
    // First resolve a possibly queued row creation, then its newly discoverable Thread/Goal selectors.
    for (let pass = 0; pass < 2; pass += 1) {
      const scope = pendingScope(owner, queued);
      await wait((request) => {
        if (!pendingCommands(request).length && request.operation !== 'goal') return false;
        // Unrelated retained rows are not this request's proof and cannot cause its refusal.
        const source = pendingScope(owner, request, false);
        return (
          overlaps(scope.ids, source.ids) ||
          overlaps(scope.threads, source.threads) ||
          overlaps(scope.goals, source.goals) ||
          overlaps(scope.deliveries, source.deliveries)
        );
      });
    }
    // A queued raise/proposal can introduce the row and its source Items; expand only after it commits.
    const ids = new Set<string>();
    for (const id of pendingScope(owner, queued).ids) {
      const record = readPendingRequest(owner.sqlite, id);
      if (!record) continue;
      ids.add(record.requestItemId);
      if (goalPending === id && record.governedIntent?.operation === 'goal.completion.accept') {
        for (const evidence of StoredGoalCompletionCandidateV1Schema.parse(
          record.governedIntent.candidate
        ).evidence)
          if (evidence.kind === 'item') ids.add(evidence.id);
      }
      if (commands.length)
        for (const role of [
          'decision',
          'answer',
          'disposition',
          'disposition-status',
          'ending',
          'invalidation',
        ] as const)
          ids.add(pendingRequestItemId(id, role));
    }
    for (const command of commands)
      if (command.action === 'raise') ids.add(command.input.requestItemId);
    for (const id of ids) {
      const row = owner.sqlite
        .prepare(
          "SELECT turn_id FROM control_product_entries WHERE kind='item' AND id=? ORDER BY revision DESC LIMIT 1"
        )
        .get(id) as { turn_id: string } | undefined;
      if (row) {
        await wait((request) => request.lanes.has(row.turn_id));
        continue;
      }
      // Entry IDs live in verified bodies, not JSON framing. Resolve unknown earlier byte identities first.
      for (const request of earlier) {
        if (request.refusal || request.predecessorFailed) continue;
        if (
          request.operation === 'terminal' ||
          request.operation === 'publication' ||
          (request.operation === 'pending' && ('plan' in request.input || request.input.terminal))
        ) {
          // These opaque native proof tokens do not expose their verified Item identities.
          await request.settled;
          continue;
        }
        const hasEntries =
          request.operation === 'products' || request.operation === 'transition'
            ? 'entries' in request.transition
              ? request.transition.entries.length
              : 0
            : request.operation === 'pending'
              ? 'plan' in request.input
                ? 0
                : request.input.entries.length
              : request.operation === 'goal' && !('kind' in request.input)
                ? Number(Boolean(request.input.pendingItem)) +
                  (request.input.pendingAdmission?.entries.length ?? 0)
                : request.operation === 'review' && request.input.mode === 'submit'
                  ? request.input.transition.entries.length
                  : 0;
        if (!hasEntries) continue;
        if (
          request.preparedEntries === undefined &&
          request.preparedGoal === undefined &&
          request.preparedReview === undefined
        )
          await request.preparation;
        const entries = [
          ...(request.preparedEntries ?? []),
          ...(request.preparedGoal?.entries ?? []),
          ...(request.preparedGoal?.pendingAdmission?.entries ?? []),
          ...(request.preparedReview?.entries ?? []),
        ];
        if (entries.some((entry) => entry.input.kind === 'item' && entry.id === id))
          await request.settled;
      }
    }
  }
  const terminal =
    queued.operation === 'terminal'
      ? queued.input
      : queued.operation === 'pending' && !('plan' in queued.input)
        ? queued.input.terminal
        : undefined;
  if (terminal?.execution)
    // The owner follows retained parent invocations; the earlier local journal prefix covers that dynamic read.
    await wait(
      (request) =>
        request.operation === 'journal' ||
        (request.operation === 'products' && Boolean(request.transition.journalIntents?.length))
    );
  if (
    queued.operation === 'review' &&
    queued.input.mode === 'decide' &&
    queued.input.input.artifactOriginal
  ) {
    const version = reviewVersion(queued);
    await wait((request) => reviewVersion(request) === version);
    if (owner.scopeDb?.scope !== 'workspace') throw new ControlProductPreconditionError();
    const materialId = readControlReviewMaterialId(
      owner.scopeDb,
      queued.input.input.artifactId,
      queued.input.input.artifactVersion
    );
    if (materialId)
      for (const request of earlier) {
        if (request.refusal || request.predecessorFailed) continue;
        if (request.operation === 'material') {
          if (request.input.mode === 'create') continue;
          const input = request.input.input;
          if (('materialId' in input ? input.materialId : input.target.materialId) === materialId)
            await request.settled;
          continue;
        }
        if (
          request.operation !== 'review' ||
          request.input.mode !== 'decide' ||
          request.input.input.decision !== 'accepted'
        )
          continue;
        const input = request.input.input;
        const submission = earlier.find(
          (prior) =>
            prior.operation === 'review' &&
            prior.input.mode === 'submit' &&
            prior.input.artifact.id === input.artifactId &&
            prior.input.artifact.version === input.artifactVersion
        );
        let target: string | null | undefined;
        try {
          target =
            submission?.operation === 'review' && submission.input.mode === 'submit'
              ? submission.input.review.materialProposal?.materialId
              : readControlReviewMaterialId(owner.scopeDb, input.artifactId, input.artifactVersion);
        } catch {
          // An unresolved candidate can refuse only itself; finish it before reading our own Material proof.
          await request.settled;
          continue;
        }
        if (target === materialId) await request.settled;
      }
  }
  if (queued.predecessorFailed || owner.poisoned) throw new ControlProductPreconditionError();
}

/** Removes one admitted slot only after its ordered response and wakes its dependent preparation. */
function complete(owner: OwnedDatabase, request: WriteRequest, result: ControlWorkerReply): void {
  const index = owner.pending.indexOf(request);
  if (index >= 0) owner.pending.splice(index, 1);
  owner.completedCommandIds.add(request.id);
  if (owner.completedCommandIds.size > 4096) {
    const oldest = owner.completedCommandIds.values().next().value;
    if (oldest !== undefined) owner.completedCommandIds.delete(oldest);
  }
  // Later barriers retain predecessor metadata until settlement, never this consumed file body.
  if (request.operation === 'recovery-target-preparation')
    Object.assign(request, { preparedTargetProof: undefined });
  try {
    request.preparedSchemaApplication?.close();
    // The grouped request owns its stage even when preparation never decoded the plan.
    if (request.operation === 'pending' && 'plan' in request.input && owner.contentMount) {
      try {
        removePrivateTreeSync(
          pendingPlanStagePath(owner.contentMount.root, request.input.plan.temporary)
        );
      } catch {
        result = failure(
          request.id,
          'unavailable',
          result.status === 'error' ? result.commit : 'unknown'
        );
        if (request.v101) {
          request.v101.decisionState = 'UNKNOWN';
          request.v101.productWritten = 'unknown';
          request.v101.classifiedOutcome = {
            outcomeClass: 'unknown',
            reason: 'post-deciding-error',
            originalKey: request.v101.originalKey,
            stages: [...request.v101.stages],
            productWritten: 'unknown',
            auditWritten: request.v101.auditWritten,
          };
        }
      }
    }
    if (request.v101) {
      replyV101(
        request.database,
        request.id,
        request.operation,
        request.v101,
        result,
        request.v101.classifiedOutcome
      );
    } else {
      reply(result);
    }
  } finally {
    request.finish();
  }
}

/** Selects one ready causal head without passing an earlier lane or an uncompleted cross-port predecessor. */
function readyHead(owner: OwnedDatabase): WriteRequest | undefined {
  return selectReadyPendingRequest(owner, yieldingSchema, isPausedBeforeDequeue);
}

/** Refuses only already admitted successors; a fresh later invocation gets its normal SQL checks. */
function refuseSuccessors(owner: OwnedDatabase, failed: WriteRequest): void {
  if (
    failed.protocolAudit &&
    failed.refusal?.status === 'error' &&
    failed.refusal.commit === 'not-committed'
  )
    return;
  if (isolatedSchemaRefusal(owner, failed)) return;
  const turns = new Set(failed.lanes);
  let barrierFailed = failed.barrier;
  for (const request of owner.pending.slice(owner.pending.indexOf(failed) + 1)) {
    if (!barrierFailed && !request.barrier && ![...request.lanes].some((turn) => turns.has(turn)))
      continue;
    request.predecessorFailed = true;
    barrierFailed ||= request.barrier;
    for (const turn of request.lanes) turns.add(turn);
  }
}

/** A poisoned handle disposes ready requests after their started file work drains. */
function refusePoisonedPending(owner: OwnedDatabase): void {
  for (let request = readyHead(owner); request; request = readyHead(owner)) {
    releaseContentPublications(owner.publications, request.preparedPublications ?? []);
    complete(owner, request, failure(request.id, 'unavailable'));
  }
}

type SqlOperation = Exclude<WriteRequest['operation'], 'runtime-policy-publication'>;
type SqlRequest<Op extends SqlOperation> = Extract<WriteRequest, { operation: Op }>;

function applyEntryAppend(
  owner: OwnedDatabase,
  sqlite: Database.Database,
  request: SqlRequest<'item' | 'event'>
): ControlWorkerReply {
  const plan = request.operation === 'item' ? request.preparedItem : request.preparedEvent;
  if (!owner.productOwner || !plan || !owner.scopeDb) throw new ControlProductPreconditionError();
  const turnId =
    request.operation === 'item'
      ? 'stagedItem' in request.input
        ? request.input.stagedItem.turnId
        : request.input.item.turnId
      : request.input.turnId;
  if (readProduct(sqlite, owner.productOwner, 'turn', turnId)?.revision !== plan.head.revision)
    throw new ControlProductPreconditionError();
  if (request.operation === 'item' && request.mcpCall) {
    if (
      owner.scopeDb.scope !== 'workspace' ||
      request.input.category !== 'already-decided-publication' ||
      request.preparedItem!.replay
    )
      throw new ControlProductPreconditionError();
    applyControlMcpItemSettlement(owner.scopeDb, request.preparedItem!.item, request.mcpCall);
  }
  if (request.preparedPublication)
    applyControlPublication(
      owner.scopeDb,
      request.itemPublication!,
      request.preparedPublication,
      workLifecycleOwner
    );
  else if (!plan.replay)
    applyControlProducts(
      sqlite,
      owner.productOwner,
      [{ kind: 'turn', expectedRevision: plan.head.revision, record: plan.head.record }],
      request.preparedEntries ?? [],
      workLifecycleOwner
    );
  return {
    version: CONTROL_WORKER_VERSION,
    id: request.id,
    status: 'ok',
    ...(request.operation === 'item'
      ? { operation: 'item' as const, result: request.preparedItem!.item }
      : { operation: 'event' as const, result: request.preparedEvent!.event }),
  };
}

function refuseSplitMutation(
  owner: OwnedDatabase,
  _sqlite: Database.Database,
  _request: SqlRequest<'worker-image' | 'runtime-target' | 'worker-storage-binding'>
): ControlWorkerReply {
  if (owner.scopeDb?.scope !== 'core') throw new ControlProductPreconditionError();
  // Split commands use the admitted NanoHost owner. The mixed decisions require the
  // original Core and Native acknowledgements before they can enter either writer.
  throw new ServerOwnerAdmissionError('recovery-required');
}

function applyRecoveryCaptureState(
  owner: OwnedDatabase,
  _sqlite: Database.Database,
  request: SqlRequest<'recovery-capture' | 'recovery-capture-pin'>
): ControlWorkerReply {
  if (owner.scopeDb?.scope !== 'workspace') throw new ControlProductPreconditionError();
  if (request.operation === 'recovery-capture-pin')
    applyControlRecoveryCapturePin(owner.scopeDb, request.input);
  else applyControlRecoveryCapture(owner.scopeDb, request.input);
  return {
    version: CONTROL_WORKER_VERSION,
    id: request.id,
    status: 'ok',
    operation: request.operation,
  };
}

/** Applies only the synchronous deciding body on the owning FULL transaction. */
const transactionHandlers: {
  [Op in SqlOperation]: (
    owner: OwnedDatabase,
    sqlite: Database.Database,
    request: SqlRequest<Op>
  ) => ControlWorkerReply;
} = {
  'schema-application'(owner, sqlite, request) {
    if (!request.preparedSchemaApplication || owner.scopeDb?.scope !== 'workspace')
      throw new ControlProductPreconditionError();
    apply(sqlite, request.preparedSchemaApplication.statements);
    if (request.preparedSchemaApplication.receiptRecord) {
      insertWorkspaceCommandRequestRowInTx(
        sqlite,
        owner.scopeDb.workspaceId,
        request.preparedSchemaApplication.receiptRecord
      );
    }
    return {
      version: CONTROL_WORKER_VERSION,
      id: request.id,
      status: 'ok',
      operation: 'schema-application',
      result: request.preparedSchemaApplication.result,
    };
  },
  transition(owner, sqlite, request) {
    let result:
      | ControlAdmissionResult
      | ControlKnowledgeAdmissionResult
      | CoreSchedulerResult
      | null;
    if ('kind' in request.transition && request.transition.kind === 'command-receipt') {
      const input = request.preparedCommandReceipt;
      if (!input) throw new ControlProductPreconditionError();
      const scope = input.stage === 'record' ? input.receipt.scope : input.scope;
      const db = 'userId' in scope ? nativeUserDb(owner, scope.userId) : owner.scopeDb;
      if (!db) throw new ControlProductPreconditionError();
      result = applyControlAdmission(db, input);
      pruneSettledDecidingReceiptsInTx(db.sqlite, {
        ownerKind:
          'userId' in scope
            ? 'user-idempotency-requests'
            : 'coreId' in scope
              ? 'core-idempotency-requests'
              : 'workspace-idempotency-requests',
        nowIso: input.stage === 'record' ? input.receipt.createdAt : input.referenceTime,
        maxDeleteRows: 10_000,
      });
    } else if ('kind' in request.transition && request.transition.kind === 'scheduler-work') {
      if (owner.scopeDb?.scope !== 'core' || !request.preparedSchedulerAdmission)
        throw new ControlProductPreconditionError();
      result = applyControlAdmission(owner.scopeDb, {
        kind: 'scheduler-work',
        input: request.preparedSchedulerAdmission,
      });
    } else if ('kind' in request.transition) {
      if (!owner.scopeDb || !owner.productOwner) throw new ControlProductPreconditionError();
      result = applyControlAdmission(owner.scopeDb, request.transition);
    } else {
      if (!owner.productOwner) throw new ControlProductPreconditionError();
      result = applyControlAdmission(
        sqlite,
        owner.productOwner,
        request.transition,
        request.preparedEntries ?? [],
        workLifecycleOwner
      );
    }
    if (result && 'replayed' in result && !result.replayed && owner.scopeDb?.scope === 'workspace')
      for (const threadId of archivedThreads(request)) {
        if (!request.preparedPending) throw new ControlProductPreconditionError();
        assertControlPendingArchive(owner.scopeDb, threadId, request.preparedPending);
      }
    if (result && 'replayed' in result && !result.replayed && 'products' in request.transition)
      for (const command of request.transition.pending ?? []) {
        if (owner.scopeDb?.scope !== 'workspace') throw new ControlProductPreconditionError();
        applyControlPendingCommand(
          owner.scopeDb,
          command,
          request.preparedPending ?? { entries: [], dependencies: [] }
        );
      }
    return {
      version: CONTROL_WORKER_VERSION,
      id: request.id,
      status: 'ok',
      operation: 'transition',
      result,
    };
  },
  item: applyEntryAppend,
  event: applyEntryAppend,
  products(owner, sqlite, request) {
    if (!owner.productOwner) throw new ControlProductPreconditionError();
    if (request.transition.agentStart) {
      if (owner.scopeDb?.scope !== 'workspace') throw new ControlProductPreconditionError();
      workLifecycleOwner.startAgent(
        sqlite,
        owner.scopeDb.workspaceId,
        request.transition.agentStart
      );
    } else {
      applyControlProducts(
        sqlite,
        owner.productOwner,
        request.transition.products,
        request.preparedEntries ?? [],
        workLifecycleOwner
      );
    }
    if (owner.scopeDb?.scope === 'workspace')
      for (const threadId of archivedThreads(request)) {
        if (!request.preparedPending) throw new ControlProductPreconditionError();
        assertControlPendingArchive(owner.scopeDb, threadId, request.preparedPending);
      }
    for (const command of request.transition.pending ?? []) {
      if (owner.scopeDb?.scope !== 'workspace') throw new ControlProductPreconditionError();
      applyControlPendingCommand(
        owner.scopeDb,
        command,
        request.preparedPending ?? { entries: [], dependencies: [] }
      );
    }
    for (const inputJson of request.transition.journalIntents ?? []) {
      if (owner.scopeDb?.scope !== 'workspace') throw new ControlProductPreconditionError();
      applyControlExecutionJournal(
        owner.scopeDb,
        { kind: 'intent', inputJson },
        requireOriginalWorkspaceTurnOwner
      );
    }
    return {
      version: CONTROL_WORKER_VERSION,
      id: request.id,
      status: 'ok',
      operation: 'products',
    };
  },
  publication(owner, _sqlite, request) {
    if (!owner.scopeDb || !request.preparedPublication) throw new ControlProductPreconditionError();
    applyControlPublication(
      owner.scopeDb,
      request.input,
      request.preparedPublication,
      workLifecycleOwner
    );
    return {
      version: CONTROL_WORKER_VERSION,
      id: request.id,
      status: 'ok',
      operation: 'publication',
    };
  },
  'workspace-queue-input'(owner, _sqlite, request) {
    if (owner.scopeDb?.scope !== 'workspace' || !request.preparedWorkspaceQueueInput)
      throw new ControlProductPreconditionError();
    commitWorkspaceQueueInputBatch(owner.scopeDb, request.preparedWorkspaceQueueInput);
    return {
      version: CONTROL_WORKER_VERSION,
      id: request.id,
      status: 'ok',
      operation: 'workspace-queue-input',
      result: null,
    };
  },
  pending(owner, _sqlite, request) {
    if (owner.scopeDb?.scope !== 'workspace') throw new ControlProductPreconditionError();
    const result =
      'plan' in request.input
        ? applyControlPendingPlan(
            owner.scopeDb,
            owner.productOwner!,
            request.preparedPlan ?? throwPlanUnprepared(),
            CONTROL_RECEIPT_WRITERS,
            applyControlAdmission
          )
        : applyControlPendingTransition(
            owner.scopeDb,
            request.input,
            request.preparedPending ?? { entries: [], dependencies: [] },
            CONTROL_RECEIPT_WRITERS,
            applyControlAdmission,
            request.preparedTerminal,
            workLifecycleOwner
          );
    return {
      version: CONTROL_WORKER_VERSION,
      id: request.id,
      status: 'ok',
      operation: 'pending',
      result,
    };
  },
  journal(owner, _sqlite, request) {
    if (owner.scopeDb?.scope !== 'workspace') throw new ControlProductPreconditionError();
    const workspace = owner.scopeDb;
    const input = request.input;
    const resultJson =
      input.kind === 'task-retirement'
        ? (() => {
            if (!request.nanoHostPeers || workspace.workspaceId !== input.workspaceId)
              throw new ControlProductPreconditionError();
            return withWorkspaceNanoHostProof(
              workspace,
              request.nanoHostPeers,
              ({ core, native }) => {
                if (
                  readWorkspaceLifecycle(core.sqlite, input.workspaceId)?.generation !==
                  input.dbGeneration
                )
                  throw new ControlProductPreconditionError();
                return JSON.stringify(
                  workLifecycleOwner.consumeTaskRetirement(
                    workspace.sqlite,
                    native,
                    input,
                    new Date().toISOString()
                  )
                );
              }
            );
          })()
        : input.kind === 'admit-sandbox-turn' || input.kind === 'record-sandbox-turn-session'
          ? (() => {
              if (!request.nanoHostPeers) throw new ControlProductPreconditionError();
              const { reservation } = input;
              return withWorkspaceNanoHostProof(
                workspace,
                request.nanoHostPeers,
                ({ core, native }) => {
                  const lifecycle = readWorkspaceLifecycle(core.sqlite, reservation.workspaceId);
                  if (
                    lifecycle?.state !== 'active' ||
                    lifecycle.generation !== reservation.dbGeneration ||
                    workspace.workspaceId !== reservation.workspaceId
                  )
                    throw new ControlProductPreconditionError();
                  if (input.kind === 'record-sandbox-turn-session') {
                    const proof = readSandboxTurnSession(native, reservation, input.digest);
                    if (!proof) throw new ControlProductPreconditionError();
                    workLifecycleOwner.recordSandboxTurnSessionReport(workspace.sqlite, {
                      reservation,
                      participantId: proof.participantId,
                      sessionRef: `sha256:${input.digest}`,
                      nativeReceipt: proof.receiptDigest,
                      timestamp: new Date().toISOString(),
                    });
                    return 'null';
                  }
                  const attempt = requireSchedulerExecutionAttempt(
                    core,
                    reservation.attemptId,
                    'runtime.launch'
                  );
                  const proof = readSandboxTurnAdmission(native, reservation);
                  if (
                    !proof?.retainedStorage ||
                    !attempt.inputRef ||
                    attempt.backendId !== 'nanohost' ||
                    !attempt.launchId ||
                    attempt.workspaceId !== reservation.workspaceId ||
                    attempt.threadId !== reservation.threadId ||
                    attempt.turnId !== reservation.turnId
                  )
                    throw new ControlProductPreconditionError();
                  if (input.readback) {
                    return JSON.stringify(
                      workLifecycleOwner.assertSandboxTurnRunning(
                        workspace.sqlite,
                        reservation,
                        proof.participantId
                      )
                    );
                  }
                  return JSON.stringify(
                    workLifecycleOwner.admitTurn(workspace.sqlite, {
                      ...reservation,
                      launch: {
                        launchId: attempt.launchId,
                        packageSnapshotId: attempt.inputRef,
                        retainedStorage: proof.retainedStorage,
                      },
                      sessionRef: reservation.requestedSession,
                      participantClaimRef: proof.originalKey,
                      sandboxAdmission: reservation,
                      sandboxParticipantId: proof.participantId,
                      ...(input.expectedContinuityBasis
                        ? { expectedContinuityBasis: input.expectedContinuityBasis }
                        : {}),
                      liveAuthority: true,
                      timestamp: new Date().toISOString(),
                    })
                  );
                }
              );
            })()
          : input.kind === 'aep-snapshot-record' ||
              input.kind === 'aep-snapshot-read-named' ||
              input.kind === 'aep-snapshot-require-by-id'
            ? workspace.workspaceId !== input.workspaceId
              ? (() => {
                  throw new ControlProductPreconditionError();
                })()
              : input.kind === 'aep-snapshot-record'
                ? JSON.stringify(
                    recordAgentEnvironmentPackageSnapshot(workspace, {
                      createdAt: input.createdAt,
                      environmentPackage: input.environmentPackage,
                    })
                  )
                : input.kind === 'aep-snapshot-read-named'
                  ? JSON.stringify(
                      findNamedAgentEnvironmentPackageSnapshot(
                        workspace,
                        input.workspaceId,
                        input.launchId,
                        input.snapshotId
                      )
                    )
                  : JSON.stringify(
                      requireAgentEnvironmentPackageSnapshot(
                        workspace,
                        input.workspaceId,
                        input.snapshotId
                      )
                    )
            : input.kind === 'retain-original-stop' || input.kind === 'retain-original-create'
              ? (() => {
                  if (!request.nanoHostPeers) throw new ControlProductPreconditionError();
                  return withWorkspaceNanoHostProof(
                    workspace,
                    request.nanoHostPeers,
                    ({ core, native }) =>
                      retainOriginalNanoHostStopInWorkspace(
                        workspace,
                        core,
                        native,
                        requireOriginalWorkspaceTurnOwner,
                        input
                      )
                  );
                })()
              : applyControlExecutionJournal(workspace, input, requireOriginalWorkspaceTurnOwner);
    return {
      version: CONTROL_WORKER_VERSION,
      id: request.id,
      status: 'ok',
      operation: 'journal',
      resultJson,
    };
  },
  goal(owner, _sqlite, request) {
    if (owner.scopeDb?.scope !== 'workspace' || !request.preparedGoal)
      throw new ControlProductPreconditionError();
    const result = applyControlGoalCommand(
      owner.scopeDb,
      request.input,
      CONTROL_RECEIPT_WRITERS,
      request.preparedGoal,
      workLifecycleOwner
    );
    return {
      version: CONTROL_WORKER_VERSION,
      id: request.id,
      status: 'ok',
      operation: 'goal',
      result,
    };
  },
  terminal(owner, _sqlite, request) {
    if (!owner.scopeDb || !owner.productOwner || !request.preparedTerminal)
      throw new ControlProductPreconditionError();
    const result = applyControlTerminal(
      owner.scopeDb,
      request.input,
      request.preparedTerminal,
      CONTROL_RECEIPT_WRITERS,
      false,
      workLifecycleOwner
    );
    return {
      version: CONTROL_WORKER_VERSION,
      id: request.id,
      status: 'ok',
      operation: 'terminal',
      result,
    };
  },
  review(owner, _sqlite, request) {
    if (owner.scopeDb?.scope !== 'workspace' || !request.preparedReview)
      throw new ControlProductPreconditionError();
    const result = applyControlReviewCommand(
      owner.scopeDb,
      request.input,
      CONTROL_RECEIPT_WRITERS,
      request.preparedReview
    );
    return {
      version: CONTROL_WORKER_VERSION,
      id: request.id,
      status: 'ok',
      operation: 'review',
      result,
    };
  },
  'backend-session'(owner, sqlite, request) {
    if (!request.simulatorCoreIdentity) throw new ControlProductPreconditionError();
    const input = request.input;
    if (input.kind !== 'materializing') {
      if (input.kind !== 'transition' && input.kind !== 'handoff')
        throw new ControlProductPreconditionError();
      const session = getWorkerBackendSession({ sqlite }, input.attemptId);
      if (!session) throw new ControlProductPreconditionError();
    }
    const result = withSimulatorCore(owner, request.simulatorCoreIdentity, (core) =>
      applyControlBackendSession(
        { sqlite },
        input,
        input.kind === 'materializing' ? requireNanoHostMaterialization(core, input) : undefined
      )
    );
    return {
      version: CONTROL_WORKER_VERSION,
      id: request.id,
      status: 'ok',
      operation: 'backend-session',
      result,
    };
  },
  'harness-lifecycle'(owner, _sqlite, request) {
    const { input, nanoHostAckPeer } = request;
    if (
      !nanoHostAckPeer ||
      (input.kind !== 'result.acknowledge' && input.kind !== 'operation.settle')
    )
      throw new ServerOwnerAdmissionError('recovery-required');
    const core = requireCurrentKernelOpening(owner, nanoHostAckPeer.openingRequestId);
    const idleAcknowledgedAt = withCurrentPeerRead(
      serverStoragePath(core.dataRoot, 'nanohost'),
      nanoHostAckPeer.ownerIdentity,
      (sqlite) => {
        if (input.kind === 'result.acknowledge') {
          acknowledgeNanoHostHarnessResult(core, input, { sqlite });
          return undefined;
        }
        return sqlite
          .transaction(() => {
            const original = inspectNanoHostIdleCloseConsumption(core, input, { sqlite });
            if (!original) return undefined;
            const evidence = ControlCoreIdleHarnessConsumptionInputSchema.parse({
              key: original.key,
              consumer: JSON.parse(original.consumer),
              observedAt: input.timestamp,
            });
            const { observedAt: _observedAt, ...witness } = evidence;
            return recordCoreIdleHarnessConsumptionInDb(core, evidence, () => witness).receipt
              .acknowledgedAt;
          })
          .deferred();
      }
    );
    return {
      version: CONTROL_WORKER_VERSION,
      id: request.id,
      status: 'ok',
      operation: 'harness-lifecycle',
      result: null,
      ...(idleAcknowledgedAt ? { idleAcknowledgedAt } : {}),
    };
  },
  'worker-control-heartbeat'(owner, sqlite, request) {
    const { content, nanoHostCoreIdentity } = request;
    if (!content || !nanoHostCoreIdentity) throw new ServerOwnerAdmissionError('recovery-required');
    const payload = ControlWorkerHeartbeatPayloadSchema.parse(
      JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(content))
    );
    return {
      version: CONTROL_WORKER_VERSION,
      id: request.id,
      status: 'ok',
      operation: request.operation,
      result: withNanoHostCore(owner, nanoHostCoreIdentity, (coreDb) =>
        applyControlWorkerHeartbeat({
          sqlite,
          coreDb,
          input: { ...request.input, payload },
        })
      ),
    };
  },
  'worker-control-record'(owner, sqlite, request) {
    const { content, nanoHostCoreIdentity, nanoHostInputPeer } = request;
    if (!content || !!nanoHostCoreIdentity === !!nanoHostInputPeer)
      throw new ServerOwnerAdmissionError('recovery-required');
    const payload = ControlWorkerRecordPayloadSchema.parse(
      JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(content))
    );
    const input = { ...request.input, payload };
    const reply = {
      version: CONTROL_WORKER_VERSION,
      id: request.id,
      status: 'ok',
      operation: request.operation,
    } as const;
    if (nanoHostInputPeer) {
      const core = requireCurrentKernelOpening(owner, nanoHostInputPeer.openingRequestId);
      const result = withCurrentPeerRead(
        serverStoragePath(core.dataRoot, 'nanohost'),
        nanoHostInputPeer.ownerIdentity,
        (native) =>
          native
            .transaction(() =>
              applyControlWorkerRecord({
                coreDb: core,
                sqlite: native,
                input,
                stage: 'input-proof',
              })
            )
            .deferred()
      );
      return { ...reply, result };
    }
    return {
      ...reply,
      result: withNanoHostCore(owner, nanoHostCoreIdentity!, (coreDb) =>
        applyControlWorkerRecord({ sqlite, coreDb, input })
      ),
    };
  },
  'worker-control-final-status'(owner, sqlite, request) {
    const { content, nanoHostFinal: stage } = request;
    if (!content || !stage) throw new ServerOwnerAdmissionError('recovery-required');
    const { byteLength: _byteLength, ...coordinates } = request.input;
    const input = ControlCoreNanoHostFinalInputSchema.parse({
      ...coordinates,
      payload: JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(content)),
    });
    let result: Extract<
      ControlWorkerReply,
      { status: 'ok'; operation: 'worker-control-final-status' }
    >['result'];
    if (stage.kind === 'settle') {
      result = withNanoHostCore(owner, stage.coreIdentity, (coreDb) => {
        const original = readOriginalNanoHostWorkerCoordinates(coreDb, sqlite, input);
        if (!original)
          throw new WorkerFinalStatusRefusal(
            'worker_control_unauthorized',
            'Worker control request is missing a valid sandbox token.',
            401
          );
        return applyControlWorkerFinalStatus({
          sqlite,
          original,
          input,
          decision: stage.decision,
        });
      });
    } else {
      const core = requireCurrentKernelOpening(owner, stage.openingRequestId);
      result = withCurrentPeerRead(
        serverStoragePath(core.dataRoot, 'nanohost'),
        stage.ownerIdentity,
        (native) =>
          native
            .transaction(() =>
              stage.kind === 'intake'
                ? {
                    kind: 'intake' as const,
                    value: admitNanoHostWorkerFinalInDb(core, input, native),
                  }
                : {
                    kind: 'observe' as const,
                    value: observeAcceptedNanoHostFinalInDb(core, input, native),
                  }
            )
            .deferred()
      );
    }
    return {
      version: CONTROL_WORKER_VERSION,
      id: request.id,
      status: 'ok',
      operation: request.operation,
      result,
    };
  },
  'worker-image': refuseSplitMutation,
  'runtime-target': refuseSplitMutation,
  'worker-storage-binding': refuseSplitMutation,
  'core-journal'(owner, _sqlite, request) {
    if (!request.v101) throw new ControlProductPreconditionError();
    const desiredBridge = createCoreJournalDesiredBridge(request.v101.expectedTenure);
    const journalPeers = (native?: Database.Database) => ({
      verifyNativeHandoffReceipt: createCoreJournalHandoffHooks(openCurrentPeerRead, native)
        .verifyNativeHandoffReceipt,
      verifyPhysicalEpochReplacementFence(
        _dataRoot: string,
        input: Parameters<
          import('./core-journal-codecs.js').CoreJournalWorkerHooks['verifyPhysicalEpochReplacementFence']
        >[1]
      ) {
        if (!native) return false;
        const history = readNanoHostPhysicalEpochHistory(native, {
          deploymentId: input.deploymentId,
          runtimeTargetId: input.targetId,
          physicalEpoch: input.originPhysicalEpoch,
        });
        if ('fenceRef' in input) {
          return (
            history?.fencedByEpoch === input.observingPhysicalEpoch &&
            history.fenceProofRef === input.fenceRef
          );
        }
        // T26 uses the retained qualification even after a later successor. The
        // original S12/S13 commit records the fenced incarnation independently of any Delete ACK.
        if (
          !history?.fencedByEpoch ||
          !history.fenceProofRef ||
          history.closedUpToGeneration < 1 ||
          history.closedUpToGeneration >= input.observingGeneration
        )
          return false;
        const stop = createNanoHostCoreReads(native).readOriginalStop(input.incarnationId);
        if (
          stop.state !== 'ready' ||
          stop.value?.ownerModule !== 'Execution' ||
          stop.value.objectName !== 'Sandbox' ||
          stop.value.committedState !== 'Stopped' ||
          stop.value.requestId !== null ||
          (stop.value.edgeId !== 'S12' && stop.value.edgeId !== 'S13')
        )
          return false;
        let intent: Record<string, unknown> | null;
        try {
          intent = JSON.parse(stop.value.intentJson);
        } catch {
          // An unreadable original cannot authorize omission of this Sandbox.
          return false;
        }
        return (
          intent?.sandboxRuntimeId === input.incarnationId &&
          intent.sandboxBindingRef === input.sandboxBindingRef &&
          intent.originPhysicalEpoch === input.originPhysicalEpoch &&
          intent.proofKind === 'host_fence_or_watermark'
        );
      },
      readAuthoritativeReadyFacts: createHostReadyFactsReader(
        owner,
        databases,
        withCurrentPeerRead,
        native
      ),
    });
    if (request.input.kind === 'sandbox-release-refusal')
      throw new ServerOwnerAdmissionError('recovery-required');
    if (isNanoHostResultInput(request.input)) {
      const file = lstatSync(owner.path, { throwIfNoEntry: false });
      if (
        owner.scopeDb?.scope !== 'core' ||
        owner.openingRequestId !== request.input.openingRequestId ||
        !file?.isFile() ||
        file.nlink !== 1 ||
        `${file.dev}:${file.ino}` !== owner.identity ||
        realpathSync(owner.path) !== owner.path
      )
        throw new ServerOwnerAdmissionError('recovery-required');
      const db = owner.scopeDb;
      const input = request.input;
      let result: string | null;
      if (input.kind === 'idle-delete-scope') {
        result = readCoreIdleDeleteScope(db, input.requestId);
      } else if (input.kind === 'retirement-inspection-scope') {
        result = readRetirementInspectionScope(db, input.requestId);
      } else {
        const nanoHostIdentity = request.context?.nanoHostOwnerIdentity;
        if (!nanoHostIdentity) throw new ServerOwnerAdmissionError('recovery-required');
        result = withCurrentPeerRead(
          serverStoragePath(db.dataRoot, 'nanohost'),
          nanoHostIdentity,
          (sqlite) =>
            sqlite
              .transaction(() => {
                if (input.kind === 'idle-delete-result')
                  return applyCoreIdleDeleteResult(db, input, sqlite);
                if (input.kind === 'retirement-inspection-intent') {
                  if (!request.v101) throw new ControlProductPreconditionError();
                  const v101 = request.v101;
                  return admitRetirementInspectionInDb(db, sqlite, input, desiredBridge, {
                    ...journalPeers(sqlite),
                    beforeWithdrawDecision: () =>
                      maybePauseSyncAtCutpoint('before-withdraw-decision', {
                        hostIncarnation: v101.hostIncarnation,
                        databaseKey: request.database,
                        commandId: request.id,
                        operation: request.operation,
                        originalKey: v101.originalKey,
                        decisionCell: stageCellFor(v101, 'outer-core-sql'),
                      }),
                    withFreshReadOnlyNative: <Value>(
                      nativePath: string,
                      read: (freshNative: Database.Database) => Value
                    ): Value => {
                      const freshNative = new Database(nativePath, { readonly: true });
                      try {
                        drizzle(freshNative).run(sql`PRAGMA query_only = ON`);
                        return drizzle(freshNative).transaction(() => read(freshNative), {
                          behavior: 'deferred',
                        });
                      } finally {
                        freshNative.close();
                      }
                    },
                  });
                }
                return receiveRetirementInspectionInDb(db, input, sqlite, desiredBridge);
              })
              .deferred()
        );
      }
      return {
        version: CONTROL_WORKER_VERSION,
        id: request.id,
        status: 'ok',
        operation: 'core-journal',
        result,
      };
    }
    if (owner.scopeDb?.scope !== 'core' || !request.v101)
      throw new ControlProductPreconditionError();
    const db = owner.scopeDb;
    const v101 = request.v101;
    const buildJournalHooks = (boundNativeSqlite?: Database.Database): CoreJournalWorkerHooks => ({
      ...journalPeers(boundNativeSqlite),
      beforeWithdrawDecision: () =>
        maybePauseSyncAtCutpoint('before-withdraw-decision', {
          hostIncarnation: v101.hostIncarnation,
          databaseKey: request.database,
          commandId: request.id,
          operation: request.operation,
          originalKey: v101.originalKey,
          decisionCell: stageCellFor(v101, 'outer-core-sql'),
        }),
      withFreshReadOnlyNative: <Value>(
        nativePath: string,
        read: (freshNative: Database.Database) => Value
      ): Value => {
        const freshNative = new Database(nativePath, { readonly: true });
        try {
          drizzle(freshNative).run(sql`PRAGMA query_only = ON`);
          return drizzle(freshNative).transaction(() => read(freshNative), {
            behavior: 'deferred',
          });
        } finally {
          freshNative.close();
        }
      },
    });
    const journalInput = request.input;
    let nativeIdentity =
      journalInput.kind === 'read-original-allocation'
        ? journalInput.ownerIdentity
        : request.context?.nanoHostOwnerIdentity;
    // Borrow the current Native peer once for Ready and all prior-Epoch proofs in this Sync.
    const applyingSync =
      journalInput.kind === 'host-desired-objects' && journalInput.mutation.kind === 'apply-sync';
    if (applyingSync && !nativeIdentity) {
      const path = serverStoragePath(db.dataRoot, 'nanohost');
      const peer = databases.get('server-owner:' + path);
      if (peer?.serverOwner === 'nanohost' && !peer.closing && !peer.poisoned)
        nativeIdentity = peer.identity;
    }
    const result =
      journalInput.kind === 'read-original-stop-workspace' ||
      journalInput.kind === 'read-original-create-workspace'
        ? readOriginalStopWorkspace(db, journalInput)
        : nativeIdentity
          ? withCurrentPeerRead(
              serverStoragePath(db.dataRoot, 'nanohost'),
              nativeIdentity,
              (sqlite) => {
                if (journalInput.kind === 'read-original-allocation')
                  return applyControlCoreJournal(
                    db,
                    journalInput,
                    desiredBridge,
                    buildJournalHooks(sqlite),
                    undefined,
                    undefined,
                    sqlite
                  );
                const nanoHostReads = createNanoHostCoreReads(sqlite);
                const input = journalInput;
                if (input.kind === 'undelivered-refusal-successor') {
                  if (!request.workspaceOwnerIdentity) throw new ControlProductPreconditionError();
                  return withCurrentPeerRead(
                    workspaceDbPath(db.dataRoot, input.workspaceId),
                    request.workspaceOwnerIdentity,
                    (workspace) => {
                      decideUndeliveredRefusalSuccessorInDb(
                        db,
                        sqlite,
                        bindWorkspaceSqlite(workspace, db.dataRoot, input.workspaceId),
                        input
                      );
                      return null;
                    }
                  );
                }
                if (input.kind === 'sandbox-release-refusal-handoff') {
                  const workspaceId = input.workspaceFence.workspaceId;
                  if (!request.workspaceOwnerIdentity) throw new ControlProductPreconditionError();
                  return withCurrentPeerRead(
                    workspaceDbPath(db.dataRoot, workspaceId),
                    request.workspaceOwnerIdentity,
                    (workspace) => {
                      handoffSandboxReleaseRefusalInDb(
                        db,
                        sqlite,
                        bindWorkspaceSqlite(workspace, db.dataRoot, workspaceId),
                        input,
                        desiredBridge,
                        buildJournalHooks(sqlite),
                        nanoHostReads
                      );
                      return null;
                    }
                  );
                }
                if (input.kind === 'idle-intent' || applyingSync) {
                  return sqlite
                    .transaction(() =>
                      applyControlCoreJournal(
                        db,
                        input,
                        desiredBridge,
                        buildJournalHooks(sqlite),
                        owner.runtimePolicy,
                        nanoHostReads,
                        sqlite,
                        request.context
                      )
                    )
                    .deferred();
                }
                return applyControlCoreJournal(
                  db,
                  input,
                  desiredBridge,
                  buildJournalHooks(sqlite),
                  owner.runtimePolicy,
                  nanoHostReads,
                  sqlite,
                  request.context
                );
              }
            )
          : applyControlCoreJournal(
              db,
              journalInput,
              desiredBridge,
              buildJournalHooks(),
              owner.runtimePolicy,
              undefined,
              undefined,
              request.context
            );
    return {
      version: CONTROL_WORKER_VERSION,
      id: request.id,
      status: 'ok',
      operation: 'core-journal',
      result,
    };
  },
  'local-identity'(owner, _sqlite, request) {
    if (owner.scopeDb?.scope !== 'core') throw new ControlProductPreconditionError();
    const result = applyControlLocalIdentity(owner.scopeDb, request.input);
    return {
      version: CONTROL_WORKER_VERSION,
      id: request.id,
      status: 'ok',
      operation: 'local-identity',
      result,
    };
  },
  'bootstrap-consume'(owner, _sqlite, request) {
    if (owner.scopeDb?.scope !== 'core') throw new ControlProductPreconditionError();
    const result = applyControlBootstrapConsume(owner.scopeDb, request.input);
    return {
      version: CONTROL_WORKER_VERSION,
      id: request.id,
      status: 'ok',
      operation: 'bootstrap-consume',
      result,
    };
  },
  'bootstrap-ensure'(owner, _sqlite, request) {
    if (owner.scopeDb?.scope !== 'core') throw new ControlProductPreconditionError();
    const result = applyControlBootstrapEnsure(owner.scopeDb, request.input);
    return {
      version: CONTROL_WORKER_VERSION,
      id: request.id,
      status: 'ok',
      operation: 'bootstrap-ensure',
      result,
    };
  },
  'access-token-lifecycle'(owner, _sqlite, request) {
    if (owner.scopeDb?.scope !== 'core') throw new ControlProductPreconditionError();
    const coreDb = owner.scopeDb;
    const result = applyControlAccessTokenLifecycle(
      coreDb,
      request.input,
      ({ actor, authentication, enabled, tokenId }) => {
        recordServerAuditEvent({
          coreDb,
          category: 'system',
          action: enabled ? 'auth.token.delegation.grant' : 'auth.token.delegation.revoke',
          actor,
          authentication,
          resource: `auth-token:${tokenId}`,
          outcome: 'succeeded',
          summary: enabled ? 'Operations delegation granted.' : 'Operations delegation revoked.',
        });
      }
    );
    return {
      version: CONTROL_WORKER_VERSION,
      id: request.id,
      status: 'ok',
      operation: 'access-token-lifecycle',
      result,
    };
  },
  'server-admin-token-default'(owner, _sqlite, request) {
    if (owner.scopeDb?.scope !== 'core') throw new ControlProductPreconditionError();
    // The existing native savepoint keeps current eligibility and the original upsert
    // together; no Main callback or later Audit joins this setting mutation.
    const result =
      isCanonicalUserActive(owner.scopeDb, request.input.ownerUserId) &&
      setDefaultServerAdminTokenId(owner.scopeDb, request.input.ownerUserId, request.input.tokenId);
    return {
      version: CONTROL_WORKER_VERSION,
      id: request.id,
      status: 'ok',
      operation: 'server-admin-token-default',
      result,
    };
  },
  'access-token-verification'(owner, _sqlite, request) {
    if (owner.scopeDb?.scope !== 'core') throw new ControlProductPreconditionError();
    const peer = request.nanoHostPeer;
    const core = peer ? requireCurrentKernelOpening(owner, peer.openingRequestId) : owner.scopeDb;
    const result = peer
      ? withCurrentPeerRead(
          serverStoragePath(core.dataRoot, 'nanohost'),
          peer.ownerIdentity,
          (native) =>
            native
              .transaction(() =>
                recordVerifiedOpenKitAccessTokenUse(core, request.input, (subject, now) => {
                  const original = readRetainedNanoHostSubmission(core, subject.attemptId);
                  if (!original?.lease.grant.bindingRef) return false;
                  const binding = inspectNanoHostWorkerBinding(native, original, {
                    sandboxBindingRef: original.lease.grant.bindingRef,
                    lineage: subject.lineage,
                  });
                  return (
                    binding.status === 'accepted' &&
                    nanoHostWorkerBindingLiveness(binding, now).status === 'accepted'
                  );
                })
              )
              .deferred()
        )
      : recordVerifiedOpenKitAccessTokenUse(core, request.input);
    return {
      version: CONTROL_WORKER_VERSION,
      id: request.id,
      status: 'ok',
      operation: 'access-token-verification',
      result,
    };
  },
  'remote-mcp-audit'(owner, _sqlite, request) {
    if (owner.scopeDb?.scope !== 'core') throw new ControlProductPreconditionError();
    const {
      userId,
      tokenId,
      authentication,
      operationId,
      requestId,
      outcome: requestOutcome,
    } = request.input;
    const token = tokenId ? getOpenKitAccessTokenRecord(owner.scopeDb, tokenId) : null;
    if (tokenId && (!token || token.ownerUserId !== userId))
      throw new ControlProductPreconditionError();
    recordServerAuditEvent({
      coreDb: owner.scopeDb,
      actor: token ? accessTokenActor(token) : { kind: 'user', id: userId },
      action: 'remote-mcp.request',
      authentication,
      resource: operationId ? `operation:${operationId}` : '/mcp',
      requestId,
      outcome: requestOutcome,
      summary: `remote-mcp request using Token ${tokenId}.`,
    });
    return {
      version: CONTROL_WORKER_VERSION,
      id: request.id,
      status: 'ok',
      operation: 'remote-mcp-audit',
      result: null,
    };
  },
  'standalone-audit'(owner, _sqlite, request) {
    if (owner.scopeDb?.scope !== 'workspace' && owner.scopeDb?.scope !== 'core')
      throw new ControlProductPreconditionError();
    const audit = request.preparedStandaloneAudit;
    if (!audit) throw new ControlProductPreconditionError();
    if (audit.stage === 'security.canary') {
      const core = owner.scopeDb;
      const identity = request.context?.nanoHostOwnerIdentity;
      if (core.scope !== 'core' || !identity) throw new ControlProductPreconditionError();
      withCurrentPeerRead(serverStoragePath(core.dataRoot, 'nanohost'), identity, (native) =>
        native
          .transaction(() => {
            if (!audit.canaryLineage || audit.canaryObservation !== undefined)
              throw new ControlProductPreconditionError();
            const canaryObservation = captureSecurityCanaryAuditObservation(
              core,
              native,
              audit.canaryLineage,
              request.context?.authenticatedCapabilityHash
            );
            if (!canaryObservation) throw new ControlProductPreconditionError();
            applyStandaloneAuditInDb(core, { ...audit, canaryObservation }, native);
          })
          .deferred()
      );
    } else {
      if (request.context?.nanoHostOwnerIdentity) throw new ControlProductPreconditionError();
      applyStandaloneAuditInDb(owner.scopeDb, audit);
    }
    return {
      version: CONTROL_WORKER_VERSION,
      id: request.id,
      status: 'ok',
      operation: 'standalone-audit',
      result: null,
    };
  },
  'resolved-agent-setup'(owner, _sqlite, request) {
    if (
      owner.scopeDb?.scope !== 'workspace' ||
      owner.scopeDb.workspaceId !== request.input.scopeWorkspaceId
    )
      throw new ControlProductPreconditionError();
    const result = applyResolvedAgentSetupInDb(owner.scopeDb, request.preparedResolvedSetup!);
    return {
      version: CONTROL_WORKER_VERSION,
      id: request.id,
      status: 'ok',
      operation: 'resolved-agent-setup',
      result,
    };
  },
  'user-notebook-stage': handleUserNotebookStage,
  'scoped-notebook-sql'(owner, _sqlite, request) {
    if (owner.scopeDb?.scope !== 'core') throw new ControlProductPreconditionError();
    applyScopedNotebookSqlInDb(owner.scopeDb, request.input);
    return {
      version: CONTROL_WORKER_VERSION,
      id: request.id,
      status: 'ok',
      operation: 'scoped-notebook-sql',
      result: null,
    };
  },
  'workspace-stage-review'(owner, _sqlite, request) {
    if (
      owner.scopeDb?.scope !== 'workspace' ||
      owner.scopeDb.workspaceId !== request.input.workspaceId
    )
      throw new ControlProductPreconditionError();
    applyWorkspaceStageReviewInDb(owner.scopeDb, request.input);
    return {
      version: CONTROL_WORKER_VERSION,
      id: request.id,
      status: 'ok',
      operation: 'workspace-stage-review',
      result: null,
    };
  },
  'workspace-recovery-decision'(owner, _sqlite, request) {
    if (
      owner.scopeDb?.scope !== 'workspace' ||
      owner.scopeDb.workspaceId !== request.input.workspaceId
    )
      throw new ControlProductPreconditionError();
    const result = applyWorkspaceRecoveryDecisionInDb(owner.scopeDb, request.input);
    return {
      version: CONTROL_WORKER_VERSION,
      id: request.id,
      status: 'ok',
      operation: 'workspace-recovery-decision',
      result,
    };
  },
  'workspace-takeover'(owner, _sqlite, request) {
    if (
      owner.scopeDb?.scope !== 'workspace' ||
      owner.scopeDb.workspaceId !== request.input.attempt.workspaceId
    )
      throw new ControlProductPreconditionError();
    const result = applyWorkspaceTakeoverInDb(owner.scopeDb, request.input);
    return {
      version: CONTROL_WORKER_VERSION,
      id: request.id,
      status: 'ok',
      operation: 'workspace-takeover',
      result,
    };
  },
  'workspace-capture'(owner, _sqlite, request) {
    if (
      owner.scopeDb?.scope !== 'workspace' ||
      owner.scopeDb.workspaceId !== request.input.identity.workspaceId
    )
      throw new ControlProductPreconditionError();
    // K8b: after preparation, at the deciding commit.
    if (request.nanoHostFinalGuard)
      requireNanoHostFinalCommitment(owner.scopeDb.dataRoot, request, request.nanoHostFinalGuard);
    const db = owner.scopeDb;
    const source = request.preparedWorkspaceCapture ?? null;
    const result = request.nanoHostPeers
      ? withWorkspaceNanoHostProof(db, request.nanoHostPeers, (proof) =>
          applyWorkspaceCaptureInDb(db, request.input, source, proof)
        )
      : applyWorkspaceCaptureInDb(db, request.input, source);
    return {
      version: CONTROL_WORKER_VERSION,
      id: request.id,
      status: 'ok',
      operation: 'workspace-capture',
      result,
    };
  },
  'workspace-baseline'(owner, _sqlite, request) {
    if (
      owner.scopeDb?.scope !== 'workspace' ||
      owner.scopeDb.workspaceId !== request.input.identity.workspaceId
    )
      throw new ControlProductPreconditionError();
    const db = owner.scopeDb;
    if (request.nanoHostPeers) {
      withWorkspaceNanoHostProof(db, request.nanoHostPeers, (proof) =>
        applyWorkspaceBaselineInDb(db, request.input, proof)
      );
    } else applyWorkspaceBaselineInDb(db, request.input);
    return {
      version: CONTROL_WORKER_VERSION,
      id: request.id,
      status: 'ok',
      operation: 'workspace-baseline',
      result: null,
    };
  },
  'workspace-backend-handoff'(owner, _sqlite, request) {
    if (
      owner.scopeDb?.scope !== 'workspace' ||
      owner.scopeDb.workspaceId !== request.input.workspaceId
    )
      throw new ControlProductPreconditionError();
    const result = applyWorkspaceBackendHandoffInDb(owner.scopeDb, request.input);
    return {
      version: CONTROL_WORKER_VERSION,
      id: request.id,
      status: 'ok',
      operation: 'workspace-backend-handoff',
      result,
    };
  },
  'workspace-review-finish'(owner, _sqlite, request) {
    if (
      owner.scopeDb?.scope !== 'workspace' ||
      owner.scopeDb.workspaceId !== request.input.workspaceId
    )
      throw new ControlProductPreconditionError();
    applyWorkspaceReviewFinishInDb(owner.scopeDb, request.input);
    return {
      version: CONTROL_WORKER_VERSION,
      id: request.id,
      status: 'ok',
      operation: 'workspace-review-finish',
      result: null,
    };
  },
  'workspace-review-decision'(owner, _sqlite, request) {
    if (
      owner.scopeDb?.scope !== 'workspace' ||
      owner.scopeDb.workspaceId !== request.input.workspaceId
    )
      throw new ControlProductPreconditionError();
    const result = applyWorkspaceReviewDecisionInDb(owner.scopeDb, request.input);
    return {
      version: CONTROL_WORKER_VERSION,
      id: request.id,
      status: 'ok',
      operation: 'workspace-review-decision',
      result,
    };
  },
  'security-trigger'(owner, _sqlite, request) {
    if (owner.scopeDb?.scope !== 'core') throw new ControlProductPreconditionError();
    const result = applySecurityTriggerInDb(owner.scopeDb, request.input);
    return {
      version: CONTROL_WORKER_VERSION,
      id: request.id,
      status: 'ok',
      operation: 'security-trigger',
      result,
    };
  },
  'automation-scanner'(owner, _sqlite, request) {
    if (owner.scopeDb?.scope !== 'workspace') throw new ControlProductPreconditionError();
    const core =
      request.input.action === 'definition' && request.input.actor
        ? openCoreReadDb(owner.scopeDb.dataRoot)
        : undefined;
    try {
      const result = applyAutomationScannerInDb(owner.scopeDb, request.input, core);

      return {
        version: CONTROL_WORKER_VERSION,
        id: request.id,
        status: 'ok',
        operation: 'automation-scanner',
        result,
      };
    } finally {
      core?.sqlite.close();
    }
  },
  'workspace-apply-plan'(owner, _sqlite, request) {
    if (
      owner.scopeDb?.scope !== 'workspace' ||
      owner.scopeDb.workspaceId !== request.input.workspaceId
    )
      throw new ControlProductPreconditionError();
    const result = recordWorkspaceApplyPlanInDb(owner.scopeDb, request.input);
    return {
      version: CONTROL_WORKER_VERSION,
      id: request.id,
      status: 'ok',
      operation: 'workspace-apply-plan',
      result,
    };
  },
  'execution-attempt'(owner, sqlite, request) {
    const input = request.input;
    let result: ControlExecutionAttemptResult;
    if (input.kind === 'simulator-final') {
      result = withSimulatorCore(owner, request.simulatorCoreIdentity, (core) =>
        applyNanoHostSimulatorFinalStatus(sqlite, core, input)
      );
    } else {
      if (owner.scopeDb?.scope !== 'core') throw new ControlProductPreconditionError();
      // A restart or capacity inspection is only a candidate. Recheck the physical evidence in the deciding turn.
      if (
        input.kind === 'close-without-effects' &&
        (input.cause === 'backend-busy' ||
          input.cause === 'restart-before-effects' ||
          input.cause === 'observation_limit_reached')
      ) {
        const core = owner.scopeDb;
        const attempt = requireSchedulerExecutionAttempt(core, input.attemptId);
        const busy = input.cause === 'backend-busy';
        if (
          busy &&
          attempt.backendId === 'nanohost' &&
          attempt.phase !== 'closed' &&
          (attempt.phase !== 'open' ||
            attempt.disposition !== 'not_accepted' ||
            attempt.operationId !== null ||
            attempt.deadline !== null ||
            attempt.terminalCause !== null)
        )
          throw new ExecutionAttemptRefusal('Capacity refusal no longer matches the open attempt.');
        if (attempt.backendId === 'nanohost' && attempt.phase === 'open') {
          const path = serverStoragePath(core.dataRoot, 'nanohost');
          const peer = databases.get(`server-owner:${path}`);
          if (
            !peer ||
            peer.serverOwner !== 'nanohost' ||
            peer.path !== path ||
            peer.closing ||
            peer.poisoned ||
            !withCurrentPeerRead(path, peer.identity, (native) =>
              drizzle(native).transaction(() =>
                busy
                  ? hasNoWorkerPlacement(native, input.attemptId)
                  : hasNanoHostAttemptPreEffectProof(core, input.attemptId, { sqlite: native })
              )
            )
          )
            throw new ExecutionAttemptRefusal(
              'Attempt closure requires current Native no-effect proof.'
            );
        }
      }
      result = request.nanoHostRecoveryClose
        ? applyNanoHostRecoveryClose(owner, request)
        : applyControlExecutionAttempt(
            owner.scopeDb,
            input,
            request.content,
            createHostReadyFactsReader(owner, databases, withCurrentPeerRead)
          );
    }
    return {
      version: CONTROL_WORKER_VERSION,
      id: request.id,
      status: 'ok',
      operation: 'execution-attempt',
      result,
    };
  },
  'recovery-source-reactivation'(owner, _sqlite, request) {
    if (!owner.scopeDb) throw new ControlProductPreconditionError();
    applyControlRecoverySourceReactivation(owner.scopeDb, request.input);
    return {
      version: CONTROL_WORKER_VERSION,
      id: request.id,
      status: 'ok',
      operation: 'recovery-source-reactivation',
      result: null,
    };
  },
  'recovery-target-preparation'(owner, _sqlite, request) {
    if (owner.scopeDb?.scope !== 'core') throw new ControlProductPreconditionError();
    applyControlRecoveryTargetPreparation(
      owner.scopeDb,
      request.input,
      request.preparedTargetProof
    );
    return {
      version: CONTROL_WORKER_VERSION,
      id: request.id,
      status: 'ok',
      operation: 'recovery-target-preparation',
      result: null,
    };
  },
  'private-workspace'(owner, _sqlite, request) {
    if (owner.scopeDb?.scope !== 'core') throw new ControlProductPreconditionError();
    if (
      request.input.action === 'register-move' &&
      readWorkspaceLifecycle(owner.scopeDb.sqlite, request.input.inventory.workspaceId)
    )
      throw new ControlProductPreconditionError();
    const result = applyControlPrivateWorkspaceInDb(
      owner.scopeDb,
      request.input,
      setUserPersonalWorkspaceIdInDb,
      insertKernelRequest
    );
    return {
      version: CONTROL_WORKER_VERSION,
      id: request.id,
      status: 'ok',
      operation: 'private-workspace',
      result,
    };
  },
  'recovery-target-registration'(owner, _sqlite, request) {
    if (owner.scopeDb?.scope !== 'core') throw new ControlProductPreconditionError();
    const result = applyControlRecoveryTargetRegistration(owner.scopeDb, request.input);
    return {
      version: CONTROL_WORKER_VERSION,
      id: request.id,
      status: 'ok',
      operation: 'recovery-target-registration',
      result,
    };
  },
  'workspace-deletion'(owner, _sqlite, request) {
    if (owner.scopeDb?.scope !== 'core') throw new ControlProductPreconditionError();
    const result = applyControlWorkspaceDeletion(owner.scopeDb, request.input, {
      recordReceipt: recordWorkspaceDeletionReceiptInDb,
    });
    return {
      version: CONTROL_WORKER_VERSION,
      id: request.id,
      status: 'ok',
      operation: 'workspace-deletion',
      result,
    };
  },
  'core-sharing'(owner, _sqlite, request) {
    if (owner.scopeDb?.scope !== 'core') throw new ControlProductPreconditionError();
    const result = applyControlCoreSharing(owner.scopeDb, request.input);
    return {
      version: CONTROL_WORKER_VERSION,
      id: request.id,
      status: 'ok',
      operation: 'core-sharing',
      result,
    };
  },
  'evaluation-candidate'(owner, _sqlite, request) {
    if (owner.scopeDb?.scope !== 'workspace') throw new ControlProductPreconditionError();
    const result = applyControlEvaluationCandidate(owner.scopeDb, request.input);
    return {
      version: CONTROL_WORKER_VERSION,
      id: request.id,
      status: 'ok',
      operation: 'evaluation-candidate',
      result,
    };
  },
  material(owner, _sqlite, request) {
    if (owner.scopeDb?.scope !== 'workspace' || !request.preparedMaterial)
      throw new ControlProductPreconditionError();
    const result = applyControlMaterialCommand(
      owner.scopeDb,
      request.preparedMaterial,
      CONTROL_RECEIPT_WRITERS
    );
    return {
      version: CONTROL_WORKER_VERSION,
      id: request.id,
      status: 'ok',
      operation: 'material',
      result,
    };
  },
  capability(owner, _sqlite, request) {
    const db = owner.scopeDb;
    if (!request.preparedCapability) throw new WorkerRawOutputAuthorityError();
    const result = isUserPolicyCommand(request.preparedCapability)
      ? applyControlUserPolicyCommand(
          nativeUserDb(owner, request.preparedCapability.userId),
          request.preparedCapability
        )
      : db?.scope === 'core'
        ? applyControlCoreCapabilityCommand(db, request.preparedCapability)
        : db?.scope === 'workspace'
          ? applyControlCapabilityCommand(
              db,
              request.preparedCapability,
              (goalId) => advanceGoalRevision(db, goalId),
              {
                receiptWriters: CONTROL_RECEIPT_WRITERS,
                applyControlAdmission,
              }
            )
          : (() => {
              throw new WorkerRawOutputAuthorityError();
            })();
    return {
      version: CONTROL_WORKER_VERSION,
      id: request.id,
      status: 'ok',
      operation: 'capability',
      result,
    };
  },
  'recovery-history'(owner, _sqlite, request) {
    if (owner.scopeDb?.scope !== 'workspace' || !request.preparedRecoveryHistory)
      throw new ControlProductPreconditionError();
    const done = applyControlRecoveryHistory(
      owner.scopeDb,
      request.preparedRecoveryHistory,
      CONTROL_RECEIPT_WRITERS,
      applyControlAdmission,
      workLifecycleOwner
    );
    return {
      version: CONTROL_WORKER_VERSION,
      id: request.id,
      status: 'ok',
      operation: 'recovery-history',
      done,
    };
  },
  'recovery-safety'(owner, _sqlite, request) {
    if (owner.scopeDb?.scope !== 'workspace' || !request.preparedRecoverySafety)
      throw new ControlProductPreconditionError();
    const result = applyControlRecoverySafety(
      owner.scopeDb,
      request.input,
      request.preparedRecoverySafety
    );
    return {
      version: CONTROL_WORKER_VERSION,
      id: request.id,
      status: 'ok',
      operation: 'recovery-safety',
      result,
    };
  },
  'recovery-move-out'(owner, _sqlite, request) {
    if (owner.scopeDb?.scope !== 'workspace') throw new ControlProductPreconditionError();
    applyControlRecoveryMoveOut(owner.scopeDb, request.input);
    return {
      version: CONTROL_WORKER_VERSION,
      id: request.id,
      status: 'ok',
      operation: 'recovery-move-out',
    };
  },
  'recovery-capture': applyRecoveryCaptureState,
  'recovery-capture-pin': applyRecoveryCaptureState,
  'recovery-cleanup'(owner, _sqlite, request) {
    if (owner.scopeDb?.scope !== 'workspace') throw new ControlProductPreconditionError();
    applyControlRecoveryCleanup(owner.scopeDb, request.input);
    return {
      version: CONTROL_WORKER_VERSION,
      id: request.id,
      status: 'ok',
      operation: 'recovery-cleanup',
    };
  },
  'thread-read-membership'(owner, _sqlite, request) {
    const { userId, workspaceId, threadId } = request.input;
    const userDb = nativeUserDb(owner, userId);
    const itemIds = request.preparedThreadReadItemIds;
    if (!itemIds) throw new ControlProductPreconditionError();
    applyControlThreadReadReceipt(userDb, workspaceId, threadId, itemIds);
    return {
      version: CONTROL_WORKER_VERSION,
      id: request.id,
      status: 'ok',
      operation: 'thread-read-membership',
    };
  },
  vault(owner, _sqlite, request) {
    if (!owner.scopeDb || (owner.scopeDb.scope !== 'core' && owner.scopeDb.scope !== 'workspace'))
      throw new ControlProductPreconditionError();
    const db = owner.scopeDb;
    const peers = request.nanoHostPeers;
    const runVaultBody = () =>
      db.scope === 'workspace' && peers
        ? withWorkspaceNanoHostProof(db, peers, (nanoHost) =>
            nanoHost.core.sqlite
              .transaction(() =>
                nanoHost.native
                  .transaction(() => applyControlVault(db, request.input, { nanoHost }))
                  .deferred()
              )
              .deferred()
          )
        : db.scope === 'core' && peers
          ? withCurrentPeerRead(
              serverStoragePath(db.dataRoot, 'nanohost'),
              peers.nanoHostIdentity,
              (native) =>
                native
                  .transaction(() =>
                    applyControlVault(db, request.input, {
                      nanoHost: { core: db, native },
                    })
                  )
                  .deferred()
            )
          : applyControlVault(db, request.input);
    const v101 = request.v101;
    const tenantCells = v101?.stagePlan
      ? v101.stagePlan.stages
          .filter((entry) => entry.stage === 'vault-tenant-sql')
          .map((entry) => entry.cell)
      : [];
    const result =
      v101 && db.scope === 'core'
        ? runWithActiveVaultStageContext(
            db.sqlite,
            {
              cell: tenantCells[0] ?? stageCellFor(v101, 'vault-tenant-sql'),
              tenantCells,
              outerCell: stageCellFor(v101, 'outer-core-sql'),
              deadline: v101.deadline,
              originalKey: v101.originalKey,
              stages: v101.stages,
              onAfterTenantCommit: () =>
                maybePauseSyncAtCutpoint('after-tenant-commit-before-outer-commit', {
                  hostIncarnation: v101.hostIncarnation,
                  databaseKey: request.database,
                  commandId: request.id,
                  operation: request.operation,
                  originalKey: v101.originalKey,
                  decisionCell: stageCellFor(v101, 'vault-tenant-sql'),
                }),
            },
            runVaultBody
          )
        : runVaultBody();
    return {
      version: CONTROL_WORKER_VERSION,
      id: request.id,
      status: 'ok',
      operation: 'vault',
      result,
    };
  },
  'nanohost-epoch-kernel'(owner, _sqlite, request) {
    return {
      version: CONTROL_WORKER_VERSION,
      id: request.id,
      status: 'ok',
      operation: 'nanohost-epoch-kernel',
      result: applyNanoHostEpochKernel(owner, request),
    };
  },
  'nanohost-first-submission'(owner, _sqlite, request) {
    return {
      version: CONTROL_WORKER_VERSION,
      id: request.id,
      status: 'ok',
      operation: 'nanohost-first-submission',
      result: withNanoHostDecisionPeers(owner, request, (core, nanoHost, workspace) => {
        const original = request.input;
        const session = getWorkerBackendSession({ sqlite: nanoHost }, original.attemptId);
        const target =
          session && getNanoHostRuntimeTarget({ sqlite: nanoHost }, session.runtimeTargetId);
        if (!target?.physicalEpoch || !target.connectionGeneration || !session)
          throw new ServerOwnerAdmissionError('recovery-required');
        const input = ControlNanoHostFirstSubmissionInputSchema.parse({
          ...original,
          placement: {
            runtimeTargetId: session.runtimeTargetId,
            identityId: target.identityId,
            deploymentId: session.deploymentId,
            physicalEpoch: session.originPhysicalEpoch,
            connectionGeneration: target.connectionGeneration,
          },
        });
        return admitNanoHostFirstSubmissionInDb(core, input, {
          nanoHost: { sqlite: nanoHost },
          workspace,
        });
      }),
    };
  },
  'nanohost-terminal-release'(owner, _sqlite, request) {
    return {
      version: CONTROL_WORKER_VERSION,
      id: request.id,
      status: 'ok',
      operation: 'nanohost-terminal-release',
      result: withNanoHostDecisionPeers(owner, request, (core, native, workspace) =>
        'scopes' in request.input
          ? applyCoreNanoHostAttemptAbandonmentInDb(core, request.input, {
              native,
              workspace,
            })
          : ('recoveryExpectedRevision' in request.input &&
                request.input.recoveryExpectedRevision !== undefined) ||
              !('workspaceSteps' in request.input)
            ? applyCoreNanoHostRecoveryReleaseInDb(core, request.input, {
                native,
                workspace,
              })
            : releaseCoreNanoHostTerminalInDb(core, request.input, {
                native,
                workspace,
                verifyDrainAndRevocation: (lease) =>
                  verifyNanoHostTerminalDrainAndRevocation(native, lease),
              })
      ),
    };
  },
  'repair-kernel'(owner, _sqlite, request) {
    const core = requireCurrentKernelOpening(owner, request.openingRequestId);
    return {
      version: CONTROL_WORKER_VERSION,
      id: request.id,
      status: 'ok',
      operation: 'repair-kernel',
      result: applyRepairWorkerCommand(core, owner.runtimePolicy, request.input),
    };
  },
  'server-work-kernel'(owner, _sqlite, request) {
    return {
      version: CONTROL_WORKER_VERSION,
      id: request.id,
      status: 'ok',
      operation: 'server-work-kernel',
      result: applyServerWorkKernel(owner, request),
    };
  },
  'server-work-owner'(owner, _sqlite, request) {
    assertCurrentServerWorkOwner(owner, request.openingRequestId);
    return {
      version: CONTROL_WORKER_VERSION,
      id: request.id,
      status: 'ok',
      operation: 'server-work-owner',
      result: applyServerWorkOwnerMutation(
        owner.sqlite,
        request.mutation,
        request.preparedServerWork
      ),
    };
  },
  'nanohost-owner'(owner, _sqlite, request) {
    return {
      version: CONTROL_WORKER_VERSION,
      id: request.id,
      status: 'ok',
      operation: 'nanohost-owner',
      result: applyNanoHostOwnerMutation(owner, request.openingRequestId, request.mutation),
    };
  },
  'communication-kernel'(owner, _sqlite, request) {
    return {
      version: CONTROL_WORKER_VERSION,
      id: request.id,
      status: 'ok',
      operation: 'communication-kernel',
      result: applyCommunicationKernel(owner, request),
    };
  },
  'communication-owner'(owner, _sqlite, request) {
    const file = lstatSync(owner.path, { throwIfNoEntry: false });
    if (
      owner.openingRequestId !== request.openingRequestId ||
      !file?.isFile() ||
      file.nlink !== 1 ||
      `${file.dev}:${file.ino}` !== owner.identity ||
      realpathSync(owner.path) !== owner.path
    )
      throw new ServerOwnerAdmissionError('recovery-required');
    const communication = owner.communication;
    if (!communication || !request.preparedCommunication)
      throw new ServerOwnerAdmissionError('recovery-required');
    return {
      version: CONTROL_WORKER_VERSION,
      id: request.id,
      status: 'ok',
      operation: 'communication-owner',
      result: applyCommunicationWriterCommand(
        owner.sqlite,
        readDataRootLayoutMarker(communication.dataRoot).deploymentId,
        request.preparedCommunication,
        Date.now,
        () => {
          const value = communication.expiryPolicy
            ? Atomics.load(communication.expiryPolicy, 0)
            : 0n;
          return value === 0n ? undefined : Number(value);
        }
      ),
    };
  },
  'nanohost-transport'(owner, _sqlite, request) {
    if (owner.scopeDb?.scope !== 'core') throw new ControlProductPreconditionError();
    if (request.input.kind !== 'lifecycle-audit' && request.input.kind !== 'decommission-audit')
      throw new ServerOwnerAdmissionError('recovery-required');
    const result = applyControlNanoHostTransport(owner.scopeDb, request.input);
    return {
      version: CONTROL_WORKER_VERSION,
      id: request.id,
      status: 'ok',
      operation: 'nanohost-transport',
      result,
    };
  },
  'better-auth'(owner, _sqlite, request) {
    if (owner.scopeDb?.scope !== 'core') throw new ControlProductPreconditionError();
    const coreDb = owner.scopeDb;
    const result = applyControlBetterAuth(
      coreDb,
      request.input,
      ({ actor, authentication, invitationId }) => {
        recordServerAuditEvent({
          coreDb,
          actor,
          authentication,
          category: 'system',
          action: 'user.registration-invite',
          resource: 'registration:' + invitationId,
          outcome: 'succeeded',
          summary: 'Registration invitation issued.',
        });
      }
    );
    return {
      version: CONTROL_WORKER_VERSION,
      id: request.id,
      status: 'ok',
      operation: 'better-auth',
      result,
    };
  },
  'app-kernel'(owner, _sqlite, request) {
    if (!request.appInput || !request.preparedApp) throw new ControlProductPreconditionError();
    const result =
      request.appInput.change.kind === 'format-journal'
        ? null
        : applyControlApp(appDatabase(owner), request.appInput, request.preparedApp);
    return {
      version: CONTROL_WORKER_VERSION,
      id: request.id,
      status: 'ok',
      operation: 'app-kernel',
      result,
    };
  },
  'boot-audit'(owner, sqlite, request) {
    if (owner.scopeDb?.scope !== 'core') throw new ControlProductPreconditionError();
    const audit = prepareAuditEventStatement(request.input);
    sqlite.prepare(audit.sql).run(...audit.parameters);
    return {
      version: CONTROL_WORKER_VERSION,
      id: request.id,
      status: 'ok',
      operation: 'boot-audit',
    };
  },
  'admin-recovery'(owner, _sqlite, request) {
    if (owner.scopeDb?.scope !== 'core') throw new ControlProductPreconditionError();
    const auditEventId = applyControlAdminRecovery(owner.scopeDb, request.input);
    return {
      version: CONTROL_WORKER_VERSION,
      id: request.id,
      status: 'ok',
      operation: 'admin-recovery',
      auditEventId,
    };
  },
  'worker-control-evidence'(owner, sqlite, request) {
    const file = lstatSync(owner.path, { throwIfNoEntry: false });
    if (
      owner.serverOwner !== 'nanohost' ||
      !file?.isFile() ||
      file.nlink !== 1 ||
      `${file.dev}:${file.ino}` !== owner.identity ||
      realpathSync(owner.path) !== owner.path
    )
      throw new ServerOwnerAdmissionError('recovery-required');
    const row = request.input;
    sqlite
      .prepare(`INSERT INTO worker_control_rejected_evidence (
    rejection_id, workspace_id, thread_id, turn_id, launch_id,
    package_snapshot_id, request_id, route, operation, error_code,
    http_status, message, rejected_at
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(
        row.rejectionId,
        row.workspaceId,
        row.threadId,
        row.turnId,
        row.launchId,
        row.packageSnapshotId,
        row.requestId,
        row.route,
        row.operation,
        row.errorCode,
        row.httpStatus,
        row.message,
        row.rejectedAt
      );
    return {
      version: CONTROL_WORKER_VERSION,
      id: request.id,
      status: 'ok',
      operation: 'worker-control-evidence',
    };
  },
  'generative-presentation'(owner, _sqlite, request) {
    if (owner.scopeDb?.scope !== 'workspace' || !request.preparedGenerativePresentation)
      throw new ControlProductPreconditionError();
    const presentationId = applyControlGenerativePresentation(
      owner.scopeDb,
      request.preparedGenerativePresentation
    );
    return {
      version: CONTROL_WORKER_VERSION,
      id: request.id,
      status: 'ok',
      operation: 'generative-presentation',
      presentationId,
    };
  },
  provenance(owner, _sqlite, request) {
    if (owner.scopeDb?.scope !== 'workspace' || !request.preparedProvenance)
      throw new ControlProductPreconditionError();
    const result =
      'disposition' in request.preparedProvenance
        ? request.preparedProvenance
        : recordWorkerRuntimeProvenanceMetadata(owner.scopeDb, request.preparedProvenance);
    return {
      version: CONTROL_WORKER_VERSION,
      id: request.id,
      status: 'ok',
      operation: 'provenance',
      result,
    };
  },
  observation(owner, sqlite, request) {
    if (!owner.productOwner || !owner.scopeDb) throw new ControlProductPreconditionError();
    if (!request.preparedObservation) throw new ControlProductPreconditionError();
    const result = applyControlWorkObservation(
      sqlite,
      owner.productOwner,
      request.preparedObservation,
      false,
      request.retainedProvenanceBytes
    );
    return {
      version: CONTROL_WORKER_VERSION,
      id: request.id,
      status: 'ok',
      operation: 'observation',
      result,
    };
  },
  'project-cleanup'(owner, _sqlite, request) {
    const { packageDigest, ...input } = ProjectWorkerBackendCleanupCommandSchema.parse(
      request.input
    );
    if (owner.scopeDb?.scope !== 'workspace' || input.workspaceId !== owner.scopeDb.workspaceId)
      throw new ControlProductPreconditionError();
    const pkg = findNamedAgentEnvironmentPackageSnapshot(
      owner.scopeDb,
      input.workspaceId,
      input.launchId,
      input.packageSnapshotId
    )?.snapshot;
    if (
      !pkg ||
      pkg.scope.threadId !== input.threadId ||
      pkg.scope.turnId !== input.turnId ||
      commandInputHash(pkg) !== packageDigest
    )
      throw new ControlProductPreconditionError();
    const result = projectWorkerBackendCleanupInDb(owner.scopeDb, {
      ...input,
      environmentPackage: pkg,
    });
    return {
      version: CONTROL_WORKER_VERSION,
      id: request.id,
      status: 'ok',
      operation: 'project-cleanup',
      result,
    };
  },
  write(owner, sqlite, request) {
    const receipt =
      request.receiptAction?.kind === 'workspace-lifecycle-receipts'
        ? request.receiptAction.insert
        : undefined;
    if (receipt?.command === 'workspace.lifecycle-delete') {
      const core = owner.scopeDb;
      const live = request.nanoHostPeers;
      const stopped = request.stoppedNanoHostIdentity;
      if (
        core?.scope !== 'core' ||
        !!live === !!stopped ||
        (live && live.coreIdentity !== owner.identity)
      )
        throw new ControlProductPreconditionError();
      const result = JSON.parse(receipt.responseJson);
      if (
        !Array.isArray(result?.volumeRefs) ||
        (stopped && !result.move) ||
        !isDeepStrictEqual(JSON.parse(receipt.scopeJson), {
          coreId: 'server',
          targetWorkspaceId: receipt.responseId,
        })
      )
        throw new ControlProductPreconditionError();
      // Live deletion holds both writers. A stopped MOVE instead holds the original root lock.
      const actual = withCurrentPeerRead(
        serverStoragePath(core.dataRoot, 'nanohost'),
        live?.nanoHostIdentity ?? stopped!,
        (native) => readWorkspaceStorageCleanupCensus({ sqlite: native }, receipt.responseId)
      );
      if (!isDeepStrictEqual(actual, result.volumeRefs))
        throw new ControlProductPreconditionError();
    } else if (request.nanoHostPeers || request.stoppedNanoHostIdentity)
      throw new ControlProductPreconditionError();
    if (request.workspaceRestore) {
      if (owner.scopeDb?.scope !== 'core') throw new ControlProductPreconditionError();
      applyWorkspaceRestorePublicationInDb(owner.scopeDb, request.workspaceRestore);
    }
    const results = apply(sqlite, request.statements);
    if (request.receiptAction) {
      applyControlWriteReceiptActionInTx(sqlite, owner.scopeDb?.scope, request.receiptAction);
    }
    return {
      version: CONTROL_WORKER_VERSION,
      id: request.id,
      status: 'ok',
      operation: 'write',
      results,
    };
  },
};

function applyRequest<Op extends SqlOperation>(
  operation: Op,
  owner: OwnedDatabase,
  sqlite: Database.Database,
  request: SqlRequest<Op>
): ControlWorkerReply {
  return transactionHandlers[operation](owner, sqlite, request);
}

/** Commits one ready request and its receipts before acknowledging the database write. */
function flush(owner: OwnedDatabase): void {
  unschedule(owner);
  // Publication is a sole FIFO barrier, outside SQL: rollback cannot leave an active memory marker.
  const request = readyHead(owner);
  if (!request) return;
  if (owner.poisoned) {
    refusePoisonedPending(owner);
    return;
  }
  if (request.v101) {
    const v101 = request.v101;
    const preWord = readDecisionWord(v101.decisionCell);
    const revoked =
      preWord.generation !== v101.decisionCell.generation || preWord.state === 'REVOKED';
    const expired = !revoked && !hasRemainingTime(v101.deadline);
    if (revoked || expired) {
      if (v101.stagePlan) {
        for (const entry of v101.stagePlan.stages) {
          finalizeCellPreDecidingNotCommitted(entry.cell);
        }
      }
      finalizeCellPreDecidingNotCommitted(v101.decisionCell);
      releaseContentPublications(owner.publications, request.preparedPublications ?? []);
      v101.decisionState = 'NOT_COMMITTED';
      v101.productWritten = false;
      v101.auditWritten = false;
      v101.classifiedOutcome = buildCandidateClassifiedOutcome({
        v101,
        provedNotStarted: true,
        reason: revoked ? 'revoked' : 'expired',
        auditWritten: false,
      });
      complete(owner, request, failure(request.id, 'precondition', 'not-committed'));
      schedule(owner);
      return;
    }
  }
  if (request.operation === 'runtime-policy-publication') {
    // A queued close fences later borrowing; its ACK waits for actual borrower termination.
    // Return continuations must remain dispatchable while this sole FIFO barrier is parked.
    let outcome: ControlWorkerReply;
    try {
      if (request.refusal || request.predecessorFailed || owner.poisoned)
        throw new ControlProductPreconditionError();
      if (owner.scopeDb?.scope !== 'core' || !owner.runtimePolicy)
        throw new ControlProductPreconditionError();
      if (!request.v101) {
        complete(owner, request, failure(request.id, 'invalid-request', 'not-committed'));
        schedule(owner);
        return;
      }
      const v101 = request.v101;
      const policyCell = v101.stagePlan ? stageCellFor(v101, 'policy-state') : v101.decisionCell;
      const decided = applyRuntimePolicyPublicationWithDecision(
        owner.runtimePolicy,
        request.input,
        {
          cell: policyCell,
          deadline: v101.deadline,
          originalKey: v101.originalKey,
        }
      );
      v101.stages.push(decided.stageOutcome);
      if (!decided.ok) {
        v101.decisionState = 'NOT_COMMITTED';
        v101.productWritten = false;
        v101.auditWritten = false;
        v101.classifiedOutcome = buildCandidateClassifiedOutcome({
          v101,
          provedNotStarted: true,
          reason: decided.reason,
          auditWritten: false,
        });
        complete(owner, request, failure(request.id, 'precondition', 'not-committed'));
        schedule(owner);
        return;
      }
      v101.decisionState = decided.mutated ? 'COMMITTED' : 'NOT_COMMITTED';
      v101.productWritten = decided.mutated;
      v101.auditWritten = false;
      outcome = {
        version: CONTROL_WORKER_VERSION,
        id: request.id,
        status: 'ok',
        operation: 'runtime-policy-publication',
        result: decided.result,
      };
      if (decided.mutated) {
        maybePauseSyncAtCutpoint('after-commit-before-reply', {
          hostIncarnation: v101.hostIncarnation,
          databaseKey: request.database,
          commandId: request.id,
          operation: request.operation,
          originalKey: v101.originalKey,
          decisionCell: policyCell,
        });
      }
      if (!isControlWorkerReply(outcome)) throw new ControlProductPreconditionError();
    } catch (error) {
      refuseSuccessors(owner, request);
      outcome =
        request.refusal ?? failure(request.id, failureCode(error, request), 'not-committed');
      if (request.v101) {
        finalizeCellPreDecidingNotCommitted(
          request.v101.stagePlan
            ? stageCellFor(request.v101, 'policy-state')
            : request.v101.decisionCell
        );
        request.v101.decisionState = 'NOT_COMMITTED';
        request.v101.productWritten = false;
        request.v101.auditWritten = false;
        request.v101.classifiedOutcome = buildCandidateClassifiedOutcome({
          v101: request.v101,
          provedNotStarted: true,
          error,
          auditWritten: false,
        });
      }
    }
    complete(owner, request, outcome);
    schedule(owner);
    return;
  }
  // Check replay and prepare the immutable proof only after earlier writers commit.
  if (
    !request.refusal &&
    !request.predecessorFailed &&
    archivedThreads(request).length > 0 &&
    owner.scopeDb?.scope === 'workspace'
  ) {
    // Both synchronous receipt reads and asynchronous proof failures stay with this scope.
    const refuse = (error: unknown) => {
      refuseSuccessors(owner, request);
      releaseContentPublications(owner.publications, request.preparedPublications ?? []);
      const code = failureCode(error, request);
      if (code === 'integrity') owner.poisoned = true;
      const domain = domainRefusal(request.operation, error, request);
      if (request.v101) {
        finalizeCellPreDecidingNotCommitted(request.v101.decisionCell);
        request.v101.decisionState = 'NOT_COMMITTED';
        request.v101.productWritten = false;
        request.v101.auditWritten = false;
        request.v101.classifiedOutcome = buildCandidateClassifiedOutcome({
          v101: request.v101,
          provedNotStarted: true,
          domain,
          error,
          auditWritten: false,
        });
      }
      complete(
        owner,
        request,
        domain ? { ...failure(request.id, 'precondition'), domain } : failure(request.id, code)
      );
      if (owner.poisoned) refusePoisonedPending(owner);
      else schedule(owner);
    };
    // Exact replay needs no new immutable proof; admission still verifies the original receipt.
    let retainedReceipt: unknown;
    try {
      retainedReceipt =
        request.operation === 'transition' &&
        'receipt' in request.transition &&
        hasActiveCommandRequestRow(
          owner.sqlite,
          request.transition.receipt.key,
          request.transition.receipt.createdAt
        );
    } catch (error) {
      refuse(error);
      return;
    }
    if (!retainedReceipt && !request.preparedPending) {
      request.ready = false;
      let preparation: Promise<void>;
      preparation = prepareControlPendingArchive(owner.scopeDb, owner.contentMount)
        .then((preparedPending) => {
          if (owner.poisoned || databases.get(request.database) !== owner)
            throw new ControlProductPreconditionError();
          Object.assign(request, { preparedPending, ready: true });
          schedule(owner);
        })
        .catch(refuse)
        .finally(() => owner.preparations.delete(preparation));
      request.preparation = preparation;
      owner.preparations.add(preparation);
      return;
    }
  }
  const publications = (request.preparedPublications ?? []).map(
    (path) => [path, owner.publications.get(path)] as const
  );
  releaseContentPublications(owner.publications, request.preparedPublications ?? []);
  // A completed parent barrier is shared only while an already admitted reference still owns it.
  for (const directory of request.preparedDirectories ?? []) {
    const shared = publications.filter(([path]) => dirname(path) === directory);
    if (shared.length && shared.every(([, publication]) => publication?.directorySynchronized))
      continue;
    try {
      const fd = openSync(
        directory,
        constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW
      );
      try {
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      for (const [, publication] of shared)
        if (publication) publication.directorySynchronized = true;
    } catch (error) {
      request.refusal ??= failure(request.id, failureCode(error, request));
      break;
    }
  }
  const refusal =
    request.refusal ??
    (request.predecessorFailed ? failure(request.id, 'precondition', 'not-committed') : undefined);
  if (refusal) {
    refuseSuccessors(owner, request);
    if (!request.protocolAudit || request.predecessorFailed) {
      if (request.v101 && !request.v101.classifiedOutcome) {
        finalizeCellPreDecidingNotCommitted(request.v101.decisionCell);
        request.v101.decisionState = 'NOT_COMMITTED';
        request.v101.productWritten = false;
        request.v101.auditWritten = false;
        request.v101.classifiedOutcome = buildCandidateClassifiedOutcome({
          v101: request.v101,
          provedNotStarted: true,
          domain: refusal.status === 'error' ? refusal.domain : undefined,
          auditWritten: false,
        });
      }
      complete(owner, request, refusal);
      schedule(owner);
      return;
    }
  }

  // v101 decision-word transaction execution path (W4, D1-W4, W5, W9, W10).
  if (request.v101) {
    const v101 = request.v101;
    const isRefusalAudit = Boolean(refusal && request.protocolAudit);
    const isTransportAudit =
      !isRefusalAudit &&
      request.operation === 'nanohost-transport' &&
      isNanoHostTransportAuditInput(request.input);
    const isAuditOnly =
      isRefusalAudit ||
      isTransportAudit ||
      request.operation === 'boot-audit' ||
      request.operation === 'standalone-audit';
    const sqlStage: CoreWriteCommitStageKind = isAuditOnly
      ? 'refusal-audit'
      : primarySqlStageFor(owner);
    const stageCell = v101.stagePlan ? stageCellFor(v101, sqlStage) : v101.decisionCell;
    let bodyStarted = false;
    const replayState = { exactReplayMatched: false };
    let replayReplyNotRetained = false;
    let verifiedNoWriteInTx = false;
    const isApplySync =
      !isRefusalAudit &&
      request.operation === 'core-journal' &&
      request.input.kind === 'host-desired-objects' &&
      request.input.mutation.kind === 'apply-sync';
    const isAdvanceWant =
      !isRefusalAudit &&
      request.operation === 'core-journal' &&
      request.input.kind === 'host-desired-objects' &&
      request.input.mutation.kind === 'advance-want';
    const isPumpOutbox =
      !isRefusalAudit &&
      request.operation === 'core-journal' &&
      request.input.kind === '__internal-pump-native-handoff-outbox';

    let receiptInsertedInTx = false;
    let coreWriteCommittedInTx = false;
    let piggybackedAcksAppliedInTx = false;
    const txResult = owner.writer.commitWithDecisionWord<ControlWorkerReply>(
      {
        cell: stageCell,
        deadline: v101.deadline,
        stage: sqlStage,
        originalKey: v101.originalKey,
        isVerifiedNoWrite:
          isApplySync || isAdvanceWant || isPumpOutbox
            ? createVerifiedNoWritePredicate(replayState)
            : undefined,
        onCutpoint: makeDecisionCutpointHook(v101, request, stageCell),
      },
      (sqlite) => {
        enforceWorkspaceLifecycleInTxHelper(
          owner,
          request,
          (dataRoot, workspaceId) => {
            const corePath = coreDbPath(dataRoot);
            if (!existsSync(corePath)) return undefined;
            const core = openCurrentPeerRead(corePath);
            try {
              return readWorkspaceLifecycle(core.sqlite, workspaceId)?.state;
            } finally {
              core.close();
            }
          },
          () => {
            throw new ControlProductPreconditionError();
          }
        );
        bodyStarted = true;
        if (isRefusalAudit) {
          apply(sqlite, [request.protocolAudit!]);
          return refusal!;
        }
        const ackOwnerKind: CoreWriteReceiptOwnerKind | null =
          isRefusalAudit || isPumpOutbox
            ? null
            : owner.serverOwner === 'nanohost'
              ? 'nanohost-native-original-owner'
              : owner.scopeDb?.scope === 'core'
                ? 'core-idempotency-requests'
                : owner.scopeDb?.scope === 'workspace'
                  ? 'workspace-idempotency-requests'
                  : null;
        // SUP-W1-KEYLESS-NO-RECEIPT-1214: Keyless writes carry no original key and write no deciding receipt.
        const writeReceiptOwnerKind: CoreWriteReceiptOwnerKind | null = v101.keyless
          ? null
          : ackOwnerKind;
        // A-7: the same operation table owns the address on both sides of the post.
        const tableKey = deriveTableOriginalKey(request);
        if (tableKey && (v101.keyless || !sameCoreWriteOriginalKey(v101.originalKey, tableKey))) {
          throw new NanoHostDesiredObjectsRefusal(
            'nanohost_object_protocol_fault',
            'The mutation must use its operation-table receipt address.'
          );
        }
        // A-R2: only the durable coordinate can order Sync calls, including after restart.
        let equalSync = false;
        if (
          request.operation === 'core-journal' &&
          request.input.kind === 'host-desired-objects' &&
          request.input.mutation.kind === 'apply-sync'
        ) {
          const { targetId, inventory } = request.input.mutation;
          const last = readNanoHostLastSync(sqlite, targetId);
          equalSync =
            !!last &&
            last.epoch === inventory.session.physicalEpoch &&
            last.generation === inventory.session.connectionGeneration &&
            last.seq === inventory.seq;
          if (
            last &&
            last.generation !== null &&
            (inventory.session.connectionGeneration < last.generation ||
              (last.epoch === inventory.session.physicalEpoch &&
                inventory.session.connectionGeneration === last.generation &&
                last.seq !== null &&
                inventory.seq < last.seq))
          ) {
            throw new NanoHostDesiredObjectsRefusal(
              'nanohost_object_sync_rejected',
              'Host inventory is older than the last committed Sync.'
            );
          }
        }
        if (writeReceiptOwnerKind !== null) {
          const existingReceipt = lookupDecidingReceiptInTx(
            sqlite,
            writeReceiptOwnerKind,
            v101.originalKey,
            v101.inputDigest
          );
          if (existingReceipt.status === 'input-conflict') {
            if (
              request.operation === 'core-journal' &&
              request.input.kind === 'host-desired-objects'
            ) {
              const mutation = request.input.mutation;
              if (mutation.kind === 'upsert' || mutation.kind === 'admit-sandbox-allocation') {
                const objectId =
                  mutation.kind === 'upsert' ? mutation.object.id : mutation.spec.incarnationId;
                const incomingKind = mutation.kind === 'upsert' ? mutation.object.kind : 'sandbox';
                const incomingSpec =
                  mutation.kind === 'upsert' ? mutation.object.spec : mutation.spec;
                const stored = readNanoHostDesiredObject(sqlite, mutation.targetId, objectId);
                if (
                  stored &&
                  (stored.kind !== incomingKind ||
                    stored.specDigest !== sha256CanonicalJson(incomingSpec))
                ) {
                  throw new NanoHostDesiredObjectsRefusal(
                    'nanohost_object_spec_conflict',
                    `Desired object ${objectId} has an immutable spec and cannot be rewritten.`
                  );
                }
              }
            }
            throw new CoreWriteReceiptConflictError(
              v101.originalKey,
              v101.inputDigest,
              existingReceipt.observedDigest
            );
          }
          if (existingReceipt.status === 'match') {
            replayState.exactReplayMatched = true;
            const replayed = extractReplayReplyFromReceipt(existingReceipt.receipt);
            if (isControlWorkerReply(replayed)) {
              let replayedReply = { ...replayed, id: request.id } as ControlWorkerReply;
              if (
                request.operation === 'core-journal' &&
                request.input.kind === 'image-intent' &&
                replayedReply.status === 'ok' &&
                replayedReply.operation === 'core-journal' &&
                typeof replayedReply.result === 'string'
              ) {
                const parsedRaw = JSON.parse(replayedReply.result) as unknown;
                const parsedAdmission = parseCoreImageIntentAdmissionResult(parsedRaw);
                const invocationJson = parsedAdmission
                  ? parsedAdmission.invocationJson
                  : replayedReply.result;
                const invObj = JSON.parse(invocationJson) as {
                  readonly ref?: {
                    readonly execution?: { readonly executionId?: unknown };
                    readonly stepId?: unknown;
                  };
                  readonly state?: unknown;
                };
                let stepState: unknown = parsedAdmission ? parsedAdmission.stepState : invObj.state;
                if (
                  typeof invObj.ref?.execution?.executionId === 'string' &&
                  typeof invObj.ref?.stepId === 'string'
                ) {
                  const liveRow = drizzle(sqlite).get<{ readonly state: string }>(sql`
                    SELECT state
                    FROM control_execution_steps
                    WHERE execution_id = ${invObj.ref.execution.executionId}
                      AND step_id = ${invObj.ref.stepId}
                  `);
                  if (liveRow !== undefined) stepState = liveRow.state;
                }
                if (!isCoreImageIntentStepState(stepState)) {
                  throw new ServerOwnerAdmissionError('corrupt');
                }
                replayedReply = {
                  ...replayedReply,
                  result: JSON.stringify({
                    admission: 'replay',
                    stepState,
                    invocationJson,
                  }),
                };
              }
              structuredClone(replayedReply);
              return replayedReply;
            }
            // R6 / RA07 / K8 (UB9): Exact replay whose reply was not retained (> 16 KiB UTF-8)
            // MUST NEVER re-run the handler and returns committed + replyNotRetained for ANY operation.
            replayReplyNotRetained = true;
            return buildReplyNotRetainedOkReply(request);
          }
        }
        if (equalSync)
          throw new NanoHostDesiredObjectsRefusal(
            'nanohost_object_sync_rejected',
            'The committed Sync has no retained receipt.'
          );
        // A-1: the exact receipt answers first; live tenure checks gate only a new effect.
        enforceHostTenureInTxHelper(
          owner,
          sqlite,
          request,
          databases,
          withCurrentPeerRead,
          owner.connectionSlots
        );
        if (request.operation === 'nanohost-owner') {
          const { mutation } = request;
          const close =
            mutation.kind === 'runtime-target-close'
              ? mutation
              : mutation.kind === 'runtime-target' && mutation.input.input.kind === 'close'
                ? mutation.input.input
                : null;
          if (close) {
            // A close can follow revocation, but it cannot name a different connection.
            const expected = v101.expectedTenure;
            if (expected) {
              const issuedId = owner.activeConnectionByTarget.get(close.targetId);
              const issued = issuedId && owner.connectionSlots.get(issuedId)?.issuedBinding;
              if (!isDeepStrictEqual(issued, expected)) {
                throw new HostTenureCheckRefusalError(
                  'tenure_mismatch',
                  'Close does not match the original Host connection.'
                );
              }
            }
            const occurrence = parseCloseOccurrenceKey(v101.originalKey.key);
            if (
              !occurrence ||
              occurrence.targetId !== close.targetId ||
              (occurrence.generation !== null && occurrence.generation !== close.closedGeneration)
            ) {
              throw new RuntimeTargetRefusal(
                'Close occurrence does not match the target generation.'
              );
            }
            // A-4: an allocation key without an embedded generation must name the exact issuing receipt.
            if (occurrence.generation === null) {
              const allocation = readDecidingReceiptRow(sqlite, 'nanohost-native-original-owner', {
                kind: 'transport-occurrence',
                scope: close.targetId,
                key: formatAllocationOccurrenceKey(close.targetId, occurrence.id),
              });
              const reply = allocation && extractReplayReplyFromReceipt(allocation);
              if (
                !isControlWorkerReply(reply) ||
                reply.status !== 'ok' ||
                reply.operation !== 'nanohost-owner' ||
                reply.result.kind !== 'runtime-target' ||
                reply.result.value.state !== 'ready' ||
                reply.result.value.value?.targetId !== close.targetId ||
                reply.result.value.value.connectionGeneration !== close.closedGeneration
              ) {
                throw new RuntimeTargetRefusal(
                  'Close occurrence has no matching allocation receipt.'
                );
              }
            }
          }
        }
        if (request.preparedSchemaApplication) {
          // The forecast granted the full exclusion set. Recheck after BEGIN IMMEDIATE
          // and receipt lookup, before history or even a piggybacked receipt write.
          const prepared = request.preparedSchemaApplication;
          prepared.validateInputs();
          const historyCell = stageCellFor(v101, 'history-publication');
          const decision = tryWorkerDecide(historyCell);
          if (!decision.won || !hasRemainingTime(v101.deadline)) {
            if (decision.won) sealDecisionFinal(historyCell, 'DECIDING', 'NOT_COMMITTED');
            throw new ControlProductPreconditionError();
          }
          try {
            prepared.publishHistory();
          } catch (error) {
            // SQL rollback cannot undo a partially published history.
            sealDecisionFinal(historyCell, 'DECIDING', 'UNKNOWN');
            v101.stages.push({
              stage: 'history-publication',
              disposition: 'unknown',
              originalKey: v101.originalKey,
            });
            throw error;
          }
          sealDecisionFinal(historyCell, 'DECIDING', 'COMMITTED');
          v101.stages.push({
            stage: 'history-publication',
            disposition: 'committed',
            originalKey: v101.originalKey,
          });
        }
        if (
          ackOwnerKind !== null &&
          !isApplySync &&
          !isAdvanceWant &&
          !isPumpOutbox &&
          v101.acknowledgedReceipts &&
          v101.acknowledgedReceipts.length > 0
        ) {
          // R6 / RA08 / RA09 / K8 (UB2): Piggyback caller ACK stamps AFTER exact-replay lookup
          // (so replays never consume or drop another request's ACK) and BEFORE maintenance/domain
          // work (so maintenance sees all already-delivered ACKs in the same transaction).
          acknowledgeDecidingReceiptsInTx(sqlite, ackOwnerKind, v101.acknowledgedReceipts);
          piggybackedAcksAppliedInTx = true;
        }
        const changesBefore =
          isApplySync || isAdvanceWant || isPumpOutbox
            ? (drizzle(sqlite).get<{ readonly c: number }>(sql`SELECT total_changes() AS c`)?.c ??
              0)
            : 0;
        const result = applyRequest(request.operation, owner, sqlite, request);
        if (!isControlWorkerReply(result)) throw new Error('Invalid database writer result.');
        structuredClone(result);
        if (result.status === 'ok') {
          const trackNoWrite = isApplySync || isAdvanceWant || isPumpOutbox;
          const changesAfter = trackNoWrite
            ? (drizzle(sqlite).get<{ readonly c: number }>(sql`SELECT total_changes() AS c`)?.c ??
              0)
            : 1;
          const hadChanges = trackNoWrite ? changesAfter > changesBefore : true;
          if (!hadChanges) {
            verifiedNoWriteInTx = true;
          } else {
            coreWriteCommittedInTx = true;
            if (
              !piggybackedAcksAppliedInTx &&
              ackOwnerKind !== null &&
              v101.acknowledgedReceipts &&
              v101.acknowledgedReceipts.length > 0
            ) {
              acknowledgeDecidingReceiptsInTx(sqlite, ackOwnerKind, v101.acknowledgedReceipts);
              piggybackedAcksAppliedInTx = true;
            }
            if (writeReceiptOwnerKind !== null) {
              recordDecidingReceiptInTx(sqlite, {
                ownerKind: writeReceiptOwnerKind,
                originalKey: v101.originalKey,
                inputDigest: v101.inputDigest,
                disposition: isAuditOnly ? 'audit-only-committed' : 'product-committed',
                stages: [
                  ...v101.stages,
                  { stage: sqlStage, disposition: 'committed', originalKey: v101.originalKey },
                ],
                replayReply: result,
                observedAt: new Date().toISOString(),
                replayRetentionMs: DEFAULT_CORE_WRITE_RECEIPT_RETENTION_MS,
              });
              receiptInsertedInTx = true;
            }
          }
        }
        return result;
      }
    );

    if (
      txResult.reason === 'committed' &&
      !verifiedNoWriteInTx &&
      !replayState.exactReplayMatched
    ) {
      v101.workerCountersDelta = {
        coreWrites: coreWriteCommittedInTx ? 1 : 0,
        receiptInserts: receiptInsertedInTx ? 1 : 0,
        fullTransactions: 1,
      };
    }

    // Schema has exactly two stages. Only history can have run before the SQL outcome.
    if (request.preparedSchemaApplication && v101.stages.length === 0) {
      finalizeCellPreDecidingNotCommitted(stageCellFor(v101, 'history-publication'));
      v101.stages.push({
        stage: 'history-publication',
        disposition: 'proved-not-committed',
        originalKey: v101.originalKey,
      });
    }
    v101.stages.push(txResult.stageOutcome);
    const { earlierCommitted, earlierUnknown } = summarizeEarlierStages(v101.stages);

    let outcome: ControlWorkerReply;
    let commitSucceeded = false;
    const checkpointBlocked = txResult.reason === 'checkpoint-pressure';

    // A-R2: the volatile census is diagnostic only. Receipt replay cannot publish it.
    if (
      (txResult.reason === 'committed' || txResult.reason === 'no-write-verified') &&
      txResult.value &&
      isApplySync &&
      !replayState.exactReplayMatched &&
      !replayReplyNotRetained &&
      request.operation === 'core-journal' &&
      request.input.kind === 'host-desired-objects' &&
      request.input.mutation.kind === 'apply-sync' &&
      txResult.value.status === 'ok' &&
      txResult.value.operation === 'core-journal' &&
      typeof txResult.value.result === 'string'
    ) {
      const parsedSync = JSON.parse(txResult.value.result) as {
        readonly kind?: unknown;
        readonly lastSync?: StoredHostDesiredSyncCoordinates;
        readonly untrackedObjects?: readonly HostObjectStatus[];
      };
      if (
        parsedSync.kind === 'apply-sync' &&
        parsedSync.lastSync &&
        Array.isArray(parsedSync.untrackedObjects)
      ) {
        const syncTargetId = request.input.mutation.targetId;
        const nextCoords = parsedSync.lastSync;
        const existingCensus = owner.hostCensusByTarget.get(syncTargetId);
        const censusAdvances =
          !existingCensus ||
          nextCoords.epoch !== existingCensus.lastSync.epoch ||
          (nextCoords.generation ?? 0) > (existingCensus.lastSync.generation ?? 0) ||
          ((nextCoords.generation ?? 0) === (existingCensus.lastSync.generation ?? 0) &&
            (nextCoords.seq ?? 0) >= (existingCensus.lastSync.seq ?? 0));
        if (censusAdvances) {
          owner.hostCensusByTarget.set(syncTargetId, {
            lastSync: nextCoords,
            untrackedObjects: parsedSync.untrackedObjects,
          });
        }
      }
    }

    if (txResult.reason === 'committed' && txResult.value) {
      commitSucceeded = true;
      outcome = txResult.value;
      if (piggybackedAcksAppliedInTx) {
        v101.acknowledgedReceiptsCommitted = true;
      }
      if (isRefusalAudit) {
        v101.decisionState = 'NOT_COMMITTED';
        v101.productWritten = false;
        v101.auditWritten = true;
        v101.classifiedOutcome = buildCandidateClassifiedOutcome({
          v101,
          provedNotStarted: false,
          domain: refusal?.status === 'error' ? refusal.domain : undefined,
          auditWritten: true,
        });
      } else if (replayState.exactReplayMatched) {
        v101.decisionState = 'COMMITTED';
        v101.productWritten = false;
        v101.auditWritten = false;
        v101.exactReplay = true;
        if (replayReplyNotRetained) v101.replyNotRetained = true;
      } else {
        v101.decisionState = 'COMMITTED';
        v101.productWritten = !isAuditOnly && !verifiedNoWriteInTx;
        v101.auditWritten = isAuditOnly;
      }
      maybePauseSyncAtCutpoint('after-commit-before-reply', {
        hostIncarnation: v101.hostIncarnation,
        databaseKey: request.database,
        commandId: request.id,
        operation: request.operation,
        originalKey: v101.originalKey,
        decisionCell: stageCell,
      });
    } else if (txResult.reason === 'no-write-verified' && txResult.value) {
      outcome = txResult.value;
      if (replayState.exactReplayMatched) {
        v101.decisionState = 'COMMITTED';
        v101.productWritten = false;
        v101.auditWritten = false;
        v101.exactReplay = true;
        if (replayReplyNotRetained) v101.replyNotRetained = true;
      } else {
        v101.decisionState = 'NOT_COMMITTED';
        v101.productWritten = false;
        v101.auditWritten = false;
        v101.verifiedNoWrite = true;
      }
    } else {
      const error = txResult.error;
      const unknown =
        earlierCommitted ||
        earlierUnknown ||
        txResult.stageOutcome.disposition === 'unknown' ||
        !owner.sqlite.open ||
        owner.sqlite.inTransaction;
      const code = error ? failureCode(error, request) : 'precondition';
      owner.poisoned = unknown || code === 'integrity';
      const domain =
        bodyStarted && !owner.poisoned && error
          ? domainRefusal(request.operation, error, request)
          : undefined;
      if (unknown) {
        v101.decisionState = 'UNKNOWN';
        v101.productWritten = isAuditOnly ? false : 'unknown';
        v101.auditWritten = isAuditOnly ? 'unknown' : false;
        outcome = failure(request.id, code === 'integrity' ? code : 'commit-unknown', 'unknown');
      } else {
        v101.decisionState = 'NOT_COMMITTED';
        v101.productWritten = false;
        v101.auditWritten = false;
        const effectiveReason =
          error instanceof VaultTenantStagePreCommitAbortError ? error.reason : txResult.reason;
        outcome = domain
          ? { ...failure(request.id, 'precondition', 'not-committed'), domain }
          : failure(
              request.id,
              effectiveReason === 'checkpoint-pressure' || effectiveReason === 'busy-before-start'
                ? 'busy'
                : code,
              'not-committed'
            );
      }
      v101.classifiedOutcome = buildCandidateClassifiedOutcome({
        v101,
        provedNotStarted: txResult.provedNotStarted,
        domain,
        error,
        reason:
          error instanceof VaultTenantStagePreCommitAbortError ? error.reason : txResult.reason,
        auditWritten: false,
      });
      const isolatedUnsupportedRecovery =
        request.operation === 'workspace-recovery-decision' &&
        request.input.action === 'decide' &&
        !request.barrier &&
        request.lanes.size === 0 &&
        error instanceof WorkspaceRecoveryDecisionRefusal &&
        error.code === 'unsupported_decision';
      const cleanRevokeOrExpiry =
        !unknown &&
        (txResult.reason === 'revoked' ||
          txResult.reason === 'expired' ||
          txResult.reason === 'authority-revoked' ||
          error instanceof VaultTenantStagePreCommitAbortError);
      if (
        !cleanRevokeOrExpiry &&
        !isolatedUnsupportedRecovery &&
        !isolatedSchemaRefusal(owner, request, outcome)
      ) {
        refuseSuccessors(owner, request);
      }
    }

    if (commitSucceeded || checkpointBlocked) {
      observeWorkerPressure(owner, commitSucceeded, outcome, databases.size);
    }
    complete(owner, request, outcome);
    if (owner.poisoned) refusePoisonedPending(owner);
    else schedule(owner);
    return;
  }

  // All write commands must arrive as v101 CoreWriteWireCommandEnvelope; fail closed if unframed.
  complete(owner, request, failure(request.id, 'invalid-request', 'not-committed'));
  if (owner.poisoned) refusePoisonedPending(owner);
  else schedule(owner);
}

/** Schedules one transaction per turn so other owners on the same thread can progress. */
function schedule(owner: OwnedDatabase): void {
  if (!owner.poisoned && readyHead(owner)) owner.immediate ??= setImmediate(() => flush(owner));
}

/** Drains accepted local work before an ordered close or maintenance request. */
async function drain(owner: OwnedDatabase): Promise<void> {
  while (owner.pending.length || owner.preparations.size) {
    const count = owner.pending.length;
    if (owner.poisoned) refusePoisonedPending(owner);
    else flush(owner);
    if (owner.pending.length < count) continue;
    // Ready predecessors must commit before a dependent preparation can finish; never await them first.
    const preparing = owner.pending
      .filter((request) => !request.ready)
      .map((request) => request.preparation!);
    if (preparing.length) await Promise.race(preparing);
    else if (owner.preparations.size) await Promise.all(owner.preparations);
  }
  unschedule(owner);
}

/** Includes accepted asynchronous preparation in ordered close/checkpoint/reclaim, without holding SQL across an await. */
function maintainDatabase(
  request: Extract<
    ControlWorkerRequest,
    { operation: 'close' | 'checkpoint' | 'reclaim' | 'recovery-seal' | 'app-kernel' }
  > & { readonly v101?: CoreWriteV101Context | undefined },
  owner: OwnedDatabase
): void {
  const v101 = request.v101;
  const sendMaintainReply = makeMaintainReplySender(request, replyV101, reply);
  if (
    request.operation === 'close' ||
    request.operation === 'recovery-seal' ||
    request.operation === 'app-kernel'
  )
    owner.closing = true;
  const finish = async () => {
    try {
      await drain(owner);
      if (request.operation === 'app-kernel') {
        if (owner.poisoned) throw new ControlProductPreconditionError();
        if (v101) {
          const isRollback = request.input.kind === 'rollback';
          const preCell = isRollback
            ? stageCellFor(v101, 'app-candidate-commit')
            : v101.decisionCell;
          const preWord = readDecisionWord(preCell);
          if (preWord.generation !== preCell.generation || preWord.state === 'REVOKED') {
            finalizeCellPreDecidingNotCommitted(preCell);
            if (isRollback) {
              finalizeCellPreDecidingNotCommitted(stageCellFor(v101, 'app-final-file-replace'));
            }
            throw new StagePreCommitAbortedError(
              isRollback ? 'app-candidate-commit' : 'workspace-sql',
              'revoked',
              isRollback
                ? 'App rollback revoked before candidate commit.'
                : 'App kernel command revoked before commit.'
            );
          }
          if (!hasRemainingTime(v101.deadline)) {
            finalizeCellPreDecidingNotCommitted(preCell);
            if (isRollback) {
              finalizeCellPreDecidingNotCommitted(stageCellFor(v101, 'app-final-file-replace'));
            }
            throw new StagePreCommitAbortedError(
              isRollback ? 'app-candidate-commit' : 'workspace-sql',
              'expired',
              isRollback
                ? 'App rollback expired before candidate commit.'
                : 'App kernel command expired before commit.'
            );
          }
        }
        const input = ControlAppInputSchema.parse(
          JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(request.content))
        );
        if (
          input.change.kind !== request.input.kind ||
          input.appId !== request.input.appId ||
          input.workspaceId !== request.input.workspaceId ||
          input.execution?.turnId !== request.input.turnId
        )
          throw new ControlProductPreconditionError();
        const db = appDatabase(owner);
        assertControlAppReceipt(db, input);
        assertAppAuthority(db);
        const current = owner.sqlite
          .prepare('SELECT app_revision AS appRevision,lifecycle FROM app_metadata WHERE app_id=?')
          .get(db.appId) as { appRevision: number; lifecycle: 'active' | 'retired' };
        if (input.change.kind !== 'rollback') throw new ControlProductPreconditionError();
        assertWritable(current);
        if (current.appRevision !== input.change.expectedAppRevision)
          throw new KernelCommandError('conflict', 'App revision is stale.', {
            path: 'expectedAppRevision',
            expectedRevision: input.change.expectedAppRevision,
            currentRevision: current.appRevision,
          });
        const rollbackChange = input.change;
        const selectedSnapshot = readLightAppSnapshots(db.dataRoot, db.workspaceId, db.appId).find(
          (snapshot) => snapshot.snapshotId === rollbackChange.snapshotId
        );
        if (
          !selectedSnapshot ||
          selectedSnapshot.digest !== input.change.snapshotDigest ||
          selectedSnapshot.schemaRevision !== input.change.schemaRevision ||
          selectedSnapshot.definitionVersion !== input.change.definitionVersion
        )
          throw new ControlProductPreconditionError();
        const candidate = input.change.candidate;
        const root = dirname(owner.path);
        const actual = lstatSync(candidate.path);
        if (
          !/^restore-[a-f0-9-]{36}\.sqlite$/.test(basename(candidate.path)) ||
          dirname(candidate.path) !== root ||
          realpathSync(candidate.path) !== candidate.path ||
          !actual.isFile() ||
          actual.isSymbolicLink() ||
          actual.nlink !== 1 ||
          String(actual.dev) !== candidate.dev ||
          String(actual.ino) !== candidate.ino ||
          actual.size !== candidate.size ||
          actual.mtimeMs !== candidate.mtimeMs ||
          actual.ctimeMs !== candidate.ctimeMs ||
          (actual.mode & 0o222) !== 0
        )
          throw new KernelCommandError('unavailable', 'App rollback candidate identity changed.');
        await changeVerifiedFileMode({
          path: candidate.path,
          expectedIdentity: `${candidate.dev}:${candidate.ino}`,
          expectedBytes: candidate.size,
          expectedMtimeMs: candidate.mtimeMs,
          expectedCtimeMs: candidate.ctimeMs,
          expectedMode: actual.mode & 0o777,
          mode: 0o600,
        });
        const sqlite = new Database(candidate.path, { fileMustExist: true, timeout: 1000 });
        let result: ReturnType<typeof applyControlApp>;
        try {
          sqlite.pragma('journal_mode = DELETE');
          sqlite.pragma('synchronous = FULL');
          sqlite.pragma('foreign_keys = ON');
          const identity = sqlite
            .prepare(
              'SELECT app_id AS appId,workspace_id AS workspaceId,schema_digest AS digest FROM app_metadata'
            )
            .get() as { appId: string; workspaceId: string; digest: string };
          if (
            identity.appId !== db.appId ||
            identity.workspaceId !== db.workspaceId ||
            identity.digest !== input.change.definitionVersion
          )
            throw new ControlProductPreconditionError();
          const candidateCell = v101 ? stageCellFor(v101, 'app-candidate-commit') : null;
          if (v101 && candidateCell) {
            const candidateDecision = tryWorkerDecide(candidateCell);
            if (!candidateDecision.won || !hasRemainingTime(v101.deadline)) {
              if (candidateDecision.won) {
                sealDecisionFinal(candidateCell, 'DECIDING', 'NOT_COMMITTED');
              } else {
                finalizeCellPreDecidingNotCommitted(candidateCell);
              }
              v101.stages.push({
                stage: 'app-candidate-commit',
                disposition: 'proved-not-committed',
                originalKey: v101.originalKey,
              });
              throw new StagePreCommitAbortedError(
                'app-candidate-commit',
                candidateDecision.won ? 'expired' : 'revoked',
                'App rollback candidate stage aborted before COMMIT.'
              );
            }
          }
          try {
            result = sqlite
              .transaction(() => applyControlApp({ ...db, sqlite }, input, {}))
              .immediate();
            if (v101 && candidateCell) {
              sealDecisionFinal(candidateCell, 'DECIDING', 'COMMITTED');
              v101.stages.push({
                stage: 'app-candidate-commit',
                disposition: 'committed',
                originalKey: v101.originalKey,
              });
            }
          } catch (candidateError) {
            if (v101 && candidateCell) {
              sealDecisionFinal(candidateCell, 'DECIDING', 'UNKNOWN');
              v101.stages.push({
                stage: 'app-candidate-commit',
                disposition: 'unknown',
                originalKey: v101.originalKey,
              });
            }
            throw candidateError;
          }
        } finally {
          sqlite.close();
        }
        // The bounded post-COMMIT proof is checked on a reopened handle before the candidate is renamed.
        const written = lstatSync(candidate.path);
        await changeVerifiedFileMode({
          path: candidate.path,
          expectedIdentity: `${candidate.dev}:${candidate.ino}`,
          expectedBytes: written.size,
          expectedMtimeMs: written.mtimeMs,
          expectedCtimeMs: written.ctimeMs,
          expectedMode: written.mode & 0o777,
          mode: 0o400,
        });
        const committedIdentity = lstatSync(candidate.path);
        const verified = new Database(candidate.path, {
          readonly: true,
          fileMustExist: true,
          timeout: 1000,
        });
        try {
          verified.pragma('query_only = ON');
          assertCommittedControlAppRollback({ ...db, sqlite: verified }, input);
        } finally {
          verified.close();
        }
        const currentCandidate = lstatSync(candidate.path);
        if (
          !currentCandidate.isFile() ||
          currentCandidate.isSymbolicLink() ||
          currentCandidate.nlink !== 1 ||
          String(currentCandidate.dev) !== String(committedIdentity.dev) ||
          String(currentCandidate.ino) !== String(committedIdentity.ino) ||
          currentCandidate.size !== committedIdentity.size ||
          currentCandidate.mtimeMs !== committedIdentity.mtimeMs ||
          currentCandidate.ctimeMs !== committedIdentity.ctimeMs ||
          realpathSync(candidate.path) !== candidate.path
        )
          throw new ControlProductPreconditionError();
        appDatabase(owner);
        if (v101) {
          const candidateCell = stageCellFor(v101, 'app-candidate-commit');
          const replaceCell = stageCellFor(v101, 'app-final-file-replace');
          if (replaceCell === candidateCell && v101.stagePlan === null) {
            throw new StagePreCommitAbortedError(
              'app-final-file-replace',
              'revoked',
              'App rollback file replacement requires an explicit distinct stage cell.'
            );
          }
          const replaceDecision = tryWorkerDecide(replaceCell);
          if (!replaceDecision.won || !hasRemainingTime(v101.deadline)) {
            if (replaceDecision.won) {
              sealDecisionFinal(replaceCell, 'DECIDING', 'NOT_COMMITTED');
            } else {
              finalizeCellPreDecidingNotCommitted(replaceCell);
            }
            v101.stages.push({
              stage: 'app-final-file-replace',
              disposition: 'proved-not-committed',
              originalKey: v101.originalKey,
            });
            throw new StagePreCommitAbortedError(
              'app-final-file-replace',
              replaceDecision.won ? 'expired' : 'revoked',
              'App final file replacement stage aborted before rename.'
            );
          }
        }
        // Keep the original reservation and closing boundary until replacement and bounded reopen finish.
        owner.sqlite.close();
        try {
          await publishVerifiedFileReplacement({
            sourcePath: candidate.path,
            destinationPath: owner.path,
            sourceIdentity: `${committedIdentity.dev}:${committedIdentity.ino}`,
            destinationIdentity: owner.identity,
            expectedBytes: committedIdentity.size,
            expectedMtimeMs: committedIdentity.mtimeMs,
            expectedCtimeMs: committedIdentity.ctimeMs,
            expectedMode: committedIdentity.mode & 0o777,
            mode: 0o600,
          });
          if (v101) {
            const replaceCell = stageCellFor(v101, 'app-final-file-replace');
            if (readDecisionWord(replaceCell).state === 'DECIDING') {
              sealDecisionFinal(replaceCell, 'DECIDING', 'COMMITTED');
            }
            v101.stages.push({
              stage: 'app-final-file-replace',
              disposition: 'committed',
              originalKey: v101.originalKey,
            });
            maybePauseSyncAtCutpoint('after-file-replace-before-commit', {
              hostIncarnation: v101.hostIncarnation,
              databaseKey: request.database,
              commandId: request.id,
              operation: request.operation,
              originalKey: v101.originalKey,
              decisionCell: replaceCell,
            });
          }
        } catch (replaceError) {
          if (v101) {
            const replaceCell = stageCellFor(v101, 'app-final-file-replace');
            if (readDecisionWord(replaceCell).state === 'DECIDING') {
              sealDecisionFinal(replaceCell, 'DECIDING', 'UNKNOWN');
            }
            v101.stages.push({
              stage: 'app-final-file-replace',
              disposition: 'unknown',
              originalKey: v101.originalKey,
            });
          }
          throw replaceError;
        }
        const reopened = new Database(owner.path, { fileMustExist: true, timeout: 1000 });
        try {
          assertCommittedControlAppRollback({ ...db, sqlite: reopened }, input);
          const physical = statSync(owner.path);
          const identity = `${physical.dev}:${physical.ino}`;
          const replacement = {
            ...owner,
            sqlite: reopened,
            writer: controlStoreFor(reopened),
            identity,
            closing: false,
          };
          identities.delete(owner.identity);
          identities.add(identity);
          databases.set(request.database, replacement);
          if (v101) {
            v101.decisionState = 'COMMITTED';
            v101.productWritten = true;
            v101.auditWritten = false;
            maybePauseSyncAtCutpoint('after-commit-before-reply', {
              hostIncarnation: v101.hostIncarnation,
              databaseKey: request.database,
              commandId: request.id,
              operation: request.operation,
              originalKey: v101.originalKey,
              decisionCell: stageCellFor(v101, 'app-final-file-replace'),
            });
          }
          sendMaintainReply({
            version: CONTROL_WORKER_VERSION,
            id: request.id,
            status: 'ok',
            operation: 'app-kernel',
            result,
            identity,
          });
        } catch (error) {
          reopened.close();
          throw error;
        }
      } else if (request.operation === 'close' || request.operation === 'recovery-seal') {
        if (!v101) {
          sendMaintainReply(failure(request.id, 'precondition'));
          return;
        }
        const decided = tryWorkerDecide(v101.decisionCell);
        if (!decided.won || !hasRemainingTime(v101.deadline)) {
          if (decided.won) {
            sealDecisionFinal(v101.decisionCell, 'DECIDING', 'NOT_COMMITTED');
          } else {
            finalizeCellPreDecidingNotCommitted(v101.decisionCell);
          }
          v101.decisionState = 'NOT_COMMITTED';
          v101.productWritten = false;
          v101.auditWritten = false;
          sendMaintainReply(failure(request.id, !decided.won ? 'precondition' : 'busy'));
          return;
        }
        closeWorkspaceProductReadHandles(owner.path);
        owner.sqlite.close();
        databases.delete(request.database);
        paths.delete(owner.path);
        identities.delete(owner.identity);
        if (request.operation === 'recovery-seal') {
          let digest: string | null = null;
          try {
            if (owner.poisoned || owner.scopeDb?.scope !== 'workspace')
              throw new ControlProductPreconditionError();
            const root = dirname(dirname(owner.path));
            syncCanonicalTree(root);
            digest = workspaceRecoveryCandidateDigest(root);
          } catch (error) {
            // Closing is proved; an unavailable seal must not resurrect the closed opening.
            failureCode(error, request);
          }
          if (v101) {
            sealDecisionFinal(v101.decisionCell, 'DECIDING', 'COMMITTED');
            v101.decisionState = 'COMMITTED';
            v101.productWritten = true;
            v101.auditWritten = false;
          }
          sendMaintainReply({
            version: CONTROL_WORKER_VERSION,
            id: request.id,
            status: 'ok',
            operation: 'recovery-seal',
            digest,
          });
        } else {
          if (v101) {
            sealDecisionFinal(v101.decisionCell, 'DECIDING', 'COMMITTED');
            v101.decisionState = 'COMMITTED';
            v101.productWritten = false;
            v101.auditWritten = false;
          }
          sendMaintainReply({
            version: CONTROL_WORKER_VERSION,
            id: request.id,
            status: 'ok',
            operation: 'close',
          });
        }
      } else if (owner.poisoned) sendMaintainReply(failure(request.id, 'unavailable'));
      else if (request.operation === 'checkpoint') {
        if (!v101) {
          sendMaintainReply(failure(request.id, 'precondition'));
          return;
        }
        const decided = tryWorkerDecide(v101.decisionCell);
        if (!decided.won || !hasRemainingTime(v101.deadline)) {
          if (decided.won) {
            sealDecisionFinal(v101.decisionCell, 'DECIDING', 'NOT_COMMITTED');
          } else {
            finalizeCellPreDecidingNotCommitted(v101.decisionCell);
          }
          v101.decisionState = 'NOT_COMMITTED';
          v101.productWritten = false;
          v101.auditWritten = false;
          sendMaintainReply(failure(request.id, !decided.won ? 'precondition' : 'busy'));
          return;
        }
        try {
          enforceWorkspaceLifecycleInTxHelper(
            owner,
            request,
            (dataRoot, workspaceId) => {
              const corePath = coreDbPath(dataRoot);
              if (!existsSync(corePath)) return undefined;
              const core = openCurrentPeerRead(corePath);
              try {
                return readWorkspaceLifecycle(core.sqlite, workspaceId)?.state;
              } finally {
                core.close();
              }
            },
            () => {
              throw new PreconditionError();
            }
          );
          if (request.truncate && owner.scopeDb?.scope !== 'workspace') {
            throw new PreconditionError();
          }
        } catch (error) {
          sealDecisionFinal(v101.decisionCell, 'DECIDING', 'NOT_COMMITTED');
          v101.decisionState = 'NOT_COMMITTED';
          v101.productWritten = false;
          v101.auditWritten = false;
          const code = failureCode(error, request);
          sendMaintainReply(
            failure(request.id, code === 'sql-failed' ? 'unavailable' : code, 'not-committed')
          );
          return;
        }
        if (request.truncate) {
          if (owner.scopeDb?.scope !== 'workspace') throw new PreconditionError();
          workLifecycleOwner.drainWorkspaceAgents(owner.sqlite, owner.scopeDb.workspaceId);
          const [result] = owner.sqlite.pragma('wal_checkpoint(TRUNCATE)') as [{ busy: number }];
          if (result.busy) {
            if (v101) {
              sealDecisionFinal(v101.decisionCell, 'DECIDING', 'NOT_COMMITTED');
              v101.decisionState = 'NOT_COMMITTED';
            }
            sendMaintainReply(failure(request.id, 'busy'));
            return;
          }
          // W5 leaves a standalone generation. Even a read-only membership query would
          // recreate WAL/SHM on a cold WAL database. The next writer restores WAL.
          const mode = owner.scopeDb.db.get<{ journal_mode: string }>(
            'PRAGMA journal_mode = DELETE'
          );
          if (mode.journal_mode !== 'delete') throw new PreconditionError();
        }
        const pressure = owner.writer.checkpoint();
        if (v101) {
          sealDecisionFinal(v101.decisionCell, 'DECIDING', 'COMMITTED');
          v101.decisionState = 'COMMITTED';
          v101.productWritten = false;
          v101.auditWritten = false;
        }
        sendMaintainReply({
          version: CONTROL_WORKER_VERSION,
          id: request.id,
          status: 'ok',
          operation: 'checkpoint',
          pressure,
        });
      } else {
        if (!v101) {
          sendMaintainReply(failure(request.id, 'precondition'));
          return;
        }
        const decided = tryWorkerDecide(v101.decisionCell);
        if (!decided.won || !hasRemainingTime(v101.deadline)) {
          if (decided.won) {
            sealDecisionFinal(v101.decisionCell, 'DECIDING', 'NOT_COMMITTED');
          } else {
            finalizeCellPreDecidingNotCommitted(v101.decisionCell);
          }
          v101.decisionState = 'NOT_COMMITTED';
          v101.productWritten = false;
          v101.auditWritten = false;
          sendMaintainReply(failure(request.id, !decided.won ? 'precondition' : 'busy'));
          return;
        }
        const complete = owner.writer.reclaim();
        if (v101) {
          sealDecisionFinal(v101.decisionCell, 'DECIDING', 'COMMITTED');
          v101.decisionState = 'COMMITTED';
          v101.productWritten = false;
          v101.auditWritten = false;
        }
        sendMaintainReply({
          version: CONTROL_WORKER_VERSION,
          id: request.id,
          status: 'ok',
          operation: 'reclaim',
          complete,
        });
      }
    } catch (error) {
      const code = failureCode(error, request);
      if (request.operation === 'app-kernel') {
        const hasStageCommittedOrUnknown = Boolean(
          v101?.stages.some((s) => s.disposition === 'committed' || s.disposition === 'unknown')
        );
        const unknown = !owner.sqlite.open || hasStageCommittedOrUnknown;
        if (unknown) owner.poisoned = true;
        else owner.closing = false;
        const domain = unknown ? undefined : domainRefusal('app-kernel', error);
        if (v101) {
          v101.decisionState = unknown ? 'UNKNOWN' : 'NOT_COMMITTED';
          v101.productWritten = unknown ? 'unknown' : false;
          v101.auditWritten = false;
        }
        const candidateOutcome = v101
          ? buildCandidateClassifiedOutcome({
              v101,
              provedNotStarted: !hasStageCommittedOrUnknown,
              domain,
              error,
              reason: error instanceof StagePreCommitAbortedError ? error.reason : undefined,
              auditWritten: false,
            })
          : undefined;
        sendMaintainReply(
          domain
            ? { ...failure(request.id, 'precondition'), domain }
            : failure(
                request.id,
                unknown ? 'commit-unknown' : code,
                unknown ? 'unknown' : 'not-committed'
              ),
          candidateOutcome
        );
      } else {
        if (v101) {
          v101.decisionState = 'UNKNOWN';
          v101.productWritten = 'unknown';
          v101.auditWritten = false;
        }
        sendMaintainReply(
          failure(request.id, code === 'sql-failed' ? 'unavailable' : code, 'unknown')
        );
      }
    }
  };
  void finish();
}

/** Stops new admission and drains every accepted preparation and SQL body before closing the actual worker. */
function shutdownWorker(
  request: Extract<ControlWorkerRequest, { operation: 'shutdown-readers' | 'shutdown' }>,
  v101: CoreWriteV101Context
): void {
  const { id, operation } = request;
  const drained = shutdownPhase === 'readers-closed';
  shutdownPhase = 'draining';
  for (const owner of databases.values()) owner.closing = true;
  const finish = async () => {
    try {
      if (!drained) {
        // These accepted requests do not have an OwnedDatabase until their original OPEN settles.
        await Promise.allSettled(
          [...pendingIds.values()].flatMap((request) => request?.preparation ?? [])
        );
        for (const owner of databases.values()) owner.closing = true;
        for (const owner of databases.values()) await drain(owner);
        closeWorkspaceProductReadHandles();
      }
      if (operation === 'shutdown-readers') {
        shutdownPhase = 'readers-closed';
        v101.decisionState = 'COMMITTED';
        v101.productWritten = false;
        v101.auditWritten = false;
        replyV101('control-store', id, operation, v101, {
          version: CONTROL_WORKER_VERSION,
          id,
          status: 'ok',
          operation,
          vaultUsers: takeVaultUserHomes(),
        });
        return;
      }
      const closeFailures: unknown[] = [];
      try {
        for (const owner of databases.values()) {
          try {
            if (owner.sqlite.open) owner.sqlite.close();
          } catch (error) {
            closeFailures.push(error);
          }
        }
      } finally {
        // Keep the Core path proof until every cold User has had its own last close,
        // including when an earlier writer close failed.
        for (const [identity, path] of request.coldUsers ?? []) {
          try {
            closeColdVaultUser(path, identity, paths);
          } catch (error) {
            closeFailures.push(error);
          }
        }
      }
      if (closeFailures.length === 1) throw closeFailures[0];
      if (closeFailures.length) throw new AggregateError(closeFailures, 'Database close failed.');
      databases.clear();
      paths.clear();
      identities.clear();
      v101.decisionState = 'COMMITTED';
      v101.productWritten = false;
      v101.auditWritten = false;
      replyV101('control-store', id, operation, v101, {
        version: CONTROL_WORKER_VERSION,
        id,
        status: 'ok',
        operation: 'shutdown',
      });
      port.close();
    } catch (error) {
      const code = failureCode(error, request);
      const failReply = failure(id, code === 'sql-failed' ? 'unavailable' : code, 'unknown');
      v101.decisionState = 'UNKNOWN';
      v101.productWritten = 'unknown';
      v101.auditWritten = false;
      replyV101(
        'control-store',
        id,
        operation,
        v101,
        failReply,
        buildCandidateClassifiedOutcome({
          v101,
          provedNotStarted: false,
          error,
          auditWritten: false,
        })
      );
    }
  };
  void finish();
}

/** Exact pre-inspection source facts; no SQLite connection escapes the private stage. */
interface OpenInspectionFile {
  readonly suffix: string;
  readonly metadata: BigIntStats | undefined;
}

/** Shares private, capacity-admitted inspection for existing physical owners. */
async function inspectExistingSqliteCopy<Result>(
  request: OpenRequest,
  path: string,
  expectedIdentity: string,
  stagePrefix: string,
  inspect: (copy: string) => Result
): Promise<{ files: readonly OpenInspectionFile[]; result: Result }> {
  const inputs = ['', '-wal', '-journal'].map((suffix) => {
    const metadata = lstatSync(`${path}${suffix}`, { bigint: true, throwIfNoEntry: false });
    if (!metadata && suffix) return { suffix, metadata };
    if (
      !metadata?.isFile() ||
      metadata.isSymbolicLink() ||
      metadata.nlink !== 1n ||
      metadata.size > BigInt(Number.MAX_SAFE_INTEGER)
    )
      throw new ControlProductPreconditionError();
    return { suffix, metadata };
  });
  if (`${inputs[0]!.metadata?.dev}:${inputs[0]!.metadata?.ino}` !== expectedIdentity)
    throw new ControlProductPreconditionError();
  const bytes = inputs.reduce((sum, file) => sum + (file.metadata?.size ?? 0n), 0n);
  // The copied WAL can need several WAL-index regions; an empty-WAL 32-KiB bound is insufficient.
  const forecast = bytes * 2n + 32_768n + 65_536n;
  if (forecast > BigInt(Number.MAX_SAFE_INTEGER)) throw new ControlProductPreconditionError();
  // Admit the exact source filesystem before even the private directory is created.
  await admitPhysicalPublication(undefined, request, [
    { path: dirname(path), publicationBytes: Number(forecast) },
  ]);
  const scratch = await createPrivateTree(dirname(path), stagePrefix);
  let failed = false;
  let failure: unknown;
  let inspected: { result: Result } | undefined;
  try {
    const copy = join(scratch, 'inspection');
    for (const { suffix, metadata } of inputs) {
      if (!metadata) continue;
      await copyFileForCut({
        sourcePath: `${path}${suffix}`,
        destinationPath: `${copy}${suffix}`,
        maxBytes: Number(metadata.size),
        mode: 0o600,
      });
    }
    inspected = { result: inspect(copy) };
  } catch (error) {
    failed = true;
    failure = error;
  }
  try {
    await removePrivateTree(scratch);
  } catch (error) {
    throw failed
      ? new AggregateError([failure, error], 'Native admission inspection cleanup failed.')
      : error;
  }
  if (failed) throw failure;
  if (!inspected) throw new ControlProductPreconditionError();
  return { files: inputs, result: inspected.result };
}

/** Rechecks original main/WAL/journal identity before a writable connection can open. */
function assertOpenInspectionCurrent(path: string, files: readonly OpenInspectionFile[]): void {
  for (const { suffix, metadata } of files) {
    const current = lstatSync(`${path}${suffix}`, { bigint: true, throwIfNoEntry: false });
    if (
      current?.isSymbolicLink() ||
      current?.dev !== metadata?.dev ||
      current?.ino !== metadata?.ino ||
      current?.size !== metadata?.size ||
      current?.mtimeNs !== metadata?.mtimeNs ||
      current?.ctimeNs !== metadata?.ctimeNs ||
      current?.nlink !== metadata?.nlink ||
      current?.mode !== metadata?.mode
    )
      throw new ControlProductPreconditionError();
  }
}

/** Validates a cold App without opening source SQLite or leaving sidecars on a refused source. */
async function inspectExistingAppOpening(
  request: OpenRequest,
  path: string,
  dataRoot: string,
  expectedIdentity: string
): Promise<{ files: readonly OpenInspectionFile[]; schemaDigest: string }> {
  const scope = request.physicalScope;
  if (!scope || !request.dataRoot || request.create) throw new ControlProductPreconditionError();
  const { files, result: schemaDigest } = await inspectExistingSqliteCopy(
    request,
    path,
    expectedIdentity,
    '.app-open-inspection-',
    (copy) => {
      const sqlite = openAppDbReadOnly(copy);
      try {
        // Definition bytes belong to the original App, not to the disposable inspection directory.
        assertAppAuthority({ scope: 'app', sqlite, dataRoot, ...scope });
        const schemaDigest = (
          sqlite.prepare('SELECT schema_digest AS schemaDigest FROM app_metadata LIMIT 1').get() as
            | { schemaDigest: string }
            | undefined
        )?.schemaDigest;
        if (schemaDigest === undefined) throw new ControlProductPreconditionError();
        return schemaDigest;
      } finally {
        sqlite.close();
      }
    }
  );
  return { files, schemaDigest };
}

function openServerOwnerSchemaReference(): Database.Database {
  return new Database(':memory:');
}

/** Publishes a fully migrated owner file once, without replacing an existing file. */
function provisionServerOwnerFile(
  path: string,
  descriptor: ServerOwnerDescriptor,
  _provisionPermit: StageDecisionPermit
): void {
  const parent = dirname(path);
  ensureCanonicalDirectory(parent);
  const stage = createPrivateTreeSync(parent, '.owner-provision-');
  const candidate = join(stage, basename(path));
  try {
    const sqlite = new Database(candidate);
    try {
      applyServerOwnerJournal(sqlite, descriptor.owner, openServerOwnerSchemaReference);
      if (sqlite.pragma('quick_check', { simple: true }) !== 'ok')
        throw new ServerOwnerAdmissionError('corrupt');
      if ((sqlite.pragma('wal_checkpoint(TRUNCATE)') as { busy: number }[])[0]?.busy !== 0)
        throw new ServerOwnerAdmissionError('migration-failed');
    } finally {
      sqlite.close();
    }
    const bytes = readCanonicalFile(candidate);
    writeCanonicalFileAtomic(path, bytes, bytes.byteLength, undefined, 0o600, 'create');
  } finally {
    removePrivateTreeSync(stage);
  }
  syncCanonicalDirectory(parent);
}

/**
 * Copies the committed SQLite view before admitting pending DDL. The owner path stays reserved
 * through copy, verification and migration. Preserve a synchronized copy if any later write fails.
 */
async function preserveServerOwnerBeforeMigration(
  request: OpenRequest,
  path: string,
  descriptor: ServerOwnerDescriptor,
  expectedIdentity: string
): Promise<boolean> {
  const source = new Database(path, { fileMustExist: true, readonly: true, timeout: 5 });
  try {
    if (source.pragma('quick_check', { simple: true }) !== 'ok')
      throw new ServerOwnerAdmissionError('corrupt');
    const before = readServerOwnerJournal(source, descriptor.owner, openServerOwnerSchemaReference);
    if (before.current) return false;
    const sourceVersion = source.pragma('data_version', { simple: true });
    const bytes =
      Number(source.pragma('page_count', { simple: true })) *
      Number(source.pragma('page_size', { simple: true }));
    if (!Number.isSafeInteger(bytes) || bytes <= 0)
      throw new ServerOwnerAdmissionError('recovery-required');
    const parent = dirname(path);
    await admitPhysicalPublication(undefined, request, [{ path: parent, publicationBytes: bytes }]);
    const stage = await createPrivateTree(parent, '.owner-migration-');
    try {
      // Keep the immutable copy out of the live-SQLite snapshot pass.
      const copyPath = join(stage, 'state.sqlite.before');
      await source.backup(copyPath);
      const copy = new Database(copyPath, { fileMustExist: true });
      try {
        if (
          copy.pragma('journal_mode = DELETE', { simple: true }) !== 'delete' ||
          copy.pragma('integrity_check', { simple: true }) !== 'ok' ||
          !isDeepStrictEqual(
            readServerOwnerJournal(copy, descriptor.owner, openServerOwnerSchemaReference).rows,
            before.rows
          )
        )
          throw new ServerOwnerAdmissionError('recovery-required');
      } finally {
        copy.close();
      }
      const current = await inspectServerOwnerFile(request.dataRoot!, descriptor.owner);
      if (
        !current ||
        `${current.dev}:${current.ino}` !== expectedIdentity ||
        source.pragma('data_version', { simple: true }) !== sourceVersion
      )
        throw new ServerOwnerAdmissionError('recovery-required');
      syncCanonicalTree(stage);
      syncCanonicalDirectory(parent);
      return true;
    } catch (error) {
      await removePrivateTree(stage);
      throw error;
    }
  } finally {
    source.close();
  }
}

/** Rechecks the client's exact unscoped OPEN selection before using it for SQLite. */
function isUnscopedOpenFileCurrent(path: string, binding: UnscopedOpenFile): boolean {
  try {
    const directory = realpathSync(dirname(path));
    if (join(directory, basename(path)) !== binding.path) return false;
    const parent = lstatSync(directory, { bigint: true });
    const leaf = lstatSync(binding.path, { throwIfNoEntry: false });
    return (
      parent.isDirectory() &&
      `${parent.dev}:${parent.ino}` === binding.parent &&
      (leaf
        ? leaf.isFile() && leaf.nlink === 1 && `${leaf.dev}:${leaf.ino}` === binding.leaf
        : binding.leaf === null)
    );
  } catch {
    return false;
  }
}

async function openDatabase(request: OpenRequest): Promise<void> {
  const respondOpenEarly = makeEarlyResponder(request, request.v101, replyV101, reply);
  if (databases.has(request.database) || !openTargetIsSupported(request)) {
    respondOpenEarly(failure(request.id, 'invalid-request'));
    return;
  }
  if (
    request.productOwner &&
    request.initialize !== (request.productOwner.kind === 'server' ? 'core' : 'workspace') &&
    !(
      request.initialize === undefined &&
      request.create === false &&
      request.productOwner.kind === 'server' &&
      request.dataRoot !== undefined
    )
  )
    throw new ControlProductPreconditionError();
  let contentMount = request.contentMount;
  const dataRoot = request.dataRoot === undefined ? undefined : realpathSync(request.dataRoot);
  const split = request.serverOwner;
  if (request.unscopedFile && !isUnscopedOpenFileCurrent(request.path, request.unscopedFile)) {
    respondOpenEarly(failure(request.id, 'invalid-request'));
    return;
  }
  if (split?.owner === 'server-work') {
    contentMount = {
      root: join(dataRoot!, 'server', 'evidence', 'backend'),
      mount: 'backend-evidence',
      knowledgeBaseId: null,
    };
  }
  const path = split
    ? serverStoragePath(dataRoot!, split.owner)
    : (request.unscopedFile?.path ??
      (request.create && !existsSync(request.path)
        ? join(realpathSync(dirname(request.path)), basename(request.path))
        : realpathSync(request.path)));
  if (split) {
    if (path !== request.path || request.database !== `server-owner:${path}`)
      throw new ServerOwnerAdmissionError('unsupported');
  } else if (dataRoot !== undefined) {
    if (!request.productOwner && !request.physicalScope)
      throw new ControlProductPreconditionError();
    const workspaceId =
      request.productOwner?.kind === 'workspace' ? request.productOwner.workspaceId : '';
    // Only the isolated legacy recovery owner can open the verified portable member.
    const recoveryId = /\.workspace-recovery-([^/]+)$/.exec(dataRoot)?.[1];
    const privateRecovery = !request.create && RequestIdSchema.safeParse(recoveryId).success;
    const bootstrap = request.workspaceAgentBootstrap;
    if (
      bootstrap &&
      (existsSync(join(dataRoot, 'workspaces', workspaceId)) ||
        bootstrap.root !== realpathSync(bootstrap.root) ||
        path !== workspaceFileDbPath(bootstrap.root, workspaceId) ||
        request.database !== `workspace:${path}`)
    )
      throw new ControlProductPreconditionError();
    const expected = bootstrap
      ? workspaceFileDbPath(bootstrap.root, workspaceId)
      : request.physicalScope
        ? lightAppDbPath(dataRoot, request.physicalScope.workspaceId, request.physicalScope.appId)
        : request.productOwner!.kind === 'server'
          ? coreDbPath(dataRoot)
          : privateRecovery
            ? workspaceFileDbPath(join(dataRoot, 'workspaces', workspaceId), workspaceId)
            : workspaceDbPath(dataRoot, workspaceId);
    if (
      (request.physicalScope
        ? resolve(expected)
        : join(realpathSync(dirname(expected)), basename(expected))) !== path
    )
      throw new ControlProductPreconditionError();
  }
  const existing = split
    ? await inspectServerOwnerFile(dataRoot!, split.owner)
    : statSync(path, { throwIfNoEntry: false });
  const existingIdentity = existing ? `${existing.dev}:${existing.ino}` : null;
  const openingIdentity =
    request.workspaceAgentBootstrap?.fileIdentity ?? request.workspaceOpeningIdentity;
  if (openingIdentity !== undefined) {
    const file = lstatSync(path, { throwIfNoEntry: false });
    if (
      path !== request.path ||
      !file?.isFile() ||
      file.nlink !== 1 ||
      existingIdentity !== openingIdentity
    )
      throw new ServerOwnerAdmissionError('recovery-required');
  }
  if (paths.has(path) || (existingIdentity !== null && identities.has(existingIdentity))) {
    respondOpenEarly(failure(request.id, 'invalid-request'));
    return;
  }
  if (
    [...pendingIds.values()].some(
      (other) => other && other !== request && other.database === request.database
    )
  )
    throw new ControlProductPreconditionError();
  const inspectingApp =
    existing !== undefined && request.physicalScope !== undefined && !request.create;
  if (inspectingApp || split) {
    request.inspectingApp = inspectingApp;
    paths.add(path);
    if (existingIdentity !== null) identities.add(existingIdentity);
  }
  try {
    const appInspection = inspectingApp
      ? await inspectExistingAppOpening(request, path, dataRoot!, existingIdentity!)
      : undefined;
    const migrationScope = request.physicalScope
      ? 'app'
      : (request.initialize ??
        (request.productOwner?.kind === 'server'
          ? 'core'
          : request.productOwner?.kind === 'workspace'
            ? 'workspace'
            : undefined));
    // A writable last close may checkpoint WAL even when no command body ran.
    // Refuse unsupported existing history through a real read-only handle first.
    if (existing && migrationScope !== undefined && !inspectingApp) {
      try {
        const inspection = openSupportedScopeReadOnlySqlite(
          path,
          migrationScope,
          request.physicalScope ? 1000 : 5000
        );
        inspection.close();
      } catch (error) {
        const code = failureCode(error, request);
        if (code !== `migration_unsupported_${migrationScope}`) throw error;
        respondOpenEarly(failure(request.id, code, 'not-committed'));
        return;
      }
    }
    if (appInspection) {
      if (
        realpathSync(request.path) !== path ||
        (request.dataRoot !== undefined && realpathSync(request.dataRoot) !== dataRoot)
      )
        throw new ControlProductPreconditionError();
      assertOpenInspectionCurrent(path, appInspection.files);
      // Cleanup yielded after the original proof; recheck its exact definition before source SQLite.
      assertAppDefinitionDigestMatches(
        { dataRoot: dataRoot!, ...request.physicalScope! },
        appInspection.schemaDigest
      );
    }
    let migrate = false;
    const closeMigrationRevokeWindow = makeMigrationRevokeWindowCloser(request);
    let migrationDecidedCell: DecisionCellRef | null = null;
    if (split) {
      if (!existing) {
        if (!request.create) throw new ServerOwnerAdmissionError('missing');
        migrationDecidedCell = closeMigrationRevokeWindow();
        provisionServerOwnerFile(path, split, migrationDecidedCell);
      } else if (request.migrateServerOwner) {
        migrate = await preserveServerOwnerBeforeMigration(request, path, split, existingIdentity!);
      } else {
        const { files } = await inspectExistingSqliteCopy(
          request,
          path,
          existingIdentity!,
          '.owner-open-inspection-',
          (copy) => {
            const sqlite = new Database(copy, { fileMustExist: true, readonly: true, timeout: 5 });
            try {
              if (sqlite.pragma('quick_check', { simple: true }) !== 'ok')
                throw new ServerOwnerAdmissionError('corrupt');
              assertCurrentServerOwnerSchema(sqlite, split.owner, openServerOwnerSchemaReference);
            } finally {
              sqlite.close();
            }
          }
        );
        if (realpathSync(path) !== path) throw new ServerOwnerAdmissionError('recovery-required');
        assertOpenInspectionCurrent(path, files);
        if (request.create) syncCanonicalDirectory(dirname(path));
      }
    }
    request.inspectingApp = false;
    if (request.v101 && !migrationDecidedCell) {
      const openWord = readDecisionWord(request.v101.decisionCell);
      if (openWord.state !== 'OPEN' || !hasRemainingTime(request.v101.deadline)) {
        finalizeCellPreDecidingNotCommitted(request.v101.decisionCell);
        throw new StagePreCommitAbortedError(
          'migration',
          openWord.state !== 'OPEN' ? 'revoked' : 'expired',
          'Open permit was revoked or expired before opening SQLite.'
        );
      }
    }
    const sqlite = new Database(path, {
      fileMustExist: split !== undefined || !request.create,
      ...(request.physicalScope ? { timeout: 1000 } : split ? { timeout: 5 } : {}),
    });
    try {
      if (migrationScope !== undefined) assertSupportedNativeLedger(sqlite, migrationScope);
      const needsMigration =
        Boolean(split && migrate) ||
        Boolean(request.physicalScope && request.create) ||
        request.initialize !== undefined;
      migrationDecidedCell = needsMigration
        ? (migrationDecidedCell ?? closeMigrationRevokeWindow())
        : migrationDecidedCell;
      if (split && migrate)
        applyServerOwnerJournal(sqlite, split.owner, openServerOwnerSchemaReference);
      if (request.physicalScope) {
        sqlite.pragma('busy_timeout = 1000');
        if (request.create) applyAppMigrations(sqlite);
      }
      if (request.initialize !== undefined) {
        applyNativeScopeMigrations(sqlite, request.initialize);
      }
      if (migrationDecidedCell) {
        sealDecisionFinal(migrationDecidedCell, 'DECIDING', 'COMMITTED');
        if (request.v101) {
          request.v101.stages.push({
            stage: 'migration',
            disposition: 'committed',
            originalKey: request.v101.originalKey,
          });
        }
      }
      if (contentMount) {
        if (!request.productOwner && split?.owner !== 'server-work')
          throw new ControlProductPreconditionError();
        const scopeRoot =
          split?.owner === 'server-work' ? join(dataRoot!, 'server') : dirname(dirname(path));
        const canonical = join(scopeRoot, 'evidence', 'backend');
        if (
          dataRoot &&
          resolve(contentMount.root) === canonical &&
          contentMount.mount === 'backend-evidence' &&
          contentMount.knowledgeBaseId === null
        ) {
          const directories = [
            scopeRoot,
            join(scopeRoot, 'evidence'),
            canonical,
            join(canonical, 'sha256'),
          ];
          for (const directory of directories) {
            if (!lstatSync(directory, { throwIfNoEntry: false })) mkdirSync(directory);
            const metadata = lstatSync(directory);
            if (
              !metadata.isDirectory() ||
              metadata.isSymbolicLink() ||
              realpathSync(directory) !== directory
            )
              throw new ControlProductPreconditionError();
          }
          // A visible directory may remain from interrupted first creation. Commit each parent once at open.
          for (const directory of directories.slice(0, -1).reverse()) {
            const fd = openSync(
              directory,
              constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW
            );
            try {
              fsyncSync(fd);
            } finally {
              closeSync(fd);
            }
          }
        }
        contentMount = { ...contentMount, root: realpathSync(contentMount.root) };
        if (!statSync(contentMount.root).isDirectory()) throw new ControlProductPreconditionError();
      }
      const writer = controlStoreFor(sqlite);
      const metadata = statSync(path);
      const identity = `${metadata.dev}:${metadata.ino}`;
      if (openingIdentity && identity !== openingIdentity)
        throw new ServerOwnerAdmissionError('recovery-required');
      if (request.workspaceAgentBootstrap) {
        if (existsSync(join(dataRoot!, 'workspaces', request.workspaceAgentBootstrap.workspaceId)))
          throw new ControlProductPreconditionError();
        workLifecycleOwner.bootstrapAgents(sqlite, request.workspaceAgentBootstrap);
      }
      databases.set(request.database, {
        ...(request.workspaceAgentBootstrap ? { privateWorkspaceBootstrap: true } : {}),
        sqlite,
        scopeDb:
          dataRoot === undefined || request.productOwner === undefined
            ? undefined
            : request.productOwner.kind === 'server'
              ? bindCoreSqlite(sqlite, dataRoot)
              : bindWorkspaceSqlite(sqlite, dataRoot, request.productOwner.workspaceId),
        writer,
        pressureTelemetry:
          request.initialize === 'core'
            ? new ControlStorePressureTelemetry(sqlite, path, { scope: 'core' })
            : request.productOwner?.kind === 'workspace'
              ? new ControlStorePressureTelemetry(sqlite, path, {
                  scope: 'workspace',
                  'openkit.workspace.id': request.productOwner.workspaceId,
                })
              : split?.owner === 'server-work'
                ? new ControlStorePressureTelemetry(sqlite, path, { scope: 'server-work' })
                : undefined,
        path,
        identity,
        productOwner: request.productOwner,
        physicalScope: request.physicalScope,
        serverOwner: split?.owner,
        communication:
          split?.owner === 'communication'
            ? {
                dataRoot: dataRoot!,
                expiryPolicy: request.communicationExpiryPolicy
                  ? new BigInt64Array(request.communicationExpiryPolicy)
                  : undefined,
              }
            : undefined,
        contentMount,
        serverOwnerDataRoot: split ? dataRoot : undefined,
        pending: [],
        publications: new Map(),
        preparations: new Set(),
        runtimePolicy:
          request.productOwner?.kind === 'server'
            ? createNativeRuntimePolicyPublication()
            : undefined,
        openingRequestId: request.id,
        openingGeneration:
          request.openingGeneration ?? ((request.id > 0 ? request.id : 1) as OpeningGeneration),
        barrierEpoch: request.barrierContext?.barrier.crossPortOrder.barrierEpoch ?? 0,
        completedCommandIds: new Set(),
        hostCensusByTarget: new Map(),

        activeConnectionByTarget: new Map(),
        connectionSlots: new Map(),
        closing: false,
        immediate: null,
        poisoned: false,
      });
      paths.add(path);
      identities.add(identity);
    } catch (error) {
      if (migrationDecidedCell) {
        sealDecisionFinal(migrationDecidedCell, 'DECIDING', 'UNKNOWN');
        if (request.v101) {
          request.v101.stages.push({
            stage: 'migration',
            disposition: 'unknown',
            originalKey: request.v101.originalKey,
          });
        }
      }
      sqlite.close();
      throw error;
    }
    const openHorizon = readReceiptPruneHorizon(sqlite);
    const priorReceiptHistory = Boolean(
      openHorizon && (openHorizon.pruneGeneration > 0 || openHorizon.hasPriorReceipts === true)
    );
    if (request.barrierContext) {
      pendingIds.delete(request.id);
      const b = request.barrierContext.barrier;
      const cellWord = readDecisionWord(b.decisionCell);
      if (cellWord.state === 'OPEN') {
        if (tryWorkerDecide(b.decisionCell).won) {
          sealDecisionFinal(b.decisionCell, 'DECIDING', 'COMMITTED');
        }
      }
      emitBarrierReply(request.barrierContext.hostIncarnation, {
        ok: true,
        barrierId: b.barrierId,
        barrierKind: 'open',
        databaseKey: b.databaseKey,
        openingGeneration: b.openingGeneration,
        barrierEpoch: b.crossPortOrder.barrierEpoch,
      });
    } else if (request.v101) {
      request.v101.decisionState = 'COMMITTED';
      request.v101.productWritten = true;
      request.v101.auditWritten = false;
      replyV101(request.database, request.id, 'open', request.v101, {
        version: CONTROL_WORKER_VERSION,
        id: request.id,
        status: 'ok',
        operation: 'open',
        ...(priorReceiptHistory ? { priorReceiptHistory: true } : {}),
      });
    } else {
      reply({
        version: CONTROL_WORKER_VERSION,
        id: request.id,
        status: 'ok',
        operation: 'open',
        ...(priorReceiptHistory ? { priorReceiptHistory: true } : {}),
      });
    }
  } catch (error) {
    if (!databases.has(request.database)) {
      paths.delete(path);
      if (existingIdentity !== null) identities.delete(existingIdentity);
    }
    throw error;
  }
}

/** Original-slot continuations bypass the SQL FIFO, including its parked close barrier. */
/** Routes trusted protocol messages without transporting connections or executing caller code. */
function receive(value: unknown, privateResultPort = false): void {
  if (isCoreWriteTestSeamControlMessage(value)) {
    handleTestSeamControl(value);
    return;
  }
  if (isCoreWriteOriginalSlotWireMessage(value)) {
    const msg = value.message;
    if (msg.slotKind === 'forecast-decision') {
      const admittedOpen = pendingIds.get(msg.id);
      const request =
        admittedOpen?.database === msg.database
          ? admittedOpen
          : databases.get(msg.database)?.pending.find((item) => item.id === msg.id);
      if (!request?.physicalForecast || request.ready) {
        throw new Error('Uncorrelated v101 physical forecast decision.');
      }
      const continuation = request.physicalForecast;
      delete request.physicalForecast;
      if (msg.decision === 'admitted') continuation.resolve();
      else {
        continuation.reject(
          msg.decision === 'no-space'
            ? new ControlStoreNoSpaceError(new Error('Physical publication forecast refused.'))
            : new ControlProductPreconditionError()
        );
      }
    }
    return;
  }
  if (isCoreWriteWireActiveConnectionMessage(value)) {
    if (value.action === 'register' && value.binding && value.dataRoot) {
      if (revokedConnectionIds.has(value.binding.connectionId)) return;
      for (const db of databases.values()) {
        const ownerRoot = db.scopeDb?.dataRoot ?? db.serverOwnerDataRoot;
        if (ownerRoot !== undefined && resolve(ownerRoot) === value.dataRoot) {
          const binding = value.binding;
          const issued = db.connectionSlots.get(binding.connectionId);
          if (issued) {
            if (!isDeepStrictEqual(issued.issuedBinding, binding)) issued.state = 'closed';
            continue;
          }
          const previousId = db.activeConnectionByTarget.get(binding.targetId);
          const previous = previousId ? db.connectionSlots.get(previousId) : undefined;
          if (previous) previous.state = 'closed';
          db.connectionSlots.set(binding.connectionId, { state: 'active', issuedBinding: binding });
          db.activeConnectionByTarget.set(binding.targetId, binding.connectionId);
        }
      }
    } else if (value.action === 'revoke' && value.connectionId) {
      revokedConnectionIds.add(value.connectionId);
      for (const db of databases.values()) {
        const slot = db.connectionSlots.get(value.connectionId);
        if (slot) slot.state = 'closed';
      }
    }
    return;
  }
  if (isCoreWriteWireHostCensusQueryMessage(value)) {
    const entry = databases.get(value.database)?.hostCensusByTarget.get(value.targetId) ?? null;
    const response: CoreWriteWireHostCensusReplyMessage = {
      kind: 'core-write-host-census-reply',
      protocolVersion: CONTROL_WORKER_VERSION,
      queryId: value.queryId,
      census: entry
        ? {
            targetId: value.targetId,
            lastSync: entry.lastSync,
            untrackedObjects: entry.untrackedObjects,
          }
        : null,
    };
    port.postMessage(response);
    return;
  }
  if (isCoreWriteWireBarrierMessage(value)) {
    dispatchWorkerOpenBarrier(value, {
      pendingIds,
      openDatabase,
      failureCode,
      emitBarrierReply,
    });
    return;
  }
  if (
    value &&
    typeof value === 'object' &&
    'operation' in value &&
    value.operation === 'physical-forecast'
  ) {
    const decision = ControlPhysicalForecastDecisionSchema.parse(value);
    const admittedOpen = pendingIds.get(decision.id);
    const request =
      admittedOpen?.database === decision.database
        ? admittedOpen
        : databases.get(decision.database)?.pending.find((item) => item.id === decision.id);
    if (!request?.physicalForecast || request.ready)
      throw new Error('Uncorrelated physical forecast decision.');
    const continuation = request.physicalForecast;
    delete request.physicalForecast;
    if (decision.decision === 'admitted') continuation.resolve();
    else
      continuation.reject(
        decision.decision === 'no-space'
          ? new ControlStoreNoSpaceError(new Error('Physical publication forecast refused.'))
          : new ControlProductPreconditionError()
      );
    return;
  }

  if (!isCoreWriteWireCommandRequest(value, privateResultPort)) {
    const id = value !== null && typeof value === 'object' && 'id' in value ? value.id : undefined;
    // Even a malformed duplicate must not complete an accepted write's correlation id.
    if (typeof id === 'number' && pendingIds.has(id)) {
      throw new Error('Duplicate database writer message identity.');
    }
    if (!isControlWorkerRequest(value, privateResultPort)) {
      if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 0) {
        // An uncorrelatable message cannot safely complete any caller's promise.
        throw new Error('Invalid database writer protocol.');
      }
      reply(failure(id, 'invalid-request'));
      return;
    }
    // W12 / A16 / A-P3 / D10 / 21:34Z: Refuse every operation outside the v101 decision protocol (including shutdown and shutdown-readers).
    reply(failure(value.id, 'invalid-request', 'not-committed'));
    return;
  }

  const envelope: CoreWriteWireCommandEnvelope = value;
  const v101: CoreWriteV101Context = {
    hostIncarnation: envelope.hostIncarnation || workerHostIncarnation,
    portKind: envelope.portKind,
    crossPortOrder: envelope.crossPortOrder,
    originalKey: envelope.originalKey,
    ...(envelope.keyless === true ? { keyless: true } : {}),
    inputDigest: envelope.inputDigest,
    expectedTenure: envelope.expectedTenure,
    ...(envelope.expectedOpeningGeneration !== undefined
      ? { expectedOpeningGeneration: envelope.expectedOpeningGeneration }
      : {}),
    deadline: envelope.deadline,
    decisionCell: envelope.decisionCell,
    stagePlan: envelope.stagePlan,
    ...(envelope.acknowledgedReceipts
      ? { acknowledgedReceipts: envelope.acknowledgedReceipts }
      : {}),
    stages: [],
    productWritten: false,
    auditWritten: false,
    decisionState: 'NOT_COMMITTED',
  };
  const incoming = {
    ...envelope.command,
    version: CONTROL_WORKER_VERSION,
    id: envelope.id,
  } as ControlWorkerRequest;

  if (pendingIds.has(incoming.id)) {
    throw new Error('Duplicate database writer message identity.');
  }
  const valueReq = incoming;
  const respondEarly = makeEarlyResponder(valueReq, v101, replyV101, reply);

  pendingIds.set(valueReq.id, null);
  try {
    if (v101) {
      const preWord = readDecisionWord(v101.decisionCell);
      const revoked =
        preWord.generation !== v101.decisionCell.generation || preWord.state === 'REVOKED';
      const expired = !revoked && !hasRemainingTime(v101.deadline);
      if (revoked || expired) {
        respondEarly(
          failure(valueReq.id, 'precondition', 'not-committed'),
          revoked ? 'revoked' : 'expired'
        );
        return;
      }
    }
    if (
      shutdownPhase &&
      !(shutdownPhase === 'readers-closed' && valueReq.operation === 'shutdown')
    ) {
      respondEarly(failure(valueReq.id, 'unavailable'));
      return;
    }
    if (valueReq.operation === 'shutdown-readers' || valueReq.operation === 'shutdown') {
      if (valueReq.operation === 'shutdown' && valueReq.coldUsers && !shutdownPhase) {
        respondEarly(failure(valueReq.id, 'invalid-request'));
        return;
      }
      shutdownWorker(valueReq, v101);
      return;
    }
    if (valueReq.operation === 'open') {
      const request: OpenRequest = { ...valueReq, ready: false, ...(v101 ? { v101 } : {}) };
      pendingIds.set(request.id, request);
      request.preparation = openDatabase(request);
      void request.preparation.catch((error) => {
        const code = failureCode(error, request);
        const commitState =
          request.inspectingApp || (request.serverOwner && code !== 'sql-failed')
            ? 'not-committed'
            : 'unknown';
        const failReply = failure(
          request.id,
          request.inspectingApp || code !== 'sql-failed' ? code : 'unavailable',
          commitState
        );
        if (request.v101) {
          request.v101.decisionState = commitState === 'unknown' ? 'UNKNOWN' : 'NOT_COMMITTED';
          request.v101.productWritten = commitState === 'unknown' ? 'unknown' : false;
          request.v101.auditWritten = false;
          replyV101(
            request.database,
            request.id,
            'open',
            request.v101,
            failReply,
            buildCandidateClassifiedOutcome({
              v101: request.v101,
              provedNotStarted: commitState === 'not-committed',
              error,
              reason: error instanceof StagePreCommitAbortedError ? error.reason : undefined,
              auditWritten: false,
            })
          );
        } else {
          reply(failReply);
        }
      });
      return;
    }
    const owner = databases.get(valueReq.database);
    if (!owner) {
      respondEarly(failure(valueReq.id, 'not-open'));
      return;
    }
    if (owner.closing) {
      respondEarly(failure(valueReq.id, 'not-open'));
      return;
    }
    const simulatorMutation =
      (valueReq.operation === 'backend-session' || valueReq.operation === 'execution-attempt') &&
      valueReq.simulatorCoreIdentity !== undefined;
    const vaultPeerScope =
      valueReq.operation === 'vault'
        ? (vaultNanoHostPeerScope(valueReq.input) ??
          (valueReq.nanoHostPeers && valueReq.input.kind === 'receipt-create' ? 'core' : undefined))
        : undefined;
    if (
      (valueReq.operation === 'execution-attempt' &&
        valueReq.input.kind === 'native-reconnect-arm') ||
      (valueReq.operation === 'vault' &&
        vaultPeerScope !== undefined &&
        (owner.scopeDb?.scope !== vaultPeerScope ||
          !valueReq.nanoHostPeers ||
          (vaultPeerScope === 'core' && valueReq.nanoHostPeers.coreIdentity !== owner.identity))) ||
      (simulatorMutation && process.env.OPENKIT_INTERNAL_SELF_CHECK_EXECUTOR !== '1')
    ) {
      // Mixed reconnect and Login decisions need the admitted Native and Core acknowledgements.
      respondEarly(failure(valueReq.id, 'owner-recovery-required'));
      return;
    }
    const nativeWorkerPublication =
      ((valueReq.operation === 'worker-control-heartbeat' ||
        valueReq.operation === 'worker-control-record') &&
        valueReq.nanoHostCoreIdentity !== undefined) ||
      (valueReq.operation === 'worker-control-final-status' &&
        valueReq.nanoHostFinal?.kind === 'settle');
    const splitMutation =
      valueReq.operation === 'communication-owner'
        ? 'communication'
        : valueReq.operation === 'server-work-owner'
          ? 'server-work'
          : valueReq.operation === 'nanohost-owner' ||
              valueReq.operation === 'worker-control-evidence' ||
              nativeWorkerPublication ||
              simulatorMutation
            ? 'nanohost'
            : undefined;
    if (
      splitMutation
        ? owner.serverOwner !== splitMutation
        : owner.serverOwner &&
          valueReq.operation !== 'close' &&
          valueReq.operation !== 'checkpoint' &&
          valueReq.operation !== 'reclaim'
    ) {
      respondEarly(failure(valueReq.id, 'precondition'));
      return;
    }
    if (
      valueReq.operation === 'close' ||
      valueReq.operation === 'recovery-seal' ||
      (valueReq.operation === 'app-kernel' && valueReq.input.kind === 'rollback')
    ) {
      maintainDatabase({ ...valueReq, ...(v101 ? { v101 } : {}) }, owner);
      return;
    }
    if (owner.privateWorkspaceBootstrap) {
      respondEarly(failure(valueReq.id, 'precondition'));
      return;
    }
    if (owner.poisoned) {
      respondEarly(failure(valueReq.id, 'unavailable'));
      return;
    }
    if (valueReq.operation === 'backend-session' && !simulatorMutation) {
      // A raw backend frame has no admitted Native writer. It cannot select Core attempt lanes.
      const code = owner.scopeDb?.scope === 'core' ? 'owner-recovery-required' : 'precondition';
      respondEarly(failure(valueReq.id, code));
      return;
    }
    if (
      valueReq.operation === 'core-sharing' &&
      valueReq.input.command === 'workspace.membership.query'
    ) {
      flush(owner);
      if (owner.poisoned) {
        respondEarly(failure(valueReq.id, 'unavailable'));
        return;
      }
      if (owner.scopeDb?.scope !== 'core') {
        respondEarly(failure(valueReq.id, 'precondition'));
        return;
      }
      respondEarly({
        version: CONTROL_WORKER_VERSION,
        id: valueReq.id,
        status: 'ok',
        operation: 'core-sharing',
        result: applyControlCoreSharing(owner.scopeDb, valueReq.input),
      });
      return;
    }
    const value = valueReq;
    if (
      value.operation === 'write' ||
      value.operation === 'recovery-cleanup' ||
      value.operation === 'recovery-capture' ||
      value.operation === 'recovery-capture-pin' ||
      value.operation === 'recovery-move-out' ||
      value.operation === 'recovery-history' ||
      value.operation === 'recovery-safety' ||
      value.operation === 'transition' ||
      value.operation === 'products' ||
      value.operation === 'item' ||
      value.operation === 'event' ||
      value.operation === 'publication' ||
      value.operation === 'project-cleanup' ||
      value.operation === 'app-kernel' ||
      value.operation === 'schema-application' ||
      value.operation === 'thread-read-membership' ||
      value.operation === 'boot-audit' ||
      value.operation === 'admin-recovery' ||
      value.operation === 'better-auth' ||
      value.operation === 'runtime-policy-publication' ||
      value.operation === 'vault' ||
      value.operation === 'communication-owner' ||
      value.operation === 'communication-kernel' ||
      value.operation === 'nanohost-owner' ||
      value.operation === 'server-work-owner' ||
      value.operation === 'nanohost-epoch-kernel' ||
      value.operation === 'nanohost-first-submission' ||
      value.operation === 'nanohost-terminal-release' ||
      value.operation === 'repair-kernel' ||
      value.operation === 'server-work-kernel' ||
      value.operation === 'nanohost-transport' ||
      value.operation === 'worker-control-evidence' ||
      value.operation === 'generative-presentation' ||
      value.operation === 'provenance' ||
      value.operation === 'observation' ||
      value.operation === 'capability' ||
      value.operation === 'pending' ||
      value.operation === 'journal' ||
      value.operation === 'goal' ||
      value.operation === 'worker-storage-binding' ||
      value.operation === 'workspace-apply-plan' ||
      value.operation === 'automation-scanner' ||
      value.operation === 'security-trigger' ||
      value.operation === 'workspace-review-decision' ||
      value.operation === 'private-workspace' ||
      value.operation === 'workspace-review-finish' ||
      value.operation === 'standalone-audit' ||
      value.operation === 'workspace-queue-input' ||
      value.operation === 'resolved-agent-setup' ||
      value.operation === 'scoped-notebook-sql' ||
      value.operation === 'user-notebook-stage' ||
      value.operation === 'workspace-stage-review' ||
      value.operation === 'workspace-backend-handoff' ||
      value.operation === 'workspace-baseline' ||
      value.operation === 'workspace-capture' ||
      value.operation === 'workspace-takeover' ||
      value.operation === 'workspace-recovery-decision' ||
      value.operation === 'harness-lifecycle' ||
      value.operation === 'execution-attempt' ||
      value.operation === 'core-journal' ||
      value.operation === 'worker-image' ||
      value.operation === 'runtime-target' ||
      value.operation === 'backend-session' ||
      value.operation === 'remote-mcp-audit' ||
      value.operation === 'local-identity' ||
      value.operation === 'bootstrap-consume' ||
      value.operation === 'bootstrap-ensure' ||
      value.operation === 'access-token-lifecycle' ||
      value.operation === 'server-admin-token-default' ||
      value.operation === 'access-token-verification' ||
      value.operation === 'worker-control-final-status' ||
      value.operation === 'worker-control-heartbeat' ||
      value.operation === 'worker-control-record' ||
      value.operation === 'recovery-target-registration' ||
      value.operation === 'recovery-target-preparation' ||
      value.operation === 'recovery-source-reactivation' ||
      value.operation === 'workspace-deletion' ||
      value.operation === 'core-sharing' ||
      value.operation === 'evaluation-candidate' ||
      value.operation === 'material' ||
      value.operation === 'review' ||
      value.operation === 'terminal'
    ) {
      if (owner.pending.length >= CONTROL_WORKER_LIMITS.pendingTransitions) {
        observeRefusal([value.id], 'queue-count', owner.pending.length);
        respondEarly(failure(value.id, 'busy'), 'worker-slot-saturated');
      } else {
        let lanes: ReadonlySet<string>;
        try {
          lanes = requestLanes(owner, value);
        } catch (error) {
          const domain = domainRefusal(value.operation, error, value);
          respondEarly(
            domain
              ? { ...failure(value.id, 'precondition'), domain }
              : failure(value.id, failureCode(error, value)),
            undefined,
            error
          );
          return;
        }
        let finish!: () => void;
        const settled = new Promise<void>((resolve) => {
          finish = resolve;
        });
        const queued: WriteRequest = {
          ...value,
          lanes,
          settled,
          finish,
          ...(v101 ? { v101 } : {}),
          barrier:
            // A stopping/R8 intent fences preparation until its FULL commit.
            value.operation === 'security-trigger' ||
            (value.operation === 'server-work-owner' &&
              value.mutation.kind === 'stage-knowledge') ||
            value.operation === 'runtime-policy-publication' ||
            value.operation === 'recovery-target-registration' ||
            value.operation === 'recovery-target-preparation' ||
            value.operation === 'workspace-capture' ||
            value.operation === 'recovery-source-reactivation' ||
            value.operation === 'app-kernel' ||
            value.operation === 'recovery-cleanup' ||
            value.operation === 'recovery-capture' ||
            value.operation === 'recovery-capture-pin' ||
            value.operation === 'recovery-move-out' ||
            value.operation === 'recovery-history' ||
            value.operation === 'recovery-safety' ||
            archivedThreads(value).length > 0 ||
            // One grouped Pending decision holds the whole Workspace writer from its first
            // preparation through its FULL acknowledgement.
            (value.operation === 'pending' && 'plan' in value.input) ||
            (value.operation === 'write' && owner.scopeDb !== undefined),
          ready: false,
          predecessorFailed: false,
        };
        // This is the existing bounded FIFO slot, retained throughout asynchronous preparation.
        const earlier = [...owner.pending];
        // Core and Native share Host 0 but have separate pending lists. Capture only
        // the settlements already owed at admission, never later Core traffic.
        let priorCoreWrites: Promise<void>[] | undefined;
        if (
          value.operation === 'nanohost-owner' &&
          value.mutation.kind === 'transport' &&
          value.mutation.coreIdentity !== undefined &&
          owner.serverOwnerDataRoot
        ) {
          const core = databases.get(`core:${coreDbPath(owner.serverOwnerDataRoot)}`);
          if (core?.pending.length) {
            priorCoreWrites = [];
            for (const write of core.pending) priorCoreWrites.push(write.settled);
          }
        }
        owner.pending.push(queued);
        const newDirectories: ControlContentPreparation = {
          db: owner.scopeDb,
          directories: new Set(),
          publications: owner.publications,
          published: new Set(),
        };
        const prepare = async () => {
          let preparedWorkspaceCapture: RawWorkspaceCapture | null | undefined;
          let preparedApp: PreparedControlApp | undefined;
          let appInput: ControlAppInput | undefined;
          let preparedSchedulerAdmission: CoreSchedulerInput | undefined;
          let preparedCommunication: CommunicationWriterCommand | undefined;
          let preparedServerWork: WriteRequest['preparedServerWork'];
          let preparedCommandReceipt: ControlCommandReceiptAdmission | undefined;
          let preparedStandaloneAudit: ControlStandaloneAuditInput | undefined;
          let preparedThreadReadItemIds: readonly string[] | undefined;
          let preparedGenerativePresentation: PreparedControlGenerativePresentation | undefined;
          let preparedPublication: PreparedControlPublication | undefined;
          let preparedItem: WriteRequest['preparedItem'];
          let preparedEvent: WriteRequest['preparedEvent'];
          let itemPublication: ControlPublicationInput | undefined;
          let preparedEntries: WriteRequest['preparedEntries'];
          let preparedPending: PreparedControlPendingCommand | undefined;
          let preparedWorkspaceQueueInput:
            | ReturnType<typeof prepareWorkspaceQueueInput>
            | undefined;
          let preparedGoal: PreparedControlGoalCommand | undefined;
          let preparedMaterial: ControlMaterialCommandInput | undefined;
          let preparedCapability: ControlCapabilityCommandInput | undefined;
          let preparedReview: PreparedControlReviewCommand | undefined;
          let preparedTerminal: PreparedControlTerminal | undefined;
          let preparedRecoveryHistory: PreparedControlRecoveryHistory | undefined;
          let preparedRecoverySafety: PreparedControlRecoverySafety | undefined;
          let preparedTargetProof: ReturnType<typeof prepareControlRecoveryTargetPreparation>;
          let preparedProvenance:
            | Awaited<ReturnType<typeof prepareWorkerRuntimeProvenance>>
            | undefined;
          let preparedObservation: ControlWorkObservationInput | undefined;
          let retainedProvenanceBytes: number | undefined;
          let preparedResolvedSetup: PreparedResolvedAgentSetup | undefined;
          try {
            if (
              v101 &&
              (readDecisionWord(v101.decisionCell).state === 'REVOKED' ||
                !hasRemainingTime(v101.deadline))
            ) {
              queued.ready = true;
              schedule(owner);
              return;
            }
            if (priorCoreWrites) await Promise.all(priorCoreWrites);
            if (value.operation === 'server-work-owner') {
              await prepareAfterPredecessors(owner, queued, earlier);
              assertCurrentServerWorkOwner(owner, value.openingRequestId);
              preparedServerWork = await prepareServerWorkOwnerMutation(
                owner.sqlite,
                value.mutation,
                owner.contentMount,
                owner.serverOwnerDataRoot,
                value.content
              );
            }
            if (value.operation === 'communication-owner') {
              preparedCommunication = CommunicationWriterCommandSchema.parse(
                JSON.parse(readControlScalarText(value.input, value.content))
              );
              if (preparedCommunication.stage !== value.stage) throw new PreconditionError();
            }
            if (value.operation === 'workspace-queue-input') {
              if (owner.scopeDb?.scope !== 'workspace') throw new ControlProductPreconditionError();
              const { workspaceId, threadId, turnId, originalInvocationId, input } = value.input;
              preparedWorkspaceQueueInput = prepareWorkspaceQueueInput(
                owner.scopeDb,
                { workspaceId, threadId, turnId, originalInvocationId },
                { input, text: readControlScalarText(value.input, value.content) }
              );
            }
            if (value.operation === 'standalone-audit') {
              preparedStandaloneAudit = ControlStandaloneAuditInputSchema.parse(
                JSON.parse(readControlScalarText(value.input, value.content))
              );
            }
            if (
              value.operation === 'transition' &&
              'kind' in value.transition &&
              value.transition.kind === 'command-receipt'
            ) {
              preparedCommandReceipt = ControlCommandReceiptAdmissionSchema.parse(
                JSON.parse(readControlScalarText(value.transition.input, value.content!))
              );
            }
            if (value.operation === 'resolved-agent-setup') {
              if (owner.scopeDb?.scope !== 'workspace') throw new ControlProductPreconditionError();
              preparedResolvedSetup = await prepareResolvedAgentSetup(owner.scopeDb, value.input);
            }
            if (value.operation === 'workspace-capture') {
              if (
                owner.scopeDb?.scope !== 'workspace' ||
                owner.scopeDb.workspaceId !== value.input.identity.workspaceId
              )
                throw new ControlProductPreconditionError();
              await prepareAfterPredecessors(owner, queued, earlier);
              preparedWorkspaceCapture = await prepareWorkspaceCapture(
                owner.scopeDb,
                value.input,
                (files) => admitPhysicalPublication(owner, queued, files)
              );
            }
            if (value.operation === 'schema-application') {
              if (owner.scopeDb?.scope !== 'workspace') throw new ControlProductPreconditionError();
              const input = readControlSchemaApplicationInput(value.input, value.content);
              if (
                input.request.workspaceId !== owner.scopeDb.workspaceId ||
                input.request.workspaceId !== value.input.workspaceId
              )
                throw new ControlProductPreconditionError();
              await prepareAfterPredecessors(owner, queued, earlier);
              const preparedSchemaApplication = await prepareNativeSchemaApplication(
                owner.scopeDb,
                input,
                value.nativeHandoffOpening
                  ? () => {
                      const { identity, openingRequestId, lifetime } = value.nativeHandoffOpening!;
                      if (
                        !(lifetime instanceof SharedArrayBuffer) ||
                        lifetime.byteLength !== BigInt64Array.BYTES_PER_ELEMENT
                      )
                        throw new ServerOwnerAdmissionError('recovery-required');
                      const witness = new BigInt64Array(lifetime);
                      return openCurrentPeerRead(
                        serverStoragePath(owner.scopeDb!.dataRoot, 'nanohost'),
                        identity,
                        () => {
                          if (Atomics.load(witness, 0) !== BigInt(openingRequestId))
                            throw new ServerOwnerAdmissionError('recovery-required');
                        }
                      );
                    }
                  : undefined
              );
              // The same slot owns cleanup before its monotonic final-barrier promotion.
              Object.assign(queued, { preparedSchemaApplication });
              queued.barrier = true;
              if (
                queued.predecessorFailed ||
                owner.poisoned ||
                databases.get(value.database) !== owner
              )
                throw new ControlProductPreconditionError();
              schedule(owner);
              await Promise.all(earlier.map((request) => request.settled));
              if (
                queued.predecessorFailed ||
                owner.poisoned ||
                databases.get(value.database) !== owner
              )
                throw new ControlProductPreconditionError();
              preparedSchemaApplication.validateInputs();
              if (preparedSchemaApplication.files.length)
                await admitPhysicalPublication(owner, queued, preparedSchemaApplication.files);
            }
            if (value.operation === 'app-kernel') {
              appInput = ControlAppInputSchema.parse(
                JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(value.content))
              );
              if (
                appInput.change.kind !== value.input.kind ||
                appInput.workspaceId !== value.input.workspaceId ||
                appInput.appId !== value.input.appId ||
                appInput.execution?.turnId !== value.input.turnId
              )
                throw new ControlProductPreconditionError();
              Object.assign(queued, { appInput });
              await prepareAfterPredecessors(owner, queued, earlier);
              preparedApp = await prepareControlApp(appDatabase(owner), appInput, (files) =>
                admitPhysicalPublication(owner, queued, files)
              );
            }
            if (
              value.operation === 'transition' &&
              'kind' in value.transition &&
              value.transition.kind === 'scheduler-work'
            ) {
              preparedSchedulerAdmission = CoreSchedulerInputSchema.parse(
                JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(value.content))
              );
              if (
                value.transition.input.turnId !==
                (preparedSchedulerAdmission.mode === 'create'
                  ? preparedSchedulerAdmission.entry.turnId
                  : null)
              )
                throw new ControlProductPreconditionError();
            }
            if (value.operation === 'thread-read-membership') {
              preparedThreadReadItemIds = ThreadReadItemIdsSchema.parse(
                JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(value.content))
              );
            }
            // Canonical-dependent preparation observes its admitted predecessor's committed state.
            if (
              [
                'terminal',
                'publication',
                'pending',
                'goal',
                'item',
                'event',
                'observation',
                'provenance',
                'generative-presentation',
              ].includes(value.operation)
            )
              await prepareAfterPredecessors(owner, queued, earlier);
            let preparedPlan: PreparedControlPendingPlan | undefined;
            if (value.operation === 'pending' && 'plan' in value.input) {
              if (
                owner.scopeDb?.scope !== 'workspace' ||
                !owner.productOwner ||
                !owner.contentMount
              )
                throw new ControlProductPreconditionError();
              preparedPlan = await prepareControlPendingPlan(
                owner.scopeDb,
                owner.productOwner,
                owner.contentMount,
                value.input
              );
              Object.assign(queued, { preparedPlan });
            }
            if (
              value.operation === 'pending' &&
              !('plan' in value.input) &&
              !value.input.terminal
            ) {
              if (!owner.productOwner) throw new ControlProductPreconditionError();
              preparedEntries = await prepareControlEntries(
                owner.productOwner,
                owner.contentMount,
                value.input.entries,
                newDirectories,
                owner.scopeDb?.scope === 'workspace' ? owner.scopeDb : undefined,
                value.input.products
              );
              Object.assign(queued, { preparedEntries });
            }
            if (value.operation === 'generative-presentation') {
              if (owner.scopeDb?.scope !== 'workspace') throw new ControlProductPreconditionError();
              preparedGenerativePresentation = await prepareControlGenerativePresentation(
                owner.scopeDb,
                value.input,
                value.content,
                owner.contentMount,
                newDirectories
              );
            }
            if (value.operation === 'provenance') {
              if (owner.scopeDb?.scope !== 'workspace') throw new ControlProductPreconditionError();
              preparedProvenance = await prepareWorkerRuntimeProvenance(owner.scopeDb, value.input);
            }
            if (value.operation === 'observation') {
              if (owner.scopeDb?.scope !== 'workspace') throw new ControlProductPreconditionError();
              if (!('chunk' in value.input) && !value.input.publishBodies)
                retainedProvenanceBytes = (
                  await readRetainedRuntimeProvenance(owner.scopeDb, value.input)
                ).bytes;
              preparedObservation = await prepareControlWorkObservationCommand(
                owner.scopeDb,
                value.input,
                value.content
              );
            }
            if (value.operation === 'recovery-target-preparation') {
              await prepareAfterPredecessors(owner, queued, earlier);
              if (owner.scopeDb?.scope !== 'core') throw new ControlProductPreconditionError();
              preparedTargetProof = prepareControlRecoveryTargetPreparation(
                owner.scopeDb,
                value.input
              );
            }
            if (value.operation === 'recovery-history') {
              await prepareAfterPredecessors(owner, queued, earlier);
              if (owner.scopeDb?.scope !== 'workspace') throw new ControlProductPreconditionError();
              preparedRecoveryHistory = await prepareControlRecoveryHistory(
                owner.scopeDb,
                value.workspaceId,
                dirname(dirname(owner.path)),
                newDirectories
              );
            }
            if (value.operation === 'recovery-cleanup') {
              await prepareAfterPredecessors(owner, queued, earlier);
              if (owner.scopeDb?.scope !== 'workspace') throw new ControlProductPreconditionError();
              const root = dirname(dirname(owner.path));
              await prepareControlRecoveryCleanup(owner.scopeDb, value.input, root);
            }
            if (value.operation === 'recovery-safety') {
              await prepareAfterPredecessors(owner, queued, earlier);
              if (
                owner.scopeDb?.scope !== 'workspace' ||
                owner.scopeDb.workspaceId !== value.input.workspaceId
              )
                throw new ControlProductPreconditionError();
              preparedRecoverySafety = await prepareControlRecoverySafety(
                value.input,
                dirname(dirname(owner.path))
              );
            }
            if (value.operation === 'item' || value.operation === 'event') {
              if (owner.scopeDb?.scope !== 'workspace' || !owner.contentMount)
                throw new ControlProductPreconditionError();
              if (value.operation === 'item')
                preparedItem = await prepareControlItemAppend(
                  owner.scopeDb,
                  value.input,
                  owner.contentMount
                );
              else
                preparedEvent = await prepareControlEventAppend(
                  owner.scopeDb,
                  value.input,
                  owner.contentMount
                );
              const plan = (preparedItem ?? preparedEvent)!;
              const body = value.operation === 'item' ? preparedItem!.item : preparedEvent!.event;
              const turnId = body.turnId!;
              if (!plan.replay) {
                const content =
                  value.operation === 'item' && preparedItem!.stagedContent
                    ? preparedItem!.stagedContent
                    : await prepareRetainedProductJson(
                        owner.contentMount,
                        { kind: 'workspace', workspaceId: owner.scopeDb.workspaceId },
                        join(dirname(dirname(owner.path)), 'runtime', 'staging'),
                        writeRetainedV1(body)
                      );
                const entries = [
                  {
                    kind: value.operation as 'item' | 'event',
                    ...(value.operation === 'item' &&
                      value.input.artifactCommit && {
                        artifactCommit: value.input.artifactCommit,
                      }),
                    turnId,
                    sequence:
                      value.operation === 'item'
                        ? preparedItem!.sequence
                        : preparedEvent!.event.sequence,
                    expectedRevision: value.operation === 'item' ? preparedItem!.revision : 0,
                    ...content,
                  },
                ];
                if (['pending', 'running'].includes(String(plan.head.record.status)))
                  preparedEntries = await prepareControlEntries(
                    owner.productOwner!,
                    owner.contentMount,
                    entries,
                    newDirectories
                  );
                else {
                  itemPublication = {
                    category:
                      value.operation === 'event'
                        ? 'already-decided-publication'
                        : value.input.category!,
                    turnId,
                    expectedRevision: plan.head.revision,
                    entries,
                  };
                  preparedPublication = await prepareControlPublication(
                    owner.scopeDb,
                    itemPublication,
                    owner.contentMount,
                    newDirectories
                  );
                }
              }
            }
            const terminalInput =
              value.operation === 'terminal'
                ? value.input
                : value.operation === 'pending' && !('plan' in value.input)
                  ? value.input.terminal
                  : undefined;
            if (terminalInput) {
              if (!owner.scopeDb || !owner.productOwner)
                throw new ControlProductPreconditionError();
              preparedTerminal = await prepareControlTerminal(
                owner.scopeDb,
                terminalInput,
                owner.contentMount,
                newDirectories
              );
            }
            if (value.operation === 'publication') {
              if (!owner.scopeDb || !owner.productOwner)
                throw new ControlProductPreconditionError();
              preparedPublication = await prepareControlPublication(
                owner.scopeDb,
                value.input,
                owner.contentMount,
                newDirectories
              );
            }
            if (value.operation === 'pending' && !('plan' in value.input)) {
              if (owner.scopeDb?.scope !== 'workspace' || !owner.productOwner)
                throw new ControlProductPreconditionError();
              preparedPending = await prepareControlPendingCommands(
                owner.scopeDb,
                [value.input.input],
                owner.contentMount,
                value.input.terminal ? [] : value.input.entries,
                preparedEntries,
                newDirectories
              );
              preparedEntries = preparedPending.entries;
            }
            if (value.operation === 'capability') {
              preparedCapability = prepareControlCapabilityCommand(value.input, value.content);
              if (isUserPolicyCommand(preparedCapability))
                nativeUserDb(owner, preparedCapability.userId);
              else if (!owner.scopeDb || !['core', 'workspace'].includes(owner.scopeDb.scope))
                throw new WorkerRawOutputAuthorityError();
            }
            if (value.operation === 'material') {
              if (owner.scopeDb?.scope !== 'workspace') throw new ControlProductPreconditionError();
              preparedMaterial = prepareControlMaterialCommand(value.input, value.content);
            }
            if (value.operation === 'review') {
              if (value.input.mode === 'decide' && value.input.input.artifactOriginal)
                await prepareAfterPredecessors(owner, queued, earlier);
              if (owner.scopeDb?.scope !== 'workspace') throw new ControlProductPreconditionError();
              let stagedRequestId: string | undefined;
              if (value.input.mode === 'decide' && value.input.input.artifactOriginal) {
                const artifactId = value.input.input.artifactId;
                const artifactVersion = value.input.input.artifactVersion;
                for (const prior of earlier) {
                  if (prior.operation !== 'review' || prior.input.mode !== 'submit') continue;
                  if (
                    prior.input.artifact.id === artifactId &&
                    prior.input.artifact.version === artifactVersion
                  ) {
                    stagedRequestId = prior.input.receipt.key;
                    break;
                  }
                }
              }
              preparedReview = await prepareControlReviewCommand(
                owner.scopeDb,
                value.input,
                owner.contentMount,
                newDirectories,
                stagedRequestId
              );
            }
            if (value.operation === 'goal') {
              if (owner.scopeDb?.scope !== 'workspace') throw new ControlProductPreconditionError();
              preparedGoal = await prepareControlGoalCommand(
                owner.scopeDb,
                value.input,
                owner.contentMount,
                newDirectories
              );
            }
            if (
              (value.operation === 'transition' || value.operation === 'products') &&
              'products' in value.transition
            ) {
              if (
                value.operation === 'transition' &&
                value.transition.receipt.command === 'task.steer'
              ) {
                await prepareAfterPredecessors(owner, queued, earlier);
                if (owner.scopeDb?.scope !== 'workspace')
                  throw new ControlProductPreconditionError();
              }
              // Correlation must observe committed predecessor events, including compound publishers.
              if (value.transition.entries.some((entry) => entry.kind === 'event'))
                await prepareAfterPredecessors(owner, queued, earlier);
              if (!owner.productOwner) throw new ControlProductPreconditionError();
              preparedEntries = await prepareControlEntries(
                owner.productOwner,
                owner.contentMount,
                value.transition.entries,
                newDirectories,
                owner.scopeDb?.scope === 'workspace' || owner.scopeDb?.scope === 'core'
                  ? owner.scopeDb
                  : undefined,
                value.transition.products
              );
              Object.assign(queued, { preparedEntries });
              if (value.transition.pending?.length && archivedThreads(value).length === 0) {
                await prepareAfterPredecessors(owner, queued, earlier);
                if (owner.scopeDb?.scope !== 'workspace')
                  throw new ControlProductPreconditionError();
                preparedPending = await prepareControlPendingCommands(
                  owner.scopeDb,
                  value.transition.pending,
                  owner.contentMount,
                  value.transition.entries,
                  preparedEntries,
                  newDirectories
                );
              }
            }
            if (owner.poisoned || databases.get(value.database) !== owner)
              throw new ControlProductPreconditionError();
            Object.assign(queued, {
              ready: true,
              preparedWorkspaceCapture,
              preparedApp,
              appInput,
              preparedSchedulerAdmission,
              preparedCommunication,
              preparedServerWork,
              preparedCommandReceipt,
              preparedStandaloneAudit,
              preparedThreadReadItemIds,
              preparedEntries,
              preparedGenerativePresentation,
              preparedGoal,
              preparedReview,
              preparedPending,
              preparedWorkspaceQueueInput,
              preparedPublication,
              preparedItem,
              preparedEvent,
              itemPublication,
              preparedTerminal,
              preparedRecoverySafety,
              preparedTargetProof,
              preparedRecoveryHistory,
              preparedObservation,
              retainedProvenanceBytes,
              preparedResolvedSetup,
              preparedProvenance,
              preparedMaterial,
              preparedCapability,
              preparedDirectories: [...newDirectories.directories],
              preparedPublications: [...newDirectories.published],
              ...('content' in value &&
              value.operation !== 'execution-attempt' &&
              value.operation !== 'worker-control-final-status' &&
              value.operation !== 'worker-control-heartbeat' &&
              value.operation !== 'worker-control-record'
                ? { content: undefined }
                : {}),
            });
            schedule(owner);
          } catch (error) {
            const domain = domainRefusal(value.operation, error, value);
            queued.refusal = owner.poisoned
              ? failure(value.id, 'unavailable')
              : domain
                ? { ...failure(value.id, 'precondition'), domain }
                : failure(value.id, failureCode(error, value), 'not-committed');
            if (
              error instanceof ItemDeltaProtocolError &&
              owner.productOwner &&
              value.operation !== 'server-work-owner' &&
              !owner.poisoned
            ) {
              try {
                const turn = error.turnId
                  ? readProduct(owner.sqlite, owner.productOwner, 'turn', error.turnId)
                  : undefined;
                queued.protocolAudit = prepareAuditEventStatement(
                  prepareAuditEvent({
                    workspaceId:
                      owner.productOwner.kind === 'workspace'
                        ? owner.productOwner.workspaceId
                        : null,
                    protocolVersion: PROTOCOL_VERSION,
                    threadId:
                      typeof turn?.record.threadId === 'string' ? turn.record.threadId : null,
                    turnId: turn ? (error.turnId ?? null) : null,
                    category: 'system',
                    action: error.code,
                    errorCode: error.code,
                    outcome: 'denied',
                    severity: 'warning',
                    summary: 'Item delta violates the declared Item protocol.',
                  })
                );
              } catch (auditError) {
                // A failed diagnostic write retains ordinary request-scoped storage recovery.
                queued.refusal = failure(value.id, failureCode(auditError, value), 'not-committed');
              }
            }
            refuseSuccessors(owner, queued);
            await releaseContentPreparation(newDirectories);
            queued.ready = true;
            if (owner.poisoned) refusePoisonedPending(owner);
            else schedule(owner);
          }
        };
        trackOwnerPreparation(owner, queued, prepare);
      }
      return;
    }
    maintainDatabase({ ...value, ...(v101 ? { v101 } : {}) }, owner);
  } catch (error) {
    const code = failureCode(error, valueReq);
    respondEarly(
      failure(valueReq.id, code === 'sql-failed' ? 'unavailable' : code, 'unknown'),
      undefined,
      error
    );
  }
}

port.on('message', receive);
const nanoHostResultPort: unknown = workerData?.nanoHostResultPort;
if (nanoHostResultPort instanceof MessagePort) {
  nanoHostResultPort.on('message', (value: unknown) => {
    if (isCoreWriteWireCommandRequest(value, true) || isControlWorkerRequest(value, true)) {
      receive(value, true);
    }
  });
  nanoHostResultPort.unref();
}
port.on('close', () => {
  if (nanoHostResultPort instanceof MessagePort) nanoHostResultPort.close();
  shutdownPhase = 'draining';
  for (const owner of databases.values()) {
    unschedule(owner);
    owner.pending.length = 0;
    owner.sqlite.close();
  }
  databases.clear();
  paths.clear();
  identities.clear();
});
