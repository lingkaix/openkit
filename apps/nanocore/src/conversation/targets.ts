import {
  type ConversationTargetCatalog,
  type ConversationTargetUnavailableCode,
  type OperationId,
  RouteUnavailableReasonSchema,
  type StartWaitReason,
} from '@openkit/app-api-schemas';
import { agentNotReadyMessage, computeReadiness } from '../agents/readiness.js';
import { resolveAgentSetup } from '../agents/setup-resolver.js';
import type { CoreServices } from '../composition/core-module.js';
import type { GatewayModule } from '../composition/gateway.js';
import { resolveDefaultAgentId } from '../config/runtime-config.js';
import { projectedWorkspaceSettings } from '../config/workspace-config-lookup.js';
import type { ConversationPlace } from '../history/conversation-turn-operations.js';
import { KNOWLEDGE_MANAGER_AGENT_ID } from '../history/core-run-turns.js';
import { inspectRoleModel } from '../internal-agents/assistant-answer.js';
import { type ResolvedLogicalModel, resolveTranscriptionRoute } from '../llm/logical-models.js';
import { WORKSPACE_ACCESS_DENIED } from '../operation-error.js';
import { STEER_REFUSALS, type TurnExecution } from '../runtime/turn-execution.js';
import { ASSISTANT_ROLE_ID, ASSISTANT_TARGET_REF } from './assistant-reply.js';

type Target = ConversationTargetCatalog['targets'][number];

export const NEW_TASK_TARGET_REF = 'new-task-worker';
export const KNOWLEDGE_MANAGER_TARGET_REF = 'internal-role:knowledge-manager';
/** How the reference of the Coordinator of a Goal begins. The Goal follows. */
const GOAL_COORDINATOR = 'goal-coordinator';
/** How the reference of a Worker of the Workspace begins. Its Agent and profile follow. */
const WORKSPACE_WORKER = 'warm-worker';
/** How the reference of the Worker of a Thread begins. The Thread and the Agent follow. */
const THREAD_WORKER = 'running-worker';

const NO_WORKER = 'This server cannot run a Worker now.';
const RESULT_WAITS =
  'The Worker is done. OpenKit stores its result as soon as the storage takes it.';
/** One home for Core's plain-language start-wait reasons on conversation targets. */
const START_WAIT_MESSAGES: Readonly<Record<StartWaitReason, string>> = {
  agent_work_paused: 'An administrator paused agent work. This Turn starts when the pause ends.',
  no_host_connected: 'No execution Host is connected. This Turn starts when a Host connects.',
  host_places_in_use:
    'All places on the execution Host are in use. This Turn starts when a place is free.',
  earlier_worker_ending:
    'The earlier Worker of this Thread is still ending. This Turn starts when it has ended.',
};
const BUSY_THREAD = 'This Thread is busy. Wait for the end of its Turn.';
const ARCHIVED_THREAD = 'This Thread is archived. Make it active again, or write in another one.';
const THREAD_OF_CORE = 'This Thread shows work of Core. Write in a conversation.';

/** Whether a reference names the Worker of a Thread. Every other Worker target starts a new Task. */
export const isThreadWorker = (targetRef: string): boolean =>
  targetRef.startsWith(`${THREAD_WORKER}:`);

/** Whether a reference names the Coordinator of a Goal. */
export const isGoalCoordinator = (targetRef: string): boolean =>
  targetRef.startsWith(`${GOAL_COORDINATOR}:`);

/** The Agent that the reference of a Worker of the Workspace names, or null for a new Task. */
export function agentOfWorkspaceWorker(targetRef: string): string | null {
  const [kind, agentId] = targetRef.split(':');
  return kind === WORKSPACE_WORKER && agentId ? decodeURIComponent(agentId) : null;
}

/** This target runs nothing, so it cannot receive an instruction while it works. */
const NOT_STEERABLE = {
  activeTurnId: null,
  steerAvailability: 'unavailable',
  steerUnavailableReason: 'steer_no_running_task',
} as const;

interface ConversationTargetsRequest {
  readonly workspaceId: string;
  readonly userId: string;
  readonly place: ConversationPlace | null;
  /** Whether this person may call an operation in this Workspace. */
  readonly may: (operationId: OperationId) => boolean;
}

/**
 * Lists who can receive a message of this person, in one Thread or in a new one.
 *
 * It reads configuration and live supply only. A target that is listed as available can still refuse
 * the message, because its own admission checks again.
 */
export function listConversationTargets(
  services: CoreServices,
  gateway: GatewayModule,
  execution: TurnExecution | undefined,
  request: ConversationTargetsRequest
): ConversationTargetCatalog {
  return buildConversationTargets(services, gateway, execution, request).catalog;
}

/**
 * Evaluates one chosen recipient (and optional explicit model) through the same setup owners as
 * `conversation.targets`, so an allowed model that is momentarily away reports wait while an
 * unpermitted or unknown model stays `model_not_allowed` without disclosing server models.
 */
export function resolveConversationTargetForSubmission(
  services: CoreServices,
  gateway: GatewayModule,
  execution: TurnExecution | undefined,
  request: ConversationTargetsRequest & {
    readonly targetRef: string;
    readonly logicalModelId?: string | null;
  }
): { readonly target: Target | undefined; readonly modelNotAllowed: boolean } {
  const { catalog, modelNotAllowedRefs } = buildConversationTargets(
    services,
    gateway,
    execution,
    request
  );
  const target = catalog.targets.find(({ targetRef }) => targetRef === request.targetRef);
  return {
    target,
    modelNotAllowed: Boolean(target && modelNotAllowedRefs.has(target.targetRef)),
  };
}

function buildConversationTargets(
  services: CoreServices,
  gateway: GatewayModule,
  execution: TurnExecution | undefined,
  request: ConversationTargetsRequest & { readonly logicalModelId?: string | null }
): {
  readonly catalog: ConversationTargetCatalog;
  readonly modelNotAllowedRefs: ReadonlySet<string>;
} {
  const { workspaceId, userId, place, may } = request;
  const requestedLogicalModelId = request.logicalModelId ?? null;
  const threadId = place?.thread.id ?? null;
  const snapshot = services.runtimeConfig.current();
  const workspaceConfig = projectedWorkspaceSettings(snapshot, workspaceId)?.config;
  const userConfig = snapshot.userConfigs.find((entry) => entry.userId === userId)?.config;
  const { providerCredentialConfigured, providerSubscriptionAccountManager } = gateway;
  const modelNotAllowedRefs = new Set<string>();

  const assistant = inspectRoleModel(services, gateway, {
    roleId: ASSISTANT_ROLE_ID,
    userId,
    workspaceId,
    ...(requestedLogicalModelId ? { logicalModelId: requestedLogicalModelId } : {}),
  });
  const sharedThreadAssistant =
    place?.thread.visibility === 'workspace' && !place.assistantAnswered;
  const assistantReason = sharedThreadAssistant
    ? 'Use your private conversation for the Personal Assistant.'
    : assistant.unavailableReason;
  const assistantCode = sharedThreadAssistant ? null : assistant.unavailableCode;
  if (
    requestedLogicalModelId &&
    !sharedThreadAssistant &&
    (assistant.requestedModelNotAllowed ||
      (assistant.unavailableReason === null &&
        !assistant.logicalModels.some(({ id }) => id === requestedLogicalModelId)))
  ) {
    modelNotAllowedRefs.add(ASSISTANT_TARGET_REF);
  }
  const assistantTarget: Target = {
    ...NOT_STEERABLE,
    targetRef: ASSISTANT_TARGET_REF,
    kind: 'assistant',
    label: 'Assistant',
    description: 'OpenKit Core Assistant.',
    ...availability(assistantReason, assistantCode),
    threadId,
    profileId: assistant.profile?.id ?? null,
    logicalModels: assistant.logicalModels.map(modelChoice),
    defaultLogicalModelId: assistant.chosenModelId,
  };

  /** Core stores a message to one of its own roles in this Thread, which takes one Turn at a time. */
  const roleSupply = (
    reason: string | null,
    code: ConversationTargetUnavailableCode | null = null
  ) =>
    place?.activeTurn
      ? ({ availability: 'busy', unavailableReason: BUSY_THREAD, unavailableCode: null } as const)
      : availability(reason, code);
  const knowledgeInspection = may('knowledge.ask')
    ? inspectRoleModel(services, gateway, {
        roleId: KNOWLEDGE_MANAGER_AGENT_ID,
        userId,
        workspaceId,
      })
    : null;
  const knowledgeManager: Target = {
    ...NOT_STEERABLE,
    targetRef: KNOWLEDGE_MANAGER_TARGET_REF,
    kind: 'knowledge-manager',
    label: 'Knowledge Manager',
    description: 'Answers from the Knowledge of this Workspace, in a Thread of its own.',
    ...roleSupply(
      knowledgeInspection ? knowledgeInspection.unavailableReason : WORKSPACE_ACCESS_DENIED.message,
      knowledgeInspection ? knowledgeInspection.unavailableCode : null
    ),
    threadId,
    profileId: null,
    // Its role has one model, which the configuration names. A message does not choose another.
    logicalModels: [],
    defaultLogicalModelId: null,
  };
  const coordinator: Target[] = place?.goal
    ? [
        {
          ...NOT_STEERABLE,
          steerAvailability: 'unsupported',
          steerUnavailableReason: STEER_REFUSALS.unsupported.code,
          targetRef: `${GOAL_COORDINATOR}:${encodeURIComponent(place.goal.goalId)}`,
          kind: 'goal-coordinator',
          label: 'Goal Coordinator',
          description: place.goal.isLinkedConversation
            ? 'Talk with the Goal Coordinator in parallel with ongoing Goal work.'
            : 'Your message becomes the current intent of this Goal. The Coordinator then considers it.',
          ...roleSupply(
            may(place.goal.isLinkedConversation ? 'goal.read' : 'goal.intent.revise')
              ? null
              : WORKSPACE_ACCESS_DENIED.message
          ),
          threadId,
          profileId: null,
          logicalModels: [],
          defaultLogicalModelId: null,
        },
      ]
    : [];

  /** What an Agent offers here, and why it cannot start when it cannot. */
  const workerSupply = (agentId: string | null | undefined, selectedProfileId?: string | null) => {
    const manifest = snapshot.agentManifests.find(({ id }) => id === agentId);
    if (!manifest) return null;
    const {
      setup,
      diagnostics,
      productRefusal,
      unavailableCode,
      requestedModelNotAllowed,
      profileId,
      preferredLogicalModelId,
    } = resolveAgentSetup(manifest, {
      supportedRequiredFeatures: execution?.supportedFeatures ?? [],
      releaseWorkerImage: services.releaseWorkerImage,
      gatewayConfig: snapshot.gatewayConfig,
      modelPresets: snapshot.modelPresets,
      providerRegistry: snapshot.providerRegistry,
      providerCredentialConfigured,
      subscriptionAccounts: providerSubscriptionAccountManager,
      selectedProfileId: selectedProfileId ?? null,
      ...(requestedLogicalModelId ? { requestedLogicalModelId } : {}),
      workspaceId,
      ...(workspaceConfig ? { workspaceConfig } : {}),
      ...(userConfig ? { userConfig } : {}),
    });
    const { status } = computeReadiness(manifest);
    const reason = !execution
      ? NO_WORKER
      : status === 'disabled'
        ? agentNotReadyMessage(manifest.id, status)
        : setup && diagnostics.length === 0
          ? null
          : productRefusal || 'The Worker is not ready.';
    const code =
      !execution || status === 'disabled' || (setup && diagnostics.length === 0)
        ? null
        : unavailableCode;
    const modelNotAllowed = Boolean(
      requestedLogicalModelId &&
        execution &&
        status !== 'disabled' &&
        (requestedModelNotAllowed ||
          (setup &&
            diagnostics.length === 0 &&
            !setup.logicalModels.allowed.some(({ id }) => id === requestedLogicalModelId)))
    );
    return {
      manifest,
      modelNotAllowed,
      facts: {
        ...NOT_STEERABLE,
        ...availability(reason, code),
        threadId: null,
        profileId: setup?.profileId ?? profileId ?? manifest.defaultProfileId ?? null,
        logicalModels: setup?.logicalModels.allowed.map(modelChoice) ?? [],
        defaultLogicalModelId: preferredLogicalModelId,
      },
    };
  };

  const pinned = new Set([
    ...(workspaceConfig?.workspace.agents.map(({ agentId }) => agentId) ?? []),
    ...(workspaceConfig?.workspace.defaultAgentId
      ? [workspaceConfig.workspace.defaultAgentId]
      : []),
  ]);
  const workers = [...pinned].flatMap((agentId): Target[] => {
    const supply = workerSupply(agentId);
    if (!supply) return [];
    const { manifest, facts, modelNotAllowed } = supply;
    const targetRef = `${WORKSPACE_WORKER}:${encodeURIComponent(agentId)}:${encodeURIComponent(facts.profileId ?? '')}`;
    if (modelNotAllowed) modelNotAllowedRefs.add(targetRef);
    return [
      {
        ...facts,
        targetRef,
        kind: 'warm-worker',
        // It starts a new Task, which the whole Workspace can see, as the target New Task does.
        requiresFileHandoffConfirmation: true,
        label: manifest.displayName,
        description: 'Reusable Worker supply configured for this Workspace.',
      },
    ];
  });
  const { workerTurn } = place ?? {};
  const threadWorker = workerSupply(workerTurn?.agentId, workerTurn?.agentProfileId);
  const ownWorker: Target[] =
    place && threadWorker
      ? (() => {
          const targetRef = `${THREAD_WORKER}:${encodeURIComponent(place.thread.id)}:${encodeURIComponent(threadWorker.manifest.id)}`;
          if (threadWorker.modelNotAllowed) modelNotAllowedRefs.add(targetRef);
          return [
            {
              ...threadWorker.facts,
              // The same between messages, so that a person can write the next one while this one runs.
              targetRef,
              kind: 'running-worker',
              label: threadWorker.manifest.displayName,
              description: 'The Worker of this Thread. It goes on with its earlier work.',
              threadId: place.thread.id,
              ...currentWork(place, execution, workspaceId, may('task.steer')),
            },
          ];
        })()
      : [];
  const defaultAgentId = resolveDefaultAgentId(snapshot, workspaceId, userId);
  const noWorkerReason =
    defaultAgentId === null
      ? 'No default Worker is set. Name one as the Workspace default (workspace.defaultAgentId) or the server default (defaults.defaultAgentId in Server settings).'
      : `The default Worker '${defaultAgentId}' is not a known Agent. Check your own Agent choice for this Workspace, the Workspace default (workspace.defaultAgentId) and the server default (defaults.defaultAgentId in Server settings).`;
  const defaultWorkerSupply = workerSupply(defaultAgentId);
  if (defaultWorkerSupply?.modelNotAllowed) modelNotAllowedRefs.add(NEW_TASK_TARGET_REF);
  const newTask: Target = {
    ...NOT_STEERABLE,
    ...availability(noWorkerReason),
    threadId: null,
    profileId: null,
    logicalModels: [],
    defaultLogicalModelId: null,
    ...defaultWorkerSupply?.facts,
    targetRef: NEW_TASK_TARGET_REF,
    kind: 'new-task-worker',
    requiresFileHandoffConfirmation: true,
    label: 'New Task',
    description: 'Create a linked Task execution Thread and start a Worker.',
  };

  const transcription = resolveTranscriptionRoute(
    snapshot.gatewayConfig,
    snapshot.providerRegistry,
    providerSubscriptionAccountManager,
    providerCredentialConfigured
  );
  // Whoever gets a message, the Thread in which the person writes keeps it.
  const closed =
    place && place.thread.entryPath !== 'conversation'
      ? THREAD_OF_CORE
      : place && place.thread.status !== 'active'
        ? ARCHIVED_THREAD
        : null;
  if (closed) modelNotAllowedRefs.clear();
  const targets = [
    assistantTarget,
    knowledgeManager,
    ...coordinator,
    ...ownWorker,
    ...workers,
    newTask,
  ];
  return {
    catalog: {
      workspaceId,
      threadId,
      targets: closed ? targets.map((target) => ({ ...target, ...availability(closed) })) : targets,
      defaultTargetRef:
        assistant.unavailableReason && newTask.availability === 'available'
          ? NEW_TASK_TARGET_REF
          : ASSISTANT_TARGET_REF,
      ...(transcription.configured ? { transcription: transcriptionSupply(transcription) } : {}),
    },
    modelNotAllowedRefs,
  };
}

/**
 * What the Worker of a Thread does now. While the Thread has work it takes no message of its own, but a
 * person may be able to send an instruction into its Turn.
 */
function currentWork(
  { thread, activeTurn, workerTurn }: ConversationPlace,
  execution: TurnExecution | undefined,
  workspaceId: string,
  maySteer: boolean
): Partial<Target> {
  if (!activeTurn) return {};
  const busy = {
    availability: 'busy',
    unavailableReason: 'This Worker works on a Turn. Wait for its end, or send it an instruction.',
    unavailableCode: null,
  } as const;
  const turnId = activeTurn.id;
  const state = execution?.steerability({ workspaceId, threadId: thread.id, turnId });
  // The Assistant works in the Thread, or no Worker has started yet.
  if (turnId !== workerTurn?.id || !state || state === 'unavailable') {
    const startWait = execution?.startWait(turnId) ?? null;
    return {
      ...busy,
      unavailableReason: execution?.endedAt(turnId)
        ? RESULT_WAITS
        : startWait
          ? START_WAIT_MESSAGES[startWait.reason]
          : BUSY_THREAD,
    };
  }
  const reason = !maySteer
    ? 'workspace_access_denied'
    : state === 'available'
      ? null
      : STEER_REFUSALS[state].code;
  return {
    ...busy,
    activeTurnId: turnId,
    steerAvailability: maySteer ? state : 'unavailable',
    steerUnavailableReason: reason,
  };
}

function availability(
  reason: string | null,
  code: ConversationTargetUnavailableCode | null = null
): Pick<Target, 'availability' | 'unavailableReason' | 'unavailableCode'> {
  return {
    availability: reason ? 'unavailable' : 'available',
    unavailableReason: reason,
    unavailableCode: reason ? code : null,
  };
}

/** A logical model without its private routes. */
function modelChoice(model: ResolvedLogicalModel): Target['logicalModels'][number] {
  const { id, displayName, capabilities, reasoningEffortLevels } = model;
  return {
    id,
    label: displayName,
    capabilities: [...capabilities],
    ...(reasoningEffortLevels ? { reasoningEffortLevels: [...reasoningEffortLevels] } : {}),
  };
}

function transcriptionSupply({
  autoFailover,
  routes,
}: Extract<ReturnType<typeof resolveTranscriptionRoute>, { configured: true }>) {
  // Without failover only the first route counts.
  const available = (autoFailover ? routes : routes.slice(0, 1)).some((route) => route.available);
  return {
    available,
    unavailableReason: available
      ? null
      : RouteUnavailableReasonSchema.parse(
          routes[0]?.unavailableReason ?? 'provider_not_dispatchable'
        ),
  };
}
