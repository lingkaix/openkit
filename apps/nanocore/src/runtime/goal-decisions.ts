import { createHash } from 'node:crypto';
import { PolicyDelegationV1Schema, readRetainedV1 } from '@openkit/protocol';
import { policyDigest } from '@openkit/protocol/digest';
import { z } from 'zod';
import {
  StorageOperationRefusalError,
  type StorageReadTx,
  type StorageWriteTx,
} from '../storage/core-write-operation-table.js';
import { type GoalRow, goalState, readGoal } from '../storage/lifecycle-bindings-agents.js';
import type { StoredGateRow } from '../storage/lifecycle-bindings-history.js';
import {
  type LifecycleEffect,
  runLifecycleTransition,
  runObjectFactWrite,
} from '../storage/lifecycle-commit-p03.js';
import { endPendingGate, SELECT_GATE_COLUMNS } from './gate-records.js';
import { StoredGoalPlanVersionV1Schema } from './goal-retained-v1.js';

/*
 * What a decision about a request of a Goal changes on the Goal.
 *
 * The Goal and its requests are in one database, so the decision and its effect are one write: an
 * approved Plan version is the active one as soon as the approval is stored. The change revision
 * moves in the same write; it tells the Coordinator that the Goal must be read again.
 */

export const PLAN_APPROVAL = 'goal.plan.approve';

const planApproval = z.object({
  operation: z.literal(PLAN_APPROVAL),
  goalId: z.string().min(1),
  planVersionId: z.string().min(1),
  digest: z.string(),
  bytes: z.string(),
  /** The exact domain that the same decision approves. */
  goalDomain: z.unknown(),
});
const capturedDomain = z.strictObject({ statement: PolicyDelegationV1Schema, digest: z.string() });
type GoalIntent = z.output<typeof planApproval>;

/** What a request asks to do to a Goal, or null when it is about something else. */
export function goalIntentOf(
  gate: Pick<StoredGateRow, 'kind' | 'server_id' | 'governed_intent_json'>
): GoalIntent | null {
  if (gate.kind !== 'approval' || gate.server_id !== null || gate.governed_intent_json === null)
    return null;
  const intent = JSON.parse(gate.governed_intent_json) as { readonly operation?: unknown };
  return intent.operation === PLAN_APPROVAL ? planApproval.parse(intent) : null;
}

/** Fixed-format digest over the exact immutable Plan bytes. */
export function goalPlanDigest(bytes: string): string {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

/** Tells whether a request holds one exact, unchanged domain for the Plan version that it names. */
function bindsDomain(gate: StoredGateRow, intent: GoalIntent): boolean {
  const { success, data } = capturedDomain.safeParse(intent.goalDomain);
  const source = success ? data.statement.source : undefined;
  return (
    !!source &&
    policyDigest(data?.statement) === data?.digest &&
    source.workspaceId === gate.workspace_id &&
    source.goalId === intent.goalId &&
    source.planVersionId === intent.planVersionId &&
    source.planDigest === intent.digest &&
    source.approvalRequestId === gate.request_id
  );
}

/** Reads one immutable Plan version of a Goal. */
function readPlanVersion(tx: StorageReadTx, goalId: string, planVersionId: string) {
  const row = tx.get<{ schemaVersion: number; payload: string }>(
    `SELECT schema_version AS schemaVersion, payload_json AS payload
     FROM goal_plan_versions WHERE plan_version_id = ? AND goal_id = ?`,
    planVersionId,
    goalId
  );
  if (!row) return null;
  const plan = readRetainedV1(row, () =>
    StoredGoalPlanVersionV1Schema.parse(JSON.parse(row.payload))
  );
  if (plan.goalId !== goalId || plan.planVersionId !== planVersionId)
    throw new StorageOperationRefusalError('recovery_required', {
      owner: 'History',
      check: 'goal-plan-identity',
      stage: 'load',
    });
  return plan;
}

function requireGoal(
  tx: StorageReadTx,
  gate: Pick<StoredGateRow, 'workspace_id' | 'thread_id'>,
  intent: GoalIntent
): GoalRow {
  const row = readGoal(tx, { workspaceId: gate.workspace_id, goalId: intent.goalId });
  if (row?.goal.threadId !== gate.thread_id)
    throw new StorageOperationRefusalError('recovery_required', {
      owner: 'History',
      check: 'goal-request-goal',
      stage: 'load',
    });
  return row;
}

const isClosed = ({ goal }: GoalRow) => !!goal.disposition || !!goal.stopping;

/**
 * Refuses an approval that the Goal can no longer carry out. The request then stays open, so nothing
 * is approved that does not happen. A later edit of the intent or of a card does not change what the
 * Plan version says, so it is no reason to refuse.
 */
export function requireApprovableGoalRequest(
  tx: StorageReadTx,
  gate: StoredGateRow,
  intent: GoalIntent
): GoalRow {
  const row = requireGoal(tx, gate, intent);
  if (isClosed(row)) throw new StorageOperationRefusalError('goal_closed');
  const { goalId, activePlanVersionId } = row.goal;
  const plan = readPlanVersion(tx, goalId, intent.planVersionId);
  const active = activePlanVersionId ? readPlanVersion(tx, goalId, activePlanVersionId) : null;
  if (
    plan?.pendingRequestId !== gate.request_id ||
    plan.bytes !== intent.bytes ||
    plan.digest !== intent.digest ||
    goalPlanDigest(plan.bytes) !== plan.digest ||
    (activePlanVersionId !== null && !active) ||
    (active && active.sequence >= plan.sequence) ||
    !bindsDomain(gate, intent)
  )
    throw new StorageOperationRefusalError('goal_request_stale');
  return row;
}

/** Lifecycle subjects of a Goal that the end of one of its requests changes. */
export function goalDecisionEffects(
  tx: StorageReadTx,
  gate: StoredGateRow,
  approved: boolean
): LifecycleEffect[] {
  const intent = goalIntentOf(gate);
  if (!intent) return [];
  const row = requireGoal(tx, gate, intent);
  if (isClosed(row)) return [];
  const { workspaceId, goalId, activePlanVersionId, changeRevision } = row.goal;
  return [
    {
      object: 'Goal',
      subjectKey: { workspaceId, goalId },
      expectedVersion: changeRevision,
      endsIn: [approved || activePlanVersionId ? 'Active' : 'Blocked'],
    },
  ];
}

/** Applies a stored decision to the Goal, in the transaction that stores the decision. */
export function applyGoalDecision(
  tx: StorageWriteTx,
  gate: StoredGateRow,
  {
    approved,
    now,
    requestId,
    generation,
  }: { approved: boolean; now: string; requestId: string; generation: number }
): void {
  const intent = goalIntentOf(gate);
  if (!intent) return;
  const row = approved
    ? requireApprovableGoalRequest(tx, gate, intent)
    : requireGoal(tx, gate, intent);
  if (isClosed(row)) return;
  const { goal } = row;
  const { planVersionId } = intent;
  const patch = {
    ...goal,
    changeRevision: goal.changeRevision + 1,
    updatedAt: now,
    ...(goal.proposedPlanVersionId === planVersionId ? { proposedPlanVersionId: null } : {}),
    ...(approved ? { activePlanVersionId: planVersionId } : {}),
  };
  const write = {
    object: 'Goal' as const,
    ownerModule: 'History' as const,
    subjectKey: { workspaceId: goal.workspaceId, goalId: goal.goalId },
    expectedVersion: goal.changeRevision,
    originalKey: `goal-decision:${gate.request_id}`,
    requestId,
    committedAt: now,
    decide: () => ({ authorized: true, patch }),
  };
  // The state follows from the open requests and the active Plan. Without an active Plan the Goal was
  // blocked, so this decision starts it; otherwise the end of the request already released it.
  if (approved && goalState(row) === 'Blocked')
    runLifecycleTransition(tx, {
      ...write,
      edgeId: 'G1_',
      // The decision was authorized above. A Goal has no deadline of its own; its request has one.
      evidence: { generation, policyAllows: true, deadlineAt: expiryOf(gate) },
    });
  else runObjectFactWrite(tx, { ...write, kind: 'fact' });
}

function expiryOf(gate: StoredGateRow): string {
  return z
    .object({ expiresAt: z.string() })
    .parse(JSON.parse(gate.authorization_context_json ?? '{}')).expiresAt;
}

/** The same requests that `readGoal` counts, whatever they ask for. */
function openRequests(tx: StorageReadTx, { goal }: GoalRow): StoredGateRow[] {
  return tx.all<StoredGateRow>(
    `SELECT ${SELECT_GATE_COLUMNS} FROM pending_requests
     WHERE workspace_id = ? AND thread_id = ? AND state = 'pending' AND kind = 'approval'
       AND server_id IS NULL AND json_extract(governed_intent_json, '$.goalId') = ?
     ORDER BY created_at, request_id`,
    goal.workspaceId,
    goal.threadId,
    goal.goalId
  );
}

/** Lifecycle subjects of a write that ends every open request of a Goal. */
export function endGoalRequestsEffects(tx: StorageReadTx, row: GoalRow): LifecycleEffect[] {
  return openRequests(tx, row).map((gate) => ({
    object: 'Gate',
    subjectKey: { requestId: gate.request_id },
    endsIn: ['Denied'],
  }));
}

/** Ends every open request of a Goal, because the Goal ended or because a newer request replaces it. */
export function endGoalRequests(
  tx: StorageWriteTx,
  row: GoalRow,
  ending: { reason: 'goal-cancelled' | 'plan-superseded'; actorId: string; now: string }
): void {
  const { reason, actorId, now } = ending;
  for (const gate of openRequests(tx, row))
    endPendingGate(tx, gate, { reason, endingActor: { kind: 'user', id: actorId }, now });
}
