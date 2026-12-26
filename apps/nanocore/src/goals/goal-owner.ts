import type { GoalRecord } from '@openkit/protocol/retained';
import { type GoalView, GoalViewSchema } from '@openkit/protocol/retained';
import type { Actor } from '../auth/identity.js';
import { rowToGateRecord } from '../history/gate.js';
import { SELECT_GATE_COLUMNS } from '../history/gate-records.js';
import { listTurnRows, readThreadRow } from '../history/history-records.js';
import {
  StorageOperationRefusalError,
  type StorageReadTx,
} from '../storage/core-write-operation-table.js';
import { type GoalRow, readGoal } from '../storage/lifecycle-bindings-agents.js';
import type { StoredGateRow } from '../storage/lifecycle-bindings-history.js';
import { mayReadThreadRecord, type StorageCaller } from '../storage/storage-caller.js';
import { checkedPart, readCards, readTaskLinks, type StoredGoalPart } from './goal-cards.js';
import { PLAN_APPROVAL } from './goal-decisions.js';
import { StoredGoalPlanVersionV1Schema } from './goal-retained-v1.js';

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

/** The Goal view joins the original records. It does not infer Task state from a citation or Turn. */
export function projectGoal(
  tx: StorageReadTx,
  row: GoalRow | null,
  caller: StorageCaller
): GoalView {
  if (!row) return { goal: null, cards: [], versions: [], tasks: [], requests: [] };
  const { goal } = row;
  const { workspaceId, threadId, goalId } = goal;
  const owner = { kind: 'workspace' as const, workspaceId };
  const cards = readCards(tx, goalId);
  const versions = tx
    .all<StoredGoalPart>(
      'SELECT schema_version AS schemaVersion,payload_json AS payload,plan_version_id AS id FROM goal_plan_versions WHERE goal_id=?',
      goalId
    )
    .map((r) => checkedPart(r, goalId, StoredGoalPlanVersionV1Schema.parse, (v) => v.planVersionId))
    .sort((a, b) => a.sequence - b.sequence);
  const tasks = readTaskLinks(tx, goalId).flatMap((link) => {
    const thread = readThreadRow(tx, owner, link.threadId)?.thread;
    if (!mayReadThreadRecord(thread ?? { id: link.threadId, owner }, caller)) return [];
    const turns = thread
      ? listTurnRows(tx, owner, link.threadId, -1, -1).flatMap(({ turn }) =>
          // Core shows the end of open requests in a Turn of its own. No Worker ran it.
          turn.agentId ? [turn] : []
        )
      : [];
    return [
      {
        ...link,
        missing: !thread,
        admittedAt: turns[0]?.startedAt ?? null,
        turns: turns.map(({ id, status, completedAt }) => ({
          turnId: id,
          status,
          completedAt: completedAt ?? null,
        })),
      },
    ];
  });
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
      operation: gate.governedIntent?.operation,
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
          ? gate.governedIntent
          : {},
    }));
  // A Turn that failed ends the requests that it raised, and then nothing is proposed any more.
  const isProposed = requests.some(
    ({ operation, state }) => operation === PLAN_APPROVAL && state === 'pending'
  );
  return GoalViewSchema.parse({
    goal: isProposed ? goal : { ...goal, proposedPlanVersionId: null },
    cards,
    versions,
    tasks,
    requests,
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
