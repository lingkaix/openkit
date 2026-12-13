import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { CoreDb } from './storage/db.js';
import { openCoreDb } from './storage/db.js';
import { applyMigrations } from './storage/migrate.js';
import { workspaceMembershipDecisionFixture } from './test-support/resource-policy.js';
import {
  readPublishedWorkspaceRevision,
  recordWorkspaceOwnerMembership,
} from './test-support/workspace-membership.js';
import {
  readOwnerInvitationRows,
  readOwnerMembershipRows,
  runPlacementMembershipSql,
} from './test-support/workspace-membership-location.js';
import {
  acceptWorkspaceInvitation,
  createWorkspaceInvitation,
  declineWorkspaceInvitation,
  getWorkspaceAccessRecoveryState,
  getWorkspaceMember,
  leaveWorkspace,
  listAuthorizedWorkspaceRegistryFacts,
  listMyWorkspaceInvitations,
  listWorkspaceInvitations,
  listWorkspaceMembers,
  recoverWorkspaceAccess,
  removeWorkspaceMember,
  revokeWorkspaceInvitation,
  transferWorkspaceOwnership,
} from './workspace-sharing.js';

const openDatabases: CoreDb[] = [];

/** Opens one migrated Core database and records it for cleanup. */
function openTestDb(): CoreDb {
  const coreDb = openCoreDb(mkdtempSync(join(tmpdir(), 'openkit-workspace-sharing-')));
  applyMigrations(coreDb);
  openDatabases.push(coreDb);
  return coreDb;
}

/** Inserts one canonical user with a deterministic lifecycle state. */
function insertUser(
  coreDb: CoreDb,
  userId: string,
  email: string,
  status: 'active' | 'disabled' = 'active'
): void {
  const now = Date.now();
  coreDb.sqlite
    .prepare(
      `INSERT INTO users (
        id, display_name, email, email_verified, created_at, updated_at, kind, status, disabled_at
      ) VALUES (?, ?, ?, false, ?, ?, 'human', ?, ?)`
    )
    .run(
      userId,
      userId,
      email,
      now,
      now,
      status,
      status === 'disabled' ? new Date(now).toISOString() : null
    );
}

/** Inserts one active or removed non-owner membership through the P04 owner. */
function insertMember(
  coreDb: CoreDb,
  workspaceId: string,
  userId: string,
  status: 'active' | 'removed' = 'active'
): void {
  const now = '2026-07-19T00:00:00.000Z';
  runPlacementMembershipSql(coreDb, workspaceId, (db) => {
    db.prepare(
      `INSERT INTO workspace_members (
        workspace_id, user_id, status, invitation_id, joined_at, removed_at, revision, created_at, updated_at
      ) VALUES (?, ?, ?, NULL, ?, ?, 1, ?, ?)`
    ).run(workspaceId, userId, status, now, status === 'removed' ? now : null, now, now);
  });
}

/** Creates one registered Workspace with its active owner membership. */
function insertWorkspace(
  coreDb: CoreDb,
  workspaceId: string,
  ownerUserId = 'usr_00000000-0000-7011-88df-c2b1e8466b6f'
): void {
  recordWorkspaceOwnerMembership({
    coreDb,
    ownerUserId,
    workspaceId,
    now: new Date('2026-07-19T00:00:00.000Z'),
  });
}

/** Runs one sharing mutation inside the Core transaction required by its contract. */
function mutate<T>(coreDb: CoreDb, operation: () => T): T {
  return coreDb.sqlite.transaction(operation)();
}

afterEach(() => {
  for (const coreDb of openDatabases.splice(0)) {
    coreDb.sqlite.close();
  }
});

describe('Workspace sharing lifecycle', () => {
  it('projects only active canonical-user access, member facts, and safe recovery facts', () => {
    const coreDb = openTestDb();
    insertUser(coreDb, 'usr_00000000-0000-7011-88df-c2b1e8466b6f', 'owner@example.com');
    insertUser(coreDb, 'usr_00000000-0000-7609-aed5-db4b5c95e76c', 'editor@example.com');
    insertUser(coreDb, 'usr_00000000-0000-7b43-8df8-fd24a5ccdbe8', 'viewer@example.com');
    insertUser(coreDb, 'usr_00000000-0000-7171-af76-f9d024000442', 'removed@example.com');
    insertWorkspace(coreDb, 'ws_00000000-0000-7978-8378-5b5c5e93f76d');
    insertMember(
      coreDb,
      'ws_00000000-0000-7978-8378-5b5c5e93f76d',
      'usr_00000000-0000-7609-aed5-db4b5c95e76c'
    );
    insertMember(
      coreDb,
      'ws_00000000-0000-7978-8378-5b5c5e93f76d',
      'usr_00000000-0000-7b43-8df8-fd24a5ccdbe8'
    );
    insertMember(
      coreDb,
      'ws_00000000-0000-7978-8378-5b5c5e93f76d',
      'usr_00000000-0000-7171-af76-f9d024000442',
      'removed'
    );

    const revision = readPublishedWorkspaceRevision(
      coreDb,
      'ws_00000000-0000-7978-8378-5b5c5e93f76d'
    );
    expect(
      listAuthorizedWorkspaceRegistryFacts(coreDb, 'usr_00000000-0000-7609-aed5-db4b5c95e76c')
    ).toEqual([
      {
        isOwner: false,
        membershipRevision: 1,
        ownerUserId: 'usr_00000000-0000-7011-88df-c2b1e8466b6f',
        registryRevision: revision,
        workspaceId: 'ws_00000000-0000-7978-8378-5b5c5e93f76d',
      },
    ]);
    expect(listWorkspaceMembers(coreDb, 'ws_00000000-0000-7978-8378-5b5c5e93f76d')).toMatchObject([
      {
        isOwner: true,
        status: 'active',
        userId: 'usr_00000000-0000-7011-88df-c2b1e8466b6f',
      },
      {
        isOwner: false,
        status: 'removed',
        userId: 'usr_00000000-0000-7171-af76-f9d024000442',
      },
      {
        isOwner: false,
        status: 'active',
        userId: 'usr_00000000-0000-7609-aed5-db4b5c95e76c',
      },
      {
        isOwner: false,
        status: 'active',
        userId: 'usr_00000000-0000-7b43-8df8-fd24a5ccdbe8',
      },
    ]);
    expect(
      getWorkspaceAccessRecoveryState(
        coreDb,
        'ws_00000000-0000-7978-8378-5b5c5e93f76d',
        'usr_00000000-0000-7b43-8df8-fd24a5ccdbe8'
      )
    ).toEqual({
      administratorMembershipStatus: 'active',
      ownerUserId: 'usr_00000000-0000-7011-88df-c2b1e8466b6f',
      registryRevision: revision,
      workspaceId: 'ws_00000000-0000-7978-8378-5b5c5e93f76d',
    });

    coreDb.sqlite
      .prepare("UPDATE users SET status = 'disabled', disabled_at = ? WHERE id = ?")
      .run('2026-07-19T01:00:00.000Z', 'usr_00000000-0000-7609-aed5-db4b5c95e76c');

    expect(
      listAuthorizedWorkspaceRegistryFacts(coreDb, 'usr_00000000-0000-7609-aed5-db4b5c95e76c')
    ).toEqual([]);
    expect(
      getWorkspaceAccessRecoveryState(
        coreDb,
        'ws_00000000-0000-7978-8378-5b5c5e93f76d',
        'usr_00000000-0000-7609-aed5-db4b5c95e76c'
      )
    ).toBeNull();
    expect(
      getWorkspaceAccessRecoveryState(
        coreDb,
        'ws_00000000-0000-7490-845b-dcfa3ee49925',
        'usr_00000000-0000-7b43-8df8-fd24a5ccdbe8'
      )
    ).toBeNull();
  });

  it('creates fixed-expiry invitations and atomically revokes an earlier pending invitation', () => {
    const coreDb = openTestDb();
    insertUser(coreDb, 'usr_00000000-0000-7011-88df-c2b1e8466b6f', 'owner@example.com');
    insertUser(coreDb, 'usr_00000000-0000-7a9e-8345-2bce44a3dce0', 'Invitee@Example.com');
    insertUser(coreDb, 'usr_00000000-0000-7d56-82f8-ec994b63859b', 'member@example.com');
    insertUser(
      coreDb,
      'usr_00000000-0000-7e63-b85a-c188de8ee1c3',
      'disabled@example.com',
      'disabled'
    );
    insertWorkspace(coreDb, 'ws_00000000-0000-7978-8378-5b5c5e93f76d');
    insertMember(
      coreDb,
      'ws_00000000-0000-7978-8378-5b5c5e93f76d',
      'usr_00000000-0000-7d56-82f8-ec994b63859b'
    );
    const now = new Date('2026-07-19T12:00:00.000Z');

    const first = mutate(coreDb, () =>
      createWorkspaceInvitation({
        authorization: workspaceMembershipDecisionFixture(
          coreDb,
          'usr_00000000-0000-7011-88df-c2b1e8466b6f',
          'ws_00000000-0000-7978-8378-5b5c5e93f76d'
        ),
        coreDb,
        inviterUserId: 'usr_00000000-0000-7011-88df-c2b1e8466b6f',
        inviteeEmail: ' invitee@example.com ',
        now,

        workspaceId: 'ws_00000000-0000-7978-8378-5b5c5e93f76d',
      })
    );
    const second = mutate(coreDb, () =>
      createWorkspaceInvitation({
        authorization: workspaceMembershipDecisionFixture(
          coreDb,
          'usr_00000000-0000-7011-88df-c2b1e8466b6f',
          'ws_00000000-0000-7978-8378-5b5c5e93f76d'
        ),
        coreDb,
        inviterUserId: 'usr_00000000-0000-7011-88df-c2b1e8466b6f',
        inviteeEmail: 'INVITEE@example.com',
        now: new Date('2026-07-19T13:00:00.000Z'),

        workspaceId: 'ws_00000000-0000-7978-8378-5b5c5e93f76d',
      })
    );

    expect(first).toMatchObject({
      kind: 'created',
      invitation: {
        effectiveStatus: 'pending',
        expiresAt: '2026-07-26T12:00:00.000Z',
        inviteeUserId: 'usr_00000000-0000-7a9e-8345-2bce44a3dce0',
      },
    });
    expect(second).toMatchObject({ kind: 'created', invitation: { effectiveStatus: 'pending' } });
    expect(
      listWorkspaceInvitations(coreDb, 'ws_00000000-0000-7978-8378-5b5c5e93f76d', now)
    ).toMatchObject([{ effectiveStatus: 'pending' }, { effectiveStatus: 'revoked', revision: 2 }]);
    expect(
      listMyWorkspaceInvitations(coreDb, 'usr_00000000-0000-7a9e-8345-2bce44a3dce0', now)
    ).toHaveLength(2);
    expect(
      mutate(coreDb, () =>
        createWorkspaceInvitation({
          authorization: workspaceMembershipDecisionFixture(
            coreDb,
            'usr_00000000-0000-7011-88df-c2b1e8466b6f',
            'ws_00000000-0000-7978-8378-5b5c5e93f76d'
          ),
          coreDb,
          inviterUserId: 'usr_00000000-0000-7011-88df-c2b1e8466b6f',
          inviteeEmail: 'member@example.com',
          now,

          workspaceId: 'ws_00000000-0000-7978-8378-5b5c5e93f76d',
        })
      )
    ).toEqual({ kind: 'invitee_unavailable' });
    expect(
      mutate(coreDb, () =>
        createWorkspaceInvitation({
          authorization: workspaceMembershipDecisionFixture(
            coreDb,
            'usr_00000000-0000-7011-88df-c2b1e8466b6f',
            'ws_00000000-0000-7978-8378-5b5c5e93f76d'
          ),
          coreDb,
          inviterUserId: 'usr_00000000-0000-7011-88df-c2b1e8466b6f',
          inviteeEmail: 'disabled@example.com',
          now,

          workspaceId: 'ws_00000000-0000-7978-8378-5b5c5e93f76d',
        })
      )
    ).toEqual({ kind: 'invitee_unavailable' });
  });

  it('accepts once, reactivates a tombstone, and classifies terminal, expired, and stale invitations', () => {
    const coreDb = openTestDb();
    insertUser(coreDb, 'usr_00000000-0000-7011-88df-c2b1e8466b6f', 'owner@example.com');
    insertUser(coreDb, 'usr_00000000-0000-7a9e-8345-2bce44a3dce0', 'invitee@example.com');
    insertUser(coreDb, 'usr_00000000-0000-7a46-93a0-6f3fc1a9be33', 'stale@example.com');
    insertUser(coreDb, 'usr_00000000-0000-796f-8f66-052d57328c92', 'expired@example.com');
    insertWorkspace(coreDb, 'ws_00000000-0000-7978-8378-5b5c5e93f76d');
    insertMember(
      coreDb,
      'ws_00000000-0000-7978-8378-5b5c5e93f76d',
      'usr_00000000-0000-7a9e-8345-2bce44a3dce0',
      'removed'
    );
    const now = new Date('2026-07-19T12:00:00.000Z');
    const acceptedInvitation = mutate(coreDb, () =>
      createWorkspaceInvitation({
        authorization: workspaceMembershipDecisionFixture(
          coreDb,
          'usr_00000000-0000-7011-88df-c2b1e8466b6f',
          'ws_00000000-0000-7978-8378-5b5c5e93f76d'
        ),
        coreDb,
        inviterUserId: 'usr_00000000-0000-7011-88df-c2b1e8466b6f',
        inviteeEmail: 'invitee@example.com',
        now,

        workspaceId: 'ws_00000000-0000-7978-8378-5b5c5e93f76d',
      })
    );
    const staleInvitation = mutate(coreDb, () =>
      createWorkspaceInvitation({
        authorization: workspaceMembershipDecisionFixture(
          coreDb,
          'usr_00000000-0000-7011-88df-c2b1e8466b6f',
          'ws_00000000-0000-7978-8378-5b5c5e93f76d'
        ),
        coreDb,
        inviterUserId: 'usr_00000000-0000-7011-88df-c2b1e8466b6f',
        inviteeEmail: 'stale@example.com',
        now,

        workspaceId: 'ws_00000000-0000-7978-8378-5b5c5e93f76d',
      })
    );
    const expiredInvitation = mutate(coreDb, () =>
      createWorkspaceInvitation({
        authorization: workspaceMembershipDecisionFixture(
          coreDb,
          'usr_00000000-0000-7011-88df-c2b1e8466b6f',
          'ws_00000000-0000-7978-8378-5b5c5e93f76d'
        ),
        coreDb,
        inviterUserId: 'usr_00000000-0000-7011-88df-c2b1e8466b6f',
        inviteeEmail: 'expired@example.com',
        now,

        workspaceId: 'ws_00000000-0000-7978-8378-5b5c5e93f76d',
      })
    );
    if (
      acceptedInvitation.kind !== 'created' ||
      staleInvitation.kind !== 'created' ||
      expiredInvitation.kind !== 'created'
    ) {
      throw new Error('Expected invitation fixtures to be created.');
    }
    runPlacementMembershipSql(coreDb, 'ws_00000000-0000-7978-8378-5b5c5e93f76d', (db) => {
      db.prepare('UPDATE workspace_invitations SET revision = 2 WHERE invitation_id = ?').run(
        staleInvitation.invitation.invitationId
      );
    });

    const accepted = mutate(coreDb, () =>
      acceptWorkspaceInvitation({
        coreDb,
        expectedRevision: 1,
        invitationId: acceptedInvitation.invitation.invitationId,
        inviteeUserId: 'usr_00000000-0000-7a9e-8345-2bce44a3dce0',
        now,
      })
    );

    expect(accepted).toMatchObject({
      kind: 'accepted',
      invitation: { effectiveStatus: 'accepted', revision: 2 },
      member: { revision: 2, status: 'active' },
    });
    expect(
      mutate(coreDb, () =>
        acceptWorkspaceInvitation({
          coreDb,
          expectedRevision: 1,
          invitationId: acceptedInvitation.invitation.invitationId,
          inviteeUserId: 'usr_00000000-0000-7a9e-8345-2bce44a3dce0',
          now,
        })
      )
    ).toMatchObject({
      kind: 'invitation_not_pending',
      invitation: { effectiveStatus: 'accepted' },
    });
    expect(
      mutate(coreDb, () =>
        acceptWorkspaceInvitation({
          coreDb,
          expectedRevision: 1,
          invitationId: staleInvitation.invitation.invitationId,
          inviteeUserId: 'usr_00000000-0000-7a46-93a0-6f3fc1a9be33',
          now,
        })
      )
    ).toMatchObject({ kind: 'revision_conflict', invitation: { revision: 2 } });
    expect(
      mutate(coreDb, () =>
        acceptWorkspaceInvitation({
          coreDb,
          expectedRevision: 1,
          invitationId: expiredInvitation.invitation.invitationId,
          inviteeUserId: 'usr_00000000-0000-796f-8f66-052d57328c92',
          now: new Date('2026-07-27T12:00:00.000Z'),
        })
      )
    ).toMatchObject({ kind: 'invitation_not_pending', invitation: { effectiveStatus: 'expired' } });
  });

  it.each([
    {
      boundary: 'wrong invitee',
      callerUserId: 'usr_00000000-0000-73d4-904a-d4c4b905df7c',
      disableInvitee: false,
      deactivateWorkspace: false,
    },
    {
      boundary: 'disabled invitee',
      callerUserId: 'usr_00000000-0000-7a9e-8345-2bce44a3dce0',
      disableInvitee: true,
      deactivateWorkspace: false,
    },
    {
      boundary: 'inactive Workspace',
      callerUserId: 'usr_00000000-0000-7a9e-8345-2bce44a3dce0',
      disableInvitee: false,
      deactivateWorkspace: true,
    },
  ])(
    'denies invitation acceptance at the $boundary boundary without mutation',
    ({ callerUserId, deactivateWorkspace, disableInvitee }) => {
      const coreDb = openTestDb();
      insertUser(coreDb, 'usr_00000000-0000-7011-88df-c2b1e8466b6f', 'owner@example.com');
      insertUser(coreDb, 'usr_00000000-0000-7a9e-8345-2bce44a3dce0', 'invitee@example.com');
      insertUser(coreDb, 'usr_00000000-0000-73d4-904a-d4c4b905df7c', 'other@example.com');
      insertWorkspace(coreDb, 'ws_00000000-0000-7978-8378-5b5c5e93f76d');
      const now = new Date('2026-07-19T12:00:00.000Z');
      const created = mutate(coreDb, () =>
        createWorkspaceInvitation({
          authorization: workspaceMembershipDecisionFixture(
            coreDb,
            'usr_00000000-0000-7011-88df-c2b1e8466b6f',
            'ws_00000000-0000-7978-8378-5b5c5e93f76d'
          ),
          coreDb,
          inviterUserId: 'usr_00000000-0000-7011-88df-c2b1e8466b6f',
          inviteeEmail: 'invitee@example.com',
          now,

          workspaceId: 'ws_00000000-0000-7978-8378-5b5c5e93f76d',
        })
      );
      if (created.kind !== 'created') {
        throw new Error('Expected invitation fixture to be created.');
      }
      if (disableInvitee) {
        coreDb.sqlite
          .prepare("UPDATE users SET status = 'disabled', disabled_at = ? WHERE id = ?")
          .run(now.toISOString(), 'usr_00000000-0000-7a9e-8345-2bce44a3dce0');
      }
      if (deactivateWorkspace) {
        coreDb.sqlite
          .prepare("UPDATE workspace_registry SET status = 'deleting' WHERE workspace_id = ?")
          .run('ws_00000000-0000-7978-8378-5b5c5e93f76d');
      }

      expect(
        mutate(coreDb, () =>
          acceptWorkspaceInvitation({
            coreDb,
            expectedRevision: 1,
            invitationId: created.invitation.invitationId,
            inviteeUserId: callerUserId,
            now,
          })
        )
      ).toEqual({ kind: 'workspace_access_denied' });
      const sharedWorkspace = 'ws_00000000-0000-7978-8378-5b5c5e93f76d';
      const ownerUser = 'usr_00000000-0000-7011-88df-c2b1e8466b6f';
      expect(
        readOwnerInvitationRows(coreDb, sharedWorkspace)
          .filter((row) => row.invitation_id === created.invitation.invitationId)
          .map((row) => ({ revision: row.revision, status: row.status }))
      ).toEqual([{ revision: 1, status: 'pending' }]);
      expect(
        readOwnerMembershipRows(coreDb, sharedWorkspace)
          .filter((row) => row.user_id !== ownerUser)
          .map((row) => ({ user_id: row.user_id }))
      ).toEqual([]);
    }
  );

  it('declines and revokes only one pending invitation revision', () => {
    const coreDb = openTestDb();
    insertUser(coreDb, 'usr_00000000-0000-7011-88df-c2b1e8466b6f', 'owner@example.com');
    insertUser(coreDb, 'usr_00000000-0000-7036-b7d6-6d53799d5d56', 'first@example.com');
    insertUser(coreDb, 'usr_00000000-0000-750e-951f-bebbf278d045', 'second@example.com');
    insertWorkspace(coreDb, 'ws_00000000-0000-7978-8378-5b5c5e93f76d');
    const now = new Date('2026-07-19T12:00:00.000Z');
    const first = mutate(coreDb, () =>
      createWorkspaceInvitation({
        authorization: workspaceMembershipDecisionFixture(
          coreDb,
          'usr_00000000-0000-7011-88df-c2b1e8466b6f',
          'ws_00000000-0000-7978-8378-5b5c5e93f76d'
        ),
        coreDb,
        inviterUserId: 'usr_00000000-0000-7011-88df-c2b1e8466b6f',
        inviteeEmail: 'first@example.com',
        now,

        workspaceId: 'ws_00000000-0000-7978-8378-5b5c5e93f76d',
      })
    );
    const second = mutate(coreDb, () =>
      createWorkspaceInvitation({
        authorization: workspaceMembershipDecisionFixture(
          coreDb,
          'usr_00000000-0000-7011-88df-c2b1e8466b6f',
          'ws_00000000-0000-7978-8378-5b5c5e93f76d'
        ),
        coreDb,
        inviterUserId: 'usr_00000000-0000-7011-88df-c2b1e8466b6f',
        inviteeEmail: 'second@example.com',
        now,

        workspaceId: 'ws_00000000-0000-7978-8378-5b5c5e93f76d',
      })
    );
    if (first.kind !== 'created' || second.kind !== 'created') {
      throw new Error('Expected invitation fixtures to be created.');
    }

    expect(
      mutate(coreDb, () =>
        declineWorkspaceInvitation({
          coreDb,
          expectedRevision: 1,
          invitationId: first.invitation.invitationId,
          inviteeUserId: 'usr_00000000-0000-7036-b7d6-6d53799d5d56',
          now,
        })
      )
    ).toMatchObject({ kind: 'declined', invitation: { effectiveStatus: 'declined' } });
    expect(
      mutate(coreDb, () =>
        revokeWorkspaceInvitation({
          authorization: workspaceMembershipDecisionFixture(
            coreDb,
            'usr_00000000-0000-7011-88df-c2b1e8466b6f',
            'ws_00000000-0000-7978-8378-5b5c5e93f76d'
          ),
          coreDb,
          expectedRevision: 1,
          invitationId: second.invitation.invitationId,
          actorUserId: 'usr_00000000-0000-7011-88df-c2b1e8466b6f',
          now,
          workspaceId: 'ws_00000000-0000-7978-8378-5b5c5e93f76d',
        })
      )
    ).toMatchObject({ kind: 'revoked', invitation: { effectiveStatus: 'revoked' } });
    expect(
      mutate(coreDb, () =>
        revokeWorkspaceInvitation({
          authorization: workspaceMembershipDecisionFixture(
            coreDb,
            'usr_00000000-0000-7011-88df-c2b1e8466b6f',
            'ws_00000000-0000-7978-8378-5b5c5e93f76d'
          ),
          coreDb,
          expectedRevision: 1,
          invitationId: second.invitation.invitationId,
          actorUserId: 'usr_00000000-0000-7011-88df-c2b1e8466b6f',
          now,
          workspaceId: 'ws_00000000-0000-7978-8378-5b5c5e93f76d',
        })
      )
    ).toMatchObject({ kind: 'invitation_not_pending' });
  });

  it('removes and leaves equal memberships with owner and revision safeguards', () => {
    const coreDb = openTestDb();
    insertUser(coreDb, 'usr_00000000-0000-7011-88df-c2b1e8466b6f', 'owner@example.com');
    insertUser(coreDb, 'usr_00000000-0000-7609-aed5-db4b5c95e76c', 'editor@example.com');
    insertUser(coreDb, 'usr_00000000-0000-7b43-8df8-fd24a5ccdbe8', 'viewer@example.com');
    insertWorkspace(coreDb, 'ws_00000000-0000-7978-8378-5b5c5e93f76d');
    insertMember(
      coreDb,
      'ws_00000000-0000-7978-8378-5b5c5e93f76d',
      'usr_00000000-0000-7609-aed5-db4b5c95e76c'
    );
    insertMember(
      coreDb,
      'ws_00000000-0000-7978-8378-5b5c5e93f76d',
      'usr_00000000-0000-7b43-8df8-fd24a5ccdbe8'
    );
    const now = new Date('2026-07-19T12:00:00.000Z');

    expect(
      mutate(coreDb, () =>
        removeWorkspaceMember({
          authorization: workspaceMembershipDecisionFixture(
            coreDb,
            'usr_00000000-0000-7011-88df-c2b1e8466b6f',
            'ws_00000000-0000-7978-8378-5b5c5e93f76d'
          ),
          coreDb,
          expectedRevision: 1,
          memberUserId: 'usr_00000000-0000-7609-aed5-db4b5c95e76c',
          now,
          actorUserId: 'usr_00000000-0000-7011-88df-c2b1e8466b6f',
          workspaceId: 'ws_00000000-0000-7978-8378-5b5c5e93f76d',
        })
      )
    ).toMatchObject({ kind: 'removed', member: { status: 'removed' } });
    expect(
      mutate(coreDb, () =>
        removeWorkspaceMember({
          authorization: workspaceMembershipDecisionFixture(
            coreDb,
            'usr_00000000-0000-7011-88df-c2b1e8466b6f',
            'ws_00000000-0000-7978-8378-5b5c5e93f76d'
          ),
          coreDb,
          expectedRevision: 2,
          memberUserId: 'usr_00000000-0000-7609-aed5-db4b5c95e76c',
          now,
          actorUserId: 'usr_00000000-0000-7011-88df-c2b1e8466b6f',
          workspaceId: 'ws_00000000-0000-7978-8378-5b5c5e93f76d',
        })
      )
    ).toMatchObject({ kind: 'revision_conflict', member: { revision: 2, status: 'removed' } });
    expect(
      mutate(coreDb, () =>
        leaveWorkspace({
          coreDb,
          expectedRevision: 1,
          memberUserId: 'usr_00000000-0000-7b43-8df8-fd24a5ccdbe8',
          now,
          workspaceId: 'ws_00000000-0000-7978-8378-5b5c5e93f76d',
        })
      )
    ).toMatchObject({ kind: 'removed', member: { status: 'removed' } });
    expect(
      mutate(coreDb, () =>
        leaveWorkspace({
          coreDb,
          expectedRevision: 2,
          memberUserId: 'usr_00000000-0000-7b43-8df8-fd24a5ccdbe8',
          now,
          workspaceId: 'ws_00000000-0000-7978-8378-5b5c5e93f76d',
        })
      )
    ).toMatchObject({ kind: 'revision_conflict', member: { revision: 2, status: 'removed' } });
    expect(
      mutate(coreDb, () =>
        leaveWorkspace({
          coreDb,
          expectedRevision: 1,
          memberUserId: 'usr_00000000-0000-7011-88df-c2b1e8466b6f',
          now,
          workspaceId: 'ws_00000000-0000-7978-8378-5b5c5e93f76d',
        })
      )
    ).toEqual({ kind: 'owner_transfer_required' });
  });

  it('transfers ownership to an active member without changing either membership revision or removing the former owner', () => {
    const coreDb = openTestDb();
    insertUser(coreDb, 'usr_00000000-0000-7011-88df-c2b1e8466b6f', 'owner@example.com');
    insertUser(coreDb, 'usr_00000000-0000-7b43-8df8-fd24a5ccdbe8', 'viewer@example.com');
    insertWorkspace(coreDb, 'ws_00000000-0000-7978-8378-5b5c5e93f76d');
    const registryRevision = readPublishedWorkspaceRevision(
      coreDb,
      'ws_00000000-0000-7978-8378-5b5c5e93f76d'
    );
    insertMember(
      coreDb,
      'ws_00000000-0000-7978-8378-5b5c5e93f76d',
      'usr_00000000-0000-7b43-8df8-fd24a5ccdbe8'
    );
    const now = new Date('2026-07-19T12:00:00.000Z');

    expect(
      mutate(coreDb, () =>
        transferWorkspaceOwnership({
          authorization: workspaceMembershipDecisionFixture(
            coreDb,
            'usr_00000000-0000-7011-88df-c2b1e8466b6f',
            'ws_00000000-0000-7978-8378-5b5c5e93f76d'
          ),
          coreDb,
          actorUserId: 'usr_00000000-0000-7011-88df-c2b1e8466b6f',
          expectedRegistryRevision: 99,
          now,
          targetUserId: 'usr_00000000-0000-7241-80d8-0d46cb74b40d',
          workspaceId: 'ws_00000000-0000-7978-8378-5b5c5e93f76d',
        })
      )
    ).toEqual({ kind: 'workspace_access_denied' });
    expect(
      mutate(coreDb, () =>
        transferWorkspaceOwnership({
          authorization: workspaceMembershipDecisionFixture(
            coreDb,
            'usr_00000000-0000-7011-88df-c2b1e8466b6f',
            'ws_00000000-0000-7978-8378-5b5c5e93f76d'
          ),
          coreDb,
          actorUserId: 'usr_00000000-0000-7011-88df-c2b1e8466b6f',
          expectedRegistryRevision: registryRevision,
          now,
          targetUserId: 'usr_00000000-0000-7b43-8df8-fd24a5ccdbe8',
          workspaceId: 'ws_00000000-0000-7978-8378-5b5c5e93f76d',
        })
      )
    ).toEqual({
      kind: 'transferred',
      registry: {
        ownerUserId: 'usr_00000000-0000-7b43-8df8-fd24a5ccdbe8',
        registryRevision: registryRevision + 1,
        workspaceId: 'ws_00000000-0000-7978-8378-5b5c5e93f76d',
      },
    });
    expect(listWorkspaceMembers(coreDb, 'ws_00000000-0000-7978-8378-5b5c5e93f76d')).toMatchObject([
      {
        isOwner: false,
        revision: 1,
        status: 'active',
        userId: 'usr_00000000-0000-7011-88df-c2b1e8466b6f',
      },
      {
        isOwner: true,
        revision: 1,
        status: 'active',
        userId: 'usr_00000000-0000-7b43-8df8-fd24a5ccdbe8',
      },
    ]);
    expect(
      mutate(coreDb, () =>
        transferWorkspaceOwnership({
          authorization: workspaceMembershipDecisionFixture(
            coreDb,
            'usr_00000000-0000-7b43-8df8-fd24a5ccdbe8',
            'ws_00000000-0000-7978-8378-5b5c5e93f76d'
          ),
          coreDb,
          actorUserId: 'usr_00000000-0000-7b43-8df8-fd24a5ccdbe8',
          expectedRegistryRevision: registryRevision + 1,
          now,
          targetUserId: 'usr_00000000-0000-7b43-8df8-fd24a5ccdbe8',
          workspaceId: 'ws_00000000-0000-7978-8378-5b5c5e93f76d',
        })
      )
    ).toEqual({
      kind: 'unchanged',
      registry: {
        ownerUserId: 'usr_00000000-0000-7b43-8df8-fd24a5ccdbe8',
        registryRevision: registryRevision + 1,
        workspaceId: 'ws_00000000-0000-7978-8378-5b5c5e93f76d',
      },
    });
    expect(
      mutate(coreDb, () =>
        transferWorkspaceOwnership({
          authorization: workspaceMembershipDecisionFixture(
            coreDb,
            'usr_00000000-0000-7b43-8df8-fd24a5ccdbe8',
            'ws_00000000-0000-7978-8378-5b5c5e93f76d'
          ),
          coreDb,
          actorUserId: 'usr_00000000-0000-7b43-8df8-fd24a5ccdbe8',
          expectedRegistryRevision: registryRevision,
          now,
          targetUserId: 'usr_00000000-0000-7011-88df-c2b1e8466b6f',
          workspaceId: 'ws_00000000-0000-7978-8378-5b5c5e93f76d',
        })
      )
    ).toMatchObject({
      kind: 'revision_conflict',
      registry: { registryRevision: registryRevision + 1 },
    });
  });

  it('performs only the two bounded administrator recovery actions with registry CAS', () => {
    const coreDb = openTestDb();
    insertUser(coreDb, 'usr_00000000-0000-7011-88df-c2b1e8466b6f', 'owner@example.com');
    insertUser(coreDb, 'usr_00000000-0000-768a-8658-44c33d82c1f5', 'admin@example.com');
    insertWorkspace(coreDb, 'ws_00000000-0000-7b7f-bc69-8dfda4d7e144');
    const originalRevision = readPublishedWorkspaceRevision(
      coreDb,
      'ws_00000000-0000-7b7f-bc69-8dfda4d7e144'
    );
    insertWorkspace(coreDb, 'ws_00000000-0000-7b70-9226-5a63046ecd09');
    const otherRevision = readPublishedWorkspaceRevision(
      coreDb,
      'ws_00000000-0000-7b70-9226-5a63046ecd09'
    );
    insertMember(
      coreDb,
      'ws_00000000-0000-7b70-9226-5a63046ecd09',
      'usr_00000000-0000-768a-8658-44c33d82c1f5'
    );
    const now = new Date('2026-07-19T12:00:00.000Z');

    expect(
      mutate(coreDb, () =>
        recoverWorkspaceAccess({
          action: 'add-self-as-member',
          administratorUserId: 'usr_00000000-0000-768a-8658-44c33d82c1f5',
          coreDb,
          expectedRegistryRevision: originalRevision,
          now,
          workspaceId: 'ws_00000000-0000-7b7f-bc69-8dfda4d7e144',
        })
      )
    ).toEqual({
      kind: 'recovered',
      recovery: {
        administratorMembershipStatus: 'active',
        ownerUserId: 'usr_00000000-0000-7011-88df-c2b1e8466b6f',
        registryRevision: originalRevision + 1,
        workspaceId: 'ws_00000000-0000-7b7f-bc69-8dfda4d7e144',
      },
    });
    expect(
      mutate(coreDb, () =>
        recoverWorkspaceAccess({
          action: 'add-self-as-member',
          administratorUserId: 'usr_00000000-0000-768a-8658-44c33d82c1f5',
          coreDb,
          expectedRegistryRevision: originalRevision + 1,
          now,
          workspaceId: 'ws_00000000-0000-7b7f-bc69-8dfda4d7e144',
        })
      )
    ).toEqual({
      kind: 'unchanged',
      recovery: {
        administratorMembershipStatus: 'active',
        ownerUserId: 'usr_00000000-0000-7011-88df-c2b1e8466b6f',
        registryRevision: originalRevision + 1,
        workspaceId: 'ws_00000000-0000-7b7f-bc69-8dfda4d7e144',
      },
    });
    expect(
      mutate(coreDb, () =>
        recoverWorkspaceAccess({
          action: 'add-self-as-member',
          administratorUserId: 'usr_00000000-0000-768a-8658-44c33d82c1f5',
          coreDb,
          expectedRegistryRevision: originalRevision,
          now,
          workspaceId: 'ws_00000000-0000-7b7f-bc69-8dfda4d7e144',
        })
      )
    ).toMatchObject({
      kind: 'revision_conflict',
      recovery: { registryRevision: originalRevision + 1 },
    });
    expect(
      mutate(coreDb, () =>
        recoverWorkspaceAccess({
          action: 'transfer-ownership-to-self',
          administratorUserId: 'usr_00000000-0000-768a-8658-44c33d82c1f5',
          coreDb,
          expectedRegistryRevision: otherRevision,
          now,
          workspaceId: 'ws_00000000-0000-7b70-9226-5a63046ecd09',
        })
      )
    ).toEqual({
      kind: 'recovered',
      recovery: {
        administratorMembershipStatus: 'active',
        ownerUserId: 'usr_00000000-0000-768a-8658-44c33d82c1f5',
        registryRevision: otherRevision + 1,
        workspaceId: 'ws_00000000-0000-7b70-9226-5a63046ecd09',
      },
    });
    expect(
      mutate(coreDb, () =>
        recoverWorkspaceAccess({
          action: 'transfer-ownership-to-self',
          administratorUserId: 'usr_00000000-0000-768a-8658-44c33d82c1f5',
          coreDb,
          expectedRegistryRevision: otherRevision + 1,
          now,
          workspaceId: 'ws_00000000-0000-7b70-9226-5a63046ecd09',
        })
      )
    ).toMatchObject({ kind: 'unchanged', recovery: { registryRevision: otherRevision + 1 } });
  });

  it('revokes a pending invitation before recovery reactivates its administrator membership', () => {
    const coreDb = openTestDb();
    insertUser(coreDb, 'usr_00000000-0000-7011-88df-c2b1e8466b6f', 'owner@example.com');
    insertUser(coreDb, 'usr_00000000-0000-768a-8658-44c33d82c1f5', 'admin@example.com');
    insertWorkspace(coreDb, 'ws_00000000-0000-7978-8378-5b5c5e93f76d');
    const registryRevision = readPublishedWorkspaceRevision(
      coreDb,
      'ws_00000000-0000-7978-8378-5b5c5e93f76d'
    );
    insertMember(
      coreDb,
      'ws_00000000-0000-7978-8378-5b5c5e93f76d',
      'usr_00000000-0000-768a-8658-44c33d82c1f5',
      'removed'
    );
    const now = new Date('2026-07-19T12:00:00.000Z');
    const created = mutate(coreDb, () =>
      createWorkspaceInvitation({
        authorization: workspaceMembershipDecisionFixture(
          coreDb,
          'usr_00000000-0000-7011-88df-c2b1e8466b6f',
          'ws_00000000-0000-7978-8378-5b5c5e93f76d'
        ),
        coreDb,
        inviterUserId: 'usr_00000000-0000-7011-88df-c2b1e8466b6f',
        inviteeEmail: 'admin@example.com',
        now,

        workspaceId: 'ws_00000000-0000-7978-8378-5b5c5e93f76d',
      })
    );
    if (created.kind !== 'created') {
      throw new Error('Expected invitation fixture to be created.');
    }

    expect(
      mutate(coreDb, () =>
        recoverWorkspaceAccess({
          action: 'add-self-as-member',
          administratorUserId: 'usr_00000000-0000-768a-8658-44c33d82c1f5',
          coreDb,
          expectedRegistryRevision: registryRevision,
          now,
          workspaceId: 'ws_00000000-0000-7978-8378-5b5c5e93f76d',
        })
      )
    ).toMatchObject({ kind: 'recovered', recovery: { administratorMembershipStatus: 'active' } });
    expect(
      mutate(coreDb, () =>
        acceptWorkspaceInvitation({
          coreDb,
          expectedRevision: 1,
          invitationId: created.invitation.invitationId,
          inviteeUserId: 'usr_00000000-0000-768a-8658-44c33d82c1f5',
          now,
        })
      )
    ).toMatchObject({
      kind: 'invitation_not_pending',
      invitation: { effectiveStatus: 'revoked', revision: 2 },
    });
    expect(
      getWorkspaceMember(
        coreDb,
        'ws_00000000-0000-7978-8378-5b5c5e93f76d',
        'usr_00000000-0000-768a-8658-44c33d82c1f5'
      )
    ).toMatchObject({
      invitationId: null,
      revision: 2,
      status: 'active',
    });
  });

  it('S4P W8 — arbitrates registration, restored member remap and owner transfer on exact Workspace revision while keeping sibling Workspace untouched', async () => {
    const { recordWorkspaceOwnerMembership } = await import(
      './test-support/workspace-membership.js'
    );
    const coreDb = openTestDb();
    const ownerA = 'usr_00000000-0000-7011-88df-c2b1e8466b6f';
    const memberA = 'usr_00000000-0000-7b43-8df8-fd24a5ccdbe8';
    const adminUser = 'usr_00000000-0000-768a-8658-44c33d82c1f5';
    const wsA = 'ws_00000000-0000-7978-8378-5b5c5e93f76d';
    const wsB = 'ws_00000000-0000-7b70-9226-5a63046ecd09';
    insertUser(coreDb, ownerA, 'owner-a@example.com');
    insertUser(coreDb, memberA, 'member-a@example.com');
    insertUser(coreDb, adminUser, 'admin@example.com');
    recordWorkspaceOwnerMembership({ coreDb, workspaceId: wsA, ownerUserId: ownerA });
    recordWorkspaceOwnerMembership({ coreDb, workspaceId: wsB, ownerUserId: ownerA });
    insertMember(coreDb, wsA, memberA, 'active');

    const snapshotWs = (workspaceId: string) => ({
      registry: coreDb.sqlite
        .prepare(
          'SELECT workspace_id, owner_user_id, revision, status FROM workspace_registry WHERE workspace_id = ?'
        )
        .get(workspaceId),
      members: readOwnerMembershipRows(coreDb, workspaceId).map((row) => ({
        user_id: row.user_id,
        status: row.status,
        revision: row.revision,
      })),
    });
    const siblingBefore = snapshotWs(wsB);
    const now = new Date('2026-10-20T00:00:00.000Z');
    const initialRevision = (snapshotWs(wsA).registry as { revision: number }).revision;

    // Duplicate registration of wsA must not reset owner or clobber membership.
    recordWorkspaceOwnerMembership({ coreDb, workspaceId: wsA, ownerUserId: ownerA });
    expect(snapshotWs(wsA).registry).toMatchObject({
      owner_user_id: ownerA,
      revision: initialRevision,
    });

    // Owner transfer advances wsA revision by 1.
    const transferred = mutate(coreDb, () =>
      transferWorkspaceOwnership({
        authorization: workspaceMembershipDecisionFixture(coreDb, ownerA, wsA),
        coreDb,
        actorUserId: ownerA,
        expectedRegistryRevision: initialRevision,
        now,
        targetUserId: memberA,
        workspaceId: wsA,
      })
    );
    expect(transferred).toEqual({
      kind: 'transferred',
      registry: {
        ownerUserId: memberA,
        registryRevision: initialRevision + 1,
        workspaceId: wsA,
      },
    });

    // Racing stale restored/recovery remap against the prior revision refuses with revision_conflict without mutating wsA.
    const wsAAfterTransfer = snapshotWs(wsA);
    const staleRemap = mutate(coreDb, () =>
      recoverWorkspaceAccess({
        action: 'transfer-ownership-to-self',
        administratorUserId: adminUser,
        coreDb,
        expectedRegistryRevision: initialRevision,
        now,
        workspaceId: wsA,
      })
    );
    expect(staleRemap).toMatchObject({
      kind: 'revision_conflict',
      recovery: { registryRevision: initialRevision + 1 },
    });
    expect(snapshotWs(wsA)).toEqual(wsAAfterTransfer);
    expect(snapshotWs(wsB)).toEqual(siblingBefore);
  });
});
