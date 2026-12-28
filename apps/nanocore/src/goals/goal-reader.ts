import {
  GoalEntryPayloadSchema,
  PolicyResourceV1Schema,
  responsibleUserIdForActor,
  type Thread,
  ThreadIdSchema,
  TurnIdSchema,
  WorkspaceIdSchema,
} from '@openkit/protocol';
import {
  GoalBoardChangeProposalSchema,
  GoalCompletionCandidateSchema,
  type GoalRecord,
  type GoalUpstreamInput,
  type GoalView,
  GoalViewSchema,
} from '@openkit/protocol/retained';
import { z } from 'zod';
import { findCapabilityCallByIdInTx } from '../capability/gateway-storage.js';
import { artifactOriginThread } from '../history/artifact-version-records.js';
import { SELECT_GATE_COLUMNS, selectGateRow } from '../history/gate-records.js';
import {
  listTurnRows,
  readItemDigest,
  readThreadRow,
  readTurnRow,
} from '../history/history-records.js';
import { mayUseThreadForDestination } from '../history/source-lineage-read.js';
import {
  defineOwnerStorageOperations,
  StorageOperationRefusalError,
  type StorageReadContext,
  type StorageReadTx,
} from '../storage/core-write-operation-table.js';
import { type GoalRow, readGoal } from '../storage/lifecycle-bindings-agents.js';
import type { StoredGateRow } from '../storage/lifecycle-bindings-history.js';
import {
  authorizeWorkspaceCaller,
  mayReadThreadRecord,
  parseStorageCaller,
  type StorageCaller,
} from '../storage/storage-caller.js';
import { readAgentDeliveriesInTx } from '../turns/agent-delivery-operations.js';
import {
  activeGoalDecisionsInTx,
  computeCanonicalGoalBoard,
  latestCardSummaryInTx,
  projectGoalBoard,
  verifiedCardPath,
} from './goal-board-check.js';
import {
  type GoalTaskLink,
  mentionOccurrenceId,
  readCards,
  readGoalConversationThreadIds,
  readTaskLink,
  readTaskLinks,
  tryReadCard,
} from './goal-cards.js';
import {
  BOARD_CHANGE_APPROVAL,
  COMPLETION_ACCEPTANCE,
  goalIntentOf,
  requireApprovableGoalRequest,
} from './goal-decisions.js';
import { artifactHeadInfo, goalContentRoot, verifyUpstreamInputInTx } from './goal-evidence.js';
import { goalResults } from './goal-results.js';
import { returnAllowance } from './goal-retained-v1.js';

export interface GoalAddress {
  readonly workspaceId: string;
  readonly threadId: string;
  readonly goalId?: string | undefined;
}

/** Task-scoped narrowing for leaf Worker Goal reads (`A-POL-91`). */
export interface WorkerTaskReadScope {
  readonly cardId: string;
  readonly threadId: string;
}

/** Explicit reader context required on every outward Goal read or projection. */
export interface GoalReadContext {
  readonly caller: StorageCaller;
  /**
   * Receiving Thread for audience-transfer checks (`mayUseThreadForDestination`).
   * Required (non-null) whenever `toModel` is true; `null` only for direct human reads.
   */
  readonly outputThreadId: string | null;
  readonly toModel: boolean;
  readonly workerTaskScope?: WorkerTaskReadScope | null | undefined;
  readonly signal?: AbortSignal | undefined;
}

export type GoalTaskContextPin =
  | {
      readonly kind: 'artifact';
      readonly artifactId: string;
      readonly artifactVersion: number;
      readonly digest: string;
      readonly sourceCardId: string | null;
      readonly sourceDeliveryItemId: string | null;
      readonly readable: true;
      readonly exists: true;
      readonly digestMatches: true;
    }
  | {
      readonly kind: 'item';
      readonly threadId: string;
      readonly turnId: string;
      readonly itemId: string;
      readonly digest: string;
      readonly readable: true;
      readonly exists: true;
      readonly digestMatches: true;
      readonly text: string;
      readonly turn: ReturnType<typeof verifyUpstreamInputInTx>['turn'];
    }
  | {
      readonly kind: 'unavailable';
      readonly sourceKind: 'artifact' | 'item';
      readonly readable: false;
      readonly exists: boolean;
      readonly digestMatches: boolean;
    };

/** Layered Goal context projected for a Worker Thread through the single Goal reader. */
export interface GoalTaskContextView {
  readonly goalId: string;
  readonly goalThreadId: string;
  readonly intent: string;
  readonly intentRevision: number;
  readonly card: {
    readonly cardId: string;
    readonly description: string;
    readonly acceptanceCriteria: readonly string[];
    readonly disposition: string;
    readonly line: string | null;
    readonly wave: string | null;
    readonly labels: readonly string[];
    readonly parentCardId: string | null;
    readonly parentIntent: string | null;
    readonly dependsOn: readonly string[];
    readonly designatedKnowledgePages: readonly string[];
    readonly revision: number;
    readonly requirementRevision: number;
  };
  readonly reviewTarget: { readonly itemId: string; readonly digest: string } | null;
  readonly latestSummary: {
    readonly itemId: string;
    readonly body: string;
    readonly cardRevision: number;
    readonly requirementRevision: number;
  } | null;
  readonly activeDecisions: readonly {
    readonly itemId: string;
    readonly scope: string;
    readonly body: string;
  }[];
  readonly upstreamInputs: readonly GoalTaskContextPin[];
}

const OVERVIEW_PAGE_ID = 'index';

const normalizeKnowledgePageId = (pageRef: string): string =>
  pageRef.endsWith('.md') ? pageRef.slice(0, -3) : pageRef;

/** Loads a Goal row only when the caller may read its Thread. */
export function visibleGoalInTx(
  tx: StorageReadTx,
  address: GoalAddress,
  caller: StorageCaller
): GoalRow | null {
  const { threadId, workspaceId } = address;
  const thread = readThreadRow(tx, { kind: 'workspace', workspaceId }, threadId)?.thread;
  if (!thread || !mayReadThreadRecord(thread, caller))
    throw new StorageOperationRefusalError('not_found');
  const goalId =
    address.goalId ??
    tx.get<{ id: string }>('SELECT goal_id AS id FROM goals WHERE thread_id=?', threadId)?.id;
  if (!goalId) return null;
  const row = readGoal(tx, { workspaceId, goalId });
  if (!row || row.goal.threadId !== threadId) throw new StorageOperationRefusalError('not_found');
  return row;
}

/** Shared reader helpers inside one Workspace read transaction. */
function makeReaderPredicates(
  tx: StorageReadTx,
  row: GoalRow,
  options: {
    readonly caller: StorageCaller;
    readonly destination?: { output: Thread; isForEveryMember: boolean } | undefined;
    readonly contentRoot: string | null;
    readonly readableKnowledgePages: readonly string[] | null;
    readonly cardsById: ReadonlyMap<string, ReturnType<typeof readCards>[number]>;
  }
) {
  const { caller, destination, contentRoot, readableKnowledgePages, cardsById } = options;
  const { workspaceId, goalId } = row.goal;
  const owner = { kind: 'workspace' as const, workspaceId };

  const threadAccessCache = new Map<string, boolean>();
  const canReadThread = (tid: string): boolean => {
    const cached = threadAccessCache.get(tid);
    if (cached !== undefined) return cached;
    const thread = readThreadRow(tx, owner, tid)?.thread;
    const allowed = !!thread && mayUseThreadForDestination(thread, caller, destination ?? {});
    threadAccessCache.set(tid, allowed);
    return allowed;
  };

  const suppressedPages = new Set(
    tx
      .all<{ page_id: string }>('SELECT page_id FROM notebook_suppressions WHERE lifted_at IS NULL')
      .map((entry) => entry.page_id)
  );
  const allowedKnowledgeSet =
    readableKnowledgePages !== null ? new Set(readableKnowledgePages) : null;
  const mayReadKnowledgePage = (pageRef: string): boolean => {
    const id = normalizeKnowledgePageId(pageRef);
    if (suppressedPages.has(id)) return false;
    // Fail-closed: if the caller did not load a pinned notebook snapshot, no Knowledge page is admitted.
    if (allowedKnowledgeSet === null) return false;
    return allowedKnowledgeSet.has(id) || (id === OVERVIEW_PAGE_ID && allowedKnowledgeSet.has(id));
  };

  const mayReadInput = (input: GoalUpstreamInput): boolean => {
    const verified = verifyUpstreamInputInTx(tx, workspaceId, input, caller, {
      cardsById,
      ...(destination ? { destination } : {}),
      contentRoot,
    });
    return verified.readable && verified.exists && verified.digestMatches;
  };

  const canReadDelegationResource = (resource: unknown): boolean => {
    const parsed = PolicyResourceV1Schema.safeParse(resource);
    if (!parsed.success) return false;
    const res = parsed.data;
    if (res.kind === 'mcp-tool') return res.workspaceId === workspaceId;
    if (res.kind !== 'container') return false;
    const { container } = res;
    if (container.owner.kind !== 'workspace' || container.owner.workspaceId !== workspaceId)
      return false;
    if (container.kind === 'goal') return container.id === goalId;
    if (container.kind === 'workspace') return container.id === workspaceId;
    if (container.kind === 'thread') return canReadThread(container.id);
    if (container.kind === 'turn') {
      const tid = readTurnRow(tx, owner, container.id)?.turn.threadId;
      return !!tid && canReadThread(tid);
    }
    return false;
  };

  const canReadCompletionCandidate = (
    candidate: z.output<typeof GoalCompletionCandidateSchema>,
    verdicts?: ReadonlyMap<string, { readonly threadId: string }>
  ): boolean => {
    for (const ref of candidate.acceptedCards) {
      const item = readItemDigest(tx, ref.deliveryItemId);
      if (!item || !canReadThread(item.threadId)) return false;
      const verdict = verdicts?.get(ref.deliveryItemId);
      if (verdict && !canReadThread(verdict.threadId)) return false;
    }
    for (const ev of candidate.evidence) {
      switch (ev.kind) {
        case 'item': {
          const item = readItemDigest(tx, ev.id);
          if (!item || !canReadThread(item.threadId)) return false;
          break;
        }
        case 'artifact': {
          const head = artifactHeadInfo(tx, ev.id);
          if (!head) return false;
          if (head.threadId !== null && !canReadThread(head.threadId)) return false;
          const origin = artifactOriginThread(tx, ev.id);
          if (origin !== null && !(typeof origin === 'string' && canReadThread(origin)))
            return false;
          break;
        }
        case 'capability-call': {
          const call = findCapabilityCallByIdInTx(tx, ev.id);
          if (!call || (call.thread_id !== null && !canReadThread(call.thread_id))) return false;
          break;
        }
        case 'evidence-bundle': {
          const bundle = tx.get<{ thread_id: string | null }>(
            `SELECT thread_id FROM evidence_bundles
             WHERE evidence_bundle_id = ? AND import_status NOT IN ('quarantined', 'expired')`,
            ev.id
          );
          if (!bundle || (bundle.thread_id !== null && !canReadThread(bundle.thread_id)))
            return false;
          break;
        }
        case 'knowledge-source':
          return false;
      }
    }
    return true;
  };

  const isGoalIntentFullyVisible = (
    intent: Readonly<Record<string, unknown>> | null,
    verdicts?: ReadonlyMap<string, { readonly threadId: string }>
  ): boolean => {
    if (!intent) return false;
    if (intent.operation === BOARD_CHANGE_APPROVAL) {
      const parsed = GoalBoardChangeProposalSchema.safeParse(intent);
      if (!parsed.success) return false;
      for (const op of parsed.data.operations) {
        if (op.op !== 'card.create' && op.op !== 'card.edit') continue;
        if (op.upstreamInputs !== undefined) {
          if (!op.upstreamInputs.every(mayReadInput)) return false;
          if (
            op.op === 'card.edit' &&
            !cardsById.get(op.cardId)?.upstreamInputs.every(mayReadInput)
          ) {
            return false;
          }
        }
        if (op.designatedKnowledgePages !== undefined) {
          if (!op.designatedKnowledgePages.every(mayReadKnowledgePage)) return false;
          if (
            op.op === 'card.edit' &&
            !cardsById.get(op.cardId)?.designatedKnowledgePages.every(mayReadKnowledgePage)
          ) {
            return false;
          }
        }
      }
      return true;
    }
    if (intent.operation === COMPLETION_ACCEPTANCE) {
      const parsed = GoalCompletionCandidateSchema.safeParse(intent.candidate);
      if (!parsed.success) return false;
      return canReadCompletionCandidate(parsed.data, verdicts);
    }
    return false;
  };

  return {
    canReadThread,
    mayReadKnowledgePage,
    mayReadInput,
    canReadDelegationResource,
    canReadCompletionCandidate,
    isGoalIntentFullyVisible,
  };
}

/** Join existing receipts once, only for entries the sender may still see. */
function senderMentions(
  tx: StorageReadTx,
  goal: Pick<GoalRecord, 'workspaceId' | 'threadId'>,
  entries: ReturnType<typeof goalResults>['entries'],
  tasks: GoalView['tasks'],
  links: readonly GoalTaskLink[],
  userId: string
): {
  readonly deliveries: NonNullable<GoalView['mentionDeliveries']>;
  readonly withheld: boolean;
} {
  type Mention = NonNullable<GoalView['mentionDeliveries']>[number];
  const sources = new Map<string, Pick<Mention, 'itemId' | 'mention'>>();
  for (const { id: itemId, goalEntry: entry } of entries) {
    if (!entry || entry.kind === 'unknown' || responsibleUserIdForActor(entry.author) !== userId)
      continue;
    for (const mention of entry.mentions ?? []) {
      if (mention.kind === 'person') continue;
      sources.set(mentionOccurrenceId(itemId, mention), { itemId, mention });
    }
  }
  if (!sources.size) return { deliveries: [], withheld: false };
  const receipts = readAgentDeliveriesInTx(tx, [...sources.keys()]);
  const readable = new Set([goal.threadId]);
  const visible = new Map(tasks.map((task) => [task.threadId, task]));
  const unprovenVacancies = new Set<string>();
  for (const link of links) {
    const task = visible.get(link.threadId);
    if (task && !task.missing) readable.add(task.threadId);
    if (
      !task ||
      task.missing ||
      !task.turns.length ||
      task.turns.some((turn) => turn.status === 'running' || turn.status === 'pending')
    )
      unprovenVacancies.add(`${link.cardId}:${link.role === 'reviewer' ? 'reviewer' : 'holder'}`);
  }
  let withheld = false;
  const deliveries = Array.from(sources, ([key, source]): Mention => {
    const receipt = receipts.get(key);
    const { itemId, mention } = source;
    if (!receipt) {
      const vacant =
        mention.kind === 'card-role' && !unprovenVacancies.has(`${mention.cardId}:${mention.role}`);
      return { ...source, state: vacant ? 'waiting' : 'unknown' };
    }
    if (
      receipt.workspaceId !== goal.workspaceId ||
      receipt.source.kind !== 'mention' ||
      receipt.source.sourceRef !== `item:${itemId}` ||
      receipt.authorizationRef.targetId !== itemId ||
      receipt.authorizationRef.ownerKind !== 'work-item' ||
      receipt.contentRef !== receipt.source.sourceRef
    )
      return { ...source, state: 'unknown' };
    if (receipt.state === 'delivered') {
      if (!receipt.recipientTurnId || !receipt.consumedInputDigest)
        return { ...source, state: 'unknown' };
      const canSeeRecipient = readable.has(receipt.recipientThreadId);
      if (!canSeeRecipient) withheld = true;
      return {
        ...source,
        state: 'received',
        ...(canSeeRecipient ? { recipientAgentId: receipt.recipientAgentId } : {}),
      };
    }
    return { ...source, state: receipt.state === 'queued' ? 'waiting' : receipt.state };
  });
  return { deliveries, withheld };
}

/**
 * Single canonical-then-projected Goal view builder. Computes full-board canonical truth once,
 * then projects every field explicitly (zero object spreads of stored links/attempts/cards)
 * for `(caller, outputThreadId, toModel, readableKnowledgePages, workerTaskScope)`.
 */
export function projectGoalInTx(
  tx: StorageReadTx,
  row: GoalRow | null,
  options: {
    readonly caller: StorageCaller;
    readonly contentRoot?: string | null | undefined;
    readonly inputAt?: { readonly cardId: string; readonly revision: number } | undefined;
    readonly outputThreadId?: string | null | undefined;
    readonly toModel?: boolean | undefined;
    readonly readableKnowledgePages?: readonly string[] | null | undefined;
    readonly workerTaskScope?: WorkerTaskReadScope | null | undefined;
  }
): GoalView {
  const {
    caller,
    contentRoot = null,
    inputAt,
    outputThreadId = null,
    toModel = false,
    readableKnowledgePages = null,
    workerTaskScope = null,
  } = options;
  if (toModel && !outputThreadId) {
    throw new StorageOperationRefusalError('forbidden', {
      owner: 'History',
      check: 'goal-model-output-thread',
      stage: 'read',
    });
  }
  if (!row && inputAt) throw new StorageOperationRefusalError('not_found');
  if (!row) return { goal: null, cards: [], tasks: [], requests: [] };

  const { goal } = row;
  const { workspaceId, threadId, goalId } = goal;
  const owner = { kind: 'workspace' as const, workspaceId };
  const output = outputThreadId ? readThreadRow(tx, owner, outputThreadId)?.thread : undefined;
  if (outputThreadId && (!output || !mayReadThreadRecord(output, caller)))
    throw new StorageOperationRefusalError('not_found');
  const destination = output ? { output, isForEveryMember: false } : undefined;

  const canonical = computeCanonicalGoalBoard(tx, row, Date.now(), contentRoot);
  const { cards: rawCards, cardsById: rawCardsById, allLinks: links, results } = canonical;

  const predicates = makeReaderPredicates(tx, row, {
    caller,
    destination,
    contentRoot,
    readableKnowledgePages,
    cardsById: rawCardsById,
  });
  if (!predicates.canReadThread(threadId)) throw new StorageOperationRefusalError('not_found');

  // Narrow visible cards for leaf Workers (A-POL-91): own card, verified non-proposed ancestry,
  // direct dependencies, and direct replacement targets.
  const visibleCardIds = (() => {
    if (!workerTaskScope) return undefined;
    const set = new Set<string>([workerTaskScope.cardId]);
    const own = rawCardsById.get(workerTaskScope.cardId);
    if (own) {
      const path = verifiedCardPath(rawCardsById, own.cardId) ?? [];
      for (const id of path) {
        const ancestor = rawCardsById.get(id);
        if (ancestor && (id === own.cardId || ancestor.disposition !== 'proposed')) set.add(id);
      }
      for (const depId of own.dependsOn) {
        if (rawCardsById.has(depId)) set.add(depId);
      }
      for (const repId of own.replacedBy) {
        if (rawCardsById.has(repId)) set.add(repId);
      }
    }
    return set;
  })();

  const projectedBoard = projectGoalBoard(tx, canonical, {
    caller,
    destination,
    visibleCardIds,
  });
  const visible = projectedBoard.visibleLinks;

  let goalDetailsWithheld = projectedBoard.goalDetailsWithheld;
  const cardWithheld = new Set<string>(projectedBoard.withheldCardIds);
  const markCardWithheld = (cardId: string) => {
    if (!visibleCardIds || visibleCardIds.has(cardId)) cardWithheld.add(cardId);
    goalDetailsWithheld = true;
  };

  const projectDeliveryItemId = (cardId: string, deliveryItemId: string | null): string | null => {
    if (deliveryItemId === null) return null;
    const item = readItemDigest(tx, deliveryItemId);
    if (item && predicates.canReadThread(item.threadId)) return deliveryItemId;
    markCardWithheld(cardId);
    return null;
  };

  // Explicit whitelisting of intentHistory; withhold delegations outside audience or under Worker scope.
  const projectedIntentHistory = goal.intentHistory.map((entry) => {
    const keepDelegation =
      entry.delegation !== null &&
      !workerTaskScope &&
      entry.delegation.scope.resources.every(predicates.canReadDelegationResource);
    if (entry.delegation !== null && !keepDelegation) goalDetailsWithheld = true;
    return {
      revision: entry.revision,
      intent: entry.intent,
      actorId: entry.actorId,
      at: entry.at,
      commandRequestId: entry.commandRequestId,
      delegation: keepDelegation ? entry.delegation : null,
      ...(entry.reason !== undefined ? { reason: entry.reason } : {}),
    };
  });

  // Withhold entire accepted completion candidate when any cited delivery/evidence is protected.
  let projectedDisposition = goal.disposition;
  if (goal.disposition?.kind === 'accepted') {
    const candidateVisible =
      predicates.canReadCompletionCandidate(goal.disposition.candidate, results.verdicts) &&
      (!visibleCardIds ||
        goal.disposition.candidate.acceptedCards.every((ref) => visibleCardIds.has(ref.cardId)));
    if (!candidateVisible) {
      goalDetailsWithheld = true;
      projectedDisposition = {
        kind: 'accepted',
        at: goal.disposition.at,
        actorId: goal.disposition.actorId,
        pendingRequestId: goal.disposition.pendingRequestId,
        candidate: {
          intentRevision: goal.disposition.candidate.intentRevision,
          intent: goal.disposition.candidate.intent,
          evidence: [],
          acceptedCards: [],
          unresolvedWork: [],
          summary: 'Details withheld.',
        },
      };
    }
  }

  const inputsAtRevision = (() => {
    if (!inputAt) return undefined;
    if (visibleCardIds && !visibleCardIds.has(inputAt.cardId)) {
      throw new StorageOperationRefusalError('not_found');
    }
    const card = rawCardsById.get(inputAt.cardId);
    if (!card || inputAt.revision > card.revision)
      throw new StorageOperationRefusalError('not_found');
    const snapshot = card.inputRevisions.find(
      ({ throughRevision }) => inputAt.revision <= throughRevision
    );
    const sourceInputs = (snapshot ?? card).upstreamInputs;
    const visibleInputs = sourceInputs.filter(predicates.mayReadInput);
    if (visibleInputs.length < sourceInputs.length) markCardWithheld(inputAt.cardId);
    return {
      cardId: inputAt.cardId,
      revision: inputAt.revision,
      upstreamInputs: visibleInputs,
    };
  })();

  // Explicit whitelisting of visible Tasks and Turns (never spread `...link` or `...attempt`).
  const tasks = visible.flatMap((link) => {
    const thread = readThreadRow(tx, owner, link.threadId)?.thread;
    if (!mayReadThreadRecord(thread ?? { id: link.threadId, owner }, caller)) return [];
    const turns = thread
      ? listTurnRows(tx, owner, link.threadId, -1, -1).flatMap(({ turn }) =>
          turn.agentId ? [turn] : []
        )
      : [];
    const latestAgentId = turns.at(-1)?.agentId ?? null;
    return [
      {
        goalId: link.goalId,
        cardId: link.cardId,
        threadId: link.threadId,
        taskSequence: link.taskSequence,
        cardRevision: link.cardRevision,
        intentRevision: link.intentRevision,
        role: link.role,
        deliveryItemId: projectDeliveryItemId(link.cardId, link.deliveryItemId),
        requirementRevision: link.requirementRevision,
        cadenceTickAt: link.cadenceTickAt,
        missing: !thread,
        agentId: latestAgentId,
        admittedAt: turns[0]?.startedAt ?? null,
        turns: turns.map(({ id, status, completedAt }) => {
          const attempt = results.attempts.get(id)?.attempt;
          const delivery = results.delivery(id);
          const visibleDependencies = attempt
            ? attempt.dependencies.flatMap((dep) => {
                if (visibleCardIds && !visibleCardIds.has(dep.cardId)) return [];
                const source = readItemDigest(tx, dep.deliveryItemId);
                return source && predicates.canReadThread(source.threadId)
                  ? [
                      {
                        cardId: dep.cardId,
                        deliveryItemId: dep.deliveryItemId,
                        digest: dep.digest,
                      },
                    ]
                  : [];
              })
            : undefined;
          if (
            attempt &&
            visibleDependencies &&
            visibleDependencies.length < attempt.dependencies.length
          ) {
            markCardWithheld(link.cardId);
          }
          return {
            turnId: id,
            status,
            completedAt: completedAt ?? null,
            ...(attempt && visibleDependencies
              ? {
                  attempt: {
                    turnId: attempt.turnId,
                    continuesTurnId: attempt.continuesTurnId,
                    dependencies: visibleDependencies,
                    taskSequence: attempt.taskSequence,
                    cardRevision: attempt.cardRevision,
                    intentRevision: attempt.intentRevision,
                    role: attempt.role,
                    deliveryItemId: projectDeliveryItemId(link.cardId, attempt.deliveryItemId),
                    requirementRevision: attempt.requirementRevision,
                    cadenceTickAt: attempt.cadenceTickAt,
                  },
                }
              : {}),
            ...(results.unreadable.has(id) ? { deliveryUnreadable: true as const } : {}),
            ...(delivery
              ? {
                  delivery: {
                    itemId: delivery.itemId,
                    digest: delivery.digest,
                    resultRefs: delivery.resultRefs.map((ref) => ({
                      artifactId: ref.artifactId,
                      artifactVersion: ref.artifactVersion,
                      digest: ref.digest,
                    })),
                  },
                }
              : {}),
          };
        }),
      },
    ];
  });

  // Explicit whitelisting of visible cards; card-local `detailsWithheld` only (Point 33).
  const cards = rawCards.flatMap((card) => {
    if (visibleCardIds && !visibleCardIds.has(card.cardId)) return [];
    const result = results.acceptedResult(card.cardId);
    const verdict = result && results.verdicts.get(result.itemId);
    const canSeeAccepted =
      !!result &&
      !!verdict &&
      predicates.canReadThread(result.threadId) &&
      predicates.canReadThread(verdict.threadId);
    if (result && !canSeeAccepted) markCardWithheld(card.cardId);
    const acceptedDelivery = canSeeAccepted
      ? {
          itemId: result.itemId,
          threadId: result.threadId,
          turnId: result.attempt.turnId,
          cardRevision: result.attempt.cardRevision,
          requirementRevision: result.attempt.requirementRevision,
          resultRefs: result.resultRefs.map((ref) => ({
            artifactId: ref.artifactId,
            artifactVersion: ref.artifactVersion,
            digest: ref.digest,
          })),
          acceptedBy: verdict.author,
          acceptedAt: verdict.at,
        }
      : null;

    const upstreamInputs = card.upstreamInputs.filter(predicates.mayReadInput);
    if (upstreamInputs.length < card.upstreamInputs.length) markCardWithheld(card.cardId);
    const designatedKnowledgePages = card.designatedKnowledgePages.filter(
      predicates.mayReadKnowledgePage
    );
    if (designatedKnowledgePages.length < card.designatedKnowledgePages.length) {
      markCardWithheld(card.cardId);
    }

    const parentCardId =
      card.parentCardId !== null && (!visibleCardIds || visibleCardIds.has(card.parentCardId))
        ? card.parentCardId
        : null;
    if (card.parentCardId !== null && parentCardId === null) markCardWithheld(card.cardId);
    const dependsOn = visibleCardIds
      ? card.dependsOn.filter((depId) => visibleCardIds.has(depId))
      : [...card.dependsOn];
    if (dependsOn.length < card.dependsOn.length) markCardWithheld(card.cardId);
    const replacedBy = visibleCardIds
      ? card.replacedBy.filter((repId) => visibleCardIds.has(repId))
      : [...card.replacedBy];
    if (replacedBy.length < card.replacedBy.length) markCardWithheld(card.cardId);

    return [
      {
        cardId: card.cardId,
        goalId: card.goalId,
        description: card.description,
        boardOrder: card.boardOrder,
        revision: card.revision,
        requirementRevision: card.requirementRevision,
        acceptanceCriteria: [...card.acceptanceCriteria],
        line: card.line,
        wave: card.wave,
        labels: [...card.labels],
        archived: card.archived,
        disposition: card.disposition,
        dispositionReason: card.dispositionReason,
        parentCardId,
        dependsOn,
        replacedBy,
        claimedScopes: card.claimedScopes.map((scope) => ({
          resourceId: scope.resourceId,
          path: scope.path,
        })),
        startAt: card.startAt,
        dueAt: card.dueAt,
        dueAtRequired: card.dueAtRequired,
        upstreamInputs,
        designatedKnowledgePages,
        acceptedDelivery,
        ...(card.stopping !== undefined ? { stopping: card.stopping } : {}),
        createdAt: card.createdAt,
        updatedAt: card.updatedAt,
        ...(cardWithheld.has(card.cardId) ? { detailsWithheld: true as const } : {}),
      },
    ];
  });

  // Point 33: Goal requests (pending and settled) are shown whole or omitted completely.
  const gateRows = tx.all<StoredGateRow>(
    `SELECT ${SELECT_GATE_COLUMNS} FROM pending_requests
     WHERE workspace_id = ? AND thread_id = ? AND json_extract(governed_intent_json, '$.goalId') = ?
     ORDER BY created_at, request_id`,
    workspaceId,
    threadId,
    goalId
  );
  const requests = workerTaskScope
    ? (() => {
        if (gateRows.length > 0) goalDetailsWithheld = true;
        return [];
      })()
    : gateRows.flatMap((gate) => {
        const intent = gate.governed_intent_json
          ? (JSON.parse(gate.governed_intent_json) as Readonly<Record<string, unknown>>)
          : null;
        if (!predicates.isGoalIntentFullyVisible(intent, results.verdicts)) {
          goalDetailsWithheld = true;
          return [];
        }
        const canSeeExactIntent =
          caller.kind === 'core' ||
          caller.isDeploymentAdministrator ||
          caller.userId === gate.responsible_user_id;
        return [
          {
            requestId: gate.request_id,
            turnId: gate.raising_turn_id,
            operation: String(intent?.operation ?? ''),
            state: gate.state,
            resolution: gate.resolution,
            reason: gate.invalidating_event ?? gate.disposition_reason,
            decidingActorId: gate.deciding_actor_id,
            claim: gate.claim,
            disposition: gate.disposition,
            exactIntent: canSeeExactIntent ? (intent ?? {}) : {},
          },
        ];
      });

  const allConversationThreadIds = readGoalConversationThreadIds(tx, threadId);
  const conversationThreadIds = workerTaskScope
    ? (() => {
        if (allConversationThreadIds.length > 0) goalDetailsWithheld = true;
        return [];
      })()
    : allConversationThreadIds.filter(predicates.canReadThread);
  if (conversationThreadIds.length < allConversationThreadIds.length) goalDetailsWithheld = true;

  const visibleEntries = results.entries.filter((entry) =>
    predicates.canReadThread(entry.threadId)
  );
  const mentions =
    caller.kind === 'user' && !outputThreadId && !workerTaskScope
      ? senderMentions(tx, goal, visibleEntries, tasks, links, caller.userId)
      : undefined;
  if (mentions?.withheld) goalDetailsWithheld = true;

  // Narrow public projection: omit internal stopping.completion and stored-only disposition.unresolvedIds.
  const publicStopping =
    goal.stopping === undefined || goal.stopping === null
      ? goal.stopping
      : typeof (goal.stopping as { actorId?: unknown }).actorId === 'string'
        ? {
            reason: goal.stopping.reason,
            actorId: (goal.stopping as { actorId: string }).actorId,
            at: goal.stopping.at,
            ...(goal.stopping.target_terminal !== undefined
              ? { target_terminal: goal.stopping.target_terminal }
              : {}),
          }
        : {
            reason: goal.stopping.reason,
            actor: (
              goal.stopping as {
                actor: { kind: 'system'; id: 'openkit-restore'; responsibleUserId: null };
              }
            ).actor,
            at: goal.stopping.at,
            target_terminal: goal.stopping.target_terminal,
          };
  const publicDisposition =
    projectedDisposition === null
      ? null
      : projectedDisposition.kind === 'failed'
        ? typeof (projectedDisposition as { actorId?: unknown }).actorId === 'string'
          ? {
              kind: 'failed' as const,
              reason: projectedDisposition.reason,
              actorId: (projectedDisposition as { actorId: string }).actorId,
              at: projectedDisposition.at,
            }
          : {
              kind: 'failed' as const,
              reason: projectedDisposition.reason,
              actor: (
                projectedDisposition as {
                  actor: { kind: 'system'; id: 'openkit-restore'; responsibleUserId: null };
                }
              ).actor,
              at: projectedDisposition.at,
            }
        : projectedDisposition.kind === 'cancelled'
          ? {
              kind: 'cancelled' as const,
              reason: projectedDisposition.reason,
              actorId: projectedDisposition.actorId,
              at: projectedDisposition.at,
            }
          : {
              kind: 'accepted' as const,
              candidate: projectedDisposition.candidate,
              pendingRequestId: projectedDisposition.pendingRequestId,
              actorId: projectedDisposition.actorId,
              at: projectedDisposition.at,
            };

  return GoalViewSchema.parse({
    goal: {
      goalId: goal.goalId,
      workspaceId: goal.workspaceId,
      threadId: goal.threadId,
      responsibleUserId: goal.responsibleUserId,
      goalMode: goal.goalMode,
      intent: goal.intent,
      intentRevision: goal.intentRevision,
      responsibleActorContext: goal.responsibleActorContext,
      intentHistory: projectedIntentHistory,
      delegationRevision: goal.delegationRevision,
      settings: {
        ...goal.settings,
        maxReturnsBeforeStop: returnAllowance(goal).maxReturnsBeforeStop,
      },
      paused: goal.paused,
      completionEvidence: [...goal.completionEvidence],
      lastCadenceTickAt: goal.lastCadenceTickAt,
      ...(publicStopping !== undefined ? { stopping: publicStopping } : {}),
      disposition: publicDisposition,
      changeRevision: goal.changeRevision,
      consideredRevision: goal.consideredRevision,
      createdAt: goal.createdAt,
      updatedAt: goal.updatedAt,
    },
    ...(goalDetailsWithheld ? { detailsWithheld: true } : {}),
    cards,
    ...(inputsAtRevision ? { inputsAtRevision } : {}),
    conversationThreadIds,
    ...(mentions ? { mentionDeliveries: mentions.deliveries } : {}),
    tasks,
    requests,
    board: {
      cardStates: projectedBoard.cardStates,
      issues: projectedBoard.issues,
    },
  });
}

const id = z.string().min(1).max(160);
const callerField = z.unknown().transform(parseStorageCaller);
const readInputSchema = z.strictObject({
  workspaceId: WorkspaceIdSchema,
  threadId: ThreadIdSchema,
  goalId: id.optional(),
  inputAt: z.strictObject({ cardId: id, revision: z.int().nonnegative() }).optional(),
  outputThreadId: ThreadIdSchema.nullable(),
  toModel: z.boolean(),
  readableKnowledgePages: z.array(z.string()).nullable(),
  workerTaskScope: z
    .strictObject({
      cardId: id,
      threadId: ThreadIdSchema,
    })
    .nullable()
    .optional(),
  caller: callerField,
});
type ReadInput = z.output<typeof readInputSchema>;

const taskContextInputSchema = z.strictObject({
  workspaceId: WorkspaceIdSchema,
  threadId: ThreadIdSchema,
  turnId: TurnIdSchema,
  readableKnowledgePages: z.array(z.string()).nullable(),
  caller: callerField,
});
type TaskContextInput = z.output<typeof taskContextInputSchema>;

const decisionsInputSchema = z.strictObject({
  workspaceId: WorkspaceIdSchema,
  threadId: ThreadIdSchema,
  goalId: id,
  outputThreadId: ThreadIdSchema,
  caller: callerField,
});
type DecisionsInput = z.output<typeof decisionsInputSchema>;

const projectGateInputSchema = z.strictObject({
  workspaceId: WorkspaceIdSchema,
  requestId: id,
  outputThreadId: ThreadIdSchema.nullable(),
  toModel: z.boolean(),
  readableKnowledgePages: z.array(z.string()).nullable(),
  caller: callerField,
});
type ProjectGateInput = z.output<typeof projectGateInputSchema>;

const approvableInputSchema = z.strictObject({
  workspaceId: WorkspaceIdSchema,
  pendingRequestId: id,
  readableKnowledgePages: z.array(z.string()).nullable(),
  caller: callerField,
});
type ApprovableInput = z.output<typeof approvableInputSchema>;

const verifyHandoffInputSchema = z.strictObject({
  workspaceId: WorkspaceIdSchema,
  threadId: ThreadIdSchema,
  goalId: id,
  expectedUserId: id,
  expectedIntent: z.string(),
  caller: callerField,
});
type VerifyHandoffInput = z.output<typeof verifyHandoffInputSchema>;

const resolveIdInputSchema = z.strictObject({
  workspaceId: WorkspaceIdSchema,
  threadId: ThreadIdSchema,
  caller: callerField,
});
type ResolveIdInput = z.output<typeof resolveIdInputSchema>;

const decisionViewSchema = z.array(GoalEntryPayloadSchema.options[1].extend({ itemId: id }));

/** Storage read operations for the single Goal reader. Registered in `storage-operations/history.ts`. */
export const goalReaderOperations = defineOwnerStorageOperations('History', {
  resolveId: {
    kind: 'read',
    op: 'history.goal.reader.resolve-id',
    families: ['workspace'],
    bindSubject: (input: ResolveIdInput) => `workspace:${input.workspaceId}`,
    validateInput: (payload: unknown) => resolveIdInputSchema.parse(payload),
    validateOutput: (value: unknown) => id.nullable().parse(value),
    authorize: (ctx: StorageReadContext, input: ResolveIdInput) =>
      authorizeWorkspaceCaller(ctx, input.workspaceId, input.caller),
    handler: (ctx: StorageReadContext, input: ResolveIdInput) =>
      visibleGoalInTx(ctx.tx, input, input.caller)?.goal.goalId ?? null,
  },

  resolveTaskGoalId: {
    kind: 'read',
    op: 'history.goal.reader.resolve-task-goal-id',
    families: ['workspace'],
    bindSubject: (input: ResolveIdInput) => `workspace:${input.workspaceId}`,
    validateInput: (payload: unknown) => resolveIdInputSchema.parse(payload),
    validateOutput: (value: unknown) => id.nullable().parse(value),
    authorize: (ctx: StorageReadContext, input: ResolveIdInput) =>
      input.caller.kind === 'core'
        ? { allowed: true as const, grant: input.caller }
        : authorizeWorkspaceCaller(ctx, input.workspaceId, input.caller),
    handler: (ctx: StorageReadContext, input: ResolveIdInput) =>
      readTaskLink(ctx.tx, input.threadId)?.goalId ?? null,
  },

  read: {
    kind: 'read',
    op: 'history.goal.reader.read',
    families: ['workspace'],
    bindSubject: (input: ReadInput) => `workspace:${input.workspaceId}`,
    validateInput: (payload: unknown) => readInputSchema.parse(payload),
    validateOutput: (value: unknown) => GoalViewSchema.parse(value),
    authorize: (ctx: StorageReadContext, input: ReadInput) =>
      authorizeWorkspaceCaller(ctx, input.workspaceId, input.caller),
    handler: (ctx: StorageReadContext, input: ReadInput) =>
      projectGoalInTx(ctx.tx, visibleGoalInTx(ctx.tx, input, input.caller), {
        caller: input.caller,
        contentRoot: goalContentRoot(ctx.dataRoot, input.workspaceId),
        inputAt: input.inputAt,
        outputThreadId: input.outputThreadId,
        toModel: input.toModel,
        readableKnowledgePages: input.readableKnowledgePages,
        workerTaskScope: input.workerTaskScope ?? null,
      }),
  },

  taskContext: {
    kind: 'read',
    op: 'history.goal.reader.task-context',
    families: ['workspace'],
    bindSubject: (input: TaskContextInput) => `workspace:${input.workspaceId}`,
    validateInput: (payload: unknown) => taskContextInputSchema.parse(payload),
    validateOutput: (value: unknown): GoalTaskContextView | null =>
      value as GoalTaskContextView | null,
    authorize: (ctx: StorageReadContext, input: TaskContextInput) =>
      input.caller.kind === 'core'
        ? { allowed: true as const, grant: input.caller }
        : authorizeWorkspaceCaller(ctx, input.workspaceId, input.caller),
    handler: ({ tx, dataRoot }: StorageReadContext, input: TaskContextInput) => {
      const link = readTaskLink(tx, input.threadId);
      if (!link) return null;
      const row = readGoal(tx, { workspaceId: input.workspaceId, goalId: link.goalId });
      if (!row) return null;
      const card = tryReadCard(tx, link.goalId, link.cardId)?.record;
      if (!card) return null;
      const { goal } = row;
      const owner = { kind: 'workspace' as const, workspaceId: input.workspaceId };
      const taskThread = readThreadRow(tx, owner, input.threadId)?.thread;
      if (
        !taskThread ||
        !mayReadThreadRecord(taskThread, input.caller) ||
        link.turnId !== input.turnId
      )
        throw new StorageOperationRefusalError('not_found');

      const allCards = readCards(tx, link.goalId);
      const allCardsById = new Map(allCards.map((c) => [c.cardId, c]));
      const contentRoot = goalContentRoot(dataRoot, input.workspaceId);
      const destination = { output: taskThread, isForEveryMember: false };
      const predicates = makeReaderPredicates(tx, row, {
        caller: input.caller,
        destination,
        contentRoot,
        readableKnowledgePages: input.readableKnowledgePages,
        cardsById: allCardsById,
      });
      if (!predicates.canReadThread(goal.threadId))
        throw new StorageOperationRefusalError('not_found');

      const parent = card.parentCardId
        ? (tryReadCard(tx, link.goalId, card.parentCardId)?.record ?? null)
        : null;
      const parentCard = parent?.disposition === 'proposed' ? null : parent;
      const cardTaskThreads = readTaskLinks(tx, link.goalId)
        .filter((item) => item.cardId === card.cardId)
        .map((item) => item.threadId);
      const readableOwnThreads = [goal.threadId, ...cardTaskThreads].filter(
        predicates.canReadThread
      );
      const summaryItem = latestCardSummaryInTx(
        tx,
        input.workspaceId,
        link.goalId,
        card,
        readableOwnThreads
      );
      const decisionItems = activeGoalDecisionsInTx(
        tx,
        input.workspaceId,
        link.goalId,
        readableOwnThreads,
        { line: card.line, cardId: card.cardId }
      );
      const results = goalResults(tx, goal, allCards, undefined, undefined, contentRoot);
      const upstreamInputs: GoalTaskContextPin[] = results.inputs(card, link).map((pin) => {
        const verified = verifyUpstreamInputInTx(tx, input.workspaceId, pin, input.caller, {
          contentRoot,
          cardsById: allCardsById,
          destination,
        });
        // Escape E-4: never emit unreadable/missing/mismatched pin IDs, digests, or text.
        if (!verified.readable || !verified.exists || !verified.digestMatches) {
          return {
            kind: 'unavailable' as const,
            sourceKind: pin.kind,
            readable: false as const,
            exists: verified.exists,
            digestMatches: verified.digestMatches,
          };
        }
        if (pin.kind === 'artifact') {
          return {
            kind: 'artifact' as const,
            artifactId: pin.artifactId,
            artifactVersion: pin.artifactVersion,
            digest: pin.digest,
            sourceCardId: pin.sourceCardId,
            sourceDeliveryItemId: pin.sourceDeliveryItemId,
            readable: true as const,
            exists: true as const,
            digestMatches: true as const,
          };
        }
        if (verified.text === null || !verified.turn) {
          return {
            kind: 'unavailable' as const,
            sourceKind: 'item' as const,
            readable: false as const,
            exists: verified.exists,
            digestMatches: verified.digestMatches,
          };
        }
        return {
          kind: 'item' as const,
          threadId: pin.threadId,
          turnId: pin.turnId,
          itemId: pin.itemId,
          digest: pin.digest,
          readable: true as const,
          exists: true as const,
          digestMatches: true as const,
          text: verified.text,
          turn: verified.turn,
        };
      });

      return {
        goalId: goal.goalId,
        goalThreadId: goal.threadId,
        intent: goal.intent,
        intentRevision: goal.intentRevision,
        card: {
          cardId: card.cardId,
          description: card.description,
          acceptanceCriteria: [...card.acceptanceCriteria],
          disposition: card.disposition,
          line: card.line,
          wave: card.wave,
          labels: [...card.labels],
          parentCardId: parentCard?.cardId ?? null,
          parentIntent: parentCard?.description ?? null,
          dependsOn: [...card.dependsOn],
          designatedKnowledgePages: card.designatedKnowledgePages.filter(
            predicates.mayReadKnowledgePage
          ),
          revision: card.revision,
          requirementRevision: card.requirementRevision,
        },
        reviewTarget:
          link.role === 'reviewer'
            ? (upstreamInputs.flatMap((pin) =>
                pin.kind === 'item' && pin.itemId === link.deliveryItemId
                  ? [{ itemId: pin.itemId, digest: pin.digest }]
                  : []
              )[0] ?? null)
            : null,
        latestSummary: summaryItem
          ? {
              itemId: summaryItem.item.id,
              body: summaryItem.entry.body,
              cardRevision: summaryItem.entry.cardRevision,
              requirementRevision: summaryItem.entry.requirementRevision,
            }
          : null,
        activeDecisions: decisionItems.flatMap((item) =>
          item.goalEntry?.kind === 'decision'
            ? [{ itemId: item.id, scope: item.goalEntry.scope, body: item.goalEntry.body }]
            : []
        ),
        upstreamInputs,
      };
    },
  },

  decisions: {
    kind: 'read',
    op: 'history.goal.reader.decisions',
    families: ['workspace'],
    bindSubject: (input: DecisionsInput) => `workspace:${input.workspaceId}`,
    validateInput: (payload: unknown) => decisionsInputSchema.parse(payload),
    validateOutput: (value: unknown) => decisionViewSchema.parse(value),
    authorize: (ctx: StorageReadContext, input: DecisionsInput) =>
      authorizeWorkspaceCaller(ctx, input.workspaceId, input.caller),
    handler: ({ tx }: StorageReadContext, input: DecisionsInput) => {
      const { workspaceId, goalId, threadId, caller, outputThreadId } = input;
      const owner = { kind: 'workspace' as const, workspaceId };
      const output = readThreadRow(tx, owner, outputThreadId)?.thread;
      if (
        !visibleGoalInTx(tx, input, caller) ||
        !output ||
        !mayReadThreadRecord(output, caller) ||
        (output.id !== threadId &&
          (output.threadSource !== 'conversation' || output.parentThreadId !== threadId))
      )
        throw new StorageOperationRefusalError('not_found');
      const visible = [threadId, ...readTaskLinks(tx, goalId).map((link) => link.threadId)].filter(
        (tid) => {
          const source = readThreadRow(tx, owner, tid)?.thread;
          return source && mayUseThreadForDestination(source, caller, { output });
        }
      );
      if (!visible.includes(threadId)) throw new StorageOperationRefusalError('not_found');
      return activeGoalDecisionsInTx(tx, workspaceId, goalId, visible)
        .reverse()
        .sort((a, b) => Number(b.threadId === threadId) - Number(a.threadId === threadId))
        .flatMap(({ id: itemId, goalEntry }) =>
          goalEntry?.kind === 'decision' ? [{ ...goalEntry, itemId }] : []
        );
    },
  },

  projectGate: {
    kind: 'read',
    op: 'history.goal.reader.project-gate',
    families: ['workspace'],
    bindSubject: (input: ProjectGateInput) => `workspace:${input.workspaceId}`,
    validateInput: (payload: unknown) => projectGateInputSchema.parse(payload),
    validateOutput: (value: unknown) =>
      z.strictObject({ isGoalGate: z.boolean(), visible: z.boolean() }).parse(value),
    authorize: (ctx: StorageReadContext, input: ProjectGateInput) =>
      authorizeWorkspaceCaller(ctx, input.workspaceId, input.caller),
    handler: (ctx: StorageReadContext, input: ProjectGateInput) => {
      if (input.toModel && !input.outputThreadId) {
        throw new StorageOperationRefusalError('forbidden');
      }
      const gate = selectGateRow(ctx.tx, input.requestId);
      if (!gate || gate.workspace_id !== input.workspaceId) {
        return { isGoalGate: false, visible: false };
      }
      const intent = goalIntentOf(gate);
      if (!intent) return { isGoalGate: false, visible: true };
      const row = readGoal(ctx.tx, { workspaceId: input.workspaceId, goalId: intent.goalId });
      if (!row || row.goal.threadId !== gate.thread_id) {
        return { isGoalGate: true, visible: false };
      }
      const owner = { kind: 'workspace' as const, workspaceId: input.workspaceId };
      const output = input.outputThreadId
        ? readThreadRow(ctx.tx, owner, input.outputThreadId)?.thread
        : undefined;
      if (input.outputThreadId && (!output || !mayReadThreadRecord(output, input.caller))) {
        return { isGoalGate: true, visible: false };
      }
      const destination = output ? { output, isForEveryMember: false } : undefined;
      const cards = readCards(ctx.tx, row.goal.goalId);
      const cardsById = new Map(cards.map((c) => [c.cardId, c]));
      const contentRoot = goalContentRoot(ctx.dataRoot, input.workspaceId);
      const predicates = makeReaderPredicates(ctx.tx, row, {
        caller: input.caller,
        destination,
        contentRoot,
        readableKnowledgePages: input.readableKnowledgePages,
        cardsById,
      });
      if (!predicates.canReadThread(row.goal.threadId)) {
        return { isGoalGate: true, visible: false };
      }
      const results = goalResults(ctx.tx, row.goal, cards, undefined, undefined, contentRoot);
      const rawIntent = gate.governed_intent_json
        ? (JSON.parse(gate.governed_intent_json) as Readonly<Record<string, unknown>>)
        : null;
      return {
        isGoalGate: true,
        visible: predicates.isGoalIntentFullyVisible(rawIntent, results.verdicts),
      };
    },
  },

  approvable: {
    kind: 'read',
    op: 'history.goal.reader.approvable',
    families: ['workspace'],
    bindSubject: (input: ApprovableInput) => `workspace:${input.workspaceId}`,
    validateInput: (payload: unknown) => approvableInputSchema.parse(payload),
    validateOutput: (value: unknown) => z.null().parse(value),
    authorize: (ctx: StorageReadContext, input: ApprovableInput) =>
      authorizeWorkspaceCaller(ctx, input.workspaceId, input.caller),
    handler: (ctx: StorageReadContext, input: ApprovableInput) => {
      const gate = selectGateRow(ctx.tx, input.pendingRequestId);
      const intent = gate && gate.workspace_id === input.workspaceId ? goalIntentOf(gate) : null;
      if (!gate || !intent) throw new StorageOperationRefusalError('not_found');
      const row = requireApprovableGoalRequest(ctx.tx, gate, intent, input.caller, ctx.dataRoot);
      const cards = readCards(ctx.tx, row.goal.goalId);
      const cardsById = new Map(cards.map((c) => [c.cardId, c]));
      const contentRoot = goalContentRoot(ctx.dataRoot, input.workspaceId);
      const predicates = makeReaderPredicates(ctx.tx, row, {
        caller: input.caller,
        contentRoot,
        readableKnowledgePages: input.readableKnowledgePages,
        cardsById,
      });
      const results = goalResults(ctx.tx, row.goal, cards, undefined, undefined, contentRoot);
      const rawIntent = gate.governed_intent_json
        ? (JSON.parse(gate.governed_intent_json) as Readonly<Record<string, unknown>>)
        : null;
      if (!predicates.isGoalIntentFullyVisible(rawIntent, results.verdicts)) {
        throw new StorageOperationRefusalError('approval_preview_unavailable', {
          owner: 'History',
          check: 'goal-approval-visibility',
          stage: 'read',
        });
      }
      return null;
    },
  },

  verifyHandoff: {
    kind: 'read',
    op: 'history.goal.reader.verify-handoff',
    families: ['workspace'],
    bindSubject: (input: VerifyHandoffInput) => `workspace:${input.workspaceId}`,
    validateInput: (payload: unknown) => verifyHandoffInputSchema.parse(payload),
    validateOutput: (value: unknown) => z.enum(['ours', 'absent', 'other']).parse(value),
    authorize: (_ctx: StorageReadContext, input: VerifyHandoffInput) =>
      input.caller.kind === 'core'
        ? { allowed: true as const, grant: input.caller }
        : { allowed: false as const, refusal: 'forbidden' as const },
    handler: ({ tx }: StorageReadContext, input: VerifyHandoffInput) => {
      const owner = { kind: 'workspace' as const, workspaceId: input.workspaceId };
      if (!readThreadRow(tx, owner, input.threadId)) return 'absent' as const;
      const row = readGoal(tx, { workspaceId: input.workspaceId, goalId: input.goalId });
      if (!row || row.goal.threadId !== input.threadId) return 'other' as const;
      return row.goal.responsibleUserId === input.expectedUserId &&
        row.goal.intentHistory[0]?.intent === input.expectedIntent
        ? ('ours' as const)
        : ('other' as const);
    },
  },
});
