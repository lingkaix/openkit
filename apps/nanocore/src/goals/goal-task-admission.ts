import type { HistoryWriter } from '../history/history-events.js';
import {
  StorageOperationRefusalError,
  type StorageReadTx,
} from '../storage/core-write-operation-table.js';
import { type GoalRow, readGoal } from '../storage/lifecycle-bindings-agents.js';
import { assertDispatchAllowedByBoard, verifiedCardPath } from './goal-board-check.js';
import { readCard, readCards, readTaskLink, readTaskLinks, writeTaskLink } from './goal-cards.js';
import { resolveCurrentGoalDelegation } from './goal-delegation.js';
import { goalResults } from './goal-results.js';

/** A person's follow-up and a Worker outcome start a new Turn without a Coordinator handoff. */
export function continueGoalTask(
  { tx, now, contentRoot }: HistoryWriter,
  workspaceId: string,
  threadId: string,
  turnId: string,
  agentId: string
): void {
  const link = readTaskLink(tx, threadId);
  // Coordinator dispatch already bound this Turn to the selected role and dependencies.
  if (!link || link.turnId === turnId) return;
  const row = readGoal(tx, { workspaceId, goalId: link.goalId });
  if (!row) throw new StorageOperationRefusalError('goal_not_active');
  const nowMs = Date.parse(now);
  const cards = readCards(tx, link.goalId);
  const card = readCard(tx, link.goalId, link.cardId).record;
  requireTaskGrant(tx, row, link.cardId, agentId, nowMs);
  assertDispatchAllowedByBoard(tx, row, card, nowMs, {
    role: link.role,
    ...(contentRoot ? { contentRoot } : {}),
  });
  const links = readTaskLinks(tx, link.goalId);
  const results = goalResults(tx, row.goal, cards, links, links, contentRoot);
  // A follow-up cannot silently adopt a new requirement, reviewer target or upstream delivery.
  results.inputs(card, link);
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
  nowMs: number
): void {
  const cards = readCards(tx, row.goal.goalId);
  const grant = resolveCurrentGoalDelegation(row, nowMs);
  const path = verifiedCardPath(new Map(cards.map((c) => [c.cardId, c])), cardId);
  if (
    !grant ||
    !path ||
    (grant.delegation.source.rootCardId !== null &&
      !path.includes(grant.delegation.source.rootCardId)) ||
    !grant.delegation.scope.subjects.some(
      (subject) => subject.kind === 'agent' && subject.id === agentId
    )
  )
    throw new StorageOperationRefusalError('goal_task_not_allowed');
}
