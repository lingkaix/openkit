import { createHash } from 'node:crypto';
import { allocateEntityId } from '@openkit/protocol';
import type Database from 'better-sqlite3';
import { createNanoHostHarnessRuntime } from '../runtime/nanohost-harness.js';
import { getNanoHostRuntimeTarget } from '../runtime/nanohost-runtime-target-records.js';
import {
  activateWorkerStorageAttachment,
  createWorkerStorageBinding,
  getWorkerStorageBindingForSandbox,
  reserveWorkerStorageAttachment,
  type WorkerStorageLayout,
} from '../runtime/worker-storage-binding-records.js';
import type { SandboxVolumeAllocationInput } from '../runtime/worker-storage-bindings.js';
import type { CoreDb } from '../storage/db.js';
import type { AdmittedNanoHostTransportStorage } from '../storage/nanohost-transport-owner.js';
import {
  allocateSandboxInTransaction,
  settleAllocatedSandboxInTransaction,
} from '../storage/sandbox-allocation-native.js';
import {
  beginSandboxStopInTransaction,
  completeSandboxStopAtomicInTransaction,
} from '../storage/sandbox-stop-atomic.js';
import { mutateAdmittedTestNanoHost } from './admitted-nanohost.js';

/** One proposed original for a Native allocation. Retain this tuple if the same call is replayed. */
export function testVolumeAllocation(
  physicalEpoch: string | null,
  timestamp: string,
  sandboxBindingRef?: string,
  sandboxRuntimeId: string = allocateEntityId('sbxi')
): { sandboxBindingRef: string; sandboxAllocation: SandboxVolumeAllocationInput } {
  if (!physicalEpoch) throw new Error('Allocation fixture requires an admitted Host Epoch.');
  const binding = sandboxBindingRef ?? `sandbox-binding:${sandboxRuntimeId}`;
  return {
    sandboxBindingRef: binding,
    sandboxAllocation: {
      sandboxRuntimeId,
      originPhysicalEpoch: physicalEpoch,
      sandboxBindingRef: binding,
      sandboxIntegrationBindingRef: `integration:${sandboxRuntimeId}`,
      sandboxCompatibilityKey: 'a'.repeat(64),
      imageDigest: `sha256:${'b'.repeat(64)}`,
      createRequestId: createHash('sha256')
        .update(JSON.stringify([physicalEpoch, sandboxRuntimeId, binding]))
        .digest('hex'),
      allocDeadlineAt: new Date(Date.parse(timestamp) + 300_000).toISOString(),
      maxActiveTurns: 1,
    },
  };
}

/** Sets physical capacity for an admitted fixture Host with a synthetic multi-slot inventory. */
export function setTestNanoHostSandboxSlots(
  sqlite: Database.Database,
  runtimeTargetId: string,
  slotCount: number
): void {
  if (!Number.isSafeInteger(slotCount) || slotCount < 1) {
    throw new Error('Fixture Sandbox slot count must be a positive integer.');
  }
  const updated = sqlite
    .prepare('UPDATE nanohost_runtime_targets SET slot_count = ? WHERE target_id = ? AND ready = 1')
    .run(slotCount, runtimeTargetId);
  if (updated.changes !== 1) throw new Error('Fixture capacity requires the exact Ready Host.');
}

/** Reads the original Epoch through the admitted NanoHost fixture owner. */
export function readTestNanoHostSandboxOriginEpoch(
  storage: AdmittedNanoHostTransportStorage,
  sandboxRuntimeId: string
): unknown {
  const result = storage.owner.read((sqlite) =>
    sqlite
      .prepare(
        'SELECT origin_physical_epoch FROM sandbox_runtime_records WHERE sandbox_runtime_id = ?'
      )
      .pluck()
      .get(sandboxRuntimeId)
  );
  if (result.state !== 'ready') throw new Error('Test NanoHost reader unavailable.');
  return result.value;
}

/** Stages the Online Host projection of an admitted nonempty same-Epoch census. */
export function setTestNanoHostCensusNonempty(
  sqlite: Database.Database,
  targetId: string,
  physicalEpoch: string
): void {
  const { changes } = sqlite
    .prepare(`UPDATE nanohost_runtime_targets SET fresh_empty = 0
      WHERE target_id = ? AND physical_epoch = ? AND lifecycle_state = 'Online'
        AND ready = 1 AND predecessor_fenced = 1`)
    .run(targetId, physicalEpoch);
  if (changes !== 1) throw new Error('Fixture requires the exact Online Host Epoch.');
}

type HarnessInput = Parameters<typeof createNanoHostHarnessRuntime>[1];

type TestVolume =
  | { storageRef: string; revision: number }
  | {
      workspaceId: string;
      threadId: string;
      responsibleUserId: string;
      agentSessionId: string;
      layout: WorkerStorageLayout;
    };

/** Test setup only: stage the real V1+Allocating and S1 owner writes before registering a Harness. */
export async function createTestHarnessOnReadySandbox(
  coreDb: CoreDb,
  writer: Parameters<typeof createNanoHostHarnessRuntime>[0],
  runtime: HarnessInput,
  volume?: TestVolume
): Promise<void> {
  mutateAdmittedTestNanoHost(coreDb, (sqlite) => prepareTestReadySandbox(sqlite, runtime, volume));
  await createNanoHostHarnessRuntime(writer, runtime);
}

/** Runs inside the fixture owner's write transaction, including on a reused idle Volume. */
export function prepareTestReadySandbox(
  sqlite: Database.Database,
  runtime: HarnessInput,
  volume?: TestVolume
): void {
  if (
    sqlite
      .prepare('SELECT 1 FROM sandbox_runtime_records WHERE sandbox_runtime_id = ?')
      .get(runtime.sandboxRuntimeId)
  ) {
    // The real Harness writer must validate any existing placement; setup cannot replace it.
    return;
  }
  const owner = { sqlite };
  const target = getNanoHostRuntimeTarget(owner, runtime.runtimeTargetId);
  if (!target || target.physicalEpoch !== runtime.originPhysicalEpoch) {
    throw new Error('Harness fixture has no matching admitted Host Epoch.');
  }
  const original = testVolumeAllocation(
    runtime.originPhysicalEpoch,
    runtime.timestamp,
    runtime.sandboxBindingRef,
    runtime.sandboxRuntimeId
  );
  const facts = {
    deploymentId: target.deploymentId,
    runtimeTargetId: target.targetId,
    workspaceId: 'harness-fixture-workspace',
    threadId: 'harness-fixture-thread',
    responsibleUserId: 'harness-fixture-principal',
    agentSessionId: 'harness-fixture-session',
    purpose: 'work' as const,
    now: runtime.timestamp,
    authorizeContributor: () => true,
    layout: {
      family: 'fixture',
      version: '1',
      uid: 1000,
      gid: 1000,
      workingDirectory: '/workspace',
      platform: { architecture: 'amd64', os: 'linux' },
      targets: [{ target: '/workspace' }],
    },
    ...(volume && 'workspaceId' in volume ? volume : {}),
  };
  const idle = volume && 'storageRef' in volume ? volume : createWorkerStorageBinding(owner, facts);
  const attachment = reserveWorkerStorageAttachment(owner, {
    ...facts,
    storageRef: idle.storageRef,
    expectedRevision: idle.revision,
    sandboxBindingRef: runtime.sandboxBindingRef,
  });
  allocateSandboxInTransaction(sqlite, {
    ...original.sandboxAllocation,
    sandboxRuntimeId: runtime.sandboxRuntimeId,
    sandboxIntegrationBindingRef: runtime.sandboxIntegrationBindingRef,
    sandboxCompatibilityKey: runtime.sandboxCompatibilityKey,
    imageDigest: runtime.imageDigest,
    maxActiveTurns: runtime.maxActiveTurns ?? 1,
    storageRef: attachment.storageRef,
    runtimeTargetId: runtime.runtimeTargetId,
    timestamp: runtime.timestamp,
  });
  activateWorkerStorageAttachment(owner, {
    storageRef: attachment.storageRef,
    expectedRevision: attachment.revision,
    attachmentGeneration: attachment.attachmentGeneration,
    sandboxBindingRef: runtime.sandboxBindingRef,
    createOriginPhysicalEpoch: runtime.originPhysicalEpoch,
    targets: attachment.targets.map((target) => ({ ...target, initialized: true })),
    now: runtime.timestamp,
  });
  settleAllocatedSandboxInTransaction(sqlite, {
    sandboxBindingRef: runtime.sandboxBindingRef,
    originPhysicalEpoch: runtime.originPhysicalEpoch,
    outcome: 'ready',
    timestamp: runtime.timestamp,
  });
}

/** Models verified physical and Workspace readbacks at the S12 owner boundary. */
export function stopTestReadySandbox(
  sqlite: Database.Database,
  {
    sandboxBindingRef,
    sandboxRuntimeId,
    originPhysicalEpoch,
    timestamp,
  }: Pick<
    HarnessInput,
    'sandboxBindingRef' | 'sandboxRuntimeId' | 'originPhysicalEpoch' | 'timestamp'
  >
) {
  const volume = getWorkerStorageBindingForSandbox({ sqlite }, { sandboxBindingRef })!;
  beginSandboxStopInTransaction(sqlite, {
    sandboxRuntimeId,
    stopRequestId: `fixture-stop-${sandboxRuntimeId}`,
    timestamp,
  });
  completeSandboxStopAtomicInTransaction(sqlite, {
    sandboxBindingRef,
    sandboxRuntimeId,
    originPhysicalEpoch,
    workspaceCleanupReadbackVerified: true,
    proofKind: 'stopped_ack',
    storageSettlement: {
      storageRef: volume.storageRef,
      expectedRevision: volume.revision,
      attachmentGeneration: volume.attachmentGeneration,
      outcome: 'available',
    },
    timestamp,
  });
  return volume;
}
