import type { CascadeAffectedSummary } from '@openkit/app-api-schemas';
import {
  deriveEntityId,
  GoalEntryCommandSchema,
  GoalEntryPayloadSchema,
  type Item,
  RequestIdSchema,
  ThreadIdSchema,
  TimestampSchema,
  TurnIdSchema,
  WorkspaceIdSchema,
} from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import {
  GoalActorContextSchema,
  GoalBoardChangeOpSchema,
  GoalClaimedScopeSchema,
  GoalModeSchema,
  type GoalSettings,
  GoalSettingsSchema,
  GoalUpstreamInputSchema,
  type GoalView,
  GoalViewSchema,
} from '@openkit/protocol/retained';
import { z } from 'zod';
import { appendAuditEvent, prepareAuditEvent } from '../audit-events.js';
import { resolveDelegatedBy } from '../auth/audit-attribution.js';
import {
  GOAL_COORDINATOR_AGENT_ID,
  isAnsweredByCore,
  isCoordinatorTurn,
} from '../history/core-run-turns.js';
import { createGateInTx, gateCreationEffects } from '../history/gate.js';
import { selectGateRow } from '../history/gate-records.js';
import { putItems } from '../history/history-items.js';
import { readActiveTurnRow, readThreadRow, readTurnRow } from '../history/history-records.js';
import { createThread, createTurn, endTurn } from '../history/history-turns.js';
import { mayUseThreadForDestination } from '../history/source-lineage-read.js';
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
  type StorageWriteTx,
} from '../storage/core-write-operation-table.js';
import {
  agentScopeKey,
  type GoalFact,
  type GoalRow,
  goalState,
  isOpenGoal,
} from '../storage/lifecycle-bindings-agents.js';
import { readTask } from '../storage/lifecycle-bindings-tasks.js';
import {
  type LifecycleEffect,
  runLifecycleTransition,
  runObjectFactWrite,
} from '../storage/lifecycle-commit-p03.js';
import {
  authorizeWorkspaceCaller,
  mayReadThreadRecord,
  parseStorageCaller,
  type StorageCaller,
} from '../storage/storage-caller.js';
import { recordAgentDeliveryInTx } from '../turns/agent-delivery-operations.js';
import {
  activeGoalDecisionsInTx,
  checkGoalBoard,
  hasCardRelationViolation,
  nextCardSummaryOrderInTx,
  queryCardGraph,
  validateCardRelations,
  verifiedCardPath,
} from './goal-board-check.js';
import {
  changeCard,
  insertCard,
  isCardClosed,
  mentionOccurrenceId,
  nextCardBoardOrder,
  readCard,
  readCards,
  readTaskLink,
  readTaskLinks,
} from './goal-cards.js';
import {
  completionProposal,
  proposeCompletion,
  proposeCompletionEffects,
} from './goal-completion.js';
import {
  applyBoardChangeOperations,
  BOARD_CHANGE_APPROVAL,
  boardChangeProposalDigest,
  COMPLETION_ACCEPTANCE,
  endGoalEffects,
  endGoalRequests,
  goalIntentOf,
  requireApprovableGoalRequest,
} from './goal-decisions.js';
import {
  buildCommittedGoalDelegation,
  GoalDelegationInputSchema,
  requireOwnGoalDelegation,
  resolveCurrentGoalDelegation,
} from './goal-delegation.js';
import {
  assertValidUpstreamInputChangeInTx,
  assertValidUpstreamInputsInTx,
  goalContentRoot,
  sanitizeAuditOperationsForGoalThread,
} from './goal-evidence.js';
import { projectGoal, visibleGoal } from './goal-owner.js';
import { goalResults } from './goal-results.js';
import { returnAllowance, StoredGoalCardV1Schema } from './goal-retained-v1.js';
import { cancelCard, stopCardEffects, stopGoal } from './goal-stop.js';
import { requireTaskGrant } from './goal-task-admission.js';
import { taskKey } from './goal-task-state.js';

const id = z.string().min(1).max(160);
const text = z.string().trim().min(1).max(16_000);
const label = z.string().trim().min(1).max(120);
const revision = z.int().nonnegative();
const isoDatetimeWithOffset = z.iso.datetime({ offset: true });
const goalTimestamp = TimestampSchema.refine(
  (value) => isoDatetimeWithOffset.safeParse(value).success,
  'Timestamp must be a valid ISO-8601 datetime with offset.'
);

/** Default empty settings when a caller omits settings: no hardcoded Goal limits (Decision 2). */
export const DEFAULT_UNBOUNDED_GOAL_SETTINGS: GoalSettings = {
  maxConcurrentTasks: null,
  approvalPolicy: { boardChanges: 'structural-only' },
  maxReturnsBeforeStop: null,
  reviewCadenceSeconds: null,
};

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
const goalRead = lookup.extend({
  outputThreadId: ThreadIdSchema.optional(),
  coordinatorTurnId: TurnIdSchema.optional(),
  inputAt: z.strictObject({ cardId: id, revision }).optional(),
});
const decisionLookup = lookup.extend({ goalId: id, outputThreadId: ThreadIdSchema });
const decisionView = z.array(GoalEntryPayloadSchema.options[1].extend({ itemId: id }));
const requestLookup = z.strictObject({
  ...scope,
  threadId: ThreadIdSchema,
  goalId: id,
  pendingRequestId: id,
  operation: z.enum([BOARD_CHANGE_APPROVAL, COMPLETION_ACCEPTANCE]),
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
const command = {
  ...scope,
  actor: GoalActorContextSchema,
  requestId: RequestIdSchema,
  contentRoot: z.string().min(1).optional(),
};
const address = { ...command, threadId: ThreadIdSchema, goalId: id };
/** The Coordinator does this work too. Then the command names the Turn in which it does. */
const work = { ...address, coordinatorTurnId: TurnIdSchema.optional() };
const card = { ...work, cardId: id, expectedRevision: revision };

const optionalCardMeta = {
  acceptanceCriteria: z.array(text).max(50).optional(),
  line: label.nullable().optional(),
  wave: label.nullable().optional(),
  labels: z.array(label).max(20).optional(),
  disposition: z.enum(['proposed', 'backlog', 'selected', 'parked']).optional(),
  dispositionReason: text.nullable().optional(),
  parentCardId: id.nullable().optional(),
  dependsOn: z.array(id).max(50).optional(),
  claimedScopes: z.array(GoalClaimedScopeSchema).max(50).optional(),
  startAt: goalTimestamp.nullable().optional(),
  dueAt: goalTimestamp.nullable().optional(),
  dueAtRequired: z.boolean().optional(),
  upstreamInputs: z.array(GoalUpstreamInputSchema).max(50).optional(),
  designatedKnowledgePages: z.array(z.string().trim().min(1).max(512)).max(50).optional(),
};

const changes = z.discriminatedUnion('operation', [
  z.strictObject({
    ...command,
    operation: z.literal('goal.create'),
    intent: text,
    goalMode: GoalModeSchema.optional(),
    settings: GoalSettingsSchema.optional(),
    delegation: GoalDelegationInputSchema.optional(),
    completionEvidence: z.array(text).max(100).optional(),
    originThreadId: ThreadIdSchema.optional(),
  }),
  z.strictObject({
    ...address,
    operation: z.literal('goal.intent.revise'),
    intent: text,
    expectedRevision: revision,
    /** Explicit delegation replacement, `null` to withdraw delegation, or omitted to keep current. */
    delegation: GoalDelegationInputSchema.nullable().optional(),
    completionEvidence: z.array(text).max(100).optional(),
  }),
  z.strictObject({
    ...address,
    operation: z.literal('goal.settings.update'),
    expectedRevision: revision,
    settings: GoalSettingsSchema,
    continueCardId: id.optional(),
  }),
  z.strictObject({
    ...address,
    operation: z.literal('goal.pause'),
    expectedRevision: revision,
    reason: text,
  }),
  z.strictObject({
    ...address,
    operation: z.literal('goal.resume'),
    expectedRevision: revision,
  }),
  z.strictObject({
    ...work,
    operation: z.literal('goal.card.create'),
    workerTurnId: TurnIdSchema.optional(),
    targetThreadId: ThreadIdSchema.optional(),
    workerIntentRevision: revision.optional(),
    description: text,
    boardOrder: z.int().optional(),
    ...optionalCardMeta,
  }),
  z.strictObject({
    ...card,
    operation: z.literal('goal.card.edit'),
    description: text,
    boardOrder: z.int().optional(),
    ...optionalCardMeta,
  }),
  z.strictObject({
    ...card,
    ...cascadeAuth,
    operation: z.literal('goal.card.cancel'),
    reason: text,
  }),
  z.strictObject({
    ...work,
    operation: z.literal(BOARD_CHANGE_APPROVAL),
    summary: text,
    operations: z.array(GoalBoardChangeOpSchema).min(1).max(100),
    /** When true and permitted by Goal settings (or issued by an authorized person), applies directly. */
    applyDirectly: z.boolean().optional(),
  }),
  z.strictObject({
    ...work,
    operation: z.literal('goal.entry.add'),
    entry: GoalEntryCommandSchema,
    workerIntentRevision: revision.optional(),
    /** Only the Worker tool adds this authenticated execution identity. */
    workerTurnId: TurnIdSchema.optional(),
    /** Optional worker Turn ID when a Worker writes to its own card Thread. */
    targetThreadId: ThreadIdSchema.optional(),
    targetTurnId: TurnIdSchema.optional(),
  }),
  z.strictObject({
    ...address,
    operation: z.literal('goal.conversation.link'),
    conversationThreadId: ThreadIdSchema.optional(),
    title: text.optional(),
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
/** Prove the admitting Item and actual output, including on a concurrent linked Turn. */
function requireRunningCoordinator(
  tx: StorageReadTx,
  { goal }: GoalRow,
  turnId: string,
  caller: StorageCaller,
  writing = false
): string {
  const owner = { kind: 'workspace' as const, workspaceId: goal.workspaceId };
  const turn = readTurnRow(tx, owner, turnId)?.turn;
  const active = turn && readActiveTurnRow(tx, owner, turn.threadId);
  if (turn && active?.turn.id === turnId && active.state === 'Running') {
    if (turn.threadId === goal.threadId && isCoordinatorTurn(tx, turnId)) return goal.threadId;
    const output = readThreadRow(tx, owner, turn.threadId)?.thread;
    const source = readThreadRow(tx, owner, goal.threadId)?.thread;
    if (
      source &&
      output?.status === 'active' &&
      output.threadSource === 'conversation' &&
      output.parentThreadId === goal.threadId &&
      turn.agentId === GOAL_COORDINATOR_AGENT_ID &&
      isAnsweredByCore(tx, turnId) &&
      turn.triggerActor.kind === 'user' &&
      (caller.kind === 'core' || turn.triggerActor.id === caller.userId) &&
      mayReadThreadRecord(output, caller) &&
      mayUseThreadForDestination(source, caller, { output }) &&
      (!writing || mayUseThreadForDestination(output, caller, { output: source }))
    )
      return turn.threadId;
  }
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

function cardInsideSubtree(
  cardsById: ReadonlyMap<string, ReturnType<typeof readCards>[number]>,
  cardId: string,
  rootCardId: string
): boolean {
  const path = verifiedCardPath(cardsById, cardId);
  return path !== null && path.includes(rootCardId);
}

/**
 * Checks whether every operation in a board change batch stays strictly within `rootCardId`,
 * including BOTH ends of any reparenting move (current location AND target parent).
 */
function batchWithinSubtreeScope(
  tx: StorageReadTx,
  goalId: string,
  operations: readonly Extract<
    Change,
    { operation: typeof BOARD_CHANGE_APPROVAL }
  >['operations'][number][],
  rootCardId: string
): boolean {
  const cardsById = new Map(readCards(tx, goalId).map((c) => [c.cardId, c]));
  const createdTempParents = new Map<string, string | null>();
  const targetInside = (ref: string | null | undefined): boolean => {
    if (!ref) return false;
    if (createdTempParents.has(ref)) return true;
    return cardInsideSubtree(cardsById, ref, rootCardId);
  };
  for (const op of operations) {
    if (op.op === 'card.create') {
      if (!targetInside(op.parentCardId)) return false;
      if (op.tempId) createdTempParents.set(op.tempId, op.parentCardId ?? null);
      continue;
    }
    if (op.op === 'card.edit') {
      if (!cardInsideSubtree(cardsById, op.cardId, rootCardId)) return false;
      const existing = cardsById.get(op.cardId);
      if (
        op.parentCardId !== undefined &&
        op.parentCardId !== (existing?.parentCardId ?? null) &&
        !targetInside(op.parentCardId)
      ) {
        return false;
      }
      continue;
    }
    if (op.op === 'card.cut' || op.op === 'card.archive' || op.op === 'card.restore') {
      if (!cardInsideSubtree(cardsById, op.cardId, rootCardId)) return false;
      continue;
    }
    if (op.op === 'card.replace') {
      if (op.sources.some((s) => !cardInsideSubtree(cardsById, s.cardId, rootCardId))) return false;
      if (op.replacementCardIds.some((idRef) => !targetInside(idRef))) return false;
    }
  }
  return true;
}

/** Every command declares whether it binds the board, only records work, or belongs to a person. */
function commandAuthority(input: Change) {
  switch (input.operation) {
    case 'goal.create':
    case 'goal.intent.revise':
    case 'goal.settings.update':
    case 'goal.pause':
    case 'goal.resume':
    case 'goal.cancel':
    case 'goal.conversation.link':
      return { kind: 'person' } as const;
    case COMPLETION_ACCEPTANCE:
      // The command offers a result. Only the person who answers the request can accept.
      return { kind: 'open' } as const;
    case BOARD_CHANGE_APPROVAL:
      return input.applyDirectly
        ? ({ kind: 'binding', input } as const)
        : ({ kind: 'open' } as const);
    case 'goal.card.create':
      return input.disposition === 'proposed'
        ? ({ kind: 'open' } as const)
        : ({ kind: 'binding', input } as const);
    case 'goal.card.edit':
    case 'goal.card.cancel':
      return { kind: 'binding', input } as const;
    case 'goal.entry.add':
      switch (input.entry.kind) {
        case 'note':
          return { kind: 'open' } as const;
        case 'measurement':
        case 'summary':
          return { kind: 'binding', input } as const;
        case 'review':
          return input.entry.outcome === 'finding'
            ? ({ kind: 'open' } as const)
            : ({ kind: 'binding', input } as const);
        case 'decision':
          return { kind: 'binding', input } as const;
        default:
          return input.entry satisfies never;
      }
    default:
      return input satisfies never;
  }
}

type GoalCommandAuthorization =
  | {
      readonly allowed: true;
      readonly mode: 'direct' | 'propose';
      readonly coordinatorOutput: string | null;
    }
  | { readonly allowed: false; readonly check: string };

/**
 * Single binding-entry scope guard shared by Coordinator (delegated subtree or whole Goal) and
 * Worker (own delegated card only). Decides whether a binding `goal.entry.add` fits the writer's
 * granted card boundary, including the scope and card of any replaced active decision.
 */
function bindingEntryAllowedInScope(
  tx: StorageReadTx,
  row: GoalRow,
  input: Extract<Change, { operation: 'goal.entry.add' }>,
  scope: { readonly rootCardId: string | null; readonly exactCardOnly: boolean }
): boolean {
  const { entry } = input;
  const { workspaceId, threadId, goalId } = row.goal;
  const cards = new Map(readCards(tx, goalId).map((card) => [card.cardId, card]));
  const inScope = (cardId: string | null): boolean => {
    if (scope.rootCardId === null) return true;
    if (!cardId) return false;
    return scope.exactCardOnly
      ? cardId === scope.rootCardId
      : cardInsideSubtree(cards, cardId, scope.rootCardId);
  };
  if (entry.kind === 'review' || entry.kind === 'summary' || entry.kind === 'measurement') {
    return inScope(entry.cardId);
  }
  if (
    entry.kind !== 'decision' ||
    !inScope(entry.cardId) ||
    (scope.rootCardId !== null && entry.scope !== 'card')
  ) {
    return false;
  }
  if (!entry.replacesItemId) return true;
  const owner = { kind: 'workspace' as const, workspaceId };
  const outputThreadId = input.targetThreadId ?? threadId;
  const output = readThreadRow(tx, owner, outputThreadId)?.thread;
  if (!output) return false;
  const readable = [threadId, ...readTaskLinks(tx, goalId).map((link) => link.threadId)].filter(
    (id) => {
      const origin = readThreadRow(tx, owner, id)?.thread;
      return origin && mayUseThreadForDestination(origin, input.caller, { output });
    }
  );
  const prior = activeGoalDecisionsInTx(tx, workspaceId, goalId, readable).find(
    (item) => item.id === entry.replacesItemId
  )?.goalEntry;
  return (
    prior?.kind === 'decision' &&
    (scope.rootCardId === null || prior.scope === 'card') &&
    inScope(prior.cardId)
  );
}

/** Whether a delegated Coordinator may apply a board mutation directly without a pending request. */
function boardMutationDirectAllowed(
  tx: StorageReadTx,
  row: GoalRow,
  input: Exclude<
    Extract<ReturnType<typeof commandAuthority>, { readonly kind: 'binding' }>['input'],
    { readonly operation: 'goal.entry.add' }
  >,
  rootCardId: string | null
): boolean {
  const operations =
    input.operation === BOARD_CHANGE_APPROVAL
      ? input.operations
      : input.operation === 'goal.card.create'
        ? [{ ...input, op: 'card.create' as const }]
        : input.operation === 'goal.card.edit'
          ? [{ ...input, op: 'card.edit' as const }]
          : [{ ...input, op: 'card.cut' as const }];
  if (rootCardId !== null && !batchWithinSubtreeScope(tx, row.goal.goalId, operations, rootCardId))
    return false;
  const mode = row.goal.settings.approvalPolicy.boardChanges;
  if (mode === 'coordinator-direct') return true;
  if (mode === 'structural-only') {
    return operations.every(
      (op) =>
        op.op === 'card.edit' &&
        op.dependsOn === undefined &&
        op.parentCardId === undefined &&
        op.claimedScopes === undefined &&
        op.disposition === undefined
    );
  }
  return false;
}

/**
 * Single authoritative write guard for every Goal command after `goal.create`.
 *
 * Identifies whether the writer is a Coordinator, a Worker, the responsible person, or another
 * writing Workspace member, classifies the command once via `commandAuthority`, and checks the
 * writer's live authority and scope in one place.
 */
function authorizeGoalCommand(
  tx: StorageReadTx,
  row: GoalRow,
  command: Change,
  nowMs: number,
  options: { readonly verifyRuntime?: boolean | undefined } = {}
): GoalCommandAuthorization {
  const verifyRuntime = options.verifyRuntime !== false;
  const { goal } = row;
  const coordinatorTurnId = coordinatorTurnOf(command);
  const workerTurnId =
    'workerTurnId' in command && command.workerTurnId ? command.workerTurnId : null;
  if (coordinatorTurnId && workerTurnId) {
    return { allowed: false, check: 'goal-writer' };
  }
  const action = commandAuthority(command);
  const allowOpenMemberAction = (coordinatorOutput: string | null): GoalCommandAuthorization =>
    action.kind === 'open' && command.operation !== COMPLETION_ACCEPTANCE
      ? {
          allowed: true,
          mode: command.operation === BOARD_CHANGE_APPROVAL ? 'propose' : 'direct',
          coordinatorOutput,
        }
      : { allowed: false, check: 'goal-responsible-person' };

  if (coordinatorTurnId) {
    // Check running Turn and two-way Thread transfer before admitting any Coordinator action.
    const coordinatorOutput = verifyRuntime
      ? requireRunningCoordinator(tx, row, coordinatorTurnId, command.caller, true)
      : null;
    if (action.kind === 'person') {
      return { allowed: false, check: 'goal-board-authority' };
    }
    const isResponsible = command.actor.userId === goal.responsibleUserId;
    const isLinkedTurn = coordinatorOutput !== null && coordinatorOutput !== goal.threadId;
    if (command.operation === COMPLETION_ACCEPTANCE && (!isResponsible || isLinkedTurn)) {
      return { allowed: false, check: 'goal-board-authority' };
    }
    if (!isResponsible) {
      if (verifyRuntime && !isLinkedTurn) {
        return { allowed: false, check: 'goal-responsible-person' };
      }
      return allowOpenMemberAction(coordinatorOutput);
    }
    if (action.kind === 'open') {
      return {
        allowed: true,
        mode: command.operation === BOARD_CHANGE_APPROVAL ? 'propose' : 'direct',
        coordinatorOutput,
      };
    }
    const { input } = action;
    const grant = resolveCurrentGoalDelegation(row, nowMs);
    if (!grant) {
      return command.operation === BOARD_CHANGE_APPROVAL
        ? { allowed: true, mode: 'propose', coordinatorOutput }
        : { allowed: false, check: 'goal-board-authority' };
    }
    const { rootCardId } = grant.delegation.source;
    const allowedDirect =
      input.operation === 'goal.entry.add'
        ? bindingEntryAllowedInScope(tx, row, input, { rootCardId, exactCardOnly: false })
        : boardMutationDirectAllowed(tx, row, input, rootCardId);
    if (allowedDirect) {
      return { allowed: true, mode: 'direct', coordinatorOutput };
    }
    return command.operation === BOARD_CHANGE_APPROVAL
      ? { allowed: true, mode: 'propose', coordinatorOutput }
      : { allowed: false, check: 'goal-board-authority' };
  }

  if (workerTurnId) {
    const owner = { kind: 'workspace' as const, workspaceId: goal.workspaceId };
    const target = 'targetThreadId' in command ? command.targetThreadId : undefined;
    const link = target ? readTaskLink(tx, target) : null;
    const worker = target ? readActiveTurnRow(tx, owner, target)?.turn : null;
    if (
      !link ||
      link.goalId !== goal.goalId ||
      !worker?.agentId ||
      link.turnId !== workerTurnId ||
      worker.id !== workerTurnId ||
      command.actor.userId !== goal.responsibleUserId ||
      !('workerIntentRevision' in command) ||
      command.workerIntentRevision !== goal.intentRevision
    ) {
      return { allowed: false, check: 'goal-worker-authority' };
    }
    if (verifyRuntime) {
      requireTaskGrant(tx, row, link.cardId, worker.agentId, nowMs);
    }
    if (command.operation === 'goal.card.create') {
      return action.kind === 'open'
        ? { allowed: true, mode: 'direct', coordinatorOutput: null }
        : { allowed: false, check: 'goal-board-authority' };
    }
    if (command.operation === 'goal.entry.add') {
      if (command.entry.cardId !== link.cardId) {
        return { allowed: false, check: 'goal-board-authority' };
      }
      if (action.kind === 'open') {
        return { allowed: true, mode: 'direct', coordinatorOutput: null };
      }
      return bindingEntryAllowedInScope(tx, row, command, {
        rootCardId: link.cardId,
        exactCardOnly: true,
      })
        ? { allowed: true, mode: 'direct', coordinatorOutput: null }
        : { allowed: false, check: 'goal-board-authority' };
    }
    return { allowed: false, check: 'goal-board-authority' };
  }

  if (command.actor.userId === goal.responsibleUserId) {
    return {
      allowed: true,
      mode:
        command.operation === BOARD_CHANGE_APPROVAL && !command.applyDirectly
          ? 'propose'
          : 'direct',
      coordinatorOutput: null,
    };
  }

  if (command.operation === 'goal.conversation.link') {
    return { allowed: true, mode: 'direct', coordinatorOutput: null };
  }
  return allowOpenMemberAction(null);
}

function hostTurnOnThread(
  tx: StorageReadTx,
  workspaceId: string,
  threadId: string,
  coordinatorTurnId: string | null,
  fallbackTurnId: string
): { readonly turnId: string; readonly createNew: boolean } {
  // A linked conversation can direct the board but cannot host an Item on the Goal Thread.
  if (
    coordinatorTurnId &&
    readTurnRow(tx, { kind: 'workspace', workspaceId }, coordinatorTurnId)?.turn.threadId ===
      threadId
  )
    return { turnId: coordinatorTurnId, createNew: false };
  const active = readActiveTurnRow(tx, { kind: 'workspace', workspaceId }, threadId);
  if (active) return { turnId: active.turn.id, createNew: false };
  return { turnId: fallbackTurnId, createNew: true };
}

function boardChangeIds(
  tx: StorageReadTx,
  input: Extract<Change, { operation: typeof BOARD_CHANGE_APPROVAL }>
) {
  const host = hostTurnOnThread(
    tx,
    input.workspaceId,
    input.threadId,
    coordinatorTurnOf(input),
    deriveEntityId('tu', ['goal_board_change', input.requestId])
  );
  return {
    pendingRequestId: `ap_${input.requestId}`,
    turnId: host.turnId,
    createNewTurn: host.createNew,
    itemId: deriveEntityId('it', ['goal_board_change', input.requestId]),
  };
}

function reviewTarget(
  tx: StorageReadTx,
  row: GoalRow,
  input: Extract<Change, { operation: 'goal.entry.add' }>
) {
  const { entry } = input;
  if (entry.kind !== 'review' || entry.outcome === 'finding') return null;
  if (!entry.cardId || !entry.deliveryItemId || !entry.deliveryDigest)
    throw new StorageOperationRefusalError('invalid_request');
  const { goal } = row;
  const card = readCard(tx, goal.goalId, entry.cardId).record;
  const results = goalResults(tx, goal, undefined, undefined, undefined, input.contentRoot);
  const delivery = results.current(card);
  if (
    !delivery ||
    isCardClosed(card) ||
    card.archived ||
    card.disposition !== 'selected' ||
    delivery.itemId !== entry.deliveryItemId ||
    delivery.digest !== entry.deliveryDigest ||
    results.verdicts.has(delivery.itemId)
  ) {
    throw new StorageOperationRefusalError('revision_conflict');
  }
  const owner = { kind: 'workspace' as const, workspaceId: goal.workspaceId };
  const source = readThreadRow(tx, owner, delivery.threadId)?.thread;
  const output = readThreadRow(tx, owner, input.targetThreadId ?? goal.threadId)?.thread;
  if (!source || !output || !mayUseThreadForDestination(source, input.caller, { output }))
    throw new StorageOperationRefusalError('not_found');
  if (input.workerTurnId) {
    const reviewer = results.attempts.get(input.workerTurnId);
    const active = reviewer && readActiveTurnRow(tx, owner, reviewer.link.threadId)?.turn;
    if (
      !reviewer ||
      reviewer.link.cardId !== card.cardId ||
      reviewer.link.threadId !== input.targetThreadId ||
      active?.id !== input.workerTurnId ||
      !active.agentId ||
      active.agentId === delivery.agentId ||
      reviewer.attempt.role !== 'reviewer'
    ) {
      throw new StorageOperationRefusalError('forbidden');
    }
    if (
      reviewer.attempt.deliveryItemId !== delivery.itemId ||
      reviewer.attempt.requirementRevision !== card.requirementRevision
    )
      throw new StorageOperationRefusalError('revision_conflict');
  } else if (
    input.actor.userId !== goal.responsibleUserId ||
    (coordinatorTurnOf(input) && delivery.agentId === GOAL_COORDINATOR_AGENT_ID)
  ) {
    throw new StorageOperationRefusalError('forbidden');
  }
  return { delivery, priorReturns: results.returnCount(card.cardId) };
}

function wouldTriggerStagnationGate(
  tx: StorageReadTx,
  row: GoalRow,
  input: Extract<Change, { operation: 'goal.entry.add' }>
): {
  readonly pendingRequestId: string;
  readonly requestItemId: string;
  readonly cardId: string;
} | null {
  const { goal } = row;
  const maxReturns = returnAllowance(goal, input.entry.cardId).maxReturnsBeforeStop;
  if (
    maxReturns === null ||
    input.entry.kind !== 'review' ||
    (input.entry.outcome !== 'reject' && input.entry.outcome !== 'request-changes') ||
    !input.entry.cardId ||
    !input.entry.deliveryItemId
  )
    return null;
  const target = reviewTarget(tx, row, input);
  if (!target || target.priorReturns + 1 !== maxReturns) return null;
  const key = ['goal-stagnation', goal.goalId, input.entry.cardId, target.delivery.itemId];
  return {
    pendingRequestId: `uir_${sha256CanonicalJson(key).slice(0, 24)}`,
    requestItemId: deriveEntityId('it', key),
    cardId: input.entry.cardId,
  };
}

function singleCardChangeIds(
  tx: StorageReadTx,
  input: Extract<Change, { operation: 'goal.card.create' | 'goal.card.edit' | 'goal.card.cancel' }>
) {
  const host = hostTurnOnThread(
    tx,
    input.workspaceId,
    input.threadId,
    coordinatorTurnOf(input),
    deriveEntityId('tu', ['goal_card_change', input.requestId])
  );
  return {
    turnId: host.turnId,
    createNewTurn: host.createNew,
    itemId: deriveEntityId('it', ['goal_card_change', input.requestId]),
  };
}

const MAX_INLINE_BOARD_CHANGE_BYTES = 60_000;

function assertInlineBoardChangeSize(payload: unknown): void {
  if (Buffer.byteLength(JSON.stringify(payload), 'utf8') > MAX_INLINE_BOARD_CHANGE_BYTES) {
    throw new StorageOperationRefusalError('invalid_request', {
      owner: 'History',
      check: 'goal-board-change-size',
      stage: 'execute',
    });
  }
}

function recordDirectBoardChangeAudit(
  tx: StorageWriteTx,
  now: string,
  row: GoalRow,
  params: {
    readonly requestId: string;
    readonly actorId: string;
    readonly caller: StorageCaller;
    readonly createNewTurn: boolean;
    readonly turnId: string;
    readonly itemId: string;
    readonly changeRevision: number;
    readonly summary: string;
    readonly operations: readonly Record<string, unknown>[];
    readonly affectedCardRevisions: readonly {
      readonly cardId: string;
      readonly revision: number;
    }[];
    readonly assignedCardIds?: Readonly<Record<string, string>>;
  }
): void {
  const { goal } = row;
  const owner = { kind: 'workspace' as const, workspaceId: goal.workspaceId };
  const thread = readThreadRow(tx, owner, goal.threadId);
  if (!thread) throw new StorageOperationRefusalError('not_found');
  const sanitizedOperations = sanitizeAuditOperationsForGoalThread(params.operations);
  const changeItem: Item = {
    id: params.itemId,
    owner,
    threadId: goal.threadId,
    turnId: params.turnId,
    type: 'status',
    ingress: 'core',
    status: 'completed',
    level: 'info',
    title: 'Goal board change',
    summary: params.summary,
    goalBoardChange: {
      goalId: goal.goalId,
      intentRevision: goal.intentRevision,
      changeRevision: params.changeRevision,
      summary: params.summary,
      actorId: params.actorId,
      operations: sanitizedOperations,
      affectedCardRevisions: [...params.affectedCardRevisions],
      assignedCardIds: { ...(params.assignedCardIds ?? {}) },
    },
    createdAt: now,
    completedAt: now,
  };
  assertInlineBoardChangeSize(changeItem);
  const writer = { tx, now, owner, contentRoot: null, requestId: params.requestId };
  if (params.createNewTurn) {
    createTurn(writer, thread, {
      turn: {
        id: params.turnId,
        threadId: goal.threadId,
        owner,
        triggerActor: { kind: 'user', id: params.actorId },
        error: null,
        configVersion: null,
        startedAt: now,
        completedAt: null,
        durationMs: null,
      },
      preview: params.summary.slice(0, 100),
      start: true,
      captureCoverage: null,
    });
  }
  if (!params.createNewTurn) putItems(writer, params.turnId, [changeItem]);
  else endTurn(writer, params.turnId, { outcome: 'completed', items: [changeItem] });
}

function entryIds(tx: StorageReadTx, input: Extract<Change, { operation: 'goal.entry.add' }>) {
  const targetThreadId = input.targetThreadId ?? input.threadId;
  const explicitTurnId = input.targetTurnId ?? coordinatorTurnOf(input);
  const host = hostTurnOnThread(
    tx,
    input.workspaceId,
    targetThreadId,
    explicitTurnId,
    deriveEntityId('tu', ['goal_entry', input.requestId])
  );
  return {
    turnId: host.turnId,
    createNewTurn: host.createNew,
    itemId: deriveEntityId('it', ['goal_entry', input.requestId]),
  };
}

function effects(ctx: StorageReadContext, input: Change): LifecycleEffect[] {
  const { workspaceId, goalId } = addressOf(input);
  const subjectKey = { workspaceId, goalId };
  if (input.operation === 'goal.create') {
    const created: LifecycleEffect[] = [
      { object: 'Goal', subjectKey, endsIn: ['Active'] },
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
  const reader = {
    tx: ctx.tx,
    owner: { kind: 'workspace' as const, workspaceId },
    contentRoot: null,
  };
  if (input.operation === 'goal.pause')
    return [{ object: 'Goal', subjectKey, expectedVersion, endsIn: ['Blocked'] }];
  if (input.operation === 'goal.resume')
    return [{ object: 'Goal', subjectKey, expectedVersion, endsIn: ['Active'] }];
  if (input.operation === BOARD_CHANGE_APPROVAL) {
    const { pendingRequestId, turnId, createNewTurn, itemId } = boardChangeIds(ctx.tx, input);
    const auth = authorizeGoalCommand(ctx.tx, row, input, Date.now(), { verifyRuntime: false });
    if (auth.allowed && auth.mode === 'direct') {
      const cancels = input.operations.flatMap((op) =>
        op.op === 'card.cut'
          ? stopCardEffects(reader, row, op.cardId)
          : op.op === 'card.replace'
            ? op.sources.flatMap((src) => stopCardEffects(reader, row, src.cardId))
            : []
      );
      return [
        { object: 'Goal', subjectKey, expectedVersion, endsIn: [goalState(row)] },
        ...(createNewTurn
          ? [
              {
                object: 'Turn' as const,
                subjectKey: { id: turnId },
                endsIn: ['Completed'] as const,
              },
            ]
          : []),
        { object: 'Item', subjectKey: { id: itemId }, endsIn: ['Complete'] },
        ...cancels,
      ];
    }
    return [
      { object: 'Goal', subjectKey, expectedVersion, endsIn: [goalState(row)] },
      ...(createNewTurn
        ? [{ object: 'Turn' as const, subjectKey: { id: turnId }, endsIn: ['Completed'] as const }]
        : []),
      ...gateCreationEffects({
        requestId: pendingRequestId,
        requestItemId: itemId,
        blocking: false,
      }),
    ];
  }
  if (input.operation === 'goal.entry.add') {
    const { turnId, createNewTurn, itemId } = entryIds(ctx.tx, input);
    const stagnation = wouldTriggerStagnationGate(ctx.tx, row, input);
    const stagnationEffects = stagnation
      ? gateCreationEffects({
          requestId: stagnation.pendingRequestId,
          requestItemId: stagnation.requestItemId,
          blocking: false,
        })
      : [];
    return [
      { object: 'Goal', subjectKey, expectedVersion, endsIn: [goalState(row)] },
      ...(createNewTurn
        ? [{ object: 'Turn' as const, subjectKey: { id: turnId }, endsIn: ['Completed'] as const }]
        : []),
      { object: 'Item', subjectKey: { id: itemId }, endsIn: ['Complete'] },
      ...stagnationEffects,
    ];
  }
  if (input.operation === 'goal.conversation.link') {
    return [{ object: 'Goal', subjectKey, expectedVersion, endsIn: [goalState(row)] }];
  }
  if (input.operation === COMPLETION_ACCEPTANCE)
    return [
      { object: 'Goal', subjectKey, expectedVersion, endsIn: [goalState(row)] },
      ...proposeCompletionEffects(ctx.tx, row, input.requestId),
    ];
  if (
    input.operation === 'goal.card.create' ||
    input.operation === 'goal.card.edit' ||
    input.operation === 'goal.card.cancel'
  ) {
    const { turnId, createNewTurn, itemId } = singleCardChangeIds(ctx.tx, input);
    return [
      { object: 'Goal', subjectKey, expectedVersion, endsIn: [goalState(row)] },
      ...(createNewTurn
        ? [{ object: 'Turn' as const, subjectKey: { id: turnId }, endsIn: ['Completed'] as const }]
        : []),
      { object: 'Item', subjectKey: { id: itemId }, endsIn: ['Complete'] },
      ...(input.operation === 'goal.card.cancel' ? stopCardEffects(reader, row, input.cardId) : []),
    ];
  }
  if (input.operation !== 'goal.cancel')
    return [{ object: 'Goal', subjectKey, expectedVersion, endsIn: [goalState(row)] }];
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
  if (input.delegation) {
    requireOwnGoalDelegation(tx, { workspaceId, goalId }, input.delegation, input.caller, now);
  }
  const committedDelegation = input.delegation
    ? buildCommittedGoalDelegation({
        workspaceId,
        goalId,
        intentRevision: 0,
        commandRequestId: requestId,
        actorUserId: actor.userId,
        authoredAt: now,
        delegation: input.delegation,
      })
    : null;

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
  const { maxReturnsBeforeStop, ...settings } = input.settings ?? DEFAULT_UNBOUNDED_GOAL_SETTINGS;
  const goal: GoalFact = {
    goalId,
    workspaceId,
    threadId,
    responsibleUserId: actor.userId,
    responsibleActorContext: actor,
    goalMode: input.goalMode ?? 'convergent',
    intent,
    intentRevision: 0,
    intentHistory: [
      {
        revision: 0,
        intent,
        actorId: actor.userId,
        at: now,
        commandRequestId: requestId,
        delegation: committedDelegation,
      },
    ],
    delegationRevision: committedDelegation ? 0 : null,
    settings,
    returnAllowanceChanges: [
      { changeRevision: 1, actorId: actor.userId, cardId: null, maxReturnsBeforeStop },
    ],
    paused: null,
    completionEvidence: input.completionEvidence ?? [],
    lastCadenceTickAt: null,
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
    initialState: 'Active',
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

function collectAffectedCardRevisions(
  tx: StorageReadTx,
  goalId: string,
  operations: readonly z.output<typeof GoalBoardChangeOpSchema>[]
): { readonly cardId: string; readonly revision: number }[] {
  const affected = new Map<string, number>();
  const allCards = readCards(tx, goalId);
  const byId = new Map(allCards.map((c) => [c.cardId, c]));
  const addIfExisting = (cardId: string | null | undefined) => {
    if (!cardId) return;
    const found = byId.get(cardId);
    if (found) affected.set(found.cardId, found.revision);
  };
  /** Captures every ancestor along the verified parent chain so moving an ancestor invalidates stale proposals. */
  const addAncestors = (cardId: string | null | undefined) => {
    if (!cardId) return;
    const path = verifiedCardPath(byId, cardId);
    if (!path) {
      addIfExisting(cardId);
      return;
    }
    for (const ancestorId of path) addIfExisting(ancestorId);
  };
  for (const op of operations) {
    if (op.op === 'card.create') {
      addAncestors(op.parentCardId);
      for (const dep of op.dependsOn ?? []) addIfExisting(dep);
    } else if (
      op.op === 'card.edit' ||
      op.op === 'card.cut' ||
      op.op === 'card.archive' ||
      op.op === 'card.restore'
    ) {
      const card = readCard(tx, goalId, op.cardId).record;
      expectRevision(card.revision, op.expectedRevision);
      if ((op.op === 'card.edit' || op.op === 'card.cut') && (isCardClosed(card) || card.stopping))
        throw new StorageOperationRefusalError('card_cancelled');
      // Include the card and its entire ancestor chain (old and new parent chains) in the affected basis.
      addAncestors(card.cardId);
      if (op.op === 'card.edit') {
        addAncestors(op.parentCardId);
        for (const dep of op.dependsOn ?? []) addIfExisting(dep);
      }
      if (op.op === 'card.cut') {
        for (const other of allCards) {
          if (other.parentCardId === card.cardId || other.dependsOn.includes(card.cardId)) {
            affected.set(other.cardId, other.revision);
          }
        }
      }
    } else if (op.op === 'card.replace') {
      for (const targetId of op.replacementCardIds) addAncestors(targetId);
      for (const sourceSpec of op.sources) {
        const source = readCard(tx, goalId, sourceSpec.cardId).record;
        expectRevision(source.revision, sourceSpec.expectedRevision);
        if (isCardClosed(source) || source.stopping)
          throw new StorageOperationRefusalError('card_cancelled');
        addAncestors(source.cardId);
        for (const other of allCards) {
          if (other.parentCardId === source.cardId || other.dependsOn.includes(source.cardId)) {
            affected.set(other.cardId, other.revision);
          }
        }
      }
    }
  }
  return [...affected.entries()].map(([cardId, rev]) => ({ cardId, revision: rev }));
}

function apply(ctx: StorageWriteContext, input: Change): CascadeAffectedSummary | undefined {
  if (input.operation === 'goal.create') {
    create(ctx, input);
    return undefined;
  }
  const { tx, now, generation } = ctx;
  const row = current(tx, input);
  const { goal } = row;
  const auth = authorizeGoalCommand(tx, row, input, Date.parse(now));
  if (!auth.allowed) {
    throw new StorageOperationRefusalError('forbidden', {
      owner: 'History',
      check: auth.check,
      stage: 'execute',
    });
  }
  if (input.operation === 'goal.cancel') return cancel(ctx, input, row);
  const { goalId, workspaceId, threadId, requestId } = input;
  const coordinatorTurnId = coordinatorTurnOf(input);
  const { coordinatorOutput } = auth;
  const direct = auth.mode === 'direct';
  const statusOnly =
    input.operation === 'goal.entry.add' &&
    (input.entry.kind === 'measurement' ||
      input.entry.kind === 'summary' ||
      (input.workerTurnId && input.entry.kind === 'note')) &&
    !input.entry.mentions?.some((mention) => mention.kind === 'goal-holder');
  const changeRevision = goal.changeRevision + 1;
  const patch: GoalFact = {
    ...goal,
    updatedAt: now,
    changeRevision,
    ...((coordinatorOutput === threadId || statusOnly) &&
    goal.consideredRevision === goal.changeRevision
      ? { consideredRevision: changeRevision }
      : {}),
  };

  if (input.operation === 'goal.pause') {
    expectRevision(goal.changeRevision, input.expectedRevision);
    if (goal.paused !== null) throw new StorageOperationRefusalError('revision_conflict');
    patch.paused = { reason: input.reason, actorId: input.actor.userId, at: now };
    runLifecycleTransition(tx, {
      object: 'Goal',
      ownerModule: 'History',
      edgeId: 'G2_',
      subjectKey: { workspaceId, goalId },
      expectedVersion: goal.changeRevision,
      originalKey: original(input),
      requestId,
      committedAt: now,
      evidence: { generation: generation ?? 1, policyAllows: true },
      decide: () => ({ authorized: true, patch }),
    });
    return undefined;
  }

  if (input.operation === 'goal.resume') {
    expectRevision(goal.changeRevision, input.expectedRevision);
    if (goal.paused === null) throw new StorageOperationRefusalError('revision_conflict');
    patch.paused = null;
    runLifecycleTransition(tx, {
      object: 'Goal',
      ownerModule: 'History',
      edgeId: 'G1_',
      subjectKey: { workspaceId, goalId },
      expectedVersion: goal.changeRevision,
      originalKey: original(input),
      requestId,
      committedAt: now,
      evidence: { generation: generation ?? 1, policyAllows: true },
      decide: () => ({ authorized: true, patch }),
    });
    return undefined;
  }

  let affected: CascadeAffectedSummary | undefined;
  if (input.operation === 'goal.intent.revise') {
    expectRevision(goal.intentRevision, input.expectedRevision);
    if (input.delegation !== undefined && input.actor.userId !== goal.responsibleUserId) {
      throw new StorageOperationRefusalError('forbidden', {
        owner: 'History',
        check: 'goal-delegation-grantor',
        stage: 'execute',
      });
    }
    const nextIntentRev = goal.intentRevision + 1;
    let nextDelegation: GoalFact['intentHistory'][number]['delegation'] = null;
    if (input.delegation !== undefined && input.delegation !== null) {
      requireOwnGoalDelegation(tx, { workspaceId, goalId }, input.delegation, input.caller, now);
      nextDelegation = buildCommittedGoalDelegation({
        workspaceId,
        goalId,
        intentRevision: nextIntentRev,
        commandRequestId: requestId,
        actorUserId: input.actor.userId,
        authoredAt: now,
        delegation: input.delegation,
      });
      patch.delegationRevision = nextIntentRev;
    } else if (input.delegation === null) {
      patch.delegationRevision = null;
    }
    patch.intent = input.intent;
    patch.intentRevision = nextIntentRev;
    if (input.completionEvidence !== undefined) {
      patch.completionEvidence = input.completionEvidence;
    }
    patch.intentHistory = [
      ...goal.intentHistory,
      {
        revision: nextIntentRev,
        intent: input.intent,
        actorId: input.actor.userId,
        at: now,
        commandRequestId: requestId,
        delegation: nextDelegation,
      },
    ];
  } else if (input.operation === 'goal.settings.update') {
    expectRevision(goal.changeRevision, input.expectedRevision);
    const { maxReturnsBeforeStop, ...settings } = input.settings;
    const changed = maxReturnsBeforeStop !== returnAllowance(goal).maxReturnsBeforeStop;
    const cardId = input.continueCardId ?? null;
    if (cardId) {
      const card = readCard(tx, goalId, cardId).record;
      if (
        changed ||
        maxReturnsBeforeStop === null ||
        isCardClosed(card) ||
        goalResults(tx, goal, undefined, undefined, undefined, input.contentRoot).returnCount(
          cardId
        ) < maxReturnsBeforeStop
      )
        throw new StorageOperationRefusalError('revision_conflict');
    }
    if (changed || cardId)
      patch.returnAllowanceChanges = [
        ...goal.returnAllowanceChanges,
        { changeRevision, actorId: input.actor.userId, cardId, maxReturnsBeforeStop },
      ];
    patch.settings = settings;
  } else if (input.operation === BOARD_CHANGE_APPROVAL) {
    const existingCardsById = new Map(readCards(tx, goalId).map((c) => [c.cardId, c]));
    for (const op of input.operations) {
      if ((op.op === 'card.create' || op.op === 'card.edit') && op.upstreamInputs !== undefined) {
        const options = { cardsById: existingCardsById, contentRoot: input.contentRoot };
        if (op.op === 'card.create') {
          assertValidUpstreamInputsInTx(tx, workspaceId, op.upstreamInputs, input.caller, options);
        } else {
          assertValidUpstreamInputChangeInTx(
            tx,
            workspaceId,
            readCard(tx, goalId, op.cardId).record.upstreamInputs,
            op.upstreamInputs,
            input.caller,
            options
          );
        }
      }
    }
    const affectedCardRevisions = collectAffectedCardRevisions(tx, goalId, input.operations);
    const owner = { kind: 'workspace' as const, workspaceId };
    const thread = readThreadRow(tx, owner, threadId);
    if (!thread) throw new StorageOperationRefusalError('not_found');
    const { pendingRequestId, turnId, createNewTurn, itemId } = boardChangeIds(tx, input);
    const writer = { tx, now, owner, contentRoot: null, requestId };
    // Refuse batches whose audit Status Item would exceed inline content storage limit (65,536 bytes).
    assertInlineBoardChangeSize({
      goalId,
      intentRevision: goal.intentRevision,
      changeRevision,
      summary: input.summary,
      actorId: input.actor.userId,
      operations: input.operations,
      affectedCardRevisions,
      assignedCardIds: {},
    });
    if (direct) {
      const { assignedCardIds } = applyBoardChangeOperations(
        ctx,
        row,
        input.operations,
        input.actor.userId,
        requestId,
        input.caller
      );
      if (createNewTurn) {
        createTurn(writer, thread, {
          turn: {
            id: turnId,
            threadId,
            owner,
            triggerActor: { kind: 'user', id: input.actor.userId },
            error: null,
            configVersion: null,
            startedAt: now,
            completedAt: null,
            durationMs: null,
          },
          preview: 'Board change applied',
          start: true,
          captureCoverage: null,
        });
      }
      const sanitizedOperations = sanitizeAuditOperationsForGoalThread(input.operations);
      const changeItem: Item = {
        id: itemId,
        owner,
        threadId,
        turnId,
        type: 'status',
        ingress: 'core',
        status: 'completed',
        level: 'info',
        title: 'Goal board change',
        summary: input.summary,
        goalBoardChange: {
          goalId,
          intentRevision: goal.intentRevision,
          changeRevision,
          summary: input.summary,
          actorId: input.actor.userId,
          operations: sanitizedOperations,
          affectedCardRevisions,
          assignedCardIds,
        },
        createdAt: now,
        completedAt: now,
      };
      assertInlineBoardChangeSize(changeItem);
      if (!createNewTurn) putItems(writer, turnId, [changeItem]);
      else endTurn(writer, turnId, { outcome: 'completed', items: [changeItem] });
    } else {
      if (!generation) throw new StorageOperationRefusalError('recovery_required');
      const proposalDigest = boardChangeProposalDigest({
        goalId,
        intentRevision: goal.intentRevision,
        operations: input.operations,
        affectedCardRevisions,
      });
      if (createNewTurn) {
        createTurn(writer, thread, {
          turn: {
            id: turnId,
            threadId,
            owner,
            triggerActor: { kind: 'user', id: input.actor.userId },
            error: null,
            configVersion: null,
            startedAt: now,
            completedAt: null,
            durationMs: null,
          },
          preview: 'Board change proposed',
          start: true,
          captureCoverage: null,
        });
      }
      createGateInTx(ctx, {
        requestId: pendingRequestId,
        workspaceId,
        threadId,
        raisingTurnId: turnId,
        requestItemId: itemId,
        kind: 'approval',
        ...(coordinatorTurnId
          ? { requesterKind: 'coordinator' as const, agentId: GOAL_COORDINATOR_AGENT_ID }
          : { requesterKind: 'person' as const }),
        responsibleUserId: goal.responsibleUserId,
        expectedGeneration: generation,
        expectedTurnRevision: 0,
        blocking: false,
        approval: {
          kind: 'permission',
          title: 'Approve Goal board change',
          description: input.summary,
        },
        governedIntent: {
          operation: BOARD_CHANGE_APPROVAL,
          goalId,
          intentRevision: goal.intentRevision,
          summary: input.summary,
          operations: input.operations,
          affectedCardRevisions,
          proposalDigest,
        },
        now,
      });
      if (createNewTurn) endTurn(writer, turnId, { outcome: 'completed' });
    }
  } else if (input.operation === 'goal.conversation.link') {
    const owner = { kind: 'workspace' as const, workspaceId };
    const convThreadId =
      input.conversationThreadId ?? deriveEntityId('th', ['goal-conv', goalId, requestId]);
    const existing = readThreadRow(tx, owner, convThreadId);
    if (!existing) {
      const writer = { tx, now, owner, contentRoot: null, requestId };
      const title = (input.title ?? `Conversation: ${goal.intent}`).slice(0, 100);
      createThread(writer, {
        id: convThreadId,
        owner,
        entryPath: 'conversation',
        threadSource: 'conversation',
        name: title,
        preview: title,
        status: 'active',
        visibility: 'workspace',
        parentThreadId: threadId,
        createdAt: now,
        updatedAt: now,
      });
    } else if (
      !mayReadThreadRecord(existing.thread, input.caller) ||
      existing.thread.parentThreadId !== threadId ||
      existing.thread.threadSource !== 'conversation'
    ) {
      throw new StorageOperationRefusalError('not_found');
    }
  } else if (input.operation === 'goal.entry.add') {
    const owner = { kind: 'workspace' as const, workspaceId };
    const target = reviewTarget(tx, row, input);
    const worker =
      input.workerTurnId && input.targetThreadId
        ? readActiveTurnRow(tx, owner, input.targetThreadId)?.turn
        : null;
    const agentId = coordinatorTurnId ? GOAL_COORDINATOR_AGENT_ID : worker?.agentId;
    const author = agentId
      ? { kind: 'agent' as const, id: agentId, responsibleUserId: input.actor.userId }
      : { kind: 'user' as const, id: input.actor.userId };
    let entry = GoalEntryPayloadSchema.parse(
      input.entry.kind === 'review'
        ? {
            ...input.entry,
            author,
            changeRevision,
            requirementRevision: target?.delivery.attempt.requirementRevision ?? null,
            ...(target
              ? {
                  cardRevision: target.delivery.attempt.cardRevision,
                  artifactRefs: target.delivery.resultRefs,
                }
              : {}),
          }
        : { ...input.entry, author }
    );
    if (entry.kind === 'unknown' || entry.goalId !== goalId)
      throw new StorageOperationRefusalError('invalid_request');
    const targetThreadId = input.targetThreadId ?? threadId;
    const thread = readThreadRow(tx, owner, targetThreadId);
    if (!thread || !mayReadThreadRecord(thread.thread, input.caller))
      throw new StorageOperationRefusalError('not_found');
    const targetTaskLink = readTaskLink(tx, targetThreadId);
    if (targetThreadId !== threadId && targetTaskLink?.goalId !== goalId)
      throw new StorageOperationRefusalError('forbidden');
    const active = readActiveTurnRow(tx, owner, targetThreadId)?.turn;
    if (
      (input.targetTurnId && active?.id !== input.targetTurnId) ||
      (input.workerTurnId && input.targetTurnId !== input.workerTurnId)
    ) {
      throw new StorageOperationRefusalError('revision_conflict');
    }

    let cardRow: ReturnType<typeof readCard> | null = null;
    if (entry.cardId !== null) {
      cardRow = readCard(tx, goalId, entry.cardId);
      if (targetTaskLink && targetTaskLink.cardId !== cardRow.record.cardId)
        throw new StorageOperationRefusalError('forbidden');
    }

    // Server-owned durable node order and work basis for summary entries (never clocks).
    if (entry.kind === 'summary') {
      const card = cardRow ?? readCard(tx, goalId, entry.cardId);
      const basis = input.workerTurnId ? targetTaskLink : null;
      const taskSequence = basis?.taskSequence ?? 0;
      const cardTaskThreads = readTaskLinks(tx, goalId)
        .filter((link) => link.cardId === card.record.cardId)
        .map((link) => link.threadId);
      const { nextNodeOrder, latestSummaryItemId, maxTaskSequence, maxRequirementRevision } =
        nextCardSummaryOrderInTx(tx, workspaceId, goalId, card.record.cardId, [
          threadId,
          ...cardTaskThreads,
        ]);
      if (
        (basis
          ? basis.requirementRevision !== card.record.requirementRevision ||
            goalResults(
              tx,
              goal,
              undefined,
              undefined,
              undefined,
              input.contentRoot
            ).upstreamChanged(card.record, basis)
          : entry.cardRevision !== card.record.revision) ||
        (card.record.requirementRevision === maxRequirementRevision &&
          taskSequence > 0 &&
          taskSequence < maxTaskSequence)
      ) {
        throw new StorageOperationRefusalError('revision_conflict');
      }
      entry = {
        ...entry,
        cardRevision: basis?.cardRevision ?? card.record.revision,
        requirementRevision: basis?.requirementRevision ?? card.record.requirementRevision,
        nodeOrder: nextNodeOrder,
        taskSequence,
        supersedesItemId: entry.supersedesItemId ?? latestSummaryItemId,
      };
    }

    const stagnationTrigger = wouldTriggerStagnationGate(tx, row, input);
    const { turnId, createNewTurn, itemId } = entryIds(tx, input);
    const writer = { tx, now, owner, contentRoot: null, requestId };
    if (createNewTurn) {
      createTurn(writer, thread, {
        turn: {
          id: turnId,
          threadId: targetThreadId,
          owner,
          triggerActor: { kind: 'user', id: input.actor.userId },
          error: null,
          configVersion: null,
          startedAt: now,
          completedAt: null,
          durationMs: null,
        },
        preview: `Goal ${entry.kind}`,
        start: true,
        captureCoverage: null,
      });
    }
    const statusItem: Item = {
      id: itemId,
      owner,
      threadId: targetThreadId,
      turnId,
      type: 'status',
      ingress: 'core',
      status: 'completed',
      level: entry.kind === 'review' && entry.outcome !== 'accept' ? 'warning' : 'info',
      title: `Goal ${entry.kind}`,
      summary: 'body' in entry && entry.body ? entry.body : `${entry.kind} recorded.`,
      goalEntry: entry,
      createdAt: now,
      completedAt: now,
    };
    putItems(writer, turnId, [statusItem]);

    // Raise non-blocking stagnation Elicitation Gate when formal returns reach maxReturnsBeforeStop.
    if (stagnationTrigger) {
      if (!generation) throw new StorageOperationRefusalError('recovery_required');
      const card = readCard(tx, goalId, stagnationTrigger.cardId).record;
      createGateInTx(ctx, {
        requestId: stagnationTrigger.pendingRequestId,
        workspaceId,
        threadId: targetThreadId,
        raisingTurnId: turnId,
        requestItemId: stagnationTrigger.requestItemId,
        kind: 'user-input',
        requesterKind: coordinatorTurnId ? 'coordinator' : 'person',
        ...(coordinatorTurnId ? { agentId: GOAL_COORDINATOR_AGENT_ID } : {}),
        responsibleUserId: goal.responsibleUserId,
        expectedGeneration: generation,
        expectedTurnRevision: 0,
        blocking: false,
        prompt: `Card "${card.description}" reached ${returnAllowance(goal, card.cardId).maxReturnsBeforeStop} formal returns. Only an explicit continuation or a change to the return limit releases the stop.`,
        questions: [
          {
            id: 'stagnation-action',
            header: 'Stagnation stop',
            question: 'How should this card proceed?',
            options: [
              {
                label: 'Review the work',
                description:
                  'Review the feedback before deciding whether to continue this card on the board.',
              },
              {
                label: 'Park card',
                description: 'Park the card with a reason while other lines continue.',
              },
              {
                label: 'Cut card',
                description: 'Cut the card with a reason and rewire any dependent cards.',
              },
            ],
            isOther: true,
            isSecret: false,
          },
        ],
        now,
      });
    }

    if (createNewTurn) endTurn(writer, turnId, { outcome: 'completed' });

    // Resolve stable role mentions and structural reports through shared Goal-free turns/agent-delivery.
    if (generation) {
      const entryActor = entry.author;
      const contentDigest = `sha256:${sha256CanonicalJson({ itemId, goalEntry: entry })}`;
      const contentText =
        'body' in entry && entry.body ? entry.body : `Goal ${entry.kind} (${itemId})`;
      const allLinks = readTaskLinks(tx, goalId);

      const deliverResolved = (params: {
        readonly occurrenceId: string;
        readonly sourceKind: 'mention' | 'report';
        readonly recipientThreadId: string;
        readonly recipientAgentId: string;
      }) => {
        const recipientThread = readThreadRow(tx, owner, params.recipientThreadId)?.thread;
        if (!recipientThread) return;
        const canReadSource = mayUseThreadForDestination(thread.thread, input.caller, {
          output: recipientThread,
          isForEveryMember: false,
        });
        recordAgentDeliveryInTx(
          tx,
          now,
          {
            occurrenceId: params.occurrenceId,
            workspaceId,
            recipientThreadId: params.recipientThreadId,
            recipientAgentId: params.recipientAgentId,
            expectedGeneration: generation,
            source: {
              kind: params.sourceKind,
              sourceRef: `item:${itemId}`,
              actor: entryActor,
            },
            contentRef: `item:${itemId}`,
            contentDigest,
            contentText,
            untrustedContext: false,
            authorizationRef: {
              ownerKind: 'work-item',
              targetId: itemId,
            },
          },
          canReadSource
            ? { state: 'queued', deliveryMode: 'next-input' }
            : { state: 'refused', refusalReason: 'source_not_readable' }
        );
      };

      for (const mention of entry.mentions ?? []) {
        if (mention.kind === 'person') continue;
        if (mention.kind === 'goal-holder') {
          deliverResolved({
            occurrenceId: mentionOccurrenceId(itemId, mention),
            sourceKind: 'mention',
            recipientThreadId: threadId,
            recipientAgentId: GOAL_COORDINATOR_AGENT_ID,
          });
          continue;
        }
        const activeRoleLink = allLinks
          .filter((link) => {
            if (link.cardId !== mention.cardId) return false;
            const roleMatch =
              mention.role === 'reviewer' ? link.role === 'reviewer' : link.role !== 'reviewer';
            if (!roleMatch) return false;
            const taskRow = readTask(tx, taskKey(workspaceId, link.threadId));
            return taskRow?.fact.state === 'Active';
          })
          .sort((left, right) => right.taskSequence - left.taskSequence)[0];
        if (!activeRoleLink) continue;
        const activeTurn = readActiveTurnRow(tx, owner, activeRoleLink.threadId);
        const recipientAgentId = activeTurn?.turn.agentId ?? null;
        if (!recipientAgentId) continue;
        deliverResolved({
          occurrenceId: mentionOccurrenceId(itemId, mention),
          sourceKind: 'mention',
          recipientThreadId: activeRoleLink.threadId,
          recipientAgentId,
        });
      }

      if (
        targetTaskLink &&
        targetThreadId !== threadId &&
        (entry.kind === 'review' || entry.kind === 'decision')
      ) {
        deliverResolved({
          occurrenceId: `report:${itemId}:goal-holder`,
          sourceKind: 'report',
          recipientThreadId: threadId,
          recipientAgentId: GOAL_COORDINATOR_AGENT_ID,
        });
      }
    }
  } else if (input.operation === COMPLETION_ACCEPTANCE) {
    proposeCompletion(ctx, row, input);
  } else if (input.operation === 'goal.card.create') {
    const cardId = `gc_${requestId}`;
    const disposition = input.disposition ?? 'selected';
    const dispositionReason = input.dispositionReason ?? null;
    if (disposition === 'parked' && !dispositionReason)
      throw new StorageOperationRefusalError('invalid_request');
    const existingCardsBeforeCreate = readCards(tx, goalId);
    const existingCardsByIdBeforeCreate = new Map(
      existingCardsBeforeCreate.map((c) => [c.cardId, c])
    );
    if (input.upstreamInputs?.length) {
      assertValidUpstreamInputsInTx(tx, workspaceId, input.upstreamInputs, input.caller, {
        cardsById: existingCardsByIdBeforeCreate,
        contentRoot: input.contentRoot,
      });
    }
    const createAffected = new Map<string, number>();
    if (input.parentCardId) {
      const path = verifiedCardPath(existingCardsByIdBeforeCreate, input.parentCardId);
      for (const cid of path ?? [input.parentCardId]) {
        const found = existingCardsByIdBeforeCreate.get(cid);
        if (found) createAffected.set(found.cardId, found.revision);
      }
    }
    for (const dep of input.dependsOn ?? []) {
      const found = existingCardsByIdBeforeCreate.get(dep);
      if (found) createAffected.set(found.cardId, found.revision);
    }
    const value = StoredGoalCardV1Schema.parse({
      cardId,
      goalId,
      description: input.description,
      boardOrder: input.boardOrder ?? nextCardBoardOrder(tx, goalId),
      revision: 0,
      requirementRevision: 0,
      acceptanceCriteria: input.acceptanceCriteria ?? [],
      line: input.line ?? null,
      wave: input.wave ?? null,
      labels: input.labels ?? [],
      archived: null,
      disposition,
      dispositionReason,
      parentCardId: input.parentCardId ?? null,
      dependsOn: input.dependsOn ?? [],
      replacedBy: [],
      claimedScopes: input.claimedScopes ?? [],
      startAt: input.startAt ?? null,
      dueAt: input.dueAt ?? null,
      dueAtRequired: input.dueAtRequired ?? false,
      upstreamInputs: input.upstreamInputs ?? [],
      designatedKnowledgePages: input.designatedKnowledgePages ?? [],
      createdAt: now,
      updatedAt: now,
    });
    insertCard(tx, value);
    if (hasCardRelationViolation(validateCardRelations(readCards(tx, goalId))))
      throw new StorageOperationRefusalError('invalid_request');
    const { turnId, createNewTurn, itemId } = singleCardChangeIds(tx, input);
    recordDirectBoardChangeAudit(tx, now, row, {
      requestId,
      actorId: input.actor.userId,
      caller: input.caller,
      createNewTurn,
      turnId,
      itemId,
      changeRevision,
      summary: `Create card: ${input.description}`,
      operations: [
        {
          op: 'card.create',
          cardId,
          description: value.description,
          boardOrder: value.boardOrder,
          acceptanceCriteria: value.acceptanceCriteria,
          line: value.line,
          wave: value.wave,
          labels: value.labels,
          disposition: value.disposition,
          dispositionReason: value.dispositionReason,
          parentCardId: value.parentCardId,
          dependsOn: value.dependsOn,
          claimedScopes: value.claimedScopes,
          startAt: value.startAt,
          dueAt: value.dueAt,
          dueAtRequired: value.dueAtRequired,
          upstreamInputs: value.upstreamInputs,
          designatedKnowledgePages: value.designatedKnowledgePages,
        },
      ],
      affectedCardRevisions: [...createAffected.entries()].map(([cid, rev]) => ({
        cardId: cid,
        revision: rev,
      })),
      assignedCardIds: { [cardId]: cardId },
    });
  } else {
    const card = readCard(tx, goalId, input.cardId);
    expectRevision(card.record.revision, input.expectedRevision);
    if (isCardClosed(card.record) || card.record.stopping)
      throw new StorageOperationRefusalError('card_cancelled');
    if (input.operation === 'goal.card.cancel') {
      affected = assertGoalCascadeInTx(tx, input, row, coordinatorTurnId);
      const owner = { kind: 'workspace' as const, workspaceId };
      const writer = { tx, now, owner, contentRoot: null, requestId, generation: ctx.generation };
      cancelCard(writer, row, card, { actorId: input.actor.userId, reason: input.reason });
      // Enforce that cutting a single card never leaves dangling dependents or sub-cards.
      if (hasCardRelationViolation(validateCardRelations(readCards(tx, goalId))))
        throw new StorageOperationRefusalError('invalid_request');
      const { turnId, createNewTurn, itemId } = singleCardChangeIds(tx, input);
      recordDirectBoardChangeAudit(tx, now, row, {
        requestId,
        actorId: input.actor.userId,
        caller: input.caller,
        createNewTurn,
        turnId,
        itemId,
        changeRevision,
        summary: `Cut card ${card.record.cardId}: ${input.reason}`,
        operations: [
          {
            op: 'card.cut',
            cardId: card.record.cardId,
            expectedRevision: card.record.revision,
            reason: input.reason,
          },
        ],
        affectedCardRevisions: [{ cardId: card.record.cardId, revision: card.record.revision }],
      });
    } else {
      const nextDisposition = input.disposition ?? card.record.disposition;
      const nextReason =
        input.dispositionReason !== undefined
          ? input.dispositionReason
          : card.record.dispositionReason;
      if (nextDisposition === 'parked' && !nextReason)
        throw new StorageOperationRefusalError('invalid_request');
      const existingCardsBeforeEdit = readCards(tx, goalId);
      const existingCardsByIdBeforeEdit = new Map(
        existingCardsBeforeEdit.map((c) => [c.cardId, c])
      );
      if (input.upstreamInputs !== undefined) {
        assertValidUpstreamInputChangeInTx(
          tx,
          workspaceId,
          card.record.upstreamInputs,
          input.upstreamInputs,
          input.caller,
          {
            cardsById: existingCardsByIdBeforeEdit,
            contentRoot: input.contentRoot,
          }
        );
      }
      const editAffected = new Map<string, number>();
      for (const anchorId of [card.record.cardId, input.parentCardId]) {
        if (!anchorId) continue;
        const path = verifiedCardPath(existingCardsByIdBeforeEdit, anchorId);
        for (const cid of path ?? [anchorId]) {
          const found = existingCardsByIdBeforeEdit.get(cid);
          if (found) editAffected.set(found.cardId, found.revision);
        }
      }
      for (const dep of input.dependsOn ?? []) {
        const found = existingCardsByIdBeforeEdit.get(dep);
        if (found) editAffected.set(found.cardId, found.revision);
      }
      changeCard(tx, card, now, {
        description: input.description,
        ...(input.boardOrder !== undefined ? { boardOrder: input.boardOrder } : {}),
        ...(input.acceptanceCriteria !== undefined
          ? { acceptanceCriteria: input.acceptanceCriteria }
          : {}),
        ...(input.line !== undefined ? { line: input.line } : {}),
        ...(input.wave !== undefined ? { wave: input.wave } : {}),
        ...(input.labels !== undefined ? { labels: input.labels } : {}),
        ...(input.disposition !== undefined ? { disposition: input.disposition } : {}),
        ...(input.dispositionReason !== undefined
          ? { dispositionReason: input.dispositionReason }
          : {}),
        ...(input.parentCardId !== undefined ? { parentCardId: input.parentCardId } : {}),
        ...(input.dependsOn !== undefined ? { dependsOn: input.dependsOn } : {}),
        ...(input.claimedScopes !== undefined ? { claimedScopes: input.claimedScopes } : {}),
        ...(input.startAt !== undefined ? { startAt: input.startAt } : {}),
        ...(input.dueAt !== undefined ? { dueAt: input.dueAt } : {}),
        ...(input.dueAtRequired !== undefined ? { dueAtRequired: input.dueAtRequired } : {}),
        ...(input.upstreamInputs !== undefined ? { upstreamInputs: input.upstreamInputs } : {}),
        ...(input.designatedKnowledgePages !== undefined
          ? { designatedKnowledgePages: input.designatedKnowledgePages }
          : {}),
      });
      if (hasCardRelationViolation(validateCardRelations(readCards(tx, goalId))))
        throw new StorageOperationRefusalError('invalid_request');
      const { turnId, createNewTurn, itemId } = singleCardChangeIds(tx, input);
      recordDirectBoardChangeAudit(tx, now, row, {
        requestId,
        actorId: input.actor.userId,
        caller: input.caller,
        createNewTurn,
        turnId,
        itemId,
        changeRevision,
        summary: `Edit card ${card.record.cardId}: ${input.description}`,
        operations: [
          {
            op: 'card.edit',
            cardId: card.record.cardId,
            expectedRevision: card.record.revision,
            description: input.description,
            ...(input.boardOrder !== undefined ? { boardOrder: input.boardOrder } : {}),
            ...(input.acceptanceCriteria !== undefined
              ? { acceptanceCriteria: input.acceptanceCriteria }
              : {}),
            ...(input.line !== undefined ? { line: input.line } : {}),
            ...(input.wave !== undefined ? { wave: input.wave } : {}),
            ...(input.labels !== undefined ? { labels: input.labels } : {}),
            ...(input.disposition !== undefined ? { disposition: input.disposition } : {}),
            ...(input.dispositionReason !== undefined
              ? { dispositionReason: input.dispositionReason }
              : {}),
            ...(input.parentCardId !== undefined ? { parentCardId: input.parentCardId } : {}),
            ...(input.dependsOn !== undefined ? { dependsOn: input.dependsOn } : {}),
            ...(input.claimedScopes !== undefined ? { claimedScopes: input.claimedScopes } : {}),
            ...(input.startAt !== undefined ? { startAt: input.startAt } : {}),
            ...(input.dueAt !== undefined ? { dueAt: input.dueAt } : {}),
            ...(input.dueAtRequired !== undefined ? { dueAtRequired: input.dueAtRequired } : {}),
            ...(input.upstreamInputs !== undefined ? { upstreamInputs: input.upstreamInputs } : {}),
            ...(input.designatedKnowledgePages !== undefined
              ? { designatedKnowledgePages: input.designatedKnowledgePages }
              : {}),
          },
        ],
        affectedCardRevisions: [...editAffected.entries()].map(([cid, rev]) => ({
          cardId: cid,
          revision: rev,
        })),
      });
    }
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
        projectGoal(
          tx,
          current(tx, input),
          input.caller,
          input.contentRoot,
          undefined,
          coordinatorTurnOf(input)
            ? requireRunningCoordinator(
                tx,
                current(tx, input),
                coordinatorTurnOf(input)!,
                input.caller,
                true
              )
            : 'workerTurnId' in input && input.workerTurnId
              ? input.targetThreadId
              : undefined
        ),
    },
    receipt: {
      mode: 'required' as const,
      commandName: operation,
      keyFromInput: (input: Change) => {
        const { caller: _caller, contentRoot: _root, actor, requestId, ...rawSemantic } = input;
        const semanticInput = { ...rawSemantic } as Record<string, unknown>;
        delete semanticInput.workerIntentRevision;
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
          return 'key-used';
        return 'never-happened';
      },
    },
    handler: (ctx: StorageWriteContext, input: Change): CascadeAffectedSummary | undefined => {
      const affected = apply(ctx, input);
      const { workspaceId, threadId, goalId } = addressOf(input);
      const turnId = coordinatorTurnOf(input);
      const { userId } = input.actor;
      const agentId = turnId
        ? GOAL_COORDINATOR_AGENT_ID
        : 'workerTurnId' in input && input.workerTurnId && input.targetThreadId
          ? readActiveTurnRow(ctx.tx, { kind: 'workspace', workspaceId }, input.targetThreadId)
              ?.turn.agentId
          : null;
      const auditActor = agentId
        ? ({ kind: 'agent', id: agentId, responsibleUserId: userId } as const)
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
    validateInput: (payload: unknown) => goalRead.parse(payload),
    validateOutput: (value: unknown) => GoalViewSchema.parse(value),
    authorize: (ctx: StorageReadContext, input: Lookup) =>
      authorizeWorkspaceCaller(ctx, input.workspaceId, input.caller),
    handler: (ctx: StorageReadContext, input: z.output<typeof goalRead>) => {
      const row = visibleGoal(ctx.tx, input, input.caller);
      const output =
        row && input.coordinatorTurnId
          ? requireRunningCoordinator(ctx.tx, row, input.coordinatorTurnId, input.caller)
          : input.outputThreadId;
      return projectGoal(
        ctx.tx,
        row,
        input.caller,
        goalContentRoot(ctx.dataRoot, input.workspaceId),
        input.inputAt,
        output
      );
    },
  },
  decisions: {
    kind: 'read',
    op: 'history.goal.decisions',
    families: ['workspace'],
    bindSubject: (input: Lookup) => `workspace:${input.workspaceId}`,
    validateInput: (payload: unknown) => decisionLookup.parse(payload),
    validateOutput: (value: unknown) => decisionView.parse(value),
    authorize: (ctx: StorageReadContext, input: Lookup) =>
      authorizeWorkspaceCaller(ctx, input.workspaceId, input.caller),
    handler: ({ tx }: StorageReadContext, input: z.output<typeof decisionLookup>) => {
      const { workspaceId, goalId, threadId, caller, outputThreadId } = input;
      const owner = { kind: 'workspace' as const, workspaceId };
      const output = readThreadRow(tx, owner, outputThreadId)?.thread;
      if (
        !visibleGoal(tx, input, caller) ||
        !output ||
        !mayReadThreadRecord(output, caller) ||
        (output.id !== threadId &&
          (output.threadSource !== 'conversation' || output.parentThreadId !== threadId))
      )
        throw new StorageOperationRefusalError('not_found');
      const visible = [threadId, ...readTaskLinks(tx, goalId).map((link) => link.threadId)].filter(
        (id) => {
          const source = readThreadRow(tx, owner, id)?.thread;
          return source && mayUseThreadForDestination(source, caller, { output });
        }
      );
      if (!visible.includes(threadId)) throw new StorageOperationRefusalError('not_found');
      // Goal Thread entries are ordered by admission. Put new directions before Task decisions.
      return activeGoalDecisionsInTx(tx, workspaceId, goalId, visible)
        .reverse()
        .sort((a, b) => Number(b.threadId === threadId) - Number(a.threadId === threadId))
        .flatMap(({ id, goalEntry }) =>
          goalEntry?.kind === 'decision' ? [{ ...goalEntry, itemId: id }] : []
        );
    },
  },
  check: {
    kind: 'read',
    op: 'history.goal.check',
    families: ['workspace'],
    bindSubject: (input: Lookup) => `workspace:${input.workspaceId}`,
    validateInput: (payload: unknown) => lookup.parse(payload),
    validateOutput: (value: unknown) => GoalViewSchema.shape.board.unwrap().parse(value),
    authorize: (ctx: StorageReadContext, input: Lookup) =>
      authorizeWorkspaceCaller(ctx, input.workspaceId, input.caller),
    handler: (ctx: StorageReadContext, input: Lookup) => {
      const row = visibleGoal(ctx.tx, input, input.caller);
      if (!row) throw new StorageOperationRefusalError('not_found');
      return checkGoalBoard(
        ctx.tx,
        row,
        Date.now(),
        input.caller,
        goalContentRoot(ctx.dataRoot, input.workspaceId)
      );
    },
  },
  'goal.create': write('goal.create'),
  'goal.intent.revise': write('goal.intent.revise'),
  'goal.settings.update': write('goal.settings.update'),
  'goal.pause': write('goal.pause'),
  'goal.resume': write('goal.resume'),
  'goal.card.create': write('goal.card.create'),
  'goal.card.edit': write('goal.card.edit'),
  'goal.card.cancel': write('goal.card.cancel'),
  'goal.change.propose': write(BOARD_CHANGE_APPROVAL),
  'goal.entry.add': write('goal.entry.add'),
  'goal.conversation.link': write('goal.conversation.link'),
  'goal.completion.accept': write('goal.completion.accept'),
  'goal.cancel': write('goal.cancel'),
  graph: {
    kind: 'read',
    op: 'history.goal.graph',
    families: ['workspace'],
    bindSubject: (input: Lookup & { readonly cardId: string }) => `workspace:${input.workspaceId}`,
    validateInput: (payload: unknown) => lookup.extend({ cardId: id }).parse(payload),
    validateOutput: (value: unknown) =>
      z
        .strictObject({
          blockers: z.array(id),
          ancestors: z.array(id),
          descendants: z.array(id),
          replacedChain: z.array(id),
        })
        .parse(value),
    authorize: (ctx: StorageReadContext, input: Lookup & { readonly cardId: string }) =>
      authorizeWorkspaceCaller(ctx, input.workspaceId, input.caller),
    handler: (ctx: StorageReadContext, input: Lookup & { readonly cardId: string }) => {
      const row = visibleGoal(ctx.tx, input, input.caller);
      if (!row) throw new StorageOperationRefusalError('not_found');
      return queryCardGraph(
        projectGoal(ctx.tx, row, input.caller, goalContentRoot(ctx.dataRoot, input.workspaceId))
          .cards,
        input.cardId
      );
    },
  },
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
      requireRunningCoordinator(ctx.tx, row, input.turnId, input.caller);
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
      requireApprovableGoalRequest(ctx.tx, gate, intent, input.caller, ctx.dataRoot);
      return null;
    },
  },
  /** Whether this Goal currently holds a live delegation granted by the calling person. */
  delegationActive: {
    kind: 'read',
    op: 'history.goal.delegation-active',
    families: ['workspace'],
    bindSubject: (input: Lookup) => `workspace:${input.workspaceId}`,
    validateInput: (payload: unknown) => lookup.parse(payload),
    validateOutput: (value: unknown) => z.boolean().parse(value),
    authorize: (ctx: StorageReadContext, input: Lookup) =>
      authorizeWorkspaceCaller(ctx, input.workspaceId, input.caller),
    handler: (ctx: StorageReadContext, input: Lookup) => {
      if (input.caller.kind !== 'user') return false;
      const row = visibleGoal(ctx.tx, input, input.caller);
      if (!row) return false;
      const grant = resolveCurrentGoalDelegation(row, Date.now());
      return grant !== null && grant.grantorUserId === input.caller.userId;
    },
  },
});
