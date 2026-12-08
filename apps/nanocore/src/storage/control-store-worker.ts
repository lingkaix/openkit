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
import {
  isEntityId,
  PROTOCOL_VERSION,
  RequestIdSchema,
  readRetainedV1,
  writeRetainedV1,
} from '@openkit/protocol';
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
import Database from 'better-sqlite3';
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
import { isNanoHostTransportAdminRefusal } from '../auth/nanohost-transport-codecs.js';
import {
  applyControlNanoHostTransport,
  applyNanoHostTransportMutation,
} from '../auth/nanohost-transport-native.js';
import { currentSchedulerAdmissionWorkspaceAuthority } from '../auth/operation-authorizer.js';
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
import { OperationError, projectControlCapabilityFailure } from '../operation-error.js';
import { findNamedAgentEnvironmentPackageSnapshot } from '../runtime/aep-snapshot-ledger.js';
import {
  isSandboxReleaseRefusalFenced,
  listSandboxReleaseRefusalOrders,
  readSandboxReleaseRefusalOrder,
  recordCoreIdleHarnessConsumptionInDb,
  sandboxReleaseRefusalExecutionId,
} from '../runtime/core-journal-records.js';
import {
  readReleasedSandboxRefusalPredecessor,
  requireSchedulerExecutionAttempt,
} from '../runtime/execution-attempt-records.js';
import {
  applyControlExecutionJournal,
  applyOriginalWorkspaceStop,
  decodeExecutionJournalIntent,
  decodeExecutionJournalSettlement,
  encodeExecutionJournalValue,
  readExecutionJournalInvocation,
  readExecutionJournalRoot,
  readKernelSchedulerGrantInDb,
  readNanoHostCreateReservationState,
  readRetainedExecutionJournalIntent,
  settleExecutionJournalStep,
  WORKSPACE_WORKER_TURN_EXECUTION_DEFINITION,
  workerCollectionLossStepId,
  writeExecutionJournalIntent,
} from '../runtime/execution-journal.js';
import { readConsumedIdleDelete } from '../runtime/execution-reconciler.js';
import type { ExecutionJournalIntent } from '../runtime/execution-step-journal.js';
import { GoalCommandError } from '../runtime/goal-error.js';
import {
  advanceGoalRevision,
  applyControlGoalCommand,
  type PreparedControlGoalCommand,
  prepareControlGoalCommand,
} from '../runtime/goal-owner.js';
import { StoredGoalCompletionCandidateV1Schema } from '../runtime/goal-retained-v1.js';
import { IdempotencyKeyConflictError } from '../runtime/idempotent-command.js';
import { readNanoHostWorkspaceCaptureAnchors } from '../runtime/nanohost-capture-anchors.js';
import {
  nanoHostRetirementProofOperation as operation,
  readOriginalNanoHostReleaseSubject as originalRelease,
  nanoHostRetirementProofRef as proofRef,
  readOriginalNanoHostInspectionNoSend,
  readOriginalNanoHostRetirementProof,
} from '../runtime/nanohost-create-journal.js';
import {
  createNanoHostEffectRequest,
  nanoHostIncarnationIdFromBackendSessionId,
  nanoHostSandboxIdFromBackendSessionId,
} from '../runtime/nanohost-effect-identity.js';
import {
  acknowledgeNanoHostHarnessResult,
  drainNanoHostSandboxAdmission,
  hasRc2SandboxParticipantClaim,
  inspectNanoHostIdleCloseConsumption,
  isRc2SandboxIngressSealed,
  readNanoHostReadyBindingCleanup,
  readNanoHostRecoveredHarnessClose,
  readNanoHostSealedInspectionSlot,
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
  listWorkerBackendSessions,
  pinNanoHostOriginalReservation,
} from '../runtime/worker-backend-session-records.js';
import {
  assertCurrentWorkerCredentialAuthority,
  assertCurrentWorkerProviderCredentialBinding,
} from '../runtime/worker-credential-authority.js';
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
  getWorkerStorageBinding,
  getWorkerStorageBindingForSandbox,
  requireWorkspaceCollectionAttachment,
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
  deleteWorkspaceTriggerReceipts,
  inspectChannelInboundReceipt,
  inspectNanoHostEpochFenceReceipt,
  inspectPairingAuditReceipt,
  inspectServerWorkReceipt,
  readAppliedNanoHostPhysicalEpochFence,
  recordWorkspaceDeletionReceiptInDb,
} from './command-request-records.js';
import { inspectPendingDecision } from './communication-inbound.js';
import { readChannelInboundProof } from './communication-inbound-native.js';
import { readPendingPairingAuditInDb } from './communication-pairing-native.js';
import {
  applyCommunicationWriterCommand,
  type CommunicationWriterCommand,
  CommunicationWriterCommandSchema,
} from './communication-writer.js';
import {
  ControlStoreBusyError,
  ControlStoreNoSpaceError,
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
  tryControlCapabilityReuse,
} from './control-store-capability.js';
import {
  commandInputHash,
  encodeWorkerCollectionLoss,
  readControlScalarText,
  type WorkerCollectionOperation,
  workerCollectionLossKind,
  workerCollectionOperations,
} from './control-store-input.js';
import {
  applyControlPendingTransition,
  prepareControlPendingArchive,
  prepareControlPendingCommands,
} from './control-store-pending.js';
import {
  applyControlPendingPlan,
  type PreparedControlPendingPlan,
  prepareControlPendingPlan,
} from './control-store-pending-plan-worker.js';
import { ControlStorePressureTelemetry } from './control-store-pressure-telemetry.js';
import {
  assertControlProductWriter,
  CONTROL_PRODUCT_LIMITS,
  type ControlProductContentMount,
  type ControlProductOwner,
  ControlProductPreconditionError,
  type ControlProductTransition,
  closeWorkspaceProductReadHandles,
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
  nativeUserDatabasePath,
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
  type ControlPolicyBinding,
  type ControlPolicyBridgeMessage,
  ControlPolicyBridgeMessageSchema,
  type ControlPolicyGrant,
  ControlSchemaApplicationRefusalSchema,
  type ControlSqlResult,
  type ControlSqlRow,
  type ControlSqlStatement,
  type ControlSqlValue,
  type ControlWorkerDomainRefusal,
  type ControlWorkerFailureCode,
  type ControlWorkerReply,
  type ControlWorkerRequest,
  controlWorkerInputBytes,
  hasControlSqlRollback,
  hashNanoHostFinalDecision,
  hashNanoHostRecoveryObservation,
  isControlProductCohort,
  isControlWorkerReply,
  isControlWorkerRequest,
  isNanoHostOwnerRead,
  type NanoHostOwnerMutation,
  type NanoHostOwnerMutationResult,
  NanoHostOwnerRefusalSchema,
  type NanoHostProofPeers,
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
  CoreJournalRefusal,
  NanoHostCleanupFinalCommitmentSchema,
  NanoHostPredecessorFinalReadbackSchema,
} from './core-journal-codecs.js';
import {
  admitNanoHostFirstSubmissionInDb,
  admitNanoHostWorkerFinalInDb,
  admitRetirementInspectionInDb,
  applyControlCoreJournal,
  applyCoreIdleDeleteResult,
  applyCoreNanoHostAttemptAbandonmentInDb,
  applyCoreNanoHostRecoveryReleaseInDb,
  applyOriginalNanoHostRetirement,
  applyUndeliveredRefusalSuccessorInDb,
  commitCoreNanoHostOrphanAuditInDb,
  decideUndeliveredRefusalSuccessorInDb,
  detachSandboxReleaseRefusalInDb,
  handoffSandboxReleaseRefusalInDb,
  inspectAcceptedNanoHostFinalInDb,
  inspectCoreNanoHostOrphanAudit,
  observeAcceptedNanoHostFinalInDb,
  readCoreIdleDeleteScope,
  readCoveredInterruptedCollectionAuthority,
  readNanoHostFinalCloseDecision,
  readOriginalCleanupClaimAbsence,
  readOriginalCleanupClaimCarriage,
  readOriginalExactStopPin,
  readOriginalNanoHostRecoveryCover,
  readOriginalPredecessorStopPin,
  readOriginalWorkerRetirementCover,
  readOriginalWorkerRetirementMemberClaim,
  readRetirementInspectionScope,
  receiveRetirementInspectionInDb,
  refuseOrdinaryLinkedBackendFinish,
  releaseCoreNanoHostTerminalInDb,
  verifyNanoHostCleanupSubmitPlacement,
} from './core-journal-native.js';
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
import {
  ControlHarnessLifecycleInputSchema,
  HarnessLifecycleRefusal,
} from './harness-lifecycle-codecs.js';
import { applyControlHarnessLifecycle } from './harness-lifecycle-native.js';
import { pendingPlanStagePath, prepareRetainedProductJson } from './immutable-content.js';
import {
  applyAppMigrations,
  applyNativeScopeMigrations,
  applyServerOwnerJournal,
  assertCurrentServerOwnerSchema,
  assertSupportedNativeLedger,
  readServerOwnerJournal,
  ServerOwnerAdmissionError,
} from './migrate.js';
import { createNanoHostCoreReads } from './nanohost-core-reads.js';
import {
  applyNanoHostRuntimeTargetMutation,
  beginNanoHostEpochRetirement,
  inspectNanoHostRuntimeTargetTransition,
  prepareNanoHostRuntimeTargetTransition,
  readClosedNanoHostEpochCoverage,
  readNanoHostEpochInvalidation,
  readPendingNanoHostEpochRetirement,
  settleNanoHostEpochInvalidation,
  stageNanoHostEpochInvalidation,
  verifyNanoHostRetiringPlacement,
  verifyNanoHostStagedEpochInvalidation,
} from './nanohost-epoch-invalidation-native.js';
import {
  NanoHostCoveredReadinessCloseSchema,
  type NanoHostEpochKernelReply,
} from './nanohost-epoch-kernel-codecs.js';
import { readUntouchedNanoHostPreparation } from './nanohost-preparation-reuse.js';
import { NanoHostRetirementProofSchema } from './nanohost-recovery-codecs.js';
import {
  applyNanoHostAuditedOrphanRetirement,
  applyNanoHostCleanupOnlyMutation,
  applyNanoHostRecoveryMutation,
  hasExclusiveNanoHostCleanupOnly,
  matchesNanoHostCleanupInspection,
  NanoHostRecoveryRefusal,
  readNanoHostCleanupBackend,
  readNanoHostCleanupOnly,
  readNanoHostInitialImageDecision,
  readNanoHostOrphanCleanup,
  readNanoHostPreparationCreate,
  readNanoHostPreparationOccurrence,
  readNanoHostRecoveryLease,
  readRestartUnusedNanoHostPreparation,
  readUnenqueuedNanoHostCleanup,
  verifyNanoHostTerminalDrainAndRevocation,
} from './nanohost-recovery-native.js';
import { applyNanoHostSimulatorFinalStatus } from './nanohost-simulator-final.js';
import { readRetainedNanoHostSubmission } from './nanohost-submitted-lease.js';
import {
  inspectNanoHostWorkerBinding,
  nanoHostWorkerBindingLiveness,
  readOriginalNanoHostWorkerCoordinates,
} from './nanohost-worker-binding.js';
import { PrivateWorkspaceMessageSchema } from './private-workspace-codecs.js';
import { applyControlPrivateWorkspaceInDb } from './private-workspace-native.js';
import { deleteWorkspaceRecurringChildren } from './recurring-records.js';
import {
  applyResolvedAgentSetupInDb,
  type PreparedResolvedAgentSetup,
  prepareResolvedAgentSetup,
} from './resolved-agent-setup-native.js';
import {
  applyRuntimePolicyPublication,
  createNativeRuntimePolicyPublication,
  type NativeRuntimePolicyPublication,
} from './runtime-policy-publication.js';
import { RuntimeTargetRefusal } from './runtime-target-codecs.js';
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
  THREAD_READ_RECEIPT_INVALID,
  ThreadReadItemIdsSchema,
} from './thread-read-membership-codecs.js';
import { applyControlThreadReadReceipt } from './thread-read-membership-native.js';
import {
  applyControlVault,
  fenceNanoHostEpochInDb,
  reserveVaultEpochFenceInDb,
} from './vault-native.js';
import {
  controlVaultRefusal,
  NanoHostEpochInvalidationSchema,
  vaultNanoHostPeerScope,
} from './vault-native-codecs.js';
import {
  type PreparedNativeVaultRead,
  prepareControlVaultRead,
  prepareHarnessLoginActivationRead,
} from './vault-policy-read.js';
import { OBSERVATION_POSITION_CONFLICT } from './work-observation-collection.js';
import {
  applyControlWorkObservation,
  type ControlWorkObservationInput,
  prepareControlWorkObservationCommand,
  readControlWorkObservationTurnBinding,
} from './work-observations.js';
import { BackendSessionRefusal } from './worker-backend-session-codecs.js';
import {
  applyControlBackendSession,
  controlBackendSessionLanes,
} from './worker-backend-session-native.js';
import { WorkerFinalStatusRefusal } from './worker-control-final-status-codecs.js';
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
import { syncCanonicalTree } from './workspace-file-records.js';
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
  /** Membership only; all members occupy the same existing pending array. */
  readonly cohort?: { readonly size: number; readonly immediate: boolean } | undefined;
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
  readonly preparedVaultRead?: PreparedNativeVaultRead | undefined;
  policyReadState?:
    | {
        /** Undefined after an attempted helper construction is not proof of no handle. */
        reader?: Database.Database;
        coreIdentity: string;
        borrow: ReturnType<typeof Promise.withResolvers<ControlPolicyGrant>>;
        returned: ReturnType<typeof Promise.withResolvers<void>>;
        grant?: ControlPolicyGrant;
        returning: boolean;
      }
    | undefined;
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
  /** Verified NEW parent paths are synchronized once for this request's actual selected SQL batch. */
  readonly preparedDirectories?: readonly string[];
  readonly preparedPublications?: readonly string[];
};

/** Native owner resource, independent of its private wire projection. */
interface NativePolicyRead {
  readonly grant: ControlPolicyGrant;
}

/** One worker-owned writable connection and its finite, disposable pending work. */
interface OwnedDatabase {
  readonly sqlite: Database.Database;
  /** Concrete domain handle, including ORM access on this exact worker-owned connection. */
  readonly scopeDb: CoreDb | WorkspaceDb | undefined;
  readonly writer: ReturnType<typeof controlStoreFor>;
  readonly pressureTelemetry: ControlStorePressureTelemetry | undefined;
  readonly path: string;
  readonly identity: string;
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
  /** Bounded by the original admitted borrowers, never retained authority. */
  readonly policyReservations: Map<string, NativePolicyRead>;
  policyDrain: ReturnType<typeof Promise.withResolvers<void>> | undefined;
  closing: boolean;
  timer: ReturnType<typeof setTimeout> | null;
  immediate: ReturnType<typeof setImmediate> | null;
  poisoned: boolean;
}

const databases = new Map<string, OwnedDatabase>();
const paths = new Set<string>();
const identities = new Set<string>();
/** An existing OPEN keeps its original admitted slot through private authority inspection. */
type OpenRequest = Extract<ControlWorkerRequest, { operation: 'open' }> & {
  preparation?: Promise<void>;
  physicalForecast?: WriteRequest['physicalForecast'];
  /** Only private inspection failures prove the selected source was never opened. */
  inspectingApp?: boolean;
  readonly ready: false;
};
const pendingIds = new Map<number, OpenRequest | null>();
let stopping = false;

/** Core alone issues this grant; the relay identifies an actual admitted Workspace slot. */
function reserveNativePolicyRead(
  owner: OwnedDatabase,
  database: string,
  coreIdentity: string,
  borrower: ControlPolicyBinding['borrower']
): ControlPolicyGrant {
  const state = owner.runtimePolicy;
  if (
    stopping ||
    owner.closing ||
    owner.poisoned ||
    !owner.sqlite.open ||
    owner.sqlite.inTransaction ||
    owner.scopeDb?.scope !== 'core' ||
    !state ||
    state.state !== 'active' ||
    !state.identity ||
    !state.publisherId ||
    !state.transitionId ||
    coreIdentity !== owner.identity ||
    borrower.database !==
      `workspace:${workspaceDbPath(owner.scopeDb.dataRoot, borrower.workspaceId)}` ||
    owner.pending.some(
      (entry) => entry.operation === 'runtime-policy-publication' && entry.input.kind === 'close'
    ) ||
    owner.policyReservations.has(String(borrower.requestId))
  )
    throw new ControlProductPreconditionError();
  const physical = statSync(owner.path);
  if (
    realpathSync(owner.path) !== owner.path ||
    `${physical.dev}:${physical.ino}` !== owner.identity
  )
    throw new ControlProductPreconditionError();
  if (owner.policyReservations.size >= CONTROL_WORKER_LIMITS.pendingTransitions)
    throw new ControlStoreBusyError();
  const grant: ControlPolicyGrant = {
    binding: {
      coreDatabase: database,
      coreIdentity: owner.identity,
      openingId: state.openingId,
      publisherId: state.publisherId,
      transitionId: state.transitionId,
      borrower,
    },
    policy: {
      serverRevision: state.identity.serverRevision,
      workspaceRevision:
        state.identity.workspaceRevisions.find(
          (entry) => entry.workspaceId === borrower.workspaceId
        )?.revision ?? null,
    },
  };
  owner.policyReservations.set(String(borrower.requestId), { grant });
  return grant;
}

/** Absence uniformly refuses. Only an exact original binding can remove its reservation. */
function releaseNativePolicyRead(owner: OwnedDatabase, binding: ControlPolicyBinding): void {
  const actual = owner.policyReservations.get(String(binding.borrower.requestId));
  if (
    owner.scopeDb?.scope !== 'core' ||
    !owner.runtimePolicy ||
    binding.openingId !== owner.runtimePolicy.openingId ||
    binding.coreIdentity !== owner.identity ||
    !actual ||
    !isDeepStrictEqual(actual.grant.binding, binding)
  )
    throw new ControlProductPreconditionError();
  owner.policyReservations.delete(String(binding.borrower.requestId));
  if (!owner.policyReservations.size) {
    owner.policyDrain?.resolve();
    owner.policyDrain = undefined;
    if (owner.pending.length) owner.immediate ??= setImmediate(() => flush(owner));
  }
}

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
      port.postMessage(
        ControlPhysicalForecastSchema.parse({
          version: CONTROL_WORKER_VERSION,
          id: request.id,
          database: request.database,
          status: 'physical-forecast',
          files,
        })
      );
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
              : request.mutation.kind;
    if (
      kind === 'harness-lifecycle' ||
      kind === 'worker-image' ||
      kind === 'backend-session' ||
      kind === 'worker-storage-binding'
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
  origin: 'checkpoint-pressure' | 'sqlite-lock' | 'queue-count' | 'cohort-bytes',
  scope: 'request' | 'batch',
  databasePending?: number
): void {
  if (refusalObservation.hasSubscribers)
    refusalObservation.publish({
      ids,
      origin,
      scope,
      at: performance.timeOrigin + performance.now(),
      pending: pendingIds.size,
      databasePending,
    });
}

/** Classifies a native failure without publishing its message, SQL or parameters. */
function failureCode(
  error: unknown,
  ids: readonly number[] = [],
  scope: 'request' | 'batch' = 'request'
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
  if (refusalObservation.hasSubscribers && ids.length) {
    const cause =
      error instanceof OperationError && error.code === 'usage_record_failed' ? error.cause : error;
    if (cause instanceof ControlStoreBusyError) observeRefusal(ids, 'checkpoint-pressure', scope);
    else if (
      cause !== null &&
      typeof cause === 'object' &&
      'code' in cause &&
      typeof cause.code === 'string' &&
      /^(SQLITE_BUSY|SQLITE_LOCKED)(_|$)/.test(cause.code)
    )
      observeRefusal(ids, 'sqlite-lock', scope);
  }
  if (
    error instanceof PreconditionError ||
    error instanceof ControlProductPreconditionError ||
    error instanceof WorkerRawOutputAuthorityError
  )
    return 'precondition';
  if (error instanceof ControlStoreBusyError) return 'busy';
  if (error instanceof ControlStoreNoSpaceError) return 'no-space';
  // The usage owner preserves its original SQLite cause; corruption still poisons this handle.
  const failure =
    error instanceof OperationError &&
    error.code === 'usage_record_failed' &&
    error.cause instanceof Database.SqliteError
      ? error.cause
      : error;
  const code =
    failure !== null && typeof failure === 'object' && 'code' in failure ? failure.code : null;
  if (code === 'ENOSPC' || code === 'SQLITE_FULL') return 'no-space';
  if (
    code === 'migration_missing' ||
    code === 'migration_failed' ||
    code === 'migration_unsupported_core' ||
    code === 'migration_unsupported_user' ||
    code === 'migration_unsupported_workspace' ||
    code === 'migration_unsupported_app'
  )
    return code;
  if (code === 'SQLITE_NOTADB' || (typeof code === 'string' && code.startsWith('SQLITE_CORRUPT')))
    return 'integrity';
  if (typeof code === 'string' && code.startsWith('SQLITE_CONSTRAINT')) return 'constraint';
  if (typeof code === 'string' && /^(SQLITE_BUSY|SQLITE_LOCKED)(_|$)/.test(code)) return 'busy';
  return 'sql-failed';
}

/** Accepts only cloneable SQLite scalars, with binary values restored to native buffers. */
function parameter(value: ControlSqlValue): string | number | bigint | Buffer | null {
  return value instanceof Uint8Array ? Buffer.from(value) : value;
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
  agentSessionId: string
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
  if (existing.length === 0) return;
  if (existing.length !== 1 || !control.attemptId)
    throw new Error('Workspace successor conflicts with its original obligations.');
  const core = openCoreReadDb(db.dataRoot);
  try {
    const attempt = requireSchedulerExecutionAttempt(core, control.attemptId);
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
      attempt.phase !== 'open' ||
      attempt.turnId !== execution.workId ||
      attempt.workspaceId !== db.workspaceId ||
      attempt.agentSessionId !== agentSessionId ||
      prior.agentSessionId !== agentSessionId ||
      !attempt.inputRef ||
      !control.inputRefs.includes(attempt.inputRef) ||
      carriage.bindingRef !== attempt.bindingRef ||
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
  input: Extract<ControlCoreJournalInput, { kind: 'read-original-stop-workspace' }>
): string {
  const attempt = requireSchedulerExecutionAttempt(core, input.attemptId);
  if (attempt.phase !== 'closing' || attempt.workspaceId !== input.workspaceId)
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

/** Persists the original Stop through the Workspace writer and returns its committed readback. */
function retainOriginalNanoHostStopInWorkspace(
  workspace: WorkspaceDb,
  core: CoreDb,
  native: Database.Database,
  input: Extract<WriteCommand, { operation: 'journal' }>['input'] & { kind: 'retain-original-stop' }
): string {
  const attempt = requireSchedulerExecutionAttempt(core, input.attemptId);
  const proof = NanoHostRetirementProofSchema.parse(JSON.parse(input.proofJson));
  if (
    attempt.phase !== 'closing' ||
    attempt.workspaceId !== workspace.workspaceId ||
    attempt.turnId !== input.turnId ||
    proof.attemptId !== attempt.attemptId
  )
    throw new ControlProductPreconditionError();
  const retained = () => readOriginalNanoHostRetirementProof(workspace, attempt);
  const fingerprint = commandInputHash(proof);
  let stored = retained();
  if (!stored) {
    const lease = readRetainedNanoHostSubmission(core, input.attemptId)?.lease;
    if (!lease) throw new ControlProductPreconditionError();
    const original = readNanoHostRecoveryLease(native, lease);
    const coordinates = {
      attemptId: input.attemptId,
      sessionDigest: commandInputHash(original.session),
      recoveryDigest: commandInputHash(original.proof),
    };
    if (proof.stop.proofKind === 'exact') {
      const selected = readOriginalExactStopPin(
        core,
        { sqlite: native },
        {
          ...coordinates,
          newResult: false,
          stop: proof.stop,
        }
      );
      if (!selected || !isDeepStrictEqual(selected.proof, proof))
        throw new ControlProductPreconditionError();
    } else {
      const target = getNanoHostRuntimeTarget({ sqlite: native }, original.session.runtimeTargetId);
      const sandboxId = nanoHostSandboxIdFromBackendSessionId(original.session.backendSessionId);
      const selected =
        target &&
        readOriginalPredecessorStopPin(core, { sqlite: native }, { ...coordinates, target });
      if (
        !target ||
        !selected ||
        proof.stop.sandboxId !== sandboxId ||
        proof.stop.incarnationId !== selected.claim.sandboxIncarnation ||
        proof.stop.requestId !==
          createNanoHostEffectRequest(original.session, attempt.attemptId, 'sandbox.delete', {
            attemptId: attempt.attemptId,
            sandboxId,
          }).requestId ||
        proof.createRequestId !== selected.createRequestId ||
        proof.fenceRef !== selected.fenceRef ||
        proof.placementDigest !== selected.placementDigest ||
        !isDeepStrictEqual(proof.claim, selected.claim) ||
        !isDeepStrictEqual(proof.membership, selected.membership) ||
        !isDeepStrictEqual(proof.stop.writerObservation, selected.writer) ||
        proof.stop.originPhysicalEpoch !== selected.predecessor.physicalEpoch ||
        proof.stop.observingPhysicalEpoch !== target.physicalEpoch ||
        proof.observer.targetId !== target.targetId ||
        proof.observer.identityId !== target.identityId ||
        proof.observer.deploymentId !== target.deploymentId ||
        proof.observer.connectionGeneration !== target.connectionGeneration
      )
        throw new ControlProductPreconditionError();
    }
    const intent: ExecutionJournalIntent = (() => {
      const subject = originalRelease(workspace, attempt);
      if (
        !subject ||
        (subject.create !== null && subject.create.requestId !== proof.createRequestId) ||
        attempt.attemptId !== proof.attemptId
      )
        throw new Error('NanoHost Stop has no original release obligation.');
      const { ref, release } = subject;
      const step = proofRef(ref);
      return {
        execution: release.execution,
        stepId: step.stepId,
        parentStepId: null,
        parent: null,
        inspectedStep: ref,
        carriage: {
          operation,
          requestId: step.stepId,
          sequence: null,
          bindingRef: release.carriage.bindingRef,
        },
        control: {
          ...release.control,
          kind: 'inspect-cleanup',
          target: null,
          operationId: null,
          deadlineUnixNano: null,
          invocationId: step.stepId,
          inputRefs: [JSON.stringify(proof)],
          outputRefs: [],
          fingerprint,
          retryPermitted: false,
        },
        span: {
          ...release.span,
          spanId: commandInputHash(step).slice(7, 23),
          parentSpanId: release.execution.span.spanId,
          name: operation,
          startTimeUnixNano: BigInt(Date.now()) * 1_000_000n,
          endTimeUnixNano: null,
          status: { code: 'UNSET' },
          events: [],
          links: [
            {
              traceId: release.span.traceId,
              spanId: release.span.spanId,
              flags: release.span.flags,
              attributes: [],
              droppedAttributesCount: 0,
            },
          ],
        },
      };
    })();
    applyOriginalWorkspaceStop(
      workspace,
      { kind: 'intent', inputJson: encodeExecutionJournalValue(intent) },
      requireOriginalWorkspaceTurnOwner
    );
    stored = retained();
  }
  if (!stored || !isDeepStrictEqual(stored.proof, proof))
    throw new ControlProductPreconditionError();
  if (stored.state === 'intent') {
    const root = readExecutionJournalRoot(workspace, stored.ref.execution);
    if (root.phase === 'closed') throw new ControlProductPreconditionError();
    const start = stored.intent.span.startTimeUnixNano;
    const now = BigInt(Date.now()) * 1_000_000n;
    applyOriginalWorkspaceStop(
      workspace,
      {
        kind: 'settle',
        inputJson: encodeExecutionJournalValue({
          ref: stored.ref,
          expectedExecutionRevision: root.revision,
          state: 'completed',
          outputRefs: [fingerprint],
          span: {
            ...stored.intent.span,
            // biome-ignore lint/complexity/useMathMinMax: Journal times are bigints.
            endTimeUnixNano: now < start ? start : now,
            status: { code: 'OK' },
          },
          nextPhase: root.phase,
          terminalCause: root.terminalCause,
          exclusionRefs: root.exclusionRefs,
        }),
      },
      requireOriginalWorkspaceTurnOwner
    );
  }
  const committed = retained();
  if (committed?.state !== 'completed' || !isDeepStrictEqual(committed.proof, proof))
    throw new ControlProductPreconditionError();
  return 'true';
}

/** Settles one original inspection intent and leaves the other acknowledgement independently replayable. */
function settleSealedInspectionInWorkspace(
  workspace: WorkspaceDb,
  core: CoreDb,
  native: Database.Database,
  input: Extract<WriteCommand, { operation: 'journal' }>['input'] & {
    kind: 'settle-sealed-inspection';
  }
): string {
  const attempt = requireSchedulerExecutionAttempt(core, input.attemptId);
  if (
    attempt.phase !== 'closing' ||
    !attempt.fenceRef ||
    attempt.workspaceId !== workspace.workspaceId ||
    attempt.turnId !== input.turnId
  )
    throw new ControlProductPreconditionError();
  const owner = { sqlite: native };
  const session = getWorkerBackendSession(owner, attempt.attemptId);
  const member = session && readOriginalWorkerRetirementMemberClaim(owner, session);
  const slot = member && readNanoHostSealedInspectionSlot(owner, member);
  if (!slot) return 'null';
  const plan = readOriginalNanoHostInspectionNoSend(workspace, attempt, slot);
  if (!plan) return 'null';
  const child = input.stage.kind === 'child';
  if (
    input.stage.kind === 'wait' &&
    (plan.child.state !== 'cancelled' || commandInputHash(slot) !== input.stage.slotDigest)
  )
    throw new ControlProductPreconditionError();
  const step = child ? plan.child : plan.wait;
  const intent = child ? plan.childIntent : plan.waitIntent;
  if (step.state !== 'cancelled') {
    const root = readExecutionJournalRoot(workspace, step.ref.execution);
    const now = BigInt(Date.now()) * 1_000_000n;
    const start = intent.span.startTimeUnixNano;
    applyOriginalWorkspaceStop(
      workspace,
      {
        kind: 'settle',
        inputJson: encodeExecutionJournalValue({
          ref: step.ref,
          expectedExecutionRevision: root.revision,
          state: 'cancelled',
          outputRefs: [plan.noSendRef],
          span: {
            ...intent.span,
            // biome-ignore lint/complexity/useMathMinMax: Journal times are bigints.
            endTimeUnixNano: now < start ? start : now,
            status: { code: 'ERROR' },
          },
          nextPhase: root.phase,
          terminalCause: root.terminalCause,
          exclusionRefs: root.exclusionRefs,
          ...(child && root.phase === 'open'
            ? {
                observedChild: {
                  control: intent.control,
                  parent: intent.parent,
                  carriage: intent.carriage,
                  inspectedStep: intent.inspectedStep,
                },
              }
            : {}),
        }),
      },
      requireOriginalWorkspaceTurnOwner
    );
  }
  const retained = readOriginalNanoHostInspectionNoSend(workspace, attempt, slot);
  if (retained?.child.state !== 'cancelled' || (!child && retained.wait.state !== 'cancelled'))
    throw new ControlProductPreconditionError();
  return JSON.stringify(slot);
}

/** Projects the original preparation proof without carrying package data or a database handle. */
function readPreparationCreateProof(
  workspace: WorkspaceDb,
  owner: { readonly sqlite: Database.Database },
  subject: NonNullable<ReturnType<typeof readNanoHostPreparationCreate>>
) {
  const { original, storageRef, generation, originPhysicalEpoch, connectionGeneration } =
    subject.create;
  const binding = getWorkerStorageBinding(owner, { storageRef });
  let retirement = null;
  if (
    subject.preGrant &&
    ['intent', 'failed'].includes(original.state) &&
    !original.control.outputRefs.length
  ) {
    const reservation = readNanoHostCreateReservationState(original.control, original.carriage);
    let settlementJson = null;
    if (original.state === 'intent') {
      const intent = readRetainedExecutionJournalIntent(workspace, original.ref);
      const root = readExecutionJournalRoot(workspace, original.ref.execution);
      if (readNanoHostCreateReservationState(intent.control, intent.carriage) !== reservation)
        throw new ControlProductPreconditionError();
      const now = BigInt(Date.now()) * 1_000_000n;
      settlementJson = encodeExecutionJournalValue({
        ref: original.ref,
        expectedExecutionRevision: root.revision,
        state: 'failed',
        outputRefs: [],
        span: {
          ...intent.span,
          // biome-ignore lint/complexity/useMathMinMax: Journal times are bigints.
          endTimeUnixNano:
            now < intent.span.startTimeUnixNano ? intent.span.startTimeUnixNano : now,
          status: { code: 'ERROR' },
        },
        nextPhase: root.phase,
        terminalCause: root.terminalCause,
        exclusionRefs: root.exclusionRefs,
      });
    }
    retirement = { reservation, settlementJson };
  }
  return {
    storageRef,
    generation,
    originPhysicalEpoch,
    connectionGeneration,
    binding,
    preGrant: subject.preGrant,
    retirement,
  };
}

/** Keeps one query-only peer connection so a yielding reader can compare its own revisions. */
function openCurrentPeerRead(path: string, ownerIdentity: string, assertOpening?: () => void) {
  const assertCurrent = () => {
    assertOpening?.();
    const file = lstatSync(path, { throwIfNoEntry: false });
    if (
      !file?.isFile() ||
      file.nlink !== 1 ||
      `${file.dev}:${file.ino}` !== ownerIdentity ||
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
                    lineage.agentSessionId !== input.identity.agentSessionId ||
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
      WHERE workspace_id=? AND thread_id=? AND turn_id=? AND agent_session_id=?
        AND input_ref=? AND binding_ref=?
      ORDER BY (phase = 'open') DESC LIMIT 1`
    )
    .get(
      workspaceId,
      threadId,
      turnId,
      input.identity.agentSessionId,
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
  const { operationId, inputRef, bindingRef, agentSessionId } = attempt;
  const grant =
    operationId &&
    readKernelSchedulerGrantInDb(
      core,
      { owner: { kind: 'server' }, executionId: attempt.attemptId },
      operationId
    );
  if (!grant || !grant.deadline || !inputRef || !bindingRef || !agentSessionId)
    throw new ServerOwnerAdmissionError('recovery-required');
  return { grant, attempt: { ...attempt, agentSessionId, inputRef, bindingRef } };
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
          const final = readNanoHostFinalCloseDecision(core, sqlite, input.attemptId, session);
          if (
            final.state === 'held' ||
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
            owner.runtimePolicy?.state === 'active'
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

/** Matches the durable Harness command, participant and live Turn before first carriage. */
function isOriginalHarnessLaunchCurrent(
  core: CoreDb,
  owner: OwnedDatabase,
  input: Extract<NanoHostOwnerMutation, { kind: 'read-harness-carriage' }>,
  incarnationId: string
): boolean {
  const { launch } = input;
  if (!launch) return true;
  const attempt = requireSchedulerExecutionAttempt(core, launch.attemptId);
  const workspace = readWorkspaceLifecycle(core.sqlite, attempt.workspaceId);
  if (
    attempt.phase !== 'open' ||
    attempt.workspaceId !== launch.workspaceId ||
    !attempt.inputRef ||
    attempt.bindingRef !== input.sandboxBindingRef ||
    attempt.agentSessionId !== launch.agentSessionId ||
    (attempt.deadline !== null && !(Date.parse(attempt.deadline) > Date.now())) ||
    workspace?.state !== 'active' ||
    workspace.generation === null ||
    !hasRc2SandboxParticipantClaim(owner, {
      workspaceId: attempt.workspaceId,
      dbGeneration: workspace.generation,
      incarnationId,
      agentSessionId: launch.agentSessionId,
      bindingId: launch.bindingId,
      harnessInstanceId: launch.harnessInstanceId,
      ...(launch.turnStart ? {} : { originalLaunchRef: launch.operationId }),
    })
  )
    return false;
  const binding = owner.sqlite
    .prepare(`SELECT h.schema_version AS schemaVersion, b.schema_version AS bindingSchemaVersion,
      b.runtime_env_check_versions_json AS versions
    FROM harness_instance_records h
    JOIN agent_session_runtime_bindings b ON b.harness_instance_id=h.harness_instance_id
    JOIN sandbox_runtime_records s ON s.sandbox_runtime_id=h.sandbox_runtime_id
    WHERE s.sandbox_runtime_id=? AND h.harness_instance_id=? AND h.harness_binding_ref=?
      AND h.operation=? AND h.operation_id=? AND h.operation_sequence=?
      AND h.operation_state='dispatched' AND b.agent_session_runtime_binding_id=?
      AND b.agent_session_id=? AND h.lifecycle_state='open' AND h.drain_state='accepting'
      AND s.lifecycle_state='open' AND s.health_state='ready' AND s.drain_state='accepting'
      AND s.cleanup_state='clean'
      AND (SELECT count(*) FROM harness_instance_records peer
        JOIN agent_session_runtime_bindings member ON member.harness_instance_id=peer.harness_instance_id
        JOIN sandbox_runtime_records sandbox ON sandbox.sandbox_runtime_id=peer.sandbox_runtime_id
        WHERE sandbox.sandbox_binding_ref=s.sandbox_binding_ref)=1`)
    .get(
      incarnationId,
      launch.harnessInstanceId,
      launch.harnessBindingRef,
      launch.turnStart ? 'turn.start' : 'session.open',
      launch.operationId,
      launch.sequence,
      launch.bindingId,
      launch.agentSessionId
    ) as
    | { schemaVersion: unknown; bindingSchemaVersion: unknown; versions: string | null }
    | undefined;
  if (!binding) return false;
  readRetainedV1(binding, () => binding);
  readRetainedV1({ schemaVersion: binding.bindingSchemaVersion }, () => binding);
  const file = readActiveWorkspaceFile(core, attempt.workspaceId);
  if (!input.workspaceIdentity || file.workspaceIdentity !== input.workspaceIdentity) return false;
  const packageId = attempt.inputRef;
  const current = withCurrentPeerRead(file.path, file.workspaceIdentity, (peer) =>
    peer
      .transaction(() => {
        const consumer = findNamedAgentEnvironmentPackageSnapshot(
          bindWorkspaceSqlite(peer, core.dataRoot, attempt.workspaceId),
          attempt.workspaceId,
          launch.agentSessionId,
          packageId
        )?.snapshot;
        if (
          !consumer ||
          consumer.scope.turnId !== attempt.turnId ||
          consumer.scope.threadId !== attempt.threadId
        )
          return false;
        return hasCurrentHarnessLaunchCredentials(core, launch, consumer, binding.versions);
      })
      .deferred()
  );
  if (!current) return false;
  if (!launch.turnStart) return true;
  const lease = readRetainedNanoHostSubmission(core, launch.attemptId)?.lease;
  const submitted = lease && readNanoHostRecoveryLease(owner.sqlite, lease).attempt;
  return (
    !!submitted &&
    submitted.workerControlTokenHash === launch.turnStart.controlTokenHash &&
    submitted.workerInferenceTokenHash === launch.turnStart.inferenceTokenHash &&
    submitted.workerCapabilityTokenHash === launch.turnStart.capabilityTokenHash &&
    submitted.recoveryState === null &&
    submitted.heartbeatDeadline > new Date().toISOString()
  );
}

/** Reads current Vault authority and compares it with the actual binding's retained material. */
function hasCurrentHarnessLaunchCredentials(
  core: CoreDb,
  launch: NonNullable<Extract<NanoHostOwnerMutation, { kind: 'read-harness-carriage' }>['launch']>,
  consumer: NonNullable<ReturnType<typeof findNamedAgentEnvironmentPackageSnapshot>>['snapshot'],
  versions: string | null
): boolean {
  const now = () => new Date().toISOString();
  try {
    assertCurrentWorkerCredentialAuthority(core, consumer, now);
    const carried = (versions ? JSON.parse(versions) : []) as unknown;
    if (!Array.isArray(carried)) return false;
    const retained = carried.map((row) =>
      ControlHarnessLifecycleInputSchema.retainedRuntimeEnvCheckVersion.parse(row)
    );
    for (const declaration of consumer.credentials.declarations) {
      if (declaration.visibility === 'runtime-env' || declaration.visibility === 'runtime-file') {
        const material = retained.findLast(
          (row) =>
            row.grantId === declaration.vaultGrantId &&
            (declaration.visibility === 'runtime-env'
              ? row.targetEnvVarName === declaration.targetEnvVarName
              : row.targetPath === declaration.targetPath)
        );
        const { reference } = assertCurrentWorkerCredentialAuthority(
          core,
          consumer,
          now,
          declaration
        );
        if (
          material?.vaultReferenceId !== reference.referenceId ||
          material.materialVersion !== reference.currentVersion
        )
          return false;
      }
    }
    const providers = consumer.credentials.declarations.filter(
      (declaration) => declaration.visibility === 'sandbox-provider'
    );
    if (providers.length !== launch.providerBindings.length) return false;
    for (const declaration of providers) {
      const bindings = launch.providerBindings.filter(
        (binding) => binding.declarationId === declaration.id
      );
      if (bindings.length !== 1) return false;
      assertCurrentWorkerProviderCredentialBinding(core, consumer, bindings[0]!, now);
    }
    return true;
  } catch {
    return false;
  }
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
    case 'read-runtime-target':
      return {
        kind: mutation.kind,
        value:
          mutation.unsealedIncarnationId &&
          isRc2SandboxIngressSealed(owner, mutation.unsealedIncarnationId)
            ? null
            : getNanoHostRuntimeTarget(owner, mutation.targetId),
      };
    case 'prepare-runtime-target-transition':
      return {
        kind: mutation.kind,
        value: prepareNanoHostRuntimeTargetTransition(
          sqlite,
          mutation.input,
          mutation.occurrenceId
        ),
      };
    case 'inspect-runtime-target-transition':
      return {
        kind: mutation.kind,
        value: inspectNanoHostRuntimeTargetTransition(sqlite, mutation.input),
      };
    case 'read-epoch-invalidation':
      return {
        kind: mutation.kind,
        value: NanoHostEpochInvalidationSchema.nullable().parse(
          readNanoHostEpochInvalidation(sqlite, mutation.requestId)
        ),
      };
    case 'read-covered-epoch-retirement':
      return {
        kind: mutation.kind,
        value: NanoHostCoveredReadinessCloseSchema.nullable().parse(
          readClosedNanoHostEpochCoverage(sqlite, mutation.placement)
        ),
      };
    case 'read-pending-epoch-retirement':
      return { kind: mutation.kind, value: readPendingNanoHostEpochRetirement(sqlite) };
    case 'read-release-refusal-orders':
      return withNanoHostCore(owner, mutation.coreIdentity, (core) => ({
        kind: mutation.kind,
        value: listSandboxReleaseRefusalOrders(core),
      }));
    case 'read-capture-anchors':
      return {
        kind: mutation.kind,
        value: readNanoHostWorkspaceCaptureAnchors(owner, mutation.sandboxBindingRef),
      };
    case 'read-cleanup-only':
      return withNanoHostCore(owner, mutation.coreIdentity, (core) => {
        const attempt = requireSchedulerExecutionAttempt(core, mutation.attemptId);
        if (commandInputHash(attempt) !== mutation.attemptDigest)
          return { kind: mutation.kind, value: null };
        if (mutation.unused) {
          if (!attempt.agentSessionId || !attempt.inputRef)
            return { kind: mutation.kind, value: null };
          const workspace = openAdmittedWorkspaceReadDb(core.dataRoot, attempt.workspaceId);
          try {
            const pkg = findNamedAgentEnvironmentPackageSnapshot(
              workspace,
              attempt.workspaceId,
              attempt.agentSessionId,
              attempt.inputRef
            )?.snapshot;
            return {
              kind: mutation.kind,
              value:
                (pkg &&
                  readRestartUnusedNanoHostPreparation(core, sqlite, workspace, pkg, attempt)) ??
                null,
            };
          } finally {
            workspace.sqlite.close();
          }
        }
        if (mutation.preparation) {
          const { readyBinding, unenqueued, observedAt, originalCreate } = mutation.preparation;
          const original = readNanoHostCleanupOnly(sqlite, attempt);
          const target =
            original && getNanoHostRuntimeTarget(owner, original.session.runtimeTargetId);
          if (
            !original ||
            !target?.ready ||
            !target.freshEmpty ||
            !target.predecessorFenced ||
            !target.physicalEpoch ||
            core.sqlite
              .prepare(`SELECT 1 FROM scheduler_execution_attempts
                WHERE attempt_id<>? AND phase<>'closed' AND
                  (turn_id=? OR agent_session_id=? OR binding_ref=?) LIMIT 1`)
              .get(attempt.attemptId, attempt.turnId, attempt.agentSessionId, attempt.bindingRef) ||
            (unenqueued
              ? !readUnenqueuedNanoHostCleanup(sqlite, attempt, original, target, unenqueued)
              : !readyBinding && !hasExclusiveNanoHostCleanupOnly(sqlite, original.session))
          )
            return { kind: mutation.kind, value: null };
          if (!readyBinding && observedAt === undefined && !originalCreate)
            return { kind: mutation.kind, value: { ...original, target } };
          const { session } = original;
          const file = readActiveWorkspaceFile(core, attempt.workspaceId);
          if (mutation.workspaceIdentity && file.workspaceIdentity !== mutation.workspaceIdentity)
            throw new ControlProductPreconditionError();
          return withCurrentPeerRead(file.path, file.workspaceIdentity, (peer) => {
            const workspace = bindWorkspaceSqlite(peer, core.dataRoot, attempt.workspaceId);
            const value = workspace.sqlite
              .transaction(() => {
                const pkg = findNamedAgentEnvironmentPackageSnapshot(
                  workspace,
                  attempt.workspaceId,
                  session.agentSessionId,
                  session.packageSnapshotId
                )?.snapshot;
                if (
                  readyBinding &&
                  (!pkg ||
                    !readNanoHostReadyBindingCleanup(
                      core,
                      sqlite,
                      workspace,
                      pkg,
                      attempt,
                      original,
                      target
                    ))
                )
                  return null;
                if (originalCreate) {
                  const subject = readNanoHostPreparationCreate(
                    workspace,
                    attempt,
                    session,
                    target,
                    () => pkg
                  );
                  const createProof =
                    subject && readPreparationCreateProof(workspace, owner, subject);
                  return { ...original, target, createProof };
                }
                if (observedAt === undefined) return { ...original, target };
                if (!pkg) return null;
                const occurrence = readNanoHostPreparationOccurrence(
                  workspace,
                  sqlite,
                  pkg,
                  attempt,
                  session,
                  target,
                  original
                );
                if (!occurrence) return null;
                const imageDecision =
                  occurrence === 'image'
                    ? readNanoHostInitialImageDecision(
                        workspace,
                        pkg,
                        attempt,
                        session,
                        target,
                        observedAt
                      )
                    : undefined;
                return { ...original, target, preparation: { occurrence, imageDecision } };
              })
              .deferred();
            return { kind: mutation.kind, value };
          });
        }
        return {
          kind: mutation.kind,
          value: readNanoHostCleanupOnly(sqlite, attempt),
        };
      });
    case 'read-cleanup-only-workspace':
      return withNanoHostCore(owner, mutation.coreIdentity, (core) => {
        const attempt = requireSchedulerExecutionAttempt(core, mutation.attemptId);
        if (!readNanoHostCleanupOnly(sqlite, attempt)) throw new ControlProductPreconditionError();
        const { path, ...value } = readActiveWorkspaceFile(core, attempt.workspaceId);
        return { kind: mutation.kind, value };
      });
    case 'read-recovery-lease':
      return withNanoHostCore(owner, mutation.coreIdentity, (core) => {
        const lease = readRetainedNanoHostSubmission(core, mutation.attemptId)?.lease;
        if (!lease || commandInputHash(lease) !== mutation.attemptDigest)
          throw new ControlProductPreconditionError();
        const { session, proof, attempt } = readNanoHostRecoveryLease(sqlite, lease);
        return {
          kind: mutation.kind,
          value: { session, proof, controlTokenHash: attempt.workerControlTokenHash },
        };
      });
    case 'read-recovery-sessions':
      return { kind: mutation.kind, value: listWorkerBackendSessions(owner) };
    case 'read-cleanup-backend':
      return {
        kind: mutation.kind,
        value: readNanoHostCleanupBackend(
          owner,
          mutation.packageSnapshotId,
          mutation.incarnationId
        ),
      };
    case 'read-cleanup-absence':
      return withNanoHostCore(owner, mutation.coreIdentity, (core) => ({
        kind: mutation.kind,
        value: readOriginalCleanupClaimAbsence(core, owner, mutation.input),
      }));
    case 'read-cleanup-carriage':
      return withNanoHostCore(owner, mutation.coreIdentity, (core) => {
        const value = readOriginalCleanupClaimCarriage(core, owner, mutation.input);
        return {
          kind: mutation.kind,
          value:
            value && value !== 'dispatch'
              ? NanoHostCleanupFinalCommitmentSchema.parse(value)
              : value,
        };
      });
    case 'read-predecessor-final':
      return withNanoHostCore(owner, mutation.coreIdentity, (core) => ({
        kind: mutation.kind,
        value: NanoHostPredecessorFinalReadbackSchema.parse(
          inspectAcceptedNanoHostFinalInDb(core, sqlite, mutation.attemptId)
        ),
      }));
    case 'read-orphan-retirement':
      return withNanoHostCore(owner, mutation.coreIdentity, (core) => {
        const lease = readRetainedNanoHostSubmission(core, mutation.attemptId)?.lease;
        if (!lease) return { kind: mutation.kind, value: null };
        const { session, proof } = readNanoHostRecoveryLease(sqlite, lease);
        const observationHash = hashNanoHostRecoveryObservation({ lease, session, proof });
        if (observationHash !== mutation.observationHash)
          return { kind: mutation.kind, value: null };
        const cleanup = readNanoHostOrphanCleanup(
          sqlite,
          { lease, expectedSession: session, expectedRecovery: proof },
          observationHash,
          (original) => verifyNanoHostCleanupSubmitPlacement(core, sqlite, lease, original)
        );
        return {
          kind: mutation.kind,
          value: cleanup && { cleanup, audit: inspectCoreNanoHostOrphanAudit(core, cleanup) },
        };
      });
    case 'read-collection-attachment': {
      requireWorkspaceCollectionAttachment(owner, mutation.input);
      const { carriage, runtimeTargetId, deploymentId, workspaceId, threadId, sandboxBindingRef } =
        mutation.input;
      if (carriage) {
        const session = getWorkerBackendSession(owner, carriage.attemptId);
        const target = getNanoHostRuntimeTarget(owner, runtimeTargetId);
        if (
          !session ||
          session.packageSnapshotId !== carriage.packageSnapshotId ||
          session.workspaceId !== workspaceId ||
          session.threadId !== threadId ||
          session.sandboxBindingRef !== sandboxBindingRef ||
          session.runtimeTargetId !== runtimeTargetId ||
          session.deploymentId !== deploymentId ||
          session.originPhysicalEpoch !== carriage.physicalEpoch ||
          target?.physicalEpoch !== carriage.physicalEpoch ||
          target.deploymentId !== deploymentId ||
          !target.ready ||
          !target.predecessorFenced ||
          !target.freshEmpty
        )
          throw new ControlProductPreconditionError();
      }
      return { kind: mutation.kind, value: null };
    }
    case 'read-harness-carriage':
      return withNanoHostCore(owner, mutation.coreIdentity, (core) => {
        const resident = sqlite
          .prepare(`SELECT sandbox_runtime_id AS incarnationId,
          runtime_target_id AS targetId, origin_physical_epoch AS epoch,
          sandbox_binding_ref AS bindingRef FROM sandbox_runtime_records
          WHERE sandbox_integration_binding_ref=? AND sandbox_binding_ref=?`)
          .get(mutation.integrationBindingRef, mutation.sandboxBindingRef) as
          | { incarnationId: string; targetId: string; epoch: string; bindingRef: string }
          | undefined;
        if (!resident) return { kind: mutation.kind, value: true };
        const expected = mutation.target;
        if (expected) {
          const target = getNanoHostRuntimeTarget(owner, resident.targetId);
          if (
            !target?.ready ||
            !target.freshEmpty ||
            !target.predecessorFenced ||
            resident.targetId !== expected.targetId ||
            resident.epoch !== expected.physicalEpoch ||
            target.identityId !== expected.identityId ||
            target.deploymentId !== expected.deploymentId ||
            target.physicalEpoch !== expected.physicalEpoch ||
            target.connectionGeneration !== expected.connectionGeneration ||
            target.receiptStoreId !== expected.receiptStoreId
          )
            return { kind: mutation.kind, value: true };
        }
        if (mutation.attachment) {
          if (mutation.attachment.sandboxBindingRef !== resident.bindingRef)
            throw new ControlProductPreconditionError();
          requireWorkspaceCollectionAttachment(owner, mutation.attachment);
        }
        if (!isOriginalHarnessLaunchCurrent(core, owner, mutation, resident.incarnationId))
          return { kind: mutation.kind, value: true };
        const executionId = sandboxReleaseRefusalExecutionId(
          resident.targetId,
          resident.epoch,
          resident.bindingRef
        );
        return { kind: mutation.kind, value: isSandboxReleaseRefusalFenced(core, executionId) };
      });
    case 'read-harness-binding': {
      const binding = sqlite
        .prepare(`SELECT h.schema_version AS schemaVersion,
        b.schema_version AS bindingSchemaVersion
        FROM harness_instance_records h JOIN agent_session_runtime_bindings b
          ON b.harness_instance_id=h.harness_instance_id
        JOIN sandbox_runtime_records s ON s.sandbox_runtime_id=h.sandbox_runtime_id
        WHERE h.harness_instance_id=? AND h.harness_binding_ref=? AND h.operation_id=?
          AND h.operation_sequence=? AND h.operation_state='dispatched'
          AND b.agent_session_runtime_binding_id=? AND b.agent_session_id=?`)
        .get(
          mutation.harnessInstanceId,
          mutation.harnessBindingRef,
          mutation.operationId,
          mutation.sequence,
          mutation.bindingId,
          mutation.agentSessionId
        ) as { schemaVersion: unknown; bindingSchemaVersion: unknown } | undefined;
      if (!binding) return { kind: mutation.kind, value: false };
      readRetainedV1(binding, () => binding);
      readRetainedV1({ schemaVersion: binding.bindingSchemaVersion }, () => binding);
      return { kind: mutation.kind, value: true };
    }
    case 'read-cleaned-delete': {
      const { observer, result } = mutation.input;
      if (result.proofKind !== 'exact' || result.observingPhysicalEpoch !== observer.physicalEpoch)
        return { kind: mutation.kind, value: false };
      const target = getNanoHostRuntimeTarget(owner, observer.targetId);
      if (
        !target?.ready ||
        !target.freshEmpty ||
        !target.predecessorFenced ||
        target.identityId !== observer.identityId ||
        target.deploymentId !== observer.deploymentId ||
        target.physicalEpoch !== observer.physicalEpoch ||
        target.connectionGeneration !== observer.connectionGeneration ||
        target.receiptStoreId !== observer.receiptStoreId
      )
        throw new ControlProductPreconditionError();
      const matches = listWorkerBackendSessions(owner).filter((session) => {
        if (
          session.backendKind !== 'openshell' ||
          session.deploymentId !== target.deploymentId ||
          session.runtimeTargetId !== target.targetId ||
          session.originPhysicalEpoch !== result.originPhysicalEpoch ||
          session.originPhysicalEpoch !== observer.physicalEpoch
        )
          return false;
        if (!session.attemptId.trim() || !session.packageSnapshotId.trim())
          throw new ControlProductPreconditionError();
        const sandboxId = nanoHostSandboxIdFromBackendSessionId(session.backendSessionId);
        return (
          sandboxId === result.sandboxId &&
          nanoHostIncarnationIdFromBackendSessionId(session.backendSessionId) ===
            result.incarnationId &&
          createNanoHostEffectRequest(session, session.attemptId, 'sandbox.delete', {
            attemptId: session.attemptId,
            sandboxId,
          }).requestId === result.requestId
        );
      });
      return {
        kind: mutation.kind,
        value: matches.length === 1 && ['physical-cleaned', 'cleaned'].includes(matches[0]!.state),
      };
    }
    case 'read-stop-observation':
      return withNanoHostCore(owner, mutation.coreIdentity, (core) => {
        const { original, observer, fenceRef } = mutation.input;
        if (observer) {
          const target = getNanoHostRuntimeTarget(owner, observer.targetId);
          if (
            !target?.ready ||
            !target.freshEmpty ||
            !target.predecessorFenced ||
            target.identityId !== observer.identityId ||
            target.deploymentId !== observer.deploymentId ||
            target.physicalEpoch !== observer.physicalEpoch ||
            target.connectionGeneration !== observer.connectionGeneration ||
            target.receiptStoreId !== observer.receiptStoreId
          )
            return { kind: mutation.kind, value: null };
        }
        const proof = readAppliedNanoHostPhysicalEpochFence(
          core,
          {
            deploymentId: original.deploymentId,
            runtimeTargetId: original.targetId,
            physicalEpoch: original.physicalEpoch,
            minimumGeneration: original.connectionGeneration,
          },
          fenceRef ?? null,
          sqlite
        );
        return {
          kind: mutation.kind,
          value: proof && {
            coveredGeneration: proof.coveredGeneration,
            fencedByEpoch: proof.fencedByEpoch,
          },
        };
      });
    case 'read-retirement-cover':
      return withNanoHostCore(owner, mutation.coreIdentity, (core) => ({
        kind: mutation.kind,
        value: readOriginalNanoHostRecoveryCover(core, owner, mutation),
      }));
    case 'read-retirement-exact-pin':
      return withNanoHostCore(owner, mutation.coreIdentity, (core) => ({
        kind: mutation.kind,
        value: readOriginalExactStopPin(core, owner, mutation.input),
      }));
    case 'read-retirement-predecessor-pin':
      return withNanoHostCore(owner, mutation.coreIdentity, (core) => ({
        kind: mutation.kind,
        value: readOriginalPredecessorStopPin(core, owner, mutation.input),
      }));
    case 'read-create-placement':
      return withNanoHostCore(owner, mutation.coreIdentity, (core) => {
        const input = mutation.input;
        const attempt = requireSchedulerExecutionAttempt(core, input.attemptId);
        const session = getWorkerBackendSession(owner, input.attemptId);
        const pin = session?.originalPlacement;
        const target = getNanoHostRuntimeTarget(owner, input.targetId);
        const workspace = readWorkspaceLifecycle(core.sqlite, attempt.workspaceId);
        const storage = input.storage && getWorkerStorageBinding(owner, input.storage);
        if (
          !pin ||
          attempt.phase !== 'open' ||
          attempt.workspaceId !== input.workspaceId ||
          session.packageSnapshotId !== attempt.inputRef ||
          session.turnId !== attempt.turnId ||
          session.workspaceId !== attempt.workspaceId ||
          session.threadId !== attempt.threadId ||
          session.agentSessionId !== attempt.agentSessionId ||
          session.originPhysicalEpoch !== input.physicalEpoch ||
          workspace?.state !== 'active' ||
          workspace.generation !== pin.dbGeneration ||
          !target?.ready ||
          !target.predecessorFenced ||
          !target.freshEmpty ||
          (input.connectionGeneration !== undefined &&
            target.connectionGeneration !== input.connectionGeneration) ||
          target.identityId !== pin.hostId ||
          target.deploymentId !== pin.deploymentId ||
          target.receiptStoreId !== pin.hostStoreId ||
          target.physicalEpoch !== pin.originalEpoch ||
          pin.targetId !== input.targetId ||
          pin.deploymentId !== input.deploymentId ||
          pin.originalEpoch !== input.physicalEpoch ||
          pin.incarnationId !== input.incarnationId ||
          pin.sandboxId !== input.sandboxId ||
          isRc2SandboxIngressSealed(owner, input.incarnationId) ||
          (pin.attachment.kind === 'compute-only'
            ? input.storage !== undefined
            : input.storage?.storageRef !== pin.attachment.storageRef ||
              input.storage.attachmentGeneration !== pin.attachment.attachmentGeneration ||
              storage?.state !== 'reserved' ||
              storage.attachmentGeneration !== pin.attachment.attachmentGeneration ||
              storage.workspaceId !== attempt.workspaceId ||
              storage.runtimeTargetId !== input.targetId ||
              storage.currentAgentSessionId !== attempt.agentSessionId ||
              storage.currentThreadId !== attempt.threadId)
        )
          throw new ControlProductPreconditionError();
        if (
          !currentSchedulerAdmissionWorkspaceAuthority(
            core,
            requireSchedulerExecutionAttemptAdmissionContext(core, input.attemptId),
            'runtime.launch',
            true
          )
        )
          return { kind: mutation.kind, value: 'launch-refused' };
        withCurrentPeerRead(
          workspaceDbPath(core.dataRoot, input.workspaceId),
          mutation.workspaceIdentity,
          (peer) =>
            peer
              .transaction(() => {
                const current = readExecutionJournalInvocation(
                  bindWorkspaceSqlite(peer, core.dataRoot, input.workspaceId),
                  {
                    execution: {
                      owner: { kind: 'workspace', workspaceId: input.workspaceId },
                      executionId: input.executionId,
                    },
                    stepId: input.stepId,
                  }
                );
                const expiry = current.control.deadlineUnixNano;
                const elapsed = process.hrtime.bigint() - current.clock.admittedMonotonicNano;
                const wall = BigInt(Date.now()) * 1_000_000n;
                if (
                  current.state !== 'intent' ||
                  current.control.attemptId !== attempt.attemptId ||
                  current.control.workId !== attempt.turnId ||
                  current.carriage.requestId !== input.requestId ||
                  readNanoHostCreateReservationState(current.control, current.carriage) !==
                    'requested' ||
                  expiry === null ||
                  elapsed < 0n ||
                  wall < current.clock.admittedUnixNano ||
                  wall >= expiry ||
                  current.clock.admittedUnixNano + elapsed >= expiry
                )
                  throw new ControlProductPreconditionError();
              })
              .deferred()
        );
        return { kind: mutation.kind, value: null };
      });
    case 'transport': {
      const input = mutation.input;
      if (
        input.kind === 'lifecycle-audit' ||
        input.kind === 'decommission-audit' ||
        ('actor' in input && input.actor !== undefined)
      )
        throw new ControlProductPreconditionError();
      return { kind: mutation.kind, value: applyNanoHostTransportMutation(sqlite, input) };
    }
    case 'runtime-target':
      return {
        kind: mutation.kind,
        value: applyNanoHostRuntimeTargetMutation(sqlite, mutation.input),
      };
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
      if (value !== null) throw new ControlProductPreconditionError();
      return { kind: mutation.kind, value };
    }
    case 'harness-turn-lifecycle':
      return withNanoHostCore(owner, mutation.coreIdentity, (coreDb) => {
        const input = mutation.input;
        const value =
          input.kind === 'sandbox.seal-stopped-ingress' ||
          input.kind === 'worker-retirement.cover' ||
          input.kind === 'sandbox.dispose-idle-members'
            ? applyOriginalNanoHostRetirement(coreDb, { sqlite }, input)
            : applyControlHarnessLifecycle({ sqlite }, input, { coreDb });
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
              mutation.attachment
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
              mutation.input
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
      return {
        kind: mutation.kind,
        value: applyControlWorkerImage({ sqlite }, mutation.input),
      };
    case 'prepared-image-result': {
      const { settlement, target, acquisitionDecisionDigest } = mutation.input;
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
      if (input.kind === 'transition' && input.toState === 'cleaned') {
        return withNanoHostCore(owner, mutation.coreIdentity, (core) => {
          refuseOrdinaryLinkedBackendFinish(core, input.attemptId);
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
            (input.retirementCoverWorkspace
              ? lease.attempt.phase === 'open'
              : lease.attempt.phase !== input.expectedPhase) ||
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
          if (classification.kind === 'retire-orphan')
            return {
              kind: mutation.kind,
              value: applyNanoHostAuditedOrphanRetirement(
                sqlite,
                { ...expected, kind: classification.kind },
                classification.audit,
                input.observationHash,
                verifyPlacement,
                (cleanup) => inspectCoreNanoHostOrphanAudit(core, cleanup)
              ),
            };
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
                readIdleDelete: (session) => readConsumedIdleDelete(core, session),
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
              removeNanoHostSandboxRuntimeByBinding({ sqlite }, session.sandboxBindingRef);
            return value;
          };
          const workspaceId = lease.attempt.workspaceId;
          let workspaceIdentity = input.workspaceIdentity;
          const workspacePath = workspaceDbPath(core.dataRoot, workspaceId);
          if (input.retirementCoverWorkspace) {
            if (
              classification.kind !== 'transition' ||
              classification.cleanupResult?.kind !== 'worker-retirement-covered' ||
              readWorkspaceLifecycle(core.sqlite, workspaceId)?.state !== 'active'
            )
              throw new ControlProductPreconditionError();
            if (!workspaceIdentity) {
              const file = lstatSync(workspacePath, { throwIfNoEntry: false });
              if (
                !file?.isFile() ||
                file.nlink !== 1 ||
                realpathSync(workspacePath) !== workspacePath
              )
                throw new ServerOwnerAdmissionError('recovery-required');
              workspaceIdentity = `${file.dev}:${file.ino}`;
            }
          }
          return {
            kind: mutation.kind,
            value: workspaceIdentity
              ? withCurrentPeerRead(workspacePath, workspaceIdentity, (peer) =>
                  peer
                    .transaction(() => apply(bindWorkspaceSqlite(peer, core.dataRoot, workspaceId)))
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
        const file = readActiveWorkspaceFile(core, attempt.workspaceId);
        if (file.workspaceIdentity !== input.workspaceIdentity)
          throw new ControlProductPreconditionError();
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
            ? core.sqlite
                .prepare('SELECT 1 FROM control_executions WHERE id=?')
                .get(attempt.attemptId)
            : !grant ||
              !verifyNanoHostCleanupSubmitPlacement(core, sqlite, grant.lease, session)) ||
          core.sqlite
            .prepare(`SELECT 1 FROM scheduler_execution_attempts
            WHERE attempt_id<>? AND phase<>'closed' AND
              (turn_id=? OR agent_session_id=? OR binding_ref=?) LIMIT 1`)
            .get(attempt.attemptId, attempt.turnId, attempt.agentSessionId, attempt.bindingRef)
        )
          throw new ControlProductPreconditionError();
        return withCurrentPeerRead(file.path, input.workspaceIdentity, (peer) =>
          peer
            .transaction(() => {
              const workspace = bindWorkspaceSqlite(peer, core.dataRoot, attempt.workspaceId);
              const pkg = findNamedAgentEnvironmentPackageSnapshot(
                workspace,
                attempt.workspaceId,
                session.agentSessionId,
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
              if (!readyBindingProof && attempt.operationId !== null && attempt.deadline === null) {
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
                      : input.classification.kind !== 'finish' || !coordinates.proof?.imageDecision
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
                    evidence.agentSessionId === session.agentSessionId &&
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
      const reservation = mutation.reservation;
      if (reservation) {
        const { coreIdentity, ...original } = reservation;
        return withNanoHostCore(owner, coreIdentity, (coreDb) => ({
          kind: mutation.kind,
          value: applyControlWorkerStorageBinding({ sqlite }, mutation.input, {
            coreDb,
            // The Native dispatcher joins the two owners without an M6-to-M4 dependency.
            pinOriginalReservation(binding) {
              if (!binding.currentAgentSessionId || !binding.currentThreadId)
                throw new ControlProductPreconditionError();
              try {
                pinNanoHostOriginalReservation({ sqlite }, coreDb, {
                  ...original,
                  workspaceId: binding.workspaceId,
                  agentSessionId: binding.currentAgentSessionId,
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
        }));
      }
      return {
        kind: mutation.kind,
        value: applyControlWorkerStorageBinding({ sqlite }, mutation.input),
      };
    }
    case 'worker-storage-purge':
      // The Scheduler census is rechecked on the pinned Core peer inside this deciding commit.
      return withNanoHostCore(owner, mutation.coreIdentity, (coreDb) => ({
        kind: mutation.kind,
        value: applyControlWorkerStorageBinding({ sqlite }, mutation.input, { coreDb }),
      }));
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
  if (owner.timer !== null) clearTimeout(owner.timer);
  if (owner.immediate !== null) clearImmediate(owner.immediate);
  owner.timer = null;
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

/** Derives native Turn and AgentSession ordering lanes from executed owners, never read-only provenance. */
function requestLanes(owner: OwnedDatabase, request: WriteCommand): ReadonlySet<string> {
  const lanes = new Set<string>();
  const add = (transition: Pick<ControlProductTransition, 'products' | 'entries'>) => {
    for (const product of transition.products) {
      if (product.kind !== 'turn') continue;
      if (!owner.productOwner) throw new ControlProductPreconditionError();
      const turn = decodeControlProduct('turn', product.record, owner.productOwner);
      lanes.add(turn.id as string);
      if (typeof turn.agentSessionId === 'string') lanes.add(`session:${turn.agentSessionId}`);
    }
    for (const product of transition.products) {
      if (product.kind !== 'agent-session') continue;
      if (!owner.productOwner) throw new ControlProductPreconditionError();
      lanes.add(
        `session:${decodeControlProduct('agent-session', product.record, owner.productOwner).id}`
      );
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
      input.kind === 'cancel-untouched-preparation' ||
      input.kind === 'resolve-covered-collection-loss' ||
      input.kind === 'retain-original-stop' ||
      input.kind === 'settle-sealed-inspection'
    ) {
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
    if (owner.sqlite.prepare('SELECT 1 FROM control_executions WHERE id=?').get(ref.executionId))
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
      lanes.add(`session:${request.input.lineage.agentSessionId}`);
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
      } else if (
        request.input.kind === 'retirement-inspection-intent' ||
        request.input.kind === 'read-original-stop-workspace'
      ) {
        if (owner.scopeDb?.scope !== 'core') throw new ControlProductPreconditionError();
        lanes.add(requireSchedulerExecutionAttempt(owner.scopeDb, request.input.attemptId).turnId);
      } else if (
        request.input.kind === 'containment-inspect' ||
        request.input.kind === 'containment-intent' ||
        request.input.kind === 'containment-check' ||
        request.input.kind === 'containment-settle' ||
        request.input.kind === 'containment-cancel' ||
        request.input.kind === 'containment-outcome' ||
        request.input.kind === 'containment-review' ||
        request.input.kind === 'containment-stop' ||
        request.input.kind === 'containment-stop-outcome'
      ) {
        lanes.add('security-containment');
        if (request.input.kind === 'containment-intent') {
          lanes.add(request.input.lineage.turnId);
          lanes.add(`session:${request.input.lineage.agentSessionId}`);
        }
      } else if (request.input.kind === 'image-abandon' || request.input.kind === 'image-result') {
        if (!owner.scopeDb) throw new ControlProductPreconditionError();
        lanes.add(readExecutionJournalRoot(owner.scopeDb, request.input.ref.execution).workId);
      } else if (request.input.kind === 'sandbox-release-refusal') {
        lanes.add(`runtime-target:${request.input.target.targetId}`);
      } else if (
        request.input.kind === 'undelivered-refusal-successor' ||
        request.input.kind === 'orphan-retirement'
      ) {
        if (owner.scopeDb?.scope !== 'core') throw new ControlProductPreconditionError();
        lanes.add(requireSchedulerExecutionAttempt(owner.scopeDb, request.input.attemptId).turnId);
      } else if (request.input.kind === 'sandbox-release-refusal-handoff') {
        lanes.add(request.input.ref.execution.executionId);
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
    case 'vault': {
      const authority =
        request.input.kind === 'reference-login-state' &&
        'coreConfirmedQuarantine' in request.input.record
          ? request.input.record.coreConfirmedQuarantine.binding
          : request.input.kind === 'reference-advance' || request.input.kind === 'receipt-create'
            ? request.input.record.loginBinding
            : undefined;
      if (!authority) break;
      lanes.add(authority.binding.consumer.scope.turnId);
      lanes.add(`session:${authority.binding.consumer.scope.agentSessionId}`);
      const caller = authority.policyProof?.caller;
      if (caller?.kind === 'worker') {
        lanes.add(caller.lineage.turnId);
        lanes.add(`session:${caller.lineage.agentSessionId}`);
      } else if (caller?.kind === 'coordinator') lanes.add(caller.turnId);
      break;
    }
    case 'nanohost-owner':
      if (request.mutation.kind === 'backend-session-materialize') {
        lanes.add(request.mutation.input.lineage.turnId);
        lanes.add(`session:${request.mutation.input.identity.agentSessionId}`);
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
          lanes.add(`session:${session.agentSessionId}`);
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
      const { turnId, agentSessionId } = requireSchedulerExecutionAttempt(
        core,
        request.input.attemptId
      );
      lanes.add(turnId);
      if (agentSessionId) lanes.add(`session:${agentSessionId}`);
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
        request.operation === 'item' ? request.input.item.turnId : request.input.turnId;
      lanes.add(turnId);
      if (!owner.productOwner) throw new ControlProductPreconditionError();
      const turn = readProduct(owner.sqlite, owner.productOwner, 'turn', turnId);
      if (typeof turn?.record.agentSessionId === 'string')
        lanes.add(`session:${turn.record.agentSessionId}`);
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
          .prepare('SELECT turn_id, agent_session_id FROM capability_calls WHERE call_id=?')
          .get(callId) as
          | {
              turn_id: string | null;
              agent_session_id: string | null;
            }
          | undefined;
        if (call?.turn_id) lanes.add(call.turn_id);
        if (call?.agent_session_id) lanes.add(`session:${call.agent_session_id}`);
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
        if (input.event.agentSessionId) lanes.add(`session:${input.event.agentSessionId}`);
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
      if (context && 'agentSessionId' in context && typeof context.agentSessionId === 'string')
        lanes.add(`session:${context.agentSessionId}`);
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
  // Core orders its retained requests without querying another owner's product table.
  const productOwner =
    owner.serverOwner === 'server-work'
      ? ({ kind: 'server' } as const)
      : owner.productOwner?.kind === 'workspace'
        ? owner.productOwner
        : undefined;
  for (const turnId of [...lanes].filter((id) => isEntityId('tu', id))) {
    const sessionId = productOwner
      ? readProduct(owner.sqlite, productOwner, 'turn', turnId)?.record.agentSessionId
      : undefined;
    if (typeof sessionId === 'string') lanes.add(`session:${sessionId}`);
    else
      for (const earlier of owner.pending.filter((request) => request.lanes.has(turnId)))
        for (const lane of earlier.lanes) if (lane.startsWith('session:')) lanes.add(lane);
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
    request.lanes.size === 0 &&
    !request.cohort
  );
}

/** Only administrative capture can yield its place; ordinary predecessors retain exact order. */
function effectivePendingHead(owner: OwnedDatabase): WriteRequest | undefined {
  return owner.pending.find((request) => !yieldingSchema(request));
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
    refusal.domain.code === 'schema_readset_changed' ||
    (!failed.barrier && failed.lanes.size === 0 && !failed.cohort)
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
  const policy = request.policyReadState;
  if (policy) {
    if (policy.returning) return;
    if (result.status === 'error' && result.commit === 'unknown') {
      policy.returning = true;
      request.ready = false;
      reply(result); // Only actual borrower exit can settle opaque physical custody.
      return;
    }
    // Outer SQL is terminal, but Core retirement also owns this exact physical reader.
    // Never remove the grant while that handle can still keep Core authority alive.
    try {
      if (!policy.reader) throw new ControlProductPreconditionError();
      policy.reader.close();
      if (policy.reader.open) throw new ControlProductPreconditionError();
    } catch {
      policy.returning = true;
      request.ready = false;
      // Even a committed result is UNKNOWN to the caller on failed physical cleanup.
      // Keep the original slot/grant parked: Main must join actual borrower exit
      // before its first cleanup return. No return-needed or synthetic abort here.
      reply(failure(request.id, 'unavailable', 'unknown'));
      return;
    }
  }
  if (policy?.grant) {
    policy.returning = true;
    request.ready = false;
    // This request is still the original bounded slot. Nothing can replay its SQL
    // while the covering outer-commit/abort waits for the funded return acknowledgement.
    const closed = policy.returned.promise
      .then(
        () => {
          request.policyReadState = undefined;
          complete(owner, request, result);
          schedule(owner);
        },
        () => {
          request.policyReadState = undefined;
          complete(owner, request, failure(request.id, 'unavailable', 'unknown'));
          schedule(owner);
        }
      )
      .finally(() => owner.preparations.delete(closed));
    request.preparation = closed;
    owner.preparations.add(closed);
    port.postMessage({
      version: CONTROL_WORKER_VERSION,
      id: request.id,
      status: 'runtime-policy-return-needed',
      database: request.database,
      openingRequestId: owner.openingRequestId,
      binding: policy.grant.binding,
    });
    return;
  }
  owner.pending.splice(owner.pending.indexOf(request), 1);
  // Later barriers retain predecessor metadata until settlement, never this consumed file body.
  if (request.operation === 'recovery-target-preparation')
    Object.assign(request, { preparedTargetProof: undefined });
  try {
    request.preparedSchemaApplication?.close();
    request.preparedVaultRead?.close();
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
      }
    }
    reply(result);
  } finally {
    request.finish();
  }
}

/** Selects ready causal prefixes, so one Turn's file preparation cannot stop an independent Turn. */
function readyBatch(owner: OwnedDatabase): WriteRequest[] {
  const blocked = new Set<string>();
  const result: WriteRequest[] = [];
  const first = effectivePendingHead(owner);
  for (const request of owner.pending) {
    if (yieldingSchema(request)) continue;
    if (request.barrier) {
      if (result.length === 0 && first === request && request.ready) result.push(request);
      break;
    }
    if (!request.ready || [...request.lanes].some((turn) => blocked.has(turn))) {
      for (const turn of request.lanes) blocked.add(turn);
      continue;
    }
    if (request.cohort) {
      if (result.includes(request)) continue;
      const members = owner.pending.filter((member) => member.cohort === request.cohort);
      if (
        members.length !== request.cohort.size ||
        members.some(
          (member) => !member.ready || [...member.lanes].some((lane) => blocked.has(lane))
        ) ||
        result.length + members.length > CONTROL_WORKER_LIMITS.batchTransitions
      ) {
        for (const member of members) for (const lane of member.lanes) blocked.add(lane);
        continue;
      }
      result.push(...members);
    } else result.push(request);
    if (result.length === CONTROL_WORKER_LIMITS.batchTransitions) break;
  }
  return result;
}

/** Refuses only already admitted successors; a fresh later invocation gets its normal SQL checks. */
function refuseSuccessors(
  owner: OwnedDatabase,
  failed: WriteRequest,
  excluded: ReadonlySet<WriteRequest> = new Set()
): void {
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
    if (
      excluded.has(request) ||
      (!barrierFailed && !request.barrier && ![...request.lanes].some((turn) => turns.has(turn)))
    )
      continue;
    request.predecessorFailed = true;
    barrierFailed ||= request.barrier;
    for (const turn of request.lanes) turns.add(turn);
  }
}

/** A poisoned handle disposes only ready causal prefixes after their started file work drains. */
function refusePoisonedPending(owner: OwnedDatabase): void {
  let ready = readyBatch(owner);
  while (ready.length) {
    for (const request of ready) {
      releaseContentPublications(owner.publications, request.preparedPublications ?? []);
      complete(owner, request, failure(request.id, 'unavailable'));
    }
    ready = readyBatch(owner);
  }
}

/**
 * Commits at most 32 transitions, with a savepoint per transition.
 *
 * Entry failures roll back before siblings proceed. Mutation replies wait for outer COMMIT, including error replies, so an enclosing failure cannot become success. An unchanged leading MCP observation can reply from already durable facts without BEGIN. A commit failure poisons this handle: original receipt inspection, not automatic retry or an invented recovery path, decides uncertain results.
 */
function flush(owner: OwnedDatabase): void {
  unschedule(owner);
  // Publication is a sole FIFO barrier, outside SQL: rollback cannot leave an active memory marker.
  const policy = effectivePendingHead(owner);
  if (policy?.operation === 'runtime-policy-publication') {
    if (!policy.ready) return;
    // A queued close fences later borrowing; its ACK waits for actual borrower termination.
    // Return continuations must remain dispatchable while this sole FIFO barrier is parked.
    if (policy.input.kind === 'close' && owner.policyReservations.size) return;
    let outcome: ControlWorkerReply;
    try {
      if (policy.refusal || policy.predecessorFailed || owner.poisoned)
        throw new ControlProductPreconditionError();
      if (owner.scopeDb?.scope !== 'core' || !owner.runtimePolicy)
        throw new ControlProductPreconditionError();
      outcome = {
        version: CONTROL_WORKER_VERSION,
        id: policy.id,
        status: 'ok',
        operation: 'runtime-policy-publication',
        result: applyRuntimePolicyPublication(owner.runtimePolicy, policy.input),
      };
      if (!isControlWorkerReply(outcome)) throw new ControlProductPreconditionError();
    } catch (error) {
      refuseSuccessors(owner, policy);
      outcome =
        policy.refusal ?? failure(policy.id, failureCode(error, [policy.id]), 'not-committed');
    }
    complete(owner, policy, outcome);
    if (readyBatch(owner).length) owner.immediate = setImmediate(() => flush(owner));
    return;
  }
  // Reuse only an actual leading prefix after earlier mutation ACKs; never read ahead into a selected batch.
  while (owner.scopeDb?.scope === 'workspace') {
    const first = owner.pending[0];
    if (
      !first?.ready ||
      first.refusal ||
      first.predecessorFailed ||
      first.operation !== 'capability' ||
      first.preparedCapability?.kind !== 'mcp-schema'
    )
      break;
    let outcome: ControlWorkerReply;
    try {
      const result = tryControlCapabilityReuse(owner.scopeDb, first.preparedCapability);
      if (result === undefined) break;
      outcome = {
        version: CONTROL_WORKER_VERSION,
        id: first.id,
        status: 'ok',
        operation: 'capability',
        result,
      };
      if (!isControlWorkerReply(outcome)) throw new Error('Invalid database writer result.');
    } catch {
      // The ordinary savepoint owns refusals and poisoning; no fast-path failure becomes success.
      break;
    }
    complete(owner, first, outcome);
  }
  // Archive starts a batch so its immutable canonical proof includes every earlier committed writer.
  const archive = effectivePendingHead(owner);
  if (archive && archivedThreads(archive).length > 0 && owner.scopeDb?.scope === 'workspace') {
    const first = archive;
    if (!first.ready) return;
    // Both synchronous receipt reads and asynchronous proof failures stay with this scope.
    const refuse = (error: unknown) => {
      refuseSuccessors(owner, first);
      releaseContentPublications(owner.publications, first.preparedPublications ?? []);
      const code = failureCode(error, [first.id]);
      if (code === 'integrity') owner.poisoned = true;
      const domain = domainRefusal(first.operation, error, first);
      complete(
        owner,
        first,
        domain ? { ...failure(first.id, 'precondition'), domain } : failure(first.id, code)
      );
      if (owner.poisoned) refusePoisonedPending(owner);
      else schedule(owner);
    };
    // Exact replay needs no new immutable proof; admission still verifies the original receipt.
    let retainedReceipt: unknown;
    try {
      retainedReceipt =
        first.operation === 'transition' &&
        'receipt' in first.transition &&
        owner.sqlite
          .prepare('SELECT 1 FROM idempotency_requests WHERE request_key=? AND expires_at>?')
          .get(first.transition.receipt.key, first.transition.receipt.createdAt);
    } catch (error) {
      refuse(error);
      return;
    }
    if (!retainedReceipt && !first.preparedPending) {
      first.ready = false;
      let preparation: Promise<void>;
      preparation = prepareControlPendingArchive(owner.scopeDb, owner.contentMount)
        .then((preparedPending) => {
          if (owner.poisoned || databases.get(first.database) !== owner)
            throw new ControlProductPreconditionError();
          Object.assign(first, { preparedPending, ready: true });
          schedule(owner);
        })
        .catch(refuse)
        .finally(() => owner.preparations.delete(preparation));
      first.preparation = preparation;
      owner.preparations.add(preparation);
      return;
    }
  }
  const selected = readyBatch(owner);
  if (selected.length === 0) return;
  // The Schema barrier is the leading sole request. No await separates final CAS,
  // create-only history publication and the existing covering FULL SQL commit.
  for (const request of selected) {
    if (!request.preparedSchemaApplication || request.refusal || request.predecessorFailed)
      continue;
    try {
      request.preparedSchemaApplication.publishHistory();
    } catch (error) {
      const domain = domainRefusal(request.operation, error, request);
      request.refusal = domain
        ? { ...failure(request.id, 'precondition'), domain }
        : failure(request.id, failureCode(error, [request.id]));
      refuseSuccessors(owner, request);
    }
  }
  const publications = new Map(
    selected.flatMap((request) =>
      (request.preparedPublications ?? []).map(
        (path) => [path, owner.publications.get(path)] as const
      )
    )
  );
  const requiredDirectories = new Map(
    selected.map((request) => [
      request,
      (request.preparedDirectories ?? []).filter((directory) => {
        const shared = (request.preparedPublications ?? []).filter(
          (path) => dirname(path) === directory
        );
        return (
          !shared.length || shared.some((path) => !publications.get(path)?.directorySynchronized)
        );
      }),
    ])
  );
  for (const request of selected)
    releaseContentPublications(owner.publications, request.preparedPublications ?? []);
  // A completed parent barrier is shared only while an already admitted reference still owns it.
  const directoryErrors = new Map<string, ControlWorkerFailureCode>();
  for (const directory of new Set([...requiredDirectories.values()].flat())) {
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
      for (const [path, publication] of publications)
        if (publication && dirname(path) === directory) publication.directorySynchronized = true;
    } catch (error) {
      directoryErrors.set(
        directory,
        failureCode(
          error,
          selected
            .filter((request) => requiredDirectories.get(request)?.includes(directory))
            .map((request) => request.id),
          'batch'
        )
      );
    }
  }
  for (const request of selected) {
    if (request.refusal || request.predecessorFailed) refuseSuccessors(owner, request);
    for (const directory of requiredDirectories.get(request) ?? []) {
      const code = directoryErrors.get(directory);
      if (code) {
        refuseSuccessors(owner, request);
        request.refusal ??= failure(request.id, code, 'not-committed');
        break;
      }
    }
  }
  const batch = selected;
  if (
    batch.every(
      (request) => (request.refusal || request.predecessorFailed) && !request.protocolAudit
    )
  ) {
    for (const request of batch)
      complete(
        owner,
        request,
        request.refusal ?? failure(request.id, 'precondition', 'not-committed')
      );
    if (readyBatch(owner).length) owner.immediate = setImmediate(() => flush(owner));
    return;
  }
  // Re-sample only the selected request's canonical sources at the synchronous SQL head.
  for (const request of batch) {
    if (
      (!request.preparedVaultRead && !request.policyReadState) ||
      request.refusal ||
      request.predecessorFailed
    )
      continue;
    try {
      const policy = request.policyReadState;
      if (policy) {
        if (!policy.reader) throw new ControlProductPreconditionError();
        const physical = statSync(policy.reader.name);
        const workspace = statSync(owner.path);
        if (
          `${workspace.dev}:${workspace.ino}` !== owner.identity ||
          realpathSync(owner.path) !== owner.path
        )
          throw new ControlProductPreconditionError();
        if (
          !policy.grant ||
          !policy.reader.open ||
          !policy.reader.readonly ||
          policy.reader.inTransaction ||
          `${physical.dev}:${physical.ino}` !== policy.coreIdentity ||
          policy.grant.binding.borrower.openingRequestId !== owner.openingRequestId
        )
          throw new ControlProductPreconditionError();
      }
      request.preparedVaultRead?.sampleHead();
    } catch (error) {
      const domain = domainRefusal(request.operation, error, request);
      request.refusal = domain
        ? { ...failure(request.id, 'precondition'), domain }
        : failure(request.id, failureCode(error, [request.id]), 'not-committed');
      refuseSuccessors(owner, request);
    }
  }
  let bodyFinished = false;
  let commitSucceeded = false;
  let checkpointBlocked = false;
  let replies: ControlWorkerReply[];
  try {
    replies = owner.writer.write((sqlite) => {
      const outcomes: ControlWorkerReply[] = [];
      for (const request of batch) {
        sqlite.exec('SAVEPOINT control_transition');
        try {
          if (request.refusal || request.predecessorFailed) {
            // The attempted product tuple stays absent. Its existing Audit owner alone
            // joins this FULL commit before the protocol refusal is acknowledged.
            if (request.protocolAudit && !request.predecessorFailed)
              apply(sqlite, [request.protocolAudit]);
            sqlite.exec('RELEASE control_transition');
            outcomes.push(request.refusal ?? failure(request.id, 'precondition', 'not-committed'));
            continue;
          }
          let outcome: ControlWorkerReply;
          if (request.operation === 'schema-application') {
            if (!request.preparedSchemaApplication) throw new ControlProductPreconditionError();
            request.preparedSchemaApplication.revalidate();
            apply(sqlite, request.preparedSchemaApplication.statements);
            outcome = {
              version: CONTROL_WORKER_VERSION,
              id: request.id,
              status: 'ok',
              operation: 'schema-application',
              result: request.preparedSchemaApplication.result,
            };
          } else if (request.operation === 'transition') {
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
            } else if (
              'kind' in request.transition &&
              request.transition.kind === 'scheduler-work'
            ) {
              if (owner.scopeDb?.scope !== 'core' || !request.preparedSchedulerAdmission)
                throw new ControlProductPreconditionError();
              result = applyControlAdmission(owner.scopeDb, {
                kind: 'scheduler-work',
                input: request.preparedSchedulerAdmission,
              });
            } else if ('kind' in request.transition) {
              if (!owner.scopeDb || !owner.productOwner)
                throw new ControlProductPreconditionError();
              result = applyControlAdmission(owner.scopeDb, request.transition);
            } else {
              if (!owner.productOwner) throw new ControlProductPreconditionError();
              result = applyControlAdmission(
                sqlite,
                owner.productOwner,
                request.transition,
                request.preparedEntries ?? []
              );
            }
            if (
              result &&
              'replayed' in result &&
              !result.replayed &&
              owner.scopeDb?.scope === 'workspace'
            )
              for (const threadId of archivedThreads(request)) {
                if (!request.preparedPending) throw new ControlProductPreconditionError();
                assertControlPendingArchive(owner.scopeDb, threadId, request.preparedPending);
              }
            if (
              result &&
              'replayed' in result &&
              !result.replayed &&
              'products' in request.transition
            )
              for (const command of request.transition.pending ?? []) {
                if (owner.scopeDb?.scope !== 'workspace')
                  throw new ControlProductPreconditionError();
                applyControlPendingCommand(
                  owner.scopeDb,
                  command,
                  request.preparedPending ?? { entries: [], dependencies: [] }
                );
              }
            outcome = {
              version: CONTROL_WORKER_VERSION,
              id: request.id,
              status: 'ok',
              operation: 'transition',
              result,
            };
          } else if (request.operation === 'item' || request.operation === 'event') {
            const plan =
              request.operation === 'item' ? request.preparedItem : request.preparedEvent;
            if (!owner.productOwner || !plan || !owner.scopeDb)
              throw new ControlProductPreconditionError();
            const turnId =
              request.operation === 'item' ? request.input.item.turnId : request.input.turnId;
            if (
              readProduct(sqlite, owner.productOwner, 'turn', turnId)?.revision !==
              plan.head.revision
            )
              throw new ControlProductPreconditionError();
            if (request.operation === 'item' && request.mcpCall) {
              if (
                owner.scopeDb.scope !== 'workspace' ||
                request.input.category !== 'already-decided-publication' ||
                request.preparedItem!.replay
              )
                throw new ControlProductPreconditionError();
              applyControlMcpItemSettlement(
                owner.scopeDb,
                request.preparedItem!.item,
                request.mcpCall
              );
            }
            if (request.preparedPublication)
              applyControlPublication(
                owner.scopeDb,
                request.itemPublication!,
                request.preparedPublication
              );
            else if (!plan.replay)
              applyControlProducts(
                sqlite,
                owner.productOwner,
                [{ kind: 'turn', expectedRevision: plan.head.revision, record: plan.head.record }],
                request.preparedEntries ?? []
              );
            outcome = {
              version: CONTROL_WORKER_VERSION,
              id: request.id,
              status: 'ok',
              ...(request.operation === 'item'
                ? { operation: 'item' as const, result: request.preparedItem!.item }
                : { operation: 'event' as const, result: request.preparedEvent!.event }),
            };
          } else if (request.operation === 'products') {
            if (!owner.productOwner) throw new ControlProductPreconditionError();
            applyControlProducts(
              sqlite,
              owner.productOwner,
              request.transition.products,
              request.preparedEntries ?? []
            );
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
            outcome = {
              version: CONTROL_WORKER_VERSION,
              id: request.id,
              status: 'ok',
              operation: 'products',
            };
          } else if (request.operation === 'publication') {
            if (!owner.scopeDb || !request.preparedPublication)
              throw new ControlProductPreconditionError();
            applyControlPublication(owner.scopeDb, request.input, request.preparedPublication);
            outcome = {
              version: CONTROL_WORKER_VERSION,
              id: request.id,
              status: 'ok',
              operation: 'publication',
            };
          } else if (request.operation === 'workspace-queue-input') {
            if (owner.scopeDb?.scope !== 'workspace' || !request.preparedWorkspaceQueueInput)
              throw new ControlProductPreconditionError();
            commitWorkspaceQueueInputBatch(owner.scopeDb, request.preparedWorkspaceQueueInput);
            outcome = {
              version: CONTROL_WORKER_VERSION,
              id: request.id,
              status: 'ok',
              operation: 'workspace-queue-input',
              result: null,
            };
          } else if (request.operation === 'pending') {
            if (owner.scopeDb?.scope !== 'workspace') throw new ControlProductPreconditionError();
            const result =
              'plan' in request.input
                ? applyControlPendingPlan(
                    owner.scopeDb,
                    owner.productOwner!,
                    request.preparedPlan ?? throwPlanUnprepared()
                  )
                : applyControlPendingTransition(
                    owner.scopeDb,
                    request.input,
                    request.preparedPending ?? { entries: [], dependencies: [] },
                    request.preparedTerminal
                  );
            outcome = {
              version: CONTROL_WORKER_VERSION,
              id: request.id,
              status: 'ok',
              operation: 'pending',
              result,
            };
          } else if (request.operation === 'journal') {
            if (owner.scopeDb?.scope !== 'workspace') throw new ControlProductPreconditionError();
            const workspace = owner.scopeDb;
            const input = request.input;
            const resultJson =
              input.kind === 'retain-original-stop' || input.kind === 'settle-sealed-inspection'
                ? (() => {
                    if (!request.nanoHostPeers) throw new ControlProductPreconditionError();
                    return withWorkspaceNanoHostProof(
                      workspace,
                      request.nanoHostPeers,
                      ({ core, native }) =>
                        input.kind === 'retain-original-stop'
                          ? retainOriginalNanoHostStopInWorkspace(workspace, core, native, input)
                          : settleSealedInspectionInWorkspace(workspace, core, native, input)
                    );
                  })()
                : input.kind === 'resolve-covered-collection-loss'
                  ? (() => {
                      if (!request.nanoHostPeers) throw new ControlProductPreconditionError();
                      return String(
                        withWorkspaceNanoHostProof(workspace, request.nanoHostPeers, (proof) =>
                          workspace.sqlite.transaction(() =>
                            applyWorkerCollectionLoss(workspace, input, proof)
                          )()
                        )
                      );
                    })()
                  : input.kind === 'cancel-untouched-preparation'
                    ? (() => {
                        if (!request.nanoHostPeers) throw new ControlProductPreconditionError();
                        return withWorkspaceNanoHostProof(
                          workspace,
                          request.nanoHostPeers,
                          ({ core, native }) => {
                            const decision = readUntouchedNanoHostPreparation(
                              core,
                              native,
                              workspace,
                              input
                            );
                            if (decision === 'cancelled') return 'true';
                            if (!decision) return 'false';
                            applyControlExecutionJournal(
                              workspace,
                              { kind: 'settle', inputJson: encodeExecutionJournalValue(decision) },
                              requireOriginalWorkspaceTurnOwner,
                              true
                            );
                            return 'true';
                          }
                        );
                      })()
                    : applyControlExecutionJournal(
                        workspace,
                        input,
                        requireOriginalWorkspaceTurnOwner
                      );
            outcome = {
              version: CONTROL_WORKER_VERSION,
              id: request.id,
              status: 'ok',
              operation: 'journal',
              resultJson,
            };
          } else if (request.operation === 'goal') {
            if (owner.scopeDb?.scope !== 'workspace' || !request.preparedGoal)
              throw new ControlProductPreconditionError();
            const result = applyControlGoalCommand(
              owner.scopeDb,
              request.input,
              request.preparedGoal
            );
            outcome = {
              version: CONTROL_WORKER_VERSION,
              id: request.id,
              status: 'ok',
              operation: 'goal',
              result,
            };
          } else if (request.operation === 'terminal') {
            if (!owner.scopeDb || !owner.productOwner || !request.preparedTerminal)
              throw new ControlProductPreconditionError();
            const result = applyControlTerminal(
              owner.scopeDb,
              request.input,
              request.preparedTerminal
            );
            outcome = {
              version: CONTROL_WORKER_VERSION,
              id: request.id,
              status: 'ok',
              operation: 'terminal',
              result,
            };
          } else if (request.operation === 'review') {
            if (owner.scopeDb?.scope !== 'workspace' || !request.preparedReview)
              throw new ControlProductPreconditionError();
            const result = applyControlReviewCommand(
              owner.scopeDb,
              request.input,
              request.preparedReview
            );
            outcome = {
              version: CONTROL_WORKER_VERSION,
              id: request.id,
              status: 'ok',
              operation: 'review',
              result,
            };
          } else if (request.operation === 'backend-session') {
            if (!request.simulatorCoreIdentity) throw new ControlProductPreconditionError();
            const input = request.input;
            if (input.kind === 'materializing') {
              if (
                input.identity.backendSessionId !== `self-check_${input.identity.packageSnapshotId}`
              )
                throw new ControlProductPreconditionError();
            } else {
              if (input.kind !== 'transition' && input.kind !== 'handoff')
                throw new ControlProductPreconditionError();
              const session = getWorkerBackendSession({ sqlite }, input.attemptId);
              if (
                !session ||
                session.backendSessionId !== `self-check_${session.packageSnapshotId}`
              )
                throw new ControlProductPreconditionError();
            }
            const result = withSimulatorCore(owner, request.simulatorCoreIdentity, (core) =>
              applyControlBackendSession(
                { sqlite },
                input,
                input.kind === 'materializing'
                  ? requireNanoHostMaterialization(core, input)
                  : undefined
              )
            );
            outcome = {
              version: CONTROL_WORKER_VERSION,
              id: request.id,
              status: 'ok',
              operation: 'backend-session',
              result,
            };
          } else if (request.operation === 'harness-lifecycle') {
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
                    if (!original) throw new ServerOwnerAdmissionError('recovery-required');
                    const evidence = ControlCoreIdleHarnessConsumptionInputSchema.parse({
                      key: original.key,
                      consumer: JSON.parse(original.consumer),
                      observedAt: input.timestamp,
                    });
                    const { observedAt: _observedAt, ...witness } = evidence;
                    return recordCoreIdleHarnessConsumptionInDb(core, evidence, () => witness)
                      .receipt.acknowledgedAt;
                  })
                  .deferred();
              }
            );
            outcome = {
              version: CONTROL_WORKER_VERSION,
              id: request.id,
              status: 'ok',
              operation: 'harness-lifecycle',
              result: null,
              ...(idleAcknowledgedAt ? { idleAcknowledgedAt } : {}),
            };
          } else if (request.operation === 'worker-control-heartbeat') {
            const { content, nanoHostCoreIdentity } = request;
            if (!content || !nanoHostCoreIdentity)
              throw new ServerOwnerAdmissionError('recovery-required');
            const payload = ControlWorkerHeartbeatPayloadSchema.parse(
              JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(content))
            );
            outcome = {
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
          } else if (request.operation === 'worker-control-record') {
            const { content, nanoHostCoreIdentity } = request;
            if (!content || !nanoHostCoreIdentity)
              throw new ServerOwnerAdmissionError('recovery-required');
            const payload = ControlWorkerRecordPayloadSchema.parse(
              JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(content))
            );
            outcome = {
              version: CONTROL_WORKER_VERSION,
              id: request.id,
              status: 'ok',
              operation: request.operation,
              result: withNanoHostCore(owner, nanoHostCoreIdentity, (coreDb) =>
                applyControlWorkerRecord({ sqlite, coreDb, input: { ...request.input, payload } })
              ),
            };
          } else if (request.operation === 'worker-control-final-status') {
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
            outcome = {
              version: CONTROL_WORKER_VERSION,
              id: request.id,
              status: 'ok',
              operation: request.operation,
              result,
            };
          } else if (
            request.operation === 'worker-image' ||
            request.operation === 'runtime-target' ||
            request.operation === 'worker-storage-binding'
          ) {
            if (owner.scopeDb?.scope !== 'core') throw new ControlProductPreconditionError();
            // Split commands use the admitted NanoHost owner. The mixed decisions require the
            // original Core and Native acknowledgements before they can enter either writer.
            throw new ServerOwnerAdmissionError('recovery-required');
          } else if (
            request.operation === 'core-journal' &&
            (request.input.kind === 'idle-delete-result' ||
              request.input.kind === 'idle-delete-scope' ||
              request.input.kind === 'retirement-inspection-result' ||
              request.input.kind === 'retirement-inspection-scope' ||
              request.input.kind === 'retirement-inspection-intent')
          ) {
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
              if (!request.nanoHostOwnerIdentity)
                throw new ServerOwnerAdmissionError('recovery-required');
              result = withCurrentPeerRead(
                serverStoragePath(db.dataRoot, 'nanohost'),
                request.nanoHostOwnerIdentity,
                (sqlite) =>
                  sqlite
                    .transaction(() => {
                      if (input.kind === 'idle-delete-result')
                        return applyCoreIdleDeleteResult(db, input, sqlite);
                      if (input.kind === 'retirement-inspection-intent')
                        return admitRetirementInspectionInDb(db, sqlite, input);
                      return receiveRetirementInspectionInDb(db, input, sqlite);
                    })
                    .deferred()
              );
            }
            outcome = {
              version: CONTROL_WORKER_VERSION,
              id: request.id,
              status: 'ok',
              operation: 'core-journal',
              result,
            };
          } else if (request.operation === 'core-journal') {
            if (owner.scopeDb?.scope !== 'core') throw new ControlProductPreconditionError();
            const db = owner.scopeDb;
            const journalInput = request.input;
            if (
              journalInput.kind === 'idle-delete-result' ||
              journalInput.kind === 'idle-delete-scope' ||
              journalInput.kind === 'retirement-inspection-result' ||
              journalInput.kind === 'retirement-inspection-scope' ||
              journalInput.kind === 'retirement-inspection-intent'
            )
              throw new ControlProductPreconditionError();
            const result =
              journalInput.kind === 'read-original-stop-workspace'
                ? readOriginalStopWorkspace(db, journalInput)
                : request.nanoHostOwnerIdentity
                  ? withCurrentPeerRead(
                      serverStoragePath(db.dataRoot, 'nanohost'),
                      request.nanoHostOwnerIdentity,
                      (sqlite) => {
                        const nanoHostReads = createNanoHostCoreReads({
                          read: (query) => {
                            try {
                              return { state: 'ready', value: query(sqlite) };
                            } catch {
                              return {
                                state: 'unavailable',
                                owner: 'nanohost',
                                reason: 'recovery-required',
                              };
                            }
                          },
                        });
                        const input = journalInput;
                        if (input.kind === 'orphan-retirement') {
                          const { kind: _kind, ...audit } = input;
                          const lease = readRetainedNanoHostSubmission(db, audit.attemptId)?.lease;
                          if (!lease) throw new ControlProductPreconditionError();
                          return sqlite
                            .transaction(() => {
                              const { session, proof } = readNanoHostRecoveryLease(sqlite, lease);
                              const hash = hashNanoHostRecoveryObservation({
                                lease,
                                session,
                                proof,
                              });
                              commitCoreNanoHostOrphanAuditInDb(db, audit, (_attempt, expected) =>
                                isDeepStrictEqual(
                                  readNanoHostOrphanCleanup(
                                    sqlite,
                                    { lease, expectedSession: session, expectedRecovery: proof },
                                    hash,
                                    (original) =>
                                      verifyNanoHostCleanupSubmitPlacement(
                                        db,
                                        sqlite,
                                        lease,
                                        original
                                      )
                                  ),
                                  expected
                                )
                              );
                              return null;
                            })
                            .deferred();
                        }
                        if (input.kind === 'undelivered-refusal-successor') {
                          if (!request.workspaceOwnerIdentity)
                            throw new ControlProductPreconditionError();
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
                          if (!request.workspaceOwnerIdentity)
                            throw new ControlProductPreconditionError();
                          return withCurrentPeerRead(
                            workspaceDbPath(db.dataRoot, workspaceId),
                            request.workspaceOwnerIdentity,
                            (workspace) => {
                              handoffSandboxReleaseRefusalInDb(
                                db,
                                sqlite,
                                bindWorkspaceSqlite(workspace, db.dataRoot, workspaceId),
                                input
                              );
                              return null;
                            }
                          );
                        }
                        if (
                          input.kind === 'idle-intent' ||
                          input.kind === 'sandbox-release-refusal'
                        ) {
                          return sqlite
                            .transaction(() =>
                              applyControlCoreJournal(
                                db,
                                input,
                                owner.runtimePolicy,
                                nanoHostReads,
                                sqlite
                              )
                            )
                            .deferred();
                        }
                        return applyControlCoreJournal(
                          db,
                          input,
                          owner.runtimePolicy,
                          nanoHostReads
                        );
                      }
                    )
                  : applyControlCoreJournal(db, journalInput, owner.runtimePolicy);
            outcome = {
              version: CONTROL_WORKER_VERSION,
              id: request.id,
              status: 'ok',
              operation: 'core-journal',
              result,
            };
          } else if (request.operation === 'local-identity') {
            if (owner.scopeDb?.scope !== 'core') throw new ControlProductPreconditionError();
            const result = applyControlLocalIdentity(owner.scopeDb, request.input);
            outcome = {
              version: CONTROL_WORKER_VERSION,
              id: request.id,
              status: 'ok',
              operation: 'local-identity',
              result,
            };
          } else if (request.operation === 'bootstrap-consume') {
            if (owner.scopeDb?.scope !== 'core') throw new ControlProductPreconditionError();
            const result = applyControlBootstrapConsume(owner.scopeDb, request.input);
            outcome = {
              version: CONTROL_WORKER_VERSION,
              id: request.id,
              status: 'ok',
              operation: 'bootstrap-consume',
              result,
            };
          } else if (request.operation === 'bootstrap-ensure') {
            if (owner.scopeDb?.scope !== 'core') throw new ControlProductPreconditionError();
            const result = applyControlBootstrapEnsure(owner.scopeDb, request.input);
            outcome = {
              version: CONTROL_WORKER_VERSION,
              id: request.id,
              status: 'ok',
              operation: 'bootstrap-ensure',
              result,
            };
          } else if (request.operation === 'access-token-lifecycle') {
            if (owner.scopeDb?.scope !== 'core') throw new ControlProductPreconditionError();
            const result = applyControlAccessTokenLifecycle(owner.scopeDb, request.input);
            outcome = {
              version: CONTROL_WORKER_VERSION,
              id: request.id,
              status: 'ok',
              operation: 'access-token-lifecycle',
              result,
            };
          } else if (request.operation === 'server-admin-token-default') {
            if (owner.scopeDb?.scope !== 'core') throw new ControlProductPreconditionError();
            // The existing native savepoint keeps current eligibility and the original upsert
            // together; no Main callback or later Audit joins this setting mutation.
            const result =
              isCanonicalUserActive(owner.scopeDb, request.input.ownerUserId) &&
              setDefaultServerAdminTokenId(
                owner.scopeDb,
                request.input.ownerUserId,
                request.input.tokenId
              );
            outcome = {
              version: CONTROL_WORKER_VERSION,
              id: request.id,
              status: 'ok',
              operation: 'server-admin-token-default',
              result,
            };
          } else if (request.operation === 'access-token-verification') {
            if (owner.scopeDb?.scope !== 'core') throw new ControlProductPreconditionError();
            const peer = request.nanoHostPeer;
            const core = peer
              ? requireCurrentKernelOpening(owner, peer.openingRequestId)
              : owner.scopeDb;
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
            outcome = {
              version: CONTROL_WORKER_VERSION,
              id: request.id,
              status: 'ok',
              operation: 'access-token-verification',
              result,
            };
          } else if (request.operation === 'remote-mcp-audit') {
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
              actor: token?.principalRef
                ? {
                    kind: 'integration',
                    id: token.principalRef.id,
                    responsibleUserId: token.ownerUserId,
                  }
                : { kind: 'user', id: userId },
              action: 'remote-mcp.request',
              authentication,
              resource: operationId ? `operation:${operationId}` : '/mcp',
              requestId,
              outcome: requestOutcome,
              summary: `remote-mcp request using Token ${tokenId}.`,
            });
            outcome = {
              version: CONTROL_WORKER_VERSION,
              id: request.id,
              status: 'ok',
              operation: 'remote-mcp-audit',
              result: null,
            };
          } else if (request.operation === 'standalone-audit') {
            if (owner.scopeDb?.scope !== 'workspace' && owner.scopeDb?.scope !== 'core')
              throw new ControlProductPreconditionError();
            const audit = request.preparedStandaloneAudit;
            if (!audit) throw new ControlProductPreconditionError();
            if (audit.stage === 'security.canary') {
              const core = owner.scopeDb;
              const identity = request.nanoHostOwnerIdentity;
              if (core.scope !== 'core' || !identity) throw new ControlProductPreconditionError();
              withCurrentPeerRead(
                serverStoragePath(core.dataRoot, 'nanohost'),
                identity,
                (native) =>
                  native.transaction(() => applyStandaloneAuditInDb(core, audit, native)).deferred()
              );
            } else {
              if (request.nanoHostOwnerIdentity) throw new ControlProductPreconditionError();
              applyStandaloneAuditInDb(owner.scopeDb, audit);
            }
            outcome = {
              version: CONTROL_WORKER_VERSION,
              id: request.id,
              status: 'ok',
              operation: 'standalone-audit',
              result: null,
            };
          } else if (request.operation === 'resolved-agent-setup') {
            if (
              owner.scopeDb?.scope !== 'workspace' ||
              owner.scopeDb.workspaceId !== request.input.scopeWorkspaceId
            )
              throw new ControlProductPreconditionError();
            const result = applyResolvedAgentSetupInDb(
              owner.scopeDb,
              request.preparedResolvedSetup!
            );
            outcome = {
              version: CONTROL_WORKER_VERSION,
              id: request.id,
              status: 'ok',
              operation: 'resolved-agent-setup',
              result,
            };
          } else if (request.operation === 'scoped-notebook-sql') {
            if (owner.scopeDb?.scope !== 'core') throw new ControlProductPreconditionError();
            applyScopedNotebookSqlInDb(owner.scopeDb, request.input);
            outcome = {
              version: CONTROL_WORKER_VERSION,
              id: request.id,
              status: 'ok',
              operation: 'scoped-notebook-sql',
              result: null,
            };
          } else if (request.operation === 'workspace-stage-review') {
            if (
              owner.scopeDb?.scope !== 'workspace' ||
              owner.scopeDb.workspaceId !== request.input.workspaceId
            )
              throw new ControlProductPreconditionError();
            applyWorkspaceStageReviewInDb(owner.scopeDb, request.input);
            outcome = {
              version: CONTROL_WORKER_VERSION,
              id: request.id,
              status: 'ok',
              operation: 'workspace-stage-review',
              result: null,
            };
          } else if (request.operation === 'workspace-recovery-decision') {
            if (
              owner.scopeDb?.scope !== 'workspace' ||
              owner.scopeDb.workspaceId !== request.input.workspaceId
            )
              throw new ControlProductPreconditionError();
            const result = applyWorkspaceRecoveryDecisionInDb(owner.scopeDb, request.input);
            outcome = {
              version: CONTROL_WORKER_VERSION,
              id: request.id,
              status: 'ok',
              operation: 'workspace-recovery-decision',
              result,
            };
          } else if (request.operation === 'workspace-takeover') {
            if (
              owner.scopeDb?.scope !== 'workspace' ||
              owner.scopeDb.workspaceId !== request.input.attempt.workspaceId
            )
              throw new ControlProductPreconditionError();
            const result = applyWorkspaceTakeoverInDb(owner.scopeDb, request.input);
            outcome = {
              version: CONTROL_WORKER_VERSION,
              id: request.id,
              status: 'ok',
              operation: 'workspace-takeover',
              result,
            };
          } else if (request.operation === 'workspace-capture') {
            if (
              owner.scopeDb?.scope !== 'workspace' ||
              owner.scopeDb.workspaceId !== request.input.identity.workspaceId
            )
              throw new ControlProductPreconditionError();
            // K8b: after preparation, at the deciding commit.
            if (request.nanoHostFinalGuard)
              requireNanoHostFinalCommitment(
                owner.scopeDb.dataRoot,
                request,
                request.nanoHostFinalGuard
              );
            const db = owner.scopeDb;
            const source = request.preparedWorkspaceCapture ?? null;
            const result = request.nanoHostPeers
              ? withWorkspaceNanoHostProof(db, request.nanoHostPeers, (proof) =>
                  applyWorkspaceCaptureInDb(db, request.input, source, proof)
                )
              : applyWorkspaceCaptureInDb(db, request.input, source);
            outcome = {
              version: CONTROL_WORKER_VERSION,
              id: request.id,
              status: 'ok',
              operation: 'workspace-capture',
              result,
            };
          } else if (request.operation === 'workspace-baseline') {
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
            outcome = {
              version: CONTROL_WORKER_VERSION,
              id: request.id,
              status: 'ok',
              operation: 'workspace-baseline',
              result: null,
            };
          } else if (request.operation === 'workspace-backend-handoff') {
            if (
              owner.scopeDb?.scope !== 'workspace' ||
              owner.scopeDb.workspaceId !== request.input.workspaceId
            )
              throw new ControlProductPreconditionError();
            const result = applyWorkspaceBackendHandoffInDb(owner.scopeDb, request.input);
            outcome = {
              version: CONTROL_WORKER_VERSION,
              id: request.id,
              status: 'ok',
              operation: 'workspace-backend-handoff',
              result,
            };
          } else if (request.operation === 'workspace-review-finish') {
            if (
              owner.scopeDb?.scope !== 'workspace' ||
              owner.scopeDb.workspaceId !== request.input.workspaceId
            )
              throw new ControlProductPreconditionError();
            applyWorkspaceReviewFinishInDb(owner.scopeDb, request.input);
            outcome = {
              version: CONTROL_WORKER_VERSION,
              id: request.id,
              status: 'ok',
              operation: 'workspace-review-finish',
              result: null,
            };
          } else if (request.operation === 'workspace-review-decision') {
            if (
              owner.scopeDb?.scope !== 'workspace' ||
              owner.scopeDb.workspaceId !== request.input.workspaceId
            )
              throw new ControlProductPreconditionError();
            const result = applyWorkspaceReviewDecisionInDb(owner.scopeDb, request.input);
            outcome = {
              version: CONTROL_WORKER_VERSION,
              id: request.id,
              status: 'ok',
              operation: 'workspace-review-decision',
              result,
            };
          } else if (request.operation === 'security-trigger') {
            if (owner.scopeDb?.scope !== 'core') throw new ControlProductPreconditionError();
            const result = applySecurityTriggerInDb(owner.scopeDb, request.input);
            outcome = {
              version: CONTROL_WORKER_VERSION,
              id: request.id,
              status: 'ok',
              operation: 'security-trigger',
              result,
            };
          } else if (request.operation === 'automation-scanner') {
            if (owner.scopeDb?.scope !== 'core') throw new ControlProductPreconditionError();
            const result = applyAutomationScannerInDb(owner.scopeDb, request.input);
            outcome = {
              version: CONTROL_WORKER_VERSION,
              id: request.id,
              status: 'ok',
              operation: 'automation-scanner',
              result,
            };
          } else if (request.operation === 'workspace-apply-plan') {
            if (
              owner.scopeDb?.scope !== 'workspace' ||
              owner.scopeDb.workspaceId !== request.input.workspaceId
            )
              throw new ControlProductPreconditionError();
            const result = recordWorkspaceApplyPlanInDb(owner.scopeDb, request.input);
            outcome = {
              version: CONTROL_WORKER_VERSION,
              id: request.id,
              status: 'ok',
              operation: 'workspace-apply-plan',
              result,
            };
          } else if (request.operation === 'execution-attempt') {
            const input = request.input;
            let result: ControlExecutionAttemptResult;
            if (input.kind === 'simulator-final') {
              result = withSimulatorCore(owner, request.simulatorCoreIdentity, (core) =>
                applyNanoHostSimulatorFinalStatus(sqlite, core, input)
              );
            } else {
              if (owner.scopeDb?.scope !== 'core') throw new ControlProductPreconditionError();
              result = request.nanoHostRecoveryClose
                ? applyNanoHostRecoveryClose(owner, request)
                : applyControlExecutionAttempt(owner.scopeDb, input, request.content);
            }
            outcome = {
              version: CONTROL_WORKER_VERSION,
              id: request.id,
              status: 'ok',
              operation: 'execution-attempt',
              result,
            };
          } else if (request.operation === 'recovery-source-reactivation') {
            if (!owner.scopeDb) throw new ControlProductPreconditionError();
            applyControlRecoverySourceReactivation(owner.scopeDb, request.input);
            outcome = {
              version: CONTROL_WORKER_VERSION,
              id: request.id,
              status: 'ok',
              operation: 'recovery-source-reactivation',
              result: null,
            };
          } else if (request.operation === 'recovery-target-preparation') {
            if (owner.scopeDb?.scope !== 'core') throw new ControlProductPreconditionError();
            applyControlRecoveryTargetPreparation(
              owner.scopeDb,
              request.input,
              request.preparedTargetProof
            );
            outcome = {
              version: CONTROL_WORKER_VERSION,
              id: request.id,
              status: 'ok',
              operation: 'recovery-target-preparation',
              result: null,
            };
          } else if (request.operation === 'private-workspace') {
            if (owner.scopeDb?.scope !== 'core') throw new ControlProductPreconditionError();
            const result = applyControlPrivateWorkspaceInDb(
              owner.scopeDb,
              request.input,
              setUserPersonalWorkspaceIdInDb
            );
            outcome = {
              version: CONTROL_WORKER_VERSION,
              id: request.id,
              status: 'ok',
              operation: 'private-workspace',
              result,
            };
          } else if (request.operation === 'recovery-target-registration') {
            if (owner.scopeDb?.scope !== 'core') throw new ControlProductPreconditionError();
            const result = applyControlRecoveryTargetRegistration(owner.scopeDb, request.input);
            outcome = {
              version: CONTROL_WORKER_VERSION,
              id: request.id,
              status: 'ok',
              operation: 'recovery-target-registration',
              result,
            };
          } else if (request.operation === 'workspace-deletion') {
            if (owner.scopeDb?.scope !== 'core') throw new ControlProductPreconditionError();
            const result = applyControlWorkspaceDeletion(owner.scopeDb, request.input, {
              deleteTriggerReceipts: deleteWorkspaceTriggerReceipts,
              deleteRecurringChildren: deleteWorkspaceRecurringChildren,
              recordReceipt: recordWorkspaceDeletionReceiptInDb,
            });
            outcome = {
              version: CONTROL_WORKER_VERSION,
              id: request.id,
              status: 'ok',
              operation: 'workspace-deletion',
              result,
            };
          } else if (request.operation === 'core-sharing') {
            if (owner.scopeDb?.scope !== 'core') throw new ControlProductPreconditionError();
            const result = applyControlCoreSharing(owner.scopeDb, request.input);
            outcome = {
              version: CONTROL_WORKER_VERSION,
              id: request.id,
              status: 'ok',
              operation: 'core-sharing',
              result,
            };
          } else if (request.operation === 'evaluation-candidate') {
            if (owner.scopeDb?.scope !== 'workspace') throw new ControlProductPreconditionError();
            const result = applyControlEvaluationCandidate(owner.scopeDb, request.input);
            outcome = {
              version: CONTROL_WORKER_VERSION,
              id: request.id,
              status: 'ok',
              operation: 'evaluation-candidate',
              result,
            };
          } else if (request.operation === 'material') {
            if (owner.scopeDb?.scope !== 'workspace' || !request.preparedMaterial)
              throw new ControlProductPreconditionError();
            const result = applyControlMaterialCommand(owner.scopeDb, request.preparedMaterial);
            outcome = {
              version: CONTROL_WORKER_VERSION,
              id: request.id,
              status: 'ok',
              operation: 'material',
              result,
            };
          } else if (request.operation === 'capability') {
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
                  ? applyControlCapabilityCommand(db, request.preparedCapability, (goalId) =>
                      advanceGoalRevision(db, goalId)
                    )
                  : (() => {
                      throw new WorkerRawOutputAuthorityError();
                    })();
            outcome = {
              version: CONTROL_WORKER_VERSION,
              id: request.id,
              status: 'ok',
              operation: 'capability',
              result,
            };
          } else if (request.operation === 'recovery-history') {
            if (owner.scopeDb?.scope !== 'workspace' || !request.preparedRecoveryHistory)
              throw new ControlProductPreconditionError();
            const done = applyControlRecoveryHistory(
              owner.scopeDb,
              request.preparedRecoveryHistory
            );
            outcome = {
              version: CONTROL_WORKER_VERSION,
              id: request.id,
              status: 'ok',
              operation: 'recovery-history',
              done,
            };
          } else if (request.operation === 'recovery-safety') {
            if (owner.scopeDb?.scope !== 'workspace' || !request.preparedRecoverySafety)
              throw new ControlProductPreconditionError();
            const result = applyControlRecoverySafety(
              owner.scopeDb,
              request.input,
              request.preparedRecoverySafety
            );
            outcome = {
              version: CONTROL_WORKER_VERSION,
              id: request.id,
              status: 'ok',
              operation: 'recovery-safety',
              result,
            };
          } else if (request.operation === 'recovery-move-out') {
            if (owner.scopeDb?.scope !== 'workspace') throw new ControlProductPreconditionError();
            applyControlRecoveryMoveOut(owner.scopeDb, request.input);
            outcome = {
              version: CONTROL_WORKER_VERSION,
              id: request.id,
              status: 'ok',
              operation: 'recovery-move-out',
            };
          } else if (
            request.operation === 'recovery-capture' ||
            request.operation === 'recovery-capture-pin'
          ) {
            if (owner.scopeDb?.scope !== 'workspace') throw new ControlProductPreconditionError();
            if (request.operation === 'recovery-capture-pin')
              applyControlRecoveryCapturePin(owner.scopeDb, request.input);
            else applyControlRecoveryCapture(owner.scopeDb, request.input);
            outcome = {
              version: CONTROL_WORKER_VERSION,
              id: request.id,
              status: 'ok',
              operation: request.operation,
            };
          } else if (request.operation === 'recovery-cleanup') {
            if (owner.scopeDb?.scope !== 'workspace') throw new ControlProductPreconditionError();
            applyControlRecoveryCleanup(owner.scopeDb, request.input);
            outcome = {
              version: CONTROL_WORKER_VERSION,
              id: request.id,
              status: 'ok',
              operation: 'recovery-cleanup',
            };
          } else if (request.operation === 'thread-read-membership') {
            const { userId, workspaceId, threadId } = request.input;
            const userDb = nativeUserDb(owner, userId);
            const itemIds = request.preparedThreadReadItemIds;
            if (!itemIds) throw new ControlProductPreconditionError();
            applyControlThreadReadReceipt(userDb, workspaceId, threadId, itemIds);
            outcome = {
              version: CONTROL_WORKER_VERSION,
              id: request.id,
              status: 'ok',
              operation: 'thread-read-membership',
            };
          } else if (request.operation === 'vault') {
            if (
              !owner.scopeDb ||
              (owner.scopeDb.scope !== 'core' && owner.scopeDb.scope !== 'workspace')
            )
              throw new ControlProductPreconditionError();
            const db = owner.scopeDb;
            const authority = {
              prepared: request.preparedVaultRead,
              policyState: owner.runtimePolicy,
              policyIdentity: request.policyReadState?.grant?.policy,
            };
            const peers = request.nanoHostPeers;
            const result =
              db.scope === 'workspace' && peers
                ? withWorkspaceNanoHostProof(db, peers, (nanoHost) =>
                    nanoHost.core.sqlite
                      .transaction(() =>
                        nanoHost.native
                          .transaction(() =>
                            applyControlVault(db, request.input, { ...authority, nanoHost })
                          )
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
                              ...authority,
                              nanoHost: { core: db, native },
                            })
                          )
                          .deferred()
                    )
                  : applyControlVault(db, request.input, authority);
            outcome = {
              version: CONTROL_WORKER_VERSION,
              id: request.id,
              status: 'ok',
              operation: 'vault',
              result,
            };
          } else if (request.operation === 'nanohost-epoch-kernel') {
            outcome = {
              version: CONTROL_WORKER_VERSION,
              id: request.id,
              status: 'ok',
              operation: 'nanohost-epoch-kernel',
              result: applyNanoHostEpochKernel(owner, request),
            };
          } else if (request.operation === 'nanohost-first-submission') {
            outcome = {
              version: CONTROL_WORKER_VERSION,
              id: request.id,
              status: 'ok',
              operation: 'nanohost-first-submission',
              result: withNanoHostDecisionPeers(owner, request, (core, nanoHost, workspace) =>
                admitNanoHostFirstSubmissionInDb(core, request.input, {
                  nanoHost: { sqlite: nanoHost },
                  workspace,
                })
              ),
            };
          } else if (request.operation === 'nanohost-terminal-release') {
            outcome = {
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
          } else if (request.operation === 'repair-kernel') {
            const core = requireCurrentKernelOpening(owner, request.openingRequestId);
            outcome = {
              version: CONTROL_WORKER_VERSION,
              id: request.id,
              status: 'ok',
              operation: 'repair-kernel',
              result: applyRepairWorkerCommand(core, owner.runtimePolicy, request.input),
            };
          } else if (request.operation === 'server-work-kernel') {
            outcome = {
              version: CONTROL_WORKER_VERSION,
              id: request.id,
              status: 'ok',
              operation: 'server-work-kernel',
              result: applyServerWorkKernel(owner, request),
            };
          } else if (request.operation === 'server-work-owner') {
            assertCurrentServerWorkOwner(owner, request.openingRequestId);
            outcome = {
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
          } else if (request.operation === 'nanohost-owner') {
            outcome = {
              version: CONTROL_WORKER_VERSION,
              id: request.id,
              status: 'ok',
              operation: 'nanohost-owner',
              result: applyNanoHostOwnerMutation(owner, request.openingRequestId, request.mutation),
            };
          } else if (request.operation === 'communication-kernel') {
            outcome = {
              version: CONTROL_WORKER_VERSION,
              id: request.id,
              status: 'ok',
              operation: 'communication-kernel',
              result: applyCommunicationKernel(owner, request),
            };
          } else if (request.operation === 'communication-owner') {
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
            outcome = {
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
          } else if (request.operation === 'nanohost-transport') {
            if (owner.scopeDb?.scope !== 'core') throw new ControlProductPreconditionError();
            if (
              request.input.kind !== 'lifecycle-audit' &&
              request.input.kind !== 'decommission-audit'
            )
              throw new ServerOwnerAdmissionError('recovery-required');
            const result = applyControlNanoHostTransport(owner.scopeDb, request.input);
            outcome = {
              version: CONTROL_WORKER_VERSION,
              id: request.id,
              status: 'ok',
              operation: 'nanohost-transport',
              result,
            };
          } else if (request.operation === 'better-auth') {
            if (owner.scopeDb?.scope !== 'core') throw new ControlProductPreconditionError();
            const result = applyControlBetterAuth(owner.scopeDb, request.input);
            outcome = {
              version: CONTROL_WORKER_VERSION,
              id: request.id,
              status: 'ok',
              operation: 'better-auth',
              result,
            };
          } else if (request.operation === 'app-kernel') {
            if (!request.appInput || !request.preparedApp)
              throw new ControlProductPreconditionError();
            const result =
              request.appInput.change.kind === 'format-journal'
                ? null
                : applyControlApp(appDatabase(owner), request.appInput, request.preparedApp);
            outcome = {
              version: CONTROL_WORKER_VERSION,
              id: request.id,
              status: 'ok',
              operation: 'app-kernel',
              result,
            };
          } else if (request.operation === 'boot-audit') {
            if (owner.scopeDb?.scope !== 'core') throw new ControlProductPreconditionError();
            const audit = prepareAuditEventStatement(request.input);
            sqlite.prepare(audit.sql).run(...audit.parameters);
            outcome = {
              version: CONTROL_WORKER_VERSION,
              id: request.id,
              status: 'ok',
              operation: 'boot-audit',
            };
          } else if (request.operation === 'admin-recovery') {
            if (owner.scopeDb?.scope !== 'core') throw new ControlProductPreconditionError();
            const auditEventId = applyControlAdminRecovery(owner.scopeDb, request.input);
            outcome = {
              version: CONTROL_WORKER_VERSION,
              id: request.id,
              status: 'ok',
              operation: 'admin-recovery',
              auditEventId,
            };
          } else if (request.operation === 'worker-control-evidence') {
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
              rejection_id, workspace_id, thread_id, turn_id, agent_session_id,
              package_snapshot_id, request_id, route, operation, error_code,
              http_status, message, rejected_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
              .run(
                row.rejectionId,
                row.workspaceId,
                row.threadId,
                row.turnId,
                row.agentSessionId,
                row.packageSnapshotId,
                row.requestId,
                row.route,
                row.operation,
                row.errorCode,
                row.httpStatus,
                row.message,
                row.rejectedAt
              );
            outcome = {
              version: CONTROL_WORKER_VERSION,
              id: request.id,
              status: 'ok',
              operation: 'worker-control-evidence',
            };
          } else if (request.operation === 'generative-presentation') {
            if (owner.scopeDb?.scope !== 'workspace' || !request.preparedGenerativePresentation)
              throw new ControlProductPreconditionError();
            const presentationId = applyControlGenerativePresentation(
              owner.scopeDb,
              request.preparedGenerativePresentation
            );
            outcome = {
              version: CONTROL_WORKER_VERSION,
              id: request.id,
              status: 'ok',
              operation: 'generative-presentation',
              presentationId,
            };
          } else if (request.operation === 'provenance') {
            if (owner.scopeDb?.scope !== 'workspace' || !request.preparedProvenance)
              throw new ControlProductPreconditionError();
            const result =
              'disposition' in request.preparedProvenance
                ? request.preparedProvenance
                : recordWorkerRuntimeProvenanceMetadata(owner.scopeDb, request.preparedProvenance);
            outcome = {
              version: CONTROL_WORKER_VERSION,
              id: request.id,
              status: 'ok',
              operation: 'provenance',
              result,
            };
          } else if (request.operation === 'observation') {
            if (!owner.productOwner || !owner.scopeDb) throw new ControlProductPreconditionError();
            if (!request.preparedObservation) throw new ControlProductPreconditionError();
            const result = applyControlWorkObservation(
              sqlite,
              owner.productOwner,
              request.preparedObservation,
              false,
              request.retainedProvenanceBytes
            );
            outcome = {
              version: CONTROL_WORKER_VERSION,
              id: request.id,
              status: 'ok',
              operation: 'observation',
              result,
            };
          } else if (request.operation === 'project-cleanup') {
            const { packageDigest, ...input } = ProjectWorkerBackendCleanupCommandSchema.parse(
              request.input
            );
            if (
              owner.scopeDb?.scope !== 'workspace' ||
              input.workspaceId !== owner.scopeDb.workspaceId
            )
              throw new ControlProductPreconditionError();
            const pkg = findNamedAgentEnvironmentPackageSnapshot(
              owner.scopeDb,
              input.workspaceId,
              input.agentSessionId,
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
            outcome = {
              version: CONTROL_WORKER_VERSION,
              id: request.id,
              status: 'ok',
              operation: 'project-cleanup',
              result,
            };
          } else if (request.operation === 'runtime-policy-publication') {
            throw new ControlProductPreconditionError(); // A publication barrier never joins an SQL batch.
          } else {
            if (request.workspaceRestore) {
              if (owner.scopeDb?.scope !== 'core') throw new ControlProductPreconditionError();
              applyWorkspaceRestorePublicationInDb(owner.scopeDb, request.workspaceRestore);
            }
            const results = apply(sqlite, request.statements);
            outcome = {
              version: CONTROL_WORKER_VERSION,
              id: request.id,
              status: 'ok',
              operation: 'write',
              results,
            };
          }
          // Refuse unsupported results and serialization before the durable boundary.
          if (!isControlWorkerReply(outcome)) throw new Error('Invalid database writer result.');
          structuredClone(outcome);
          sqlite.exec('RELEASE control_transition');
          outcomes.push(outcome);
        } catch (error) {
          // SQLite FULL can automatically roll back the outer transaction. Preserve that cause.
          if (!sqlite.inTransaction) throw error;
          sqlite.exec('ROLLBACK TO control_transition');
          sqlite.exec('RELEASE control_transition');
          if (failureCode(error) === 'integrity') throw error;
          const domain = domainRefusal(request.operation, error, request);
          const refused = domain
            ? { ...failure(request.id, 'precondition'), domain }
            : failure(request.id, failureCode(error, [request.id]));
          // #776: an unimplemented recovery refusal creates no predecessor for unrelated work.
          const isolatedUnsupportedRecovery =
            request.operation === 'workspace-recovery-decision' &&
            request.input.action === 'decide' &&
            !request.barrier &&
            request.lanes.size === 0 &&
            !request.cohort &&
            error instanceof WorkspaceRecoveryDecisionRefusal &&
            error.code === 'unsupported_decision';
          if (!isolatedUnsupportedRecovery && !isolatedSchemaRefusal(owner, request, refused))
            refuseSuccessors(owner, request);
          outcomes.push(refused);
        }
      }
      bodyFinished = true;
      return outcomes;
    });
    commitSucceeded = true;
  } catch (error) {
    checkpointBlocked = error instanceof ControlStoreBusyError;
    const unknown =
      !(error instanceof ControlStoreNoSpaceError) && (bodyFinished || owner.sqlite.inTransaction);
    const code = failureCode(
      error,
      batch.map((request) => request.id),
      'batch'
    );
    owner.poisoned = unknown || code === 'integrity';
    for (const request of batch) refuseSuccessors(owner, request, new Set(batch));
    replies = batch.map(
      (request) =>
        (request.protocolAudit ? undefined : request.refusal) ??
        (request.predecessorFailed
          ? failure(request.id, 'precondition', 'not-committed')
          : failure(
              request.id,
              code === 'integrity' ? code : unknown ? 'commit-unknown' : code,
              unknown ? 'unknown' : 'not-committed'
            ))
    );
  }
  if ((commitSucceeded || checkpointBlocked) && owner.pressureTelemetry) {
    const cutoffs = replies.filter((reply) => {
      if (reply.status !== 'ok') return false;
      if (reply.operation === 'observation' || reply.operation === 'provenance')
        return 'disposition' in reply.result && reply.result.disposition === 'truncated';
      return (
        reply.operation === 'server-work-owner' &&
        reply.result.kind === 'append-observation' &&
        reply.result.value.disposition === 'truncated'
      );
    }).length;
    owner.pressureTelemetry.observe(
      commitSucceeded ? owner.writer.lastCommitMs : undefined,
      cutoffs,
      performance.now(),
      () => ({
        ...owner.writer.pressure(),
        checkpointAgeMs: owner.writer.checkpointAgeMs,
        queued: owner.pending.length,
        open: databases.size,
      })
    );
  }
  for (let index = 0; index < replies.length; index += 1)
    complete(owner, batch[index]!, replies[index]!);
  if (owner.poisoned) {
    refusePoisonedPending(owner);
  } else if (readyBatch(owner).length > 0) {
    // One batch per turn lets ready sibling owners progress on the shared thread.
    owner.immediate = setImmediate(() => flush(owner));
  }
}

/** Starts the fixed wait, or promptly flushes a full batch without another wait window. */
function schedule(owner: OwnedDatabase): void {
  if (owner.poisoned) return;
  const ready = readyBatch(owner);
  if (!ready.length) return;
  if (
    ready.length >= CONTROL_WORKER_LIMITS.batchTransitions ||
    owner.pending.some(
      (request) =>
        request.operation === 'capability' &&
        request.ready &&
        (request.immediate || request.input.kind !== 'raw-observe')
    ) ||
    owner.pending.some(
      (request) =>
        request.cohort?.immediate &&
        owner.pending
          .filter((member) => member.cohort === request.cohort)
          .every((member) => member.ready)
    )
  ) {
    if (owner.timer !== null) clearTimeout(owner.timer);
    owner.timer = null;
    owner.immediate ??= setImmediate(() => flush(owner));
  } else if (owner.timer === null && owner.immediate === null) {
    owner.timer = setTimeout(() => flush(owner), CONTROL_WORKER_LIMITS.batchWaitMs);
  }
}

/** Drains accepted local work before an ordered close or maintenance request. */
async function drain(owner: OwnedDatabase): Promise<void> {
  while (owner.pending.length || owner.preparations.size || owner.policyReservations.size) {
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
    else if (owner.policyReservations.size) {
      owner.policyDrain ??= Promise.withResolvers<void>();
      await owner.policyDrain.promise;
    }
  }
  unschedule(owner);
}

/** Includes accepted asynchronous preparation in ordered close/checkpoint/reclaim, without holding SQL across an await. */
function maintainDatabase(
  request: Extract<
    ControlWorkerRequest,
    { operation: 'close' | 'checkpoint' | 'reclaim' | 'recovery-seal' | 'app-kernel' }
  >,
  owner: OwnedDatabase
): void {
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
          result = sqlite
            .transaction(() => applyControlApp({ ...db, sqlite }, input, {}))
            .immediate();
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
        // Keep the original reservation and closing boundary until replacement and bounded reopen finish.
        owner.sqlite.close();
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
          reply({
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
            failureCode(error, [request.id]);
          }
          reply({
            version: CONTROL_WORKER_VERSION,
            id: request.id,
            status: 'ok',
            operation: 'recovery-seal',
            digest,
          });
        } else
          reply({
            version: CONTROL_WORKER_VERSION,
            id: request.id,
            status: 'ok',
            operation: 'close',
          });
      } else if (owner.poisoned) reply(failure(request.id, 'unavailable'));
      else if (request.operation === 'checkpoint') {
        if (request.truncate) {
          if (owner.scopeDb?.scope !== 'workspace') throw new PreconditionError();
          const [result] = owner.sqlite.pragma('wal_checkpoint(TRUNCATE)') as [{ busy: number }];
          if (result.busy) {
            reply(failure(request.id, 'busy'));
            return;
          }
        }
        reply({
          version: CONTROL_WORKER_VERSION,
          id: request.id,
          status: 'ok',
          operation: 'checkpoint',
          pressure: owner.writer.checkpoint(),
        });
      } else
        reply({
          version: CONTROL_WORKER_VERSION,
          id: request.id,
          status: 'ok',
          operation: 'reclaim',
          complete: owner.writer.reclaim(),
        });
    } catch (error) {
      const code = failureCode(error, [request.id]);
      if (request.operation === 'app-kernel') {
        const unknown = !owner.sqlite.open;
        if (unknown) owner.poisoned = true;
        else owner.closing = false;
        const domain = unknown ? undefined : domainRefusal('app-kernel', error);
        reply(
          domain
            ? { ...failure(request.id, 'precondition'), domain }
            : failure(
                request.id,
                unknown ? 'commit-unknown' : code,
                unknown ? 'unknown' : 'not-committed'
              )
        );
      } else reply(failure(request.id, code === 'sql-failed' ? 'unavailable' : code, 'unknown'));
    }
  };
  void finish();
}

/** Stops new admission and drains every accepted preparation and SQL body before closing the actual worker. */
function shutdownWorker(id: number): void {
  stopping = true;
  for (const owner of databases.values()) owner.closing = true;
  const finish = async () => {
    try {
      // These accepted requests do not have an OwnedDatabase until their original OPEN settles.
      await Promise.allSettled(
        [...pendingIds.values()].flatMap((request) => request?.preparation ?? [])
      );
      for (const owner of databases.values()) owner.closing = true;
      for (const owner of databases.values()) {
        await drain(owner);
        if (owner.sqlite.open) owner.sqlite.close();
      }
      databases.clear();
      paths.clear();
      identities.clear();
      reply({ version: CONTROL_WORKER_VERSION, id, status: 'ok', operation: 'shutdown' });
      port.close();
    } catch (error) {
      const code = failureCode(error, [id]);
      reply(failure(id, code === 'sql-failed' ? 'unavailable' : code, 'unknown'));
    }
  };
  void finish();
}

/** Refuses stored conflict/trigger semantics that can undo successful batch siblings. */
function assertSavepointSafeSchema(sqlite: Database.Database): void {
  const rows = sqlite
    .prepare('SELECT sql FROM sqlite_schema WHERE sql IS NOT NULL')
    .iterate() as Iterable<{ sql: string }>;
  for (const row of rows) {
    if (hasControlSqlRollback(row.sql))
      throw new Error('Database schema cannot isolate control transitions.');
  }
}

/** The existing canonical User physical owner, shared by its typed native families. */
function nativeUserDb(owner: OwnedDatabase, userId: string) {
  const dataRoot = dirname(dirname(dirname(dirname(owner.path))));
  if (owner.productOwner) throw new ControlProductPreconditionError();
  const db = { scope: 'user' as const, sqlite: owner.sqlite, dataRoot, userId };
  nativeUserDatabasePath(db);
  return db;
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
        assertSavepointSafeSchema(sqlite);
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
function provisionServerOwnerFile(path: string, descriptor: ServerOwnerDescriptor): void {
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
      assertSavepointSafeSchema(sqlite);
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
  if (databases.has(request.database)) {
    reply(failure(request.id, 'invalid-request'));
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
    reply(failure(request.id, 'invalid-request'));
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
    const expected = request.physicalScope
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
  if (request.workspaceOpeningIdentity !== undefined) {
    const file = lstatSync(path, { throwIfNoEntry: false });
    if (
      path !== request.path ||
      !file?.isFile() ||
      file.nlink !== 1 ||
      existingIdentity !== request.workspaceOpeningIdentity
    )
      throw new ServerOwnerAdmissionError('recovery-required');
  }
  if (paths.has(path) || (existingIdentity !== null && identities.has(existingIdentity))) {
    reply(failure(request.id, 'invalid-request'));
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
        const code = failureCode(error, [request.id]);
        if (code !== `migration_unsupported_${migrationScope}`) throw error;
        reply(failure(request.id, code, 'not-committed'));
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
    if (split) {
      if (!existing) {
        if (!request.create) throw new ServerOwnerAdmissionError('missing');
        provisionServerOwnerFile(path, split);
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
    const sqlite = new Database(path, {
      fileMustExist: split !== undefined || !request.create,
      ...(request.physicalScope ? { timeout: 1000 } : split ? { timeout: 5 } : {}),
    });
    try {
      if (migrationScope !== undefined) assertSupportedNativeLedger(sqlite, migrationScope);
      if (split && migrate)
        applyServerOwnerJournal(sqlite, split.owner, openServerOwnerSchemaReference);
      assertSavepointSafeSchema(sqlite);
      if (request.physicalScope) {
        sqlite.pragma('busy_timeout = 1000');
        if (request.create) applyAppMigrations(sqlite);
      }
      if (request.initialize !== undefined) {
        applyNativeScopeMigrations(sqlite, request.initialize);
        assertSavepointSafeSchema(sqlite);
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
      if (request.workspaceOpeningIdentity && identity !== request.workspaceOpeningIdentity)
        throw new ServerOwnerAdmissionError('recovery-required');
      databases.set(request.database, {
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
        policyReservations: new Map(),
        policyDrain: undefined,
        closing: false,
        timer: null,
        immediate: null,
        poisoned: false,
      });
      paths.add(path);
      identities.add(identity);
    } catch (error) {
      sqlite.close();
      throw error;
    }
    reply({ version: CONTROL_WORKER_VERSION, id: request.id, status: 'ok', operation: 'open' });
  } catch (error) {
    if (!databases.has(request.database)) {
      paths.delete(path);
      if (existingIdentity !== null) identities.delete(existingIdentity);
    }
    throw error;
  }
}

/** Original-slot continuations bypass the SQL FIFO, including its parked close barrier. */
function receivePolicyBridge(frame: ControlPolicyBridgeMessage): void {
  const base = { version: CONTROL_WORKER_VERSION, id: frame.id };
  if ('borrower' in frame) {
    let grant: ControlPolicyGrant;
    try {
      const owner = databases.get(frame.database);
      if (!owner || frame.id !== frame.borrower.requestId)
        throw new ControlProductPreconditionError();
      grant = reserveNativePolicyRead(owner, frame.database, frame.coreIdentity, frame.borrower);
    } catch (error) {
      port.postMessage({
        ...base,
        status: 'runtime-policy-borrow-refused',
        code: error instanceof ControlStoreBusyError ? 'busy' : 'precondition',
        commit: 'not-committed',
      });
      return;
    }
    // A failed post after registration is UNKNOWN, never a false no-grant refusal.
    port.postMessage({ ...base, status: 'runtime-policy-borrow-granted', grant });
    return;
  }
  if (
    'operation' in frame &&
    frame.operation === 'runtime-policy-return' &&
    !('openingRequestId' in frame)
  ) {
    try {
      const owner = databases.get(frame.database);
      if (
        !owner ||
        frame.database !== frame.binding.coreDatabase ||
        frame.id !== frame.binding.borrower.requestId
      )
        throw new ControlProductPreconditionError();
      releaseNativePolicyRead(owner, frame.binding);
    } catch {
      port.postMessage({
        ...base,
        status: 'runtime-policy-return-refused',
        binding: frame.binding,
        code: 'precondition',
        commit: 'not-committed',
      });
      return;
    }
    port.postMessage({
      ...base,
      status: 'runtime-policy-returned',
      binding: frame.binding,
      outcome: 'returned',
    });
    return;
  }
  if (!('openingRequestId' in frame) || !('operation' in frame))
    throw new ControlProductPreconditionError();
  const owner = databases.get(frame.database);
  const request = owner?.pending.find((entry) => entry.id === frame.id);
  const policy = request?.policyReadState;
  if (!owner || !request || !policy) return; // Never revive an already terminal original slot.
  if (owner.openingRequestId !== frame.openingRequestId)
    throw new ControlProductPreconditionError();
  if (frame.operation === 'runtime-policy-borrow') {
    if (frame.decision === 'refused')
      policy.borrow.reject(
        frame.code === 'busy' ? new ControlStoreBusyError() : new ControlProductPreconditionError()
      );
    else {
      const binding = frame.grant.binding;
      if (
        binding.borrower.requestId !== request.id ||
        binding.borrower.database !== request.database ||
        binding.borrower.openingRequestId !== owner.openingRequestId ||
        owner.scopeDb?.scope !== 'workspace' ||
        binding.borrower.workspaceId !== owner.scopeDb.workspaceId ||
        binding.coreDatabase !== `core:${coreDbPath(owner.scopeDb.dataRoot)}` ||
        binding.coreIdentity !== policy.coreIdentity
      )
        throw new ControlProductPreconditionError();
      policy.borrow.resolve(frame.grant);
    }
  } else {
    if (!policy.grant || !isDeepStrictEqual(policy.grant.binding, frame.binding))
      throw new ControlProductPreconditionError();
    if (frame.decision === 'ack') policy.returned.resolve();
    else policy.returned.reject(new ControlProductPreconditionError());
  }
}

/** Routes trusted protocol messages without transporting connections or executing caller code. */
function receive(value: unknown, cohort?: WriteRequest['cohort'], privateResultPort = false): void {
  if (
    value &&
    typeof value === 'object' &&
    'operation' in value &&
    (value.operation === 'runtime-policy-borrow' || value.operation === 'runtime-policy-return')
  ) {
    receivePolicyBridge(ControlPolicyBridgeMessageSchema.parse(value));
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
  if (value && typeof value === 'object' && 'requests' in value) {
    if (
      !isControlProductCohort(value) ||
      value.requests.some((request) => pendingIds.has(request.id))
    )
      throw new Error('Invalid native product cohort.');
    const first = value.requests[0]!;
    const owner = databases.get(first.database);
    let code: ControlWorkerFailureCode | undefined;
    if (stopping || owner?.poisoned) code = 'unavailable';
    else if (!owner || owner.closing) code = 'not-open';
    else if (owner.serverOwner) code = 'precondition';
    else if (
      owner.pending.length + value.requests.length > CONTROL_WORKER_LIMITS.pendingTransitions ||
      value.requests.reduce((bytes, request) => bytes + controlWorkerInputBytes(request) + 64, 0) >
        CONTROL_WORKER_LIMITS.pendingBytes
    ) {
      observeRefusal(
        value.requests.map((request) => request.id),
        owner.pending.length + value.requests.length > CONTROL_WORKER_LIMITS.pendingTransitions
          ? 'queue-count'
          : 'cohort-bytes',
        'batch',
        owner.pending.length
      );
      code = 'busy';
    } else {
      try {
        // Validate all metadata owners before any member can occupy a native slot.
        for (const request of value.requests) requestLanes(owner, request);
      } catch (error) {
        code = failureCode(
          error,
          value.requests.map((request) => request.id),
          'batch'
        );
      }
    }
    if (code) {
      for (const request of value.requests) {
        pendingIds.set(request.id, null);
        reply(failure(request.id, code));
      }
    } else {
      const membership = { size: value.requests.length, immediate: value.immediate };
      for (const request of value.requests) receive(request, membership);
    }
    return;
  }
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
  pendingIds.set(value.id, null);
  try {
    if (stopping) {
      reply(failure(value.id, 'unavailable'));
      return;
    }
    if (value.operation === 'shutdown') {
      shutdownWorker(value.id);
      return;
    }
    if (value.operation === 'open') {
      const request: OpenRequest = { ...value, ready: false };
      pendingIds.set(request.id, request);
      request.preparation = openDatabase(request);
      void request.preparation.catch((error) => {
        const code = failureCode(error, [request.id]);
        reply(
          failure(
            request.id,
            request.inspectingApp || code !== 'sql-failed' ? code : 'unavailable',
            request.inspectingApp || (request.serverOwner && code !== 'sql-failed')
              ? 'not-committed'
              : 'unknown'
          )
        );
      });
      return;
    }
    const owner = databases.get(value.database);
    if (!owner) {
      reply(failure(value.id, 'not-open'));
      return;
    }
    if (owner.closing) {
      reply(failure(value.id, 'not-open'));
      return;
    }
    const simulatorMutation =
      (value.operation === 'backend-session' || value.operation === 'execution-attempt') &&
      value.simulatorCoreIdentity !== undefined;
    const vaultPeerScope =
      value.operation === 'vault'
        ? (vaultNanoHostPeerScope(value.input) ??
          (value.nanoHostPeers && value.input.kind === 'receipt-create' ? 'core' : undefined))
        : undefined;
    if (
      (value.operation === 'execution-attempt' && value.input.kind === 'native-reconnect-arm') ||
      (value.operation === 'vault' &&
        ((vaultPeerScope !== undefined &&
          (owner.scopeDb?.scope !== vaultPeerScope ||
            !value.nanoHostPeers ||
            (vaultPeerScope === 'core' && value.nanoHostPeers.coreIdentity !== owner.identity))) ||
          (value.input.kind === 'reference-login-state' &&
            'coreConfirmedQuarantine' in value.input.record &&
            value.input.record.coreConfirmedQuarantine.binding.replacement !== undefined))) ||
      (simulatorMutation && process.env.OPENKIT_INTERNAL_SELF_CHECK_EXECUTOR !== '1')
    ) {
      // Mixed reconnect and Login decisions need the admitted Native and Core acknowledgements.
      reply(failure(value.id, 'owner-recovery-required'));
      return;
    }
    const nativeWorkerPublication =
      ((value.operation === 'worker-control-heartbeat' ||
        value.operation === 'worker-control-record') &&
        value.nanoHostCoreIdentity !== undefined) ||
      (value.operation === 'worker-control-final-status' && value.nanoHostFinal?.kind === 'settle');
    const splitMutation =
      value.operation === 'communication-owner'
        ? 'communication'
        : value.operation === 'server-work-owner'
          ? 'server-work'
          : value.operation === 'nanohost-owner' ||
              value.operation === 'worker-control-evidence' ||
              nativeWorkerPublication ||
              simulatorMutation
            ? 'nanohost'
            : undefined;
    if (
      splitMutation
        ? owner.serverOwner !== splitMutation
        : owner.serverOwner &&
          value.operation !== 'close' &&
          value.operation !== 'checkpoint' &&
          value.operation !== 'reclaim'
    ) {
      reply(failure(value.id, 'precondition'));
      return;
    }
    if (
      value.operation === 'close' ||
      value.operation === 'recovery-seal' ||
      (value.operation === 'app-kernel' && value.input.kind === 'rollback')
    ) {
      maintainDatabase(value, owner);
      return;
    }
    if (owner.poisoned) {
      reply(failure(value.id, 'unavailable'));
      return;
    }
    if (value.operation === 'nanohost-owner' && isNanoHostOwnerRead(value.mutation)) {
      const { mutation } = value;
      const result = withCurrentPeerRead(owner.path, owner.identity, (sqlite) =>
        sqlite
          .transaction(() =>
            applyNanoHostOwnerMutation({ ...owner, sqlite }, value.openingRequestId, mutation)
          )
          .deferred()
      );
      reply({
        version: CONTROL_WORKER_VERSION,
        id: value.id,
        status: 'ok',
        operation: 'nanohost-owner',
        result,
      });
      return;
    }
    if (value.operation === 'backend-session' && !simulatorMutation) {
      // A raw backend frame has no admitted Native writer. It cannot select Core attempt lanes.
      const code = owner.scopeDb?.scope === 'core' ? 'owner-recovery-required' : 'precondition';
      reply(failure(value.id, code));
      return;
    }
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
        observeRefusal([value.id], 'queue-count', 'request', owner.pending.length);
        reply(failure(value.id, 'busy'));
      } else {
        let lanes: ReadonlySet<string>;
        try {
          lanes = requestLanes(owner, value);
        } catch (error) {
          const domain = domainRefusal(value.operation, error, value);
          reply(
            domain
              ? { ...failure(value.id, 'precondition'), domain }
              : failure(value.id, failureCode(error, [value.id]))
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
          cohort,
          barrier:
            // A stopping/R8 intent needs its own FULL commit before a sibling can complete it.
            value.operation === 'security-trigger' ||
            (value.operation === 'server-work-owner' &&
              value.mutation.kind === 'stage-knowledge') ||
            value.operation === 'runtime-policy-publication' ||
            (value.operation === 'vault' && value.policyRead === true) ||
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
          let preparedVaultRead: PreparedNativeVaultRead | undefined;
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
                const content = await prepareRetainedProductJson(
                  owner.contentMount,
                  { kind: 'workspace', workspaceId: owner.scopeDb.workspaceId },
                  join(dirname(dirname(owner.path)), 'runtime', 'staging'),
                  writeRetainedV1(body)
                );
                const entries = [
                  {
                    kind: value.operation as 'item' | 'event',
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
              preparedReview = await prepareControlReviewCommand(
                owner.scopeDb,
                value.input,
                owner.contentMount,
                newDirectories
              );
            }
            if (
              value.operation === 'vault' &&
              (((value.input.kind === 'reference-advance' ||
                value.input.kind === 'receipt-create') &&
                value.input.record.loginBinding) ||
                (value.input.kind === 'reference-login-state' &&
                  'coreConfirmedQuarantine' in value.input.record))
            ) {
              await prepareAfterPredecessors(owner, queued, earlier);
              if (owner.scopeDb?.scope !== 'core') throw new ControlProductPreconditionError();
              const peers = value.nanoHostPeers;
              const dataRoot = owner.scopeDb.dataRoot;
              preparedVaultRead = await prepareControlVaultRead(
                owner.scopeDb,
                value.input,
                peers
                  ? (read) =>
                      withCurrentPeerRead(
                        serverStoragePath(dataRoot, 'nanohost'),
                        peers.nanoHostIdentity,
                        read
                      )
                  : undefined
              );
              Object.assign(queued, { preparedVaultRead });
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
            if (value.operation === 'vault' && value.policyRead) {
              await prepareAfterPredecessors(owner, queued, earlier);
              if (owner.scopeDb?.scope !== 'workspace') throw new ControlProductPreconditionError();
              const workspaceDb = owner.scopeDb;
              const corePath = coreDbPath(workspaceDb.dataRoot);
              const before = statSync(corePath);
              const policy: NonNullable<WriteRequest['policyReadState']> = {
                coreIdentity: `${before.dev}:${before.ino}`,
                borrow: Promise.withResolvers<ControlPolicyGrant>(),
                returned: Promise.withResolvers<void>(),
                returning: false,
              };
              // Main already holds this original slot's physical pin. Record the
              // attempt before the helper: a throw can hide an unclosed native handle.
              queued.policyReadState = policy;
              const reader = openSupportedScopeReadOnlySqlite(corePath, 'core');
              policy.reader = reader;
              const physical = statSync(corePath);
              if (
                reader.name !== corePath ||
                before.dev !== physical.dev ||
                before.ino !== physical.ino
              )
                throw new ControlProductPreconditionError();
              const nativePeers = value.nanoHostPeers;
              if (!nativePeers || nativePeers.coreIdentity !== policy.coreIdentity)
                throw new ControlProductPreconditionError();
              if (value.input.kind === 'thread-login-activate' && value.input.record.replacement) {
                preparedVaultRead = await prepareHarnessLoginActivationRead(
                  workspaceDb,
                  value.input,
                  bindCoreSqlite(reader, workspaceDb.dataRoot),
                  (read) =>
                    withCurrentPeerRead(
                      serverStoragePath(workspaceDb.dataRoot, 'nanohost'),
                      nativePeers.nanoHostIdentity,
                      read
                    )
                );
                // Only the new wrapper is owned here; the bridge still owns exact Core RO closure.
                Object.assign(queued, { preparedVaultRead });
                if (owner.poisoned || queued.predecessorFailed)
                  throw new ControlProductPreconditionError();
              }
              port.postMessage({
                version: CONTROL_WORKER_VERSION,
                id: queued.id,
                status: 'runtime-policy-borrow-needed',
                database: queued.database,
                openingRequestId: owner.openingRequestId,
                coreIdentity: policy.coreIdentity,
              });
              policy.grant = await policy.borrow.promise;
              if (owner.poisoned || queued.predecessorFailed)
                throw new ControlProductPreconditionError();
            }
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
              preparedVaultRead,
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
            preparedVaultRead?.close();
            const domain = domainRefusal(value.operation, error, value);
            queued.refusal = owner.poisoned
              ? failure(value.id, 'unavailable')
              : domain
                ? { ...failure(value.id, 'precondition'), domain }
                : failure(value.id, failureCode(error, [value.id]), 'not-committed');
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
                queued.refusal = failure(
                  value.id,
                  failureCode(auditError, [value.id]),
                  'not-committed'
                );
              }
            }
            refuseSuccessors(owner, queued);
            await releaseContentPreparation(newDirectories);
            queued.ready = true;
            if (owner.poisoned) refusePoisonedPending(owner);
            else schedule(owner);
          }
        };
        let preparation: Promise<void>;
        preparation = prepare().finally(() => owner.preparations.delete(preparation));
        queued.preparation = preparation;
        owner.preparations.add(preparation);
      }
      return;
    }
    maintainDatabase(value, owner);
  } catch (error) {
    const code = failureCode(error, [value.id]);
    reply(failure(value.id, code === 'sql-failed' ? 'unavailable' : code, 'unknown'));
  }
}

port.on('message', receive);
const nanoHostResultPort: unknown = workerData?.nanoHostResultPort;
if (nanoHostResultPort instanceof MessagePort) {
  nanoHostResultPort.on('message', (value: unknown) => {
    if (
      isControlWorkerRequest(value, true) &&
      value.operation === 'core-journal' &&
      (value.input.kind === 'idle-delete-result' ||
        value.input.kind === 'idle-delete-scope' ||
        value.input.kind === 'retirement-inspection-result' ||
        value.input.kind === 'retirement-inspection-scope' ||
        value.input.kind === 'retirement-inspection-intent')
    )
      receive(value, undefined, true);
  });
  nanoHostResultPort.unref();
}
port.on('close', () => {
  if (nanoHostResultPort instanceof MessagePort) nanoHostResultPort.close();
  stopping = true;
  for (const owner of databases.values()) {
    unschedule(owner);
    for (const request of owner.pending) request.preparedVaultRead?.close();
    owner.pending.length = 0;
    owner.sqlite.close();
  }
  databases.clear();
  paths.clear();
  identities.clear();
});

/** Settles missing collection without converting any original collect occurrence to success. */
function applyWorkerCollectionLoss(
  workspace: WorkspaceDb,
  input: { readonly attemptId: string; readonly turnId: string; readonly fenceRef: string },
  peers: {
    readonly core: Parameters<typeof readCoveredInterruptedCollectionAuthority>[0];
    readonly native: Parameters<typeof readCoveredInterruptedCollectionAuthority>[1];
  }
): boolean {
  if (!workspace.sqlite.inTransaction || workspace.sqlite.readonly)
    throw new ControlProductPreconditionError();
  const authority = readCoveredInterruptedCollectionAuthority(
    peers.core,
    peers.native,
    workspace,
    input.attemptId,
    input.fenceRef
  );
  if (!authority || authority.attempt.turnId !== input.turnId) return false;
  const { retirementRef, coverDigest, fenceRef, attempt } = authority;
  const release = readRetainedExecutionJournalIntent(workspace, retirementRef);
  const execution = retirementRef.execution;
  const missing: WorkerCollectionOperation[] = [];
  for (const operation of workerCollectionOperations) {
    const steps = workspace.sqlite
      .prepare(`SELECT step_id AS id FROM control_execution_steps
      WHERE execution_id=? AND json_extract(control_json,'$.attemptId')=?
        AND json_extract(invocation_json,'$.carriage.operation')=?`)
      .all(execution.executionId, attempt.attemptId, operation) as { id: string }[];
    const original = steps.map(({ id }) =>
      readExecutionJournalInvocation(workspace, { execution, stepId: id })
    );
    const successes = original.filter(
      (step) => step.state === 'completed' && step.control.kind === 'collect'
    );
    const stepId = workerCollectionLossStepId(retirementRef, operation);
    const ref = { execution, stepId };
    const loss = encodeWorkerCollectionLoss({
      kind: workerCollectionLossKind,
      operation,
      fenceRef,
      coverDigest,
    });
    const retained = original.filter((step) => step.control.kind === 'inspect-cleanup');
    if (
      successes.length > 1 ||
      original.length !== successes.length + retained.length ||
      (retained.length &&
        (successes.length ||
          retained.length !== 1 ||
          retained[0]!.ref.stepId !== stepId ||
          retained[0]!.state !== 'completed' ||
          retained[0]!.control.outputRefs.length !== 1 ||
          retained[0]!.control.outputRefs[0] !== loss))
    )
      throw new ControlProductPreconditionError();
    if (successes.length) continue;
    missing.push(operation);
    if (retained.length) continue;
    const root = readExecutionJournalRoot(workspace, execution);
    const clock = BigInt(Date.now()) * 1_000_000n;
    const span = {
      ...release.span,
      spanId: commandInputHash(ref).slice(7, 23),
      parentSpanId: release.execution.span.spanId,
      name: operation,
      startTimeUnixNano: clock,
      endTimeUnixNano: null,
      status: { code: 'UNSET' as const },
      events: [],
      links: [
        {
          traceId: release.span.traceId,
          spanId: release.span.spanId,
          flags: release.span.flags,
          attributes: [],
          droppedAttributesCount: 0,
        },
      ],
    };
    writeExecutionJournalIntent(workspace, {
      execution: { ...release.execution, exclusionRefs: root.exclusionRefs },
      stepId,
      parentStepId: null,
      parent: null,
      inspectedStep: retirementRef,
      carriage: { ...release.carriage, requestId: stepId, sequence: null, operation },
      control: {
        ...release.control,
        kind: 'inspect-cleanup',
        target: null,
        operationId: null,
        deadlineUnixNano: null,
        invocationId: stepId,
        inputRefs: [attempt.turnId, attempt.inputRef],
        outputRefs: [],
        fingerprint: commandInputHash({ ref, loss }),
        retryPermitted: false,
      },
      span,
    });
    settleExecutionJournalStep(workspace, {
      ref,
      expectedExecutionRevision: readExecutionJournalRoot(workspace, execution).revision,
      state: 'completed',
      outputRefs: [loss],
      span: { ...span, endTimeUnixNano: clock, status: { code: 'OK' } },
      nextPhase: root.phase,
      terminalCause: root.terminalCause,
      exclusionRefs: root.exclusionRefs,
    });
  }
  if (missing.length === 0) return true;
  const owner = { kind: 'workspace' as const, workspaceId: workspace.workspaceId };
  const work = { turnId: attempt.turnId, threadId: attempt.threadId };
  const binding = readControlWorkObservationTurnBinding(workspace.sqlite, owner, work);
  if (!binding.coverage || !binding.turn.completedAt) throw new ControlProductPreconditionError();
  applyControlWorkObservation(
    workspace.sqlite,
    owner,
    {
      ...work,
      bodies: [],
      observation: {
        id: `worker.collection-lost:${attempt.turnId}`,
        type: 'worker.collection-lost',
        ts: new Date(binding.turn.completedAt).toISOString(),
        obs: 'nanocore',
        ret: 'turn-evidence',
        payload: { kind: workerCollectionLossKind, uncollected: missing },
      },
    },
    'worker-collection-loss'
  );
  return true;
}
