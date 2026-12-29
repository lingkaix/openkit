import {
  GoalEntryPayloadSchema,
  responsibleUserIdForActor,
  type Thread,
  ThreadIdSchema,
  TurnIdSchema,
  WorkspaceIdSchema,
} from '@openkit/protocol';
import {
  GOAL_ATTACHMENT_UNAVAILABLE_MESSAGE,
  GoalBoardChangeProposalSchema,
  type GoalCard,
  GoalCompletionCandidateSchema,
  type GoalRecord,
  type GoalUnavailableAttachment,
  type GoalUpstreamInput,
  type GoalView,
  GoalViewSchema,
} from '@openkit/protocol/retained';
import { z } from 'zod';
import { SELECT_GATE_COLUMNS, selectGateRow } from '../history/gate-records.js';
import type { HistoryReader } from '../history/history-events.js';
import { listTurnRows, readItemDigest, readThreadRow } from '../history/history-records.js';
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
  checkGoalBoardInTx,
  latestCardSummaryInTx,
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
import { resolveDelegationResourceInTx } from './goal-delegation.js';
import {
  assertThreadOpenToWholeWorkspaceInTx,
  goalContentRoot,
  goalEvidenceStatusInTx,
  isThreadAvailableOnGoalInTx,
  isThreadOpenToWholeWorkspaceInTx,
  verifyUpstreamInputInTx,
} from './goal-evidence.js';
import { goalResults } from './goal-results.js';
import { returnAllowance } from './goal-retained-v1.js';
import { readTaskWorkState, tryReadTaskForGoalView, visibleGoalInTx } from './goal-task-state.js';

export { visibleGoalInTx };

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

/** Reader context on outward Goal reads: caller, delivery kind (`toModel`), and optional Worker scope. */
export interface GoalReadContext {
  readonly caller: StorageCaller;
  readonly outputThreadId?: string | null | undefined;
  readonly toModel?: boolean | undefined;
  readonly workerTaskScope?: WorkerTaskReadScope | null | undefined;
  readonly signal?: AbortSignal | undefined;
}

export type GoalTaskContextPin =
  | (Extract<GoalUpstreamInput, { kind: 'artifact' }> & {
      readonly readable: true;
      readonly exists: true;
      readonly digestMatches: true;
    })
  | (Extract<GoalUpstreamInput, { kind: 'item' }> & {
      readonly readable: true;
      readonly exists: true;
      readonly digestMatches: true;
      readonly text: string;
      readonly turn: ReturnType<typeof verifyUpstreamInputInTx>['turn'];
    })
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
  readonly card: Pick<
    GoalCard,
    | 'cardId'
    | 'description'
    | 'acceptanceCriteria'
    | 'disposition'
    | 'line'
    | 'wave'
    | 'labels'
    | 'parentCardId'
    | 'dependsOn'
    | 'designatedKnowledgePages'
    | 'revision'
    | 'requirementRevision'
  > & { readonly parentIntent: string | null };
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

const UNAVAILABLE: GoalUnavailableAttachment = {
  kind: 'unavailable',
  message: GOAL_ATTACHMENT_UNAVAILABLE_MESSAGE,
};

const normalizePageId = (pageRef: string): string =>
  pageRef.endsWith('.md') ? pageRef.slice(0, -3) : pageRef;

/**
 * Uniform full-facts availability predicates for one Goal (`A-POL-53`, `A-WRK-37`).
 * Every Workspace member (or every reader of an existing RC8 restricted Goal) receives the exact
 * same availability decisions; narrower or missing attachments project uniformly as unavailable.
 */
function makeGoalAvailability(
  tx: StorageReadTx,
  row: GoalRow,
  goalThread: Thread,
  caller: StorageCaller,
  contentRoot: string | null,
  workspaceWideKnowledgePages: readonly string[] | null,
  cardsById: ReadonlyMap<string, ReturnType<typeof readCards>[number]>,
  results: ReturnType<typeof goalResults>
) {
  const { workspaceId, goalId } = row.goal;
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
  const allowedKnowledgeSet = workspaceWideKnowledgePages
    ? new Set(workspaceWideKnowledgePages)
    : null;
  const isKnowledgePageAvailable = (pageRef: string): boolean => {
    const id = normalizePageId(pageRef);
    return !suppressedPages.has(id) && allowedKnowledgeSet !== null && allowedKnowledgeSet.has(id);
  };

  const isInputAvailable = (input: GoalUpstreamInput): boolean => {
    const v = verifyUpstreamInputInTx(tx, workspaceId, input, caller, {
      cardsById,
      contentRoot,
      goalThread,
    });
    return v.readable && v.exists && v.digestMatches;
  };

  const projectInput = (input: GoalUpstreamInput): GoalCard['upstreamInputs'][number] =>
    isInputAvailable(input) ? input : UNAVAILABLE;

  const projectKnowledgePage = (pageRef: string): string =>
    isKnowledgePageAvailable(pageRef) ? pageRef : GOAL_ATTACHMENT_UNAVAILABLE_MESSAGE;

  const isDelegationResourceAvailable = (resource: unknown): boolean => {
    const resolved = resolveDelegationResourceInTx(tx, workspaceId, goalId, resource);
    return (
      resolved !== null && (resolved.threadId === null || isThreadAvailable(resolved.threadId))
    );
  };

  const acceptedDeliveryOf = (cardId: string) => {
    const result = results.acceptedResult(cardId);
    const verdict = result && results.verdicts.get(result.itemId);
    if (!result || !verdict) return null;
    return {
      itemId: result.itemId,
      threadId: result.threadId,
      turnId: result.attempt.turnId,
      cardRevision: result.attempt.cardRevision,
      requirementRevision: result.attempt.requirementRevision,
      resultRefs: result.resultRefs.map(({ artifactId, artifactVersion, digest }) => ({
        artifactId,
        artifactVersion,
        digest,
      })),
      acceptedBy: verdict.author,
      acceptedAt: verdict.at,
    };
  };

  const projectCompletionCandidate = (
    candidate: z.output<typeof GoalCompletionCandidateSchema>
  ) => {
    let hasUnavailable = false;
    const acceptedCards = candidate.acceptedCards.map((ref) => {
      const item = readItemDigest(tx, ref.deliveryItemId);
      const verdict = results.verdicts.get(ref.deliveryItemId);
      if (
        !item ||
        !isThreadAvailable(item.threadId) ||
        (verdict && !isThreadAvailable(verdict.threadId))
      ) {
        hasUnavailable = true;
        return UNAVAILABLE;
      }
      return ref;
    });
    const evidence = candidate.evidence.map((ev) => {
      if (
        goalEvidenceStatusInTx(tx, { workspaceId }, ev, caller, goalThread).status !== 'available'
      ) {
        hasUnavailable = true;
        return UNAVAILABLE;
      }
      return ev;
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

  const projectGoalIntent = (intent: Readonly<Record<string, unknown>> | null) => {
    if (!intent) return { projectedIntent: {}, hasUnavailableAttachments: true };
    if (intent.operation === BOARD_CHANGE_APPROVAL) {
      const parsed = GoalBoardChangeProposalSchema.safeParse(intent);
      if (!parsed.success) return { projectedIntent: {}, hasUnavailableAttachments: true };
      let hasUnavailableAttachments = false;
      const operations = parsed.data.operations.map((op) => {
        if (op.op !== 'card.create' && op.op !== 'card.edit') return op;
        const upstreamInputs = op.upstreamInputs?.map((pin) => {
          const p = projectInput(pin);
          if (p.kind === 'unavailable') hasUnavailableAttachments = true;
          return p;
        });
        const designatedKnowledgePages = op.designatedKnowledgePages?.map((pageRef) => {
          if (!isKnowledgePageAvailable(pageRef)) {
            hasUnavailableAttachments = true;
            return GOAL_ATTACHMENT_UNAVAILABLE_MESSAGE;
          }
          return pageRef;
        });
        return {
          ...op,
          ...(upstreamInputs !== undefined ? { upstreamInputs } : {}),
          ...(designatedKnowledgePages !== undefined ? { designatedKnowledgePages } : {}),
        };
      });
      return {
        hasUnavailableAttachments,
        projectedIntent: { ...parsed.data, operations },
      };
    }
    if (intent.operation === COMPLETION_ACCEPTANCE) {
      const parsed = GoalCompletionCandidateSchema.safeParse(intent.candidate);
      if (!parsed.success) return { projectedIntent: {}, hasUnavailableAttachments: true };
      const { hasUnavailable, projected } = projectCompletionCandidate(parsed.data);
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
    acceptedDeliveryOf,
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
      if (mention.kind !== 'person')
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
      return {
        ...source,
        state: 'received',
        ...(readable.has(receipt.recipientThreadId)
          ? { recipientAgentId: receipt.recipientAgentId }
          : {}),
      };
    }
    return { ...source, state: receipt.state === 'queued' ? 'waiting' : receipt.state };
  });
}

function workerVisibleCards(
  cardsById: ReadonlyMap<string, ReturnType<typeof readCards>[number]>,
  scope: WorkerTaskReadScope | null
): ReadonlySet<string> | undefined {
  if (!scope) return undefined;
  const set = new Set<string>([scope.cardId]);
  const own = cardsById.get(scope.cardId);
  if (!own) return set;
  for (const cid of verifiedCardPath(cardsById, own.cardId) ?? []) {
    const ancestor = cardsById.get(cid);
    if (ancestor && (cid === own.cardId || ancestor.disposition !== 'proposed')) set.add(cid);
  }
  for (const cid of [...own.dependsOn, ...own.replacedBy]) {
    if (cardsById.has(cid)) set.add(cid);
  }
  return set;
}

/**
 * Single uniform Goal view projection (`A-WRK-37`).
 * Computes board state once and projects every field explicitly (zero spreads of stored records).
 * Every Workspace member receives the identical board; leaf Workers are narrowed to `workerTaskScope`.
 */
export function projectGoalInTx(
  tx: StorageReadTx,
  row: GoalRow | null,
  options: {
    readonly caller: StorageCaller;
    readonly contentRoot?: string | null | undefined;
    readonly inputAt?: { readonly cardId: string; readonly revision: number } | undefined;
    readonly toModel?: boolean | undefined;
    readonly readableKnowledgePages?: readonly string[] | null | undefined;
    readonly workerTaskScope?: WorkerTaskReadScope | null | undefined;
    readonly execution?:
      | Pick<HistoryReader, 'coreTx' | 'nanohostTx' | 'nanohostUnavailable' | 'dataRoot' | 'now'>
      | undefined;
  }
): GoalView {
  const {
    caller,
    contentRoot = null,
    inputAt,
    toModel = false,
    readableKnowledgePages = null,
    workerTaskScope = null,
    execution,
  } = options;
  if (!row && inputAt) throw new StorageOperationRefusalError('not_found');
  if (!row) return { goal: null, cards: [], tasks: [], requests: [] };

  const { goal } = row;
  const { workspaceId, threadId, goalId } = goal;
  const owner = { kind: 'workspace' as const, workspaceId };
  const goalThread = readThreadRow(tx, owner, threadId)?.thread;
  if (!goalThread || !mayReadThreadRecord(goalThread, caller))
    throw new StorageOperationRefusalError('not_found');

  const rawCards = readCards(tx, goalId);
  const rawCardsById = new Map(rawCards.map((card) => [card.cardId, card]));
  const links = readTaskLinks(tx, goalId);
  const results = goalResults(tx, goal, rawCards, links, undefined, contentRoot, {
    goalThread,
    caller,
  });
  const availability = makeGoalAvailability(
    tx,
    row,
    goalThread,
    caller,
    contentRoot,
    readableKnowledgePages,
    rawCardsById,
    results
  );
  const visibleCardIds = workerVisibleCards(rawCardsById, workerTaskScope);
  const projectedBoard = checkGoalBoardInTx(tx, row, Date.now(), {
    cards: rawCards,
    cardsById: rawCardsById,
    allLinks: links,
    results,
    visibleCardIds,
    isThreadAvailable: availability.isThreadAvailable,
    isAcceptedAvailable: (cid) =>
      (!visibleCardIds || visibleCardIds.has(cid)) && availability.acceptedDeliveryOf(cid) !== null,
    isInputAvailable: availability.isInputAvailable,
    isKnowledgePageAvailable: availability.isKnowledgePageAvailable,
    execution,
  });

  const projectDeliveryId = (deliveryItemId: string | null): string | null => {
    if (deliveryItemId === null) return null;
    const item = readItemDigest(tx, deliveryItemId);
    return item && availability.isThreadAvailable(item.threadId) ? deliveryItemId : null;
  };

  const projectedDisposition =
    goal.disposition?.kind === 'accepted'
      ? {
          kind: 'accepted' as const,
          at: goal.disposition.at,
          actorId: goal.disposition.actorId,
          pendingRequestId: goal.disposition.pendingRequestId,
          candidate: availability.projectCompletionCandidate(goal.disposition.candidate).projected,
        }
      : goal.disposition;

  const inputsAtRevision = inputAt
    ? (() => {
        if (visibleCardIds && !visibleCardIds.has(inputAt.cardId))
          throw new StorageOperationRefusalError('not_found');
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
      })()
    : undefined;

  const tasks = projectedBoard.visibleLinks.map((link) => {
    const thread = readThreadRow(tx, owner, link.threadId)?.thread;
    const turns = thread
      ? listTurnRows(tx, owner, link.threadId, -1, -1).flatMap(({ turn }) =>
          turn.agentId ? [turn] : []
        )
      : [];
    return {
      goalId: link.goalId,
      cardId: link.cardId,
      threadId: link.threadId,
      taskSequence: link.taskSequence,
      cardRevision: link.cardRevision,
      intentRevision: link.intentRevision,
      role: link.role,
      deliveryItemId: projectDeliveryId(link.deliveryItemId),
      requirementRevision: link.requirementRevision,
      cadenceTickAt: link.cadenceTickAt,
      missing: !thread,
      agentId: turns.at(-1)?.agentId ?? null,
      admittedAt: turns[0]?.startedAt ?? null,
      turns: turns.map(({ id, status, completedAt }) => {
        const attempt = results.attempts.get(id)?.attempt;
        const delivery = results.delivery(id);
        return {
          turnId: id,
          status,
          completedAt: completedAt ?? null,
          ...(attempt
            ? {
                attempt: {
                  turnId: attempt.turnId,
                  continuesTurnId: attempt.continuesTurnId,
                  dependencies: attempt.dependencies.flatMap((dep) => {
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
                  }),
                  taskSequence: attempt.taskSequence,
                  cardRevision: attempt.cardRevision,
                  intentRevision: attempt.intentRevision,
                  role: attempt.role,
                  deliveryItemId: projectDeliveryId(attempt.deliveryItemId),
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
                  resultRefs: delivery.resultRefs.map(
                    ({ artifactId, artifactVersion, digest }) => ({
                      artifactId,
                      artifactVersion,
                      digest,
                    })
                  ),
                },
              }
            : {}),
        };
      }),
    };
  });

  const filterIds = (ids: readonly string[]) =>
    visibleCardIds ? ids.filter((cid) => visibleCardIds.has(cid)) : [...ids];
  const cards = rawCards.flatMap((card) =>
    visibleCardIds && !visibleCardIds.has(card.cardId)
      ? []
      : [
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
            parentCardId:
              card.parentCardId !== null &&
              (!visibleCardIds || visibleCardIds.has(card.parentCardId))
                ? card.parentCardId
                : null,
            dependsOn: filterIds(card.dependsOn),
            replacedBy: filterIds(card.replacedBy),
            claimedScopes: card.claimedScopes.map(({ resourceId, path }) => ({ resourceId, path })),
            startAt: card.startAt,
            dueAt: card.dueAt,
            dueAtRequired: card.dueAtRequired,
            upstreamInputs: card.upstreamInputs.map(availability.projectInput),
            designatedKnowledgePages: card.designatedKnowledgePages.map(
              availability.projectKnowledgePage
            ),
            acceptedDelivery: availability.acceptedDeliveryOf(card.cardId),
            ...(card.stopping !== undefined ? { stopping: card.stopping } : {}),
            createdAt: card.createdAt,
            updatedAt: card.updatedAt,
          },
        ]
  );

  const requests = workerTaskScope
    ? []
    : tx
        .all<StoredGateRow>(
          `SELECT ${SELECT_GATE_COLUMNS} FROM pending_requests
           WHERE workspace_id = ? AND thread_id = ? AND json_extract(governed_intent_json, '$.goalId') = ?
           ORDER BY created_at, request_id`,
          workspaceId,
          threadId,
          goalId
        )
        .map((gate) => {
          const intent = gate.governed_intent_json
            ? (JSON.parse(gate.governed_intent_json) as Readonly<Record<string, unknown>>)
            : null;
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
            exactIntent: availability.projectGoalIntent(intent).projectedIntent,
          };
        });

  const conversationThreadIds = workerTaskScope
    ? []
    : readGoalConversationThreadIds(tx, threadId).filter(availability.isThreadAvailable);

  const mentions =
    caller.kind === 'user' && !toModel && !workerTaskScope
      ? senderMentions(
          tx,
          goal,
          results.entries.filter((entry) => availability.isThreadAvailable(entry.threadId)),
          tasks,
          links,
          caller.userId
        )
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

  let cleanupSummary: GoalView['cleanupSummary'];
  if (!workerTaskScope && goal.disposition?.kind === 'failed') {
    const unresolvedTasks = [];
    let hasUnreadableTask = false;
    for (const { threadId: tid } of links) {
      const taskRead = tryReadTaskForGoalView(tx, workspaceId, tid);
      if (!taskRead.ok) {
        hasUnreadableTask = true;
      } else if (taskRead.task.fact.cleanup_unresolved) {
        unresolvedTasks.push(taskRead.task);
      }
    }
    const storedIds = goal.disposition.unresolvedIds ?? [];
    const unconfirmedWorkerCount =
      unresolvedTasks.length > 0 ? unresolvedTasks.length : storedIds.length > 0 ? 1 : 0;
    if (unconfirmedWorkerCount > 0) {
      const cancelAudit = tx.get<{ actorJson: string | null; createdAt: string }>(
        `SELECT actor_json AS actorJson, created_at AS createdAt FROM audit_events
         WHERE action = 'goal.cancel' AND resource = ?
         ORDER BY created_at DESC, audit_event_id DESC LIMIT 1`,
        goalId
      );
      let requestedEnd: 'cancelled' | 'accepted' | 'failed' | undefined;
      let requestedByActorId: string | undefined;
      let requestedAt: string | undefined;
      if (cancelAudit?.actorJson) {
        try {
          const parsedActor = JSON.parse(cancelAudit.actorJson) as {
            kind?: unknown;
            id?: unknown;
          };
          if (parsedActor.kind === 'user' && typeof parsedActor.id === 'string') {
            requestedEnd = 'cancelled';
            requestedByActorId = parsedActor.id;
            requestedAt = cancelAudit.createdAt;
          }
        } catch {
          // Damaged audit actor must never fail an authorized Goal read (Condition 6).
        }
      }
      if (!requestedEnd) {
        const approvedCompletion = tx.get<{ actorId: string | null; updatedAt: string }>(
          `SELECT deciding_actor_id AS actorId, updated_at AS updatedAt FROM pending_requests
           WHERE workspace_id = ? AND thread_id = ? AND state = 'resolved' AND ending IS NULL
             AND kind = 'approval' AND resolution = 'granted'
             AND json_extract(governed_intent_json, '$.operation') = ?
             AND json_extract(governed_intent_json, '$.goalId') = ?
           ORDER BY updated_at DESC, request_id DESC LIMIT 1`,
          workspaceId,
          threadId,
          COMPLETION_ACCEPTANCE,
          goalId
        );
        if (approvedCompletion?.actorId) {
          requestedEnd = 'accepted';
          requestedByActorId = approvedCompletion.actorId;
          requestedAt = approvedCompletion.updatedAt;
        }
      }
      const barrierReader: HistoryReader = { tx, ...execution, owner, contentRoot };
      const cleanupStillHeld =
        hasUnreadableTask ||
        unresolvedTasks.length === 0 ||
        unresolvedTasks.some(
          (task) =>
            readTaskWorkState(barrierReader, task, {
              onProofUnavailable: 'unknown',
              includeExecutionForTerminal: true,
            }).hasHeldClaims
        );
      cleanupSummary = {
        unconfirmedWorkerCount,
        ...(requestedEnd ? { requestedEnd } : {}),
        ...(requestedByActorId ? { requestedByActorId } : {}),
        ...(requestedAt ? { requestedAt } : {}),
        cleanupStillHeld,
      };
    }
  }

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
      intentHistory: goal.intentHistory.map((entry) => ({
        revision: entry.revision,
        intent: entry.intent,
        actorId: entry.actorId,
        at: entry.at,
        commandRequestId: entry.commandRequestId,
        delegation:
          entry.delegation !== null &&
          !workerTaskScope &&
          entry.delegation.scope.resources.every(availability.isDelegationResourceAvailable)
            ? entry.delegation
            : null,
        ...(entry.reason !== undefined ? { reason: entry.reason } : {}),
      })),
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
    ...(cleanupSummary ? { cleanupSummary } : {}),
    board: { cardStates: projectedBoard.cardStates, issues: projectedBoard.issues },
  });
}

function projectGateIntentForRow(
  ctx: StorageReadContext,
  row: GoalRow,
  goalThread: Thread,
  gate: StoredGateRow,
  caller: StorageCaller,
  readableKnowledgePages: readonly string[] | null
) {
  const cards = readCards(ctx.tx, row.goal.goalId);
  const contentRoot = goalContentRoot(ctx.dataRoot, row.goal.workspaceId);
  const results = goalResults(ctx.tx, row.goal, cards, undefined, undefined, contentRoot, {
    goalThread,
    caller,
  });
  const availability = makeGoalAvailability(
    ctx.tx,
    row,
    goalThread,
    caller,
    contentRoot,
    readableKnowledgePages,
    new Map(cards.map((c) => [c.cardId, c])),
    results
  );
  const rawIntent = gate.governed_intent_json
    ? (JSON.parse(gate.governed_intent_json) as Readonly<Record<string, unknown>>)
    : null;
  return availability.projectGoalIntent(rawIntent);
}

const id = z.string().min(1).max(160);
const callerField = z.unknown().transform(parseStorageCaller);
const pagesField = z.array(z.string()).nullable();
const decisionViewSchema = z.array(GoalEntryPayloadSchema.options[1].extend({ itemId: id }));
const resolvedGoalSchema = z
  .strictObject({
    goalId: id,
    threadId: ThreadIdSchema,
    isOpenToWorkspace: z.boolean(),
    cardPages: z.array(z.string()).optional(),
  })
  .nullable();
const gateProjectionSchema = z.strictObject({
  isGoalGate: z.boolean(),
  visible: z.boolean(),
  hasUnavailableAttachments: z.boolean(),
  projectedIntent: z.record(z.string(), z.unknown()).nullable(),
});

function readerOp<I extends z.ZodType<{ workspaceId: string; caller: StorageCaller }>, O>(
  op: `history.goal.reader.${string}`,
  inputSchema: I,
  validateOutput: (value: unknown) => O,
  handler: (ctx: StorageReadContext, input: z.output<I>) => O,
  authMode: 'workspace' | 'workspace-or-core' | 'core-only' = 'workspace',
  options?: {
    readonly readsCore?: true | undefined;
    readonly readsNanoHost?: 'optional' | undefined;
  }
) {
  return {
    kind: 'read' as const,
    op,
    families: ['workspace'] as const,
    ...(options?.readsCore ? { readsCore: true as const } : {}),
    ...(options?.readsNanoHost ? { readsNanoHost: options.readsNanoHost } : {}),
    bindSubject: (input: z.output<I>) => `workspace:${input.workspaceId}`,
    validateInput: (payload: unknown) => inputSchema.parse(payload),
    validateOutput,
    authorize: (ctx: StorageReadContext, input: z.output<I>) => {
      if (authMode === 'core-only') {
        return input.caller.kind === 'core'
          ? { allowed: true as const, grant: input.caller }
          : { allowed: false as const, refusal: 'forbidden' as const };
      }
      if (authMode === 'workspace-or-core' && input.caller.kind === 'core') {
        return { allowed: true as const, grant: input.caller };
      }
      return authorizeWorkspaceCaller(ctx, input.workspaceId, input.caller);
    },
    handler,
  };
}

/** Storage read operations for the single Goal reader. Registered in `storage-operations/history.ts`. */
export const goalReaderOperations = defineOwnerStorageOperations('History', {
  resolve: readerOp(
    'history.goal.reader.resolve',
    z.strictObject({
      workspaceId: WorkspaceIdSchema,
      threadId: ThreadIdSchema,
      forTask: z.boolean().optional(),
      cardId: id.optional(),
      caller: callerField,
    }),
    (v) => resolvedGoalSchema.parse(v),
    (ctx, input) => {
      const link = input.forTask ? readTaskLink(ctx.tx, input.threadId) : null;
      const row = input.forTask
        ? link
          ? readGoal(ctx.tx, { workspaceId: input.workspaceId, goalId: link.goalId })
          : null
        : visibleGoalInTx(ctx.tx, input, input.caller);
      if (!row) return null;
      const resolvedCardId = input.cardId ?? link?.cardId;
      const cardPages = resolvedCardId
        ? [
            ...(tryReadCard(ctx.tx, row.goal.goalId, resolvedCardId)?.record
              .designatedKnowledgePages ?? []),
          ]
        : undefined;
      return {
        goalId: row.goal.goalId,
        threadId: row.goal.threadId,
        isOpenToWorkspace: isThreadOpenToWholeWorkspaceInTx(
          ctx.tx,
          input.workspaceId,
          row.goal.threadId,
          input.caller
        ),
        ...(cardPages !== undefined ? { cardPages } : {}),
      };
    },
    'workspace-or-core'
  ),

  read: readerOp(
    'history.goal.reader.read',
    z.strictObject({
      workspaceId: WorkspaceIdSchema,
      threadId: ThreadIdSchema,
      goalId: id.optional(),
      inputAt: z.strictObject({ cardId: id, revision: z.int().nonnegative() }).optional(),
      toModel: z.boolean().optional(),
      readableKnowledgePages: pagesField,
      workerTaskScope: z
        .strictObject({ cardId: id, threadId: ThreadIdSchema })
        .nullable()
        .optional(),
      caller: callerField,
    }),
    (v) => GoalViewSchema.parse(v),
    (ctx, input) =>
      projectGoalInTx(ctx.tx, visibleGoalInTx(ctx.tx, input, input.caller), {
        caller: input.caller,
        contentRoot: goalContentRoot(ctx.dataRoot, input.workspaceId),
        inputAt: input.inputAt,
        toModel: input.toModel,
        readableKnowledgePages: input.readableKnowledgePages,
        workerTaskScope: input.workerTaskScope ?? null,
        execution: {
          coreTx: ctx.coreTx,
          nanohostTx: ctx.nanohostTx,
          nanohostUnavailable: ctx.nanohostUnavailable,
          dataRoot: ctx.dataRoot,
          now: ctx.now,
        },
      }),
    'workspace',
    { readsCore: true, readsNanoHost: 'optional' }
  ),

  taskContext: readerOp(
    'history.goal.reader.task-context',
    z.strictObject({
      workspaceId: WorkspaceIdSchema,
      threadId: ThreadIdSchema,
      turnId: TurnIdSchema,
      readableKnowledgePages: pagesField,
      caller: callerField,
    }),
    (v): GoalTaskContextView | null => v as GoalTaskContextView | null,
    ({ tx, dataRoot }, input) => {
      const link = readTaskLink(tx, input.threadId);
      const row = link && readGoal(tx, { workspaceId: input.workspaceId, goalId: link.goalId });
      const card = link && tryReadCard(tx, link.goalId, link.cardId)?.record;
      if (!link || !row || !card) return null;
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
      if (input.caller.kind === 'user') {
        assertThreadOpenToWholeWorkspaceInTx(
          tx,
          input.workspaceId,
          goal.threadId,
          input.caller,
          'goal-task-goal'
        );
        assertThreadOpenToWholeWorkspaceInTx(
          tx,
          input.workspaceId,
          taskThread.id,
          input.caller,
          'goal-task-thread'
        );
      }

      const allCards = readCards(tx, link.goalId);
      const allCardsById = new Map(allCards.map((c) => [c.cardId, c]));
      const allLinks = readTaskLinks(tx, link.goalId);
      const contentRoot = goalContentRoot(dataRoot, input.workspaceId);
      const canonicalResults = goalResults(tx, goal, allCards, allLinks, undefined, contentRoot);
      const availableResults = goalResults(tx, goal, allCards, allLinks, undefined, contentRoot, {
        goalThread,
        caller: input.caller,
      });
      const availability = makeGoalAvailability(
        tx,
        row,
        goalThread,
        input.caller,
        contentRoot,
        input.readableKnowledgePages,
        allCardsById,
        availableResults
      );
      const parent = card.parentCardId
        ? (tryReadCard(tx, link.goalId, card.parentCardId)?.record ?? null)
        : null;
      const parentCard = parent?.disposition === 'proposed' ? null : parent;
      const availableOwnThreads = [
        goal.threadId,
        ...allLinks.filter((item) => item.cardId === card.cardId).map((item) => item.threadId),
      ].filter(availability.isThreadAvailable);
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
      const unavailableDepDeliveryIds = new Set(
        link.dependencies
          .filter((dep) => availability.acceptedDeliveryOf(dep.cardId) === null)
          .map((dep) => dep.deliveryItemId)
      );
      const upstreamInputs: GoalTaskContextPin[] = canonicalResults
        .inputs(card, link)
        .map((pin) => {
          if (
            (pin.kind === 'item' && unavailableDepDeliveryIds.has(pin.itemId)) ||
            (pin.kind === 'artifact' &&
              pin.sourceDeliveryItemId !== null &&
              unavailableDepDeliveryIds.has(pin.sourceDeliveryItemId))
          ) {
            return {
              kind: 'unavailable',
              sourceKind: pin.kind,
              readable: false,
              exists: false,
              digestMatches: false,
            };
          }
          const v = verifyUpstreamInputInTx(tx, input.workspaceId, pin, input.caller, {
            contentRoot,
            cardsById: allCardsById,
            goalThread,
            reviewThreadId: taskThread.id,
          });
          const unavailable: GoalTaskContextPin = {
            kind: 'unavailable',
            sourceKind: pin.kind,
            readable: false,
            exists: v.exists,
            digestMatches: v.digestMatches,
          };
          if (!v.readable || !v.exists || !v.digestMatches) return unavailable;
          if (pin.kind === 'artifact')
            return { ...pin, readable: true, exists: true, digestMatches: true };
          return v.text === null || !v.turn
            ? unavailable
            : {
                ...pin,
                readable: true,
                exists: true,
                digestMatches: true,
                text: v.text,
                turn: v.turn,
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
    'workspace-or-core'
  ),

  decisions: readerOp(
    'history.goal.reader.decisions',
    z.strictObject({
      workspaceId: WorkspaceIdSchema,
      threadId: ThreadIdSchema,
      goalId: id,
      outputThreadId: ThreadIdSchema,
      caller: callerField,
    }),
    (v) => decisionViewSchema.parse(v),
    ({ tx }, input) => {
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
    }
  ),

  projectGate: readerOp(
    'history.goal.reader.project-gate',
    z.strictObject({
      workspaceId: WorkspaceIdSchema,
      requestId: id,
      readableKnowledgePages: pagesField,
      caller: callerField,
    }),
    (v): GoalGateProjection => gateProjectionSchema.parse(v),
    (ctx, input): GoalGateProjection => {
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
      const goalThread =
        row && row.goal.threadId === gate.thread_id
          ? readThreadRow(
              ctx.tx,
              { kind: 'workspace', workspaceId: input.workspaceId },
              row.goal.threadId
            )?.thread
          : undefined;
      if (!row || !goalThread || !mayReadThreadRecord(goalThread, input.caller)) {
        return {
          isGoalGate: true,
          visible: false,
          hasUnavailableAttachments: !row || row.goal.threadId !== gate.thread_id,
          projectedIntent: null,
        };
      }
      const { projectedIntent, hasUnavailableAttachments } = projectGateIntentForRow(
        ctx,
        row,
        goalThread,
        gate,
        input.caller,
        input.readableKnowledgePages
      );
      return { isGoalGate: true, visible: true, hasUnavailableAttachments, projectedIntent };
    }
  ),

  approvable: readerOp(
    'history.goal.reader.approvable',
    z.strictObject({
      workspaceId: WorkspaceIdSchema,
      pendingRequestId: id,
      readableKnowledgePages: pagesField,
      caller: callerField,
    }),
    (v) => z.null().parse(v),
    (ctx, input) => {
      const gate = selectGateRow(ctx.tx, input.pendingRequestId);
      const intent = gate && gate.workspace_id === input.workspaceId ? goalIntentOf(gate) : null;
      if (!gate || !intent) throw new StorageOperationRefusalError('not_found');
      const loaded = readGoal(ctx.tx, { workspaceId: input.workspaceId, goalId: intent.goalId });
      const goalThread =
        loaded && loaded.goal.threadId === gate.thread_id
          ? readThreadRow(
              ctx.tx,
              { kind: 'workspace', workspaceId: input.workspaceId },
              loaded.goal.threadId
            )?.thread
          : undefined;
      if (!loaded || !goalThread || !mayReadThreadRecord(goalThread, input.caller)) {
        throw new StorageOperationRefusalError('not_found');
      }
      if (
        projectGateIntentForRow(
          ctx,
          loaded,
          goalThread,
          gate,
          input.caller,
          input.readableKnowledgePages
        ).hasUnavailableAttachments
      ) {
        throw new StorageOperationRefusalError('goal_attachment_unavailable', {
          owner: 'History',
          check: 'goal-approval-attachment-available',
          stage: 'read',
        });
      }
      requireApprovableGoalRequest(ctx.tx, gate, intent, input.caller, ctx.dataRoot);
      return null;
    }
  ),

  verifyHandoff: readerOp(
    'history.goal.reader.verify-handoff',
    z.strictObject({
      workspaceId: WorkspaceIdSchema,
      threadId: ThreadIdSchema,
      goalId: id,
      expectedUserId: id,
      expectedIntent: z.string(),
      caller: callerField,
    }),
    (v) => z.enum(['ours', 'absent', 'other']).parse(v),
    ({ tx }, input) => {
      const owner = { kind: 'workspace' as const, workspaceId: input.workspaceId };
      if (!readThreadRow(tx, owner, input.threadId)) return 'absent' as const;
      const row = readGoal(tx, { workspaceId: input.workspaceId, goalId: input.goalId });
      if (!row || row.goal.threadId !== input.threadId) return 'other' as const;
      return row.goal.responsibleUserId === input.expectedUserId &&
        row.goal.intentHistory[0]?.intent === input.expectedIntent
        ? ('ours' as const)
        : ('other' as const);
    },
    'core-only'
  ),
});
