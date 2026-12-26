import type { CascadeAffectedSummary } from '@openkit/app-api-schemas';
import {
  deriveEntityId,
  RequestIdSchema,
  ThreadIdSchema,
  TurnIdSchema,
  WorkspaceIdSchema,
} from '@openkit/protocol';
import { GoalActorContextSchema, type GoalView, GoalViewSchema } from '@openkit/protocol/retained';
import { z } from 'zod';
import { appendAuditEvent, prepareAuditEvent } from '../audit-events.js';
import { resolveDelegatedBy } from '../auth/audit-attribution.js';
import { GOAL_COORDINATOR_AGENT_ID, isCoordinatorTurn } from '../history/core-run-turns.js';
import { selectGateRow } from '../history/gate-records.js';
import { readActiveTurnRow, readThreadRow } from '../history/history-records.js';
import { createThread, createTurn, endTurn } from '../history/history-turns.js';
import {
  LocalCascadeAffectedSummarySchema,
  planUnfilteredCascadeInTx,
  projectCascadeForCaller,
} from '../history/work-lineage.js';
import {
  defineOwnerStorageOperations,
  StorageOperationRefusalError,
  type StorageReadContext,
  type StorageReadTx,
  type StorageWriteContext,
} from '../storage/core-write-operation-table.js';
import {
  agentScopeKey,
  type GoalFact,
  type GoalRow,
  goalState,
  isOpenGoal,
} from '../storage/lifecycle-bindings-agents.js';
import { type LifecycleEffect, runObjectFactWrite } from '../storage/lifecycle-commit-p03.js';
import {
  authorizeWorkspaceCaller,
  mayReadThreadRecord,
  parseStorageCaller,
} from '../storage/storage-caller.js';
import { changeCard, readCard } from './goal-cards.js';
import {
  completionProposal,
  proposeCompletion,
  proposeCompletionEffects,
} from './goal-completion.js';
import {
  COMPLETION_ACCEPTANCE,
  endGoalEffects,
  endGoalRequests,
  goalIntentOf,
  PLAN_APPROVAL,
  requireApprovableGoalRequest,
} from './goal-decisions.js';
import { projectGoal, visibleGoal } from './goal-owner.js';
import { planProposal, proposePlan, proposePlanEffects } from './goal-plan.js';
import { StoredGoalCardV1Schema } from './goal-retained-v1.js';
import { cancelCard, stopCardEffects, stopGoal } from './goal-stop.js';

const id = z.string().min(1).max(160);
const text = z.string().trim().min(1).max(16000);
const revision = z.int().nonnegative();
const cascadeAuth = {
  modelRole: z.enum(['coordinator', 'worker', 'other']).nullable(),
  confirmCascadeDigest: z
    .string()
    .regex(/^sha256:[0-9a-f]{64}$/)
    .optional(),
};
const GoalViewWithAffectedSchema = GoalViewSchema.extend({
  affected: LocalCascadeAffectedSummarySchema.optional(),
});
type GoalCommandResult = GoalView & { readonly affected?: CascadeAffectedSummary | undefined };
const scope = { workspaceId: WorkspaceIdSchema, caller: z.unknown().transform(parseStorageCaller) };
const lookup = z.strictObject({ ...scope, threadId: ThreadIdSchema, goalId: id.optional() });
type Lookup = z.output<typeof lookup>;
const requestLookup = z.strictObject({
  ...scope,
  threadId: ThreadIdSchema,
  goalId: id,
  pendingRequestId: id,
  operation: z.enum([PLAN_APPROVAL, COMPLETION_ACCEPTANCE]),
});
type RequestLookup = z.output<typeof requestLookup>;
const approvalCheck = z.strictObject({ ...scope, pendingRequestId: id });
type ApprovalCheck = z.output<typeof approvalCheck>;
const coordinatorCheck = z.strictObject({
  ...scope,
  threadId: ThreadIdSchema,
  goalId: id,
  turnId: TurnIdSchema,
});
const command = { ...scope, actor: GoalActorContextSchema, requestId: RequestIdSchema };
const address = { ...command, threadId: ThreadIdSchema, goalId: id };
/** The Coordinator does this work too. Then the command names the Turn in which it does. */
const work = { ...address, coordinatorTurnId: TurnIdSchema.optional() };
const card = { ...work, cardId: id, expectedRevision: revision };
const changes = z.discriminatedUnion('operation', [
  z.strictObject({
    ...command,
    operation: z.literal('goal.create'),
    intent: text,
    originThreadId: ThreadIdSchema.optional(),
  }),
  z.strictObject({
    ...address,
    operation: z.literal('goal.intent.revise'),
    intent: text,
    expectedRevision: revision,
  }),
  z.strictObject({
    ...work,
    operation: z.literal('goal.card.create'),
    description: text,
    priority: z.int(),
  }),
  z.strictObject({
    ...card,
    operation: z.literal('goal.card.edit'),
    description: text,
    priority: z.int(),
  }),
  z.strictObject({
    ...card,
    ...cascadeAuth,
    operation: z.literal('goal.card.cancel'),
    reason: text,
  }),
  z.strictObject({
    ...work,
    ...planProposal,
    operation: z.literal('goal.plan.propose'),
    expectedRevision: revision,
  }),
  z.strictObject({
    ...work,
    ...completionProposal,
    operation: z.literal(COMPLETION_ACCEPTANCE),
  }),
  z.strictObject({
    ...address,
    ...cascadeAuth,
    operation: z.literal('goal.cancel'),
    reason: text,
    expectedRevision: revision,
  }),
]);
export type Change = z.output<typeof changes>;
export type GoalCommand = Change['operation'];
/** The Goal that a request creates, and its Thread. */
export function createdGoalIds(requestId: string) {
  return { goalId: `g_${requestId}`, threadId: deriveEntityId('th', ['goal', requestId]) };
}
function addressOf(input: Change) {
  const { workspaceId, requestId } = input;
  return input.operation === 'goal.create'
    ? { workspaceId, ...createdGoalIds(requestId) }
    : { workspaceId, goalId: input.goalId, threadId: input.threadId };
}
function agentOf(input: Change, generation: number | undefined) {
  const { workspaceId, goalId, threadId } = addressOf(input);
  if (!generation) throw new StorageOperationRefusalError('recovery_required');
  return { threadId, scopeKey: agentScopeKey(workspaceId, generation, 'goal', goalId) };
}
function allowed(ctx: StorageReadContext, input: Change) {
  const { workspaceId, caller } = input;
  if (caller.kind !== 'user' || input.actor.userId !== caller.userId)
    throw new StorageOperationRefusalError('forbidden');
  const decision = authorizeWorkspaceCaller(ctx, workspaceId, caller);
  if (!decision.allowed) return decision;
  const owner = { kind: 'workspace' as const, workspaceId };
  const { threadId } = addressOf(input);
  const thread = readThreadRow(ctx.tx, owner, threadId)?.thread;
  if (!mayReadThreadRecord(thread ?? { id: threadId, owner }, caller))
    throw new StorageOperationRefusalError('not_found');
  if (input.operation === 'goal.create') {
    if (input.originThreadId) {
      const origin = readThreadRow(ctx.tx, owner, input.originThreadId)?.thread;
      if (!origin || !mayReadThreadRecord(origin, caller))
        throw new StorageOperationRefusalError('not_found');
    }
  } else if (!thread || thread.status !== 'active')
    throw new StorageOperationRefusalError('not_found');
  return decision;
}
function original(input: Change) {
  return JSON.stringify([input.operation, input.actor.userId, input.requestId]);
}
function current(tx: StorageReadTx, input: Change) {
  const row = visibleGoal(tx, addressOf(input), input.caller);
  if (!row) throw new StorageOperationRefusalError('not_found');
  return row;
}
/** The running Turn of the Coordinator that gives a command, or null when a person gives it. */
function coordinatorTurnOf(input: Change): string | null {
  return ('coordinatorTurnId' in input && input.coordinatorTurnId) || null;
}
/** Only the Turn that considers this Goal now may work on it in place of a person. */
function requireRunningCoordinator(tx: StorageReadTx, { goal }: GoalRow, turnId: string) {
  const turn = readActiveTurnRow(
    tx,
    { kind: 'workspace', workspaceId: goal.workspaceId },
    goal.threadId
  );
  if (turn?.turn.id !== turnId || turn.state !== 'Running' || !isCoordinatorTurn(tx, turnId))
    throw new StorageOperationRefusalError('forbidden', {
      owner: 'History',
      check: 'goal-coordinator-turn',
      stage: 'execute',
    });
}
type Creation = Extract<Change, { operation: 'goal.create' }>;
function originHandoff(input: Creation) {
  if (!input.originThreadId) return null;
  const { goalId, threadId } = addressOf(input);
  return {
    originThreadId: input.originThreadId,
    turnId: deriveEntityId('tu', ['goal_handoff', input.requestId]),
    itemId: deriveEntityId('it', ['goal_handoff', goalId]),
    text: `Goal created: ${goalId} (${threadId})`,
  };
}

function effects(ctx: StorageReadContext, input: Change): LifecycleEffect[] {
  const { workspaceId, goalId } = addressOf(input);
  const subjectKey = { workspaceId, goalId };
  if (input.operation === 'goal.create') {
    const created: LifecycleEffect[] = [
      { object: 'Goal', subjectKey, endsIn: ['Blocked'] },
      { object: 'Agent', subjectKey: agentOf(input, ctx.generation), endsIn: ['Active'] },
    ];
    const handoff = originHandoff(input);
    if (handoff)
      created.push(
        { object: 'Turn', subjectKey: { id: handoff.turnId }, endsIn: ['Completed'] },
        { object: 'Item', subjectKey: { id: handoff.itemId }, endsIn: ['Complete'] }
      );
    return created;
  }
  const row = current(ctx.tx, input);
  if (!isOpenGoal(row)) throw new StorageOperationRefusalError('goal_closed');
  const expectedVersion = row.goal.changeRevision;
  if (input.operation === 'goal.plan.propose')
    return [
      { object: 'Goal', subjectKey, expectedVersion, endsIn: ['Blocked'] },
      ...proposePlanEffects(ctx.tx, row, input),
    ];
  if (input.operation === COMPLETION_ACCEPTANCE)
    return [
      { object: 'Goal', subjectKey, expectedVersion, endsIn: ['Blocked'] },
      ...proposeCompletionEffects(ctx.tx, row, input.requestId),
    ];
  const reader = {
    tx: ctx.tx,
    owner: { kind: 'workspace' as const, workspaceId },
    contentRoot: null,
  };
  if (input.operation !== 'goal.cancel')
    return [
      { object: 'Goal', subjectKey, expectedVersion, endsIn: [goalState(row)] },
      ...(input.operation === 'goal.card.cancel' ? stopCardEffects(reader, row, input.cardId) : []),
    ];
  return endGoalEffects(reader, row);
}
function expectRevision(actual: number, expected: number) {
  if (actual !== expected) throw new StorageOperationRefusalError('revision_conflict');
}
function create(ctx: StorageWriteContext, input: Creation) {
  const { workspaceId, threadId, goalId } = addressOf(input);
  const { intent, actor, requestId } = input;
  const { tx, now } = ctx;
  const owner = { kind: 'workspace' as const, workspaceId };
  if (readThreadRow(tx, owner, threadId))
    throw new StorageOperationRefusalError('revision_conflict');
  const writer = { tx, now, owner, contentRoot: null, requestId };
  const handoff = originHandoff(input);
  if (handoff) {
    const { originThreadId, turnId, itemId, text } = handoff;
    const origin = readThreadRow(tx, owner, originThreadId);
    if (!origin) throw new StorageOperationRefusalError('not_found');
    createTurn(writer, origin, {
      turn: {
        id: turnId,
        threadId: originThreadId,
        owner,
        triggerActor: { kind: 'user', id: actor.userId },
        error: null,
        configVersion: null,
        startedAt: now,
        completedAt: null,
        durationMs: null,
      },
      preview: 'Goal handoff',
      start: true,
      captureCoverage: null,
    });
    endTurn(writer, turnId, {
      outcome: 'completed',
      items: [
        {
          id: itemId,
          turnId,
          threadId: originThreadId,
          owner,
          type: 'assistant-message',
          text,
          status: 'completed',
          createdAt: now,
          completedAt: now,
        },
      ],
    });
  }
  createThread(writer, {
    id: threadId,
    owner,
    entryPath: 'conversation',
    name: intent.slice(0, 100),
    preview: intent.slice(0, 100),
    status: 'active',
    visibility: 'workspace',
    ...(input.originThreadId ? { parentThreadId: input.originThreadId } : {}),
    createdAt: now,
    updatedAt: now,
  });
  const originalKey = original(input);
  const goal: GoalFact = {
    goalId,
    workspaceId,
    threadId,
    responsibleUserId: actor.userId,
    responsibleActorContext: actor,
    intent,
    intentRevision: 0,
    intentHistory: [{ revision: 0, intent, actorId: actor.userId, at: now }],
    proposedPlanVersionId: null,
    activePlanVersionId: null,
    disposition: null,
    changeRevision: 1,
    consideredRevision: 0,
    createdAt: now,
    updatedAt: now,
  };
  runObjectFactWrite(tx, {
    kind: 'create',
    object: 'Goal',
    ownerModule: 'History',
    subjectKey: { workspaceId, goalId },
    originalKey,
    committedAt: now,
    requestId,
    initialState: 'Blocked',
    decide: () => ({ authorized: true, data: goal }),
  });
  const key = agentOf(input, ctx.generation);
  runObjectFactWrite(tx, {
    kind: 'create',
    object: 'Agent',
    ownerModule: 'History',
    subjectKey: key,
    originalKey: `goal-agent:${goalId}`,
    committedAt: now,
    requestId,
    initialState: 'Active',
    decide: () => ({ authorized: true, data: { originalKey, turnId: null } }),
  });
}
function assertGoalCascadeInTx(
  tx: StorageReadTx,
  input:
    | Extract<Change, { operation: 'goal.cancel' }>
    | Extract<Change, { operation: 'goal.card.cancel' }>,
  row: GoalRow,
  coordinatorTurnId: string | null
): CascadeAffectedSummary {
  const plan = planUnfilteredCascadeInTx(tx, {
    workspaceId: row.goal.workspaceId,
    action: input.operation,
    threadId: row.goal.threadId,
    goalId: row.goal.goalId,
    ...(input.operation === 'goal.card.cancel' ? { cardId: input.cardId } : {}),
  });
  const projected = projectCascadeForCaller(tx, row.goal.workspaceId, plan, input.caller);
  if (!plan.confirmationRequired) return projected.affected;
  if (
    input.operation === 'goal.card.cancel' &&
    input.modelRole === 'coordinator' &&
    coordinatorTurnId !== null
  ) {
    return projected.affected;
  }
  if (input.modelRole !== null) {
    throw new StorageOperationRefusalError('cascade_confirmation_required', {
      owner: 'History',
      check: 'cascade-confirmation',
      stage: 'execute',
    });
  }
  if (input.confirmCascadeDigest !== plan.confirmationDigest) {
    throw new StorageOperationRefusalError('cascade_confirmation_required', {
      owner: 'History',
      check: 'cascade-confirmation',
      stage: 'execute',
    });
  }
  return projected.affected;
}

function cancel(
  ctx: StorageWriteContext,
  input: Extract<Change, { operation: 'goal.cancel' }>,
  before: GoalRow
): CascadeAffectedSummary {
  const { tx, now, generation } = ctx;
  const { requestId, workspaceId, actor, reason } = input;
  expectRevision(before.goal.changeRevision, input.expectedRevision);
  const affected = assertGoalCascadeInTx(tx, input, before, null);
  endGoalRequests(tx, before, { reason: 'goal-cancelled', actorId: actor.userId, now });
  // An open request blocks the Goal, so its end can change the state that the stop starts from.
  const row = current(tx, input);
  stopGoal(
    {
      tx,
      owner: { kind: 'workspace', workspaceId },
      now,
      requestId,
      contentRoot: null,
      generation,
    },
    row,
    { actorId: actor.userId, reason, target: 'Cancelled', originalKey: original(input) }
  );
  return affected;
}
function apply(ctx: StorageWriteContext, input: Change): CascadeAffectedSummary | undefined {
  if (input.operation === 'goal.create') {
    create(ctx, input);
    return undefined;
  }
  const { tx, now } = ctx;
  const row = current(tx, input);
  if (input.operation === 'goal.cancel') return cancel(ctx, input, row);
  const { goal } = row;
  const { goalId, workspaceId, requestId } = input;
  const coordinatorTurnId = coordinatorTurnOf(input);
  if (coordinatorTurnId) requireRunningCoordinator(tx, row, coordinatorTurnId);
  const changeRevision = goal.changeRevision + 1;
  const patch = {
    ...goal,
    updatedAt: now,
    changeRevision,
    // The Coordinator knows its own change. One that a person made meanwhile stays to be considered.
    ...(coordinatorTurnId && goal.consideredRevision === goal.changeRevision
      ? { consideredRevision: changeRevision }
      : {}),
  };
  let affected: CascadeAffectedSummary | undefined;
  if (input.operation === 'goal.intent.revise') {
    expectRevision(goal.intentRevision, input.expectedRevision);
    patch.intent = input.intent;
    patch.intentRevision++;
    patch.intentHistory = [
      ...goal.intentHistory,
      {
        revision: patch.intentRevision,
        intent: input.intent,
        actorId: input.actor.userId,
        at: now,
      },
    ];
  } else if (input.operation === 'goal.plan.propose') {
    expectRevision(goal.changeRevision, input.expectedRevision);
    Object.assign(patch, proposePlan(ctx, row, input));
  } else if (input.operation === COMPLETION_ACCEPTANCE) {
    proposeCompletion(ctx, row, input);
  } else if (input.operation === 'goal.card.create') {
    const cardId = `gc_${requestId}`;
    const value = StoredGoalCardV1Schema.parse({
      cardId,
      goalId,
      description: input.description,
      priority: input.priority,
      revision: 0,
      cancelled: false,
      cancellationReason: null,
      createdAt: now,
      updatedAt: now,
    });
    tx.run(
      'INSERT INTO goal_cards(card_id,goal_id,payload_json,schema_version) VALUES(?,?,?,1)',
      cardId,
      goalId,
      JSON.stringify(value)
    );
  } else {
    const card = readCard(tx, goalId, input.cardId);
    expectRevision(card.record.revision, input.expectedRevision);
    if (card.record.cancelled || card.record.stopping)
      throw new StorageOperationRefusalError('card_cancelled');
    if (input.operation === 'goal.card.cancel') {
      affected = assertGoalCascadeInTx(tx, input, row, coordinatorTurnId);
      const owner = { kind: 'workspace' as const, workspaceId };
      const writer = { tx, now, owner, contentRoot: null, requestId, generation: ctx.generation };
      cancelCard(writer, row, card, { actorId: input.actor.userId, reason: input.reason });
    } else changeCard(tx, card, now, { description: input.description, priority: input.priority });
  }
  runObjectFactWrite(tx, {
    kind: 'fact',
    object: 'Goal',
    ownerModule: 'History',
    subjectKey: { workspaceId, goalId },
    expectedVersion: goal.changeRevision,
    originalKey: original(input),
    requestId,
    committedAt: now,
    decide: () => ({ authorized: true, patch }),
  });
  return affected;
}

function write<K extends GoalCommand>(operation: K) {
  const isCascading = operation === 'goal.cancel' || operation === 'goal.card.cancel';
  return {
    kind: 'write' as const,
    op: `history.${operation}` as const,
    families: ['workspace'] as const,
    lifecycleObjects: ['Goal', 'Agent', 'Task', 'Turn', 'Item', 'Gate'] as const,
    bindSubject: (input: Change) => `workspace:${input.workspaceId}`,
    validateInput: (payload: unknown) => {
      const p = changes.safeParse(payload);
      if (!p.success || p.data.operation !== operation)
        throw new StorageOperationRefusalError('invalid_request');
      return p.data;
    },
    validateOutput: (value: unknown): GoalCommandResult =>
      isCascading ? GoalViewWithAffectedSchema.parse(value) : GoalViewSchema.parse(value),
    authorize: allowed,
    effects,
    answer: {
      requested: (_ctx: StorageReadContext, input: Change) => addressOf(input).goalId,
      key: (view: GoalCommandResult) => view.goal?.goalId ?? '',
      ...(isCascading ? { freshWriteField: 'affected' as const } : {}),
      project: (tx: StorageReadTx, input: Change): GoalCommandResult =>
        projectGoal(tx, current(tx, input), input.caller),
    },
    receipt: {
      mode: 'required' as const,
      commandName: operation,
      keyFromInput: (input: Change) => {
        const { caller: _caller, actor, requestId, ...rawSemantic } = input;
        const semanticInput = { ...rawSemantic } as Record<string, unknown>;
        delete semanticInput.modelRole;
        delete semanticInput.confirmCascadeDigest;
        return {
          requestId,
          scope: { workspaceId: input.workspaceId, actorId: actor.userId },
          semanticInput,
          responseKind: 'goal',
          responseId: addressOf(input).goalId,
        };
      },
      authorizeReplay: allowed,
      checkPriorEffectOnMiss: (tx: StorageReadTx, input: Change) => {
        if (
          tx.get('SELECT 1 FROM lifecycle_original_commits WHERE original_key=?', original(input))
        )
          // The commit proves the command. Nothing keeps every field that it asked for.
          return 'key-used';

        return 'never-happened';
      },
    },
    handler: (ctx: StorageWriteContext, input: Change): CascadeAffectedSummary | undefined => {
      const affected = apply(ctx, input);
      const { workspaceId, threadId, goalId } = addressOf(input);
      const turnId = coordinatorTurnOf(input);
      const { userId } = input.actor;
      const auditActor = turnId
        ? ({ kind: 'agent', id: GOAL_COORDINATOR_AGENT_ID, responsibleUserId: userId } as const)
        : ({ kind: 'user', id: userId } as const);
      const delegatedBy = resolveDelegatedBy({ kind: 'direct', actor: auditActor });
      appendAuditEvent(
        ctx.tx,
        prepareAuditEvent({
          actor: auditActor,
          ...(delegatedBy ? { delegatedBy } : {}),
          ...(turnId ? { turnId } : {}),
          workspaceId,
          threadId,
          resource: goalId,
          requestId: input.requestId,
          category: 'command',
          action: operation,
          outcome: 'succeeded',
          summary: 'Recorded a Goal command.',
          now: new Date(ctx.now),
        })
      );
      return affected;
    },
  };
}

type CoordinatorCheck = z.output<typeof coordinatorCheck>;

export const goalOperations = defineOwnerStorageOperations('History', {
  read: {
    kind: 'read',
    op: 'history.goal.read',
    families: ['workspace'],
    bindSubject: (input: Lookup) => `workspace:${input.workspaceId}`,
    validateInput: (payload: unknown) => lookup.parse(payload),
    validateOutput: (value: unknown) => GoalViewSchema.parse(value),
    authorize: (ctx: StorageReadContext, input: Lookup) =>
      authorizeWorkspaceCaller(ctx, input.workspaceId, input.caller),
    handler: (ctx: StorageReadContext, input: Lookup) =>
      projectGoal(ctx.tx, visibleGoal(ctx.tx, input, input.caller), input.caller),
  },
  'goal.create': write('goal.create'),
  'goal.intent.revise': write('goal.intent.revise'),
  'goal.card.create': write('goal.card.create'),
  'goal.card.edit': write('goal.card.edit'),
  'goal.card.cancel': write('goal.card.cancel'),
  'goal.plan.propose': write('goal.plan.propose'),
  'goal.completion.accept': write('goal.completion.accept'),
  'goal.cancel': write('goal.cancel'),
  request: {
    kind: 'read',
    op: 'history.goal.request',
    families: ['workspace'],
    bindSubject: (input: RequestLookup) => `workspace:${input.workspaceId}`,
    validateInput: (payload: unknown) => requestLookup.parse(payload),
    validateOutput: (value: unknown) => z.strictObject({ turnId: z.string() }).parse(value),
    authorize: (ctx: StorageReadContext, input: RequestLookup) =>
      authorizeWorkspaceCaller(ctx, input.workspaceId, input.caller),
    /** Finds one request of a Goal and the Turn that raised it. */
    handler: (ctx: StorageReadContext, input: RequestLookup) => {
      const row = visibleGoal(ctx.tx, input, input.caller);
      const gate = selectGateRow(ctx.tx, input.pendingRequestId);
      const intent = gate && goalIntentOf(gate);
      if (
        !gate ||
        gate.workspace_id !== input.workspaceId ||
        gate.thread_id !== input.threadId ||
        !row ||
        intent?.goalId !== row.goal.goalId ||
        intent.operation !== input.operation
      )
        throw new StorageOperationRefusalError('not_found');
      return { turnId: gate.raising_turn_id };
    },
  },
  /** Answers nothing while one Turn is the running Coordinator of an open Goal, and refuses otherwise. */
  coordinating: {
    kind: 'read',
    op: 'history.goal.coordinating',
    families: ['workspace'],
    bindSubject: (input: CoordinatorCheck) => `workspace:${input.workspaceId}`,
    validateInput: (payload: unknown) => coordinatorCheck.parse(payload),
    validateOutput: (value: unknown) => z.null().parse(value),
    authorize: (ctx: StorageReadContext, input: CoordinatorCheck) =>
      authorizeWorkspaceCaller(ctx, input.workspaceId, input.caller),
    handler: (ctx: StorageReadContext, input: CoordinatorCheck) => {
      const row = visibleGoal(ctx.tx, input, input.caller);
      if (!row) throw new StorageOperationRefusalError('not_found');
      if (!isOpenGoal(row)) throw new StorageOperationRefusalError('goal_closed');
      requireRunningCoordinator(ctx.tx, row, input.turnId);
      return null;
    },
  },
  approvable: {
    kind: 'read',
    op: 'history.goal.approvable',
    families: ['workspace'],
    bindSubject: (input: ApprovalCheck) => `workspace:${input.workspaceId}`,
    validateInput: (payload: unknown) => approvalCheck.parse(payload),
    validateOutput: (value: unknown) => z.null().parse(value),
    authorize: (ctx: StorageReadContext, input: ApprovalCheck) =>
      authorizeWorkspaceCaller(ctx, input.workspaceId, input.caller),
    /** Answers nothing when an open request can be approved now, and refuses otherwise. */
    handler: (ctx: StorageReadContext, input: ApprovalCheck) => {
      const gate = selectGateRow(ctx.tx, input.pendingRequestId);
      const intent = gate && gate.workspace_id === input.workspaceId ? goalIntentOf(gate) : null;
      if (!gate || !intent) throw new StorageOperationRefusalError('not_found');
      requireApprovableGoalRequest(ctx.tx, gate, intent);
      return null;
    },
  },
});
