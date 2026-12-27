import type { Item, Thread } from '@openkit/protocol';
import type {
  GoalCard as CardView,
  GoalBoardIssue,
  GoalClaimedScope,
  GoalDerivedCardStatusSchema,
} from '@openkit/protocol/retained';
import type { z } from 'zod';
import { SELECT_GATE_COLUMNS } from '../history/gate-records.js';
import {
  listThreadTurnRows,
  readActiveTurnRow,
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

/**
 * Shared board projection and health check used by both `goal.read`/`goal.check` and
 * `goal.task.dispatch` (inside the write transaction). Never discloses unreadable Threads.
 */
export function checkGoalBoard(
  tx: StorageReadTx,
  row: GoalRow,
  nowMs: number,
  caller?: StorageCaller,
  contentRoot: string | null = null,
  destination?: { output: Thread; isForEveryMember: boolean }
): GoalBoardCheckResult {
  const { goal } = row;
  const { workspaceId, goalId } = goal;
  const owner = { kind: 'workspace' as const, workspaceId };
  const cards = readCards(tx, goalId);
  const cardsById = new Map(cards.map((card) => [card.cardId, card]));
  const allLinks = readTaskLinks(tx, goalId);
  const visibleLinks = caller
    ? allLinks.filter((link) => {
        const thread = readThreadRow(tx, owner, link.threadId)?.thread;
        return !!thread && mayUseThreadForDestination(thread, caller, destination ?? {});
      })
    : allLinks;

  const visibleSet = new Set(visibleLinks.map((link) => link.threadId));
  const hiddenLinks = allLinks.filter((link) => !visibleSet.has(link.threadId));
  const results = goalResults(tx, goal, cards, allLinks, visibleLinks, contentRoot);
  const fullResults =
    caller && hiddenLinks.length > 0
      ? goalResults(tx, goal, cards, allLinks, allLinks, contentRoot)
      : results;
  const visibleActiveCount = visibleLinks.filter(
    (link) => readActiveTurnRow(tx, owner, link.threadId) !== null
  ).length;
  const hiddenActiveLinks = caller
    ? hiddenLinks.filter((link) => readActiveTurnRow(tx, owner, link.threadId) !== null)
    : [];
  const hiddenActiveCards = hiddenActiveLinks
    .map((link) => cardsById.get(link.cardId))
    .filter((item): item is GoalCard => item !== undefined);
  const totalActiveTaskCount = visibleActiveCount + hiddenActiveLinks.length;
  const issues: GoalBoardIssue[] = [];
  const relations = validateCardRelations(cards);
  if (relations.missingDependencies.length > 0) {
    issues.push({
      code: 'dependency_missing',
      severity: 'error',
      cardIds: [...new Set(relations.missingDependencies.map((pair) => pair.split('->')[0]!))],
      message: `Cards reference missing dependencies: ${relations.missingDependencies.join(', ')}.`,
    });
  }
  if (relations.dependencyCycleCardIds.length > 0) {
    issues.push({
      code: 'dependency_cycle',
      severity: 'error',
      cardIds: [...relations.dependencyCycleCardIds],
      message: `Dependency cycle detected across cards: ${relations.dependencyCycleCardIds.join(', ')}.`,
    });
  }
  if (relations.danglingDependents.length > 0) {
    issues.push({
      code: 'dependency_cut_or_replaced',
      severity: 'error',
      cardIds: [...relations.danglingDependents],
      message: `Cards still depend on cut or replaced cards: ${relations.danglingDependents.join(', ')}.`,
    });
  }
  if (relations.missingParents.length > 0) {
    issues.push({
      code: 'parent_missing',
      severity: 'error',
      cardIds: [...new Set(relations.missingParents.map((pair) => pair.split('->')[0]!))],
      message: `Cards lack an admitted parent: ${relations.missingParents.join(', ')}.`,
    });
  }
  if (relations.parentCycleCardIds.length > 0) {
    issues.push({
      code: 'parent_cycle',
      severity: 'error',
      cardIds: [...relations.parentCycleCardIds],
      message: `Parent cycle detected across cards: ${relations.parentCycleCardIds.join(', ')}.`,
    });
  }
  if (relations.danglingSubcards.length > 0) {
    issues.push({
      code: 'parent_cut_or_replaced',
      severity: 'error',
      cardIds: [...relations.danglingSubcards],
      message: `Sub-cards still point to cut or replaced parents: ${relations.danglingSubcards.join(', ')}.`,
    });
  }
  if (relations.missingReplacements.length > 0) {
    issues.push({
      code: 'replacement_missing',
      severity: 'error',
      cardIds: [...new Set(relations.missingReplacements.map((pair) => pair.split('->')[0]!))],
      message: `Cards reference missing replacement targets: ${relations.missingReplacements.join(', ')}.`,
    });
  }
  if (relations.replacementCycleCardIds.length > 0) {
    issues.push({
      code: 'replacement_cycle',
      severity: 'error',
      cardIds: [...relations.replacementCycleCardIds],
      message: `Replacement cycle detected across cards: ${relations.replacementCycleCardIds.join(', ')}.`,
    });
  }

  const delegation = resolveCurrentGoalDelegation(row, nowMs);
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
    const links = visibleLinks.filter((link) => link.cardId === card.cardId);
    const taskThreadIds = links.map((link) => link.threadId);
    const activeLinks = links.filter(
      (link) => readActiveTurnRow(tx, owner, link.threadId) !== null
    );
    const pendingUserInputs = taskThreadIds.flatMap((tid) =>
      tx.all<StoredGateRow>(
        `SELECT ${SELECT_GATE_COLUMNS} FROM pending_requests
         WHERE workspace_id = ? AND thread_id = ? AND state = 'pending' AND kind = 'user-input'`,
        workspaceId,
        tid
      )
    );
    const returnCount = results.returnCount(card.cardId);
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
      if (caller && head.threadId !== null) {
        const headThread = readThreadRow(tx, owner, head.threadId)?.thread;
        if (!headThread || !mayUseThreadForDestination(headThread, caller, destination ?? {}))
          return false;
      }
      return head.latestVersion > pin.artifactVersion;
    });
    const upstreamChanged = results.upstreamChanged(card) || hasNewerPinnedArtifact;
    if (upstreamChanged && !isCardClosed(card) && !isCardArchived(card)) {
      issues.push({
        code: 'upstream_changed',
        severity: 'warning',
        cardIds: [card.cardId],
        message: `Upstream accepted results changed for card ${card.cardId}; review or refresh inputs.`,
      });
    }

    const blockedReasons: string[] = [];
    if (results.cannotReadResult(card)) {
      blockedReasons.push('delivery_unreadable');
      issues.push({
        code: 'delivery_unreadable',
        severity: 'error',
        cardIds: [card.cardId],
        message: `The delivery for card ${card.cardId} cannot be read.`,
      });
    }
    if (results.acceptedResult(card.cardId)) {
      cardStates[card.cardId] = { status: 'done', blockedReasons, returnCount, upstreamChanged };
      continue;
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

    for (const depId of card.dependsOn) {
      const dep = cardsById.get(depId);
      if (!dep) blockedReasons.push(`missing_dependency:${depId}`);
      else if (isCardClosed(dep)) blockedReasons.push(`closed_dependency:${depId}`);
      else if (!results.acceptedResult(depId)) {
        if (caller && fullResults.acceptedResult(depId)) {
          if (!blockedReasons.includes('waiting_restricted'))
            blockedReasons.push('waiting_restricted');
        } else {
          blockedReasons.push(`waiting_dependency:${depId}`);
        }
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
        (link) =>
          tx.get(
            `SELECT 1 FROM pending_requests
             WHERE workspace_id = ? AND thread_id = ? AND state = 'pending' AND kind = 'user-input' LIMIT 1`,
            workspaceId,
            link.threadId
          ) !== undefined
      );
      const hasHiddenDeliveryState =
        fullResults.acceptedResult(card.cardId) !== null ||
        (!results.cannotReadResult(card) && fullResults.cannotReadResult(card)) ||
        (maxReturns !== null &&
          returnCount < maxReturns &&
          fullResults.returnCount(card.cardId) >= maxReturns);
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
        (hasHiddenActiveTask ||
          hasHiddenPendingQuestion ||
          hasHiddenDeliveryState ||
          hasUnreadableInput ||
          blockedByHiddenScope ||
          blockedByHiddenConcurrency) &&
        !blockedReasons.includes('waiting_restricted')
      ) {
        blockedReasons.push('waiting_restricted');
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

  // Exclusive claimed scope overlap detection across active/in-review cards.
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

  const openSelected = cards.filter(
    (card) =>
      !isCardArchived(card) &&
      card.disposition === 'selected' &&
      !results.acceptedResult(card.cardId)
  );
  if (
    openSelected.length > 0 &&
    openSelected.every((card) => cardStates[card.cardId]?.status === 'blocked')
  ) {
    issues.push({
      code: 'no_next_step',
      severity: 'warning',
      cardIds: openSelected.map((card) => card.cardId),
      message: 'Every selected open card is blocked; no ready work can start.',
    });
  }

  return { cardStates, issues };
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
