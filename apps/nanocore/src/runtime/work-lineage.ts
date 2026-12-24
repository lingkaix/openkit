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
import { type GoalRow, readAgent, readGoal } from '../storage/lifecycle-bindings-agents.js';
import type { StoredGateRow } from '../storage/lifecycle-bindings-history.js';
import {
  authorizeWorkspaceCaller,
  mayReadThreadRecord,
  parseStorageCaller,
  type StorageCaller,
} from '../storage/storage-caller.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import { rowToGateRecord } from './gate.js';
import { SELECT_GATE_COLUMNS } from './gate-records.js';
import { openGoalIds, readCard, readCards, readTaskLink, readTaskLinks } from './goal-cards.js';
import { visibleGoal } from './goal-owner.js';
import {
  listThreadFamilyRows,
  listThreadRows,
  listUnfinishedTurnRows,
  readThreadRow,
  readTurnRow,
  type ThreadRow,
} from './history-records.js';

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

const LocalCascadeAffectedSummarySchema = z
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

function isActiveTurnStatus(status: string): boolean {
  return status === 'pending' || status === 'running';
}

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

function readCoordinatorAgent(tx: StorageReadTx, row: GoalRow) {
  const { workspaceId, threadId, goalId } = row.goal;
  const scopes = tx.get<{ value: string }>(
    'SELECT agent_scopes_json AS value FROM control_threads WHERE id=? AND workspace_id=?',
    threadId,
    workspaceId
  )?.value;
  for (const scopeKey of Object.keys(JSON.parse(scopes ?? '{}') as object)) {
    const agent = readAgent(tx, { threadId, scopeKey });
    if (agent?.fact.scope_kind === 'goal' && agent.fact.scope_ref === goalId) {
      return agent;
    }
  }
  return null;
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

/**
 * Computes the exact caller-visible blast radius of one cascading stop, cancel, archive, or delete.
 * Private Threads unreadable by the caller are excluded so nothing is leaked across visibility boundaries.
 */
export function readCascadeAffectedInTx(
  tx: StorageReadTx,
  input: CascadePreviewRequest,
  caller: StorageCaller
): CascadeAffectedSummary {
  const owner = { kind: 'workspace' as const, workspaceId: input.workspaceId };

  const goalsById = new Map<
    string,
    { goalId: string; threadId: string; intent: string; running: boolean }
  >();
  const cardsById = new Map<
    string,
    { cardId: string; goalId: string; description: string; running: boolean }
  >();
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

  const unfinishedTurns = listUnfinishedTurnRows(tx, owner);
  const unfinishedByThread = new Map<string, typeof unfinishedTurns>();
  for (const row of unfinishedTurns) {
    const list = unfinishedByThread.get(row.turn.threadId) ?? [];
    list.push(row);
    unfinishedByThread.set(row.turn.threadId, list);
  }

  const collectThreadExecution = (threadIds: ReadonlySet<string>) => {
    for (const threadId of threadIds) {
      const active = unfinishedByThread.get(threadId) ?? [];
      for (const turnRow of active) {
        const running = isActiveTurnStatus(turnRow.turn.status);
        turnsById.set(turnRow.turn.id, {
          turnId: turnRow.turn.id,
          threadId,
          status: turnRow.turn.status,
          agentId: turnRow.turn.agentId ?? null,
          running,
        });
        if (turnRow.turn.agentId && running) {
          workersByKey.set(`worker:${turnRow.turn.id}`, {
            workerId: turnRow.turn.agentId,
            threadId,
            turnId: turnRow.turn.id,
            role: 'worker',
            running: true,
          });
        }
      }
      const pendingGates = tx
        .all<StoredGateRow>(
          `SELECT ${SELECT_GATE_COLUMNS} FROM pending_requests WHERE workspace_id = ? AND thread_id = ? AND state = 'pending' ORDER BY created_at, request_id`,
          input.workspaceId,
          threadId
        )
        .map(rowToGateRecord);
      for (const gate of pendingGates) {
        requestsById.set(gate.requestId, {
          requestId: gate.requestId,
          threadId,
          kind: gate.kind,
          label: gateLabel(gate),
        });
      }
    }
  };

  const addVisibleThreadFamily = (
    seedThreadIds: readonly string[],
    includeArchived: boolean
  ): Set<string> => {
    const included = new Set<string>();
    if (seedThreadIds.length === 0) return included;
    const family = listThreadFamilyRows(tx, owner, seedThreadIds);
    for (const row of family) {
      if (!mayReadThreadRecord(row.thread, caller)) continue;
      if (!includeArchived && row.thread.status === 'archived') continue;
      const active = (unfinishedByThread.get(row.thread.id) ?? []).some((t) =>
        isActiveTurnStatus(t.turn.status)
      );
      threadsById.set(row.thread.id, {
        threadId: row.thread.id,
        name: threadDisplayName(row),
        status: row.thread.status,
        running: active,
      });
      included.add(row.thread.id);
    }
    return included;
  };

  const addGoalCascade = (goalRow: GoalRow, cardIdFilter: string | null) => {
    const { goal } = goalRow;
    if (goal.disposition !== null) return;
    const seedThreads: string[] = [];

    if (!cardIdFilter) {
      seedThreads.push(goal.threadId);
      const coordinator = readCoordinatorAgent(tx, goalRow);
      const coordinatorTurnId =
        typeof coordinator?.fact.turnId === 'string' ? coordinator.fact.turnId : null;
      if (coordinatorTurnId) {
        workersByKey.set(`coordinator:${goal.goalId}`, {
          workerId: `coordinator:${goal.goalId}`,
          threadId: goal.threadId,
          turnId: coordinatorTurnId,
          role: 'coordinator',
          running: true,
        });
      }
    }

    const cards = cardIdFilter
      ? [readCard(tx, goal.goalId, cardIdFilter).record]
      : readCards(tx, goal.goalId);
    const activeCards = cards.filter((card) => !card.cancelled);
    const links = readTaskLinks(tx, goal.goalId).filter(
      (link) => !cardIdFilter || link.cardId === cardIdFilter
    );

    const taskThreadIds = new Set<string>();
    for (const link of links) {
      const taskThread = readThreadRow(tx, owner, link.threadId);
      if (!taskThread || !mayReadThreadRecord(taskThread.thread, caller)) continue;
      seedThreads.push(taskThread.thread.id);
      taskThreadIds.add(taskThread.thread.id);
    }

    const includedThreads = addVisibleThreadFamily(seedThreads, false);
    collectThreadExecution(includedThreads);

    const cardRunning = new Set<string>();
    for (const link of links) {
      if (!taskThreadIds.has(link.threadId)) continue;
      const taskThread = readThreadRow(tx, owner, link.threadId);
      if (!taskThread) continue;
      const running = (unfinishedByThread.get(link.threadId) ?? []).some((t) =>
        isActiveTurnStatus(t.turn.status)
      );
      if (running) cardRunning.add(link.cardId);
      tasksByThreadId.set(link.threadId, {
        taskId: link.threadId,
        threadId: link.threadId,
        cardId: link.cardId,
        name: threadDisplayName(taskThread),
        running,
      });
    }

    for (const card of activeCards) {
      cardsById.set(card.cardId, {
        cardId: card.cardId,
        goalId: goal.goalId,
        description: card.description,
        running: cardRunning.has(card.cardId),
      });
    }

    if (!cardIdFilter) {
      const goalRunning =
        workersByKey.has(`coordinator:${goal.goalId}`) ||
        [...includedThreads].some((tid) =>
          (unfinishedByThread.get(tid) ?? []).some((t) => isActiveTurnStatus(t.turn.status))
        );
      goalsById.set(goal.goalId, {
        goalId: goal.goalId,
        threadId: goal.threadId,
        intent: goal.intent,
        running: goalRunning,
      });
    }
  };

  switch (input.action) {
    case 'goal.cancel': {
      if (!input.threadId) throw new StorageOperationRefusalError('not_found');
      const goalRow = visibleGoal(
        tx,
        { workspaceId: input.workspaceId, threadId: input.threadId, goalId: input.goalId },
        caller
      );
      if (!goalRow) return emptyAffected();
      addGoalCascade(goalRow, null);
      break;
    }
    case 'goal.card.cancel': {
      if (!input.threadId || !input.cardId) throw new StorageOperationRefusalError('not_found');
      const goalRow = visibleGoal(
        tx,
        { workspaceId: input.workspaceId, threadId: input.threadId, goalId: input.goalId },
        caller
      );
      if (!goalRow) return emptyAffected();
      addGoalCascade(goalRow, input.cardId);
      break;
    }
    case 'thread.archive': {
      if (!input.threadId) throw new StorageOperationRefusalError('not_found');
      const root = readThreadRow(tx, owner, input.threadId);
      if (!root || !mayReadThreadRecord(root.thread, caller)) {
        throw new StorageOperationRefusalError('not_found');
      }
      const familyThreads = addVisibleThreadFamily([input.threadId], false);
      collectThreadExecution(familyThreads);
      // If archiving a Goal's own Thread, include that Goal's open work too.
      for (const goalId of openGoalIds(tx, input.threadId)) {
        const goalRow = readGoal(tx, { workspaceId: input.workspaceId, goalId });
        if (goalRow && goalRow.goal.threadId === input.threadId) {
          addGoalCascade(goalRow, null);
        }
      }
      break;
    }
    case 'turn.interrupt': {
      if (!input.threadId || !input.turnId) throw new StorageOperationRefusalError('not_found');
      const thread = readThreadRow(tx, owner, input.threadId);
      if (!thread || !mayReadThreadRecord(thread.thread, caller)) {
        throw new StorageOperationRefusalError('not_found');
      }
      const turnRow = readTurnRow(tx, owner, input.turnId);
      if (!turnRow || turnRow.turn.threadId !== input.threadId) {
        throw new StorageOperationRefusalError('not_found');
      }
      const running = isActiveTurnStatus(turnRow.turn.status);
      if (running) {
        turnsById.set(turnRow.turn.id, {
          turnId: turnRow.turn.id,
          threadId: input.threadId,
          status: turnRow.turn.status,
          agentId: turnRow.turn.agentId ?? null,
          running: true,
        });
        if (turnRow.turn.agentId) {
          workersByKey.set(`worker:${turnRow.turn.id}`, {
            workerId: turnRow.turn.agentId,
            threadId: input.threadId,
            turnId: turnRow.turn.id,
            role: 'worker',
            running: true,
          });
        }
      }
      const turnGates = tx
        .all<StoredGateRow>(
          `SELECT ${SELECT_GATE_COLUMNS} FROM pending_requests WHERE workspace_id = ? AND thread_id = ? AND state = 'pending' AND (raising_turn_id = ? OR delivery_turn_id = ?) ORDER BY created_at, request_id`,
          input.workspaceId,
          input.threadId,
          input.turnId,
          input.turnId
        )
        .map(rowToGateRecord);
      for (const gate of turnGates) {
        requestsById.set(gate.requestId, {
          requestId: gate.requestId,
          threadId: input.threadId,
          kind: gate.kind,
          label: gateLabel(gate),
        });
      }
      break;
    }
    case 'workspace.archive':
    case 'workspace.delete': {
      const includeArchived = input.action === 'workspace.delete';
      const allThreads = listThreadRows(tx, owner, '', 10_000);
      const visibleIds = new Set<string>();
      for (const row of allThreads) {
        if (!mayReadThreadRecord(row.thread, caller)) continue;
        if (!includeArchived && row.thread.status === 'archived') continue;
        const active = (unfinishedByThread.get(row.thread.id) ?? []).some((t) =>
          isActiveTurnStatus(t.turn.status)
        );
        threadsById.set(row.thread.id, {
          threadId: row.thread.id,
          name: threadDisplayName(row),
          status: row.thread.status,
          running: active,
        });
        visibleIds.add(row.thread.id);
      }
      collectThreadExecution(visibleIds);
      for (const goalId of openGoalIds(tx, null)) {
        const goalRow = readGoal(tx, { workspaceId: input.workspaceId, goalId });
        if (!goalRow) continue;
        const goalThread = readThreadRow(tx, owner, goalRow.goal.threadId);
        if (!goalThread || !mayReadThreadRecord(goalThread.thread, caller)) continue;
        addGoalCascade(goalRow, null);
      }
      break;
    }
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

  return {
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
      const affected = readCascadeAffectedInTx(ctx.tx, request, caller);
      const confirmationDigest = computeCascadeConfirmationDigest(input.action, affected);
      return {
        workspaceId: input.workspaceId,
        action: input.action,
        affected,
        confirmationRequired:
          affected.hasRunningDescendants ||
          input.action === 'workspace.delete' ||
          input.action === 'turn.interrupt',
        confirmationDigest,
        agentBlockedByDefault:
          affected.hasRunningDescendants ||
          input.action === 'workspace.archive' ||
          input.action === 'workspace.delete',
      };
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
    threadIds: sorted(affected.threads.map((t) => t.threadId)),
    turnIds: sorted(affected.turns.map((t) => t.turnId)),
    workerKeys: sorted(
      affected.workers.map((w) => `${w.role}:${w.threadId}:${w.turnId ?? ''}:${w.workerId}`)
    ),
    requestIds: sorted(affected.pendingRequests.map((r) => r.requestId)),
  })}`;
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
    throw new OperationError(
      'cascade_confirmation_required',
      `Refused ${action}: ${affected.runningCount} running descendant(s) would be stopped. Ask the person to confirm in OpenKit.`,
      409,
      { details: { action, affected, confirmationDigest } }
    );
  }

  if (confirmCascadeDigest !== confirmationDigest) {
    throw new OperationError(
      'cascade_confirmation_required',
      `Confirmation required before ${action}: ${affected.runningCount} running descendant(s) would be stopped. Confirm in OpenKit to proceed.`,
      409,
      { details: { action, affected, confirmationDigest } }
    );
  }
}
