import Database from 'better-sqlite3';
import { afterEach, expect, it } from 'vitest';
import {
  membershipCopy,
  RestoreAuthorityBlockedError,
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
     VALUES (?, 'ws', ?, 'owner', ?, ?, ?, ?, NULL, ?, ?, ?, ?)`
  );
  for (const [id, status, revision] of invitations)
    invitation.run(
      id,
      `for-${id}`,
      status === 'pending' ? `sha256:code-${id}` : null,
      status,
      AT,
      status === 'accepted' ? AT : null,
      status === 'revoked' ? AT : null,
      revision,
      AT,
      AT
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

function restore(
  backup: People,
  now: People | null,
  ownerUserId = 'owner',
  unreadableFamilies: readonly string[] = []
) {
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
    targetGeneration: '1', // First standalone in-memory generation.
    ownerUserId,
    now: '2026-12-22T00:00:00.000Z',
    restoredBy: { userId: 'administrator', requestId: 'request' },
    interruptedTurnIds: [],
  });
}

it('restores captured memberships to the capture point and revokes pending invitation proofs without reviving bearers (P0, A-IDN-22, A-POL-35)', () => {
  const backup = people(
    [
      ['owner', 'active', 1],
      ['member-at-capture', 'active', 1],
      ['removed-at-capture', 'removed', 4],
    ],
    [
      ['open-at-capture', 'pending', 1],
      ['used-long-ago', 'accepted', 2],
    ]
  );
  const now = people(
    [
      ['owner', 'active', 1],
      ['member-at-capture', 'removed', 2],
      ['joined-since', 'active', 1],
    ],
    [
      ['sent-since', 'pending', 1],
      ['used-long-ago', 'accepted', 2],
    ]
  );
  const stay = (db: People, userId: string) =>
    db.sqlite
      .prepare('SELECT membership_id FROM workspace_members WHERE user_id = ?')
      .pluck()
      .get(userId) as string;
  const backupOwnerMembershipId = stay(backup, 'owner');
  const earlierMemberId = stay(backup, 'member-at-capture');
  const setStay = now.sqlite.prepare(
    'UPDATE workspace_members SET membership_id = ? WHERE user_id = ?'
  );
  setStay.run(backupOwnerMembershipId, 'owner');
  setStay.run(earlierMemberId, 'member-at-capture');
  expect(stay(now, 'owner')).toBe(backupOwnerMembershipId);
  expect(stay(now, 'member-at-capture')).toBe(earlierMemberId);

  restore(backup, now);

  expect(backup.members()).toEqual([
    { id: 'member-at-capture', status: 'active', revision: 1 },
    { id: 'owner', status: 'active', revision: 1 },
    { id: 'removed-at-capture', status: 'removed', revision: 4 },
  ]);
  expect(stay(backup, 'owner')).toBe(backupOwnerMembershipId);
  expect(stay(backup, 'member-at-capture')).toMatch(/\S/);
  expect(stay(backup, 'member-at-capture')).not.toBe(earlierMemberId);
  expect(backup.invitations()).toEqual([
    { id: 'open-at-capture', status: 'revoked', revision: 2 },
    { id: 'used-long-ago', status: 'accepted', revision: 2 },
  ]);
  expect(
    backup.sqlite
      .prepare(
        "SELECT code_digest FROM workspace_invitations WHERE invitation_id = 'open-at-capture'"
      )
      .pluck()
      .get()
  ).toBeNull();
});

it.each(['workspace', 'deployment'] as const)(
  'restores captured rights and revisions with the required membership identities on %s restore (A-IDN-22, A-POL-35, A-FLT-98)',
  (scope) => {
    const identities = (db: People) =>
      db.sqlite
        .prepare(
          'SELECT user_id, membership_id, revision, status, joined_at FROM workspace_members ORDER BY user_id'
        )
        .all() as {
        user_id: string;
        membership_id: string;
        revision: number;
        status: string;
        joined_at: string;
      }[];
    for (const readable of [true, false]) {
      const captured = people(
        [
          ['owner', 'active', 3],
          ['member', 'active', 5],
        ],
        []
      );
      const later = people(
        [
          ['owner', 'active', 7],
          ['member', 'active', 9],
        ],
        []
      );
      const before = identities(captured);
      const current = identities(later);
      expect(new Set([...before, ...current].map((row) => row.membership_id)).size).toBe(4);
      if (scope === 'workspace') {
        restore(captured, later, 'owner', readable ? [] : ['members and invitations']);
      } else {
        const snapshot = readable ? readWorkspaceMembershipForRestoreInTx(later.tx, 'ws') : null;
        controlStoreFor(captured.sqlite).write((tx) => {
          reconcileWorkspaceMembershipOnRestoreInTx(tx, {
            workspaceId: 'ws',
            ownerUserId: 'owner',
            capturedUsers: new Map([
              ['owner', 'active'],
              ['member', 'active'],
            ]),
            capturedServerPolicy: { schemaVersion: 1, statements: [] },
            capturedWorkspacePolicy: { schemaVersion: 1, statements: [] },
            now: new Date(AT),
          });
        });
        if (snapshot)
          expect(readWorkspaceMembershipForRestoreInTx(later.tx, 'ws')).toEqual(snapshot);
      }
      const restored = identities(captured);
      if (scope === 'deployment') {
        expect(restored).toEqual(before);
      } else {
        expect(restored).toEqual(
          before.map((row) => ({ ...row, membership_id: expect.stringMatching(/\S/) }))
        );
        expect(
          new Set([...before, ...current, ...restored].map((row) => row.membership_id)).size
        ).toBe(6);
      }
      expect(identities(later)).toEqual(current);
    }
  }
);

it('blocks Workspace restore when the current registry owner was removed or absent at capture without fabricating membership (A-IDN-22)', () => {
  const backupRemovedOwner = people(
    [
      ['owner', 'removed', 3],
      ['member', 'active', 1],
    ],
    [['open', 'pending', 1]]
  );
  expect(() => restore(backupRemovedOwner, null, 'owner')).toThrow(RestoreAuthorityBlockedError);
  expect(backupRemovedOwner.members()).toEqual([
    { id: 'member', status: 'active', revision: 1 },
    { id: 'owner', status: 'removed', revision: 3 },
  ]);

  const backupAbsentOwner = people([['member', 'active', 1]], []);
  expect(() => restore(backupAbsentOwner, null, 'transferred-owner')).toThrow(
    RestoreAuthorityBlockedError
  );
});

it('succeeds when live memberships are unreadable as long as the current registry owner was active at capture', () => {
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
  // The rows happen to match, but an unreadable family cannot prove continuity.
  const stays = (db: People) =>
    db.tx.all<{ user_id: string; membership_id: string }>(
      'SELECT user_id, membership_id FROM workspace_members ORDER BY user_id'
    );
  const captured = stays(backup);
  for (const row of captured)
    now.sqlite
      .prepare('UPDATE workspace_members SET membership_id = ? WHERE user_id = ?')
      .run(row.membership_id, row.user_id);
  expect(stays(now)).toEqual(captured);
  restore(backup, now, 'owner', ['members and invitations']);
  expect(new Set([...captured, ...stays(backup)].map((row) => row.membership_id)).size).toBe(4);
  expect(stays(now)).toEqual(captured);

  expect(backup.members()).toEqual([
    { id: 'member', status: 'active', revision: 1 },
    { id: 'owner', status: 'active', revision: 1 },
  ]);
  expect(backup.invitations()).toEqual([{ id: 'open', status: 'revoked', revision: 2 }]);
});

it('whole-deployment restore returns captured memberships without intersecting replaced rows, revokes pending invitations, and blocks absent owners', () => {
  const backup = people(
    [
      ['owner', 'active', 2],
      ['member-at-capture', 'active', 1],
    ],
    [['pending-inv', 'pending', 1]]
  );
  const live = people(
    [
      ['owner', 'active', 3],
      ['member-at-capture', 'removed', 4],
    ],
    []
  );
  const memberIdOf = (db: People, userId: string) =>
    db.sqlite
      .prepare('SELECT membership_id FROM workspace_members WHERE user_id = ?')
      .pluck()
      .get(userId) as string;

  const capturedMemberId = memberIdOf(backup, 'member-at-capture');
  const snapshot = readWorkspaceMembershipForRestoreInTx(live.tx, 'ws');
  const store = controlStoreFor(backup.sqlite);
  store.write((tx) => {
    reconcileWorkspaceMembershipOnRestoreInTx(tx, {
      workspaceId: 'ws',
      ownerUserId: 'owner',
      capturedUsers: new Map([
        ['owner', 'active'],
        ['member-at-capture', 'active'],
        ['for-pending-inv', 'active'],
      ]),
      capturedServerPolicy: { schemaVersion: 1, statements: [] },
      capturedWorkspacePolicy: { schemaVersion: 1, statements: [] },
      now: new Date('2026-12-26T18:00:00.000Z'),
    });
  });
  expect(readWorkspaceMembershipForRestoreInTx(live.tx, 'ws')).toEqual(snapshot);
  // Captured active member survives without later-state intersection and keeps its captured membership_id.
  expect(memberIdOf(backup, 'member-at-capture')).toBe(capturedMemberId);
  expect(backup.members()).toEqual([
    { id: 'member-at-capture', status: 'active', revision: 1 },
    { id: 'owner', status: 'active', revision: 2 },
  ]);
  expect(backup.invitations()).toEqual([{ id: 'pending-inv', status: 'revoked', revision: 2 }]);

  const backupRemovedOwner = people([['owner', 'removed', 2]], []);
  expect(() =>
    controlStoreFor(backupRemovedOwner.sqlite).write((tx) => {
      reconcileWorkspaceMembershipOnRestoreInTx(tx, {
        workspaceId: 'ws',
        ownerUserId: 'owner',
        capturedUsers: new Map([['owner', 'active']]),
        capturedServerPolicy: { schemaVersion: 1, statements: [] },
        capturedWorkspacePolicy: { schemaVersion: 1, statements: [] },
        now: new Date('2026-12-26T18:00:00.000Z'),
      });
    })
  ).toThrow(RestoreAuthorityBlockedError);

  // Later deletion cannot strip captured memberships or revive invitation proofs.
  const deletedWs = people(
    [
      ['owner', 'active', 1],
      ['other', 'active', 1],
    ],
    [['inv-del', 'pending', 1]]
  );
  const otherId = memberIdOf(deletedWs, 'other');
  const ownerId = memberIdOf(deletedWs, 'owner');
  const restored = controlStoreFor(deletedWs.sqlite).write((tx) => {
    return reconcileWorkspaceMembershipOnRestoreInTx(tx, {
      workspaceId: 'ws',
      ownerUserId: 'owner',
      capturedUsers: new Map([
        ['owner', 'active'],
        ['other', 'active'],
        ['for-inv-del', 'active'],
      ]),
      capturedServerPolicy: { schemaVersion: 1, statements: [] },
      capturedWorkspacePolicy: { schemaVersion: 1, statements: [] },
      now: new Date('2026-12-26T18:00:00.000Z'),
    });
  });
  expect(restored).toEqual({ removedWorkspaceMembers: 0, revokedWorkspaceInvitations: 1 });
  expect(memberIdOf(deletedWs, 'other')).toBe(otherId);
  expect(memberIdOf(deletedWs, 'owner')).toBe(ownerId);
  expect(deletedWs.members()).toEqual([
    { id: 'other', status: 'active', revision: 1 },
    { id: 'owner', status: 'active', revision: 1 },
  ]);
  expect(deletedWs.invitations()).toEqual([{ id: 'inv-del', status: 'revoked', revision: 2 }]);
  expect(
    deletedWs.sqlite
      .prepare("SELECT code_digest FROM workspace_invitations WHERE invitation_id = 'inv-del'")
      .pluck()
      .get()
  ).toBeNull();
});
