import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { prepareNanoHostOwner } from '../app.js';
import {
  createSchedulerExecutionAttempt,
  markSchedulerExecutionAttemptClosing,
  requireSchedulerExecutionAttempt,
} from '../runtime/execution-attempt-records.js';
import {
  type AdmittedWorkerStorageAttachment,
  activateWorkerStorageAttachment,
  admitWorkerStorageContributor,
  createAndReserveWorkerStorageAttachment,
  reserveWorkerStorageAttachment,
} from '../runtime/worker-storage-bindings.js';
import { createSchedulerAdmissionEntry } from '../scheduler-records.js';
import {
  bumpAdmittedTestStorageRevision,
  mutateAdmittedTestNanoHost,
  openAdmittedTestNanoHost,
} from '../test-support/admitted-nanohost.js';
import { DEMO_THREAD_ID, DEMO_WORKSPACE_ID } from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { schedulerFixtureInput } from '../test-support/scheduler-admissions.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { shutdownControlStoreWorkerClient } from './control-store-worker-client.js';
import { arm, observe, within } from './core-write-witness-journal.fixture.js';
import { openCoreDb, openWorkspaceDb, serverStoragePath } from './db.js';
import { ensureWorkspaceLayout, readDataRootLayoutMarker } from './fs-layout.js';
import { applyMigrations, applyScopedMigrations } from './migrate.js';
import { transitionAdmittedNanoHostRuntimeTarget } from './nanohost-transport-owner.js';

type ServingOwner = Extract<
  Awaited<ReturnType<typeof prepareNanoHostOwner>>,
  { state: 'ready' }
>['value']['owner'];

async function readAdmittedStorageBinding(owner: ServingOwner, storageRef: string) {
  const result = await owner.readSnapshot('nanohost.attachment-evidence', [storageRef]);
  if (result.state !== 'ready') throw new Error('Serving fixture binding is unavailable.');
  if (result.value.kind === 'unsupported')
    throw new TypeError('Unsupported retained record format.');
  if (result.value.kind === 'refused') {
    throw new Error(`Serving fixture binding was refused: ${result.value.message}`);
  }
  if (!result.value.binding) throw new Error('Serving fixture binding is absent.');
  return result.value.binding;
}

async function readCompleteStorageBinding(owner: ServingOwner, storageRef: string) {
  const result = await owner.readSnapshot('nanohost.storage-binding-row', { storageRef });
  if (result.state !== 'ready') throw new Error('Serving fixture binding row is unavailable.');
  if (result.value === null) throw new Error('Serving fixture binding row is absent.');
  return result.value;
}

async function readCompleteSandboxRuntime(owner: ServingOwner, sandboxRuntimeId: string) {
  const result = await owner.readSnapshot('nanohost.sandbox-runtime-row', { sandboxRuntimeId });
  if (result.state !== 'ready') throw new Error('Serving fixture sandbox row is unavailable.');
  if (result.value === null) throw new Error('Serving fixture sandbox row is absent.');
  return result.value;
}

async function readAdmittedSandboxServing(owner: ServingOwner, sandboxBindingRef: string) {
  const result = await owner.readSnapshot('nanohost.sandbox-runtime-serving', {
    sandboxBindingRef,
  });
  if (result.state !== 'ready' || result.value === null) {
    throw new Error('Serving fixture sandbox is unavailable.');
  }
  return result.value;
}

async function setupAttachment() {
  const root = mkdtempSync(join(tmpdir(), 'openkit-serving-storage-attachment-'));
  const core = openCoreDb(root);
  onTestFinished(async () => {
    await shutdownControlStoreWorkerClient();
    core.sqlite.close();
    rmSync(root, { recursive: true, force: true });
  });
  applyMigrations(core);
  const ownerUserId = ensureLocalUser(core);
  const workspaceId = DEMO_WORKSPACE_ID;
  const threadId = DEMO_THREAD_ID;
  const turnId = testEntityId('tu', 'serving-storage');
  recordWorkspaceOwnerMembership({ coreDb: core, workspaceId, ownerUserId });
  ensureWorkspaceLayout(root, workspaceId);
  const workspace = openWorkspaceDb(root, workspaceId);
  try {
    applyScopedMigrations(workspace);
  } finally {
    workspace.sqlite.close();
  }
  const entry = createSchedulerAdmissionEntry(core, {
    queueEntryId: 'serving-storage',
    backendId: 'nanohost',
    triggerActor: { kind: 'user', id: ownerUserId },
    workspaceId,
    threadId,
    turnId,
    inputRef: schedulerFixtureInput(workspaceId, turnId, 'Storage attachment.'),
    requestedAgentId: 'agent_worker',
  });
  const { attemptId } = createSchedulerExecutionAttempt(core, {
    entry,
    preparationInput: { admission: entry },
  });
  const first = await openAdmittedTestNanoHost(core);
  const storage = await prepareNanoHostOwner(core, { enabled: () => true });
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
      physicalEpoch: 'hepoch_019af584-0000-7abc-8123-456789abcdef',
      receiptStoreId: 'b'.repeat(64),
    })
  ).resolves.toMatchObject({ state: 'ready' });
  const observed = await storage.value.owner.readRuntimeTarget(placement.targetId);
  if (observed.state !== 'ready' || !observed.value) {
    throw new Error('Serving fixture target is unavailable.');
  }
  const target = observed.value;
  const authorized = vi.fn(() => true);
  const admitted: AdmittedWorkerStorageAttachment = {
    attemptId,
    target,
    readSnapshot: storage.value.owner.readSnapshot,
    authorizeContributor: authorized,
    expectedAttempt: { expectedAttemptBackendId: 'nanohost' },
    async write(command, authority) {
      expect(authority.attemptId).toBe(attemptId);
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
    responsibleUserId: ownerUserId,
    threadId,
    workspaceId,
  };
  const reservation = {
    ...selection,
    launchId: 'fixture-session',
    runtimeTargetId: placement.targetId,
    now,
  };
  const allocation = {
    sandboxRuntimeId: testEntityId('sbxi', 'serving-first-allocation'),
    sandboxBindingRef: 'fixture-sandbox',
    sandboxIntegrationBindingRef: 'fixture-integration',
    sandboxCompatibilityKey: 'fixture-compatibility',
    originPhysicalEpoch: target.physicalEpoch!,
    imageDigest: `sha256:${'a'.repeat(64)}`,
    createRequestId: 'fixture-create',
    allocDeadlineAt: '2026-11-21T00:05:00.000Z',
    maxActiveTurns: 1,
  };
  const reserved = await createAndReserveWorkerStorageAttachment(
    core,
    {
      ...reservation,
      deploymentId,
      sandboxBindingRef: allocation.sandboxBindingRef,
      sandboxAllocation: allocation,
    },
    admitted
  );
  // SC-36/V1: authorization covers the paired allocation, not a Reserved Volume.
  expect(reserved).toMatchObject({ state: 'attached', attachmentGeneration: 1, revision: 2 });
  expect(authorized).toHaveBeenCalled();
  const activation = {
    storageRef: reserved.storageRef,
    expectedRevision: reserved.revision,
    attachmentGeneration: reserved.attachmentGeneration,
    sandboxBindingRef: allocation.sandboxBindingRef,
    createOriginPhysicalEpoch: allocation.originPhysicalEpoch,
    targets: reserved.targets.map((target) => ({ ...target, initialized: true })),
    now,
  };
  return {
    root,
    core,
    attemptId,
    ownerUserId,
    storage,
    reserved,
    admitted,
    target,
    activation,
    allocation,
    selection,
    threadId,
    now,
    reservation,
  };
}

it.each(['audience', 'membership', 'attempt', 'target', 'revision'] as const)(
  'refuses activation if %s changes after post and leaves both Native rows unchanged',
  async (fact) => {
    const {
      root,
      core,
      attemptId,
      ownerUserId,
      storage,
      reserved,
      admitted,
      target,
      activation,
      allocation,
    } = await setupAttachment();
    const databaseKey = `server-owner:${serverStoragePath(root, 'nanohost')}`;
    const pause = arm((s) =>
      s.pauseWorkerAt('before-dequeue', { databaseKey, operation: 'nanohost-owner' })
    );
    const owner = storage.value.owner;
    const rows = async () => ({
      volume: await readCompleteStorageBinding(owner, reserved.storageRef),
      sandbox: await readCompleteSandboxRuntime(owner, allocation.sandboxRuntimeId),
    });
    const original = await rows();
    expect(original.volume).toMatchObject({ revision: reserved.revision });
    expect(original.sandbox).toBeDefined();
    const work = observe(activateWorkerStorageAttachment(core, activation, admitted));
    try {
      await within(pause.reached);
      expect(await rows()).toEqual(original);
      switch (fact) {
        case 'audience':
          expect(
            core.sqlite
              .prepare(
                "UPDATE users SET status='disabled',disabled_at=? WHERE id=? AND status='active'"
              )
              .run(new Date().toISOString(), ownerUserId).changes
          ).toBe(1);
          break;
        case 'membership': {
          const workspace = openWorkspaceDb(root, DEMO_WORKSPACE_ID);
          try {
            expect(
              workspace.sqlite
                .prepare(
                  "UPDATE workspace_members SET status='removed',removed_at=? WHERE workspace_id=? AND user_id=? AND status='active'"
                )
                .run(new Date().toISOString(), DEMO_WORKSPACE_ID, ownerUserId).changes
            ).toBe(1);
          } finally {
            workspace.sqlite.close();
          }
          break;
        }
        case 'attempt':
          expect(requireSchedulerExecutionAttempt(core, attemptId).phase).toBe('open');
          markSchedulerExecutionAttemptClosing(core, {
            attemptId,
            cause: 'test-revoked-before-ready',
          });
          expect(requireSchedulerExecutionAttempt(core, attemptId).phase).toBe('closing');
          break;
        case 'target':
          expect(
            await mutateAdmittedTestNanoHost(
              core,
              (sqlite) =>
                sqlite
                  .prepare(
                    'UPDATE nanohost_runtime_targets SET connection_generation=connection_generation+1 WHERE target_id=? AND connection_generation=?'
                  )
                  .run(target.targetId, target.connectionGeneration).changes
            )
          ).toBe(1);
          break;
        case 'revision':
          expect(await bumpAdmittedTestStorageRevision(core, reserved)).toBe(1);
          break;
      }
    } finally {
      pause.release();
      pause.disarm();
    }
    const result = await within(work);
    expect.soft(result).toMatchObject({
      ok: false,
      error:
        fact === 'audience' || fact === 'membership'
          ? { code: 'authorization_denied' }
          : { code: 'precondition', commit: 'not-committed' },
    });
    expect(await rows()).toEqual(
      fact === 'revision'
        ? { ...original, volume: { ...original.volume, revision: reserved.revision + 1 } }
        : original
    );
  }
);

it('posts ordinary attachments to the admitted Native CAS under current storage authority', async () => {
  const {
    core,
    storage,
    reserved,
    admitted,
    target,
    activation,
    allocation,
    selection,
    threadId,
    now,
    reservation,
  } = await setupAttachment();
  await expect(
    activateWorkerStorageAttachment(core, activation, {
      ...admitted,
      target: { ...target, connectionGeneration: 2 },
    })
  ).rejects.toThrow();
  expect(await readAdmittedStorageBinding(storage.value.owner, reserved.storageRef)).toEqual(
    reserved
  );
  await expect(
    activateWorkerStorageAttachment(core, activation, {
      ...admitted,
      expectedAttempt: {
        expectedAttemptBackendId: 'nanohost',
        expectedAttemptLaunchId: 'stale-session',
      },
    })
  ).rejects.toThrow();
  expect(await readAdmittedStorageBinding(storage.value.owner, reserved.storageRef)).toEqual(
    reserved
  );
  const attached = await activateWorkerStorageAttachment(core, activation, admitted);
  expect(attached).toMatchObject({
    state: 'attached',
    currentSandboxBindingRef: 'fixture-sandbox',
  });
  // S1: a verified Ready publishes the saved idle deadline.
  expect(
    await readAdmittedSandboxServing(storage.value.owner, allocation.sandboxBindingRef)
  ).toMatchObject({
    lifecycleState: 'open',
    idleExpiresAt: expect.any(String),
  });
  const siblingThreadId = testEntityId('th', 'serving-sibling');
  const shared = await admitWorkerStorageContributor(
    core,
    {
      ...selection,
      adjudicatedThreadIds: [threadId, siblingThreadId],
      threadId: siblingThreadId,
      storageRef: attached.storageRef,
      expectedRevision: attached.revision,
    },
    admitted
  );
  expect(shared.contributors.map((contributor) => contributor.threadId).sort()).toEqual(
    [threadId, siblingThreadId].sort()
  );
  // Setup: the stop owner has closed the empty Sandbox's ingress. The storage mutation below applies exact cleanup proof.
  const listed = await storage.value.owner.readSnapshot('nanohost.sandbox-runtime-records', {
    targetId: target.targetId,
  });
  if (listed.state !== 'ready') throw new Error('Serving fixture sandbox is unavailable.');
  const sandboxRow = listed.value.find(
    (row) => row.sandboxBindingRef === allocation.sandboxBindingRef
  );
  if (!sandboxRow) throw new Error('Fixture attachment did not admit its Sandbox.');
  await storage.value.owner.harnessLifecycle({
    kind: 'sandbox.fence',
    sandboxBindingRef: allocation.sandboxBindingRef,
    timestamp: now,
  });
  const released = await storage.value.owner.workerStorageBinding({
    kind: 'release',
    storageRef: shared.storageRef,
    expectedRevision: shared.revision,
    attachmentGeneration: shared.attachmentGeneration,
    sandboxBindingRef: 'fixture-sandbox',
    cleanupProved: true,
    proofKind: 'stopped_ack',
    workspaceCleanupReadbackVerified: true,
    createOriginPhysicalEpoch: allocation.originPhysicalEpoch,
  });
  expect(released.state).toBe('idle');
  const second = await reserveWorkerStorageAttachment(
    core,
    {
      ...reservation,
      adjudicatedThreadIds: [threadId, siblingThreadId],
      storageRef: released.storageRef,
      expectedRevision: released.revision,
      sandboxBindingRef: 'fixture-sandbox-2',
      sandboxAllocation: {
        ...allocation,
        sandboxRuntimeId: testEntityId('sbxi', 'serving-second-allocation'),
        sandboxBindingRef: 'fixture-sandbox-2',
        sandboxIntegrationBindingRef: 'fixture-integration-2',
        createRequestId: 'fixture-create-2',
      },
    },
    admitted
  );
  expect(second).toMatchObject({ state: 'attached', attachmentGeneration: 2 });
  // S2: when the Create owner observes revocation at ReadyAck, retain this Volume
  // and leave the original incarnation durably Stopping rather than publish Ready.
  await activateWorkerStorageAttachment(
    core,
    {
      ...activation,
      storageRef: second.storageRef,
      expectedRevision: second.revision,
      attachmentGeneration: second.attachmentGeneration,
      sandboxBindingRef: 'fixture-sandbox-2',
      targets: second.targets.map((target) => ({ ...target, initialized: true })),
      divertToStopping: true,
    },
    admitted
  );
  expect(await readAdmittedSandboxServing(storage.value.owner, 'fixture-sandbox-2')).toMatchObject({
    lifecycleState: 'closing',
    drainState: 'draining',
    stopDeadlineAt: expect.any(String),
  });
  expect(await readAdmittedStorageBinding(storage.value.owner, second.storageRef)).toMatchObject({
    state: 'attached',
    attachmentGeneration: 2,
    currentSandboxBindingRef: 'fixture-sandbox-2',
  });
});
