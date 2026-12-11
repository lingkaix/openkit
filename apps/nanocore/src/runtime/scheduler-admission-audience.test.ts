import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PROTOCOL_VERSION } from '@openkit/protocol';
import { Hono } from 'hono';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import type { AuthVariables } from '../auth/middleware.js';
import { registerOperationJsonRoutes } from '../operation-json-routes.js';
import {
  createSchedulerAdmissionEntry,
  denySchedulerAdmissionEntry,
} from '../scheduler-records.js';
import { openCoreDb } from '../storage/db.js';
import { applyMigrations } from '../storage/migrate.js';
import { createDemoStore } from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { operationRequest } from '../test-support/operation-request.js';
import { schedulerFixtureInput } from '../test-support/scheduler-admissions.js';
import { disposeTestStore } from '../test-support/store.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';

describe('scheduler admission thread audience', () => {
  it('hides private Thread queue rows and denies child mutations with a nondisclosing 404', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-scheduler-admission-audience-'));
    const coreDb = openCoreDb(dataRoot);
    onTestFinished(() => disposeTestStore(dataRoot, coreDb));
    applyMigrations(coreDb);
    ensureLocalUser(coreDb);
    const store = await createDemoStore({ dataRoot });
    recordWorkspaceOwnerMembership({
      coreDb,
      ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    });
    const shared = await store.createThread(
      'ws_00000000-0000-7000-8000-000000000001',
      'Shared admission'
    );
    const privateThread = await store.createThread(
      'ws_00000000-0000-7000-8000-000000000001',
      'SECRET_PRIVATE_ADMISSION',
      undefined,
      'conversation',
      { visibility: 'private', privateOwnerUserId: 'usr_00000000-0000-76a2-91eb-629d90835e80' }
    );
    const ownPrivate = await store.createThread(
      'ws_00000000-0000-7000-8000-000000000001',
      'Owner private admission',
      undefined,
      'conversation',
      { visibility: 'private', privateOwnerUserId: 'usr_00000000-0000-7000-8000-000000000001' }
    );

    for (const [queueEntryId, threadId] of [
      ['queue_shared', shared.id],
      ['queue_foreign_private', privateThread.id],
      ['queue_own_private', ownPrivate.id],
    ] as const) {
      const workspaceId = 'ws_00000000-0000-7000-8000-000000000001';
      const turnId = testEntityId('tu', `turn_${queueEntryId}`);
      createSchedulerAdmissionEntry(coreDb, {
        backendId: 'nanohost',
        triggerActor: { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' },
        queueEntryId,
        workspaceId,
        threadId,
        turnId,
        inputRef: schedulerFixtureInput(workspaceId, turnId, `Admission for ${threadId}.`),
        requestedAgentId: 'agent_codex_host',
        profileRef: 'agent_codex_host',
      });
    }
    denySchedulerAdmissionEntry(coreDb, {
      queueEntryId: 'queue_foreign_private',
      denialReason: 'authority-denied',
    });
    denySchedulerAdmissionEntry(coreDb, {
      queueEntryId: 'queue_own_private',
      denialReason: 'authority-denied',
    });

    const app = new Hono<{ Variables: AuthVariables }>();
    app.use('*', async (c, next) => {
      c.set('actor', { kind: 'session', userId: 'usr_00000000-0000-7000-8000-000000000001' });
      c.set('workspaceAccess', {
        isOwner: true,
        kind: 'workspace',
        policyOperation: 'turn.run',
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      });
      await next();
    });
    const repositoryWorkspaceDb = vi.fn(() => {
      throw new Error('Private Thread admissions must fail before opening workspace storage.');
    });
    registerOperationJsonRoutes({
      app,
      inflightCommands: new WeakMap(),
      coreDb,
      requestStore: () => store,
      repositoryWorkspaceDb,
    });

    const listed = await app.request(
      ...operationRequest('scheduler.list', {
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      })
    );
    const listedBody = await listed.json();

    expect(listed.status).toBe(200);
    expect(
      listedBody.items.map((item: { queueEntryId: string }) => item.queueEntryId).sort()
    ).toEqual(['queue_own_private', 'queue_shared']);
    expect(JSON.stringify(listedBody)).not.toContain(privateThread.id);
    expect(JSON.stringify(listedBody)).not.toContain('queue_foreign_private');

    const hiddenRetry = await app.request(
      ...operationRequest(
        'scheduler.retry',
        {
          workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
          queueEntryId: 'queue_foreign_private',
        },
        { method: 'POST' }
      )
    );
    const hiddenCancel = await app.request(
      ...operationRequest(
        'scheduler.cancel',
        {
          workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
          queueEntryId: 'queue_foreign_private',
        },
        { method: 'POST' }
      )
    );
    const missingRetry = await app.request(
      ...operationRequest(
        'scheduler.retry',
        { workspaceId: 'ws_00000000-0000-7000-8000-000000000001', queueEntryId: 'queue_missing' },
        { method: 'POST' }
      )
    );
    const missingCancel = await app.request(
      ...operationRequest(
        'scheduler.cancel',
        { workspaceId: 'ws_00000000-0000-7000-8000-000000000001', queueEntryId: 'queue_missing' },
        { method: 'POST' }
      )
    );
    const hiddenRetryText = await hiddenRetry.text();
    const hiddenCancelText = await hiddenCancel.text();
    const missingRetryText = await missingRetry.text();
    const missingCancelText = await missingCancel.text();

    expect(hiddenRetry.status).toBe(404);
    expect(hiddenCancel.status).toBe(404);
    expect(missingRetry.status).toBe(hiddenRetry.status);
    expect(missingCancel.status).toBe(hiddenCancel.status);
    expect(JSON.parse(hiddenRetryText)).toEqual({
      protocolVersion: PROTOCOL_VERSION,
      code: 'not_found',
      message: 'Thread not found.',
    });
    expect(JSON.parse(hiddenCancelText)).toEqual({
      protocolVersion: PROTOCOL_VERSION,
      code: 'not_found',
      message: 'Thread not found.',
    });
    expect(missingRetryText).toBe(hiddenRetryText);
    expect(missingCancelText).toBe(hiddenCancelText);
    expect(
      coreDb.sqlite
        .prepare('SELECT status FROM scheduler_admission_entries WHERE queue_entry_id = ?')
        .get('queue_foreign_private')
    ).toEqual({ status: 'denied' });
    expect(repositoryWorkspaceDb).not.toHaveBeenCalled();
  });
});
