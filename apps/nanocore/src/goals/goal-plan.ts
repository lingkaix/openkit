import { deriveEntityId, PolicyDelegationV1Schema } from '@openkit/protocol';
import { policyDigest } from '@openkit/protocol/digest';
import { z } from 'zod';
import { GOAL_COORDINATOR_AGENT_ID } from '../history/core-run-turns.js';
import { createGateInTx, gateCreationEffects } from '../history/gate.js';
import { readThreadRow, readTurnRow } from '../history/history-records.js';
import { createTurn, endTurn } from '../history/history-turns.js';
import {
  StorageOperationRefusalError,
  type StorageReadTx,
  type StorageWriteContext,
} from '../storage/core-write-operation-table.js';
import type { GoalRow } from '../storage/lifecycle-bindings-agents.js';
import type { LifecycleEffect } from '../storage/lifecycle-commit-p03.js';
import { mayReadThreadRecord, type StorageCaller } from '../storage/storage-caller.js';
import {
  endGoalRequests,
  endGoalRequestsEffects,
  goalPlanDigest,
  PLAN_APPROVAL,
} from './goal-decisions.js';
import { StoredGoalCommitmentV1Schema, StoredGoalPlanVersionV1Schema } from './goal-retained-v1.js';

/*
 * A proposal stores one immutable Plan version and raises the request that asks for exactly this
 * version. It activates nothing. The request holds the Plan bytes and the domain, so the person who
 * decides sees everything that the decision approves.
 */

/** What a person or the Coordinator proposes. The entry has checked the operations it names. */
export const planProposal = {
  commitment: StoredGoalCommitmentV1Schema,
  goalDomain: PolicyDelegationV1Schema.pick({ id: true, scope: true, lifetime: true }).strict(),
};
const proposal = z.object(planProposal);
type Proposal = z.output<typeof proposal> & {
  readonly requestId: string;
  readonly caller: StorageCaller;
  readonly actor: { readonly userId: string };
  readonly coordinatorTurnId?: string | undefined;
};

type Identity = Pick<Proposal, 'requestId' | 'coordinatorTurnId'>;

function idsOf({ requestId, coordinatorTurnId }: Identity) {
  return {
    planVersionId: `gp_${requestId}`,
    pendingRequestId: `ap_${requestId}`,
    // The Coordinator asks in its own running Turn. The proposal of a person gets a Turn that ends.
    turnId: coordinatorTurnId ?? deriveEntityId('tu', ['goal_plan', requestId]),
    itemId: deriveEntityId('it', ['goal_plan', requestId]),
  };
}

const invalidDomain = (): never => {
  throw new StorageOperationRefusalError('goal_domain_invalid');
};

/** Every resource is this Goal, its Workspace, or a Thread or Turn that the proposer can read now. */
function requireOwnDomain(tx: StorageReadTx, { goal }: GoalRow, input: Proposal, now: string) {
  const { workspaceId, goalId } = goal;
  const owner = { kind: 'workspace' as const, workspaceId };
  const { scope, lifetime } = input.goalDomain;
  const { anchor, notAfter, uses } = lifetime;
  if (
    anchor.kind !== 'goal' ||
    anchor.id !== goalId ||
    anchor.owner.kind !== 'workspace' ||
    anchor.owner.workspaceId !== workspaceId ||
    (notAfter !== undefined && Date.parse(notAfter) <= Date.parse(now)) ||
    // Nothing counts how often a domain is used, so a limit of uses would promise too much.
    uses !== undefined
  )
    invalidDomain();
  const readable = (threadId: string | undefined) => {
    const thread = threadId && readThreadRow(tx, owner, threadId)?.thread;
    return !!thread && mayReadThreadRecord(thread, input.caller);
  };
  for (const resource of scope.resources) {
    if (resource.kind === 'mcp-tool' || resource.kind === 'external-action') {
      if (resource.workspaceId !== workspaceId) invalidDomain();
      continue;
    }
    const { container } = resource;
    if (container.owner.kind !== 'workspace' || container.owner.workspaceId !== workspaceId)
      invalidDomain();
    const { kind, id } = container;
    const own =
      (kind === 'goal' && id === goalId) ||
      (kind === 'workspace' && id === workspaceId) ||
      (kind === 'thread' && readable(id)) ||
      (kind === 'turn' && readable(readTurnRow(tx, owner, id)?.turn.threadId));
    if (!own) invalidDomain();
  }
}

/** Lifecycle subjects of a proposal, without the Goal. */
export function proposePlanEffects(
  tx: StorageReadTx,
  row: GoalRow,
  input: Identity
): LifecycleEffect[] {
  const { pendingRequestId, turnId, itemId } = idsOf(input);
  return [
    ...endGoalRequestsEffects(tx, row, PLAN_APPROVAL),
    ...(input.coordinatorTurnId
      ? []
      : [{ object: 'Turn' as const, subjectKey: { id: turnId }, endsIn: ['Completed'] as const }]),
    ...gateCreationEffects({ requestId: pendingRequestId, requestItemId: itemId, blocking: false }),
  ];
}

/**
 * Stores the version and its request, and returns what changes on the Goal. A newer proposal ends the
 * older open Plan request at once; the active version stays active.
 */
export function proposePlan(ctx: StorageWriteContext, row: GoalRow, input: Proposal) {
  const { tx, now, generation } = ctx;
  if (!generation) throw new StorageOperationRefusalError('recovery_required');
  const { goal } = row;
  const { goalId, workspaceId, threadId } = goal;
  const { requestId, actor, commitment, coordinatorTurnId } = input;
  requireOwnDomain(tx, row, input, now);
  const owner = { kind: 'workspace' as const, workspaceId };
  const thread = readThreadRow(tx, owner, threadId);
  if (!thread) throw new StorageOperationRefusalError('not_found');
  const { planVersionId, pendingRequestId, turnId, itemId } = idsOf(input);
  const person = { kind: 'human' as const, id: actor.userId };
  const bytes = JSON.stringify(commitment);
  const digest = goalPlanDigest(bytes);
  const statement = PolicyDelegationV1Schema.parse({
    ...input.goalDomain,
    kind: 'delegation',
    state: 'inactive',
    purpose: 'goal-domain',
    delegate: { kind: 'agent', id: GOAL_COORDINATOR_AGENT_ID },
    author: person,
    authority: { kind: 'human', userId: actor.userId },
    authoredAt: now,
    source: {
      workspaceId,
      goalId,
      planVersionId,
      planDigest: digest,
      approvalRequestId: pendingRequestId,
    },
  });

  endGoalRequests(
    tx,
    row,
    { reason: 'plan-superseded', actorId: actor.userId, now },
    PLAN_APPROVAL
  );
  const writer = { tx, now, owner, contentRoot: null, requestId };
  if (!coordinatorTurnId)
    createTurn(writer, thread, {
      turn: {
        id: turnId,
        threadId,
        owner,
        triggerActor: { kind: 'user', id: actor.userId },
        error: null,
        configVersion: null,
        startedAt: now,
        completedAt: null,
        durationMs: null,
      },
      preview: 'Goal Plan proposed',
      start: true,
      captureCoverage: null,
    });
  createGateInTx(ctx, {
    requestId: pendingRequestId,
    workspaceId,
    threadId,
    raisingTurnId: turnId,
    requestItemId: itemId,
    kind: 'approval',
    ...(coordinatorTurnId
      ? { requesterKind: 'coordinator' as const, agentId: GOAL_COORDINATOR_AGENT_ID }
      : { requesterKind: 'person' as const }),
    responsibleUserId: goal.responsibleUserId,
    expectedGeneration: generation,
    expectedTurnRevision: 0,
    blocking: false,
    approval: {
      kind: 'permission',
      title: 'Approve Goal Plan',
      description: 'Approve this exact Plan and what its Coordinator may do.',
    },
    governedIntent: {
      operation: PLAN_APPROVAL,
      goalId,
      planVersionId,
      digest,
      bytes,
      goalDomain: { statement, digest: policyDigest(statement) },
    },
    now,
  });
  if (!coordinatorTurnId) endTurn(writer, turnId, { outcome: 'completed' });

  const last = tx.get<{ sequence: number | null }>(
    `SELECT max(json_extract(payload_json, '$.sequence')) AS sequence
     FROM goal_plan_versions WHERE goal_id = ?`,
    goalId
  );
  tx.run(
    `INSERT INTO goal_plan_versions (plan_version_id, goal_id, payload_json, schema_version)
     VALUES (?, ?, ?, 1)`,
    planVersionId,
    goalId,
    JSON.stringify(
      StoredGoalPlanVersionV1Schema.parse({
        planVersionId,
        goalId,
        sequence: (last?.sequence ?? 0) + 1,
        bytes,
        digest,
        commitment,
        pendingRequestId,
        createdAt: now,
      })
    )
  );
  return { proposedPlanVersionId: planVersionId };
}
