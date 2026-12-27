import type { GoalCard, GoalRecord, GoalView } from '@openkit/protocol/retained';

/** A convergent Goal with no authority to start work. */
export const boardDefaults = {
  goalMode: 'convergent',
  delegationRevision: null,
  paused: null,
  lastCadenceTickAt: null,
  completionEvidence: [],
  settings: {
    maxConcurrentTasks: null,
    approvalPolicy: { boardChanges: 'structural-only' },
    maxReturnsBeforeStop: null,
    reviewCadenceSeconds: null,
  },
} as const satisfies Partial<GoalRecord>;

/** A selected card with no predecessors, decisions or deliveries. */
export const selectedCard = {
  requirementRevision: 0,
  acceptanceCriteria: [],
  line: null,
  wave: null,
  labels: [],
  archived: null,
  disposition: 'selected',
  dispositionReason: null,
  parentCardId: null,
  dependsOn: [],
  replacedBy: [],
  claimedScopes: [],
  startAt: null,
  dueAt: null,
  dueAtRequired: false,
  upstreamInputs: [],
  acceptedDelivery: null,
  designatedKnowledgePages: [],
} as const satisfies Partial<GoalCard>;

/** First Worker assignment on a card, not itself proof of an accepted delivery. */
export const firstAssignment = {
  taskSequence: 1,
  requirementRevision: 0,
  role: 'worker',
  deliveryItemId: null,
  cadenceTickAt: null,
} as const satisfies Partial<GoalView['tasks'][number]>;

/** The summary deliberately omits the exact proposed change. */
export function boardRequest(): GoalView['requests'][number] {
  return {
    requestId: 'ap1',
    turnId: 'tu_00000000-0000-7da3-a7fc-80982f9b215e',
    operation: 'goal.change.propose',
    state: 'pending',
    resolution: null,
    reason: null,
    decidingActorId: null,
    claim: 'unclaimed',
    disposition: null,
    exactIntent: {
      operation: 'goal.change.propose',
      goalId: 'g1',
      intentRevision: 0,
      summary: 'Update this release',
      operations: [
        {
          op: 'card.edit',
          cardId: 'c1',
          expectedRevision: 2,
          description: 'Check the signed release',
        },
      ],
      affectedCardRevisions: [{ cardId: 'c1', revision: 2 }],
      proposalDigest: `sha256:${'a'.repeat(64)}`,
    },
  };
}
