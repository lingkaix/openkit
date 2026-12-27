import { responsibleUserIdForActor } from '@openkit/protocol';
import {
  GoalBoardChangeProposalSchema,
  type GoalRecord,
  type GoalUpstreamInput,
  type GoalView,
  GoalViewSchema,
} from '@openkit/protocol/retained';
import type { Actor } from '../auth/identity.js';
import { rowToGateRecord } from '../history/gate.js';
import { SELECT_GATE_COLUMNS } from '../history/gate-records.js';
import { listTurnRows, readItemDigest, readThreadRow } from '../history/history-records.js';
import { mayUseThreadForDestination } from '../history/source-lineage-read.js';
import {
  StorageOperationRefusalError,
  type StorageReadTx,
} from '../storage/core-write-operation-table.js';
import { type GoalRow, readGoal } from '../storage/lifecycle-bindings-agents.js';
import type { StoredGateRow } from '../storage/lifecycle-bindings-history.js';
import { mayReadThreadRecord, type StorageCaller } from '../storage/storage-caller.js';
import { readAgentDeliveriesInTx } from '../turns/agent-delivery-operations.js';
import { checkGoalBoard } from './goal-board-check.js';
import {
  mentionOccurrenceId,
  readCards,
  readGoalConversationThreadIds,
  readTaskLinks,
} from './goal-cards.js';
import { verifyUpstreamInputInTx } from './goal-evidence.js';
import { goalResults } from './goal-results.js';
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

/** Join existing receipts once, only for entries the sender may still see. */
function senderMentions(
  tx: StorageReadTx,
  goal: Pick<GoalRecord, 'workspaceId' | 'threadId'>,
  entries: ReturnType<typeof goalResults>['entries'],
  tasks: GoalView['tasks'],
  links: ReturnType<typeof readTaskLinks>,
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
    // A hidden or missing holder cannot prove that the role is vacant.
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
  const rawCards = readCards(tx, goalId);
  const rawCardsById = new Map(rawCards.map((c) => [c.cardId, c]));
  const canReadThread = (tid: string): boolean => {
    const t = readThreadRow(tx, owner, tid)?.thread;
    return !!t && mayUseThreadForDestination(t, caller, destination ?? {});
  };
  if (!canReadThread(threadId)) throw new StorageOperationRefusalError('not_found');
  const links = readTaskLinks(tx, goalId);
  const visible = links.filter((link) => canReadThread(link.threadId));
  const results = goalResults(tx, goal, rawCards, links, visible, contentRoot);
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
    return { ...inputAt, upstreamInputs: (snapshot ?? card).upstreamInputs.filter(mayReadInput) };
  })();
  const cards = rawCards.map(({ inputRevisions: _history, ...card }) => {
    // Withhold acceptedDelivery lineage if its producing Thread is not readable by this caller.
    const result = results.acceptedResult(card.cardId);
    const verdict = result && results.verdicts.get(result.itemId);
    const acceptedDelivery =
      result && verdict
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
    return { ...card, acceptedDelivery, upstreamInputs };
  });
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
          return {
            turnId: id,
            status,
            completedAt: completedAt ?? null,
            ...(attempt
              ? {
                  attempt: {
                    ...attempt,
                    dependencies: attempt.dependencies.filter((dep) => {
                      const source = readItemDigest(tx, dep.deliveryItemId);
                      return source && canReadThread(source.threadId);
                    }),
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
  // An exact approval is not a filtered edit. Withhold the entire proposal, including its digest,
  // if the reader cannot inspect every input it replaces and every input it would add.
  const visibleIntent = (intent: Readonly<Record<string, unknown>> | null) => {
    if (intent?.operation !== 'goal.change.propose') return intent ?? {};
    const proposal = GoalBoardChangeProposalSchema.parse(intent);
    for (const op of proposal.operations) {
      if ((op.op !== 'card.create' && op.op !== 'card.edit') || op.upstreamInputs === undefined)
        continue;
      if (!op.upstreamInputs.every(mayReadInput)) return {};
      if (op.op === 'card.edit' && !rawCardsById.get(op.cardId)?.upstreamInputs.every(mayReadInput))
        return {};
    }
    return intent;
  };
  const requests = tx
    .all<StoredGateRow>(
      `SELECT ${SELECT_GATE_COLUMNS} FROM pending_requests WHERE workspace_id=? AND thread_id=? AND json_extract(governed_intent_json,'$.goalId')=? ORDER BY created_at,request_id`,
      workspaceId,
      threadId,
      goalId
    )
    .map(rowToGateRecord)
    .map((gate) => ({
      requestId: gate.requestId,
      turnId: gate.raisingTurnId,
      operation: String(gate.governedIntent?.operation ?? ''),
      state: gate.state,
      resolution: gate.resolution,
      reason: gate.invalidatingEvent ?? gate.dispositionReason,
      decidingActorId: gate.decidingActorId,
      claim: gate.claim,
      disposition: gate.disposition,
      exactIntent:
        caller.kind === 'core' ||
        caller.isDeploymentAdministrator ||
        caller.userId === gate.responsibleUserId
          ? visibleIntent(gate.governedIntent)
          : {},
    }));
  const board = checkGoalBoard(tx, row, Date.now(), caller, contentRoot, destination);
  const conversationThreadIds = readGoalConversationThreadIds(tx, threadId).filter(canReadThread);
  return GoalViewSchema.parse({
    goal: {
      ...goal,
      settings: {
        ...goal.settings,
        maxReturnsBeforeStop: returnAllowance(goal).maxReturnsBeforeStop,
      },
    },
    cards,
    ...(inputsAtRevision ? { inputsAtRevision } : {}),
    conversationThreadIds,
    ...(caller.kind === 'user' && !outputThreadId
      ? {
          mentionDeliveries: senderMentions(tx, goal, results.entries, tasks, links, caller.userId),
        }
      : {}),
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
