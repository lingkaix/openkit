// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { StartTaskModeResponseSchema } from '@openkit/app-api-schemas';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { hasRegisteredWorkspaceMembershipReader } from '../auth/workspace-membership-context.js';
import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import { closeRetrievalServices } from '../retrieval-service.js';
import { shutdownControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import {
  createMainThreadTaskDispatchFixture,
  RC3_SCHED_AGENT_ID,
} from '../test-support/rc3-sched-membership-fixture.js';

afterAll(async () => {
  vi.unstubAllEnvs();
  await closeRetrievalServices();
  await shutdownControlStoreWorkerClient();
});

describe('RC3 SCHED witness (P-WEB-1: Main-thread detached scheduler dispatch Workspace membership)', () => {
  it('P-WEB-1 witness: task.start detached scheduler dispatch admits and executes the Turn without a Main synchronous membership reader', async () => {
    const fixture = await createMainThreadTaskDispatchFixture();
    try {
      expect(hasRegisteredWorkspaceMembershipReader()).toBe(false);

      const requestId = randomUUID();
      const started = await fixture.postOperation('task.start', {
        workspaceId: fixture.workspaceId,
        threadId: fixture.threadId,
        agentId: RC3_SCHED_AGENT_ID,
        input: 'Verify detached scheduler dispatch loads Workspace membership on Main.',
        requestId,
      });
      expect(started.status).toBe(202);
      const parsed = StartTaskModeResponseSchema.parse(started.json);
      const turnId = parsed.turn.id;

      const settledEntry = await fixture.waitForSettledAdmission(turnId);
      expect({
        status: settledEntry.status,
        denialReason: settledEntry.denialReason,
      }).toEqual({
        status: 'admitted',
        denialReason: null,
      });

      const attempts = fixture.listAttempts(turnId);
      expect(attempts).toHaveLength(1);
      expect(attempts[0]?.turnId).toBe(turnId);

      const turn = await fixture.waitForTurnCompleted(turnId);
      expect(turn.status).toBe('completed');
    } finally {
      await fixture.close();
    }
  });

  it('P-WEB-1 control: task.start scheduler dispatch succeeds on main when an active withWorkerWorkspaceMembership context spans detached dispatch', async () => {
    const fixture = await createMainThreadTaskDispatchFixture();
    try {
      expect(hasRegisteredWorkspaceMembershipReader()).toBe(false);

      const outcome = await withWorkerWorkspaceMembership(
        fixture.coreDb,
        {
          mode: 'workspace',
          workspaceId: fixture.workspaceId,
          memberUserIds: [fixture.localUserId],
        },
        async () => {
          const requestId = randomUUID();
          const started = await fixture.postOperation('task.start', {
            workspaceId: fixture.workspaceId,
            threadId: fixture.threadId,
            agentId: RC3_SCHED_AGENT_ID,
            input: 'Control path with active Worker-fetched Workspace membership context.',
            requestId,
          });
          expect(started.status).toBe(202);
          const parsed = StartTaskModeResponseSchema.parse(started.json);
          const turnId = parsed.turn.id;

          const settledEntry = await fixture.waitForSettledAdmission(turnId);
          const attempts = fixture.listAttempts(turnId);
          const turn = await fixture.waitForTurnCompleted(turnId);
          return { turnId, settledEntry, attempts, turn };
        }
      );

      expect({
        status: outcome.settledEntry.status,
        denialReason: outcome.settledEntry.denialReason,
      }).toEqual({
        status: 'admitted',
        denialReason: null,
      });
      expect(outcome.attempts).toHaveLength(1);
      expect(outcome.attempts[0]?.turnId).toBe(outcome.turnId);
      expect(outcome.turn.status).toBe('completed');
    } finally {
      await fixture.close();
    }
  });
});
