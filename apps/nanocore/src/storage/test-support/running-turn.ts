import { allocateEntityId, type TurnMetadata } from '@openkit/protocol';
import type { WorkspaceHistoryScope } from '../../runtime/work-history.js';
import { createThread, createTurn, type NewTurn } from '../../runtime/work-history-writes.js';

const TIME = '2026-12-22T00:00:00.000Z';

/** Starts a Turn in a new private Thread of one member. */
export async function startPrivateTurn(
  scope: WorkspaceHistoryScope,
  userId: string,
  captureCoverage?: NewTurn['captureCoverage']
): Promise<TurnMetadata> {
  const { owner } = scope;
  const thread = await createThread(scope, {
    id: allocateEntityId('th'),
    owner,
    name: 'A Thread',
    preview: 'A Thread',
    status: 'active',
    entryPath: 'conversation',
    visibility: 'private',
    privateOwnerUserId: userId,
    createdAt: TIME,
    updatedAt: TIME,
  } as never);
  return createTurn(scope, {
    turn: {
      id: allocateEntityId('tu'),
      owner,
      threadId: thread.id,
      triggerActor: { kind: 'user', id: userId },
      error: null,
      configVersion: null,
      startedAt: null,
      completedAt: null,
      durationMs: null,
    },
    preview: 'Do it',
    start: true,
    ...(captureCoverage ? { captureCoverage } : {}),
  });
}
