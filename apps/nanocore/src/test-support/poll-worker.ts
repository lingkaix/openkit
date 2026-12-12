import { nanoHostBackendSessionId } from '../runtime/nanohost-effect-identity.js';
import { openNanoHostAgentSessionBinding } from '../runtime/nanohost-harness.js';
import type { CoreSchedulerQueueEntry } from '../scheduler-records.js';
import type { CoreDb } from '../storage/db.js';
import { mutateAdmittedTestNanoHost, openAdmittedTestNanoHost } from './admitted-nanohost.js';
import { testEntityId } from './entity-ids.js';
import { testNanoHostParticipantOwner } from './nanohost-harness.js';
import { prepareTestNanoHostHarnessSubmission } from './nanohost-worker-lease.js';
import { recordTestNativeRuntimeTarget } from './native-environment.js';
import { createTestHarnessOnReadySandbox } from './sandbox-volume-fixture.js';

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
  }
) {
  const { agentId, agentSessionId, principalId, packageSnapshotId, attemptId, timestamp } = input;
  const { workspaceId, threadId, turnId } = entry;
  const target = await recordTestNativeRuntimeTarget(db, 'poll-host', {
    allocationAt: timestamp,
    readyAt: timestamp,
  });
  const writer = (await openAdmittedTestNanoHost(db)).value.owner;
  const sandboxRuntimeId = testEntityId('sbxi', turnId);
  const harnessInstanceId = `harness:${turnId}`;
  const handleId = `handle:${turnId}`;
  const imageDigest = `sha256:${'f'.repeat(64)}`;
  await createTestHarnessOnReadySandbox(db, writer, {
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
  });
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
  await prepareTestNanoHostHarnessSubmission(db, {
    admission: entry,
    attemptId,
    target,
    imageDigest,
    backendSessionId: nanoHostBackendSessionId(sandboxRuntimeId, packageSnapshotId),
    now: () => timestamp,
  });
  mutateAdmittedTestNanoHost(db, (sqlite) => {
    testNanoHostParticipantOwner.joinParticipant(sqlite, {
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
      exposureDigest: 'sha256:' + 'a'.repeat(64),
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
