import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type {
  WorkspaceInputSnapshot,
  WorkspaceMaterializationRecord,
  WorkspaceSynchronizationBackendKind,
} from '@openkit/app-api-schemas';
import { workspaceSyncReviewPatchBytes } from '@openkit/app-api-schemas';
import {
  type AgentEnvironmentPackage,
  type SessionWorkspaceMaterializationPlan,
  WorkerCredentialReceiptSchema,
  type WorkerGovernanceBackendCapabilities,
  WorkerGovernanceBackendCapabilitiesSchema,
} from '@openkit/config-schema';
import {
  allocateEntityId,
  compareCodeUnits,
  deriveEntityId,
  GitFailureExplanationSchema,
  isEntityId,
  isRecord,
  isSealedTurnTerminal,
  readRetainedV1,
  responsibleUserIdForActor,
  type StopReason,
  workspaceIdForOwner,
} from '@openkit/protocol';
import { workerSessionInputPaths } from '@openkit/worker-protocol';
import { readSupportedAgentSetupFeatures } from '../agents/setup-resolver.js';
import { publishedErrorMessage } from '../api-errors.js';
import { ArtifactAuthorityError } from '../artifact-authority.js';
import {
  currentSchedulerAdmissionWorkspaceAuthority,
  currentWorkerLineageWorkspaceAuthority,
  readCurrentWorkspacePolicy,
} from '../auth/operation-authorizer.js';
import {
  canDiscloseThreadToAudience,
  isArtifactVisible,
  isThreadVisible,
} from '../auth/thread-visibility.js';
import { listWorkspaceCapabilityCalls } from '../capability/usage-ledger.js';
import { prepareArtifactSourceInputs } from '../context/artifact-source-files.js';
import { openBoundedSourceView } from '../context/bounded-source-view.js';
import { prepareKnowledgeOverview } from '../context/knowledge-overview.js';
import { prepareMaterialSourceInput } from '../context/material-source-files.js';
import {
  admitModelRequest,
  ModelRequestAdmissionError,
} from '../context/model-request-admission.js';
import { prepareTurnFileSourceInputs } from '../context/turn-source-files.js';
import { createWorkerContextPackageAuthorityReader } from '../context/worker-context-authorities.js';
import {
  createWorkerContextPackageFiles,
  createWorkerContextPackageTrace,
  isChatSubordinateTaskTurn,
  projectWorkerContextRequest,
  readWorkerContextPackageTrace,
  type WorkerContextPackageFiles,
  type WorkerContextPackageKnowledgeExclusion,
  type WorkerContextPackageKnowledgeSelectionInput,
  type WorkerContextPackageKnowledgeSelectionReference,
  type WorkerContextPackageMaterialExclusion,
  type WorkerContextPackageMaterialSelectionInput,
  type WorkerContextPackageSourceFileInput,
  type WorkerContextPackageTrace,
  writeWorkerContextPackageFiles,
  writeWorkerContextPackageTrace,
} from '../context/worker-context-package.js';
import { workerInputWithKnowledgeOverview } from '../context/worker-overview-input.js';
import { readAssistantTaskHandoffSource } from '../internal-agents/assistant-handoff-source.js';
import {
  type FsStore,
  StoreRecordNotFoundError,
  type TerminalTurnPublication,
} from '../lib/store.js';
import { OperationError, WORKSPACE_ACCESS_DENIED } from '../operation-error.js';
import { createOperationEngine } from '../operation-invocation.js';
import { PolicyInterception } from '../policy/interception.js';
import { WORKER_TURN_LAUNCH_POLICY_SNAPSHOT_ID } from '../policy/permission-decisions.js';
import {
  findSchedulerAdmissionForTurn,
  requireSchedulerAdmissionEntry,
  requireSchedulerExecutionAttemptAdmissionContext,
  type SchedulerWorkerStorageChoice,
} from '../scheduler-records.js';
import { assertAgentWorkNotPaused } from '../security/agent-work-pause.js';
import { receiveContextInfluence } from '../security/context-influence.js';
import type { FileStorageAdmission } from '../storage/artifacts/file-admission.js';
import { openControlStoreProductReadHandle } from '../storage/control-store-product-records.js';
import { getControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import { ControlStoreWorkerError } from '../storage/control-store-worker-error.js';
import {
  hasCoreWorkerFinalIntake,
  inspectAcceptedNanoHostFinalInDb,
  type NanoHostAcceptedFinalCommitment,
  readNanoHostFinalCloseDecision,
  verifyNanoHostCleanupSubmitPlacement,
} from '../storage/core-journal-native.js';
import {
  bindWorkspaceSqlite,
  type CoreDb,
  openAdmittedWorkspaceReadDb,
  type WorkspaceDb,
} from '../storage/db.js';
import { workspaceDbPath } from '../storage/fs-layout.js';
import {
  prepareKnowledgeRetrievalTraceRead,
  resolveWorkspaceKnowledgeRetrievalPages,
} from '../storage/index-rebuild.js';
import { requireNanoHostObservation } from '../storage/nanohost-observation.js';
import {
  type NanoHostUnenqueuedTurnStart,
  type NanoHostWorkerRecoveryState,
  type NanoHostWorkspaceCleanupProof,
  NanoHostWorkspaceCleanupProofSchema,
} from '../storage/nanohost-recovery-codecs.js';
import {
  matchesNanoHostCleanupInspection,
  type NanoHostRecoveryMutation,
  readNanoHostCleanupOnly,
  readNanoHostPhysicalCleanupReceipt,
  readNanoHostRecoveryLease,
} from '../storage/nanohost-recovery-native.js';
import { readRetainedNanoHostSubmission } from '../storage/nanohost-submitted-lease.js';
import { vaultCredentialWriterOf } from '../storage/vault-native-codecs.js';
import {
  readWorkObservationTurnBinding,
  readWorkspaceObservationCutoff,
} from '../storage/work-observations.js';
import { readWorkerFinalEvidenceOrNull } from '../storage/worker-control-final-status-codecs.js';
import {
  AgentSessionRetainedStorageSchema,
  isCurrentAgentSessionStatus,
} from '../storage/workspace-file-records.js';
import { withLifecycleStageTelemetry } from '../telemetry.js';
import { refreshWorkerCodexLogin } from '../vault/codex-login-refresh.js';
import { assertCoreMayRotateCredentialFamily } from '../vault/credential-writer.js';
import { hasCompletedVaultBindingRevocation } from '../vault/vault-admin-audit-events.js';
import type { VaultBackend } from '../vault/vault-backend.js';
import { vaultSecretMaterialToString } from '../vault/vault-backend.js';
import { createVaultOperationImplementations } from '../vault/vault-operation-implementations.js';
import { getVaultReference, type VaultReferenceRecord } from '../vault/vault-references.js';
import { createVaultUseAuditedBackend } from '../vault/vault-use-audited-backend.js';
import { getVaultInjectionPlan } from '../vault-injection-plans.js';
import {
  type CreateVaultInjectionReceiptInput,
  getVaultInjectionReceipt,
  listVaultInjectionReceipts,
} from '../vault-injection-receipts.js';
import {
  executeControlMaterialCommand,
  type QueuedThreadMaterialSelection,
  readWorkspaceMaterialSensitivity,
  selectQueuedThreadMaterialRevision,
} from '../workspace-materials.js';
import {
  AgentEnvironmentSnapshotReadError,
  agentSessionCompatibilityKeyFromPackage,
  recordAgentEnvironmentPackageSnapshot,
  requireAgentEnvironmentPackageSnapshot,
} from './aep-snapshot-ledger.js';
import {
  type AgentEnvironmentPackagePreview,
  assertCredentialBackendMatchesReference,
  assertCurrentWorkerCredentialAuthority,
  type PreparedWorkerContextPackage,
  type ResolveAgentEnvironmentBackendInput,
  type ResolvedAgentEnvironmentRuntimeEnvCredential,
  type ResolvedAgentEnvironmentRuntimeFileCredential,
  resolveAgentEnvironmentPackage,
  resolveAgentEnvironmentPackageMetadata,
} from './agent-environment.js';

export { agentSessionCompatibilityKeyFromPackage } from './aep-snapshot-ledger.js';

import { DeterministicAgentPreparationError } from './agent-preparation-error.js';
import {
  assertLaunchPackageMatchesRetirementSelection,
  buildSchedulerRetirementSelection,
  readReleasedSandboxRefusalPredecessor,
} from './execution-attempt-records.js';
import {
  acceptSchedulerExecutionObservation,
  bindNanoHostAttemptPreparation,
  bindSchedulerExecutionAttemptSession,
  closeSchedulerExecutionAttemptWithFence,
  ExecutionAttemptRefusal,
  finalizeSchedulerExecutionAttemptInput,
  isSchedulerExecutionBusyRefusal,
  listOpenSchedulerExecutionAttempts,
  listSchedulerExecutionAttemptsForTurn,
  markSchedulerExecutionAttemptClosing,
  recordSchedulerExecutionOperation,
  requireSchedulerExecutionAttempt,
  schedulerExecutionCorrelation,
  withSchedulerPreparationPublication,
} from './execution-attempts.js';
import { requireExecutionCredentialReceipts } from './execution-backend.js';
import {
  createExecutionStepJournalReader,
  decodeExecutionJournalSpan,
  readExecutionJournalInvocation,
  readExecutionJournalLinkedInspections,
  readExecutionJournalRoot,
  WORKSPACE_WORKER_TURN_EXECUTION_DEFINITION,
} from './execution-journal.js';
import type {
  ExecutionJournalAdmission,
  ExecutionJournalIntent,
  ExecutionStepControl,
  ExecutionStepRef,
} from './execution-step-journal.js';
import { readGoalTaskPolicyContext } from './goal-task-policy-context.js';
import {
  applyPreparedHarnessLoginSelection,
  assertHarnessLoginReplacement,
  assertPreparedHarnessLoginSelection,
  prepareHarnessLoginSelection,
} from './harness-login-selection.js';
import { commandInputHash } from './idempotent-command.js';
import type { AdmittedNanoHostAttemptRecovery } from './nanohost-attempt-recovery.js';
import type {
  NanoHostClaimedCleanupResult,
  NanoHostCleanupCarriage,
  NanoHostTransferredCleanupClaim,
  NanoHostUndispatchedCleanupClaim,
} from './nanohost-cleanup-continuation.js';
import {
  createNanoHostEffectRequest,
  type NanoHostCreatorSession,
  nanoHostExactDeleteDigest,
  nanoHostIncarnationIdFromBackendSessionId,
  nanoHostSandboxIdFromBackendSessionId,
} from './nanohost-effect-identity.js';
import { drainNanoHostSandboxAdmission } from './nanohost-harness.js';
import { requireReleasedLoginPredecessor } from './nanohost-harness-records.js';
import { getNanoHostRuntimeTarget } from './nanohost-runtime-target-records.js';
import type { NanoHostEnvironmentRead } from './native-environment.js';
import { selectThreadNativeResumeSource } from './native-resume-selection.js';
import { TurnStartValidationError } from './orchestrator.js';
import { listThreadPendingRequests, pendingRequestSystemActor } from './pending-requests.js';
import {
  readConfiguredWorkerProviderAccessShape,
  requireWorkerProviderBindings,
  requireWorkerProviderProtection,
  WorkerProviderCredentialBindingSchema,
  workerProviderBackendSummary,
} from './provider-credential-binding.js';
import type { PublicNetworkConfiguration } from './public-network-grants.js';
import { readFrozenSchedulerInput } from './scheduler-dispatch-frozen-input.js';
import { readFrozenSchedulerInputForTurn } from './scheduler-dispatch-input.js';
import type {
  AgentSessionReadModel,
  CommitPreparedAgentSessionForTurnInput,
  CommittedHarnessLoginPreparation,
  PrepareAgentSessionForTurnInput,
  PreparedAgentSessionForTurn,
  PreparedCurrentAgentSession,
  RuntimeCapabilities,
  RuntimeCredentialWithdrawal,
  RuntimeEventFamily,
  RuntimeItemType,
  TaskSteerAvailability,
  TaskSteerControl,
  TaskSteerRunTarget,
  TaskSteerTarget,
  TurnCommandRuntimeContext,
  TurnExecutor,
  TurnStartRuntimeContext,
} from './types.js';
import { projectWorkerBackendCleanup } from './worker-backend-cleanup-projection.js';
import {
  getWorkerBackendSession,
  getWorkerBackendSessionByPackage,
  readNanoHostCreatorForSession,
  type WorkerBackendSessionRecord,
  workerBackendImageIdentity,
  workerBackendLineageFromRuntimeImage,
} from './worker-backend-session-records.js';
import {
  markWorkerBackendSessionLaunching,
  markWorkerBackendWorkspaceHandoffComplete,
  recordWorkerBackendSessionMaterializing,
  transitionWorkerBackendSessionState,
} from './worker-backend-sessions.js';
import {
  getWorkerCheckpoint,
  parseWorkerCheckpointContextAssembly,
  type WorkerCheckpointRecord,
} from './worker-checkpoints.js';
import type { WorkerControlGateway } from './worker-control-gateway.js';
import {
  type AcceptedWorkerFinalStatus,
  canonicalStopReasonForAcceptedWorkerFinalStatus,
  getWorkerControlAcceptedFinalStatus,
  listWorkerControlAcceptedEvents,
  recoverWorkerObservationSource,
  turnStatusForCanonicalWorkerStopReason,
} from './worker-control-records.js';
import {
  WORKER_ARTIFACT_COLLECTION_INVALID,
  type WorkerGovernanceAgentSessionContinuityDisposition,
  type WorkerGovernanceAgentSessionContinuityInput,
  type WorkerGovernanceBackend,
  type WorkerGovernanceBackendSessionIdentity,
  WorkerGovernanceCapacityUnavailableError,
  type WorkerGovernanceNativeResume,
  type WorkerGovernanceWorkspaceChangeRecord,
  WorkerInputRecoveryRequiredError,
  WorkerNativeProofValidationError,
  workerCredentialFileBinding,
} from './worker-governance-backend.js';
import { WorkerReleaseIncompatibleError } from './worker-release-identity.js';
import { importWorkerRuntimeProvenance } from './worker-runtime-provenance.js';
import {
  getWorkerStorageBinding,
  getWorkerStorageBindingForSandbox,
  resolveWorkerStorageWorkSlotRef,
  WorkerStorageBindingError,
  workerStorageDefaultWorkSlotRef,
} from './worker-storage-bindings.js';
import { importWorkerTranscript } from './worker-transcript.js';
import {
  acceptedWorkerFinalCloseoutHold,
  rejectAfterWorkerJournal,
  requireWorkerFailureClose,
  terminalizeGovernedWorkerTurn,
  workerTurnTerminalPublication,
} from './worker-turn-failure.js';
import { bindWorkerCheckpointToPreparedSession } from './worker-turn-loop.js';
import { recordWorkspaceBackendHandoff } from './workspace-backend-handoff.js';
import {
  buildWorkspaceInputSnapshots,
  buildWorkspaceMaterializationRecords,
} from './workspace-materializer.js';
import { hasAbandonedWorkspaceCapture } from './workspace-reconciliation-records.js';
import {
  PreservedWorkspaceCaptureRefusal,
  WorkspaceCaptureRecoveryRequired,
} from './workspace-snapshot-chain.js';
import { publishWorkspaceStageReview } from './workspace-stage-review.js';
import {
  listWorkspaceInputSnapshots,
  listWorkspaceMaterializationRecords,
} from './workspace-sync-records.js';

/** Returns the closed continuity disposition while retaining any cleanup proof separately. */
function workerGovernanceContinuityDisposition(
  result: WorkerGovernanceAgentSessionContinuityDisposition
): 'reusable' | 'replacement-required' | 'sandbox-replacement-required' | 'closed' | 'absent' {
  return typeof result === 'string' ? result : result.disposition;
}

/** Mutable exact-backend lifecycle retained while one turn executes and cleans up. */
interface WorkerTurnBackendLifecycle {
  /** Physical identity bound at the pre-effect publication boundary. */
  identity: WorkerGovernanceBackendSessionIdentity;
  /** Durable Core lifecycle record when the turn is scheduler-owned. */
  session: WorkerBackendSessionRecord | null;
  /** Exact pending occurrence whose dispatch right the guarded final consumed. */
  readonly consumedCleanupClaim?: NanoHostTransferredCleanupClaim;
  /** Stable successful cleanup timestamp retained across workspace projection retries. */
  physicalCleanedAt: string | null;
  /** Whether the atomic workspace handoff transaction committed. */
  workspaceHandoffState: 'pending' | 'complete';
}

/** Prepared S39 package state retained until its accepted trace and queue handoff complete. */
export interface PreparedWorkerTurnContext {
  /** Transient source and audience check before backend disclosure and native submission. */
  readonly assertCurrentKnowledgeOverview: () => void;
  /** Releases the transient queue check only after strict acceptance and its queue transaction. */
  readonly markMaterialSelectionAccepted: () => void;
  /** Task diagnostic lineage, absent for an outcome-initiated Turn. */
  readonly checkpoint: WorkerCheckpointRecord | null;
  /** Exact scheduler request identity, including checkpoint-free outcome Turns. */
  readonly requestId: string;
  /** Canonical package bytes and immutable identity. */
  readonly packageFiles: WorkerContextPackageFiles;
  /** Backend-private generated root projected into the AEP and materializer. */
  readonly preparedContextPackage: PreparedWorkerContextPackage;
  /** Canonical Workspace root that owns package files and the accepted trace. */
  readonly workspaceRoot: string;
  /** Included automatic Material queue candidate, when eligible. */
  readonly queuedMaterialSelection: QueuedThreadMaterialSelection | null;
  /** Addressed automatic Material candidates excluded by the closed S39 rules. */
  readonly materialExclusions: readonly WorkerContextPackageMaterialExclusion[];
  /** Exact S61 selection invocation consumed by this direct Task. */
  readonly knowledgeSelectionInput: WorkerContextPackageKnowledgeSelectionReference | null;
  /** S61-selected Knowledge pages omitted only by the later S39 package budget. */
  readonly knowledgeExclusions: readonly WorkerContextPackageKnowledgeExclusion[];
}

/**
 * Prepares the one accepted S39 package from a Task checkpoint or frozen Pending Request input.
 *
 * @param coreDb Core authority used to reverify accepted Knowledge work references.
 * @param workspaceDb Open Workspace database containing checkpoint and Material authority.
 * @param store Product store containing canonical Thread Items.
 * @param checkpoint Exact Task diagnostic checkpoint, or null for an outcome-initiated Turn.
 * @param input Exact worker Turn, command, and request bytes.
 * @param admission Existing App-owned disk reservation shared by all file producers.
 * @returns Prepared immutable package state.
 * @throws TurnStartValidationError when checkpoint or requested Item authority is contradictory.
 */
export async function prepareWorkerTurnContextPackage(
  coreDb: CoreDb | null,
  workspaceDb: WorkspaceDb,
  store: FsStore,
  checkpoint: WorkerCheckpointRecord | null,
  input: {
    readonly agentSessionId: string;
    readonly workerRequest: string;
    readonly requestId: string | null;
    readonly workspaceId: string;
    readonly threadId: string;
    readonly turnId: string;
  },
  admission: FileStorageAdmission
): Promise<PreparedWorkerTurnContext> {
  if (
    !input.requestId ||
    (checkpoint &&
      (checkpoint.requestId !== input.requestId ||
        (checkpoint.goalId === null) !== (checkpoint.taskId === null)))
  ) {
    throw new TurnStartValidationError(
      'recovery_required',
      'Worker Context Package checkpoint lineage is contradictory.',
      409
    );
  }

  const workerRequest = projectWorkerContextRequest(input.workerRequest);
  if (!checkpoint && workerRequest.requestKind !== 'pending-outcomes') {
    throw new TurnStartValidationError(
      'recovery_required',
      'Worker Context Package requires Task or frozen outcome authority.',
      409
    );
  }
  const contextBudgetTokens = workerRequest.contextBudgetTokens;
  const contextAssembly = checkpoint
    ? parseWorkerCheckpointContextAssembly(checkpoint.diagnosticsSummary)
    : null;
  const knowledgeSelectionInput = contextAssembly?.knowledgeSelectionInput ?? null;
  const turn = store.getTurn(input.workspaceId, input.threadId, input.turnId);
  const responsibleUserId = responsibleUserIdForActor(turn.triggerActor);
  if (!responsibleUserId || !turn.agentId)
    throw new TurnStartValidationError(
      'source_unavailable',
      'Current Worker resource identity is unavailable.',
      503
    );
  const resourcePolicyActor = {
    kind: 'agent' as const,
    userId: responsibleUserId,
    agentId: turn.agentId,
    processId: input.agentSessionId,
  };

  const sourceAdmission = coreDb ? findSchedulerAdmissionForTurn(coreDb, input) : null;
  const serverKnowledgeActor =
    sourceAdmission?.serverAdminTokenId && sourceAdmission.triggerActor.kind === 'user'
      ? {
          kind: 'token' as const,
          tokenId: sourceAdmission.serverAdminTokenId,
          tokenScope: 'server-admin' as const,
          userId: sourceAdmission.triggerActor.id,
        }
      : undefined;
  const knowledgeOverview = await prepareKnowledgeOverview({
    store,
    coreDb,
    workspaceId: input.workspaceId,
    threadId: input.threadId,
    turnId: input.turnId,
    actor: turn.triggerActor,
    requestActor: serverKnowledgeActor,
    serverKnowledgeActor,
  });
  const isTask =
    workerRequest.requestKind === 'structured-delegation' && checkpoint?.goalId === null;
  const isChatSubordinateTask =
    isChatSubordinateTaskTurn({
      originatingThreadId:
        store.getThread(input.workspaceId, input.threadId).parentThreadId ?? null,
      requestId: input.requestId,
      turn,
    }) ||
    (isTask &&
      knowledgeSelectionInput === null &&
      readAssistantTaskHandoffSource(store, workspaceDb, {
        workspaceId: input.workspaceId,
        threadId: input.threadId,
        turnId: input.turnId,
        requestId: input.requestId,
        ...(checkpoint ? { requestInputHash: checkpoint.requestInputHash } : {}),
        triggerActor: turn.triggerActor,
        turnInput: input.workerRequest,
      }) !== null);
  // Direct Task entry requires selection. A Chat handoff retains its entry's existing
  // selection choice; changing its identity must not add or remove a query.
  if (
    (isTask && !isChatSubordinateTask && knowledgeSelectionInput === null) ||
    (!isTask && knowledgeSelectionInput !== null)
  ) {
    throw new TurnStartValidationError(
      'recovery_required',
      'Worker Context Package Task Knowledge selection authority is contradictory.',
      409
    );
  }
  const workerRequestItemId = deriveEntityId('it', ['task-user', input.turnId]);
  const requestedItemIds = new Set(workerRequest.requestedItemIds);
  requestedItemIds.delete(workerRequestItemId);
  const includedPriorItems = store
    .listThreadItems(input.workspaceId, input.threadId)
    .filter((item) => requestedItemIds.delete(item.id));
  if (requestedItemIds.size > 0) {
    throw new TurnStartValidationError(
      'recovery_required',
      'Worker Context Package Item authority is unavailable.',
      409
    );
  }
  const queuedMaterial = selectQueuedThreadMaterialRevision(workspaceDb, input.threadId);
  const materialSelections: WorkerContextPackageMaterialSelectionInput[] = [];
  const materialExclusions: WorkerContextPackageMaterialExclusion[] = [];
  let queuedMaterialSelection: QueuedThreadMaterialSelection | null = null;
  const bindingCandidate = queuedMaterial;
  /** Distinguishes a current Kernel denial from missing or corrupt policy dependencies. */
  const materialPolicyAllowed = () => {
    try {
      if (!coreDb || !sourceAdmission) throw new Error('Material policy lineage is unavailable.');
      store.getWorkspace(input.workspaceId);
      const thread = store.getThread(input.workspaceId, input.threadId);
      readCurrentWorkspacePolicy({
        coreDb,
        workspaceId: input.workspaceId,
        policy: store.getWorkspaceResourceAccess(input.workspaceId),
      });
      return (
        currentSchedulerAdmissionWorkspaceAuthority(coreDb, sourceAdmission, 'thread.read', true, {
          dependencyFailure: 'throw',
          mutating: false,
        }) !== null &&
        isThreadVisible(
          store,
          thread,
          responsibleUserId,
          sourceAdmission.serverAdminTokenId !== null,
          'thread.read',
          resourcePolicyActor
        )
      );
    } catch (error) {
      const refusal = new TurnStartValidationError(
        'source_unavailable',
        'Current Material policy authority is unavailable.',
        503
      );
      refusal.cause = error;
      throw refusal;
    }
  };
  if (bindingCandidate?.inclusionState === 'excluded') {
    materialExclusions.push({
      materialId: bindingCandidate.materialId,
      reason: 'explicit_scope_excluded',
      revisionId: bindingCandidate.revisionId,
      sensitivity: bindingCandidate.sensitivity,
    });
  } else if (bindingCandidate?.sensitivity === 'restricted') {
    materialExclusions.push({
      materialId: bindingCandidate.materialId,
      reason: 'sensitive_content',
      revisionId: bindingCandidate.revisionId,
      sensitivity: bindingCandidate.sensitivity,
    });
  } else if (bindingCandidate && !materialPolicyAllowed()) {
    materialExclusions.push({
      materialId: bindingCandidate.materialId,
      reason: 'policy_excluded',
      revisionId: bindingCandidate.revisionId,
      sensitivity: bindingCandidate.sensitivity,
    });
  } else if (bindingCandidate) {
    materialSelections.push({
      bindingMutationRequestId: bindingCandidate.bindingMutationRequestId,
      content: bindingCandidate.content,
      contentDigest: bindingCandidate.contentDigest,
      inclusionReason: bindingCandidate.inclusionReason,
      materialId: bindingCandidate.materialId,
      mediaType: bindingCandidate.mediaType,
      parentRevisionId: bindingCandidate.parentRevisionId,
      revisionId: bindingCandidate.revisionId,
      sensitivity: bindingCandidate.sensitivity,
    });
    queuedMaterialSelection = bindingCandidate;
  }

  let notebookRead: Awaited<ReturnType<typeof prepareKnowledgeRetrievalTraceRead>>;
  let knowledgeCandidates: NonNullable<ReturnType<typeof resolveWorkspaceKnowledgeRetrievalPages>> =
    [];
  const knowledgeSelections: WorkerContextPackageKnowledgeSelectionInput[] = [];
  const knowledgeExclusions: WorkerContextPackageKnowledgeExclusion[] = [];
  if (knowledgeSelectionInput) {
    let pages: ReturnType<typeof resolveWorkspaceKnowledgeRetrievalPages>;
    try {
      // Admit the persisted trace before loading its exact immutable revision, including history.
      notebookRead = await prepareKnowledgeRetrievalTraceRead({
        dataRoot: workspaceDb.dataRoot,
        access: {
          store,
          coreDb: coreDb ?? undefined,
          actor: store.getTurnById(input.turnId).triggerActor,
          requestActor: serverKnowledgeActor,
          outputThreadId: input.threadId,
          outputTurnId: input.turnId,
          resourcePolicyActor,
        },
        retrievalTraceRef: knowledgeSelectionInput.retrievalTraceRef,
        workspaceId: input.workspaceId,
      });
      pages = resolveWorkspaceKnowledgeRetrievalPages({
        notebookRead,
        caller: 'task-mode',
        dataRoot: workspaceDb.dataRoot,
        access: {
          store,
          coreDb: coreDb ?? undefined,
          actor: store.getTurnById(input.turnId).triggerActor,
          requestActor: serverKnowledgeActor,
          outputThreadId: input.threadId,
          outputTurnId: input.turnId,
          resourcePolicyActor,
        },
        retrievalTraceRef: knowledgeSelectionInput.retrievalTraceRef,
        workspaceId: input.workspaceId,
      });
    } catch {
      throw new TurnStartValidationError(
        'recovery_required',
        'Worker Context Package Knowledge selection is contradictory.',
        409
      );
    }
    if (!pages) {
      throw new TurnStartValidationError(
        'source_unavailable',
        'Worker Context Package Knowledge source is unavailable.',
        503
      );
    }
    knowledgeCandidates = pages;
  }

  const workspaceRoot = join(workspaceDb.dataRoot, 'workspaces', workspaceDb.workspaceId);
  const originalInputs = structuredClone(turn.fileInputs ?? []);
  // Only request selectors and explicitly requested Artifact-reference Items select originals.
  const artifactRefs = [
    ...workerRequest.requestedArtifactRefs,
    ...includedPriorItems.flatMap((item) =>
      item.type === 'artifact-reference'
        ? [{ artifactId: item.artifactId, artifactVersion: item.artifactVersion }]
        : []
    ),
  ];
  const selectedArtifacts = new Map<string, ReturnType<FsStore['getArtifact']>>();
  for (const reference of artifactRefs) {
    let artifact: ReturnType<FsStore['getArtifact']>;
    try {
      const current = store.getArtifact(input.workspaceId, reference.artifactId);
      artifact = store.getArtifactVersion(
        input.workspaceId,
        reference.artifactId,
        reference.artifactVersion ?? current.version
      ).artifact;
    } catch {
      throw new TurnStartValidationError(
        'source_unavailable',
        'Selected Artifact is unavailable.',
        503
      );
    }
    selectedArtifacts.set(`${artifact.id}/${artifact.version}`, structuredClone(artifact));
  }
  const assertCurrentKnowledgeOverview = () => {
    try {
      knowledgeOverview.assertCurrent();
    } catch {
      throw new TurnStartValidationError(
        'source_unavailable',
        'Current Knowledge overview authority is unavailable.',
        503
      );
    }
  };
  const assertCurrentSources = () => {
    if (!originalInputs.length && !materialSelections.length && !selectedArtifacts.size) return;
    if (!coreDb)
      throw new TurnStartValidationError(
        'source_unavailable',
        'Turn source authority is unavailable.',
        503
      );
    const current = store.getTurn(input.workspaceId, input.threadId, input.turnId);
    const admission = findSchedulerAdmissionForTurn(coreDb, input);
    if (
      isSealedTurnTerminal(current.status) ||
      !isDeepStrictEqual(current.fileInputs ?? [], originalInputs) ||
      (materialSelections.length > 0 && !materialPolicyAllowed()) ||
      !admission ||
      !currentSchedulerAdmissionWorkspaceAuthority(coreDb, admission, 'thread.read', true) ||
      !isThreadVisible(
        store,
        store.getThread(input.workspaceId, input.threadId),
        responsibleUserIdForActor(admission.triggerActor) ?? undefined,
        admission.serverAdminTokenId !== null,
        'thread.read',
        resourcePolicyActor
      )
    )
      throw new TurnStartValidationError(
        'source_unavailable',
        'Current Turn input authority is unavailable.',
        503
      );
  };
  const assertCurrentArtifact = (artifact: Readonly<ReturnType<FsStore['getArtifact']>>) => {
    assertCurrentSources();
    const current = store.getArtifact(input.workspaceId, artifact.id);
    const sourceAdmission = findSchedulerAdmissionForTurn(coreDb!, input)!;
    const destination = store.getThread(input.workspaceId, input.threadId);
    const sourceThread =
      current.origin.kind === 'imported'
        ? null
        : store.getThread(input.workspaceId, current.origin.threadId);
    if (
      current.status !== 'ready' ||
      !isDeepStrictEqual(
        store.getArtifactVersion(input.workspaceId, artifact.id, artifact.version).artifact,
        artifact
      ) ||
      !isArtifactVisible(
        store,
        current,
        responsibleUserIdForActor(sourceAdmission.triggerActor) ?? undefined,
        sourceAdmission.serverAdminTokenId !== null,
        resourcePolicyActor
      ) ||
      (sourceThread !== null && !canDiscloseThreadToAudience(store, sourceThread, destination))
    )
      throw new TurnStartValidationError(
        'source_unavailable',
        'Current Artifact source audience is unavailable.',
        503
      );
  };
  let materialSelectionAccepted = false;
  let sourceFiles: WorkerContextPackageSourceFileInput[];
  try {
    sourceFiles = await prepareTurnFileSourceInputs({
      workspaceRoot,
      turn,
      assertCurrent: assertCurrentSources,
    });
    sourceFiles.push(
      ...(await prepareArtifactSourceInputs({
        admission,
        workspaceRoot,
        artifacts: [...selectedArtifacts.values()],
        assertCurrent: assertCurrentArtifact,
      }))
    );
    for (const [index, selection] of materialSelections.entries()) {
      const assertCurrentMaterial = () => {
        assertCurrentSources();
        if (
          readWorkspaceMaterialSensitivity(workspaceDb, selection.materialId) === 'restricted' ||
          (!materialSelectionAccepted &&
            !isDeepStrictEqual(
              selectQueuedThreadMaterialRevision(workspaceDb, input.threadId),
              bindingCandidate
            ))
        )
          throw new TurnStartValidationError(
            'source_unavailable',
            'Current Material source is unavailable.',
            503
          );
      };
      const material = await prepareMaterialSourceInput({
        workspaceId: input.workspaceId,
        selection,
        assertCurrent: assertCurrentMaterial,
      });
      try {
        // Verify the original first; only its bounded delivered representation competes for allowance.
        admitModelRequest({
          payload: {
            request: input.workerRequest,
            overview: knowledgeOverview.text,
            material: material.selection.deliveredContent,
            sources: sourceFiles.map((entry) => Buffer.from(entry.deliveredBytes).toString('utf8')),
          },
          contextWindowTokens: contextBudgetTokens,
          outputReserveTokens: undefined,
        });
      } catch (error) {
        if (
          !(error instanceof ModelRequestAdmissionError) ||
          error.code !== 'internal_agent_context_exceeded'
        )
          throw error;
        materialExclusions.push({
          materialId: selection.materialId,
          reason: 'budget_exceeded',
          revisionId: selection.revisionId,
          sensitivity: selection.sensitivity,
        });
        materialSelections.splice(index, 1);
        queuedMaterialSelection = null;
        continue;
      }
      materialSelections[index] = material.selection;
      sourceFiles.push(material.source);
    }
  } catch (error) {
    if (error instanceof TurnStartValidationError) throw error;
    const refusal = new TurnStartValidationError(
      'source_unavailable',
      'Selected source originals are unavailable.',
      503
    );
    refusal.cause = error;
    throw refusal;
  }
  const assertCurrentKnowledge = () => {
    if (!knowledgeSelectionInput) return;
    const current = resolveWorkspaceKnowledgeRetrievalPages({
      notebookRead,
      caller: 'task-mode',
      dataRoot: workspaceDb.dataRoot,
      access: {
        store,
        coreDb: coreDb ?? undefined,
        actor: turn.triggerActor,
        requestActor: serverKnowledgeActor,
        outputThreadId: input.threadId,
        outputTurnId: input.turnId,
        resourcePolicyActor,
      },
      retrievalTraceRef: knowledgeSelectionInput.retrievalTraceRef,
      workspaceId: input.workspaceId,
    });
    if (!current || !isDeepStrictEqual(current, knowledgeCandidates))
      throw new TurnStartValidationError(
        'source_unavailable',
        'Selected Knowledge is unavailable.',
        503
      );
  };
  assertCurrentKnowledge();
  for (const page of knowledgeCandidates) {
    const original = Buffer.from(page.content, 'utf8');
    const view = await openBoundedSourceView(
      {
        identity: {
          sourceKey: `${page.reference.scopeId}/${page.knowledgePageId}`,
          revision: page.notebookRevision,
          originalDigest: page.contentDigest,
          representationId: 'original-utf8',
          representationDigest: page.contentDigest,
        },
        byteLength: original.byteLength,
        read: async (offset, maximum, signal) => {
          signal.throwIfAborted();
          return original.subarray(offset, offset + maximum);
        },
        assertUnchanged: (signal) => {
          signal.throwIfAborted();
          assertCurrentKnowledge();
        },
      },
      { maxRepresentationBytes: 32 * 1024 * 1024, timeoutMs: 30_000, maxEnvelopeBytes: 65_536 }
    );
    const preview = view.status === 'ready' ? await view.preview() : view;
    if (preview.status !== 'ready')
      throw new TurnStartValidationError(
        'source_unavailable',
        'Selected Knowledge is unavailable.',
        503
      );
    const delivered = Buffer.from(preview.text);
    const selected: WorkerContextPackageKnowledgeSelectionInput = {
      ...page,
      deliveredContent: preview.text,
      projection: {
        kind: preview.truncated ? 'excerpt' : 'body',
        sourceRevision: page.notebookRevision,
        representationId: 'original-utf8',
        representationDigest: page.contentDigest,
        representationByteLength: original.byteLength,
        deliveredDigest: `sha256:${createHash('sha256').update(delivered).digest('hex')}`,
        ranges: [{ start: preview.range.start, end: preview.range.end }],
        byteLength: delivered.byteLength,
        truncated: preview.truncated,
        availability: preview.truncated ? 'incomplete' : 'available',
      },
    };
    try {
      // Package selection estimates its text allowance. The final physical Provider callback admits the actual request.
      admitModelRequest({
        payload: {
          request: input.workerRequest,
          materials: materialSelections.map((entry) => entry.deliveredContent ?? entry.content),
          sources: sourceFiles.map((entry) => Buffer.from(entry.deliveredBytes).toString('utf8')),
          knowledge: [...knowledgeSelections, selected].map((entry) => entry.deliveredContent),
        },
        contextWindowTokens: contextBudgetTokens,
        outputReserveTokens: undefined,
      });
      knowledgeSelections.push(selected);
    } catch (error) {
      if (
        !(error instanceof ModelRequestAdmissionError) ||
        error.code !== 'internal_agent_context_exceeded'
      )
        throw error;
      knowledgeExclusions.push({
        knowledgeBaseId: page.knowledgeBaseId,
        notebookRevision: page.notebookRevision,
        contentDigest: page.contentDigest,
        knowledgePageId: page.knowledgePageId,
        reason: 'budget_exceeded',
      });
    }
  }
  if (
    knowledgeCandidates.some(
      (page) =>
        page.externallyInfluenced !== false &&
        knowledgeSelections.some(
          (selected) =>
            selected.knowledgePageId === page.knowledgePageId &&
            selected.notebookRevision === page.notebookRevision
        )
    )
  )
    await receiveContextInfluence(
      { store, outputThreadId: input.threadId, outputTurnId: input.turnId },
      { externallyInfluenced: true }
    );
  const includedItemIds = [workerRequestItemId, ...includedPriorItems.map((item) => item.id)];
  const packageFiles = createWorkerContextPackageFiles({
    sourceFiles,
    contextBudgetTokens,
    includedItemIds,
    knowledgeSelections,
    knowledgeOverview: knowledgeOverview.text,
    materialSelections,
    threadId: input.threadId,
    turnId: input.turnId,
    workerRequestBytes: input.workerRequest,
    workerRequestItemId,
    workspaceId: input.workspaceId,
  });
  const packageRoot = join(
    workspaceRoot,
    'threads',
    input.threadId,
    'turns',
    input.turnId,
    'context-package'
  );
  assertCurrentSources();
  await writeWorkerContextPackageFiles(workspaceRoot, packageFiles, {
    admission,
    assertCurrent: assertCurrentKnowledgeOverview,
  });
  assertCurrentKnowledgeOverview();
  assertCurrentKnowledge();
  assertCurrentSources();
  for (const artifact of selectedArtifacts.values()) assertCurrentArtifact(artifact);
  return {
    assertCurrentKnowledgeOverview,
    markMaterialSelectionAccepted: () => {
      // Acceptance consumes the queue; later queued intent cannot replace this frozen revision.
      materialSelectionAccepted = true;
    },
    checkpoint,
    requestId: input.requestId,
    knowledgeExclusions,
    knowledgeSelectionInput,
    materialExclusions,
    packageFiles,
    preparedContextPackage: {
      contentDigest: packageFiles.packageRootDigest,
      workspaceRoot: {
        access: 'read-only',
        id: `context_${input.turnId}`,
        sourceKind: 'materialized-dir',
        sourcePath: packageRoot,
        workerPath: workerSessionInputPaths(input.agentSessionId).contextRoot,
      },
    },
    queuedMaterialSelection,
    workspaceRoot,
  };
}

/**
 * Publishes and strictly reverifies one prepared S39 package before consuming its input owners.
 *
 * @param input Existing Core, Workspace, product, package, and AEP authorities.
 * @returns Strictly accepted immutable worker Context Package trace.
 * @throws Error when any delivery owner, package byte, handoff, or queue proof is contradictory.
 */
export async function acceptPreparedWorkerTurnContextPackage(input: {
  readonly coreDb: CoreDb;
  readonly environmentPackage: AgentEnvironmentPackage;
  readonly preparedContext: PreparedWorkerTurnContext;
  readonly store: FsStore;
  readonly workspaceDb: WorkspaceDb;
}): Promise<WorkerContextPackageTrace> {
  const { environmentPackage, preparedContext, workspaceDb } = input;
  const authorities = createWorkerContextPackageAuthorityReader({
    coreDb: input.coreDb,
    store: input.store,
    workspaceDb,
  });
  const trace = createWorkerContextPackageTrace({
    agentSessionId: environmentPackage.scope.agentSessionId,
    excludedItems: [],
    goalId: preparedContext.checkpoint?.goalId ?? null,
    knowledgeExclusions: preparedContext.knowledgeExclusions,
    knowledgeSelectionInput: preparedContext.knowledgeSelectionInput,
    materialExclusions: preparedContext.materialExclusions,
    packageFiles: preparedContext.packageFiles,
    packageSnapshotId: environmentPackage.snapshotId,
    requestId: preparedContext.requestId,
    taskId: preparedContext.checkpoint?.taskId ?? null,
  });
  writeWorkerContextPackageTrace({
    authorities,
    trace,
    workspaceRoot: preparedContext.workspaceRoot,
  });
  const acceptedTrace = readWorkerContextPackageTrace({
    authorities,
    threadId: environmentPackage.scope.threadId,
    turnId: environmentPackage.scope.turnId,
    workspaceId: environmentPackage.scope.workspaceId,
    workspaceRoot: preparedContext.workspaceRoot,
  });

  const queuedMaterial = preparedContext.queuedMaterialSelection;
  if (queuedMaterial) {
    await executeControlMaterialCommand(workspaceDb, {
      mode: 'consume',
      input: {
        threadId: environmentPackage.scope.threadId,
        materialId: queuedMaterial.materialId,
        revisionId: queuedMaterial.revisionId,
        bindingMutationRequestId: queuedMaterial.bindingMutationRequestId,
      },
    });
  }

  preparedContext.markMaterialSelectionAccepted();
  return acceptedTrace;
}

type WorkerSubmissionAttempt = Awaited<ReturnType<typeof recordSchedulerExecutionOperation>>;

/** The first FULL Core decision permits dispatch. An original inspection carries no new authority. */
export type AdmitNanoHostSubmission = (input: {
  readonly attemptId: string;
  readonly observedAt?: string;
}) => Promise<{
  readonly state: 'admitted-now' | 'inspect-original';
  readonly attempt: WorkerSubmissionAttempt;
}>;

/** Recovery owns an unresolved original submission. This invocation has no cleanup authority. */
class NanoHostSubmissionHeld extends TurnStartValidationError {
  constructor() {
    super('recovery_required', 'Inspect the original NanoHost submission before continuing.', 503);
  }
}

/** Carries proof from the original owner that this submission stopped before the Harness queue. */
export class NanoHostStartupRefused extends Error {
  constructor(readonly unenqueued: NanoHostUnenqueuedTurnStart) {
    super('Native submission liveness or adoption proof is unavailable.');
  }
}

/** Runs the existing submit continuation only with the recorded original operation. */
export async function withPreparedWorkerSubmission<Value>(
  input: {
    readonly coreDb: CoreDb;
    readonly attemptId: string;
    readonly inputRef: string;
    readonly bindingRef: string;
    readonly now?: (() => string) | undefined;
    readonly native?: { readonly admit: AdmitNanoHostSubmission | undefined } | undefined;
  },
  submit: (attempt: WorkerSubmissionAttempt) => Promise<Value>
): Promise<Value> {
  const operationId = commandInputHash({
    attemptId: input.attemptId,
    inputRef: input.inputRef,
    operation: 'submit',
  });
  if (input.native) {
    const admit = input.native.admit;
    if (!admit) throw new NanoHostSubmissionHeld();
    let decision: Awaited<ReturnType<AdmitNanoHostSubmission>>;
    try {
      decision = await admit({
        attemptId: input.attemptId,
        ...(input.now ? { observedAt: input.now() } : {}),
      });
    } catch (error) {
      if (
        error instanceof ExecutionAttemptRefusal &&
        error.message === 'Execution authority was revoked before the operation.'
      ) {
        let original: WorkerSubmissionAttempt;
        try {
          original = requireSchedulerExecutionAttempt(input.coreDb, input.attemptId);
        } catch {
          throw new NanoHostSubmissionHeld();
        }
        if (
          original.phase === 'closing' &&
          original.terminalCause === 'authority-revoked' &&
          original.bindingRef === input.bindingRef &&
          original.inputRef === input.inputRef &&
          (original.operationId === null
            ? original.disposition === 'not_accepted'
            : original.operationId !== operationId &&
              original.disposition === 'accepted' &&
              !readRetainedNanoHostSubmission(input.coreDb, original.attemptId)) &&
          original.deadline === null
        )
          throw error;
      }
      throw new NanoHostSubmissionHeld();
    }
    const { attempt } = decision;
    if (
      decision.state !== 'admitted-now' ||
      attempt.attemptId !== input.attemptId ||
      attempt.inputRef !== input.inputRef ||
      attempt.bindingRef !== input.bindingRef ||
      attempt.operationId !== operationId ||
      attempt.backendId !== 'nanohost' ||
      attempt.phase !== 'open' ||
      !attempt.deadline
    )
      throw new NanoHostSubmissionHeld();
    return await submit(attempt);
  }
  const attempt = await recordSchedulerExecutionOperation(input.coreDb, {
    attemptId: input.attemptId,
    operationId,
    submission: true,
    ...(input.now ? { now: input.now } : {}),
  });
  return await submit(attempt);
}

type CommitNanoHostCloseout = (
  input: NanoHostRecoveryMutation & {
    readonly kind: 'transition' | 'workspace-handoff' | 'finish-cleanup';
  }
) => ReturnType<AdmittedNanoHostAttemptRecovery['commit']>;

/** Options for the worker-governance-backed turn executor. */
export interface WorkerGovernanceTurnExecutorOptions {
  /** Admitted image-default read for the same NanoHost generation used at launch. */
  readNanoHostEnvironment?: NanoHostEnvironmentRead | undefined;
  /** Joins the original Core submission to the admitted Native and Workspace placement. */
  admitNanoHostSubmission?: AdmitNanoHostSubmission | undefined;
  /** Admitted Native recovery CAS, pinned to the current Core closing grant by the owner. */
  commitNanoHostCloseout?: CommitNanoHostCloseout | undefined;
  /** Joins the admitted cleanup-only owner before Native submission. */
  cleanupPreparation?: (
    attempt: ReturnType<typeof requireSchedulerExecutionAttempt>,
    authorize: () => boolean,
    now: () => string,
    finish?: boolean,
    readyBinding?: true,
    unenqueued?: NanoHostUnenqueuedTurnStart
  ) => Promise<WorkerBackendSessionRecord | 'untouched-resident'>;
  /** Sends only the exact original commands admitted by the transferred continuation. */
  cleanupTransferred?: (
    identity: WorkerGovernanceBackendSessionIdentity,
    carriage: NanoHostCleanupCarriage
  ) => Promise<NanoHostClaimedCleanupResult>;
  /** Acknowledges the qualified Core release after the original Workspace release. */
  releaseTerminalScopes?:
    | ((
        attemptId: string,
        fenceRef: string,
        mode?: 'recovery' | 'unused-preparation' | 'ready-binding'
      ) => Promise<void>)
    | undefined;
  /** The admitted Native Harness writer that the factory uses for its own Sandbox drains. */
  nanoHostHarnessWriter?: (() => Parameters<typeof drainNanoHostSandboxAdmission>[0]) | undefined;
  /** Same current Goal/Task scope reader as other Worker effects. */
  goalTaskPolicy?: import('../operation-composition.js').OperationInvocationDependencies['goalTaskPolicy'];
  /** Same operation interception owner used by authenticated agent and public callers. */
  policyInterception?:
    | (() => import('../policy/interception.js').PolicyInterception | undefined)
    | undefined;
  /** App-owned disk reservation shared with upload, capture and package writers. */
  fileAdmission?: FileStorageAdmission | undefined;
  /** Active configuration snapshot for resolution-time public-route admission. */
  readRuntimeConfig?: (() => PublicNetworkConfiguration) | undefined;
  /** Optional durable completion barrier used after a detached backend launch. */
  awaitWorkerCompletion?:
    | ((
        environmentPackage: AgentEnvironmentPackage,
        attemptId: string
      ) => Promise<AcceptedWorkerFinalStatus>)
    | undefined;
  /** Backend that materializes, launches, collects, and tears down worker sessions. */
  backend: WorkerGovernanceBackend;
  /** Optional Core database used to persist workspace synchronization records. */
  coreDb?: CoreDb | undefined;
  /** Optional deterministic AgentSession id factory for tests. */
  createAgentSessionId?: (() => string) | undefined;
  /** Optional clock for deterministic tests. */
  now?: (() => string) | undefined;
  /** Optional deterministic runtime provenance importer for tests. */
  runtimeProvenanceImporter?: typeof importWorkerRuntimeProvenance | undefined;
  /** Resolves an exact work slot from a compatible resident Sandbox without effects. */
  resolveResidentWorkerStorageWorkSlotRef?:
    | ((environmentPackage: AgentEnvironmentPackagePreview) => string | null)
    | undefined;
  /** Optional vault backend used for grant-derived provider attachments. */
  vaultBackend?: (() => VaultBackend) | undefined;
  /** Optional shared worker-control gateway used to enqueue live-session interrupts. */
  workerControlGateway?: WorkerControlGateway | undefined;
}

/** Process-local refresh exclusion across executor instances; no queue or cached material. */
const activeLoginRefreshes = new Set<string>();
/** One original initial delivery stays owned through supplier join, publication and uncertain cleanup. */
const activeLoginDeliveries = new Set<string>();

/**
 * Turn executor that runs one worker through a WorkerGovernanceBackend.
 */
export class WorkerGovernanceTurnExecutor implements TurnExecutor {
  public readonly capabilities: RuntimeCapabilities;

  public readonly eventFamilies: readonly RuntimeEventFamily[] = [
    'turn.started',
    'turn.updated',
    'item.created',
    'item.completed',
    'artifact.created',
    'agent.session.updated',
    'turn.completed',
    'error',
  ];

  public readonly itemTypes: readonly RuntimeItemType[] = [
    'user-message',
    'assistant-message',
    'artifact-reference',
    'status',
  ];

  private readonly awaitWorkerCompletion:
    | ((
        environmentPackage: AgentEnvironmentPackage,
        attemptId: string
      ) => Promise<AcceptedWorkerFinalStatus>)
    | null;
  private readonly goalTaskPolicy: import('../operation-composition.js').OperationInvocationDependencies['goalTaskPolicy'];
  private readonly policyInterception:
    | (() => import('../policy/interception.js').PolicyInterception | undefined)
    | null;
  private readonly readRuntimeConfig: (() => PublicNetworkConfiguration) | null;
  private readonly backend: WorkerGovernanceBackend;
  /** Configured four-operation boundary; the executor retains its existing preparation and closeout responsibility. */
  public readonly executionBackend: import('./execution-backend.js').ExecutionBackend;
  private readonly coreDb: CoreDb | null;
  private readonly readNanoHostEnvironment: NanoHostEnvironmentRead | undefined;
  private readonly admitNanoHostSubmission: AdmitNanoHostSubmission | undefined;
  private readonly commitNanoHostCloseout: CommitNanoHostCloseout | undefined;
  private readonly cleanupPreparation: WorkerGovernanceTurnExecutorOptions['cleanupPreparation'];
  private readonly cleanupTransferred: WorkerGovernanceTurnExecutorOptions['cleanupTransferred'];
  private readonly releaseTerminalScopes: WorkerGovernanceTurnExecutorOptions['releaseTerminalScopes'];
  private readonly nanoHostHarnessWriter: WorkerGovernanceTurnExecutorOptions['nanoHostHarnessWriter'];
  private readonly fileAdmission: FileStorageAdmission | undefined;
  private readonly createAgentSessionId: () => string;
  private readonly now: (() => string) | undefined;
  private readonly resolveResidentWorkerStorageWorkSlotRef:
    | ((environmentPackage: AgentEnvironmentPackagePreview) => string | null)
    | null;
  private readonly runtimeProvenanceImporter: typeof importWorkerRuntimeProvenance;
  private readonly vaultBackend: (() => VaultBackend) | null;
  private readonly workerControlGateway: WorkerControlGateway | null;
  /** Live lifecycle ownership through cleanup and terminal publication; never restored. */
  private readonly activeTurnExecutions = new Map<string, Promise<unknown>>();
  /** Joins the original Turn and its preparation claim to the same credential removal. */
  private readonly credentialRemovalCloseouts = new Map<
    string,
    {
      readonly scope: 'grant' | 'binding';
      readonly collected: PromiseWithResolvers<void>;
      readonly removed: PromiseWithResolvers<boolean>;
    }
  >();

  /**
   * Creates the governance-backed turn executor.
   *
   * @param options Backend, package target, and optional deterministic factories.
   */
  public constructor(options: WorkerGovernanceTurnExecutorOptions) {
    this.awaitWorkerCompletion = options.awaitWorkerCompletion ?? null;
    this.backend = options.backend;
    this.executionBackend = options.backend;
    this.readRuntimeConfig = options.readRuntimeConfig ?? null;
    this.policyInterception = options.policyInterception ?? null;
    this.goalTaskPolicy = options.goalTaskPolicy;
    this.capabilities = {
      approvals: false,
      artifacts: true,
      interrupts: Boolean(options.workerControlGateway && options.backend.interruptTurn),
      questions: false,
      workspaceConfig: true,
      workspaceKnowledgeEditing: false,
    };
    this.coreDb = options.coreDb ?? null;
    this.readNanoHostEnvironment = options.readNanoHostEnvironment;
    this.admitNanoHostSubmission = options.admitNanoHostSubmission;
    this.commitNanoHostCloseout = options.commitNanoHostCloseout;
    this.cleanupPreparation = options.cleanupPreparation;
    this.cleanupTransferred = options.cleanupTransferred;
    this.releaseTerminalScopes = options.releaseTerminalScopes;
    this.nanoHostHarnessWriter = options.nanoHostHarnessWriter;
    this.fileAdmission = options.fileAdmission;
    this.createAgentSessionId = options.createAgentSessionId ?? (() => allocateEntityId('as'));
    this.now = options.now;
    this.resolveResidentWorkerStorageWorkSlotRef =
      options.resolveResidentWorkerStorageWorkSlotRef ?? null;
    this.runtimeProvenanceImporter =
      options.runtimeProvenanceImporter ?? importWorkerRuntimeProvenance;
    this.vaultBackend = options.vaultBackend ?? null;
    this.workerControlGateway = options.workerControlGateway ?? null;
  }

  /** Samples Main observations while keeping an absent override absent for native deciding clocks. */
  private currentTime(): string {
    return this.now?.() ?? new Date().toISOString();
  }

  /** Hands off surviving ready proof before previewing continuity, without replacement effects. */
  public async prepareAgentSessionForTurn(
    store: FsStore,
    input: PrepareAgentSessionForTurnInput
  ): Promise<PreparedAgentSessionForTurn> {
    if (!isEntityId('as', input.freshAgentSessionId)) {
      throw new TurnStartValidationError(
        'recovery_required',
        'The reserved AgentSession identity is invalid.',
        409
      );
    }
    const recycle = this.readReleasedSandboxRefusal(store, input.turn, input.attemptId);
    if (recycle) {
      const { agentSessionId, workerStorageChoice } = recycle;
      input = { ...input, workerStorageChoice };
      await this.requireMaterializationCapacity(agentSessionId, input);
      return {
        agentSessionId,
        workerStorageChoice,
        currentAgentSession: null,
        replacementRequired: false,
        sessionCompatibilityKey: this.previewAgentSessionCompatibilityKey(agentSessionId, input),
      };
    }
    let workerStorageChoice = this.selectContinuationStorage(
      store,
      input,
      input.workerStorageChoice
    );
    input = { ...input, ...(workerStorageChoice ? { workerStorageChoice } : {}) };
    const currentSessions = store
      .listThreadAgentSessions(workspaceIdForOwner(input.turn.owner), input.turn.threadId)
      .filter((candidate) => isCurrentAgentSessionStatus(candidate.status));
    if (currentSessions.length > 1) {
      throw new TurnStartValidationError(
        'recovery_required',
        'The Thread has multiple current AgentSessions.',
        409
      );
    }
    let current = currentSessions[0];
    if (!current) {
      let blockingBinding: { readonly agentSessionId: string } | null | undefined;
      try {
        blockingBinding = this.backend.readThreadAgentSessionBinding?.({
          threadId: input.turn.threadId,
          workspaceId: workspaceIdForOwner(input.turn.owner),
        });
      } catch (error) {
        if (error instanceof WorkerGovernanceCapacityUnavailableError) throw error;
        throw new TurnStartValidationError(
          'recovery_required',
          'The worker backend is not ready for fresh AgentSession admission.',
          409
        );
      }
      if (blockingBinding) {
        try {
          current = store.getAgentSession(blockingBinding.agentSessionId);
        } catch {
          throw new TurnStartValidationError(
            'recovery_required',
            'The worker backend is not ready for fresh AgentSession admission.',
            409
          );
        }
        if (
          current.threadId !== input.turn.threadId ||
          current.workspaceId !== workspaceIdForOwner(input.turn.owner) ||
          (current.status !== 'failed' &&
            current.status !== 'interrupted' &&
            current.status !== 'closed')
        ) {
          throw new TurnStartValidationError(
            'recovery_required',
            'The worker backend is not ready for fresh AgentSession admission.',
            409
          );
        }
      }
    }
    if (current) {
      const currentAgentSessionId = current.id;
      const currentTurns = store
        .listThreadTurns(workspaceIdForOwner(input.turn.owner), input.turn.threadId)
        .filter((turn) => turn.agentSessionId === currentAgentSessionId);
      if (currentTurns.some((turn) => !isSealedTurnTerminal(turn.status))) {
        throw new TurnStartValidationError(
          'recovery_required',
          'The current AgentSession still owns an active Turn.',
          409
        );
      }
    }
    const hasLogin = input.agentSetup.manifest.sandbox?.credentialDeclarations.some(
      (declaration) => declaration.visibility === 'runtime-token'
    );
    let predecessor: AgentEnvironmentPackage | null = null;
    if (hasLogin && current) {
      if (!this.coreDb || !current.environmentPackageSnapshotId)
        throw new TurnStartValidationError(
          'recovery_required',
          'Login predecessor package is unavailable.',
          409
        );
      const db = openAdmittedWorkspaceReadDb(
        this.coreDb.dataRoot,
        workspaceIdForOwner(input.turn.owner)
      );
      try {
        predecessor = requireAgentEnvironmentPackageSnapshot(
          db,
          workspaceIdForOwner(input.turn.owner),
          current.environmentPackageSnapshotId
        ).snapshot;
        if (
          predecessor.scope.agentSessionId !== current.id ||
          predecessor.scope.threadId !== input.turn.threadId
        )
          throw new TurnStartValidationError(
            'recovery_required',
            'Login predecessor identity is inconsistent.',
            409
          );
      } finally {
        db.sqlite.close();
      }
    }
    if (hasLogin && !this.coreDb) throw new Error('Login preparation requires Core storage.');
    const harnessLoginSelection = hasLogin
      ? prepareHarnessLoginSelection(
          this.coreDb!,
          input,
          predecessor,
          (referenceId) => activeLoginRefreshes.has(`${this.coreDb!.dataRoot}\0${referenceId}`),
          this.currentTime()
        )
      : undefined;
    if (harnessLoginSelection)
      input = {
        ...input,
        harnessLoginSelection,
        agentSetup: applyPreparedHarnessLoginSelection(input.agentSetup, harnessLoginSelection),
      };
    const loginReplacement =
      !!harnessLoginSelection &&
      !!current &&
      (harnessLoginSelection.predecessorGrantId !== harnessLoginSelection.grantId ||
        harnessLoginSelection.threadLogin?.referenceId !== harnessLoginSelection.referenceId);
    const checkLogin = (agentSessionId: string) => this.recheckPreparedLogin(input, agentSessionId);
    checkLogin(loginReplacement || !current ? input.freshAgentSessionId : current.id);
    if (current && current.nativeHandleDigest === null) {
      if (!this.backend.prepareAgentSessionContinuity) {
        throw new TurnStartValidationError(
          'recovery_required',
          'The worker backend cannot inspect surviving native proof.',
          409
        );
      }
      let proofInspection: WorkerGovernanceAgentSessionContinuityDisposition;
      try {
        // Inspect the old identity without planning a desired work slot or any replacement effect.
        proofInspection = await this.backend.prepareAgentSessionContinuity({
          agentSessionId: current.id,
          recordNativeHandleDigest: (digest, retainedStorage) =>
            this.recordNativeHandleDigest(
              store,
              current!.id,
              digest,
              retainedStorage,
              current!.environmentPackageSnapshotId ?? undefined
            ),
          reuseAllowed: true,
          threadId: input.turn.threadId,
          workspaceId: workspaceIdForOwner(input.turn.owner),
        });
      } catch (error) {
        if (error instanceof WorkerGovernanceCapacityUnavailableError) throw error;
        throw new TurnStartValidationError(
          'recovery_required',
          'The surviving native proof cannot be joined to its retained-storage attachment.',
          409
        );
      }
      if (
        !['reusable', 'replacement-required', 'sandbox-replacement-required', 'absent'].includes(
          workerGovernanceContinuityDisposition(proofInspection)
        )
      ) {
        throw new TurnStartValidationError(
          'recovery_required',
          'Native proof inspection performed a replacement effect.',
          409
        );
      }
      checkLogin(loginReplacement ? input.freshAgentSessionId : current.id);
      current = store.getAgentSession(current.id);
      workerStorageChoice = this.selectContinuationStorage(store, input, workerStorageChoice);
      input = { ...input, ...(workerStorageChoice ? { workerStorageChoice } : {}) };
    }
    if (!current) {
      if (!this.backend.prepareAgentSessionContinuity) {
        throw new TurnStartValidationError(
          'recovery_required',
          'The worker backend cannot prove fresh AgentSession admission readiness.',
          409
        );
      }
      const sessionCompatibilityKey = this.previewAgentSessionCompatibilityKey(
        input.freshAgentSessionId,
        input
      );
      const environmentPackage = this.previewAgentEnvironmentPackage(
        input.freshAgentSessionId,
        input
      );
      await this.requireMaterializationCapacity(input.freshAgentSessionId, input);
      checkLogin(input.freshAgentSessionId);
      let disposition: WorkerGovernanceAgentSessionContinuityDisposition;
      try {
        disposition = await this.backend.prepareAgentSessionContinuity({
          agentSessionCompatibilityKey: sessionCompatibilityKey,
          agentSessionId: input.freshAgentSessionId,
          environmentPackage,
          ...(workerStorageChoice ? { workerStorageChoice } : {}),
          reuseAllowed: true,
          threadId: input.turn.threadId,
          workspaceId: workspaceIdForOwner(input.turn.owner),
        });
      } catch (error) {
        if (error instanceof WorkerGovernanceCapacityUnavailableError) throw error;
        throw new TurnStartValidationError(
          'recovery_required',
          'The worker backend is not ready for fresh AgentSession admission.',
          409
        );
      }
      checkLogin(input.freshAgentSessionId);
      if (workerGovernanceContinuityDisposition(disposition) !== 'absent') {
        throw new TurnStartValidationError(
          'recovery_required',
          'Fresh AgentSession admission did not prove absent durable continuity.',
          409
        );
      }
      return {
        ...(workerStorageChoice ? { workerStorageChoice } : {}),
        ...(harnessLoginSelection ? { harnessLoginSelection } : {}),
        agentSessionId: input.freshAgentSessionId,
        currentAgentSession: null,
        replacementRequired: false,
        sessionCompatibilityKey,
      };
    }
    // A prospective Session grant must never be projected onto the predecessor.
    const currentCompatibilityKey = loginReplacement
      ? current.sessionCompatibilityKey
      : this.previewAgentSessionCompatibilityKey(current.id, input);
    if (!currentCompatibilityKey)
      throw new TurnStartValidationError(
        'recovery_required',
        'Predecessor compatibility identity is unavailable.',
        409
      );
    const currentEnvironmentPackage = loginReplacement
      ? this.previewAgentEnvironmentPackage(input.freshAgentSessionId, input)
      : this.previewAgentEnvironmentPackage(current.id, input);
    if (!loginReplacement) await this.requireMaterializationCapacity(current.id, input);
    checkLogin(loginReplacement ? input.freshAgentSessionId : current.id);
    const reuseAllowed =
      !loginReplacement &&
      current.status === 'idle' &&
      !current.stale &&
      current.agentId === input.agentSetup.manifest.id &&
      current.policySnapshotId === WORKER_TURN_LAUNCH_POLICY_SNAPSHOT_ID &&
      current.sessionCompatibilityKey === currentCompatibilityKey;
    if (!this.backend.prepareAgentSessionContinuity) {
      throw new TurnStartValidationError(
        'recovery_required',
        'The worker backend cannot prove current AgentSession continuity.',
        409
      );
    }
    let disposition: WorkerGovernanceAgentSessionContinuityDisposition;
    try {
      disposition = await this.backend.prepareAgentSessionContinuity({
        agentSessionCompatibilityKey: currentCompatibilityKey,
        agentSessionId: current.id,
        ...(currentEnvironmentPackage ? { environmentPackage: currentEnvironmentPackage } : {}),
        recordNativeHandleDigest: (digest, retainedStorage) =>
          this.recordNativeHandleDigest(store, current.id, digest, retainedStorage),
        reuseAllowed: true,
        threadId: input.turn.threadId,
        workspaceId: workspaceIdForOwner(input.turn.owner),
      });
    } catch (error) {
      if (error instanceof WorkerGovernanceCapacityUnavailableError) throw error;
      throw new TurnStartValidationError(
        'recovery_required',
        'The current AgentSession runtime binding cannot be safely inspected.',
        409
      );
    }
    checkLogin(loginReplacement ? input.freshAgentSessionId : current.id);
    const currentAgentSession: PreparedCurrentAgentSession = {
      agentId: current.agentId,
      id: current.id,
      policySnapshotId: current.policySnapshotId,
      sessionCompatibilityKey: current.sessionCompatibilityKey,
      stale: current.stale,
      status: current.status,
      updatedAt: current.updatedAt,
    };
    if (reuseAllowed && workerGovernanceContinuityDisposition(disposition) === 'reusable') {
      // Ready proof can survive only on the runtime binding after a failed digest handoff.
      if (!AgentSessionRetainedStorageSchema.safeParse(current.retainedStorage).success) {
        throw new TurnStartValidationError(
          'recovery_required',
          'The reusable native binding has no proven retained-storage attachment.',
          409
        );
      }
      return {
        ...(workerStorageChoice ? { workerStorageChoice } : {}),
        ...(harnessLoginSelection ? { harnessLoginSelection } : {}),
        agentSessionId: current.id,
        currentAgentSession,
        replacementRequired: false,
        sessionCompatibilityKey: currentCompatibilityKey,
      };
    }
    if (
      !['reusable', 'replacement-required', 'sandbox-replacement-required', 'absent'].includes(
        workerGovernanceContinuityDisposition(disposition)
      )
    ) {
      throw new TurnStartValidationError(
        'recovery_required',
        'The worker backend performed an effect during read-only continuity inspection.',
        409
      );
    }
    checkLogin(input.freshAgentSessionId);
    const freshCompatibilityKey = this.previewAgentSessionCompatibilityKey(
      input.freshAgentSessionId,
      input
    );
    await this.requireMaterializationCapacity(input.freshAgentSessionId, input);
    checkLogin(input.freshAgentSessionId);
    return {
      ...(workerStorageChoice ? { workerStorageChoice } : {}),
      ...(harnessLoginSelection ? { harnessLoginSelection } : {}),
      agentSessionId: input.freshAgentSessionId,
      currentAgentSession,
      replacementRequired: true,
      sessionCompatibilityKey: freshCompatibilityKey,
    };
  }

  /** Revalidates one preview after dispatch and commits exact predecessor replacement. */
  public async commitPreparedAgentSessionForTurn(
    store: FsStore,
    input: CommitPreparedAgentSessionForTurnInput
  ): Promise<SchedulerWorkerStorageChoice | CommittedHarnessLoginPreparation | undefined> {
    const { prepared } = input;
    const coreDb = this.coreDb;
    if (!coreDb) throw new Error('Attempt preparation requires Core storage.');
    this.recheckPreparedLogin(
      {
        ...input.preparation,
        ...(prepared.harnessLoginSelection
          ? { harnessLoginSelection: prepared.harnessLoginSelection }
          : {}),
      },
      prepared.agentSessionId
    );
    const recycle = this.readReleasedSandboxRefusal(store, input.preparation.turn, input.attemptId);
    if (
      recycle &&
      (prepared.agentSessionId !== recycle.agentSessionId ||
        !isDeepStrictEqual(prepared.workerStorageChoice, recycle.workerStorageChoice))
    )
      throw new Error('Prepared successor no longer owns the original Volume selection.');
    const preparationBinding = {
      attemptId: input.attemptId,
      agentSessionId: prepared.agentSessionId,
      inputRef:
        recycle?.packageSnapshotId ??
        `aepsnap_${input.preparation.turn.id}_${prepared.agentSessionId}`,
      bindingRef: `attempt-binding:${input.attemptId}`,
    };
    let preparedForRetirement: PrepareAgentSessionForTurnInput | undefined;
    const finalizeInput = async (
      residentBindingRef?: string,
      previewPackage?: AgentEnvironmentPackagePreview
    ) => {
      if (this.readNanoHostEnvironment) {
        const activePrep = preparedForRetirement;
        const pkg =
          previewPackage ??
          (activePrep
            ? this.previewAgentEnvironmentPackage(prepared.agentSessionId, activePrep)
            : undefined);
        const retirementSelection = pkg
          ? buildSchedulerRetirementSelection(
              requireSchedulerAdmissionEntry(
                coreDb,
                requireSchedulerExecutionAttempt(coreDb, input.attemptId).queueEntryId
              ),
              pkg,
              activePrep?.workerStorageChoice ?? null,
              activePrep?.harnessLoginSelection?.threadLogin?.referenceId ?? null
            )
          : undefined;
        await finalizeSchedulerExecutionAttemptInput(coreDb, {
          ...preparationBinding,
          bindingRef: residentBindingRef ?? preparationBinding.bindingRef,
          ...(retirementSelection ? { retirementSelection } : {}),
        });
      }
    };
    if (this.readNanoHostEnvironment) {
      await bindSchedulerExecutionAttemptSession(coreDb, preparationBinding);
    } else {
      await bindNanoHostAttemptPreparation(coreDb, {
        ...preparationBinding,
        sessionCompatibilityKey: prepared.sessionCompatibilityKey,
      });
    }
    if (recycle) {
      await finalizeInput();
      return recycle.workerStorageChoice;
    }
    // Keep the captured revision; a revalidation must never rebase a caller or prepared choice.
    const workerStorageChoice = this.selectContinuationStorage(
      store,
      input.preparation,
      prepared.workerStorageChoice ?? input.preparation.workerStorageChoice
    );
    let preparation = {
      ...input.preparation,
      ...(prepared.harnessLoginSelection
        ? {
            harnessLoginSelection: prepared.harnessLoginSelection,
            agentSetup: applyPreparedHarnessLoginSelection(
              input.preparation.agentSetup,
              prepared.harnessLoginSelection
            ),
          }
        : {}),
      ...(workerStorageChoice ? { workerStorageChoice } : {}),
    };
    preparedForRetirement = preparation;
    const workspaceId = workspaceIdForOwner(preparation.turn.owner);
    const expired = new TurnStartValidationError(
      'worker_preparation_failed',
      'Worker preparation deadline expired.',
      409
    );
    const assertPreparationCurrent = () => {
      const attempt = requireSchedulerExecutionAttempt(coreDb, input.attemptId);
      if (attempt.terminalCause === 'preparation-deadline') throw expired;
      if (
        attempt.phase !== 'open' ||
        attempt.deadline !== null ||
        attempt.agentSessionId !== prepared.agentSessionId ||
        attempt.workspaceId !== workspaceId ||
        attempt.threadId !== preparation.turn.threadId ||
        attempt.turnId !== preparation.turn.id
      )
        throw new TurnStartValidationError(
          'recovery_required',
          'AgentSession preparation lost its original execution attempt.',
          409
        );
    };
    const checkPreparation = () => {
      assertPreparationCurrent();
      this.recheckPreparedLogin(preparation, prepared.agentSessionId);
    };
    checkPreparation();
    const loginReplacement = !!prepared.harnessLoginSelection && prepared.replacementRequired;
    const currentSessions = store
      .listThreadAgentSessions(
        workspaceIdForOwner(preparation.turn.owner),
        preparation.turn.threadId
      )
      .filter((candidate) => isCurrentAgentSessionStatus(candidate.status));
    if (!this.backend.prepareAgentSessionContinuity) {
      throw new TurnStartValidationError(
        'recovery_required',
        'The worker backend cannot commit AgentSession admission.',
        409
      );
    }
    const inspectBackendContinuity = async (
      agentSessionId: string,
      agentSessionCompatibilityKey: string,
      environmentPackage: AgentEnvironmentPackagePreview | undefined,
      reuseAllowed: boolean
    ) => {
      try {
        checkPreparation();
        const selection = preparation.harnessLoginSelection;
        const resolvedPackage = environmentPackage
          ? environmentPackage.scope.agentSessionId === prepared.agentSessionId
            ? environmentPackage
            : this.previewAgentEnvironmentPackage(prepared.agentSessionId, preparation)
          : undefined;
        preparedForRetirement = preparation;
        const result = await this.backend.prepareAgentSessionContinuity!({
          admissionAgentSessionId: prepared.agentSessionId,
          admissionAttemptId: input.attemptId,
          agentSessionCompatibilityKey,
          agentSessionId,
          beforeRetirementEffect: (bindingRef) => finalizeInput(bindingRef, resolvedPackage),
          ...(resolvedPackage ? { environmentPackage: resolvedPackage } : {}),
          recordNativeHandleDigest: (digest, retainedStorage) =>
            withSchedulerPreparationPublication(coreDb, input.attemptId, async () => {
              assertPreparationCurrent();
              await this.recordNativeHandleDigest(store, agentSessionId, digest, retainedStorage);
            }),
          ...(!reuseAllowed && selection?.threadLogin?.referenceId
            ? {
                loginDeparture: {
                  before: selection.thread,
                  record: (departure) => {
                    preparation = {
                      ...preparation,
                      harnessLoginSelection: {
                        ...selection,
                        departure: { ...departure, agentSessionId },
                      },
                    };
                    preparedForRetirement = preparation;
                  },
                } satisfies NonNullable<
                  WorkerGovernanceAgentSessionContinuityInput['loginDeparture']
                >,
              }
            : {}),
          reuseAllowed,
          ...(preparation.workerStorageChoice
            ? { workerStorageChoice: preparation.workerStorageChoice }
            : {}),
          threadId: preparation.turn.threadId,
          workspaceId: workspaceIdForOwner(preparation.turn.owner),
        });
        checkPreparation();
        return result;
      } catch (error) {
        // Explicit selection is checked during retirement too; preserve its owner's typed refusal.
        if (
          error === expired ||
          error instanceof WorkerGovernanceCapacityUnavailableError ||
          error instanceof WorkerStorageBindingError
        )
          throw error;
        if (!reuseAllowed && this.readNanoHostEnvironment) {
          const original = requireSchedulerExecutionAttempt(coreDb, input.attemptId);
          if (
            original.phase === 'open' &&
            original.disposition === 'not_accepted' &&
            original.operationId === null &&
            original.deadline === null &&
            original.agentSessionId === prepared.agentSessionId &&
            original.inputRef === null &&
            original.bindingRef === null
          ) {
            // Retirement did not admit a resident for B. Keep the exact planned package identity
            // so the existing failed-preparation owner can prove absence without guessing a path.
            await finalizeInput();
          }
        }
        const failure = new TurnStartValidationError(
          'recovery_required',
          'The AgentSession runtime binding changed after scheduler dispatch.',
          409
        );
        Object.defineProperty(failure, 'cause', {
          value: error,
          configurable: true,
          writable: true,
        });
        throw failure;
      }
    };

    if (!prepared.currentAgentSession) {
      if (prepared.replacementRequired || currentSessions.length !== 0) {
        throw new TurnStartValidationError(
          'recovery_required',
          'Fresh AgentSession admission changed after scheduler dispatch.',
          409
        );
      }
      const freshCompatibilityKey = this.previewAgentSessionCompatibilityKey(
        prepared.agentSessionId,
        preparation
      );
      const freshEnvironmentPackage = this.previewAgentEnvironmentPackage(
        prepared.agentSessionId,
        preparation
      );
      if (freshCompatibilityKey !== prepared.sessionCompatibilityKey) {
        throw new TurnStartValidationError(
          'recovery_required',
          'Fresh AgentSession compatibility changed after scheduler dispatch.',
          409
        );
      }
      await this.requireMaterializationCapacity(prepared.agentSessionId, preparation);
      const disposition = await inspectBackendContinuity(
        prepared.agentSessionId,
        freshCompatibilityKey,
        freshEnvironmentPackage,
        true
      );
      if (
        typeof disposition === 'object' &&
        'storageRevisionAdvance' in disposition &&
        workerStorageChoice?.kind === 'selected'
      ) {
        const advance = disposition.storageRevisionAdvance;
        if (
          advance.storageRef !== workerStorageChoice.storageRef ||
          advance.previousRevision !== workerStorageChoice.expectedRevision ||
          advance.revision !== advance.previousRevision + 1
        )
          throw new TurnStartValidationError(
            'recovery_required',
            'Selected retirement revision contradicts its captured owner.',
            409
          );
        await finalizeInput();
        return { ...workerStorageChoice, expectedRevision: advance.revision };
      }
      if (typeof disposition !== 'string' && 'residentBindingRef' in disposition) {
        // The previous member is proved absent; only the Sandbox writer stays resident.
        await finalizeInput(disposition.residentBindingRef);
        return workerStorageChoice;
      }
      if (workerGovernanceContinuityDisposition(disposition) !== 'absent') {
        throw new TurnStartValidationError(
          'recovery_required',
          'Fresh AgentSession admission no longer has absent durable continuity.',
          409
        );
      }
      await finalizeInput();
      return workerStorageChoice;
    }

    const predecessorIsTerminal = !isCurrentAgentSessionStatus(prepared.currentAgentSession.status);
    const current = predecessorIsTerminal
      ? store.getAgentSession(prepared.currentAgentSession.id)
      : currentSessions[0];
    const currentSnapshot: PreparedCurrentAgentSession | null = current
      ? {
          agentId: current.agentId,
          id: current.id,
          policySnapshotId: current.policySnapshotId,
          sessionCompatibilityKey: current.sessionCompatibilityKey,
          stale: current.stale,
          status: current.status,
          updatedAt: current.updatedAt,
        }
      : null;
    if (
      (predecessorIsTerminal
        ? currentSessions.length !== 0 || !prepared.replacementRequired
        : currentSessions.length !== 1 || current?.status !== 'idle' || current.stale) ||
      !isDeepStrictEqual(currentSnapshot, prepared.currentAgentSession) ||
      !current
    ) {
      throw new TurnStartValidationError(
        'recovery_required',
        predecessorIsTerminal
          ? 'The predecessor AgentSession changed after scheduler dispatch.'
          : 'The current AgentSession changed after scheduler dispatch.',
        409
      );
    }
    const hasActiveTurn = store
      .listThreadTurns(workspaceIdForOwner(preparation.turn.owner), preparation.turn.threadId)
      .some((turn) => turn.agentSessionId === current.id && !isSealedTurnTerminal(turn.status));
    if (hasActiveTurn) {
      throw new TurnStartValidationError(
        'recovery_required',
        'The current AgentSession acquired an active Turn after scheduler dispatch.',
        409
      );
    }
    const currentCompatibilityKey = loginReplacement
      ? current.sessionCompatibilityKey
      : this.previewAgentSessionCompatibilityKey(current.id, preparation);
    if (!currentCompatibilityKey)
      throw new TurnStartValidationError(
        'recovery_required',
        'Predecessor compatibility identity is unavailable.',
        409
      );
    const currentEnvironmentPackage = loginReplacement
      ? this.previewAgentEnvironmentPackage(prepared.agentSessionId, preparation)
      : this.previewAgentEnvironmentPackage(current.id, preparation);
    const reuseAllowed =
      current.agentId === preparation.agentSetup.manifest.id &&
      current.policySnapshotId === WORKER_TURN_LAUNCH_POLICY_SNAPSHOT_ID &&
      current.sessionCompatibilityKey === currentCompatibilityKey;

    if (!prepared.replacementRequired) {
      if (
        prepared.agentSessionId !== current.id ||
        prepared.sessionCompatibilityKey !== currentCompatibilityKey ||
        !reuseAllowed
      ) {
        throw new TurnStartValidationError(
          'recovery_required',
          'Reusable AgentSession admission changed after scheduler dispatch.',
          409
        );
      }
      await this.requireMaterializationCapacity(current.id, preparation);
      const disposition = await inspectBackendContinuity(
        current.id,
        currentCompatibilityKey,
        currentEnvironmentPackage,
        true
      );
      if (workerGovernanceContinuityDisposition(disposition) !== 'reusable') {
        throw new TurnStartValidationError(
          'recovery_required',
          'Reusable AgentSession continuity changed after scheduler dispatch.',
          409
        );
      }
      await finalizeInput(
        typeof disposition === 'object' && 'residentBindingRef' in disposition
          ? disposition.residentBindingRef
          : undefined
      );
      return workerStorageChoice;
    }

    if (
      prepared.agentSessionId !== preparation.freshAgentSessionId ||
      prepared.agentSessionId === current.id
    ) {
      throw new TurnStartValidationError(
        'recovery_required',
        'Replacement AgentSession identity changed after scheduler dispatch.',
        409
      );
    }
    const freshCompatibilityKey = this.previewAgentSessionCompatibilityKey(
      prepared.agentSessionId,
      preparation
    );
    const freshEnvironmentPackage = this.previewAgentEnvironmentPackage(
      prepared.agentSessionId,
      preparation
    );
    if (freshCompatibilityKey !== prepared.sessionCompatibilityKey) {
      throw new TurnStartValidationError(
        'recovery_required',
        'Replacement AgentSession compatibility changed after scheduler dispatch.',
        409
      );
    }
    await this.requireMaterializationCapacity(prepared.agentSessionId, preparation);
    const inspected = await inspectBackendContinuity(
      current.id,
      currentCompatibilityKey,
      currentEnvironmentPackage,
      true
    );
    if (
      !['reusable', 'replacement-required', 'sandbox-replacement-required', 'absent'].includes(
        workerGovernanceContinuityDisposition(inspected)
      )
    ) {
      throw new TurnStartValidationError(
        'recovery_required',
        'The predecessor AgentSession runtime inspection was not read-only.',
        409
      );
    }
    if (
      !isDeepStrictEqual(
        this.selectContinuationStorage(store, preparation, workerStorageChoice),
        workerStorageChoice
      )
    ) {
      throw new TurnStartValidationError(
        'recovery_required',
        'Native proof changed the prepared storage selection after scheduler dispatch.',
        409
      );
    }
    let committedWorkerStorageChoice = workerStorageChoice;
    let residentBindingRef: string | undefined;
    if (workerGovernanceContinuityDisposition(inspected) !== 'absent') {
      const closed = await inspectBackendContinuity(
        current.id,
        currentCompatibilityKey,
        freshEnvironmentPackage,
        false
      );
      const closedDisposition = workerGovernanceContinuityDisposition(closed);
      if (closedDisposition !== 'closed' && closedDisposition !== 'absent') {
        throw new TurnStartValidationError(
          'recovery_required',
          'The worker backend did not retire predecessor AgentSession continuity.',
          409
        );
      }
      if (typeof closed !== 'string' && 'residentBindingRef' in closed) {
        residentBindingRef = closed.residentBindingRef;
      } else if (typeof closed !== 'string') {
        const choice = preparation.workerStorageChoice;
        const advance = closed.storageRevisionAdvance;
        if (
          choice?.kind !== 'selected' ||
          advance.storageRef !== choice.storageRef ||
          advance.previousRevision !== choice.expectedRevision ||
          advance.revision !== choice.expectedRevision + 1
        ) {
          throw new TurnStartValidationError(
            'recovery_required',
            'The worker backend returned a mismatched retained-storage cleanup revision.',
            409
          );
        }
        committedWorkerStorageChoice = { ...choice, expectedRevision: advance.revision };
      }
    }
    if (
      preparation.harnessLoginSelection?.threadLogin?.referenceId &&
      !preparation.harnessLoginSelection.departure
    )
      throw new TurnStartValidationError(
        'recovery_required',
        'The original preparation has no acknowledged predecessor Login departure.',
        409
      );
    if (!predecessorIsTerminal) {
      await withSchedulerPreparationPublication(coreDb, input.attemptId, () =>
        store.updateAgentSession(
          current.id,
          {
            message: 'Replaced before a Turn with incompatible or unproved runtime continuity.',
            status: 'closed',
            updatedAt: this.currentTime(),
          },
          (predecessor) => {
            checkPreparation();
            if (
              predecessor.workspaceId !== workspaceId ||
              predecessor.threadId !== preparation.turn.threadId ||
              predecessor.status !== 'idle' ||
              predecessor.stale
            )
              throw new TurnStartValidationError(
                'recovery_required',
                'The predecessor AgentSession changed before replacement publication.',
                409
              );
          }
        )
      );
    }
    if (
      store
        .listThreadAgentSessions(
          workspaceIdForOwner(preparation.turn.owner),
          preparation.turn.threadId
        )
        .some((candidate) => isCurrentAgentSessionStatus(candidate.status))
    ) {
      throw new TurnStartValidationError(
        'recovery_required',
        'The predecessor AgentSession did not become terminal.',
        409
      );
    }
    checkPreparation();
    await finalizeInput(residentBindingRef);
    if (preparation.harnessLoginSelection?.departure)
      return {
        kind: 'login-departure',
        harnessLoginSelection: preparation.harnessLoginSelection,
        workerStorageChoice: committedWorkerStorageChoice,
      };
    return committedWorkerStorageChoice;
  }

  /** A released pre-submit attempt can continue only its original Turn and Volume selection. */
  private readReleasedSandboxRefusal(
    store: FsStore,
    turn: PrepareAgentSessionForTurnInput['turn'],
    attemptId: string | undefined
  ) {
    if (turn.status !== 'running' || !this.coreDb || !attemptId || !turn.agentSessionId)
      return null;
    const core = this.coreDb;
    const attempt = requireSchedulerExecutionAttempt(core, attemptId);
    if (attempt.phase !== 'open' || attempt.turnId !== turn.id) return null;
    const predecessor = readReleasedSandboxRefusalPredecessor(core, attempt, attemptId);
    if (!predecessor) return null;
    const session = store.getAgentSession(turn.agentSessionId);
    const storage = session.retainedStorage;
    const { anchor, hold } = requireNanoHostObservation(
      core,
      (sqlite) => ({
        anchor: getWorkerBackendSession({ sqlite }, predecessor.attemptId),
        hold: storage && getWorkerStorageBinding({ sqlite }, storage),
      }),
      this.readNanoHostEnvironment
    );
    if (
      !anchor ||
      anchor.state !== 'cleaned' ||
      anchor.agentSessionId !== session.id ||
      anchor.packageSnapshotId !== session.environmentPackageSnapshotId ||
      predecessor.agentSessionId !== session.id ||
      session.threadId !== turn.threadId ||
      session.workspaceId !== workspaceIdForOwner(turn.owner) ||
      session.agentId !== turn.agentId ||
      session.stale ||
      !storage ||
      hold?.state !== 'idle' ||
      hold.workspaceId !== anchor.workspaceId ||
      hold.runtimeTargetId !== anchor.runtimeTargetId ||
      hold.deploymentId !== anchor.deploymentId ||
      !hold.contributors.some(
        ({ threadId, workSlotRef, attachmentGeneration }) =>
          threadId === session.threadId &&
          workSlotRef === storage.workSlotRef &&
          attachmentGeneration === hold.attachmentGeneration
      )
    )
      throw new Error('Released predecessor has no exact original Volume and AgentSession.');
    const admission = requireSchedulerExecutionAttemptAdmissionContext(core, attemptId);
    const original = admission.workerStorageChoice;
    const workerStorageChoice: SchedulerWorkerStorageChoice = {
      kind: 'selected',
      storageRef: storage.storageRef,
      reuseWorkSlotRef: storage.workSlotRef,
      expectedRevision: hold.revision,
      purpose: original?.kind === 'selected' ? original.purpose : 'work',
      goalId: original?.goalId ?? null,
      taskId: original?.taskId ?? null,
      ...(original?.kind === 'selected' && original.adjudicatedThreadIds
        ? { adjudicatedThreadIds: original.adjudicatedThreadIds }
        : {}),
    };
    return {
      predecessor,
      agentSessionId: session.id,
      packageSnapshotId: `aepsnap_${turn.id}_${session.id}_${attemptId}`,
      workerStorageChoice,
    };
  }

  /** Joins native proof to its exact storage selection before package planning or replacement. */
  private selectContinuationStorage(
    store: FsStore,
    input: PrepareAgentSessionForTurnInput,
    choice: SchedulerWorkerStorageChoice | undefined
  ): SchedulerWorkerStorageChoice | undefined {
    const workspaceDb = this.openWorkspaceDb(workspaceIdForOwner(input.turn.owner));
    let source: ReturnType<FsStore['getAgentSession']> | null;
    try {
      source = selectThreadNativeResumeSource(
        store.listThreadAgentSessions(workspaceIdForOwner(input.turn.owner), input.turn.threadId),
        input.freshAgentSessionId,
        {
          agentId: input.agentSetup.manifest.id,
          runtimeKind: input.agentSetup.manifest.runtime.kind,
          adapter: input.agentSetup.manifest.runtime.adapter,
        },
        workspaceDb
      );
    } finally {
      workspaceDb?.sqlite.close();
    }
    if (!source) return choice;
    const retainedStorage = source.retainedStorage!;
    if (
      choice &&
      (choice.kind === 'fresh' ||
        choice.storageRef !== retainedStorage.storageRef ||
        (choice.reuseWorkSlotRef !== undefined &&
          choice.reuseWorkSlotRef !== retainedStorage.workSlotRef))
    ) {
      throw new TurnStartValidationError(
        'worker_storage_choice_conflict',
        'Worker storage choice conflicts with the expected native resume.',
        409
      );
    }
    if (choice?.kind === 'selected')
      return { ...choice, reuseWorkSlotRef: retainedStorage.workSlotRef };
    const binding = this.coreDb
      ? requireNanoHostObservation(
          this.coreDb,
          (sqlite) =>
            getWorkerStorageBinding({ sqlite }, { storageRef: retainedStorage.storageRef }),
          this.readNanoHostEnvironment
        )
      : null;
    if (!binding)
      throw new TurnStartValidationError(
        'recovery_required',
        'The native resume storage association is unavailable.',
        409
      );
    return {
      kind: 'selected',
      storageRef: retainedStorage.storageRef,
      reuseWorkSlotRef: retainedStorage.workSlotRef,
      expectedRevision: binding.revision,
      purpose: 'work',
      goalId: null,
      taskId: null,
    };
  }

  /** Rejects admission when the current NanoHost target cannot host the resolved package. */
  private async requireMaterializationCapacity(
    agentSessionId: string,
    input: PrepareAgentSessionForTurnInput
  ): Promise<void> {
    if (!this.backend.inspectMaterializationCapacity) {
      return;
    }
    let capacity: 'available' | 'capacity-saturated';
    try {
      capacity = await this.backend.inspectMaterializationCapacity(
        this.previewAgentEnvironmentPackage(agentSessionId, input)
      );
    } catch (cause) {
      // Keep the public cause finite: native names, messages and decoder values can contain secrets.
      const errorClass =
        cause instanceof WorkerNativeProofValidationError
          ? 'WorkerNativeProofValidationError'
          : cause instanceof TurnStartValidationError
            ? 'TurnStartValidationError'
            : cause instanceof TypeError
              ? 'TypeError'
              : cause instanceof SyntaxError
                ? 'SyntaxError'
                : cause instanceof AgentEnvironmentSnapshotReadError
                  ? 'AgentEnvironmentSnapshotReadError'
                  : cause instanceof Error
                    ? 'Error'
                    : 'UnknownError';
      const failedCheck =
        cause instanceof WorkerNativeProofValidationError
          ? cause.failedCheck
          : 'materialization-capacity-inspection';
      console.error(
        JSON.stringify({
          event: 'worker.admission.capacity-inspection-failed',
          errorCode: 'recovery_required',
          causeCode: failedCheck,
          requestId: input.requestId,
          workspaceId: workspaceIdForOwner(input.turn.owner),
          threadId: input.turn.threadId,
          agentId: input.agentSetup.manifest.id,
          agentSessionId,
          ...(cause instanceof WorkerNativeProofValidationError && cause.diagnostic
            ? {
                proofAgentSessionId: cause.diagnostic.proofAgentSessionId,
                packageSnapshotId: cause.diagnostic.packageSnapshotId,
                attemptId: cause.diagnostic.attemptId,
                originPhysicalEpoch: cause.diagnostic.originPhysicalEpoch,
                attachmentPhysicalEpoch: cause.diagnostic.attachmentPhysicalEpoch,
              }
            : {}),
          // The nominal ledger message is fixed; its private decoder cause remains excluded.
          ...(cause instanceof AgentEnvironmentSnapshotReadError
            ? { causeMessage: cause.message }
            : {}),
          errorClass,
          message:
            cause instanceof WorkerNativeProofValidationError
              ? 'Retained native-session proof disagrees with its original binding and package provenance.'
              : 'Worker backend materialization capacity inspection failed.',
          failedCheck,
        })
      );
      if (cause instanceof TurnStartValidationError) throw cause;
      const failure = new TurnStartValidationError(
        'recovery_required',
        `The worker backend materialization capacity cannot be safely inspected. cause=${errorClass}; failedCheck=${failedCheck}.`,
        409
      );
      Object.defineProperty(failure, 'cause', { value: cause, configurable: true, writable: true });
      throw failure;
    }
    if (capacity === 'capacity-saturated') {
      throw new WorkerGovernanceCapacityUnavailableError();
    }
  }

  /** Computes the metadata-only compatibility key used by admission and full launch. */
  private previewAgentSessionCompatibilityKey(
    agentSessionId: string,
    input: PrepareAgentSessionForTurnInput
  ): string {
    return agentSessionCompatibilityKeyFromPackage(
      this.previewAgentEnvironmentPackage(agentSessionId, input)
    );
  }

  /** Reads durable admission before preview or dispatch; missing history cannot become default-off. */
  private requireTurnCaptureCoverage(
    turn: Pick<import('@openkit/protocol').Turn, 'owner' | 'threadId' | 'id'>
  ) {
    const workspaceDb = this.openWorkspaceDb(workspaceIdForOwner(turn.owner));
    if (!workspaceDb)
      throw new TurnStartValidationError(
        'recovery_required',
        'Worker capture admission is not durable.',
        409
      );
    try {
      const binding = readWorkObservationTurnBinding(workspaceDb, {
        threadId: turn.threadId,
        turnId: turn.id,
      });
      if (!binding.coverage) throw new Error('Missing persisted capture coverage');
      return binding.coverage;
    } catch {
      throw new TurnStartValidationError(
        'recovery_required',
        'Worker capture admission is unavailable.',
        409
      );
    } finally {
      workspaceDb.sqlite.close();
    }
  }

  /** Rechecks only the captured Login target; no await may silently select an alternate. */
  private recheckPreparedLogin(
    input: PrepareAgentSessionForTurnInput,
    agentSessionId: string
  ): void {
    if (!input.harnessLoginSelection) return;
    if (!this.coreDb) throw new Error('Login preparation requires Core storage.');
    assertPreparedHarnessLoginSelection(
      this.coreDb,
      input,
      input.harnessLoginSelection,
      agentSessionId,
      (referenceId) => activeLoginRefreshes.has(`${this.coreDb!.dataRoot}\0${referenceId}`),
      this.currentTime()
    );
  }

  /** Resolves one complete secret-free AEP for admission without backend or Store effects. */
  private previewAgentEnvironmentPackage(
    agentSessionId: string,
    input: PrepareAgentSessionForTurnInput
  ): AgentEnvironmentPackagePreview {
    this.recheckPreparedLogin(input, agentSessionId);
    const preparedSnapshot =
      this.coreDb && input.attemptId && input.turn.status === 'running'
        ? requireSchedulerExecutionAttempt(this.coreDb, input.attemptId).inputRef
        : null;
    const resolvePackage = (workSlotRef: string) =>
      resolveAgentEnvironmentPackageMetadata({
        agentSessionId,
        ...(preparedSnapshot ? { packageSnapshotId: preparedSnapshot } : {}),
        agentSetup: input.agentSetup,
        supportedRequiredFeatures: readSupportedAgentSetupFeatures(this.executionBackend),
        backend: { kind: 'openshell' },
        ...(this.readRuntimeConfig ? { readRuntimeConfig: this.readRuntimeConfig } : {}),
        ...(this.coreDb ? { coreDb: this.coreDb } : {}),
        ...(this.readNanoHostEnvironment
          ? { readNanoHostEnvironment: this.readNanoHostEnvironment }
          : {}),
        requestId: input.requestId,
        turn: input.turn,
        turnInput: input.turnInput,
        triggerActor: input.turn.triggerActor,
        workspaceCwd: input.workspaceCwd,
        workerStorageWorkSlotRef: workSlotRef,
        workspaceRoots: input.workspaceRoots,
        ...(input.workspaceDataSourceCatalog
          ? { workspaceDataSourceCatalog: input.workspaceDataSourceCatalog }
          : {}),
        ...(input.workspaceMcpServerCatalog
          ? { workspaceMcpServerCatalog: input.workspaceMcpServerCatalog }
          : {}),
        ...(input.workspaceSourceRefs ? { workspaceSourceRefs: input.workspaceSourceRefs } : {}),
      });
    const plannedWorkSlotRef = workerStorageWorkSlotRef(
      input.workerStorageChoice,
      workspaceIdForOwner(input.turn.owner),
      input.turn.threadId,
      this.coreDb,
      responsibleUserIdForActor(input.turn.triggerActor),
      this.readNanoHostEnvironment
    );
    const planned = resolvePackage(plannedWorkSlotRef);
    if (input.workerStorageChoice) return planned;
    const residentWorkSlotRef = this.resolveResidentWorkerStorageWorkSlotRef?.(planned);
    return residentWorkSlotRef && residentWorkSlotRef !== plannedWorkSlotRef
      ? resolvePackage(residentWorkSlotRef)
      : planned;
  }

  /**
   * Starts and completes one backend-governed worker turn.
   *
   * Validates the complete AEP against the backend before creating an AgentSession or attempting runtime effects; unsupported authored requirements retain their diagnostic as deterministic preparation failures.
   *
   * @param store Store that owns the workspace and thread.
   * @param turnId Turn id to execute.
   * @param input User-facing turn input.
   * @param context Runtime context with request id and workspace roots.
   * @returns Promise that resolves after transcript import and teardown.
   * @throws DeterministicAgentPreparationError when backend package validation rejects an authored requirement.
   */
  public async startTurn(
    store: FsStore,
    turnId: string,
    input: string,
    context?: TurnStartRuntimeContext
  ): Promise<void> {
    assertAgentWorkNotPaused(this.readRuntimeConfig?.().openKitConfig.security?.pauseAgentWork);
    const execution = this.executeTurn(store, turnId, input, context);
    this.activeTurnExecutions.set(turnId, execution);
    try {
      await execution;
    } finally {
      const removal = context?.attemptId && this.credentialRemovalCloseouts.get(context.attemptId);
      // Vault joins the inner execution. Only the caller's preparation claim waits for removal.
      if (removal && removal.scope === 'grant') await removal.removed.promise;
      if (this.activeTurnExecutions.get(turnId) === execution)
        this.activeTurnExecutions.delete(turnId);
    }
  }

  /** Reports whether the live lifecycle owner still owns cleanup and outcome publication. */
  public isTurnExecutionActive(turnId: string): boolean {
    return this.activeTurnExecutions.has(turnId);
  }

  /** Reference-only Vault lifecycle; grant, generation and exact placement remain mandatory. */
  public async credentialBindingOperation(
    store: FsStore,
    input: Parameters<NonNullable<TurnExecutor['credentialBindingOperation']>>[1],
    recheckAuthority: (successor?: VaultReferenceRecord) => Promise<void>
  ): ReturnType<NonNullable<TurnExecutor['credentialBindingOperation']>> {
    if (!this.coreDb)
      throw new OperationError(
        'credential_binding_unavailable',
        'Credential binding operation is unavailable.',
        503
      );
    await recheckAuthority();
    if (input.loginReplacement && !input.policyProof)
      throw new OperationError(
        'credential_binding_unavailable',
        'Login replacement requires its original Policy proof.',
        503
      );
    const coreDb = this.coreDb;
    const plan = getVaultInjectionPlan(coreDb, input.planId);
    if (
      !plan?.packageSnapshotId ||
      (plan.injectionVisibility !== 'runtime-file' &&
        plan.injectionVisibility !== 'runtime-token' &&
        plan.injectionVisibility !== 'backend-provider')
    )
      throw new OperationError(
        'credential_binding_not_found',
        'Credential binding not found.',
        404
      );
    const db = openAdmittedWorkspaceReadDb(coreDb.dataRoot, input.workspaceId);
    let effectAttempt: ReturnType<typeof requireSchedulerExecutionAttempt> | undefined;
    let quarantinedRefreshAttempt: typeof effectAttempt;
    let effectPackage: AgentEnvironmentPackage | undefined;
    let loginDeliveryKey: string | undefined;
    try {
      const original = requireAgentEnvironmentPackageSnapshot(
        db,
        input.workspaceId,
        plan.packageSnapshotId
      ).snapshot;
      if (
        original.scope.workspaceId !== input.workspaceId ||
        original.scope.threadId !== input.threadId
      )
        throw new OperationError(
          'credential_binding_not_found',
          'Credential binding not found.',
          404
        );
      const matchingDeclarations = original.credentials.declarations.filter(
        (value) =>
          value.vaultGrantId === plan.grantId &&
          ((value.visibility === 'runtime-file' &&
            plan.injectionVisibility === 'runtime-file' &&
            value.targetPath === plan.targetPath) ||
            (value.visibility === 'runtime-token' &&
              plan.injectionVisibility === 'runtime-token') ||
            (value.visibility === 'sandbox-provider' &&
              plan.injectionVisibility === 'backend-provider' &&
              value.provider.credentialKey === plan.targetEnvVarName))
      );
      const declaration = matchingDeclarations[0];
      if (
        !declaration ||
        (declaration.visibility !== 'runtime-file' &&
          declaration.visibility !== 'runtime-token' &&
          declaration.visibility !== 'sandbox-provider') ||
        (declaration.visibility !== 'runtime-file' && matchingDeclarations.length !== 1)
      )
        throw new OperationError(
          'credential_binding_not_found',
          'Credential binding not found.',
          404
        );
      if (input.action === 'revoke' && plan.status === 'revoked') {
        const receipt = input.expectedReceiptId
          ? getVaultInjectionReceipt(coreDb, input.expectedReceiptId)
          : null;
        if (
          receipt?.planId === plan.planId &&
          receipt.grantId === plan.grantId &&
          receipt.agentSessionId === original.scope.agentSessionId &&
          receipt.revocationStatus === 'revoked' &&
          input.policyProof &&
          hasCompletedVaultBindingRevocation(coreDb, {
            workspaceId: input.workspaceId,
            requestId: input.requestId,
            receiptId: receipt.receiptId,
            actor: input.policyProof.proposal.subject.actor,
          })
        )
          return {
            planId: plan.planId,
            receiptId: receipt.receiptId,
            state: 'removed',
            fenceRef: null,
          };
        throw nanoHostCloseoutHeld();
      }
      const candidates = listOpenSchedulerExecutionAttempts(coreDb).filter(
        (attempt) =>
          attempt.agentSessionId === original.scope.agentSessionId &&
          attempt.workspaceId === input.workspaceId &&
          attempt.threadId === input.threadId &&
          attempt.backendId === this.executionBackend.id
      );
      const residentAttempt =
        input.action === 'revoke' && candidates.length === 0
          ? listSchedulerExecutionAttemptsForTurn(coreDb, original.scope)
              .filter(
                (value) =>
                  value.agentSessionId === original.scope.agentSessionId &&
                  value.backendId === this.executionBackend.id &&
                  value.inputRef === original.snapshotId
              )
              .at(-1)
          : candidates.length === 1
            ? candidates[0]
            : undefined;
      if (
        !residentAttempt ||
        (input.action !== 'revoke' && residentAttempt.phase !== 'open') ||
        !residentAttempt.inputRef
      )
        throw new OperationError(
          'credential_binding_not_live',
          'Credential binding has no current live execution.',
          409
        );
      const attempt = residentAttempt;
      const consumer = requireAgentEnvironmentPackageSnapshot(
        db,
        input.workspaceId,
        attempt.inputRef!
      ).snapshot;
      const current = () =>
        assertCurrentWorkerCredentialAuthority(
          coreDb,
          consumer,
          () => this.currentTime(),
          declaration
        );
      if (input.action !== 'revoke') current();
      if (plan.status !== 'active')
        throw new OperationError(
          'credential_binding_not_live',
          'Credential binding is not active.',
          409
        );
      // File material is resolved only inside this effect, after the operation's final allow.
      const resolveMaterial = async (
        grant: ReturnType<typeof current>['grant'],
        reference: ReturnType<typeof current>['reference'],
        receiptId: string
      ) => {
        if (!this.vaultBackend || grant.ownerScope === 'user')
          throw new OperationError(
            'credential_binding_unavailable',
            'Credential grant scope is not supported.',
            409
          );
        const backend = this.vaultBackend();
        assertCredentialBackendMatchesReference(backend, reference);
        return vaultSecretMaterialToString(
          await createVaultUseAuditedBackend({
            backend,
            db: grant.ownerScope === 'workspace' ? db : coreDb,
            ownerScope: grant.ownerScope,
            ...(grant.ownerScope === 'workspace'
              ? { workspaceId: input.workspaceId }
              : { consumerWorkspaceId: input.workspaceId }),
            actor: consumer.scope.triggerActor,
            agentSessionId: consumer.scope.agentSessionId,
            grantId: grant.grantId,
            planId: plan.planId,
            receiptId,
            resolvingPath: 'grant',
            ...(this.now ? { now: this.now } : {}),
          }).resolve({ referenceId: reference.referenceId, version: reference.currentVersion })
        );
      };
      const active = listVaultInjectionReceipts(coreDb).filter(
        (receipt) =>
          receipt.planId === plan.planId &&
          receipt.agentSessionId === original.scope.agentSessionId &&
          receipt.revocationStatus === 'active'
      );
      if (declaration.visibility === 'sandbox-provider') {
        if (input.action === 'replace')
          throw new OperationError(
            'credential_binding_unavailable',
            'Static Provider replacement requires a new explicit placement request.',
            409
          );
        if (input.action === 'deliver') {
          if (
            !input.receiptId ||
            original.snapshotId !== consumer.snapshotId ||
            !this.backend.deliverProviderCredentialBinding ||
            !this.backend.readProviderCredentialBinding
          )
            throw new OperationError(
              'credential_binding_unavailable',
              'Admitted Provider delivery is unavailable.',
              409
            );
          const binding = WorkerProviderCredentialBindingSchema.parse(
            this.backend.readProviderCredentialBinding(
              consumer.snapshotId,
              plan.planId,
              input.receiptId
            )
          );
          const { grant, reference } = current();
          if (
            binding.declarationId !== declaration.id ||
            binding.grantId !== grant.grantId ||
            binding.planId !== plan.planId ||
            binding.receiptId !== input.receiptId ||
            binding.vaultReferenceId !== reference.referenceId ||
            binding.materialVersion !== reference.currentVersion ||
            binding.materialVersion !== input.materialVersion ||
            binding.providerInstanceId !== declaration.provider.instanceId ||
            binding.providerType !== declaration.provider.type ||
            binding.profileId !== declaration.provider.profileId ||
            binding.credentialKey !== declaration.provider.credentialKey
          )
            throw new OperationError(
              'credential_binding_changed',
              'Provider preparation or material generation changed.',
              409
            );
          await recheckAuthority();
          const material = await resolveMaterial(grant, reference, input.receiptId);
          await recheckAuthority();
          if (current().reference.currentVersion !== binding.materialVersion)
            throw new Error('Provider generation changed before delivery.');
          effectAttempt = attempt;
          effectPackage = consumer;
          const proof = await this.backend.deliverProviderCredentialBinding(
            consumer.snapshotId,
            plan.planId,
            input.receiptId,
            material,
            binding.materialVersion,
            () => recheckAuthority()
          );
          await recheckAuthority();
          if (current().reference.currentVersion !== binding.materialVersion)
            throw new Error('Provider generation changed during delivery.');
          const verified = requireWorkerProviderProtection(binding, proof);
          return await getControlStoreWorkerClient().vault(
            coreDb,
            'receipt-create',
            {
              receiptId: binding.receiptId,
              planId: binding.planId,
              grantId: binding.grantId,
              agentSessionId: consumer.scope.agentSessionId,
              backendSummary: workerProviderBackendSummary(verified),
              injectedAt: this.currentTime(),
              expiresAt: grant.expiresAt,
              revocationStatus: 'active',
              workerAuthority: {
                consumer: {
                  snapshotId: consumer.snapshotId,
                  scope: consumer.scope,
                  agent: { agentId: consumer.agent.agentId },
                },
                declarations: [declaration],
                materialVersion: binding.materialVersion,
              },
            },
            recheckAuthority
          );
        }
        if (active.length !== 1 || active[0]!.receiptId !== input.expectedReceiptId)
          throw new OperationError(
            'credential_binding_changed',
            'Provider binding changed; inspect its original receipt.',
            409
          );
        await recheckAuthority();
        await getControlStoreWorkerClient().vault(
          coreDb,
          'binding-revoke-withdraw',
          {
            receiptId: active[0]!.receiptId,
            planId: plan.planId,
            agentSessionId: original.scope.agentSessionId,
            plan,
            coreAuthority: input.coreAuthority,
          },
          recheckAuthority
        );
        await this.revokeCredentialBindings(store, [original.scope.agentSessionId], 'binding');
        await getControlStoreWorkerClient().vault(coreDb, 'binding-revoke-receipts-complete', {
          planId: plan.planId,
          removal: 'proven',
        });
        await getControlStoreWorkerClient().vault(coreDb, 'binding-revoke-plan-complete', {
          planId: plan.planId,
        });
        return {
          planId: plan.planId,
          receiptId: active[0]!.receiptId,
          state: 'removed',
          fenceRef: null,
        };
      }
      if (declaration.visibility === 'runtime-token') {
        // A completed predecessor requires replacement even when both grants are identical.
        // Refresh uses the current Session's exact plan and receipt below.
        if (input.action === 'deliver' && !input.loginRefresh) {
          const previousSessions = new Set(
            store
              .listThreadAgentSessions(input.workspaceId, input.threadId)
              .filter((session) => session.id !== original.scope.agentSessionId)
              .map((session) => session.id)
          );
          for (const receipt of listVaultInjectionReceipts(coreDb)) {
            if (!receipt.agentSessionId || !previousSessions.has(receipt.agentSessionId)) continue;
            const priorPlan = getVaultInjectionPlan(coreDb, receipt.planId);
            if (priorPlan?.injectionVisibility !== 'runtime-token' || !priorPlan.packageSnapshotId)
              continue;
            const prior = requireAgentEnvironmentPackageSnapshot(
              db,
              input.workspaceId,
              priorPlan.packageSnapshotId
            ).snapshot;
            if (
              prior.scope.threadId === input.threadId &&
              prior.credentials.declarations.some(
                (value) =>
                  value.visibility === 'runtime-token' &&
                  value.id === declaration.id &&
                  value.requirementId === declaration.requirementId &&
                  value.vaultGrantId === receipt.grantId
              )
            )
              throw new OperationError(
                'credential_binding_unavailable',
                'Login replacement requires governed replacement activation.',
                409
              );
          }
        }
        const deliverAccess = this.backend.deliverCredentialAccess?.bind(this.backend);
        const refresh = input.loginRefresh;
        const replacement = input.loginReplacement;
        const previousReceiptId = refresh?.previousReceiptId;
        const receiptId =
          previousReceiptId === undefined
            ? `receipt_${original.snapshotId}_${declaration.id}`
            : `receipt_${input.requestId}`;
        if (
          (replacement
            ? input.action !== 'replace' || refresh !== undefined
            : input.action !== 'deliver') ||
          !deliverAccess ||
          !this.vaultBackend ||
          consumer.snapshotId !== original.snapshotId ||
          consumer.schemaVersion !== 1 ||
          consumer.llm.mode !== 'harness' ||
          declaration.consumer !== 'codex-login' ||
          (previousReceiptId === undefined
            ? active.length !== 0
            : active.length !== 1 ||
              active[0]?.receiptId !== previousReceiptId ||
              previousReceiptId === receiptId) ||
          getVaultInjectionReceipt(coreDb, receiptId) ||
          input.receiptId !== receiptId
        )
          throw new OperationError(
            'credential_binding_unavailable',
            'Admitted Login access is unavailable.',
            409
          );
        const deliveryKey = `${coreDb.dataRoot}\0${receiptId}`;
        if (activeLoginDeliveries.has(deliveryKey))
          throw new OperationError(
            'credential_binding_changed',
            'The original Login delivery is still pending.',
            409
          );
        activeLoginDeliveries.add(deliveryKey);
        loginDeliveryKey = deliveryKey;
        const backend = this.vaultBackend();
        const initial = current();
        let expectedReference = initial.reference;
        const expectedVersion = input.materialVersion;
        if (
          expectedVersion !== expectedReference.currentVersion ||
          expectedVersion === Number.MAX_SAFE_INTEGER ||
          !expectedReference.login ||
          initial.grant.ownerScope !== 'workspace'
        )
          throw new OperationError(
            'credential_material_changed',
            'Login material version changed.',
            409
          );
        const family = `${coreDb.dataRoot}\0${expectedReference.referenceId}`;
        let supplyStarted = false;
        let supplyOpen = true;
        let suppliedGeneration: number | undefined;
        const assertMaterialCurrent = (backendVersion: number) => {
          const live = current();
          if (
            this.vaultBackend!() !== backend ||
            !isDeepStrictEqual(live.grant, initial.grant) ||
            !isDeepStrictEqual(live.reference, expectedReference) ||
            (replacement &&
              getVaultInjectionReceipt(coreDb, replacement.previousReceiptId)?.revocationStatus !==
                'active')
          )
            throw new Error('Login authority or generation changed.');
          // A synchronous rotate precedes its separate canonical publication.
          assertCredentialBackendMatchesReference(backend, {
            ...expectedReference,
            currentVersion: backendVersion,
          });
        };
        const check = async (
          backendVersion = expectedReference.currentVersion,
          forSupply = false
        ) => {
          await recheckAuthority();
          if (replacement) {
            requireNanoHostObservation(
              coreDb,
              (sqlite) => {
                const owner = { sqlite };
                const prepared = assertHarnessLoginReplacement(
                  coreDb,
                  db,
                  consumer,
                  replacement,
                  owner
                );
                requireReleasedLoginPredecessor(
                  coreDb,
                  replacement,
                  prepared,
                  consumer,
                  this.currentTime(),
                  owner
                );
              },
              this.readNanoHostEnvironment
            );
            if (!input.policyProof)
              throw new OperationError(
                'credential_binding_unavailable',
                'Login Policy proof is unavailable.',
                409
              );
            PolicyInterception.assertVaultStorageAudience(
              coreDb,
              db,
              consumer,
              input.policyProof.workspaceDocument,
              this.readNanoHostEnvironment
            );
          }
          const live = requireSchedulerExecutionAttempt(coreDb, attempt.attemptId);
          if (
            live.deadline === null ||
            live.deadline !== attempt.deadline ||
            live.deadline <= this.currentTime()
          )
            throw new OperationError(
              'credential_binding_not_live',
              'Login execution allowance is unavailable.',
              409
            );
          if (
            (forSupply && !supplyOpen) ||
            input.signal?.aborted ||
            live.phase !== 'open' ||
            live.backendId !== attempt.backendId ||
            live.inputRef !== consumer.snapshotId ||
            live.agentSessionId !== consumer.scope.agentSessionId ||
            live.workspaceId !== consumer.scope.workspaceId ||
            live.threadId !== consumer.scope.threadId ||
            live.turnId !== consumer.scope.turnId ||
            !isDeepStrictEqual(
              requireAgentEnvironmentPackageSnapshot(db, input.workspaceId, consumer.snapshotId)
                .snapshot,
              consumer
            ) ||
            (previousReceiptId !== undefined &&
              !isDeepStrictEqual(getVaultInjectionReceipt(coreDb, previousReceiptId), active[0]))
          )
            throw new Error('Login authority or generation changed.');
          assertMaterialCurrent(backendVersion);
        };
        const audited = createVaultUseAuditedBackend({
          backend,
          db,
          ownerScope: 'workspace',
          workspaceId: input.workspaceId,
          actor: consumer.scope.triggerActor,
          agentSessionId: consumer.scope.agentSessionId,
          grantId: initial.grant.grantId,
          planId: plan.planId,
          receiptId,
          resolvingPath: 'grant',
          ...(this.now ? { now: this.now } : {}),
        });
        const nativeBinding = (reference: VaultReferenceRecord) => ({
          binding: {
            consumer: {
              snapshotId: consumer.snapshotId,
              scope: consumer.scope,
              agent: { agentId: consumer.agent.agentId },
            },
            declaration,
            materialVersion: reference.currentVersion,
          },
          requester: input.coreAuthority,
          attemptId: attempt.attemptId,
          planId: plan.planId,
          receiptId,
          ...(refresh
            ? { previousReceiptId: refresh.previousReceiptId, refreshContext: refresh.context }
            : {}),
          ...(replacement ? { replacement } : {}),
          reference,
          ...(input.policyProof ? { policyProof: input.policyProof } : {}),
        });
        await check();
        const refreshCancellation = new AbortController();
        const cancelRefresh = () => refreshCancellation.abort();
        if (input.signal?.aborted) cancelRefresh();
        else input.signal?.addEventListener('abort', cancelRefresh, { once: true });
        let supplyTask: ReturnType<Parameters<typeof deliverAccess>[1]> | undefined;
        let proof: Awaited<ReturnType<typeof deliverAccess>>;
        try {
          proof = await deliverAccess(
            {
              workspaceId: consumer.scope.workspaceId,
              threadId: consumer.scope.threadId,
              turnId: consumer.scope.turnId,
              agentSessionId: consumer.scope.agentSessionId,
              packageSnapshotId: consumer.snapshotId,
              attemptId: attempt.attemptId,
              declarationId: declaration.id,
              grantId: initial.grant.grantId,
              referenceId: expectedReference.referenceId,
              planId: plan.planId,
              receiptId,
              expectedMaterialVersion: expectedVersion,
              ...(replacement ? { loginBinding: nativeBinding(expectedReference) } : {}),
              ...(refresh
                ? { previousReceiptId: refresh.previousReceiptId, refreshContext: refresh.context }
                : {}),
              consumer: 'codex-login',
            },
            () => {
              const task = (async () => {
                if (!supplyOpen || supplyStarted) throw new Error('Login supply cannot replay.');
                supplyStarted = true;
                if (activeLoginRefreshes.has(family))
                  throw new OperationError('credential_family_busy', 'Login refresh is busy.', 409);
                activeLoginRefreshes.add(family);
                try {
                  await check(expectedReference.currentVersion, true);
                  // No await separates the final generation read from the first audited resolve.
                  refreshCancellation.signal.throwIfAborted();
                  if (!supplyOpen) throw new Error('Login supply is closed.');
                  assertMaterialCurrent(expectedVersion);
                  const originalMaterial = vaultSecretMaterialToString(
                    await audited.resolve({
                      referenceId: expectedReference.referenceId,
                      version: expectedVersion,
                    })
                  );
                  await check(expectedReference.currentVersion, true);
                  const refreshed = await refreshWorkerCodexLogin(coreDb, {
                    binding: nativeBinding(expectedReference),
                    material: originalMaterial,
                    signal: refreshCancellation.signal,
                    now: () => this.currentTime(),
                    recheck: () => check(expectedReference.currentVersion, true),
                    ...(input.onPermanentLoginRefreshFailure
                      ? {
                          onPermanentFailure: async (witness: object) => {
                            await input.onPermanentLoginRefreshFailure!(witness);
                            // A refresh runs inside the holding Turn. Its existing failure owner
                            // must stop the resident without waiting on this command's own Turn.
                            if (refresh) quarantinedRefreshAttempt = attempt;
                          },
                        }
                      : {}),
                  });
                  await check(expectedReference.currentVersion, true);
                  if (!supplyOpen) throw new Error('Login supply is closed.');
                  const writerReference = getVaultReference(coreDb, expectedReference.referenceId);
                  if (!writerReference) throw new Error('Login reference is unavailable.');
                  assertCoreMayRotateCredentialFamily(writerReference);
                  const rotated = backend.rotate({
                    referenceId: expectedReference.referenceId,
                    material: refreshed.material,
                  });
                  if (rotated.currentVersion !== expectedVersion + 1)
                    throw new Error('Login successor generation is unavailable.');
                  const successor = await getControlStoreWorkerClient().vault(
                    coreDb,
                    'reference-advance',
                    {
                      referenceId: expectedReference.referenceId,
                      currentVersion: rotated.currentVersion,
                      expectedWriterGeneration:
                        vaultCredentialWriterOf(expectedReference).generation,
                      loginBinding: nativeBinding(expectedReference),
                      ...(this.now ? { now: this.now } : {}),
                    },
                    () => check(rotated.currentVersion, true)
                  );
                  if (
                    !isDeepStrictEqual(successor, {
                      ...expectedReference,
                      currentVersion: expectedVersion + 1,
                      updatedAt: successor.updatedAt,
                    })
                  )
                    throw new Error('Login successor metadata changed.');
                  if (!supplyOpen) throw new Error('Login supply is closed.');
                  expectedReference = successor;
                  await recheckAuthority(successor);
                  await check(expectedReference.currentVersion, true);
                  const delivered = vaultSecretMaterialToString(
                    await audited.resolve({
                      referenceId: successor.referenceId,
                      version: successor.currentVersion,
                    })
                  );
                  await check(expectedReference.currentVersion, true);
                  if (delivered !== refreshed.material)
                    throw new Error('Login successor material changed.');
                  if (!supplyOpen) throw new Error('Login supply is closed.');
                  suppliedGeneration = successor.currentVersion;
                  // Only disclosure makes an unproved placement effect possible. A busy
                  // refresh or pre-disclosure refusal does not fence unrelated access use.
                  effectAttempt = attempt;
                  effectPackage = consumer;
                  return {
                    accessToken: refreshed.accessToken,
                    accountId: refreshed.accountId,
                    planType: null,
                    receiptId,
                    materialGeneration: suppliedGeneration,
                  };
                } finally {
                  activeLoginRefreshes.delete(family);
                }
              })();
              supplyTask ??= task;
              // Core joins the task even when the placement drops its returned Promise.
              void task.catch(() => {});
              return task;
            },
            () => check()
          );
        } finally {
          supplyOpen = false;
          cancelRefresh();
          input.signal?.removeEventListener('abort', cancelRefresh);
          await supplyTask?.catch(() => {});
        }
        await check();
        if (
          suppliedGeneration === undefined ||
          !proof ||
          Object.keys(proof).length !== 2 ||
          proof.receiptId !== receiptId ||
          proof.materialGeneration !== suppliedGeneration ||
          getVaultInjectionReceipt(coreDb, receiptId)
        )
          throw new Error('Login completion acknowledgement is unavailable.');
        return await getControlStoreWorkerClient().vault(
          coreDb,
          'receipt-create',
          {
            receiptId,
            planId: plan.planId,
            grantId: initial.grant.grantId,
            agentSessionId: consumer.scope.agentSessionId,
            backendSummary: 'Access-only credential delivery completed.',
            injectedAt: this.currentTime(),
            expiresAt: initial.grant.expiresAt,
            revocationStatus: 'active',
            loginBinding: nativeBinding(expectedReference),
          },
          () => check()
        );
      }
      if (input.action === 'deliver') {
        const receiptId = `receipt_${original.snapshotId}_${declaration.id}`;
        if (
          input.receiptId !== receiptId ||
          original.snapshotId !== consumer.snapshotId ||
          !this.backend.deliverCredentialBinding
        )
          throw new OperationError(
            'credential_binding_unavailable',
            'Admitted credential delivery is unavailable.',
            409
          );
        await recheckAuthority();
        const { grant, reference } = current();
        if (reference.currentVersion !== input.materialVersion)
          throw new OperationError(
            'credential_material_changed',
            'Credential material version changed.',
            409
          );
        const material = await resolveMaterial(grant, reference, receiptId);
        await recheckAuthority();
        if (current().reference.currentVersion !== reference.currentVersion)
          throw new Error('Credential generation changed before delivery.');
        effectAttempt = attempt;
        effectPackage = consumer;
        const proof = await this.backend.deliverCredentialBinding(
          consumer.snapshotId,
          plan.planId,
          receiptId,
          material,
          reference.currentVersion,
          recheckAuthority
        );
        await recheckAuthority();
        const binding = workerCredentialFileBinding({
          declarationId: declaration.id,
          grantId: grant.grantId,
          planId: plan.planId,
          receiptId,
          vaultReferenceId: reference.referenceId,
          materialVersion: reference.currentVersion,
          targetPath: declaration.targetPath,
        });
        if (current().reference.currentVersion !== binding.material.version)
          throw new Error('Credential generation changed during delivery.');
        return requireExecutionCredentialReceipts([binding], [proof])[0]!;
      }
      if (active.length !== 1 || active[0]!.receiptId !== input.expectedReceiptId)
        throw new OperationError(
          'credential_binding_changed',
          'Credential binding changed; inspect its original receipt.',
          409
        );
      const previous = active[0]!;
      if (input.action === 'revoke') {
        if (!this.executionBackend.revokeCredentialBinding)
          throw new OperationError(
            'credential_binding_unavailable',
            'Credential binding revocation is unavailable.',
            503
          );
        await recheckAuthority();
        // Withdraw authority before awaiting physical removal; failure retains the existing stale receipt.
        await getControlStoreWorkerClient().vault(
          coreDb,
          'binding-revoke-withdraw',
          {
            receiptId: previous.receiptId,
            planId: plan.planId,
            agentSessionId: original.scope.agentSessionId,
            plan,
            coreAuthority: input.coreAuthority,
          },
          recheckAuthority
        );
        await this.revokeCredentialBindings(store, [original.scope.agentSessionId], 'binding');
        await getControlStoreWorkerClient().vault(coreDb, 'binding-revoke-receipts-complete', {
          planId: plan.planId,
          removal: 'proven',
        });
        await getControlStoreWorkerClient().vault(coreDb, 'binding-revoke-plan-complete', {
          planId: plan.planId,
        });
        return {
          planId: plan.planId,
          receiptId: previous.receiptId,
          state: 'removed',
          fenceRef: null,
        };
      }
      if (!this.executionBackend.replaceCredentialBinding || !this.vaultBackend)
        throw new OperationError(
          'credential_binding_unavailable',
          'Credential binding replacement is unavailable.',
          503
        );
      await recheckAuthority();
      const { grant, reference } = current();
      if (grant.ownerScope === 'user')
        throw new OperationError(
          'credential_binding_unavailable',
          'Credential grant scope is not supported.',
          409
        );
      if (reference.currentVersion !== input.materialVersion)
        throw new OperationError(
          'credential_material_changed',
          'Credential material version changed.',
          409
        );
      const receiptId = `receipt_${input.requestId}`;
      if (getVaultInjectionReceipt(coreDb, receiptId))
        throw new OperationError(
          'credential_binding_changed',
          'Inspect the original replacement receipt; replacement will not replay.',
          409
        );
      const material = await resolveMaterial(grant, reference, receiptId);
      await recheckAuthority();
      if (
        current().reference.currentVersion !== reference.currentVersion ||
        getVaultInjectionReceipt(coreDb, previous.receiptId)?.revocationStatus !== 'active' ||
        getVaultInjectionPlan(coreDb, plan.planId)?.status !== 'active'
      )
        throw new OperationError(
          'credential_binding_changed',
          'Credential binding changed before replacement.',
          409
        );
      const binding = workerCredentialFileBinding({
        declarationId: declaration.id,
        grantId: grant.grantId,
        planId: plan.planId,
        receiptId,
        vaultReferenceId: reference.referenceId,
        materialVersion: reference.currentVersion,
        targetPath: declaration.targetPath,
      });
      effectAttempt = attempt;
      effectPackage = consumer;
      const proof = await this.executionBackend.replaceCredentialBinding(
        {
          ...schedulerExecutionCorrelation(attempt),
          binding,
          expectedReceiptId: previous.receiptId,
          credentialValue: material,
        },
        recheckAuthority
      );
      await recheckAuthority();
      const [verified] = requireExecutionCredentialReceipts([binding], [proof]);
      if (current().reference.currentVersion !== binding.material.version)
        throw new Error('Credential material generation changed during replacement.');
      await getControlStoreWorkerClient().vault(
        coreDb,
        'binding-replace-complete',
        {
          previousReceiptId: previous.receiptId,
          coreAuthority: input.coreAuthority,
          authority: {
            consumer: {
              snapshotId: consumer.snapshotId,
              scope: consumer.scope,
              agent: { agentId: consumer.agent.agentId },
            },
            declaration,
            materialVersion: binding.material.version,
          },
          receipt: {
            receiptId,
            planId: plan.planId,
            grantId: grant.grantId,
            agentSessionId: consumer.scope.agentSessionId,
            backendSummary: JSON.stringify({ ...verified, replacesReceiptId: previous.receiptId }),
            injectedAt: this.currentTime(),
            expiresAt: grant.expiresAt,
            revocationStatus: 'active',
          },
        },
        recheckAuthority
      );
      return verified!;
    } catch (cause) {
      const secondary: unknown[] = [];
      if (quarantinedRefreshAttempt) {
        try {
          // Fence the exact resident before interrupting. Only the submitted Turn owns its
          // collection and Delete; a second cleanup here would race its journal settlement.
          const member = requireNanoHostObservation(
            coreDb,
            (sqlite) => getWorkerBackendSession({ sqlite }, quarantinedRefreshAttempt!.attemptId),
            this.readNanoHostEnvironment
          );
          if (!member) throw new Error('Quarantined Login has no original resident.');
          await drainNanoHostSandboxAdmission(this.nanoHostHarnessWriter?.() ?? coreDb, {
            sandboxBindingRef: member.sandboxBindingRef,
            originPhysicalEpoch: member.originPhysicalEpoch,
          });
          const closing = await markSchedulerExecutionAttemptClosing(coreDb, {
            attemptId: member.attemptId,
            cause: 'credential-effect-unproved',
            ...(this.now ? { now: this.now } : {}),
          });
          await acceptSchedulerExecutionObservation(
            coreDb,
            await this.executionBackend.cancel(schedulerExecutionCorrelation(closing))
          );
        } catch (error) {
          secondary.push(error);
        }
      } else if (effectAttempt && effectPackage) {
        try {
          await markSchedulerExecutionAttemptClosing(coreDb, {
            attemptId: effectAttempt.attemptId,
            cause: 'credential-effect-unproved',
            ...(this.now ? { now: this.now } : {}),
          });
        } catch (error) {
          secondary.push(error);
        }
        try {
          await this.backend.cleanupSession(this.backend.planSession(effectPackage), {
            failedCloseout: true,
            wholeSandbox: true,
          });
        } catch (error) {
          secondary.push(error);
        }
      }
      const failure = secondary.length
        ? new AggregateError([cause, ...secondary], 'Credential cleanup requires inspection.', {
            cause,
          })
        : cause;
      if (
        cause instanceof OperationError &&
        failure === cause &&
        (plan.injectionVisibility !== 'runtime-token' || !effectAttempt)
      )
        throw cause;
      throw new OperationError(
        'recovery_required',
        'Credential binding requires inspection.',
        409,
        { cause: failure }
      );
    } finally {
      try {
        db.sqlite.close();
      } finally {
        if (loginDeliveryKey) activeLoginDeliveries.delete(loginDeliveryKey);
      }
    }
  }

  /**
   * Contains possibly exposed direct material after Core has already fenced use.
   *
   * @param store Existing AgentSession and Turn owner.
   * @param agentSessionIds Sessions selected from the revoked grants' immutable injection lineage.
   * @param scope A binding command must prove its own removal before publishing a terminal outcome.
   * @param withdrawal Original exposure hints from the grant owner when metadata was fenced.
   * @throws When original exposure or physical removal cannot be proved; revoked facts remain authoritative.
   */
  public async revokeCredentialBindings(
    store: FsStore,
    agentSessionIds: readonly string[],
    scope: 'grant' | 'binding' = 'grant',
    withdrawal?: RuntimeCredentialWithdrawal
  ): Promise<void> {
    if (!this.coreDb) throw new Error('Credential revocation requires Core runtime authority.');
    const coreDb = this.coreDb;
    const selectedSessions = new Set(agentSessionIds);
    const grantIds = withdrawal ? new Set(withdrawal.grantIds) : undefined;
    const open = listOpenSchedulerExecutionAttempts(coreDb).filter(
      (attempt) => attempt.agentSessionId !== null && selectedSessions.has(attempt.agentSessionId)
    );
    const retained = listVaultInjectionReceipts(coreDb).filter(
      (receipt) =>
        receipt.agentSessionId &&
        selectedSessions.has(receipt.agentSessionId) &&
        (!grantIds || grantIds.has(receipt.grantId))
    );
    const uses = withdrawal?.unacknowledged ?? [];
    // A placement-bound revoke needs its removal acknowledgement. A Native writer is required
    // to broaden that obligation to a Sandbox Stop; grant withdrawal always fails closed on it.
    const nativeContainment = scope === 'grant' || !!this.nanoHostHarnessWriter;
    const cleanups = new Map<string, WorkerBackendSessionRecord>();
    const exposureOwners = new Map<string, WorkerBackendSessionRecord>();
    if (nativeContainment)
      requireNanoHostObservation(
        coreDb,
        (sqlite) => {
          const owner = { sqlite };
          const addOriginal = (anchor: WorkerBackendSessionRecord, exposed: boolean) => {
            const attempt = requireSchedulerExecutionAttempt(coreDb, anchor.attemptId);
            if (
              attempt.bindingRef !== anchor.sandboxBindingRef ||
              attempt.inputRef !== anchor.packageSnapshotId ||
              attempt.workspaceId !== anchor.workspaceId ||
              attempt.threadId !== anchor.threadId ||
              attempt.turnId !== anchor.turnId ||
              attempt.agentSessionId !== anchor.agentSessionId
            )
              throw new Error('Credential exposure has contradictory original placement lineage.');
            const creator = readNanoHostCreatorForSession(owner, anchor);
            if (!creator) {
              if (!exposed) return; // No resident has been proved for this in-flight preparation.
              throw new Error('Credential containment requires the original creator placement.');
            }
            exposureOwners.set(anchor.attemptId, anchor);
            cleanups.set(creator.sandboxBindingRef, creator);
          };
          for (const evidence of [...retained, ...uses]) {
            if (
              'exposureEndedAt' in evidence &&
              (evidence.exposureEndedAt !== null ||
                evidence.revocationStatus === 'revoked' ||
                evidence.exposureClass === 'mediated-handle')
            )
              continue;
            const plan = evidence.planId && getVaultInjectionPlan(coreDb, evidence.planId);
            if (!plan || plan.grantId !== evidence.grantId)
              throw new Error('Credential containment requires the original injection plan.');
            if (
              plan.injectionVisibility === 'gateway-only' ||
              plan.backendCapabilityRequirement === 'worker-control'
            )
              continue;
            if (!plan.packageSnapshotId)
              throw new Error('Credential containment requires the original package.');
            const anchor =
              'attemptId' in evidence && evidence.attemptId
                ? getWorkerBackendSession(owner, evidence.attemptId)
                : getWorkerBackendSessionByPackage(owner, plan.packageSnapshotId);
            if (
              !anchor ||
              anchor.packageSnapshotId !== plan.packageSnapshotId ||
              anchor.agentSessionId !== evidence.agentSessionId
            )
              throw new Error('Credential containment requires the original exposed attempt.');
            addOriginal(anchor, true);
          }
          for (const attempt of open) {
            const anchor = getWorkerBackendSession(owner, attempt.attemptId);
            if (anchor) addOriginal(anchor, false);
          }
        },
        this.readNanoHostEnvironment
      );
    if (nativeContainment && !cleanups.size && !open.length && selectedSessions.size)
      throw new Error('Credential containment has no exact original owner.');
    for (const [sandboxBindingRef, anchor] of cleanups)
      await drainNanoHostSandboxAdmission(this.nanoHostHarnessWriter?.() ?? coreDb, {
        sandboxBindingRef,
        originPhysicalEpoch: anchor.originPhysicalEpoch,
      });
    // Census co-residents only after sealing the proved physical target. Bindings never choose a target.
    if (cleanups.size)
      requireNanoHostObservation(
        coreDb,
        (sqlite) => {
          for (const anchor of cleanups.values()) {
            const members = sqlite
              .prepare(`SELECT b.agent_session_id AS agentSessionId,
          b.schema_version AS schemaVersion, h.schema_version AS harnessSchemaVersion
          FROM agent_session_runtime_bindings b
          JOIN harness_instance_records h ON h.harness_instance_id=b.harness_instance_id
          WHERE h.sandbox_runtime_id=?`)
              .all(nanoHostIncarnationIdFromBackendSessionId(anchor.backendSessionId)) as {
              agentSessionId: string;
              schemaVersion: unknown;
              harnessSchemaVersion: unknown;
            }[];
            for (const row of members) {
              readRetainedV1(row, () => row);
              readRetainedV1({ schemaVersion: row.harnessSchemaVersion }, () => row);
              selectedSessions.add(row.agentSessionId);
            }
          }
        },
        this.readNanoHostEnvironment
      );
    // Preparation can expose material before a binding or completion receipt exists. Revoke its
    // exact admitted attempt before cancellation or physical cleanup, not only a currently active native Turn.
    const originals = listOpenSchedulerExecutionAttempts(coreDb).filter(
      (value) => value.agentSessionId !== null && selectedSessions.has(value.agentSessionId)
    );
    if (originals.some(({ attemptId }) => this.credentialRemovalCloseouts.has(attemptId)))
      throw new Error('Credential removal already has an original closeout owner.');
    const closeouts = originals.map((attempt) => {
      const gate = {
        scope,
        collected: Promise.withResolvers<void>(),
        removed: Promise.withResolvers<boolean>(),
      };
      this.credentialRemovalCloseouts.set(attempt.attemptId, gate);
      return { attempt, gate, execution: this.activeTurnExecutions.get(attempt.turnId) };
    });
    try {
      await this.finishCredentialRemoval(
        store,
        selectedSessions,
        cleanups,
        exposureOwners,
        closeouts,
        scope,
        grantIds
      );
    } finally {
      for (const { attempt, gate, execution } of closeouts) {
        gate.removed.resolve(false);
        const retireGate = () => this.credentialRemovalCloseouts.delete(attempt.attemptId);
        if (execution) void execution.then(retireGate, retireGate);
        else retireGate();
      }
    }
  }

  /** Joins the original Turn owners and completes existing removal and Session obligations in order. */
  private async finishCredentialRemoval(
    store: FsStore,
    selectedSessions: ReadonlySet<string>,
    cleanups: ReadonlyMap<string, WorkerBackendSessionRecord>,
    exposureOwners: ReadonlyMap<string, WorkerBackendSessionRecord>,
    closeouts: readonly {
      readonly attempt: ReturnType<typeof requireSchedulerExecutionAttempt>;
      readonly execution: Promise<unknown> | undefined;
      readonly gate: {
        readonly scope: 'grant' | 'binding';
        readonly collected: PromiseWithResolvers<void>;
        readonly removed: PromiseWithResolvers<boolean>;
      };
    }[],
    scope: 'grant' | 'binding',
    grantIds?: ReadonlySet<string>
  ): Promise<void> {
    const coreDb = this.coreDb!;
    const attempts = await Promise.all(
      closeouts.map(async (closeout) => {
        const { attempt } = closeout;
        const closing =
          attempt.phase === 'open'
            ? await markSchedulerExecutionAttemptClosing(coreDb, {
                attemptId: attempt.attemptId,
                cause: 'turn-cancelled',
                ...(this.now ? { now: this.now } : {}),
              })
            : attempt;
        return { ...closeout, closing };
      })
    );
    // Credential removal is a placement-neutral obligation, including an idle resident's closed creator.
    // The existing Vault receipt and scheduler attempt supply its exact identity; neither authorizes work.
    const originalCloseouts = new Map(
      attempts.map(({ attempt }) => [attempt.attemptId, attempt] as const)
    );
    const bindingRevocations = new Map<
      string,
      {
        declarationId: string;
        receiptId: string;
        attemptId: string;
      }
    >();
    for (const receipt of listVaultInjectionReceipts(coreDb)) {
      if (
        !receipt.agentSessionId ||
        !selectedSessions.has(receipt.agentSessionId) ||
        (grantIds && !grantIds.has(receipt.grantId)) ||
        receipt.revocationStatus === 'revoked' ||
        receipt.exposureEndedAt !== null
      )
        continue;
      const plan = getVaultInjectionPlan(coreDb, receipt.planId);
      if (
        !plan?.packageSnapshotId ||
        (plan.injectionVisibility !== 'runtime-file' &&
          plan.injectionVisibility !== 'backend-provider')
      )
        continue;
      const session = store.getAgentSession(receipt.agentSessionId);
      const db = openAdmittedWorkspaceReadDb(coreDb.dataRoot, session.workspaceId);
      try {
        const original = requireAgentEnvironmentPackageSnapshot(
          db,
          session.workspaceId,
          plan.packageSnapshotId
        ).snapshot;
        const declaration = original.credentials.declarations.find(
          (value) =>
            value.vaultGrantId === plan.grantId &&
            ((value.visibility === 'runtime-file' &&
              plan.injectionVisibility === 'runtime-file' &&
              value.targetPath === plan.targetPath) ||
              (value.visibility === 'sandbox-provider' &&
                plan.injectionVisibility === 'backend-provider' &&
                value.provider.credentialKey === plan.targetEnvVarName))
        );
        if (!declaration || original.scope.agentSessionId !== receipt.agentSessionId)
          throw new Error('Credential revocation has contradictory receipt lineage.');
        if (declaration.visibility === 'runtime-file') {
          const { replacesReceiptId: _previous, ...proof } = JSON.parse(receipt.backendSummary);
          const realized = WorkerCredentialReceiptSchema.parse(proof);
          if (
            realized.declarationId !== declaration.id ||
            realized.planId !== plan.planId ||
            realized.receiptId !== receipt.receiptId
          )
            throw new Error('Credential revocation has contradictory receipt lineage.');
        }
        // Exact scope identifies removal, not renewed use. Only Native owners can prove Sandbox Stop.
        const originals =
          scope === 'binding' && !this.nanoHostHarnessWriter
            ? listSchedulerExecutionAttemptsForTurn(coreDb, original.scope)
            : [...exposureOwners.values()].map((entry) =>
                requireSchedulerExecutionAttempt(coreDb, entry.attemptId)
              );
        const matching = originals.filter(
          (entry) =>
            entry.workspaceId === original.scope.workspaceId &&
            entry.threadId === original.scope.threadId &&
            entry.turnId === original.scope.turnId &&
            entry.inputRef === original.snapshotId &&
            entry.agentSessionId === receipt.agentSessionId &&
            entry.bindingRef !== null &&
            (receipt.attemptId === null || entry.attemptId === receipt.attemptId)
        );
        const attempt = matching.length === 1 ? matching[0] : undefined;
        if (!attempt) throw new Error('Credential revocation has no exact placement lineage.');
        if (!originalCloseouts.has(attempt.attemptId))
          originalCloseouts.set(attempt.attemptId, attempt);
        bindingRevocations.set(plan.planId, {
          declarationId: declaration.id,
          receiptId: receipt.receiptId,
          attemptId: attempt.attemptId,
        });
      } finally {
        db.sqlite.close();
      }
    }
    const stopped = await Promise.allSettled([
      ...attempts.map(async ({ attempt, closing, execution }) => {
        if (!execution)
          throw new Error('Credential revocation requires the existing live or recovery owner.');
        // Already-closing work keeps its accepted closeout; no second cancellation or fresh effect.
        if (attempt.phase === 'open' && closing.operationId)
          await acceptSchedulerExecutionObservation(
            coreDb,
            await this.executionBackend.cancel(schedulerExecutionCorrelation(closing))
          );
      }),
      // Grant withdrawal has already revoked every associated route. Keep its original stale
      // projection even if the later, wider Sandbox removal cannot be proved.
      ...(scope === 'grant'
        ? [...selectedSessions].map(async (agentSessionId) => {
            try {
              store.getAgentSession(agentSessionId);
            } catch (error) {
              if (error instanceof StoreRecordNotFoundError) return;
              throw error;
            }
            await store.updateAgentSession(agentSessionId, {
              stale: true,
              updatedAt: this.currentTime(),
            });
          })
        : []),
    ]);
    const stopFailure = stopped.find((result) => result.status === 'rejected');
    if (stopFailure?.status === 'rejected') throw stopFailure.reason;
    // Collect from the original binding before removal can take it away. The live owner
    // keeps its final and waits at publication while Vault obtains the placement result.
    await Promise.all(
      attempts.map(({ execution, gate }) => {
        const finished = execution?.catch(() => undefined);
        return gate.scope === 'binding'
          ? Promise.race([gate.collected.promise, finished])
          : finished;
      })
    );
    for (const [planId, binding] of bindingRevocations) {
      const attempt = requireSchedulerExecutionAttempt(coreDb, binding.attemptId);
      // Only direct material containment can join this original physical cleanup.
      // Absence alone is not a removal result. Binding commands still own their own gate.
      if (
        scope === 'grant' &&
        attempts.some(
          ({ attempt: original, execution }) =>
            original.attemptId === attempt.attemptId && execution
        )
      ) {
        const joined = requireNanoHostObservation(
          coreDb,
          (sqlite) => {
            const native = { sqlite };
            const placement = getWorkerBackendSession(native, attempt.attemptId);
            if (!placement) return 'missing';
            const creator = cleanups.get(placement.sandboxBindingRef);
            const original = readNanoHostCreatorForSession(native, placement);
            // The effect belongs to B. The placement must still resolve to the selected A creator.
            if (!creator || !original || original.attemptId !== creator.attemptId) return 'missing';
            const result = this.readConsumedContainmentDelete(coreDb, placement, original);
            if (result !== 'consumed') return result;
            const resident = sqlite
              .prepare('SELECT 1 FROM sandbox_runtime_records WHERE sandbox_binding_ref=?')
              .get(placement.sandboxBindingRef);
            return resident ? 'unproved' : 'consumed';
          },
          this.readNanoHostEnvironment
        );
        if (joined === 'consumed') continue;
        if (joined === 'unproved')
          throw new Error('Original direct containment Delete is unproved.');
      }
      const owner = exposureOwners.get(binding.attemptId);
      // A closed member cannot remove a live mount by its old route. Contain its exact resident instead.
      if (
        scope === 'grant' &&
        attempt.phase === 'closed' &&
        owner &&
        cleanups.has(owner.sandboxBindingRef)
      )
        continue;
      if (!this.executionBackend.revokeCredentialBinding)
        throw new Error('Placement credential revocation is unavailable.');
      const result = await this.executionBackend.revokeCredentialBinding({
        ...schedulerExecutionCorrelation(attempt),
        declarationId: binding.declarationId,
        planId,
        receiptId: binding.receiptId,
      });
      if (result.state !== 'removed') throw new Error('Placement credential removal is unproved.');
    }
    for (const [sandboxBindingRef, anchor] of cleanups) {
      const resident = () =>
        requireNanoHostObservation(
          coreDb,
          (sqlite) =>
            sqlite
              .prepare(
                'SELECT 1 FROM sandbox_runtime_records WHERE sandbox_binding_ref=? AND origin_physical_epoch=?'
              )
              .get(sandboxBindingRef, anchor.originPhysicalEpoch),
          this.readNanoHostEnvironment
        );
      // An absent projection is not proof. Join the exact original idle or submitted Delete.
      const submittedDelete =
        !resident() &&
        requireNanoHostObservation(
          coreDb,
          (sqlite) => {
            const native = { sqlite };
            const joined = attempts.flatMap(({ attempt }) => {
              const member = getWorkerBackendSession(native, attempt.attemptId);
              return member ? [member] : [];
            });
            return [...exposureOwners.values(), ...joined].some((member) => {
              if (member.sandboxBindingRef !== sandboxBindingRef) return false;
              const original = readNanoHostCreatorForSession(native, member);
              return (
                original?.attemptId === anchor.attemptId &&
                this.readConsumedContainmentDelete(coreDb, member, original) === 'consumed'
              );
            });
          },
          this.readNanoHostEnvironment
        );
      if (!submittedDelete)
        await this.backend.cleanupSession(
          {
            agentSessionId: anchor.agentSessionId,
            backendKind: WorkerGovernanceBackendCapabilitiesSchema.shape.kind.parse(
              anchor.backendKind
            ),
            backendSessionId: anchor.backendSessionId,
            deploymentId: anchor.deploymentId,
            packageSnapshotId: anchor.packageSnapshotId,
            runtimeTargetId: anchor.runtimeTargetId,
            stagingDirectoryRef: anchor.stagingDirectoryRef,
            transientProviderInstanceId: anchor.transientProviderInstanceId,
          },
          { failedCloseout: true, wholeSandbox: true }
        );
      if (resident()) throw new Error('Credential revocation has no exact physical removal proof.');
    }
    if (scope === 'binding') {
      for (const { gate } of attempts) gate.removed.resolve(true);
      await Promise.all(attempts.map(({ execution }) => execution?.catch(() => undefined)));
      for (const attempt of originalCloseouts.values())
        this.assertCredentialRemovalCloseout(store, attempt);
    }
    for (const agentSessionId of selectedSessions) {
      let session: ReturnType<FsStore['getAgentSession']>;
      try {
        session = store.getAgentSession(agentSessionId);
      } catch (error) {
        if (error instanceof StoreRecordNotFoundError) continue;
        throw error;
      }
      if (scope === 'grant' && session.status === 'busy' && session.stale && cleanups.size) {
        const original = attempts.find(({ attempt }) => attempt.agentSessionId === agentSessionId);
        if (original) {
          const attempt = requireSchedulerExecutionAttempt(coreDb, original.attempt.attemptId);
          const turn = store.getTurnById(original.attempt.turnId);
          const stillOwnsTurn =
            attempt.phase === 'closing' &&
            attempt.disposition === 'accepted' &&
            attempt.fenceRef === null &&
            attempt.operationId === original.closing.operationId &&
            attempt.agentSessionId === agentSessionId &&
            turn.status === 'running' &&
            turn.agentSessionId === agentSessionId &&
            turn.threadId === attempt.threadId &&
            workspaceIdForOwner(turn.owner) === attempt.workspaceId;
          if (
            stillOwnsTurn &&
            requireNanoHostObservation(
              coreDb,
              (sqlite) => {
                const native = { sqlite };
                const placement = getWorkerBackendSession(native, attempt.attemptId);
                const anchor = placement && cleanups.get(placement.sandboxBindingRef);
                const original = placement && readNanoHostCreatorForSession(native, placement);
                if (
                  !placement ||
                  !anchor ||
                  placement.workspaceId !== attempt.workspaceId ||
                  placement.threadId !== attempt.threadId ||
                  placement.turnId !== attempt.turnId ||
                  placement.agentSessionId !== agentSessionId ||
                  original?.attemptId !== anchor.attemptId ||
                  hasCoreWorkerFinalIntake(coreDb, attempt.attemptId)
                )
                  return false;
                const final = readWorkerFinalEvidenceOrNull(
                  readNanoHostFinalCloseDecision,
                  coreDb,
                  sqlite,
                  attempt.attemptId,
                  placement
                );
                // Revocation and cleanup are complete. Leave an unproved Session close to its Turn.
                return (
                  final === null ||
                  (final.state === 'absent' &&
                    this.readConsumedContainmentDelete(coreDb, placement, original) === 'consumed')
                );
              },
              this.readNanoHostEnvironment
            )
          ) {
            // Physical containment does not take over the original Turn's Session close.
            continue;
          }
        }
      }
      const close =
        scope === 'binding'
          ? session.status !== 'closed'
          : session.status === 'busy' || session.status === 'idle';
      await store.updateAgentSession(agentSessionId, {
        stale: true,
        ...(close ? { status: 'closed' as const } : {}),
        updatedAt: this.currentTime(),
      });
    }
  }

  /** Reads the exact original Delete for direct material containment; never authorizes a send. */
  private readConsumedContainmentDelete(
    coreDb: CoreDb,
    placement: WorkerBackendSessionRecord,
    creator: NanoHostCreatorSession
  ): 'missing' | 'unproved' | 'consumed' {
    const { attemptId, turnId, workspaceId, sandboxBindingRef } = placement;
    const sandboxId = nanoHostSandboxIdFromBackendSessionId(placement.backendSessionId);
    // B carries the Delete in its own journal, keyed by the incarnation's creator.
    const { requestId } = createNanoHostEffectRequest(
      creator,
      creator.attemptId,
      'sandbox.delete',
      {
        attemptId: creator.attemptId,
        sandboxId,
      }
    );
    const workspace = openAdmittedWorkspaceReadDb(coreDb.dataRoot, workspaceId);
    try {
      return workspace.sqlite
        .transaction(() => {
          const rows = workspace.sqlite
            .prepare(`SELECT e.id AS executionId, s.step_id AS stepId
            FROM control_executions e JOIN control_execution_steps s ON e.id=s.execution_id
            WHERE e.work_id=? AND e.definition_version=?
              AND json_extract(s.control_json,'$.attemptId')=?
              AND json_extract(s.control_json,'$.kind')='inspect-cleanup'
              AND json_extract(s.invocation_json,'$.carriage.operation')='sandbox.delete'
              AND json_extract(s.invocation_json,'$.carriage.requestId')=? LIMIT 2`)
            .all(turnId, WORKSPACE_WORKER_TURN_EXECUTION_DEFINITION, attemptId, requestId) as {
            executionId: string;
            stepId: string;
          }[];
          if (!rows.length) return 'missing';
          if (rows.length !== 1) return 'unproved';
          const { executionId, stepId } = rows[0]!;
          const deletion = readExecutionJournalInvocation(workspace, {
            execution: { owner: { kind: 'workspace', workspaceId }, executionId },
            stepId,
          });
          const result = nanoHostExactDeleteDigest(placement);
          if (
            deletion.state !== 'completed' ||
            deletion.control.kind !== 'inspect-cleanup' ||
            deletion.control.operationId !== requestId ||
            deletion.carriage.bindingRef !== sandboxBindingRef ||
            deletion.control.target?.targetId !== placement.runtimeTargetId ||
            !isDeepStrictEqual(deletion.control.outputRefs, [result])
          )
            return 'unproved';
          const consumed = readExecutionJournalLinkedInspections(workspace, deletion.ref).filter(
            ({ inspection }) =>
              inspection.state === 'completed' &&
              inspection.control.kind === 'consume-receipt' &&
              inspection.control.attemptId === attemptId &&
              inspection.control.operationId === requestId &&
              inspection.control.fingerprint ===
                commandInputHash({ child: deletion.control.fingerprint, result }) &&
              isDeepStrictEqual(inspection.control.inputRefs, [result]) &&
              isDeepStrictEqual(inspection.control.outputRefs, [result])
          );
          return consumed.length === 1 ? 'consumed' : 'unproved';
        })
        .deferred();
    } finally {
      workspace.sqlite.close();
    }
  }

  /** Confirms the original accepted final and the matching committed Turn closeout. */
  private assertCredentialRemovalCloseout(
    store: FsStore,
    original: ReturnType<typeof requireSchedulerExecutionAttempt>
  ): void {
    const coreDb = this.coreDb!;
    const attempt = requireSchedulerExecutionAttempt(coreDb, original.attemptId);
    const final = requireNanoHostObservation(
      coreDb,
      (sqlite) =>
        readWorkerFinalEvidenceOrNull(
          inspectAcceptedNanoHostFinalInDb,
          coreDb,
          sqlite,
          attempt.attemptId
        ),
      this.readNanoHostEnvironment
    );
    if (final?.state !== 'settled') throw nanoHostCloseoutHeld();
    const stopReason = canonicalStopReasonForAcceptedWorkerFinalStatus(
      {
        status: final.terminalData.status,
        stopReason: final.terminalData.stopReason,
        acceptedAt: final.acceptedAt,
      },
      attempt.terminalCause
    );
    const status = turnStatusForCanonicalWorkerStopReason(stopReason);
    const { turn, events } = store.getTurnEventWindow(attempt.turnId);
    const terminals = events.filter((event) => event.data.type === 'turn-completed');
    const terminal = terminals[0]?.data;
    if (
      attempt.phase !== 'closed' ||
      !attempt.fenceRef ||
      (original.terminalCause !== null && attempt.terminalCause !== original.terminalCause) ||
      attempt.outcomeRef !== `turn:${attempt.turnId}:${status}` ||
      workspaceIdForOwner(turn.owner) !== attempt.workspaceId ||
      turn.threadId !== attempt.threadId ||
      turn.agentSessionId !== attempt.agentSessionId ||
      turn.status !== status ||
      terminals.length !== 1 ||
      terminal?.type !== 'turn-completed' ||
      terminal.stopReason !== stopReason ||
      terminal.turn.id !== turn.id ||
      terminal.turn.status !== status
    )
      throw nanoHostCloseoutHeld();
  }

  /** Executes the governed lifecycle while startTurn holds process-local recovery exclusion. */
  private async executeTurn(
    store: FsStore,
    turnId: string,
    input: string,
    context?: TurnStartRuntimeContext
  ): Promise<void> {
    if (!context) {
      throw new Error('Governed worker execution requires exact turn-start runtime context.');
    }
    if (!this.coreDb || !context.attemptId)
      throw new Error('Governed execution requires its exact durable attempt.');
    const executionAttempt = requireSchedulerExecutionAttempt(this.coreDb, context.attemptId);
    if (
      executionAttempt.phase !== 'open' ||
      executionAttempt.turnId !== turnId ||
      !executionAttempt.bindingRef
    )
      throw new Error('Governed execution has no prepared attempt binding.');
    context = { ...context, sandboxBindingRef: executionAttempt.bindingRef };
    const turn = store.getTurnById(turnId);
    const recycle = this.readReleasedSandboxRefusal(store, turn, executionAttempt.attemptId);
    if (
      recycle &&
      (context.agentSessionId !== recycle.agentSessionId ||
        executionAttempt.inputRef !== recycle.packageSnapshotId ||
        !isDeepStrictEqual(context.workerStorageChoice, recycle.workerStorageChoice))
    )
      throw new Error('Successor launch changed its exact preparation.');
    let workerInput = input;
    try {
      const scope = {
        workspaceId: workspaceIdForOwner(turn.owner),
        threadId: turn.threadId,
        turnId: turn.id,
      };
      const admission = requireSchedulerExecutionAttemptAdmissionContext(
        this.coreDb,
        executionAttempt.attemptId
      );
      if (
        admission.workspaceId !== scope.workspaceId ||
        admission.threadId !== scope.threadId ||
        admission.turnId !== scope.turnId ||
        (admission.status !== 'queued' && admission.status !== 'admitted')
      )
        throw new Error('Original Worker admission is unavailable.');
      const members =
        admission.inputRef.inputId === scope.turnId
          ? readFrozenSchedulerInput(this.coreDb.dataRoot, scope, admission.inputRef)
          : readFrozenSchedulerInputForTurn(this.coreDb.dataRoot, scope);
      if (!members) throw new Error('Original Pending delivery is incomplete.');
      if (members.length > 0)
        workerInput = JSON.stringify({
          triggerInput: input,
          pendingOutcomes: members.map(({ text }) => JSON.parse(text)),
        });
    } catch {
      // Preserve the original attempt for recovery before preparing or contacting a Worker.
      throw new WorkerInputRecoveryRequiredError();
    }
    const requestId = context.requestId ?? null;
    let agentSessionId: string | null = context.agentSessionId ?? null;
    let workspaceDb: WorkspaceDb | null = null;
    let backendCapabilities: WorkerGovernanceBackendCapabilities | null = null;
    let backendLifecycle: WorkerTurnBackendLifecycle | null = null;
    let backendCleanupRequired = false;
    let materializationPublished = false;
    let existingAgentSession: ReturnType<FsStore['getAgentSession']> | undefined;
    let journalAdmitted = false;
    let closeoutAt: string | null = null;
    let environmentPackage: AgentEnvironmentPackage | null = null;
    let preparedWorkerContext: PreparedWorkerTurnContext | null = null;
    let workerFinalStatus: AcceptedWorkerFinalStatus | null = null;
    let submissionInvoked = false;
    let primaryFailed = false;
    let primaryError: unknown;
    let cleanupFailureIndex = -1;
    const errors: unknown[] = [];
    const finalIntake = this.coreDb
      ? { coreDb: this.coreDb, attemptId: executionAttempt.attemptId }
      : undefined;

    try {
      if (!context.agentSetup) {
        throw new Error('Governed worker execution requires one resolved agent setup.');
      }
      if (!turn.agentId) {
        throw new Error(`Worker turn has no assigned agent: ${turn.id}`);
      }
      const manifest = context.agentSetup.manifest;
      if (turn.agentId !== manifest.id) {
        throw new Error(
          `Worker turn agent ${turn.agentId} does not match resolved agent setup ${manifest.id}.`
        );
      }
      const resolvedAgentSessionId = agentSessionId ?? this.createAgentSessionId();
      agentSessionId = resolvedAgentSessionId;
      const captureCoverage = this.requireTurnCaptureCoverage(turn);
      const launchPreparation: PrepareAgentSessionForTurnInput = {
        ...(context.harnessLoginSelection
          ? { harnessLoginSelection: context.harnessLoginSelection }
          : {}),
        agentSetup: context.agentSetup,
        ...(recycle ? { attemptId: executionAttempt.attemptId } : {}),
        freshAgentSessionId: resolvedAgentSessionId,
        requestId,
        turn,
        turnInput: input,
        ...(context.workerStorageChoice
          ? { workerStorageChoice: context.workerStorageChoice }
          : {}),
        workspaceCwd: workerVisibleWorkspaceCwd(context, { kind: 'openshell' }),
        workspaceRoots: context.workspaceRoots,
        ...(context.workspaceDataSourceCatalog
          ? { workspaceDataSourceCatalog: context.workspaceDataSourceCatalog }
          : {}),
        ...(context.workspaceMcpServerCatalog
          ? { workspaceMcpServerCatalog: context.workspaceMcpServerCatalog }
          : {}),
        ...(context.workspaceSourceRefs
          ? { workspaceSourceRefs: context.workspaceSourceRefs }
          : {}),
      };
      // This inexpensive recheck is a snapshot; materialize owns the final capacity decision.
      // Publication precedes every incoming reservation or effect.
      await this.requireMaterializationCapacity(resolvedAgentSessionId, launchPreparation);
      const launchEnvironmentPackage = this.previewAgentEnvironmentPackage(
        resolvedAgentSessionId,
        launchPreparation
      );
      const launchCompatibilityKey =
        agentSessionCompatibilityKeyFromPackage(launchEnvironmentPackage);
      if (
        context.sessionCompatibilityKey &&
        context.sessionCompatibilityKey !== launchCompatibilityKey
      ) {
        throw new TurnStartValidationError(
          'recovery_required',
          'The execution attempt SessionCompatibilityKey does not match launch metadata.',
          409
        );
      }
      workspaceDb = this.openWorkspaceDb(workspaceIdForOwner(turn.owner));
      const checkpoint = workspaceDb
        ? getWorkerCheckpoint(workspaceDb, workspaceIdForOwner(turn.owner), turn.threadId, turn.id)
        : null;
      // Delivery cause owns initiating-request identity; carried outcomes do not replace it.
      const outcomeInitiated = workspaceDb
        ? listThreadPendingRequests(
            workspaceDb.sqlite,
            workspaceIdForOwner(turn.owner),
            turn.threadId
          ).some(
            (record) => record.deliveryTurnId === turn.id && record.deliveryCause === 'outcome'
          )
        : false;
      const contextRequest = outcomeInitiated ? workerInput : input;
      if (checkpoint && !context.sandboxBindingRef) {
        throw new TurnStartValidationError(
          'recovery_required',
          'Worker Context Package scheduler binding is unavailable.',
          409
        );
      }
      if (workspaceDb && (checkpoint || outcomeInitiated) && context.sandboxBindingRef) {
        if (!this.fileAdmission) {
          throw new TurnStartValidationError(
            'source_unavailable',
            'Worker Context Package storage admission is unavailable.',
            503
          );
        }
        preparedWorkerContext = await withLifecycleStageTelemetry(
          {
            stage: 'preparation',
            workerKind: context.agentSetup.manifest.runtime.kind,
            agentSessionId: resolvedAgentSessionId,
            turnId: turn.id,
            threadId: turn.threadId,
            workspaceId: workspaceIdForOwner(turn.owner),
          },
          () =>
            prepareWorkerTurnContextPackage(
              this.coreDb!,
              workspaceDb!,
              store,
              checkpoint,
              {
                agentSessionId: resolvedAgentSessionId,
                requestId,
                threadId: turn.threadId,
                turnId: turn.id,
                workerRequest: contextRequest,
                workspaceId: workspaceIdForOwner(turn.owner),
              },
              this.fileAdmission!
            )
        );
      }
      if (preparedWorkerContext && !turn.startedAt) {
        throw new TurnStartValidationError(
          'recovery_required',
          'Worker Context Package requires one accepted Turn timestamp.',
          409
        );
      }
      const timestamp = preparedWorkerContext ? turn.startedAt! : this.currentTime();
      // Backend support is admitted from secret-free metadata before any Vault material leaves.
      const packageDiagnostics = await withLifecycleStageTelemetry(
        {
          ...launchEnvironmentPackage.scope,
          packageSnapshotId: launchEnvironmentPackage.snapshotId,
          workerKind: launchEnvironmentPackage.agent.runtimeKind,
          stage: 'validation',
        },
        () => this.backend.validatePackage(launchEnvironmentPackage),
        (diagnostics) => (diagnostics.length === 0 ? 'success' : 'rejected')
      );
      if (packageDiagnostics.length > 0) {
        agentSessionId = null;
        throw new DeterministicAgentPreparationError(
          packageDiagnostics.map((diagnostic) => diagnostic.message).join(' ')
        );
      }
      const providerCredentials: unknown[] = [];
      const runtimeEnvCredentials: ResolvedAgentEnvironmentRuntimeEnvCredential[] = [];
      const runtimeFileCredentials: ResolvedAgentEnvironmentRuntimeFileCredential[] = [];
      const credentialReceipts: CreateVaultInjectionReceiptInput[] = [];
      this.recheckPreparedLogin(launchPreparation, resolvedAgentSessionId);
      const resolvedEnvironmentPackage = await resolveAgentEnvironmentPackage({
        captureCoverage,
        ...(this.readRuntimeConfig ? { readRuntimeConfig: this.readRuntimeConfig } : {}),
        agentSetup: context.agentSetup,
        supportedRequiredFeatures: readSupportedAgentSetupFeatures(this.executionBackend),
        agentSessionId: resolvedAgentSessionId,
        ...(recycle ? { packageSnapshotId: recycle.packageSnapshotId } : {}),
        backend: { kind: 'openshell' },
        ...(preparedWorkerContext
          ? {
              createdAt: timestamp,
              preparedContextPackage: preparedWorkerContext.preparedContextPackage,
            }
          : {}),
        ...(this.coreDb ? { coreDb: this.coreDb } : {}),
        ...(this.readNanoHostEnvironment
          ? { readNanoHostEnvironment: this.readNanoHostEnvironment }
          : {}),
        ...(this.now ? { now: this.now } : {}),
        providerCredentialSink: (credential) => providerCredentials.push(credential),
        credentialReceiptSink: (receipt) => credentialReceipts.push(receipt),
        requestId,
        runtimeEnvCredentialSink: (credential) => runtimeEnvCredentials.push(credential),
        runtimeFileCredentialSink: (credential) => runtimeFileCredentials.push(credential),
        turn,
        // The retained request stays exact; only native model input adds package navigation.
        turnInput: preparedWorkerContext?.packageFiles.fileInventory.some(
          (file) => file.path === 'knowledge-overview.md'
        )
          ? workerInputWithKnowledgeOverview(workerInput, resolvedAgentSessionId)
          : workerInput,
        triggerActor: context.triggerActor,
        ...(this.vaultBackend ? { vaultBackend: this.vaultBackend } : {}),
        ...(context.workspaceDataSourceCatalog
          ? { workspaceDataSourceCatalog: context.workspaceDataSourceCatalog }
          : {}),
        ...(context.workspaceMcpServerCatalog
          ? { workspaceMcpServerCatalog: context.workspaceMcpServerCatalog }
          : {}),
        workspaceCwd: workerVisibleWorkspaceCwd(context, { kind: 'openshell' }),
        workerStorageWorkSlotRef: requirePackageWorkerStorageWorkSlotRef(launchEnvironmentPackage),
        workspaceRoots: context.workspaceRoots,
        ...(context.workspaceSourceRefs
          ? { workspaceSourceRefs: context.workspaceSourceRefs }
          : {}),
      });
      this.recheckPreparedLogin(launchPreparation, resolvedAgentSessionId);
      environmentPackage = preparedWorkerContext
        ? {
            ...resolvedEnvironmentPackage,
            scope: {
              ...resolvedEnvironmentPackage.scope,
              itemId: deriveEntityId('it', ['task-user', turnId]),
            },
          }
        : resolvedEnvironmentPackage;
      const workerLineage = {
        workspaceId: environmentPackage.scope.workspaceId,
        threadId: environmentPackage.scope.threadId,
        turnId: environmentPackage.scope.turnId,
        agentSessionId: environmentPackage.scope.agentSessionId,
        packageSnapshotId: environmentPackage.snapshotId,
        triggerActor: environmentPackage.scope.triggerActor,
      };
      const sessionWorkspace = (
        environmentPackage.extensions.openkit as {
          sessionWorkspace: SessionWorkspaceMaterializationPlan;
        }
      ).sessionWorkspace;
      if (
        context.sessionCompatibilityKey &&
        sessionWorkspace.compatibilityKey.digest !== launchCompatibilityKey
      ) {
        throw new TurnStartValidationError(
          'recovery_required',
          'The final Agent Environment Package changed the prepared compatibility key.',
          409
        );
      }
      const threadAgentSessions = store.listThreadAgentSessions(
        workspaceIdForOwner(turn.owner),
        turn.threadId
      );
      try {
        existingAgentSession = store.getAgentSession(resolvedAgentSessionId);
      } catch {
        existingAgentSession = undefined;
      }
      const conflictingCurrentAgentSession = threadAgentSessions.find(
        (candidate) =>
          candidate.id !== resolvedAgentSessionId && isCurrentAgentSessionStatus(candidate.status)
      );
      if (conflictingCurrentAgentSession) {
        agentSessionId = null;
        throw new TurnStartValidationError(
          'recovery_required',
          'The Thread already has another current AgentSession.',
          409
        );
      }
      if (
        existingAgentSession &&
        (existingAgentSession.workspaceId !== workspaceIdForOwner(turn.owner) ||
          existingAgentSession.threadId !== turn.threadId ||
          existingAgentSession.agentId !== manifest.id ||
          (!recycle && existingAgentSession.status !== 'idle') ||
          existingAgentSession.stale ||
          (!recycle &&
            existingAgentSession.sessionCompatibilityKey !==
              sessionWorkspace.compatibilityKey.digest) ||
          existingAgentSession.policySnapshotId !== WORKER_TURN_LAUNCH_POLICY_SNAPSHOT_ID)
      ) {
        agentSessionId = null;
        throw new TurnStartValidationError(
          'recovery_required',
          'The selected AgentSession is not reusable for this Turn.',
          409
        );
      }
      if (
        existingAgentSession &&
        !AgentSessionRetainedStorageSchema.safeParse(existingAgentSession.retainedStorage).success
      ) {
        agentSessionId = null;
        throw new TurnStartValidationError(
          'recovery_required',
          'The selected native AgentSession has no proven retained-storage attachment.',
          409
        );
      }
      let nativeResume: WorkerGovernanceNativeResume | null;
      try {
        const source =
          recycle && existingAgentSession?.nativeHandleDigest
            ? existingAgentSession
            : selectThreadNativeResumeSource(
                threadAgentSessions,
                resolvedAgentSessionId,
                {
                  agentId: manifest.id,
                  runtimeKind: manifest.runtime.kind,
                  adapter: manifest.runtime.adapter,
                },
                workspaceDb
              );
        nativeResume = source ? { digest: source.nativeHandleDigest!, locator: source.id } : null;
      } catch (error) {
        agentSessionId = null;
        throw error;
      }
      backendCapabilities = await this.backend.describeCapabilities();
      const backendKind = toWorkspaceSynchronizationBackendKind(backendCapabilities.kind);
      let inputSnapshots = workspaceDb
        ? buildWorkspaceInputSnapshots({
            backendCapabilities: backendCapabilities.capabilities,
            backendKind,
            createdAt: preparedWorkerContext ? timestamp : this.currentTime(),
            environmentPackage,
          })
        : [];
      backendLifecycle = {
        identity: this.backend.planSession(environmentPackage),
        physicalCleanedAt: null,
        session: null,
        workspaceHandoffState: 'pending',
      };
      if (
        this.coreDb &&
        !currentWorkerLineageWorkspaceAuthority(this.coreDb, workerLineage, 'runtime.launch', true)
      ) {
        throw new TurnStartValidationError(
          'workspace_access_denied',
          'Workspace access denied.',
          403
        );
      }
      const launchPackage = environmentPackage;
      const launchContext = context;
      const launchCapabilities = backendCapabilities;
      const launchLifecycle = backendLifecycle;
      /** Publishes the execution binding only after the backend's final no-effect capacity guards. */
      const publishMaterialization = async (identity?: WorkerGovernanceBackendSessionIdentity) => {
        preparedWorkerContext?.assertCurrentKnowledgeOverview();
        if (materializationPublished)
          throw new Error('Worker materialization publication may occur only once.');
        if (identity) launchLifecycle.identity = identity;
        materializationPublished = true;
        // Recovery must have the exact initiating Item before its checkpoint names a Session.
        const userItem = recycle
          ? null
          : await store.createItem({
              actor: outcomeInitiated
                ? pendingRequestSystemActor(responsibleUserIdForActor(launchContext.triggerActor))
                : launchContext.triggerActor,
              completedAt: timestamp,
              createdAt: timestamp,
              id: deriveEntityId('it', ['task-user', turnId]),
              status: 'completed',
              text: contextRequest,
              threadId: turn.threadId,
              turnId,
              type: 'user-message',
              owner: { kind: 'workspace', workspaceId: workspaceIdForOwner(turn.owner) },
            });
        // Durable package bytes must precede every Session or journal reference to this snapshot.
        this.recheckPreparedLogin(launchPreparation, resolvedAgentSessionId);
        if (this.coreDb && launchContext.attemptId && this.readNanoHostEnvironment) {
          assertLaunchPackageMatchesRetirementSelection(
            this.coreDb,
            launchContext.attemptId,
            launchPackage,
            launchContext.workerStorageChoice ?? null,
            launchContext.harnessLoginSelection?.threadLogin?.referenceId ?? null
          );
        }
        if (workspaceDb) {
          recordAgentEnvironmentPackageSnapshot(workspaceDb, {
            createdAt: preparedWorkerContext ? timestamp : this.currentTime(),
            environmentPackage: launchPackage,
          });
        }
        if (workspaceDb)
          await bindWorkerCheckpointToPreparedSession({
            coreDb: this.coreDb!,
            workspaceDb,
            store,
            workspaceId: workspaceIdForOwner(turn.owner),
            threadId: turn.threadId,
            turnId: turn.id,
            requestId,
            agentSessionId: resolvedAgentSessionId,
            attemptId: launchContext.attemptId!,
          });
        const agentSession = existingAgentSession
          ? await store.updateAgentSession(existingAgentSession.id, {
              configVersion: turn.configVersion,
              environmentPackageSnapshotId: launchPackage.snapshotId,
              message: null,
              status: 'initializing',
              updatedAt: timestamp,
            })
          : await store.createAgentSession({
              agentId: manifest.id,
              configVersion: turn.configVersion,
              createdAt: timestamp,
              environmentPackageSnapshotId: launchPackage.snapshotId,
              id: resolvedAgentSessionId,
              message: null,
              policySnapshotId: WORKER_TURN_LAUNCH_POLICY_SNAPSHOT_ID,
              sessionCompatibilityKey: sessionWorkspace.compatibilityKey.digest,
              status: 'created',
              threadId: turn.threadId,
              updatedAt: timestamp,
              workspaceId: workspaceIdForOwner(turn.owner),
              workspaceRoots: launchContext.workspaceRoots,
            });
        if (!workspaceDb) throw new Error('Worker journal admission requires its Workspace owner.');
        if (recycle) {
          await endWorkerTurnJournalRelease(
            store,
            workspaceDb,
            turnId,
            recycle.predecessor.fenceRef!,
            { attemptId: recycle.predecessor.attemptId, keepOpen: true }
          );
        }
        const journalIntents = prepareWorkerTurnJournalIntents(
          workspaceDb,
          launchPackage,
          executionAttempt,
          {
            backendKind: launchLifecycle.identity.backendKind,
            targetId: launchLifecycle.identity.runtimeTargetId,
            allocationRef: executionAttempt.bindingRef,
          },
          recycle?.predecessor
        );
        await store.updateTurn(
          turnId,
          {
            agentProfileId: launchPackage.agent.profileId,
            agentSessionId: agentSession.id,
          },
          { journalIntents }
        );
        journalAdmitted = true;

        if (userItem) {
          await this.emitTurnStarted(store, launchPackage, requestId);
          await this.emitItemCreatedAndCompleted(store, launchPackage, requestId, userItem);
        }
        await this.emitAgentSession(store, launchPackage, requestId, agentSession);

        if (this.coreDb && launchContext.sandboxBindingRef) {
          launchLifecycle.session = await recordWorkerBackendSessionMaterializing(this.coreDb, {
            backendLineage: workerBackendLineageFromRuntimeImage(
              launchPackage.runtime.image,
              launchPackage.runtime.environment?.imageDigest
            ),
            backendVersion: launchCapabilities.version ?? null,
            identity: launchLifecycle.identity,
            lineage: {
              threadId: launchPackage.scope.threadId,
              turnId: launchPackage.scope.turnId,
              workspaceId: launchPackage.scope.workspaceId,
            },
            ...(this.now ? { now: this.now } : {}),
            sandboxBindingRef: launchContext.sandboxBindingRef,
          });
        }
        backendCleanupRequired = true;
      };
      const materialization = await withLifecycleStageTelemetry(
        {
          ...environmentPackage.scope,
          packageSnapshotId: environmentPackage.snapshotId,
          workerKind: environmentPackage.agent.runtimeKind,
          stage: 'materialization',
        },
        () =>
          this.backend.materialize(environmentPackage!, {
            beforeMaterialization: publishMaterialization,
            ...(preparedWorkerContext?.packageFiles.sourceFileInputs
              ? { contextPackageSources: preparedWorkerContext.packageFiles.sourceFileInputs }
              : {}),
            ...(this.coreDb?.dataRoot ? { dataRoot: this.coreDb.dataRoot } : {}),
            providerCredentials,
            runtimeEnvCredentials,
            runtimeFileCredentials,
            ...(context.sandboxBindingRef ? { sandboxBindingRef: context.sandboxBindingRef } : {}),
            ...(context.workerStorageChoice
              ? { workerStorageChoice: context.workerStorageChoice }
              : {}),
            nativeResume,
            ...(context.harnessLoginSelection
              ? { harnessLoginSelection: context.harnessLoginSelection }
              : {}),
            workspaceRoots: preparedWorkerContext
              ? [
                  ...context.workspaceRoots,
                  preparedWorkerContext.preparedContextPackage.workspaceRoot,
                ]
              : context.workspaceRoots,
          })
      ).catch(async (error) => {
        if (journalAdmitted)
          await endWorkerTurnMaterialization(
            store,
            workspaceDb!,
            turnId,
            'unknown',
            [],
            executionAttempt.attemptId
          );
        throw error;
      });
      if (!materializationPublished)
        throw new Error('Backend materialization omitted its pre-effect publication boundary.');
      await endWorkerTurnMaterialization(
        store,
        workspaceDb!,
        turnId,
        'completed',
        materialization.sandbox ? [materialization.sandbox.name] : [],
        executionAttempt.attemptId
      );
      if (recycle && !materialization.retainedStorage)
        throw new TurnStartValidationError(
          'recovery_required',
          'Successor materialization has no admitted retained Volume.',
          409
        );
      if (materialization.retainedStorage) {
        const retainedStorage = AgentSessionRetainedStorageSchema.parse(
          materialization.retainedStorage
        );
        if (retainedStorage.attachmentGeneration === undefined)
          throw new TurnStartValidationError(
            'recovery_required',
            'Materialization has no original retained-storage attachment generation.',
            409
          );
        const sourceStorage = recycle
          ? existingAgentSession!.retainedStorage
          : nativeResume
            ? store.getAgentSession(nativeResume.locator).retainedStorage
            : null;
        // A successor preserves the association and slot, but receives its own admitted generation.
        if (
          sourceStorage &&
          (sourceStorage.storageRef !== retainedStorage.storageRef ||
            sourceStorage.workSlotRef !== retainedStorage.workSlotRef)
        ) {
          throw new TurnStartValidationError(
            'recovery_required',
            recycle
              ? 'The successor did not attach the original Volume and work slot.'
              : 'The admitted storage differs from the native resume attachment.',
            409
          );
        }
        if (!recycle)
          await store.updateAgentSession(agentSessionId, {
            // Materialization must not backfill an older immutable fact from current binding state.
            retainedStorage:
              existingAgentSession?.retainedStorage &&
              existingAgentSession.retainedStorage.attachmentGeneration === undefined
                ? {
                    storageRef: retainedStorage.storageRef,
                    workSlotRef: retainedStorage.workSlotRef,
                  }
                : {
                    ...retainedStorage,
                    attachmentGeneration: retainedStorage.attachmentGeneration,
                  },
            updatedAt: this.currentTime(),
          });
      }
      await this.bindNativeHandleRecorder(store, environmentPackage);
      if (backendLifecycle.session) {
        backendLifecycle.session = await transitionWorkerBackendSessionState(this.coreDb!, {
          fromState: 'materializing',
          attemptId: backendLifecycle.session.attemptId,
          ...(this.now ? { now: this.now } : {}),
          toState: 'materialized',
        });
      }

      if (materialization.workspaceBaseCommits) {
        inputSnapshots = inputSnapshots.map((snapshot) => {
          const commit = materialization.workspaceBaseCommits?.[snapshot.resourceId];
          return commit ? { ...snapshot, base: { ...snapshot.base, commit } } : snapshot;
        });
      }
      const builtMaterializationRecords = workspaceDb
        ? buildWorkspaceMaterializationRecords({
            createdAt: preparedWorkerContext ? timestamp : this.currentTime(),
            inputSnapshots,
            materialization: { ...materialization, backendKind },
          })
        : [];
      let handoff = { inputSnapshots, materializationRecords: builtMaterializationRecords };
      if (workspaceDb) {
        handoff = await recordWorkspaceBackendHandoff(
          workspaceDb,
          inputSnapshots,
          builtMaterializationRecords
        );
      }
      const materializationRecords = handoff.materializationRecords;
      backendLifecycle.workspaceHandoffState = workspaceDb ? 'complete' : 'pending';
      if (backendLifecycle.session) {
        backendLifecycle.session = await markWorkerBackendWorkspaceHandoffComplete(this.coreDb!, {
          attemptId: backendLifecycle.session.attemptId,
          ...(this.now ? { now: this.now } : {}),
        });
        backendLifecycle.workspaceHandoffState = backendLifecycle.session.workspaceHandoffState;
      }

      if (preparedWorkerContext) {
        if (!this.coreDb || !workspaceDb || !backendLifecycle.session) {
          throw new TurnStartValidationError(
            'recovery_required',
            'Worker Context Package authority is unavailable after backend handoff.',
            409
          );
        }
        await acceptPreparedWorkerTurnContextPackage({
          coreDb: this.coreDb,
          environmentPackage,
          preparedContext: preparedWorkerContext,
          store,
          workspaceDb,
        });
      }

      const busySession = await store.updateAgentSession(resolvedAgentSessionId, {
        message: null,
        status: 'busy',
        updatedAt: this.currentTime(),
      });
      await this.emitAgentSession(store, environmentPackage, requestId, busySession);

      const completionLeaseId = this.awaitWorkerCompletion
        ? backendLifecycle.session?.attemptId
        : null;
      if (this.awaitWorkerCompletion && !completionLeaseId) {
        throw new Error('Detached worker completion requires a durable execution attempt.');
      }
      if (
        this.coreDb &&
        !currentWorkerLineageWorkspaceAuthority(this.coreDb, workerLineage, 'runtime.launch', true)
      ) {
        throw new TurnStartValidationError(
          'workspace_access_denied',
          'Workspace access denied.',
          403
        );
      }
      assertCurrentWorkerCredentialAuthority(this.coreDb!, environmentPackage, () =>
        this.currentTime()
      );
      if (!workspaceDb) throw new Error('Worker launch requires its admitted Workspace owner.');
      const deliveryPackage = environmentPackage;
      const deliverPreparedBindings = async (
        credentials: readonly { planId: string; receiptId: string; materialVersion: number }[]
      ) => {
        if ((!recycle && existingAgentSession) || credentials.length === 0) return;
        const policyInterception = this.policyInterception?.();
        const dependencies = {
          coreDb: this.coreDb!,
          store,
          turnExecutor: this,
          ...(this.goalTaskPolicy ? { goalTaskPolicy: this.goalTaskPolicy } : {}),
          ...(policyInterception ? { policyInterception } : {}),
          ...(this.readRuntimeConfig
            ? { readRuntimePolicy: () => this.readRuntimeConfig!().openKitConfig.policy?.mediation }
            : {}),
          repositoryWorkspaceDb: (workspaceId: string) =>
            openAdmittedWorkspaceReadDb(this.coreDb!.dataRoot, workspaceId),
        };
        const invoke = createOperationEngine(
          createVaultOperationImplementations(dependencies),
          dependencies
        );
        for (const credential of credentials) {
          const operationRequestId = randomUUID();
          await invoke(
            'vault.binding-deliver',
            {
              workspaceId: deliveryPackage.scope.workspaceId,
              bindingThreadId: deliveryPackage.scope.threadId,
              planId: credential.planId,
              receiptId: credential.receiptId,
              materialVersion: credential.materialVersion,
              requestId: operationRequestId,
            },
            {
              kind: 'worker',
              actor: deliveryPackage.scope.triggerActor,
              lineage: {
                ...deliveryPackage.scope,
                packageSnapshotId: deliveryPackage.snapshotId,
              },
              requestId: operationRequestId,
              bindings: {
                workspaceId: deliveryPackage.scope.workspaceId,
                requestId: operationRequestId,
              },
            }
          );
        }
      };
      await deliverPreparedBindings(
        requireWorkerProviderBindings(environmentPackage, providerCredentials, (profileId) =>
          readConfiguredWorkerProviderAccessShape(
            this.readRuntimeConfig?.().gatewayConfig,
            profileId
          )
        )
      );
      const deliverRuntimeFiles =
        (recycle || !existingAgentSession) && runtimeFileCredentials.length > 0
          ? () => deliverPreparedBindings(runtimeFileCredentials)
          : undefined;
      await (deliverRuntimeFiles
        ? this.backend.prepareLaunch(materialization, workspaceDb, deliverRuntimeFiles)
        : this.backend.prepareLaunch(materialization, workspaceDb));
      assertCurrentWorkerCredentialAuthority(this.coreDb!, environmentPackage, () =>
        this.currentTime()
      );
      preparedWorkerContext?.assertCurrentKnowledgeOverview();
      const native =
        this.readNanoHostEnvironment || this.admitNanoHostSubmission
          ? { admit: this.admitNanoHostSubmission }
          : undefined;
      let observation: Awaited<
        ReturnType<import('./execution-backend.js').ExecutionBackend['submit']>
      >;
      const submissionWorkspaceId = workspaceDb.workspaceId;
      try {
        try {
          observation = await withPreparedWorkerSubmission(
            {
              coreDb: this.coreDb!,
              attemptId: executionAttempt.attemptId,
              bindingRef: executionAttempt.bindingRef,
              inputRef: environmentPackage.snapshotId,
              now: this.now,
              native,
            },
            async (submission) => {
              if (launchLifecycle.session && !native)
                launchLifecycle.session = await markWorkerBackendSessionLaunching(this.coreDb!, {
                  attemptId: launchLifecycle.session.attemptId,
                  ...(this.now ? { now: this.now } : {}),
                });
              workspaceDb!.sqlite.close();
              workspaceDb = null;
              assertAgentWorkNotPaused(
                this.readRuntimeConfig?.().openKitConfig.security?.pauseAgentWork
              );
              submissionInvoked = true;
              const observed = await this.executionBackend.submit({
                ...schedulerExecutionCorrelation(submission),
                deadline: submission.deadline!,
                ...((recycle || !existingAgentSession) && runtimeFileCredentials.length > 0
                  ? { credentialBindings: runtimeFileCredentials.map(workerCredentialFileBinding) }
                  : {}),
              });
              const accepted = await acceptSchedulerExecutionObservation(this.coreDb!, observed);
              if (!accepted || observed.disposition !== 'accepted')
                throw new Error(
                  'Native submission is unresolved; inspect its original operation without replay.'
                );
              return observed;
            }
          );
        } finally {
          // Publish the accepted observation before the Scheduler inspects its exact attempt.
          // Definite and unknown failures still release this invocation's preparation claim.
          context.onSubmissionSettled?.();
        }
      } catch (error) {
        if (!workspaceDb) {
          try {
            workspaceDb = this.openWorkspaceDb(submissionWorkspaceId);
          } catch (readError) {
            errors.push(readError);
          }
        }
        throw error;
      }
      workspaceDb = this.openWorkspaceDb(submissionWorkspaceId);
      if (workspaceDb)
        await store.applyPendingRequestCommand(workspaceIdForOwner(turn.owner), {
          action: 'delivery-prove',
          workspaceId: workspaceIdForOwner(turn.owner),
          turnId: turn.id,
          now: this.currentTime(),
        });
      // An original Stop may already own closing. Credential revocation still forbids late receipts.
      assertCurrentWorkerCredentialAuthority(this.coreDb!, environmentPackage, () =>
        this.currentTime()
      );
      // Credential material is delivered once at `session.open`; a reused binding receives none.
      if (recycle || !existingAgentSession) {
        const realized = requireExecutionCredentialReceipts(
          runtimeFileCredentials.map(workerCredentialFileBinding),
          observation.credentialReceipts
        );
        for (const receipt of credentialReceipts) {
          assertCurrentWorkerCredentialAuthority(this.coreDb!, environmentPackage, () =>
            this.currentTime()
          );
          const fileReceipt = realized.find((proof) => proof.receiptId === receipt.receiptId);
          const carried = [...runtimeEnvCredentials, ...runtimeFileCredentials].find(
            (value) => value.receiptId === receipt.receiptId
          );
          await getControlStoreWorkerClient().vault(this.coreDb!, 'receipt-create', {
            ...receipt,
            ...(completionLeaseId
              ? {
                  attemptId: completionLeaseId,
                  exposureClass: 'guest-direct-bytes' as const,
                }
              : {}),
            workerAuthority: {
              ...(carried?.materialVersion === undefined
                ? {}
                : { materialVersion: carried.materialVersion }),
              consumer: {
                snapshotId: environmentPackage.snapshotId,
                scope: environmentPackage.scope,
                agent: { agentId: environmentPackage.agent.agentId },
              },
              declarations: environmentPackage.credentials.declarations,
            },
            ...(fileReceipt ? { backendSummary: JSON.stringify(fileReceipt) } : {}),
            injectedAt: this.currentTime(),
          });
        }
      }

      if (this.awaitWorkerCompletion && completionLeaseId) {
        // Worker completion needs native lineage, not a live Main SQL snapshot.
        // Reacquire the current admitted reader for closeout after the external wait.
        const completionWorkspaceId = workspaceDb?.workspaceId;
        workspaceDb?.sqlite.close();
        workspaceDb = null;
        try {
          workerFinalStatus = await withLifecycleStageTelemetry(
            {
              ...environmentPackage.scope,
              packageSnapshotId: environmentPackage.snapshotId,
              workerKind: environmentPackage.agent.runtimeKind,
              stage: 'native.run',
              rejectionOutcome: 'unknown',
            },
            () => this.awaitWorkerCompletion!(environmentPackage!, completionLeaseId),
            // Only the accepted native status is classified; collection and release remain separate.
            (final) =>
              final.status === 'completed'
                ? 'success'
                : final.status === 'cancelled' || final.status === 'interrupted'
                  ? 'cancelled'
                  : final.status === 'failed'
                    ? 'failure'
                    : final.status === 'degraded' || final.status === 'blocked'
                      ? 'degraded'
                      : 'unknown'
          );
        } catch (error) {
          if (completionWorkspaceId) {
            try {
              workspaceDb = this.openWorkspaceDb(completionWorkspaceId);
            } catch (readError) {
              // Keep the original Worker failure first and retain the independent read refusal.
              errors.push(readError);
            }
          }
          throw error;
        }
        if (completionWorkspaceId) workspaceDb = this.openWorkspaceDb(completionWorkspaceId);
        closeoutAt = workerFinalStatus.acceptedAt;
      }
      closeoutAt ??= this.currentTime();
      await this.finishLaunchedTurn(
        store,
        environmentPackage,
        requestId,
        backendCapabilities,
        backendLifecycle,
        workspaceDb,
        inputSnapshots,
        materializationRecords,
        closeoutAt
      );
      backendCleanupRequired = false;
      if (workerFinalStatus !== null) {
        context.onSubmissionSettled?.();
        workspaceDb?.sqlite.close();
        workspaceDb = null;
        const removalCloseout = this.credentialRemovalCloseouts.get(executionAttempt.attemptId);
        if (removalCloseout?.scope === 'binding') {
          removalCloseout.collected.resolve();
          if (!(await removalCloseout.removed.promise)) throw nanoHostCloseoutHeld();
        }
        await this.recordAcceptedWorkerOutcome(
          store,
          turn,
          agentSessionId,
          requestId,
          workerFinalStatus,
          environmentPackage.snapshotId,
          executionAttempt.attemptId
        );
        if (backendLifecycle.session?.state === 'cleaned')
          await this.releaseTerminalAttempt(store, executionAttempt.attemptId, environmentPackage);
        return;
      }
    } catch (error) {
      let hold: Error | null;
      try {
        hold = acceptedWorkerFinalCloseoutHold(error, workerFinalStatus ? true : finalIntake);
      } catch (classificationError) {
        try {
          if (workspaceDb?.sqlite.open) workspaceDb.sqlite.close();
        } catch {
          // The tracked close reports its failure to the writer's reader drain.
        }
        throw classificationError;
      }
      if (hold || error instanceof NanoHostSubmissionHeld) {
        workspaceDb?.sqlite.close();
        throw hold ?? error;
      }
      primaryFailed = true;
      primaryError = asWorkerArtifactTurnError(error);
    }

    const unenqueued =
      primaryError instanceof NanoHostStartupRefused ? primaryError.unenqueued : undefined;
    let failedAttempt: ReturnType<typeof requireSchedulerExecutionAttempt> | undefined;
    try {
      context.onSubmissionSettled?.();
      if (
        primaryError instanceof WorkerGovernanceCapacityUnavailableError &&
        !materializationPublished &&
        requireSchedulerExecutionAttempt(this.coreDb!, context.attemptId!).operationId === null
      ) {
        await store.updateTurn(turnId, { status: 'pending' });
        workspaceDb?.sqlite.close();
        throw primaryError;
      }
      if (primaryFailed) errors.unshift(primaryError);
      let beforeFailure: ReturnType<typeof requireSchedulerExecutionAttempt>;
      try {
        beforeFailure = requireSchedulerExecutionAttempt(this.coreDb!, context.attemptId!);
      } catch (error) {
        if (!primaryFailed) throw error;
        // An unreadable owner cannot publish or clean up. Keep the earlier failure as the cause.
        throw new AggregateError([primaryError, error], 'Core Worker failure close is held.', {
          cause: primaryError,
        });
      }
      if (
        primaryFailed &&
        beforeFailure.terminalCause === 'sandbox-release-refusal' &&
        beforeFailure.deadline === null
      )
        return;
      failedAttempt = primaryFailed
        ? await requireWorkerFailureClose(
            this.coreDb!,
            context.attemptId!,
            'execution-failed',
            primaryError,
            this.now
          )
        : requireSchedulerExecutionAttempt(this.coreDb!, context.attemptId!);
      if (
        backendCleanupRequired &&
        failedAttempt &&
        (!submissionInvoked || failedAttempt.disposition !== 'unknown' || unenqueued)
      ) {
        try {
          if (!backendLifecycle || !environmentPackage || !backendCapabilities)
            throw new Error('Backend cleanup is missing its durable runtime lineage.');
          await this.cleanupBackendLifecycle(
            store,
            backendLifecycle,
            workspaceDb,
            environmentPackage,
            backendCapabilities,
            true,
            false,
            unenqueued
          );
          backendCleanupRequired = false;
        } catch (error) {
          cleanupFailureIndex = errors.length;
          errors.push(error);
        }
      }
    } finally {
      try {
        if (workspaceDb?.sqlite.open) workspaceDb.sqlite.close();
      } catch (error) {
        errors.push(error);
      }
    }

    let terminalObserved = false;
    if (errors.length === 0) {
      if (!agentSessionId) {
        errors.push(new Error('The governed worker turn is missing its AgentSession id.'));
      } else {
        try {
          if (workerFinalStatus) {
            await this.recordAcceptedWorkerOutcome(
              store,
              turn,
              agentSessionId,
              requestId,
              workerFinalStatus,
              environmentPackage?.snapshotId ?? null,
              executionAttempt.attemptId
            );
          } else {
            await this.completeTurn(
              store,
              turn,
              agentSessionId,
              requestId,
              'completed',
              executionAttempt.attemptId
            );
          }
        } catch (error) {
          errors.push(error);
          terminalObserved = store
            .getTurnEvents(turn.id)
            .some(
              (event) => event.event === 'turn.completed' && event.data.type === 'turn-completed'
            );
          if (terminalObserved) {
            try {
              await store.updateTurn(turn.id, {});
            } catch (persistError) {
              errors.push(persistError);
            }
          }
        }
      }
    }

    if (errors.length === 0 && backendLifecycle?.session?.state === 'cleaned')
      await this.releaseTerminalAttempt(store, context.attemptId!, environmentPackage!);
    if (errors.length > 0) {
      // Later passive cleanup preserves this diagnostic as the first cleanup attempt's history.
      const message =
        errors.length === 1
          ? describeWorkerTurnFailure(errors[0])
          : errors
              .map((error, index) => {
                const label =
                  index === 0 && primaryFailed
                    ? 'Worker execution failed.'
                    : index === cleanupFailureIndex
                      ? 'The first backend cleanup attempt failed.'
                      : 'An additional closeout check failed.';
                return `${label} ${describeWorkerTurnFailure(error)}`;
              })
              .join(' ');
      const error =
        errors.length === 1
          ? errors[0]
          : new AggregateError(errors, message, { cause: primaryError });
      if (!terminalObserved) {
        try {
          if (
            primaryError instanceof TurnStartValidationError &&
            primaryError.code === 'workspace_access_denied'
          ) {
            await terminalizeGovernedWorkerTurn({
              agentSessionId,
              completedAt: this.currentTime(),
              errorCode: primaryError.code,
              message: primaryError.message,
              outcome: 'interrupted',
              requestId,
              store,
              turnId: turn.id,
              attemptId: executionAttempt.attemptId,
            });
          } else {
            await this.failTurn(
              store,
              turn,
              agentSessionId,
              requestId,
              error,
              primaryError,
              !submissionInvoked &&
                failedAttempt?.phase === 'closed' &&
                failedAttempt.operationId === null &&
                errors.length === 1 &&
                !backendCleanupRequired &&
                !!existingAgentSession?.nativeHandleDigest &&
                existingAgentSession.id === agentSessionId &&
                this.backend.readThreadAgentSessionBinding?.({
                  threadId: turn.threadId,
                  workspaceId: workspaceIdForOwner(turn.owner),
                })?.agentSessionId === agentSessionId,
              executionAttempt.attemptId,
              message
            );
          }
        } catch (failureError) {
          throw new AggregateError(
            [...errors, failureError],
            'Worker execution failed and the failed turn could not be persisted.'
          );
        }
      }
      // Cleanup after a possibly accepted submit cannot prove unread output or evidence.
      if (
        primaryFailed &&
        // Definite pre-submission closure already settled the Core attempt without a fence.
        // It supplies no native release result; keep that journal obligation for inspection.
        failedAttempt &&
        failedAttempt.phase !== 'closed' &&
        errors.length === 1 &&
        (!submissionInvoked || failedAttempt.disposition === 'not_accepted' || unenqueued) &&
        !backendCleanupRequired &&
        backendLifecycle?.session?.state === 'cleaned' &&
        backendLifecycle.session.workspaceHandoffState === 'complete'
      ) {
        try {
          await this.releaseTerminalAttempt(store, context.attemptId!, environmentPackage!);
        } catch (releaseError) {
          throw new AggregateError(
            [error, releaseError],
            'Worker execution failed and attempt release failed.'
          );
        }
      }
      throw error;
    }
  }

  /**
   * Resumes the existing post-launch closeout path for one durable accepted final status.
   *
   * @param store Product store that owns the turn.
   * @param environmentPackage Immutable package restored from the workspace ledger.
   * @param session Exact durable backend session restored by the lifecycle runtime.
   * @param commitment K8b readback that recovery verified; the guarded read must match it exactly.
   * @param undispatchedClaim The first-dispatch authority transferred by live cleanup, if any.
   * @returns Product terminal status established by closeout.
   */
  public async resumeAcceptedFinalStatus(
    store: FsStore,
    environmentPackage: AgentEnvironmentPackage,
    session: WorkerBackendSessionRecord,
    commitment: NanoHostAcceptedFinalCommitment,
    undispatchedClaim?: NanoHostUndispatchedCleanupClaim
  ): Promise<'cancelled' | 'completed' | 'failed' | 'interrupted'> {
    return this.runRestartCloseout(environmentPackage.scope.turnId, (close) =>
      close(store, environmentPackage, session, commitment, undispatchedClaim)
    );
  }

  /**
   * Runs one restart closeout under the per-Turn exclusion of ordinary execution (K8b).
   * The claim is taken before the first await of `work` and covers all of it. A Turn that already has
   * a live owner is refused, so a second recovery pass cannot enter the same closeout.
   *
   * @param turnId Turn whose closeout `work` owns.
   * @param work Restores the original package and calls `close` for this same Turn.
   * @returns The result of `work`.
   */
  public runRestartCloseout<Value>(
    turnId: string,
    work: (
      close: (
        store: FsStore,
        environmentPackage: AgentEnvironmentPackage,
        session: WorkerBackendSessionRecord,
        commitment: NanoHostAcceptedFinalCommitment,
        undispatchedClaim?: NanoHostUndispatchedCleanupClaim
      ) => Promise<'cancelled' | 'completed' | 'failed' | 'interrupted'>
    ) => Promise<Value>
  ): Promise<Value> {
    if (this.activeTurnExecutions.has(turnId))
      return Promise.reject(new Error('Restart closeout already has a live owner for this Turn.'));
    const execution = Promise.resolve().then(() =>
      work((store, environmentPackage, session, commitment, undispatchedClaim) =>
        environmentPackage.scope.turnId === turnId
          ? this.closeAcceptedFinalStatus(
              store,
              environmentPackage,
              session,
              commitment,
              undispatchedClaim
            )
          : Promise.reject(new Error('Restart closeout package belongs to another Turn.'))
      )
    );
    this.activeTurnExecutions.set(turnId, execution);
    return execution.finally(() => {
      if (this.activeTurnExecutions.get(turnId) === execution)
        this.activeTurnExecutions.delete(turnId);
    });
  }

  /** Finishes restored closeout under the same process-local exclusion as ordinary execution. */
  private async closeAcceptedFinalStatus(
    store: FsStore,
    environmentPackage: AgentEnvironmentPackage,
    session: WorkerBackendSessionRecord,
    commitment: NanoHostAcceptedFinalCommitment,
    undispatchedClaim?: NanoHostUndispatchedCleanupClaim
  ): Promise<'cancelled' | 'completed' | 'failed' | 'interrupted'> {
    const coreDb = this.coreDb;
    if (!coreDb) {
      throw new Error('Restart closeout requires the durable Core database.');
    }
    assertRestoredSession(
      environmentPackage,
      session,
      this.backend.planSession(environmentPackage)
    );
    const turn = store.getTurnById(environmentPackage.scope.turnId);
    const { accepted, readback } = requireNanoHostObservation(
      coreDb,
      (sqlite) => ({
        accepted: getWorkerControlAcceptedFinalStatus(
          { sqlite },
          {
            agentSessionId: environmentPackage.scope.agentSessionId,
            packageSnapshotId: environmentPackage.snapshotId,
            requestId: environmentPackage.scope.requestId,
            threadId: environmentPackage.scope.threadId,
            turnId: environmentPackage.scope.turnId,
            workspaceId: environmentPackage.scope.workspaceId,
          }
        ),
        readback: readWorkerFinalEvidenceOrNull(
          inspectAcceptedNanoHostFinalInDb,
          coreDb,
          sqlite,
          session.attemptId
        ),
      }),
      this.readNanoHostEnvironment
    );
    if (!accepted) {
      throw new Error('Restart closeout requires the exact durable final status.');
    }
    // K8b guarded read: collection, publication and release need the full commitment that recovery verified.
    if (!isDeepStrictEqual(readback, commitment)) {
      throw new Error('Restart closeout final proof changed after recovery inspection.');
    }
    const consumedCleanupClaim =
      session.state === 'cleanup-pending'
        ? this.consumeRestartCleanupClaim(session, commitment, undispatchedClaim)
        : undefined;
    const stopReason = canonicalStopReasonForAcceptedWorkerFinalStatus(
      accepted,
      requireSchedulerExecutionAttempt(this.coreDb, session.attemptId).terminalCause
    );
    const recoveredStatus = turnStatusForCanonicalWorkerStopReason(stopReason);
    const workspaceDb = this.openWorkspaceDb(environmentPackage.scope.workspaceId);
    if (!workspaceDb) {
      throw new Error('Restart closeout requires durable workspace storage.');
    }

    try {
      const backendCapabilities = await this.backend.describeCapabilities();
      const lifecycle: WorkerTurnBackendLifecycle = {
        identity: this.backend.planSession(environmentPackage),
        ...(consumedCleanupClaim ? { consumedCleanupClaim } : {}),
        physicalCleanedAt: session.physicalCleanedAt,
        session,
        workspaceHandoffState: session.workspaceHandoffState,
      };
      const collected = await hasCompletedWorkerTurnCollection(workspaceDb, session);
      const collectDurableOutput =
        !collected && session.state !== 'physical-cleaned' && session.state !== 'cleaned';
      const restartFailure = {
        agentSessionId: environmentPackage.scope.agentSessionId,
        completedAt: this.currentTime(),
        errorCode: 'worker_governance_restart_recovery',
        message: 'Worker output could not be verified during restart closeout.',
        outcome: 'interrupted' as const,
        requestId: environmentPackage.scope.requestId ?? null,
        store,
        turnId: environmentPackage.scope.turnId,
      };
      const currentTurn = store.getTurnById(environmentPackage.scope.turnId);
      if (
        (currentTurn.status === 'running' || isSealedTurnTerminal(currentTurn.status)) &&
        hasAbandonedWorkspaceCapture(workspaceDb, session, 'turn-end')
      ) {
        // The backend revalidates the original abandon before cleanup. Preserve ended collection
        // evidence and let the original Worker final supply any still-unpublished terminal outcome.
        await this.cleanupBackendLifecycle(
          store,
          lifecycle,
          workspaceDb,
          environmentPackage,
          backendCapabilities,
          true,
          true
        );
        if (currentTurn.status === 'running')
          await this.recordAcceptedWorkerOutcome(
            store,
            currentTurn,
            session.agentSessionId,
            environmentPackage.scope.requestId ?? null,
            accepted,
            session.packageSnapshotId,
            session.attemptId
          );
        // Abandon authorizes teardown of the original binding. Missing collection still holds
        // the scheduler and Workspace release decisions after the physical receipt is durable.
        const terminal = store.getTurnById(environmentPackage.scope.turnId);
        if (!collected || terminal.status === 'pending' || terminal.status === 'running')
          throw nanoHostCloseoutHeld();
        await this.releaseTerminalAttempt(store, session.attemptId, environmentPackage);
        return terminal.status;
      }
      if (session.state !== 'cleaned' && !collected)
        await this.bindNativeHandleRecorder(store, environmentPackage);
      if (
        currentTurn.status === 'interrupted' &&
        currentTurn.error?.code === restartFailure.errorCode
      ) {
        await terminalizeGovernedWorkerTurn(restartFailure);
        if (session.state !== 'cleaned') {
          await this.cleanupBackendLifecycle(
            store,
            lifecycle,
            workspaceDb,
            environmentPackage,
            backendCapabilities,
            true
          );
        }
        return 'interrupted';
      }
      if (collectDurableOutput) {
        await this.finishLaunchedTurn(
          store,
          environmentPackage,
          environmentPackage.scope.requestId ?? null,
          backendCapabilities,
          lifecycle,
          workspaceDb,
          listWorkspaceInputSnapshots(workspaceDb, environmentPackage.scope.workspaceId),
          listWorkspaceMaterializationRecords(workspaceDb, environmentPackage.scope.workspaceId),
          accepted.acceptedAt
        );
      } else if (session.state !== 'cleaned') {
        await this.cleanupBackendLifecycle(
          store,
          lifecycle,
          workspaceDb,
          environmentPackage,
          backendCapabilities
        );
      }

      if (turn.status === recoveredStatus || (collected && isSealedTurnTerminal(turn.status))) {
        await this.releaseTerminalAttempt(store, session.attemptId, environmentPackage);
        return turn.status as 'cancelled' | 'completed' | 'failed' | 'interrupted';
      }

      await this.recordAcceptedWorkerOutcome(
        store,
        turn,
        environmentPackage.scope.agentSessionId,
        environmentPackage.scope.requestId ?? null,
        accepted,
        environmentPackage.snapshotId,
        session.attemptId
      );
      await this.releaseTerminalAttempt(store, session.attemptId, environmentPackage);
      return recoveredStatus;
    } catch (error) {
      throw acceptedWorkerFinalCloseoutHold(error, true);
    } finally {
      workspaceDb.sqlite.close();
    }
  }

  /** Releases only after this owner's full output, evidence, collection, drain and terminal path succeeds. */
  private async releaseTerminalAttempt(
    store: FsStore,
    attemptId: string,
    environmentPackage: AgentEnvironmentPackage
  ): Promise<void> {
    if (!this.coreDb) throw new Error('Attempt release requires Core authority.');
    const acknowledgeRelease = async (
      original: ReturnType<typeof requireSchedulerExecutionAttempt>,
      fenceRef: string
    ) => {
      const workspaceDb = this.openWorkspaceDb(original.workspaceId);
      if (!workspaceDb) throw new Error('Worker release journal owner is unavailable.');
      try {
        await endWorkerTurnJournalRelease(store, workspaceDb, original.turnId, fenceRef, {
          attemptId,
        });
      } finally {
        workspaceDb.sqlite.close();
      }
      if (
        this.readNanoHostEnvironment &&
        original.backendId === 'nanohost' &&
        original.deadline !== null &&
        original.disposition === 'accepted'
      )
        await this.releaseTerminalScopes?.(original.attemptId, fenceRef);
    };
    let attempt = requireSchedulerExecutionAttempt(this.coreDb, attemptId);
    if (attempt.deadline === null && attempt.operationId !== null && this.readNanoHostEnvironment) {
      const observed = requireNanoHostObservation(
        this.coreDb,
        (native) => readNanoHostCleanupOnly(native, attempt),
        this.readNanoHostEnvironment
      );
      const proof = observed?.proof;
      if (
        observed?.session.state === 'cleaned' &&
        proof?.physicalCleanup &&
        (proof.imageDecision || (proof.occurrence && !proof.readyBindingProof))
      ) {
        if (!this.releaseTerminalScopes) throw nanoHostCloseoutHeld();
        const fenceRef = `worker-backend:${attempt.attemptId}:${proof.physicalCleanup.observedAt}`;
        await acknowledgeRelease(attempt, fenceRef);
        if (attempt.phase !== 'closed')
          await this.releaseTerminalScopes(attemptId, fenceRef, 'unused-preparation');
        return;
      }
    }
    if (attempt.phase === 'closed') {
      if (!attempt.fenceRef) throw new Error('Closed Worker attempt has no release fence.');
      await acknowledgeRelease(attempt, attempt.fenceRef);
      return;
    }
    const turn = store.getTurnById(attempt.turnId);
    if (!isSealedTurnTerminal(turn.status))
      throw new Error('Attempt terminal handoff is incomplete.');
    // The Task envelope observes this owner's full worker closeout before finishing its own
    // checkpoint. That later mode projection cannot be a prerequisite for this same release.
    attempt = await markSchedulerExecutionAttemptClosing(this.coreDb, {
      attemptId,
      cause: `turn-${turn.status}`,
      outcomeRef: `turn:${turn.id}:${turn.status}`,
      ...(this.now ? { now: this.now } : {}),
    });
    const proof = {
      terminalHandoff: true,
      output: true,
      evidence: true,
      outsideWorkspaceCollection: true,
      integrationDrain: true,
      routesRevoked: true,
    } as const;
    const correlation = schedulerExecutionCorrelation(attempt);
    for (let pass = 0; pass < 2; pass += 1) {
      const result = await this.executionBackend.release({ ...correlation, proof });
      if (
        result.attemptId !== correlation.attemptId ||
        result.backendId !== correlation.backendId ||
        result.bindingRef !== correlation.bindingRef ||
        result.inputRef !== correlation.inputRef ||
        result.operationId !== correlation.operationId
      )
        throw new Error('Release response contradicts the exact original operation.');
      if (result.state === 'released' && result.fenceRef) {
        if (
          this.releaseTerminalScopes &&
          this.readNanoHostEnvironment &&
          attempt.backendId === 'nanohost' &&
          !hasCoreWorkerFinalIntake(this.coreDb, attemptId)
        ) {
          const workspace = this.openWorkspaceDb(attempt.workspaceId);
          if (!workspace) throw nanoHostCloseoutHeld();
          try {
            await endWorkerTurnJournalRelease(store, workspace, attempt.turnId, result.fenceRef, {
              attemptId,
            });
          } finally {
            workspace.sqlite.close();
          }
          await this.releaseTerminalScopes(attemptId, result.fenceRef, 'recovery');
          return;
        }
        const closed = await closeSchedulerExecutionAttemptWithFence(
          this.coreDb,
          {
            correlation,
            proof,
            fenceRef: result.fenceRef,
            ...(this.now ? { now: this.now } : {}),
          },
          this.releaseTerminalScopes &&
            this.readNanoHostEnvironment &&
            attempt.backendId === 'nanohost' &&
            attempt.deadline !== null &&
            attempt.disposition === 'accepted'
            ? { waitForScopeRelease: true }
            : undefined
        );
        await acknowledgeRelease(closed, result.fenceRef);
        return;
      }
      if (pass !== 0 || result.state !== 'unknown') break;
      // The cleaned Turn anchor does not prove wider resident cleanup.
      // Continue that existing owner without restoring the obsolete binding or replaying an uncertain effect.
      await withLifecycleStageTelemetry(
        {
          ...environmentPackage.scope,
          packageSnapshotId: environmentPackage.snapshotId,
          workerKind: environmentPackage.agent.runtimeKind,
          stage: 'cleanup.release',
        },
        () => this.backend.cleanupSession(this.backend.planSession(environmentPackage))
      );
    }
    throw new Error('Attempt release remains incomplete.');
  }

  /** Projects exact current ownership; the backend alone interprets its adopted live adapter pin. */
  public readSteerAvailability(store: FsStore, target: TaskSteerRunTarget): TaskSteerAvailability {
    const unavailable = { availability: 'unavailable' as const, reason: 'steer_target_stale' };
    if (!this.coreDb || !this.workerControlGateway || !this.backend.readSteerAvailability)
      return { availability: 'unavailable', reason: 'steer_capability_unavailable' };
    try {
      const turn = store.getTurnMetadata(target.workspaceId, target.threadId, target.turnId);
      if (turn.agentId === 'goal-coordinator')
        return { availability: 'unsupported', reason: 'steer_unsupported' };
      const session = turn.agentSessionId ? store.getAgentSession(turn.agentSessionId) : null;
      const packageSnapshotId = session?.environmentPackageSnapshotId;
      const snapshot = packageSnapshotId
        ? this.workerControlGateway.getSessionSnapshot(packageSnapshotId)
        : null;
      if (
        turn.status !== 'running' ||
        !session ||
        session.stale ||
        session.status !== 'busy' ||
        session.workspaceId !== target.workspaceId ||
        session.threadId !== target.threadId ||
        !packageSnapshotId ||
        !snapshot ||
        snapshot.workspaceId !== target.workspaceId ||
        snapshot.threadId !== target.threadId ||
        snapshot.turnId !== target.turnId ||
        snapshot.agentSessionId !== session.id
      )
        return unavailable;
      const attempts = listSchedulerExecutionAttemptsForTurn(this.coreDb, target).filter(
        (attempt) => attempt.phase !== 'closed'
      );
      if (
        attempts.length !== 1 ||
        attempts[0]!.phase !== 'open' ||
        attempts[0]!.agentSessionId !== session.id ||
        attempts[0]!.inputRef !== packageSnapshotId
      )
        return unavailable;
      const db = openAdmittedWorkspaceReadDb(this.coreDb.dataRoot, target.workspaceId);
      try {
        readGoalTaskPolicyContext({
          coreDb: this.coreDb,
          store,
          db,
          lineage: { ...target, agentSessionId: session.id, packageSnapshotId },
        });
      } finally {
        db.sqlite.close();
      }
      return this.backend.readSteerAvailability(packageSnapshotId, target);
    } catch {
      return unavailable;
    }
  }

  /** Rechecks the exact Task worker and current Goal bounds without changing its execution authority. */
  public async steerTurn(
    store: FsStore,
    target: TaskSteerTarget,
    control: TaskSteerControl
  ): Promise<void> {
    if (!this.coreDb || !this.workerControlGateway || !this.backend.steerTurn)
      throw new OperationError(
        'steer_unsupported',
        'The runtime has no qualified live-steer boundary.',
        409
      );
    const turn = store.getTurnMetadata(target.workspaceId, target.threadId, target.turnId);
    const session = turn.agentSessionId ? store.getAgentSession(turn.agentSessionId) : null;
    const packageSnapshotId = session?.environmentPackageSnapshotId;
    const snapshot = packageSnapshotId
      ? this.workerControlGateway.getSessionSnapshot(packageSnapshotId)
      : null;
    const stale = () =>
      new OperationError(
        'steer_target_stale',
        'The addressed Task has no exact live worker binding.',
        409
      );
    if (
      !session ||
      !snapshot ||
      !packageSnapshotId ||
      turn.status !== 'running' ||
      turn.agentId === 'goal-coordinator' ||
      session.stale ||
      session.status !== 'busy' ||
      session.workspaceId !== target.workspaceId ||
      session.threadId !== target.threadId ||
      snapshot.workspaceId !== target.workspaceId ||
      snapshot.threadId !== target.threadId ||
      snapshot.turnId !== target.turnId ||
      snapshot.agentSessionId !== turn.agentSessionId
    )
      throw stale();
    const lineage = {
      workspaceId: target.workspaceId,
      threadId: target.threadId,
      turnId: target.turnId,
      agentSessionId: session.id,
      packageSnapshotId,
    };
    const recheck = async () => {
      await control.recheck();
      const current = store.getTurnMetadata(target.workspaceId, target.threadId, target.turnId);
      const binding = store.getAgentSession(session.id);
      const attempt = listSchedulerExecutionAttemptsForTurn(this.coreDb!, target).filter(
        (value) => value.phase !== 'closed'
      );
      if (
        current.status !== 'running' ||
        current.agentSessionId !== session.id ||
        binding.stale ||
        binding.status !== 'busy' ||
        binding.environmentPackageSnapshotId !== packageSnapshotId ||
        attempt.length !== 1 ||
        attempt[0]!.phase !== 'open' ||
        attempt[0]!.agentSessionId !== session.id ||
        attempt[0]!.inputRef !== packageSnapshotId
      )
        throw stale();
      const db = openAdmittedWorkspaceReadDb(this.coreDb!.dataRoot, target.workspaceId);
      try {
        readGoalTaskPolicyContext({ coreDb: this.coreDb!, store, db, lineage });
      } catch (cause) {
        throw new OperationError(
          'steer_target_stale',
          'Current Goal Task authority is unavailable.',
          409,
          { cause }
        );
      } finally {
        db.sqlite.close();
      }
    };
    await recheck();
    await this.backend.steerTurn(packageSnapshotId, target, { ...control, recheck });
  }

  /**
   * Interrupts the exact live worker attempt through the backend's private Harness channel
   * without terminalizing it; the Turn settles through its normal closeout.
   *
   * @param store Store that owns the turn and AgentSession.
   * @param turnId Turn id to interrupt.
   * @param _context Runtime command context.
   * @returns Promise resolved after the backend accepted the interrupt.
   * @throws Error when the backend cannot interrupt or no exact live lineage exists.
   */
  public async interruptTurn(
    store: FsStore,
    turnId: string,
    context: TurnCommandRuntimeContext = { requestId: null }
  ): Promise<void> {
    const gateway = this.workerControlGateway;
    if (!gateway || !this.backend.interruptTurn) {
      throw new Error('The worker governance executor does not support turn interruption.');
    }

    const turn = store.getTurnById(turnId);
    if (!turn.agentSessionId || isSealedTurnTerminal(turn.status)) {
      throw new Error(`Turn has no live worker attempt: ${turnId}`);
    }

    const agentSession = store.getAgentSession(turn.agentSessionId);
    const snapshot = agentSession.environmentPackageSnapshotId
      ? gateway.getSessionSnapshot(agentSession.environmentPackageSnapshotId)
      : null;
    if (
      agentSession.stale ||
      agentSession.status !== 'busy' ||
      agentSession.workspaceId !== workspaceIdForOwner(turn.owner) ||
      agentSession.threadId !== turn.threadId ||
      !snapshot ||
      snapshot.workspaceId !== workspaceIdForOwner(turn.owner) ||
      snapshot.threadId !== turn.threadId ||
      snapshot.turnId !== turn.id ||
      snapshot.agentSessionId !== turn.agentSessionId
    ) {
      throw new Error(`Turn worker lineage is not live and exact: ${turnId}`);
    }

    const scope = { workspaceId: workspaceIdForOwner(turn.owner), threadId: turn.threadId, turnId };
    if (context.stopReason === 'observation_limit_reached') {
      const source = context.observationLineage;
      if (
        context.command ||
        !source ||
        source.workspaceId !== scope.workspaceId ||
        source.threadId !== scope.threadId ||
        source.agentSessionId !== agentSession.id ||
        source.packageSnapshotId !== agentSession.environmentPackageSnapshotId ||
        !readWorkspaceObservationCutoff(this.coreDb!.dataRoot, {
          ...scope,
          agentSessionId: agentSession.id,
        })
      )
        throw new Error('The live Worker observation cutoff is unavailable.');
    }
    const attempts = listSchedulerExecutionAttemptsForTurn(this.coreDb!, scope);
    const attempt = attempts.find((candidate) => candidate.phase !== 'closed');
    if (
      context.stopReason &&
      attempt?.phase === 'closing' &&
      [
        'turn-cancelled',
        'raw-output-exhausted',
        'raw-output-unavailable',
        'observation_limit_reached',
      ].includes(attempt.terminalCause ?? '')
    )
      return;
    if (!attempt || attempt.phase !== 'open')
      throw new Error('Turn cancellation is already owned or has no live attempt.');
    if (
      context.stopReason === 'observation_limit_reached' &&
      (attempt.agentSessionId !== agentSession.id ||
        attempt.inputRef !== agentSession.environmentPackageSnapshotId ||
        !attempt.operationId)
    )
      throw new Error('Observation stop has no submitted Worker lineage.');
    const closing = await markSchedulerExecutionAttemptClosing(this.coreDb!, {
      attemptId: attempt.attemptId,
      cause:
        context.stopReason === 'observation_limit_reached'
          ? 'observation_limit_reached'
          : context.stopReason === 'budget_exhausted'
            ? 'raw-output-exhausted'
            : context.stopReason === 'error'
              ? 'raw-output-unavailable'
              : 'turn-cancelled',
      ...(this.now ? { now: this.now } : {}),
    });
    if (
      context.stopReason === 'observation_limit_reached' &&
      closing.terminalCause !== 'observation_limit_reached'
    )
      return;
    if (context.command) {
      if (context.command.receipt.command !== 'turn.interrupt')
        throw new Error('Worker interruption requires its original interrupt command.');
      // Accept the exact cancellation tuple before external contact; acceptance proves no stop.
      await store.updateTurn(
        turnId,
        {},
        {
          commandAdmission: {
            ...context.command,
            receipt: { ...context.command.receipt, command: 'turn.interrupt' },
          },
        }
      );
    }
    try {
      await acceptSchedulerExecutionObservation(
        this.coreDb!,
        await this.executionBackend.cancel(schedulerExecutionCorrelation(closing))
      );
    } catch (error) {
      const receipt = context.command?.receipt;
      if (
        receipt?.command !== 'turn.interrupt' ||
        !(error instanceof Error) ||
        !('reasonCode' in error) ||
        (error.reasonCode !== 'stale' && error.reasonCode !== 'conflict') ||
        !('harnessInterrupt' in error) ||
        !isRecord(error.harnessInterrupt) ||
        error.harnessInterrupt.leaseId !== closing.attemptId ||
        error.harnessInterrupt.turnId !== turnId ||
        error.harnessInterrupt.agentSessionId !== agentSession.id
      )
        throw error;

      if (error.reasonCode === 'conflict')
        throw new TurnStartValidationError(
          'recovery_required',
          'The worker has conflicting active work. The cancellation owner requires inspection.',
          409
        );

      // A stale refusal answers only the dispatch. The receipt and exact cancellation owner decide
      // the public response, while the outstanding native barriers keep their own proof requirements.
      try {
        const retained = store.getCommandRequest(receipt.command, receipt.requestId, receipt.scope);
        const current = listSchedulerExecutionAttemptsForTurn(this.coreDb!, scope).at(-1);
        if (
          current?.attemptId === closing.attemptId &&
          current.phase !== 'open' &&
          current.terminalCause === 'turn-cancelled' &&
          current.agentSessionId === agentSession.id &&
          current.inputRef === snapshot.packageSnapshotId &&
          store.getTurnById(turnId).agentSessionId === agentSession.id &&
          receipt.requestId === context.requestId &&
          receipt.scope.workspaceId === scope.workspaceId &&
          receipt.scope.threadId === scope.threadId &&
          receipt.scope.turnId === turnId &&
          retained?.inputHash === receipt.inputHash &&
          retained.createdAt === receipt.createdAt &&
          retained.response.kind === 'turn' &&
          retained.response.id === turnId
        )
          return;
      } catch {
        // Unreadable owner evidence has the same recovery boundary as absent evidence.
      }
      throw new TurnStartValidationError(
        'recovery_required',
        'The accepted worker interruption requires inspection of its cancellation owner.',
        409
      );
    }
  }

  /**
   * Returns the latest persisted AgentSession for one thread.
   *
   * @param store Store that owns the thread.
   * @param workspaceId Workspace id.
   * @param threadId Thread id.
   * @returns AgentSession read model, or null.
   */
  public getAgentSession(
    store: FsStore,
    workspaceId: string,
    threadId: string
  ): AgentSessionReadModel | null {
    const session = store
      .listThreadAgentSessions(workspaceId, threadId)
      .sort((left, right) => compareCodeUnits(right.updatedAt, left.updatedAt))[0];

    if (!session) {
      return null;
    }

    return {
      backend: null,
      configVersion: session.configVersion,
      id: session.id,
      message: session.message,
      sandboxSummary: session.sandboxSummary ?? null,
      stale: session.stale,
      status: session.status,
      workspaceRoots: session.workspaceRoots,
    };
  }

  /** Completes transcript evidence before separately journaled Workspace capture and closeout. */
  private async finishLaunchedTurn(
    store: FsStore,
    environmentPackage: AgentEnvironmentPackage,
    requestId: string | null,
    backendCapabilities: WorkerGovernanceBackendCapabilities,
    backendLifecycle: WorkerTurnBackendLifecycle,
    workspaceDb: WorkspaceDb | null,
    inputSnapshots: readonly WorkspaceInputSnapshot[],
    materializationRecords: readonly WorkspaceMaterializationRecord[],
    recordedAt: string
  ): Promise<void> {
    if (!workspaceDb) throw new Error('Worker collection requires its native journal owner.');
    const attempt =
      backendLifecycle.session && this.coreDb
        ? requireSchedulerExecutionAttempt(this.coreDb, backendLifecycle.session.attemptId)
        : undefined;
    const collectionCarriage = {
      operation: 'worker.collect.transcript',
      requestId: environmentPackage.scope.requestId ?? environmentPackage.scope.turnId,
      sequence: null,
      bindingRef: attempt?.bindingRef ?? null,
    };
    let collectionJournal: ExecutionJournalIntent | null = await beginWorkerTurnJournalStep(
      store,
      workspaceDb,
      environmentPackage.scope.turnId,
      'collect',
      collectionCarriage,
      attempt
    );
    try {
      await this.backend.collectEvidence(environmentPackage.snapshotId);
      const transcript = await withLifecycleStageTelemetry(
        {
          ...environmentPackage.scope,
          packageSnapshotId: environmentPackage.snapshotId,
          workerKind: environmentPackage.agent.runtimeKind,
          stage: 'collection',
        },
        () => this.backend.collectTranscript(environmentPackage.snapshotId, true, workspaceDb),
        () => (environmentPackage.control.transcript ? 'success' : 'degraded')
      );
      const workerLineage = {
        workspaceId: environmentPackage.scope.workspaceId,
        threadId: environmentPackage.scope.threadId,
        turnId: environmentPackage.scope.turnId,
        agentSessionId: environmentPackage.scope.agentSessionId,
        packageSnapshotId: environmentPackage.snapshotId,
        triggerActor: environmentPackage.scope.triggerActor,
      };
      const transcriptJournal = collectionJournal;
      const closeout = async () => {
        if (environmentPackage.control.transcript?.runtimeProvenance) {
          if (
            this.coreDb &&
            !currentWorkerLineageWorkspaceAuthority(
              this.coreDb,
              workerLineage,
              'artifact.write',
              true
            )
          ) {
            throw new TurnStartValidationError(
              WORKSPACE_ACCESS_DENIED.code,
              WORKSPACE_ACCESS_DENIED.message,
              WORKSPACE_ACCESS_DENIED.status
            );
          }
          if (!workspaceDb) {
            throw new Error('Runtime provenance collection requires durable workspace storage.');
          }
          const collection = transcript.runtimeProvenance;
          const provenance = await this.runtimeProvenanceImporter({
            backend: {
              kind: backendCapabilities.kind,
              placement: 'local',
              version: backendCapabilities.version ?? null,
            },
            capture: {
              nativeOriginIndexPath: collection?.nativeOriginIndexPath ?? null,
              rawStreamPaths: collection?.rawStreamPaths ?? {},
              streamManifestPath: collection?.manifestPath ?? null,
            },
            collectedAt: this.currentTime(),
            environmentPackage,
            workspaceDb,
            workspaceRoot: join(workspaceDb.dataRoot, 'workspaces', workspaceDb.workspaceId),
          });
          if (!provenance.complete) {
            throw new Error('Required worker runtime provenance verification failed.');
          }
        }
        if (transcript.observationSources?.length) {
          const assertPublicationAuthority = () => {
            if (
              !this.coreDb ||
              !currentWorkerLineageWorkspaceAuthority(
                this.coreDb,
                workerLineage,
                'artifact.write',
                true
              )
            )
              throw new TurnStartValidationError(
                WORKSPACE_ACCESS_DENIED.code,
                WORKSPACE_ACCESS_DENIED.message,
                WORKSPACE_ACCESS_DENIED.status
              );
          };
          for (const source of transcript.observationSources) {
            await recoverWorkerObservationSource(this.coreDb!, {
              environmentPackage,
              ...source,
              assertPublicationAuthority,
            });
          }
        }
        const acceptedLiveEvents = this.coreDb
          ? requireNanoHostObservation(
              this.coreDb,
              (sqlite) =>
                listWorkerControlAcceptedEvents(
                  { sqlite },
                  {
                    agentSessionId: environmentPackage.scope.agentSessionId,
                    packageSnapshotId: environmentPackage.snapshotId,
                    requestId: environmentPackage.scope.requestId,
                    threadId: environmentPackage.scope.threadId,
                    turnId: environmentPackage.scope.turnId,
                    workspaceId: environmentPackage.scope.workspaceId,
                  }
                ),
              this.readNanoHostEnvironment
            )
          : [];
        const publishesWorkspaceContent = Boolean(transcript.itemsJsonl?.trim());
        if (
          this.coreDb &&
          publishesWorkspaceContent &&
          !currentWorkerLineageWorkspaceAuthority(
            this.coreDb,
            workerLineage,
            'workspace.write',
            true
          )
        ) {
          throw new TurnStartValidationError(
            WORKSPACE_ACCESS_DENIED.code,
            WORKSPACE_ACCESS_DENIED.message,
            WORKSPACE_ACCESS_DENIED.status
          );
        }
        const importResult = await importWorkerTranscript(store, environmentPackage, transcript, {
          acceptedLiveEvents,
          recordedAt,
        });
        if (
          importResult.rejectedEventSequences.length > 0 ||
          importResult.diagnostics.some((diagnostic) => diagnostic.path.startsWith('$.events'))
        ) {
          // Diagnostics supply owned codes only; parser messages and transcript payloads stay private.
          const codes = [
            ...new Set(
              importResult.diagnostics
                .filter((diagnostic) => diagnostic.path.startsWith('$.events'))
                .map((diagnostic) => diagnostic.code)
            ),
          ].slice(0, 8);
          const sequences = [...new Set(importResult.rejectedEventSequences)].sort(
            (left, right) => left - right
          );
          const omitted =
            sequences.length > 32 ? `; omittedSequences=${sequences.length - 32}` : '';
          const message = `Worker transcript event reconciliation failed. diagnosticCodes=${codes.join(',')}; rejectedEventSequences=${JSON.stringify(sequences.slice(0, 32))}${omitted}`;
          console.error(message);
          throw new Error(message);
        }
        await this.emitImportedRecords(store, environmentPackage, requestId, importResult);
        // Settle every transcript/evidence effect before admitting the separate capture invocation.
        const importedJournal = transcriptJournal;
        collectionJournal = null;
        await endWorkerTurnJournalStep(store, workspaceDb, importedJournal, 'completed', [
          ...importResult.itemIds,
          ...importResult.artifactIds,
        ]);
        const captureJournal = await beginWorkerTurnJournalStep(
          store,
          workspaceDb,
          environmentPackage.scope.turnId,
          'collect',
          { ...collectionCarriage, operation: 'worker.collect.capture' },
          backendLifecycle.session && this.coreDb
            ? requireSchedulerExecutionAttempt(this.coreDb, backendLifecycle.session.attemptId)
            : undefined
        );
        let workspaceChanges: readonly WorkerGovernanceWorkspaceChangeRecord[];
        try {
          workspaceChanges = await withLifecycleStageTelemetry(
            {
              ...environmentPackage.scope,
              packageSnapshotId: environmentPackage.snapshotId,
              workerKind: environmentPackage.agent.runtimeKind,
              stage: 'collection',
            },
            () => this.backend.collectWorkspaceChanges(environmentPackage.snapshotId, true)
          );
        } catch (error) {
          return await rejectAfterWorkerJournal(error, () =>
            endWorkerTurnJournalStep(
              store,
              workspaceDb,
              captureJournal,
              error instanceof PreservedWorkspaceCaptureRefusal ? 'failed' : 'unknown'
            )
          );
        }
        // An uncertain result acknowledgement leaves its original intent for recovery.
        await endWorkerTurnJournalStep(store, workspaceDb, captureJournal, 'completed');
        collectionJournal = await beginWorkerTurnJournalStep(
          store,
          workspaceDb,
          environmentPackage.scope.turnId,
          'collect',
          { ...collectionCarriage, operation: 'worker.collect.publication' },
          backendLifecycle.session && this.coreDb
            ? requireSchedulerExecutionAttempt(this.coreDb, backendLifecycle.session.attemptId)
            : undefined
        );
        const publishesArtifacts = Boolean(workspaceChanges.length);
        if (
          this.coreDb &&
          publishesArtifacts &&
          !currentWorkerLineageWorkspaceAuthority(
            this.coreDb,
            workerLineage,
            'artifact.write',
            true
          )
        ) {
          throw new TurnStartValidationError(
            WORKSPACE_ACCESS_DENIED.code,
            WORKSPACE_ACCESS_DENIED.message,
            WORKSPACE_ACCESS_DENIED.status
          );
        }
        await this.createWorkspaceChangeArtifacts(
          store,
          environmentPackage,
          workspaceChanges,
          workspaceDb,
          inputSnapshots,
          materializationRecords,
          recordedAt
        );
        const artifactJournal = collectionJournal;
        collectionJournal = null;
        await endWorkerTurnJournalStep(store, workspaceDb, artifactJournal, 'completed');
        // Durable output/capture publication is complete independently of physical cleanup.
        await this.cleanupBackendLifecycle(
          store,
          backendLifecycle,
          workspaceDb,
          environmentPackage,
          backendCapabilities
        );
      };
      const running = this.coreDb
        ? getControlStoreWorkerClient().runWorkerCloseout(
            this.coreDb.dataRoot,
            environmentPackage.scope.workspaceId,
            closeout
          )
        : closeout();
      if (running === null)
        throw new TurnStartValidationError(
          'workspace_access_denied',
          'Workspace access denied.',
          403
        );
      await running;
    } catch (error) {
      const pending = collectionJournal;
      if (pending)
        return await rejectAfterWorkerJournal(error, () =>
          endWorkerTurnJournalStep(store, workspaceDb, pending, 'unknown')
        );
      throw error;
    }
  }

  /** Stages release and successor captures through the same durable review and Artifact owner as Turn end. */
  public async publishWorkspaceCollections(
    store: FsStore,
    environmentPackage: AgentEnvironmentPackage,
    records: readonly WorkerGovernanceWorkspaceChangeRecord[]
  ): Promise<void> {
    const coreDb = this.coreDb;
    if (!coreDb || records.length === 0) return;
    const lineage = {
      ...environmentPackage.scope,
      packageSnapshotId: environmentPackage.snapshotId,
    };
    if (
      !currentWorkerLineageWorkspaceAuthority(coreDb, lineage, 'workspace.write', true) ||
      !currentWorkerLineageWorkspaceAuthority(coreDb, lineage, 'artifact.write', true)
    )
      throw new TurnStartValidationError(
        'workspace_access_denied',
        'Workspace access denied.',
        403
      );
    const closeout = async () => {
      const db = openAdmittedWorkspaceReadDb(coreDb.dataRoot, environmentPackage.scope.workspaceId);
      try {
        await this.createWorkspaceChangeArtifacts(
          store,
          environmentPackage,
          records,
          db,
          listWorkspaceInputSnapshots(db, environmentPackage.scope.workspaceId),
          listWorkspaceMaterializationRecords(db, environmentPackage.scope.workspaceId),
          records[0]!.review.createdAt
        );
      } finally {
        db.sqlite.close();
      }
    };
    const running = this.coreDb
      ? getControlStoreWorkerClient().runWorkerCloseout(
          this.coreDb.dataRoot,
          environmentPackage.scope.workspaceId,
          closeout
        )
      : closeout();
    if (running === null)
      throw new TurnStartValidationError(
        'workspace_access_denied',
        'Workspace access denied.',
        403
      );
    await running;
  }

  /**
   * Binds the Turn's AgentSession as the durable owner of native ready proof the backend accepts,
   * so the resume pair survives a failed Turn, a NanoCore restart, and the binding's close. With
   * that AgentSession's id the digest forms the resume pair a successor presents.
   *
   * @param store Store that owns the AgentSession.
   * @param environmentPackage Package of the live or restored Turn whose binding the backend holds.
   * @throws Error when native proof contradicts the durable digest or actual attachment provenance.
   */
  public async bindNativeHandleRecorder(
    store: FsStore,
    environmentPackage: AgentEnvironmentPackage
  ): Promise<void> {
    const agentSessionId = environmentPackage.scope.agentSessionId;
    await this.backend.bindNativeHandleRecorder?.(
      environmentPackage.snapshotId,
      (digest, retainedStorage) =>
        this.recordNativeHandleDigest(
          store,
          agentSessionId,
          digest,
          retainedStorage,
          environmentPackage.snapshotId,
          environmentPackage.scope.turnId
        )
    );
  }

  /**
   * Joins live, restored or retiring binding proof to immutable attachment without backfilling it.
   *
   * @param store Store that owns the proof-producing AgentSession.
   * @param agentSessionId Exact binding's durable AgentSession identity.
   * @param digest Ready proof accepted by that binding.
   * @param retainedStorage Actual association, work slot and generation held by that binding.
   * @param packageSnapshotId Immutable package that supplied the original binding.
   * @param turnId Turn of the live or restored recorder, when already known.
   * @throws TurnStartValidationError when immutable attachment provenance is missing or disagrees.
   */
  public async recordNativeHandleDigest(
    store: FsStore,
    agentSessionId: string,
    digest: string,
    retainedStorage: { storageRef: string; workSlotRef: string; attachmentGeneration: number },
    packageSnapshotId?: string,
    turnId?: string
  ): Promise<void> {
    const session = store.getAgentSession(agentSessionId);
    const recordedStorage = AgentSessionRetainedStorageSchema.safeParse(session.retainedStorage);
    const actualStorage = AgentSessionRetainedStorageSchema.safeParse(retainedStorage);
    const successorAttachment = this.readRefusalSuccessorAttachment(
      session,
      packageSnapshotId,
      retainedStorage,
      turnId
    );
    if (
      !recordedStorage.success ||
      !actualStorage.success ||
      (packageSnapshotId !== undefined &&
        session.environmentPackageSnapshotId !== packageSnapshotId) ||
      actualStorage.data.attachmentGeneration === undefined ||
      recordedStorage.data.storageRef !== actualStorage.data.storageRef ||
      recordedStorage.data.workSlotRef !== actualStorage.data.workSlotRef ||
      successorAttachment === false ||
      (successorAttachment === null &&
        recordedStorage.data.attachmentGeneration !== undefined &&
        recordedStorage.data.attachmentGeneration !== actualStorage.data.attachmentGeneration)
    ) {
      throw new TurnStartValidationError(
        'recovery_required',
        'Native ready proof has no matching durable retained-storage attachment.',
        409
      );
    }
    if (session.nativeHandleDigest !== digest) {
      await store.updateAgentSession(agentSessionId, {
        nativeHandleDigest: digest,
        updatedAt: this.currentTime(),
      });
    }
  }

  /** Consumes the live recovery claim under this Turn's guarded closeout. */
  private consumeRestartCleanupClaim(
    session: WorkerBackendSessionRecord,
    final: NanoHostAcceptedFinalCommitment,
    undispatchedClaim?: NanoHostUndispatchedCleanupClaim
  ): NanoHostTransferredCleanupClaim {
    const db = this.coreDb;
    const read = this.readNanoHostEnvironment;
    const opening = this.nanoHostHarnessWriter?.();
    if (!db || !read || !opening || !undispatchedClaim) throw nanoHostCloseoutHeld();
    const transferred = requireNanoHostObservation(
      db,
      (sqlite) =>
        sqlite
          .transaction(() => {
            const lease = readRetainedNanoHostSubmission(db, session.attemptId)?.lease;
            if (!lease || lease.attempt.phase !== 'closing' || lease.attempt.fenceRef) return null;
            const current = readNanoHostRecoveryLease(sqlite, lease);
            const target = getNanoHostRuntimeTarget({ sqlite }, current.session.runtimeTargetId);
            const occurrence = current.proof.cleanupOccurrence;
            const readback = readWorkerFinalEvidenceOrNull(
              inspectAcceptedNanoHostFinalInDb,
              db,
              sqlite,
              session.attemptId
            );
            if (
              !isDeepStrictEqual(current.session, session) ||
              current.session.state !== 'cleanup-pending' ||
              current.proof.physicalCleanup ||
              !target ||
              !occurrence ||
              !isDeepStrictEqual(readback, final)
            )
              return null;
            const claim = {
              lease,
              session: current.session,
              proof: current.proof,
              target,
              firstCommand: {
                kind: occurrence.firstOperation,
                requestId: occurrence.firstRequestId,
              },
              deleteRequestId: occurrence.deleteRequestId,
            };
            return undispatchedClaim.consume(opening, claim, final);
          })
          .deferred(),
      read
    );
    if (!transferred) throw nanoHostCloseoutHeld();
    return transferred;
  }

  /** Joins ordinary cleanup to the already decided grant and pins its original physical target. */
  private prepareNanoHostCloseout(lifecycle: WorkerTurnBackendLifecycle) {
    const coreDb = this.coreDb;
    const read = this.readNanoHostEnvironment;
    const commit = this.commitNanoHostCloseout;
    const session = lifecycle.session!;
    if (!coreDb || !read || !commit) throw nanoHostCloseoutHeld();
    const original = readRetainedNanoHostSubmission(coreDb, session.attemptId);
    if (!original || original.lease.attempt.phase !== 'closing' || original.lease.attempt.fenceRef)
      throw nanoHostCloseoutHeld();
    const { lease } = original;
    const readCurrent = () =>
      requireNanoHostObservation(
        coreDb,
        (sqlite) => {
          const current = readNanoHostRecoveryLease(sqlite, lease);
          const target = getNanoHostRuntimeTarget({ sqlite }, current.session.runtimeTargetId);
          if (
            !target?.ready ||
            !target.freshEmpty ||
            !target.predecessorFenced ||
            target.deploymentId !== current.session.deploymentId ||
            !isDeepStrictEqual(current.session, lifecycle.session)
          )
            throw nanoHostCloseoutHeld();
          const hasProvedCleanup = ['physical-cleaned', 'cleaned'].includes(current.session.state);
          if (
            hasProvedCleanup
              ? !readNanoHostPhysicalCleanupReceipt(sqlite, lease, target, (original) =>
                  verifyNanoHostCleanupSubmitPlacement(coreDb, sqlite, lease, original)
                )
              : target.physicalEpoch !== current.session.originPhysicalEpoch
          )
            throw nanoHostCloseoutHeld();
          return { ...current, target };
        },
        read
      );
    const { target } = readCurrent();
    const observe = () => {
      const current = readCurrent();
      const claim = lifecycle.consumedCleanupClaim?.claim;
      if (
        !isDeepStrictEqual(current.target, target) ||
        (claim &&
          current.session.state === 'cleanup-pending' &&
          (!isDeepStrictEqual(claim.lease, lease) ||
            !isDeepStrictEqual(claim.target, current.target) ||
            !isDeepStrictEqual(claim.session, current.session) ||
            !isDeepStrictEqual(claim.proof, current.proof)))
      )
        throw nanoHostCloseoutHeld();
      return current;
    };
    return {
      observe,
      advance: async (
        stage:
          | Extract<NanoHostRecoveryMutation, { kind: 'transition' }>['toState']
          | 'workspace-handoff'
          | 'cleaned',
        observedAt: string,
        expectedProof?: NanoHostWorkerRecoveryState,
        cleanupResult?: NanoHostWorkspaceCleanupProof
      ) => {
        const { session, proof } = observe();
        if (expectedProof && !isDeepStrictEqual(proof, expectedProof)) throw nanoHostCloseoutHeld();
        const expected = { lease, expectedSession: session, expectedRecovery: proof, observedAt };
        const result = await commit(
          stage === 'workspace-handoff'
            ? { ...expected, kind: stage }
            : stage === 'cleaned'
              ? { ...expected, kind: 'finish-cleanup' }
              : {
                  ...expected,
                  kind: 'transition',
                  toState: stage,
                  target,
                  ...(cleanupResult ? { cleanupResult } : {}),
                }
        );
        if (
          result.state !== 'ready' ||
          result.value.attemptId !== session.attemptId ||
          result.value.backendSessionId !== session.backendSessionId ||
          (stage === 'workspace-handoff'
            ? result.value.workspaceHandoffState !== 'complete'
            : result.value.state !== stage)
        )
          throw nanoHostCloseoutHeld();
        return result.value;
      },
    };
  }

  /** A successor ready proof must use the exact selected package and its attached writer. */
  private readRefusalSuccessorAttachment(
    session: ReturnType<FsStore['getAgentSession']>,
    packageSnapshotId: string | undefined,
    storage: { storageRef: string; workSlotRef: string; attachmentGeneration: number },
    turnId?: string
  ): boolean | null {
    const db = this.coreDb;
    if (!db || !packageSnapshotId || session.environmentPackageSnapshotId !== packageSnapshotId)
      return null;
    if (turnId && session.threadId) {
      const originals = listSchedulerExecutionAttemptsForTurn(db, {
        workspaceId: session.workspaceId,
        threadId: session.threadId,
        turnId,
      }).filter((attempt) => !isSchedulerExecutionBusyRefusal(attempt));
      const original = originals[0];
      // A sole original attempt has no predecessor. Its own receipt ACK can still be pending.
      if (
        originals.length === 1 &&
        original?.backendId === 'nanohost' &&
        original.agentSessionId === session.id &&
        original.inputRef === packageSnapshotId
      )
        return null;
    }
    const read = this.readNanoHostEnvironment;
    if (!read) return false;
    const placement = read((sqlite) =>
      getWorkerBackendSessionByPackage({ sqlite }, packageSnapshotId)
    );
    if (placement.state !== 'ready') return false;
    const original = placement.value;
    if (!original) return null;
    const attempt = requireSchedulerExecutionAttempt(db, original.attemptId);
    if (!readReleasedSandboxRefusalPredecessor(db, attempt, attempt.attemptId)) return null;
    if (
      original.workspaceId !== session.workspaceId ||
      original.threadId !== session.threadId ||
      original.agentSessionId !== session.id ||
      original.packageSnapshotId !== packageSnapshotId
    )
      return false;
    const evidence = read((sqlite) => ({
      target: getNanoHostRuntimeTarget({ sqlite }, original.runtimeTargetId),
      hold: getWorkerStorageBindingForSandbox({ sqlite }, original),
    }));
    if (evidence.state !== 'ready') return false;
    const { target, hold } = evidence.value;
    return (
      target?.deploymentId === original.deploymentId &&
      target.physicalEpoch === original.originPhysicalEpoch &&
      target.ready &&
      attempt.bindingRef === original.sandboxBindingRef &&
      attempt.inputRef === packageSnapshotId &&
      hold?.state === 'attached' &&
      hold.deploymentId === original.deploymentId &&
      hold.runtimeTargetId === original.runtimeTargetId &&
      hold.workspaceId === session.workspaceId &&
      hold.currentThreadId === session.threadId &&
      hold.currentAgentSessionId === session.id &&
      hold.currentWorkSlotRef === storage.workSlotRef &&
      hold.storageRef === storage.storageRef &&
      hold.attachmentGeneration === storage.attachmentGeneration
    );
  }

  /**
   * Physically cleans one exact backend identity and atomically projects only proven success.
   *
   * @param lifecycle Exact physical identity and optional durable Core state.
   * @param workspaceDb Optional product workspace projection target.
   * @param environmentPackage Immutable package that owns the session.
   * @param backendCapabilities Backend identity captured before materialization.
   * @param failedCloseout Whether product closeout failed and native session reuse is forbidden.
   * @param resumeAbandonedCapture Whether the accepted final owns the original disposed capture.
   * @param unenqueued Exact evidence from the original submit owner before it entered the queue.
   * @returns Promise settled after physical cleanup and durable projection.
   * @throws Error when physical cleanup, lifecycle transition, or workspace projection fails.
   */
  private async cleanupBackendLifecycle(
    store: FsStore,
    lifecycle: WorkerTurnBackendLifecycle,
    workspaceDb: WorkspaceDb | null,
    environmentPackage: AgentEnvironmentPackage,
    backendCapabilities: WorkerGovernanceBackendCapabilities,
    failedCloseout = false,
    resumeAbandonedCapture = false,
    unenqueued?: NanoHostUnenqueuedTurnStart
  ): Promise<void> {
    if (lifecycle.session && this.readNanoHostEnvironment) {
      const expected = lifecycle.session;
      const current = this.readNanoHostEnvironment((sqlite) =>
        getWorkerBackendSession({ sqlite }, expected.attemptId)
      );
      if (
        current.state !== 'ready' ||
        !current.value ||
        current.value.backendSessionId !== expected.backendSessionId
      )
        throw new Error('Admitted NanoHost cleanup owner is unavailable.');
      assertRestoredSession(environmentPackage, current.value, lifecycle.identity);
      lifecycle.session = current.value;
      lifecycle.physicalCleanedAt = current.value.physicalCleanedAt;
      lifecycle.workspaceHandoffState = current.value.workspaceHandoffState;
    }
    if (lifecycle.session?.state === 'cleaned') return;
    const originalState = lifecycle.session?.state;
    const preparation =
      failedCloseout &&
      this.coreDb &&
      lifecycle.session &&
      this.cleanupPreparation &&
      this.readNanoHostEnvironment?.((sqlite) => {
        const attempt = requireSchedulerExecutionAttempt(
          this.coreDb!,
          lifecycle.session!.attemptId
        );
        return readNanoHostCleanupOnly(sqlite, attempt) ? attempt : null;
      });
    const unusedAttempt = preparation && preparation.state === 'ready' ? preparation.value : null;
    const adoptPreparation =
      unusedAttempt && this.cleanupPreparation
        ? (finish = false) =>
            this.cleanupPreparation!(
              unusedAttempt,
              () => this.isTurnExecutionActive(unusedAttempt.turnId),
              () => this.currentTime(),
              finish,
              undefined,
              unenqueued
            )
        : null;
    if (unenqueued && !adoptPreparation) throw nanoHostCloseoutHeld();
    if (adoptPreparation) {
      if (!workspaceDb || workspaceDb.workspaceId !== unusedAttempt!.workspaceId)
        throw nanoHostCloseoutHeld();
      const preparationResult = await adoptPreparation();
      if (preparationResult === 'untouched-resident') return;
      lifecycle.session = preparationResult;
      lifecycle.physicalCleanedAt = lifecycle.session.physicalCleanedAt;
    }
    const closeout =
      !adoptPreparation && lifecycle.session && this.readNanoHostEnvironment
        ? this.prepareNanoHostCloseout(lifecycle)
        : null;
    if (
      closeout &&
      (!workspaceDb ||
        workspaceDb.dataRoot !== this.coreDb!.dataRoot ||
        workspaceDb.workspaceId !== lifecycle.session!.workspaceId ||
        (lifecycle.session!.state === 'cleanup-pending' && !lifecycle.consumedCleanupClaim) ||
        lifecycle.session!.state === 'cleanup-failed')
    )
      throw nanoHostCloseoutHeld();

    const advance = async (
      state: 'cleanup-pending' | 'cleanup-failed' | 'physical-cleaned' | 'cleaned',
      observedAt?: string,
      expectedProof?: NanoHostWorkerRecoveryState,
      cleanupResult?: NanoHostWorkspaceCleanupProof
    ) => {
      const session = lifecycle.session!;
      lifecycle.session = closeout
        ? await closeout.advance(
            state,
            observedAt ?? this.currentTime(),
            expectedProof,
            cleanupResult
          )
        : await transitionWorkerBackendSessionState(this.coreDb!, {
            fromState: session.state,
            attemptId: session.attemptId,
            ...(observedAt ? { now: () => observedAt } : this.now ? { now: this.now } : {}),
            toState: state,
          });
    };

    // A live materialize refusal plus successful physical cleanup proves the unpublished handoff boundary.
    // Restart must derive its own exact proof instead of reconstructing this fact.
    const materializationNotPublished = failedCloseout && originalState === 'materializing';
    if (!lifecycle.physicalCleanedAt) {
      if (lifecycle.session && lifecycle.session.state !== 'cleanup-pending')
        await advance('cleanup-pending');

      if (!workspaceDb) throw new Error('Worker cleanup requires its native journal owner.');
      const cleanupJournal = await beginWorkerTurnJournalStep(
        store,
        workspaceDb,
        environmentPackage.scope.turnId,
        'inspect-cleanup',
        undefined,
        lifecycle.session && this.coreDb
          ? requireSchedulerExecutionAttempt(this.coreDb, lifecycle.session.attemptId)
          : undefined
      );
      const workspaceProof = closeout
        ? NanoHostWorkspaceCleanupProofSchema.parse({
            kind: 'workspace-cleaned',
            step: { execution: cleanupJournal.execution.ref, stepId: cleanupJournal.stepId },
            invocationId: cleanupJournal.control.invocationId,
          })
        : undefined;
      if (workspaceProof)
        requireNanoHostCleanupInspection(workspaceDb, workspaceProof, lifecycle.session!, 'intent');
      const pendingProof = closeout?.observe().proof;
      try {
        await withLifecycleStageTelemetry(
          {
            ...environmentPackage.scope,
            packageSnapshotId: environmentPackage.snapshotId,
            workerKind: environmentPackage.agent.runtimeKind,
            stage: 'cleanup.release',
          },
          async () => {
            const transferred = lifecycle.consumedCleanupClaim;
            if (transferred) {
              if (!closeout || !this.cleanupTransferred) throw nanoHostCloseoutHeld();
              const result = await this.cleanupTransferred(lifecycle.identity, {
                target: transferred.claim.target,
                assertCurrent: () => {
                  closeout.observe();
                },
                admit: transferred.admit,
              });
              if (result.kind !== 'deleted' || !transferred.admittedDelete(result.requestId))
                throw nanoHostCloseoutHeld();
            } else if (failedCloseout) {
              await this.backend.cleanupSession(lifecycle.identity, {
                failedCloseout: true,
                ...(resumeAbandonedCapture && closeout && originalState === 'launching'
                  ? { resumeAbandonedCapture: true as const }
                  : {}),
              });
            } else {
              await this.backend.cleanupSession(lifecycle.identity);
            }
          }
        );
      } catch (error) {
        if (lifecycle.session?.state === 'cleanup-pending')
          await advance('cleanup-failed', undefined, pendingProof);
        await endWorkerTurnJournalStep(
          store,
          workspaceDb,
          cleanupJournal,
          error instanceof WorkspaceCaptureRecoveryRequired ? 'failed' : 'unknown'
        );
        throw error;
      }
      await endWorkerTurnJournalStep(store, workspaceDb, cleanupJournal, 'completed', [
        lifecycle.identity.backendSessionId,
      ]);

      const observedAt = this.currentTime();
      if (lifecycle.session?.state === 'cleanup-pending') {
        if (workspaceProof)
          requireNanoHostCleanupInspection(
            workspaceDb,
            workspaceProof,
            lifecycle.session,
            'completed'
          );
        await advance('physical-cleaned', observedAt, pendingProof, workspaceProof);
        lifecycle.physicalCleanedAt = lifecycle.session.physicalCleanedAt;
      } else {
        lifecycle.physicalCleanedAt = observedAt;
      }
    }

    if (workspaceDb) {
      const projection = await projectWorkerBackendCleanup(workspaceDb, {
        agentSessionId: environmentPackage.scope.agentSessionId,
        backendSessionId: lifecycle.identity.backendSessionId,
        backendType: backendCapabilities.kind,
        backendVersion: backendCapabilities.version ?? null,
        completedAt: lifecycle.physicalCleanedAt!,
        environmentPackage,
        outcome: 'succeeded',
        packageSnapshotId: environmentPackage.snapshotId,
        placement: 'local',
        threadId: environmentPackage.scope.threadId,
        turnId: environmentPackage.scope.turnId,
        workerImage: lifecycle.session
          ? workerBackendImageIdentity(lifecycle.session.backendLineage)
          : workerBackendImageIdentity(
              normalizeUnanchoredReferenceLineage(environmentPackage.runtime.image)
            ),
        workspaceHandoffState: lifecycle.workspaceHandoffState,
        materializationNotPublished,
        workspaceId: environmentPackage.scope.workspaceId,
      });
      if ((closeout || adoptPreparation) && !projection.workspaceHandoffComplete)
        throw nanoHostCloseoutHeld();
      if (adoptPreparation) {
        const preparationResult = await adoptPreparation(true);
        if (preparationResult === 'untouched-resident') throw nanoHostCloseoutHeld();
        lifecycle.session = preparationResult;
        lifecycle.workspaceHandoffState = lifecycle.session.workspaceHandoffState;
        return;
      }
      if (
        lifecycle.session?.workspaceHandoffState === 'pending' &&
        projection.workspaceHandoffComplete
      ) {
        lifecycle.session = closeout
          ? await closeout.advance('workspace-handoff', this.currentTime())
          : await markWorkerBackendWorkspaceHandoffComplete(this.coreDb!, {
              attemptId: lifecycle.session.attemptId,
              ...(this.now ? { now: this.now } : {}),
            });
      }
    }

    if (lifecycle.session?.state === 'physical-cleaned' && workspaceDb) await advance('cleaned');
  }

  /**
   * Emits the start event for one governed turn.
   *
   * @param store Store that owns the turn.
   * @param environmentPackage Package lineage.
   * @param requestId Request id.
   */
  private async emitTurnStarted(
    store: FsStore,
    environmentPackage: AgentEnvironmentPackage,
    requestId: string | null
  ): Promise<void> {
    const turnStartedEvent = await store.persistTurnEvent(environmentPackage.scope.turnId, {
      data: { status: 'running', turnId: environmentPackage.scope.turnId, type: 'turn-started' },
      event: 'turn.started',
      requestId,
      threadId: environmentPackage.scope.threadId,
      turnId: environmentPackage.scope.turnId,
      workspaceId: environmentPackage.scope.workspaceId,
    });
    store.emitTurnEvent(environmentPackage.scope.turnId, turnStartedEvent);
  }

  /**
   * Creates reviewable artifacts for worker-produced workspace change sets.
   *
   * @param store Store that owns the workspace.
   * @param environmentPackage Package lineage for the worker turn.
   * @param records Workspace change records returned by the backend.
   * @param workspaceDb Optional durable workspace database.
   * @param inputSnapshots Trusted input snapshots for the current worker package.
   * @param materializationRecords Trusted materializations for the current worker package.
   * @param recordedAt Stable durable final-status timestamp used by exact replay.
   */
  private async createWorkspaceChangeArtifacts(
    store: FsStore,
    environmentPackage: AgentEnvironmentPackage,
    records: readonly WorkerGovernanceWorkspaceChangeRecord[],
    workspaceDb: WorkspaceDb | null,
    inputSnapshots: readonly WorkspaceInputSnapshot[],
    materializationRecords: readonly WorkspaceMaterializationRecord[],
    recordedAt: string
  ): Promise<void> {
    if (records.length === 0) {
      return;
    }
    const artifactRequestId = environmentPackage.scope.requestId;
    if (!artifactRequestId) {
      throw new Error('Workspace review Artifact creation requires package request identity.');
    }

    for (const record of records) {
      const workerTurnRefs = record.changeSet.evidenceRefs
        .filter((reference) => reference.kind === 'worker')
        .map((reference) => reference.ref);
      const inputSnapshot = inputSnapshots.find(
        (snapshot) => snapshot.id === record.changeSet.inputSnapshotId
      );
      const materializationRecord = materializationRecords.find(
        (materialization) => materialization.id === record.changeSet.materializationRecordId
      );
      if (
        record.changeSet.workspaceId !== environmentPackage.scope.workspaceId ||
        record.review.workspaceId !== environmentPackage.scope.workspaceId ||
        record.review.changeSetId !== record.changeSet.id ||
        workerTurnRefs.length !== 1 ||
        workerTurnRefs[0] !== environmentPackage.scope.turnId ||
        (workspaceDb &&
          (!inputSnapshot ||
            inputSnapshot.resourceId !== record.changeSet.resourceId ||
            !materializationRecord ||
            materializationRecord.inputSnapshotId !== inputSnapshot.id ||
            materializationRecord.workspaceId !== environmentPackage.scope.workspaceId))
      ) {
        throw new Error(`Workspace review lineage mismatch: ${record.review.id}`);
      }

      const timestamp = recordedAt;
      const artifactId = deriveEntityId('ar', [
        'workspace_changes',
        environmentPackage.scope.turnId,
        record.review.id,
      ]);
      // Git sources publish through selected vendor MCP; retained output is evidence, never an apply prerequisite.
      const gitSource =
        environmentPackage.workspace?.inputs.some(
          (input) => input.id === record.changeSet.resourceId && input.source.kind === 'git'
        ) ?? false;
      const patchBytes = record.patchPayload
        ? workspaceSyncReviewPatchBytes(record.patchPayload)
        : null;
      const patchDigest = patchBytes
        ? `sha256:${createHash('sha256').update(patchBytes).digest('hex')}`
        : null;
      const gitPatchIsValid =
        record.changeSet.strategy !== 'git' ||
        Boolean(
          record.changeSet.patch &&
            record.patchPayload &&
            record.changeSet.patch.digest === record.patchPayload.digest &&
            record.changeSet.patch.bytes === record.patchPayload.bytes &&
            patchDigest === record.patchPayload.digest &&
            patchBytes?.byteLength === record.patchPayload.bytes
        );
      const filesystemApplyIsValid =
        record.changeSet.strategy !== 'filesystem' ||
        Boolean(
          record.filesystemApply &&
            record.filesystemApply.before.workspaceId === record.changeSet.workspaceId &&
            record.filesystemApply.before.resourceId === record.changeSet.resourceId &&
            record.filesystemApply.before.contentDigest === record.changeSet.base.contentDigest
        );
      const actionabilityFailures = [
        record.review.status !== 'pending' ? 'review_not_pending' : null,
        record.changeSet.strategy === 'git' && record.review.staging.strategy !== 'git_worktree'
          ? 'git_staging_invalid'
          : null,
        record.changeSet.strategy === 'git' && record.filesystemApply !== null
          ? 'git_filesystem_apply_present'
          : null,
        record.changeSet.strategy === 'filesystem' &&
        record.review.staging.strategy !== 'filesystem_staging'
          ? 'filesystem_staging_invalid'
          : null,
        record.changeSet.strategy === 'filesystem' && record.review.staging.branch !== null
          ? 'filesystem_branch_present'
          : null,
        record.changeSet.strategy === 'filesystem' && record.patchPayload !== null
          ? 'filesystem_patch_payload_present'
          : null,
        record.changeSet.strategy === 'filesystem' && record.changeSet.patch !== null
          ? 'filesystem_patch_reference_present'
          : null,
        workspaceDb && inputSnapshot?.strategy !== record.changeSet.strategy
          ? 'input_strategy_mismatch'
          : null,
        workspaceDb && materializationRecord?.strategy !== record.changeSet.strategy
          ? 'materialization_strategy_mismatch'
          : null,
        workspaceDb && !isDeepStrictEqual(inputSnapshot?.base, record.changeSet.base)
          ? 'input_base_mismatch'
          : null,
        workspaceDb && !isDeepStrictEqual(materializationRecord?.base, record.changeSet.base)
          ? 'materialization_base_mismatch'
          : null,
        !gitPatchIsValid ? 'git_patch_invalid' : null,
        !filesystemApplyIsValid ? 'filesystem_apply_invalid' : null,
      ].filter((reason): reason is string => reason !== null);
      if (actionabilityFailures.length > 0) {
        const reasons = actionabilityFailures.join(', ');
        const prefix = `Workspace review is not actionable (${reasons}): ${record.review.id}`;
        throw new Error(prefix);
      }
      const item = {
        artifactId,
        changeSet: record.changeSet,
        patchPayload: record.patchPayload,
        review: record.review,
      };
      let artifactCreated = false;
      /** Awaits the immutable Artifact before the original whole review publication. */
      const persistRecord = async (stagedItem: typeof item): Promise<void> => {
        const body = JSON.stringify(
          {
            changeSet: stagedItem.changeSet,
            patchPayload: stagedItem.patchPayload,
            ...(gitSource ? {} : { review: stagedItem.review }),
          },
          null,
          2
        );
        const existingArtifact = store
          .listArtifacts(environmentPackage.scope.workspaceId)
          .find((candidate) => candidate.id === artifactId);
        const artifact = {
          id: artifactId,
          workspaceId: environmentPackage.scope.workspaceId,
          threadId: environmentPackage.scope.threadId,
          turnId: environmentPackage.scope.turnId,
          kind: 'diff',
          title: gitSource ? 'Git work evidence' : 'Workspace changes ready for review',
          status: 'ready',
          summary: stagedItem.review.riskSummary,
          version: 1,
          content: { format: 'json', body },
          contentDigest: `sha256:${createHash('sha256').update(body, 'utf8').digest('hex')}`,
          lastMutationRequestId: artifactRequestId,
          origin: {
            kind: 'turn-output',
            requestId: artifactRequestId,
            threadId: environmentPackage.scope.threadId,
            turnId: environmentPackage.scope.turnId,
          },
          createdAt: existingArtifact?.createdAt ?? timestamp,
          updatedAt: existingArtifact?.updatedAt ?? timestamp,
        } as const;
        // The earlier Artifact is immutable; reject its exact replay conflict before any stage write.
        if (existingArtifact && !isDeepStrictEqual(existingArtifact, artifact)) {
          throw new Error(`Workspace review artifact replay conflict: ${artifactId}`);
        }

        if (!existingArtifact) {
          await store.createArtifact(artifact);
          artifactCreated = true;
        }
        if (workspaceDb && (record.filesystemApply || !gitSource)) {
          await publishWorkspaceStageReview(workspaceDb, {
            workspaceId: workspaceDb.workspaceId,
            staging: record.filesystemApply
              ? {
                  before: record.filesystemApply.before,
                  changeSetId: stagedItem.changeSet.id,
                  createdAt: timestamp,
                  reviewId: stagedItem.review.id,
                  stagingRootPath: record.filesystemApply.stagingRootPath,
                  targetRootPath: record.filesystemApply.targetRootPath,
                  workspaceId: stagedItem.review.workspaceId,
                }
              : null,
            review: gitSource
              ? null
              : {
                  item: stagedItem,
                  producer: {
                    actor: {
                      kind: 'agent',
                      id: environmentPackage.agent.agentId,
                      responsibleUserId: responsibleUserIdForActor(
                        environmentPackage.scope.triggerActor
                      ),
                    },
                    agentId: environmentPackage.agent.agentId,
                    agentSessionId: environmentPackage.scope.agentSessionId,
                    requestId: artifactRequestId,
                    threadId: environmentPackage.scope.threadId,
                    turnId: environmentPackage.scope.turnId,
                  },
                },
          });
        }
      };
      await persistRecord(item);
      if (artifactCreated) {
        const artifactItem = store
          .listThreadItems(environmentPackage.scope.workspaceId, environmentPackage.scope.threadId)
          .find(
            (candidate) =>
              candidate.type === 'artifact-reference' &&
              candidate.artifactId === artifactId &&
              candidate.artifactVersion === 1 &&
              candidate.lastMutationRequestId === artifactRequestId
          );
        if (!artifactItem) {
          throw new Error(`Workspace review Artifact reference is missing: ${artifactId}`);
        }
        await this.emitImportedRecords(store, environmentPackage, artifactRequestId, {
          artifactIds: [artifactId],
          itemIds: [artifactItem.id],
        });
      }
    }
  }

  /**
   * Opens the workspace-scoped database used by workspace synchronization records.
   *
   * @param workspaceId Workspace id that owns the records.
   * @returns Workspace database handle, or null when durable storage is disabled.
   */
  private openWorkspaceDb(workspaceId: string): WorkspaceDb | null {
    if (!this.coreDb) {
      return null;
    }

    return openAdmittedWorkspaceReadDb(this.coreDb.dataRoot, workspaceId);
  }

  /**
   * Emits created and completed events for one item.
   *
   * @param store Store that owns the turn.
   * @param environmentPackage Package lineage.
   * @param requestId Request id.
   * @param item Item to emit.
   */
  private async emitItemCreatedAndCompleted(
    store: FsStore,
    environmentPackage: AgentEnvironmentPackage,
    requestId: string | null,
    item: Awaited<ReturnType<FsStore['createItem']>>
  ): Promise<void> {
    const itemCreatedEvent = await store.publishSettledTurnEvent(environmentPackage.scope.turnId, {
      data: { item, type: 'item-created' },
      event: 'item.created',
      requestId,
      threadId: environmentPackage.scope.threadId,
      turnId: environmentPackage.scope.turnId,
      workspaceId: environmentPackage.scope.workspaceId,
    });
    store.emitTurnEvent(environmentPackage.scope.turnId, itemCreatedEvent);
    const itemCompletedEvent = await store.publishSettledTurnEvent(
      environmentPackage.scope.turnId,
      {
        data: { item, itemId: item.id, type: 'item-completed' },
        event: 'item.completed',
        requestId,
        threadId: environmentPackage.scope.threadId,
        turnId: environmentPackage.scope.turnId,
        workspaceId: environmentPackage.scope.workspaceId,
      }
    );
    store.emitTurnEvent(environmentPackage.scope.turnId, itemCompletedEvent);
  }

  /**
   * Emits an AgentSession update event.
   *
   * @param store Store that owns the turn.
   * @param environmentPackage Package lineage.
   * @param requestId Request id.
   * @param agentSession AgentSession record.
   */
  private async emitAgentSession(
    store: FsStore,
    environmentPackage: AgentEnvironmentPackage,
    requestId: string | null,
    agentSession: Awaited<ReturnType<FsStore['createAgentSession']>>
  ): Promise<void> {
    const agentSessionUpdatedEvent = await store.publishSettledTurnEvent(
      environmentPackage.scope.turnId,
      {
        data: { agentSession, type: 'agent-session-updated' },
        event: 'agent.session.updated',
        requestId,
        threadId: environmentPackage.scope.threadId,
        turnId: environmentPackage.scope.turnId,
        workspaceId: environmentPackage.scope.workspaceId,
      }
    );
    store.emitTurnEvent(environmentPackage.scope.turnId, agentSessionUpdatedEvent);
  }

  /**
   * Emits events for records imported from worker transcript files.
   *
   * @param store Store that owns the turn.
   * @param environmentPackage Package lineage.
   * @param requestId Request id.
   * @param importResult Imported canonical record ids.
   */
  private async emitImportedRecords(
    store: FsStore,
    environmentPackage: AgentEnvironmentPackage,
    requestId: string | null,
    importResult: { itemIds: string[]; artifactIds: string[] }
  ): Promise<void> {
    const threadItems = store.listThreadItems(
      environmentPackage.scope.workspaceId,
      environmentPackage.scope.threadId
    );

    for (const itemId of importResult.itemIds) {
      const item = threadItems.find((candidate) => candidate.id === itemId);

      if (item) {
        await this.emitItemCreatedAndCompleted(store, environmentPackage, requestId, item);
      }
    }
    for (const artifactId of importResult.artifactIds) {
      const artifact = store.getArtifact(environmentPackage.scope.workspaceId, artifactId);
      const artifactCreatedEvent = await store.publishSettledTurnEvent(
        environmentPackage.scope.turnId,
        {
          data: { artifact, type: 'artifact-created' },
          event: 'artifact.created',
          requestId,
          threadId: environmentPackage.scope.threadId,
          turnId: environmentPackage.scope.turnId,
          workspaceId: environmentPackage.scope.workspaceId,
        }
      );
      store.emitTurnEvent(environmentPackage.scope.turnId, artifactCreatedEvent);
    }
  }

  /**
   * Projects one accepted worker-control final status through the canonical Turn owners.
   *
   * @param store Store that owns the Turn and AgentSession.
   * @param turnScope Turn whose ids scope the terminal records.
   * @param agentSessionId Exact worker AgentSession.
   * @param requestId Worker command request id.
   * @param accepted Durable worker-control final status.
   * @param packageSnapshotId Exact package whose last inference call may explain failure.
   * @param attemptId Exact live or restored attempt whose outcome was accepted.
   * @throws Error when the accepted status has no supported canonical StopReason.
   */
  private async recordAcceptedWorkerOutcome(
    store: FsStore,
    turnScope: ReturnType<FsStore['getTurnById']>,
    agentSessionId: string,
    requestId: string | null,
    accepted: AcceptedWorkerFinalStatus,
    packageSnapshotId: string | null,
    attemptId: string
  ): Promise<void> {
    if (!this.coreDb) throw new Error('Worker outcome requires its Core attempt.');
    const attempt = requireSchedulerExecutionAttempt(this.coreDb, attemptId);
    if (
      attempt.workspaceId !== workspaceIdForOwner(turnScope.owner) ||
      attempt.threadId !== turnScope.threadId ||
      attempt.turnId !== turnScope.id ||
      attempt.agentSessionId !== agentSessionId ||
      attempt.inputRef !== packageSnapshotId
    )
      throw new Error('Worker outcome conflicts with its Core attempt.');
    if (attempt.terminalCause === 'sandbox-release-refusal')
      throw new Error('The retired attempt cannot publish the Turn outcome.');
    const terminalCause = attempt.terminalCause;
    const cancellationWon = terminalCause === 'turn-cancelled';
    // Native final evidence proves stop; the exact attempt's durable cause owns product meaning.
    const stopReason = canonicalStopReasonForAcceptedWorkerFinalStatus(accepted, terminalCause);
    // Closeout already closed a binding it could not prove reusable; one that survives keeps its
    // AgentSession current, because an unsuccessful Turn does not by itself end the conversation.
    const agentSessionRetained =
      this.backend.readThreadAgentSessionBinding?.({
        threadId: turnScope.threadId,
        workspaceId: workspaceIdForOwner(turnScope.owner),
      })?.agentSessionId === agentSessionId;
    if (
      stopReason === 'completed' ||
      stopReason === 'length' ||
      stopReason === 'budget_exhausted'
    ) {
      await this.completeTurn(store, turnScope, agentSessionId, requestId, stopReason, attemptId);
      return;
    }
    if (stopReason === 'aborted') {
      await terminalizeGovernedWorkerTurn({
        agentSessionId,
        agentSessionRetained,
        completedAt: this.currentTime(),
        errorCode:
          terminalCause === 'observation_limit_reached'
            ? 'observation_limit_reached'
            : 'worker_governance_turn_cancelled',
        message:
          terminalCause === 'observation_limit_reached'
            ? 'Worker execution reached its observation collection limit.'
            : cancellationWon
              ? 'Worker execution was interrupted.'
              : 'Worker reported an aborted terminal status.',
        outcome: turnStatusForCanonicalWorkerStopReason(stopReason),
        requestId,
        store,
        turnId: turnScope.id,
        attemptId,
      });
      return;
    }
    if (accepted.status === 'failed') {
      // The admitted map already fits the 64 KiB control envelope; preserve it exactly for operator diagnosis.
      console.error(
        JSON.stringify({
          event: 'worker.turn.failed',
          turnId: turnScope.id,
          status: accepted.status,
          diagnostics: accepted.diagnostics ?? {},
        })
      );
    }
    let inferenceDetail = '';
    let unsupportedInference = false;
    const workspaceDb = packageSnapshotId
      ? this.openWorkspaceDb(workspaceIdForOwner(turnScope.owner))
      : null;
    try {
      const lastInference =
        workspaceDb && packageSnapshotId
          ? listWorkspaceCapabilityCalls(
              workspaceDb,
              workspaceIdForOwner(turnScope.owner)
            ).findLast(
              (call) =>
                call.serviceRef === 'worker-inference-gateway' &&
                call.threadId === turnScope.threadId &&
                call.turnId === turnScope.id &&
                call.agentSessionId === agentSessionId &&
                call.packageSnapshotId === packageSnapshotId
            )
          : undefined;
      if (
        lastInference?.status === 'failed' &&
        (lastInference.errorCode === 'worker_inference_stream_failed' ||
          lastInference.errorCode === 'gateway_stream_failed' ||
          lastInference.errorCode === 'provider_stream_truncated' ||
          lastInference.errorCode === 'provider_stream_failed')
      ) {
        inferenceDetail = ' Last worker inference stream failed before completion.';
      }
      unsupportedInference =
        lastInference?.status === 'failed' &&
        lastInference.errorCode === 'unsupported_gateway_feature';
    } finally {
      workspaceDb?.sqlite.close();
    }
    if (unsupportedInference) {
      // Project only the known Gateway category, never the request or bridge feature text.
      await terminalizeGovernedWorkerTurn({
        agentSessionId,
        agentSessionRetained,
        completedAt: this.currentTime(),
        errorCode: 'unsupported_gateway_feature',
        message:
          'The Gateway cannot preserve the requested features for the selected model route. Choose a compatible model route and start a new Task in the same Thread to continue its native conversation. If you need a fresh native conversation, start the Task in a new Thread.',
        outcome: 'failed',
        requestId,
        store,
        turnId: turnScope.id,
      });
      return;
    }
    // Both live and reopened closeout consume the same admitted, product-safe cause.
    const cause =
      accepted.diagnostics?.failureCause?.trim() || accepted.diagnostics?.native?.trim();
    const failure = new Error(
      cause || `Worker reported terminal status: ${accepted.status}.${inferenceDetail}`
    );
    await this.failTurn(
      store,
      turnScope,
      agentSessionId,
      requestId,
      failure,
      failure,
      agentSessionRetained,
      attemptId
    );
  }

  /**
   * Completes one turn after successful transcript import.
   *
   * @param store Store that owns the turn.
   * @param turnScope Turn whose ids scope the terminal records.
   * @param agentSessionId AgentSession completed by the turn.
   * @param requestId Request id.
   * @param stopReason Canonical successful terminal reason.
   */
  private async completeTurn(
    store: FsStore,
    turnScope: ReturnType<FsStore['getTurnById']>,
    agentSessionId: string,
    requestId: string | null,
    stopReason: Extract<StopReason, 'budget_exhausted' | 'completed' | 'length'> = 'completed',
    attemptId?: string
  ): Promise<void> {
    const completedAt = this.currentTime();
    const projection = {
      id: agentSessionId,
      message: null,
      status: 'idle' as const,
      updatedAt: completedAt,
    };
    const composeSession = Boolean(store.getDataRoot());
    const { id: _id, ...sessionPatch } = projection;
    const agentSession = composeSession
      ? { ...store.getAgentSession(agentSessionId), ...projection }
      : await store.updateAgentSession(agentSessionId, sessionPatch);
    const sessionEvent = {
      data: { agentSession, type: 'agent-session-updated' as const },
      event: 'agent.session.updated' as const,
      requestId,
      threadId: turnScope.threadId,
      turnId: turnScope.id,
      workspaceId: workspaceIdForOwner(turnScope.owner),
    };
    // The Session, preceding event and outcome share one timestamp and native commit.
    const turn = await store.completeTurn(
      turnScope.id,
      { completedAt, error: null, status: 'completed' },
      {
        ...(await this.readTerminalPublication(store, turnScope.id, 'completed', attemptId)),
        ...(composeSession ? { agentSession: projection } : {}),
        precedingEvents: [sessionEvent],
        requestId,
        stopReason,
      }
    );
    const retainedSessionEvent = store
      .getTurnEvents(turnScope.id)
      .findLast(
        (event) =>
          event.data.type === 'agent-session-updated' &&
          event.data.agentSession.id === agentSessionId &&
          event.data.agentSession.updatedAt === completedAt
      );
    if (!retainedSessionEvent)
      throw new Error('Worker terminal Session event was not acknowledged.');
    const agentSessionUpdatedEvent = await store.publishSettledTurnEvent(
      turnScope.id,
      retainedSessionEvent
    );
    const turnCompletedEvent = await store.publishSettledTurnEvent(turnScope.id, {
      data: { stopReason, turn, type: 'turn-completed' },
      event: 'turn.completed',
      requestId,
      threadId: turnScope.threadId,
      turnId: turnScope.id,
      workspaceId: workspaceIdForOwner(turnScope.owner),
    });
    // Completion and cleanup preparation finish before the synchronous notification tail.
    store.emitTurnEvent(turnScope.id, agentSessionUpdatedEvent);
    store.emitTurnEvent(turnScope.id, turnCompletedEvent);
  }

  /** Reads the original native terminal descriptors without creating missing execution history. */
  private async readTerminalPublication(
    store: FsStore,
    turnId: string,
    outcome: 'completed' | 'failed' | 'cancelled' | 'interrupted' = 'completed',
    attemptId?: string
  ): Promise<TerminalTurnPublication> {
    if (!this.coreDb) throw new Error('Worker terminal journal requires Core lineage.');
    const turn = store.getTurnById(turnId);
    const workspaceId = workspaceIdForOwner(turn.owner);
    // Preparing a terminal tuple reads authority; only its worker commit can write it.
    const reader = openControlStoreProductReadHandle(
      workspaceDbPath(this.coreDb.dataRoot, workspaceId),
      turn.owner
    );
    const workspaceDb = bindWorkspaceSqlite(reader.sqlite, this.coreDb.dataRoot, workspaceId);
    try {
      return await workerTurnTerminalPublication(workspaceDb, turnId, outcome, attemptId);
    } finally {
      reader.close();
    }
  }

  /**
   * Publishes failure or the already decided cancellation without changing its race winner.
   *
   * @param store Store that owns the turn.
   * @param turnScope Turn whose ids scope the terminal records.
   * @param agentSessionId Optional AgentSession created before the failure.
   * @param requestId Request id.
   * @param error Failure reason, including cleanup errors.
   * @param primaryError Original execution failure whose safe observation survives cleanup.
   * @param agentSessionRetained Whether the backend still holds the AgentSession's reusable binding.
   * @param attemptId Exact attempt for the existing terminal publication.
   * @param message Diagnostic with publication bounds already applied to each failure.
   * @throws AggregateError when one or more terminal writes report a partial failure.
   */
  private async failTurn(
    store: FsStore,
    turnScope: ReturnType<FsStore['getTurnById']>,
    agentSessionId: string | null,
    requestId: string | null,
    error: unknown,
    primaryError: unknown = error,
    agentSessionRetained = false,
    attemptId?: string,
    message = describeWorkerTurnFailure(error)
  ): Promise<void> {
    const attempts =
      this.coreDb && agentSessionId !== null
        ? listSchedulerExecutionAttemptsForTurn(this.coreDb, {
            workspaceId: workspaceIdForOwner(turnScope.owner),
            threadId: turnScope.threadId,
            turnId: turnScope.id,
          }).filter((attempt) => attempt.agentSessionId === agentSessionId)
        : [];
    const cancellationWon = attempts.some((attempt) => attempt.terminalCause === 'turn-cancelled');
    const observationStopped =
      !cancellationWon && attempts.at(-1)?.terminalCause === 'observation_limit_reached';
    const interrupted = cancellationWon || observationStopped;
    const explanation = GitFailureExplanationSchema.safeParse(
      primaryError instanceof Error && 'explanation' in primaryError
        ? primaryError.explanation
        : undefined
    );
    await terminalizeGovernedWorkerTurn({
      agentSessionId,
      agentSessionRetained,
      ...(store.getTurnById(turnScope.id).agentSessionId
        ? {
            publication: await this.readTerminalPublication(
              store,
              turnScope.id,
              interrupted ? 'interrupted' : 'failed',
              attemptId
            ),
          }
        : {}),
      completedAt: this.currentTime(),
      errorCode: observationStopped
        ? 'observation_limit_reached'
        : cancellationWon
          ? 'worker_governance_turn_cancelled'
          : error === primaryError && primaryError instanceof WorkerReleaseIncompatibleError
            ? 'worker_release_incompatible'
            : 'worker_governance_turn_failed',
      ...(!interrupted && explanation.success ? { explanation: explanation.data } : {}),
      message: observationStopped
        ? 'Work observation collection reached its limit.'
        : cancellationWon
          ? 'Worker execution was interrupted.'
          : message,
      outcome: interrupted ? 'interrupted' : 'failed',
      requestId,
      store,
      turnId: turnScope.id,
    });
  }
}

/** Publishes the writer's closed category and commit result without native exception text. */
function describeWorkerTurnFailure(error: unknown): string {
  if (error instanceof ControlStoreWorkerError)
    return `Control database writer operation failed (${error.code}, commit ${error.commit}).`;
  return publishedErrorMessage(error, 'The governed worker turn failed.');
}

/** Identifies one redacted live Artifact collection validation failure. @param error Backend failure. @returns Whether the existing Turn boundary should return invalid_request. */
function isWorkerArtifactCollectionInvalid(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === WORKER_ARTIFACT_COLLECTION_INVALID
  );
}

/** Maps bounded Artifact import failures onto the existing public Turn-start error boundary. */
function asWorkerArtifactTurnError(error: unknown): unknown {
  if (isWorkerArtifactCollectionInvalid(error)) {
    return new TurnStartValidationError(
      'invalid_request',
      'Worker Artifact declarations or content are invalid.',
      400
    );
  }
  if (
    error instanceof ArtifactAuthorityError &&
    (error.code === 'invalid_request' || error.code === 'recovery_required')
  ) {
    return new TurnStartValidationError(error.code, error.message, error.status);
  }
  return error;
}

/** Reads the exact work-slot identity already validated into one metadata-only AEP. */
function requirePackageWorkerStorageWorkSlotRef(
  environmentPackage: AgentEnvironmentPackagePreview
): string {
  const workSlotRef = (
    environmentPackage.extensions.openkit as {
      workerStorage: { workSlotRef: string };
    }
  ).workerStorage.workSlotRef;
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(workSlotRef)) {
    throw new TurnStartValidationError(
      'recovery_required',
      'The Agent Environment Package Worker storage slot is invalid.',
      409
    );
  }
  return workSlotRef;
}

/** Verifies that the restored package, Core session, and backend plan have one authority lineage. */
function assertRestoredSession(
  environmentPackage: AgentEnvironmentPackage,
  session: WorkerBackendSessionRecord,
  identity: WorkerGovernanceBackendSessionIdentity
): void {
  const scope = environmentPackage.scope;
  if (
    session.workspaceId !== scope.workspaceId ||
    session.threadId !== scope.threadId ||
    session.turnId !== scope.turnId ||
    session.agentSessionId !== scope.agentSessionId ||
    session.packageSnapshotId !== environmentPackage.snapshotId ||
    session.backendKind !== identity.backendKind ||
    session.backendSessionId !== identity.backendSessionId ||
    session.deploymentId !== identity.deploymentId ||
    session.stagingDirectoryRef !== identity.stagingDirectoryRef ||
    session.transientProviderInstanceId !== identity.transientProviderInstanceId ||
    session.runtimeTargetId !== identity.runtimeTargetId
  ) {
    throw new Error('Restart closeout backend session does not match its immutable lineage.');
  }
}

function nanoHostCloseoutHeld(): TurnStartValidationError {
  return new TurnStartValidationError(
    'recovery_required',
    'Admitted NanoHost cleanup requires recovery.',
    409
  );
}

/** Rechecks the original Workspace inspection before contact and again before the receipt CAS. */
function requireNanoHostCleanupInspection(
  workspaceDb: WorkspaceDb,
  proof: NanoHostWorkspaceCleanupProof,
  session: WorkerBackendSessionRecord,
  state: 'intent' | 'completed'
): void {
  const db = openAdmittedWorkspaceReadDb(workspaceDb.dataRoot, workspaceDb.workspaceId);
  try {
    if (!matchesNanoHostCleanupInspection(db, proof, session, state)) throw nanoHostCloseoutHeld();
  } finally {
    db.sqlite.close();
  }
}

/** Returns reference lineage for the retained unanchored legacy cleanup projection. */
function normalizeUnanchoredReferenceLineage(
  image: AgentEnvironmentPackage['runtime']['image']
): WorkerBackendSessionRecord['backendLineage'] {
  if (image.kind !== 'reference') {
    throw new Error('NanoHost build lineage must be durably anchored before cleanup.');
  }
  return { imageRef: image.ref };
}

/**
 * Converts backend capability kinds into the public workspace synchronization vocabulary.
 *
 * @param kind Backend capability kind.
 * @returns Workspace synchronization backend kind.
 */
function toWorkspaceSynchronizationBackendKind(kind: string): WorkspaceSynchronizationBackendKind {
  if (
    kind === 'host' ||
    kind === 'openshell' ||
    kind === 'docker' ||
    kind === 'managed-sandbox' ||
    kind === 'remote-vm'
  ) {
    return kind;
  }

  if (kind === 'vm') {
    return 'remote-vm';
  }

  return 'managed-sandbox';
}

/**
 * Maps NanoCore's selected workspace cwd to the matching worker-visible path.
 *
 * @param context Turn startup context captured by NanoCore.
 * @param backend Backend selected for the Agent Environment Package.
 * @returns Worker-visible cwd when a backend path mapping exists, otherwise the original cwd.
 */
export function workerVisibleWorkspaceCwd(
  context: TurnStartRuntimeContext,
  backend: ResolveAgentEnvironmentBackendInput
): string | null {
  const workspaceCwd = context.workspaceCwd ?? null;

  if (backend.kind !== 'openshell' || !workspaceCwd) {
    return workspaceCwd;
  }

  return (
    context.workspaceRoots.find(
      (root) => root.sourceKind !== 'remote-git' && root.sourcePath === workspaceCwd
    )?.workerPath ?? workspaceCwd
  );
}

/** Selects the exact storage work slot before the immutable package is planned. */
export function workerStorageWorkSlotRef(
  choice: TurnStartRuntimeContext['workerStorageChoice'],
  workspaceId: string,
  threadId: string,
  coreDb: CoreDb | null,
  responsibleUserId: string | null,
  readNanoHost?: NanoHostEnvironmentRead
): string {
  if (choice?.kind !== 'selected') return workerStorageDefaultWorkSlotRef(workspaceId, threadId);
  const binding = coreDb
    ? requireNanoHostObservation(
        coreDb,
        (sqlite) => getWorkerStorageBinding({ sqlite }, { storageRef: choice.storageRef }),
        readNanoHost
      )
    : null;
  if (!binding || binding.workspaceId !== workspaceId || !responsibleUserId) {
    throw new TurnStartValidationError(
      'recovery_required',
      'Selected Worker storage is unavailable.',
      409
    );
  }
  return resolveWorkerStorageWorkSlotRef(binding, {
    threadId,
    responsibleUserId,
    ...(choice.reuseWorkSlotRef ? { reuseWorkSlotRef: choice.reuseWorkSlotRef } : {}),
  });
}

/** Creates only actual pre-effect obligations; the first Turn binding commits these intents atomically. */
export function prepareWorkerTurnJournalIntents(
  workspaceDb: WorkspaceDb,
  environmentPackage: AgentEnvironmentPackage,
  attempt: ReturnType<typeof requireSchedulerExecutionAttempt>,
  target: ExecutionStepControl['target'],
  predecessor?: ReturnType<typeof requireSchedulerExecutionAttempt>
): ExecutionJournalIntent[] {
  const turnId = environmentPackage.scope.turnId;
  if (
    attempt.turnId !== turnId ||
    attempt.workspaceId !== workspaceDb.workspaceId ||
    attempt.agentSessionId !== environmentPackage.scope.agentSessionId ||
    !attempt.bindingRef ||
    attempt.phase !== 'open'
  )
    throw new Error('Worker journal requires its original unexecuted admission.');
  const rows = workspaceDb.sqlite
    .prepare('SELECT id FROM control_executions WHERE work_id=?')
    .all(turnId) as { id: string }[];
  let original: ReturnType<typeof readExecutionJournalRoot> | undefined;
  if (predecessor) {
    if (rows.length !== 1) throw new Error('Successor requires one original Workspace execution.');
    const execution = {
      owner: { kind: 'workspace' as const, workspaceId: workspaceDb.workspaceId },
      executionId: rows[0]!.id,
    };
    original = readExecutionJournalRoot(workspaceDb, execution);
    const steps = workspaceDb.sqlite
      .prepare(
        `SELECT step_id AS stepId FROM control_execution_steps
       WHERE execution_id=? AND json_extract(control_json,'$.kind')='terminal-publication'`
      )
      .all(execution.executionId) as { stepId: string }[];
    const terminal =
      steps.length === 1
        ? readExecutionJournalInvocation(workspaceDb, { execution, stepId: steps[0]!.stepId })
        : null;
    if (
      original.phase !== 'open' ||
      original.definitionVersion !== WORKSPACE_WORKER_TURN_EXECUTION_DEFINITION ||
      terminal?.state !== 'cancelled' ||
      terminal.control.attemptId !== predecessor.attemptId ||
      !isDeepStrictEqual(terminal.control.outputRefs, [predecessor.fenceRef])
    )
      throw new Error('Successor requires the exact predecessor Workspace fence.');
  } else if (rows.length !== 0) {
    throw new Error('Worker journal requires its original unexecuted admission.');
  }
  const startTimeUnixNano = BigInt(Date.now()) * 1_000_000n;
  const newSpan: ExecutionJournalAdmission['span'] = {
    traceId: randomBytes(16).toString('hex'),
    spanId: randomBytes(8).toString('hex'),
    flags: 0,
    name: 'worker.turn',
    kind: 'INTERNAL',
    startTimeUnixNano,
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
  const span: ExecutionJournalAdmission['span'] = original
    ? { ...original.span, endTimeUnixNano: null }
    : newSpan;
  const admission: ExecutionJournalAdmission = {
    ref: original?.ref ?? {
      owner: { kind: 'workspace', workspaceId: workspaceDb.workspaceId },
      executionId: randomUUID(),
    },
    definitionVersion: WORKSPACE_WORKER_TURN_EXECUTION_DEFINITION,
    workId: turnId,
    fingerprint:
      original?.fingerprint ??
      commandInputHash({
        turnId,
        attemptId: attempt.attemptId,
        bindingRef: attempt.bindingRef,
        packageSnapshotId: environmentPackage.snapshotId,
      }),
    exclusionRefs: original?.exclusionRefs ?? [attempt.attemptId, attempt.bindingRef],
    span,
  };
  const control: ExecutionStepControl = {
    definitionVersion: admission.definitionVersion,
    kind: 'materialize',
    target,
    workId: turnId,
    operationId: attempt.operationId,
    attemptId: attempt.attemptId,
    invocationId: randomUUID(),
    actor: environmentPackage.scope.triggerActor,
    inputRefs: [turnId, environmentPackage.snapshotId],
    outputRefs: [],
    fingerprint: admission.fingerprint,
    // A Policy snapshot is not a PermissionDecision identity.
    permittingDecisionRef: null,
    authorityRefs: [turnId, environmentPackage.scope.agentSessionId, attempt.attemptId],
    retryDeclarationRef: null,
    retryPermitted: false,
    deadlineUnixNano:
      attempt.deadline === null ? null : BigInt(Date.parse(attempt.deadline)) * 1_000_000n,
    physicalFenceRefs: [],
  };
  return (['materialize', 'terminal-publication', 'release'] as const).map((kind) => ({
    execution: admission,
    stepId: randomUUID(),
    parentStepId: null,
    control: {
      ...control,
      kind,
      invocationId: randomUUID(),
      target: kind === 'terminal-publication' ? null : control.target,
    },
    parent: null,
    carriage: {
      operation: `worker.${kind}`,
      requestId: environmentPackage.scope.requestId ?? turnId,
      sequence: null,
      bindingRef: attempt.bindingRef,
    },
    inspectedStep: null,
    span: {
      ...span,
      spanId: randomBytes(8).toString('hex'),
      parentSpanId: span.spanId,
      name: `worker.${kind}`,
    },
  }));
}

/** Reads original descriptors through their owning journal; this read grants no effect or new allowance. */
async function readWorkerTurnJournal(workspaceDb: WorkspaceDb, turnId: string) {
  const rows = workspaceDb.sqlite
    .prepare('SELECT id FROM control_executions WHERE work_id=?')
    .all(turnId) as { id: string }[];
  if (rows.length !== 1) throw new Error('Worker Turn requires exactly one admitted execution.');
  const ref = {
    owner: { kind: 'workspace' as const, workspaceId: workspaceDb.workspaceId },
    executionId: rows[0]!.id,
  };
  const reader = createExecutionStepJournalReader(workspaceDb, ref.owner);
  const root = await reader.readExecution(ref);
  if (
    root.definitionVersion !== WORKSPACE_WORKER_TURN_EXECUTION_DEFINITION ||
    root.workId !== turnId
  )
    throw new Error('Worker Turn journal definition or owner conflicts.');
  return { root, reader };
}

/** Reads this attempt's acknowledged output prefix; terminality or physical absence supplies no substitute. */
export async function hasCompletedWorkerTurnCollection(
  workspaceDb: WorkspaceDb,
  session: Pick<
    WorkerBackendSessionRecord,
    'turnId' | 'attemptId' | 'sandboxBindingRef' | 'packageSnapshotId'
  >
): Promise<boolean> {
  const { root, reader } = await readWorkerTurnJournal(workspaceDb, session.turnId);
  const rows = workspaceDb.sqlite
    .prepare(`SELECT step_id AS stepId FROM control_execution_steps
    WHERE execution_id = ? AND json_extract(control_json, '$.kind') = 'collect'
      AND json_extract(invocation_json, '$.carriage.operation') IN
        ('worker.collect.transcript', 'worker.collect.capture', 'worker.collect.publication')
    ORDER BY ordinal`)
    .all(root.ref.executionId) as { stepId: string }[];
  const operations = [
    'worker.collect.transcript',
    'worker.collect.capture',
    'worker.collect.publication',
  ];
  let prefix = 0;
  for (const { stepId } of rows) {
    const invocation = await reader.readInvocation({ execution: root.ref, stepId });
    if (
      invocation.state === 'completed' &&
      invocation.control.attemptId === session.attemptId &&
      invocation.carriage.bindingRef === session.sandboxBindingRef &&
      invocation.control.inputRefs.includes(session.packageSnapshotId) &&
      invocation.carriage.operation === operations[prefix]
    )
      prefix += 1;
    if (prefix === operations.length) return true;
  }
  return false;
}

/** Retrieves one original planned obligation; absent or duplicate rows require recovery. */
async function readWorkerTurnJournalObligation(
  workspaceDb: WorkspaceDb,
  turnId: string,
  kind: 'materialize' | 'terminal-publication' | 'release',
  selector?: { attemptId?: string; bindingRef?: string }
) {
  const journal = await readWorkerTurnJournal(workspaceDb, turnId);
  const candidates = workspaceDb.sqlite
    .prepare(
      "SELECT step_id,span_json,control_json,invocation_json FROM control_execution_steps WHERE execution_id=? AND json_extract(control_json,'$.kind')=? AND json_extract(invocation_json,'$.carriage.operation')=?"
    )
    .all(journal.root.ref.executionId, kind, `worker.${kind}`) as {
    step_id: string;
    span_json: string;
    control_json: string;
    invocation_json: string;
  }[];
  const rows =
    selector && (selector.attemptId !== undefined || candidates.length > 1)
      ? candidates.filter(
          (row) =>
            (selector.attemptId === undefined ||
              JSON.parse(row.control_json).attemptId === selector.attemptId) &&
            (selector.bindingRef === undefined ||
              JSON.parse(row.invocation_json).carriage.bindingRef === selector.bindingRef)
        )
      : candidates;
  if (rows.length !== 1) throw new Error('Worker journal requires its original unique obligation.');
  const invocation = await journal.reader.readInvocation({
    execution: journal.root.ref,
    stepId: rows[0]!.step_id,
  });
  return {
    ...journal,
    invocation,
    span: decodeExecutionJournalSpan(JSON.parse(rows[0]!.span_json)),
  };
}

/** Admits one real runtime invocation before its effect, retaining the original root and authority. */
export async function beginWorkerTurnJournalStep(
  store: FsStore,
  workspaceScope: Pick<WorkspaceDb, 'dataRoot' | 'workspaceId'>,
  turnId: string,
  kind:
    | 'open-session'
    | 'inspect-session'
    | 'deliver-start'
    | 'deliver-steer'
    | 'collect'
    | 'cancel'
    | 'inspect-cleanup'
    | 'resolve-setup'
    | 'validate-setup'
    | 'materialize'
    | 'consume-receipt',
  carriage?: ExecutionJournalIntent['carriage'],
  correlation?: {
    attemptId?: string;
    operationId: string | null;
    deadline: string | null;
    parent?: ExecutionJournalIntent;
    inspectedStep?: ExecutionStepRef;
    target?: ExecutionStepControl['target'];
    inputRefs?: ExecutionStepControl['inputRefs'];
    additionalAuthorityRef?: string;
  }
): Promise<ExecutionJournalIntent> {
  const workspaceDb = openAdmittedWorkspaceReadDb(
    workspaceScope.dataRoot,
    workspaceScope.workspaceId
  );
  let intent: ExecutionJournalIntent;
  try {
    const original = await readWorkerTurnJournalObligation(
      workspaceDb,
      turnId,
      'materialize',
      correlation?.attemptId
        ? { attemptId: correlation.attemptId }
        : carriage?.bindingRef
          ? { bindingRef: carriage.bindingRef }
          : undefined
    );
    const { root, invocation } = original;
    if (root.phase === 'closed') throw new Error('Worker journal execution is already closed.');
    const parent = correlation?.parent;
    const inspected = correlation?.inspectedStep
      ? await original.reader.readInvocation(correlation.inspectedStep)
      : undefined;
    const inspectedSpan = inspected
      ? (await original.reader.readEndedSteps(inspected.ref.execution)).find(
          (step) => step.ref.stepId === inspected.ref.stepId
        )?.span
      : undefined;
    const selectedCarriage = carriage ?? { ...invocation.carriage, operation: `worker.${kind}` };
    let deadlineUnixNano = correlation
      ? correlation.deadline === null
        ? null
        : BigInt(Date.parse(correlation.deadline)) * 1_000_000n
      : invocation.control.deadlineUnixNano;
    // Execution work cannot acquire a later expiry than its originally admitted Turn.
    // Cleanup and receipt consumption have their separately bounded invocation allowance.
    if (
      !['inspect-cleanup', 'consume-receipt', 'cancel'].includes(kind) &&
      invocation.control.deadlineUnixNano !== null &&
      (deadlineUnixNano === null || deadlineUnixNano > invocation.control.deadlineUnixNano)
    )
      deadlineUnixNano = invocation.control.deadlineUnixNano;
    const span = {
      ...original.span,
      spanId: randomBytes(8).toString('hex'),
      startTimeUnixNano: BigInt(Date.now()) * 1_000_000n,
      endTimeUnixNano: null,
      name: `worker.${kind}`,
      parentSpanId: parent?.span.spanId ?? root.span.spanId,
      status: { code: 'UNSET' as const },
      events: [],
      links: inspectedSpan
        ? [
            {
              traceId: inspectedSpan.traceId,
              spanId: inspectedSpan.spanId,
              flags: inspectedSpan.flags,
              attributes: [],
              droppedAttributesCount: 0,
            },
          ]
        : [],
    };
    intent = {
      execution: {
        ref: root.ref,
        definitionVersion: root.definitionVersion,
        workId: root.workId,
        fingerprint: root.fingerprint,
        exclusionRefs: root.exclusionRefs,
        span: { ...root.span, endTimeUnixNano: null },
      },
      stepId: randomUUID(),
      parentStepId: parent?.stepId ?? null,
      control: {
        ...invocation.control,
        kind,
        operationId: selectedCarriage.requestId,
        fingerprint: commandInputHash({
          execution: root.fingerprint,
          kind,
          carriage: selectedCarriage,
        }),
        ...(correlation?.target !== undefined ? { target: correlation.target } : {}),
        ...(correlation?.inputRefs === undefined ? {} : { inputRefs: correlation.inputRefs }),
        ...(correlation?.additionalAuthorityRef === undefined
          ? {}
          : {
              authorityRefs: [
                ...invocation.control.authorityRefs,
                correlation.additionalAuthorityRef,
              ],
            }),
        invocationId: randomUUID(),
        outputRefs: [],
        ...(correlation
          ? {
              operationId: correlation.operationId,
              deadlineUnixNano,
            }
          : {}),
      },
      parent: parent
        ? {
            ref: { execution: parent.execution.ref, stepId: parent.stepId },
            deadlineUnixNano: parent.control.deadlineUnixNano,
          }
        : null,
      carriage: selectedCarriage,
      inspectedStep: correlation?.inspectedStep ?? null,
      span,
    };
    if (
      parent?.control.deadlineUnixNano !== null &&
      parent?.control.deadlineUnixNano !== undefined &&
      (intent.control.deadlineUnixNano === null ||
        intent.control.deadlineUnixNano > parent.control.deadlineUnixNano)
    )
      throw new Error('Worker child invocation cannot renew its original parent allowance.');
  } finally {
    workspaceDb.sqlite.close();
  }
  await store.writeWorkspaceExecutionJournalIntent(workspaceScope.workspaceId, intent);
  return intent;
}

/** Settles only the observed invocation; unknown outcomes preserve the original exclusion. */
export async function endWorkerTurnJournalStep(
  store: FsStore,
  workspaceScope: Pick<WorkspaceDb, 'dataRoot' | 'workspaceId'>,
  intent: ExecutionJournalIntent,
  state: 'completed' | 'failed' | 'unknown' | 'cancelled',
  outputRefs: readonly string[] = [],
  consumeIntent?: ExecutionJournalIntent
): Promise<void> {
  const workspaceDb = openAdmittedWorkspaceReadDb(
    workspaceScope.dataRoot,
    workspaceScope.workspaceId
  );
  let settlement: Parameters<FsStore['settleWorkspaceExecutionJournalStep']>[1];
  try {
    const { root, reader } = await readWorkerTurnJournal(workspaceDb, intent.execution.workId);
    const { control, parent, carriage, inspectedStep } = intent;
    const ref = { execution: root.ref, stepId: intent.stepId };
    // A reservation request advancing after this read makes the settlement revision stale.
    if (
      control.kind === 'materialize' &&
      carriage.operation === 'sandbox.create' &&
      !isDeepStrictEqual(
        control.authorityRefs,
        (await reader.readInvocation(ref)).control.authorityRefs
      )
    )
      throw new Error('NanoHost Create reservation changed before settlement.');
    const acknowledgedHarnessWait =
      control.operationId === null &&
      parent === null &&
      inspectedStep === null &&
      state === 'completed' &&
      outputRefs.length === 1 &&
      /^worker\.(?:session\.(?:open|inspect|close)|turn\.(?:start|steer|interrupt))\.wait$/.test(
        carriage.operation
      );
    const observedCommand =
      control.operationId !== null &&
      [
        'open-session',
        'inspect-session',
        'deliver-start',
        'deliver-steer',
        'collect',
        'consume-receipt',
      ].includes(control.kind);
    const observedChild =
      root.phase === 'open' &&
      control.attemptId !== null &&
      (observedCommand || acknowledgedHarnessWait)
        ? { control, parent, carriage, inspectedStep }
        : undefined;
    settlement = {
      ref,
      expectedExecutionRevision: root.revision,
      state,
      outputRefs,
      span: {
        ...intent.span,
        endTimeUnixNano: BigInt(Date.now()) * 1_000_000n,
        status: { code: state === 'completed' ? 'OK' : 'ERROR' },
      },
      nextPhase: root.phase,
      terminalCause: root.terminalCause,
      exclusionRefs: root.exclusionRefs,
      ...(observedChild ? { observedChild } : {}),
    };
  } finally {
    workspaceDb.sqlite.close();
  }
  await store.settleWorkspaceExecutionJournalStep(
    workspaceScope.workspaceId,
    settlement,
    consumeIntent
  );
}

/** Ends actual materialization only after its owner acknowledged the real result. */
export async function endWorkerTurnMaterialization(
  store: FsStore,
  workspaceDb: WorkspaceDb,
  turnId: string,
  state: 'completed' | 'unknown',
  outputRefs: readonly string[] = [],
  attemptId?: string
): Promise<void> {
  const original = await readWorkerTurnJournalObligation(
    workspaceDb,
    turnId,
    'materialize',
    attemptId ? { attemptId } : undefined
  );
  if (original.invocation.state !== 'intent')
    throw new Error('Worker materialization obligation is already ended.');
  await store.settleWorkspaceExecutionJournalStep(workspaceDb.workspaceId, {
    ref: original.invocation.ref,
    expectedExecutionRevision: original.root.revision,
    state,
    outputRefs,
    span: {
      ...original.span,
      endTimeUnixNano: BigInt(Date.now()) * 1_000_000n,
      status: { code: state === 'completed' ? 'OK' : 'ERROR' },
    },
    nextPhase: original.root.phase,
    terminalCause: original.root.terminalCause,
    exclusionRefs: original.root.exclusionRefs,
  });
}

/** Records this owner's complete-domain release proof without changing historical unknown outcomes. */
export async function endWorkerTurnJournalRelease(
  store: FsStore,
  workspaceDb: WorkspaceDb,
  turnId: string,
  fenceRef: string,
  selection?: { attemptId: string; keepOpen?: true }
): Promise<void> {
  let release = await readWorkerTurnJournalObligation(workspaceDb, turnId, 'release', selection);
  if (release.invocation.state === 'completed') {
    if (!isDeepStrictEqual(release.invocation.control.outputRefs, [fenceRef]))
      throw new Error('Worker release fence conflicts with its retained result.');
    if (release.root.phase === 'closed' || selection?.keepOpen) return;
  } else if (release.invocation.state !== 'intent')
    throw new Error('Worker release obligation conflicts with its result.');
  const ended = await release.reader.readEndedSteps(release.root.ref);
  // This entry is reached only after releaseTerminalAttempt verifies output, collection,
  // drain, route revocation and the exact backend fence. Link that later proof separately.
  for (const unknown of ended.filter(
    (step) =>
      step.state === 'unknown' &&
      (selection === undefined || step.control.attemptId === selection.attemptId)
  )) {
    const linked = await release.reader.readLinkedInspections(unknown.ref);
    if (
      linked.some(
        ({ inspection }) =>
          inspection.state === 'completed' &&
          inspection.control.kind === 'inspect-cleanup' &&
          isDeepStrictEqual(inspection.control.outputRefs, [fenceRef])
      )
    )
      continue;
    const inspection = await beginWorkerTurnJournalStep(
      store,
      workspaceDb,
      turnId,
      'inspect-cleanup',
      {
        ...release.invocation.carriage,
        operation: 'worker.release-inspection',
        requestId: fenceRef,
      },
      { ...selection, operationId: fenceRef, deadline: null, inspectedStep: unknown.ref }
    );
    await endWorkerTurnJournalStep(store, workspaceDb, inspection, 'completed', [fenceRef]);
  }
  release = await readWorkerTurnJournalObligation(workspaceDb, turnId, 'release', selection);
  let ref = release.invocation.ref;
  let span = release.span;
  if (release.invocation.state === 'completed') {
    const inspection = await beginWorkerTurnJournalStep(
      store,
      workspaceDb,
      turnId,
      'inspect-cleanup',
      {
        ...release.invocation.carriage,
        operation: 'worker.release-inspection',
        requestId: fenceRef,
      },
      { ...selection, operationId: fenceRef, deadline: null, inspectedStep: release.invocation.ref }
    );
    ref = { execution: inspection.execution.ref, stepId: inspection.stepId };
    span = inspection.span;
    release = await readWorkerTurnJournalObligation(workspaceDb, turnId, 'release', selection);
  }
  const canClose =
    !selection?.keepOpen && release.root.openSteps.every((step) => step.stepId === ref.stepId);
  await store.settleWorkspaceExecutionJournalStep(workspaceDb.workspaceId, {
    ref,
    expectedExecutionRevision: release.root.revision,
    state: 'completed',
    outputRefs: [fenceRef],
    span: {
      ...span,
      endTimeUnixNano: BigInt(Date.now()) * 1_000_000n,
      status: { code: 'OK' },
    },
    nextPhase: selection?.keepOpen ? 'open' : canClose ? 'closed' : 'closing',
    terminalCause: release.root.terminalCause,
    exclusionRefs: canClose ? [] : release.root.exclusionRefs,
  });
}
