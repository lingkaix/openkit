import type {
  CascadeAction,
  CascadeAffectedSummary,
  CascadePreviewRequest,
  CascadePreviewResponse,
} from '@openkit/app-api-schemas';
import {
  ThreadIdSchema,
  TimestampSchema,
  TurnIdSchema,
  type TurnOutcomeNotificationEvent,
  WorkspaceIdSchema,
} from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import { z } from 'zod';
import type { AdmittedOperationContext } from '../operation-contract.js';
import { OperationError } from '../operation-error-core.js';
import { ContentBodySchema, readInlineContentBody } from '../storage/content-body.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import {
  defineOwnerStorageOperations,
  StorageOperationRefusalError,
  type StorageReadContext,
  type StorageReadTx,
} from '../storage/core-write-operation-table.js';
import {
  type GoalRow,
  isOpenGoal,
  readAgent,
  readGoal,
} from '../storage/lifecycle-bindings-agents.js';
import type { LifecycleEffect } from '../storage/lifecycle-commit-p03.js';
import {
  authorizeWorkspaceCaller,
  mayReadThreadRecord,
  parseStorageCaller,
  type StorageCaller,
} from '../storage/storage-caller.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import { GOAL_COORDINATOR_AGENT_ID } from './core-run-turns.js';
import { rowToGateRecord } from './gate.js';
import { selectGateRow } from './gate-records.js';
import { readCard, readCards, readTaskLink } from './goal-cards.js';
import { endGoalRequestsEffects } from './goal-decisions.js';
import { visibleGoal } from './goal-owner.js';
import { stopCardEffects, stopGoalEffects } from './goal-stop.js';
import { listThreadRows, readThreadRow, readTurnRow, type ThreadRow } from './history-records.js';
import { cancelTurnEffects, isEndedTurn } from './history-turns.js';
import { readThreadArchiveCloseout } from './thread-command-operations.js';
import { archiveWorkEffects } from './workspace-drain.js';

const LocalCascadeActionSchema = z.enum([
  'goal.cancel',
  'goal.card.cancel',
  'thread.archive',
  'turn.interrupt',
  'workspace.archive',
  'workspace.delete',
]);

const LocalCascadePreviewRequestSchema = z
  .object({
    workspaceId: WorkspaceIdSchema,
    action: LocalCascadeActionSchema,
    threadId: ThreadIdSchema.optional(),
    goalId: z.string().min(1).max(160).optional(),
    cardId: z.string().min(1).max(160).optional(),
    turnId: TurnIdSchema.optional(),
  })
  .strict();

export const LocalCascadeAffectedSummarySchema = z
  .object({
    goals: z.array(
      z
        .object({
          goalId: z.string().min(1),
          threadId: ThreadIdSchema,
          intent: z.string(),
          running: z.boolean(),
        })
        .strict()
    ),
    cards: z.array(
      z
        .object({
          cardId: z.string().min(1),
          goalId: z.string().min(1),
          description: z.string(),
          running: z.boolean(),
        })
        .strict()
    ),
    tasks: z.array(
      z
        .object({
          taskId: z.string().min(1),
          threadId: ThreadIdSchema,
          cardId: z.string().min(1).nullable(),
          name: z.string(),
          running: z.boolean(),
        })
        .strict()
    ),
    threads: z.array(
      z
        .object({
          threadId: ThreadIdSchema,
          name: z.string(),
          status: z.string().min(1),
          running: z.boolean(),
        })
        .strict()
    ),
    turns: z.array(
      z
        .object({
          turnId: TurnIdSchema,
          threadId: ThreadIdSchema,
          status: z.string().min(1),
          agentId: z.string().min(1).nullable(),
          running: z.boolean(),
        })
        .strict()
    ),
    workers: z.array(
      z
        .object({
          workerId: z.string().min(1),
          threadId: ThreadIdSchema,
          turnId: TurnIdSchema.nullable(),
          role: z.enum(['coordinator', 'worker']),
          running: z.boolean(),
        })
        .strict()
    ),
    pendingRequests: z.array(
      z
        .object({
          requestId: z.string().min(1),
          threadId: ThreadIdSchema,
          kind: z.string().min(1),
          label: z.string(),
        })
        .strict()
    ),
    totalAffectedCount: z.number().int().nonnegative(),
    runningCount: z.number().int().nonnegative(),
    hasRunningDescendants: z.boolean(),
    hiddenWorkNotice: z.string().min(1).optional(),
  })
  .strict();

const LocalCascadePreviewResponseSchema = z
  .object({
    workspaceId: WorkspaceIdSchema,
    action: LocalCascadeActionSchema,
    affected: LocalCascadeAffectedSummarySchema,
    confirmationRequired: z.boolean(),
    confirmationDigest: z.string().regex(/^sha256:[0-9a-f]{64}$/),
    agentBlockedByDefault: z.boolean(),
  })
  .strict();

const CascadePreviewOpInputSchema = LocalCascadePreviewRequestSchema.extend({
  caller: z.unknown().transform(parseStorageCaller),
}).strict();

type CascadePreviewOpInput = z.output<typeof CascadePreviewOpInputSchema>;

/** Plain hidden-work sentence naming no person, title, id, or number (A5). */
export const HIDDEN_CASCADE_WORK_NOTICE = 'Other work that you cannot view will also be stopped.';

function threadDisplayName(row: ThreadRow): string {
  const name = row.thread.name?.trim();
  if (name) return name;
  const preview = row.thread.preview?.trim();
  if (preview) return preview.slice(0, 80);
  return 'Untitled conversation';
}

function gateLabel(gate: ReturnType<typeof rowToGateRecord>): string {
  const op = gate.governedIntent?.operation;
  if (typeof op === 'string' && op.length > 0) return op;
  return gate.kind === 'approval' ? 'Approval request' : 'Question';
}

function emptyAffected(): CascadeAffectedSummary {
  return {
    goals: [],
    cards: [],
    tasks: [],
    threads: [],
    turns: [],
    workers: [],
    pendingRequests: [],
    totalAffectedCount: 0,
    runningCount: 0,
    hasRunningDescendants: false,
  };
}

/** Unfiltered result of running the real command effect planner for one cascading action (B6 + A5). */
export interface UnfilteredCascadePlan {
  readonly action: CascadeAction;
  readonly affected: CascadeAffectedSummary;
  readonly cardGoalThreadById: ReadonlyMap<string, string>;
  readonly confirmationRequired: boolean;
  readonly confirmationDigest: string;
  readonly agentBlockedByDefault: boolean;
}

function findGoalUnfiltered(
  tx: StorageReadTx,
  input: {
    readonly workspaceId: string;
    readonly threadId?: string | undefined;
    readonly goalId?: string | undefined;
  }
): GoalRow | null {
  if (input.goalId) {
    const row = readGoal(tx, { workspaceId: input.workspaceId, goalId: input.goalId });
    if (!row) return null;
    if (input.threadId && row.goal.threadId !== input.threadId) return null;
    return row;
  }
  if (!input.threadId) return null;
  const found = tx.get<{ readonly goalId: string }>(
    'SELECT goal_id AS goalId FROM goals WHERE thread_id = ?',
    input.threadId
  );
  return found ? readGoal(tx, { workspaceId: input.workspaceId, goalId: found.goalId }) : null;
}

/**
 * Runs the REAL command effect planner for `input.action` WITHOUT any caller filter (B6 + A5):
 * - `goal.cancel`: `endGoalRequestsEffects` + `stopGoalEffects`
 * - `goal.card.cancel`: `stopCardEffects`
 * - `thread.archive`: `readThreadArchiveCloseout` (pending requests closed by `planCloseout` only)
 * - `turn.interrupt`: `cancelTurnEffects` (no confirmation unless interrupting cascades beyond the Turn)
 * - `workspace.archive` / `workspace.delete`: `archiveWorkEffects`
 */
export function planUnfilteredCascadeInTx(
  tx: StorageReadTx,
  input: CascadePreviewRequest
): UnfilteredCascadePlan {
  const owner = { kind: 'workspace' as const, workspaceId: input.workspaceId };
  const reader = { tx, owner, contentRoot: null };

  const goalsById = new Map<
    string,
    { goalId: string; threadId: string; intent: string; running: boolean }
  >();
  const cardsById = new Map<
    string,
    { cardId: string; goalId: string; description: string; running: boolean }
  >();
  const cardGoalThreadById = new Map<string, string>();
  const tasksByThreadId = new Map<
    string,
    { taskId: string; threadId: string; cardId: string | null; name: string; running: boolean }
  >();
  const threadsById = new Map<
    string,
    { threadId: string; name: string; status: string; running: boolean }
  >();
  const turnsById = new Map<
    string,
    { turnId: string; threadId: string; status: string; agentId: string | null; running: boolean }
  >();
  const workersByKey = new Map<
    string,
    {
      workerId: string;
      threadId: string;
      turnId: string | null;
      role: 'coordinator' | 'worker';
      running: boolean;
    }
  >();
  const requestsById = new Map<
    string,
    { requestId: string; threadId: string; kind: string; label: string }
  >();

  const ensureThread = (threadId: string, includeArchived = false): void => {
    if (threadsById.has(threadId)) return;
    const row = readThreadRow(tx, owner, threadId);
    if (!row) return;
    if (!includeArchived && row.thread.status === 'archived') return;
    threadsById.set(threadId, {
      threadId: row.thread.id,
      name: threadDisplayName(row),
      status: row.thread.status,
      running: false,
    });
  };

  const recordActiveTurn = (
    turnId: string,
    includeThread: boolean,
    workerOverride?: {
      readonly workerId: string;
      readonly role: 'coordinator' | 'worker';
    }
  ): void => {
    const turnRow = readTurnRow(tx, owner, turnId);
    if (!turnRow || isEndedTurn(turnRow.state)) return;
    const threadId = turnRow.turn.threadId;
    turnsById.set(turnRow.turn.id, {
      turnId: turnRow.turn.id,
      threadId,
      status: turnRow.turn.status,
      agentId: turnRow.turn.agentId ?? null,
      running: true,
    });
    if (includeThread) ensureThread(threadId);
    const role: 'coordinator' | 'worker' =
      workerOverride?.role ??
      (turnRow.turn.agentId === GOAL_COORDINATOR_AGENT_ID ? 'coordinator' : 'worker');
    const workerId = workerOverride?.workerId ?? turnRow.turn.agentId ?? null;
    if (workerId) {
      workersByKey.set(`${role}:${turnRow.turn.id}`, {
        workerId,
        threadId,
        turnId: turnRow.turn.id,
        role,
        running: true,
      });
    }
  };

  const collectEffects = (
    effects: readonly LifecycleEffect[],
    options: { readonly includeThreads: boolean }
  ): void => {
    for (const effect of effects) {
      if (effect.object === 'Goal') {
        const key = effect.subjectKey as { readonly goalId?: string };
        if (!key.goalId) continue;
        const goalRow = readGoal(tx, { workspaceId: input.workspaceId, goalId: key.goalId });
        if (!goalRow || !isOpenGoal(goalRow)) continue;
        goalsById.set(goalRow.goal.goalId, {
          goalId: goalRow.goal.goalId,
          threadId: goalRow.goal.threadId,
          intent: goalRow.goal.intent,
          running: false,
        });
        if (options.includeThreads) ensureThread(goalRow.goal.threadId);
        for (const card of readCards(tx, goalRow.goal.goalId)) {
          if (card.cancelled) continue;
          cardsById.set(card.cardId, {
            cardId: card.cardId,
            goalId: goalRow.goal.goalId,
            description: card.description,
            running: false,
          });
          cardGoalThreadById.set(card.cardId, goalRow.goal.threadId);
        }
      } else if (effect.object === 'Task') {
        const key = effect.subjectKey as { readonly threadId?: string };
        if (!key.threadId) continue;
        const taskThread = readThreadRow(tx, owner, key.threadId);
        const link = readTaskLink(tx, key.threadId);
        tasksByThreadId.set(key.threadId, {
          taskId: key.threadId,
          threadId: key.threadId,
          cardId: link?.cardId ?? null,
          name: taskThread ? threadDisplayName(taskThread) : key.threadId,
          running: false,
        });
        if (options.includeThreads) ensureThread(key.threadId);
      } else if (effect.object === 'Agent') {
        const key = effect.subjectKey as { readonly threadId?: string; readonly scopeKey?: string };
        if (!key.threadId || !key.scopeKey) continue;
        const agent = readAgent(tx, { threadId: key.threadId, scopeKey: key.scopeKey });
        if (!agent) continue;
        const role: 'coordinator' | 'worker' =
          agent.fact.scope_kind === 'goal' ? 'coordinator' : 'worker';
        const turnId =
          agent.fact.active_turn_id ??
          (typeof agent.fact.turnId === 'string' && agent.fact.turnId.length > 0
            ? agent.fact.turnId
            : null);
        if (turnId) {
          const turnAgentId = readTurnRow(tx, owner, turnId)?.turn.agentId;
          recordActiveTurn(turnId, options.includeThreads, {
            role,
            workerId:
              role === 'coordinator'
                ? GOAL_COORDINATOR_AGENT_ID
                : typeof turnAgentId === 'string' && turnAgentId.length > 0
                  ? turnAgentId
                  : key.scopeKey,
          });
        }
      } else if (effect.object === 'Turn') {
        const key = effect.subjectKey as { readonly id?: string };
        if (!key.id) continue;
        recordActiveTurn(key.id, options.includeThreads);
      } else if (effect.object === 'Gate') {
        const key = effect.subjectKey as { readonly requestId?: string };
        if (!key.requestId) continue;
        const gateRow = selectGateRow(tx, key.requestId);
        if (!gateRow || gateRow.state !== 'pending') continue;
        const gate = rowToGateRecord(gateRow);
        requestsById.set(gate.requestId, {
          requestId: gate.requestId,
          threadId: gate.threadId,
          kind: gate.kind,
          label: gateLabel(gate),
        });
        if (options.includeThreads) ensureThread(gate.threadId);
      }
    }
  };

  switch (input.action) {
    case 'goal.cancel': {
      const goalRow = findGoalUnfiltered(tx, input);
      if (goalRow && isOpenGoal(goalRow)) {
        const effects = [
          ...endGoalRequestsEffects(tx, goalRow),
          ...stopGoalEffects(reader, goalRow),
        ];
        collectEffects(effects, { includeThreads: true });
      }
      break;
    }
    case 'goal.card.cancel': {
      const goalRow = findGoalUnfiltered(tx, input);
      if (goalRow && isOpenGoal(goalRow) && input.cardId) {
        const card = readCard(tx, goalRow.goal.goalId, input.cardId).record;
        if (!card.cancelled && !card.stopping) {
          cardsById.set(card.cardId, {
            cardId: card.cardId,
            goalId: goalRow.goal.goalId,
            description: card.description,
            running: false,
          });
          cardGoalThreadById.set(card.cardId, goalRow.goal.threadId);
          collectEffects(stopCardEffects(reader, goalRow, input.cardId), { includeThreads: true });
        }
      }
      break;
    }
    case 'thread.archive': {
      if (input.threadId) {
        const root = readThreadRow(tx, owner, input.threadId);
        if (root && root.thread.status !== 'archived') {
          threadsById.set(root.thread.id, {
            threadId: root.thread.id,
            name: threadDisplayName(root),
            status: root.thread.status,
            running: false,
          });
        }
        const { closed } = readThreadArchiveCloseout(tx, owner, input.threadId);
        for (const item of closed) {
          if (item.gate.state !== 'pending') continue;
          const gate = rowToGateRecord(item.gate);
          requestsById.set(gate.requestId, {
            requestId: gate.requestId,
            threadId: gate.threadId,
            kind: gate.kind,
            label: gateLabel(gate),
          });
        }
      }
      break;
    }
    case 'turn.interrupt': {
      if (input.threadId && input.turnId) {
        const turnRow = readTurnRow(tx, owner, input.turnId);
        if (turnRow && turnRow.turn.threadId === input.threadId && !isEndedTurn(turnRow.state)) {
          collectEffects(cancelTurnEffects(reader, input.turnId, 'interrupted'), {
            includeThreads: false,
          });
        }
      }
      break;
    }
    case 'workspace.archive':
    case 'workspace.delete': {
      const includeArchived = input.action === 'workspace.delete';
      const effects = archiveWorkEffects(reader, {
        workspaceId: input.workspaceId,
        actorUserId: 'preview',
        reason: 'workspace-archived',
        checkedAt: Date.now(),
      });
      collectEffects(effects, { includeThreads: true });
      for (const row of listThreadRows(tx, owner, '', 10_000)) {
        ensureThread(row.thread.id, includeArchived);
      }
      break;
    }
  }

  // Recompute running flags from the exact turns/workers emitted by the real planner.
  const runningThreadIds = new Set<string>();
  for (const turn of turnsById.values()) {
    if (turn.running) runningThreadIds.add(turn.threadId);
  }
  for (const worker of workersByKey.values()) {
    if (worker.running) runningThreadIds.add(worker.threadId);
  }
  for (const thread of threadsById.values()) {
    thread.running = runningThreadIds.has(thread.threadId);
  }
  const runningCards = new Set<string>();
  const runningGoalsFromTasks = new Set<string>();
  for (const task of tasksByThreadId.values()) {
    task.running = runningThreadIds.has(task.threadId);
    if (task.running && task.cardId) {
      runningCards.add(task.cardId);
      const card = cardsById.get(task.cardId);
      if (card) runningGoalsFromTasks.add(card.goalId);
    }
  }
  for (const card of cardsById.values()) {
    card.running = runningCards.has(card.cardId);
  }
  for (const goal of goalsById.values()) {
    goal.running = runningThreadIds.has(goal.threadId) || runningGoalsFromTasks.has(goal.goalId);
  }

  const goals = [...goalsById.values()];
  const cards = [...cardsById.values()];
  const tasks = [...tasksByThreadId.values()];
  const threads = [...threadsById.values()];
  const turns = [...turnsById.values()];
  const workers = [...workersByKey.values()];
  const pendingRequests = [...requestsById.values()];

  const runningTurnIds = new Set(turns.filter((t) => t.running).map((t) => t.turnId));
  const extraRunningWorkers = workers.filter(
    (w) => w.running && (!w.turnId || !runningTurnIds.has(w.turnId))
  ).length;
  const runningCount = runningTurnIds.size + extraRunningWorkers;
  const hasRunningDescendants = runningCount > 0;
  const totalAffectedCount =
    goals.length +
    cards.length +
    tasks.length +
    threads.length +
    turns.length +
    workers.length +
    pendingRequests.length;

  const affected: CascadeAffectedSummary = {
    goals,
    cards,
    tasks,
    threads,
    turns,
    workers,
    pendingRequests,
    totalAffectedCount,
    runningCount,
    hasRunningDescendants,
  };
  const confirmationDigest = computeCascadeConfirmationDigest(input.action, affected);
  const confirmationRequired =
    input.action === 'workspace.delete'
      ? true
      : input.action === 'thread.archive'
        ? false
        : input.action === 'turn.interrupt'
          ? pendingRequests.length > 0 || tasks.length > 0 || goals.length > 0
          : hasRunningDescendants;
  const agentBlockedByDefault =
    input.action === 'workspace.archive' || input.action === 'workspace.delete'
      ? true
      : input.action === 'thread.archive'
        ? false
        : hasRunningDescendants;

  return {
    action: input.action,
    affected,
    cardGoalThreadById,
    confirmationRequired,
    confirmationDigest,
    agentBlockedByDefault,
  };
}

/**
 * Single projection function for `work.cascade-preview`, `409` details, and returned `affected` (A5).
 * Names, ids, and EVERY count reflect ONLY work the caller may read via `mayReadThreadRecord`;
 * `confirmationRequired` and `confirmationDigest` come from the full unfiltered plan; when hidden
 * work also stops, adds `hiddenWorkNotice` with no person, title, id, or number.
 */
export function projectCascadeForCaller(
  tx: StorageReadTx,
  workspaceId: string,
  plan: UnfilteredCascadePlan,
  caller: StorageCaller
): CascadePreviewResponse {
  const owner = { kind: 'workspace' as const, workspaceId };
  const visibilityCache = new Map<string, boolean>();
  const canSeeThread = (threadId: string): boolean => {
    if (caller.kind === 'core') return true;
    const cached = visibilityCache.get(threadId);
    if (cached !== undefined) return cached;
    const row = readThreadRow(tx, owner, threadId);
    const allowed = row !== null && mayReadThreadRecord(row.thread, caller);
    visibilityCache.set(threadId, allowed);
    return allowed;
  };

  const full = plan.affected;
  const goals = full.goals.filter((g) => canSeeThread(g.threadId));
  const tasks = full.tasks.filter((t) => canSeeThread(t.threadId));
  const threads = full.threads.filter((th) => canSeeThread(th.threadId));
  const turns = full.turns.filter((tu) => canSeeThread(tu.threadId));
  const workers = full.workers.filter((w) => canSeeThread(w.threadId));
  const pendingRequests = full.pendingRequests.filter((r) => canSeeThread(r.threadId));

  // Recompute visible card/goal running flags over visible work only so hidden running Tasks do not leak.
  const visibleRunningThreads = new Set<string>();
  for (const turn of turns) {
    if (turn.running) visibleRunningThreads.add(turn.threadId);
  }
  for (const worker of workers) {
    if (worker.running) visibleRunningThreads.add(worker.threadId);
  }
  const visibleRunningCards = new Set<string>();
  const visibleRunningGoals = new Set<string>();
  for (const task of tasks) {
    if (task.running && task.cardId) {
      visibleRunningCards.add(task.cardId);
      const card = full.cards.find((c) => c.cardId === task.cardId);
      if (card) visibleRunningGoals.add(card.goalId);
    }
  }
  const cards = full.cards
    .filter((c) => {
      const goalThreadId = plan.cardGoalThreadById.get(c.cardId);
      return goalThreadId !== undefined && canSeeThread(goalThreadId);
    })
    .map((c) => ({ ...c, running: visibleRunningCards.has(c.cardId) }));
  const projectedGoals = goals.map((g) => ({
    ...g,
    running: visibleRunningThreads.has(g.threadId) || visibleRunningGoals.has(g.goalId),
  }));

  // N5-A1: Only real stopping work (Goal, card, Task, Turn, Worker, or open request) counts as
  // hidden work that will be stopped; an idle hidden Thread alone does not trigger this notice.
  const hasHiddenWork =
    projectedGoals.length < full.goals.length ||
    cards.length < full.cards.length ||
    tasks.length < full.tasks.length ||
    turns.length < full.turns.length ||
    workers.length < full.workers.length ||
    pendingRequests.length < full.pendingRequests.length;

  const visibleRunningTurnIds = new Set(turns.filter((t) => t.running).map((t) => t.turnId));
  const extraVisibleRunningWorkers = workers.filter(
    (w) => w.running && (!w.turnId || !visibleRunningTurnIds.has(w.turnId))
  ).length;
  const runningCount = visibleRunningTurnIds.size + extraVisibleRunningWorkers;
  const totalAffectedCount =
    projectedGoals.length +
    cards.length +
    tasks.length +
    threads.length +
    turns.length +
    workers.length +
    pendingRequests.length;

  const affected: CascadeAffectedSummary = {
    goals: projectedGoals,
    cards,
    tasks,
    threads,
    turns,
    workers,
    pendingRequests,
    totalAffectedCount,
    runningCount,
    hasRunningDescendants: full.hasRunningDescendants,
    ...(hasHiddenWork ? { hiddenWorkNotice: HIDDEN_CASCADE_WORK_NOTICE } : {}),
  };

  return {
    workspaceId,
    action: plan.action,
    affected,
    confirmationRequired: plan.confirmationRequired,
    confirmationDigest: plan.confirmationDigest,
    agentBlockedByDefault: plan.agentBlockedByDefault,
  };
}

/** Verifies target existence/visibility for preview endpoints, then runs the single planner + projection. */
export function planAndProjectCascadeInTx(
  tx: StorageReadTx,
  input: CascadePreviewRequest,
  caller: StorageCaller
): CascadePreviewResponse {
  const owner = { kind: 'workspace' as const, workspaceId: input.workspaceId };
  if (input.action === 'goal.cancel' || input.action === 'goal.card.cancel') {
    if (!input.threadId || (input.action === 'goal.card.cancel' && !input.cardId)) {
      throw new StorageOperationRefusalError('not_found');
    }
    const goalRow = visibleGoal(
      tx,
      { workspaceId: input.workspaceId, threadId: input.threadId, goalId: input.goalId },
      caller
    );
    if (!goalRow) {
      const empty = emptyAffected();
      return {
        workspaceId: input.workspaceId,
        action: input.action,
        affected: empty,
        confirmationRequired: false,
        confirmationDigest: computeCascadeConfirmationDigest(input.action, empty),
        agentBlockedByDefault: false,
      };
    }
  } else if (input.action === 'thread.archive') {
    if (!input.threadId) throw new StorageOperationRefusalError('not_found');
    const root = readThreadRow(tx, owner, input.threadId);
    if (!root || !mayReadThreadRecord(root.thread, caller)) {
      throw new StorageOperationRefusalError('not_found');
    }
  } else if (input.action === 'turn.interrupt') {
    if (!input.threadId || !input.turnId) throw new StorageOperationRefusalError('not_found');
    const thread = readThreadRow(tx, owner, input.threadId);
    if (!thread || !mayReadThreadRecord(thread.thread, caller)) {
      throw new StorageOperationRefusalError('not_found');
    }
    const turnRow = readTurnRow(tx, owner, input.turnId);
    if (!turnRow || turnRow.turn.threadId !== input.threadId) {
      throw new StorageOperationRefusalError('not_found');
    }
  }

  const plan = planUnfilteredCascadeInTx(tx, input);
  return projectCascadeForCaller(tx, input.workspaceId, plan, caller);
}

/** Compatibility helper returning the projected `affected` summary from the single planner. */
export function readCascadeAffectedInTx(
  tx: StorageReadTx,
  input: CascadePreviewRequest,
  caller: StorageCaller
): CascadeAffectedSummary {
  return planAndProjectCascadeInTx(tx, input, caller).affected;
}

const TurnOutcomeNotificationLocalSchema = z
  .object({
    type: z.literal('turn-outcome'),
    cursor: z.number().int().positive(),
    workspaceId: WorkspaceIdSchema,
    threadId: ThreadIdSchema,
    threadName: z.string(),
    turnId: TurnIdSchema,
    outcome: z.enum(['failed', 'completed']),
    status: z.enum(['failed', 'completed']),
    title: z.string().min(1),
    summary: z.string().nullable(),
    completedAt: TimestampSchema,
    viewerWaitsOn: z.literal(true),
  })
  .strict();

const TurnOutcomesReadInputSchema = z
  .object({
    workspaceId: WorkspaceIdSchema,
    afterCursor: z.number().int().nonnegative().nullable(),
    caller: z.unknown().transform(parseStorageCaller),
  })
  .strict();

const TurnOutcomesReadOutputSchema = z
  .object({
    cursor: z.number().int().nonnegative(),
    events: z.array(TurnOutcomeNotificationLocalSchema),
  })
  .strict();

type TurnOutcomesReadInput = z.output<typeof TurnOutcomesReadInputSchema>;

function isViewerWaitingOnTurnInTx(
  tx: StorageReadTx,
  workspaceId: string,
  threadId: string,
  triggerActor: { readonly kind: string; readonly id: string },
  caller: StorageCaller
): boolean {
  if (caller.kind !== 'user') return false;
  if (triggerActor.kind === 'user' && triggerActor.id === caller.userId) return true;
  // Goal responsible user waits on their Goal Thread and its linked Task Threads.
  const goalRow =
    tx.get<{ goalId: string }>(
      'SELECT goal_id AS goalId FROM goals WHERE thread_id = ?',
      threadId
    ) ??
    (() => {
      const link = readTaskLink(tx, threadId);
      return link ? { goalId: link.goalId } : null;
    })();
  if (goalRow) {
    const loaded = readGoal(tx, { workspaceId, goalId: goalRow.goalId });
    if (loaded?.goal.responsibleUserId === caller.userId) return true;
  }
  // Viewer who sent the latest user message in this Thread waits on work in it.
  const owner = { kind: 'workspace' as const, workspaceId };
  const recentItems = tx.all<{ content: string }>(
    `SELECT e.content_json AS content
     FROM control_product_entries e
     JOIN control_turns t ON t.id = e.turn_id
     WHERE e.kind = 'item' AND e.is_current = 1 AND t.thread_id = ?
     ORDER BY e.rowid DESC LIMIT 40`,
    threadId
  );
  for (const row of recentItems) {
    try {
      const body = readInlineContentBody(owner, ContentBodySchema.parse(JSON.parse(row.content)));
      if (!body) continue;
      const parsed = JSON.parse(body) as {
        type?: unknown;
        actor?: { kind?: unknown; id?: unknown };
      };
      if (parsed.type !== 'user-message') continue;
      return parsed.actor?.kind === 'user' && parsed.actor?.id === caller.userId;
    } catch {
      // Ignore unparseable item metadata.
    }
  }
  return false;
}

function outcomeSummaryForTurn(turn: {
  readonly status: string;
  readonly error?:
    | { readonly message?: string | null; readonly code?: string | null }
    | null
    | undefined;
}): { readonly title: string; readonly summary: string | null } {
  if (turn.status === 'failed') {
    const code = turn.error?.code;
    if (code === 'worker_files_contain_secret') {
      return {
        title: 'Run failed',
        summary: 'A credential was found in the output files.',
      };
    }
    if (code === 'agent_not_configured' || code === 'agent_not_ready') {
      return {
        title: 'Run failed',
        summary: 'The assigned worker is not ready.',
      };
    }
    return {
      title: 'Run failed',
      summary: null,
    };
  }
  return {
    title: 'Run finished',
    summary: null,
  };
}

/**
 * Reads newly completed or failed Turn outcomes for one Workspace strictly after `afterCursor`.
 * When `afterCursor` is null, returns the current stream head cursor without replaying older Turns.
 * Only Turns whose Thread is visible to `caller` AND that `caller` waits on are emitted.
 */
export function readViewerTurnOutcomesInTx(
  tx: StorageReadTx,
  input: { readonly workspaceId: string; readonly afterCursor: number | null },
  caller: StorageCaller
): { readonly cursor: number; readonly events: readonly TurnOutcomeNotificationEvent[] } {
  const owner = { kind: 'workspace' as const, workspaceId: input.workspaceId };
  const head =
    tx.get<{ head: number }>(
      `SELECT coalesce(max(rowid), 0) AS head FROM control_product_entries WHERE kind = 'event'`
    )?.head ?? 0;

  if (input.afterCursor === null) {
    return { cursor: head, events: [] };
  }

  const rows = tx.all<{ readonly rowid: number; readonly turnId: string }>(
    `SELECT e.rowid AS rowid, e.turn_id AS turnId
     FROM control_product_entries e
     JOIN control_turns t ON t.id = e.turn_id
     WHERE e.kind = 'event' AND e.rowid > ?
       AND t.status IN ('Completed', 'Failed')
       AND e.sequence = (
         SELECT max(e2.sequence) FROM control_product_entries e2
         WHERE e2.kind = 'event' AND e2.turn_id = e.turn_id
       )
     ORDER BY e.rowid ASC LIMIT 200`,
    input.afterCursor
  );

  const events: TurnOutcomeNotificationEvent[] = [];
  let cursor = Math.max(input.afterCursor, head);
  for (const row of rows) {
    if (row.rowid > cursor) cursor = row.rowid;

    const turnRow = readTurnRow(tx, owner, row.turnId);
    if (!turnRow) continue;
    const { turn } = turnRow;
    if (turn.status !== 'failed' && turn.status !== 'completed') continue;
    if (!turn.completedAt) continue;

    const threadRow = readThreadRow(tx, owner, turn.threadId);
    if (!threadRow || !mayReadThreadRecord(threadRow.thread, caller)) continue;
    if (
      !isViewerWaitingOnTurnInTx(tx, input.workspaceId, turn.threadId, turn.triggerActor, caller)
    ) {
      continue;
    }

    const { title, summary } = outcomeSummaryForTurn(turn);
    events.push({
      type: 'turn-outcome',
      cursor: row.rowid,
      workspaceId: input.workspaceId,
      threadId: turn.threadId,
      threadName: threadDisplayName(threadRow),
      turnId: turn.id,
      outcome: turn.status,
      status: turn.status,
      title,
      summary,
      completedAt: turn.completedAt,
      viewerWaitsOn: true,
    });
  }

  return { cursor, events };
}

/** Storage operations owned by History for live cascade blast-radius previews and Turn outcome streams. */
export const workLineageOperations = defineOwnerStorageOperations('History', {
  previewCascade: {
    kind: 'read',
    op: 'history.work.cascade-preview',
    families: ['workspace'],
    bindSubject: (input: CascadePreviewOpInput) => `workspace:${input.workspaceId}`,
    validateInput: (payload: unknown) => CascadePreviewOpInputSchema.parse(payload),
    validateOutput: (value: unknown) => LocalCascadePreviewResponseSchema.parse(value),
    authorize: (ctx: StorageReadContext, input: CascadePreviewOpInput) =>
      authorizeWorkspaceCaller(ctx, input.workspaceId, input.caller),
    handler: (ctx: StorageReadContext, input: CascadePreviewOpInput) => {
      const { caller, ...request } = input;
      return planAndProjectCascadeInTx(ctx.tx, request, caller);
    },
  },
  listTurnOutcomes: {
    kind: 'read',
    op: 'history.work.turn-outcomes',
    families: ['workspace'],
    bindSubject: (input: TurnOutcomesReadInput) => `workspace:${input.workspaceId}`,
    validateInput: (payload: unknown) => TurnOutcomesReadInputSchema.parse(payload),
    validateOutput: (value: unknown) => TurnOutcomesReadOutputSchema.parse(value),
    authorize: (ctx: StorageReadContext, input: TurnOutcomesReadInput) =>
      authorizeWorkspaceCaller(ctx, input.workspaceId, input.caller),
    handler: (ctx: StorageReadContext, input: TurnOutcomesReadInput) =>
      readViewerTurnOutcomesInTx(
        ctx.tx,
        { workspaceId: input.workspaceId, afterCursor: input.afterCursor },
        input.caller
      ),
  },
});

/** Reads viewer-authorized Turn outcomes for one Workspace off-Main. */
export async function readViewerTurnOutcomes(
  dataRoot: string,
  input: { readonly workspaceId: string; readonly afterCursor: number | null },
  caller: StorageCaller,
  signal?: AbortSignal
): Promise<{ readonly cursor: number; readonly events: readonly TurnOutcomeNotificationEvent[] }> {
  const target = await workspaceTarget(dataRoot, input.workspaceId, {
    access: 'read',
    signal,
  });
  return getCoreStorageClient(dataRoot).read(
    target,
    workLineageOperations.ops.listTurnOutcomes,
    { ...input, caller },
    { signal }
  );
}

/** Creates a wakeup handle over all committed Turn stream writes in this Core process. */
export function watchWorkspaceTurnGrowth(dataRoot: string, keepaliveMs = 25_000) {
  let dirty = false;
  let closed = false;
  let wakeup: (() => void) | null = null;
  const unsubscribe = getCoreStorageClient(dataRoot).onAnyTurnStreamGrowth(() => {
    dirty = true;
    const next = wakeup;
    wakeup = null;
    next?.();
  });
  return {
    wait(): Promise<'growth' | 'keepalive' | 'closed'> {
      if (closed) return Promise.resolve('closed');
      if (dirty) {
        dirty = false;
        return Promise.resolve('growth');
      }
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          if (wakeup === onWake) wakeup = null;
          resolve(closed ? 'closed' : 'keepalive');
        }, keepaliveMs);
        const onWake = () => {
          clearTimeout(timer);
          dirty = false;
          resolve(closed ? 'closed' : 'growth');
        };
        wakeup = onWake;
      });
    },
    end(): void {
      if (closed) return;
      closed = true;
      unsubscribe();
      const next = wakeup;
      wakeup = null;
      next?.();
    },
  };
}

/** Runs a live blast-radius preview against the Workspace database off-Main. */
export async function previewCascadeImpact(
  dataRoot: string,
  input: CascadePreviewRequest,
  caller: StorageCaller,
  signal?: AbortSignal
): Promise<CascadePreviewResponse> {
  const target = await workspaceTarget(dataRoot, input.workspaceId, {
    access: 'read',
    signal,
  });
  return getCoreStorageClient(dataRoot).read(
    target,
    workLineageOperations.ops.previewCascade,
    { ...input, caller },
    { signal }
  );
}

/**
 * Computes a stable SHA-256 digest over ONLY the identities of objects that would stop, excluding
 * progress states, labels, and timestamps so confirmations never fail spuriously.
 */
export function computeCascadeConfirmationDigest(
  action: CascadeAction,
  affected: CascadeAffectedSummary
): string {
  const sorted = (values: readonly string[]) => [...new Set(values)].sort();
  return `sha256:${sha256CanonicalJson({
    action,
    goalIds: sorted(affected.goals.map((g) => g.goalId)),
    cardIds: sorted(affected.cards.map((c) => c.cardId)),
    taskIds: sorted(affected.tasks.map((t) => t.taskId)),
    turnIds: sorted(affected.turns.map((t) => t.turnId)),
    workerKeys: sorted(
      affected.workers.map((w) => `${w.role}:${w.threadId}:${w.turnId ?? ''}:${w.workerId}`)
    ),
    requestIds: sorted(affected.pendingRequests.map((r) => r.requestId)),
  })}`;
}

/**
 * Formats the 409 `cascade_confirmation_required` payload from the single caller-projected preview (A5).
 * Every count in the message counts ONLY visible work; hidden work is described only by the plain
 * `hiddenWorkNotice` sentence; `workspace.archive` tells the person to stop running work first (#1050).
 */
export function formatCascadeConfirmationRefusal(input: {
  readonly action: 'goal.cancel' | 'goal.card.cancel' | 'workspace.archive';
  readonly affected: CascadeAffectedSummary;
  readonly confirmationDigest: string;
  readonly isModelCaller: boolean;
}): {
  readonly message: string;
  readonly details: {
    readonly action: 'goal.cancel' | 'goal.card.cancel' | 'workspace.archive';
    readonly affected: CascadeAffectedSummary;
    readonly confirmationDigest: string;
  };
} {
  const { action, affected, confirmationDigest, isModelCaller } = input;
  const parts: string[] = [];
  if (affected.runningCount > 0) {
    parts.push(
      `${affected.runningCount} running ${affected.runningCount === 1 ? 'item' : 'items'} would be stopped.`
    );
  }
  if (affected.hiddenWorkNotice) {
    parts.push(affected.hiddenWorkNotice);
  }
  if (parts.length === 0) {
    parts.push('Running work would be stopped.');
  }
  const impact = parts.join(' ');
  const message =
    action === 'workspace.archive'
      ? `Cannot archive Workspace yet: ${impact} Stop that running work first and archive then.`
      : isModelCaller
        ? `Refused ${action}: ${impact} Ask the person to confirm in OpenKit.`
        : `Confirmation required before ${action}: ${impact} Confirm in OpenKit to proceed.`;
  return {
    message,
    details: { action, affected, confirmationDigest },
  };
}

export function buildCascadeConfirmationError(input: {
  readonly action: 'goal.cancel' | 'goal.card.cancel' | 'workspace.archive';
  readonly affected: CascadeAffectedSummary;
  readonly confirmationDigest: string;
  readonly isModelCaller: boolean;
  readonly cause?: unknown;
}): OperationError {
  const { message, details } = formatCascadeConfirmationRefusal(input);
  return new OperationError('cascade_confirmation_required', message, 409, {
    details,
    ...(input.cause !== undefined ? { cause: input.cause } : {}),
  });
}

/**
 * Enforces the #978 running-work confirmation rule using the single admission owner (`modelRole`
 * from `modelRoleOf` and `human` in `entryClasses`):
 * - Goal Coordinator cancelling cards/Tasks of its own Goal proceeds without confirmation.
 * - Every other model caller is refused when running work would be stopped, directing the person to OpenKit Web.
 * - Non-model callers (session/local confirmed by `entryClasses` `human`; Tokens cannot supply a digest)
 *   must match the live `confirmationDigest` when running work would be stopped.
 */
export function assertCascadeConfirmation(input: {
  readonly action: 'goal.cancel' | 'goal.card.cancel' | 'workspace.archive';
  readonly affected: CascadeAffectedSummary;
  readonly confirmationDigest: string;
  readonly confirmCascadeDigest?: string | undefined;
  readonly context: AdmittedOperationContext;
  readonly targetGoalId?: string | undefined;
}): void {
  const { action, affected, confirmationDigest, confirmCascadeDigest, context, targetGoalId } =
    input;
  const modelRole = context.modelRole;
  if (modelRole === undefined) {
    throw new OperationError(
      'forbidden',
      'Missing admission modelRole; cannot verify cascade caller authority.',
      403
    );
  }
  if (!affected.hasRunningDescendants) return;

  if (
    action === 'goal.card.cancel' &&
    modelRole === 'coordinator' &&
    context.kind === 'coordinator' &&
    targetGoalId !== undefined &&
    context.goalId === targetGoalId
  ) {
    return;
  }

  if (modelRole !== null) {
    throw buildCascadeConfirmationError({
      action,
      affected,
      confirmationDigest,
      isModelCaller: true,
    });
  }

  if (confirmCascadeDigest !== confirmationDigest) {
    throw buildCascadeConfirmationError({
      action,
      affected,
      confirmationDigest,
      isModelCaller: false,
    });
  }
}
