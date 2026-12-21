import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBetterAuth } from '../auth/better-auth.js';
import type { Actor } from '../auth/identity.js';
import { hasRegisteredWorkspaceMembershipReader } from '../auth/workspace-membership-context.js';
import { createRuntimeConfigManager } from '../config/runtime-config.js';
import { createTaskConversationOperationImplementations } from '../conversation-operation-implementations.js';
import { FsStore } from '../lib/store.js';
import { createOperationEngine } from '../operation-invocation.js';
import { FileStorageAdmission } from '../storage/artifacts/file-admission.js';
import {
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from '../storage/control-store-worker-client.js';
import { admitDataRootForBoot, openAdmittedWorkspaceReadDb, openCoreDb } from '../storage/db.js';
import { applyMigrations } from '../storage/migrate.js';
import { createWorkspaceOperationImplementations } from '../workspace-operation-implementations.js';
import { createWorkspaceSharingOperationImplementations } from '../workspace-sharing-operations.js';
import { ensureLocalUser } from './local-user.js';

export interface KeyedMembershipFixture {
  readonly dataRoot: string;
  readonly ownerUserId: string;
  readonly ownerActor: Actor;
  readonly callerUserId: string;
  readonly callerEmail: string;
  readonly callerActor: Actor;
  readonly otherMemberUserId: string;
  readonly otherMemberEmail: string;
  readonly otherMemberActor: Actor;
  readonly outsiderUserId: string;
  readonly outsiderEmail: string;
  readonly personalWorkspace: { readonly id: string; readonly name: string };
  readonly createSharedWorkspace: (
    name: string
  ) => Promise<{ readonly id: string; readonly name: string }>;
  readonly inviteUser: (
    workspaceId: string,
    inviteeEmail: string
  ) => Promise<{ readonly invitationId: string; readonly revision: number }>;
  readonly acceptInvitation: (
    actor: Actor,
    invitation: { readonly invitationId: string; readonly revision: number }
  ) => Promise<void>;
  readonly invoke: ReturnType<
    typeof createOperationEngine<
      Pick<
        ReturnType<typeof createWorkspaceOperationImplementations> &
          ReturnType<typeof createWorkspaceSharingOperationImplementations> &
          ReturnType<typeof createTaskConversationOperationImplementations>,
        | 'workspace.create'
        | 'workspace.member-list'
        | 'workspace.invitation-list'
        | 'workspace.invitation-create'
        | 'workspace.invitation-preview'
        | 'workspace.my-invitation-accept'
        | 'workspace.my-invitation-decline'
        | 'workspace.member-remove'
        | 'attention.list'
      >
    >
  >;
  dispose(): Promise<void>;
}

/**
 * Production Main-thread fixture without any registered synchronous membership reader so every
 * public keyed read exercises `withWorkerWorkspaceMembership` and `runWithWorkspaceMembershipContext`.
 */
export async function createKeyedMembershipFixture(
  callerExpiresAt?: Date
): Promise<KeyedMembershipFixture> {
  if (hasRegisteredWorkspaceMembershipReader()) {
    throw new Error('Production Main-thread fixture must not register a synchronous reader.');
  }

  const dataRoot = mkdtempSync(join(tmpdir(), 'fix-web-p2-keyed-reads-'));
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
    body: { email: callerEmail, password: 'Password123!', name: 'Caller Member' },
  });
  const otherMemberEmail = `other-${randomUUID()}@example.invalid`;
  const otherMemberSignup = await auth.api.signUpEmail({
    body: { email: otherMemberEmail, password: 'Password123!', name: 'Other Member' },
  });
  const outsiderEmail = `outsider-${randomUUID()}@example.invalid`;
  const outsiderSignup = await auth.api.signUpEmail({
    body: { email: outsiderEmail, password: 'Password123!', name: 'Pending Invitee' },
  });

  const callerUserId = callerSignup.user.id;
  const otherMemberUserId = otherMemberSignup.user.id;
  const outsiderUserId = outsiderSignup.user.id;

  const ownerSession = await authContext.internalAdapter.createSession(ownerUserId);
  const callerSession = await authContext.internalAdapter.createSession(
    callerUserId,
    false,
    callerExpiresAt && { expiresAt: callerExpiresAt },
    !!callerExpiresAt
  );
  const otherMemberSession = await authContext.internalAdapter.createSession(otherMemberUserId);

  const ownerActor: Actor = { kind: 'session', userId: ownerUserId, sessionId: ownerSession!.id };
  const callerActor: Actor = {
    kind: 'session',
    userId: callerUserId,
    sessionId: callerSession!.id,
  };
  const otherMemberActor: Actor = {
    kind: 'session',
    userId: otherMemberUserId,
    sessionId: otherMemberSession!.id,
  };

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
      'workspace.member-list': sharingOps['workspace.member-list'],
      'workspace.invitation-list': sharingOps['workspace.invitation-list'],
      'workspace.invitation-create': sharingOps['workspace.invitation-create'],
      'workspace.invitation-preview': sharingOps['workspace.invitation-preview'],
      'workspace.my-invitation-accept': sharingOps['workspace.my-invitation-accept'],
      'workspace.my-invitation-decline': sharingOps['workspace.my-invitation-decline'],
      'workspace.member-remove': sharingOps['workspace.member-remove'],
      'attention.list': conversationOps['attention.list'],
    },
    { coreDb, store, dataRoot }
  );

  const personalWorkspace = await invoke(
    'workspace.create',
    { name: 'Caller Personal Workspace', requestId: randomUUID() },
    { kind: 'public', actor: callerActor }
  );

  const createSharedWorkspace = (name: string) =>
    invoke(
      'workspace.create',
      { name, requestId: randomUUID() },
      { kind: 'public', actor: ownerActor }
    );

  const inviteUser = async (workspaceId: string, inviteeEmail: string) => {
    const created = await invoke(
      'workspace.invitation-create',
      { workspaceId, inviteeEmail, requestId: randomUUID() },
      { kind: 'public', actor: ownerActor }
    );
    return {
      invitationId: created.invitation.invitationId,
      revision: created.invitation.revision,
    };
  };

  const acceptInvitation = async (
    actor: Actor,
    invitation: { readonly invitationId: string; readonly revision: number }
  ) => {
    const accepted = await invoke(
      'workspace.my-invitation-accept',
      {
        invitationId: invitation.invitationId,
        expectedRevision: invitation.revision,
        requestId: randomUUID(),
      },
      { kind: 'public', actor }
    );
    if (accepted.invitation.effectiveStatus !== 'accepted') {
      throw new Error(
        `Expected invitation acceptance, got ${accepted.invitation.effectiveStatus}.`
      );
    }
  };

  if (hasRegisteredWorkspaceMembershipReader()) {
    throw new Error('Fixture setup registered a synchronous membership reader.');
  }

  return {
    dataRoot,
    ownerUserId,
    ownerActor,
    callerUserId,
    callerEmail,
    callerActor,
    otherMemberUserId,
    otherMemberEmail,
    otherMemberActor,
    outsiderUserId,
    outsiderEmail,
    personalWorkspace,
    createSharedWorkspace,
    inviteUser,
    acceptInvitation,
    invoke,
    async dispose() {
      await shutdownControlStoreWorkerClient();
      coreDb.sqlite.close();
      rmSync(dataRoot, { recursive: true, force: true });
    },
  };
}
