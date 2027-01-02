import type { Item, Thread } from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import { listThreadTurnRows, readThreadRow } from '../history/history-records.js';
import {
  StorageOperationRefusalError,
  type StorageReadTx,
} from '../storage/core-write-operation-table.js';
import type { GoalFact } from '../storage/lifecycle-bindings-agents.js';
import type { StorageCaller } from '../storage/storage-caller.js';
import {
  type GoalAttempt,
  type GoalCard,
  type GoalTaskLink,
  isCardClosed,
  readCards,
  readTaskLinks,
} from './goal-cards.js';
import {
  type GoalReview,
  type GoalUpstreamInput,
  goalItemsOfTurn,
  isAcceptedDeliveryAvailableInTx,
  judgesDelivery,
  readWorkerDelivery,
  type WorkerDelivery,
} from './goal-evidence.js';
import { returnAllowance } from './goal-retained-v1.js';

type EntryItem = Extract<Item, { type: 'status' }>;

export function listGoalEntryItemsInTx(
  tx: StorageReadTx,
  workspaceId: string,
  goalId: string,
  threadIds: readonly string[]
): EntryItem[] {
  const entries: EntryItem[] = [];
  for (const threadId of threadIds) {
    for (const { turn } of listThreadTurnRows(tx, { kind: 'workspace', workspaceId }, threadId)) {
      for (const item of goalItemsOfTurn(tx, workspaceId, turn.id, ['status'])) {
        if (item?.type === 'status' && item.goalEntry?.goalId === goalId) entries.push(item);
      }
    }
  }
  return entries;
}

/** One transaction's canonical full-board view of attempts, deliveries, and verdicts. Selection precedes validation and projection: no fallback to older visible attempts. */
export function goalResults(
  tx: StorageReadTx,
  goal: Pick<GoalFact, 'workspaceId' | 'goalId' | 'threadId' | 'returnAllowanceChanges'>,
  cards = readCards(tx, goal.goalId),
  links = readTaskLinks(tx, goal.goalId),
  _ignoredVisibleLinks?: readonly GoalTaskLink[],
  contentRoot: string | null = null,
  availability?: { readonly goalThread: Thread; readonly caller: StorageCaller } | undefined
) {
  const byId = new Map(cards.map((card) => [card.cardId, card]));
  const attempts = new Map<string, { link: GoalTaskLink; attempt: GoalAttempt }>();
  const latest = new Map<string, GoalAttempt>();
  const latestLinks = new Map<string, GoalTaskLink>();
  for (const link of links) {
    for (const attempt of link.attempts) {
      if (attempts.has(attempt.turnId)) throw new StorageOperationRefusalError('recovery_required');
      attempts.set(attempt.turnId, { link, attempt });
      if (
        attempt.role === 'worker' &&
        attempt.taskSequence > (latest.get(link.cardId)?.taskSequence ?? 0)
      ) {
        latest.set(link.cardId, attempt);
        latestLinks.set(link.cardId, link);
      }
    }
  }
  const entries = listGoalEntryItemsInTx(tx, goal.workspaceId, goal.goalId, [
    goal.threadId,
    ...links.map((link) => link.threadId),
  ]);
  const judged = new Set(
    entries.flatMap(({ goalEntry: entry }) =>
      entry?.kind === 'review' && entry.outcome !== 'finding' && entry.deliveryItemId
        ? [entry.deliveryItemId]
        : []
    )
  );
  const deliveries = new Map<string, WorkerDelivery | null>();
  const unreadable = new Set<string>();
  function delivery(turnId: string) {
    const start = attempts.get(turnId);
    if (!start) return null;
    if (!deliveries.has(turnId)) {
      const read = readWorkerDelivery(
        tx,
        goal.workspaceId,
        start.link.threadId,
        start.attempt,
        judged,
        contentRoot
      );
      if (read === 'unreadable') unreadable.add(turnId);
      deliveries.set(turnId, read === 'unreadable' ? null : read);
    }
    return deliveries.get(turnId) ?? null;
  }
  const verdicts = new Map<string, GoalReview & { at: string; threadId: string }>();
  const returns = new Map<
    string,
    Map<
      string,
      {
        readonly deliveryItemId: string;
        readonly deliveryThreadId: string;
        readonly verdictThreadId: string;
      }
    >
  >();
  for (const item of entries) {
    const review = item.goalEntry;
    if (
      review?.kind !== 'review' ||
      review.outcome === 'finding' ||
      !review.cardId ||
      !review.deliveryItemId
    )
      continue;
    const card = byId.get(review.cardId);
    if (!card) continue;
    const citation = tx.get<{ turnId: string }>(
      `SELECT turn_id AS turnId FROM control_product_entries WHERE kind='item' AND id=? AND is_current=1`,
      review.deliveryItemId
    );
    const start = citation && attempts.get(citation.turnId);
    if (
      !start ||
      start.link.cardId !== card.cardId ||
      start.attempt.role !== 'worker' ||
      start.attempt.requirementRevision !== review.requirementRevision ||
      start.attempt.cardRevision !== review.cardRevision
    )
      continue;
    // A recorded return still used the person's allowance if the answer file later became unreadable.
    if (
      review.outcome !== 'accept' &&
      review.changeRevision > returnAllowance(goal, card.cardId).changeRevision
    ) {
      const cardReturns = returns.get(card.cardId) ?? new Map();
      cardReturns.set(review.deliveryItemId, {
        deliveryItemId: review.deliveryItemId,
        deliveryThreadId: start.link.threadId,
        verdictThreadId: item.threadId,
      });
      returns.set(card.cardId, cardReturns);
    }
    const result = delivery(start.attempt.turnId);
    if (!result || !judgesDelivery(tx, review, result)) continue;
    if (verdicts.has(result.itemId)) throw new StorageOperationRefusalError('recovery_required');
    verdicts.set(result.itemId, { ...review, at: item.createdAt, threadId: item.threadId });
  }
  const accepted = new Map<string, WorkerDelivery | null>();
  function acceptedResult(cardId: string): WorkerDelivery | null {
    if (accepted.has(cardId)) return accepted.get(cardId) ?? null;
    accepted.set(cardId, null); // A cycle cannot establish its own basis.
    const card = byId.get(cardId);
    if (!card || isCardClosed(card)) return null;
    const result = current(card);
    const verdict = result && verdicts.get(result.itemId);
    if (!result || verdict?.outcome !== 'accept') return null;
    if (
      availability &&
      !isAcceptedDeliveryAvailableInTx(
        tx,
        goal.workspaceId,
        availability.goalThread,
        availability.caller,
        result,
        verdict
      )
    ) {
      return null;
    }
    accepted.set(cardId, result);
    return result;
  }
  function upstreamChanged(card: GoalCard, attempt = latest.get(card.cardId)) {
    if (!attempt) return false;
    return (
      attempt.dependencies.length !== card.dependsOn.length ||
      card.dependsOn.some((id) => {
        const pin = attempt.dependencies.find((dep) => dep.cardId === id);
        const current = acceptedResult(id);
        return (
          !pin || !current || pin.deliveryItemId !== current.itemId || pin.digest !== current.digest
        );
      })
    );
  }
  function current(card: GoalCard) {
    const attempt = latest.get(card.cardId);
    if (
      !attempt ||
      attempt.requirementRevision !== card.requirementRevision ||
      upstreamChanged(card, attempt)
    )
      return null;
    return delivery(attempt.turnId);
  }
  function dependencies(card: GoalCard) {
    return card.dependsOn.map((cardId) => {
      const result = acceptedResult(cardId);
      if (!result) throw new StorageOperationRefusalError('goal_task_not_allowed');
      return { cardId, deliveryItemId: result.itemId, digest: result.digest };
    });
  }
  function inputs(card: GoalCard, attempt: GoalAttempt): GoalUpstreamInput[] {
    if (attempt.requirementRevision !== card.requirementRevision || upstreamChanged(card, attempt))
      throw new StorageOperationRefusalError('revision_conflict');
    const pins: GoalUpstreamInput[] = [...card.upstreamInputs];
    function include(sourceCardId: string, result: WorkerDelivery) {
      pins.push({
        kind: 'item',
        threadId: result.threadId,
        turnId: result.attempt.turnId,
        itemId: result.itemId,
        digest: result.digest,
      });
      for (const ref of result.resultRefs)
        pins.push({
          kind: 'artifact',
          sourceCardId,
          sourceDeliveryItemId: result.itemId,
          ...ref,
        });
    }
    for (const dep of attempt.dependencies) include(dep.cardId, acceptedResult(dep.cardId)!);
    if (attempt.role === 'reviewer') {
      const result = current(card);
      if (!result || result.itemId !== attempt.deliveryItemId)
        throw new StorageOperationRefusalError('revision_conflict');
      include(card.cardId, result);
    }
    return pins;
  }
  return {
    entries,
    attempts,
    latest,
    latestLink: (cardId: string) => latestLinks.get(cardId),
    delivery,
    unreadable,
    cannotReadResult(card: GoalCard) {
      const start = latest.get(card.cardId);
      if (!start || start.requirementRevision !== card.requirementRevision) return false;
      delivery(start.turnId);
      return unreadable.has(start.turnId);
    },
    current,
    verdicts,
    acceptedResult,
    upstreamChanged,
    dependencies,
    inputs,
    returnCount: (cardId: string) => returns.get(cardId)?.size ?? 0,
    returnRecords: (cardId: string) => [...(returns.get(cardId)?.values() ?? [])],
  };
}

/** Build the offer from selected work only. Unrelated proposals and comments are not its basis. */
export function completionSelection(
  tx: StorageReadTx,
  goal: GoalFact,
  contentRoot: string | null = null,
  caller?: StorageCaller | undefined
) {
  const cards = readCards(tx, goal.goalId);
  const goalThread = caller
    ? readThreadRow(tx, { kind: 'workspace', workspaceId: goal.workspaceId }, goal.threadId)?.thread
    : undefined;
  const results = goalResults(
    tx,
    goal,
    cards,
    undefined,
    undefined,
    contentRoot,
    caller && goalThread ? { goalThread, caller } : undefined
  );
  const acceptedCards = [];
  const unresolvedWork = [];
  const selection = [];
  for (const card of cards) {
    if (card.disposition !== 'selected' || isCardClosed(card)) continue;
    const { cardId, requirementRevision } = card;
    const accepted = results.acceptedResult(cardId);
    const latest = results.latest.get(cardId);
    const result = latest && results.delivery(latest.turnId);
    const verdict = result && results.verdicts.get(result.itemId);
    selection.push({
      cardId,
      requirementRevision,
      attempt: latest?.turnId ?? null,
      delivery: result?.digest ?? null,
      verdict: accepted
        ? 'accept'
        : verdict?.outcome === 'accept'
          ? null
          : (verdict?.outcome ?? null),
    });
    if (accepted) {
      acceptedCards.push({
        cardId,
        cardRevision: accepted.attempt.cardRevision,
        requirementRevision,
        deliveryItemId: accepted.itemId,
      });
    } else {
      unresolvedWork.push(
        `Card ${cardId} (requirement ${requirementRevision}): ${results.cannotReadResult(card) ? 'delivery cannot be read' : results.upstreamChanged(card) ? 'upstream result changed' : 'no current accepted delivery'}.`
      );
    }
  }
  return {
    acceptedCards,
    unresolvedWork,
    selectionDigest: `sha256:${sha256CanonicalJson(selection)}`,
  };
}
