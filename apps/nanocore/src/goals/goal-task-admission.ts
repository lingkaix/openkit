import type { HistoryWriter } from '../history/history-events.js';
import { readThreadRow } from '../history/history-records.js';
import {
  StorageOperationRefusalError,
  type StorageReadTx,
  type StorageWriteContext,
} from '../storage/core-write-operation-table.js';
import { type GoalRow, readGoal } from '../storage/lifecycle-bindings-agents.js';
import type { StorageCaller } from '../storage/storage-caller.js';
import { assertDispatchAllowedByBoard, verifiedCardPath } from './goal-board-check.js';
import {
  type GoalCard,
  type GoalTaskLink,
  readCard,
  readCards,
  readTaskLink,
  readTaskLinks,
  writeTaskLink,
} from './goal-cards.js';
import { approvedDomain, type GoalAuthorityReadContext } from './goal-decisions.js';
import {
  assertKnowledgePagesAdmissibleInTx,
  assertThreadOpenToWholeWorkspaceInTx,
  assertValidUpstreamInputsInTx,
} from './goal-evidence.js';
import { goalResults } from './goal-results.js';

/**
 * The stores that decide whether a Task of a Goal may take one more Turn. Every operation that
 * admits a Worker Turn declares them, because any Thread of a Worker can belong to a card.
 */
export const WORKER_TURN_ADMISSION_READS = { readsCore: true, readsNanoHost: 'optional' } as const;

/**
 * One transaction that admits a Worker Turn, with everything that the admission checks. Its fields
 * are required, so a caller that leaves one out does not compile.
 */
export interface WorkerTurnAdmission extends HistoryWriter {
  readonly coreTx: StorageReadTx;
  readonly nanohostTx: StorageReadTx | undefined;
  readonly nanohostUnavailable: boolean;
  readonly dataRoot: string | undefined;
  readonly coreMode: StorageWriteContext['coreMode'];
  readonly caller: StorageCaller;
}

/** The only place that builds the admission of a Worker Turn from the transaction of a command. */
export function workerTurnAdmission(
  ctx: StorageWriteContext,
  input: Pick<HistoryWriter, 'owner' | 'contentRoot' | 'requestId'> & {
    readonly caller: StorageCaller;
  }
): WorkerTurnAdmission {
  const { tx, coreTx, nanohostTx, nanohostUnavailable = false, dataRoot, coreMode } = ctx;
  if (!coreTx)
    throw new StorageOperationRefusalError('recovery_required', {
      owner: 'History',
      check: 'worker-turn-admission.core-view',
      stage: 'load',
    });
  const { owner, contentRoot, requestId, caller } = input;
  return {
    tx,
    coreTx,
    nanohostTx,
    nanohostUnavailable,
    dataRoot,
    coreMode,
    now: ctx.now,
    generation: ctx.generation,
    owner,
    contentRoot,
    requestId,
    caller,
  };
}

/** Single Workspace-wide and available-acceptance boundary for Goal Task start, follow-up, outcome, and launch (`A-POL-53`, `A-WRK-37`). */
export function assertGoalTaskVisibilityBoundaryInTx(
  tx: StorageReadTx,
  row: GoalRow,
  card: GoalCard,
  taskThreadId: string | null,
  caller: StorageCaller,
  options: {
    readonly cards?: GoalCard[];
    readonly links?: GoalTaskLink[];
    readonly link?: GoalTaskLink | null | undefined;
    readonly contentRoot?: string | null | undefined;
  } = {}
) {
  const { workspaceId, goalId, threadId: goalThreadId } = row.goal;
  assertThreadOpenToWholeWorkspaceInTx(tx, workspaceId, goalThreadId, caller, 'goal-task-goal');
  if (taskThreadId !== null)
    assertThreadOpenToWholeWorkspaceInTx(tx, workspaceId, taskThreadId, caller, 'goal-task-thread');
  const cards = options.cards ?? readCards(tx, goalId);
  const links = options.links ?? readTaskLinks(tx, goalId);
  const goalThread = readThreadRow(tx, { kind: 'workspace', workspaceId }, goalThreadId)?.thread;
  const results = goalResults(
    tx,
    row.goal,
    cards,
    links,
    links,
    options.contentRoot ?? null,
    goalThread ? { goalThread, caller } : undefined
  );
  for (const depId of card.dependsOn) {
    if (!results.acceptedResult(depId))
      throw new StorageOperationRefusalError('goal_task_not_allowed', {
        owner: 'History',
        check: 'goal-dependency-unmet',
        stage: 'execute',
      });
  }
  assertKnowledgePagesAdmissibleInTx(
    tx,
    workspaceId,
    goalThreadId,
    card.designatedKnowledgePages,
    caller,
    { onSuppressed: 'goal_attachment_unavailable' }
  );
  if (options.link) {
    assertValidUpstreamInputsInTx(tx, workspaceId, results.inputs(card, options.link), caller, {
      ...(options.contentRoot ? { contentRoot: options.contentRoot } : {}),
      cardsById: new Map(cards.map((item) => [item.cardId, item])),
      ...(taskThreadId ? { reviewThreadId: taskThreadId } : {}),
      onNarrower: 'goal_attachment_unavailable',
    });
  }
  return { cards, links, results };
}

/** A person's follow-up and a Worker outcome start a new Turn without a Coordinator handoff. */
export function continueGoalTask(
  admission: WorkerTurnAdmission,
  workspaceId: string,
  threadId: string,
  turnId: string,
  agentId: string
): void {
  const { tx, coreTx, nanohostTx, nanohostUnavailable, dataRoot, now, contentRoot, caller } =
    admission;
  const link = readTaskLink(tx, threadId);
  // Coordinator dispatch already bound this Turn to the selected role and dependencies.
  if (!link || link.turnId === turnId) return;
  const row = readGoal(tx, { workspaceId, goalId: link.goalId });
  if (!row) throw new StorageOperationRefusalError('goal_not_active');
  const nowMs = Date.parse(now);
  const card = readCard(tx, link.goalId, link.cardId).record;
  const { links } = assertGoalTaskVisibilityBoundaryInTx(tx, row, card, threadId, caller, {
    link,
    contentRoot,
  });
  requireTaskGrant(tx, row, link.cardId, agentId, nowMs, admission);
  assertDispatchAllowedByBoard(tx, row, card, nowMs, {
    role: link.role,
    ...(contentRoot ? { contentRoot } : {}),
    caller,
    coreTx,
    nanohostTx,
    nanohostUnavailable,
    dataRoot,
    now,
  });
  const attempt = {
    dependencies: link.dependencies,
    role: link.role,
    deliveryItemId: link.deliveryItemId,
    requirementRevision: link.requirementRevision,
    turnId,
    continuesTurnId: link.turnId,
    taskSequence:
      links.reduce(
        (n, other) => (other.cardId === link.cardId ? Math.max(n, other.taskSequence) : n),
        0
      ) + 1,
    cardRevision: card.revision,
    intentRevision: row.goal.intentRevision,
    cadenceTickAt: null,
  };
  writeTaskLink(tx, { ...link, ...attempt, attempts: [...link.attempts, attempt] });
}

/** A delegated Task must still be assigned to this Agent inside the current subtree at commit. */
export function requireTaskGrant(
  tx: StorageReadTx,
  row: GoalRow,
  cardId: string,
  agentId: string,
  nowMs: number,
  authority?: GoalAuthorityReadContext
): void {
  const cards = readCards(tx, row.goal.goalId);
  const delegation = approvedDomain(tx, row, nowMs, authority);
  const path = verifiedCardPath(new Map(cards.map((c) => [c.cardId, c])), cardId);
  if (
    !delegation ||
    !path ||
    (delegation.source.rootCardId !== null && !path.includes(delegation.source.rootCardId)) ||
    !delegation.scope.subjects.some((subject) => subject.kind === 'agent' && subject.id === agentId)
  )
    throw new StorageOperationRefusalError('goal_task_not_allowed');
}
