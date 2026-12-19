import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { expect, it } from 'vitest';
import { createApp } from './app.js';
import { createOpenKitAccessTokenRecord } from './auth/access-token-store.js';
import type { BetterAuthServer } from './auth/middleware.js';
import { SimulatedTurnExecutor } from './lib/simulator.js';
import { FsStore } from './lib/store.js';
import { closeRetrievalServices } from './retrieval-service.js';
import { FileStorageAdmission } from './storage/artifacts/file-admission.js';
import { shutdownControlStoreWorkerClient } from './storage/control-store-worker-client.js';
import { openCoreDb, readWorkspaceLifecycle } from './storage/db.js';
import { applyMigrations } from './storage/migrate.js';
import { WORKSPACE_BACKUP_POLICY } from './storage/workspace-backup.js';
import { withVerifiedWorkspaceBackupBundle } from './storage/workspace-backup-bundle.js';
import { openAdmittedTestNanoHost } from './test-support/admitted-nanohost.js';
import { testEntityId } from './test-support/entity-ids.js';
import { recordWorkspaceOwnerMembership } from './test-support/workspace-membership.js';
import { admitPlacementTestMember } from './test-support/workspace-membership-location.js';
import {
  createWorkspaceDeletionRequest,
  readWorkspaceDeletionRequest,
} from './workspace-deletion-request.js';

const USER_IDS = {
  owner: testEntityId('usr', 'equal-owner'),
  member: testEntityId('usr', 'equal-member'),
  other: testEntityId('usr', 'equal-other'),
  invitee: testEntityId('usr', 'equal-invitee'),
  privateOwner: testEntityId('usr', 'equal-private-owner'),
};

/** Inserts synthetic canonical users without granting deployment administration. */
function insertUser(coreDb: ReturnType<typeof openCoreDb>, id: string, label: string): void {
  coreDb.sqlite
    .prepare(`INSERT INTO users (id, display_name, email, email_verified, created_at, updated_at, kind, status)
    VALUES (?, ?, ?, 0, ?, ?, 'human', 'active')`)
    .run(id, label, `${label}@example.test`, Date.now(), Date.now());
}

it('requires the actual initiating user in the current deletion request', async () => {
  const root = mkdtempSync(join(tmpdir(), 'openkit-deletion-required-initiator-'));
  try {
    const requestId = randomUUID();
    const workspaceId = testEntityId('ws', 'deletion-required-initiator');
    const request = createWorkspaceDeletionRequest(root, {
      confirmation: `permanently-delete-workspace:${workspaceId}:1`,
      createdAt: new Date().toISOString(),
      expectedRegistryRevision: 1,
      initiatingUserId: USER_IDS.member,
      originalOwnerUserId: USER_IDS.owner,
      requestId,
      workspaceId: workspaceId,
    });
    expect(readWorkspaceDeletionRequest(root, workspaceId, requestId)).toEqual(request);
    const { initiatingUserId: _initiatingUserId, ...missingInitiator } = request;
    writeFileSync(
      join(
        root,
        'server',
        'exports',
        'workspace-deletions',
        workspaceId,
        requestId,
        'request.json'
      ),
      JSON.stringify(missingInitiator)
    );
    expect(() => readWorkspaceDeletionRequest(root, workspaceId, requestId)).toThrow();
  } finally {
    await shutdownControlStoreWorkerClient();
    rmSync(root, { recursive: true, force: true });
  }
});

it('admits member management while owner-only W8 preserves private history and exact replay', async () => {
  const root = mkdtempSync(join(tmpdir(), 'openkit-equal-members-deletion-'));
  const coreDb = openCoreDb(root);
  try {
    applyMigrations(coreDb);
    for (const [label, id] of Object.entries(USER_IDS)) insertUser(coreDb, id, label);
    const store = new FsStore({ dataRoot: root });
    const workspace = await store.createWorkspace('Equal members');
    recordWorkspaceOwnerMembership({
      coreDb,
      workspaceId: workspace.id,
      ownerUserId: USER_IDS.owner,
    });
    const now = new Date().toISOString();
    for (const id of [USER_IDS.member, USER_IDS.other, USER_IDS.privateOwner])
      admitPlacementTestMember(coreDb, workspace.id, id, new Date(now));
    const privateThread = await store.createThread(
      workspace.id,
      'Private history',
      undefined,
      'administration',
      {
        visibility: 'private',
        privateOwnerUserId: USER_IDS.privateOwner,
      }
    );
    const member = createOpenKitAccessTokenRecord(coreDb, {
      ownerUserId: USER_IDS.member,
      scope: 'workspace',
      workspaceIds: [workspace.id],
      expiresAt: '2099-01-01T00:00:00.000Z',
    });
    const other = createOpenKitAccessTokenRecord(coreDb, {
      ownerUserId: USER_IDS.other,
      scope: 'workspace',
      workspaceIds: [workspace.id],
      expiresAt: '2099-01-01T00:00:00.000Z',
    });
    const originalOwner = createOpenKitAccessTokenRecord(coreDb, {
      ownerUserId: USER_IDS.owner,
      scope: 'workspace',
      workspaceIds: [workspace.id],
      expiresAt: '2099-01-01T00:00:00.000Z',
    });
    const auth: BetterAuthServer = {
      api: {
        getSession: async ({ headers }) =>
          headers.has('x-test-member-session')
            ? { session: { id: 'member-session' }, user: { id: USER_IDS.member } }
            : { session: { id: 'synthetic-owner-session' }, user: { id: USER_IDS.owner } },
      },
      handler: async () => Response.json({ status: 'auth-ok' }),
    };
    // The deletion absence proof reads the admitted NanoHost owner; the gate itself is unchanged.
    const nanoHostStorage = await openAdmittedTestNanoHost(coreDb);
    const app = createApp({
      coreDb,
      dataRoot: root,
      mode: 'server',
      auth,
      store,
      nanoHostStorage,
      turnExecutor: new SimulatedTurnExecutor({ coreDb }),
      releaseIdentity: { releaseTag: 'v0.1.0-test', sourceCommit: '1'.repeat(40) },
    });
    const call = (
      operation: string,
      input: Record<string, unknown>,
      token?: string | { member: true }
    ) => {
      const { requestId, ...body } = input;
      return app.request(`/api/app/operations/${operation}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(typeof token === 'string'
            ? { authorization: `Bearer ${token}` }
            : token
              ? { 'x-test-member-session': '1' }
              : {}),
          ...(requestId ? { 'x-openkit-request-id': String(requestId) } : {}),
        },
        body: JSON.stringify(body),
      });
    };
    const invitation = await call(
      'workspace.invitation-create',
      { workspaceId: workspace.id, requestId: randomUUID(), inviteeEmail: 'invitee@example.test' },
      { member: true }
    );
    expect(invitation.status, await invitation.clone().text()).toBe(201);
    expect(await invitation.json()).toMatchObject({
      invitation: { inviterUserId: USER_IDS.member },
    });
    const deniedPrivate = await call(
      'thread.items',
      { workspaceId: workspace.id, threadId: privateThread.id },
      member.secret
    );
    expect(deniedPrivate.status, await deniedPrivate.clone().text()).toBe(404);
    expect(await deniedPrivate.json()).toMatchObject({
      code: 'not_found',
      message: 'Thread not found.',
    });
    const ordinaryExport = await call(
      'workspace.export',
      { workspaceId: workspace.id },
      member.secret
    );
    // Workspace Backup: membership supplies no outward export grant, including private history.
    expect(ordinaryExport.status, await ordinaryExport.clone().text()).toBe(403);
    expect(await ordinaryExport.json()).toMatchObject({ code: 'workspace_access_denied' });
    const missingRecovery = await call('workspace.deleted-recover', {
      workspaceId: workspace.id,
      requestId: randomUUID(),
      deletionRequestId: randomUUID(),
    });
    // 09c3dc729 removed B-1: deleted-Workspace recovery refuses before its first effect.
    expect(missingRecovery.status).toBe(501);
    expect(existsSync(join(root, 'server', 'backups', 'workspaces', workspace.id))).toBe(false);
    const requestId = randomUUID();
    const deleteInput = (revision: number) => ({
      workspaceId: workspace.id,
      requestId,
      expectedRegistryRevision: revision,
      confirmation: `permanently-delete-workspace:${workspace.id}:${revision}`,
    });
    const initial = readWorkspaceLifecycle(coreDb.sqlite, workspace.id)!;
    const refusedMember = await call(
      'workspace.delete',
      deleteInput(initial.revision),
      member.secret
    );
    expect(refusedMember.status).toBe(403);
    expect(await refusedMember.json()).toMatchObject({ code: 'workspace_access_denied' });
    const refusedActive = await call(
      'workspace.delete',
      deleteInput(initial.revision),
      originalOwner.secret
    );
    expect(refusedActive.status).toBe(409);
    expect(await refusedActive.json()).toMatchObject({
      code: 'workspace_lifecycle_conflict',
      message: expect.stringContaining('workspace.archive'),
    });
    expect(readWorkspaceLifecycle(coreDb.sqlite, workspace.id)).toEqual(initial);
    expect(store.getThread(workspace.id, privateThread.id)).toEqual(privateThread);

    const archive = await call(
      'workspace.archive',
      { workspaceId: workspace.id },
      originalOwner.secret
    );
    expect(archive.status, await archive.clone().text()).toBe(200);
    expect(await archive.json()).toMatchObject({ state: 'archived' });
    const archived = readWorkspaceLifecycle(coreDb.sqlite, workspace.id)!;
    const archivedMember = await call(
      'workspace.delete',
      deleteInput(archived.revision),
      member.secret
    );
    expect(archivedMember.status).toBe(403);
    expect(await archivedMember.json()).toMatchObject({ code: 'workspace_access_denied' });
    expect(readWorkspaceLifecycle(coreDb.sqlite, workspace.id)).toEqual(archived);

    const deleted = await call(
      'workspace.delete',
      deleteInput(archived.revision),
      originalOwner.secret
    );
    expect(deleted.status, await deleted.clone().text()).toBe(200);
    const { deletion } = await deleted.json();
    expect(deletion).toMatchObject({ phase: 'cleaned', status: 'deleted', requestId });
    const verifyBackup = () =>
      withVerifiedWorkspaceBackupBundle(
        {
          ...WORKSPACE_BACKUP_POLICY,
          bundleRoot: join(
            root,
            'server/backups/workspaces',
            workspace.id,
            deletion.recoveryBackupId
          ),
          stagingParent: root,
          admission: new FileStorageAdmission(root, () => 0n),
          expectedRelease: { version: 'v0.1.0-test', buildId: '1'.repeat(40) },
        },
        async (verified) => {
          expect(verified.manifest.workspaceId).toBe(workspace.id);
          expect(verified.manifest.accounts).toMatchObject({
            ownerId: USER_IDS.owner,
            privateAudienceRefs: [USER_IDS.privateOwner],
          });
          const chunks: Uint8Array[] = [];
          for await (const chunk of verified.readFile('db/workspace.sqlite')) chunks.push(chunk);
          const inspection = mkdtempSync(join(root, 'verified-retention-'));
          try {
            const path = join(inspection, 'verified.sqlite');
            writeFileSync(path, Buffer.concat(chunks));
            const db = new Database(path, { readonly: true, fileMustExist: true });
            try {
              const row = db
                .prepare('SELECT record_json FROM control_threads WHERE id = ?')
                .pluck()
                .get(privateThread.id);
              expect(JSON.parse(String(row))).toMatchObject({
                id: privateThread.id,
                visibility: 'private',
                privateOwnerUserId: USER_IDS.privateOwner,
              });
            } finally {
              db.close();
            }
          } finally {
            rmSync(inspection, { recursive: true, force: true });
          }
          return verified.manifestDigest;
        }
      );
    const manifestDigest = await verifyBackup();

    const receipts = () =>
      coreDb.sqlite
        .prepare('SELECT * FROM idempotency_requests WHERE request_id = ?')
        .all(requestId);
    const before = receipts();
    expect(before).toHaveLength(1);
    const replay = await call('workspace.delete', deleteInput(archived.revision));
    expect(replay.status, await replay.clone().text()).toBe(200);
    expect(await replay.json()).toEqual({ deletion });
    expect(receipts()).toEqual(before);
    const changed = await call('workspace.delete', deleteInput(archived.revision + 1));
    expect(changed.status).toBe(409);
    expect(await changed.json()).toMatchObject({ code: 'idempotency_key_conflict' });
    expect(receipts()).toEqual(before);
    expect(await verifyBackup()).toBe(manifestDigest);
    expect(
      (await call('workspace.delete', deleteInput(archived.revision), other.secret)).status
    ).toBe(403);

    const refusedRecovery = await call('workspace.deleted-recover', {
      workspaceId: workspace.id,
      requestId: randomUUID(),
      deletionRequestId: requestId,
    });
    // 09c3dc729 removed B-1: deleted-Workspace recovery refuses before its first effect.
    expect(refusedRecovery.status).toBe(501);
    expect(await refusedRecovery.json()).toMatchObject({
      code: 'convergence_removed',
      message: expect.stringContaining('removed mechanism B-1'),
    });
    expect(readWorkspaceLifecycle(coreDb.sqlite, workspace.id)).toMatchObject({
      state: 'deleted',
      ownerId: USER_IDS.owner,
      revision: archived.revision + 1,
    });
    expect(
      (await call('workspace.read', { workspaceId: workspace.id }, member.secret)).status
    ).toBe(403);
    expect(
      (
        coreDb.sqlite
          .prepare(`SELECT actor_json FROM audit_events
            WHERE action = 'workspace.delete'
              AND request_id = ?
              AND workspace_id = ?
              AND outcome = 'succeeded'`)
          .all(requestId, workspace.id) as { actor_json: string }[]
      ).map((row) => JSON.parse(row.actor_json))
    ).toEqual([{ id: USER_IDS.owner, kind: 'user' }]);
  } finally {
    await closeRetrievalServices();
    coreDb.sqlite.close();
    await shutdownControlStoreWorkerClient();
    rmSync(root, { recursive: true, force: true });
  }
});
