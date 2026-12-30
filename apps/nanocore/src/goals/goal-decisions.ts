import { deriveEntityId, type Item, type PolicyDelegationV1Schema } from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import { type GoalBoardChangeOp, GoalBoardChangeProposalSchema } from '@openkit/protocol/retained';
import { z } from 'zod';
import { endPendingGate, SELECT_GATE_COLUMNS } from '../history/gate-records.js';
import type { HistoryReader } from '../history/history-events.js';
import { putItems } from '../history/history-items.js';
import { readActiveTurnRow, readThreadRow } from '../history/history-records.js';
import { createTurn, endTurn } from '../history/history-turns.js';
import { verifyGoalDelegationWorkGrantInTx } from '../policy/work-policy-grants.js';
import {
  StorageOperationRefusalError,
  type StorageReadTx,
  type StorageWriteContext,
  type StorageWriteTx,
} from '../storage/core-write-operation-table.js';
import { readDataRootLayoutMarker } from '../storage/fs-layout.js';
import {
  type GoalRow,
  goalState,
  isOpenGoal,
  readGoal,
} from '../storage/lifecycle-bindings-agents.js';
import type { StoredGateRow } from '../storage/lifecycle-bindings-history.js';
import { type LifecycleEffect, runObjectFactWrite } from '../storage/lifecycle-commit-p03.js';
import { mayReadThreadRecord, type StorageCaller } from '../storage/storage-caller.js';
import {
  hasCardRelationViolation,
  hasOpenDescendants,
  validateCardRelations,
} from './goal-board-check.js';
import {
  changeCard,
  insertCard,
  isCardClosed,
  nextCardBoardOrder,
  readCard,
  readCards,
  tryReadCard,
} from './goal-cards.js';
import { resolveCurrentGoalDelegation } from './goal-delegation.js';
import {
  assertKnowledgePagesAdmissibleInTx,
  assertValidUpstreamInputsInTx,
  goalContentRoot,
  goalEvidenceDigest,
  sanitizeAuditOperationsForGoalThread,
} from './goal-evidence.js';
import { completionSelection } from './goal-results.js';
import {
  StoredGoalCardV1Schema,
  StoredGoalCompletionCandidateV1Schema,
} from './goal-retained-v1.js';
import { cancelCard, stopCardEffects, stopGoal, stopGoalEffects } from './goal-stop.js';
import { cardHasBlockingWorkForArchive, openTasks } from './goal-task-state.js';

/*
 * What a decision about a request of a Goal changes on the Goal.
 *
 * The Goal and its requests live in one Workspace database, so the decision and its effect commit
 * in one transaction: an approved board change batch applies atomically after re-checking every
 * affected card's revision and digest, and an accepted completion result ends a convergent Goal.
 * Open requests on a Goal or its cards never move the Goal into Blocked.
 */

export const BOARD_CHANGE_APPROVAL = 'goal.change.propose';
export const COMPLETION_ACCEPTANCE = 'goal.completion.accept';

export type GoalDomainStatement = z.output<typeof PolicyDelegationV1Schema>;

type BoardChangeProposal = z.output<typeof GoalBoardChangeProposalSchema>;
type Candidate = z.output<typeof StoredGoalCompletionCandidateV1Schema>;

const goalIntent = z.discriminatedUnion('operation', [
  GoalBoardChangeProposalSchema,
  z.object({
    operation: z.literal(COMPLETION_ACCEPTANCE),
    goalId: z.string().min(1),
    candidate: StoredGoalCompletionCandidateV1Schema,
    selectionDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  }),
]);
type GoalIntent = z.output<typeof goalIntent>;

/** Canonical digest of a board change proposal covering exact operations and affected card revisions. */
export function boardChangeProposalDigest(input: {
  readonly goalId: string;
  readonly intentRevision: number;
  readonly operations: readonly GoalBoardChangeOp[];
  readonly affectedCardRevisions: readonly { readonly cardId: string; readonly revision: number }[];
}): string {
  return `sha256:${sha256CanonicalJson({
    goalId: input.goalId,
    intentRevision: input.intentRevision,
    operations: input.operations,
    affectedCardRevisions: [...input.affectedCardRevisions].sort((a, b) =>
      a.cardId < b.cardId ? -1 : a.cardId > b.cardId ? 1 : 0
    ),
  })}`;
}

/** What a request asks to do to a Goal, or null when it is about something else (including retired RC8 Plan rows). */
export function goalIntentOf(
  gate: Pick<StoredGateRow, 'kind' | 'server_id' | 'governed_intent_json'>
): GoalIntent | null {
  if (gate.kind !== 'approval' || gate.server_id !== null || gate.governed_intent_json === null)
    return null;
  const intent = JSON.parse(gate.governed_intent_json) as { readonly operation?: unknown };
  if (intent.operation !== BOARD_CHANGE_APPROVAL && intent.operation !== COMPLETION_ACCEPTANCE)
    return null;
  const parsed = goalIntent.safeParse(intent);
  if (!parsed.success) {
    throw new StorageOperationRefusalError('recovery_required', {
      owner: 'History',
      check: 'goal-request-intent',
      stage: 'load',
    });
  }
  return parsed.data;
}

/** Ordered Core and deployment context used to verify Goal work-grant authority occurrences. */
export interface GoalAuthorityReadContext {
  readonly coreTx?: StorageReadTx | undefined;
  readonly dataRoot?: string | undefined;
  readonly deploymentId?: string | null | undefined;
  readonly coreMode?: 'local' | 'server' | undefined;
}

/** Resolves the current deployment ID from explicit context or the data-root layout marker. */
export function resolveGoalDeploymentId(authority?: GoalAuthorityReadContext): string | null {
  if (authority?.deploymentId !== undefined) return authority.deploymentId;
  if (!authority?.dataRoot) return null;
  try {
    return readDataRootLayoutMarker(authority.dataRoot).deploymentId;
  } catch {
    return null;
  }
}

/**
 * What the Goal's current human delegation gives to its Coordinator now, or null while none is
 * active, or while the Goal is paused, stopping, closed, expired, or its committed S3 work grant
 * is absent/closed/invalid.
 */
export function approvedDomain(
  tx: StorageReadTx,
  row: GoalRow,
  now: number,
  authority?: GoalAuthorityReadContext
): GoalDomainStatement | null {
  const resolved = resolveCurrentGoalDelegation(row, now);
  if (!resolved) return null;
  if (
    !verifyGoalDelegationWorkGrantInTx(tx, {
      workspaceId: row.goal.workspaceId,
      goalId: row.goal.goalId,
      responsibleUserId: row.goal.responsibleUserId,
      delegation: resolved.delegation,
      nowMs: now,
      coreTx: authority?.coreTx,
      deploymentId: resolveGoalDeploymentId(authority),
      coreMode: authority?.coreMode,
    })
  ) {
    return null;
  }
  return resolved.delegation;
}

function requireGoal(
  tx: StorageReadTx,
  gate: Pick<StoredGateRow, 'workspace_id' | 'thread_id'>,
  intent: GoalIntent
): GoalRow {
  const row = readGoal(tx, { workspaceId: gate.workspace_id, goalId: intent.goalId });
  if (row?.goal.threadId !== gate.thread_id)
    throw new StorageOperationRefusalError('recovery_required', {
      owner: 'History',
      check: 'goal-request-goal',
      stage: 'load',
    });
  return row;
}

const isClosed = (row: GoalRow) => !isOpenGoal(row);

/** Tells whether a completion candidate still answers the intent that the Goal has now. */
export function matchesGoal(
  { goal }: GoalRow,
  candidate: Pick<Candidate, 'intent' | 'intentRevision'>
): boolean {
  return candidate.intent === goal.intent && candidate.intentRevision === goal.intentRevision;
}

/**
 * Verifies that every affected card in a board change proposal is still at its proposed revision
 * and that the proposal digest matches. Unrelated edits or comments on other cards do not stale it.
 */
function requireFreshBoardChangeProposal(
  tx: StorageReadTx,
  row: GoalRow,
  proposal: BoardChangeProposal
): void {
  if (proposal.intentRevision !== row.goal.intentRevision)
    throw new StorageOperationRefusalError('goal_request_stale');
  const expectedDigest = boardChangeProposalDigest({
    goalId: proposal.goalId,
    intentRevision: proposal.intentRevision,
    operations: proposal.operations,
    affectedCardRevisions: proposal.affectedCardRevisions,
  });
  if (proposal.proposalDigest !== expectedDigest)
    throw new StorageOperationRefusalError('goal_request_stale');
  for (const { cardId, revision } of proposal.affectedCardRevisions) {
    const card = tryReadCard(tx, row.goal.goalId, cardId)?.record;
    if (!card || card.revision !== revision || card.stopping)
      throw new StorageOperationRefusalError('goal_request_stale');
  }
}

/**
 * Refuses an approval that the Goal can no longer carry out. A completion candidate must still
 * match the current intent, exact evidence digests, and exact accepted card deliveries. A board
 * change proposal must still match the current intent revision, every affected card revision, and
 * its exact proposal digest.
 */
export function requireApprovableGoalRequest(
  tx: StorageReadTx,
  gate: StoredGateRow,
  intent: GoalIntent,
  reader: StorageCaller,
  dataRoot?: string
): GoalRow {
  const row = requireGoal(tx, gate, intent);
  const goalThread = readThreadRow(
    tx,
    { kind: 'workspace', workspaceId: row.goal.workspaceId },
    row.goal.threadId
  )?.thread;
  if (!goalThread || !mayReadThreadRecord(goalThread, reader))
    throw new StorageOperationRefusalError('not_found');
  if (isClosed(row)) throw new StorageOperationRefusalError('goal_closed');
  if (intent.operation === COMPLETION_ACCEPTANCE) {
    if (
      !matchesGoal(row, intent.candidate) ||
      intent.candidate.evidence.some(
        (evidence) => goalEvidenceDigest(tx, row.goal, evidence, reader) !== evidence.digest
      )
    )
      throw new StorageOperationRefusalError('goal_request_stale');
    const selection = completionSelection(
      tx,
      row.goal,
      goalContentRoot(dataRoot, row.goal.workspaceId),
      reader
    );
    if (
      selection.selectionDigest !== intent.selectionDigest ||
      sha256CanonicalJson(selection.acceptedCards) !==
        sha256CanonicalJson(intent.candidate.acceptedCards) ||
      selection.unresolvedWork.some(
        (text, index) => text !== intent.candidate.unresolvedWork[index]
      )
    ) {
      throw new StorageOperationRefusalError('goal_request_stale');
    }
    return row;
  }
  requireFreshBoardChangeProposal(tx, row, intent);
  return row;
}

/** Applies a validated batch of board change operations atomically inside one Workspace write tx. */
export function applyBoardChangeOperations(
  ctx: Pick<
    StorageWriteContext,
    'tx' | 'coreTx' | 'nanohostTx' | 'nanohostUnavailable' | 'now' | 'generation' | 'dataRoot'
  >,
  row: GoalRow,
  operations: readonly GoalBoardChangeOp[],
  actorId: string,
  requestId: string,
  caller: StorageCaller
): { readonly assignedCardIds: Readonly<Record<string, string>> } {
  const { tx, coreTx, nanohostTx, nanohostUnavailable, dataRoot, now, generation } = ctx;
  const { goal } = row;
  const { workspaceId, goalId } = goal;
  const owner = { kind: 'workspace' as const, workspaceId };
  const writer = {
    tx,
    coreTx,
    nanohostTx,
    nanohostUnavailable,
    dataRoot,
    now,
    owner,
    contentRoot: null,
    requestId,
    generation,
  };
  const createdTempIds = new Map<string, string>();
  const resolveRef = (id: string) => createdTempIds.get(id) ?? id;
  const existingCardsById = new Map(readCards(tx, goalId).map((c) => [c.cardId, c]));

  for (const [index, op] of operations.entries()) {
    if (op.op === 'card.create') {
      if (op.upstreamInputs && op.upstreamInputs.length > 0) {
        assertValidUpstreamInputsInTx(tx, workspaceId, op.upstreamInputs, caller, {
          cardsById: existingCardsById,
          contentRoot: goalContentRoot(ctx.dataRoot, workspaceId),
          goalThreadId: goal.threadId,
        });
      }
      if (op.designatedKnowledgePages && op.designatedKnowledgePages.length > 0) {
        assertKnowledgePagesAdmissibleInTx(
          tx,
          workspaceId,
          goal.threadId,
          op.designatedKnowledgePages,
          caller
        );
      }
      const cardId = `gc_${requestId}_${index}`;
      if (op.tempId) createdTempIds.set(op.tempId, cardId);
      const disposition = op.disposition ?? 'selected';
      const dispositionReason = op.dispositionReason ?? null;
      if (disposition === 'parked' && !dispositionReason)
        throw new StorageOperationRefusalError('invalid_request');
      const value = StoredGoalCardV1Schema.parse({
        cardId,
        goalId,
        description: op.description,
        boardOrder: op.boardOrder ?? nextCardBoardOrder(tx, goalId),
        revision: 0,
        requirementRevision: 0,
        acceptanceCriteria: op.acceptanceCriteria ?? [],
        line: op.line ?? null,
        wave: op.wave ?? null,
        labels: op.labels ?? [],
        archived: null,
        disposition,
        dispositionReason,
        parentCardId: op.parentCardId ? resolveRef(op.parentCardId) : null,
        dependsOn: (op.dependsOn ?? []).map(resolveRef),
        replacedBy: [],
        claimedScopes: op.claimedScopes ?? [],
        startAt: op.startAt ?? null,
        dueAt: op.dueAt ?? null,
        dueAtRequired: op.dueAtRequired ?? false,
        upstreamInputs: op.upstreamInputs ?? [],
        designatedKnowledgePages: op.designatedKnowledgePages ?? [],
        createdAt: now,
        updatedAt: now,
      });
      insertCard(tx, value);
      continue;
    }
    if (op.op === 'card.edit') {
      const card = readCard(tx, goalId, op.cardId);
      if (op.upstreamInputs !== undefined) {
        assertValidUpstreamInputsInTx(tx, workspaceId, op.upstreamInputs, caller, {
          cardsById: existingCardsById,
          contentRoot: goalContentRoot(ctx.dataRoot, workspaceId),
          goalThreadId: goal.threadId,
        });
      }
      if (op.designatedKnowledgePages && op.designatedKnowledgePages.length > 0) {
        assertKnowledgePagesAdmissibleInTx(
          tx,
          workspaceId,
          goal.threadId,
          op.designatedKnowledgePages,
          caller
        );
      }
      if (card.record.revision !== op.expectedRevision)
        throw new StorageOperationRefusalError('revision_conflict');
      if (isCardClosed(card.record) || card.record.stopping)
        throw new StorageOperationRefusalError('card_cancelled');
      const nextDisposition = op.disposition ?? card.record.disposition;
      const nextReason =
        op.dispositionReason !== undefined ? op.dispositionReason : card.record.dispositionReason;
      if (nextDisposition === 'parked' && !nextReason)
        throw new StorageOperationRefusalError('invalid_request');
      changeCard(tx, card, now, {
        ...(op.description !== undefined ? { description: op.description } : {}),
        ...(op.boardOrder !== undefined ? { boardOrder: op.boardOrder } : {}),
        ...(op.acceptanceCriteria !== undefined
          ? { acceptanceCriteria: op.acceptanceCriteria }
          : {}),
        ...(op.line !== undefined ? { line: op.line } : {}),
        ...(op.wave !== undefined ? { wave: op.wave } : {}),
        ...(op.labels !== undefined ? { labels: op.labels } : {}),
        ...(op.disposition !== undefined ? { disposition: op.disposition } : {}),
        ...(op.dispositionReason !== undefined ? { dispositionReason: op.dispositionReason } : {}),
        ...(op.parentCardId !== undefined
          ? { parentCardId: op.parentCardId ? resolveRef(op.parentCardId) : null }
          : {}),
        ...(op.dependsOn !== undefined ? { dependsOn: op.dependsOn.map(resolveRef) } : {}),
        ...(op.claimedScopes !== undefined ? { claimedScopes: op.claimedScopes } : {}),
        ...(op.startAt !== undefined ? { startAt: op.startAt } : {}),
        ...(op.dueAt !== undefined ? { dueAt: op.dueAt } : {}),
        ...(op.dueAtRequired !== undefined ? { dueAtRequired: op.dueAtRequired } : {}),
        ...(op.upstreamInputs !== undefined ? { upstreamInputs: op.upstreamInputs } : {}),
        ...(op.designatedKnowledgePages !== undefined
          ? { designatedKnowledgePages: op.designatedKnowledgePages }
          : {}),
      });
      continue;
    }
    if (op.op === 'card.cut') {
      const card = readCard(tx, goalId, op.cardId);
      if (card.record.revision !== op.expectedRevision)
        throw new StorageOperationRefusalError('revision_conflict');
      if (isCardClosed(card.record) || card.record.stopping)
        throw new StorageOperationRefusalError('card_cancelled');
      cancelCard(writer, row, card, { actorId, reason: op.reason });
      continue;
    }
    if (op.op === 'card.replace') {
      const replacementIds = [...new Set(op.replacementCardIds.map(resolveRef))];
      if (replacementIds.length === 0) throw new StorageOperationRefusalError('invalid_request');
      for (const sourceSpec of op.sources) {
        const source = readCard(tx, goalId, sourceSpec.cardId);
        if (source.record.revision !== sourceSpec.expectedRevision)
          throw new StorageOperationRefusalError('revision_conflict');
        if (isCardClosed(source.record) || source.record.stopping)
          throw new StorageOperationRefusalError('card_cancelled');
        const tasks = openTasks(tx, goal, source.record.cardId);
        changeCard(tx, source, now, {
          ...(op.reason !== undefined ? { dispositionReason: op.reason } : {}),
          replacedBy: replacementIds,
        });
        if (tasks.length > 0) {
          cancelCard(writer, row, readCard(tx, goalId, source.record.cardId), {
            actorId,
            reason: op.reason ?? 'Card replaced.',
          });
          changeCard(tx, readCard(tx, goalId, source.record.cardId), now, {
            ...(op.reason !== undefined ? { dispositionReason: op.reason } : {}),
            replacedBy: replacementIds,
          });
        }
      }
      continue;
    }
    if (op.op === 'card.archive') {
      const card = readCard(tx, goalId, op.cardId);
      if (card.record.revision !== op.expectedRevision)
        throw new StorageOperationRefusalError('revision_conflict', {
          owner: 'History',
          check: 'card-archive-revision',
          stage: 'execute',
        });
      if (card.record.stopping)
        throw new StorageOperationRefusalError('revision_conflict', {
          owner: 'History',
          check: 'card-archive-stopping',
          stage: 'execute',
        });
      if (hasOpenDescendants(readCards(tx, goalId), card.record.cardId))
        throw new StorageOperationRefusalError('revision_conflict', {
          owner: 'History',
          check: 'card-archive-open-descendants',
          stage: 'execute',
        });
      if (cardHasBlockingWorkForArchive(writer, goal, card.record.cardId))
        throw new StorageOperationRefusalError('revision_conflict', {
          owner: 'History',
          check: 'card-archive-blocking-work',
          stage: 'execute',
        });
      changeCard(tx, card, now, {
        archived: { reason: op.reason ?? null, actorId, at: now },
      });
      continue;
    }
    if (op.op === 'card.restore') {
      const card = readCard(tx, goalId, op.cardId);
      if (card.record.revision !== op.expectedRevision)
        throw new StorageOperationRefusalError('revision_conflict');
      changeCard(tx, card, now, {
        archived: null,
      });
    }
  }

  // Validate all three relation graphs (parent tree, dependsOn DAG, replacedBy DAG) and explicit rewiring.
  const relations = validateCardRelations(readCards(tx, goalId));
  if (hasCardRelationViolation(relations)) {
    throw new StorageOperationRefusalError('invalid_request', {
      owner: 'History',
      check: 'goal-board-relations',
      stage: 'execute',
    });
  }
  return { assignedCardIds: Object.fromEntries(createdTempIds.entries()) };
}

/** Check both the proposal estimate and the final Status Item, including assigned card IDs. */
export function assertInlineBoardChangeSize(payload: unknown): void {
  if (Buffer.byteLength(JSON.stringify(payload), 'utf8') > 60_000) {
    throw new StorageOperationRefusalError('invalid_request', {
      owner: 'History',
      check: 'goal-board-change-size',
      stage: 'execute',
    });
  }
}

export function startSimpleTurn(
  writer: {
    tx: StorageWriteTx;
    now: string;
    owner: { kind: 'workspace'; workspaceId: string };
    contentRoot: null;
    requestId: string;
  },
  thread: NonNullable<ReturnType<typeof readThreadRow>>,
  turnId: string,
  actorId: string,
  preview: string
): void {
  createTurn(writer, thread, {
    turn: {
      id: turnId,
      threadId: thread.thread.id,
      owner: writer.owner,
      triggerActor: { kind: 'user', id: actorId },
      error: null,
      configVersion: null,
      startedAt: writer.now,
      completedAt: null,
      durationMs: null,
    },
    preview,
    start: true,
    captureCoverage: null,
  });
}

/** Publish the same protected Status Item for a direct change and a granted proposal. */
export function recordBoardChange(
  tx: StorageWriteTx,
  now: string,
  { goal }: GoalRow,
  change: {
    readonly requestId: string;
    readonly actorId: string;
    readonly createNewTurn: boolean;
    readonly turnId: string;
    readonly itemId: string;
    readonly changeRevision: number;
    readonly summary: string;
    readonly preview?: string;
    readonly operations: readonly Record<string, unknown>[];
    readonly affectedCardRevisions: readonly {
      readonly cardId: string;
      readonly revision: number;
    }[];
    readonly assignedCardIds?: Readonly<Record<string, string>>;
  }
): void {
  const { requestId, actorId, turnId, itemId, summary, changeRevision } = change;
  const owner = { kind: 'workspace' as const, workspaceId: goal.workspaceId };
  const thread = readThreadRow(tx, owner, goal.threadId);
  if (!thread) throw new StorageOperationRefusalError('not_found');
  const item: Item = {
    id: itemId,
    owner,
    threadId: goal.threadId,
    turnId,
    type: 'status',
    ingress: 'core',
    status: 'completed',
    level: 'info',
    title: 'Goal board change',
    summary,
    goalBoardChange: {
      goalId: goal.goalId,
      intentRevision: goal.intentRevision,
      changeRevision,
      summary,
      actorId,
      operations: sanitizeAuditOperationsForGoalThread(change.operations),
      affectedCardRevisions: [...change.affectedCardRevisions],
      assignedCardIds: { ...change.assignedCardIds },
    },
    createdAt: now,
    completedAt: now,
  };
  assertInlineBoardChangeSize(item);
  const writer = { tx, now, owner, contentRoot: null, requestId };
  if (change.createNewTurn) {
    startSimpleTurn(writer, thread, turnId, actorId, change.preview ?? summary.slice(0, 100));
    endTurn(writer, turnId, { outcome: 'completed', items: [item] });
  } else {
    putItems(writer, turnId, [item]);
  }
}

function approvedBoardChangeIds(
  tx: StorageReadTx,
  workspaceId: string,
  threadId: string,
  gateRequestId: string
) {
  const active = readActiveTurnRow(tx, { kind: 'workspace', workspaceId }, threadId);
  return {
    turnId: active
      ? active.turn.id
      : deriveEntityId('tu', ['goal_board_change_approved', gateRequestId]),
    createNewTurn: !active,
    itemId: deriveEntityId('it', ['goal_board_change_approved', gateRequestId]),
  };
}

/** Lifecycle subjects of a Goal that the end of one of its requests changes. */
export function goalDecisionEffects(
  tx: StorageReadTx,
  gate: StoredGateRow,
  approved: boolean,
  execution?: Pick<
    HistoryReader,
    'coreTx' | 'nanohostTx' | 'nanohostUnavailable' | 'dataRoot' | 'now'
  >
): LifecycleEffect[] {
  const intent = goalIntentOf(gate);
  if (!intent) return [];
  const row = requireGoal(tx, gate, intent);
  if (isClosed(row)) return [];
  const { workspaceId, goalId, threadId, changeRevision } = row.goal;
  const reader: HistoryReader = {
    tx,
    ...execution,
    owner: { kind: 'workspace' as const, workspaceId },
    contentRoot: null,
  };
  if (approved && intent.operation === COMPLETION_ACCEPTANCE)
    return endGoalEffects(reader, row, gate.request_id);
  const cancelEffects =
    approved && intent.operation === BOARD_CHANGE_APPROVAL
      ? intent.operations.flatMap((op) =>
          op.op === 'card.cut'
            ? stopCardEffects(reader, row, op.cardId)
            : op.op === 'card.replace'
              ? op.sources.flatMap((src) => stopCardEffects(reader, row, src.cardId))
              : []
        )
      : [];
  const auditEffects: LifecycleEffect[] =
    approved && intent.operation === BOARD_CHANGE_APPROVAL
      ? (() => {
          const { turnId, createNewTurn, itemId } = approvedBoardChangeIds(
            tx,
            workspaceId,
            threadId,
            gate.request_id
          );
          return [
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
          ];
        })()
      : [];
  return [
    {
      object: 'Goal',
      subjectKey: { workspaceId, goalId },
      expectedVersion: changeRevision,
      endsIn: [goalState(row)],
    },
    ...auditEffects,
    ...cancelEffects,
  ];
}

/** Applies a stored decision to the Goal, in the transaction that stores the decision. */
export function applyGoalDecision(
  tx: StorageWriteTx,
  gate: StoredGateRow,
  {
    approved,
    now,
    requestId,
    generation,
    dataRoot,
    coreTx,
    nanohostTx,
    nanohostUnavailable,
    reader,
  }: {
    reader?: StorageCaller | undefined;
    approved: boolean;
    now: string;
    requestId: string;
    generation: number;
    dataRoot?: string | undefined;
    coreTx?: StorageReadTx | undefined;
    nanohostTx?: StorageReadTx | undefined;
    nanohostUnavailable?: boolean | undefined;
  }
): void {
  const intent = goalIntentOf(gate);
  if (!intent) return;
  if (approved && !reader) throw new StorageOperationRefusalError('forbidden');
  const row =
    approved && reader
      ? requireApprovableGoalRequest(tx, gate, intent, reader, dataRoot)
      : requireGoal(tx, gate, intent);
  if (isClosed(row)) return;
  const { goal } = row;
  if (reader) {
    const goalThread = readThreadRow(
      tx,
      { kind: 'workspace', workspaceId: goal.workspaceId },
      goal.threadId
    )?.thread;
    const mayDecide =
      reader.kind === 'user' &&
      reader.userId === gate.deciding_actor_id &&
      !!goalThread &&
      mayReadThreadRecord(goalThread, reader) &&
      (gate.deciding_actor_id === goal.responsibleUserId || reader.isDeploymentAdministrator);
    if (!mayDecide) throw new StorageOperationRefusalError('forbidden');
  }
  const originalKey = `goal-decision:${gate.request_id}`;
  if (approved && intent.operation === COMPLETION_ACCEPTANCE) {
    if (!gate.deciding_actor_id) throw new StorageOperationRefusalError('recovery_required');
    const { workspaceId } = goal;
    endGoalRequests(tx, row, { reason: 'goal-completed', actorId: gate.deciding_actor_id, now });
    stopGoal(
      {
        tx,
        coreTx,
        nanohostTx,
        nanohostUnavailable,
        dataRoot,
        owner: { kind: 'workspace', workspaceId },
        now,
        requestId,
        contentRoot: null,
        generation,
      },
      requireGoal(tx, gate, intent),
      {
        originalKey,
        actor: { kind: 'user', id: gate.deciding_actor_id },
        reason: 'The result was accepted.',
        target: 'Completed',
        completion: { candidate: intent.candidate, pendingRequestId: gate.request_id },
      }
    );
    return;
  }
  const nextChangeRevision = goal.changeRevision + 1;
  if (approved && intent.operation === BOARD_CHANGE_APPROVAL) {
    if (!gate.deciding_actor_id) throw new StorageOperationRefusalError('recovery_required');
    if (!reader) throw new StorageOperationRefusalError('forbidden');
    const { assignedCardIds } = applyBoardChangeOperations(
      { tx, coreTx, nanohostTx, nanohostUnavailable, now, generation, dataRoot },
      row,
      intent.operations,
      gate.deciding_actor_id,
      requestId,
      reader
    );
    recordBoardChange(tx, now, row, {
      ...approvedBoardChangeIds(tx, goal.workspaceId, goal.threadId, gate.request_id),
      requestId,
      actorId: gate.deciding_actor_id,
      changeRevision: nextChangeRevision,
      summary: intent.summary,
      preview: 'Board change approved',
      operations: intent.operations,
      affectedCardRevisions: intent.affectedCardRevisions,
      assignedCardIds,
    });
  }
  const patch = {
    ...goal,
    changeRevision: nextChangeRevision,
    updatedAt: now,
  };
  runObjectFactWrite(tx, {
    kind: 'fact',
    object: 'Goal' as const,
    ownerModule: 'History' as const,
    subjectKey: { workspaceId: goal.workspaceId, goalId: goal.goalId },
    expectedVersion: goal.changeRevision,
    originalKey,
    requestId,
    committedAt: now,
    decide: () => ({ authorized: true, patch }),
  });
}

type GoalRequest = GoalIntent['operation'];

/** The open approval requests of this Goal, or those of one kind. */
function openRequests(
  tx: StorageReadTx,
  { goal }: GoalRow,
  kind: GoalRequest | null = null
): StoredGateRow[] {
  return tx.all<StoredGateRow>(
    `SELECT ${SELECT_GATE_COLUMNS} FROM pending_requests
     WHERE workspace_id = ? AND thread_id = ? AND state = 'pending' AND kind = 'approval'
       AND server_id IS NULL AND json_extract(governed_intent_json, '$.goalId') = ?
       AND (? IS NULL OR json_extract(governed_intent_json, '$.operation') = ?)
     ORDER BY created_at, request_id`,
    goal.workspaceId,
    goal.threadId,
    goal.goalId,
    kind,
    kind
  );
}

const endedGate = (gate: StoredGateRow): LifecycleEffect => ({
  object: 'Gate',
  subjectKey: { requestId: gate.request_id },
  endsIn: ['Denied'],
});

/** Lifecycle subjects of `endGoalRequests` for one kind of request. */
export function endGoalRequestsEffects(
  tx: StorageReadTx,
  row: GoalRow,
  kind: GoalRequest
): LifecycleEffect[] {
  return openRequests(tx, row, kind).map(endedGate);
}

/**
 * Lifecycle subjects of a Goal that ends: its open requests, and what works for it.
 */
export function endGoalEffects(
  reader: HistoryReader,
  row: GoalRow,
  decided: string | null = null
): LifecycleEffect[] {
  const open = openRequests(reader.tx, row);
  const ids = new Set(open.map(({ request_id }) => request_id));
  return [
    ...open.filter(({ request_id }) => request_id !== decided).map(endedGate),
    ...stopGoalEffects(reader, row).filter(
      (effect) => effect.object !== 'Gate' || !ids.has(effect.subjectKey.requestId)
    ),
  ];
}

/**
 * Ends the open requests of a Goal: all of them when the Goal ends, and those of one kind when a
 * newer request of that kind replaces them.
 */
export function endGoalRequests(
  tx: StorageWriteTx,
  row: GoalRow,
  ending: {
    reason: 'goal-cancelled' | 'goal-completed' | 'completion-superseded';
    actorId: string;
    now: string;
  },
  kind?: GoalRequest
): void {
  const { reason, actorId, now } = ending;
  for (const gate of openRequests(tx, row, kind))
    endPendingGate(tx, gate, { reason, endingActor: { kind: 'user', id: actorId }, now });
}
