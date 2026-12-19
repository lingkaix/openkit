import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createOpenKitAccessTokenRecord,
  revokeOpenKitAccessTokenRecord,
} from '../../auth/access-token-store.js';
import { createBetterAuth } from '../../auth/better-auth.js';
import type { Actor } from '../../auth/identity.js';
import { hasRegisteredWorkspaceMembershipReader } from '../../auth/workspace-membership-context.js';
import { createRuntimeConfigManager } from '../../config/runtime-config.js';
import { createTaskConversationOperationImplementations } from '../../conversation-operation-implementations.js';
import { FsStore } from '../../lib/store.js';
import { createOperationEngine } from '../../operation-invocation.js';
import { raiseRecordedPendingRequest } from '../../runtime/pending-request-flow.js';
import { testEntityId } from '../../test-support/entity-ids.js';
import { ensureLocalUser } from '../../test-support/local-user.js';
import { createWorkspaceOperationImplementations } from '../../workspace-operation-implementations.js';
import { createWorkspaceSharingOperationImplementations } from '../../workspace-sharing-operations.js';
import { FileStorageAdmission } from '../artifacts/file-admission.js';
import {
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from '../control-store-worker-client.js';
import {
  admitDataRootForBoot,
  openAdmittedWorkspaceReadDb,
  openCoreDb,
  openWorkspaceDb,
} from '../db.js';
import { applyMigrations, applyScopedMigrations } from '../migrate.js';

export interface AttentionListDeploymentAdminLossFixture {
  readonly workspaceId: string;
  readonly memberActor: Actor;
  readonly dualRoleActor: Actor;
  readonly memberRowId: string;
  readonly adminRowId: string;
  listAttention(actor: Actor): Promise<{ items: { id: string }[] }>;
  revokeDeploymentAdmin(): void;
  dispose(): Promise<void>;
}

/**
 * Server-mode Workspace member who is also a deployment administrator, with one member-owned
 * approval row and one foreign approval row that projection includes only while deployment-admin
 * authority is current.
 */
export async function createAttentionListDeploymentAdminLossFixture(): Promise<AttentionListDeploymentAdminLossFixture> {
  if (hasRegisteredWorkspaceMembershipReader()) {
    throw new Error('Production Main-thread fixture must not register a synchronous reader.');
  }

  const dataRoot = mkdtempSync(join(tmpdir(), 'attention-list-deployment-admin-loss-'));
  mkdirSync(join(dataRoot, 'config'), { recursive: true });
  writeFileSync(
    join(dataRoot, 'config/server.jsonc'),
    JSON.stringify({ schemaVersion: 1, mode: 'server' })
  );
  await admitDataRootForBoot(dataRoot);
  const coreDb = openCoreDb(dataRoot, { freshInitialization: true });
  applyMigrations(coreDb);
  const fileAdmission = new FileStorageAdmission(dataRoot, () => 0n);
  getControlStoreWorkerClient().setFileStorageAdmission(dataRoot, fileAdmission);
  const runtimeConfigManager = createRuntimeConfigManager({ dataRoot });
  const store = new FsStore({ dataRoot });

  const ownerUserId = ensureLocalUser(coreDb);
  const auth = createBetterAuth(coreDb, {
    openKitConfig: { auth: { signup: { enabled: true } } },
    env: {},
  });
  const authContext = await auth.$context;
  const callerEmail = `caller-${randomUUID()}@example.invalid`;
  const callerSignup = await auth.api.signUpEmail({
    body: { email: callerEmail, password: 'Password123!', name: 'Dual Role Member' },
  });
  const foreignEmail = `foreign-${randomUUID()}@example.invalid`;
  const foreignSignup = await auth.api.signUpEmail({
    body: { email: foreignEmail, password: 'Password123!', name: 'Foreign Responsible' },
  });
  const callerUserId = callerSignup.user.id;
  const foreignUserId = foreignSignup.user.id;
  const ownerSession = await authContext.internalAdapter.createSession(ownerUserId);
  const callerSession = await authContext.internalAdapter.createSession(callerUserId);
  const ownerActor: Actor = { kind: 'session', userId: ownerUserId, sessionId: ownerSession!.id };
  const memberActor: Actor = {
    kind: 'session',
    userId: callerUserId,
    sessionId: callerSession!.id,
  };
  const adminToken = createOpenKitAccessTokenRecord(coreDb, {
    expiresAt: '2999-01-01T00:00:00.000Z',
    ownerUserId: callerUserId,
    scope: 'server-admin',
    workspaceIds: [],
  });
  const dualRoleActor: Actor = { ...memberActor, adminTokenId: adminToken.tokenId };

  const inflightCommands = new WeakMap();
  const workspaceOps = createWorkspaceOperationImplementations({
    coreDb,
    store,
    inflightCommands,
    fileAdmission,
    runtimeConfigManager,
  });
  const sharingOps = createWorkspaceSharingOperationImplementations({
    coreDb,
    store,
    inflightCommands,
  });
  const conversationOps = createTaskConversationOperationImplementations({
    coreDb,
    store,
    repositoryWorkspaceDb: (workspaceId) => openAdmittedWorkspaceReadDb(dataRoot, workspaceId),
  });
  const invoke = createOperationEngine(
    {
      'workspace.create': workspaceOps['workspace.create'],
      'workspace.invitation-create': sharingOps['workspace.invitation-create'],
      'workspace.my-invitation-accept': sharingOps['workspace.my-invitation-accept'],
      'attention.list': conversationOps['attention.list'],
    },
    { coreDb, store, dataRoot }
  );

  await invoke(
    'workspace.create',
    { name: 'Caller Personal Workspace', requestId: randomUUID() },
    { kind: 'public', actor: memberActor }
  );
  const shared = await invoke(
    'workspace.create',
    { name: 'Shared Attention Workspace', requestId: randomUUID() },
    { kind: 'public', actor: ownerActor }
  );
  const invitation = await invoke(
    'workspace.invitation-create',
    { workspaceId: shared.id, inviteeEmail: callerEmail, requestId: randomUUID() },
    { kind: 'public', actor: ownerActor }
  );
  const accepted = await invoke(
    'workspace.my-invitation-accept',
    {
      invitationId: invitation.invitation.invitationId,
      expectedRevision: invitation.invitation.revision,
      requestId: randomUUID(),
    },
    { kind: 'public', actor: memberActor }
  );
  if (accepted.invitation.effectiveStatus !== 'accepted') {
    throw new Error(`Expected invitation acceptance, got ${accepted.invitation.effectiveStatus}.`);
  }

  const now = new Date().toISOString();
  const thread = await store.createThread(shared.id, 'Shared attention thread');
  const memberRequestId = 'ap_member_owned_attention';
  const adminRequestId = 'ap_admin_projected_attention';
  const workspaceDb = openWorkspaceDb(dataRoot, shared.id);
  applyScopedMigrations(workspaceDb);
  try {
    const memberTurn = await store.createTurn(shared.id, thread.id, 'Member approval', {
      kind: 'user',
      id: callerUserId,
    });
    await raiseRecordedPendingRequest(store, workspaceDb.sqlite, {
      requestId: memberRequestId,
      workspaceId: shared.id,
      threadId: thread.id,
      raisingTurnId: memberTurn.id,
      requestItemId: testEntityId('it', 'member-owned-attention'),
      kind: 'approval',
      requesterKind: 'person',
      responsibleUserId: callerUserId,
      approval: {
        kind: 'permission',
        title: 'Member-owned approval',
        description: 'Visible to the responsible Workspace member.',
      },
      now,
    });
    await store.completeTurn(memberTurn.id, { status: 'completed', completedAt: now });
    const foreignTurn = await store.createTurn(shared.id, thread.id, 'Foreign approval', {
      kind: 'user',
      id: foreignUserId,
    });
    await raiseRecordedPendingRequest(store, workspaceDb.sqlite, {
      requestId: adminRequestId,
      workspaceId: shared.id,
      threadId: thread.id,
      raisingTurnId: foreignTurn.id,
      requestItemId: testEntityId('it', 'admin-projected-attention'),
      kind: 'approval',
      requesterKind: 'person',
      responsibleUserId: foreignUserId,
      approval: {
        kind: 'permission',
        title: 'Foreign approval',
        description: 'Projected only while deployment-admin authority is current.',
      },
      now,
    });
    await store.completeTurn(foreignTurn.id, { status: 'completed', completedAt: now });
  } finally {
    workspaceDb.sqlite.close();
  }

  if (hasRegisteredWorkspaceMembershipReader()) {
    throw new Error('Fixture setup registered a synchronous membership reader.');
  }

  return {
    workspaceId: shared.id,
    memberActor,
    dualRoleActor,
    memberRowId: `approval:${memberRequestId}`,
    adminRowId: `approval:${adminRequestId}`,
    listAttention(actor) {
      return invoke('attention.list', { workspaceId: shared.id }, { kind: 'public', actor });
    },
    revokeDeploymentAdmin() {
      const revoked = revokeOpenKitAccessTokenRecord(coreDb, adminToken.tokenId);
      if (revoked?.status !== 'revoked') {
        throw new Error('Deployment-admin token did not revoke.');
      }
    },
    async dispose() {
      await shutdownControlStoreWorkerClient();
      coreDb.sqlite.close();
      rmSync(dataRoot, { recursive: true, force: true });
    },
  };
}
