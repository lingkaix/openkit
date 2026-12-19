import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import { prepareCommunicationOwner } from '../app.js';
import { createBetterAuth } from '../auth/better-auth.js';
import type { Actor } from '../auth/identity.js';
import { hasRegisteredWorkspaceMembershipReader } from '../auth/workspace-membership-context.js';
import {
  type ChannelServices,
  createChannelOperationImplementations,
  createCommunicationChannelServices,
} from '../channel-services.js';
import { createRuntimeConfigManager } from '../config/runtime-config.js';
import { FsStore } from '../lib/store.js';
import { createOperationEngine } from '../operation-invocation.js';
import { raiseRecordedPendingRequest } from '../runtime/pending-request-flow.js';
import type { PendingRequestRecord } from '../runtime/pending-requests.js';
import { FileStorageAdmission } from '../storage/artifacts/file-admission.js';
import type { CommunicationAttentionOwner } from '../storage/communication-attention.js';
import { communicationOwner } from '../storage/communication-owner.js';
import {
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from '../storage/control-store-worker-client.js';
import {
  admitDataRootForBoot,
  openAdmittedWorkspaceReadDb,
  openCoreDb,
  openWorkspaceDb,
} from '../storage/db.js';
import { applyMigrations, applyScopedMigrations } from '../storage/migrate.js';
import { createWorkspaceOperationImplementations } from '../workspace-operation-implementations.js';
import { createWorkspaceSharingOperationImplementations } from '../workspace-sharing-operations.js';
import { ensureLocalUser } from './local-user.js';

export interface NotificationMembershipFixture {
  readonly dataRoot: string;
  readonly ownerUserId: string;
  readonly ownerActor: Actor;
  readonly memberUserId: string;
  readonly memberEmail: string;
  readonly memberActor: Actor;
  readonly workspace: { readonly id: string; readonly name: string };
  readonly thread: { readonly id: string };
  readonly services: ChannelServices;
  readonly attention: CommunicationAttentionOwner;
  /** Enqueues under the Workspace lease, as `attentionRaised` does in production. */
  readonly enqueueAttention: CommunicationAttentionOwner['enqueue'];
  readonly raiseUserInputQuestion: (responsibleUserId: string) => Promise<PendingRequestRecord>;
  readonly invoke: ReturnType<
    typeof createOperationEngine<
      Pick<
        ReturnType<typeof createWorkspaceOperationImplementations> &
          ReturnType<typeof createWorkspaceSharingOperationImplementations> &
          ReturnType<typeof createChannelOperationImplementations>,
        | 'workspace.create'
        | 'workspace.invitation-create'
        | 'workspace.my-invitation-accept'
        | 'workspace.member-remove'
        | 'notification.list'
      >
    >
  >;
  dispose(): Promise<void>;
}

/**
 * Production Main-thread fixture for Row 51 (no synchronous membership reader registered):
 * exercises `attentionRaised` and `notification.list` against real Communication storage.
 */
export async function createNotificationMembershipFixture(): Promise<NotificationMembershipFixture> {
  if (hasRegisteredWorkspaceMembershipReader()) {
    throw new Error('Production Main-thread fixture must not register a synchronous reader.');
  }

  const dataRoot = mkdtempSync(join(tmpdir(), 'web-p3-notification-membership-'));
  mkdirSync(join(dataRoot, 'config'), { recursive: true });
  writeFileSync(
    join(dataRoot, 'config/server.jsonc'),
    JSON.stringify({ schemaVersion: 1, mode: 'server' })
  );
  await admitDataRootForBoot(dataRoot);
  const coreDb = openCoreDb(dataRoot, { freshInitialization: true });
  applyMigrations(coreDb);
  const fileAdmission = new FileStorageAdmission(dataRoot, () => 0n);
  const client = getControlStoreWorkerClient();
  client.setFileStorageAdmission(dataRoot, fileAdmission);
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
      name: 'Notification Member',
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

  const kernel = client.communicationKernel(coreDb);
  const provisioned = await client.provisionServerOwner(dataRoot, communicationOwner);
  if (provisioned.state !== 'ready') {
    throw new Error(`Expected communication owner provisioning ready, got ${provisioned.state}.`);
  }
  const communicationBinding = await prepareCommunicationOwner({
    coreDb,
    mode: 'server',
    kernel,
  });
  if (communicationBinding.state !== 'ready') {
    throw new Error(
      `Expected communication binding ready, got ${communicationBinding.state} (${communicationBinding.reason}).`
    );
  }

  const openedServices = createCommunicationChannelServices({
    coreDb,
    store,
    mode: 'server',
    openWorkspace: (workspaceId) => openAdmittedWorkspaceReadDb(dataRoot, workspaceId),
    invokePending: async () => {
      throw new Error('Pending invocation is unused in this witness.');
    },
    discordOwners: communicationBinding.value.owners,
  });
  if (openedServices.state !== 'ready') {
    throw new Error(`Expected channel services ready, got ${openedServices.state}.`);
  }
  const services = openedServices.value;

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
  const channelOps = createChannelOperationImplementations(services);

  const invoke = createOperationEngine(
    {
      'workspace.create': workspaceOps['workspace.create'],
      'workspace.invitation-create': sharingOps['workspace.invitation-create'],
      'workspace.my-invitation-accept': sharingOps['workspace.my-invitation-accept'],
      'workspace.member-remove': sharingOps['workspace.member-remove'],
      'notification.list': channelOps['notification.list'],
    },
    { coreDb, store, dataRoot }
  );

  const workspace = await invoke(
    'workspace.create',
    { name: 'Notification Workspace', requestId: randomUUID() },
    { kind: 'public', actor: ownerActor }
  );
  const thread = await store.createThread(workspace.id, 'Notice one');

  const raiseUserInputQuestion = async (
    responsibleUserId: string
  ): Promise<PendingRequestRecord> => {
    const questionThread = await store.createThread(workspace.id, `Notice ${randomUUID()}`);
    const turn = await store.createTurn(
      workspace.id,
      questionThread.id,
      'Raise the deterministic simulator question.',
      { kind: 'user', id: responsibleUserId },
      null,
      {}
    );
    const requestId = `ui_${randomUUID()}`;
    const itemId = allocateEntityId('it');
    const now = turn.startedAt ?? new Date().toISOString();
    const questions = [
      {
        id: 'tone',
        header: 'Tone',
        question: 'Which summary tone should the simulator use?',
        options: null,
        isOther: false,
        isSecret: false,
      },
    ];
    const requestItem = await store.createItem({
      id: itemId,
      owner: { kind: 'workspace', workspaceId: workspace.id },
      threadId: questionThread.id,
      turnId: turn.id,
      type: 'user-input-request',
      status: 'completed',
      responsibleUserId,
      userInputRequestId: requestId,
      prompt: 'Which summary tone should the simulator use?',
      questions,
      createdAt: now,
      completedAt: now,
    });
    const workspaceDb = openWorkspaceDb(dataRoot, workspace.id);
    applyScopedMigrations(workspaceDb);
    try {
      return await raiseRecordedPendingRequest(
        store,
        workspaceDb.sqlite,
        {
          workspaceId: workspace.id,
          threadId: questionThread.id,
          raisingTurnId: turn.id,
          responsibleUserId,
          now,
          requestId,
          requestItemId: itemId,
          requesterKind: 'person',
          kind: 'user-input',
          questions,
          questionDigest: `digest-${requestId}`,
        },
        requestItem
      );
    } finally {
      workspaceDb.sqlite.close();
    }
  };

  if (hasRegisteredWorkspaceMembershipReader()) {
    throw new Error('Fixture setup registered a synchronous membership reader.');
  }

  return {
    dataRoot,
    ownerUserId,
    ownerActor,
    memberUserId,
    memberEmail,
    memberActor,
    workspace: { id: workspace.id, name: workspace.name },
    thread: { id: thread.id },
    services,
    attention: communicationBinding.value.owners.attention,
    async enqueueAttention(input) {
      const { attention } = communicationBinding.value.owners;
      const leased = await attention.withWorkspace(input.source.workspaceId, () =>
        attention.enqueue(input)
      );
      return leased.state === 'ready' ? leased.value : leased;
    },
    raiseUserInputQuestion,
    invoke,
    async dispose() {
      await shutdownControlStoreWorkerClient();
      coreDb.sqlite.close();
      rmSync(dataRoot, { recursive: true, force: true });
    },
  };
}
