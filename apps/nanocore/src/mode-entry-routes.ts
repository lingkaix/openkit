import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  ConversationTargetCatalogSchema,
  KnowledgeAskResponseSchema,
  type StartTaskModeRequestSchema,
  type StartTaskModeResponse,
  StartTaskModeResponseSchema,
  type SubmitConversationRequestSchema,
  SubmitConversationResponseSchema,
  type TaskDelegationDecision,
  type TaskModeEvidence,
  type WorkerEnvironmentStorageChoice,
} from '@openkit/app-api-schemas';
import { ASSISTANT_RUN_DEADLINE_MS } from '@openkit/config-schema';
import {
  type ActorRef,
  type AssistantHandoff,
  canonicalIdentifierName,
  deriveEntityId,
  type Item,
  ItemSchema,
  isCheckpointCollectableTurnStatus,
  isSealedTurnTerminal,
  type RetrievalTraceReference,
  responsibleUserIdForActor,
  type StopReason,
  TurnSchema,
  workspaceIdForOwner,
} from '@openkit/protocol';
import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import { HTTPException } from 'hono/http-exception';
import type { z } from 'zod';
import { resolveAgentSetup } from './agents/setup-resolver.js';
import { publishedErrorMessage } from './api-errors.js';
import { listOutputArtifacts } from './artifact-catalog.js';
import { auditEventFromRow, prepareAuditEvent } from './audit-events.js';
import type { Actor } from './auth/identity.js';
import {
  currentWorkspaceAuthority,
  isCurrentDeploymentAdministrator,
} from './auth/operation-authorizer.js';
import {
  bootWorkspaceWrite,
  withinBootWorkspaceBoundary,
} from './bootstrap/boot-workspace-walk.js';
import { assertScopeAdmitted } from './bootstrap/readiness.js';
import { listWorkspaceTurnCapabilityCalls } from './capability/usage-ledger.js';
import {
  type RuntimeConfigManager,
  type RuntimeConfigSnapshot,
  resolveDefaultAgentId,
} from './config/runtime-config.js';
import { findWorkspaceConfig } from './config/workspace-config-lookup.js';
import { uuidv5 } from './generative-kernel/uuid.js';
import {
  type AssistantCommandResult,
  assembleAssistantCommandRun,
  assertAssistantContextCurrent,
  runAssistantCommand,
  runAssistantModel,
} from './internal-agents/assistant-command-run.js';
import { readAssistantTaskHandoffSource } from './internal-agents/assistant-handoff-source.js';
import { createAssistantHistory } from './internal-agents/assistant-history.js';
import {
  assembleAssistantSkillResources,
  createAssistantSkillReadTool,
} from './internal-agents/assistant-skill-resources.js';
import { findAssistantTimeline } from './internal-agents/assistant-timeline.js';
import { createAssistantTools } from './internal-agents/assistant-tools.js';
import { assembleBuiltInSystemPrompt } from './internal-agents/builtin-prompts.js';
import {
  createStructuredWorkerDelegationRequest,
  StructuredWorkerDelegationRequestSchema,
  serializeStructuredWorkerDelegationRequest,
} from './internal-agents/delegation.js';
import { createInternalContextEvidenceSession } from './internal-agents/internal-context-evidence.js';
import { interruptKnowledgeManagerTurn } from './internal-agents/knowledge-manager-agent.js';
import { resolveInternalRoleProfile } from './internal-agents/profile-resolver.js';
import { redactInternalAgentText } from './internal-agents/redaction.js';
import { internalContextFailure } from './internal-agents/rolling-context.js';
import {
  createWorkerCoordinatorDecision,
  type WorkerCoordinatorCandidate,
  type WorkerCoordinatorDecision,
} from './internal-agents/worker-coordinator.js';
import { createTaskKnowledgePreparation } from './knowledge-operations.js';
import { artifactReferenceItemId } from './lib/artifact-reference-id.js';
import {
  type CommandRequestRecord,
  type ConversationCommandReceiptMetadata,
  commandRequestExpiresAt,
  commandRequestKey,
  type FsStore,
  quickChatWorkspaceIdForUser,
  type TerminalTurnPublication,
} from './lib/store.js';
import { LogicalModelRoutesExhaustedError } from './llm/gateway-routes.js';
import {
  type ResolvedLogicalModel,
  resolveLogicalModelSupply,
  resolveTranscriptionRoute,
} from './llm/logical-models.js';
import { ModelCaptureError, withTurnModelCapture } from './llm/model-capture.js';
import { OpenAICompatibleProviderError } from './llm/openai-compatible-client.js';
import type { LLMGatewayProviderDispatcher } from './llm/provider-dispatcher.js';
import type { ProviderSubscriptionAccountManager } from './llm/provider-subscription-accounts.js';
import { scheduleThreadTitle } from './llm/thread-title-schedule.js';
import {
  createAssistantSkillReadInvocation,
  createOperationInvocation,
} from './operation-composition.js';
import { OperationError, WORKSPACE_ACCESS_DENIED } from './operation-error.js';
import { PolicyInterception } from './policy/interception.js';
import type { RegistryGatewayProviderResolver } from './providers/llm-config.js';
import type { ProviderCredentialConfigured } from './providers/registry.js';
import { QUICK_CHAT_AGENT_ID } from './quick-chat-agent.js';
import { prepareAuthorizedMemoryUser } from './retrieval-knowledge-adapter.js';
import { listExportableAgentEnvironmentPackageSnapshots } from './runtime/aep-snapshot-ledger.js';
import {
  ADMINISTRATION_AGENT_ID,
  conversationTaskThreadId,
  conversationTaskTurnId,
  providerChatTurnId,
} from './runtime/conversation-identity.js';
import {
  conversationWorkerTurnPresentation,
  reconcileInterruptedConversationWorkerClaim,
} from './runtime/conversation-worker-claim.js';
import {
  isSchedulerExecutionBusyRefusal,
  listSchedulerExecutionAttemptsForTurn,
} from './runtime/execution-attempt-records.js';
import {
  executeGoalOperation,
  type GoalOwnerServices,
  listGoalsForThread,
  readGoalView,
} from './runtime/goal-owner.js';
import {
  commandInputHash,
  findExactConversationWorkerOwnerReceipt,
  IdempotencyKeyConflictError,
  type IdempotentCommandReceipt,
  type InflightIdempotentCommand,
  runIdempotentCommand,
} from './runtime/idempotent-command.js';
import {
  listResidentWorkers,
  type readResidentWorker,
} from './runtime/nanohost-attempt-records.js';
import { TurnStartValidationError } from './runtime/orchestrator.js';
import { PendingRequestCommandError } from './runtime/pending-request-error.js';
import {
  raiseRecordedPendingRequest,
  requireUsableRecord,
} from './runtime/pending-request-flow.js';
import {
  assistantPendingHandoffIds,
  assistantPendingHandoffResultItemId,
  assistantPendingOutcomeSource,
  assistantPendingOutcomeSourceHash,
  frozenPendingOutcomeInput,
  isBlockingPendingRequest,
  listThreadPendingRequests,
  type PendingRequestRecord,
  pendingRequestItemId,
} from './runtime/pending-requests.js';
import {
  checkAgentReadinessForAdmission,
  observeTurnAdmission,
  verifyAcceptedTurnLineage,
} from './runtime/product-turn-start.js';
import { readScheduledAdmissionText } from './runtime/scheduler-dispatch-input.js';
import { waitForTerminalWorkerTask } from './runtime/task-turn-wait.js';
import type { TaskSteerAvailability, TurnCommandRuntimeContext } from './runtime/types.js';
import {
  createWorkerCheckpointEvidenceDiagnostics,
  getWorkerCheckpoint,
  parseWorkerCheckpointContextAssembly,
  parseWorkerCheckpointEvidence,
  updateWorkerCheckpoint,
  type WorkerCheckpointRecord,
} from './runtime/worker-checkpoints.js';
import { turnStatusForCanonicalWorkerStopReason } from './runtime/worker-control-records.js';
import {
  type ClearWorkerCheckpointAfterTerminalStateInput,
  cancelNeverAllocatedWorkerJournal,
  classifyClosedWorkerApprovalGate,
  clearWorkerCheckpointAfterTerminalState,
  hasWorkerCheckpointNeverSubmittedProof,
  recoverWorkerCheckpointStopReason,
  resolveInterruptedWorkerRetryDecision,
} from './runtime/worker-recovery.js';
import {
  isTerminalWorkerTurnStage,
  taskModeStateForStopReason,
  workerTurnStageForStopReason,
} from './runtime/worker-stage.js';
import {
  terminalizeGovernedWorkerTurn,
  workerTurnTerminalPublication,
} from './runtime/worker-turn-failure.js';
import { runWorkerTurnLoop } from './runtime/worker-turn-loop.js';
import { listWorkspaceSyncReviews } from './runtime/workspace-sync-records.js';
import {
  requireSchedulerAdmissionEntry,
  requireSchedulerExecutionAttemptAdmissionContext,
  type SchedulerWorkerStorageChoice,
} from './scheduler-records.js';
import { assertAgentWorkNotPaused } from './security/agent-work-pause.js';
import {
  FileAdmissionError,
  type FileStorageAdmission,
} from './storage/artifacts/file-admission.js';
import { readArtifactFileText } from './storage/artifacts/file-records.js';
import {
  ControlStoreWorkerError,
  getControlStoreWorkerClient,
} from './storage/control-store-worker-client.js';
import type { CoreDb, WorkspaceDb } from './storage/db.js';
import { resolveDataRootPath } from './storage/fs-layout.js';
import { requireNanoHostSnapshot } from './storage/nanohost-observation.js';
import { isWorkspaceMutationGateClosed } from './storage/server-owner-bindings.js';
import { ObservationCollectionStoppedError } from './storage/work-observations.js';
import { verifyTurnFileInputs } from './storage/workspace-file-records.js';

/** Shared absolute deadline for an ordinary Assistant run, including summaries and its answer. */
const ConversationCommandBodySchema = SubmitConversationResponseSchema.omit({
  originatingWorkspaceId: true,
  originatingThreadId: true,
  receivingWorkspaceId: true,
  receivingThreadId: true,
  targetRef: true,
  logicalModelId: true,
});
type ConversationCommandBody = z.infer<typeof ConversationCommandBodySchema>;

/** Closed Chat result kind retained by the bounded receipt. */
type ConversationCommandResultKind = ConversationCommandReceiptMetadata['resultKind'];

/** Exact result purposes declared by the Chat allocating owner. */
const CONVERSATION_RESULT_ITEM_ROLE = {
  'knowledge-answer': 'chat-answer',
  'provider-answer': 'chat-answer',
  'task-handoff': 'chat-task',
  'goal-handoff': 'chat-goal',
  'worker-turn': 'worker-result',
  'goal-intent': 'chat-goal-intent',
  'goal-steering': 'steering-result',
  refused: 'chat-refused',
} as const;

/** Stable downstream business-owner identifiers retained by the bounded receipt. */
type ConversationCommandDownstream = ConversationCommandReceiptMetadata['downstream'];

/** Accepted Chat Mode result plus its HTTP status. */
type ConversationCommandResult = {
  /** Public response projected from durable Chat owners. */
  readonly body: ConversationCommandBody;
  /** Stable downstream owner identifiers for handoff validation. */
  readonly downstream: ConversationCommandDownstream;
  /** Closed result kind used to reconstruct fixed response fields. */
  readonly resultKind: ConversationCommandResultKind;
  /** Existing success status for this Chat outcome. */
  readonly status: 200 | 202;
};

/** An existing shared conversation has a completed Assistant reply. A Worker handoff stamps the same agent and records a Task Mode handoff status instead. */
function existingSharedConversation(
  store: FsStore,
  workspaceId: string,
  thread: { id: string; visibility: string; entryPath: string }
): boolean {
  if (
    thread.visibility !== 'workspace' ||
    thread.entryPath !== 'conversation' ||
    store.getWorkspace(workspaceId).kind === 'personal'
  )
    return false;
  return store.listThreadTurns(workspaceId, thread.id).some((turn) => {
    if (turn.agentId !== QUICK_CHAT_AGENT_ID) return false;
    if (turn.items.some((item) => item.type === 'assistant-message' && item.status === 'completed'))
      return true;
    // A completed quick-chat Turn with no Items is an already retained conversation.
    // A Worker handoff always records its status Item and does not qualify.
    return turn.status === 'completed' && turn.items.length === 0;
  });
}

/**
 * Creates or updates the durable selected-Worker conversation status Item from the current Turn.
 *
 * The Item identity and createdAt stay fixed after the first write. Closeout and the immediate
 * failure race only refresh product-safe presentation fields through `FsStore.refreshDisplayProjectionItem` when
 * those fields changed. A same-id Item with a different type or lineage is left unchanged and
 * reported as contradictory.
 *
 * @param store Store that owns the Worker Turn.
 * @param workspaceId Workspace that owns the Turn.
 * @param threadId Thread that owns the Turn.
 * @param turnId Worker Turn id.
 * @param agentId Selected Worker identity used by the successful continuation summary.
 * @returns Current status Item after create or presentation update.
 * @throws Error when an existing Item id has a contradictory type or lineage.
 */
async function persistConversationWorkerResultItem(
  store: FsStore,
  workspaceId: string,
  threadId: string,
  turnId: string,
  agentId: string
) {
  const turn = store.getTurn(workspaceId, threadId, turnId);
  const presentation = conversationWorkerTurnPresentation(turn, agentId);
  const itemId = deriveEntityId('it', ['worker-result', turn.id]);
  const existing = turn.items.find((item) => item.id === itemId);
  if (!existing) {
    const createdAt = new Date().toISOString();
    return store.refreshDisplayProjectionItem({
      id: itemId,
      owner: { kind: 'workspace', workspaceId: workspaceId },
      threadId,
      turnId,
      type: 'status',
      status: 'completed',
      level: presentation.level,
      title: presentation.title,
      summary: presentation.summary,
      createdAt,
      completedAt: createdAt,
    });
  }
  if (
    existing.type !== 'status' ||
    workspaceIdForOwner(existing.owner) !== workspaceId ||
    existing.threadId !== threadId ||
    existing.turnId !== turnId
  ) {
    throw new Error('Conversation Worker result is contradictory.');
  }
  if (
    existing.level === presentation.level &&
    existing.title === presentation.title &&
    existing.summary === presentation.summary
  ) {
    return existing;
  }
  return store.refreshDisplayProjectionItem(itemId, {
    level: presentation.level,
    title: presentation.title,
    summary: presentation.summary,
  });
}

/**
 * Rebuilds the original legacy same-Thread Knowledge Manager explanation from delivered-answer evidence.
 *
 * @param repositoryWorkspaceDb Opens the Workspace database that owns the CapabilityCall ledger.
 * @param workspaceId Workspace that owns the original Chat Turn.
 * @param threadId Chat Thread that received the legacy answer projection.
 * @param turnId Chat Turn that received the legacy answer projection.
 * @param answerText Retained assistant answer Item text.
 * @returns Original citation-dependent explanation.
 * @throws Error when the retained CapabilityCall and Item owners are missing or contradictory.
 */
function legacyKnowledgeAnswerExplanation(
  repositoryWorkspaceDb: (workspaceId: string) => WorkspaceDb,
  workspaceId: string,
  threadId: string,
  turnId: string,
  answerText: string
): string {
  const workspaceDb = repositoryWorkspaceDb(workspaceId);
  try {
    const calls = listWorkspaceTurnCapabilityCalls(workspaceDb, {
      workspaceId,
      threadId,
      turnId,
      family: 'knowledge',
    }).filter(
      (call) =>
        call.operation === 'knowledge.ask' &&
        call.capabilityId === 'knowledge.ask' &&
        call.status === 'succeeded'
    );
    if (calls.length !== 1)
      throw new Error('Legacy Knowledge Manager answer evidence is contradictory.');
    const deliveredAnswer = calls[0]!.extensions?.['openkit.knowledge/delivery']?.answer;
    if (!deliveredAnswer)
      throw new Error('Legacy Knowledge Manager answer evidence is incomplete.');
    const delivered = KnowledgeAskResponseSchema.parse(JSON.parse(deliveredAnswer));
    const sourceTitles = delivered.citations.map((citation) => citation.reference).join(', ');
    const projectedText = sourceTitles
      ? `${delivered.answer}\n\nSources: ${sourceTitles}`
      : delivered.answer;
    if (projectedText !== answerText)
      throw new Error('Legacy Knowledge Manager answer evidence is contradictory.');
    return delivered.citations.length > 0
      ? 'The Knowledge Manager answered from Workspace Knowledge.'
      : 'The Knowledge Manager found insufficient Workspace evidence.';
  } finally {
    workspaceDb.sqlite.close();
  }
}

/**
 * Rebuilds one accepted Chat Mode response from its command receipt and durable Turn owners.
 *
 * @param store Store that owns the original Chat Turn and Item.
 * @param repositoryWorkspaceDb Opens the Workspace database for Goal-owner validation.
 * @param workspaceId Workspace bound into the command scope.
 * @param threadId Thread bound into the command scope.
 * @param record Completed command receipt.
 * @returns Original Chat response without rerunning routing or downstream effects.
 * @throws TurnStartValidationError when the receipt and durable owners disagree.
 */
function replayConversationCommand(
  store: FsStore,
  actorId: string,
  repositoryWorkspaceDb: (workspaceId: string) => WorkspaceDb,
  workspaceId: string,
  threadId: string,
  record: CommandRequestRecord,
  coreDb?: CoreDb,
  triggerActor: ActorRef = { kind: 'user', id: actorId }
): ConversationCommandResult {
  if (!record.response.conversationMetadata) {
    // A failed provider attempt has no successful result kind or result Item to replay.
    try {
      const turn = store.getTurnById(record.response.id);
      const receivingThreadId = turn.threadId;
      if (
        workspaceIdForOwner(turn.owner) !== workspaceId ||
        !store
          .getThreadSegmentHistory(workspaceId, receivingThreadId)
          .some((segment) => segment.id === threadId)
      )
        throw new Error('Interrupted Chat segment lineage is contradictory.');
      const userItemId = deriveEntityId('it', ['chat-user', turn.id]);
      const firstUserItem = store
        .listWorkspaceItemRevisions(workspaceId)
        .find((item) => item.id === userItemId);
      const userItem = turn.items.find((item) => item.id === userItemId);
      if (
        record.response.kind !== 'turn' ||
        turn.id !== providerChatTurnId(triggerActor, workspaceId, threadId, record.requestId) ||
        canonicalIdentifierName(turn.triggerActor) !== canonicalIdentifierName(triggerActor) ||
        turn.agentId !== QUICK_CHAT_AGENT_ID ||
        turn.status !== 'interrupted' ||
        !turn.completedAt ||
        turn.error?.code !== 'provider_call_aborted' ||
        firstUserItem?.type !== 'user-message' ||
        firstUserItem.status !== 'completed' ||
        !firstUserItem.completedAt ||
        canonicalIdentifierName(firstUserItem.actor) !== canonicalIdentifierName(triggerActor) ||
        workspaceIdForOwner(firstUserItem.owner) !== workspaceId ||
        firstUserItem.threadId !== receivingThreadId ||
        firstUserItem.turnId !== turn.id ||
        firstUserItem.createdAt !== turn.startedAt ||
        userItem?.type !== 'user-message' ||
        canonicalIdentifierName(userItem.actor) !== canonicalIdentifierName(triggerActor) ||
        userItem.status !== firstUserItem.status ||
        userItem.completedAt !== firstUserItem.completedAt ||
        userItem.createdAt !== firstUserItem.createdAt ||
        userItem.text !== firstUserItem.text ||
        turn.items.some((item) => item.type === 'assistant-message')
      )
        throw new Error('Interrupted Chat lineage is contradictory.');
    } catch (cause) {
      throw new TurnStartValidationError(
        'recovery_required',
        'The Chat command receipt does not match its durable Turn lineage.',
        409,
        { cause }
      );
    }
    throw new TurnStartValidationError(
      'provider_call_aborted',
      'Quick chat provider call was aborted.',
      499
    );
  }
  try {
    const metadata = record.response.conversationMetadata;
    const currentTurn = store.getTurnById(record.response.id);
    const itemRevisions = store.listWorkspaceItemRevisions(workspaceId);
    if (
      workspaceIdForOwner(currentTurn.owner) !== metadata.receivingWorkspaceId ||
      currentTurn.threadId !== metadata.receivingThreadId
    ) {
      throw new Error('Conversation receiving lineage is contradictory.');
    }
    if (metadata.resultKind === 'worker-turn') {
      if (currentTurn.threadId !== threadId) {
        const origin = store.getTurn(
          workspaceId,
          threadId,
          providerChatTurnId(triggerActor, workspaceId, threadId, record.requestId)
        );
        const reference = origin.items.find(
          (item) => item.id === deriveEntityId('it', ['chat-worker-handoff', origin.id])
        );
        if (
          origin.status !== 'completed' ||
          canonicalIdentifierName(origin.triggerActor) !== canonicalIdentifierName(triggerActor) ||
          reference?.type !== 'status' ||
          reference.status !== 'completed' ||
          reference.threadId !== threadId ||
          reference.turnId !== origin.id ||
          workspaceIdForOwner(reference.owner) !== workspaceId ||
          reference.causationId !== currentTurn.id ||
          reference.title !== 'Task Mode handoff' ||
          reference.summary !== `Work directed to Thread ${currentTurn.threadId}.` ||
          reference.createdAt !== origin.startedAt ||
          reference.completedAt !== origin.completedAt
        )
          throw new Error('Conversation Worker origin reference is contradictory.');
      }
      if (currentTurn.status === 'pending' || currentTurn.status === 'running') {
        if (!coreDb) throw new Error('Conversation Worker runtime owners are unavailable.');
        const workspaceDb = repositoryWorkspaceDb(workspaceIdForOwner(currentTurn.owner));
        try {
          const checkpoint = getWorkerCheckpoint(
            workspaceDb,
            workspaceIdForOwner(currentTurn.owner),
            currentTurn.threadId,
            currentTurn.id
          );
          if (
            !checkpoint ||
            checkpoint.requestId !== record.requestId ||
            checkpoint.requestInputHash !== record.inputHash ||
            isTerminalWorkerTurnStage(checkpoint.stage)
          ) {
            throw new Error('Conversation Worker execution requires recovery.');
          }
          const { attempt, admission } = verifyAcceptedTurnLineage({
            coreDb,
            store,
            actorId,
            workspaceId: workspaceIdForOwner(currentTurn.owner),
            threadId: currentTurn.threadId,
            turnId: currentTurn.id,
            requestId: record.requestId,
          });
          if (attempt?.phase === 'closing') {
            throw new Error('Conversation Worker execution requires recovery.');
          }
          if (
            admission.requestId !== record.requestId ||
            admission.triggerActor.kind !== 'user' ||
            admission.triggerActor.id !== actorId
          ) {
            throw new Error('Conversation Worker admission is contradictory.');
          }
        } finally {
          workspaceDb.sqlite.close();
        }
      } else if (
        coreDb &&
        listSchedulerExecutionAttemptsForTurn(coreDb, {
          workspaceId: workspaceIdForOwner(currentTurn.owner),
          threadId: currentTurn.threadId,
          turnId: currentTurn.id,
        }).some((attempt) => attempt.phase === 'closing')
      ) {
        throw new Error('Conversation Worker execution requires recovery.');
      }
      const resultItem = currentTurn.items.find(
        (item) => item.id === deriveEntityId('it', ['worker-result', currentTurn.id])
      );
      if (
        record.response.kind !== 'turn' ||
        metadata.status !== 202 ||
        metadata.downstream?.kind !== 'task' ||
        metadata.downstream.turnId !== currentTurn.id ||
        !resultItem ||
        resultItem.type !== 'status'
      ) {
        throw new Error('Conversation Worker result is contradictory.');
      }
      const presentation = conversationWorkerTurnPresentation(
        currentTurn,
        currentTurn.agentId ?? 'the selected Worker'
      );
      if (
        resultItem.level !== presentation.level ||
        resultItem.title !== presentation.title ||
        resultItem.summary !== presentation.summary
      ) {
        throw new Error('Conversation Worker result is contradictory.');
      }
      return {
        body: ConversationCommandBodySchema.parse({
          outcome: 'accepted',
          explanation: presentation.explanation,
          turn: currentTurn,
          item: resultItem,
          handoff: null,
        }),
        downstream: metadata.downstream,
        resultKind: metadata.resultKind,
        status: metadata.status,
      };
    }
    if (metadata.resultKind === 'goal-steering') {
      const resultItem = currentTurn.items.find(
        (item) =>
          item.type === 'user-message' &&
          item.causationId === record.requestId &&
          item.actor.kind === 'user' &&
          item.actor.id === actorId
      );
      if (
        record.response.kind !== 'turn' ||
        metadata.status !== 202 ||
        metadata.downstream?.kind !== 'goal' ||
        metadata.downstream.turnId !== currentTurn.id ||
        !resultItem
      ) {
        throw new Error('Conversation Goal steering result is contradictory.');
      }
      return {
        body: ConversationCommandBodySchema.parse({
          outcome: 'accepted',
          explanation: 'The active Goal Orchestrator accepted the steering input.',
          turn: currentTurn,
          item: resultItem,
          handoff: null,
        }),
        downstream: metadata.downstream,
        resultKind: metadata.resultKind,
        status: metadata.status,
      };
    }
    const knowledgeReceivingThread =
      metadata.resultKind === 'knowledge-answer' && currentTurn.threadId !== threadId;
    if (knowledgeReceivingThread) {
      const origin = store.getThread(workspaceId, threadId);
      const receiving = store.getThread(workspaceId, currentTurn.threadId);
      const originTurn = store.getTurn(
        workspaceId,
        threadId,
        providerChatTurnId(triggerActor, workspaceId, threadId, record.requestId)
      );
      const reference = originTurn.items.find(
        (item) => item.id === deriveEntityId('it', ['chat-knowledge-handoff', originTurn.id])
      );
      if (
        metadata.targetRef !== 'internal-role:knowledge-manager' ||
        metadata.receivingWorkspaceId !== workspaceId ||
        currentTurn.agentId !== 'knowledge-manager' ||
        currentTurn.id !==
          providerChatTurnId(triggerActor, workspaceId, receiving.id, record.requestId) ||
        receiving.id !==
          conversationKnowledgeThreadId(triggerActor, workspaceId, threadId, record.requestId) ||
        receiving.entryPath !== 'knowledge-manager' ||
        receiving.parentThreadId !== threadId ||
        receiving.visibility !== origin.visibility ||
        receiving.privateOwnerUserId !== origin.privateOwnerUserId ||
        originTurn.agentId !== QUICK_CHAT_AGENT_ID ||
        originTurn.status !== 'completed' ||
        canonicalIdentifierName(originTurn.triggerActor) !==
          canonicalIdentifierName(triggerActor) ||
        reference?.type !== 'status' ||
        reference.status !== 'completed' ||
        reference.threadId !== threadId ||
        reference.turnId !== originTurn.id ||
        workspaceIdForOwner(reference.owner) !== workspaceId ||
        reference.causationId !== currentTurn.id ||
        reference.title !== 'Knowledge Manager handoff' ||
        reference.summary !== `Work directed to Thread ${receiving.id}.` ||
        reference.createdAt !== originTurn.startedAt ||
        reference.completedAt !== originTurn.completedAt
      )
        throw new Error('Conversation Knowledge Manager receiving owner is contradictory.');
      threadId = receiving.id;
    } else if (currentTurn.threadId !== threadId) {
      // Assistant segmentation preserves the original command scope. Historical Knowledge
      // Manager results in Chat retain their original Thread and receipt semantics.
      if (
        !store
          .getThreadSegmentHistory(workspaceId, currentTurn.threadId)
          .some((segment) => segment.id === threadId)
      )
        throw new Error('Conversation receiving segment is contradictory.');
      threadId = currentTurn.threadId;
    }
    const userItemId = deriveEntityId('it', ['chat-user', currentTurn.id]);
    let resultItemId: string;
    if (metadata.resultKind === 'clarification') {
      const db = repositoryWorkspaceDb(workspaceId);
      try {
        const requests = listThreadPendingRequests(db.sqlite, workspaceId, threadId).filter(
          (request) =>
            request.raisingTurnId === currentTurn.id &&
            request.kind === (metadata.resultKind === 'clarification' ? 'user-input' : 'approval')
        );
        if (requests.length !== 1)
          throw new Error('The original pending request association is contradictory.');
        resultItemId = requireUsableRecord(
          store,
          db.sqlite,
          requests[0]!.requestId,
          workspaceId,
          threadId
        ).requestItemId;
      } finally {
        db.sqlite.close();
      }
    } else {
      resultItemId = deriveEntityId('it', [
        CONVERSATION_RESULT_ITEM_ROLE[metadata.resultKind],
        currentTurn.id,
      ]);
    }
    const userItem = itemRevisions.find((item) => item.id === userItemId);
    const resultItem = itemRevisions.find((item) => item.id === resultItemId);
    const currentUserItem = currentTurn.items.find((item) => item.id === userItemId);
    const currentResultItem = currentTurn.items.find((item) => item.id === resultItemId);

    if (
      record.response.kind !== 'turn' ||
      workspaceIdForOwner(currentTurn.owner) !== workspaceId ||
      currentTurn.threadId !== threadId ||
      canonicalIdentifierName(currentTurn.triggerActor) !== canonicalIdentifierName(triggerActor) ||
      userItem?.type !== 'user-message' ||
      userItem.status !== 'completed' ||
      !userItem.completedAt ||
      canonicalIdentifierName(userItem.actor) !== canonicalIdentifierName(triggerActor) ||
      workspaceIdForOwner(userItem.owner) !== workspaceId ||
      userItem.threadId !== threadId ||
      userItem.turnId !== currentTurn.id ||
      !resultItem ||
      resultItem.owner.kind !== 'workspace' ||
      resultItem.owner.workspaceId !== workspaceId ||
      resultItem.threadId !== threadId ||
      resultItem.turnId !== currentTurn.id ||
      currentTurn.startedAt !== userItem.createdAt ||
      resultItem.createdAt !== userItem.createdAt ||
      !currentUserItem ||
      currentUserItem.type !== 'user-message' ||
      currentUserItem.createdAt !== userItem.createdAt ||
      canonicalIdentifierName(currentUserItem.actor) !== canonicalIdentifierName(triggerActor) ||
      !currentResultItem ||
      currentResultItem.type !== resultItem.type ||
      currentResultItem.createdAt !== resultItem.createdAt
    ) {
      throw new Error('Chat command owner contradiction.');
    }

    // Preserve the first canonical revisions through the accepted result boundary, including selected Artifact and summary Items. Later publication is not part of this receipt.
    const resultIndex = currentTurn.items.findIndex((item) => item.id === resultItemId);
    const acceptedItems = currentTurn.items.slice(0, resultIndex + 1).map((item) => {
      const original = itemRevisions.find((revision) => revision.id === item.id);
      if (
        !original ||
        original.turnId !== currentTurn.id ||
        original.threadId !== threadId ||
        workspaceIdForOwner(original.owner) !== workspaceId
      )
        throw new Error('The original conversation Item projection is unavailable.');
      return original;
    });
    if (metadata.resultKind === 'clarification') {
      if (
        metadata.status !== 202 ||
        metadata.downstream !== null ||
        resultItem.type !== 'user-input-request' ||
        resultItem.status !== 'completed' ||
        resultItem.completedAt !== resultItem.createdAt ||
        resultItem.responsibleUserId !== actorId ||
        currentResultItem.type !== 'user-input-request' ||
        currentResultItem.responsibleUserId !== actorId
      ) {
        throw new Error('Chat clarification owner contradiction.');
      }

      return {
        body: ConversationCommandBodySchema.parse({
          outcome: 'clarification-needed',
          explanation: resultItem.assistantHandoff
            ? 'Confirm the exact shared work before execution.'
            : 'The Assistant needs a concrete request before choosing a mode.',
          turn: {
            ...currentTurn,
            items: acceptedItems,
          },
          item: resultItem,
          handoff: null,
        }),
        downstream: null,
        resultKind: metadata.resultKind,
        status: metadata.status,
      };
    }

    if (
      !resultItem.completedAt ||
      currentTurn.status !== 'completed' ||
      currentTurn.completedAt !== resultItem.completedAt
    ) {
      throw new Error('Chat terminal result Item is incomplete.');
    }

    let outcome: ConversationCommandBody['outcome'];
    let explanation: string;
    let handoff: ConversationCommandBody['handoff'] = null;

    if (metadata.resultKind === 'knowledge-answer' || metadata.resultKind === 'provider-answer') {
      if (
        resultItem.type !== 'assistant-message' ||
        resultItem.status !== 'completed' ||
        metadata.downstream !== null ||
        metadata.status !== 200
      ) {
        throw new Error('Chat answer owner contradiction.');
      }

      outcome = 'answered';
      explanation =
        metadata.resultKind === 'knowledge-answer'
          ? knowledgeReceivingThread
            ? 'The Knowledge Manager answered the Workspace Knowledge query.'
            : legacyKnowledgeAnswerExplanation(
                repositoryWorkspaceDb,
                workspaceId,
                currentTurn.threadId,
                currentTurn.id,
                resultItem.text
              )
          : 'The Assistant answered directly.';
    } else if (metadata.resultKind === 'task-handoff') {
      if (
        resultItem.type !== 'status' ||
        resultItem.status !== 'completed' ||
        !resultItem.summary ||
        metadata.status !== 202 ||
        metadata.downstream?.kind !== 'task'
      ) {
        throw new Error('Chat Task handoff owner contradiction.');
      }

      const downstreamTurn = store.getTurnById(metadata.downstream.turnId);

      const receivingThreadId = conversationTaskThreadId(
        triggerActor,
        workspaceId,
        threadId,
        record.requestId
      );
      const receivingThread = store.getThread(workspaceId, receivingThreadId);
      if (
        receivingThread.parentThreadId !== threadId ||
        receivingThreadId === threadId ||
        downstreamTurn.id === currentTurn.id ||
        workspaceIdForOwner(downstreamTurn.owner) !== workspaceId ||
        downstreamTurn.threadId !== receivingThreadId ||
        downstreamTurn.id !==
          conversationTaskTurnId(
            triggerActor,
            workspaceId,
            threadId,
            receivingThreadId,
            record.requestId
          ) ||
        (!(downstreamTurn.status === 'pending' || downstreamTurn.status === 'running') &&
          !downstreamTurn.items.some(
            (item) =>
              item.id === deriveEntityId('it', ['task-user', downstreamTurn.id]) &&
              item.type === 'user-message' &&
              item.status === 'completed'
          ))
      ) {
        throw new Error('Chat Task downstream owner contradiction.');
      }

      if (downstreamTurn.status === 'pending' || downstreamTurn.status === 'running') {
        if (!coreDb) throw new Error('Chat Task runtime owners are unavailable.');
        const workspaceDb = repositoryWorkspaceDb(workspaceId);
        try {
          // The existing handoff checkpoint binds the Assistant's initiating text.
          verifyAcceptedTurnLineage({
            coreDb,
            store,
            actorId,
            workspaceId,
            threadId: receivingThreadId,
            requestId: record.requestId,
            turnId: downstreamTurn.id,
            task: { workspaceDb, requestInputHash: record.inputHash },
          });
        } finally {
          workspaceDb.sqlite.close();
        }
      }
      outcome = 'task-handoff';
      explanation = resultItem.summary;
      handoff = { targetMode: 'task', reason: resultItem.summary, statusItemId: resultItem.id };
    } else if (metadata.resultKind === 'goal-intent') {
      if (resultItem.type !== 'status' || metadata.downstream?.kind !== 'goal')
        throw new Error('Goal intent result contradicts its receipt.');
      outcome = 'accepted';
      explanation = resultItem.summary ?? 'Goal intent revised.';
    } else if (metadata.resultKind === 'goal-handoff') {
      if (
        resultItem.type !== 'status' ||
        resultItem.status !== 'completed' ||
        !resultItem.summary ||
        metadata.status !== 202 ||
        metadata.downstream?.kind !== 'goal'
      ) {
        throw new Error('Chat Goal handoff owner contradiction.');
      }

      // Shared handoff history remains readable when its former Goal owner is absent.

      outcome = 'goal-handoff';
      explanation = resultItem.summary;
      handoff = { targetMode: 'goal', reason: resultItem.summary, statusItemId: resultItem.id };
    } else {
      if (
        resultItem.type !== 'status' ||
        resultItem.status !== 'completed' ||
        !resultItem.summary ||
        metadata.downstream !== null
      ) {
        throw new Error('Chat refusal owner contradiction.');
      }

      outcome = 'refused';
      explanation = resultItem.summary;
    }

    return {
      body: ConversationCommandBodySchema.parse({
        outcome,
        explanation,
        turn: {
          ...currentTurn,
          items: acceptedItems,
        },
        item: resultItem,
        handoff,
      }),
      downstream: metadata.downstream,
      resultKind: metadata.resultKind,
      status: metadata.status,
    };
  } catch (error) {
    if (record.response.conversationMetadata?.resultKind === 'worker-turn')
      throw taskCheckpointRecoveryRefusal(
        error,
        'The Chat command receipt does not match its durable Turn lineage.'
      );
    throw new TurnStartValidationError(
      'recovery_required',
      record.response.conversationMetadata?.resultKind === 'knowledge-answer' &&
        record.response.conversationMetadata.receivingThreadId !== record.scope.threadId
        ? 'The Knowledge Manager receipt conflicts with retained history. Inspect the originating and receiving Threads, then start a new request with a new requestId.'
        : 'The Chat command receipt does not match its durable Turn lineage.',
      409,
      { cause: error }
    );
  }
}

/** Names the receiving Knowledge Manager Thread from the unchanged originating command scope. */
function conversationKnowledgeThreadId(
  actor: ActorRef,
  workspaceId: string,
  threadId: string,
  requestId: string
): string {
  return deriveEntityId('th', [
    'conversation-knowledge-manager',
    actor,
    workspaceId,
    threadId,
    requestId,
  ]);
}

/**
 * Rebuilds one accepted Task Mode response from its receipt and durable Turn owners.
 *
 * @param store Store that owns the original Task Turn and Items.
 * @param actorId Actor bound into the command scope.
 * @param coreDb Optional Core storage needed for Goal and review owners.
 * @param repositoryWorkspaceDb Opens the Workspace database for Goal-owner validation.
 * @param workspaceId Workspace bound into the command scope.
 * @param threadId Thread bound into the command scope.
 * @param record Completed command receipt.
 * @param joinTerminalCloseout Joins the original live owner when closeout still needs to settle.
 * @returns Original Task response without rerunning Coordinator or downstream effects.
 * @throws TurnStartValidationError when the receipt and durable owners disagree.
 */
async function replayTaskModeCommand(
  store: FsStore,
  actorId: string,
  coreDb: CoreDb | undefined,
  repositoryWorkspaceDb: (workspaceId: string) => WorkspaceDb,
  workspaceId: string,
  threadId: string,
  record: CommandRequestRecord,
  joinTerminalCloseout?: (turn: z.infer<typeof TurnSchema>) => Promise<void>
): Promise<StartTaskModeResponse> {
  try {
    let currentTurn = store.getTurnById(record.response.id);

    if (
      record.response.kind !== 'turn' ||
      workspaceIdForOwner(currentTurn.owner) !== workspaceId ||
      currentTurn.threadId !== threadId
    ) {
      throw new Error('Task command owner contradiction.');
    }

    if (currentTurn.id === directTaskModeTurnId(actorId, workspaceId, threadId, record.requestId)) {
      if (currentTurn.status === 'pending' || currentTurn.status === 'running') {
        if (!coreDb) throw new Error('Task runtime owners are unavailable.');
        const workspaceDb = repositoryWorkspaceDb(workspaceId);
        try {
          try {
            verifyAcceptedTurnLineage({
              coreDb,
              store,
              actorId,
              workspaceId,
              threadId,
              requestId: record.requestId,
              turnId: currentTurn.id,
              task: { workspaceDb, requestInputHash: record.inputHash },
            });
          } catch (error) {
            // The native writer can publish terminal state between these reads.
            // A settled Turn must use terminal proof, not the live admission predicate.
            if (!(error instanceof TurnStartValidationError) || error.code !== 'recovery_required')
              throw error;
            currentTurn = store.getTurnById(record.response.id);
            if (currentTurn.status === 'pending' || currentTurn.status === 'running') throw error;
          }
          if (currentTurn.status === 'pending' || currentTurn.status === 'running')
            return StartTaskModeResponseSchema.parse({
              state: pendingRequestTaskState(store, workspaceDb, workspaceId, threadId, 'running'),
              turn: currentTurn,
              completion: null,
              evidence: taskModeEvidenceForTurn(
                store,
                workspaceDb,
                workspaceId,
                threadId,
                currentTurn
              ),
            });
        } finally {
          workspaceDb.sqlite.close();
        }
      }
      // A receipt published at admission cannot bypass an unfinished or contradictory closeout.
      if (joinTerminalCloseout) await joinTerminalCloseout(currentTurn);
      if (coreDb) {
        const workspaceDb = repositoryWorkspaceDb(workspaceId);
        try {
          const checkpoint = getWorkerCheckpoint(
            workspaceDb,
            workspaceId,
            threadId,
            currentTurn.id
          );
          if (checkpoint)
            return await recoverDirectTaskModeCheckpoint({
              coreDb,
              store,
              workspaceDb,
              workspaceId,
              threadId,
              requestId: record.requestId,
              requestInputHash: record.inputHash,
              turnId: currentTurn.id,
              checkpoint,
            });
          if (currentTurn.status === 'failed' && !store.getTurnLineage(currentTurn)?.launchId)
            return await recoverSessionlessTaskAdmission({
              coreDb,
              store,
              workspaceDb,
              workspaceId,
              threadId,
              turnId: currentTurn.id,
              requestId: record.requestId,
              requestInputHash: record.inputHash,
              checkpoint: null,
            });
        } finally {
          workspaceDb.sqlite.close();
        }
      }
      const initiatingItem = currentTurn.items.find(
        (item) => item.id === deriveEntityId('it', ['task-user', currentTurn.id])
      );
      const closedGate = classifyClosedWorkerApprovalGate(store, currentTurn);
      if (
        !closedGate &&
        currentTurn.items.some(
          (item) => item.type === 'approval-decision' || item.type === 'user-input-response'
        )
      ) {
        throw new Error('Task worker Gate owner contradiction.');
      }
      const stopReason =
        closedGate?.stopReason ?? taskModeTerminalStopReason(store, currentTurn.id);

      if (
        initiatingItem?.type !== 'user-message' ||
        initiatingItem.status !== 'completed' ||
        !stopReason ||
        currentTurn.status !== turnStatusForCanonicalWorkerStopReason(stopReason)
      ) {
        throw new Error('Task worker Turn owner contradiction.');
      }

      const workspaceDb = coreDb ? repositoryWorkspaceDb(workspaceId) : null;

      try {
        return StartTaskModeResponseSchema.parse({
          state: pendingRequestTaskState(
            store,
            workspaceDb,
            workspaceId,
            threadId,
            closedGate
              ? closedGate.stopReason === 'aborted'
                ? 'cancelled'
                : 'blocked'
              : taskModeStateForStopReason(stopReason)
          ),
          turn: currentTurn,
          completion: closedGate
            ? null
            : taskModeCompletionForTurn(store, workspaceId, threadId, currentTurn),
          evidence: taskModeEvidenceForTurn(store, workspaceDb, workspaceId, threadId, currentTurn),
        });
      } finally {
        workspaceDb?.sqlite.close();
      }
    }

    throw new Error('Task command does not name a current direct Task Turn.');
  } catch (error) {
    throw taskCheckpointRecoveryRefusal(
      error,
      'The Task command receipt does not match its durable owner lineage.'
    );
  }
}

/**
 * Completes product publication only after the initiating mode has established its command owner.
 * @param input Existing exact checkpoint and product owners.
 * @throws TurnStartValidationError when retained owners contradict the recovery proof.
 */
async function publishCheckpointNeverSubmittedFailure(input: TaskCheckpointOwners): Promise<void> {
  if (!(await hasTaskCheckpointNeverSubmittedProof(input))) return;
  const turn = readTaskCheckpointProof(() => input.store.getTurnById(input.checkpoint.turnId));
  await terminalizeGovernedWorkerTurn({
    store: input.store,
    turnId: turn.id,
    launchId: input.checkpoint.workerSessionId,
    requestId: input.checkpoint.requestId,
    completedAt: turn.completedAt ?? new Date().toISOString(),
    outcome: 'failed',
    errorCode: turn.error?.code ?? 'worker_governance_turn_failed',
    message: turn.error?.message ?? 'The worker attempt failed to start.',
  });
  await cancelNeverAllocatedWorkerJournal(
    input.coreDb,
    input.store,
    input.workspaceDb,
    input.checkpoint
  ).catch((error: unknown) => {
    if (error instanceof ControlStoreWorkerError) throw error;
    throw taskCheckpointRecoveryRefusal(error);
  });
}

/** Exact command and retained owners for direct Task checkpoint recovery. */
type DirectTaskCheckpointRecoveryInput = {
  readonly coreDb: CoreDb;
  readonly store: FsStore;
  readonly workspaceDb: WorkspaceDb;
  readonly workspaceId: string;
  readonly threadId: string;
  readonly requestId: string;
  readonly requestInputHash: string;
  readonly turnId: string;
  readonly checkpoint: WorkerCheckpointRecord;
};

/** Exact Core, product, and Workspace owners of a retained Task checkpoint. */
type TaskCheckpointOwners = Pick<
  DirectTaskCheckpointRecoveryInput,
  'coreDb' | 'store' | 'workspaceDb' | 'checkpoint'
>;

/** Uses the same refusal for contradictory checkpoint reads in Boot and command replay. */
function taskCheckpointRecoveryRefusal(
  error: unknown,
  message = 'The Task checkpoint has no complete recovery proof.'
): TurnStartValidationError {
  if (error instanceof TurnStartValidationError && error.code === 'recovery_required') return error;
  return new TurnStartValidationError(
    'recovery_required',
    error instanceof OperationError && error.code === 'recovery_required' ? error.message : message,
    409,
    { cause: error }
  );
}

/** Keeps durable proof failures inside the checkpoint owner's typed boundary. */
function readTaskCheckpointProof<Value>(read: () => Value): Value {
  try {
    return read();
  } catch (error) {
    throw taskCheckpointRecoveryRefusal(error);
  }
}

/** Checks the exact accepted failed-start alternative without granting any write authority. */
function hasTaskCheckpointNeverSubmittedProof(input: TaskCheckpointOwners): Promise<boolean> {
  const { coreDb, store, workspaceDb, checkpoint } = input;
  return hasWorkerCheckpointNeverSubmittedProof(coreDb, store, workspaceDb, checkpoint).catch(
    (error) => {
      throw taskCheckpointRecoveryRefusal(error);
    }
  );
}

/** Reads the exact retained terminal outcome under the typed checkpoint boundary. */
function readTaskCheckpointStopReason(input: TaskCheckpointOwners): Promise<StopReason> {
  const { coreDb, store, workspaceDb, checkpoint } = input;
  return recoverWorkerCheckpointStopReason(coreDb, store, workspaceDb, checkpoint).catch(
    (error) => {
      throw taskCheckpointRecoveryRefusal(error);
    }
  );
}

/** Reuses Boot classification for closed restart checkpoints encountered by command replay. */
async function recoverReplayWorkerCheckpoint(
  owners: Omit<TaskCheckpointOwners, 'checkpoint'>,
  lineage: Pick<WorkerCheckpointRecord, 'workspaceId' | 'threadId' | 'turnId'>
): Promise<void> {
  const { coreDb, workspaceDb } = owners;
  const { workspaceId, threadId, turnId } = lineage;
  const readCheckpoint = () => getWorkerCheckpoint(workspaceDb, workspaceId, threadId, turnId);
  const original = readTaskCheckpointProof(readCheckpoint);
  if (!original) return;
  const neverSubmitted = await hasTaskCheckpointNeverSubmittedProof({
    ...owners,
    checkpoint: original,
  });
  // A peer can collect the checkpoint during the Native read. Replay still verifies the terminal receipt.
  if (!readTaskCheckpointProof(readCheckpoint)) return;
  if (
    neverSubmitted ||
    readTaskCheckpointProof(() =>
      listSchedulerExecutionAttemptsForTurn(coreDb, original).some(
        (attempt) => attempt.terminalCause === 'restart-before-effects'
      )
    )
  )
    await classifyDirectTaskCheckpointAfterSchedulerRecovery({ ...owners, checkpoint: original });
}

type TaskCheckpointRepairResults = {
  projection: StartTaskModeResponse;
  classification: 'complete' | 'live';
};

type TaskCheckpointRepairs = {
  [K in keyof TaskCheckpointRepairResults]: Map<
    string,
    { checkpoint: WorkerCheckpointRecord; result: Promise<TaskCheckpointRepairResults[K]> }
  >;
};

const taskCheckpointRepairs = new WeakMap<CoreDb, TaskCheckpointRepairs>();

/** Joins one request-bound repair of the same retained checkpoint snapshot. */
async function joinTaskCheckpointRepair<K extends keyof TaskCheckpointRepairResults>(
  input: Pick<TaskCheckpointOwners, 'coreDb' | 'workspaceDb' | 'checkpoint'>,
  kind: K,
  repair: () => Promise<TaskCheckpointRepairResults[K]>
): Promise<TaskCheckpointRepairResults[K]> {
  let repairs = taskCheckpointRepairs.get(input.coreDb);
  if (!repairs) {
    repairs = { projection: new Map(), classification: new Map() };
    taskCheckpointRepairs.set(input.coreDb, repairs);
  }
  const { checkpoint } = input;
  // Native commit can expose the promoted stage before the original repair is acknowledged.
  const key = `${checkpoint.checkpointId}:${checkpoint.stage}`;
  const active = repairs[kind].get(key);
  if (active) {
    if (!isDeepStrictEqual(active.checkpoint, checkpoint))
      throw directTaskModeRecoveryError('The Task checkpoint changed during terminal repair.');
    return await active.result;
  }
  // A maintenance scan can hold a snapshot across an earlier checkpoint's asynchronous repair.
  const current = readTaskCheckpointProof(() =>
    getWorkerCheckpoint(
      input.workspaceDb,
      checkpoint.workspaceId,
      checkpoint.threadId,
      checkpoint.turnId
    )
  );
  if (!isDeepStrictEqual(current, checkpoint))
    throw directTaskModeRecoveryError('The Task checkpoint changed before terminal repair.');
  const result = repair();
  repairs[kind].set(key, { checkpoint, result });
  try {
    return await result;
  } finally {
    repairs[kind].delete(key);
  }
}

/**
 * Rebuilds one direct Task result from its exact request-bound worker checkpoint.
 *
 * @param input Direct Task command identity and durable owners.
 * @returns Current Task projection without rerunning Coordinator or the worker.
 * @throws TurnStartValidationError when the checkpoint owner tuple is incomplete.
 */
async function recoverDirectTaskModeCheckpoint(
  input: DirectTaskCheckpointRecoveryInput
): Promise<StartTaskModeResponse> {
  const { checkpoint } = input;
  if (
    checkpoint.requestId === input.requestId &&
    checkpoint.requestInputHash !== input.requestInputHash
  ) {
    throw new IdempotencyKeyConflictError();
  }
  if (
    checkpoint.workspaceId !== input.workspaceId ||
    checkpoint.threadId !== input.threadId ||
    checkpoint.turnId !== input.turnId ||
    checkpoint.requestId !== input.requestId ||
    checkpoint.requestInputHash !== input.requestInputHash ||
    checkpoint.goalId !== null ||
    checkpoint.taskId !== null ||
    checkpoint.iteration !== 0
  ) {
    throw directTaskModeRecoveryError('The Task checkpoint contradicts its command identity.');
  }

  let turn: z.infer<typeof TurnSchema>;
  try {
    turn = input.store.getTurn(input.workspaceId, input.threadId, input.turnId);
  } catch (cause) {
    throw directTaskModeRecoveryError('The Task checkpoint is missing its worker Turn.', cause);
  }
  if (
    turn.status === 'failed' &&
    checkpoint.workerSessionId === null &&
    !input.store.getTurnLineage(turn)?.launchId
  )
    return await recoverSessionlessTaskAdmission(input);
  const initiatingItem = turn.items.find(
    (item) => item.id === deriveEntityId('it', ['task-user', turn.id])
  );
  if (
    initiatingItem?.type !== 'user-message' ||
    initiatingItem.status !== 'completed' ||
    workspaceIdForOwner(initiatingItem.owner) !== input.workspaceId ||
    initiatingItem.threadId !== input.threadId ||
    initiatingItem.turnId !== input.turnId ||
    !checkpoint.contextDigest
  ) {
    throw directTaskModeRecoveryError('The Task checkpoint is missing its worker input Item.');
  }
  try {
    const workerRequest = StructuredWorkerDelegationRequestSchema.parse(
      JSON.parse(initiatingItem.text)
    );
    if (commandInputHash(workerRequest) !== checkpoint.contextDigest) {
      throw new Error('Worker request digest mismatch.');
    }
  } catch (cause) {
    throw directTaskModeRecoveryError(
      'The Task checkpoint worker input is not authoritative.',
      cause
    );
  }

  // A running checkpoint can need terminal promotion. A failed-start checkpoint can
  // still need product or journal repair even after its failed stage is durable.
  if (
    !(checkpoint.stage === 'running_worker' && checkpoint.stopReason === null) &&
    !(checkpoint.stage === 'failed' && checkpoint.stopReason === 'error')
  ) {
    return await projectDirectTaskModeCheckpoint(input);
  }

  return await joinTaskCheckpointRepair(input, 'projection', () =>
    projectDirectTaskModeCheckpoint(input)
  );
}

/** Publishes any required repair and projects the Task through the complete terminal proof. */
async function projectDirectTaskModeCheckpoint(
  input: DirectTaskCheckpointRecoveryInput
): Promise<StartTaskModeResponse> {
  const { checkpoint } = input;
  await publishCheckpointNeverSubmittedFailure(input);
  const turn = input.store.getTurn(input.workspaceId, input.threadId, input.turnId);

  let stage = checkpoint.stage;
  let evidence = parseWorkerCheckpointEvidence(checkpoint.diagnosticsSummary);
  const currentEvidence = taskModeEvidenceForTurn(
    input.store,
    input.workspaceDb,
    input.workspaceId,
    input.threadId,
    turn
  );
  const recoveringAcceptedFinalStatus =
    stage === 'running_worker' && checkpoint.stopReason === null;

  const stopReason = await readTaskCheckpointStopReason(input);
  if (recoveringAcceptedFinalStatus) {
    const contextAssembly = parseWorkerCheckpointContextAssembly(checkpoint.diagnosticsSummary);
    evidence = {
      itemIds: currentEvidence.itemIds,
      artifactIds: currentEvidence.artifactIds,
    };
    stage = workerTurnStageForStopReason(stopReason);
    await updateWorkerCheckpoint(input.workspaceDb, {
      authorityActor: turn.triggerActor,
      workspaceId: input.workspaceId,
      threadId: input.threadId,
      turnId: input.turnId,
      stage,
      stopReason,
      diagnosticsSummary: createWorkerCheckpointEvidenceDiagnostics(
        evidence,
        contextAssembly,
        taskWorkerFailureSummary(turn)
      ),
    });
  }

  if (stage !== workerTurnStageForStopReason(stopReason) || !evidence) {
    throw directTaskModeRecoveryError('The Task checkpoint contradicts its terminal outcome.');
  }

  const closedGate = classifyClosedWorkerApprovalGate(input.store, turn);
  if (
    (!closedGate &&
      turn.items.some(
        (item) => item.type === 'approval-decision' || item.type === 'user-input-response'
      )) ||
    (closedGate !== null &&
      (closedGate.stopReason !== stopReason ||
        !evidence.itemIds.includes(closedGate.requestItemId) ||
        !evidence.itemIds.includes(closedGate.responseItemId))) ||
    evidence.itemIds.some((itemId) => !currentEvidence.itemIds.includes(itemId)) ||
    evidence.artifactIds.some((artifactId) => !currentEvidence.artifactIds.includes(artifactId))
  ) {
    throw directTaskModeRecoveryError('The Task checkpoint evidence has no matching owner.');
  }

  return StartTaskModeResponseSchema.parse({
    state: pendingRequestTaskState(
      input.store,
      input.workspaceDb,
      input.workspaceId,
      input.threadId,
      closedGate
        ? closedGate.stopReason === 'aborted'
          ? 'cancelled'
          : 'blocked'
        : taskModeStateForStopReason(stopReason)
    ),
    turn,
    completion: closedGate
      ? null
      : taskModeCompletionForTurn(input.store, input.workspaceId, input.threadId, turn),
    evidence: currentEvidence,
  });
}

/** Collects a proved terminal Task or observes that another collector already removed it. */
async function collectProvenTaskCheckpoint(
  workspaceDb: WorkspaceDb,
  input: Omit<
    ClearWorkerCheckpointAfterTerminalStateInput,
    'skipRuntimeProvenance' | 'verifyNeverSubmittedCommand'
  >
): Promise<boolean> {
  const { coreDb, store } = input;
  return (
    (await clearWorkerCheckpointAfterTerminalState(workspaceDb, {
      ...input,
      ...(coreDb && store
        ? {
            verifyNeverSubmittedCommand: (checkpoint, attemptId) =>
              readTaskCheckpointProof(() =>
                requireOriginalWorkerAdmissionAudit(
                  { coreDb, store, workspaceDb, checkpoint },
                  attemptId
                )
              ),
          }
        : {}),
    })) ||
    !readTaskCheckpointProof(() =>
      getWorkerCheckpoint(workspaceDb, input.workspaceId, input.threadId, input.turnId)
    )
  );
}

/**
 * Classifies one conversation-owned Task checkpoint or one direct task.start checkpoint after scheduler restart fencing.
 *
 * @param input Exact Core, product, Workspace, and checkpoint owners.
 * @returns `live` for queued or reconnectable work, otherwise `complete` after receipt-first cleanup.
 * @throws TurnStartValidationError when the durable owner tuple cannot prove one safe outcome.
 */
export async function classifyDirectTaskCheckpointAfterSchedulerRecovery(
  input: TaskCheckpointOwners
): Promise<'complete' | 'live'> {
  try {
    return await classifyTaskCheckpoint(input);
  } catch (error) {
    // A posted writer supplies its own constraint and acknowledgement result.
    if (
      error instanceof ControlStoreWorkerError ||
      (error instanceof AggregateError &&
        error.errors.some((failure: unknown) => failure instanceof ControlStoreWorkerError))
    )
      throw error;
    throw taskCheckpointRecoveryRefusal(error);
  }
}

/** Joins one restart checkpoint to its retained command, Turn and execution owners. */
async function classifyTaskCheckpoint(input: TaskCheckpointOwners): Promise<'complete' | 'live'> {
  const { checkpoint } = input;
  const attempts = listSchedulerExecutionAttemptsForTurn(input.coreDb, {
    workspaceId: checkpoint.workspaceId,
    threadId: checkpoint.threadId,
    turnId: checkpoint.turnId,
  }).filter((attempt) => !isSchedulerExecutionBusyRefusal(attempt));
  // A restart interrupts and holds unfinished work; its checkpoint waits for the rebuilt recovery.
  if (
    attempts.some(
      (held) => held.phase === 'closing' && held.terminalCause === 'restart-interrupted'
    )
  )
    throw directTaskModeRecoveryError(
      'The Task was interrupted by a NanoCore restart; its resources stay held.'
    );
  const attempt = attempts[0];
  if (checkpoint.workerSessionId === null && attempts.length <= 1 && !attempt?.launchId) {
    const entries = input.coreDb.sqlite
      .prepare('SELECT queue_entry_id AS id FROM scheduler_admission_entries WHERE turn_id = ?')
      .all(checkpoint.turnId) as { id: string }[];
    if (entries.length > 0) {
      if (entries.length !== 1)
        throw directTaskModeRecoveryError('The sessionless Task has no unique admission owner.');
      const recovered = await recoverSessionlessTaskAdmission({ ...checkpoint, ...input });
      if (recovered.turn.status !== 'failed') return 'live';
      if (!(await collectProvenTaskCheckpoint(input.workspaceDb, checkpoint)))
        throw directTaskModeRecoveryError(
          'The sessionless Task checkpoint is not ready for cleanup.'
        );
      return 'complete';
    }
  }
  if (attempts.length !== 1 || !attempt || attempt.launchId !== checkpoint.workerSessionId) {
    return clearStaleDirectTaskCheckpointWithoutExactAttempt(input, attempts);
  }
  let admission: ReturnType<typeof requireSchedulerExecutionAttemptAdmissionContext>;
  try {
    admission = requireSchedulerExecutionAttemptAdmissionContext(input.coreDb, attempt.attemptId);
  } catch (cause) {
    throw directTaskModeRecoveryError(
      'The boot Task checkpoint has no scheduler admission owner.',
      cause
    );
  }
  if (
    admission.requestId !== checkpoint.requestId ||
    !['user', 'integration'].includes(admission.triggerActor.kind)
  ) {
    throw directTaskModeRecoveryError(
      'The boot Task scheduler admission contradicts its human command identity.'
    );
  }
  const conversationOwner = findExactConversationWorkerOwnerReceipt(input.store, {
    actorId: admission.triggerActor.id,
    workspaceId: checkpoint.workspaceId,
    receivingThreadId: checkpoint.threadId,
    requestId: checkpoint.requestId,
    requestInputHash: checkpoint.requestInputHash,
    turnId: checkpoint.turnId,
  });
  if (conversationOwner)
    return await joinTaskCheckpointRepair(input, 'classification', () =>
      classifyConversationWorkerCheckpoint(input)
    );
  const turnInput = await readScheduledAdmissionText(input.coreDb, admission);
  if (turnInput === null)
    throw directTaskModeRecoveryError('The boot Task admission input requires recovery.');
  const outcomeSource = readAssistantTaskHandoffSource(input.store, input.workspaceDb, {
    ...checkpoint,
    turnInput,
    modelId: admission.modelId,
    triggerActor: admission.triggerActor,
  });
  if (outcomeSource) {
    if (checkpoint.goalId !== null || checkpoint.taskId !== null || checkpoint.iteration !== 0)
      throw directTaskModeRecoveryError(
        'The Assistant Task checkpoint contradicts its source tuple.'
      );
    const retry = resolveInterruptedWorkerRetryDecision(
      input.coreDb,
      input.store,
      input.workspaceDb,
      checkpoint
    );
    if (retry.status === 'reconnect-pending') return 'live';
    const response = await recoverDirectTaskModeCheckpoint({ ...checkpoint, ...input });
    const current = getWorkerCheckpoint(
      input.workspaceDb,
      checkpoint.workspaceId,
      checkpoint.threadId,
      checkpoint.turnId
    );
    if (!current || !hasClosedDirectTaskGateReceipt(input.store, TurnSchema.parse(response.turn)))
      throw directTaskModeRecoveryError(
        'The Assistant Task closeout has contradictory canonical owners.'
      );
    if (
      !(await clearWorkerCheckpointAfterTerminalState(input.workspaceDb, {
        coreDb: input.coreDb,
        store: input.store,
        ...checkpoint,
      }))
    )
      throw directTaskModeRecoveryError('The Assistant Task checkpoint is not ready for cleanup.');
    return 'complete';
  }
  const expectedTurnId = directTaskModeTurnId(
    admission.triggerActor.id,
    checkpoint.workspaceId,
    checkpoint.threadId,
    checkpoint.requestId
  );
  if (
    checkpoint.goalId !== null ||
    checkpoint.taskId !== null ||
    checkpoint.iteration !== 0 ||
    checkpoint.turnId !== expectedTurnId
  ) {
    throw directTaskModeRecoveryError('The boot Task checkpoint contradicts its command identity.');
  }

  const scope = {
    actorId: admission.triggerActor.id,
    workspaceId: checkpoint.workspaceId,
    threadId: checkpoint.threadId,
  };
  const receipt = input.store.getCommandRequest(
    'task.start',
    checkpoint.requestId,
    scope,
    input.workspaceDb
  );
  if (
    receipt &&
    (receipt.inputHash !== checkpoint.requestInputHash ||
      receipt.response.kind !== 'turn' ||
      receipt.response.id !== checkpoint.turnId)
  ) {
    throw directTaskModeRecoveryError('The boot Task receipt contradicts its checkpoint owner.');
  }
  const needsOriginalReceipt = attempt.terminalCause === 'restart-before-effects';
  if (needsOriginalReceipt && !receipt)
    throw directTaskModeRecoveryError('The boot Task has no original command receipt.');
  const retryDecision = resolveInterruptedWorkerRetryDecision(
    input.coreDb,
    input.store,
    input.workspaceDb,
    checkpoint
  );
  if (retryDecision.status === 'reconnect-pending') {
    return 'live';
  }

  const response = await recoverDirectTaskModeCheckpoint({
    coreDb: input.coreDb,
    store: input.store,
    workspaceDb: input.workspaceDb,
    workspaceId: checkpoint.workspaceId,
    threadId: checkpoint.threadId,
    requestId: checkpoint.requestId,
    requestInputHash: checkpoint.requestInputHash,
    turnId: checkpoint.turnId,
    checkpoint,
  });
  const recoveredCheckpoint = getWorkerCheckpoint(
    input.workspaceDb,
    checkpoint.workspaceId,
    checkpoint.threadId,
    checkpoint.turnId
  );
  const turn = TurnSchema.parse(response.turn);
  if (!recoveredCheckpoint && (!receipt || !isSealedTurnTerminal(turn.status))) {
    throw directTaskModeRecoveryError(
      'The boot Task checkpoint disappeared during classification.'
    );
  }
  if (!hasClosedDirectTaskGateReceipt(input.store, turn)) {
    throw directTaskModeRecoveryError('The closed Task Gate has no response command receipt.');
  }
  // The exact receipt and completed terminal proof allow collection by a peer.
  if (!recoveredCheckpoint) return 'complete';
  if (!receipt) {
    // Recovery replays the complete native terminal owner; a receipt cannot escape its original execution proof.
    if (
      turn.status !== 'completed' &&
      turn.status !== 'failed' &&
      turn.status !== 'cancelled' &&
      turn.status !== 'interrupted'
    ) {
      throw directTaskModeRecoveryError('The missing Task receipt has no sealed terminal owner.');
    }
    const createdAt = new Date().toISOString();
    await input.store.completeTurn(
      turn.id,
      {},
      {
        ...(await workerTurnTerminalPublication(input.workspaceDb, turn.id, turn.status)),
        requestId: checkpoint.requestId,
        ...(recoveredCheckpoint.stopReason ? { stopReason: recoveredCheckpoint.stopReason } : {}),
        command: {
          receipt: {
            key: commandRequestKey('task.start', checkpoint.requestId, scope),
            command: 'task.start',
            requestId: checkpoint.requestId,
            scope,
            inputHash: checkpoint.requestInputHash,
            response: { kind: 'turn', id: checkpoint.turnId },
            createdAt,
            expiresAt: commandRequestExpiresAt(createdAt),
          },
          audit: {
            ...prepareAuditEvent({
              workspaceId: checkpoint.workspaceId,
              threadId: checkpoint.threadId,
              turnId: checkpoint.turnId,
              requestId: checkpoint.requestId,
              actor: turn.triggerActor,
              category: 'command',
              action: 'task.start',
              resource: `turn:${checkpoint.turnId}`,
              outcome: 'succeeded',
              summary: 'Recovered Task result published from its original terminal execution.',
              now: new Date(createdAt),
            }),
            createdAt,
            occurredAt: createdAt,
          },
        },
      }
    );
  }
  if (
    !(await collectProvenTaskCheckpoint(input.workspaceDb, {
      coreDb: input.coreDb,
      store: input.store,
      workspaceId: checkpoint.workspaceId,
      threadId: checkpoint.threadId,
      turnId: checkpoint.turnId,
    }))
  ) {
    throw directTaskModeRecoveryError('The boot Task checkpoint is not ready for cleanup.');
  }
  return 'complete';
}

/** Proves the original Task or conversation command and its receiving Turn's admission Audit. */
function requireOriginalWorkerAdmissionAudit(input: TaskCheckpointOwners, attemptId: string): void {
  const { checkpoint, coreDb, store, workspaceDb } = input;
  const { workspaceId, threadId, turnId, requestId, requestInputHash } = checkpoint;
  const { triggerActor: actor } = requireSchedulerExecutionAttemptAdmissionContext(
    coreDb,
    attemptId
  );
  const receipt =
    turnId === directTaskModeTurnId(actor.id, workspaceId, threadId, requestId)
      ? store.getCommandRequest(
          'task.start',
          requestId,
          { actorId: actor.id, workspaceId, threadId },
          workspaceDb
        )
      : findExactConversationWorkerOwnerReceipt(store, {
          actorId: actor.id,
          workspaceId,
          receivingThreadId: threadId,
          requestId,
          requestInputHash,
          turnId,
        });
  if (
    receipt?.inputHash !== requestInputHash ||
    receipt.response.kind !== 'turn' ||
    receipt.response.id !== turnId
  )
    throw directTaskModeRecoveryError('The Task checkpoint has no exact original command receipt.');

  // A selected Worker can receive the Turn in a different Thread from the receipt scope.
  const rows = workspaceDb.sqlite
    .prepare(`SELECT * FROM audit_events WHERE workspace_id=? AND thread_id=? AND turn_id=?
      AND request_id=? AND category='command' AND action=? LIMIT 2`)
    .all(workspaceId, threadId, turnId, requestId, receipt.command);
  const audit = rows.length === 1 ? auditEventFromRow(rows[0]) : null;
  if (
    audit?.outcome !== 'succeeded' ||
    audit.resource !== `turn:${turnId}` ||
    audit.createdAt !== receipt.createdAt ||
    !isDeepStrictEqual(audit.actor, actor)
  )
    throw directTaskModeRecoveryError('The Task checkpoint has no exact original admission Audit.');
}

/** Repairs the checkpoint and collects it after the exact conversation receipt is proved. */
async function classifyConversationWorkerCheckpoint(
  input: TaskCheckpointOwners
): Promise<'complete' | 'live'> {
  const { checkpoint } = input;
  if (checkpoint.goalId !== null || checkpoint.taskId !== null || checkpoint.iteration !== 0) {
    throw directTaskModeRecoveryError('The boot Task checkpoint contradicts its command identity.');
  }
  const conversationRetryDecision = resolveInterruptedWorkerRetryDecision(
    input.coreDb,
    input.store,
    input.workspaceDb,
    checkpoint
  );
  if (conversationRetryDecision.status === 'reconnect-pending') {
    return 'live';
  }
  const conversationTurn = input.store.getTurnById(checkpoint.turnId);
  const neverSubmitted = await hasTaskCheckpointNeverSubmittedProof(input);
  if (neverSubmitted) {
    const resultItem = conversationTurn.items.find(
      (item) => item.id === deriveEntityId('it', ['worker-result', conversationTurn.id])
    );
    if (
      resultItem?.type !== 'status' ||
      resultItem.status !== 'completed' ||
      workspaceIdForOwner(resultItem.owner) !== checkpoint.workspaceId ||
      resultItem.threadId !== checkpoint.threadId ||
      resultItem.turnId !== checkpoint.turnId
    )
      throw directTaskModeRecoveryError('The conversation Worker result is contradictory.');
    await publishCheckpointNeverSubmittedFailure(input);
  }
  const stopReason = await readTaskCheckpointStopReason(input);
  if (neverSubmitted)
    await persistConversationWorkerResultItem(
      input.store,
      checkpoint.workspaceId,
      checkpoint.threadId,
      checkpoint.turnId,
      conversationTurn.agentId!
    );
  if (checkpoint.stage === 'running_worker' && checkpoint.stopReason === null) {
    const turn = input.store.getTurn(
      checkpoint.workspaceId,
      checkpoint.threadId,
      checkpoint.turnId
    );
    const evidence = taskModeEvidenceForTurn(
      input.store,
      input.workspaceDb,
      checkpoint.workspaceId,
      checkpoint.threadId,
      turn
    );
    await updateWorkerCheckpoint(input.workspaceDb, {
      authorityActor: turn.triggerActor,
      workspaceId: checkpoint.workspaceId,
      threadId: checkpoint.threadId,
      turnId: checkpoint.turnId,
      stage: workerTurnStageForStopReason(stopReason),
      stopReason,
      diagnosticsSummary: createWorkerCheckpointEvidenceDiagnostics(
        evidence,
        parseWorkerCheckpointContextAssembly(checkpoint.diagnosticsSummary)
      ),
    });
  }
  const recoveredConversationCheckpoint = getWorkerCheckpoint(
    input.workspaceDb,
    checkpoint.workspaceId,
    checkpoint.threadId,
    checkpoint.turnId
  );
  if (
    !recoveredConversationCheckpoint &&
    !isSealedTurnTerminal(input.store.getTurnById(checkpoint.turnId).status)
  ) {
    throw directTaskModeRecoveryError(
      'The boot Task checkpoint disappeared during classification.'
    );
  }
  if (
    !(await collectProvenTaskCheckpoint(input.workspaceDb, {
      coreDb: input.coreDb,
      store: input.store,
      workspaceId: checkpoint.workspaceId,
      threadId: checkpoint.threadId,
      turnId: checkpoint.turnId,
    }))
  ) {
    throw directTaskModeRecoveryError('The boot Task checkpoint is not ready for cleanup.');
  }
  return 'complete';
}

/**
 * Recovers accepted Task admission before any AgentSession or native execution exists.
 *
 * Scheduler input is authoritative before the executor publishes its input Item.
 * A failed preparation closes only with its original receipt and complete canonical failure proof; missing or contradictory execution owners remain inspectable.
 * After checkpoint collection, replay validates the retained admission, receipt, canonical failure and execution absence without synthesizing checkpoint or session authority.
 *
 * @param input Exact Core, product, Workspace and checkpoint owners.
 * @returns Current Task projection; a retained preparing checkpoint is projected failed only after complete proof.
 * @throws TurnStartValidationError when admission, execution absence or terminal proof conflicts.
 */
async function recoverSessionlessTaskAdmission(input: {
  readonly coreDb: CoreDb;
  readonly store: FsStore;
  readonly workspaceDb: WorkspaceDb;
  readonly checkpoint: WorkerCheckpointRecord | null;
  readonly workspaceId: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly requestId: string;
  readonly requestInputHash: string;
}): Promise<StartTaskModeResponse> {
  const { checkpoint } = input;
  const nativeExecution = await getControlStoreWorkerClient().readNanoHostSnapshot(
    input.coreDb.dataRoot,
    'nanohost.core-task-execution',
    [{ workspaceId: input.workspaceId, threadId: input.threadId, turnId: input.turnId }]
  );
  const entries = input.coreDb.sqlite
    .prepare('SELECT queue_entry_id AS id FROM scheduler_admission_entries WHERE turn_id = ?')
    .all(input.turnId) as { id: string }[];
  const attempts = listSchedulerExecutionAttemptsForTurn(input.coreDb, input).filter(
    (attempt) => !isSchedulerExecutionBusyRefusal(attempt)
  );
  if (entries.length !== 1 || attempts.length > 1)
    throw directTaskModeRecoveryError('The sessionless Task has no unique admission owner.');
  let admission: ReturnType<typeof requireSchedulerAdmissionEntry>;
  let turn: ReturnType<FsStore['getTurn']>;
  try {
    admission = requireSchedulerAdmissionEntry(input.coreDb, entries[0]!.id);
  } catch (error) {
    throw directTaskModeRecoveryError('The sessionless Task admission requires recovery.', error);
  }
  try {
    turn = input.store.getTurn(input.workspaceId, input.threadId, input.turnId);
  } catch (cause) {
    throw directTaskModeRecoveryError('The Task checkpoint is missing its worker Turn.', cause);
  }
  const attempt = attempts[0];
  const turnInput = await readScheduledAdmissionText(input.coreDb, admission);
  if (turnInput === null)
    throw directTaskModeRecoveryError('The sessionless Task admission input requires recovery.');
  let workerRequest: ReturnType<typeof StructuredWorkerDelegationRequestSchema.parse>;
  try {
    workerRequest = StructuredWorkerDelegationRequestSchema.parse(JSON.parse(turnInput));
  } catch (error) {
    throw directTaskModeRecoveryError('The sessionless Task admission input is invalid.', error);
  }
  const context = checkpoint
    ? parseWorkerCheckpointContextAssembly(checkpoint.diagnosticsSummary)
    : null;
  if (
    (checkpoint !== null &&
      (checkpoint.goalId !== null ||
        checkpoint.taskId !== null ||
        checkpoint.iteration !== 0 ||
        checkpoint.workerSessionId !== null ||
        checkpoint.workspaceId !== input.workspaceId ||
        checkpoint.threadId !== input.threadId ||
        checkpoint.turnId !== input.turnId ||
        checkpoint.requestId !== input.requestId ||
        checkpoint.requestInputHash !== input.requestInputHash ||
        !checkpoint.contextDigest ||
        context?.contextDigest !== checkpoint.contextDigest ||
        commandInputHash(workerRequest) !== checkpoint.contextDigest)) ||
    input.store.getTurnLineage(turn)?.launchId ||
    admission.workspaceId !== input.workspaceId ||
    admission.threadId !== input.threadId ||
    admission.turnId !== input.turnId ||
    admission.requestId !== input.requestId ||
    !['user', 'integration'].includes(admission.triggerActor.kind) ||
    !isDeepStrictEqual(admission.triggerActor, turn.triggerActor) ||
    admission.triggerActor.id !== turn.triggerActor.id ||
    admission.requestedAgentId !== turn.agentId ||
    (attempt &&
      (attempt.queueEntryId !== admission.queueEntryId ||
        attempt.backendId !== admission.backendId ||
        attempt.launchId !== null ||
        attempt.phase === 'closing' ||
        attempt.disposition !== 'not_accepted' ||
        attempt.operationId !== null ||
        attempt.inputRef !== null ||
        attempt.bindingRef !== null ||
        attempt.deadline !== null ||
        attempt.outcomeRef !== null ||
        attempt.fenceRef !== null))
  )
    throw directTaskModeRecoveryError(
      'The sessionless Task admission owner tuple requires recovery.'
    );
  const initiatingItem = turn.items.find(
    (item) => item.id === deriveEntityId('it', ['task-user', turn.id])
  );
  if (
    initiatingItem &&
    (initiatingItem.type !== 'user-message' ||
      initiatingItem.status !== 'completed' ||
      workspaceIdForOwner(initiatingItem.owner) !== input.workspaceId ||
      initiatingItem.threadId !== input.threadId ||
      initiatingItem.turnId !== input.turnId ||
      initiatingItem.text !== turnInput)
  )
    throw directTaskModeRecoveryError('The sessionless Task input contradicts its admission.');
  const scope = {
    actorId: admission.triggerActor.id,
    workspaceId: input.workspaceId,
    threadId: input.threadId,
  };
  const directReceipt = input.store.getCommandRequest(
    'task.start',
    input.requestId,
    scope,
    input.workspaceDb
  );
  const conversationReceipt = findExactConversationWorkerOwnerReceipt(input.store, {
    actorId: admission.triggerActor.id,
    workspaceId: input.workspaceId,
    receivingThreadId: input.threadId,
    requestId: input.requestId,
    requestInputHash: input.requestInputHash,
    turnId: input.turnId,
  });
  const outcomeSource = readAssistantTaskHandoffSource(input.store, input.workspaceDb, {
    ...input,
    turnInput,
    modelId: admission.modelId,
    triggerActor: admission.triggerActor,
  });
  if (
    outcomeSource
      ? directReceipt !== null || conversationReceipt !== null
      : directReceipt
        ? conversationReceipt !== null ||
          directReceipt.inputHash !== input.requestInputHash ||
          directReceipt.response.kind !== 'turn' ||
          directReceipt.response.id !== input.turnId ||
          input.turnId !==
            directTaskModeTurnId(scope.actorId, scope.workspaceId, scope.threadId, input.requestId)
        : !conversationReceipt
  )
    throw directTaskModeRecoveryError(
      'The sessionless Task has no exact initiating command receipt.'
    );

  // A sessionless Turn still needs independent Core, Native, and Workspace absence evidence.
  const foreignExecution = input.coreDb.sqlite
    .prepare(`SELECT 1 FROM scheduler_execution_attempts
      WHERE turn_id = ? AND (workspace_id <> ? OR thread_id <> ?) LIMIT 1`)
    .get(input.turnId, input.workspaceId, input.threadId);
  if (
    nativeExecution.state !== 'ready' ||
    !isDeepStrictEqual(nativeExecution.value.attempt, attempt)
  )
    throw directTaskModeRecoveryError('The sessionless Task NanoHost evidence is unavailable.');
  if (
    foreignExecution ||
    nativeExecution.value.effects ||
    listExportableAgentEnvironmentPackageSnapshots(input.workspaceDb, input.workspaceId).some(
      (record) => record.turnId === input.turnId
    )
  )
    throw directTaskModeRecoveryError('The sessionless Task has contradictory execution evidence.');

  if (
    turn.status === 'pending' &&
    checkpoint?.stage === 'preparing' &&
    checkpoint.stopReason === null
  ) {
    verifyAcceptedTurnLineage({
      ...input,
      ...scope,
      task: { workspaceDb: input.workspaceDb, requestInputHash: input.requestInputHash },
    });
    return StartTaskModeResponseSchema.parse({
      state: pendingRequestTaskState(
        input.store,
        input.workspaceDb,
        input.workspaceId,
        input.threadId,
        'running'
      ),
      turn,
      completion: null,
      evidence: taskModeEvidenceForTurn(
        input.store,
        input.workspaceDb,
        input.workspaceId,
        input.threadId,
        turn
      ),
    });
  }
  const terminalEvents = input.store
    .getTurnEvents(input.turnId)
    .filter((event) => event.event === 'turn.completed');
  const terminal = terminalEvents[0];
  if (
    turn.status !== 'failed' ||
    !turn.completedAt ||
    !turn.error ||
    typeof turn.error.code !== 'string' ||
    !['worker_preparation_failed', 'turn_start_failed'].includes(turn.error.code) ||
    (attempt
      ? attempt.phase !== 'closed' ||
        attempt.terminalCause !== 'turn-start-failed' ||
        admission.status !== 'admitted'
      : !['denied', 'cancelled'].includes(admission.status)) ||
    (checkpoint !== null &&
      !(
        (checkpoint.stage === 'preparing' && checkpoint.stopReason === null) ||
        (checkpoint.stage === 'failed' && checkpoint.stopReason === 'error')
      )) ||
    terminalEvents.length !== 1 ||
    terminal?.data.type !== 'turn-completed' ||
    terminal.data.stopReason !== 'error' ||
    terminal.requestId !== input.requestId ||
    terminal.workspaceId !== input.workspaceId ||
    terminal.threadId !== input.threadId ||
    terminal.turnId !== input.turnId ||
    terminal.data.turn.id !== turn.id ||
    workspaceIdForOwner(terminal.data.turn.owner) !== workspaceIdForOwner(turn.owner) ||
    terminal.data.turn.threadId !== turn.threadId ||
    terminal.data.turn.status !== 'failed' ||
    terminal.data.turn.completedAt !== turn.completedAt ||
    terminal.data.turn.agentId !== turn.agentId ||
    commandInputHash(terminal.data.turn.triggerActor) !== commandInputHash(turn.triggerActor) ||
    commandInputHash(terminal.data.turn.error) !== commandInputHash(turn.error)
  )
    throw directTaskModeRecoveryError(
      'The sessionless Task has no complete pre-effect failure proof.'
    );
  const evidence = taskModeEvidenceForTurn(
    input.store,
    input.workspaceDb,
    input.workspaceId,
    input.threadId,
    turn
  );
  const recorded = checkpoint ? parseWorkerCheckpointEvidence(checkpoint.diagnosticsSummary) : null;
  if (
    evidence.artifactIds.length > 0 ||
    (checkpoint?.stage === 'failed' && !recorded) ||
    recorded?.itemIds.some((id) => !evidence.itemIds.includes(id)) ||
    recorded?.artifactIds.some((id) => !evidence.artifactIds.includes(id))
  )
    throw directTaskModeRecoveryError(
      'The sessionless Task failure evidence contradicts its owners.'
    );
  const projectFailure = () =>
    StartTaskModeResponseSchema.parse({
      state: pendingRequestTaskState(
        input.store,
        input.workspaceDb,
        input.workspaceId,
        input.threadId,
        'failed'
      ),
      turn,
      completion: taskModeCompletionForTurn(input.store, input.workspaceId, input.threadId, turn),
      evidence,
    });
  if (checkpoint?.stage !== 'preparing') return projectFailure();
  return await joinTaskCheckpointRepair({ ...input, checkpoint }, 'projection', async () => {
    await updateWorkerCheckpoint(input.workspaceDb, {
      authorityActor: turn.triggerActor,
      workspaceId: input.workspaceId,
      threadId: input.threadId,
      turnId: input.turnId,
      stage: 'failed',
      stopReason: 'error',
      diagnosticsSummary: createWorkerCheckpointEvidenceDiagnostics(evidence, context),
    });
    return projectFailure();
  });
}

/**
 * Clears one terminal Task checkpoint that no longer has a matching execution attempt.
 *
 * A live, interrupted, missing-Turn, or contradictory owner tuple stays fail-closed.
 * Only an already collectable terminal Turn permits checkpoint cleanup here.
 * A null-session checkpoint whose sole attempt proves a failed start skips runtime provenance; every other attempt tuple keeps that check.
 *
 * @param input Exact Core, product, Workspace, and checkpoint owners.
 * @param attempts execution attempts for the checkpoint Turn, which are already not an exact match.
 * @returns `complete` after terminal checkpoint cleanup.
 * @throws TurnStartValidationError when the leftover cannot be proved terminal and without held execution.
 */
async function clearStaleDirectTaskCheckpointWithoutExactAttempt(
  input: {
    readonly coreDb: CoreDb;
    readonly store: FsStore;
    readonly workspaceDb: WorkspaceDb;
    readonly checkpoint: WorkerCheckpointRecord;
  },
  attempts: ReturnType<typeof listSchedulerExecutionAttemptsForTurn>
): Promise<'complete'> {
  const { checkpoint } = input;
  if (!isTerminalWorkerTurnStage(checkpoint.stage)) {
    throw directTaskModeRecoveryError('The boot Task checkpoint has no exact execution attempt.');
  }
  if (attempts.some((candidate) => candidate.phase !== 'closed')) {
    throw directTaskModeRecoveryError(
      'The boot Task checkpoint still has a live execution attempt.'
    );
  }
  if (attempts.length > 1) {
    throw directTaskModeRecoveryError('The boot Task checkpoint has no exact execution attempt.');
  }
  const leftoverAttempt = attempts[0];
  if (
    leftoverAttempt &&
    checkpoint.workerSessionId !== null &&
    leftoverAttempt.launchId !== checkpoint.workerSessionId
  ) {
    throw directTaskModeRecoveryError('The boot Task checkpoint has no exact execution attempt.');
  }
  if (checkpoint.goalId !== null || checkpoint.taskId !== null || checkpoint.iteration !== 0) {
    throw directTaskModeRecoveryError('The boot Task checkpoint contradicts its command identity.');
  }

  let turn: ReturnType<FsStore['getTurn']>;
  try {
    turn = input.store.getTurn(checkpoint.workspaceId, checkpoint.threadId, checkpoint.turnId);
  } catch (cause) {
    throw directTaskModeRecoveryError('The Task checkpoint is missing its worker Turn.', cause);
  }
  // Interrupted Turns are sealed terminals whose checkpoint recovery may still have an owner.
  if (turn.status === 'interrupted') {
    throw directTaskModeRecoveryError(
      'The boot Task checkpoint has a terminal interrupted Turn with unresolved checkpoint recovery.'
    );
  }
  if (!isCheckpointCollectableTurnStatus(turn.status)) {
    throw directTaskModeRecoveryError('The boot Task checkpoint still has a live product Turn.');
  }
  const launchId = input.store.getTurnLineage(turn)?.launchId;
  if (launchId && launchId !== checkpoint.workerSessionId) {
    throw directTaskModeRecoveryError('The boot Task checkpoint has no exact AgentSession owner.');
  }

  const provedTurnStartFailureWithoutSession =
    checkpoint.workerSessionId === null &&
    leftoverAttempt?.phase === 'closed' &&
    leftoverAttempt.disposition === 'not_accepted' &&
    leftoverAttempt.operationId === null &&
    leftoverAttempt.terminalCause !== null;
  if (
    !(await clearWorkerCheckpointAfterTerminalState(input.workspaceDb, {
      workspaceId: checkpoint.workspaceId,
      threadId: checkpoint.threadId,
      turnId: checkpoint.turnId,
      ...(provedTurnStartFailureWithoutSession ? { skipRuntimeProvenance: true } : {}),
    }))
  ) {
    throw directTaskModeRecoveryError('The boot Task checkpoint is not ready for cleanup.');
  }
  return 'complete';
}

/**
 * Checks whether a closed direct Task approval Gate retained its exact response command receipt.
 * Question answers are published on a later Turn, so a Task Turn never closes a question Gate itself.
 *
 * @param store Product store containing Gate receipts.
 * @param turn Direct Task Turn returned by owner recovery.
 * @returns True for a non-Gate outcome or one exact receipt-backed approval closure.
 */
function hasClosedDirectTaskGateReceipt(store: FsStore, turn: z.infer<typeof TurnSchema>): boolean {
  const approval = classifyClosedWorkerApprovalGate(store, turn);
  if (!approval) {
    return true;
  }
  const request = turn.items.find((item) => item.id === approval.requestItemId);
  if (request?.type !== 'approval-request') {
    return false;
  }
  const receipt = store.getCommandRequest('approval.respond', approval.responseRequestId, {
    workspaceId: workspaceIdForOwner(turn.owner),
    threadId: turn.threadId,
    turnId: turn.id,
    approvalRequestId: request.approvalRequestId,
  });
  return receipt?.response.kind === 'approval' && receipt.response.id === request.approvalRequestId;
}

/** Reports a bounded cause without changing the recovery refusal if diagnostics fail. */
function logTaskPreparationRefusal(
  cause: unknown,
  correlation?: { requestId: string; threadId: string }
): void {
  if (cause === undefined) return;
  try {
    logRedactedErrorCause('task.knowledge.preparation_refused', cause, correlation);
  } catch {
    // Optional diagnostics cannot replace the original recovery refusal.
  }
}

/**
 * Creates the strict recovery error shared by direct Task replay and closeout.
 *
 * @param message Product-safe owner contradiction.
 * @param cause Optional preparation failure whose owner classification stays in process diagnostics.
 * @returns Typed recovery-required error.
 */
function directTaskModeRecoveryError(message: string, cause?: unknown): TurnStartValidationError {
  logTaskPreparationRefusal(cause);
  return new TurnStartValidationError(
    'recovery_required',
    message,
    409,
    cause === undefined ? undefined : { cause }
  );
}

/**
 * Derives one direct Task Turn id from the complete command identity.
 *
 * @param actorId Authenticated actor id.
 * @param workspaceId Workspace command scope.
 * @param threadId Thread command scope.
 * @param requestId Caller-supplied command request id.
 * @returns Stable direct Task worker Turn id.
 */
function directTaskModeTurnId(
  actorId: string,
  workspaceId: string,
  threadId: string,
  requestId: string
): string {
  return deriveEntityId('tu', { command: 'task.start', actorId, workspaceId, threadId, requestId });
}

/**
 * Clears caller-inaccessible Goal lineage from one direct Task storage admission.
 *
 * @param choice Public retained-storage choice for the Task command.
 * @returns Scheduler choice bound to direct Task lineage.
 */
function directTaskWorkerStorageChoice(
  choice: WorkerEnvironmentStorageChoice | undefined
): SchedulerWorkerStorageChoice | undefined {
  if (!choice) return undefined;
  if (choice.kind === 'fresh') return { kind: 'fresh', goalId: null, taskId: null };
  return { ...choice, goalId: null, taskId: null };
}

/**
 * Builds the canonical conversation.submit input hashed for idempotency and Worker checkpoint identity.
 *
 * @param chatInput Parsed conversation submission.
 * @returns Closed command input used for hashing.
 */
function conversationCommandInput(chatInput: {
  readonly input: string;
  readonly targetRef: string;
  readonly logicalModelId?: string | undefined;
  readonly reasoningEffort?: z.infer<typeof TurnSchema>['reasoningEffort'];
  readonly artifactRefs: unknown;
  readonly fileInputs?: readonly unknown[] | undefined;
  readonly fileHandoffConfirmed?: true | undefined;
  readonly workerStorageChoice?: WorkerEnvironmentStorageChoice | undefined;
}) {
  return {
    artifactRefs: chatInput.artifactRefs,
    ...(chatInput.fileInputs?.length ? { fileInputs: chatInput.fileInputs } : {}),
    ...(chatInput.fileHandoffConfirmed ? { fileHandoffConfirmed: true } : {}),
    input: chatInput.input,
    logicalModelId: chatInput.logicalModelId ?? null,
    ...(chatInput.reasoningEffort !== undefined
      ? { reasoningEffort: chatInput.reasoningEffort }
      : {}),
    targetRef: chatInput.targetRef,
    workerStorageChoice: chatInput.workerStorageChoice,
  };
}

/**
 * Returns whether the selected conversation target may carry a Worker storage choice.
 *
 * @param kind Accepted conversation target kind.
 * @returns Whether structured submit may forward a Worker storage choice.
 */
function conversationTargetAcceptsWorkerStorageChoice(
  kind: z.infer<typeof ConversationTargetCatalogSchema>['targets'][number]['kind']
): boolean {
  return kind === 'warm-worker' || kind === 'new-task-worker';
}

/**
 * Detects one Chat-subordinate worker checkpoint whose owning Chat receipt is absent.
 *
 * @param store Store that owns the outer Chat command receipt.
 * @param workspaceDb Workspace database that owns the worker checkpoint.
 * @param actorId Authenticated actor id.
 * @param workspaceId Workspace command scope.
 * @param threadId Thread command scope.
 * @param requestId Caller-supplied Chat command request id.
 * @returns Whether the exact checkpoint exists without its outer receipt.
 */
function hasChatTaskCheckpointWithoutReceipt(
  store: FsStore,
  workspaceDb: WorkspaceDb,
  actor: ActorRef,
  workspaceId: string,
  threadId: string,
  requestId: string
): boolean {
  const receivingThreadId = conversationTaskThreadId(actor, workspaceId, threadId, requestId);
  const turnId = conversationTaskTurnId(actor, workspaceId, threadId, receivingThreadId, requestId);
  return (
    getWorkerCheckpoint(workspaceDb, workspaceId, receivingThreadId, turnId) !== null &&
    store.getCommandRequest('conversation.submit', requestId, {
      actorId: responsibleUserIdForActor(actor)!,
      workspaceId,
      threadId,
    }) === null
  );
}

/**
 * Derives one canonical UUID-shaped S61 trace id from the complete direct Task command identity.
 *
 * @param actorId Authenticated actor id.
 * @param workspaceId Workspace command scope.
 * @param threadId Thread command scope.
 * @param requestId Caller-supplied command request id.
 * @returns Stable server-owned S61 retrieval trace id.
 */
function directTaskKnowledgeRetrievalTraceId(
  actorId: string,
  workspaceId: string,
  threadId: string,
  requestId: string
): string {
  return deriveEntityId('krt', {
    command: 'task.start.knowledge-retrieval',
    actorId,
    workspaceId,
    threadId,
    requestId,
  });
}

/** Prepares the exact authorized Knowledge selection once before final Coordinator composition. */
async function prepareTaskKnowledgeSelection(input: {
  readonly coreDb: CoreDb | undefined;
  readonly store: FsStore;
  readonly repositoryWorkspaceDb: (workspaceId: string) => WorkspaceDb;
  readonly actor: Actor;
  readonly actorId: string;
  readonly workspaceId: string;
  readonly threadId: string;
  readonly requestId: string;
  readonly query: string;
}): Promise<{ readonly retrievalTraceRef: RetrievalTraceReference }> {
  if (!input.store.getDataRoot()) {
    throw directTaskModeRecoveryError('Task Knowledge retrieval requires a file-backed data root.');
  }
  try {
    return await createTaskKnowledgePreparation({
      coreDb: input.coreDb,
      store: input.store,
      repositoryWorkspaceDb: input.repositoryWorkspaceDb,
    })(
      { workspaceId: input.workspaceId, query: input.query },
      {
        actor: input.actor,
        traceId: directTaskKnowledgeRetrievalTraceId(
          input.actorId,
          input.workspaceId,
          input.threadId,
          input.requestId
        ),
        threadId: input.threadId,
      }
    );
  } catch (error) {
    logTaskPreparationRefusal(error, { requestId: input.requestId, threadId: input.threadId });
    throw new TurnStartValidationError(
      'recovery_required',
      error instanceof OperationError && error.code === 'idempotency_key_conflict'
        ? 'Task Knowledge retrieval exists without a provable worker owner.'
        : 'Task Knowledge retrieval could not establish one coherent selection.',
      409,
      { cause: error }
    );
  }
}

/** Publishes the exact human selection through the existing pending owner after successful model completion. */
async function publishAssistantHandoffConfirmation(
  store: FsStore,
  repositoryWorkspaceDb: (workspaceId: string) => WorkspaceDb,
  turn: ReturnType<FsStore['getTurnById']>,
  actorId: string,
  handoff: AssistantHandoff
) {
  const at = new Date().toISOString();
  const requestId = uuidv5(JSON.stringify(['assistant-handoff-confirmation', turn.id]));
  const questions = [
    {
      id: 'handoff',
      header: 'Confirm work',
      question: `Confirm this exact shared work and receiving Workspace: ${JSON.stringify(handoff)}`,
      options: [
        {
          label: 'Confirm exact handoff',
          description: 'Start only the work shown above under current authority.',
        },
        { label: 'Do not start', description: 'Keep this proposal without execution.' },
      ],
      isOther: false,
      isSecret: false,
    },
  ];
  const item = ItemSchema.parse({
    id: pendingRequestItemId(requestId, 'request'),
    owner: { kind: 'workspace', workspaceId: workspaceIdForOwner(turn.owner) },
    threadId: turn.threadId,
    turnId: turn.id,
    type: 'user-input-request',
    status: 'completed',
    responsibleUserId: actorId,
    userInputRequestId: requestId,
    prompt:
      handoff.kind === 'task'
        ? 'Confirm the exact work before it becomes shared execution. Private files are not included. Attach files explicitly when you select a Worker.'
        : 'Confirm the exact work before it becomes shared execution.',
    questions,
    assistantHandoff: handoff,
    createdAt: turn.startedAt ?? at,
    completedAt: turn.startedAt ?? at,
  });
  const db = repositoryWorkspaceDb(workspaceIdForOwner(turn.owner));
  try {
    await raiseRecordedPendingRequest(
      store,
      db.sqlite,
      {
        requestId,
        workspaceId: workspaceIdForOwner(turn.owner),
        threadId: turn.threadId,
        raisingTurnId: turn.id,
        requestItemId: item.id,
        kind: 'user-input',
        requesterKind: 'assistant',
        responsibleUserId: actorId,
        questions,
        assistantHandoff: handoff,
        questionDigest: commandInputHash({ questions, handoff }),
        now: at,
      },
      item
    );
  } finally {
    db.sqlite.close();
  }
  return item;
}

/** Request facts needed to resolve current worker eligibility before delegation. */
export interface WorkerCoordinatorCandidateRequest {
  /** Initiating User whose current setup preferences apply. */
  readonly userId: string;
  /** Exact Agent selection, when supplied by the caller. */
  readonly agentId?: string;
  /** Requested logical model takes precedence over configured preferences. */
  readonly modelId?: string;
}

/**
 * Builds the first V1 Task Mode delegation decision from the rule-based Worker Coordinator.
 *
 * @param input Task Mode request context.
 * @returns Coordinator decision plus the public Task Mode projection when launchable.
 */
function createTaskModeDelegation(input: {
  /** Trusted selection made by the owning mode entry, never inferred from the prompt. */
  readonly entryIntent: 'explicit_task';
  /** Store that owns workspace resources. */
  readonly store: FsStore;
  /** Workspace id for the task. */
  readonly workspaceId: string;
  /** Thread id for the task. */
  readonly threadId: string;
  /** User task prompt. */
  readonly prompt: string;
  /** Optional exact Agent selection narrows existing eligible candidates without substitution. */
  readonly agentId?: string;
  /** Requested logical model takes precedence over configured preferences. */
  readonly modelId?: string;
  /** Initiating User whose current setup preferences apply before delegation. */
  readonly userId: string;
  /** Authorized Knowledge selection already prepared for this exact Task, or null. */
  readonly knowledgeSelectionInput?: {
    readonly retrievalTraceRef: RetrievalTraceReference;
  } | null;
  /** Resolves ready worker candidates for the workspace. */
  readonly workerCoordinatorCandidates: (
    store: FsStore,
    workspaceId: string,
    request: WorkerCoordinatorCandidateRequest
  ) => WorkerCoordinatorCandidate[];
}): { coordinator: WorkerCoordinatorDecision; taskDecision: TaskDelegationDecision | null } {
  const coordinatorInput = {
    entryIntent: input.entryIntent,
    prompt: input.prompt,
    readiness: input
      .workerCoordinatorCandidates(input.store, input.workspaceId, {
        userId: input.userId,
        ...(input.agentId === undefined ? {} : { agentId: input.agentId }),
        ...(input.modelId === undefined ? {} : { modelId: input.modelId }),
      })
      .filter((candidate) => input.agentId === undefined || candidate.agentId === input.agentId),
    threadState: { status: 'idle', threadId: input.threadId },
    workspaceSummary: {
      name: input.store.getWorkspace(input.workspaceId).name,
      workspaceId: input.workspaceId,
    },
    knowledgeSelectionInput: input.knowledgeSelectionInput ?? null,
  } as const;
  const coordinator = createWorkerCoordinatorDecision(coordinatorInput);

  if (
    coordinator.decision !== 'worker_turn' ||
    !coordinator.selectedWorkerCandidate ||
    !coordinator.workerRequest ||
    coordinator.requiredUserAction !== 'none'
  ) {
    return { coordinator, taskDecision: null };
  }

  return {
    coordinator,
    taskDecision: {
      mode: 'task',
      sourceAgentId: 'worker-coordinator',
      worker: {
        agentId: coordinator.selectedWorkerCandidate.agentId,
        displayName: coordinator.selectedWorkerCandidate.displayName,
      },
      confidence: coordinator.confidence,
      rationale: coordinator.explanation,
      requiredApprovals: [],
      expectedStopCondition: 'one bounded worker turn',
      escalationRecommended: false,
      contextRefs: coordinator.workerRequest.contextRefs,
    },
  };
}

/**
 * Maps a protocol turn status to the Task Mode attempt state vocabulary.
 *
 * @param status Stored turn status.
 * @returns Task Mode attempt state.
 */
function pendingRequestTaskState(
  store: FsStore,
  workspaceDb: { sqlite: import('better-sqlite3').Database } | null,
  workspaceId: string,
  threadId: string,
  fallback: 'awaiting-human' | 'blocked' | 'cancelled' | 'completed' | 'failed' | 'running'
) {
  const turns = store.listThreadTurns(workspaceId, threadId);
  if (turns.some((turn) => turn.status === 'running')) return 'running';
  if (turns.some((turn) => turn.status === 'pending')) return 'queued';
  if (
    workspaceDb &&
    listThreadPendingRequests(workspaceDb.sqlite, workspaceId, threadId).some((record) =>
      isBlockingPendingRequest(record, turns)
    )
  ) {
    return 'awaiting-human';
  }
  return fallback;
}

/** Derives the same checkpoint failure summary for live closeout and recovery. */
function taskWorkerFailureSummary(turn: z.infer<typeof TurnSchema>): string | null {
  return (
    turn.error?.message ??
    (turn.status === 'completed' ? null : 'Worker turn ended without success.')
  );
}

/**
 * Reads the unique durable worker outcome or exact active human Gate for one Task Turn.
 *
 * @param store Store that owns the Turn event stream.
 * @param turnId Worker Turn id.
 * @returns Canonical stop reason, or null when durable outcome evidence is absent or ambiguous.
 */
function taskModeTerminalStopReason(store: FsStore, turnId: string): StopReason | null {
  const terminalEvents = store
    .getTurnEvents(turnId)
    .filter((event) => event.event === 'turn.completed' && event.data.type === 'turn-completed');

  if (terminalEvents.length > 1) {
    return null;
  }
  const terminalEvent = terminalEvents[0];
  const eventStopReason =
    terminalEvent?.data.type === 'turn-completed' ? terminalEvent.data.stopReason : null;
  return eventStopReason;
}

/**
 * Projects the final assistant item for a completed Task Mode worker attempt.
 *
 * @param store Store that owns the thread items.
 * @param workspaceId Workspace that owns the task thread.
 * @param threadId Thread that owns the task turn.
 * @param turn Turn whose assistant result should be projected.
 * @returns Final assistant item summary, or null when the turn has not produced one.
 */
function taskModeCompletionForTurn(
  store: FsStore,
  workspaceId: string,
  threadId: string,
  turn: z.infer<typeof TurnSchema>
): { readonly itemId: string; readonly text: string } | null {
  if (turn.status !== 'completed') {
    return null;
  }

  let completion: { readonly itemId: string; readonly text: string } | null = null;

  for (const item of store.listThreadItems(workspaceId, threadId)) {
    if (
      item.turnId === turn.id &&
      item.type === 'assistant-message' &&
      item.status === 'completed'
    ) {
      completion = {
        itemId: item.id,
        text: item.text,
      };
    }
  }

  return completion;
}

/**
 * Projects existing thread item and artifact references that evidence one Task Mode attempt.
 *
 * @param store Store that owns the thread items.
 * @param workspaceDb Optional workspace database used to link staged workspace reviews.
 * @param workspaceId Workspace that owns the task thread.
 * @param threadId Thread that owns the task turn.
 * @param turn Turn whose visible records should be projected.
 * @returns Existing item, artifact, and review ids for callers to read through stable APIs.
 */
function taskModeEvidenceForTurn(
  store: FsStore,
  workspaceDb: WorkspaceDb | null,
  workspaceId: string,
  threadId: string,
  turn: z.infer<typeof TurnSchema>
): TaskModeEvidence {
  const itemIds: string[] = [];
  const artifactIds = new Set<string>();

  for (const item of store.listThreadItems(workspaceId, threadId)) {
    if (item.turnId !== turn.id) {
      continue;
    }

    itemIds.push(item.id);

    if (item.type === 'artifact-reference') {
      artifactIds.add(item.artifactId);
    }
  }

  for (const artifact of store.listArtifacts(workspaceId)) {
    if (artifact.turnId === turn.id) {
      artifactIds.add(artifact.id);
    }
  }

  const reviewIds = workspaceDb
    ? listWorkspaceSyncReviews(workspaceDb, workspaceId)
        .filter((review) => artifactIds.has(review.artifactId))
        .map((review) => review.review.id)
    : [];

  return { itemIds, artifactIds: [...artifactIds], reviewIds };
}

/** Closes orphaned command-owned Assistant Turns before boot opens product admission. */
export async function recoverWorkspaceAssistantTurns(
  store: FsStore,
  onDirect?: (input: { workspaceId: string; threadId: string; turnId: string }) => void
): Promise<void> {
  const dataRoot = store.getDataRoot();
  // The census stays outside every Workspace boundary: an untrustworthy list stops Boot.
  for (const workspaceId of store.listAdmittedWorkspaceIds()) {
    if (
      dataRoot &&
      isWorkspaceMutationGateClosed(getControlStoreWorkerClient(), dataRoot, workspaceId)
    )
      continue;
    await withinBootWorkspaceBoundary(
      { dataRoot, workspaceId, stage: 'assistant-turn-recovery' },
      async () => {
        const workspace = store.getWorkspace(workspaceId);
        // Every read precedes the first interruption, so a refused read leaves this Workspace unchanged.
        const orphans: {
          readonly threadId: string;
          readonly turnId: string;
          readonly error: {
            readonly code: 'observation_limit_reached' | 'recovery_required';
            readonly message: string;
          };
        }[] = [];
        for (const thread of store.listThreads(workspaceId)) {
          if (thread.entryPath !== 'conversation' && thread.entryPath !== 'administration')
            continue;
          if (
            thread.entryPath === 'administration' &&
            (workspace.kind !== 'personal' ||
              thread.visibility !== 'private' ||
              !thread.privateOwnerUserId)
          )
            continue;
          const { activeTurn } = store.readThreadNavigationFacts(workspaceId, thread.id);
          // A direct administration operation is not an orphaned Assistant run.
          if (
            thread.entryPath === 'administration' &&
            activeTurn?.status === 'running' &&
            !activeTurn.agentId
          ) {
            onDirect?.({ workspaceId, threadId: thread.id, turnId: activeTurn.id });
            continue;
          }
          // Scheduled, Pending-outcome and governed Worker Turns have separate recovery owners.
          if (
            !activeTurn ||
            (store.getTurnLineage(activeTurn)?.launchId ?? null) ||
            activeTurn.configVersion !== null ||
            activeTurn.triggerSource
          )
            continue;
          if (thread.entryPath === 'conversation') {
            if (activeTurn.agentId !== QUICK_CHAT_AGENT_ID) continue;
          } else if (
            activeTurn.status !== 'running' ||
            activeTurn.agentId !== ADMINISTRATION_AGENT_ID ||
            activeTurn.triggerActor.kind !== 'user' ||
            thread.privateOwnerUserId !== activeTurn.triggerActor.id ||
            quickChatWorkspaceIdForUser(activeTurn.triggerActor.id, dataRoot) !== workspaceId
          ) {
            continue;
          }
          const cutoff = dataRoot
            ? await (async () => {
                assertScopeAdmitted(dataRoot, 'workspace', workspaceId);
                const cutoffReply = await getControlStoreWorkerClient().readWorkspaceSnapshotAtRoot(
                  dataRoot,
                  workspaceId,
                  'workspace.observation-cutoff',
                  {
                    workspaceId,
                    threadId: thread.id,
                    turnId: activeTurn.id,
                  }
                );
                if (cutoffReply.state !== 'value') {
                  throw new Error(
                    `Unable to read Workspace observation cutoff (${cutoffReply.state}).`
                  );
                }
                return cutoffReply.value ?? undefined;
              })()
            : undefined;
          orphans.push({
            threadId: thread.id,
            turnId: activeTurn.id,
            error: cutoff
              ? {
                  code: 'observation_limit_reached',
                  message: 'Work observation collection reached its limit.',
                }
              : {
                  code: 'recovery_required',
                  message:
                    'The Assistant run ended during Core restart. Inspect the retained Turn and submit a new request.',
                },
          });
        }
        const completedAt = new Date().toISOString();
        const interruption = (orphan: (typeof orphans)[number]) => ({
          status: 'interrupted' as const,
          completedAt,
          error: orphan.error,
        });
        // Every orphan's history, transcript, reap dependency and Task terminal fact prove its
        // terminal write before the first one commits.
        for (const orphan of orphans)
          await store.proveWorkspaceTurnCompletion(
            workspaceId,
            orphan.threadId,
            orphan.turnId,
            interruption(orphan)
          );
        // The Turn's own Workspace and Thread name its owner; sibling Workspaces are never read.
        for (const orphan of orphans)
          await bootWorkspaceWrite(() =>
            store.completeWorkspaceTurn(
              workspaceId,
              orphan.threadId,
              orphan.turnId,
              interruption(orphan)
            )
          );
      }
    );
  }
}

/**
 * Supplies the existing direct Quick Chat and conversation entry owners.
 *
 * @param dependencies Existing domain and app composition callbacks.
 * @returns Conversation commands and explicit interrupt and pending-input controls.
 */
export function createConversationService({
  coreDb,
  inflightCommands,
  llmGatewayDispatcher,
  providerSubscriptionAccountManager,
  providerCredentialConfigured,
  supportedRequiredFeatures,
  repositoryWorkspaceDb,
  resolveGatewayProvider,
  runtimeConfig,
  runtimeConfigManager,
  startModeWorkerTurn,
  workerCoordinatorCandidates,
  goalServices,
  knowledgeAgent,
}: {
  readonly coreDb: CoreDb | undefined;
  readonly inflightCommands: WeakMap<FsStore, Map<string, InflightIdempotentCommand>>;
  readonly llmGatewayDispatcher: Pick<
    LLMGatewayProviderDispatcher,
    'createChatCompletion' | 'createResponses'
  >;
  readonly providerSubscriptionAccountManager?: ProviderSubscriptionAccountManager;
  /** Current API-key presence without resolving Vault material. */
  readonly providerCredentialConfigured?: ProviderCredentialConfigured;
  readonly supportedRequiredFeatures?: readonly string[];
  readonly repositoryWorkspaceDb: (workspaceId: string) => WorkspaceDb;
  readonly resolveGatewayProvider: RegistryGatewayProviderResolver;
  readonly runtimeConfig: () => RuntimeConfigSnapshot;
  readonly runtimeConfigManager: RuntimeConfigManager;
  readonly startModeWorkerTurn: (input: {
    /** Original conversation command and its exact selected Worker response. */
    readonly commandReceipt?: IdempotentCommandReceipt;
    readonly commandReceiptResponse?: CommandRequestRecord['response'];
    /** Conversation checked the Agent before publishing the origin or pending Worker Turn. */
    readonly agentReadinessCheckedBeforePublication?: true;
    readonly triggerActor: ActorRef;
    /** Known native Task admission cause, separate from actor identity. */
    readonly triggerSource?: z.infer<typeof TurnSchema>['triggerSource'];
    readonly requestActor?: Actor;
    readonly store: FsStore;
    readonly workspaceId: string;
    readonly threadId: string;
    readonly prompt: string;
    readonly modelId?: string | undefined;
    readonly profileId?: string | undefined;
    /** Explicit submission preference forwarded to canonical Turn admission. */
    readonly reasoningEffort?: z.infer<typeof TurnSchema>['reasoningEffort'];
    readonly requestId: string;
    readonly requestedAgentId: string;
    readonly reservedTurnId?: string | undefined;
    readonly workerStorageChoice?: SchedulerWorkerStorageChoice;
    readonly fileInputs?: z.infer<typeof TurnSchema>['fileInputs'];
    readonly filePayloadPaths?: readonly string[];
    readonly fileWriteAdmission?: FileStorageAdmission;
    readonly fileWriteReservation?: ReturnType<FileStorageAdmission['reserve']>;
    /** Final synchronous request and source admission, never persisted. */
    readonly assertFileInputAdmission?: () => void;
    /** Awaitable off-loop capacity recheck paired with a post-await authority check. */
    readonly assertFileInputCapacity?: () => Promise<void>;
    readonly onTurnCreated?: (
      turn: z.infer<typeof TurnSchema>,
      launchId: string | null
    ) => void | Promise<void>;
  }) => Promise<z.infer<typeof TurnSchema>>;
  readonly goalServices?: () => GoalOwnerServices;
  readonly knowledgeAgent?: import('./operation-composition.js').OperationInvocationDependencies['knowledgeAgent'];
  readonly workerCoordinatorCandidates: (
    store: FsStore,
    workspaceId: string,
    request: WorkerCoordinatorCandidateRequest
  ) => WorkerCoordinatorCandidate[];
}) {
  const setupProviderSupply = {
    providerCredentialConfigured,
    ...(supportedRequiredFeatures ? { supportedRequiredFeatures } : {}),
    ...(providerSubscriptionAccountManager
      ? { subscriptionAccounts: providerSubscriptionAccountManager }
      : {}),
  };
  // App-local handoff execution ownership survives the admission response until closeout settles.
  const activeTaskCloseouts = new Map<string, Promise<void>>();
  // These process-local handles stop admitted model work; the Turn remains the durable owner.
  const activeChatRuns = new WeakMap<
    FsStore,
    Map<string, { controller: AbortController; finished: Promise<void> }>
  >();
  type ChatCloseout = {
    readonly publish: () => Promise<z.infer<typeof TurnSchema>>;
    running?: Promise<z.infer<typeof TurnSchema>> | undefined;
  };
  const pendingChatCloseouts = new WeakMap<FsStore, Map<string, ChatCloseout>>();

  /** A refused write retains only the original terminal tuple and never runs the Assistant again. */
  function settlePendingChatCloseout(store: FsStore, turnId: string) {
    const pending = pendingChatCloseouts.get(store);
    const closeout = pending?.get(turnId);
    if (!pending || !closeout) return undefined;
    closeout.running ??= Promise.resolve().then(async () => {
      try {
        const current = store.getTurnById(turnId);
        const terminal = isSealedTurnTerminal(current.status) ? current : await closeout.publish();
        pending.delete(turnId);
        return terminal;
      } catch (error) {
        if (!(error instanceof ControlStoreWorkerError) || error.commit !== 'not-committed')
          pending.delete(turnId);
        throw new TurnStartValidationError(
          'recovery_required',
          'The Assistant terminal publication requires inspection.',
          409,
          { cause: error }
        );
      } finally {
        closeout.running = undefined;
      }
    });
    return closeout.running;
  }

  /** Resolves one internal-role profile and logical model for one User and Workspace. */
  function internalRoleSelection(
    roleId: string,
    userId: string,
    workspaceId: string,
    requestedLogicalModelId?: string
  ) {
    const snapshot = runtimeConfig();
    return resolveInternalRoleProfile({
      roleId,
      workspaceId,
      gatewayConfig: snapshot.gatewayConfig,
      profilesConfig: snapshot.internalRoleProfiles,
      providerRegistry: snapshot.providerRegistry,
      providerSubscriptionAccountManager,
      providerCredentialConfigured,
      ...(requestedLogicalModelId ? { requestedLogicalModelId } : {}),
      ...(findWorkspaceConfig(snapshot, workspaceId)?.config
        ? { workspaceConfig: findWorkspaceConfig(snapshot, workspaceId)!.config }
        : {}),
      ...(snapshot.userConfigs.find((entry) => entry.userId === userId)?.config
        ? { userConfig: snapshot.userConfigs.find((entry) => entry.userId === userId)!.config }
        : {}),
    });
  }

  /** Resolves the Assistant role used by Quick Chat and direct Assistant submissions. */
  function quickChatSelection(
    userId: string,
    workspaceId: string,
    requestedLogicalModelId?: string
  ) {
    return internalRoleSelection('assistant', userId, workspaceId, requestedLogicalModelId);
  }

  /** Projects one resolved logical model without private Gateway routes. */
  function conversationModelChoice(model: ResolvedLogicalModel) {
    return {
      id: model.id,
      label: model.displayName,
      capabilities: [...model.capabilities],
      ...(model.reasoningEffortLevels !== undefined
        ? { reasoningEffortLevels: [...model.reasoningEffortLevels] }
        : {}),
    };
  }

  /** Only a running Task on the addressed Thread can be qualified for live input. */
  function currentTask(
    store: FsStore,
    workspaceId: string,
    threadId: string,
    resident: ReturnType<typeof readResidentWorker>
  ) {
    const turn = store.readThreadTimelineSnapshot(
      workspaceId,
      threadId,
      (cut) => cut.activeTurn()?.record
    );
    if (
      turn?.status !== 'running' ||
      typeof turn.id !== 'string' ||
      typeof turn.agentId !== 'string' ||
      turn.agentId === 'goal-coordinator' ||
      (resident && (resident.occupiedTurnId !== turn.id || resident.agentId !== turn.agentId)) ||
      !runtimeConfig().agentManifests.some((entry) => entry.id === turn.agentId)
    )
      return null;
    return { threadId, turnId: turn.id, agentId: turn.agentId };
  }

  /** Builds the single target projection shared by catalog reads and command acceptance. */
  function conversationTargetCatalog(
    store: FsStore,
    workspaceId: string,
    requestedThreadId: string | null,
    userId: string,
    resident: ReturnType<typeof readResidentWorker>,
    observed?: { turnId: string; steer: TaskSteerAvailability }
  ): z.infer<typeof ConversationTargetCatalogSchema> {
    const snapshot = runtimeConfig();
    const workspaceConfig = findWorkspaceConfig(snapshot, workspaceId)?.config;
    const userConfig = snapshot.userConfigs.find((entry) => entry.userId === userId)?.config;
    const assistant = quickChatSelection(userId, workspaceId);
    const addressedThread =
      requestedThreadId !== null ? store.getThread(workspaceId, requestedThreadId) : null;
    const assistantOnUnsharedWorkspaceThread =
      addressedThread !== null &&
      addressedThread.visibility === 'workspace' &&
      !existingSharedConversation(store, workspaceId, addressedThread);
    const knowledgeManager = internalRoleSelection('knowledge-manager', userId, workspaceId);
    const targets: Array<z.infer<typeof ConversationTargetCatalogSchema>['targets'][number]> = [
      {
        targetRef: 'internal-role:assistant',
        kind: 'assistant',
        label: 'Assistant',
        description: 'OpenKit Core Assistant.',
        availability:
          assistant && !assistantOnUnsharedWorkspaceThread ? 'available' : 'unavailable',
        unavailableReason: assistantOnUnsharedWorkspaceThread
          ? 'Use your private Timeline for the Personal Assistant.'
          : assistant
            ? null
            : 'No admitted logical model is configured.',
        threadId: requestedThreadId,
        profileId: assistant?.profile?.id ?? null,
        logicalModels: assistant?.logicalModels.map(conversationModelChoice) ?? [],
        defaultLogicalModelId: assistant?.logicalModel.id ?? null,
      },
      {
        targetRef: 'internal-role:knowledge-manager',
        kind: 'knowledge-manager',
        label: 'Knowledge Manager',
        description: 'Answers from Workspace Knowledge.',
        availability: knowledgeManager ? 'available' : 'unavailable',
        unavailableReason: knowledgeManager ? null : 'No admitted logical model is configured.',
        threadId: requestedThreadId,
        profileId: null,
        logicalModels: knowledgeManager?.logicalModels.map(conversationModelChoice) ?? [],
        defaultLogicalModelId: knowledgeManager?.logicalModel.id ?? null,
      },
    ];

    if (requestedThreadId && coreDb) {
      const workspaceDb = repositoryWorkspaceDb(workspaceId);
      try {
        const goal = listGoalsForThread(workspaceDb, requestedThreadId).findLast(
          (candidate) => candidate.disposition === null
        );
        if (goal) {
          const goalOrchestrator = internalRoleSelection('goal-orchestrator', userId, workspaceId);
          targets.push({
            targetRef: `goal-coordinator:${goal.goalId}`,
            kind: 'goal-coordinator',
            label: 'Goal Coordinator',
            description: 'Revise this Goal’s current intent.',
            availability: 'available',
            unavailableReason: null,
            threadId: requestedThreadId,
            profileId: null,
            logicalModels: goalOrchestrator?.logicalModels.map(conversationModelChoice) ?? [],
            defaultLogicalModelId: goalOrchestrator?.logicalModel.id ?? null,
          });
        }
      } finally {
        workspaceDb.sqlite.close();
      }
    }

    const pinnedAgentIds = new Set([
      ...(workspaceConfig?.workspace.agents.map((binding) => binding.agentId) ?? []),
      ...(workspaceConfig?.workspace.defaultAgentId
        ? [workspaceConfig.workspace.defaultAgentId]
        : []),
    ]);
    for (const candidate of workerCoordinatorCandidates(store, workspaceId, { userId })) {
      if (!pinnedAgentIds.has(candidate.agentId)) continue;
      const manifest = snapshot.agentManifests.find((entry) => entry.id === candidate.agentId);
      if (!manifest) continue;
      const setup = resolveAgentSetup(manifest, {
        ...setupProviderSupply,
        gatewayConfig: snapshot.gatewayConfig,
        providerRegistry: snapshot.providerRegistry,
        workspaceId,
        ...(workspaceConfig ? { workspaceConfig } : {}),
        ...(userConfig ? { userConfig } : {}),
      }).setup;
      targets.push({
        targetRef: `warm-worker:${encodeURIComponent(candidate.agentId)}:${encodeURIComponent(setup?.profileId ?? manifest.defaultProfileId ?? '')}`,
        kind: 'warm-worker',
        label: candidate.displayName,
        description: 'Reusable Worker supply configured for this Workspace.',
        availability: candidate.readiness === 'ready' && setup ? 'available' : 'unavailable',
        unavailableReason:
          candidate.readiness === 'ready' && setup
            ? null
            : candidate.reasons?.join(' ') || 'Worker is not ready.',
        threadId: null,
        profileId: setup?.profileId ?? manifest.defaultProfileId ?? null,
        logicalModels: setup?.logicalModels.allowed.map(conversationModelChoice) ?? [],
        defaultLogicalModelId: setup?.logicalModels.preferredLogicalModelId ?? null,
      });
    }

    const activeTask = requestedThreadId
      ? currentTask(store, workspaceId, requestedThreadId, resident)
      : null;
    // A live executor can own this Task without offering a reusable resident session.
    const live = activeTask && activeTask.turnId === observed?.turnId ? observed.steer : null;
    const worker = resident ?? (live?.availability === 'available' ? activeTask : null);
    const manifest = worker && snapshot.agentManifests.find((entry) => entry.id === worker.agentId);
    if (worker && manifest) {
      const setup = resolveAgentSetup(manifest, {
        ...setupProviderSupply,
        gatewayConfig: snapshot.gatewayConfig,
        providerRegistry: snapshot.providerRegistry,
        workspaceId,
        ...(workspaceConfig ? { workspaceConfig } : {}),
        ...(userConfig ? { userConfig } : {}),
      }).setup;
      const busy = !resident || !!resident.occupiedTurnId;
      const ready =
        resident && !busy && resident.state === 'claimed' && resident.releasedAt && setup;
      const activeTurnId = activeTask?.turnId ?? null;
      const steer =
        activeTurnId && live
          ? live
          : {
              availability: 'unavailable' as const,
              reason: activeTurnId ? 'steer_capability_unavailable' : 'steer_no_running_task',
            };
      targets.push({
        targetRef: `running-worker:${encodeURIComponent(worker.threadId)}:${encodeURIComponent(worker.agentId)}`,
        kind: 'running-worker',
        activeTurnId,
        steerAvailability: steer.availability,
        steerUnavailableReason: steer.reason,
        label: `${manifest.displayName} · This conversation`,
        description: 'Continue work in this conversation.',
        availability: busy ? 'busy' : ready ? 'available' : 'unavailable',
        unavailableReason: busy ? 'Worker is busy.' : ready ? null : 'Worker is not ready.',
        threadId: worker.threadId,
        profileId: setup?.profileId ?? manifest.defaultProfileId ?? null,
        logicalModels: setup?.logicalModels.allowed.map(conversationModelChoice) ?? [],
        defaultLogicalModelId: setup?.logicalModels.preferredLogicalModelId ?? null,
      });
    }

    const defaultAgentId = resolveDefaultAgentId(snapshot, workspaceId, userId);
    const defaultManifest = snapshot.agentManifests.find((entry) => entry.id === defaultAgentId);
    const defaultSetup = defaultManifest
      ? resolveAgentSetup(defaultManifest, {
          ...setupProviderSupply,
          gatewayConfig: snapshot.gatewayConfig,
          providerRegistry: snapshot.providerRegistry,
          workspaceId,
          ...(workspaceConfig ? { workspaceConfig } : {}),
          ...(userConfig ? { userConfig } : {}),
        }).setup
      : null;
    targets.push({
      targetRef: 'new-task-worker',
      kind: 'new-task-worker',
      requiresFileHandoffConfirmation: true,
      label: 'New Task',
      description: 'Create a linked Task execution Thread and start a Worker.',
      availability: defaultSetup ? 'available' : 'unavailable',
      unavailableReason: defaultSetup ? null : 'No default Worker is ready.',
      threadId: null,
      profileId: defaultSetup?.profileId ?? null,
      logicalModels: defaultSetup?.logicalModels.allowed.map(conversationModelChoice) ?? [],
      defaultLogicalModelId: defaultSetup?.logicalModels.preferredLogicalModelId ?? null,
    });

    const uniqueTargets = [
      ...new Map(targets.map((target) => [target.targetRef, target])).values(),
    ];
    const defaultTargetRef = assistant
      ? 'internal-role:assistant'
      : defaultSetup
        ? 'new-task-worker'
        : null;
    if (!defaultTargetRef) {
      throw new TurnStartValidationError(
        'conversation_target_not_configured',
        'No default Assistant or Worker is configured for this Workspace.',
        409
      );
    }
    const transcription = resolveTranscriptionRoute(
      snapshot.gatewayConfig,
      snapshot.providerRegistry,
      providerSubscriptionAccountManager,
      providerCredentialConfigured
    );
    const transcriptionAvailable =
      transcription.configured &&
      transcription.routes.some(
        (route, index) => route.available && (transcription.autoFailover || index === 0)
      );
    return ConversationTargetCatalogSchema.parse({
      workspaceId,
      threadId: requestedThreadId,
      targets: uniqueTargets.map((target) => ({
        activeTurnId: null,
        steerAvailability: target.kind === 'goal-coordinator' ? 'unsupported' : 'unavailable',
        steerUnavailableReason:
          target.kind === 'goal-coordinator' ? 'steer_unsupported' : 'steer_no_running_task',
        ...target,
      })),
      defaultTargetRef,
      ...(transcription.configured
        ? {
            transcription: {
              available: transcriptionAvailable,
              unavailableReason: transcriptionAvailable
                ? null
                : (transcription.routes[0]?.unavailableReason ?? 'provider_not_dispatchable'),
            },
          }
        : {}),
    });
  }

  function readResident(input: { workspaceId: string; threadId?: string | undefined }) {
    return input.threadId && coreDb
      ? getControlStoreWorkerClient().readNanoHostSnapshot(
          coreDb.dataRoot,
          'nanohost.resident-worker',
          [{ workspaceId: input.workspaceId, threadId: input.threadId }]
        )
      : null;
  }

  /** Recheck membership at input admission. The executor still proves its own live binding. */
  async function isCurrentSteerTarget(
    store: FsStore,
    target: import('./runtime/types.js').TaskSteerRunTarget
  ) {
    const resident = await readResident(target);
    return (
      resident?.state === 'ready' &&
      currentTask(store, target.workspaceId, target.threadId, resident.value)?.turnId ===
        target.turnId
    );
  }

  /** Reads the context-sensitive catalog after native Workspace and optional Thread admission. */
  async function targets(
    store: FsStore,
    input: { workspaceId: string; threadId?: string | undefined },
    actor: Actor,
    readSteer?: (
      target: import('./runtime/types.js').TaskSteerRunTarget
    ) => TaskSteerAvailability | Promise<TaskSteerAvailability>
  ) {
    const initial = await readResident(input);
    const task =
      initial?.state === 'ready' && input.threadId
        ? currentTask(store, input.workspaceId, input.threadId, initial.value)
        : null;
    const observed =
      task && readSteer
        ? await readSteer({
            workspaceId: input.workspaceId,
            threadId: task.threadId,
            turnId: task.turnId,
          })
        : null;
    const resident = observed ? await readResident(input) : initial;
    store.getWorkspace(input.workspaceId);
    return conversationTargetCatalog(
      store,
      input.workspaceId,
      input.threadId ?? null,
      actor.userId,
      resident?.state === 'ready' ? resident.value : null,
      task && observed && resident?.state === 'ready' && isDeepStrictEqual(initial, resident)
        ? { turnId: task.turnId, steer: observed }
        : undefined
    );
  }

  /** Executes the existing conversation command with its exact receipt-owned success status. */
  async function submit(
    store: FsStore,
    chatInput: z.infer<typeof SubmitConversationRequestSchema> & {
      workspaceId: string;
      threadId: string;
    },
    actor: Actor,
    triggerActor: ActorRef = { kind: 'user', id: actor.userId },
    files?: {
      readonly fileAdmission: FileStorageAdmission;
      readonly prepare: () => Promise<readonly string[]>;
      /** Immediate synchronous authority and abort check. */
      readonly assertCurrent: () => void;
      /** Awaitable off-loop capacity recheck before publication. */
      readonly assertCapacityAvailable?: () => Promise<void>;
      /** Prepared reservation for zero-probe synchronous canonical file publication. */
      readonly preparedCapacity?: () => ReturnType<FileStorageAdmission['reserve']> | undefined;
    }
  ): Promise<{ body: z.infer<typeof SubmitConversationResponseSchema>; status: 200 | 202 }> {
    assertAgentWorkNotPaused(runtimeConfig().openKitConfig.security?.pauseAgentWork);
    const { workspaceId, threadId } = chatInput;
    try {
      const thread = store.getThread(workspaceId, threadId);
      if (thread.entryPath !== 'conversation') {
        throw new TurnStartValidationError(
          'thread_entry_path_mismatch',
          'Conversation submission cannot continue this Thread.',
          409
        );
      }
    } catch (error) {
      if (error instanceof HTTPException || error instanceof TurnStartValidationError) throw error;
      throw new TurnStartValidationError(
        'target_missing',
        'Conversation Thread is unavailable.',
        409,
        { cause: error }
      );
    }
    const actorId = responsibleUserIdForActor(triggerActor)!;
    let freshLogicalModelId: string | null = null;
    let newlyAdmittedTurn: z.infer<typeof TurnSchema> | null = null;

    /**
     * Executes one fresh Chat command after the command ledger accepts its identity.
     *
     * @param store Store that owns the Chat Thread.
     * @param workspaceId Workspace bound into the command scope.
     * @param threadId Thread bound into the command scope.
     * @param commandReceipt Original command facts retained by the native result publication.
     * @returns Accepted Chat response and HTTP status.
     */
    async function executeChatCommand(
      store: FsStore,
      workspaceId: string,
      threadId: string,
      commandReceipt: IdempotentCommandReceipt
    ): Promise<ConversationCommandResult> {
      // The request keeps its original command identity while continuation selects the linked storage segment.
      const requestedThreadId = threadId;
      const resident =
        coreDb && chatInput.targetRef.startsWith('running-worker:')
          ? await requireNanoHostSnapshot(coreDb, 'nanohost.resident-worker', [
              { workspaceId, threadId },
            ])
          : null;
      // A missing receipt cannot make an existing provider attempt fresh through changed routing.
      const providerTurnId = providerChatTurnId(
        triggerActor,
        workspaceId,
        threadId,
        chatInput.requestId
      );
      if (store.listThreadTurns(workspaceId, threadId).some((turn) => turn.id === providerTurnId)) {
        throw new TurnStartValidationError(
          'recovery_required',
          'The Chat provider attempt is missing its command receipt.',
          409
        );
      }
      if (chatInput.targetRef === 'internal-role:assistant')
        threadId = store.getThreadSegmentHead(workspaceId, threadId).id;
      if (
        threadId !== requestedThreadId &&
        store.listThreadTurns(workspaceId, threadId).some((turn) => turn.id === providerTurnId)
      )
        throw new TurnStartValidationError(
          'recovery_required',
          'The Chat provider attempt is missing its command receipt.',
          409
        );
      const sourceThread = store.getThread(workspaceId, threadId);
      // This runs only for fresh commands; exact receipt and in-flight replays
      // retain their original result even while the origin has later live work.
      if (pendingChatCloseouts.get(store)?.size) {
        const head = store.getThreadSegmentHead(workspaceId, threadId);
        const { activeTurn } = store.readThreadNavigationFacts(workspaceId, head.id);
        if (activeTurn) await settlePendingChatCloseout(store, activeTurn.id);
      }
      store.assertThreadIdle(workspaceId, threadId);
      if (
        sourceThread.entryPath === 'conversation' &&
        ((sourceThread.visibility === 'private' &&
          findAssistantTimeline(store, workspaceId, actorId)?.id !== threadId) ||
          (sourceThread.visibility === 'workspace' &&
            chatInput.targetRef === 'internal-role:assistant' &&
            !existingSharedConversation(store, workspaceId, sourceThread)))
      ) {
        throw new TurnStartValidationError(
          'assistant_timeline_required',
          'New Assistant requests must use your private Timeline.',
          409
        );
      }
      const acceptedTarget = conversationTargetCatalog(
        store,
        workspaceId,
        threadId,
        actorId,
        resident
      ).targets.find((candidate) => candidate.targetRef === chatInput.targetRef);
      if (!acceptedTarget) {
        throw new TurnStartValidationError(
          'target_missing',
          'Conversation target no longer exists.',
          409
        );
      }
      if (acceptedTarget.availability === 'busy') {
        throw new TurnStartValidationError(
          'target_busy',
          acceptedTarget.unavailableReason ?? 'Conversation target is busy.',
          409
        );
      }
      if (acceptedTarget.availability !== 'available') {
        throw new TurnStartValidationError(
          'target_unavailable',
          acceptedTarget.unavailableReason ?? 'Conversation target is unavailable.',
          409
        );
      }
      const logicalModelId = chatInput.logicalModelId ?? acceptedTarget.defaultLogicalModelId;
      if (
        logicalModelId &&
        !acceptedTarget.logicalModels.some((logicalModel) => logicalModel.id === logicalModelId)
      ) {
        throw new TurnStartValidationError(
          'model_not_allowed',
          'The selected logical model is not admitted for this target.',
          409
        );
      }
      freshLogicalModelId = logicalModelId;
      if (
        chatInput.workerStorageChoice &&
        !conversationTargetAcceptsWorkerStorageChoice(acceptedTarget.kind)
      ) {
        throw new TurnStartValidationError(
          'worker_storage_choice_not_applicable',
          'Worker environment choice is not accepted for this conversation target.',
          409
        );
      }
      const outputs = new Map(
        (chatInput.artifactRefs.length
          ? listOutputArtifacts(store, coreDb, workspaceId, actorId)
          : []
        ).map((artifact) => [artifact.id, artifact])
      );
      const artifacts: Array<ReturnType<FsStore['getArtifact']>> = [];
      for (const reference of chatInput.artifactRefs) {
        const artifact = outputs.get(reference.artifactId);
        if (!artifact) {
          throw new TurnStartValidationError(
            'artifact_not_found',
            'The selected Artifact is unavailable.',
            409
          );
        }
        try {
          artifacts.push(
            store.getArtifactVersion(workspaceId, artifact.id, reference.artifactVersion).artifact
          );
        } catch (cause) {
          throw new TurnStartValidationError(
            'artifact_version_mismatch',
            'The selected Artifact version is unavailable.',
            409,
            { cause }
          );
        }
      }
      if (
        chatInput.fileInputs?.length &&
        acceptedTarget.requiresFileHandoffConfirmation &&
        !chatInput.fileHandoffConfirmed
      )
        throw new TurnStartValidationError(
          'file_handoff_confirmation_required',
          'Confirm the exact work brief and selected files for the receiving Workspace.',
          403
        );
      if (chatInput.fileInputs?.length && acceptedTarget.kind === 'goal-coordinator')
        throw new TurnStartValidationError(
          'file_inputs_not_applicable',
          'This Goal operation has no receiving input Turn.',
          400
        );
      if (chatInput.fileInputs?.length && !files)
        throw new TurnStartValidationError(
          'file_input_bytes_required',
          'File submission requires verified original bytes.',
          400
        );
      // Capture all originals before any branch can create work or invoke a model.
      const filePayloadPaths = chatInput.fileInputs?.length ? await files!.prepare() : undefined;
      const fileOptions = filePayloadPaths
        ? {
            fileInputs: chatInput.fileInputs,
            filePayloadPaths,
            fileWriteAdmission: files!.fileAdmission,
            ...(files!.preparedCapacity?.()
              ? { fileWriteReservation: files!.preparedCapacity() }
              : {}),
            assertFileInputAdmission: files!.assertCurrent,
            ...(files!.assertCapacityAvailable
              ? { assertFileInputCapacity: files!.assertCapacityAvailable }
              : {}),
          }
        : {};
      if (filePayloadPaths) {
        if (resident) {
          const current = await requireNanoHostSnapshot(coreDb!, 'nanohost.resident-worker', [
            { workspaceId, threadId },
          ]);
          if (!isDeepStrictEqual(current, resident))
            throw new TurnStartValidationError(
              'target_unavailable',
              'The selected Worker changed during file transfer.',
              409
            );
          files!.assertCurrent();
          await files!.assertCapacityAvailable?.();
          files!.assertCurrent();
          store.assertThreadIdle(workspaceId, threadId);
        }
        const currentTarget = conversationTargetCatalog(
          store,
          workspaceId,
          threadId,
          actorId,
          resident
        ).targets.find((candidate) => candidate.targetRef === acceptedTarget.targetRef);
        if (!currentTarget || currentTarget.availability !== 'available')
          throw new TurnStartValidationError(
            'target_unavailable',
            'The selected target changed during file transfer.',
            409
          );
        if (
          logicalModelId &&
          !currentTarget.logicalModels.some((model) => model.id === logicalModelId)
        )
          throw new TurnStartValidationError(
            'model_not_allowed',
            'The selected logical model changed during file transfer.',
            409
          );
        const currentArtifacts = new Map(
          listOutputArtifacts(store, coreDb, workspaceId, actorId).map((artifact) => [
            artifact.id,
            artifact,
          ])
        );
        for (const artifact of artifacts) {
          const current = currentArtifacts.get(artifact.id);
          if (
            !current ||
            store.getArtifactVersion(workspaceId, artifact.id, artifact.version).artifact
              .contentDigest !== artifact.contentDigest
          )
            throw new TurnStartValidationError(
              'artifact_version_mismatch',
              'A selected Artifact changed during file transfer.',
              409
            );
        }
      }
      if (acceptedTarget.kind === 'assistant')
        threadId = (await store.continueThreadSegment(workspaceId, threadId)).id;
      const conversationPrompt = [
        chatInput.input,
        ...(chatInput.fileInputs?.length
          ? [
              `${chatInput.fileInputs.length} conversation file inputs are retained with the receiving Turn. Original bytes are not included in this prompt.`,
            ]
          : []),
        ...artifacts.map((artifact) => {
          const identity = `Artifact ${artifact.title} (${artifact.id} v${artifact.version}, ${artifact.contentDigest})`;
          const content = artifact.content;
          if (content.format === 'file') {
            const textMedia =
              content.mediaType === 'text/plain' ||
              content.mediaType === 'text/markdown' ||
              content.mediaType === 'application/json';
            const text = textMedia
              ? readArtifactFileText({
                  workspaceRoot: resolveDataRootPath(coreDb!.dataRoot, 'workspaces', workspaceId),
                  artifactId: artifact.id,
                  version: artifact.version,
                  byteLength: content.byteLength,
                  contentDigest: artifact.contentDigest,
                  maximumBytes: 2048,
                })
              : null;
            return text !== null && text.split('\n').length <= 50
              ? `${identity}:\n${text}`
              : `${identity}: ${content.mediaType}, ${content.byteLength} bytes.`;
          }
          const preview = new TextDecoder()
            .decode(Buffer.from(content.body.slice(0, 2048), 'utf8').subarray(0, 2048), {
              stream: true,
            })
            .split('\n')
            .slice(0, 50)
            .join('\n');
          const originalBytes = Buffer.byteLength(content.body, 'utf8');
          const previewBytes = Buffer.byteLength(preview, 'utf8');
          return `${identity} (${previewBytes < originalBytes ? 'bounded preview' : 'complete text'}, ${previewBytes} of ${originalBytes} bytes):\n${preview}`;
        }),
      ]
        .filter(Boolean)
        .join('\n\n');

      /** Builds the original receipt and Audit for the actual local terminal result. */
      const terminalCommand = (
        turn: z.infer<typeof TurnSchema>,
        outcome: Pick<
          ConversationCommandReceiptMetadata,
          'resultKind' | 'status' | 'downstream'
        > | null
      ): NonNullable<TerminalTurnPublication['command']> => {
        const { responseKind, command, ...receipt } = commandReceipt;
        if (command !== 'conversation.submit')
          throw new Error('Conversation publication requires its original conversation command.');
        return {
          receipt: {
            ...receipt,
            command,
            response: {
              kind: responseKind,
              id: turn.id,
              ...(outcome
                ? {
                    conversationMetadata: {
                      ...outcome,
                      targetRef: chatInput.targetRef,
                      logicalModelId: freshLogicalModelId,
                      receivingWorkspaceId: workspaceIdForOwner(turn.owner),
                      receivingThreadId: turn.threadId,
                    },
                  }
                : {}),
            },
          },
          audit: {
            ...prepareAuditEvent({
              workspaceId: workspaceIdForOwner(turn.owner),
              threadId: turn.threadId,
              turnId: turn.id,
              requestId: receipt.requestId,
              actor: turn.triggerActor,
              category: 'command',
              action: command,
              resource: `turn:${turn.id}`,
              outcome: 'succeeded',
              summary: 'Conversation result published.',
              now: new Date(receipt.createdAt),
            }),
            createdAt: receipt.createdAt,
            occurredAt: receipt.createdAt,
          },
        };
      };

      /**
       * Creates a conversation entry Turn and its user-message Item in the selected Thread.
       *
       * @param completedAt Completion timestamp shared by first-slice Chat Mode items.
       * @param turnId Request-derived identity for provider work whose receipt may fail to persist.
       * @param inputFileOptions Verified originals, omitted for an origin-only handoff reference.
       * @param agentId Role that owns this Turn in its actual receiving Thread.
       * @returns Created turn.
       */
      const createChatTurn = async (
        completedAt: string,
        turnId?: string,
        inputFileOptions = fileOptions,
        agentId = QUICK_CHAT_AGENT_ID
      ) => {
        const segments = store.getThreadSegmentHistory(workspaceId, threadId);
        const mainThread = segments[0]!;
        const turn = await store.createTurn(
          workspaceId,
          threadId,
          // An attachment-only message preserves the receiving segment's nonempty preview.
          chatInput.input || segments.at(-1)!.preview,
          triggerActor,
          null,
          {
            ...inputFileOptions,
            turnId: turnId ?? providerTurnId,
            agentId,
            executorKind: null,
            agentAdmission: {
              threadId: mainThread.id,
              scopeKind: 'chat',
              scopeRef: mainThread.id,
              originalKey: commandReceipt.key,
            },
            ...(chatInput.reasoningEffort !== undefined
              ? { reasoningEffort: chatInput.reasoningEffort }
              : {}),
          }
        );
        newlyAdmittedTurn = turn;

        await store.createItem({
          id: deriveEntityId('it', ['chat-user', turn.id]),
          owner: { kind: 'workspace', workspaceId: workspaceId },
          threadId,
          turnId: turn.id,
          type: 'user-message',
          status: 'completed',
          actor: triggerActor,
          text: chatInput.input,
          createdAt: turn.startedAt ?? completedAt,
          completedAt,
        });

        for (const artifact of artifacts) {
          await store.createItem({
            id: artifactReferenceItemId(artifact.id, turn.id),
            owner: { kind: 'workspace', workspaceId: workspaceId },
            threadId,
            turnId: turn.id,
            type: 'artifact-reference',
            status: 'completed',
            artifactId: artifact.id,
            artifactVersion: artifact.version,
            title: artifact.title,
            summary: artifact.summary,
            lastMutationRequestId: chatInput.requestId,
            createdAt: turn.startedAt ?? completedAt,
            completedAt,
          });
        }

        return store.getTurn(workspaceId, threadId, turn.id);
      };

      /**
       * Records one item-backed Chat Mode refusal.
       *
       * @param explanation Refusal reason safe for diagnostics.
       * @returns Parsed Chat Mode response.
       */
      const createRefusedResponse = async (explanation: string) => {
        const completedAt = new Date().toISOString();
        const turn = await createChatTurn(completedAt);
        const refusedItem: Item = {
          id: deriveEntityId('it', ['chat-refused', turn.id]),
          owner: { kind: 'workspace', workspaceId: workspaceId },
          threadId,
          turnId: turn.id,
          type: 'status',
          status: 'completed',
          level: 'warning',
          title: 'Chat Mode request refused',
          summary: explanation,
          createdAt: turn.startedAt ?? completedAt,
          completedAt,
        };
        const completedTurn = await store.completeTurn(
          turn.id,
          {
            status: 'completed',
            completedAt,
          },
          {
            items: [refusedItem],
            requestId: chatInput.requestId,
            command: terminalCommand(turn, {
              resultKind: 'refused',
              status: 200,
              downstream: null,
            }),
          }
        );

        return ConversationCommandBodySchema.parse({
          outcome: 'refused',
          explanation,
          turn: completedTurn,
          item: refusedItem,
          handoff: null,
        });
      };

      /** Runs the selected Knowledge Manager with its inputs and answer in a linked role Thread. */
      const answerFromWorkspaceKnowledge = async (): Promise<ConversationCommandResult | null> => {
        if (!store.getDataRoot()) return null;
        const receivingThreadId = conversationKnowledgeThreadId(
          triggerActor,
          workspaceId,
          threadId,
          chatInput.requestId
        );
        if (store.listThreads(workspaceId).some((thread) => thread.id === receivingThreadId))
          throw new TurnStartValidationError(
            'recovery_required',
            'The Knowledge Manager receiving Thread has no conversation receipt. Inspect its history, then start a new request with a new requestId.',
            409
          );
        const origin = store.getThread(workspaceId, threadId);
        // The Assistant claims the origin before receiving work, as for a Worker handoff.
        const originTurn = await createChatTurn(new Date().toISOString(), providerTurnId, {});
        const receivingTurnId = providerChatTurnId(
          triggerActor,
          workspaceId,
          receivingThreadId,
          chatInput.requestId
        );
        let inputTurn: z.infer<typeof TurnSchema>;
        try {
          const receiving = await store.createThread(
            workspaceId,
            'Knowledge question',
            receivingThreadId,
            'knowledge-manager',
            {
              visibility: origin.visibility,
              ...(origin.privateOwnerUserId
                ? { privateOwnerUserId: origin.privateOwnerUserId }
                : {}),
              parentThreadId: origin.id,
            }
          );
          threadId = receiving.id;
          inputTurn = await createChatTurn(
            new Date().toISOString(),
            receivingTurnId,
            fileOptions,
            'knowledge-manager'
          );
          const handedOffAt = new Date().toISOString();
          await store.completeTurn(
            originTurn.id,
            { status: 'completed', completedAt: handedOffAt },
            {
              requestId: chatInput.requestId,
              items: [
                {
                  id: deriveEntityId('it', ['chat-knowledge-handoff', originTurn.id]),
                  owner: originTurn.owner,
                  threadId: origin.id,
                  turnId: originTurn.id,
                  type: 'status',
                  status: 'completed',
                  level: 'info',
                  title: 'Knowledge Manager handoff',
                  summary: `Work directed to Thread ${receivingThreadId}.`,
                  causationId: receivingTurnId,
                  createdAt: originTurn.startedAt!,
                  completedAt: handedOffAt,
                },
              ],
            }
          );
        } catch (error) {
          // Receiving preparation has made no query call. End only this origin claim
          // truthfully, so a local preparation fault does not block another action.
          if (!isSealedTurnTerminal(store.getTurnById(originTurn.id).status))
            await store.completeTurn(originTurn.id, {
              status: 'failed',
              completedAt: new Date().toISOString(),
              error: {
                code: 'chat_mode_failed',
                message: 'Knowledge Manager handoff preparation failed before query execution.',
              },
            });
          if (
            error instanceof TurnStartValidationError ||
            error instanceof HTTPException ||
            error instanceof FileAdmissionError ||
            error instanceof OperationError ||
            error instanceof IdempotencyKeyConflictError
          )
            throw error;
          throw new TurnStartValidationError(
            'chat_mode_failed',
            'Knowledge Manager receiving work could not be prepared. Inspect this request history, then retry with a new requestId.',
            500,
            { cause: error }
          );
        }
        const knowledgeAnswer = await createOperationInvocation({
          coreDb,
          store,
          inflightCommands,
          repositoryWorkspaceDb,
          knowledgeAgent,
        })(
          'knowledge.ask',
          { workspaceId, question: conversationPrompt },
          {
            kind: 'public',
            actor: actor,
            queryContext: { threadId, turnId: inputTurn.id },
          }
        );
        const completedAt = new Date().toISOString();
        const turn = inputTurn;
        const sourceTitles = knowledgeAnswer.citations
          .map((citation) => citation.reference)
          .join(', ');
        const answerItem: Item = {
          id: deriveEntityId('it', ['chat-answer', turn.id]),
          owner: { kind: 'workspace', workspaceId: workspaceId },
          threadId,
          turnId: turn.id,
          type: 'assistant-message',
          status: 'completed',
          text: sourceTitles
            ? `${knowledgeAnswer.answer}\n\nSources: ${sourceTitles}`
            : knowledgeAnswer.answer,
          createdAt: turn.startedAt ?? completedAt,
          completedAt,
        };
        const completedTurn = await store.completeTurn(
          turn.id,
          { status: 'completed', completedAt },
          {
            items: [answerItem],
            requestId: chatInput.requestId,
            command: terminalCommand(turn, {
              resultKind: 'knowledge-answer',
              status: 200,
              downstream: null,
            }),
          }
        );
        return {
          body: ConversationCommandBodySchema.parse({
            outcome: 'answered',
            explanation: 'The Knowledge Manager answered the Workspace Knowledge query.',
            turn: completedTurn,
            item: answerItem,
            handoff: null,
          }),
          downstream: null,
          resultKind: 'knowledge-answer',
          status: 200,
        };
      };

      /** Validates the objective before creating receiving work through the existing product Turn owner. */
      const startSelectedWorker = async (): Promise<ConversationCommandResult> => {
        const residents =
          acceptedTarget.kind === 'running-worker'
            ? await listResidentWorkers(coreDb!, workspaceId)
            : [];
        // The confirmed file handoff admits this exact brief and verified originals.
        // The receiving Thread below has no access to the private source history.
        const confirmedFileHandoff =
          acceptedTarget.requiresFileHandoffConfirmation &&
          chatInput.fileHandoffConfirmed &&
          filePayloadPaths;
        if (
          (store.getThread(workspaceId, threadId).visibility === 'private' &&
            !confirmedFileHandoff) ||
          artifacts.some(
            (artifact) =>
              artifact.origin.kind === 'turn-output' &&
              store.getThread(workspaceId, artifact.origin.threadId).visibility === 'private'
          )
        ) {
          return {
            body: await createRefusedResponse(
              'Explicit disclosure admission is required before private Assistant input becomes shared Task work.'
            ),
            downstream: null,
            resultKind: 'refused',
            status: 200,
          };
        }

        const objective = StructuredWorkerDelegationRequestSchema.shape.objective.safeParse(
          chatInput.input
        );
        if (!objective.success) {
          throw new TurnStartValidationError(
            'invalid_request',
            objective.error.issues.map((issue) => issue.message).join('; '),
            400
          );
        }
        const snapshot = runtimeConfig();
        let receivingThreadId = threadId;
        let originTurn: z.infer<typeof TurnSchema> | undefined;
        let agentId: string | null = null;
        if (acceptedTarget.kind === 'warm-worker') {
          agentId = decodeURIComponent(
            acceptedTarget.targetRef.slice('warm-worker:'.length).split(':', 1)[0] ?? ''
          );
        } else if (acceptedTarget.kind === 'running-worker') {
          const session = residents
            .filter((row) => !row.occupied && row.state === 'claimed')
            .find(
              (candidate) =>
                candidate.id === resident?.id &&
                candidate.threadId &&
                `running-worker:${encodeURIComponent(candidate.threadId)}:${encodeURIComponent(candidate.agentId)}` ===
                  acceptedTarget.targetRef
            );
          if (!session?.threadId) {
            throw new TurnStartValidationError(
              'target_missing',
              'The selected running Worker no longer exists.',
              409
            );
          }
          receivingThreadId = session.threadId;
          agentId = session.agentId;
        } else {
          agentId = resolveDefaultAgentId(snapshot, workspaceId, actorId);
        }
        const manifest = snapshot.agentManifests.find((entry) => entry.id === agentId);
        if (manifest) checkAgentReadinessForAdmission(manifest);
        // Claim the origin in native SQL before creating or mutating receiving work.
        if (acceptedTarget.kind !== 'running-worker' || receivingThreadId !== threadId)
          originTurn = await createChatTurn(new Date().toISOString(), providerTurnId, {});
        if (acceptedTarget.kind !== 'running-worker') {
          const createdThreadId = conversationTaskThreadId(
            triggerActor,
            workspaceId,
            threadId,
            chatInput.requestId
          );
          if (
            store.listThreads(workspaceId).some((candidate) => candidate.id === createdThreadId)
          ) {
            throw new TurnStartValidationError(
              'recovery_required',
              'The Task execution Thread exists without its conversation receipt.',
              409
            );
          }
          const title = chatInput.input.trim().split(/\r?\n/, 1)[0] || 'Artifact task';
          receivingThreadId = (
            await store.createThread(workspaceId, title, createdThreadId, 'conversation', {
              visibility: 'workspace',
              threadSource: 'worker',
              parentThreadId: threadId,
            })
          ).id;
          scheduleThreadTitle({
            store,
            workspaceId,
            threadId: receivingThreadId,
            initialName: title,
            sourceText: chatInput.input,
            actor: triggerActor,
          });
        }
        if (!agentId) {
          throw new TurnStartValidationError(
            'target_unavailable',
            'The selected Worker has no Agent configuration.',
            409
          );
        }
        const workerRequest = createStructuredWorkerDelegationRequest({
          objective: objective.data,
          acceptanceCriteria: [
            'The bounded worker task satisfies the requested objective.',
            'The worker reports verification evidence or a clear blocker.',
          ],
          contextRefs: [
            { kind: 'workspace', id: workspaceId },
            { kind: 'thread', id: receivingThreadId },
            ...artifacts.map((artifact) => ({
              kind: 'artifact' as const,
              id: artifact.id,
              artifactVersion: artifact.version,
            })),
          ],
          resources: artifacts.map((artifact) => ({
            kind: 'artifact',
            reference: `${artifact.id}:v${artifact.version}`,
            reason: 'Selected by the user for this conversation Turn.',
          })),
          expectedArtifacts: [],
          constraints: { maxContextTokens: 240_000, maxWorkerIterations: 1 },
          verification: [
            {
              kind: 'manual',
              description: 'Report the focused verification performed for the requested work.',
            },
          ],
          reviewPolicy: {
            required: false,
            reviewers: ['human'],
            instructions: 'Review the worker result and its verification evidence.',
          },
          escalationConditions: ['Escalate instead of inventing missing scope or authority.'],
          reviewContext: null,
        });
        const reservedTurnId = conversationTaskTurnId(
          triggerActor,
          workspaceId,
          threadId,
          receivingThreadId,
          chatInput.requestId
        );
        if (
          store
            .listThreadTurns(workspaceId, receivingThreadId)
            .some((candidate) => candidate.id === reservedTurnId)
        ) {
          throw new TurnStartValidationError(
            'recovery_required',
            'The Worker Turn exists without its conversation receipt.',
            409
          );
        }
        const admittedDb = repositoryWorkspaceDb(workspaceId);
        const workspaceScope = {
          dataRoot: admittedDb.dataRoot,
          workspaceId: admittedDb.workspaceId,
        };
        admittedDb.sqlite.close();
        // Continuation owns the actual pending Worker Turn before Knowledge,
        // checkpoint, scheduler or backend effects. Product startup reuses this ID.
        let pendingWorker: z.infer<typeof TurnSchema> | undefined;
        let workerAdmissionStarted = false;
        if (receivingThreadId === threadId) {
          const workspaceConfig = findWorkspaceConfig(snapshot, workspaceId)?.config;
          const userConfig = snapshot.userConfigs.find((entry) => entry.userId === actorId)?.config;
          const setup = resolveAgentSetup(manifest!, {
            ...setupProviderSupply,
            gatewayConfig: snapshot.gatewayConfig,
            providerRegistry: snapshot.providerRegistry,
            workspaceId,
            selectedProfileId: acceptedTarget.profileId,
            requestedLogicalModelId: logicalModelId,
            ...(workspaceConfig ? { workspaceConfig } : {}),
            ...(userConfig ? { userConfig } : {}),
          }).setup;
          if (!setup)
            throw new TurnStartValidationError(
              'target_unavailable',
              'The selected Worker setup is unavailable. Refresh the target catalog.',
              409
            );
          pendingWorker = await store.createTurn(
            workspaceId,
            receivingThreadId,
            serializeStructuredWorkerDelegationRequest(workerRequest),
            triggerActor,
            snapshot.version,
            {
              ...fileOptions,
              turnId: reservedTurnId,
              status: 'pending',
              agentId: agentId!,
              executorKind: 'worker',
              reasoningEffort: chatInput.reasoningEffort ?? setup.manifest.models.reasoningEffort,
              triggerSource: { kind: 'handoff', summary: 'Task Worker handoff.' },
              commandReceipt,
              commandReceiptResponse: {
                kind: 'turn',
                id: reservedTurnId,
                conversationMetadata: {
                  targetRef: chatInput.targetRef,
                  logicalModelId: freshLogicalModelId,
                  receivingWorkspaceId: workspaceId,
                  receivingThreadId,
                  downstream: { kind: 'task', turnId: reservedTurnId },
                  resultKind: 'worker-turn',
                  status: 202,
                },
              },
            }
          );
        }
        if (receivingThreadId !== threadId) {
          const at = new Date().toISOString();
          const origin = originTurn!;
          // Publish the exact Thread reference before downstream admission can retain its receipt.
          await store.completeTurn(
            origin.id,
            { status: 'completed', completedAt: at },
            {
              items: [
                {
                  id: deriveEntityId('it', ['chat-worker-handoff', origin.id]),
                  owner: { kind: 'workspace', workspaceId },
                  threadId,
                  turnId: origin.id,
                  type: 'status',
                  status: 'completed',
                  level: 'info',
                  title: 'Task Mode handoff',
                  summary: `Work directed to Thread ${receivingThreadId}.`,
                  causationId: reservedTurnId,
                  createdAt: origin.startedAt ?? at,
                  completedAt: at,
                },
              ],
            }
          );
        }
        const assertPendingClaim = () => {
          if (pendingWorker && store.getTurnById(pendingWorker.id).status !== 'pending')
            throw new TurnStartValidationError(
              'turn_cancelled',
              'The Worker claim was interrupted before execution. Submit a new request.',
              409
            );
        };
        let resolveAccepted!: () => void;
        const accepted = new Promise<void>((resolve) => {
          resolveAccepted = resolve;
        });
        let acceptSignalled = false;
        const persistWorkerResult = () =>
          persistConversationWorkerResultItem(
            store,
            workspaceId,
            receivingThreadId,
            reservedTurnId,
            agentId
          );
        const workerLoop = (async () => {
          await runWorkerTurnLoop({
            store,
            coreDb: coreDb!,
            triggerActor,
            requestActor: actor,
            workspaceDb: workspaceScope,
            workspaceId,
            threadId: receivingThreadId,
            requestId: chatInput.requestId,
            requestInputHash: commandInputHash(conversationCommandInput(chatInput)),
            reviewRequired: false,
            prepare: async () => {
              assertPendingClaim();
              const knowledgeSelectionInput = await prepareTaskKnowledgeSelection({
                coreDb,
                store,
                repositoryWorkspaceDb,
                actor,
                actorId,
                workspaceId,
                threadId: receivingThreadId,
                requestId: chatInput.requestId,
                query: chatInput.input,
              });
              assertPendingClaim();
              if (filePayloadPaths) {
                files!.assertCurrent();
                await files!.assertCapacityAvailable?.();
                files!.assertCurrent();
              }
              return {
                delegationRequest: workerRequest,
                contextPackageDigest: commandInputHash(workerRequest),
                knowledgeSelectionInput,
              };
            },
            reservedTurnId,
            reserveTurn: () => ({ turnId: reservedTurnId }),
            startWorker: async ({ turnId, prepared, onAdmitted }) => {
              assertPendingClaim();
              workerAdmissionStarted = true;
              const workerStorageChoice = directTaskWorkerStorageChoice(
                chatInput.workerStorageChoice
              );
              const turn = await startModeWorkerTurn({
                agentReadinessCheckedBeforePublication: true,
                commandReceipt,
                commandReceiptResponse: {
                  kind: 'turn',
                  id: turnId,
                  conversationMetadata: {
                    targetRef: chatInput.targetRef,
                    logicalModelId: freshLogicalModelId,
                    receivingWorkspaceId: workspaceId,
                    receivingThreadId,
                    downstream: { kind: 'task', turnId },
                    resultKind: 'worker-turn',
                    status: 202,
                  },
                },
                triggerSource: { kind: 'handoff', summary: 'Task Worker handoff.' },
                ...fileOptions,
                triggerActor,
                requestActor: actor,
                store,
                workspaceId,
                threadId: receivingThreadId,
                prompt: serializeStructuredWorkerDelegationRequest(prepared.delegationRequest),
                ...(logicalModelId ? { modelId: logicalModelId } : {}),
                ...(chatInput.reasoningEffort !== undefined
                  ? { reasoningEffort: chatInput.reasoningEffort }
                  : {}),
                ...(acceptedTarget.profileId ? { profileId: acceptedTarget.profileId } : {}),
                requestId: chatInput.requestId,
                requestedAgentId: agentId!,
                reservedTurnId: turnId,
                ...(workerStorageChoice ? { workerStorageChoice } : {}),
                onTurnCreated: async (created, launchId) => {
                  if (
                    pendingWorker &&
                    !['pending', 'running'].includes(store.getTurnById(created.id).status)
                  )
                    throw new TurnStartValidationError(
                      'turn_cancelled',
                      'The Worker claim was interrupted before execution. Submit a new request.',
                      409
                    );
                  await onAdmitted(created, launchId);
                  const createdAt = created.startedAt ?? new Date().toISOString();
                  for (const artifact of artifacts) {
                    await store.createItem({
                      id: artifactReferenceItemId(artifact.id, created.id),
                      owner: { kind: 'workspace', workspaceId: workspaceId },
                      threadId: receivingThreadId,
                      turnId: created.id,
                      type: 'artifact-reference',
                      status: 'completed',
                      artifactId: artifact.id,
                      artifactVersion: artifact.version,
                      title: artifact.title,
                      summary: artifact.summary,
                      lastMutationRequestId: chatInput.requestId,
                      createdAt,
                      completedAt: createdAt,
                    });
                  }
                  await persistWorkerResult();
                  acceptSignalled = true;
                  resolveAccepted();
                },
              });
              return { workerSessionId: store.getTurnLineage(turn)?.launchId ?? null };
            },
            awaitWorker: async ({ turnId }) => {
              const outcome = await waitForTerminalWorkerTask(store, workspaceId, turnId);
              const turn = store.getTurn(workspaceId, receivingThreadId, turnId);
              const workspaceDb = repositoryWorkspaceDb(workspaceId);
              try {
                return {
                  ...outcome,
                  ...taskModeEvidenceForTurn(
                    store,
                    workspaceDb,
                    workspaceId,
                    receivingThreadId,
                    turn
                  ),
                };
              } finally {
                workspaceDb.sqlite.close();
              }
            },
          });
        })();
        const observedLoop = workerLoop.then(
          () => persistWorkerResult(),
          async (error: unknown) => {
            if (pendingWorker)
              await reconcileInterruptedConversationWorkerClaim(
                coreDb!,
                store,
                pendingWorker.id,
                chatInput.requestId
              );
            if (!acceptSignalled) {
              if (
                pendingWorker &&
                !(error instanceof ControlStoreWorkerError && error.commit === 'unknown') &&
                (!workerAdmissionStarted ||
                  (store.getTurnById(pendingWorker.id).status === 'pending' &&
                    !(
                      error instanceof TurnStartValidationError &&
                      error.code === 'recovery_required'
                    ) &&
                    !coreDb!.sqlite
                      .prepare(
                        'SELECT 1 FROM scheduler_admission_entries WHERE turn_id = ? LIMIT 1'
                      )
                      .get(pendingWorker.id) &&
                    listSchedulerExecutionAttemptsForTurn(coreDb!, {
                      workspaceId,
                      threadId: receivingThreadId,
                      turnId: pendingWorker.id,
                    }).length === 0))
              ) {
                await terminalizeGovernedWorkerTurn({
                  store,
                  turnId: pendingWorker.id,
                  launchId: null,
                  requestId: chatInput.requestId,
                  outcome: 'failed',
                  completedAt: new Date().toISOString(),
                  errorCode: 'chat_mode_failed',
                  message:
                    'Worker preparation failed before dispatch. Inspect the failure and submit a new request.',
                });
                await persistWorkerResult();
              }
              throw error;
            }
            await persistWorkerResult();
            throw error;
          }
        );
        // Replay must await this original closeout through its final display publication ACK,
        // just as the existing Assistant Task path does; a terminal Turn alone is not that ACK.
        const workerCloseout = observedLoop.then(() => undefined);
        activeTaskCloseouts.set(reservedTurnId, workerCloseout);
        void workerCloseout
          .finally(() => {
            if (activeTaskCloseouts.get(reservedTurnId) === workerCloseout)
              activeTaskCloseouts.delete(reservedTurnId);
          })
          .catch(() => {
            if (acceptSignalled) {
              console.error('selected_worker_closeout_failed_after_acceptance');
            }
          });
        await Promise.race([accepted, observedLoop]);
        if (!acceptSignalled) {
          throw new Error('Selected Worker Turn completed without an acceptance signal.');
        }
        const item = await persistWorkerResult();
        const started = store.getTurn(workspaceId, receivingThreadId, reservedTurnId);
        const presentation = conversationWorkerTurnPresentation(started, agentId);
        return {
          body: ConversationCommandBodySchema.parse({
            outcome: 'accepted',
            explanation: presentation.explanation,
            turn: started,
            item,
            handoff: null,
          }),
          downstream: { kind: 'task', turnId: started.id },
          resultKind: 'worker-turn',
          status: 202,
        };
      };

      if (coreDb) {
        const workspaceDb = repositoryWorkspaceDb(workspaceId);
        try {
          if (
            hasChatTaskCheckpointWithoutReceipt(
              store,
              workspaceDb,
              triggerActor,
              workspaceId,
              threadId,
              chatInput.requestId
            )
          ) {
            throw new TurnStartValidationError(
              'recovery_required',
              'The Chat Task checkpoint is missing its outer Chat command receipt.',
              409
            );
          }
        } finally {
          workspaceDb.sqlite.close();
        }
      }

      if (acceptedTarget.kind === 'knowledge-manager') {
        const response = await answerFromWorkspaceKnowledge();
        if (response) return response;
        return {
          body: await createRefusedResponse('Workspace Knowledge storage is unavailable.'),
          downstream: null,
          resultKind: 'refused',
          status: 200,
        };
      }

      /** Private Artifact bytes need disclosure admission even when a Goal is explicitly addressed. */
      const privateGoalArtifact = artifacts.some(
        (artifact) =>
          artifact.origin.kind !== 'imported' &&
          store.getThread(workspaceId, artifact.origin.threadId).visibility === 'private'
      );
      if (acceptedTarget.kind === 'goal-coordinator' && privateGoalArtifact)
        return {
          body: await createRefusedResponse(
            'Share private Artifact input explicitly before sending it to Goal work.'
          ),
          downstream: null,
          resultKind: 'refused',
          status: 200,
        };
      if (acceptedTarget.kind === 'goal-coordinator') {
        const goalDb = repositoryWorkspaceDb(workspaceId);
        try {
          const goalId = acceptedTarget.targetRef.slice('goal-coordinator:'.length);
          const goal = readGoalView(store, goalDb, goalId).goal;
          if (!goal || goal.disposition)
            throw new TurnStartValidationError('target_unavailable', 'Goal is unavailable.', 409);
          const turn = await createChatTurn(new Date().toISOString());
          await executeGoalOperation(
            'goal.intent.revise',
            {
              workspaceId,
              threadId: goal.threadId,
              goalId,
              requestId: goalHandoffRequestId(actorId, workspaceId, threadId, chatInput.requestId),
              intent: conversationPrompt,
              expectedRevision: goal.intentRevision,
            },
            { actor: actor },
            store,
            goalDb,
            goalServices?.()
          );
          const at = new Date().toISOString();
          const item: Item = {
            id: deriveEntityId('it', ['chat-goal-intent', turn.id]),
            owner: { kind: 'workspace', workspaceId: workspaceId },
            threadId,
            turnId: turn.id,
            type: 'status',
            status: 'completed',
            level: 'info',
            title: 'Goal intent revised',
            summary: 'The Coordinator will consider the current intent.',
            createdAt: at,
            completedAt: at,
          };
          const ended = await store.completeTurn(
            turn.id,
            { status: 'completed', completedAt: at },
            {
              items: [item],
              requestId: chatInput.requestId,
              command: terminalCommand(turn, {
                resultKind: 'goal-intent',
                status: 202,
                downstream: { kind: 'goal', goalId, turnId: turn.id },
              }),
            }
          );
          return {
            body: ConversationCommandBodySchema.parse({
              outcome: 'accepted',
              explanation: 'Goal intent revised.',
              turn: ended,
              item,
              handoff: null,
            }),
            downstream: { kind: 'goal', goalId, turnId: ended.id },
            resultKind: 'goal-intent',
            status: 202,
          };
        } finally {
          goalDb.sqlite.close();
        }
      }

      if (
        acceptedTarget.kind === 'warm-worker' ||
        acceptedTarget.kind === 'running-worker' ||
        acceptedTarget.kind === 'new-task-worker'
      ) {
        return startSelectedWorker();
      }

      const assertAssistantContext = () => {
        if (
          !PolicyInterception.isConversationAvailable({
            coreDb,
            policy: runtimeConfig().openKitConfig.policy?.mediation,
            store,
            actor,
            workspaceId,
            threadId,
          })
        )
          throw new TurnStartValidationError(
            'context_permission_denied',
            'Conversation context permission is unavailable.',
            403
          );
      };
      assertAssistantContext();
      const selection = quickChatSelection(actor.userId, workspaceId, logicalModelId ?? undefined);
      const sessionId = `chat-mode:${workspaceId}:${threadId}`;

      if (!selection) {
        throw new TurnStartValidationError(
          'chat_mode_not_configured',
          'Chat Mode requires an admitted logical model.',
          400
        );
      }

      const turn = await createChatTurn(new Date().toISOString(), providerTurnId);
      // The Assistant execution below owns terminal failure and Stop reconciliation.
      newlyAdmittedTurn = null;
      const controller = new AbortController();
      let cancellationPersisted = false;
      /** Keeps terminal publication with this run through one definite Store refusal. */
      async function completeAssistantTurn(
        patch: Parameters<FsStore['completeTurn']>[1],
        publication: TerminalTurnPublication
      ) {
        try {
          return await store.completeTurn(turn.id, patch, publication);
        } catch (error) {
          if (!(error instanceof ControlStoreWorkerError)) throw error;
          if (
            error.commit !== 'not-committed' ||
            isSealedTurnTerminal(store.getTurnById(turn.id).status)
          )
            throw new TurnStartValidationError(
              'recovery_required',
              'The Assistant terminal publication requires inspection.',
              409,
              { cause: error }
            );

          const failure = {
            code: 'chat_mode_persistence_failed',
            message: 'The Assistant result could not be saved.',
          };
          const failurePatch = {
            status: 'failed' as const,
            completedAt: new Date().toISOString(),
            error: failure,
          };
          const pending = pendingChatCloseouts.get(store) ?? new Map<string, ChatCloseout>();
          pendingChatCloseouts.set(store, pending);
          pending.set(turn.id, {
            publish: () =>
              patch.status === 'completed'
                ? store.completeTurn(turn.id, failurePatch, { requestId: chatInput.requestId })
                : store.completeTurn(turn.id, patch, publication),
          });
          const settled = (await settlePendingChatCloseout(store, turn.id))!;
          if (patch.status !== 'completed') return settled;
          throw new TurnStartValidationError(failure.code, failure.message, 500);
        }
      }

      const execution = (async (): Promise<ConversationCommandResult> => {
        let result: AssistantCommandResult;
        let proposedHandoff: AssistantHandoff | null = null;
        try {
          const dataRoot = store.getDataRoot();
          if (!coreDb || !dataRoot) throw new ModelCaptureError();
          // Resolve authored selection once. The retained closure, prompt and admission stay together.
          const snapshot = runtimeConfig();
          const resources = await assembleAssistantSkillResources({
            dataRoot,
            coreDb,
            store,
            actor,
            workspaceId,
            threadId,
            turnId: turn.id,
            requestId: chatInput.requestId,
            skillIds:
              findWorkspaceConfig(snapshot, workspaceId)?.config.workspace.assistant.resources
                ?.skillIds ?? [],
          });
          const historyResources = createAssistantHistory({
            store,
            coreDb,
            actor,
            workspaceId,
            threadId,
            turnId: turn.id,
            assertContextCurrent: assertAssistantContext,
          });
          const fixedTools = createAssistantTools({
            actorUserId: actor.userId,
            commandRequestId: chatInput.requestId,
            workspaceId,
            threadId,
            turnId: turn.id,
            privateEntry: store.getThread(workspaceId, threadId).visibility === 'private',
            history: historyResources.tool,
            assertCurrent: historyResources.assertCurrent,
            skill: createAssistantSkillReadTool(
              createAssistantSkillReadInvocation({
                coreDb,
                store,
                resources,
                context: {
                  kind: 'assistant-command',
                  actor,
                  workspaceId,
                  threadId,
                  turnId: turn.id,
                  entryScope: 'conversation.submit',
                  requestId: chatInput.requestId,
                  signal: controller.signal,
                },
              })
            ),
            invoke: (id, value, signal) =>
              createOperationInvocation({
                coreDb,
                store,
                inflightCommands,
                repositoryWorkspaceDb,
                knowledgeAgent,
                runtimeConfigManager,
                ...(goalServices ? { goalServices: goalServices() } : {}),
              })(id, value, {
                kind: 'public',
                actor,
                delivery: 'model',
                signal,
                queryContext: { threadId, turnId: turn.id },
              }),
          });
          const assembly = assembleAssistantCommandRun({
            resources,
            assertCurrent: historyResources.assertCurrent,
            messages: [{ role: 'user', content: [{ type: 'text', text: conversationPrompt }] }],
            tools: fixedTools.tools,
          });
          assertAgentWorkNotPaused(runtimeConfig().openKitConfig.security?.pauseAgentWork);
          const memoryUser = await prepareAuthorizedMemoryUser({
            dataRoot: coreDb.dataRoot,
            workspaceId,
            access: {
              store,
              coreDb,
              actor: { kind: 'user', id: actor.userId },
              requestActor: actor,
              outputThreadId: threadId,
              outputTurnId: turn.id,
            },
          }).catch(() => null);
          historyResources.assertCurrent();
          assertAgentWorkNotPaused(runtimeConfig().openKitConfig.security?.pauseAgentWork);
          const contextEvidence = createInternalContextEvidenceSession((items) => ({
            store,
            coreDb,
            actor,
            workspaceId,
            threadId,
            items,
            memoryUser,
          }));
          result = await runAssistantCommand({
            assembly,
            store,
            coreDb,
            turn,
            actor,
            requestId: chatInput.requestId,
            prepareContextEvidence: contextEvidence.prepareEvidence,
            readContextEvidence: contextEvidence.readEvidence,
            gateway: {
              assertExecutionAvailable: () =>
                assertAgentWorkNotPaused(runtimeConfig().openKitConfig.security?.pauseAgentWork),
              logicalModel: selection.logicalModel,
              ...(selection.profile?.reasoningEffort === undefined
                ? {}
                : { reasoningEffort: selection.profile.reasoningEffort }),
              resolveLogicalModelSupply: (logicalModelId) =>
                resolveLogicalModelSupply(
                  runtimeConfig(),
                  logicalModelId,
                  providerSubscriptionAccountManager,
                  providerCredentialConfigured
                ),
              dispatcher: llmGatewayDispatcher,
              resolveGatewayProvider,
              ...(providerSubscriptionAccountManager ? { providerSubscriptionAccountManager } : {}),
              promptCacheScope: { sessionId, workspaceId },
            },
            profileId: selection.profile?.id ?? null,
            limits: selection.profile?.limits ?? {
              maxModelTurns: 16,
              maxToolCalls: 48,
              deadlineMs: ASSISTANT_RUN_DEADLINE_MS,
            },
            signal: controller.signal,
            onCollectionStop: (error) => controller.abort(error),
          });
          if (controller.signal.aborted) {
            throw new TurnStartValidationError(
              'provider_call_aborted',
              'Quick chat provider call was aborted.',
              499
            );
          }
          // Inference completion does not retain publication authority across membership or audience changes.
          if (
            !currentWorkspaceAuthority(coreDb, workspaceId, triggerActor, 'turn.run', true, actor)
          )
            throw new TurnStartValidationError(
              WORKSPACE_ACCESS_DENIED.code,
              WORKSPACE_ACCESS_DENIED.message,
              WORKSPACE_ACCESS_DENIED.status
            );
          assembly.assertCurrent({ actor, workspaceId, threadId, turnId: turn.id });
          await assertAssistantContextCurrent(result);
          proposedHandoff = fixedTools.proposedHandoff();
        } catch (error) {
          const collectionStop =
            controller.signal.reason instanceof ObservationCollectionStoppedError
              ? controller.signal.reason
              : error instanceof ObservationCollectionStoppedError && !controller.signal.aborted
                ? error
                : undefined;
          const aborted =
            controller.signal.aborted ||
            (error instanceof TurnStartValidationError && error.code === 'provider_call_aborted');
          try {
            await completeAssistantTurn(
              {
                status: aborted || collectionStop ? 'interrupted' : 'failed',
                completedAt: new Date().toISOString(),
                error: collectionStop
                  ? { code: collectionStop.code, message: collectionStop.message }
                  : aborted
                    ? {
                        code: 'provider_call_aborted',
                        message: 'Quick chat provider call was aborted.',
                      }
                    : (internalContextFailure(error) ?? {
                        code: 'chat_provider_failed',
                        message: 'Chat model work did not complete.',
                      }),
              },
              {
                requestId: chatInput.requestId,
                ...(aborted
                  ? {
                      command: terminalCommand(turn, null),
                      interruptCommand:
                        (controller.signal.reason as TurnCommandRuntimeContext | undefined)
                          ?.command ?? undefined,
                    }
                  : {}),
              }
            );
          } catch (persistError) {
            throw new TurnStartValidationError(
              'recovery_required',
              'The Chat terminal failure could not be persisted.',
              409,
              { cause: persistError }
            );
          }
          cancellationPersisted = aborted;
          if (aborted)
            throw new TurnStartValidationError(
              'provider_call_aborted',
              'Quick chat provider call was aborted.',
              499,
              { cause: error }
            );
          throw error;
        }
        const completedAt = new Date().toISOString();

        if (proposedHandoff) {
          const item = await publishAssistantHandoffConfirmation(
            store,
            repositoryWorkspaceDb,
            turn,
            actorId,
            proposedHandoff
          );
          const completedTurn = await completeAssistantTurn(
            {
              status: 'completed',
              completedAt,
            },
            {
              requestId: chatInput.requestId,
              command: terminalCommand(turn, {
                resultKind: 'clarification',
                status: 202,
                downstream: null,
              }),
            }
          );
          return {
            body: ConversationCommandBodySchema.parse({
              outcome: 'clarification-needed',
              explanation: 'Confirm the exact shared work before execution.',
              turn: completedTurn,
              item,
              handoff: null,
            }),
            downstream: null,
            resultKind: 'clarification',
            status: 202,
          };
        }
        const item: Item = {
          id: deriveEntityId('it', ['chat-answer', turn.id]),
          owner: { kind: 'workspace', workspaceId: workspaceId },
          threadId,
          turnId: turn.id,
          type: 'assistant-message',
          status: 'completed',
          text: result.content,
          createdAt: turn.startedAt ?? completedAt,
          completedAt,
        };
        const completedTurn = await completeAssistantTurn(
          {
            status: 'completed',
            completedAt,
          },
          {
            items: [item],
            requestId: chatInput.requestId,
            command: terminalCommand(turn, {
              resultKind: 'provider-answer',
              status: 200,
              downstream: null,
            }),
          }
        );

        return {
          body: ConversationCommandBodySchema.parse({
            outcome: 'answered',
            explanation: 'The Assistant answered directly.',
            turn: completedTurn,
            item,
            handoff: null,
          }),
          downstream: null,
          resultKind: 'provider-answer',
          status: 200,
        };
      })();
      const finished = execution.then(
        () => undefined,
        (error: unknown) => {
          if (!cancellationPersisted) throw error;
        }
      );
      // Observe rejection when no interrupt is waiting; the command still propagates the failure.
      void finished.catch(() => undefined);
      let runs = activeChatRuns.get(store);
      if (!runs) {
        runs = new Map();
        activeChatRuns.set(store, runs);
      }
      runs.set(turn.id, { controller, finished });
      try {
        return await execution;
      } finally {
        runs.delete(turn.id);
      }
    }

    try {
      const result = await runIdempotentCommand({
        command: 'conversation.submit',
        execute: async (commandReceipt) => {
          try {
            return await executeChatCommand(store, workspaceId, threadId, commandReceipt);
          } catch (error) {
            // Admission excludes another submission, not recovery from this request's
            // preparation failure. Close only the Turn acknowledged by this execution;
            // downstream owners retain their independent outcomes and reconciliation.
            if (newlyAdmittedTurn) {
              const current = store.getTurnById(newlyAdmittedTurn.id);
              if (current.status === 'pending' || current.status === 'running')
                await store.completeTurn(current.id, {
                  status: 'failed',
                  completedAt: new Date().toISOString(),
                  error: {
                    code: 'chat_mode_failed',
                    message:
                      'Conversation submission failed. Inspect the selected target before submitting a new request.',
                  },
                });
            }
            throw error;
          }
        },
        inflightCommands,
        input: conversationCommandInput(chatInput),
        replay: async (record) => {
          // A native origin receipt can precede healthy preparation. Join its
          // existing in-flight owner after the command helper verifies input identity.
          const original = inflightCommands.get(store)?.get(record.key);
          if (original) return (await original.promise) as ConversationCommandResult;
          if (chatInput.fileInputs?.length) {
            try {
              const metadata = record.response.conversationMetadata;
              const inputTurnId =
                metadata?.resultKind === 'task-handoff' && metadata.downstream?.kind === 'task'
                  ? metadata.downstream.turnId
                  : record.response.id;
              const inputTurn = store.getTurnById(inputTurnId);
              if (
                !isDeepStrictEqual(inputTurn.fileInputs, chatInput.fileInputs) ||
                !store.getDataRoot()
              )
                throw new Error('Input inventory differs.');
              verifyTurnFileInputs(
                resolveDataRootPath(
                  store.getDataRoot()!,
                  'workspaces',
                  workspaceIdForOwner(inputTurn.owner)
                ),
                inputTurn
              );
            } catch (cause) {
              throw new TurnStartValidationError(
                'recovery_required',
                'The accepted Turn input proof is unavailable.',
                409,
                { cause }
              );
            }
          }
          const downstream = record.response.conversationMetadata?.downstream;
          if (coreDb && record.response.conversationMetadata?.resultKind === 'worker-turn') {
            const receivingWorkspaceId = record.response.conversationMetadata.receivingWorkspaceId;
            const workerDb = readTaskCheckpointProof(() =>
              repositoryWorkspaceDb(receivingWorkspaceId)
            );
            try {
              await recoverReplayWorkerCheckpoint(
                { coreDb, store, workspaceDb: workerDb },
                {
                  workspaceId: receivingWorkspaceId,
                  threadId: record.response.conversationMetadata.receivingThreadId,
                  turnId: record.response.id,
                }
              );
            } finally {
              workerDb.sqlite.close();
            }
          }
          const metadata = record.response.conversationMetadata;
          const closeoutThreadId =
            metadata?.resultKind === 'task-handoff'
              ? conversationTaskThreadId(triggerActor, workspaceId, threadId, record.requestId)
              : metadata?.resultKind === 'worker-turn' &&
                  metadata.receivingWorkspaceId === workspaceId
                ? metadata.receivingThreadId
                : undefined;
          if (
            closeoutThreadId &&
            downstream?.kind === 'task' &&
            downstream.turnId ===
              conversationTaskTurnId(
                triggerActor,
                workspaceId,
                threadId,
                closeoutThreadId,
                record.requestId
              )
          ) {
            const closeout = activeTaskCloseouts.get(downstream.turnId);
            if (closeout) {
              try {
                const turn = store.getTurnById(downstream.turnId);
                if (turn.status !== 'pending' && turn.status !== 'running') await closeout;
              } catch (cause) {
                throw directTaskModeRecoveryError(
                  metadata?.resultKind === 'worker-turn'
                    ? 'The original selected Worker closeout failed.'
                    : 'The original Assistant Task closeout failed.',
                  cause
                );
              }
            }
          }
          return replayConversationCommand(
            store,
            actorId,
            repositoryWorkspaceDb,
            workspaceId,
            threadId,
            record,
            coreDb,
            triggerActor
          );
        },
        requestId: chatInput.requestId,
        responseId: ({ body }) => body.turn.id,
        responseKind: 'turn',
        conversationResponseMetadata: ({ body, downstream, resultKind, status }) => ({
          downstream,
          targetRef: chatInput.targetRef,
          logicalModelId: freshLogicalModelId,
          receivingWorkspaceId: workspaceIdForOwner(body.turn.owner),
          receivingThreadId: body.turn.threadId,
          resultKind,
          status,
        }),
        scope: { actorId, threadId, workspaceId },
        store,
      });
      const receipt = store.getCommandRequest('conversation.submit', chatInput.requestId, {
        actorId,
        threadId,
        workspaceId,
      });
      const metadata = receipt?.response.conversationMetadata;
      if (!metadata) {
        throw new TurnStartValidationError(
          'recovery_required',
          'Conversation result is missing its command receipt metadata.',
          409
        );
      }

      return {
        body: SubmitConversationResponseSchema.parse({
          ...result.body,
          originatingWorkspaceId: workspaceId,
          originatingThreadId: threadId,
          receivingWorkspaceId: metadata.receivingWorkspaceId,
          receivingThreadId: metadata.receivingThreadId,
          targetRef: metadata.targetRef,
          logicalModelId: metadata.logicalModelId,
        }),
        status: result.status,
      };
    } catch (error) {
      if (error instanceof HTTPException) {
        throw error;
      }
      if (
        !(error instanceof TurnStartValidationError) &&
        !(error instanceof OpenAICompatibleProviderError) &&
        !(error instanceof IdempotencyKeyConflictError) &&
        coreDb
      ) {
        const workspaceDb = repositoryWorkspaceDb(workspaceId);
        try {
          if (
            hasChatTaskCheckpointWithoutReceipt(
              store,
              workspaceDb,
              triggerActor,
              workspaceId,
              threadId,
              chatInput.requestId
            )
          ) {
            throw new TurnStartValidationError(
              'recovery_required',
              'The Chat Task checkpoint is missing its outer Chat command receipt.',
              409,
              { cause: error }
            );
          }
        } finally {
          workspaceDb.sqlite.close();
        }
      }
      if (error instanceof TurnStartValidationError) {
        throw new TurnStartValidationError(
          error.code,
          chatInput.targetRef === 'internal-role:knowledge-manager' &&
            error.code === 'recovery_required'
            ? 'The Knowledge Manager request needs history inspection. Read the originating and receiving Threads, then start a new request with a new requestId.'
            : redactInternalAgentText(error.message),
          error.status,
          { cause: error }
        );
      }
      if (
        error instanceof OpenAICompatibleProviderError ||
        error instanceof LogicalModelRoutesExhaustedError
      ) {
        throw providerCommandError(error);
      }
      if (error instanceof IdempotencyKeyConflictError) {
        throw new TurnStartValidationError(
          error.code,
          redactInternalAgentText(error.message),
          error.status
        );
      }
      if (
        (error instanceof OperationError || error instanceof PendingRequestCommandError) &&
        error.code === 'thread_busy'
      ) {
        throw new TurnStartValidationError(error.code, error.message, error.status);
      }
      if (error instanceof OperationError && error.code === 'history_unavailable') {
        throw new TurnStartValidationError(error.code, error.message, error.status);
      }

      if (chatInput.fileInputs?.length && error instanceof FileAdmissionError)
        throw new TurnStartValidationError(error.code, error.message, 507);

      console.error(
        'chat_mode_failed',
        redactInternalAgentText(error instanceof Error ? error.message : String(error))
      );
      throw new TurnStartValidationError('chat_mode_failed', 'Chat Mode failed.', 500, {
        cause: error,
      });
    }
  }

  return {
    targets,
    isCurrentSteerTarget,
    submit,
    async interrupt(store: FsStore, turnId: string, context?: TurnCommandRuntimeContext) {
      if (await interruptKnowledgeManagerTurn(store, turnId, context)) return true;
      const closeout = settlePendingChatCloseout(store, turnId);
      if (closeout) {
        await closeout;
        const receipt = context?.command?.receipt;
        return (
          receipt?.command === 'turn.interrupt' &&
          store.getCommandRequest('turn.interrupt', receipt.requestId, receipt.scope)?.key ===
            receipt.key
        );
      }
      const run = activeChatRuns.get(store)?.get(turnId);
      if (!run) return false;
      if (context?.command && context.command.receipt.command !== 'turn.interrupt')
        throw new Error('Internal interruption requires its original interrupt command.');
      if (
        run.controller.signal.aborted &&
        context?.command?.receipt.key !==
          (run.controller.signal.reason as TurnCommandRuntimeContext | undefined)?.command?.receipt
            .key
      )
        throw new Error('Another interruption already owns this run.');
      // The existing cancellation reason carries the original command to the first terminal publisher.
      run.controller.abort(context);
      // Success requires the product owner to persist interruption, not just signal the provider.
      await run.finished;
      return true;
    },
    async acceptPendingInput(store: FsStore, turnId: string) {
      assertAgentWorkNotPaused(runtimeConfig().openKitConfig.security?.pauseAgentWork);
      const turn = store.getTurnById(turnId);
      const actorId = responsibleUserIdForActor(turn.triggerActor);
      if (
        !actorId ||
        !coreDb ||
        !currentWorkspaceAuthority(
          coreDb,
          workspaceIdForOwner(turn.owner),
          turn.triggerActor,
          'turn.run',
          true
        )
      )
        throw new TurnStartValidationError(
          'workspace_access_denied',
          'Workspace access denied.',
          403
        );
      const workspaceDb = repositoryWorkspaceDb(workspaceIdForOwner(turn.owner));
      let prompt: string;
      let sourceInputHash: string;
      let outcomeScope: ReturnType<typeof assistantPendingOutcomeSource>;
      let handoffRecord: PendingRequestRecord | undefined;
      let selection: ReturnType<typeof quickChatSelection>;
      try {
        const frozen = listThreadPendingRequests(
          workspaceDb.sqlite,
          workspaceIdForOwner(turn.owner),
          turn.threadId
        ).filter(
          (record) =>
            record.delivery === 'frozen' &&
            record.deliveryTurnId === turn.id &&
            record.requesterKind === 'assistant'
        );
        if (!frozen.length)
          throw new TurnStartValidationError(
            'recovery_required',
            'The Assistant input association is missing.',
            409
          );
        prompt = frozen.every((record) => record.resolution === 'answered')
          ? frozen
              .flatMap((record) => Object.values(record.answerMap ?? {}).map((answer) => answer[0]))
              .join('\n')
          : frozenPendingOutcomeInput(
              workspaceDb.sqlite,
              turn.id,
              'Receive pending request outcomes.'
            );
        for (const record of frozen)
          requireUsableRecord(
            store,
            workspaceDb.sqlite,
            record.requestId,
            workspaceIdForOwner(turn.owner),
            turn.threadId
          );
        outcomeScope = assistantPendingOutcomeSource(turn, frozen, actorId);
        sourceInputHash = assistantPendingOutcomeSourceHash(turn, frozen, actorId);
        const proposals = frozen.filter((record) => record.assistantHandoff);
        if (proposals.length > 1)
          throw new TurnStartValidationError(
            'recovery_required',
            'Multiple handoff selections need inspection.',
            409
          );
        handoffRecord = proposals[0];
        selection = handoffRecord
          ? null
          : quickChatSelection(actorId, workspaceIdForOwner(turn.owner));
        if (!selection && !handoffRecord)
          throw new TurnStartValidationError(
            'target_unavailable',
            'The Assistant model is unavailable.',
            409
          );
        // The frozen association and admitted Assistant Turn are the durable input owner.
        // Acceptance precedes model contact and does not fabricate a conversation command.
        await store.applyPendingRequestCommand(workspaceIdForOwner(turn.owner), {
          action: 'delivery-prove',
          workspaceId: workspaceIdForOwner(turn.owner),
          turnId: turn.id,
          now: new Date().toISOString(),
        });
      } finally {
        workspaceDb.sqlite.close();
      }
      let handoffEffectStarted = false;
      try {
        const outcomeActor: Actor = { kind: 'session', userId: actorId };
        const proposed = handoffRecord?.assistantHandoff;
        const selected =
          handoffRecord?.resolution === 'answered' &&
          handoffRecord.answerMap?.handoff?.[0] === 'Confirm exact handoff';
        if (proposed && !selected) {
          const at = new Date().toISOString();
          const item: Item = {
            id: deriveEntityId('it', ['chat-refused', turn.id]),
            owner: { kind: 'workspace', workspaceId: workspaceIdForOwner(turn.owner) },
            threadId: turn.threadId,
            turnId: turn.id,
            type: 'status',
            status: 'completed',
            level: 'info',
            title: 'Handoff not started',
            summary: 'The exact work was not confirmed.',
            createdAt: at,
            completedAt: at,
          };
          await store.completeTurn(
            turn.id,
            { status: 'completed', completedAt: at },
            { items: [item] }
          );
          return;
        }
        const selectedActor = handoffRecord?.decidingActorContext;
        const assertCurrentHandoffSource = () => {
          const receivingAuthorityUnavailable =
            proposed &&
            (!selectedActor ||
              handoffRecord?.decidingActor?.kind !== 'user' ||
              selectedActor.userId !== handoffRecord.decidingActor.id ||
              !(selectedActor.kind === 'local'
                ? isCurrentDeploymentAdministrator(coreDb, selectedActor)
                : currentWorkspaceAuthority(
                    coreDb,
                    proposed.targetWorkspaceId,
                    { kind: 'user', id: handoffRecord.decidingActor.id },
                    'turn.run',
                    true,
                    selectedActor
                  )) ||
              !currentWorkspaceAuthority(
                coreDb,
                proposed.targetWorkspaceId,
                turn.triggerActor,
                'turn.run',
                true,
                outcomeActor
              ));
          if (
            receivingAuthorityUnavailable ||
            !currentWorkspaceAuthority(
              coreDb,
              workspaceIdForOwner(turn.owner),
              turn.triggerActor,
              'turn.run',
              true,
              outcomeActor
            )
          )
            throw new TurnStartValidationError(
              'workspace_access_denied',
              receivingAuthorityUnavailable
                ? 'Current receiving Workspace execution authority is unavailable.'
                : 'Current source Workspace authority is unavailable.',
              403
            );
          const db = repositoryWorkspaceDb(workspaceIdForOwner(turn.owner));
          try {
            const records = listThreadPendingRequests(
              db.sqlite,
              workspaceIdForOwner(turn.owner),
              turn.threadId
            ).filter(
              (record) => record.deliveryTurnId === turn.id && record.requesterKind === 'assistant'
            );
            for (const record of records)
              requireUsableRecord(
                store,
                db.sqlite,
                record.requestId,
                workspaceIdForOwner(turn.owner),
                turn.threadId
              );
            if (assistantPendingOutcomeSourceHash(turn, records, actorId) !== sourceInputHash)
              throw new TurnStartValidationError(
                'recovery_required',
                'The confirmed source tuple changed before admission.',
                409
              );
          } finally {
            db.sqlite.close();
          }
        };
        if (proposed) assertCurrentHandoffSource();
        if (proposed?.kind === 'task') {
          const {
            requestId,
            threadId: receivingThreadId,
            turnId: taskTurnId,
          } = assistantPendingHandoffIds(outcomeScope);
          const targetWorkspaceId = proposed.targetWorkspaceId;
          const delegate = (
            knowledgeSelectionInput: {
              readonly retrievalTraceRef: RetrievalTraceReference;
            } | null
          ) =>
            createTaskModeDelegation({
              entryIntent: 'explicit_task',
              userId: actorId,
              store,
              workspaceId: targetWorkspaceId,
              threadId: receivingThreadId,
              prompt: proposed.input,
              ...(proposed.agentId ? { agentId: proposed.agentId } : {}),
              ...(proposed.modelId ? { modelId: proposed.modelId } : {}),
              knowledgeSelectionInput,
              workerCoordinatorCandidates,
            });
          const preliminaryDelegation = delegate(null);
          if (
            !preliminaryDelegation.taskDecision ||
            !preliminaryDelegation.coordinator.workerRequest
          )
            throw new TurnStartValidationError(
              'task_mode_not_delegated',
              preliminaryDelegation.coordinator.explanation,
              409
            );
          if (
            store.listThreads(targetWorkspaceId).some((thread) => thread.id === receivingThreadId)
          )
            throw new TurnStartValidationError(
              'recovery_required',
              'The Assistant handoff tuple already exists.',
              409
            );
          handoffEffectStarted = true;
          const confirmedTitle = proposed.input.trim().split(/\r?\n/, 1)[0] || 'Confirmed task';
          await store.createThread(
            targetWorkspaceId,
            confirmedTitle,
            receivingThreadId,
            'conversation',
            { visibility: 'workspace', threadSource: 'worker', parentThreadId: turn.threadId }
          );
          scheduleThreadTitle({
            store,
            workspaceId: targetWorkspaceId,
            threadId: receivingThreadId,
            initialName: confirmedTitle,
            sourceText: proposed.input,
            actor: { kind: 'user', id: actorId },
          });
          const knowledgeSelectionInput = await prepareTaskKnowledgeSelection({
            coreDb,
            store,
            repositoryWorkspaceDb,
            actor: outcomeActor,
            actorId,
            workspaceId: targetWorkspaceId,
            threadId: receivingThreadId,
            requestId,
            query: proposed.input,
          });
          const delegation = delegate(knowledgeSelectionInput);
          if (!delegation.taskDecision || !delegation.coordinator.workerRequest)
            throw new TurnStartValidationError(
              'task_mode_not_delegated',
              delegation.coordinator.explanation,
              409
            );
          const taskAdmissionDb = repositoryWorkspaceDb(targetWorkspaceId);
          const taskScope = {
            dataRoot: taskAdmissionDb.dataRoot,
            workspaceId: taskAdmissionDb.workspaceId,
          };
          taskAdmissionDb.sqlite.close();
          // Only the explicitly confirmed brief crosses the audience boundary.
          const workerRequest = delegation.coordinator.workerRequest;
          let publicationDone!: () => void;
          const publication = new Promise<void>((resolve) => {
            publicationDone = resolve;
          });
          const observed = observeTurnAdmission({
            execute: async (admit) => {
              await runWorkerTurnLoop({
                store,
                coreDb,
                triggerActor: turn.triggerActor,
                requestActor: outcomeActor,
                workspaceDb: taskScope,
                workspaceId: targetWorkspaceId,
                threadId: receivingThreadId,
                requestId,
                requestInputHash: sourceInputHash,
                reviewRequired: false,
                prepare: () => ({
                  delegationRequest: workerRequest,
                  contextPackageDigest: commandInputHash(workerRequest),
                  knowledgeSelectionInput,
                }),
                reservedTurnId: taskTurnId,
                reserveTurn: () => ({ turnId: taskTurnId }),
                startWorker: async ({ turnId: reservedTurnId, prepared, onAdmitted }) => {
                  assertCurrentHandoffSource();
                  const worker = await startModeWorkerTurn({
                    triggerSource: { kind: 'handoff', summary: 'Task Worker handoff.' },
                    store,
                    triggerActor: turn.triggerActor,
                    requestActor: outcomeActor,
                    workspaceId: targetWorkspaceId,
                    threadId: receivingThreadId,
                    prompt: serializeStructuredWorkerDelegationRequest(prepared.delegationRequest),
                    requestId,
                    requestedAgentId: delegation.taskDecision!.worker.agentId,
                    ...(proposed.modelId ? { modelId: proposed.modelId } : {}),
                    reservedTurnId,
                    onTurnCreated: async (created, launchId) => {
                      await onAdmitted(created, launchId);
                      const taskDb = repositoryWorkspaceDb(targetWorkspaceId);
                      try {
                        verifyAcceptedTurnLineage({
                          coreDb,
                          store,
                          actorId,
                          workspaceId: targetWorkspaceId,
                          threadId: receivingThreadId,
                          requestId,
                          turnId: taskTurnId,
                          task: {
                            workspaceDb: taskDb,
                            requestInputHash: sourceInputHash,
                            contextDigest: prepared.contextPackageDigest,
                          },
                        });
                      } finally {
                        taskDb.sqlite.close();
                      }
                      admit(created);
                      await publication;
                    },
                  });
                  return { workerSessionId: store.getTurnLineage(worker)?.launchId ?? null };
                },
                awaitWorker: async ({ turnId: workerTurnId }) => {
                  const outcome = await waitForTerminalWorkerTask(
                    store,
                    targetWorkspaceId,
                    workerTurnId
                  );
                  const worker = store.getTurnById(workerTurnId);
                  const taskDb = repositoryWorkspaceDb(targetWorkspaceId);
                  try {
                    return {
                      ...outcome,
                      ...taskModeEvidenceForTurn(
                        store,
                        taskDb,
                        targetWorkspaceId,
                        receivingThreadId,
                        worker
                      ),
                    };
                  } finally {
                    taskDb.sqlite.close();
                  }
                },
              });
            },
            closeout: async () => {
              await publication;
              const taskDb = repositoryWorkspaceDb(targetWorkspaceId);
              try {
                const checkpoint = getWorkerCheckpoint(
                  taskDb,
                  targetWorkspaceId,
                  receivingThreadId,
                  taskTurnId
                );
                if (!checkpoint)
                  throw directTaskModeRecoveryError(
                    'The Assistant Task checkpoint disappeared before closeout.'
                  );
                await classifyDirectTaskCheckpointAfterSchedulerRecovery({
                  coreDb,
                  store,
                  workspaceDb: taskDb,
                  checkpoint,
                });
              } finally {
                taskDb.sqlite.close();
              }
            },
            settled: () => {
              activeTaskCloseouts.delete(taskTurnId);
            },
            failed: () => console.error('assistant_task_closeout_failed_after_admission'),
          });
          activeTaskCloseouts.set(taskTurnId, observed.closeout);
          try {
            await observed.accepted;
            const completedAt = new Date().toISOString();
            const item: Item = {
              id: assistantPendingHandoffResultItemId(turn.id, 'task'),
              owner: { kind: 'workspace', workspaceId: workspaceIdForOwner(turn.owner) },
              threadId: turn.threadId,
              turnId: turn.id,
              type: 'status',
              status: 'completed',
              level: 'info',
              title: 'Task Mode handoff',
              summary: `Confirmed work admitted to Thread ${receivingThreadId}.`,
              causationId: taskTurnId,
              createdAt: turn.startedAt ?? completedAt,
              completedAt,
            };
            await store.completeTurn(
              turn.id,
              { status: 'completed', completedAt },
              { items: [item] }
            );
            return;
          } finally {
            publicationDone();
          }
        }
        if (proposed?.kind === 'goal') {
          const db = repositoryWorkspaceDb(proposed.targetWorkspaceId);
          try {
            const ids = assistantPendingHandoffIds(outcomeScope);
            handoffEffectStarted = true;
            const created = await executeGoalOperation(
              'goal.create',
              {
                workspaceId: proposed.targetWorkspaceId,
                requestId: ids.requestId,
                intent: proposed.intent,
              },
              {
                actor: outcomeActor,
                assistantHandoff: {
                  originThreadId: turn.threadId,
                  originTurnId: turn.id,
                  sourceHash: sourceInputHash,
                },
              },
              store,
              db,
              goalServices?.()
            );
            const at = new Date().toISOString();
            const item: Item = {
              id: assistantPendingHandoffResultItemId(turn.id, 'goal'),
              owner: { kind: 'workspace', workspaceId: workspaceIdForOwner(turn.owner) },
              threadId: turn.threadId,
              turnId: turn.id,
              type: 'status',
              status: 'completed',
              level: 'info',
              title: 'Goal Mode handoff',
              summary: `Confirmed Goal ${created.goal!.goalId} admitted to Thread ${created.goal!.threadId}.`,
              causationId: created.goal!.goalId,
              createdAt: at,
              completedAt: at,
            };
            await store.completeTurn(
              turn.id,
              { status: 'completed', completedAt: at },
              { items: [item] }
            );
          } finally {
            db.sqlite.close();
          }
          return;
        }
        if (!selection)
          throw new TurnStartValidationError(
            'target_unavailable',
            'The Assistant model is unavailable.',
            409
          );
        const assertAssistantContext = () => {
          if (
            !PolicyInterception.isConversationAvailable({
              coreDb,
              policy: runtimeConfig().openKitConfig.policy?.mediation,
              store,
              actor: outcomeActor,
              workspaceId: workspaceIdForOwner(turn.owner),
              threadId: turn.threadId,
            })
          )
            throw new TurnStartValidationError(
              'context_permission_denied',
              'Conversation context permission is unavailable.',
              403
            );
        };
        assertAssistantContext();
        const systemPrompt = assembleBuiltInSystemPrompt('quick-chat');
        const history = createAssistantHistory({
          store,
          coreDb,
          actor: outcomeActor,
          workspaceId: workspaceIdForOwner(turn.owner),
          threadId: turn.threadId,
          turnId: turn.id,
          assertContextCurrent: assertAssistantContext,
        });
        const fixedTools = createAssistantTools({
          actorUserId: actorId,
          commandRequestId: assistantPendingHandoffIds(outcomeScope).requestId,
          workspaceId: workspaceIdForOwner(turn.owner),
          threadId: turn.threadId,
          turnId: turn.id,
          privateEntry:
            store.getThread(workspaceIdForOwner(turn.owner), turn.threadId).visibility ===
            'private',
          history: history.tool,
          assertCurrent: history.assertCurrent,
          skill: createAssistantSkillReadTool(async () => {
            throw new OperationError(
              'resource_unavailable',
              'Selected Skills require a command-initiated admission.',
              409
            );
          }),
          invoke: (id, value, signal) =>
            createOperationInvocation({
              coreDb,
              store,
              inflightCommands,
              repositoryWorkspaceDb,
              knowledgeAgent,
              runtimeConfigManager,
              ...(goalServices ? { goalServices: goalServices() } : {}),
            })(id, value, {
              kind: 'public',
              actor: outcomeActor,
              delivery: 'model',
              signal,
              queryContext: { threadId: turn.threadId, turnId: turn.id },
            }),
        });
        assertAgentWorkNotPaused(runtimeConfig().openKitConfig.security?.pauseAgentWork);
        const memoryUser = await prepareAuthorizedMemoryUser({
          dataRoot: coreDb.dataRoot,
          workspaceId: workspaceIdForOwner(turn.owner),
          access: {
            store,
            coreDb,
            actor: turn.triggerActor,
            requestActor: outcomeActor,
            outputThreadId: turn.threadId,
            outputTurnId: turn.id,
          },
        }).catch(() => null);
        assertAgentWorkNotPaused(runtimeConfig().openKitConfig.security?.pauseAgentWork);
        const run = new AbortController();
        const result = await withTurnModelCapture(
          {
            store,
            turn,
            environment: { systemPrompt, tools: fixedTools.tools },
            onCollectionStop: (error) => run.abort(error),
          },
          (capture) =>
            runAssistantModel({
              systemPrompt,
              knowledge: {
                store,
                coreDb,
                workspaceId: workspaceIdForOwner(turn.owner),
                threadId: turn.threadId,
                turnId: turn.id,
                actor: turn.triggerActor,
                requestActor: outcomeActor,
              },
              messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
              context: {
                store,
                turn,
                ...createInternalContextEvidenceSession((items) => ({
                  memoryUser,
                  store,
                  coreDb,
                  actor: { kind: 'session', userId: actorId },
                  workspaceId: workspaceIdForOwner(turn.owner),
                  threadId: turn.threadId,
                  items,
                })),
              },
              tools: fixedTools.tools,
              profileId: selection.profile?.id ?? null,
              limits: selection.profile?.limits ?? {
                maxModelTurns: 16,
                maxToolCalls: 48,
                deadlineMs: ASSISTANT_RUN_DEADLINE_MS,
              },
              signal: run.signal,
              assertCurrent: () => {
                history.assertCurrent();
                if (
                  !currentWorkspaceAuthority(
                    coreDb,
                    workspaceIdForOwner(turn.owner),
                    turn.triggerActor,
                    'llm.gateway.use',
                    true
                  )
                )
                  throw new TurnStartValidationError(
                    WORKSPACE_ACCESS_DENIED.code,
                    WORKSPACE_ACCESS_DENIED.message,
                    WORKSPACE_ACCESS_DENIED.status
                  );
              },
              gateway: {
                assertExecutionAvailable: () =>
                  assertAgentWorkNotPaused(runtimeConfig().openKitConfig.security?.pauseAgentWork),
                capture,
                logicalModel: selection.logicalModel,
                ...(selection.profile?.reasoningEffort === undefined
                  ? {}
                  : { reasoningEffort: selection.profile.reasoningEffort }),
                resolveLogicalModelSupply: (logicalModelId) =>
                  resolveLogicalModelSupply(
                    runtimeConfig(),
                    logicalModelId,
                    providerSubscriptionAccountManager,
                    providerCredentialConfigured
                  ),
                dispatcher: llmGatewayDispatcher,
                resolveGatewayProvider,
                ...(providerSubscriptionAccountManager
                  ? { providerSubscriptionAccountManager }
                  : {}),
                promptCacheScope: {
                  sessionId: `chat:${workspaceIdForOwner(turn.owner)}:${turn.threadId}`,
                  workspaceId: workspaceIdForOwner(turn.owner),
                },
                usageEndpoint: 'quick_chat',
                callContext: {
                  workspaceId: workspaceIdForOwner(turn.owner),
                  authorityActor: turn.triggerActor,
                  agentId: QUICK_CHAT_AGENT_ID,
                  launchId: null,
                  capabilityId: 'inference.local.quick_chat',
                  family: 'llm',
                  operation: 'quick_chat',
                  providerRef: null,
                  redactionClass: 'metadata-only',
                  requestId: null,
                  serviceRef: 'llm-gateway',
                  summary: 'Personal Assistant pending-outcome LLM call.',
                },
              },
            })
        );
        await assertAssistantContextCurrent(result);
        history.assertCurrent();
        const nextHandoff = fixedTools.proposedHandoff();
        if (nextHandoff) {
          await publishAssistantHandoffConfirmation(
            store,
            repositoryWorkspaceDb,
            turn,
            actorId,
            nextHandoff
          );
          await store.completeTurn(turn.id, {
            status: 'completed',
            completedAt: new Date().toISOString(),
          });
          return;
        }
        const completedAt = new Date().toISOString();
        const item: Item = {
          id: deriveEntityId('it', ['chat-answer', turn.id]),
          owner: { kind: 'workspace', workspaceId: workspaceIdForOwner(turn.owner) },
          threadId: turn.threadId,
          turnId: turn.id,
          type: 'assistant-message',
          status: 'completed',
          text: result.content,
          createdAt: turn.startedAt ?? completedAt,
          completedAt,
        };
        await store.completeTurn(turn.id, { status: 'completed', completedAt }, { items: [item] });
      } catch (error) {
        if (error instanceof ObservationCollectionStoppedError && !handoffEffectStarted) {
          await store.completeTurn(turn.id, {
            status: 'interrupted',
            completedAt: new Date().toISOString(),
            error: { code: error.code, message: error.message },
          });
          return;
        }
        if (handoffRecord?.assistantHandoff && !handoffEffectStarted) {
          const at = new Date().toISOString();
          const item: Item = {
            id: assistantPendingHandoffResultItemId(turn.id, 'refused'),
            owner: { kind: 'workspace', workspaceId: workspaceIdForOwner(turn.owner) },
            threadId: turn.threadId,
            turnId: turn.id,
            type: 'status',
            status: 'completed',
            level: 'warning',
            title: 'Handoff refused',
            summary:
              error instanceof TurnStartValidationError
                ? error.message
                : 'The receiving owner could not admit this exact work.',
            createdAt: at,
            completedAt: at,
          };
          await store.completeTurn(
            turn.id,
            { status: 'completed', completedAt: at },
            { items: [item] }
          );
          return;
        }
        await store.completeTurn(turn.id, {
          status: 'failed',
          completedAt: new Date().toISOString(),
          error: handoffEffectStarted
            ? {
                code: 'recovery_required',
                message: 'The handoff effect needs owner inspection before any new attempt.',
              }
            : (internalContextFailure(error) ?? {
                code: 'chat_provider_failed',
                message: 'Chat model work did not complete.',
              }),
        });
        throw error;
      }
    },
  };
}

/**
 * Creates the ordinary bounded Task command, preserving its receipt and checkpoint owners.
 *
 * @param dependencies Existing Task admission and worker owners.
 * @returns Transport-free Task start command.
 */
export function createTaskStartOperation({
  coreDb,
  inflightCommands,
  repositoryWorkspaceDb,
  startModeWorkerTurn,
  workerCoordinatorCandidates,
}: {
  readonly coreDb: CoreDb | undefined;
  readonly inflightCommands: WeakMap<FsStore, Map<string, InflightIdempotentCommand>>;
  readonly repositoryWorkspaceDb: (workspaceId: string) => WorkspaceDb;
  readonly startModeWorkerTurn: (input: {
    /** Original Task command facts committed with the admitted Turn. */
    readonly commandReceipt?: IdempotentCommandReceipt;
    readonly triggerActor: ActorRef;
    /** Known native Task admission cause, separate from actor identity. */
    readonly triggerSource?: z.infer<typeof TurnSchema>['triggerSource'];
    readonly requestActor?: Actor;
    readonly store: FsStore;
    readonly workspaceId: string;
    readonly threadId: string;
    readonly prompt: string;
    readonly modelId?: string | undefined;
    readonly requestId: string;
    readonly requestedAgentId: string;
    readonly reservedTurnId?: string | undefined;
    readonly workerStorageChoice?: SchedulerWorkerStorageChoice;
    readonly onTurnCreated?: (
      turn: z.infer<typeof TurnSchema>,
      launchId: string | null
    ) => void | Promise<void>;
  }) => Promise<z.infer<typeof TurnSchema>>;
  readonly workerCoordinatorCandidates: (
    store: FsStore,
    workspaceId: string,
    request: WorkerCoordinatorCandidateRequest
  ) => WorkerCoordinatorCandidate[];
}) {
  // One App-local owner per original Turn prevents replay from competing with its collector.
  const activeTaskCloseouts = new Map<string, Promise<void>>();
  return async (
    store: FsStore,
    taskInput: z.infer<typeof StartTaskModeRequestSchema> & {
      workspaceId: string;
      threadId: string;
    },
    actor: Actor,
    triggerActor: ActorRef
  ): Promise<StartTaskModeResponse> => {
    const { workspaceId, threadId } = taskInput;
    if (
      (triggerActor.kind !== 'user' && triggerActor.kind !== 'integration') ||
      responsibleUserIdForActor(triggerActor) !== actor.userId
    )
      throw new TurnStartValidationError(
        WORKSPACE_ACCESS_DENIED.code,
        WORKSPACE_ACCESS_DENIED.message,
        WORKSPACE_ACCESS_DENIED.status
      );
    const actorId = triggerActor.id;
    // An omitted selector retains the original command input and replay hash.
    const requestInput = {
      input: taskInput.input,
      ...(taskInput.agentId === undefined ? {} : { agentId: taskInput.agentId }),
      logicalModelId: taskInput.modelId,
      workerStorageChoice: taskInput.workerStorageChoice,
    };
    const requestInputHash = commandInputHash(requestInput);

    let resolveReceiptPublished!: () => void;
    const receiptPublished = new Promise<void>((resolve) => {
      resolveReceiptPublished = resolve;
    });
    let backgroundCloseout: Promise<void> | undefined;
    let joinedCloseout = false;
    let replayReceipt: CommandRequestRecord | undefined;

    /**
     * Collects a terminal checkpoint only after the exact receipt and closeout owners agree.
     *
     * @param workspaceDb Scoped current reader owned by this closeout stage.
     */
    async function closeoutTaskCommand(workspaceDb: WorkspaceDb): Promise<void> {
      const turnId = directTaskModeTurnId(actorId, workspaceId, threadId, taskInput.requestId);
      const checkpoint = readTaskCheckpointProof(() =>
        getWorkerCheckpoint(workspaceDb, workspaceId, threadId, turnId)
      );
      if (!checkpoint) return;
      const receipt = readTaskCheckpointProof(() =>
        store.getCommandRequest('task.start', taskInput.requestId, {
          actorId,
          workspaceId,
          threadId,
        })
      );
      if (
        !receipt ||
        receipt.inputHash !== requestInputHash ||
        receipt.response.kind !== 'turn' ||
        receipt.response.id !== turnId
      ) {
        throw directTaskModeRecoveryError('The Task receipt contradicts its worker checkpoint.');
      }
      const recovered = await recoverDirectTaskModeCheckpoint({
        coreDb: coreDb!,
        store,
        workspaceDb,
        workspaceId,
        threadId,
        requestId: taskInput.requestId,
        requestInputHash,
        turnId,
        checkpoint,
      });
      if (classifyClosedWorkerApprovalGate(store, TurnSchema.parse(recovered.turn))) {
        throw directTaskModeRecoveryError('The Task Gate response receipt is not durable.');
      }
      if (
        !(await collectProvenTaskCheckpoint(workspaceDb, {
          coreDb: coreDb!,
          store,
          workspaceId,
          threadId,
          turnId,
        }))
      ) {
        throw directTaskModeRecoveryError(
          'The Task worker checkpoint is not ready for terminal cleanup.'
        );
      }
    }

    /**
     * Executes one fresh direct Task command after the ledger accepts its identity.
     *
     * @param store Store that owns the Task Thread.
     * @param workspaceId Workspace bound into the command scope.
     * @param threadId Thread bound into the command scope.
     * @param commandReceipt Original Task command facts for native Turn admission.
     * @returns Accepted Task response.
     */
    async function executeTaskCommand(
      store: FsStore,
      workspaceId: string,
      threadId: string,
      commandReceipt: IdempotentCommandReceipt
    ): Promise<StartTaskModeResponse> {
      if (store.getThread(workspaceId, threadId).visibility !== 'workspace') {
        throw new TurnStartValidationError(
          'shared_thread_required',
          'Formal work requires a new Workspace-shared Thread and admitted inputs.',
          409
        );
      }
      if (!coreDb) {
        throw new TurnStartValidationError(
          'scheduler_unavailable',
          'Durable scheduler storage is required to start Task Mode.',
          503
        );
      }

      const reservedTurnId = directTaskModeTurnId(
        actorId,
        workspaceId,
        threadId,
        taskInput.requestId
      );
      const recoveryDb = repositoryWorkspaceDb(workspaceId);
      try {
        const checkpoint = getWorkerCheckpoint(recoveryDb, workspaceId, threadId, reservedTurnId);
        if (checkpoint) {
          return await recoverDirectTaskModeCheckpoint({
            coreDb,
            store,
            workspaceDb: recoveryDb,
            workspaceId,
            threadId,
            requestId: taskInput.requestId,
            requestInputHash,
            turnId: reservedTurnId,
            checkpoint,
          });
        }
        // The cancelled scheduler row survives live preparation removal and still owns this request.
        if (
          coreDb.sqlite
            .prepare('SELECT 1 FROM scheduler_admission_entries WHERE turn_id = ? LIMIT 1')
            .get(reservedTurnId)
        ) {
          throw directTaskModeRecoveryError(
            'The Task request has retained admission effects without its checkpoint.'
          );
        }
      } finally {
        recoveryDb.sqlite.close();
      }

      // Fresh execution only. Receipt lookup, in-flight conflict, and retained
      // checkpoint recovery already ran. An exact replay keeps its response, and a
      // changed input is idempotency_key_conflict before this check.
      const objective = StructuredWorkerDelegationRequestSchema.shape.objective.safeParse(
        taskInput.input
      );
      if (!objective.success) {
        throw new TurnStartValidationError(
          'invalid_request',
          objective.error.issues.map((issue) => issue.message).join('; '),
          400
        );
      }

      const delegate = (
        knowledgeSelectionInput: {
          readonly retrievalTraceRef: RetrievalTraceReference;
        } | null
      ) =>
        createTaskModeDelegation({
          entryIntent: 'explicit_task',
          userId: actor.userId,
          store,
          workspaceId,
          threadId,
          prompt: taskInput.input,
          ...(taskInput.agentId === undefined ? {} : { agentId: taskInput.agentId }),
          ...(taskInput.modelId === undefined ? {} : { modelId: taskInput.modelId }),
          knowledgeSelectionInput,
          workerCoordinatorCandidates,
        });
      const preliminaryDelegation = delegate(null);
      if (!preliminaryDelegation.taskDecision || !preliminaryDelegation.coordinator.workerRequest) {
        throw new TurnStartValidationError(
          'task_mode_not_delegated',
          preliminaryDelegation.coordinator.explanation,
          409
        );
      }
      const knowledgeSelectionInput = await prepareTaskKnowledgeSelection({
        coreDb,
        store,
        repositoryWorkspaceDb,
        actor,
        actorId,
        workspaceId,
        threadId,
        requestId: taskInput.requestId,
        query: taskInput.input,
      });
      const delegation = delegate(knowledgeSelectionInput);
      const taskDecision = delegation.taskDecision;
      const workerRequest = delegation.coordinator.workerRequest;
      if (!taskDecision || !workerRequest) {
        throw new TurnStartValidationError(
          'task_mode_not_delegated',
          delegation.coordinator.explanation,
          409
        );
      }
      const workerStorageChoice = directTaskWorkerStorageChoice(taskInput.workerStorageChoice);

      const admittedDb = repositoryWorkspaceDb(workspaceId);
      const workspaceScope = { dataRoot: admittedDb.dataRoot, workspaceId: admittedDb.workspaceId };
      admittedDb.sqlite.close();
      const observed = observeTurnAdmission({
        execute: async (admit) => {
          await runWorkerTurnLoop({
            store,
            coreDb,
            triggerActor,
            requestActor: actor,
            workspaceDb: workspaceScope,
            workspaceId,
            threadId,
            requestId: taskInput.requestId,
            requestInputHash,
            reviewRequired: false,
            prepare: () => ({
              delegationRequest: workerRequest,
              contextPackageDigest: commandInputHash(workerRequest),
              knowledgeSelectionInput,
            }),
            reservedTurnId,
            reserveTurn: () => ({ turnId: reservedTurnId }),
            startWorker: async ({ turnId, prepared, onAdmitted }) => {
              const turn = await startModeWorkerTurn({
                commandReceipt,
                triggerSource: { kind: 'handoff', summary: 'Task Worker handoff.' },
                triggerActor,
                requestActor: actor,
                store,
                workspaceId,
                threadId,
                prompt: serializeStructuredWorkerDelegationRequest(prepared.delegationRequest),
                modelId: taskInput.modelId,
                requestId: taskInput.requestId,
                requestedAgentId: taskDecision.worker.agentId,
                reservedTurnId: turnId,
                ...(workerStorageChoice ? { workerStorageChoice } : {}),
                onTurnCreated: async (created, launchId) => {
                  await onAdmitted(created, launchId);
                  const workspaceDb = repositoryWorkspaceDb(workspaceId);
                  try {
                    verifyAcceptedTurnLineage({
                      coreDb,
                      store,
                      actorId,
                      workspaceId,
                      threadId,
                      requestId: taskInput.requestId,
                      turnId,
                      task: {
                        workspaceDb,
                        requestInputHash,
                        contextDigest: prepared.contextPackageDigest,
                      },
                    });
                  } finally {
                    workspaceDb.sqlite.close();
                  }
                  admit(created);
                },
              });
              return { workerSessionId: store.getTurnLineage(turn)?.launchId ?? null };
            },
            awaitWorker: async ({ turnId }) => {
              const outcome = await waitForTerminalWorkerTask(store, workspaceId, turnId);
              const turn = store.getTurn(workspaceId, threadId, turnId);
              const workspaceDb = repositoryWorkspaceDb(workspaceId);
              try {
                return {
                  ...outcome,
                  diagnosticsSummary:
                    outcome.diagnosticsSummary === 'error'
                      ? (taskWorkerFailureSummary(turn) ?? outcome.diagnosticsSummary)
                      : outcome.diagnosticsSummary,
                  ...taskModeEvidenceForTurn(store, workspaceDb, workspaceId, threadId, turn),
                };
              } finally {
                workspaceDb.sqlite.close();
              }
            },
          });
          const workspaceDb = repositoryWorkspaceDb(workspaceId);
          try {
            const checkpoint = getWorkerCheckpoint(
              workspaceDb,
              workspaceId,
              threadId,
              reservedTurnId
            );
            if (!checkpoint) {
              const turn = store.getTurn(workspaceId, threadId, reservedTurnId);
              const receipt = store.getCommandRequest('task.start', taskInput.requestId, {
                actorId,
                workspaceId,
                threadId,
              });
              // Maintenance can collect the promoted row before this writer reads it back.
              // The receipt and sealed Turn are the outcome; replay must not invent another one.
              if (
                receipt?.inputHash === requestInputHash &&
                receipt.response.kind === 'turn' &&
                receipt.response.id === reservedTurnId &&
                turn.id === reservedTurnId &&
                turn.status !== 'pending' &&
                turn.status !== 'running'
              ) {
                return await replayTaskModeCommand(
                  store,
                  actorId,
                  coreDb,
                  repositoryWorkspaceDb,
                  workspaceId,
                  threadId,
                  receipt
                );
              }
              throw directTaskModeRecoveryError('The Task worker checkpoint is unavailable.');
            }
            return await recoverDirectTaskModeCheckpoint({
              coreDb,
              store,
              workspaceDb,
              workspaceId,
              threadId,
              requestId: taskInput.requestId,
              requestInputHash,
              turnId: reservedTurnId,
              checkpoint,
            });
          } finally {
            workspaceDb.sqlite.close();
          }
        },
        closeout: async () => {
          await receiptPublished;
          const workspaceDb = repositoryWorkspaceDb(workspaceId);
          try {
            await closeoutTaskCommand(workspaceDb);
          } finally {
            workspaceDb.sqlite.close();
          }
        },
        settled: () => {
          activeTaskCloseouts.delete(reservedTurnId);
        },
        failed: () => console.error('task_worker_closeout_failed_after_admission'),
      });
      backgroundCloseout = observed.closeout;
      activeTaskCloseouts.set(reservedTurnId, backgroundCloseout);
      await observed.accepted;
      const turn = store.getTurn(workspaceId, threadId, reservedTurnId);
      if (turn.status !== 'pending' && turn.status !== 'running') return observed.execution;
      const workspaceDb = repositoryWorkspaceDb(workspaceId);
      try {
        verifyAcceptedTurnLineage({
          coreDb,
          store,
          actorId,
          workspaceId,
          threadId,
          requestId: taskInput.requestId,
          turnId: reservedTurnId,
          task: { workspaceDb, requestInputHash },
        });
        return StartTaskModeResponseSchema.parse({
          state: pendingRequestTaskState(store, workspaceDb, workspaceId, threadId, 'running'),
          turn,
          completion: null,
          evidence: taskModeEvidenceForTurn(store, workspaceDb, workspaceId, threadId, turn),
        });
      } finally {
        workspaceDb.sqlite.close();
      }
    }

    try {
      store.getThread(workspaceId, threadId);
      const result = await runIdempotentCommand({
        command: 'task.start',
        execute: (commandReceipt) =>
          executeTaskCommand(store, workspaceId, threadId, commandReceipt),
        inflightCommands,
        input: requestInput,
        replay: async (record) => {
          replayReceipt = record;
          const turnId = directTaskModeTurnId(actorId, workspaceId, threadId, record.requestId);
          const closeout = activeTaskCloseouts.get(turnId);
          if (
            !closeout &&
            coreDb &&
            record.response.kind === 'turn' &&
            record.response.id === turnId
          ) {
            const workspaceDb = readTaskCheckpointProof(() => repositoryWorkspaceDb(workspaceId));
            try {
              await recoverReplayWorkerCheckpoint(
                { coreDb, store, workspaceDb },
                { workspaceId, threadId, turnId }
              );
            } finally {
              workspaceDb.sqlite.close();
            }
          }
          return await replayTaskModeCommand(
            store,
            actorId,
            coreDb,
            repositoryWorkspaceDb,
            workspaceId,
            threadId,
            record,
            async (turn) => {
              if (closeout && record.response.kind === 'turn' && record.response.id === turnId) {
                joinedCloseout = true;
                try {
                  await closeout;
                } catch (cause) {
                  if (!coreDb || turn.status !== 'failed')
                    throw directTaskModeRecoveryError(
                      'The original Task worker closeout failed.',
                      cause
                    );
                  const workspaceDb = readTaskCheckpointProof(() =>
                    repositoryWorkspaceDb(workspaceId)
                  );
                  try {
                    const checkpoint = readTaskCheckpointProof(() =>
                      getWorkerCheckpoint(workspaceDb, workspaceId, threadId, turnId)
                    );
                    // Only proved execution refusal may reach durable replay after this observer rejects; a started closeout retains its own failure.
                    if (
                      checkpoint?.stage !== 'running_worker' ||
                      checkpoint.stopReason !== null ||
                      !(await hasTaskCheckpointNeverSubmittedProof({
                        coreDb,
                        store,
                        workspaceDb,
                        checkpoint,
                      }))
                    )
                      throw directTaskModeRecoveryError(
                        'The original Task worker closeout failed.',
                        cause
                      );
                  } finally {
                    workspaceDb.sqlite.close();
                  }
                }
              }
            }
          );
        },
        requestId: taskInput.requestId,
        responseId: ({ turn }) => turn.id,
        responseKind: 'turn',
        scope: { actorId, threadId, workspaceId },
        store,
      });

      resolveReceiptPublished();
      if (coreDb && !backgroundCloseout && !joinedCloseout) {
        const workspaceDb = readTaskCheckpointProof(() => repositoryWorkspaceDb(workspaceId));
        try {
          const turn = readTaskCheckpointProof(() => store.getTurnById(result.turn.id));
          if (
            turn.id === directTaskModeTurnId(actorId, workspaceId, threadId, taskInput.requestId) &&
            turn.status !== 'pending' &&
            turn.status !== 'running'
          ) {
            // A live replay can become terminal while the ledger result is being delivered.
            const closeout = activeTaskCloseouts.get(turn.id);
            if (closeout) {
              try {
                await closeout;
              } catch (cause) {
                throw directTaskModeRecoveryError(
                  'The original Task worker closeout failed.',
                  cause
                );
              }
            } else await closeoutTaskCommand(workspaceDb);

            if (result.turn.status !== 'pending' && result.turn.status !== 'running') return result;
            // A caller that joined an in-flight admission can reach this point without a replay receipt.
            const record =
              replayReceipt ??
              readTaskCheckpointProof(() =>
                store.getCommandRequest('task.start', taskInput.requestId, {
                  actorId,
                  workspaceId,
                  threadId,
                })
              );
            if (
              !record ||
              record.inputHash !== requestInputHash ||
              record.response.kind !== 'turn' ||
              record.response.id !== turn.id
            ) {
              throw directTaskModeRecoveryError('The Task receipt contradicts its terminal Turn.');
            }
            return await replayTaskModeCommand(
              store,
              actorId,
              coreDb,
              repositoryWorkspaceDb,
              workspaceId,
              threadId,
              record
            );
          }
        } finally {
          workspaceDb.sqlite.close();
        }
      }

      return result;
    } catch (error) {
      if (error instanceof HTTPException) {
        throw error;
      }
      if (error instanceof TurnStartValidationError) {
        throw error;
      }
      if (error instanceof IdempotencyKeyConflictError) {
        throw error;
      }

      if (coreDb) {
        const workspaceDb = readTaskCheckpointProof(() => repositoryWorkspaceDb(workspaceId));
        let checkpoint: WorkerCheckpointRecord | null = null;
        try {
          checkpoint = readTaskCheckpointProof(() =>
            getWorkerCheckpoint(
              workspaceDb,
              workspaceId,
              threadId,
              directTaskModeTurnId(actorId, workspaceId, threadId, taskInput.requestId)
            )
          );
        } finally {
          workspaceDb.sqlite.close();
        }
        if (checkpoint?.requestId === taskInput.requestId)
          throw taskCheckpointRecoveryRefusal(error);
      }

      console.error(
        'task_mode_start_failed',
        redactInternalAgentText(error instanceof Error ? error.message : String(error))
      );
      throw new TurnStartValidationError(
        'task_mode_start_failed',
        publishedErrorMessage(error),
        404
      );
    } finally {
      resolveReceiptPublished();
    }
  };
}

/** Stable Goal command identity derived from the originating command, including opaque historical request ids. */
function goalHandoffRequestId(
  actorId: string,
  workspaceId: string,
  threadId: string,
  requestId: string
): string {
  const hex = createHash('sha256')
    .update(JSON.stringify([actorId, workspaceId, threadId, requestId]))
    .digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** Preserves provider status and bounded refusal text for transport-free conversation invocation. */
function providerCommandError(
  error: OpenAICompatibleProviderError | LogicalModelRoutesExhaustedError
): TurnStartValidationError {
  if (error instanceof LogicalModelRoutesExhaustedError)
    return new TurnStartValidationError(error.code, error.message, error.status);
  return new TurnStartValidationError(
    error.status === 429 ? 'provider_rate_limited' : 'provider_request_failed',
    error.status === 429 ? 'Provider rate limit exceeded.' : 'Provider request failed.',
    error.status
  );
}
