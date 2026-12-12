import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import { expect, it, onTestFinished } from 'vitest';
import { getNanoHostRuntimeTarget } from '../runtime/nanohost-runtime-target-records.js';
import { createConfiguredWorkerLifecycleRuntime } from '../runtime/turn-executor-factory.js';
import {
  activateWorkerStorageAttachment,
  createWorkerStorageBinding,
  getWorkerStorageBinding,
  releaseWorkerStorageAttachment,
  reserveWorkerStorageAttachment,
} from '../runtime/worker-storage-binding-records.js';
import {
  mutateAdmittedTestNanoHost,
  openAdmittedTestNanoHost,
  readAdmittedTestNanoHost,
  testNanoHostRecoveryJoins,
} from '../test-support/admitted-nanohost.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { fixtureSandboxIdentity as nanoHostSandboxId } from '../test-support/sandbox-identity.js';
import { setTestNanoHostCensusNonempty } from '../test-support/sandbox-volume-fixture.js';
import { shutdownControlStoreWorkerClient } from './control-store-worker-client.js';
import { openCoreDb } from './db.js';
import {
  readDurableOriginalCommitByKey,
  readDurableOriginalCommitByRequestId,
} from './lifecycle-commit-p03.js';
import { applyMigrations } from './migrate.js';
import { transitionAdmittedNanoHostRuntimeTarget } from './nanohost-transport-owner.js';
import {
  allocateSandboxInTransaction,
  markSandboxStopLostInTransaction,
  reserveSandboxDeleteRepeatInTransaction,
  resolveWorkerStorageWriterHoldInTransaction,
  type SandboxDeleteRepeatDecision,
  settleAllocatedSandboxInTransaction,
} from './sandbox-allocation-native.js';
import {
  adoptIdleSandboxInTransaction,
  bindIdleParticipantInTransaction,
  closeSandboxParticipantInTransaction,
  joinSandboxParticipantInTransaction,
  sealTaskParticipantIngress,
  settleP3UnknownOperationInTransaction,
  withdrawOrContradictP3InspectionInTransaction,
} from './sandbox-participant-native.js';
import {
  beginSandboxStopInTransaction,
  completeSandboxStopAtomicInTransaction,
} from './sandbox-stop-atomic.js';

import { readTaskIngressProof } from './task-execution-census.js';

const epoch = 'hepoch_019af584-0000-7abc-8123-456789abcdef';
const now = '2026-11-21T00:00:00.000Z';
const settleAt = '2026-11-21T00:00:01.000Z';
const storageRef = 'original-volume';
const sandboxBindingRef = 'original-sandbox-binding';

it('D17: validates the attached Volume before checking the original H2 witness', async () => {
  const f = await allocation('d17-exact-adoption');
  f.owner.setup((sqlite) =>
    settleAllocatedSandboxInTransaction(sqlite, {
      sandboxBindingRef,
      originPhysicalEpoch: epoch,
      outcome: 'ready',
      timestamp: settleAt,
    })
  );
  const input = {
    sandboxRuntimeId: f.sandboxRuntimeId,
    storageRef,
    expectedStorageRevision: f.ticket().expectedRevision,
    expectedAttachmentGeneration: f.ticket().attachmentGeneration,
    bootId: 'd17-exact-boot',
    witness: {
      membershipRevision: 0,
      originPhysicalEpoch: epoch,
      connectionGeneration: 1,
      receipts: [],
    },
    timestamp: settleAt,
  };
  const adopt = (request: typeof input) =>
    f.owner.setup((sqlite) => adoptIdleSandboxInTransaction(sqlite, request));
  const wrongConnection = { ...input, witness: { ...input.witness, connectionGeneration: 2 } };
  expect(() =>
    adopt({ ...wrongConnection, expectedStorageRevision: input.expectedStorageRevision + 1 })
  ).toThrow('revision_conflict');
  expect(() => adopt(wrongConnection)).toThrow('census witness');
  adopt(input);
  expect(
    f.owner.read((sqlite) =>
      readDurableOriginalCommitByKey(sqlite, `sandbox-adopt:${f.sandboxRuntimeId}:${input.bootId}`)
    )
  ).toMatchObject({ objectName: 'Sandbox', committedState: 'Ready' });
});

async function allocation(seed: string, maxActiveTurns = 1) {
  const root = mkdtempSync(join(tmpdir(), 'openkit-sandbox-stop-'));
  const core = openCoreDb(root);
  onTestFinished(async () => {
    await shutdownControlStoreWorkerClient();
    core.sqlite.close();
    rmSync(root, { recursive: true, force: true });
  });
  applyMigrations(core);
  let admitted = await openAdmittedTestNanoHost(core);
  const owner = {
    setup: (write: (sqlite: Database.Database) => void) => mutateAdmittedTestNanoHost(core, write),
    read: <T>(query: (sqlite: Database.Database) => T) => readAdmittedTestNanoHost(core, query),
    async reopen() {
      await shutdownControlStoreWorkerClient();
      admitted = await openAdmittedTestNanoHost(core);
    },
  };
  const sandboxRuntimeId = testEntityId('sbxi', seed);
  const target = {
    targetId: 'target',
    identityId: 'host',
    deploymentId: 'deployment',
    observedAt: now,
  };
  await expect(
    transitionAdmittedNanoHostRuntimeTarget(admitted.value, { ...target, kind: 'allocate' })
  ).resolves.toMatchObject({ state: 'ready' });
  await expect(
    transitionAdmittedNanoHostRuntimeTarget(admitted.value, {
      ...target,
      kind: 'ready',
      connectionGeneration: 1,
      physicalEpoch: epoch,
      freshEmpty: true,
      predecessorFenced: true,
      ready: true,
      receiptStoreId: 'b'.repeat(64),
    })
  ).resolves.toMatchObject({ state: 'ready', value: { ready: true } });
  owner.setup((sqlite) => {
    const facts = {
      storageRef,
      workspaceId: 'workspace',
      runtimeTargetId: target.targetId,
      deploymentId: target.deploymentId,
      now,
      threadId: 'thread',
      responsibleUserId: 'principal',
      purpose: 'work' as const,
      layout: {
        family: 'fixture',
        version: '1',
        uid: 1000,
        gid: 1000,
        workingDirectory: '/workspace',
        platform: { architecture: 'amd64', os: 'linux' },
        targets: [{ target: '/workspace' }],
      },
    };
    const volume = createWorkerStorageBinding({ sqlite }, facts);
    reserveWorkerStorageAttachment(
      { sqlite },
      {
        ...facts,
        sandboxBindingRef,
        agentSessionId: 'session',
        expectedRevision: volume.revision,
        authorizeContributor: () => true,
      }
    );
    allocateSandboxInTransaction(sqlite, {
      sandboxRuntimeId,
      sandboxBindingRef,
      runtimeTargetId: target.targetId,
      originPhysicalEpoch: epoch,
      sandboxIntegrationBindingRef: 'integration',
      sandboxCompatibilityKey: 'compatibility',
      imageDigest: `sha256:${'a'.repeat(64)}`,
      createRequestId: 'original-create',
      allocDeadlineAt: '2026-11-21T00:05:00.000Z',
      maxActiveTurns,
      timestamp: now,
    });
  });
  const volume = () => owner.read((sqlite) => getWorkerStorageBinding({ sqlite }, { storageRef }))!;
  const ticket = () => ({
    storageRef,
    attachmentGeneration: volume().attachmentGeneration,
    expectedRevision: volume().revision,
  });
  const sandbox = () =>
    owner.read((sqlite) =>
      sqlite
        .prepare(`SELECT lifecycle_state AS state, drain_state AS drain,
    stop_deadline_at AS stopDeadlineAt FROM sandbox_runtime_records WHERE sandbox_runtime_id = ?`)
        .get(sandboxRuntimeId)
    );
  const hold = () =>
    owner.read((sqlite) =>
      sqlite
        .prepare('SELECT writer_hold FROM worker_storage_bindings WHERE storage_ref = ?')
        .pluck()
        .get(storageRef)
    );
  const pendingCreateCleanup = () =>
    admitted.value.owner.releaseIdleSandboxStorage({
      ...ticket(),
      kind: 'release',
      cleanupProved: true,
      sandboxStopPending: true,
      sandboxBindingRef,
      createOriginPhysicalEpoch: epoch,
      now: settleAt,
    });
  return {
    core,
    admitted,
    owner,
    sandboxRuntimeId,
    volume,
    ticket,
    sandbox,
    hold,
    pendingCreateCleanup,
    resolveHeld: (connectionGeneration: number) =>
      admitted.value.owner.harnessLifecycle({
        kind: 'sandbox.resolve-writer-hold',
        ...ticket(),
        sandboxBindingRef,
        observer: { targetId: target.targetId, physicalEpoch: epoch, connectionGeneration },
        outcome: 'lost',
        timestamp: settleAt,
      }),
    reserveRepeat: (stopRequestId: string, timestamp: string) =>
      admitted.value.owner.harnessLifecycle({
        kind: 'sandbox.reserve-delete-repeat',
        runtimeTargetId: target.targetId,
        originPhysicalEpoch: epoch,
        stopRequestId,
        timestamp,
        deleteRepeatSupported: true,
      }),
  };
}

it('S1 s1-b: a ReadyAck reaches Ready on the Online Epoch after a nonempty reattach', async () => {
  const f = await allocation('ready-after-nonempty-reattach');
  const runtimeTargetId = 'target';
  const receiptDigest = `sha256:${'a'.repeat(64)}`;
  f.owner.setup((sqlite) => setTestNanoHostCensusNonempty(sqlite, runtimeTargetId, epoch));
  expect(
    f.owner.read((sqlite) => getNanoHostRuntimeTarget({ sqlite }, runtimeTargetId))
  ).toMatchObject({
    ready: true,
    predecessorFenced: true,
    physicalEpoch: epoch,
    freshEmpty: false,
  });
  expect(f.sandbox()).toMatchObject({ state: 'allocating' });
  f.owner.setup((sqlite) =>
    settleAllocatedSandboxInTransaction(sqlite, {
      sandboxBindingRef,
      runtimeTargetId,
      originPhysicalEpoch: epoch,
      outcome: 'ready',
      liveAuthority: true,
      receiptDigest,
      timestamp: settleAt,
    })
  );
  expect(f.sandbox()).toMatchObject({ state: 'open' });
  expect(
    f.owner.read((sqlite) => readDurableOriginalCommitByRequestId(sqlite, 'original-create'))
  ).toMatchObject({
    edgeId: 'S1',
    committedState: 'Ready',
    receiptDigest,
  });
});

it('rr-s1-commit-path e: binds Stop completion to the original request and retained Host digest', async () => {
  const f = await allocation('stop-original-key');
  const stopRequestId = 'a'.repeat(64);
  const receiptDigest = `sha256:${'b'.repeat(64)}`;
  const pending = {
    sandboxRuntimeId: f.sandboxRuntimeId,
    sandboxBindingRef,
    originPhysicalEpoch: epoch,
    workspaceCleanupReadbackVerified: true,
    proofKind: 'stopped_ack' as const,
    timestamp: settleAt,
  };
  f.owner.setup((sqlite) => {
    sqlite
      .prepare(`UPDATE sandbox_runtime_records SET lifecycle_state = 'closing',
      drain_state = 'draining', stop_request_id = ?, stop_deadline_at = ?
      WHERE sandbox_runtime_id = ?`)
      .run(stopRequestId, settleAt, f.sandboxRuntimeId);
  });
  const complete = (key: string, digest: string) => {
    const result = { ...pending, stopRequestId: key, receiptDigest: digest };
    f.owner.setup((sqlite) => completeSandboxStopAtomicInTransaction(sqlite, result));
  };
  try {
    complete('c'.repeat(64), receiptDigest);
  } catch {
    // Refusal can be explicit; the durable state must remain unchanged either way.
  }
  expect.soft(f.sandbox()).toMatchObject({ state: 'closing' });
  complete(stopRequestId, receiptDigest);
  await f.owner.reopen();
  expect(f.sandbox()).toMatchObject({ state: 'stopped' });
  const readStop = () =>
    f.owner.read((sqlite) => readDurableOriginalCommitByRequestId(sqlite, stopRequestId));
  const completed = readStop();
  expect(completed).toMatchObject({
    requestId: stopRequestId,
    receiptDigest,
    committedState: 'Stopped',
  });
  try {
    complete(stopRequestId, `sha256:${'d'.repeat(64)}`);
  } catch {
    // An inconsistent replay cannot overwrite the original proof.
  }
  expect(readStop()).toEqual(completed);
});

it('rr-s1-commit-path f: the registered G4 writer cannot grant another repeat at the deadline', async () => {
  const f = await allocation('stop-repeat-deadline');
  const stopRequestId = 'e'.repeat(64);
  const deadline = '2026-11-21T00:00:04.000Z';
  f.owner.setup((sqlite) => {
    sqlite
      .prepare(`UPDATE sandbox_runtime_records SET lifecycle_state = 'closing',
      drain_state = 'draining', first_send_state = 'sent', stop_request_id = ?, stop_deadline_at = ?
      WHERE sandbox_runtime_id = ?`)
      .run(stopRequestId, deadline, f.sandboxRuntimeId);
  });
  f.owner.setup((sqlite) => {
    expect(
      reserveSandboxDeleteRepeatInTransaction(sqlite, {
        sandboxRuntimeId: f.sandboxRuntimeId,
        deleteRepeatSupported: true,
        now: settleAt,
      })
    ).toMatchObject({ kind: 'dispatch', stopRequestId });
  });
  const sendCount = () =>
    f.owner.read((sqlite) =>
      sqlite
        .prepare(
          'SELECT delete_repeat_count FROM sandbox_runtime_records WHERE sandbox_runtime_id = ?'
        )
        .pluck()
        .get(f.sandboxRuntimeId)
    );
  expect(sendCount()).toBe(1);
  await f.owner.reopen();
  const [decision] = await Promise.allSettled([f.reserveRepeat(stopRequestId, deadline)]);
  expect.soft(decision).toMatchObject({ status: 'fulfilled' });
  expect.soft(f.sandbox()).toMatchObject({ state: 'lost', stopDeadlineAt: deadline });
  expect(sendCount()).toBe(1);
});

it('S2: deadline maintenance expires an allocation without a Host poll', async () => {
  const f = await allocation('allocation-deadline-maintenance');
  const originalVolume = f.volume();
  const expire = (timestamp: string) =>
    f.admitted.value.owner.harnessLifecycle({
      kind: 'sandbox.expire-allocating',
      runtimeTargetId: 'target',
      timestamp,
    });
  await expire(settleAt);
  expect(f.sandbox()).toMatchObject({ state: 'allocating' });
  await expire('2026-11-21T00:05:00.000Z');
  await f.owner.reopen();
  expect(f.sandbox()).toMatchObject({ state: 'closing' });
  expect(f.volume()).toEqual(originalVolume);
});

it('A6/S2: same-Epoch Create failure without StoppedAck retains the original Sandbox and Volume', async () => {
  const f = await allocation('stop-after-create');
  const attached = f.volume();
  // The Create failure supplies storage evidence, not a physical Stop receipt.
  await f.pendingCreateCleanup();
  await f.owner.reopen();
  expect(f.sandbox()).toEqual({
    state: 'closing',
    drain: 'draining',
    stopDeadlineAt: expect.any(String),
  });
  expect(f.volume()).toEqual(attached);
});

it('A8/SC-17: S12, J2 and V2 commit together after verified cleanup readback', async () => {
  const f = await allocation('atomic-stopped');
  const locator = nanoHostSandboxId(f.sandboxRuntimeId);
  f.owner.setup((sqlite) => {
    sqlite
      .prepare(`UPDATE sandbox_runtime_records SET lifecycle_state = 'closing', drain_state = 'draining',
      stop_request_id = 'original-stop', stop_deadline_at = '2026-11-21T00:05:00.000Z'
      WHERE sandbox_runtime_id = ?`)
      .run(f.sandboxRuntimeId);
    sqlite
      .prepare(`INSERT INTO sandbox_participants (
      workspace_id, db_generation, sandbox_id, sandbox_incarnation, participant_id,
      agent_session_id, agent_id, thread_id, turn_id, run_occurrence_id, task_id, principal_id,
      role, sharing_group, exposure_digest, exposure_version, physical_group_id,
      original_launch_ref, launch_spec_digest, original_placement_ref, attempt_id,
      agent_session_runtime_binding_id, harness_instance_id, harness_sequence, state, schema_version
    ) VALUES ('workspace', 1, ?, ?, 'member', 'session', 'agent', 'thread', 'turn', 'run',
      'task', 'principal', 'harness', 'group', 'digest', '1', 'physical-group', 'launch',
      'spec', 'placement', 'attempt', 'session-binding', 'harness', 1, 'closing', 1)`)
      .run(locator, f.sandboxRuntimeId);
  });
  const member = () =>
    f.owner.read((sqlite) =>
      sqlite
        .prepare(
          'SELECT state FROM sandbox_participants WHERE sandbox_id = ? AND sandbox_incarnation = ?'
        )
        .pluck()
        .get(locator, f.sandboxRuntimeId)
    );
  const before = { sandbox: f.sandbox(), member: member(), volume: f.volume() };
  const stop = (workspaceCleanupReadbackVerified: boolean) =>
    f.owner.setup((sqlite) =>
      completeSandboxStopAtomicInTransaction(sqlite, {
        sandboxBindingRef,
        originPhysicalEpoch: epoch,
        workspaceCleanupReadbackVerified,
        proofKind: 'stopped_ack',
        storageSettlement: { ...f.ticket(), outcome: 'available' },
        timestamp: settleAt,
      })
    );
  expect(() => stop(false)).toThrow('verified Workspace cleanup readback');
  expect({ sandbox: f.sandbox(), member: member(), volume: f.volume() }).toEqual(before);

  f.owner.setup((sqlite) =>
    sqlite.exec(`CREATE TRIGGER abort_volume_release BEFORE UPDATE ON worker_storage_bindings
    WHEN new.state = 'idle' BEGIN SELECT RAISE(ABORT, 'fixture V2 write failed'); END`)
  );
  expect(() => stop(true)).toThrow('fixture V2 write failed');
  expect({ sandbox: f.sandbox(), member: member(), volume: f.volume() }).toEqual(before);
  const memberReceipt = () =>
    f.owner.read((sqlite) => readDurableOriginalCommitByKey(sqlite, 'participant-close:member:J2'));
  expect(memberReceipt()).toBeNull();
  f.owner.setup((sqlite) => sqlite.exec('DROP TRIGGER abort_volume_release'));

  stop(true);
  await f.owner.reopen();
  expect(f.sandbox()).toMatchObject({ state: 'stopped' });
  expect(member()).toBe('disposed');
  expect(f.volume()).toMatchObject({
    state: 'idle',
    currentSandboxBindingRef: null,
    attachmentGeneration: before.volume.attachmentGeneration,
  });
  const receipt = memberReceipt();
  expect(receipt).toMatchObject({ committedState: 'Disposed', edgeId: 'J2' });
  const intent = JSON.parse(receipt!.intentJson);
  expect(intent).toMatchObject({
    workspaceId: 'workspace',
    dbGeneration: 1,
    taskId: 'task',
    runOccurrenceId: 'run',
    participantId: 'member',
    sandboxRuntimeId: f.sandboxRuntimeId,
    wholeStopOriginalKey: `stop-complete:${f.sandboxRuntimeId}`,
  });
  expect(
    f.owner.read((sqlite) => readDurableOriginalCommitByKey(sqlite, intent.wholeStopOriginalKey))
  ).toMatchObject({ objectName: 'Sandbox', committedState: 'Stopped', edgeId: 'S12' });
});

it('S12/V2 (lane-C 8-05): proved factory cleanup commits Stopped and idle for the original writer', async () => {
  const f = await allocation('proved-factory-cleanup');
  const reserved = f.volume();
  const ticket = f.ticket();
  f.owner.setup((sqlite) => {
    activateWorkerStorageAttachment(
      { sqlite },
      {
        ...ticket,
        sandboxBindingRef,
        createOriginPhysicalEpoch: epoch,
        targets: reserved.targets.map((target) => ({ ...target, initialized: true })),
        now,
      }
    );
    settleAllocatedSandboxInTransaction(sqlite, {
      sandboxBindingRef,
      originPhysicalEpoch: epoch,
      outcome: 'ready',
      timestamp: now,
    });
  });
  expect(f.sandbox()).toMatchObject({ state: 'open' });
  f.owner.setup((sqlite) => {
    beginSandboxStopInTransaction(sqlite, {
      sandboxRuntimeId: f.sandboxRuntimeId,
      stopRequestId: 'original-stop',
      timestamp: now,
    });
  });
  expect(f.sandbox()).toMatchObject({ state: 'closing' });
  const attached = f.volume();
  expect(attached).toMatchObject({
    state: 'attached',
    currentSandboxBindingRef: sandboxBindingRef,
    targets: [{ initialized: true }],
  });
  const runtime = createConfiguredWorkerLifecycleRuntime({
    coreDb: f.core,
    env: {},
    nanoHostRecovery: testNanoHostRecoveryJoins(f.admitted),
  });
  onTestFinished(() => runtime.executionReconciler.stop());
  const { backend } = runtime.turnExecutor as unknown as {
    backend: {
      assertWorkspaceCaptureSettled(binding: string): Promise<Set<string>>;
      finishProvedSandboxCleanup(
        scope: {
          sandboxBindingRef: string;
          sandboxCompatibilityKey: string;
          writerCleanupProved: true;
        },
        workspaceReadback: Set<string>
      ): Promise<void>;
    };
  };
  const workspaceReadback = await backend.assertWorkspaceCaptureSettled(sandboxBindingRef);
  await backend.finishProvedSandboxCleanup(
    { sandboxBindingRef, sandboxCompatibilityKey: 'compatibility', writerCleanupProved: true },
    workspaceReadback
  );
  await f.owner.reopen();
  expect.soft(f.sandbox()).toMatchObject({ state: 'stopped' });
  expect(f.volume()).toMatchObject({
    state: 'idle',
    storageRef: attached.storageRef,
    attachmentGeneration: attached.attachmentGeneration,
    currentSandboxBindingRef: null,
  });
});

it('A9/D13: unreadable inspect preserves the writer; exact V3 loss cannot be released to Ready', async () => {
  const f = await allocation('writer-hold');
  const generation = f.volume().attachmentGeneration;
  f.owner.setup((sqlite) => {
    sqlite
      .prepare(
        "UPDATE sandbox_runtime_records SET lifecycle_state = 'lost', cleanup_state = 'unknown' WHERE sandbox_runtime_id = ?"
      )
      .run(f.sandboxRuntimeId);
    completeSandboxStopAtomicInTransaction(sqlite, {
      sandboxBindingRef,
      originPhysicalEpoch: epoch,
      workspaceCleanupReadbackVerified: true,
      proofKind: 'host_fence_or_watermark',
      storageSettlement: { ...f.ticket(), outcome: 'inspect_unreadable' },
      timestamp: settleAt,
    });
  });
  await f.owner.reopen();
  expect(f.sandbox()).toMatchObject({ state: 'stopped' });
  expect(f.volume()).toMatchObject({
    state: 'attached',
    attachmentGeneration: generation,
    currentSandboxBindingRef: sandboxBindingRef,
  });
  expect(f.hold()).toBe(1);
  const held = f.volume();
  await expect(f.resolveHeld(2)).rejects.toThrow();
  expect(f.volume()).toEqual(held);
  const resolve = (attachmentGeneration: number) =>
    f.owner.setup((sqlite) =>
      resolveWorkerStorageWriterHoldInTransaction(sqlite, {
        ...f.ticket(),
        attachmentGeneration,
        sandboxBindingRef,
        outcome: 'lost',
        timestamp: settleAt,
      })
    );
  expect(() => resolve(generation + 1)).toThrow('revision changed');
  expect(f.volume()).toEqual(held);
  resolve(generation);
  expect(f.volume()).toMatchObject({
    state: 'unknown',
    attachmentGeneration: generation,
    currentSandboxBindingRef: null,
  });
  expect(() =>
    f.owner.setup((sqlite) =>
      releaseWorkerStorageAttachment(
        { sqlite },
        {
          ...f.ticket(),
          cleanupProved: true,
          sandboxBindingRef: null,
        }
      )
    )
  ).toThrow('not releasable');
  expect(f.volume().state).toBe('unknown');
});

it('G4/SC-58: two lost Delete copies leave the original repeat eligible after reopen and backoff', async () => {
  const f = await allocation('repeat-original');
  const deadline = '2026-11-21T00:05:00.000Z';
  const original = 'delete-original';
  f.owner.setup((sqlite) =>
    sqlite
      .prepare(`UPDATE sandbox_runtime_records SET lifecycle_state = 'closing',
    drain_state = 'draining', stop_request_id = ?, stop_deadline_at = ? WHERE sandbox_runtime_id = ?`)
      .run(original, deadline, f.sandboxRuntimeId)
  );
  const reserve = (timestamp: string, deleteRepeatSupported = true) => {
    let result!: SandboxDeleteRepeatDecision;
    f.owner.setup((sqlite) => {
      result = reserveSandboxDeleteRepeatInTransaction(sqlite, {
        sandboxRuntimeId: f.sandboxRuntimeId,
        deleteRepeatSupported,
        now: timestamp,
      });
    });
    return result;
  };
  const volumeBefore = f.volume();
  let opportunity = now;
  for (const repeatCount of [1, 2, 3]) {
    const result = reserve(opportunity);
    if (result.kind !== 'dispatch') throw new Error(`Expected dispatch, got ${result.kind}`);
    expect(result).toMatchObject({
      stopRequestId: original,
      stopDeadlineAt: deadline,
      repeatCount,
    });
    await f.owner.reopen();
    expect(reserve(opportunity)).toEqual({ kind: 'wait', nextRepeatAt: result.nextRepeatAt });
    opportunity = result.nextRepeatAt;
  }
  expect(reserve(opportunity, false)).toEqual({
    kind: 'result_only_fallback',
    reason: 'capability_absent',
  });
  expect(
    f.owner.read((sqlite) =>
      sqlite
        .prepare(`SELECT delete_repeat_count, first_send_state
    FROM sandbox_runtime_records WHERE sandbox_runtime_id = ?`)
        .get(f.sandboxRuntimeId)
    )
  ).toEqual({ delete_repeat_count: 3, first_send_state: 'sent' });
  expect(f.sandbox()).toMatchObject({ state: 'closing', stopDeadlineAt: deadline });
  expect(f.volume()).toEqual(volumeBefore);
});

it('D17/SC-04: a first-carriage mismatch withdraws its slot, but a repeat requires exact late settlement', async () => {
  const f = await allocation('p3-inspection');
  f.owner.setup((sqlite) =>
    settleAllocatedSandboxInTransaction(sqlite, {
      sandboxBindingRef,
      originPhysicalEpoch: epoch,
      outcome: 'ready',
      timestamp: now,
    })
  );
  const slot = () =>
    f.owner.read((sqlite) =>
      sqlite
        .prepare(`SELECT operation_state AS state,
    operation_id AS operationId, drain_state AS drain, next_sequence AS nextSequence
    FROM harness_instance_records WHERE harness_instance_id = 'harness'`)
        .get()
    );
  const decide = (firstCarriage: boolean, operationId: string) =>
    f.owner.setup((sqlite) =>
      withdrawOrContradictP3InspectionInTransaction(sqlite, {
        harnessInstanceId: 'harness',
        operationId,
        sequence: 7,
        firstCarriage,
        reason: 'roster mismatch',
        timestamp: settleAt,
      })
    );
  f.owner.setup((sqlite) =>
    sqlite
      .prepare(`INSERT INTO harness_instance_records (
    harness_instance_id, sandbox_runtime_id, harness_binding_ref, harness_compatibility_key,
    runtime_family, adapter_id, adapter_version, protocol_version, capabilities_json,
    max_open_sessions, max_active_turns, open_session_count, active_turn_count,
    lifecycle_state, drain_state, next_sequence, operation_state, operation_id,
    operation_sequence, operation, created_at, updated_at
  ) VALUES ('harness', ?, 'binding-harness', 'compatibility', 'codex', 'codex', '1', 1,
    '{}', 8, 1, 0, 0, 'open', 'accepting', 7, 'queued', 'before-write', 7, 'session.inspect', ?, ?)`)
      .run(f.sandboxRuntimeId, now, now)
  );
  decide(true, 'before-write');
  expect(slot()).toEqual({ state: 'idle', operationId: null, drain: 'accepting', nextSequence: 7 });
  // Seed the subsequent original after it was already sent, so its contradiction cannot withdraw it.
  f.owner.setup((sqlite) =>
    sqlite.exec(`UPDATE harness_instance_records SET operation_state = 'dispatched',
    operation_id = 'sent-original', operation_sequence = 7, operation = 'session.inspect' WHERE harness_instance_id = 'harness'`)
  );
  decide(false, 'sent-original');
  await f.owner.reopen();
  expect(slot()).toEqual({
    state: 'unknown',
    operationId: 'sent-original',
    drain: 'draining',
    nextSequence: 7,
  });
  const settle = (sequence: number) =>
    f.owner.setup((sqlite) =>
      settleP3UnknownOperationInTransaction(sqlite, {
        harnessInstanceId: 'harness',
        operationId: 'sent-original',
        sequence,
        resultJson: '{}',
        resultFingerprint: 'f'.repeat(64),
        timestamp: settleAt,
      })
    );
  expect(() => settle(8)).toThrow('exact original operation');
  expect(slot()).toMatchObject({ state: 'unknown' });
  settle(7);
  expect(slot()).toEqual({
    state: 'settled',
    operationId: 'sent-original',
    drain: 'draining',
    nextSequence: 8,
  });
  expect(
    f.owner.read((sqlite) =>
      readDurableOriginalCommitByKey(sqlite, 'p3-settle:harness:sent-original')
    )
  ).toMatchObject({ receiptDigest: `sha256:${'f'.repeat(64)}` });
});

it.each(['idle', 'queued', 'dispatched', 'unknown'] as const)(
  'L0/J2 Task ingress: a %s launch requires its own disposition after reopen',
  async (operationState) => {
    const f = await allocation(`task-ingress-${operationState}`);
    const address = {
      workspaceId: 'workspace',
      dbGeneration: 1,
      threadId: 'thread',
      taskId: 'assigned-task',
      stopOriginalKey: 'task-stop:assigned-task:original',
    };
    const participantId = testEntityId('sp', 'task-member');
    const launch = 'original-session-open';
    f.owner.setup((sqlite) => {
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
          f.sandboxRuntimeId,
          operationState,
          operationState === 'idle' ? null : launch,
          operationState === 'idle' ? null : 1,
          operationState === 'idle' ? null : 'session.open',
          now,
          now
        );
      sqlite
        .prepare(`INSERT INTO agent_session_runtime_bindings (
      agent_session_runtime_binding_id, harness_instance_id, agent_session_id, workspace_id,
      thread_id, agent_session_compatibility_key, effective_setup_generation, native_handle_state,
      lifecycle_state, next_turn_sequence, cleanup_state, created_at, updated_at, image_digest
    ) VALUES ('binding', 'harness', 'session', 'workspace', 'thread', 'compatible', 1, 'none',
      'opening', 1, 'clean', ?, ?, 'image')`)
        .run(now, now);
      joinSandboxParticipantInTransaction(sqlite, {
        ...address,
        sandboxRuntimeId: f.sandboxRuntimeId,
        participantId,
        agentSessionId: 'session',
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
        agentSessionRuntimeBindingId: 'binding',
        harnessInstanceId: 'harness',
        harnessSequence: 1,
        timestamp: settleAt,
      });
    });
    await f.owner.reopen();
    f.owner.setup((sqlite) =>
      sealTaskParticipantIngress(
        sqlite,
        { ...address, timestamp: settleAt },
        (turnId) => turnId === 'turn'
      )
    );
    const read = () => f.owner.read((sqlite) => readTaskIngressProof(sqlite, address)?.members);
    if (operationState === 'queued' || operationState === 'idle') {
      const j2Key = `participant-close:${participantId}:J2`;
      expect(read()).toMatchObject([{ participantId, j2Key, isolationKey: null }]);
      const neverSent = f.owner.read((sqlite) =>
        readDurableOriginalCommitByKey(sqlite, `participant-never-sent:${launch}`)
      );
      expect(neverSent).toMatchObject({ committedState: 'NeverSent' });
      expect(JSON.parse(neverSent!.intentJson)).toMatchObject({
        participantId,
        launchRef: launch,
        sequence: 1,
        runOccurrenceId: 'run',
        incarnationId: f.sandboxRuntimeId,
      });
      expect(
        f.owner.read((sqlite) =>
          sqlite
            .prepare(`SELECT operation_state, operation_id
      FROM harness_instance_records WHERE harness_instance_id = 'harness'`)
            .get()
        )
      ).toEqual({ operation_state: 'idle', operation_id: null });
      await f.owner.reopen();
      expect(read()).toMatchObject([{ participantId, j2Key, isolationKey: null }]);
    } else {
      expect(read()).toMatchObject([{ participantId, j2Key: null, isolationKey: null }]);
      expect(
        f.owner.read((sqlite) =>
          readDurableOriginalCommitByKey(sqlite, `participant-never-sent:${launch}`)
        )
      ).toBeNull();
      f.owner.setup((sqlite) => {
        beginSandboxStopInTransaction(sqlite, {
          sandboxRuntimeId: f.sandboxRuntimeId,
          sandboxBindingRef,
          stopRequestId: 'a'.repeat(64),
          timestamp: settleAt,
        });
        markSandboxStopLostInTransaction(sqlite, {
          sandboxRuntimeId: f.sandboxRuntimeId,
          timestamp: settleAt,
        });
      });
      expect(read()).toMatchObject([
        { participantId, j2Key: null, isolationKey: `sandbox-lost:${f.sandboxRuntimeId}:${epoch}` },
      ]);
    }
  }
);

it.each(['changed spec', 'competing resident'] as const)(
  'L0/G2: original JOIN replays once and a %s cannot consume another place',
  async (fault) => {
    // N=2 leaves space for an independent member: mere capacity denial must not pass this case.
    const f = await allocation(`t1-join-${fault}`, 2);
    f.owner.setup((sqlite) =>
      settleAllocatedSandboxInTransaction(sqlite, {
        sandboxBindingRef,
        originPhysicalEpoch: epoch,
        outcome: 'ready',
        timestamp: now,
      })
    );
    const key = 'exact-launch';
    const input = {
      workspaceId: 'workspace',
      dbGeneration: 1,
      sandboxRuntimeId: f.sandboxRuntimeId,
      participantId: testEntityId('sp', 'exact-resident'),
      agentSessionId: 'session',
      agentId: 'agent',
      threadId: 'thread',
      turnId: 'queued-turn',
      runOccurrenceId: 'reserved-run',
      principalId: 'principal',
      role: 'harness',
      sharingGroup: 'group',
      exposureDigest: 'digest',
      exposureVersion: '1',
      physicalGroupId: 'group-original',
      originalLaunchRef: key,
      launchSpecDigest: 'original-spec',
      originalPlacementRef: 'placement',
      attemptId: 'attempt',
      agentSessionRuntimeBindingId: 'binding',
      harnessInstanceId: 'harness',
      harnessSequence: 1,
      timestamp: settleAt,
    };
    const join = (spec = input) =>
      f.owner.setup((sqlite) => joinSandboxParticipantInTransaction(sqlite, spec));
    const read = () =>
      f.owner.read((sqlite) => ({
        members: sqlite
          .prepare(
            `SELECT * FROM sandbox_participants WHERE sandbox_incarnation=? ORDER BY participant_id`
          )
          .all(f.sandboxRuntimeId),
        sandbox: sqlite
          .prepare(
            `SELECT membership_revision, max_active_turns FROM sandbox_runtime_records WHERE sandbox_runtime_id=?`
          )
          .get(f.sandboxRuntimeId),
        receipt: readDurableOriginalCommitByKey(sqlite, `participant-join:${key}`),
      }));
    join();
    const original = read();
    expect(original.members).toHaveLength(1);
    expect(original.sandbox).toEqual({ membership_revision: 1, max_active_turns: 2 });
    expect(original.receipt).toMatchObject({ committedState: 'Claimed', requestId: key });
    await f.owner.reopen();
    join();
    expect(read()).toEqual(original);
    const changed =
      fault === 'changed spec'
        ? { ...input, launchSpecDigest: 'different-spec' }
        : {
            ...input,
            participantId: testEntityId('sp', 'conflicting-resident'),
            originalLaunchRef: 'different-launch',
            physicalGroupId: 'different-group',
            turnId: 'other-queued-turn',
            runOccurrenceId: 'other-run',
            attemptId: 'other-attempt',
          };
    expect.soft(() => join(changed)).toThrow(/conflict|resident|binding|spec|claim/i);
    expect(read()).toEqual(original);
  }
);

it('S4/S5/S7, J1/J2: BIND reuses the place; J2 cannot undo an original whole Stop', async () => {
  const f = await allocation('member-lifecycle');
  const placement = {
    workspaceId: 'workspace',
    dbGeneration: 1,
    sandboxRuntimeId: f.sandboxRuntimeId,
  };
  const first = testEntityId('sp', 'first-member');
  const next = testEntityId('sp', 'next-member');
  const join = (participantId: string) =>
    f.owner.setup((sqlite) =>
      joinSandboxParticipantInTransaction(sqlite, {
        ...placement,
        participantId,
        agentSessionId: `session-${participantId}`,
        agentId: 'agent',
        threadId: 'thread',
        turnId: 'run-a',
        runOccurrenceId: 'run-a',
        principalId: 'principal',
        role: 'harness',
        sharingGroup: 'group',
        exposureDigest: 'digest',
        exposureVersion: '1',
        physicalGroupId: 'physical-group',
        originalLaunchRef: `launch-${participantId}`,
        launchSpecDigest: 'spec',
        originalPlacementRef: 'placement',
        attemptId: 'attempt-a',
        agentSessionRuntimeBindingId: `binding-${participantId}`,
        harnessInstanceId: `harness-${participantId}`,
        harnessSequence: 1,
        timestamp: settleAt,
      })
    );
  const close = (participantId: string, phase: 'begin' | 'dispose') =>
    f.owner.setup((sqlite) =>
      closeSandboxParticipantInTransaction(sqlite, {
        ...placement,
        participantId,
        phase,
        timestamp: settleAt,
      })
    );
  const readMember = (participantId: string) =>
    f.owner.read((sqlite) =>
      sqlite
        .prepare(`SELECT state,
    run_occurrence_id AS run FROM sandbox_participants WHERE participant_id = ?`)
        .get(participantId)
    );
  const slot = () =>
    f.owner.read((sqlite) =>
      sqlite
        .prepare(`SELECT membership_revision AS revision, whole_retirement_pinned AS pinned,
    lifecycle_state AS state FROM sandbox_runtime_records WHERE sandbox_runtime_id = ?`)
        .get(f.sandboxRuntimeId)
    );
  f.owner.setup((sqlite) =>
    settleAllocatedSandboxInTransaction(sqlite, {
      sandboxBindingRef,
      originPhysicalEpoch: epoch,
      outcome: 'ready',
      timestamp: settleAt,
    })
  );
  const adopt = (expectedStorageRevision: number, witness: boolean) =>
    f.owner.setup((sqlite) =>
      adoptIdleSandboxInTransaction(sqlite, {
        sandboxRuntimeId: f.sandboxRuntimeId,
        storageRef,
        expectedStorageRevision,
        expectedAttachmentGeneration: f.ticket().attachmentGeneration,
        bootId: 'new-boot',
        preBootOriginalCensusWitnessVerified: witness,
        timestamp: settleAt,
      })
    );
  // r14/admission.bind: do not rely on the pre-boot census after the selected Volume revision changed.
  expect(() => adopt(f.ticket().expectedRevision + 1, false)).toThrow('revision_conflict');
  expect(() => adopt(f.ticket().expectedRevision, false)).toThrow('census witness');
  adopt(f.ticket().expectedRevision, true);
  expect(
    f.owner.read((sqlite) =>
      sqlite
        .prepare(`SELECT adoption_boot_id, adoption_membership_revision
    FROM sandbox_runtime_records WHERE sandbox_runtime_id = ?`)
        .get(f.sandboxRuntimeId)
    )
  ).toEqual({ adoption_boot_id: 'new-boot', adoption_membership_revision: 0 });
  join(first);
  join(first); // Exact retry must not charge the only place twice.
  expect(() => join(next)).toThrow('capacity N is exhausted');
  f.owner.setup((sqlite) =>
    bindIdleParticipantInTransaction(sqlite, {
      ...placement,
      participantId: first,
      turnId: 'run-b',
      runOccurrenceId: 'run-b',
      attemptId: 'attempt-b',
      harnessSequence: 2,
      timestamp: settleAt,
    })
  );
  expect(readMember(first)).toEqual({ state: 'claimed', run: 'run-b' });
  expect(slot()).toMatchObject({ revision: 1 });
  close(first, 'begin');
  expect(() => join(next)).toThrow('capacity N is exhausted');
  close(first, 'dispose');
  expect(slot()).toMatchObject({ state: 'open', pinned: 0 });
  join(next);
  // Claimed alone is not boot-busy (D4/D17); use the real S7 owner for this teardown cut.
  f.owner.setup((sqlite) =>
    beginSandboxStopInTransaction(sqlite, {
      sandboxRuntimeId: f.sandboxRuntimeId,
      stopRequestId: 'member-lifecycle-whole-stop',
      timestamp: settleAt,
    })
  );
  await f.owner.reopen();
  expect(slot()).toMatchObject({ state: 'closing', pinned: 1 });
  expect(readMember(next)).toMatchObject({ state: 'closing' });
  close(next, 'dispose');
  expect(slot()).toMatchObject({ state: 'closing', pinned: 1 });
});
