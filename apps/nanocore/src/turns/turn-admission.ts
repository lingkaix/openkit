import type { WorkerEnvironmentStorageChoice } from '@openkit/app-api-schemas';
import type { ConfigEntityKey } from '@openkit/config-schema';
import type { PolicyDecision } from '@openkit/policy-kernel';
import type { InterruptTurnRequestSchema, SubmitTurnInputRequestSchema } from '@openkit/protocol';
import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import type { z } from 'zod';
import type { AgentManifest } from '../agents/manifest.js';
import { agentNotReadyMessage, computeReadiness, isAgentLaunchable } from '../agents/readiness.js';
import { selectAgent } from '../agents/selector.js';
import {
  type AgentSetupResolverDependencies,
  agentRequiredPlanRights,
  resolveAgentSetup,
} from '../agents/setup-resolver.js';
import { resolveDelegatedBy } from '../auth/audit-attribution.js';
import type { Actor } from '../auth/identity.js';
import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import type { CoreServices } from '../composition/core-module.js';
import { readPinnedTurnConfigOffMain } from '../config/config-turn-continuity.js';
import {
  type CommittedConfigRevisionRef,
  captureCoverageOf,
  createRuntimeConfigManager,
  type RuntimeConfigSnapshot,
  resolveDefaultAgentId,
  selectAdmittedTurnConfigRefs,
} from '../config/runtime-config.js';
import { findWorkspaceConfig } from '../config/workspace-config-lookup.js';
import { goalTaskOperations } from '../goals/goal-task-operations.js';
import { whyGoalTaskEnvelopeRefuses } from '../goals/goal-task-plan.js';
import { assertTaskKnowledgePagesAvailable } from '../goals/index.js';
import {
  type StartCommand,
  startedTurnIdForCommand,
  type TurnMetadata,
  type WorkerTurnFacts,
} from '../history/history-tx.js';
import type { ExpectedAgentConfigPredicate } from '../history/turn-command-operations.js';
import {
  getTurnMetadata,
  type WorkspaceHistoryScope,
  workspaceHistory,
} from '../history/work-history.js';
import type { AssistantTurns } from '../internal-agents/assistant-turn.js';
import { StoreRecordNotFoundError } from '../lib/store-errors.js';
import {
  isResolvedLogicalModelConcreteRoute,
  isResolvedLogicalModelNestedRoute,
  type ResolvedLogicalModel,
} from '../llm/logical-models.js';
import { workspaceAuthority } from '../operation-admission.js';
import { type AdmittedOperationContext, publicOperationActor } from '../operation-contract.js';
import { OperationError, WORKSPACE_ACCESS_DENIED } from '../operation-error.js';
import { authorizeWorkspace, currentWorkspaceAuthority } from '../policy/operation-authorizer.js';
import { assertAgentWorkNotPaused } from '../runtime/agent-work-pause.js';
import {
  type AdmittedTurn,
  TOO_MANY_WAIT,
  type TurnExecution,
  type TurnStart,
} from '../runtime/turn-execution.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import { CORE_CALLER, type StorageCaller } from '../storage/storage-caller.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import { configStorageOperations } from '../storage-operations/config.js';
import {
  admitStartedTurn,
  isTurnInterruptionRecorded,
  recordTurnInterruption,
} from './turn-commands.js';

/** Pins the exact standing configuration revisions admitted for one Turn into `turn_config_refs`. */
export async function pinTurnConfigRefs(
  dataRoot: string,
  workspaceId: string,
  turnId: string,
  refs: readonly {
    readonly key: ConfigEntityKey;
    readonly revisionId: string;
    readonly documentDigest: string;
  }[],
  signal?: AbortSignal
): Promise<number> {
  if (refs.length === 0) return 0;
  const target = await workspaceTarget(dataRoot, workspaceId, { access: 'write', signal });
  const result = await getCoreStorageClient(dataRoot).write(
    target,
    configStorageOperations.ops.recordTurnConfigRefs,
    { workspaceId, turnId, refs: [...refs] },
    { signal }
  );
  return result.value.count;
}

/** What a person can choose for one Worker Turn. */
export type WorkerTurnRequest = Pick<
  z.infer<typeof SubmitTurnInputRequestSchema>,
  'input' | 'agentId' | 'profileId' | 'modelId' | 'reasoningEffort' | 'skillSelections'
> & { readonly workerStorageChoice?: WorkerEnvironmentStorageChoice | undefined };

/** Live objects of other owners that the admission of a Turn asks. */
export interface TurnAdmissionPorts
  extends Pick<
    AgentSetupResolverDependencies,
    'providerCredentialConfigured' | 'subscriptionAccounts'
  > {
  readonly assistantTurns: AssistantTurns;
  /** Absent while this process can run no Worker. A Turn is then refused before it is stored. */
  readonly execution: TurnExecution | undefined;
}

export type TurnAdmission = ReturnType<typeof createTurnAdmission>;

/**
 * Decides whether a person may start a Worker now, and hands an admitted Turn to Execution.
 *
 * All checks run before anything is stored, so a refused request leaves no Turn. What they decide is
 * stored with the Turn. Execution checks again before each effect, because authority can end between.
 */
export function createTurnAdmission(services: CoreServices, ports: TurnAdmissionPorts) {
  const { admission, dataRoot, runtimeConfig } = services;

  function requireExecution(
    explanation = 'This server cannot run a Worker now. Nothing was started.'
  ): TurnExecution {
    if (!ports.execution) throw new OperationError('scheduler_unavailable', explanation, 503);
    return ports.execution;
  }

  /** Whether one more Turn can wait for a Worker on this server. */
  const hasRoom = () => requireExecution().canWait();

  const admittedSnapshots = new WeakMap<WorkerTurnFacts, RuntimeConfigSnapshot>();

  /** Exact snapshot from which `facts` (and its `configRefs`) was selected. */
  const admittedSnapshotOf = (facts: WorkerTurnFacts): RuntimeConfigSnapshot | undefined =>
    admittedSnapshots.get(facts);

  /** What this configuration says about one Worker Turn, without a check. */
  const factsOf = (
    snapshot: RuntimeConfigSnapshot,
    workspaceId: string,
    request: WorkerTurnRequest,
    chosen: Pick<WorkerTurnFacts, 'agentId' | 'logicalModelId' | 'reasoningEffort'>,
    configRefs?: readonly CommittedConfigRevisionRef[]
  ): WorkerTurnFacts => {
    const facts: WorkerTurnFacts = {
      ...chosen,
      text: request.input,
      agentProfileId: request.profileId ?? null,
      configVersion: snapshot.version,
      captureCoverage: captureCoverageOf(snapshot, workspaceId),
      ...(request.skillSelections ? { skillSelections: request.skillSelections } : {}),
      ...(configRefs && configRefs.length > 0 ? { configRefs } : {}),
    };
    admittedSnapshots.set(facts, snapshot);
    return facts;
  };

  /**
   * Checks a request against the current authority, Agents, models and setup.
   *
   * @param command The Workflow Coordinator chooses the Agent of a Task, and only a ready one. A Turn
   * names its Agent or has a configured default.
   * @param needsRoom False when the owner of the work decides itself what a full queue means for it.
   * @returns What the command stores with the Turn.
   */
  function checkWorkerTurn(
    command: StartCommand,
    actor: Actor,
    workspaceId: string,
    request: WorkerTurnRequest,
    needsRoom = true
  ): WorkerTurnFacts {
    const mayLaunch = authorizeWorkspace(admission, actor, workspaceId, {
      mutating: true,
      policyOperation: 'runtime.launch',
    });
    if (!mayLaunch) {
      const { code, message, status } = WORKSPACE_ACCESS_DENIED;
      throw new OperationError(code, message, status);
    }
    if (needsRoom && !hasRoom()) {
      const { code, message, status } = TOO_MANY_WAIT;
      throw new OperationError(code, message, status);
    }
    return checkSetup(command, actor.userId, workspaceId, request);
  }

  /** Checks a request of a person who may start a Worker. */
  function checkSetup(
    command: StartCommand,
    userId: string,
    workspaceId: string,
    request: WorkerTurnRequest
  ): WorkerTurnFacts {
    const { supportedFeatures } = requireExecution();
    const snapshot = runtimeConfig.current();
    assertAgentWorkNotPaused(snapshot.openKitConfig.security?.pauseAgentWork);
    const workspaceConfig = findWorkspaceConfig(snapshot, workspaceId)?.config;
    const userConfig = snapshot.userConfigs.find((user) => user.userId === userId)?.config;
    const setupOf = (manifest: AgentManifest) =>
      resolveAgentSetup(manifest, {
        supportedRequiredFeatures: supportedFeatures,
        releaseWorkerImage: services.releaseWorkerImage,
        gatewayConfig: snapshot.gatewayConfig,
        modelPresets: snapshot.modelPresets,
        providerRegistry: snapshot.providerRegistry,
        providerCredentialConfigured: ports.providerCredentialConfigured,
        subscriptionAccounts: ports.subscriptionAccounts,
        selectedProfileId: request.profileId ?? null,
        requestedLogicalModelId: request.modelId ?? null,
        workspaceId,
        ...(workspaceConfig ? { workspaceConfig } : {}),
        ...(userConfig ? { userConfig } : {}),
      });
    const forTask = command === 'task.start';
    const notReady = (message: string) =>
      new OperationError(forTask ? 'task_mode_not_delegated' : 'agent_not_ready', message, 409);
    const defaultAgentId = resolveDefaultAgentId(snapshot, workspaceId, userId);
    /** The choice of the Workflow Coordinator: the first ready Agent, the default one before others. */
    const pickReady = (): { agent: AgentManifest | undefined; refusal: string | null } => {
      const rank = ({ id }: AgentManifest) => (id === defaultAgentId ? 0 : 1);
      let firstRefusal: string | null = null;
      for (const manifest of [...snapshot.agentManifests].sort(
        (left, right) => rank(left) - rank(right) || (left.id < right.id ? -1 : 1)
      )) {
        if (!isAgentLaunchable(computeReadiness(manifest))) continue;
        const { setup, diagnostics, productRefusal } = setupOf(manifest);
        if (setup !== null && diagnostics.length === 0) return { agent: manifest, refusal: null };
        if (firstRefusal === null && productRefusal !== null) {
          firstRefusal = productRefusal;
        }
      }
      return { agent: undefined, refusal: firstRefusal };
    };
    let agent: AgentManifest | undefined;
    if (forTask) {
      if (request.agentId) {
        agent = snapshot.agentManifests.find(({ id }) => id === request.agentId);
        if (!agent) throw notReady(`Agent not found: ${request.agentId}.`);
      } else {
        const picked = pickReady();
        agent = picked.agent;
        if (!agent) throw notReady(picked.refusal ?? 'No Agent is ready for this Task.');
      }
    } else {
      const selected = selectAgent(
        { defaultAgentId },
        request.agentId ? { agentId: request.agentId } : {},
        snapshot.agentManifests
      );
      if (!('id' in selected))
        throw new OperationError(selected.error.code, selected.error.message, 409);
      agent = selected;
    }
    const readiness = computeReadiness(agent);
    if (!isAgentLaunchable(readiness))
      throw notReady(agentNotReadyMessage(agent.id, readiness.status));

    const { allowedLogicalModelIds } = agent.models;
    const modelDeclaredInGateway =
      request.modelId !== undefined &&
      snapshot.gatewayConfig.logicalModels.some((model) => model.id === request.modelId);
    if (
      request.modelId &&
      modelDeclaredInGateway &&
      allowedLogicalModelIds !== 'all' &&
      !allowedLogicalModelIds.includes(request.modelId)
    )
      throw new OperationError(
        'model_not_supported_by_agent',
        `Agent ${agent.id} does not support model override: ${request.modelId}.`,
        400
      );

    const { setup, diagnostics, productRefusal } = setupOf(agent);
    if (!setup || diagnostics.length > 0)
      throw notReady(productRefusal ?? 'The Worker is not ready.');
    const included = new Set((setup.manifest.skills ?? []).map(({ id }) => id));
    if (request.skillSelections?.some(({ skillId }) => !included.has(skillId)))
      throw new OperationError(
        'invalid_skill_selection',
        'Run Skill selections must name Skills included in the composed Agent setup.',
        409
      );

    const reasoningEffort = request.reasoningEffort ?? setup.manifest.models.reasoningEffort;
    const providerIds = collectResolvedProviderIds(setup.logicalModels.allowed);
    const allowedModelIds = new Set(setup.logicalModels.allowed.map((model) => model.id));
    const usesModelPresets = snapshot.gatewayConfig.logicalModels.some(
      (model) => allowedModelIds.has(model.id) && model.routes === 'preset'
    );
    const catalogProviderKeys = new Set(Object.keys(snapshot.modelCatalog.providers));
    const usesModelCatalog =
      catalogProviderKeys.size > 0 &&
      providerIds.some((providerId) => {
        const profile = snapshot.providerRegistry.get(providerId);
        return (
          catalogProviderKeys.has(providerId) ||
          (profile?.vendor !== undefined && catalogProviderKeys.has(profile.vendor))
        );
      });
    const usesSupplyCatalog =
      (request.skillSelections?.length ?? 0) > 0 ||
      (setup.manifest.skills?.length ?? 0) > 0 ||
      (setup.manifest.mcp?.length ?? 0) > 0;
    const usesWorkspaceDataSources = snapshot.workspaceDataSourceCatalogs.some(
      (entry) => entry.workspaceId === workspaceId && entry.catalog.sources.length > 0
    );
    const configRefs = selectAdmittedTurnConfigRefs(snapshot, {
      workspaceId,
      userId,
      agentId: agent.id,
      providerIds,
      usesModelPresets,
      usesModelCatalog,
      usesSupplyCatalog,
      usesWorkspaceDataSources,
    });
    return factsOf(
      snapshot,
      workspaceId,
      request,
      {
        agentId: agent.id,
        logicalModelId: setup.logicalModels.preferredLogicalModelId,
        ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
      },
      configRefs
    );
  }

  /** Reconstructs the pinned snapshot stored in `turn_config_refs` for a replayed pending Turn. */
  async function resolvePinnedConfigSnapshotForBegin(
    workspaceId: string,
    turnId: string,
    responsibleUserId: string
  ): Promise<RuntimeConfigSnapshot> {
    const pinnedResolution = await readPinnedTurnConfigOffMain({
      dataRoot,
      workspaceId,
      turnId,
    });
    if (pinnedResolution.kind === 'blocked') {
      throw new OperationError(pinnedResolution.code, pinnedResolution.message, 409);
    }
    const liveSnapshot = runtimeConfig.current();
    if (pinnedResolution.kind === 'unpinned') {
      if (runtimeConfig.hasActiveS2Config()) {
        throw new OperationError(
          'turn_config_ref_missing',
          'Turn has no stored configuration references on a current-format Data Root and cannot substitute live settings.',
          409
        );
      }
      return liveSnapshot;
    }
    const overlayManager = createRuntimeConfigManager({
      dataRoot,
      initialSnapshot: liveSnapshot,
      s2ConfigActive: true,
    });
    const hasPinnedDataSources = pinnedResolution.refs.some(
      (ref) =>
        ref.key.scopeKind === 'workspace' &&
        ref.key.ownerId === workspaceId &&
        ref.key.kind === 'workspace.data-sources' &&
        ref.key.instanceId === 'default'
    );
    const hasPinnedUserPreferences = pinnedResolution.refs.some(
      (ref) =>
        ref.key.scopeKind === 'user' &&
        ref.key.ownerId === responsibleUserId &&
        ref.key.kind === 'user.preferences' &&
        ref.key.instanceId === 'default'
    );
    try {
      if (!hasPinnedDataSources) {
        overlayManager.publishCommittedConfigRevision(
          {
            scopeKind: 'workspace',
            ownerId: workspaceId,
            kind: 'workspace.data-sources',
            instanceId: 'default',
          },
          null,
          true
        );
      }
      if (!hasPinnedUserPreferences) {
        overlayManager.publishCommittedConfigRevision(
          {
            scopeKind: 'user',
            ownerId: responsibleUserId,
            kind: 'user.preferences',
            instanceId: 'default',
          },
          null,
          true
        );
      }
      pinnedResolution.applyTo(overlayManager);
    } catch (cause) {
      throw new OperationError(
        'turn_config_ref_unreadable',
        'Pinned configuration revisions could not be projected safely for this Turn.',
        409,
        { cause }
      );
    }
    return overlayManager.current();
  }

  /**
   * Hands a stored Turn to Execution. Without that claim no Worker runs, so a failure here fails the
   * command. The Turn stays queued: a repeat of the command hands it over, and a person can stop it.
   */
  async function begin(
    turn: AdmittedTurn,
    actor: Actor,
    {
      requestId,
      modelId,
      workerStorageChoice,
      mayWaitAlways,
      admittedConfigSnapshot,
      resolvePinnedOnReplay,
    }: Pick<TurnStart, 'requestId' | 'mayWaitAlways' | 'admittedConfigSnapshot'> &
      Pick<WorkerTurnRequest, 'modelId' | 'workerStorageChoice'> & {
        readonly resolvePinnedOnReplay?: boolean | undefined;
      }
  ): Promise<void> {
    try {
      const resolvedAdmittedSnapshot =
        admittedConfigSnapshot ??
        (resolvePinnedOnReplay
          ? await resolvePinnedConfigSnapshotForBegin(turn.workspaceId, turn.turnId, actor.userId)
          : undefined);
      await requireExecution().begin(turn, {
        requestId,
        modelId: modelId ?? null,
        storageChoice: workerStorageChoice ?? null,
        ...credentialOf(actor),
        mayWaitAlways,
        ...(resolvedAdmittedSnapshot ? { admittedConfigSnapshot: resolvedAdmittedSnapshot } : {}),
      });
    } catch (error) {
      logRedactedErrorCause('turn_not_handed_over', error);
      throw error;
    }
  }

  /**
   * Asks Execution to stop a Turn that nobody waits for any more. Execution also holds a place in its
   * queue for a Turn that has ended before it started.
   */
  function stopWorker(turn: AdmittedTurn): void {
    ports.execution
      ?.stop(turn)
      .catch((error: unknown) => logRedactedErrorCause('turn_not_stopped', error));
  }

  /**
   * Refuses a human continuation on a Goal Task Thread when the caller is not the Goal's
   * responsible person, the Card or Task has ended, or the current delegation no longer grants
   * the chosen Agent, its setup rights, or the Task's declared resources.
   */
  async function checkGoalTaskContinuation(
    actor: Actor,
    workspaceId: string,
    threadId: string,
    agentId: string,
    caller: StorageCaller
  ): Promise<void> {
    const task = await getCoreStorageClient(dataRoot).read(
      await workspaceTarget(dataRoot, workspaceId, { access: 'read' }),
      goalTaskOperations.ops.scope,
      { workspaceId, threadId, turnId: null, caller: CORE_CALLER, visibilityCaller: caller }
    );
    if (!task) return;
    const humanKernel = await withWorkerWorkspaceMembership(
      admission,
      workspaceAuthority(admission, actor, workspaceId),
      () => {
        let kernel: PolicyDecision | undefined;
        currentWorkspaceAuthority(
          admission,
          workspaceId,
          { kind: 'user', id: actor.userId },
          'turn.run',
          true,
          actor,
          {
            onEvaluation: ({ decision }) => {
              kernel = decision;
            },
          }
        );
        if (!kernel) {
          const { code, message, status } = WORKSPACE_ACCESS_DENIED;
          throw new OperationError(code, message, status);
        }
        return kernel;
      }
    );
    const refusal = whyGoalTaskEnvelopeRefuses(task, {
      workspaceId,
      agentId,
      responsibleUserId: actor.userId,
      humanKernel,
      requiredRights: agentRequiredPlanRights(runtimeConfig.current(), workspaceId, agentId),
      isGiven: false,
    });
    if (refusal) throw new OperationError(refusal.code, refusal.message, refusal.status);
    await assertTaskKnowledgePagesAvailable(dataRoot, { workspaceId, threadId }, caller);
  }

  return {
    hasRoom,
    admittedSnapshotOf,
    checkWorkerTurn,
    checkGoalTaskContinuation,
    checkSetup,
    begin,
    stopWorker,

    /** Starts a Worker in a Thread that exists, and answers before it has finished. */
    start: async (
      command: StartCommand,
      {
        workspaceId,
        threadId,
        requestId,
        ...request
      }: WorkerTurnRequest &
        Pick<
          z.infer<typeof SubmitTurnInputRequestSchema>,
          'workspaceId' | 'threadId' | 'requestId'
        >,
      context: AdmittedOperationContext
    ): Promise<TurnMetadata> => {
      const actor = publicOperationActor(context);
      const history = historyOf(dataRoot, workspaceId, context);
      const { input: _text, ...choices } = request;
      const identity = { actor: context.actorRef, owner: history.owner, threadId, requestId };
      // A repeat gets the first result, also when the same request would be refused by now.
      const earlier = await findTurn(history, startedTurnIdForCommand(command, identity));
      const facts = earlier?.agentId
        ? factsOf(runtimeConfig.current(), workspaceId, request, { agentId: earlier.agentId })
        : checkWorkerTurn(command, actor, workspaceId, request);
      if (!earlier) {
        await checkGoalTaskContinuation(
          actor,
          workspaceId,
          threadId,
          facts.agentId,
          history.caller
        );
        resolveDelegatedBy({
          kind: 'handover',
          actor: { kind: 'agent', id: facts.agentId, responsibleUserId: actor.userId },
          previousActor: context.actorRef,
          previousDelegatedBy: context.delegatedBy,
        });
      }
      const { turn, replayed } = await admitStartedTurn(history, command, {
        requestId,
        threadId,
        actor: context.actorRef,
        ...(context.delegatedBy === undefined ? {} : { delegatedBy: context.delegatedBy }),
        authentication: context.authentication ?? null,
        ingress: context.ingress,
        choices,
        facts,
      });
      // Reading a prior result is harmless. Handing a pending Turn to Execution still needs authority.
      if (replayed && turn.status === 'pending') {
        await checkGoalTaskContinuation(
          actor,
          workspaceId,
          threadId,
          facts.agentId,
          history.caller
        );
      }
      if (!replayed || turn.status === 'pending')
        await begin({ workspaceId, threadId, turnId: turn.id }, actor, {
          ...request,
          modelId: turn.logicalModelId ?? request.modelId,
          requestId,
          admittedConfigSnapshot: replayed ? undefined : admittedSnapshotOf(facts),
          resolvePinnedOnReplay: replayed,
        });
      return turn;
    },

    /**
     * Stops a Turn. A Turn that Core runs has ended when this answers. The answer for a Worker can
     * still say `running`: it ends when the Worker has stopped.
     */
    interrupt: async (
      { workspaceId, threadId, turnId, requestId }: z.infer<typeof InterruptTurnRequestSchema>,
      context: AdmittedOperationContext,
      options?: { readonly expectedAgentConfig?: ExpectedAgentConfigPredicate | undefined }
    ): Promise<void> => {
      const history = historyOf(dataRoot, workspaceId, context);
      const command = {
        requestId,
        threadId,
        turnId,
        actor: context.actorRef,
        ...(context.delegatedBy === undefined ? {} : { delegatedBy: context.delegatedBy }),
        authentication: context.authentication ?? null,
        ...(options?.expectedAgentConfig
          ? { expectedAgentConfig: options.expectedAgentConfig }
          : {}),
      };
      if (await isTurnInterruptionRecorded(history, command)) return;
      const found = await findTurn(history, turnId);
      // A request to stop is accepted only when something here can carry it out. A queued Turn needs
      // nobody: it ends with the request.
      if (found?.status === 'running' && !ports.assistantTurns.runs(turnId))
        requireExecution('Nothing on this server can stop the Turn now. It was not changed.');
      const { replayed } = await recordTurnInterruption(history, command);
      if (replayed || (await ports.assistantTurns.interrupt(turnId))) return;
      stopWorker({ workspaceId, threadId, turnId });
    },
  };
}

export function collectResolvedProviderIds(
  models: readonly ResolvedLogicalModel[]
): readonly string[] {
  const providers = new Set<string>();
  const visited = new Set<string>();
  const walk = (model: ResolvedLogicalModel): void => {
    if (visited.has(model.id)) return;
    visited.add(model.id);
    for (const route of model.routes) {
      if (isResolvedLogicalModelConcreteRoute(route)) {
        providers.add(route.providerProfileId);
      } else if (isResolvedLogicalModelNestedRoute(route)) {
        walk(route.target);
      }
    }
  };
  for (const model of models) walk(model);
  return [...providers].sort();
}

/** The credential that a request used, by its id. Its secret never leaves authentication. */
function credentialOf(actor: Actor): Pick<TurnStart, 'credential' | 'serverAdminTokenId'> {
  const { kind, tokenId, tokenScope, sessionId, adminTokenId } = actor;
  if (kind === 'token')
    return {
      credential: tokenId ? { kind, id: tokenId } : null,
      serverAdminTokenId: tokenScope === 'server-admin' ? (tokenId ?? null) : null,
    };
  return {
    credential: kind === 'session' && sessionId ? { kind, id: sessionId } : null,
    serverAdminTokenId: kind === 'session' ? (adminTokenId ?? null) : null,
  };
}

const historyOf = (
  dataRoot: string,
  workspaceId: string,
  context: AdmittedOperationContext
): WorkspaceHistoryScope => ({
  ...workspaceHistory(dataRoot, workspaceId, context.caller),
  signal: context.signal,
});

async function findTurn(
  history: WorkspaceHistoryScope,
  turnId: string
): Promise<TurnMetadata | null> {
  try {
    return await getTurnMetadata(history, turnId);
  } catch (error) {
    if (error instanceof StoreRecordNotFoundError) return null;
    throw error;
  }
}
