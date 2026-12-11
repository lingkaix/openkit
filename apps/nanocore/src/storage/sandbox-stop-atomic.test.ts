import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import { expect, it, onTestFinished } from 'vitest';
import { nanoHostSandboxId } from '../runtime/nanohost-effect-identity.js';
import {
  createWorkerStorageBinding,
  getWorkerStorageBinding,
  releaseWorkerStorageAttachment,
  reserveWorkerStorageAttachment,
} from '../runtime/worker-storage-binding-records.js';
import {
  mutateAdmittedTestNanoHost,
  openAdmittedTestNanoHost,
  readAdmittedTestNanoHost,
} from '../test-support/admitted-nanohost.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { shutdownControlStoreWorkerClient } from './control-store-worker-client.js';
import { openCoreDb } from './db.js';
import { applyMigrations } from './migrate.js';
import { transitionAdmittedNanoHostRuntimeTarget } from './nanohost-transport-owner.js';
import {
  allocateSandboxInTransaction,
  resolveWorkerStorageWriterHoldInTransaction,
} from './sandbox-allocation-native.js';
import { completeSandboxStopAtomicInTransaction } from './sandbox-stop-atomic.js';

const epoch = 'hepoch_019af584-0000-7abc-8123-456789abcdef';
const now = '2026-11-21T00:00:00.000Z';
const settleAt = '2026-11-21T00:00:01.000Z';
const storageRef = 'original-volume';
const sandboxBindingRef = 'original-sandbox-binding';

async function allocation(seed: string) {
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
      maxActiveTurns: 1,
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
  return { owner, sandboxRuntimeId, volume, ticket, sandbox, hold, pendingCreateCleanup };
}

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
      agent_session_id, agent_id, thread_id, turn_id, run_occurrence_id, principal_id,
      role, sharing_group, exposure_digest, exposure_version, physical_group_id,
      original_launch_ref, launch_spec_digest, original_placement_ref, attempt_id,
      agent_session_runtime_binding_id, harness_instance_id, harness_sequence, state, schema_version
    ) VALUES ('workspace', 1, ?, ?, 'member', 'session', 'agent', 'thread', 'turn', 'run',
      'principal', 'harness', 'group', 'digest', '1', 'physical-group', 'launch',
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
});

it('A9/D13: unreadable inspect preserves the writer; exact V3 loss cannot be released to Ready', async () => {
  const f = await allocation('writer-hold');
  const generation = f.volume().attachmentGeneration;
  f.owner.setup((sqlite) => {
    sqlite
      .prepare(
        "UPDATE sandbox_runtime_records SET lifecycle_state = 'lost' WHERE sandbox_runtime_id = ?"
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
