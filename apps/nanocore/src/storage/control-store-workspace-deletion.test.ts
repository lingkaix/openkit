// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import type { Worker as NativeWorker, WorkerOptions } from 'node:worker_threads';
import { allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { listSqliteAuditEvents, recordServerAuditEvent } from '../audit-events.js';
import { AutomationStore } from '../lib/automation-store.js';
import { commandInputHash } from '../runtime/idempotent-command.js';
import { cancelSchedulerAdmissionEntry } from '../scheduler-records.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { workspaceMembershipDecisionFixture } from '../test-support/resource-policy.js';
import { queueTestOccurrence } from '../test-support/scheduling.js';
import { createTestStore } from '../test-support/store.js';
import {
  readPublishedWorkspaceRevision,
  recordWorkspaceOwnerMembership,
} from '../test-support/workspace-membership.js';
import { acceptWorkspaceInvitation, createWorkspaceInvitation } from '../workspace-sharing.js';
import {
  commandRequestKey,
  readCommandRequestRecordsFromSqlite,
} from './command-request-records.js';
import {
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from './control-store-worker-client.js';
import { type CoreDb, openCoreDb, readWorkspaceLifecycle } from './db.js';

import { workspaceGenerationPath } from './fs-layout.js';
import { applyMigrations } from './migrate.js';
import { nativeProductScope } from './workspace-file-records.js';
import { commitWorkspaceLifecycle, runWorkspaceLifecycleExclusive } from './workspace-lifecycle.js';

const interception = vi.hoisted(() => ({
  gate: undefined as SharedArrayBuffer | undefined,
  path: '',
  workers: [] as NativeWorker[],
}));

// Reuses the real client test's COMMIT boundary: genuine SQL executes before host termination.
vi.mock('node:worker_threads', async (load) => {
  const actual = await load<typeof import('node:worker_threads')>();
  return {
    ...actual,
    Worker: class extends actual.Worker {
      constructor(filename: string | URL, options?: WorkerOptions) {
        if (interception.gate) {
          const require = createRequire(import.meta.url);
          const entry = options?.eval
            ? String(filename)
            : `import(${JSON.stringify(String(filename))});`;
          const prelude = `
            const Database = require(${JSON.stringify(require.resolve('better-sqlite3'))});
            const gate = new Int32Array(require('node:worker_threads').workerData.deletionGate);
            const exec = Database.prototype.exec;
            Database.prototype.exec = function(sql) {
              const result = exec.call(this, sql);
              if (this.name === ${JSON.stringify(interception.path)} && /^COMMIT$/i.test(sql)
                  && Atomics.compareExchange(gate, 2, 1, 0) === 1) {
                Atomics.store(gate, 0, 1);
                Atomics.wait(gate, 1, 0);
              }
              return result;
            };
          `;
          super(prelude + entry, {
            ...options,
            eval: true,
            workerData: { ...options?.workerData, deletionGate: interception.gate },
          });
          interception.workers.push(this);
        } else super(filename, options);
      }
    },
  };
});

const roots: string[] = [];
const handles: CoreDb[] = [];
const freezeReleases: (() => void)[] = [];
afterEach(async () => {
  if (interception.gate) {
    const gate = new Int32Array(interception.gate);
    Atomics.store(gate, 1, 1);
    Atomics.notify(gate, 1);
  }
  await shutdownControlStoreWorkerClient();
  for (const release of freezeReleases.splice(0)) release();
  interception.gate = undefined;
  interception.path = '';
  interception.workers.length = 0;
  for (const db of handles.splice(0)) if (db.sqlite.open) db.sqlite.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** Reads membership from the selected Workspace generation. Registry stays on Core. */
function readGenerationRows(
  corePath: string,
  reader: Database.Database,
  workspaceId: string,
  table:
    | 'workspace_members'
    | 'workspace_invitations'
    | 'recurring_schedules'
    | 'recurring_occurrences'
): Array<Record<string, unknown>> {
  const suffix = '/server/db/core.sqlite';
  if (!corePath.endsWith(suffix)) return [];
  const generation = reader
    .prepare('SELECT active_db_generation FROM workspace_registry WHERE workspace_id = ?')
    .pluck()
    .get(workspaceId);
  if (typeof generation !== 'number') return [];
  const dataRoot = corePath.slice(0, -suffix.length);
  const generationPath = workspaceGenerationPath(
    join(dataRoot, 'workspaces', workspaceId),
    workspaceId,
    generation
  );
  if (!existsSync(generationPath)) return [];
  const sqlite = new Database(generationPath, { readonly: true, fileMustExist: true });
  try {
    if (table.startsWith('recurring_'))
      return sqlite.prepare(`SELECT * FROM ${table} ORDER BY id`).all() as Array<
        Record<string, unknown>
      >;
    const order = table === 'workspace_members' ? 'user_id' : 'invitation_id';
    return sqlite
      .prepare(`SELECT * FROM ${table} WHERE workspace_id = ? ORDER BY ${order}`)
      .all(workspaceId) as Array<Record<string, unknown>>;
  } finally {
    sqlite.close();
  }
}

/** Reads the actual complete SQL tuple on a separate read-only connection. */
function retained(path: string, workspaceId: string) {
  const reader = new Database(path, { readonly: true, fileMustExist: true });
  try {
    reader.pragma('query_only = ON');
    return {
      registry: reader
        .prepare('SELECT * FROM workspace_registry WHERE workspace_id = ?')
        .get(workspaceId),
      members: readGenerationRows(path, reader, workspaceId, 'workspace_members'),
      invitations: readGenerationRows(path, reader, workspaceId, 'workspace_invitations'),
      schedules: readGenerationRows(path, reader, workspaceId, 'recurring_schedules'),
      occurrences: readGenerationRows(path, reader, workspaceId, 'recurring_occurrences'),
      audit: listSqliteAuditEvents(reader, workspaceId),
      receipts: readCommandRequestRecordsFromSqlite(reader),
    };
  } finally {
    reader.close();
  }
}

async function seedHistory(
  coreDb: CoreDb,
  products: ReturnType<typeof createTestStore>,
  workspaceId: string,
  threadId: string,
  actorId: string
) {
  let instant = '2026-10-16T00:00:00.000Z';
  const schedules = new AutomationStore(coreDb, () => instant);
  const schedule = await schedules.createAutomation(actorId, {
    workspaceId,
    threadId,
    name: 'Retained deletion graph',
    prompt: 'Inspect history.',
    agentId: 'agent_codex_host',
    intervalSeconds: 3600,
  });
  await schedules.updateAutomation(actorId, schedule.id, {
    expectedRevision: 1,
    status: 'active',
    scheduledAt: instant,
  });
  instant = '2026-10-16T03:00:00.000Z';
  const slot = (await schedules.collectScanCandidates(instant)).find(
    (r) => r.scheduleId === schedule.id
  )!;
  const entry = await queueTestOccurrence(schedules, products, slot);
  const event = await schedules.event(workspaceId, {
    scheduleId: schedule.id,
    eventKey: 'external-1',
    sourceTurnId: entry.turnId,
    queueEntryId: entry.queueEntryId,
    threadId: allocateEntityId('th'),
    prompt: 'External event',
  });
  await schedules.settle(event, { kind: 'refused', reason: 'authority_denied', at: instant });
  cancelSchedulerAdmissionEntry(coreDb, entry);
  await products.completeTurn(entry.turnId, { status: 'cancelled', completedAt: instant });
  return schedule;
}

/** Uses existing domain owners for membership and every recurring/external graph edge. */
async function fixture(lostAck = false) {
  const root = mkdtempSync(join(tmpdir(), 'native-workspace-delete-'));
  roots.push(root);
  const coreDb = openCoreDb(root);
  handles.push(coreDb);
  applyMigrations(coreDb);
  const actorId = ensureLocalUser(coreDb);
  const products = createTestStore({ dataRoot: root });
  const { id: workspaceId } = await products.createWorkspace('Native deletion');
  const { id: threadId } = await products.createThread(workspaceId, 'Poll');
  recordWorkspaceOwnerMembership({ coreDb, workspaceId, ownerUserId: actorId });
  const memberId = allocateEntityId('usr');
  const inviteeId = allocateEntityId('usr');
  // This is the native Core owner's own canonical-User fixture, not a lifecycle or receipt bypass.
  for (const userId of [memberId, inviteeId])
    coreDb.sqlite
      .prepare(`INSERT INTO users
    (id, display_name, email, email_verified, created_at, updated_at, kind, status, disabled_at)
    VALUES (?, ?, ?, false, ?, ?, 'human', 'active', NULL)`)
      .run(userId, userId, `${userId}@example.com`, Date.now(), Date.now());
  const invite = (userId: string) =>
    coreDb.sqlite.transaction(() =>
      createWorkspaceInvitation({
        coreDb,
        workspaceId,
        inviterUserId: actorId,
        inviteeEmail: `${userId}@example.com`,
        authorization: workspaceMembershipDecisionFixture(coreDb, actorId, workspaceId),
      })
    )();
  const accepted = invite(memberId);
  if (accepted.kind !== 'created') throw new Error('Owner fixture could not invite its member.');
  const member = coreDb.sqlite.transaction(() =>
    acceptWorkspaceInvitation({
      coreDb,
      invitationId: accepted.invitation.invitationId,
      inviteeUserId: memberId,
      expectedRevision: 1,
    })
  )();
  expect(member.kind).toBe('accepted');
  const pending = invite(inviteeId);
  if (pending.kind !== 'created')
    throw new Error('Owner fixture could not create a pending invitation.');

  const schedule = await seedHistory(coreDb, products, workspaceId, threadId, actorId);
  const untouchedAudit = recordServerAuditEvent({
    coreDb,
    workspaceId,
    action: 'recurring.unrecognized-core-action',
    resource: schedule.id,
    outcome: 'succeeded',
    summary: 'This action is outside the selected recurring Audit set.',
  });
  const scope = nativeProductScope(root, { kind: 'server' });
  // Persist both registry edges before the native deletion freeze.
  const owner = { coreDb, workspaceId };
  await runWorkspaceLifecycleExclusive(owner, async (freeze) => {
    const active = readWorkspaceLifecycle(coreDb.sqlite, workspaceId)!;
    const archiving = await commitWorkspaceLifecycle(owner, freeze, 'W4', active, {
      actor: { kind: 'local', userId: actorId },
      deleteAfter: false,
    });
    await commitWorkspaceLifecycle(owner, freeze, 'W5', archiving);
  });
  const before = retained(scope.path, workspaceId);
  expect(before.schedules).toHaveLength(1);
  expect(before.occurrences.map((row) => row.kind).sort()).toEqual(['event', 'range', 'slot']);
  // Fixture writers finish before the exact native owner is reopened with instrumentation.
  await shutdownControlStoreWorkerClient();
  if (lostAck) {
    interception.gate = new SharedArrayBuffer(12);
    interception.path = scope.path;
  }
  const freeze = await getControlStoreWorkerClient().tryFreezeWorkspace(
    coreDb.dataRoot,
    workspaceId,
    () => []
  );
  if (freeze.status !== 'frozen') throw new Error('Expected the existing target freeze.');
  freezeReleases.push(freeze.release);
  const client = getControlStoreWorkerClient();
  const database = `core:${scope.path}`;
  const open = {
    database,
    path: scope.path,
    dataRoot: root,
    create: false,
    initialize: 'core' as const,
    productOwner: scope.owner,
    contentMount: scope.contentMount,
  };
  await client.open(open);
  coreDb.sqlite.pragma('query_only = ON');
  expect(() =>
    coreDb.sqlite.prepare('DELETE FROM workspace_registry WHERE workspace_id = ?').run(workspaceId)
  ).toThrowError(expect.objectContaining({ code: 'SQLITE_READONLY' }));
  const revision = readPublishedWorkspaceRevision(coreDb, workspaceId);
  const request = {
    confirmation: `permanently-delete-workspace:${workspaceId}:${revision}`,
    expectedRegistryRevision: revision,
    requestId: randomUUID(),
  };
  const actor = { kind: 'local' as const, userId: actorId };
  const begin = {
    stage: 'begin' as const,
    workspaceId,
    originalOwnerUserId: actorId,
    expectedRegistryRevision: revision,
    actor,
  };
  const complete = {
    stage: 'complete' as const,
    workspaceId,
    originalOwnerUserId: actorId,
    expectedRegistryRevision: revision + 1,
    actor,
    initiatingUserId: actorId,
    request,
  };
  const receiptScope = { coreId: 'server', actorId, targetWorkspaceId: workspaceId };
  const key = commandRequestKey('workspace.delete', request.requestId, receiptScope);
  return {
    root,
    coreDb,
    path: scope.path,
    workspaceId,
    actorId,
    memberId,
    pendingId: pending.invitation.invitationId,
    before,
    untouchedAudit,
    client,
    database,
    open,
    begin,
    complete,
    key,
    receiptScope,
    freeze,
    snapshot: () => retained(scope.path, workspaceId),
  };
}

/** Owner predicates: one terminal tuple, retained Workspace history, original attribution and original receipt identity. */
function expectComplete(f: Awaited<ReturnType<typeof fixture>>) {
  const tuple = f.snapshot();
  expect(tuple.registry).toMatchObject({
    workspace_id: f.workspaceId,
    owner_user_id: f.actorId,
    status: 'deleted',
    revision: f.begin.expectedRegistryRevision + 2,
  });
  // Core terminal publication does not rewrite the closed Workspace generation.
  expect(tuple.members).toEqual(f.before.members);
  expect(tuple.invitations).toEqual(f.before.invitations);
  expect(tuple.schedules).toEqual(f.before.schedules);
  expect(tuple.occurrences).toEqual(f.before.occurrences);
  expect(tuple.audit.find((event) => event.id === f.untouchedAudit.id)).toEqual(f.untouchedAudit);
  const deletion = tuple.audit.filter((event) => event.action === 'workspace.delete');
  expect(deletion).toHaveLength(1);
  expect(tuple.audit).toHaveLength(f.before.audit.length + 1);
  expect(deletion[0]).toMatchObject({
    actor: { kind: 'user', id: f.actorId },
    workspaceId: f.workspaceId,
    requestId: f.complete.request.requestId,
    resource: `workspace:${f.workspaceId}`,
    resourceRevision: f.begin.expectedRegistryRevision + 2,
    outcome: 'succeeded',
  });
  const receipts = tuple.receipts.filter((record) => record.key === f.key);
  expect(receipts).toHaveLength(1);
  expect(tuple.receipts).toHaveLength(f.before.receipts.length + 1);
  expect(tuple.receipts.filter((record) => record.key !== f.key)).toEqual(f.before.receipts);
  expect(receipts[0]).toMatchObject({
    command: 'workspace.delete',
    requestId: f.complete.request.requestId,
    scope: f.receiptScope,
    inputHash: commandInputHash(f.complete.request),
    response: { kind: 'workspace_deletion', id: f.complete.request.requestId },
  });
  expect(Date.parse(receipts[0]!.expiresAt)).toBeGreaterThan(Date.parse(receipts[0]!.createdAt));
  return tuple;
}

describe('native Core Workspace deletion tuple', () => {
  it('commits both original transitions with a query-only Main Core and retains the exact complete tuple after cold reopen', async () => {
    const f = await fixture();
    await expect(f.client.workspaceDeletion(f.database, f.begin, f.freeze)).resolves.toEqual({
      stage: 'begin',
    });
    const begun = f.snapshot();
    expect(begun).toEqual({
      ...f.before,
      registry: expect.objectContaining({
        ...(f.before.registry as object),
        status: 'deleting',
        revision: f.begin.expectedRegistryRevision + 1,
        updated_at: expect.any(String),
      }),
    });
    const result = await f.client.workspaceDeletion(f.database, f.complete, f.freeze);
    const committed = expectComplete(f);
    expect(result).toEqual({
      stage: 'complete',
      auditEventId: committed.audit.find((event) => event.action === 'workspace.delete')!.id,
      commandReceiptKey: f.key,
    });
    await shutdownControlStoreWorkerClient();
    f.coreDb.sqlite.close();
    expect(retained(f.path, f.workspaceId)).toEqual(committed);
  }, 30_000);

  it.each(['audit', 'receipt'] as const)(
    'rolls back every SQL tuple member when the late native %s insert fails',
    async (point) => {
      const f = await fixture();
      await f.client.workspaceDeletion(f.database, f.begin, f.freeze);
      const before = f.snapshot();
      const fault = new Database(f.path, { fileMustExist: true });
      try {
        fault.exec(
          point === 'audit'
            ? `CREATE TRIGGER deletion_late_failure BEFORE INSERT ON audit_events WHEN NEW.action = 'workspace.delete' BEGIN SELECT RAISE(ABORT, 'injected late deletion audit'); END`
            : `CREATE TRIGGER deletion_late_failure BEFORE INSERT ON idempotency_requests WHEN NEW.command_name = 'workspace.delete' BEGIN SELECT RAISE(ABORT, 'injected late deletion receipt'); END`
        );
      } finally {
        fault.close();
      }
      await expect(
        f.client.workspaceDeletion(f.database, f.complete, f.freeze)
      ).rejects.toMatchObject({ commit: 'not-committed' });
      expect(f.snapshot()).toEqual(before);
      const repair = new Database(f.path, { fileMustExist: true });
      try {
        repair.exec('DROP TRIGGER deletion_late_failure');
      } finally {
        repair.close();
      }
      await f.client.workspaceDeletion(f.database, f.complete, f.freeze);
      expectComplete(f);
    },
    30_000
  );

  it('reports unknown after the actual terminal COMMIT loses its reply and preserves the exact cold tuple without automatic replay', async () => {
    const f = await fixture(true);
    await f.client.workspaceDeletion(f.database, f.begin, f.freeze);
    const gate = new Int32Array(interception.gate!);
    Atomics.store(gate, 2, 1);
    let returned = false;
    const pending = f.client.workspaceDeletion(f.database, f.complete, f.freeze).then(
      (value) => {
        returned = true;
        return value;
      },
      (error: unknown) => {
        returned = true;
        return error;
      }
    );
    await Promise.race([
      (async () => {
        while (Atomics.load(gate, 0) === 0) await nextTurn();
      })(),
      pending.then(() => {
        throw new Error('Terminal request settled before the real COMMIT hold.');
      }),
    ]);
    expect(returned).toBe(false);
    const committed = expectComplete(f);
    expect(interception.workers).toHaveLength(1);
    await interception.workers[0]!.terminate();
    expect(await pending).toMatchObject({ code: 'unavailable', commit: 'unknown' });
    expect(f.snapshot()).toEqual(committed);
    await shutdownControlStoreWorkerClient();
    interception.gate = undefined;
    f.coreDb.sqlite.close();
    expect(retained(f.path, f.workspaceId)).toEqual(committed);
    const next = getControlStoreWorkerClient();
    await next.open(f.open);
    expect(retained(f.path, f.workspaceId)).toEqual(committed);
  }, 30_000);
});

/** The original target freeze must still own authority when the existing Core posting hold resumes. */
describe('native Workspace deletion freeze', () => {
  it('refuses deferred terminal posting after the exact lifecycle freeze is released without changing any SQL tuple member', async () => {
    const f = await fixture();
    const frozen = f.freeze;
    const client = getControlStoreWorkerClient();
    expect(client).toBe(f.client);
    try {
      await client.workspaceDeletion(f.database, f.begin, frozen);
      const before = f.snapshot();
      expect(before.registry).toMatchObject({
        status: 'deleting',
        revision: f.begin.expectedRegistryRevision + 1,
      });
      const resume = await client.pauseForDataRootBackup(f.database);
      const { Worker } = await import('node:worker_threads');
      // Observes the real transport; does not replace a handler, acknowledgement, or SQL effect.
      const posted = vi.spyOn(Worker.prototype, 'postMessage');
      let pending: Promise<unknown> | undefined;
      try {
        let settled = false;
        pending = client.workspaceDeletion(f.database, f.complete, frozen).then(
          (value) => {
            settled = true;
            return value;
          },
          (error: unknown) => {
            settled = true;
            return error;
          }
        );
        await nextTurn();
        expect(settled).toBe(false);
        expect(posted).not.toHaveBeenCalled();
        expect(f.snapshot()).toEqual(before);
        frozen.release();
        expect(client.ownsWorkspaceFreeze(f.root, f.workspaceId, frozen)).toBe(false);
        resume();
        expect(await pending).toMatchObject({ code: 'precondition', commit: 'not-committed' });
        expect(posted).not.toHaveBeenCalled();
        expect(f.snapshot()).toEqual(before);
      } finally {
        frozen.release();
        resume();
        if (pending) await pending;
        posted.mockRestore();
      }
    } finally {
      frozen.release();
    }
  }, 30_000);
});

/** Revocation remains a per-effect native authority check even while the original freeze stays current. */
describe('native Core Workspace deletion current administrator credential', () => {
  it.each(['begin', 'complete'] as const)(
    'refuses %s after the distinct administrator bearer is revoked during the existing Core hold',
    async (stage) => {
      const f = await fixture();
      const { createBetterAuth } = await import('../auth/better-auth.js');
      const { createOpenKitAccessTokenRecord, revokeOpenKitAccessTokenRecord } = await import(
        '../auth/access-token-store.js'
      );
      const { isCurrentDeploymentAdministrator, isWorkspaceOperationAuthorized } = await import(
        '../auth/operation-authorizer.js'
      );
      const { isCanonicalUserActive } = await import('../auth/canonical-user-records.js');
      const owner = openCoreDb(f.root);
      try {
        const auth = createBetterAuth(owner, {
          openKitConfig: { auth: { signup: { enabled: true } } },
          env: {},
        });
        const { user } = await auth.api.signUpEmail({
          body: {
            name: 'Deletion administrator',
            email: `${randomUUID()}@example.invalid`,
            password: randomUUID(),
          },
        });
        expect(user.id).not.toBe(f.actorId);
        const issued = createOpenKitAccessTokenRecord(owner, {
          ownerUserId: user.id,
          scope: 'server-admin',
          workspaceIds: [],
          expiresAt: '2999-01-01T00:00:00.000Z',
        });
        const actor = {
          kind: 'token' as const,
          userId: user.id,
          tokenId: issued.tokenId,
          tokenScope: 'server-admin' as const,
        };
        expect(isCurrentDeploymentAdministrator(f.coreDb, actor)).toBe(true);
        expect(
          isWorkspaceOperationAuthorized(f.coreDb, actor, f.workspaceId, {
            mutating: true,
            policyOperation: 'workspace.lifecycle',
          })
        ).toBe(true);
        if (stage === 'complete') await f.client.workspaceDeletion(f.database, f.begin, f.freeze);
        const command =
          stage === 'begin'
            ? { ...f.begin, actor }
            : { ...f.complete, actor, initiatingUserId: user.id };
        const before = f.snapshot();
        const resume = await f.client.pauseForDataRootBackup(f.database);
        const { Worker } = await import('node:worker_threads');
        const posted = vi.spyOn(Worker.prototype, 'postMessage');
        let pending: Promise<unknown> | undefined;
        try {
          let settled = false;
          pending = f.client.workspaceDeletion(f.database, command, f.freeze).then(
            (value) => {
              settled = true;
              return value;
            },
            (error: unknown) => {
              settled = true;
              return error;
            }
          );
          await nextTurn();
          expect(settled).toBe(false);
          expect(posted).not.toHaveBeenCalled();
          expect(f.snapshot()).toEqual(before);
          expect(revokeOpenKitAccessTokenRecord(owner, issued.tokenId)?.status).toBe('revoked');
          expect(isCurrentDeploymentAdministrator(f.coreDb, actor)).toBe(false);
          expect(isCanonicalUserActive(f.coreDb, f.actorId)).toBe(true);
          expect(
            getControlStoreWorkerClient().ownsWorkspaceFreeze(
              f.coreDb.dataRoot,
              f.workspaceId,
              f.freeze
            )
          ).toBe(true);
          resume();
          const outcome = await pending;
          // Establish the actual native crossing before the refusal oracle, including on the wire-only red candidate.
          expect(posted).toHaveBeenCalled();
          expect(outcome).toMatchObject({ commit: 'not-committed' });
          expect(f.snapshot()).toEqual(before);
          expect(
            getControlStoreWorkerClient().ownsWorkspaceFreeze(
              f.coreDb.dataRoot,
              f.workspaceId,
              f.freeze
            )
          ).toBe(true);
        } finally {
          resume();
          if (pending) await pending;
          posted.mockRestore();
        }
      } finally {
        owner.sqlite.close();
      }
    },
    30_000
  );
});

describe('S4P W2 — terminal registry failure rolls back all families and retry commits only A once', () => {
  it('rolls back registry, Audit and receipt on terminal registry failure, then commits only A once while leaving sibling B intact', async () => {
    const f = await fixture();
    const products = createTestStore({ dataRoot: f.root });
    const { id: siblingId } = await products.createWorkspace('Sibling');
    const { id: siblingThreadId } = await products.createThread(siblingId, 'Sibling poll');
    const seeder = openCoreDb(f.root);
    try {
      recordWorkspaceOwnerMembership({
        coreDb: seeder,
        workspaceId: siblingId,
        ownerUserId: f.actorId,
      });
      const siblingSchedule = await seedHistory(
        seeder,
        products,
        siblingId,
        siblingThreadId,
        f.actorId
      );
      recordServerAuditEvent({
        coreDb: seeder,
        workspaceId: siblingId,
        action: 'recurring.create',
        resource: siblingSchedule.id,
        outcome: 'succeeded',
        summary: 'Sibling schedule Audit.',
      });
    } finally {
      seeder.sqlite.close();
    }

    await f.client.workspaceDeletion(f.database, f.begin, f.freeze);
    const beforeA = f.snapshot();
    const beforeB = retained(f.path, siblingId);
    expect(beforeB.schedules.length).toBe(1);
    expect(beforeB.occurrences.length).toBeGreaterThan(0);
    expect(beforeB.occurrences.map((row) => row.kind).sort()).toEqual(['event', 'range', 'slot']);

    // Inject a failure after the terminal registry update but before Audit and receipt.
    const fault = new Database(f.path, { fileMustExist: true });
    try {
      fault.exec(
        `CREATE TRIGGER deletion_mid_child_failure AFTER UPDATE ON workspace_registry WHEN NEW.status='deleted' AND OLD.workspace_id = '${f.workspaceId}' BEGIN SELECT RAISE(ABORT, 'injected mid-child deletion failure'); END`
      );
    } finally {
      fault.close();
    }

    await expect(
      f.client.workspaceDeletion(f.database, f.complete, f.freeze)
    ).rejects.toMatchObject({ commit: 'not-committed' });
    expect(f.snapshot()).toEqual(beforeA);
    expect(retained(f.path, siblingId)).toEqual(beforeB);

    const repair = new Database(f.path, { fileMustExist: true });
    try {
      repair.exec('DROP TRIGGER deletion_mid_child_failure');
    } finally {
      repair.close();
    }

    await f.client.workspaceDeletion(f.database, f.complete, f.freeze);
    const afterA = f.snapshot();
    expect(afterA.registry).toMatchObject({
      status: 'deleted',
      revision: f.begin.expectedRegistryRevision + 2,
    });
    expect(afterA.schedules).toEqual(beforeA.schedules);
    expect(afterA.occurrences).toEqual(beforeA.occurrences);
    expect(afterA.audit.filter((event) => event.action === 'workspace.delete')).toHaveLength(1);
    expect(afterA.receipts.filter((record) => record.key === f.key)).toHaveLength(1);

    // Sibling B's registry, recurring schedules/occurrences/ranges, event keys, and Audits remain untouched.
    const afterB = retained(f.path, siblingId);
    expect(afterB.registry).toEqual(beforeB.registry);
    expect(afterB.schedules).toEqual(beforeB.schedules);
    expect(afterB.occurrences).toEqual(beforeB.occurrences);

    expect(afterB.audit).toEqual(beforeB.audit);
  }, 30_000);
});
