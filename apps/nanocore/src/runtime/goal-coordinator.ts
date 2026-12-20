import { randomUUID } from 'node:crypto';
import {
  GOAL_OPERATION_DEFINITIONS,
  GoalTaskPolicyWriteInputSchema,
  GoalTaskPolicyWriteOutputSchema,
  type JsonOperationId,
  OPERATION_DEFINITIONS,
  operationModelInput,
} from '@openkit/app-api-schemas';
import {
  allocateEntityId,
  isSealedTurnTerminal,
  readRetainedV1,
  workspaceIdForOwner,
} from '@openkit/protocol';
import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import { z } from 'zod';
import type { Actor } from '../auth/identity.js';
import {
  authorizeWorkspace,
  isCurrentDeploymentAdministrator,
} from '../auth/operation-authorizer.js';
import { isThreadIdVisible } from '../auth/thread-visibility.js';
import type { RuntimeConfigSnapshot } from '../config/runtime-config.js';
import { findWorkspaceConfig } from '../config/workspace-config-lookup.js';
import { assembleBuiltInSystemPrompt } from '../internal-agents/builtin-prompts.js';
import { createInternalAgentGatewayProvider } from '../internal-agents/gateway-provider.js';
import {
  type AgentTool,
  InternalAgentProviderError,
  runInternalAgentLoop,
} from '../internal-agents/internal-agent-loop.js';
import { createInternalContextEvidenceSession } from '../internal-agents/internal-context-evidence.js';
import { resolveInternalRoleProfile } from '../internal-agents/profile-resolver.js';
import { redactInternalAgentText } from '../internal-agents/redaction.js';
import {
  internalContextFailure,
  prepareInternalAgentContext,
} from '../internal-agents/rolling-context.js';
import type { FsStore } from '../lib/store.js';
import { resolveLogicalModelSupply } from '../llm/logical-models.js';
import { withTurnModelCapture } from '../llm/model-capture.js';
import type { LLMGatewayProviderDispatcher } from '../llm/provider-dispatcher.js';
import type { ProviderSubscriptionAccountManager } from '../llm/provider-subscription-accounts.js';
import {
  createOperationInvocation,
  type OperationInvocationDependencies,
} from '../operation-composition.js';
import { OperationError, projectOperationError } from '../operation-error.js';
import type { RegistryGatewayProviderResolver } from '../providers/llm-config.js';
import type { ProviderCredentialConfigured } from '../providers/registry.js';
import { assertAgentWorkNotPaused } from '../security/agent-work-pause.js';
import {
  ControlStoreWorkerShutdownError,
  getControlStoreWorkerClient,
} from '../storage/control-store-worker-client.js';
import type { CoreDb, WorkspaceDb } from '../storage/db.js';
import { registerTaskTerminalWake } from '../storage/task-terminal-wake.js';
import { listWorkspaceTaskStops } from '../storage/workspace-task-native.js';
import { listSchedulerExecutionAttemptsForTurn } from './execution-attempt-records.js';
import {
  type GoalOwnerServices,
  goalActor,
  readGoalView,
  recordGoalConsideredRevision,
  requireCoordinatorGoal,
} from './goal-owner.js';
import { StoredGoalV1Schema } from './goal-retained-v1.js';

/** Marker admission uses only ordinary Threads and Turns; no queue, timer or run record exists. */
export async function considerGoal(
  store: FsStore,
  db: WorkspaceDb,
  goalId: string,
  mayAdmit: (actor: Actor) => boolean = () => true
): Promise<Awaited<ReturnType<FsStore['createTurn']>> | null> {
  const goal = readGoalView(store, db, goalId).goal;
  if (
    !goal ||
    goal.disposition ||
    goal.stopping ||
    goal.changeRevision <= goal.consideredRevision ||
    store
      .listThreadTurns(goal.workspaceId, goal.threadId)
      .some((turn) => !isSealedTurnTerminal(turn.status))
  )
    return null;
  const actor: Actor = goalActor(goal);
  if (!mayAdmit(actor)) return null;
  // Ordinary admission owns its Pending Request freeze; do not hold a second SQL writer around it.
  let turn: Awaited<ReturnType<FsStore['createTurn']>>;
  try {
    turn = await store.createTurn(
      goal.workspaceId,
      goal.threadId,
      'Consider current Goal records',
      { kind: 'user', id: actor.userId },
      undefined,
      {
        turnId: allocateEntityId('tu'),
        executorKind: 'coordinator',
        agentId: 'goal-coordinator',
        agentAdmission: { threadId: goal.threadId, scopeKind: 'goal', scopeRef: goal.goalId },
      }
    );
  } catch (error) {
    if (
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      (error as { readonly code?: unknown }).code === 'thread_busy'
    )
      return null;
    throw error;
  }
  await recordGoalConsideredRevision(db, goal, turn.id);
  return turn;
}
/** Existing Gateway and Task owners supplied by application assembly. */
export interface GoalCoordinatorOptions {
  readonly store: FsStore;
  readonly coreDb: CoreDb | undefined;
  readonly openWorkspace: (workspaceId: string) => WorkspaceDb;
  readonly runtimeConfig: () => RuntimeConfigSnapshot;
  readonly llmGatewayDispatcher: Pick<LLMGatewayProviderDispatcher, 'createResponses'>;
  readonly resolveGatewayProvider: RegistryGatewayProviderResolver;
  readonly providerSubscriptionAccountManager?: ProviderSubscriptionAccountManager;
  readonly providerCredentialConfigured?: ProviderCredentialConfigured;
  readonly taskTool: (goalId: string, turnId: string) => AgentTool;
  readonly services: () => GoalOwnerServices;
  /** Existing bounded KM service; Goal Tools retain the responsible actor and shared audience. */
  readonly knowledgeAgent?: OperationInvocationDependencies['knowledgeAgent'];
  /** Existing Vault effect and Policy owners; missing dependencies refuse use. */
  readonly turnExecutor?: OperationInvocationDependencies['turnExecutor'];
  readonly policyInterception?: OperationInvocationDependencies['policyInterception'];
  readonly goalTaskPolicy?: OperationInvocationDependencies['goalTaskPolicy'];
  /** Reuses ordinary Task setup and live readiness, without a reusable conversation pin. */
  readonly workerCandidates: (
    workspaceId: string,
    userId: string
  ) => readonly GoalWorkerCandidate[];
}
/** Bounded product discovery fields; native commands and authored diagnostics are excluded. */
export interface GoalWorkerCandidate {
  /** Exact current Agent identity; never inferred from its label. */
  readonly agentId: string;
  /** Closed runtime label admitted by the Workflow Coordinator owner. */
  readonly runtime: 'codex' | 'opencode';
  /** Current ordinary Task setup result; discovery grants no admission. */
  readonly readiness: 'ready' | 'blocked' | 'unknown';
  /** Bounded safe explanations without authored configuration or native diagnostics. */
  readonly reasons: readonly string[];
}
/** Exact role supply only; contracts and handlers remain in the unified operation owners. */
const COORDINATOR_VAULT_OPERATIONS = [
  'vault.injection-plan-list',
  'vault.injection-receipt-list',
  'vault.binding-deliver',
  'vault.binding-replace',
  'vault.binding-revoke',
] as const satisfies readonly JsonOperationId[];

/** Table-derived Goal Tools and linked Task reads bind authority to the admitted Coordinator Turn. */
export function createGoalTools(input: {
  readonly store: FsStore;
  readonly db: WorkspaceDb;
  readonly actor: Actor;
  readonly goalId: string;
  readonly turnId: string;
  readonly services: GoalOwnerServices;
  readonly invoke: ReturnType<typeof createOperationInvocation>;
  readonly workerCandidates?: GoalCoordinatorOptions['workerCandidates'];
}): AgentTool[] {
  const goal = readGoalView(input.store, input.db, input.goalId).goal!;
  const goalTools: AgentTool[] = [
    ...Object.entries(GOAL_OPERATION_DEFINITIONS),
    ...COORDINATOR_VAULT_OPERATIONS.map((id) => [id, OPERATION_DEFINITIONS[id]] as const),
  ]
    .filter(([, definition]) =>
      (definition.credentials as readonly string[]).includes('coordinator')
    )
    .map(([key, definition]) => {
      const { $schema: _schema, ...schema } = z.toJSONSchema(
        z
          .object(
            Object.fromEntries(
              Object.entries(definition.inputSchema.shape).filter(
                ([key]) => !['workspaceId', 'threadId', 'goalId', 'requestId'].includes(key)
              )
            ) as Record<string, z.ZodType>
          )
          .strict()
      ) as Record<string, unknown>;
      return {
        name: key,
        description: definition.description,
        inputSchema: schema,
        execute: async (args) => {
          try {
            const result = await input.invoke(key as JsonOperationId, args, {
              kind: 'coordinator',
              actor: input.actor,
              workspaceId: goal.workspaceId,
              threadId: goal.threadId,
              goalId: goal.goalId,
              turnId: input.turnId,
              requestId: randomUUID(),
            });
            const domainServices = input.services.goalDomain;
            const value =
              key === 'goal.read'
                ? {
                    ...result,
                    policyAdministration: domainServices
                      ? {
                          policyRevision: domainServices.currentRevision(),
                          domain: domainServices.forActor(input.actor, input.db).read({
                            workspaceId: goal.workspaceId,
                            goalId: goal.goalId,
                          }),
                        }
                      : null,
                  }
                : result;
            return { content: [{ type: 'text' as const, text: JSON.stringify(value) }] };
          } catch (error) {
            try {
              logRedactedErrorCause('replaced_error', error);
            } catch {
              // A cause log cannot replace the fixed result.
            }
            return {
              content: [
                {
                  type: 'text' as const,
                  text: JSON.stringify(
                    projectOperationError(error) ?? {
                      code: 'internal_error',
                      message: 'Goal operation failed.',
                    }
                  ),
                },
              ],
              isError: true,
            };
          }
        },
      };
    });
  // This fixed read set uses the responsible actor's existing credentials, just like the internal administration read projection.
  const evidenceTools: AgentTool[] = (
    ['thread.items', 'artifact.read', 'turn.read', 'evidence.runtime-list'] as const
  ).map((id) => {
    const definition = OPERATION_DEFINITIONS[id];
    const modelInput = operationModelInput(definition.inputSchema, ['workspaceId']);
    const { $schema: _schema, ...schema } = z.toJSONSchema(modelInput);
    return {
      name: id,
      description: `${definition.description} Only this Goal's linked Task Threads and their referenced Artifacts are available.`,
      inputSchema: schema,
      execute: async (value) => {
        try {
          const parsed = modelInput.safeParse(value);
          if (!parsed.success)
            throw new OperationError('invalid_request', 'Invalid operation input.', 400);
          // Re-read links under current Goal authority rather than treating Tool presence as a cached grant.
          const current = await input.invoke(
            'goal.read',
            {},
            {
              kind: 'coordinator',
              actor: input.actor,
              workspaceId: goal.workspaceId,
              threadId: goal.threadId,
              goalId: goal.goalId,
              turnId: input.turnId,
              requestId: randomUUID(),
            }
          );
          if (!current.goal) throw new OperationError('not_found', 'Goal not found.', 404);
          const actor = goalActor(current.goal);
          const entry = { kind: 'public' as const, actor, delivery: 'model' as const };
          const workspaceId = current.goal.workspaceId;
          const administratorEligible = isCurrentDeploymentAdministrator(
            input.services.coreDb!,
            actor
          );
          const linkedThreads = new Set(
            current.tasks
              .filter((task) =>
                isThreadIdVisible(
                  input.store,
                  workspaceId,
                  task.threadId,
                  actor.userId,
                  administratorEligible
                )
              )
              .map((task) => task.threadId)
          );
          const args = { ...parsed.data, workspaceId } as Record<string, unknown>;
          if ('threadId' in args && !linkedThreads.has(String(args.threadId)))
            throw new OperationError('not_found', 'Thread not found.', 404);
          if (id === 'artifact.read') {
            let referenced = false;
            for (const threadId of linkedThreads) {
              const history = await input.invoke('thread.items', { workspaceId, threadId }, entry);
              if (
                history.items.some(
                  (item) =>
                    item.type === 'artifact-reference' && item.artifactId === args.artifactId
                )
              ) {
                referenced = true;
                break;
              }
            }
            if (!referenced) throw new OperationError('not_found', 'Artifact not found.', 404);
          }
          let output: unknown;
          if (id === 'artifact.read') {
            const artifact = await input.invoke(id, args, entry);
            // Native origin authorization permits personal reads; shared Goal input also requires a shared origin audience.
            if (
              artifact.origin.kind !== 'imported' &&
              input.store.getThread(workspaceId, artifact.origin.threadId).visibility !==
                'workspace'
            )
              throw new OperationError('not_found', 'Artifact not found.', 404);
            output = artifact;
          } else if (id === 'evidence.runtime-list') {
            // The Workspace evidence owner retains refused attempts even when no Turn was admitted.
            const result = await input.invoke(id, args, entry);
            output = {
              ...result,
              runtimeEvidence: result.runtimeEvidence.filter(
                (row) =>
                  row.workspaceId === workspaceId &&
                  row.threadId !== null &&
                  linkedThreads.has(row.threadId)
              ),
            };
          } else {
            output = await input.invoke(id, args, entry);
          }
          return { content: [{ type: 'text' as const, text: JSON.stringify(output) }] };
        } catch (error) {
          try {
            logRedactedErrorCause('replaced_error', error);
          } catch {
            // A cause log cannot replace the fixed result.
          }
          return {
            content: [
              {
                type: 'text' as const,
                text: JSON.stringify(
                  projectOperationError(error) ?? {
                    code: 'internal_error',
                    message: 'Task evidence is unavailable.',
                    status: 500,
                  }
                ),
              },
            ],
            isError: true,
          };
        }
      },
    };
  });
  const { $schema: _discoverySchema, ...discoveryInput } = z.toJSONSchema(
    operationModelInput(OPERATION_DEFINITIONS['agent.list'].inputSchema, [])
  );
  const discovery: AgentTool = {
    name: 'agent.list',
    description:
      'Discover current Worker candidates for this Goal Workspace. Discovery starts no work; Task admission rechecks the exact selection.',
    inputSchema: discoveryInput,
    execute: async (value) => {
      try {
        if (!OPERATION_DEFINITIONS['agent.list'].inputSchema.safeParse(value).success)
          throw new OperationError(
            'invalid_request',
            'Worker discovery accepts only an empty object.',
            400
          );
        const candidates = await input.invoke('agent.list', value, {
          kind: 'coordinator',
          actor: input.actor,
          workspaceId: goal.workspaceId,
          threadId: goal.threadId,
          goalId: goal.goalId,
          turnId: input.turnId,
          requestId: randomUUID(),
        });
        if (!input.workerCandidates)
          throw new OperationError(
            'worker_discovery_unavailable',
            'Worker readiness is unavailable.',
            503
          );
        const readiness = input.workerCandidates(goal.workspaceId, goal.responsibleUserId);
        if (readiness.length > 200)
          throw new OperationError(
            'result_too_large',
            'Worker discovery exceeds the read limit.',
            413
          );
        const items = readiness.map((candidate) => {
          const catalog = candidates.items.find((agent) => agent.id === candidate.agentId);
          if (!catalog)
            throw new OperationError(
              'worker_discovery_changed',
              'Worker supply changed; read it again.',
              409
            );
          return { ...candidate, displayName: catalog.name };
        });
        const text = JSON.stringify({ items });
        if (Buffer.byteLength(text) > 64 * 1024)
          throw new OperationError(
            'result_too_large',
            'Worker discovery exceeds the read limit.',
            413
          );
        // Recheck current source, actor and destination after the asynchronous operation boundary.
        requireCoordinatorGoal(input.store, input.db, {
          actor: input.actor,
          goalId: goal.goalId,
          workspaceId: goal.workspaceId,
          threadId: goal.threadId,
          turnId: input.turnId,
        });
        if (
          !input.services.coreDb ||
          !authorizeWorkspace(
            input.services.coreDb,
            input.actor,
            goal.workspaceId,
            OPERATION_DEFINITIONS['agent.list']
          )
        )
          throw new OperationError('workspace_access_denied', 'Workspace access denied.', 403);
        return { content: [{ type: 'text', text }] };
      } catch (error) {
        try {
          logRedactedErrorCause('replaced_error', error);
        } catch {
          // A cause log cannot replace the fixed result.
        }
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: JSON.stringify(
                projectOperationError(error) ?? {
                  code: 'worker_discovery_unavailable',
                  message: 'Worker discovery is unavailable.',
                  status: 503,
                }
              ),
            },
          ],
        };
      }
    },
  };
  const knowledgeTools: AgentTool[] = (['knowledge.ask', 'knowledge.tell'] as const).map((id) => {
    const definition = OPERATION_DEFINITIONS[id];
    const modelInput = operationModelInput(definition.inputSchema, [
      'workspaceId',
      'requestId',
    ]).strict();
    const { $schema: _schema, ...schema } = z.toJSONSchema(modelInput);
    return {
      name: id,
      description: definition.description,
      inputSchema: schema,
      async execute(value, context) {
        try {
          const parsed = modelInput.safeParse(value);
          if (!parsed.success)
            throw new OperationError('invalid_request', 'Invalid operation input.', 400);
          const current = () =>
            input.invoke(
              'goal.read',
              {},
              {
                kind: 'coordinator',
                actor: input.actor,
                workspaceId: goal.workspaceId,
                threadId: goal.threadId,
                goalId: goal.goalId,
                turnId: input.turnId,
                requestId: randomUUID(),
                signal: context.signal,
              }
            );
          await current();
          const result = await input.invoke(
            id,
            {
              ...parsed.data,
              workspaceId: goal.workspaceId,
              ...(id === 'knowledge.tell' ? { requestId: randomUUID() } : {}),
            },
            {
              kind: 'public',
              actor: input.actor,
              delivery: 'model',
              queryContext: { threadId: goal.threadId, turnId: input.turnId },
              signal: context.signal,
            }
          );
          await current();
          return { content: [{ type: 'text' as const, text: JSON.stringify(result) }] };
        } catch (error) {
          try {
            logRedactedErrorCause('replaced_error', error);
          } catch {
            // A cause log cannot replace the fixed result.
          }
          return {
            isError: true,
            content: [
              {
                type: 'text' as const,
                text: JSON.stringify(
                  projectOperationError(error) ?? {
                    code: 'knowledge_unavailable',
                    message: 'Knowledge Manager is unavailable.',
                    status: 503,
                  }
                ),
              },
            ],
          };
        }
      },
    };
  });
  const policyTools: AgentTool[] = [];
  if (input.services.coreDb && input.services.goalDomain) {
    const { $schema: _schema, ...schema } = z.toJSONSchema(GoalTaskPolicyWriteInputSchema);
    policyTools.push({
      name: 'policy.write',
      description:
        'Allow or prohibit one current Task Worker permission inside this Goal domain. Use the current Policy revision and typed domain from native context. This neither changes the Goal envelope nor approves an external effect.',
      inputSchema: schema,
      async execute(value) {
        try {
          const parsed = GoalTaskPolicyWriteInputSchema.safeParse(value);
          if (!parsed.success)
            throw new OperationError('invalid_request', 'Invalid bounded Policy input.', 400);
          requireCoordinatorGoal(input.store, input.db, {
            actor: input.actor,
            workspaceId: goal.workspaceId,
            threadId: goal.threadId,
            goalId: goal.goalId,
            turnId: input.turnId,
          });
          const current = readGoalView(input.store, input.db, goal.goalId);
          if (!current.tasks.some((task) => task.threadId === parsed.data.taskThreadId))
            throw new OperationError('not_found', 'Goal Task not found.', 404);
          const attempts = input.store
            .listThreadTurns(goal.workspaceId, parsed.data.taskThreadId)
            .filter((turn) => !isSealedTurnTerminal(turn.status))
            .flatMap((turn) =>
              listSchedulerExecutionAttemptsForTurn(input.services.coreDb!, {
                workspaceId: goal.workspaceId,
                threadId: parsed.data.taskThreadId,
                turnId: turn.id,
              })
            )
            .filter(
              (attempt) =>
                attempt.phase !== 'closed' && attempt.launchId !== null && attempt.inputRef !== null
            );
          if (attempts.length !== 1)
            throw new OperationError(
              'task_authority_unavailable',
              'The selected Task has no unique current Worker lineage.',
              409
            );
          const attempt = attempts[0]!;
          const result = await input.services
            .goalDomain!.forActor(input.actor, input.db)
            .administer({
              workspaceDb: input.db,
              goalId: goal.goalId,
              coordinatorTurnId: input.turnId,
              taskLineage: {
                workspaceId: goal.workspaceId,
                threadId: attempt.threadId,
                turnId: attempt.turnId,
                launchId: attempt.launchId!,
                packageSnapshotId: attempt.inputRef!,
              },
              expectedPolicyRevision: parsed.data.expectedPolicyRevision,
              grant: parsed.data.grant,
            });
          return {
            content: [
              {
                type: 'text' as const,
                text: JSON.stringify(GoalTaskPolicyWriteOutputSchema.parse(result)),
              },
            ],
          };
        } catch (error) {
          try {
            logRedactedErrorCause('replaced_error', error);
          } catch {
            // A cause log cannot replace the fixed result.
          }
          return {
            isError: true,
            content: [
              {
                type: 'text' as const,
                text: JSON.stringify(
                  projectOperationError(error) ?? {
                    code: 'goal_policy_administration_failed',
                    message:
                      'Goal Policy administration did not complete; inspect current Policy before retry.',
                    status: 409,
                  }
                ),
              },
            ],
          };
        }
      },
    });
  }
  return [...goalTools, ...evidenceTools, discovery, ...knowledgeTools, ...policyTools];
}
/** Runs ordinary internal-agent Turns and owns their terminal closeout and wake opportunities. */
export function createGoalCoordinator(options: GoalCoordinatorOptions) {
  const client = getControlStoreWorkerClient();
  if (options.coreDb)
    registerTaskTerminalWake(client, options.coreDb.dataRoot, (workspaceId, goalId) => {
      void client.runOperation(() => wake(workspaceId, goalId)).catch(reportBackgroundFailure);
    });
  const active = new Set<string>();
  // Only known pre-execution pause refusals may resume; retained running history grants no replay.
  const pausedBeforeExecution = new Set<string>();
  /** Binds detached execution and its terminal publication to the existing writer shutdown owner. */
  function startTurn(store: FsStore, turnId: string): Promise<void> {
    if (options.runtimeConfig().openKitConfig.security?.pauseAgentWork) {
      pausedBeforeExecution.add(turnId);
      return Promise.resolve();
    }
    pausedBeforeExecution.delete(turnId);
    return client.runOperation(async () => {
      const turn = await executeTurn(store, turnId);
      const event = turn && store.getTurnEvents(turnId).find((e) => e.event === 'turn.completed');
      if (!event) return;
      const acknowledged = await store.publishSettledTurnEvent(turnId, event);
      store.emitTurnEvent(turnId, acknowledged);
    });
  }
  async function executeTurn(store: FsStore, turnId: string) {
    if (active.has(turnId)) return;
    active.add(turnId);
    const turn = store.getTurnById(turnId);
    const db = options.openWorkspace(workspaceIdForOwner(turn.owner));
    const row = db.sqlite
      .prepare('SELECT schema_version AS schemaVersion,goal_id FROM goals WHERE thread_id=?')
      .get(turn.threadId) as { schemaVersion: unknown; goal_id: string } | undefined;
    try {
      if (!row) throw new Error('Coordinator Goal is unavailable.');
      const goalId = readRetainedV1(row, () => row.goal_id);
      const view = readGoalView(store, db, goalId);
      const goal = view.goal!;
      const actor: Actor = goalActor(goal);
      const authorized = () =>
        Boolean(
          options.coreDb &&
            authorizeWorkspace(options.coreDb, actor, goal.workspaceId, {
              policyOperation: 'workspace.write',
              mutating: true,
            })
        );
      const assertAuthorized = () => {
        if (!authorized()) throw new Error('Coordinator current authority is unavailable.');
      };
      assertAuthorized();
      await recordGoalConsideredRevision(db, goal, turnId, assertAuthorized);
      assertAuthorized();
      const snapshot = options.runtimeConfig();
      assertAgentWorkNotPaused(snapshot.openKitConfig.security?.pauseAgentWork);
      const workspaceConfig = findWorkspaceConfig(snapshot, goal.workspaceId)?.config;
      const userConfig = snapshot.userConfigs.find(
        (entry) => entry.userId === goal.responsibleUserId
      )?.config;
      const selection = resolveInternalRoleProfile({
        roleId: 'goal-orchestrator',
        workspaceId: goal.workspaceId,
        gatewayConfig: snapshot.gatewayConfig,
        profilesConfig: snapshot.internalRoleProfiles,
        providerRegistry: snapshot.providerRegistry,
        providerSubscriptionAccountManager: options.providerSubscriptionAccountManager,
        providerCredentialConfigured: options.providerCredentialConfigured,
        ...(workspaceConfig ? { workspaceConfig } : {}),
        ...(userConfig ? { userConfig } : {}),
      });
      if (
        !selection ||
        !selection.logicalModel.capabilities.includes('responses') ||
        !selection.logicalModel.capabilities.includes('tool-calling')
      )
        throw new Error('Coordinator logical model is unavailable.');
      const systemPrompt = assembleBuiltInSystemPrompt('goal-orchestrator');
      const tools = [
        ...createGoalTools({
          store,
          db,
          actor,
          goalId: goal.goalId,
          turnId,
          services: options.services(),
          workerCandidates: options.workerCandidates,
          invoke: createOperationInvocation({
            coreDb: options.coreDb,
            store,
            goalServices: options.services(),
            repositoryWorkspaceDb: options.openWorkspace,
            inflightCommands: options.services().inflightCommands!,
            knowledgeAgent: options.knowledgeAgent,
            ...(options.turnExecutor ? { turnExecutor: options.turnExecutor } : {}),
            ...(options.policyInterception
              ? { policyInterception: options.policyInterception }
              : {}),
            ...(options.goalTaskPolicy ? { goalTaskPolicy: options.goalTaskPolicy } : {}),
            readRuntimePolicy: () => options.runtimeConfig().openKitConfig.policy?.mediation,
          }),
        }),
        options.taskTool(goal.goalId, turnId),
      ];
      assertAgentWorkNotPaused(options.runtimeConfig().openKitConfig.security?.pauseAgentWork);
      await withTurnModelCapture(
        { store, turn, workspaceDb: db, environment: { systemPrompt, tools } },
        async (capture) => {
          assertAuthorized();
          // Native acceptance of exact source input proves delivery, never grant consumption.
          await store.applyPendingRequestCommand(goal.workspaceId, {
            action: 'delivery-prove',
            workspaceId: goal.workspaceId,
            turnId,
            now: new Date().toISOString(),
          });
          assertAuthorized();
          const provider = createInternalAgentGatewayProvider({
            assertExecutionAvailable: () =>
              assertAgentWorkNotPaused(
                options.runtimeConfig().openKitConfig.security?.pauseAgentWork
              ),
            capture,
            logicalModel: selection.logicalModel,
            ...(selection.profile?.reasoningEffort === undefined
              ? {}
              : { reasoningEffort: selection.profile.reasoningEffort }),
            resolveLogicalModelSupply: (id) =>
              resolveLogicalModelSupply(
                options.runtimeConfig(),
                id,
                options.providerSubscriptionAccountManager,
                options.providerCredentialConfigured
              ),
            dispatcher: options.llmGatewayDispatcher,
            resolveGatewayProvider: options.resolveGatewayProvider,
            ...(options.providerSubscriptionAccountManager
              ? { providerSubscriptionAccountManager: options.providerSubscriptionAccountManager }
              : {}),
            promptCacheScope: { sessionId: `goal:${goal.goalId}`, workspaceId: goal.workspaceId },
            usageEndpoint: 'responses',
            callContext: {
              authorityActor: { kind: 'user', id: actor.userId },
              agentId: 'goal-coordinator',
              workspaceId: goal.workspaceId,
              family: 'llm',
              operation: 'goal.coordinate',
              capabilityId: 'inference.local.goal_coordinator',
              providerRef: null,
              requestId: null,
              serviceRef: 'llm-gateway',
              redactionClass: 'metadata-only',
              summary: 'Goal Coordinator Turn.',
            },
          });
          const model = {
            logicalModelId: selection.logicalModel.id,
            capabilities: selection.logicalModel.capabilities,
            modelFamilyId: selection.logicalModel.modelFamilyId,
          };
          const domainServices = options.services().goalDomain;
          // Native projection supplies the typed envelope and CAS revision, never Plan prose.
          // Publication still rereads both; this prompt snapshot grants no authority.
          const policyAdministration = domainServices
            ? {
                policyRevision: domainServices.currentRevision(),
                domain: domainServices.forActor(actor, db).read({
                  workspaceId: goal.workspaceId,
                  goalId: goal.goalId,
                }),
              }
            : null;
          const evidenceSession = createInternalContextEvidenceSession((items) => ({
            memoryUser: null,
            store,
            coreDb: options.coreDb!,
            actor,
            workspaceId: goal.workspaceId,
            threadId: goal.threadId,
            items,
          }));
          const window = await prepareInternalAgentContext({
            store,
            turn,
            systemPrompt,
            tools,
            model,
            bounds: {
              context: selection.logicalModel.contract?.context,
              output: selection.logicalModel.contract?.output,
            },
            requiredMessages: [
              {
                role: 'user',
                content: [
                  { type: 'text', text: JSON.stringify({ ...view, policyAdministration }) },
                ],
              },
            ],
            profileId: selection.profile?.id ?? null,
            limits: selection.profile?.limits ?? {
              maxModelTurns: 8,
              maxToolCalls: 24,
              deadlineMs: 120000,
            },
            signal: new AbortController().signal,
            assertCurrent: () => {
              if (
                !authorizeWorkspace(options.coreDb!, actor, goal.workspaceId, {
                  policyOperation: 'workspace.write',
                  mutating: true,
                })
              )
                throw new Error('Coordinator current authority is unavailable.');
            },
            prepareEvidence: evidenceSession.prepareEvidence,
            readEvidence: evidenceSession.readEvidence,
            callProvider: provider,
          });
          const exit = await runInternalAgentLoop(
            {
              systemPrompt,
              tools,
              model,
              messages: window.messages,
              limits: window.limits,
              signal: window.signal,
            },
            async (request) => {
              await window.assertCurrentAsync();
              return provider(request);
            }
          );
          // Retain only this run's new calls, including refusals and calls without an accepted result.
          const generated = exit.messages.slice(window.messages.length);
          for (const [index, message] of generated.entries()) {
            if (message.role !== 'assistant') continue;
            for (const call of message.content) {
              if (call.type !== 'toolCall') continue;
              const result = generated
                .slice(index + 1)
                .find((entry) => entry.role === 'tool' && entry.callId === call.callId);
              const timestamp = new Date().toISOString();
              await store.createItem({
                id: allocateEntityId('it'),
                owner: turn.owner,
                threadId: turn.threadId,
                turnId,
                type: 'tool-call',
                causationId: call.callId,
                status:
                  result?.role === 'tool'
                    ? result.isError
                      ? 'failed'
                      : 'completed'
                    : 'in_progress',
                tool: call.name,
                server: null,
                // Preserve authored fields; diagnostic-key filtering would erase numeric token limits.
                arguments:
                  typeof call.arguments === 'object' &&
                  call.arguments !== null &&
                  !Array.isArray(call.arguments)
                    ? (JSON.parse(
                        redactInternalAgentText(JSON.stringify(call.arguments))
                      ) as Record<string, unknown>)
                    : null,
                result:
                  result?.role === 'tool'
                    ? redactInternalAgentText(JSON.stringify(result.content))
                    : null,
                error: result?.role === 'tool' && result.isError ? 'Tool failed.' : null,
                durationMs: null,
                createdAt: timestamp,
                completedAt: result?.role === 'tool' ? timestamp : null,
              });
            }
          }
          if (exit.kind === 'failed')
            throw new InternalAgentProviderError(
              exit.code,
              `Coordinator Turn did not finish: failed (${exit.code}).`
            );
          if (exit.kind !== 'quiescent') {
            if (exit.kind === 'aborted') window.assertCurrent();
            throw new Error(
              `Coordinator Turn did not finish: ${exit.kind}${'limit' in exit ? ` (${exit.limit})` : ''}.`
            );
          }
          window.assertCurrent();
          const text = exit.messages
            .filter((message) => message.role === 'assistant')
            .flatMap((message) =>
              message.content
                .filter((content) => content.type === 'text')
                .map((content) => content.text)
            )
            .join('\n\n');
          if (text)
            await store.createItem({
              id: allocateEntityId('it'),
              owner: { kind: 'workspace', workspaceId: goal.workspaceId },
              threadId: goal.threadId,
              turnId,
              type: 'assistant-message',
              text,
              status: 'completed',
              createdAt: new Date().toISOString(),
              completedAt: new Date().toISOString(),
            });
        }
      );
      return await store.updateTurn(turnId, {
        status: 'completed',
        completedAt: new Date().toISOString(),
      });
    } catch (error) {
      if (!isSealedTurnTerminal(store.getTurnById(turnId).status)) {
        if (options.coreDb && !options.coreDb.sqlite.open) {
          console.error(
            'Goal Coordinator closeout unavailable: Core database is closed; retained Turn requires restart recovery.',
            { turnId, error }
          );
          return;
        }
        return await store.updateTurn(turnId, {
          status: 'failed',
          completedAt: new Date().toISOString(),
          error: internalContextFailure(error) ?? {
            code: 'goal_coordinator_failed',
            message: error instanceof Error ? error.message : 'Coordinator failed.',
          },
        });
      }
    } finally {
      active.delete(turnId);
      db.sqlite.close();
    }
  }
  async function wake(workspaceId: string, goalId: string): Promise<void> {
    if (options.runtimeConfig().openKitConfig.security?.pauseAgentWork) return;
    const db = options.openWorkspace(workspaceId);
    try {
      const turn = await considerGoal(options.store, db, goalId, (actor) =>
        Boolean(
          !options.runtimeConfig().openKitConfig.security?.pauseAgentWork &&
            options.coreDb &&
            authorizeWorkspace(options.coreDb, actor, workspaceId, {
              policyOperation: 'workspace.write',
              mutating: true,
            })
        )
      );
      if (turn) void startTurn(options.store, turn.id).catch(reportBackgroundFailure);
    } finally {
      db.sqlite.close();
    }
  }
  async function deliverTaskRetirements(db: WorkspaceDb, threadId?: string): Promise<void> {
    for (const address of listWorkspaceTaskStops(db.sqlite, db.workspaceId)) {
      if (threadId !== undefined && address.threadId !== threadId) continue;
      try {
        await getControlStoreWorkerClient().journal(
          { dataRoot: db.dataRoot },
          { ...address, kind: 'task-retirement' }
        );
      } catch (error) {
        reportBackgroundFailure(error);
      }
    }
  }
  async function terminal(turn: ReturnType<FsStore['getTurnById']>): Promise<void> {
    const db = options.openWorkspace(workspaceIdForOwner(turn.owner));
    try {
      await deliverTaskRetirements(db, turn.threadId);
      const rows = db.sqlite
        .prepare(
          'SELECT schema_version AS schemaVersion,goal_id FROM goals WHERE thread_id=? UNION SELECT schema_version AS schemaVersion,goal_id FROM goal_card_tasks WHERE thread_id=?'
        )
        .all(turn.threadId, turn.threadId) as { schemaVersion: unknown; goal_id: string }[];
      const goalIds = rows.map((row) => readRetainedV1(row, () => row.goal_id));
      for (const goalId of new Set(goalIds)) await wake(workspaceIdForOwner(turn.owner), goalId);
    } finally {
      db.sqlite.close();
    }
  }
  async function resume(): Promise<void> {
    if (options.runtimeConfig().openKitConfig.security?.pauseAgentWork) return;
    for (const turnId of pausedBeforeExecution)
      if (!isSealedTurnTerminal(options.store.getTurnById(turnId).status))
        void startTurn(options.store, turnId).catch(reportBackgroundFailure);
    for (const workspace of options.store.listWorkspaces()) {
      const db = options.openWorkspace(workspace.id);
      try {
        const goals = (
          db.sqlite
            .prepare('SELECT schema_version AS schemaVersion,payload_json FROM goals')
            .all() as { schemaVersion: unknown; payload_json: string }[]
        ).map((row) =>
          readRetainedV1(row, () => StoredGoalV1Schema.parse(JSON.parse(row.payload_json)))
        );
        for (const goal of goals) {
          await wake(workspace.id, goal.goalId);
        }
      } finally {
        db.sqlite.close();
      }
    }
  }
  async function boot(): Promise<void> {
    for (const workspace of options.store.listWorkspaces()) {
      const db = options.openWorkspace(workspace.id);
      try {
        await deliverTaskRetirements(db);
        for (const row of db.sqlite
          .prepare('SELECT schema_version AS schemaVersion,payload_json FROM goals')
          .all() as {
          schemaVersion: unknown;
          payload_json: string;
        }[]) {
          const goal = readRetainedV1(row, () =>
            StoredGoalV1Schema.parse(JSON.parse(row.payload_json))
          );
          for (const turn of options.store.listThreadTurns(workspace.id, goal.threadId))
            if (
              turn.agentId === 'goal-coordinator' &&
              !isSealedTurnTerminal(turn.status) &&
              !active.has(turn.id)
            )
              await options.store.updateTurn(turn.id, {
                status: 'failed',
                completedAt: new Date().toISOString(),
                error: { code: 'core_restarted', message: 'Coordinator Turn ended at restart.' },
              });
          await wake(workspace.id, goal.goalId);
        }
      } finally {
        db.sqlite.close();
      }
    }
  }
  /** Shutdown refusal leaves retained nonterminal work for ordinary boot recovery, never invented proof. */
  function reportBackgroundFailure(error: unknown): void {
    if (error instanceof ControlStoreWorkerShutdownError)
      console.warn(
        'Goal Coordinator work refused during shutdown; inspect retained Turn on restart.'
      );
    else
      console.error('Goal Coordinator background execution failed; inspect retained Turn.', error);
  }
  return {
    wake: (workspaceId: string, goalId: string) =>
      client
        .runOperation(async () => {
          const db = options.openWorkspace(workspaceId);
          try {
            await deliverTaskRetirements(db);
          } finally {
            db.sqlite.close();
          }
          await wake(workspaceId, goalId);
        })
        .catch(reportBackgroundFailure),
    terminal: (turn: ReturnType<FsStore['getTurnById']>) =>
      client.runOperation(() => terminal(turn)).catch(reportBackgroundFailure),
    boot: () => client.runOperation(boot).catch(reportBackgroundFailure),
    resume: () => client.runOperation(resume),
    startTurn,
  };
}
