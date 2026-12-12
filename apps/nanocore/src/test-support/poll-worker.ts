import { openNanoHostAgentSessionBinding } from '../runtime/nanohost-harness.js';
import { getWorkerStorageBindingForSandbox } from '../runtime/worker-storage-binding-records.js';
import type { CoreSchedulerQueueEntry } from '../scheduler-records.js';
import type { CoreDb } from '../storage/db.js';
import { mutateAdmittedTestNanoHost, openAdmittedTestNanoHost } from './admitted-nanohost.js';
import { testEntityId } from './entity-ids.js';
import { testNanoHostParticipantOwner } from './nanohost-harness.js';
import {
  materializeTestNanoHostWorker,
  prepareTestNanoHostHarnessSubmission,
} from './nanohost-worker-lease.js';
import { recordTestNativeRuntimeTarget } from './native-environment.js';
import {
  createTestHarnessOnReadySandbox,
  setTestNanoHostSandboxSlots,
} from './sandbox-volume-fixture.js';

/** Give the scheduled poll its own submitted attempt and a successful Native start. */
export async function startTestPollWorker(
  db: CoreDb,
  entry: CoreSchedulerQueueEntry,
  input: {
    agentId: string;
    agentSessionId: string;
    principalId: string;
    packageSnapshotId: string;
    attemptId: string;
    generation: number;
    timestamp: string;
    inventoryOnly?: boolean;
    attachStorage?: boolean;
  }
) {
  const { agentId, agentSessionId, principalId, packageSnapshotId, attemptId, timestamp } = input;
  const { workspaceId, threadId, turnId } = entry;
  const target = await recordTestNativeRuntimeTarget(
    db,
    input.inventoryOnly ? 'target_local' : 'poll-host',
    {
      allocationAt: timestamp,
      readyAt: timestamp,
    }
  );
  if (input.inventoryOnly)
    mutateAdmittedTestNanoHost(db, (sqlite) =>
      setTestNanoHostSandboxSlots(sqlite, target.targetId, 4)
    );
  const writer = (await openAdmittedTestNanoHost(db)).value.owner;
  const sandboxRuntimeId = testEntityId('sbxi', turnId);
  const harnessInstanceId = `harness:${turnId}`;
  const handleId = `handle:${turnId}`;
  const imageDigest = `sha256:${'f'.repeat(64)}`;
  await createTestHarnessOnReadySandbox(
    db,
    writer,
    {
      adapterId: 'codex',
      adapterVersion: '0.153.4',
      harnessBindingRef: `harness-binding:${turnId}`,
      harnessCompatibilityKey: 'd'.repeat(64),
      harnessInstanceId,
      imageDigest,
      originPhysicalEpoch: target.physicalEpoch!,
      sandboxBindingRef: `binding:${turnId}`,
      sandboxCompatibilityKey: 'a'.repeat(64),
      sandboxIntegrationBindingRef: `integration:${turnId}`,
      sandboxRuntimeId,
      runtimeTargetId: target.targetId,
      timestamp,
    },
    input.attachStorage
      ? {
          workspaceId,
          threadId,
          responsibleUserId: principalId,
          agentSessionId,
          layout: {
            family: 'openkit-worker',
            version: '1',
            uid: 1000,
            gid: 1000,
            workingDirectory: '/tmp/openkit-bootstrap',
            platform: { architecture: 'amd64', os: 'linux' },
            targets: [{ target: '/sandbox' }, { target: '/workspace' }],
          },
        }
      : undefined
  );
  await openNanoHostAgentSessionBinding(writer, {
    agentSessionCompatibilityKey: 'b'.repeat(64),
    agentSessionId,
    agentSessionRuntimeBindingId: handleId,
    effectiveSetupGeneration: 1,
    harnessInstanceId,
    threadId,
    workspaceId,
    timestamp,
  });
  const prepare = input.inventoryOnly
    ? materializeTestNanoHostWorker
    : prepareTestNanoHostHarnessSubmission;
  await prepare(db, {
    admission: entry,
    attemptId,
    target,
    imageDigest,
    backendSessionId: sandboxRuntimeId,
    now: () => timestamp,
  });
  mutateAdmittedTestNanoHost(db, (sqlite) => {
    const volume = input.attachStorage
      ? getWorkerStorageBindingForSandbox({ sqlite }, { sandboxBindingRef: `binding:${turnId}` })
      : null;
    if (input.attachStorage && !volume?.currentWorkSlotRef)
      throw new Error('Missing test participant storage.');
    testNanoHostParticipantOwner.joinParticipant(sqlite, {
      ...(volume
        ? {
            volumeId: volume.storageRef,
            storageRef: volume.storageRef,
            workSlotRef: volume.currentWorkSlotRef,
            attachmentGeneration: volume.attachmentGeneration,
            volumeGeneration: volume.attachmentGeneration,
          }
        : {}),
      workspaceId,
      dbGeneration: input.generation,
      sandboxRuntimeId,
      participantId: testEntityId('sp', turnId),
      agentSessionId,
      agentId,
      threadId,
      turnId,
      runOccurrenceId: attemptId,
      principalId,
      role: 'worker',
      sharingGroup: handleId,
      exposureDigest: `sha256:${'a'.repeat(64)}`,
      exposureVersion: packageSnapshotId,
      physicalGroupId: `process:${turnId}`,
      originalLaunchRef: `launch:${turnId}`,
      launchSpecDigest: `spec:${turnId}`,
      originalPlacementRef: `binding:${turnId}`,
      attemptId,
      agentSessionRuntimeBindingId: handleId,
      harnessInstanceId,
      harnessSequence: 0,
      timestamp,
    });
    testNanoHostParticipantOwner.settleParticipantRun(sqlite, {
      incarnationId: sandboxRuntimeId,
      timestamp,
      originalKey: `start:${turnId}`,
      harnessId: harnessInstanceId,
      handleId,
      sequence: 1,
      result: { operation: 'turn.start', turnId, attemptId },
    });
  });
}

import { recordTestExecutionAttempt } from './execution-attempt.js';
import { createTestQueueEntry } from './scheduler-admissions.js';

/** Publish the original attempt, JOIN and optional run end for a Worker catalog read. */
export async function stageTestResidentWorker(
  db: CoreDb,
  input: {
    workspaceId: string;
    threadId: string;
    agentId: string;
    principalId: string;
    agentSessionId: string;
    turnId?: string;
    packageSnapshotId?: string;
    occupied?: boolean;
    attachStorage?: boolean;
  }
) {
  const timestamp = new Date().toISOString();
  const turnId = input.turnId ?? testEntityId('tu', input.agentSessionId);
  const attemptId = testEntityId('attempt', turnId);
  const packageSnapshotId = input.packageSnapshotId ?? `aepsnap_${turnId}`;
  const entry = await createTestQueueEntry(db, {
    backendId: 'nanohost',
    queueEntryId: `resident:${turnId}`,
    requestId: null,
    requestedAgentId: input.agentId,
    workspaceId: input.workspaceId,
    threadId: input.threadId,
    turnId,
    text: 'Worker turn',
    triggerActor: { kind: 'user', id: input.principalId },
  });
  recordTestExecutionAttempt(db, {
    entry,
    attemptId,
    agentSessionId: input.agentSessionId,
    inputRef: packageSnapshotId,
    bindingRef: `binding:${turnId}`,
    sessionCompatibilityKey: 'sha256:fixture',
    now: () => timestamp,
  });
  await startTestPollWorker(db, entry, {
    ...input,
    attemptId,
    packageSnapshotId,
    generation: 1,
    inventoryOnly: true,
    timestamp,
  });
  if (!input.occupied)
    mutateAdmittedTestNanoHost(db, (sqlite) =>
      testNanoHostParticipantOwner.settleParticipantRun(sqlite, {
        incarnationId: testEntityId('sbxi', turnId),
        participantId: testEntityId('sp', turnId),
        timestamp,
        originalKey: `finish:${turnId}`,
      })
    );
  return entry;
}
