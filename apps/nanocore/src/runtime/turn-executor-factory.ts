import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { setImmediate as yieldToMain } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import type { ReleaseBuildIdentity } from '@openkit/app-api-schemas';
import {
  AgentEnvironmentCredentialDeclarationSchema,
  type AgentEnvironmentPackage,
  type AgentEnvironmentValidationDiagnostic,
  EMPTY_BUILD_CONTEXT_DIGEST,
  EMPTY_BUILD_CONTEXT_REF,
  validateAgentEnvironmentPackageForBackend,
  WORKER_CREDENTIAL_FILE_REQUIREMENT,
  WorkerCredentialBindingsSchema,
  type WorkerCredentialFileBinding,
  WorkerCredentialProtectionSchema,
  type WorkerCredentialReceipt,
  type WorkerGovernanceBackendCapabilities,
} from '@openkit/config-schema';
import type { NanoHostClaimedCleanupResult, NanoHostCleanupCarriage } from '@openkit/protocol';
import {
  allocateEntityId,
  isEntityId,
  isSealedTurnTerminal,
  readRetainedV1,
  responsibleUserIdForActor,
  type WorkOwner,
  workspaceIdForOwner,
} from '@openkit/protocol';
import { sha256Hex } from '@openkit/protocol/digest';
import {
  HARNESS_DEFAULT_MAX_ACTIVE_TURNS,
  parseHarnessResultBody,
  WORKER_OBSERVATION_SOURCE_MAX_BYTES,
  type WorkerLineage,
  WorkerRuntimeRawStreamManifestSchema,
  type WorkerStartupFailure,
  WorkerStartupFailureSchema,
  WorkspaceGitBaselineSchema,
  workerObservationSourceRelativePath,
  workerSessionInputPaths,
} from '@openkit/worker-protocol';
import type Database from 'better-sqlite3';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { ArtifactAuthorityError } from '../artifact-authority.js';
import {
  currentScheduledTurnWorkspaceAuthority,
  currentSchedulerAdmissionWorkspaceAuthority,
  currentWorkerLineageWorkspaceAuthority,
  readCurrentWorkspacePolicy,
} from '../auth/operation-authorizer.js';
import { canDiscloseThreadToAudience, isThreadVisible } from '../auth/thread-visibility.js';
import { cleanupNanoHostPreparation } from '../bootstrap/nanohost-recovery.js';
import { isScopeAdmitted } from '../bootstrap/readiness.js';
import { SimulatedTurnExecutor } from '../lib/simulator.js';
import { FsStore } from '../lib/store.js';
import { OperationError } from '../operation-error.js';
import {
  hasStoppedParticipantRun,
  readNanoHostReadyBindingCleanup,
} from '../runtime/nanohost-harness-records.js';
import {
  findSchedulerAdmissionForTurn,
  requireSchedulerExecutionAttemptAdmissionContext,
  type SchedulerWorkerStorageChoice,
} from '../scheduler-records.js';
import type { FileStorageAdmission } from '../storage/artifacts/file-admission.js';
import { readAppliedNanoHostPhysicalEpochFence } from '../storage/command-request-records.js';
import {
  openControlStoreProductReadHandle,
  readProduct,
} from '../storage/control-store-product-records.js';
import {
  getControlStoreWorkerClient,
  type NanoHostOwnerBinding,
} from '../storage/control-store-worker-client.js';
import type { ControlCoreJournalInput } from '../storage/core-journal-codecs.js';
import {
  readOriginalWorkerRetirementCoverOnRoot,
  verifyNanoHostCleanupSubmitPlacement,
} from '../storage/core-journal-native.js';
import type { NanoHostCaptureGateInput, StorageResult } from '../storage/core-write-ports.js';
import {
  type AbsoluteMonotonicDeadline,
  computeCanonicalOperationDigest,
  deadlineFromTimeoutMs,
  readClassifiedWriteInputDigest,
  resolveCoreWriteClientPort,
} from '../storage/core-write-ports.js';
import {
  bindWorkspaceSqlite,
  borrowAdmittedWorkspaceReadDb,
  borrowWorkspaceReadDb,
  type CoreDb,
  openAdmittedWorkspaceReadDb,
  readWorkspaceLifecycle,
  type WorkspaceDb,
} from '../storage/db.js';
import {
  isControlWorkerCommitUnknown,
  readDurableOriginalCommitByKey,
} from '../storage/lifecycle-commit-p03.js';
import { createNanoHostCoreReads } from '../storage/nanohost-core-reads-factory.js';
import { requireNanoHostObservation } from '../storage/nanohost-observation.js';
import {
  type NanoHostWorkspaceCleanupProof,
  nanoHostPhysicalCleanupFenceRef,
} from '../storage/nanohost-recovery-codecs.js';
import {
  readNanoHostCleanupOnly,
  readNanoHostInitialImageDecision,
  readNanoHostPhysicalCleanupReceipt,
  readNanoHostRecoveryLease,
  verifyNanoHostPreparationCleanupPlacement,
} from '../storage/nanohost-recovery-native.js';
import { readRetainedNanoHostSubmission } from '../storage/nanohost-submitted-lease.js';
import {
  type AdmittedNanoHostTransportStorage,
  resolveTargetPublicationBarrier,
} from '../storage/nanohost-transport-owner.js';
import { resolveAdmittedNanoHostWorkerBinding } from '../storage/nanohost-worker-binding.js';
import {
  NATIVE_THREAD_LOGIN_FEATURE,
  type NativeThreadLogin,
  NativeThreadLoginSchema,
} from '../storage/native-thread-login.js';
import { hasParticipantLaunchOriginalCommit } from '../storage/sandbox-participant-native.js';
import {
  readParticipantRunReservation,
  readSandboxTurnAdmission,
  releasedPreT1Bind,
} from '../storage/sandbox-turn-admission.js';
import type { SandboxTurnAdmission } from '../storage/sandbox-turn-admission-codecs.js';
import { readWorkObservations } from '../storage/work-observations.js';
import {
  type FrozenThreadContinuityBasis,
  readQueuedSandboxTurn,
  readThreadResumeProof,
  reconstructDurableHarnessSessionSelection,
} from '../storage/work-turn-admission-read.js';
import { nativeProductMetadataScope } from '../storage/workspace-file-records.js';
import { readWorkspaceTaskForTurn } from '../storage/workspace-task-native.js';
import { withLifecycleStageTelemetry } from '../telemetry.js';
import type { VaultBackend } from '../vault/vault-backend.js';
import { vaultSecretMaterialToString } from '../vault/vault-backend.js';
import { createVaultUseAuditedBackend } from '../vault/vault-use-audited-backend.js';
import { getVaultInjectionPlan } from '../vault-injection-plans.js';
import { getVaultInjectionReceipt } from '../vault-injection-receipts.js';
import {
  type AgentEnvironmentPackageSnapshotReadRecord,
  findNamedAgentEnvironmentPackageSnapshot,
  findNamedAgentEnvironmentPackageSnapshotAsync,
  requireAgentEnvironmentPackageSnapshot,
  requireAgentEnvironmentPackageSnapshotAsync,
  sessionCompatibilityKeyFromPackage,
} from './aep-snapshot-ledger.js';
import type { AgentEnvironmentPackagePreview } from './agent-environment.js';
import {
  assertCredentialBackendMatchesReference,
  assertCurrentWorkerCredentialAuthority,
} from './agent-environment.js';
import { publishCoreJournal } from './core-journal-owner.js';
import {
  readCoreIdleDeleteReceipt,
  readSandboxReleaseRefusalFence,
} from './core-journal-records.js';
import { readReleasedSandboxRefusalPredecessor } from './execution-attempt-records.js';
import {
  planNanoHostSessionAsyncHelper,
  planNanoHostSessionSyncHelper,
  readTurnNanoHostRuntimeTarget,
  waitForNanoHostTargetPublicationHelper,
} from './turn-nanohost-target-read.js';

export { readTurnNanoHostRuntimeTarget };

import {
  acceptSchedulerExecutionObservation,
  commitClosingSchedulerAttemptFence,
  isSchedulerExecutionBusyRefusal,
  listSchedulerExecutionAttemptsForTurn,
  recordSchedulerExecutionOperation,
  requireSchedulerExecutionAttempt,
  schedulerExecutionCorrelation,
} from './execution-attempts.js';
import type {
  ExecutionBackendCorrelation,
  ExecutionBackendObservation,
  ExecutionReleaseProof,
} from './execution-backend.js';
import { requireExecutionCredentialReceipts } from './execution-backend.js';
import {
  CORE_IDLE_CLEANUP_EXECUTION_DEFINITION,
  CORE_SANDBOX_RELEASE_REFUSAL_DEFINITION,
  createExecutionStepJournalReader,
  decodeExecutionJournalIntent,
  type ExecutionCandidate,
  encodeExecutionJournalValue,
  executionJournalProcessWitness,
  hasIdleCleanupExecution,
  nanoHostCreateReservationRef,
  readExecutionJournalInvocation,
  readExecutionJournalRoot,
} from './execution-journal.js';
import {
  ExecutionReconciler,
  type IdleCleanupSelection,
  readConsumedIdleDelete,
} from './execution-reconciler.js';
import type {
  ExecutionJournalIntent,
  ExecutionStepJournalReader,
} from './execution-step-journal.js';
import { type HarnessLoginContext, requireHarnessLoginBinding } from './harness-login-authority.js';
import {
  assertCurrentSchedulerRetirementSelection,
  type PreparedHarnessLoginSelection,
  readHarnessLoginDeparture,
  readHarnessLoginThread,
} from './harness-login-selection.js';
import { commandInputHash } from './idempotent-command.js';
import { nonClosedSandboxAttempts } from './idle-cleanup-records.js';
import { nanoHostStartupDeadline } from './nanohost-attempt-clocks.js';
import {
  readResidentWorker,
  requireNanoHostExecutionAttempt,
  resolveNanoHostAttemptTokenBinding,
} from './nanohost-attempt-records.js';
import {
  readNanoHostCaptureGateAsync,
  readNanoHostWorkspaceCaptureAnchors,
} from './nanohost-capture-anchors.js';
import {
  nanoHostHarnessCompatibilityKey,
  nanoHostSandboxCompatibilityKey,
} from './nanohost-compatibility.js';
import { readCreateOccurrence } from './nanohost-create-journal.js';
import { CreateReceiptOutcomeSchema } from './nanohost-create-receipt.js';
import {
  readCreateReceiptSubjectAsync,
  settleCreateReceipt,
} from './nanohost-create-settlement.js';
import {
  createNanoHostEffectRequest,
  createNanoHostMemberEffectRequest,
  NANOHOST_SANDBOX_DELETE_OPERATION,
  type NanoHostEffectIdentityOperation,
  nanoHostFixedEffectResultDigest,
  nanoHostIncarnationIdFromBackendSessionId,
  workerEnvironmentEffectRequestId,
} from './nanohost-effect-identity.js';
import {
  type AdmittedNanoHostHarnessTurnLifecycle,
  acknowledgeNanoHostHarnessResult,
  appendNanoHostRuntimeCheckVersion,
  claimNanoHostIdleCaptureDrain,
  claimNanoHostIdleSandboxDrain,
  copyNanoHostMeasuredHarnessIdentity,
  createNanoHostHarnessRuntime,
  deriveNanoHostBindingCompatibilityKey,
  drainNanoHostHarnessAdmission,
  drainNanoHostSandboxAdmission,
  expireNanoHostHarnessQueuedOperation,
  fenceNanoHostSandboxRuntime,
  hasRc2SandboxParticipantClaim,
  initializeNanoHostRuntimeCheckVersions,
  inspectNanoHostHarnessContinuity,
  markNanoHostHarnessOperationUnknown,
  NANO_HOST_HARNESS_RESULT_BUDGET_MS,
  type NanoHostHarnessCommand,
  type NanoHostHarnessContinuityInspection,
  type NanoHostHarnessOperation,
  type NanoHostHarnessResult,
  type NanoHostHarnessResultSettlement,
  type NanoHostIdleSandboxAuthority,
  openNanoHostHarnessHandle,
  type PreparedNanoHostHarnessOperation,
  prepareNanoHostHarnessOperation,
  queueNanoHostHarnessOperation,
  readConsumedNanoHostHarnessResult,
  readIdleSandboxHarnesses,
  readNanoHostHarnessCloseReceiver,
  readNanoHostIdleCloseAuthority,
  readNanoHostPreBindCensus,
  readNanoHostThreadHandleLaunch,
  readUnboundNanoHostRetiredResident,
  readWarmClosingParticipant,
  removeNanoHostSandboxRuntimeByBinding,
  restoreNanoHostSandboxAdmissionIfSafe,
  settleNanoHostHarnessOperation,
  type WriteNanoHostIdleSandboxLifecycle,
} from './nanohost-harness.js';
import { executeTurnImageObject } from './nanohost-image-journal.js';
import {
  type PriorEpochQualification,
  readPriorEpochQualification,
  requireReleasedPriorEpochWriter,
} from './nanohost-prior-epoch.js';
import {
  getNanoHostRuntimeTarget,
  NanoHostCleanupFencePendingError,
  NanoHostHarnessOutageError,
  NanoHostPhysicalAuthorityUnavailableError,
  requireStoredNanoHostPhysicalEpoch,
} from './nanohost-runtime-target.js';
import {
  buildTurnSandboxObjectSpec,
  executeTurnSandboxObject,
  isTurnSandboxObjectOperation,
  recoverTurnSandboxCleanup,
} from './nanohost-sandbox-objects.js';
import {
  NanoHostEffectNotEnqueuedError,
  type NanoHostSessionDispatch,
  type NanoHostSessionEffectRequest,
} from './nanohost-session-dispatch.js';
import {
  executeTurnTransferObject,
  isTurnTransferObjectOperation,
} from './nanohost-transfer-objects.js';
import type { NanoHostEnvironmentRead } from './native-environment.js';
import {
  captureThreadContinuityInSnapshot,
  type ExecutableThreadSessionPlan,
  resolveThreadSessionPlanFromContinuityAsync,
  type ThreadBindResident,
} from './native-resume-selection.js';
import {
  readConfiguredWorkerProviderAccessShape,
  requireWorkerProviderBindings,
  requireWorkerProviderProtection,
  type WorkerProviderAccessShapeReader,
  type WorkerProviderCredentialBinding,
  WorkerProviderEffectIntentSchema,
  type WorkerProviderProtectionProof,
} from './provider-credential-binding.js';
import type { PublicNetworkConfiguration } from './public-network-grants.js';
import { taskSteerRefusal } from './task-steer-receipt.js';
import type {
  TaskSteerAvailability,
  TaskSteerControl,
  TaskSteerRunTarget,
  TaskSteerTarget,
  TurnExecutor,
} from './types.js';
import {
  getWorkerBackendSession,
  getWorkerBackendSessionByPackage,
  matchesNanoHostSandboxBindingIncarnation,
  readNanoHostCreatorForMember,
  readNanoHostCreatorForSession,
  readNanoHostOriginalPlacementForSandbox,
  type WorkerBackendSessionRecord,
} from './worker-backend-session-records.js';
import {
  hashWorkerRouteToken,
  type WorkerControlGateway,
  WorkerControlGatewayError,
} from './worker-control-gateway.js';
import {
  getWorkerControlAcceptedFinalStatus,
  listWorkerControlAcceptedEvents,
  waitForWorkerControlFinalStatus,
  workerObservationRecordId,
} from './worker-control-records.js';
import {
  requireWorkerCredentialCheckValues,
  type WorkerCredentialCheckValues,
} from './worker-credential-guard.js';
import { parseNanoHostImageInspection } from './worker-environment-runtime-effects.js';
import type {
  NanoHostContextPackageImport,
  SandboxTurnWorkspaceAdmission,
  WorkerGovernanceBackend,
  WorkerGovernanceBackendSessionIdentity,
  WorkerGovernanceEvidenceRecord,
  WorkerGovernanceHarnessContinuityDisposition,
  WorkerGovernanceHarnessContinuityInput,
  WorkerGovernanceMaterializationContext,
  WorkerGovernanceMaterializationRecord,
  WorkerGovernanceNativeResume,
  WorkerGovernanceRuntimeEnvCredential,
  WorkerGovernanceRuntimeFileCredential,
  WorkerGovernanceWorkspaceChangeRecord,
} from './worker-governance-backend.js';
import {
  consumeNanoHostStagedExport,
  inspectNanoHostStagedExport,
  MAX_RUNTIME_PROVENANCE_MANIFEST_BYTES,
  openNanoHostStagedExport,
  openShellFilesystemGrantsFromPackagePolicy,
  openShellNetworkEndpointsFromPackagePolicy,
  prepareNanoHostContextPackageImports,
  removeNanoHostStagedExport,
  resolveNanoHostExportPath,
  validateWorkerArtifactPath,
  type WorkerArtifactCapture,
  WorkerGovernanceCapacityUnavailableError,
  WorkerNativeProofValidationError,
  workerCredentialFileBinding,
} from './worker-governance-backend.js';
import {
  type AdmitNanoHostSubmission,
  beginWorkerTurnJournalStep,
  endWorkerTurnJournalStep,
  hasCompletedWorkerTurnCollection,
  NanoHostStartupRefused,
  WorkerGovernanceTurnExecutor,
  type WorkerGovernanceTurnExecutorOptions,
} from './worker-governance-turn-executor.js';
import { requireMatchingWorkerReleaseIdentity } from './worker-release-identity.js';
import {
  mergeWorkerStorageTargets,
  workerStorageLayoutDigest,
  workerStorageScopeDigest,
} from './worker-storage-binding-records.js';
import {
  type AdmittedWorkerStorageAttachment,
  admitWorkerStorageContributor,
  authorizeAttachedWorkerStorageReplacement,
  createAndReserveWorkerStorageAttachment,
  getWorkerStorageBinding,
  getWorkerStorageBindingForSandbox,
  isProvedPreAllocationFailure,
  listWorkerStorageBindings,
  releaseWorkerStorageAttachment,
  reserveWorkerStorageAttachment,
  resolveWorkerStorageWorkSlotRef,
  selectWorkerStorageBinding,
  type WorkerStorageBinding,
  WorkerStorageBindingError,
  type WorkerStorageContributor,
  type WorkerStorageSelectionInput,
  type WriteNanoHostStorageAttachment,
  type WriteNanoHostStorageRelease,
  type WriteNanoHostStorageTransition,
} from './worker-storage-bindings.js';
import type {
  WorkerRuntimeProvenanceCollection,
  WorkerTranscriptPayload,
} from './worker-transcript.js';
import {
  fenceWorkerTurnTerminalPublication,
  rejectAfterWorkerJournal,
} from './worker-turn-failure.js';
import {
  acceptWorkspaceBaseline,
  authorizeWorkspaceBaselineInitialization,
} from './workspace-baseline-publication.js';
import {
  claimIdleWorkspaceCapture,
  publishWorkspaceCapture,
  publishWorkspaceCaptureRecovery,
} from './workspace-capture-publication.js';
import {
  WorkspaceCollectCommandSchema,
  WorkspaceCollectionError,
} from './workspace-collect-wire.js';
import {
  hasAbandonedWorkspaceCapture,
  hasOriginalWorkspaceCaptureSource,
  hasPendingWorkspaceCapture,
  listWorkspaceReconciliationRecords,
  type VerifiedWorkspaceCapture,
  verifyWorkspaceCaptureAtGateInDb,
  verifyWorkspaceCaptureSourcesAtGate,
} from './workspace-reconciliation-records.js';
import {
  beginWorkspaceCaptureWrite,
  observeWorkspaceCaptureWrites,
  preserveRawWorkspaceCapture,
  type RawWorkspaceCapture,
  readWorkspaceBaselineIdentity,
  readWorkspaceCollection,
  readWorkspaceSnapshotCursor,
  requireWorkspaceBaselineInitialization,
  WorkspaceCaptureRecoveryRequired,
  type WorkspaceCollectionIdentity,
} from './workspace-snapshot-chain.js';
import { assertCurrentWorkspaceSources } from './workspace-source-admission.js';

/**
 * Exact shipped Worker pins whose native live steer passed the pinned adapter live-steer qualification.
 * A harness pin bump re-runs that qualification and updates this list; `qualified-steer-pins.test.ts`
 * fails while it differs from `containers/worker-runtimes/versions.json`. Other adapters stay unsupported.
 */
export const QUALIFIED_STEER_PINS = Object.freeze({ codex: '0.169.0', pi: '1.5.2' } as const);

/** Exact V1 maximum for one raw NanoHost file export. */
const NANO_HOST_FILE_EXPORT_MAX_BYTES = 256 * 1024 * 1024;
/** Maximum raw value accepted for one process environment credential. */
const NANO_HOST_RUNTIME_ENV_VALUE_MAX_BYTES = 64 * 1024;
/** Maximum raw value accepted for one runtime credential file. */
const NANO_HOST_RUNTIME_ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Environment variables used by NanoCore turn executor selection. */
export interface TurnExecutorFactoryEnv {
  /** Deterministic internal self-check executor switch used by tests and smoke runs. */
  OPENKIT_INTERNAL_SELF_CHECK_EXECUTOR?: string | undefined;
  /** HTTP port used when deriving the default worker-control upstream. */
  PORT?: string | undefined;
}

/** Options for creating the configured NanoCore turn executor. */
type NanoHostLifecycleOwner = Pick<
  AdmittedNanoHostTransportStorage['owner'],
  'harnessLifecycle' | 'read' | 'releaseRefusal'
> & { readonly workerStorageBinding: WriteNanoHostStorageTransition } & Pick<
    NanoHostOwnerBinding,
    'verifyCaptureAtGate'
  > &
  Partial<Pick<NanoHostOwnerBinding, 'commitCleanupOnly' | 'admitRetirementInspection'>>;

export interface AdmittedNanoHostIdleSandbox {
  readonly writeIdleHarnessDrain: WriteNanoHostIdleSandboxLifecycle;
  readonly releaseStorage: WriteNanoHostStorageRelease;
}

export interface CreateConfiguredTurnExecutorOptions {
  /** Immutable Core identity admitted by the boot owner; absence refuses real Worker admission. */
  releaseIdentity?: ReleaseBuildIdentity | undefined;
  /** Existing app Goal/Task scope reader, consulted only for linked Tasks. */
  goalTaskPolicy?: import('../operation-composition.js').OperationInvocationDependencies['goalTaskPolicy'];
  /** Deferred reference to the same app-owned operation interception instance. */
  policyInterception?: (() => import('../policy/interception.js').PolicyInterception) | undefined;
  /** Shared file capacity owner used by self-check Artifact publication. */
  fileAdmission?: FileStorageAdmission | undefined;
  /** Reads active configuration for resolution-time public-route admission. */
  readRuntimeConfig?: (() => PublicNetworkConfiguration) | undefined;
  /** Optional Core database for durable workspace synchronization records. */
  coreDb?: CoreDb | undefined;
  /** Environment variables to read. Defaults to `process.env`. */
  env?: TurnExecutorFactoryEnv | undefined;
  /** Worker control gateway shared with NanoCore worker-control routes. */
  workerControlGateway?: WorkerControlGateway | undefined;
  /** Current configuration-owned static Provider projection; never a native profile lookup. */
  readProviderAccessShape?: WorkerProviderAccessShapeReader | undefined;
  /** Optional vault backend used for grant-derived provider attachments. */
  vaultBackend?: (() => VaultBackend) | undefined;
  /** Optional process-local store shared with the public App API. */
  store?: FsStore | undefined;
  /** Authoritative fixed-effect dispatcher shared with the native NanoHost session. */
  nanoHostSessionDispatch?: NanoHostSessionDispatch | undefined;
  /** Admitted resident reads and the optional deciding adapter for split cleanup. */
  nanoHostRecovery?:
    | {
        readonly owner: StorageResult<'nanohost', NanoHostLifecycleOwner>;
        readonly admitSubmission?: AdmitNanoHostSubmission;
        readonly commitCloseout?: WorkerGovernanceTurnExecutorOptions['commitNanoHostCloseout'];
        readonly releaseTerminalScopes?: WorkerGovernanceTurnExecutorOptions['releaseTerminalScopes'];
        readonly writeStorageAttachment?: WriteNanoHostStorageAttachment;
        readonly harnessTurnLifecycle?: AdmittedNanoHostHarnessTurnLifecycle;
        readonly idleSandbox?: AdmittedNanoHostIdleSandbox;
        readonly advanceIdleCleanup?: (selection: IdleCleanupSelection) => Promise<void>;
        /** Runs a pre-bind grant read with current membership from the Workspace owner. */
        readonly readWithWorkspaceMembership?: <T>(
          workspaceId: string,
          read: () => T
        ) => Promise<T>;
        /** Attempts held by boot recovery, shared by admission and idle cleanup. */
        readonly isRestartHeld?: (attemptId: string) => boolean;
      }
    | undefined;
}

/** Shared real-worker lifecycle selected from NanoCore runtime configuration. */
export interface ConfiguredWorkerLifecycleRuntime {
  /** Reads the actual resume pair carried by this authenticated current backend session. */
  readonly readHarnessLoginNativeResume: (
    context: HarnessLoginContext
  ) => WorkerGovernanceNativeResume | null;
  /** Reads the original preparation attached to this live first supply. */
  readonly readHarnessLoginSelection: (
    context: HarnessLoginContext
  ) => PreparedHarnessLoginSelection | null;
  /** Refuses if the current consumer has no admitted Login supply. */
  readonly readCompletedHarnessLoginSupply: (
    context: HarnessLoginContext
  ) => Readonly<{ receiptId: string; materialGeneration: number }>;
  /** Acknowledges only an original admitted supply. */
  readonly completeHarnessLogin: (
    context: HarnessLoginContext,
    receiptId: string,
    materialGeneration: number,
    requestSignal: AbortSignal,
    currentCheck: () => Promise<void>
  ) => Promise<void>;
  /**
   * One-time composition binding for the exact App-owned Policy interception and Goal Task Policy.
   *
   * Present only when this lifecycle runtime was constructed without Policy interception or
   * Goal Task Policy and uses the governance turn executor. It joins the existing Worker
   * executor and NanoHost backend to the same live App owners used by operation routes; it
   * cannot be replaced or cleared and creates no second Policy participant, store, or path.
   */
  readonly bindAppDependencies?: (dependencies: {
    readonly policyInterception: import('../policy/interception.js').PolicyInterception;
    readonly goalTaskPolicy: NonNullable<
      import('../operation-composition.js').OperationInvocationDependencies['goalTaskPolicy']
    >;
  }) => void;
  /** Same selected Core next-step owner used by normal cleanup, boot and maintenance. */
  readonly executionReconciler: ExecutionReconciler;
  /** Advances only the selected physical leaf; it never re-enters normal cleanup classification. */
  readonly advanceIdleCleanup: (selection: IdleCleanupSelection) => Promise<void>;
  /** Captures a bounded file using this same configured backend and original evidence. */
  readonly captureArtifact?: WorkerArtifactCapture;
  /** Registers actual helper reply fields in the existing confidentiality-only native comparison owner. */
  readonly registerCredentialHelperComparisonValues?: (
    lineage: WorkerLineage,
    receiptId: string,
    values: readonly string[],
    signal?: AbortSignal
  ) => Promise<void>;
  /** Binds private Turn route tokens and supplies the original launch check for final carriage. */
  readonly acceptNanoHostHarnessCommand: (
    command: NanoHostHarnessCommand,
    signal?: AbortSignal,
    setLaunchCheck?: (check: (adoptionContradicted?: boolean) => void, workspaceId?: string) => void
  ) => Promise<NanoHostHarnessCommand | null>;
  /** Advances one exact live producer after its durable Harness result settles. */
  readonly acceptNanoHostHarnessResult: (
    result: NanoHostHarnessResult,
    settlement?: NanoHostHarnessResultSettlement
  ) => Promise<void>;
  /** Rejects the exact live waiter after its dispatched response is durably fenced as incomplete. */
  readonly failNanoHostHarnessDelivery: (
    command: Pick<NanoHostHarnessCommand, 'harnessInstanceId' | 'operationId'>,
    failure?: unknown
  ) => void;
  /** Reports live lifecycle ownership before scheduler recovery can take over a Turn. */
  readonly isTurnExecutionActive: (turnId: string) => boolean;
  /** Reads the comparable bound of the current process-owned resident, when known. */
  readonly readNanoHostResidentTurnLimit: () => number | null;
  /** Sole production runtime target family. */
  readonly runtimeTargetKind: 'nanohost';
  /** Product turn executor backed by the same cleanup owner. */
  readonly turnExecutor: TurnExecutor;
}

/**
 * Creates the turn executor selected by NanoCore runtime configuration.
 *
 * @param options Environment and shared worker-control gateway.
 * @returns Configured turn executor.
 * @throws Error when runtime, placement, or backend configuration is unsupported.
 */
export function createConfiguredTurnExecutor(
  options: CreateConfiguredTurnExecutorOptions = {}
): TurnExecutor {
  const env = options.env ?? process.env;

  if (env.OPENKIT_INTERNAL_SELF_CHECK_EXECUTOR === '1') {
    return new SimulatedTurnExecutor({
      coreDb: options.coreDb,
      fileAdmission: options.fileAdmission,
    });
  }

  return createConfiguredWorkerLifecycleRuntime(options).turnExecutor;
}

/**
 * Creates one shared physical-backend owner for execution and durable cleanup recovery.
 *
 * @param options Environment, Core database, and shared worker-control gateway.
 * @returns Turn executor and exact cleanup callback backed by one backend instance.
 * @throws Error when runtime configuration is unsupported or Core storage is unavailable.
 */
export function createConfiguredWorkerLifecycleRuntime(
  options: CreateConfiguredTurnExecutorOptions = {}
): ConfiguredWorkerLifecycleRuntime {
  const env = options.env ?? process.env;
  if (!options.coreDb) {
    throw new Error('Real worker execution requires the durable Core database.');
  }
  return createNanoHostWorkerLifecycleRuntime(
    env,
    options.coreDb,
    options.nanoHostSessionDispatch,
    options.workerControlGateway,
    options.vaultBackend,
    options.store,
    options.readRuntimeConfig,
    options.fileAdmission,
    options.policyInterception,
    options.goalTaskPolicy,
    options.releaseIdentity,
    options.readProviderAccessShape,
    options.nanoHostRecovery
  );
}

/**
 * Creates the sole NanoHost-backed worker lifecycle runtime.
 *
 * @param env Environment variables to read.
 * @param coreDb Durable Core database and deployment identity source.
 * @param nanoHostSessionDispatch Authoritative fixed-effect dispatcher.
 * @param workerControlGateway Existing semantic worker-control owner.
 * @param vaultBackend Optional vault backend used for runtime provider grants.
 * @param sharedStore Optional process-local store shared with the App API.
 * @param fileAdmission Existing shared file reserve; no second simulator capacity owner is created.
 * @returns Shared worker lifecycle runtime.
 */
function createNanoHostWorkerLifecycleRuntime(
  env: TurnExecutorFactoryEnv,
  coreDb: CoreDb,
  nanoHostSessionDispatch?: NanoHostSessionDispatch | undefined,
  workerControlGateway?: WorkerControlGateway | undefined,
  vaultBackend?: (() => VaultBackend) | undefined,
  sharedStore?: FsStore | undefined,
  readRuntimeConfig?: (() => PublicNetworkConfiguration) | undefined,
  fileAdmission?: FileStorageAdmission | undefined,
  policyInterception?: (() => import('../policy/interception.js').PolicyInterception) | undefined,
  goalTaskPolicy?: import('../operation-composition.js').OperationInvocationDependencies['goalTaskPolicy'],
  releaseIdentity?: ReleaseBuildIdentity,
  readProviderAccessShape?: WorkerProviderAccessShapeReader,
  nanoHostRecovery?: CreateConfiguredTurnExecutorOptions['nanoHostRecovery']
): ConfiguredWorkerLifecycleRuntime {
  const configuredProviderReader: WorkerProviderAccessShapeReader =
    readProviderAccessShape ??
    ((profileId) =>
      readConfiguredWorkerProviderAccessShape(readRuntimeConfig?.().gatewayConfig, profileId));
  const nanoHostOwner = nanoHostRecovery?.owner;
  const readNanoHostEnvironment: NanoHostEnvironmentRead | undefined = nanoHostOwner
    ? (read) => (nanoHostOwner.state === 'ready' ? nanoHostOwner.value.read(read) : nanoHostOwner)
    : undefined;
  const canBindAppDependencies =
    !policyInterception && !goalTaskPolicy && env.OPENKIT_INTERNAL_SELF_CHECK_EXECUTOR !== '1';
  let boundAppDependencies:
    | {
        readonly policyInterception: import('../policy/interception.js').PolicyInterception;
        readonly goalTaskPolicy: NonNullable<
          import('../operation-composition.js').OperationInvocationDependencies['goalTaskPolicy']
        >;
      }
    | undefined;
  const executorPolicyInterception:
    | (() => import('../policy/interception.js').PolicyInterception | undefined)
    | undefined =
    policyInterception ??
    (canBindAppDependencies ? () => boundAppDependencies?.policyInterception : undefined);
  const executorGoalTaskPolicy: import('../operation-composition.js').OperationInvocationDependencies['goalTaskPolicy'] =
    goalTaskPolicy ??
    (canBindAppDependencies
      ? (db, responsibleUserId) => {
          if (!boundAppDependencies) {
            throw new Error('Goal Task Policy is unavailable.');
          }
          return boundAppDependencies.goalTaskPolicy(db, responsibleUserId);
        }
      : undefined);
  let executionReconciler: ExecutionReconciler;
  const backend = new NanoHostWorkerGovernanceBackend(
    coreDb,
    async (launchId, digest, retainedStorage, packageSnapshotId) => {
      if (!(turnExecutor instanceof WorkerGovernanceTurnExecutor)) {
        throw new Error('The self-check executor cannot record real native proof.');
      }
      await turnExecutor.recordNativeHandleDigest(
        sharedStore ?? new FsStore({ dataRoot: coreDb.dataRoot }),
        launchId,
        digest,
        retainedStorage,
        packageSnapshotId
      );
    },
    {
      onCommit: () => executionReconciler.wake(),
      join: (identity) => executionReconciler.reconcileIdleCleanup(identity),
      inspect: (identity) => executionReconciler.inspectIdleCleanup(identity),
    },
    nanoHostSessionDispatch,
    workerControlGateway,
    vaultBackend,
    readRuntimeConfig,
    sharedStore,
    fileAdmission,
    releaseIdentity,
    configuredProviderReader,
    nanoHostOwner,
    nanoHostRecovery?.harnessTurnLifecycle,
    nanoHostRecovery?.writeStorageAttachment,
    nanoHostRecovery?.idleSandbox,
    nanoHostRecovery?.isRestartHeld,
    nanoHostRecovery?.readWithWorkspaceMembership
  );
  const advanceIdleCleanup = async (selection: IdleCleanupSelection): Promise<void> => {
    if (nanoHostRecovery?.advanceIdleCleanup)
      return await nanoHostRecovery.advanceIdleCleanup(selection);
    if (nanoHostRecovery && !nanoHostRecovery.idleSandbox)
      throw new NanoHostCleanupFencePendingError();
    await backend.advanceIdleCleanup(selection);
  };
  executionReconciler = new ExecutionReconciler({
    coreDb,
    ...(readNanoHostEnvironment
      ? { nanoHost: createNanoHostCoreReads({ read: readNanoHostEnvironment }) }
      : {}),
    advanceIdleCleanup,
    ...(nanoHostRecovery?.isRestartHeld ? { isRestartHeld: nanoHostRecovery.isRestartHeld } : {}),
  });
  const cleanupPreparation: WorkerGovernanceTurnExecutorOptions['cleanupPreparation'] =
    nanoHostOwner?.state === 'ready' && nanoHostOwner.value.commitCleanupOnly
      ? async (attempt, authorize, now, finish, readyBinding, unenqueued) =>
          cleanupNanoHostPreparation(
            coreDb,
            {
              read: nanoHostOwner.value.read,
              commitCleanupOnly: nanoHostOwner.value.commitCleanupOnly!,
              writeStorageTransition: nanoHostOwner.value.workerStorageBinding,
            },
            attempt,
            (identity) => backend.firstClaimedCleanupOperation(identity),
            (identity, carriage) => backend.cleanupClaimedBackendSession(identity, carriage),
            authorize,
            now,
            finish,
            readyBinding,
            unenqueued
          )
      : undefined;
  const turnExecutor =
    env.OPENKIT_INTERNAL_SELF_CHECK_EXECUTOR === '1'
      ? new SimulatedTurnExecutor({ coreDb, fileAdmission })
      : new WorkerGovernanceTurnExecutor({
          fileAdmission,
          awaitWorkerCompletion: (environmentPackage, attemptId) =>
            waitForWorkerControlFinalStatus(
              coreDb,
              {
                attemptId: attemptId,
                lineage: {
                  launchId: environmentPackage.scope.launchId,
                  packageSnapshotId: environmentPackage.snapshotId,
                  requestId: environmentPackage.scope.requestId ?? null,
                  threadId: environmentPackage.scope.threadId,
                  turnId: environmentPackage.scope.turnId,
                  workspaceId: environmentPackage.scope.workspaceId,
                },
              },
              readNanoHostEnvironment
            ),
          backend,
          coreDb,
          readNanoHostEnvironment,
          admitNanoHostSubmission: nanoHostRecovery?.admitSubmission,
          commitNanoHostCloseout: nanoHostRecovery?.commitCloseout,
          ...(cleanupPreparation ? { cleanupPreparation } : {}),
          releaseTerminalScopes:
            nanoHostOwner?.state === 'ready' ? nanoHostRecovery?.releaseTerminalScopes : undefined,
          nanoHostHarnessWriter: nanoHostOwner
            ? () => {
                if (nanoHostOwner.state === 'ready') return nanoHostOwner.value;
                throw new OperationError(
                  'operation_storage_unavailable',
                  'NanoHost runtime storage is unavailable.',
                  503
                );
              }
            : undefined,
          ...(readRuntimeConfig ? { readRuntimeConfig } : {}),
          ...(executorPolicyInterception ? { policyInterception: executorPolicyInterception } : {}),
          ...(executorGoalTaskPolicy ? { goalTaskPolicy: executorGoalTaskPolicy } : {}),
          resolveResidentWorkerStorageWorkSlotRef: (environmentPackage) =>
            backend.resolveResidentWorkerStorageWorkSlotRef(environmentPackage),
          ...(vaultBackend ? { vaultBackend } : {}),
          ...(workerControlGateway ? { workerControlGateway } : {}),
        });

  if (turnExecutor instanceof WorkerGovernanceTurnExecutor) {
    backend.setWorkspaceCollectionPublisher((environmentPackage, records) =>
      turnExecutor.publishWorkspaceCollections(
        sharedStore ?? new FsStore({ dataRoot: coreDb.dataRoot }),
        environmentPackage,
        records
      )
    );
  }

  const bindAppDependencies: ConfiguredWorkerLifecycleRuntime['bindAppDependencies'] =
    canBindAppDependencies
      ? (dependencies) => {
          if (boundAppDependencies) {
            throw new Error('Worker App dependencies are already bound.');
          }
          boundAppDependencies = {
            policyInterception: dependencies.policyInterception,
            goalTaskPolicy: dependencies.goalTaskPolicy,
          };
        }
      : undefined;

  return {
    ...(bindAppDependencies ? { bindAppDependencies } : {}),
    executionReconciler,
    readHarnessLoginNativeResume: (context) => backend.readHarnessLoginNativeResume(context),
    readHarnessLoginSelection: (context) => backend.readHarnessLoginSelection(context),
    readCompletedHarnessLoginSupply: (context) => backend.readCompletedHarnessLoginSupply(context),
    completeHarnessLogin: (...args) => backend.completeHarnessLogin(...args),
    advanceIdleCleanup,
    captureArtifact: (input) => backend.captureArtifact(input),
    registerCredentialHelperComparisonValues: (lineage, receiptId, values, signal) =>
      backend.registerCredentialHelperComparisonValues(lineage, receiptId, values, signal),
    isTurnExecutionActive: (turnId) => turnExecutor.isTurnExecutionActive(turnId),
    acceptNanoHostHarnessCommand: (command, signal, setLaunchCheck) =>
      backend.acceptHarnessCommand(command, signal, setLaunchCheck),
    acceptNanoHostHarnessResult: (result, settlement) =>
      backend.acceptHarnessResult(result, settlement),
    failNanoHostHarnessDelivery: (command, failure) =>
      backend.failHarnessDelivery(command, failure),
    readNanoHostResidentTurnLimit: () => backend.readResidentTurnLimit(),
    runtimeTargetKind: 'nanohost',
    turnExecutor,
  };
}

/** One materialized Turn awaiting operations on the shared private Harness. */
interface NanoHostBackendTurnSession {
  runAdmission?: SandboxTurnWorkspaceAdmission & { original: SandboxTurnAdmission };
  /** Reference-only Provider supply and actual live native proof; never restored as permission. */
  providerBindings: WorkerProviderCredentialBinding[];
  providerProtections: WorkerProviderProtectionProof[];
  /** Actual private delivery attestations; absent after restart until independently proved. */
  credentialReceipts: WorkerCredentialReceipt[];
  /** Verified Turn input bytes awaiting exact session admission; never restored or replayed. */
  pendingImports: NanoHostContextPackageImport[];
  /**
   * Original session-static Vault material used at open and collection; never persisted.
   * Reuse and restart collection resolve the binding's recorded versions, because the resident host's environment was fixed when it started.
   */
  runtimeCredentialValues: Record<string, string> | null;
  /** Original dispatch tokens retained only until closeout; restart uses their durable hashes. */
  liveRouteTokens: [string, string, string] | null;
  runtimeCheckVersions: Array<{
    targetEnvVarName?: string;
    targetPath?: string;
    vaultReferenceId: string;
    materialVersion: number;
    grantId: string;
    planId: string;
    receiptId: string;
  }> | null;
  /** Predecessor resume pair for a new binding; null starts a new native conversation. */
  readonly nativeResume: WorkerGovernanceNativeResume | null;
  /** Single Thread session plan carried by value from preparation. */
  readonly sessionPlan: ExecutableThreadSessionPlan | null;
  /** Original composition fact for this exact package; never restored or shared across Turns. */
  readonly harnessLoginSelection: PreparedHarnessLoginSelection | null;
  /** AgentSession owner bound by the executor; receives each accepted ready proof at once. */
  recordNativeHandleDigest:
    | ((
        digest: string,
        retainedStorage: { storageRef: string; workSlotRef: string; attachmentGeneration: number }
      ) => void | Promise<void>)
    | null;
  readonly environmentPackage: AgentEnvironmentPackage;
  readonly evidence: WorkerGovernanceEvidenceRecord[];
  readonly bindingCompatibilityKey: string;
  readonly harnessHandleId: string;
  readonly harnessBindingRef: string;
  readonly harnessInstanceId: string;
  readonly identity: WorkerGovernanceBackendSessionIdentity;
  readonly attemptId: string;
  /** Set when an accepted ready proof could not be written; cleanup must keep this binding row. */
  acceptedProofUnrecorded?: boolean;
  /** Set when a live refusal carried cleanup_required; this owner must widen cleanup. */
  cleanupOwnershipRequired?: boolean;
  nativeSessionReusable: boolean;
  readonly sharedHarness: NanoHostSharedHarness;
  pendingHarnessOperation: PendingNanoHostHarnessOperation | null;
  /** Initial private Login only; never restored, advertised or stored in runtime credential values. */
  turnStopSettlement: Promise<void> | null;
  readonly retainedStagingPaths: string[];
  terminalInspectionComplete: boolean;
  turnStarted: boolean;
}

/** One process-local waiter for an exact durable private Harness operation. */
interface PendingNanoHostHarnessOperation {
  requiresTurnAdmission?: boolean;
  /** Exact durable sequence returned by enqueue; null while waiting for the command slot. */
  sequence: number | null;
  readonly operation: NanoHostHarnessOperation;
  operationId: string | null;
  readonly reject: (error: Error) => void;
  readonly resolve: (body: Readonly<Record<string, unknown>>) => void;
  timeout: ReturnType<typeof setTimeout> | null;
  /** Original caller cap includes parent admission and the existing Harness slot wait. */
  readonly admittedUnixMs: number;
  deadlineUnixMs: number;
  deadlineMonotonicMs: number;
  /** Pre-queue receiver and affinity, plus one non-retrying Workspace departure publication. */
  closeDeparture?: {
    readonly workspaceId: string;
    readonly threadId: string;
    readonly launchId: string;
    readonly harnessHandleId: string;
    readonly harnessBindingRef: string;
    readonly originPhysicalEpoch: string;
    readonly runtimeTargetId: string;
    readonly connectionGeneration: number | null;
    readonly expectedReferenceId: NativeThreadLogin['referenceId'];
    readonly observation?: WorkerGovernanceHarnessContinuityInput['loginDeparture'];
    completedAt?: string;
    settlement?: Promise<void>;
    failure?: Error;
    fence?: Promise<void>;
  };
  /** Existing public receipt producer; no prompt or extra durable state is retained here. */
  steer?: { readonly target: TaskSteerTarget; readonly control: TaskSteerControl };
  /** Positive Core idle binding owner; it does not authorize active or closing Turn cleanup. */
  coreIdleClose?: {
    readonly authority: NonNullable<ReturnType<typeof readNanoHostIdleCloseAuthority>>;
    readonly drain?: IdleSandboxCloseDrain;
    readonly memberHandoff?: true;
    readonly successorAttemptId?: string;
    prepared?: PreparedNanoHostHarnessOperation;
  };
  readonly preBind?: {
    readonly prepared: PreparedNanoHostHarnessOperation;
    readonly workspaceId: string;
    readonly assertCurrent: () => void;
    carried: boolean;
    contradicted: boolean;
  };
  /** Original native descriptors and raw carriage stay with this existing live waiter. */
  journal?: {
    readonly store: FsStore;
    readonly workspaceScope: Pick<WorkspaceDb, 'dataRoot' | 'workspaceId'>;
    parent: ExecutionJournalIntent;
    child?: ExecutionJournalIntent;
    prepared?: PreparedNanoHostHarnessOperation;
    reader?: ExecutionStepJournalReader;
    consume?: ExecutionJournalIntent;
    resultFingerprint?: string;
    consumerReceipt?: string;
    settlement?: Promise<void>;
  };
}

/** Keeps pending Harness history addressable without a Main reader across a private effect wait. */
function createScopedHarnessJournalReader(
  scope: Pick<WorkspaceDb, 'dataRoot' | 'workspaceId'>,
  owner: WorkOwner
): ExecutionStepJournalReader {
  return {
    async readExecution(ref) {
      const db = borrowAdmittedWorkspaceReadDb(scope.dataRoot, scope.workspaceId);
      return await createExecutionStepJournalReader(db, owner).readExecution(ref);
    },
    async readInvocation(ref) {
      const db = borrowAdmittedWorkspaceReadDb(scope.dataRoot, scope.workspaceId);
      return await createExecutionStepJournalReader(db, owner).readInvocation(ref);
    },
    async readEndedSteps(ref) {
      const db = borrowAdmittedWorkspaceReadDb(scope.dataRoot, scope.workspaceId);
      return await createExecutionStepJournalReader(db, owner).readEndedSteps(ref);
    },
    async readLinkedInspections(ref) {
      const db = borrowAdmittedWorkspaceReadDb(scope.dataRoot, scope.workspaceId);
      return await createExecutionStepJournalReader(db, owner).readLinkedInspections(ref);
    },
  };
}

/** Keeps an actual Login close failure from restoring physical admission during retirement. */
class NanoHostLoginDepartureIncompleteError extends Error {
  readonly reasonCode: unknown;

  constructor(failure: Error) {
    super('NanoHost Login close requires inspection.', { cause: failure });
    // Preserve an actual resident cleanup refusal; this class never creates that permission.
    this.reasonCode = 'reasonCode' in failure ? failure.reasonCode : undefined;
  }
}

/** The exact same-Epoch whole-Sandbox drain acknowledged before retiring its idle bindings. */
interface IdleSandboxCloseDrain {
  readonly target: NanoHostIdleSandboxAuthority['target'];
  readonly sandboxBindingRef: string;
  readonly claimedAt: string;
}

/** Pre-lease close owner reconstructed from one exact durable AgentSession binding. */
interface NanoHostHarnessHandleCloseOwner {
  readonly inspection: NanoHostHarnessContinuityInspection;
  readonly memberHandoff?: true;
  readonly successorAttemptId?: string;
  readonly drain?: IdleSandboxCloseDrain;
  readonly loginDeparture?: WorkerGovernanceHarnessContinuityInput['loginDeparture'];
  pending: PendingNanoHostHarnessOperation | null;
}

/** One compatible physical Sandbox and Harness retained across AgentSessions and Turns. */
interface NanoHostSharedHarness {
  /** Immutable operating declaration consumed by every session.open on this Harness. */
  readonly maxActiveTurns: number;
  readonly bindings: Map<
    string,
    {
      readonly bindingCompatibilityKey: string;
      readonly harnessHandleId: string;
      nativeHandleDigest: string | null;
      nextTurnSequence: number;
      runtimeCredentialValues: Record<string, string> | null;
    }
  >;
  readonly adapterId: string;
  readonly adapterVersion: string;
  readonly harnessBindingRef: string;
  readonly harnessCompatibilityKey: string;
  readonly harnessInstanceId: string;
  readonly sandbox: NanoHostSharedSandbox;
  /** One known native removal ACK, retained only through its current result window and this owner. */
  knownLoginClose?: {
    readonly operationId: string;
    readonly sequence: number;
    readonly workspaceId: string;
    readonly threadId: string;
    readonly launchId: string;
    readonly harnessHandleId: string;
  };
}

/** One compatible physical Sandbox and its single retained Integration bridge. */
interface NanoHostSharedSandbox {
  bridgeOpen: boolean;
  /** A credential-dependent run reserves this Sandbox for its own use only. */
  readonly oneShotCredentials: boolean;
  /** Original mount addresses and current carrier CAS keys. Unavailable after local proof is lost. */
  readonly credentialMounts?: Map<
    string,
    {
      readonly address: string;
      readonly initialReceiptHash: string;
      currentReceiptHash: string | null;
      holder: string | null;
      receiptId: string | null;
    }
  >;
  /** Comparison-only exposed generations. Never merged into a Worker environment or returned as supply. */
  providerComparisonValues: Record<string, string> | null;
  /** Live-instance deletion proof shared with sibling closeout; never restored or set on uncertainty. */
  writerCleanupProved: boolean;
  readonly maxActiveTurns: number;
  readonly imageDigest: string;
  readonly originPhysicalEpoch: string;
  readonly runtimeTargetId: string;
  readonly sandboxBindingRef: string;
  readonly sandboxId: string;
  readonly sandboxCompatibilityKey: string;
  readonly sandboxIntegrationBindingRef: string;
  readonly sandboxRuntimeId: string;
  workerStorageBinding: WorkerStorageBinding;
}

/** One incompatible resident Sandbox whose complete private occupancy is proved idle. */
interface NanoHostIdleSandboxEviction {
  readonly bindings: Array<
    NanoHostHarnessContinuityInspection & {
      readonly participantState: 'claimed' | 'closing' | null;
    }
  >;
  readonly bridgeOpen: boolean;
  readonly closeHarnessHandles: boolean;
  /** A settled exact local-close refusal requires wider cleanup rather than reuse or replay. */
  readonly closeCleanupRequired: boolean;
  readonly originPhysicalEpoch: string;
  readonly priorEpoch: boolean;
  readonly sandboxBindingRef: string;
  readonly sandboxCompatibilityKey: string;
  readonly sandboxId: string;
  readonly sandboxRuntimeId: string;
  readonly target: NanoHostIdleSandboxAuthority['target'];
  /** Exact retained resident owner for wider cleanup; never the incoming Turn. */
  readonly retirementOwner: WorkerBackendSessionRecord;
  /** The qualified replacement that proves an older-origin resident physically absent. */
  readonly qualification?: PriorEpochQualification;
}

/** Applied origin-Epoch closure that covers the resident's Create and precedes the observer. */

/** Original incoming admission coordinates for the first wider retirement intent. */
type IncomingRetirementClaim = NonNullable<
  Extract<ControlCoreJournalInput, { kind: 'idle-intent' }>['incomingRetirementClaim']
>;

/** Process-local proof that this attempt created a Sandbox before publishing its session. */
interface LivePartialSandboxMaterialization {
  readonly attachmentGeneration: number;
  readonly expectedRevision: number;
  readonly attemptId: string;
  readonly originPhysicalEpoch: string;
  readonly sandboxBindingRef: string;
  readonly sandboxId: string;
  readonly storageRef: string;
  deleteDispatched: boolean;
}

/**
 * Returns product guidance for a closed workspace-materialization refusal.
 *
 * @param operation Harness operation that produced the result.
 * @param disposition Harness result disposition.
 * @param reason Harness reason code.
 * @param startup Validated startup failure, when the refusal carried one.
 * @returns Guidance appended to the shared Turn error, or an empty string.
 */
function workspaceMaterializationRefusalExplanation(
  operation: string,
  disposition: string,
  reason: unknown,
  startup: WorkerStartupFailure | null
): string {
  if (
    (operation !== 'turn.start' && operation !== 'session.open') ||
    disposition !== 'refused' ||
    reason !== 'dependency_failed' ||
    startup?.stage !== 'workspace_materialization'
  ) {
    return '';
  }
  if (startup.reason === 'retained_baseline_conflict') {
    return ' The retained checkout and requested commit differ; choose a fresh work environment for the requested commit, or restore the source configuration to the retained checkout’s original commit before reusing it.';
  }
  if (startup.reason === 'git_fetch_commit_unavailable') {
    return ' The configured Git remote does not serve the requested commit; publish that commit or select one the remote serves, then start a new Task. The incomplete slot stays in place.';
  }
  if (startup.reason === 'git_fetch_http_refused') {
    return ` Repository access returned HTTP ${startup.explanation?.httpStatus}; the source of the refusal is not established. Ask an authorized operator to inspect sandbox network policy and upstream access separately, then start a new Task only after cleanup and storage admission allow it. The incomplete slot stays in place.`;
  }
  if (startup.reason === 'git_fetch_tls_failed') {
    return ' The worker could not trust the configured Git remote during fetch. Repair the sandbox trust bundle, then start a new Task. The incomplete slot stays in place.';
  }
  if (startup.reason === 'git_fetch_transport_failed') {
    return ' The worker could not complete the Git fetch transport. This covers a subprocess, timeout, or transport failure and is not proof that the remote lacks the commit. The incomplete slot stays in place.';
  }
  return '';
}

function isWorkerAcknowledgementUnavailable(error: unknown): boolean {
  return (
    error instanceof WorkerControlGatewayError &&
    error.code === 'worker_observation_storage_unavailable' &&
    error.status === 503
  );
}

/** Preserves the original grant's cutoff and checks its exact material at first file carriage. */
export function prepareRuntimeFileCarriage(
  coreDb: CoreDb,
  environmentPackage: AgentEnvironmentPackage,
  binding: WorkerCredentialFileBinding,
  recheckAuthority: () => Promise<void>
) {
  const declaration = environmentPackage.credentials.declarations.find(
    (item) => item.id === binding.declarationId
  );
  if (declaration?.visibility !== 'runtime-file' || declaration.targetPath !== binding.target.path)
    throw new Error('Credential carriage contradicts its admitted declaration.');
  const { referenceId, version } = binding.material;
  const readGrant = () => {
    const { grant, reference } = assertCurrentWorkerCredentialAuthority(
      coreDb,
      environmentPackage,
      () => new Date(Date.now()).toISOString(),
      declaration
    );
    if (
      grant.grantId !== declaration.vaultGrantId ||
      reference.referenceId !== referenceId ||
      reference.currentVersion !== version
    )
      throw new Error('Credential carriage material generation changed.');
    return grant;
  };
  const expiry = readGrant().expiresAt;
  return {
    deadlineUnixMs: expiry === null ? undefined : Date.parse(expiry),
    async beforeDelivery() {
      await recheckAuthority();
      return () => {
        readGrant();
      };
    },
  };
}

/** NanoHost-backed effect boundary used by the sole production turn executor. */
class NanoHostWorkerGovernanceBackend implements WorkerGovernanceBackend {
  /** Configured identity is shared by admission, effects and observations; deployment placement adds no target. */
  public readonly id = 'nanohost';
  private workspaceCollectionPublisher:
    | ((
        environmentPackage: AgentEnvironmentPackage,
        records: readonly WorkerGovernanceWorkspaceChangeRecord[]
      ) => Promise<void>)
    | null = null;
  /** Binds the existing executor's durable Workspace Sync Review publisher for release captures. */
  public setWorkspaceCollectionPublisher(
    publisher: (
      environmentPackage: AgentEnvironmentPackage,
      records: readonly WorkerGovernanceWorkspaceChangeRecord[]
    ) => Promise<void>
  ): void {
    this.workspaceCollectionPublisher = publisher;
  }
  private readonly harnessHandleCloseOwners = new Map<string, NanoHostHarnessHandleCloseOwner>();
  private readonly cleanupRecoveryResults = new Map<
    string,
    Promise<{ readonly kind: 'bridge.close' | 'sandbox.delete'; readonly result: unknown }>
  >();
  /** Borrows only the live claim's dispatch right during the existing idle-owner join. */
  private readonly liveClaimedCleanup = new Map<
    string,
    {
      readonly carriage: NanoHostCleanupCarriage;
      readonly captureObservers: Map<string, ReturnType<typeof observeWorkspaceCaptureWrites>>;
    }
  >();
  /** Live attempts that failed before Sandbox creation, with any storage reservation rolled back. */
  private readonly failedPreSandboxPreparations = new Set<string>();
  /** Created Sandboxes whose in-memory session was never published in this process. */
  private readonly livePartialMaterializations = new Map<
    string,
    LivePartialSandboxMaterialization
  >();
  private readonly sessions = new Map<string, NanoHostBackendTurnSession>();
  /** First delivery consumes this live owner even when queueing or its acknowledgement fails. */
  private readonly initialSubmitOwners = new WeakSet<NanoHostBackendTurnSession>();
  private readonly sharedSandboxes = new Map<string, NanoHostSharedSandbox>();
  private readonly sharedHarnesses = new Map<string, NanoHostSharedHarness>();
  /** Serializes live producers onto each Harness's single durable command cell; never replays effects. */
  private readonly harnessOperationSettlements = new Map<string, Promise<void>>();

  /**
   * Creates the NanoHost backend over the composition root's one session dispatcher.
   *
   * @param coreDb Durable Core database and lineage source.
   * @param recordNativeHandleDigest Existing Core recorder for proof on an eviction victim.
   * @param idleCleanup Non-awaiting commit wake and selected completion join, never physical authority.
   * @param sessionDispatch Optional dispatcher; production composition always supplies it.
   * @param workerControlGateway Optional existing semantic worker-control owner.
   * @param collectionVaultBackend Existing Vault owner for private release snapshots.
   * @param readRuntimeConfig Current authored Sandbox capacity configuration.
   * @param sharedStore Existing AgentSession authority for already-completed proof handoff.
   * @param fileAdmission Shared existing file reserve for retained capture metadata.
   */
  public constructor(
    private readonly coreDb: CoreDb,
    private readonly recordNativeHandleDigest: (
      launchId: string,
      digest: string,
      retainedStorage: { storageRef: string; workSlotRef: string; attachmentGeneration: number },
      packageSnapshotId: string
    ) => void | Promise<void>,
    private readonly idleCleanup: {
      readonly onCommit: () => void;
      readonly join: (identity: WorkerGovernanceBackendSessionIdentity) => Promise<void>;
      readonly inspect: (
        identity: WorkerGovernanceBackendSessionIdentity
      ) => ReturnType<ExecutionReconciler['inspectIdleCleanup']>;
    },
    private readonly sessionDispatch?: NanoHostSessionDispatch,
    private readonly workerControlGateway?: WorkerControlGateway,
    private readonly collectionVaultBackend?: () => VaultBackend,
    private readonly readRuntimeConfig?: () => PublicNetworkConfiguration,
    private readonly sharedStore?: FsStore,
    private readonly fileAdmission?: FileStorageAdmission,
    private readonly releaseIdentity?: ReleaseBuildIdentity,
    private readonly readProviderAccessShape?: WorkerProviderAccessShapeReader,
    private readonly nanoHostOwner?: StorageResult<'nanohost', NanoHostLifecycleOwner>,
    private readonly admittedHarnessTurn?: AdmittedNanoHostHarnessTurnLifecycle,
    private readonly writeStorageAttachment?: WriteNanoHostStorageAttachment,
    private readonly admittedIdleSandbox?: AdmittedNanoHostIdleSandbox,
    private readonly isRestartHeld?: (attemptId: string) => boolean,
    private readonly readWithWorkspaceMembership?: NonNullable<
      CreateConfiguredTurnExecutorOptions['nanoHostRecovery']
    >['readWithWorkspaceMembership']
  ) {}

  private unavailableNanoHostRuntime(): never {
    throw new OperationError(
      'operation_storage_unavailable',
      'NanoHost runtime storage is unavailable.',
      503
    );
  }

  private harnessWriter(): CoreDb | NanoHostLifecycleOwner {
    const owner = this.nanoHostOwner;
    if (!owner) return this.coreDb;
    return owner.state === 'ready' ? owner.value : this.unavailableNanoHostRuntime();
  }

  private harnessTurnLifecycle(): AdmittedNanoHostHarnessTurnLifecycle | undefined {
    if (!this.nanoHostOwner) return undefined;
    if (this.nanoHostOwner.state !== 'ready' || !this.admittedHarnessTurn)
      this.unavailableNanoHostRuntime();
    return this.admittedHarnessTurn;
  }

  /** Posts a storage release or fence through the admitted owner; a root without one keeps Core. */
  private storageTransitionWriter(): WriteNanoHostStorageTransition | undefined {
    const owner = this.nanoHostOwner;
    if (!owner) return undefined;
    return owner.state === 'ready'
      ? owner.value.workerStorageBinding
      : this.unavailableNanoHostRuntime();
  }

  private idleSandboxLifecycle(): AdmittedNanoHostIdleSandbox | undefined {
    if (!this.nanoHostOwner) return undefined;
    if (this.nanoHostOwner.state !== 'ready' || !this.admittedIdleSandbox)
      this.unavailableNanoHostRuntime();
    return this.admittedIdleSandbox;
  }

  /** Runs native observations against the acknowledged owner generation during split serving. */
  private readNanoHost<Value>(read: (owner: Pick<CoreDb, 'sqlite'>) => Value): Value {
    const owner = this.nanoHostOwner;
    if (owner?.state === 'unavailable') this.unavailableNanoHostRuntime();
    return requireNanoHostObservation(this.coreDb, (sqlite) => read({ sqlite }), owner?.value.read);
  }

  private readIdleCloseAuthority(input: Parameters<typeof readNanoHostIdleCloseAuthority>[1]) {
    if (!this.nanoHostOwner) return readNanoHostIdleCloseAuthority(this.coreDb, input);
    return this.readNanoHost((owner) => readNanoHostIdleCloseAuthority(this.coreDb, input, owner));
  }

  private readAcceptedFinal(lineage: Parameters<typeof getWorkerControlAcceptedFinalStatus>[1]) {
    return this.readNanoHost((owner) => getWorkerControlAcceptedFinalStatus(owner, lineage));
  }

  private prepareHarnessOperation(input: Parameters<typeof prepareNanoHostHarnessOperation>[1]) {
    return this.readNanoHost((owner) => prepareNanoHostHarnessOperation(this.coreDb, input, owner));
  }

  private readSubmittedAttempt(attemptId: string) {
    if (!this.nanoHostOwner) return requireNanoHostExecutionAttempt(this.coreDb, attemptId);
    const original = readRetainedNanoHostSubmission(this.coreDb, attemptId);
    if (!original) return this.unavailableNanoHostRuntime();
    return this.readNanoHost(
      ({ sqlite }) => readNanoHostRecoveryLease(sqlite, original.lease).attempt
    );
  }

  private resolveLiveWorkerBinding(
    input: Parameters<typeof resolveAdmittedNanoHostWorkerBinding>[2]
  ) {
    if (!this.nanoHostOwner) return resolveNanoHostAttemptTokenBinding(this.coreDb, input);
    return this.readNanoHost(({ sqlite }) =>
      resolveAdmittedNanoHostWorkerBinding(this.coreDb, sqlite, input)
    );
  }

  private workerStorageAudienceAuthorizer(environmentPackage: AgentEnvironmentPackagePreview) {
    return currentWorkerStorageAudienceAuthorizer(
      this.coreDb,
      environmentPackage,
      this.readRuntimeConfig,
      this.sharedStore ?? new FsStore({ dataRoot: this.coreDb.dataRoot }),
      this.nanoHostOwner ? (input) => this.resolveLiveWorkerBinding(input) : undefined
    );
  }

  /** Captures the original materialization placement for the Native attachment post. */
  private storageAttachmentAdmission(
    identity: WorkerGovernanceBackendSessionIdentity,
    attemptId: string,
    physicalEpoch: string,
    authorizeContributor: AdmittedWorkerStorageAttachment['authorizeContributor']
  ): AdmittedWorkerStorageAttachment | undefined {
    if (!this.nanoHostOwner) return undefined;
    const owner = this.nanoHostOwner;
    const write = this.writeStorageAttachment;
    if (owner.state !== 'ready' || !write) return this.unavailableNanoHostRuntime();
    const target = this.readNanoHost((reader) =>
      getNanoHostRuntimeTarget(reader, requireNanoHostRuntimeTargetId(identity))
    );
    if (
      !target?.ready ||
      target.deploymentId !== identity.deploymentId ||
      target.physicalEpoch !== physicalEpoch
    )
      return this.unavailableNanoHostRuntime();
    const original = requireSchedulerExecutionAttempt(this.coreDb, attemptId);
    const incarnationId = nanoHostIncarnationIdFromBackendSessionId(identity.backendSessionId);
    return {
      attemptId,
      reservation: { incarnationId, sandboxId: incarnationId },
      target,
      write,
      read: owner.value.read,
      authorizeContributor,
      isCurrentAttempt: () => {
        const current = requireSchedulerExecutionAttempt(this.coreDb, attemptId);
        return (
          current.phase === 'open' &&
          current.backendId === this.id &&
          current.deadline === null &&
          current.bindingRef !== null &&
          current.bindingRef === original.bindingRef &&
          current.inputRef === identity.packageSnapshotId &&
          current.launchId === identity.launchId
        );
      },
    };
  }

  /** Reads the authored aggregate bound; invalid current configuration fails closed. */
  private configuredActiveTurnCapacity(): number {
    const capacity =
      this.readRuntimeConfig?.().openKitConfig.nanohost?.maxActiveTurnsPerSandbox ??
      HARNESS_DEFAULT_MAX_ACTIVE_TURNS;
    if (!Number.isSafeInteger(capacity) || capacity < 1)
      throw new Error('NanoHost active-Turn capacity is invalid.');
    return capacity;
  }

  /** Projects only one usable local Sandbox and a comparable pinned Harness bound. */
  public readResidentTurnLimit(): number | null {
    if (this.sharedSandboxes.size !== 1 || this.livePartialMaterializations.size > 0) return null;
    const sandbox = this.sharedSandboxes.values().next().value;
    if (!sandbox?.bridgeOpen || sandbox.writerCleanupProved) return null;
    const harnesses = [...this.sharedHarnesses.values()].filter(
      (entry) => entry.sandbox === sandbox
    );
    if (harnesses.length !== 1) return null;
    // rc2 admits one physical participant; the retained capability formats still allow N.
    return Math.min(1, sandbox.maxActiveTurns, harnesses[0]!.maxActiveTurns);
  }

  /** Binds dispatched tokens and supplies a synchronous check that keeps the original allowance. */
  public async acceptHarnessCommand(
    command: NanoHostHarnessCommand,
    signal?: AbortSignal,
    setLaunchCheck?: (check: (adoptionContradicted?: boolean) => void, workspaceId?: string) => void
  ): Promise<NanoHostHarnessCommand | null> {
    const bindingId = command.body.harnessHandleId;
    const session = [...this.sessions.values()].find(
      (candidate) =>
        candidate.harnessInstanceId === command.harnessInstanceId &&
        candidate.pendingHarnessOperation?.operation === command.operation &&
        candidate.pendingHarnessOperation.sequence === command.sequence &&
        (typeof bindingId !== 'string' || candidate.harnessHandleId === bindingId)
    );
    const closeOwner =
      !session && typeof bindingId === 'string'
        ? this.harnessHandleCloseOwners.get(bindingId)
        : undefined;
    const pending = session?.pendingHarnessOperation ?? closeOwner?.pending;
    if (
      !pending ||
      pending.sequence !== command.sequence ||
      pending.operation !== command.operation ||
      (pending.operationId !== null && pending.operationId !== command.operationId)
    ) {
      throw new Error('NanoHost dispatched operation does not match its live producer.');
    }
    const sharedHarness =
      session?.sharedHarness ??
      [...this.sharedHarnesses.values()].find(
        (harness) => harness.harnessInstanceId === command.harnessInstanceId
      );
    if (pending.preBind) {
      const preBind = pending.preBind;
      const { prepared, assertCurrent, workspaceId } = preBind;
      if (!isDeepStrictEqual(prepared.command, command))
        throw new Error('NanoHost pre-bind inspection conflicts with its original command.');
      pending.operationId = command.operationId;
      if (setLaunchCheck) {
        setLaunchCheck((adoptionContradicted) => {
          assertCurrent();
          // A failed native write after this handoff may have reached the original member.
          preBind.carried = true;
          preBind.contradicted ||= adoptionContradicted === true;
        }, workspaceId);
      } else {
        try {
          if (this.readWithWorkspaceMembership)
            await this.readWithWorkspaceMembership(workspaceId, assertCurrent);
          else assertCurrent();
        } catch (error) {
          this.failHarnessDelivery(command, error);
          return null;
        }
      }
      return command;
    }
    const idleClose = pending.coreIdleClose;
    if (idleClose) {
      const prepared = idleClose.prepared;
      if (
        command.operation !== 'session.close' ||
        !prepared ||
        !isDeepStrictEqual(prepared.command, command) ||
        !session
      )
        throw new Error('NanoHost idle close command conflicts with its exact Core producer.');
      pending.operationId = command.operationId;
      const requireIdleClose = () => {
        if (idleClose.drain) this.requireIdleSandboxCloseDrain(session, idleClose.drain);
        if (
          idleClose.memberHandoff &&
          !this.readNanoHost((owner) =>
            readWarmClosingParticipant(owner, session.harnessInstanceId, prepared.command.body)
          )
        )
          throw new Error('NanoHost member close no longer matches the sealed original.');
        // B09 eligibility can lapse after the Native member seal; a lapse drains A.
        if (idleClose.memberHandoff && idleClose.successorAttemptId) {
          assertCurrentSchedulerRetirementSelection(this.coreDb, {
            attemptId: idleClose.successorAttemptId,
            stage: 'seal',
            warmHandoff: true,
          });
        }
        if (idleClose.memberHandoff && pending.closeDeparture?.expectedReferenceId)
          throw new Error('NanoHost credential exposure requires physical retirement (M7).');
        const currentReceipt = this.readIdleCloseAuthority({
          harnessInstanceId: command.harnessInstanceId,
          harnessBindingRef: session.harnessBindingRef,
          launchId: session.environmentPackage.scope.launchId,
          harnessHandleId: session.harnessHandleId,
        });
        const dispatched = this.readNanoHost(({ sqlite }) =>
          sqlite
            .prepare(`SELECT schema_version AS schemaVersion FROM harness_instance_records
            WHERE harness_instance_id = ? AND harness_binding_ref = ? AND operation = 'session.close'
              AND operation_state = 'dispatched' AND operation_id = ? AND operation_sequence = ?`)
            .get(
              command.harnessInstanceId,
              session.harnessBindingRef,
              command.operationId,
              command.sequence
            )
        );
        if (
          !dispatched ||
          !isDeepStrictEqual(currentReceipt, idleClose.authority) ||
          session.pendingHarnessOperation !== pending ||
          this.sessions.get(session.environmentPackage.snapshotId) !== session ||
          Date.now() < pending.admittedUnixMs ||
          Date.now() >= pending.deadlineUnixMs ||
          performance.now() >= pending.deadlineMonotonicMs
        )
          throw new Error(
            'NanoHost idle close Core binding or original cleanup allowance is unavailable.'
          );
        readRetainedV1(dispatched, () => dispatched);
      };
      // The Native member seal checked B09 eligibility; the storage worker reruns the capture gate.
      await this.verifyCaptureAtGate({
        attemptId: session.attemptId,
        requiredBoundary: 'successor',
        ...(idleClose.memberHandoff && idleClose.successorAttemptId
          ? { successorAttemptId: idleClose.successorAttemptId }
          : {}),
      });
      signal?.throwIfAborted();
      requireIdleClose();
      if (idleClose.memberHandoff) setLaunchCheck?.(requireIdleClose);
      if (
        sharedHarness?.knownLoginClose &&
        (sharedHarness.knownLoginClose.operationId !== command.operationId ||
          sharedHarness.knownLoginClose.sequence !== command.sequence)
      )
        delete sharedHarness.knownLoginClose;
      return { ...command, body: prepared.wireBody };
    }
    const journal = pending.journal;
    if (!journal?.child || !journal.prepared)
      throw new Error('NanoHost dispatched operation has no exact admitted native child.');
    const runtimeEnvironment = session?.runtimeCredentialValues
      ? nanoHostProcessEnvironment(session.runtimeCredentialValues)
      : undefined;
    const carriedSteer =
      command.operation === 'turn.steer' && typeof command.body.input === 'string'
        ? command.body.input
        : undefined;
    if (
      carriedSteer !== undefined &&
      createHash('sha256').update(carriedSteer).digest('hex') !== pending.steer?.target.inputDigest
    )
      throw new Error('Repeated steer carriage conflicts with its admitted input digest.');
    const expectedWire = {
      ...journal.prepared.command,
      body:
        carriedSteer !== undefined
          ? { ...journal.prepared.wireBody, input: carriedSteer }
          : command.operation === 'session.open' &&
              runtimeEnvironment &&
              Object.keys(runtimeEnvironment).length > 0
            ? { ...journal.prepared.wireBody, runtimeEnvironment }
            : journal.prepared.wireBody,
    };
    if (
      !isDeepStrictEqual(journal.prepared.command, command) &&
      !isDeepStrictEqual(expectedWire, command)
    )
      throw new Error('NanoHost dispatched command conflicts with its exact prepared carriage.');
    // Core has already committed its redacted dispatch. Retain that fact even if proof fails.
    pending.operationId = command.operationId;
    if (
      sharedHarness?.knownLoginClose &&
      (sharedHarness.knownLoginClose.operationId !== command.operationId ||
        sharedHarness.knownLoginClose.sequence !== command.sequence)
    )
      delete sharedHarness.knownLoginClose;
    if (pending.steer) {
      try {
        await pending.steer.control.recheck();
      } catch (error) {
        if (!session) throw error;
        return await this.refuseUnsentSteer(
          command,
          session,
          pending,
          error,
          carriedSteer === undefined
        );
      }
    }
    const started = performance.now();
    const invocation = await journal.store.writeWorkspaceExecutionJournalIntent(
      journal.workspaceScope.workspaceId,
      journal.child
    );
    const { child, prepared } = journal;
    const requireCurrentInvocation = () => {
      const remaining = Math.min(
        invocation.remainingMs - (performance.now() - started),
        pending.deadlineUnixMs - Date.now(),
        pending.deadlineMonotonicMs - performance.now()
      );
      if (
        !Number.isFinite(remaining) ||
        remaining <= 0 ||
        Date.now() < pending.admittedUnixMs ||
        (session?.pendingHarnessOperation !== pending && closeOwner?.pending !== pending) ||
        (session
          ? this.sessions.get(session.environmentPackage.snapshotId) !== session
          : typeof bindingId !== 'string' ||
            this.harnessHandleCloseOwners.get(bindingId) !== closeOwner)
      ) {
        throw new Error(
          'NanoHost original native invocation allowance or current producer is unavailable.'
        );
      }
    };
    const mayLaunch = command.operation === 'turn.start' || command.operation === 'session.open';
    const requireCurrentCommand = () => {
      requireCurrentInvocation();
      if (session?.runAdmission && (mayLaunch || pending.requiresTurnAdmission)) {
        const { original, assertRunning } = session.runAdmission;
        const proof = this.readNanoHost(({ sqlite }) => readSandboxTurnAdmission(sqlite, original));
        if (!proof) throw new Error('Harness carriage lost its original participant run.');
        assertRunning(proof.participantId);
      }
      if (session && mayLaunch) {
        this.requireRc2ParticipantAdmission(session, true, prepared.command);
        this.workspaceCollectionIdentity(session, 'baseline');
        const { environmentPackage } = session;
        assertCurrentWorkerCredentialAuthority(this.coreDb, environmentPackage);
        assertCurrentSchedulerRetirementSelection(this.coreDb, {
          attemptId: session.attemptId,
          stage: 'carriage',
          expectedPackageSnapshotId: environmentPackage.snapshotId,
          whenPresent: true,
        });
        for (const declaration of environmentPackage.credentials.declarations) {
          if (declaration.visibility !== 'runtime-env' && declaration.visibility !== 'runtime-file')
            continue;
          const carried = session.runtimeCheckVersions?.findLast(
            (item) =>
              item.grantId === declaration.vaultGrantId &&
              (declaration.visibility === 'runtime-env'
                ? item.targetEnvVarName === declaration.targetEnvVarName
                : item.targetPath === declaration.targetPath)
          );
          const { reference } = assertCurrentWorkerCredentialAuthority(
            this.coreDb,
            environmentPackage,
            () => new Date().toISOString(),
            declaration
          );
          if (
            carried?.vaultReferenceId !== reference.referenceId ||
            carried.materialVersion !== reference.currentVersion
          )
            throw new Error('NanoHost launch credential material changed before carriage.');
        }
        for (const binding of session.providerBindings)
          this.assertProviderBindingAuthority(environmentPackage, binding);
        const attempt = requireSchedulerExecutionAttempt(this.coreDb, session.attemptId);
        if (
          session.turnStopSettlement !== null ||
          attempt.phase !== 'open' ||
          attempt.bindingRef !== session.sharedHarness.sandbox.sandboxBindingRef ||
          (attempt.deadline !== null && !(Date.parse(attempt.deadline) > Date.now()))
        )
          throw new Error('NanoHost dispatched execution no longer has its live attempt.');
        if (command.operation === 'turn.start') {
          const native = this.readSubmittedAttempt(session.attemptId);
          if (
            native.workerControlTokenHash !== prepared.command.body.workerControlTokenHash ||
            native.workerInferenceTokenHash !== prepared.command.body.inferenceTokenHash ||
            native.workerCapabilityTokenHash !== prepared.command.body.capabilityTokenHash ||
            native.recoveryState !== null ||
            native.heartbeatDeadline <= new Date().toISOString()
          )
            throw new Error(
              'NanoHost dispatched Turn credential binding changed during native proof.'
            );
        }
      }
      const currentBinding = this.readNanoHost(({ sqlite }) =>
        drizzle(
          sqlite
        ).get(sql`SELECT h.schema_version AS schemaVersion, b.schema_version AS bindingSchemaVersion,
          h.lifecycle_state AS harnessState,
          h.drain_state AS harnessDrain, s.lifecycle_state AS sandboxState,
          s.health_state AS sandboxHealth, s.drain_state AS sandboxDrain, s.cleanup_state AS sandboxCleanup
          FROM harness_instance_records h JOIN harness_handles b
            ON b.harness_instance_id = h.harness_instance_id
          JOIN sandbox_runtime_records s ON s.sandbox_runtime_id = h.sandbox_runtime_id
          WHERE h.harness_instance_id = ${command.harnessInstanceId} AND h.harness_binding_ref = ${child.carriage.bindingRef} AND h.operation_id = ${command.operationId} AND h.operation_sequence = ${command.sequence}
            AND h.operation_state = 'dispatched' AND b.harness_handle_id = ${prepared.command.body.harnessHandleId}
            AND b.launch_id = ${prepared.command.body.launchId}`)
      ) as
        | {
            schemaVersion: unknown;
            bindingSchemaVersion: unknown;
            harnessState: string;
            harnessDrain: string;
            sandboxState: string;
            sandboxHealth: string;
            sandboxDrain: string;
            sandboxCleanup: string;
          }
        | undefined;
      if (!currentBinding) throw new Error('NanoHost command binding changed during native proof.');
      readRetainedV1(currentBinding, () => currentBinding);
      readRetainedV1({ schemaVersion: currentBinding.bindingSchemaVersion }, () => currentBinding);
      if (
        (command.operation === 'session.open' || command.operation === 'turn.start') &&
        (currentBinding.harnessState !== 'open' ||
          currentBinding.harnessDrain !== 'accepting' ||
          currentBinding.sandboxState !== 'open' ||
          currentBinding.sandboxHealth !== 'ready' ||
          currentBinding.sandboxDrain !== 'accepting' ||
          currentBinding.sandboxCleanup !== 'clean')
      )
        throw new Error('NanoHost dispatched execution no longer has current resident admission.');
    };
    signal?.throwIfAborted();
    requireCurrentCommand();
    if (mayLaunch || pending.requiresTurnAdmission) setLaunchCheck?.(requireCurrentCommand);
    command = { ...command, body: journal.prepared.wireBody };
    if (command.operation === 'session.open' && session?.runtimeCredentialValues === null) {
      throw new Error('NanoHost AgentSession credential material is unavailable.');
    }
    if (command.operation === 'turn.start') {
      if (!session) {
        throw new Error('NanoHost dispatched Turn has no live producer session.');
      }
      try {
        const attemptId = command.body.leaseId;
        const workerControlToken = command.body.workerControlToken;
        const workerInferenceToken = command.body.inferenceToken;
        const workerCapabilityToken = command.body.capabilityToken;
        if (
          attemptId !== session.attemptId ||
          typeof workerControlToken !== 'string' ||
          typeof workerInferenceToken !== 'string' ||
          typeof workerCapabilityToken !== 'string'
        ) {
          throw new Error('NanoHost dispatched Turn does not match its live producer.');
        }
        if (!this.workerControlGateway) {
          throw new Error('NanoHost dispatched Turn requires the worker-control gateway.');
        }
        const lease = this.coreDb.sqlite
          .prepare(
            'SELECT binding_ref AS sandboxBindingRef FROM scheduler_execution_attempts WHERE attempt_id = ?'
          )
          .get(session.attemptId) as { readonly sandboxBindingRef: string } | undefined;
        if (!lease) {
          throw new Error('NanoHost dispatched Turn lease binding is unavailable.');
        }
        const tokens: [string, string, string] = [
          workerControlToken,
          workerInferenceToken,
          workerCapabilityToken,
        ];
        if (session.liveRouteTokens !== null && !isDeepStrictEqual(session.liveRouteTokens, tokens))
          throw new Error('NanoHost repeated delivery conflicts with live route-token binding.');
        if (session.liveRouteTokens === null) {
          this.workerControlGateway.registerSession(session.environmentPackage, {
            sandboxBindingRef: lease.sandboxBindingRef,
            workerCapabilityToken,
            workerControlToken,
            workerInferenceToken,
          });
          session.liveRouteTokens = tokens;
        }
      } catch (error) {
        if (pending.timeout) clearTimeout(pending.timeout);
        session.pendingHarnessOperation = null;
        let dispatchError = new Error('NanoHost Harness Turn dispatch binding failed.', {
          cause: error,
        });
        try {
          await markNanoHostHarnessOperationUnknown(this.harnessWriter(), {
            harnessBindingRef: session.harnessBindingRef,
            operationId: command.operationId,
            timestamp: new Date().toISOString(),
          });
        } catch (cleanupError) {
          dispatchError = new Error('NanoHost Harness Turn dispatch cleanup failed.', {
            cause: cleanupError,
          });
        }
        pending.reject(dispatchError);
        throw dispatchError;
      }
    }
    const harnessBindingRef =
      session?.harnessBindingRef ?? closeOwner?.inspection.harnessBindingRef;
    if (!harnessBindingRef) {
      throw new Error('NanoHost dispatched operation has no exact Harness binding.');
    }
    pending.operationId = command.operationId;
    if (command.operation === 'turn.steer') {
      if (!session || !pending.steer)
        throw new Error('Steer dispatch has no exact live public producer.');
      try {
        await pending.steer.control.recheck();
        signal?.throwIfAborted();
        requireCurrentInvocation();
        const attempt = this.readSubmittedAttempt(session.attemptId);
        if (
          session.turnStopSettlement ||
          attempt.phase !== 'open' ||
          attempt.recoveryState !== null
        )
          throw new OperationError(
            'steer_target_stale',
            'The original Task stopped before steer dispatch.',
            409
          );
        assertCurrentWorkerCredentialAuthority(this.coreDb, session.environmentPackage);
        const target = pending.steer.target;
        const item = journal.store.readThreadTimelineSnapshot(
          target.workspaceId,
          target.threadId,
          (snapshot) =>
            snapshot.position(target.inputItemId)?.turnId === target.turnId
              ? snapshot.item(target.inputItemId)
              : null
        );
        if (
          !item ||
          item.type !== 'user-message' ||
          item.turnId !== target.turnId ||
          item.actor.kind !== 'user' ||
          createHash('sha256').update(item.text).digest('hex') !== target.inputDigest
        )
          throw new OperationError(
            'steer_target_stale',
            'The original steer input is unavailable.',
            409
          );
        return { ...command, body: { ...command.body, input: item.text } };
      } catch (error) {
        if (isWorkerAcknowledgementUnavailable(error)) throw error;
        return await this.refuseUnsentSteer(
          command,
          session,
          pending,
          error,
          carriedSteer === undefined
        );
      }
    }
    if (command.operation === 'session.open' && session) {
      const runtimeEnvironment = nanoHostProcessEnvironment(session.runtimeCredentialValues!);
      return Object.keys(runtimeEnvironment).length === 0
        ? command
        : { ...command, body: { ...command.body, runtimeEnvironment } };
    }
    return command;
  }

  /** Settles a known unsent refusal through the existing result and consumption owners; earlier carriage stays unknown. */
  private async refuseUnsentSteer(
    command: NanoHostHarnessCommand,
    session: NanoHostBackendTurnSession,
    pending: PendingNanoHostHarnessOperation,
    error: unknown,
    unsent: boolean
  ): Promise<null> {
    const result: NanoHostHarnessResult = {
      schemaVersion: 2,
      harnessInstanceId: command.harnessInstanceId,
      operationId: command.operationId,
      sequence: command.sequence,
      disposition: unsent ? 'refused' : 'unknown',
      body: { reasonCode: unsent ? 'stale' : 'outcome_unknown' },
    };
    await settleNanoHostHarnessOperation(
      this.coreDb,
      {
        result,
        sandboxIntegrationBindingRef: session.sharedHarness.sandbox.sandboxIntegrationBindingRef,
        timestamp: new Date().toISOString(),
      },
      this.harnessTurnLifecycle()
    );
    if (unsent) await pending.steer!.control.complete(taskSteerRefusal(error));
    await this.acceptHarnessResult(result);
    return null;
  }

  /** Releases an exact durably fenced delivery into ordinary failure cleanup, never replay. */
  public failHarnessDelivery(
    command: Pick<NanoHostHarnessCommand, 'harnessInstanceId' | 'operationId'>,
    failure?: unknown
  ): void {
    const session = [...this.sessions.values()].find(
      (candidate) =>
        candidate.harnessInstanceId === command.harnessInstanceId &&
        candidate.pendingHarnessOperation?.operationId === command.operationId
    );
    const closeOwner = !session
      ? [...this.harnessHandleCloseOwners.values()].find(
          (candidate) =>
            candidate.inspection.harnessInstanceId === command.harnessInstanceId &&
            candidate.pending?.operationId === command.operationId
        )
      : undefined;
    const pending = session?.pendingHarnessOperation ?? closeOwner?.pending;
    if (!pending) return;
    if (pending.preBind && closeOwner) {
      const { prepared, carried } = pending.preBind;
      const timestamp = new Date().toISOString();
      const transition = carried
        ? markNanoHostHarnessOperationUnknown(this.harnessWriter(), {
            harnessBindingRef: closeOwner.inspection.harnessBindingRef,
            operationId: prepared.command.operationId,
            timestamp,
          })
        : expireNanoHostHarnessQueuedOperation(this.harnessWriter(), {
            harnessBindingRef: closeOwner.inspection.harnessBindingRef,
            timestamp,
            expectedInspection: {
              operationId: prepared.command.operationId,
              sequence: prepared.command.sequence,
            },
          });
      void transition.then(
        () => pending.reject(new NanoHostCleanupFencePendingError()),
        (error: unknown) =>
          pending.reject(error instanceof Error ? error : new NanoHostCleanupFencePendingError())
      );
      return;
    }
    if (
      pending.closeDeparture?.expectedReferenceId !== undefined &&
      pending.closeDeparture.expectedReferenceId !== null
    ) {
      // The result waiter retains the slot until its existing physical admission fence settles.
      pending.reject(
        new Error('NanoHost Login close delivery requires inspection.', { cause: failure })
      );
      return;
    }
    if (pending.timeout) clearTimeout(pending.timeout);
    if (session?.pendingHarnessOperation === pending) session.pendingHarnessOperation = null;
    if (closeOwner?.pending === pending) {
      closeOwner.pending = null;
      if (this.harnessHandleCloseOwners.get(closeOwner.inspection.harnessHandleId) === closeOwner)
        this.harnessHandleCloseOwners.delete(closeOwner.inspection.harnessHandleId);
    }
    pending.reject(
      new Error(`NanoHost Harness ${pending.operation} delivery incomplete: outcome unknown.`, {
        cause: failure,
      })
    );
  }

  /** Acknowledges actual native consumption before resolving the live producer or slot. */
  public async acceptHarnessResult(
    result: NanoHostHarnessResult,
    settlement?: NanoHostHarnessResultSettlement
  ): Promise<void> {
    const session = [...this.sessions.values()].find(
      (candidate) =>
        candidate.harnessInstanceId === result.harnessInstanceId &&
        candidate.pendingHarnessOperation?.operationId === result.operationId
    );
    const closeOwner = !session
      ? [...this.harnessHandleCloseOwners.values()].find(
          (candidate) =>
            candidate.inspection.harnessInstanceId === result.harnessInstanceId &&
            candidate.pending?.operationId === result.operationId
        )
      : undefined;
    const pending = session?.pendingHarnessOperation ?? closeOwner?.pending;
    const sharedHarness =
      session?.sharedHarness ??
      [...this.sharedHarnesses.values()].find(
        (harness) => harness.harnessInstanceId === result.harnessInstanceId
      );
    if (!pending) {
      const consumed = this.readNanoHost((owner) =>
        readConsumedNanoHostHarnessResult(this.coreDb, result, owner)
      );
      const known = sharedHarness?.knownLoginClose;
      if (
        !consumed &&
        sharedHarness &&
        known?.operationId === result.operationId &&
        known.sequence === result.sequence
      )
        delete sharedHarness.knownLoginClose;
      if (consumed) {
        if (!consumed.operations.includes('session.close')) return;
        // Validate every replay against the retained normalized result before using the one warm ACK.
        // A queued successor may retain this prior result while replacing the original command.
        if (
          known &&
          known.operationId === result.operationId &&
          known.sequence === result.sequence &&
          consumed.receiver?.workspaceId === known.workspaceId &&
          consumed.receiver.threadId === known.threadId &&
          (consumed.close === null ||
            (consumed.close.launchId === known.launchId &&
              consumed.close.harnessHandleId === known.harnessHandleId))
        )
          return;
        // A cleared private Login is not evidence that its departure ACK was received.
        // Only a validated ordinary Thread can acknowledge cold close without that live proof.
        if (consumed.receiver) {
          const db = openAdmittedWorkspaceReadDb(
            this.coreDb.dataRoot,
            consumed.receiver.workspaceId
          );
          try {
            const thread = readProduct(
              db.sqlite,
              { kind: 'workspace', workspaceId: consumed.receiver.workspaceId },
              'thread',
              consumed.receiver.threadId
            );
            if (
              thread &&
              !Object.hasOwn(thread.record, 'login') &&
              (!Array.isArray(thread.record.requiredFeatures) ||
                !thread.record.requiredFeatures.includes(NATIVE_THREAD_LOGIN_FEATURE))
            )
              return;
          } finally {
            db.sqlite.close();
          }
        }
        throw new Error(
          'NanoHost Login close replay requires its original live departure acknowledgement.'
        );
      }
      throw new Error('NanoHost Harness result has no available exact consumer.');
    }
    if (
      pending.closeDeparture &&
      pending.sequence === result.sequence &&
      settlement?.disposition === 'settled'
    ) {
      if (
        pending.closeDeparture.completedAt !== undefined &&
        pending.closeDeparture.completedAt !== settlement.completedAt
      )
        throw new Error('NanoHost Login close settlement clock conflicts.');
      pending.closeDeparture.completedAt = settlement.completedAt;
    }
    if (pending.preBind) {
      if (pending.sequence !== result.sequence || pending.operation !== 'session.inspect')
        throw new Error('NanoHost pre-bind inspection result conflicts with its original command.');
      try {
        if (this.readWithWorkspaceMembership)
          await this.readWithWorkspaceMembership(
            pending.preBind.workspaceId,
            pending.preBind.assertCurrent
          );
        else pending.preBind.assertCurrent();
        if (pending.preBind.contradicted || result.disposition !== 'succeeded')
          throw new Error('NanoHost pre-bind inspect was unproved.');
        pending.resolve(parseHarnessResultBody('session.inspect', result));
      } catch (error) {
        pending.reject(
          error instanceof Error ? error : new Error('NanoHost pre-bind inspect failed.')
        );
      }
      return;
    }
    if (pending.coreIdleClose) {
      if (
        pending.operation !== 'session.close' ||
        pending.sequence !== result.sequence ||
        pending.coreIdleClose.prepared?.command.operationId !== result.operationId ||
        !session
      )
        throw new Error('NanoHost idle close result has no exact Core consumer.');
      result = { ...result, body: parseHarnessResultBody(pending.operation, result) };
      // This is replay validation only: the deciding Core transaction already consumed the result.
      await acknowledgeNanoHostHarnessResult(
        this.coreDb,
        {
          result,
          harnessBindingRef: session.harnessBindingRef,
          consumerReceipt: JSON.stringify(pending.coreIdleClose.authority),
          timestamp: new Date().toISOString(),
        },
        this.harnessTurnLifecycle()
      );
    } else {
      const journal = pending.journal;
      if (pending.sequence !== result.sequence || !journal?.child || !journal.reader)
        throw new Error('NanoHost Harness result does not match its native consumer.');
      result = { ...result, body: parseHarnessResultBody(pending.operation, result) };
      const fingerprint = commandInputHash(result).slice('sha256:'.length);
      if (journal.resultFingerprint !== undefined && journal.resultFingerprint !== fingerprint)
        throw new Error('NanoHost Harness consumer result replay conflicts.');
      journal.resultFingerprint = fingerprint;
      // Retained result evidence permits replay, but an unavailable consumer cannot
      // turn the original bounded producer wait into an unbounded live invocation.
      const binding = session?.harnessBindingRef ?? closeOwner!.inspection.harnessBindingRef;
      // Concurrent identical HTTP replays share only this existing waiter's current consumption.
      journal.settlement ??= this.consumeHarnessResult(pending, result, binding).catch((error) => {
        delete journal.settlement;
        throw error;
      });
      await journal.settlement;
    }
    await this.completeHarnessLoginDeparture(pending, result);
    const departure = pending.closeDeparture;
    if (
      sharedHarness &&
      departure?.expectedReferenceId != null &&
      departure.settlement &&
      !departure.failure &&
      result.disposition === 'succeeded'
    ) {
      // Retain only nonmaterial ACK correlation on the existing owner, never the completed waiter.
      sharedHarness.knownLoginClose = {
        operationId: result.operationId,
        sequence: result.sequence,
        workspaceId: departure.workspaceId,
        threadId: departure.threadId,
        launchId: departure.launchId,
        harnessHandleId: departure.harnessHandleId,
      };
    }
    if (pending.timeout) clearTimeout(pending.timeout);
    if (session?.pendingHarnessOperation === pending) session.pendingHarnessOperation = null;
    if (closeOwner?.pending === pending) {
      closeOwner.pending = null;
      if (this.harnessHandleCloseOwners.get(closeOwner.inspection.harnessHandleId) === closeOwner)
        this.harnessHandleCloseOwners.delete(closeOwner.inspection.harnessHandleId);
    }
    if (result.disposition === 'succeeded') {
      pending.resolve(result.body);
      return;
    }
    const reason = result.body.reasonCode;
    const startup = WorkerStartupFailureSchema.safeParse(result.body.startupFailure);
    const detail = startup.success ? ` (${startup.data.stage}: ${startup.data.reason})` : '';
    const retainedWork =
      pending.operation === 'session.open' && result.disposition === 'refused'
        ? result.body.retainedSessionWork
        : undefined;
    const resumeDetail =
      retainedWork === 'suspended'
        ? ' Exact reopen requires inspection of the retained suspended execution claim.'
        : retainedWork === 'queued'
          ? ' Exact reopen requires inspection of the retained native inbox.'
          : '';
    const explanation =
      pending.operation === 'session.open' &&
      result.disposition === 'refused' &&
      reason === 'unsupported' &&
      sharedHarness?.adapterId === 'deepseek'
        ? ' The deployed DeepSeek Worker pin cannot prove Turn completion; select another Worker agent for this request.'
        : workspaceMaterializationRefusalExplanation(
            pending.operation,
            result.disposition,
            reason,
            startup.success ? startup.data : null
          );
    if (session && result.disposition === 'refused' && reason === 'cleanup_required') {
      session.cleanupOwnershipRequired = true;
      await drainNanoHostHarnessAdmission(this.harnessWriter(), {
        harnessBindingRef: session.harnessBindingRef,
        timestamp: new Date().toISOString(),
      });
    }
    pending.reject(
      Object.assign(
        new Error(
          `NanoHost Harness ${pending.operation} ${result.disposition}: ${typeof reason === 'string' ? reason : 'invalid'}${detail}.${explanation}${resumeDetail}`
        ),
        {
          ...(typeof reason === 'string' ? { reasonCode: reason } : {}),
          ...(startup.success && startup.data.explanation
            ? { explanation: startup.data.explanation }
            : {}),
        }
      )
    );
  }

  /** Captures the original receiver and canonical affinity before its close command exists. */
  private captureHarnessLoginDeparture(
    session: NanoHostBackendTurnSession,
    body: Readonly<Record<string, unknown>>
  ): NonNullable<PendingNanoHostHarnessOperation['closeDeparture']> {
    if (
      body.launchId !== session.environmentPackage.scope.launchId ||
      body.harnessHandleId !== session.harnessHandleId
    )
      throw new Error('NanoHost Login close receiver conflicts with its session.');
    const receiver = this.readNanoHost((owner) =>
      readNanoHostHarnessCloseReceiver(
        this.coreDb,
        {
          harnessInstanceId: session.harnessInstanceId,
          harnessBindingRef: session.harnessBindingRef,
          launchId: session.environmentPackage.scope.launchId,
          harnessHandleId: session.harnessHandleId,
        },
        owner
      )
    );
    if (
      receiver.workspaceId !== session.environmentPackage.scope.workspaceId ||
      receiver.threadId !== session.environmentPackage.scope.threadId
    )
      throw new Error('NanoHost Login close receiver scope conflicts.');
    const db = openAdmittedWorkspaceReadDb(this.coreDb.dataRoot, receiver.workspaceId);
    try {
      const thread = readProduct(
        db.sqlite,
        { kind: 'workspace', workspaceId: receiver.workspaceId },
        'thread',
        receiver.threadId
      );
      if (!thread) throw new Error('NanoHost Login close Thread is unavailable.');
      const login = Object.hasOwn(thread.record, 'login')
        ? NativeThreadLoginSchema.parse(thread.record.login)
        : undefined;
      const { runtimeTargetId, originPhysicalEpoch } = session.sharedHarness.sandbox;
      const target = login?.referenceId ? this.readIdleSandboxTarget(runtimeTargetId) : null;
      if (login?.referenceId && target?.physicalEpoch !== originPhysicalEpoch)
        throw new Error('NanoHost Login close placement is unavailable.');
      return {
        ...receiver,
        launchId: session.environmentPackage.scope.launchId,
        harnessHandleId: session.harnessHandleId,
        harnessBindingRef: session.harnessBindingRef,
        originPhysicalEpoch: session.sharedHarness.sandbox.originPhysicalEpoch,
        runtimeTargetId,
        connectionGeneration: target?.connectionGeneration ?? null,
        expectedReferenceId: login?.referenceId ?? null,
      };
    } finally {
      db.sqlite.close();
    }
  }

  /** Stops admission to the affected Harness after terminal failure; no departure is retried. */
  private fenceHarnessLoginDeparture(
    departure: NonNullable<PendingNanoHostHarnessOperation['closeDeparture']>
  ): Promise<void> {
    // Failure is latched before this fence. Its fresh clock may invalidate a late removal,
    // but cannot authorize a retry or turn an already submitted effect into non-execution.
    departure.fence ??= drainNanoHostHarnessAdmission(this.harnessWriter(), {
      harnessBindingRef: departure.harnessBindingRef,
      timestamp: new Date().toISOString(),
    });
    return departure.fence;
  }

  /** Joins one native removal only after the original ordinary or idle consumer has acknowledged. */
  private async completeHarnessLoginDeparture(
    pending: PendingNanoHostHarnessOperation,
    result: NanoHostHarnessResult
  ): Promise<void> {
    const departure = pending.closeDeparture;
    if (!departure || departure.expectedReferenceId === null || result.disposition !== 'succeeded')
      return;
    departure.settlement ??= (async () => {
      const current = () => {
        if (
          departure.failure ||
          pending.sequence !== result.sequence ||
          pending.operationId !== result.operationId ||
          Date.now() < pending.admittedUnixMs ||
          Date.now() >= pending.deadlineUnixMs ||
          performance.now() >= pending.deadlineMonotonicMs ||
          this.readIdleSandboxTarget(departure.runtimeTargetId)?.connectionGeneration !==
            departure.connectionGeneration ||
          this.requireCurrentPhysicalEpoch(departure.runtimeTargetId) !==
            departure.originPhysicalEpoch
        )
          throw new Error('NanoHost Login departure requires inspection.');
      };
      let db: WorkspaceDb | undefined;
      try {
        const completedAt = departure.completedAt;
        const { connectionGeneration } = departure;
        if (!completedAt || connectionGeneration === null)
          throw new Error('NanoHost Login close has no original settlement coordinates.');
        current();
        const expectedReferenceId = departure.expectedReferenceId;
        if (expectedReferenceId !== null && !isEntityId('vault', expectedReferenceId))
          throw new Error('NanoHost Login departure reference is invalid.');
        db = openAdmittedWorkspaceReadDb(
          pending.journal?.workspaceScope.dataRoot ?? this.coreDb.dataRoot,
          departure.workspaceId
        );
        const observation = departure.observation;
        const before = observation && readHarnessLoginThread(db, departure.threadId);
        const observesPreparedThread =
          observation &&
          isDeepStrictEqual(before, observation.before) &&
          before?.login?.referenceId === expectedReferenceId;
        current();
        await getControlStoreWorkerClient().vault(db, 'thread-login-remove', {
          workspaceId: departure.workspaceId,
          threadId: departure.threadId,
          launchId: departure.launchId,
          harnessHandleId: departure.harnessHandleId,
          harnessInstanceId: result.harnessInstanceId,
          runtimeTargetId: departure.runtimeTargetId,
          physicalEpoch: departure.originPhysicalEpoch,
          connectionGeneration,
          deadline: new Date(pending.deadlineUnixMs).toISOString(),
          operationId: result.operationId,
          sequence: result.sequence,
          completedAt,
          expectedReferenceId,
        });
        current();
        if (observesPreparedThread) {
          // Read the selected generation again after the writer ACK. A later null cannot supply proof.
          let currentDb: WorkspaceDb | undefined;
          try {
            currentDb = openAdmittedWorkspaceReadDb(db.dataRoot, db.workspaceId);
            const observed = readHarnessLoginDeparture(
              observation.before,
              readHarnessLoginThread(currentDb, departure.threadId),
              completedAt
            );
            if (observed) observation.record(observed);
          } catch {
            // Missing read-back denies the incoming preparation. The old close has its own ACK.
          } finally {
            currentDb?.sqlite.close();
          }
        }
      } catch (error) {
        const failure =
          error instanceof Error ? error : new Error('NanoHost Login departure failed.');
        departure.failure ??= failure;
        pending.reject(failure);
        throw failure;
      } finally {
        db?.sqlite.close();
      }
    })();
    await departure.settlement;
  }

  /** Builds local receipt progress from the exact native child, without admitting another effect. */
  private harnessConsumptionIntent(
    child: ExecutionJournalIntent,
    fingerprint: string
  ): ExecutionJournalIntent {
    return {
      ...child,
      stepId: randomUUID(),
      parentStepId: null,
      parent: null,
      inspectedStep: { execution: child.execution.ref, stepId: child.stepId },
      control: {
        ...child.control,
        kind: 'consume-receipt',
        target: null,
        invocationId: randomUUID(),
        inputRefs: [fingerprint],
        outputRefs: [],
        fingerprint: commandInputHash({ child: child.control.fingerprint, result: fingerprint }),
        deadlineUnixNano: null,
      },
      span: {
        ...child.span,
        spanId: randomBytes(8).toString('hex'),
        parentSpanId: child.execution.span.spanId,
        startTimeUnixNano: BigInt(Date.now()) * 1_000_000n,
        name: 'worker.consume-receipt',
        links: [
          {
            traceId: child.span.traceId,
            spanId: child.span.spanId,
            flags: child.span.flags,
            attributes: [],
            droppedAttributesCount: 0,
          },
        ],
      },
    };
  }

  /** Completes the existing Core/Workspace handoff; replay inspects immutable native outcomes. */
  private async consumeHarnessResult(
    pending: PendingNanoHostHarnessOperation,
    result: NanoHostHarnessResult,
    harnessBindingRef: string
  ): Promise<void> {
    const journal = pending.journal!;
    const child = journal.child!;
    const fingerprint = journal.resultFingerprint!;
    journal.consume ??= this.harnessConsumptionIntent(child, fingerprint);
    const consume = journal.consume;
    const state =
      result.disposition === 'succeeded'
        ? 'completed'
        : result.disposition === 'refused'
          ? 'failed'
          : 'unknown';
    const childRef = { execution: child.execution.ref, stepId: child.stepId };
    const original = await journal.reader!.readInvocation(childRef);
    if (original.state === 'intent') {
      await endWorkerTurnJournalStep(
        journal.store,
        journal.workspaceScope,
        child,
        state,
        [fingerprint],
        consume
      );
    } else {
      if (
        original.state !== state ||
        !isDeepStrictEqual(original.control.outputRefs, [fingerprint])
      )
        throw new Error('NanoHost Harness native outcome replay conflicts.');
      // The original atomic companion must already exist; replay must not repair a missing tuple.
      const retained = await journal.reader!.readInvocation({
        execution: consume.execution.ref,
        stepId: consume.stepId,
      });
      if (retained.state === 'intent')
        await journal.store.writeWorkspaceExecutionJournalIntent(
          journal.workspaceScope.workspaceId,
          consume
        );
      else if (
        retained.state !== 'completed' ||
        !isDeepStrictEqual(retained.control.outputRefs, [fingerprint])
      )
        throw new Error('NanoHost Harness retained consumption replay conflicts.');
    }
    if (pending.steer) {
      const target = pending.steer.target;
      if (
        result.disposition === 'succeeded' &&
        (result.body.state !== 'accepted' ||
          result.body.turnId !== target.turnId ||
          result.body.inputItemId !== target.inputItemId ||
          result.body.inputDigest !== target.inputDigest)
      )
        throw new Error('Native steer acceptance does not identify its original input.');
      await pending.steer.control.complete({
        disposition:
          result.disposition === 'succeeded'
            ? 'accepted'
            : result.disposition === 'refused'
              ? 'refused'
              : 'unknown',
        reason:
          result.disposition === 'succeeded'
            ? null
            : typeof result.body.reasonCode === 'string'
              ? result.body.reasonCode
              : 'outcome_unknown',
      });
    }
    const receipt = JSON.stringify({
      workspaceId: journal.workspaceScope.workspaceId,
      turnId: child.execution.workId,
      executionId: child.execution.ref.executionId,
      stepId: consume.stepId,
    });
    await acknowledgeNanoHostHarnessResult(
      this.coreDb,
      {
        result,
        harnessBindingRef,
        consumerReceipt: receipt,
        timestamp:
          (pending.closeDeparture?.expectedReferenceId != null
            ? pending.closeDeparture.completedAt
            : undefined) ?? new Date().toISOString(),
      },
      this.harnessTurnLifecycle()
    );
    const consumed = await journal.reader!.readInvocation({
      execution: consume.execution.ref,
      stepId: consume.stepId,
    });
    if (consumed.state === 'intent') {
      await endWorkerTurnJournalStep(journal.store, journal.workspaceScope, consume, 'completed', [
        fingerprint,
      ]);
    } else if (
      consumed.state !== 'completed' ||
      !isDeepStrictEqual(consumed.control.outputRefs, [fingerprint])
    ) {
      throw new Error('NanoHost Harness receipt consumption replay conflicts.');
    }
    journal.consumerReceipt = receipt;
  }

  /** Returns the current-process Sandbox; a retained Sandbox from an earlier process is never adopted. */
  private restoreSharedSandbox(
    sandboxCompatibilityKey: string,
    runtimeTargetId: string
  ): NanoHostSharedSandbox | null {
    const currentPhysicalEpoch = this.requireCurrentPhysicalEpoch(runtimeTargetId);
    const existing = this.sharedSandboxes.get(sandboxCompatibilityKey);
    if (existing) {
      if (existing.originPhysicalEpoch !== currentPhysicalEpoch) {
        throw new Error('NanoHost cached Sandbox belongs to a different physical Epoch.');
      }
      return existing;
    }
    const retained = this.readNanoHost((owner) =>
      readNanoHostPreBindCensus(owner, { sandboxCompatibilityKey })
    );
    if (!retained) return null;
    // Restart = interrupt + hold: its resources stay occupied until the rebuilt recovery decides.
    throw new Error('NanoHost retained Sandbox has no current-process owner; it stays held.');
  }

  /** Returns the current-process Harness; a retained Harness from an earlier process is never adopted. */
  private restoreSharedHarness(
    sandboxCompatibilityKey: string,
    harnessCompatibilityKey: string,
    runtimeTargetId: string,
    _adapterId: string,
    _adapterVersion: string,
    durableOriginPhysicalEpoch?: string
  ): NanoHostSharedHarness | null {
    const currentPhysicalEpoch = this.resolveRestorationPhysicalEpoch(
      runtimeTargetId,
      durableOriginPhysicalEpoch
    );
    const mapKey = nanoHostSharedHarnessMapKey(sandboxCompatibilityKey, harnessCompatibilityKey);
    const existing = this.sharedHarnesses.get(mapKey);
    if (existing) {
      if (existing.sandbox.originPhysicalEpoch !== currentPhysicalEpoch) {
        throw new Error('NanoHost cached Harness belongs to a different physical Epoch.');
      }
      return existing;
    }
    const retained = this.readNanoHost(({ sqlite }) =>
      sqlite
        .prepare(
          `SELECT 1 FROM sandbox_runtime_records s
           JOIN harness_instance_records h ON h.sandbox_runtime_id = s.sandbox_runtime_id
           WHERE s.sandbox_compatibility_key = ? AND h.harness_compatibility_key = ?
             AND s.lifecycle_state <> 'stopped'`
        )
        .get(sandboxCompatibilityKey, harnessCompatibilityKey)
    );
    if (!retained) return null;
    // Restart = interrupt + hold: its resources stay occupied until the rebuilt recovery decides.
    throw new Error('NanoHost retained Harness has no current-process owner; it stays held.');
  }

  /** Restores one exact shared Harness and AgentSession binding from durable private records. */
  public restoreSession(
    environmentPackage: AgentEnvironmentPackage,
    attemptId: string,
    historical?: AgentEnvironmentPackageSnapshotReadRecord
  ): void {
    if (this.sessions.has(environmentPackage.snapshotId)) {
      return;
    }
    const provenance = this.requireDurableHarnessHandleProvenance(
      environmentPackage,
      attemptId,
      historical
    );
    const expectedSandboxKey = provenance.sandboxCompatibilityKey;
    const expectedHarnessKey = provenance.harnessCompatibilityKey;
    const expectedSessionKey = provenance.bindingCompatibilityKey;
    const adapterId = nanoHostAdapterId(environmentPackage);
    const durableSession = provenance.anchor;
    const identity = this.durableBackendSessionIdentity(durableSession);
    const sharedHarness = this.restoreSharedHarness(
      expectedSandboxKey,
      expectedHarnessKey,
      requireNanoHostRuntimeTargetId(identity),
      adapterId,
      environmentPackage.agent.runtimeVersion,
      durableSession.originPhysicalEpoch
    );
    const binding = sharedHarness?.bindings.get(environmentPackage.scope.launchId);
    if (!sharedHarness || !binding || binding.bindingCompatibilityKey !== expectedSessionKey) {
      throw new Error('NanoHost restart binding is missing or incompatible.');
    }
    this.sessions.set(environmentPackage.snapshotId, {
      bindingCompatibilityKey: expectedSessionKey,
      harnessHandleId: binding.harnessHandleId,
      environmentPackage,
      evidence: [],
      credentialReceipts: [],
      providerBindings: [],
      providerProtections: [],
      harnessBindingRef: sharedHarness.harnessBindingRef,
      harnessInstanceId: sharedHarness.harnessInstanceId,
      identity,
      attemptId: attemptId,
      nativeResume: provenance.restoredNativeResume,
      sessionPlan: null,
      harnessLoginSelection: null,
      nativeSessionReusable: false,
      recordNativeHandleDigest: null,
      pendingImports: [],
      runtimeCredentialValues: null,
      liveRouteTokens: null,
      runtimeCheckVersions: null,
      pendingHarnessOperation: null,
      turnStopSettlement: null,
      retainedStagingPaths: [],
      sharedHarness,
      terminalInspectionComplete: false,
      turnStarted: true,
    });
  }

  /** Returns the capabilities materialized by the configured NanoHost. */
  public async describeCapabilities(): Promise<WorkerGovernanceBackendCapabilities> {
    return {
      capabilities: [
        'container',
        'filesystem-policy',
        'network-policy',
        'provider-attachments',
        'credential-placeholder',
        'gateway-header-injection',
        'process-policy',
        'transcript-sink',
        'worker-control',
        'sandbox-local-endpoint',
        'nanocore-inference-upstream',
        'trusted-worker-inference-relay',
        'audit-export',
        'file-upload-download',
        'git-materialization',
        'filesystem-materialization',
        'change-set-collection',
      ],
      dynamicCapabilities: [],
      kind: 'openshell',
      version: '0.1.10',
    };
  }

  /** The exact dispatcher used by this backend must have the real private lifecycle bound. */
  public supportsHarnessLogin(): boolean {
    return this.sessionDispatch?.supportsHarnessLogin?.() === true;
  }

  /** Validates a package against the fixed NanoHost capability declaration. */
  public async validatePackage(
    environmentPackage: AgentEnvironmentPackagePreview
  ): Promise<AgentEnvironmentValidationDiagnostic[]> {
    const diagnostics = validateAgentEnvironmentPackageForBackend(
      environmentPackage,
      await this.describeCapabilities()
    );
    if (
      environmentPackage.credentials.declarations.some(
        (declaration) =>
          declaration.visibility !== 'runtime-env' &&
          declaration.visibility !== 'runtime-file' &&
          declaration.visibility !== 'sandbox-provider' &&
          !(
            ((declaration.visibility === 'runtime-token' &&
              declaration.consumer === 'credential-helper') ||
              (declaration.visibility === 'external-handle' &&
                declaration.consumer === 'ssh-agent')) &&
            AgentEnvironmentCredentialDeclarationSchema.safeParse(declaration).success &&
            environmentPackage.schemaVersion === 1 &&
            environmentPackage.vault.grants.some((grant) => grant.id === declaration.vaultGrantId)
          ) &&
          !(
            declaration.visibility === 'runtime-token' &&
            declaration.consumer === 'codex-login' &&
            AgentEnvironmentCredentialDeclarationSchema.safeParse(declaration).success &&
            environmentPackage.schemaVersion === 1 &&
            environmentPackage.llm.mode === 'harness' &&
            environmentPackage.agent.runtimeKind === 'codex' &&
            environmentPackage.control.adapter?.targetRuntime === 'codex' &&
            environmentPackage.vault.grants.some(
              (grant) => grant.id === declaration.vaultGrantId
            ) &&
            this.supportsHarnessLogin()
          )
      )
    )
      diagnostics.push({
        code: 'backend_missing_required_capability',
        path: '$.credentials.declarations',
        message: environmentPackage.credentials.declarations.some(
          (value) =>
            (value.visibility === 'runtime-token' && value.consumer === 'credential-helper') ||
            (value.visibility === 'external-handle' && value.consumer === 'ssh-agent')
        )
          ? 'NanoHost credential declaration is not admitted.'
          : 'NanoHost requires a supported credential declaration and verified placement proof.',
      });
    return diagnostics;
  }

  /** Plans a durable identity against the one configured RuntimeTarget without effects. */
  public planSession(
    environmentPackage: AgentEnvironmentPackagePreview
  ): WorkerGovernanceBackendSessionIdentity {
    const restored = this.sessions.get(environmentPackage.snapshotId);
    if (restored) return restored.identity;
    const planningDeps = {
      getRestoredSession: (snapshotId: string) => this.sessions.get(snapshotId)?.identity,
      readOwnerOrStorage: () =>
        this.sessionDispatch?.readNativeStorage?.() ??
        (this.nanoHostOwner?.state === 'ready' ? this.nanoHostOwner.value : undefined),
      readNanoHost: <Value>(read: (owner: { sqlite: Database.Database }) => Value) =>
        this.readNanoHost(read),
      durableBackendSessionIdentity: (session: WorkerBackendSessionRecord) =>
        this.durableBackendSessionIdentity(session),
    };
    const owner = this.nanoHostOwner;
    const barrier =
      owner?.state === 'ready' ? resolveTargetPublicationBarrier(owner.value) : undefined;
    // X5 / W7: When a target publication is in flight on this owner, await TargetPublicationBarrier
    // before reading the RuntimeTarget instead of failing immediately against an unpublished slot.
    if (owner?.state === 'ready' && barrier?.hasActivePublication()) {
      return planNanoHostSessionAsyncHelper(
        planningDeps,
        environmentPackage
      ) as unknown as WorkerGovernanceBackendSessionIdentity;
    }
    return planNanoHostSessionSyncHelper(planningDeps, environmentPackage);
  }

  /** Projects the exact selected-storage authorization used before one Sandbox replacement. */
  private workerStorageReplacementSelection(
    environmentPackage: AgentEnvironmentPackagePreview,
    choice: SchedulerWorkerStorageChoice | undefined,
    responsibleUserId: string,
    authorizeContributor: WorkerStorageSelectionInput['authorizeContributor']
  ):
    | (Omit<WorkerStorageSelectionInput, 'layout'> & {
        readonly reuseWorkSlotRef?: string;
      })
    | undefined {
    return choice?.kind === 'selected'
      ? {
          ...(choice.adjudicatedThreadIds
            ? { adjudicatedThreadIds: choice.adjudicatedThreadIds }
            : {}),
          authorizeContributor,
          expectedRevision: choice.expectedRevision,
          ...(choice.goalId === undefined ? {} : { goalId: choice.goalId }),
          purpose: choice.purpose,
          responsibleUserId,
          ...(choice.reuseWorkSlotRef ? { reuseWorkSlotRef: choice.reuseWorkSlotRef } : {}),
          storageRef: choice.storageRef,
          ...(choice.taskId === undefined ? {} : { taskId: choice.taskId }),
          threadId: environmentPackage.scope.threadId,
          workspaceId: environmentPackage.scope.workspaceId,
        }
      : undefined;
  }

  /** Validates an explicit selection before effects; attachment admission still performs its own CAS. */
  private validateWorkerStorageSelection(
    environmentPackage: AgentEnvironmentPackagePreview,
    sandboxBindingRef: string,
    selection: Omit<WorkerStorageSelectionInput, 'layout'> & {
      readonly reuseWorkSlotRef?: string;
    }
  ): WorkerStorageBinding {
    const selected = this.readNanoHost((owner) =>
      getWorkerStorageBinding(owner, { storageRef: selection.storageRef })
    );
    if (!selected) throw new Error('Worker storage association was not found.');
    const binding = this.readNanoHost((owner) => {
      try {
        return selected.currentSandboxBindingRef === sandboxBindingRef
          ? authorizeAttachedWorkerStorageReplacement(owner, {
              ...selection,
              sandboxBindingRef,
            })
          : selectWorkerStorageBinding(owner, { ...selection, layout: selected.layout });
      } catch (error) {
        // The admitted read must settle before its selector refusal can leave this boundary.
        if (error instanceof WorkerStorageBindingError) return error;
        throw error;
      }
    });
    if (binding instanceof WorkerStorageBindingError) throw binding;
    if (
      resolveWorkerStorageWorkSlotRef(binding, selection) !==
      packageWorkerStorageWorkSlotRef(environmentPackage)
    ) {
      throw new Error('Worker storage work slot changed after package planning.');
    }
    return binding;
  }

  /** Reads the sole native AgentSession occupying one Workspace Thread, if any. */
  public readThreadHandleLaunch(input: {
    readonly threadId: string;
    readonly workspaceId: string;
  }): { readonly launchId: string } | null {
    return this.readNanoHost((native) => readNanoHostThreadHandleLaunch(native, input));
  }

  /** Proves retained continuity or retires the original incarnation through exact Stop. */
  public async prepareHarnessContinuity(
    input: WorkerGovernanceHarnessContinuityInput
  ): Promise<WorkerGovernanceHarnessContinuityDisposition> {
    // Same boot hold as the capacity inspection: refuse before any launch effect exists.
    if (this.workerControlGateway?.restoreHeld())
      throw new WorkerGovernanceCapacityUnavailableError('Worker Control restore is held.');
    const closing =
      [...this.sessions.values()].some(
        (session) =>
          session.pendingHarnessOperation?.closeDeparture?.expectedReferenceId != null &&
          session.environmentPackage.scope.workspaceId === input.workspaceId &&
          session.environmentPackage.scope.threadId === input.threadId
      ) ||
      [...this.harnessHandleCloseOwners.values()].some(
        (owner) =>
          owner.pending?.closeDeparture?.expectedReferenceId != null &&
          owner.pending.closeDeparture.workspaceId === input.workspaceId &&
          owner.pending.closeDeparture.threadId === input.threadId
      );
    if (closing)
      throw new WorkerGovernanceCapacityUnavailableError(
        'The original Login close still owns Thread admission.'
      );
    // W7 (B14): Wait for any in-flight target publication before reading RuntimeTarget or idle capacity.
    await waitForNanoHostTargetPublicationHelper(
      this.sessionDispatch?.readNativeStorage?.() ??
        (this.nanoHostOwner?.state === 'ready' ? this.nanoHostOwner.value : undefined)
    );
    const runtimeTargets = this.readNanoHost(({ sqlite }) =>
      sqlite
        .prepare(
          `SELECT predecessor_fenced AS predecessorFenced, ready, physical_epoch AS physicalEpoch
         FROM nanohost_runtime_targets`
        )
        .all()
    ) as Array<{
      readonly physicalEpoch: string | null;
      readonly predecessorFenced: 0 | 1;
      readonly ready: 0 | 1;
    }>;
    if (
      runtimeTargets.length !== 1 ||
      runtimeTargets[0]?.predecessorFenced !== 1 ||
      runtimeTargets[0].ready !== 1 ||
      !isEntityId('hepoch', runtimeTargets[0].physicalEpoch)
    ) {
      throw new WorkerGovernanceCapacityUnavailableError(
        'The configured NanoHost RuntimeTarget is not ready for admission.'
      );
    }
    if (!input.reuseAllowed && this.nanoHostOwner && this.readThreadHandleLaunch(input))
      return this.retireAdmittedHarnessHandle(input);
    const retirement = input.environmentPackage
      ? this.inspectIncompatibleIdleSandbox(
          input.environmentPackage,
          false,
          requireNanoHostRuntimeTargetId(
            await planNanoHostSessionAsyncHelper(
              {
                getRestoredSession: (snapshotId) => this.sessions.get(snapshotId)?.identity,
                readOwnerOrStorage: () =>
                  this.sessionDispatch?.readNativeStorage?.() ??
                  (this.nanoHostOwner?.state === 'ready' ? this.nanoHostOwner.value : undefined),
                readNanoHost: (read) => this.readNanoHost(read),
                durableBackendSessionIdentity: (session) =>
                  this.durableBackendSessionIdentity(session),
              },
              input.environmentPackage
            )
          )
        )
      : null;
    const widerRetirement =
      retirement &&
      retirement !== 'capacity-saturated' &&
      (retirement.closeCleanupRequired || retirement.priorEpoch);
    const replacesRequestedBinding =
      widerRetirement && retirement.bindings.some((binding) => binding.launchId === input.launchId);
    if (widerRetirement) {
      if (!input.reuseAllowed || (!replacesRequestedBinding && input.admissionAttemptId)) {
        if (!input.admissionAttemptId || !input.admissionLaunchId) {
          throw new Error('NanoHost AgentSession retirement lacks admission lineage.');
        }
        const attempt = requireSchedulerExecutionAttempt(this.coreDb, input.admissionAttemptId);
        if (
          attempt.phase !== 'open' ||
          attempt.operationId !== null ||
          attempt.backendId !== this.id ||
          attempt.turnId !== input.environmentPackage!.scope.turnId ||
          attempt.launchId !== input.admissionLaunchId ||
          attempt.workspaceId !== input.workspaceId ||
          attempt.threadId !== input.threadId ||
          input.environmentPackage!.scope.launchId !== input.admissionLaunchId ||
          input.environmentPackage!.scope.workspaceId !== input.workspaceId ||
          input.environmentPackage!.scope.threadId !== input.threadId
        ) {
          throw new Error(
            'NanoHost AgentSession retirement admission lineage changed concurrently.'
          );
        }
      }
      // Desired B placement classifies A; only admitted retirement may publish its proof.
      for (const binding of retirement.bindings) {
        if (input.reuseAllowed) await this.recognizeDurableHarnessHandleProof(binding, retirement);
        else
          await this.handoffDurableHarnessHandleProof(
            binding,
            binding.launchId === input.launchId ? input.recordNativeHandleDigest : undefined
          );
      }
      // Shared residency does not imply this Thread has a predecessor.
      // An admitted successor retires the resident only after acquiring its exact attempt.
      if (input.reuseAllowed && replacesRequestedBinding) return 'sandbox-replacement-required';
    }
    const inspection = replacesRequestedBinding
      ? null
      : this.readNanoHost((owner) => inspectNanoHostHarnessContinuity(this.coreDb, input, owner));
    const readOnlyReplacement =
      input.reuseAllowed &&
      input.environmentPackage !== undefined &&
      input.environmentPackage.scope.launchId !== input.launchId;
    if (!inspection) {
      const sequentialPredecessor =
        this.nanoHostOwner &&
        input.environmentPackage &&
        retirement &&
        retirement !== 'capacity-saturated' &&
        !retirement.priorEpoch &&
        !retirement.closeCleanupRequired &&
        retirement.retirementOwner.workspaceId === input.workspaceId &&
        retirement.bindings.length === 1 &&
        retirement.bindings[0]!.launchId !== input.launchId &&
        retirement.sandboxCompatibilityKey ===
          nanoHostSandboxCompatibilityKey(input.environmentPackage)
          ? retirement.bindings[0]
          : undefined;
      if (readOnlyReplacement)
        return sequentialPredecessor ? 'sandbox-replacement-required' : 'absent';
      if (input.environmentPackage && input.admissionAttemptId) {
        if (sequentialPredecessor) {
          const result = await this.retireAdmittedHarnessHandle(
            input,
            sequentialPredecessor.launchId
          );
          return result === 'closed' ? 'absent' : result;
        }
        const responsibleUserId = responsibleUserIdForActor(
          input.environmentPackage.scope.triggerActor
        );
        if (!responsibleUserId) throw new Error('Idle retirement lacks requester authority.');
        await input.beforeRetirementEffect?.();
        await yieldToMain();
        try {
          const released = await this.evictIncompatibleIdleSandbox(
            input.environmentPackage,
            input.admissionAttemptId,
            false,
            this.workerStorageReplacementSelection(
              input.environmentPackage,
              input.workerStorageChoice,
              responsibleUserId,
              this.workerStorageAudienceAuthorizer(input.environmentPackage)
            )
          );
          if (released && input.workerStorageChoice?.kind === 'selected')
            return {
              disposition: 'closed',
              storageRevisionAdvance: {
                attachmentGeneration: released.attachmentGeneration,
                previousRevision: input.workerStorageChoice.expectedRevision,
                revision: released.revision,
                storageRef: released.storageRef,
              },
            };
        } catch (error) {
          // A settled local refusal permits one no-effect deferral; failed wider cleanup must terminate it.
          if (widerRetirement) throw error;
          // This retirement is owned exclusively by the old resident. The incoming Turn has no Session or backend effect yet.
          if (
            this.inspectIncompatibleIdleSandbox(input.environmentPackage) === 'capacity-saturated'
          )
            throw new WorkerGovernanceCapacityUnavailableError(
              'Resident retirement awaits definite cleanup or predecessor Epoch fencing and fresh readiness.'
            );
          throw error;
        }
      }
      return 'absent';
    }
    // A desired successor describes placement, not permission to publish or restore A.
    if (readOnlyReplacement) {
      await this.recognizeDurableHarnessHandleProof(inspection);
      return 'sandbox-replacement-required';
    }
    // A binding that appeared during inspection still needs the original retirement proof.
    if (!input.reuseAllowed && this.nanoHostOwner) return this.retireAdmittedHarnessHandle(input);
    // Compatibility decides placement, never whether an already-accepted proof survives.
    if (input.recordNativeHandleDigest) {
      await this.handoffDurableHarnessHandleProof(inspection, input.recordNativeHandleDigest);
    }
    if (!input.reuseAllowed) {
      if (
        !input.environmentPackage ||
        !input.admissionLaunchId ||
        !input.admissionAttemptId ||
        input.environmentPackage.scope.launchId !== input.admissionLaunchId ||
        this.requireAttemptId(input.environmentPackage.snapshotId) !== input.admissionAttemptId
      ) {
        throw new Error('NanoHost exact retirement lacks admission package lineage.');
      }
      const responsibleUserId = responsibleUserIdForActor(
        input.environmentPackage.scope.triggerActor
      );
      if (!responsibleUserId) {
        throw new Error('Worker storage requires one responsible user.');
      }
      await input.beforeRetirementEffect?.();
      await yieldToMain();
      const releasedBinding = await this.evictIncompatibleIdleSandbox(
        input.environmentPackage,
        input.admissionAttemptId,
        true,
        this.workerStorageReplacementSelection(
          input.environmentPackage,
          input.workerStorageChoice,
          responsibleUserId,
          this.workerStorageAudienceAuthorizer(input.environmentPackage)
        ),
        undefined,
        input.loginDeparture
          ? { launchId: input.launchId, observation: input.loginDeparture }
          : undefined
      );
      return releasedBinding && input.workerStorageChoice?.kind === 'selected'
        ? {
            disposition: 'closed',
            storageRevisionAdvance: {
              attachmentGeneration: releasedBinding.attachmentGeneration,
              previousRevision: input.workerStorageChoice.expectedRevision,
              revision: releasedBinding.revision,
              storageRef: releasedBinding.storageRef,
            },
          }
        : 'closed';
    }
    if (!this.hasProcessLocalHarnessHandle(inspection)) return 'sandbox-replacement-required';
    // SessionCompatibilityKey omits supply; the current package must match the resident Harness.
    if (
      !input.environmentPackage ||
      nanoHostHarnessCompatibilityKey(input.environmentPackage) !==
        inspection.harnessCompatibilityKey
    ) {
      return 'replacement-required';
    }
    if (!inspection.reusable) return 'replacement-required';
    const sandbox = this.sharedSandboxes.get(
      nanoHostSandboxCompatibilityKey(input.environmentPackage)
    );
    return sandbox
      ? { disposition: 'reusable', residentBindingRef: sandbox.sandboxBindingRef }
      : 'replacement-required';
  }

  /** Resolves a retained work slot only from one compatible resident Sandbox attachment. */
  public resolveResidentWorkerStorageWorkSlotRef(
    environmentPackage: AgentEnvironmentPackagePreview
  ): string | null {
    const responsibleUserId = responsibleUserIdForActor(environmentPackage.scope.triggerActor);
    if (!responsibleUserId) return null;
    const sandboxCompatibilityKey = nanoHostSandboxCompatibilityKey(environmentPackage);
    const sandbox = this.sharedSandboxes.get(sandboxCompatibilityKey);
    return (
      sandbox?.workerStorageBinding.contributors.findLast(
        (contributor) =>
          contributor.threadId === environmentPackage.scope.threadId &&
          contributor.responsibleUserId === responsibleUserId
      )?.workSlotRef ?? null
    );
  }

  /** Reads whether this backend instance owns the exact live native binding inventory. */
  private hasProcessLocalHarnessHandle(inspection: NanoHostHarnessContinuityInspection): boolean {
    const sharedHarness = [...this.sharedHarnesses.values()].find(
      (candidate) => candidate.harnessInstanceId === inspection.harnessInstanceId
    );
    if (!sharedHarness) return false;
    const binding = sharedHarness?.bindings.get(inspection.launchId);
    return (
      binding?.harnessHandleId === inspection.harnessHandleId &&
      sharedHarness.sandbox.originPhysicalEpoch ===
        this.readCurrentPhysicalEpoch(sharedHarness.sandbox.runtimeTargetId)
    );
  }

  /** Reports exact Core idle ownership or prepares original results; performs no effect. */
  public prepareCleanupRecovery(identity: WorkerGovernanceBackendSessionIdentity): boolean {
    const anchor = this.readNanoHost((owner) =>
      getWorkerBackendSession(owner, this.requireAttemptId(identity.packageSnapshotId))
    );
    if (
      anchor &&
      requireSchedulerExecutionAttempt(this.coreDb, anchor.attemptId).phase === 'closed'
    ) {
      if (
        !hasIdleCleanupExecution(
          this.coreDb,
          anchor,
          this.readNanoHost((native) => readNanoHostCreatorForSession(native, anchor))
        )
      )
        return false;
      this.idleCleanup.onCommit();
      return true;
    }
    if (this.cleanupRecoveryResults.has(identity.packageSnapshotId)) {
      return false;
    }
    const durableSandbox = this.sessions.has(identity.packageSnapshotId)
      ? null
      : this.findDurableSandboxBinding(identity);
    const durableCleanupFailure = durableSandbox
      ? null
      : this.findDurableBackendCleanupFailure(identity);
    if (durableSandbox?.cleanupState === 'unknown') {
      if (
        durableSandbox.lifecycleState !== 'failed' ||
        durableSandbox.healthState !== 'unknown' ||
        durableSandbox.drainState !== 'draining'
      ) {
        throw new Error('NanoHost unknown cleanup fence is contradictory.');
      }
      return false;
    }
    if (durableCleanupFailure) {
      return false;
    }
    const result = this.createCleanupRecoveryResult(
      identity,
      this.requireCleanupOriginPhysicalEpoch(identity, durableSandbox?.originPhysicalEpoch)
    );
    if (!result) {
      throw new Error('NanoHost result-only cleanup dispatcher is unavailable.');
    }
    this.cleanupRecoveryResults.set(identity.packageSnapshotId, result);
    return false;
  }

  /** Joins a registered predecessor-Epoch result without authorizing a new cleanup. */
  public async awaitCleanupRecoveryResult(
    identity: WorkerGovernanceBackendSessionIdentity
  ): Promise<void> {
    await this.cleanupRecoveryResults
      .get(identity.packageSnapshotId)
      ?.finally(() => this.cleanupRecoveryResults.delete(identity.packageSnapshotId));
  }

  /** Projects a correlated physical deletion to every live owner of that exact instance. */
  private markProvedSandboxDeletion(bindingRef: string, originPhysicalEpoch: string): void {
    const scopes = new Set([
      ...this.sharedSandboxes.values(),
      ...[...this.sessions.values()].map((session) => session.sharedHarness.sandbox),
    ]);
    for (const scope of scopes) {
      if (
        scope.sandboxBindingRef === bindingRef &&
        scope.originPhysicalEpoch === originPhysicalEpoch
      ) {
        scope.writerCleanupProved = true;
        scope.bridgeOpen = false;
      }
    }
  }

  /** Transfers every sole ready proof before a Sandbox-wide binding cascade, including idle siblings. */
  private async handoffSandboxHarnessHandleProofs(
    bindingRef: string,
    retirement?: Pick<
      NanoHostIdleSandboxEviction,
      'originPhysicalEpoch' | 'priorEpoch' | 'sandboxBindingRef'
    >
  ): Promise<void> {
    const bindings = this.readNanoHost(({ sqlite }) =>
      drizzle(sqlite).all(sql`
      SELECT b.launch_id AS launchId,
        b.harness_handle_id AS harnessHandleId,
        h.harness_instance_id AS harnessInstanceId, h.harness_binding_ref AS harnessBindingRef,
        h.harness_compatibility_key AS harnessCompatibilityKey, b.native_handle_digest AS nativeHandleDigest
      FROM harness_handles b JOIN harness_instance_records h ON h.harness_instance_id = b.harness_instance_id
      JOIN sandbox_runtime_records s ON s.sandbox_runtime_id = h.sandbox_runtime_id
      WHERE s.sandbox_binding_ref = ${bindingRef} AND b.native_handle_state = 'ready'
    `)
    ) as Array<Omit<NanoHostHarnessContinuityInspection, 'reusable'>>;
    for (const binding of bindings) {
      const candidates = [...this.sessions.values()].filter(
        (session) =>
          session.harnessHandleId === binding.harnessHandleId &&
          session.harnessBindingRef === binding.harnessBindingRef
      );
      const live =
        candidates.find((session) => session.acceptedProofUnrecorded) ??
        candidates.find((session) => session.recordNativeHandleDigest);
      // The recorder already acknowledged this immutable ready proof in this process.
      if (live?.acceptedProofUnrecorded === false) continue;
      if (live?.recordNativeHandleDigest && binding.nativeHandleDigest) {
        await this.recordAcceptedNativeHandleDigest(live, binding.nativeHandleDigest);
      } else {
        await this.handoffDurableHarnessHandleProof(
          { ...binding, reusable: false },
          undefined,
          retirement
        );
      }
    }
  }

  /** Completes Core handoff after known physical deletion; a failed transfer retains and fences its rows. */
  private async finishProvedSandboxCleanup(
    scope: NanoHostSharedSandbox,
    workspaceReadback: Set<string>
  ): Promise<void> {
    try {
      await this.handoffSandboxHarnessHandleProofs(scope.sandboxBindingRef);
      const hasBinding = Boolean(
        this.readNanoHost((owner) =>
          getWorkerStorageBindingForSandbox(owner, {
            sandboxBindingRef: scope.sandboxBindingRef,
          })
        )
      );
      if (hasBinding) {
        // A8: releaseWorkerStorageForSandbox atomically commits Sandbox S12 (Stopped) + Volume V2 in one transaction.
        await this.releaseWorkerStorageForSandbox(scope.sandboxBindingRef, {
          workspaceCleanupReadbackVerified: workspaceReadback instanceof Set,
          proofKind: scope.writerCleanupProved ? 'stopped_ack' : undefined,
        });
      } else {
        await removeNanoHostSandboxRuntimeByBinding(this.harnessWriter(), scope.sandboxBindingRef);
      }
      if (
        this.sharedSandboxes.get(scope.sandboxCompatibilityKey)?.sandboxBindingRef ===
        scope.sandboxBindingRef
      )
        this.forgetSharedSandbox(scope.sandboxCompatibilityKey);
    } catch (error) {
      await fenceNanoHostSandboxRuntime(this.harnessWriter(), {
        sandboxBindingRef: scope.sandboxBindingRef,
        timestamp: new Date().toISOString(),
      });
      throw error;
    }
  }

  /** Selects bridge close only when the original attachment needed by its scoped command is known. */
  private shouldCloseOriginalBridge(
    identity: WorkerGovernanceBackendSessionIdentity,
    session?: { readonly sharedHarness: { readonly sandbox: { readonly bridgeOpen: boolean } } }
  ): boolean {
    if (session) return session.sharedHarness.sandbox.bridgeOpen;
    const durableSandbox = this.findDurableSandboxBinding(identity);
    return (
      !!durableSandbox &&
      !!this.readNanoHost((owner) =>
        getWorkerStorageBindingForSandbox(owner, {
          sandboxBindingRef: durableSandbox.sandboxBindingRef,
        })
      )
    );
  }

  /** Selects the first fixed command. The queue compares this selection after preparation. */
  public firstClaimedCleanupOperation(
    identity: WorkerGovernanceBackendSessionIdentity
  ): 'bridge.close' | 'sandbox.delete' {
    if (this.livePartialMaterializations.has(identity.packageSnapshotId)) return 'sandbox.delete';
    return this.shouldCloseOriginalBridge(identity, this.sessions.get(identity.packageSnapshotId))
      ? 'bridge.close'
      : 'sandbox.delete';
  }

  /** Runs the original physical owner and returns its exact positive receipt evidence. */
  public async cleanupClaimedBackendSession(
    identity: WorkerGovernanceBackendSessionIdentity,
    carriage: NanoHostCleanupCarriage
  ): Promise<NanoHostClaimedCleanupResult> {
    const anchor = this.findDurableBackendSession(identity);
    if (!anchor) throw new Error('NanoHost recovery cleanup has no exact Native anchor.');
    if (carriage.target.physicalEpoch !== anchor.originPhysicalEpoch) {
      // A qualified successor proves the older-origin incarnation absent; no Delete is sent.
      const creator = this.readNanoHost((native) => readNanoHostCreatorForSession(native, anchor));
      const qualification =
        creator &&
        readPriorEpochQualification(
          {
            coreDb: this.coreDb,
            readFence: readAppliedNanoHostPhysicalEpochFence,
            readNanoHost: this.readNanoHost.bind(this),
          },
          creator,
          carriage.target
        );
      if (!qualification) throw new NanoHostCleanupFencePendingError();
      const attempt = requireSchedulerExecutionAttempt(this.coreDb, anchor.attemptId);
      if (attempt.fenceRef !== null && attempt.fenceRef !== qualification.fenceRef)
        throw new NanoHostCleanupFencePendingError();
      if (attempt.phase === 'closing') {
        carriage.assertCurrent();
        await commitClosingSchedulerAttemptFence(
          this.coreDb,
          schedulerExecutionCorrelation(attempt),
          qualification.fenceRef
        );
      }
      // This read-only arm does not release the physical claim or publish terminal cleanup.
      return { kind: 'epoch-qualified', qualification };
    }
    if (this.liveClaimedCleanup.has(identity.packageSnapshotId))
      throw new Error('NanoHost cleanup already has a live claim owner.');
    const captureObservers = new Map<string, ReturnType<typeof observeWorkspaceCaptureWrites>>();
    this.liveClaimedCleanup.set(identity.packageSnapshotId, { carriage, captureObservers });
    let proof: NanoHostClaimedCleanupResult | undefined;
    try {
      await this.cleanupSession(identity, {
        failedCloseout: true,
        wholeSandbox: true,
        recovery: {
          carriage,
          prove: (result) => {
            proof = result;
          },
        },
      });
    } finally {
      for (const observer of captureObservers.values()) observer.release();
      this.liveClaimedCleanup.delete(identity.packageSnapshotId);
    }
    if (!proof) throw new Error('NanoHost cleanup has no correlated physical result.');
    return proof;
  }

  /** Clears Turn staging and retains its inspected cleanup handle through the release fence. */
  public async cleanupSession(
    identity: WorkerGovernanceBackendSessionIdentity,
    options?: {
      readonly failedCloseout: boolean;
      readonly wholeSandbox?: boolean;
      readonly resumeAbandonedCapture?: true;
      readonly recovery?: {
        readonly carriage: NanoHostCleanupCarriage;
        readonly prove: (proof: NanoHostClaimedCleanupResult) => void;
      };
    }
  ): Promise<void> {
    const recovery = options?.recovery;
    recovery?.carriage.assertCurrent();
    const attemptId = this.requireAttemptId(identity.packageSnapshotId);
    const session = this.sessions.get(identity.packageSnapshotId);
    const { anchor, stopped } = this.readNanoHost((native) => {
      const anchor = getWorkerBackendSession(native, attemptId);
      return {
        anchor,
        stopped: options?.wholeSandbox && anchor && hasStoppedParticipantRun(native, anchor),
      };
    });
    const closed =
      anchor && requireSchedulerExecutionAttempt(this.coreDb, attemptId).phase === 'closed';
    if (closed && options?.wholeSandbox && !recovery && !this.findDurableSandboxBinding(identity)) {
      // A completed idle Stop is admissible recovery evidence; missing residency alone is not.
      if ((await this.idleCleanup.inspect(identity))?.kind === 'idle-deleted') return;
      throw new NanoHostCleanupFencePendingError();
    }
    if (
      anchor &&
      closed &&
      !recovery?.carriage.cleanupOnly &&
      hasIdleCleanupExecution(
        this.coreDb,
        anchor,
        this.readNanoHost((native) => readNanoHostCreatorForSession(native, anchor))
      )
    ) {
      const retained = recovery && (await this.idleCleanup.inspect(identity));
      if (!retained) await this.idleCleanup.join(identity);
      if (recovery) {
        const proof = retained || (await this.idleCleanup.inspect(identity));
        if (proof) recovery.prove(proof);
      }
      this.workerControlGateway?.unregisterSession(identity.packageSnapshotId);
      this.sessions.delete(identity.packageSnapshotId);
      return;
    }
    const durableSandbox = this.findDurableSandboxBinding(identity);
    if (closed && options?.wholeSandbox && !options.failedCloseout && !recovery && durableSandbox) {
      if (stopped && durableSandbox.lifecycleState === 'stopped') return;
      const bindingRef = durableSandbox.sandboxBindingRef;
      this.requireRc2SoleParticipantStop(identity.launchId, bindingRef);
      await drainNanoHostSandboxAdmission(this.harnessWriter(), {
        sandboxBindingRef: bindingRef,
        originPhysicalEpoch: durableSandbox.originPhysicalEpoch,
      });
      this.requireRc2SoleParticipantStop(identity.launchId, bindingRef);
      const stop = await this.deleteSandbox(
        identity,
        { attemptId, sandboxId: durableSandbox.sandboxRuntimeId },
        this.shouldCloseOriginalBridge(identity, session),
        durableSandbox.originPhysicalEpoch
      );
      if (stop?.kind !== 'idle-deleted') throw new NanoHostCleanupFencePendingError();
      return;
    }
    const durableBackend =
      session || durableSandbox ? null : this.findDurableBackendSession(identity);
    // A journaled Create preparation has its own receipt and cleanup claim owner.
    // Generic result-only recovery cannot register a Delete that has never been claimed.
    if (durableBackend && !recovery) {
      const attempt = requireSchedulerExecutionAttempt(this.coreDb, attemptId);
      if (attempt.phase !== 'closed' && attempt.deadline === null && attempt.operationId) {
        const workspace = openAdmittedWorkspaceReadDb(this.coreDb.dataRoot, attempt.workspaceId);
        try {
          if (readCreateOccurrence(workspace, attempt)?.requestId === attempt.operationId)
            throw new NanoHostCleanupFencePendingError();
        } finally {
          workspace.sqlite.close();
        }
      }
    }
    const durableCleanupFailure =
      durableBackend?.state === 'cleanup-failed' ? durableBackend : null;
    const pendingStorage =
      durableBackend?.state === 'cleanup-pending'
        ? this.findWorkerStorageForFailedMaterialization(durableBackend)
        : null;
    const disposedCaptures = await this.assertWorkspaceCaptureSettled(
      session?.sharedHarness.sandbox.sandboxBindingRef ??
        durableSandbox?.sandboxBindingRef ??
        durableBackend?.sandboxBindingRef ??
        null,
      recovery?.carriage.captureReadOnly ? 'require-source-absent' : 'settle',
      // A restart resume disposes the Worker's turn capture; a live release owns its release capture.
      options?.resumeAbandonedCapture ? 'turn-end' : 'release'
    );
    const abandonedCapture = disposedCaptures.has(attemptId);
    if (
      options?.resumeAbandonedCapture &&
      (!abandonedCapture ||
        !anchor ||
        anchor.state !== 'cleanup-pending' ||
        !this.matchesDurableBackendSessionIdentity(anchor, identity) ||
        !durableSandbox ||
        durableSandbox.sandboxBindingRef !== anchor.sandboxBindingRef ||
        durableSandbox.originPhysicalEpoch !== anchor.originPhysicalEpoch)
    )
      throw new WorkspaceCaptureRecoveryRequired(
        'Original disposed capture cleanup is unavailable.'
      );
    recovery?.carriage.assertCurrent();
    let retainUnrecordedProof = false;
    try {
      const epoch =
        session?.sharedHarness.sandbox.originPhysicalEpoch ??
        durableSandbox?.originPhysicalEpoch ??
        (
          this.readNanoHost(({ sqlite }) =>
            sqlite
              .prepare(
                'SELECT origin_physical_epoch AS epoch FROM worker_backend_sessions WHERE attempt_id = ?'
              )
              .get(attemptId)
          ) as { epoch: string } | undefined
        )?.epoch;
      if (
        recovery &&
        (!anchor ||
          epoch !== anchor.originPhysicalEpoch ||
          (durableSandbox && durableSandbox.sandboxBindingRef !== anchor.sandboxBindingRef))
      )
        throw new Error('NanoHost cleanup no longer owns the original physical Sandbox.');
      const provedScope = [
        session?.sharedHarness.sandbox,
        ...[...this.sessions.values()].map((candidate) => candidate.sharedHarness.sandbox),
      ].find(
        (scope) =>
          scope?.writerCleanupProved &&
          scope.runtimeTargetId === identity.runtimeTargetId &&
          scope.originPhysicalEpoch === epoch &&
          scope.sandboxId === nanoHostIncarnationIdFromBackendSessionId(identity.backendSessionId)
      );
      if (provedScope) {
        try {
          await this.finishProvedSandboxCleanup(provedScope, disposedCaptures);
        } catch (error) {
          retainUnrecordedProof = !!session;
          throw error;
        }
        return;
      }
      if (session?.acceptedProofUnrecorded) {
        // The binding row is the only retained copy. Do not close, delete, or drop this session.
        retainUnrecordedProof = true;
        await drainNanoHostHarnessAdmission(this.harnessWriter(), {
          harnessBindingRef: session.harnessBindingRef,
          timestamp: new Date().toISOString(),
        });
        throw new Error(
          'NanoHost accepted native ready proof could not be recorded before cleanup.'
        );
      }
      // A no-effect closing attempt has no authority to clean a shared resident or its idle AS.
      const attempt = requireSchedulerExecutionAttempt(this.coreDb, attemptId);
      const untouchedResident = Boolean(
        (session || durableSandbox) &&
          attempt.backendId === this.id &&
          attempt.launchId === identity.launchId &&
          attempt.inputRef === identity.packageSnapshotId &&
          ['closing', 'closed'].includes(attempt.phase) &&
          ['unknown', 'not_accepted'].includes(attempt.disposition) &&
          attempt.operationId === null &&
          attempt.deadline === null &&
          !this.readNanoHost(({ sqlite }) =>
            drizzle(sqlite).get(
              sql`SELECT 1 FROM harness_residency WHERE occupied_attempt_id = ${attemptId}`
            )
          ) &&
          this.readNanoHost(
            ({ sqlite }) =>
              !sqlite
                .prepare(`SELECT 1 FROM worker_backend_sessions WHERE attempt_id = ?
               AND (worker_route_binding_json IS NOT NULL OR worker_recovery_json IS NOT NULL)`)
                .get(attemptId)
          )
      );
      if (this.failedPreSandboxPreparations.has(identity.packageSnapshotId) || untouchedResident)
        return;
      if (
        durableSandbox &&
        nanoHostIncarnationIdFromBackendSessionId(identity.backendSessionId) !==
          durableSandbox.sandboxRuntimeId
      )
        throw new Error('NanoHost cleanup identity contradicts its physical Sandbox.');
      // A retained idle invocation can consume its actual result without renewed contact.
      // Missing result evidence keeps the original hold for the covering-release owner.
      if (
        !session &&
        durableSandbox &&
        (durableSandbox.cleanupState === 'unknown' ||
          (durableSandbox.drainState === 'draining' &&
            requireSchedulerExecutionAttempt(this.coreDb, attemptId).phase === 'closed' &&
            this.readCurrentPhysicalEpoch(identity.runtimeTargetId) !==
              durableSandbox.originPhysicalEpoch))
      ) {
        if (
          durableSandbox.cleanupState === 'unknown' &&
          ((durableSandbox.lifecycleState !== 'failed' &&
            durableSandbox.lifecycleState !== 'lost') ||
            durableSandbox.healthState !== 'unknown' ||
            durableSandbox.drainState !== 'draining')
        ) {
          throw new Error('NanoHost unknown cleanup fence is contradictory.');
        }
        const resultOnly =
          requireSchedulerExecutionAttempt(this.coreDb, attemptId).phase === 'closed' &&
          this.readCurrentPhysicalEpoch(identity.runtimeTargetId) ===
            durableSandbox.originPhysicalEpoch
            ? (this.cleanupRecoveryResults.get(identity.packageSnapshotId) ??
              this.createCleanupRecoveryResult(identity, durableSandbox.originPhysicalEpoch))
            : null;
        if (resultOnly) {
          this.cleanupRecoveryResults.set(identity.packageSnapshotId, resultOnly);
        } else {
          throw new NanoHostCleanupFencePendingError(durableSandbox.originPhysicalEpoch);
        }
      }
      if (durableCleanupFailure) {
        throw new NanoHostCleanupFencePendingError();
      }
      const livePartial = this.livePartialMaterializations.get(identity.packageSnapshotId);
      if (!session && livePartial) {
        const proof = await this.cleanupLivePartialMaterialization(
          identity,
          livePartial,
          pendingStorage,
          recovery?.carriage
        );
        if (proof) recovery?.prove(proof);
        return;
      }
      const launchId = session?.environmentPackage.scope.launchId;
      const closeUnprovedOwner =
        !!session &&
        session.turnStarted &&
        !session.terminalInspectionComplete &&
        !!session.cleanupOwnershipRequired &&
        !!launchId &&
        session.sharedHarness.bindings.has(launchId);
      // Draining forbids retaining reusable residency. An unsettled sibling also bars the rc2
      // whole Stop from serving as this member's disposition.
      const closeInspectedBinding =
        !!session &&
        session.turnStarted &&
        session.terminalInspectionComplete &&
        (!session.nativeSessionReusable ||
          !!options?.failedCloseout ||
          this.findDurableSandboxBinding(identity)?.drainState === 'draining') &&
        !!launchId &&
        session.sharedHarness.bindings.has(launchId);
      let widenCleanup = abandonedCapture || options?.wholeSandbox === true;
      let recheckSoleParticipant: (() => void) | undefined;
      const wantsMemberStop =
        closeUnprovedOwner ||
        closeInspectedBinding ||
        !(session?.turnStarted && session.terminalInspectionComplete);
      if (!widenCleanup && wantsMemberStop && session) {
        const resident = session.sharedHarness.sandbox;
        const member = session.environmentPackage.scope.launchId;
        // Neither local close nor a process locator supplies physical member disposition in rc2.
        // Keep capture and routing evidence if the original cannot take the exact whole Stop.
        retainUnrecordedProof = true;
        const retiredOwnUnused =
          this.retainedSandboxLaunchIds(resident.sandboxBindingRef).length === 0 &&
          this.readNanoHost(({ sqlite }) =>
            Boolean(
              drizzle(sqlite).get(sql`SELECT 1 FROM sandbox_participants
                WHERE attempt_id=${attemptId} AND state='disposed' LIMIT 1`)
            )
          );
        recheckSoleParticipant = retiredOwnUnused
          ? () => {
              if (this.retainedSandboxLaunchIds(resident.sandboxBindingRef).length !== 0)
                throw new OperationError(
                  'cleanup_unresolved',
                  'NanoHost cannot prove a member Stop without the sole original participant.',
                  409
                );
            }
          : () => this.requireRc2SoleParticipantStop(member, resident.sandboxBindingRef);
        recheckSoleParticipant();
        await drainNanoHostSandboxAdmission(this.harnessWriter(), {
          sandboxBindingRef: resident.sandboxBindingRef,
          originPhysicalEpoch: resident.originPhysicalEpoch,
        });
        recheckSoleParticipant();
        if (session.turnStarted) await this.collectWorkspaceSnapshot(session, 'release');
        widenCleanup = true;
      } else if (!session) {
        widenCleanup = true;
      }
      if (widenCleanup) {
        let awaitingCleanupResult = false;
        let stopAcknowledged = false;
        try {
          const cleanupInput = {
            attemptId: attemptId,
            sandboxId:
              session?.sharedHarness.sandbox.sandboxId ??
              nanoHostIncarnationIdFromBackendSessionId(identity.backendSessionId),
          };
          const recoveryResult =
            !session && !recovery && !options?.resumeAbandonedCapture
              ? (this.cleanupRecoveryResults.get(identity.packageSnapshotId) ??
                this.createCleanupRecoveryResult(
                  identity,
                  this.requireCleanupOriginPhysicalEpoch(
                    identity,
                    durableSandbox?.originPhysicalEpoch
                  )
                ))
              : null;
          if (recoveryResult) {
            awaitingCleanupResult = true;
            const retained = await recoveryResult.finally(() =>
              this.cleanupRecoveryResults.delete(identity.packageSnapshotId)
            );
            const retainedResult = requireNanoHostResultObject(retained.result);
            awaitingCleanupResult = false;
            stopAcknowledged =
              retained.kind === 'sandbox.delete' && retainedResult.state === 'deleted';
            if (stopAcknowledged && durableSandbox)
              this.markProvedSandboxDeletion(
                durableSandbox.sandboxBindingRef,
                durableSandbox.originPhysicalEpoch
              );
            if (retained.kind === 'bridge.close') {
              if (durableSandbox)
                await drainNanoHostSandboxAdmission(this.harnessWriter(), {
                  sandboxBindingRef: durableSandbox.sandboxBindingRef,
                  originPhysicalEpoch: durableSandbox.originPhysicalEpoch,
                });
              const result = await this.effect(
                identity,
                attemptId,
                'sandbox.delete',
                cleanupInput,
                durableSandbox?.originPhysicalEpoch
              );
              stopAcknowledged = result.state === 'deleted';
            }
          } else {
            const proof = await this.deleteSandbox(
              identity,
              cleanupInput,
              this.shouldCloseOriginalBridge(identity, session),
              durableSandbox?.originPhysicalEpoch,
              recovery?.carriage,
              options?.resumeAbandonedCapture,
              undefined,
              recheckSoleParticipant
            );
            stopAcknowledged = proof?.kind === 'deleted' || proof?.kind === 'idle-deleted';
            if (proof) recovery?.prove(proof);
            if (
              recovery &&
              proof &&
              requireSchedulerExecutionAttempt(this.coreDb, attemptId).phase === 'closed'
            )
              return;
          }
        } catch (error) {
          // A result-only wait accounts for a previously uncertain dispatch, never a new cleanup effect.
          if (awaitingCleanupResult && durableSandbox) {
            await fenceNanoHostSandboxRuntime(this.harnessWriter(), {
              sandboxBindingRef: durableSandbox.sandboxBindingRef,
              timestamp: new Date().toISOString(),
            });
          }
          if (session) {
            session.nativeSessionReusable = false;
            this.forgetSharedSandbox(session.sharedHarness.sandbox.sandboxCompatibilityKey);
          }
          throw error;
        }
        if (session) {
          try {
            await this.finishProvedSandboxCleanup(session.sharedHarness.sandbox, disposedCaptures);
            retainUnrecordedProof = false;
          } catch (error) {
            retainUnrecordedProof = true;
            throw error;
          }
        } else if (durableSandbox) {
          await this.handoffSandboxHarnessHandleProofs(durableSandbox.sandboxBindingRef);
          await this.releaseWorkerStorageForSandbox(durableSandbox.sandboxBindingRef, {
            workspaceCleanupReadbackVerified: disposedCaptures instanceof Set,
            proofKind: stopAcknowledged ? 'stopped_ack' : undefined,
          });
          await removeNanoHostSandboxRuntimeByBinding(
            this.harnessWriter(),
            durableSandbox.sandboxBindingRef
          );
        } else {
          await this.releaseWorkerStorageForFailedMaterialization(pendingStorage);
        }
      }
    } finally {
      if (!retainUnrecordedProof) {
        for (const stagingPath of session?.retainedStagingPaths ?? []) {
          await removeNanoHostStagedExport(stagingPath).catch(() => undefined);
        }
        this.workerControlGateway?.unregisterSession(identity.packageSnapshotId);
        // The same Turn still owns its retained binding until its real release fence. A drain
        // can arrive during journal/projection publication after this cleanup returns.
        const retainForRelease =
          session?.turnStarted &&
          session.terminalInspectionComplete &&
          requireSchedulerExecutionAttempt(this.coreDb, attemptId).phase !== 'closed';
        if (!retainForRelease) this.sessions.delete(identity.packageSnapshotId);
      }
      this.failedPreSandboxPreparations.delete(identity.packageSnapshotId);
    }
  }

  /**
   * Runs the capture gate in the storage worker, then compares each verified receipt with its
   * original raw source. A root without a NanoHost owner keeps its Native records in Core.
   */
  private async verifyCaptureAtGate(input: NanoHostCaptureGateInput): Promise<void> {
    const owner = this.nanoHostOwner;
    if (owner?.state === 'unavailable') this.unavailableNanoHostRuntime();
    try {
      let captures: readonly VerifiedWorkspaceCapture[];
      const ownerV2 = (
        owner?.value as unknown as
          | { readonly v2?: AdmittedNanoHostTransportStorage['v2'] }
          | undefined
      )?.v2;
      if (ownerV2) {
        const read = await readNanoHostCaptureGateAsync(ownerV2, input);
        if (read.state === 'proved-absent') {
          throw new Error('Workspace capture anchor is absent.');
        }
        if (read.state !== 'value') {
          throw new Error(`Workspace capture gate unavailable (${read.state}).`);
        }
        captures = read.value;
      } else {
        captures = owner
          ? await owner.value.verifyCaptureAtGate(input)
          : this.verifyCoreCaptureAtGate(input);
      }
      await verifyWorkspaceCaptureSourcesAtGate(this.coreDb.dataRoot, captures);
    } catch (error) {
      throw new WorkspaceCaptureRecoveryRequired(
        'Original Workspace capture verification failed at destructive gate.',
        { cause: error }
      );
    }
  }

  /** A root without a NanoHost owner keeps its Native records in Core, so Main runs the gate. */
  private verifyCoreCaptureAtGate(input: NanoHostCaptureGateInput): VerifiedWorkspaceCapture[] {
    const anchors =
      'sandboxBindingRef' in input
        ? readNanoHostWorkspaceCaptureAnchors(this.coreDb, input.sandboxBindingRef)
        : [getWorkerBackendSession(this.coreDb, input.attemptId)];
    return anchors.flatMap((anchor) => {
      if (!anchor) throw new Error('Workspace capture anchor is absent.');
      const db = isScopeAdmitted(this.coreDb.dataRoot, 'workspace', anchor.workspaceId)
        ? openAdmittedWorkspaceReadDb(this.coreDb.dataRoot, anchor.workspaceId)
        : this.openRetiringWorkspaceDb(anchor.workspaceId);
      try {
        return verifyWorkspaceCaptureAtGateInDb(
          db,
          anchor,
          'requiredBoundary' in input ? input.requiredBoundary : undefined,
          'successorAttemptId' in input ? input.successorAttemptId : undefined
        );
      } finally {
        db.sqlite.close();
      }
    });
  }

  /** Checks exact durable backend keys, never a filesystem inventory or a replacement attachment. */
  private async assertWorkspaceCaptureSettled(
    sandboxBindingRef: string | null,
    mode: 'settle' | 'verify-receipt' | 'require-source-absent' = 'settle',
    boundary?: 'turn-end' | 'release' | 'successor' | 'launch',
    releaseReceipts?: { attemptId: string; receipt: NanoHostWorkspaceCleanupProof }[]
  ): Promise<Set<string>> {
    const disposed = new Set<string>();
    if (!sandboxBindingRef) return disposed;
    for (const anchor of this.readNanoHost((native) =>
      readNanoHostWorkspaceCaptureAnchors(native, sandboxBindingRef)
    )) {
      if (
        mode === 'require-source-absent' &&
        (await hasOriginalWorkspaceCaptureSource(this.coreDb.dataRoot, anchor))
      )
        throw new WorkspaceCaptureRecoveryRequired('Original Workspace capture is still present.');
      const admitted = isScopeAdmitted(this.coreDb.dataRoot, 'workspace', anchor.workspaceId);
      const db = admitted
        ? openAdmittedWorkspaceReadDb(this.coreDb.dataRoot, anchor.workspaceId)
        : this.openRetiringWorkspaceDb(anchor.workspaceId);
      try {
        if (
          await hasPendingWorkspaceCapture(
            this.coreDb,
            db,
            anchor,
            undefined,
            admitted ? this.sharedStore : undefined,
            mode !== 'settle'
              ? () => {
                  throw new WorkspaceCaptureRecoveryRequired(
                    'Original Workspace capture requires its publication owner.'
                  );
                }
              : undefined
          )
        )
          throw new WorkspaceCaptureRecoveryRequired(
            'Original Workspace capture requires durable recovery disposition.'
          );
        if (boundary && hasAbandonedWorkspaceCapture(db, anchor, boundary))
          disposed.add(anchor.attemptId);
        if (releaseReceipts) {
          const original = readRetainedNanoHostSubmission(this.coreDb, anchor.attemptId);
          const receipt =
            original &&
            this.readNanoHost(
              ({ sqlite }) =>
                readNanoHostRecoveryLease(sqlite, original.lease).proof.workspaceCleanup
            );
          if (receipt) releaseReceipts.push({ attemptId: anchor.attemptId, receipt });
        }
      } catch (error) {
        throw new WorkspaceCaptureRecoveryRequired(
          'Original Workspace capture proof is unavailable; recovery is required.',
          { cause: error }
        );
      } finally {
        db.sqlite.close();
      }
    }
    return disposed;
  }

  /** Acquires no publication right. Recheck this observation immediately before the actual write. */
  private async inspectClaimCapture(
    identity: WorkerGovernanceBackendSessionIdentity,
    binding: string | null
  ): Promise<() => void> {
    const claim = this.liveClaimedCleanup.get(identity.packageSnapshotId);
    if (!claim || !binding)
      throw new WorkspaceCaptureRecoveryRequired('Original capture authority is unavailable.');
    const readAnchors = () =>
      this.readNanoHost((native) => readNanoHostWorkspaceCaptureAnchors(native, binding));
    const anchors = readAnchors();
    if (
      !anchors.some(
        (anchor) =>
          anchor.packageSnapshotId === identity.packageSnapshotId &&
          anchor.backendSessionId === identity.backendSessionId
      )
    )
      throw new WorkspaceCaptureRecoveryRequired('Original capture authority is unavailable.');
    const checkpoints = anchors.map((anchor) => {
      const key = JSON.stringify([anchor.workspaceId, anchor.packageSnapshotId]);
      const observer =
        claim.captureObservers.get(key) ??
        observeWorkspaceCaptureWrites(this.coreDb.dataRoot, anchor);
      claim.captureObservers.set(key, observer);
      return observer.checkpoint();
    });
    const assertCurrent = () => {
      if (
        this.liveClaimedCleanup.get(identity.packageSnapshotId) !== claim ||
        !checkpoints.every((isCurrent) => isCurrent()) ||
        !isDeepStrictEqual(readAnchors(), anchors)
      )
        throw new WorkspaceCaptureRecoveryRequired(
          'Workspace capture changed before cleanup delivery.'
        );
    };
    assertCurrent();
    await this.assertWorkspaceCaptureSettled(binding, 'require-source-absent');
    return assertCurrent;
  }

  /** An idle journal can carry its own command only while no unresolved Native claim owns it. */
  private idleCleanupCarriage(
    identity: WorkerGovernanceBackendSessionIdentity,
    attemptId: string
  ): NanoHostCleanupCarriage | undefined {
    const live = this.liveClaimedCleanup.get(identity.packageSnapshotId)?.carriage;
    if (live) return live;
    const original = readRetainedNanoHostSubmission(this.coreDb, attemptId);
    if (
      original &&
      this.readNanoHost(({ sqlite }) => {
        const { session, proof } = readNanoHostRecoveryLease(sqlite, original.lease);
        return (
          ['cleanup-pending', 'cleanup-failed'].includes(session.state) && !!proof.cleanupOccurrence
        );
      })
    )
      throw new NanoHostCleanupFencePendingError();
  }

  /** Retains only the physical producer in the existing result map, never its later reconcile join. */
  private async idleCleanupEffect(
    identity: WorkerGovernanceBackendSessionIdentity,
    attemptId: string,
    operation: 'bridge.close' | 'sandbox.delete',
    input: Readonly<Record<string, unknown>>,
    originPhysicalEpoch?: string,
    predecessor?: ExecutionCandidate,
    cleanupCarriage = this.idleCleanupCarriage(identity, attemptId),
    incomingRetirementClaim?: IncomingRetirementClaim
  ): Promise<void> {
    const request = createNanoHostMemberEffectRequest(identity, attemptId, operation, input, () =>
      this.readNanoHost((native) =>
        readNanoHostCreatorForMember(native, identity.backendSessionId, attemptId)
      )
    );
    const result = this.effect(
      identity,
      attemptId,
      operation,
      input,
      originPhysicalEpoch,
      undefined,
      predecessor,
      async () => () => {
        if (!cleanupCarriage && this.idleCleanupCarriage(identity, attemptId))
          throw new NanoHostCleanupFencePendingError();
      },
      undefined,
      cleanupCarriage,
      undefined,
      incomingRetirementClaim
    ).then((result) => ({ kind: operation, result }));
    this.cleanupRecoveryResults.set(identity.packageSnapshotId, result);
    try {
      await result;
    } finally {
      if (this.cleanupRecoveryResults.get(identity.packageSnapshotId) === result) {
        this.cleanupRecoveryResults.delete(identity.packageSnapshotId);
        // Clearing a posted original can expose its committed continuation. A pre-intent
        // refusal has no commit to rediscover and must not schedule its own retry.
        if (
          this.coreDb.sqlite.open &&
          this.coreDb.sqlite
            .prepare('SELECT 1 FROM control_executions WHERE id = ?')
            .get(`idle-cleanup:${request.requestId}`)
        )
          this.idleCleanup.onCommit();
      }
    }
  }

  /** Executes exactly one selected leaf, with no normal cleanup classifier or recursive join. */
  public async advanceIdleCleanup(selection: IdleCleanupSelection): Promise<void> {
    const { identity, candidate, originPhysicalEpoch, sandboxBindingRef } = selection;
    // This includes the original first delivery and registered result-only waiters.
    if (this.cleanupRecoveryResults.has(identity.packageSnapshotId)) return;
    const attemptId = this.requireAttemptId(identity.packageSnapshotId);
    const anchor = this.readNanoHost((native) => getWorkerBackendSession(native, attemptId));
    const resident = this.findDurableSandboxBinding(identity);
    const refusal = readSandboxReleaseRefusalFence(
      this.coreDb,
      sandboxBindingRef,
      identity.runtimeTargetId,
      originPhysicalEpoch,
      attemptId
    );
    if (
      !anchor ||
      !resident ||
      !isDeepStrictEqual(this.durableBackendSessionIdentity(anchor), identity) ||
      resident.sandboxBindingRef !== sandboxBindingRef ||
      resident.originPhysicalEpoch !== originPhysicalEpoch ||
      (!refusal && requireSchedulerExecutionAttempt(this.coreDb, attemptId).phase !== 'closed')
    )
      throw new Error('Selected idle cleanup has no exact current resident.');
    const sending = selection.action === 'delete' || selection.action === 'retire-refusal';
    const carriage = sending
      ? this.idleCleanupCarriage(identity, attemptId)
      : this.liveClaimedCleanup.get(identity.packageSnapshotId)?.carriage;
    const workspaceCleanupReceipts: {
      attemptId: string;
      receipt: NanoHostWorkspaceCleanupProof;
    }[] = [];
    await this.assertWorkspaceCaptureSettled(
      sandboxBindingRef,
      carriage?.captureReadOnly ? 'require-source-absent' : 'settle',
      undefined,
      selection.action === 'release' ? workspaceCleanupReceipts : undefined
    );
    const root = readExecutionJournalRoot(this.coreDb, candidate.ref.execution);
    const originalRefusal = refusal && isDeepStrictEqual(refusal, candidate);
    if (
      root.revision !== candidate.revision ||
      root.definitionVersion !==
        (originalRefusal
          ? CORE_SANDBOX_RELEASE_REFUSAL_DEFINITION
          : CORE_IDLE_CLEANUP_EXECUTION_DEFINITION)
    )
      throw new Error('Selected idle cleanup revision changed.');
    // A producer can become visible during the capture await; it keeps its original delivery.
    if (this.cleanupRecoveryResults.has(identity.packageSnapshotId)) return;
    const sameEpoch =
      this.readCurrentPhysicalEpoch(identity.runtimeTargetId) === originPhysicalEpoch;
    if (selection.action === 'retire-refusal') {
      if (!sameEpoch || !originalRefusal)
        throw new Error('Sandbox release refusal has no original retirement authority.');
      await this.idleCleanupEffect(
        identity,
        attemptId,
        'bridge.close',
        {
          attemptId,
          sandboxId: nanoHostIncarnationIdFromBackendSessionId(identity.backendSessionId),
        },
        originPhysicalEpoch,
        candidate,
        carriage
      );
      return;
    }
    if (selection.action === 'delete' || (selection.action === 'release' && sameEpoch)) {
      const reader = createExecutionStepJournalReader(this.coreDb, { kind: 'server' });
      const original = await reader.readInvocation(candidate.ref);
      const linked = await reader.readLinkedInspections(candidate.ref);
      if (
        original.state !== 'completed' ||
        original.carriage.operation !==
          (selection.action === 'delete' ? 'bridge.close' : 'sandbox.delete') ||
        original.control.outputRefs.length !== 1 ||
        !/^sha256:[0-9a-f]{64}$/.test(original.control.outputRefs[0]!) ||
        !linked.some(
          ({ inspection }) =>
            inspection.state === 'completed' &&
            inspection.control.kind === 'consume-receipt' &&
            inspection.ref.execution.executionId === candidate.ref.execution.executionId &&
            inspection.ref.stepId === `${candidate.ref.stepId}:consume` &&
            inspection.control.operationId === original.carriage.requestId &&
            isDeepStrictEqual(inspection.control.inputRefs, original.control.outputRefs) &&
            isDeepStrictEqual(inspection.control.outputRefs, original.control.outputRefs)
        )
      )
        throw new Error('Selected idle cleanup has no exact consumed physical proof.');
    }
    if (selection.action === 'delete') {
      await this.idleCleanupEffect(
        identity,
        attemptId,
        'sandbox.delete',
        {
          attemptId,
          sandboxId: nanoHostIncarnationIdFromBackendSessionId(identity.backendSessionId),
        },
        originPhysicalEpoch,
        candidate,
        carriage
      );
      return;
    }
    if (selection.action === 'result-only') {
      if (!this.sessionDispatch?.objectExchange)
        throw new Error('NanoHost object exchange is unavailable for cleanup recovery.');
      const row = this.coreDb.sqlite
        .prepare(`SELECT schema_version AS schemaVersion,
        parent_step_id AS parentStepId, control_json AS controlJson,
        invocation_json AS invocationJson, span_json AS spanJson
        FROM control_execution_steps WHERE execution_id = ? AND step_id = ?`)
        .get(candidate.ref.execution.executionId, candidate.ref.stepId) as {
        schemaVersion: number;
        parentStepId: string | null;
        controlJson: string;
        invocationJson: string;
        spanJson: string;
      };
      readRetainedV1(row, () => row);
      const invocation = JSON.parse(row.invocationJson);
      const control = JSON.parse(row.controlJson);
      const operation = invocation.carriage.operation;
      if (operation !== 'bridge.close' && operation !== 'sandbox.delete')
        throw new Error('Selected idle cleanup result kind is invalid.');
      const intent = decodeExecutionJournalIntent(
        encodeExecutionJournalValue({
          execution: {
            ref: root.ref,
            definitionVersion: root.definitionVersion,
            workId: root.workId,
            fingerprint: root.fingerprint,
            exclusionRefs: root.exclusionRefs,
            span: { ...root.span, endTimeUnixNano: null, status: { code: 'UNSET' } },
          },
          stepId: candidate.ref.stepId,
          parentStepId: row.parentStepId,
          parent: invocation.parent,
          carriage: invocation.carriage,
          inspectedStep: null,
          control: { ...control, outputRefs: [] },
          span: { ...JSON.parse(row.spanJson), endTimeUnixNano: null, status: { code: 'UNSET' } },
        })
      );
      const result = recoverTurnSandboxCleanup(this.sessionDispatch.objectExchange, {
        identity,
        operation,
        originPhysicalEpoch,
        deleteRequestId: intent.carriage.requestId,
        ...(operation === 'sandbox.delete' ? { idleDeleteReceiptRequired: true as const } : {}),
        consumeResult: async (value) => {
          if (
            operation === 'sandbox.delete' &&
            value.failureCode !== 'effect_failed' &&
            (value.state !== 'deleted' ||
              value.proofKind !== 'exact' ||
              value.originPhysicalEpoch !== originPhysicalEpoch ||
              value.observingPhysicalEpoch !== originPhysicalEpoch ||
              value.incarnationId !==
                nanoHostIncarnationIdFromBackendSessionId(anchor.backendSessionId) ||
              value.sandboxId !== value.incarnationId)
          )
            throw new Error('Retained Sandbox delete result disagrees with its original binding.');
          if (operation === 'sandbox.delete') return;
          const { resourceSummary: _diagnostic, stagingPath: _temporary, ...core } = value;
          await this.settleIdleCleanupJournal(
            intent,
            value.failureCode === 'effect_failed' ? 'failed' : 'completed',
            commandInputHash(core)
          );
        },
      });
      this.cleanupRecoveryResults.set(identity.packageSnapshotId, result);
      void result
        .then(
          () => {
            if (this.cleanupRecoveryResults.get(identity.packageSnapshotId) === result)
              this.cleanupRecoveryResults.delete(identity.packageSnapshotId);
            this.idleCleanup.onCommit();
          },
          async () => {
            if (this.cleanupRecoveryResults.get(identity.packageSnapshotId) !== result) return;
            this.cleanupRecoveryResults.delete(identity.packageSnapshotId);
            if (!this.coreDb.sqlite.open) return;
            await fenceNanoHostSandboxRuntime(this.harnessWriter(), {
              sandboxBindingRef,
              timestamp: new Date().toISOString(),
            });
          }
        )
        .catch(() => {});
      return;
    }
    if (!sameEpoch) throw new NanoHostCleanupFencePendingError();
    this.markProvedSandboxDeletion(sandboxBindingRef, originPhysicalEpoch);
    const storage = this.readNanoHost((owner) =>
      getWorkerStorageBindingForSandbox(owner, { sandboxBindingRef })
    );
    try {
      let workspaceFence:
        | Awaited<ReturnType<typeof fenceWorkerTurnTerminalPublication>>
        | undefined;
      if (refusal) {
        const workspace = openAdmittedWorkspaceReadDb(this.coreDb.dataRoot, anchor.workspaceId);
        try {
          workspaceFence = await fenceWorkerTurnTerminalPublication(
            this.sharedStore ?? new FsStore({ dataRoot: this.coreDb.dataRoot }),
            workspace,
            { turnId: anchor.turnId, attemptId, refusalRef: refusal.ref.execution.executionId }
          );
        } finally {
          workspace.sqlite.close();
        }
      }
      await this.handoffSandboxHarnessHandleProofs(sandboxBindingRef, {
        sandboxBindingRef,
        originPhysicalEpoch,
        priorEpoch: !sameEpoch,
      });
      if (refusal && workspaceFence) {
        const owner = this.nanoHostOwner;
        const handoff = owner?.state === 'ready' && owner.value.releaseRefusal;
        if (!handoff) throw new NanoHostCleanupFencePendingError();
        await handoff.handoff(
          { kind: 'sandbox-release-refusal-handoff', ref: refusal.ref, workspaceFence },
          storage?.currentWorkSlotRef
            ? {
                storageRef: storage.storageRef,
                workSlotRef: storage.currentWorkSlotRef,
                attachmentGeneration: storage.attachmentGeneration,
                revision: storage.revision,
              }
            : null
        );
        this.forgetSharedSandbox(resident.sandboxCompatibilityKey);
        return;
      }
      const stop = this.readNanoHost((owner) => {
        const creator = readNanoHostCreatorForSession(owner, anchor);
        return creator && readConsumedIdleDelete(this.coreDb, anchor, creator);
      });
      if (!stop) throw new NanoHostCleanupFencePendingError();
      let storageInspectionRequestId: string | undefined;
      if (storage) {
        if (this.nanoHostOwner?.state !== 'ready' || !this.sessionDispatch)
          throw new NanoHostCleanupFencePendingError();
        const inspection = await this.nanoHostOwner.value.admitRetirementInspection?.({
          workspaceId: anchor.workspaceId,
          incarnationId: stop.result.incarnationId,
          targetId: stop.observer.targetId,
          originPhysicalEpoch,
          timestamp: new Date().toISOString(),
        });
        storageInspectionRequestId = workerEnvironmentEffectRequestId(
          stop.result.incarnationId,
          'storage.inspect'
        );
        if (inspection) {
          if (!this.sessionDispatch.objectExchange) throw new NanoHostCleanupFencePendingError();
          await this.sessionDispatch.objectExchange.runStorageObject({
            operation: 'storage.inspect',
            objectId: storageInspectionRequestId,
            retirementInspection: inspection,
            beforeDelivery: () => () => {
              const current = this.readNanoHost((owner) =>
                getWorkerStorageBinding(owner, { storageRef: inspection.storageRef })
              );
              if (
                !current ||
                current.currentSandboxBindingRef !== sandboxBindingRef ||
                current.workspaceId !== inspection.workspaceId ||
                current.revision !== inspection.revision ||
                current.attachmentGeneration !== inspection.attachmentGeneration ||
                current.scopeDigest !== inspection.scopeDigest ||
                current.layoutDigest !== inspection.layoutDigest
              )
                throw new NanoHostCleanupFencePendingError();
            },
            spec: {
              operation: 'inspect',
              storageRef: inspection.storageRef,
              attachmentGeneration: inspection.attachmentGeneration,
            },
          });
        }
      }
      const release = await removeNanoHostSandboxRuntimeByBinding(
        this.harnessWriter(),
        sandboxBindingRef,
        {
          hostDeleteReceipt: stop.result,
          workspaceCleanupReceipts,
          ...(storageInspectionRequestId ? { storageInspectionRequestId } : {}),
        }
      );
      if (release !== 'released') throw new NanoHostCleanupFencePendingError();
      this.forgetSharedSandbox(resident.sandboxCompatibilityKey);
    } catch (error) {
      // The refusal already fences carriage. Preserve its exact attached writer for replay.
      if (refusal) throw error;
      await fenceNanoHostSandboxRuntime(this.harnessWriter(), {
        sandboxBindingRef,
        timestamp: new Date().toISOString(),
      });
      throw error;
    }
  }

  /** Widens live cleanup through the bridge and Sandbox without returning capacity early. */
  private async deleteSandbox(
    identity: WorkerGovernanceBackendSessionIdentity,
    cleanupInput: { readonly attemptId: string; readonly sandboxId: string },
    bridgeOpen: boolean,
    retiringSandboxOrigin?: string,
    cleanupCarriage?: NanoHostCleanupCarriage,
    resumeAbandonedCapture?: true,
    incomingRetirementClaim?: IncomingRetirementClaim,
    recheckSoleParticipant?: () => void
  ): Promise<NanoHostClaimedCleanupResult | undefined> {
    recheckSoleParticipant?.();
    const anchor = this.readNanoHost((native) =>
      getWorkerBackendSession(native, cleanupInput.attemptId)
    );
    const resident = this.findDurableSandboxBinding(identity);
    await this.assertWorkspaceCaptureSettled(
      resident?.sandboxBindingRef ?? anchor?.sandboxBindingRef ?? null,
      cleanupCarriage?.captureReadOnly ? 'require-source-absent' : 'settle'
    );
    const origin = retiringSandboxOrigin ?? anchor?.originPhysicalEpoch;
    if (
      anchor &&
      !cleanupCarriage?.cleanupOnly &&
      requireSchedulerExecutionAttempt(this.coreDb, cleanupInput.attemptId).phase === 'closed'
    ) {
      if (
        !hasIdleCleanupExecution(
          this.coreDb,
          anchor,
          this.readNanoHost((native) => readNanoHostCreatorForSession(native, anchor))
        )
      )
        await this.idleCleanupEffect(
          identity,
          cleanupInput.attemptId,
          bridgeOpen ? 'bridge.close' : 'sandbox.delete',
          cleanupInput,
          origin,
          undefined,
          cleanupCarriage,
          incomingRetirementClaim
        );
      await this.idleCleanup.join(identity);
      return (await this.idleCleanup.inspect(identity)) ?? undefined;
    }
    // A refused idle close can widen only through the Core reservation above.
    if (incomingRetirementClaim) this.unavailableNanoHostRuntime();
    let proof: Extract<NanoHostClaimedCleanupResult, { kind: 'deleted' }> | undefined;
    for (const operation of [
      ...(bridgeOpen ? ['bridge.close' as const] : []),
      'sandbox.delete' as const,
    ]) {
      const result = await this.effect(
        identity,
        cleanupInput.attemptId,
        operation,
        cleanupInput,
        retiringSandboxOrigin,
        undefined,
        undefined,
        recheckSoleParticipant ? () => recheckSoleParticipant : undefined,
        undefined,
        cleanupCarriage,
        resumeAbandonedCapture
      );
      if (operation === 'sandbox.delete') {
        if (
          cleanupCarriage &&
          (result.sandboxId !== cleanupInput.sandboxId || result.state !== 'deleted')
        )
          throw new Error('NanoHost cleanup result contradicts its original delete command.');
        if (result.state !== 'deleted') continue;
        const { requestId } = createNanoHostMemberEffectRequest(
          identity,
          cleanupInput.attemptId,
          operation,
          cleanupInput,
          () =>
            this.readNanoHost((native) =>
              readNanoHostCreatorForMember(
                native,
                identity.backendSessionId,
                cleanupInput.attemptId
              )
            )
        );
        proof = { kind: 'deleted', requestId: requestId! };
      }
    }
    return proof;
  }

  /** Drops process-local projections after the physical Sandbox was deleted or fenced. */
  private forgetSharedSandbox(sandboxCompatibilityKey: string): void {
    this.sharedSandboxes.delete(sandboxCompatibilityKey);
    for (const [key, harness] of this.sharedHarnesses) {
      if (harness.sandbox.sandboxCompatibilityKey === sandboxCompatibilityKey) {
        delete harness.knownLoginClose;
        this.sharedHarnesses.delete(key);
      }
    }
  }

  /**
   * Deletes one Sandbox this process created but never published, then releases its exact reservation.
   *
   * @param identity Exact backend attempt that owns the partial creation.
   * @param partial Process-local create proof captured before session publication.
   * @param pendingStorage Reservation captured before the delete is awaited.
   * @throws Error when epoch, lineage, deletion, or the storage compare-and-swap is not proved.
   */
  private async cleanupLivePartialMaterialization(
    identity: WorkerGovernanceBackendSessionIdentity,
    partial: LivePartialSandboxMaterialization,
    pendingStorage: WorkerStorageBinding | null,
    carriage?: NanoHostCleanupCarriage
  ): Promise<Extract<NanoHostClaimedCleanupResult, { kind: 'deleted' }> | undefined> {
    if (partial.deleteDispatched) {
      throw new Error('NanoHost live partial Sandbox deletion is already dispatched.');
    }
    if (
      !pendingStorage ||
      pendingStorage.storageRef !== partial.storageRef ||
      pendingStorage.attachmentGeneration !== partial.attachmentGeneration ||
      pendingStorage.revision !== partial.expectedRevision ||
      pendingStorage.state !== 'attached' ||
      (pendingStorage.currentSandboxBindingRef !== null &&
        pendingStorage.currentSandboxBindingRef !== partial.sandboxBindingRef)
    ) {
      throw new Error(
        'NanoHost live partial storage reservation does not match cleanup ownership.'
      );
    }
    this.requireCurrentBackendPhysicalEpoch(identity, partial.originPhysicalEpoch);
    const input = { attemptId: partial.attemptId, sandboxId: partial.sandboxId };
    // This process created the partial Sandbox, so its Delete is keyed by the acting attempt.
    const deleteRequest = createNanoHostMemberEffectRequest(
      identity,
      partial.attemptId,
      'sandbox.delete',
      input,
      () =>
        this.readNanoHost((native) =>
          readNanoHostCreatorForMember(native, identity.backendSessionId, partial.attemptId)
        )
    );
    if (deleteRequest.input.leaseId !== partial.attemptId)
      throw new Error('NanoHost live partial Sandbox has another original creator.');
    partial.deleteDispatched = true;
    const result = await this.effect(
      identity,
      partial.attemptId,
      'sandbox.delete',
      input,
      partial.originPhysicalEpoch,
      undefined,
      undefined,
      undefined,
      undefined,
      carriage
    );
    if (carriage && (result.state !== 'deleted' || result.sandboxId !== partial.sandboxId))
      throw new Error('NanoHost cleanup result contradicts the live partial Sandbox.');
    await this.releaseWorkerStorageForFailedMaterialization(pendingStorage);
    this.livePartialMaterializations.delete(identity.packageSnapshotId);
    return carriage ? { kind: 'deleted', requestId: deleteRequest.requestId! } : undefined;
  }

  /** Releases an existing attachment after writer cleanup proof without reconstructing missing storage. */
  private async releaseWorkerStorageForSandbox(
    sandboxBindingRef: string,
    evidence: {
      readonly workspaceCleanupReadbackVerified: boolean;
      readonly proofKind: 'stopped_ack' | 'host_fence_or_watermark' | undefined;
    },
    expected?: WorkerStorageBinding | null
  ): Promise<WorkerStorageBinding | null> {
    const binding = this.readNanoHost((owner) =>
      getWorkerStorageBindingForSandbox(owner, { sandboxBindingRef })
    );
    await yieldToMain();
    if (!binding) {
      console.warn(
        'NanoHost Sandbox storage binding is missing after proved writer cleanup; retiring only the runtime projection.'
      );
      return null;
    }
    if (
      expected !== undefined &&
      (!expected ||
        binding.storageRef !== expected.storageRef ||
        binding.revision !== expected.revision ||
        binding.attachmentGeneration !== expected.attachmentGeneration)
    )
      throw new WorkerStorageBindingError(
        'revision_conflict',
        'Worker storage association changed before cleanup release.'
      );
    const { workspaceCleanupReadbackVerified, proofKind } = evidence;
    if (!workspaceCleanupReadbackVerified || !proofKind)
      throw new NanoHostCleanupFencePendingError();
    const released = await releaseWorkerStorageAttachment(
      this.coreDb,
      {
        attachmentGeneration: binding.attachmentGeneration,
        cleanupProved: true,
        expectedRevision: binding.revision,
        sandboxBindingRef,
        storageRef: binding.storageRef,
        workspaceCleanupReadbackVerified,
        proofKind,
      },
      this.idleSandboxLifecycle()?.releaseStorage
    );
    if (
      released.state !== 'idle' ||
      released.storageRef !== binding.storageRef ||
      released.attachmentGeneration !== binding.attachmentGeneration ||
      released.revision !== binding.revision + 1 ||
      released.currentSandboxBindingRef !== null
    )
      throw new NanoHostCleanupFencePendingError();
    return released;
  }

  /** Snapshots the sole active reservation, requiring exact Sandbox ownership for pending cleanup. */
  private findWorkerStorageForFailedMaterialization(
    session: WorkerBackendSessionRecord
  ): WorkerStorageBinding | null {
    const bindings = this.readNanoHost((owner) =>
      listWorkerStorageBindings(owner, {
        authorizeContributor: () => true,
        workspaceId: session.workspaceId,
      })
    ).filter(
      (binding) =>
        (binding.state === 'attached' || binding.state === 'unknown') &&
        binding.reservationLaunchId === session.launchId &&
        binding.currentThreadId === session.threadId &&
        binding.deploymentId === session.deploymentId &&
        binding.runtimeTargetId === session.runtimeTargetId
    );
    if (bindings.length > 1) {
      throw new Error(
        'NanoHost failed materialization matches more than one Worker storage binding.'
      );
    }
    const binding = bindings[0] ?? null;
    if (
      session.state === 'cleanup-pending' &&
      binding?.currentSandboxBindingRef != null &&
      binding.currentSandboxBindingRef !== session.sandboxBindingRef
    ) {
      throw new Error('Worker storage Sandbox binding contradicts cleanup ownership.');
    }
    return binding;
  }

  /** Releases only the captured attachment generation and revision after writer cleanup proof. */
  private async releaseWorkerStorageForFailedMaterialization(
    binding: WorkerStorageBinding | null
  ): Promise<WorkerStorageBinding | null> {
    if (!binding) return null;
    return await releaseWorkerStorageAttachment(
      this.coreDb,
      {
        attachmentGeneration: binding.attachmentGeneration,
        cleanupProved: true,
        expectedRevision: binding.revision,
        sandboxBindingRef: binding.currentSandboxBindingRef,
        storageRef: binding.storageRef,
      },
      this.storageTransitionWriter()
    );
  }

  /** Finds canonical nonclosed owners across per-Turn routes, excluding only this no-effect preparation. */
  private nonClosedSandboxAttempts(
    environmentPackage: {
      readonly scope: Pick<
        AgentEnvironmentPackagePreview['scope'],
        'workspaceId' | 'threadId' | 'turnId'
      >;
      readonly snapshotId: string;
    },
    runtimeTargetId: string,
    originPhysicalEpoch: string,
    incarnationId: string | undefined
  ): Array<{ attemptId: string; deadline: string | null }> {
    return this.readNanoHost((owner) =>
      nonClosedSandboxAttempts(
        this.coreDb,
        this.id,
        environmentPackage,
        runtimeTargetId,
        originPhysicalEpoch,
        incarnationId,
        owner
      )
    );
  }

  /** Reports capacity after preserving any retiring binding's proof, without runtime effects. */
  public async inspectMaterializationCapacity(
    environmentPackage: AgentEnvironmentPackagePreview
  ): Promise<'available' | 'capacity-saturated'> {
    // A held Worker Control restore can only refuse registration. Report the existing unavailable
    // result here, before any dispatch commit, Workspace intent or Sandbox effect exists to unwind.
    if (this.workerControlGateway?.restoreHeld()) return 'capacity-saturated';
    // B-P6 / B14 / D14: Wait for any in-flight target publication before inspecting Native state or idle slots.
    await waitForNanoHostTargetPublicationHelper(
      this.sessionDispatch?.readNativeStorage?.() ??
        (this.nanoHostOwner?.state === 'ready' ? this.nanoHostOwner.value : undefined)
    );
    const incoming = findSchedulerAdmissionForTurn(this.coreDb, environmentPackage.scope);
    const choice = incoming?.workerStorageChoice;
    const sandboxCompatibilityKey = nanoHostSandboxCompatibilityKey(environmentPackage);
    if (
      incoming &&
      choice?.kind !== 'fresh' &&
      environmentPackage.credentials.declarations.length === 0 &&
      this.nanoHostOwner?.state === 'ready' &&
      !this.sharedSandboxes.has(sandboxCompatibilityKey)
    ) {
      const selected = this.readNanoHost((owner) => {
        if (choice?.kind !== 'selected')
          return readNanoHostPreBindCensus(owner, { sandboxCompatibilityKey });
        const bindingRef = getWorkerStorageBinding(owner, choice)?.currentSandboxBindingRef;
        return bindingRef
          ? readNanoHostPreBindCensus(owner, { sandboxBindingRef: bindingRef })
          : null;
      });
      if (
        selected?.sandbox.sandboxCompatibilityKey === sandboxCompatibilityKey &&
        selected.binding &&
        selected.target
      ) {
        const { sandbox, binding, target, rows } = selected;
        const bindingRef = sandbox.sandboxBindingRef;
        if (sandbox.stopRequestId === `stop-adoption-unproved:${sandbox.sandboxRuntimeId}`)
          throw new WorkerGovernanceCapacityUnavailableError(
            'The original Sandbox is held after idle adoption was refused.',
            'placement'
          );
        // Validate the selected Volume revision before any witness can be queued.
        if (
          choice?.kind === 'selected' &&
          (choice.expectedRevision !== binding.revision ||
            choice.storageRef !== binding.storageRef ||
            choice.purpose !== 'work' ||
            (choice.reuseWorkSlotRef && choice.reuseWorkSlotRef !== binding.currentWorkSlotRef))
        )
          throw new WorkerStorageBindingError(
            'revision_conflict',
            'Original adopted Volume changed.'
          );
        const workspaceId = environmentPackage.scope.workspaceId;
        await yieldToMain();
        const currentAudience = binding.contributors.every.bind(
          binding.contributors,
          this.workerStorageAudienceAuthorizer(environmentPackage)
        );
        // Leave ineligible residents to the existing capacity and retirement paths.
        if (
          binding.state === 'attached' &&
          !binding.writerHold &&
          binding.workspaceId === environmentPackage.scope.workspaceId &&
          binding.currentSandboxBindingRef === bindingRef &&
          target.ready &&
          target.predecessorFenced &&
          sandbox.physicalEpoch === target.physicalEpoch &&
          sandbox.healthState === 'ready' &&
          sandbox.lifecycleState === 'open' &&
          sandbox.drainState === 'accepting' &&
          sandbox.cleanupState === 'clean' &&
          (this.readWithWorkspaceMembership
            ? await this.readWithWorkspaceMembership(workspaceId, currentAudience)
            : currentAudience())
        ) {
          const bootId = executionJournalProcessWitness();
          const receipts: { participantId: string; operationId: string; sequence: number }[] = [];
          const lifecycle = this.harnessTurnLifecycle();
          const witness = {
            membershipRevision: sandbox.membershipRevision,
            originPhysicalEpoch: sandbox.physicalEpoch,
            connectionGeneration: target.connectionGeneration,
            receipts,
          };
          const publish = {
            kind: 'sandbox.adopt-idle' as const,
            sandboxRuntimeId: sandbox.sandboxRuntimeId,
            storageRef: binding.storageRef,
            expectedStorageRevision: binding.revision,
            expectedAttachmentGeneration: binding.attachmentGeneration,
            bootId,
            witness,
            timestamp: new Date().toISOString(),
          };
          const writer = this.nanoHostOwner.value;
          const restoredSandbox: NanoHostSharedSandbox = {
            bridgeOpen: rows.length > 0,
            oneShotCredentials: false,
            providerComparisonValues: null,
            writerCleanupProved: false,
            imageDigest: sandbox.imageDigest,
            maxActiveTurns: sandbox.maxActiveTurns,
            originPhysicalEpoch: sandbox.physicalEpoch,
            runtimeTargetId: sandbox.runtimeTargetId,
            sandboxBindingRef: bindingRef,
            sandboxId: sandbox.sandboxRuntimeId,
            sandboxCompatibilityKey,
            sandboxIntegrationBindingRef: sandbox.sandboxIntegrationBindingRef,
            sandboxRuntimeId: sandbox.sandboxRuntimeId,
            workerStorageBinding: binding,
          };
          const restoredHarnesses: NanoHostSharedHarness[] = [];
          const originalMembers: Array<{
            member: (typeof rows)[number];
            inspection: NanoHostHarnessContinuityInspection & { nativeHandleDigest: string };
          }> = [];
          try {
            for (const member of rows) {
              if (
                member.participantState !== 'claimed' ||
                member.activeTurnCount !== 0 ||
                member.currentTurnId !== null ||
                member.cleanupState !== 'clean' ||
                !member.nativeHandleDigest ||
                !member.harnessInstanceId ||
                !member.harnessBindingRef ||
                !member.harnessCompatibilityKey ||
                !member.launchId ||
                !member.harnessHandleId
              )
                throw new NanoHostCleanupFencePendingError();
              const inspection = {
                launchId: member.launchId,
                harnessHandleId: member.harnessHandleId,
                harnessInstanceId: member.harnessInstanceId,
                harnessBindingRef: member.harnessBindingRef,
                harnessCompatibilityKey: member.harnessCompatibilityKey,
                nativeHandleDigest: member.nativeHandleDigest,
                reusable: false,
              };
              try {
                // Validate every retained package before queueing any read-only witness.
                const original = await this.readDurableHarnessHandle(inspection);
                const provenance = this.requireDurableHarnessHandleProvenance(
                  original.environmentPackage,
                  original.attemptId,
                  original.historical
                );
                if (
                  !original.ownerAdmitted ||
                  provenance.sandboxBindingRef !== bindingRef ||
                  provenance.harnessInstanceId !== inspection.harnessInstanceId ||
                  provenance.harnessHandleId !== inspection.harnessHandleId ||
                  provenance.nativeHandleDigest !== inspection.nativeHandleDigest
                )
                  throw new NanoHostCleanupFencePendingError();
              } catch {
                throw new WorkerGovernanceCapacityUnavailableError(
                  'The original Sandbox member proof is unavailable before adoption.',
                  'placement'
                );
              }
              originalMembers.push({ member, inspection });
            }
            for (const { member, inspection } of originalMembers) {
              await this.withHarnessOperationSlot(inspection.harnessInstanceId, async () => {
                const admittedUnixMs = Date.now();
                const deadlineMonotonicMs = performance.now() + NANO_HOST_HARNESS_RESULT_BUDGET_MS;
                const assertCurrent = () => {
                  const current = this.readNanoHost((owner) =>
                    readNanoHostPreBindCensus(owner, { sandboxBindingRef: bindingRef })
                  );
                  const queued = findSchedulerAdmissionForTurn(
                    this.coreDb,
                    environmentPackage.scope
                  );
                  const preparing = listSchedulerExecutionAttemptsForTurn(
                    this.coreDb,
                    environmentPackage.scope
                  ).find(
                    (attempt) =>
                      attempt.queueEntryId === incoming.queueEntryId && attempt.phase === 'open'
                  );
                  if (
                    !current ||
                    !isDeepStrictEqual(current.sandbox, sandbox) ||
                    !isDeepStrictEqual(current.binding, binding) ||
                    current.target?.connectionGeneration !== target.connectionGeneration ||
                    current.target?.physicalEpoch !== target.physicalEpoch ||
                    !current.target?.ready ||
                    !isDeepStrictEqual(
                      current.rows.map(
                        ({ operationState: _, nextSequence: _sequence, ...row }) => row
                      ),
                      rows.map(({ operationState: _, nextSequence: _sequence, ...row }) => row)
                    ) ||
                    Date.now() >= admittedUnixMs + NANO_HOST_HARNESS_RESULT_BUDGET_MS ||
                    performance.now() >= deadlineMonotonicMs ||
                    queued?.queueEntryId !== incoming.queueEntryId ||
                    !preparing ||
                    preparing.disposition !== 'not_accepted' ||
                    preparing.operationId !== null ||
                    preparing.deadline !== null ||
                    !currentScheduledTurnWorkspaceAuthority(
                      this.coreDb,
                      environmentPackage.scope,
                      'runtime.launch',
                      true
                    )
                  )
                    throw new NanoHostCleanupFencePendingError();
                  return current;
                };
                const current = this.readWithWorkspaceMembership
                  ? await this.readWithWorkspaceMembership(workspaceId, assertCurrent)
                  : assertCurrent();
                const body = {
                  launchId: inspection.launchId,
                  harnessHandleId: inspection.harnessHandleId,
                  adoption: {
                    bootId,
                    membershipRevision: sandbox.membershipRevision,
                    physicalEpoch: sandbox.physicalEpoch,
                    connectionGeneration: target.connectionGeneration,
                    participantId: member.participantId,
                    admissionRef: incoming.queueEntryId,
                    roster: current.rows.map(({ harnessInstanceId, nextSequence }) => ({
                      harnessInstanceId,
                      nextSequence,
                    })),
                  },
                };
                const prepared = this.prepareHarnessOperation({
                  body,
                  harnessInstanceId: inspection.harnessInstanceId,
                  operation: 'session.inspect',
                  timestamp: new Date().toISOString(),
                });
                const result = Promise.withResolvers<Readonly<Record<string, unknown>>>();
                void result.promise.catch(() => {});
                const pending: PendingNanoHostHarnessOperation = {
                  operation: 'session.inspect',
                  sequence: prepared.command.sequence,
                  operationId: null,
                  resolve: result.resolve,
                  reject: result.reject,
                  timeout: null,
                  admittedUnixMs,
                  deadlineUnixMs: admittedUnixMs + NANO_HOST_HARNESS_RESULT_BUDGET_MS,
                  deadlineMonotonicMs,
                  preBind: {
                    prepared,
                    workspaceId,
                    assertCurrent,
                    carried: false,
                    contradicted: false,
                  },
                };
                const closeOwner = { inspection, pending };
                if (this.harnessHandleCloseOwners.has(inspection.harnessHandleId))
                  throw new NanoHostCleanupFencePendingError();
                this.harnessHandleCloseOwners.set(inspection.harnessHandleId, closeOwner);
                try {
                  await queueNanoHostHarnessOperation(
                    this.coreDb,
                    {
                      prepared,
                      body,
                      harnessInstanceId: inspection.harnessInstanceId,
                      operation: 'session.inspect',
                      timestamp: new Date().toISOString(),
                    },
                    lifecycle
                  );
                  this.armHarnessOperationTimeout(
                    pending,
                    inspection.harnessBindingRef,
                    () =>
                      this.harnessHandleCloseOwners.get(inspection.harnessHandleId) === closeOwner,
                    () => this.harnessHandleCloseOwners.delete(inspection.harnessHandleId)
                  );
                  const observed = await result.promise;
                  if (
                    observed.state !== 'open' ||
                    observed.cleanupState !== 'clean' ||
                    observed.childState !== 'running' ||
                    observed.nativeHandleState !== 'ready' ||
                    observed.nativeHandleDigest !== member.nativeHandleDigest
                  )
                    throw new NanoHostCleanupFencePendingError();
                  receipts.push({
                    participantId: member.participantId,
                    operationId: prepared.command.operationId,
                    sequence: prepared.command.sequence,
                  });
                } finally {
                  if (pending.timeout) clearTimeout(pending.timeout);
                  if (this.harnessHandleCloseOwners.get(inspection.harnessHandleId) === closeOwner)
                    this.harnessHandleCloseOwners.delete(inspection.harnessHandleId);
                }
              });
              restoredHarnesses.push({
                adapterId: member.adapterId,
                adapterVersion: member.adapterVersion,
                harnessCompatibilityKey: inspection.harnessCompatibilityKey,
                harnessBindingRef: inspection.harnessBindingRef,
                harnessInstanceId: inspection.harnessInstanceId,
                maxActiveTurns: member.maxActiveTurns,
                sandbox: restoredSandbox,
                bindings: new Map([
                  [
                    inspection.launchId,
                    {
                      bindingCompatibilityKey: member.bindingCompatibilityKey,
                      harnessHandleId: inspection.harnessHandleId,
                      nativeHandleDigest: member.nativeHandleDigest,
                      nextTurnSequence: member.nextTurnSequence,
                      runtimeCredentialValues: null,
                    },
                  ],
                ]),
              });
            }
            await writer.harnessLifecycle(publish);
          } catch (error) {
            if (error instanceof WorkerGovernanceCapacityUnavailableError) throw error;
            await writer.harnessLifecycle({
              ...publish,
              witness: { ...witness, receipts: [], unproved: true },
            });
            throw new WorkerGovernanceCapacityUnavailableError(
              'The original Sandbox is held after idle adoption was refused.',
              'placement'
            );
          }
          this.sharedSandboxes.set(sandboxCompatibilityKey, restoredSandbox);
          for (const harness of restoredHarnesses)
            this.sharedHarnesses.set(
              nanoHostSharedHarnessMapKey(sandboxCompatibilityKey, harness.harnessCompatibilityKey),
              harness
            );
        }
      }
    }
    // Compatible live residents share only the authored aggregate capacity. Closing Turns
    // retain their live reservation through output collection and the complete handoff.
    const eviction = this.inspectIncompatibleIdleSandbox(
      environmentPackage,
      false,
      requireNanoHostRuntimeTargetId(
        await planNanoHostSessionAsyncHelper(
          {
            getRestoredSession: (snapshotId) => this.sessions.get(snapshotId)?.identity,
            readOwnerOrStorage: () =>
              this.sessionDispatch?.readNativeStorage?.() ??
              (this.nanoHostOwner?.state === 'ready' ? this.nanoHostOwner.value : undefined),
            readNanoHost: (read) => this.readNanoHost(read),
            durableBackendSessionIdentity: (session) => this.durableBackendSessionIdentity(session),
          },
          environmentPackage
        )
      )
    );
    if (eviction === 'capacity-saturated') return 'capacity-saturated';
    for (const binding of eviction?.bindings ?? []) {
      await this.handoffDurableHarnessHandleProof(binding, undefined, eviction!);
    }
    return 'available';
  }

  private readIdleSandboxTarget(targetId: string): NanoHostIdleSandboxAuthority['target'] | null {
    const target = this.readNanoHost((owner) => getNanoHostRuntimeTarget(owner, targetId));
    if (!target?.ready || !target.predecessorFenced || !target.physicalEpoch) return null;
    const { identityId, deploymentId, connectionGeneration, physicalEpoch, slotCount } = target;
    return { targetId, identityId, deploymentId, connectionGeneration, physicalEpoch, slotCount };
  }

  /** An unresolved image-only preparation retains its own scope and holds no Sandbox slot. */
  private holdsSandboxSlot(attemptId: string): boolean {
    if (this.isRestartHeld?.(attemptId)) return true;
    const attempt = requireSchedulerExecutionAttempt(this.coreDb, attemptId);
    if (
      attempt.phase !== 'closing' ||
      attempt.disposition !== 'unknown' ||
      attempt.deadline !== null
    )
      return true;
    const workspace = openAdmittedWorkspaceReadDb(this.coreDb.dataRoot, attempt.workspaceId);
    try {
      return this.readNanoHost(({ sqlite }) => {
        const cleanup = readNanoHostCleanupOnly(sqlite, attempt);
        if (!cleanup || cleanup.session.state !== 'materializing') return true;
        const { session } = cleanup;
        const target = getNanoHostRuntimeTarget({ sqlite }, session.runtimeTargetId);
        const pkg = findNamedAgentEnvironmentPackageSnapshot(
          workspace,
          attempt.workspaceId,
          session.launchId,
          session.packageSnapshotId
        )?.snapshot;
        return (
          !target ||
          !pkg ||
          readCreateOccurrence(workspace, attempt) !== null ||
          readNanoHostInitialImageDecision(
            workspace,
            pkg,
            attempt,
            session,
            target,
            attempt.updatedAt
          ) !== 'unknown-hold'
        );
      });
    } finally {
      workspace.sqlite.close();
    }
  }

  /** A closed handle can leave a Closing participant awaiting whole Stop. */
  private retainedSandboxLaunchIds(sandboxBindingRef: string): string[] {
    return this.readNanoHost(({ sqlite }) =>
      drizzle(sqlite)
        .values<string[]>(sql`SELECT p.launch_id FROM participant_launches p
          JOIN sandbox_runtime_records s ON s.sandbox_runtime_id=p.sandbox_incarnation
          WHERE s.sandbox_binding_ref=${sandboxBindingRef} AND p.state IN ('claimed','closing')`)
        .flat()
    ) as string[];
  }

  /** A member-specific request cannot cause the whole Stop to close a sibling. */
  private requireRc2SoleParticipantStop(launchId: string, sandboxBindingRef: string): void {
    const retained = this.retainedSandboxLaunchIds(sandboxBindingRef);
    if (retained.length !== 1 || retained[0] !== launchId)
      throw new OperationError(
        'cleanup_unresolved',
        'NanoHost cannot prove a member Stop without the sole original participant.',
        409
      );
  }

  /** Rechecks NanoHost's rc2 participant limit at the actual native handoff. */
  private requireRc2ParticipantAdmission(
    session: NanoHostBackendTurnSession,
    requireOwn: boolean,
    command?: NanoHostHarnessCommand
  ): void {
    const resident = this.retainedSandboxLaunchIds(session.sharedHarness.sandbox.sandboxBindingRef);
    const member = session.environmentPackage.scope.launchId;
    if (requireOwn && !resident.includes(member)) {
      throw new WorkerGovernanceCapacityUnavailableError(
        'NanoHost rc2 has no free AgentSession participant place.'
      );
    }
    if (requireOwn) {
      const workspaceId = session.environmentPackage.scope.workspaceId;
      const workspace = readWorkspaceLifecycle(this.coreDb.sqlite, workspaceId);
      if (
        workspace?.state !== 'active' ||
        workspace.generation === null ||
        !this.readNanoHost((owner) =>
          hasRc2SandboxParticipantClaim(owner, {
            workspaceId,
            dbGeneration: workspace.generation!,
            incarnationId: session.sharedHarness.sandbox.sandboxRuntimeId,
            launchId: member,
            bindingId: session.harnessHandleId,
            harnessInstanceId: session.harnessInstanceId,
            ...(command?.operation === 'session.open'
              ? { originalLaunchRef: command.operationId }
              : {}),
          })
        )
      )
        throw new Error('NanoHost carriage requires the original rc2 participant claim.');
    }
  }

  /** Finds an idle replacement or a predecessor eligible for an absence observation. */
  private inspectIncompatibleIdleSandbox(
    environmentPackage: AgentEnvironmentPackagePreview,
    forceRetirement = false,
    explicitRuntimeTargetId?: string
  ): NanoHostIdleSandboxEviction | 'capacity-saturated' | null {
    const runtimeTargetId =
      explicitRuntimeTargetId ??
      requireNanoHostRuntimeTargetId(
        planNanoHostSessionSyncHelper(
          {
            getRestoredSession: (snapshotId) => this.sessions.get(snapshotId)?.identity,
            readOwnerOrStorage: () =>
              this.sessionDispatch?.readNativeStorage?.() ??
              (this.nanoHostOwner?.state === 'ready' ? this.nanoHostOwner.value : undefined),
            readNanoHost: (read) => this.readNanoHost(read),
            durableBackendSessionIdentity: (session) => this.durableBackendSessionIdentity(session),
          },
          environmentPackage
        )
      );
    const desiredKey = nanoHostSandboxCompatibilityKey(environmentPackage);
    const sandboxes = this.readNanoHost(({ sqlite }) =>
      drizzle(sqlite).all<{
        readonly cleanupState: string;
        readonly drainState: string;
        readonly healthState: string;
        readonly lifecycleState: string;
        readonly originPhysicalEpoch: string;
        readonly sandboxBindingRef: string;
        readonly sandboxCompatibilityKey: string;
        readonly sandboxRuntimeId: string;
        readonly maxActiveTurns: number;
      }>(sql`
        SELECT sandbox_runtime_id AS sandboxRuntimeId,
              sandbox_binding_ref AS sandboxBindingRef,
              sandbox_compatibility_key AS sandboxCompatibilityKey,
              origin_physical_epoch AS originPhysicalEpoch,
              lifecycle_state AS lifecycleState, health_state AS healthState,
              drain_state AS drainState, cleanup_state AS cleanupState,
              max_active_turns AS maxActiveTurns
        FROM sandbox_runtime_records
        WHERE runtime_target_id = ${runtimeTargetId} AND lifecycle_state <> 'stopped'
        ORDER BY sandbox_runtime_id
      `)
    );
    const target = this.readIdleSandboxTarget(runtimeTargetId);
    if (!target?.physicalEpoch || target.slotCount === undefined) return 'capacity-saturated';
    const currentPhysicalEpoch = target.physicalEpoch;
    const slotCapacity = target.slotCount;
    if (sandboxes.length === 0) {
      // A known delete does not permit the same physical name to alias pending Core closeouts.
      return this.nonClosedSandboxAttempts(
        environmentPackage,
        runtimeTargetId,
        currentPhysicalEpoch,
        undefined
      ).some(({ attemptId }) => this.holdsSandboxSlot(attemptId))
        ? 'capacity-saturated'
        : null;
    }
    // A spare slot cannot release the original Thread's writer. Retire that exact
    // prior-Epoch Sandbox even when another idle resident sorts first.
    const priorResident = sandboxes.some((s) => s.originPhysicalEpoch !== currentPhysicalEpoch)
      ? this.readNanoHost(({ sqlite }) => readResidentWorker(sqlite, environmentPackage.scope))
      : null;
    const predecessor = sandboxes.find(
      (s) =>
        s.sandboxRuntimeId === priorResident?.incarnationId &&
        s.originPhysicalEpoch !== currentPhysicalEpoch
    );
    if (sandboxes.length < slotCapacity && !predecessor) {
      return null;
    }
    if (sandboxes.length > slotCapacity) {
      return 'capacity-saturated';
    }
    let evictionCandidate: NanoHostIdleSandboxEviction | undefined;
    for (const sandbox of predecessor ? [predecessor] : sandboxes) {
      const sandboxOriginPhysicalEpoch = requireStoredNanoHostPhysicalEpoch(
        sandbox.originPhysicalEpoch
      );
      if (sandboxOriginPhysicalEpoch === 'pre-witness') continue;
      const priorEpoch = sandboxOriginPhysicalEpoch !== currentPhysicalEpoch;
      if (
        priorEpoch &&
        !this.readNanoHost((owner) => getNanoHostRuntimeTarget(owner, runtimeTargetId))?.freshEmpty
      ) {
        continue;
      }
      const localSandbox = this.sharedSandboxes.get(sandbox.sandboxCompatibilityKey);
      // An older-origin resident is decided by its qualified replacement, not by a local entry.
      if (
        !priorEpoch &&
        (!localSandbox ||
          localSandbox.sandboxRuntimeId !== sandbox.sandboxRuntimeId ||
          localSandbox.originPhysicalEpoch !== sandboxOriginPhysicalEpoch)
      )
        continue;
      const harnesses = this.readNanoHost((owner) =>
        readIdleSandboxHarnesses(owner, sandbox.sandboxRuntimeId)
      );
      const warmCloseCleanup = harnesses.some((harness) => harness.warmCloseCleanup);
      const alreadyDraining = sandbox.drainState === 'draining';
      const drainedForCleanup =
        alreadyDraining &&
        harnesses.length > 0 &&
        harnesses.every((harness) => harness.closeCleanupRequired);
      if (
        !priorEpoch &&
        (sandbox.lifecycleState !== 'open' ||
          sandbox.healthState !== 'ready' ||
          (!drainedForCleanup && sandbox.drainState !== 'accepting') ||
          sandbox.cleanupState !== 'clean' ||
          harnesses.some(
            (harness) =>
              (harness.lifecycleState !== 'open' || harness.drainState !== 'accepting') &&
              !harness.closeCleanupRequired
          ))
      ) {
        continue;
      }
      const widenCleanup =
        !priorEpoch &&
        (alreadyDraining || harnesses.some((harness) => harness.closeCleanupRequired));
      const liveSessions = [...this.sessions.values()].filter(
        (session) =>
          session.sharedHarness.sandbox.sandboxBindingRef === sandbox.sandboxBindingRef &&
          (requireSchedulerExecutionAttempt(this.coreDb, session.attemptId).phase !== 'closed' ||
            !!session.acceptedProofUnrecorded ||
            !!session.pendingHarnessOperation ||
            (session.turnStarted && !session.terminalInspectionComplete))
      );
      const domainAttempts = this.nonClosedSandboxAttempts(
        environmentPackage,
        runtimeTargetId,
        sandboxOriginPhysicalEpoch,
        sandbox.sandboxRuntimeId
      );
      if (domainAttempts.some(({ attemptId }) => this.isRestartHeld?.(attemptId))) continue;
      const replacesParticipant = this.retainedSandboxLaunchIds(sandbox.sandboxBindingRef).some(
        (launchId) => launchId !== environmentPackage.scope.launchId
      );
      if (
        !forceRetirement &&
        !widenCleanup &&
        !replacesParticipant &&
        sandbox.sandboxCompatibilityKey === desiredKey &&
        !priorEpoch
      ) {
        const activeBindings = this.readNanoHost(({ sqlite }) =>
          drizzle(sqlite).all(sql`
        SELECT b.occupied_attempt_id AS attemptId, b.harness_handle_id AS bindingId
        FROM harness_residency b JOIN harness_instance_records h
          ON h.harness_instance_id = b.harness_instance_id
        WHERE h.sandbox_runtime_id = ${sandbox.sandboxRuntimeId} AND b.occupied_turn_id IS NOT NULL
      `)
        ) as Array<{ attemptId: string; bindingId: string }>;
        const nativeActive = harnesses.reduce(
          (count, harness) => count + harness.activeTurnCount,
          0
        );
        // An unowned/unknown active attempt is a fence, not evidence of a free operating slot.
        if (
          activeBindings.length !== nativeActive ||
          activeBindings.some(
            (binding) =>
              !liveSessions.some(
                (session) =>
                  session.attemptId === binding.attemptId &&
                  session.harnessHandleId === binding.bindingId &&
                  session.liveRouteTokens !== null
              )
          )
        ) {
          continue;
        }
        const submittedAttempts = domainAttempts.filter((attempt) => attempt.deadline !== null);
        // Native inspection and local session removal do not release the Core output/revocation
        // barrier. Count each exact owner once until its submitted attempt is closed.
        const heldAttempts = new Set([
          ...liveSessions.map((session) => session.attemptId),
          ...submittedAttempts.map((attempt) => attempt.attemptId),
          ...activeBindings.map((binding) => binding.attemptId),
        ]);
        const capacity = Math.min(1, sandbox.maxActiveTurns, this.configuredActiveTurnCapacity());
        if (heldAttempts.size >= capacity) continue;
        const selectedHarness = harnesses.find(
          (harness) =>
            harness.harnessCompatibilityKey === nanoHostHarnessCompatibilityKey(environmentPackage)
        );
        if (selectedHarness) {
          if (selectedHarness.activeTurnCount >= selectedHarness.maxActiveTurns) continue;
          const retainedThread = this.readNanoHost(({ sqlite }) =>
            drizzle(sqlite).get(sql`
          SELECT 1 FROM harness_handles
          WHERE harness_instance_id = ${selectedHarness.harnessInstanceId} AND workspace_id = ${environmentPackage.scope.workspaceId} AND thread_id = ${environmentPackage.scope.threadId}
        `)
          );
          if (
            !retainedThread &&
            selectedHarness.openSessionCount >= selectedHarness.maxOpenSessions
          )
            continue;
        }
        return null;
      }
      if (
        (!priorEpoch && liveSessions.length > 0) ||
        domainAttempts.length > 0 ||
        (harnesses.length === 0 && !priorEpoch) ||
        harnesses.some(
          (harness) =>
            harness.activeTurnCount !== 0 ||
            (!priorEpoch &&
              !warmCloseCleanup &&
              !['idle', 'settled'].includes(harness.operationState))
        )
      ) {
        continue;
      }
      if (
        priorEpoch &&
        drizzle(this.coreDb.sqlite).get(
          sql`SELECT 1 FROM scheduler_execution_attempts WHERE binding_ref = ${sandbox.sandboxBindingRef} AND phase <> 'closed' LIMIT 1`
        )
      )
        continue;
      const bindings = this.readNanoHost(({ sqlite }) =>
        drizzle(sqlite).all(sql`SELECT b.launch_id AS launchId,
                b.harness_handle_id AS harnessHandleId,
                b.harness_instance_id AS harnessInstanceId,
                h.harness_binding_ref AS harnessBindingRef,
                h.harness_compatibility_key AS harnessCompatibilityKey,
                b.participant_state AS participantState,
                b.occupied_turn_id AS currentTurnId,
                b.occupied_attempt_id AS currentAttemptId,
                b.cleanup_state AS cleanupState,
                b.native_handle_state AS nativeHandleState,
                b.native_handle_digest AS nativeHandleDigest
         FROM harness_residency b
         JOIN harness_instance_records h ON h.harness_instance_id = b.harness_instance_id
         WHERE h.sandbox_runtime_id = ${sandbox.sandboxRuntimeId}
         ORDER BY b.harness_handle_id`)
      ) as Array<{
        readonly launchId: string;
        readonly harnessHandleId: string;
        readonly cleanupState: string;
        readonly currentAttemptId: string | null;
        readonly currentTurnId: string | null;
        readonly harnessBindingRef: string;
        readonly harnessCompatibilityKey: string;
        readonly harnessInstanceId: string;
        readonly participantState: 'claimed' | 'closing' | null;
        readonly nativeHandleState: string;
        readonly nativeHandleDigest: string | null;
      }>;
      if (
        bindings.some(
          (binding) =>
            binding.currentTurnId !== null ||
            binding.currentAttemptId !== null ||
            (!priorEpoch &&
              ((binding.participantState !== 'claimed' &&
                !(
                  binding.participantState === 'closing' &&
                  harnesses.some(
                    (harness) =>
                      harness.harnessInstanceId === binding.harnessInstanceId &&
                      harness.warmCloseCleanup
                  )
                )) ||
                binding.cleanupState !== 'clean' ||
                this.harnessHandleCloseOwners.has(binding.harnessHandleId)))
        )
      ) {
        continue;
      }
      if (
        bindings.some((binding) =>
          drizzle(this.coreDb.sqlite).get(sql`
            SELECT 1 FROM scheduler_execution_attempts a
            JOIN scheduler_admission_entries q
              ON q.queue_entry_id=a.queue_entry_id AND q.workspace_id=a.workspace_id
              AND q.thread_id=a.thread_id AND q.turn_id=a.turn_id
            WHERE a.launch_id = ${binding.launchId}
              AND a.phase <> 'closed'
              AND NOT (a.workspace_id = ${environmentPackage.scope.workspaceId}
                AND a.thread_id = ${environmentPackage.scope.threadId}
                AND a.turn_id = ${environmentPackage.scope.turnId}
                AND q.backend_id = ${this.id} AND a.phase = 'open' AND a.operation_id IS NULL)
            LIMIT 1
          `)
        )
      ) {
        continue;
      }
      const retirementOwner = this.readNanoHost((native) => {
        const placement = readNanoHostOriginalPlacementForSandbox(native, {
          sandboxBindingRef: sandbox.sandboxBindingRef,
          runtimeTargetId,
          originPhysicalEpoch: sandboxOriginPhysicalEpoch,
          incarnationId: sandbox.sandboxRuntimeId,
        });
        if (
          !placement ||
          placement.deploymentId !== target.deploymentId ||
          placement.hostId !== target.identityId ||
          readWorkspaceLifecycle(this.coreDb.sqlite, placement.workspaceId)?.generation !==
            placement.dbGeneration
        )
          return null;
        return getWorkerBackendSession(native, placement.originalCreatorAttemptId);
      });
      if (
        !retirementOwner ||
        this.isRestartHeld?.(retirementOwner.attemptId) ||
        this.cleanupRecoveryResults.has(retirementOwner.packageSnapshotId)
      ) {
        // The next admission can start retirement only if no live exact Stop producer already owns it.
        continue;
      }
      const qualification = priorEpoch
        ? readPriorEpochQualification(
            {
              coreDb: this.coreDb,
              readFence: readAppliedNanoHostPhysicalEpochFence,
              readNanoHost: this.readNanoHost.bind(this),
            },
            retirementOwner,
            target
          )
        : undefined;
      if (qualification === null) continue;
      if (!evictionCandidate)
        evictionCandidate = {
          bindings: bindings.map((binding) => ({
            launchId: binding.launchId,
            harnessHandleId: binding.harnessHandleId,
            harnessBindingRef: binding.harnessBindingRef,
            harnessCompatibilityKey: binding.harnessCompatibilityKey,
            harnessInstanceId: binding.harnessInstanceId,
            participantState: binding.participantState,
            nativeHandleDigest:
              binding.nativeHandleState === 'ready' ? binding.nativeHandleDigest : null,
            reusable: false,
          })),
          bridgeOpen: localSandbox?.bridgeOpen ?? false,
          closeHarnessHandles: !priorEpoch && !forceRetirement && !widenCleanup,
          closeCleanupRequired: widenCleanup,
          originPhysicalEpoch: sandboxOriginPhysicalEpoch,
          retirementOwner,
          target,
          priorEpoch,
          sandboxBindingRef: sandbox.sandboxBindingRef,
          sandboxCompatibilityKey: sandbox.sandboxCompatibilityKey,
          sandboxId: sandbox.sandboxRuntimeId,
          sandboxRuntimeId: sandbox.sandboxRuntimeId,
          ...(qualification ? { qualification } : {}),
        };
    }
    return evictionCandidate ?? 'capacity-saturated';
  }

  /** Reads the exact incoming Core claim before retiring its resident. */
  private hasUnsubmittedRetirementClaim(
    admissionAttemptId: string,
    scope: Pick<IncomingRetirementClaim, 'launchId' | 'workspaceId' | 'threadId' | 'turnId'>
  ): boolean {
    const attempt = requireSchedulerExecutionAttempt(this.coreDb, admissionAttemptId);
    return (
      attempt.phase === 'open' &&
      attempt.disposition === 'not_accepted' &&
      attempt.operationId === null &&
      attempt.deadline === null &&
      attempt.backendId === this.id &&
      attempt.launchId === scope.launchId &&
      attempt.workspaceId === scope.workspaceId &&
      attempt.threadId === scope.threadId &&
      attempt.turnId === scope.turnId
    );
  }

  private async retireAdmittedHarnessHandle(
    input: WorkerGovernanceHarnessContinuityInput,
    predecessorId = input.launchId
  ): Promise<WorkerGovernanceHarnessContinuityDisposition> {
    const { environmentPackage, admissionAttemptId, admissionLaunchId } = input;
    if (!environmentPackage || !admissionAttemptId || !admissionLaunchId)
      this.unavailableNanoHostRuntime();
    const { scope } = environmentPackage;
    if (
      !this.hasUnsubmittedRetirementClaim(admissionAttemptId, scope) ||
      admissionLaunchId === predecessorId ||
      scope.workspaceId !== input.workspaceId ||
      scope.threadId !== input.threadId ||
      scope.launchId !== admissionLaunchId
    )
      this.unavailableNanoHostRuntime();

    const resident = this.inspectIncompatibleIdleSandbox(environmentPackage, true);
    if (!resident || resident === 'capacity-saturated') this.unavailableNanoHostRuntime();
    const binding = resident.bindings.find((binding) => binding.launchId === predecessorId);
    if (!binding) this.unavailableNanoHostRuntime();
    const original = this.readNativeProofAnchor(binding, resident);
    if (
      !original ||
      original.workspaceId !== input.workspaceId ||
      (original.threadId !== input.threadId &&
        (resident.bindings.length !== 1 || input.loginDeparture !== undefined))
    )
      this.unavailableNanoHostRuntime();
    const originalSubject =
      original.threadId === input.threadId
        ? { ...input, launchId: predecessorId }
        : {
            workspaceId: original.workspaceId,
            threadId: original.threadId,
            launchId: predecessorId,
          };
    const predecessor = this.readNanoHost((owner) => {
      if (readNanoHostThreadHandleLaunch(owner, originalSubject)?.launchId !== predecessorId)
        return null;
      // The physical-only cohort can prove A even when the reusable/local-close reader must refuse.
      return resident.closeCleanupRequired || resident.priorEpoch
        ? binding
        : inspectNanoHostHarnessContinuity(this.coreDb, originalSubject, owner);
    });
    if (
      !predecessor?.nativeHandleDigest ||
      !resident.bindings.some(
        (binding) =>
          binding.harnessHandleId === predecessor.harnessHandleId &&
          binding.harnessInstanceId === predecessor.harnessInstanceId &&
          binding.harnessBindingRef === predecessor.harnessBindingRef &&
          binding.nativeHandleDigest === predecessor.nativeHandleDigest
      )
    )
      this.unavailableNanoHostRuntime();

    const proof = await this.recognizeDurableHarnessHandleProof(
      predecessor,
      resident.closeCleanupRequired ? resident : undefined
    );
    if (
      !proof ||
      original.packageSnapshotId !== proof.diagnostic.packageSnapshotId ||
      original.attemptId !== proof.diagnostic.attemptId
    )
      this.unavailableNanoHostRuntime();

    const responsibleUserId = responsibleUserIdForActor(scope.triggerActor);
    if (!responsibleUserId) throw new Error('Idle retirement lacks requester authority.');
    await yieldToMain();
    const authorizeContributor = this.workerStorageAudienceAuthorizer(environmentPackage);
    const replacement = this.workerStorageReplacementSelection(
      environmentPackage,
      input.workerStorageChoice,
      responsibleUserId,
      authorizeContributor
    );
    await yieldToMain();
    const sandbox = this.sharedSandboxes.get(resident.sandboxCompatibilityKey);
    let departureReference = input.loginDeparture?.before.login?.referenceId;
    if (!input.loginDeparture && sandbox) {
      const db = borrowAdmittedWorkspaceReadDb(this.coreDb.dataRoot, original.workspaceId);
      departureReference = readHarnessLoginThread(db, original.threadId)?.login?.referenceId;
    }
    if (
      !resident.priorEpoch &&
      !resident.closeCleanupRequired &&
      resident.bindings.length === 1 &&
      sandbox &&
      !sandbox.oneShotCredentials &&
      sandbox.workerStorageBinding.contributors.every(authorizeContributor) &&
      !departureReference &&
      proof.environmentPackage.credentials.declarations.length === 0 &&
      environmentPackage.credentials.declarations.length === 0 &&
      resident.sandboxCompatibilityKey === nanoHostSandboxCompatibilityKey(environmentPackage) &&
      predecessor.harnessCompatibilityKey === nanoHostHarnessCompatibilityKey(environmentPackage) &&
      this.hasProcessLocalHarnessHandle(predecessor) &&
      input.workerStorageChoice?.kind !== 'fresh' &&
      (!replacement ||
        (replacement.storageRef === proof.retainedStorage.storageRef &&
          selectsResidentWorkerStorageSlot(
            this.validateWorkerStorageSelection(
              environmentPackage,
              resident.sandboxBindingRef,
              replacement
            ),
            replacement
          )))
    ) {
      await input.beforeRetirementEffect?.(resident.sandboxBindingRef);
      await this.handoffDurableHarnessHandleProof(predecessor, undefined, resident);
      if (!this.hasUnsubmittedRetirementClaim(admissionAttemptId, scope))
        this.unavailableNanoHostRuntime();
      await this.closeDurableHarnessHandle(
        predecessor,
        undefined,
        input.loginDeparture,
        true,
        admissionAttemptId
      );
      for (const harness of this.sharedHarnesses.values()) {
        if (harness.harnessInstanceId === predecessor.harnessInstanceId)
          harness.bindings.delete(predecessor.launchId);
      }
      return { disposition: 'closed', residentBindingRef: resident.sandboxBindingRef };
    }
    await input.beforeRetirementEffect?.();
    const released = await this.evictIncompatibleIdleSandbox(
      environmentPackage,
      admissionAttemptId,
      true,
      replacement,
      { resident, retainedStorage: proof.retainedStorage },
      input.loginDeparture
        ? { launchId: predecessorId, observation: input.loginDeparture }
        : undefined
    );
    return released && input.workerStorageChoice?.kind === 'selected'
      ? {
          disposition: 'closed',
          storageRevisionAdvance: {
            attachmentGeneration: released.attachmentGeneration,
            previousRevision: input.workerStorageChoice.expectedRevision,
            revision: released.revision,
            storageRef: released.storageRef,
          },
        }
      : 'closed';
  }

  /** Retires an incompatible idle resident through its own exact cleanup lineage, widening uncertain close to Sandbox/Epoch proof. */
  private async evictIncompatibleIdleSandbox(
    environmentPackage: AgentEnvironmentPackagePreview,
    admissionAttemptId: string,
    forceRetirement = false,
    replacementSelection?: Omit<WorkerStorageSelectionInput, 'layout'> & {
      readonly reuseWorkSlotRef?: string;
    },
    provedPredecessor?: {
      readonly resident: NanoHostIdleSandboxEviction;
      readonly retainedStorage: {
        readonly storageRef: string;
        readonly attachmentGeneration: number;
      };
    },
    loginDeparture?: {
      readonly launchId: string;
      readonly observation: NonNullable<WorkerGovernanceHarnessContinuityInput['loginDeparture']>;
    }
  ): Promise<WorkerStorageBinding | null> {
    const inspected = this.inspectIncompatibleIdleSandbox(environmentPackage, forceRetirement);
    if (
      inspected === 'capacity-saturated' ||
      (provedPredecessor && !isDeepStrictEqual(inspected, provedPredecessor.resident))
    ) {
      throw new WorkerGovernanceCapacityUnavailableError(
        'NanoHost one-Sandbox capacity is occupied or unproved.'
      );
    }
    const eviction = inspected;
    if (!eviction) return null;
    const admitted = this.idleSandboxLifecycle();
    let authorizedReplacementBinding: WorkerStorageBinding | null = null;
    if (replacementSelection) {
      const selectedBinding = this.validateWorkerStorageSelection(
        environmentPackage,
        eviction.sandboxBindingRef,
        replacementSelection
      );
      if (selectedBinding.currentSandboxBindingRef === eviction.sandboxBindingRef)
        authorizedReplacementBinding = selectedBinding;
    }
    const readRetainedStorage = () =>
      this.readNanoHost((owner) =>
        getWorkerStorageBindingForSandbox(owner, { sandboxBindingRef: eviction.sandboxBindingRef })
      );
    const storageAtObservation = eviction.priorEpoch ? readRetainedStorage() : undefined;
    let cleanupProved = false;
    if (eviction.priorEpoch) {
      // Retained source bytes can belong to a completed capture. Only its exact receipt settles it.
      await this.assertWorkspaceCaptureSettled(eviction.sandboxBindingRef, 'verify-receipt');
      const assertOriginal = () => {
        if (
          !isDeepStrictEqual(
            this.inspectIncompatibleIdleSandbox(environmentPackage, forceRetirement),
            eviction
          ) ||
          !isDeepStrictEqual(readRetainedStorage(), storageAtObservation)
        )
          throw new WorkerGovernanceCapacityUnavailableError(
            'Idle Sandbox retirement requires proof of absence for its original incarnation.'
          );
      };
      // The eviction carries the qualified replacement; it is the physical proof.
      assertOriginal();
      // The Host read is a first write: the incoming attempt and its storage grant must still hold.
      const assertAdmission = () => {
        assertOriginal();
        const attempt = requireSchedulerExecutionAttempt(this.coreDb, admissionAttemptId);
        // Same launch grant as the Create delivery check, for every storage choice.
        if (
          attempt.phase !== 'open' ||
          attempt.turnId !== environmentPackage.scope.turnId ||
          readWorkspaceLifecycle(this.coreDb.sqlite, attempt.workspaceId)?.state !== 'active' ||
          !currentSchedulerAdmissionWorkspaceAuthority(
            this.coreDb,
            requireSchedulerExecutionAttemptAdmissionContext(this.coreDb, admissionAttemptId),
            'runtime.launch',
            true
          )
        )
          throw new WorkerGovernanceCapacityUnavailableError(
            'Idle Sandbox retirement has no current incoming admission.'
          );
        if (replacementSelection)
          this.validateWorkerStorageSelection(
            environmentPackage,
            eviction.sandboxBindingRef,
            replacementSelection
          );
      };
      if (storageAtObservation)
        await requireReleasedPriorEpochWriter(
          this.sessionDispatch ?? this.unavailableNanoHostRuntime(),
          storageAtObservation,
          { sandboxRuntimeId: eviction.sandboxRuntimeId, admissionAttemptId },
          assertAdmission
        );
      cleanupProved = true;
    }
    // A completed handoff without a drain is already an inspectMaterializationCapacity outcome.
    // Refusal/crash here keeps that recoverable state; no physical cleanup has started.
    const closeBindings =
      eviction.closeHarnessHandles ||
      (provedPredecessor !== undefined &&
        !eviction.priorEpoch &&
        !eviction.closeCleanupRequired &&
        eviction.bindings.every((binding) => this.hasProcessLocalHarnessHandle(binding)));
    for (const binding of eviction.bindings)
      await this.handoffDurableHarnessHandleProof(binding, undefined, eviction);
    const current = this.inspectIncompatibleIdleSandbox(environmentPackage, forceRetirement);
    if (
      !current ||
      current === 'capacity-saturated' ||
      current.sandboxRuntimeId !== eviction.sandboxRuntimeId ||
      current.sandboxBindingRef !== eviction.sandboxBindingRef ||
      !isDeepStrictEqual(current.target, eviction.target) ||
      ((eviction.priorEpoch || provedPredecessor) && !isDeepStrictEqual(current, eviction))
    ) {
      throw new WorkerGovernanceCapacityUnavailableError(
        'NanoHost one-Sandbox capacity is occupied or unproved.'
      );
    }
    if (replacementSelection) {
      const selectedBinding = this.validateWorkerStorageSelection(
        environmentPackage,
        eviction.sandboxBindingRef,
        replacementSelection
      );
      if (
        authorizedReplacementBinding &&
        (selectedBinding.storageRef !== authorizedReplacementBinding.storageRef ||
          selectedBinding.revision !== authorizedReplacementBinding.revision)
      )
        throw new Error('Worker storage selection changed before drain claim.');
    }
    const originalStorageBinding = readRetainedStorage();
    if (
      storageAtObservation !== undefined &&
      !isDeepStrictEqual(originalStorageBinding, storageAtObservation)
    )
      throw new Error('Worker storage attachment changed before drain claim.');
    if (
      authorizedReplacementBinding &&
      (originalStorageBinding?.storageRef !== authorizedReplacementBinding.storageRef ||
        originalStorageBinding.revision !== authorizedReplacementBinding.revision)
    )
      throw new Error('Worker storage selection changed before drain claim.');
    if (
      provedPredecessor &&
      (originalStorageBinding?.storageRef !== provedPredecessor.retainedStorage.storageRef ||
        originalStorageBinding.attachmentGeneration !==
          provedPredecessor.retainedStorage.attachmentGeneration)
    )
      throw new Error('Worker storage attachment changed before predecessor retirement.');
    const claimedAt = new Date().toISOString();
    await claimNanoHostIdleSandboxDrain(
      this.coreDb,
      {
        sandboxRuntimeId: eviction.sandboxRuntimeId,
        sandboxBindingRef: eviction.sandboxBindingRef,
        sandboxCompatibilityKey: eviction.sandboxCompatibilityKey,
        runtimeTargetId: eviction.target.targetId,
        originPhysicalEpoch: eviction.originPhysicalEpoch,
        physicalAbsent: cleanupProved,
        timestamp: claimedAt,
        incoming: {
          attemptId: admissionAttemptId,
          workspaceId: environmentPackage.scope.workspaceId,
          threadId: environmentPackage.scope.threadId,
          turnId: environmentPackage.scope.turnId,
          packageSnapshotId: environmentPackage.snapshotId,
          backendId: this.id,
        },
        bindings: eviction.bindings.map((binding) => ({
          launchId: binding.launchId,
          harnessHandleId: binding.harnessHandleId,
          harnessInstanceId: binding.harnessInstanceId,
          harnessBindingRef: binding.harnessBindingRef,
          harnessCompatibilityKey: binding.harnessCompatibilityKey,
          participantState: binding.participantState,
          nativeHandleDigest: binding.nativeHandleDigest,
        })),
        ...(originalStorageBinding
          ? {
              replacementStorage: {
                storageRef: originalStorageBinding.storageRef,
                revision: originalStorageBinding.revision,
              },
            }
          : {}),
      },
      admitted
        ? { write: admitted.writeIdleHarnessDrain, authority: { target: eviction.target } }
        : undefined
    );
    let cleanupRequired = eviction.closeCleanupRequired;
    let stop: ReturnType<typeof readConsumedIdleDelete> = null;
    try {
      const workspaceCleanupReceipts: {
        attemptId: string;
        receipt: NanoHostWorkspaceCleanupProof;
      }[] = [];
      await this.assertWorkspaceCaptureSettled(
        eviction.sandboxBindingRef,
        'settle',
        undefined,
        workspaceCleanupReceipts
      );
      if (eviction.priorEpoch) {
        const target = this.readIdleSandboxTarget(eviction.target.targetId);
        if (!isDeepStrictEqual(target, eviction.target))
          throw new NanoHostCleanupFencePendingError();
        await this.invalidatePhysicallyAbsentSandbox(eviction);
      }
      // An excluded package cannot be restored for local close; the exact wider delete below owns cleanup.
      if (
        closeBindings &&
        isScopeAdmitted(this.coreDb.dataRoot, 'workspace', eviction.retirementOwner.workspaceId)
      ) {
        for (const binding of eviction.bindings) {
          try {
            await this.closeDurableHarnessHandle(
              binding,
              admitted
                ? {
                    target: eviction.target,
                    sandboxBindingRef: eviction.sandboxBindingRef,
                    claimedAt,
                  }
                : undefined,
              binding.launchId === loginDeparture?.launchId ? loginDeparture.observation : undefined
            );
          } catch (error) {
            const unknownClose = this.readNanoHost(({ sqlite }) =>
              sqlite
                .prepare(
                  `SELECT operation_id AS operationId FROM harness_instance_records
               WHERE harness_instance_id = ? AND harness_binding_ref = ?
                 AND operation = 'session.close' AND operation_state = 'unknown'
                 AND operation_id IS NOT NULL
                 AND json_extract(command_body_json, '$.launchId') = ?
                 AND json_extract(command_body_json, '$.harnessHandleId') = ?`
                )
                .get(
                  binding.harnessInstanceId,
                  binding.harnessBindingRef,
                  binding.launchId,
                  binding.harnessHandleId
                )
            );
            const refused = isCleanupRequiredRefusal(error);
            if (!refused && !unknownClose) throw error;
            cleanupRequired ||= refused;
            // Preserve the unknown operation. The resident's wider delete is a distinct owned effect,
            // not a repeat of session.close or an outcome on the incoming Turn.
            break;
          }
          for (const sharedHarness of this.sharedHarnesses.values()) {
            if (sharedHarness.harnessInstanceId === binding.harnessInstanceId) {
              sharedHarness.bindings.delete(binding.launchId);
            }
          }
        }
      }
      if (!eviction.priorEpoch) {
        // The close result covers the resident only. The incoming claim can change while it waits.
        if (
          cleanupRequired &&
          !this.hasUnsubmittedRetirementClaim(admissionAttemptId, environmentPackage.scope)
        )
          this.unavailableNanoHostRuntime();
        const proof = await this.deleteSandbox(
          this.durableBackendSessionIdentity(eviction.retirementOwner),
          { attemptId: eviction.retirementOwner.attemptId, sandboxId: eviction.sandboxId },
          eviction.bridgeOpen,
          eviction.originPhysicalEpoch,
          undefined,
          undefined,
          cleanupRequired
            ? {
                attemptId: admissionAttemptId,
                workspaceId: environmentPackage.scope.workspaceId,
                threadId: environmentPackage.scope.threadId,
                turnId: environmentPackage.scope.turnId,
                launchId: environmentPackage.scope.launchId,
              }
            : undefined
        );
        if (proof?.kind === 'idle-deleted') {
          stop = this.readNanoHost((owner) => {
            const creator = readNanoHostCreatorForSession(owner, eviction.retirementOwner);
            const consumed =
              creator && readConsumedIdleDelete(this.coreDb, eviction.retirementOwner, creator);
            return consumed?.requestId === proof.requestId ? consumed : null;
          });
        }
        cleanupProved ||= proof?.kind === 'deleted' || proof?.kind === 'idle-deleted';
      }
      if (
        eviction.priorEpoch &&
        !isDeepStrictEqual(this.readIdleSandboxTarget(eviction.target.targetId), eviction.target)
      )
        throw new NanoHostCleanupFencePendingError();
      if (eviction.qualification) {
        const writer = this.harnessTurnLifecycle();
        if (!writer || !originalStorageBinding) throw new NanoHostCleanupFencePendingError();
        // One Native transaction disposes the members, releases the writer and removes the slot.
        await writer.disposeIdleMembers({
          attemptId: eviction.retirementOwner.attemptId,
          expectedRevision: originalStorageBinding.revision,
          priorEpoch: eviction.qualification,
        });
        this.forgetSharedSandbox(eviction.sandboxCompatibilityKey);
        const released = this.readNanoHost((owner) =>
          getWorkerStorageBinding(owner, { storageRef: originalStorageBinding.storageRef })
        );
        return authorizedReplacementBinding &&
          released &&
          released.storageRef === authorizedReplacementBinding.storageRef &&
          released.attachmentGeneration === authorizedReplacementBinding.attachmentGeneration &&
          released.revision === authorizedReplacementBinding.revision + 1
          ? released
          : null;
      }
      const consumedStop = stop;
      const stopAlreadyCommitted =
        consumedStop !== null &&
        this.readNanoHost(({ sqlite }) => {
          const committed = readDurableOriginalCommitByKey(
            sqlite,
            `stop-complete:${consumedStop.requestId}`
          );
          if (
            committed?.ownerModule !== 'Execution' ||
            committed.objectName !== 'Sandbox' ||
            committed.committedState !== 'Stopped' ||
            committed.requestId !== consumedStop.requestId ||
            (committed.edgeId !== 'S12' && committed.edgeId !== 'S13')
          )
            return false;
          const exact = JSON.parse(committed.intentJson);
          return (
            exact.sandboxBindingRef === eviction.sandboxBindingRef &&
            exact.sandboxRuntimeId === consumedStop.result.incarnationId &&
            exact.originPhysicalEpoch === eviction.originPhysicalEpoch &&
            exact.proofKind === 'stopped_ack'
          );
        });
      if (!stopAlreadyCommitted) {
        let storageInspectionRequestId: string | undefined;
        if (
          stop &&
          originalStorageBinding &&
          this.nanoHostOwner?.state === 'ready' &&
          this.sessionDispatch
        ) {
          storageInspectionRequestId = workerEnvironmentEffectRequestId(
            eviction.sandboxRuntimeId,
            'storage.inspect'
          );
          const retirementInspection = await this.nanoHostOwner.value.admitRetirementInspection?.({
            workspaceId: eviction.retirementOwner.workspaceId,
            incarnationId: eviction.sandboxRuntimeId,
            targetId: eviction.target.targetId,
            originPhysicalEpoch: eviction.originPhysicalEpoch,
            timestamp: new Date().toISOString(),
          });
          if (retirementInspection) {
            if (!this.sessionDispatch.objectExchange) throw new NanoHostCleanupFencePendingError();
            await this.sessionDispatch.objectExchange.runStorageObject({
              operation: 'storage.inspect',
              objectId: storageInspectionRequestId,
              retirementInspection,
              spec: {
                operation: 'inspect',
                storageRef: retirementInspection.storageRef,
                attachmentGeneration: retirementInspection.attachmentGeneration,
              },
            });
          }
        }
        const decision = await removeNanoHostSandboxRuntimeByBinding(
          this.harnessWriter(),
          eviction.sandboxBindingRef,
          stop
            ? {
                hostDeleteReceipt: stop.result,
                workspaceCleanupReceipts,
                ...(storageInspectionRequestId ? { storageInspectionRequestId } : {}),
              }
            : undefined
        );
        if (decision === 'incomplete') {
          this.idleCleanup.onCommit();
          throw new NanoHostCleanupFencePendingError();
        }
      }
      const releasedBinding =
        authorizedReplacementBinding &&
        this.readNanoHost((owner) =>
          getWorkerStorageBinding(owner, { storageRef: authorizedReplacementBinding.storageRef })
        );
      this.forgetSharedSandbox(eviction.sandboxCompatibilityKey);
      return authorizedReplacementBinding &&
        releasedBinding &&
        releasedBinding.storageRef === authorizedReplacementBinding.storageRef &&
        releasedBinding.attachmentGeneration ===
          authorizedReplacementBinding.attachmentGeneration &&
        releasedBinding.revision === authorizedReplacementBinding.revision + 1
        ? releasedBinding
        : null;
    } catch (error) {
      // A drain claim is reversible when no uncertain cleanup or failed Harness owns a fence.
      // The effect owner fences its exact target after dispatch; a pre-dispatch failure cannot.
      if (
        !cleanupProved &&
        !eviction.closeCleanupRequired &&
        !(error instanceof WorkspaceCaptureRecoveryRequired) &&
        !(error instanceof NanoHostLoginDepartureIncompleteError)
      )
        await restoreNanoHostSandboxAdmissionIfSafe(
          this.coreDb,
          { sandboxRuntimeId: eviction.sandboxRuntimeId },
          admitted
            ? {
                write: admitted.writeIdleHarnessDrain,
                authority: {
                  target: eviction.target,
                  rollback: { sandboxBindingRef: eviction.sandboxBindingRef, claimedAt },
                },
              }
            : undefined
        );
      if (!(error instanceof NanoHostCleanupFencePendingError))
        this.forgetSharedSandbox(eviction.sandboxCompatibilityKey);
      throw error;
    }
  }

  /** Settles old commands as unknown and rejects waiters after fresh Epoch absence proof. */
  private async invalidatePhysicallyAbsentSandbox(
    eviction: NanoHostIdleSandboxEviction
  ): Promise<void> {
    // Absence proves cleanup, not the outcome of an old command; preserve truthful uncertainty.
    const operations = this.readNanoHost(({ sqlite }) =>
      sqlite
        .prepare(
          `SELECT harness_binding_ref AS harnessBindingRef, operation_state AS operationState,
                operation_id AS operationId
         FROM harness_instance_records WHERE sandbox_runtime_id = ?`
        )
        .all(eviction.sandboxRuntimeId)
    ) as Array<{
      readonly harnessBindingRef: string;
      readonly operationId: string | null;
      readonly operationState: string;
    }>;
    const timestamp = new Date().toISOString();
    for (const operation of operations) {
      if (operation.operationState === 'queued') {
        await expireNanoHostHarnessQueuedOperation(this.harnessWriter(), {
          harnessBindingRef: operation.harnessBindingRef,
          timestamp,
        });
      } else if (operation.operationState === 'dispatched') {
        await markNanoHostHarnessOperationUnknown(this.harnessWriter(), {
          harnessBindingRef: operation.harnessBindingRef,
          operationId: operation.operationId!,
          timestamp,
        });
      }
    }
    const error = new Error('NanoHost physical Sandbox belongs to a fenced predecessor Epoch.');
    for (const [snapshotId, session] of this.sessions) {
      if (session.sharedHarness.sandbox.sandboxRuntimeId !== eviction.sandboxRuntimeId) continue;
      session.nativeSessionReusable = false;
      if (session.pendingHarnessOperation) {
        if (session.pendingHarnessOperation.timeout) {
          clearTimeout(session.pendingHarnessOperation.timeout);
        }
        session.pendingHarnessOperation.reject(error);
        session.pendingHarnessOperation = null;
      }
      for (const stagingPath of session.retainedStagingPaths) {
        await removeNanoHostStagedExport(stagingPath).catch(() => undefined);
      }
      this.workerControlGateway?.unregisterSession(snapshotId);
      this.sessions.delete(snapshotId);
    }
    for (const binding of eviction.bindings) {
      const closeOwner = this.harnessHandleCloseOwners.get(binding.harnessHandleId);
      if (!closeOwner) continue;
      if (closeOwner.pending?.timeout) clearTimeout(closeOwner.pending.timeout);
      closeOwner.pending?.reject(error);
      closeOwner.pending = null;
      this.harnessHandleCloseOwners.delete(binding.harnessHandleId);
    }
  }

  /** Acquires or builds the immutable image and creates the exact NanoHost sandbox. */
  public async materialize(
    environmentPackage: AgentEnvironmentPackage,
    context: WorkerGovernanceMaterializationContext = { workspaceRoots: [] }
  ): Promise<WorkerGovernanceMaterializationRecord> {
    const attemptId = this.requireAttemptId(environmentPackage.snapshotId);
    const attempt = requireSchedulerExecutionAttempt(this.coreDb, attemptId);
    if (attempt.phase !== 'open')
      throw new WorkerStorageBindingError(
        'authorization_denied',
        'Worker materialization requires its current open admission.'
      );
    try {
      return await this.materializeAdmittedSandbox(environmentPackage, context, attemptId);
    } catch (error) {
      // An abandoned warm handoff must not leave an accepting resident with no member.
      // The Native drain rechecks that the exact original is still unbound and idle.
      const { bindingRef, workspaceId } = attempt;
      if (bindingRef && bindingRef === context.sandboxBindingRef) {
        try {
          const resident = this.readNanoHost((owner) =>
            readUnboundNanoHostRetiredResident(owner, bindingRef, workspaceId)
          );
          if (resident)
            await drainNanoHostSandboxAdmission(this.harnessWriter(), {
              sandboxBindingRef: bindingRef,
              originPhysicalEpoch: resident.originPhysicalEpoch,
              retiredWorkspaceId: workspaceId,
            });
        } catch (cause) {
          throw new AggregateError(
            [error, cause],
            'Worker materialization refused and its drain is unproved.',
            { cause: error }
          );
        }
      }
      throw error;
    }
  }

  /** Uses the admitted attempt to prepare the Sandbox and its member before launch. */
  private async materializeAdmittedSandbox(
    environmentPackage: AgentEnvironmentPackage,
    context: WorkerGovernanceMaterializationContext,
    attemptId: string
  ): Promise<WorkerGovernanceMaterializationRecord> {
    assertCurrentWorkspaceSources(environmentPackage, this.readRuntimeConfig, this.coreDb);
    await yieldToMain();
    let identity = await planNanoHostSessionAsyncHelper(
      {
        getRestoredSession: (snapshotId) => this.sessions.get(snapshotId)?.identity,
        readOwnerOrStorage: () =>
          this.sessionDispatch?.readNativeStorage?.() ??
          (this.nanoHostOwner?.state === 'ready' ? this.nanoHostOwner.value : undefined),
        readNanoHost: (read) => this.readNanoHost(read),
        durableBackendSessionIdentity: (session) => this.durableBackendSessionIdentity(session),
      },
      environmentPackage
    );
    this.failedPreSandboxPreparations.delete(identity.packageSnapshotId);
    const image = environmentPackage.runtime.image;
    const sandboxCompatibilityKey = nanoHostSandboxCompatibilityKey(environmentPackage);
    const harnessCompatibilityKey = nanoHostHarnessCompatibilityKey(environmentPackage);
    const adapterId = nanoHostAdapterId(environmentPackage);
    const adapterVersion = environmentPackage.agent.runtimeVersion;
    const bindingCompatibilityKey = nanoHostBindingCompatibilityKey(environmentPackage);
    let providerBindings: WorkerProviderCredentialBinding[];
    try {
      providerBindings = requireWorkerProviderBindings(
        environmentPackage,
        context.providerCredentials ?? [],
        this.readProviderAccessShape
      );
    } catch (cause) {
      // Raw Provider values remain forbidden; only the governed reference-only path is enabled.
      throw new Error('NanoHost Provider credential materialization is not supported.', { cause });
    }
    for (const binding of providerBindings)
      this.assertProviderBindingAuthority(environmentPackage, binding);
    const runtimeCredentialValues = nanoHostRuntimeEnvironment(context.runtimeEnvCredentials ?? []);
    const runtimeCredentialBindings = nanoHostRuntimeCredentialBindings(
      context.runtimeFileCredentials ?? [],
      environmentPackage
    );
    const responsibleUserId = responsibleUserIdForActor(environmentPackage.scope.triggerActor);
    if (!responsibleUserId) {
      throw new Error('Worker storage requires one responsible user.');
    }
    const choice = context.workerStorageChoice;
    await yieldToMain();
    const authorizeContributor = this.workerStorageAudienceAuthorizer(environmentPackage);
    const replacementSelection = this.workerStorageReplacementSelection(
      environmentPackage,
      choice,
      responsibleUserId,
      authorizeContributor
    );
    await yieldToMain();
    if (
      image.kind === 'build' &&
      (image.contextRef !== EMPTY_BUILD_CONTEXT_REF ||
        image.contextDigest !== EMPTY_BUILD_CONTEXT_DIGEST)
    ) {
      throw new Error('NanoHost image build requires the exact V1 empty build-context pair.');
    }
    let preparedImports: NanoHostContextPackageImport[];
    try {
      requireMatchingWorkerReleaseIdentity(this.releaseIdentity, this.releaseIdentity);
      // Verify and retain the complete incoming collection before any resident eviction or Sandbox effect.
      preparedImports = await prepareNanoHostContextPackageImports(environmentPackage, context);
    } catch (error) {
      this.failedPreSandboxPreparations.add(identity.packageSnapshotId);
      throw error;
    }
    // An existing anchor still owns its exact origin; a not-yet-published incoming anchor must use this same Epoch.
    const capacityPhysicalEpoch =
      context.beforeMaterialization &&
      !this.readNanoHost((native) => getWorkerBackendSession(native, attemptId))
        ? this.requireCurrentPhysicalEpoch(identity.runtimeTargetId)
        : this.requireCurrentBackendPhysicalEpoch(identity);
    if (this.inspectIncompatibleIdleSandbox(environmentPackage) === 'capacity-saturated') {
      throw new WorkerGovernanceCapacityUnavailableError(
        'NanoHost one-Sandbox capacity is occupied or unproved.'
      );
    }
    let releasedSelectedBinding: WorkerStorageBinding | null;
    try {
      releasedSelectedBinding = await this.evictIncompatibleIdleSandbox(
        environmentPackage,
        attemptId,
        false,
        replacementSelection
      );
    } catch (error) {
      // Eviction owns the resident's fence; this incoming attempt created no Sandbox or bridge.
      this.failedPreSandboxPreparations.add(identity.packageSnapshotId);
      if (error instanceof WorkerStorageBindingError) throw error;
      throw new WorkerGovernanceCapacityUnavailableError(
        'Incompatible resident cleanup requires exact deletion or Epoch fence proof.'
      );
    }
    let sharedHarness = this.restoreSharedHarness(
      sandboxCompatibilityKey,
      harnessCompatibilityKey,
      requireNanoHostRuntimeTargetId(identity),
      adapterId,
      adapterVersion
    );
    const evidence: WorkerGovernanceEvidenceRecord[] = [];
    let sharedSandbox =
      sharedHarness?.sandbox ??
      this.restoreSharedSandbox(sandboxCompatibilityKey, requireNanoHostRuntimeTargetId(identity));
    const priorSlotBinding =
      choice?.kind === 'fresh'
        ? undefined
        : choice?.kind === 'selected'
          ? this.readNanoHost((owner) =>
              getWorkerStorageBinding(owner, { storageRef: choice.storageRef })
            )
          : sharedSandbox?.workerStorageBinding;
    const initializesNewSlot = !priorSlotBinding?.contributors.some(
      (contributor) =>
        contributor.workSlotRef === packageWorkerStorageWorkSlotRef(environmentPackage)
    );
    const sharedStorage = sharedSandbox?.workerStorageBinding;
    const existingContributor = sharedStorage?.contributors.some(
      (contributor) =>
        contributor.threadId === environmentPackage.scope.threadId &&
        contributor.responsibleUserId === responsibleUserId &&
        contributor.attachmentGeneration === sharedStorage.attachmentGeneration
    );
    const plannedWorkSlotRef = packageWorkerStorageWorkSlotRef(environmentPackage);
    // The admitted binding pins the just-retired resident. Do not select a volume from the key alone.
    const sequentialContributor =
      !choice &&
      !existingContributor &&
      sharedSandbox &&
      context.sandboxBindingRef === sharedSandbox.sandboxBindingRef &&
      sharedSandbox.workerStorageBinding.contributors.every(authorizeContributor)
        ? {
            storageRef: sharedSandbox.workerStorageBinding.storageRef,
            expectedRevision: sharedSandbox.workerStorageBinding.revision,
            workspaceId: environmentPackage.scope.workspaceId,
            threadId: environmentPackage.scope.threadId,
            responsibleUserId,
            purpose: 'work' as const,
            authorizeContributor,
          }
        : undefined;
    let replaceSharedSandbox =
      choice?.kind === 'fresh' ||
      (choice?.kind === 'selected'
        ? choice.storageRef !== sharedSandbox?.workerStorageBinding.storageRef
        : !existingContributor && !sequentialContributor);
    if (
      sharedSandbox &&
      choice?.kind === 'selected' &&
      !replaceSharedSandbox &&
      replacementSelection
    ) {
      const selectedBinding = this.validateWorkerStorageSelection(
        environmentPackage,
        sharedSandbox.sandboxBindingRef,
        replacementSelection
      );
      replaceSharedSandbox = !selectsResidentWorkerStorageSlot(
        selectedBinding,
        replacementSelection
      );
    } else if (sharedSandbox && !choice && existingContributor) {
      const residentWorkSlotRef = requireWorkerStorageWorkSlot(
        sharedSandbox.workerStorageBinding,
        environmentPackage.scope.threadId,
        responsibleUserId
      );
      if (plannedWorkSlotRef !== residentWorkSlotRef) {
        throw new Error('Worker storage work slot changed after package planning.');
      }
    }
    const sandboxBindingRef =
      context.sandboxBindingRef ?? `sandbox-binding-${sandboxCompatibilityKey.slice(0, 24)}`;
    // A warm claim cannot become a Create claim when work-slot or audience proof changes.
    // Refuse before effects so the contender can close without changing the resident's lineage.
    if (
      (!sharedSandbox || replaceSharedSandbox) &&
      !this.readNanoHost((owner) =>
        matchesNanoHostSandboxBindingIncarnation(
          owner,
          sandboxBindingRef,
          identity.backendSessionId
        )
      )
    ) {
      this.failedPreSandboxPreparations.add(identity.packageSnapshotId);
      throw new WorkerStorageBindingError(
        'authorization_denied',
        'NanoHost Sandbox binding already names another incarnation.'
      );
    }
    if (sharedSandbox && replaceSharedSandbox) {
      releasedSelectedBinding = await this.evictIncompatibleIdleSandbox(
        environmentPackage,
        attemptId,
        true,
        replacementSelection
      );
      sharedHarness = null;
      sharedSandbox = null;
    }
    const oneShotCredentials = environmentPackage.credentials.declarations.length !== 0;
    // Both resident refusal routes precede publication.
    // Every incoming reservation or effect requires its durable Core AgentSession, checkpoint, package and backend anchor.
    assertCurrentWorkspaceSources(environmentPackage, this.readRuntimeConfig, this.coreDb);
    await yieldToMain();
    if (sharedSandbox) {
      const resident = sharedSandbox;
      if (resident.oneShotCredentials || oneShotCredentials)
        throw new OperationError(
          'credential_binding_unavailable',
          'NanoHost credential use requires a one-shot Sandbox; warm reuse is refused (M7).',
          503
        );
      if (context.sandboxBindingRef && context.sandboxBindingRef !== resident.sandboxBindingRef)
        throw new Error('NanoHost reuse requires the admitted resident binding.');
      const workspaceId = environmentPackage.scope.workspaceId;
      const workspace = readWorkspaceLifecycle(this.coreDb.sqlite, workspaceId);
      const original = this.readNanoHost((owner) =>
        readNanoHostOriginalPlacementForSandbox(owner, {
          workspaceId,
          runtimeTargetId: resident.runtimeTargetId,
          originPhysicalEpoch: resident.originPhysicalEpoch,
          incarnationId: resident.sandboxRuntimeId,
        })
      );
      if (
        workspace?.state !== 'active' ||
        !original ||
        original.dbGeneration !== workspace.generation ||
        original.attachment.kind !== 'attached' ||
        original.attachment.storageRef !== resident.workerStorageBinding.storageRef ||
        original.attachment.attachmentGeneration !==
          resident.workerStorageBinding.attachmentGeneration
      )
        throw new Error('NanoHost reuse has no matching original reservation pin.');
      identity = {
        ...identity,
        backendSessionId: sharedSandbox.sandboxRuntimeId,
      };
    }
    await context.beforeMaterialization?.(identity);
    const originPhysicalEpoch = this.requireCurrentBackendPhysicalEpoch(
      identity,
      capacityPhysicalEpoch
    );
    // Keep the native admission barrier intact; image proof precedes storage attachment and material.
    const localImageDigest =
      environmentPackage.runtime.environment?.imageDigest ??
      (image.kind === 'reference' &&
      image.pullPolicy === 'never' &&
      /^sha256:[0-9a-f]{64}$/.test(image.ref)
        ? image.ref
        : null);
    let imageResult: Record<string, unknown>;
    let imageDigest: string;
    let imageInspection: ReturnType<typeof parseNanoHostImageInspection>;
    try {
      const resident = sharedSandbox;
      if (resident) {
        imageDigest = resident.imageDigest;
        imageResult = await this.effect(identity, attemptId, 'image.inspect', { imageDigest });
      } else {
        imageResult = environmentPackage.runtime.environment
          ? await this.effect(identity, attemptId, 'image.acquire', {
              imageReference: environmentPackage.runtime.environment.imageDigest,
            })
          : image.kind === 'reference'
            ? await this.effect(identity, attemptId, 'image.acquire', {
                imageReference: image.ref,
              })
            : await this.effect(identity, attemptId, 'image.build', {
                arguments: image.arguments,
                argumentsDigest: image.argumentsDigest,
                contextDigest: image.contextDigest,
                contextRef: image.contextRef,
                dockerfile: image.input.content,
                dockerfileDigest: image.input.digest,
                egress: image.egress,
                layerLimit: image.layerLimit,
                outputLimitBytes: image.outputLimitBytes,
                timeLimitSeconds: image.timeLimitSeconds,
              });
        imageDigest = requireNanoHostResultString(imageResult, 'digest');
      }
      if (localImageDigest !== null && imageDigest !== localImageDigest) {
        throw new Error('NanoHost local image acquisition returned a different digest.');
      }
      imageInspection = parseNanoHostImageInspection(
        resident
          ? imageResult
          : await this.effect(identity, attemptId, 'image.inspect', { imageDigest })
      );
      requireMatchingWorkerReleaseIdentity(this.releaseIdentity, imageInspection.releaseIdentity);
      if (!imageInspection.layout.targets.some((target) => target.target === '/openkit/threads'))
        throw new Error('NanoHost Worker image has no declared retained /openkit/threads target.');
      if (
        imageInspection.imageDigest !== imageDigest ||
        (environmentPackage.runtime.environment &&
          imageInspection.environmentDefaults?.defaultsDigest !==
            environmentPackage.runtime.environment.defaultsDigest)
      ) {
        throw new Error('NanoHost image inspection returned a different digest.');
      }
    } catch (error) {
      this.failedPreSandboxPreparations.add(identity.packageSnapshotId);
      throw error;
    }

    const contributorSelection = replacementSelection ?? sequentialContributor;
    if (sharedSandbox && contributorSelection) {
      if (
        resolveWorkerStorageWorkSlotRef(
          sharedSandbox.workerStorageBinding,
          contributorSelection
        ) !== plannedWorkSlotRef
      )
        throw new Error('Worker storage work slot changed after package planning.');
      const admitted = await admitWorkerStorageContributor(
        this.coreDb,
        {
          ...contributorSelection,
          layout: sharedSandbox.workerStorageBinding.layout,
        },
        this.storageAttachmentAdmission(
          identity,
          attemptId,
          originPhysicalEpoch,
          authorizeContributor
        )
      );
      // The native acknowledgement yields; current audience must still authorize later effects.
      if (!admitted.contributors.every(authorizeContributor)) {
        throw new WorkerStorageBindingError(
          'authorization_denied',
          'Worker storage contributor audience is no longer authorized.'
        );
      }
      sharedSandbox.workerStorageBinding = admitted;
    }
    if (!sharedSandbox) {
      if (
        environmentPackage.credentials.declarations.filter(
          (item) => item.visibility === 'runtime-file'
        ).length !== runtimeCredentialBindings.length
      )
        throw new Error('New Sandbox requires every declared credential file binding.');
      const incarnationId = nanoHostIncarnationIdFromBackendSessionId(identity.backendSessionId);
      const sandboxId = incarnationId;
      const selectedChoice =
        choice?.kind === 'selected'
          ? {
              ...choice,
              expectedRevision:
                releasedSelectedBinding?.storageRef === choice.storageRef &&
                releasedSelectedBinding.revision === choice.expectedRevision + 1
                  ? releasedSelectedBinding.revision
                  : choice.expectedRevision,
            }
          : null;
      const selected = selectedChoice
        ? this.readNanoHost((owner) =>
            getWorkerStorageBinding(owner, { storageRef: selectedChoice.storageRef })
          )
        : null;
      const storageRef = selectedChoice?.storageRef ?? allocateEntityId('wst');
      if (selectedChoice && !selected) throw new Error('Selected Create storage is unavailable.');
      const plannedGeneration = (selected?.attachmentGeneration ?? 0) + 1;
      const layout = imageInspection.layout;
      const createInput = {
        credentialBindings: runtimeCredentialBindings,
        environment: {},
        imageDigest,
        incarnationId,
        policyIntent: {
          additionalFilesystemGrants:
            openShellFilesystemGrantsFromPackagePolicy(environmentPackage),
          additionalNetworkEndpoints:
            openShellNetworkEndpointsFromPackagePolicy(environmentPackage),
        },
        sandboxId,
        storage: {
          attachmentGeneration: plannedGeneration,
          layoutDigest: workerStorageLayoutDigest(layout),
          scopeDigest: workerStorageScopeDigest(environmentPackage.scope.workspaceId),
          storageRef,
          targets: mergeWorkerStorageTargets(storageRef, selected?.targets ?? [], layout)
            .filter(({ active }) => active)
            .map(({ target, volumeRef }) => ({ target, volumeRef })),
        },
      };
      const target = this.readNanoHost((owner) =>
        getNanoHostRuntimeTarget(owner, identity.runtimeTargetId)
      );
      if (
        !target?.ready ||
        target.deploymentId !== identity.deploymentId ||
        target.physicalEpoch !== originPhysicalEpoch
      )
        throw new Error('NanoHost Create lacks original readiness.');
      const createAttempt = requireSchedulerExecutionAttempt(this.coreDb, attemptId);
      const createRequest = createNanoHostEffectRequest(
        identity,
        attemptId,
        'sandbox.create',
        createInput
      );
      const requestId = createRequest.requestId!;
      const store = this.sharedStore ?? new FsStore({ dataRoot: this.coreDb.dataRoot });
      const scope = { dataRoot: this.coreDb.dataRoot, workspaceId: createAttempt.workspaceId };
      const preparedReservation = nanoHostCreateReservationRef(
        requestId,
        plannedGeneration,
        'prepared'
      );
      let outbox = await beginWorkerTurnJournalStep(
        store,
        scope,
        createAttempt.turnId,
        'materialize',
        {
          operation: 'sandbox.create',
          requestId,
          sequence: null,
          bindingRef: createAttempt.bindingRef,
        },
        {
          attemptId,
          additionalAuthorityRef: preparedReservation,
          operationId: requestId,
          deadline: new Date(Date.now() + 300_000).toISOString(),
          target: {
            backendKind: this.id,
            targetId: target.targetId,
            allocationRef: createAttempt.bindingRef,
          },
          inputRefs: [
            createAttempt.turnId,
            identity.packageSnapshotId,
            storageRef,
            String(plannedGeneration),
            target.identityId,
            String(target.connectionGeneration),
            originPhysicalEpoch,
          ],
        }
      );
      let storageBinding: WorkerStorageBinding;
      let attachment: AdmittedWorkerStorageAttachment | undefined;
      let submittedAllocationSpec: ReturnType<typeof buildTurnSandboxObjectSpec> | undefined;
      try {
        attachment = this.storageAttachmentAdmission(
          identity,
          attemptId,
          originPhysicalEpoch,
          authorizeContributor
        );
        // A stale selection can be refused before any reservation request is recorded.
        if (selected && selected.revision !== selectedChoice?.expectedRevision)
          throw new WorkerStorageBindingError(
            'revision_conflict',
            'Worker storage revision changed.'
          );
        const requested = nanoHostCreateReservationRef(requestId, plannedGeneration, 'requested');
        const requestIntent = {
          ...outbox,
          control: {
            ...outbox.control,
            authorityRefs: outbox.control.authorityRefs.map((ref) =>
              ref === preparedReservation ? requested : ref
            ),
          },
        };
        // The Workspace owner acknowledges the request record before Core or Native can proceed.
        const recorded = await store.writeWorkspaceExecutionJournalIntent(
          scope.workspaceId,
          requestIntent
        );
        if (recorded.state !== 'intent' || !recorded.control.authorityRefs.includes(requested))
          throw new Error('NanoHost Create reservation request is unavailable.');
        outbox = requestIntent;
        // A-1 (ENG-EPOCH-THREAD-1212, r15): Sandbox identity is per instance, never compatibility key.
        const allocSandboxIdentity = createHash('sha256')
          .update(`${incarnationId}\0${attemptId}`)
          .digest('hex')
          .slice(0, 24);
        await yieldToMain();
        const sandboxAllocation = {
          sandboxRuntimeId: incarnationId,
          sandboxBindingRef,
          sandboxIntegrationBindingRef: `integration-binding-${allocSandboxIdentity}`,
          sandboxCompatibilityKey,
          originPhysicalEpoch,
          imageDigest,
          createRequestId: requestId,
          allocDeadlineAt:
            outbox.control.deadlineUnixNano !== null
              ? new Date(Number(outbox.control.deadlineUnixNano / 1_000_000n)).toISOString()
              : new Date(Date.now() + 300_000).toISOString(),
          maxActiveTurns: this.configuredActiveTurnCapacity(),
        };
        // W1-U2 A1 + S10 (R1): Core commits the allocation decision and desired Run together FIRST
        // in one core.sqlite transaction; a lost reply is unknown and resolved by original key
        // through W8 readback — never inferred from a local boolean flag.
        const allocationSpec = buildTurnSandboxObjectSpec({
          identity,
          attemptId,
          originPhysicalEpoch,
          createRequestId: requestId,
          carriage: createRequest.input,
          binding: {
            sandboxBindingRef,
            sandboxIntegrationBindingRef: sandboxAllocation.sandboxIntegrationBindingRef,
          },
        });
        submittedAllocationSpec = allocationSpec;
        const admitSandbox =
          this.sessionDispatch?.admitSandboxAllocation ??
          this.sessionDispatch?.objectExchange.admitSandboxObject;
        if (!admitSandbox) {
          throw new Error('NanoHost object exchange is unavailable for Sandbox allocation.');
        }
        await admitSandbox({
          targetId: target.targetId,
          spec: allocationSpec,
        });
        storageBinding = selectedChoice
          ? await reserveWorkerStorageAttachment(
              this.coreDb,
              {
                ...(selectedChoice.adjudicatedThreadIds
                  ? { adjudicatedThreadIds: selectedChoice.adjudicatedThreadIds }
                  : {}),
                launchId: environmentPackage.scope.launchId,
                authorizeContributor,
                expectedRevision: selectedChoice.expectedRevision,
                ...(selectedChoice.goalId === undefined ? {} : { goalId: selectedChoice.goalId }),
                layout: imageInspection.layout,
                purpose: selectedChoice.purpose,
                responsibleUserId,
                ...(selectedChoice.reuseWorkSlotRef
                  ? { reuseWorkSlotRef: selectedChoice.reuseWorkSlotRef }
                  : {}),
                runtimeTargetId: requireNanoHostRuntimeTargetId(identity),
                sandboxAllocation,
                sandboxBindingRef,
                storageRef: selectedChoice.storageRef,
                ...(selectedChoice.taskId === undefined ? {} : { taskId: selectedChoice.taskId }),
                threadId: environmentPackage.scope.threadId,
                workspaceId: environmentPackage.scope.workspaceId,
              },
              attachment
            )
          : await createAndReserveWorkerStorageAttachment(
              this.coreDb,
              {
                launchId: environmentPackage.scope.launchId,
                authorizeContributor,
                deploymentId: identity.deploymentId,
                storageRef,
                ...(choice?.kind === 'fresh' ? { goalId: choice.goalId } : {}),
                layout: imageInspection.layout,
                purpose: 'work',
                responsibleUserId,
                runtimeTargetId: requireNanoHostRuntimeTargetId(identity),
                sandboxAllocation,
                sandboxBindingRef,
                ...(choice?.kind === 'fresh' ? { taskId: choice.taskId } : {}),
                threadId: environmentPackage.scope.threadId,
                workspaceId: environmentPackage.scope.workspaceId,
              },
              attachment
            );
      } catch (error) {
        // S10 / R1 / R9 / RB26: Resolve commit state strictly via off-Main W8 original-key readback
        // using the exact deciding semantic input digest (never spec-row guessing).
        let readbackState: 'committed' | 'proved-not-committed' | 'still-unknown' = 'still-unknown';
        if (submittedAllocationSpec) {
          const coreWritePort = resolveCoreWriteClientPort(getControlStoreWorkerClient());
          const coreDatabaseKey = `core:${this.coreDb.sqlite.name}`;
          const originalKey = {
            kind: 'host-desired-object' as const,
            scope: target.targetId,
            key: incarnationId,
          };
          const classifiedDigest = readClassifiedWriteInputDigest(error);
          const decidingDigest =
            classifiedDigest ||
            computeCanonicalOperationDigest({
              operation: 'core-journal',
              databaseKey: coreDatabaseKey,
              originalKey,
              payload: {
                database: coreDatabaseKey,
                operation: 'core-journal' as const,
                input: {
                  kind: 'host-desired-objects' as const,
                  mutation: {
                    kind: 'upsert' as const,
                    targetId: target.targetId,
                    object: {
                      kind: 'sandbox' as const,
                      id: incarnationId,
                      want: 'run' as const,
                      spec: submittedAllocationSpec,
                    },
                  },
                },
              },
            });
          if (coreWritePort) {
            try {
              const readback = await coreWritePort.reconciler.readbackByOriginalKey({
                databaseKey: coreDatabaseKey,
                originalKey,
                inputDigest: decidingDigest,
              });
              if (readback.kind === 'committed') readbackState = 'committed';
              else if (readback.kind === 'proved-not-committed')
                readbackState = 'proved-not-committed';
            } catch {
              readbackState = 'still-unknown';
            }
          }
          if (readbackState === 'still-unknown' && isProvedPreAllocationFailure(error)) {
            readbackState = 'proved-not-committed';
          }
        } else {
          readbackState = 'proved-not-committed';
        }
        if (readbackState !== 'proved-not-committed' && submittedAllocationSpec) {
          await publishCoreJournal(
            this.coreDb,
            {
              kind: 'host-desired-objects',
              mutation: {
                kind: 'withdraw-core-sandbox-allocation',
                targetId: target.targetId,
                createRequestId: submittedAllocationSpec.createRequestId,
                observedAt: new Date().toISOString(),
              },
            },
            {
              originalKey: {
                kind: 'host-desired-object',
                scope: target.targetId,
                key: `withdraw-allocation:${submittedAllocationSpec.createRequestId}`,
              },
            }
          ).catch(() => undefined);
        }
        if (readbackState === 'proved-not-committed' || isProvedPreAllocationFailure(error)) {
          this.failedPreSandboxPreparations.add(identity.packageSnapshotId);
        }
        throw error;
      }
      // The reservation must match the committed intent before the Host can acquire a writer.
      try {
        if (
          storageBinding.storageRef !== storageRef ||
          storageBinding.attachmentGeneration !== plannedGeneration ||
          storageBinding.layoutDigest !== createInput.storage.layoutDigest ||
          storageBinding.scopeDigest !== createInput.storage.scopeDigest ||
          commandInputHash(
            storageBinding.targets
              .filter(({ active }) => active)
              .map(({ target, volumeRef }) => ({ target, volumeRef }))
          ) !== commandInputHash(createInput.storage.targets)
        )
          throw new Error('NanoHost Create reservation conflicts with its committed intent.');
        await yieldToMain();
        if (!storageBinding.contributors.every(authorizeContributor)) {
          throw new WorkerStorageBindingError(
            'authorization_denied',
            'Worker storage contributor audience is no longer authorized.'
          );
        }
      } catch (error) {
        this.failedPreSandboxPreparations.add(identity.packageSnapshotId);
        let cleanupProved = false;
        try {
          const withdrawnJson = await publishCoreJournal(
            this.coreDb,
            {
              kind: 'host-desired-objects',
              mutation: {
                kind: 'withdraw-core-sandbox-allocation',
                targetId: target.targetId,
                createRequestId: submittedAllocationSpec.createRequestId,
                observedAt: new Date().toISOString(),
              },
            },
            {
              originalKey: {
                kind: 'host-desired-object',
                scope: target.targetId,
                key: `withdraw-allocation:${submittedAllocationSpec.createRequestId}`,
              },
            }
          );
          if (withdrawnJson) {
            const parsed = JSON.parse(withdrawnJson) as { readonly want?: unknown };
            cleanupProved = parsed.want === 'forget';
          }
        } catch {
          cleanupProved = false;
        }
        await releaseWorkerStorageAttachment(
          this.coreDb,
          {
            attachmentGeneration: storageBinding.attachmentGeneration,
            cleanupProved,
            createOriginPhysicalEpoch: originPhysicalEpoch,
            expectedRevision: storageBinding.revision,
            sandboxBindingRef: storageBinding.currentSandboxBindingRef,
            sandboxStopPending: true,
            storageRef: storageBinding.storageRef,
          },
          this.storageTransitionWriter()
        );
        throw error;
      }
      let sandboxResult: Record<string, unknown>;
      try {
        sandboxResult = await this.effect(identity, attemptId, 'sandbox.create', createInput, {
          journal: outbox,
          createBinding: {
            sandboxBindingRef,
            sandboxIntegrationBindingRef: `integration-binding-${createHash('sha256')
              .update(`${incarnationId}\0${attemptId}`)
              .digest('hex')
              .slice(0, 24)}`,
          },
          attachment: () =>
            this.storageAttachmentAdmission(
              identity,
              attemptId,
              originPhysicalEpoch,
              authorizeContributor
            ),
        });
      } catch (error) {
        if (
          error instanceof NanoHostEffectNotEnqueuedError &&
          error.operation === 'sandbox.create' &&
          error.requestId === requestId &&
          !this.sessionDispatch?.objectExchange.readDesiredObject(target.targetId, incarnationId)
        ) {
          this.failedPreSandboxPreparations.add(identity.packageSnapshotId);
          await releaseWorkerStorageAttachment(
            this.coreDb,
            {
              attachmentGeneration: storageBinding.attachmentGeneration,
              cleanupProved: true,
              createOriginPhysicalEpoch: originPhysicalEpoch,
              expectedRevision: storageBinding.revision,
              proofKind: 'stopped_ack',
              sandboxBindingRef: storageBinding.currentSandboxBindingRef,
              storageRef: storageBinding.storageRef,
              workspaceCleanupReadbackVerified: true,
            },
            this.storageTransitionWriter()
          );
        }
        throw error;
      }
      const attachedStorage = this.readNanoHost((owner) =>
        getWorkerStorageBinding(owner, { storageRef: storageBinding.storageRef })
      );
      if (
        attachedStorage?.state !== 'attached' ||
        attachedStorage.attachmentGeneration !== storageBinding.attachmentGeneration ||
        attachedStorage.currentSandboxBindingRef !== sandboxBindingRef
      )
        throw new Error('NanoHost Create receipt has no matching current attachment.');
      this.livePartialMaterializations.set(identity.packageSnapshotId, {
        attachmentGeneration: storageBinding.attachmentGeneration,
        deleteDispatched: false,
        expectedRevision: attachedStorage.revision,
        attemptId: attemptId,
        originPhysicalEpoch,
        sandboxBindingRef,
        sandboxId,
        storageRef: storageBinding.storageRef,
      });
      this.requireCurrentBackendPhysicalEpoch(identity, originPhysicalEpoch);
      const sandboxIdentity = createHash('sha256')
        .update(`${incarnationId}\0${attemptId}`)
        .digest('hex')
        .slice(0, 24);
      sharedSandbox = {
        bridgeOpen: false,
        oneShotCredentials,
        credentialMounts: new Map(
          runtimeCredentialBindings.map((binding) => [
            binding.target.path,
            {
              address: credentialBindingAddress(
                binding.declarationId,
                binding.planId,
                binding.receiptId
              ),
              initialReceiptHash: sha256Hex(binding.receiptId),
              currentReceiptHash: null,
              holder: null,
              receiptId: null,
            },
          ])
        ),
        providerComparisonValues: {},
        writerCleanupProved: false,
        imageDigest,
        maxActiveTurns: this.configuredActiveTurnCapacity(),
        originPhysicalEpoch,
        runtimeTargetId: requireNanoHostRuntimeTargetId(identity),
        sandboxBindingRef,
        sandboxId,
        sandboxCompatibilityKey,
        sandboxIntegrationBindingRef: `integration-binding-${sandboxIdentity}`,
        sandboxRuntimeId: incarnationId,
        workerStorageBinding: attachedStorage,
      };
      evidence.push(
        nanoHostEffectEvidence(environmentPackage.createdAt, imageResult, 'image'),
        nanoHostEffectEvidence(environmentPackage.createdAt, sandboxResult, 'sandbox')
      );
    }
    if (!sharedHarness) {
      const harnessIdentity = createHash('sha256')
        .update(
          `${sharedSandbox.sandboxRuntimeId}\0${sandboxCompatibilityKey}\0${harnessCompatibilityKey}`
        )
        .digest('hex')
        .slice(0, 24);
      sharedHarness = {
        maxActiveTurns: this.sharedSandboxes.has(sandboxCompatibilityKey)
          ? this.configuredActiveTurnCapacity()
          : sharedSandbox.maxActiveTurns,
        adapterId,
        adapterVersion,
        bindings: new Map(),
        harnessBindingRef: `harness-binding-${harnessIdentity}`,
        harnessCompatibilityKey,
        harnessInstanceId: `harness-${harnessIdentity}`,
        sandbox: sharedSandbox,
      };
    }
    const privateIdentity = createHash('sha256')
      .update(`${sharedHarness.harnessInstanceId}\0${environmentPackage.scope.launchId}`)
      .digest('hex')
      .slice(0, 24);
    const harnessHandleId = `session-binding-${privateIdentity}`;
    const existingBinding = sharedHarness.bindings.get(environmentPackage.scope.launchId);
    if (
      existingBinding &&
      (existingBinding.bindingCompatibilityKey !== bindingCompatibilityKey ||
        existingBinding.harnessHandleId !== harnessHandleId)
    ) {
      throw new Error('NanoHost AgentSession is incompatible with its retained native binding.');
    }
    this.sessions.set(environmentPackage.snapshotId, {
      environmentPackage,
      evidence,
      credentialReceipts: [],
      providerBindings,
      providerProtections: [],
      bindingCompatibilityKey,
      harnessHandleId,
      harnessBindingRef: sharedHarness.harnessBindingRef,
      harnessInstanceId: sharedHarness.harnessInstanceId,
      identity,
      attemptId: attemptId,
      nativeResume:
        context.sessionPlan?.mode === 'resume'
          ? {
              locator: context.sessionPlan.resumeSource.id,
              digest: context.sessionPlan.resumeSource.nativeHandleDigest,
            }
          : (context.nativeResume ?? null),
      sessionPlan: context.sessionPlan ?? null,
      harnessLoginSelection: context.harnessLoginSelection
        ? structuredClone(context.harnessLoginSelection)
        : null,
      nativeSessionReusable: false,
      recordNativeHandleDigest: null,
      pendingImports: [],
      runtimeCredentialValues,
      liveRouteTokens: null,
      runtimeCheckVersions: [
        ...(context.runtimeEnvCredentials ?? []),
        ...(context.runtimeFileCredentials ?? []),
      ].every(
        (item) =>
          item.grantId &&
          item.planId &&
          item.receiptId &&
          item.vaultReferenceId &&
          Number.isSafeInteger(item.materialVersion) &&
          item.materialVersion! > 0
      )
        ? [...(context.runtimeEnvCredentials ?? []), ...(context.runtimeFileCredentials ?? [])].map(
            (item) => ({
              ...('targetPath' in item
                ? { targetPath: item.targetPath }
                : { targetEnvVarName: item.targetEnvVarName }),
              vaultReferenceId: item.vaultReferenceId!,
              materialVersion: item.materialVersion!,
              grantId: item.grantId!,
              planId: item.planId!,
              receiptId: item.receiptId!,
            })
          )
        : null,
      pendingHarnessOperation: null,
      turnStopSettlement: null,
      retainedStagingPaths: [],
      sharedHarness,
      terminalInspectionComplete: false,
      turnStarted: false,
    });
    if (initializesNewSlot) {
      const initializationDb = openAdmittedWorkspaceReadDb(
        this.coreDb.dataRoot,
        environmentPackage.scope.workspaceId
      );
      try {
        await authorizeWorkspaceBaselineInitialization(
          initializationDb,
          this.workspaceCollectionIdentity(
            this.requireSession(environmentPackage.snapshotId),
            'baseline'
          )
        );
      } finally {
        initializationDb.sqlite.close();
      }
    }
    this.livePartialMaterializations.delete(identity.packageSnapshotId);
    this.requireSession(environmentPackage.snapshotId).pendingImports = preparedImports;
    const harnessMapKey = nanoHostSharedHarnessMapKey(
      sandboxCompatibilityKey,
      harnessCompatibilityKey
    );
    if (!this.sharedHarnesses.has(harnessMapKey)) {
      await createNanoHostHarnessRuntime(this.harnessWriter(), {
        maxActiveTurns: sharedHarness.maxActiveTurns,
        adapterId,
        adapterVersion,
        harnessBindingRef: sharedHarness.harnessBindingRef,
        harnessCompatibilityKey,
        harnessInstanceId: sharedHarness.harnessInstanceId,
        imageDigest: sharedSandbox.imageDigest,
        originPhysicalEpoch: sharedSandbox.originPhysicalEpoch,
        sandboxBindingRef: sharedSandbox.sandboxBindingRef,
        sandboxCompatibilityKey,
        sandboxIntegrationBindingRef: sharedSandbox.sandboxIntegrationBindingRef,
        sandboxRuntimeId: sharedSandbox.sandboxRuntimeId,
        runtimeTargetId: requireNanoHostRuntimeTargetId(identity),
        timestamp: environmentPackage.createdAt,
      });
      this.sharedSandboxes.set(sandboxCompatibilityKey, sharedSandbox);
      this.sharedHarnesses.set(harnessMapKey, sharedHarness);
    }
    if (existingBinding) {
      await copyNanoHostMeasuredHarnessIdentity(this.harnessWriter(), {
        harnessHandleId: existingBinding.harnessHandleId,
        imageDigest: sharedSandbox.imageDigest,
        timestamp: environmentPackage.createdAt,
      });
    }
    const cursorDb = borrowAdmittedWorkspaceReadDb(
      this.coreDb.dataRoot,
      environmentPackage.scope.workspaceId
    );
    let workspaceBaseCommits: Record<string, string> | undefined;
    const cursorRootRef = {
      workspaceId: cursorDb.workspaceId,
      databasePath: cursorDb.sqlite.name,
    };
    const cursor = readWorkspaceSnapshotCursor(
      cursorDb,
      this.workspaceCollectionIdentity(
        this.requireSession(environmentPackage.snapshotId),
        'materialize'
      )
    );
    const initial = cursor
      ? readWorkspaceBaselineIdentity(
          cursorDb,
          this.workspaceCollectionIdentity(
            this.requireSession(environmentPackage.snapshotId),
            'materialize'
          )
        )
      : undefined;
    if (cursor) {
      if (!initial)
        throw new WorkspaceCollectionError({
          outcome: 'recovery_required',
          cause: 'accepted_base_unknown',
        });
      const initialPackage = (
        await requireAgentEnvironmentPackageSnapshotAsync(
          cursorRootRef,
          initial.workspaceId,
          initial.packageSnapshotId
        )
      ).snapshot;
      const sourceIdentity = (aep: AgentEnvironmentPackage) =>
        aep.workspace.inputs
          .filter((input) => input.access === 'read-write')
          .map((input) => ({
            id: input.id,
            sourceId: input.source.sourceId,
            kind: input.source.kind,
            ...(input.source.kind === 'git'
              ? { url: input.source.url, commit: input.source.commit }
              : {}),
          }));
      if (!isDeepStrictEqual(sourceIdentity(initialPackage), sourceIdentity(environmentPackage)))
        throw new Error(
          'Workspace retained source/baseline conflicts; explicit reconciliation is required.'
        );
    }

    if (cursor?.acceptedCommit)
      workspaceBaseCommits = Object.fromEntries(
        environmentPackage.workspace.inputs
          .filter((input) => input.access === 'read-write' && input.source.kind === 'git')
          .map((input) => [input.id, cursor.acceptedCommit!])
      );
    return {
      ...(workspaceBaseCommits ? { workspaceBaseCommits } : {}),
      retainedStorage: {
        storageRef: sharedSandbox.workerStorageBinding.storageRef,
        workSlotRef: plannedWorkSlotRef,
        attachmentGeneration: sharedSandbox.workerStorageBinding.attachmentGeneration,
      },
      backendKind: 'openshell',
      command: {
        argv: [...environmentPackage.runtime.command.argv],
        workingDirectory: environmentPackage.runtime.command.workingDirectory,
      },
      controlMode: environmentPackage.control.mode,
      packageId: environmentPackage.packageId,
      packageSnapshotId: environmentPackage.snapshotId,
      requiredCapabilities: [...environmentPackage.backend.requiredCapabilities],
      sandbox: {
        name: identity.backendSessionId,
        source: sharedSandbox.imageDigest,
        state: 'created',
      },
      workspaceInputs: environmentPackage.workspace.inputs.map((workspaceInput) => ({
        access: workspaceInput.access,
        id: workspaceInput.id,
        kind: workspaceInput.kind,
        target: workspaceInput.target,
      })),
    };
  }

  /** Opens or inspects the exact Session, imports its Turn inputs, and accepts its baseline before the submission port. */
  public async prepareLaunch(
    materialization: WorkerGovernanceMaterializationRecord,
    workspaceDb: WorkspaceDb,
    deliverRuntimeFiles?: () => Promise<void>,
    admitSandboxTurn?: (
      reservation: SandboxTurnAdmission,
      expectedContinuityBasis?: FrozenThreadContinuityBasis
    ) => Promise<SandboxTurnWorkspaceAdmission>
  ): Promise<void> {
    const session = this.requireSession(materialization.packageSnapshotId);
    const beforeRun = admitSandboxTurn ? { workspaceDb, admit: admitSandboxTurn } : undefined;
    this.assertProviderProtection(session);
    this.workspaceCollectionIdentity(session, 'baseline');
    await yieldToMain();
    const storage = this.readNanoHost((owner) =>
      getWorkerStorageBindingForSandbox(owner, {
        sandboxBindingRef: session.sharedHarness.sandbox.sandboxBindingRef,
      })
    );
    const authorizeContributor = this.workerStorageAudienceAuthorizer(session.environmentPackage);
    await yieldToMain();
    if (
      !storage ||
      storage.state !== 'attached' ||
      !storage.contributors.every(authorizeContributor)
    ) {
      throw new WorkerStorageBindingError(
        'authorization_denied',
        'Worker storage contributor audience is no longer authorized.'
      );
    }
    const result = session.sharedHarness.sandbox.bridgeOpen
      ? { accepted: true, integrationReady: true, state: 'open' }
      : await this.effect(session.identity, session.attemptId, 'bridge.open', {
          attachmentGeneration: storage.attachmentGeneration,
          incarnationId: session.sharedHarness.sandbox.sandboxRuntimeId,
          sandboxBindingRef: session.sharedHarness.sandbox.sandboxBindingRef,
          sandboxIntegrationBindingRef: session.sharedHarness.sandbox.sandboxIntegrationBindingRef,
        });
    if (result.accepted !== true || result.integrationReady !== true || result.state !== 'open') {
      throw new Error('NanoHost bridge did not prove its Sandbox Integration readiness latch.');
    }
    session.sharedHarness.sandbox.bridgeOpen = true;
    const pendingImports = session.pendingImports;
    session.pendingImports = [];
    for (const file of pendingImports) await this.importPreparedReference(session, file);
    let binding = session.sharedHarness.bindings.get(session.environmentPackage.scope.launchId);
    const opensNewBinding = !binding;
    let workspaceGitBaseline: unknown;
    await yieldToMain();
    if (!binding) {
      for (const mount of session.sharedHarness.sandbox.credentialMounts?.values() ?? []) {
        if (mount.holder !== null && mount.holder !== session.environmentPackage.scope.launchId)
          throw new Error('NanoHost cannot open a child over a predecessor credential mount.');
      }
      // A resumed open must accept a ready proof, so the recorder is required before that dispatch; a new conversation may stay pending and is checked only once a ready digest is accepted.
      if (session.nativeResume !== null && !session.recordNativeHandleDigest) {
        throw new Error(
          'NanoHost session.open requires its AgentSession recorder before dispatch.'
        );
      }
      const receiver = {
        workspaceId: session.environmentPackage.scope.workspaceId,
        threadId: session.environmentPackage.scope.threadId,
      };
      const thread = readProduct(
        workspaceDb.sqlite,
        { kind: 'workspace', workspaceId: receiver.workspaceId },
        'thread',
        receiver.threadId
      );
      if (!thread) throw new Error('NanoHost session.open Thread is unavailable.');
      const login = Object.hasOwn(thread.record, 'login')
        ? NativeThreadLoginSchema.parse(thread.record.login)
        : undefined;
      // Refuse orphaned active affinity; this read does not recover an unknown close ACK.
      // A deliberate new request after owned cleanup still needs current continuity and the
      // canonical selection/cooldown checks. A cleared private Thread remains private.
      if (
        login?.referenceId != null &&
        this.readNanoHost((native) => readNanoHostThreadHandleLaunch(native, receiver))
          ?.launchId !== session.environmentPackage.scope.launchId
      )
        throw new WorkerGovernanceCapacityUnavailableError(
          'The active Thread Login has no current native binding; inspection is required.'
        );
      this.requireRc2ParticipantAdmission(session, false);
      if (session.sessionPlan?.mode === 'bind') {
        throw new Error('NanoHost BIND plan requires its exact live resident binding.');
      }
      if (
        this.readNanoHost(({ sqlite }) =>
          hasParticipantLaunchOriginalCommit(sqlite, session.environmentPackage.scope.launchId)
        )
      ) {
        throw new Error(
          'Participant run reservation conflicts with an existing or closed launch identity.'
        );
      }
      await yieldToMain();
      if (beforeRun && session.sessionPlan) {
        const preflightAttempt = requireSchedulerExecutionAttempt(this.coreDb, session.attemptId);
        const durableOriginal = this.readNanoHost(({ sqlite }) =>
          readParticipantRunReservation(sqlite, preflightAttempt.attemptId)
        );
        if (!durableOriginal) {
          const preflightSelected = {
            agentId: session.environmentPackage.agent.agentId,
            runtimeKind: session.environmentPackage.agent.runtimeKind,
            adapter: session.sharedHarness.adapterId,
          };
          const preflightSnapshot = readQueuedSandboxTurn(
            beforeRun.workspaceDb.sqlite,
            preflightAttempt,
            () =>
              captureThreadContinuityInSnapshot(beforeRun.workspaceDb, preflightAttempt.threadId)
          );
          if (!preflightSnapshot) {
            throw new Error('Sandbox run reservation requires its original Queued Turn.');
          }
          const preflightPlan = preflightSnapshot.observed
            ? await resolveThreadSessionPlanFromContinuityAsync(
                preflightAttempt.threadId,
                preflightSelected,
                beforeRun.workspaceDb,
                preflightSnapshot.observed,
                null,
                async (wsId, lId, snapshotId) =>
                  JSON.parse(
                    await getControlStoreWorkerClient().journal(
                      {
                        dataRoot: beforeRun.workspaceDb.dataRoot,
                        workspacePath: beforeRun.workspaceDb.sqlite.name,
                      },
                      {
                        kind: 'aep-snapshot-read-named',
                        workspaceId: wsId,
                        launchId: lId,
                        snapshotId,
                      }
                    )
                  )
              )
            : null;
          if (!preflightPlan) {
            throw new Error('Sandbox run reservation requires its original Queued Turn.');
          }
          if (preflightPlan.mode === 'refuse') {
            throw new Error(preflightPlan.message);
          }
          if (
            preflightPlan.mode !== session.sessionPlan.mode ||
            !isDeepStrictEqual(preflightPlan.observedBasis, session.sessionPlan.observedBasis) ||
            preflightPlan.requestedSession !== session.sessionPlan.requestedSession ||
            preflightPlan.sourceReportRunId !== session.sessionPlan.sourceReportRunId
          ) {
            throw new Error('Sandbox run reservation resume selection changed after preparation.');
          }
        }
      }
      await openNanoHostHarnessHandle(this.harnessWriter(), {
        nativeEnvironment: session.environmentPackage.runtime.environment
          ? {
              agentId: session.environmentPackage.agent.agentId,
              ...session.environmentPackage.runtime.environment,
            }
          : undefined,
        bindingCompatibilityKey: session.bindingCompatibilityKey,
        launchId: session.environmentPackage.scope.launchId,
        harnessHandleId: session.harnessHandleId,
        effectiveSetupGeneration: 1,
        harnessInstanceId: session.harnessInstanceId,
        threadId: session.environmentPackage.scope.threadId,
        timestamp: new Date().toISOString(),
        workspaceId: session.environmentPackage.scope.workspaceId,
      });
      const retainedBinding = this.readNanoHost(({ sqlite }) =>
        drizzle(sqlite).get(sql`SELECT runtime_env_check_versions_json AS versions
        FROM harness_handles WHERE harness_handle_id=${session.harnessHandleId} AND harness_instance_id=${session.harnessInstanceId} AND launch_id=${session.environmentPackage.scope.launchId}`)
      ) as { versions: string | null } | undefined;
      if (!retainedBinding) throw new Error('Original credential binding lineage is unavailable.');
      await initializeNanoHostRuntimeCheckVersions(this.harnessWriter(), {
        harnessHandleId: session.harnessHandleId,
        harnessInstanceId: session.harnessInstanceId,
        launchId: session.environmentPackage.scope.launchId,
        expectedVersionsJson: retainedBinding.versions,
        versions: session.runtimeCheckVersions,
      });
      // Binding lineage must exist for Vault delivery, but a child must not see a wipe byte.
      await deliverRuntimeFiles?.();
      const { opened, openedReady } = await withLifecycleStageTelemetry(
        {
          ...session.environmentPackage.scope,
          packageSnapshotId: session.environmentPackage.snapshotId,
          workerKind: session.environmentPackage.agent.runtimeKind,
          stage: 'session.open.inspect',
          rejectionOutcome: 'unknown',
        },
        async () => {
          const opened = await this.queueAndWaitForHarnessOperation(
            session,
            'session.open',
            {
              adapterId: session.sharedHarness.adapterId,
              maxActiveTurns: session.sharedHarness.maxActiveTurns,
              nativeEnvironment: session.environmentPackage.runtime.environment?.values,
              bindingCompatibilityKey: session.bindingCompatibilityKey,
              launchId: session.environmentPackage.scope.launchId,
              harnessHandleId: session.harnessHandleId,
              effectiveSetupGeneration: 1,
              resume:
                session.sessionPlan?.mode === 'resume'
                  ? {
                      locator: session.sessionPlan.resumeSource.id,
                      digest: session.sessionPlan.resumeSource.nativeHandleDigest,
                    }
                  : session.sessionPlan
                    ? null
                    : session.nativeResume,
              threadId: session.environmentPackage.scope.threadId,
              workspaceId: session.environmentPackage.scope.workspaceId,
            },
            undefined,
            beforeRun
          );
          // A resumed conversation proves the predecessor's exact handle at open; a new one may stay
          // pending until its first Turn creates the conversation.
          const openedReady =
            opened.nativeHandleState === 'ready' &&
            typeof opened.nativeHandleDigest === 'string' &&
            /^[0-9a-f]{64}$/.test(opened.nativeHandleDigest);
          if (
            opened.state !== 'open' ||
            opened.maxActiveTurns !== session.sharedHarness.maxActiveTurns ||
            !(
              openedReady ||
              (opened.nativeHandleState === 'pending' && opened.nativeHandleDigest === null)
            ) ||
            (session.nativeResume !== null &&
              (!openedReady || opened.nativeHandleDigest !== session.nativeResume.digest))
          ) {
            throw new Error('NanoHost Harness session.open result is incompatible.');
          }
          return { opened, openedReady };
        }
      );
      workspaceGitBaseline = opened.workspaceGitBaseline;
      binding = {
        bindingCompatibilityKey: session.bindingCompatibilityKey,
        harnessHandleId: session.harnessHandleId,
        nativeHandleDigest: openedReady ? (opened.nativeHandleDigest as string) : null,
        nextTurnSequence: 0,
        runtimeCredentialValues: session.runtimeCredentialValues,
      };
      session.sharedHarness.bindings.set(session.environmentPackage.scope.launchId, binding);
      if (binding.nativeHandleDigest !== null) {
        await this.recordAcceptedNativeHandleDigest(session, binding.nativeHandleDigest);
      }
    } else {
      if (deliverRuntimeFiles)
        throw new Error('Mounted credential delivery requires a new NanoHost child.');
      if (
        session.sessionPlan &&
        (session.sessionPlan.mode !== 'bind' ||
          session.sessionPlan.residentLaunchId !== session.environmentPackage.scope.launchId ||
          binding.nativeHandleDigest !== session.sessionPlan.resumeSource.nativeHandleDigest)
      ) {
        throw new Error('NanoHost resident AgentSession does not match its prepared BIND plan.');
      }
      await copyNanoHostMeasuredHarnessIdentity(this.harnessWriter(), {
        harnessHandleId: session.harnessHandleId,
        imageDigest: session.sharedHarness.sandbox.imageDigest,
        timestamp: new Date().toISOString(),
      });
      // The resident host fixed its environment at open; resolve its recorded versions for collection.
      session.runtimeCredentialValues = binding.runtimeCredentialValues ?? null;
      session.runtimeCredentialValues = await this.restoreCollectionRuntimeCredentials(
        session,
        workspaceDb
      );
      binding.runtimeCredentialValues = session.runtimeCredentialValues;
      await withLifecycleStageTelemetry(
        {
          ...session.environmentPackage.scope,
          packageSnapshotId: session.environmentPackage.snapshotId,
          workerKind: session.environmentPackage.agent.runtimeKind,
          stage: 'session.open.inspect',
          rejectionOutcome: 'unknown',
        },
        async () => {
          const inspected = await this.queueAndWaitForHarnessOperation(
            session,
            'session.inspect',
            {
              launchId: session.environmentPackage.scope.launchId,
              harnessHandleId: session.harnessHandleId,
            },
            undefined,
            beforeRun
          );
          if (
            inspected.state !== 'open' ||
            inspected.cleanupState !== 'clean' ||
            inspected.nativeHandleState !== 'ready' ||
            inspected.nativeHandleDigest !== binding!.nativeHandleDigest
          ) {
            throw new Error('NanoHost resident AgentSession is not ready for its next Turn.');
          }
          if (binding!.nativeHandleDigest)
            await session.runAdmission?.recordSession(binding!.nativeHandleDigest);
        }
      );
    }
    await this.ensureWorkspaceBaseline(session, opensNewBinding, workspaceGitBaseline);
    session.evidence.push(
      nanoHostEffectEvidence(session.environmentPackage.createdAt, result, 'bridge')
    );
  }

  /** Requires the authenticated consumer and this backend's immutable physical origin after every wait. */
  private requireHarnessLoginSession(context: HarnessLoginContext): NanoHostBackendTurnSession {
    const session = this.requireSession(context.packageSnapshotId);
    const scope = session.environmentPackage.scope;
    const attempt = requireSchedulerExecutionAttempt(this.coreDb, session.attemptId);
    if (
      !this.supportsHarnessLogin() ||
      session.environmentPackage.schemaVersion !== 1 ||
      session.environmentPackage.llm.mode !== 'harness' ||
      session.environmentPackage.agent.runtimeKind !== 'codex' ||
      session.environmentPackage.control.adapter?.targetRuntime !== 'codex' ||
      scope.workspaceId !== context.workspaceId ||
      scope.threadId !== context.threadId ||
      scope.turnId !== context.turnId ||
      scope.launchId !== context.launchId ||
      session.harnessHandleId !== context.harnessHandleId ||
      session.identity.runtimeTargetId !== context.runtimeTargetId ||
      session.attemptId !== context.leaseId ||
      attempt.phase !== 'open' ||
      attempt.inputRef !== context.packageSnapshotId ||
      attempt.deadline === null ||
      Date.parse(attempt.deadline) <= Date.now() ||
      session.turnStopSettlement
    )
      throw new Error('Native Login consumer is unavailable.');
    requireHarnessLoginBinding(this.coreDb, context, new Date().toISOString());
    this.requireCurrentBackendPhysicalEpoch(session.identity, context.physicalEpoch);
    return session;
  }

  /** Exposes only the actual carried resume pair, after repeating current native consumer authority. */
  public readHarnessLoginNativeResume(
    context: HarnessLoginContext
  ): WorkerGovernanceNativeResume | null {
    const resume = this.requireHarnessLoginSession(context).nativeResume;
    return resume === null ? null : Object.freeze({ ...resume });
  }

  /** Returns the frozen first-supply proposal only from the authenticated live Turn owner. */
  public readHarnessLoginSelection(
    context: HarnessLoginContext
  ): PreparedHarnessLoginSelection | null {
    return this.requireHarnessLoginSession(context).harnessLoginSelection;
  }

  /** No native Login supply is admitted in Phase D. */
  public readCompletedHarnessLoginSupply(context: HarnessLoginContext): never {
    this.requireHarnessLoginSession(context);
    throw new Error('Native Login previous completion is unavailable.');
  }

  public completeHarnessLogin: ConfiguredWorkerLifecycleRuntime['completeHarnessLogin'] = async (
    context
  ) => {
    this.requireSession(context.packageSnapshotId);
    throw new Error('Native Login completion does not match its original supply.');
  };

  /** Current Core facts stay conjunctive with placement proof and configuration identity. */
  private assertProviderBindingAuthority(
    environmentPackage: AgentEnvironmentPackage,
    binding: WorkerProviderCredentialBinding
  ) {
    const declaration = environmentPackage.credentials.declarations.find(
      (value) => value.id === binding.declarationId
    );
    if (!declaration || declaration.visibility !== 'sandbox-provider')
      throw new Error('Provider declaration is unavailable.');
    const current = assertCurrentWorkerCredentialAuthority(
      this.coreDb,
      environmentPackage,
      () => new Date().toISOString(),
      declaration
    );
    const plan = getVaultInjectionPlan(this.coreDb, binding.planId);
    if (
      current.reference.referenceId !== binding.vaultReferenceId ||
      current.reference.currentVersion !== binding.materialVersion ||
      !plan ||
      plan.status !== 'active' ||
      plan.grantId !== binding.grantId ||
      plan.packageSnapshotId !== environmentPackage.snapshotId ||
      plan.injectionVisibility !== 'backend-provider' ||
      plan.targetEnvVarName !== binding.credentialKey ||
      (this.readProviderAccessShape &&
        !isDeepStrictEqual(this.readProviderAccessShape(binding.profileId), binding.accessShape)) ||
      !currentWorkerLineageWorkspaceAuthority(
        this.coreDb,
        { ...environmentPackage.scope, packageSnapshotId: environmentPackage.snapshotId },
        'network.egress',
        true
      )
    ) {
      throw new Error(
        'Provider supply has no current exact grant, generation and network authority.'
      );
    }
    return current;
  }

  /** Both preparation and submit independently refuse missing or stale Provider completion. */
  private assertProviderProtection(session: NanoHostBackendTurnSession): void {
    requireWorkerProviderBindings(
      session.environmentPackage,
      session.providerBindings,
      this.readProviderAccessShape
    );
    for (const binding of session.providerBindings) {
      this.assertProviderBindingAuthority(session.environmentPackage, binding);
      const proofs = session.providerProtections.filter(
        (proof) => proof.planId === binding.planId && proof.receiptId === binding.receiptId
      );
      if (proofs.length !== 1) throw new Error('Provider protection is incomplete.');
      requireWorkerProviderProtection(binding, proofs[0]);
      const receipt = getVaultInjectionReceipt(this.coreDb, binding.receiptId);
      if (
        !receipt ||
        receipt.revocationStatus !== 'active' ||
        receipt.planId !== binding.planId ||
        receipt.grantId !== binding.grantId ||
        receipt.launchId !== session.environmentPackage.scope.launchId
      )
        throw new Error('Provider canonical receipt is incomplete.');
    }
  }

  /** Returns a copy of original preparation, not permission to resolve or deliver material. */
  public readProviderCredentialBinding(
    packageSnapshotId: string,
    planId: string,
    receiptId: string
  ): WorkerProviderCredentialBinding | undefined {
    const binding = this.sessions
      .get(packageSnapshotId)
      ?.providerBindings.find((value) => value.planId === planId && value.receiptId === receiptId);
    return binding ? structuredClone(binding) : undefined;
  }

  /** Releases material only within its governed effect, before the first Worker bridge starts. */
  public async deliverProviderCredentialBinding(
    packageSnapshotId: string,
    planId: string,
    receiptId: string,
    credentialValue: string,
    materialVersion: number,
    recheckAuthority: () => Promise<void>
  ): Promise<WorkerProviderProtectionProof> {
    const session = this.requireSession(packageSnapshotId);
    const binding = session.providerBindings.find(
      (value) => value.planId === planId && value.receiptId === receiptId
    );
    if (!binding || binding.materialVersion !== materialVersion)
      throw new Error('Admitted Provider supply is unavailable.');
    if (
      session.providerProtections.some(
        (proof) => proof.planId === planId && proof.receiptId === receiptId
      )
    )
      throw new Error('Inspect the original Provider receipt; delivery will not replay.');
    await recheckAuthority();
    const current = this.assertProviderBindingAuthority(session.environmentPackage, binding);
    const body = Buffer.from(credentialValue, 'utf8');
    if (body.length === 0 || body.length > 1024 * 1024)
      throw new Error('Provider content bound is invalid.');
    const comparison = session.sharedHarness.sandbox.providerComparisonValues;
    if (comparison === null)
      throw new Error('Original Provider comparison evidence is unavailable.');
    // This map is comparison-only. It never enters session.open or the Worker environment.
    comparison[receiptId] = credentialValue;
    const providerBinding = WorkerProviderEffectIntentSchema.parse({
      ...binding,
      deploymentId: session.identity.deploymentId,
      workspaceId: session.environmentPackage.scope.workspaceId,
      policyIntent: {
        additionalFilesystemGrants: openShellFilesystemGrantsFromPackagePolicy(
          session.environmentPackage
        ),
        additionalNetworkEndpoints: openShellNetworkEndpointsFromPackagePolicy(
          session.environmentPackage
        ),
      },
      ...(current.grant.expiresAt ? { expiresAtMs: Date.parse(current.grant.expiresAt) } : {}),
    });
    const imported = await this.effect(
      session.identity,
      session.attemptId,
      'reference.import',
      {
        incarnationId: session.sharedHarness.sandbox.sandboxRuntimeId,
        attachmentGeneration:
          session.sharedHarness.sandbox.workerStorageBinding.attachmentGeneration,
        entryKind: 'file',
        executable: false,
        slot: 'runtime-credential',
        relativePath: credentialBindingAddress(binding.declarationId, planId, receiptId),
        sandboxId: session.sharedHarness.sandbox.sandboxId,
        body,
        byteLength: body.length,
        sha256: `sha256:${sha256Hex(body)}`,
        providerBinding,
      },
      undefined,
      undefined,
      undefined,
      async () => {
        await recheckAuthority();
        return () => {
          this.assertProviderBindingAuthority(session.environmentPackage, binding);
        };
      }
    );
    await recheckAuthority();
    this.assertProviderBindingAuthority(session.environmentPackage, binding);
    const proof = requireWorkerProviderProtection(binding, imported.providerProtection);
    session.providerProtections.push(proof);
    return proof;
  }

  /** Wipes the closed member's installed material on the original inode before the successor materializes. */
  /** The existing supply owner realizes the exact admitted file under its Vault operation. */
  public async deliverCredentialBinding(
    packageSnapshotId: string,
    planId: string,
    receiptId: string,
    credentialValue: string,
    materialVersion: number,
    recheckAuthority: () => Promise<void>
  ): Promise<WorkerCredentialReceipt> {
    const session = this.requireSession(packageSnapshotId);
    assertCurrentWorkerCredentialAuthority(this.coreDb, session.environmentPackage);
    if (
      session.credentialReceipts.some(
        (proof) => proof.planId === planId && proof.receiptId === receiptId
      )
    )
      throw new Error(
        'Inspect the original credential delivery receipt; delivery will not replay.'
      );
    const prepared = session.runtimeCheckVersions?.find(
      (value) => value.planId === planId && value.receiptId === receiptId
    );
    const declaration = session.environmentPackage.credentials.declarations.find(
      (value) =>
        value.visibility === 'runtime-file' &&
        value.vaultGrantId === prepared?.grantId &&
        value.targetPath === prepared?.targetPath
    );
    if (
      !prepared?.targetPath ||
      prepared.materialVersion !== materialVersion ||
      declaration?.visibility !== 'runtime-file'
    )
      throw new Error('Admitted credential supply or generation is unavailable.');
    const binding = workerCredentialFileBinding({
      ...prepared,
      declarationId: declaration.id,
      targetPath: prepared.targetPath,
    });
    const body = Buffer.from(credentialValue, 'utf8');
    if (body.length === 0 || body.length > NANO_HOST_FILE_EXPORT_MAX_BYTES)
      throw new Error('Credential binding content bound is invalid.');
    // Retain comparison evidence before an attempted import, including uncertain completion.
    if (!session.runtimeCredentialValues)
      throw new Error('Credential comparison owner is unavailable.');
    session.runtimeCredentialValues[prepared.targetPath] = credentialValue;
    const resident = session.sharedHarness.bindings.get(session.environmentPackage.scope.launchId);
    if (resident) resident.runtimeCredentialValues = session.runtimeCredentialValues;
    assertCurrentWorkerCredentialAuthority(this.coreDb, session.environmentPackage);
    const mount = session.sharedHarness.sandbox.credentialMounts?.get(prepared.targetPath);
    const priorHash = mount?.currentReceiptHash;
    const address =
      mount?.address ?? credentialBindingAddress(binding.declarationId, planId, receiptId);
    const proof = await this.importPreparedReference(
      session,
      {
        credentialBinding: binding,
        relativePath: priorHash ? `${address}/${priorHash}/${sha256Hex(receiptId)}` : address,
        slot: priorHash ? 'runtime-credential-replace' : 'runtime-credential',
        entryKind: 'file',
        executable: false,
        body,
        byteLength: body.length,
        contentDigest: `sha256:${sha256Hex(body)}`,
      },
      recheckAuthority
    );
    if (!proof) throw new Error('Placement credential protection is unproved.');
    if (mount) {
      mount.currentReceiptHash = priorHash ? sha256Hex(receiptId) : mount.initialReceiptHash;
      mount.holder = session.environmentPackage.scope.launchId;
      mount.receiptId = receiptId;
    }
    session.credentialReceipts.push(proof);
    return proof;
  }

  /** A single private import implementation serves ordinary supply, delivery and replacement. */
  private async importPreparedReference(
    session: NanoHostBackendTurnSession,
    file: NanoHostContextPackageImport,
    recheckAuthority?: (() => Promise<void>) | (() => Promise<() => void>)
  ): Promise<WorkerCredentialReceipt | undefined> {
    if (file.credentialBinding && !recheckAuthority)
      throw new Error('Credential effect admission readback is unavailable.');
    const carriage =
      file.credentialBinding && recheckAuthority
        ? prepareRuntimeFileCarriage(
            this.coreDb,
            session.environmentPackage,
            file.credentialBinding,
            async () => {
              await recheckAuthority();
            }
          )
        : undefined;
    const imported = await this.effect(
      session.identity,
      session.attemptId,
      'reference.import',
      {
        incarnationId: session.sharedHarness.sandbox.sandboxRuntimeId,
        attachmentGeneration:
          session.sharedHarness.sandbox.workerStorageBinding.attachmentGeneration,
        entryKind: file.entryKind,
        relativePath: file.relativePath,
        sandboxId: session.sharedHarness.sandbox.sandboxId,
        slot: file.slot,
        ...(file.entryKind === 'file'
          ? {
              ...(file.source ? { source: file.source } : { body: file.body }),
              byteLength: file.byteLength,
              executable: file.executable,
              sha256: file.contentDigest,
            }
          : {}),
      },
      undefined,
      undefined,
      undefined,
      carriage?.beforeDelivery ?? recheckAuthority,
      carriage?.deadlineUnixMs
    );
    session.evidence.push(
      nanoHostEffectEvidence(session.environmentPackage.createdAt, imported, 'reference-import')
    );
    if (!file.credentialBinding) return undefined;
    return {
      declarationId: file.credentialBinding.declarationId,
      planId: file.credentialBinding.planId,
      receiptId: file.credentialBinding.receiptId,
      materialVersion: file.credentialBinding.material.version,
      access: 'read-only',
      realizedProtection: WorkerCredentialProtectionSchema.parse(imported.credentialProtection),
    };
  }

  /** Replacement realizes the same file binding; it does not claim application reload. */
  public async replaceCredentialBinding(
    input: Parameters<NonNullable<WorkerGovernanceBackend['replaceCredentialBinding']>>[0],
    recheckAuthority: () => Promise<void>
  ): Promise<WorkerCredentialReceipt> {
    const session = this.requireSession(input.inputRef!);
    const attempt = requireSchedulerExecutionAttempt(this.coreDb, input.attemptId);
    if (
      attempt.phase !== 'open' ||
      attempt.backendId !== this.id ||
      attempt.inputRef !== input.inputRef ||
      attempt.bindingRef !== input.bindingRef ||
      session.attemptId !== input.attemptId ||
      !session.turnStarted ||
      (attempt.deadline !== null && attempt.deadline <= new Date().toISOString())
    )
      throw new Error('Credential replacement has no exact live execution authority.');
    WorkerCredentialBindingsSchema.parse([input.binding]);
    const declaration = session.environmentPackage.credentials.declarations.find(
      (value) => value.id === input.binding.declarationId
    );
    if (
      declaration?.visibility !== 'runtime-file' ||
      declaration.targetPath !== input.binding.target.path
    )
      throw new Error('Credential replacement contradicts its admitted declaration.');
    const { reference } = assertCurrentWorkerCredentialAuthority(
      this.coreDb,
      session.environmentPackage,
      () => new Date().toISOString(),
      declaration
    );
    if (
      reference.referenceId !== input.binding.material.referenceId ||
      reference.currentVersion !== input.binding.material.version
    )
      throw new Error('Credential replacement material generation changed.');
    const body = Buffer.from(input.credentialValue, 'utf8');
    if (body.length === 0 || body.length > 256 * 1024 * 1024)
      throw new Error('Credential binding content bound is invalid.');
    const db = openAdmittedWorkspaceReadDb(
      this.coreDb.dataRoot,
      session.environmentPackage.scope.workspaceId
    );
    try {
      const values = await this.restoreCollectionRuntimeCredentials(session, db);
      const row = this.readNanoHost(({ sqlite }) =>
        drizzle(sqlite).get(sql`SELECT schema_version AS schemaVersion,
        runtime_env_check_versions_json AS versions FROM harness_handles
        WHERE harness_handle_id=${session.harnessHandleId} AND harness_instance_id=${session.harnessInstanceId} AND launch_id=${session.environmentPackage.scope.launchId}`)
      ) as { schemaVersion: unknown; versions: string } | undefined;
      if (!row) throw new Error('Original credential binding lineage is unavailable.');
      readRetainedV1(row, () => row);
      const versions = JSON.parse(row.versions) as NonNullable<
        NanoHostBackendTurnSession['runtimeCheckVersions']
      >;
      const original = versions.find(
        (version) =>
          version.targetPath === input.binding.target.path &&
          version.planId === input.binding.planId
      );
      if (!original || original.vaultReferenceId !== reference.referenceId)
        throw new Error('Original credential binding lineage is unavailable.');
      const mount = session.sharedHarness.sandbox.credentialMounts?.get(input.binding.target.path);
      if (
        mount &&
        (mount.currentReceiptHash === null ||
          mount.holder !== session.environmentPackage.scope.launchId)
      )
        throw new Error('Credential replacement has no current mount custody.');
      const address =
        mount?.address ??
        credentialBindingAddress(input.binding.declarationId, original.planId, original.receiptId);
      const invocation = sha256Hex(input.binding.receiptId);
      const predecessor = mount?.currentReceiptHash ?? sha256Hex(input.expectedReceiptId);
      const current = assertCurrentWorkerCredentialAuthority(
        this.coreDb,
        session.environmentPackage,
        () => new Date().toISOString(),
        declaration
      );
      if (
        current.reference.referenceId !== input.binding.material.referenceId ||
        current.reference.currentVersion !== input.binding.material.version
      )
        throw new Error('Credential material generation changed before replacement.');
      // Persist comparison lineage and retain its value BEFORE a possibly partial/unknown rewrite.
      // This is not a completed receipt: a restart without that receipt must refuse collection.
      const version = {
        targetPath: input.binding.target.path,
        vaultReferenceId: reference.referenceId,
        materialVersion: input.binding.material.version,
        grantId: declaration.vaultGrantId,
        planId: input.binding.planId,
        receiptId: input.binding.receiptId,
      };
      await appendNanoHostRuntimeCheckVersion(this.harnessWriter(), {
        harnessHandleId: session.harnessHandleId,
        harnessInstanceId: session.harnessInstanceId,
        launchId: session.environmentPackage.scope.launchId,
        expectedVersionsJson: row.versions,
        version,
      });
      versions.push(version);
      values[credentialComparisonKey(input.binding.target.path, input.binding.receiptId)] =
        input.credentialValue;
      session.runtimeCredentialValues = values;
      session.runtimeCheckVersions = versions;
      const binding = session.sharedHarness.bindings.get(session.environmentPackage.scope.launchId);
      if (binding) binding.runtimeCredentialValues = values;
      const proof = await this.importPreparedReference(
        session,
        {
          credentialBinding: input.binding,
          relativePath: `${address}/${predecessor}/${invocation}`,
          slot: 'runtime-credential-replace',
          entryKind: 'file',
          executable: false,
          body,
          byteLength: body.length,
          contentDigest: `sha256:${sha256Hex(body)}`,
        },
        recheckAuthority
      );
      if (!proof) throw new Error('Credential replacement protection is unproved.');
      if (mount) {
        mount.currentReceiptHash = invocation;
        mount.receiptId = input.binding.receiptId;
      }
      session.credentialReceipts = session.credentialReceipts.filter(
        (value) => value.planId !== proof.planId
      );
      session.credentialReceipts.push(proof);
      return proof;
    } finally {
      db.sqlite.close();
    }
  }

  /**
   * Native revocation closes the containment domain; unlinking a path is insufficient.
   * An admitted owner serves the drain, the whole-Sandbox cleanup and an uncertain cleanup's
   * unknown fence; while that owner is unavailable, revocation refuses before any read.
   */
  public async revokeCredentialBinding(
    input: Parameters<NonNullable<WorkerGovernanceBackend['revokeCredentialBinding']>>[0]
  ): Promise<{ state: 'removed' | 'unknown'; fenceRef: string | null }> {
    if (this.nanoHostOwner?.state === 'unavailable') return this.unavailableNanoHostRuntime();
    const attempt = requireSchedulerExecutionAttempt(this.coreDb, input.attemptId);
    const anchor = this.readNanoHost((native) => getWorkerBackendSession(native, input.attemptId));
    if (
      attempt.backendId !== this.id ||
      commandInputHash(schedulerExecutionCorrelation(attempt)) !==
        commandInputHash(inputCorrelation(input)) ||
      !anchor ||
      anchor.packageSnapshotId !== input.inputRef ||
      anchor.launchId !== attempt.launchId ||
      anchor.workspaceId !== attempt.workspaceId ||
      anchor.threadId !== attempt.threadId
    )
      throw new Error('Credential revocation has no exact placement authority.');
    const session = this.sessions.get(input.inputRef!);
    const db = openAdmittedWorkspaceReadDb(this.coreDb.dataRoot, attempt.workspaceId);
    let environmentPackage: AgentEnvironmentPackage;
    try {
      environmentPackage =
        session?.environmentPackage ??
        requireAgentEnvironmentPackageSnapshot(db, attempt.workspaceId, input.inputRef!).snapshot;
    } finally {
      db.sqlite.close();
    }
    const declaration = environmentPackage.credentials.declarations.find(
      (value) => value.id === input.declarationId
    );
    const plan = getVaultInjectionPlan(this.coreDb, input.planId);
    const receipt = getVaultInjectionReceipt(this.coreDb, input.receiptId);
    if (
      (session && session.attemptId !== input.attemptId) ||
      !declaration ||
      (declaration.visibility !== 'runtime-file' &&
        declaration.visibility !== 'sandbox-provider') ||
      !plan ||
      plan.grantId !== declaration.vaultGrantId ||
      (declaration.visibility === 'runtime-file'
        ? plan.targetPath !== declaration.targetPath
        : plan.injectionVisibility !== 'backend-provider' ||
          plan.targetEnvVarName !== declaration.provider.credentialKey) ||
      receipt?.planId !== plan.planId ||
      receipt.launchId !== attempt.launchId
    )
      throw new Error('Credential revocation contradicts its exact binding.');
    await drainNanoHostSandboxAdmission(this.harnessWriter(), {
      sandboxBindingRef: anchor.sandboxBindingRef,
      originPhysicalEpoch: anchor.originPhysicalEpoch,
    });
    await this.cleanupSession(session?.identity ?? this.durableBackendSessionIdentity(anchor), {
      failedCloseout: true,
      wholeSandbox: true,
    });
    return { state: 'removed', fenceRef: null };
  }

  /** Submits once at native turn.start after finalized package, accepted baseline and current authority. */
  public async submit(
    input: ExecutionBackendCorrelation & {
      readonly deadline: string;
      readonly credentialBindings?: readonly WorkerCredentialFileBinding[];
    }
  ): Promise<ExecutionBackendObservation> {
    const attempt = requireSchedulerExecutionAttempt(this.coreDb, input.attemptId);
    if (
      attempt.backendId !== this.id ||
      commandInputHash(schedulerExecutionCorrelation(attempt)) !==
        commandInputHash(inputCorrelation(input)) ||
      attempt.deadline !== input.deadline ||
      attempt.phase !== 'open' ||
      Date.parse(input.deadline) <= Date.now()
    )
      throw new Error('Native submit has no current exact attempt authority.');
    const session = this.requireSession(input.inputRef!);
    this.assertProviderProtection(session);
    const credentialReceipts = requireExecutionCredentialReceipts(
      input.credentialBindings ?? [],
      session.credentialReceipts
    );
    if (
      session.attemptId !== attempt.attemptId ||
      session.environmentPackage.scope.launchId !== attempt.launchId
    )
      throw new Error('Native submit binding contradicts its attempt.');
    this.requireCurrentBackendPhysicalEpoch(session.identity);
    const workspaceDb = borrowAdmittedWorkspaceReadDb(this.coreDb.dataRoot, attempt.workspaceId);
    const workspaceRootRef = {
      workspaceId: workspaceDb.workspaceId,
      databasePath: workspaceDb.sqlite.name,
    };
    const baselineIdentity = this.workspaceCollectionIdentity(session, 'baseline');
    const baseline = readWorkspaceBaselineIdentity(workspaceDb, baselineIdentity);
    const baselineCursor = readWorkspaceSnapshotCursor(workspaceDb, baselineIdentity);
    const retainedRecord = await findNamedAgentEnvironmentPackageSnapshotAsync(
      workspaceRootRef,
      attempt.workspaceId,
      attempt.launchId,
      input.inputRef!
    );
    if (!retainedRecord) {
      throw new Error(`Agent environment package snapshot not found: ${input.inputRef!}`);
    }
    this.requireDurableHarnessHandleProvenance(
      session.environmentPackage,
      attempt.attemptId,
      retainedRecord
    );
    const retained = retainedRecord.snapshot;
    const baselinePackage =
      baseline &&
      (
        await findNamedAgentEnvironmentPackageSnapshotAsync(
          workspaceRootRef,
          baseline.workspaceId,
          baseline.launchId,
          baseline.packageSnapshotId
        )
      )?.snapshot;
    if (
      !baseline ||
      !baselinePackage ||
      baseline.workspaceId !== attempt.workspaceId ||
      baselinePackage.scope.workspaceId !== baseline.workspaceId ||
      baselinePackage.scope.threadId !== baseline.threadId ||
      baselinePackage.scope.turnId !== baseline.turnId ||
      baselinePackage.scope.launchId !== baseline.launchId
    ) {
      throw new Error(
        'Native submit lacks accepted baseline provenance; explicit reconciliation is required.'
      );
    }
    if (!isDeepStrictEqual(retained, session.environmentPackage) || !baselineCursor)
      throw new Error('Native submit lacks the immutable package or accepted baseline.');
    const binding = session.sharedHarness.bindings.get(session.environmentPackage.scope.launchId);
    if (!binding) throw new Error('Native submit has no prepared AgentSession binding.');
    const inputPaths = workerSessionInputPaths(session.environmentPackage.scope.launchId);
    const native = this.nanoHostOwner ? null : this.readSubmittedAttempt(session.attemptId);
    const livenessDeadline = native?.heartbeatDeadline ?? nanoHostStartupDeadline(attempt);
    const observedAt = new Date().toISOString();
    if (
      session.turnStarted ||
      session.pendingHarnessOperation ||
      this.initialSubmitOwners.has(session)
    )
      throw new Error('Native submit has no exclusive first-delivery authority.');
    this.initialSubmitOwners.add(session);
    if (livenessDeadline <= observedAt || (native !== null && native.recoveryState !== null)) {
      if (this.nanoHostOwner?.state === 'ready' && livenessDeadline <= observedAt) {
        const original = readRetainedNanoHostSubmission(this.coreDb, attempt.attemptId);
        const target = this.readNanoHost((db) =>
          getNanoHostRuntimeTarget(db, session.identity.runtimeTargetId)
        );
        if (
          original &&
          isDeepStrictEqual(original.lease.attempt, attempt) &&
          original.requestId === session.environmentPackage.scope.requestId &&
          target?.physicalEpoch &&
          target.deploymentId === session.identity.deploymentId &&
          String(target.connectionGeneration) === original.lease.grant.generation
        )
          throw new NanoHostStartupRefused({
            operationId: original.lease.grant.operationId,
            requestId: original.requestId,
            runtimeBindingId: session.harnessHandleId,
            harnessInstanceId: session.harnessInstanceId,
            physicalEpoch: target.physicalEpoch,
            connectionGeneration: target.connectionGeneration,
            refusedAt: observedAt,
          });
      }
      throw new Error('Native submission liveness or adoption proof is unavailable.');
    }
    await withLifecycleStageTelemetry(
      {
        ...session.environmentPackage.scope,
        packageSnapshotId: session.environmentPackage.snapshotId,
        workerKind: session.environmentPackage.agent.runtimeKind,
        stage: 'turn.start.delivery',
        rejectionOutcome: 'unknown',
      },
      async () => {
        const started = await this.queueAndWaitForHarnessOperation(session, 'turn.start', {
          aepRef: inputPaths.packagePath,
          launchId: session.environmentPackage.scope.launchId,
          harnessHandleId: session.harnessHandleId,
          contextPackageId: `ctxpkg_${session.environmentPackage.scope.turnId}`,
          contextRef: inputPaths.contextRoot,
          deadline: input.deadline,
          leaseId: session.attemptId,
          packageSnapshotId: session.environmentPackage.snapshotId,
          threadId: session.environmentPackage.scope.threadId,
          turnId: session.environmentPackage.scope.turnId,
          turnSequence: binding.nextTurnSequence,
          workspaceId: session.environmentPackage.scope.workspaceId,
        });
        if (
          started.state !== 'started' ||
          started.nativeHandleState !== (binding.nativeHandleDigest ? 'ready' : 'pending') ||
          started.nativeHandleDigest !== binding.nativeHandleDigest
        ) {
          throw new Error('NanoHost Harness turn.start result is incompatible.');
        }
      }
    );
    binding.nextTurnSequence += 1;
    session.turnStarted = true;
    return {
      ...input,
      disposition: 'accepted',
      credentialReceipts,
      execution: 'pending',
      fenceRef: null,
      outcomeRef: null,
    };
  }

  /** Reads original native evidence without create, resume, replay or new execution authority. */
  public async inspect(
    input: ExecutionBackendCorrelation
  ): Promise<ExecutionBackendObservation | null> {
    const attempt = requireSchedulerExecutionAttempt(this.coreDb, input.attemptId);
    if (
      attempt.backendId !== this.id ||
      commandInputHash(schedulerExecutionCorrelation(attempt)) !== commandInputHash(input)
    )
      return null;
    const anchor = this.readNanoHost((native) =>
      getWorkerBackendSession(native, attempt.attemptId)
    );
    const submissionId = commandInputHash({
      attemptId: attempt.attemptId,
      inputRef: attempt.inputRef,
      operation: 'submit',
    });
    // Active binding ownership outlives the shared command cell, which siblings may already use.
    const native =
      attempt.operationId === submissionId && anchor
        ? (this.readNanoHost(({ sqlite }) =>
            drizzle(sqlite).get(sql`
        SELECT s.sandbox_runtime_id AS incarnationId
        FROM harness_residency b
        JOIN harness_instance_records h ON h.harness_instance_id = b.harness_instance_id
        JOIN sandbox_runtime_records s ON s.sandbox_runtime_id = h.sandbox_runtime_id
        JOIN nanohost_runtime_targets r ON r.target_id = s.runtime_target_id
        JOIN worker_backend_sessions w ON w.attempt_id = b.occupied_attempt_id
        WHERE b.launch_id = ${attempt.launchId} AND b.occupied_attempt_id = ${attempt.attemptId} AND b.occupied_turn_id = ${attempt.turnId}
          AND b.workspace_id = ${attempt.workspaceId} AND b.thread_id = ${attempt.threadId} AND b.occupied_turn_id IS NOT NULL
          AND w.package_snapshot_id = ${attempt.inputRef} AND w.launch_id = b.launch_id
          AND w.workspace_id = b.workspace_id AND w.thread_id = b.thread_id AND w.turn_id = b.occupied_turn_id
          AND s.runtime_target_id = ${anchor.runtimeTargetId} AND s.origin_physical_epoch = ${anchor.originPhysicalEpoch}
          AND r.physical_epoch = s.origin_physical_epoch AND r.ready = 1
          AND h.lifecycle_state = 'open' AND h.active_turn_count > 0 AND s.lifecycle_state = 'open'
      `)
          ) as { incarnationId: string } | undefined)
        : undefined;
    const nativeAccepted =
      !!native &&
      !!anchor &&
      nanoHostIncarnationIdFromBackendSessionId(anchor.backendSessionId) === native.incarnationId;
    const final =
      attempt.launchId && attempt.inputRef
        ? this.readAcceptedFinal({
            launchId: attempt.launchId,
            packageSnapshotId: attempt.inputRef,
            requestId: requireSchedulerExecutionAttemptAdmissionContext(
              this.coreDb,
              attempt.attemptId
            ).requestId,
            workspaceId: attempt.workspaceId,
            threadId: attempt.threadId,
            turnId: attempt.turnId,
          })
        : null;
    return {
      ...input,
      disposition: final || nativeAccepted ? 'accepted' : attempt.disposition,
      execution: final
        ? 'terminal'
        : anchor?.state === 'launching' && nativeAccepted
          ? 'running'
          : 'unknown',
      fenceRef: attempt.fenceRef,
      outcomeRef: attempt.outcomeRef,
    };
  }

  /** Cancels only the same revoked attempt; late native acceptance cannot reopen it. */
  public async cancel(input: ExecutionBackendCorrelation): Promise<ExecutionBackendObservation> {
    const attempt = requireSchedulerExecutionAttempt(this.coreDb, input.attemptId);
    if (
      attempt.phase !== 'closing' ||
      attempt.backendId !== this.id ||
      commandInputHash(schedulerExecutionCorrelation(attempt)) !== commandInputHash(input)
    )
      throw new Error('Native cancellation has no exact revoked owner.');
    const session = attempt.inputRef ? this.sessions.get(attempt.inputRef) : null;
    if (session?.turnStarted) {
      // The capture notice and maintenance can claim the same committed cutoff in parallel.
      // Join the original private Harness decision even when its disposition remains unknown.
      if (attempt.terminalCause === 'observation_limit_reached' && session.turnStopSettlement)
        await session.turnStopSettlement;
      else await this.interruptTurn(session.environmentPackage.snapshotId);
    }
    return {
      ...input,
      disposition: session?.turnStarted ? 'accepted' : 'unknown',
      execution: 'unknown',
      fenceRef: null,
      outcomeRef: attempt.outcomeRef,
    };
  }

  /** Proves safe residency or completed private cleanup after all supplied Core handoff barriers. */
  public async release(
    input: ExecutionBackendCorrelation & { readonly proof: ExecutionReleaseProof }
  ) {
    const correlation = inputCorrelation(input);
    const attempt = requireSchedulerExecutionAttempt(this.coreDb, input.attemptId);
    if (
      attempt.phase !== 'closing' ||
      attempt.backendId !== this.id ||
      commandInputHash(schedulerExecutionCorrelation(attempt)) !== commandInputHash(correlation)
    )
      throw new Error('Native release has no exact closing owner.');
    if (
      !input.proof.terminalHandoff ||
      !input.proof.output ||
      !input.proof.evidence ||
      !input.proof.outsideWorkspaceCollection ||
      !input.proof.integrationDrain ||
      !input.proof.routesRevoked
    )
      return { ...correlation, state: 'pending' as const, fenceRef: null };
    const anchor = this.readNanoHost((native) =>
      getWorkerBackendSession(native, attempt.attemptId)
    );
    if (!anchor || anchor.state !== 'cleaned' || !anchor.physicalCleanedAt)
      return { ...correlation, state: 'pending' as const, fenceRef: null };
    let releaseFence: string | null =
      `worker-backend:${anchor.attemptId}:${anchor.physicalCleanedAt}`;
    if (this.nanoHostOwner) {
      const original = readRetainedNanoHostSubmission(this.coreDb, attempt.attemptId);
      const receipt = this.readNanoHost((owner) => {
        const target = getNanoHostRuntimeTarget(owner, anchor.runtimeTargetId);
        if (!target) return null;
        const preparation = readNanoHostCleanupOnly(owner.sqlite, attempt);
        if (!original) {
          // A pre-T1 BIND releases the accepted preparation by its run end, not a Host delete.
          if (
            preparation &&
            !preparation.proof &&
            attempt.terminalCause === 'restart-interrupted' &&
            attempt.deadline === null &&
            attempt.disposition === 'accepted'
          ) {
            return (
              drizzle(owner.sqlite).get<{ released: number }>(
                releasedPreT1Bind(attempt.attemptId)
              ) ?? null
            );
          }
          const cleanup = preparation?.proof?.physicalCleanup;
          if (!preparation?.proof?.readyBindingProof || !cleanup) return null;
          const workspace = openAdmittedWorkspaceReadDb(this.coreDb.dataRoot, attempt.workspaceId);
          try {
            const pkg = findNamedAgentEnvironmentPackageSnapshot(
              workspace,
              attempt.workspaceId,
              anchor.launchId,
              anchor.packageSnapshotId
            );
            return pkg &&
              readNanoHostReadyBindingCleanup(
                this.coreDb,
                owner.sqlite,
                workspace,
                pkg.snapshot,
                attempt,
                preparation,
                target
              )
              ? cleanup
              : null;
          } finally {
            workspace.sqlite.close();
          }
        }
        const verifyPlacement = (session: WorkerBackendSessionRecord) =>
          verifyNanoHostCleanupSubmitPlacement(this.coreDb, owner.sqlite, original.lease, session);
        if (preparation) {
          const cleanup = preparation.proof?.physicalCleanup;
          return cleanup &&
            verifyNanoHostPreparationCleanupPlacement(
              original.lease,
              preparation.session,
              cleanup,
              target
            ) &&
            verifyPlacement(preparation.session)
            ? cleanup
            : null;
        }
        const physical = readNanoHostPhysicalCleanupReceipt(
          owner.sqlite,
          original.lease,
          target,
          verifyPlacement
        );
        if (
          physical &&
          'proofKind' in physical.cleanup &&
          physical.cleanup.proofKind === 'worker-retirement-coverage'
        ) {
          // A frozen Workspace scope is read through its pinned read-only handle.
          const coverage = readOriginalWorkerRetirementCoverOnRoot(
            owner,
            (workspaceId) =>
              isScopeAdmitted(this.coreDb.dataRoot, 'workspace', workspaceId)
                ? openAdmittedWorkspaceReadDb(this.coreDb.dataRoot, workspaceId)
                : this.openRetiringWorkspaceDb(workspaceId),
            attempt
          );
          if (
            !coverage ||
            coverage.acknowledgement.coverDigest !== physical.cleanup.coverDigest ||
            !isDeepStrictEqual(
              coverage.acknowledgement.retirementRef,
              physical.cleanup.retirementRef
            )
          )
            return null;
        }
        return physical;
      });
      if (receipt && 'cleanup' in receipt)
        releaseFence = nanoHostPhysicalCleanupFenceRef(attempt, receipt.cleanup);
      if (!receipt || !releaseFence)
        return { ...correlation, state: 'pending' as const, fenceRef: null };
    }
    const identity = this.durableBackendSessionIdentity(anchor);
    const session = this.sessions.get(anchor.packageSnapshotId);
    if (session && this.findDurableSandboxBinding(identity)?.drainState === 'draining') {
      // Close our own retained resident if the drain began after ordinary cleanup. Other
      // owners keep their collection and release; shared deletion stays behind their join.
      await this.cleanupSession(identity, { failedCloseout: true });
    }
    const resident = this.readNanoHost(({ sqlite }) =>
      drizzle(
        sqlite
      ).get(sql`SELECT b.run_end_at AS endedAt, b.run_occurrence_id AS runId, b.cleanup_state AS cleanupState,
      b.occupied_turn_id AS turnId, b.occupied_attempt_id AS attemptId, h.lifecycle_state AS harnessState,
      h.drain_state AS drainState, s.cleanup_state AS sandboxCleanup
      FROM harness_residency b JOIN harness_instance_records h ON h.harness_instance_id = b.harness_instance_id
      JOIN sandbox_runtime_records s ON s.sandbox_runtime_id = h.sandbox_runtime_id WHERE b.launch_id = ${attempt.launchId}`)
    ) as
      | {
          endedAt: string | null;
          runId: string | null;
          cleanupState: string;
          turnId: string | null;
          attemptId: string | null;
          harnessState: string;
          drainState: string;
          sandboxCleanup: string;
        }
      | undefined;
    if (
      resident &&
      (resident.runId !== attempt.attemptId ||
        !resident.endedAt ||
        resident.cleanupState !== 'clean' ||
        resident.turnId !== null ||
        resident.attemptId !== null ||
        resident.harnessState !== 'open' ||
        resident.drainState !== 'accepting' ||
        resident.sandboxCleanup !== 'clean')
    )
      return { ...correlation, state: 'unknown' as const, fenceRef: null };
    this.sessions.delete(anchor.packageSnapshotId);
    return {
      ...correlation,
      state: 'released' as const,
      fenceRef: releaseFence,
    };
  }

  private hasQualifiedSteerPin(session: NanoHostBackendTurnSession): boolean {
    const { adapterId, adapterVersion } = session.sharedHarness;
    return (
      Object.hasOwn(QUALIFIED_STEER_PINS, adapterId) &&
      QUALIFIED_STEER_PINS[adapterId as keyof typeof QUALIFIED_STEER_PINS] === adapterVersion
    );
  }

  /** Same exact native binding read used by delivery; no operation is prepared or reserved. */
  private readSteerBinding(packageSnapshotId: string, target: TaskSteerRunTarget) {
    const session = this.sessions.get(packageSnapshotId);
    if (!session) return undefined;
    return this.readNanoHost(({ sqlite }) =>
      drizzle(
        sqlite
      ).get(sql`SELECT b.schema_version AS bindingVersion,h.schema_version AS harnessVersion,
      h.lifecycle_state AS lifecycle,h.drain_state AS drain,
      h.operation_state AS state,h.result_fingerprint AS fingerprint,
      CASE WHEN length(CAST(h.result_json AS BLOB))<=65536 THEN h.result_json ELSE NULL END AS result,
      h.result_json IS NOT NULL AS hasResult
      FROM harness_residency b JOIN harness_instance_records h ON h.harness_instance_id=b.harness_instance_id
      WHERE b.harness_handle_id=${session.harnessHandleId} AND b.harness_instance_id=${session.harnessInstanceId} AND b.launch_id=${session.environmentPackage.scope.launchId}
        AND b.workspace_id=${target.workspaceId} AND b.thread_id=${target.threadId} AND b.occupied_turn_id=${target.turnId} AND b.occupied_attempt_id=${session.attemptId} AND b.occupied_turn_id IS NOT NULL`)
    ) as
      | {
          bindingVersion: number;
          harnessVersion: number;
          lifecycle: string;
          drain: string;
          state: string;
          fingerprint: string | null;
          result: string | null;
          hasResult: number;
        }
      | undefined;
  }

  /** Advisory current adopted pin/binding/slot facts; send still repeats all original checks. */
  public readSteerAvailability(
    packageSnapshotId: string,
    target: TaskSteerRunTarget
  ): TaskSteerAvailability {
    const unavailable = { availability: 'unavailable' as const, reason: 'steer_target_stale' };
    const session = this.sessions.get(packageSnapshotId);
    if (!session) return unavailable;
    if (!this.hasQualifiedSteerPin(session))
      return { availability: 'unsupported', reason: 'steer_unsupported' };
    try {
      const native = this.readSubmittedAttempt(session.attemptId);
      const deadline =
        native.lastAcceptedHeartbeatAt === null ? native.startupDeadline : native.heartbeatDeadline;
      if (
        !session.turnStarted ||
        session.turnStopSettlement ||
        native.phase !== 'open' ||
        native.recoveryState !== null ||
        !deadline ||
        deadline <= new Date().toISOString() ||
        session.environmentPackage.scope.workspaceId !== target.workspaceId ||
        session.environmentPackage.scope.threadId !== target.threadId ||
        session.environmentPackage.scope.turnId !== target.turnId ||
        (session.sharedHarness.bindings.get(session.environmentPackage.scope.launchId)
          ?.nextTurnSequence ?? 0) < 1
      )
        return unavailable;
      assertCurrentWorkerCredentialAuthority(this.coreDb, session.environmentPackage);
      const binding = this.readSteerBinding(packageSnapshotId, target);
      if (
        !binding ||
        binding.bindingVersion !== 1 ||
        binding.harnessVersion !== 1 ||
        binding.lifecycle !== 'open' ||
        binding.drain !== 'accepting'
      )
        return unavailable;
      if (
        session.pendingHarnessOperation ||
        this.harnessOperationSettlements.has(session.harnessInstanceId) ||
        !['idle', 'settled'].includes(binding.state)
      )
        return { availability: 'busy', reason: 'steer_busy' };
      if (binding.state === 'idle' && !binding.hasResult && binding.fingerprint === null)
        return { availability: 'available', reason: null };
      if (!binding.result)
        return { availability: 'unavailable', reason: 'steer_slot_evidence_unavailable' };
      const {
        consumption: _consumption,
        consumerContext: _context,
        ...result
      } = JSON.parse(binding.result);
      if (!readConsumedNanoHostHarnessResult(this.coreDb, result as NanoHostHarnessResult))
        return { availability: 'busy', reason: 'steer_busy' };
      return { availability: 'available', reason: null };
    } catch {
      return unavailable;
    }
  }

  /** Uses the existing slot without backlog, preparing exact correlation before admitting its ordinary Item. */
  public async steerTurn(
    packageSnapshotId: string,
    target: TaskSteerTarget,
    control: TaskSteerControl
  ): Promise<void> {
    const session = this.sessions.get(packageSnapshotId);
    if (!session)
      throw new OperationError(
        'steer_target_stale',
        'The exact live worker has not been adopted by this runtime owner.',
        409
      );
    if (!this.hasQualifiedSteerPin(session))
      throw new OperationError(
        'steer_unsupported',
        'This runtime pin has no qualified live-steer boundary.',
        409
      );
    const assertCurrent = async () => {
      await control.recheck();
      const native = this.readSubmittedAttempt(session.attemptId);
      const deadline =
        native.lastAcceptedHeartbeatAt === null ? native.startupDeadline : native.heartbeatDeadline;
      if (
        !session.turnStarted ||
        session.turnStopSettlement ||
        native.phase !== 'open' ||
        native.recoveryState !== null ||
        !deadline ||
        deadline <= new Date().toISOString() ||
        session.environmentPackage.scope.workspaceId !== target.workspaceId ||
        session.environmentPackage.scope.threadId !== target.threadId ||
        session.environmentPackage.scope.turnId !== target.turnId
      )
        throw new OperationError(
          'steer_target_stale',
          'The exact worker attempt is no longer live.',
          409
        );
      const binding = this.readSteerBinding(packageSnapshotId, target);
      if (!binding || this.sessions.get(packageSnapshotId) !== session)
        throw new OperationError(
          'steer_target_stale',
          'The exact native work binding is unavailable.',
          409
        );
      assertCurrentWorkerCredentialAuthority(this.coreDb, session.environmentPackage);
    };
    if (
      session.pendingHarnessOperation ||
      this.harnessOperationSettlements.has(session.harnessInstanceId)
    )
      throw new OperationError('steer_busy', 'The worker Harness operation slot is occupied.', 409);
    await this.withHarnessOperationSlot(session.harnessInstanceId, async () => {
      await assertCurrent();
      const binding = session.sharedHarness.bindings.get(session.environmentPackage.scope.launchId);
      if (!binding || binding.nextTurnSequence < 1)
        throw new OperationError(
          'steer_target_stale',
          'The exact native Turn sequence is unavailable.',
          409
        );
      const body = {
        ...target,
        launchId: session.environmentPackage.scope.launchId,
        harnessHandleId: session.harnessHandleId,
        leaseId: session.attemptId,
        packageSnapshotId,
        turnSequence: binding.nextTurnSequence - 1,
      };
      // This native-owner read rejects an occupied or unconsumed cell before Item admission.
      try {
        this.prepareHarnessOperation({
          harnessInstanceId: session.harnessInstanceId,
          operation: 'turn.steer',
          body,
          timestamp: new Date().toISOString(),
        });
      } catch (cause) {
        throw new OperationError('steer_busy', 'The exact Harness slot is unavailable.', 409, {
          cause,
        });
      }
      await this.queueAndWaitForHarnessOperation(session, 'turn.steer', body, {
        target,
        control: { ...control, recheck: assertCurrent },
      });
    });
  }

  /**
   * Delivers one interrupt through private `turn.interrupt`, the sole interrupt owner. The
   * cancelled Turn leaves the resident binding open; host liveness is not the cancel proof.
   */
  public async interruptTurn(packageSnapshotId: string): Promise<void> {
    const session = this.requireSession(packageSnapshotId);
    const body = {
      launchId: session.environmentPackage.scope.launchId,
      harnessHandleId: session.harnessHandleId,
      leaseId: session.attemptId,
      purpose: 'interrupt',
      turnId: session.environmentPackage.scope.turnId,
    };
    const settlement = this.queueAndWaitForHarnessOperation(session, 'turn.interrupt', body).then(
      (result) => {
        if (result.state !== 'interrupted') {
          throw new Error('NanoHost Harness turn.interrupt result is incompatible.');
        }
      },
      (error: unknown) => {
        // The public interrupt response needs the identity of the refused dispatch.
        if (
          error instanceof Error &&
          'reasonCode' in error &&
          (error.reasonCode === 'stale' || error.reasonCode === 'conflict')
        )
          Object.defineProperty(error, 'harnessInterrupt', { value: body });
        throw error;
      }
    );
    session.turnStopSettlement = settlement;
    await settlement;
  }

  /**
   * Binds the AgentSession recorder for one live or restored Turn and hands it any ready proof
   * the binding already holds, including one accepted before a NanoCore restart. Restored handoff
   * uses the shared recorder boundary, so a throw keeps that proof's binding row.
   */
  public async bindNativeHandleRecorder(
    packageSnapshotId: string,
    record: (
      digest: string,
      retainedStorage: { storageRef: string; workSlotRef: string; attachmentGeneration: number }
    ) => void | Promise<void>
  ): Promise<void> {
    const session = this.requireSession(packageSnapshotId);
    session.recordNativeHandleDigest = record;
    const digest = session.sharedHarness.bindings.get(
      session.environmentPackage.scope.launchId
    )?.nativeHandleDigest;
    // A warm handle before T1 belongs to the preceding run. BIND reports it after admission.
    if (
      digest &&
      (session.turnStarted || session.runAdmission || session.acceptedProofUnrecorded)
    ) {
      await this.recordAcceptedNativeHandleDigest(session, digest);
    }
  }

  /**
   * Hands one ready proof NanoCore just accepted to the AgentSession owner, which keeps it after
   * the binding row closes. The proof is marked unrecorded before the recorder runs and cleared
   * only after that exact digest is handed off, so a throw keeps the binding, the admission fence,
   * and cleanup ownership. The SQLite binding commit precedes this acknowledged write, so a crash
   * between them leaves the proof on the binding row for the restart recorder bind to record.
   */
  private async recordAcceptedNativeHandleDigest(
    session: NanoHostBackendTurnSession,
    digest: string
  ): Promise<void> {
    session.acceptedProofUnrecorded = true;
    if (!session.recordNativeHandleDigest) {
      throw new Error('NanoHost accepted native ready proof without its AgentSession recorder.');
    }
    if (session.runAdmission) await session.runAdmission.recordSession(digest);
    else
      await session.recordNativeHandleDigest(digest, {
        storageRef: session.sharedHarness.sandbox.workerStorageBinding.storageRef,
        workSlotRef: packageWorkerStorageWorkSlotRef(session.environmentPackage),
        attachmentGeneration:
          session.sharedHarness.sandbox.workerStorageBinding.attachmentGeneration,
      });
    session.acceptedProofUnrecorded = false;
  }

  /** Validates an immutable update without performing a runtime effect. */
  public async update(
    environmentPackage: AgentEnvironmentPackage
  ): Promise<AgentEnvironmentValidationDiagnostic[]> {
    return this.validatePackage(environmentPackage);
  }

  /** Returns bounded evidence produced by completed fixed NanoHost effects. */
  public async collectEvidence(
    packageSnapshotId: string
  ): Promise<WorkerGovernanceEvidenceRecord[]> {
    return [...this.requireSession(packageSnapshotId).evidence];
  }

  /** Records complete private reply fields before release, never as a credential serving cache. */
  public async registerCredentialHelperComparisonValues(
    lineage: WorkerLineage,
    receiptId: string,
    values: readonly string[],
    signal?: AbortSignal
  ): Promise<void> {
    signal?.throwIfAborted();
    const final = this.readAcceptedFinal(lineage);
    const session = this.requireSession(lineage.packageSnapshotId);
    const scope = session.environmentPackage.scope;
    const resident = session.sharedHarness.bindings.get(scope.launchId);
    const comparison = session.runtimeCredentialValues;
    const receipt = getVaultInjectionReceipt(this.coreDb, receiptId);
    if (
      !comparison ||
      !resident ||
      values.length === 0 ||
      session.environmentPackage.snapshotId !== lineage.packageSnapshotId ||
      scope.launchId !== lineage.launchId ||
      scope.threadId !== lineage.threadId ||
      scope.workspaceId !== lineage.workspaceId ||
      scope.turnId !== lineage.turnId ||
      final ||
      !receipt ||
      receipt.launchId !== scope.launchId ||
      !receipt.backendSummary.startsWith('credential-helper:') ||
      !receipt.backendSummary.endsWith(':get-produced')
    ) {
      throw new Error('Credential comparison owner is unavailable.');
    }
    // Fresh repeated uses still audit/resolve; only duplicate comparison strings are coalesced.
    const known = new Set(Object.values(comparison));
    const additions: Record<string, string> = {};
    for (const [index, value] of values.entries()) {
      if (known.has(value)) continue;
      known.add(value);
      additions[credentialComparisonKey('helper', `${receiptId}:${index}`)] = value;
    }
    for (const [key, value] of Object.entries(additions))
      if (key in comparison && comparison[key] !== value)
        throw new Error('Credential comparison owner is unavailable.');
    // Reuse the exact native command bound and validate the whole set before any mutation.
    WorkspaceCollectCommandSchema.options[0].shape.checkValues.shape.runtimeEnv.parse(
      Object.values({ ...comparison, ...additions })
    );
    Object.assign(comparison, additions);
    resident.runtimeCredentialValues = comparison;
  }

  /** Captures one eligible live output using the existing exact session/effect owner. @param input Core-derived identity, path, bound and cancellation. @returns Verified bytes and original private evidence. */
  public readonly captureArtifact: WorkerArtifactCapture = async (input) => {
    const session = this.requireSession(input.packageSnapshotId);
    validateWorkerArtifactPath(session.environmentPackage, input.path);
    const scope = session.environmentPackage.scope;
    const lineage = { ...scope, packageSnapshotId: input.packageSnapshotId };
    const requireLive = async () => {
      input.signal?.throwIfAborted();
      const resolution = this.resolveLiveWorkerBinding({
        lineage,
        sandboxBindingRef:
          listSchedulerExecutionAttemptsForTurn(this.coreDb, scope).find(
            (lease) => lease.attemptId === session.attemptId
          )?.bindingRef ?? '',
      });
      if (
        resolution.status !== 'accepted' ||
        resolution.attempt.attemptId !== session.attemptId ||
        this.readAcceptedFinal(lineage)
      )
        throw new OperationError(
          'turn_not_active',
          'The original capture lease no longer admits this Turn.',
          409
        );
    };
    input.signal?.throwIfAborted();
    const readCredentialCheckValues = async (): Promise<WorkerCredentialCheckValues> => {
      try {
        return await this.transcriptCredentialCheckValues(session, input.workspaceDb, input.signal);
      } catch (error) {
        if (
          isWorkerAcknowledgementUnavailable(error) ||
          (input.signal?.aborted && error === input.signal.reason)
        )
          throw error;
        try {
          await this.cleanupSession(session.identity, { failedCloseout: true });
        } catch (cleanupError) {
          const recovery = new ArtifactAuthorityError(
            'recovery_required',
            'Worker credential evidence and backend cleanup require recovery.'
          );
          recovery.cause = new AggregateError([error, cleanupError]);
          throw recovery;
        }
        throw error;
      }
    };
    await readCredentialCheckValues();
    await requireLive();
    const { slot, relativePath } = resolveNanoHostExportPath(
      session.environmentPackage,
      input.path
    );
    const result = await this.effect(
      session.identity,
      session.attemptId,
      'file.export',
      {
        purpose: 'artifact-submission',
        submissionRequestId: input.requestId,
        turnId: scope.turnId,
        launchId: scope.launchId,
        maxByteLength: input.maxByteLength,
        presence: 'optional',
        relativePath,
        slot,
        sandboxId: session.sharedHarness.sandbox.sandboxId,
      },
      undefined,
      input.signal,
      undefined,
      () => requireLive
    );
    // Always dispose a complete private copy even if cancellation/sealing won while the effect ran.
    if (result.state === 'absent')
      throw new OperationError(
        'artifact_file_missing',
        'The submitted file is missing. Finish writing it and use a new request.',
        400
      );
    if (result.state === 'refused')
      throw new OperationError(
        'artifact_file_not_regular',
        'Submit one regular file with no other hard links.',
        400
      );
    const captured = await openNanoHostStagedExport(result, input.signal);
    try {
      await requireLive();
      // Bytes are fixed now. Include every generation registered while export was awaited.
      const credentialCheckValues = await readCredentialCheckValues();
      await requireLive();
      return { ...captured, credentialCheckValues };
    } catch (error) {
      await captured.remove();
      throw error;
    }
  };

  /** Exports transcript and evidence files only after the accepted terminal barrier. */
  public async collectTranscript(
    packageSnapshotId: string,
    terminalBarrierProved: true,
    workspaceDb: WorkspaceDb
  ): Promise<WorkerTranscriptPayload> {
    const session = this.requireSession(packageSnapshotId);
    await this.inspectTerminalHarnessSession(session);
    // Accepted final_status permits export while the resident Harness remains running.
    const finalStatusAccepted = terminalBarrierProved;
    const transcript = session.environmentPackage.control.transcript;
    if (!transcript) {
      return {};
    }
    /** Exports and consumes one exact declared transcript file. */
    const exportTranscriptFile = async (workerPath: string): Promise<Buffer> => {
      const { relativePath, slot } = resolveNanoHostExportPath(
        session.environmentPackage,
        workerPath
      );
      // Artifact output slots are valid exports, but never transcript capture sources.
      if (slot !== 'session')
        throw new Error('NanoHost transcript export is outside its exact admitted Turn capture.');
      const result = await this.effect(session.identity, session.attemptId, 'file.export', {
        finalStatusAccepted,
        maxByteLength: NANO_HOST_FILE_EXPORT_MAX_BYTES,
        presence: 'required',
        relativePath,
        sandboxId: session.sharedHarness.sandbox.sandboxId,
        slot,
        terminalBarrierProved,
      });
      requireNanoHostResultString(result, 'sha256');
      requireNanoHostResultByteLength(result, 'byteLength');
      return consumeNanoHostStagedExport(result);
    };
    const eventsBytes = await exportTranscriptFile(transcript.eventsPath);
    const itemsBytes = await exportTranscriptFile(transcript.itemsPath);
    const observationSources: NonNullable<WorkerTranscriptPayload['observationSources']> = [];
    const lineage = { ...session.environmentPackage.scope, packageSnapshotId };
    const observationDb = openAdmittedWorkspaceReadDb(this.coreDb.dataRoot, lineage.workspaceId);
    let publications: Set<string>;
    try {
      publications = new Set(
        readWorkObservations(observationDb, lineage)
          .filter((row) => row.type === 'content.published')
          .map((row) => row.id)
      );
    } finally {
      observationDb.sqlite.close();
    }
    for (const metadata of this.readNanoHost((owner) =>
      listWorkerControlAcceptedEvents(owner, lineage)
    )) {
      // Ordinary transcript reconciliation separately verifies these original accepted envelopes.
      if (
        metadata.event.type !== 'observation.recorded' ||
        metadata.event.data.content.state !== 'expected' ||
        publications.has(
          `${workerObservationRecordId(packageSnapshotId, metadata.event.data.observationId)}:publication`
        )
      )
        continue;
      const { relativePath, slot } = resolveNanoHostExportPath(
        session.environmentPackage,
        `${transcript.root}/${workerObservationSourceRelativePath(metadata.sequence)}`
      );
      if (slot !== 'session')
        throw new Error('Observation source is outside its admitted Turn capture.');
      const result = await this.effect(session.identity, session.attemptId, 'file.export', {
        finalStatusAccepted,
        maxByteLength: NANO_HOST_FILE_EXPORT_MAX_BYTES,
        presence: 'optional',
        relativePath,
        sandboxId: session.sharedHarness.sandbox.sandboxId,
        slot,
        terminalBarrierProved,
      });
      if (result.state === 'absent') continue; // Expected but unpublished remains an explicit content gap.
      const sourcePath = requireNanoHostResultString(result, 'stagingPath');
      session.retainedStagingPaths.push(sourcePath);
      if (
        requireNanoHostResultByteLength(result, 'byteLength') > WORKER_OBSERVATION_SOURCE_MAX_BYTES
      )
        throw new Error('Observation source exceeds its existing transport-derived bound.');
      await inspectNanoHostStagedExport(result);
      observationSources.push({ metadata, sourcePath });
    }
    let runtimeProvenance: WorkerRuntimeProvenanceCollection | null = null;
    if (transcript.runtimeProvenance) {
      const declaration = transcript.runtimeProvenance;
      /** Exports and retains one restricted provenance file through canonical import. */
      const retainProvenanceFile = async (workerPath: string) => {
        const { relativePath, slot } = resolveNanoHostExportPath(
          session.environmentPackage,
          workerPath
        );
        if (slot !== 'session')
          throw new Error('NanoHost provenance export is outside its exact admitted Turn capture.');
        const result = await this.effect(session.identity, session.attemptId, 'file.export', {
          finalStatusAccepted,
          maxByteLength: NANO_HOST_FILE_EXPORT_MAX_BYTES,
          presence: 'required',
          relativePath,
          sandboxId: session.sharedHarness.sandbox.sandboxId,
          slot,
          terminalBarrierProved,
        });
        const sha256 = requireNanoHostResultString(result, 'sha256');
        const byteLength = requireNanoHostResultByteLength(result, 'byteLength');
        const staged = await inspectNanoHostStagedExport(result);
        session.retainedStagingPaths.push(staged.path);
        return { ...staged, byteLength, sha256 };
      };
      const manifest = await retainProvenanceFile(declaration.streamManifestPath);
      if (manifest.byteLength > MAX_RUNTIME_PROVENANCE_MANIFEST_BYTES) {
        throw new Error('NanoHost runtime provenance manifest exceeds its canonical bound.');
      }
      const parsedManifest = WorkerRuntimeRawStreamManifestSchema.parse(
        JSON.parse(manifest.bytes.toString('utf8')) as unknown
      );
      if (
        parsedManifest.streams.length > declaration.maxStreamCount ||
        parsedManifest.streams.reduce((total, stream) => total + stream.bytes, 0) >
          declaration.maxTotalBytes
      ) {
        throw new Error('NanoHost runtime provenance manifest exceeds its declared limits.');
      }
      const rawStreamPaths: Record<string, string> = {};
      for (const stream of parsedManifest.streams) {
        const raw = await retainProvenanceFile(`${declaration.rawStreamsRoot}/${stream.streamRef}`);
        if (raw.byteLength !== stream.bytes || raw.sha256 !== stream.sha256) {
          throw new Error('NanoHost runtime provenance stream identity disagrees.');
        }
        rawStreamPaths[stream.streamRef] = raw.path;
      }
      const nativeOriginIndex = await retainProvenanceFile(declaration.nativeOriginIndexPath);
      runtimeProvenance = {
        diagnostics: [],
        manifestPath: manifest.path,
        missingPaths: [],
        nativeOriginIndexPath: nativeOriginIndex.path,
        rawStreamPaths,
      };
    }
    return {
      credentialCheckValues: itemsBytes.toString('utf8').trim()
        ? await this.transcriptCredentialCheckValues(session, workspaceDb)
        : null,
      eventsJsonl: eventsBytes.toString('utf8'),
      itemsJsonl: itemsBytes.toString('utf8'),
      ...(observationSources.length ? { observationSources } : {}),
      ...(runtimeProvenance ? { runtimeProvenance } : {}),
    };
  }

  /** Reconstructs complete private admission evidence without requiring the old serving lease to remain live. */
  private async transcriptCredentialCheckValues(
    session: NanoHostBackendTurnSession,
    workspaceDb: WorkspaceDb,
    signal?: AbortSignal
  ): Promise<WorkerCredentialCheckValues> {
    try {
      const scope = session.environmentPackage.scope;
      const leases = listSchedulerExecutionAttemptsForTurn(this.coreDb, scope)
        .filter(
          (lease) =>
            lease.attemptId === session.attemptId &&
            lease.launchId === scope.launchId &&
            lease.inputRef === session.environmentPackage.snapshotId
        )
        .filter((attempt) => !isSchedulerExecutionBusyRefusal(attempt));
      const lease =
        leases.length === 1
          ? (() => {
              signal?.throwIfAborted();
              return this.readSubmittedAttempt(leases[0]!.attemptId);
            })()
          : null;
      if (!lease || !lease.bindingRef)
        throw new Error('Original lease association is unavailable.');
      const runtime = await this.collectionRuntimeCheckValues(session, workspaceDb, signal);
      const evidence = requireWorkerCredentialCheckValues({
        sensitiveValues: [
          ...runtime.runtimeEnv,
          lease.bindingRef,
          ...(session.liveRouteTokens ?? []),
        ],
        loopbackDigests: runtime.loopbackDigests,
        routeTokenHashes: {
          workerControl: lease.workerControlTokenHash,
          inference: lease.workerInferenceTokenHash,
          capability: lease.workerCapabilityTokenHash,
        },
      });
      if (
        session.liveRouteTokens &&
        !isDeepStrictEqual(session.liveRouteTokens.map(hashWorkerRouteToken), [
          lease.workerControlTokenHash,
          lease.workerInferenceTokenHash,
          lease.workerCapabilityTokenHash,
        ])
      )
        throw new Error('Original route-token evidence is contradictory.');
      return evidence;
    } catch (error) {
      if (isWorkerAcknowledgementUnavailable(error) || (signal?.aborted && error === signal.reason))
        throw error;
      throw new ArtifactAuthorityError(
        'recovery_required',
        'Original worker credential comparison evidence is unavailable or contradictory.'
      );
    }
  }

  /** Collects the outside snapshot chain after accepted final status and waits before another Turn. */
  public async collectWorkspaceChanges(
    packageSnapshotId: string,
    _terminalBarrierProved: true
  ): Promise<WorkerGovernanceWorkspaceChangeRecord[]> {
    const session = this.requireSession(packageSnapshotId);
    await this.inspectTerminalHarnessSession(session);
    return await this.collectWorkspaceSnapshot(session, 'turn-end');
  }

  /** Validates original injection authority even for cached values; each reread audits its exact retained version. */
  private async restoreCollectionRuntimeCredentials(
    session: NanoHostBackendTurnSession,
    workspaceDb: WorkspaceDb,
    signal?: AbortSignal
  ): Promise<Record<string, string>> {
    signal?.throwIfAborted();
    const row = this.readNanoHost(({ sqlite }) =>
      drizzle(sqlite).get(
        sql`SELECT schema_version AS schemaVersion, runtime_env_check_versions_json AS versions FROM harness_handles WHERE harness_handle_id = ${session.harnessHandleId} AND harness_instance_id = ${session.harnessInstanceId} AND launch_id = ${session.environmentPackage.scope.launchId} AND workspace_id = ${session.environmentPackage.scope.workspaceId} AND thread_id = ${session.environmentPackage.scope.threadId}`
      )
    ) as { schemaVersion: unknown; versions: string | null } | undefined;
    if (row) readRetainedV1(row, () => row);
    try {
      const consumer = session.environmentPackage;
      if (
        workspaceDb.workspaceId !== consumer.scope.workspaceId ||
        workspaceDb.dataRoot !== this.coreDb.dataRoot
      )
        throw new Error('Credential evidence requires its admitted Workspace owner.');
      const versions = JSON.parse(row?.versions ?? 'null') as Array<{
        targetEnvVarName?: string;
        targetPath?: string;
        vaultReferenceId: string;
        materialVersion: number;
        grantId: string;
        planId: string;
        receiptId: string;
      }>;
      const declared = consumer.credentials.declarations
        .flatMap((item) =>
          item.visibility === 'runtime-env'
            ? [item.targetEnvVarName]
            : item.visibility === 'runtime-file'
              ? [item.targetPath]
              : []
        )
        .sort();
      if (
        !Array.isArray(versions) ||
        !isDeepStrictEqual(
          [...new Set(versions.map((item) => item.targetPath ?? item.targetEnvVarName))].sort(),
          declared
        ) ||
        new Set(versions.map((item) => item.receiptId)).size !== versions.length
      )
        throw new WorkspaceCollectionError({
          outcome: 'recovery_required',
          cause: 'check_values_unavailable',
        });
      const cached = session.runtimeCredentialValues;
      // Restart cannot reconstruct already-exposed helper scalars from an empty static tuple.
      // Existing produced receipts are evidence of incomplete comparison, never serving authority.
      if (
        cached === null &&
        this.coreDb.sqlite
          .prepare(
            `SELECT 1 FROM vault_injection_receipts WHERE launch_id = ?
         AND backend_summary LIKE 'credential-helper:%:get-produced' LIMIT 1`
          )
          .get(consumer.scope.launchId)
      )
        throw new Error('Helper comparison evidence is unavailable.');
      // Native evidence can wait behind withdrawal; reuse the original complete deciding read.
      const verify = (item: (typeof versions)[number]) => {
        const timestamp = new Date().toISOString();
        const file = item.targetPath !== undefined;
        const target = file ? item.targetPath : item.targetEnvVarName;
        if (typeof target !== 'string' || (file && item.targetEnvVarName !== undefined))
          throw new Error('Original credential target is unavailable.');
        const generations = versions.filter(
          (value) => (value.targetPath ?? value.targetEnvVarName) === target
        );
        const generation = generations.indexOf(item);
        if (!file && generations.length !== 1)
          throw new Error('Environment comparison lineage is contradictory.');
        const comparisonKey =
          generation === 0 ? target : credentialComparisonKey(target, item.receiptId);
        if (
          typeof item.vaultReferenceId !== 'string' ||
          !item.vaultReferenceId ||
          typeof item.grantId !== 'string' ||
          !item.grantId ||
          typeof item.planId !== 'string' ||
          !item.planId ||
          typeof item.receiptId !== 'string' ||
          !item.receiptId ||
          !Number.isSafeInteger(item.materialVersion) ||
          item.materialVersion <= 0 ||
          !this.collectionVaultBackend
        )
          throw new Error('Original Vault injection evidence is unavailable.');
        const plan = getVaultInjectionPlan(this.coreDb, item.planId);
        if (
          !plan ||
          plan.grantId !== item.grantId ||
          plan.status !== 'active' ||
          plan.injectionVisibility !== (file ? 'runtime-file' : 'runtime-env') ||
          plan.targetEnvVarName !== (file ? null : target) ||
          plan.targetPath !== (file ? target : null) ||
          plan.capabilityId !== null ||
          plan.backendCapabilityRequirement !==
            (file ? JSON.stringify(WORKER_CREDENTIAL_FILE_REQUIREMENT) : 'runtime-env') ||
          !plan.packageSnapshotId
        )
          throw new Error('Original Vault injection plan is unavailable.');
        const original = requireAgentEnvironmentPackageSnapshot(
          workspaceDb,
          consumer.scope.workspaceId,
          plan.packageSnapshotId
        ).snapshot;
        const declarations = original.credentials.declarations.filter(
          (declaration) =>
            (file
              ? declaration.visibility === 'runtime-file' && declaration.targetPath === target
              : declaration.visibility === 'runtime-env' &&
                declaration.targetEnvVarName === target) &&
            declaration.vaultGrantId === item.grantId
        );
        if (
          declarations.length !== 1 ||
          original.scope.workspaceId !== consumer.scope.workspaceId ||
          original.scope.threadId !== consumer.scope.threadId ||
          original.scope.launchId !== consumer.scope.launchId ||
          original.agent.agentId !== consumer.agent.agentId
        )
          throw new Error('Original Vault injection package does not own this binding.');
        const receipt = getVaultInjectionReceipt(this.coreDb, item.receiptId);
        if (
          !receipt ||
          receipt.planId !== item.planId ||
          receipt.grantId !== item.grantId ||
          receipt.launchId !== consumer.scope.launchId ||
          receipt.capabilityCallId !== null ||
          receipt.revocationStatus !==
            (file && generation < generations.length - 1 ? 'revoked' : 'active') ||
          (receipt.expiresAt !== null && receipt.expiresAt <= timestamp)
        )
          throw new Error('Original successful Vault injection receipt is unavailable.');
        if (file) {
          const { replacesReceiptId, ...proof } = JSON.parse(receipt.backendSummary) as Record<
            string,
            unknown
          >;
          if (
            replacesReceiptId !==
            (generation === 0 ? undefined : generations[generation - 1]!.receiptId)
          )
            throw new Error('Credential replacement receipt chain is contradictory.');
          requireExecutionCredentialReceipts(
            [
              workerCredentialFileBinding({
                declarationId: declarations[0]!.id,
                grantId: item.grantId,
                planId: item.planId,
                receiptId: item.receiptId,
                vaultReferenceId: item.vaultReferenceId,
                materialVersion: item.materialVersion,
                targetPath: target,
              }),
            ],
            [proof as WorkerCredentialReceipt]
          );
        }
        const { grant, reference } = assertCurrentWorkerCredentialAuthority(
          this.coreDb,
          consumer,
          () => timestamp,
          declarations[0]!
        );
        if (reference.referenceId !== item.vaultReferenceId || grant.ownerScope === 'user')
          throw new Error('Original Vault reference does not match its grant.');
        const originalGrants = original.vault.grants.filter((entry) => entry.id === item.grantId);
        if (
          originalGrants.length !== 1 ||
          originalGrants[0]!.vaultRefId !== item.vaultReferenceId ||
          originalGrants[0]!.scope !== grant.lifetime ||
          (originalGrants[0]!.expiresAt ?? null) !== grant.expiresAt ||
          (grant.lifetime === 'turn' && original.scope.turnId !== consumer.scope.turnId) ||
          (receipt && receipt.expiresAt !== grant.expiresAt)
        )
          throw new Error('Original Vault lifetime does not authorize this consumer.');
        const backend = this.collectionVaultBackend();
        assertCredentialBackendMatchesReference(backend, reference);
        return {
          file,
          target,
          comparisonKey,
          grant,
          reference,
          backend,
          ownerScope: grant.ownerScope as 'server' | 'workspace',
        };
      };
      const entries: Array<{ key: string; value: string; referenceVersion: number }> = [];
      for (const item of versions) {
        const { file, target, comparisonKey, grant, reference, backend, ownerScope } = verify(item);
        const value =
          cached !== null
            ? cached[comparisonKey]
            : vaultSecretMaterialToString(
                await createVaultUseAuditedBackend({
                  backend,
                  db: grant.ownerScope === 'workspace' ? workspaceDb : this.coreDb,
                  ownerScope,
                  ...(grant.ownerScope === 'workspace'
                    ? { workspaceId: consumer.scope.workspaceId }
                    : { consumerWorkspaceId: consumer.scope.workspaceId }),
                  actor: consumer.scope.triggerActor,
                  launchId: consumer.scope.launchId,
                  grantId: item.grantId,
                  planId: item.planId,
                  receiptId: item.receiptId,
                  resolvingPath: 'grant',
                  now: () => new Date().toISOString(),
                }).resolve({
                  referenceId: item.vaultReferenceId,
                  version: item.materialVersion,
                })
              );
        if (cached === null && verify(item).reference.currentVersion !== reference.currentVersion)
          throw new Error('Original Vault reference does not match its grant.');
        if (
          typeof value !== 'string' ||
          value.length === 0 ||
          (!file &&
            (!NANO_HOST_RUNTIME_ENV_NAME_PATTERN.test(target) ||
              value.includes('\0') ||
              Buffer.byteLength(value) > NANO_HOST_RUNTIME_ENV_VALUE_MAX_BYTES))
        )
          throw new Error('Original credential comparison value is unavailable.');
        entries.push({ key: comparisonKey, value, referenceVersion: reference.currentVersion });
      }
      if (cached === null) {
        // A later awaited item cannot invalidate an earlier admission before the whole return.
        for (const [index, item] of versions.entries())
          if (verify(item).reference.currentVersion !== entries[index]!.referenceVersion)
            throw new Error('Original Vault reference does not match its grant.');
      }
      return {
        ...Object.fromEntries(
          Object.entries(cached ?? {}).filter(([key]) => key.startsWith('helper#'))
        ),
        ...Object.fromEntries(entries.map(({ key, value }) => [key, value])),
      };
    } catch {
      throw new WorkspaceCollectionError({
        outcome: 'recovery_required',
        cause: 'check_values_unavailable',
      });
    }
  }

  /** Names one collection against the exact current admitted attachment and stable slot. */
  private workspaceCollectionIdentity(
    session: NanoHostBackendTurnSession,
    collectionId: string
  ): WorkspaceCollectionIdentity {
    const storage = session.sharedHarness.sandbox.workerStorageBinding;
    const current = this.readNanoHost((owner) =>
      getWorkerStorageBinding(owner, { storageRef: storage.storageRef })
    );
    if (
      !current ||
      current.state !== 'attached' ||
      current.workspaceId !== session.environmentPackage.scope.workspaceId ||
      current.runtimeTargetId !== session.identity.runtimeTargetId ||
      current.deploymentId !== session.identity.deploymentId ||
      !current.contributors.some(
        (item) =>
          item.workSlotRef === packageWorkerStorageWorkSlotRef(session.environmentPackage) &&
          item.threadId === session.environmentPackage.scope.threadId &&
          item.attachmentGeneration === storage.attachmentGeneration
      ) ||
      current.scopeDigest !== storage.scopeDigest ||
      current.attachmentGeneration !== storage.attachmentGeneration ||
      current.currentSandboxBindingRef !== session.sharedHarness.sandbox.sandboxBindingRef
    )
      throw new Error('Workspace collection attachment association is unavailable.');
    return {
      workspaceId: session.environmentPackage.scope.workspaceId,
      storageRef: storage.storageRef,
      scopeDigest: storage.scopeDigest,
      attachmentGeneration: storage.attachmentGeneration,
      sandboxId: session.sharedHarness.sandbox.sandboxId,
      workSlot: packageWorkerStorageWorkSlotRef(session.environmentPackage),
      collectionId,
      launchId: session.environmentPackage.scope.launchId,
      threadId: session.environmentPackage.scope.threadId,
      turnId: session.environmentPackage.scope.turnId,
      packageSnapshotId: session.environmentPackage.snapshotId,
    };
  }

  /** Loads the original session environment and loopback evidence for both collection consumers. */
  private async collectionRuntimeCheckValues(
    session: NanoHostBackendTurnSession,
    workspaceDb: WorkspaceDb,
    signal?: AbortSignal
  ) {
    signal?.throwIfAborted();
    const digests = this.readNanoHost(({ sqlite }) =>
      drizzle(
        sqlite
      ).get(sql`SELECT inference_loopback_credential_digest AS inference, capability_loopback_credential_digest AS capability
         FROM harness_handles WHERE harness_handle_id = ${session.harnessHandleId}
           AND harness_instance_id = ${session.harnessInstanceId} AND launch_id = ${session.environmentPackage.scope.launchId} AND workspace_id = ${session.environmentPackage.scope.workspaceId} AND thread_id = ${session.environmentPackage.scope.threadId}`)
    ) as { inference: string | null; capability: string | null } | undefined;
    // Already-exposed values remain a confidentiality deny-list during revocation cleanup.
    // Reuse admission and uncached resolution still validate current original authority.
    const values =
      session.runtimeCredentialValues ??
      (await this.restoreCollectionRuntimeCredentials(session, workspaceDb, signal));
    const providerValues = session.sharedHarness.sandbox.providerComparisonValues;
    if (
      session.environmentPackage.credentials.declarations.some(
        (declaration) => declaration.visibility === 'sandbox-provider'
      ) &&
      providerValues === null
    )
      throw new WorkspaceCollectionError({
        outcome: 'recovery_required',
        cause: 'check_values_unavailable',
      });
    return {
      // Provider checks remain inside the native owner that received their private raw frame.
      runtimeEnv: Object.values(values),
      loopbackDigests: [digests?.inference, digests?.capability],
    };
  }

  /** Constructs the complete bounded credential-check command; it never truncates the check set. */
  private async workspaceCollectionCommand(
    session: NanoHostBackendTurnSession,
    identity: WorkspaceCollectionIdentity,
    mode: 'baseline' | 'capture',
    cursor: ReturnType<typeof readWorkspaceSnapshotCursor>,
    workspaceDb: WorkspaceDb
  ) {
    const checkValues = await this.collectionRuntimeCheckValues(session, workspaceDb);
    let command: ReturnType<typeof WorkspaceCollectCommandSchema.parse>;
    try {
      command = WorkspaceCollectCommandSchema.parse({
        ...identity,
        requestId: '0'.repeat(64),
        mode,
        acceptedBase: mode === 'baseline' ? null : cursor?.acceptedBase,
        previousHead: mode === 'baseline' ? null : cursor?.head,
        checkValues,
      });
    } catch {
      throw new WorkspaceCollectionError({
        outcome: 'recovery_required',
        cause: 'check_values_unavailable',
      });
    }
    if (Buffer.byteLength(JSON.stringify(command)) > 512 * 1024)
      throw new WorkspaceCollectionError({
        outcome: 'recovery_required',
        cause: 'command_too_large',
      });
    const { requestId: _requestId, ...input } = command;
    return input;
  }

  /**
   * Accepts the first verified snapshot before any Turn; retained slots never fall back to baseline.
   * A new Git checkout is proved by the Sandbox client's HEAD and tree, without a host repository read.
   *
   * @param session Admitted native session and immutable source package.
   * @param opensNewBinding Whether launch opened a new native binding.
   * @param gitBaseline Sandbox Git evidence returned by this binding's session.open.
   * @throws WorkspaceCollectionError when the source tree or collected baseline cannot be accepted.
   */
  private async ensureWorkspaceBaseline(
    session: NanoHostBackendTurnSession,
    opensNewBinding: boolean,
    gitBaseline?: unknown
  ): Promise<void> {
    await this.assertWorkspaceCaptureSettled(session.sharedHarness.sandbox.sandboxBindingRef);
    const identity = this.workspaceCollectionIdentity(session, 'baseline');
    const db = openAdmittedWorkspaceReadDb(this.coreDb.dataRoot, identity.workspaceId);
    try {
      if (readWorkspaceSnapshotCursor(db, identity)) {
        // Only this actual fresh session.open may check its private values before receipt settlement.
        if (opensNewBinding) await this.collectWorkspaceSnapshot(session, 'launch');
        else {
          // A released pre-T1 BIND never owned the Workspace attachment or its capture.
          const sandbox = session.sharedHarness.sandbox;
          const previous = this.readNanoHost(({ sqlite }) =>
            drizzle(sqlite).get<{ attemptId: string; packageSnapshotId: string }>(sql`
              SELECT attempt_id AS attemptId, package_snapshot_id AS packageSnapshotId
              FROM worker_backend_sessions w WHERE launch_id=${identity.launchId}
                AND package_snapshot_id<>${identity.packageSnapshotId}
                AND sandbox_binding_ref=${sandbox.sandboxBindingRef}
                AND runtime_target_id=${sandbox.runtimeTargetId}
                AND origin_physical_epoch=${sandbox.originPhysicalEpoch}
                AND NOT EXISTS (${releasedPreT1Bind(sql`w.attempt_id`)})
              ORDER BY created_at DESC, attempt_id DESC LIMIT 1`)
          );
          if (previous) {
            const priorRecord = await findNamedAgentEnvironmentPackageSnapshotAsync(
              db,
              identity.workspaceId,
              identity.launchId,
              previous.packageSnapshotId
            );
            if (!priorRecord) {
              throw new Error(
                `Agent environment package snapshot not found: ${previous.packageSnapshotId}`
              );
            }
            const prior = priorRecord.snapshot;
            const priorSession = {
              ...session,
              environmentPackage: prior,
              identity: this.durableBackendSessionIdentity(
                this.requireDurableHarnessHandleProvenance(prior, previous.attemptId, priorRecord)
                  .anchor
              ),
              attemptId: previous.attemptId,
            };
            const records = await this.collectWorkspaceSnapshot(priorSession, 'turn-end');
            if (records.length) {
              if (!this.workspaceCollectionPublisher)
                throw new Error('Workspace collection review publisher is unavailable.');
              await this.workspaceCollectionPublisher(prior, records);
            }
          }
        }
        return;
      }
      const attempt = requireSchedulerExecutionAttempt(this.coreDb, session.attemptId);
      if (readReleasedSandboxRefusalPredecessor(this.coreDb, attempt, attempt.attemptId))
        await authorizeWorkspaceBaselineInitialization(db, identity, true);
      requireWorkspaceBaselineInitialization(db, identity);
      const sources = session.environmentPackage.workspace.inputs.filter(
        (input) => input.access === 'read-write'
      );
      let expected: string | null = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
      if (sources.length) {
        const source = sources[0]!;
        const reported = WorkspaceGitBaselineSchema.safeParse(gitBaseline);
        if (
          sources.length !== 1 ||
          source.source.kind !== 'git' ||
          typeof source.source.commit !== 'string' ||
          !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(source.source.commit) ||
          !reported.success
        )
          throw new WorkspaceCollectionError({
            outcome: 'recovery_required',
            cause: 'baseline_source_unavailable',
          });
        if (reported.data.commit !== source.source.commit)
          throw new WorkspaceCollectionError({
            outcome: 'recovery_required',
            cause: 'baseline_mismatch',
          });
        // Git identity is the source pin; its object format need not match the private SHA-1 scan store.
        expected = null;
      }
      const result = await this.effect(
        session.identity,
        session.attemptId,
        'workspace.collect',
        {
          ...(await this.workspaceCollectionCommand(session, identity, 'baseline', null, db)),
          attemptNonce: randomBytes(16).toString('hex'),
        },
        undefined,
        undefined,
        undefined,
        () => () => {
          requireWorkspaceBaselineInitialization(db, identity);
          if (
            !isDeepStrictEqual(
              this.workspaceCollectionIdentity(session, identity.collectionId),
              identity
            ) ||
            readWorkspaceSnapshotCursor(db, identity)
          )
            throw new Error('Original Workspace baseline admission changed.');
        }
      );
      if (result.outcome !== 'baseline')
        throw new WorkspaceCollectionError({
          outcome:
            result.outcome === 'recovery_required' || result.outcome === 'credential_hit'
              ? result.outcome
              : 'effect_failed',
          cause: result.cause,
        });
      await acceptWorkspaceBaseline(
        db,
        identity,
        result.head as { tree: string; manifest: string },
        expected,
        sources[0]?.source.kind === 'git' ? (sources[0].source.commit ?? null) : null
      );
    } finally {
      db.sqlite.close();
    }
  }

  /** Captures once per lifecycle boundary; committed receipts replay without another native scan. */
  private async collectWorkspaceSnapshot(
    session: NanoHostBackendTurnSession,
    boundary: 'turn-end' | 'release' | 'successor' | 'launch',
    idleCloseDrain?: IdleSandboxCloseDrain,
    handoff?: { readonly memberHandoff: true; readonly successorAttemptId?: string }
  ): Promise<WorkerGovernanceWorkspaceChangeRecord[]> {
    const disposedCaptures = await this.assertWorkspaceCaptureSettled(
      session.sharedHarness.sandbox.sandboxBindingRef,
      'settle',
      boundary
    );
    const identity = this.workspaceCollectionIdentity(
      session,
      `${boundary}-${createHash('sha256').update(session.environmentPackage.snapshotId).digest('hex')}`
    );
    const db = openAdmittedWorkspaceReadDb(this.coreDb.dataRoot, identity.workspaceId);
    let finishCapture: (() => void) | undefined;
    try {
      let receipt = readWorkspaceCollection(db, identity);
      // Exact disposition was verified above. Retained A is never replaced by a release scan of B.
      if (disposedCaptures.has(session.attemptId)) return [];
      if (!receipt) {
        finishCapture = beginWorkspaceCaptureWrite(this.coreDb.dataRoot, identity);
        const cursor = readWorkspaceSnapshotCursor(db, identity);
        if (!cursor)
          throw new WorkspaceCollectionError({
            outcome: 'recovery_required',
            cause: 'accepted_base_unknown',
          });
        const command = await this.workspaceCollectionCommand(
          session,
          identity,
          'capture',
          cursor,
          db
        );
        const idleAnchor =
          requireSchedulerExecutionAttempt(this.coreDb, session.attemptId).phase === 'closed'
            ? this.readNanoHost((native) => getWorkerBackendSession(native, session.attemptId))
            : null;
        if (idleAnchor) {
          await claimIdleWorkspaceCapture(db, idleAnchor, identity, handoff?.successorAttemptId);
          try {
            // After Workspace ACK, join the exact Harness drain already committed by retirement.
            // Warm member handoff defers the Native member seal until verified capture completes.
            if (idleCloseDrain) this.requireIdleSandboxCloseDrain(session, idleCloseDrain);
            else if (!handoff?.memberHandoff)
              await claimNanoHostIdleCaptureDrain(
                this.coreDb,
                {
                  harnessBindingRef: session.harnessBindingRef,
                  harnessInstanceId: session.harnessInstanceId,
                  launchId: session.environmentPackage.scope.launchId,
                  harnessHandleId: session.harnessHandleId,
                  attemptId: session.attemptId,
                  sandboxBindingRef: session.sharedHarness.sandbox.sandboxBindingRef,
                  originPhysicalEpoch: session.sharedHarness.sandbox.originPhysicalEpoch,
                },
                this.harnessTurnLifecycle()
              );
          } catch (error) {
            if (error instanceof Error && error.message === 'Idle capture drain ownership changed.')
              throw new WorkspaceCaptureRecoveryRequired(error.message);
            throw error;
          }
        }
        const result = await this.effect(
          session.identity,
          session.attemptId,
          'workspace.collect',
          { ...command, attemptNonce: randomBytes(16).toString('hex') },
          undefined,
          undefined,
          undefined,
          () => () => {
            if (
              !isDeepStrictEqual(
                this.workspaceCollectionIdentity(session, identity.collectionId),
                identity
              ) ||
              !isDeepStrictEqual(readWorkspaceSnapshotCursor(db, identity), cursor) ||
              readWorkspaceCollection(db, identity) ||
              (idleAnchor &&
                !listWorkspaceReconciliationRecords(db, identity.workspaceId).some(
                  (record) =>
                    record.id === `wrr_capture_${identity.collectionId}` &&
                    record.stateAfter === 'requires-human'
                ))
            )
              throw new Error('Original Workspace capture admission changed.');
          }
        );
        if (!['candidate', 'empty', 'no_new_head'].includes(String(result.outcome)))
          throw new WorkspaceCollectionError({
            outcome:
              result.outcome === 'recovery_required' || result.outcome === 'credential_hit'
                ? result.outcome
                : 'effect_failed',
            cause: result.cause,
          });
        let preserved: RawWorkspaceCapture | undefined;
        try {
          let candidate: Buffer | null = null;
          const { stagingPath: _stagingPath, ...durable } = result;
          if (result.outcome === 'candidate') {
            const staged = await inspectNanoHostStagedExport(result);
            session.retainedStagingPaths.push(staged.path);
            preserved = await preserveRawWorkspaceCapture({
              dataRoot: this.coreDb.dataRoot,
              identity,
              result: durable,
              staged,
              admission: this.fileAdmission,
            });
            session.retainedStagingPaths.splice(
              session.retainedStagingPaths.indexOf(staged.path),
              1
            );
            candidate = preserved.candidate;
          }
          receipt = await publishWorkspaceCapture(
            db,
            identity,
            durable,
            candidate,
            preserved,
            idleAnchor ?? undefined
          );
        } catch (error) {
          // Even an idle scan has an existing positive drain; raw absence grants no later scan.
          await drainNanoHostSandboxAdmission(this.harnessWriter(), {
            sandboxBindingRef: session.sharedHarness.sandbox.sandboxBindingRef,
            originPhysicalEpoch: session.sharedHarness.sandbox.originPhysicalEpoch,
          });
          try {
            const anchor = this.readNanoHost((native) =>
              getWorkerBackendSession(native, session.attemptId)
            );
            if (!anchor) throw new Error('Workspace capture lost its original backend anchor.');
            await publishWorkspaceCaptureRecovery(db, anchor, identity, preserved ?? null);
          } catch {
            console.error(
              'Workspace capture recovery publication is incomplete; backend remains drained.'
            );
          }
          throw error;
        }
      }
      // Captured Sandbox bytes remain evidence; no NanoCore host repository is an apply target.
      return [];
    } finally {
      finishCapture?.();
      db.sqlite.close();
    }
  }

  /**
   * Admits one exact idle physical operation under COORD 23:5x, never an ended Turn.
   * The closed attempt and immutable package supply provenance; the current resident/Epoch
   * supplies physical authority. A repeated key is result-only and cannot renew contact.
   */
  private async beginIdleCleanupJournal(
    identity: WorkerGovernanceBackendSessionIdentity,
    attemptId: string,
    operation: NanoHostEffectIdentityOperation,
    input: Readonly<Record<string, unknown>>,
    originPhysicalEpoch: string,
    deadlineUnixMs: number,
    predecessor?: ExecutionCandidate,
    incomingRetirementClaim?: IncomingRetirementClaim
  ): Promise<ExecutionJournalIntent> {
    const mountedWithdrawal =
      operation === 'reference.import' &&
      input.slot === 'runtime-credential-replace' &&
      Buffer.isBuffer(input.body) &&
      input.body.length === 1 &&
      input.body[0] === 0 &&
      incomingRetirementClaim !== undefined;
    if (
      !mountedWithdrawal &&
      !['bridge.close', 'sandbox.delete', 'workspace.collect', 'file.export'].includes(operation)
    )
      throw new Error('Core idle cleanup has no admitted physical producer.');
    const attempt = requireSchedulerExecutionAttempt(this.coreDb, attemptId);
    const anchor = this.readNanoHost((native) => getWorkerBackendSession(native, attemptId));
    const resident = this.findDurableSandboxBinding(identity);
    const refusal =
      resident &&
      ['bridge.close', 'sandbox.delete'].includes(operation) &&
      readSandboxReleaseRefusalFence(
        this.coreDb,
        resident.sandboxBindingRef,
        identity.runtimeTargetId,
        originPhysicalEpoch,
        attemptId
      );
    if (
      (!refusal && (attempt.phase !== 'closed' || !attempt.fenceRef)) ||
      !anchor ||
      !isDeepStrictEqual(this.durableBackendSessionIdentity(anchor), identity) ||
      anchor.workspaceId !== attempt.workspaceId ||
      anchor.threadId !== attempt.threadId ||
      anchor.turnId !== attempt.turnId ||
      anchor.launchId !== attempt.launchId ||
      anchor.packageSnapshotId !== attempt.inputRef ||
      anchor.sandboxBindingRef !== attempt.bindingRef ||
      anchor.originPhysicalEpoch !== originPhysicalEpoch ||
      this.requireCurrentPhysicalEpoch(identity.runtimeTargetId) !== originPhysicalEpoch
    )
      throw new Error(
        'Core idle cleanup has no exact closed resident provenance or current Epoch.'
      );
    if (!resident || resident.originPhysicalEpoch !== originPhysicalEpoch)
      throw new Error('Core idle cleanup requires its exact physical resident and Epoch.');
    let workspaceRootRef: { readonly workspaceId: string; readonly databasePath: string };
    if (this.readRetiringWorkspaceStatus(anchor.workspaceId) === 'active') {
      const workspaceDb = borrowWorkspaceReadDb(this.coreDb.dataRoot, anchor.workspaceId);
      workspaceRootRef = {
        workspaceId: workspaceDb.workspaceId,
        databasePath: workspaceDb.sqlite.name,
      };
    } else {
      const workspaceDb = this.openRetiringWorkspaceDb(anchor.workspaceId);
      try {
        workspaceRootRef = {
          workspaceId: workspaceDb.workspaceId,
          databasePath: workspaceDb.sqlite.name,
        };
      } finally {
        workspaceDb.sqlite.close();
      }
    }
    const record = await findNamedAgentEnvironmentPackageSnapshotAsync(
      workspaceRootRef,
      anchor.workspaceId,
      anchor.launchId,
      anchor.packageSnapshotId
    );
    if (!record) {
      throw new Error(`Agent environment package snapshot not found: ${anchor.packageSnapshotId}`);
    }
    const environmentPackage: AgentEnvironmentPackage = record.snapshot;
    const admission = requireSchedulerExecutionAttemptAdmissionContext(this.coreDb, attemptId);
    if (
      environmentPackage.scope.workspaceId !== anchor.workspaceId ||
      environmentPackage.scope.threadId !== anchor.threadId ||
      environmentPackage.scope.turnId !== anchor.turnId ||
      environmentPackage.scope.launchId !== anchor.launchId ||
      environmentPackage.snapshotId !== anchor.packageSnapshotId ||
      !isDeepStrictEqual(environmentPackage.scope.triggerActor, admission.triggerActor)
    )
      throw new Error('Core idle cleanup immutable package actor or physical lineage conflicts.');
    const request = createNanoHostMemberEffectRequest(identity, attemptId, operation, input, () =>
      this.readNanoHost((native) =>
        readNanoHostCreatorForMember(native, identity.backendSessionId, attemptId)
      )
    );
    const requestId = request.requestId!;
    const started = Date.now();
    if (
      !Number.isSafeInteger(deadlineUnixMs) ||
      deadlineUnixMs <= started ||
      deadlineUnixMs > started + NANO_HOST_HARNESS_RESULT_BUDGET_MS
    )
      throw new Error('Core idle cleanup requires its original bounded cleanup allowance.');
    const fingerprint = commandInputHash({
      definition: CORE_IDLE_CLEANUP_EXECUTION_DEFINITION,
      requestId,
      operation,
      identity,
      attemptId,
      originPhysicalEpoch,
      sandboxBindingRef: resident.sandboxBindingRef,
    });
    const span: ExecutionJournalIntent['span'] = {
      traceId: randomBytes(16).toString('hex'),
      spanId: randomBytes(8).toString('hex'),
      flags: 0,
      name: 'nanohost.idle-cleanup',
      kind: 'INTERNAL',
      startTimeUnixNano: BigInt(started) * 1_000_000n,
      endTimeUnixNano: null,
      status: { code: 'UNSET' },
      attributes: [],
      droppedAttributesCount: 0,
      events: [],
      droppedEventsCount: 0,
      links: [],
      droppedLinksCount: 0,
      instrumentationScope: {
        name: 'openkit.nanocore.runtime',
        attributes: [],
        droppedAttributesCount: 0,
      },
      resource: { attributes: [], droppedAttributesCount: 0 },
    };
    const intent: ExecutionJournalIntent = {
      execution: {
        ref: { owner: { kind: 'server' }, executionId: `idle-cleanup:${requestId}` },
        definitionVersion: CORE_IDLE_CLEANUP_EXECUTION_DEFINITION,
        workId: requestId,
        fingerprint,
        exclusionRefs: [resident.sandboxBindingRef, originPhysicalEpoch],
        span,
      },
      stepId: `effect:${requestId}`,
      parentStepId: null,
      parent: null,
      inspectedStep: null,
      control: {
        definitionVersion: CORE_IDLE_CLEANUP_EXECUTION_DEFINITION,
        kind:
          operation === 'workspace.collect' || operation === 'file.export'
            ? 'collect'
            : operation === 'sandbox.delete'
              ? 'release'
              : 'inspect-cleanup',
        target: {
          backendKind: identity.backendKind,
          targetId: identity.runtimeTargetId,
          allocationRef: resident.sandboxBindingRef,
        },
        workId: requestId,
        operationId: requestId,
        attemptId,
        invocationId: randomUUID(),
        actor: environmentPackage.scope.triggerActor,
        inputRefs: [
          anchor.packageSnapshotId,
          anchor.launchId,
          anchor.sandboxBindingRef,
          resident.sandboxBindingRef,
          originPhysicalEpoch,
          commandInputHash(input),
        ],
        outputRefs: [],
        fingerprint,
        permittingDecisionRef: null,
        authorityRefs: [
          anchor.packageSnapshotId,
          anchor.sandboxBindingRef,
          resident.sandboxBindingRef,
          originPhysicalEpoch,
        ],
        retryDeclarationRef: null,
        retryPermitted: false,
        deadlineUnixNano: BigInt(deadlineUnixMs) * 1_000_000n,
        physicalFenceRefs: [originPhysicalEpoch],
      },
      carriage: { operation, requestId, sequence: null, bindingRef: resident.sandboxBindingRef },
      span: {
        ...span,
        spanId: randomBytes(8).toString('hex'),
        parentSpanId: span.spanId,
        name: operation,
      },
    };
    if (input.sandboxId !== undefined && typeof input.sandboxId !== 'string')
      throw new Error('Core idle cleanup resident is stale or has live work.');
    if (predecessor && predecessor.ref.execution.owner.kind !== 'server')
      throw new Error('Core journal owner conflicts.');
    await publishCoreJournal(this.coreDb, {
      kind: 'idle-intent',
      intentJson: encodeExecutionJournalValue(intent),
      processWitness: executionJournalProcessWitness(),
      backendId: this.id,
      attemptId,
      identity: { ...identity, backendKind: 'openshell' },
      package: {
        workspaceId: environmentPackage.scope.workspaceId,
        threadId: environmentPackage.scope.threadId,
        turnId: environmentPackage.scope.turnId,
        launchId: environmentPackage.scope.launchId,
        triggerActor: environmentPackage.scope.triggerActor,
        snapshotId: environmentPackage.snapshotId,
      },
      originPhysicalEpoch,
      sandboxBindingRef: resident.sandboxBindingRef,
      ...(input.sandboxId === undefined ? {} : { sandboxId: input.sandboxId }),
      ...(incomingRetirementClaim ? { incomingRetirementClaim } : {}),
      ...(predecessor === undefined
        ? {}
        : {
            predecessor: {
              revision: predecessor.revision,
              ref: {
                stepId: predecessor.ref.stepId,
                execution: {
                  owner: { kind: 'server' as const },
                  executionId: predecessor.ref.execution.executionId,
                },
              },
            },
          }),
    });
    this.idleCleanup.onCommit();
    return intent;
  }

  /**
   * Consumes a real keyed result with its effect outcome in one existing Core FULL transaction.
   * The fingerprint comes from the actual receiver result. Unknown keeps its original exclusion;
   * closing a completed operation root does not prove wider Sandbox absence or prior work success.
   */
  private async settleIdleCleanupJournal(
    intent: ExecutionJournalIntent,
    state: 'completed' | 'failed' | 'unknown',
    resultFingerprint?: string,
    candidateDigest?: string
  ): Promise<void> {
    await publishCoreJournal(this.coreDb, {
      kind: 'idle-settle',
      intentJson: encodeExecutionJournalValue(intent),
      state,
      ...(resultFingerprint === undefined ? {} : { resultFingerprint }),
      ...(candidateDigest === undefined ? {} : { candidateDigest }),
      processWitness: executionJournalProcessWitness(),
    });
    this.idleCleanup.onCommit();
  }

  /** Dispatches one fixed effect with an identity derived from durable lineage. */
  private async effect(
    identity: WorkerGovernanceBackendSessionIdentity,
    attemptId: string,
    operation: NanoHostEffectIdentityOperation,
    input: Readonly<Record<string, unknown>>,
    retiringSandboxOrigin?:
      | string
      | {
          readonly journal: ExecutionJournalIntent;
          readonly attachment: () => AdmittedWorkerStorageAttachment | undefined;
          readonly createBinding?: {
            readonly sandboxBindingRef: string;
            readonly sandboxIntegrationBindingRef: string;
          };
        },
    signal?: AbortSignal,
    predecessor?: ExecutionCandidate,
    recheckAuthority?: (() => Promise<void>) | NanoHostSessionEffectRequest['beforeDelivery'],
    grantDeadlineUnixMs?: number,
    cleanupCarriage?: NanoHostCleanupCarriage,
    requireMatchingDeletion?: true,
    incomingRetirementClaim?: IncomingRetirementClaim
  ): Promise<Record<string, unknown>> {
    if (!this.sessionDispatch) {
      throw new Error('NanoHost fixed-effect dispatcher is not configured.');
    }
    const preparedCreate =
      typeof retiringSandboxOrigin === 'object' ? retiringSandboxOrigin : undefined;
    if (operation === 'sandbox.create' && !preparedCreate)
      throw new Error('NanoHost Create requires an original outbox intent.');
    const cleanupOrigin =
      typeof retiringSandboxOrigin === 'string' ? retiringSandboxOrigin : undefined;
    const servingArtifact = operation === 'file.export' && input.purpose === 'artifact-submission';
    const originPhysicalEpoch =
      cleanupOrigin ??
      (() => {
        if (servingArtifact) signal?.throwIfAborted();
        return this.requireCurrentBackendPhysicalEpoch(identity);
      })();
    if (
      cleanupOrigin !== undefined &&
      this.requireCurrentPhysicalEpoch(identity.runtimeTargetId) !== retiringSandboxOrigin
    ) {
      throw new Error('NanoHost retiring Sandbox physical Epoch is no longer current.');
    }
    const request = createNanoHostMemberEffectRequest(identity, attemptId, operation, input, () =>
      this.readNanoHost((native) =>
        readNanoHostCreatorForMember(native, identity.backendSessionId, attemptId)
      )
    );
    const attempt = requireSchedulerExecutionAttempt(this.coreDb, attemptId);
    const tracksPreparation =
      attempt.phase === 'open' &&
      attempt.deadline === null &&
      !['image.inspect', 'storage.inspect'].includes(operation);
    const recorded = tracksPreparation
      ? await recordSchedulerExecutionOperation(this.coreDb, {
          attemptId: attemptId,
          operationId: request.requestId!,
        })
      : null;
    const readCleanupTarget = () =>
      operation === 'bridge.close' || operation === 'sandbox.delete'
        ? (this.readNanoHost(({ sqlite }) =>
            sqlite
              .prepare(`SELECT sandbox_binding_ref AS sandboxBindingRef
        FROM sandbox_runtime_records WHERE sandbox_runtime_id = ?
          AND origin_physical_epoch = ? AND runtime_target_id = ?`)
              .get(request.input.incarnationId, originPhysicalEpoch, identity.runtimeTargetId)
          ) as { sandboxBindingRef: string } | undefined)
        : undefined;
    const cleanupTarget = readCleanupTarget();
    const refusalFence = () =>
      cleanupTarget &&
      readSandboxReleaseRefusalFence(
        this.coreDb,
        cleanupTarget.sandboxBindingRef,
        identity.runtimeTargetId,
        originPhysicalEpoch,
        attemptId
      );
    const store = this.sharedStore ?? new FsStore({ dataRoot: this.coreDb.dataRoot });
    const admittedDb =
      attempt.phase === 'closed' || refusalFence()
        ? null
        : borrowAdmittedWorkspaceReadDb(this.coreDb.dataRoot, attempt.workspaceId);
    const workspaceScope = admittedDb
      ? { dataRoot: admittedDb.dataRoot, workspaceId: admittedDb.workspaceId }
      : null;
    const deadlineUnixMs = Math.min(
      Date.now() +
        (operation === 'image.acquire' || operation === 'image.build' ? 900_000 : 300_000),
      attempt.phase === 'open' && attempt.deadline !== null
        ? Date.parse(attempt.deadline)
        : Infinity
    );
    const cleanup =
      attempt.phase !== 'open' ||
      operation === 'bridge.close' ||
      operation === NANOHOST_SANDBOX_DELETE_OPERATION;
    const journal =
      preparedCreate?.journal ??
      (workspaceScope
        ? await beginWorkerTurnJournalStep(
            store,
            workspaceScope,
            attempt.turnId,
            cleanup
              ? 'inspect-cleanup'
              : operation === 'workspace.collect' || operation === 'file.export'
                ? 'collect'
                : operation === 'image.acquire' || operation === 'image.build'
                  ? 'resolve-setup'
                  : operation === 'image.inspect' || operation === 'storage.inspect'
                    ? 'validate-setup'
                    : 'materialize',
            {
              operation,
              requestId: request.requestId!,
              sequence: null,
              bindingRef: attempt.bindingRef,
            },
            {
              operationId: request.requestId!,
              deadline: new Date(deadlineUnixMs).toISOString(),
            }
          )
        : await this.beginIdleCleanupJournal(
            identity,
            attemptId,
            operation,
            input,
            originPhysicalEpoch,
            deadlineUnixMs,
            predecessor,
            incomingRetirementClaim
          ));
    const reader = workspaceScope
      ? createScopedHarnessJournalReader(workspaceScope, journal.execution.ref.owner)
      : createExecutionStepJournalReader(this.coreDb, journal.execution.ref.owner);
    const ref = { execution: journal.execution.ref, stepId: journal.stepId };
    // S6: A late sandbox.delete whose exact_stop was already retained during idle-intent admission
    // settles immediately in Core without dispatching a second delete to NanoHost.
    if (!workspaceScope && operation === 'sandbox.delete') {
      const preSettled = await reader.readInvocation(ref);
      if (preSettled.state === 'completed' || preSettled.state === 'failed') {
        const retainedReceipt = readCoreIdleDeleteReceipt(this.coreDb, preSettled);
        if (retainedReceipt) {
          this.idleCleanup.onCommit();
          return retainedReceipt.result as Record<string, unknown>;
        }
      }
    }
    const effectSignal = AbortSignal.any([
      ...(signal ? [signal] : []),
      AbortSignal.timeout(Math.max(1, deadlineUnixMs - Date.now())),
    ]);
    const beforeDelivery = async () => {
      effectSignal.throwIfAborted();
      const acknowledged = workspaceScope
        ? await store.writeWorkspaceExecutionJournalIntent(workspaceScope.workspaceId, journal)
        : await reader.readInvocation(ref);
      effectSignal.throwIfAborted();
      this.requireCurrentBackendPhysicalEpoch(identity, originPhysicalEpoch);
      // Closing retains exclusion, but completed collection and terminal handoff permit the
      // existing shared cleanup owner to fence the host. Never infer collection from phase.
      const others = () =>
        this.nonClosedSandboxAttempts(
          { scope: attempt, snapshotId: identity.packageSnapshotId },
          identity.runtimeTargetId,
          originPhysicalEpoch,
          nanoHostIncarnationIdFromBackendSessionId(identity.backendSessionId)
        ).filter((other) => other.attemptId !== attemptId);
      const collected = new Map<string, WorkerBackendSessionRecord>();
      const captureAnchors = cleanupTarget
        ? this.readNanoHost((native) =>
            readNanoHostWorkspaceCaptureAnchors(native, cleanupTarget.sandboxBindingRef)
          )
        : undefined;
      if (cleanupTarget) {
        for (const other of others()) {
          const anchor = this.readNanoHost((native) =>
            getWorkerBackendSession(native, other.attemptId)
          );
          if (!anchor) throw new Error('NanoHost sibling cleanup lineage is unavailable.');
          const db = openAdmittedWorkspaceReadDb(this.coreDb.dataRoot, anchor.workspaceId);
          try {
            if (!(await hasCompletedWorkerTurnCollection(db, anchor)))
              throw new Error('NanoHost wider cleanup requires acknowledged sibling collection.');
          } finally {
            db.sqlite.close();
          }
          collected.set(other.attemptId, anchor);
        }
        if (!cleanupCarriage?.captureReadOnly)
          await this.assertWorkspaceCaptureSettled(cleanupTarget.sandboxBindingRef);
      }
      const assertCapture = cleanupCarriage?.captureReadOnly
        ? await this.inspectClaimCapture(
            identity,
            cleanupTarget?.sandboxBindingRef ?? attempt.bindingRef
          )
        : undefined;
      const assertAuthority = await recheckAuthority?.();
      // The storage worker runs the capture gate; the returned check keeps the anchor comparison.
      if (cleanupTarget)
        await this.verifyCaptureAtGate({ sandboxBindingRef: cleanupTarget.sandboxBindingRef });
      if (servingArtifact) {
        effectSignal.throwIfAborted();
        this.requireCurrentBackendPhysicalEpoch(identity, originPhysicalEpoch);
      }
      return () => {
        effectSignal.throwIfAborted();
        cleanupCarriage?.assertCurrent();
        assertCapture?.();
        this.requireCurrentBackendPhysicalEpoch(identity, originPhysicalEpoch);
        if (
          !isDeepStrictEqual(readCleanupTarget(), cleanupTarget) ||
          (cleanupCarriage && !cleanupTarget && others().length !== 0)
        )
          throw new Error('NanoHost fixed-effect cleanup resident changed.');
        if (cleanupTarget) {
          if (
            !isDeepStrictEqual(
              this.readNanoHost((native) =>
                readNanoHostWorkspaceCaptureAnchors(native, cleanupTarget.sandboxBindingRef)
              ),
              captureAnchors
            )
          )
            throw new Error('NanoHost wider cleanup capture ownership changed.');
          // Core, native-operation and binding facts can change during the journal reads.
          for (const other of others()) {
            const anchor = this.readNanoHost((native) =>
              getWorkerBackendSession(native, other.attemptId)
            );
            const sibling = requireSchedulerExecutionAttempt(this.coreDb, other.attemptId);
            const live = anchor && this.sessions.get(anchor.packageSnapshotId);
            const binding =
              anchor &&
              this.readNanoHost(({ sqlite }) =>
                drizzle(sqlite).get(sql`SELECT 1
              FROM harness_residency b JOIN harness_instance_records h
                ON h.harness_instance_id=b.harness_instance_id
              JOIN sandbox_runtime_records s ON s.sandbox_runtime_id=h.sandbox_runtime_id
              WHERE b.launch_id=${anchor.launchId} AND b.workspace_id=${anchor.workspaceId} AND b.thread_id=${anchor.threadId}
                AND s.runtime_target_id=${identity.runtimeTargetId} AND s.origin_physical_epoch=${originPhysicalEpoch}
                AND s.sandbox_binding_ref=${cleanupTarget.sandboxBindingRef} AND b.run_occurrence_id=${other.attemptId} AND b.run_end_at IS NOT NULL
                AND b.cleanup_state='clean' AND b.occupied_turn_id IS NULL
                AND b.occupied_attempt_id IS NULL AND h.operation_state IN ('idle','settled')`)
              );
            // This exact live owner's map removal follows acknowledged session.close. A missing
            // SQL row alone supplies no close proof; keep this handle through its release fence.
            const detached =
              anchor &&
              live?.attemptId === other.attemptId &&
              live.terminalInspectionComplete &&
              !live.sharedHarness.bindings.has(anchor.launchId);
            if (
              !anchor ||
              !isDeepStrictEqual(anchor, collected.get(other.attemptId)) ||
              sibling.phase !== 'closing' ||
              sibling.inputRef !== anchor.packageSnapshotId ||
              sibling.launchId !== anchor.launchId ||
              sibling.turnId !== anchor.turnId ||
              sibling.workspaceId !== anchor.workspaceId ||
              sibling.threadId !== anchor.threadId ||
              anchor.state !== 'cleaned' ||
              !anchor.physicalCleanedAt ||
              anchor.workspaceHandoffState !== 'complete' ||
              !isSealedTurnTerminal(store.getTurnById(anchor.turnId).status) ||
              (!binding && !detached) ||
              live?.pendingHarnessOperation ||
              live?.acceptedProofUnrecorded
            )
              throw new Error('NanoHost wider cleanup requires every sibling handoff to settle.');
          }
        }
        if (typeof assertAuthority === 'function') assertAuthority();
        const live = requireSchedulerExecutionAttempt(this.coreDb, attemptId);
        if (
          (!cleanup && live.phase !== 'open') ||
          (workspaceScope ? live.phase === 'closed' : live.phase !== 'closed' && !refusalFence()) ||
          live.backendId !== attempt.backendId ||
          live.launchId !== attempt.launchId ||
          live.workspaceId !== attempt.workspaceId ||
          live.threadId !== attempt.threadId ||
          live.turnId !== attempt.turnId ||
          live.inputRef !== attempt.inputRef ||
          live.bindingRef !== attempt.bindingRef ||
          live.deadline !== attempt.deadline
        )
          throw new Error('NanoHost fixed-effect execution lineage changed.');

        if (operation === 'sandbox.create') {
          const native = this.readNanoHost((db) => {
            const placement = getWorkerBackendSession(db, attemptId)?.originalPlacement;
            return {
              placement,
              target: getNanoHostRuntimeTarget(db, identity.runtimeTargetId),
              liveStorage:
                placement?.attachment.kind === 'attached'
                  ? getWorkerStorageBinding(db, { storageRef: placement.attachment.storageRef })
                  : undefined,
            };
          });
          const pin = native.placement;
          const workspace = readWorkspaceLifecycle(this.coreDb.sqlite, attempt.workspaceId);
          const storage = request.input.storage;
          if (
            !pin ||
            workspace?.state !== 'active' ||
            workspace.generation !== pin.dbGeneration ||
            !native.target?.ready ||
            native.target.identityId !== pin.hostId ||
            native.target.receiptStoreId !== pin.hostStoreId ||
            native.target.physicalEpoch !== pin.originalEpoch ||
            pin.targetId !== identity.runtimeTargetId ||
            pin.deploymentId !== identity.deploymentId ||
            pin.originalEpoch !== originPhysicalEpoch ||
            pin.incarnationId !== request.input.incarnationId ||
            pin.sandboxId !== request.input.sandboxId ||
            (pin.attachment.kind === 'compute-only'
              ? storage !== undefined
              : !storage ||
                typeof storage !== 'object' ||
                !('storageRef' in storage) ||
                storage.storageRef !== pin.attachment.storageRef ||
                !('attachmentGeneration' in storage) ||
                storage.attachmentGeneration !== pin.attachment.attachmentGeneration ||
                native.liveStorage?.state !== 'attached' ||
                (native.liveStorage.currentSandboxBindingRef !== null &&
                  native.liveStorage.currentSandboxBindingRef !== attempt.bindingRef) ||
                native.liveStorage.attachmentGeneration !== pin.attachment.attachmentGeneration ||
                native.liveStorage.workspaceId !== attempt.workspaceId ||
                native.liveStorage.runtimeTargetId !== identity.runtimeTargetId ||
                native.liveStorage.reservationLaunchId !== identity.launchId ||
                native.liveStorage.currentThreadId !== attempt.threadId)
          )
            throw new Error('NanoHost Create has no matching atomic original reservation pin.');
        }
        // An unwritten Create may wait across readiness changes after its original grant.
        if (
          operation === 'sandbox.create' &&
          !currentSchedulerAdmissionWorkspaceAuthority(
            this.coreDb,
            requireSchedulerExecutionAttemptAdmissionContext(this.coreDb, attemptId),
            'runtime.launch',
            true
          )
        )
          throw new Error('NanoHost Create launch authority was revoked before delivery.');

        const db = workspaceScope
          ? borrowAdmittedWorkspaceReadDb(workspaceScope.dataRoot, workspaceScope.workspaceId)
          : this.coreDb;
        const current = readExecutionJournalInvocation(db, ref);
        // The Workspace writer's ACK attests its boot witness. Across threads, hrtime
        // uses the same process monotonic clock. The Main read checks the same durable anchor.
        const expiry = current.control.deadlineUnixNano;
        const elapsed = process.hrtime.bigint() - current.clock.admittedMonotonicNano;
        const wall = BigInt(Date.now()) * 1_000_000n;
        if (
          acknowledged.remainingMs <= 0 ||
          current.state !== 'intent' ||
          !isDeepStrictEqual(current.clock, acknowledged.clock) ||
          expiry === null ||
          expiry !== acknowledged.control.deadlineUnixNano ||
          elapsed < 0n ||
          wall < current.clock.admittedUnixNano ||
          wall >= expiry ||
          current.clock.admittedUnixNano + elapsed >= expiry ||
          Date.now() >= deadlineUnixMs
        )
          throw new Error('NanoHost fixed-effect original native allowance is unavailable.');
      };
    };
    let fingerprint: string | undefined;
    let consumption: Promise<void> | undefined;
    let consumeIntent: ExecutionJournalIntent | undefined;
    const checkDeleteResult = (value: Readonly<Record<string, unknown>>) => {
      if (
        requireMatchingDeletion &&
        operation === 'sandbox.delete' &&
        (value.sandboxId !== input.sandboxId ||
          value.incarnationId !== request.input.incarnationId ||
          value.originPhysicalEpoch !== originPhysicalEpoch ||
          value.observingPhysicalEpoch !== originPhysicalEpoch ||
          value.proofKind !== 'exact' ||
          value.state !== 'deleted')
      )
        throw new Error('NanoHost cleanup result contradicts its original delete command.');
    };
    const consumeResult = async (value: Readonly<Record<string, unknown>>) => {
      if (preparedCreate) {
        const outcome = CreateReceiptOutcomeSchema.safeParse(
          value.state === 'created'
            ? { kind: 'created', outcomeDigest: value.outcomeDigest }
            : {
                kind: 'effect_failed',
                outcomeDigest: value.outcomeDigest,
                storageEvidence: value.storageEvidence,
              }
        );
        const currentPhysicalEpoch = value.receiptPhysicalEpoch;
        if (!outcome.success || typeof currentPhysicalEpoch !== 'string')
          throw new Error('NanoHost Create receipt is invalid.');
        const target = this.readNanoHost((native) =>
          getNanoHostRuntimeTarget(native, identity.runtimeTargetId)
        );
        if (!target?.ready || target.physicalEpoch !== currentPhysicalEpoch)
          throw new Error('NanoHost Create receipt Epoch authority changed.');
        const readNative = <Value>(read: (sqlite: CoreDb['sqlite']) => Value) =>
          this.readNanoHost(({ sqlite }) => read(sqlite));
        const current = requireSchedulerExecutionAttempt(this.coreDb, attemptId);
        const subject = await readCreateReceiptSubjectAsync(
          this.coreDb,
          current,
          readNative,
          target
        );
        if (!subject || subject.create.requestId !== request.requestId)
          throw new Error('NanoHost Create receipt lost its original outbox.');
        fingerprint = outcome.data.outcomeDigest;
        const attachment =
          currentPhysicalEpoch === originPhysicalEpoch &&
          outcome.data.kind === 'created' &&
          current.phase === 'open'
            ? preparedCreate.attachment()
            : undefined;
        consumption ??= settleCreateReceipt({
          coreDb: this.coreDb,
          attemptId,
          subject,
          outcome: outcome.data,
          currentPhysicalEpoch,
          readNative,
          ...(attachment ? { attachment } : {}),
          transition: this.storageTransitionWriter(),
          ...(this.sharedStore ? { store: this.sharedStore } : {}),
        }).catch((error) => {
          consumption = undefined;
          throw error;
        });
        await consumption;
        return;
      }
      if (value.failureCode !== 'effect_failed') checkDeleteResult(value);
      const actual = nanoHostFixedEffectResultDigest(operation, value);
      // The transport has admitted the candidate bytes and digest before this local outcome ACK.
      let candidateDigest: string | undefined;
      if (operation === 'workspace.collect' && value.outcome === 'candidate') {
        if (typeof value.sha256 !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(value.sha256))
          throw new Error('Workspace collection candidate digest is invalid.');
        candidateDigest = value.sha256;
      }
      const outputRefs = [actual, ...(candidateDigest === undefined ? [] : [candidateDigest])];
      if (fingerprint !== undefined && fingerprint !== actual)
        throw new Error('NanoHost fixed-effect result replay conflicts with its original receipt.');
      fingerprint = actual;
      consumption ??= (async () => {
        const refused =
          value.failureCode === 'effect_failed' ||
          (operation === 'bridge.open' && value.accepted === false) ||
          (operation === 'file.export' && value.reasonCode === 'binding_conflict');
        const outcome = refused ? 'failed' : 'completed';
        if (!workspaceScope) {
          if (operation === 'sandbox.delete') {
            this.idleCleanup.onCommit();
            return;
          }
          await this.settleIdleCleanupJournal(journal, outcome, actual, candidateDigest);
          return;
        }
        consumeIntent ??= this.harnessConsumptionIntent(journal, actual);
        const consume = consumeIntent;
        // Stable within the existing pending operation; no second receipt queue or effect retry.
        const prior = await reader.readInvocation(ref);
        if (prior.state === 'intent') {
          await endWorkerTurnJournalStep(
            store,
            workspaceScope,
            journal,
            outcome,
            outputRefs,
            consume
          );
        } else if (prior.state === 'unknown' && prior.control.outputRefs.length === 0) {
          await store.writeWorkspaceExecutionJournalIntent(workspaceScope.workspaceId, consume);
        } else if (
          prior.state !== outcome ||
          !isDeepStrictEqual(prior.control.outputRefs, outputRefs)
        ) {
          throw new Error('NanoHost fixed-effect native outcome conflicts.');
        }
        const consumed = await reader.readInvocation({
          execution: consume.execution.ref,
          stepId: consume.stepId,
        });
        if (consumed.state === 'intent')
          await endWorkerTurnJournalStep(store, workspaceScope, consume, 'completed', [actual]);
        else if (
          consumed.state !== 'completed' ||
          !isDeepStrictEqual(consumed.control.outputRefs, [actual])
        )
          throw new Error('NanoHost fixed-effect consumption conflicts.');
      })().catch((error) => {
        consumption = undefined;
        throw error;
      });
      await consumption;
    };
    let result: Record<string, unknown>;
    try {
      const assertBeforeEnqueue = await beforeDelivery();
      assertBeforeEnqueue();
      let carriage = request.input;
      if (operation === 'bridge.close') {
        const resident = cleanupTarget;
        const storage =
          resident &&
          this.readNanoHost((owner) =>
            getWorkerStorageBindingForSandbox(owner, {
              sandboxBindingRef: resident.sandboxBindingRef,
            })
          );
        if (!storage)
          throw new NanoHostEffectNotEnqueuedError(
            operation,
            request.requestId!,
            'NanoHost bridge close has no original attachment.'
          );
        // An incarnation owns exactly one attachment generation. Read it from the original
        // resident so late cleanup cannot address a successor through the storage ref.
        carriage = { ...carriage, attachmentGeneration: storage.attachmentGeneration };
        // S6 / B06 / D03 / D27: Turn cleanup registers bridge-close obligation on bridge.close
        // without prematurely inventing idleDeleteReceiptRequired before sandbox.delete admission.
        if (!workspaceScope && this.sessionDispatch?.objectExchange) {
          const incarnationId = nanoHostIncarnationIdFromBackendSessionId(
            identity.backendSessionId
          );
          const existing = this.sessionDispatch.objectExchange.readDesiredObjectAsync
            ? await this.sessionDispatch.objectExchange.readDesiredObjectAsync(
                identity.runtimeTargetId,
                incarnationId
              )
            : this.sessionDispatch.objectExchange.readDesiredObject(
                identity.runtimeTargetId,
                incarnationId
              );
          if (existing?.kind === 'sandbox' && existing.want !== 'forget') {
            await this.sessionDispatch.objectExchange.advanceDesiredWant(
              identity.runtimeTargetId,
              incarnationId,
              'absent',
              {
                stopMode: 'idle',
                bridgeCloseObligationRegistered: true,
                deleteObligationRegistered: true,
              }
            );
          }
        }
      }
      result =
        operation === 'image.acquire' ||
        operation === 'image.build' ||
        operation === 'image.inspect'
          ? requireNanoHostResultObject(
              await executeTurnImageObject(
                this.sessionDispatch.objectExchange,
                operation,
                request.requestId,
                carriage,
                {
                  targetId: identity.runtimeTargetId,
                  authorize: async () => {
                    const check = await beforeDelivery();
                    check();
                  },
                  signal: effectSignal,
                }
              )
            )
          : isTurnSandboxObjectOperation(operation)
            ? requireNanoHostResultObject(
                await executeTurnSandboxObject(this.sessionDispatch.objectExchange, operation, {
                  identity,
                  attemptId,
                  originPhysicalEpoch,
                  requestId: request.requestId,
                  carriage,
                  ...(preparedCreate?.createBinding
                    ? { createBinding: preparedCreate.createBinding }
                    : {}),
                  ...(!workspaceScope && operation === 'sandbox.delete'
                    ? { idleDeleteReceiptRequired: true as const }
                    : {}),
                  ...(cleanupCarriage ? { cleanupCarriage } : {}),
                  authorize: async () => {
                    const check = await beforeDelivery();
                    check();
                  },
                  consumeResult,
                  signal: effectSignal,
                })
              )
            : isTurnTransferObjectOperation(operation)
              ? requireNanoHostResultObject(
                  await executeTurnTransferObject(this.sessionDispatch.objectExchange, operation, {
                    identity,
                    attemptId,
                    requestId: request.requestId,
                    carriage,
                    beforeDelivery,
                    consumeResult,
                    deliveryDeadlineUnixMs: Math.min(
                      deadlineUnixMs,
                      grantDeadlineUnixMs ?? Infinity
                    ),
                    signal: effectSignal,
                  })
                )
              : (() => {
                  throw new NanoHostEffectNotEnqueuedError(
                    operation,
                    request.requestId,
                    `Unsupported NanoHost Turn operation ${operation}.`
                  );
                })();
      // Explicit physical peers can return directly; the production dispatcher awaits this same consumer before ACK.
      await consumeResult(result);
      checkDeleteResult(result);
    } catch (error) {
      const notEnqueued =
        error instanceof NanoHostEffectNotEnqueuedError &&
        error.operation === operation &&
        error.requestId === request.requestId;
      if (!notEnqueued && cleanupTarget) {
        await fenceNanoHostSandboxRuntime(this.harnessWriter(), {
          sandboxBindingRef: cleanupTarget.sandboxBindingRef,
          timestamp: new Date().toISOString(),
        });
      }
      // Only the dispatch owner's correlated pre-enqueue refusal proves this operation absent.
      // Earlier effects still require the ordinary cleanup fence; arbitrary failures stay unknown.
      if (fingerprint === undefined) {
        const prior = await reader.readInvocation(ref);
        if (prior.state === 'intent') {
          if (workspaceScope)
            await endWorkerTurnJournalStep(
              store,
              workspaceScope,
              journal,
              notEnqueued ? 'failed' : 'unknown'
            );
          else await this.settleIdleCleanupJournal(journal, notEnqueued ? 'failed' : 'unknown');
        }
      }
      if (recorded && notEnqueued)
        await acceptSchedulerExecutionObservation(this.coreDb, {
          ...schedulerExecutionCorrelation(recorded),
          disposition: 'not_accepted',
          execution: 'unknown',
          fenceRef: null,
          outcomeRef: null,
        });
      throw error;
    }
    if (cleanupTarget && operation === 'sandbox.delete' && result.state === 'deleted')
      this.markProvedSandboxDeletion(cleanupTarget.sandboxBindingRef, originPhysicalEpoch);
    if (cleanupTarget)
      await drainNanoHostSandboxAdmission(this.harnessWriter(), {
        sandboxBindingRef: cleanupTarget.sandboxBindingRef,
        originPhysicalEpoch,
      });
    if (recorded && !preparedCreate)
      await acceptSchedulerExecutionObservation(this.coreDb, {
        ...schedulerExecutionCorrelation(recorded),
        disposition: 'accepted',
        execution: 'pending',
        fenceRef: null,
        outcomeRef: null,
      });
    return result;
  }

  /** Restores only original cleanup result consumers; retained completion never authorizes contact. */
  private createCleanupRecoveryResult(
    identity: WorkerGovernanceBackendSessionIdentity,
    originPhysicalEpoch: string
  ) {
    if (!this.sessionDispatch?.objectExchange) {
      return null;
    }
    requireStoredNanoHostPhysicalEpoch(originPhysicalEpoch);
    const attemptId = this.requireAttemptId(identity.packageSnapshotId);
    const cleanupInput = {
      attemptId: attemptId,
      sandboxId: nanoHostIncarnationIdFromBackendSessionId(identity.backendSessionId),
    };
    if (requireSchedulerExecutionAttempt(this.coreDb, attemptId).phase === 'closed') return null;
    const deleteOp = 'sandbox.delete' as const;
    const request = createNanoHostMemberEffectRequest(
      identity,
      attemptId,
      deleteOp,
      cleanupInput,
      () =>
        this.readNanoHost((native) =>
          readNanoHostCreatorForMember(native, identity.backendSessionId, attemptId)
        )
    );
    return recoverTurnSandboxCleanup(this.sessionDispatch.objectExchange, {
      identity,
      operation: deleteOp,
      originPhysicalEpoch,
      deleteRequestId: request.requestId,
    });
  }

  /** Reads the Sandbox of this exact backend incarnation; another binding cannot select its cleanup. */
  private findDurableSandboxBinding(identity: WorkerGovernanceBackendSessionIdentity): {
    readonly cleanupState: string;
    readonly drainState: string;
    readonly healthState: string;
    readonly lifecycleState: string;
    readonly originPhysicalEpoch: string;
    readonly runtimeTargetId: string;
    readonly sandboxBindingRef: string;
    readonly sandboxCompatibilityKey: string;
    readonly sandboxRuntimeId: string;
    readonly updatedAt: string;
  } | null {
    const incarnation = nanoHostIncarnationIdFromBackendSessionId(identity.backendSessionId);
    const { anchor, durableSandbox } = this.readNanoHost((owner) => ({
      anchor: getWorkerBackendSessionByPackage(owner, identity.packageSnapshotId),
      durableSandbox: owner.sqlite
        .prepare(
          `SELECT s.sandbox_binding_ref AS sandboxBindingRef,
                s.sandbox_runtime_id AS sandboxRuntimeId,
                s.sandbox_compatibility_key AS sandboxCompatibilityKey,
                s.runtime_target_id AS runtimeTargetId,
                t.deployment_id AS deploymentId,
                s.lifecycle_state AS lifecycleState,
                s.health_state AS healthState,
                s.drain_state AS drainState,
                s.cleanup_state AS cleanupState,
                s.origin_physical_epoch AS originPhysicalEpoch,
                s.updated_at AS updatedAt
         FROM sandbox_runtime_records s
         LEFT JOIN nanohost_runtime_targets t ON t.target_id = s.runtime_target_id
         WHERE s.sandbox_runtime_id = ?`
        )
        .get(incarnation) as
        | {
            readonly cleanupState: string;
            readonly deploymentId: string | null;
            readonly drainState: string;
            readonly healthState: string;
            readonly lifecycleState: string;
            readonly originPhysicalEpoch: string;
            readonly runtimeTargetId: string;
            readonly sandboxBindingRef: string;
            readonly sandboxCompatibilityKey: string;
            readonly sandboxRuntimeId: string;
            readonly updatedAt: string;
          }
        | undefined,
    }));
    if (
      (anchor && !this.matchesDurableBackendSessionIdentity(anchor, identity)) ||
      (durableSandbox &&
        (durableSandbox.runtimeTargetId !== identity.runtimeTargetId ||
          durableSandbox.deploymentId !== identity.deploymentId ||
          (anchor &&
            (durableSandbox.sandboxBindingRef !== anchor.sandboxBindingRef ||
              durableSandbox.originPhysicalEpoch !== anchor.originPhysicalEpoch))))
    ) {
      throw new Error('NanoHost cleanup lineage does not match the requested runtime owner.');
    }
    if (!durableSandbox) return null;
    requireStoredNanoHostPhysicalEpoch(durableSandbox.originPhysicalEpoch);
    return durableSandbox;
  }

  /** Finds one exact failed cleanup whose Sandbox projection was never durably created. */
  private findDurableBackendCleanupFailure(
    identity: WorkerGovernanceBackendSessionIdentity
  ): WorkerBackendSessionRecord | null {
    const session = this.findDurableBackendSession(identity);
    return session?.state === 'cleanup-failed' ? session : null;
  }

  /** Reads one exact durable backend anchor without choosing its cleanup target. */
  private findDurableBackendSession(
    identity: WorkerGovernanceBackendSessionIdentity
  ): WorkerBackendSessionRecord | null {
    const session = this.readNanoHost((owner) =>
      getWorkerBackendSession(owner, this.requireAttemptId(identity.packageSnapshotId))
    );
    if (!session) {
      return null;
    }
    if (!this.matchesDurableBackendSessionIdentity(session, identity))
      throw new Error('NanoHost cleanup does not match the requested backend lineage.');
    return session;
  }

  /** Compares only the complete identity, not mutable metadata on a retained anchor argument. */
  private matchesDurableBackendSessionIdentity(
    anchor: WorkerBackendSessionRecord,
    identity: WorkerGovernanceBackendSessionIdentity
  ): boolean {
    return (
      anchor.launchId === identity.launchId &&
      anchor.backendKind === identity.backendKind &&
      anchor.backendSessionId === identity.backendSessionId &&
      anchor.deploymentId === identity.deploymentId &&
      anchor.packageSnapshotId === identity.packageSnapshotId &&
      anchor.runtimeTargetId === identity.runtimeTargetId &&
      anchor.stagingDirectoryRef === identity.stagingDirectoryRef &&
      anchor.transientProviderInstanceId === identity.transientProviderInstanceId
    );
  }

  /** Selects the immutable origin of the Sandbox being cleaned, or its pre-Sandbox anchor. */
  private requireCleanupOriginPhysicalEpoch(
    identity: WorkerGovernanceBackendSessionIdentity,
    sandboxOriginPhysicalEpoch?: string
  ): string {
    if (sandboxOriginPhysicalEpoch !== undefined) {
      return requireStoredNanoHostPhysicalEpoch(sandboxOriginPhysicalEpoch);
    }
    const backendSession = this.findDurableBackendSession(identity);
    if (!backendSession) {
      throw new Error('NanoHost cleanup physical Epoch anchor is unavailable.');
    }
    return requireStoredNanoHostPhysicalEpoch(backendSession.originPhysicalEpoch);
  }

  /** Reads one exact current authenticated physical Epoch. */
  private requireCurrentPhysicalEpoch(runtimeTargetId: string): string {
    const physicalEpoch = this.readCurrentPhysicalEpoch(runtimeTargetId);
    if (!physicalEpoch) {
      throw new NanoHostPhysicalAuthorityUnavailableError();
    }
    return physicalEpoch;
  }

  /** Resolves a durable restore origin without treating it as current effect authority. */
  private resolveRestorationPhysicalEpoch(
    runtimeTargetId: string,
    durableOriginPhysicalEpoch?: string
  ): string {
    if (durableOriginPhysicalEpoch === undefined) {
      return this.requireCurrentPhysicalEpoch(runtimeTargetId);
    }
    const durableOrigin = requireStoredNanoHostPhysicalEpoch(durableOriginPhysicalEpoch);
    const currentPhysicalEpoch = this.readCurrentPhysicalEpoch(runtimeTargetId);
    if (currentPhysicalEpoch !== null && currentPhysicalEpoch !== durableOrigin) {
      throw new Error('NanoHost restart backend belongs to a different physical Epoch.');
    }
    return durableOrigin;
  }

  /** Reads current authenticated Epoch authority without changing admission state. */
  private readCurrentPhysicalEpoch(runtimeTargetId: string): string | null {
    return this.readIdleSandboxTarget(runtimeTargetId)?.physicalEpoch ?? null;
  }

  /** Requires one backend attempt's immutable origin to remain current. */
  private requireCurrentBackendPhysicalEpoch(
    identity: WorkerGovernanceBackendSessionIdentity,
    expectedOrigin?: string
  ): string {
    const session = this.readNanoHost((owner) =>
      getWorkerBackendSession(owner, this.requireAttemptId(identity.packageSnapshotId))
    );
    if (!session || session.packageSnapshotId !== identity.packageSnapshotId) {
      throw new Error('NanoHost backend physical Epoch anchor is unavailable.');
    }
    const current = this.requireCurrentPhysicalEpoch(identity.runtimeTargetId);
    if (
      session.originPhysicalEpoch !== current ||
      (expectedOrigin !== undefined && session.originPhysicalEpoch !== expectedOrigin)
    ) {
      throw new Error('NanoHost backend physical Epoch changed during materialization.');
    }
    return session.originPhysicalEpoch;
  }

  /** Reads the exact execution attempt that owns one immutable package snapshot. */
  private requireAttemptId(packageSnapshotId: string): string {
    const row = this.coreDb.sqlite
      .prepare(
        `SELECT attempt_id AS attemptId
         FROM scheduler_execution_attempts
         WHERE input_ref = ?
         ORDER BY created_at DESC, attempt_id DESC
         LIMIT 1`
      )
      .get(packageSnapshotId) as { readonly attemptId: string } | undefined;
    if (!row) {
      throw new Error('NanoHost effect lineage has no durable execution attempt.');
    }
    return row.attemptId;
  }

  /** Reads the live backend session retained after successful materialization. */
  private requireSession(packageSnapshotId: string) {
    const session = this.sessions.get(packageSnapshotId);
    if (!session) {
      throw new Error('NanoHost materialized session is unavailable.');
    }
    return session;
  }

  /** Projects an already-validated original backend identity without reminting package-derived names. */
  private durableBackendSessionIdentity(
    anchor: WorkerBackendSessionRecord
  ): WorkerGovernanceBackendSessionIdentity {
    return {
      launchId: anchor.launchId,
      backendKind: 'openshell',
      backendSessionId: anchor.backendSessionId,
      deploymentId: anchor.deploymentId,
      packageSnapshotId: anchor.packageSnapshotId,
      runtimeTargetId: anchor.runtimeTargetId,
      stagingDirectoryRef: anchor.stagingDirectoryRef,
      transientProviderInstanceId: anchor.transientProviderInstanceId,
    };
  }

  /** Validates original admitted keys against verified retained JSON and exact package, lease and binding provenance. */
  private requireDurableHarnessHandleProvenance(
    environmentPackage: AgentEnvironmentPackage,
    attemptId: string,
    historical?: AgentEnvironmentPackageSnapshotReadRecord
  ) {
    const anchor = this.readNanoHost((native) => getWorkerBackendSession(native, attemptId));
    const workspaceDb = historical
      ? null
      : openAdmittedWorkspaceReadDb(this.coreDb.dataRoot, environmentPackage.scope.workspaceId);
    const durableReservation = this.readNanoHost(({ sqlite }) =>
      readParticipantRunReservation(sqlite, attemptId)
    );
    let retainedSnapshot: AgentEnvironmentPackage;
    let normalizedSnapshot: AgentEnvironmentPackage;
    let restoredNativeResume: WorkerGovernanceNativeResume | null = null;
    try {
      const record =
        historical ??
        requireAgentEnvironmentPackageSnapshot(
          workspaceDb!,
          environmentPackage.scope.workspaceId,
          environmentPackage.snapshotId
        );
      retainedSnapshot = record.retainedSnapshot;
      normalizedSnapshot = record.snapshot;
      if (durableReservation && workspaceDb) {
        restoredNativeResume = reconstructDurableHarnessSessionSelection(
          workspaceDb,
          durableReservation
        ).resume;
      }
    } finally {
      workspaceDb?.sqlite.close();
    }
    const attachment = this.readNanoHost(({ sqlite }) =>
      drizzle(sqlite).get(sql`SELECT b.harness_handle_id AS harnessHandleId,
              b.binding_compatibility_key AS bindingCompatibilityKey,
              b.workspace_id AS workspaceId, b.thread_id AS threadId,
              b.native_handle_state AS nativeHandleState, b.native_handle_digest AS nativeHandleDigest,
              h.harness_instance_id AS harnessInstanceId, h.harness_binding_ref AS harnessBindingRef,
              h.harness_compatibility_key AS harnessCompatibilityKey,
              s.sandbox_compatibility_key AS sandboxCompatibilityKey,
              s.sandbox_runtime_id AS sandboxRuntimeId,
              s.sandbox_binding_ref AS sandboxBindingRef, s.runtime_target_id AS runtimeTargetId,
              s.origin_physical_epoch AS originPhysicalEpoch,
              t.deployment_id AS deploymentId
       FROM harness_handles b
       JOIN harness_instance_records h ON h.harness_instance_id = b.harness_instance_id
       JOIN sandbox_runtime_records s ON s.sandbox_runtime_id = h.sandbox_runtime_id
       JOIN nanohost_runtime_targets t ON t.target_id = s.runtime_target_id
       WHERE b.launch_id = ${environmentPackage.scope.launchId}`)
    ) as
      | {
          harnessHandleId: string;
          bindingCompatibilityKey: string;
          workspaceId: string;
          threadId: string;
          nativeHandleState: string;
          nativeHandleDigest: string | null;
          harnessInstanceId: string;
          harnessBindingRef: string;
          harnessCompatibilityKey: string;
          sandboxCompatibilityKey: string;
          sandboxRuntimeId: string;
          sandboxBindingRef: string;
          runtimeTargetId: string;
          originPhysicalEpoch: string;
          deploymentId: string;
        }
      | undefined;
    const scope = environmentPackage.scope;
    const lease = this.coreDb.sqlite
      .prepare(
        `SELECT workspace_id AS workspaceId, thread_id AS threadId, turn_id AS turnId,
              launch_id AS launchId, input_ref AS inputRef,
              binding_ref AS bindingRef
       FROM scheduler_execution_attempts WHERE attempt_id = ?`
      )
      .get(attemptId) as
      | {
          workspaceId: string;
          threadId: string;
          turnId: string;
          launchId: string;
          inputRef: string;
          bindingRef: string;
        }
      | undefined;
    const admission = lease
      ? requireSchedulerExecutionAttemptAdmissionContext(this.coreDb, attemptId)
      : undefined;
    // First refusal wins in source order; only fixed predicate names enter App diagnostics.
    const reject: (failedCheck: WorkerNativeProofValidationError['failedCheck']) => never = (
      failedCheck
    ) => {
      throw new WorkerNativeProofValidationError(failedCheck, {
        proofLaunchId: scope.launchId,
        packageSnapshotId: environmentPackage.snapshotId,
        attemptId: attemptId,
        originPhysicalEpoch:
          anchor && isEntityId('hepoch', anchor.originPhysicalEpoch)
            ? anchor.originPhysicalEpoch
            : null,
        attachmentPhysicalEpoch:
          attachment && isEntityId('hepoch', attachment.originPhysicalEpoch)
            ? attachment.originPhysicalEpoch
            : null,
      });
    };
    if (!anchor) reject('package-binding-lineage/anchor-missing');
    if (!attachment) reject('package-binding-lineage/attachment-missing');
    if (!lease) reject('package-binding-lineage/lease-missing');
    if (!admission) reject('package-binding-lineage/admission-missing');
    if (!isDeepStrictEqual(environmentPackage, normalizedSnapshot))
      reject('package-binding-lineage/normalized-package');
    if (attachment.harnessCompatibilityKey !== nanoHostHarnessCompatibilityKey(retainedSnapshot))
      reject('package-binding-lineage/harness-key');
    if (attachment.bindingCompatibilityKey !== nanoHostBindingCompatibilityKey(retainedSnapshot))
      reject('package-binding-lineage/binding-compatibility-key');
    if (attachment.sandboxCompatibilityKey !== nanoHostSandboxCompatibilityKey(retainedSnapshot))
      reject('package-binding-lineage/sandbox-key');
    if (!isDeepStrictEqual(scope.triggerActor, admission.triggerActor))
      reject('package-binding-lineage/actor');
    if (scope.requestId !== admission.requestId) reject('package-binding-lineage/request');
    if (this.requireAttemptId(environmentPackage.snapshotId) !== attemptId)
      reject('package-binding-lineage/snapshot-lease');
    if (anchor.workspaceId !== scope.workspaceId)
      reject('package-binding-lineage/anchor-workspace');
    if (anchor.threadId !== scope.threadId) reject('package-binding-lineage/anchor-thread');
    if (anchor.turnId !== scope.turnId) reject('package-binding-lineage/anchor-turn');
    if (anchor.launchId !== scope.launchId) reject('package-binding-lineage/anchor-launch');
    if (anchor.packageSnapshotId !== environmentPackage.snapshotId)
      reject('package-binding-lineage/anchor-snapshot');
    if (lease.workspaceId !== scope.workspaceId) reject('package-binding-lineage/lease-workspace');
    if (lease.threadId !== scope.threadId) reject('package-binding-lineage/lease-thread');
    if (lease.turnId !== scope.turnId) reject('package-binding-lineage/lease-turn');
    if (lease.launchId !== scope.launchId) reject('package-binding-lineage/lease-launch');
    if (lease.inputRef !== environmentPackage.snapshotId)
      reject('package-binding-lineage/lease-snapshot');
    if (lease.bindingRef !== anchor.sandboxBindingRef)
      reject('package-binding-lineage/lease-sandbox-binding');
    if (attachment.workspaceId !== scope.workspaceId)
      reject('package-binding-lineage/attachment-workspace');
    if (attachment.threadId !== scope.threadId) reject('package-binding-lineage/attachment-thread');
    if (attachment.runtimeTargetId !== anchor.runtimeTargetId)
      reject('package-binding-lineage/attachment-target');
    if (attachment.deploymentId !== anchor.deploymentId)
      reject('package-binding-lineage/attachment-deployment');
    if (attachment.originPhysicalEpoch !== anchor.originPhysicalEpoch)
      reject('package-binding-lineage/attachment-epoch');
    if (anchor.backendKind !== 'openshell') reject('package-binding-lineage/backend-kind');
    if (!sessionMatchesRuntimeImage(anchor, environmentPackage.runtime.image))
      reject('package-binding-lineage/backend-image');
    if (
      nanoHostIncarnationIdFromBackendSessionId(anchor.backendSessionId) !==
      attachment.sandboxRuntimeId
    )
      reject('package-binding-lineage/backend-session');
    if (
      anchor.stagingDirectoryRef !==
      `server/runtime/worker-backend-sessions/${environmentPackage.snapshotId}`
    )
      reject('package-binding-lineage/staging-directory');
    if (anchor.transientProviderInstanceId !== null)
      reject('package-binding-lineage/transient-provider');
    return { ...attachment, anchor, restoredNativeResume };
  }

  /** Opens exact retained authority read-only for cleanup, without migration or executable scope admission. */
  private openRetiringWorkspaceDb(workspaceId: string) {
    const scope = nativeProductMetadataScope(this.coreDb.dataRoot, {
      kind: 'workspace',
      workspaceId,
    });
    const reader = openControlStoreProductReadHandle(scope.path, scope.owner);
    return bindWorkspaceSqlite(reader.sqlite, this.coreDb.dataRoot, workspaceId);
  }

  /** Registry state is a separate Core observation from the NanoHost retirement anchor. */
  private readRetiringWorkspaceStatus(workspaceId: string): string | undefined {
    return this.coreDb.sqlite
      .prepare('SELECT status FROM workspace_registry WHERE workspace_id = ?')
      .pluck()
      .get(workspaceId) as string | undefined;
  }

  /** Finds continuation evidence inside the exact resident; pre-effect attempts cannot replace it. */
  private readNativeProofAnchor(
    inspection: NanoHostHarnessContinuityInspection,
    retirement?: Pick<NanoHostIdleSandboxEviction, 'sandboxBindingRef' | 'originPhysicalEpoch'>
  ) {
    return this.readNanoHost(({ sqlite }) => {
      const anchors = drizzle(sqlite).all<
        Pick<
          WorkerBackendSessionRecord,
          | 'attemptId'
          | 'workspaceId'
          | 'threadId'
          | 'turnId'
          | 'packageSnapshotId'
          | 'sandboxBindingRef'
          | 'runtimeTargetId'
          | 'originPhysicalEpoch'
        > & { schemaVersion: unknown }
      >(sql`SELECT a.schema_version AS schemaVersion, a.attempt_id AS attemptId,
          a.workspace_id AS workspaceId, a.thread_id AS threadId,
          a.turn_id AS turnId, a.package_snapshot_id AS packageSnapshotId,
          a.sandbox_binding_ref AS sandboxBindingRef, a.runtime_target_id AS runtimeTargetId,
          a.origin_physical_epoch AS originPhysicalEpoch FROM participant_launches p
          JOIN worker_backend_sessions a ON a.attempt_id=p.run_occurrence_id AND a.attempt_id=p.attempt_id AND a.workspace_id=p.workspace_id AND a.thread_id=p.thread_id AND a.turn_id=p.turn_id AND a.launch_id=p.launch_id
          JOIN sandbox_runtime_records s ON s.sandbox_runtime_id=p.sandbox_incarnation AND s.sandbox_binding_ref=a.sandbox_binding_ref
          AND s.runtime_target_id=a.runtime_target_id AND s.origin_physical_epoch=a.origin_physical_epoch
          WHERE p.harness_handle_id=${inspection.harnessHandleId} AND p.harness_instance_id=${inspection.harnessInstanceId}
          AND p.launch_id=${inspection.launchId} AND p.state IN ('claimed','closing')
          LIMIT 2`);
      const anchor = anchors[0];
      if (
        !anchor ||
        anchors.length !== 1 ||
        (retirement &&
          (anchor.sandboxBindingRef !== retirement.sandboxBindingRef ||
            anchor.originPhysicalEpoch !== retirement.originPhysicalEpoch))
      )
        return;
      return readRetainedV1(anchor, () => anchor);
    });
  }

  /** Reads the immutable prior package and lease; retirement selects only a read-only historical owner. */
  private async readDurableHarnessHandle(
    inspection: NanoHostHarnessContinuityInspection,
    retirement?: Pick<
      NanoHostIdleSandboxEviction,
      'originPhysicalEpoch' | 'priorEpoch' | 'sandboxBindingRef'
    >
  ): Promise<{
    environmentPackage: AgentEnvironmentPackage;
    attemptId: string;
    historical: AgentEnvironmentPackageSnapshotReadRecord;
    ownerAdmitted: boolean;
  }> {
    const latest = this.readNativeProofAnchor(inspection, retirement);
    if (!latest) throw new Error('Workspace release collection lineage is unavailable.');
    const workspaceStatus = this.readRetiringWorkspaceStatus(latest.workspaceId);
    if (workspaceStatus === 'deleted') {
      throw new WorkerNativeProofValidationError('package-binding-lineage/workspace-deleted');
    }
    // Inspection must preserve a missing Workspace rather than recreate canonical storage.
    let workspaceRootRef: { readonly workspaceId: string; readonly databasePath: string };
    if (retirement) {
      const workspaceDb = this.openRetiringWorkspaceDb(latest.workspaceId);
      try {
        workspaceRootRef = {
          workspaceId: workspaceDb.workspaceId,
          databasePath: workspaceDb.sqlite.name,
        };
      } finally {
        workspaceDb.sqlite.close();
      }
    } else {
      const workspaceDb = borrowAdmittedWorkspaceReadDb(this.coreDb.dataRoot, latest.workspaceId);
      workspaceRootRef = {
        workspaceId: workspaceDb.workspaceId,
        databasePath: workspaceDb.sqlite.name,
      };
    }
    const historical = await findNamedAgentEnvironmentPackageSnapshotAsync(
      workspaceRootRef,
      latest.workspaceId,
      inspection.launchId,
      latest.packageSnapshotId
    );
    if (!historical) {
      throw new Error(`Agent environment package snapshot not found: ${latest.packageSnapshotId}`);
    }
    const ownerAdmitted =
      workspaceStatus === 'active' &&
      isScopeAdmitted(this.coreDb.dataRoot, 'workspace', latest.workspaceId);
    return {
      environmentPackage: historical.snapshot,
      attemptId: latest.attemptId,
      historical,
      ownerAdmitted,
    };
  }

  /** Restores a temporary Turn handle only for collection and local close. */
  private async restoreDurableHarnessHandle(
    inspection: NanoHostHarnessContinuityInspection
  ): Promise<NanoHostBackendTurnSession> {
    const { environmentPackage, attemptId, historical } =
      await this.readDurableHarnessHandle(inspection);
    this.restoreSession(environmentPackage, attemptId, historical);
    return this.requireSession(environmentPackage.snapshotId);
  }

  /** Recognizes completed handoff from existing authorities without admitting the historical package. */
  private hasRecordedRetiringProof(
    inspection: NanoHostHarnessContinuityInspection,
    retirement: Pick<NanoHostIdleSandboxEviction, 'originPhysicalEpoch' | 'sandboxBindingRef'>,
    workSlotRef?: string
  ): boolean {
    if (!inspection.nativeHandleDigest) return false;
    const latest = this.readNativeProofAnchor(inspection, retirement);
    if (!latest) return false;
    let report: ReturnType<typeof readThreadResumeProof>;
    if (this.readRetiringWorkspaceStatus(latest.workspaceId) === 'active') {
      const db = borrowWorkspaceReadDb(this.coreDb.dataRoot, latest.workspaceId);
      report = readThreadResumeProof(db.sqlite, latest.workspaceId, latest.threadId);
    } else {
      const db = this.openRetiringWorkspaceDb(latest.workspaceId);
      try {
        report = readThreadResumeProof(db.sqlite, latest.workspaceId, latest.threadId);
      } finally {
        db.sqlite.close();
      }
    }
    if (
      !report ||
      report.launchId !== inspection.launchId ||
      report.nativeHandleDigest !== inspection.nativeHandleDigest ||
      (workSlotRef !== undefined && report.retainedStorage.workSlotRef !== workSlotRef)
    )
      return false;
    const session = { ...latest, retainedStorage: report.retainedStorage };
    const storage = this.readNanoHost((owner) =>
      getWorkerStorageBindingForSandbox(owner, {
        sandboxBindingRef: retirement.sandboxBindingRef,
      })
    );
    return (
      storage !== null &&
      storage.runtimeTargetId === latest.runtimeTargetId &&
      storage.storageRef === session.retainedStorage.storageRef &&
      (session.retainedStorage.attachmentGeneration === undefined ||
        storage.attachmentGeneration === session.retainedStorage.attachmentGeneration ||
        readReleasedSandboxRefusalPredecessor(
          this.coreDb,
          requireSchedulerExecutionAttempt(this.coreDb, latest.attemptId),
          latest.attemptId
        ) !== null) &&
      storage.workspaceId === session.workspaceId &&
      storage.contributors.some(
        (contributor) =>
          contributor.workSlotRef === session.retainedStorage!.workSlotRef &&
          contributor.threadId === session.threadId &&
          contributor.workspaceId === session.workspaceId
      )
    );
  }

  /** Recognizes exact accepted proof without recorder, Store or live-cache publication. */
  private async recognizeDurableHarnessHandleProof(
    inspection: NanoHostHarnessContinuityInspection,
    retirement?: Pick<
      NanoHostIdleSandboxEviction,
      'originPhysicalEpoch' | 'priorEpoch' | 'sandboxBindingRef'
    >
  ) {
    const digest = inspection.nativeHandleDigest;
    if (!digest) return;
    // Physical retirement is not executable admission. Keep the accepted historical proof and bytes.
    if (retirement?.priorEpoch && this.hasRecordedRetiringProof(inspection, retirement)) return;
    const { environmentPackage, attemptId, historical, ownerAdmitted } =
      await this.readDurableHarnessHandle(inspection, retirement);
    await yieldToMain();
    const attachment = this.requireDurableHarnessHandleProvenance(
      environmentPackage,
      attemptId,
      historical
    );
    const diagnostic = {
      proofLaunchId: environmentPackage.scope.launchId,
      packageSnapshotId: environmentPackage.snapshotId,
      attemptId: attemptId,
      originPhysicalEpoch: attachment.anchor.originPhysicalEpoch,
      attachmentPhysicalEpoch: attachment.originPhysicalEpoch,
    };
    if (
      attachment.harnessHandleId !== inspection.harnessHandleId ||
      attachment.harnessInstanceId !== inspection.harnessInstanceId ||
      attachment.harnessBindingRef !== inspection.harnessBindingRef ||
      attachment.harnessCompatibilityKey !== inspection.harnessCompatibilityKey ||
      attachment.nativeHandleState !== 'ready' ||
      attachment.nativeHandleDigest !== digest ||
      environmentPackage.scope.launchId !== inspection.launchId
    ) {
      throw new WorkerNativeProofValidationError('accepted-ready-binding', diagnostic);
    }
    // A fenced attachment still proves where accepted native bytes belong; only reuse needs attached state.
    const storage = this.readNanoHost((owner) =>
      getWorkerStorageBindingForSandbox(owner, {
        sandboxBindingRef: attachment.sandboxBindingRef,
      })
    );
    if (!storage || storage.runtimeTargetId !== attachment.runtimeTargetId) {
      throw new WorkerNativeProofValidationError('retained-storage-association', diagnostic);
    }
    const retainedStorage = {
      storageRef: storage.storageRef,
      workSlotRef: packageWorkerStorageWorkSlotRef(environmentPackage),
      attachmentGeneration: storage.attachmentGeneration,
    };
    // An unused BIND never reported a session. Verify the Thread's existing report instead of attributing it to that run.
    const recorded =
      (retirement ||
        this.readNanoHost(({ sqlite }) => drizzle(sqlite).get(releasedPreT1Bind(attemptId)))) &&
      this.hasRecordedRetiringProof(
        inspection,
        retirement ?? attachment,
        retainedStorage.workSlotRef
      );
    if (!ownerAdmitted && !recorded) {
      throw new WorkerNativeProofValidationError(
        'retiring-proof-handoff/lineage-conflict',
        diagnostic
      );
    }
    const live = [...this.sessions.values()].find(
      (session) => session.harnessHandleId === inspection.harnessHandleId
    );
    if (
      ownerAdmitted &&
      live &&
      (live.sharedHarness.sandbox.workerStorageBinding.storageRef !== retainedStorage.storageRef ||
        live.sharedHarness.sandbox.workerStorageBinding.attachmentGeneration !==
          retainedStorage.attachmentGeneration ||
        packageWorkerStorageWorkSlotRef(live.environmentPackage) !== retainedStorage.workSlotRef)
    )
      throw new WorkerNativeProofValidationError('live-storage-association', diagnostic);
    return { retainedStorage, recorded, ownerAdmitted, diagnostic, environmentPackage };
  }

  /** Publishes recognized accepted proof through its original admitted recorder and cache owner. */
  private async handoffDurableHarnessHandleProof(
    inspection: NanoHostHarnessContinuityInspection,
    record?: (
      digest: string,
      retainedStorage: { storageRef: string; workSlotRef: string; attachmentGeneration: number }
    ) => void | Promise<void>,
    retirement?: Pick<
      NanoHostIdleSandboxEviction,
      'originPhysicalEpoch' | 'priorEpoch' | 'sandboxBindingRef'
    >
  ): Promise<void> {
    const digest = inspection.nativeHandleDigest;
    if (!digest) return;
    // Physical retirement is not executable admission. Keep the accepted historical proof and bytes.
    if (retirement?.priorEpoch && this.hasRecordedRetiringProof(inspection, retirement)) return;
    const liveSession = [...this.sessions.values()].find(
      (session) => session.harnessHandleId === inspection.harnessHandleId
    );
    if (liveSession) liveSession.acceptedProofUnrecorded = true;
    const proof = await this.recognizeDurableHarnessHandleProof(inspection, retirement);
    if (!proof) {
      if (liveSession) liveSession.acceptedProofUnrecorded = false;
      return;
    }
    const { retainedStorage, recorded, ownerAdmitted, diagnostic } = proof;
    if (!ownerAdmitted) {
      if (liveSession) liveSession.acceptedProofUnrecorded = false;
      return;
    }
    const recorder =
      record ??
      liveSession?.recordNativeHandleDigest ??
      ((
        digest: string,
        retainedStorage: { storageRef: string; workSlotRef: string; attachmentGeneration: number }
      ) =>
        this.recordNativeHandleDigest(
          inspection.launchId,
          digest,
          retainedStorage,
          diagnostic.packageSnapshotId
        ));
    if (liveSession) {
      if (recorded) {
        liveSession.acceptedProofUnrecorded = false;
        return;
      }
      liveSession.recordNativeHandleDigest = recorder;
      // The durable result may precede the volatile cache handoff; record exactly the inspected proof.
      await this.recordAcceptedNativeHandleDigest(liveSession, digest);
      const cachedBinding = liveSession.sharedHarness.bindings.get(inspection.launchId);
      if (cachedBinding?.harnessHandleId === inspection.harnessHandleId) {
        cachedBinding.nativeHandleDigest = digest;
      }
    } else if (!recorded) {
      await recorder(digest, retainedStorage);
    }
  }

  /** Checks that collection and close still belong to the original drained same-Epoch resident. */
  private requireIdleSandboxCloseDrain(
    session: NanoHostBackendTurnSession,
    drain: IdleSandboxCloseDrain
  ): void {
    const sandbox = session.sharedHarness.sandbox;
    if (
      sandbox.sandboxBindingRef !== drain.sandboxBindingRef ||
      sandbox.originPhysicalEpoch !== drain.target.physicalEpoch ||
      sandbox.runtimeTargetId !== drain.target.targetId ||
      !isDeepStrictEqual(this.readIdleSandboxTarget(sandbox.runtimeTargetId), drain.target) ||
      !this.readNanoHost(({ sqlite }) =>
        sqlite
          .prepare(`SELECT 1 FROM sandbox_runtime_records s
          JOIN harness_instance_records h ON h.sandbox_runtime_id=s.sandbox_runtime_id
          WHERE s.sandbox_runtime_id=? AND s.sandbox_binding_ref=? AND s.runtime_target_id=?
          AND s.origin_physical_epoch=? AND s.updated_at=? AND s.drain_state='draining'
          AND s.lifecycle_state='open' AND s.health_state='ready' AND s.cleanup_state='clean'
          AND h.harness_instance_id=? AND h.harness_binding_ref=? AND h.lifecycle_state='open'
          AND h.drain_state='draining' AND h.active_turn_count=0`)
          .get(
            sandbox.sandboxRuntimeId,
            drain.sandboxBindingRef,
            sandbox.runtimeTargetId,
            sandbox.originPhysicalEpoch,
            drain.claimedAt,
            session.harnessInstanceId,
            session.harnessBindingRef
          )
      )
    )
      throw new NanoHostCleanupFencePendingError();
  }

  /** Queues one exact pre-lease close from durable binding lineage and awaits its settled result. */
  private async closeDurableHarnessHandle(
    inspection: NanoHostHarnessContinuityInspection,
    idleCloseDrain?: IdleSandboxCloseDrain,
    loginDeparture?: WorkerGovernanceHarnessContinuityInput['loginDeparture'],
    memberHandoff = false,
    successorAttemptId?: string
  ): Promise<void> {
    if (this.nanoHostOwner) {
      if (!idleCloseDrain && !memberHandoff) this.unavailableNanoHostRuntime();
      this.harnessTurnLifecycle();
    }
    if (this.harnessHandleCloseOwners.has(inspection.harnessHandleId)) {
      throw new Error('NanoHost AgentSession close already has a live producer.');
    }
    const session = await this.restoreDurableHarnessHandle(inspection);
    const closeOwner: NanoHostHarnessHandleCloseOwner = {
      inspection,
      pending: null,
      ...(idleCloseDrain ? { drain: idleCloseDrain } : {}),
      ...(memberHandoff ? { memberHandoff: true } : {}),
      ...(successorAttemptId ? { successorAttemptId } : {}),
      ...(loginDeparture ? { loginDeparture } : {}),
    };
    const packageSnapshotId = session.environmentPackage.snapshotId;
    if (!idleCloseDrain)
      this.requireRc2SoleParticipantStop(
        inspection.launchId,
        session.sharedHarness.sandbox.sandboxBindingRef
      );
    const sandbox = this.readNanoHost(({ sqlite }) =>
      sqlite
        .prepare(`SELECT sandbox_runtime_id AS id,
      drain_state AS drainState FROM sandbox_runtime_records WHERE sandbox_binding_ref=?`)
        .get(session.sharedHarness.sandbox.sandboxBindingRef)
    ) as { id: string; drainState: string } | undefined;
    this.harnessHandleCloseOwners.set(inspection.harnessHandleId, closeOwner);
    let sealed = false;
    try {
      if (idleCloseDrain) {
        if (
          !this.readIdleCloseAuthority({
            harnessInstanceId: inspection.harnessInstanceId,
            harnessBindingRef: inspection.harnessBindingRef,
            launchId: inspection.launchId,
            harnessHandleId: inspection.harnessHandleId,
          })
        )
          throw new Error(
            'NanoHost durable idle close has no positive idle Core binding authority.'
          );
        this.requireIdleSandboxCloseDrain(session, idleCloseDrain);
      }
      await this.collectWorkspaceSnapshot(
        session,
        'successor',
        idleCloseDrain,
        memberHandoff
          ? { memberHandoff: true, ...(successorAttemptId ? { successorAttemptId } : {}) }
          : undefined
      );
      if (memberHandoff) {
        if (!successorAttemptId) this.unavailableNanoHostRuntime();
        await claimNanoHostIdleCaptureDrain(
          this.coreDb,
          {
            memberHandoff: true,
            successorAttemptId,
            harnessBindingRef: session.harnessBindingRef,
            harnessInstanceId: session.harnessInstanceId,
            launchId: inspection.launchId,
            harnessHandleId: session.harnessHandleId,
            attemptId: session.attemptId,
            sandboxBindingRef: session.sharedHarness.sandbox.sandboxBindingRef,
            originPhysicalEpoch: session.sharedHarness.sandbox.originPhysicalEpoch,
          },
          this.harnessTurnLifecycle()
        );
        sealed = true;
      }
      const closed = await this.queueAndWaitForHarnessOperation(session, 'session.close', {
        launchId: inspection.launchId,
        harnessHandleId: inspection.harnessHandleId,
      });
      if (closed.state !== 'closed' || closed.privateState !== 'absent')
        throw new Error('NanoHost Harness session.close result is incompatible.');
      if (!memberHandoff && sandbox?.drainState === 'accepting')
        await restoreNanoHostSandboxAdmissionIfSafe(this.coreDb, { sandboxRuntimeId: sandbox.id });
    } catch (error) {
      if (memberHandoff && sealed)
        await drainNanoHostSandboxAdmission(this.harnessWriter(), {
          sandboxBindingRef: session.sharedHarness.sandbox.sandboxBindingRef,
          originPhysicalEpoch: session.sharedHarness.sandbox.originPhysicalEpoch,
        });
      throw error;
    } finally {
      // Idle close restores a Turn handle only for collection and close, not active occupancy.
      // Sandbox identities repeat on later compatible creation, so retaining it can block admission.
      this.harnessHandleCloseOwners.delete(inspection.harnessHandleId);
      this.sessions.delete(packageSnapshotId);
    }
  }

  /** Acquires the existing single command cell, releasing it only after its owner's settlement. */
  private async withHarnessOperationSlot<T>(
    harnessInstanceId: string,
    action: () => Promise<T>
  ): Promise<T> {
    const predecessor = this.harnessOperationSettlements.get(harnessInstanceId);
    let release!: () => void;
    const settlement = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.harnessOperationSettlements.set(harnessInstanceId, settlement);
    try {
      if (predecessor) await predecessor;
      return await action();
    } finally {
      release();
      if (this.harnessOperationSettlements.get(harnessInstanceId) === settlement) {
        this.harnessOperationSettlements.delete(harnessInstanceId);
      }
    }
  }

  /** Holds the original allowance through slot wait, exact child admission and both receipt ACKs. */
  private async queueAndWaitForHarnessOperation(
    session: NanoHostBackendTurnSession,
    operation: NanoHostHarnessOperation,
    body: Readonly<Record<string, unknown>>,
    steer?: { readonly target: TaskSteerTarget; readonly control: TaskSteerControl },
    beforeRun?: {
      readonly workspaceDb: WorkspaceDb;
      readonly admit: (
        reservation: SandboxTurnAdmission,
        expectedContinuityBasis?: FrozenThreadContinuityBasis
      ) => Promise<SandboxTurnWorkspaceAdmission>;
    }
  ): Promise<Readonly<Record<string, unknown>>> {
    const harnessTurnLifecycle = this.harnessTurnLifecycle();
    const admittedUnixMs = Date.now();
    const admittedMonotonicMs = performance.now();
    // Original cancellation and terminal cleanup join only their predecessor steer in the
    // existing cell; its public receipt and result consumption must finish before cell reuse.
    // Keep the caller's original allowance across this wait, without replacing that owner.
    if (
      (operation === 'turn.interrupt' ||
        operation === 'session.inspect' ||
        operation === 'session.close') &&
      session.pendingHarnessOperation?.operation === 'turn.steer'
    ) {
      const predecessor = this.harnessOperationSettlements.get(session.harnessInstanceId);
      if (predecessor) await predecessor;
    }
    if (session.pendingHarnessOperation)
      throw new Error('NanoHost Harness producer already has an unsettled operation.');
    const recorded =
      operation === 'session.open'
        ? await recordSchedulerExecutionOperation(this.coreDb, {
            attemptId: session.attemptId,
            operationId: commandInputHash({ attemptId: session.attemptId, operation, body }),
          })
        : null;
    const attempt = requireSchedulerExecutionAttempt(this.coreDb, session.attemptId);
    const closeOwner = this.harnessHandleCloseOwners.get(session.harnessHandleId);
    if (
      operation === 'session.close' &&
      attempt.phase === 'closed' &&
      this.nanoHostOwner &&
      !closeOwner?.drain &&
      !closeOwner?.memberHandoff
    )
      this.unavailableNanoHostRuntime();
    const deadlineUnixMs = Math.min(
      admittedUnixMs + NANO_HOST_HARNESS_RESULT_BUDGET_MS,
      (operation === 'session.open' || operation === 'turn.start') && attempt.deadline !== null
        ? Date.parse(attempt.deadline)
        : Infinity
    );
    let resolveResult!: (body: Readonly<Record<string, unknown>>) => void;
    let rejectResult!: (error: Error) => void;
    const result = new Promise<Readonly<Record<string, unknown>>>((resolve, reject) => {
      resolveResult = resolve;
      rejectResult = reject;
    });
    // The timer can reject while an earlier producer owns the slot; preserve that rejection.
    void result.catch(() => {});
    const pending: PendingNanoHostHarnessOperation = {
      operation,
      ...(steer ? { steer } : {}),
      sequence: null,
      operationId: null,
      reject: (error) => {
        if (pending.closeDeparture?.expectedReferenceId != null && pending.operationId !== null) {
          pending.closeDeparture.failure ??= error;
          const failure = new NanoHostLoginDepartureIncompleteError(error);
          // Expiry stops departure effects immediately. Join the existing admission fence before
          // releasing the bounded caller; a lost fence ACK remains unknown and cannot restore it.
          void this.fenceHarnessLoginDeparture(pending.closeDeparture).then(
            () => rejectResult(failure),
            (fenceError: unknown) =>
              rejectResult(
                new NanoHostLoginDepartureIncompleteError(
                  new AggregateError(
                    [error, fenceError],
                    'NanoHost Login departure admission fence is unknown.'
                  )
                )
              )
          );
        } else rejectResult(error);
      },
      resolve: resolveResult,
      timeout: null,
      admittedUnixMs,
      deadlineUnixMs,
      deadlineMonotonicMs: admittedMonotonicMs + Math.max(0, deadlineUnixMs - admittedUnixMs),
    };
    if (operation === 'session.close') {
      pending.closeDeparture = this.captureHarnessLoginDeparture(session, body);
      if (closeOwner?.loginDeparture)
        pending.closeDeparture = {
          ...pending.closeDeparture,
          observation: closeOwner.loginDeparture,
        };
    }
    if (operation === 'session.close' && attempt.phase === 'closed') {
      const drain = closeOwner?.drain;
      if (drain) this.requireIdleSandboxCloseDrain(session, drain);
      const identity = {
        harnessInstanceId: session.harnessInstanceId,
        harnessBindingRef: session.harnessBindingRef,
        launchId: session.environmentPackage.scope.launchId,
        harnessHandleId: session.harnessHandleId,
      };
      const consumerReceipt = this.readIdleCloseAuthority(identity);
      if (consumerReceipt === null)
        throw new Error('NanoHost durable idle close has no positive idle Core binding authority.');
      pending.coreIdleClose = {
        authority: consumerReceipt,
        ...(drain ? { drain } : {}),
        ...(closeOwner?.memberHandoff ? { memberHandoff: true } : {}),
        ...(closeOwner?.successorAttemptId
          ? { successorAttemptId: closeOwner.successorAttemptId }
          : {}),
      };
      session.pendingHarnessOperation = pending;
      if (closeOwner) closeOwner.pending = pending;
      try {
        this.armHarnessOperationTimeout(
          pending,
          session.harnessBindingRef,
          () => session.pendingHarnessOperation === pending,
          () => {
            session.pendingHarnessOperation = null;
            if (closeOwner?.pending === pending) closeOwner.pending = null;
          }
        );
        return await this.withHarnessOperationSlot(session.harnessInstanceId, async () => {
          if (drain) this.requireIdleSandboxCloseDrain(session, drain);
          if (
            session.pendingHarnessOperation !== pending ||
            Date.now() < admittedUnixMs ||
            Date.now() >= deadlineUnixMs ||
            performance.now() >= pending.deadlineMonotonicMs ||
            !isDeepStrictEqual(this.readIdleCloseAuthority(identity), consumerReceipt)
          )
            throw new Error(
              'NanoHost idle Core binding or cleanup allowance changed before queue.'
            );
          const prepared = this.prepareHarnessOperation({
            body,
            harnessInstanceId: session.harnessInstanceId,
            operation,
            timestamp: new Date().toISOString(),
          });
          pending.coreIdleClose!.prepared = prepared;
          pending.sequence = await queueNanoHostHarnessOperation(
            this.coreDb,
            {
              prepared,
              body,
              harnessInstanceId: session.harnessInstanceId,
              operation,
              timestamp: new Date().toISOString(),
            },
            harnessTurnLifecycle
          );
          return await result;
        });
      } finally {
        if (pending.timeout) clearTimeout(pending.timeout);
        if (session.pendingHarnessOperation === pending) session.pendingHarnessOperation = null;
        if (closeOwner?.pending === pending) closeOwner.pending = null;
      }
    }
    const admittedDb = openAdmittedWorkspaceReadDb(
      this.coreDb.dataRoot,
      session.environmentPackage.scope.workspaceId
    );
    const workspaceScope = { dataRoot: admittedDb.dataRoot, workspaceId: admittedDb.workspaceId };
    admittedDb.sqlite.close();
    const store = this.sharedStore ?? new FsStore({ dataRoot: this.coreDb.dataRoot });
    session.pendingHarnessOperation = pending;
    if (closeOwner) closeOwner.pending = pending;
    const kind =
      operation === 'session.open'
        ? 'open-session'
        : operation === 'session.inspect'
          ? 'inspect-session'
          : operation === 'turn.steer'
            ? 'deliver-steer'
            : operation === 'turn.start'
              ? 'deliver-start'
              : operation === 'session.close'
                ? 'inspect-cleanup'
                : 'cancel';
    let parent: ExecutionJournalIntent | undefined;
    let observation: Readonly<Record<string, unknown>>;
    try {
      parent = await beginWorkerTurnJournalStep(
        store,
        workspaceScope,
        session.environmentPackage.scope.turnId,
        kind,
        {
          operation: `worker.${operation}.wait`,
          requestId:
            session.environmentPackage.scope.requestId ?? session.environmentPackage.scope.turnId,
          sequence: null,
          bindingRef: session.harnessBindingRef,
        },
        {
          attemptId: session.attemptId,
          operationId: null,
          deadline: new Date(deadlineUnixMs).toISOString(),
        }
      );
      if (parent.control.deadlineUnixNano !== null) {
        pending.deadlineUnixMs = Math.min(
          deadlineUnixMs,
          Number(parent.control.deadlineUnixNano / 1_000_000n)
        );
        pending.deadlineMonotonicMs = Math.min(
          pending.deadlineMonotonicMs,
          performance.now() + Math.max(0, pending.deadlineUnixMs - Date.now())
        );
      }
      pending.journal = { store, workspaceScope, parent };
      this.armHarnessOperationTimeout(
        pending,
        session.harnessBindingRef,
        () => session.pendingHarnessOperation === pending,
        () => {
          session.pendingHarnessOperation = null;
          if (closeOwner) closeOwner.pending = null;
        }
      );
      const withSlot = steer
        ? async <T>(action: () => Promise<T>) => action()
        : <T>(action: () => Promise<T>) =>
            this.withHarnessOperationSlot(session.harnessInstanceId, action);
      observation = await withSlot(async () => {
        if (
          session.pendingHarnessOperation !== pending ||
          Date.now() < admittedUnixMs ||
          Date.now() >= pending.deadlineUnixMs ||
          performance.now() >= pending.deadlineMonotonicMs
        )
          throw new Error('NanoHost original Harness allowance ended before queue admission.');
        const prepared = this.prepareHarnessOperation({
          body,
          harnessInstanceId: session.harnessInstanceId,
          operation,
          timestamp: new Date().toISOString(),
        });
        pending.journal!.prepared = prepared;
        const command = prepared.command;
        const child = await beginWorkerTurnJournalStep(
          store,
          workspaceScope,
          session.environmentPackage.scope.turnId,
          kind,
          {
            operation,
            requestId: command.operationId,
            sequence: command.sequence,
            bindingRef: session.harnessBindingRef,
          },
          {
            operationId: command.operationId,
            deadline: new Date(pending.deadlineUnixMs).toISOString(),
            attemptId: session.attemptId,
            parent: pending.journal!.parent,
          }
        );
        pending.journal!.child = child;
        pending.journal!.reader = createScopedHarnessJournalReader(
          workspaceScope,
          child.execution.ref.owner
        );
        if (steer) {
          await steer.control.admit({
            operationId: command.operationId,
            executionId: child.execution.ref.executionId,
          });
          try {
            await steer.control.recheck();
            if (
              session.turnStopSettlement ||
              this.readSubmittedAttempt(session.attemptId).phase !== 'open'
            )
              throw new OperationError(
                'steer_target_stale',
                'Interrupt or terminal won before steer enqueue.',
                409
              );
          } catch (error) {
            await steer.control.complete(taskSteerRefusal(error));
            throw error;
          }
        }
        if (
          session.pendingHarnessOperation !== pending ||
          Date.now() < admittedUnixMs ||
          Date.now() >= pending.deadlineUnixMs ||
          performance.now() >= pending.deadlineMonotonicMs
        )
          throw new Error('NanoHost original Harness allowance ended before queue publication.');
        const task =
          operation === 'session.open' || beforeRun
            ? readWorkspaceTaskForTurn(this.coreDb.dataRoot, attempt.workspaceId, attempt.turnId)
            : null;
        if (task && task.state !== 'Active')
          throw new Error('Task ingress no longer admits its Harness operation.');
        const participantClaim =
          operation === 'session.open' || beforeRun
            ? {
                agentId: session.environmentPackage.agent.agentId,
                attemptId: session.attemptId,
                packageSnapshotId: session.environmentPackage.snapshotId,
                exposureDigest: `sha256:${session.sharedHarness.sandbox.sandboxCompatibilityKey}`,
                ...(task
                  ? {
                      task: {
                        taskId: task.taskId,
                        dbGeneration: task.dbGeneration,
                        goalId: task.parent.kind === 'goal' ? task.parent.goalId : null,
                      },
                    }
                  : {}),
              }
            : undefined;
        const operationInput = {
          prepared,
          body,
          harnessInstanceId: session.harnessInstanceId,
          operation,
          timestamp: new Date().toISOString(),
        };
        await yieldToMain();
        let original: SandboxTurnAdmission | undefined;
        let expectedContinuityBasis: FrozenThreadContinuityBasis | undefined;
        const freezeContinuityBasis = (
          basis: import('./native-resume-selection.js').ThreadContinuityBasis
        ): FrozenThreadContinuityBasis => ({
          harnessKind: basis.harnessKind,
          currentRun: basis.currentRun,
          reportingRunId: basis.reportingRunId,
          sourceLaunchId: basis.sourceLaunchId,
          packageSnapshotId: basis.packageSnapshotId,
          sessionRef: basis.sessionRef,
          nativeHandleDigest: basis.nativeHandleDigest,
          retainedStorage: basis.retainedStorage,
        });
        if (beforeRun) {
          const durableReservation = this.readNanoHost(({ sqlite }) =>
            readParticipantRunReservation(sqlite, attempt.attemptId)
          );
          if (durableReservation) {
            const { participantId: _retainedParticipantId, ...durableAdmission } =
              durableReservation;
            const rebuilt = reconstructDurableHarnessSessionSelection(
              beforeRun.workspaceDb.sqlite,
              durableAdmission
            );
            const expectedResume =
              operation === 'session.open' ? ((body.resume as unknown) ?? null) : null;
            if (
              rebuilt.operation !== operation ||
              !isDeepStrictEqual(expectedResume, rebuilt.resume) ||
              durableAdmission.operationId !== command.operationId ||
              durableAdmission.sequence !== command.sequence ||
              durableAdmission.claimDigest !==
                commandInputHash({ body: command.body, participantClaim })
            ) {
              throw new Error(
                'Participant run reservation conflicts with its durable original operation.'
              );
            }
            original = durableAdmission;
            if (session.sessionPlan) {
              expectedContinuityBasis = freezeContinuityBasis(session.sessionPlan.observedBasis);
            }
          } else {
            const selectedTarget = {
              agentId: session.environmentPackage.agent.agentId,
              runtimeKind: session.environmentPackage.agent.runtimeKind,
              adapter: session.sharedHarness.adapterId,
            };
            const liveResident: ThreadBindResident | null =
              operation === 'session.inspect'
                ? (() => {
                    const activeBinding = session.sharedHarness.bindings.get(
                      session.environmentPackage.scope.launchId
                    );
                    const storageBinding = this.readNanoHost((owner) =>
                      getWorkerStorageBindingForSandbox(owner, {
                        sandboxBindingRef: session.sharedHarness.sandbox.sandboxBindingRef,
                      })
                    );
                    return {
                      launchId: session.environmentPackage.scope.launchId,
                      runId: session.attemptId,
                      agentId: session.environmentPackage.agent.agentId,
                      nativeHandleDigest: activeBinding?.nativeHandleDigest ?? null,
                      retainedStorage:
                        storageBinding?.state === 'attached' && storageBinding.currentWorkSlotRef
                          ? {
                              storageRef: storageBinding.storageRef,
                              workSlotRef: storageBinding.currentWorkSlotRef,
                              attachmentGeneration: storageBinding.attachmentGeneration,
                            }
                          : null,
                    };
                  })()
                : null;
            const snapshot = readQueuedSandboxTurn(beforeRun.workspaceDb.sqlite, attempt, () =>
              captureThreadContinuityInSnapshot(beforeRun.workspaceDb, attempt.threadId)
            );
            const workspace = readWorkspaceLifecycle(this.coreDb.sqlite, attempt.workspaceId);
            if (!snapshot || workspace?.state !== 'active' || workspace.generation === null)
              throw new Error('Sandbox run reservation requires its original Queued Turn.');
            const { observed: capturedContinuity, ...selection } = snapshot;
            const currentPlan = capturedContinuity
              ? await resolveThreadSessionPlanFromContinuityAsync(
                  attempt.threadId,
                  selectedTarget,
                  beforeRun.workspaceDb,
                  capturedContinuity,
                  liveResident,
                  async (wsId, lId, snapshotId) =>
                    JSON.parse(
                      await getControlStoreWorkerClient().journal(
                        {
                          dataRoot: beforeRun.workspaceDb.dataRoot,
                          workspacePath: beforeRun.workspaceDb.sqlite.name,
                        },
                        {
                          kind: 'aep-snapshot-read-named',
                          workspaceId: wsId,
                          launchId: lId,
                          snapshotId,
                        }
                      )
                    )
                )
              : null;
            if (!currentPlan) {
              throw new Error('Sandbox run reservation requires its original Queued Turn.');
            }
            if (currentPlan.mode === 'refuse') {
              throw new Error(currentPlan.message);
            }
            if (session.sessionPlan) {
              if (
                currentPlan.mode !== session.sessionPlan.mode ||
                !isDeepStrictEqual(currentPlan.observedBasis, session.sessionPlan.observedBasis) ||
                currentPlan.requestedSession !== session.sessionPlan.requestedSession ||
                currentPlan.sourceReportRunId !== session.sessionPlan.sourceReportRunId
              ) {
                throw new Error(
                  'Sandbox run reservation resume selection changed after preparation.'
                );
              }
            }
            if (operation === 'session.open') {
              const matchesPreparedResume =
                currentPlan.mode === 'fresh'
                  ? session.nativeResume === null
                  : currentPlan.mode === 'resume' &&
                    session.nativeResume !== null &&
                    currentPlan.resumeSource.id === session.nativeResume.locator &&
                    currentPlan.resumeSource.nativeHandleDigest === session.nativeResume.digest &&
                    currentPlan.requestedSession ===
                      `sha256:${currentPlan.resumeSource.nativeHandleDigest}`;
              if (!matchesPreparedResume)
                throw new Error(
                  'Sandbox run reservation resume selection changed after preparation.'
                );
            } else if (currentPlan.mode !== 'bind') {
              throw new Error(
                'Sandbox run reservation resume selection changed after preparation.'
              );
            }
            expectedContinuityBasis = freezeContinuityBasis(
              session.sessionPlan?.observedBasis ?? currentPlan.observedBasis
            );
            original = {
              requestedSession: currentPlan.requestedSession,
              sourceReportRunId: currentPlan.sourceReportRunId,
              expectedThreadRevision: selection.expectedThreadRevision,
              expectedTurnRevision: selection.expectedTurnRevision,
              workspaceId: attempt.workspaceId,
              dbGeneration: workspace.generation,
              threadId: attempt.threadId,
              turnId: attempt.turnId,
              attemptId: attempt.attemptId,
              incarnationId: session.sharedHarness.sandbox.sandboxRuntimeId,
              harnessInstanceId: session.harnessInstanceId,
              bindingId: session.harnessHandleId,
              harnessKind: session.sharedHarness.adapterId,
              operationId: command.operationId,
              sequence: command.sequence,
              claimDigest: commandInputHash({ body: command.body, participantClaim }),
              deadlineAt: new Date(pending.deadlineUnixMs).toISOString(),
              kind: operation === 'session.open' ? 'join' : 'bind',
            };
          }
          await yieldToMain();
          try {
            await queueNanoHostHarnessOperation(
              this.coreDb,
              {
                ...operationInput,
                participantClaim,
                runAdmission: { phase: 'reserve', original },
              },
              harnessTurnLifecycle
            );
          } catch (error) {
            if (
              !isControlWorkerCommitUnknown(error) ||
              !this.readNanoHost(({ sqlite }) => readSandboxTurnAdmission(sqlite, original!))
            )
              throw error;
          }
          const workspaceAdmission = await beforeRun.admit(original, expectedContinuityBasis);
          session.runAdmission = { original, ...workspaceAdmission };
          pending.requiresTurnAdmission = true;
          workspaceAdmission.assertRunning();
          pending.sequence = original.sequence;
        }
        pending.sequence = await queueNanoHostHarnessOperation(
          this.coreDb,
          {
            ...operationInput,
            ...(original
              ? { runAdmission: { phase: 'publish', original } as const }
              : { participantClaim }),
          },
          harnessTurnLifecycle
        );
        return await result;
      });
      await endWorkerTurnJournalStep(
        store,
        workspaceScope,
        parent,
        'completed',
        pending.operationId ? [pending.operationId] : []
      );
      if (recorded)
        await acceptSchedulerExecutionObservation(this.coreDb, {
          ...schedulerExecutionCorrelation(recorded),
          disposition: 'accepted',
          execution: 'pending',
          fenceRef: null,
          outcomeRef: null,
        });
    } catch (error) {
      return await rejectAfterWorkerJournal(error, async () => {
        const child = pending.journal?.child;
        if (child && !pending.journal?.consumerReceipt) {
          const current = await pending.journal!.reader!.readInvocation({
            execution: child.execution.ref,
            stepId: child.stepId,
          });
          if (current.state === 'intent')
            await endWorkerTurnJournalStep(
              store,
              workspaceScope,
              child,
              pending.operationId ? 'unknown' : session.turnStopSettlement ? 'cancelled' : 'failed'
            );
        }
        if (parent)
          await endWorkerTurnJournalStep(
            store,
            workspaceScope,
            parent,
            pending.journal?.consumerReceipt
              ? 'completed'
              : pending.operationId
                ? 'unknown'
                : session.turnStopSettlement
                  ? 'cancelled'
                  : 'failed'
          );
      });
    } finally {
      if (pending.timeout) clearTimeout(pending.timeout);
      if (session.pendingHarnessOperation === pending) session.pendingHarnessOperation = null;
      if (closeOwner?.pending === pending) closeOwner.pending = null;
    }
    return observation;
  }

  /** Starts the one non-resetting enqueue-to-result budget for a Harness command. */
  private armHarnessOperationTimeout(
    pending: PendingNanoHostHarnessOperation,
    harnessBindingRef: string,
    isCurrent: () => boolean,
    clearOwner: () => void
  ): void {
    pending.timeout = setTimeout(
      async () => {
        if (!isCurrent()) return;
        // A Login close keeps its live admission owner until the rejection's physical fence joins.
        if (pending.closeDeparture?.expectedReferenceId == null) clearOwner();
        if (pending.closeDeparture?.expectedReferenceId != null)
          pending.closeDeparture.failure ??= new Error(
            'NanoHost Login close original allowance expired.'
          );
        const retainedResult =
          pending.journal?.resultFingerprint !== undefined ||
          (pending.closeDeparture?.expectedReferenceId != null &&
            pending.closeDeparture.completedAt !== undefined);
        const phase = retainedResult
          ? 'awaiting-durable-consumption'
          : pending.operationId
            ? 'dispatched-awaiting-result'
            : 'never-dispatched';
        let timeoutError: Error = new NanoHostHarnessOutageError(
          `NanoHost Harness ${pending.operation} result outage budget expired: ${phase}.`
        );
        try {
          // Native can dispatch the exact warm close before the live consumer observes its command.
          // The in-memory absence of an operation ID does not prove that it stayed queued.
          const preparedWarm =
            !retainedResult && !pending.operationId && pending.coreIdleClose?.memberHandoff
              ? pending.coreIdleClose.prepared?.command
              : undefined;
          const warm =
            preparedWarm &&
            this.readNanoHost((owner) =>
              readWarmClosingParticipant(owner, preparedWarm.harnessInstanceId, preparedWarm.body)
            );
          if (warm && warm.operationId !== preparedWarm?.operationId)
            throw new Error('NanoHost warm close expiry does not match the original command.');
          const dispatchedId =
            pending.operationId ??
            (warm?.operationState === 'dispatched' ? warm.operationId : null);
          if (retainedResult) {
            // The exact Core result stays available for result-only recovery. Expiry
            // ends this caller's wait; it cannot turn observed execution into non-execution.
          } else if (dispatchedId && (!pending.preBind || pending.preBind.carried)) {
            await markNanoHostHarnessOperationUnknown(this.harnessWriter(), {
              harnessBindingRef,
              operationId: dispatchedId,
              timestamp: new Date().toISOString(),
            });
          } else if (pending.sequence !== null) {
            const prepared =
              pending.preBind?.prepared.command ?? pending.journal?.prepared?.command;
            await expireNanoHostHarnessQueuedOperation(this.harnessWriter(), {
              harnessBindingRef,
              timestamp: new Date().toISOString(),
              ...(prepared?.operation === 'session.inspect'
                ? {
                    expectedInspection: {
                      operationId: prepared.operationId,
                      sequence: prepared.sequence,
                    },
                  }
                : {}),
            });
          }
        } catch (error) {
          timeoutError = new NanoHostHarnessOutageError(
            `NanoHost Harness ${pending.operation} result outage cleanup failed: ${phase}.`,
            { cause: error }
          );
        }
        pending.reject(timeoutError);
      },
      Math.max(
        0,
        Math.min(
          pending.deadlineUnixMs - Date.now(),
          pending.deadlineMonotonicMs - performance.now()
        )
      )
    );
    pending.timeout.unref();
  }

  /**
   * Proves the Turn barrier once before any terminal output export or capacity return, and decides
   * whether the resident binding stays reusable. A binding is reusable only when it is open with
   * clean disposable state and proves one exact ready handle: the digest accepted earlier, or, for
   * a binding whose first Turn created the conversation, a new digest only when that Turn completed.
   * A failed binding is never reusable. Any agreeing ready proof, including one on a failed or
   * nonterminal inspection, is recorded before that decision. The recorder must already be bound;
   * a recording failure keeps the binding row. A crash between the SQLite binding commit and the
   * AgentSession write can leave the proof only on that row until this exact binding is restored.
   */
  private async inspectTerminalHarnessSession(session: NanoHostBackendTurnSession): Promise<void> {
    if (session.terminalInspectionComplete) {
      return;
    }
    if (!session.recordNativeHandleDigest) {
      throw new Error(
        'NanoHost terminal inspection requires its AgentSession recorder before dispatch.'
      );
    }
    await session.turnStopSettlement;
    // K8b: only the original peer's current Epoch authority may receive this inspection. Without it,
    // the inspection is not queued and the caller keeps the durable Turn. The export rechecks it.
    try {
      this.requireCurrentBackendPhysicalEpoch(session.identity);
    } catch (cause) {
      if (cause instanceof OperationError && cause.code === 'operation_storage_unavailable')
        throw new NanoHostHarnessOutageError('NanoHost terminal inspection is unavailable.', {
          cause,
        });
      throw cause;
    }
    const inspected = await this.queueAndWaitForHarnessOperation(session, 'session.inspect', {
      launchId: session.environmentPackage.scope.launchId,
      harnessHandleId: session.harnessHandleId,
    }).catch((cause: unknown) => {
      // A dispatched or unknown predecessor can still own the slot on a later pass.
      // Failure to obtain this observation supplies no outcome for the accepted Worker final.
      throw new NanoHostHarnessOutageError('NanoHost terminal inspection is unavailable.', {
        cause,
      });
    });
    const binding = session.sharedHarness.bindings.get(session.environmentPackage.scope.launchId);
    await yieldToMain();
    if (!binding) {
      throw new Error('NanoHost terminal inspection lost its AgentSession binding.');
    }
    const readyDigest =
      inspected.nativeHandleState === 'ready' && typeof inspected.nativeHandleDigest === 'string'
        ? inspected.nativeHandleDigest
        : null;
    const carriedResumeDigest = session.nativeResume?.digest ?? null;
    const previousDigest = binding.nativeHandleDigest;
    const digestAgrees =
      readyDigest !== null &&
      (previousDigest === null || readyDigest === previousDigest) &&
      (carriedResumeDigest === null || readyDigest === carriedResumeDigest);
    if (digestAgrees && readyDigest !== null) {
      binding.nativeHandleDigest = readyDigest;
      await this.recordAcceptedNativeHandleDigest(session, readyDigest);
    }
    const barrierReached =
      (inspected.state === 'open' && inspected.cleanupState === 'clean') ||
      inspected.state === 'failed';
    if (!barrierReached) {
      throw new Error('NanoHost Harness terminal session inspection is incompatible.');
    }
    const accepted = this.readAcceptedFinal({
      launchId: session.environmentPackage.scope.launchId,
      packageSnapshotId: session.environmentPackage.snapshotId,
      requestId: session.environmentPackage.scope.requestId ?? null,
      threadId: session.environmentPackage.scope.threadId,
      turnId: session.environmentPackage.scope.turnId,
      workspaceId: session.environmentPackage.scope.workspaceId,
    });
    session.nativeSessionReusable =
      !session.sharedHarness.sandbox.oneShotCredentials &&
      inspected.state === 'open' &&
      inspected.cleanupState === 'clean' &&
      digestAgrees &&
      (previousDigest !== null || accepted?.status === 'completed');
    session.terminalInspectionComplete = true;
  }
}

/** Whether a Harness refusal asked the live owner to widen cleanup. */
function isCleanupRequiredRefusal(error: unknown): boolean {
  return (
    error instanceof Error &&
    'reasonCode' in error &&
    (error as { readonly reasonCode?: unknown }).reasonCode === 'cleanup_required'
  );
}

/** Reads an operation result object from the fixed result envelope. */
function requireNanoHostResultObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('NanoHost effect result must be an object.');
  }
  const envelope = value as Record<string, unknown>;
  const result = 'result' in envelope ? envelope.result : envelope;
  if (!result || typeof result !== 'object' || Array.isArray(result)) {
    throw new Error('NanoHost effect result payload must be an object.');
  }
  return result as Record<string, unknown>;
}

/** Reads one required string from a fixed NanoHost effect result. */
function requireNanoHostResultString(result: Record<string, unknown>, name: string): string {
  const value = result[name];
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`NanoHost effect result ${name} is required.`);
  }
  return value;
}

/** Rechecks exact live Worker authority and every retained contributor's current Thread audience. */
function currentWorkerStorageAudienceAuthorizer(
  coreDb: CoreDb,
  environmentPackage: AgentEnvironmentPackagePreview,
  readRuntimeConfig: (() => PublicNetworkConfiguration) | undefined,
  store: FsStore,
  resolveAdmittedBinding?: (
    input: Parameters<typeof resolveAdmittedNanoHostWorkerBinding>[2]
  ) => ReturnType<typeof resolveAdmittedNanoHostWorkerBinding>
): (contributor: WorkerStorageContributor) => boolean {
  const { scope } = environmentPackage;
  const requesterUserId = responsibleUserIdForActor(scope.triggerActor);
  const lineage = {
    workspaceId: scope.workspaceId,
    threadId: scope.threadId,
    turnId: scope.turnId,
    launchId: scope.launchId,
    packageSnapshotId: environmentPackage.snapshotId,
    requestId: scope.requestId,
    triggerActor: scope.triggerActor,
  };
  return (contributor) => {
    if (
      !requesterUserId ||
      contributor.workspaceId !== scope.workspaceId ||
      !currentScheduledTurnWorkspaceAuthority(coreDb, lineage, 'runtime.launch', true)
    )
      return false;
    const attempts = listSchedulerExecutionAttemptsForTurn(coreDb, lineage).filter(
      (attempt) => attempt.phase !== 'closed'
    );
    const attempt = attempts.length === 1 ? attempts[0] : null;
    if (
      !attempt ||
      attempt.phase !== 'open' ||
      attempt.disposition === 'unknown' ||
      (attempt.launchId !== null && attempt.launchId !== scope.launchId) ||
      (attempt.inputRef !== null && attempt.inputRef !== environmentPackage.snapshotId)
    )
      return false;
    if (attempt.deadline === null) {
      // Selected old-resident retirement precedes binding; incoming storage preparation precedes
      // submission. Both use exact current admission, never a not-yet-issued worker route token.
      if (attempt.launchId !== null) {
        if (resolveAdmittedBinding) {
          if (nanoHostStartupDeadline(attempt) <= new Date().toISOString()) return false;
        } else {
          const native = requireNanoHostExecutionAttempt(coreDb, attempt.attemptId);
          if (native.startupDeadline <= new Date().toISOString() || native.recoveryState !== null)
            return false;
        }
      }
    } else {
      if (!currentWorkerLineageWorkspaceAuthority(coreDb, lineage, 'runtime.launch', true))
        return false;
      if (!attempt.bindingRef) return false;
      const input = { sandboxBindingRef: attempt.bindingRef, lineage };
      const live = resolveAdmittedBinding
        ? resolveAdmittedBinding(input)
        : resolveNanoHostAttemptTokenBinding(coreDb, input);
      if (live.status !== 'accepted' || live.attempt.attemptId !== attempt.attemptId) return false;
    }
    // These Store readers recheck committed metadata without reconstructing unrelated content.
    const workspace = store.getWorkspace(scope.workspaceId);
    const readThread = (threadId: string) => {
      try {
        return store.getThread(scope.workspaceId, threadId);
      } catch {
        return undefined;
      }
    };
    const thread = readThread(contributor.threadId);
    if (!thread || workspaceIdForOwner(thread.owner) !== scope.workspaceId) return false;
    const scopeThread =
      contributor.threadId === scope.threadId ? thread : (readThread(scope.threadId) ?? null);
    let cachedWorkspacePolicy:
      | {
          readonly workspaceId: string;
          readonly policy: ReturnType<typeof readCurrentWorkspacePolicy>;
        }
      | undefined;
    const audienceOwner = {
      getDataRoot: () => store.getDataRoot(),
      getWorkspace: () => workspace,
      getThread: (workspaceId: string, threadId: string) => store.getThread(workspaceId, threadId),
      getWorkspaceResourceAccess: (workspaceId: string) => {
        if (cachedWorkspacePolicy?.workspaceId === workspaceId) return cachedWorkspacePolicy.policy;
        if (!readRuntimeConfig) throw new Error('Current Workspace Policy is unavailable.');
        const loaded = readRuntimeConfig().workspaceConfigs.find(
          (entry) => entry.workspaceId === workspaceId
        );
        if (!loaded) throw new Error('Current Workspace Policy is unavailable.');
        const policy = readCurrentWorkspacePolicy({
          coreDb,
          workspaceId,
          policy: loaded.config.workspace.policy?.mediation ?? {
            schemaVersion: 1 as const,
            statements: [],
          },
        });
        cachedWorkspacePolicy = { workspaceId, policy };
        return policy;
      },
    };
    return (
      isThreadVisible(audienceOwner, thread, requesterUserId, false, 'thread.read', {
        kind: 'agent',
        userId: requesterUserId,
        agentId: environmentPackage.agent.agentId,
        processId: scope.launchId,
      }) && canDiscloseThreadToAudience(audienceOwner, thread, scopeThread)
    );
  };
}

/** An explicit reattachment to a different slot needs a new Sandbox, not a warm member. */
function selectsResidentWorkerStorageSlot(
  binding: WorkerStorageBinding,
  selection: Parameters<typeof resolveWorkerStorageWorkSlotRef>[1]
): boolean {
  const { responsibleUserId, threadId } = selection;
  return (
    resolveWorkerStorageWorkSlotRef(binding, selection) ===
    resolveWorkerStorageWorkSlotRef(binding, { responsibleUserId, threadId })
  );
}

/** Selects the stable private work slot admitted for one exact Thread and responsible user. */
function requireWorkerStorageWorkSlot(
  binding: WorkerStorageBinding,
  threadId: string,
  responsibleUserId: string | null
): string {
  const contributor = binding.contributors.findLast(
    (candidate) =>
      candidate.threadId === threadId && candidate.responsibleUserId === responsibleUserId
  );
  if (!contributor) {
    throw new Error('Worker storage work slot is missing.');
  }
  return contributor.workSlotRef;
}

/** Reads the exact work slot already validated into one Agent Environment Package. */
function packageWorkerStorageWorkSlotRef(
  environmentPackage: AgentEnvironmentPackagePreview
): string {
  return (
    environmentPackage.extensions.openkit as {
      workerStorage: { workSlotRef: string };
    }
  ).workerStorage.workSlotRef;
}

/** Reads the RuntimeTarget identity already proved by NanoHost session planning. */
function requireNanoHostRuntimeTargetId(identity: WorkerGovernanceBackendSessionIdentity): string {
  if (!identity.runtimeTargetId) {
    throw new Error('NanoHost backend session has no RuntimeTarget identity.');
  }
  return identity.runtimeTargetId;
}

/** Reads one required nonnegative safe byte length from a fixed NanoHost effect result. */
/**
 * Reads one required nonnegative safe byte length from a fixed NanoHost effect result.
 *
 * @param result Fixed-effect result object.
 * @param name Required byte-length field name.
 * @returns Exact nonnegative safe integer.
 * @throws Error when the named result field is not a valid byte length.
 */
function requireNanoHostResultByteLength(result: Record<string, unknown>, name: string): number {
  const value = result[name];
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new Error(`NanoHost effect result ${name} is required.`);
  }
  return value as number;
}

/** Projects one completed bounded effect result into existing backend evidence. */
function nanoHostEffectEvidence(
  timestamp: string,
  data: Record<string, unknown>,
  kind: string
): WorkerGovernanceEvidenceRecord {
  return { data, kind, timestamp };
}

/** Validates runtime environment credentials retained only until exact private Turn dispatch. */
function nanoHostRuntimeEnvironment(
  credentials: readonly WorkerGovernanceRuntimeEnvCredential[]
): Record<string, string> {
  if (credentials.length > 128) {
    throw new Error('NanoHost runtime environment credential count is invalid.');
  }
  const environment: Record<string, string> = {};
  for (const credential of credentials) {
    if (
      !NANO_HOST_RUNTIME_ENV_NAME_PATTERN.test(credential.targetEnvVarName) ||
      credential.credentialValue.length === 0 ||
      credential.credentialValue.includes('\0') ||
      Buffer.byteLength(credential.credentialValue) > NANO_HOST_RUNTIME_ENV_VALUE_MAX_BYTES ||
      credential.targetEnvVarName in environment
    ) {
      throw new Error('NanoHost runtime environment credential is invalid.');
    }
    environment[credential.targetEnvVarName] = credential.credentialValue;
  }
  return environment;
}

/** Selects only process environment keys from the same private comparison-value owner. */
function nanoHostProcessEnvironment(values: Record<string, string>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(values).filter(([target]) => NANO_HOST_RUNTIME_ENV_NAME_PATTERN.test(target))
  );
}

/** Original and replacement generations share the existing private comparison map. */
function credentialComparisonKey(target: string, receiptId: string): string {
  return `${target}#${receiptId}`;
}

/** Projects admitted file identities into memory-only private reference-import carriage. */
function nanoHostRuntimeCredentialBindings(
  credentials: readonly WorkerGovernanceRuntimeFileCredential[],
  environmentPackage: AgentEnvironmentPackage
): WorkerCredentialFileBinding[] {
  return WorkerCredentialBindingsSchema.parse(
    credentials.map((credential) => {
      const declaration = environmentPackage.credentials.declarations.find(
        (item) => item.id === credential.declarationId
      );
      if (
        !declaration ||
        declaration.visibility !== 'runtime-file' ||
        declaration.targetPath !== credential.targetPath ||
        declaration.vaultGrantId !== credential.grantId ||
        credential.planId !== `plan_${environmentPackage.snapshotId}_${declaration.id}` ||
        credential.receiptId !== `receipt_${environmentPackage.snapshotId}_${declaration.id}`
      )
        throw new Error('Credential binding lineage is invalid.');
      return workerCredentialFileBinding(credential);
    })
  );
}

/** Preserves the exact ordered delivery identity for both initial import and replacement. */
function credentialBindingAddress(
  declarationId: string,
  planId: string,
  receiptId: string
): string {
  return sha256Hex(JSON.stringify([declarationId, planId, receiptId]));
}

/**
 * Reads the package's opaque adapter identity. NanoCore carries it without an enum; the Harness's
 * static adapter registry refuses an identity it does not register.
 */
function nanoHostAdapterId(environmentPackage: AgentEnvironmentPackagePreview): string {
  return environmentPackage.control.adapter.targetRuntime;
}

/** Derives one process-local map key without creating another durable identity. */
function nanoHostSharedHarnessMapKey(
  sandboxCompatibilityKey: string,
  harnessCompatibilityKey: string
): string {
  return `${sandboxCompatibilityKey}:${harnessCompatibilityKey}`;
}

/** Hashes only the exact inputs that decide one AgentSession's native continuity. */
function nanoHostBindingCompatibilityKey(
  environmentPackage: AgentEnvironmentPackagePreview
): string {
  // AEP policy paths are already materialized; only its embedded key preserves the admitted inputs.
  const sessionCompatibilityKey = sessionCompatibilityKeyFromPackage(environmentPackage);
  return deriveNanoHostBindingCompatibilityKey({
    adapterId: nanoHostAdapterId(environmentPackage),
    adapterVersion: environmentPackage.agent.runtimeVersion,
    harnessCompatibilityKey: nanoHostHarnessCompatibilityKey(environmentPackage),
    sessionCompatibilityKey,
    threadId: environmentPackage.scope.threadId,
  });
}

/** Checks the immutable reference/build inputs against persisted backend lineage. */
function sessionMatchesRuntimeImage(
  session: WorkerBackendSessionRecord,
  image: AgentEnvironmentPackage['runtime']['image']
): boolean {
  if (image.kind === 'reference') {
    return 'imageRef' in session.backendLineage && session.backendLineage.imageRef === image.ref;
  }
  return (
    'buildArgumentsDigest' in session.backendLineage &&
    session.backendLineage.buildArgumentsDigest === image.argumentsDigest &&
    session.backendLineage.buildContextDigest === image.contextDigest &&
    session.backendLineage.buildInputDigest === image.input.digest
  );
}

/** Selects only durable operation correlation from a submit or release payload. */
function inputCorrelation(input: ExecutionBackendCorrelation): ExecutionBackendCorrelation {
  return {
    attemptId: input.attemptId,
    backendId: input.backendId,
    inputRef: input.inputRef,
    bindingRef: input.bindingRef,
    operationId: input.operationId,
  };
}
