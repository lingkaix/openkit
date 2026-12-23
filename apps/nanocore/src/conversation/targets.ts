import {
  type ConversationTargetCatalog,
  RouteUnavailableReasonSchema,
} from '@openkit/app-api-schemas';
import { agentNotReadyMessage, computeReadiness } from '../agents/readiness.js';
import { resolveAgentSetup } from '../agents/setup-resolver.js';
import type { CoreServices } from '../composition/core-module.js';
import type { GatewayModule } from '../composition/gateway.js';
import { resolveDefaultAgentId } from '../config/runtime-config.js';
import { findWorkspaceConfig } from '../config/workspace-config-lookup.js';
import { selectRoleModel } from '../internal-agents/assistant-answer.js';
import { type ResolvedLogicalModel, resolveTranscriptionRoute } from '../llm/logical-models.js';
import { OperationError } from '../operation-error.js';
import type { ConversationPlace } from '../runtime/conversation-turn-operations.js';
import { STEER_REFUSALS, type TurnExecution } from '../runtime/turn-execution.js';
import { ASSISTANT_ROLE_ID, ASSISTANT_TARGET_REF } from './assistant-reply.js';

type Target = ConversationTargetCatalog['targets'][number];

export const NEW_TASK_TARGET_REF = 'new-task-worker';

const NO_MODEL = 'No admitted logical model is configured.';
const NO_WORKER = 'This server cannot run a Worker now.';

/** This target runs nothing, so it cannot receive an instruction while it works. */
const NOT_STEERABLE = {
  activeTurnId: null,
  steerAvailability: 'unavailable',
  steerUnavailableReason: 'steer_no_running_task',
} as const;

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
  request: {
    readonly workspaceId: string;
    readonly userId: string;
    readonly place: ConversationPlace | null;
    /** Whether this person may send an instruction into a running Turn. */
    readonly maySteer: boolean;
  }
): ConversationTargetCatalog {
  const { workspaceId, userId, place } = request;
  const threadId = place?.thread.id ?? null;
  const snapshot = services.runtimeConfig.current();
  const workspaceConfig = findWorkspaceConfig(snapshot, workspaceId)?.config;
  const userConfig = snapshot.userConfigs.find((entry) => entry.userId === userId)?.config;
  const { providerCredentialConfigured, providerSubscriptionAccountManager } = gateway;

  const assistant = selectRoleModel(services, gateway, {
    roleId: ASSISTANT_ROLE_ID,
    userId,
    workspaceId,
  });
  const assistantReason =
    place?.thread.visibility === 'workspace' && !place.assistantAnswered
      ? 'Use your private conversation for the Personal Assistant.'
      : assistant
        ? null
        : NO_MODEL;
  const assistantTarget: Target = {
    ...NOT_STEERABLE,
    targetRef: ASSISTANT_TARGET_REF,
    kind: 'assistant',
    label: 'Assistant',
    description: 'OpenKit Core Assistant.',
    ...availability(assistantReason),
    threadId,
    profileId: assistant?.profile?.id ?? null,
    logicalModels: assistant?.logicalModels.map(modelChoice) ?? [],
    defaultLogicalModelId: assistant?.logicalModel.id ?? null,
  };

  /** What an Agent offers here, and why it cannot start when it cannot. */
  const workerSupply = (agentId: string | null | undefined) => {
    const manifest = snapshot.agentManifests.find(({ id }) => id === agentId);
    if (!manifest) return null;
    const { setup, diagnostics } = resolveAgentSetup(manifest, {
      supportedRequiredFeatures: execution?.supportedFeatures ?? [],
      gatewayConfig: snapshot.gatewayConfig,
      providerRegistry: snapshot.providerRegistry,
      providerCredentialConfigured,
      subscriptionAccounts: providerSubscriptionAccountManager,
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
          : diagnostics.map(({ message }) => message).join(' ') || 'The Worker is not ready.';
    return {
      manifest,
      facts: {
        ...NOT_STEERABLE,
        ...availability(reason),
        threadId: null,
        profileId: setup?.profileId ?? manifest.defaultProfileId ?? null,
        logicalModels: setup?.logicalModels.allowed.map(modelChoice) ?? [],
        defaultLogicalModelId: setup?.logicalModels.preferredLogicalModelId ?? null,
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
    const { manifest, facts } = supply;
    return [
      {
        ...facts,
        targetRef: `warm-worker:${encodeURIComponent(agentId)}:${encodeURIComponent(facts.profileId ?? '')}`,
        kind: 'warm-worker',
        label: manifest.displayName,
        description: 'Reusable Worker supply configured for this Workspace.',
      },
    ];
  });
  const running = place && runningWorker(place, execution, request);
  const newTask: Target = {
    ...NOT_STEERABLE,
    ...availability('No default Worker is ready.'),
    threadId: null,
    profileId: null,
    logicalModels: [],
    defaultLogicalModelId: null,
    ...workerSupply(resolveDefaultAgentId(snapshot, workspaceId, userId))?.facts,
    targetRef: NEW_TASK_TARGET_REF,
    kind: 'new-task-worker',
    requiresFileHandoffConfirmation: true,
    label: 'New Task',
    description: 'Create a linked Task execution Thread and start a Worker.',
  };

  if (!assistant && newTask.availability !== 'available')
    throw new OperationError(
      'conversation_target_not_configured',
      'No default Assistant or Worker is configured for this Workspace.',
      409
    );
  const transcription = resolveTranscriptionRoute(
    snapshot.gatewayConfig,
    snapshot.providerRegistry,
    providerSubscriptionAccountManager,
    providerCredentialConfigured
  );
  return {
    workspaceId,
    threadId,
    targets: [
      assistantTarget,
      ...(running
        ? [
            {
              ...running,
              label:
                snapshot.agentManifests.find(({ id }) => id === place?.activeTurn?.agentId)
                  ?.displayName ?? 'Worker',
            },
          ]
        : []),
      ...workers,
      newTask,
    ],
    defaultTargetRef: assistant ? ASSISTANT_TARGET_REF : NEW_TASK_TARGET_REF,
    ...(transcription.configured ? { transcription: transcriptionSupply(transcription) } : {}),
  };
}

/**
 * The Worker that runs in this Thread now. It takes no message of its own while it works, but a person
 * may be able to send an instruction into its Turn.
 */
function runningWorker(
  { thread, activeTurn }: ConversationPlace,
  execution: TurnExecution | undefined,
  { workspaceId, maySteer }: { readonly workspaceId: string; readonly maySteer: boolean }
): Omit<Target, 'label'> | null {
  if (!execution || activeTurn?.status !== 'running' || !activeTurn.agentId) return null;
  const turnId = activeTurn.id;
  const state = execution.steerability({ workspaceId, threadId: thread.id, turnId });
  // Core itself runs the Turns of its Assistants.
  if (state === 'unavailable') return null;
  const reason = !maySteer
    ? 'workspace_access_denied'
    : state === 'available'
      ? null
      : STEER_REFUSALS[state].code;
  return {
    targetRef: `running-worker:${thread.id}:${turnId}`,
    kind: 'running-worker',
    description: 'The Worker that runs in this Thread now.',
    availability: 'busy',
    unavailableReason: 'This Worker works on a Turn. Wait for its end, or send it an instruction.',
    threadId: thread.id,
    profileId: activeTurn.agentProfileId ?? null,
    activeTurnId: turnId,
    steerAvailability: maySteer ? state : 'unavailable',
    steerUnavailableReason: reason,
    logicalModels: [],
    defaultLogicalModelId: null,
  };
}

function availability(reason: string | null): Pick<Target, 'availability' | 'unavailableReason'> {
  return { availability: reason ? 'unavailable' : 'available', unavailableReason: reason };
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
