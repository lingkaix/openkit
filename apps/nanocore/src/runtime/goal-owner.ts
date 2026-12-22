import { readRetainedV1 } from '@openkit/protocol';
import type { GoalRecord } from '@openkit/protocol/retained';
import { type GoalView, GoalViewSchema } from '@openkit/protocol/retained';
import type { Actor } from '../auth/identity.js';
import {
  StorageOperationRefusalError,
  type StorageReadTx,
} from '../storage/core-write-operation-table.js';
import { type GoalRow, readGoal } from '../storage/lifecycle-bindings-agents.js';
import type { StoredGateRow } from '../storage/lifecycle-bindings-history.js';
import { mayReadThreadRecord, type StorageCaller } from '../storage/storage-caller.js';
import { rowToGateRecord } from './gate.js';
import { SELECT_GATE_COLUMNS } from './gate-records.js';
import { PLAN_APPROVAL } from './goal-decisions.js';
import {
  StoredGoalCardTaskV1Schema,
  StoredGoalCardV1Schema,
  StoredGoalPlanVersionV1Schema,
} from './goal-retained-v1.js';
import { listTurnRows, readThreadRow } from './history-records.js';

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

type Stored = { schemaVersion: number; payload: string; id: string };
function checked<T extends { goalId: string }>(
  row: Stored,
  goalId: string,
  decode: (value: unknown) => T,
  key: (value: T) => string
) {
  const record = readRetainedV1(row, () => decode(JSON.parse(row.payload)));
  if (record.goalId !== goalId || key(record) !== row.id)
    throw new StorageOperationRefusalError('recovery_required');
  return record;
}
export function readCard(tx: StorageReadTx, goalId: string, cardId: string) {
  const row = tx.get<Stored>(
    'SELECT schema_version AS schemaVersion,payload_json AS payload,card_id AS id FROM goal_cards WHERE card_id=? AND goal_id=?',
    cardId,
    goalId
  );
  if (!row) throw new StorageOperationRefusalError('not_found');
  return {
    record: checked(row, goalId, StoredGoalCardV1Schema.parse, (c) => c.cardId),
    payload: row.payload,
  };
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
  const cards = tx
    .all<Stored>(
      'SELECT schema_version AS schemaVersion,payload_json AS payload,card_id AS id FROM goal_cards WHERE goal_id=? ORDER BY rowid',
      goalId
    )
    .map((r) => checked(r, goalId, StoredGoalCardV1Schema.parse, (c) => c.cardId));
  const versions = tx
    .all<Stored>(
      'SELECT schema_version AS schemaVersion,payload_json AS payload,plan_version_id AS id FROM goal_plan_versions WHERE goal_id=?',
      goalId
    )
    .map((r) => checked(r, goalId, StoredGoalPlanVersionV1Schema.parse, (v) => v.planVersionId))
    .sort((a, b) => a.sequence - b.sequence);
  const tasks = tx
    .all<Stored>(
      'SELECT schema_version AS schemaVersion,payload_json AS payload,thread_id AS id FROM goal_card_tasks WHERE goal_id=? ORDER BY thread_id',
      goalId
    )
    .flatMap((r) => {
      const link = checked(r, goalId, StoredGoalCardTaskV1Schema.parse, (t) => t.threadId);
      const thread = readThreadRow(tx, owner, link.threadId)?.thread;
      if (!mayReadThreadRecord(thread ?? { id: link.threadId, owner }, caller)) return [];
      const turns = thread
        ? listTurnRows(tx, owner, link.threadId, -1, -1).map(({ turn }) => turn)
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
