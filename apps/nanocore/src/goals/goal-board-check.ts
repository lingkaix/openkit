import type { Item, Thread } from '@openkit/protocol';
import type {
  GoalCard as CardView,
  GoalBoardIssue,
  GoalClaimedScope,
  GoalDerivedCardStatusSchema,
} from '@openkit/protocol/retained';
import type { z } from 'zod';
import { artifactOriginThread } from '../history/artifact-version-records.js';
import { SELECT_GATE_COLUMNS } from '../history/gate-records.js';
import {
  listThreadTurnRows,
  readActiveTurnRow,
  readItemDigest,
  readThreadRow,
} from '../history/history-records.js';
import { mayUseThreadForDestination } from '../history/source-lineage-read.js';
import {
  StorageOperationRefusalError,
  type StorageReadTx,
} from '../storage/core-write-operation-table.js';
import type { GoalRow } from '../storage/lifecycle-bindings-agents.js';
import type { StoredGateRow } from '../storage/lifecycle-bindings-history.js';
import type { StorageCaller } from '../storage/storage-caller.js';
import {
  type GoalCard,
  type GoalTaskLink,
  isCardArchived,
  isCardClosed,
  readCards,
  readTaskLinks,
} from './goal-cards.js';
import { resolveCurrentGoalDelegation } from './goal-delegation.js';
import { artifactHeadInfo, verifyUpstreamInputInTx } from './goal-evidence.js';
import { goalResults, listGoalEntryItemsInTx } from './goal-results.js';
import { returnAllowance } from './goal-retained-v1.js';

export type DerivedCardStatus = z.output<typeof GoalDerivedCardStatusSchema>;

export interface ProjectedCardState {
  readonly status: DerivedCardStatus;
  readonly blockedReasons: readonly string[];
  readonly returnCount: number;
  readonly upstreamChanged: boolean;
}

export interface GoalBoardCheckResult {
  readonly cardStates: Readonly<Record<string, ProjectedCardState>>;
  readonly issues: readonly GoalBoardIssue[];
}

export interface CardRelationValidation {
  readonly missingDependencies: readonly string[];
  readonly dependencyCycleCardIds: readonly string[];
  readonly danglingDependents: readonly string[];
  readonly missingParents: readonly string[];
  readonly parentCycleCardIds: readonly string[];
  readonly danglingSubcards: readonly string[];
  readonly missingReplacements: readonly string[];
  readonly replacementCycleCardIds: readonly string[];
}

/** True when two exclusive scopes refer to the same Workspace resource with equal or nested paths. */
export function scopesOverlap(left: GoalClaimedScope, right: GoalClaimedScope): boolean {
  if (left.resourceId !== right.resourceId) return false;
  return (
    left.path === right.path ||
    left.path.startsWith(`${right.path}/`) ||
    right.path.startsWith(`${left.path}/`)
  );
}

/**
 * Verifies the live ancestry path `[cardId, parent, ..., root]` in the current card tree.
 * Returns null if the card is unknown, points to a missing parent, or encounters a cycle.
 */
export function verifiedCardPath(
  cardsById: ReadonlyMap<string, Pick<GoalCard, 'cardId' | 'parentCardId'>>,
  cardId: string
): readonly string[] | null {
  const path: string[] = [];
  const seen = new Set<string>();
  let current: string | null = cardId;
  while (current !== null) {
    if (seen.has(current)) return null;
    const card = cardsById.get(current);
    if (!card) return null;
    seen.add(current);
    path.push(current);
    current = card.parentCardId;
  }
  return path;
}

/** True when any active, non-closed descendant card lies under `cardId` in the parent tree. */
export function hasOpenDescendants(
  cards: readonly Pick<
    GoalCard,
    'cardId' | 'parentCardId' | 'archived' | 'disposition' | 'replacedBy'
  >[],
  cardId: string
): boolean {
  const byParent = new Map<string, (typeof cards)[number][]>();
  for (const card of cards) {
    if (card.parentCardId === null) continue;
    const list = byParent.get(card.parentCardId) ?? [];
    list.push(card);
    byParent.set(card.parentCardId, list);
  }
  const visited = new Set<string>([cardId]);
  const stack = [...(byParent.get(cardId) ?? [])];
  while (stack.length > 0) {
    const child = stack.pop()!;
    if (visited.has(child.cardId)) continue;
    visited.add(child.cardId);
    if (!isCardArchived(child) && !isCardClosed(child)) return true;
    for (const next of byParent.get(child.cardId) ?? []) stack.push(next);
  }
  return false;
}

function findGraphCycles(
  nodes: readonly string[],
  edgesOf: (id: string) => readonly string[]
): readonly string[] {
  const color = new Map<string, 0 | 1 | 2>();
  const cycleSet = new Set<string>();
  const visit = (id: string, stack: string[]) => {
    color.set(id, 1);
    for (const next of edgesOf(id)) {
      const state = color.get(next) ?? 0;
      if (state === 1) {
        const start = stack.indexOf(next);
        for (const member of start >= 0 ? stack.slice(start) : [id, next]) cycleSet.add(member);
      } else if (state === 0) {
        visit(next, [...stack, next]);
      }
    }
    color.set(id, 2);
  };
  for (const id of nodes) {
    if ((color.get(id) ?? 0) === 0) visit(id, [id]);
  }
  return [...cycleSet];
}

/**
 * Validates all three card relation graphs (`parentCardId` tree, `dependsOn` DAG, `replacedBy` DAG)
 * for non-dangling targets, acyclicity, and explicit rewiring whenever a card is cut or replaced.
 */
export function validateCardRelations(
  cards: readonly Pick<
    GoalCard,
    'cardId' | 'archived' | 'disposition' | 'parentCardId' | 'dependsOn' | 'replacedBy' | 'stopping'
  >[]
): CardRelationValidation {
  const byId = new Map(cards.map((card) => [card.cardId, card]));
  const ids = cards.map((card) => card.cardId);

  const missingDependencies: string[] = [];
  const danglingDependents: string[] = [];
  const missingParents: string[] = [];
  const danglingSubcards: string[] = [];
  const missingReplacements: string[] = [];

  for (const card of cards) {
    // Validate the graph that will remain when pending stops finish.
    const open = !isCardClosed(card) && !card.stopping;
    if (card.parentCardId !== null) {
      const parent = byId.get(card.parentCardId);
      // A proposal cannot supply the context of selected work until a person admits it.
      if (
        !parent ||
        card.parentCardId === card.cardId ||
        (open && card.disposition === 'selected' && parent.disposition === 'proposed')
      ) {
        missingParents.push(`${card.cardId}->${card.parentCardId}`);
      } else if (open && (isCardClosed(parent) || parent.stopping)) {
        danglingSubcards.push(card.cardId);
      }
    }
    for (const depId of card.dependsOn) {
      const dep = byId.get(depId);
      if (!dep || depId === card.cardId) {
        if (open) missingDependencies.push(`${card.cardId}->${depId}`);
      } else if (open && (isCardClosed(dep) || dep.stopping)) {
        danglingDependents.push(card.cardId);
      }
    }
    for (const repId of card.replacedBy) {
      if (repId === card.cardId || !byId.has(repId)) {
        missingReplacements.push(`${card.cardId}->${repId}`);
      }
    }
  }

  const dependencyCycleCardIds = findGraphCycles(ids, (id) => {
    const card = byId.get(id);
    if (!card || isCardClosed(card)) return [];
    return card.dependsOn.filter((dep) => byId.has(dep));
  });
  const parentCycleCardIds = findGraphCycles(ids, (id) => {
    const parentId = byId.get(id)?.parentCardId;
    return parentId && byId.has(parentId) ? [parentId] : [];
  });
  const replacementCycleCardIds = findGraphCycles(ids, (id) => {
    const card = byId.get(id);
    return card ? card.replacedBy.filter((rep) => byId.has(rep)) : [];
  });

  return {
    missingDependencies,
    dependencyCycleCardIds,
    danglingDependents: [...new Set(danglingDependents)],
    missingParents,
    parentCycleCardIds,
    danglingSubcards: [...new Set(danglingSubcards)],
    missingReplacements,
    replacementCycleCardIds,
  };
}

/** True when any card relation graph has a cycle, missing target, or unrewired cut/replaced reference. */
export function hasCardRelationViolation(result: CardRelationValidation): boolean {
  return (
    result.missingDependencies.length > 0 ||
    result.dependencyCycleCardIds.length > 0 ||
    result.danglingDependents.length > 0 ||
    result.missingParents.length > 0 ||
    result.parentCycleCardIds.length > 0 ||
    result.danglingSubcards.length > 0 ||
    result.missingReplacements.length > 0 ||
    result.replacementCycleCardIds.length > 0
  );
}

/**
 * Selects the latest applicable readable `summary` entry for one card ordered by durable
 * `(requirementRevision DESC, taskSequence DESC, nodeOrder DESC)`, never wall clocks or Turn index.
 */
export function latestCardSummaryInTx(
  tx: StorageReadTx,
  workspaceId: string,
  goalId: string,
  card: Pick<GoalCard, 'cardId' | 'revision' | 'requirementRevision'>,
  visibleThreadIds: readonly string[]
): {
  readonly item: Extract<Item, { type: 'status' }>;
  readonly entry: Extract<
    NonNullable<Extract<Item, { type: 'status' }>['goalEntry']>,
    { kind: 'summary' }
  >;
  readonly isStale: boolean;
} | null {
  const items = listGoalEntryItemsInTx(tx, workspaceId, goalId, visibleThreadIds);
  let best: {
    readonly item: Extract<Item, { type: 'status' }>;
    readonly entry: Extract<
      NonNullable<Extract<Item, { type: 'status' }>['goalEntry']>,
      { kind: 'summary' }
    >;
  } | null = null;
  for (const item of items) {
    const entry = item.goalEntry;
    if (!entry || entry.kind !== 'summary' || entry.cardId !== card.cardId) continue;
    if (entry.requirementRevision > card.requirementRevision) continue;
    if (!best) {
      best = { item, entry };
      continue;
    }
    const a = entry;
    const b = best.entry;
    if (
      a.requirementRevision > b.requirementRevision ||
      (a.requirementRevision === b.requirementRevision && a.taskSequence > b.taskSequence) ||
      (a.requirementRevision === b.requirementRevision &&
        a.taskSequence === b.taskSequence &&
        a.nodeOrder > b.nodeOrder)
    ) {
      best = { item, entry };
    }
  }
  if (!best) return null;
  return {
    ...best,
    isStale:
      best.entry.cardRevision < card.revision ||
      best.entry.requirementRevision < card.requirementRevision,
  };
}

/** Computes the next monotonic per-card `summary` nodeOrder and prior summary metadata inside tx. */
export function nextCardSummaryOrderInTx(
  tx: StorageReadTx,
  workspaceId: string,
  goalId: string,
  cardId: string,
  allThreadIds: readonly string[]
): {
  readonly nextNodeOrder: number;
  readonly latestSummaryItemId: string | null;
  readonly maxTaskSequence: number;
  readonly maxRequirementRevision: number;
} {
  const items = listGoalEntryItemsInTx(tx, workspaceId, goalId, allThreadIds);
  let maxOrder = 0;
  let maxTaskSequence = 0;
  let maxRequirementRevision = 0;
  let latestItemId: string | null = null;
  for (const item of items) {
    const entry = item.goalEntry;
    if (!entry || entry.kind !== 'summary' || entry.cardId !== cardId) continue;
    if (entry.nodeOrder > maxOrder) {
      maxOrder = entry.nodeOrder;
      latestItemId = item.id;
    }
    if (entry.taskSequence > maxTaskSequence) maxTaskSequence = entry.taskSequence;
    if (entry.requirementRevision > maxRequirementRevision) {
      maxRequirementRevision = entry.requirementRevision;
    }
  }
  return {
    nextNodeOrder: maxOrder + 1,
    latestSummaryItemId: latestItemId,
    maxTaskSequence,
    maxRequirementRevision,
  };
}

/**
 * Returns active (non-superseded) Goal `decision` entries visible in `visibleThreadIds`.
 * Notes are never included; superseded decisions are excluded via `replacesItemId`.
 */
export function activeGoalDecisionsInTx(
  tx: StorageReadTx,
  workspaceId: string,
  goalId: string,
  visibleThreadIds: readonly string[],
  filter?: { readonly cardId?: string; readonly line?: string | null }
): Extract<Item, { type: 'status' }>[] {
  const items = listGoalEntryItemsInTx(tx, workspaceId, goalId, visibleThreadIds);
  const replacedIds = new Set<string>();
  const decisions: Extract<Item, { type: 'status' }>[] = [];
  for (const item of items) {
    const entry = item.goalEntry;
    if (!entry || entry.kind !== 'decision') continue;
    if (entry.replacesItemId) replacedIds.add(entry.replacesItemId);
    decisions.push(item);
  }
  return decisions.filter((item) => {
    if (replacedIds.has(item.id)) return false;
    const entry = item.goalEntry;
    if (!entry || entry.kind !== 'decision') return false;
    if (!filter) return true;
    if (entry.scope === 'goal') return true;
    if (entry.scope === 'line') return filter.line !== undefined && entry.line === filter.line;
    return filter.cardId !== undefined && entry.cardId === filter.cardId;
  });
}

/**
 * Queries the board graph around one card: its current blockers, parent ancestry, descendants,
 * and transitive replacement chain (following `replacedBy` redirects).
 */
export function queryCardGraph(
  cards: readonly CardView[],
  cardId: string
): {
  readonly blockers: readonly string[];
  readonly ancestors: readonly string[];
  readonly descendants: readonly string[];
  readonly replacedChain: readonly string[];
} {
  const byId = new Map(cards.map((card) => [card.cardId, card]));
  const target = byId.get(cardId);
  if (!target) {
    return { blockers: [], ancestors: [], descendants: [], replacedChain: [] };
  }
  const blockers = target.dependsOn.filter((depId) => {
    const dep = byId.get(depId);
    return !dep || dep.acceptedDelivery === null;
  });
  const path = verifiedCardPath(byId, cardId);
  const ancestors = path ? path.slice(1) : [];
  const descendants: string[] = [];
  const seenDesc = new Set<string>([cardId]);
  const queue: string[] = [cardId];
  while (queue.length > 0) {
    const current = queue.shift()!;
    for (const card of cards) {
      if (card.parentCardId === current && !seenDesc.has(card.cardId)) {
        seenDesc.add(card.cardId);
        descendants.push(card.cardId);
        queue.push(card.cardId);
      }
    }
  }
  const replacedChain: string[] = [];
  const seenRep = new Set<string>([cardId]);
  const repQueue = [...target.replacedBy];
  while (repQueue.length > 0) {
    const nextId = repQueue.shift()!;
    if (seenRep.has(nextId)) continue;
    seenRep.add(nextId);
    replacedChain.push(nextId);
    const nextCard = byId.get(nextId);
    if (nextCard) {
      for (const deeper of nextCard.replacedBy) repQueue.push(deeper);
    }
  }
  return { blockers, ancestors, descendants, replacedChain };
}

/** Canonical full-board facts computed once per read, independent of caller visibility. */
export interface CanonicalGoalBoard {
  readonly row: GoalRow;
  readonly nowMs: number;
  readonly contentRoot: string | null;
  readonly cards: readonly GoalCard[];
  readonly cardsById: ReadonlyMap<string, GoalCard>;
  readonly allLinks: readonly GoalTaskLink[];
  readonly results: ReturnType<typeof goalResults>;
  readonly relations: CardRelationValidation;
  readonly delegation: ReturnType<typeof resolveCurrentGoalDelegation>;
  readonly activeLinkThreads: ReadonlySet<string>;
  readonly pendingUserInputsByThread: ReadonlyMap<string, readonly StoredGateRow[]>;
  readonly canonicalOpenSelectedIds: readonly string[];
  readonly canonicalHasNoNextStep: boolean;
}

/** Reader-projected board state plus withheld-detail markers derived from one canonical board. */
export interface ProjectedGoalBoard extends GoalBoardCheckResult {
  readonly visibleLinks: readonly GoalTaskLink[];
  readonly visibleThreadSet: ReadonlySet<string>;
  readonly withheldCardIds: ReadonlySet<string>;
  readonly goalDetailsWithheld: boolean;
}

/**
 * Computes canonical board state once against the full Goal board (all cards, all Task links,
 * and full-board attempts/deliveries/verdicts). Never drops hidden links before selecting the
 * latest attempt or validating dependency pins.
 */
export function computeCanonicalGoalBoard(
  tx: StorageReadTx,
  row: GoalRow,
  nowMs: number,
  contentRoot: string | null = null
): CanonicalGoalBoard {
  const { goal } = row;
  const { workspaceId, goalId } = goal;
  const owner = { kind: 'workspace' as const, workspaceId };
  const cards = readCards(tx, goalId);
  const cardsById = new Map(cards.map((card) => [card.cardId, card]));
  const allLinks = readTaskLinks(tx, goalId);
  const results = goalResults(tx, goal, cards, allLinks, undefined, contentRoot);
  const relations = validateCardRelations(cards);
  const delegation = resolveCurrentGoalDelegation(row, nowMs);

  const activeLinkThreads = new Set<string>();
  const pendingUserInputsByThread = new Map<string, readonly StoredGateRow[]>();
  for (const link of allLinks) {
    if (readActiveTurnRow(tx, owner, link.threadId) !== null) {
      activeLinkThreads.add(link.threadId);
    }
    const pending = tx.all<StoredGateRow>(
      `SELECT ${SELECT_GATE_COLUMNS} FROM pending_requests
       WHERE workspace_id = ? AND thread_id = ? AND state = 'pending' AND kind = 'user-input'`,
      workspaceId,
      link.threadId
    );
    if (pending.length > 0) pendingUserInputsByThread.set(link.threadId, pending);
  }

  const canonicalOpenSelectedIds: string[] = [];
  let canonicalAllOpenBlocked = true;
  for (const card of cards) {
    if (
      isCardArchived(card) ||
      isCardClosed(card) ||
      card.disposition !== 'selected' ||
      results.acceptedResult(card.cardId)
    ) {
      continue;
    }
    canonicalOpenSelectedIds.push(card.cardId);
    const cardLinks = allLinks.filter((link) => link.cardId === card.cardId);
    const hasActive = cardLinks.some((link) => activeLinkThreads.has(link.threadId));
    if (hasActive) {
      canonicalAllOpenBlocked = false;
      continue;
    }
    const hasPendingQuestion = cardLinks.some(
      (link) => (pendingUserInputsByThread.get(link.threadId)?.length ?? 0) > 0
    );
    const maxReturns = returnAllowance(goal, card.cardId).maxReturnsBeforeStop;
    const hitStagnation = maxReturns !== null && results.returnCount(card.cardId) >= maxReturns;
    const hasDepBlock = card.dependsOn.some((depId) => {
      const dep = cardsById.get(depId);
      return !dep || isCardClosed(dep) || !results.acceptedResult(depId);
    });
    const hasCycle = relations.dependencyCycleCardIds.includes(card.cardId);
    const hasFutureStart =
      card.startAt !== null &&
      (!Number.isFinite(Date.parse(card.startAt)) || Date.parse(card.startAt) > nowMs);
    const blocked =
      results.cannotReadResult(card) ||
      hasDepBlock ||
      hasCycle ||
      hasFutureStart ||
      hasPendingQuestion ||
      hitStagnation ||
      goal.paused !== null;
    if (!blocked) canonicalAllOpenBlocked = false;
  }

  return {
    row,
    nowMs,
    contentRoot,
    cards,
    cardsById,
    allLinks,
    results,
    relations,
    delegation,
    activeLinkThreads,
    pendingUserInputsByThread,
    canonicalOpenSelectedIds,
    canonicalHasNoNextStep: canonicalOpenSelectedIds.length > 0 && canonicalAllOpenBlocked,
  };
}

/**
 * Projects one canonical Goal board for `(caller, destination)` in a single place.
 * Establishes attempts and pin validity from `canonical` first, withholds inaccessible evidence
 * and derived change signals, marks `withheldCardIds` / `goalDetailsWithheld`, and never falls
 * back to an older visible acceptance.
 */
export function projectGoalBoard(
  tx: StorageReadTx,
  canonical: CanonicalGoalBoard,
  options: {
    readonly caller?: StorageCaller | undefined;
    readonly destination?: { output: Thread; isForEveryMember: boolean } | undefined;
    readonly visibleCardIds?: ReadonlySet<string> | undefined;
  } = {}
): ProjectedGoalBoard {
  const { caller, destination, visibleCardIds } = options;
  const {
    row,
    nowMs,
    contentRoot,
    cards,
    cardsById,
    allLinks,
    results,
    relations,
    delegation,
    activeLinkThreads,
    pendingUserInputsByThread,
  } = canonical;
  const { goal } = row;
  const { workspaceId } = goal;
  const owner = { kind: 'workspace' as const, workspaceId };

  const isCardVisible = (cardId: string): boolean => !visibleCardIds || visibleCardIds.has(cardId);

  const threadAccessCache = new Map<string, boolean>();
  const canReadThread = (threadId: string): boolean => {
    if (!caller) return true;
    const cached = threadAccessCache.get(threadId);
    if (cached !== undefined) return cached;
    const thread = readThreadRow(tx, owner, threadId)?.thread;
    const allowed = !!thread && mayUseThreadForDestination(thread, caller, destination ?? {});
    threadAccessCache.set(threadId, allowed);
    return allowed;
  };

  const withheldCardIds = new Set<string>();
  let goalDetailsWithheld = Boolean(visibleCardIds && visibleCardIds.size < cards.length);
  const markCardWithheld = (cardId: string) => {
    if (isCardVisible(cardId)) withheldCardIds.add(cardId);
    goalDetailsWithheld = true;
  };

  const visibleLinks = allLinks.filter(
    (link) => isCardVisible(link.cardId) && (!caller || canReadThread(link.threadId))
  );
  const visibleThreadSet = new Set(visibleLinks.map((link) => link.threadId));
  const hiddenLinks = allLinks.filter((link) => !visibleThreadSet.has(link.threadId));
  for (const link of hiddenLinks) {
    if (isCardVisible(link.cardId)) markCardWithheld(link.cardId);
    else goalDetailsWithheld = true;
  }

  const visibleActiveCount = visibleLinks.filter((link) =>
    activeLinkThreads.has(link.threadId)
  ).length;
  const hiddenActiveLinks = hiddenLinks.filter((link) => activeLinkThreads.has(link.threadId));
  const hiddenActiveCards = hiddenActiveLinks
    .map((link) => cardsById.get(link.cardId))
    .filter((item): item is GoalCard => item !== undefined);
  const totalActiveTaskCount = visibleActiveCount + hiddenActiveLinks.length;

  const isAcceptedVisible = (cardId: string): boolean => {
    if (!isCardVisible(cardId)) return false;
    const accepted = results.acceptedResult(cardId);
    if (!accepted) return false;
    if (!caller) return true;
    const verdict = results.verdicts.get(accepted.itemId);
    return canReadThread(accepted.threadId) && (!verdict || canReadThread(verdict.threadId));
  };

  // Recursive root-cause check: determines whether an unaccepted card's current state is
  // explainable solely from visible attempts/verdicts/board edits, without inferring hidden
  // upstream attempts across transitive `dependsOn` chains (e.g. A -> B -> C).
  const unacceptedObservableCache = new Map<string, boolean>();
  const canObserveDepChange = (
    card: GoalCard,
    attempt: NonNullable<ReturnType<typeof results.latest.get>>,
    visiting: ReadonlySet<string>
  ): boolean => {
    if (!caller) return true;
    const latestLink = results.latestLink(card.cardId);
    if (latestLink && !canReadThread(latestLink.threadId)) return false;
    // Public structural change to `dependsOn` (added or removed visible edge) is observable.
    for (const dep of attempt.dependencies) {
      if (isCardVisible(dep.cardId) && !card.dependsOn.includes(dep.cardId)) return true;
    }
    for (const depId of card.dependsOn) {
      if (!isCardVisible(depId)) continue;
      const pin = attempt.dependencies.find((dep) => dep.cardId === depId);
      if (!pin) return true;
      const pinItem = readItemDigest(tx, pin.deliveryItemId);
      if (!pinItem || !canReadThread(pinItem.threadId)) continue;
      const depAccepted = results.acceptedResult(depId);
      if (depAccepted) {
        if (
          (pin.deliveryItemId !== depAccepted.itemId || pin.digest !== depAccepted.digest) &&
          isAcceptedVisible(depId)
        ) {
          return true;
        }
      } else if (canObserveUnaccepted(depId, visiting)) {
        return true;
      }
    }
    return false;
  };
  const canObserveUnaccepted = (cardId: string, visiting: ReadonlySet<string>): boolean => {
    if (!caller) return true;
    if (!isCardVisible(cardId)) return false;
    const cached = unacceptedObservableCache.get(cardId);
    if (cached !== undefined) return cached;
    if (visiting.has(cardId)) return true;
    const card = cardsById.get(cardId);
    if (!card || isCardClosed(card) || isCardArchived(card)) {
      unacceptedObservableCache.set(cardId, true);
      return true;
    }
    const latestAttempt = results.latest.get(cardId);
    if (!latestAttempt) {
      unacceptedObservableCache.set(cardId, true);
      return true;
    }
    const latestLink = results.latestLink(cardId);
    if (latestLink && !canReadThread(latestLink.threadId)) {
      unacceptedObservableCache.set(cardId, false);
      return false;
    }
    if (latestAttempt.requirementRevision !== card.requirementRevision) {
      unacceptedObservableCache.set(cardId, true);
      return true;
    }
    const nextVisiting = new Set(visiting);
    nextVisiting.add(cardId);
    if (results.upstreamChanged(card, latestAttempt)) {
      const observable = canObserveDepChange(card, latestAttempt, nextVisiting);
      unacceptedObservableCache.set(cardId, observable);
      return observable;
    }
    const delivery = results.delivery(latestAttempt.turnId);
    if (!delivery) {
      unacceptedObservableCache.set(cardId, true);
      return true;
    }
    const verdict = results.verdicts.get(delivery.itemId);
    const observable = !verdict || canReadThread(verdict.threadId);
    unacceptedObservableCache.set(cardId, observable);
    return observable;
  };

  const issues: GoalBoardIssue[] = [];
  const pushIssueIfVisible = (issue: GoalBoardIssue) => {
    if (visibleCardIds && issue.cardIds.some((cardId) => !visibleCardIds.has(cardId))) return;
    issues.push(issue);
  };
  if (relations.missingDependencies.length > 0) {
    pushIssueIfVisible({
      code: 'dependency_missing',
      severity: 'error',
      cardIds: [...new Set(relations.missingDependencies.map((pair) => pair.split('->')[0]!))],
      message: `Cards reference missing dependencies: ${relations.missingDependencies.join(', ')}.`,
    });
  }
  if (relations.dependencyCycleCardIds.length > 0) {
    pushIssueIfVisible({
      code: 'dependency_cycle',
      severity: 'error',
      cardIds: [...relations.dependencyCycleCardIds],
      message: `Dependency cycle detected across cards: ${relations.dependencyCycleCardIds.join(', ')}.`,
    });
  }
  if (relations.danglingDependents.length > 0) {
    pushIssueIfVisible({
      code: 'dependency_cut_or_replaced',
      severity: 'error',
      cardIds: [...relations.danglingDependents],
      message: `Cards still depend on cut or replaced cards: ${relations.danglingDependents.join(', ')}.`,
    });
  }
  if (relations.missingParents.length > 0) {
    pushIssueIfVisible({
      code: 'parent_missing',
      severity: 'error',
      cardIds: [...new Set(relations.missingParents.map((pair) => pair.split('->')[0]!))],
      message: `Cards lack an admitted parent: ${relations.missingParents.join(', ')}.`,
    });
  }
  if (relations.parentCycleCardIds.length > 0) {
    pushIssueIfVisible({
      code: 'parent_cycle',
      severity: 'error',
      cardIds: [...relations.parentCycleCardIds],
      message: `Parent cycle detected across cards: ${relations.parentCycleCardIds.join(', ')}.`,
    });
  }
  if (relations.danglingSubcards.length > 0) {
    pushIssueIfVisible({
      code: 'parent_cut_or_replaced',
      severity: 'error',
      cardIds: [...relations.danglingSubcards],
      message: `Sub-cards still point to cut or replaced parents: ${relations.danglingSubcards.join(', ')}.`,
    });
  }
  if (relations.missingReplacements.length > 0) {
    pushIssueIfVisible({
      code: 'replacement_missing',
      severity: 'error',
      cardIds: [...new Set(relations.missingReplacements.map((pair) => pair.split('->')[0]!))],
      message: `Cards reference missing replacement targets: ${relations.missingReplacements.join(', ')}.`,
    });
  }
  if (relations.replacementCycleCardIds.length > 0) {
    pushIssueIfVisible({
      code: 'replacement_cycle',
      severity: 'error',
      cardIds: [...relations.replacementCycleCardIds],
      message: `Replacement cycle detected across cards: ${relations.replacementCycleCardIds.join(', ')}.`,
    });
  }

  if (!delegation && goal.disposition === null && !goal.stopping) {
    issues.push({
      code: 'delegation_missing_or_expired',
      severity: 'warning',
      cardIds: [],
      message:
        'This Goal has no active unexpired human delegation; new Worker dispatch is blocked.',
    });
  }

  const cardStates: Record<string, ProjectedCardState> = {};
  const activeScopedCards: GoalCard[] = [];

  for (const card of cards) {
    if (!isCardVisible(card.cardId)) continue;
    const links = visibleLinks.filter((link) => link.cardId === card.cardId);
    const activeLinks = links.filter((link) => activeLinkThreads.has(link.threadId));
    const pendingUserInputs = links.flatMap(
      (link) => pendingUserInputsByThread.get(link.threadId) ?? []
    );

    const canonicalReturnCount = results.returnCount(card.cardId);
    const returnCount = caller
      ? results
          .returnRecords(card.cardId)
          .filter(
            (record) =>
              canReadThread(record.deliveryThreadId) && canReadThread(record.verdictThreadId)
          ).length
      : canonicalReturnCount;

    const latestAttempt = results.latest.get(card.cardId);
    const latestLink = results.latestLink(card.cardId);
    const latestAttemptVisible = !latestLink || canReadThread(latestLink.threadId);

    // Establish dependency change against the canonical board first, then withhold derived change
    // signals whenever every invalidation root is outside reader audience. Never mark a downstream
    // card's own `detailsWithheld` for an upstream card's hidden attempt (Point 33).
    const canonicalDepChanged = results.upstreamChanged(card);
    let visibleDepChanged = false;
    if (canonicalDepChanged) {
      if (!caller) {
        visibleDepChanged = true;
      } else if (!latestAttempt || !latestAttemptVisible) {
        markCardWithheld(card.cardId);
      } else {
        visibleDepChanged = canObserveDepChange(card, latestAttempt, new Set([card.cardId]));
        if (!visibleDepChanged) goalDetailsWithheld = true;
      }
    }

    const hasNewerPinnedArtifact = card.upstreamInputs.some((pin) => {
      if (pin.kind !== 'artifact') return false;
      if (caller) {
        const verified = verifyUpstreamInputInTx(tx, workspaceId, pin, caller, {
          cardsById,
          contentRoot,
          ...(destination ? { destination } : {}),
        });
        if (!verified.readable || !verified.exists) return false;
      }
      const head = artifactHeadInfo(tx, pin.artifactId);
      if (!head) return false;
      if (caller) {
        if (head.threadId !== null && !canReadThread(head.threadId)) return false;
        const origin = artifactOriginThread(tx, pin.artifactId);
        if (origin !== null && !(typeof origin === 'string' && canReadThread(origin))) return false;
      }
      return head.latestVersion > pin.artifactVersion;
    });

    const upstreamChanged = visibleDepChanged || hasNewerPinnedArtifact;
    if (upstreamChanged && !isCardClosed(card) && !isCardArchived(card)) {
      issues.push({
        code: 'upstream_changed',
        severity: 'warning',
        cardIds: [card.cardId],
        message: `Upstream accepted results changed for card ${card.cardId}; review or refresh inputs.`,
      });
    }

    const blockedReasons: string[] = [];
    const canonicalCannotRead = results.cannotReadResult(card);
    if (canonicalCannotRead && latestAttemptVisible) {
      blockedReasons.push('delivery_unreadable');
      issues.push({
        code: 'delivery_unreadable',
        severity: 'error',
        cardIds: [card.cardId],
        message: `The delivery for card ${card.cardId} cannot be read.`,
      });
    }

    if (isAcceptedVisible(card.cardId)) {
      cardStates[card.cardId] = { status: 'done', blockedReasons, returnCount, upstreamChanged };
      continue;
    }
    if (results.acceptedResult(card.cardId) !== null) {
      markCardWithheld(card.cardId);
    }
    if (isCardArchived(card)) {
      blockedReasons.push('card_archived');
      cardStates[card.cardId] = { status: 'blocked', blockedReasons, returnCount, upstreamChanged };
      continue;
    }
    if (isCardClosed(card)) {
      blockedReasons.push(card.replacedBy.length > 0 ? 'card_replaced' : 'disposition:cut');
      cardStates[card.cardId] = { status: 'blocked', blockedReasons, returnCount, upstreamChanged };
      continue;
    }
    if (card.disposition !== 'selected') {
      blockedReasons.push(`disposition:${card.disposition}`);
      cardStates[card.cardId] = { status: 'blocked', blockedReasons, returnCount, upstreamChanged };
      continue;
    }

    if (card.dueAtRequired && !card.dueAt) {
      issues.push({
        code: 'missing_due_at',
        severity: 'warning',
        cardIds: [card.cardId],
        message: `Card ${card.cardId} requires a due time.`,
      });
    }
    if (card.dueAt !== null) {
      const dueMs = Date.parse(card.dueAt);
      if (!Number.isFinite(dueMs) || dueMs <= nowMs) {
        issues.push({
          code: 'overdue',
          severity: 'warning',
          cardIds: [card.cardId],
          message: `Card ${card.cardId} passed its due time (${card.dueAt}).`,
        });
      }
    }

    // Point 33 (Escape E-1): a card waiting on another visible card says so (`waiting_dependency`)
    // and never looks behind it for hidden Tasks or marks its own `detailsWithheld` from upstream.
    // Only when the dependency card itself is outside a narrowed reader's scope (DC-3) does the
    // card withhold the dependency's ID behind `waiting_restricted`.
    for (const depId of card.dependsOn) {
      const dep = cardsById.get(depId);
      if (!isCardVisible(depId)) {
        if (!dep || isCardClosed(dep) || !results.acceptedResult(depId)) {
          markCardWithheld(card.cardId);
          if (!blockedReasons.includes('waiting_restricted'))
            blockedReasons.push('waiting_restricted');
        }
        continue;
      }
      if (!dep) blockedReasons.push(`missing_dependency:${depId}`);
      else if (isCardClosed(dep)) blockedReasons.push(`closed_dependency:${depId}`);
      else if (!isAcceptedVisible(depId)) {
        blockedReasons.push(`waiting_dependency:${depId}`);
      }
    }
    if (relations.dependencyCycleCardIds.includes(card.cardId))
      blockedReasons.push('dependency_cycle');
    if (card.startAt !== null) {
      const startMs = Date.parse(card.startAt);
      if (!Number.isFinite(startMs) || startMs > nowMs) {
        blockedReasons.push(`scheduled_start:${card.startAt}`);
      }
    }
    if (pendingUserInputs.length > 0) {
      blockedReasons.push(`pending_question:${pendingUserInputs[0]!.request_id}`);
    }
    const maxReturns = returnAllowance(goal, card.cardId).maxReturnsBeforeStop;
    if (maxReturns !== null && returnCount >= maxReturns) {
      blockedReasons.push(`stagnation_limit:${returnCount}/${maxReturns}`);
      issues.push({
        code: 'stagnation_stopped',
        severity: 'error',
        cardIds: [card.cardId],
        message: `Card ${card.cardId} reached ${returnCount}/${maxReturns} formal returns and awaits human direction.`,
      });
    }
    if (goal.paused !== null) blockedReasons.push('goal_paused');

    if (caller) {
      const cardHiddenLinks = hiddenLinks.filter((link) => link.cardId === card.cardId);
      const hasHiddenActiveTask = hiddenActiveLinks.some((link) => link.cardId === card.cardId);
      const hasHiddenPendingQuestion = cardHiddenLinks.some(
        (link) => (pendingUserInputsByThread.get(link.threadId)?.length ?? 0) > 0
      );
      const hasHiddenLatestAttempt = latestLink !== undefined && !latestAttemptVisible;
      const hasHiddenDeliveryState =
        results.acceptedResult(card.cardId) !== null ||
        (canonicalCannotRead && !latestAttemptVisible) ||
        (maxReturns !== null && returnCount < maxReturns && canonicalReturnCount >= maxReturns);
      const hasUnreadableInput = card.upstreamInputs.some((pin) => {
        const verified = verifyUpstreamInputInTx(tx, workspaceId, pin, caller, {
          cardsById,
          contentRoot,
          ...(destination ? { destination } : {}),
        });
        return !verified.readable;
      });
      const blockedByHiddenScope = hiddenActiveCards.some(
        (activeCard) =>
          activeCard.cardId !== card.cardId &&
          card.claimedScopes.some((ls) =>
            activeCard.claimedScopes.some((rs) => scopesOverlap(ls, rs))
          )
      );
      const blockedByHiddenConcurrency =
        goal.settings.maxConcurrentTasks !== null &&
        totalActiveTaskCount >= goal.settings.maxConcurrentTasks &&
        visibleActiveCount < goal.settings.maxConcurrentTasks;
      if (
        hasHiddenActiveTask ||
        hasHiddenPendingQuestion ||
        hasHiddenLatestAttempt ||
        hasHiddenDeliveryState ||
        hasUnreadableInput ||
        blockedByHiddenScope ||
        blockedByHiddenConcurrency
      ) {
        markCardWithheld(card.cardId);
        if (!blockedReasons.includes('waiting_restricted')) {
          blockedReasons.push('waiting_restricted');
        }
      }
    }

    const hasActiveReviewer = activeLinks.some((link) => link.role === 'reviewer');
    const hasActiveWorker = activeLinks.some((link) => link.role !== 'reviewer');

    for (const link of links) {
      const thread = readThreadRow(tx, owner, link.threadId)?.thread;
      if (!thread) {
        issues.push({
          code: 'ownerless_running',
          severity: 'error',
          cardIds: [card.cardId],
          message: `Task link ${link.threadId} on card ${card.cardId} has no Thread.`,
        });
        continue;
      }
      const turns = listThreadTurnRows(tx, owner, link.threadId);
      const runningWithoutAgent = turns.some(
        (t) =>
          (t.state === 'Running' || t.state === 'Queued' || t.state === 'Waiting') &&
          !t.turn.agentId
      );
      if (runningWithoutAgent) {
        issues.push({
          code: 'ownerless_running',
          severity: 'error',
          cardIds: [card.cardId],
          message: `Card ${card.cardId} has an active Turn without an assigned agent.`,
        });
      }
    }

    let status: DerivedCardStatus;
    if (hasActiveReviewer) status = 'in_review';
    else if (hasActiveWorker) status = 'running';
    else if (blockedReasons.length > 0) status = 'blocked';
    else status = 'ready';

    if (status === 'running' || status === 'in_review') {
      activeScopedCards.push(card);
    }

    cardStates[card.cardId] = { status, blockedReasons, returnCount, upstreamChanged };
  }

  // Exclusive claimed scope overlap detection across visible active/in-review cards.
  for (let i = 0; i < activeScopedCards.length; i++) {
    const left = activeScopedCards[i]!;
    for (let j = i + 1; j < activeScopedCards.length; j++) {
      const right = activeScopedCards[j]!;
      const conflict = left.claimedScopes.some((ls) =>
        right.claimedScopes.some((rs) => scopesOverlap(ls, rs))
      );
      if (conflict) {
        issues.push({
          code: 'scope_overlap',
          severity: 'error',
          cardIds: [left.cardId, right.cardId],
          message: `Cards ${left.cardId} and ${right.cardId} hold overlapping claimed scopes while active.`,
        });
      }
    }
  }

  // Emit `no_next_step` only when the canonical board itself has no ready/active open selected
  // card and every such card is visible and has a visible blocking reason (never derived from hidden work).
  if (
    canonical.canonicalHasNoNextStep &&
    canonical.canonicalOpenSelectedIds.every((cardId) => {
      if (!isCardVisible(cardId)) return false;
      const state = cardStates[cardId];
      return (
        state?.status === 'blocked' &&
        state.blockedReasons.some((reason) => reason !== 'waiting_restricted')
      );
    })
  ) {
    issues.push({
      code: 'no_next_step',
      severity: 'warning',
      cardIds: [...canonical.canonicalOpenSelectedIds],
      message: 'Every selected open card is blocked; no ready work can start.',
    });
  }

  return {
    cardStates,
    issues,
    visibleLinks,
    visibleThreadSet,
    withheldCardIds,
    goalDetailsWithheld,
  };
}

/**
 * Enforces board invariants inside the `goal.task.dispatch` write transaction:
 * active lifecycle, selected disposition, acyclic satisfied dependencies, exclusive claimed scopes,
 * concurrency limit, stagnation stop limit, and card-level pause.
 */
export function assertDispatchAllowedByBoard(
  tx: StorageReadTx,
  row: GoalRow,
  card: GoalCard,
  nowMs: number,
  options: { readonly role: 'worker' | 'reviewer'; readonly contentRoot?: string }
): void {
  const { goal } = row;
  if (goal.paused !== null) {
    throw new StorageOperationRefusalError('goal_not_active', {
      owner: 'History',
      check: 'goal-paused',
      stage: 'execute',
    });
  }
  if (isCardClosed(card) || card.stopping) {
    throw new StorageOperationRefusalError('card_cancelled', {
      owner: 'History',
      check: 'goal-card-closed',
      stage: 'execute',
    });
  }
  if (isCardArchived(card) || card.disposition !== 'selected') {
    throw new StorageOperationRefusalError('goal_task_not_allowed', {
      owner: 'History',
      check: 'goal-card-not-selected',
      stage: 'execute',
    });
  }
  if (card.startAt !== null) {
    const startMs = Date.parse(card.startAt);
    if (!Number.isFinite(startMs) || startMs > nowMs) {
      throw new StorageOperationRefusalError('goal_task_not_allowed', {
        owner: 'History',
        check: 'goal-card-not-due',
        stage: 'execute',
      });
    }
  }

  const cards = readCards(tx, goal.goalId);
  const cardsById = new Map(cards.map((item) => [item.cardId, item]));
  const relations = validateCardRelations(cards);
  if (relations.dependencyCycleCardIds.includes(card.cardId)) {
    throw new StorageOperationRefusalError('goal_task_not_allowed', {
      owner: 'History',
      check: 'goal-dependency-cycle',
      stage: 'execute',
    });
  }
  const links = readTaskLinks(tx, goal.goalId);
  const results = goalResults(tx, goal, cards, links, links, options.contentRoot);
  if (results.cannotReadResult(card))
    throw new StorageOperationRefusalError('goal_evidence_unavailable');
  for (const depId of card.dependsOn) {
    if (!results.acceptedResult(depId)) {
      throw new StorageOperationRefusalError('goal_task_not_allowed', {
        owner: 'History',
        check: 'goal-dependency-unmet',
        stage: 'execute',
      });
    }
  }

  const owner = { kind: 'workspace' as const, workspaceId: goal.workspaceId };
  const activeCardIds = new Set<string>();
  let activeTaskCount = 0;
  for (const link of links) {
    if (readActiveTurnRow(tx, owner, link.threadId)) {
      activeTaskCount += 1;
      activeCardIds.add(link.cardId);
    }
  }

  if (
    options.role === 'worker' &&
    links.some(
      (link) =>
        link.cardId === card.cardId &&
        link.role === 'worker' &&
        readActiveTurnRow(tx, owner, link.threadId)
    )
  ) {
    throw new StorageOperationRefusalError('revision_conflict');
  }
  if (
    goal.settings.maxConcurrentTasks !== null &&
    activeTaskCount >= goal.settings.maxConcurrentTasks
  ) {
    throw new StorageOperationRefusalError('scheduler_queue_full', {
      owner: 'History',
      check: 'goal-max-concurrent-tasks',
      stage: 'execute',
    });
  }

  if (card.claimedScopes.length > 0) {
    for (const activeCardId of activeCardIds) {
      if (activeCardId === card.cardId) continue;
      const other = cardsById.get(activeCardId);
      if (
        other &&
        card.claimedScopes.some((ls) => other.claimedScopes.some((rs) => scopesOverlap(ls, rs)))
      ) {
        throw new StorageOperationRefusalError('revision_conflict', {
          owner: 'History',
          check: 'goal-scope-overlap',
          stage: 'execute',
        });
      }
    }
  }

  const maxReturns = returnAllowance(goal, card.cardId).maxReturnsBeforeStop;
  if (maxReturns !== null && options.role === 'worker') {
    const returns = results.returnCount(card.cardId);
    if (returns >= maxReturns) {
      throw new StorageOperationRefusalError('goal_task_not_allowed', {
        owner: 'History',
        check: 'goal-stagnation-stop',
        stage: 'execute',
      });
    }
  }
}
