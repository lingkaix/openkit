import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { listWorkspaceAuditEvents } from './audit-events.js';
import { AutomationStore } from './lib/automation-store.js';
import { createOperationInvocation } from './operation-composition.js';
import { ensureLocalUser } from './test-support/local-user.js';
import { createTestOperationsAdministrator } from './test-support/operations-delegation.js';
import {
  createTestCoreDb,
  createTestStore,
  createTestWorkspaceDb,
  disposeTestStore,
} from './test-support/store.js';
import { recordWorkspaceOwnerMembership } from './test-support/workspace-membership.js';

// Identity and Audit Data Safety. Preserve who acted and who owns the recurring work.
it('audits the presenting integration and assigns the schedule to its responsible User', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'schedule-identity-'));
  const coreDb = createTestCoreDb(dataRoot);
  const { actor, token } = await createTestOperationsAdministrator(coreDb);
  const store = createTestStore({ dataRoot });
  const { id: workspaceId } = await store.createWorkspace('Scheduled work');
  const { id: threadId } = await store.createThread(workspaceId, 'Target');
  recordWorkspaceOwnerMembership({ coreDb, workspaceId, ownerUserId: actor.userId });
  const db = createTestWorkspaceDb(dataRoot, workspaceId);
  try {
    const automationStore = new AutomationStore(coreDb);
    const invoke = createOperationInvocation({ coreDb, store, dataRoot, automationStore });
    const caller = { kind: 'public', actor } as const;
    const record = await invoke(
      'automation.create',
      { workspaceId, threadId, name: 'Weekly', intervalSeconds: 60, prompt: 'Prepare report' },
      caller
    );
    expect(record.responsibleUserId).toBe(actor.userId);
    expect(record.actor).toEqual({
      kind: 'automation',
      id: record.id,
      responsibleUserId: actor.userId,
    });
    const updated = await invoke(
      'automation.update',
      {
        automationId: record.id,
        expectedRevision: record.revision,
        status: 'active',
        scheduledAt: '2999-01-01T00:00:00.000Z',
      },
      caller
    );
    expect((await automationStore.getAutomation(record.id)).authorization).toEqual({
      userId: actor.userId,
      revision: updated.revision,
    });
    await invoke('automation.delete', { automationId: record.id }, caller);
    const events = listWorkspaceAuditEvents(db, workspaceId);
    for (const action of ['create', 'resume', 'delete']) {
      expect(events.find((event) => event.action === `recurring.schedule.${action}`)).toMatchObject(
        {
          actor: { kind: 'integration', id: token.tokenId, responsibleUserId: actor.userId },
          authentication: { credentialKind: 'token', credentialId: token.tokenId },
          resource: record.id,
        }
      );
    }
  } finally {
    await disposeTestStore(dataRoot, db, coreDb);
  }
});

it.each(['session', 'local'] as const)(
  'keeps the authenticated %s credential summary on a human schedule change',
  async (kind) => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'schedule-person-'));
    const coreDb = createTestCoreDb(dataRoot);
    const actor =
      kind === 'session'
        ? (await (await createTestOperationsAdministrator(coreDb)).signInOwner()).actor
        : { kind, userId: ensureLocalUser(coreDb) };
    const store = createTestStore({ dataRoot });
    const { id: workspaceId } = await store.createWorkspace('Personal schedule');
    const { id: threadId } = await store.createThread(workspaceId, 'Target');
    recordWorkspaceOwnerMembership({ coreDb, workspaceId, ownerUserId: actor.userId });
    const db = createTestWorkspaceDb(dataRoot, workspaceId);
    try {
      const invoke = createOperationInvocation({
        coreDb,
        store,
        dataRoot,
        automationStore: new AutomationStore(coreDb),
      });
      const record = await invoke(
        'automation.create',
        { workspaceId, threadId, name: 'Morning', intervalSeconds: 60, prompt: 'Prepare report' },
        { kind: 'public', actor }
      );
      const audit = listWorkspaceAuditEvents(db, workspaceId).find(
        (event) => event.action === 'recurring.schedule.create'
      );
      expect(audit).toMatchObject({
        actor: { kind: 'user', id: actor.userId },
        authentication: {
          credentialKind: kind,
          credentialId: actor.kind === 'session' ? actor.sessionId : null,
        },
        resource: record.id,
      });
    } finally {
      await disposeTestStore(dataRoot, db, coreDb);
    }
  }
);
