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

export interface WorkspaceSummary {
  readonly id: string;
  readonly name: string;
}

export interface LaterBatchListFixture {
  readonly dataRoot: string;
  readonly ownerActor: Actor;
  readonly memberActor: Actor;
  readonly memberUserId: string;
  readonly workspaces: readonly WorkspaceSummary[];
  readonly laterBatchWorkspace: WorkspaceSummary;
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
  dispose(): Promise<void>;
}

/**
 * Production Main-thread fixture with 5 active Workspaces (forcing a 4 + 1 notebook preparation
 * batch split in `workspace.list`) and zero registered synchronous membership reader.
 */
export async function createLaterBatchListFixture(options: {
  readonly joinMemberToAll: boolean;
}): Promise<LaterBatchListFixture> {
  if (hasRegisteredWorkspaceMembershipReader()) {
    throw new Error('Production Main-thread fixture must not register a synchronous reader.');
  }

  const dataRoot = mkdtempSync(join(tmpdir(), 'cr-membership-later-batch-'));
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
      name: 'Later Batch Member',
    },
  });
  const memberUserId = memberSignup.user.id;

  const ownerSession = await authContext.internalAdapter.createSession(ownerUserId);
  const memberSession = await authContext.internalAdapter.createSession(memberUserId);

  const ownerActor: Actor = { kind: 'session', userId: ownerUserId, sessionId: ownerSession!.id };
  const memberActor: Actor = {
    kind: 'session',
    userId: memberUserId,
    sessionId: memberSession!.id,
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

  const created: WorkspaceSummary[] = [];
  for (let index = 1; index <= 5; index += 1) {
    const workspace = await invoke(
      'workspace.create',
      { name: `Later Batch Workspace ${index}`, requestId: randomUUID() },
      { kind: 'public', actor: ownerActor }
    );
    created.push({ id: workspace.id, name: workspace.name });
  }

  const workspaces = created.slice().sort((left, right) => left.id.localeCompare(right.id));
  const laterBatchWorkspace = workspaces[4]!;

  const toJoin = options.joinMemberToAll ? workspaces : [laterBatchWorkspace];
  for (const workspace of toJoin) {
    const invited = await invoke(
      'workspace.invitation-create',
      {
        workspaceId: workspace.id,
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
      throw new Error(
        `Expected invitation acceptance, got ${accepted.invitation.effectiveStatus}.`
      );
    }
  }

  if (hasRegisteredWorkspaceMembershipReader()) {
    throw new Error('Fixture setup registered a synchronous membership reader.');
  }

  return {
    dataRoot,
    ownerActor,
    memberActor,
    memberUserId,
    workspaces,
    laterBatchWorkspace,
    invoke,
    async dispose() {
      await shutdownControlStoreWorkerClient();
      coreDb.sqlite.close();
      rmSync(dataRoot, { recursive: true, force: true });
    },
  };
}
