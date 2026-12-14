import { type MessagePort, parentPort } from 'node:worker_threads';
import Database from 'better-sqlite3';
import {
  activateWorkerStorageAttachment,
  createWorkerStorageBinding,
  getWorkerStorageBinding,
  reserveWorkerStorageAttachment,
} from '../runtime/worker-storage-binding-records.js';
import {
  allocateSandboxInTransaction,
  markSandboxStopLostInTransaction,
  reserveSandboxDeleteRepeatInTransaction,
  resolveWorkerStorageWriterHoldInTransaction,
  settleAllocatedSandboxInTransaction,
} from '../storage/sandbox-allocation-native.js';
import {
  adoptIdleSandboxInTransaction,
  bindIdleParticipantInTransaction,
  closeSandboxParticipantInTransaction,
  joinSandboxParticipantInTransaction,
  sealTaskParticipantIngress,
  settleP3UnknownOperationInTransaction,
  settleParticipantRun,
  withdrawOrContradictP3InspectionInTransaction,
} from '../storage/sandbox-participant-native.js';
import {
  beginSandboxStopInTransaction,
  completeSandboxStopAtomicInTransaction,
} from '../storage/sandbox-stop-atomic.js';
import {
  prepareTestReadySandbox,
  setTestNanoHostSandboxSlots,
  stopTestReadySandbox,
} from './sandbox-volume-records.js';

type Allocation = Parameters<typeof allocateSandboxInTransaction>[1];
type Settlement = Parameters<typeof settleAllocatedSandboxInTransaction>[1];
type VolumeFacts = Parameters<typeof createWorkerStorageBinding>[1] & {
  threadId: string;
  responsibleUserId: string;
  purpose: 'work';
};

type VolumeReservation = { facts: VolumeFacts & { launchId: string }; allocation: Allocation };
function reserveVolume(sqlite: Database.Database, { facts, allocation }: VolumeReservation) {
  const owner = { sqlite };
  const idle = createWorkerStorageBinding(owner, facts);
  return reserveWorkerStorageAttachment(owner, {
    ...facts,
    storageRef: idle.storageRef,
    sandboxBindingRef: allocation.sandboxBindingRef,
    expectedRevision: idle.revision,
    authorizeContributor: () => true,
  });
}
const writes = {
  reserveVolume(sqlite: Database.Database, input: VolumeReservation) {
    const attachment = reserveVolume(sqlite, input);
    allocateSandboxInTransaction(sqlite, {
      ...input.allocation,
      storageRef: attachment.storageRef,
    });
    return attachment;
  },
  initializeVolume(sqlite: Database.Database, input: VolumeReservation) {
    const attached = reserveVolume(sqlite, input);
    const { sandboxBindingRef, originPhysicalEpoch, timestamp } = input.allocation;
    const attachment = {
      storageRef: attached.storageRef,
      attachmentGeneration: attached.attachmentGeneration,
    };
    allocateSandboxInTransaction(sqlite, { ...input.allocation, ...attachment });
    const initialized = activateWorkerStorageAttachment(
      { sqlite },
      {
        ...attachment,
        expectedRevision: attached.revision,
        sandboxBindingRef,
        createOriginPhysicalEpoch: originPhysicalEpoch,
        targets: attached.targets.map((target) => ({ ...target, initialized: true })),
        now: timestamp,
      }
    );
    settleAllocatedSandboxInTransaction(sqlite, {
      sandboxBindingRef,
      originPhysicalEpoch,
      outcome: 'ready',
      timestamp,
    });
    return {
      ...attachment,
      expectedRevision: initialized.revision,
      initializedTargets: initialized.targets,
    };
  },
  releaseHistorical(
    sqlite: Database.Database,
    {
      sandboxBindingRef,
      epoch,
      now,
      materialized,
      reason,
    }: {
      sandboxBindingRef: string;
      epoch: string;
      now: string;
      materialized: { storageRef: string; revision: number; attachmentGeneration: number };
      reason: string;
    }
  ) {
    const stopRequestId = 'f'.repeat(64);
    beginSandboxStopInTransaction(sqlite, { sandboxBindingRef, stopRequestId, timestamp: now });
    completeSandboxStopAtomicInTransaction(sqlite, {
      sandboxBindingRef,
      originPhysicalEpoch: epoch,
      workspaceCleanupReadbackVerified: true,
      proofKind: 'stopped_ack',
      stopRequestId,
      receiptDigest: 'e'.repeat(64),
      timestamp: now,
      storageSettlement: {
        storageRef: materialized.storageRef,
        expectedRevision: materialized.revision,
        attachmentGeneration: materialized.attachmentGeneration,
        outcome: 'available',
      },
    });
    const released = getWorkerStorageBinding({ sqlite }, { storageRef: materialized.storageRef })!;
    // Present an old retained row: either no historical pin, or a pin from a different store.
    sqlite
      .prepare('UPDATE worker_storage_bindings SET host_store_id=? WHERE storage_ref=?')
      .run(reason === 'store-unpinned' ? null : 'b'.repeat(64), released.storageRef);
    return released;
  },
  census(
    sqlite: Database.Database,
    {
      sandboxes,
      now,
      targetId,
      observedAt,
      busy,
      physicalEpoch,
      participantId,
    }: {
      now: string;
      sandboxes: ReadonlyArray<readonly [string, string, string, string]>;
      targetId: string;
      observedAt: string;
      busy: string;
      physicalEpoch: string;
      participantId: string;
    }
  ) {
    for (const [id, state] of sandboxes) {
      allocateSandboxInTransaction(sqlite, {
        sandboxRuntimeId: id,
        runtimeTargetId: targetId,
        originPhysicalEpoch: physicalEpoch,
        sandboxBindingRef: `binding-${id}`,
        sandboxIntegrationBindingRef: `integration-${id}`,
        sandboxCompatibilityKey: 'compatibility',
        imageDigest: 'image',
        createRequestId: `create-${id}`,
        allocDeadlineAt: now,
        maxActiveTurns: 1,
        timestamp: observedAt,
      });
      if (state === 'open') {
        settleAllocatedSandboxInTransaction(sqlite, {
          sandboxBindingRef: `binding-${id}`,
          originPhysicalEpoch: physicalEpoch,
          outcome: 'ready',
          timestamp: observedAt,
        });
      } else if (state === 'closing') {
        beginSandboxStopInTransaction(sqlite, {
          sandboxRuntimeId: id,
          stopRequestId: `stop-${id}`,
          timestamp: observedAt,
        });
      } else if (state === 'stopped') {
        completeSandboxStopAtomicInTransaction(sqlite, {
          sandboxBindingRef: `binding-${id}`,
          sandboxRuntimeId: id,
          originPhysicalEpoch: physicalEpoch,
          workspaceCleanupReadbackVerified: true,
          proofKind: 'stopped_ack',
          timestamp: observedAt,
        });
      }
    }
    joinSandboxParticipantInTransaction(sqlite, {
      participantId: participantId,
      workspaceId: 'ws',
      dbGeneration: 1,
      sandboxRuntimeId: busy,
      launchId: 'session',
      agentId: 'agent',
      threadId: 'thread',
      turnId: 'turn',
      runOccurrenceId: 'run',
      principalId: 'principal',
      role: 'harness',
      sharingGroup: 'group',
      exposureDigest: 'digest',
      exposureVersion: '1',
      physicalGroupId: 'physical-group',
      originalLaunchRef: 'launch',
      launchSpecDigest: 'spec',
      originalPlacementRef: 'placement',
      attemptId: 'attempt',
      harnessHandleId: 'session-binding',
      harnessInstanceId: 'harness',
      harnessSequence: 1,
      timestamp: observedAt,
    });
  },
  allocate: allocateSandboxInTransaction,
  stage(
    sqlite: Database.Database,
    {
      slots,
      allocation,
      settle,
      stop,
    }: {
      slots?: number;
      allocation: Allocation;
      settle?: Settlement | undefined;
      stop?: Parameters<typeof beginSandboxStopInTransaction>[1];
    }
  ) {
    if (slots !== undefined) setTestNanoHostSandboxSlots(sqlite, allocation.runtimeTargetId, slots);
    allocateSandboxInTransaction(sqlite, allocation);
    if (settle) settleAllocatedSandboxInTransaction(sqlite, settle);
    if (stop) beginSandboxStopInTransaction(sqlite, stop);
  },
  harness(
    sqlite: Database.Database,
    {
      runtime,
      volume,
    }: {
      runtime: Parameters<typeof prepareTestReadySandbox>[1];
      volume?: Parameters<typeof prepareTestReadySandbox>[2];
    }
  ) {
    prepareTestReadySandbox(sqlite, runtime, volume);
  },
  stopHarness: stopTestReadySandbox,
  lostHold(
    sqlite: Database.Database,
    {
      sandboxRuntimeId,
      sandboxBindingRef,
      epoch,
      settleAt,
      ticket,
    }: {
      sandboxRuntimeId: string;
      sandboxBindingRef: string;
      epoch: string;
      settleAt: string;
      ticket: { storageRef: string; attachmentGeneration: number; expectedRevision: number };
    }
  ) {
    sqlite
      .prepare(
        "UPDATE sandbox_runtime_records SET lifecycle_state = 'lost', cleanup_state = 'unknown' WHERE sandbox_runtime_id = ?"
      )
      .run(sandboxRuntimeId);
    completeSandboxStopAtomicInTransaction(sqlite, {
      sandboxBindingRef,
      originPhysicalEpoch: epoch,
      workspaceCleanupReadbackVerified: true,
      proofKind: 'host_fence_or_watermark',
      storageSettlement: { ...ticket, outcome: 'inspect_unreadable' },
      timestamp: settleAt,
    });
  },
  taskMember(
    sqlite: Database.Database,
    {
      address,
      operationState,
      participantId,
      launch,
      sandboxRuntimeId,
      sandboxBindingRef,
      epoch,
      now,
      settleAt,
    }: {
      address: Omit<Parameters<typeof sealTaskParticipantIngress>[1], 'timestamp'>;
      operationState: 'idle' | 'queued' | 'dispatched' | 'unknown';
      participantId: string;
      launch: string;
      sandboxRuntimeId: string;
      sandboxBindingRef: string;
      epoch: string;
      now: string;
      settleAt: string;
    }
  ) {
    settleAllocatedSandboxInTransaction(sqlite, {
      sandboxBindingRef,
      originPhysicalEpoch: epoch,
      outcome: 'ready',
      timestamp: now,
    });
    sqlite
      .prepare(`INSERT INTO harness_instance_records (
      harness_instance_id, sandbox_runtime_id, harness_binding_ref, harness_compatibility_key,
      runtime_family, adapter_id, adapter_version, protocol_version, capabilities_json,
      max_open_sessions, max_active_turns, open_session_count, active_turn_count,
      lifecycle_state, drain_state, next_sequence, operation_state, operation_id,
      operation_sequence, operation, created_at, updated_at
    ) VALUES ('harness', ?, 'harness-ref', 'compatibility', 'codex', 'codex', '1', 1,
      '{}', 8, 1, 0, 0, 'open', 'accepting', 1, ?, ?, ?, ?, ?, ?)`)
      .run(
        sandboxRuntimeId,
        operationState,
        operationState === 'idle' ? null : launch,
        operationState === 'idle' ? null : 1,
        operationState === 'idle' ? null : 'session.open',
        now,
        now
      );
    sqlite
      .prepare(`INSERT INTO harness_handles (
      harness_handle_id, harness_instance_id, launch_id, workspace_id,
      thread_id, binding_compatibility_key, effective_setup_generation, native_handle_state,
      next_turn_sequence, cleanup_state, created_at, updated_at, image_digest
    ) VALUES ('binding', 'harness', 'session', 'workspace', 'thread', 'compatible', 1, 'none',
      0, 'clean', ?, ?, 'image')`)
      .run(now, now);
    joinSandboxParticipantInTransaction(sqlite, {
      ...address,
      sandboxRuntimeId: sandboxRuntimeId,
      participantId,
      launchId: 'session',
      agentId: 'agent',
      turnId: 'turn',
      runOccurrenceId: 'run',
      principalId: 'principal',
      role: 'worker',
      sharingGroup: 'group',
      exposureDigest: 'digest',
      exposureVersion: '1',
      physicalGroupId: 'physical-group',
      originalLaunchRef: launch,
      launchSpecDigest: 'spec',
      originalPlacementRef: 'placement',
      attemptId: 'attempt',
      harnessHandleId: 'binding',
      harnessInstanceId: 'harness',
      harnessSequence: 1,
      timestamp: settleAt,
    });
  },
  installHandles(
    sqlite: Database.Database,
    {
      sandboxRuntimeId,
      handles,
      sandboxBindingRef,
      epoch,
      now,
    }: {
      sandboxRuntimeId: string;
      handles: string[];
      sandboxBindingRef: string;
      epoch: string;
      now: string;
    }
  ) {
    settleAllocatedSandboxInTransaction(sqlite, {
      sandboxBindingRef,
      originPhysicalEpoch: epoch,
      outcome: 'ready',
      timestamp: now,
    });
    for (const id of handles)
      sqlite
        .prepare(`INSERT INTO harness_instance_records
      (harness_instance_id,sandbox_runtime_id,harness_binding_ref,harness_compatibility_key,runtime_family,adapter_id,adapter_version,protocol_version,capabilities_json,max_open_sessions,max_active_turns,open_session_count,active_turn_count,lifecycle_state,drain_state,next_sequence,operation_state,created_at,updated_at)
      VALUES (?,?,?,?,'opencode','opencode','1',1,'{}',2,2,0,0,'open','accepting',1,'idle',?,?)`)
        .run(id, sandboxRuntimeId, id, id, now, now);
  },
  reserve(
    sqlite: Database.Database,
    { facts, allocation }: { facts: VolumeFacts; allocation: Allocation }
  ) {
    reserveVolume(sqlite, { facts: { ...facts, launchId: 'session' }, allocation });
    allocateSandboxInTransaction(sqlite, allocation);
  },
  ready(
    sqlite: Database.Database,
    {
      allocation,
      activate,
      settle,
    }: {
      allocation?: Allocation | undefined;
      activate?: Parameters<typeof activateWorkerStorageAttachment>[1];
      settle: Settlement;
    }
  ) {
    if (allocation) allocateSandboxInTransaction(sqlite, allocation);
    if (activate) activateWorkerStorageAttachment({ sqlite }, activate);
    settleAllocatedSandboxInTransaction(sqlite, settle);
  },
  stopLost(
    sqlite: Database.Database,
    stop: Parameters<typeof beginSandboxStopInTransaction>[1] & { sandboxRuntimeId: string }
  ) {
    beginSandboxStopInTransaction(sqlite, stop);
    markSandboxStopLostInTransaction(sqlite, {
      sandboxRuntimeId: stop.sandboxRuntimeId,
      timestamp: stop.timestamp,
    });
  },
  seal(sqlite: Database.Database, address: Parameters<typeof sealTaskParticipantIngress>[1]) {
    sealTaskParticipantIngress(sqlite, address, (turnId) => turnId === 'turn');
  },
  settle: settleAllocatedSandboxInTransaction,
  beginStop: beginSandboxStopInTransaction,
  stop: completeSandboxStopAtomicInTransaction,
  repeat: reserveSandboxDeleteRepeatInTransaction,
  resolveHold: resolveWorkerStorageWriterHoldInTransaction,
  adopt: adoptIdleSandboxInTransaction,
  join: joinSandboxParticipantInTransaction,
  close: closeSandboxParticipantInTransaction,
  bind: bindIdleParticipantInTransaction,
  inspect: withdrawOrContradictP3InspectionInTransaction,
  settleUnknown: settleP3UnknownOperationInTransaction,
  settleRun: settleParticipantRun,
};
export type FixtureWrites = typeof writes;
type Request = {
  path: string;
  kind: keyof FixtureWrites;
  input: Parameters<FixtureWrites[keyof FixtureWrites]>[1];
  done: Int32Array;
  port: MessagePort;
};
parentPort!.on('message', ({ path, kind, input, done, port }: Request) => {
  try {
    const sqlite = new Database(path, { fileMustExist: true });
    try {
      sqlite.pragma('foreign_keys = ON');
      sqlite.pragma('synchronous = FULL');
      const value = sqlite
        .transaction(() => Reflect.apply(writes[kind], undefined, [sqlite, input]))
        .immediate();
      port.postMessage({ value });
    } finally {
      sqlite.close();
    }
  } catch (error) {
    port.postMessage({ error });
  } finally {
    port.close();
    Atomics.store(done, 0, 1);
    Atomics.notify(done, 0);
  }
});
