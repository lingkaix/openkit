import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AutomationRecord } from '@openkit/app-api-schemas';
import { afterEach, expect, it, vi } from 'vitest';
import { listWorkspaceAuditEvents } from '../audit-events.js';
import {
  createOpenKitAccessTokenRecord,
  revokeOpenKitAccessTokenRecord,
} from '../auth/access-token-store.js';
import type { Actor } from '../auth/identity.js';
import { isWorkspaceOperationAuthorized } from '../auth/operation-authorizer.js';
import { createAutomationOperationImplementations } from '../automation-operations.js';
import { AutomationMutationError, AutomationStore } from '../lib/automation-store.js';
import { FsStore } from '../lib/store.js';
import type { AdmittedOperationContext } from '../operation-contract.js';
import { OperationError } from '../operation-error.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import {
  ControlStoreWorkerError,
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from './control-store-worker-client.js';
import { type CoreDb, openCoreDb, openWorkspaceDb, type WorkspaceDb } from './db.js';
import { applyMigrations } from './migrate.js';
import { nativeProductScope } from './workspace-file-records.js';

const fixtures: { root: string; db: CoreDb; workspaceDb: WorkspaceDb }[] = [];
const start = '2026-11-02T00:00:00.000Z';
const sealedAt = '2026-11-02T00:11:00.000Z';
const otherUser = testEntityId('usr', 'definition-editor');
const defaults = {
  name: 'Inspect status',
  prompt: '  Keep the exact instruction.\nInspect status. 🚀  ',
  intervalSeconds: 60,
  agentId: 'worker-exact',
  profileId: 'provider/exact',
  modelId: 'model-exact',
};

afterEach(async () => {
  for (const { db } of fixtures) if (db.sqlite.open) db.sqlite.pragma('query_only = OFF');
  await shutdownControlStoreWorkerClient();
  for (const { root, db, workspaceDb } of fixtures.splice(0)) {
    workspaceDb.sqlite.close();
    if (db.sqlite.open) db.sqlite.close();
    rmSync(root, { recursive: true, force: true });
  }
});

/** Completes real Core setup before the connection-local Main write prohibition. */
async function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'automation-definition-owner-'));
  const db = openCoreDb(root);
  applyMigrations(db);
  const userId = ensureLocalUser(db);
  const products = new FsStore({ dataRoot: root });
  const workspace = await products.createWorkspace('Schedule owner');
  const thread = await products.createThread(workspace.id, 'Target');
  const definition = { ...defaults, workspaceId: workspace.id, threadId: thread.id };
  const workspaceDb = openWorkspaceDb(root, workspace.id);
  fixtures.push({ root, db, workspaceDb });
  recordWorkspaceOwnerMembership({
    coreDb: db,
    workspaceId: definition.workspaceId,
    ownerUserId: userId,
  });
  let timestamp = start;
  const store = new AutomationStore(db, () => timestamp);
  return {
    db,
    workspaceDb,
    definition,
    products,
    userId,
    store,
    setTime: (value: string) => {
      timestamp = value;
    },
  };
}

/** Opens the actual existing native owner before making only Main query-only. */
async function prohibitMainWrites(db: WorkspaceDb) {
  const scope = nativeProductScope(db.dataRoot, { kind: 'workspace', workspaceId: db.workspaceId });
  await getControlStoreWorkerClient().open({
    database: `workspace:${scope.path}`,
    path: scope.path,
    dataRoot: db.dataRoot,
    create: false,
    initialize: 'workspace',
    productOwner: scope.owner,
    contentMount: scope.contentMount,
  });
  expect(
    db.sqlite.prepare('SELECT count(*) AS count FROM recurring_schedules').get()
  ).toBeDefined();
  db.sqlite.pragma('query_only = ON');
  expect(db.sqlite.pragma('query_only', { simple: true })).toBe(1);
}

/** Observes all committed Core rows, including untouched families, without writing. */
function allRows(f: Awaited<ReturnType<typeof fixture>>) {
  return [rows(f.db), rows(f.workspaceDb)];
}
function rows(db: CoreDb | WorkspaceDb) {
  const tables = db.sqlite
    .prepare("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name")
    .all() as { name: string }[];
  return tables.map(({ name }) => [
    name,
    db.sqlite
      .prepare(`SELECT * FROM "${name.replaceAll('"', '""')}"`)
      .all()
      .map((row) => JSON.stringify(row))
      .sort(),
  ]);
}

/** Checks both the public record and the indexed canonical definition after acknowledgement. */
async function expectDefinition(
  db: WorkspaceDb,
  store: AutomationStore,
  expected: AutomationRecord
) {
  expect(await store.getAutomation(expected.id)).toEqual(expected);
  const row = db.sqlite
    .prepare('SELECT * FROM recurring_schedules WHERE id = ?')
    .get(expected.id) as Record<string, unknown>;
  expect({ ...row, record_json: JSON.parse(row.record_json as string) }).toEqual({
    id: expected.id,
    workspace_id: expected.workspaceId,
    responsible_user_id: expected.responsibleUserId,
    status: expected.status,
    revision: expected.revision,
    next_scheduled_at:
      expected.nextScheduledAt === null ? null : Date.parse(expected.nextScheduledAt),
    record_json: expected,
    schema_version: 1,
  });
}

it('publishes exact definitions, old-cadence history and attributed Audit while Main cannot write', async () => {
  const f = await fixture();
  const { definition } = f;
  await prohibitMainWrites(f.workspaceDb);
  // Expected RED before cutover: the real create attempts a write on the query-only Main handle.
  const created = await f.store.createAutomation(f.userId, definition);
  const expected: AutomationRecord = {
    ...definition,
    id: created.id,
    responsibleUserId: f.userId,
    actor: { kind: 'automation', id: created.id, responsibleUserId: f.userId },
    status: 'paused',
    authorization: null,
    revision: 1,
    nextScheduledAt: null,
    greatestAccountedScheduledAt: null,
    createdAt: start,
    updatedAt: start,
    deletedAt: null,
  };
  expect(created).toEqual(expected);
  await expectDefinition(f.workspaceDb, f.store, expected);
  const active = await f.store.updateAutomation(otherUser, created.id, {
    expectedRevision: 1,
    status: 'active',
    scheduledAt: start,
  });
  expect(active).toEqual({
    ...expected,
    status: 'active',
    authorization: { userId: otherUser, revision: 2 },
    revision: 2,
    nextScheduledAt: start,
  });
  f.setTime(sealedAt);
  const paused = await f.store.updateAutomation(otherUser, created.id, {
    expectedRevision: 2,
    status: 'paused',
  });
  expect(paused).toEqual({
    ...expected,
    revision: 3,
    greatestAccountedScheduledAt: sealedAt,
    updatedAt: sealedAt,
  });
  await expectDefinition(f.workspaceDb, f.store, paused);
  const history = await f.store.listHistory(created.id, 128);
  expect(history.nextBefore).toBeNull();
  expect(history.items).toHaveLength(1);
  const snapshot = {
    threadId: definition.threadId,
    actor: expected.actor,
    prompt: definition.prompt,
    agentId: definition.agentId,
    profileId: definition.profileId,
    modelId: definition.modelId,
  };
  const range = history.items.find((entry) => entry.kind === 'expired-range')!;
  expect(range.record).toEqual({
    id: expect.any(String),
    scheduleId: created.id,
    workspaceId: definition.workspaceId,
    definitionRevision: 2,
    intervalSeconds: 60,
    firstScheduledAt: start,
    lastScheduledAt: sealedAt,
    count: 12,
    snapshot,
    reason: 'deadline_elapsed',
    createdAt: sealedAt,
    terminalAt: sealedAt,
  });
  const edited = await f.store.updateAutomation(otherUser, created.id, {
    expectedRevision: 3,
    prompt: '  New instruction.\nKeep exact bytes.  ',
    intervalSeconds: 120,
    agentId: null,
  });
  expect(edited).toEqual({
    ...paused,
    revision: 4,
    prompt: '  New instruction.\nKeep exact bytes.  ',
    intervalSeconds: 120,
    agentId: undefined,
  });
  expect(edited).not.toHaveProperty('agentId');
  const resumed = await f.store.updateAutomation(otherUser, created.id, {
    expectedRevision: 4,
    status: 'active',
    scheduledAt: '2026-11-02T00:12:00.000Z',
  });
  expect(resumed).toEqual({
    ...edited,
    authorization: { userId: otherUser, revision: 5 },
    revision: 5,
    status: 'active',
    nextScheduledAt: '2026-11-02T00:12:00.000Z',
  });
  f.setTime('2026-11-02T00:14:00.000Z');
  await f.store.deleteAutomation(otherUser, created.id);
  await expectDefinition(f.workspaceDb, f.store, {
    ...edited,
    revision: 6,
    status: 'deleted',
    greatestAccountedScheduledAt: '2026-11-02T00:14:00.000Z',
    updatedAt: '2026-11-02T00:14:00.000Z',
    deletedAt: '2026-11-02T00:14:00.000Z',
  });
  const deletedHistory = await f.store.listHistory(created.id, 128);
  expect(deletedHistory.items.slice(1)).toEqual(history.items);
  expect(deletedHistory.items[0]).toEqual({
    kind: 'expired-range',
    record: {
      ...range.record,
      id: expect.any(String),
      definitionRevision: 5,
      intervalSeconds: 120,
      firstScheduledAt: '2026-11-02T00:12:00.000Z',
      lastScheduledAt: '2026-11-02T00:14:00.000Z',
      count: 2,
      snapshot: { ...snapshot, prompt: edited.prompt, agentId: undefined },
      createdAt: '2026-11-02T00:14:00.000Z',
      terminalAt: '2026-11-02T00:14:00.000Z',
    },
  });
  const audits = listWorkspaceAuditEvents(f.workspaceDb, definition.workspaceId);
  const definitions = audits
    .filter((event) => event.action.startsWith('recurring.schedule.'))
    .sort((left, right) => left.resourceRevision! - right.resourceRevision!);
  expect(
    definitions.map(
      ({ action, resourceRevision, actor, workspaceId, threadId, resource, outcome, summary }) => ({
        action,
        resourceRevision,
        actor,
        workspaceId,
        threadId,
        resource,
        outcome,
        summary,
      })
    )
  ).toEqual(
    ['create', 'resume', 'pause', 'edit', 'resume', 'delete'].map((action, index) => ({
      action: `recurring.schedule.${action}`,
      resourceRevision: index + 1,
      actor: { kind: 'user', id: index === 0 ? f.userId : otherUser },
      workspaceId: definition.workspaceId,
      threadId: definition.threadId,
      resource: created.id,
      outcome: 'succeeded',
      summary: `Recurring schedule ${action}.`,
    }))
  );
  const ranges = audits.filter((event) => event.action === 'recurring.expired-range.record');
  expect(ranges).toHaveLength(2);
  for (const { record } of deletedHistory.items) {
    if (!('count' in record)) throw new Error('Expected sealed prefix');
    expect(ranges).toContainEqual(
      expect.objectContaining({
        resource: record.id,
        actor: expected.actor,
        workspaceId: definition.workspaceId,
        threadId: definition.threadId,
        resourceRevision: record.definitionRevision,
        outcome: 'failed',
        summary: `Expired nominal range ${record.firstScheduledAt} through ${record.lastScheduledAt}; count ${record.count}.`,
      })
    );
  }
  const committed = allRows(f);
  await f.store.deleteAutomation(otherUser, created.id);
  expect(allRows(f)).toEqual(committed);
  expect(f.workspaceDb.sqlite.pragma('query_only', { simple: true })).toBe(1);
});

it('refuses a public definition mutation when its real bearer is revoked after post-open admission', async () => {
  const f = await fixture();
  const { definition } = f;
  const store = f.products;
  const workspace = { id: definition.workspaceId };
  const thread = { id: definition.threadId };
  const input = { ...definition, workspaceId: workspace.id, threadId: thread.id };
  const target = await f.store.createAutomation(f.userId, input);
  const active = await f.store.updateAutomation(f.userId, target.id, {
    expectedRevision: 1,
    status: 'active',
    scheduledAt: start,
  });
  const [pending] = await f.store.collectScanCandidates(start);
  expect(pending?.scheduleId).toBe(target.id);
  const scanned = await f.store.getAutomation(target.id);
  expect(scanned).toEqual({
    ...active,
    greatestAccountedScheduledAt: start,
    nextScheduledAt: '2026-11-02T00:01:00.000Z',
  });
  const issued = createOpenKitAccessTokenRecord(f.db, {
    ownerUserId: f.userId,
    scope: 'workspace',
    workspaceIds: [workspace.id],
    expiresAt: '2999-01-01T00:00:00.000Z',
    now: new Date(start),
    secret: `okt_${'a'.repeat(43)}`,
  });
  const actor: Actor = {
    kind: 'token',
    userId: f.userId,
    tokenId: issued.tokenId,
    tokenScope: issued.record.scope,
    tokenWorkspaceIds: [workspace.id],
  };
  const access = { mutating: true, policyOperation: 'workspace.configure' } as const;
  let rechecks = 0;
  const context = {
    kind: 'public',
    actor,
    actorRef: { kind: 'user', id: f.userId },
    authentication: { credentialKind: 'token', credentialId: issued.tokenId },
    scope: { kind: 'workspace', workspaceId: workspace.id },
    resolvedLineage: { workspaceId: workspace.id, ownerUserId: f.userId },
    recheckAdmission: async () => {
      rechecks += 1;
      if (!isWorkspaceOperationAuthorized(f.db, actor, workspace.id, access))
        throw new OperationError('workspace_access_denied', 'Workspace access denied.', 403);
    },
  } satisfies AdmittedOperationContext;
  const operations = createAutomationOperationImplementations({
    coreDb: f.db,
    store,
    automationStore: f.store,
  });
  expect(isWorkspaceOperationAuthorized(f.db, actor, workspace.id, access)).toBe(true);
  await prohibitMainWrites(f.workspaceDb);
  // A real admitted public Actor must publish; unconditional refusal cannot satisfy this case.
  const control = await operations['automation.create'](input, context);
  expect(control).toEqual({
    ...input,
    id: control.id,
    responsibleUserId: f.userId,
    actor: { kind: 'automation', id: control.id, responsibleUserId: f.userId },
    status: 'paused',
    authorization: null,
    revision: 1,
    nextScheduledAt: null,
    greatestAccountedScheduledAt: null,
    createdAt: start,
    updatedAt: start,
    deletedAt: null,
  });
  await expectDefinition(f.workspaceDb, f.store, control);
  expect(rechecks).toBe(1);
  expect(
    listWorkspaceAuditEvents(f.workspaceDb, definition.workspaceId).filter(
      (event) => event.resource === control.id
    )
  ).toEqual([
    expect.objectContaining({
      action: 'recurring.schedule.create',
      resourceRevision: 1,
      workspaceId: workspace.id,
      threadId: thread.id,
      actor: { kind: 'user', id: f.userId },
      outcome: 'succeeded',
    }),
  ]);

  f.setTime(sealedAt);
  const client = getControlStoreWorkerClient();
  const submit = client.automationScanner.bind(client);
  let revokedRows: ReturnType<typeof allRows> | undefined;
  const posted = vi
    .spyOn(client, 'automationScanner')
    .mockImplementation(async (database, request) => {
      if (database !== `workspace:${f.workspaceDb.sqlite.name}` || request.action !== 'definition')
        return await submit(database, request);
      expect(rechecks).toBe(2);
      expect(isWorkspaceOperationAuthorized(f.db, actor, workspace.id, access)).toBe(true);
      // Change only the real credential owner after preparation, immediately before native submission.
      const authority = openCoreDb(f.db.dataRoot);
      try {
        expect(
          revokeOpenKitAccessTokenRecord(authority, issued.tokenId, new Date(sealedAt))
        ).toMatchObject({
          tokenId: issued.tokenId,
          status: 'revoked',
          revokedAt: sealedAt,
        });
      } finally {
        authority.sqlite.close();
      }
      expect(isWorkspaceOperationAuthorized(f.db, actor, workspace.id, access)).toBe(false);
      revokedRows = allRows(f);
      return await submit(database, request);
    });
  try {
    const refused = operations['automation.update'](
      { automationId: target.id, expectedRevision: active.revision, status: 'paused' },
      context
    );
    await expect(refused).rejects.toBeInstanceOf(OperationError);
    await expect.soft(refused).rejects.toMatchObject({
      code: 'workspace_access_denied',
      status: 403,
      message: 'Workspace access denied.',
    });
    expect(
      posted.mock.calls.filter(
        ([database, transition]) =>
          database === `workspace:${f.workspaceDb.sqlite.name}` &&
          transition.action === 'definition'
      )
    ).toHaveLength(1);
    expect(revokedRows).toBeDefined();
    expect(allRows(f)).toEqual(revokedRows);
    expect(await f.store.getAutomation(target.id)).toEqual(scanned);
    expect(
      await f.store.occurrence(definition.workspaceId, { queueEntryId: pending!.queueEntryId })
    ).toEqual(pending);
    expect(f.workspaceDb.sqlite.pragma('query_only', { simple: true })).toBe(1);
  } finally {
    posted.mockRestore();
  }
});

it('preserves every Core row on frozen, stale-revision and audit-failed definition mutations', async () => {
  const f = await fixture();
  const { definition } = f;
  const created = await f.store.createAutomation(f.userId, definition);
  const active = await f.store.updateAutomation(f.userId, created.id, {
    expectedRevision: 1,
    status: 'active',
    scheduledAt: start,
  });
  expect(active.status).toBe('active');
  const [pending] = await f.store.collectScanCandidates(start);
  expect(pending?.outcome).toBeNull();
  // Reject the final definition Audit after old-cadence rows have been prepared.
  f.workspaceDb.sqlite.exec(
    "CREATE TRIGGER reject_definition_audit BEFORE INSERT ON audit_events WHEN NEW.action = 'recurring.schedule.pause' BEGIN SELECT RAISE(ABORT, 'definition audit rejected'); END;"
  );
  await prohibitMainWrites(f.workspaceDb);
  f.setTime(sealedAt);
  const before = allRows(f);
  const freeze = await getControlStoreWorkerClient().tryFreezeWorkspace(
    f.db.dataRoot,
    definition.workspaceId,
    () => []
  );
  expect(freeze.status).toBe('frozen');
  if (freeze.status !== 'frozen') throw new Error('Fixture did not freeze the Workspace.');
  try {
    const mutations = [
      () => f.store.createAutomation(otherUser, definition),
      () =>
        f.store.updateAutomation(otherUser, created.id, {
          expectedRevision: active.revision,
          status: 'paused',
        }),
      () => f.store.deleteAutomation(otherUser, created.id),
    ];
    for (const [index, mutate] of mutations.entries()) {
      const result = Promise.resolve().then(async () => {
        await mutate();
      });
      // Updates and deletes have to resolve their opaque identifier first.
      if (index !== 0)
        await expect(result).rejects.toMatchObject({ code: 'busy', commit: 'not-committed' });
      else {
        await expect(result).rejects.toBeInstanceOf(AutomationMutationError);
        await expect(result).rejects.toThrow(/^Workspace mutations are fenced\.$/);
      }
      expect(allRows(f)).toEqual(before);
    }
  } finally {
    freeze.release();
  }
  const stale = Promise.resolve().then(() =>
    f.store.updateAutomation(otherUser, created.id, { expectedRevision: 1, status: 'paused' })
  );
  await expect(stale).rejects.toBeInstanceOf(AutomationMutationError);
  await expect(stale).rejects.toThrow(/^Recurring schedule revision or lifecycle conflicts\.$/);
  expect(allRows(f)).toEqual(before);
  // The native fault boundary returns closed failure facts, never SQLite trigger diagnostics.
  const auditFailure = Promise.resolve().then(() =>
    f.store.updateAutomation(otherUser, created.id, {
      expectedRevision: active.revision,
      status: 'paused',
    })
  );
  await expect(auditFailure).rejects.toBeInstanceOf(ControlStoreWorkerError);
  await expect(auditFailure).rejects.toMatchObject({
    name: 'ControlStoreWorkerError',
    code: 'constraint',
    commit: 'not-committed',
    message: 'Control database writer operation failed.',
  });
  expect(allRows(f)).toEqual(before);
  expect(
    await f.store.occurrence(definition.workspaceId, { queueEntryId: pending!.queueEntryId })
  ).toEqual(pending);
  expect(f.workspaceDb.sqlite.pragma('query_only', { simple: true })).toBe(1);
});
