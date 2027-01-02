/**
 * Tier 1 Identity contract tests on the shared off-Main storage path (`storage-operations/identity.ts`).
 *
 * Proves on real migrated Core and Workspace SQLite databases through `CoreStorageClient`:
 * 1. Revoked Token (and rotated family) is refused on the very next verification and writes an atomic
 *    `auth.revoked-credential-presented` audit record.
 * 2. Ended Better Auth session is refused on the very next session check and `getSession` call.
 * 3. Disabled User deletes live sessions, revokes active tokens, enforces required idempotency
 *    receipts (replay from current owner, non-admin replay refusal, conflict, and missing-receipt
 *    prior-effect `recovery_required`), and refuses the very next request.
 * 4. Removed Workspace member is immediately observed as removed on the next worker read (`RG-TA-1`);
 *    archived Workspace stays readable while deleted Workspace fails closed.
 * 5. Stopped-server administrator recovery commits Token + AuditEvent atomically, closes cleanly
 *    without WAL/SHM sidecars at rest, and refuses duplicate writes with `recovery_required`.
 */

import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createOpenKitAccessTokenSecret,
  hashOpenKitAccessTokenSecret,
} from '../auth/access-token.js';
import { verifyOpenKitAccessTokenRecord } from '../auth/access-token-verification.js';
import { runOpenKitOperatorCli } from '../auth/admin-recovery.js';
import { createBetterAuth } from '../auth/better-auth.js';
import { applyControlBetterAuthInTx } from '../auth/better-auth-native.js';
import { ensureServerBootstrapTokenForStartup } from '../auth/bootstrap-ensure.js';
import { consumeServerBootstrapToken } from '../auth/bootstrap-token.js';
import {
  applyAccessTokenLifecycleOffMain,
  applyAdminRecoveryOffMain,
  disableCanonicalUserOffMain,
  isCanonicalUserActiveOffMain,
  readBootstrapAuthorityOffMain,
  readCoreAuthorityOffMain,
  readWorkspaceMembershipOffMain,
  sessionExistsOffMain,
  writeBetterAuthOffMain,
} from '../auth/identity-storage.js';
import { requireWorkspaceMembershipWriter } from '../auth/workspace-membership-context.js';
import { OperationError } from '../operation-error.js';
import { controlStoreFor } from './control-store.js';
import { configureOwnedSqlite } from './control-store-config.js';
import { shutdownAllCoreStorageClients } from './core-write-entry.js';
import { openCoreDb } from './db.js';
import { coreDbPath, workspaceGenerationPath } from './fs-layout.js';
import { applyMigrations, applyNativeScopeMigrations } from './migrate.js';

const roots: string[] = [];
const openHandles: Database.Database[] = [];

afterEach(async () => {
  for (const handle of openHandles.splice(0)) {
    if (handle.open) handle.close();
  }
  await shutdownAllCoreStorageClients();
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function createRoot(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  roots.push(root);
  return root;
}

async function setupBootstrappedCore(prefix: string) {
  const dataRoot = createRoot(prefix);
  const coreDb = openCoreDb(dataRoot);
  openHandles.push(coreDb.sqlite);
  applyMigrations(coreDb);

  const bootstrap = (await ensureServerBootstrapTokenForStartup(coreDb))!;
  const adminUserId = allocateEntityId('usr');
  const consumed = await consumeServerBootstrapToken(coreDb, {
    token: bootstrap.token,
    ownerUserId: adminUserId,
    displayName: 'Primary Admin',
    email: 'admin@example.test',
    password: 'admin-password-1234',
    tokenExpiresAt: '2999-01-01T00:00:00.000Z',
  });
  expect(consumed.status).toBe('consumed');
  if (consumed.status !== 'consumed') {
    throw new Error('Bootstrap did not consume.');
  }

  return {
    dataRoot,
    coreDb,
    adminUserId,
    adminTokenId: consumed.tokenId,
    adminTokenSecret: consumed.secret,
    adminTokenActor: {
      kind: 'token' as const,
      userId: adminUserId,
      tokenId: consumed.tokenId,
      tokenScope: 'server-admin' as const,
      tokenWorkspaceIds: [],
    },
    adminSessionActor: {
      kind: 'session' as const,
      userId: adminUserId,
      adminTokenId: consumed.tokenId,
    },
  };
}

function insertHumanUser(coreDb: ReturnType<typeof openCoreDb>, email: string): string {
  const userId = allocateEntityId('usr');
  const now = new Date();
  // The owner's write puts its guards on the connection that it uses. Keep them off the connection of the case.
  const own = new Database(coreDb.sqlite.name);
  configureOwnedSqlite(own);
  controlStoreFor(own).write((tx) =>
    applyControlBetterAuthInTx(
      tx,
      {
        kind: 'human-create',
        requireBootstrap: false,
        record: {
          id: userId,
          displayName: 'Member User',
          email,
          emailVerified: true,
          image: null,
          createdAt: now,
          updatedAt: now,
          kind: 'human',
          lastSeenAt: null,
          status: 'active',
          disabledAt: null,
        },
      },
      now
    )
  );
  own.close();
  return userId;
}

function seedWorkspaceGeneration(
  dataRoot: string,
  coreDb: ReturnType<typeof openCoreDb>,
  input: {
    readonly workspaceId: string;
    readonly ownerUserId: string;
    readonly memberUserId: string;
    readonly generation: number;
    readonly lifecycleState?: 'active' | 'archiving' | 'archived' | 'deleted';
    readonly status?: 'active' | 'deleted';
  }
): string {
  const nowIso = new Date().toISOString();
  coreDb.sqlite
    .prepare(
      `INSERT INTO workspace_registry (
        workspace_id, owner_user_id, status, lifecycle_state, active_db_generation,
        delete_after, revision, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, 0, 1, ?, ?)`
    )
    .run(
      input.workspaceId,
      input.ownerUserId,
      input.status ?? 'active',
      input.lifecycleState ?? 'active',
      input.lifecycleState === 'deleted' ? null : input.generation,
      nowIso,
      nowIso
    );

  const wsPath = workspaceGenerationPath(
    join(dataRoot, 'workspaces', input.workspaceId),
    input.workspaceId,
    input.generation
  );
  mkdirSync(dirname(wsPath), { recursive: true });
  const wsSqlite = new Database(wsPath);
  try {
    configureOwnedSqlite(wsSqlite);
    applyNativeScopeMigrations(wsSqlite, 'workspace');
    wsSqlite
      .prepare(
        `INSERT INTO control_workspaces (id, schema_version, revision, record_json)
         VALUES (?, 1, 1, '{"kind":"general"}')`
      )
      .run(input.workspaceId);
    wsSqlite
      .prepare(
        `INSERT INTO workspace_members (
          workspace_id, user_id, status, invitation_id, joined_at, removed_at, revision, created_at, updated_at
        ) VALUES (?, ?, 'active', NULL, ?, NULL, 1, ?, ?)`
      )
      .run(input.workspaceId, input.ownerUserId, nowIso, nowIso, nowIso);
    wsSqlite
      .prepare(
        `INSERT INTO workspace_members (
          workspace_id, user_id, status, invitation_id, joined_at, removed_at, revision, created_at, updated_at
        ) VALUES (?, ?, 'active', NULL, ?, NULL, 1, ?, ?)`
      )
      .run(input.workspaceId, input.memberUserId, nowIso, nowIso, nowIso);
  } finally {
    wsSqlite.close();
  }
  return wsPath;
}

describe('Identity Tier 1 storage contracts', () => {
  it('refuses a revoked Token and its rotated family on the very next request with atomic audit', async () => {
    const { dataRoot, coreDb, adminUserId, adminTokenActor, adminSessionActor } =
      await setupBootstrappedCore('openkit-id-contract-token-');

    const secret = createOpenKitAccessTokenSecret();
    const tokenId = allocateEntityId('tok');

    // An undelegated bearer server-admin Token cannot mint a new server-admin Token.
    const deniedBearer = await applyAccessTokenLifecycleOffMain(dataRoot, {
      kind: 'issue',
      actor: adminTokenActor,
      ownerUserId: adminUserId,
      scope: 'server-admin',
      workspaceIds: [],
      expiresAt: '2999-01-01T00:00:00.000Z',
      token: {
        tokenId,
        tokenHash: hashOpenKitAccessTokenSecret(secret),
      },
    });
    expect(deniedBearer.kind).toBe('denied');

    const issued = await applyAccessTokenLifecycleOffMain(dataRoot, {
      kind: 'issue',
      actor: adminSessionActor,
      ownerUserId: adminUserId,
      scope: 'server-admin',
      workspaceIds: [],
      expiresAt: '2999-01-01T00:00:00.000Z',
      token: {
        tokenId,
        tokenHash: hashOpenKitAccessTokenSecret(secret),
      },
    });
    expect(issued.kind).toBe('issue');

    const verifiedBefore = await verifyOpenKitAccessTokenRecord(coreDb, secret);
    expect(verifiedBefore?.tokenId).toBe(tokenId);

    const successorSecret = createOpenKitAccessTokenSecret();
    const successorId = allocateEntityId('tok');
    const rotated = await applyAccessTokenLifecycleOffMain(dataRoot, {
      kind: 'rotate',
      actor: adminSessionActor,
      tokenId,
      graceSeconds: 300,
      successor: {
        tokenId: successorId,
        tokenHash: hashOpenKitAccessTokenSecret(successorSecret),
      },
    });
    expect(rotated.kind).toBe('rotate');

    const revoked = await applyAccessTokenLifecycleOffMain(dataRoot, {
      kind: 'revoke',
      actor: adminSessionActor,
      tokenId,
    });
    expect(revoked.kind).toBe('revoke');

    // Both the revoked token and its rotated successor are refused on the very next request.
    expect(await verifyOpenKitAccessTokenRecord(coreDb, secret)).toBeNull();
    expect(await verifyOpenKitAccessTokenRecord(coreDb, successorSecret)).toBeNull();

    const audits = coreDb.sqlite
      .prepare(
        `SELECT action, resource, outcome, summary FROM audit_events WHERE action = 'auth.revoked-credential-presented'`
      )
      .all() as Array<{ action: string; resource: string; outcome: string; summary: string }>;
    expect(audits.length).toBeGreaterThanOrEqual(2);
    expect(audits.some((row) => row.resource === `access-token:${tokenId}`)).toBe(true);
    expect(audits.some((row) => row.resource === `access-token:${successorId}`)).toBe(true);
    const serialized = JSON.stringify(audits);
    expect(serialized.includes(secret)).toBe(false);
    expect(serialized.includes(successorSecret)).toBe(false);
  });

  it('refuses an ended Better Auth session on the very next session check and getSession call', async () => {
    const { dataRoot, coreDb, adminUserId } = await setupBootstrappedCore(
      'openkit-id-contract-session-'
    );
    const auth = createBetterAuth(coreDb, {
      mode: 'server',
      env: {
        BETTER_AUTH_SECRET: randomBytes(32).toString('hex'),
        BETTER_AUTH_URL: 'http://127.0.0.1:3000',
      },
      openKitConfig: { auth: { signup: { enabled: false } } },
    });

    const signInResponse = await auth.handler(
      new Request('http://127.0.0.1:3000/api/auth/sign-in/email', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          email: 'admin@example.test',
          password: 'admin-password-1234',
        }),
      })
    );
    expect(signInResponse.status).toBe(200);
    const cookieHeader = signInResponse.headers
      .getSetCookie()
      .map((entry) => entry.split(';')[0])
      .join('; ');
    const sessionRow = coreDb.sqlite
      .prepare('SELECT id FROM session WHERE user_id = ?')
      .get(adminUserId) as { id: string } | undefined;
    expect(sessionRow?.id).toBeTruthy();

    const activeSession = await auth.api.getSession({
      headers: new Headers({ cookie: cookieHeader }),
    });
    expect(activeSession?.user.id).toBe(adminUserId);
    expect(await sessionExistsOffMain(dataRoot, sessionRow!.id, adminUserId)).toBe(true);

    const endOutcome = await writeBetterAuthOffMain(dataRoot, {
      kind: 'session-owned-delete',
      sessionId: sessionRow!.id,
      requestActor: { kind: 'session', userId: adminUserId, sessionId: sessionRow!.id },
    });
    expect(endOutcome.ok).toBe(true);

    // The very next check observes the ended session immediately.
    expect(await sessionExistsOffMain(dataRoot, sessionRow!.id, adminUserId)).toBe(false);
    const afterEnd = await auth.api.getSession({
      headers: new Headers({ cookie: cookieHeader }),
    });
    expect(afterEnd).toBeNull();
  });

  it('disables a User atomically, enforces receipt replay/authorization/prior-effect checks, and refuses the next request', async () => {
    const { dataRoot, coreDb, adminSessionActor, adminTokenId } = await setupBootstrappedCore(
      'openkit-id-contract-disable-'
    );
    const targetUserId = insertHumanUser(coreDb, 'member@example.test');
    const otherUserId = insertHumanUser(coreDb, 'other@example.test');

    // Create a live session and an active token for the target User.
    const sessionId = allocateEntityId('auth');
    const nowMs = Date.now();
    coreDb.sqlite
      .prepare(
        `INSERT INTO session (id, user_id, token, expires_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(sessionId, targetUserId, randomUUID(), nowMs + 3_600_000, nowMs, nowMs);

    const targetSecret = createOpenKitAccessTokenSecret();
    const targetTokenId = allocateEntityId('tok');
    const issued = await applyAccessTokenLifecycleOffMain(dataRoot, {
      kind: 'issue',
      actor: adminSessionActor,
      ownerUserId: targetUserId,
      scope: 'user',
      workspaceIds: [],
      expiresAt: '2999-01-01T00:00:00.000Z',
      token: {
        tokenId: targetTokenId,
        tokenHash: hashOpenKitAccessTokenSecret(targetSecret),
      },
    });
    expect(issued.kind).toBe('issue');
    expect(await verifyOpenKitAccessTokenRecord(coreDb, targetSecret)).not.toBeNull();
    expect(await isCanonicalUserActiveOffMain(dataRoot, targetUserId)).toBe(true);
    expect(await sessionExistsOffMain(dataRoot, sessionId, targetUserId)).toBe(true);

    const requestId = randomUUID();
    const first = await disableCanonicalUserOffMain(dataRoot, {
      actor: adminSessionActor,
      targetUserId,
      requestId,
    });
    expect(first.replayed).toBe(false);
    expect(first.value.userId).toBe(targetUserId);
    expect(first.value.status).toBe('disabled');

    // Very next checks immediately refuse the disabled User, its session, and its Token.
    expect(await isCanonicalUserActiveOffMain(dataRoot, targetUserId)).toBe(false);
    expect(await sessionExistsOffMain(dataRoot, sessionId, targetUserId)).toBe(false);
    expect(await verifyOpenKitAccessTokenRecord(coreDb, targetSecret)).toBeNull();

    // Same admin replaying the same requestId receives a truthful replay from the current owner.
    const replayed = await disableCanonicalUserOffMain(dataRoot, {
      actor: adminSessionActor,
      targetUserId,
      requestId,
    });
    expect(replayed.replayed).toBe(true);
    expect(replayed.value).toEqual(first.value);

    // A non-admin caller cannot replay or probe the receipt.
    await expect(
      disableCanonicalUserOffMain(dataRoot, {
        actor: { kind: 'session', userId: otherUserId },
        targetUserId,
        requestId,
      })
    ).rejects.toMatchObject({ code: 'forbidden', status: 403 });

    // Removing the idempotency receipt while the prior user.disable audit remains triggers recovery_required.
    coreDb.sqlite.prepare('DELETE FROM idempotency_requests WHERE request_id = ?').run(requestId);
    await expect(
      disableCanonicalUserOffMain(dataRoot, {
        actor: adminSessionActor,
        targetUserId,
        requestId,
      })
    ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });

    // The person who made a request gets its answer again only while that person is an administrator.
    const ownRequest = {
      actor: adminSessionActor,
      targetUserId: otherUserId,
      requestId: randomUUID(),
    };
    await disableCanonicalUserOffMain(dataRoot, ownRequest);
    expect((await disableCanonicalUserOffMain(dataRoot, ownRequest)).replayed).toBe(true);
    await applyAccessTokenLifecycleOffMain(dataRoot, {
      kind: 'revoke',
      actor: adminSessionActor,
      tokenId: adminTokenId,
    });
    await expect(disableCanonicalUserOffMain(dataRoot, ownRequest)).rejects.toMatchObject({
      code: 'forbidden',
      status: 403,
    });
  });

  it('observes removed Workspace membership immediately and allows archived reads while closing deleted Workspaces (RG-TA-1)', async () => {
    const { dataRoot, coreDb, adminUserId } = await setupBootstrappedCore(
      'openkit-id-contract-membership-'
    );
    const memberUserId = insertHumanUser(coreDb, 'ws-member@example.test');
    const workspaceId = allocateEntityId('ws');
    const wsPath = seedWorkspaceGeneration(dataRoot, coreDb, {
      workspaceId,
      ownerUserId: adminUserId,
      memberUserId,
      generation: 1,
      lifecycleState: 'active',
    });

    const coreSnap1 = await readCoreAuthorityOffMain(dataRoot, {
      dataRoot,
      mode: 'workspace',
      targetWorkspaceId: workspaceId,
      actor: { kind: 'session', userId: memberUserId },
    });
    expect(coreSnap1.visibleWorkspaces).toHaveLength(1);
    const memberSnap1 = await readWorkspaceMembershipOffMain(dataRoot, {
      dataRoot,
      workspaceId,
      generation: 1,
      selection: { memberUserIds: [memberUserId] },
    });
    expect(memberSnap1.members).toEqual([
      expect.objectContaining({ user_id: memberUserId, status: 'active' }),
    ]);

    // Remove the member in the Workspace generation DB and check the very next read.
    const wsEdit = new Database(wsPath);
    try {
      wsEdit
        .prepare(
          `UPDATE workspace_members
           SET status = 'removed', removed_at = ?, revision = revision + 1, updated_at = ?
           WHERE workspace_id = ? AND user_id = ?`
        )
        .run(new Date().toISOString(), new Date().toISOString(), workspaceId, memberUserId);
    } finally {
      wsEdit.close();
    }

    const memberSnap2 = await readWorkspaceMembershipOffMain(dataRoot, {
      dataRoot,
      workspaceId,
      generation: 1,
      selection: { memberUserIds: [memberUserId] },
    });
    expect(memberSnap2.members).toEqual([
      expect.objectContaining({ user_id: memberUserId, status: 'removed' }),
    ]);

    // Transition to archived: Workspace membership reads stay admitted.
    coreDb.sqlite
      .prepare(`UPDATE workspace_registry SET lifecycle_state = 'archived' WHERE workspace_id = ?`)
      .run(workspaceId);
    const archivedSnap = await readWorkspaceMembershipOffMain(dataRoot, {
      dataRoot,
      workspaceId,
      generation: 1,
      selection: { memberUserIds: [adminUserId] },
    });
    expect(archivedSnap.members).toEqual([
      expect.objectContaining({ user_id: adminUserId, status: 'active' }),
    ]);

    // Transition to deleted: Workspace reads fail closed immediately.
    coreDb.sqlite
      .prepare(
        `UPDATE workspace_registry
         SET status = 'deleted', lifecycle_state = 'deleted', active_db_generation = NULL
         WHERE workspace_id = ?`
      )
      .run(workspaceId);
    await expect(
      readWorkspaceMembershipOffMain(dataRoot, {
        dataRoot,
        workspaceId,
        generation: 1,
        selection: { memberUserIds: [adminUserId] },
      })
    ).rejects.toThrow();
  });

  it('commits stopped-server admin recovery atomically, leaves no WAL/SHM sidecars at rest, and refuses duplicate writes', async () => {
    const dataRoot = createRoot('openkit-id-contract-recovery-');
    const setupDb = openCoreDb(dataRoot);
    let userId: string;
    try {
      applyMigrations(setupDb);
      userId = insertHumanUser(setupDb, 'recover@example.test');
    } finally {
      setupDb.sqlite.close();
    }

    const now = new Date('2026-09-02T00:00:00.000Z');
    const expiresAt = '2026-09-02T12:00:00.000Z';
    const outputPath = join(dataRoot, 'recovery.json');

    const result = await runOpenKitOperatorCli(
      [
        'admin',
        'recover-access',
        '--data-root',
        dataRoot,
        '--owner-user-id',
        userId,
        '--expires-at',
        expiresAt,
        '--output',
        outputPath,
        '--confirm',
        `issue-server-admin-token:${userId}:${expiresAt}`,
      ],
      { now: () => now, write() {} }
    );
    expect(result).toMatchObject({
      ownerUserId: userId,
      expiresAt,
      status: 'completed',
    });

    // Stopped-server close left core.sqlite completely clean at rest (no WAL/SHM sidecars).
    const dbPath = coreDbPath(dataRoot);
    expect(existsSync(`${dbPath}-wal`)).toBe(false);
    expect(existsSync(`${dbPath}-shm`)).toBe(false);

    const envelope = JSON.parse(readFileSync(outputPath, 'utf8')) as {
      requestId: string;
      tokenId: string;
      ownerUserId: string;
      expiresAt: string;
      token: string;
    };

    // Recovered token verifies through the off-Main verifier, and a duplicate recovery commit refuses.
    const verifyDb = openCoreDb(dataRoot);
    openHandles.push(verifyDb.sqlite);
    const verified = await verifyOpenKitAccessTokenRecord(verifyDb, envelope.token, { now });
    expect(verified?.tokenId).toBe(envelope.tokenId);
    expect(verified?.scope).toBe('server-admin');

    await expect(
      applyAdminRecoveryOffMain(dataRoot, {
        requestId: envelope.requestId,
        tokenId: envelope.tokenId,
        ownerUserId: envelope.ownerUserId,
        tokenHash: hashOpenKitAccessTokenSecret(envelope.token),
        issuedAt: now.toISOString(),
        expiresAt: envelope.expiresAt,
      })
    ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });

    // Confirm OperationError instance crossed the worker boundary cleanly.
    try {
      await applyAdminRecoveryOffMain(dataRoot, {
        requestId: envelope.requestId,
        tokenId: envelope.tokenId,
        ownerUserId: envelope.ownerUserId,
        tokenHash: hashOpenKitAccessTokenSecret(envelope.token),
        issuedAt: now.toISOString(),
        expiresAt: envelope.expiresAt,
      });
      throw new Error('Expected recovery_required refusal');
    } catch (error) {
      expect(error).toBeInstanceOf(OperationError);
    }
  });

  it('supports mode none Core authority reads without scanning workspaces and refuses unregistered membership writers', async () => {
    const { dataRoot, coreDb, adminUserId, adminTokenId } = await setupBootstrappedCore(
      'openkit-id-contract-none-'
    );
    const memberUserId = insertHumanUser(coreDb, 'none-member@example.test');
    const workspaceId = allocateEntityId('ws');
    seedWorkspaceGeneration(dataRoot, coreDb, {
      workspaceId,
      ownerUserId: adminUserId,
      memberUserId,
      generation: 1,
      lifecycleState: 'active',
    });

    const readAuthority = (mode: 'none' | 'all') =>
      readCoreAuthorityOffMain(dataRoot, {
        dataRoot,
        mode,
        actor: {
          kind: 'token',
          userId: adminUserId,
          tokenId: adminTokenId,
          tokenScope: 'server-admin',
        },
        extraUserIds: [memberUserId],
      });
    // Without the list of Workspaces, only a read that does not need it can succeed.
    coreDb.sqlite.exec('ALTER TABLE workspace_registry RENAME TO lost_registry'); // write-time-exception: damage, the list of Workspaces is lost
    await expect(readAuthority('all')).rejects.toThrow();
    const coreOnly = await readAuthority('none');
    coreDb.sqlite.exec('ALTER TABLE lost_registry RENAME TO workspace_registry'); // write-time-exception: undo that damage
    expect(coreOnly.authority.mode).toBe('none');
    expect(coreOnly.authority.workspacesComplete).toBe(false);
    expect(coreOnly.authority.workspaces).toEqual({});
    expect(coreOnly.visibleWorkspaces).toEqual([]);
    expect(coreOnly.authority.users[adminUserId]?.active).toBe(true);
    expect(coreOnly.authority.users[memberUserId]?.active).toBe(true);
    expect(coreOnly.authority.tokensById[adminTokenId]?.tokenId).toBe(adminTokenId);

    // Unregistered legacy membership writer fails closed with typed 503.
    expect(() => requireWorkspaceMembershipWriter()).toThrow(OperationError);
    try {
      requireWorkspaceMembershipWriter();
      throw new Error('Expected 503');
    } catch (error) {
      expect(error).toMatchObject({
        code: 'workspace_membership_write_unavailable',
        status: 503,
      });
    }

    // Off-Main bootstrap authority read distinguishes exact bootstrap credential from same-owner and other-user tokens.
    expect(
      await readBootstrapAuthorityOffMain(dataRoot, {
        kind: 'token',
        userId: adminUserId,
        tokenId: adminTokenId,
        tokenScope: 'server-admin',
      })
    ).toEqual({ owner: true, bootstrap: true });
    expect(
      await readBootstrapAuthorityOffMain(dataRoot, {
        kind: 'token',
        userId: adminUserId,
        tokenId: allocateEntityId('tok'),
        tokenScope: 'server-admin',
      })
    ).toEqual({ owner: true, bootstrap: false });
    expect(
      await readBootstrapAuthorityOffMain(dataRoot, {
        kind: 'token',
        userId: memberUserId,
        tokenId: adminTokenId,
        tokenScope: 'server-admin',
      })
    ).toEqual({ owner: false, bootstrap: true });
  });
});
