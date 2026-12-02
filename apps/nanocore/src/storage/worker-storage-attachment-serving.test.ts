import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { prepareNanoHostOwner } from '../app.js';
import {
  createSchedulerExecutionAttempt,
  requireSchedulerExecutionAttempt,
} from '../runtime/execution-attempt-records.js';
import { getNanoHostRuntimeTarget } from '../runtime/nanohost-runtime-target-records.js';
import {
  type AdmittedWorkerStorageAttachment,
  activateWorkerStorageAttachment,
  admitWorkerStorageContributor,
  createAndReserveWorkerStorageAttachment,
  getWorkerStorageBinding,
  reserveWorkerStorageAttachment,
} from '../runtime/worker-storage-bindings.js';
import { openAdmittedTestNanoHost } from '../test-support/admitted-nanohost.js';
import { createDemoStore, DEMO_THREAD_ID, DEMO_WORKSPACE_ID } from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { createTestQueueEntry } from '../test-support/scheduler-admissions.js';
import { openTestNativeWorkspace } from '../test-support/store.js';
import { recordWorkspaceOwnerMembership } from '../workspace-membership.js';
import {
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from './control-store-worker-client.js';
import { openCoreDb, openWorkspaceDb } from './db.js';
import { readDataRootLayoutMarker } from './fs-layout.js';
import { applyMigrations, applyScopedMigrations } from './migrate.js';
import { transitionAdmittedNanoHostRuntimeTarget } from './nanohost-transport-owner.js';

// CARRIED(t-release-min): Worker storage original placement requires qualified release proof.
it.skipIf(process.env.OPENKIT_CARRIED_T_RELEASE_MIN !== '1')(
  'posts ordinary attachments to the admitted Native CAS under current storage authority',
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'openkit-serving-storage-attachment-'));
    const core = openCoreDb(root);
    let closeReader: (() => void) | undefined;
    onTestFinished(async () => {
      closeReader?.();
      await shutdownControlStoreWorkerClient();
      core.sqlite.close();
      rmSync(root, { recursive: true, force: true });
    });
    applyMigrations(core);
    const first = await openAdmittedTestNanoHost(core);
    const read = await getControlStoreWorkerClient().openServerOwnerReadDb(root, 'nanohost');
    closeReader = () => {
      if (read.open) read.close();
    };
    const storage = await prepareNanoHostOwner(core, {
      enabled: () => true,
      verifyStorageBinding: (input) => input.kind === 'release',
    });
    expect(storage.state).toBe('ready');
    if (storage.state !== 'ready') throw new Error('Native storage fixture is unavailable.');
    const { deploymentId } = readDataRootLayoutMarker(root);
    const placement = { targetId: 'fixture-target', identityId: 'fixture-host', deploymentId };
    const now = '2026-11-21T00:00:00.000Z';
    await expect(
      transitionAdmittedNanoHostRuntimeTarget(first.value, {
        kind: 'allocate',
        ...placement,
        observedAt: now,
      })
    ).resolves.toMatchObject({ state: 'ready' });
    await expect(
      transitionAdmittedNanoHostRuntimeTarget(first.value, {
        kind: 'ready',
        ...placement,
        observedAt: now,
        connectionGeneration: 1,
        ready: true,
        freshEmpty: true,
        predecessorFenced: true,
        physicalEpoch: testEntityId('hepoch', 'epoch-a'),
      })
    ).resolves.toMatchObject({ state: 'ready' });
    const target = getNanoHostRuntimeTarget({ sqlite: read }, placement.targetId)!;
    await createDemoStore({ dataRoot: root });
    const workspaceId = DEMO_WORKSPACE_ID;
    const threadId = DEMO_THREAD_ID;
    const siblingThreadId = testEntityId('th', 'attachment-sibling');
    const responsibleUserId = ensureLocalUser(core);
    recordWorkspaceOwnerMembership({ coreDb: core, workspaceId, ownerUserId: responsibleUserId });
    const workspace = openWorkspaceDb(root, workspaceId);
    applyScopedMigrations(workspace);
    await openTestNativeWorkspace(workspace);
    // The admitted writer opens this Workspace itself. A second handle is a duplicate physical database.
    workspace.sqlite.close();
    const entry = await createTestQueueEntry(core, {
      workspaceId,
      threadId,
      backendId: 'nanohost',
      queueEntryId: 'attachment-fixture',
      requestedAgentId: 'agent_worker',
      triggerActor: { kind: 'user', id: responsibleUserId },
      turnId: testEntityId('tu', 'attachment-fixture'),
      text: 'Reserve storage for the original attachment.',
    });
    const { attemptId } = createSchedulerExecutionAttempt(core, {
      entry,
      preparationInput: { admission: entry },
    });
    let contributorAllowed = true;
    let revokeBeforePost = false;
    let activeAttemptId = attemptId;
    const authorized = vi.fn(() => contributorAllowed);
    const admitted: AdmittedWorkerStorageAttachment = {
      attemptId,
      target,
      read: storage.value.owner.read,
      authorizeContributor: authorized,
      isCurrentAttempt: () => requireSchedulerExecutionAttempt(core, attemptId).phase === 'open',
      placement: {
        createOperationId: `create:${attemptId}`,
        createPayloadDigest: `sha256:${'a'.repeat(64)}`,
        createPrincipalRef: 'fixture-principal',
        createDeadline: '2026-11-21T00:01:00.000Z',
        providerGatewayRef: 'fixture-gateway',
        providerWorkspace: 'fixture-workspace',
        providerMappingVersion: 1,
        providerRequestUuid: null,
        projection: {
          sandboxBindingRef: 'fixture-sandbox',
          sandboxIntegrationBindingRef: 'fixture-sandbox-integration',
          sandboxCompatibilityKey: `sha256:${'b'.repeat(64)}`,
          imageDigest: `sha256:${'c'.repeat(64)}`,
          environmentClass: 'fixture',
          maxOpenSessions: 2,
          maxHarnesses: 2,
          maxActiveTurns: 1,
        },
      },
      async write(command, authority) {
        expect(authority.attemptId).toBe(activeAttemptId);
        if (revokeBeforePost) contributorAllowed = false;
        return storage.value.owner.writeStorageAttachment(command, authority);
      },
    };
    const layout = {
      family: 'openkit-worker',
      version: '1',
      uid: 1000,
      gid: 1000,
      workingDirectory: '/workspace',
      platform: { architecture: 'amd64', os: 'linux' },
      targets: [{ target: '/workspace' }],
    };
    const selection = {
      authorizeContributor: authorized,
      layout,
      purpose: 'work' as const,
      responsibleUserId,
      threadId,
      workspaceId,
    };
    const reservation = {
      ...selection,
      agentSessionId: testEntityId('as', 'attachment-fixture'),
      runtimeTargetId: placement.targetId,
      now,
    };
    const reserved = await createAndReserveWorkerStorageAttachment(
      core,
      { ...reservation, deploymentId },
      admitted
    );
    expect(reserved).toMatchObject({ state: 'reserved', attachmentGeneration: 1, revision: 2 });
    expect(authorized).toHaveBeenCalled();
    const activation = {
      storageRef: reserved.storageRef,
      expectedRevision: reserved.revision,
      attachmentGeneration: reserved.attachmentGeneration,
      sandboxBindingRef: 'fixture-sandbox',
      targets: reserved.targets.map((target) => ({ ...target, initialized: true })),
      now,
    };
    revokeBeforePost = true;
    await expect(activateWorkerStorageAttachment(core, activation, admitted)).rejects.toThrow();
    expect(getWorkerStorageBinding({ sqlite: read }, reserved)).toEqual(reserved);
    revokeBeforePost = false;
    contributorAllowed = true;
    await expect(
      activateWorkerStorageAttachment(core, activation, {
        ...admitted,
        target: { ...target, connectionGeneration: 2 },
      })
    ).rejects.toThrow();
    expect(getWorkerStorageBinding({ sqlite: read }, reserved)).toEqual(reserved);
    await expect(
      activateWorkerStorageAttachment(core, activation, {
        ...admitted,
        isCurrentAttempt: () => false,
      })
    ).rejects.toThrow();
    expect(getWorkerStorageBinding({ sqlite: read }, reserved)).toEqual(reserved);
    const attached = await activateWorkerStorageAttachment(core, activation, admitted);
    expect(attached).toMatchObject({
      state: 'attached',
      currentSandboxBindingRef: 'fixture-sandbox',
    });
    const siblingEntry = await createTestQueueEntry(core, {
      workspaceId,
      threadId: siblingThreadId,
      backendId: 'nanohost',
      queueEntryId: 'attachment-sibling',
      requestedAgentId: 'agent_worker',
      triggerActor: { kind: 'user', id: responsibleUserId },
      turnId: testEntityId('tu', 'attachment-sibling'),
      text: 'Admit the sibling Thread on its own attempt.',
    });
    const { attemptId: siblingAttemptId } = createSchedulerExecutionAttempt(core, {
      entry: siblingEntry,
      preparationInput: { admission: siblingEntry },
    });
    activeAttemptId = siblingAttemptId;
    const shared = await admitWorkerStorageContributor(
      core,
      {
        ...selection,
        adjudicatedThreadIds: [threadId, siblingThreadId],
        agentSessionId: testEntityId('as', 'attachment-sibling'),
        threadId: siblingThreadId,
        storageRef: attached.storageRef,
        expectedRevision: attached.revision,
      },
      {
        ...admitted,
        attemptId: siblingAttemptId,
        isCurrentAttempt: () =>
          requireSchedulerExecutionAttempt(core, siblingAttemptId).phase === 'open',
      }
    );
    activeAttemptId = attemptId;
    expect(shared.contributors.map((contributor) => contributor.threadId).sort()).toEqual(
      [threadId, siblingThreadId].sort()
    );
    const released = await storage.value.owner.workerStorageBinding({
      kind: 'release',
      storageRef: shared.storageRef,
      expectedRevision: shared.revision,
      attachmentGeneration: shared.attachmentGeneration,
      sandboxBindingRef: 'fixture-sandbox',
      cleanupProved: true,
    });
    await expect(
      reserveWorkerStorageAttachment(
        core,
        {
          ...reservation,
          adjudicatedThreadIds: [threadId, siblingThreadId],
          storageRef: released.storageRef,
          expectedRevision: released.revision,
        },
        admitted
      )
    ).resolves.toMatchObject({ state: 'reserved', attachmentGeneration: 2 });
  }
);
