import type { GoalCard, GoalView } from '@openkit/protocol/retained';
import { cardTitle } from './goal-authority';

type GoalBoardCardStatus = NonNullable<GoalView['board']>['cardStates'][string];

export interface GoalProgressSummary {
  /** Accepted (non-proposed, non-cut, non-replaced) cards that are done. */
  readonly done: number;
  /** Accepted (non-proposed, non-cut, non-replaced) cards in scope. */
  readonly total: number;
  /** Active cut cards in this group (kept visible without inflating active scope). */
  readonly cut: number;
  /** Active replaced cards in this group. */
  readonly replaced: number;
  /** Proposed cards excluded from progress counts. */
  readonly proposed: number;
}

function isCardDone(
  card: GoalCard,
  cardStates: Readonly<Record<string, GoalBoardCardStatus>>
): boolean {
  if (card.disposition === 'cut' || card.replacedBy.length > 0) return false;
  return cardStates[card.cardId]?.status === 'done' || card.acceptedDelivery !== null;
}

/**
 * Computes progress for a set of cards, always excluding proposed cards (point 21/30)
 * and archived cards while keeping cut/replaced/proposed counts transparent.
 */
export function computeProgress(
  cards: readonly GoalCard[],
  cardStates: Readonly<Record<string, GoalBoardCardStatus>>
): GoalProgressSummary {
  let done = 0;
  let total = 0;
  let cut = 0;
  let replaced = 0;
  let proposed = 0;

  for (const card of cards) {
    if (card.archived !== null) continue;
    if (card.disposition === 'proposed') {
      proposed += 1;
      continue;
    }
    if (card.replacedBy.length > 0) {
      replaced += 1;
      continue;
    }
    if (card.disposition === 'cut') {
      cut += 1;
      continue;
    }
    total += 1;
    if (isCardDone(card, cardStates)) {
      done += 1;
    }
  }

  return { done, total, cut, replaced, proposed };
}

/** Formats progress concisely without internal jargon. */
export function formatProgress(progress: GoalProgressSummary): string {
  const parts: string[] = [];
  if (progress.total > 0) {
    parts.push(`${progress.done} of ${progress.total} done`);
  } else if (progress.cut > 0 || progress.replaced > 0) {
    parts.push('0 active');
  } else {
    parts.push('No accepted work yet');
  }
  if (progress.cut > 0) parts.push(`${progress.cut} cut`);
  if (progress.replaced > 0) parts.push(`${progress.replaced} replaced`);
  if (progress.proposed > 0) {
    parts.push(
      progress.proposed === 1
        ? '1 proposed (not counted)'
        : `${progress.proposed} proposed (not counted)`
    );
  }
  return parts.join(' · ');
}

/** Collects all descendants below `parentCardId` without cycles. */
export function descendantCardsOf(
  parentCardId: string,
  allCards: readonly GoalCard[]
): readonly GoalCard[] {
  const childrenByParent = new Map<string, GoalCard[]>();
  for (const card of allCards) {
    if (!card.parentCardId) continue;
    const list = childrenByParent.get(card.parentCardId) ?? [];
    list.push(card);
    childrenByParent.set(card.parentCardId, list);
  }
  const descendants: GoalCard[] = [];
  const visited = new Set<string>([parentCardId]);
  const queue = [...(childrenByParent.get(parentCardId) ?? [])];
  while (queue.length > 0) {
    const next = queue.shift()!;
    if (visited.has(next.cardId)) continue;
    visited.add(next.cardId);
    descendants.push(next);
    const children = childrenByParent.get(next.cardId);
    if (children) queue.push(...children);
  }
  return descendants;
}

/** Filters loaded board cards by title, description, label, group, and line. */
export function filterBoardCards(input: {
  readonly cards: readonly GoalCard[];
  readonly query: string;
  readonly selectedLabel: string | null;
  readonly showArchived: boolean;
}): readonly GoalCard[] {
  const needle = input.query.trim().toLowerCase();
  const labelNeedle = input.selectedLabel?.trim().toLowerCase() ?? null;

  return input.cards.filter((card) => {
    if (!input.showArchived && card.archived !== null) return false;
    if (labelNeedle && !card.labels.some((label) => label.trim().toLowerCase() === labelNeedle)) {
      return false;
    }
    if (!needle) return true;

    const haystack: string[] = [
      cardTitle(card),
      card.description,
      ...card.labels,
      card.wave ?? '',
      card.line ?? '',
    ];
    return haystack.some((text) => text.toLowerCase().includes(needle));
  });
}

/** Distinct sorted labels across the currently eligible cards (archived included only when shown). */
export function visibleBoardLabels(
  cards: readonly GoalCard[],
  showArchived: boolean
): readonly string[] {
  const seen = new Map<string, string>();
  for (const card of cards) {
    if (!showArchived && card.archived !== null) continue;
    for (const label of card.labels) {
      const trimmed = label.trim();
      if (!trimmed) continue;
      const key = trimmed.toLowerCase();
      if (!seen.has(key)) seen.set(key, trimmed);
    }
  }
  return [...seen.values()].sort((a, b) => a.localeCompare(b));
}
