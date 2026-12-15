import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import type { BootReadinessSnapshot } from '@openkit/app-api-schemas';
import { WORKSPACE_LIFECYCLE_OPERATION_DEFINITIONS } from '@openkit/app-api-schemas';
import { allocateEntityId, type Item } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { Hono } from 'hono';
import { expect, it, vi } from 'vitest';
import { listServerAuditEvents } from './audit-events.js';
import {
  createOpenKitAccessTokenRecord,
  revokeOpenKitAccessTokenRecord,
} from './auth/access-token-store.js';
import type { Actor } from './auth/identity.js';
import type { AuthVariables, BetterAuthServer } from './auth/middleware.js';
import { isCurrentDeploymentAdministrator } from './auth/operation-authorizer.js';
import { disableCanonicalUser } from './auth/user-lifecycle.js';
import { computeBootReadinessSnapshot } from './bootstrap/readiness.js';
import { readReleaseIdentity } from './diagnostics/release-identity.js';
import { SimulatedTurnExecutor } from './lib/simulator.js';
import { FsStore } from './lib/store.js';
import { createOperationInvocation } from './operation-composition.js';
import { registerOperationJsonRoutes } from './operation-json-routes.js';
import { executeGoalOperation } from './runtime/goal-owner.js';
import { claimNanoHostIdleSandboxDrain } from './runtime/nanohost-harness.js';
import { getWorkerStorageBinding } from './runtime/worker-storage-binding-records.js';
import { workerStorageDefaultWorkSlotRef } from './runtime/worker-storage-bindings.js';
import { FileStorageAdmission } from './storage/artifacts/file-admission.js';
import {
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from './storage/control-store-worker-client.js';
import { isCoreWriteWireCommandEnvelope } from './storage/core-write-ports.js';
import { observeCoreWriteEntry } from './storage/core-write-test-points.js';
import { openCoreDb, openWorkspaceDb, readWorkspaceLifecycle } from './storage/db.js';
import { applyMigrations, applyScopedMigrations } from './storage/migrate.js';
import { transitionAdmittedNanoHostRuntimeTarget } from './storage/nanohost-transport-owner.js';
import { isWorkspaceMutationGateClosed } from './storage/server-owner-bindings.js';
import { stoppedChatAgentScopes } from './storage/workspace-agent-native.js';
import { WORKSPACE_BACKUP_POLICY } from './storage/workspace-backup.js';
import {
  type WorkspaceBackupManifest,
  withVerifiedWorkspaceBackupBundle,
} from './storage/workspace-backup-bundle.js';
import {
  commitWorkspaceLifecycle,
  readWorkspaceDrainCensus,
  runWorkspaceLifecycleExclusive,
} from './storage/workspace-lifecycle.js';
import {
  openAdmittedTestNanoHost,
  readAdmittedTestNanoHost,
  reopenAdmittedTestNanoHost,
} from './test-support/admitted-nanohost.js';
import {
  createAppWithLocalIdentity as createApp,
  createTestSessionActor,
} from './test-support/app.js';
import { testEntityId } from './test-support/entity-ids.js';
import { recordTestExecutionAttempt } from './test-support/execution-attempt.js';
import { ensureLocalUser } from './test-support/local-user.js';
import { operationRequest } from './test-support/operation-request.js';
import { sandboxFixture } from './test-support/sandbox-fixture.js';
import {
  createTestHarnessOnReadySandbox,
  testVolumeAllocation,
} from './test-support/sandbox-volume-fixture.js';
import { createTestQueueEntry } from './test-support/scheduler-admissions.js';
import {
  readPublishedWorkspaceRevision,
  recordWorkspaceOwnerMembership,
} from './test-support/workspace-membership.js';
import {
  admitPlacementTestMember,
  readAllOwnerInvitationRows,
  readAllOwnerMembershipRows,
  readOwnerInvitationRows,
  readOwnerMembershipRow,
  readOwnerMembershipRows,
  runPlacementMembershipSql,
} from './test-support/workspace-membership-location.js';
import { getWorkspaceInvitation, getWorkspaceMember } from './workspace-sharing.js';

/** Inspects a verified W8 cut in an independent read-only database without opening surviving authority. */
function inspectWorkspaceDeletionBackup<T>(
  input: {
    dataRoot: string;
    workspaceId: string;
    backupId: string;
    expectedRelease: WorkspaceBackupManifest['release'];
  },
  inspect: (db: Database.Database, manifest: WorkspaceBackupManifest, manifestDigest: string) => T
) {
  return withVerifiedWorkspaceBackupBundle(
    {
      ...WORKSPACE_BACKUP_POLICY,
      bundleRoot: join(
        input.dataRoot,
        'server/backups/workspaces',
        input.workspaceId,
        input.backupId
      ),
      stagingParent: input.dataRoot,
      admission: new FileStorageAdmission(input.dataRoot, () => 0n),
      expectedRelease: input.expectedRelease,
    },
    async (verified) => {
      const chunks: Uint8Array[] = [];
      for await (const chunk of verified.readFile('db/workspace.sqlite')) chunks.push(chunk);
      const inspection = mkdtempSync(join(input.dataRoot, 'verified-retention-'));
      try {
        const path = join(inspection, 'verified.sqlite');
        writeFileSync(path, Buffer.concat(chunks));
        const db = new Database(path, { readonly: true, fileMustExist: true });
        try {
          return inspect(db, verified.manifest, verified.manifestDigest);
        } finally {
          db.close();
        }
      } finally {
        rmSync(inspection, { recursive: true, force: true });
      }
    }
  );
}

const REQUEST_ID = '00000000-0000-4000-8000-000000000023';

it('sends unexpected lifecycle admission-read failures to the HTTP error handler without a mutation or receipt', async () => {
  const f = await fixture();
  const app = new Hono<{ Variables: AuthVariables }>();
  const failure = new Error('injected authorization storage failure');
  const onError = vi.fn(() => Response.json({ code: 'framework_failure' }, { status: 500 }));
  app.onError(onError);
  app.use('*', async (c, next) => {
    c.set('actor', { kind: 'session', userId: 'usr_00000000-0000-7000-8000-000000000001' });
    await next();
  });
  registerOperationJsonRoutes({
    app,
    coreDb: f.coreDb,
    store: f.store,
    requestStore: () => f.store,
    inflightCommands: new WeakMap(),
  });
  const beforeInvitation = readAllOwnerInvitationRows(f.coreDb);
  const beforeMembers = readAllOwnerMembershipRows(f.coreDb);
  const beforeReceipts = f.coreDb.sqlite.prepare('SELECT * FROM idempotency_requests').all();
  const beforeAudit = listServerAuditEvents(f.coreDb);
  const read = vi.spyOn(f.coreDb.sqlite, 'prepare').mockImplementationOnce(() => {
    throw failure;
  });
  try {
    const response = await app.request(
      ...operationRequest(
        'workspace.my-invitation-accept',
        { invitationId: 'inv_00000000-0000-79cc-be8a-99985c4c44e4' },
        {
          body: JSON.stringify({ requestId: randomUUID(), expectedRevision: 1 }),
        }
      )
    );
    expect(read).toHaveBeenCalledWith(expect.stringMatching(/users/));
    read.mockRestore();
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ code: 'framework_failure' });
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(failure, expect.anything());
    expect(readAllOwnerInvitationRows(f.coreDb)).toEqual(beforeInvitation);
    expect(readAllOwnerMembershipRows(f.coreDb)).toEqual(beforeMembers);
    expect(f.coreDb.sqlite.prepare('SELECT * FROM idempotency_requests').all()).toEqual(
      beforeReceipts
    );
    expect(listServerAuditEvents(f.coreDb)).toEqual(beforeAudit);
  } finally {
    read.mockRestore();
    await f.close();
  }
});

it('allows the administrator recovery-state read through a closed mutation gate while refusing recovery without state change', async () => {
  const f = await fixture(undefined, 'server');
  try {
    const admin = createOpenKitAccessTokenRecord(f.coreDb, {
      ownerUserId: testEntityId('usr', 'target'),
      scope: 'server-admin',
      workspaceIds: [],
      expiresAt: '2099-01-01T00:00:00.000Z',
    });
    const headers = { authorization: `Bearer ${admin.secret}` };
    const openRead = await f.app.request(
      ...operationRequest(
        'workspace.access-recovery-read',
        { workspaceId: f.workspaceId },
        { headers }
      )
    );
    expect(openRead.status).toBe(200);
    const expected = await openRead.json();
    expect(expected).toEqual({
      recovery: {
        workspaceId: f.workspaceId,
        ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
        administratorMembershipStatus: null,
        registryRevision: f.registryRevision,
      },
    });
    const beforeRegistry = f.coreDb.sqlite.prepare('SELECT * FROM workspace_registry').all();
    const beforeMembers = readAllOwnerMembershipRows(f.coreDb);
    const beforeReceipts = f.coreDb.sqlite.prepare('SELECT * FROM idempotency_requests').all();
    const beforeAudit = listServerAuditEvents(f.coreDb);
    await getControlStoreWorkerClient().closeWorkspaceMutations(f.dataRoot, f.workspaceId);
    const closedRead = await f.app.request(
      ...operationRequest(
        'workspace.access-recovery-read',
        { workspaceId: f.workspaceId },
        { headers }
      )
    );
    expect(closedRead.status).toBe(200);
    expect(await closedRead.json()).toEqual(expected);
    const mutation = await f.app.request(
      ...operationRequest(
        'workspace.access-recover',
        { workspaceId: f.workspaceId },
        {
          headers,
          body: JSON.stringify({
            action: 'add-self-as-member',
            expectedRegistryRevision: f.registryRevision,
            requestId: randomUUID(),
          }),
        }
      )
    );
    expect(mutation.status).toBe(409);
    expect(await mutation.json()).toMatchObject({
      code: 'workspace_frozen',
      details: { workspaceId: f.workspaceId, retryable: true },
    });
    expect(f.coreDb.sqlite.prepare('SELECT * FROM workspace_registry').all()).toEqual(
      beforeRegistry
    );
    expect(readAllOwnerMembershipRows(f.coreDb)).toEqual(beforeMembers);
    expect(f.coreDb.sqlite.prepare('SELECT * FROM idempotency_requests').all()).toEqual(
      beforeReceipts
    );
    expect(listServerAuditEvents(f.coreDb)).toEqual(beforeAudit);
  } finally {
    await f.close();
  }
});

/** Creates real owner, member, invitation and Workspace records, without fixture-supplied admission defaults. */
async function fixture(
  getBootReadiness?: () => BootReadinessSnapshot,
  mode: 'local' | 'server' = 'local',
  auth?: BetterAuthServer
) {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-lifecycle-cutover-'));
  const coreDb = openCoreDb(dataRoot);
  applyMigrations(coreDb);
  await openAdmittedTestNanoHost(coreDb);
  ensureLocalUser(coreDb);
  const now = Date.now();
  for (const id of ['member', 'target'])
    coreDb.sqlite
      .prepare(
        "INSERT INTO users (id, display_name, email, email_verified, created_at, updated_at, kind, status) VALUES (?, ?, ?, 0, ?, ?, 'human', 'active')"
      )
      .run(testEntityId('usr', id), id, `${id}@example.com`, now, now);
  const store = new FsStore({ dataRoot });
  const workspaceId = (await store.createWorkspace('Lifecycle cutover')).id;
  recordWorkspaceOwnerMembership({
    coreDb,
    ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
    workspaceId,
  });
  const timestamp = new Date().toISOString();
  admitPlacementTestMember(coreDb, workspaceId, testEntityId('usr', 'member'), new Date(timestamp));
  runPlacementMembershipSql(coreDb, workspaceId, (db) => {
    db.prepare(
      `INSERT INTO workspace_invitations (
         invitation_id, workspace_id, invitee_user_id, inviter_user_id, status,
         expires_at, revision, created_at, updated_at
       ) VALUES (
         'inv_00000000-0000-79cc-be8a-99985c4c44e4', ?, ?, ?, 'pending', ?, 1, ?, ?
       )`
    ).run(
      workspaceId,
      'usr_00000000-0000-7000-8000-000000000001',
      'usr_00000000-0000-7000-8000-000000000001',
      new Date(Date.now() + 86400000).toISOString(),
      timestamp,
      timestamp
    );
  });
  const releaseIdentityPath = join(dataRoot, 'fixture-release-identity.json');
  const sourceCommit = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  writeFileSync(releaseIdentityPath, JSON.stringify({ releaseTag: null, sourceCommit }));
  const app = createApp({
    ...(getBootReadiness ? { getBootReadiness } : {}),
    ...(auth ? { auth } : {}),
    releaseIdentity: readReleaseIdentity(releaseIdentityPath),
    coreDb,
    dataRoot,
    store,
    mode,
    turnExecutor: new SimulatedTurnExecutor({ coreDb }),
  });
  return {
    app,
    coreDb,
    dataRoot,
    sourceCommit,
    store,
    invoke: createOperationInvocation({
      repositoryWorkspaceDb: (id) => {
        const db = openWorkspaceDb(dataRoot, id);
        applyScopedMigrations(db);
        return db;
      },
      coreDb,
      dataRoot,
      store,
      inflightCommands: new WeakMap(),
    }),
    workspaceId,
    registryRevision: readPublishedWorkspaceRevision(coreDb, workspaceId),
    close: async () => {
      coreDb.sqlite.close();
      await shutdownControlStoreWorkerClient();
      rmSync(dataRoot, { recursive: true, force: true });
    },
  };
}

const cases = [
  ['workspace.member-list', 'GET', '/api/app/workspaces/$workspace/members', {}, 200],
  ['workspace.invitation-list', 'GET', '/api/app/workspaces/$workspace/invitations', {}, 200],
  [
    'workspace.invitation-create',
    'POST',
    '/api/app/workspaces/$workspace/invitations',
    { inviteeEmail: 'target@example.com' },
    201,
  ],
  ['workspace.my-invitation-list', 'GET', '/api/app/workspace-invitations', {}, 200],
  [
    'workspace.my-invitation-accept',
    'POST',
    '/api/app/workspace-invitations/inv_00000000-0000-79cc-be8a-99985c4c44e4/accept',
    { expectedRevision: 1 },
    200,
  ],
  [
    'workspace.my-invitation-decline',
    'POST',
    '/api/app/workspace-invitations/inv_00000000-0000-79cc-be8a-99985c4c44e4/decline',
    { expectedRevision: 1 },
    200,
  ],
  [
    'workspace.invitation-revoke',
    'POST',
    '/api/app/workspaces/$workspace/invitations/inv_00000000-0000-79cc-be8a-99985c4c44e4/revoke',
    { expectedRevision: 1 },
    200,
  ],
  [
    'workspace.member-remove',
    'POST',
    '/api/app/workspaces/$workspace/members/member/remove',
    { expectedRevision: 1 },
    200,
  ],
  ['workspace.leave', 'POST', '/api/app/workspaces/$workspace/leave', { expectedRevision: 1 }, 409],
  [
    'workspace.ownership-transfer',
    'POST',
    '/api/app/workspaces/$workspace/ownership/transfer',
    { targetUserId: testEntityId('usr', 'member') },
    200,
  ],
  [
    'workspace.access-recovery-read',
    'GET',
    '/api/app/workspaces/$workspace/access-recovery',
    {},
    200,
  ],
  [
    'workspace.access-recover',
    'POST',
    '/api/app/workspaces/$workspace/access-recovery',
    { action: 'add-self-as-member' },
    200,
  ],
  ['user.disable', 'POST', '/api/app/users/target/disable', {}, 200],
  ['workspace.delete', 'POST', '/api/app/workspaces/$workspace/delete', {}, 409],
  [
    'workspace.deleted-recover',
    'POST',
    '/api/app/workspace-deletions/$workspace/recover',
    { deletionRequestId: REQUEST_ID },
    // 09c3dc729 removed B-1: the route refuses before its first effect.
    501,
  ],
] as const;

it.each(cases)(
  'retires the authorized former binding and preserves %s owned outcome',
  async (id, method, path, body, status) => {
    const state = await fixture();
    try {
      if (id === 'workspace.deleted-recover')
        state.coreDb.sqlite
          .prepare("UPDATE workspace_registry SET status = 'deleted' WHERE workspace_id = ?")
          .run(state.workspaceId);
      const request = {
        ...body,
        requestId: REQUEST_ID,
        ...('expectedRegistryRevision' in
        WORKSPACE_LIFECYCLE_OPERATION_DEFINITIONS[id].inputSchema.shape
          ? { expectedRegistryRevision: state.registryRevision }
          : {}),
        ...(id === 'workspace.delete'
          ? {
              confirmation: `permanently-delete-workspace:${state.workspaceId}:${state.registryRevision}`,
            }
          : {}),
      };
      const legacy = await state.app.request(path.replace('$workspace', state.workspaceId), {
        method,
        ...(method === 'GET'
          ? {}
          : { body: JSON.stringify(request), headers: { 'content-type': 'application/json' } }),
      });
      expect(legacy.status).toBe(404);
      const selectors = {
        ...('workspaceId' in WORKSPACE_LIFECYCLE_OPERATION_DEFINITIONS[id].inputSchema.shape
          ? { workspaceId: state.workspaceId }
          : {}),
        ...('invitationId' in WORKSPACE_LIFECYCLE_OPERATION_DEFINITIONS[id].inputSchema.shape
          ? { invitationId: 'inv_00000000-0000-79cc-be8a-99985c4c44e4' }
          : {}),
        ...(id === 'workspace.member-remove'
          ? { targetUserId: testEntityId('usr', 'member') }
          : id === 'user.disable'
            ? { targetUserId: testEntityId('usr', 'target') }
            : {}),
      };
      const canonical = await state.app.request(
        ...operationRequest(id, selectors, {
          body: JSON.stringify(method === 'GET' ? {} : request),
        })
      );
      expect(canonical.status).toBe(status);
      const result = await canonical.json();
      if (id === 'workspace.leave')
        expect(result).toMatchObject({ code: 'owner_transfer_required' });
      if (id === 'workspace.delete')
        expect(result).toMatchObject({
          code: 'workspace_lifecycle_conflict',
          message: expect.stringContaining('workspace.archive'),
        });
      if (id === 'workspace.deleted-recover')
        expect(result).toMatchObject({ code: 'convergence_removed' });
    } finally {
      await state.close();
    }
  }
);

it.each(['session', 'token'] as const)(
  'uses current administrator %s authority on foreign members without impersonation',
  async (kind) => {
    const f = await fixture();
    try {
      const admin = createOpenKitAccessTokenRecord(f.coreDb, {
        ownerUserId: testEntityId('usr', 'target'),
        scope: 'server-admin',
        workspaceIds: [],
        expiresAt: '2099-01-01T00:00:00.000Z',
      });
      const actor: Actor =
        kind === 'session'
          ? createTestSessionActor(f.coreDb, testEntityId('usr', 'target'))
          : {
              kind,
              userId: testEntityId('usr', 'target'),
              tokenId: admin.record.tokenId,
              tokenScope: 'server-admin',
            };
      const requestId = randomUUID();
      const input = {
        workspaceId: f.workspaceId,
        targetUserId: testEntityId('usr', 'member'),

        expectedRevision: 1,
        requestId,
      };
      const output = await f.invoke('workspace.member-remove', input, {
        kind: 'public',
        actor,
      });
      expect(output.member).toMatchObject({
        userId: testEntityId('usr', 'member'),
        status: 'removed',
        revision: 2,
      });
      expect(
        f.coreDb.sqlite
          .prepare('SELECT owner_user_id FROM workspace_registry WHERE workspace_id = ?')
          .get(f.workspaceId)
      ).toEqual({ owner_user_id: 'usr_00000000-0000-7000-8000-000000000001' });
      expect(
        readOwnerMembershipRow(f.coreDb, f.workspaceId, testEntityId('usr', 'target'))
      ).toBeUndefined();
      expect(
        listServerAuditEvents(f.coreDb).filter((event) => event.requestId === requestId)
      ).toEqual([
        expect.objectContaining({
          actor: { kind: 'user', id: testEntityId('usr', 'target') },
          subject: { kind: 'user', id: testEntityId('usr', 'member') },
        }),
      ]);
      runPlacementMembershipSql(f.coreDb, f.workspaceId, (db) => {
        db.prepare(
          'UPDATE workspace_invitations SET invitee_user_id = ? WHERE invitation_id = ?'
        ).run(testEntityId('usr', 'member'), 'inv_00000000-0000-79cc-be8a-99985c4c44e4');
      });
      const accepted = await f.invoke(
        'workspace.my-invitation-accept',
        {
          invitationId: 'inv_00000000-0000-79cc-be8a-99985c4c44e4',
          expectedRevision: 1,
          requestId: randomUUID(),
        },
        { kind: 'public', actor }
      );
      expect(accepted.invitation).toMatchObject({
        inviteeUserId: testEntityId('usr', 'member'),
        effectiveStatus: 'accepted',
      });
      expect(
        readOwnerMembershipRow(f.coreDb, f.workspaceId, testEntityId('usr', 'target'))
      ).toBeUndefined();
      const transfer = await f.invoke(
        'workspace.ownership-transfer',
        {
          workspaceId: f.workspaceId,
          targetUserId: testEntityId('usr', 'member'),
          expectedRegistryRevision: f.registryRevision,
          requestId: randomUUID(),
        },
        { kind: 'public', actor }
      );
      expect(transfer.workspace.ownerUserId).toBe(testEntityId('usr', 'member'));
      revokeOpenKitAccessTokenRecord(f.coreDb, admin.record.tokenId);
      const deniedId = randomUUID();
      const before = readOwnerMembershipRow(f.coreDb, f.workspaceId, testEntityId('usr', 'member'));
      await expect(
        f.invoke(
          'workspace.member-remove',
          { ...input, expectedRevision: 3, requestId: deniedId },
          { kind: 'public', actor }
        )
      ).rejects.toMatchObject({ status: 403, code: 'workspace_access_denied' });
      expect(
        readOwnerMembershipRow(f.coreDb, f.workspaceId, testEntityId('usr', 'member'))
      ).toEqual(before);
      expect(
        f.store.getCommandRequest(
          'workspace.member.remove',
          deniedId,
          {
            coreId: 'server',
            actorId: testEntityId('usr', 'target'),
            targetWorkspaceId: f.workspaceId,
            targetUserId: testEntityId('usr', 'member'),
          },
          f.coreDb
        )
      ).toBeNull();
      expect(
        listServerAuditEvents(f.coreDb).filter((event) => event.requestId === deniedId)
      ).toEqual([]);
    } finally {
      await f.close();
    }
  }
);

it.each([
  'workspace.my-invitation-accept',
  'workspace.my-invitation-decline',
  'workspace.leave',
  'workspace.access-recover',
] as const)(
  'fences %s through its mutation target before any row or receipt changes',
  async (id) => {
    const f = await fixture();
    try {
      await getControlStoreWorkerClient().closeWorkspaceMutations(f.dataRoot, f.workspaceId);
      const requestId = randomUUID();
      const input =
        id === 'workspace.leave'
          ? { workspaceId: f.workspaceId, expectedRevision: 1, requestId }
          : id === 'workspace.access-recover'
            ? {
                workspaceId: f.workspaceId,
                action: 'add-self-as-member',
                expectedRegistryRevision: f.registryRevision,
                requestId,
              }
            : {
                invitationId: 'inv_00000000-0000-79cc-be8a-99985c4c44e4',
                expectedRevision: 1,
                requestId,
              };
      const beforeInvitation = readOwnerInvitationRows(f.coreDb, f.workspaceId).find(
        (row) => row.invitation_id === 'inv_00000000-0000-79cc-be8a-99985c4c44e4'
      );
      const beforeMembers = readOwnerMembershipRows(f.coreDb, f.workspaceId);
      const response = await f.app.request(
        ...operationRequest(id, {}, { body: JSON.stringify(input) })
      );
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({
        code: 'workspace_frozen',
        details: { workspaceId: f.workspaceId, retryable: true },
      });
      expect(
        readOwnerInvitationRows(f.coreDb, f.workspaceId).find(
          (row) => row.invitation_id === 'inv_00000000-0000-79cc-be8a-99985c4c44e4'
        )
      ).toEqual(beforeInvitation);
      expect(readOwnerMembershipRows(f.coreDb, f.workspaceId)).toEqual(beforeMembers);
      expect(
        listServerAuditEvents(f.coreDb).filter((event) => event.requestId === requestId)
      ).toEqual([]);
      expect(
        f.coreDb.sqlite
          .prepare('SELECT * FROM idempotency_requests WHERE request_id = ?')
          .all(requestId)
      ).toEqual([]);
    } finally {
      await f.close();
    }
  }
);

it('refuses HTTP user.disable during closed product admission without disabling the user or writing its receipt', async () => {
  const readiness = computeBootReadinessSnapshot({
    bootId: 'boot_b23',
    subsystems: {
      storage: {
        state: 'failed',
        reasons: [{ code: 'storage.failed', message: 'Unavailable', blocks: ['product_work'] }],
      },
    },
  });
  const f = await fixture(() => readiness);
  try {
    const requestId = randomUUID();
    const before = f.coreDb.sqlite
      .prepare('SELECT * FROM users WHERE id = ?')
      .get(testEntityId('usr', 'target'));
    expect(before).toMatchObject({ id: testEntityId('usr', 'target'), status: 'active' });
    const response = await f.app.request(
      ...operationRequest(
        'user.disable',
        { targetUserId: testEntityId('usr', 'target') },
        { body: JSON.stringify({ requestId }) }
      )
    );
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ code: 'product_work_unavailable' });
    expect(
      f.coreDb.sqlite.prepare('SELECT * FROM users WHERE id = ?').get(testEntityId('usr', 'target'))
    ).toEqual(before);
    expect(
      f.store.getCommandRequest(
        'user.disable',
        requestId,
        {
          coreId: 'server',
          actorId: 'usr_00000000-0000-7000-8000-000000000001',
          targetUserId: testEntityId('usr', 'target'),
        },
        f.coreDb
      )
    ).toBeNull();
  } finally {
    await f.close();
  }
});

it('W4/W5/W6: archive and unarchive keep the same Workspace generation and content', async () => {
  const f = await fixture();
  try {
    const thread = await f.store.createThread(f.workspaceId, 'Before archive');
    const before = readWorkspaceLifecycle(f.coreDb.sqlite, f.workspaceId)!;
    const archive = await f.app.request(
      ...operationRequest('workspace.archive', { workspaceId: f.workspaceId })
    );
    expect(archive.status, await archive.clone().text()).toBe(200);
    const archived = readWorkspaceLifecycle(f.coreDb.sqlite, f.workspaceId)!;
    expect(archived).toMatchObject({
      state: 'archived',
      generation: before.generation,
      revision: before.revision + 2,
    });
    const reopen = await f.app.request(
      ...operationRequest('workspace.unarchive', { workspaceId: f.workspaceId })
    );
    expect(reopen.status, await reopen.clone().text()).toBe(200);
    expect(readWorkspaceLifecycle(f.coreDb.sqlite, f.workspaceId)).toMatchObject({
      state: 'active',
      generation: before.generation,
      revision: archived.revision + 1,
    });
    expect(f.store.getThread(f.workspaceId, thread.id)).toEqual(thread);
  } finally {
    await f.close();
  }
});

/** Finishes a normal S12 using an exact Host ACK fixture, with no outstanding Workspace participants. */
async function stoppedWorkspaceSandbox(f: Awaited<ReturnType<typeof fixture>>) {
  const admitted = await openAdmittedTestNanoHost(f.coreDb);
  const owner = admitted.value.owner;
  const timestamp = new Date().toISOString();
  const epoch = 'hepoch_019af584-0000-7abc-8123-456789abcdef';
  const targetIdentity = {
    targetId: 'archive-host',
    identityId: 'archive-host',
    deploymentId: 'archive-deployment',
    observedAt: timestamp,
  };
  const allocated = await transitionAdmittedNanoHostRuntimeTarget(admitted.value, {
    ...targetIdentity,
    kind: 'allocate',
  });
  if (allocated.state !== 'ready' || !allocated.value)
    throw new Error('Host allocation unavailable.');
  const ready = await transitionAdmittedNanoHostRuntimeTarget(admitted.value, {
    ...targetIdentity,
    kind: 'ready',
    connectionGeneration: allocated.value.connectionGeneration,
    physicalEpoch: epoch,
    receiptStoreId: 'b'.repeat(64),
    freshEmpty: true,
    predecessorFenced: true,
    ready: true,
  });
  if (ready.state !== 'ready' || !ready.value?.ready)
    throw new Error('Host readiness unavailable.');
  const originalId = testEntityId('sbxi', 'archive-stopped');
  const { sandboxAllocation, sandboxBindingRef } = testVolumeAllocation(
    epoch,
    timestamp,
    undefined,
    originalId
  );
  const input = {
    runtimeTargetId: targetIdentity.targetId,
    deploymentId: targetIdentity.deploymentId,
    workspaceId: f.workspaceId,
    threadId: testEntityId('th', 'archive-original'),
    launchId: testEntityId('launch', 'archive-original'),
    responsibleUserId: 'usr_00000000-0000-7000-8000-000000000001',
    purpose: 'work' as const,
    now: timestamp,
    layout: {
      family: 'fixture',
      version: '1',
      uid: 1000,
      gid: 1000,
      workingDirectory: '/workspace',
      platform: { architecture: 'amd64', os: 'linux' },
      targets: [{ target: '/workspace' }],
    },
  };
  const ticket = sandboxFixture(f.coreDb)('initializeVolume', {
    facts: input,
    allocation: { ...sandboxAllocation, runtimeTargetId: targetIdentity.targetId, timestamp },
  });
  sandboxFixture(f.coreDb)('beginStop', {
    sandboxRuntimeId: originalId,
    stopRequestId: 'a'.repeat(64),
    timestamp,
  });
  const sandbox = (id: string) =>
    readAdmittedTestNanoHost(f.coreDb, (sqlite) =>
      sqlite
        .prepare(`SELECT
    lifecycle_state AS state, drain_state AS drain FROM sandbox_runtime_records WHERE sandbox_runtime_id = ?`)
        .get(id)
    );
  expect(sandbox(originalId)).toMatchObject({ state: 'closing' });
  sandboxFixture(f.coreDb)('stop', {
    sandboxRuntimeId: originalId,
    sandboxBindingRef,
    originPhysicalEpoch: epoch,
    workspaceCleanupReadbackVerified: true,
    proofKind: 'stopped_ack',
    stopRequestId: 'a'.repeat(64),
    receiptDigest: `sha256:${'b'.repeat(64)}`,
    timestamp,
    storageSettlement: { ...ticket, outcome: 'available', createOriginPhysicalEpoch: epoch },
  });
  expect(sandbox(originalId)).toMatchObject({ state: 'stopped' });
  expect(
    readAdmittedTestNanoHost(f.coreDb, (sqlite) => getWorkerStorageBinding({ sqlite }, ticket))
  ).toMatchObject({ state: 'idle', currentSandboxBindingRef: null });
  return {
    target: ready.value,
    originalId,
    sandbox,
    owner,
    epoch,
    timestamp,
    storageRef: ticket.storageRef,
  };
}

it('W8/V5: deletes an Archived Workspace before starting deletion of its idle Volume', async () => {
  const f = await fixture();
  try {
    const { storageRef } = await stoppedWorkspaceSandbox(f);
    const scope = { workspaceId: f.workspaceId };
    const archived = await f.app.request(...operationRequest('workspace.archive', scope));
    expect(archived.status, await archived.clone().text()).toBe(200);
    const revision = readWorkspaceLifecycle(f.coreDb.sqlite, f.workspaceId)!.revision;
    const response = await f.app.request(
      ...operationRequest('workspace.delete', scope, {
        body: JSON.stringify({
          requestId: randomUUID(),
          expectedRegistryRevision: revision,
          confirmation: `permanently-delete-workspace:${f.workspaceId}:${revision}`,
        }),
      })
    );
    expect(response.status, await response.clone().text()).toBe(200);
    expect(readWorkspaceLifecycle(f.coreDb.sqlite, f.workspaceId)?.state).toBe('deleted');
    expect(
      readAdmittedTestNanoHost(f.coreDb, (sqlite) =>
        getWorkerStorageBinding({ sqlite }, { storageRef })
      )
    ).toMatchObject({ state: 'purge-pending' });
  } finally {
    await f.close();
  }
});

it('W5/S12 (Grok 01): a retained Stopped Sandbox does not prevent re-archive', async () => {
  const f = await fixture();
  try {
    const command = (id: 'workspace.archive' | 'workspace.unarchive') =>
      f.app.request(...operationRequest(id, { workspaceId: f.workspaceId }));
    for (const id of ['workspace.archive', 'workspace.unarchive'] as const) {
      const reply = await command(id);
      expect(reply.status, await reply.clone().text()).toBe(200);
    }
    const { originalId, sandbox } = await stoppedWorkspaceSandbox(f);
    const archive = await command('workspace.archive');
    expect(archive.status, await archive.clone().text()).toBe(200);
    expect(await archive.json()).toMatchObject({ state: 'archived' });
    expect(sandbox(originalId)).toMatchObject({ state: 'stopped' });
  } finally {
    await f.close();
  }
});

const archiveActor = { kind: 'local', userId: 'usr_00000000-0000-7000-8000-000000000001' } as const;

async function archiveWithOpening(f: Awaited<ReturnType<typeof fixture>>) {
  const owner = { coreDb: f.coreDb, workspaceId: f.workspaceId };
  await runWorkspaceLifecycleExclusive(owner, async (freeze) => {
    const active = readWorkspaceLifecycle(f.coreDb.sqlite, f.workspaceId)!;
    expect(active.state).toBe('active');
    const archiving = await commitWorkspaceLifecycle(owner, freeze, 'W4', active, {
      actor: archiveActor,
      deleteAfter: false,
    });
    await commitWorkspaceLifecycle(owner, freeze, 'W5', archiving);
  });
  expect(readWorkspaceLifecycle(f.coreDb.sqlite, f.workspaceId)?.state).toBe('archived');
}

it('W5 refuses an invalid delta without adding a refusal audit to the archived Workspace', async () => {
  const f = await fixture();
  const db = openWorkspaceDb(f.dataRoot, f.workspaceId);
  const client = getControlStoreWorkerClient();
  const posts: string[] = [];
  const detach = observeCoreWriteEntry((event) => {
    if (event.kind === 'post' && event.operation === 'event') posts.push(event.databaseKey);
  });
  try {
    const workspaceId = f.workspaceId;
    const thread = await f.store.createThread(workspaceId, 'Queued delta');
    const turn = await f.store.createTurn(workspaceId, thread.id, 'Input', {
      kind: 'user',
      id: archiveActor.userId,
    });
    const item: Item = {
      id: allocateEntityId('it'),
      owner: turn.owner,
      threadId: thread.id,
      turnId: turn.id,
      type: 'assistant-message',
      status: 'in_progress',
      text: '',
      createdAt: turn.startedAt!,
      completedAt: null,
    };
    await f.store.createItem(item);
    const audit = () =>
      db.sqlite
        .prepare(
          "SELECT audit_event_id FROM audit_events WHERE action='core.protocol.invalid_delta' AND turn_id=?"
        )
        .all(turn.id);
    const publish = (partId: string) =>
      f.store.persistTurnEvent(turn.id, {
        workspaceId,
        threadId: thread.id,
        turnId: turn.id,
        event: 'item.delta',
        data: {
          type: 'item-delta',
          itemId: item.id,
          itemType: 'assistant-message',
          deltaKind: 'indexed-text-delta',
          partId,
          delta: 'text',
        },
      });
    const events = vi.spyOn(client, 'appendEvent');
    let original: Parameters<typeof client.appendEvent>;
    try {
      await expect(publish('missing-active')).rejects.toMatchObject({
        code: 'core.protocol.invalid_delta',
      });
      expect(events).toHaveBeenCalledTimes(1);
      original = events.mock.calls[0]!;
    } finally {
      events.mockRestore();
    }
    const before = audit();
    expect(before).toHaveLength(1);
    await archiveWithOpening(f);
    posts.length = 0;
    const [database, command] = original;
    if (
      !('event' in command) ||
      command.event.data.type !== 'item-delta' ||
      command.event.data.deltaKind !== 'indexed-text-delta'
    )
      throw new Error('Missing the original indexed delta.');
    const outcome = await client
      .appendEvent(database, {
        ...command,
        event: { ...command.event, data: { ...command.event.data, partId: 'missing-archived' } },
      })
      .then(
        () => 'accepted',
        (error: unknown) => error
      );
    expect(posts).toEqual([`workspace:${db.sqlite.name}`]);
    expect({ outcome, audit: audit() }).toMatchObject({
      outcome: { code: 'precondition', commit: 'not-committed' },
      audit: before,
    });
    expect(f.store.getTurnEventsForExport(turn.id)).toEqual([]);
  } finally {
    detach();
    if (db.sqlite.open) db.sqlite.close();
    await f.close();
  }
});

// Deliver a truncate on the ordinary checkpoint channel. The archive-only
// marker must not be necessary to protect the Workspace from a drain.
async function truncateCheckpoint(database: string) {
  const client = getControlStoreWorkerClient();
  const post = Worker.prototype.postMessage;
  let hits = 0;
  const probe = vi.spyOn(Worker.prototype, 'postMessage').mockImplementation(function (
    this: Worker,
    frame: unknown,
    transfer
  ) {
    if (
      isCoreWriteWireCommandEnvelope(frame) &&
      frame.command.operation === 'checkpoint' &&
      frame.command.database === database
    ) {
      hits++;
      return post.call(this, { ...frame, command: { ...frame.command, truncate: true } }, transfer);
    }
    return post.call(this, frame, transfer);
  });
  const outcome = await client
    .checkpoint(database)
    .then(
      () => 'accepted',
      (error: unknown) => error
    )
    .finally(() => probe.mockRestore());
  expect(hits).toBe(1);
  return outcome;
}

it('W5 reports unknown when truncate fails after committing the Agent drain', async () => {
  const f = await fixture();
  // This open reader allows the drain to commit but prevents WAL -> DELETE.
  const db = openWorkspaceDb(f.dataRoot, f.workspaceId);
  try {
    const thread = await f.store.createThread(f.workspaceId, 'Idle before drain');
    const key = sandboxFixture(db.sqlite.name)('idleChatAgent', {
      workspaceId: f.workspaceId,
      threadId: thread.id,
    });
    expect(readWorkspaceDrainCensus(db)).toContain(`agent:${key}`);
    const result = await truncateCheckpoint(`workspace:${db.sqlite.name}`);
    expect(readWorkspaceDrainCensus(db)).not.toContain(`agent:${key}`);
    expect(stoppedChatAgentScopes(db.sqlite, f.workspaceId)).toHaveLength(1);
    expect(result).toMatchObject({ commit: 'unknown' });
  } finally {
    if (db.sqlite.open) db.sqlite.close();
    await f.close();
  }
});

it('W5 rejects a truncate checkpoint before it can drain an archived Workspace Agent', async () => {
  const f = await fixture();
  const db = openWorkspaceDb(f.dataRoot, f.workspaceId);
  const client = getControlStoreWorkerClient();
  try {
    const thread = await f.store.createThread(f.workspaceId, 'Still resident');
    const key = sandboxFixture(db.sqlite.name)('idleChatAgent', {
      workspaceId: f.workspaceId,
      threadId: thread.id,
    });
    const database = `workspace:${db.sqlite.name}`;
    const state = () => ({
      agents: readWorkspaceDrainCensus(db),
      stops: stoppedChatAgentScopes(db.sqlite, f.workspaceId),
      commits: db.sqlite
        .prepare('SELECT original_key FROM lifecycle_original_commits ORDER BY original_key')
        .all(),
    });
    await archiveWithOpening(f);
    const before = state();
    expect(before.agents).toContain(`agent:${key}`);
    const outcome = await truncateCheckpoint(database);
    const ordinary = await client.checkpoint(database).then(
      () => 'accepted',
      (error: unknown) => error
    );
    const refused = { code: 'precondition', commit: 'not-committed' };
    expect({ ordinary, outcome, ...state() }).toMatchObject({
      ordinary: refused,
      outcome: refused,
      ...before,
    });
  } finally {
    if (db.sqlite.open) db.sqlite.close();
    await f.close();
  }
});

it('W4/W5 refuses an ordinary Goal submitted on the still-open Workspace after Core archive', async () => {
  const f = await fixture();
  const db = openWorkspaceDb(f.dataRoot, f.workspaceId);
  const actor = { kind: 'local', userId: 'usr_00000000-0000-7000-8000-000000000001' } as const;
  const input = {
    workspaceId: f.workspaceId,
    requestId: randomUUID(),
    intent: 'Original queued Goal',
  };
  const client = getControlStoreWorkerClient();
  const submit = client.goal.bind(client);
  const posts: string[] = [];
  const detach = observeCoreWriteEntry((event) => {
    if (event.kind === 'post' && (event.operation === 'goal' || event.operation === 'close'))
      posts.push(event.operation);
  });
  const queued = vi.spyOn(client, 'goal').mockImplementationOnce(async (database, command) => {
    // The public owner has opened this Workspace. Commit the two real registry edges
    // before submitting its original command, without retiring that opening.
    posts.length = 0;
    await archiveWithOpening(f);
    return submit(database, command);
  });
  const create = () => executeGoalOperation('goal.create', input, { actor }, f.store, db);
  const rows = () => ({
    goals: db.sqlite.prepare('SELECT goal_id FROM goals').all(),
    receipts: db.sqlite
      .prepare("SELECT request_key FROM idempotency_requests WHERE command_name='goal.create'")
      .all(),
  });
  try {
    expect(rows()).toEqual({ goals: [], receipts: [] });
    const outcome = await create().then(
      () => 'accepted',
      (error: unknown) => error
    );
    expect(queued).toHaveBeenCalledTimes(1);
    expect(posts).toEqual(['goal']);
    expect({ outcome, ...rows() }).toMatchObject({
      outcome: { code: 'precondition', commit: 'not-committed' },
      goals: [],
      receipts: [],
    });
    const reopened = await f.app.request(
      ...operationRequest('workspace.unarchive', { workspaceId: f.workspaceId })
    );
    expect(reopened.status, await reopened.clone().text()).toBe(200);
    expect((await create()).goal?.intent).toBe(input.intent);
    expect(rows().goals).toHaveLength(1);
    expect(rows().receipts).toHaveLength(1);
  } finally {
    queued.mockRestore();
    detach();
    if (db.sqlite.open) db.sqlite.close();
    await f.close();
  }
});

it('W5/S12 rejects the original archive reference after a new freeze on the same opening', async () => {
  const f = await fixture();
  const client = getControlStoreWorkerClient();
  const writes = vi.spyOn(client, 'write');
  const posts: string[] = [];
  const detach = observeCoreWriteEntry((event) => {
    if (event.kind === 'post' && event.operation === 'write') posts.push(event.databaseKey);
  });
  try {
    const reply = await f.app.request(
      ...operationRequest('workspace.archive', { workspaceId: f.workspaceId })
    );
    expect(reply.status, await reply.clone().text()).toBe(200);
    expect(await reply.json()).toMatchObject({ state: 'archived' });
    const commits = writes.mock.calls.filter(([, statements]) =>
      statements.some(
        (statement) =>
          statement.mode === 'run' &&
          statement.sql.includes('UPDATE workspace_registry') &&
          statement.parameters?.[0] === 'archived'
      )
    );
    expect(commits).toHaveLength(1);
    const archive = commits[0]!;
    expect(archive[2]).toBeDefined();
    expect(posts).toContain(archive[0]);
    posts.length = 0;
    const registry = () =>
      f.coreDb.sqlite
        .prepare('SELECT * FROM workspace_registry WHERE workspace_id=?')
        .get(f.workspaceId);
    const before = registry();
    expect(before).toMatchObject({ lifecycle_state: 'archived' });
    const successor = await client.tryFreezeWorkspace(f.dataRoot, f.workspaceId, () => []);
    if (successor.status !== 'frozen') throw new Error('Expected a new Workspace freeze.');
    try {
      await expect(client.write(...archive)).rejects.toMatchObject({
        code: 'precondition',
        commit: 'not-committed',
      });
      // Without this check, the stale WHERE revision alone could account for the refusal.
      expect(posts).not.toContain(archive[0]);
      expect(registry()).toEqual(before);
      expect(client.ownsWorkspaceFreeze(f.dataRoot, f.workspaceId, successor)).toBe(true);
      expect(structuredClone(archive[2])).toEqual(archive[2]);
    } finally {
      successor.release();
    }
  } finally {
    detach();
    writes.mockRestore();
    await f.close();
  }
});

it('S6/S12 (Grok 01): eviction counts only the live idle resident next to a Stopped row', () =>
  witnessIdleDrain(false));

it('rr-host-census-slots: an exact idle drain does not drain another live slot', () =>
  witnessIdleDrain(true));

async function witnessIdleDrain(withHeldSibling: boolean) {
  const f = await fixture();
  try {
    const { target, originalId, sandbox, owner, epoch, timestamp } =
      await stoppedWorkspaceSandbox(f);
    const sandboxRuntimeId = testEntityId('sbxi', 'live-eviction');
    const sandboxBindingRef = 'live-eviction-binding';
    const sandboxCompatibilityKey = 'd'.repeat(64);
    await createTestHarnessOnReadySandbox(f.coreDb, owner, {
      adapterId: 'codex',
      adapterVersion: '1',
      harnessInstanceId: 'live-harness',
      harnessBindingRef: 'live-harness-binding',
      harnessCompatibilityKey: 'e'.repeat(64),
      imageDigest: `sha256:${'f'.repeat(64)}`,
      originPhysicalEpoch: epoch,
      runtimeTargetId: target.targetId,
      sandboxRuntimeId,
      sandboxBindingRef,
      sandboxCompatibilityKey,
      sandboxIntegrationBindingRef: 'live-integration',
      timestamp,
    });
    expect(sandbox(sandboxRuntimeId)).toMatchObject({ state: 'open', drain: 'accepting' });
    expect(sandbox(originalId)).toMatchObject({ state: 'stopped' });
    const siblingId = testEntityId('sbxi', 'held-eviction-sibling');
    const siblingBinding = 'held-eviction-sibling-binding';
    if (withHeldSibling) {
      const other = testVolumeAllocation(epoch, timestamp, siblingBinding, siblingId);
      sandboxFixture(f.coreDb)('stage', {
        slots: 2,
        allocation: { ...other.sandboxAllocation, runtimeTargetId: target.targetId, timestamp },
        stop: { sandboxRuntimeId: siblingId, stopRequestId: 'unproved-slot-stop', timestamp },
      });
      expect(sandbox(siblingId)).toMatchObject({ state: 'closing', drain: 'draining' });
    }
    const siblingBefore = withHeldSibling ? sandbox(siblingId) : undefined;
    const incoming = {
      attemptId: testEntityId('attempt', 'incoming-eviction'),
      workspaceId: f.workspaceId,
      threadId: testEntityId('th', 'incoming-eviction'),
      turnId: testEntityId('tu', 'incoming-eviction'),
      packageSnapshotId: 'replacement-package',
      backendId: 'nanohost',
    };
    const entry = await createTestQueueEntry(f.coreDb, {
      ...incoming,
      queueEntryId: 'incoming-eviction',
      requestedAgentId: 'archive-fixture-agent',
      triggerActor: { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' },
      text: 'Admit the next run after draining the live idle resident.',
    });
    const launchId = testEntityId('launch', 'incoming-eviction');
    recordTestExecutionAttempt(f.coreDb, {
      entry,
      attemptId: incoming.attemptId,
      inputRef: incoming.packageSnapshotId,
      bindingRef: `binding:${incoming.attemptId}`,
      launchId,
      now: () => timestamp,
      retirementSelection: {
        version: 1,
        queueEntryId: entry.queueEntryId,
        admissionHash: entry.inputHash,
        workspaceId: incoming.workspaceId,
        threadId: incoming.threadId,
        turnId: incoming.turnId,
        packageSnapshotId: incoming.packageSnapshotId,
        launchId,
        agentId: entry.requestedAgentId,
        workSlotRef: workerStorageDefaultWorkSlotRef(incoming.workspaceId, incoming.threadId),
        storageChoice: null,
        credentialDeclarations: [],
        capabilityIds: [],
        harnessLoginReferenceId: null,
      },
    });
    const drain = {
      sandboxRuntimeId,
      sandboxBindingRef,
      sandboxCompatibilityKey,
      runtimeTargetId: target.targetId,
      originPhysicalEpoch: epoch,
      physicalAbsent: false,
      timestamp,
      incoming,
      bindings: [],
    };
    const claim = (binding: string) =>
      claimNanoHostIdleSandboxDrain(
        f.coreDb,
        { ...drain, sandboxBindingRef: binding },
        { write: owner.writeIdleHarnessDrain, authority: { target } }
      );
    if (withHeldSibling) {
      await expect(claim(siblingBinding)).rejects.toThrow();
      expect(sandbox(sandboxRuntimeId)).toMatchObject({ drain: 'accepting' });
      expect(sandbox(siblingId)).toEqual(siblingBefore);
    }
    await expect(claim(sandboxBindingRef)).resolves.toBeUndefined();
    expect(sandbox(sandboxRuntimeId)).toMatchObject({ drain: 'draining' });
    expect(sandbox(originalId)).toMatchObject({ state: 'stopped' });
    if (withHeldSibling) expect(sandbox(siblingId)).toEqual(siblingBefore);
  } finally {
    await f.close();
  }
}

/** Deleted Workspace Recovery preserves identity; the shared report is not a portable import result. */
it('lets the non-admin owner complete W8, retains private history and refuses reactivation', async () => {
  const ownerId = 'usr_00000000-0000-7000-8000-000000000001';
  const privateOwnerId = testEntityId('usr', 'member');
  // Authentication is the external effect. Current canonical and Workspace authority stay real.
  const auth: BetterAuthServer = {
    api: {
      getSession: async () => ({
        session: { id: 'original-owner-recovery-session' },
        user: { id: ownerId },
      }),
    },
    handler: async () => Response.json({ status: 'auth-ok' }),
  };
  const f = await fixture(undefined, 'server', auth);
  try {
    expect(
      isCurrentDeploymentAdministrator(f.coreDb, createTestSessionActor(f.coreDb, ownerId))
    ).toBe(false);
    const privateThread = await f.store.createThread(
      f.workspaceId,
      'Other member private history',
      undefined,
      'conversation',
      { visibility: 'private', privateOwnerUserId: privateOwnerId }
    );
    const member = createOpenKitAccessTokenRecord(f.coreDb, {
      ownerUserId: privateOwnerId,
      scope: 'workspace',
      workspaceIds: [f.workspaceId],
      expiresAt: '2099-01-01T00:00:00.000Z',
    });
    const memberRead = () =>
      f.app.request(
        ...operationRequest(
          'workspace.read',
          { workspaceId: f.workspaceId },
          {
            headers: { authorization: `Bearer ${member.secret}` },
          }
        )
      );
    expect((await memberRead()).status).toBe(200);
    const deletionRequestId = randomUUID();
    const remove = (revision: number) =>
      f.app.request(
        ...operationRequest(
          'workspace.delete',
          { workspaceId: f.workspaceId },
          {
            body: JSON.stringify({
              requestId: deletionRequestId,
              expectedRegistryRevision: revision,
              confirmation: `permanently-delete-workspace:${f.workspaceId}:${revision}`,
            }),
          }
        )
      );
    const direct = await remove(1);
    expect(direct.status).toBe(409);
    expect(await direct.json()).toMatchObject({
      code: 'workspace_lifecycle_conflict',
      message: expect.stringContaining('workspace.archive'),
    });
    expect(f.store.getThread(f.workspaceId, privateThread.id)).toEqual(privateThread);
    const archive = await f.app.request(
      ...operationRequest('workspace.archive', { workspaceId: f.workspaceId })
    );
    expect(archive.status, await archive.clone().text()).toBe(200);
    expect(await archive.json()).toMatchObject({ state: 'archived' });
    const archived = readWorkspaceLifecycle(f.coreDb.sqlite, f.workspaceId)!;
    const deleted = await remove(archived.revision);
    expect(deleted.status, await deleted.clone().text()).toBe(200);
    const result = await deleted.json();
    expect(result).toMatchObject({ deletion: { phase: 'cleaned', status: 'deleted' } });
    expect(JSON.stringify(result)).not.toContain(privateThread.id);
    await inspectWorkspaceDeletionBackup(
      {
        dataRoot: f.dataRoot,
        workspaceId: f.workspaceId,
        backupId: result.deletion.recoveryBackupId,
        expectedRelease: { version: 'source', buildId: f.sourceCommit },
      },
      (db, manifest) => {
        expect(manifest.accounts.ownerId).toBe(ownerId);
        const record = db
          .prepare('SELECT record_json FROM control_threads WHERE id = ?')
          .pluck()
          .get(privateThread.id);
        expect(JSON.parse(String(record))).toMatchObject({
          id: privateThread.id,
          visibility: 'private',
          privateOwnerUserId: privateOwnerId,
        });
      }
    );
    const registry = readWorkspaceLifecycle(f.coreDb.sqlite, f.workspaceId);
    expect(registry).toMatchObject({ ownerId, state: 'deleted' });
    expect(existsSync(join(f.dataRoot, 'workspaces', f.workspaceId))).toBe(false);
    const memberFact = getWorkspaceMember(f.coreDb, f.workspaceId, privateOwnerId);
    const invitationId = 'inv_00000000-0000-79cc-be8a-99985c4c44e4';
    const invitation = getWorkspaceInvitation(f.coreDb, invitationId);
    const audits = listServerAuditEvents(f.coreDb);
    expect(audits).toContainEqual(
      expect.objectContaining({
        action: 'workspace.delete',
        requestId: deletionRequestId,
        actor: { kind: 'user', id: ownerId },
      })
    );
    const requestId = randomUUID();
    const recover = () =>
      f.app.request(
        ...operationRequest(
          'workspace.deleted-recover',
          { workspaceId: f.workspaceId },
          {
            body: JSON.stringify({ requestId, deletionRequestId }),
          }
        )
      );
    const refused = await recover();
    // 09c3dc729 removed B-1: deleted-Workspace recovery refuses before its first effect.
    expect(refused.status).toBe(501);
    expect(await refused.json()).toMatchObject({
      code: 'convergence_removed',
      message: expect.stringContaining('removed mechanism B-1'),
    });
    expect((await memberRead()).ok).toBe(false);
    const replay = await remove(archived.revision);
    expect(replay.status, await replay.clone().text()).toBe(200);
    expect(await replay.json()).toEqual(result);
    expect(readWorkspaceLifecycle(f.coreDb.sqlite, f.workspaceId)).toEqual(registry);
    expect(getWorkspaceMember(f.coreDb, f.workspaceId, privateOwnerId)).toEqual(memberFact);
    expect(getWorkspaceInvitation(f.coreDb, invitationId)).toEqual(invitation);
    expect(listServerAuditEvents(f.coreDb)).toEqual(audits);
    // Retained results grant no current authority after the User owner retires this account.
    f.coreDb.sqlite.transaction(() => disableCanonicalUser(f.coreDb, ownerId))();
    expect((await recover()).status).toBe(401);
    expect(readWorkspaceLifecycle(f.coreDb.sqlite, f.workspaceId)).toEqual(registry);
    expect(listServerAuditEvents(f.coreDb)).toEqual(audits);
    expect(
      isWorkspaceMutationGateClosed(getControlStoreWorkerClient(), f.dataRoot, f.workspaceId)
    ).toBe(true);
  } finally {
    await f.close();
  }
});

it('keeps terminal W8 closed over unreviewed bytes after restart and exact replay', async () => {
  const ownerId = 'usr_00000000-0000-7000-8000-000000000001';
  const auth: BetterAuthServer = {
    api: {
      getSession: async () => ({
        session: { id: 'recovery-activation-session' },
        user: { id: ownerId },
      }),
    },
    handler: async () => Response.json({ status: 'auth-ok' }),
  };
  const f = await fixture(undefined, 'server', auth);
  try {
    const archive = await f.app.request(
      ...operationRequest('workspace.archive', { workspaceId: f.workspaceId })
    );
    expect(archive.status, await archive.clone().text()).toBe(200);
    expect(await archive.json()).toMatchObject({ state: 'archived' });
    const before = readWorkspaceLifecycle(f.coreDb.sqlite, f.workspaceId)!;
    const deletionRequestId = randomUUID();
    const remove = (app: typeof f.app) =>
      app.request(
        ...operationRequest(
          'workspace.delete',
          { workspaceId: f.workspaceId },
          {
            body: JSON.stringify({
              requestId: deletionRequestId,
              expectedRegistryRevision: before.revision,
              confirmation: `permanently-delete-workspace:${f.workspaceId}:${before.revision}`,
            }),
          }
        )
      );
    const workspaces = join(f.dataRoot, 'workspaces');
    const workspaceRoot = join(workspaces, f.workspaceId);
    const independentlyOwned = mkdtempSync(join(workspaces, '.replacement-'));
    const unreviewed = 'unreviewed-recovery.txt';
    const originalBytes = 'Unreviewed candidate bytes.';
    writeFileSync(join(independentlyOwned, unreviewed), originalBytes);
    const deleted = await remove(f.app);
    expect(deleted.status, await deleted.clone().text()).toBe(200);
    const result = await deleted.json();
    expect(result).toMatchObject({ deletion: { phase: 'cleaned', status: 'deleted' } });
    expect(existsSync(workspaceRoot)).toBe(false);
    const terminal = readWorkspaceLifecycle(f.coreDb.sqlite, f.workspaceId);
    expect(terminal).toMatchObject({ state: 'deleted', ownerId });
    const receipts = () =>
      f.coreDb.sqlite
        .prepare('SELECT * FROM idempotency_requests WHERE request_id = ?')
        .all(deletionRequestId);
    const committed = receipts();
    expect(committed).toHaveLength(1);
    const audits = listServerAuditEvents(f.coreDb);
    expect(audits.filter((event) => event.requestId === deletionRequestId)).toHaveLength(1);
    await shutdownControlStoreWorkerClient();
    renameSync(independentlyOwned, workspaceRoot);
    const nanoHostStorage = await reopenAdmittedTestNanoHost(f.coreDb);
    const restarted = createApp({
      coreDb: f.coreDb,
      dataRoot: f.dataRoot,
      store: new FsStore({ dataRoot: f.dataRoot }),
      mode: 'server',
      auth,
      nanoHostStorage,
      turnExecutor: new SimulatedTurnExecutor({ coreDb: f.coreDb }),
      releaseIdentity: readReleaseIdentity(join(f.dataRoot, 'fixture-release-identity.json')),
    });
    const recover = await restarted.request(
      ...operationRequest(
        'workspace.deleted-recover',
        { workspaceId: f.workspaceId },
        {
          body: JSON.stringify({ requestId: randomUUID(), deletionRequestId }),
        }
      )
    );
    // 09c3dc729 removed B-1: deleted-Workspace recovery refuses before its first effect.
    expect(recover.status).toBe(501);
    expect(await recover.json()).toMatchObject({
      code: 'convergence_removed',
      message: expect.stringContaining('removed mechanism B-1'),
    });
    const held = await remove(restarted);
    expect(held.status, await held.clone().text()).toBe(200);
    expect(await held.json()).toMatchObject({ deletion: { phase: 'deleted', status: 'deleted' } });
    expect(readFileSync(join(workspaceRoot, unreviewed), 'utf8')).toBe(originalBytes);
    const write = await restarted.request(
      ...operationRequest(
        'thread.create',
        { workspaceId: f.workspaceId },
        {
          body: JSON.stringify({ name: 'Must remain closed', requestId: randomUUID() }),
        }
      )
    );
    expect(write.ok).toBe(false);
    expect(
      isWorkspaceMutationGateClosed(getControlStoreWorkerClient(), f.dataRoot, f.workspaceId)
    ).toBe(true);
    rmSync(workspaceRoot, { recursive: true });
    const replay = await remove(restarted);
    expect(replay.status, await replay.clone().text()).toBe(200);
    expect(await replay.json()).toEqual(result);
    expect(readWorkspaceLifecycle(f.coreDb.sqlite, f.workspaceId)).toEqual(terminal);
    expect(receipts()).toEqual(committed);
    expect(listServerAuditEvents(f.coreDb)).toEqual(audits);
    expect(existsSync(workspaceRoot)).toBe(false);
  } finally {
    await f.close();
  }
});

it('separates the W8 administrator from the original owner and retains Goal responsibility', async () => {
  const f = await fixture(undefined, 'server');
  const ownerId = 'usr_00000000-0000-7000-8000-000000000001';
  const adminId = testEntityId('usr', 'target');
  try {
    const admin = createOpenKitAccessTokenRecord(f.coreDb, {
      ownerUserId: adminId,
      scope: 'server-admin',
      workspaceIds: [],
      expiresAt: '2099-01-01T00:00:00.000Z',
    });
    await f.invoke(
      'goal.create',
      {
        workspaceId: f.workspaceId,
        requestId: randomUUID(),
        intent: 'Preserve the original Goal responsibility',
      },
      { kind: 'public', actor: { kind: 'session', userId: ownerId } }
    );
    const requestId = randomUUID();
    const invoke = (
      operation: 'workspace.archive' | 'workspace.delete' | 'workspace.deleted-recover',
      body: Record<string, unknown>,
      secret = admin.secret
    ) =>
      f.app.request(
        ...operationRequest(
          operation,
          { workspaceId: f.workspaceId },
          {
            headers: { authorization: `Bearer ${secret}` },
            body: JSON.stringify(body),
          }
        )
      );
    const deletion = (revision: number, id = requestId) => ({
      expectedRegistryRevision: revision,
      confirmation: `permanently-delete-workspace:${f.workspaceId}:${revision}`,
      requestId: id,
    });
    const active = await invoke('workspace.delete', deletion(1));
    expect(active.status).toBe(409);
    expect(await active.json()).toMatchObject({
      code: 'workspace_lifecycle_conflict',
      message: expect.stringContaining('workspace.archive'),
    });
    const archive = await invoke('workspace.archive', {});
    expect(archive.status, await archive.clone().text()).toBe(200);
    expect(await archive.json()).toMatchObject({ state: 'archived' });
    const before = readWorkspaceLifecycle(f.coreDb.sqlite, f.workspaceId)!;
    const removed = await invoke('workspace.delete', deletion(before.revision));
    expect(removed.status, await removed.clone().text()).toBe(200);
    const result = await removed.json();
    expect(result).toMatchObject({ deletion: { phase: 'cleaned', status: 'deleted' } });
    const audits = listServerAuditEvents(f.coreDb).filter(
      (event) => event.action === 'workspace.delete'
    );
    expect(audits).toEqual([
      expect.objectContaining({ actor: { kind: 'user', id: adminId }, requestId }),
    ]);
    const observer = createOpenKitAccessTokenRecord(f.coreDb, {
      ownerUserId: ownerId,
      scope: 'workspace-readonly',
      workspaceIds: [f.workspaceId],
      expiresAt: '2099-01-01T00:00:00.000Z',
    });
    expect(
      (await invoke('workspace.delete', deletion(before.revision), observer.secret)).status
    ).toBe(403);
    const replay = await invoke('workspace.delete', deletion(before.revision));
    expect(replay.status, await replay.clone().text()).toBe(200);
    expect(await replay.json()).toEqual(result);
    const anotherId = randomUUID();
    const another = await invoke(
      'workspace.delete',
      deletion(before.revision, anotherId),
      observer.secret
    );
    expect(another.status).toBe(403);
    expect(await another.json()).toMatchObject({ code: 'workspace_access_denied' });
    expect(
      f.coreDb.sqlite
        .prepare('SELECT * FROM idempotency_requests WHERE request_id = ?')
        .all(anotherId)
    ).toEqual([]);

    await inspectWorkspaceDeletionBackup(
      {
        dataRoot: f.dataRoot,
        workspaceId: f.workspaceId,
        backupId: result.deletion.recoveryBackupId,
        expectedRelease: { version: 'source', buildId: f.sourceCommit },
      },
      (db, manifest) => {
        expect(manifest.accounts.ownerId).toBe(ownerId);
        const goals = db.prepare('SELECT payload_json FROM goals').pluck().all() as string[];
        expect(goals).toHaveLength(1);
        expect(JSON.parse(goals[0]!)).toMatchObject({
          responsibleUserId: ownerId,
          responsibleActorContext: { kind: 'session', userId: ownerId },
        });
      }
    );
    const terminal = readWorkspaceLifecycle(f.coreDb.sqlite, f.workspaceId);
    expect(terminal).toMatchObject({ state: 'deleted', ownerId });
    const members = () =>
      readOwnerMembershipRows(f.coreDb, f.workspaceId).map((row) => ({
        user_id: row.user_id,
        status: row.status,
      }));
    const beforeMembers = members();
    const request = await invoke('workspace.deleted-recover', {
      deletionRequestId: requestId,
      requestId: randomUUID(),
    });
    // 09c3dc729 removed B-1: deleted-Workspace recovery refuses before its first effect.
    expect(request.status).toBe(501);
    expect(await request.json()).toMatchObject({
      code: 'convergence_removed',
      message: expect.stringContaining('removed mechanism B-1'),
    });
    expect(members()).toEqual(beforeMembers);
    expect(readWorkspaceLifecycle(f.coreDb.sqlite, f.workspaceId)).toEqual(terminal);
    expect(
      listServerAuditEvents(f.coreDb).filter((event) => event.action === 'workspace.delete')
    ).toEqual(audits);
  } finally {
    await f.close();
  }
});

it('keeps a readonly Workspace credential from changing members or creating a command receipt', async () => {
  const f = await fixture();
  try {
    const token = createOpenKitAccessTokenRecord(f.coreDb, {
      ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
      scope: 'workspace-readonly',
      workspaceIds: [f.workspaceId],
      expiresAt: '2099-01-01T00:00:00.000Z',
    });
    const requestId = randomUUID();
    const before = readOwnerMembershipRow(f.coreDb, f.workspaceId, testEntityId('usr', 'member'));
    await expect(
      f.invoke(
        'workspace.member-remove',
        {
          workspaceId: f.workspaceId,
          targetUserId: testEntityId('usr', 'member'),
          expectedRevision: 1,

          requestId,
        },
        {
          kind: 'public',
          actor: {
            kind: 'token',
            userId: 'usr_00000000-0000-7000-8000-000000000001',
            tokenId: token.record.tokenId,
            tokenScope: 'workspace-readonly',
            tokenWorkspaceIds: [f.workspaceId],
          },
        }
      )
    ).rejects.toMatchObject({ status: 403, code: 'workspace_access_denied' });
    expect(readOwnerMembershipRow(f.coreDb, f.workspaceId, testEntityId('usr', 'member'))).toEqual(
      before
    );
    expect(
      f.coreDb.sqlite
        .prepare('SELECT * FROM idempotency_requests WHERE request_id = ?')
        .all(requestId)
    ).toEqual([]);
  } finally {
    await f.close();
  }
});

it('retains private ownership in the sealed administrator W8 backup', async () => {
  const f = await fixture(undefined, 'server');
  const ownerId = 'usr_00000000-0000-7000-8000-000000000001';
  const adminId = testEntityId('usr', 'target');
  try {
    const privateThread = await f.store.createThread(
      f.workspaceId,
      'Retained private history',
      undefined,
      'conversation',
      { visibility: 'private', privateOwnerUserId: ownerId }
    );
    const admin = createOpenKitAccessTokenRecord(f.coreDb, {
      ownerUserId: adminId,
      scope: 'server-admin',
      workspaceIds: [],
      expiresAt: '2099-01-01T00:00:00.000Z',
    });
    const headers = { authorization: `Bearer ${admin.secret}` };
    const requestId = randomUUID();
    const remove = (revision: number) =>
      f.app.request(
        ...operationRequest(
          'workspace.delete',
          { workspaceId: f.workspaceId },
          {
            headers,
            body: JSON.stringify({
              requestId,
              expectedRegistryRevision: revision,
              confirmation: `permanently-delete-workspace:${f.workspaceId}:${revision}`,
            }),
          }
        )
      );
    const original = readWorkspaceLifecycle(f.coreDb.sqlite, f.workspaceId)!;
    const active = await remove(original.revision);
    expect(active.status).toBe(409);
    expect(await active.json()).toMatchObject({
      code: 'workspace_lifecycle_conflict',
      message: expect.stringContaining('workspace.archive'),
    });
    expect(readWorkspaceLifecycle(f.coreDb.sqlite, f.workspaceId)).toEqual(original);
    expect(f.store.getThread(f.workspaceId, privateThread.id)).toEqual(privateThread);

    const archive = await f.app.request(
      ...operationRequest('workspace.archive', { workspaceId: f.workspaceId }, { headers })
    );
    expect(archive.status, await archive.clone().text()).toBe(200);
    expect(await archive.json()).toMatchObject({ state: 'archived' });
    const archived = readWorkspaceLifecycle(f.coreDb.sqlite, f.workspaceId)!;
    const response = await remove(archived.revision);
    expect(response.status, await response.clone().text()).toBe(200);
    const body = await response.json();
    expect(body.deletion).toMatchObject({ phase: 'cleaned', status: 'deleted' });
    const receipt = JSON.parse(
      String(
        f.coreDb.sqlite
          .prepare(
            "SELECT response_json FROM idempotency_requests WHERE request_id = ? AND command_name = 'workspace.lifecycle-delete'"
          )
          .pluck()
          .get(requestId)
      )
    );
    await inspectWorkspaceDeletionBackup(
      {
        dataRoot: f.dataRoot,
        workspaceId: f.workspaceId,
        backupId: body.deletion.recoveryBackupId,
        expectedRelease: { version: 'source', buildId: f.sourceCommit },
      },
      (db, manifest, manifestDigest) => {
        expect(manifestDigest).toBe(receipt.recoveryBackupManifestDigest);
        expect(manifest.workspaceId).toBe(f.workspaceId);
        expect(manifest.accounts.ownerId).toBe(ownerId);
        const retained = db
          .prepare('SELECT record_json FROM control_threads WHERE id = ?')
          .pluck()
          .get(privateThread.id);
        expect(JSON.parse(String(retained))).toMatchObject({
          id: privateThread.id,
          visibility: 'private',
          privateOwnerUserId: ownerId,
        });
      }
    );
    const terminal = readWorkspaceLifecycle(f.coreDb.sqlite, f.workspaceId);
    expect(terminal).toMatchObject({ ownerId, state: 'deleted' });
    const recovery = await f.app.request(
      ...operationRequest(
        'workspace.deleted-recover',
        { workspaceId: f.workspaceId },
        { headers, body: JSON.stringify({ requestId: randomUUID(), deletionRequestId: requestId }) }
      )
    );
    // 09c3dc729 removed B-1: deleted-Workspace recovery refuses before its first effect.
    expect(recovery.status).toBe(501);
    expect(await recovery.json()).toMatchObject({
      code: 'convergence_removed',
      message: expect.stringContaining('removed mechanism B-1'),
    });
    expect(readWorkspaceLifecycle(f.coreDb.sqlite, f.workspaceId)).toEqual(terminal);
    expect(
      listServerAuditEvents(f.coreDb).filter((event) => event.action === 'workspace.delete')
    ).toEqual([expect.objectContaining({ actor: { kind: 'user', id: adminId }, requestId })]);
  } finally {
    await f.close();
  }
});

it('lets a non-owner member transfer ownership and replay after another member transfers it back', async () => {
  const f = await fixture();
  try {
    const first = {
      workspaceId: f.workspaceId,
      targetUserId: testEntityId('usr', 'member'),
      expectedRegistryRevision: f.registryRevision,
      requestId: randomUUID(),
    };
    const actor = {
      kind: 'public' as const,
      actor: { kind: 'session' as const, userId: testEntityId('usr', 'member') },
    };
    const transferred = await f.invoke('workspace.ownership-transfer', first, actor);
    expect(transferred.workspace).toMatchObject({
      ownerUserId: testEntityId('usr', 'member'),
      isOwner: true,
      registryRevision: f.registryRevision + 1,
    });
    const returned = await f.invoke(
      'workspace.ownership-transfer',
      {
        workspaceId: f.workspaceId,
        targetUserId: 'usr_00000000-0000-7000-8000-000000000001',
        expectedRegistryRevision: f.registryRevision + 1,
        requestId: randomUUID(),
      },
      {
        kind: 'public',
        actor: { kind: 'session', userId: 'usr_00000000-0000-7000-8000-000000000001' },
      }
    );
    expect(returned.workspace).toMatchObject({
      ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
      registryRevision: f.registryRevision + 2,
    });
    const replay = await f.invoke('workspace.ownership-transfer', first, actor);
    expect(replay.workspace).toMatchObject({
      ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
      isOwner: false,
      registryRevision: f.registryRevision + 2,
    });
    expect(
      readOwnerMembershipRows(f.coreDb, f.workspaceId).map((row) => ({
        user_id: row.user_id,
        status: row.status,
        revision: row.revision,
      }))
    ).toEqual([
      { user_id: 'usr_00000000-0000-7000-8000-000000000001', status: 'active', revision: 1 },
      { user_id: testEntityId('usr', 'member'), status: 'active', revision: 1 },
    ]);
  } finally {
    await f.close();
  }
});
