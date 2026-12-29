import type { JsonOperationId } from '@openkit/app-api-schemas';
import type { PolicyDecision } from '@openkit/policy-kernel';
import { GoalTaskRoleSchema, ItemIdSchema } from '@openkit/protocol';
import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import { z } from 'zod';
import { agentOptionalPlanRights, agentRequiredPlanRights } from '../agents/setup-resolver.js';
import type { Actor } from '../auth/identity.js';
import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import type { CoreServices } from '../composition/core-module.js';
import { uuidv5 } from '../generative-kernel/uuid.js';
import {
  createStructuredWorkerDelegationRequest,
  STRUCTURED_WORKER_DELEGATION_MAX_CONTEXT_TOKENS,
  StructuredWorkerDelegationRequestSchema,
  serializeStructuredWorkerDelegationRequest,
} from '../internal-agents/delegation.js';
import type { AgentTool } from '../internal-agents/internal-agent-loop.js';
import { createOperationTool, failed, succeeded } from '../internal-agents/operation-tool.js';
import type { NameNewThread } from '../llm/title-generation.js';
import { workspaceAuthority } from '../operation-admission.js';
import { OperationError, WORKSPACE_ACCESS_DENIED } from '../operation-error.js';
import { currentWorkspaceAuthority } from '../policy/operation-authorizer.js';
import { contentMount } from '../storage/content-body.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import type { StorageCaller } from '../storage/storage-caller.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import type { TurnAdmission } from '../turns/turn-admission.js';
import { goalTaskOperations } from './goal-task-operations.js';
import { whyPlanRefuses } from './goal-task-plan.js';
import { assertCardKnowledgePagesAvailable } from './index.js';

/** One running Turn of the Coordinator of a Goal. */
export interface GoalTurn {
  readonly workspaceId: string;
  readonly threadId: string;
  readonly goalId: string;
  readonly turnId: string;
}

export interface GoalTaskToolScope {
  readonly goal: GoalTurn;
  /** The responsible person, for whom the Coordinator and each Worker work. */
  readonly actor: Actor;
  /** Proves that this person may change the Workspace now. */
  readonly requireAuthority: () => Promise<StorageCaller>;
  readonly requestId: (name: string, occurrence: number) => string;
  readonly nameNewThread: NameNewThread;
  /** Runs an operation as the Coordinator of this Goal. */
  readonly asCoordinator: <Id extends 'goal.read' | 'agent.list'>(
    id: Id,
    signal: AbortSignal
  ) => Promise<Awaited<ReturnType<CoreServices['invoke']>>>;
}

/** What a Task leaves behind. The Coordinator reads it as the responsible person. */
const TASK_READS = [
  'thread.items',
  'turn.read',
  'artifact.read',
] as const satisfies readonly JsonOperationId[];

/** History has to hold the whole request in the database, where it names the resources of the Task. */
const REQUEST_BYTES = 48 * 1024;

const DispatchInputSchema = z.strictObject({
  cardId: z.string().min(1).max(160),
  cardRevision: z.int().nonnegative(),
  intentRevision: z.int().nonnegative(),
  agentId: z.string().min(1).max(160),
  role: GoalTaskRoleSchema.optional(),
  deliveryItemId: ItemIdSchema.nullable().optional(),
  cadenceTickAt: z.string().nullable().optional(),
  threadId: z.string().min(1).max(160).optional(),
  // Core adds the other parts: Goal conversation context, how to report, and the fixed limits.
  request: StructuredWorkerDelegationRequestSchema.omit({
    schemaVersion: true,
    contextRefs: true,
    reporting: true,
    constraints: true,
    reviewContext: true,
  }),
});

/** The Tools with which the Coordinator of a Goal gives work to Workers and reads what came back. */
export function createGoalTaskTools(
  services: Pick<CoreServices, 'admission' | 'dataRoot' | 'invoke' | 'runtimeConfig'>,
  admission: TurnAdmission,
  { goal, actor, requireAuthority, requestId, asCoordinator, nameNewThread }: GoalTaskToolScope
): readonly AgentTool[] {
  const { dataRoot, invoke } = services;
  const { workspaceId, threadId, goalId, turnId } = goal;

  /** What the person may do now, for a Worker that this Agent runs. Refuses what no person may start. */
  const checkPerson = (agentId: string, input: string) =>
    withWorkerWorkspaceMembership(
      services.admission,
      workspaceAuthority(services.admission, actor, workspaceId),
      () => {
        let kernel: PolicyDecision | undefined;
        currentWorkspaceAuthority(
          services.admission,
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
        const { code, message, status } = WORKSPACE_ACCESS_DENIED;
        if (!kernel) throw new OperationError(code, message, status);
        const request = { input, agentId };
        const facts = admission.checkWorkerTurn('task.start', actor, workspaceId, request, false);
        return { kernel, facts };
      }
    );

  async function dispatch(
    given: z.output<typeof DispatchInputSchema>,
    request: string,
    signal: AbortSignal
  ) {
    const {
      agentId,
      role = 'worker',
      deliveryItemId = null,
      cadenceTickAt = null,
      threadId: taskThreadId = null,
      request: asked,
    } = given;
    const { cardId, cardRevision, intentRevision } = given;
    const work = createStructuredWorkerDelegationRequest({
      ...asked,
      contextRefs: [{ kind: 'thread', id: threadId }],
      constraints: {
        maxContextTokens: STRUCTURED_WORKER_DELEGATION_MAX_CONTEXT_TOKENS,
        maxWorkerIterations: 1,
      },
      reviewContext: null,
    });
    const text = serializeStructuredWorkerDelegationRequest(work);
    if (Buffer.byteLength(text) > REQUEST_BYTES)
      throw new OperationError('request_too_large', 'The request is longer than 48 KB.', 413);
    const caller = await requireAuthority();
    const client = getCoreStorageClient(dataRoot);
    const target = await workspaceTarget(dataRoot, workspaceId, { access: 'write', signal });
    const input = {
      ...{ workspaceId, caller, goalId, threadId, coordinatorTurnId: turnId, taskThreadId },
      ...{
        cardId,
        cardRevision,
        intentRevision,
        agentId,
        role,
        deliveryItemId,
        cadenceTickAt,
        text,
      },
    };
    const {
      domain,
      grantIntentRevision,
      currentCardPath,
      given: before,
    } = await client.read(target, goalTaskOperations.ops.plan, input, {
      signal,
    });
    const { kernel: humanKernel, facts } = await checkPerson(agentId, text);
    const refusal = whyPlanRefuses({
      ...{
        domain,
        workspaceId,
        goalId,
        intentRevision: grantIntentRevision,
        currentCardPath,
        agentId,
        humanKernel,
      },
      resources: work.resources.flatMap((given) =>
        given.kind === 'policy' ? [given.resource] : []
      ),
      requiredRights: agentRequiredPlanRights(
        services.runtimeConfig.current(),
        workspaceId,
        agentId
      ),
    });
    if (refusal) throw new OperationError(refusal.code, refusal.message, refusal.status);
    let task = before;
    let replayed = Boolean(before);
    if (!task) {
      await assertCardKnowledgePagesAvailable(
        dataRoot,
        { workspaceId, threadId, goalId, cardId },
        caller,
        signal
      );
      const dispatched = await client.write(
        target,
        goalTaskOperations.ops.dispatch,
        {
          ...input,
          requestId: request,
          contentRoot: contentMount(dataRoot, { kind: 'workspace', workspaceId }).root,
          name: asked.objective.slice(0, 100),
          facts,
          hasRoom: admission.hasRoom(),
        },
        { signal }
      );
      task = dispatched.value;
      replayed = dispatched.replayed;
      if (!replayed && !taskThreadId)
        nameNewThread({
          ...{ workspaceId, threadId: task.threadId, words: asked.objective },
          actor: { kind: 'user', id: actor.userId },
          requestActor: actor,
        });
    }
    const { modelId, status, isOnlyWork, ...started } = task;
    if (status === 'pending')
      await admission.begin({ workspaceId, ...started }, actor, {
        requestId: uuidv5(JSON.stringify(['goal-task-start', started.turnId])),
        modelId: modelId ?? undefined,
        mayWaitAlways: isOnlyWork,
        admittedConfigSnapshot: replayed ? undefined : admission.admittedSnapshotOf(facts),
        resolvePinnedOnReplay: replayed,
      });
    return { ...started, status };
  }

  /** The Threads that work for this Goal now, as far as the person can read them. */
  async function taskThreads(signal: AbortSignal): Promise<ReadonlySet<string>> {
    const { tasks } = z
      .looseObject({ tasks: z.array(z.looseObject({ threadId: z.string() })) })
      .parse(await asCoordinator('goal.read', signal));
    return new Set(tasks.map((task) => task.threadId));
  }

  const notOfThisGoal = () =>
    new OperationError('not_found', 'No Task of this Goal has this record.', 404);
  return [
    {
      name: 'goal.task.dispatch',
      description:
        'Give one bounded Task for a selected card to a Worker under the Goal delegation. Name the revisions of the card and intent that you read. Leave out threadId for a new Task, or give the threadId of an existing Task of the same card to continue it. Use role worker without a deliveryItemId, or role reviewer with the exact deliveryItemId to review.',
      input: DispatchInputSchema,
      async execute(value, { signal, toolOccurrence }) {
        signal.throwIfAborted();
        try {
          const request = requestId('goal.task.dispatch', toolOccurrence);
          return succeeded(
            await dispatch(value as z.output<typeof DispatchInputSchema>, request, signal)
          );
        } catch (error) {
          signal.throwIfAborted();
          logRedactedErrorCause('assistant_tool_failed', error);
          return failed(
            error instanceof OperationError
              ? { code: error.code, message: error.message }
              : {
                  code: 'tool_unavailable',
                  message:
                    'Read the Goal before you try again. A missing result does not prove that no Task started; the same call again starts no second Worker.',
                }
          );
        }
      },
    },
    createOperationTool('agent.list', {
      bound: [],
      values: () => ({}),
      invoke: async (_id, _value, signal) => {
        const listed = (await asCoordinator('agent.list', signal)) as {
          readonly items?: readonly ({ readonly id: string } & Record<string, unknown>)[];
        };
        if (!Array.isArray(listed?.items)) return listed;
        const snapshot = services.runtimeConfig.current();
        return {
          ...listed,
          items: listed.items.map((agent) => ({
            ...agent,
            requiredDelegationRights: agentRequiredPlanRights(snapshot, workspaceId, agent.id),
            optionalDelegationRights: agentOptionalPlanRights(snapshot, workspaceId, agent.id),
          })),
        };
      },
    }),
    ...TASK_READS.map((id) =>
      createOperationTool(id, {
        bound: ['workspaceId'],
        values: () => ({ workspaceId }),
        invoke: async (_id, value, signal) => {
          const threads = await taskThreads(signal);
          const { threadId: asked } = value as { readonly threadId?: string };
          if (asked !== undefined && !threads.has(asked)) throw notOfThisGoal();
          const answer = await invoke(id, value, {
            kind: 'public',
            actor,
            delivery: 'model',
            signal,
            queryContext: { threadId, turnId },
          });
          if (id === 'artifact.read') {
            const { origin } = z
              .looseObject({ origin: z.looseObject({ threadId: z.string().optional() }) })
              .parse(answer);
            if (!origin.threadId || !threads.has(origin.threadId)) throw notOfThisGoal();
          }
          return answer;
        },
      })
    ),
  ];
}
