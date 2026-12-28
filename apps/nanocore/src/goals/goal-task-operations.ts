import {
  deriveEntityId,
  type Item,
  PolicyDelegationV1Schema,
  PolicyResourceV1Schema,
  RequestIdSchema,
  ThreadIdSchema,
  TurnIdSchema,
  TurnStatusSchema,
  WorkspaceIdSchema,
} from '@openkit/protocol';
import { z } from 'zod';
import { appendAuditEvent, prepareAuditEvent } from '../audit-events.js';
import { resolveDelegatedBy } from '../auth/audit-attribution.js';
import { GOAL_COORDINATOR_AGENT_ID, isCoordinatorTurn } from '../history/core-run-turns.js';
import { putItems } from '../history/history-items.js';
import {
  historyIntegrityError,
  listThreadTurnRows,
  readActiveTurnRow,
  readItemEntry,
  readThreadRow,
  readTurnRow,
  type TurnMetadata,
} from '../history/history-records.js';
import { createThread } from '../history/history-turns.js';
import {
  admitWorkerTurn,
  admitWorkerTurnEffects,
  parseWorkerTurnFacts,
  type WorkerTurnFacts,
  workerInputId,
} from '../history/turn-command-operations.js';
import { StructuredWorkerDelegationRequestSchema } from '../internal-agents/delegation.js';
import {
  defineOwnerStorageOperations,
  type StorageAuthorityDecision,
  StorageOperationRefusalError,
  type StorageReadContext,
  type StorageReadTx,
  type StorageWriteContext,
} from '../storage/core-write-operation-table.js';
import { type GoalRow, goalState, readGoal } from '../storage/lifecycle-bindings-agents.js';
import { readTask } from '../storage/lifecycle-bindings-tasks.js';
import type { LifecycleEffect } from '../storage/lifecycle-commit-p03.js';
import {
  authorizeWorkspaceCaller,
  mayReadThreadRecord,
  parseStorageCaller,
  type StorageCaller,
} from '../storage/storage-caller.js';
import { readCard, readTaskLink, readTaskLinks, writeTaskLink } from './goal-cards.js';
import { approvedDomain, consumeGoalWorkGrantInTx } from './goal-decisions.js';
import { requireTaskTakesWork, taskKey } from './goal-task-state.js';
import { createTask, createTaskEffects } from './goal-tasks.js';

/*
 * How the Coordinator of a Goal gives one Task to a Worker, and what that Worker may use.
 *
 * The Thread, its link to the card, the Task record, the Turn and its input are one write, so a crash
 * leaves either all of them or nothing. Execution takes the Turn over after the commit, as it does
 * for a Turn that a person starts.
 */

const id = z.string().min(1).max(160);
const revision = z.int().nonnegative();
const caller = z.unknown().transform(parseStorageCaller);
/** On what the Coordinator decided. A change of one of them since then refuses the Task. */
const basis = {
  goalId: id,
  cardId: id,
  cardRevision: revision,
  planVersionId: id,
  intentRevision: revision,
};
const task = z.strictObject({
  workspaceId: WorkspaceIdSchema,
  caller,
  ...basis,
  /** The Thread of the Goal, and the running Turn in it. */
  threadId: ThreadIdSchema,
  coordinatorTurnId: TurnIdSchema,
  /** The Task Thread that gets a next message, or null for a new Task. */
  taskThreadId: ThreadIdSchema.nullable(),
  agentId: id,
  text: z.string().min(1),
});
type TaskInput = z.output<typeof task>;

interface DispatchInput extends TaskInput {
  readonly requestId: string;
  readonly contentRoot: string;
  /** The name of a new Task Thread. */
  readonly name: string;
  readonly facts: WorkerTurnFacts;
  /** Whether one more Turn can wait on this server. */
  readonly hasRoom: boolean;
}

const started = z.strictObject({
  threadId: ThreadIdSchema,
  turnId: TurnIdSchema,
  /** It is `pending` until Execution has the Turn. */
  status: TurnStatusSchema,
  /** The model that the Worker starts with. */
  modelId: z.string().nullable(),
  /** Whether no other Task of the Goal has a Worker Turn that runs or waits. */
  isOnlyWork: z.boolean(),
});
export type StartedGoalTask = z.output<typeof started>;
const plan = z.strictObject({
  /** What the approved Plan gives now, or null while it gives nothing. */
  domain: PolicyDelegationV1Schema.nullable(),
  /** The Task that this same call has given already. */
  given: started.nullable(),
});

const workerScope = z.strictObject({
  workspaceId: WorkspaceIdSchema,
  caller,
  threadId: ThreadIdSchema,
  turnId: TurnIdSchema.nullable(),
});
type WorkerScope = z.output<typeof workerScope>;
const taskScope = z.strictObject({
  goalId: id,
  responsibleUserId: z.string().min(1),
  domain: PolicyDelegationV1Schema.nullable(),
  /** The resources that the newest message of the Coordinator to this Worker names. */
  resources: z.array(PolicyResourceV1Schema),
  /** Whether the Coordinator started this very Turn, so that the Plan admitted it. */
  isGiven: z.boolean(),
  /** What is not any more as it was when the Coordinator sent the newest message to this Worker. */
  changed: z.enum(['plan', 'intent']).nullable(),
  /** Whether the Goal Card or the Task has already started stopping or ended. */
  ended: z.enum(['task', 'card']).nullable(),
});
/** What limits the Worker of a Task beside its own setup and the rights of the person. */
export type GoalTaskScope = z.output<typeof taskScope>;

/**
 * Reads the current Goal Task scope inside an existing Workspace read transaction, or null when the
 * Thread does not belong to a Goal Task. Pass `turnId: null` before a continuation Turn exists.
 */
export function readGoalTaskScopeInTx(
  tx: StorageReadTx,
  {
    workspaceId,
    threadId,
    turnId,
    now = Date.now(),
  }: {
    readonly workspaceId: string;
    readonly threadId: string;
    readonly turnId: string | null;
    readonly now?: number;
  }
): GoalTaskScope | null {
  const link = readTaskLink(tx, threadId);
  if (!link) return null;
  const row = readGoal(tx, { workspaceId, goalId: link.goalId });
  const handoff = lastHandoff(tx, threadId, turnId);
  const taskRow = readTask(tx, taskKey(workspaceId, threadId));
  if (!row || !handoff || !taskRow) throw historyIntegrityError('goal-task-scope');
  const card = readCard(tx, link.goalId, link.cardId).record;
  const { resources } = StructuredWorkerDelegationRequestSchema.parse(
    JSON.parse(requestText(tx, { workspaceId }, handoff))
  );
  const { activePlanVersionId, intentRevision } = row.goal;
  const isOldIntent = link.intentRevision !== intentRevision;
  return {
    goalId: link.goalId,
    responsibleUserId: row.goal.responsibleUserId,
    domain: approvedDomain(tx, row, now),
    resources: resources.flatMap((given) => (given.kind === 'policy' ? [given.resource] : [])),
    isGiven: turnId !== null && handoff === turnId,
    changed: link.planVersionId !== activePlanVersionId ? 'plan' : isOldIntent ? 'intent' : null,
    ended:
      card.cancelled || card.stopping ? 'card' : taskRow.fact.state !== 'Active' ? 'task' : null,
  };
}

const ownerOf = ({ workspaceId }: { readonly workspaceId: string }) => ({
  kind: 'workspace' as const,
  workspaceId,
});
const dbKeyOf = ({ workspaceId }: { readonly workspaceId: string }) => `workspace:${workspaceId}`;
/** The Item in the Turn of the Coordinator that shows a Task Turn. It tells who asked for the Turn. */
const handoffItemId = (turnId: string) => deriveEntityId('it', ['goal-task-handoff', turnId]);
const isHandoff = (tx: StorageReadTx, turnId: string) =>
  tx.get(
    `SELECT 1 FROM control_product_entries WHERE id = ? AND kind = 'item'`,
    handoffItemId(turnId)
  ) !== undefined;

/** The newest Turn that the Coordinator started in a Task Thread, up to a Turn of that Thread. */
function lastHandoff(tx: StorageReadTx, threadId: string, upTo: string | null): string | null {
  const turns = tx.all<{ readonly id: string }>(
    `SELECT id FROM control_turns WHERE thread_id = ?
       AND (? IS NULL OR admission_order <= (SELECT admission_order FROM control_turns WHERE id = ?))
     ORDER BY admission_order DESC`,
    threadId,
    upTo,
    upTo
  );
  return turns.find(({ id }) => isHandoff(tx, id))?.id ?? null;
}

/** What the Coordinator asked in one Turn of a Task Thread. */
function requestText(tx: StorageReadTx, scope: { workspaceId: string }, turnId: string): string {
  const entry = readItemEntry(tx, ownerOf(scope), workerInputId(turnId))?.entry;
  if (!entry || !('value' in entry) || entry.value.type !== 'user-message')
    throw historyIntegrityError('goal-task-request');
  return entry.value.text;
}

/**
 * Whether a Task of this Goal has a Worker Turn that runs or waits. The end of that Turn wakes the
 * Coordinator, and nothing else does while the Goal itself does not change.
 */
const hasWork = (tx: StorageReadTx, input: TaskInput, except: string | null = null): boolean =>
  readTaskLinks(tx, input.goalId).some(
    ({ threadId }) => threadId !== except && readActiveTurnRow(tx, ownerOf(input), threadId)
  );

const startedTask = (
  tx: StorageReadTx,
  input: TaskInput,
  { id, threadId, status, logicalModelId }: TurnMetadata
): StartedGoalTask => ({
  threadId,
  turnId: id,
  status,
  modelId: logicalModelId ?? null,
  isOnlyWork: !hasWork(tx, input, threadId),
});

/**
 * The Task that this same call has given before, or null.
 *
 * A Turn of the Coordinator that a crash cut off can have given work without learning of it, and the
 * next Turn then asks for the same. Once a later Turn has completed, the Coordinator knows of the
 * Task, and the same words ask for new work.
 */
function givenBefore(tx: StorageReadTx, input: TaskInput): StartedGoalTask | null {
  const { goalId, cardId, cardRevision, planVersionId, intentRevision, taskThreadId } = input;
  const owner = ownerOf(input);
  for (const link of readTaskLinks(tx, goalId)) {
    if (
      link.cardId !== cardId ||
      link.cardRevision !== cardRevision ||
      link.planVersionId !== planVersionId ||
      link.intentRevision !== intentRevision ||
      (taskThreadId !== null && link.threadId !== taskThreadId)
    )
      continue;
    const turnId = lastHandoff(tx, link.threadId, null);
    const turn = turnId && readTurnRow(tx, owner, turnId)?.turn;
    const giver = turnId && readItemEntry(tx, owner, handoffItemId(turnId))?.turnId;
    if (
      turn &&
      giver &&
      turn.agentId === input.agentId &&
      requestText(tx, input, turn.id) === input.text &&
      !hasCompletedSince(tx, owner, input.threadId, giver)
    )
      return startedTask(tx, input, turn);
  }
  return null;
}

/** Whether this Turn of the Coordinator, or a later one, has completed. */
const hasCompletedSince = (
  tx: StorageReadTx,
  owner: ReturnType<typeof ownerOf>,
  threadId: string,
  turnId: string
): boolean => {
  const turns = listThreadTurnRows(tx, owner, threadId);
  const since = turns.find((row) => row.turn.id === turnId)?.admissionOrder;
  if (since === undefined) return false;
  return turns.some(
    (row) =>
      row.state === 'Completed' &&
      row.turn.agentId === GOAL_COORDINATOR_AGENT_ID &&
      row.admissionOrder >= since
  );
};

const refuse = (
  code:
    | 'not_found'
    | 'revision_conflict'
    | 'goal_not_active'
    | 'card_cancelled'
    | 'forbidden'
    | 'scheduler_queue_full',
  check: string
): never => {
  throw new StorageOperationRefusalError(code, { owner: 'History', check, stage: 'load' });
};

/** The Goal, while its Coordinator may give out this work. Refuses when what it read has changed. */
function requireGoal(tx: StorageReadTx, input: TaskInput): GoalRow {
  const { workspaceId, threadId, goalId, coordinatorTurnId, taskThreadId } = input;
  const row = readGoal(tx, { workspaceId, goalId });
  if (!row || row.goal.threadId !== threadId) return refuse('not_found', 'goal');
  const turn = readActiveTurnRow(tx, ownerOf(input), threadId);
  if (turn?.turn.id !== coordinatorTurnId || turn.state !== 'Running')
    return refuse('forbidden', 'goal-coordinator-turn');
  if (!isCoordinatorTurn(tx, coordinatorTurnId))
    return refuse('forbidden', 'goal-coordinator-turn');
  if (goalState(row) !== 'Active') return refuse('goal_not_active', 'goal-task');
  const card = readCard(tx, goalId, input.cardId).record;
  if (card.cancelled || card.stopping) return refuse('card_cancelled', 'goal-card');
  if (
    row.goal.activePlanVersionId !== input.planVersionId ||
    row.goal.intentRevision !== input.intentRevision ||
    card.revision !== input.cardRevision
  )
    return refuse('revision_conflict', 'goal-task-basis');
  if (taskThreadId !== null) {
    const link = readTaskLink(tx, taskThreadId);
    if (link?.goalId !== goalId || link.cardId !== input.cardId)
      return refuse('not_found', 'goal-task-thread');
    requireTaskTakesWork(tx, workspaceId, taskThreadId);
  }
  return row;
}

/** The Coordinator works for the responsible person, so that person is the caller. */
function authorize(ctx: StorageReadContext, input: TaskInput) {
  const thread = readThreadRow(ctx.tx, ownerOf(input), input.threadId)?.thread;
  if (input.caller.kind !== 'user' || !thread || !mayReadThreadRecord(thread, input.caller))
    return refuse('not_found', 'goal');
  return authorizeWorkspaceCaller(ctx, input.workspaceId, input.caller);
}

const idsOf = ({ requestId, taskThreadId }: DispatchInput) => ({
  threadId: taskThreadId ?? deriveEntityId('th', ['goal.task.dispatch', requestId]),
  turnId: deriveEntityId('tu', ['goal.task.dispatch', requestId]),
});
const triggerActorOf = ({ caller }: DispatchInput) => ({
  kind: 'agent' as const,
  id: GOAL_COORDINATOR_AGENT_ID,
  responsibleUserId: caller.kind === 'user' ? caller.userId : null,
});

const admission = z.looseObject({
  requestId: RequestIdSchema,
  contentRoot: z.string().min(1),
  name: z.string().min(1).max(100),
  facts: z.unknown(),
  hasRoom: z.boolean(),
});

export const goalTaskOperations = defineOwnerStorageOperations('History', {
  /** Reads what the approved Plan gives, and whether this call has given its Task already. */
  plan: {
    kind: 'read',
    op: 'history.goal.task.plan',
    families: ['workspace'],
    bindSubject: dbKeyOf,
    validateInput: (payload: unknown): TaskInput => task.parse(payload),
    validateOutput: (value: unknown) => plan.parse(value),
    authorize,
    handler: ({ tx }: StorageReadContext, input: TaskInput): z.output<typeof plan> => ({
      domain: approvedDomain(tx, requireGoal(tx, input), Date.now()),
      given: givenBefore(tx, input),
    }),
  },
  /** Starts a Task, or gives one that exists its next message. No Worker runs yet. */
  dispatch: {
    kind: 'write',
    op: 'history.goal.task.dispatch',
    families: ['workspace'],
    lifecycleObjects: ['Task', 'Agent', 'Turn', 'Item', 'Gate'],
    bindSubject: dbKeyOf,
    validateInput: (payload: unknown): DispatchInput => {
      const { requestId, contentRoot, name, facts, hasRoom, ...given } = admission.parse(payload);
      const input = task.parse(given);
      const parsed = parseWorkerTurnFacts(facts);
      if (parsed.text !== input.text || parsed.agentId !== input.agentId)
        return refuse('revision_conflict', 'goal-task-facts');
      return { ...input, requestId, contentRoot, name, facts: parsed, hasRoom };
    },
    validateOutput: (value: unknown) => started.parse(value),
    authorize,
    effects: ({ tx, generation }: StorageReadContext, input: DispatchInput): LifecycleEffect[] => {
      requireGoal(tx, input);
      const { threadId, turnId } = idsOf(input);
      if (!generation) throw new StorageOperationRefusalError('recovery_required');
      return [
        ...(input.taskThreadId ? [] : createTaskEffects(input.workspaceId, threadId, generation)),
        ...admitWorkerTurnEffects(
          { tx, owner: ownerOf(input), contentRoot: input.contentRoot },
          { id: turnId, threadId, triggerActor: triggerActorOf(input) },
          input.facts
        ),
        { object: 'Item', subjectKey: { id: handoffItemId(turnId) }, endsIn: ['Complete'] },
      ];
    },
    answer: {
      requested: (_ctx: StorageReadContext, input: DispatchInput) => idsOf(input).turnId,
      key: ({ turnId }: StartedGoalTask) => turnId,
      project: (tx: StorageReadTx, input: DispatchInput): StartedGoalTask => {
        const { turnId, threadId } = idsOf(input);
        const turn = readTurnRow(tx, ownerOf(input), turnId)?.turn;
        if (turn?.threadId !== threadId) throw historyIntegrityError('goal-task-turn');
        return startedTask(tx, input, turn);
      },
    },
    receipt: {
      mode: 'required',
      commandName: 'goal.task.dispatch',
      keyFromInput: (input: DispatchInput) => {
        const { caller, requestId, contentRoot: _root, facts: _facts, ...given } = input;
        const { hasRoom: _hasRoom, ...semanticInput } = given;
        const { workspaceId } = input;
        return {
          requestId,
          scope: { workspaceId, actorId: caller.kind === 'user' ? caller.userId : '' },
          semanticInput,
          responseKind: 'turn',
          responseId: idsOf(input).turnId,
        };
      },
      authorizeReplay: authorize,
      checkPriorEffectOnMiss: (tx: StorageReadTx, input: DispatchInput) =>
        // The Turn keeps what admission decided, not every field of the request.
        readTurnRow(tx, ownerOf(input), idsOf(input).turnId) ? 'key-used' : 'never-happened',
    },
    handler: (ctx: StorageWriteContext, input: DispatchInput): void => {
      const { tx, now, generation } = ctx;
      const { workspaceId, goalId, cardId, cardRevision, planVersionId, intentRevision } = input;
      const { coordinatorTurnId, contentRoot, agentId, requestId } = input;
      const row = requireGoal(tx, input);
      const { goal } = row;
      if (!generation) throw new StorageOperationRefusalError('recovery_required');
      // The domain of one Plan version never changes, so only its time or finite uses can end since `plan`.
      const domain = approvedDomain(tx, row, Date.parse(now));
      if (!domain) {
        refuse('goal_not_active', 'goal-domain');
        return;
      }
      // Without other work nothing would wake the Coordinator to ask again, so such a Task always waits.
      if (!input.hasRoom && hasWork(tx, input)) refuse('scheduler_queue_full', 'goal-task-room');
      const owner = ownerOf(input);
      const writer = { tx, now, owner, contentRoot, requestId, generation };
      const { threadId, turnId } = idsOf(input);
      const coordinatorActor = triggerActorOf(input);
      if (domain.lifetime.uses !== undefined) {
        consumeGoalWorkGrantInTx(tx, {
          row,
          now,
          actor: coordinatorActor,
          requestId,
          turnId,
          threadId,
        });
      }
      const link = { goalId, cardId, threadId, planVersionId, cardRevision, intentRevision };
      if (input.taskThreadId) writeTaskLink(tx, link);
      else {
        createThread(writer, {
          id: threadId,
          owner,
          entryPath: 'conversation',
          name: input.name,
          preview: input.name,
          status: 'active',
          visibility: 'workspace',
          threadSource: 'worker',
          parentThreadId: goal.threadId,
          createdAt: now,
          updatedAt: now,
        });
        createTask(writer, workspaceId, link);
      }
      const thread = readThreadRow(tx, owner, threadId);
      if (!thread) throw historyIntegrityError('goal-task-thread');
      const coordinatorDelegatedBy = resolveDelegatedBy({
        kind: 'direct',
        actor: coordinatorActor,
      });
      admitWorkerTurn(
        writer,
        thread,
        {
          id: turnId,
          triggerActor: coordinatorActor,
          ...(coordinatorDelegatedBy ? { delegatedBy: coordinatorDelegatedBy } : {}),
          triggerSource: { kind: 'handoff', summary: 'Task Worker handoff.' },
        },
        input.facts
      );
      const handoff: Item = {
        id: handoffItemId(turnId),
        owner,
        threadId: goal.threadId,
        turnId: coordinatorTurnId,
        type: 'agent-handoff',
        status: 'completed',
        fromAgentId: GOAL_COORDINATOR_AGENT_ID,
        toAgentId: agentId,
        reason: `Work directed to Thread ${threadId}.`,
        createdAt: now,
        completedAt: now,
      };
      putItems(writer, coordinatorTurnId, [handoff]);
      const dispatchActor = {
        kind: 'agent' as const,
        id: GOAL_COORDINATOR_AGENT_ID,
        responsibleUserId: goal.responsibleUserId,
      };
      const dispatchDelegatedBy = resolveDelegatedBy({ kind: 'direct', actor: dispatchActor });
      appendAuditEvent(
        tx,
        prepareAuditEvent({
          actor: dispatchActor,
          ...(dispatchDelegatedBy ? { delegatedBy: dispatchDelegatedBy } : {}),
          workspaceId,
          threadId,
          turnId,
          resource: goalId,
          requestId,
          category: 'command',
          action: 'goal.task.dispatch',
          outcome: 'succeeded',
          summary: 'The Coordinator gave work to a Worker.',
          now: new Date(now),
        })
      );
    },
  },
  /** What a Worker may use because of its Goal, or null for a Worker that works for no Goal. */
  scope: {
    kind: 'read',
    op: 'history.goal.task.scope',
    families: ['workspace'],
    bindSubject: dbKeyOf,
    validateInput: (payload: unknown): WorkerScope => workerScope.parse(payload),
    validateOutput: (value: unknown) => taskScope.nullable().parse(value),
    authorize: (_ctx: unknown, { caller }: WorkerScope): StorageAuthorityDecision<StorageCaller> =>
      caller.kind === 'core'
        ? { allowed: true, grant: caller }
        : { allowed: false, refusal: 'forbidden' },
    handler: ({ tx }: StorageReadContext, input: WorkerScope): GoalTaskScope | null =>
      readGoalTaskScopeInTx(tx, {
        workspaceId: input.workspaceId,
        threadId: input.threadId,
        turnId: input.turnId,
      }),
  },
});
