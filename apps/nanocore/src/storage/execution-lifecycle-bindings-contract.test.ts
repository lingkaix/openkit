import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { allocateEntityId, LifecycleGateError } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { listWorkspaceAuditEvents } from '../audit-events.js';
import type { CoreServices } from '../composition/core-module.js';
import { createExecutionModule } from '../composition/execution.js';
import { mutateNanoHostRuntimeTargetOffMain } from '../runtime/nanohost-runtime-target-records.js';
import { admitCoreScheduler } from '../runtime/scheduler-admission-operations.js';
import { readFrozenSchedulerInputOffMain } from '../runtime/scheduler-dispatch-frozen-input.js';
import { stageSchedulerStartInput } from '../runtime/scheduler-input-staging.js';
import {
  clearWorkerCheckpointOffMain,
  findWorkerCheckpointByTurnOffMain,
  getWorkerCheckpointOffMain,
  listExportableWorkerCheckpointsOffMain,
  listThreadWorkerCheckpointsOffMain,
  updateWorkerCheckpoint,
  upsertWorkerCheckpoint,
} from '../runtime/worker-checkpoints.js';
import {
  prepareWorkerStorageContributor,
  type WorkerStorageLayout,
} from '../runtime/worker-storage-binding-records.js';
import { createStorageFixture } from '../test-support/storage-fixture.js';
import { shutdownAllCoreStorageClients } from './core-write-entry.js';
import {
  createStorageOperationRegistry,
  defineOwnerStorageOperations,
  executeRegisteredStorageWrite,
  type StorageAuthorityDecision,
} from './core-write-operation-table.js';
import { coreDbPath, serverStoragePath } from './fs-layout.js';
import { runLifecycleTransition, runObjectFactWrite } from './lifecycle-commit-p03.js';
import { listWorkspaceSchedulerAdmissionsOffMain } from './scheduler-storage-ops.js';
import { CORE_CALLER } from './storage-caller.js';
import {
  getWorkerBackendSessionByPackageOffMain,
  listWorkerBackendSessionsOffMain,
  listWorkspaceTurnBackendSessionsOffMain,
  mutateWorkerBackendSessionOffMain,
  readHarnessAdapterIdOffMain,
  readWorkerBackendSessionOffMain,
} from './worker-backend-session-storage-ops.js';
import {
  listWorkerStorageBindingsOffMain,
  mutateWorkerStorageBindingOffMain,
  readWorkerStorageBindingForSandboxOffMain,
  readWorkerStorageBindingOffMain,
  wipeDeletedWorkspaceVolumesOffMain,
} from './worker-storage-binding-storage-ops.js';
import {
  findWorkspaceWorkInputRefOffMain,
  readWorkspaceWorkInputOffMain,
  stageWorkspaceWorkInputOffMain,
} from './workspace-work-inputs-storage-ops.js';

const roots: string[] = [];

afterEach(async () => {
  await shutdownAllCoreStorageClients();
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function createNanoHostFixture(): { readonly dataRoot: string; readonly nhPath: string } {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-exec-bindings-'));
  roots.push(dataRoot);

  const corePath = coreDbPath(dataRoot);
  mkdirSync(dirname(corePath), { recursive: true });
  const core = new Database(corePath);
  core.pragma('journal_mode = WAL');
  core.exec(
    readFileSync(
      fileURLToPath(new URL('../../drizzle/core/0000_baseline.sql', import.meta.url)),
      'utf8'
    )
  );
  core.close();

  const nhPath = serverStoragePath(dataRoot, 'nanohost');
  mkdirSync(dirname(nhPath), { recursive: true });
  const nh = new Database(nhPath);
  nh.pragma('journal_mode = WAL');
  nh.exec(
    readFileSync(
      fileURLToPath(
        new URL('../../drizzle/extensions/nanohost/0000_baseline.sql', import.meta.url)
      ),
      'utf8'
    )
  );
  nh.close();

  return { dataRoot, nhPath };
}

/** Records that a Sandbox was asked to stop and that its Host reported it stopped. */
function stopAllocatingSandbox(nhPath: string, sandboxRuntimeId: string, physicalEpoch: string) {
  const ops = defineOwnerStorageOperations('Execution', {
    stop: {
      kind: 'write',
      op: 'test.sandbox.stop',
      families: ['nanohost'],
      lifecycleObjects: ['Sandbox'],
      effects: () => [{ object: 'Sandbox', subjectKey: { sandboxRuntimeId }, endsIn: ['Stopped'] }],
      validateInput: (p: unknown) => p as Record<string, never>,
      bindSubject: () => 'nanohost',
      authorize: (): StorageAuthorityDecision<true> => ({ allowed: true, grant: true }),
      validateOutput: (v: unknown) => v as string,
      answer: {
        requested: () => sandboxRuntimeId,
        key: (r: string) => r,
        project: () => sandboxRuntimeId,
      },
      receipt: { mode: 'none' },
      handler: (ctx): void => {
        const at = '2026-12-22T01:02:30.000Z';
        const common = {
          object: 'Sandbox',
          ownerModule: 'Execution',
          subjectKey: { sandboxRuntimeId },
          recordOriginalCommit: false,
          committedAt: at,
          decide: () => ({ authorized: true, patch: { updatedAt: at } }),
        } as const;
        runLifecycleTransition(ctx.tx, {
          ...common,
          edgeId: 'S2',
          expectedVersion: 0,
          originalKey: `sbx-s2:${sandboxRuntimeId}`,
        });
        runLifecycleTransition(ctx.tx, {
          ...common,
          edgeId: 'S12',
          expectedVersion: 1,
          originalKey: `sbx-s12:${sandboxRuntimeId}`,
          evidence: { reports: 'stopped', physicalEpoch },
        });
      },
    },
  });
  const db = new Database(nhPath);
  try {
    executeRegisteredStorageWrite(
      createStorageOperationRegistry([ops]),
      db,
      'nanohost',
      'nanohost',
      undefined,
      'test.sandbox.stop',
      {}
    );
  } finally {
    db.close();
  }
}

describe('Execution lifecycle bindings (Volume, Sandbox, SandboxParticipant) & backend sessions', () => {
  it('enforces Volume lifecycle transitions (V1-V8), coupled Sandbox(Allocating), and terminal immutability off-Main', async () => {
    const { dataRoot, nhPath } = createNanoHostFixture();
    const epoch = allocateEntityId('hepoch');
    await mutateNanoHostRuntimeTargetOffMain(dataRoot, {
      kind: 'allocate',
      targetId: 'nh_vol',
      identityId: 'nh_vol',
      deploymentId: 'dep_vol',
      observedAt: '2026-12-22T01:00:00.000Z',
    });
    await mutateNanoHostRuntimeTargetOffMain(dataRoot, {
      kind: 'ready',
      targetId: 'nh_vol',
      identityId: 'nh_vol',
      deploymentId: 'dep_vol',
      connectionGeneration: 1,
      predecessorFenced: true,
      ready: true,
      freshEmpty: true,
      physicalEpoch: epoch,
      receiptStoreId: 'a'.repeat(64),
      observedAt: '2026-12-22T01:00:05.000Z',
    });

    const workspaceId = allocateEntityId('ws');
    const threadId = allocateEntityId('th');
    const userId = allocateEntityId('usr');
    const sandboxId = allocateEntityId('sbxi');
    const layout: WorkerStorageLayout = {
      family: 'openkit-base',
      version: '1',
      uid: 1000,
      gid: 1000,
      workingDirectory: '/workspace',
      platform: { architecture: 'x86_64', os: 'linux' },
      targets: [{ target: '/workspace' }],
    };

    const ref1 = 'vol_test_1';
    const c1 = prepareWorkerStorageContributor(
      { storageRef: ref1, workspaceId, contributors: [] },
      { workspaceId, threadId, responsibleUserId: userId, layout, purpose: 'work' },
      '2026-12-22T01:01:00.000Z',
      1
    );
    const attached = await mutateWorkerStorageBindingOffMain(dataRoot, {
      kind: 'create-and-reserve',
      storageRef: ref1,
      expectedRevision: 1,
      deploymentId: 'dep_vol',
      runtimeTargetId: 'nh_vol',
      workspaceId,
      layout,
      responsibleUserId: userId,
      threadId,
      purpose: 'work',
      launchId: 'launch_vol_1',
      sandboxBindingRef: 'sbx_bind_1',
      authorizedContributorRefs: [c1.contributorRef],
      sandboxAllocation: {
        sandboxRuntimeId: sandboxId,
        sandboxBindingRef: 'sbx_bind_1',
        sandboxIntegrationBindingRef: 'sbx_int_1',
        sandboxCompatibilityKey: 'compat_vol_1',
        originPhysicalEpoch: epoch,
        imageDigest: `sha256:${'b'.repeat(64)}`,
        createRequestId: 'req_create_vol_1',
        allocDeadlineAt: '2026-12-22T01:10:00.000Z',
        maxActiveTurns: 1,
      },
      now: '2026-12-22T01:01:00.000Z',
    });
    expect(attached.state).toBe('attached');
    expect(attached.revision).toBe(2);
    expect(attached.attachmentGeneration).toBe(1);
    expect(
      (await readWorkerStorageBindingForSandboxOffMain(dataRoot, 'sbx_bind_1'))?.storageRef
    ).toBe(ref1);
    expect(
      (await listWorkerStorageBindingsOffMain(dataRoot, workspaceId)).map((b) => b.storageRef)
    ).toEqual([ref1]);

    // Verify coupled Sandbox(Allocating) was created atomically in the same transaction.
    const nh = new Database(nhPath, { readonly: true });
    try {
      const sbx = nh
        .prepare('SELECT lifecycle_state FROM sandbox_runtime_records WHERE sandbox_runtime_id = ?')
        .get(sandboxId) as { lifecycle_state: string } | undefined;
      expect(sbx?.lifecycle_state).toBe('allocating');
    } finally {
      nh.close();
    }

    // Activate (fact write on Attached) initializes targets under exact create Epoch.
    const activated = await mutateWorkerStorageBindingOffMain(dataRoot, {
      kind: 'activate',
      storageRef: ref1,
      expectedRevision: 2,
      attachmentGeneration: 1,
      sandboxBindingRef: 'sbx_bind_1',
      createOriginPhysicalEpoch: epoch,
      targets: attached.targets.map((t) => ({ ...t, initialized: true })),
      now: '2026-12-22T01:02:00.000Z',
    });
    expect(activated.revision).toBe(3);
    expect(activated.targets.every((t) => t.initialized)).toBe(true);

    // Release without cleanup proof fails closed; with proof transitions V2 (Attached -> Ready).
    await expect(
      mutateWorkerStorageBindingOffMain(dataRoot, {
        kind: 'release',
        storageRef: ref1,
        expectedRevision: 3,
        attachmentGeneration: 1,
        cleanupProved: false,
        sandboxBindingRef: 'sbx_bind_1',
        createOriginPhysicalEpoch: epoch,
      })
    ).rejects.toMatchObject({ code: 'storage_fenced' });

    // The Volume keeps its Sandbox until that Sandbox is stopped and its own Host says so.
    const release = {
      kind: 'release',
      storageRef: ref1,
      expectedRevision: 3,
      attachmentGeneration: 1,
      cleanupProved: true,
      sandboxBindingRef: 'sbx_bind_1',
      createOriginPhysicalEpoch: epoch,
      now: '2026-12-22T01:03:00.000Z',
    } as const;
    await expect(mutateWorkerStorageBindingOffMain(dataRoot, release)).rejects.toThrow(
      LifecycleGateError
    );
    // A second Sandbox cannot take the Volume while the first allocating Sandbox still holds it (A3).
    const secondSandboxId = allocateEntityId('sbxi');
    const c2 = prepareWorkerStorageContributor(
      { storageRef: ref1, workspaceId, contributors: [] },
      { workspaceId, threadId, responsibleUserId: userId, layout, purpose: 'work' },
      '2026-12-22T01:03:05.000Z',
      2
    );
    await expect(
      mutateWorkerStorageBindingOffMain(dataRoot, {
        kind: 'reserve-existing',
        storageRef: ref1,
        expectedRevision: 3,
        runtimeTargetId: 'nh_vol',
        workspaceId,
        layout,
        responsibleUserId: userId,
        threadId,
        purpose: 'work',
        launchId: 'launch_vol_2',
        sandboxBindingRef: 'sbx_bind_2',
        authorizedContributorRefs: [c1.contributorRef, c2.contributorRef],
        sandboxAllocation: {
          sandboxRuntimeId: secondSandboxId,
          sandboxBindingRef: 'sbx_bind_2',
          sandboxIntegrationBindingRef: 'sbx_int_2',
          sandboxCompatibilityKey: 'compat_vol_2',
          originPhysicalEpoch: epoch,
          imageDigest: `sha256:${'b'.repeat(64)}`,
          createRequestId: 'req_create_vol_2',
          allocDeadlineAt: '2026-12-22T01:10:00.000Z',
          maxActiveTurns: 1,
        },
        now: '2026-12-22T01:03:05.000Z',
      })
    ).rejects.toMatchObject({ code: 'occupied' });

    await expect(
      mutateWorkerStorageBindingOffMain(dataRoot, {
        kind: 'mark-unknown',
        storageRef: ref1,
        expectedRevision: 3,
        attachmentGeneration: 1,
        sandboxBindingRef: 'sbx_bind_1',
      })
    ).rejects.toThrow(LifecycleGateError);
    stopAllocatingSandbox(nhPath, sandboxId, epoch);
    const { createOriginPhysicalEpoch: _epoch, ...withoutEpoch } = release;
    await expect(
      mutateWorkerStorageBindingOffMain(dataRoot, withoutEpoch as unknown as typeof release)
    ).rejects.toMatchObject({ code: 'storage_fenced' });
    const released = await mutateWorkerStorageBindingOffMain(dataRoot, release);
    expect(released.state).toBe('idle');
    expect(released.revision).toBe(4);
    expect(await readWorkerStorageBindingForSandboxOffMain(dataRoot, 'sbx_bind_1')).toBeNull();

    // Materialized Volume refuses hostless V6 delete; enters Deleting via V5 and Deleted via V7 with live Epoch.
    await expect(
      mutateWorkerStorageBindingOffMain(dataRoot, {
        kind: 'purge-pending',
        storageRef: ref1,
        expectedRevision: 4,
        hostless: true,
        now: '2026-12-22T01:03:50.000Z',
      })
    ).rejects.toMatchObject({ code: 'purge_blocked' });

    const deleting = await mutateWorkerStorageBindingOffMain(dataRoot, {
      kind: 'purge-pending',
      storageRef: ref1,
      expectedRevision: 4,
      now: '2026-12-22T01:04:00.000Z',
    });
    expect(deleting.state).toBe('purge-pending');
    expect(deleting.revision).toBe(5);

    // V7 requires the live online physical Epoch (missing or wrong Epoch refuses).
    await expect(
      mutateWorkerStorageBindingOffMain(dataRoot, {
        kind: 'purge-settle',
        storageRef: ref1,
        expectedRevision: 5,
        outcome: 'purged',
        now: '2026-12-22T01:04:30.000Z',
      })
    ).rejects.toMatchObject({ code: 'storage_fenced' });

    await expect(
      mutateWorkerStorageBindingOffMain(dataRoot, {
        kind: 'purge-settle',
        storageRef: ref1,
        expectedRevision: 5,
        outcome: 'purged',
        physicalEpoch: allocateEntityId('hepoch'),
        now: '2026-12-22T01:04:40.000Z',
      })
    ).rejects.toMatchObject({ code: 'storage_fenced' });

    const deleted = await mutateWorkerStorageBindingOffMain(dataRoot, {
      kind: 'purge-settle',
      storageRef: ref1,
      expectedRevision: 5,
      outcome: 'purged',
      physicalEpoch: epoch,
      now: '2026-12-22T01:05:00.000Z',
    });
    expect(deleted.state).toBe('purged');
    expect(deleted.revision).toBe(6);

    await expect(
      mutateWorkerStorageBindingOffMain(dataRoot, {
        kind: 'purge-pending',
        storageRef: ref1,
        expectedRevision: 6,
      })
    ).rejects.toMatchObject({ code: 'purge_blocked' });

    // V5 -> V8 (Deleting -> Lost) requires a materialized Volume and is terminal and immutable.
    const ref2 = 'vol_test_2';
    await mutateWorkerStorageBindingOffMain(dataRoot, {
      kind: 'create',
      storageRef: ref2,
      deploymentId: 'dep_vol',
      runtimeTargetId: 'nh_vol',
      workspaceId,
      layout,
      hostStoreId: 'a'.repeat(64),
      now: '2026-12-22T01:06:00.000Z',
    });
    const ref2Deleting = await mutateWorkerStorageBindingOffMain(dataRoot, {
      kind: 'purge-pending',
      storageRef: ref2,
      expectedRevision: 1,
      now: '2026-12-22T01:06:05.000Z',
    });
    expect(ref2Deleting.state).toBe('purge-pending');
    const lost = await mutateWorkerStorageBindingOffMain(dataRoot, {
      kind: 'purge-settle',
      storageRef: ref2,
      expectedRevision: 2,
      outcome: 'unknown',
      now: '2026-12-22T01:06:10.000Z',
    });
    expect(lost.state).toBe('unknown');
    expect(lost.deleteLossReason).toBe('unresolved_cleanup');
    await expect(
      mutateWorkerStorageBindingOffMain(dataRoot, {
        kind: 'purge-settle',
        storageRef: ref2,
        expectedRevision: 3,
        outcome: 'purged',
        physicalEpoch: epoch,
      })
    ).rejects.toMatchObject({ code: 'revision_conflict' });

    // Uninitialized Volume deletes directly via V6 (never V5), even when hostless is omitted.
    const ref3 = 'vol_test_3';
    await mutateWorkerStorageBindingOffMain(dataRoot, {
      kind: 'create',
      storageRef: ref3,
      deploymentId: 'dep_vol',
      runtimeTargetId: 'nh_vol',
      workspaceId,
      layout,
      now: '2026-12-22T01:07:00.000Z',
    });
    const wiped = await wipeDeletedWorkspaceVolumesOffMain(dataRoot, {
      workspaceId,
      now: '2026-12-22T01:07:05.000Z',
    });
    expect(wiped).toBe(1);
    expect((await readWorkerStorageBindingOffMain(dataRoot, ref3))?.state).toBe('purged');

    // A2 regression: after fencing Host, activate and release refuse BOTH with and without createOriginPhysicalEpoch.
    const ref4 = 'vol_test_4_fenced';
    const sbx4 = allocateEntityId('sbxi');
    const c4 = prepareWorkerStorageContributor(
      { storageRef: ref4, workspaceId, contributors: [] },
      { workspaceId, threadId, responsibleUserId: userId, layout, purpose: 'work' },
      '2026-12-22T01:08:00.000Z',
      1
    );
    const attached4 = await mutateWorkerStorageBindingOffMain(dataRoot, {
      kind: 'create-and-reserve',
      storageRef: ref4,
      expectedRevision: 1,
      deploymentId: 'dep_vol',
      runtimeTargetId: 'nh_vol',
      workspaceId,
      layout,
      responsibleUserId: userId,
      threadId,
      purpose: 'work',
      launchId: 'launch_vol_4',
      sandboxBindingRef: 'sbx_bind_4',
      authorizedContributorRefs: [c4.contributorRef],
      sandboxAllocation: {
        sandboxRuntimeId: sbx4,
        sandboxBindingRef: 'sbx_bind_4',
        sandboxIntegrationBindingRef: 'sbx_int_4',
        sandboxCompatibilityKey: 'compat_vol_4',
        originPhysicalEpoch: epoch,
        imageDigest: `sha256:${'b'.repeat(64)}`,
        createRequestId: 'req_create_vol_4',
        allocDeadlineAt: '2026-12-22T01:20:00.000Z',
        maxActiveTurns: 1,
      },
      now: '2026-12-22T01:08:00.000Z',
    });
    await mutateNanoHostRuntimeTargetOffMain(dataRoot, {
      kind: 'fence',
      targetId: 'nh_vol',
      observedAt: '2026-12-22T01:08:30.000Z',
      physicalIsolationAttested: true,
      credentialRotationAttested: true,
    });
    await expect(
      mutateWorkerStorageBindingOffMain(dataRoot, {
        kind: 'activate',
        storageRef: ref4,
        expectedRevision: attached4.revision,
        attachmentGeneration: 1,
        sandboxBindingRef: 'sbx_bind_4',
        createOriginPhysicalEpoch: epoch,
        targets: attached4.targets.map((t) => ({ ...t, initialized: true })),
        now: '2026-12-22T01:08:31.000Z',
      })
    ).rejects.toMatchObject({ code: 'storage_fenced' });
    await expect(
      mutateWorkerStorageBindingOffMain(dataRoot, {
        kind: 'activate',
        storageRef: ref4,
        expectedRevision: attached4.revision,
        attachmentGeneration: 1,
        sandboxBindingRef: 'sbx_bind_4',
        targets: attached4.targets.map((t) => ({ ...t, initialized: true })),
        now: '2026-12-22T01:08:32.000Z',
      } as unknown as Parameters<typeof mutateWorkerStorageBindingOffMain>[1])
    ).rejects.toMatchObject({ code: 'storage_fenced' });
    await expect(
      mutateWorkerStorageBindingOffMain(dataRoot, {
        kind: 'release',
        storageRef: ref4,
        expectedRevision: attached4.revision,
        attachmentGeneration: 1,
        cleanupProved: true,
        sandboxBindingRef: 'sbx_bind_4',
        now: '2026-12-22T01:08:33.000Z',
      } as unknown as Parameters<typeof mutateWorkerStorageBindingOffMain>[1])
    ).rejects.toMatchObject({ code: 'storage_fenced' });
    const afterFencedAttempts = await readWorkerStorageBindingOffMain(dataRoot, ref4);
    expect(afterFencedAttempts?.revision).toBe(attached4.revision);
    expect(afterFencedAttempts?.state).toBe('attached');
    expect(afterFencedAttempts?.targets.every((t) => !t.initialized)).toBe(true);

    // Off-Main Harness adapter lookup returns the stored adapter kind and null when absent (B1).
    const nhWrite = new Database(nhPath);
    try {
      nhWrite
        .prepare(
          `INSERT INTO harness_instance_records (
             harness_instance_id, sandbox_runtime_id, harness_binding_ref, harness_compatibility_key,
             runtime_family, adapter_id, adapter_version, protocol_version, capabilities_json,
             max_open_sessions, max_active_turns, open_session_count, active_turn_count,
             lifecycle_state, drain_state, next_sequence, operation_state, created_at, updated_at
           ) VALUES (?, ?, 'hbind_1', 'hcompat_1', 'codex', 'codex', '0.169.0', 1, '[]', 2, 1, 0, 0, 'open', 'accepting', 1, 'idle', ?, ?)`
        )
        .run('hinst_lookup_1', sbx4, '2026-12-22T01:08:40.000Z', '2026-12-22T01:08:40.000Z');
    } finally {
      nhWrite.close();
    }
    expect(await readHarnessAdapterIdOffMain(dataRoot, 'hinst_lookup_1')).toBe('codex');
    expect(await readHarnessAdapterIdOffMain(dataRoot, 'hinst_missing')).toBeNull();
  });

  it('enforces Sandbox derived Ready/InUse transitions (S1, S4, S5, S6, S12) jointly with SandboxParticipant (J1, J2)', async () => {
    const { dataRoot, nhPath } = createNanoHostFixture();
    await mutateNanoHostRuntimeTargetOffMain(dataRoot, {
      kind: 'allocate',
      targetId: 'nh_sbx',
      identityId: 'nh_sbx',
      deploymentId: 'dep_sbx',
      observedAt: '2026-12-22T01:00:00.000Z',
    });
    const epoch = allocateEntityId('hepoch');
    await mutateNanoHostRuntimeTargetOffMain(dataRoot, {
      kind: 'ready',
      targetId: 'nh_sbx',
      identityId: 'nh_sbx',
      deploymentId: 'dep_sbx',
      connectionGeneration: 1,
      predecessorFenced: true,
      ready: true,
      freshEmpty: true,
      physicalEpoch: epoch,
      receiptStoreId: 'b'.repeat(64),
      observedAt: '2026-12-22T01:00:05.000Z',
    });
    await shutdownAllCoreStorageClients();

    const workspaceId = allocateEntityId('ws');
    const sandboxId = allocateEntityId('sbxi');
    const participantId = 'part_1';
    const participantKey = {
      workspaceId,
      dbGeneration: 1,
      sandboxId,
      sandboxIncarnation: sandboxId,
      participantId,
    };

    const sbxOps = defineOwnerStorageOperations('Execution', {
      createAndOpen: {
        kind: 'write',
        op: 'test.sandbox.create-open',
        families: ['nanohost'],
        lifecycleObjects: ['Sandbox'],
        effects: () => [
          { object: 'Sandbox', subjectKey: { sandboxRuntimeId: sandboxId }, endsIn: ['Ready'] },
        ],
        validateInput: (p: unknown) => p as Record<string, never>,
        bindSubject: () => 'nanohost',
        authorize: (): StorageAuthorityDecision<true> => ({ allowed: true, grant: true }),
        validateOutput: (v: unknown) => v as { readonly id: string; readonly rev: number },
        answer: {
          requested: () => sandboxId,
          key: (r: { readonly id: string }) => r.id,
          project: (tx) =>
            tx.get<{ readonly id: string; readonly rev: number }>(
              `SELECT sandbox_runtime_id AS id, membership_revision AS rev FROM sandbox_runtime_records WHERE sandbox_runtime_id = ?`,
              sandboxId
            )!,
        },
        receipt: { mode: 'none' },
        handler: (ctx): void => {
          runObjectFactWrite(ctx.tx, {
            kind: 'create',
            object: 'Sandbox',
            ownerModule: 'Execution',
            subjectKey: { sandboxRuntimeId: sandboxId },
            initialState: 'Allocating',
            originalKey: `sbx-create:${sandboxId}`,
            recordOriginalCommit: false,
            decide: () => ({
              authorized: true,
              data: {
                runtimeTargetId: 'nh_sbx',
                originPhysicalEpoch: epoch,
                sandboxBindingRef: 'bind_1',
                sandboxIntegrationBindingRef: 'int_bind_1',
                sandboxCompatibilityKey: 'compat_1',
                imageDigest: `sha256:${'c'.repeat(64)}`,
                environmentClass: 'default',
                maxOpenSessions: 2,
                maxHarnesses: 2,
                maxActiveTurns: 1,
                createdAt: '2026-12-22T01:01:00.000Z',
                updatedAt: '2026-12-22T01:01:00.000Z',
              },
            }),
          });
          runLifecycleTransition(ctx.tx, {
            object: 'Sandbox',
            ownerModule: 'Execution',
            edgeId: 'S1',
            subjectKey: { sandboxRuntimeId: sandboxId },
            expectedVersion: 0,
            originalKey: `sbx-s1:${sandboxId}`,
            evidence: { reports: 'ready', physicalEpoch: epoch },
            recordOriginalCommit: false,
            decide: () => ({ authorized: true, patch: { updatedAt: '2026-12-22T01:01:05.000Z' } }),
          });
        },
      },
      occupy: {
        kind: 'write',
        op: 'test.sandbox.occupy',
        families: ['nanohost'],
        lifecycleObjects: ['Sandbox', 'SandboxParticipant'],
        effects: (_ctx, p: { readonly omitParticipant?: boolean }) => [
          {
            object: 'Sandbox',
            subjectKey: { sandboxRuntimeId: sandboxId },
            endsIn: ['InUse'],
            expectedVersion: 1,
          },
          ...(p.omitParticipant
            ? []
            : [
                {
                  object: 'SandboxParticipant' as const,
                  subjectKey: participantKey,
                  endsIn: ['Claimed' as const],
                },
              ]),
        ],
        validateInput: (p: unknown) => p as { readonly omitParticipant?: boolean },
        bindSubject: () => 'nanohost',
        authorize: (): StorageAuthorityDecision<true> => ({ allowed: true, grant: true }),
        validateOutput: (v: unknown) => v as { readonly id: string; readonly rev: number },
        answer: {
          requested: () => sandboxId,
          key: (r: { readonly id: string }) => r.id,
          project: (tx) =>
            tx.get<{ readonly id: string; readonly rev: number }>(
              `SELECT sandbox_runtime_id AS id, membership_revision AS rev FROM sandbox_runtime_records WHERE sandbox_runtime_id = ?`,
              sandboxId
            )!,
        },
        receipt: { mode: 'none' },
        handler: (ctx, p): void => {
          runLifecycleTransition(ctx.tx, {
            object: 'Sandbox',
            ownerModule: 'Execution',
            edgeId: 'S4',
            subjectKey: { sandboxRuntimeId: sandboxId },
            expectedVersion: 1,
            originalKey: `sbx-s4:${sandboxId}:1`,
            recordOriginalCommit: false,
            decide: () => ({ authorized: true, patch: { updatedAt: '2026-12-22T01:02:00.000Z' } }),
          });
          if (!p.omitParticipant) {
            runObjectFactWrite(ctx.tx, {
              kind: 'create',
              object: 'SandboxParticipant',
              ownerModule: 'Execution',
              subjectKey: participantKey,
              initialState: 'Claimed',
              originalKey: `part-create:${participantId}`,
              recordOriginalCommit: false,
              decide: () => ({
                authorized: true,
                data: {
                  agentId: 'agent_1',
                  threadId: allocateEntityId('th'),
                  turnId: allocateEntityId('tu'),
                  runOccurrenceId: 'att_1',
                  turnOccupied: true,
                  principalId: allocateEntityId('usr'),
                  role: 'worker',
                  sharingGroup: 'default',
                  exposureDigest: 'd'.repeat(64),
                  exposureVersion: '1',
                  physicalGroupId: 'grp_1',
                  originalLaunchRef: 'launch_1',
                  launchSpecDigest: 'e'.repeat(64),
                  originalPlacementRef: 'worker_backend_sessions:att_1',
                  attemptId: 'att_1',
                  harnessHandleId: 'hnd_1',
                  harnessInstanceId: 'hinst_1',
                  harnessSequence: 1,
                },
              }),
            });
          }
        },
      },
      releaseAndStop: {
        kind: 'write',
        op: 'test.sandbox.release-stop',
        families: ['nanohost'],
        lifecycleObjects: ['Sandbox', 'SandboxParticipant'],
        effects: () => [
          {
            object: 'Sandbox',
            subjectKey: { sandboxRuntimeId: sandboxId },
            endsIn: ['Stopped'],
            expectedVersion: 2,
          },
          {
            object: 'SandboxParticipant',
            subjectKey: participantKey,
            endsIn: ['Disposed'],
            expectedVersion: 1,
          },
        ],
        validateInput: (p: unknown) => p as Record<string, never>,
        bindSubject: () => 'nanohost',
        authorize: (): StorageAuthorityDecision<true> => ({ allowed: true, grant: true }),
        validateOutput: (v: unknown) => v as { readonly id: string; readonly state: string },
        answer: {
          requested: () => sandboxId,
          key: (r: { readonly id: string }) => r.id,
          project: (tx) =>
            tx.get<{ readonly id: string; readonly state: string }>(
              `SELECT sandbox_runtime_id AS id, lifecycle_state AS state FROM sandbox_runtime_records WHERE sandbox_runtime_id = ?`,
              sandboxId
            )!,
        },
        receipt: { mode: 'none' },
        handler: (ctx): void => {
          // J1: Claimed -> Closing, S5: InUse -> Ready, J2: Closing -> Disposed, S6: Ready -> Stopping, S12: Stopping -> Stopped.
          runLifecycleTransition(ctx.tx, {
            object: 'SandboxParticipant',
            ownerModule: 'Execution',
            edgeId: 'J1',
            subjectKey: participantKey,
            expectedVersion: 1,
            originalKey: `part-j1:${participantId}`,
            recordOriginalCommit: false,
            decide: () => ({ authorized: true, patch: { harnessSequence: 2 } }),
          });
          runLifecycleTransition(ctx.tx, {
            object: 'Sandbox',
            ownerModule: 'Execution',
            edgeId: 'S5',
            subjectKey: { sandboxRuntimeId: sandboxId },
            expectedVersion: 2,
            originalKey: `sbx-s5:${sandboxId}`,
            recordOriginalCommit: false,
            decide: () => ({ authorized: true, patch: { updatedAt: '2026-12-22T01:03:00.000Z' } }),
          });
          runLifecycleTransition(ctx.tx, {
            object: 'SandboxParticipant',
            ownerModule: 'Execution',
            edgeId: 'J2',
            subjectKey: participantKey,
            expectedVersion: 2,
            originalKey: `part-j2:${participantId}`,
            evidence: { reports: 'stopped', physicalEpoch: epoch },
            recordOriginalCommit: false,
            decide: () => ({
              authorized: true,
              patch: { turnOccupied: false, harnessSequence: 3 },
            }),
          });
          runLifecycleTransition(ctx.tx, {
            object: 'Sandbox',
            ownerModule: 'Execution',
            edgeId: 'S6',
            subjectKey: { sandboxRuntimeId: sandboxId },
            expectedVersion: 3,
            originalKey: `sbx-s6:${sandboxId}`,
            recordOriginalCommit: false,
            decide: () => ({ authorized: true, patch: { updatedAt: '2026-12-22T01:03:01.000Z' } }),
          });
          runLifecycleTransition(ctx.tx, {
            object: 'Sandbox',
            ownerModule: 'Execution',
            edgeId: 'S12',
            subjectKey: { sandboxRuntimeId: sandboxId },
            expectedVersion: 4,
            originalKey: `sbx-s12:${sandboxId}`,
            evidence: { reports: 'stopped', physicalEpoch: epoch },
            recordOriginalCommit: false,
            decide: () => ({ authorized: true, patch: { updatedAt: '2026-12-22T01:03:02.000Z' } }),
          });
        },
      },
    });

    const registry = createStorageOperationRegistry([sbxOps]);
    const db = new Database(nhPath);
    try {
      const opened = executeRegisteredStorageWrite<{ id: string; rev: number }>(
        registry,
        db,
        'nanohost',
        'nanohost',
        undefined,
        'test.sandbox.create-open',
        {}
      ).value;
      expect(opened).toEqual({ id: sandboxId, rev: 1 });

      // End-of-transaction effect check rolls back S4 if no occupied participant is actually written!
      expect(() =>
        executeRegisteredStorageWrite(
          registry,
          db,
          'nanohost',
          'nanohost',
          undefined,
          'test.sandbox.occupy',
          { omitParticipant: true }
        )
      ).toThrow();
      expect(
        (
          db
            .prepare(
              'SELECT membership_revision AS rev FROM sandbox_runtime_records WHERE sandbox_runtime_id = ?'
            )
            .get(sandboxId) as { rev: number }
        ).rev
      ).toBe(1);

      // Co-resident S4 + occupied SandboxParticipant commits and satisfies derived InUse!
      const occupied = executeRegisteredStorageWrite<{ id: string; rev: number }>(
        registry,
        db,
        'nanohost',
        'nanohost',
        undefined,
        'test.sandbox.occupy',
        {}
      ).value;
      expect(occupied).toEqual({ id: sandboxId, rev: 2 });

      // Co-resident J1 + S5 + J2 + S6 + S12 releases participant and stops Sandbox cleanly.
      const stopped = executeRegisteredStorageWrite<{ id: string; state: string }>(
        registry,
        db,
        'nanohost',
        'nanohost',
        undefined,
        'test.sandbox.release-stop',
        {}
      ).value;
      expect(stopped).toEqual({ id: sandboxId, state: 'stopped' });
    } finally {
      db.close();
    }
  });

  it('enforces runner edge guards directly for V5 (materialized only), V7 (online Epoch), J2 (parent Epoch/loss), and H2 (closed generation)', async () => {
    const { dataRoot, nhPath } = createNanoHostFixture();
    const epoch = allocateEntityId('hepoch');
    const wrongEpoch = allocateEntityId('hepoch');
    const workspaceId = allocateEntityId('ws');
    const sandboxId = allocateEntityId('sbxi');
    const participantId = 'part_guard_1';
    const participantKey = {
      workspaceId,
      dbGeneration: 1,
      sandboxId,
      sandboxIncarnation: sandboxId,
      participantId,
    };

    await mutateNanoHostRuntimeTargetOffMain(dataRoot, {
      kind: 'allocate',
      targetId: 'nh_guard',
      identityId: 'nh_guard',
      deploymentId: 'dep_guard',
      observedAt: '2026-12-22T01:00:00.000Z',
    });
    await mutateNanoHostRuntimeTargetOffMain(dataRoot, {
      kind: 'ready',
      targetId: 'nh_guard',
      identityId: 'nh_guard',
      deploymentId: 'dep_guard',
      connectionGeneration: 1,
      predecessorFenced: true,
      ready: true,
      freshEmpty: true,
      physicalEpoch: epoch,
      receiptStoreId: 'f'.repeat(64),
      observedAt: '2026-12-22T01:00:05.000Z',
    });

    const layout: WorkerStorageLayout = {
      family: 'openkit-base',
      version: '1',
      uid: 1000,
      gid: 1000,
      workingDirectory: '/workspace',
      platform: { architecture: 'x86_64', os: 'linux' },
      targets: [{ target: '/workspace' }],
    };

    // Uninitialized Volume must refuse V5 directly in VOLUME_BINDING.guards.V5.
    await mutateWorkerStorageBindingOffMain(dataRoot, {
      kind: 'create',
      storageRef: 'vol_uninit_guard',
      deploymentId: 'dep_guard',
      runtimeTargetId: 'nh_guard',
      workspaceId,
      layout,
      now: '2026-12-22T01:01:00.000Z',
    });

    // Materialized Volume in Deleting must refuse V7 without matching online physical Epoch.
    await mutateWorkerStorageBindingOffMain(dataRoot, {
      kind: 'create',
      storageRef: 'vol_mat_guard',
      deploymentId: 'dep_guard',
      runtimeTargetId: 'nh_guard',
      workspaceId,
      layout,
      hostStoreId: 'f'.repeat(64),
      now: '2026-12-22T01:01:00.000Z',
    });
    await mutateWorkerStorageBindingOffMain(dataRoot, {
      kind: 'purge-pending',
      storageRef: 'vol_mat_guard',
      expectedRevision: 1,
      now: '2026-12-22T01:01:05.000Z',
    });

    const guardOps = defineOwnerStorageOperations('Execution', {
      v5Uninitialized: {
        kind: 'write',
        op: 'test.guard.v5-uninit',
        families: ['nanohost'],
        lifecycleObjects: ['Volume'],
        effects: () => [
          {
            object: 'Volume',
            subjectKey: { storageRef: 'vol_uninit_guard' },
            endsIn: ['Deleting'],
            expectedVersion: 1,
          },
        ],
        validateInput: (p: unknown) => p as Record<string, never>,
        bindSubject: () => 'nanohost',
        authorize: (): StorageAuthorityDecision<true> => ({ allowed: true, grant: true }),
        validateOutput: (v: unknown) => v as string,
        answer: {
          requested: () => 'vol_uninit_guard',
          key: (r: string) => r,
          project: () => 'vol_uninit_guard',
        },
        receipt: { mode: 'none' },
        handler: (ctx): void => {
          runLifecycleTransition(ctx.tx, {
            object: 'Volume',
            ownerModule: 'Execution',
            edgeId: 'V5',
            subjectKey: { storageRef: 'vol_uninit_guard' },
            expectedVersion: 1,
            originalKey: 'guard-v5-uninit',
            recordOriginalCommit: false,
            decide: () => ({ authorized: true, patch: { updatedAt: '2026-12-22T01:02:00.000Z' } }),
          });
        },
      },
      v7BadEpoch: {
        kind: 'write',
        op: 'test.guard.v7-bad-epoch',
        families: ['nanohost'],
        lifecycleObjects: ['Volume'],
        effects: () => [
          {
            object: 'Volume',
            subjectKey: { storageRef: 'vol_mat_guard' },
            endsIn: ['Deleted'],
            expectedVersion: 2,
          },
        ],
        validateInput: (p: unknown) => p as { readonly physicalEpoch: string | null },
        bindSubject: () => 'nanohost',
        authorize: (): StorageAuthorityDecision<true> => ({ allowed: true, grant: true }),
        validateOutput: (v: unknown) => v as string,
        answer: {
          requested: () => 'vol_mat_guard',
          key: (r: string) => r,
          project: () => 'vol_mat_guard',
        },
        receipt: { mode: 'none' },
        handler: (ctx, p): void => {
          runLifecycleTransition(ctx.tx, {
            object: 'Volume',
            ownerModule: 'Execution',
            edgeId: 'V7',
            subjectKey: { storageRef: 'vol_mat_guard' },
            expectedVersion: 2,
            originalKey: `guard-v7:${p.physicalEpoch ?? 'none'}`,
            evidence: { reports: 'erased', physicalEpoch: p.physicalEpoch },
            recordOriginalCommit: false,
            decide: () => ({
              authorized: true,
              patch: {
                purgedAt: '2026-12-22T01:02:00.000Z',
                updatedAt: '2026-12-22T01:02:00.000Z',
              },
            }),
          });
        },
      },
      seedParticipantClosing: {
        kind: 'write',
        op: 'test.guard.seed-j1',
        families: ['nanohost'],
        lifecycleObjects: ['Sandbox', 'SandboxParticipant'],
        effects: () => [
          { object: 'Sandbox', subjectKey: { sandboxRuntimeId: sandboxId }, endsIn: ['InUse'] },
          { object: 'SandboxParticipant', subjectKey: participantKey, endsIn: ['Closing'] },
        ],
        validateInput: (p: unknown) => p as Record<string, never>,
        bindSubject: () => 'nanohost',
        authorize: (): StorageAuthorityDecision<true> => ({ allowed: true, grant: true }),
        validateOutput: (v: unknown) => v as string,
        answer: { requested: () => sandboxId, key: (r: string) => r, project: () => sandboxId },
        receipt: { mode: 'none' },
        handler: (ctx): void => {
          runObjectFactWrite(ctx.tx, {
            kind: 'create',
            object: 'Sandbox',
            ownerModule: 'Execution',
            subjectKey: { sandboxRuntimeId: sandboxId },
            initialState: 'Allocating',
            originalKey: `guard-sbx-create:${sandboxId}`,
            recordOriginalCommit: false,
            decide: () => ({
              authorized: true,
              data: {
                runtimeTargetId: 'nh_guard',
                originPhysicalEpoch: epoch,
                sandboxBindingRef: 'guard_bind_1',
                sandboxIntegrationBindingRef: 'guard_int_1',
                sandboxCompatibilityKey: 'guard_compat_1',
                imageDigest: `sha256:${'c'.repeat(64)}`,
                environmentClass: 'default',
                maxOpenSessions: 2,
                maxHarnesses: 2,
                maxActiveTurns: 1,
                createdAt: '2026-12-22T01:01:00.000Z',
                updatedAt: '2026-12-22T01:01:00.000Z',
              },
            }),
          });
          runLifecycleTransition(ctx.tx, {
            object: 'Sandbox',
            ownerModule: 'Execution',
            edgeId: 'S1',
            subjectKey: { sandboxRuntimeId: sandboxId },
            expectedVersion: 0,
            originalKey: `guard-s1:${sandboxId}`,
            evidence: { reports: 'ready', physicalEpoch: epoch },
            recordOriginalCommit: false,
            decide: () => ({ authorized: true, patch: { updatedAt: '2026-12-22T01:01:01.000Z' } }),
          });
          runLifecycleTransition(ctx.tx, {
            object: 'Sandbox',
            ownerModule: 'Execution',
            edgeId: 'S4',
            subjectKey: { sandboxRuntimeId: sandboxId },
            expectedVersion: 1,
            originalKey: `guard-s4:${sandboxId}`,
            recordOriginalCommit: false,
            decide: () => ({ authorized: true, patch: { updatedAt: '2026-12-22T01:01:02.000Z' } }),
          });
          runObjectFactWrite(ctx.tx, {
            kind: 'create',
            object: 'SandboxParticipant',
            ownerModule: 'Execution',
            subjectKey: participantKey,
            initialState: 'Claimed',
            originalKey: `guard-part-create:${participantId}`,
            recordOriginalCommit: false,
            decide: () => ({
              authorized: true,
              data: {
                agentId: 'agent_1',
                threadId: allocateEntityId('th'),
                turnId: allocateEntityId('tu'),
                runOccurrenceId: 'att_g1',
                turnOccupied: true,
                principalId: allocateEntityId('usr'),
                role: 'worker',
                sharingGroup: 'default',
                exposureDigest: 'd'.repeat(64),
                exposureVersion: '1',
                physicalGroupId: 'grp_1',
                originalLaunchRef: 'launch_g1',
                launchSpecDigest: 'e'.repeat(64),
                originalPlacementRef: 'worker_backend_sessions:att_g1',
                attemptId: 'att_g1',
                harnessHandleId: 'hnd_g1',
                harnessInstanceId: 'hinst_g1',
                harnessSequence: 1,
              },
            }),
          });
          runLifecycleTransition(ctx.tx, {
            object: 'SandboxParticipant',
            ownerModule: 'Execution',
            edgeId: 'J1',
            subjectKey: participantKey,
            expectedVersion: 1,
            originalKey: `guard-j1:${participantId}`,
            recordOriginalCommit: false,
            decide: () => ({ authorized: true, patch: { harnessSequence: 2 } }),
          });
        },
      },
      j2Attempt: {
        kind: 'write',
        op: 'test.guard.j2',
        families: ['nanohost'],
        lifecycleObjects: ['Sandbox', 'SandboxParticipant'],
        effects: () => [
          {
            object: 'Sandbox',
            subjectKey: { sandboxRuntimeId: sandboxId },
            endsIn: ['Ready'],
            expectedVersion: 2,
          },
          {
            object: 'SandboxParticipant',
            subjectKey: participantKey,
            endsIn: ['Disposed'],
            expectedVersion: 2,
          },
        ],
        validateInput: (p: unknown) =>
          p as { readonly reports: 'stopped' | 'lost'; readonly physicalEpoch: string | null },
        bindSubject: () => 'nanohost',
        authorize: (): StorageAuthorityDecision<true> => ({ allowed: true, grant: true }),
        validateOutput: (v: unknown) => v as string,
        answer: {
          requested: () => participantId,
          key: (r: string) => r,
          project: () => participantId,
        },
        receipt: { mode: 'none' },
        handler: (ctx, p): void => {
          runLifecycleTransition(ctx.tx, {
            object: 'Sandbox',
            ownerModule: 'Execution',
            edgeId: 'S5',
            subjectKey: { sandboxRuntimeId: sandboxId },
            expectedVersion: 2,
            originalKey: `guard-s5:${p.reports}:${p.physicalEpoch ?? 'none'}`,
            recordOriginalCommit: false,
            decide: () => ({ authorized: true, patch: { updatedAt: '2026-12-22T01:02:00.000Z' } }),
          });
          runLifecycleTransition(ctx.tx, {
            object: 'SandboxParticipant',
            ownerModule: 'Execution',
            edgeId: 'J2',
            subjectKey: participantKey,
            expectedVersion: 2,
            originalKey: `guard-j2:${p.reports}:${p.physicalEpoch ?? 'none'}`,
            evidence: { reports: p.reports, physicalEpoch: p.physicalEpoch },
            recordOriginalCommit: false,
            decide: () => ({
              authorized: true,
              patch: { turnOccupied: false, harnessSequence: 3 },
            }),
          });
        },
      },
    });

    await shutdownAllCoreStorageClients();
    const registry = createStorageOperationRegistry([guardOps]);
    const db = new Database(nhPath);
    try {
      expect(() =>
        executeRegisteredStorageWrite(
          registry,
          db,
          'nanohost',
          'nanohost',
          undefined,
          'test.guard.v5-uninit',
          {}
        )
      ).toThrow(LifecycleGateError);
      expect(() =>
        executeRegisteredStorageWrite(
          registry,
          db,
          'nanohost',
          'nanohost',
          undefined,
          'test.guard.v7-bad-epoch',
          { physicalEpoch: null }
        )
      ).toThrow(LifecycleGateError);
      expect(() =>
        executeRegisteredStorageWrite(
          registry,
          db,
          'nanohost',
          'nanohost',
          undefined,
          'test.guard.v7-bad-epoch',
          { physicalEpoch: wrongEpoch }
        )
      ).toThrow(LifecycleGateError);

      executeRegisteredStorageWrite(
        registry,
        db,
        'nanohost',
        'nanohost',
        undefined,
        'test.guard.seed-j1',
        {}
      );
      // J2 refuses stopped with wrong/null Epoch and refuses lost while parent Sandbox and Host are Online/open.
      expect(() =>
        executeRegisteredStorageWrite(
          registry,
          db,
          'nanohost',
          'nanohost',
          undefined,
          'test.guard.j2',
          { reports: 'stopped', physicalEpoch: wrongEpoch }
        )
      ).toThrow(LifecycleGateError);
      expect(() =>
        executeRegisteredStorageWrite(
          registry,
          db,
          'nanohost',
          'nanohost',
          undefined,
          'test.guard.j2',
          { reports: 'lost', physicalEpoch: null }
        )
      ).toThrow(LifecycleGateError);
      // J2 with exact origin physical Epoch succeeds.
      expect(
        executeRegisteredStorageWrite(
          registry,
          db,
          'nanohost',
          'nanohost',
          undefined,
          'test.guard.j2',
          { reports: 'stopped', physicalEpoch: epoch }
        ).value
      ).toBe(participantId);
    } finally {
      db.close();
    }
  });

  it('reads and mutates worker_backend_sessions off-Main for Execution and N1 context handoffs', async () => {
    const { dataRoot } = createNanoHostFixture();
    const epoch = allocateEntityId('hepoch');
    const receiptStore = 'f'.repeat(64);
    await mutateNanoHostRuntimeTargetOffMain(dataRoot, {
      kind: 'allocate',
      targetId: 'nh_bs',
      identityId: 'nh_bs',
      deploymentId: 'dep_bs',
      observedAt: '2026-12-22T01:00:00.000Z',
    });
    await mutateNanoHostRuntimeTargetOffMain(dataRoot, {
      kind: 'ready',
      targetId: 'nh_bs',
      identityId: 'nh_bs',
      deploymentId: 'dep_bs',
      connectionGeneration: 1,
      predecessorFenced: true,
      ready: true,
      freshEmpty: true,
      physicalEpoch: epoch,
      receiptStoreId: receiptStore,
      observedAt: '2026-12-22T01:00:05.000Z',
    });

    const workspaceId = allocateEntityId('ws');
    const threadId = allocateEntityId('th');
    const turnId = allocateEntityId('tu');
    const sandboxId = allocateEntityId('sbxi');
    const attemptId = 'att_bs_1';
    const pkgId = 'aep_bs_1';

    expect(await readWorkerBackendSessionOffMain(dataRoot, attemptId)).toBeNull();
    expect(await listWorkspaceTurnBackendSessionsOffMain(dataRoot, workspaceId, [turnId])).toEqual(
      []
    );

    const mat = await mutateWorkerBackendSessionOffMain(dataRoot, {
      kind: 'materializing',
      attemptId,
      identity: {
        launchId: 'launch_bs_1',
        backendKind: 'openshell',
        backendSessionId: sandboxId,
        deploymentId: 'dep_bs',
        packageSnapshotId: pkgId,
        runtimeTargetId: 'nh_bs',
        stagingDirectoryRef: `server/runtime/worker-backend-sessions/${pkgId}`,
        transientProviderInstanceId: null,
      },
      backendVersion: '1.0.0',
      backendLineage: { kind: 'reference', imageRef: 'ghcr.io/openkit/worker:v2' },
      lineage: { workspaceId, threadId, turnId },
      sandboxBindingRef: 'bind_bs_1',
      originalReservation: {
        dbGeneration: 1,
        sandboxId,
        incarnationId: sandboxId,
        attachment: { kind: 'compute-only' },
      },
      observedAt: '2026-12-22T01:01:00.000Z',
    });
    expect(mat.state).toBe('materializing');
    expect(mat.workspaceHandoffState).toBe('pending');
    expect(mat.originalPlacement?.hostStoreId).toBe(receiptStore);

    // Off-Main reads return the exact row by attempt, by package, and by (workspaceId, turnIds).
    expect((await readWorkerBackendSessionOffMain(dataRoot, attemptId))?.attemptId).toBe(attemptId);
    expect((await getWorkerBackendSessionByPackageOffMain(dataRoot, pkgId))?.attemptId).toBe(
      attemptId
    );
    expect(
      (await listWorkspaceTurnBackendSessionsOffMain(dataRoot, workspaceId, [turnId])).map(
        (s) => s.attemptId
      )
    ).toEqual([attemptId]);
    expect((await listWorkerBackendSessionsOffMain(dataRoot)).map((s) => s.attemptId)).toEqual([
      attemptId,
    ]);

    // Launching before handoff completion is refused fail-closed.
    await expect(
      mutateWorkerBackendSessionOffMain(dataRoot, { kind: 'launching', attemptId })
    ).rejects.toMatchObject({ code: 'backend_session_refused', status: 409 });

    // Transition to materialized while handoff is still pending: BOTH launching and generic transition refuse!
    const materialized = await mutateWorkerBackendSessionOffMain(dataRoot, {
      kind: 'transition',
      attemptId,
      fromState: 'materializing',
      toState: 'materialized',
    });
    expect(materialized.state).toBe('materialized');
    expect(materialized.workspaceHandoffState).toBe('pending');

    await expect(
      mutateWorkerBackendSessionOffMain(dataRoot, { kind: 'launching', attemptId })
    ).rejects.toMatchObject({ code: 'backend_session_refused', status: 409 });
    await expect(
      mutateWorkerBackendSessionOffMain(dataRoot, {
        kind: 'transition',
        attemptId,
        fromState: 'materialized',
        toState: 'launching',
      })
    ).rejects.toMatchObject({ code: 'backend_session_refused', status: 409 });
    expect(await readWorkerBackendSessionOffMain(dataRoot, attemptId)).toMatchObject({
      state: 'materialized',
      workspaceHandoffState: 'pending',
    });

    const handedOff = await mutateWorkerBackendSessionOffMain(dataRoot, {
      kind: 'handoff',
      attemptId,
    });
    expect(handedOff.workspaceHandoffState).toBe('complete');

    const launching = await mutateWorkerBackendSessionOffMain(dataRoot, {
      kind: 'launching',
      attemptId,
    });
    expect(launching.state).toBe('launching');

    await mutateWorkerBackendSessionOffMain(dataRoot, {
      kind: 'transition',
      attemptId,
      fromState: 'launching',
      toState: 'cleanup-pending',
    });
    const physCleaned = await mutateWorkerBackendSessionOffMain(dataRoot, {
      kind: 'transition',
      attemptId,
      fromState: 'cleanup-pending',
      toState: 'physical-cleaned',
      observedAt: '2026-12-22T01:05:00.000Z',
    });
    expect(physCleaned.physicalCleanedAt).toBe('2026-12-22T01:05:00.000Z');

    const cleaned = await mutateWorkerBackendSessionOffMain(dataRoot, {
      kind: 'retire-orphan',
      attemptId,
      observedAt: '2026-12-22T01:06:00.000Z',
    });
    expect(cleaned.state).toBe('cleaned');
  });

  it('stages, replays idempotently, conflicts fail-closed, and reads frozen workspace_work_inputs off-Main', async () => {
    const userId = allocateEntityId('usr');
    const fixture = createStorageFixture([userId]);
    try {
      const threadId = allocateEntityId('th');
      const turnId = allocateEntityId('tu');
      const scope = { workspaceId: fixture.workspaceId, threadId, turnId };

      const stagedRef = await stageSchedulerStartInput(
        fixture.dataRoot,
        scope,
        'req_work_input_1',
        'Run the verification suite.'
      );
      // Identical replay succeeds idempotently.
      const replayedRef = await stageSchedulerStartInput(
        fixture.dataRoot,
        scope,
        'req_work_input_1',
        'Run the verification suite.'
      );
      expect(replayedRef).toEqual(stagedRef);

      // Changed text on the same inputId fails closed with work_input_conflict (409).
      await expect(
        stageSchedulerStartInput(fixture.dataRoot, scope, 'req_work_input_1', 'Different text.')
      ).rejects.toMatchObject({ code: 'work_input_conflict', status: 409 });

      const loaded = await readWorkspaceWorkInputOffMain(fixture.dataRoot, scope, stagedRef);
      expect(loaded?.text).toBe('Run the verification suite.');
      expect(loaded?.originalInvocationId).toBe('req_work_input_1');

      const found = await findWorkspaceWorkInputRefOffMain(fixture.dataRoot, scope, {
        inputId: stagedRef.inputId,
        originalInvocationId: 'req_work_input_1',
      });
      expect(found).toEqual(stagedRef);

      // Frozen manifest + member read off-Main returns ordered verified members.
      const memberRef = await stageWorkspaceWorkInputOffMain(fixture.dataRoot, {
        ...scope,
        originalInvocationId: turnId,
        input: {
          owner: { kind: 'workspace', workspaceId: fixture.workspaceId },
          inputId: 'inp_member_1',
          digest: stagedRef.digest,
        },
        text: 'Run the verification suite.',
      });
      const manifestJson = JSON.stringify([
        { inputId: memberRef.inputId, digest: memberRef.digest },
      ]);
      const { sha256Hex } = await import('@openkit/protocol/digest');
      const manifestRef = await stageWorkspaceWorkInputOffMain(fixture.dataRoot, {
        ...scope,
        originalInvocationId: turnId,
        input: {
          owner: { kind: 'workspace', workspaceId: fixture.workspaceId },
          inputId: turnId,
          digest: sha256Hex(manifestJson),
        },
        text: manifestJson,
      });
      const frozen = await readFrozenSchedulerInputOffMain(fixture.dataRoot, scope, manifestRef);
      expect(frozen).toEqual([{ input: memberRef, text: 'Run the verification suite.' }]);
    } finally {
      await fixture.close();
    }
  });

  it('admits, denies, retries, and cancels scheduler queue entries off-Main through admitCoreScheduler', async () => {
    const userId = allocateEntityId('usr');
    const fixture = createStorageFixture([userId]);
    try {
      fixture.core
        .prepare(
          `INSERT INTO users (id, display_name, email, status) VALUES (?, 'Scheduler User', ?, 'active')`
        )
        .run(userId, `${userId}@example.invalid`);
      const threadId = allocateEntityId('th');
      const turnId = allocateEntityId('tu');
      const queueEntryId = 'sqe_sched_1';
      const inputRef = await stageSchedulerStartInput(
        fixture.dataRoot,
        { workspaceId: fixture.workspaceId, threadId, turnId },
        'req_sched_1',
        'Run scheduler contract check.'
      );
      const createDraft = {
        mode: 'create' as const,
        caller: { kind: 'user' as const, userId, isDeploymentAdministrator: false },
        entry: {
          backendId: 'openshell',
          modelId: null,
          profileRef: null,
          queueEntryId,
          requestId: 'req_sched_1',
          requestedAgentId: 'agent_sched_1',
          threadId,
          turnId,
          inputRef,
          triggerActor: { kind: 'user' as const, id: userId },
          serverAdminTokenId: null,
          workspaceCwd: null,
          workspaceId: fixture.workspaceId,
          workspaceRoots: [],
        },
      };

      const admitted = await admitCoreScheduler({ dataRoot: fixture.dataRoot }, createDraft);
      expect(admitted.entry.status).toBe('queued');
      expect(admitted.entry.queueEntryId).toBe(queueEntryId);

      // Exact replay returns the same entry without creating a duplicate.
      const replayed = await admitCoreScheduler({ dataRoot: fixture.dataRoot }, createDraft);
      expect(replayed.entry.queueEntryId).toBe(queueEntryId);

      // Deny -> retry -> cancel transitions commit cleanly off-Main via admitCoreScheduler.
      const denied = await admitCoreScheduler(
        { dataRoot: fixture.dataRoot },
        {
          mode: 'deny',
          queueEntryId,
          denialReason: 'authority-denied',
        }
      );
      expect(denied.entry.status).toBe('denied');

      const retried = await admitCoreScheduler(
        { dataRoot: fixture.dataRoot },
        { mode: 'retry', workspaceId: fixture.workspaceId, queueEntryId }
      );
      expect(retried.entry.status).toBe('queued');

      const cancelled = await admitCoreScheduler(
        { dataRoot: fixture.dataRoot },
        { mode: 'cancel', workspaceId: fixture.workspaceId, queueEntryId }
      );
      expect(cancelled.entry.status).toBe('cancelled');

      const remaining = await listWorkspaceSchedulerAdmissionsOffMain(fixture.dataRoot, {
        workspaceId: fixture.workspaceId,
        statuses: ['queued', 'denied'],
      });
      expect(remaining).toEqual([]);
    } finally {
      await fixture.close();
    }
  });

  it('refuses Volume V1 on Fenced/Unreachable Hosts (A1) and without an exact coupled Sandbox allocation (A2)', async () => {
    const { dataRoot, nhPath } = createNanoHostFixture();
    const epoch = allocateEntityId('hepoch');
    const workspaceId = allocateEntityId('ws');
    const threadId = allocateEntityId('th');
    const userId = allocateEntityId('usr');
    const layout: WorkerStorageLayout = {
      family: 'openkit-base',
      version: '1',
      uid: 1000,
      gid: 1000,
      workingDirectory: '/workspace',
      platform: { architecture: 'x86_64', os: 'linux' },
      targets: [{ target: '/workspace' }],
    };

    await mutateNanoHostRuntimeTargetOffMain(dataRoot, {
      kind: 'allocate',
      targetId: 'nh_a1a2',
      identityId: 'nh_a1a2',
      deploymentId: 'dep_a1a2',
      observedAt: '2026-12-22T01:00:00.000Z',
    });
    await mutateNanoHostRuntimeTargetOffMain(dataRoot, {
      kind: 'ready',
      targetId: 'nh_a1a2',
      identityId: 'nh_a1a2',
      deploymentId: 'dep_a1a2',
      connectionGeneration: 1,
      predecessorFenced: true,
      ready: true,
      freshEmpty: true,
      physicalEpoch: epoch,
      receiptStoreId: 'e'.repeat(64),
      observedAt: '2026-12-22T01:00:05.000Z',
    });

    const mkContrib = (storageRef: string, generation: number) =>
      prepareWorkerStorageContributor(
        { storageRef, workspaceId, contributors: [] },
        { workspaceId, threadId, responsibleUserId: userId, layout, purpose: 'work' },
        '2026-12-22T01:01:00.000Z',
        generation
      );

    // A2: Omitting sandboxAllocation on Online Host fails closed with zero Volume or Sandbox rows.
    const cNoSbx = mkContrib('vol_no_sbx', 1);
    await expect(
      mutateWorkerStorageBindingOffMain(dataRoot, {
        kind: 'create-and-reserve',
        storageRef: 'vol_no_sbx',
        expectedRevision: 1,
        deploymentId: 'dep_a1a2',
        runtimeTargetId: 'nh_a1a2',
        workspaceId,
        layout,
        responsibleUserId: userId,
        threadId,
        purpose: 'work',
        launchId: 'launch_no_sbx',
        sandboxBindingRef: 'sbx_bind_a',
        authorizedContributorRefs: [cNoSbx.contributorRef],
        now: '2026-12-22T01:01:00.000Z',
      } as never)
    ).rejects.toMatchObject({ code: 'invalid_request', status: 400 });
    expect(await readWorkerStorageBindingOffMain(dataRoot, 'vol_no_sbx')).toBeNull();

    // A2: Mismatched sandboxBindingRef between Volume and sandboxAllocation fails closed with zero rows.
    const cMismatch = mkContrib('vol_mismatch', 1);
    await expect(
      mutateWorkerStorageBindingOffMain(dataRoot, {
        kind: 'create-and-reserve',
        storageRef: 'vol_mismatch',
        expectedRevision: 1,
        deploymentId: 'dep_a1a2',
        runtimeTargetId: 'nh_a1a2',
        workspaceId,
        layout,
        responsibleUserId: userId,
        threadId,
        purpose: 'work',
        launchId: 'launch_mismatch',
        sandboxBindingRef: 'sbx_bind_a',
        authorizedContributorRefs: [cMismatch.contributorRef],
        sandboxAllocation: {
          sandboxRuntimeId: allocateEntityId('sbxi'),
          sandboxBindingRef: 'sbx_bind_b',
          sandboxIntegrationBindingRef: 'sbx_int_mismatch',
          sandboxCompatibilityKey: 'compat_mismatch',
          originPhysicalEpoch: epoch,
          imageDigest: `sha256:${'b'.repeat(64)}`,
          createRequestId: 'req_mismatch',
          allocDeadlineAt: '2026-12-22T01:10:00.000Z',
          maxActiveTurns: 1,
        },
        now: '2026-12-22T01:01:00.000Z',
      })
    ).rejects.toMatchObject({ code: 'invalid_request', status: 400 });
    expect(await readWorkerStorageBindingOffMain(dataRoot, 'vol_mismatch')).toBeNull();
    expect(await readWorkerStorageBindingForSandboxOffMain(dataRoot, 'sbx_bind_a')).toBeNull();
    expect(await readWorkerStorageBindingForSandboxOffMain(dataRoot, 'sbx_bind_b')).toBeNull();

    // Create an idle Volume while Host is Online, then close connection (Unreachable) -> V1 refuses!
    const createdIdle = await mutateWorkerStorageBindingOffMain(dataRoot, {
      kind: 'create',
      storageRef: 'vol_existing',
      deploymentId: 'dep_a1a2',
      runtimeTargetId: 'nh_a1a2',
      workspaceId,
      layout,
      now: '2026-12-22T01:01:00.000Z',
    });
    expect(createdIdle.state).toBe('idle');

    await mutateNanoHostRuntimeTargetOffMain(dataRoot, {
      kind: 'close',
      targetId: 'nh_a1a2',
      closedGeneration: 1,
      authoritativeGeneration: null,
      observedAt: '2026-12-22T01:02:00.000Z',
    });

    const cUnreach = mkContrib('vol_unreach', 1);
    const sbxUnreach = allocateEntityId('sbxi');
    await expect(
      mutateWorkerStorageBindingOffMain(dataRoot, {
        kind: 'create-and-reserve',
        storageRef: 'vol_unreach',
        expectedRevision: 1,
        deploymentId: 'dep_a1a2',
        runtimeTargetId: 'nh_a1a2',
        workspaceId,
        layout,
        responsibleUserId: userId,
        threadId,
        purpose: 'work',
        launchId: 'launch_unreach',
        sandboxBindingRef: 'sbx_bind_unreach',
        authorizedContributorRefs: [cUnreach.contributorRef],
        sandboxAllocation: {
          sandboxRuntimeId: sbxUnreach,
          sandboxBindingRef: 'sbx_bind_unreach',
          sandboxIntegrationBindingRef: 'sbx_int_unreach',
          sandboxCompatibilityKey: 'compat_unreach',
          originPhysicalEpoch: epoch,
          imageDigest: `sha256:${'b'.repeat(64)}`,
          createRequestId: 'req_unreach',
          allocDeadlineAt: '2026-12-22T01:10:00.000Z',
          maxActiveTurns: 1,
        },
        now: '2026-12-22T01:02:05.000Z',
      })
    ).rejects.toMatchObject({ code: 'storage_fenced' });

    const cExistingUnreach = mkContrib('vol_existing', 1);
    const sbxExistingUnreach = allocateEntityId('sbxi');
    await expect(
      mutateWorkerStorageBindingOffMain(dataRoot, {
        kind: 'reserve-existing',
        storageRef: 'vol_existing',
        expectedRevision: 1,
        runtimeTargetId: 'nh_a1a2',
        workspaceId,
        layout,
        responsibleUserId: userId,
        threadId,
        purpose: 'work',
        launchId: 'launch_existing_unreach',
        sandboxBindingRef: 'sbx_bind_existing_unreach',
        authorizedContributorRefs: [cExistingUnreach.contributorRef],
        sandboxAllocation: {
          sandboxRuntimeId: sbxExistingUnreach,
          sandboxBindingRef: 'sbx_bind_existing_unreach',
          sandboxIntegrationBindingRef: 'sbx_int_existing_unreach',
          sandboxCompatibilityKey: 'compat_existing_unreach',
          originPhysicalEpoch: epoch,
          imageDigest: `sha256:${'b'.repeat(64)}`,
          createRequestId: 'req_existing_unreach',
          allocDeadlineAt: '2026-12-22T01:10:00.000Z',
          maxActiveTurns: 1,
        },
        now: '2026-12-22T01:02:06.000Z',
      })
    ).rejects.toMatchObject({ code: 'storage_fenced' });

    // A1: Fence the Host (H3) -> V1 create-and-reserve AND reserve-existing both refuse with zero rows!
    await mutateNanoHostRuntimeTargetOffMain(dataRoot, {
      kind: 'fence',
      targetId: 'nh_a1a2',
      physicalIsolationAttested: true,
      credentialRotationAttested: true,
      observedAt: '2026-12-22T01:03:00.000Z',
    });
    const cFenced = mkContrib('vol_fenced', 1);
    const sbxFenced = allocateEntityId('sbxi');
    await expect(
      mutateWorkerStorageBindingOffMain(dataRoot, {
        kind: 'create-and-reserve',
        storageRef: 'vol_fenced',
        expectedRevision: 1,
        deploymentId: 'dep_a1a2',
        runtimeTargetId: 'nh_a1a2',
        workspaceId,
        layout,
        responsibleUserId: userId,
        threadId,
        purpose: 'work',
        launchId: 'launch_fenced',
        sandboxBindingRef: 'sbx_bind_fenced',
        authorizedContributorRefs: [cFenced.contributorRef],
        sandboxAllocation: {
          sandboxRuntimeId: sbxFenced,
          sandboxBindingRef: 'sbx_bind_fenced',
          sandboxIntegrationBindingRef: 'sbx_int_fenced',
          sandboxCompatibilityKey: 'compat_fenced',
          originPhysicalEpoch: epoch,
          imageDigest: `sha256:${'b'.repeat(64)}`,
          createRequestId: 'req_fenced',
          allocDeadlineAt: '2026-12-22T01:10:00.000Z',
          maxActiveTurns: 1,
        },
        now: '2026-12-22T01:03:05.000Z',
      })
    ).rejects.toMatchObject({ code: 'storage_fenced' });

    // Verify zero Sandbox rows created and vol_existing stayed idle rev 1.
    expect(await readWorkerStorageBindingOffMain(dataRoot, 'vol_unreach')).toBeNull();
    expect(await readWorkerStorageBindingOffMain(dataRoot, 'vol_fenced')).toBeNull();
    expect(await readWorkerStorageBindingOffMain(dataRoot, 'vol_existing')).toMatchObject({
      state: 'idle',
      revision: 1,
    });
    const nh = new Database(nhPath, { readonly: true });
    try {
      const sbxCount = nh
        .prepare('SELECT COUNT(*) AS count FROM sandbox_runtime_records')
        .get() as { count: number };
      expect(sbxCount.count).toBe(0);
    } finally {
      nh.close();
    }
  });

  it('persists, updates, audits terminal transitions, enforces terminal immutability, clears, and reads worker checkpoints off-Main', async () => {
    const memberId = allocateEntityId('usr');
    const fixture = createStorageFixture([memberId]);
    roots.push(fixture.dataRoot);
    try {
      const threadId = allocateEntityId('th');
      const turnId = allocateEntityId('tu');
      const launchId = allocateEntityId('launch');
      const scope = { dataRoot: fixture.dataRoot, workspaceId: fixture.workspaceId };

      const created = await upsertWorkerCheckpoint(scope, {
        workspaceId: fixture.workspaceId,
        threadId,
        turnId,
        requestId: 'req_ckpt_1',
        requestInputHash: 'h'.repeat(64),
        stage: 'preparing',
        iteration: 0,
        now: () => '2026-12-22T02:00:00.000Z',
      });
      expect(created.stage).toBe('preparing');
      expect(created.replayInstruction).toBe(false);

      expect(
        await getWorkerCheckpointOffMain(fixture.dataRoot, fixture.workspaceId, threadId, turnId)
      ).toEqual(created);
      expect(
        await findWorkerCheckpointByTurnOffMain(fixture.dataRoot, fixture.workspaceId, turnId)
      ).toEqual(created);
      expect(
        await listThreadWorkerCheckpointsOffMain(fixture.dataRoot, fixture.workspaceId, threadId)
      ).toEqual([created]);
      expect(
        await listExportableWorkerCheckpointsOffMain(fixture.dataRoot, fixture.workspaceId)
      ).toEqual([created]);

      // Execution composition recoveryCheckpoint reader resolves off-Main and refuses absent turns with 404.
      const execModule = createExecutionModule({
        dataRoot: fixture.dataRoot,
      } as unknown as CoreServices);
      expect(await execModule.readers?.recoveryCheckpoint?.(fixture.workspaceId, turnId)).toEqual({
        workspaceId: fixture.workspaceId,
        threadId,
      });
      await expect(
        execModule.readers?.recoveryCheckpoint?.(fixture.workspaceId, allocateEntityId('tu'))
      ).rejects.toMatchObject({ code: 'not_found', status: 404 });

      // Transition to terminal appends worker.checkpoint.terminal audit once and freezes terminal state.
      const completed = await updateWorkerCheckpoint(scope, {
        authorityActor: { kind: 'user', id: memberId },
        workspaceId: fixture.workspaceId,
        threadId,
        turnId,
        stage: 'completed',
        iteration: 1,
        stopReason: 'completed',
        workerSessionId: launchId,
        now: () => '2026-12-22T02:01:00.000Z',
      });
      expect(completed.stage).toBe('completed');
      expect(completed.stopReason).toBe('completed');
      expect(completed.workerSessionId).toBe(launchId);

      // Identical terminal update is idempotent; contradictory update is refused with 409.
      const replayed = await updateWorkerCheckpoint(scope, {
        authorityActor: { kind: 'user', id: memberId },
        workspaceId: fixture.workspaceId,
        threadId,
        turnId,
        stage: 'completed',
        iteration: 1,
        stopReason: 'completed',
        workerSessionId: launchId,
        now: () => '2026-12-22T02:02:00.000Z',
      });
      expect(replayed).toEqual(completed);

      await expect(
        updateWorkerCheckpoint(scope, {
          authorityActor: { kind: 'user', id: memberId },
          workspaceId: fixture.workspaceId,
          threadId,
          turnId,
          stage: 'failed',
          stopReason: 'error',
          now: () => '2026-12-22T02:03:00.000Z',
        })
      ).rejects.toMatchObject({ code: 'worker_checkpoint_conflict', status: 409 });

      const audits = await listWorkspaceAuditEvents(
        fixture.dataRoot,
        fixture.workspaceId,
        CORE_CALLER
      );
      const terminalAudits = audits.filter((e) => e.action === 'worker.checkpoint.terminal');
      expect(terminalAudits).toHaveLength(1);
      expect(terminalAudits[0]).toMatchObject({
        turnId,
        threadId,
        outcome: 'succeeded',
      });

      expect(
        await clearWorkerCheckpointOffMain(fixture.dataRoot, fixture.workspaceId, threadId, turnId)
      ).toBe(true);
      expect(
        await clearWorkerCheckpointOffMain(fixture.dataRoot, fixture.workspaceId, threadId, turnId)
      ).toBe(false);
      expect(
        await getWorkerCheckpointOffMain(fixture.dataRoot, fixture.workspaceId, threadId, turnId)
      ).toBeNull();
    } finally {
      await fixture.close();
    }
  });
});
