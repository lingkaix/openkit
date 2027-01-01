import type { Item } from '@openkit/protocol';
import type {
  GoalCard as CardView,
  GoalBoardIssue,
  GoalClaimedScope,
  GoalDerivedCardStatusSchema,
  GoalUpstreamInput,
} from '@openkit/protocol/retained';
import type { z } from 'zod';
import { artifactOriginThread } from '../history/artifact-version-records.js';
import { SELECT_GATE_COLUMNS } from '../history/gate-records.js';
import type { HistoryReader } from '../history/history-events.js';
import { listThreadTurnRows, readThreadRow } from '../history/history-records.js';
import {
  StorageOperationRefusalError,
  type StorageReadTx,
} from '../storage/core-write-operation-table.js';
import type { GoalRow } from '../storage/lifecycle-bindings-agents.js';
import type { StoredGateRow } from '../storage/lifecycle-bindings-history.js';
import { isTaskEnded, readTask } from '../storage/lifecycle-bindings-tasks.js';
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
import { artifactHeadInfo } from './goal-evidence.js';
import { goalResults, listGoalEntryItemsInTx } from './goal-results.js';
import { returnAllowance } from './goal-retained-v1.js';
import {
  readTaskWorkState,
  taskHasLiveWork,
  taskKey,
  tryReadTaskForGoalView,
} from './goal-task-state.js';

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

/** Uniform board check result derived once for every reader of a Goal (`A-WRK-37`). */
export interface ProjectedGoalBoard extends GoalBoardCheckResult {
  readonly visibleLinks: readonly GoalTaskLink[];
}

/**
 * Computes card states and board issues in one pass against the full Goal board (`A-WRK-37`).
 * Uses uniform Workspace availability predicates; `visibleCardIds` narrows only leaf Worker
 * Task context (`A-POL-91`).
 */
export function checkGoalBoardInTx(
  tx: StorageReadTx,
  row: GoalRow,
  nowMs: number,
  options: {
    readonly cards: readonly GoalCard[];
    readonly cardsById: ReadonlyMap<string, GoalCard>;
    readonly allLinks: readonly GoalTaskLink[];
    readonly results: ReturnType<typeof goalResults>;
    readonly visibleCardIds?: ReadonlySet<string> | undefined;
    readonly isThreadAvailable: (threadId: string) => boolean;
    readonly isAcceptedAvailable: (cardId: string) => boolean;
    readonly isInputAvailable: (pin: GoalUpstreamInput) => boolean;
    readonly isKnowledgePageAvailable: (pageRef: string) => boolean;
    readonly execution?:
      | Pick<HistoryReader, 'coreTx' | 'nanohostTx' | 'nanohostUnavailable' | 'dataRoot' | 'now'>
      | undefined;
  }
): ProjectedGoalBoard {
  const {
    cards,
    cardsById,
    allLinks,
    results,
    visibleCardIds,
    isThreadAvailable,
    isAcceptedAvailable,
    isInputAvailable,
    isKnowledgePageAvailable,
    execution,
  } = options;
  const { goal } = row;
  const { workspaceId } = goal;
  const owner = { kind: 'workspace' as const, workspaceId };
  const barrierReader: HistoryReader = { tx, ...execution, owner, contentRoot: null };
  const relations = validateCardRelations(cards);
  const delegation = resolveCurrentGoalDelegation(row, nowMs);
  const isCardVisible = (cardId: string): boolean => !visibleCardIds || visibleCardIds.has(cardId);

  const visibleLinks = allLinks.filter(
    (link) => isCardVisible(link.cardId) && isThreadAvailable(link.threadId)
  );
  const activeLinkThreads = new Set<string>();
  const unknownLinkThreads = new Set<string>();
  const pendingUserInputsByThread = new Map<string, readonly StoredGateRow[]>();
  for (const link of visibleLinks) {
    const taskRead = tryReadTaskForGoalView(tx, workspaceId, link.threadId);
    if (!taskRead.ok) {
      unknownLinkThreads.add(link.threadId);
    } else if (!isTaskEnded(taskRead.task)) {
      const work = readTaskWorkState(barrierReader, taskRead.task, {
        onProofUnavailable: 'unknown',
      });
      if (work.unknown) unknownLinkThreads.add(link.threadId);
      else if (work.hasLiveWork) activeLinkThreads.add(link.threadId);
    }
    const pending = tx.all<StoredGateRow>(
      `SELECT ${SELECT_GATE_COLUMNS} FROM pending_requests
       WHERE workspace_id = ? AND thread_id = ? AND state = 'pending' AND kind = 'user-input'`,
      workspaceId,
      link.threadId
    );
    if (pending.length > 0) pendingUserInputsByThread.set(link.threadId, pending);
  }

  const issues: GoalBoardIssue[] = [];
  const relationIssues: readonly (readonly [
    GoalBoardIssue['code'],
    readonly string[],
    boolean,
    string,
  ])[] = [
    [
      'dependency_missing',
      relations.missingDependencies,
      true,
      'Cards reference missing dependencies',
    ],
    [
      'dependency_cycle',
      relations.dependencyCycleCardIds,
      false,
      'Dependency cycle detected across cards',
    ],
    [
      'dependency_cut_or_replaced',
      relations.danglingDependents,
      false,
      'Cards still depend on cut or replaced cards',
    ],
    ['parent_missing', relations.missingParents, true, 'Cards lack an admitted parent'],
    ['parent_cycle', relations.parentCycleCardIds, false, 'Parent cycle detected across cards'],
    [
      'parent_cut_or_replaced',
      relations.danglingSubcards,
      false,
      'Sub-cards still point to cut or replaced parents',
    ],
    [
      'replacement_missing',
      relations.missingReplacements,
      true,
      'Cards reference missing replacement targets',
    ],
    [
      'replacement_cycle',
      relations.replacementCycleCardIds,
      false,
      'Replacement cycle detected across cards',
    ],
  ];
  for (const [code, entries, isPair, prefix] of relationIssues) {
    if (entries.length === 0) continue;
    const cardIds = isPair
      ? [...new Set(entries.map((pair) => pair.split('->')[0]!))]
      : [...entries];
    if (visibleCardIds && cardIds.some((cardId) => !visibleCardIds.has(cardId))) continue;
    issues.push({ code, severity: 'error', cardIds, message: `${prefix}: ${entries.join(', ')}.` });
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
  const openSelectedIds: string[] = [];
  let hasHiddenOpenSelected = false;

  for (const card of cards) {
    const isOpenSelected =
      !isCardArchived(card) &&
      !isCardClosed(card) &&
      card.disposition === 'selected' &&
      !results.acceptedResult(card.cardId);
    if (!isCardVisible(card.cardId)) {
      if (isOpenSelected) hasHiddenOpenSelected = true;
      continue;
    }
    if (isOpenSelected) openSelectedIds.push(card.cardId);

    const links = visibleLinks.filter((link) => link.cardId === card.cardId);
    const activeLinks = links.filter((link) => activeLinkThreads.has(link.threadId));
    const pendingUserInputs = links.flatMap(
      (link) => pendingUserInputsByThread.get(link.threadId) ?? []
    );
    const returnCount = results
      .returnRecords(card.cardId)
      .filter(
        (record) =>
          isThreadAvailable(record.deliveryThreadId) && isThreadAvailable(record.verdictThreadId)
      ).length;

    const latestLink = results.latestLink(card.cardId);
    const latestAttemptAvailable = !latestLink || isThreadAvailable(latestLink.threadId);
    let hasUnavailableInput = false;
    let hasNewerPinnedArtifact = false;
    for (const pin of card.upstreamInputs) {
      if (!isInputAvailable(pin)) {
        hasUnavailableInput = true;
        continue;
      }
      if (pin.kind === 'artifact' && !hasNewerPinnedArtifact) {
        const head = artifactHeadInfo(tx, pin.artifactId);
        const origin = head ? artifactOriginThread(tx, pin.artifactId) : null;
        if (
          head &&
          (head.threadId === null || isThreadAvailable(head.threadId)) &&
          (typeof origin !== 'string' || isThreadAvailable(origin)) &&
          head.latestVersion > pin.artifactVersion
        ) {
          hasNewerPinnedArtifact = true;
        }
      }
    }

    const upstreamChanged =
      (latestAttemptAvailable && results.upstreamChanged(card)) || hasNewerPinnedArtifact;
    if (upstreamChanged && !isCardClosed(card) && !isCardArchived(card)) {
      issues.push({
        code: 'upstream_changed',
        severity: 'warning',
        cardIds: [card.cardId],
        message: `Upstream accepted results changed for card ${card.cardId}; review or refresh inputs.`,
      });
    }

    const blockedReasons: string[] = [];
    if (results.cannotReadResult(card) && latestAttemptAvailable) {
      blockedReasons.push('delivery_unreadable');
      issues.push({
        code: 'delivery_unreadable',
        severity: 'error',
        cardIds: [card.cardId],
        message: `The delivery for card ${card.cardId} cannot be read.`,
      });
    }
    const hasUnknownWork = links.some((link) => unknownLinkThreads.has(link.threadId));
    if (hasUnknownWork) blockedReasons.push('work_state_unknown');

    if (isAcceptedAvailable(card.cardId)) {
      cardStates[card.cardId] = { status: 'done', blockedReasons, returnCount, upstreamChanged };
      continue;
    }
    if (isCardArchived(card) || isCardClosed(card) || card.disposition !== 'selected') {
      blockedReasons.push(
        isCardArchived(card)
          ? 'card_archived'
          : isCardClosed(card)
            ? card.replacedBy.length > 0
              ? 'card_replaced'
              : 'disposition:cut'
            : `disposition:${card.disposition}`
      );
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
    if (
      card.dueAt !== null &&
      (!Number.isFinite(Date.parse(card.dueAt)) || Date.parse(card.dueAt) <= nowMs)
    ) {
      issues.push({
        code: 'overdue',
        severity: 'warning',
        cardIds: [card.cardId],
        message: `Card ${card.cardId} passed its due time (${card.dueAt}).`,
      });
    }

    for (const depId of card.dependsOn) {
      if (!isCardVisible(depId)) continue;
      const dep = cardsById.get(depId);
      if (!dep) blockedReasons.push(`missing_dependency:${depId}`);
      else if (isCardClosed(dep)) blockedReasons.push(`closed_dependency:${depId}`);
      else if (!isAcceptedAvailable(depId)) blockedReasons.push(`waiting_dependency:${depId}`);
    }
    if (relations.dependencyCycleCardIds.includes(card.cardId)) {
      blockedReasons.push('dependency_cycle');
    }
    if (
      card.startAt !== null &&
      (!Number.isFinite(Date.parse(card.startAt)) || Date.parse(card.startAt) > nowMs)
    ) {
      blockedReasons.push(`scheduled_start:${card.startAt}`);
    }
    if (pendingUserInputs.length > 0) {
      blockedReasons.push(`pending_question:${pendingUserInputs[0]!.request_id}`);
    }
    if (
      hasUnavailableInput ||
      card.designatedKnowledgePages.some((pageRef) => !isKnowledgePageAvailable(pageRef))
    ) {
      blockedReasons.push('attachment_unavailable');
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
    if (goal.stopping) blockedReasons.push('goal_stopping');
    else if (goal.disposition !== null) blockedReasons.push('goal_closed');

    for (const link of links) {
      if (!readThreadRow(tx, owner, link.threadId)?.thread) {
        issues.push({
          code: 'ownerless_running',
          severity: 'error',
          cardIds: [card.cardId],
          message: `Task link ${link.threadId} on card ${card.cardId} has no Thread.`,
        });
        continue;
      }
      if (
        listThreadTurnRows(tx, owner, link.threadId).some(
          (t) =>
            (t.state === 'Running' || t.state === 'Queued' || t.state === 'Waiting') &&
            !t.turn.agentId
        )
      ) {
        issues.push({
          code: 'ownerless_running',
          severity: 'error',
          cardIds: [card.cardId],
          message: `Card ${card.cardId} has an active Turn without an assigned agent.`,
        });
      }
    }

    const status: DerivedCardStatus = hasUnknownWork
      ? 'blocked'
      : activeLinks.some((link) => link.role === 'reviewer')
        ? 'in_review'
        : activeLinks.length > 0
          ? 'running'
          : blockedReasons.length > 0
            ? 'blocked'
            : 'ready';
    if (status === 'running' || status === 'in_review') activeScopedCards.push(card);
    cardStates[card.cardId] = { status, blockedReasons, returnCount, upstreamChanged };
  }

  for (let i = 0; i < activeScopedCards.length; i++) {
    const left = activeScopedCards[i]!;
    for (let j = i + 1; j < activeScopedCards.length; j++) {
      const right = activeScopedCards[j]!;
      if (
        left.claimedScopes.some((ls) => right.claimedScopes.some((rs) => scopesOverlap(ls, rs)))
      ) {
        issues.push({
          code: 'scope_overlap',
          severity: 'error',
          cardIds: [left.cardId, right.cardId],
          message: `Cards ${left.cardId} and ${right.cardId} hold overlapping claimed scopes while active.`,
        });
      }
    }
  }

  if (
    goal.disposition === null &&
    !goal.stopping &&
    !hasHiddenOpenSelected &&
    openSelectedIds.length > 0 &&
    openSelectedIds.every(
      (cardId) =>
        cardStates[cardId]?.status === 'blocked' && cardStates[cardId]!.blockedReasons.length > 0
    )
  ) {
    issues.push({
      code: 'no_next_step',
      severity: 'warning',
      cardIds: openSelectedIds,
      message: 'Every selected open card is blocked; no ready work can start.',
    });
  }

  return { cardStates, issues, visibleLinks };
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
  options: {
    readonly role: 'worker' | 'reviewer';
    readonly contentRoot?: string;
    readonly caller?: StorageCaller | undefined;
    readonly coreTx?: StorageReadTx | undefined;
    readonly nanohostTx?: StorageReadTx | undefined;
    readonly nanohostUnavailable?: boolean | undefined;
    readonly dataRoot?: string | undefined;
    readonly now?: string | undefined;
  }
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
  const owner = { kind: 'workspace' as const, workspaceId: goal.workspaceId };
  const goalThread = options.caller ? readThreadRow(tx, owner, goal.threadId)?.thread : undefined;
  const links = readTaskLinks(tx, goal.goalId);
  const results = goalResults(
    tx,
    goal,
    cards,
    links,
    links,
    options.contentRoot,
    options.caller && goalThread ? { goalThread, caller: options.caller } : undefined
  );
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

  const barrierReader: HistoryReader = {
    tx,
    coreTx: options.coreTx,
    nanohostTx: options.nanohostTx,
    nanohostUnavailable: options.nanohostUnavailable,
    dataRoot: options.dataRoot,
    now: options.now,
    owner,
    contentRoot: options.contentRoot ?? null,
  };
  const activeCardIds = new Set<string>();
  let activeTaskCount = 0;
  for (const link of links) {
    const task = readTask(tx, taskKey(goal.workspaceId, link.threadId));
    if (!task || isTaskEnded(task) || !taskHasLiveWork(barrierReader, task)) continue;
    activeTaskCount += 1;
    activeCardIds.add(link.cardId);
    if (options.role === 'worker' && link.cardId === card.cardId && link.role === 'worker') {
      throw new StorageOperationRefusalError('revision_conflict');
    }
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
