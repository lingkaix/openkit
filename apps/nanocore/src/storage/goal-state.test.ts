import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { expect, it, onTestFinished } from 'vitest';
import { readGoalState } from '../runtime/goal-native.js';
import { executeGoalOperation } from '../runtime/goal-owner.js';
import {
  denyPendingRequest,
  pendingRequestItemId,
  raisePendingRequest,
} from '../runtime/pending-requests.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { createTestStore, disposeTestStore } from '../test-support/store.js';
import { prepareWorkspaceGoalStops } from './control-store-recovery.js';
import { openWorkspaceDb } from './db.js';
import { goals } from './schema/goals.js';
import { readWorkspaceDrainCensus } from './workspace-lifecycle.js';

it('keeps a Failed Goal out of both the W5 census and its cancellation plan', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'goal-state-'));
  const store = createTestStore({ dataRoot });
  const { id: workspaceId } = await store.createWorkspace('Goal state');
  const db = openWorkspaceDb(dataRoot, workspaceId);
  onTestFinished(() => disposeTestStore(dataRoot, db));
  const userId = 'usr_00000000-0000-7000-8000-000000000001';
  const result = await executeGoalOperation(
    'goal.create',
    { workspaceId, requestId: '99999999-9999-4999-8999-999999999999', intent: 'Design' },
    { actor: { kind: 'local', userId } },
    store,
    db
  );
  const goal = result.goal!;
  const { goalId, threadId } = goal;
  const at = goal.createdAt;
  const write = (patch: object) =>
    db.db
      .update(goals)
      .set({ payloadJson: JSON.stringify({ ...goal, ...patch }) })
      .where(eq(goals.goalId, goalId))
      .run();
  expect(readWorkspaceDrainCensus(db)).toContain(`goal:${goalId}`);
  const state = () => readGoalState(db.sqlite, workspaceId, goalId);
  expect(state()).toBe('Blocked');
  write({ activePlanVersionId: 'plan' });
  expect(state()).toBe('Active');
  const requestId = 'ap_gate';
  raisePendingRequest(db.sqlite, {
    requestId,
    workspaceId,
    threadId,
    raisingTurnId: testEntityId('tu', 'goal-state'),
    requestItemId: pendingRequestItemId(requestId, 'request'),
    kind: 'approval',
    requesterKind: 'coordinator',
    responsibleUserId: userId,
    governedIntent: { operation: 'goal.completion.accept', goalId },
    approval: { kind: 'permission', title: 'Approve', description: 'Approve completion' },
    now: at,
  });
  expect(state()).toBe('Blocked');
  denyPendingRequest(db.sqlite, requestId, { kind: 'user', id: userId }, at);
  expect(state()).toBe('Active');
  write({ stopping: { at, actorId: userId, reason: 'Stopping', target_terminal: 'Cancelled' } });
  expect(state()).toBe('Stopping');
  expect(readWorkspaceDrainCensus(db)).toContain(`goal:${goalId}`);
  write({ disposition: { kind: 'cancelled', actorId: userId, at, reason: 'Cancelled' } });
  expect(state()).toBe('Cancelled');
  write({
    disposition: {
      kind: 'accepted',
      actorId: userId,
      at,
      pendingRequestId: requestId,
      candidate: {
        intentRevision: 1,
        intent: 'Design',
        planVersionId: 'plan',
        evidence: [],
        unresolvedWork: [],
        summary: 'Done',
      },
    },
  });
  expect(state()).toBe('Completed');
  write({ disposition: { kind: 'failed', actorId: userId, at, reason: 'Execution failed' } });
  expect(state()).toBe('Failed');
  expect(readWorkspaceDrainCensus(db)).not.toContain(`goal:${goalId}`);
  expect(
    prepareWorkspaceGoalStops(db, () => {
      throw new Error('No cancellation authority is needed');
    })
  ).toEqual([]);
});
