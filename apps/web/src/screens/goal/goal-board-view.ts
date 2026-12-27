import type { GoalCard, GoalView } from '@openkit/protocol/retained';
import { cardTitle } from './goal-authority';

type GoalBoardCardStatus = NonNullable<GoalView['board']>['cardStates'][string];

/** Optional summary and decision projections that Core may supply on GoalView or loaded feed items. */
export interface LoadedGoalEntry {
  readonly kind: 'summary' | 'decision';
  readonly cardId: string | null;
  readonly line?: string | null;
  readonly scope?: 'card' | 'line' | 'goal';
  readonly body: string;
  readonly rationale?: string | null;
}

export interface GoalCardSearchContext {
  readonly summary: string | null;
  readonly decisions: readonly string[];
}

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

/** Extracts optional summary and decision text projected on GoalView (if present) plus loaded feed entries. */
export function collectCardSearchContext(
  view: GoalView,
  feedEntries: readonly LoadedGoalEntry[] = []
): ReadonlyMap<string, GoalCardSearchContext> {
  const summaries = new Map<string, string>();
  const decisionsByCard = new Map<string, string[]>();
  const goalWideDecisions: string[] = [];
  const lineDecisions = new Map<string, string[]>();

  const addDecision = (
    cardId: string | null,
    scope: string | undefined,
    line: string | null | undefined,
    text: string
  ) => {
    const trimmed = text.trim();
    if (!trimmed) return;
    if (cardId) {
      const list = decisionsByCard.get(cardId) ?? [];
      if (!list.includes(trimmed)) list.push(trimmed);
      decisionsByCard.set(cardId, list);
    } else if (scope === 'line' && line) {
      const key = line.toLowerCase();
      const list = lineDecisions.get(key) ?? [];
      if (!list.includes(trimmed)) list.push(trimmed);
      lineDecisions.set(key, list);
    } else if (scope === 'goal') {
      if (!goalWideDecisions.includes(trimmed)) goalWideDecisions.push(trimmed);
    }
  };

  // Optional Core board projections (forward-compatible with GoalView extensions).
  const extBoard = view.board as
    | (NonNullable<GoalView['board']> & {
        readonly cardStates?: Readonly<
          Record<
            string,
            GoalBoardCardStatus & {
              readonly latestSummary?: string | { readonly body?: string } | null;
              readonly decisions?: readonly {
                readonly body?: string;
                readonly rationale?: string | null;
              }[];
            }
          >
        >;
        readonly decisions?: readonly {
          readonly cardId?: string | null;
          readonly scope?: 'card' | 'line' | 'goal';
          readonly line?: string | null;
          readonly body?: string;
          readonly rationale?: string | null;
        }[];
      })
    | undefined;

  if (extBoard?.cardStates) {
    for (const [cardId, state] of Object.entries(extBoard.cardStates)) {
      const rawSummary = state.latestSummary;
      const summaryText =
        typeof rawSummary === 'string'
          ? rawSummary.trim()
          : rawSummary && typeof rawSummary === 'object' && typeof rawSummary.body === 'string'
            ? rawSummary.body.trim()
            : '';
      if (summaryText) summaries.set(cardId, summaryText);
      for (const decision of state.decisions ?? []) {
        const text = [decision.body, decision.rationale].filter(Boolean).join(' — ');
        if (text) addDecision(cardId, 'card', null, text);
      }
    }
  }
  for (const decision of extBoard?.decisions ?? []) {
    const text = [decision.body, decision.rationale].filter(Boolean).join(' — ');
    if (text) addDecision(decision.cardId ?? null, decision.scope, decision.line, text);
  }

  for (const entry of feedEntries) {
    if (entry.kind === 'summary' && entry.cardId && !summaries.has(entry.cardId)) {
      const trimmed = entry.body.trim();
      if (trimmed) summaries.set(entry.cardId, trimmed);
    } else if (entry.kind === 'decision') {
      const text = [entry.body, entry.rationale].filter(Boolean).join(' — ');
      addDecision(entry.cardId, entry.scope, entry.line, text);
    }
  }

  const cardById = new Map(view.cards.map((card) => [card.cardId, card]));
  const result = new Map<string, GoalCardSearchContext>();
  for (const card of view.cards) {
    const lineKey = card.line?.trim().toLowerCase();
    const decisions = [
      ...(decisionsByCard.get(card.cardId) ?? []),
      ...(lineKey ? (lineDecisions.get(lineKey) ?? []) : []),
      ...goalWideDecisions,
    ];
    // Also propagate card-scoped decisions of a direct card whose line matches? No: keep exact scope.
    if (card.parentCardId && cardById.has(card.parentCardId)) {
      // Parent card decisions stay on the parent card; each card matches its own decisions, line decisions, and Goal decisions.
    }
    result.set(card.cardId, {
      summary: summaries.get(card.cardId) ?? null,
      decisions,
    });
  }
  return result;
}

/** Filters loaded board cards by title, label, group, line, summary, and decision. */
export function filterBoardCards(input: {
  readonly cards: readonly GoalCard[];
  readonly query: string;
  readonly selectedLabel: string | null;
  readonly showArchived: boolean;
  readonly searchContext: ReadonlyMap<string, GoalCardSearchContext>;
}): readonly GoalCard[] {
  const needle = input.query.trim().toLowerCase();
  const labelNeedle = input.selectedLabel?.trim().toLowerCase() ?? null;

  return input.cards.filter((card) => {
    if (!input.showArchived && card.archived !== null) return false;
    if (labelNeedle && !card.labels.some((label) => label.trim().toLowerCase() === labelNeedle)) {
      return false;
    }
    if (!needle) return true;

    const context = input.searchContext.get(card.cardId);
    const haystack: string[] = [
      cardTitle(card),
      card.description,
      ...card.labels,
      card.line ?? '',
      card.wave ?? '',
      card.disposition,
      card.replacedBy.length > 0 ? 'replaced' : '',
      card.dispositionReason ?? '',
      context?.summary ?? '',
      ...(context?.decisions ?? []),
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
