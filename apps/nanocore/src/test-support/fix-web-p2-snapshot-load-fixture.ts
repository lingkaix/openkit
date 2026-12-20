import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBetterAuth } from '../auth/better-auth.js';
import type { Actor } from '../auth/identity.js';
import { hasRegisteredWorkspaceMembershipReader } from '../auth/workspace-membership-context.js';
import { createRuntimeConfigManager } from '../config/runtime-config.js';
import { FsStore } from '../lib/store.js';
import { createOperationEngine } from '../operation-invocation.js';
import { FileStorageAdmission } from '../storage/artifacts/file-admission.js';
import {
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from '../storage/control-store-worker-client.js';
import { admitDataRootForBoot, openCoreDb } from '../storage/db.js';
import { applyMigrations } from '../storage/migrate.js';
import { createWorkspaceOperationImplementations } from '../workspace-operation-implementations.js';
import { createWorkspaceSharingOperationImplementations } from '../workspace-sharing-operations.js';
import { ensureLocalUser } from './local-user.js';

export interface SnapshotLoadListFixture {
  readonly dataRoot: string;
  readonly ownerActor: Actor;
  readonly memberActor: Actor;
  readonly outsiderActor: Actor;
  readonly memberUserId: string;
  readonly ownerWorkspace: { readonly id: string; readonly name: string };
  readonly sharedWorkspace: { readonly id: string; readonly name: string };
  readonly memberWorkspace: { readonly id: string; readonly name: string };
  readonly invoke: ReturnType<
    typeof createOperationEngine<
      Pick<
        ReturnType<typeof createWorkspaceOperationImplementations> &
          ReturnType<typeof createWorkspaceSharingOperationImplementations>,
        | 'workspace.create'
        | 'workspace.list'
        | 'workspace.invitation-create'
        | 'workspace.my-invitation-accept'
        | 'workspace.member-remove'
      >
    >
  >;
  closeMainCoreDb(): void;
  dispose(): Promise<void>;
}

/**
 * Production Main-thread fixture for testing `workspace.list` snapshot-load interleaves without
 * importing `workspace-membership-native.ts` or registering a synchronous Main membership reader.
 */
export async function createSnapshotLoadListFixture(): Promise<SnapshotLoadListFixture> {
  if (hasRegisteredWorkspaceMembershipReader()) {
    throw new Error('Production Main-thread fixture must not register a synchronous reader.');
  }

  const dataRoot = mkdtempSync(join(tmpdir(), 'fix-web-p2-snapshot-load-'));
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

  const memberEmail = `member-${randomUUID()}@example.invalid`;
  const memberSignup = await auth.api.signUpEmail({
    body: {
      email: memberEmail,
      password: 'Password123!',
      name: 'Workspace Member',
    },
  });
  const outsiderSignup = await auth.api.signUpEmail({
    body: {
      email: `outsider-${randomUUID()}@example.invalid`,
      password: 'Password123!',
      name: 'Workspace Outsider',
    },
  });
  const memberUserId = memberSignup.user.id;
  const outsiderUserId = outsiderSignup.user.id;

  const ownerSession = await authContext.internalAdapter.createSession(ownerUserId);
  const memberSession = await authContext.internalAdapter.createSession(memberUserId);
  const outsiderSession = await authContext.internalAdapter.createSession(outsiderUserId);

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
  const invoke = createOperationEngine(
    {
      'workspace.create': workspaceOps['workspace.create'],
      'workspace.list': workspaceOps['workspace.list'],
      'workspace.invitation-create': sharingOps['workspace.invitation-create'],
      'workspace.my-invitation-accept': sharingOps['workspace.my-invitation-accept'],
      'workspace.member-remove': sharingOps['workspace.member-remove'],
    },
    { coreDb, store, dataRoot }
  );

  const ownerActor: Actor = { kind: 'session', userId: ownerUserId, sessionId: ownerSession!.id };
  const memberActor: Actor = {
    kind: 'session',
    userId: memberUserId,
    sessionId: memberSession!.id,
  };
  const outsiderActor: Actor = {
    kind: 'session',
    userId: outsiderUserId,
    sessionId: outsiderSession!.id,
  };

  const ownerWorkspace = await invoke(
    'workspace.create',
    { name: 'Owner Private Workspace', requestId: randomUUID() },
    { kind: 'public', actor: ownerActor }
  );
  const sharedWorkspace = await invoke(
    'workspace.create',
    { name: 'Owner Shared Workspace', requestId: randomUUID() },
    { kind: 'public', actor: ownerActor }
  );
  const memberWorkspace = await invoke(
    'workspace.create',
    { name: 'Member Personal Workspace', requestId: randomUUID() },
    { kind: 'public', actor: memberActor }
  );

  const invited = await invoke(
    'workspace.invitation-create',
    {
      workspaceId: sharedWorkspace.id,
      inviteeEmail: memberEmail,
      requestId: randomUUID(),
    },
    { kind: 'public', actor: ownerActor }
  );
  const accepted = await invoke(
    'workspace.my-invitation-accept',
    {
      invitationId: invited.invitation.invitationId,
      expectedRevision: invited.invitation.revision,
      requestId: randomUUID(),
    },
    { kind: 'public', actor: memberActor }
  );
  if (accepted.invitation.effectiveStatus !== 'accepted') {
    throw new Error(`Expected invitation acceptance, got ${accepted.invitation.effectiveStatus}.`);
  }
  if (hasRegisteredWorkspaceMembershipReader()) {
    throw new Error('Workspace creation or invitation registered a synchronous membership reader.');
  }

  const closeMainCoreDb = () => {
    coreDb.sqlite.close();
  };

  return {
    dataRoot,
    ownerActor,
    memberActor,
    outsiderActor,
    memberUserId,
    ownerWorkspace,
    sharedWorkspace,
    memberWorkspace,
    invoke,
    closeMainCoreDb,
    async dispose() {
      await shutdownControlStoreWorkerClient();
      closeMainCoreDb();
      rmSync(dataRoot, { recursive: true, force: true });
    },
  };
}
