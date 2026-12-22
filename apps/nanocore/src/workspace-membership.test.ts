import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createOpenKitAccessTokenRecord } from './auth/access-token-store.js';
import type { BetterAuthServer } from './auth/middleware.js';
import { disableCanonicalUser } from './auth/user-lifecycle.js';
import { removeWorkspaceMemberInWorkspaceDb } from './auth/workspace-membership-native.js';
import { isScopeAdmitted, refuseScope } from './bootstrap/readiness.js';
import { FsStore } from './lib/store.js';
import { shutdownControlStoreWorkerClient } from './storage/control-store-worker-client.js';
import { openCoreDb, readWorkspaceLifecycle, recordDataRootDeploymentMove } from './storage/db.js';
import { applyMigrations } from './storage/migrate.js';
import { createAppWithLocalIdentity as createApp } from './test-support/app.js';
import { serializeKnowledgePageFixture } from './test-support/knowledge-page.js';
import { ensureLocalUser } from './test-support/local-user.js';
import { operationRequest } from './test-support/operation-request.js';
import { workspaceMembershipDecisionFixture } from './test-support/resource-policy.js';
import { recordWorkspaceOwnerMembership } from './test-support/workspace-membership.js';
import {
  admitPlacementTestMember,
  readOwnerMembershipRow,
  readOwnerMembershipRows,
  removePlacementTestMember,
} from './test-support/workspace-membership-location.js';
import { withTestWorkspaceMembershipWriteTransaction as withWorkspaceMembershipWriteTransaction } from './test-support/workspace-membership-tx.js';
import {
  ensureUserQuickChatWorkspace,
  WorkspaceOwnerMembershipRemovedError,
} from './workspace-membership.js';
import {
  listActiveWorkspaceIdsForActor,
  removeWorkspaceMember,
  resolveWorkspaceMembershipRelation,
  transferWorkspaceOwnership,
} from './workspace-sharing.js';

/**
 * Creates a Better Auth test double with one signed-in user.
 *
 * @param userId Authenticated user id.
 * @returns Better Auth-compatible server.
 */
function authForUser(userId: string): BetterAuthServer {
  return {
    api: {
      getSession: async () => ({ session: { id: 'session_1' }, user: { id: userId } }),
    },
    handler: async () => Response.json({ status: 'auth-ok' }),
  };
}

describe('workspace membership foundation', () => {
  it('derives effective roles and candidates only from consistent Core and selected Workspace facts', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-workspace-role-resolution-'));
    const coreDb = openCoreDb(dataRoot);

    try {
      applyMigrations(coreDb);
      const now = Date.now();
      const timestamp = new Date(now).toISOString();
      coreDb.sqlite
        .prepare(
          `INSERT INTO users (
            id,
            display_name,
            email,
            email_verified,
            created_at,
            updated_at,
            kind
          )
          VALUES
            ('usr_00000000-0000-7dce-aeaf-a1a2a6523aad', 'Subject', 'subject@example.com', false, ?, ?, 'human'),
            ('usr_00000000-0000-704f-b567-268fed2478ec', 'Steward', 'steward@example.com', false, ?, ?, 'human')`
        )
        .run(now, now, now, now);
      const subject = 'usr_00000000-0000-7dce-aeaf-a1a2a6523aad';
      const steward = 'usr_00000000-0000-704f-b567-268fed2478ec';
      const removed = 'ws_00000000-0000-772f-bc57-457ac1c70d5b';
      const inconsistent = 'ws_00000000-0000-72d2-bf6a-59509134d28f';
      for (const [workspaceId, ownerUserId] of [
        ['ws_00000000-0000-764a-ac14-15573e6f8983', subject],
        ['ws_00000000-0000-7b56-b84d-e36c3b9e04dc', steward],
        ['ws_00000000-0000-7f6f-8712-e3b3efe0bcb4', steward],
        [removed, steward],
        ['ws_00000000-0000-701f-a9e3-0acd1b3c7409', steward],
        [inconsistent, subject],
      ] as const) {
        recordWorkspaceOwnerMembership({
          coreDb,
          ownerUserId,
          workspaceId,
          memberUserIds: [subject],
        });
      }
      const selectedGeneration = (workspaceId: string) => {
        const fact = readWorkspaceLifecycle(coreDb.sqlite, workspaceId);
        if (fact?.generation == null) throw new Error('Fixture Workspace was not published.');
        return fact.generation;
      };
      expect(
        withWorkspaceMembershipWriteTransaction(
          dataRoot,
          removed,
          selectedGeneration(removed),
          (db) =>
            removeWorkspaceMemberInWorkspaceDb(db, {
              workspaceId: removed,
              ownerUserId: steward,
              memberUserId: subject,
              expectedRevision: 1,
              nowIso: timestamp,
            })
        )
      ).toMatchObject({ kind: 'removed' });
      coreDb.sqlite
        .prepare("UPDATE workspace_registry SET status = 'deleting' WHERE workspace_id = ?")
        .run('ws_00000000-0000-701f-a9e3-0acd1b3c7409');
      const disabledUser = 'usr_00000000-0000-7e63-b85a-c188de8ee1c3';
      const disabledMemberWorkspace = 'ws_00000000-0000-755d-9653-0bbaa7f8fdb4';
      coreDb.sqlite
        .prepare(
          `INSERT INTO users (
            id, display_name, email, email_verified, created_at, updated_at, kind
          ) VALUES (?, 'Will be disabled', 'disabled@example.com', false, ?, ?, 'human')`
        )
        .run(disabledUser, now, now);
      recordWorkspaceOwnerMembership({
        coreDb,
        ownerUserId: steward,
        workspaceId: disabledMemberWorkspace,
        memberUserIds: [disabledUser],
      });
      // W1 must admit only active principals. Disable this one after W1, with membership retained.
      expect(
        resolveWorkspaceMembershipRelation(coreDb, disabledMemberWorkspace, disabledUser)
      ).toBe('member');
      expect(
        coreDb.sqlite.transaction(() => disableCanonicalUser(coreDb, disabledUser)).immediate()
      ).toMatchObject({ changed: true, user: { status: 'disabled' } });
      // Contradict the retained Core owner on purpose. The real member removal owner refuses this.
      expect(
        withWorkspaceMembershipWriteTransaction(
          dataRoot,
          inconsistent,
          selectedGeneration(inconsistent),
          (db) =>
            db
              .prepare(`UPDATE workspace_members SET status = 'removed', removed_at = updated_at
          WHERE workspace_id = ? AND user_id = ?`)
              .run(inconsistent, subject).changes
        )
      ).toBe(1);
      const filesystemOnlyWorkspace = await new FsStore({ dataRoot }).createWorkspace(
        'Filesystem only'
      );

      expect(
        resolveWorkspaceMembershipRelation(
          coreDb,
          'ws_00000000-0000-764a-ac14-15573e6f8983',
          'usr_00000000-0000-7dce-aeaf-a1a2a6523aad'
        )
      ).toBe('owner');
      expect(
        resolveWorkspaceMembershipRelation(
          coreDb,
          'ws_00000000-0000-7b56-b84d-e36c3b9e04dc',
          'usr_00000000-0000-7dce-aeaf-a1a2a6523aad'
        )
      ).toBe('member');
      expect(
        resolveWorkspaceMembershipRelation(
          coreDb,
          'ws_00000000-0000-7f6f-8712-e3b3efe0bcb4',
          'usr_00000000-0000-7dce-aeaf-a1a2a6523aad'
        )
      ).toBe('member');
      expect(
        resolveWorkspaceMembershipRelation(
          coreDb,
          'ws_00000000-0000-772f-bc57-457ac1c70d5b',
          'usr_00000000-0000-7dce-aeaf-a1a2a6523aad'
        )
      ).toBeNull();
      expect(
        resolveWorkspaceMembershipRelation(
          coreDb,
          'ws_00000000-0000-701f-a9e3-0acd1b3c7409',
          'usr_00000000-0000-7dce-aeaf-a1a2a6523aad'
        )
      ).toBeNull();
      expect(
        resolveWorkspaceMembershipRelation(
          coreDb,
          'ws_00000000-0000-755d-9653-0bbaa7f8fdb4',
          'usr_00000000-0000-7e63-b85a-c188de8ee1c3'
        )
      ).toBeNull();
      expect(
        resolveWorkspaceMembershipRelation(
          coreDb,
          'ws_00000000-0000-72d2-bf6a-59509134d28f',
          'usr_00000000-0000-7dce-aeaf-a1a2a6523aad'
        )
      ).toBeNull();
      expect(
        resolveWorkspaceMembershipRelation(
          coreDb,
          'ws_00000000-0000-7490-845b-dcfa3ee49925',
          'usr_00000000-0000-7dce-aeaf-a1a2a6523aad'
        )
      ).toBeNull();
      expect(
        listActiveWorkspaceIdsForActor(coreDb, 'usr_00000000-0000-7dce-aeaf-a1a2a6523aad')
      ).toEqual([
        'ws_00000000-0000-764a-ac14-15573e6f8983',
        'ws_00000000-0000-7b56-b84d-e36c3b9e04dc',
        'ws_00000000-0000-7f6f-8712-e3b3efe0bcb4',
      ]);
      expect(
        listActiveWorkspaceIdsForActor(coreDb, 'usr_00000000-0000-7dce-aeaf-a1a2a6523aad')
      ).not.toContain(filesystemOnlyWorkspace.id);
      expect(
        listActiveWorkspaceIdsForActor(coreDb, 'usr_00000000-0000-7e63-b85a-c188de8ee1c3')
      ).toEqual([]);
    } finally {
      coreDb.sqlite.close();
    }
  });

  it.each([false, true])('rejects removed home membership (quarantine=%s)', async (quarantined) => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-quick-chat-tombstone-'));
    const coreDb = openCoreDb(dataRoot);
    try {
      applyMigrations(coreDb);
      ensureLocalUser(coreDb);
      const store = new FsStore({ dataRoot });
      const input = { coreDb, store, userId: 'usr_00000000-0000-7000-8000-000000000001' };
      await ensureUserQuickChatWorkspace(input);
      const workspace = await store.ensureQuickChatWorkspace(
        'usr_00000000-0000-7000-8000-000000000001'
      );
      expect(
        resolveWorkspaceMembershipRelation(
          coreDb,
          workspace.id,
          'usr_00000000-0000-7000-8000-000000000001'
        )
      ).toBe('owner');
      // Seed a retained contradiction directly; normal owner-removal commands prohibit this state.
      const removedAt = new Date().toISOString();
      const generation = readWorkspaceLifecycle(coreDb.sqlite, workspace.id)?.generation;
      if (generation == null) throw new Error('Quick Chat has no published generation.');
      withWorkspaceMembershipWriteTransaction(dataRoot, workspace.id, generation, (db) => {
        db.prepare(
          `UPDATE workspace_members
           SET status = 'removed', removed_at = ?, updated_at = ?, revision = revision + 1
           WHERE workspace_id = ?`
        ).run(removedAt, removedAt, workspace.id);
      });
      const membership = readOwnerMembershipRows(coreDb, workspace.id);
      const registry = coreDb.sqlite
        .prepare('SELECT * FROM workspace_registry WHERE workspace_id = ?')
        .all(workspace.id);
      const threads = store.listThreads(workspace.id);
      if (quarantined)
        refuseScope(dataRoot, { scope: 'workspace', id: workspace.id, check: 'database' });
      const ensured = ensureUserQuickChatWorkspace(input);
      if (quarantined)
        // auth/README.md:113, workspace-membership.ts:113-118: authentication keeps quarantined-home
        // isolation. The provisioner returns before any member read and never replaces the home.
        await expect(ensured).resolves.toBeUndefined();
      else await expect(ensured).rejects.toThrowError(WorkspaceOwnerMembershipRemovedError);
      // Either way the removed owner gains no ordinary Workspace authority.
      expect(
        resolveWorkspaceMembershipRelation(
          coreDb,
          workspace.id,
          'usr_00000000-0000-7000-8000-000000000001'
        )
      ).toBeNull();
      expect(readOwnerMembershipRows(coreDb, workspace.id)).toEqual(membership);
      expect(
        coreDb.sqlite
          .prepare('SELECT * FROM workspace_registry WHERE workspace_id = ?')
          .all(workspace.id)
      ).toEqual(registry);
      if (quarantined) {
        expect(isScopeAdmitted(dataRoot, 'workspace', workspace.id)).toBe(false);
      } else {
        expect(store.listThreads(workspace.id)).toEqual(threads);
      }
    } finally {
      coreDb.sqlite.close();
    }
  });

  it('records the creator as the owner member when creating a workspace', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-workspace-membership-'));
    const coreDb = openCoreDb(dataRoot);

    try {
      applyMigrations(coreDb);
      coreDb.sqlite
        .prepare(
          `INSERT INTO users (
            id,
            display_name,
            email,
            email_verified,
            image,
            created_at,
            updated_at,
            kind,
            last_seen_at
          )
           VALUES ('usr_00000000-0000-7011-88df-c2b1e8466b6f', 'Owner', 'owner@example.com', false, NULL, ?, ?, 'human', NULL)`
        )
        .run(Date.now(), Date.now());
      const app = createApp({
        auth: authForUser('usr_00000000-0000-7011-88df-c2b1e8466b6f'),
        coreDb,
        dataRoot,
        mode: 'server',
      });
      const response = await app.request(
        ...operationRequest(
          'workspace.create',
          {},
          {
            body: JSON.stringify({ name: 'Shared Workspace', requestId: randomUUID() }),
            headers: { 'content-type': 'application/json' },
            method: 'POST',
          }
        )
      );
      const workspace = (await response.json()) as { id: string };
      const registry = coreDb.sqlite
        .prepare(
          'SELECT workspace_id, owner_user_id, status, revision FROM workspace_registry WHERE workspace_id = ?'
        )
        .get(workspace.id);
      const ownerRow = readOwnerMembershipRow(
        coreDb,
        workspace.id,
        'usr_00000000-0000-7011-88df-c2b1e8466b6f'
      );
      const member = ownerRow && {
        invitation_id: ownerRow.invitation_id,
        joined_at: ownerRow.joined_at,
        removed_at: ownerRow.removed_at,
        revision: ownerRow.revision,
        status: ownerRow.status,
        user_id: ownerRow.user_id,
        workspace_id: ownerRow.workspace_id,
      };

      expect(response.status).toBe(201);
      expect(registry).toEqual({
        owner_user_id: 'usr_00000000-0000-7011-88df-c2b1e8466b6f',
        revision: 2, // W1 advances the Restoring reservation's registry revision from 1.
        status: 'active',
        workspace_id: workspace.id,
      });
      expect(member).toEqual({
        invitation_id: null,
        joined_at: expect.any(String),
        removed_at: null,
        revision: 1,
        status: 'active',
        user_id: 'usr_00000000-0000-7011-88df-c2b1e8466b6f',
        workspace_id: workspace.id,
      });
    } finally {
      await shutdownControlStoreWorkerClient();
      coreDb.sqlite.close();
    }
  });

  it('scopes workspace creation idempotency to the authenticated user', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-workspace-create-scope-'));
    const coreDb = openCoreDb(dataRoot);
    applyMigrations(coreDb);
    const store = new FsStore({ dataRoot });

    try {
      const now = Date.now();
      coreDb.sqlite
        .prepare(
          `INSERT INTO users (
            id,
            display_name,
            email,
            email_verified,
            created_at,
            updated_at,
            kind
          )
          VALUES
            ('usr_00000000-0000-7036-b7d6-6d53799d5d56', 'First User', 'first@example.com', false, ?, ?, 'human'),
            ('usr_00000000-0000-750e-951f-bebbf278d045', 'Second User', 'second@example.com', false, ?, ?, 'human')`
        )
        .run(now, now, now, now);
      const requestId = randomUUID();
      const firstApp = createApp({
        auth: authForUser('usr_00000000-0000-7036-b7d6-6d53799d5d56'),
        coreDb,
        mode: 'server',
        store,
      });
      const secondApp = createApp({
        auth: authForUser('usr_00000000-0000-750e-951f-bebbf278d045'),
        coreDb,
        mode: 'server',
        store,
      });
      const firstResponse = await firstApp.request(
        ...operationRequest(
          'workspace.create',
          {},
          {
            body: JSON.stringify({ name: 'First Workspace', requestId }),
            headers: { 'content-type': 'application/json' },
            method: 'POST',
          }
        )
      );
      const secondResponse = await secondApp.request(
        ...operationRequest(
          'workspace.create',
          {},
          {
            body: JSON.stringify({ name: 'Second Workspace', requestId }),
            headers: { 'content-type': 'application/json' },
            method: 'POST',
          }
        )
      );
      const firstWorkspace = (await firstResponse.json()) as { id: string };
      const secondWorkspace = (await secondResponse.json()) as { id: string };

      expect(firstResponse.status).toBe(201);
      expect(secondResponse.status).toBe(201);
      expect(secondWorkspace.id).not.toBe(firstWorkspace.id);
    } finally {
      await shutdownControlStoreWorkerClient();
      coreDb.sqlite.close();
    }
  });

  it('rejects a second owner and preserves active owner membership', () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-workspace-membership-import-'));
    const coreDb = openCoreDb(dataRoot);

    try {
      applyMigrations(coreDb);
      const now = Date.now();
      coreDb.sqlite
        .prepare(
          `INSERT INTO users (
          id,
          display_name,
          email,
          email_verified,
          created_at,
          updated_at,
          kind
        )
         VALUES
          ('usr_00000000-0000-7036-b7d6-6d53799d5d56', 'First User', 'first@example.com', false, ?, ?, 'human'),
          ('usr_00000000-0000-750e-951f-bebbf278d045', 'Second User', 'second@example.com', false, ?, ?, 'human')`
        )
        .run(now, now, now, now);

      recordWorkspaceOwnerMembership({
        coreDb,
        ownerUserId: 'usr_00000000-0000-7036-b7d6-6d53799d5d56',
        workspaceId: 'ws_00000000-0000-70d7-9c64-1e9a1f80c0e9',
      });
      const guardedWorkspace = 'ws_00000000-0000-70d7-9c64-1e9a1f80c0e9';
      const guardedOwner = 'usr_00000000-0000-7036-b7d6-6d53799d5d56';
      // P04: members live in the Workspace generation, so bare Core or Workspace SQL meets no
      // cross-file owner guard. The owner change path refuses a target without an active member
      // row before the Core CAS, and the current owner cannot be removed.
      const readRegistry = () =>
        coreDb.sqlite
          .prepare('SELECT owner_user_id, revision FROM workspace_registry WHERE workspace_id = ?')
          .get(guardedWorkspace) as { owner_user_id: string; revision: number };
      const registryBefore = readRegistry();
      const authorization = workspaceMembershipDecisionFixture(
        coreDb,
        guardedOwner,
        guardedWorkspace
      );
      expect(
        coreDb.sqlite.transaction(() =>
          transferWorkspaceOwnership({
            authorization,
            coreDb,
            workspaceId: guardedWorkspace,
            actorUserId: guardedOwner,
            targetUserId: 'usr_00000000-0000-750e-951f-bebbf278d045',
            expectedRegistryRevision: registryBefore.revision,
          })
        )()
      ).toEqual({ kind: 'workspace_access_denied' });
      expect(readRegistry()).toEqual(registryBefore);
      expect(
        coreDb.sqlite.transaction(() =>
          removeWorkspaceMember({
            authorization,
            coreDb,
            workspaceId: guardedWorkspace,
            actorUserId: guardedOwner,
            memberUserId: guardedOwner,
            expectedRevision: 1,
          })
        )()
      ).toEqual({ kind: 'owner_transfer_required' });
      expect(() =>
        recordWorkspaceOwnerMembership({
          coreDb,
          ownerUserId: 'usr_00000000-0000-750e-951f-bebbf278d045',
          workspaceId: 'ws_00000000-0000-70d7-9c64-1e9a1f80c0e9',
        })
      ).toThrow('Workspace is already owned by another user.');
      recordWorkspaceOwnerMembership({
        coreDb,
        ownerUserId: 'usr_00000000-0000-7036-b7d6-6d53799d5d56',
        workspaceId: 'ws_00000000-0000-70d7-9c64-1e9a1f80c0e9',
      });

      expect(
        readOwnerMembershipRows(coreDb, 'ws_00000000-0000-70d7-9c64-1e9a1f80c0e9').map((row) => ({
          workspace_id: row.workspace_id,
          user_id: row.user_id,
          status: row.status,
        }))
      ).toEqual([
        {
          workspace_id: 'ws_00000000-0000-70d7-9c64-1e9a1f80c0e9',
          user_id: 'usr_00000000-0000-7036-b7d6-6d53799d5d56',
          status: 'active',
        },
      ]);
      expect(
        coreDb.sqlite
          .prepare('SELECT owner_user_id FROM workspace_registry WHERE workspace_id = ?')
          .get('ws_00000000-0000-70d7-9c64-1e9a1f80c0e9')
      ).toEqual({ owner_user_id: 'usr_00000000-0000-7036-b7d6-6d53799d5d56' });
    } finally {
      coreDb.sqlite.close();
    }
  });

  it('does not invent filesystem membership and hides workspaces after access is removed', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-workspace-membership-read-'));
    const coreDb = openCoreDb(dataRoot);

    try {
      applyMigrations(coreDb);
      coreDb.sqlite
        .prepare(
          `INSERT INTO users (
            id,
            display_name,
            email,
            email_verified,
            image,
            created_at,
            updated_at,
            kind,
            last_seen_at
          )
           VALUES
            ('usr_00000000-0000-7011-88df-c2b1e8466b6f', 'Owner', 'owner@example.com', false, NULL, ?, ?, 'human', NULL),
            ('usr_00000000-0000-70a2-a677-942b1cfdc1b0', 'Actual Owner', 'actual-owner@example.com', false, NULL, ?, ?, 'human', NULL)`
        )
        .run(Date.now(), Date.now(), Date.now(), Date.now());
      const store = new FsStore({ dataRoot });
      const missing = await store.createWorkspace('Missing membership');
      const removed = await store.createWorkspace('Removed membership');
      recordWorkspaceOwnerMembership({
        coreDb,
        ownerUserId: 'usr_00000000-0000-70a2-a677-942b1cfdc1b0',
        workspaceId: removed.id,
      });
      const joinedAt = new Date().toISOString();
      const hiddenUser = 'usr_00000000-0000-7011-88df-c2b1e8466b6f';
      admitPlacementTestMember(coreDb, removed.id, hiddenUser, new Date(joinedAt));
      removePlacementTestMember(coreDb, removed.id, hiddenUser, new Date(joinedAt));
      const app = createApp({
        auth: authForUser('usr_00000000-0000-7011-88df-c2b1e8466b6f'),
        coreDb,
        dataRoot,
        mode: 'server',
      });

      const response = await app.request('/api/app/operations/workspace.list', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      });

      expect(response.status, await response.clone().text()).toBe(200);
      await expect(response.json()).resolves.toEqual({ items: [] });
      expect(
        readOwnerMembershipRow(coreDb, missing.id, hiddenUser) && {
          status: readOwnerMembershipRow(coreDb, missing.id, hiddenUser)?.status,
        }
      ).toBeUndefined();
      expect({
        status: readOwnerMembershipRow(coreDb, removed.id, hiddenUser)?.status,
      }).toEqual({ status: 'removed' });
    } finally {
      coreDb.sqlite.close();
    }
  });

  it('keeps same-deployment administrator export handles private to their creator', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-workspace-export-membership-'));
    const coreDb = openCoreDb(dataRoot);

    try {
      applyMigrations(coreDb);
      const now = Date.now();
      coreDb.sqlite
        .prepare(
          `INSERT INTO users (
            id,
            display_name,
            email,
            email_verified,
            created_at,
            updated_at,
            kind
          )
          VALUES
            ('usr_00000000-0000-778d-b552-9947e8876ed1', 'Exporter', 'exporter@example.com', false, ?, ?, 'human'),
            ('usr_00000000-0000-73d4-904a-d4c4b905df7c', 'Other', 'other@example.com', false, ?, ?, 'human')`
        )
        .run(now, now, now, now);
      const store = new FsStore({ dataRoot });
      const source = await store.createWorkspace('Private export source');
      recordWorkspaceOwnerMembership({
        coreDb,
        ownerUserId: 'usr_00000000-0000-778d-b552-9947e8876ed1',
        workspaceId: source.id,
      });
      createOpenKitAccessTokenRecord(coreDb, {
        ownerUserId: 'usr_00000000-0000-778d-b552-9947e8876ed1',
        scope: 'server-admin',
        workspaceIds: [],
        expiresAt: '2099-01-01T00:00:00.000Z',
      });
      const exporterApp = createApp({
        auth: authForUser('usr_00000000-0000-778d-b552-9947e8876ed1'),
        coreDb,
        dataRoot,
        mode: 'server',
        store,
      });
      const notebookResponse = await exporterApp.request(
        ...operationRequest('knowledge.notebook.list', { workspaceId: source.id })
      );
      expect(notebookResponse.status).toBe(200);
      const notebook = await notebookResponse.json();
      const saveRequestId = randomUUID();
      const saved = await exporterApp.request(
        ...operationRequest(
          'knowledge.notebook.create',
          {
            workspaceId: source.id,
            baseRevision: notebook.notebookRevision,
            requestId: saveRequestId,
            path: 'private-export' + '.md',
            content: serializeKnowledgePageFixture(
              {
                title: 'Private export knowledge',
                content: 'Private export knowledge.',
                sourceReferences: [],
                createdAt: '2026-10-19T00:00:00.000Z',
                updatedAt: '2026-10-19T00:00:00.000Z',
              },
              { kind: 'workspace', workspaceId: source.id }
            ),
            summary: 'Publish explicit full-page fixture',
          },
          { headers: { 'x-openkit-request-id': saveRequestId } }
        )
      );
      expect(saved.status).toBe(200);
      const otherApp = createApp({
        auth: authForUser('usr_00000000-0000-73d4-904a-d4c4b905df7c'),
        coreDb,
        dataRoot,
        mode: 'server',
        store,
      });
      const workspaceIds = store.listWorkspaces().map((workspace) => workspace.id);
      const exportedResponse = await exporterApp.request(
        ...operationRequest('workspace.export', { workspaceId: source.id }, { method: 'POST' })
      );
      const exported = (await exportedResponse.json()) as { exportId: string };
      await recordDataRootDeploymentMove(dataRoot, 'dep_00000000-0000-717e-ba4e-06034b3d4ea9');
      const getWorkspace = vi.spyOn(store, 'getWorkspace');

      expect(exportedResponse.status).toBe(200);

      getWorkspace.mockClear();
      const denied = await otherApp.request(
        `/api/app/workspaces/${source.id}/exports/${exported.exportId}/archive`
      );

      expect(denied.status, await denied.clone().text()).toBe(403);
      // A non-member hits the existing Workspace access guard before archive creator proof.
      await expect(denied.json()).resolves.toMatchObject({
        code: 'workspace_access_denied',
      });
      expect(getWorkspace).not.toHaveBeenCalled();

      const missing = await otherApp.request(
        `/api/app/workspaces/${source.id}/exports/wsexp_00000000-0000-76e9-a1ff-f4d43a476b8c/archive`
      );
      const missingBody = await missing.text();

      expect(missing.status).toBe(403);
      expect(missingBody).toContain('workspace_access_denied');
      expect(missingBody).not.toContain(dataRoot);
      expect(store.listWorkspaces().map((workspace) => workspace.id)).toEqual(workspaceIds);
    } finally {
      coreDb.sqlite.close();
    }
  });
});
