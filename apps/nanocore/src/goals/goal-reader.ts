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
  GOAL_ATTACHMENT_UNAVAILABLE_MESSAGE,
  GoalBoardChangeProposalSchema,
  GoalCompletionCandidateSchema,
  type GoalProjectedUpstreamInput,
  type GoalRecord,
  type GoalUnavailableAttachment,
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
import {
  artifactHeadInfo,
  goalContentRoot,
  isThreadAvailableOnGoalInTx,
  isThreadOpenToWholeWorkspaceInTx,
  verifyUpstreamInputInTx,
} from './goal-evidence.js';
import { goalResults } from './goal-results.js';
import { returnAllowance } from './goal-retained-v1.js';

export interface GoalAddress {
  readonly workspaceId: string;
  readonly threadId: string;
  readonly goalId?: string | undefined;
}

/** Task-scoped narrowing for leaf Worker Goal reads (`A-POL-91`, for clean context). */
export interface WorkerTaskReadScope {
  readonly cardId: string;
  readonly threadId: string;
}

/** Explicit reader context required on every outward Goal read or projection. */
export interface GoalReadContext {
  readonly caller: StorageCaller;
  /**
   * Receiving Thread for model reads (`toModel: true`). `null` for direct human reads.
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

export interface GoalGateProjection {
  readonly isGoalGate: boolean;
  readonly visible: boolean;
  readonly hasUnavailableAttachments: boolean;
  readonly projectedIntent: Readonly<Record<string, unknown>> | null;
}

const UNAVAILABLE_ATTACHMENT: GoalUnavailableAttachment = {
  kind: 'unavailable',
  message: GOAL_ATTACHMENT_UNAVAILABLE_MESSAGE,
};

const normalizeKnowledgePageId = (pageRef: string): string =>
  pageRef.endsWith('.md') ? pageRef.slice(0, -3) : pageRef;

/** Loads a Goal row only when the caller may read its Thread (keeps RC8 restricted Goals closed). */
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

/**
 * Uniform full-facts availability predicates for one Goal (Point 34).
 * Every member of the Workspace (or every reader of an existing RC8 restricted Goal) gets the
 * exact same availability decisions; narrower or missing attachments project uniformly as
 * `"This attachment is no longer available"`.
 */
function makeGoalAvailability(
  tx: StorageReadTx,
  row: GoalRow,
  goalThread: Thread,
  options: {
    readonly caller: StorageCaller;
    readonly contentRoot: string | null;
    readonly workspaceWideKnowledgePages: readonly string[] | null;
    readonly cardsById: ReadonlyMap<string, ReturnType<typeof readCards>[number]>;
  }
) {
  const { caller, contentRoot, workspaceWideKnowledgePages, cardsById } = options;
  const { workspaceId, goalId } = row.goal;
  const owner = { kind: 'workspace' as const, workspaceId };

  const threadCache = new Map<string, boolean>();
  const isThreadAvailable = (tid: string): boolean => {
    const cached = threadCache.get(tid);
    if (cached !== undefined) return cached;
    const allowed = isThreadAvailableOnGoalInTx(tx, workspaceId, goalThread, tid, caller);
    threadCache.set(tid, allowed);
    return allowed;
  };

  const suppressedPages = new Set(
    tx
      .all<{ page_id: string }>('SELECT page_id FROM notebook_suppressions WHERE lifted_at IS NULL')
      .map((entry) => entry.page_id)
  );
  const allowedKnowledgeSet =
    workspaceWideKnowledgePages !== null ? new Set(workspaceWideKnowledgePages) : null;
  const isKnowledgePageAvailable = (pageRef: string): boolean => {
    const id = normalizeKnowledgePageId(pageRef);
    if (suppressedPages.has(id)) return false;
    if (allowedKnowledgeSet === null) return false;
    return allowedKnowledgeSet.has(id);
  };

  const isInputAvailable = (input: GoalUpstreamInput): boolean => {
    const verified = verifyUpstreamInputInTx(tx, workspaceId, input, caller, {
      cardsById,
      contentRoot,
      goalThread,
    });
    return verified.readable && verified.exists && verified.digestMatches;
  };

  const projectInput = (input: GoalUpstreamInput): GoalProjectedUpstreamInput => {
    if (!isInputAvailable(input)) return UNAVAILABLE_ATTACHMENT;
    if (input.kind === 'artifact') {
      return {
        kind: 'artifact',
        sourceCardId: input.sourceCardId,
        sourceDeliveryItemId: input.sourceDeliveryItemId,
        artifactId: input.artifactId,
        artifactVersion: input.artifactVersion,
        digest: input.digest,
      };
    }
    return {
      kind: 'item',
      threadId: input.threadId,
      turnId: input.turnId,
      itemId: input.itemId,
      digest: input.digest,
    };
  };

  const projectKnowledgePage = (pageRef: string): string =>
    isKnowledgePageAvailable(pageRef) ? pageRef : GOAL_ATTACHMENT_UNAVAILABLE_MESSAGE;

  const isDelegationResourceAvailable = (resource: unknown): boolean => {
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
    if (container.kind === 'thread') return isThreadAvailable(container.id);
    if (container.kind === 'turn') {
      const tid = readTurnRow(tx, owner, container.id)?.turn.threadId;
      return !!tid && isThreadAvailable(tid);
    }
    return false;
  };

  const isEvidenceAvailable = (
    ev: z.output<typeof GoalCompletionCandidateSchema>['evidence'][number]
  ): boolean => {
    switch (ev.kind) {
      case 'item': {
        const item = readItemDigest(tx, ev.id);
        return !!item && isThreadAvailable(item.threadId);
      }
      case 'artifact': {
        const head = artifactHeadInfo(tx, ev.id);
        if (!head) return false;
        if (head.threadId !== null && !isThreadAvailable(head.threadId)) return false;
        const origin = artifactOriginThread(tx, ev.id);
        return origin === null || (typeof origin === 'string' && isThreadAvailable(origin));
      }
      case 'capability-call': {
        const call = findCapabilityCallByIdInTx(tx, ev.id);
        return !!call && (call.thread_id === null || isThreadAvailable(call.thread_id));
      }
      case 'evidence-bundle': {
        const bundle = tx.get<{ thread_id: string | null }>(
          `SELECT thread_id FROM evidence_bundles
           WHERE evidence_bundle_id = ? AND import_status NOT IN ('quarantined', 'expired')`,
          ev.id
        );
        return !!bundle && (bundle.thread_id === null || isThreadAvailable(bundle.thread_id));
      }
      case 'knowledge-source':
        return false;
    }
  };

  const projectCompletionCandidate = (
    candidate: z.output<typeof GoalCompletionCandidateSchema>,
    verdicts?: ReadonlyMap<string, { readonly threadId: string }>
  ) => {
    let hasUnavailable = false;
    const acceptedCards = candidate.acceptedCards.map((ref) => {
      const item = readItemDigest(tx, ref.deliveryItemId);
      const verdict = verdicts?.get(ref.deliveryItemId);
      const available =
        !!item &&
        isThreadAvailable(item.threadId) &&
        (!verdict || isThreadAvailable(verdict.threadId));
      if (!available) {
        hasUnavailable = true;
        return UNAVAILABLE_ATTACHMENT;
      }
      return {
        cardId: ref.cardId,
        cardRevision: ref.cardRevision,
        requirementRevision: ref.requirementRevision,
        deliveryItemId: ref.deliveryItemId,
      };
    });
    const evidence = candidate.evidence.map((ev) => {
      if (!isEvidenceAvailable(ev)) {
        hasUnavailable = true;
        return UNAVAILABLE_ATTACHMENT;
      }
      return { kind: ev.kind, id: ev.id, digest: ev.digest };
    });
    return {
      hasUnavailable,
      projected: {
        intentRevision: candidate.intentRevision,
        intent: candidate.intent,
        evidence,
        acceptedCards,
        unresolvedWork: [...candidate.unresolvedWork],
        summary: candidate.summary,
      },
    };
  };

  /**
   * Projects a Goal approval request intent uniformly for every member: replaces unavailable
   * attachments with `"This attachment is no longer available"` without hiding the request.
   */
  const projectGoalIntent = (
    intent: Readonly<Record<string, unknown>> | null,
    verdicts?: ReadonlyMap<string, { readonly threadId: string }>
  ): {
    readonly projectedIntent: Readonly<Record<string, unknown>>;
    readonly hasUnavailableAttachments: boolean;
  } => {
    if (!intent) return { projectedIntent: {}, hasUnavailableAttachments: true };
    if (intent.operation === BOARD_CHANGE_APPROVAL) {
      const parsed = GoalBoardChangeProposalSchema.safeParse(intent);
      if (!parsed.success) return { projectedIntent: {}, hasUnavailableAttachments: true };
      let hasUnavailable = false;
      const operations = parsed.data.operations.map((op) => {
        if (op.op !== 'card.create' && op.op !== 'card.edit') return op;
        const projectedInputs =
          op.upstreamInputs !== undefined
            ? op.upstreamInputs.map((pin) => {
                const projected = projectInput(pin);
                if (projected.kind === 'unavailable') hasUnavailable = true;
                return projected;
              })
            : undefined;
        const projectedPages =
          op.designatedKnowledgePages !== undefined
            ? op.designatedKnowledgePages.map((pageRef) => {
                if (!isKnowledgePageAvailable(pageRef)) {
                  hasUnavailable = true;
                  return GOAL_ATTACHMENT_UNAVAILABLE_MESSAGE;
                }
                return pageRef;
              })
            : undefined;
        return {
          ...op,
          ...(projectedInputs !== undefined ? { upstreamInputs: projectedInputs } : {}),
          ...(projectedPages !== undefined ? { designatedKnowledgePages: projectedPages } : {}),
        };
      });
      return {
        hasUnavailableAttachments: hasUnavailable,
        projectedIntent: {
          operation: parsed.data.operation,
          goalId: parsed.data.goalId,
          intentRevision: parsed.data.intentRevision,
          summary: parsed.data.summary,
          operations,
          affectedCardRevisions: parsed.data.affectedCardRevisions.map((entry) => ({
            cardId: entry.cardId,
            revision: entry.revision,
          })),
          proposalDigest: parsed.data.proposalDigest,
        },
      };
    }
    if (intent.operation === COMPLETION_ACCEPTANCE) {
      const parsed = GoalCompletionCandidateSchema.safeParse(intent.candidate);
      if (!parsed.success) return { projectedIntent: {}, hasUnavailableAttachments: true };
      const { hasUnavailable, projected } = projectCompletionCandidate(parsed.data, verdicts);
      return {
        hasUnavailableAttachments: hasUnavailable,
        projectedIntent: {
          operation: intent.operation,
          goalId: intent.goalId,
          candidate: projected,
          selectionDigest: intent.selectionDigest,
        },
      };
    }
    return { projectedIntent: {}, hasUnavailableAttachments: true };
  };

  return {
    isThreadAvailable,
    isKnowledgePageAvailable,
    isInputAvailable,
    projectInput,
    projectKnowledgePage,
    isDelegationResourceAvailable,
    projectCompletionCandidate,
    projectGoalIntent,
  };
}

/** Join existing receipts once, only for entries the sender may see. */
function senderMentions(
  tx: StorageReadTx,
  goal: Pick<GoalRecord, 'workspaceId' | 'threadId'>,
  entries: ReturnType<typeof goalResults>['entries'],
  tasks: GoalView['tasks'],
  links: readonly GoalTaskLink[],
  userId: string
): NonNullable<GoalView['mentionDeliveries']> {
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
  if (!sources.size) return [];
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
  return Array.from(sources, ([key, source]): Mention => {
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
      return {
        ...source,
        state: 'received',
        ...(canSeeRecipient ? { recipientAgentId: receipt.recipientAgentId } : {}),
      };
    }
    return { ...source, state: receipt.state === 'queued' ? 'waiting' : receipt.state };
  });
}

/**
 * Single uniform canonical-then-projected Goal view builder (Point 34).
 * Computes full-board canonical truth once and projects every field explicitly (zero spreads of
 * stored records). Every member of the Workspace receives the identical board; leaf Workers are
 * narrowed to `workerTaskScope` (`A-POL-91`) for clean context.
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
  const goalThread = readThreadRow(tx, owner, threadId)?.thread;
  if (!goalThread || !mayReadThreadRecord(goalThread, caller)) {
    throw new StorageOperationRefusalError('not_found');
  }
  if (outputThreadId) {
    const output = readThreadRow(tx, owner, outputThreadId)?.thread;
    if (!output || !mayReadThreadRecord(output, caller)) {
      throw new StorageOperationRefusalError('not_found');
    }
  }

  const canonical = computeCanonicalGoalBoard(tx, row, Date.now(), contentRoot);
  const { cards: rawCards, cardsById: rawCardsById, allLinks: links, results } = canonical;

  const availability = makeGoalAvailability(tx, row, goalThread, {
    caller,
    contentRoot,
    workspaceWideKnowledgePages: readableKnowledgePages,
    cardsById: rawCardsById,
  });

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
    goalThread,
    caller,
    visibleCardIds,
    isKnowledgePageAvailable: availability.isKnowledgePageAvailable,
  });
  const visible = projectedBoard.visibleLinks;

  const projectDeliveryItemId = (deliveryItemId: string | null): string | null => {
    if (deliveryItemId === null) return null;
    const item = readItemDigest(tx, deliveryItemId);
    return item && availability.isThreadAvailable(item.threadId) ? deliveryItemId : null;
  };

  const projectedIntentHistory = goal.intentHistory.map((entry) => {
    const keepDelegation =
      entry.delegation !== null &&
      !workerTaskScope &&
      entry.delegation.scope.resources.every(availability.isDelegationResourceAvailable);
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

  // Point 34: A finished Goal stays finished; unavailable attachments in its completion record
  // project uniformly as "This attachment is no longer available".
  const projectedDisposition =
    goal.disposition?.kind === 'accepted'
      ? {
          kind: 'accepted' as const,
          at: goal.disposition.at,
          actorId: goal.disposition.actorId,
          pendingRequestId: goal.disposition.pendingRequestId,
          candidate: availability.projectCompletionCandidate(
            goal.disposition.candidate,
            results.verdicts
          ).projected,
        }
      : goal.disposition;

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
    return {
      cardId: inputAt.cardId,
      revision: inputAt.revision,
      upstreamInputs: (snapshot ?? card).upstreamInputs.map(availability.projectInput),
    };
  })();

  // Explicit whitelisting of visible Tasks and Turns (never spread stored links or attempts).
  const tasks = visible.flatMap((link) => {
    const thread = readThreadRow(tx, owner, link.threadId)?.thread;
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
        deliveryItemId: projectDeliveryItemId(link.deliveryItemId),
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
                return source && availability.isThreadAvailable(source.threadId)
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
                    deliveryItemId: projectDeliveryItemId(attempt.deliveryItemId),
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

  // Explicit whitelisting of visible cards (uniform across every Workspace member).
  const cards = rawCards.flatMap((card) => {
    if (visibleCardIds && !visibleCardIds.has(card.cardId)) return [];
    const result = results.acceptedResult(card.cardId);
    const verdict = result && results.verdicts.get(result.itemId);
    const resultArtifactsAvailable =
      result?.resultRefs.every((ref) => {
        const origin = artifactOriginThread(tx, ref.artifactId);
        return (
          origin === null || (typeof origin === 'string' && availability.isThreadAvailable(origin))
        );
      }) ?? false;
    const resultAvailable =
      !!result &&
      !!verdict &&
      availability.isThreadAvailable(result.threadId) &&
      availability.isThreadAvailable(verdict.threadId) &&
      resultArtifactsAvailable;
    const acceptedDelivery = resultAvailable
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

    const parentCardId =
      card.parentCardId !== null && (!visibleCardIds || visibleCardIds.has(card.parentCardId))
        ? card.parentCardId
        : null;
    const dependsOn = visibleCardIds
      ? card.dependsOn.filter((depId) => visibleCardIds.has(depId))
      : [...card.dependsOn];
    const replacedBy = visibleCardIds
      ? card.replacedBy.filter((repId) => visibleCardIds.has(repId))
      : [...card.replacedBy];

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
        upstreamInputs: card.upstreamInputs.map(availability.projectInput),
        designatedKnowledgePages: card.designatedKnowledgePages.map(
          availability.projectKnowledgePage
        ),
        acceptedDelivery,
        ...(card.stopping !== undefined ? { stopping: card.stopping } : {}),
        createdAt: card.createdAt,
        updatedAt: card.updatedAt,
      },
    ];
  });

  // Point 34: every Goal request is shown whole to every member, with unavailable attachments
  // projected uniformly as "This attachment is no longer available".
  const gateRows = tx.all<StoredGateRow>(
    `SELECT ${SELECT_GATE_COLUMNS} FROM pending_requests
     WHERE workspace_id = ? AND thread_id = ? AND json_extract(governed_intent_json, '$.goalId') = ?
     ORDER BY created_at, request_id`,
    workspaceId,
    threadId,
    goalId
  );
  const requests = workerTaskScope
    ? []
    : gateRows.map((gate) => {
        const intent = gate.governed_intent_json
          ? (JSON.parse(gate.governed_intent_json) as Readonly<Record<string, unknown>>)
          : null;
        const { projectedIntent } = availability.projectGoalIntent(intent, results.verdicts);
        return {
          requestId: gate.request_id,
          turnId: gate.raising_turn_id,
          operation: String(intent?.operation ?? ''),
          state: gate.state,
          resolution: gate.resolution,
          reason: gate.invalidating_event ?? gate.disposition_reason,
          decidingActorId: gate.deciding_actor_id,
          claim: gate.claim,
          disposition: gate.disposition,
          exactIntent: projectedIntent,
        };
      });

  const allConversationThreadIds = readGoalConversationThreadIds(tx, threadId);
  const conversationThreadIds = workerTaskScope
    ? []
    : allConversationThreadIds.filter(availability.isThreadAvailable);

  const visibleEntries = results.entries.filter((entry) =>
    availability.isThreadAvailable(entry.threadId)
  );
  const mentions =
    caller.kind === 'user' && !outputThreadId && !workerTaskScope
      ? senderMentions(tx, goal, visibleEntries, tasks, links, caller.userId)
      : undefined;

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
    cards,
    ...(inputsAtRevision ? { inputsAtRevision } : {}),
    conversationThreadIds,
    ...(mentions ? { mentionDeliveries: mentions } : {}),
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

const resolveCardPagesInputSchema = z.strictObject({
  workspaceId: WorkspaceIdSchema,
  goalId: id,
  cardId: id,
  caller: callerField,
});
type ResolveCardPagesInput = z.output<typeof resolveCardPagesInputSchema>;

const resolvedGoalInfoSchema = z
  .strictObject({
    goalId: id,
    threadId: ThreadIdSchema,
    isOpenToWorkspace: z.boolean(),
  })
  .nullable();

const decisionViewSchema = z.array(GoalEntryPayloadSchema.options[1].extend({ itemId: id }));

/** Storage read operations for the single Goal reader. Registered in `storage-operations/history.ts`. */
export const goalReaderOperations = defineOwnerStorageOperations('History', {
  resolveId: {
    kind: 'read',
    op: 'history.goal.reader.resolve-id',
    families: ['workspace'],
    bindSubject: (input: ResolveIdInput) => `workspace:${input.workspaceId}`,
    validateInput: (payload: unknown) => resolveIdInputSchema.parse(payload),
    validateOutput: (value: unknown) => resolvedGoalInfoSchema.parse(value),
    authorize: (ctx: StorageReadContext, input: ResolveIdInput) =>
      authorizeWorkspaceCaller(ctx, input.workspaceId, input.caller),
    handler: (ctx: StorageReadContext, input: ResolveIdInput) => {
      const row = visibleGoalInTx(ctx.tx, input, input.caller);
      if (!row) return null;
      return {
        goalId: row.goal.goalId,
        threadId: row.goal.threadId,
        isOpenToWorkspace: isThreadOpenToWholeWorkspaceInTx(
          ctx.tx,
          input.workspaceId,
          row.goal.threadId,
          input.caller
        ),
      };
    },
  },

  resolveTaskGoalId: {
    kind: 'read',
    op: 'history.goal.reader.resolve-task-goal-id',
    families: ['workspace'],
    bindSubject: (input: ResolveIdInput) => `workspace:${input.workspaceId}`,
    validateInput: (payload: unknown) => resolveIdInputSchema.parse(payload),
    validateOutput: (value: unknown) => resolvedGoalInfoSchema.parse(value),
    authorize: (ctx: StorageReadContext, input: ResolveIdInput) =>
      input.caller.kind === 'core'
        ? { allowed: true as const, grant: input.caller }
        : authorizeWorkspaceCaller(ctx, input.workspaceId, input.caller),
    handler: (ctx: StorageReadContext, input: ResolveIdInput) => {
      const link = readTaskLink(ctx.tx, input.threadId);
      if (!link) return null;
      const row = readGoal(ctx.tx, { workspaceId: input.workspaceId, goalId: link.goalId });
      if (!row) return null;
      return {
        goalId: row.goal.goalId,
        threadId: row.goal.threadId,
        isOpenToWorkspace: isThreadOpenToWholeWorkspaceInTx(
          ctx.tx,
          input.workspaceId,
          row.goal.threadId,
          input.caller
        ),
      };
    },
  },

  resolveCardPages: {
    kind: 'read',
    op: 'history.goal.reader.resolve-card-pages',
    families: ['workspace'],
    bindSubject: (input: ResolveCardPagesInput) => `workspace:${input.workspaceId}`,
    validateInput: (payload: unknown) => resolveCardPagesInputSchema.parse(payload),
    validateOutput: (value: unknown) => z.array(z.string()).parse(value),
    authorize: (ctx: StorageReadContext, input: ResolveCardPagesInput) =>
      authorizeWorkspaceCaller(ctx, input.workspaceId, input.caller),
    handler: (ctx: StorageReadContext, input: ResolveCardPagesInput) => {
      const card = tryReadCard(ctx.tx, input.goalId, input.cardId)?.record;
      return card ? [...card.designatedKnowledgePages] : [];
    },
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
      const goalThread = readThreadRow(tx, owner, goal.threadId)?.thread;
      const taskThread = readThreadRow(tx, owner, input.threadId)?.thread;
      if (
        !goalThread ||
        !taskThread ||
        !mayReadThreadRecord(goalThread, input.caller) ||
        !mayReadThreadRecord(taskThread, input.caller) ||
        link.turnId !== input.turnId
      )
        throw new StorageOperationRefusalError('not_found');

      const allCards = readCards(tx, link.goalId);
      const allCardsById = new Map(allCards.map((c) => [c.cardId, c]));
      const contentRoot = goalContentRoot(dataRoot, input.workspaceId);
      const availability = makeGoalAvailability(tx, row, goalThread, {
        caller: input.caller,
        contentRoot,
        workspaceWideKnowledgePages: input.readableKnowledgePages,
        cardsById: allCardsById,
      });

      const parent = card.parentCardId
        ? (tryReadCard(tx, link.goalId, card.parentCardId)?.record ?? null)
        : null;
      const parentCard = parent?.disposition === 'proposed' ? null : parent;
      const cardTaskThreads = readTaskLinks(tx, link.goalId)
        .filter((item) => item.cardId === card.cardId)
        .map((item) => item.threadId);
      const availableOwnThreads = [goal.threadId, ...cardTaskThreads].filter(
        availability.isThreadAvailable
      );
      const summaryItem = latestCardSummaryInTx(
        tx,
        input.workspaceId,
        link.goalId,
        card,
        availableOwnThreads
      );
      const decisionItems = activeGoalDecisionsInTx(
        tx,
        input.workspaceId,
        link.goalId,
        availableOwnThreads,
        { line: card.line, cardId: card.cardId }
      );
      const results = goalResults(tx, goal, allCards, undefined, undefined, contentRoot);
      const upstreamInputs: GoalTaskContextPin[] = results.inputs(card, link).map((pin) => {
        const verified = verifyUpstreamInputInTx(tx, input.workspaceId, pin, input.caller, {
          contentRoot,
          cardsById: allCardsById,
          goalThread,
          destination: { output: taskThread, isForEveryMember: false },
        });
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
          designatedKnowledgePages: card.designatedKnowledgePages.map(
            availability.projectKnowledgePage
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
      const goalThread = readThreadRow(tx, owner, threadId)?.thread;
      const output = readThreadRow(tx, owner, outputThreadId)?.thread;
      if (
        !visibleGoalInTx(tx, input, caller) ||
        !goalThread ||
        !output ||
        !mayReadThreadRecord(output, caller) ||
        (output.id !== threadId &&
          (output.threadSource !== 'conversation' || output.parentThreadId !== threadId))
      )
        throw new StorageOperationRefusalError('not_found');
      const available = [
        threadId,
        ...readTaskLinks(tx, goalId).map((link) => link.threadId),
      ].filter((tid) => isThreadAvailableOnGoalInTx(tx, workspaceId, goalThread, tid, caller));
      return activeGoalDecisionsInTx(tx, workspaceId, goalId, available)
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
    validateOutput: (value: unknown): GoalGateProjection =>
      z
        .strictObject({
          isGoalGate: z.boolean(),
          visible: z.boolean(),
          hasUnavailableAttachments: z.boolean(),
          projectedIntent: z.record(z.string(), z.unknown()).nullable(),
        })
        .parse(value),
    authorize: (ctx: StorageReadContext, input: ProjectGateInput) =>
      authorizeWorkspaceCaller(ctx, input.workspaceId, input.caller),
    handler: (ctx: StorageReadContext, input: ProjectGateInput): GoalGateProjection => {
      if (input.toModel && !input.outputThreadId) {
        throw new StorageOperationRefusalError('forbidden');
      }
      const gate = selectGateRow(ctx.tx, input.requestId);
      if (!gate || gate.workspace_id !== input.workspaceId) {
        return {
          isGoalGate: false,
          visible: false,
          hasUnavailableAttachments: false,
          projectedIntent: null,
        };
      }
      const intent = goalIntentOf(gate);
      if (!intent) {
        return {
          isGoalGate: false,
          visible: true,
          hasUnavailableAttachments: false,
          projectedIntent: null,
        };
      }
      const row = readGoal(ctx.tx, { workspaceId: input.workspaceId, goalId: intent.goalId });
      if (!row || row.goal.threadId !== gate.thread_id) {
        return {
          isGoalGate: true,
          visible: false,
          hasUnavailableAttachments: true,
          projectedIntent: null,
        };
      }
      const owner = { kind: 'workspace' as const, workspaceId: input.workspaceId };
      const goalThread = readThreadRow(ctx.tx, owner, row.goal.threadId)?.thread;
      if (!goalThread || !mayReadThreadRecord(goalThread, input.caller)) {
        return {
          isGoalGate: true,
          visible: false,
          hasUnavailableAttachments: false,
          projectedIntent: null,
        };
      }
      const cards = readCards(ctx.tx, row.goal.goalId);
      const cardsById = new Map(cards.map((c) => [c.cardId, c]));
      const contentRoot = goalContentRoot(ctx.dataRoot, input.workspaceId);
      const availability = makeGoalAvailability(ctx.tx, row, goalThread, {
        caller: input.caller,
        contentRoot,
        workspaceWideKnowledgePages: input.readableKnowledgePages,
        cardsById,
      });
      const results = goalResults(ctx.tx, row.goal, cards, undefined, undefined, contentRoot);
      const rawIntent = gate.governed_intent_json
        ? (JSON.parse(gate.governed_intent_json) as Readonly<Record<string, unknown>>)
        : null;
      const { projectedIntent, hasUnavailableAttachments } = availability.projectGoalIntent(
        rawIntent,
        results.verdicts
      );
      return {
        isGoalGate: true,
        visible: true,
        hasUnavailableAttachments,
        projectedIntent,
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
      const owner = { kind: 'workspace' as const, workspaceId: input.workspaceId };
      const goalThread = readThreadRow(ctx.tx, owner, row.goal.threadId)?.thread;
      if (!goalThread || !mayReadThreadRecord(goalThread, input.caller)) {
        throw new StorageOperationRefusalError('not_found');
      }
      const cards = readCards(ctx.tx, row.goal.goalId);
      const cardsById = new Map(cards.map((c) => [c.cardId, c]));
      const contentRoot = goalContentRoot(ctx.dataRoot, input.workspaceId);
      const availability = makeGoalAvailability(ctx.tx, row, goalThread, {
        caller: input.caller,
        contentRoot,
        workspaceWideKnowledgePages: input.readableKnowledgePages,
        cardsById,
      });
      const results = goalResults(ctx.tx, row.goal, cards, undefined, undefined, contentRoot);
      const rawIntent = gate.governed_intent_json
        ? (JSON.parse(gate.governed_intent_json) as Readonly<Record<string, unknown>>)
        : null;
      const { hasUnavailableAttachments } = availability.projectGoalIntent(
        rawIntent,
        results.verdicts
      );
      if (hasUnavailableAttachments) {
        throw new StorageOperationRefusalError('goal_attachment_unavailable', {
          owner: 'History',
          check: 'goal-approval-attachment-available',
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
