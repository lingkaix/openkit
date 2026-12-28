import { deriveEntityId } from '@openkit/protocol';
import { z } from 'zod';
import { GOAL_COORDINATOR_AGENT_ID } from '../history/core-run-turns.js';
import { createGateInTx, gateCreationEffects } from '../history/gate.js';
import {
  StorageOperationRefusalError,
  type StorageReadTx,
  type StorageWriteContext,
} from '../storage/core-write-operation-table.js';
import type { GoalRow } from '../storage/lifecycle-bindings-agents.js';
import type { LifecycleEffect } from '../storage/lifecycle-commit-p03.js';
import type { StorageCaller } from '../storage/storage-caller.js';
import {
  COMPLETION_ACCEPTANCE,
  endGoalRequests,
  endGoalRequestsEffects,
  matchesGoal,
} from './goal-decisions.js';
import {
  goalContentRoot,
  goalEvidenceStatusInTx,
  workspaceVisibilityRefusal,
} from './goal-evidence.js';
import { completionSelection } from './goal-results.js';
import { StoredGoalCompletionCandidateV1Schema } from './goal-retained-v1.js';

/*
 * The Coordinator proposes that a convergent Goal is complete, and only a person can accept it.
 * The candidate names the intent, intent revision, evidence digests, accepted card IDs, and what
 * remains unresolved. Continuous Goals are paused or closed by a person, not completed here.
 */

const named = StoredGoalCompletionCandidateV1Schema.shape.evidence.element;

/** What the Coordinator hands in. Core captures the digest of evidence that arrives without one. */
export const completionProposal = {
  candidate: StoredGoalCompletionCandidateV1Schema.omit({
    acceptedCards: true,
  })
    .strip()
    .extend({
      evidence: z.array(named.extend({ digest: named.shape.digest.optional() })).max(200),
    }),
};
const proposal = z.object(completionProposal);
type Proposal = z.output<typeof proposal> & {
  readonly caller: StorageCaller;
  readonly requestId: string;
  readonly actor: { readonly userId: string };
  readonly coordinatorTurnId?: string | undefined;
};

const idsOf = (requestId: string) => ({
  pendingRequestId: `ap_${requestId}`,
  itemId: deriveEntityId('it', ['goal_completion', requestId]),
});

/**
 * A result without evidence must name every required completion criterion on the Goal as
 * unresolved work so the person sees the gap explicitly.
 */
function requireDisclosure(
  { goal }: GoalRow,
  { evidence, unresolvedWork }: Proposal['candidate']
): void {
  if (
    evidence.length === 0 &&
    goal.completionEvidence.some((piece) => !unresolvedWork.includes(piece))
  )
    throw new StorageOperationRefusalError('goal_evidence_missing');
}

/** Lifecycle subjects of a completion candidate, without the Goal. */
export function proposeCompletionEffects(
  tx: StorageReadTx,
  row: GoalRow,
  requestId: string
): LifecycleEffect[] {
  const { pendingRequestId, itemId } = idsOf(requestId);
  return [
    ...endGoalRequestsEffects(tx, row, COMPLETION_ACCEPTANCE),
    ...gateCreationEffects({ requestId: pendingRequestId, requestItemId: itemId, blocking: false }),
  ];
}

/** Raises the acceptance request for one candidate. A newer candidate ends the older open one. */
export function proposeCompletion(ctx: StorageWriteContext, row: GoalRow, input: Proposal): void {
  const { tx, now, generation } = ctx;
  if (!generation) throw new StorageOperationRefusalError('recovery_required');
  const { goal } = row;
  const { goalId, workspaceId, threadId, responsibleUserId } = goal;
  const { actor, coordinatorTurnId } = input;
  if (!coordinatorTurnId) throw new StorageOperationRefusalError('coordinator_required');
  if (!matchesGoal(row, input.candidate))
    throw new StorageOperationRefusalError('revision_conflict');
  requireDisclosure(row, input.candidate);
  const selection = completionSelection(
    tx,
    goal,
    goalContentRoot(ctx.dataRoot, workspaceId),
    input.caller
  );
  const candidate = StoredGoalCompletionCandidateV1Schema.parse({
    ...input.candidate,
    acceptedCards: selection.acceptedCards,
    unresolvedWork: [...selection.unresolvedWork, ...input.candidate.unresolvedWork],
    evidence: input.candidate.evidence.map((evidence) => {
      const found = goalEvidenceStatusInTx(tx, goal, evidence, input.caller);
      if (found.status === 'narrower') {
        throw workspaceVisibilityRefusal('goal-completion-evidence-workspace-wide');
      }
      if (found.status !== 'available' || (evidence.digest && evidence.digest !== found.digest))
        throw new StorageOperationRefusalError('goal_evidence_unavailable');
      return { ...evidence, digest: found.digest };
    }),
  });
  const { pendingRequestId, itemId } = idsOf(input.requestId);
  endGoalRequests(
    tx,
    row,
    { reason: 'completion-superseded', actorId: actor.userId, now },
    COMPLETION_ACCEPTANCE
  );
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
    governedIntent: {
      operation: COMPLETION_ACCEPTANCE,
      goalId,
      candidate,
      selectionDigest: selection.selectionDigest,
    },
    now,
  });
}
