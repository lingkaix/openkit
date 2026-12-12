import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import {
  isFinalOutcome,
  pendingRequestItemId,
  projectApprovalRequest,
  raisePendingRequest,
  readPendingRequest,
} from '../runtime/pending-requests.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { openWorkspaceDb } from './db.js';
import { applyScopedMigrations } from './migrate.js';

it('admits only writer outcomes for each Gate kind and keeps denial causes in the approval view', () => {
  const root = mkdtempSync(join(tmpdir(), 'gate-outcome-'));
  const workspaceId = 'ws_00000000-0000-7000-8000-000000000001';
  const db = openWorkspaceDb(root, workspaceId);
  onTestFinished(() => {
    db.sqlite.close();
    rmSync(root, { recursive: true, force: true });
  });
  applyScopedMigrations(db);
  const change = db.sqlite.prepare(
    'UPDATE pending_requests SET state=?, resolution=?, ending=? WHERE request_id=?'
  );
  for (const kind of ['approval', 'user-input'] as const) {
    const requestId = kind === 'approval' ? 'apr_gate' : 'uq_gate';
    raisePendingRequest(db.sqlite, {
      requestId,
      workspaceId,
      kind,
      threadId: testEntityId('th', kind),
      raisingTurnId: testEntityId('tu', kind),
      requestItemId: pendingRequestItemId(requestId, 'request'),
      requesterKind: 'assistant',
      responsibleUserId: 'usr_00000000-0000-7000-8000-000000000001',
      ...(kind === 'approval'
        ? {
            approval: {
              kind: 'permission' as const,
              title: 'Publish',
              description: 'Publish the result',
            },
          }
        : { questions: [{ id: 'q', question: 'Publish?' }] }),
      now: '2026-01-01T00:00:00.000Z',
    });
    const outcomes =
      kind === 'approval'
        ? [
            'pending::',
            'resolved:granted:',
            'resolved:denied:',
            'ended:denied:withdrawn',
            'ended:denied:invalidated',
          ]
        : ['pending::', 'resolved:answered:', 'ended::withdrawn', 'ended::invalidated'];
    for (const state of ['pending', 'resolved', 'ended']) {
      for (const resolution of [null, 'granted', 'denied', 'answered']) {
        for (const ending of [null, 'withdrawn', 'invalidated']) {
          const key = [state, resolution, ending].join(':');
          if (!outcomes.includes(key)) {
            expect(() => change.run(state, resolution, ending, requestId), key).toThrow(
              /pending_requests_outcome_check/
            );
            continue;
          }
          change.run(state, resolution, ending, requestId);
          const record = readPendingRequest(db.sqlite, requestId)!;
          expect(isFinalOutcome(record), key).toBe(state !== 'pending' && resolution !== 'granted');
          if (kind === 'approval')
            expect(projectApprovalRequest(record)?.status, key).toBe(
              ending === 'invalidated' ? 'expired' : (ending ?? resolution ?? 'pending')
            );
        }
      }
    }
  }
});
