import Database from 'better-sqlite3';
import { afterEach, expect, it } from 'vitest';
import {
  membershipCopy,
  readWorkspaceMembershipForRestoreInTx,
  reconcileWorkspaceMembershipOnRestoreInTx,
} from '../auth/membership-copy.js';
import { controlStoreFor } from './control-store.js';
import { applyNativeScopeMigrations } from './migrate.js';
import { restoreWorkspaceRecords } from './workspace-copy.js';

const open: Database.Database[] = [];
afterEach(() => {
  for (const database of open.splice(0)) database.close();
});

const AT = '2026-12-01T00:00:00.000Z';

/** A Workspace database with members and invitations: each is a name, a status and a revision. */
function people(
  members: ReadonlyArray<readonly [string, 'active' | 'removed', number]>,
  invitations: ReadonlyArray<readonly [string, 'pending' | 'accepted' | 'revoked', number]>
) {
  const sqlite = new Database(':memory:');
  open.push(sqlite);
  applyNativeScopeMigrations(sqlite, 'workspace');
  sqlite.pragma('foreign_keys = OFF');
  const member = sqlite.prepare(
    `INSERT INTO workspace_members (workspace_id, user_id, status, invitation_id, joined_at,
       removed_at, revision, created_at, updated_at) VALUES ('ws', ?, ?, NULL, ?, ?, ?, ?, ?)`
  );
  for (const [id, status, revision] of members)
    member.run(id, status, AT, status === 'removed' ? AT : null, revision, AT, AT);
  const invitation = sqlite.prepare(
    `INSERT INTO workspace_invitations (invitation_id, workspace_id, invitee_user_id,
       inviter_user_id, code_digest, status, expires_at, accepted_at, declined_at, revoked_at,
       revision, created_at, updated_at)
     VALUES (?, 'ws', ?, 'owner', NULL, ?, ?, ?, NULL, ?, ?, ?, ?)`
  );
  for (const [id, status, revision] of invitations)
    invitation.run(
      ...[id, `for-${id}`, status, AT, status === 'accepted' ? AT : null],
      ...[status === 'revoked' ? AT : null, revision, AT, AT]
    );
  const list = (table: string, id: string) =>
    sqlite.prepare(`SELECT ${id} AS id, status, revision FROM ${table} ORDER BY ${id}`).all();
  return {
    sqlite,
    tx: {
      get: <T>(sql: string, ...params: unknown[]) => sqlite.prepare(sql).get(...params) as T,
      all: <T>(sql: string, ...params: unknown[]) => sqlite.prepare(sql).all(...params) as T[],
    },
    members: () => list('workspace_members', 'user_id'),
    invitations: () => list('workspace_invitations', 'invitation_id'),
  };
}

type People = ReturnType<typeof people>;

function restore(backup: People, now: People | null, unreadableFamilies: readonly string[] = []) {
  const store = controlStoreFor(backup.sqlite);
  const unreadable = new Set(unreadableFamilies);
  restoreWorkspaceRecords(membershipCopy, (change) => store.write(change), {
    workspaceId: 'ws',
    root: '/nowhere',
    files: new Set(),
    replaced: now
      ? {
          tx: now.tx,
          root: '/nowhere-live',
          isReadable: (familyName) => !unreadable.has(familyName),
        }
      : null,
    liveRoot: '/nowhere-live',
    channelsBlocked: false,
    ownerUserId: 'owner',
    now: '2026-12-22T00:00:00.000Z',
    restoredBy: { userId: 'administrator', requestId: 'request' },
    interruptedTurnIds: [],
  });
}

it('keeps the people and invitations that the Workspace has now, whatever the backup says', () => {
  // A-POL-26, A-POL-35
  const backup = people(
    [
      ['owner', 'active', 1],
      ['removed-since', 'active', 1],
      ['unknown-now', 'active', 4],
    ],
    [
      ['revoked-since', 'pending', 1],
      ['unknown-now', 'pending', 1],
      ['used-long-ago', 'accepted', 2],
    ]
  );
  const now = people(
    [
      ['owner', 'active', 1],
      ['removed-since', 'removed', 2],
      ['joined-since', 'active', 1],
    ],
    [
      ['revoked-since', 'revoked', 2],
      ['sent-since', 'pending', 1],
      ['used-long-ago', 'accepted', 2],
    ]
  );
  restore(backup, now);

  expect(backup.members()).toEqual([
    { id: 'joined-since', status: 'active', revision: 1 },
    { id: 'owner', status: 'active', revision: 1 },
    { id: 'removed-since', status: 'removed', revision: 2 },
    { id: 'unknown-now', status: 'removed', revision: 5 },
  ]);
  expect(backup.invitations()).toEqual([
    { id: 'revoked-since', status: 'revoked', revision: 2 },
    { id: 'sent-since', status: 'pending', revision: 1 },
    { id: 'unknown-now', status: 'revoked', revision: 2 },
    { id: 'used-long-ago', status: 'accepted', revision: 2 },
  ]);
});

it('gives access only to the owner when nobody can read who belongs to the Workspace now', () => {
  // A-POL-26, A-POL-35
  const backup = people(
    [
      ['owner', 'removed', 3],
      ['member', 'active', 1],
      ['removed', 'removed', 2],
    ],
    [
      ['open', 'pending', 1],
      ['used', 'accepted', 2],
    ]
  );
  restore(backup, null);

  expect(backup.members()).toEqual([
    { id: 'member', status: 'removed', revision: 2 },
    { id: 'owner', status: 'active', revision: 4 },
    { id: 'removed', status: 'removed', revision: 2 },
  ]);
  expect(backup.invitations()).toEqual([
    { id: 'open', status: 'revoked', revision: 2 },
    { id: 'used', status: 'accepted', revision: 2 },
  ]);
});

it('gives access only to the owner when the live database opens but members are unreadable', () => {
  // A-POL-26, A-POL-35
  const backup = people(
    [
      ['owner', 'active', 1],
      ['member', 'active', 1],
    ],
    [['open', 'pending', 1]]
  );
  const now = people(
    [
      ['owner', 'active', 1],
      ['member', 'active', 1],
    ],
    [['open', 'pending', 1]]
  );
  restore(backup, now, ['members and invitations']);

  expect(backup.members()).toEqual([
    { id: 'member', status: 'removed', revision: 2 },
    { id: 'owner', status: 'active', revision: 2 },
  ]);
  expect(backup.invitations()).toEqual([{ id: 'open', status: 'revoked', revision: 2 }]);
});

it('carries the current membership and starts a new one even for an active owner when membership is lost', () => {
  const backup = people([['owner', 'active', 1]], []);
  const live = people([['owner', 'active', 1]], []);
  const id = (db: People) =>
    db.sqlite.prepare('SELECT membership_id FROM workspace_members').pluck().get();
  expect(id(backup)).not.toEqual(id(live));
  restore(backup, live);
  expect(id(backup)).toEqual(id(live));
  restore(backup, live, ['members and invitations']);
  expect(id(backup)).not.toEqual(id(live));
});

it('whole-deployment restore carries the present membership_id for members active on both sides and rotates on removed owner return', () => {
  const backup = people(
    [
      ['owner', 'removed', 2],
      ['member', 'active', 1],
    ],
    []
  );
  const live = people(
    [
      ['owner', 'active', 3],
      ['member', 'active', 4],
    ],
    []
  );
  const memberIdOf = (db: People, userId: string) =>
    db.sqlite
      .prepare('SELECT membership_id FROM workspace_members WHERE user_id = ?')
      .pluck()
      .get(userId) as string;

  const liveMemberId = memberIdOf(live, 'member');
  const liveOwnerId = memberIdOf(live, 'owner');
  expect(memberIdOf(backup, 'member')).not.toBe(liveMemberId);
  expect(memberIdOf(backup, 'owner')).not.toBe(liveOwnerId);

  const snapshot = readWorkspaceMembershipForRestoreInTx(live.tx, 'ws');
  const store = controlStoreFor(backup.sqlite);
  store.write((tx) => {
    reconcileWorkspaceMembershipOnRestoreInTx(tx, {
      mode: 'compare',
      workspaceId: 'ws',
      replaced: snapshot,
      presentOwnerUserId: 'owner',
      activeUserIds: new Set(['owner', 'member']),
      now: new Date('2026-12-26T18:00:00.000Z'),
    });
  });

  expect(memberIdOf(backup, 'member')).toBe(liveMemberId);
  expect(memberIdOf(backup, 'owner')).toBe(liveOwnerId);
  expect(backup.members()).toEqual([
    { id: 'member', status: 'active', revision: 5 },
    { id: 'owner', status: 'active', revision: 3 },
  ]);

  const backupRemovedOwner = people([['owner', 'removed', 2]], []);
  const oldOwnerId = memberIdOf(backupRemovedOwner, 'owner');
  controlStoreFor(backupRemovedOwner.sqlite).write((tx) => {
    reconcileWorkspaceMembershipOnRestoreInTx(tx, {
      mode: 'deleted',
      workspaceId: 'ws',
      presentOwnerUserId: 'owner',
      activeUserIds: new Set(['owner']),
      now: new Date('2026-12-26T18:00:00.000Z'),
    });
  });
  expect(memberIdOf(backupRemovedOwner, 'owner')).not.toBe(oldOwnerId);
});
