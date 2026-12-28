import { allocateEntityId, type PolicyDocumentV1 } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { isCanonicalUserActiveInTx } from '../auth/canonical-user-records.js';
import type { Actor } from '../auth/identity.js';
import {
  enforceWorkspaceRestoreAuthorityInTx,
  isCurrentWorkspaceRestoreAdministratorInTx,
  mapWorkspaceRestoreAuthorityToEvidence,
  membershipCopy,
  projectWholeDeploymentRestoreAuthority,
  projectWorkspaceRestoreAuthority,
  RestoreAuthorityBlockedError,
  readWorkspaceMembershipForRestoreInTx,
  reconcileWorkspaceMembershipOnRestoreInTx,
} from '../auth/membership-copy.js';
import { controlStoreFor } from './control-store.js';
import { applyNativeScopeMigrations } from './migrate.js';
import { restoreWorkspaceRecords } from './workspace-copy.js';

const open: Database.Database[] = [];
afterEach(() => {
  for (const db of open.splice(0)) db.close();
});

const AT = '2026-12-01T00:00:00.000Z';
const NOW = '2026-12-27T12:00:00.000Z';
const emptyServerPolicy: PolicyDocumentV1 = { schemaVersion: 1, statements: [] };
const wsId = allocateEntityId('ws');
const ownerA = allocateEntityId('usr');
const ownerB = allocateEntityId('usr');
const memberC = allocateEntityId('usr');
const absentOwner = allocateEntityId('usr');
const disabledUser = allocateEntityId('usr');
const missingUser = allocateEntityId('usr');
const threadManaged = allocateEntityId('th');
const threadMissing = allocateEntityId('th');

function createWorkspaceDb(
  members: ReadonlyArray<readonly [string, 'active' | 'removed', number]>,
  invitations: ReadonlyArray<
    readonly [string, string, string | null, 'pending' | 'accepted' | 'revoked', string | null]
  > = []
) {
  const sqlite = new Database(':memory:');
  open.push(sqlite);
  applyNativeScopeMigrations(sqlite, 'workspace');
  sqlite.pragma('foreign_keys = OFF');
  const insertMember = sqlite.prepare(
    `INSERT INTO workspace_members (workspace_id, user_id, status, invitation_id, joined_at,
       removed_at, revision, created_at, updated_at) VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?)`
  );
  for (const [userId, status, revision] of members) {
    insertMember.run(wsId, userId, status, AT, status === 'removed' ? AT : null, revision, AT, AT);
  }
  const insertInv = sqlite.prepare(
    `INSERT INTO workspace_invitations (invitation_id, workspace_id, invitee_user_id,
       inviter_user_id, code_digest, status, expires_at, accepted_at, declined_at, revoked_at,
       revision, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, 1, ?, ?)`
  );
  for (const [id, inviter, invitee, status, codeDigest] of invitations) {
    insertInv.run(
      id,
      wsId,
      invitee,
      inviter,
      codeDigest,
      status,
      '2027-01-01T00:00:00.000Z',
      status === 'accepted' ? AT : null,
      status === 'revoked' ? AT : null,
      AT,
      AT
    );
  }
  const tx = {
    get: <T>(sql: string, ...params: unknown[]) => sqlite.prepare(sql).get(...params) as T,
    all: <T>(sql: string, ...params: unknown[]) => sqlite.prepare(sql).all(...params) as T[],
  };
  return { sqlite, tx, store: controlStoreFor(sqlite) };
}

it('requires the original restore credential even with another active administrator credential (A-POL-74, A-POL-80)', () => {
  const db = new Database(':memory:');
  open.push(db);
  applyNativeScopeMigrations(db, 'core');
  const tx = {
    get: <T>(sql: string, ...params: unknown[]) => db.prepare(sql).get(...params) as T,
    all: <T>(sql: string, ...params: unknown[]) => db.prepare(sql).all(...params) as T[],
  };
  const caller = {
    kind: 'user',
    userId: ownerA,
    isDeploymentAdministrator: true,
    closed: { threadIds: [threadManaged], restrictedThreadIds: [], workspaceIds: [wsId] },
  } as const;
  db.prepare(
    "INSERT INTO users (id,display_name,email) VALUES (?,'Owner','owner@example.test')"
  ).run(ownerA);
  const ids = [allocateEntityId('tok'), allocateEntityId('tok')] as const;
  const issue = (id: string) =>
    db
      .prepare(
        `INSERT INTO openkit_access_tokens (token_id,token_hash,owner_user_id,scope,status,issued_at,expires_at) VALUES (?,?,?,'server-admin','active',?,'2099-01-01T00:00:00.000Z')`
      )
      .run(id, id, ownerA, AT);
  issue(ids[0]);
  const original: Actor = {
    kind: 'token',
    userId: ownerA,
    tokenScope: 'server-admin',
    tokenId: ids[0],
  };
  const other: Actor = { ...original, tokenId: ids[1] };
  db.prepare(
    `INSERT INTO session (id,user_id,token,expires_at,updated_at) VALUES ('original-session',?,'unused',?,?)`
  ).run(ownerA, Date.parse(NOW) + 10000, Date.parse(NOW));
  const session: Actor = {
    kind: 'session',
    userId: ownerA,
    sessionId: 'original-session',
    adminTokenId: ids[0],
  };
  const check = (actor: Actor) =>
    isCurrentWorkspaceRestoreAdministratorInTx(tx, caller, actor, new Date(NOW));
  expect(check(original)).toBe(true);
  expect(check(session)).toBe(true);
  expect(check({ kind: 'local', userId: ownerA })).toBe(false);
  expect(check({ kind: 'session', userId: ownerA, adminTokenId: ids[0] })).toBe(false);
  expect(
    isCurrentWorkspaceRestoreAdministratorInTx(
      tx,
      { ...caller, userId: ownerB },
      original,
      new Date(NOW)
    )
  ).toBe(false);
  expect(
    isCurrentWorkspaceRestoreAdministratorInTx(
      tx,
      { ...caller, isDeploymentAdministrator: false },
      original,
      new Date(NOW)
    )
  ).toBe(false);
  issue(ids[1]);
  db.prepare("UPDATE openkit_access_tokens SET status='revoked',revoked_at=? WHERE token_id=?").run(
    NOW,
    ids[0]
  );
  expect(isCanonicalUserActiveInTx(tx, ownerA)).toBe(true);
  expect(check(other)).toBe(true);
  expect.soft(check(original)).toBe(false);
  expect.soft(check(session)).toBe(false);
  const current = { ...session, adminTokenId: ids[1] };
  expect(check(current)).toBe(true);
  db.prepare('UPDATE session SET expires_at=?').run(Date.parse(NOW));
  expect.soft(check(current)).toBe(false);
  expect(check(other)).toBe(true);
  expect(caller.closed).toEqual({
    threadIds: [threadManaged],
    restrictedThreadIds: [],
    workspaceIds: [wsId],
  });
  db.prepare(
    "INSERT INTO users (id,display_name,email,kind) VALUES (?,'Local','local@example.test','local')"
  ).run(ownerB);
  const local = { kind: 'local', userId: ownerB } as const;
  const checkLocal = () =>
    isCurrentWorkspaceRestoreAdministratorInTx(
      tx,
      { ...caller, userId: ownerB },
      local,
      new Date(NOW)
    );
  expect(checkLocal()).toBe(true);
  db.prepare("UPDATE users SET status='disabled',disabled_at=? WHERE id=?").run(NOW, ownerB);
  expect(checkLocal()).toBe(false);
});

function managedThreadPolicy(threadId: string, allowedUserId: string): PolicyDocumentV1 {
  const anchor = {
    owner: { kind: 'workspace' as const, workspaceId: wsId },
    kind: 'workspace',
    id: wsId,
  };
  const target = {
    kind: 'container' as const,
    container: {
      owner: { kind: 'workspace' as const, workspaceId: wsId },
      kind: 'thread',
      id: threadId,
    },
  };
  return {
    schemaVersion: 1,
    statements: [
      {
        id: 'boundary-1',
        kind: 'managed-boundary',
        state: 'active',
        author: { kind: 'human', id: ownerA },
        authority: { kind: 'human', userId: ownerA },
        authoredAt: AT,
        lifetime: { anchor },
        scope: { subjects: [], actions: [], resources: [target] },
      },
      {
        id: 'allow-member-1',
        kind: 'permission',
        state: 'active',
        effect: 'allow',
        grant: { kind: 'ordinary' },
        author: { kind: 'human', id: ownerA },
        authority: { kind: 'human', userId: ownerA },
        authoredAt: AT,
        lifetime: { anchor },
        scope: {
          subjects: [{ kind: 'human', id: allowedUserId }],
          actions: ['thread.read'],
          resources: [target],
        },
      },
    ],
  };
}

describe('Restore authority projection and activation parity (P0, A-IDN-22, A-POL-35, A-FLT-98)', () => {
  const serverUsers = new Map<string, 'active' | 'disabled'>([
    [ownerA, 'active'],
    [ownerB, 'active'],
    [memberC, 'active'],
    [absentOwner, 'active'],
    [disabledUser, 'disabled'],
  ]);

  it('projects transferred owner present at capture, enforces identical activation, revokes pending invitation proofs, and preserves managed audiences', () => {
    const invPending = allocateEntityId('inv');
    const invAccepted = allocateEntityId('inv');
    const db = createWorkspaceDb(
      [
        [ownerA, 'active', 1],
        [ownerB, 'active', 1],
        [disabledUser, 'active', 1],
      ],
      [
        [invPending, ownerA, memberC, 'pending', 'sha256:pendingproof'],
        [invAccepted, ownerA, ownerB, 'accepted', null],
      ]
    );
    const liveDb = createWorkspaceDb([
      [ownerB, 'active', 2],
      [memberC, 'active', 1],
    ]);
    const wsPolicy = managedThreadPolicy(threadManaged, ownerB);

    // Ownership transferred from ownerA -> ownerB after capture; ownerB was active at capture.
    const projection = projectWorkspaceRestoreAuthority({
      workspaceId: wsId,
      captured: readWorkspaceMembershipForRestoreInTx(db.tx, wsId),
      capturedWorkspacePolicy: wsPolicy,
      currentServerPolicy: emptyServerPolicy,
      currentMembers: readWorkspaceMembershipForRestoreInTx(liveDb.tx, wsId).members,
      currentServerUsers: serverUsers,
      currentRegistryOwnerUserId: ownerB,
      capturedThreadIds: new Set([threadManaged]),
    });

    expect(projection.status).toBe('allowed');
    expect(projection.blockingIssues).toEqual([]);
    expect(projection.ownerTransfer).toEqual({
      ownerUserId: ownerB,
      presentAtCapture: true,
      activeAtCapture: true,
    });
    expect(projection.accessDiff).toEqual({
      gainedUserIds: [ownerA],
      lostUserIds: [memberC],
      retainedUserIds: [ownerB],
    });
    expect(projection.revokedPendingInvitationIds).toEqual([invPending]);
    expect(projection.managedAudiences).toEqual([
      expect.objectContaining({
        threadId: threadManaged,
        managed: true,
        allowedHumanIds: [ownerB],
      }),
    ]);
    // Disabled user keeps stable identity in captured rows but has effectiveAccess: false.
    expect(projection.resultingMembers.find((m) => m.userId === disabledUser)).toMatchObject({
      capturedStatus: 'active',
      currentServerUserStatus: 'disabled',
      effectiveAccess: false,
    });

    // Activation under exclusion enforces the exact same projection and clears pending code_digest.
    const activation = db.store.write((tx) =>
      enforceWorkspaceRestoreAuthorityInTx(tx, {
        workspaceId: wsId,
        capturedWorkspacePolicy: wsPolicy,
        currentServerPolicy: emptyServerPolicy,
        currentMembers: readWorkspaceMembershipForRestoreInTx(liveDb.tx, wsId).members,
        currentServerUsers: serverUsers,
        currentRegistryOwnerUserId: ownerB,
        capturedThreadIds: new Set([threadManaged]),
        nowIso: NOW,
      })
    );
    expect(activation).toEqual(projection);
    const invRows = db.sqlite
      .prepare(
        'SELECT invitation_id, status, code_digest FROM workspace_invitations ORDER BY invitation_id'
      )
      .all() as { invitation_id: string; status: string; code_digest: string | null }[];
    expect(invRows.find((r) => r.invitation_id === invPending)).toEqual({
      invitation_id: invPending,
      status: 'revoked',
      code_digest: null,
    });
    expect(invRows.find((r) => r.invitation_id === invAccepted)?.status).toBe('accepted');
  });

  it('blocks transferred owner absent or removed at capture without manufacturing a membership or restoring old owner', () => {
    const db = createWorkspaceDb([
      [ownerA, 'active', 1],
      [ownerB, 'removed', 2],
    ]);
    const emptyPolicy: PolicyDocumentV1 = { schemaVersion: 1, statements: [] };

    // Case 1: transferred owner completely absent at capture.
    const absentProj = projectWorkspaceRestoreAuthority({
      workspaceId: wsId,
      captured: readWorkspaceMembershipForRestoreInTx(db.tx, wsId),
      capturedWorkspacePolicy: emptyPolicy,
      currentServerPolicy: emptyServerPolicy,
      currentServerUsers: serverUsers,
      currentRegistryOwnerUserId: absentOwner,
    });
    expect(absentProj.status).toBe('blocked');
    expect(absentProj.ownerTransfer).toEqual({
      ownerUserId: absentOwner,
      presentAtCapture: false,
      activeAtCapture: false,
    });
    expect(absentProj.blockingIssues.map((i) => i.code)).toContain('owner_not_active_at_capture');

    // Case 2: transferred owner was removed at capture.
    const removedProj = projectWorkspaceRestoreAuthority({
      workspaceId: wsId,
      captured: readWorkspaceMembershipForRestoreInTx(db.tx, wsId),
      capturedWorkspacePolicy: emptyPolicy,
      currentServerPolicy: emptyServerPolicy,
      currentServerUsers: serverUsers,
      currentRegistryOwnerUserId: ownerB,
    });
    expect(removedProj.status).toBe('blocked');
    expect(removedProj.ownerTransfer).toEqual({
      ownerUserId: ownerB,
      presentAtCapture: true,
      activeAtCapture: false,
    });

    // Activation via enforceWorkspaceRestoreAuthorityInTx and via membershipCopy both block and leave DB unchanged.
    expect(() =>
      db.store.write((tx) =>
        enforceWorkspaceRestoreAuthorityInTx(tx, {
          workspaceId: wsId,
          capturedWorkspacePolicy: emptyPolicy,
          currentServerPolicy: emptyServerPolicy,
          currentServerUsers: serverUsers,
          currentRegistryOwnerUserId: absentOwner,
          nowIso: NOW,
        })
      )
    ).toThrow(RestoreAuthorityBlockedError);

    expect(() =>
      restoreWorkspaceRecords(membershipCopy, (change) => db.store.write(change), {
        workspaceId: wsId,
        root: '/nowhere',
        files: new Set(),
        replaced: null,
        liveRoot: '/nowhere-live',
        channelsBlocked: false,
        targetGeneration: '1', // First standalone in-memory generation.
        ownerUserId: absentOwner,
        now: NOW,
        restoredBy: { userId: ownerA, requestId: 'req-1' },
        interruptedTurnIds: [],
      })
    ).toThrow(RestoreAuthorityBlockedError);

    const rowsAfter = db.sqlite
      .prepare('SELECT user_id, status FROM workspace_members ORDER BY user_id')
      .all();
    expect(rowsAfter).toEqual(
      [
        { user_id: ownerA, status: 'active' },
        { user_id: ownerB, status: 'removed' },
      ].sort((a, b) => a.user_id.localeCompare(b.user_id))
    );
  });

  it('checks current Server read restrictions at both inspection and activation without removing captured rows (A-POL-35)', () => {
    const db = createWorkspaceDb([
      [ownerA, 'active', 1],
      [memberC, 'active', 1],
    ]);
    const currentServerPolicy: PolicyDocumentV1 = {
      schemaVersion: 1,
      statements: [
        {
          id: 'restrict-member',
          kind: 'permission',
          state: 'active',
          effect: 'prohibit',
          grant: { kind: 'ordinary' },
          author: { kind: 'human', id: ownerA },
          authority: { kind: 'human', userId: ownerA },
          authoredAt: NOW,
          lifetime: { anchor: { owner: { kind: 'server' }, kind: 'server', id: 'server' } },
          scope: {
            subjects: [{ kind: 'human', id: memberC }],
            actions: ['workspace.read'],
            resources: [
              {
                kind: 'container',
                container: {
                  owner: { kind: 'workspace', workspaceId: wsId },
                  kind: 'workspace',
                  id: wsId,
                },
              },
            ],
          },
        },
      ],
    };
    const facts = {
      workspaceId: wsId,
      currentRegistryOwnerUserId: ownerA,
      currentServerUsers: serverUsers,
      capturedWorkspacePolicy: { schemaVersion: 1, statements: [] },
      currentServerPolicy,
    };
    const captured = readWorkspaceMembershipForRestoreInTx(db.tx, wsId);
    const inspected = projectWorkspaceRestoreAuthority({ ...facts, captured });
    const activated = db.store.write((tx) =>
      enforceWorkspaceRestoreAuthorityInTx(tx, { ...facts, nowIso: NOW })
    );
    expect(activated).toEqual(inspected);
    expect(inspected.status).toBe('allowed');
    expect
      .soft(inspected.resultingMembers.find((member) => member.userId === memberC))
      .toMatchObject({ capturedStatus: 'active', effectiveAccess: false });
    expect(readWorkspaceMembershipForRestoreInTx(db.tx, wsId)).toEqual(captured);
    expect
      .soft(
        projectWorkspaceRestoreAuthority({ ...facts, captured, currentServerPolicy: null }).status
      )
      .toBe('unknown');
    expect
      .soft(() =>
        db.store.write((tx) =>
          enforceWorkspaceRestoreAuthorityInTx(tx, {
            ...facts,
            currentServerPolicy: null,
            nowIso: NOW,
          })
        )
      )
      .toThrow(RestoreAuthorityBlockedError);
  });

  it('blocks invalid references and reports unknown when required Server authority facts are unreadable', () => {
    const db = createWorkspaceDb([
      [ownerA, 'active', 1],
      [missingUser, 'active', 1],
    ]);
    const invalidRefProj = projectWorkspaceRestoreAuthority({
      workspaceId: wsId,
      captured: readWorkspaceMembershipForRestoreInTx(db.tx, wsId),
      capturedWorkspacePolicy: managedThreadPolicy(threadMissing, missingUser),
      currentServerPolicy: emptyServerPolicy,
      currentServerUsers: serverUsers,
      currentRegistryOwnerUserId: ownerA,
      capturedThreadIds: new Set([threadManaged]),
    });
    expect(invalidRefProj.status).toBe('blocked');
    expect(invalidRefProj.blockingIssues.map((i) => i.code)).toEqual(
      expect.arrayContaining(['captured_member_user_missing', 'managed_audience_reference_invalid'])
    );

    const unknownUsers = projectWorkspaceRestoreAuthority({
      workspaceId: wsId,
      captured: readWorkspaceMembershipForRestoreInTx(db.tx, wsId),
      capturedWorkspacePolicy: { schemaVersion: 1, statements: [] },
      currentServerUsers: null,
      currentServerPolicy: emptyServerPolicy,
      currentRegistryOwnerUserId: ownerA,
    });
    expect(unknownUsers.status).toBe('unknown');
    expect(unknownUsers.blockingIssues[0]?.code).toBe('server_users_unreadable');

    const unknownPolicy = projectWorkspaceRestoreAuthority({
      workspaceId: wsId,
      captured: readWorkspaceMembershipForRestoreInTx(db.tx, wsId),
      capturedWorkspacePolicy: { schemaVersion: 1, statements: [] },
      currentServerUsers: serverUsers,
      currentRegistryOwnerUserId: ownerA,
      currentServerPolicy: { unreadable: true },
    });
    expect(unknownPolicy.status).toBe('unknown');
    expect(unknownPolicy.blockingIssues[0]?.code).toBe('server_policy_unreadable');
  });

  it('keeps the captured membership of a disabled User without granting access on deployment restore (A-FLT-98)', () => {
    const db = createWorkspaceDb([
      [ownerA, 'active', 2],
      [disabledUser, 'active', 3],
    ]);
    const before = readWorkspaceMembershipForRestoreInTx(db.tx, wsId);
    const restored = db.store.write((tx) =>
      reconcileWorkspaceMembershipOnRestoreInTx(tx, {
        workspaceId: wsId,
        ownerUserId: ownerA,
        capturedUsers: serverUsers,
        capturedServerPolicy: emptyServerPolicy,
        capturedWorkspacePolicy: { schemaVersion: 1, statements: [] },
        now: new Date(NOW),
      })
    );
    expect(restored.removedWorkspaceMembers).toBe(0);
    expect(readWorkspaceMembershipForRestoreInTx(db.tx, wsId)).toEqual(before);
    const projection = projectWholeDeploymentRestoreAuthority({
      capturedUsers: serverUsers,
      capturedServerPolicy: emptyServerPolicy,
      capturedWorkspaces: [
        {
          workspaceId: wsId,
          capturedOwnerUserId: ownerA,
          captured: before,
          capturedWorkspacePolicy: { schemaVersion: 1, statements: [] },
        },
      ],
      outsideEvidence: {
        matchedAccessTokenIds: [],
        unprovedAccessTokenIds: [],
        outsideComparisonReadable: false,
      },
    });
    expect(projection.status).toBe('allowed');
    expect(
      projection.workspaces[0]?.resultingMembers.find((member) => member.userId === disabledUser)
    ).toMatchObject({ capturedStatus: 'active', effectiveAccess: false });
  });

  it('projects whole-deployment restore returning Users, registry, and both Policies to capture with matching vs missing outside evidence', () => {
    const invPending = allocateEntityId('inv');
    const db = createWorkspaceDb(
      [
        [ownerA, 'active', 1],
        [memberC, 'active', 1],
      ],
      [[invPending, ownerA, ownerB, 'pending', 'sha256:invproof']]
    );
    const capturedUsers = new Map<string, 'active' | 'disabled'>([
      [ownerA, 'active'],
      [ownerB, 'active'],
      [memberC, 'active'],
    ]);
    const captured = readWorkspaceMembershipForRestoreInTx(db.tx, wsId);

    const withOutsideMatch = projectWholeDeploymentRestoreAuthority({
      capturedUsers,
      capturedWorkspaces: [
        {
          workspaceId: wsId,
          capturedOwnerUserId: ownerA,
          captured,
          capturedWorkspacePolicy: { schemaVersion: 1, statements: [] },
        },
      ],
      capturedServerPolicy: { schemaVersion: 1, statements: [] },
      outsideEvidence: {
        matchedAccessTokenIds: ['tok-matched'],
        unprovedAccessTokenIds: ['tok-unproved'],
        outsideComparisonReadable: true,
      },
    });
    expect(withOutsideMatch.status).toBe('allowed');
    expect(withOutsideMatch.outsideResets.survivingAccessTokenIds).toEqual(['tok-matched']);
    expect(withOutsideMatch.outsideResets.revokedAccessTokenIds).toEqual(['tok-unproved']);
    expect(withOutsideMatch.outsideResets.revokedPendingInvitationIds).toEqual([invPending]);

    // Missing outside comparison revokes all access tokens rather than reviving unproved bearers.
    const missingOutside = projectWholeDeploymentRestoreAuthority({
      capturedUsers,
      capturedWorkspaces: [
        {
          workspaceId: wsId,
          capturedOwnerUserId: ownerA,
          captured,
          capturedWorkspacePolicy: { schemaVersion: 1, statements: [] },
        },
      ],
      capturedServerPolicy: { schemaVersion: 1, statements: [] },
      outsideEvidence: {
        matchedAccessTokenIds: ['tok-matched'],
        unprovedAccessTokenIds: ['tok-unproved'],
        outsideComparisonReadable: false,
      },
    });
    expect(missingOutside.status).toBe('allowed');
    expect(missingOutside.outsideResets.survivingAccessTokenIds).toEqual([]);
    expect(missingOutside.outsideResets.revokedAccessTokenIds).toEqual([
      'tok-matched',
      'tok-unproved',
    ]);

    // Staged whole-deployment reconcile keeps captured members (no intersection) and clears pending code_digest.
    const res = db.store.write((tx) =>
      reconcileWorkspaceMembershipOnRestoreInTx(tx, {
        workspaceId: wsId,
        ownerUserId: ownerA,
        capturedUsers,
        capturedServerPolicy: emptyServerPolicy,
        capturedWorkspacePolicy: { schemaVersion: 1, statements: [] },
        now: new Date(NOW),
      })
    );
    expect(res).toEqual({ removedWorkspaceMembers: 0, revokedWorkspaceInvitations: 1 });
    expect(
      db.sqlite
        .prepare('SELECT status, code_digest FROM workspace_invitations WHERE invitation_id = ?')
        .get(invPending)
    ).toEqual({ status: 'revoked', code_digest: null });
  });

  it('joins M2 restore authority with M1 WorkspaceRestoreAccessProjection and blocks null/unknown registry owner or unreadable Server Policy', () => {
    const disabledMember = allocateEntityId('usr');
    const captured = {
      members: [
        {
          workspace_id: wsId,
          user_id: ownerA,
          status: 'active' as const,
          invitation_id: null,
          joined_at: AT,
          removed_at: null,
          revision: 1,
          created_at: AT,
          updated_at: AT,
        },
        {
          workspace_id: wsId,
          user_id: ownerB,
          status: 'active' as const,
          invitation_id: null,
          joined_at: AT,
          removed_at: null,
          revision: 1,
          created_at: AT,
          updated_at: AT,
        },
        {
          workspace_id: wsId,
          user_id: disabledMember,
          status: 'active' as const,
          invitation_id: null,
          joined_at: AT,
          removed_at: null,
          revision: 1,
          created_at: AT,
          updated_at: AT,
        },
      ],
      invitations: [
        {
          invitation_id: allocateEntityId('inv'),
          workspace_id: wsId,
          invitee_user_id: memberC,
          inviter_user_id: ownerA,
          status: 'pending' as const,
          code_digest: 'sha256:pending',
          expires_at: NOW,
          accepted_at: null,
          declined_at: null,
          revoked_at: null,
          revision: 1,
          created_at: AT,
          updated_at: AT,
        },
      ],
    };
    const currentMembers = [
      {
        workspace_id: wsId,
        user_id: ownerA,
        status: 'active' as const,
        invitation_id: null,
        joined_at: AT,
        removed_at: null,
        revision: 1,
        created_at: AT,
        updated_at: AT,
      },
      {
        workspace_id: wsId,
        user_id: memberC,
        status: 'active' as const,
        invitation_id: null,
        joined_at: NOW,
        removed_at: null,
        revision: 1,
        created_at: NOW,
        updated_at: NOW,
      },
    ];
    const currentServerUsers = new Map<string, 'active' | 'disabled'>([
      [ownerA, 'active'],
      [ownerB, 'active'],
      [memberC, 'active'],
      [disabledMember, 'disabled'],
    ]);
    const masks = {
      capturedMaskPageIds: ['page-a'],
      liveMaskPageIds: ['page-a', 'page-b'],
      lostLaterMaskPageIds: ['page-b'],
      restoredMaskPageIds: [],
    };

    // Positive joined projection: valid, diffs computed, disabled user dropped, pending invitation counted.
    const allowed = mapWorkspaceRestoreAuthorityToEvidence({
      authorityInput: {
        workspaceId: wsId,
        captured,
        capturedWorkspacePolicy: { schemaVersion: 1, statements: [] },
        currentMembers,
        currentServerUsers,
        currentRegistryOwnerUserId: ownerB,
        currentServerPolicy: { schemaVersion: 1, statements: [] },
      },
      liveWorkspacePolicy: { readable: true, raw: { schemaVersion: 1, statements: [] } },
      knowledgeMaskChange: masks,
    });
    expect(allowed.valid).toBe(true);
    expect(allowed.ownerUserId).toBe(ownerB);
    expect(allowed.ownerActiveInCapturedMembership).toBe(true);
    expect(allowed.ownerActiveOnServer).toBe(true);
    expect(allowed.capturedActiveMemberIds).toEqual([ownerA, ownerB, disabledMember].sort());
    expect(allowed.liveActiveMemberIds).toEqual([ownerA, memberC].sort());
    expect(allowed.resultingActiveMemberIds).toEqual([ownerA, ownerB].sort());
    expect(allowed.droppedInactiveServerUserIds).toEqual([disabledMember]);
    expect(allowed.gainedMemberIds).toEqual([ownerB]);
    expect(allowed.lostMemberIds).toEqual([memberC]);
    expect(allowed.pendingInvitationCount).toBe(1);
    expect(allowed.policyChanged).toBe(false);
    expect(allowed.knowledgeMaskChange).toEqual(masks);
    expect(allowed.blockingIssues).toEqual([]);

    // Blocked/unknown control 1: null/empty registry owner stays blocked with ownerUserId: null (never '') and access_reference_invalid.
    for (const missingOwner of [null, '', '   '] as const) {
      const nullOwner = mapWorkspaceRestoreAuthorityToEvidence({
        authorityInput: {
          workspaceId: wsId,
          captured,
          capturedWorkspacePolicy: { schemaVersion: 1, statements: [] },
          currentMembers,
          currentServerUsers,
          currentRegistryOwnerUserId: missingOwner,
          currentServerPolicy: { schemaVersion: 1, statements: [] },
        },
        liveWorkspacePolicy: { readable: true, raw: { schemaVersion: 1, statements: [] } },
        knowledgeMaskChange: masks,
      });
      expect(nullOwner.valid).toBe(false);
      expect(nullOwner.ownerUserId).toBeNull();
      expect(nullOwner.ownerActiveInCapturedMembership).toBe(false);
      expect(nullOwner.ownerActiveOnServer).toBe(false);
      expect(nullOwner.blockingIssues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            code: 'access_reference_invalid',
            details: expect.objectContaining({ authorityCode: 'registry_owner_unknown' }),
          }),
        ])
      );
    }

    // Confirmed absence vs unreadable/omitted Workspace Policy:
    // 1. Confirmed absence (`{ schemaVersion: 1, statements: [] }` with readable=true) on both sides is allowed with policyChanged: false.
    const emptyPolicy = { schemaVersion: 1, statements: [] };
    const confirmedAbsentPolicy = mapWorkspaceRestoreAuthorityToEvidence({
      authorityInput: {
        workspaceId: wsId,
        captured,
        capturedWorkspacePolicy: emptyPolicy,
        capturedWorkspacePolicyReadable: true,
        currentMembers,
        currentServerUsers,
        currentRegistryOwnerUserId: ownerB,
        currentServerPolicy: { schemaVersion: 1, statements: [] },
      },
      liveWorkspacePolicy: { readable: true, raw: emptyPolicy },
      knowledgeMaskChange: masks,
    });
    expect(confirmedAbsentPolicy.valid).toBe(true);
    expect(confirmedAbsentPolicy.policyChanged).toBe(false);

    // 2. Omitted (`undefined`) captured Workspace Policy fails closed even without readable=false.
    const omittedCapturedPolicy = mapWorkspaceRestoreAuthorityToEvidence({
      authorityInput: {
        workspaceId: wsId,
        captured,
        capturedWorkspacePolicy: undefined,
        currentMembers,
        currentServerUsers,
        currentRegistryOwnerUserId: ownerB,
        currentServerPolicy: { schemaVersion: 1, statements: [] },
      },
      liveWorkspacePolicy: { readable: true, raw: emptyPolicy },
      knowledgeMaskChange: masks,
    });
    expect(omittedCapturedPolicy.valid).toBe(false);
    expect(omittedCapturedPolicy.policyChanged).toBe('unknown');

    // 3. Unreadable captured Workspace Policy blocks even if an empty fallback document is passed.
    const unreadableCapturedPolicy = mapWorkspaceRestoreAuthorityToEvidence({
      authorityInput: {
        workspaceId: wsId,
        captured,
        capturedWorkspacePolicy: emptyPolicy,
        capturedWorkspacePolicyReadable: false,
        currentMembers,
        currentServerUsers,
        currentRegistryOwnerUserId: ownerB,
        currentServerPolicy: { schemaVersion: 1, statements: [] },
      },
      liveWorkspacePolicy: { readable: true, raw: emptyPolicy },
      knowledgeMaskChange: masks,
    });
    expect(unreadableCapturedPolicy.valid).toBe(false);
    expect(unreadableCapturedPolicy.policyChanged).toBe('unknown');
    expect(unreadableCapturedPolicy.blockingIssues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: 'access_reference_invalid',
          details: expect.objectContaining({ authorityCode: 'workspace_policy_invalid' }),
        }),
      ])
    );

    // Blocked/unknown control 2: unreadable Server Policy blocks with access_reference_invalid.
    const unreadableServerPolicy = mapWorkspaceRestoreAuthorityToEvidence({
      authorityInput: {
        workspaceId: wsId,
        captured,
        capturedWorkspacePolicy: { schemaVersion: 1, statements: [] },
        currentMembers,
        currentServerUsers,
        currentRegistryOwnerUserId: ownerB,
        currentServerPolicy: { unreadable: true },
      },
      liveWorkspacePolicy: { readable: false, raw: undefined },
      knowledgeMaskChange: masks,
    });
    expect(unreadableServerPolicy.valid).toBe(false);
    expect(unreadableServerPolicy.policyChanged).toBe('unknown');
    expect(unreadableServerPolicy.blockingIssues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: 'access_reference_invalid',
          details: expect.objectContaining({ authorityCode: 'server_policy_unreadable' }),
        }),
      ])
    );
  });
});
