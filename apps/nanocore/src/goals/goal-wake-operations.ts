import {
  compareCodeUnits,
  deriveEntityId,
  type Item,
  ThreadIdSchema,
  TurnIdSchema,
} from '@openkit/protocol';
import { GoalActorContextSchema } from '@openkit/protocol/retained';
import { z } from 'zod';
import {
  GOAL_COORDINATOR_AGENT_ID,
  goalWakeItemId,
  isCoordinatorTurn,
  SERVER_STOPPED,
} from '../history/core-run-turns.js';
import { decidedGateEffect } from '../history/gate-outcomes.js';
import { SELECT_GATE_COLUMNS } from '../history/gate-records.js';
import { putItems } from '../history/history-items.js';
import {
  type HistoryRequest,
  historyDbKey,
  parseHistoryRequest,
} from '../history/history-operations.js';
import {
  listThreadTurnRows,
  readActiveTurnRow,
  readThreadRow,
  type TurnRow,
} from '../history/history-records.js';
import { createTurn, startTurn } from '../history/history-turns.js';
import { StoredCaptureCoverageV1Schema } from '../history/retained-work-metadata-v1.js';
import {
  defineOwnerStorageOperations,
  type StorageAuthorityDecision,
  StorageOperationRefusalError,
  type StorageReadContext,
  type StorageReadTx,
  type StorageWriteContext,
} from '../storage/core-write-operation-table.js';
import {
  agentScopeKey,
  type GoalRow,
  goalState,
  isOpenGoal,
  readGoal,
} from '../storage/lifecycle-bindings-agents.js';
import type { GateFactPatch, StoredGateRow } from '../storage/lifecycle-bindings-history.js';
import { type LifecycleEffect, runObjectFactWrite } from '../storage/lifecycle-commit-p03.js';
import type { StorageCaller } from '../storage/storage-caller.js';
import { isCardArchived, isCardClosed, openGoalIds, readCards } from './goal-cards.js';
import { goalContentRoot } from './goal-evidence.js';
import { goalResults } from './goal-results.js';

/*
 * When the Coordinator of a Goal reads it again.
 *
 * Every change of a Goal moves its change revision, and a Turn of the Coordinator moves the
 * considered revision up to it in the write that starts the Turn. A Goal with a newer change is due
 * as soon as its Thread is idle, and so is one whose Worker ended a Turn since the Coordinator last
 * started. These facts survive a restart, so there is no queue and no timer.
 */

interface GoalsRequest extends HistoryRequest {
  /** The Thread of one Goal or of one of its Tasks, or null for every Goal of the Workspace. */
  readonly threadId: string | null;
}

interface WakeRequest extends HistoryRequest {
  readonly goalId: string;
  readonly contentRoot: string;
  readonly captureCoverage: z.output<typeof StoredCaptureCoverageV1Schema>;
  readonly cadenceTickAt?: string | null | undefined;
  readonly missedTicks?: number | undefined;
  readonly reasons?: readonly string[] | undefined;
}

const dueGoal = z.strictObject({
  goalId: z.string().min(1),
  threadId: ThreadIdSchema,
  responsible: GoalActorContextSchema,
});
export type DueGoal = z.output<typeof dueGoal>;

const scanResultItem = z.strictObject({
  goalId: z.string().min(1),
  threadId: ThreadIdSchema,
  cadenceTickAt: z.string().nullable(),
  missedTicks: z.number().int().nonnegative(),
  reasons: z.array(z.string().min(1)),
});
export type GoalScanHit = z.output<typeof scanResultItem>;

/** Evaluates time-based triggers for one Goal (review cadence, due startAt, overdue dueAt). */
function evaluateTimedTriggers(
  tx: StorageReadTx,
  row: GoalRow,
  nowIso: string,
  contentRoot: string | null
): {
  readonly cadenceTickAt: string | null;
  readonly missedTicks: number;
  readonly reasons: readonly string[];
} | null {
  const { goal } = row;
  if (!isOpenGoal(row) || goal.paused !== null) return null;
  const nowMs = Date.parse(nowIso);
  const reasons: string[] = [];
  let cadenceTickAt: string | null = null;
  let missedTicks = 0;

  const cadenceSec = goal.settings.reviewCadenceSeconds;
  if (cadenceSec !== null) {
    const cadenceMs = cadenceSec * 1_000;
    const anchorMs = Date.parse(goal.lastCadenceTickAt ?? goal.createdAt);
    if (Number.isFinite(anchorMs) && nowMs - anchorMs >= cadenceMs) {
      const elapsedTicks = Math.floor((nowMs - anchorMs) / cadenceMs);
      missedTicks = Math.max(0, elapsedTicks - 1);
      cadenceTickAt = new Date(anchorMs + elapsedTicks * cadenceMs).toISOString();
      reasons.push(
        missedTicks > 0
          ? `review_cadence_due (coalesced ${missedTicks} missed ticks)`
          : 'review_cadence_due'
      );
    }
  }

  // Compare card startAt/dueAt against the last Coordinator Turn that actually started considering
  // the Goal (never goal.updatedAt, which unrelated status writes advance). When a wake is already
  // pending (changeRevision > consideredRevision), coalesce repeated scans without re-bumping.
  if (goal.changeRevision <= goal.consideredRevision) {
    const lastConsidered = lastConsideredCoordinatorTurn(tx, row);
    const parsedConsideredMs = lastConsidered?.turn.startedAt
      ? Date.parse(lastConsidered.turn.startedAt)
      : Number.NEGATIVE_INFINITY;
    const consideredMs = Number.isFinite(parsedConsideredMs)
      ? parsedConsideredMs
      : Number.NEGATIVE_INFINITY;
    const cards = readCards(tx, goal.goalId);
    const results = goalResults(tx, goal, cards, undefined, undefined, contentRoot);
    for (const card of cards) {
      if (isCardArchived(card) || isCardClosed(card) || results.acceptedResult(card.cardId))
        continue;
      if (card.disposition === 'selected' && card.startAt) {
        const startMs = Date.parse(card.startAt);
        if (Number.isFinite(startMs) && startMs <= nowMs && startMs > consideredMs) {
          reasons.push(`card_start_due:${card.cardId}`);
        }
      }
      if (card.dueAt) {
        const dueMs = Date.parse(card.dueAt);
        if (Number.isFinite(dueMs) && dueMs <= nowMs && dueMs > consideredMs) {
          reasons.push(`card_overdue:${card.cardId}`);
        }
      }
    }
  }

  return reasons.length > 0 ? { cadenceTickAt, missedTicks, reasons } : null;
}

/** The newest Coordinator Turn that actually started considering the Goal (ignoring server-stopped). */
function lastConsideredCoordinatorTurn(tx: StorageReadTx, row: GoalRow): TurnRow | null {
  const { workspaceId, threadId } = row.goal;
  const owner = { kind: 'workspace' as const, workspaceId };
  return (
    [...listThreadTurnRows(tx, owner, threadId)]
      .reverse()
      .find(
        (turnRow) =>
          turnRow.turn.agentId === GOAL_COORDINATOR_AGENT_ID &&
          turnRow.turn.error?.code !== SERVER_STOPPED &&
          isCoordinatorTurn(tx, turnRow.turn.id)
      ) ?? null
  );
}

/** The newest Turn of the Coordinator in a Thread, or the newest one that completed. */
function lastCoordinatorTurn(
  tx: StorageReadTx,
  { goal: { workspaceId, threadId } }: GoalRow,
  completed: boolean
): TurnRow | null {
  const owner = { kind: 'workspace' as const, workspaceId };
  const found = [...listThreadTurnRows(tx, owner, threadId)]
    .reverse()
    .find(
      (row) =>
        row.turn.agentId === GOAL_COORDINATOR_AGENT_ID &&
        (!completed || row.state === 'Completed') &&
        isCoordinatorTurn(tx, row.turn.id)
    );
  return found ?? null;
}

/** The newest Turn of a Worker of this Goal that ended since the Coordinator last read the Goal. */
function endedWorkerTurn(tx: StorageReadTx, { goal }: GoalRow, since: string | null | undefined) {
  const owner = { kind: 'workspace' as const, workspaceId: goal.workspaceId };
  const ended = new Set(['Completed', 'Failed', 'Cancelled']);
  return tx
    .all<{ readonly threadId: string }>(
      `SELECT thread_id AS threadId FROM goal_card_tasks WHERE goal_id = ?`,
      goal.goalId
    )
    .flatMap(({ threadId }) => listThreadTurnRows(tx, owner, threadId))
    .filter(
      (row) =>
        ended.has(row.state) &&
        row.turn.agentId != null &&
        (row.turn.completedAt ?? '') >= (since ?? '')
    )
    .sort((left, right) => {
      const completed = compareCodeUnits(right.turn.completedAt ?? '', left.turn.completedAt ?? '');
      return completed !== 0 ? completed : right.admissionOrder - left.admissionOrder;
    })[0]?.turn.id;
}

/** The Turn that considers the Goal next, or null while nothing is due. */
function nextTurnId(tx: StorageReadTx, row: GoalRow): string | null {
  const { goalId, workspaceId, threadId, changeRevision, consideredRevision } = row.goal;
  const owner = { kind: 'workspace' as const, workspaceId };
  if (!isOpenGoal(row) || row.goal.paused || readActiveTurnRow(tx, owner, threadId)) return null;
  if (readThreadRow(tx, owner, threadId)?.thread.status !== 'active') return null;
  // A Turn that only the end of the server stopped has not considered the Goal.
  const last = lastCoordinatorTurn(tx, row, false);
  const stopped = last?.turn.error?.code === SERVER_STOPPED ? [last.turn.id] : [];
  const endedTurn = endedWorkerTurn(tx, row, last?.turn.startedAt);
  // The end of a Worker changes no field of the Goal, so the last Turn makes this one another.
  const ended = last && endedTurn ? [last.turn.id, endedTurn] : [];
  const request =
    last &&
    tx.get<{ requestId: string }>(
      `SELECT request_id AS requestId FROM pending_requests
      WHERE read_goal_id = ? AND requester_kind = 'worker' AND state = 'pending' AND created_at > ?
      ORDER BY created_at DESC, request_id DESC LIMIT 1`,
      goalId,
      last.turn.startedAt ?? ''
    );
  if (changeRevision <= consideredRevision && !request && stopped.length + ended.length === 0)
    return null;
  return deriveEntityId('tu', [
    'goal-wake',
    goalId,
    String(changeRevision),
    ...stopped,
    ...ended,
    ...(request ? [request.requestId] : []),
  ]);
}

/**
 * Decisions about requests of the Coordinator that it has read by now: a Turn of it that started
 * after the decision has completed (`A-PRT-65`).
 */
function readDecisions(tx: StorageReadTx, row: GoalRow) {
  const undelivered = tx.all<StoredGateRow>(
    `SELECT ${SELECT_GATE_COLUMNS} FROM pending_requests
     WHERE thread_id = ? AND requester_kind = 'coordinator' AND state <> 'pending'
       AND delivery = 'undelivered' ORDER BY created_at, request_id`,
    row.goal.threadId
  );
  if (undelivered.length === 0) return [];
  const turn = lastCoordinatorTurn(tx, row, true)?.turn;
  const startedAt = turn?.startedAt;
  if (!turn || !startedAt) return [];
  return undelivered.flatMap((gate) => {
    const at = gate.decided_at ?? gate.ended_at;
    return at && Date.parse(at) < Date.parse(startedAt) ? [{ gate, turnId: turn.id }] : [];
  });
}

/** Core wakes the Coordinator on its own account. The Turn then acts for the responsible person. */
const authorize = (
  _ctx: unknown,
  { caller }: HistoryRequest
): StorageAuthorityDecision<StorageCaller> =>
  caller.kind === 'core'
    ? { allowed: true, grant: caller }
    : { allowed: false, refusal: 'forbidden' };

function goalOf(tx: StorageReadTx, { owner, goalId }: WakeRequest): GoalRow {
  const row =
    owner.kind === 'workspace' ? readGoal(tx, { workspaceId: owner.workspaceId, goalId }) : null;
  if (!row) throw new StorageOperationRefusalError('not_found');
  return row;
}

const payloadOf = z.looseObject({
  goalId: z.string().min(1),
  contentRoot: z.string().min(1),
  captureCoverage: StoredCaptureCoverageV1Schema,
  cadenceTickAt: z.string().nullable().optional(),
  missedTicks: z.number().int().nonnegative().optional(),
  reasons: z.array(z.string().min(1).max(160)).max(32).optional(),
});

export const goalWakeOperations = defineOwnerStorageOperations('History', {
  /**
   * Timed scan called by Execution's existing scan loop: checks review cadence, `startAt`, and
   * `dueAt` for open non-paused Goals. Advances `changeRevision` only when triggers actually fire;
   * an empty scan writes nothing and triggers zero model calls.
   */
  scan: {
    kind: 'write',
    op: 'history.goal.scan',
    families: ['workspace'],
    lifecycleObjects: ['Goal'],
    receipt: { mode: 'none' },
    answer: {
      requested: (_ctx, input: HistoryRequest) => historyDbKey(input.owner),
      key: (result: { dbKey: string }) => result.dbKey,
      project: (_tx, input: HistoryRequest, { written }: { written: GoalScanHit[] }) => ({
        dbKey: historyDbKey(input.owner),
        hits: written,
      }),
    },
    bindSubject: (input: HistoryRequest & { readonly at?: string }) => historyDbKey(input.owner),
    authorize,
    validateInput: (payload: unknown): HistoryRequest & { readonly at: string } => {
      const base = parseHistoryRequest(payload);
      const rawAt =
        payload && typeof payload === 'object' && 'at' in payload
          ? (payload as { at?: unknown }).at
          : undefined;
      const at = typeof rawAt === 'string' && rawAt.length > 0 ? rawAt : new Date().toISOString();
      return { ...base, at };
    },
    validateOutput: (value: unknown) =>
      z.strictObject({ dbKey: z.string(), hits: z.array(scanResultItem) }).parse(value),
    effects: (
      { tx, dataRoot }: StorageReadContext,
      { owner, at }: HistoryRequest & { readonly at: string }
    ): LifecycleEffect[] => {
      if (owner.kind !== 'workspace') return [];
      const effects: LifecycleEffect[] = [];
      for (const goalId of openGoalIds(tx, null)) {
        const row = readGoal(tx, { workspaceId: owner.workspaceId, goalId });
        if (!row) continue;
        if (!evaluateTimedTriggers(tx, row, at, goalContentRoot(dataRoot, owner.workspaceId)))
          continue;
        effects.push({
          object: 'Goal',
          subjectKey: { workspaceId: owner.workspaceId, goalId },
          expectedVersion: row.goal.changeRevision,
          endsIn: [goalState(row)],
        });
      }
      return effects;
    },
    handler: (
      { tx, now, dataRoot }: StorageWriteContext,
      { owner, at }: HistoryRequest & { readonly at: string }
    ): GoalScanHit[] => {
      if (owner.kind !== 'workspace') return [];
      const hits: GoalScanHit[] = [];
      for (const goalId of openGoalIds(tx, null)) {
        const row = readGoal(tx, { workspaceId: owner.workspaceId, goalId });
        if (!row) continue;
        const trigger = evaluateTimedTriggers(
          tx,
          row,
          at,
          goalContentRoot(dataRoot, owner.workspaceId)
        );
        if (!trigger) continue;
        const { goal } = row;
        runObjectFactWrite(tx, {
          kind: 'fact',
          object: 'Goal',
          ownerModule: 'History',
          subjectKey: { workspaceId: owner.workspaceId, goalId },
          expectedVersion: goal.changeRevision,
          originalKey: `goal-scan:${goalId}:${goal.changeRevision}:${trigger.cadenceTickAt ?? now}`,
          committedAt: now,
          decide: () => ({
            authorized: true,
            patch: {
              ...goal,
              lastCadenceTickAt: trigger.cadenceTickAt ?? goal.lastCadenceTickAt,
              changeRevision: goal.changeRevision + 1,
              updatedAt: now,
            },
          }),
        });
        hits.push({
          goalId,
          threadId: goal.threadId,
          cadenceTickAt: trigger.cadenceTickAt,
          missedTicks: trigger.missedTicks,
          reasons: [...trigger.reasons],
        });
      }
      return hits;
    },
  },
  /** Goals that `wake` would change. */
  due: {
    kind: 'read',
    op: 'history.goal.due',
    families: ['workspace'],
    bindSubject: (input: GoalsRequest) => historyDbKey(input.owner),
    authorize,
    validateInput: (payload: unknown): GoalsRequest => ({
      ...parseHistoryRequest(payload),
      threadId: z.looseObject({ threadId: ThreadIdSchema.nullable() }).parse(payload).threadId,
    }),
    validateOutput: (value: unknown) => z.array(dueGoal).parse(value),
    handler: ({ tx }: StorageReadContext, { owner, threadId }: GoalsRequest): DueGoal[] => {
      if (owner.kind !== 'workspace') return [];
      const { workspaceId } = owner;
      return openGoalIds(tx, threadId).flatMap((goalId) => {
        const row = readGoal(tx, { workspaceId, goalId });
        if (!row || (!nextTurnId(tx, row) && readDecisions(tx, row).length === 0)) return [];
        const { threadId, responsibleActorContext: responsible } = row.goal;
        return [{ goalId, threadId, responsible }];
      });
    },
  },
  /** Starts the Turn that considers a Goal, and returns its id. Null means that nothing was due. */
  wake: {
    kind: 'write',
    op: 'history.goal.wake',
    families: ['workspace'],
    lifecycleObjects: ['Goal', 'Agent', 'Turn', 'Item', 'Gate'],
    bindSubject: (input: WakeRequest) => historyDbKey(input.owner),
    authorize,
    receipt: { mode: 'none' },
    answer: {
      requested: ({ tx }: StorageReadContext, input: WakeRequest) =>
        nextTurnId(tx, goalOf(tx, input)),
      key: (turnId: string | null) => turnId,
      project: (
        _tx: StorageReadTx,
        _input: WakeRequest,
        { written }: { written?: string | null }
      ) => written ?? null,
    },
    validateInput: (payload: unknown): WakeRequest => ({
      ...parseHistoryRequest(payload),
      ...payloadOf.parse(payload),
    }),
    validateOutput: (value: unknown) => TurnIdSchema.nullable().parse(value),
    effects: (ctx: StorageReadContext, input: WakeRequest): LifecycleEffect[] => {
      const row = goalOf(ctx.tx, input);
      const { workspaceId, goalId, threadId, changeRevision } = row.goal;
      const turnId = nextTurnId(ctx.tx, row);
      if (turnId && !ctx.generation) throw new StorageOperationRefusalError('recovery_required');
      return [
        ...readDecisions(ctx.tx, row).map(({ gate }) => decidedGateEffect(gate)),
        ...(turnId
          ? ([
              {
                object: 'Goal',
                subjectKey: { workspaceId, goalId },
                expectedVersion: changeRevision,
                endsIn: [goalState(row)],
                optional: true,
              },
              {
                object: 'Agent',
                subjectKey: {
                  threadId,
                  scopeKey: agentScopeKey(workspaceId, ctx.generation as number, 'goal', goalId),
                },
                endsIn: ['Active'],
              },
              { object: 'Turn', subjectKey: { id: turnId }, endsIn: ['Running'] },
              { object: 'Item', subjectKey: { id: goalWakeItemId(turnId) }, endsIn: ['Complete'] },
            ] satisfies LifecycleEffect[])
          : []),
      ];
    },
    handler: (ctx: StorageWriteContext, input: WakeRequest): string | null => {
      const { tx, now, generation } = ctx;
      const row = goalOf(tx, input);
      for (const { gate, turnId } of readDecisions(tx, row)) {
        const patch: GateFactPatch = {
          delivery: 'delivered',
          deliveryTurnId: turnId,
          deliveryCause: 'outcome',
          updatedAt: now,
        };
        runObjectFactWrite(tx, {
          kind: 'fact',
          object: 'Gate',
          ownerModule: 'History',
          subjectKey: { requestId: gate.request_id },
          expectedVersion: gate.updated_at,
          originalKey: `gate-delivery:${gate.request_id}:${turnId}`,
          requestId: gate.request_id,
          committedAt: now,
          decide: () => ({ authorized: true, patch }),
        });
      }

      const turnId = nextTurnId(tx, row);
      if (!turnId) return null;
      const { goal } = row;
      const { workspaceId, threadId, goalId, changeRevision, consideredRevision } = goal;
      const owner = { kind: 'workspace' as const, workspaceId };
      const thread = readThreadRow(tx, owner, threadId);
      if (!thread) throw new StorageOperationRefusalError('not_found');
      const { contentRoot, captureCoverage } = input;
      const writer = { tx, now, owner, contentRoot, requestId: null, generation };
      createTurn(writer, thread, {
        turn: {
          id: turnId,
          threadId,
          owner,
          triggerActor: { kind: 'user', id: goal.responsibleUserId },
          triggerSource: {
            kind: 'system-input',
            summary:
              changeRevision > consideredRevision
                ? 'The Goal changed.'
                : 'A Worker of the Goal has stopped, or the server started again.',
          },
          agentId: GOAL_COORDINATOR_AGENT_ID,
          agentProfileId: null,
          error: null,
          configVersion: null,
          startedAt: now,
          completedAt: null,
          durationMs: null,
        },
        preview: thread.thread.preview ?? goal.intent.slice(0, 100),
        start: false,
        captureCoverage,
      });
      // This Item goes first: it is what tells that the Coordinator runs this Turn.
      const wakeReasons =
        input.reasons && input.reasons.length > 0
          ? input.reasons
          : [changeRevision > consideredRevision ? 'board_changed' : 'worker_ended_or_restarted'];
      const item: Item = {
        id: goalWakeItemId(turnId),
        owner,
        threadId,
        turnId,
        type: 'status',
        ingress: 'core',
        status: 'completed',
        level: 'info',
        title: 'Goal Coordinator',
        summary: 'The Coordinator reads the current Goal and decides what comes next.',
        goalWakeTick: {
          goalId,
          cadenceTickAt: input.cadenceTickAt ?? null,
          missedTicks: input.missedTicks ?? 0,
          reasons: [...wakeReasons],
        },
        createdAt: now,
        completedAt: now,
      };
      putItems(writer, turnId, [item]);
      startTurn(writer, turnId);
      if (changeRevision > consideredRevision)
        runObjectFactWrite(tx, {
          kind: 'fact',
          object: 'Goal',
          ownerModule: 'History',
          subjectKey: { workspaceId, goalId },
          expectedVersion: changeRevision,
          originalKey: `goal-wake:${turnId}`,
          committedAt: now,
          decide: () => ({
            authorized: true,
            patch: { ...goal, consideredRevision: changeRevision },
          }),
        });
      return turnId;
    },
  },
});
