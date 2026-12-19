import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { listWorkspaceAuditEvents } from './audit-events.js';
import { createAutomationOperationImplementations } from './automation-operations.js';
import { AutomationStore } from './lib/automation-store.js';
import { type CoreDb, openCoreDb, openWorkspaceDb } from './storage/db.js';
import { applyMigrations } from './storage/migrate.js';
import { createApp } from './test-support/app.js';
import { testEntityId } from './test-support/entity-ids.js';
import { ensureLocalUser } from './test-support/local-user.js';
import { queueTestOccurrence } from './test-support/scheduling.js';
import { createTestStore, disposeTestStore } from './test-support/store.js';
import { recordWorkspaceOwnerMembership } from './test-support/workspace-membership.js';

const owned: { root: string; db: CoreDb }[] = [];
async function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'automation-api-'));
  const db = openCoreDb(root);
  owned.push({ root, db });
  applyMigrations(db);
  const localUserId = ensureLocalUser(db);
  const store = createTestStore({ dataRoot: root });
  const workspace = await store.createWorkspace('Recurring');
  const thread = await store.createThread(workspace.id, 'Target');
  recordWorkspaceOwnerMembership({
    coreDb: db,
    workspaceId: workspace.id,
    ownerUserId: localUserId,
  });
  let instant = '2026-10-16T00:00:00.000Z';
  const automationStore = new AutomationStore(db, () => instant);
  const app = createApp({ store, coreDb: db, dataRoot: root, automationStore });
  const request = (id: string, input: unknown) =>
    app.request(`/api/app/operations/automation.${id}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(input),
    });
  const input = {
    workspaceId: workspace.id,
    threadId: thread.id,
    name: 'Poll',
    intervalSeconds: 60,
    prompt: 'Inspect status',
  };
  return {
    db,
    localUserId,
    store,
    workspace,
    thread,
    automationStore,
    app,
    request,
    input,
    setTime: (value: string) => {
      instant = value;
    },
  };
}
afterEach(async () => {
  for (const { root, db } of owned.splice(0)) await disposeTestStore(root, db);
});

describe('fixed-interval automation operations', () => {
  it('creates paused, resumes with exact time, pauses, edits, and retains a deleted tombstone', async () => {
    const { request, input, automationStore, localUserId } = await fixture();
    const created = await request('create', input);
    expect(created.status).toBe(201);
    const schedule = await created.json();
    expect(schedule).toMatchObject({
      status: 'paused',
      revision: 1,
      responsibleUserId: localUserId,
    });
    const active = await request('update', {
      automationId: schedule.id,
      expectedRevision: 1,
      status: 'active',
      scheduledAt: '2999-01-01T00:00:00.000Z',
    });
    expect(active.status).toBe(200);
    const paused = await request('update', {
      automationId: schedule.id,
      expectedRevision: 2,
      status: 'paused',
    });
    expect(paused.status).toBe(200);
    const edited = await request('update', {
      automationId: schedule.id,
      expectedRevision: 3,
      prompt: 'Updated input',
    });
    expect(edited.status).toBe(200);
    expect(await edited.json()).toMatchObject({ revision: 4, prompt: 'Updated input' });
    expect((await request('delete', { automationId: schedule.id })).status).toBe(204);
    const { authorization, ...deleted } = await automationStore.getAutomation(schedule.id);
    expect(authorization).toBeNull();
    expect(await (await request('list', {})).json()).toEqual({ items: [deleted] });
    expect(deleted.status).toBe('deleted');
  });

  it('rejects cron, short cadence, actor substitution, missing target, stale revision and invalid resume', async () => {
    const { request, input } = await fixture();
    for (const invalid of [
      { ...input, cron: '* * * * *' },
      { ...input, intervalSeconds: 4 },
      { ...input, responsibleUserId: testEntityId('usr', 'user_substitute') },
    ])
      expect((await request('create', invalid)).status).toBe(400);
    expect(
      (await request('create', { ...input, threadId: testEntityId('th', 'th_missing') })).status
    ).toBe(404);
    const schedule = await (await request('create', input)).json();
    expect(
      (
        await request('update', {
          automationId: schedule.id,
          expectedRevision: 99,
          status: 'paused',
        })
      ).status
    ).toBe(409);
    expect(
      (
        await request('update', {
          automationId: schedule.id,
          expectedRevision: 1,
          status: 'active',
        })
      ).status
    ).toBe(409);
  });

  it('lists admitted Workspace definitions without treating the responsible user as a privilege tier', async () => {
    const { db, store, input, automationStore } = await fixture();
    const created = await automationStore.createAutomation(
      testEntityId('usr', 'user_creator'),
      input
    );
    const operations = createAutomationOperationImplementations({
      coreDb: db,
      store,
      automationStore,
    });
    const context = {
      kind: 'public',
      actor: { kind: 'session', userId: testEntityId('usr', 'user_member') },
      actorRef: { kind: 'user', id: testEntityId('usr', 'user_member') },
      scope: { kind: 'authorized-workspace-set', workspaceIds: [input.workspaceId] },
    } as const;
    expect(await operations['automation.list']({}, context)).toEqual({ items: [created] });
    expect(
      await operations['automation.list'](
        {},
        { ...context, scope: { ...context.scope, workspaceIds: [] } }
      )
    ).toEqual({ items: [] });
    expect(created.actor).toEqual({
      kind: 'automation',
      id: created.id,
      responsibleUserId: testEntityId('usr', 'user_creator'),
    });
  });
});

it('paginates lossless ranges directly and joins accepted-but-queued truth without exposing host roots', async () => {
  const { request, input, automationStore, store, db, setTime } = await fixture();
  const schedule = await (
    await request('create', {
      ...input,
      agentId: 'worker',
      profileId: 'default',
      modelId: 'openai/gpt-5.2',
      intervalSeconds: 3600,
    })
  ).json();
  expect(
    (
      await request('update', {
        automationId: schedule.id,
        expectedRevision: 1,
        status: 'active',
        scheduledAt: '2026-10-16T00:00:00.000Z',
      })
    ).status
  ).toBe(200);
  setTime('2026-10-16T01:00:00.000Z');
  const [occurrence] = await automationStore.collectScanCandidates('2026-10-16T01:00:00.000Z');
  await queueTestOccurrence(automationStore, store, occurrence!);
  const first = await request('history', { automationId: schedule.id, limit: 1 });
  expect(first.status).toBe(200);
  const firstPage = await first.json();
  expect(firstPage).toMatchObject({
    items: [
      {
        kind: 'occurrence',
        record: {
          state: 'admission-accepted',
          schedulerStatus: 'queued',
          resolvedSelection: { agentId: 'worker', profileId: 'default', modelId: 'openai/gpt-5.2' },
        },
      },
    ],
    nextBefore: '2026-10-16T01:00:00.000Z',
  });
  expect(JSON.stringify(firstPage)).not.toContain(db.dataRoot);
  expect(JSON.stringify(firstPage)).not.toContain('private-backend');
  const secondPage = await (
    await request('history', { automationId: schedule.id, limit: 1, before: firstPage.nextBefore })
  ).json();
  expect(secondPage).toMatchObject({
    items: [
      {
        kind: 'expired-range',
        record: {
          firstScheduledAt: '2026-10-16T00:00:00.000Z',
          lastScheduledAt: '2026-10-16T00:00:00.000Z',
          count: 1,
        },
      },
    ],
    nextBefore: null,
  });
});

it('attributes a member edit to the actual caller while preserving the responsible actor', async () => {
  const { db, store, input, automationStore, localUserId } = await fixture();
  // The fixture's owner-created active membership is distinct from the retained responsible actor.
  const schedule = await automationStore.createAutomation(
    testEntityId('usr', 'user_creator'),
    input
  );
  const operations = createAutomationOperationImplementations({
    coreDb: db,
    store,
    automationStore,
  });
  const context = {
    kind: 'public',
    actor: { kind: 'session', userId: localUserId },
    actorRef: { kind: 'user', id: localUserId },
    authentication: { credentialKind: 'session', credentialId: null },
    scope: {
      kind: 'workspace',
      workspaceId: input.workspaceId,
      policyOperation: 'workspace.configure',
    },
    resolvedLineage: {
      workspaceId: input.workspaceId,
      ownerUserId: testEntityId('usr', 'user_creator'),
    },
  } as const;
  const edited = await operations['automation.update'](
    { automationId: schedule.id, expectedRevision: 1, name: 'Updated by member' },
    context
  );
  expect(edited.actor).toEqual(schedule.actor);
  const workspaceDb = openWorkspaceDb(db.dataRoot, input.workspaceId);
  try {
    expect(
      listWorkspaceAuditEvents(workspaceDb, input.workspaceId)
        .filter(({ action }) => action === 'recurring.schedule.edit')
        .map(({ actor }) => actor)
    ).toEqual([{ kind: 'user', id: localUserId }]);
  } finally {
    workspaceDb.sqlite.close();
  }
});
