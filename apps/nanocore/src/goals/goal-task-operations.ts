import {
  deriveEntityId,
  GoalTaskRoleSchema,
  type Item,
  ItemIdSchema,
  PolicyDelegationV1Schema,
  PolicyResourceV1Schema,
  RequestIdSchema,
  ThreadIdSchema,
  type Turn,
  TurnIdSchema,
  TurnStatusSchema,
  WorkspaceIdSchema,
} from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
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
import { mayUseThreadForDestination } from '../history/source-lineage-read.js';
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
import {
  markAgentDeliveryRefusedInTx,
  readAgentDeliveryInTx,
  rebindQueuedAgentDeliveryInTx,
  recordAgentDeliveryInTx,
} from '../turns/agent-delivery-operations.js';
import {
  activeGoalDecisionsInTx,
  assertDispatchAllowedByBoard,
  latestCardSummaryInTx,
  verifiedCardPath,
} from './goal-board-check.js';
import {
  isCardArchived,
  isCardClosed,
  mentionOccurrenceId,
  readCard,
  readCards,
  readTaskLink,
  readTaskLinks,
  tryReadCard,
  writeTaskLink,
} from './goal-cards.js';
import { approvedDomain } from './goal-decisions.js';
import { goalContentRoot, verifyUpstreamInputInTx } from './goal-evidence.js';
import { goalResults, listGoalEntryItemsInTx } from './goal-results.js';
import { requireTaskGrant } from './goal-task-admission.js';
import { requireTaskTakesWork, taskKey } from './goal-task-state.js';
import { createTask, createTaskEffects } from './goal-tasks.js';

/*
 * How the Coordinator of a Goal gives one Task to a Worker, and what that Worker may use.
 *
 * The Thread, its link to the card, the Task record, the Turn and its input are one write, so a
 * crash leaves either all of them or nothing. Concurrency, DAG dependencies, exclusive claimed
 * scopes, stagnation stop, and current human delegation are re-checked inside the same transaction.
 */

const id = z.string().min(1).max(160);
const revision = z.int().nonnegative();
const caller = z.unknown().transform(parseStorageCaller);
/** On what the Coordinator decided. A change of one of them since then refuses the Task. */
const basis = {
  goalId: id,
  cardId: id,
  cardRevision: revision,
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
  role: GoalTaskRoleSchema.default('worker'),
  deliveryItemId: ItemIdSchema.nullable().default(null),
  cadenceTickAt: z.string().nullable().default(null),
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
const delegationRead = z.strictObject({
  /** What the Goal's current human delegation gives now, or null while it gives nothing. */
  domain: PolicyDelegationV1Schema.nullable(),
  /** Goal-owner verified granting intent revision (null when no delegation is active). */
  grantIntentRevision: revision.nullable(),
  /** Live verified ancestry path `[cardId, parent, ..., root]` of the target card, or null if invalid. */
  currentCardPath: z.array(id).nullable(),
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
  currentIntentRevision: revision,
  grantIntentRevision: revision.nullable(),
  currentCardPath: z.array(id).nullable(),
  responsibleUserId: z.string().min(1),
  domain: PolicyDelegationV1Schema.nullable(),
  /** The resources that the newest message of the Coordinator to this Worker names. */
  resources: z.array(PolicyResourceV1Schema),
  /** Whether the Coordinator started this very Turn, so that the delegation admitted it. */
  isGiven: z.boolean(),
  /** What is not any more as it was when the Coordinator sent the newest message to this Worker. */
  changed: z.enum(['delegation', 'intent']).nullable(),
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
  const attempt = link.attempts.find((item) => item.turnId === handoff);
  if (!attempt) throw historyIntegrityError('goal-task-attempt');
  const card = readCard(tx, link.goalId, link.cardId).record;
  const { resources } = StructuredWorkerDelegationRequestSchema.parse(
    JSON.parse(requestText(tx, { workspaceId }, handoff))
  );
  const domain = approvedDomain(tx, row, now);
  const { delegationRevision, intentRevision } = row.goal;
  const isDelegationChanged =
    domain === null || delegationRevision === null || delegationRevision > attempt.intentRevision;
  const isOldIntent = attempt.intentRevision !== intentRevision;
  const cardsById = new Map(readCards(tx, link.goalId).map((item) => [item.cardId, item]));
  const currentCardPath = verifiedCardPath(cardsById, card.cardId);
  return {
    goalId: link.goalId,
    currentIntentRevision: intentRevision,
    grantIntentRevision: domain !== null ? delegationRevision : null,
    currentCardPath: currentCardPath ? [...currentCardPath] : null,
    responsibleUserId: row.goal.responsibleUserId,
    domain,
    resources: resources.flatMap((given) => (given.kind === 'policy' ? [given.resource] : [])),
    isGiven: turnId !== null && handoff === turnId,
    changed: isDelegationChanged ? 'delegation' : isOldIntent ? 'intent' : null,
    ended:
      isCardClosed(card) || isCardArchived(card) || card.stopping
        ? 'card'
        : taskRow.fact.state !== 'Active'
          ? 'task'
          : null,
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
 * Whether a Task of this Goal has a Worker Turn that runs or waits.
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
 * Deduplicates an identical dispatch call interrupted by a crash before the Coordinator Turn
 * completed, keyed by card revision, intent revision, role, delivery citation and cadence tick.
 */
function givenBefore(tx: StorageReadTx, input: TaskInput): StartedGoalTask | null {
  const {
    goalId,
    cardId,
    cardRevision,
    intentRevision,
    role,
    deliveryItemId,
    cadenceTickAt,
    taskThreadId,
  } = input;
  const owner = ownerOf(input);
  for (const link of readTaskLinks(tx, goalId)) {
    if (
      link.cardId !== cardId ||
      link.cardRevision !== cardRevision ||
      link.intentRevision !== intentRevision ||
      link.role !== role ||
      link.deliveryItemId !== deliveryItemId ||
      link.cadenceTickAt !== cadenceTickAt ||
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
    | 'goal_evidence_unavailable'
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
  if (isCardClosed(card) || isCardArchived(card) || card.stopping)
    return refuse('card_cancelled', 'goal-card');
  if (row.goal.intentRevision !== input.intentRevision || card.revision !== input.cardRevision)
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

/** Layered context package projection for a Worker running on one Goal Task Thread. */
export interface GoalTaskContextView {
  readonly goalId: string;
  readonly goalThreadId: string;
  readonly intent: string;
  readonly intentRevision: number;
  readonly card: {
    readonly cardId: string;
    readonly description: string;
    readonly acceptanceCriteria: readonly string[];
    readonly disposition: string;
    readonly line: string | null;
    readonly wave: string | null;
    readonly labels: readonly string[];
    readonly parentCardId: string | null;
    readonly parentIntent: string | null;
    readonly dependsOn: readonly string[];
    readonly designatedKnowledgePages: readonly string[];
    readonly revision: number;
    readonly requirementRevision: number;
  };
  readonly reviewTarget: { readonly itemId: string; readonly digest: string } | null;
  readonly latestSummary: {
    readonly itemId: string;
    readonly body: string;
    readonly cardRevision: number;
    readonly requirementRevision: number;
  } | null;
  readonly activeDecisions: readonly {
    readonly itemId: string;
    readonly scope: string;
    readonly body: string;
  }[];
  readonly upstreamInputs: readonly (
    | {
        readonly kind: 'artifact';
        readonly artifactId: string;
        readonly artifactVersion: number;
        readonly digest: string;
        readonly sourceCardId: string | null;
        readonly sourceDeliveryItemId: string | null;
        readonly readable: boolean;
        readonly exists: boolean;
        readonly digestMatches: boolean;
      }
    | {
        readonly kind: 'item';
        readonly threadId: string;
        readonly turnId: string;
        readonly itemId: string;
        readonly digest: string;
        readonly readable: boolean;
        readonly exists: boolean;
        readonly digestMatches: boolean;
        readonly text: string | null;
        readonly turn: Pick<Turn, 'id' | 'threadId' | 'fileInputs'> | null;
      }
  )[];
}

const contextInput = z.strictObject({
  workspaceId: WorkspaceIdSchema,
  threadId: ThreadIdSchema,
  turnId: TurnIdSchema,
  caller,
});
type ContextInput = z.output<typeof contextInput>;

export const goalTaskOperations = defineOwnerStorageOperations('History', {
  /** Reads what the Goal's current delegation gives, and whether this call has given its Task already. */
  plan: {
    kind: 'read',
    op: 'history.goal.task.plan',
    families: ['workspace'],
    bindSubject: dbKeyOf,
    validateInput: (payload: unknown): TaskInput => task.parse(payload),
    validateOutput: (value: unknown) => delegationRead.parse(value),
    authorize,
    handler: ({ tx }: StorageReadContext, input: TaskInput): z.output<typeof delegationRead> => {
      const row = requireGoal(tx, input);
      const cardsById = new Map(readCards(tx, input.goalId).map((item) => [item.cardId, item]));
      const path = verifiedCardPath(cardsById, input.cardId);
      const domain = approvedDomain(tx, row, Date.now());
      return {
        domain,
        grantIntentRevision: domain !== null ? row.goal.delegationRevision : null,
        currentCardPath: path ? [...path] : null,
        given: givenBefore(tx, input),
      };
    },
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
        readTurnRow(tx, ownerOf(input), idsOf(input).turnId) ? 'key-used' : 'never-happened',
    },
    handler: (ctx: StorageWriteContext, input: DispatchInput): void => {
      const { tx, now, generation } = ctx;
      const {
        workspaceId,
        goalId,
        cardId,
        cardRevision,
        intentRevision,
        role,
        deliveryItemId,
        cadenceTickAt,
      } = input;
      const { coordinatorTurnId, contentRoot, agentId, requestId } = input;
      const row = requireGoal(tx, input);
      const { goal } = row;
      if (!generation) throw new StorageOperationRefusalError('recovery_required');
      const nowMs = Date.parse(now);
      if (input.caller.kind !== 'user' || input.caller.userId !== goal.responsibleUserId)
        refuse('forbidden', 'goal-responsible-person');
      requireTaskGrant(tx, row, cardId, agentId, nowMs);
      const cardRow = readCard(tx, goalId, cardId);
      const card = cardRow.record;
      assertDispatchAllowedByBoard(tx, row, card, nowMs, { role, contentRoot });
      if (!input.hasRoom && hasWork(tx, input)) refuse('scheduler_queue_full', 'goal-task-room');
      const owner = ownerOf(input);
      const writer = { tx, now, owner, contentRoot, requestId, generation };
      const { threadId, turnId } = idsOf(input);
      const cards = readCards(tx, goalId);
      const allCardsById = new Map(cards.map((item) => [item.cardId, item]));
      const links = readTaskLinks(tx, goalId);
      const results = goalResults(tx, goal, cards, links, links, contentRoot);
      const candidate = results.current(card);
      if (
        role === 'reviewer'
          ? !candidate || candidate.itemId !== deliveryItemId
          : deliveryItemId !== null
      ) {
        throw new StorageOperationRefusalError('revision_conflict');
      }
      const existingCardLinks = links.filter((item) => item.cardId === cardId);
      const existingLink = input.taskThreadId
        ? existingCardLinks.find((item) => item.threadId === input.taskThreadId)
        : undefined;
      const latestPrior = existingCardLinks.reduce<(typeof existingCardLinks)[number] | null>(
        (best, item) => (!best || item.taskSequence > best.taskSequence ? item : best),
        null
      );
      if (input.taskThreadId && !existingLink)
        throw new StorageOperationRefusalError('revision_conflict');
      const attempt = {
        turnId,
        continuesTurnId: existingLink?.turnId ?? null,
        dependencies: results.dependencies(card),
        taskSequence: (latestPrior?.taskSequence ?? 0) + 1,
        cardRevision,
        intentRevision,
        role,
        deliveryItemId,
        requirementRevision: card.requirementRevision,
        cadenceTickAt,
      };
      const pinnedInputs = results.inputs(card, attempt);
      const link = {
        goalId,
        cardId,
        threadId,
        ...attempt,
        attempts: [...(existingLink?.attempts ?? []), attempt],
      };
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
      // Point 25: every pinned upstream input (Artifact version or Item + message files) must exist,
      // match its recorded digest, and be readable for this destination Task Thread before start.
      for (const pin of pinnedInputs) {
        const verified = verifyUpstreamInputInTx(tx, workspaceId, pin, input.caller, {
          contentRoot,
          cardsById: allCardsById,
          destination: { output: thread.thread, isForEveryMember: false },
        });
        if (!verified.readable || !verified.exists || !verified.digestMatches) {
          refuse('goal_evidence_unavailable', 'goal-task-upstream-input');
        }
      }
      const coordinatorActor = triggerActorOf(input);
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
        goalHandoff: { turnId },
        createdAt: now,
        completedAt: now,
      };
      putItems(writer, coordinatorTurnId, [handoff]);

      // Handoff delivery of open stable card-role mentions (Point 6 / Finding 7):
      // unresolved mentions waiting on this card/role move cleanly to the new active holder once.
      const cardEntryThreads = [goal.threadId, ...links.map((item) => item.threadId)];
      const mentionRoleKey = role === 'reviewer' ? 'reviewer' : 'holder';
      for (const entryItem of listGoalEntryItemsInTx(tx, workspaceId, goalId, cardEntryThreads)) {
        const goalEntry = entryItem.goalEntry;
        if (!goalEntry || goalEntry.kind === 'unknown') continue;
        const sourceThread = readThreadRow(tx, owner, entryItem.threadId)?.thread;
        if (!sourceThread) continue;
        for (const mention of goalEntry.mentions ?? []) {
          if (
            mention.kind !== 'card-role' ||
            mention.cardId !== cardId ||
            mention.role !== mentionRoleKey
          )
            continue;
          const occurrenceId = mentionOccurrenceId(entryItem.id, mention);
          const existingDelivery = readAgentDeliveryInTx(tx, occurrenceId);
          if (existingDelivery?.state === 'delivered' || existingDelivery?.state === 'refused') {
            continue;
          }
          const canReadSource = mayUseThreadForDestination(sourceThread, input.caller, {
            output: thread.thread,
            isForEveryMember: false,
          });
          if (existingDelivery?.state === 'queued') {
            if (!canReadSource) {
              markAgentDeliveryRefusedInTx(tx, now, occurrenceId, 'source_not_readable');
            } else if (
              existingDelivery.recipientThreadId !== threadId ||
              existingDelivery.recipientAgentId !== agentId
            ) {
              rebindQueuedAgentDeliveryInTx(tx, now, occurrenceId, {
                recipientThreadId: threadId,
                recipientAgentId: agentId,
                expectedGeneration: generation,
              });
            }
            continue;
          }
          const contentDigest = `sha256:${sha256CanonicalJson({ itemId: entryItem.id, goalEntry })}`;
          const contentText =
            'body' in goalEntry && goalEntry.body
              ? goalEntry.body
              : `Goal ${goalEntry.kind} (${entryItem.id})`;
          recordAgentDeliveryInTx(
            tx,
            now,
            {
              occurrenceId,
              workspaceId,
              recipientThreadId: threadId,
              recipientAgentId: agentId,
              expectedGeneration: generation,
              source: {
                kind: 'mention',
                sourceRef: `item:${entryItem.id}`,
                actor: goalEntry.author,
              },
              contentRef: `item:${entryItem.id}`,
              contentDigest,
              contentText,
              untrustedContext: false,
              authorizationRef: {
                ownerKind: 'work-item',
                targetId: entryItem.id,
              },
            },
            canReadSource
              ? { state: 'queued', deliveryMode: 'next-input' }
              : { state: 'refused', refusalReason: 'source_not_readable' }
          );
        }
      }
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
  /**
   * Layered Goal context for a Worker Thread (own header, parent intent, latest readable summary,
   * active non-superseded decisions, waiting mentions/reports, and resolved upstream inputs).
   * Never includes sibling card entry streams. Returns null for non-Goal Threads.
   */
  context: {
    kind: 'read',
    op: 'history.goal.task.context',
    families: ['workspace'],
    bindSubject: dbKeyOf,
    validateInput: (payload: unknown): ContextInput => contextInput.parse(payload),
    validateOutput: (value: unknown): GoalTaskContextView | null =>
      value as GoalTaskContextView | null,
    authorize: (ctx: StorageReadContext, input: ContextInput) =>
      input.caller.kind === 'core'
        ? { allowed: true as const, grant: input.caller }
        : authorizeWorkspaceCaller(ctx, input.workspaceId, input.caller),
    handler: (
      { tx, dataRoot }: StorageReadContext,
      input: ContextInput
    ): GoalTaskContextView | null => {
      const link = readTaskLink(tx, input.threadId);
      if (!link) return null;
      const row = readGoal(tx, { workspaceId: input.workspaceId, goalId: link.goalId });
      if (!row) return null;
      const card = tryReadCard(tx, link.goalId, link.cardId)?.record;
      if (!card) return null;
      const { goal } = row;
      const owner = ownerOf(input);
      const taskThread = readThreadRow(tx, owner, input.threadId)?.thread;
      if (
        !taskThread ||
        !mayReadThreadRecord(taskThread, input.caller) ||
        link.turnId !== input.turnId
      )
        throw new StorageOperationRefusalError('not_found');
      const canReadThread = (tid: string): boolean => {
        const thread = readThreadRow(tx, owner, tid)?.thread;
        return !!thread && mayUseThreadForDestination(thread, input.caller, { output: taskThread });
      };
      if (!canReadThread(goal.threadId)) throw new StorageOperationRefusalError('not_found');
      const parent = card.parentCardId
        ? (tryReadCard(tx, link.goalId, card.parentCardId)?.record ?? null)
        : null;
      // Recheck at packaging as well for links admitted before relation validation.
      const parentCard = parent?.disposition === 'proposed' ? null : parent;
      const cardTaskThreads = readTaskLinks(tx, link.goalId)
        .filter((item) => item.cardId === card.cardId)
        .map((item) => item.threadId);
      const readableOwnThreads = [goal.threadId, ...cardTaskThreads].filter(canReadThread);
      const summaryItem = latestCardSummaryInTx(
        tx,
        input.workspaceId,
        link.goalId,
        card,
        readableOwnThreads
      );
      const decisionItems = activeGoalDecisionsInTx(
        tx,
        input.workspaceId,
        link.goalId,
        readableOwnThreads,
        { line: card.line, cardId: card.cardId }
      );
      const allCardsById = new Map(readCards(tx, link.goalId).map((c) => [c.cardId, c]));
      const contentRoot = goalContentRoot(dataRoot, input.workspaceId);
      const results = goalResults(
        tx,
        goal,
        [...allCardsById.values()],
        undefined,
        undefined,
        contentRoot
      );
      const upstreamInputs: GoalTaskContextView['upstreamInputs'] = results
        .inputs(card, link)
        .map((pin) => {
          const verified = verifyUpstreamInputInTx(tx, input.workspaceId, pin, input.caller, {
            contentRoot,
            cardsById: allCardsById,
            destination: { output: taskThread, isForEveryMember: false },
          });
          if (pin.kind === 'artifact') {
            return {
              kind: 'artifact' as const,
              artifactId: pin.artifactId,
              artifactVersion: pin.artifactVersion,
              digest: pin.digest,
              sourceCardId: pin.sourceCardId,
              sourceDeliveryItemId: pin.sourceDeliveryItemId,
              readable: verified.readable,
              exists: verified.exists,
              digestMatches: verified.digestMatches,
            };
          }
          return {
            kind: 'item' as const,
            threadId: pin.threadId,
            turnId: pin.turnId,
            itemId: pin.itemId,
            digest: pin.digest,
            readable: verified.readable,
            exists: verified.exists,
            digestMatches: verified.digestMatches,
            text: verified.text,
            turn: verified.turn,
          };
        });
      return {
        goalId: goal.goalId,
        goalThreadId: goal.threadId,
        intent: goal.intent,
        intentRevision: goal.intentRevision,
        card: {
          cardId: card.cardId,
          description: card.description,
          acceptanceCriteria: card.acceptanceCriteria,
          disposition: card.disposition,
          line: card.line,
          wave: card.wave,
          labels: card.labels,
          parentCardId: parentCard?.cardId ?? null,
          parentIntent: parentCard?.description ?? null,
          dependsOn: card.dependsOn,
          designatedKnowledgePages: card.designatedKnowledgePages,
          revision: card.revision,
          requirementRevision: card.requirementRevision,
        },
        reviewTarget:
          link.role === 'reviewer'
            ? (upstreamInputs.flatMap((pin) =>
                pin.kind === 'item' &&
                pin.itemId === link.deliveryItemId &&
                pin.readable &&
                pin.exists &&
                pin.digestMatches
                  ? [{ itemId: pin.itemId, digest: pin.digest }]
                  : []
              )[0] ?? null)
            : null,
        latestSummary: summaryItem
          ? {
              itemId: summaryItem.item.id,
              body: summaryItem.entry.body,
              cardRevision: summaryItem.entry.cardRevision,
              requirementRevision: summaryItem.entry.requirementRevision,
            }
          : null,
        activeDecisions: decisionItems.flatMap((item) =>
          item.goalEntry?.kind === 'decision'
            ? [{ itemId: item.id, scope: item.goalEntry.scope, body: item.goalEntry.body }]
            : []
        ),
        upstreamInputs,
      };
    },
  },
});
