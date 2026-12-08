import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { join } from 'node:path';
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
import {
  allocateEntityId,
  isEntityId,
  isSealedTurnTerminal,
  readRetainedV1,
  responsibleUserIdForActor,
  SandboxPhysicalStopResultSchema,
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
import { readNanoHostReadyBindingCleanup } from '../runtime/nanohost-harness-records.js';
import {
  requireSchedulerExecutionAttemptAdmissionContext,
  type SchedulerWorkerStorageChoice,
} from '../scheduler-records.js';
import type { FileStorageAdmission } from '../storage/artifacts/file-admission.js';
import { readAppliedNanoHostPhysicalEpochFence } from '../storage/command-request-records.js';
import {
  decode as decodeControlProduct,
  openControlStoreProductReadHandle,
  readProduct,
} from '../storage/control-store-product-records.js';
import {
  getControlStoreWorkerClient,
  type NanoHostOwnerBinding,
} from '../storage/control-store-worker-client.js';
import type { ControlCoreJournalInput } from '../storage/core-journal-codecs.js';
import {
  inspectAcceptedNanoHostFinalInDb,
  type NanoHostAcceptedFinalCommitment,
  readOriginalWorkerRetirementCoverOnRoot,
  verifyNanoHostCleanupSubmitPlacement,
} from '../storage/core-journal-native.js';
import {
  bindWorkspaceSqlite,
  type CoreDb,
  openAdmittedWorkspaceReadDb,
  readWorkspaceLifecycle,
  type WorkspaceDb,
} from '../storage/db.js';
import { createNanoHostCoreReads } from '../storage/nanohost-core-reads.js';
import { requireNanoHostObservation } from '../storage/nanohost-observation.js';
import {
  type NanoHostCleanupOccurrence,
  nanoHostPhysicalCleanupFenceRef,
} from '../storage/nanohost-recovery-codecs.js';
import {
  prepareNanoHostCleanupOccurrence,
  readNanoHostCleanupBackend,
  readNanoHostCleanupOnly,
  readNanoHostInitialImageDecision,
  readNanoHostPhysicalCleanupReceipt,
  readNanoHostRecoveryLease,
  verifyNanoHostPreparationCleanupPlacement,
} from '../storage/nanohost-recovery-native.js';
import { readRetainedNanoHostSubmission } from '../storage/nanohost-submitted-lease.js';
import type {
  AdmittedNanoHostTransportStorage,
  NanoHostHarnessCarriageLaunch,
} from '../storage/nanohost-transport-owner.js';
import { resolveAdmittedNanoHostWorkerBinding } from '../storage/nanohost-worker-binding.js';
import {
  NATIVE_THREAD_LOGIN_FEATURE,
  type NativeThreadLogin,
  NativeThreadLoginSchema,
} from '../storage/native-thread-login.js';
import type { StorageResult } from '../storage/storage-owner.js';
import { readWorkObservations } from '../storage/work-observations.js';

import {
  AgentSessionRecordSchema,
  assertCanonicalDirectory,
  nativeProductMetadataScope,
  readCanonicalTextFile,
  readNativeProduct,
} from '../storage/workspace-file-records.js';
import { withLifecycleStageTelemetry } from '../telemetry.js';
import type { VaultBackend } from '../vault/vault-backend.js';
import { vaultSecretMaterialToString } from '../vault/vault-backend.js';
import { getVaultGrant } from '../vault/vault-grants.js';
import { createVaultUseAuditedBackend } from '../vault/vault-use-audited-backend.js';
import { getVaultInjectionPlan } from '../vault-injection-plans.js';
import {
  getVaultInjectionReceipt,
  listVaultInjectionReceipts,
} from '../vault-injection-receipts.js';
import {
  type AgentEnvironmentPackageSnapshotReadRecord,
  agentSessionCompatibilityKeyFromPackage,
  findNamedAgentEnvironmentPackageSnapshot,
  requireAgentEnvironmentPackageSnapshot,
} from './aep-snapshot-ledger.js';
import type { AgentEnvironmentPackagePreview } from './agent-environment.js';
import {
  assertCredentialBackendMatchesReference,
  assertCurrentWorkerCredentialAuthority,
} from './agent-environment.js';
import { publishCoreJournal } from './core-journal-owner.js';
import { readSandboxReleaseRefusalFence } from './core-journal-records.js';
import { readReleasedSandboxRefusalPredecessor } from './execution-attempt-records.js';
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
  readNanoHostCreateReservationState,
  readRetainedExecutionJournalIntent,
} from './execution-journal.js';
import { ExecutionReconciler, type IdleCleanupSelection } from './execution-reconciler.js';
import type {
  ExecutionInvocation,
  ExecutionJournalIntent,
  ExecutionStepJournalReader,
} from './execution-step-journal.js';
import { type HarnessLoginContext, requireHarnessLoginBinding } from './harness-login-authority.js';
import {
  type PreparedHarnessLoginSelection,
  readHarnessLoginDeparture,
  readHarnessLoginThread,
} from './harness-login-selection.js';
import { commandInputHash } from './idempotent-command.js';
import { nonClosedSandboxAttempts } from './idle-cleanup-records.js';
import { nanoHostStartupDeadline } from './nanohost-attempt-clocks.js';
import {
  requireNanoHostExecutionAttempt,
  resolveNanoHostAttemptTokenBinding,
} from './nanohost-attempt-records.js';
import { readNanoHostWorkspaceCaptureAnchors } from './nanohost-capture-anchors.js';
import {
  type NanoHostClaimedCleanupResult,
  type NanoHostCleanupCarriage,
  NanoHostCleanupFinalWon,
  type NanoHostCleanupSelection,
  type NanoHostUndispatchedCleanupClaim,
} from './nanohost-cleanup-continuation.js';
import {
  nanoHostHarnessCompatibilityKey,
  nanoHostSandboxCompatibilityKey,
} from './nanohost-compatibility.js';
import { readConsumption, readCreateOccurrence } from './nanohost-create-journal.js';
import { CreateReceiptOutcomeSchema } from './nanohost-create-receipt.js';
import {
  readCreateReceiptSubject,
  settleCreatePreparationForCloseout,
  settleCreateReceipt,
} from './nanohost-create-settlement.js';
import {
  createNanoHostEffectRequest,
  nanoHostBackendSessionId,
  nanoHostIncarnationIdFromBackendSessionId,
  nanoHostSandboxId,
  nanoHostSandboxIdFromBackendSessionId,
} from './nanohost-effect-identity.js';
import {
  type AdmittedNanoHostHarnessTurnLifecycle,
  acknowledgeNanoHostHarnessResult,
  appendNanoHostRuntimeCheckVersion,
  claimNanoHostIdleCaptureDrain,
  claimNanoHostIdleSandboxDrain,
  copyNanoHostMeasuredHarnessIdentity,
  createNanoHostHarnessRuntime,
  deriveNanoHostAgentSessionCompatibilityKey,
  drainNanoHostHarnessAdmission,
  drainNanoHostSandboxAdmission,
  expireNanoHostHarnessQueuedOperation,
  fenceNanoHostSandboxRuntime,
  hasRc2SandboxParticipantClaim,
  initializeNanoHostRuntimeCheckVersions,
  inspectNanoHostAgentSessionContinuity,
  markNanoHostHarnessOperationUnknown,
  NANO_HOST_HARNESS_RESULT_BUDGET_MS,
  type NanoHostAgentSessionContinuityInspection,
  type NanoHostHarnessCommand,
  type NanoHostHarnessOperation,
  type NanoHostHarnessResult,
  type NanoHostHarnessResultSettlement,
  type NanoHostIdleSandboxAuthority,
  openNanoHostAgentSessionBinding,
  type PreparedNanoHostHarnessOperation,
  prepareNanoHostHarnessOperation,
  queueNanoHostHarnessOperation,
  readConsumedNanoHostHarnessResult,
  readIdleSandboxHarnesses,
  readNanoHostHarnessCloseReceiver,
  readNanoHostIdleCloseAuthority,
  readNanoHostThreadAgentSessionBinding,
  readUnboundNanoHostRetiredResident,
  readWarmClosingParticipant,
  removeNanoHostSandboxRuntimeByBinding,
  restoreNanoHostSandboxAdmissionIfSafe,
  settleNanoHostHarnessOperation,
  type WriteNanoHostIdleSandboxLifecycle,
} from './nanohost-harness.js';
import {
  getNanoHostRuntimeTarget,
  NanoHostCleanupFencePendingError,
  NanoHostHarnessOutageError,
  NanoHostPhysicalAuthorityUnavailableError,
  requireStoredNanoHostPhysicalEpoch,
} from './nanohost-runtime-target.js';
import {
  NanoHostEffectNotEnqueuedError,
  type NanoHostEffectOperation,
  type NanoHostSessionDispatch,
  type NanoHostSessionEffectRequest,
} from './nanohost-session-dispatch.js';
import type { NanoHostEnvironmentRead } from './native-environment.js';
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
import { assertCurrentWorkerProviderCredentialBinding } from './worker-credential-authority.js';
import {
  requireWorkerCredentialCheckValues,
  type WorkerCredentialCheckValues,
} from './worker-credential-guard.js';
import {
  createWorkerEnvironmentRuntimeEffects,
  parseNanoHostImageInspection,
  type WorkerStorageInspector,
} from './worker-environment-runtime-effects.js';
import type {
  NanoHostContextPackageImport,
  WorkerGovernanceAgentSessionContinuityDisposition,
  WorkerGovernanceAgentSessionContinuityInput,
  WorkerGovernanceBackend,
  WorkerGovernanceBackendSessionIdentity,
  WorkerGovernanceEvidenceRecord,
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
  endWorkerTurnJournalRelease,
  endWorkerTurnJournalStep,
  hasCompletedWorkerTurnCollection,
  NanoHostStartupRefused,
  WorkerGovernanceTurnExecutor,
  type WorkerGovernanceTurnExecutorOptions,
} from './worker-governance-turn-executor.js';
import { requireMatchingWorkerReleaseIdentity } from './worker-release-identity.js';
import {
  mergeWorkerStorageTargets,
  requireWorkspaceCollectionAttachment,
  type WorkspaceCollectionAttachment,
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
  listWorkerStorageBindings,
  markWorkerStorageAttachmentUnknown,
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
> & { readonly workerStorageBinding: WriteNanoHostStorageTransition } & Partial<
    Pick<
      NanoHostOwnerBinding,
      | 'readWorkerCompletion'
      | 'commitCleanupOnly'
      | 'withCreatePlacement'
      | 'verifyCollectionAttachment'
      | 'withCollectionAttachment'
      | 'readWorkspaceCaptureAnchors'
      | 'readCleanupOnly'
      | 'readCleanupBackend'
      | 'withCleanupOnlyCarriage'
      | 'withHarnessCommand'
    >
  >;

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
        readonly readWorkerCompletion?: NonNullable<
          Parameters<typeof waitForWorkerControlFinalStatus>[2]
        >;
        readonly writeStorageAttachment?: WriteNanoHostStorageAttachment;
        readonly harnessTurnLifecycle?: AdmittedNanoHostHarnessTurnLifecycle;
        readonly idleSandbox?: AdmittedNanoHostIdleSandbox;
        readonly advanceIdleCleanup?: (selection: IdleCleanupSelection) => Promise<void>;
      }
    | undefined;
}

/** Shared real-worker lifecycle selected from NanoCore runtime configuration. */
export interface ConfiguredWorkerLifecycleRuntime {
  /** Joins private access on the exact pending or active Turn; installs no handler. */
  readonly acquireHarnessLogin: (
    context: HarnessLoginContext,
    requestSignal: AbortSignal,
    currentCheck: () => Promise<void>,
    runGovernedDelivery: (exchangeSignal: AbortSignal) => Promise<void>,
    publishAffinity: (
      effect: {
        readonly receiptId: string;
        readonly materialGeneration: number;
        readonly accountId: string;
        /** Non-secret original governed proof retained only for replacement affinity. */
        readonly loginBinding?: Parameters<
          NonNullable<WorkerGovernanceBackend['deliverCredentialAccess']>
        >[0]['loginBinding'];
      },
      exchangeSignal: AbortSignal
    ) => Promise<void>,
    refresh?: Readonly<{ previousReceiptId: string; receiptId: string }>
  ) => Promise<{
    readonly accessToken: string;
    readonly accountId: string;
    readonly planType: string | null;
    readonly receiptId: string;
    readonly materialGeneration: number;
  }>;
  /** Reads the actual resume pair carried by this authenticated current backend session. */
  readonly readHarnessLoginNativeResume: (
    context: HarnessLoginContext
  ) => WorkerGovernanceNativeResume | null;
  /** Reads the original preparation attached to this live first supply. */
  readonly readHarnessLoginSelection: (
    context: HarnessLoginContext
  ) => PreparedHarnessLoginSelection | null;
  /** Returns the last privately acknowledged receipt for this exact current consumer. */
  readonly readCompletedHarnessLoginSupply: (
    context: HarnessLoginContext
  ) => Readonly<Pick<InitialHarnessLoginAccess, 'receiptId' | 'materialGeneration'>>;
  /** Acknowledges external completion, then joins the original governed receipt and any affinity effect. */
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
    setLaunchCheck?: (
      check: () => void,
      attachment?: WorkspaceCollectionAttachment,
      launch?: NanoHostHarnessCarriageLaunch
    ) => void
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
  /** Cleans one exact durable backend identity during restart or online recovery. */
  readonly cleanupBackendSession: (
    identity: WorkerGovernanceBackendSessionIdentity
  ) => Promise<void>;
  /** Returns only definite deletion or scoped absence for an acknowledged recovery claim. */
  readonly cleanupClaimedBackendSession: (
    identity: WorkerGovernanceBackendSessionIdentity,
    carriage: NanoHostCleanupSelection
  ) => Promise<NanoHostClaimedCleanupResult>;
  /** Selects the first fixed cleanup command from the existing local bridge state. */
  readonly firstClaimedCleanupOperation: (
    identity: WorkerGovernanceBackendSessionIdentity
  ) => Promise<'bridge.close' | 'sandbox.delete'>;
  readonly cleanupPreparation: WorkerGovernanceTurnExecutorOptions['cleanupPreparation'];
  /** Joins the original Workspace release to the admitted Core recovery writer. */
  readonly releaseRecoveryScopes?: (
    attemptId: string,
    fenceRef: string,
    readyBinding?: true
  ) => Promise<void>;
  /** Registers only the original delete result and never queues a command. */
  readonly inspectDetachedStorage?: WorkerStorageInspector;
  readonly restoreClaimedCleanupResult: (
    session: WorkerBackendSessionRecord,
    occurrence: NanoHostCleanupOccurrence,
    accept: (proof: Extract<NanoHostClaimedCleanupResult, { kind: 'deleted' }>) => Promise<void>,
    observeUnknown?: () => Promise<void>
  ) => Promise<void>;
  readonly awaitPreparedBackendCleanup: (
    identity: WorkerGovernanceBackendSessionIdentity
  ) => Promise<void>;
  /** Reports live lifecycle ownership before scheduler recovery can take over a Turn. */
  readonly isTurnExecutionActive: (turnId: string) => boolean;
  /** Prepares original results and reports exact Core idle ownership without physical contact. */
  readonly prepareBackendCleanup: (identity: WorkerGovernanceBackendSessionIdentity) => boolean;
  /** Restores and closes one worker whose final status and K8b commitment recovery verified. */
  readonly reconcileAcceptedFinalStatus: (
    session: WorkerBackendSessionRecord,
    commitment: NanoHostAcceptedFinalCommitment,
    undispatchedClaim?: NanoHostUndispatchedCleanupClaim
  ) => Promise<{
    readonly status: 'cancelled' | 'completed' | 'failed' | 'interrupted';
    readonly turn: ReturnType<FsStore['getTurnById']>;
  }>;
  /** Reads the comparable bound of the current process-owned resident, when known. */
  readonly readNanoHostResidentTurnLimit: () => number | null;
  /** Sole production runtime target family. */
  readonly runtimeTargetKind: 'nanohost';
  /** Restores read-only access to one exact durable backend session. */
  readonly restoreBackendSession: (session: WorkerBackendSessionRecord) => Promise<void>;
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
  const readWorkerCompletion =
    nanoHostOwner?.state === 'ready'
      ? (nanoHostRecovery?.readWorkerCompletion ?? readNanoHostEnvironment)
      : readNanoHostEnvironment;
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
  const backendPolicyInterception:
    | (() => import('../policy/interception.js').PolicyInterception)
    | undefined =
    policyInterception ??
    (canBindAppDependencies
      ? () => {
          if (!boundAppDependencies) {
            throw new Error('Worker Policy interception is unavailable.');
          }
          return boundAppDependencies.policyInterception;
        }
      : undefined);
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
    async (agentSessionId, digest, retainedStorage, packageSnapshotId) => {
      if (!(turnExecutor instanceof WorkerGovernanceTurnExecutor)) {
        throw new Error('The self-check executor cannot record real native proof.');
      }
      await turnExecutor.recordNativeHandleDigest(
        sharedStore ?? new FsStore({ dataRoot: coreDb.dataRoot }),
        agentSessionId,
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
    backendPolicyInterception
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
  });
  const cleanupPreparation: WorkerGovernanceTurnExecutorOptions['cleanupPreparation'] =
    nanoHostOwner?.state === 'ready' &&
    nanoHostOwner.value.readWorkerCompletion &&
    nanoHostOwner.value.commitCleanupOnly
      ? async (attempt, authorize, now, finish, readyBinding, unenqueued) => {
          if (
            !finish &&
            attempt.phase === 'closed' &&
            attempt.terminalCause === 'turn-start-failed' &&
            attempt.operationId === null &&
            (await getControlStoreWorkerClient().cancelUntouchedPreparation(
              coreDb.dataRoot,
              attempt,
              authorize
            ))
          )
            return 'untouched-resident';
          return cleanupNanoHostPreparation(
            coreDb,
            {
              read: nanoHostOwner.value.read,
              readWorkerCompletion: nanoHostOwner.value.readWorkerCompletion!,
              commitCleanupOnly: nanoHostOwner.value.commitCleanupOnly!,
              ...(nanoHostOwner.value.readCleanupOnly
                ? { readCleanupOnly: nanoHostOwner.value.readCleanupOnly }
                : {}),
              ...(nanoHostOwner.value.withCleanupOnlyCarriage
                ? { withCleanupOnlyCarriage: nanoHostOwner.value.withCleanupOnlyCarriage }
                : {}),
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
          );
        }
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
                  agentSessionId: environmentPackage.scope.agentSessionId,
                  packageSnapshotId: environmentPackage.snapshotId,
                  requestId: environmentPackage.scope.requestId ?? null,
                  threadId: environmentPackage.scope.threadId,
                  turnId: environmentPackage.scope.turnId,
                  workspaceId: environmentPackage.scope.workspaceId,
                },
              },
              readWorkerCompletion
            ),
          backend,
          coreDb,
          readNanoHostEnvironment,
          admitNanoHostSubmission: nanoHostRecovery?.admitSubmission,
          commitNanoHostCloseout: nanoHostRecovery?.commitCloseout,
          cleanupTransferred: (identity, carriage) =>
            backend.cleanupClaimedBackendSession(identity, carriage),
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

  /** Restores the existing immutable package and read-only backend handle. */
  async function restoreDurableSession(
    session: WorkerBackendSessionRecord
  ): Promise<AgentEnvironmentPackage> {
    const workspaceDb = openAdmittedWorkspaceReadDb(coreDb.dataRoot, session.workspaceId);
    let environmentPackage: AgentEnvironmentPackage;
    try {
      environmentPackage = requireAgentEnvironmentPackageSnapshot(
        workspaceDb,
        session.workspaceId,
        session.packageSnapshotId
      ).snapshot;
    } finally {
      workspaceDb.sqlite.close();
    }
    const admission = requireSchedulerExecutionAttemptAdmissionContext(coreDb, session.attemptId);
    if (
      !isDeepStrictEqual(environmentPackage.scope.triggerActor, admission.triggerActor) ||
      session.backendKind !== 'openshell' ||
      !sessionMatchesRuntimeImage(session, environmentPackage.runtime.image) ||
      session.workspaceHandoffState !== 'complete'
    ) {
      throw new Error('Restart backend session does not match its immutable runtime package.');
    }
    return environmentPackage;
  }

  return {
    ...(bindAppDependencies ? { bindAppDependencies } : {}),
    executionReconciler,
    acquireHarnessLogin: (...args) => backend.acquireHarnessLogin(...args),
    readHarnessLoginNativeResume: (context) => backend.readHarnessLoginNativeResume(context),
    readHarnessLoginSelection: (context) => backend.readHarnessLoginSelection(context),
    readCompletedHarnessLoginSupply: (context) => backend.readCompletedHarnessLoginSupply(context),
    completeHarnessLogin: (...args) => backend.completeHarnessLogin(...args),
    advanceIdleCleanup,
    captureArtifact: (input) => backend.captureArtifact(input),
    registerCredentialHelperComparisonValues: (lineage, receiptId, values, signal) =>
      backend.registerCredentialHelperComparisonValues(lineage, receiptId, values, signal),
    cleanupBackendSession: (identity) => backend.cleanupSession(identity),
    cleanupClaimedBackendSession: (identity, carriage) =>
      backend.cleanupClaimedBackendSession(identity, carriage),
    firstClaimedCleanupOperation: (identity) => backend.firstClaimedCleanupOperation(identity),
    cleanupPreparation,
    ...(nanoHostRecovery?.releaseTerminalScopes
      ? {
          releaseRecoveryScopes: async (
            attemptId: string,
            fenceRef: string,
            readyBinding?: true
          ) => {
            const attempt = requireSchedulerExecutionAttempt(coreDb, attemptId);
            const unsubmitted = attempt.deadline === null;
            if (attempt.disposition === 'accepted' || unsubmitted) {
              const workspace = openAdmittedWorkspaceReadDb(coreDb.dataRoot, attempt.workspaceId);
              try {
                const journal = sharedStore ?? new FsStore({ dataRoot: coreDb.dataRoot });
                if (unsubmitted)
                  await settleCreatePreparationForCloseout(journal, workspace, attempt);
                else if (/^sha256:[0-9a-f]{64}$/.test(fenceRef))
                  await getControlStoreWorkerClient().resolveCoveredWorkerCollectionLoss(
                    workspace,
                    attempt,
                    fenceRef
                  );
                await endWorkerTurnJournalRelease(journal, workspace, attempt.turnId, fenceRef, {
                  attemptId,
                });
              } finally {
                workspace.sqlite.close();
              }
            }
            await nanoHostRecovery.releaseTerminalScopes!(
              attemptId,
              fenceRef,
              readyBinding ? 'ready-binding' : unsubmitted ? 'unused-preparation' : 'recovery'
            );
          },
        }
      : {}),
    ...(nanoHostSessionDispatch
      ? {
          inspectDetachedStorage:
            createWorkerEnvironmentRuntimeEffects(nanoHostSessionDispatch).inspectStorage,
        }
      : {}),
    restoreClaimedCleanupResult: (session, occurrence, accept, observeUnknown) =>
      backend.restoreClaimedCleanupResult(session, occurrence, accept, observeUnknown),
    awaitPreparedBackendCleanup: (identity) => backend.awaitCleanupRecoveryResult(identity),
    isTurnExecutionActive: (turnId) => turnExecutor.isTurnExecutionActive(turnId),
    prepareBackendCleanup: (identity) => backend.prepareCleanupRecovery(identity),
    acceptNanoHostHarnessCommand: (command, signal, setLaunchCheck) =>
      backend.acceptHarnessCommand(command, signal, setLaunchCheck),
    acceptNanoHostHarnessResult: (result, settlement) =>
      backend.acceptHarnessResult(result, settlement),
    failNanoHostHarnessDelivery: (command, failure) =>
      backend.failHarnessDelivery(command, failure),
    readNanoHostResidentTurnLimit: () => backend.readResidentTurnLimit(),
    runtimeTargetKind: 'nanohost',
    reconcileAcceptedFinalStatus: async (session, commitment, undispatchedClaim) => {
      if (turnExecutor instanceof SimulatedTurnExecutor) {
        return turnExecutor.reconcileAcceptedFinalStatus(
          sharedStore ?? new FsStore({ dataRoot: coreDb.dataRoot }),
          session
        );
      }
      // K8b: one per-Turn claim covers package restore, capture, collection and closeout.
      return turnExecutor.runRestartCloseout(session.turnId, async (close) => {
        const environmentPackage = await restoreDurableSession(session);
        // K8b guarded read before publication-capable capture recovery and before its early return.
        const guardedRead = () => {
          const readback = requireNanoHostObservation(
            coreDb,
            (sqlite) => inspectAcceptedNanoHostFinalInDb(coreDb, sqlite, session.attemptId),
            readNanoHostEnvironment
          );
          if (!isDeepStrictEqual(readback, commitment))
            throw new Error('Restart closeout final proof changed after recovery inspection.');
        };
        guardedRead();
        const store = sharedStore ?? new FsStore({ dataRoot: coreDb.dataRoot });
        let captureDisposed = false;
        let collected = false;
        const db = openAdmittedWorkspaceReadDb(coreDb.dataRoot, session.workspaceId);
        try {
          // The capture helper repeats the guarded read just before each publication it writes. Each
          // publication's Workspace commit rechecks the same commitment under the proof hold (K8b).
          if (
            await hasPendingWorkspaceCapture(
              coreDb,
              db,
              session,
              environmentPackage,
              store,
              guardedRead,
              { attemptId: session.attemptId, commitment }
            )
          ) {
            const turn = store.getTurnById(session.turnId);
            if (
              turn.status === 'completed' ||
              turn.status === 'failed' ||
              turn.status === 'cancelled' ||
              turn.status === 'interrupted'
            )
              return { status: turn.status, turn };
            throw new WorkspaceCaptureRecoveryRequired(
              'Original Workspace capture requires durable recovery disposition.'
            );
          }
          captureDisposed = hasAbandonedWorkspaceCapture(db, session);
          collected = await hasCompletedWorkerTurnCollection(db, session);
        } finally {
          db.sqlite.close();
        }
        // A physically cleaned binding can finish closeout from retained proof.
        if (
          !['physical-cleaned', 'cleaned'].includes(session.state) &&
          !captureDisposed &&
          !collected
        )
          backend.restoreSession(environmentPackage, session.attemptId);
        const recoveredStatus = await close(
          store,
          environmentPackage,
          session,
          commitment,
          undispatchedClaim
        );
        return { status: recoveredStatus, turn: store.getTurnById(session.turnId) };
      });
    },
    restoreBackendSession: async (session) => {
      const environmentPackage = await restoreDurableSession(session);
      backend.restoreSession(environmentPackage, session.attemptId);
      if (turnExecutor instanceof WorkerGovernanceTurnExecutor) {
        await turnExecutor.bindNativeHandleRecorder(
          sharedStore ?? new FsStore({ dataRoot: coreDb.dataRoot }),
          environmentPackage
        );
      }
    },
    turnExecutor,
  };
}

type InitialHarnessLoginAccess = Awaited<
  ReturnType<ConfiguredWorkerLifecycleRuntime['acquireHarnessLogin']>
>;
type InitialHarnessLoginEffect = Parameters<
  Parameters<ConfiguredWorkerLifecycleRuntime['acquireHarnessLogin']>[4]
>[0];

/** One exchange in the existing session lifetime; only its HTTP owner holds the access value. */
interface InitialHarnessLoginExchange {
  readonly context: HarnessLoginContext;
  readonly pending: PendingNanoHostHarnessOperation | null;
  readonly refresh: Readonly<{ previousReceiptId: string; receiptId: string }> | null;
  readonly deadlineUnixMs: number;
  readonly deadlineMonotonicMs: number;
  timeout: NodeJS.Timeout | null;
  readonly controller: AbortController;
  currentCheck: (() => Promise<void>) | null;
  publishAffinity:
    | ((effect: InitialHarnessLoginEffect, exchangeSignal: AbortSignal) => Promise<void>)
    | null;
  resolveAccess: ((access: InitialHarnessLoginAccess) => void) | null;
  rejectAccess: ((error: Error) => void) | null;
  readonly external: Promise<void>;
  resolveExternal: (() => void) | null;
  rejectExternal: ((error: Error) => void) | null;
  settlement: Promise<void> | null;
  delivery: Promise<void> | null;
  completion: Promise<void> | null;
  completedSupply: Readonly<
    Pick<InitialHarnessLoginAccess, 'receiptId' | 'materialGeneration'>
  > | null;
  effect: InitialHarnessLoginEffect | null;
  verifySupply:
    | ((
        receiptRequired: boolean
      ) => import('../storage/vault-native-codecs.js').VaultReferenceRecord)
    | null;
  supplied: boolean;
  externalCompleted: boolean;
  completed: boolean;
  failure: Error | null;
}

/** One materialized Turn awaiting operations on the shared private Harness. */
interface NanoHostBackendTurnSession {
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
  readonly agentSessionCompatibilityKey: string;
  readonly agentSessionRuntimeBindingId: string;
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
  initialHarnessLogin: InitialHarnessLoginExchange | null;
  refreshHarnessLogin: InitialHarnessLoginExchange | null;
  turnStopSettlement: Promise<void> | null;
  readonly retainedStagingPaths: string[];
  terminalInspectionComplete: boolean;
  turnStarted: boolean;
}

/** One process-local waiter for an exact durable private Harness operation. */
interface PendingNanoHostHarnessOperation {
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
    readonly agentSessionId: string;
    readonly agentSessionRuntimeBindingId: string;
    readonly harnessBindingRef: string;
    readonly originPhysicalEpoch: string;
    readonly runtimeTargetId: string;
    readonly connectionGeneration: number | null;
    readonly expectedReferenceId: NativeThreadLogin['referenceId'];
    readonly observation?: WorkerGovernanceAgentSessionContinuityInput['loginDeparture'];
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
    readonly memberTurnover?: true;
    prepared?: PreparedNanoHostHarnessOperation;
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
      const db = openAdmittedWorkspaceReadDb(scope.dataRoot, scope.workspaceId);
      try {
        return await createExecutionStepJournalReader(db, owner).readExecution(ref);
      } finally {
        db.sqlite.close();
      }
    },
    async readInvocation(ref) {
      const db = openAdmittedWorkspaceReadDb(scope.dataRoot, scope.workspaceId);
      try {
        return await createExecutionStepJournalReader(db, owner).readInvocation(ref);
      } finally {
        db.sqlite.close();
      }
    },
    async readEndedSteps(ref) {
      const db = openAdmittedWorkspaceReadDb(scope.dataRoot, scope.workspaceId);
      try {
        return await createExecutionStepJournalReader(db, owner).readEndedSteps(ref);
      } finally {
        db.sqlite.close();
      }
    },
    async readLinkedInspections(ref) {
      const db = openAdmittedWorkspaceReadDb(scope.dataRoot, scope.workspaceId);
      try {
        return await createExecutionStepJournalReader(db, owner).readLinkedInspections(ref);
      } finally {
        db.sqlite.close();
      }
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
interface NanoHostAgentSessionCloseOwner {
  readonly inspection: NanoHostAgentSessionContinuityInspection;
  readonly memberTurnover?: true;
  readonly drain?: IdleSandboxCloseDrain;
  readonly loginDeparture?: WorkerGovernanceAgentSessionContinuityInput['loginDeparture'];
  pending: PendingNanoHostHarnessOperation | null;
}

/** One compatible physical Sandbox and Harness retained across AgentSessions and Turns. */
interface NanoHostSharedHarness {
  /** Immutable operating declaration consumed by every session.open on this Harness. */
  readonly maxActiveTurns: number;
  readonly bindings: Map<
    string,
    {
      readonly agentSessionCompatibilityKey: string;
      readonly agentSessionRuntimeBindingId: string;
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
    readonly agentSessionId: string;
    readonly agentSessionRuntimeBindingId: string;
  };
}

/** One compatible physical Sandbox and its single retained Integration bridge. */
interface NanoHostSharedSandbox {
  bridgeOpen: boolean;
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
    NanoHostAgentSessionContinuityInspection & { readonly lifecycleState: string }
  >;
  readonly bridgeOpen: boolean;
  readonly closeAgentSessions: boolean;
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
}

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
  private readonly agentSessionCloseOwners = new Map<string, NanoHostAgentSessionCloseOwner>();
  private readonly cleanupRecoveryResults = new Map<
    string,
    ReturnType<NonNullable<NanoHostSessionDispatch['expectResultOnly']>>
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
      agentSessionId: string,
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
    private readonly policyInterception?: () => import('../policy/interception.js').PolicyInterception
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

  /** Keeps serving reads inside the shared owner wait without moving an effect into it. */
  private async afterWorkerControlAcknowledgement<Value>(
    read: () => Value,
    signal?: AbortSignal
  ): Promise<Value> {
    return this.workerControlGateway
      ? this.workerControlGateway.afterWorkerControlAcknowledgement(read, signal)
      : read();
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
      reservation: { incarnationId, sandboxId: nanoHostSandboxId(incarnationId) },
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
          current.agentSessionId === identity.agentSessionId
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
    setLaunchCheck?: (
      check: () => void,
      attachment?: WorkspaceCollectionAttachment,
      launch?: NanoHostHarnessCarriageLaunch
    ) => void
  ): Promise<NanoHostHarnessCommand | null> {
    const bindingId = command.body.agentSessionRuntimeBindingId;
    const session = [...this.sessions.values()].find(
      (candidate) =>
        candidate.harnessInstanceId === command.harnessInstanceId &&
        candidate.pendingHarnessOperation?.operation === command.operation &&
        candidate.pendingHarnessOperation.sequence === command.sequence &&
        (typeof bindingId !== 'string' || candidate.agentSessionRuntimeBindingId === bindingId)
    );
    const closeOwner =
      !session && typeof bindingId === 'string'
        ? this.agentSessionCloseOwners.get(bindingId)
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
          idleClose.memberTurnover &&
          !this.readNanoHost((owner) =>
            readWarmClosingParticipant(owner, session.harnessInstanceId, prepared.command.body)
          )
        )
          throw new Error('NanoHost member close no longer matches the sealed original.');
        const departure = pending.closeDeparture;
        if (
          idleClose.memberTurnover &&
          departure?.expectedReferenceId &&
          !this.readWarmLoginReceipt(departure.agentSessionId, departure.expectedReferenceId)
        )
          throw new Error('NanoHost warm Login close has lost current authority.');
        const currentReceipt = this.readIdleCloseAuthority({
          harnessInstanceId: command.harnessInstanceId,
          harnessBindingRef: session.harnessBindingRef,
          agentSessionId: session.environmentPackage.scope.agentSessionId,
          agentSessionRuntimeBindingId: session.agentSessionRuntimeBindingId,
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
      await this.afterWorkerControlAcknowledgement(requireIdleClose, signal);
      if (idleClose.memberTurnover) setLaunchCheck?.(requireIdleClose);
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
            this.agentSessionCloseOwners.get(bindingId) !== closeOwner)
      ) {
        throw new Error(
          'NanoHost original native invocation allowance or current producer is unavailable.'
        );
      }
    };
    const mayLaunch = command.operation === 'turn.start' || command.operation === 'session.open';
    const launchOwner =
      this.nanoHostOwner?.state === 'ready' ? this.nanoHostOwner.value : undefined;
    const launchAttachment =
      session && mayLaunch && launchOwner?.withCollectionAttachment
        ? this.describeWorkspaceCollection(session, 'baseline').attachment
        : undefined;
    let launch: NanoHostHarnessCarriageLaunch | undefined;
    if (session && launchAttachment && launchOwner?.releaseRefusal) {
      const { body } = prepared.command;
      const { bindingRef } = child.carriage;
      if (!bindingRef || typeof body.agentSessionId !== 'string')
        throw new Error('NanoHost launch has no original Harness binding.');
      let turnStart: NanoHostHarnessCarriageLaunch['turnStart'];
      if (command.operation === 'turn.start') {
        const { workerControlTokenHash, inferenceTokenHash, capabilityTokenHash } = body;
        if (
          typeof workerControlTokenHash !== 'string' ||
          typeof inferenceTokenHash !== 'string' ||
          typeof capabilityTokenHash !== 'string'
        )
          throw new Error('NanoHost launch has no original Turn credential binding.');
        turnStart = {
          controlTokenHash: workerControlTokenHash,
          inferenceTokenHash,
          capabilityTokenHash,
        };
      }
      launch = {
        attemptId: session.attemptId,
        workspaceId: session.environmentPackage.scope.workspaceId,
        harnessInstanceId: command.harnessInstanceId,
        harnessBindingRef: bindingRef,
        operationId: command.operationId,
        sequence: command.sequence,
        bindingId: session.agentSessionRuntimeBindingId,
        agentSessionId: body.agentSessionId,
        providerBindings: session.providerBindings.map(
          ({
            declarationId,
            grantId,
            planId,
            vaultReferenceId,
            materialVersion,
            credentialKey,
          }) => ({
            declarationId,
            grantId,
            planId,
            vaultReferenceId,
            materialVersion,
            credentialKey,
          })
        ),
        ...(turnStart ? { turnStart } : {}),
      };
    }
    const requireCurrentCommand = () => {
      requireCurrentInvocation();
      if (launch && session) {
        if (session.turnStopSettlement !== null)
          throw new Error('NanoHost dispatched execution no longer has its live attempt.');
        for (const binding of session.providerBindings) this.assertProviderProfile(binding);
        return;
      }
      if (session && mayLaunch) {
        if (!launch) this.requireRc2ParticipantAdmission(session, true, prepared.command);
        if (!launchAttachment) this.workspaceCollectionIdentity(session, 'baseline');
        const { environmentPackage } = session;
        assertCurrentWorkerCredentialAuthority(this.coreDb, environmentPackage);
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
        if (!launch && command.operation === 'turn.start') {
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
        sqlite
          .prepare(`SELECT h.schema_version AS schemaVersion, b.schema_version AS bindingSchemaVersion,
          h.lifecycle_state AS harnessState,
          h.drain_state AS harnessDrain, s.lifecycle_state AS sandboxState,
          s.health_state AS sandboxHealth, s.drain_state AS sandboxDrain, s.cleanup_state AS sandboxCleanup
          FROM harness_instance_records h JOIN agent_session_runtime_bindings b
            ON b.harness_instance_id = h.harness_instance_id
          JOIN sandbox_runtime_records s ON s.sandbox_runtime_id = h.sandbox_runtime_id
          WHERE h.harness_instance_id = ? AND h.harness_binding_ref = ? AND h.operation_id = ? AND h.operation_sequence = ?
            AND h.operation_state = 'dispatched' AND b.agent_session_runtime_binding_id = ?
            AND b.agent_session_id = ?`)
          .get(
            command.harnessInstanceId,
            child.carriage.bindingRef,
            command.operationId,
            command.sequence,
            prepared.command.body.agentSessionRuntimeBindingId,
            prepared.command.body.agentSessionId
          )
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
    await this.afterWorkerControlAcknowledgement(() => {
      if (launch && session && launchOwner?.releaseRefusal)
        return launchOwner.releaseRefusal.withCarriage(
          session.sharedHarness.sandbox.sandboxIntegrationBindingRef,
          session.sharedHarness.sandbox.sandboxBindingRef,
          (fenced) => {
            if (fenced) throw new Error('NanoHost launch lost its original resident admission.');
            requireCurrentCommand();
          },
          launchAttachment,
          undefined,
          launch
        );
      if (!mayLaunch && launchOwner?.withHarnessCommand) {
        const { agentSessionId, agentSessionRuntimeBindingId } = prepared.command.body;
        const { bindingRef } = child.carriage;
        if (
          !bindingRef ||
          typeof agentSessionId !== 'string' ||
          typeof agentSessionRuntimeBindingId !== 'string'
        )
          throw new Error('NanoHost command has no original Harness binding.');
        return launchOwner.withHarnessCommand(
          {
            harnessInstanceId: command.harnessInstanceId,
            harnessBindingRef: bindingRef,
            operationId: command.operationId,
            sequence: command.sequence,
            bindingId: agentSessionRuntimeBindingId,
            agentSessionId,
          },
          requireCurrentInvocation
        );
      }
      return launchAttachment
        ? launchOwner!.withCollectionAttachment!(launchAttachment, requireCurrentCommand)
        : requireCurrentCommand();
    }, signal);
    if (mayLaunch) setLaunchCheck?.(requireCurrentCommand, launchAttachment, launch);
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
        await this.afterWorkerControlAcknowledgement(() => {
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
        }, signal);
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
      ? [...this.agentSessionCloseOwners.values()].find(
          (candidate) =>
            candidate.inspection.harnessInstanceId === command.harnessInstanceId &&
            candidate.pending?.operationId === command.operationId
        )
      : undefined;
    const pending = session?.pendingHarnessOperation ?? closeOwner?.pending;
    if (!pending) return;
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
      if (
        this.agentSessionCloseOwners.get(closeOwner.inspection.agentSessionRuntimeBindingId) ===
        closeOwner
      )
        this.agentSessionCloseOwners.delete(closeOwner.inspection.agentSessionRuntimeBindingId);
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
      ? [...this.agentSessionCloseOwners.values()].find(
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
            (consumed.close.agentSessionId === known.agentSessionId &&
              consumed.close.agentSessionRuntimeBindingId === known.agentSessionRuntimeBindingId))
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
    if (pending.coreIdleClose?.memberTurnover && departure && result.disposition === 'succeeded') {
      const installedEnvironment = listVaultInjectionReceipts(this.coreDb).filter(
        (receipt) =>
          receipt.agentSessionId === departure.agentSessionId &&
          receipt.custodyReleasedAt === null &&
          receipt.exposureClass === 'guest-direct-bytes' &&
          getVaultInjectionPlan(this.coreDb, receipt.planId)?.injectionVisibility === 'runtime-env'
      );
      for (const receipt of installedEnvironment) {
        if (!departure.completedAt)
          throw new Error('Warm environment cleanup has no original close clock.');
        await getControlStoreWorkerClient().vault(this.coreDb, 'receipt-custody-release', {
          receiptId: receipt.receiptId,
          agentSessionId: departure.agentSessionId,
          releasedAt: departure.completedAt,
        });
      }
    }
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
        agentSessionId: departure.agentSessionId,
        agentSessionRuntimeBindingId: departure.agentSessionRuntimeBindingId,
      };
    }
    if (pending.timeout) clearTimeout(pending.timeout);
    if (session?.pendingHarnessOperation === pending) session.pendingHarnessOperation = null;
    if (closeOwner?.pending === pending) {
      closeOwner.pending = null;
      if (
        this.agentSessionCloseOwners.get(closeOwner.inspection.agentSessionRuntimeBindingId) ===
        closeOwner
      )
        this.agentSessionCloseOwners.delete(closeOwner.inspection.agentSessionRuntimeBindingId);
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
      body.agentSessionId !== session.environmentPackage.scope.agentSessionId ||
      body.agentSessionRuntimeBindingId !== session.agentSessionRuntimeBindingId
    )
      throw new Error('NanoHost Login close receiver conflicts with its session.');
    const receiver = this.readNanoHost((owner) =>
      readNanoHostHarnessCloseReceiver(
        this.coreDb,
        {
          harnessInstanceId: session.harnessInstanceId,
          harnessBindingRef: session.harnessBindingRef,
          agentSessionId: session.environmentPackage.scope.agentSessionId,
          agentSessionRuntimeBindingId: session.agentSessionRuntimeBindingId,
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
        agentSessionId: session.environmentPackage.scope.agentSessionId,
        agentSessionRuntimeBindingId: session.agentSessionRuntimeBindingId,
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

  /** Returns the single current direct receipt for the original member and Login reference. */
  private readWarmLoginReceipt(agentSessionId: string, referenceId: string) {
    const matches = listVaultInjectionReceipts(this.coreDb).filter(
      (receipt) =>
        receipt.agentSessionId === agentSessionId &&
        receipt.attemptId !== null &&
        receipt.exposureClass === 'guest-direct-bytes' &&
        receipt.custodyReleasedAt === null &&
        receipt.revocationStatus === 'active' &&
        getVaultGrant(this.coreDb, receipt.grantId)?.vaultReferenceId === referenceId &&
        getVaultInjectionPlan(this.coreDb, receipt.planId)?.backendCapabilityRequirement ===
          'runtime-token:codex-login'
    );
    const receipt = matches.length === 1 ? matches[0] : undefined;
    if (!receipt?.attemptId || !this.readRuntimeConfig) return;
    try {
      const attempt = requireSchedulerExecutionAttempt(this.coreDb, receipt.attemptId);
      const plan = getVaultInjectionPlan(this.coreDb, receipt.planId);
      if (
        !attempt.inputRef ||
        attempt.agentSessionId !== agentSessionId ||
        plan?.packageSnapshotId !== attempt.inputRef
      )
        return;
      const db = openAdmittedWorkspaceReadDb(this.coreDb.dataRoot, attempt.workspaceId);
      try {
        const pkg = requireAgentEnvironmentPackageSnapshot(
          db,
          attempt.workspaceId,
          attempt.inputRef
        ).snapshot;
        const declaration = pkg.credentials.declarations.find(
          (item) =>
            item.visibility === 'runtime-token' &&
            item.consumer === 'codex-login' &&
            item.vaultGrantId === receipt.grantId
        );
        if (!declaration) return;
        const { reference } = assertCurrentWorkerCredentialAuthority(
          this.coreDb,
          pkg,
          () => new Date().toISOString(),
          declaration
        );
        if (
          reference.referenceId !== referenceId ||
          !reference.login ||
          reference.login.quarantined
        )
          return;
        const config = this.readRuntimeConfig();
        const workspace = config.workspaceConfigs.find(
          (entry) => entry.workspaceId === pkg.scope.workspaceId
        );
        if (!workspace) return;
        return this.policyInterception?.().allowsRoutineLoginClose({
          coreDb: this.coreDb,
          pkg,
          store: this.sharedStore ?? new FsStore({ dataRoot: this.coreDb.dataRoot }),
          serverDocument: config.openKitConfig.policy?.mediation,
          workspaceDocument: workspace.config.workspace.policy?.mediation,
        })
          ? receipt
          : undefined;
      } finally {
        db.sqlite.close();
      }
    } catch {
      // A failed authority read must select physical containment, never attest routine release.
      return;
    }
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
        const warmReceipt =
          pending.coreIdleClose?.memberTurnover && expectedReferenceId
            ? this.readWarmLoginReceipt(departure.agentSessionId, expectedReferenceId)
            : undefined;
        if (pending.coreIdleClose?.memberTurnover && !warmReceipt)
          throw new Error('Warm Login close requires its exact original custody receipt.');
        await getControlStoreWorkerClient().vault(
          db,
          'thread-login-remove',
          {
            workspaceId: departure.workspaceId,
            threadId: departure.threadId,
            agentSessionId: departure.agentSessionId,
            agentSessionRuntimeBindingId: departure.agentSessionRuntimeBindingId,
            harnessInstanceId: result.harnessInstanceId,
            runtimeTargetId: departure.runtimeTargetId,
            physicalEpoch: departure.originPhysicalEpoch,
            connectionGeneration,
            deadline: new Date(pending.deadlineUnixMs).toISOString(),
            operationId: result.operationId,
            sequence: result.sequence,
            completedAt,
            expectedReferenceId,
          },
          current
        );
        current();
        if (warmReceipt) {
          await getControlStoreWorkerClient().vault(
            this.coreDb,
            'receipt-custody-release',
            {
              receiptId: warmReceipt.receiptId,
              agentSessionId: departure.agentSessionId,
              releasedAt: completedAt,
            },
            current
          );
          current();
        }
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

  /** Restores one compatible persisted Sandbox and its single Integration bridge. */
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
    const row = this.readNanoHost(({ sqlite }) =>
      sqlite
        .prepare(
          `SELECT sandbox_runtime_id AS sandboxRuntimeId,
                runtime_target_id AS runtimeTargetId,
                sandbox_binding_ref AS sandboxBindingRef,
                sandbox_integration_binding_ref AS sandboxIntegrationBindingRef,
                image_digest AS imageDigest,
                max_active_turns AS maxActiveTurns,
                origin_physical_epoch AS originPhysicalEpoch,
                lifecycle_state AS lifecycleState,
                health_state AS healthState,
                drain_state AS drainState,
                cleanup_state AS cleanupState
         FROM sandbox_runtime_records WHERE sandbox_compatibility_key = ?`
        )
        .get(sandboxCompatibilityKey)
    ) as
      | {
          readonly cleanupState: string;
          readonly drainState: string;
          readonly healthState: string;
          readonly imageDigest: string;
          readonly maxActiveTurns: number;
          readonly lifecycleState: string;
          readonly originPhysicalEpoch: string;
          readonly runtimeTargetId: string;
          readonly sandboxBindingRef: string;
          readonly sandboxIntegrationBindingRef: string;
          readonly sandboxRuntimeId: string;
        }
      | undefined;
    if (!row) {
      return null;
    }
    if (
      row.runtimeTargetId !== runtimeTargetId ||
      row.originPhysicalEpoch !== currentPhysicalEpoch ||
      row.lifecycleState !== 'open' ||
      row.healthState !== 'ready' ||
      row.drainState !== 'accepting' ||
      row.cleanupState !== 'clean'
    ) {
      throw new Error('NanoHost persisted shared Sandbox is not reusable.');
    }
    const sandbox: NanoHostSharedSandbox = {
      bridgeOpen: true,
      providerComparisonValues: null,
      writerCleanupProved: false,
      imageDigest: row.imageDigest,
      maxActiveTurns: row.maxActiveTurns,
      originPhysicalEpoch: row.originPhysicalEpoch,
      runtimeTargetId: row.runtimeTargetId,
      sandboxBindingRef: row.sandboxBindingRef,
      sandboxId: nanoHostSandboxId(row.sandboxRuntimeId),
      sandboxCompatibilityKey,
      sandboxIntegrationBindingRef: row.sandboxIntegrationBindingRef,
      sandboxRuntimeId: row.sandboxRuntimeId,
      workerStorageBinding: this.readNanoHost((owner) =>
        requireAttachedWorkerStorageBinding(owner, row.sandboxBindingRef, runtimeTargetId)
      ),
    };
    this.sharedSandboxes.set(sandboxCompatibilityKey, sandbox);
    return sandbox;
  }

  /** Restores one exact persisted shared Harness without creating a second physical runtime. */
  private restoreSharedHarness(
    sandboxCompatibilityKey: string,
    harnessCompatibilityKey: string,
    runtimeTargetId: string,
    adapterId: string,
    adapterVersion: string,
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
    const row = this.readNanoHost(({ sqlite }) =>
      sqlite
        .prepare(
          `SELECT s.sandbox_runtime_id AS sandboxRuntimeId,
                s.runtime_target_id AS runtimeTargetId,
                s.sandbox_binding_ref AS sandboxBindingRef,
                s.image_digest AS imageDigest,
                s.max_active_turns AS sandboxMaxActiveTurns,
                s.origin_physical_epoch AS originPhysicalEpoch,
                s.sandbox_integration_binding_ref AS sandboxIntegrationBindingRef,
                s.lifecycle_state AS sandboxLifecycleState,
                s.health_state AS healthState,
                s.drain_state AS sandboxDrainState,
                s.cleanup_state AS cleanupState,
                h.harness_instance_id AS harnessInstanceId,
                h.harness_binding_ref AS harnessBindingRef,
                h.harness_compatibility_key AS harnessCompatibilityKey,
                h.adapter_id AS adapterId,
                h.adapter_version AS adapterVersion,
                h.max_open_sessions AS maxOpenSessions,
                h.max_active_turns AS maxActiveTurns,
                h.lifecycle_state AS harnessLifecycleState,
                h.drain_state AS harnessDrainState
         FROM sandbox_runtime_records s
         JOIN harness_instance_records h ON h.sandbox_runtime_id = s.sandbox_runtime_id
         WHERE s.sandbox_compatibility_key = ? AND h.harness_compatibility_key = ?`
        )
        .get(sandboxCompatibilityKey, harnessCompatibilityKey)
    ) as
      | {
          readonly adapterId: string;
          readonly adapterVersion: string;
          readonly cleanupState: string;
          readonly harnessBindingRef: string;
          readonly harnessCompatibilityKey: string;
          readonly harnessDrainState: string;
          readonly harnessInstanceId: string;
          readonly harnessLifecycleState: string;
          readonly healthState: string;
          readonly imageDigest: string;
          readonly maxActiveTurns: number;
          readonly maxOpenSessions: number;
          readonly originPhysicalEpoch: string;
          readonly runtimeTargetId: string;
          readonly sandboxDrainState: string;
          readonly sandboxBindingRef: string;
          readonly sandboxLifecycleState: string;
          readonly sandboxIntegrationBindingRef: string;
          readonly sandboxRuntimeId: string;
          readonly sandboxMaxActiveTurns: number;
        }
      | undefined;
    if (!row) {
      return null;
    }
    if (
      row.runtimeTargetId !== runtimeTargetId ||
      row.originPhysicalEpoch !== currentPhysicalEpoch ||
      row.adapterId !== adapterId ||
      row.adapterVersion !== adapterVersion ||
      row.maxOpenSessions !== Math.max(8, row.maxActiveTurns) ||
      !Number.isSafeInteger(row.maxActiveTurns) ||
      row.maxActiveTurns < 1 ||
      row.sandboxLifecycleState !== 'open' ||
      row.harnessLifecycleState !== 'open' ||
      row.healthState !== 'ready' ||
      row.sandboxDrainState !== 'accepting' ||
      row.harnessDrainState !== 'accepting' ||
      row.cleanupState !== 'clean'
    ) {
      throw new Error('NanoHost persisted shared Harness is not reusable.');
    }
    const sandbox = this.sharedSandboxes.get(sandboxCompatibilityKey) ?? {
      bridgeOpen: true,
      providerComparisonValues: null,
      writerCleanupProved: false,
      imageDigest: row.imageDigest,
      maxActiveTurns: row.sandboxMaxActiveTurns,
      originPhysicalEpoch: row.originPhysicalEpoch,
      runtimeTargetId: row.runtimeTargetId,
      sandboxBindingRef: row.sandboxBindingRef,
      sandboxId: nanoHostSandboxId(row.sandboxRuntimeId),
      sandboxCompatibilityKey,
      sandboxIntegrationBindingRef: row.sandboxIntegrationBindingRef,
      sandboxRuntimeId: row.sandboxRuntimeId,
      workerStorageBinding: this.readNanoHost((owner) =>
        requireAttachedWorkerStorageBinding(owner, row.sandboxBindingRef, runtimeTargetId)
      ),
    };
    this.sharedSandboxes.set(sandboxCompatibilityKey, sandbox);
    const sharedHarness: NanoHostSharedHarness = {
      maxActiveTurns: row.maxActiveTurns,
      adapterId,
      adapterVersion,
      bindings: new Map(),
      harnessBindingRef: row.harnessBindingRef,
      harnessCompatibilityKey: row.harnessCompatibilityKey,
      harnessInstanceId: row.harnessInstanceId,
      sandbox,
    };
    const bindings = this.readNanoHost(({ sqlite }) =>
      sqlite
        .prepare(
          `SELECT agent_session_id AS agentSessionId,
                agent_session_runtime_binding_id AS agentSessionRuntimeBindingId,
                agent_session_compatibility_key AS agentSessionCompatibilityKey,
                native_handle_digest AS nativeHandleDigest,
                next_turn_sequence AS nextTurnSequence
         FROM agent_session_runtime_bindings WHERE harness_instance_id = ?`
        )
        .all(row.harnessInstanceId)
    ) as Array<{
      readonly agentSessionCompatibilityKey: string;
      readonly agentSessionId: string;
      readonly agentSessionRuntimeBindingId: string;
      readonly nativeHandleDigest: string | null;
      readonly nextTurnSequence: number;
    }>;
    for (const binding of bindings) {
      sharedHarness.bindings.set(binding.agentSessionId, {
        agentSessionCompatibilityKey: binding.agentSessionCompatibilityKey,
        agentSessionRuntimeBindingId: binding.agentSessionRuntimeBindingId,
        nativeHandleDigest: binding.nativeHandleDigest,
        nextTurnSequence: binding.nextTurnSequence,
        runtimeCredentialValues: null,
      });
    }
    this.sharedHarnesses.set(mapKey, sharedHarness);
    return sharedHarness;
  }

  /** Restores one exact shared Harness and AgentSession binding from durable private records. */
  public restoreSession(environmentPackage: AgentEnvironmentPackage, attemptId: string): void {
    if (this.sessions.has(environmentPackage.snapshotId)) {
      return;
    }
    const provenance = this.requireDurableAgentSessionProvenance(environmentPackage, attemptId);
    const expectedSandboxKey = provenance.sandboxCompatibilityKey;
    const expectedHarnessKey = provenance.harnessCompatibilityKey;
    const expectedSessionKey = provenance.agentSessionCompatibilityKey;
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
    const binding = sharedHarness?.bindings.get(environmentPackage.scope.agentSessionId);
    if (!sharedHarness || !binding || binding.agentSessionCompatibilityKey !== expectedSessionKey) {
      throw new Error('NanoHost restart binding is missing or incompatible.');
    }
    this.sessions.set(environmentPackage.snapshotId, {
      agentSessionCompatibilityKey: expectedSessionKey,
      agentSessionRuntimeBindingId: binding.agentSessionRuntimeBindingId,
      environmentPackage,
      evidence: [],
      credentialReceipts: [],
      providerBindings: [],
      providerProtections: [],
      harnessBindingRef: sharedHarness.harnessBindingRef,
      harnessInstanceId: sharedHarness.harnessInstanceId,
      identity,
      attemptId: attemptId,
      nativeResume: null,
      harnessLoginSelection: null,
      nativeSessionReusable: false,
      recordNativeHandleDigest: null,
      pendingImports: [],
      runtimeCredentialValues: null,
      liveRouteTokens: null,
      runtimeCheckVersions: null,
      pendingHarnessOperation: null,
      initialHarnessLogin: null,
      refreshHarnessLogin: null,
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
    return (
      typeof this.deliverCredentialAccess === 'function' &&
      this.sessionDispatch?.supportsHarnessLogin?.() === true
    );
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
    const original = this.readNanoHost((native) =>
      getWorkerBackendSessionByPackage(native, environmentPackage.snapshotId)
    );
    if (original) return this.durableBackendSessionIdentity(original);
    const target = this.readNanoHost(({ sqlite }) =>
      sqlite
        .prepare(
          `SELECT target_id AS targetId, deployment_id AS deploymentId
         FROM nanohost_runtime_targets
         LIMIT 1`
        )
        .get()
    ) as { readonly deploymentId: string; readonly targetId: string } | undefined;
    if (!target) {
      throw new Error('Configured NanoHost RuntimeTarget is unavailable.');
    }
    return {
      agentSessionId: environmentPackage.scope.agentSessionId,
      backendKind: 'openshell',
      backendSessionId: nanoHostBackendSessionId(
        allocateEntityId('sbxi'),
        environmentPackage.snapshotId
      ),
      deploymentId: target.deploymentId,
      packageSnapshotId: environmentPackage.snapshotId,
      runtimeTargetId: target.targetId,
      stagingDirectoryRef: `server/runtime/worker-backend-sessions/${environmentPackage.snapshotId}`,
      transientProviderInstanceId: null,
    };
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
  public readThreadAgentSessionBinding(input: {
    readonly threadId: string;
    readonly workspaceId: string;
  }): { readonly agentSessionId: string } | null {
    return this.readNanoHost((native) => readNanoHostThreadAgentSessionBinding(native, input));
  }

  /** Proves retained continuity or retires the original incarnation through exact Stop. */
  public async prepareAgentSessionContinuity(
    input: WorkerGovernanceAgentSessionContinuityInput
  ): Promise<WorkerGovernanceAgentSessionContinuityDisposition> {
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
      [...this.agentSessionCloseOwners.values()].some(
        (owner) =>
          owner.pending?.closeDeparture?.expectedReferenceId != null &&
          owner.pending.closeDeparture.workspaceId === input.workspaceId &&
          owner.pending.closeDeparture.threadId === input.threadId
      );
    if (closing)
      throw new WorkerGovernanceCapacityUnavailableError(
        'The original Login close still owns Thread admission.'
      );
    const runtimeTargets = this.readNanoHost(({ sqlite }) =>
      sqlite
        .prepare(
          `SELECT predecessor_fenced AS predecessorFenced, ready, fresh_empty AS freshEmpty
         FROM nanohost_runtime_targets`
        )
        .all()
    ) as Array<{
      readonly freshEmpty: 0 | 1;
      readonly predecessorFenced: 0 | 1;
      readonly ready: 0 | 1;
    }>;
    if (
      runtimeTargets.length !== 1 ||
      runtimeTargets[0]?.predecessorFenced !== 1 ||
      runtimeTargets[0].ready !== 1 ||
      runtimeTargets[0].freshEmpty !== 1
    ) {
      throw new WorkerGovernanceCapacityUnavailableError(
        'The configured NanoHost RuntimeTarget is not ready for admission.'
      );
    }
    if (!input.reuseAllowed && this.nanoHostOwner && this.readThreadAgentSessionBinding(input))
      return this.retireAdmittedAgentSession(input);
    const retirement = input.environmentPackage
      ? this.inspectIncompatibleIdleSandbox(input.environmentPackage)
      : null;
    const widerRetirement =
      retirement && retirement !== 'capacity-saturated' && retirement.closeCleanupRequired;
    const replacesRequestedBinding =
      widerRetirement &&
      retirement.bindings.some((binding) => binding.agentSessionId === input.agentSessionId);
    if (widerRetirement) {
      if (!input.reuseAllowed || (!replacesRequestedBinding && input.admissionAttemptId)) {
        if (!input.admissionAttemptId || !input.admissionAgentSessionId) {
          throw new Error('NanoHost AgentSession retirement lacks admission lineage.');
        }
        const attempt = requireSchedulerExecutionAttempt(this.coreDb, input.admissionAttemptId);
        if (
          attempt.phase !== 'open' ||
          attempt.operationId !== null ||
          attempt.backendId !== this.id ||
          attempt.turnId !== input.environmentPackage!.scope.turnId ||
          attempt.agentSessionId !== input.admissionAgentSessionId ||
          attempt.workspaceId !== input.workspaceId ||
          attempt.threadId !== input.threadId ||
          input.environmentPackage!.scope.agentSessionId !== input.admissionAgentSessionId ||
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
        if (input.reuseAllowed) this.recognizeDurableAgentSessionProof(binding, retirement);
        else
          await this.handoffDurableAgentSessionProof(
            binding,
            binding.agentSessionId === input.agentSessionId
              ? input.recordNativeHandleDigest
              : undefined
          );
      }
      // Shared residency does not imply this Thread has a predecessor.
      // An admitted successor retires the resident only after acquiring its exact attempt.
      if (input.reuseAllowed && replacesRequestedBinding) return 'sandbox-replacement-required';
    }
    const inspection = replacesRequestedBinding
      ? null
      : this.readNanoHost((owner) =>
          inspectNanoHostAgentSessionContinuity(this.coreDb, input, owner)
        );
    const readOnlyReplacement =
      input.reuseAllowed &&
      input.environmentPackage !== undefined &&
      input.environmentPackage.scope.agentSessionId !== input.agentSessionId;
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
        retirement.bindings[0]!.agentSessionId !== input.agentSessionId &&
        retirement.sandboxCompatibilityKey ===
          nanoHostSandboxCompatibilityKey(input.environmentPackage)
          ? retirement.bindings[0]
          : undefined;
      if (readOnlyReplacement)
        return sequentialPredecessor ? 'sandbox-replacement-required' : 'absent';
      if (input.environmentPackage && input.admissionAttemptId) {
        if (sequentialPredecessor) {
          const result = await this.retireAdmittedAgentSession(
            input,
            sequentialPredecessor.agentSessionId
          );
          return result === 'closed' ? 'absent' : result;
        }
        const responsibleUserId = responsibleUserIdForActor(
          input.environmentPackage.scope.triggerActor
        );
        if (!responsibleUserId) throw new Error('Idle retirement lacks requester authority.');
        await input.beforeRetirementEffect?.();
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
      this.recognizeDurableAgentSessionProof(inspection);
      return 'sandbox-replacement-required';
    }
    // A binding that appeared during inspection still needs the original retirement proof.
    if (!input.reuseAllowed && this.nanoHostOwner) return this.retireAdmittedAgentSession(input);
    // Compatibility decides placement, never whether an already-accepted proof survives.
    if (input.recordNativeHandleDigest) {
      await this.handoffDurableAgentSessionProof(inspection, input.recordNativeHandleDigest);
    }
    if (
      !this.hasProcessLocalAgentSession(inspection) &&
      input.reuseAllowed &&
      input.environmentPackage !== undefined
    ) {
      this.restoreSameEpochIdleHarness(input.environmentPackage);
    }
    if (!input.reuseAllowed) {
      if (
        !input.environmentPackage ||
        !input.admissionAgentSessionId ||
        !input.admissionAttemptId ||
        input.environmentPackage.scope.agentSessionId !== input.admissionAgentSessionId ||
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
          ? { agentSessionId: input.agentSessionId, observation: input.loginDeparture }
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
    if (!this.hasProcessLocalAgentSession(inspection)) return 'sandbox-replacement-required';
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

  /**
   * Rehydrates the exact same-Epoch idle Harness using current package keys and the ready target Epoch.
   *
   * @param environmentPackage Current package whose sandbox and harness keys must match the surviving row.
   * @throws When a matching same-Epoch row exists but cannot restore its attachment or Harness.
   */
  private restoreSameEpochIdleHarness(environmentPackage: AgentEnvironmentPackagePreview): void {
    // Key equality is not operability. The existing capacity owner handles fenced residents.
    const sandboxCompatibilityKey = nanoHostSandboxCompatibilityKey(environmentPackage);
    const row = this.readNanoHost(({ sqlite }) =>
      sqlite
        .prepare(
          `SELECT origin_physical_epoch AS originPhysicalEpoch,
                runtime_target_id AS runtimeTargetId
         FROM sandbox_runtime_records WHERE sandbox_compatibility_key = ?
         AND lifecycle_state='open' AND health_state='ready' AND drain_state='accepting'
         AND cleanup_state='clean'`
        )
        .get(sandboxCompatibilityKey)
    ) as { readonly originPhysicalEpoch: string; readonly runtimeTargetId: string } | undefined;
    if (!row) {
      return;
    }
    const currentPhysicalEpoch = this.readCurrentPhysicalEpoch(row.runtimeTargetId);
    if (
      currentPhysicalEpoch === null ||
      requireStoredNanoHostPhysicalEpoch(row.originPhysicalEpoch) !== currentPhysicalEpoch
    ) {
      return;
    }
    this.restoreSharedHarness(
      sandboxCompatibilityKey,
      nanoHostHarnessCompatibilityKey(environmentPackage),
      row.runtimeTargetId,
      nanoHostAdapterId(environmentPackage),
      environmentPackage.agent.runtimeVersion
    );
  }

  /** Resolves a retained work slot only from one compatible resident Sandbox attachment. */
  public resolveResidentWorkerStorageWorkSlotRef(
    environmentPackage: AgentEnvironmentPackagePreview
  ): string | null {
    const responsibleUserId = responsibleUserIdForActor(environmentPackage.scope.triggerActor);
    if (!responsibleUserId) return null;
    const sandboxCompatibilityKey = nanoHostSandboxCompatibilityKey(environmentPackage);
    this.restoreSameEpochIdleHarness(environmentPackage);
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
  private hasProcessLocalAgentSession(
    inspection: NanoHostAgentSessionContinuityInspection
  ): boolean {
    const sharedHarness = [...this.sharedHarnesses.values()].find(
      (candidate) => candidate.harnessInstanceId === inspection.harnessInstanceId
    );
    if (!sharedHarness) return false;
    const binding = sharedHarness?.bindings.get(inspection.agentSessionId);
    return (
      binding?.agentSessionRuntimeBindingId === inspection.agentSessionRuntimeBindingId &&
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
      if (!hasIdleCleanupExecution(this.coreDb, anchor)) return false;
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
  private async handoffSandboxAgentSessionProofs(
    bindingRef: string,
    retirement?: Pick<
      NanoHostIdleSandboxEviction,
      'originPhysicalEpoch' | 'priorEpoch' | 'sandboxBindingRef'
    >
  ): Promise<void> {
    const bindings = this.readNanoHost(({ sqlite }) =>
      sqlite
        .prepare(`
      SELECT b.agent_session_id AS agentSessionId,
        b.agent_session_runtime_binding_id AS agentSessionRuntimeBindingId,
        h.harness_instance_id AS harnessInstanceId, h.harness_binding_ref AS harnessBindingRef,
        h.harness_compatibility_key AS harnessCompatibilityKey, b.native_handle_digest AS nativeHandleDigest
      FROM agent_session_runtime_bindings b JOIN harness_instance_records h ON h.harness_instance_id = b.harness_instance_id
      JOIN sandbox_runtime_records s ON s.sandbox_runtime_id = h.sandbox_runtime_id
      WHERE s.sandbox_binding_ref = ? AND b.native_handle_state = 'ready'
    `)
        .all(bindingRef)
    ) as Array<Omit<NanoHostAgentSessionContinuityInspection, 'reusable'>>;
    for (const binding of bindings) {
      const candidates = [...this.sessions.values()].filter(
        (session) =>
          session.agentSessionRuntimeBindingId === binding.agentSessionRuntimeBindingId &&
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
        await this.handoffDurableAgentSessionProof(
          { ...binding, reusable: false },
          undefined,
          retirement
        );
      }
    }
  }

  /** Completes Core handoff after known physical deletion; a failed transfer retains and fences its rows. */
  private async finishProvedSandboxCleanup(scope: NanoHostSharedSandbox): Promise<void> {
    try {
      await this.handoffSandboxAgentSessionProofs(scope.sandboxBindingRef);
      if (
        this.readNanoHost((owner) =>
          getWorkerStorageBindingForSandbox(owner, {
            sandboxBindingRef: scope.sandboxBindingRef,
          })
        )
      )
        await this.releaseWorkerStorageForSandbox(scope.sandboxBindingRef);
      await removeNanoHostSandboxRuntimeByBinding(this.harnessWriter(), scope.sandboxBindingRef);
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
      await this.fenceWorkerStorageForSandbox(scope.sandboxBindingRef);
      throw error;
    }
  }

  /** Selects bridge close only when that original bridge is still known. */
  public async firstClaimedCleanupOperation(
    identity: WorkerGovernanceBackendSessionIdentity
  ): Promise<'bridge.close' | 'sandbox.delete'> {
    if (this.livePartialMaterializations.has(identity.packageSnapshotId)) return 'sandbox.delete';
    const live = this.sessions.get(identity.packageSnapshotId);
    const bridge = live
      ? live.sharedHarness.sandbox.bridgeOpen
      : (await this.readCleanupBackend(identity)).bridge;
    return bridge ? 'bridge.close' : 'sandbox.delete';
  }

  /** Runs the original physical owner and returns its exact positive receipt evidence. */
  public async cleanupClaimedBackendSession(
    identity: WorkerGovernanceBackendSessionIdentity,
    carriage: NanoHostCleanupSelection
  ): Promise<NanoHostClaimedCleanupResult> {
    const selected = await this.readCleanupBackend(identity);
    const { anchor } = selected;
    if (!anchor) throw new Error('NanoHost recovery cleanup has no exact Native anchor.');
    if ('predecessor' in carriage) {
      const { predecessor, target } = carriage;
      if (
        target.physicalEpoch === anchor.originPhysicalEpoch ||
        predecessor.physicalEpoch !== anchor.originPhysicalEpoch
      )
        throw new NanoHostCleanupFencePendingError();
      const attempt = requireSchedulerExecutionAttempt(this.coreDb, anchor.attemptId);
      if (attempt.phase !== 'closing') throw new NanoHostCleanupFencePendingError();
      const requestId = createNanoHostEffectRequest(anchor, anchor.attemptId, 'sandbox.delete', {
        attemptId: anchor.attemptId,
        sandboxId: nanoHostSandboxIdFromBackendSessionId(anchor.backendSessionId),
      }).requestId!;
      const owner = this.nanoHostOwner?.state === 'ready' ? this.nanoHostOwner.value : undefined;
      const captureAnchors = async () =>
        owner?.readWorkspaceCaptureAnchors
          ? owner.readWorkspaceCaptureAnchors(anchor.sandboxBindingRef)
          : this.readNanoHost((reader) =>
              readNanoHostWorkspaceCaptureAnchors(reader, anchor.sandboxBindingRef)
            );
      const anchors = await captureAnchors();
      const snapshots = anchors.map((item) =>
        observeWorkspaceCaptureWrites(this.coreDb.dataRoot, item)
      );
      try {
        const pins = snapshots.map((snapshot) => snapshot.checkpoint());
        const assertOriginal = () => {
          carriage.assertCurrent();
          if (!pins.every((current) => current())) throw new NanoHostCleanupFencePendingError();
        };
        const verifyOriginal = async () => {
          await carriage.verifyCurrent();
          if (!isDeepStrictEqual(anchors, await captureAnchors()))
            throw new NanoHostCleanupFencePendingError();
          assertOriginal();
        };
        await verifyOriginal();
        await this.assertWorkspaceCaptureSettled(anchor.sandboxBindingRef, 'verify-receipt');
        const observed = await this.observeFencedSandboxStop(
          anchor,
          {
            original: { ...predecessor, deleteRequestId: requestId },
            observer: target,
            originalStorage: carriage.originalStorage,
          },
          assertOriginal,
          verifyOriginal
        );
        await verifyOriginal();
        // The absence owner must persist the exact Workspace Stop proof before M4 can fence.
        return observed;
      } finally {
        for (const snapshot of snapshots) snapshot.release();
      }
    }
    if (carriage.target.physicalEpoch !== anchor.originPhysicalEpoch) {
      if (!carriage.stopOccurrence) throw new NanoHostCleanupFencePendingError();
      const original = carriage.stopOccurrence;
      const observed = await this.observeFencedSandboxStop(
        anchor,
        { original, observer: carriage.target },
        carriage.assertCurrent,
        carriage.verifyCurrent
      );
      if (carriage.verifyCurrent) {
        await carriage.verifyCurrent();
        return observed;
      }
      const attempt = requireSchedulerExecutionAttempt(this.coreDb, anchor.attemptId);
      if (attempt.phase === 'closing') {
        carriage.assertCurrent();
        const fence = readAppliedNanoHostPhysicalEpochFence(
          this.coreDb,
          {
            deploymentId: original.deploymentId,
            runtimeTargetId: original.targetId,
            physicalEpoch: original.physicalEpoch,
            minimumGeneration: original.connectionGeneration,
          },
          attempt.fenceRef
        );
        if (!fence || fence.coveredGeneration >= carriage.target.connectionGeneration)
          throw new NanoHostCleanupFencePendingError();
        await commitClosingSchedulerAttemptFence(
          this.coreDb,
          schedulerExecutionCorrelation(attempt),
          fence.receipt.receiptDigest
        );
      }
      // This read-only arm does not release the physical claim or publish terminal cleanup.
      return observed;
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
          selected,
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

  /** Consumes a crash survivor's one exact delete reply under the authenticated original pin. */
  public async restoreClaimedCleanupResult(
    session: WorkerBackendSessionRecord,
    occurrence: NanoHostCleanupOccurrence,
    accept: (proof: Extract<NanoHostClaimedCleanupResult, { kind: 'deleted' }>) => Promise<void>,
    observeUnknown?: () => Promise<void>
  ): Promise<void> {
    if (
      !this.sessionDispatch?.expectResultOnly ||
      occurrence.physicalEpoch !== session.originPhysicalEpoch
    )
      throw new Error('NanoHost cleanup has no admitted original result-only owner.');
    const sandboxId = nanoHostSandboxIdFromBackendSessionId(session.backendSessionId);
    // Registration is synchronous for cleanup. The result can arrive only after listen.
    const result = this.sessionDispatch.expectResultOnly([
      {
        kind: 'sandbox.delete',
        originPhysicalEpoch: occurrence.physicalEpoch,
        requestId: occurrence.deleteRequestId,
        cleanupTarget: occurrence,
        ...(observeUnknown ? { consumeUnknown: observeUnknown } : {}),
        consumeResult: async (result) => {
          if (
            result.sandboxId !== sandboxId ||
            result.incarnationId !==
              nanoHostIncarnationIdFromBackendSessionId(session.backendSessionId) ||
            result.originPhysicalEpoch !== occurrence.physicalEpoch ||
            result.observingPhysicalEpoch !== occurrence.physicalEpoch ||
            result.state !== 'deleted' ||
            result.proofKind !== 'exact'
          )
            throw new Error('NanoHost retained cleanup result contradicts the original request.');
          const { resourceSummary: _diagnostic, ...physicalResult } = result;
          const exactStop = SandboxPhysicalStopResultSchema.parse({
            ...physicalResult,
            requestId: occurrence.deleteRequestId,
          });
          if (exactStop.state !== 'deleted' || exactStop.proofKind !== 'exact')
            throw new NanoHostCleanupFencePendingError();
          const attempt = requireSchedulerExecutionAttempt(this.coreDb, session.attemptId);
          await this.settleReopenedCreateCleanup(session, occurrence.deleteRequestId, result);
          await accept({
            kind: 'deleted',
            requestId: occurrence.deleteRequestId,
            ...(attempt.deadline === null ? {} : { exactStop }),
          });
        },
      },
    ]);
    void result.catch(() => undefined);
  }

  /** Records the result-only Delete on the original Workspace cleanup step before Native ACK. */
  private async settleReopenedCreateCleanup(
    session: WorkerBackendSessionRecord,
    requestId: string,
    result: Readonly<Record<string, unknown>>
  ): Promise<void> {
    const attempt = requireSchedulerExecutionAttempt(this.coreDb, session.attemptId);
    if (attempt.deadline !== null) return;
    const workspace = openAdmittedWorkspaceReadDb(this.coreDb.dataRoot, attempt.workspaceId);
    const scope = { dataRoot: workspace.dataRoot, workspaceId: workspace.workspaceId };
    const { resourceSummary: _diagnostic, ...physicalResult } = result;
    const digest = commandInputHash(physicalResult);
    let original: ExecutionInvocation;
    let intent: ExecutionJournalIntent;
    let existing: ExecutionInvocation | null;
    let consume: ExecutionJournalIntent;
    try {
      const create = readCreateOccurrence(workspace, attempt);
      if (!create) return;
      const execution = create.original.ref.execution;
      const rows = workspace.sqlite
        .prepare(`SELECT step_id AS stepId FROM control_execution_steps
          WHERE execution_id=? AND ordinal>?
            AND json_extract(control_json,'$.kind')='inspect-cleanup'
            AND json_extract(control_json,'$.attemptId')=?
            AND json_extract(invocation_json,'$.carriage.operation')='sandbox.delete'
            AND json_extract(invocation_json,'$.carriage.requestId')=? LIMIT 2`)
        .all(execution.executionId, create.ordinal, attempt.attemptId, requestId) as {
        stepId: string;
      }[];
      if (rows.length !== 1)
        throw new Error('NanoHost retained Delete has no unique journal step.');
      const ref = { execution, stepId: rows[0]!.stepId };
      original = readExecutionJournalInvocation(workspace, ref);
      if (
        original.control.operationId !== requestId ||
        original.carriage.bindingRef !== session.sandboxBindingRef
      )
        throw new Error('NanoHost retained Delete has conflicting lineage.');
      intent = readRetainedExecutionJournalIntent(workspace, ref);
      existing = readConsumption(workspace, intent);
      consume = existing
        ? readRetainedExecutionJournalIntent(workspace, existing.ref)
        : this.harnessConsumptionIntent(intent, digest);
    } finally {
      workspace.sqlite.close();
    }
    if (
      existing &&
      (!isDeepStrictEqual(existing.carriage, original.carriage) ||
        existing.control.attemptId !== attempt.attemptId ||
        existing.control.operationId !== requestId ||
        existing.control.fingerprint !==
          commandInputHash({ child: original.control.fingerprint, result: digest }) ||
        !isDeepStrictEqual(existing.control.inputRefs, [digest]) ||
        (existing.state !== 'intent' &&
          (existing.state !== 'completed' ||
            !isDeepStrictEqual(existing.control.outputRefs, [digest]))))
    )
      throw new Error('NanoHost retained Delete conflicts with its receipt consumption.');
    const store = this.sharedStore ?? new FsStore({ dataRoot: scope.dataRoot });
    if (original.state === 'intent') {
      await endWorkerTurnJournalStep(store, scope, intent, 'completed', [digest], consume);
    } else if (original.state === 'unknown' && original.control.outputRefs.length === 0) {
      if (!existing) await store.writeWorkspaceExecutionJournalIntent(scope.workspaceId, consume);
    } else if (
      original.state !== 'completed' ||
      !isDeepStrictEqual(original.control.outputRefs, [digest])
    ) {
      throw new Error('NanoHost retained Delete conflicts with its original outcome.');
    }
    if (existing?.state !== 'completed')
      await endWorkerTurnJournalStep(store, scope, consume, 'completed', [digest]);
  }

  /** Reads physical absence for one bound incarnation without settling its original cleanup. */
  private async observeFencedSandboxStop(
    session: WorkerBackendSessionRecord,
    observation: NonNullable<NanoHostSessionEffectRequest['stopObservation']>,
    assertCurrent: () => void,
    verifyCurrent?: () => Promise<void>
  ): Promise<Extract<NanoHostClaimedCleanupResult, { kind: 'epoch-fenced' }>> {
    const { original, observer } = observation;
    if (
      !this.sessionDispatch ||
      original.physicalEpoch !== session.originPhysicalEpoch ||
      original.targetId !== session.runtimeTargetId ||
      original.deploymentId !== session.deploymentId
    )
      throw new NanoHostCleanupFencePendingError();
    const request = createNanoHostEffectRequest(session, session.attemptId, 'sandbox.delete', {
      attemptId: session.attemptId,
      sandboxId: nanoHostSandboxIdFromBackendSessionId(session.backendSessionId),
    });
    if (request.requestId !== original.deleteRequestId)
      throw new NanoHostCleanupFencePendingError();
    await verifyCurrent?.();
    assertCurrent();
    const readOriginalStorage = () =>
      this.readNanoHost((owner) => {
        const attempt = requireSchedulerExecutionAttempt(this.coreDb, session.attemptId);
        const { create } =
          readCreateReceiptSubject(
            this.coreDb,
            attempt,
            (read) => read(owner.sqlite),
            original,
            true
          ) ?? {};
        if (
          !create ||
          create.connectionGeneration > original.connectionGeneration ||
          readNanoHostCreateReservationState(create.original.control, create.original.carriage) !==
            'requested'
        )
          return;
        const binding = getWorkerStorageBinding(owner, { storageRef: create.storageRef });
        if (
          !binding ||
          binding.workspaceId !== session.workspaceId ||
          binding.deploymentId !== session.deploymentId ||
          binding.runtimeTargetId !== session.runtimeTargetId ||
          binding.currentSandboxBindingRef !== session.sandboxBindingRef ||
          binding.attachmentGeneration !== create.generation ||
          binding.scopeDigest !== workerStorageScopeDigest(session.workspaceId) ||
          !['attached', 'unknown'].includes(binding.state)
        )
          return;
        return {
          storageRef: create.storageRef,
          scopeDigest: binding.scopeDigest,
          attachmentGeneration: create.generation,
        };
      });
    const originalStorage = observation.originalStorage ?? readOriginalStorage();
    const assertOriginalSelection = () => {
      assertCurrent();
      if (
        !observation.originalStorage &&
        !isDeepStrictEqual(readOriginalStorage(), originalStorage)
      )
        throw new NanoHostCleanupFencePendingError();
    };
    const { resourceSummary: _diagnostic, ...result } = requireNanoHostResultObject(
      await this.sessionDispatch.effect({
        ...request,
        stopObservation: { ...observation, ...(originalStorage ? { originalStorage } : {}) },
        beforeDelivery: async () => {
          await verifyCurrent?.();
          return assertOriginalSelection;
        },
        consumeResult: async () => {
          await verifyCurrent?.();
          assertOriginalSelection();
        },
        signal: AbortSignal.timeout(15_000),
      })
    );
    await verifyCurrent?.();
    assertOriginalSelection();
    const proof = SandboxPhysicalStopResultSchema.parse({
      ...result,
      requestId: request.requestId,
    });
    if (
      proof.state !== 'deleted' ||
      proof.proofKind !== 'epoch-fenced' ||
      proof.incarnationId !== request.input.incarnationId ||
      proof.sandboxId !== request.input.sandboxId ||
      proof.originPhysicalEpoch !== original.physicalEpoch ||
      proof.observingPhysicalEpoch !== observer.physicalEpoch ||
      !originalStorage ||
      !isDeepStrictEqual(proof.writerObservation, { ...originalStorage, state: 'detached' })
    )
      throw new NanoHostCleanupFencePendingError();
    const { identityId, deploymentId, targetId, connectionGeneration } = observer;
    return {
      kind: 'epoch-fenced',
      proof,
      observer: { identityId, deploymentId, targetId, connectionGeneration },
    };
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
        readonly selected?: ReturnType<typeof readNanoHostCleanupBackend>;
        readonly prove: (proof: NanoHostClaimedCleanupResult) => void;
      };
    }
  ): Promise<void> {
    const recovery = options?.recovery;
    recovery?.carriage.assertCurrent();
    const attemptId = this.requireAttemptId(identity.packageSnapshotId);
    const session = this.sessions.get(identity.packageSnapshotId);
    if (
      session &&
      ((session.initialHarnessLogin &&
        (!session.initialHarnessLogin.completed || !session.turnStarted)) ||
        (session.refreshHarnessLogin && !session.refreshHarnessLogin.completed))
    ) {
      this.failHarnessLoginDeliveries(session);
      if (!session.turnStarted)
        session.initialHarnessLogin?.pending?.reject(new Error('Native Login session is closing.'));
      await this.joinHarnessLoginDeliveries(session);
    }
    const selected = recovery?.selected ?? (await this.readCleanupBackend(identity));
    const { anchor, sandbox: durableSandbox } = selected;
    const closed =
      anchor && requireSchedulerExecutionAttempt(this.coreDb, attemptId).phase === 'closed';
    if (closed && options?.wholeSandbox && !recovery && !durableSandbox) {
      // A completed idle Stop is admissible recovery evidence; missing residency alone is not.
      if ((await this.idleCleanup.inspect(identity))?.kind === 'idle-deleted') return;
      throw new NanoHostCleanupFencePendingError();
    }
    if (
      anchor &&
      closed &&
      !recovery?.carriage.cleanupOnly &&
      hasIdleCleanupExecution(this.coreDb, anchor)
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
    const durableBackend = session || durableSandbox ? null : anchor;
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
      recovery?.carriage.captureReadOnly ? 'require-source-absent' : 'settle'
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
        anchor?.originPhysicalEpoch;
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
          scope.sandboxId === nanoHostSandboxIdFromBackendSessionId(identity.backendSessionId)
      );
      if (provedScope) {
        try {
          await this.finishProvedSandboxCleanup(provedScope);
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
          attempt.agentSessionId === identity.agentSessionId &&
          attempt.inputRef === identity.packageSnapshotId &&
          ['closing', 'closed'].includes(attempt.phase) &&
          ['unknown', 'not_accepted'].includes(attempt.disposition) &&
          attempt.operationId === null &&
          attempt.deadline === null &&
          !this.readNanoHost(({ sqlite }) =>
            sqlite
              .prepare('SELECT 1 FROM agent_session_runtime_bindings WHERE current_attempt_id = ?')
              .get(attemptId)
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
          (durableSandbox.lifecycleState !== 'failed' ||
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
      const agentSessionId = session?.environmentPackage.scope.agentSessionId;
      const closeUnprovedOwner =
        !!session &&
        session.turnStarted &&
        !session.terminalInspectionComplete &&
        !!session.cleanupOwnershipRequired &&
        !!agentSessionId &&
        session.sharedHarness.bindings.has(agentSessionId);
      // Draining forbids retaining reusable residency. An unsettled sibling also bars the rc2
      // whole Stop from serving as this member's disposition.
      const closeInspectedBinding =
        !!session &&
        session.turnStarted &&
        session.terminalInspectionComplete &&
        (!session.nativeSessionReusable ||
          !!options?.failedCloseout ||
          (await this.readCleanupBackend(identity)).sandbox?.drainState === 'draining') &&
        !!agentSessionId &&
        session.sharedHarness.bindings.has(agentSessionId);
      let widenCleanup = abandonedCapture || options?.wholeSandbox === true;
      let recheckSoleParticipant: (() => void) | undefined;
      const wantsMemberStop =
        closeUnprovedOwner ||
        closeInspectedBinding ||
        !(session?.turnStarted && session.terminalInspectionComplete);
      if (!widenCleanup && wantsMemberStop && session) {
        const resident = session.sharedHarness.sandbox;
        const member = session.environmentPackage.scope.agentSessionId;
        // Neither local close nor a process locator supplies physical member disposition in rc2.
        // Keep capture and routing evidence if the original cannot take the exact whole Stop.
        retainUnrecordedProof = true;
        recheckSoleParticipant = () =>
          this.requireRc2SoleParticipantStop(member, resident.sandboxBindingRef);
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
        try {
          const cleanupInput = {
            attemptId: attemptId,
            sandboxId:
              session?.sharedHarness.sandbox.sandboxId ??
              nanoHostSandboxIdFromBackendSessionId(identity.backendSessionId),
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
            requireNanoHostResultObject(retained.result);
            awaitingCleanupResult = false;
            if (retained.kind === 'sandbox.delete' && durableSandbox)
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
              await this.effect(
                identity,
                attemptId,
                'sandbox.delete',
                cleanupInput,
                durableSandbox?.originPhysicalEpoch
              );
            }
          } else {
            const proof = await this.deleteSandbox(
              identity,
              cleanupInput,
              session
                ? session.sharedHarness.sandbox.bridgeOpen
                : (await this.readCleanupBackend(identity)).bridge,
              durableSandbox?.originPhysicalEpoch,
              recovery?.carriage,
              options?.resumeAbandonedCapture,
              undefined,
              recheckSoleParticipant
            );
            if (proof) recovery?.prove(proof);
            if (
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
            await this.fenceWorkerStorageForSandbox(durableSandbox.sandboxBindingRef);
          }
          if (session) {
            session.nativeSessionReusable = false;
            this.forgetSharedSandbox(session.sharedHarness.sandbox.sandboxCompatibilityKey);
          }
          throw error;
        }
        if (session) {
          try {
            await this.finishProvedSandboxCleanup(session.sharedHarness.sandbox);
            retainUnrecordedProof = false;
          } catch (error) {
            retainUnrecordedProof = true;
            throw error;
          }
        } else if (durableSandbox) {
          await this.handoffSandboxAgentSessionProofs(durableSandbox.sandboxBindingRef);
          await this.releaseWorkerStorageForSandbox(durableSandbox.sandboxBindingRef);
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

  /** Checks exact durable backend keys, never a filesystem inventory or a replacement attachment. */
  private async assertWorkspaceCaptureSettled(
    sandboxBindingRef: string | null,
    mode: 'settle' | 'verify-receipt' | 'require-source-absent' = 'settle',
    admittedWorkspace?: WorkspaceDb
  ): Promise<Set<string>> {
    const disposed = new Set<string>();
    if (!sandboxBindingRef) return disposed;
    const owner = this.nanoHostOwner?.state === 'ready' ? this.nanoHostOwner.value : undefined;
    const anchors = owner?.readWorkspaceCaptureAnchors
      ? await owner.readWorkspaceCaptureAnchors(sandboxBindingRef)
      : this.readNanoHost((native) =>
          readNanoHostWorkspaceCaptureAnchors(native, sandboxBindingRef)
        );
    for (const anchor of anchors) {
      if (
        mode === 'require-source-absent' &&
        (await hasOriginalWorkspaceCaptureSource(this.coreDb.dataRoot, anchor))
      )
        throw new WorkspaceCaptureRecoveryRequired('Original Workspace capture is still present.');
      const admitted = isScopeAdmitted(this.coreDb.dataRoot, 'workspace', anchor.workspaceId);
      const originalReader =
        admitted &&
        admittedWorkspace?.workspaceId === anchor.workspaceId &&
        admittedWorkspace.dataRoot === this.coreDb.dataRoot
          ? admittedWorkspace
          : undefined;
      const db =
        originalReader ??
        (admitted
          ? openAdmittedWorkspaceReadDb(this.coreDb.dataRoot, anchor.workspaceId)
          : this.openRetiringWorkspaceDb(anchor.workspaceId));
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
        if (hasAbandonedWorkspaceCapture(db, anchor)) disposed.add(anchor.attemptId);
      } catch (error) {
        throw new WorkspaceCaptureRecoveryRequired(
          'Original Workspace capture proof is unavailable; recovery is required.',
          { cause: error }
        );
      } finally {
        if (!originalReader) db.sqlite.close();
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
    const request = createNanoHostEffectRequest(identity, attemptId, operation, input);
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
    await this.assertWorkspaceCaptureSettled(
      sandboxBindingRef,
      carriage?.captureReadOnly ? 'require-source-absent' : 'settle'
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
          sandboxId: nanoHostSandboxIdFromBackendSessionId(identity.backendSessionId),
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
          sandboxId: nanoHostSandboxIdFromBackendSessionId(identity.backendSessionId),
        },
        originPhysicalEpoch,
        candidate,
        carriage
      );
      return;
    }
    if (selection.action === 'result-only') {
      if (!this.sessionDispatch?.expectResultOnly)
        throw new Error('NanoHost result-only cleanup dispatcher is unavailable.');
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
      const result = this.sessionDispatch.expectResultOnly([
        {
          kind: operation,
          originPhysicalEpoch,
          requestId: intent.carriage.requestId,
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
                value.sandboxId !== nanoHostSandboxIdFromBackendSessionId(anchor.backendSessionId))
            )
              throw new Error(
                'Retained Sandbox delete result disagrees with its original binding.'
              );
            if (operation === 'sandbox.delete') return;
            const { resourceSummary: _diagnostic, stagingPath: _temporary, ...core } = value;
            await this.settleIdleCleanupJournal(
              intent,
              value.failureCode === 'effect_failed' ? 'failed' : 'completed',
              commandInputHash(core)
            );
          },
        },
      ]);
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
            await this.fenceWorkerStorageForSandbox(sandboxBindingRef);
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
      await this.handoffSandboxAgentSessionProofs(sandboxBindingRef, {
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
      } else {
        if (storage)
          await this.harnessTurnLifecycle()?.disposeIdleMembers({
            attemptId,
            expectedRevision: storage.revision,
          });
        await this.releaseWorkerStorageForSandbox(sandboxBindingRef, storage);
      }
      await removeNanoHostSandboxRuntimeByBinding(this.harnessWriter(), sandboxBindingRef);
      this.forgetSharedSandbox(resident.sandboxCompatibilityKey);
    } catch (error) {
      // The refusal already fences carriage. Preserve its exact attached writer for replay.
      if (refusal) throw error;
      await fenceNanoHostSandboxRuntime(this.harnessWriter(), {
        sandboxBindingRef,
        timestamp: new Date().toISOString(),
      });
      await this.fenceWorkerStorageForSandbox(sandboxBindingRef);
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
      if (!hasIdleCleanupExecution(this.coreDb, anchor))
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
      if (cleanupCarriage) return (await this.idleCleanup.inspect(identity)) ?? undefined;
      return;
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
      if (cleanupCarriage && operation === 'sandbox.delete') {
        if (result.sandboxId !== cleanupInput.sandboxId || result.state !== 'deleted')
          throw new Error('NanoHost cleanup result contradicts its original delete command.');
        const { requestId } = createNanoHostEffectRequest(
          identity,
          cleanupInput.attemptId,
          operation,
          cleanupInput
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
      pendingStorage.state !== 'reserved' ||
      pendingStorage.currentSandboxBindingRef !== null
    ) {
      throw new Error(
        'NanoHost live partial storage reservation does not match cleanup ownership.'
      );
    }
    this.requireCurrentBackendPhysicalEpoch(identity, partial.originPhysicalEpoch);
    partial.deleteDispatched = true;
    const input = { attemptId: partial.attemptId, sandboxId: partial.sandboxId };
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
    return carriage
      ? {
          kind: 'deleted',
          requestId: createNanoHostEffectRequest(
            identity,
            partial.attemptId,
            'sandbox.delete',
            input
          ).requestId!,
        }
      : undefined;
  }

  /** Releases an existing attachment after writer cleanup proof without reconstructing missing storage. */
  private async releaseWorkerStorageForSandbox(
    sandboxBindingRef: string,
    expected?: WorkerStorageBinding | null
  ): Promise<WorkerStorageBinding | null> {
    const binding = this.readNanoHost((owner) =>
      getWorkerStorageBindingForSandbox(owner, { sandboxBindingRef })
    );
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
    return await releaseWorkerStorageAttachment(
      this.coreDb,
      {
        attachmentGeneration: binding.attachmentGeneration,
        cleanupProved: true,
        expectedRevision: binding.revision,
        sandboxBindingRef,
        storageRef: binding.storageRef,
      },
      this.idleSandboxLifecycle()?.releaseStorage
    );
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
        (binding.state === 'reserved' ||
          binding.state === 'attached' ||
          binding.state === 'unknown') &&
        binding.currentAgentSessionId === session.agentSessionId &&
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

  /** Fences only one retained association after Sandbox cleanup becomes uncertain. */
  private async fenceWorkerStorageForSandbox(sandboxBindingRef: string): Promise<void> {
    const binding = this.readNanoHost((owner) =>
      getWorkerStorageBindingForSandbox(owner, { sandboxBindingRef })
    );
    if (!binding || binding.state === 'unknown') return;
    await markWorkerStorageAttachmentUnknown(
      this.coreDb,
      {
        attachmentGeneration: binding.attachmentGeneration,
        expectedRevision: binding.revision,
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
    // Compatible live residents share only the authored aggregate capacity. Closing Turns
    // retain their live reservation through output collection and the complete handoff.
    const eviction = this.inspectIncompatibleIdleSandbox(environmentPackage);
    if (eviction === 'capacity-saturated') return 'capacity-saturated';
    for (const binding of eviction?.bindings ?? []) {
      await this.handoffDurableAgentSessionProof(binding, undefined, eviction!);
    }
    return 'available';
  }

  private readIdleSandboxTarget(targetId: string): NanoHostIdleSandboxAuthority['target'] | null {
    const target = this.readNanoHost((owner) => getNanoHostRuntimeTarget(owner, targetId));
    if (!target?.ready || !target.predecessorFenced || !target.freshEmpty || !target.physicalEpoch)
      return null;
    const { identityId, deploymentId, connectionGeneration, physicalEpoch } = target;
    return { targetId, identityId, deploymentId, connectionGeneration, physicalEpoch };
  }

  /** An unresolved image-only preparation retains its own scope and holds no Sandbox slot. */
  private holdsSandboxSlot(attemptId: string): boolean {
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
          session.agentSessionId,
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

  /** Reads retained bindings in the original incarnation across all its Harnesses. */
  private retainedSandboxAgentSessions(sandboxBindingRef: string): string[] {
    return this.readNanoHost(({ sqlite }) =>
      sqlite
        .prepare(`SELECT b.agent_session_id FROM agent_session_runtime_bindings b
          JOIN harness_instance_records h ON h.harness_instance_id = b.harness_instance_id
          JOIN sandbox_runtime_records s ON s.sandbox_runtime_id = h.sandbox_runtime_id
          WHERE s.sandbox_binding_ref = ?`)
        .pluck()
        .all(sandboxBindingRef)
    ) as string[];
  }

  /** A member-specific request cannot cause the whole Stop to close a sibling. */
  private requireRc2SoleParticipantStop(agentSessionId: string, sandboxBindingRef: string): void {
    const retained = this.retainedSandboxAgentSessions(sandboxBindingRef);
    if (retained.length !== 1 || retained[0] !== agentSessionId)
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
    const resident = this.retainedSandboxAgentSessions(
      session.sharedHarness.sandbox.sandboxBindingRef
    );
    const member = session.environmentPackage.scope.agentSessionId;
    if ((requireOwn && resident.length !== 1) || resident.some((id) => id !== member)) {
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
            agentSessionId: member,
            bindingId: session.agentSessionRuntimeBindingId,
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
    forceRetirement = false
  ): NanoHostIdleSandboxEviction | 'capacity-saturated' | null {
    const desiredKey = nanoHostSandboxCompatibilityKey(environmentPackage);
    const runtimeTargetId = requireNanoHostRuntimeTargetId(this.planSession(environmentPackage));
    const sandboxes = this.readNanoHost(({ sqlite }) =>
      sqlite
        .prepare(
          `SELECT sandbox_runtime_id AS sandboxRuntimeId,
                sandbox_binding_ref AS sandboxBindingRef,
                sandbox_compatibility_key AS sandboxCompatibilityKey,
                origin_physical_epoch AS originPhysicalEpoch,
                lifecycle_state AS lifecycleState, health_state AS healthState,
                drain_state AS drainState, cleanup_state AS cleanupState,
                max_active_turns AS maxActiveTurns
         FROM sandbox_runtime_records
         WHERE runtime_target_id = ?
         ORDER BY sandbox_runtime_id`
        )
        .all(runtimeTargetId)
    ) as Array<{
      readonly cleanupState: string;
      readonly drainState: string;
      readonly healthState: string;
      readonly lifecycleState: string;
      readonly originPhysicalEpoch: string;
      readonly sandboxBindingRef: string;
      readonly sandboxCompatibilityKey: string;
      readonly sandboxRuntimeId: string;
      readonly maxActiveTurns: number;
    }>;
    const target = this.readIdleSandboxTarget(runtimeTargetId);
    if (!target?.physicalEpoch) return 'capacity-saturated';
    const currentPhysicalEpoch = target.physicalEpoch;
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
    if (sandboxes.length !== 1) {
      return 'capacity-saturated';
    }
    const sandbox = sandboxes[0]!;
    const sandboxOriginPhysicalEpoch = requireStoredNanoHostPhysicalEpoch(
      sandbox.originPhysicalEpoch
    );
    if (sandboxOriginPhysicalEpoch === 'pre-witness') return 'capacity-saturated';
    const priorEpoch = sandboxOriginPhysicalEpoch !== currentPhysicalEpoch;
    const processLocalSandbox =
      !priorEpoch &&
      this.sharedSandboxes.get(sandbox.sandboxCompatibilityKey)?.sandboxRuntimeId ===
        sandbox.sandboxRuntimeId;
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
      return 'capacity-saturated';
    }
    // A process cannot restore an empty physical resident's former private mounts. Retire it
    // through its original Stop rather than open a child on an unproved wipe after restart.
    const coldUnboundResident =
      !processLocalSandbox &&
      harnesses.every(
        (harness) => harness.openSessionCount === 0 && harness.activeTurnCount === 0
      ) &&
      this.retainedSandboxAgentSessions(sandbox.sandboxBindingRef).length === 0;
    const widenCleanup =
      !priorEpoch &&
      (alreadyDraining ||
        coldUnboundResident ||
        harnesses.some((harness) => harness.closeCleanupRequired));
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
    const replacesParticipant = this.retainedSandboxAgentSessions(sandbox.sandboxBindingRef).some(
      (agentSessionId) => agentSessionId !== environmentPackage.scope.agentSessionId
    );
    if (
      !forceRetirement &&
      !widenCleanup &&
      !replacesParticipant &&
      sandbox.sandboxCompatibilityKey === desiredKey &&
      processLocalSandbox
    ) {
      const activeBindings = this.readNanoHost(({ sqlite }) =>
        sqlite
          .prepare(`
        SELECT b.current_attempt_id AS attemptId, b.agent_session_runtime_binding_id AS bindingId
        FROM agent_session_runtime_bindings b JOIN harness_instance_records h
          ON h.harness_instance_id = b.harness_instance_id
        WHERE h.sandbox_runtime_id = ? AND b.lifecycle_state = 'active'
      `)
          .all(sandbox.sandboxRuntimeId)
      ) as Array<{ attemptId: string; bindingId: string }>;
      const nativeActive = harnesses.reduce((count, harness) => count + harness.activeTurnCount, 0);
      // An unowned/unknown active attempt is a fence, not evidence of a free operating slot.
      if (
        activeBindings.length !== nativeActive ||
        activeBindings.some(
          (binding) =>
            !liveSessions.some(
              (session) =>
                session.attemptId === binding.attemptId &&
                session.agentSessionRuntimeBindingId === binding.bindingId &&
                session.liveRouteTokens !== null
            )
        )
      ) {
        return 'capacity-saturated';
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
      if (heldAttempts.size >= capacity) return 'capacity-saturated';
      const selectedHarness = harnesses.find(
        (harness) =>
          harness.harnessCompatibilityKey === nanoHostHarnessCompatibilityKey(environmentPackage)
      );
      if (selectedHarness) {
        if (selectedHarness.activeTurnCount >= selectedHarness.maxActiveTurns)
          return 'capacity-saturated';
        const retainedThread = this.readNanoHost(({ sqlite }) =>
          sqlite
            .prepare(`
          SELECT 1 FROM agent_session_runtime_bindings
          WHERE harness_instance_id = ? AND workspace_id = ? AND thread_id = ? AND lifecycle_state <> 'closed'
        `)
            .get(
              selectedHarness.harnessInstanceId,
              environmentPackage.scope.workspaceId,
              environmentPackage.scope.threadId
            )
        );
        if (!retainedThread && selectedHarness.openSessionCount >= selectedHarness.maxOpenSessions)
          return 'capacity-saturated';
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
      return 'capacity-saturated';
    }
    if (
      priorEpoch &&
      this.coreDb.sqlite
        .prepare(
          "SELECT 1 FROM scheduler_execution_attempts WHERE binding_ref = ? AND phase <> 'closed' LIMIT 1"
        )
        .get(sandbox.sandboxBindingRef)
    )
      return 'capacity-saturated';
    const bindings = this.readNanoHost(({ sqlite }) =>
      sqlite
        .prepare(
          `SELECT b.agent_session_id AS agentSessionId,
                b.agent_session_runtime_binding_id AS agentSessionRuntimeBindingId,
                b.harness_instance_id AS harnessInstanceId,
                h.harness_binding_ref AS harnessBindingRef,
                h.harness_compatibility_key AS harnessCompatibilityKey,
                b.lifecycle_state AS lifecycleState,
                b.current_turn_id AS currentTurnId,
                b.current_attempt_id AS currentAttemptId,
                b.cleanup_state AS cleanupState,
                b.native_handle_state AS nativeHandleState,
                b.native_handle_digest AS nativeHandleDigest
         FROM agent_session_runtime_bindings b
         JOIN harness_instance_records h ON h.harness_instance_id = b.harness_instance_id
         WHERE h.sandbox_runtime_id = ?
         ORDER BY b.agent_session_runtime_binding_id`
        )
        .all(sandbox.sandboxRuntimeId)
    ) as Array<{
      readonly agentSessionId: string;
      readonly agentSessionRuntimeBindingId: string;
      readonly cleanupState: string;
      readonly currentAttemptId: string | null;
      readonly currentTurnId: string | null;
      readonly harnessBindingRef: string;
      readonly harnessCompatibilityKey: string;
      readonly harnessInstanceId: string;
      readonly lifecycleState: string;
      readonly nativeHandleState: string;
      readonly nativeHandleDigest: string | null;
    }>;
    if (
      bindings.some(
        (binding) =>
          binding.currentTurnId !== null ||
          binding.currentAttemptId !== null ||
          (!priorEpoch &&
            binding.lifecycleState !== 'closed' &&
            (binding.lifecycleState !== 'open' ||
              binding.cleanupState !== 'clean' ||
              this.agentSessionCloseOwners.has(binding.agentSessionRuntimeBindingId)))
      )
    ) {
      return 'capacity-saturated';
    }
    if (
      bindings.some((binding) =>
        this.coreDb.sqlite
          .prepare(
            `SELECT 1 FROM scheduler_execution_attempts a
             JOIN scheduler_admission_entries q
               ON q.queue_entry_id=a.queue_entry_id AND q.workspace_id=a.workspace_id
               AND q.thread_id=a.thread_id AND q.turn_id=a.turn_id
             WHERE a.agent_session_id = ?
               AND a.phase <> 'closed'
               AND NOT (a.workspace_id = ? AND a.thread_id = ? AND a.turn_id = ?
                 AND q.backend_id = ? AND a.phase = 'open' AND a.operation_id IS NULL)
             LIMIT 1`
          )
          .get(
            binding.agentSessionId,
            environmentPackage.scope.workspaceId,
            environmentPackage.scope.threadId,
            environmentPackage.scope.turnId,
            this.id
          )
      )
    ) {
      return 'capacity-saturated';
    }
    if (
      !forceRetirement &&
      !widenCleanup &&
      !replacesParticipant &&
      sandbox.sandboxCompatibilityKey === desiredKey &&
      !priorEpoch
    ) {
      return null;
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
    if (!retirementOwner || this.cleanupRecoveryResults.has(retirementOwner.packageSnapshotId)) {
      // The next admission can start retirement only if no live exact Stop producer already owns it.
      return 'capacity-saturated';
    }
    return {
      bindings: bindings.map((binding) => ({
        agentSessionId: binding.agentSessionId,
        agentSessionRuntimeBindingId: binding.agentSessionRuntimeBindingId,
        harnessBindingRef: binding.harnessBindingRef,
        harnessCompatibilityKey: binding.harnessCompatibilityKey,
        harnessInstanceId: binding.harnessInstanceId,
        lifecycleState: binding.lifecycleState,
        nativeHandleDigest:
          binding.nativeHandleState === 'ready' ? binding.nativeHandleDigest : null,
        reusable: false,
      })),
      bridgeOpen: this.sharedSandboxes.get(sandbox.sandboxCompatibilityKey)?.bridgeOpen ?? true,
      closeAgentSessions: processLocalSandbox && !forceRetirement && !widenCleanup,
      closeCleanupRequired: widenCleanup,
      originPhysicalEpoch: sandboxOriginPhysicalEpoch,
      retirementOwner,
      target,
      priorEpoch,
      sandboxBindingRef: sandbox.sandboxBindingRef,
      sandboxCompatibilityKey: sandbox.sandboxCompatibilityKey,
      sandboxId: nanoHostSandboxId(sandbox.sandboxRuntimeId),
      sandboxRuntimeId: sandbox.sandboxRuntimeId,
    };
  }

  /** Reads the exact incoming Core claim before retiring its resident. */
  private hasUnsubmittedRetirementClaim(
    admissionAttemptId: string,
    scope: Pick<IncomingRetirementClaim, 'agentSessionId' | 'workspaceId' | 'threadId' | 'turnId'>
  ): boolean {
    const attempt = requireSchedulerExecutionAttempt(this.coreDb, admissionAttemptId);
    return (
      attempt.phase === 'open' &&
      attempt.disposition === 'not_accepted' &&
      attempt.operationId === null &&
      attempt.deadline === null &&
      attempt.backendId === this.id &&
      attempt.agentSessionId === scope.agentSessionId &&
      attempt.workspaceId === scope.workspaceId &&
      attempt.threadId === scope.threadId &&
      attempt.turnId === scope.turnId
    );
  }

  /** A narrower direct-grant audience or lost holder authority requires physical containment. */
  private allowsRoutineDirectCredentialTurnover(
    original: AgentEnvironmentPackage,
    successor: AgentEnvironmentPackagePreview
  ): boolean {
    const direct = (pkg: AgentEnvironmentPackagePreview) =>
      pkg.credentials.declarations.filter(
        (declaration) =>
          declaration.visibility === 'runtime-file' || declaration.visibility === 'runtime-env'
      );
    const now = new Date().toISOString();
    try {
      for (const declaration of direct(original))
        assertCurrentWorkerCredentialAuthority(this.coreDb, original, () => now, declaration);
      return [...direct(original), ...direct(successor)].every(({ vaultGrantId }) => {
        const grant = getVaultGrant(this.coreDb, vaultGrantId);
        return (
          grant?.status === 'active' &&
          (grant.expiresAt === null || Date.parse(grant.expiresAt) > Date.parse(now)) &&
          grant.ownerScope === 'workspace' &&
          grant.workspaceId === successor.scope.workspaceId &&
          grant.lifetime === 'workspace' &&
          (grant.targetAgentId === null ||
            (grant.targetAgentId === original.agent.agentId &&
              grant.targetAgentId === successor.agent.agentId)) &&
          grant.targetAgentSessionId === null &&
          grant.targetCapabilityId === null
        );
      });
    } catch {
      return false;
    }
  }

  /** Joins the claimed successor to the exact idle predecessor before asking its retirement owner. */
  private async retireAdmittedAgentSession(
    input: WorkerGovernanceAgentSessionContinuityInput,
    predecessorId = input.agentSessionId
  ): Promise<WorkerGovernanceAgentSessionContinuityDisposition> {
    const { environmentPackage, admissionAttemptId, admissionAgentSessionId } = input;
    if (!environmentPackage || !admissionAttemptId || !admissionAgentSessionId)
      this.unavailableNanoHostRuntime();
    const { scope } = environmentPackage;
    if (
      !this.hasUnsubmittedRetirementClaim(admissionAttemptId, scope) ||
      admissionAgentSessionId === predecessorId ||
      scope.workspaceId !== input.workspaceId ||
      scope.threadId !== input.threadId ||
      scope.agentSessionId !== admissionAgentSessionId
    )
      this.unavailableNanoHostRuntime();

    const resident = this.inspectIncompatibleIdleSandbox(environmentPackage, true);
    if (!resident || resident === 'capacity-saturated') this.unavailableNanoHostRuntime();
    const store = this.sharedStore ?? new FsStore({ dataRoot: this.coreDb.dataRoot });
    const original = store.getAgentSession(predecessorId);
    if (
      original.workspaceId !== input.workspaceId ||
      (original.threadId !== input.threadId &&
        (resident.bindings.length !== 1 || input.loginDeparture !== undefined))
    )
      this.unavailableNanoHostRuntime();
    const originalSubject =
      original.threadId === input.threadId
        ? { ...input, agentSessionId: predecessorId }
        : {
            workspaceId: original.workspaceId,
            threadId: original.threadId,
            agentSessionId: predecessorId,
          };
    const predecessor = this.readNanoHost((owner) => {
      if (
        readNanoHostThreadAgentSessionBinding(owner, originalSubject)?.agentSessionId !==
        predecessorId
      )
        return null;
      // The physical-only cohort can prove A even when the reusable/local-close reader must refuse.
      return resident.closeCleanupRequired
        ? resident.bindings.find((binding) => binding.agentSessionId === predecessorId)
        : inspectNanoHostAgentSessionContinuity(this.coreDb, originalSubject, owner);
    });
    if (
      !predecessor?.nativeHandleDigest ||
      !resident.bindings.some(
        (binding) =>
          binding.agentSessionRuntimeBindingId === predecessor.agentSessionRuntimeBindingId &&
          binding.harnessInstanceId === predecessor.harnessInstanceId &&
          binding.harnessBindingRef === predecessor.harnessBindingRef &&
          binding.nativeHandleDigest === predecessor.nativeHandleDigest
      )
    )
      this.unavailableNanoHostRuntime();

    const proof = this.recognizeDurableAgentSessionProof(
      predecessor,
      resident.closeCleanupRequired ? resident : undefined
    );
    if (
      !proof ||
      original.environmentPackageSnapshotId !== proof.diagnostic.packageSnapshotId ||
      (original.nativeHandleDigest !== null &&
        original.nativeHandleDigest !== predecessor.nativeHandleDigest) ||
      !isDeepStrictEqual(original.retainedStorage, proof.retainedStorage)
    )
      this.unavailableNanoHostRuntime();

    const responsibleUserId = responsibleUserIdForActor(scope.triggerActor);
    if (!responsibleUserId) throw new Error('Idle retirement lacks requester authority.');
    const authorizeContributor = this.workerStorageAudienceAuthorizer(environmentPackage);
    const replacement = this.workerStorageReplacementSelection(
      environmentPackage,
      input.workerStorageChoice,
      responsibleUserId,
      authorizeContributor
    );
    const sandbox = this.sharedSandboxes.get(resident.sandboxCompatibilityKey);
    let departureReference = input.loginDeparture?.before.login?.referenceId;
    if (!input.loginDeparture && sandbox) {
      const db = openAdmittedWorkspaceReadDb(this.coreDb.dataRoot, original.workspaceId);
      try {
        departureReference = readHarnessLoginThread(db, original.threadId)?.login?.referenceId;
      } finally {
        db.sqlite.close();
      }
    }
    if (
      !resident.priorEpoch &&
      !resident.closeCleanupRequired &&
      resident.bindings.length === 1 &&
      sandbox &&
      sandbox.workerStorageBinding.contributors.every(authorizeContributor) &&
      (!departureReference || this.readWarmLoginReceipt(predecessorId, departureReference)) &&
      this.allowsRoutineDirectCredentialTurnover(proof.environmentPackage, environmentPackage) &&
      resident.sandboxCompatibilityKey === nanoHostSandboxCompatibilityKey(environmentPackage) &&
      predecessor.harnessCompatibilityKey === nanoHostHarnessCompatibilityKey(environmentPackage) &&
      this.hasProcessLocalAgentSession(predecessor) &&
      (!environmentPackage.credentials.declarations.some(
        (item) => item.visibility === 'runtime-file'
      ) ||
        this.sharedSandboxes.get(resident.sandboxCompatibilityKey)?.credentialMounts !==
          undefined) &&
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
      await this.handoffDurableAgentSessionProof(predecessor, undefined, resident);
      if (!this.hasUnsubmittedRetirementClaim(admissionAttemptId, scope))
        this.unavailableNanoHostRuntime();
      await this.closeDurableAgentSession(predecessor, undefined, input.loginDeparture, true);
      for (const harness of this.sharedHarnesses.values()) {
        if (harness.harnessInstanceId === predecessor.harnessInstanceId)
          harness.bindings.delete(predecessor.agentSessionId);
      }
      await this.clearPredecessorMountedCredentials(resident, predecessor.agentSessionId, {
        attemptId: admissionAttemptId,
        workspaceId: scope.workspaceId,
        threadId: scope.threadId,
        turnId: scope.turnId,
        agentSessionId: scope.agentSessionId,
      });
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
        ? { agentSessionId: predecessorId, observation: input.loginDeparture }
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
      readonly agentSessionId: string;
      readonly observation: NonNullable<
        WorkerGovernanceAgentSessionContinuityInput['loginDeparture']
      >;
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
    let priorEpochStop: Extract<NanoHostClaimedCleanupResult, { kind: 'epoch-fenced' }> | undefined;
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
          throw new NanoHostCleanupFencePendingError();
      };
      const session = eviction.retirementOwner;
      const fence = readAppliedNanoHostPhysicalEpochFence(
        this.coreDb,
        {
          deploymentId: eviction.target.deploymentId,
          runtimeTargetId: eviction.target.targetId,
          physicalEpoch: eviction.originPhysicalEpoch,
          minimumGeneration: 1,
        },
        null
      );
      if (!fence || fence.coveredGeneration >= eviction.target.connectionGeneration)
        throw new WorkerGovernanceCapacityUnavailableError(
          'Idle Sandbox retirement requires proof of absence for its original incarnation.'
        );
      const original = prepareNanoHostCleanupOccurrence(
        session,
        {
          ...eviction.target,
          connectionGeneration: fence.coveredGeneration,
          physicalEpoch: eviction.originPhysicalEpoch,
        },
        'sandbox.delete'
      );
      try {
        priorEpochStop = await this.observeFencedSandboxStop(
          session,
          { original, observer: eviction.target },
          assertOriginal
        );
        cleanupProved = true;
      } catch {
        throw new WorkerGovernanceCapacityUnavailableError(
          'Idle Sandbox retirement requires proof of absence for its original incarnation.'
        );
      }
    }
    // A completed handoff without a drain is already an inspectMaterializationCapacity outcome.
    // Refusal/crash here keeps that recoverable state; no physical cleanup has started.
    const closeBindings =
      eviction.closeAgentSessions ||
      (provedPredecessor !== undefined &&
        !eviction.priorEpoch &&
        !eviction.closeCleanupRequired &&
        eviction.bindings.every(
          (binding) =>
            binding.lifecycleState === 'closed' || this.hasProcessLocalAgentSession(binding)
        ));
    for (const binding of eviction.bindings)
      await this.handoffDurableAgentSessionProof(binding, undefined, eviction);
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
          workspaceId: environmentPackage.scope.workspaceId,
          threadId: environmentPackage.scope.threadId,
          turnId: environmentPackage.scope.turnId,
          packageSnapshotId: environmentPackage.snapshotId,
          backendId: this.id,
        },
        bindings: eviction.bindings.map((binding) => ({
          agentSessionId: binding.agentSessionId,
          agentSessionRuntimeBindingId: binding.agentSessionRuntimeBindingId,
          harnessInstanceId: binding.harnessInstanceId,
          harnessBindingRef: binding.harnessBindingRef,
          harnessCompatibilityKey: binding.harnessCompatibilityKey,
          lifecycleState: binding.lifecycleState,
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
    try {
      await this.assertWorkspaceCaptureSettled(eviction.sandboxBindingRef);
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
          if (binding.lifecycleState === 'closed') continue;
          try {
            await this.closeDurableAgentSession(
              binding,
              admitted
                ? {
                    target: eviction.target,
                    sandboxBindingRef: eviction.sandboxBindingRef,
                    claimedAt,
                  }
                : undefined,
              binding.agentSessionId === loginDeparture?.agentSessionId
                ? loginDeparture.observation
                : undefined
            );
          } catch (error) {
            const unknownClose = this.readNanoHost(({ sqlite }) =>
              sqlite
                .prepare(
                  `SELECT operation_id AS operationId FROM harness_instance_records
               WHERE harness_instance_id = ? AND harness_binding_ref = ?
                 AND operation = 'session.close' AND operation_state = 'unknown'
                 AND operation_id IS NOT NULL
                 AND json_extract(command_body_json, '$.agentSessionId') = ?
                 AND json_extract(command_body_json, '$.agentSessionRuntimeBindingId') = ?`
                )
                .get(
                  binding.harnessInstanceId,
                  binding.harnessBindingRef,
                  binding.agentSessionId,
                  binding.agentSessionRuntimeBindingId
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
              sharedHarness.bindings.delete(binding.agentSessionId);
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
        await this.deleteSandbox(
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
                agentSessionId: environmentPackage.scope.agentSessionId,
              }
            : undefined
        );
        cleanupProved = true;
      }
      if (
        eviction.priorEpoch &&
        !isDeepStrictEqual(this.readIdleSandboxTarget(eviction.target.targetId), eviction.target)
      )
        throw new NanoHostCleanupFencePendingError();
      if (priorEpochStop) {
        const writer = this.harnessTurnLifecycle();
        if (!writer || !originalStorageBinding) throw new NanoHostCleanupFencePendingError();
        await writer.disposeIdleMembers({
          attemptId: eviction.retirementOwner.attemptId,
          expectedRevision: originalStorageBinding.revision,
          priorEpoch: {
            stop: priorEpochStop.proof,
            observingGeneration: priorEpochStop.observer.connectionGeneration,
          },
        });
      }
      const releasedBinding = this.readNanoHost((owner) =>
        getWorkerStorageBindingForSandbox(owner, {
          sandboxBindingRef: eviction.sandboxBindingRef,
        })
      )
        ? await this.releaseWorkerStorageForSandbox(
            eviction.sandboxBindingRef,
            originalStorageBinding
          )
        : authorizedReplacementBinding
          ? this.readNanoHost((owner) =>
              getWorkerStorageBinding(owner, {
                storageRef: authorizedReplacementBinding.storageRef,
              })
            )
          : null;
      await removeNanoHostSandboxRuntimeByBinding(this.harnessWriter(), eviction.sandboxBindingRef);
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
      this.failHarnessLoginDeliveries(session);
      await this.joinHarnessLoginDeliveries(session);
      for (const stagingPath of session.retainedStagingPaths) {
        await removeNanoHostStagedExport(stagingPath).catch(() => undefined);
      }
      this.workerControlGateway?.unregisterSession(snapshotId);
      this.sessions.delete(snapshotId);
    }
    for (const binding of eviction.bindings) {
      const closeOwner = this.agentSessionCloseOwners.get(binding.agentSessionRuntimeBindingId);
      if (!closeOwner) continue;
      if (closeOwner.pending?.timeout) clearTimeout(closeOwner.pending.timeout);
      closeOwner.pending?.reject(error);
      closeOwner.pending = null;
      this.agentSessionCloseOwners.delete(binding.agentSessionRuntimeBindingId);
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
    let identity = this.planSession(environmentPackage);
    this.failedPreSandboxPreparations.delete(identity.packageSnapshotId);
    const image = environmentPackage.runtime.image;
    const sandboxCompatibilityKey = nanoHostSandboxCompatibilityKey(environmentPackage);
    const harnessCompatibilityKey = nanoHostHarnessCompatibilityKey(environmentPackage);
    const adapterId = nanoHostAdapterId(environmentPackage);
    const adapterVersion = environmentPackage.agent.runtimeVersion;
    const agentSessionCompatibilityKey = nanoHostAgentSessionCompatibilityKey(environmentPackage);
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
    const authorizeContributor = this.workerStorageAudienceAuthorizer(environmentPackage);
    const replacementSelection = this.workerStorageReplacementSelection(
      environmentPackage,
      choice,
      responsibleUserId,
      authorizeContributor
    );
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
    // Both resident refusal routes precede publication.
    // Every incoming reservation or effect requires its durable Core AgentSession, checkpoint, package and backend anchor.
    assertCurrentWorkspaceSources(environmentPackage, this.readRuntimeConfig, this.coreDb);
    if (sharedSandbox) {
      const resident = sharedSandbox;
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
        backendSessionId: nanoHostBackendSessionId(
          sharedSandbox.sandboxRuntimeId,
          environmentPackage.snapshotId
        ),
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
      const sandboxId = nanoHostSandboxId(incarnationId);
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
      const requestId = createNanoHostEffectRequest(
        identity,
        attemptId,
        'sandbox.create',
        createInput
      ).requestId!;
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
        // The Workspace owner acknowledges the request record before Native can see the reserve.
        const recorded = await store.writeWorkspaceExecutionJournalIntent(
          scope.workspaceId,
          requestIntent
        );
        if (recorded.state !== 'intent' || !recorded.control.authorityRefs.includes(requested))
          throw new Error('NanoHost Create reservation request is unavailable.');
        outbox = requestIntent;
        storageBinding = selectedChoice
          ? await reserveWorkerStorageAttachment(
              this.coreDb,
              {
                ...(selectedChoice.adjudicatedThreadIds
                  ? { adjudicatedThreadIds: selectedChoice.adjudicatedThreadIds }
                  : {}),
                agentSessionId: environmentPackage.scope.agentSessionId,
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
                agentSessionId: environmentPackage.scope.agentSessionId,
                authorizeContributor,
                deploymentId: identity.deploymentId,
                storageRef,
                ...(choice?.kind === 'fresh' ? { goalId: choice.goalId } : {}),
                layout: imageInspection.layout,
                purpose: 'work',
                responsibleUserId,
                runtimeTargetId: requireNanoHostRuntimeTargetId(identity),
                ...(choice?.kind === 'fresh' ? { taskId: choice.taskId } : {}),
                threadId: environmentPackage.scope.threadId,
                workspaceId: environmentPackage.scope.workspaceId,
              },
              attachment
            );
      } catch (error) {
        this.failedPreSandboxPreparations.add(identity.packageSnapshotId);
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
        if (!storageBinding.contributors.every(authorizeContributor)) {
          throw new WorkerStorageBindingError(
            'authorization_denied',
            'Worker storage contributor audience is no longer authorized.'
          );
        }
      } catch (error) {
        this.failedPreSandboxPreparations.add(identity.packageSnapshotId);
        await releaseWorkerStorageAttachment(
          this.coreDb,
          {
            attachmentGeneration: storageBinding.attachmentGeneration,
            cleanupProved: true,
            createOriginPhysicalEpoch: originPhysicalEpoch,
            expectedRevision: storageBinding.revision,
            storageRef: storageBinding.storageRef,
          },
          this.storageTransitionWriter()
        );
        throw error;
      }
      const sandboxResult = await this.effect(identity, attemptId, 'sandbox.create', createInput, {
        journal: outbox,
        originPhysicalEpoch,
        attachment: () =>
          this.storageAttachmentAdmission(
            identity,
            attemptId,
            originPhysicalEpoch,
            authorizeContributor
          ),
      });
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
        expectedRevision: storageBinding.revision,
        attemptId: attemptId,
        originPhysicalEpoch,
        sandboxId,
        storageRef: storageBinding.storageRef,
      });
      this.requireCurrentBackendPhysicalEpoch(identity, originPhysicalEpoch);
      const attempt = requireSchedulerExecutionAttempt(this.coreDb, attemptId);
      const predecessor = readReleasedSandboxRefusalPredecessor(this.coreDb, attempt, attemptId);
      const sandboxIdentity = predecessor
        ? createHash('sha256').update(attemptId).digest('hex').slice(0, 24)
        : sandboxCompatibilityKey.slice(0, 24);
      sharedSandbox = {
        bridgeOpen: false,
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
      .update(`${sharedHarness.harnessInstanceId}\0${environmentPackage.scope.agentSessionId}`)
      .digest('hex')
      .slice(0, 24);
    const agentSessionRuntimeBindingId = `session-binding-${privateIdentity}`;
    const existingBinding = sharedHarness.bindings.get(environmentPackage.scope.agentSessionId);
    if (
      existingBinding &&
      (existingBinding.agentSessionCompatibilityKey !== agentSessionCompatibilityKey ||
        existingBinding.agentSessionRuntimeBindingId !== agentSessionRuntimeBindingId)
    ) {
      throw new Error('NanoHost AgentSession is incompatible with its retained native binding.');
    }
    this.sessions.set(environmentPackage.snapshotId, {
      environmentPackage,
      evidence,
      credentialReceipts: [],
      providerBindings,
      providerProtections: [],
      agentSessionCompatibilityKey,
      agentSessionRuntimeBindingId,
      harnessBindingRef: sharedHarness.harnessBindingRef,
      harnessInstanceId: sharedHarness.harnessInstanceId,
      identity,
      attemptId: attemptId,
      nativeResume: context.nativeResume ?? null,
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
      initialHarnessLogin: null,
      refreshHarnessLogin: null,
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
          await this.readWorkspaceCollectionIdentity(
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
        agentSessionRuntimeBindingId: existingBinding.agentSessionRuntimeBindingId,
        imageDigest: sharedSandbox.imageDigest,
        timestamp: environmentPackage.createdAt,
      });
    }
    const cursorDb = openAdmittedWorkspaceReadDb(
      this.coreDb.dataRoot,
      environmentPackage.scope.workspaceId
    );
    let workspaceBaseCommits: Record<string, string> | undefined;
    try {
      const collection = await this.readWorkspaceCollectionIdentity(
        this.requireSession(environmentPackage.snapshotId),
        'materialize'
      );
      const cursor = readWorkspaceSnapshotCursor(cursorDb, collection);
      if (cursor) {
        const initial = readWorkspaceBaselineIdentity(cursorDb, collection);
        if (!initial)
          throw new WorkspaceCollectionError({
            outcome: 'recovery_required',
            cause: 'accepted_base_unknown',
          });
        const initialPackage = requireAgentEnvironmentPackageSnapshot(
          cursorDb,
          initial.workspaceId,
          initial.packageSnapshotId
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
    } finally {
      cursorDb.sqlite.close();
    }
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
    deliverRuntimeFiles?: () => Promise<void>
  ): Promise<void> {
    const session = this.requireSession(materialization.packageSnapshotId);
    this.assertProviderProtection(session);
    await this.readWorkspaceCollectionIdentity(session, 'baseline');
    const storage = this.readNanoHost((owner) =>
      getWorkerStorageBindingForSandbox(owner, {
        sandboxBindingRef: session.sharedHarness.sandbox.sandboxBindingRef,
      })
    );
    const authorizeContributor = this.workerStorageAudienceAuthorizer(session.environmentPackage);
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
    let binding = session.sharedHarness.bindings.get(
      session.environmentPackage.scope.agentSessionId
    );
    const opensNewBinding = !binding;
    let workspaceGitBaseline: unknown;
    if (!binding) {
      for (const mount of session.sharedHarness.sandbox.credentialMounts?.values() ?? []) {
        if (
          mount.holder !== null &&
          mount.holder !== session.environmentPackage.scope.agentSessionId
        )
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
        this.readNanoHost((native) => readNanoHostThreadAgentSessionBinding(native, receiver))
          ?.agentSessionId !== session.environmentPackage.scope.agentSessionId
      )
        throw new WorkerGovernanceCapacityUnavailableError(
          'The active Thread Login has no current native binding; inspection is required.'
        );
      this.requireRc2ParticipantAdmission(session, false);
      await openNanoHostAgentSessionBinding(this.harnessWriter(), {
        nativeEnvironment: session.environmentPackage.runtime.environment
          ? {
              agentId: session.environmentPackage.agent.agentId,
              ...session.environmentPackage.runtime.environment,
            }
          : undefined,
        agentSessionCompatibilityKey: session.agentSessionCompatibilityKey,
        agentSessionId: session.environmentPackage.scope.agentSessionId,
        agentSessionRuntimeBindingId: session.agentSessionRuntimeBindingId,
        effectiveSetupGeneration: 1,
        harnessInstanceId: session.harnessInstanceId,
        threadId: session.environmentPackage.scope.threadId,
        timestamp: new Date().toISOString(),
        workspaceId: session.environmentPackage.scope.workspaceId,
      });
      const retainedBinding = this.readNanoHost(({ sqlite }) =>
        sqlite
          .prepare(`SELECT runtime_env_check_versions_json AS versions
        FROM agent_session_runtime_bindings WHERE agent_session_runtime_binding_id=? AND harness_instance_id=? AND agent_session_id=?`)
          .get(
            session.agentSessionRuntimeBindingId,
            session.harnessInstanceId,
            session.environmentPackage.scope.agentSessionId
          )
      ) as { versions: string | null } | undefined;
      if (!retainedBinding) throw new Error('Original credential binding lineage is unavailable.');
      await initializeNanoHostRuntimeCheckVersions(this.harnessWriter(), {
        agentSessionRuntimeBindingId: session.agentSessionRuntimeBindingId,
        harnessInstanceId: session.harnessInstanceId,
        agentSessionId: session.environmentPackage.scope.agentSessionId,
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
          const opened = await this.queueAndWaitForHarnessOperation(session, 'session.open', {
            adapterId: session.sharedHarness.adapterId,
            maxActiveTurns: session.sharedHarness.maxActiveTurns,
            nativeEnvironment: session.environmentPackage.runtime.environment?.values,
            agentSessionCompatibilityKey: session.agentSessionCompatibilityKey,
            agentSessionId: session.environmentPackage.scope.agentSessionId,
            agentSessionRuntimeBindingId: session.agentSessionRuntimeBindingId,
            effectiveSetupGeneration: 1,
            resume: session.nativeResume,
            threadId: session.environmentPackage.scope.threadId,
            workspaceId: session.environmentPackage.scope.workspaceId,
          });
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
        agentSessionCompatibilityKey: session.agentSessionCompatibilityKey,
        agentSessionRuntimeBindingId: session.agentSessionRuntimeBindingId,
        nativeHandleDigest: openedReady ? (opened.nativeHandleDigest as string) : null,
        nextTurnSequence: 0,
        runtimeCredentialValues: session.runtimeCredentialValues,
      };
      session.sharedHarness.bindings.set(session.environmentPackage.scope.agentSessionId, binding);
      if (binding.nativeHandleDigest !== null) {
        await this.recordAcceptedNativeHandleDigest(session, binding.nativeHandleDigest);
      }
    } else {
      if (deliverRuntimeFiles)
        throw new Error('Mounted credential delivery requires a new NanoHost child.');
      await copyNanoHostMeasuredHarnessIdentity(this.harnessWriter(), {
        agentSessionRuntimeBindingId: session.agentSessionRuntimeBindingId,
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
          const inspected = await this.queueAndWaitForHarnessOperation(session, 'session.inspect', {
            agentSessionId: session.environmentPackage.scope.agentSessionId,
            agentSessionRuntimeBindingId: session.agentSessionRuntimeBindingId,
          });
          if (
            inspected.state !== 'open' ||
            inspected.cleanupState !== 'clean' ||
            inspected.nativeHandleState !== 'ready' ||
            inspected.nativeHandleDigest !== binding!.nativeHandleDigest
          ) {
            throw new Error('NanoHost resident AgentSession is not ready for its next Turn.');
          }
        }
      );
    }
    await this.ensureWorkspaceBaseline(session, workspaceDb, opensNewBinding, workspaceGitBaseline);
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
      scope.agentSessionId !== context.agentSessionId ||
      session.agentSessionRuntimeBindingId !== context.agentSessionRuntimeBindingId ||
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

  /** The original start budget is never restarted by an acquire or complete request. */
  private assertHarnessLoginCurrent(
    session: NanoHostBackendTurnSession,
    exchange: InitialHarnessLoginExchange
  ): void {
    if (
      exchange.failure ||
      exchange.controller.signal.aborted ||
      (exchange.refresh ? session.refreshHarnessLogin : session.initialHarnessLogin) !== exchange ||
      this.requireHarnessLoginSession(exchange.context) !== session ||
      (!exchange.completed &&
        (Date.now() >= exchange.deadlineUnixMs ||
          performance.now() >= exchange.deadlineMonotonicMs ||
          (exchange.refresh
            ? !session.initialHarnessLogin?.completed
            : !exchange.pending ||
              session.turnStarted ||
              session.pendingHarnessOperation !== exchange.pending ||
              exchange.pending.operation !== 'turn.start' ||
              exchange.pending.operationId === null ||
              Date.now() < exchange.pending.admittedUnixMs)))
    )
      throw new Error('Native Login original allowance is unavailable.');
  }

  /** Rejects access and external completion; cleanup joins delivery, never its own governing caller. */
  private failHarnessLoginDeliveries(session: NanoHostBackendTurnSession): void {
    this.failHarnessLoginExchange(session.initialHarnessLogin);
    this.failHarnessLoginExchange(session.refreshHarnessLogin);
  }

  private failHarnessLoginExchange(exchange: InitialHarnessLoginExchange | null): void {
    if (!exchange || exchange.completed || exchange.failure) return;
    if (exchange.timeout) clearTimeout(exchange.timeout);
    exchange.timeout = null;
    const error = new Error(
      'Native Login exchange did not complete; inspect its original outcome.'
    );
    exchange.failure = error;
    exchange.controller.abort();
    exchange.rejectAccess?.(error);
    exchange.rejectExternal?.(error);
    exchange.resolveAccess = null;
    exchange.rejectAccess = null;
    exchange.resolveExternal = null;
    exchange.rejectExternal = null;
    exchange.effect = null;
    exchange.currentCheck = null;
    exchange.publishAffinity = null;
    exchange.verifySupply = null;
  }

  /** Backend cleanup can be called by the failed governed delivery, so it joins only its backend child. */
  private async joinHarnessLoginDeliveries(session: NanoHostBackendTurnSession): Promise<void> {
    await session.initialHarnessLogin?.delivery?.catch(() => {});
    await session.refreshHarnessLogin?.delivery?.catch(() => {});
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

  /** Reads only this session's last positively completed supply, never a Worker-selected receipt. */
  public readCompletedHarnessLoginSupply(
    context: HarnessLoginContext
  ): Readonly<Pick<InitialHarnessLoginAccess, 'receiptId' | 'materialGeneration'>> {
    const session = this.requireHarnessLoginSession(context);
    const exchange = session.refreshHarnessLogin ?? session.initialHarnessLogin;
    if (
      !exchange?.completed ||
      !exchange.completedSupply ||
      !isDeepStrictEqual(exchange.context, context)
    )
      throw new Error('Native Login previous completion is unavailable.');
    this.assertHarnessLoginCurrent(session, exchange);
    return { ...exchange.completedSupply };
  }

  /** Starts one governed supply without resolving or joining the genuine pending turn.start. */
  public acquireHarnessLogin: ConfiguredWorkerLifecycleRuntime['acquireHarnessLogin'] = async (
    context,
    requestSignal,
    currentCheck,
    runGovernedDelivery,
    publishAffinity,
    refresh
  ) => {
    const session = this.requireHarnessLoginSession(context);
    const pending = refresh ? null : session.pendingHarnessOperation;
    const previous = session.refreshHarnessLogin ?? session.initialHarnessLogin;
    if (
      refresh
        ? !previous?.completed ||
          previous.completedSupply?.receiptId !== refresh.previousReceiptId ||
          refresh.previousReceiptId === refresh.receiptId
        : !!previous || session.turnStarted || pending?.operation !== 'turn.start'
    )
      throw new Error('Native Login acquire cannot replay or replace a live exchange.');
    const deadlineUnixMs =
      pending?.deadlineUnixMs ??
      Date.parse(requireSchedulerExecutionAttempt(this.coreDb, session.attemptId).deadline ?? '');
    const remaining = deadlineUnixMs - Date.now();
    if (!Number.isFinite(remaining) || remaining <= 0)
      throw new Error('Native Login original allowance is unavailable.');
    let resolveAccess!: (value: InitialHarnessLoginAccess) => void;
    let rejectAccess!: (error: Error) => void;
    const access = new Promise<InitialHarnessLoginAccess>((resolve, reject) => {
      resolveAccess = resolve;
      rejectAccess = reject;
    });
    let resolveExternal!: () => void;
    let rejectExternal!: (error: Error) => void;
    const external = new Promise<void>((resolve, reject) => {
      resolveExternal = resolve;
      rejectExternal = reject;
    });
    void access.catch(() => {});
    void external.catch(() => {});
    const exchange: InitialHarnessLoginExchange = {
      context: Object.freeze({ ...context }),
      pending,
      refresh: refresh ? Object.freeze({ ...refresh }) : null,
      deadlineUnixMs,
      deadlineMonotonicMs: pending?.deadlineMonotonicMs ?? performance.now() + remaining,
      timeout: null,
      controller: new AbortController(),
      currentCheck,
      publishAffinity,
      resolveAccess,
      rejectAccess,
      external,
      resolveExternal,
      rejectExternal,
      settlement: null,
      delivery: null,
      completion: null,
      completedSupply: null,
      effect: null,
      verifySupply: null,
      supplied: false,
      externalCompleted: false,
      completed: false,
      failure: null,
    };
    if (refresh) session.refreshHarnessLogin = exchange;
    else session.initialHarnessLogin = exchange;
    const abort = () => {
      if (exchange.completed) return;
      this.failHarnessLoginExchange(exchange);
      pending?.reject(new Error('Native Login request was cancelled.'));
    };
    if (refresh) exchange.timeout = setTimeout(abort, remaining);
    requestSignal.addEventListener('abort', abort, { once: true });
    if (requestSignal.aborted) abort();
    exchange.settlement = (async () => {
      try {
        this.assertHarnessLoginCurrent(session, exchange);
        await currentCheck();
        this.assertHarnessLoginCurrent(session, exchange);
        await runGovernedDelivery(exchange.controller.signal);
        this.assertHarnessLoginCurrent(session, exchange);
        if (!exchange.externalCompleted || !exchange.supplied)
          throw new Error('Native Login governing operation did not settle an external delivery.');
      } catch (error) {
        this.failHarnessLoginExchange(exchange);
        pending?.reject(new Error('Native Login governed delivery did not complete.'));
        throw error;
      }
    })();
    void exchange.settlement.catch(() => {});
    try {
      const supplied = await access;
      await currentCheck();
      this.assertHarnessLoginCurrent(session, exchange);
      return supplied;
    } catch (error) {
      abort();
      await exchange.settlement.catch(() => {});
      throw error;
    } finally {
      // This HTTP request ends at access handoff. The start's original timer still owns the exchange.
      requestSignal.removeEventListener('abort', abort);
      if (exchange.currentCheck === currentCheck) exchange.currentCheck = null;
    }
  };

  /** The placement calls the actual Core supply once, then waits for authenticated external completion. */
  public deliverCredentialAccess: NonNullable<WorkerGovernanceBackend['deliverCredentialAccess']> =
    (input, supply, recheckAuthority) => {
      const session = this.requireSession(input.packageSnapshotId);
      const exchange =
        input.previousReceiptId === undefined
          ? session.initialHarnessLogin
          : session.refreshHarnessLogin;
      if (
        !exchange ||
        exchange.supplied ||
        exchange.delivery ||
        (exchange.refresh?.previousReceiptId ?? undefined) !== input.previousReceiptId ||
        (exchange.refresh
          ? !isDeepStrictEqual(exchange.context, input.refreshContext)
          : input.refreshContext !== undefined)
      )
        throw new Error('Native Login supply has no exact exchange.');
      this.assertHarnessLoginCurrent(session, exchange);
      const pkg = session.environmentPackage;
      const selection = exchange.refresh ? null : session.harnessLoginSelection;
      const declaration = pkg.credentials.declarations.find(
        (value) => value.id === input.declarationId
      );
      const plan = getVaultInjectionPlan(this.coreDb, input.planId);
      if (
        input.consumer !== 'codex-login' ||
        input.workspaceId !== pkg.scope.workspaceId ||
        input.threadId !== pkg.scope.threadId ||
        input.turnId !== pkg.scope.turnId ||
        input.agentSessionId !== pkg.scope.agentSessionId ||
        input.attemptId !== session.attemptId ||
        declaration?.visibility !== 'runtime-token' ||
        declaration.consumer !== 'codex-login' ||
        declaration.vaultGrantId !== input.grantId ||
        (!exchange.refresh &&
          (!selection ||
            selection.grantId !== input.grantId ||
            selection.referenceId !== input.referenceId ||
            selection.materialGeneration !== input.expectedMaterialVersion)) ||
        !Number.isSafeInteger(input.expectedMaterialVersion) ||
        input.expectedMaterialVersion < 1 ||
        input.expectedMaterialVersion === Number.MAX_SAFE_INTEGER ||
        input.planId !== `plan_${pkg.snapshotId}_${declaration.id}` ||
        input.receiptId !==
          (exchange.refresh?.receiptId ?? `receipt_${pkg.snapshotId}_${declaration.id}`) ||
        !plan ||
        plan.status !== 'active' ||
        plan.injectionVisibility !== 'runtime-token' ||
        plan.packageSnapshotId !== pkg.snapshotId ||
        plan.grantId !== input.grantId ||
        plan.capabilityId !== null ||
        plan.targetPath !== null ||
        plan.targetEnvVarName !== null ||
        getVaultInjectionReceipt(this.coreDb, input.receiptId)
      )
        throw new Error('Native Login supply contradicts its canonical binding.');
      const selected = assertCurrentWorkerCredentialAuthority(
        this.coreDb,
        pkg,
        () => new Date().toISOString(),
        declaration
      );
      if (
        selected.reference.referenceId !== input.referenceId ||
        selected.reference.currentVersion !== input.expectedMaterialVersion
      )
        throw new Error('Native Login original generation is unavailable.');
      const originalBinding = input.loginBinding ? structuredClone(input.loginBinding) : undefined;
      if (
        originalBinding &&
        (!originalBinding.replacement ||
          !originalBinding.policyProof ||
          input.previousReceiptId !== undefined ||
          originalBinding.previousReceiptId !== undefined ||
          originalBinding.refreshContext !== undefined ||
          !isDeepStrictEqual(originalBinding.replacement.context, exchange.context) ||
          !isDeepStrictEqual(originalBinding.replacement.nativeResume, session.nativeResume) ||
          !isDeepStrictEqual(originalBinding.binding.consumer, {
            snapshotId: pkg.snapshotId,
            scope: pkg.scope,
            agent: { agentId: pkg.agent.agentId },
          }) ||
          !isDeepStrictEqual(originalBinding.binding.declaration, declaration) ||
          originalBinding.binding.materialVersion !== input.expectedMaterialVersion ||
          !isDeepStrictEqual(originalBinding.reference, selected.reference) ||
          originalBinding.attemptId !== input.attemptId ||
          originalBinding.planId !== input.planId ||
          originalBinding.receiptId !== input.receiptId)
      )
        throw new Error('Native Login replacement proof contradicts its original supply.');
      const replacedReceiptId = originalBinding?.replacement?.previousReceiptId;
      const replacedReceipt = replacedReceiptId
        ? getVaultInjectionReceipt(this.coreDb, replacedReceiptId)
        : null;
      if (replacedReceiptId && replacedReceipt?.revocationStatus !== 'active')
        throw new Error('Native Login predecessor receipt is unavailable.');
      const verify = (generation: number, receiptRequired: boolean) => {
        this.assertHarnessLoginCurrent(session, exchange);
        const current = assertCurrentWorkerCredentialAuthority(
          this.coreDb,
          pkg,
          () => new Date().toISOString(),
          declaration
        );
        if (
          !isDeepStrictEqual(current.grant, selected.grant) ||
          !isDeepStrictEqual(getVaultInjectionPlan(this.coreDb, input.planId), plan) ||
          !isDeepStrictEqual(current.reference, {
            ...selected.reference,
            currentVersion: generation,
            updatedAt: current.reference.updatedAt,
          })
        )
          throw new Error('Native Login selected authority changed.');
        const receipt = getVaultInjectionReceipt(this.coreDb, input.receiptId);
        if (
          receiptRequired
            ? !receipt ||
              receipt.planId !== input.planId ||
              receipt.grantId !== input.grantId ||
              receipt.agentSessionId !== input.agentSessionId ||
              receipt.revocationStatus !== 'active'
            : receipt !== null
        )
          throw new Error('Native Login receipt authority changed.');
        if (exchange.refresh) {
          const previous = getVaultInjectionReceipt(
            this.coreDb,
            exchange.refresh.previousReceiptId
          );
          if (
            !previous ||
            previous.planId !== input.planId ||
            previous.grantId !== input.grantId ||
            previous.agentSessionId !== input.agentSessionId ||
            previous.revocationStatus !== (receiptRequired ? 'revoked' : 'active') ||
            (previous.expiresAt !== null && previous.expiresAt <= new Date().toISOString())
          )
            throw new Error('Native Login previous receipt authority changed.');
        }
        if (
          replacedReceipt &&
          !isDeepStrictEqual(getVaultInjectionReceipt(this.coreDb, replacedReceipt.receiptId), {
            ...replacedReceipt,
            revocationStatus: receiptRequired ? 'revoked' : 'active',
          })
        )
          throw new Error('Native Login predecessor receipt authority changed.');
        return current.reference;
      };
      const work = (async () => {
        try {
          await exchange.currentCheck?.();
          await recheckAuthority();
          verify(input.expectedMaterialVersion, false);
          // Calling the real supply is the one refresh/disclosure owner; this port never creates access.
          let access: InitialHarnessLoginAccess | undefined = await supply();
          await recheckAuthority();
          await exchange.currentCheck?.();
          verify(input.expectedMaterialVersion + 1, false);
          if (
            Object.keys(access).length !== 5 ||
            !access.accessToken ||
            Buffer.byteLength(access.accessToken) > 65536 ||
            access.accessToken.includes('\0') ||
            access.accountId !== selected.reference.login?.accountId ||
            access.receiptId !== input.receiptId ||
            access.materialGeneration !== input.expectedMaterialVersion + 1 ||
            (access.planType !== null &&
              (typeof access.planType !== 'string' ||
                !access.planType ||
                access.planType.length > 64 ||
                /[\0\r\n]/.test(access.planType)))
          )
            throw new Error('Native Login Core supply is invalid.');
          const proof = {
            receiptId: access.receiptId,
            materialGeneration: access.materialGeneration,
          };
          exchange.completedSupply = proof;
          exchange.effect = {
            ...proof,
            accountId: access.accountId,
            ...(originalBinding ? { loginBinding: originalBinding } : {}),
          };
          exchange.verifySupply = (required) => verify(proof.materialGeneration, required);
          exchange.supplied = true;
          exchange.resolveAccess?.(access);
          // Neither a fulfilled access Promise nor the value remains on the session or this waiter.
          access = undefined;
          exchange.resolveAccess = null;
          exchange.rejectAccess = null;
          await exchange.external;
          await exchange.currentCheck?.();
          await recheckAuthority();
          verify(proof.materialGeneration, false);
          return proof;
        } catch (error) {
          this.failHarnessLoginExchange(exchange);
          throw error;
        }
      })();
      exchange.delivery = work.then(() => undefined);
      void exchange.delivery.catch(() => {});
      return work;
    };

  /** Exact duplicates join one settlement; external completion precedes Core receipt and affinity. */
  public completeHarnessLogin: ConfiguredWorkerLifecycleRuntime['completeHarnessLogin'] = async (
    context,
    receiptId,
    materialGeneration,
    requestSignal,
    currentCheck
  ) => {
    const session = this.requireSession(context.packageSnapshotId);
    const exchange =
      session.refreshHarnessLogin?.completedSupply?.receiptId === receiptId
        ? session.refreshHarnessLogin
        : session.initialHarnessLogin;
    if (
      !exchange ||
      !isDeepStrictEqual(exchange.context, context) ||
      exchange.completedSupply?.receiptId !== receiptId ||
      exchange.completedSupply.materialGeneration !== materialGeneration
    )
      throw new Error('Native Login completion does not match its original supply.');
    const abort = () => {
      if (exchange.completed) return;
      this.failHarnessLoginExchange(exchange);
      exchange.pending?.reject(new Error('Native Login completion was cancelled.'));
    };
    requestSignal.addEventListener('abort', abort, { once: true });
    if (requestSignal.aborted) abort();
    try {
      this.requireHarnessLoginSession(context);
      await currentCheck();
      this.assertHarnessLoginCurrent(session, exchange);
      if (!exchange.completion) {
        exchange.currentCheck = currentCheck;
        exchange.completion = (async () => {
          try {
            this.assertHarnessLoginCurrent(session, exchange);
            if (!exchange.settlement || !exchange.effect || !exchange.publishAffinity)
              throw new Error('Native Login original completion owner is unavailable.');
            exchange.externalCompleted = true;
            exchange.resolveExternal?.();
            exchange.resolveExternal = null;
            exchange.rejectExternal = null;
            await exchange.settlement;
            await currentCheck();
            this.assertHarnessLoginCurrent(session, exchange);
            const effect = exchange.effect;
            const publish = exchange.publishAffinity;
            const verify = exchange.verifySupply;
            if (!effect || !publish || !verify)
              throw new Error('Native Login original affinity owner is unavailable.');
            const reference = verify(true);
            // Preserve the original decision and requester; only its verified successor is projected.
            const projected = effect.loginBinding
              ? {
                  ...effect,
                  loginBinding: {
                    ...effect.loginBinding,
                    binding: {
                      ...effect.loginBinding.binding,
                      materialVersion: reference.currentVersion,
                    },
                    reference: structuredClone(reference),
                  },
                }
              : effect;
            await publish(projected, exchange.controller.signal);
            await currentCheck();
            this.assertHarnessLoginCurrent(session, exchange);
            exchange.completed = true;
            if (exchange.timeout) clearTimeout(exchange.timeout);
            exchange.timeout = null;
            exchange.effect = null;
            exchange.publishAffinity = null;
            exchange.verifySupply = null;
            exchange.currentCheck = null;
          } catch (error) {
            abort();
            throw error;
          }
        })();
        void exchange.completion.catch(() => {});
      }
      await exchange.completion;
      await currentCheck();
      this.assertHarnessLoginCurrent(session, exchange);
    } catch (error) {
      abort();
      await exchange.settlement?.catch(() => {});
      throw error;
    } finally {
      requestSignal.removeEventListener('abort', abort);
    }
  };

  /** Reads the effective configuration profile from its process-local owner. */
  private assertProviderProfile(binding: WorkerProviderCredentialBinding): void {
    if (
      this.readProviderAccessShape &&
      !isDeepStrictEqual(this.readProviderAccessShape(binding.profileId), binding.accessShape)
    )
      throw new Error(
        'Provider supply has no current exact grant, generation and network authority.'
      );
  }

  /** Current Core facts stay conjunctive with the effective configuration profile. */
  private assertProviderBindingAuthority(
    environmentPackage: AgentEnvironmentPackage,
    binding: WorkerProviderCredentialBinding
  ) {
    const current = assertCurrentWorkerProviderCredentialBinding(
      this.coreDb,
      environmentPackage,
      binding
    );
    this.assertProviderProfile(binding);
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
        receipt.agentSessionId !== session.environmentPackage.scope.agentSessionId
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
  private async clearPredecessorMountedCredentials(
    resident: NanoHostIdleSandboxEviction,
    predecessorId: string,
    incoming: IncomingRetirementClaim
  ): Promise<void> {
    const sandbox = this.sharedSandboxes.get(resident.sandboxCompatibilityKey);
    if (!sandbox?.credentialMounts) return;
    const creator = resident.retirementOwner;
    const identity = this.durableBackendSessionIdentity(creator);
    const attachment = creator.originalPlacement?.attachment;
    try {
      for (const mount of sandbox.credentialMounts.values()) {
        if (mount.holder === null) continue;
        const predecessor = mount.currentReceiptHash;
        const receiptId = mount.receiptId;
        if (mount.holder !== predecessorId || !predecessor || !receiptId)
          throw new Error('NanoHost mounted credential has no exact closed member receipt.');
        const assertMount = () => {
          if (!this.hasUnsubmittedRetirementClaim(incoming.attemptId, incoming))
            this.unavailableNanoHostRuntime();
          const current = this.findDurableSandboxBinding(identity);
          const writer = this.readNanoHost((owner) =>
            getWorkerStorageBindingForSandbox(owner, {
              sandboxBindingRef: resident.sandboxBindingRef,
            })
          );
          if (
            current?.sandboxBindingRef !== resident.sandboxBindingRef ||
            current.drainState !== 'accepting' ||
            current.cleanupState !== 'clean' ||
            sandbox.sandboxRuntimeId !== resident.sandboxRuntimeId ||
            sandbox.originPhysicalEpoch !== resident.originPhysicalEpoch ||
            attachment?.kind !== 'attached' ||
            writer?.state !== 'attached' ||
            writer.storageRef !== attachment.storageRef ||
            writer.attachmentGeneration !== attachment.attachmentGeneration ||
            writer.storageRef !== sandbox.workerStorageBinding.storageRef ||
            writer.attachmentGeneration !== sandbox.workerStorageBinding.attachmentGeneration ||
            mount.holder !== predecessorId ||
            mount.receiptId !== receiptId ||
            mount.currentReceiptHash !== predecessor
          )
            throw new Error(
              'NanoHost credential withdrawal lost its original mount or successor authority.'
            );
        };
        assertMount();
        const cleared = sha256Hex(`${receiptId}:${mount.address}:withdraw`);
        const relativePath = `${mount.address}/${predecessor}/${cleared}`;
        const slot = 'runtime-credential-replace';
        // The carrier requires a non-empty source. The byte removes old material and is not a credential.
        const body = Buffer.from([0]);
        const imported = await this.effect(
          identity,
          creator.attemptId,
          'reference.import',
          {
            incarnationId: resident.sandboxRuntimeId,
            attachmentGeneration: sandbox.workerStorageBinding.attachmentGeneration,
            entryKind: 'file',
            relativePath,
            sandboxId: resident.sandboxId,
            slot,
            body,
            byteLength: body.byteLength,
            executable: false,
            sha256: `sha256:${sha256Hex(body)}`,
          },
          undefined,
          undefined,
          undefined,
          async () => assertMount,
          undefined,
          undefined,
          undefined,
          incoming
        );
        assertMount();
        if (
          imported.reference !== `sandbox://${resident.sandboxId}/${slot}/${relativePath}` ||
          imported.byteLength !== body.byteLength
        )
          throw new Error('NanoHost credential withdrawal has no exact replacement receipt.');
        WorkerCredentialProtectionSchema.parse(imported.credentialProtection);
        if (
          getVaultInjectionReceipt(this.coreDb, receiptId)?.exposureClass === 'guest-direct-bytes'
        )
          await getControlStoreWorkerClient().vault(this.coreDb, 'receipt-custody-release', {
            receiptId,
            agentSessionId: predecessorId,
            releasedAt: new Date().toISOString(),
          });
        mount.currentReceiptHash = cleared;
        mount.holder = null;
        mount.receiptId = null;
      }
    } catch (error) {
      await drainNanoHostSandboxAdmission(this.harnessWriter(), {
        sandboxBindingRef: resident.sandboxBindingRef,
        originPhysicalEpoch: resident.originPhysicalEpoch,
      });
      throw error;
    }
  }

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
    const resident = session.sharedHarness.bindings.get(
      session.environmentPackage.scope.agentSessionId
    );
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
      mount.holder = session.environmentPackage.scope.agentSessionId;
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
        sqlite
          .prepare(`SELECT schema_version AS schemaVersion,
        runtime_env_check_versions_json AS versions FROM agent_session_runtime_bindings
        WHERE agent_session_runtime_binding_id=? AND harness_instance_id=? AND agent_session_id=?`)
          .get(
            session.agentSessionRuntimeBindingId,
            session.harnessInstanceId,
            session.environmentPackage.scope.agentSessionId
          )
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
          mount.holder !== session.environmentPackage.scope.agentSessionId)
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
        agentSessionRuntimeBindingId: session.agentSessionRuntimeBindingId,
        harnessInstanceId: session.harnessInstanceId,
        agentSessionId: session.environmentPackage.scope.agentSessionId,
        expectedVersionsJson: row.versions,
        version,
      });
      versions.push(version);
      values[credentialComparisonKey(input.binding.target.path, input.binding.receiptId)] =
        input.credentialValue;
      session.runtimeCredentialValues = values;
      session.runtimeCheckVersions = versions;
      const binding = session.sharedHarness.bindings.get(
        session.environmentPackage.scope.agentSessionId
      );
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
      anchor.agentSessionId !== attempt.agentSessionId ||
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
      receipt.agentSessionId !== attempt.agentSessionId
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
      session.environmentPackage.scope.agentSessionId !== attempt.agentSessionId
    )
      throw new Error('Native submit binding contradicts its attempt.');
    this.requireDurableAgentSessionProvenance(session.environmentPackage, attempt.attemptId);
    this.requireCurrentBackendPhysicalEpoch(session.identity);
    const workspaceDb = openAdmittedWorkspaceReadDb(this.coreDb.dataRoot, attempt.workspaceId);
    try {
      const retained = requireAgentEnvironmentPackageSnapshot(
        workspaceDb,
        attempt.workspaceId,
        input.inputRef!
      ).snapshot;
      const collection = await this.readWorkspaceCollectionIdentity(session, 'baseline');
      const baseline = readWorkspaceBaselineIdentity(workspaceDb, collection);
      const baselinePackage =
        baseline &&
        requireAgentEnvironmentPackageSnapshot(
          workspaceDb,
          baseline.workspaceId,
          baseline.packageSnapshotId
        ).snapshot;
      if (
        !baseline ||
        !baselinePackage ||
        baseline.workspaceId !== attempt.workspaceId ||
        baselinePackage.scope.workspaceId !== baseline.workspaceId ||
        baselinePackage.scope.threadId !== baseline.threadId ||
        baselinePackage.scope.turnId !== baseline.turnId ||
        baselinePackage.scope.agentSessionId !== baseline.agentSessionId
      ) {
        throw new Error(
          'Native submit lacks accepted baseline provenance; explicit reconciliation is required.'
        );
      }
      if (
        !isDeepStrictEqual(retained, session.environmentPackage) ||
        !readWorkspaceSnapshotCursor(workspaceDb, collection)
      )
        throw new Error('Native submit lacks the immutable package or accepted baseline.');
    } finally {
      workspaceDb.sqlite.close();
    }
    const binding = session.sharedHarness.bindings.get(
      session.environmentPackage.scope.agentSessionId
    );
    if (!binding) throw new Error('Native submit has no prepared AgentSession binding.');
    const inputPaths = workerSessionInputPaths(session.environmentPackage.scope.agentSessionId);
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
            runtimeBindingId: session.agentSessionRuntimeBindingId,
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
          agentSessionId: session.environmentPackage.scope.agentSessionId,
          agentSessionRuntimeBindingId: session.agentSessionRuntimeBindingId,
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
            sqlite
              .prepare(`
        SELECT s.sandbox_runtime_id AS incarnationId
        FROM agent_session_runtime_bindings b
        JOIN harness_instance_records h ON h.harness_instance_id = b.harness_instance_id
        JOIN sandbox_runtime_records s ON s.sandbox_runtime_id = h.sandbox_runtime_id
        JOIN nanohost_runtime_targets r ON r.target_id = s.runtime_target_id
        JOIN worker_backend_sessions w ON w.attempt_id = b.current_attempt_id
        WHERE b.agent_session_id = ? AND b.current_attempt_id = ? AND b.current_turn_id = ?
          AND b.workspace_id = ? AND b.thread_id = ? AND b.lifecycle_state = 'active'
          AND w.package_snapshot_id = ? AND w.agent_session_id = b.agent_session_id
          AND w.workspace_id = b.workspace_id AND w.thread_id = b.thread_id AND w.turn_id = b.current_turn_id
          AND s.runtime_target_id = ? AND s.origin_physical_epoch = ?
          AND r.physical_epoch = s.origin_physical_epoch AND r.ready = 1
          AND h.lifecycle_state = 'open' AND h.active_turn_count > 0 AND s.lifecycle_state = 'open'
      `)
              .get(
                attempt.agentSessionId,
                attempt.attemptId,
                attempt.turnId,
                attempt.workspaceId,
                attempt.threadId,
                attempt.inputRef,
                anchor.runtimeTargetId,
                anchor.originPhysicalEpoch
              )
          ) as { incarnationId: string } | undefined)
        : undefined;
    const nativeAccepted =
      !!native &&
      !!anchor &&
      nanoHostIncarnationIdFromBackendSessionId(anchor.backendSessionId) === native.incarnationId;
    const final =
      attempt.agentSessionId && attempt.inputRef
        ? this.readAcceptedFinal({
            agentSessionId: attempt.agentSessionId,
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
    if (
      session &&
      ((session.initialHarnessLogin &&
        (!session.initialHarnessLogin.completed || !session.turnStarted)) ||
        (session.refreshHarnessLogin && !session.refreshHarnessLogin.completed))
    ) {
      this.failHarnessLoginDeliveries(session);
      if (!session.turnStarted)
        session.initialHarnessLogin?.pending?.reject(
          new Error('Native Login attempt was cancelled.')
        );
      await this.joinHarnessLoginDeliveries(session);
    }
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
          const cleanup = preparation?.proof?.physicalCleanup;
          if (!preparation?.proof?.readyBindingProof || !cleanup) return null;
          const workspace = openAdmittedWorkspaceReadDb(this.coreDb.dataRoot, attempt.workspaceId);
          try {
            const pkg = findNamedAgentEnvironmentPackageSnapshot(
              workspace,
              attempt.workspaceId,
              anchor.agentSessionId,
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
          const coverage = readOriginalWorkerRetirementCoverOnRoot(
            owner,
            this.coreDb.dataRoot,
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
      sqlite
        .prepare(`SELECT b.lifecycle_state AS lifecycleState, b.cleanup_state AS cleanupState,
      b.current_turn_id AS turnId, b.current_attempt_id AS attemptId, h.lifecycle_state AS harnessState,
      h.drain_state AS drainState, s.cleanup_state AS sandboxCleanup
      FROM agent_session_runtime_bindings b JOIN harness_instance_records h ON h.harness_instance_id = b.harness_instance_id
      JOIN sandbox_runtime_records s ON s.sandbox_runtime_id = h.sandbox_runtime_id WHERE b.agent_session_id = ?`)
        .get(attempt.agentSessionId)
    ) as
      | {
          lifecycleState: string;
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
      (!['open', 'closed'].includes(resident.lifecycleState) ||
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
      sqlite
        .prepare(`SELECT b.schema_version AS bindingVersion,h.schema_version AS harnessVersion,
      h.lifecycle_state AS lifecycle,h.drain_state AS drain,
      h.operation_state AS state,h.result_fingerprint AS fingerprint,
      CASE WHEN length(CAST(h.result_json AS BLOB))<=65536 THEN h.result_json ELSE NULL END AS result,
      h.result_json IS NOT NULL AS hasResult
      FROM agent_session_runtime_bindings b JOIN harness_instance_records h ON h.harness_instance_id=b.harness_instance_id
      WHERE b.agent_session_runtime_binding_id=? AND b.harness_instance_id=? AND b.agent_session_id=?
        AND b.workspace_id=? AND b.thread_id=? AND b.current_turn_id=? AND b.current_attempt_id=? AND b.lifecycle_state='active'`)
        .get(
          session.agentSessionRuntimeBindingId,
          session.harnessInstanceId,
          session.environmentPackage.scope.agentSessionId,
          target.workspaceId,
          target.threadId,
          target.turnId,
          session.attemptId
        )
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
        (session.sharedHarness.bindings.get(session.environmentPackage.scope.agentSessionId)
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
      const binding = session.sharedHarness.bindings.get(
        session.environmentPackage.scope.agentSessionId
      );
      if (!binding || binding.nextTurnSequence < 1)
        throw new OperationError(
          'steer_target_stale',
          'The exact native Turn sequence is unavailable.',
          409
        );
      const body = {
        ...target,
        agentSessionId: session.environmentPackage.scope.agentSessionId,
        agentSessionRuntimeBindingId: session.agentSessionRuntimeBindingId,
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
    this.failHarnessLoginExchange(session.refreshHarnessLogin);
    const body = {
      agentSessionId: session.environmentPackage.scope.agentSessionId,
      agentSessionRuntimeBindingId: session.agentSessionRuntimeBindingId,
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
      session.environmentPackage.scope.agentSessionId
    )?.nativeHandleDigest;
    if (digest) {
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
    await session.recordNativeHandleDigest(digest, {
      storageRef: session.sharedHarness.sandbox.workerStorageBinding.storageRef,
      workSlotRef: packageWorkerStorageWorkSlotRef(session.environmentPackage),
      attachmentGeneration: session.sharedHarness.sandbox.workerStorageBinding.attachmentGeneration,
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
    const final = await this.afterWorkerControlAcknowledgement(
      () => this.readAcceptedFinal(lineage),
      signal
    );
    const session = this.requireSession(lineage.packageSnapshotId);
    const scope = session.environmentPackage.scope;
    const resident = session.sharedHarness.bindings.get(scope.agentSessionId);
    const comparison = session.runtimeCredentialValues;
    const receipt = getVaultInjectionReceipt(this.coreDb, receiptId);
    if (
      !comparison ||
      !resident ||
      values.length === 0 ||
      session.environmentPackage.snapshotId !== lineage.packageSnapshotId ||
      scope.agentSessionId !== lineage.agentSessionId ||
      scope.threadId !== lineage.threadId ||
      scope.workspaceId !== lineage.workspaceId ||
      scope.turnId !== lineage.turnId ||
      final ||
      !receipt ||
      receipt.agentSessionId !== scope.agentSessionId ||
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
    const requireLive = () =>
      this.afterWorkerControlAcknowledgement(() => {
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
      }, input.signal);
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
        agentSessionId: scope.agentSessionId,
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
            lease.agentSessionId === scope.agentSessionId &&
            lease.inputRef === session.environmentPackage.snapshotId
        )
        .filter((attempt) => !isSchedulerExecutionBusyRefusal(attempt));
      const lease =
        leases.length === 1
          ? await this.afterWorkerControlAcknowledgement(
              () => this.readSubmittedAttempt(leases[0]!.attemptId),
              signal
            )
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
    const row = (await this.afterWorkerControlAcknowledgement(
      () =>
        this.readNanoHost(({ sqlite }) =>
          sqlite
            .prepare(
              'SELECT schema_version AS schemaVersion, runtime_env_check_versions_json AS versions FROM agent_session_runtime_bindings WHERE agent_session_runtime_binding_id = ? AND harness_instance_id = ? AND agent_session_id = ? AND workspace_id = ? AND thread_id = ?'
            )
            .get(
              session.agentSessionRuntimeBindingId,
              session.harnessInstanceId,
              session.environmentPackage.scope.agentSessionId,
              session.environmentPackage.scope.workspaceId,
              session.environmentPackage.scope.threadId
            )
        ),
      signal
    )) as { schemaVersion: unknown; versions: string | null } | undefined;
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
            `SELECT 1 FROM vault_injection_receipts WHERE agent_session_id = ?
         AND backend_summary LIKE 'credential-helper:%:get-produced' LIMIT 1`
          )
          .get(consumer.scope.agentSessionId)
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
          original.scope.agentSessionId !== consumer.scope.agentSessionId ||
          original.agent.agentId !== consumer.agent.agentId
        )
          throw new Error('Original Vault injection package does not own this binding.');
        const receipt = getVaultInjectionReceipt(this.coreDb, item.receiptId);
        if (
          !receipt ||
          receipt.planId !== item.planId ||
          receipt.grantId !== item.grantId ||
          receipt.agentSessionId !== consumer.scope.agentSessionId ||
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
                  agentSessionId: consumer.scope.agentSessionId,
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

  /** Selects the member and collection from the live session's original materialization. */
  private describeWorkspaceCollection(session: NanoHostBackendTurnSession, collectionId: string) {
    const storage = session.sharedHarness.sandbox.workerStorageBinding;
    const identity: WorkspaceCollectionIdentity = {
      workspaceId: session.environmentPackage.scope.workspaceId,
      storageRef: storage.storageRef,
      scopeDigest: storage.scopeDigest,
      attachmentGeneration: storage.attachmentGeneration,
      sandboxId: session.sharedHarness.sandbox.sandboxId,
      workSlot: packageWorkerStorageWorkSlotRef(session.environmentPackage),
      collectionId,
      agentSessionId: session.environmentPackage.scope.agentSessionId,
      threadId: session.environmentPackage.scope.threadId,
      turnId: session.environmentPackage.scope.turnId,
      packageSnapshotId: session.environmentPackage.snapshotId,
    };
    return {
      identity,
      attachment: {
        storageRef: identity.storageRef,
        scopeDigest: identity.scopeDigest,
        attachmentGeneration: identity.attachmentGeneration,
        workspaceId: identity.workspaceId,
        threadId: identity.threadId,
        workSlotRef: identity.workSlot,
        runtimeTargetId: session.identity.runtimeTargetId,
        deploymentId: session.identity.deploymentId,
        sandboxBindingRef: session.sharedHarness.sandbox.sandboxBindingRef,
      },
    };
  }

  /** Rechecks the exact attachment immediately before an existing synchronous delivery. */
  private workspaceCollectionIdentity(session: NanoHostBackendTurnSession, collectionId: string) {
    const { identity, attachment } = this.describeWorkspaceCollection(session, collectionId);
    this.readNanoHost((owner) => requireWorkspaceCollectionAttachment(owner, attachment));
    return identity;
  }

  /** Checks the member's current attachment off Main before preparing collection or launch. */
  private async readWorkspaceCollectionIdentity(
    session: NanoHostBackendTurnSession,
    collectionId: string
  ) {
    const owner = this.nanoHostOwner;
    if (owner?.state !== 'ready' || !owner.value.verifyCollectionAttachment)
      return this.workspaceCollectionIdentity(session, collectionId);
    const { identity, attachment } = this.describeWorkspaceCollection(session, collectionId);
    const selected = this.sessions.get(identity.packageSnapshotId);
    await owner.value.verifyCollectionAttachment(attachment);
    if (this.sessions.get(identity.packageSnapshotId) !== selected)
      throw new Error('Workspace collection session changed while checking its attachment.');
    return identity;
  }

  /** Loads the original session environment and loopback evidence for both collection consumers. */
  private async collectionRuntimeCheckValues(
    session: NanoHostBackendTurnSession,
    workspaceDb: WorkspaceDb,
    signal?: AbortSignal
  ) {
    const digests = (await this.afterWorkerControlAcknowledgement(
      () =>
        this.readNanoHost(({ sqlite }) =>
          sqlite
            .prepare(
              `SELECT inference_loopback_credential_digest AS inference, capability_loopback_credential_digest AS capability
         FROM agent_session_runtime_bindings WHERE agent_session_runtime_binding_id = ?
           AND harness_instance_id = ? AND agent_session_id = ? AND workspace_id = ? AND thread_id = ?`
            )
            .get(
              session.agentSessionRuntimeBindingId,
              session.harnessInstanceId,
              session.environmentPackage.scope.agentSessionId,
              session.environmentPackage.scope.workspaceId,
              session.environmentPackage.scope.threadId
            )
        ),
      signal
    )) as { inference: string | null; capability: string | null } | undefined;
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
   * @param db Already admitted Workspace reader for this launch.
   * @param opensNewBinding Whether launch opened a new native binding.
   * @param gitBaseline Sandbox Git evidence returned by this binding's session.open.
   * @throws WorkspaceCollectionError when the source tree or collected baseline cannot be accepted.
   */
  private async ensureWorkspaceBaseline(
    session: NanoHostBackendTurnSession,
    db: WorkspaceDb,
    opensNewBinding: boolean,
    gitBaseline?: unknown
  ): Promise<void> {
    await this.assertWorkspaceCaptureSettled(
      session.sharedHarness.sandbox.sandboxBindingRef,
      'settle',
      db
    );
    const identity = await this.readWorkspaceCollectionIdentity(session, 'baseline');
    if (db.workspaceId !== identity.workspaceId || db.dataRoot !== this.coreDb.dataRoot)
      throw new Error('Workspace baseline requires its original admitted reader.');
    if (readWorkspaceSnapshotCursor(db, identity)) {
      // Only this actual fresh session.open may check its private values before receipt settlement.
      if (opensNewBinding) await this.collectWorkspaceSnapshot(session, 'successor');
      else {
        // Collection history is chronological only inside the exact bound member.
        const sandbox = session.sharedHarness.sandbox;
        const previous = this.readNanoHost(({ sqlite }) =>
          sqlite
            .prepare(`SELECT attempt_id AS attemptId, package_snapshot_id AS packageSnapshotId
              FROM worker_backend_sessions WHERE agent_session_id = ? AND package_snapshot_id <> ?
              AND sandbox_binding_ref = ? AND runtime_target_id = ? AND origin_physical_epoch = ?
              ORDER BY created_at DESC, attempt_id DESC LIMIT 1`)
            .get(
              identity.agentSessionId,
              identity.packageSnapshotId,
              sandbox.sandboxBindingRef,
              sandbox.runtimeTargetId,
              sandbox.originPhysicalEpoch
            )
        ) as { attemptId: string; packageSnapshotId: string } | undefined;
        if (previous) {
          const prior = requireAgentEnvironmentPackageSnapshot(
            db,
            identity.workspaceId,
            previous.packageSnapshotId
          ).snapshot;
          const priorSession = {
            ...session,
            environmentPackage: prior,
            identity: this.durableBackendSessionIdentity(
              this.requireDurableAgentSessionProvenance(prior, previous.attemptId).anchor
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
      {
        attachment: this.describeWorkspaceCollection(session, identity.collectionId).attachment,
        workspace: db,
        originPhysicalEpoch: session.sharedHarness.sandbox.originPhysicalEpoch,
        check: () => {
          requireWorkspaceBaselineInitialization(db, identity);
          if (
            !isDeepStrictEqual(
              this.describeWorkspaceCollection(session, identity.collectionId).identity,
              identity
            ) ||
            readWorkspaceSnapshotCursor(db, identity)
          )
            throw new Error('Original Workspace baseline admission changed.');
        },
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
  }

  /** Captures once per lifecycle boundary; committed receipts replay without another native scan. */
  private async collectWorkspaceSnapshot(
    session: NanoHostBackendTurnSession,
    boundary: 'turn-end' | 'release' | 'successor',
    idleCloseDrain?: IdleSandboxCloseDrain
  ): Promise<WorkerGovernanceWorkspaceChangeRecord[]> {
    const disposedCaptures = await this.assertWorkspaceCaptureSettled(
      session.sharedHarness.sandbox.sandboxBindingRef
    );
    const identity = await this.readWorkspaceCollectionIdentity(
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
          await claimIdleWorkspaceCapture(db, idleAnchor, identity);
          try {
            // After Workspace ACK, join the exact Harness drain already committed by retirement.
            if (idleCloseDrain) this.requireIdleSandboxCloseDrain(session, idleCloseDrain);
            else
              await claimNanoHostIdleCaptureDrain(
                this.coreDb,
                {
                  harnessBindingRef: session.harnessBindingRef,
                  harnessInstanceId: session.harnessInstanceId,
                  agentSessionId: session.environmentPackage.scope.agentSessionId,
                  agentSessionRuntimeBindingId: session.agentSessionRuntimeBindingId,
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
          {
            attachment: this.describeWorkspaceCollection(session, identity.collectionId).attachment,
            workspace: db,
            originPhysicalEpoch: session.sharedHarness.sandbox.originPhysicalEpoch,
            check: () => {
              if (
                !isDeepStrictEqual(
                  this.describeWorkspaceCollection(session, identity.collectionId).identity,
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
            },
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
    operation: NanoHostEffectOperation,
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
      anchor.agentSessionId !== attempt.agentSessionId ||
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
    const workspaceDb = this.openRetiringWorkspaceDb(anchor.workspaceId);
    let environmentPackage: AgentEnvironmentPackage;
    try {
      environmentPackage = requireAgentEnvironmentPackageSnapshot(
        workspaceDb,
        anchor.workspaceId,
        anchor.packageSnapshotId
      ).snapshot;
    } finally {
      workspaceDb.sqlite.close();
    }
    const admission = requireSchedulerExecutionAttemptAdmissionContext(this.coreDb, attemptId);
    if (
      environmentPackage.scope.workspaceId !== anchor.workspaceId ||
      environmentPackage.scope.threadId !== anchor.threadId ||
      environmentPackage.scope.turnId !== anchor.turnId ||
      environmentPackage.scope.agentSessionId !== anchor.agentSessionId ||
      environmentPackage.snapshotId !== anchor.packageSnapshotId ||
      !isDeepStrictEqual(environmentPackage.scope.triggerActor, admission.triggerActor)
    )
      throw new Error('Core idle cleanup immutable package actor or physical lineage conflicts.');
    const request = createNanoHostEffectRequest(identity, attemptId, operation, input);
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
          anchor.agentSessionId,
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
        agentSessionId: environmentPackage.scope.agentSessionId,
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
    operation: NanoHostEffectOperation,
    input: Readonly<Record<string, unknown>>,
    retiringSandboxOrigin?:
      | string
      | {
          readonly journal: ExecutionJournalIntent;
          readonly originPhysicalEpoch: string;
          readonly attachment: () => AdmittedWorkerStorageAttachment | undefined;
        },
    signal?: AbortSignal,
    predecessor?: ExecutionCandidate,
    recheckAuthority?:
      | (() => Promise<void>)
      | NanoHostSessionEffectRequest['beforeDelivery']
      | {
          attachment: WorkspaceCollectionAttachment;
          workspace: WorkspaceDb;
          originPhysicalEpoch: string;
          check: () => void;
        },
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
    const createOwner =
      operation === 'sandbox.create' && this.nanoHostOwner?.state === 'ready'
        ? this.nanoHostOwner.value
        : undefined;
    const cleanupOrigin =
      typeof retiringSandboxOrigin === 'string' ? retiringSandboxOrigin : undefined;
    const servingArtifact = operation === 'file.export' && input.purpose === 'artifact-submission';
    const collection = typeof recheckAuthority === 'object' ? recheckAuthority : undefined;
    const collectionOwner =
      collection && this.nanoHostOwner?.state === 'ready' ? this.nanoHostOwner.value : undefined;
    const scopedCollection = collectionOwner?.withCollectionAttachment ? collection : undefined;
    const originPhysicalEpoch =
      cleanupOrigin ??
      (createOwner?.withCreatePlacement ? preparedCreate?.originPhysicalEpoch : undefined) ??
      scopedCollection?.originPhysicalEpoch ??
      (servingArtifact
        ? await this.afterWorkerControlAcknowledgement(
            () => this.requireCurrentBackendPhysicalEpoch(identity),
            signal
          )
        : this.requireCurrentBackendPhysicalEpoch(identity));
    if (
      cleanupOrigin !== undefined &&
      this.requireCurrentPhysicalEpoch(identity.runtimeTargetId) !== retiringSandboxOrigin
    ) {
      throw new Error('NanoHost retiring Sandbox physical Epoch is no longer current.');
    }
    const request = createNanoHostEffectRequest(identity, attemptId, operation, input);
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
    const useWorkspaceJournal = attempt.phase !== 'closed' && !refusalFence();
    const admittedDb =
      createOwner?.withCreatePlacement || scopedCollection || !useWorkspaceJournal
        ? null
        : openAdmittedWorkspaceReadDb(this.coreDb.dataRoot, attempt.workspaceId);
    const workspaceScope = !useWorkspaceJournal
      ? null
      : createOwner?.withCreatePlacement || scopedCollection
        ? { dataRoot: this.coreDb.dataRoot, workspaceId: attempt.workspaceId }
        : admittedDb
          ? { dataRoot: admittedDb.dataRoot, workspaceId: admittedDb.workspaceId }
          : null;
    const collectionJournal = workspaceScope ? scopedCollection?.workspace : undefined;
    admittedDb?.sqlite.close();
    const deadlineUnixMs = Math.min(
      Date.now() +
        (operation === 'image.acquire' || operation === 'image.build' ? 900_000 : 300_000),
      attempt.phase === 'open' && attempt.deadline !== null
        ? Date.parse(attempt.deadline)
        : Infinity
    );
    const cleanup =
      attempt.phase !== 'open' || operation === 'bridge.close' || operation === 'sandbox.delete';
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
            },
            collectionJournal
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
    const reader = collectionJournal
      ? createExecutionStepJournalReader(collectionJournal, journal.execution.ref.owner)
      : workspaceScope
        ? createScopedHarnessJournalReader(workspaceScope, journal.execution.ref.owner)
        : createExecutionStepJournalReader(this.coreDb, journal.execution.ref.owner);
    const ref = { execution: journal.execution.ref, stepId: journal.stepId };
    const effectSignal = AbortSignal.any([
      ...(signal ? [signal] : []),
      AbortSignal.timeout(Math.max(1, deadlineUnixMs - Date.now())),
    ]);
    const withCreateDelivery = createOwner?.withCreatePlacement
      ? <Value>(connectionGeneration: number | undefined, commit: () => Value) => {
          const { incarnationId, sandboxId, storage } = request.input;
          const attachment = storage && typeof storage === 'object' ? storage : null;
          const storageRef = attachment && 'storageRef' in attachment && attachment.storageRef;
          const attachmentGeneration =
            attachment && 'attachmentGeneration' in attachment && attachment.attachmentGeneration;
          if (
            typeof incarnationId !== 'string' ||
            typeof sandboxId !== 'string' ||
            (storage !== undefined &&
              (typeof storageRef !== 'string' || typeof attachmentGeneration !== 'number'))
          )
            throw new Error('NanoHost Create requires its original storage selection.');
          return createOwner.withCreatePlacement!(
            {
              attemptId,
              workspaceId: attempt.workspaceId,
              executionId: ref.execution.executionId,
              stepId: ref.stepId,
              requestId: request.requestId!,
              incarnationId,
              sandboxId,
              targetId: identity.runtimeTargetId,
              deploymentId: identity.deploymentId,
              physicalEpoch: originPhysicalEpoch,
              ...(connectionGeneration === undefined ? {} : { connectionGeneration }),
              ...(typeof storageRef === 'string' && typeof attachmentGeneration === 'number'
                ? { storage: { storageRef, attachmentGeneration } }
                : {}),
            },
            commit
          );
        }
      : undefined;
    const withCollectionDelivery =
      scopedCollection && collectionOwner?.withCollectionAttachment
        ? <Value>(commit: () => Value) =>
            collectionOwner.withCollectionAttachment!(
              {
                ...scopedCollection.attachment,
                carriage: {
                  attemptId,
                  packageSnapshotId: identity.packageSnapshotId,
                  physicalEpoch: originPhysicalEpoch,
                },
              },
              commit
            )
        : undefined;
    const beforeDelivery = async () => {
      effectSignal.throwIfAborted();
      const acknowledged = workspaceScope
        ? await store.writeWorkspaceExecutionJournalIntent(workspaceScope.workspaceId, journal)
        : await reader.readInvocation(ref);
      effectSignal.throwIfAborted();
      if (withCreateDelivery) {
        return () => {
          effectSignal.throwIfAborted();
          if (acknowledged.remainingMs <= 0 || Date.now() >= deadlineUnixMs)
            throw new Error('NanoHost Create original native allowance is unavailable.');
        };
      }
      if (servingArtifact)
        await this.afterWorkerControlAcknowledgement(
          () => this.requireCurrentBackendPhysicalEpoch(identity, originPhysicalEpoch),
          effectSignal
        );
      else if (!withCollectionDelivery)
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
      const assertAuthority =
        typeof recheckAuthority === 'function' ? await recheckAuthority() : collection?.check;
      if (servingArtifact)
        await this.afterWorkerControlAcknowledgement(
          () => this.requireCurrentBackendPhysicalEpoch(identity, originPhysicalEpoch),
          effectSignal
        );
      return () => {
        effectSignal.throwIfAborted();
        cleanupCarriage?.assertCurrent();
        assertCapture?.();
        if (!withCollectionDelivery)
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
                sqlite
                  .prepare(`SELECT 1
              FROM agent_session_runtime_bindings b JOIN harness_instance_records h
                ON h.harness_instance_id=b.harness_instance_id
              JOIN sandbox_runtime_records s ON s.sandbox_runtime_id=h.sandbox_runtime_id
              WHERE b.agent_session_id=? AND b.workspace_id=? AND b.thread_id=?
                AND s.runtime_target_id=? AND s.origin_physical_epoch=?
                AND s.sandbox_binding_ref=? AND b.lifecycle_state IN ('open','closed')
                AND b.cleanup_state='clean' AND b.current_turn_id IS NULL
                AND b.current_attempt_id IS NULL AND h.operation_state IN ('idle','settled')`)
                  .get(
                    anchor.agentSessionId,
                    anchor.workspaceId,
                    anchor.threadId,
                    identity.runtimeTargetId,
                    originPhysicalEpoch,
                    cleanupTarget.sandboxBindingRef
                  )
              );
            // This exact live owner's map removal follows acknowledged session.close. A missing
            // SQL row alone supplies no close proof; keep this handle through its release fence.
            const detached =
              anchor &&
              live?.attemptId === other.attemptId &&
              live.terminalInspectionComplete &&
              !live.sharedHarness.bindings.has(anchor.agentSessionId);
            if (
              !anchor ||
              !isDeepStrictEqual(anchor, collected.get(other.attemptId)) ||
              sibling.phase !== 'closing' ||
              sibling.inputRef !== anchor.packageSnapshotId ||
              sibling.agentSessionId !== anchor.agentSessionId ||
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
        if (collection && !withCollectionDelivery)
          this.readNanoHost((owner) =>
            requireWorkspaceCollectionAttachment(owner, collection.attachment)
          );
        if (typeof assertAuthority === 'function') assertAuthority();
        const live = requireSchedulerExecutionAttempt(this.coreDb, attemptId);
        if (
          (!cleanup && live.phase !== 'open') ||
          (workspaceScope ? live.phase === 'closed' : live.phase !== 'closed' && !refusalFence()) ||
          live.backendId !== attempt.backendId ||
          live.agentSessionId !== attempt.agentSessionId ||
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
                native.liveStorage?.state !== 'reserved' ||
                native.liveStorage.attachmentGeneration !== pin.attachment.attachmentGeneration ||
                native.liveStorage.workspaceId !== attempt.workspaceId ||
                native.liveStorage.runtimeTargetId !== identity.runtimeTargetId ||
                native.liveStorage.currentAgentSessionId !== identity.agentSessionId ||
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

        const current = (() => {
          if (collectionJournal) return readExecutionJournalInvocation(collectionJournal, ref);
          const db = workspaceScope
            ? openAdmittedWorkspaceReadDb(workspaceScope.dataRoot, workspaceScope.workspaceId)
            : this.coreDb;
          try {
            return readExecutionJournalInvocation(db, ref);
          } finally {
            if (workspaceScope) db.sqlite.close();
          }
        })();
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
        const subject = readCreateReceiptSubject(this.coreDb, current, readNative, target);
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
        }).catch((error) => {
          consumption = undefined;
          throw error;
        });
        await consumption;
        return;
      }
      if (value.failureCode !== 'effect_failed') checkDeleteResult(value);
      const { resourceSummary: _diagnostic, stagingPath: _temporary, ...core } = value;
      const actual = commandInputHash(core);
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
            consume,
            collectionJournal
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
          await endWorkerTurnJournalStep(
            store,
            workspaceScope,
            consume,
            'completed',
            [actual],
            undefined,
            collectionJournal
          );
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
      if (withCreateDelivery) await withCreateDelivery(undefined, assertBeforeEnqueue);
      else if (withCollectionDelivery) await withCollectionDelivery(assertBeforeEnqueue);
      else assertBeforeEnqueue();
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
      }
      result = requireNanoHostResultObject(
        await this.sessionDispatch.effect({
          ...request,
          input: carriage,
          ...(cleanupCarriage ? { cleanupCarriage } : {}),
          ...(!workspaceScope && operation === 'sandbox.delete'
            ? { idleDeleteReceiptRequired: true }
            : {}),
          signal: effectSignal,
          beforeDelivery,
          ...(withCreateDelivery ? { withCreateDelivery } : {}),
          ...(withCollectionDelivery ? { withCollectionDelivery } : {}),
          consumeResult,
          deliveryDeadlineUnixMs: Math.min(deadlineUnixMs, grantDeadlineUnixMs ?? Infinity),
        })
      );
      // Explicit physical peers can return directly; the production dispatcher awaits this same consumer before ACK.
      await consumeResult(result);
      checkDeleteResult(result);
    } catch (error) {
      const notEnqueued =
        error instanceof NanoHostCleanupFinalWon ||
        (error instanceof NanoHostEffectNotEnqueuedError &&
          error.operation === operation &&
          error.requestId === request.requestId);
      if (!notEnqueued && cleanupTarget) {
        await fenceNanoHostSandboxRuntime(this.harnessWriter(), {
          sandboxBindingRef: cleanupTarget.sandboxBindingRef,
          timestamp: new Date().toISOString(),
        });
        await this.fenceWorkerStorageForSandbox(cleanupTarget.sandboxBindingRef);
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
              notEnqueued ? 'failed' : 'unknown',
              [],
              undefined,
              collectionJournal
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
    if (cleanupTarget && operation === 'sandbox.delete')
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
    if (!this.sessionDispatch?.expectResultOnly) {
      return null;
    }
    requireStoredNanoHostPhysicalEpoch(originPhysicalEpoch);
    const attemptId = this.requireAttemptId(identity.packageSnapshotId);
    const cleanupInput = {
      attemptId: attemptId,
      sandboxId: nanoHostSandboxIdFromBackendSessionId(identity.backendSessionId),
    };
    if (requireSchedulerExecutionAttempt(this.coreDb, attemptId).phase === 'closed') return null;
    return this.sessionDispatch.expectResultOnly(
      (['bridge.close', 'sandbox.delete'] as const).map((operation) => {
        const request = createNanoHostEffectRequest(identity, attemptId, operation, cleanupInput);
        return { kind: operation, originPhysicalEpoch, requestId: request.requestId! };
      })
    );
  }

  /** Reads the Sandbox of this exact backend incarnation for an existing local lookup. */
  private findDurableSandboxBinding(identity: WorkerGovernanceBackendSessionIdentity) {
    const incarnation = nanoHostIncarnationIdFromBackendSessionId(identity.backendSessionId);
    return this.validateCleanupBackend(
      this.readNanoHost((owner) =>
        readNanoHostCleanupBackend(owner, identity.packageSnapshotId, incarnation, false)
      ),
      identity
    ).sandbox;
  }

  /** Reads the original backend through its acknowledged Native worker. */
  private async readCleanupBackend(identity: WorkerGovernanceBackendSessionIdentity) {
    const owner = this.nanoHostOwner?.state === 'ready' ? this.nanoHostOwner.value : undefined;
    const incarnation = nanoHostIncarnationIdFromBackendSessionId(identity.backendSessionId);
    if (!owner?.readCleanupBackend)
      return this.validateCleanupBackend(
        this.readNanoHost((reader) =>
          readNanoHostCleanupBackend(reader, identity.packageSnapshotId, incarnation)
        ),
        identity
      );
    const read = await owner.readCleanupBackend(identity.packageSnapshotId, incarnation);
    if (read.state !== 'ready') throw new NanoHostCleanupFencePendingError();
    return this.validateCleanupBackend(read.value, identity);
  }

  /** Correlates the returned resident and backend facts with the requested original. */
  private validateCleanupBackend(
    selected: ReturnType<typeof readNanoHostCleanupBackend>,
    identity: WorkerGovernanceBackendSessionIdentity
  ) {
    const { anchor, sandbox } = selected;
    if (
      (anchor && !this.matchesDurableBackendSessionIdentity(anchor, identity)) ||
      (sandbox &&
        (sandbox.runtimeTargetId !== identity.runtimeTargetId ||
          sandbox.deploymentId !== identity.deploymentId ||
          (anchor &&
            (sandbox.sandboxBindingRef !== anchor.sandboxBindingRef ||
              sandbox.originPhysicalEpoch !== anchor.originPhysicalEpoch))))
    )
      throw new Error('NanoHost cleanup lineage does not match the requested runtime owner.');
    if (sandbox) requireStoredNanoHostPhysicalEpoch(sandbox.originPhysicalEpoch);
    return selected;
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
      anchor.agentSessionId === identity.agentSessionId &&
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
    const target = this.readNanoHost(({ sqlite }) =>
      sqlite
        .prepare(
          `SELECT predecessor_fenced AS predecessorFenced, ready,
                fresh_empty AS freshEmpty, physical_epoch AS physicalEpoch
         FROM nanohost_runtime_targets WHERE target_id = ?`
        )
        .get(runtimeTargetId)
    ) as
      | {
          readonly freshEmpty: number;
          readonly physicalEpoch: string | null;
          readonly predecessorFenced: number;
          readonly ready: number;
        }
      | undefined;
    if (
      !target ||
      target.predecessorFenced !== 1 ||
      target.ready !== 1 ||
      target.freshEmpty !== 1 ||
      !target.physicalEpoch ||
      !isEntityId('hepoch', target.physicalEpoch)
    ) {
      return null;
    }
    return target.physicalEpoch;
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
      agentSessionId: anchor.agentSessionId,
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
  private requireDurableAgentSessionProvenance(
    environmentPackage: AgentEnvironmentPackage,
    attemptId: string,
    historical?: AgentEnvironmentPackageSnapshotReadRecord
  ) {
    const anchor = this.readNanoHost((native) => getWorkerBackendSession(native, attemptId));
    const workspaceDb = historical
      ? null
      : openAdmittedWorkspaceReadDb(this.coreDb.dataRoot, environmentPackage.scope.workspaceId);
    let retainedSnapshot: AgentEnvironmentPackage;
    let normalizedSnapshot: AgentEnvironmentPackage;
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
    } finally {
      workspaceDb?.sqlite.close();
    }
    const attachment = this.readNanoHost(({ sqlite }) =>
      sqlite
        .prepare(
          `SELECT b.agent_session_runtime_binding_id AS agentSessionRuntimeBindingId,
              b.agent_session_compatibility_key AS agentSessionCompatibilityKey,
              b.workspace_id AS workspaceId, b.thread_id AS threadId,
              b.native_handle_state AS nativeHandleState, b.native_handle_digest AS nativeHandleDigest,
              h.harness_instance_id AS harnessInstanceId, h.harness_binding_ref AS harnessBindingRef,
              h.harness_compatibility_key AS harnessCompatibilityKey,
              s.sandbox_compatibility_key AS sandboxCompatibilityKey,
              s.sandbox_runtime_id AS sandboxRuntimeId,
              s.sandbox_binding_ref AS sandboxBindingRef, s.runtime_target_id AS runtimeTargetId,
              s.origin_physical_epoch AS originPhysicalEpoch,
              t.deployment_id AS deploymentId
       FROM agent_session_runtime_bindings b
       JOIN harness_instance_records h ON h.harness_instance_id = b.harness_instance_id
       JOIN sandbox_runtime_records s ON s.sandbox_runtime_id = h.sandbox_runtime_id
       JOIN nanohost_runtime_targets t ON t.target_id = s.runtime_target_id
       WHERE b.agent_session_id = ?`
        )
        .get(environmentPackage.scope.agentSessionId)
    ) as
      | {
          agentSessionRuntimeBindingId: string;
          agentSessionCompatibilityKey: string;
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
              agent_session_id AS agentSessionId, input_ref AS inputRef,
              binding_ref AS bindingRef
       FROM scheduler_execution_attempts WHERE attempt_id = ?`
      )
      .get(attemptId) as
      | {
          workspaceId: string;
          threadId: string;
          turnId: string;
          agentSessionId: string;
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
        proofAgentSessionId: scope.agentSessionId,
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
    if (
      attachment.agentSessionCompatibilityKey !==
      nanoHostAgentSessionCompatibilityKey(retainedSnapshot)
    )
      reject('package-binding-lineage/agent-session-key');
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
    if (anchor.agentSessionId !== scope.agentSessionId)
      reject('package-binding-lineage/anchor-agent-session');
    if (anchor.packageSnapshotId !== environmentPackage.snapshotId)
      reject('package-binding-lineage/anchor-snapshot');
    if (lease.workspaceId !== scope.workspaceId) reject('package-binding-lineage/lease-workspace');
    if (lease.threadId !== scope.threadId) reject('package-binding-lineage/lease-thread');
    if (lease.turnId !== scope.turnId) reject('package-binding-lineage/lease-turn');
    if (lease.agentSessionId !== scope.agentSessionId)
      reject('package-binding-lineage/lease-agent-session');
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
      anchor.backendSessionId !==
      nanoHostBackendSessionId(attachment.sandboxRuntimeId, environmentPackage.snapshotId)
    )
      reject('package-binding-lineage/backend-session');
    if (
      anchor.stagingDirectoryRef !==
      `server/runtime/worker-backend-sessions/${environmentPackage.snapshotId}`
    )
      reject('package-binding-lineage/staging-directory');
    if (anchor.transientProviderInstanceId !== null)
      reject('package-binding-lineage/transient-provider');
    return { ...attachment, anchor };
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
    inspection: NanoHostAgentSessionContinuityInspection,
    retirement?: Pick<NanoHostIdleSandboxEviction, 'sandboxBindingRef' | 'originPhysicalEpoch'>
  ) {
    const closedWithoutEffects = this.coreDb.sqlite.prepare(`
      SELECT 1 FROM scheduler_execution_attempts AS a
      JOIN scheduler_admission_entries AS q
        ON q.queue_entry_id = a.queue_entry_id AND q.workspace_id = a.workspace_id
        AND q.thread_id = a.thread_id AND q.turn_id = a.turn_id
      WHERE a.attempt_id = ? AND a.schema_version = 1 AND q.schema_version = 1 AND a.phase = 'closed' AND a.disposition = 'not_accepted'
        AND a.operation_id IS NULL AND a.deadline IS NULL
        AND a.agent_session_id = ? AND a.workspace_id = ? AND a.thread_id = ? AND a.turn_id = ?
        AND a.input_ref = ? AND a.binding_ref = ? AND q.backend_id = 'nanohost'
    `);
    return this.readNanoHost(({ sqlite }) => {
      const anchors = sqlite
        .prepare(`SELECT schema_version AS schemaVersion, attempt_id AS attemptId,
          workspace_id AS workspaceId, thread_id AS threadId,
          turn_id AS turnId, package_snapshot_id AS packageSnapshotId,
          sandbox_binding_ref AS sandboxBindingRef, runtime_target_id AS runtimeTargetId,
          origin_physical_epoch AS originPhysicalEpoch,
          worker_route_binding_json AS routeBinding, worker_recovery_json AS recovery
          FROM worker_backend_sessions a WHERE agent_session_id = ?
          AND ((a.sandbox_binding_ref=? AND a.origin_physical_epoch=?) OR (? IS NULL AND EXISTS (
            SELECT 1 FROM agent_session_runtime_bindings b
            JOIN harness_instance_records h ON h.harness_instance_id=b.harness_instance_id
            JOIN sandbox_runtime_records s ON s.sandbox_runtime_id=h.sandbox_runtime_id
            WHERE b.agent_session_runtime_binding_id=? AND b.harness_instance_id=?
            AND b.agent_session_id=a.agent_session_id AND b.workspace_id=a.workspace_id AND b.thread_id=a.thread_id
            AND s.sandbox_binding_ref=a.sandbox_binding_ref AND s.runtime_target_id=a.runtime_target_id
            AND s.origin_physical_epoch=a.origin_physical_epoch)))
          ORDER BY created_at DESC, attempt_id DESC`)
        .iterate(
          inspection.agentSessionId,
          retirement?.sandboxBindingRef ?? null,
          retirement?.originPhysicalEpoch ?? null,
          retirement?.sandboxBindingRef ?? null,
          inspection.agentSessionRuntimeBindingId,
          inspection.harnessInstanceId
        ) as NodeJS.Iterator<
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
        > & { schemaVersion: unknown; routeBinding: string | null; recovery: string | null }
      >;
      const noEffectPackages = new Set<string>();
      for (const anchor of anchors) {
        readRetainedV1(anchor, () => anchor);
        if (
          anchor.routeBinding === null &&
          anchor.recovery === null &&
          closedWithoutEffects.get(
            anchor.attemptId,
            inspection.agentSessionId,
            anchor.workspaceId,
            anchor.threadId,
            anchor.turnId,
            anchor.packageSnapshotId,
            anchor.sandboxBindingRef
          )
        ) {
          noEffectPackages.add(anchor.packageSnapshotId);
          continue;
        }
        return { ...anchor, noEffectPackages };
      }
    });
  }

  /** Reads the immutable prior package and lease; retirement selects only a read-only historical owner. */
  private readDurableAgentSession(
    inspection: NanoHostAgentSessionContinuityInspection,
    retirement?: Pick<
      NanoHostIdleSandboxEviction,
      'originPhysicalEpoch' | 'priorEpoch' | 'sandboxBindingRef'
    >
  ): {
    environmentPackage: AgentEnvironmentPackage;
    attemptId: string;
    historical: AgentEnvironmentPackageSnapshotReadRecord;
    ownerAdmitted: boolean;
  } {
    const latest = this.readNativeProofAnchor(inspection, retirement);
    if (!latest) throw new Error('Workspace release collection lineage is unavailable.');
    const workspaceStatus = this.readRetiringWorkspaceStatus(latest.workspaceId);
    if (workspaceStatus === 'deleted') {
      throw new WorkerNativeProofValidationError('package-binding-lineage/workspace-deleted');
    }
    // Inspection must preserve a missing Workspace rather than recreate canonical storage.
    const workspaceDb = retirement
      ? this.openRetiringWorkspaceDb(latest.workspaceId)
      : openAdmittedWorkspaceReadDb(this.coreDb.dataRoot, latest.workspaceId);
    let historical: AgentEnvironmentPackageSnapshotReadRecord;
    try {
      historical = requireAgentEnvironmentPackageSnapshot(
        workspaceDb,
        latest.workspaceId,
        latest.packageSnapshotId
      );
    } finally {
      workspaceDb.sqlite.close();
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
  private restoreDurableAgentSession(
    inspection: NanoHostAgentSessionContinuityInspection
  ): NanoHostBackendTurnSession {
    const { environmentPackage, attemptId } = this.readDurableAgentSession(inspection);
    this.restoreSession(environmentPackage, attemptId);
    return this.requireSession(environmentPackage.snapshotId);
  }

  /** Recognizes completed handoff from existing authorities without admitting the historical package. */
  private hasRecordedRetiringProof(
    inspection: NanoHostAgentSessionContinuityInspection,
    retirement: Pick<NanoHostIdleSandboxEviction, 'originPhysicalEpoch' | 'sandboxBindingRef'>,
    workSlotRef?: string
  ): boolean {
    if (!inspection.nativeHandleDigest) return false;
    const latest = this.readNativeProofAnchor(inspection, retirement);
    if (!latest) return false;
    // The cleanup owner already knows the exact Workspace; opaque executable discovery excludes it.
    const scope = nativeProductMetadataScope(this.coreDb.dataRoot, {
      kind: 'workspace',
      workspaceId: latest.workspaceId,
    });
    const row = readNativeProduct(scope, 'agent-session', inspection.agentSessionId);
    const ownerAdmitted =
      this.readRetiringWorkspaceStatus(latest.workspaceId) === 'active' &&
      isScopeAdmitted(this.coreDb.dataRoot, 'workspace', latest.workspaceId);
    if (!row && ownerAdmitted) return false;
    let session: ReturnType<typeof AgentSessionRecordSchema.parse>;
    if (row) session = AgentSessionRecordSchema.parse(row.record);
    else {
      // Only this exact non-admitted cleanup owner can read retained-only metadata; never migrate it.
      const workspaceRoot = join(this.coreDb.dataRoot, 'workspaces', latest.workspaceId);
      const runtimeRoot = join(workspaceRoot, 'runtime');
      const sessionsRoot = join(runtimeRoot, 'agent-sessions');
      const sessionRoot = join(sessionsRoot, inspection.agentSessionId);
      try {
        for (const directory of [workspaceRoot, runtimeRoot, sessionsRoot, sessionRoot])
          assertCanonicalDirectory(directory);
        const value = JSON.parse(readCanonicalTextFile(join(sessionRoot, 'session.json')));
        try {
          // The existing family decoder checks required semantics before projecting retained V1.
          session = AgentSessionRecordSchema.parse(
            decodeControlProduct('agent-session', value, scope.owner)
          );
        } catch {
          throw new WorkerNativeProofValidationError('retiring-proof-handoff/lineage-conflict');
        }
      } catch (cause) {
        if (cause instanceof WorkerNativeProofValidationError) throw cause;
        const missing =
          cause instanceof SyntaxError ||
          (cause instanceof Error && 'code' in cause && cause.code === 'ENOENT');
        throw new WorkerNativeProofValidationError(
          missing
            ? 'retiring-proof-handoff/missing-proof'
            : 'retiring-proof-handoff/owner-discovery-refused'
        );
      }
    }
    if (
      session.id !== inspection.agentSessionId ||
      session.nativeHandleDigest !== inspection.nativeHandleDigest ||
      !session.retainedStorage ||
      (workSlotRef !== undefined && session.retainedStorage.workSlotRef !== workSlotRef)
    )
      return false;
    if (
      session.environmentPackageSnapshotId === null ||
      (session.environmentPackageSnapshotId !== latest.packageSnapshotId &&
        !latest.noEffectPackages.has(session.environmentPackageSnapshotId)) ||
      session.workspaceId !== latest.workspaceId ||
      session.threadId !== latest.threadId ||
      latest.sandboxBindingRef !== retirement.sandboxBindingRef ||
      latest.originPhysicalEpoch !== retirement.originPhysicalEpoch
    )
      return false;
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
  private recognizeDurableAgentSessionProof(
    inspection: NanoHostAgentSessionContinuityInspection,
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
      this.readDurableAgentSession(inspection, retirement);
    const attachment = this.requireDurableAgentSessionProvenance(
      environmentPackage,
      attemptId,
      retirement ? historical : undefined
    );
    const diagnostic = {
      proofAgentSessionId: environmentPackage.scope.agentSessionId,
      packageSnapshotId: environmentPackage.snapshotId,
      attemptId: attemptId,
      originPhysicalEpoch: attachment.anchor.originPhysicalEpoch,
      attachmentPhysicalEpoch: attachment.originPhysicalEpoch,
    };
    if (
      attachment.agentSessionRuntimeBindingId !== inspection.agentSessionRuntimeBindingId ||
      attachment.harnessInstanceId !== inspection.harnessInstanceId ||
      attachment.harnessBindingRef !== inspection.harnessBindingRef ||
      attachment.harnessCompatibilityKey !== inspection.harnessCompatibilityKey ||
      attachment.nativeHandleState !== 'ready' ||
      attachment.nativeHandleDigest !== digest ||
      environmentPackage.scope.agentSessionId !== inspection.agentSessionId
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
    const recorded =
      retirement &&
      this.hasRecordedRetiringProof(inspection, retirement, retainedStorage.workSlotRef);
    if (!ownerAdmitted && !recorded) {
      throw new WorkerNativeProofValidationError(
        'retiring-proof-handoff/lineage-conflict',
        diagnostic
      );
    }
    const live = [...this.sessions.values()].find(
      (session) => session.agentSessionRuntimeBindingId === inspection.agentSessionRuntimeBindingId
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
  private async handoffDurableAgentSessionProof(
    inspection: NanoHostAgentSessionContinuityInspection,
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
      (session) => session.agentSessionRuntimeBindingId === inspection.agentSessionRuntimeBindingId
    );
    if (liveSession) liveSession.acceptedProofUnrecorded = true;
    const proof = this.recognizeDurableAgentSessionProof(inspection, retirement);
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
          inspection.agentSessionId,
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
      const cachedBinding = liveSession.sharedHarness.bindings.get(inspection.agentSessionId);
      if (cachedBinding?.agentSessionRuntimeBindingId === inspection.agentSessionRuntimeBindingId) {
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
  private async closeDurableAgentSession(
    inspection: NanoHostAgentSessionContinuityInspection,
    idleCloseDrain?: IdleSandboxCloseDrain,
    loginDeparture?: WorkerGovernanceAgentSessionContinuityInput['loginDeparture'],
    memberTurnover = false
  ): Promise<void> {
    if (this.nanoHostOwner) {
      if (!idleCloseDrain && !memberTurnover) this.unavailableNanoHostRuntime();
      this.harnessTurnLifecycle();
    }
    if (this.agentSessionCloseOwners.has(inspection.agentSessionRuntimeBindingId)) {
      throw new Error('NanoHost AgentSession close already has a live producer.');
    }
    const session = this.restoreDurableAgentSession(inspection);
    const closeOwner: NanoHostAgentSessionCloseOwner = {
      inspection,
      pending: null,
      ...(idleCloseDrain ? { drain: idleCloseDrain } : {}),
      ...(memberTurnover ? { memberTurnover: true } : {}),
      ...(loginDeparture ? { loginDeparture } : {}),
    };
    const packageSnapshotId = session.environmentPackage.snapshotId;
    if (!idleCloseDrain)
      this.requireRc2SoleParticipantStop(
        inspection.agentSessionId,
        session.sharedHarness.sandbox.sandboxBindingRef
      );
    const sandbox = this.readNanoHost(({ sqlite }) =>
      sqlite
        .prepare(`SELECT sandbox_runtime_id AS id,
      drain_state AS drainState FROM sandbox_runtime_records WHERE sandbox_binding_ref=?`)
        .get(session.sharedHarness.sandbox.sandboxBindingRef)
    ) as { id: string; drainState: string } | undefined;
    this.agentSessionCloseOwners.set(inspection.agentSessionRuntimeBindingId, closeOwner);
    try {
      if (idleCloseDrain) {
        if (
          !this.readIdleCloseAuthority({
            harnessInstanceId: inspection.harnessInstanceId,
            harnessBindingRef: inspection.harnessBindingRef,
            agentSessionId: inspection.agentSessionId,
            agentSessionRuntimeBindingId: inspection.agentSessionRuntimeBindingId,
          })
        )
          throw new Error(
            'NanoHost durable idle close has no positive idle Core binding authority.'
          );
        this.requireIdleSandboxCloseDrain(session, idleCloseDrain);
      }
      if (memberTurnover) {
        await claimNanoHostIdleCaptureDrain(
          this.coreDb,
          {
            memberTurnover: true,
            harnessBindingRef: session.harnessBindingRef,
            harnessInstanceId: session.harnessInstanceId,
            agentSessionId: inspection.agentSessionId,
            agentSessionRuntimeBindingId: session.agentSessionRuntimeBindingId,
            attemptId: session.attemptId,
            sandboxBindingRef: session.sharedHarness.sandbox.sandboxBindingRef,
            originPhysicalEpoch: session.sharedHarness.sandbox.originPhysicalEpoch,
          },
          this.harnessTurnLifecycle()
        );
      }
      await this.collectWorkspaceSnapshot(session, 'successor', idleCloseDrain);
      const closed = await this.queueAndWaitForHarnessOperation(session, 'session.close', {
        agentSessionId: inspection.agentSessionId,
        agentSessionRuntimeBindingId: inspection.agentSessionRuntimeBindingId,
      });
      if (closed.state !== 'closed' || closed.privateState !== 'absent')
        throw new Error('NanoHost Harness session.close result is incompatible.');
      if (!memberTurnover && sandbox?.drainState === 'accepting')
        await restoreNanoHostSandboxAdmissionIfSafe(this.coreDb, { sandboxRuntimeId: sandbox.id });
    } catch (error) {
      if (memberTurnover)
        await drainNanoHostSandboxAdmission(this.harnessWriter(), {
          sandboxBindingRef: session.sharedHarness.sandbox.sandboxBindingRef,
          originPhysicalEpoch: session.sharedHarness.sandbox.originPhysicalEpoch,
        });
      throw error;
    } finally {
      // Idle close restores a Turn handle only for collection and close, not active occupancy.
      // Sandbox identities repeat on later compatible creation, so retaining it can block admission.
      this.agentSessionCloseOwners.delete(inspection.agentSessionRuntimeBindingId);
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
    steer?: { readonly target: TaskSteerTarget; readonly control: TaskSteerControl }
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
    const closeOwner = this.agentSessionCloseOwners.get(session.agentSessionRuntimeBindingId);
    if (
      operation === 'session.close' &&
      attempt.phase === 'closed' &&
      this.nanoHostOwner &&
      !closeOwner?.drain &&
      !closeOwner?.memberTurnover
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
        if (session.initialHarnessLogin?.pending === pending)
          this.failHarnessLoginDeliveries(session);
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
        agentSessionId: session.environmentPackage.scope.agentSessionId,
        agentSessionRuntimeBindingId: session.agentSessionRuntimeBindingId,
      };
      const consumerReceipt = this.readIdleCloseAuthority(identity);
      if (consumerReceipt === null)
        throw new Error('NanoHost durable idle close has no positive idle Core binding authority.');
      pending.coreIdleClose = {
        authority: consumerReceipt,
        ...(drain ? { drain } : {}),
        ...(closeOwner?.memberTurnover ? { memberTurnover: true } : {}),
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
        pending.sequence = await queueNanoHostHarnessOperation(
          this.coreDb,
          {
            ...(operation === 'session.open'
              ? {
                  participantClaim: {
                    agentId: session.environmentPackage.agent.agentId,
                    attemptId: session.attemptId,
                    packageSnapshotId: session.environmentPackage.snapshotId,
                    // This is the actual admitted rc2 envelope, not proof of co-resident exposure.
                    exposureDigest: `sha256:${session.sharedHarness.sandbox.sandboxCompatibilityKey}`,
                  },
                }
              : {}),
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
      const exchange = session.initialHarnessLogin;
      if (exchange?.pending === pending) {
        if (!exchange.completed) this.failHarnessLoginDeliveries(session);
        // Release the original command owner before joining its governed cleanup caller.
        await exchange.settlement?.catch(() => {});
      }
    }
    const exchange = session.initialHarnessLogin;
    if (exchange?.pending === pending && (exchange.failure || !exchange.completed))
      throw new Error('Native Login start delivery requires inspection.');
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
        const session = [...this.sessions.values()].find(
          (value) => value.initialHarnessLogin?.pending === pending
        );
        if (session) this.failHarnessLoginDeliveries(session);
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
            !retainedResult && !pending.operationId && pending.coreIdleClose?.memberTurnover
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
          } else if (dispatchedId) {
            await markNanoHostHarnessOperationUnknown(this.harnessWriter(), {
              harnessBindingRef,
              operationId: dispatchedId,
              timestamp: new Date().toISOString(),
            });
          } else if (pending.sequence !== null) {
            const prepared = pending.journal?.prepared?.command;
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
      agentSessionId: session.environmentPackage.scope.agentSessionId,
      agentSessionRuntimeBindingId: session.agentSessionRuntimeBindingId,
    }).catch((cause: unknown) => {
      // A dispatched or unknown predecessor can still own the slot on a later pass.
      // Failure to obtain this observation supplies no outcome for the accepted Worker final.
      throw new NanoHostHarnessOutageError('NanoHost terminal inspection is unavailable.', {
        cause,
      });
    });
    const binding = session.sharedHarness.bindings.get(
      session.environmentPackage.scope.agentSessionId
    );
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
      agentSessionId: session.environmentPackage.scope.agentSessionId,
      packageSnapshotId: session.environmentPackage.snapshotId,
      requestId: session.environmentPackage.scope.requestId ?? null,
      threadId: session.environmentPackage.scope.threadId,
      turnId: session.environmentPackage.scope.turnId,
      workspaceId: session.environmentPackage.scope.workspaceId,
    });
    session.nativeSessionReusable =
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

/** Requires one attached storage association for a restored durable Sandbox. */
function requireAttachedWorkerStorageBinding(
  owner: Pick<CoreDb, 'sqlite'>,
  sandboxBindingRef: string,
  runtimeTargetId: string
): WorkerStorageBinding {
  const binding = getWorkerStorageBindingForSandbox(owner, { sandboxBindingRef });
  if (!binding || binding.state !== 'attached' || binding.runtimeTargetId !== runtimeTargetId) {
    throw new Error('NanoHost persisted Sandbox storage binding is missing or fenced.');
  }
  return binding;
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
    agentSessionId: scope.agentSessionId,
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
      (attempt.agentSessionId !== null && attempt.agentSessionId !== scope.agentSessionId) ||
      (attempt.inputRef !== null && attempt.inputRef !== environmentPackage.snapshotId)
    )
      return false;
    if (attempt.deadline === null) {
      // Selected old-resident retirement precedes binding; incoming storage preparation precedes
      // submission. Both use exact current admission, never a not-yet-issued worker route token.
      if (attempt.agentSessionId !== null) {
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
    const threads = store.listThreads(scope.workspaceId);
    const thread = threads.find((thread) => thread.id === contributor.threadId);
    if (!thread || workspaceIdForOwner(thread.owner) !== scope.workspaceId) return false;
    const audienceOwner = {
      getDataRoot: () => store.getDataRoot(),
      getWorkspace: () => workspace,
      getThread: (workspaceId: string, threadId: string) => store.getThread(workspaceId, threadId),
      getWorkspaceResourceAccess: (workspaceId: string) => {
        if (!readRuntimeConfig) throw new Error('Current Workspace Policy is unavailable.');
        const loaded = readRuntimeConfig().workspaceConfigs.find(
          (entry) => entry.workspaceId === workspaceId
        );
        if (!loaded) throw new Error('Current Workspace Policy is unavailable.');
        return readCurrentWorkspacePolicy({
          coreDb,
          workspaceId,
          policy: loaded.config.workspace.policy?.mediation ?? {
            schemaVersion: 1 as const,
            statements: [],
          },
        });
      },
    };
    return (
      isThreadVisible(audienceOwner, thread, requesterUserId, false, 'thread.read', {
        kind: 'agent',
        userId: requesterUserId,
        agentId: environmentPackage.agent.agentId,
        processId: scope.agentSessionId,
      }) &&
      canDiscloseThreadToAudience(
        audienceOwner,
        thread,
        threads.find((candidate) => candidate.id === scope.threadId) ?? null
      )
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
function nanoHostAgentSessionCompatibilityKey(
  environmentPackage: AgentEnvironmentPackagePreview
): string {
  // AEP policy paths are already materialized; only its embedded key preserves the admitted inputs.
  const sessionCompatibilityKey = agentSessionCompatibilityKeyFromPackage(environmentPackage);
  return deriveNanoHostAgentSessionCompatibilityKey({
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
