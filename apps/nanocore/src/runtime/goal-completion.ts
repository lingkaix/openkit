import { deriveEntityId } from '@openkit/protocol';
import { z } from 'zod';
import {
  StorageOperationRefusalError,
  type StorageReadTx,
  type StorageWriteContext,
} from '../storage/core-write-operation-table.js';
import type { GoalRow } from '../storage/lifecycle-bindings-agents.js';
import type { LifecycleEffect } from '../storage/lifecycle-commit-p03.js';
import { GOAL_COORDINATOR_AGENT_ID } from './core-run-turns.js';
import { createGateInTx, gateCreationEffects } from './gate.js';
import {
  COMPLETION_ACCEPTANCE,
  endGoalRequests,
  endGoalRequestsEffects,
  matchesGoal,
  openPlanRequest,
} from './goal-decisions.js';
import { goalEvidenceDigest } from './goal-evidence.js';
import { StoredGoalCompletionCandidateV1Schema } from './goal-retained-v1.js';

/*
 * The Coordinator says that a Goal is complete, and only a person can agree. Its candidate names the
 * intent, the active Plan version, the evidence and what is still unresolved. The request holds the
 * exact candidate, so the person decides about nothing else.
 */

const named = StoredGoalCompletionCandidateV1Schema.shape.evidence.element;

/** What the Coordinator hands in. Core takes the digest of the evidence that comes without one. */
export const completionProposal = {
  candidate: StoredGoalCompletionCandidateV1Schema.extend({
    evidence: z.array(named.extend({ digest: named.shape.digest.optional() })).max(200),
  }),
};
const proposal = z.object(completionProposal);
type Proposal = z.output<typeof proposal> & {
  readonly requestId: string;
  readonly actor: { readonly userId: string };
  readonly coordinatorTurnId?: string | undefined;
};

const idsOf = (requestId: string) => ({
  pendingRequestId: `ap_${requestId}`,
  itemId: deriveEntityId('it', ['goal_completion', requestId]),
});

/** Lifecycle subjects of a candidate, without the Goal. */
export function proposeCompletionEffects(
  tx: StorageReadTx,
  row: GoalRow,
  requestId: string
): LifecycleEffect[] {
  const { pendingRequestId, itemId } = idsOf(requestId);
  return [
    ...endGoalRequestsEffects(tx, row),
    ...gateCreationEffects({ requestId: pendingRequestId, requestItemId: itemId, blocking: false }),
  ];
}

/** Raises the request for one candidate. A newer candidate ends the older open one. */
export function proposeCompletion(ctx: StorageWriteContext, row: GoalRow, input: Proposal): void {
  const { tx, now, generation } = ctx;
  if (!generation) throw new StorageOperationRefusalError('recovery_required');
  const { goal } = row;
  const { goalId, workspaceId, threadId, responsibleUserId } = goal;
  const { actor, coordinatorTurnId } = input;
  if (!coordinatorTurnId) throw new StorageOperationRefusalError('coordinator_required');
  // The work goes on under the Plan that a person still decides about.
  if (openPlanRequest(tx, row)) throw new StorageOperationRefusalError('goal_request_open');
  if (!matchesGoal(row, input.candidate))
    throw new StorageOperationRefusalError('revision_conflict');
  const candidate = StoredGoalCompletionCandidateV1Schema.parse({
    ...input.candidate,
    evidence: input.candidate.evidence.map((evidence) => {
      const digest = goalEvidenceDigest(tx, goal, evidence);
      if (!digest || (evidence.digest && evidence.digest !== digest))
        throw new StorageOperationRefusalError('goal_evidence_unavailable');
      return { ...evidence, digest };
    }),
  });
  const { pendingRequestId, itemId } = idsOf(input.requestId);
  endGoalRequests(tx, row, { reason: 'completion-superseded', actorId: actor.userId, now });
  createGateInTx(ctx, {
    requestId: pendingRequestId,
    workspaceId,
    threadId,
    raisingTurnId: coordinatorTurnId,
    requestItemId: itemId,
    kind: 'approval',
    requesterKind: 'coordinator',
    agentId: GOAL_COORDINATOR_AGENT_ID,
    responsibleUserId,
    expectedGeneration: generation,
    expectedTurnRevision: 0,
    blocking: false,
    approval: {
      kind: 'permission',
      title: 'Accept Goal completion',
      description: 'Accept this exact result. The Goal then ends.',
    },
    governedIntent: { operation: COMPLETION_ACCEPTANCE, goalId, candidate },
    now,
  });
}
