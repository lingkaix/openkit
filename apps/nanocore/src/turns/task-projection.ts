import type { StartTaskModeResponse } from '@openkit/app-api-schemas';
import type { Turn } from '@openkit/protocol';
import { listArtifactReviews } from '../history/artifact-reviews.js';
import type { WorkspaceHistoryScope } from '../history/work-history.js';
import { projectProductTurn } from './turn-error-presentation.js';

const STATES = {
  pending: 'queued',
  running: 'running',
  completed: 'completed',
  failed: 'failed',
  cancelled: 'cancelled',
  interrupted: 'cancelled',
} as const satisfies Record<Turn['status'], StartTaskModeResponse['state']>;

/**
 * Tells how one Turn of a Task stands, from the records of its Thread as they are now.
 *
 * A Task is its Thread with all of its Turns (`docs/core/work-model.md`), so nothing else is stored
 * for one that a person started. A Task of a Goal also has a record, because its Goal waits for it.
 *
 * @param waits Whether a request that this Turn raised waits for a person.
 */
export async function projectTask(
  history: WorkspaceHistoryScope,
  turn: Turn,
  waits: () => Promise<boolean>
): Promise<StartTaskModeResponse> {
  const { items, status } = turn;
  const artifactIds = [
    ...new Set(
      items.flatMap((item) => (item.type === 'artifact-reference' ? item.artifactId : []))
    ),
  ];
  const reviews = await Promise.all(artifactIds.map((id) => listArtifactReviews(history, id)));
  const answer = items.findLast(
    (item) => item.type === 'assistant-message' && item.status === 'completed'
  );
  return {
    turn: projectProductTurn(turn),
    state: status === 'completed' && (await waits()) ? 'awaiting-human' : STATES[status],
    completion:
      status === 'completed' && answer?.type === 'assistant-message'
        ? { itemId: answer.id, text: answer.text }
        : null,
    evidence: {
      itemIds: items.map(({ id }) => id),
      artifactIds,
      reviewIds: reviews.flat().map(({ reviewId }) => reviewId),
    },
    escalation: null,
  };
}
