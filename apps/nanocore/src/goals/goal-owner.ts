import { PolicyResourceV1Schema, responsibleUserIdForActor } from '@openkit/protocol';
import {
  GoalBoardChangeProposalSchema,
  GoalCompletionCandidateSchema,
  type GoalRecord,
  type GoalUpstreamInput,
  type GoalView,
  GoalViewSchema,
} from '@openkit/protocol/retained';
import type { z } from 'zod';
import type { Actor } from '../auth/identity.js';
import { findCapabilityCallByIdInTx } from '../capability/gateway-storage.js';
import { artifactOriginThread } from '../history/artifact-version-records.js';
import { rowToGateRecord } from '../history/gate.js';
import { SELECT_GATE_COLUMNS } from '../history/gate-records.js';
import {
  listTurnRows,
  readItemDigest,
  readThreadRow,
  readTurnRow,
} from '../history/history-records.js';
import { mayUseThreadForDestination } from '../history/source-lineage-read.js';
import {
  StorageOperationRefusalError,
  type StorageReadTx,
} from '../storage/core-write-operation-table.js';
import { type GoalRow, readGoal } from '../storage/lifecycle-bindings-agents.js';
import type { StoredGateRow } from '../storage/lifecycle-bindings-history.js';
import { mayReadThreadRecord, type StorageCaller } from '../storage/storage-caller.js';
import { readAgentDeliveriesInTx } from '../turns/agent-delivery-operations.js';
import { computeCanonicalGoalBoard, projectGoalBoard } from './goal-board-check.js';
import {
  mentionOccurrenceId,
  readGoalConversationThreadIds,
  type readTaskLinks,
} from './goal-cards.js';
import { artifactHeadInfo, verifyUpstreamInputInTx } from './goal-evidence.js';
import type { goalResults } from './goal-results.js';
import { returnAllowance } from './goal-retained-v1.js';

export interface GoalAddress {
  workspaceId: string;
  threadId: string;
  goalId?: string | undefined;
}
export function visibleGoal(tx: StorageReadTx, address: GoalAddress, caller: StorageCaller) {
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

const normalizeKnowledgePageId = (pageRef: string): string =>
  pageRef.endsWith('.md') ? pageRef.slice(0, -3) : pageRef;

/** Join existing receipts once, only for entries the sender may still see. */
function senderMentions(
  tx: StorageReadTx,
  goal: Pick<GoalRecord, 'workspaceId' | 'threadId'>,
  entries: ReturnType<typeof goalResults>['entries'],
  tasks: GoalView['tasks'],
  links: readonly ReturnType<typeof readTaskLinks>[number][],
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
    // A hidden or missing holder cannot prove that the role is vacant.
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

/** The Goal view projects stored records and derived board status under caller audience checks. */
export function projectGoal(
  tx: StorageReadTx,
  row: GoalRow | null,
  caller: StorageCaller,
  contentRoot: string | null = null,
  inputAt?: { cardId: string; revision: number },
  outputThreadId?: string
): GoalView {
  if (!row && inputAt) throw new StorageOperationRefusalError('not_found');
  if (!row) return { goal: null, cards: [], tasks: [], requests: [] };
  const { goal } = row;
  const { workspaceId, threadId, goalId } = goal;
  const owner = { kind: 'workspace' as const, workspaceId };
  const output = outputThreadId ? readThreadRow(tx, owner, outputThreadId)?.thread : undefined;
  if (outputThreadId && (!output || !mayReadThreadRecord(output, caller)))
    throw new StorageOperationRefusalError('not_found');
  const destination = output ? { output, isForEveryMember: false } : undefined;
  const canReadThread = (tid: string): boolean => {
    const t = readThreadRow(tx, owner, tid)?.thread;
    return !!t && mayUseThreadForDestination(t, caller, destination ?? {});
  };
  if (!canReadThread(threadId)) throw new StorageOperationRefusalError('not_found');

  // Compute canonical board state once against the full board, then project for this reader.
  const canonical = computeCanonicalGoalBoard(tx, row, Date.now(), contentRoot);
  const projectedBoard = projectGoalBoard(tx, canonical, { caller, destination });
  const { cards: rawCards, cardsById: rawCardsById, allLinks: links, results } = canonical;
  const visible = projectedBoard.visibleLinks;

  let goalDetailsWithheld = projectedBoard.goalDetailsWithheld;
  const cardWithheld = new Set<string>(projectedBoard.withheldCardIds);
  const markCardWithheld = (cardId: string) => {
    cardWithheld.add(cardId);
    goalDetailsWithheld = true;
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
    candidate: z.output<typeof GoalCompletionCandidateSchema>
  ): boolean => {
    for (const ref of candidate.acceptedCards) {
      const item = readItemDigest(tx, ref.deliveryItemId);
      if (!item || !canReadThread(item.threadId)) return false;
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

  // Withhold an entire protected delegation whenever any named resource is outside reader audience.
  const projectedIntentHistory = goal.intentHistory.map((entry) => {
    if (!entry.delegation) return entry;
    if (entry.delegation.scope.resources.every(canReadDelegationResource)) return entry;
    goalDetailsWithheld = true;
    return { ...entry, delegation: null };
  });

  // Withhold the entire accepted completion candidate when any cited delivery or evidence is protected.
  let projectedDisposition = goal.disposition;
  if (goal.disposition?.kind === 'accepted') {
    if (!canReadCompletionCandidate(goal.disposition.candidate)) {
      goalDetailsWithheld = true;
      projectedDisposition = {
        ...goal.disposition,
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

  const suppressedPages = new Set(
    tx
      .all<{ page_id: string }>('SELECT page_id FROM notebook_suppressions WHERE lifted_at IS NULL')
      .map((entry) => entry.page_id)
  );
  const mayShowPageInTx = (pageRef: string): boolean =>
    !suppressedPages.has(normalizeKnowledgePageId(pageRef));

  const mayReadInput = (input: GoalUpstreamInput) => {
    const verified = verifyUpstreamInputInTx(tx, workspaceId, input, caller, {
      cardsById: rawCardsById,
      ...(destination ? { destination } : {}),
      contentRoot,
    });
    return verified.readable && verified.exists && verified.digestMatches;
  };
  const inputsAtRevision = (() => {
    if (!inputAt) return undefined;
    const card = rawCardsById.get(inputAt.cardId);
    if (!card || inputAt.revision > card.revision)
      throw new StorageOperationRefusalError('not_found');
    // Select the closed interval first. An empty or hidden set never falls back to a different revision.
    const snapshot = card.inputRevisions.find(
      ({ throughRevision }) => inputAt.revision <= throughRevision
    );
    const sourceInputs = (snapshot ?? card).upstreamInputs;
    const visibleInputs = sourceInputs.filter(mayReadInput);
    if (visibleInputs.length < sourceInputs.length) markCardWithheld(inputAt.cardId);
    return { ...inputAt, upstreamInputs: visibleInputs };
  })();

  const board = { cardStates: projectedBoard.cardStates, issues: projectedBoard.issues };

  const tasks = visible.flatMap((link) => {
    const thread = readThreadRow(tx, owner, link.threadId)?.thread;
    if (!mayReadThreadRecord(thread ?? { id: link.threadId, owner }, caller)) return [];
    const turns = thread
      ? listTurnRows(tx, owner, link.threadId, -1, -1).flatMap(({ turn }) =>
          // Core shows the end of open requests in a Turn of its own. No Worker ran it.
          turn.agentId ? [turn] : []
        )
      : [];
    const latestAgentId = turns.at(-1)?.agentId ?? null;
    return [
      {
        ...link,
        missing: !thread,
        agentId: latestAgentId,
        admittedAt: turns[0]?.startedAt ?? null,
        turns: turns.map(({ id, status, completedAt }) => {
          const attempt = results.attempts.get(id)?.attempt;
          const delivery = results.delivery(id);
          const visibleDependencies = attempt
            ? attempt.dependencies.filter((dep) => {
                const source = readItemDigest(tx, dep.deliveryItemId);
                return !!source && canReadThread(source.threadId);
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
                    ...attempt,
                    dependencies: visibleDependencies,
                  },
                }
              : {}),
            ...(results.unreadable.has(id) ? { deliveryUnreadable: true as const } : {}),
            ...(delivery
              ? {
                  delivery: {
                    itemId: delivery.itemId,
                    digest: delivery.digest,
                    resultRefs: delivery.resultRefs,
                  },
                }
              : {}),
          };
        }),
      },
    ];
  });

  const cards = rawCards.map(({ inputRevisions: _history, ...card }) => {
    // Establish canonical acceptance on the full board first, then withhold if its producing
    // Thread or verdict Thread is outside reader audience. Never fall back to an older result.
    const result = results.acceptedResult(card.cardId);
    const verdict = result && results.verdicts.get(result.itemId);
    const canSeeAccepted =
      !!result && !!verdict && canReadThread(result.threadId) && canReadThread(verdict.threadId);
    if (result && !canSeeAccepted) markCardWithheld(card.cardId);
    const acceptedDelivery = canSeeAccepted
      ? {
          itemId: result.itemId,
          threadId: result.threadId,
          turnId: result.attempt.turnId,
          cardRevision: result.attempt.cardRevision,
          requirementRevision: result.attempt.requirementRevision,
          resultRefs: result.resultRefs,
          acceptedBy: verdict.author,
          acceptedAt: verdict.at,
        }
      : null;
    // Point 25: an input never widens who may read it; withhold unreadable or missing inputs.
    const upstreamInputs = card.upstreamInputs.filter(mayReadInput);
    if (upstreamInputs.length < card.upstreamInputs.length) markCardWithheld(card.cardId);
    const designatedKnowledgePages = card.designatedKnowledgePages.filter(mayShowPageInTx);
    if (designatedKnowledgePages.length < card.designatedKnowledgePages.length)
      markCardWithheld(card.cardId);
    return {
      ...card,
      acceptedDelivery,
      upstreamInputs,
      designatedKnowledgePages,
      ...(cardWithheld.has(card.cardId) ? { detailsWithheld: true } : {}),
    };
  });

  // An exact approval is not a filtered edit or result. Withhold the entire proposal or completion
  // candidate whenever any referenced input, Knowledge page, delivery, or evidence is outside reader audience.
  const visibleIntent = (
    intent: Readonly<Record<string, unknown>> | null
  ): { readonly visible: Readonly<Record<string, unknown>>; readonly withheld: boolean } => {
    if (intent?.operation === 'goal.change.propose') {
      const proposal = GoalBoardChangeProposalSchema.parse(intent);
      for (const op of proposal.operations) {
        if (op.op !== 'card.create' && op.op !== 'card.edit') continue;
        if (op.upstreamInputs !== undefined) {
          if (!op.upstreamInputs.every(mayReadInput)) return { visible: {}, withheld: true };
          if (
            op.op === 'card.edit' &&
            !rawCardsById.get(op.cardId)?.upstreamInputs.every(mayReadInput)
          )
            return { visible: {}, withheld: true };
        }
        if (op.designatedKnowledgePages !== undefined) {
          if (!op.designatedKnowledgePages.every(mayShowPageInTx))
            return { visible: {}, withheld: true };
          if (
            op.op === 'card.edit' &&
            !rawCardsById.get(op.cardId)?.designatedKnowledgePages.every(mayShowPageInTx)
          )
            return { visible: {}, withheld: true };
        }
      }
      return { visible: intent, withheld: false };
    }
    if (intent?.operation === 'goal.completion.accept') {
      const parsed = GoalCompletionCandidateSchema.safeParse(intent.candidate);
      if (!parsed.success || !canReadCompletionCandidate(parsed.data)) {
        return { visible: {}, withheld: true };
      }
      return { visible: intent, withheld: false };
    }
    return { visible: intent ?? {}, withheld: false };
  };

  const requests = tx
    .all<StoredGateRow>(
      `SELECT ${SELECT_GATE_COLUMNS} FROM pending_requests WHERE workspace_id=? AND thread_id=? AND json_extract(governed_intent_json,'$.goalId')=? ORDER BY created_at,request_id`,
      workspaceId,
      threadId,
      goalId
    )
    .map(rowToGateRecord)
    .map((gate) => {
      const canSeeExactIntent =
        caller.kind === 'core' ||
        caller.isDeploymentAdministrator ||
        caller.userId === gate.responsibleUserId;
      const projected = visibleIntent(gate.governedIntent);
      if (projected.withheld) goalDetailsWithheld = true;
      return {
        requestId: gate.requestId,
        turnId: gate.raisingTurnId,
        operation: String(gate.governedIntent?.operation ?? ''),
        state: gate.state,
        resolution: gate.resolution,
        reason: gate.invalidatingEvent ?? gate.dispositionReason,
        decidingActorId: gate.decidingActorId,
        claim: gate.claim,
        disposition: gate.disposition,
        exactIntent: canSeeExactIntent ? projected.visible : {},
      };
    });

  const allConversationThreadIds = readGoalConversationThreadIds(tx, threadId);
  const conversationThreadIds = allConversationThreadIds.filter(canReadThread);
  if (conversationThreadIds.length < allConversationThreadIds.length) goalDetailsWithheld = true;

  const visibleEntries = results.entries.filter((entry) => canReadThread(entry.threadId));
  const mentions =
    caller.kind === 'user' && !outputThreadId
      ? senderMentions(tx, goal, visibleEntries, tasks, links, caller.userId)
      : undefined;
  if (mentions?.withheld) goalDetailsWithheld = true;

  return GoalViewSchema.parse({
    goal: {
      ...goal,
      intentHistory: projectedIntentHistory,
      disposition: projectedDisposition,
      settings: {
        ...goal.settings,
        maxReturnsBeforeStop: returnAllowance(goal).maxReturnsBeforeStop,
      },
    },
    ...(goalDetailsWithheld ? { detailsWithheld: true } : {}),
    cards,
    ...(inputsAtRevision ? { inputsAtRevision } : {}),
    conversationThreadIds,
    ...(mentions ? { mentionDeliveries: mentions.deliveries } : {}),
    tasks,
    requests,
    board,
  });
}

/** Restores a stored non-secret credential identity without undefined optional properties. */
export function goalActor(goal: Pick<GoalRecord, 'responsibleActorContext'>): Actor {
  const value = goal.responsibleActorContext;
  return {
    userId: value.userId,
    kind: value.kind,
    ...(value.tokenId ? { tokenId: value.tokenId } : {}),
    ...(value.tokenScope ? { tokenScope: value.tokenScope } : {}),
    ...(value.tokenWorkspaceIds ? { tokenWorkspaceIds: value.tokenWorkspaceIds } : {}),
    ...(value.adminTokenId ? { adminTokenId: value.adminTokenId } : {}),
  };
}
