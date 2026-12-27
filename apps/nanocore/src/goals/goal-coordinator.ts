import type { JsonOperationId } from '@openkit/app-api-schemas';
import { sha256Hex } from '@openkit/protocol/digest';
import { auditAuthenticationFromActor } from '../auth/audit-attribution.js';
import type { Actor } from '../auth/identity.js';
import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import type { CoreServices } from '../composition/core-module.js';
import type { GatewayModule } from '../composition/gateway.js';
import { captureCoverageOf } from '../config/runtime-config.js';
import { uuidv5 } from '../generative-kernel/uuid.js';
import { GOAL_COORDINATOR_AGENT_ID } from '../history/core-run-turns.js';
import { deliverOutcomes } from '../history/gate-delivery.js';
import { closedThreadsOf } from '../history/thread-access.js';
import { getTurnMetadata, workspaceHistory } from '../history/work-history.js';
import { answerWithModel, refused, selectRoleModel } from '../internal-agents/assistant-answer.js';
import type { AssistantRun, AssistantTurns } from '../internal-agents/assistant-turn.js';
import { assembleBuiltInSystemPrompt } from '../internal-agents/builtin-prompts.js';
import type { AgentTool } from '../internal-agents/internal-agent-loop.js';
import { createOperationTool } from '../internal-agents/operation-tool.js';
import { activeGoalRules, readNotebookPages } from '../knowledge/notebook-pages.js';
import { type AdmissionReaders, workspaceAuthority } from '../operation-admission.js';
import { OperationError, WORKSPACE_ACCESS_DENIED } from '../operation-error.js';
import {
  authorizeWorkspace,
  isCurrentDeploymentAdministrator,
} from '../policy/operation-authorizer.js';
import { assertAgentWorkNotPaused } from '../runtime/agent-work-pause.js';
import { contentMount } from '../storage/content-body.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import { CORE_CALLER, mayReadLess, type StorageCaller } from '../storage/storage-caller.js';
import { activeWorkspaceTargets, workspaceTarget } from '../storage/workspace-target.js';
import { agentDeliveryOperations } from '../turns/agent-delivery-operations.js';
import type { TurnAdmission } from '../turns/turn-admission.js';
import { goalOperations } from './goal-commands.js';
import { goalActor } from './goal-owner.js';
import { goalSettleOperations } from './goal-settle-operations.js';
import { createGoalTaskTools, type GoalTurn } from './goal-task-tools.js';
import { type DueGoal, type GoalScanHit, goalWakeOperations } from './goal-wake-operations.js';

/** The role under which people and administrators choose the model of the Coordinator. */
const COORDINATOR_ROLE_ID = 'goal-orchestrator';
const NAME = 'The Goal Coordinator';
const LIMITS = { maxModelTurns: 8, maxToolCalls: 24, deadlineMs: 120_000 } as const;

/** What the Coordinator may do to its Goal. A person decides proposals, delegation, pause and completion. */
const GOAL_OPERATIONS = [
  'goal.read',
  'goal.graph',
  'goal.card.create',
  'goal.card.edit',
  'goal.card.cancel',
  'goal.change.propose',
  'goal.entry.add',
  'goal.completion.accept',
] as const satisfies readonly JsonOperationId[];

/** What it may do as the responsible person. A shared Goal never reads the Memory of one person. */
const KNOWLEDGE_OPERATIONS = [
  'knowledge.ask',
  'knowledge.tell',
] as const satisfies readonly JsonOperationId[];

export type GoalCoordinator = ReturnType<typeof createGoalCoordinator>;

/**
 * Runs the Coordinator of each Goal: one Turn at a time in the Thread of the Goal, started when the
 * Goal has changed since the last one. The Goal record itself tells what is due, so a wake that is
 * lost or repeated does no harm.
 */
export function createGoalCoordinator(
  services: CoreServices,
  gateway: GatewayModule,
  turns: AssistantTurns,
  turnAdmission: TurnAdmission
) {
  const { admission, dataRoot, invoke, runtimeConfig, shutdown } = services;
  /** The Turn that runs in the Thread of each Goal. */
  const running = new Map<string, GoalTurn>();

  /**
   * On whose authority the Coordinator works by the facts of this moment. Throws when the responsible
   * person may not change this Workspace.
   */
  const requireAuthority = (actor: Actor, workspaceId: string): Promise<StorageCaller> =>
    withWorkerWorkspaceMembership(
      admission,
      workspaceAuthority(admission, actor, workspaceId),
      async () => {
        const allowed =
          authorizeWorkspace(admission, actor, workspaceId, {
            mutating: true,
            policyOperation: 'workspace.write',
          }) !== null &&
          authorizeWorkspace(admission, actor, workspaceId, {
            mutating: true,
            policyOperation: 'turn.run',
          }) !== null &&
          authorizeWorkspace(admission, actor, workspaceId, {
            mutating: false,
            policyOperation: 'llm.gateway.use',
          }) !== null;
        const { code, message, status } = WORKSPACE_ACCESS_DENIED;
        if (!allowed) throw new OperationError(code, message, status);
        // Dispatch and handoff bypass operation admission. Carry the same current Thread restrictions.
        const closed = await closedThreadsOf(admission, { kind: 'public', actor }, [workspaceId]);
        return {
          kind: 'user' as const,
          ...(closed ? { closed } : {}),
          userId: actor.userId,
          isDeploymentAdministrator: isCurrentDeploymentAdministrator(admission, actor),
        };
      }
    );

  // Reusing a prompt after a restriction can publish an earlier private read to a wider Thread.
  async function currentReader(actor: Actor, workspaceId: string, before: StorageCaller) {
    const reader = await requireAuthority(actor, workspaceId);
    if (
      mayReadLess(reader, before) ||
      (reader.kind === 'user' &&
        before.kind === 'user' &&
        reader.closed?.restrictedThreadIds.some(
          (id) => !before.closed?.restrictedThreadIds.includes(id)
        ))
    ) {
      const { code, message, status } = WORKSPACE_ACCESS_DENIED;
      throw new OperationError(code, message, status);
    }
    return reader;
  }

  /** Throws unless this Turn is the running Coordinator of an open Goal. */
  async function requireRunning(
    { workspaceId, threadId, goalId, turnId }: GoalTurn,
    caller: StorageCaller
  ): Promise<void> {
    await getCoreStorageClient(dataRoot).read(
      await workspaceTarget(dataRoot, workspaceId, { access: 'read' }),
      goalOperations.ops.coordinating,
      { workspaceId, threadId, goalId, turnId, caller }
    );
  }

  /** Both Coordinator inputs use the Worker selectors with the actual receiving Thread. */
  async function guidance(
    { workspaceId, threadId, goalId }: Pick<GoalTurn, 'workspaceId' | 'threadId' | 'goalId'>,
    outputThreadId: string,
    caller: StorageCaller,
    signal: AbortSignal
  ) {
    const readRules = async (reader: StorageCaller) =>
      activeGoalRules(
        await readNotebookPages(
          { ...workspaceHistory(dataRoot, workspaceId, reader), signal },
          outputThreadId,
          goalId
        ),
        goalId
      );
    const rules = (await readRules(caller)).map(({ id, content, contentDigest }) => ({
      pageId: id,
      content,
      contentDigest,
    }));
    const activeDecisions = await getCoreStorageClient(dataRoot).read(
      await workspaceTarget(dataRoot, workspaceId, { access: 'read', signal }),
      goalOperations.ops.decisions,
      { workspaceId, threadId, goalId, outputThreadId, caller },
      { signal }
    );
    return {
      input: { activeDecisions, rules },
      assertRules: async (reader: StorageCaller) => {
        const current = new Map(
          (await readRules(reader)).map((page) => [page.id, page.contentDigest])
        );
        if (
          current.size !== rules.length ||
          rules.some((rule) => current.get(rule.pageId) !== rule.contentDigest)
        ) {
          throw new OperationError(
            'revision_conflict',
            'The Goal Rules changed during this Turn.',
            409
          );
        }
      },
    };
  }

  function coordinatorTools(goal: GoalTurn, actor: Actor, outputThreadId: string) {
    const { workspaceId, turnId } = goal;
    const requestId = (id: string, occurrence: number) =>
      uuidv5(JSON.stringify(['goal-coordinator-tool', turnId, id, occurrence]));
    const asCoordinator = (
      id: JsonOperationId,
      value: unknown,
      request: string,
      end: AbortSignal
    ) =>
      invoke(id, value, { kind: 'coordinator', actor, ...goal, requestId: request, signal: end });

    const goalTool = (id: JsonOperationId): AgentTool =>
      createOperationTool(id, {
        // The model hands in a result; the fields with which a person decides are not for it.
        bound: [
          'workspaceId',
          'threadId',
          'goalId',
          'requestId',
          'pendingRequestId',
          'decision',
          'targetThreadId',
          'targetTurnId',
        ],
        values: (_id, occurrence) => ({ requestId: requestId(id, occurrence) }),
        invoke: (_id, value, end) => {
          const { requestId: request } = value as { requestId?: string };
          // A read has no request of its own.
          return asCoordinator(id, value, request ?? requestId(id, 0), end);
        },
      });
    const knowledgeTool = (id: JsonOperationId): AgentTool =>
      createOperationTool(id, {
        bound: ['workspaceId', 'threadId', 'turnId', 'requestId'],
        values: (_id, occurrence) => ({
          workspaceId,
          threadId: outputThreadId,
          turnId,
          requestId: requestId(id, occurrence),
        }),
        invoke: (_id, value, end) =>
          invoke(id, value, {
            kind: 'public',
            actor,
            delivery: 'model',
            signal: end,
            queryContext: { threadId: outputThreadId, turnId },
          }),
      });

    return { requestId, asCoordinator, goalTool, knowledgeTool };
  }

  async function answer(goal: GoalTurn, actor: Actor, run: AssistantRun) {
    const { workspaceId, threadId, turnId } = goal;
    const { signal } = run;
    const { requestId, asCoordinator, goalTool, knowledgeTool } = coordinatorTools(
      goal,
      actor,
      threadId
    );
    const reader = await requireAuthority(actor, workspaceId);
    const view = await asCoordinator('goal.read', {}, requestId('goal.read', 0), signal);
    const client = getCoreStorageClient(dataRoot);
    const recipient = { workspaceId, recipientThreadId: threadId, recipientTurnId: turnId };
    const queued = await client.read(
      await workspaceTarget(dataRoot, workspaceId, { access: 'read', signal }),
      agentDeliveryOperations.ops.listQueued,
      { ...recipient, caller: reader },
      { signal }
    );
    const deliveredMessages = queued
      .map(({ occurrenceId, source, queuedContentText, untrustedContext }) => ({
        occurrenceId,
        source,
        contentText: queuedContentText,
        untrustedContext,
      }))
      .sort(
        (a, b) => Number(b.source.actor.kind === 'user') - Number(a.source.actor.kind === 'user')
      );
    const context = await guidance(goal, threadId, reader, signal);
    const text = JSON.stringify({ ...context.input, ...view, deliveredMessages });
    return answerWithModel(services, gateway, run, {
      name: NAME,
      actorRef: { kind: 'user', id: actor.userId },
      authentication: auditAuthenticationFromActor(actor),
      selection: selectRoleModel(services, gateway, {
        roleId: COORDINATOR_ROLE_ID,
        userId: actor.userId,
        workspaceId,
      }),
      systemPrompt: assembleBuiltInSystemPrompt('goal-orchestrator'),
      text,
      ...(queued.length
        ? {
            onInputConsumed: async () => {
              const caller = await requireAuthority(actor, workspaceId);
              await client.write(
                await workspaceTarget(dataRoot, workspaceId, { access: 'write', signal }),
                agentDeliveryOperations.ops.markConsumed,
                {
                  ...recipient,
                  caller,
                  occurrenceIds: queued.map((entry) => entry.occurrenceId),
                  consumedInputDigest: `sha256:${sha256Hex(text)}`,
                },
                { signal }
              );
            },
          }
        : {}),
      tools: [
        ...GOAL_OPERATIONS.map(goalTool),
        ...KNOWLEDGE_OPERATIONS.map(knowledgeTool),
        ...createGoalTaskTools(services, turnAdmission, {
          goal,
          actor,
          requestId,
          nameNewThread: gateway.nameNewThread,
          requireAuthority: () => requireAuthority(actor, workspaceId),
          asCoordinator: (id, end) => asCoordinator(id, {}, requestId(id, 0), end),
        }),
      ],
      limits: LIMITS,
      assertCurrent: async () => {
        const current = await currentReader(actor, workspaceId, reader);
        await requireRunning(goal, current);
        await context.assertRules(current);
      },
      refusalOf: (error) =>
        error instanceof OperationError && error.code === WORKSPACE_ACCESS_DENIED.code
          ? refused(error.code, 'The responsible person may no longer change this Workspace.')
          : null,
      usage: {
        agentId: GOAL_COORDINATOR_AGENT_ID,
        operation: 'goal_coordinator',
        summary: 'Goal Coordinator Turn.',
        endpoint: 'responses',
      },
    });
  }

  async function wakeGoal(
    workspaceId: string,
    { goalId, threadId, responsible }: DueGoal,
    tick?: Pick<GoalScanHit, 'cadenceTickAt' | 'missedTicks' | 'reasons'>
  ) {
    const actor = goalActor({ responsibleActorContext: responsible });
    let person: StorageCaller;
    try {
      person = await requireAuthority(actor, workspaceId);
    } catch (error) {
      // The Goal stays due. Nobody runs a model for a person who lost the Workspace.
      if (error instanceof OperationError && error.status === 403) return;
      throw error;
    }
    const owner = { kind: 'workspace' as const, workspaceId };
    const { value: turnId } = await getCoreStorageClient(dataRoot).write(
      await workspaceTarget(dataRoot, workspaceId, { access: 'write' }),
      goalWakeOperations.ops.wake,
      {
        owner,
        caller: CORE_CALLER,
        goalId,
        contentRoot: contentMount(dataRoot, owner).root,
        captureCoverage: captureCoverageOf(runtimeConfig.current(), workspaceId),
        ...(tick
          ? {
              cadenceTickAt: tick.cadenceTickAt,
              missedTicks: tick.missedTicks,
              reasons: tick.reasons,
            }
          : {}),
      }
    );
    if (!turnId) return;
    const turn = await getTurnMetadata(
      workspaceHistory(dataRoot, workspaceId, CORE_CALLER),
      turnId
    );
    const coordinating = { workspaceId, threadId, goalId, turnId };
    running.set(threadId, coordinating);
    turns.start(turn, workspaceHistory(dataRoot, workspaceId, person), {
      name: NAME,
      answer: (run) =>
        answer(coordinating, actor, run).finally(() => {
          if (running.get(threadId) === coordinating) running.delete(threadId);
        }),
    });
  }

  /** Stops the model call of a Turn that works for a Goal no more: nobody needs its answer. */
  async function stopWhenEnded(turn: GoalTurn): Promise<void> {
    try {
      await requireRunning(turn, CORE_CALLER);
    } catch (error) {
      if (error instanceof OperationError && error.code === 'goal_closed')
        await turns.interrupt(turn.turnId);
      else if (!shutdown.aborted)
        console.warn('A Coordinator could not be compared with its Goal.', error);
    }
  }

  /**
   * Carries out what follows from the stop of a Goal, a card or a Task: Execution stops the Workers
   * that still work, and what nothing works for any more ends. A stopped Goal ends after its Tasks.
   */
  async function settle(workspaceId: string, threadId: string | null): Promise<void> {
    if (shutdown.aborted) return;
    const owner = { kind: 'workspace' as const, workspaceId };
    const base = { owner, caller: CORE_CALLER };
    try {
      const client = getCoreStorageClient(dataRoot);
      const target = await workspaceTarget(dataRoot, workspaceId, { access: 'write' });
      const { goalIds, running, waiting } = await client.read(
        target,
        goalSettleOperations.ops.unsettled,
        { ...base, threadId }
      );
      for (const turn of running) turnAdmission.stopWorker({ workspaceId, ...turn });
      const { root: contentRoot } = contentMount(dataRoot, owner);
      for (const goalId of goalIds)
        await client.write(target, goalSettleOperations.ops.settle, {
          ...base,
          goalId,
          contentRoot,
        });
      for (const waitingThread of waiting)
        await deliverOutcomes(dataRoot, workspaceId, waitingThread);
    } catch (error) {
      if (!shutdown.aborted)
        console.warn('A stopped Goal has not ended. The next change or start ends it.', error);
    }
  }

  /** Starts the Coordinator of each due Goal of a Workspace, or of the Goal of one Thread. */
  async function wake(
    workspaceId: string,
    threadId: string | null,
    ticksByGoal?: ReadonlyMap<string, GoalScanHit>
  ): Promise<void> {
    if (shutdown.aborted) return;
    try {
      // The Goals stay due while the work of agents is paused.
      assertAgentWorkNotPaused(runtimeConfig.current().openKitConfig.security?.pauseAgentWork);
    } catch {
      return;
    }
    try {
      const due = await getCoreStorageClient(dataRoot).read(
        await workspaceTarget(dataRoot, workspaceId, { access: 'read' }),
        goalWakeOperations.ops.due,
        { owner: { kind: 'workspace', workspaceId }, caller: CORE_CALLER, threadId }
      );
      for (const goal of due) await wakeGoal(workspaceId, goal, ticksByGoal?.get(goal.goalId));
    } catch (error) {
      if (!shutdown.aborted)
        console.warn('The Coordinator of a Goal did not start. The next change starts it.', error);
    }
  }

  let scanInFlight: Promise<void> | null = null;
  /** Periodic timed Goal scan invoked by Execution's scan loop; empty scan makes zero model calls. */
  const scan = (): void => {
    if (shutdown.aborted || scanInFlight) return;
    scanInFlight = (async () => {
      try {
        assertAgentWorkNotPaused(runtimeConfig.current().openKitConfig.security?.pauseAgentWork);
      } catch {
        return;
      }
      for (const { dbKey } of await activeWorkspaceTargets(dataRoot)) {
        if (shutdown.aborted) break;
        const workspaceId = dbKey.slice('workspace:'.length);
        try {
          const {
            value: { hits },
          } = await getCoreStorageClient(dataRoot).write(
            await workspaceTarget(dataRoot, workspaceId, { access: 'write' }),
            goalWakeOperations.ops.scan,
            {
              owner: { kind: 'workspace', workspaceId },
              caller: CORE_CALLER,
              at: new Date().toISOString(),
            }
          );
          // Worker Tools write directly. Check pending work even when no timer fired.
          await wake(workspaceId, null, new Map(hits.map((hit) => [hit.goalId, hit])));
        } catch (error) {
          if (!shutdown.aborted)
            console.warn('Timed Goal scan failed for Workspace.', workspaceId, error);
        }
      }
    })().finally(() => {
      scanInFlight = null;
    });
  };

  /**
   * Runs a parallel human-facing Coordinator conversation Turn on a linked conversation Thread
   * without waiting for or colliding with the work-loop single-run guard (`running`).
   * Context contains strictly this conversation message, board projection, and active decisions;
   * no Worker message stream enters the conversation Turn.
   */
  async function answerConversation(
    input: {
      readonly workspaceId: string;
      readonly goalId: string;
      readonly goalThreadId: string;
      readonly conversationThreadId: string;
      readonly turnId: string;
      readonly userMessage: string;
    },
    actor: Actor,
    run: AssistantRun
  ) {
    const { workspaceId, goalId, goalThreadId, conversationThreadId, turnId, userMessage } = input;
    const { signal } = run;
    const caller = await requireAuthority(actor, workspaceId);
    const view = await getCoreStorageClient(dataRoot).read(
      await workspaceTarget(dataRoot, workspaceId, { access: 'read', signal }),
      goalOperations.ops.read,
      { workspaceId, threadId: goalThreadId, goalId, caller, outputThreadId: conversationThreadId },
      { signal }
    );
    const context = await guidance(
      { workspaceId, threadId: goalThreadId, goalId },
      conversationThreadId,
      caller,
      signal
    );
    const { goalTool, knowledgeTool } = coordinatorTools(
      { workspaceId, threadId: goalThreadId, goalId, turnId },
      actor,
      conversationThreadId
    );
    const promptPayload = JSON.stringify({
      ...context.input,
      mode: 'human-conversation',
      conversationThreadId,
      personMessage: userMessage,
      board: view.board,
      goal: view.goal
        ? {
            goalId: view.goal.goalId,
            intent: view.goal.intent,
            intentRevision: view.goal.intentRevision,
            goalMode: view.goal.goalMode,
            paused: view.goal.paused,
            settings: view.goal.settings,
          }
        : null,
      cards: view.cards,
      pendingRequests: view.requests.filter((req) => req.state === 'pending'),
    });
    return answerWithModel(services, gateway, run, {
      name: NAME,
      actorRef: { kind: 'user', id: actor.userId },
      authentication: auditAuthenticationFromActor(actor),
      selection: selectRoleModel(services, gateway, {
        roleId: COORDINATOR_ROLE_ID,
        userId: actor.userId,
        workspaceId,
      }),
      systemPrompt: [
        assembleBuiltInSystemPrompt('goal-orchestrator'),
        'You are answering a person directly in a linked Goal conversation Thread beside the work loop. Answer from the current board projection and active decisions; do not wait for Worker traffic. To record a new direction or propose a board change, write a decision entry or board change batch with revision checks.',
      ].join(' '),
      text: promptPayload,
      tools: [
        ...GOAL_OPERATIONS.filter((id) => id !== 'goal.completion.accept').map(goalTool),
        ...KNOWLEDGE_OPERATIONS.map(knowledgeTool),
      ],
      limits: LIMITS,
      assertCurrent: async () => {
        await context.assertRules(await currentReader(actor, workspaceId, caller));
      },
      refusalOf: (error) =>
        error instanceof OperationError && error.code === WORKSPACE_ACCESS_DENIED.code
          ? refused(error.code, 'The person may no longer change this Workspace.')
          : null,
      usage: {
        agentId: GOAL_COORDINATOR_AGENT_ID,
        operation: 'goal_coordinator_conversation',
        summary: 'Goal Coordinator parallel human conversation Turn.',
        endpoint: 'responses',
      },
    });
  }

  const readers: AdmissionReaders = {
    coordinatorGoal: ({ workspaceId, threadId, goalId, turnId }) =>
      requireRunning({ workspaceId, threadId, goalId, turnId }, CORE_CALLER),
  };
  return {
    readers,
    scan,
    answerConversation,
    /**
     * Tells that a Goal, or a Task of it, may have changed. Without a running Turn the Coordinator
     * reads the change in a new one.
     */
    changed: async (workspaceId: string, threadId: string): Promise<void> => {
      const turn = running.get(threadId);
      if (turn) await stopWhenEnded(turn);
      await settle(workspaceId, threadId);
      await wake(workspaceId, threadId);
    },
    /** Continues every Goal that changed, that stops, or whose Turn a stop of the server cut off. */
    start: async (): Promise<void> => {
      for (const { dbKey } of await activeWorkspaceTargets(dataRoot)) {
        const workspaceId = dbKey.slice('workspace:'.length);
        await settle(workspaceId, null);
        await wake(workspaceId, null);
      }
    },
  };
}
