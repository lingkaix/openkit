import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { prepareNanoHostOwner } from '../app.js';
import { createSchedulerExecutionAttempt } from '../runtime/execution-attempt-records.js';
import { getNanoHostRuntimeTarget } from '../runtime/nanohost-runtime-target-records.js';
import {
  type AdmittedWorkerStorageAttachment,
  activateWorkerStorageAttachment,
  admitWorkerStorageContributor,
  createAndReserveWorkerStorageAttachment,
  getWorkerStorageBinding,
  reserveWorkerStorageAttachment,
} from '../runtime/worker-storage-bindings.js';
import { createSchedulerAdmissionEntry } from '../scheduler-records.js';
import {
  mutateAdmittedTestNanoHost,
  openAdmittedTestNanoHost,
} from '../test-support/admitted-nanohost.js';
import { DEMO_THREAD_ID, DEMO_WORKSPACE_ID } from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { schedulerFixtureInput } from '../test-support/scheduler-admissions.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import {
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from './control-store-worker-client.js';
import { openCoreDb, openWorkspaceDb } from './db.js';
import { ensureWorkspaceLayout, readDataRootLayoutMarker } from './fs-layout.js';
import { applyMigrations, applyScopedMigrations } from './migrate.js';
import { transitionAdmittedNanoHostRuntimeTarget } from './nanohost-transport-owner.js';
import { beginSandboxStopInTransaction } from './sandbox-stop-atomic.js';

it('posts ordinary attachments to the admitted Native CAS under current storage authority', async () => {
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
  const read = await getControlStoreWorkerClient().openServerOwnerReadDb(root, 'nanohost');
  closeReader = () => {
    if (read.open) read.close();
  };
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
  const target = getNanoHostRuntimeTarget({ sqlite: read }, placement.targetId)!;
  let contributorAllowed = true;
  let revokeBeforePost = false;
  const authorized = vi.fn(() => contributorAllowed);
  const admitted: AdmittedWorkerStorageAttachment = {
    attemptId,
    target,
    read: storage.value.owner.read,
    authorizeContributor: authorized,
    isCurrentAttempt: () => true,
    async write(command, authority) {
      expect(authority.attemptId).toBe(attemptId);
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
  // S1: a verified Ready publishes the saved idle deadline.
  expect(
    read
      .prepare(`SELECT lifecycle_state, idle_expires_at FROM sandbox_runtime_records
    WHERE sandbox_binding_ref = ?`)
      .get(allocation.sandboxBindingRef)
  ).toEqual({
    lifecycle_state: 'open',
    idle_expires_at: expect.any(String),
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
  const sandboxRow = read
    .prepare(
      'SELECT sandbox_runtime_id AS sandboxRuntimeId FROM sandbox_runtime_records WHERE sandbox_binding_ref = ?'
    )
    .get(allocation.sandboxBindingRef) as { readonly sandboxRuntimeId: string } | undefined;
  if (!sandboxRow) throw new Error('Fixture attachment did not admit its Sandbox.');
  mutateAdmittedTestNanoHost(core, (sqlite) => {
    beginSandboxStopInTransaction(sqlite, {
      sandboxRuntimeId: sandboxRow.sandboxRuntimeId,
      stopRequestId: 'fixture-stop',
      timestamp: now,
    });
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
  expect(
    read
      .prepare(`SELECT lifecycle_state, drain_state, stop_deadline_at FROM sandbox_runtime_records
    WHERE sandbox_binding_ref = ?`)
      .get('fixture-sandbox-2')
  ).toEqual({
    lifecycle_state: 'closing',
    drain_state: 'draining',
    stop_deadline_at: expect.any(String),
  });
  expect(getWorkerStorageBinding({ sqlite: read }, second)).toMatchObject({
    state: 'attached',
    attachmentGeneration: 2,
    currentSandboxBindingRef: 'fixture-sandbox-2',
  });
});
