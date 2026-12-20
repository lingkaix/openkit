import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PurgeWorkerEnvironmentRequestSchema } from '@openkit/app-api-schemas';
import { allocateEntityId } from '@openkit/protocol';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { openAdmittedTestNanoHost } from '../test-support/admitted-nanohost.js';
import { createTestCoreDb, createTestStore, disposeTestStore } from '../test-support/store.js';
import { signInTestUser } from '../test-support/user-session.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { createPlacementTestAccount } from '../test-support/workspace-membership-location.js';
import { createWorkerEnvironmentOperations } from '../worker-environments/worker-environment-operations.js';
import {
  createOpenKitAccessTokenRecord,
  resolveSessionDeploymentAdminTokenId,
  revokeOpenKitAccessTokenRecord,
} from './access-token-store.js';
import { verifyOpenKitAccessTokenRecord } from './access-token-verification.js';
import type { Actor } from './identity.js';
import {
  evaluateProductAuthorization,
  isWorkspaceOperationAuthorized,
} from './operation-authorizer.js';

async function administrationFixture() {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-technical-administration-'));
  const coreDb = createTestCoreDb(dataRoot);
  onTestFinished(() => disposeTestStore(dataRoot, coreDb));
  const store = createTestStore({ dataRoot });
  const { userId } = createPlacementTestAccount(coreDb);
  const member = createPlacementTestAccount(coreDb);
  const { id: workspaceId } = await store.createWorkspace('Technical administration');
  recordWorkspaceOwnerMembership({
    coreDb,
    ownerUserId: userId,
    memberUserIds: [member.userId],
    workspaceId,
  });
  const { owner } = (await openAdmittedTestNanoHost(coreDb)).value;
  const operations = createWorkerEnvironmentOperations({
    coreDb,
    store,
    readNanoHost: (query, params, signal) => owner.readSnapshot(query, params, signal),
    runtimeEffects: {
      inspectImage: vi.fn(),
      prepareImage: vi.fn(),
      recoverImageEffect: vi.fn(),
      inspectStorage: vi.fn(),
      purgeStorage: vi.fn(),
    },
  });
  const issued = createOpenKitAccessTokenRecord(coreDb, {
    ownerUserId: userId,
    scope: 'server-admin',
    workspaceIds: [],
    expiresAt: '2099-01-01T00:00:00.000Z',
  });
  const verified = await verifyOpenKitAccessTokenRecord(coreDb, issued.secret);
  if (!verified) throw new Error('Administrator Token verification failed.');
  const token: Actor = {
    kind: 'token',
    userId: verified.ownerUserId,
    tokenId: verified.tokenId,
    tokenScope: verified.scope,
  };
  const signIn = async (id: string): Promise<Actor> => {
    const { actor } = await signInTestUser(coreDb, id);
    const adminTokenId = resolveSessionDeploymentAdminTokenId(coreDb, id);
    return adminTokenId ? { ...actor, adminTokenId } : actor;
  };
  const list = (actor: Actor) => operations.list({ actor, workspaceId }, { limit: 1 });
  const storageRef = allocateEntityId('wst');
  const purge = (actor: Actor) =>
    operations.purge(
      { actor, workspaceId },
      PurgeWorkerEnvironmentRequestSchema.parse({
        requestId: randomUUID(),
        storageRef,
        expectedRevision: 1,
        confirmation: `purge-worker-environment:${storageRef}:1`,
      })
    );
  return {
    coreDb,
    workspaceId,
    token,
    tokenId: issued.tokenId,
    signIn,
    memberId: member.userId,
    list,
    purge,
  };
}

describe('A-POL-60 — server technical administration', () => {
  it.each(['Token', 'AuthSession'])(
    'allows the requesting User’s current administrator %s',
    async (kind) => {
      const f = await administrationFixture();
      const actor = kind === 'Token' ? f.token : await f.signIn(f.token.userId);
      if (kind === 'AuthSession') expect(actor.adminTokenId).toBe(f.tokenId);
      expect(
        evaluateProductAuthorization(
          f.coreDb,
          actor,
          { kind: 'server' },
          'workspace.configure',
          true
        ).effect
      ).toBe('allow');
      await expect(f.list(actor)).resolves.toEqual({ items: [], nextCursor: null });
    }
  );

  it('refuses a current Workspace member even on their own Workspace', async () => {
    const f = await administrationFixture();
    const member = await f.signIn(f.memberId);
    expect(
      isWorkspaceOperationAuthorized(f.coreDb, member, f.workspaceId, {
        mutating: false,
        policyOperation: 'workspace.read',
      })
    ).toBe(true);
    await expect(f.list(member)).rejects.toMatchObject({ code: 'workspace_access_denied' });
  });

  it('refuses a Workspace member’s exact purge confirmation without administrator authority', async () => {
    const f = await administrationFixture();
    const member = await f.signIn(f.memberId);
    expect(member.adminTokenId).toBeUndefined();
    await expect(f.purge(member)).rejects.toMatchObject({ code: 'workspace_access_denied' });
  });

  it('rechecks the administrator Token behind a confirming Workspace owner’s AuthSession', async () => {
    const f = await administrationFixture();
    const session = await f.signIn(f.token.userId);
    // The empty fixture has no storage to destroy. Only an administrator can reach the lookup.
    await expect(f.purge(session)).rejects.toMatchObject({ code: 'not_found' });
    expect(revokeOpenKitAccessTokenRecord(f.coreDb, f.tokenId)?.status).toBe('revoked');
    expect(
      isWorkspaceOperationAuthorized(f.coreDb, session, f.workspaceId, {
        mutating: true,
        policyOperation: 'workspace.configure',
      })
    ).toBe(true);
    await expect(f.purge(session)).rejects.toMatchObject({ code: 'workspace_access_denied' });
  });

  it('refuses the same administrator Token after revocation', async () => {
    const f = await administrationFixture();
    await expect(f.list(f.token)).resolves.toEqual({ items: [], nextCursor: null });
    expect(revokeOpenKitAccessTokenRecord(f.coreDb, f.tokenId)?.status).toBe('revoked');
    await expect(f.list(f.token)).rejects.toMatchObject({ code: 'workspace_access_denied' });
  });
});
