import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { HumanAttentionRowSchema } from '@openkit/app-api-schemas';
import { allocateEntityId, deriveEntityId, LifecycleGateError } from '@openkit/protocol';
import { sha256Hex } from '@openkit/protocol/digest';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { listWorkspaceAuditEvents } from '../audit-events.js';
import type { CoreServices } from '../composition/core-module.js';
import { createExecutionModule } from '../composition/execution.js';
import { SOURCE_BUILD_WORKER_IMAGE } from '../diagnostics/release-identity.js';
import { recordUnavailableWorkerFiles } from '../files/workspace-snapshot-chain.js';
import { workspaceHistory } from '../history/work-history.js';
import { cancelTurn, createThread, createTurn, endTurn } from '../history/work-history-writes.js';
import { mutateNanoHostRuntimeTargetOffMain } from '../hosts/nanohost-lifecycle.js';
import { OperationError } from '../operation-error.js';
import { createExecutionAttentionSource } from '../runtime/execution-attention.js';
import {
  claimWorkerTurnOffMain,
  executionTurnStorageOperations,
  listOpenExecutionSandboxesOffMain,
  mutateExecutionSandboxLifecycleOffMain,
  recordSandboxReleaseHandoffOffMain,
  selectEffectiveAttemptForTurnInTx,
  updateWorkerAttemptOffMain,
} from '../runtime/execution-turn-storage-ops.js';
import { createExternalTriggerOperationImplementations } from '../runtime/external-trigger-operations.js';
import { admitCoreScheduler } from '../runtime/scheduler-admission-operations.js';
import { listWorkspaceSchedulerAdmissionsOffMain } from '../runtime/scheduler-storage-ops.js';
import {
  getWorkerBackendSessionByPackageOffMain,
  listWorkerBackendSessionsOffMain,
  listWorkspaceResidentWorkersOffMain,
  listWorkspaceTurnBackendSessionsOffMain,
  mutateWorkerBackendSessionOffMain,
  readHarnessAdapterIdOffMain,
  readWorkerBackendSessionOffMain,
} from '../runtime/worker-backend-session-storage-ops.js';
import {
  listWorkspaceWorkerRecoveryOffMain,
  retryInterruptedWorkerCheckpointOffMain,
  workerCheckpointStorageOperations,
  workerCheckpointStorageOps,
} from '../runtime/worker-checkpoint-storage-ops.js';
import {
  beginWorkerCheckpoint,
  bindWorkerCheckpoint,
  findWorkerCheckpointByTurnOffMain,
  getWorkerCheckpointOffMain,
  listExportableWorkerCheckpointsOffMain,
  listThreadWorkerCheckpointsOffMain,
} from '../runtime/worker-checkpoints.js';
import {
  prepareWorkerStorageContributor,
  type WorkerStorageLayout,
  workerStorageLayoutDigest,
} from '../runtime/worker-storage-binding-records.js';
import {
  listWorkerStorageBindingsOffMain,
  mutateWorkerStorageBindingOffMain,
  readWorkerStorageBindingForSandboxOffMain,
  readWorkerStorageBindingOffMain,
} from '../runtime/worker-storage-binding-storage-ops.js';
import {
  findWorkspaceWorkInputRefOffMain,
  readWorkspaceWorkInputOffMain,
  stageWorkspaceWorkInputOffMain,
} from '../runtime/workspace-work-inputs-storage-ops.js';
import { controlStoreFor } from './control-store.js';
import { getCoreStorageClient, shutdownAllCoreStorageClients } from './core-write-entry.js';
import {
  createStorageOperationRegistry,
  defineOwnerStorageOperations,
  executeRegisteredStorageWrite,
  type StorageAuthorityDecision,
} from './core-write-operation-table.js';
import { coreDbPath, serverStoragePath } from './fs-layout.js';
import { runLifecycleTransition, runObjectFactWrite } from './lifecycle-commit-p03.js';
import { applyNativeScopeMigrations, applyServerOwnerJournal } from './migrate.js';
import { CORE_CALLER, EMPTY_CLOSED_THREADS } from './storage-caller.js';
import { fenceHost } from './test-support/fenced-host.js';
import { createStorageFixture, seedFixtureUsers } from './test-support/storage-fixture.js';
import { createNanoHostDatabase, recordNanoHostDatabase } from './user-database.js';
import { coreTarget, workspaceTarget } from './workspace-target.js';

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
  try {
    applyNativeScopeMigrations(core, 'core');
    core.pragma('wal_checkpoint(TRUNCATE)');
  } finally {
    core.close();
  }

  const nhPath = serverStoragePath(dataRoot, 'nanohost');
  mkdirSync(dirname(nhPath), { recursive: true });
  const nh = new Database(nhPath);
  try {
    applyServerOwnerJournal(nh, 'nanohost', () => new Database(':memory:'));
    nh.pragma('wal_checkpoint(TRUNCATE)');
  } finally {
    nh.close();
  }

  return { dataRoot, nhPath };
}

/** Records that a Sandbox was asked to stop and that its Host reported it stopped. */
function stopAllocatingSandbox(
  nhPath: string,
  sandboxRuntimeId: string,
  physicalEpoch: string,
  receiptStoreId = 'a'.repeat(64)
) {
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
        } as const;
        runLifecycleTransition(ctx.tx, {
          ...common,
          edgeId: 'S2',
          expectedVersion: 0,
          originalKey: `sbx-s2:${sandboxRuntimeId}`,
          evidence: { kind: 'sandbox-stop-intent', sandboxRuntimeId, physicalEpoch },
          decide: () => ({
            authorized: true,
            patch: { stopDeadlineAt: '2026-12-22T01:07:30.000Z', updatedAt: at },
          }),
        });
        runLifecycleTransition(ctx.tx, {
          ...common,
          edgeId: 'S12',
          expectedVersion: 1,
          originalKey: `sbx-s12:${sandboxRuntimeId}`,
          evidence: {
            kind: 'sandbox-stopped',
            sandboxRuntimeId,
            physicalEpoch,
            receiptStoreId,
            workspaceCleanupVerified: true,
          },
          decide: () => ({ authorized: true, patch: { updatedAt: at } }),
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
      hostSequence: 1,
      slotCount: 1,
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
    // [C-V1]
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
    expect(activated.targets).toHaveLength(1);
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
    // [C-V2]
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
    // [C-V5]
    expect(deleting.state).toBe('purge-pending');
    expect(deleting.revision).toBe(5);

    // V7 requires an explicit erasureProof matching exact Volume, generation, deleteRequestId, Epoch, and store.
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
        erasureProof: {
          kind: 'storage_purge_ack',
          storageRef: ref1,
          attachmentGeneration: deleting.attachmentGeneration,
          deleteRequestId: deleting.deleteRequestId!,
          physicalEpoch: allocateEntityId('hepoch'),
          receiptStoreId: 'a'.repeat(64),
          observedAt: '2026-12-22T01:04:40.000Z',
        },
        now: '2026-12-22T01:04:40.000Z',
      })
    ).rejects.toMatchObject({ code: 'storage_fenced' });

    await expect(
      mutateWorkerStorageBindingOffMain(dataRoot, {
        kind: 'purge-settle',
        storageRef: ref1,
        expectedRevision: 5,
        outcome: 'purged',
        erasureProof: {
          kind: 'storage_purge_ack',
          storageRef: ref1,
          attachmentGeneration: deleting.attachmentGeneration + 1,
          deleteRequestId: deleting.deleteRequestId!,
          physicalEpoch: epoch,
          receiptStoreId: 'a'.repeat(64),
          observedAt: '2026-12-22T01:04:45.000Z',
        },
        now: '2026-12-22T01:04:45.000Z',
      })
    ).rejects.toMatchObject({ code: 'storage_fenced' });

    // Late proof observed AFTER deleteDeadlineAt MUST be refused by V7 guard (review2-n2-902a53aa8 A2).
    await expect(
      mutateWorkerStorageBindingOffMain(dataRoot, {
        kind: 'purge-settle',
        storageRef: ref1,
        expectedRevision: 5,
        outcome: 'purged',
        erasureProof: {
          kind: 'storage_purge_ack',
          storageRef: ref1,
          attachmentGeneration: deleting.attachmentGeneration,
          deleteRequestId: deleting.deleteRequestId!,
          physicalEpoch: epoch,
          receiptStoreId: 'a'.repeat(64),
          observedAt: new Date(Date.parse(deleting.deleteDeadlineAt!) + 1_000).toISOString(),
        },
        now: new Date(Date.parse(deleting.deleteDeadlineAt!) + 1_000).toISOString(),
      })
    ).rejects.toMatchObject({ code: 'storage_fenced' });

    const deleted = await mutateWorkerStorageBindingOffMain(dataRoot, {
      kind: 'purge-settle',
      storageRef: ref1,
      expectedRevision: 5,
      outcome: 'purged',
      erasureProof: {
        kind: 'storage_purge_ack',
        storageRef: ref1,
        attachmentGeneration: deleting.attachmentGeneration,
        deleteRequestId: deleting.deleteRequestId!,
        physicalEpoch: epoch,
        receiptStoreId: 'a'.repeat(64),
        observedAt: '2026-12-22T01:05:00.000Z',
      },
      now: '2026-12-22T01:05:00.000Z',
    });
    // [C-V7]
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
    // Transient unknown before delete deadline keeps Deleting unchanged (no write); after deadline V8 moves Deleting -> Lost.
    const stillDeleting = await mutateWorkerStorageBindingOffMain(dataRoot, {
      kind: 'purge-settle',
      storageRef: ref2,
      expectedRevision: 2,
      outcome: 'unknown',
      now: '2026-12-22T01:06:10.000Z',
    });
    expect(stillDeleting.state).toBe('purge-pending');
    expect(stillDeleting.revision).toBe(2);
    const lost = await mutateWorkerStorageBindingOffMain(dataRoot, {
      kind: 'purge-settle',
      storageRef: ref2,
      expectedRevision: 2,
      outcome: 'unknown',
      now: '2026-12-22T01:12:00.000Z',
    });
    // [C-V8]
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
    const removed3 = await mutateWorkerStorageBindingOffMain(dataRoot, {
      kind: 'purge-pending',
      storageRef: ref3,
      expectedRevision: 1,
      now: '2026-12-22T01:07:05.000Z',
    });
    // [C-V6]
    expect(removed3.state).toBe('purged');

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
    await fenceHost(dataRoot, 'nh_vol');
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
    expect(afterFencedAttempts?.targets).toHaveLength(1);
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
           ) VALUES (?, ?, 'hbind_1', 'hcompat_1', 'codex', 'codex', '0.180.0', 1, '[]', 2, 1, 0, 0, 'open', 'accepting', 1, 'idle', ?, ?)`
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
      hostSequence: 1,
      slotCount: 1,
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
            evidence: {
              kind: 'sandbox-ready',
              sandboxRuntimeId: sandboxId,
              physicalEpoch: epoch,
              receiptStoreId: 'b'.repeat(64),
            },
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
        handler: (ctx, p: { readonly omitParticipant?: boolean }): void => {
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
            evidence: {
              kind: 'participant-close',
              sandboxIncarnation: sandboxId,
              participantId,
              closeRef: `close:${participantId}`,
            },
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
            evidence: {
              kind: 'sandbox-idle-quiescent',
              sandboxRuntimeId: sandboxId,
              physicalEpoch: epoch,
              warmAuthorityConfirmed: true,
            },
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
            evidence: {
              kind: 'participant-dispose',
              sandboxIncarnation: sandboxId,
              participantId,
              workspaceCleanupVerified: true,
              proof: {
                kind: 'member-stopped',
                physicalEpoch: epoch,
                receiptStoreId: 'b'.repeat(64),
              },
            },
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
            decide: () => ({
              authorized: true,
              patch: {
                stopDeadlineAt: '2026-12-22T01:08:01.000Z',
                updatedAt: '2026-12-22T01:03:01.000Z',
              },
            }),
          });
          runLifecycleTransition(ctx.tx, {
            object: 'Sandbox',
            ownerModule: 'Execution',
            edgeId: 'S12',
            subjectKey: { sandboxRuntimeId: sandboxId },
            expectedVersion: 4,
            originalKey: `sbx-s12:${sandboxId}`,
            evidence: {
              kind: 'sandbox-stopped',
              sandboxRuntimeId: sandboxId,
              physicalEpoch: epoch,
              receiptStoreId: 'b'.repeat(64),
              workspaceCleanupVerified: true,
            },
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
      hostSequence: 1,
      slotCount: 1,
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
            decide: () => ({
              authorized: true,
              patch: {
                deleteRequestId: 'purge:vol_uninit_guard:1',
                deleteDeadlineAt: '2026-12-22T01:05:00.000Z',
                updatedAt: '2026-12-22T01:02:00.000Z',
              },
            }),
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
        handler: (ctx, p: { readonly physicalEpoch: string | null }): void => {
          runLifecycleTransition(ctx.tx, {
            object: 'Volume',
            ownerModule: 'Execution',
            edgeId: 'V7',
            subjectKey: { storageRef: 'vol_mat_guard' },
            expectedVersion: 2,
            originalKey: `guard-v7:${p.physicalEpoch ?? 'none'}`,
            evidence: {
              kind: 'volume-erased',
              proofKind: 'storage_purge_ack',
              storageRef: 'vol_mat_guard',
              physicalEpoch: p.physicalEpoch ?? '',
              receiptStoreId: 'f'.repeat(64),
              attachmentGeneration: 0,
              deleteRequestId: 'purge:vol_mat_guard:1',
              observedAt: '2026-12-22T01:02:00.000Z',
            },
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
            evidence: {
              kind: 'sandbox-ready',
              sandboxRuntimeId: sandboxId,
              physicalEpoch: epoch,
              receiptStoreId: 'f'.repeat(64),
            },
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
            evidence: {
              kind: 'participant-close',
              sandboxIncarnation: sandboxId,
              participantId,
              closeRef: `guard-close:${participantId}`,
            },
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
        handler: (
          ctx,
          p: { readonly reports: 'stopped' | 'lost'; readonly physicalEpoch: string | null }
        ): void => {
          runLifecycleTransition(ctx.tx, {
            object: 'Sandbox',
            ownerModule: 'Execution',
            edgeId: 'S5',
            subjectKey: { sandboxRuntimeId: sandboxId },
            expectedVersion: 2,
            originalKey: `guard-s5:${p.reports}:${p.physicalEpoch ?? 'none'}`,
            evidence: {
              kind: 'sandbox-idle-quiescent',
              sandboxRuntimeId: sandboxId,
              physicalEpoch: epoch,
              warmAuthorityConfirmed: true,
            },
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
            evidence:
              p.reports === 'stopped'
                ? {
                    kind: 'participant-dispose',
                    sandboxIncarnation: sandboxId,
                    participantId,
                    workspaceCleanupVerified: true,
                    proof: {
                      kind: 'member-stopped',
                      physicalEpoch: p.physicalEpoch ?? '',
                      receiptStoreId: 'f'.repeat(64),
                    },
                  }
                : {
                    kind: 'participant-dispose',
                    sandboxIncarnation: sandboxId,
                    participantId,
                    workspaceCleanupVerified: true,
                    proof: { kind: 'whole-cover' },
                  },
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

    // H2 (closed generation): allocate + close generation 1 while Unreachable on a clean Host so the closure floor is 1 while connection_generation stays 1; direct H2 on generation 1 MUST refuse on the closure floor, whereas generation 2 after allocate succeeds.
    const h2Epoch2 = allocateEntityId('hepoch');
    await mutateNanoHostRuntimeTargetOffMain(dataRoot, {
      kind: 'allocate',
      targetId: 'nh_guard_h2',
      identityId: 'nh_guard_h2',
      deploymentId: 'dep_guard',
      observedAt: '2026-12-22T01:03:00.000Z',
    });
    await mutateNanoHostRuntimeTargetOffMain(dataRoot, {
      kind: 'close',
      targetId: 'nh_guard_h2',
      closedGeneration: 1,
      authoritativeGeneration: null,
      observedAt: '2026-12-22T01:03:10.000Z',
    });
    await shutdownAllCoreStorageClients();

    const h2GuardOps = defineOwnerStorageOperations('Hosts', {
      h2Ready: {
        kind: 'write',
        op: 'test.guard.h2-closed-gen',
        families: ['nanohost'],
        lifecycleObjects: ['Host'],
        effects: (
          _readCtx,
          p: { readonly connectionGeneration: number; readonly physicalEpoch: string }
        ) => [
          {
            object: 'Host',
            subjectKey: { targetId: 'nh_guard_h2' },
            endsIn: ['Online'],
            expectedVersion: `Unreachable:${p.connectionGeneration}`,
          },
        ],
        validateInput: (p: unknown) =>
          p as { readonly connectionGeneration: number; readonly physicalEpoch: string },
        bindSubject: () => 'nanohost',
        authorize: (): StorageAuthorityDecision<true> => ({ allowed: true, grant: true }),
        validateOutput: (v: unknown) => v as string,
        answer: {
          requested: () => 'nh_guard_h2',
          key: (r: string) => r,
          project: () => 'nh_guard_h2',
        },
        receipt: { mode: 'none' },
        handler: (
          ctx,
          p: { readonly connectionGeneration: number; readonly physicalEpoch: string }
        ): void => {
          runLifecycleTransition(ctx.tx, {
            object: 'Host',
            ownerModule: 'Hosts',
            edgeId: 'H2',
            subjectKey: { targetId: 'nh_guard_h2' },
            expectedVersion: `Unreachable:${p.connectionGeneration}`,
            originalKey: `guard-h2:${p.connectionGeneration}:${p.physicalEpoch}`,
            evidence: {
              kind: 'host-ready',
              connectionGeneration: p.connectionGeneration,
              physicalEpoch: p.physicalEpoch,
              receiptStoreId: 'f'.repeat(64),
              hostSequence: 1,
              freshEmpty: true,
              liveSandboxes: [],
              liveMounts: [],
            },
            recordOriginalCommit: false,
            decide: () => ({
              authorized: true,
              patch: {
                connectionGeneration: p.connectionGeneration,
                predecessorFenced: true,
                ready: true,
                freshEmpty: true,
                physicalEpoch: p.physicalEpoch,
                receiptStoreId: 'f'.repeat(64),
                slotCount: 1,
                observedAt: '2026-12-22T01:03:15.000Z',
                reattachPending: false,
              },
            }),
          });
        },
      },
    });
    const h2Registry = createStorageOperationRegistry([h2GuardOps]);
    const h2Db = new Database(nhPath);
    try {
      expect(() =>
        executeRegisteredStorageWrite(
          h2Registry,
          h2Db,
          'nanohost',
          'nanohost',
          undefined,
          'test.guard.h2-closed-gen',
          { connectionGeneration: 1, physicalEpoch: h2Epoch2 }
        )
      ).toThrow(/closure floor/);
    } finally {
      h2Db.close();
    }
    await mutateNanoHostRuntimeTargetOffMain(dataRoot, {
      kind: 'allocate',
      targetId: 'nh_guard_h2',
      identityId: 'nh_guard_h2',
      deploymentId: 'dep_guard',
      observedAt: '2026-12-22T01:03:20.000Z',
    });
    await shutdownAllCoreStorageClients();
    const h2DbOpen = new Database(nhPath);
    try {
      expect(
        executeRegisteredStorageWrite(
          h2Registry,
          h2DbOpen,
          'nanohost',
          'nanohost',
          undefined,
          'test.guard.h2-closed-gen',
          { connectionGeneration: 2, physicalEpoch: h2Epoch2 }
        ).value
      ).toBe('nh_guard_h2');
    } finally {
      h2DbOpen.close();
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
      hostSequence: 1,
      slotCount: 1,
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

  it('stages, replays idempotently and conflicts fail-closed on workspace_work_inputs off-Main', async () => {
    const userId = allocateEntityId('usr');
    const fixture = createStorageFixture([userId]);
    try {
      const threadId = allocateEntityId('th');
      const turnId = allocateEntityId('tu');
      const scope = { workspaceId: fixture.workspaceId, threadId, turnId };
      const stageStartInput = (
        dataRoot: string,
        where: typeof scope,
        originalInvocationId: string,
        text: string
      ) =>
        stageWorkspaceWorkInputOffMain(dataRoot, {
          ...where,
          originalInvocationId,
          input: {
            owner: { kind: 'workspace', workspaceId: where.workspaceId },
            inputId: deriveEntityId('it', ['task-user', where.turnId]),
            digest: sha256Hex(text),
          },
          text,
        });

      const stagedRef = await stageStartInput(
        fixture.dataRoot,
        scope,
        'req_work_input_1',
        'Run the verification suite.'
      );
      // Identical replay succeeds idempotently.
      const replayedRef = await stageStartInput(
        fixture.dataRoot,
        scope,
        'req_work_input_1',
        'Run the verification suite.'
      );
      expect(replayedRef).toEqual(stagedRef);

      // Changed text on the same inputId fails closed with work_input_conflict (409).
      await expect(
        stageStartInput(fixture.dataRoot, scope, 'req_work_input_1', 'Different text.')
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
    } finally {
      await fixture.close();
    }
  });

  it('admits, denies, and cancels scheduler queue entries off-Main through admitCoreScheduler', async () => {
    const userId = allocateEntityId('usr');
    const fixture = createStorageFixture([userId]);
    try {
      seedFixtureUsers(fixture);
      const threadId = allocateEntityId('th');
      const turnId = allocateEntityId('tu');
      const queueEntryId = 'sqe_sched_1';
      const inputRef = {
        owner: { kind: 'workspace' as const, workspaceId: fixture.workspaceId },
        inputId: deriveEntityId('it', ['task-user', turnId]),
        digest: sha256Hex('Run scheduler contract check.'),
      };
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

      // Deny -> cancel transitions commit cleanly off-Main via admitCoreScheduler.
      const denied = await admitCoreScheduler(
        { dataRoot: fixture.dataRoot },
        {
          mode: 'deny',
          queueEntryId,
          denialReason: 'authority-denied',
        }
      );
      expect(denied.entry.status).toBe('denied');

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
      hostSequence: 1,
      slotCount: 1,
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
    await fenceHost(dataRoot, 'nh_a1a2');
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

  it('derives worker checkpoint stage from Turn and bound session (begin/bind only), keeps checkpoint rows after Turn end without a collection path, and survives restart', async () => {
    const memberId = allocateEntityId('usr');
    const fixture = createStorageFixture([memberId]);
    roots.push(fixture.dataRoot);
    try {
      const historyScope = workspaceHistory(fixture.dataRoot, fixture.workspaceId, CORE_CALLER);
      const threadId = allocateEntityId('th');
      const otherThreadId = allocateEntityId('th');
      const queuedThreadId = allocateEntityId('th');
      const cancelledThreadId = allocateEntityId('th');
      const limitThreadId = allocateEntityId('th');
      const failedThreadId = allocateEntityId('th');
      const turnId = allocateEntityId('tu');
      const interruptedTurnId = allocateEntityId('tu');
      const queuedTurnId = allocateEntityId('tu');
      const cancelledTurnId = allocateEntityId('tu');
      const limitTurnId = allocateEntityId('tu');
      const failedTurnId = allocateEntityId('tu');
      const launchId = allocateEntityId('launch');
      const otherLaunchId = allocateEntityId('launch');
      const scope = { dataRoot: fixture.dataRoot, workspaceId: fixture.workspaceId };

      for (const tid of [
        threadId,
        otherThreadId,
        queuedThreadId,
        cancelledThreadId,
        limitThreadId,
        failedThreadId,
      ]) {
        await createThread(historyScope, {
          id: tid,
          owner: { kind: 'workspace', workspaceId: fixture.workspaceId },
          name: `Checkpoint thread ${tid}`,
          preview: 'Checkpoint thread',
          visibility: 'workspace',
          entryPath: 'conversation',
          createdAt: '2026-12-22T02:00:00.000Z',
          updatedAt: '2026-12-22T02:00:00.000Z',
          status: 'active',
        } as never);
      }

      const seedTurn = async (id: string, tid: string, start: boolean) => {
        await createTurn(historyScope, {
          turn: {
            id,
            owner: { kind: 'workspace', workspaceId: fixture.workspaceId },
            threadId: tid,
            triggerActor: { kind: 'user', id: memberId },
            error: null,
            agentId: 'agent-default',
            agentProfileId: null,
            configVersion: null,
            startedAt: null,
            completedAt: null,
            durationMs: null,
          },
          preview: `Turn ${id}`,
          start,
          captureCoverage: { scope: 'server', value: 'off' },
        });
      };

      await seedTurn(turnId, threadId, true);
      await seedTurn(interruptedTurnId, otherThreadId, true);
      await seedTurn(queuedTurnId, queuedThreadId, false);
      await seedTurn(cancelledTurnId, cancelledThreadId, true);
      await seedTurn(limitTurnId, limitThreadId, true);
      await seedTurn(failedTurnId, failedThreadId, true);

      // Selected Workspace mismatch refuses invalid_request 400 on begin and bind.
      const otherWorkspaceId = allocateEntityId('ws');
      await expect(
        beginWorkerCheckpoint(scope, {
          workspaceId: otherWorkspaceId,
          threadId,
          turnId,
          requestId: 'req_wrong_ws',
          requestInputHash: 'h'.repeat(64),
        })
      ).rejects.toMatchObject({ code: 'invalid_request', status: 400 });
      await expect(
        bindWorkerCheckpoint(scope, {
          workspaceId: otherWorkspaceId,
          threadId,
          turnId,
          workerSessionId: launchId,
        })
      ).rejects.toMatchObject({ code: 'invalid_request', status: 400 });

      // Collection operation is removed per landing-worker-ckpt-1222 Step 1.
      expect('execution.worker-checkpoint.collect' in workerCheckpointStorageOperations.ops).toBe(
        false
      );
      expect('collect' in workerCheckpointStorageOps).toBe(false);

      // Caller-supplied stage / stopReason / workerSessionId on begin or stage / stopReason on bind are refused as invalid_request.
      const writeTarget = await workspaceTarget(fixture.dataRoot, fixture.workspaceId, {
        access: 'write',
      });
      await expect(
        getCoreStorageClient(fixture.dataRoot).write(
          writeTarget,
          workerCheckpointStorageOps.begin,
          {
            caller: CORE_CALLER,
            workspaceId: fixture.workspaceId,
            threadId,
            turnId,
            requestId: 'req_stage_forbidden',
            requestInputHash: 'h'.repeat(64),
            iteration: 0,
            contextDigest: null,
            diagnosticsSummary: null,
            goalId: null,
            taskId: null,
            timestamp: '2026-12-22T02:00:00.000Z',
            stage: 'running_worker',
          } as never
        )
      ).rejects.toMatchObject({ code: 'invalid_request', status: 400 });
      await expect(
        getCoreStorageClient(fixture.dataRoot).write(
          writeTarget,
          workerCheckpointStorageOps.begin,
          {
            caller: CORE_CALLER,
            workspaceId: fixture.workspaceId,
            threadId,
            turnId,
            requestId: 'req_session_forbidden',
            requestInputHash: 'h'.repeat(64),
            iteration: 0,
            contextDigest: null,
            diagnosticsSummary: null,
            goalId: null,
            taskId: null,
            timestamp: '2026-12-22T02:00:00.000Z',
            workerSessionId: launchId,
          } as never
        )
      ).rejects.toMatchObject({ code: 'invalid_request', status: 400 });

      // Wrong Thread or nonexistent Turn refuses worker_checkpoint_conflict 409.
      await expect(
        beginWorkerCheckpoint(scope, {
          workspaceId: fixture.workspaceId,
          threadId: otherThreadId,
          turnId,
          requestId: 'req_wrong_thread',
          requestInputHash: 'h'.repeat(64),
        })
      ).rejects.toMatchObject({ code: 'worker_checkpoint_conflict', status: 409 });
      await expect(
        beginWorkerCheckpoint(scope, {
          workspaceId: fixture.workspaceId,
          threadId,
          turnId: allocateEntityId('tu'),
          requestId: 'req_missing_turn',
          requestInputHash: 'h'.repeat(64),
        })
      ).rejects.toMatchObject({ code: 'worker_checkpoint_conflict', status: 409 });

      // Reviewer A3: cannot jump directly to running_worker via bind before begin exists.
      await expect(
        bindWorkerCheckpoint(scope, {
          workspaceId: fixture.workspaceId,
          threadId,
          turnId,
          workerSessionId: launchId,
          now: () => '2026-12-22T02:00:00.000Z',
        })
      ).rejects.toMatchObject({ code: 'worker_checkpoint_not_found', status: 404 });

      const originalBegin = {
        workspaceId: fixture.workspaceId,
        threadId,
        turnId,
        requestId: 'req_ckpt_1',
        requestInputHash: 'h'.repeat(64),
        iteration: 0,
        now: () => '2026-12-22T02:00:00.000Z',
      };
      const created = await beginWorkerCheckpoint(scope, originalBegin);
      expect(created.stage).toBe('preparing');
      expect(created.stopReason).toBeNull();
      expect(created.workerSessionId).toBeNull();
      expect(created.replayInstruction).toBe(false);

      // Exact repeat of begin answers the same row; any differing begin refuses 409.
      expect(
        await beginWorkerCheckpoint(scope, {
          ...originalBegin,
          now: () => '2026-12-22T02:00:05.000Z',
        })
      ).toEqual(created);
      await expect(
        beginWorkerCheckpoint(scope, {
          ...originalBegin,
          requestId: 'req_other',
          requestInputHash: 'x'.repeat(64),
        })
      ).rejects.toMatchObject({ code: 'worker_checkpoint_conflict', status: 409 });
      expect(
        await getWorkerCheckpointOffMain(fixture.dataRoot, fixture.workspaceId, threadId, turnId)
      ).toEqual(created);

      // Reviewer A3: bind refuses on a Queued Turn (not Running) even when a matching stored launch exists, and refuses on a Running Turn when no launch is stored for that Turn.
      const queuedLaunchId = allocateEntityId('launch');
      const queuedClaim = await claimWorkerTurnOffMain(fixture.dataRoot, {
        queueEntryId: 'q_ckpt_queued',
        backendId: 'openshell',
        requestId: 'req_ckpt_queued',
        workspaceId: fixture.workspaceId,
        threadId: queuedThreadId,
        turnId: queuedTurnId,
        inputId: 'in_ckpt_queued',
        inputDigest: 'a'.repeat(64),
        triggerActor: { kind: 'user', id: memberId },
        requestedAgentId: 'agent-default',
        workspaceRoots: [],
        attemptId: 'att_ckpt_queued',
        launchId: queuedLaunchId,
        packageSnapshotId: 'aep_ckpt_queued',
        othersWaiting: 0,
      });
      expect(queuedClaim.status).toBe('claimed');
      await beginWorkerCheckpoint(scope, {
        workspaceId: fixture.workspaceId,
        threadId: queuedThreadId,
        turnId: queuedTurnId,
        requestId: 'req_ckpt_queued',
        requestInputHash: 'q'.repeat(64),
        now: () => '2026-12-22T02:00:10.000Z',
      });
      await expect(
        bindWorkerCheckpoint(scope, {
          workspaceId: fixture.workspaceId,
          threadId: queuedThreadId,
          turnId: queuedTurnId,
          workerSessionId: queuedLaunchId,
          now: () => '2026-12-22T02:00:11.000Z',
        })
      ).rejects.toMatchObject({ code: 'worker_checkpoint_conflict', status: 409 });
      await expect(
        bindWorkerCheckpoint(scope, {
          workspaceId: fixture.workspaceId,
          threadId,
          turnId,
          workerSessionId: launchId,
          now: () => '2026-12-22T02:00:12.000Z',
        })
      ).rejects.toMatchObject({ code: 'worker_checkpoint_conflict', status: 409 });

      // Seed the Core scheduler admission + open execution attempt storing launchId for turnId.
      const queueEntryId = 'q_ckpt_1';
      const attemptId = 'att_ckpt_1';
      fixture.core
        .prepare(
          `INSERT INTO scheduler_admission_entries (
            backend_id, input_hash, queue_entry_id, request_id, trigger_actor_json,
            workspace_roots_json, workspace_id, thread_id, turn_id, input_id, input_digest,
            requested_agent_id, enqueued_at, status, schema_version
          ) VALUES ('openshell', ?, ?, 'req_ckpt_1', ?, '[]', ?, ?, ?, 'in_ckpt_1', ?, 'agent-default', '2026-12-22T02:00:00.000Z', 'queued', 1)`
        )
        .run(
          'a'.repeat(64),
          queueEntryId,
          JSON.stringify({ kind: 'user', id: memberId }),
          fixture.workspaceId,
          threadId,
          turnId,
          'b'.repeat(64)
        );
      fixture.core
        .prepare(
          `INSERT INTO scheduler_execution_attempts (
            attempt_id, queue_entry_id, workspace_id, thread_id, turn_id, launch_id,
            phase, disposition, operation_id, created_at, schema_version
          ) VALUES (?, ?, ?, ?, ?, ?, 'open', 'accepted', 'op_ckpt_1', '2026-12-22T02:00:15.000Z', 1)`
        )
        .run(attemptId, queueEntryId, fixture.workspaceId, threadId, turnId, launchId);

      // Reviewer A3: bind with a launch different from the stored launch refuses 409.
      await expect(
        bindWorkerCheckpoint(scope, {
          workspaceId: fixture.workspaceId,
          threadId,
          turnId,
          workerSessionId: otherLaunchId,
          now: () => '2026-12-22T02:00:16.000Z',
        })
      ).rejects.toMatchObject({ code: 'worker_checkpoint_conflict', status: 409 });

      // Bind with caller-supplied stage or stopReason is refused at validateInput.
      await expect(
        getCoreStorageClient(fixture.dataRoot).write(writeTarget, workerCheckpointStorageOps.bind, {
          caller: CORE_CALLER,
          workspaceId: fixture.workspaceId,
          threadId,
          turnId,
          workerSessionId: launchId,
          timestamp: '2026-12-22T02:00:17.000Z',
          stage: 'completed',
          stopReason: 'completed',
        } as never)
      ).rejects.toMatchObject({ code: 'invalid_request', status: 400 });

      // Exact stored launch binds cleanly to derived running_worker; repeat replays without mutating updatedAt.
      const bound = await bindWorkerCheckpoint(scope, {
        workspaceId: fixture.workspaceId,
        threadId,
        turnId,
        workerSessionId: launchId,
        requestId: 'req_ckpt_1',
        iteration: 1,
        now: () => '2026-12-22T02:00:20.000Z',
      });
      expect(bound.stage).toBe('running_worker');
      expect(bound.stopReason).toBeNull();
      expect(bound.workerSessionId).toBe(launchId);
      expect(bound.iteration).toBe(1);
      expect(
        await bindWorkerCheckpoint(scope, {
          workspaceId: fixture.workspaceId,
          threadId,
          turnId,
          workerSessionId: launchId,
          iteration: 1,
          now: () => '2026-12-22T02:00:21.000Z',
        })
      ).toEqual(bound);

      // Iteration regression, conflicting session, and begin after bind all refuse 409.
      await expect(
        bindWorkerCheckpoint(scope, {
          workspaceId: fixture.workspaceId,
          threadId,
          turnId,
          workerSessionId: launchId,
          iteration: 0,
          now: () => '2026-12-22T02:00:22.000Z',
        })
      ).rejects.toMatchObject({ code: 'worker_checkpoint_conflict', status: 409 });
      await expect(
        bindWorkerCheckpoint(scope, {
          workspaceId: fixture.workspaceId,
          threadId,
          turnId,
          workerSessionId: otherLaunchId,
          iteration: 2,
          now: () => '2026-12-22T02:00:23.000Z',
        })
      ).rejects.toMatchObject({ code: 'worker_checkpoint_conflict', status: 409 });
      await expect(beginWorkerCheckpoint(scope, originalBegin)).rejects.toMatchObject({
        code: 'worker_checkpoint_conflict',
        status: 409,
      });

      // All readers + composition recoveryCheckpoint resolve off-Main with derived stage.
      expect(
        await findWorkerCheckpointByTurnOffMain(fixture.dataRoot, fixture.workspaceId, turnId)
      ).toEqual(bound);
      expect(
        await listThreadWorkerCheckpointsOffMain(fixture.dataRoot, fixture.workspaceId, threadId)
      ).toEqual([bound]);
      expect(
        (await listExportableWorkerCheckpointsOffMain(fixture.dataRoot, fixture.workspaceId)).find(
          (row) => row.turnId === turnId
        )
      ).toEqual(bound);
      const execModule = createExecutionModule(
        {
          dataRoot: fixture.dataRoot,
          releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
        } as unknown as CoreServices,
        { objectExchange: undefined, readCurrentReadiness: () => null } as never,
        {} as never
      );
      expect(await execModule.readers?.recoveryCheckpoint?.(fixture.workspaceId, turnId)).toEqual({
        workspaceId: fixture.workspaceId,
        threadId,
      });
      await expect(
        execModule.readers?.recoveryCheckpoint?.(fixture.workspaceId, allocateEntityId('tu'))
      ).rejects.toMatchObject({ code: 'not_found', status: 404 });

      // Ending the Turn via History derives completed/completed immediately without any terminal write or worker.checkpoint.terminal Audit.
      await endTurn(historyScope, turnId, {
        outcome: 'completed',
        completedAt: '2026-12-22T02:01:00.000Z',
      });
      const rawStored = fixture.workspace
        .prepare('SELECT stage, stop_reason FROM worker_turn_checkpoints WHERE turn_id = ?')
        .get(turnId) as { stage: string; stop_reason: string | null };
      expect(rawStored).toEqual({ stage: 'running_worker', stop_reason: null });
      const derivedAfterEnd = await getWorkerCheckpointOffMain(
        fixture.dataRoot,
        fixture.workspaceId,
        threadId,
        turnId
      );
      expect(derivedAfterEnd).toMatchObject({
        stage: 'completed',
        stopReason: 'completed',
        workerSessionId: launchId,
        iteration: 1,
      });
      expect(
        (await listWorkspaceAuditEvents(fixture.dataRoot, fixture.workspaceId, CORE_CALLER)).filter(
          (e) => e.action === 'worker.checkpoint.terminal'
        )
      ).toHaveLength(0);
      // bind on an ended Turn refuses 409.
      await expect(
        bindWorkerCheckpoint(scope, {
          workspaceId: fixture.workspaceId,
          threadId,
          turnId,
          workerSessionId: launchId,
          iteration: 2,
          now: () => '2026-12-22T02:01:05.000Z',
        })
      ).rejects.toMatchObject({ code: 'worker_checkpoint_conflict', status: 409 });

      // Restart after Turn end: close Main handles, drain/shut down the storage worker, and re-read from disk.
      // The checkpoint row stays intact with derived terminal stage and stopReason.
      fixture.core.close();
      fixture.workspace.close();
      await shutdownAllCoreStorageClients();
      expect(
        await findWorkerCheckpointByTurnOffMain(fixture.dataRoot, fixture.workspaceId, turnId)
      ).toMatchObject({
        stage: 'completed',
        stopReason: 'completed',
        workerSessionId: launchId,
      });

      // Delayed retry of begin on an ended Turn refuses 409 and leaves the retained row unchanged.
      await expect(beginWorkerCheckpoint(scope, originalBegin)).rejects.toMatchObject({
        code: 'worker_checkpoint_conflict',
        status: 409,
      });
      expect(
        await getWorkerCheckpointOffMain(fixture.dataRoot, fixture.workspaceId, threadId, turnId)
      ).toMatchObject({
        stage: 'completed',
        stopReason: 'completed',
        workerSessionId: launchId,
      });

      // Interrupted Turn derives aborted/aborted and keeps its checkpoint row.
      await beginWorkerCheckpoint(scope, {
        workspaceId: fixture.workspaceId,
        threadId: otherThreadId,
        turnId: interruptedTurnId,
        requestId: 'req_ckpt_int',
        requestInputHash: 'i'.repeat(64),
        now: () => '2026-12-22T02:02:00.000Z',
      });
      await cancelTurn(historyScope, interruptedTurnId, { outcome: 'interrupted' });
      expect(
        await getWorkerCheckpointOffMain(
          fixture.dataRoot,
          fixture.workspaceId,
          otherThreadId,
          interruptedTurnId
        )
      ).toMatchObject({ stage: 'aborted', stopReason: 'aborted' });

      // Cancelled Turn derives aborted/aborted and keeps its checkpoint row.
      await beginWorkerCheckpoint(scope, {
        workspaceId: fixture.workspaceId,
        threadId: cancelledThreadId,
        turnId: cancelledTurnId,
        requestId: 'req_ckpt_cancel',
        requestInputHash: 'c'.repeat(64),
        now: () => '2026-12-22T02:03:00.000Z',
      });
      await cancelTurn(historyScope, cancelledTurnId, { outcome: 'cancelled' });
      expect(
        await getWorkerCheckpointOffMain(
          fixture.dataRoot,
          fixture.workspaceId,
          cancelledThreadId,
          cancelledTurnId
        )
      ).toMatchObject({ stage: 'aborted', stopReason: 'aborted' });

      // Completed Turn with limit='budget_exhausted' derives completed/budget_exhausted and keeps its checkpoint row.
      await beginWorkerCheckpoint(scope, {
        workspaceId: fixture.workspaceId,
        threadId: limitThreadId,
        turnId: limitTurnId,
        requestId: 'req_ckpt_limit',
        requestInputHash: 'l'.repeat(64),
        now: () => '2026-12-22T02:04:00.000Z',
      });
      await endTurn(historyScope, limitTurnId, {
        outcome: 'completed',
        limit: 'budget_exhausted',
        completedAt: '2026-12-22T02:04:30.000Z',
      });
      expect(
        await getWorkerCheckpointOffMain(
          fixture.dataRoot,
          fixture.workspaceId,
          limitThreadId,
          limitTurnId
        )
      ).toMatchObject({ stage: 'completed', stopReason: 'budget_exhausted' });

      // Failed Turn derives failed/error and keeps its checkpoint row.
      await beginWorkerCheckpoint(scope, {
        workspaceId: fixture.workspaceId,
        threadId: failedThreadId,
        turnId: failedTurnId,
        requestId: 'req_ckpt_failed',
        requestInputHash: 'f'.repeat(64),
        now: () => '2026-12-22T02:05:00.000Z',
      });
      await endTurn(historyScope, failedTurnId, {
        outcome: 'failed',
        error: { code: 'worker_error', message: 'Worker failed.' },
        completedAt: '2026-12-22T02:05:30.000Z',
      });
      expect(
        await getWorkerCheckpointOffMain(
          fixture.dataRoot,
          fixture.workspaceId,
          failedThreadId,
          failedTurnId
        )
      ).toMatchObject({ stage: 'failed', stopReason: 'error' });
    } finally {
      await fixture.close();
    }
  });

  it('CR-HOST-GUARD-1222: enforces Volume store pin (V1/activate/V7), V1 capacity & reuse inspection, V2 stale-generation discriminator, coupled H1/H3/H4 quarantine, idle Claimed occupancy, and S13 qualified replacement', async () => {
    const { dataRoot, nhPath } = createNanoHostFixture();
    const storeA = 'a'.repeat(64);
    const storeB = 'b'.repeat(64);
    const epoch1 = allocateEntityId('hepoch');
    const epoch2 = allocateEntityId('hepoch');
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
    const mkContrib = (storageRef: string, generation: number) =>
      prepareWorkerStorageContributor(
        { storageRef, workspaceId, contributors: [] },
        { workspaceId, threadId, responsibleUserId: userId, layout, purpose: 'work' },
        '2026-12-22T06:00:00.000Z',
        generation
      );

    // Bring Host Online on storeA (slotCount=1).
    await mutateNanoHostRuntimeTargetOffMain(dataRoot, {
      kind: 'allocate',
      targetId: 'nh_cg',
      identityId: 'nh_cg',
      deploymentId: 'dep_cg',
      observedAt: '2026-12-22T06:00:00.000Z',
    });
    await mutateNanoHostRuntimeTargetOffMain(dataRoot, {
      kind: 'ready',
      targetId: 'nh_cg',
      identityId: 'nh_cg',
      deploymentId: 'dep_cg',
      connectionGeneration: 1,
      predecessorFenced: true,
      ready: true,
      freshEmpty: true,
      physicalEpoch: epoch1,
      receiptStoreId: storeA,
      hostSequence: 1,
      slotCount: 1,
      observedAt: '2026-12-22T06:00:01.000Z',
    });

    // 1. review-n2-0c6c50437 A1: Wrong store pin on create-and-reserve refuses with zero rows.
    const cWrongStore = mkContrib('vol_store_b_create', 1);
    await expect(
      mutateWorkerStorageBindingOffMain(dataRoot, {
        kind: 'create-and-reserve',
        storageRef: 'vol_store_b_create',
        expectedRevision: 1,
        deploymentId: 'dep_cg',
        runtimeTargetId: 'nh_cg',
        workspaceId,
        layout,
        responsibleUserId: userId,
        threadId,
        purpose: 'work',
        launchId: 'launch_wrong_store',
        sandboxBindingRef: 'sbx_bind_wrong_store',
        authorizedContributorRefs: [cWrongStore.contributorRef],
        hostStoreId: storeB,
        sandboxAllocation: {
          sandboxRuntimeId: allocateEntityId('sbxi'),
          sandboxBindingRef: 'sbx_bind_wrong_store',
          sandboxIntegrationBindingRef: 'sbx_int_wrong_store',
          sandboxCompatibilityKey: 'compat_wrong_store',
          originPhysicalEpoch: epoch1,
          imageDigest: `sha256:${'1'.repeat(64)}`,
          createRequestId: 'req_wrong_store',
          allocDeadlineAt: '2026-12-22T06:10:00.000Z',
          maxActiveTurns: 1,
        },
        now: '2026-12-22T06:00:02.000Z',
      })
    ).rejects.toMatchObject({ code: 'storage_fenced' });
    expect(await readWorkerStorageBindingOffMain(dataRoot, 'vol_store_b_create')).toBeNull();

    // 2. Idle Volume pinned to storeB refuses V1 reuse AND V7 erasure under Host storeA!
    await mutateWorkerStorageBindingOffMain(dataRoot, {
      kind: 'create',
      storageRef: 'vol_pinned_b',
      deploymentId: 'dep_cg',
      runtimeTargetId: 'nh_cg',
      workspaceId,
      layout,
      hostStoreId: storeB,
      now: '2026-12-22T06:00:03.000Z',
    });
    const cPinnedB = mkContrib('vol_pinned_b', 1);
    await expect(
      mutateWorkerStorageBindingOffMain(dataRoot, {
        kind: 'reserve-existing',
        storageRef: 'vol_pinned_b',
        expectedRevision: 1,
        runtimeTargetId: 'nh_cg',
        workspaceId,
        layout,
        responsibleUserId: userId,
        threadId,
        purpose: 'work',
        launchId: 'launch_pinned_b',
        sandboxBindingRef: 'sbx_bind_pinned_b',
        authorizedContributorRefs: [cPinnedB.contributorRef],
        onHost: {
          attachmentGeneration: 0,
          layoutDigest: workerStorageLayoutDigest(layout),
          targets: [],
        },
        sandboxAllocation: {
          sandboxRuntimeId: allocateEntityId('sbxi'),
          sandboxBindingRef: 'sbx_bind_pinned_b',
          sandboxIntegrationBindingRef: 'sbx_int_pinned_b',
          sandboxCompatibilityKey: 'compat_pinned_b',
          originPhysicalEpoch: epoch1,
          imageDigest: `sha256:${'1'.repeat(64)}`,
          createRequestId: 'req_pinned_b',
          allocDeadlineAt: '2026-12-22T06:10:00.000Z',
          maxActiveTurns: 1,
        },
        now: '2026-12-22T06:00:04.000Z',
      })
    ).rejects.toMatchObject({ code: 'storage_fenced' });

    const deletingB = await mutateWorkerStorageBindingOffMain(dataRoot, {
      kind: 'purge-pending',
      storageRef: 'vol_pinned_b',
      expectedRevision: 1,
      deleteRequestId: 'del_req_b',
      deleteDeadlineAt: '2026-12-22T06:10:00.000Z',
      now: '2026-12-22T06:00:05.000Z',
    });
    expect(deletingB.state).toBe('purge-pending');
    await expect(
      mutateWorkerStorageBindingOffMain(dataRoot, {
        kind: 'purge-settle',
        storageRef: 'vol_pinned_b',
        expectedRevision: 2,
        outcome: 'purged',
        erasureProof: {
          kind: 'storage_purge_ack',
          storageRef: 'vol_pinned_b',
          attachmentGeneration: 0,
          deleteRequestId: 'del_req_b',
          physicalEpoch: epoch1,
          receiptStoreId: storeA,
          observedAt: '2026-12-22T06:00:06.000Z',
        },
        now: '2026-12-22T06:00:06.000Z',
      })
    ).rejects.toMatchObject({ code: 'storage_fenced' });
    expect((await readWorkerStorageBindingOffMain(dataRoot, 'vol_pinned_b'))?.state).toBe(
      'purge-pending'
    );

    // 3. create-and-reserve with omitted hostStoreId pins storeA atomically in V1; slotCount=1 blocks second concurrent Sandbox!
    const sbx1 = allocateEntityId('sbxi');
    const c1 = mkContrib('vol_pin_a', 1);
    const attached1 = await mutateWorkerStorageBindingOffMain(dataRoot, {
      kind: 'create-and-reserve',
      storageRef: 'vol_pin_a',
      expectedRevision: 1,
      deploymentId: 'dep_cg',
      runtimeTargetId: 'nh_cg',
      workspaceId,
      layout,
      responsibleUserId: userId,
      threadId,
      purpose: 'work',
      launchId: 'launch_pin_a_1',
      sandboxBindingRef: 'sbx_bind_a_1',
      authorizedContributorRefs: [c1.contributorRef],
      sandboxAllocation: {
        sandboxRuntimeId: sbx1,
        sandboxBindingRef: 'sbx_bind_a_1',
        sandboxIntegrationBindingRef: 'sbx_int_a_1',
        sandboxCompatibilityKey: 'compat_a_1',
        originPhysicalEpoch: epoch1,
        imageDigest: `sha256:${'1'.repeat(64)}`,
        createRequestId: 'req_a_1',
        allocDeadlineAt: '2026-12-22T06:10:00.000Z',
        maxActiveTurns: 1,
      },
      now: '2026-12-22T06:00:07.000Z',
    });
    expect(attached1.hostStoreId).toBe(storeA);
    const activated1 = await mutateWorkerStorageBindingOffMain(dataRoot, {
      kind: 'activate',
      storageRef: 'vol_pin_a',
      expectedRevision: 2,
      attachmentGeneration: 1,
      sandboxBindingRef: 'sbx_bind_a_1',
      createOriginPhysicalEpoch: epoch1,
      targets: attached1.targets.map((t) => ({ ...t, initialized: true })),
      now: '2026-12-22T06:00:08.000Z',
    });
    expect(activated1.hostStoreId).toBe(storeA);

    // Capacity=1: second Sandbox on same Host refuses inside V1 guard!
    const cCap = mkContrib('vol_over_cap', 1);
    await expect(
      mutateWorkerStorageBindingOffMain(dataRoot, {
        kind: 'create-and-reserve',
        storageRef: 'vol_over_cap',
        expectedRevision: 1,
        deploymentId: 'dep_cg',
        runtimeTargetId: 'nh_cg',
        workspaceId,
        layout,
        responsibleUserId: userId,
        threadId,
        purpose: 'work',
        launchId: 'launch_over_cap',
        sandboxBindingRef: 'sbx_bind_over_cap',
        authorizedContributorRefs: [cCap.contributorRef],
        sandboxAllocation: {
          sandboxRuntimeId: allocateEntityId('sbxi'),
          sandboxBindingRef: 'sbx_bind_over_cap',
          sandboxIntegrationBindingRef: 'sbx_int_over_cap',
          sandboxCompatibilityKey: 'compat_over_cap',
          originPhysicalEpoch: epoch1,
          imageDigest: `sha256:${'1'.repeat(64)}`,
          createRequestId: 'req_over_cap',
          allocDeadlineAt: '2026-12-22T06:10:00.000Z',
          maxActiveTurns: 1,
        },
        now: '2026-12-22T06:00:09.000Z',
      })
    ).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof OperationError &&
        error.code === 'nanohost_object_set_bound_exceeded' &&
        error.storageCheck === 'host-slot-full'
    );
    expect(await readWorkerStorageBindingOffMain(dataRoot, 'vol_over_cap')).toBeNull();

    // 4. Cheap discriminator (design-host-guard-1222.md): stop sbx1, release gen 1, reattach gen 2, replay old gen 1 detach -> refuses!
    await shutdownAllCoreStorageClients();
    stopAllocatingSandbox(nhPath, sbx1, epoch1, storeA);
    const gen1Release = {
      kind: 'release' as const,
      storageRef: 'vol_pin_a',
      expectedRevision: 3,
      attachmentGeneration: 1,
      cleanupProved: true,
      sandboxBindingRef: 'sbx_bind_a_1',
      createOriginPhysicalEpoch: epoch1,
      receiptStoreId: storeA,
      now: '2026-12-22T06:00:10.000Z',
    };
    const released1 = await mutateWorkerStorageBindingOffMain(dataRoot, gen1Release);
    expect(released1.state).toBe('idle');

    // Core uses a pinned Volume again only with an answer of the Host that has the whole Volume.
    const sbx2 = allocateEntityId('sbxi');
    const c2 = mkContrib('vol_pin_a', 2);
    const reuseBase = {
      kind: 'reserve-existing' as const,
      storageRef: 'vol_pin_a',
      expectedRevision: 4,
      runtimeTargetId: 'nh_cg',
      workspaceId,
      layout,
      responsibleUserId: userId,
      threadId,
      purpose: 'work' as const,
      launchId: 'launch_pin_a_2',
      sandboxBindingRef: 'sbx_bind_a_2',
      authorizedContributorRefs: [c1.contributorRef, c2.contributorRef],
      sandboxAllocation: {
        sandboxRuntimeId: sbx2,
        sandboxBindingRef: 'sbx_bind_a_2',
        sandboxIntegrationBindingRef: 'sbx_int_a_2',
        sandboxCompatibilityKey: 'compat_a_2',
        originPhysicalEpoch: epoch1,
        imageDigest: `sha256:${'1'.repeat(64)}`,
        createRequestId: 'req_a_2',
        allocDeadlineAt: '2026-12-22T06:10:00.000Z',
        maxActiveTurns: 1,
      },
      now: '2026-12-22T06:00:11.000Z',
    };
    const made = released1.targets.map(({ target, volumeRef }) => ({ target, volumeRef }));
    const onHost = { attachmentGeneration: 1, layoutDigest: released1.layoutDigest };
    expect(released1.targets).toEqual([expect.objectContaining({ initialized: true })]);
    for (const answer of [
      undefined,
      { ...onHost, targets: [] },
      { ...onHost, targets: [{ target: '/workspace', volumeRef: 'wsv_another' }] },
      { ...onHost, attachmentGeneration: 2, targets: made },
      { ...onHost, layoutDigest: `sha256:${'0'.repeat(64)}`, targets: made },
    ])
      await expect(
        mutateWorkerStorageBindingOffMain(dataRoot, { ...reuseBase, onHost: answer })
      ).rejects.toThrow(LifecycleGateError);
    const attached2 = await mutateWorkerStorageBindingOffMain(dataRoot, {
      ...reuseBase,
      onHost: { ...onHost, targets: made },
    });
    expect(attached2.attachmentGeneration).toBe(2);
    expect(attached2.currentSandboxBindingRef).toBe('sbx_bind_a_2');

    // Replaying gen 1's saved detach report (with either rev 3 or updated rev 5) refuses and leaves gen 2 untouched!
    await expect(mutateWorkerStorageBindingOffMain(dataRoot, gen1Release)).rejects.toMatchObject({
      code: 'revision_conflict',
    });
    await expect(
      mutateWorkerStorageBindingOffMain(dataRoot, { ...gen1Release, expectedRevision: 5 })
    ).rejects.toMatchObject({ code: 'revision_conflict' });
    expect(await readWorkerStorageBindingOffMain(dataRoot, 'vol_pin_a')).toMatchObject({
      state: 'attached',
      attachmentGeneration: 2,
      currentSandboxBindingRef: 'sbx_bind_a_2',
    });

    // 5. Production coupled Host loss (review2-primary-e2ac12800 B1) + idle Claimed participant (turnOccupied=false -> still InUse!).
    // Open sbx2 via S1 + S4 with an IDLE Claimed participant (turnOccupied: false).
    await shutdownAllCoreStorageClients();
    const partKey = {
      workspaceId,
      dbGeneration: 1,
      sandboxId: sbx2,
      sandboxIncarnation: sbx2,
      participantId: 'part_idle_claimed',
    };
    const execOnlyOps = defineOwnerStorageOperations('Execution', {
      openAndIdleJoin: {
        kind: 'write',
        op: 'test.cg.open-idle-join',
        families: ['nanohost'],
        lifecycleObjects: ['Sandbox', 'SandboxParticipant'],
        effects: () => [
          {
            object: 'Sandbox',
            subjectKey: { sandboxRuntimeId: sbx2 },
            endsIn: ['InUse'],
            expectedVersion: 0,
          },
          { object: 'SandboxParticipant', subjectKey: partKey, endsIn: ['Claimed'] },
        ],
        validateInput: (p: unknown) => p as Record<string, never>,
        bindSubject: () => 'nanohost',
        authorize: (): StorageAuthorityDecision<true> => ({ allowed: true, grant: true }),
        validateOutput: (v: unknown) => v as string,
        answer: { requested: () => sbx2, key: (r: string) => r, project: () => sbx2 },
        receipt: { mode: 'none' },
        handler: (ctx): void => {
          runLifecycleTransition(ctx.tx, {
            object: 'Sandbox',
            ownerModule: 'Execution',
            edgeId: 'S1',
            subjectKey: { sandboxRuntimeId: sbx2 },
            expectedVersion: 0,
            originalKey: `cg-s1:${sbx2}`,
            evidence: {
              kind: 'sandbox-ready',
              sandboxRuntimeId: sbx2,
              physicalEpoch: epoch1,
              receiptStoreId: storeA,
              createRequestId: 'req_a_2',
            },
            committedAt: '2026-12-22T06:00:12.000Z',
            decide: () => ({ authorized: true, patch: { updatedAt: '2026-12-22T06:00:12.000Z' } }),
          });
          runLifecycleTransition(ctx.tx, {
            object: 'Sandbox',
            ownerModule: 'Execution',
            edgeId: 'S4',
            subjectKey: { sandboxRuntimeId: sbx2 },
            expectedVersion: 1,
            originalKey: `cg-s4:${sbx2}`,
            committedAt: '2026-12-22T06:00:13.000Z',
            decide: () => ({ authorized: true, patch: { updatedAt: '2026-12-22T06:00:13.000Z' } }),
          });
          runObjectFactWrite(ctx.tx, {
            kind: 'create',
            object: 'SandboxParticipant',
            ownerModule: 'Execution',
            subjectKey: partKey,
            initialState: 'Claimed',
            originalKey: `cg-part:${sbx2}`,
            committedAt: '2026-12-22T06:00:13.000Z',
            decide: () => ({
              authorized: true,
              data: {
                agentId: 'agent_1',
                threadId,
                turnId: allocateEntityId('tu'),
                runOccurrenceId: 'att_cg_1',
                turnOccupied: false,
                principalId: userId,
                role: 'worker',
                sharingGroup: 'default',
                exposureDigest: 'd'.repeat(64),
                exposureVersion: '1',
                physicalGroupId: 'grp_cg',
                originalLaunchRef: 'launch_pin_a_2',
                launchSpecDigest: 'e'.repeat(64),
                originalPlacementRef: 'worker_backend_sessions:att_cg_1',
                attemptId: 'att_cg_1',
                volumeId: 'vol_pin_a',
                volumeGeneration: 2,
                storageRef: 'vol_pin_a',
                attachmentGeneration: 2,
                workSlotRef: attached2.currentWorkSlotRef!,
                harnessHandleId: 'hnd_cg_1',
                harnessInstanceId: 'hinst_cg_1',
                harnessSequence: 1,
              },
            }),
          });
        },
      },
    });
    const hostGuardOnlyOps = defineOwnerStorageOperations('Hosts', {
      unquarantinedH1: {
        kind: 'write',
        op: 'test.cg.unquarantined-h1',
        families: ['nanohost'],
        lifecycleObjects: ['Host'],
        effects: () => [
          {
            object: 'Host',
            subjectKey: { targetId: 'nh_cg' },
            endsIn: ['Unreachable'],
            expectedVersion: 'Online:1',
          },
        ],
        validateInput: (p: unknown) => p as Record<string, never>,
        bindSubject: () => 'nanohost',
        authorize: (): StorageAuthorityDecision<true> => ({ allowed: true, grant: true }),
        validateOutput: (v: unknown) => v as string,
        answer: { requested: () => 'nh_cg', key: (r: string) => r, project: () => 'nh_cg' },
        receipt: { mode: 'none' },
        handler: (ctx): void => {
          runLifecycleTransition(ctx.tx, {
            object: 'Host',
            ownerModule: 'Hosts',
            edgeId: 'H1',
            subjectKey: { targetId: 'nh_cg' },
            expectedVersion: 'Online:1',
            originalKey: 'cg-bad-h1',
            evidence: {
              kind: 'host-loss',
              cause: 'lease-expired',
              expectedPhysicalEpoch: epoch1,
            },
            committedAt: '2026-12-22T06:00:14.000Z',
            decide: () => ({
              authorized: true,
              patch: {
                predecessorFenced: true,
                ready: false,
                freshEmpty: false,
                physicalEpoch: null,
                observedAt: '2026-12-22T06:00:14.000Z',
                reattachPending: false,
              },
            }),
          });
        },
      },
    });
    const dbOpen = new Database(nhPath);
    try {
      // Idle Claimed participant (turnOccupied=false) MUST satisfy endsIn: ['InUse']!
      expect(
        executeRegisteredStorageWrite(
          createStorageOperationRegistry([execOnlyOps]),
          dbOpen,
          'nanohost',
          'nanohost',
          undefined,
          'test.cg.open-idle-join',
          {}
        ).value
      ).toBe(sbx2);
      // Direct H1 without quarantining sbx2 & part_idle_claimed MUST refuse inside HOST_BINDING.guards.H1!
      expect(() =>
        executeRegisteredStorageWrite(
          createStorageOperationRegistry([hostGuardOnlyOps]),
          dbOpen,
          'nanohost',
          'nanohost',
          undefined,
          'test.cg.unquarantined-h1',
          {}
        )
      ).toThrow(LifecycleGateError);
    } finally {
      dbOpen.close();
    }

    // Close gen 1 so epoch1 records closed_up_to_generation=1 before lease expiry.
    await mutateNanoHostRuntimeTargetOffMain(dataRoot, {
      kind: 'close',
      targetId: 'nh_cg',
      closedGeneration: 1,
      authoritativeGeneration: null,
      observedAt: '2026-12-22T06:00:15.000Z',
    });

    // Production lease-expired H1 atomically commits Host=Unreachable, Participant=Closing (J1), and Sandbox=Lost (S9)!
    const expiredHost = await mutateNanoHostRuntimeTargetOffMain(dataRoot, {
      kind: 'lease-expired',
      targetId: 'nh_cg',
      expectedPhysicalEpoch: epoch1,
      observedAt: '2026-12-22T06:00:16.000Z',
    });
    expect(expiredHost?.ready).toBe(false);
    expect(expiredHost?.physicalEpoch).toBeNull();

    const dbAfterH1 = new Database(nhPath, { readonly: true });
    try {
      expect(
        dbAfterH1
          .prepare('SELECT lifecycle_state FROM nanohost_runtime_targets WHERE target_id = ?')
          .pluck()
          .get('nh_cg')
      ).toBe('Unreachable');
      expect(
        dbAfterH1
          .prepare(
            'SELECT lifecycle_state FROM sandbox_runtime_records WHERE sandbox_runtime_id = ?'
          )
          .pluck()
          .get(sbx2)
      ).toBe('lost'); // [C-S9]
      expect(
        dbAfterH1
          .prepare('SELECT state FROM sandbox_participants WHERE participant_id = ?')
          .pluck()
          .get('part_idle_claimed')
      ).toBe('closing');
    } finally {
      dbAfterH1.close();
    }

    // 6. S13 qualified replacement: bring successor epoch2 Online at gen 2; insufficient watermark refuses, valid watermark succeeds!
    await mutateNanoHostRuntimeTargetOffMain(dataRoot, {
      kind: 'allocate',
      targetId: 'nh_cg',
      identityId: 'nh_cg',
      deploymentId: 'dep_cg',
      observedAt: '2026-12-22T06:00:17.000Z',
    });
    await mutateNanoHostRuntimeTargetOffMain(dataRoot, {
      kind: 'ready',
      targetId: 'nh_cg',
      identityId: 'nh_cg',
      deploymentId: 'dep_cg',
      connectionGeneration: 2,
      predecessorFenced: true,
      ready: true,
      freshEmpty: true,
      physicalEpoch: epoch2,
      receiptStoreId: storeA,
      hostSequence: 1,
      slotCount: 1,
      observedAt: '2026-12-22T06:00:18.000Z',
    });
    await shutdownAllCoreStorageClients();

    const s13Ops = defineOwnerStorageOperations('Execution', {
      replaceRelease: {
        kind: 'write',
        op: 'test.cg.s13-replace',
        families: ['nanohost'],
        lifecycleObjects: ['Sandbox', 'SandboxParticipant'],
        effects: () => [
          {
            object: 'Sandbox',
            subjectKey: { sandboxRuntimeId: sbx2 },
            endsIn: ['Stopped'],
            expectedVersion: 3,
          },
          {
            object: 'SandboxParticipant',
            subjectKey: partKey,
            endsIn: ['Disposed'],
            expectedVersion: 2,
          },
        ],
        validateInput: (p: unknown) =>
          p as {
            readonly j2CarriedGeneration: number;
            readonly s13CarriedGeneration: number;
          },
        bindSubject: () => 'nanohost',
        authorize: (): StorageAuthorityDecision<true> => ({ allowed: true, grant: true }),
        validateOutput: (v: unknown) => v as string,
        answer: { requested: () => sbx2, key: (r: string) => r, project: () => sbx2 },
        receipt: { mode: 'none' },
        handler: (
          ctx,
          p: { readonly j2CarriedGeneration: number; readonly s13CarriedGeneration: number }
        ): void => {
          runLifecycleTransition(ctx.tx, {
            object: 'SandboxParticipant',
            ownerModule: 'Execution',
            edgeId: 'J2',
            subjectKey: partKey,
            expectedVersion: 2,
            originalKey: `cg-j2-rep:${p.j2CarriedGeneration}:${p.s13CarriedGeneration}`,
            evidence: {
              kind: 'participant-dispose',
              sandboxIncarnation: sbx2,
              participantId: 'part_idle_claimed',
              workspaceCleanupVerified: true,
              proof: {
                kind: 'whole-cover',
                physicalEpoch: epoch2,
                receiptStoreId: storeA,
                highestCarriedGeneration: p.j2CarriedGeneration,
              },
            },
            committedAt: '2026-12-22T06:00:19.000Z',
            decide: () => ({
              authorized: true,
              patch: { turnOccupied: false, harnessSequence: 3 },
            }),
          });
          runLifecycleTransition(ctx.tx, {
            object: 'Sandbox',
            ownerModule: 'Execution',
            edgeId: 'S13',
            subjectKey: { sandboxRuntimeId: sbx2 },
            expectedVersion: 3,
            originalKey: `cg-s13-rep:${p.j2CarriedGeneration}:${p.s13CarriedGeneration}`,
            evidence: {
              kind: 'sandbox-lost-stopped',
              sandboxRuntimeId: sbx2,
              workspaceCleanupVerified: true,
              proof: {
                kind: 'qualified-replacement',
                successorPhysicalEpoch: epoch2,
                receiptStoreId: storeA,
                highestCarriedGeneration: p.s13CarriedGeneration,
              },
            },
            committedAt: '2026-12-22T06:00:19.000Z',
            decide: () => ({ authorized: true, patch: { updatedAt: '2026-12-22T06:00:19.000Z' } }),
          });
        },
      },
    });
    const dbS13 = new Database(nhPath);
    try {
      const reg = createStorageOperationRegistry([s13Ops]);
      // Closure watermark for epoch1 is 1; J2 refuses highestCarriedGeneration=2.
      expect(() =>
        executeRegisteredStorageWrite(
          reg,
          dbS13,
          'nanohost',
          'nanohost',
          undefined,
          'test.cg.s13-replace',
          { j2CarriedGeneration: 2, s13CarriedGeneration: 2 }
        )
      ).toThrow(LifecycleGateError);
      // With valid J2 (generation 1), S13 MUST independently refuse highestCarriedGeneration=2!
      expect(() =>
        executeRegisteredStorageWrite(
          reg,
          dbS13,
          'nanohost',
          'nanohost',
          undefined,
          'test.cg.s13-replace',
          { j2CarriedGeneration: 1, s13CarriedGeneration: 2 }
        )
      ).toThrow(LifecycleGateError);
      // highestCarriedGeneration=1 <= closure watermark 1 < observing gen 2 SUCCEEDS for both J2 and S13!
      expect(
        executeRegisteredStorageWrite(
          reg,
          dbS13,
          'nanohost',
          'nanohost',
          undefined,
          'test.cg.s13-replace',
          { j2CarriedGeneration: 1, s13CarriedGeneration: 1 }
        ).value
      ).toBe(sbx2);
    } finally {
      dbS13.close();
    }

    // 7. Production fence (H3) atomically quarantines pinned idle Volume (V4) and deleting Volume (V8) with Host=Fenced!
    await mutateWorkerStorageBindingOffMain(dataRoot, {
      kind: 'create',
      storageRef: 'vol_idle_pin_a',
      deploymentId: 'dep_cg',
      runtimeTargetId: 'nh_cg',
      workspaceId,
      layout,
      hostStoreId: storeA,
      now: '2026-12-22T06:00:20.000Z',
    });
    await fenceHost(dataRoot, 'nh_cg');
    // [C-V4]
    expect((await readWorkerStorageBindingOffMain(dataRoot, 'vol_idle_pin_a'))?.state).toBe(
      'unknown'
    );
    expect((await readWorkerStorageBindingOffMain(dataRoot, 'vol_pinned_b'))?.state).toBe(
      'unknown'
    );

    // 8. Off-Main Host/Volume check (gaps-host-guard-1222.md): zero Main SQLite prepares.
    const origPrepare = Database.prototype.prepare;
    let mainPrepares = 0;
    Database.prototype.prepare = function (
      this: Database.Database,
      ...args: Parameters<typeof origPrepare>
    ) {
      mainPrepares += 1;
      return origPrepare.apply(this, args);
    } as typeof origPrepare;
    try {
      await readWorkerStorageBindingOffMain(dataRoot, 'vol_pin_a');
      expect(mainPrepares).toBe(0);
    } finally {
      Database.prototype.prepare = origPrepare;
    }
  });

  it('lists active and closing resident Workers for the current Workspace generation off-Main and refuses ambiguous inventory', async () => {
    const fixture = createStorageFixture([allocateEntityId('usr')]);
    const { dataRoot, workspaceId } = fixture;
    try {
      // Close Main test handles so the storage worker owns Core and NanoHost cleanly.
      fixture.core.close();
      fixture.workspace.close();

      // 1. Unconfigured NanoHost (absent DB, not held): returns empty list.
      expect(await listWorkspaceResidentWorkersOffMain(dataRoot, workspaceId)).toEqual([]);

      // 2. Initialize NanoHost database and insert claimed, closing, disposed, and stale-generation participants.
      const nhPath = serverStoragePath(dataRoot, 'nanohost');
      mkdirSync(dirname(nhPath), { recursive: true });
      const nh = new Database(nhPath);
      try {
        applyServerOwnerJournal(nh, 'nanohost', () => new Database(':memory:'));
        const now = '2026-12-22T07:00:00.000Z';
        const sbxId = allocateEntityId('sbxi');
        const epoch = allocateEntityId('hepoch');
        const targetId = 'nh_res_1';
        nh.prepare(
          `INSERT INTO nanohost_runtime_targets (
          target_id, identity_id, deployment_id, connection_generation,
          predecessor_fenced, ready, fresh_empty, physical_epoch, observed_at,
          slot_count, receipt_store_id, lifecycle_state, reattach_pending
        ) VALUES (?, ?, ?, 1, 1, 1, 1, ?, ?, 2, ?, 'Online', 0)`
        ).run(targetId, targetId, 'dep_res', epoch, now, 'a'.repeat(64));
        const sbxLogicalId = allocateEntityId('sbx');
        nh.prepare(
          `INSERT INTO sandbox_runtime_records (
            sandbox_runtime_id, runtime_target_id, origin_physical_epoch,
            sandbox_binding_ref, sandbox_integration_binding_ref, sandbox_compatibility_key,
            image_digest, environment_class, max_open_sessions, max_harnesses, max_active_turns,
            lifecycle_state, health_state, drain_state, cleanup_state, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, 'compat_1', ?, 'default', 2, 2, 1, 'open', 'ready', 'accepting', 'clean', ?, ?)`
        ).run(
          sbxId,
          targetId,
          epoch,
          `sbx-bind:${sbxId}`,
          `int-bind:${sbxId}`,
          `sha256:${'d'.repeat(64)}`,
          now,
          now
        );

        const insertParticipant = (row: {
          readonly participantId: string;
          readonly launchId: string;
          readonly agentId: string;
          readonly threadId: string;
          readonly turnId: string;
          readonly runId: string;
          readonly dbGeneration: number;
          readonly state: 'claimed' | 'closing' | 'disposed';
          readonly occupied: 0 | 1;
          readonly committedAt: string;
          readonly packageSnapshotId?: string;
        }) => {
          nh.prepare(
            `INSERT INTO lifecycle_original_commits (
              original_key, owner_module, object_name, edge_id, committed_state,
              intent_json, receipt_digest, committed_at
            ) VALUES (?, 'Execution', 'SandboxParticipant', 'J0', 'Claimed', ?, ?, ?)`
          ).run(
            `sp-join:${sbxId}:${row.participantId}`,
            JSON.stringify({ launchId: row.launchId }),
            'c'.repeat(64),
            row.committedAt
          );
          nh.prepare(
            `INSERT INTO sandbox_participants (
              workspace_id, db_generation, sandbox_id, sandbox_incarnation, participant_id,
              agent_id, thread_id, turn_id, run_occurrence_id, turn_occupied,
              principal_id, role, sharing_group, exposure_digest, exposure_version,
              physical_group_id, original_launch_ref, launch_spec_digest,
              original_placement_ref, attempt_id, harness_handle_id, harness_instance_id,
              harness_sequence, state, schema_version
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'usr_1', 'worker', 'grp_1', ?, '1', 'grp_1', ?, ?, ?, ?, ?, 'hinst_1', 1, ?, 1)`
          ).run(
            workspaceId,
            row.dbGeneration,
            sbxLogicalId,
            sbxId,
            row.participantId,
            row.agentId,
            row.threadId,
            row.turnId,
            row.runId,
            row.occupied,
            'f'.repeat(64),
            row.launchId,
            'e'.repeat(64),
            `worker_backend_sessions:${row.runId}`,
            row.runId,
            `hnd_${row.participantId}`,
            row.state
          );
          if (row.packageSnapshotId) {
            nh.prepare(
              `INSERT INTO worker_backend_sessions (
                attempt_id, workspace_id, thread_id, turn_id, launch_id,
                backend_kind, backend_session_id, deployment_id, package_snapshot_id,
                runtime_target_id, origin_physical_epoch, staging_directory_ref,
                workspace_handoff_state, state, created_at, updated_at
              ) VALUES (?, ?, ?, ?, ?, 'nanohost', ?, 'dep_res', ?, ?, ?, '/tmp/stage', 'none', 'launching', ?, ?)`
            ).run(
              row.runId,
              workspaceId,
              row.threadId,
              row.turnId,
              row.launchId,
              sbxId,
              row.packageSnapshotId,
              targetId,
              epoch,
              row.committedAt,
              '2026-12-22T07:05:00.000Z'
            );
          }
        };

        // Active claimed resident with backend session package snapshot.
        insertParticipant({
          participantId: 'part_claimed',
          launchId: 'lnch_claimed',
          agentId: 'agent_codex_host',
          threadId: 'thr_a',
          turnId: 'trn_a',
          runId: 'att_a',
          dbGeneration: 1,
          state: 'claimed',
          occupied: 1,
          committedAt: '2026-12-22T07:01:00.000Z',
          packageSnapshotId: 'pkg_a',
        });
        // Closing resident without backend session (falls back to join commit timestamp).
        insertParticipant({
          participantId: 'part_closing',
          launchId: 'lnch_closing',
          agentId: 'agent_codex_host',
          threadId: 'thr_b',
          turnId: 'trn_b',
          runId: 'att_b',
          dbGeneration: 1,
          state: 'closing',
          occupied: 0,
          committedAt: '2026-12-22T07:02:00.000Z',
        });
        // Disposed resident: excluded.
        insertParticipant({
          participantId: 'part_disposed',
          launchId: 'lnch_disposed',
          agentId: 'agent_codex_host',
          threadId: 'thr_c',
          turnId: 'trn_c',
          runId: 'att_c',
          dbGeneration: 1,
          state: 'disposed',
          occupied: 0,
          committedAt: '2026-12-22T07:03:00.000Z',
        });
        // Different Workspace generation: excluded.
        insertParticipant({
          participantId: 'part_old_gen',
          launchId: 'lnch_old_gen',
          agentId: 'agent_codex_host',
          threadId: 'thr_d',
          turnId: 'trn_d',
          runId: 'att_d',
          dbGeneration: 2,
          state: 'claimed',
          occupied: 1,
          committedAt: '2026-12-22T07:04:00.000Z',
        });
      } finally {
        nh.close();
      }

      // Re-open worker so it sees the newly created nanohost.sqlite as present.
      await shutdownAllCoreStorageClients();

      const residents = await listWorkspaceResidentWorkersOffMain(dataRoot, workspaceId);
      expect(residents).toEqual([
        {
          id: 'lnch_claimed',
          agentId: 'agent_codex_host',
          threadId: 'thr_a',
          turnId: 'trn_a',
          runId: 'att_a',
          state: 'claimed',
          occupied: 1,
          updatedAt: '2026-12-22T07:05:00.000Z',
          environmentPackageSnapshotId: 'pkg_a',
        },
        {
          id: 'lnch_closing',
          agentId: 'agent_codex_host',
          threadId: 'thr_b',
          turnId: 'trn_b',
          runId: 'att_b',
          state: 'closing',
          occupied: 0,
          updatedAt: '2026-12-22T07:02:00.000Z',
          environmentPackageSnapshotId: null,
        },
      ]);

      // A lost store is not the same as one that never existed, also before the next boot holds it.
      await shutdownAllCoreStorageClients();
      const lost = `${nhPath}.lost`;
      const known = new Database(coreDbPath(dataRoot));
      recordNanoHostDatabase(known);
      known.close();
      renameSync(nhPath, lost);
      const unavailable = { code: 'operation_storage_unavailable', status: 503 };
      await expect(
        listWorkspaceResidentWorkersOffMain(dataRoot, workspaceId)
      ).rejects.toMatchObject(unavailable);
      await expect(listOpenExecutionSandboxesOffMain(dataRoot)).rejects.toMatchObject(unavailable);
      renameSync(lost, nhPath);

      // The list follows the selection of Core.
      const select = async (generation: number) => {
        await shutdownAllCoreStorageClients();
        const core = new Database(coreDbPath(dataRoot));
        core
          .prepare('UPDATE workspace_registry SET active_db_generation = ? WHERE workspace_id = ?')
          .run(generation, workspaceId);
        core.close();
      };
      await select(2);
      expect(await listWorkspaceResidentWorkersOffMain(dataRoot, workspaceId)).toMatchObject([
        { id: 'lnch_old_gen' },
      ]);
      await select(1);

      // 3. Duplicate active resident on the same threadId refuses as recovery_required (409).
      await shutdownAllCoreStorageClients();
      const nhDup = new Database(nhPath);
      try {
        const sbxRow = nhDup
          .prepare('SELECT sandbox_runtime_id AS id FROM sandbox_runtime_records LIMIT 1')
          .get() as { id: string };
        nhDup
          .prepare(
            `INSERT INTO lifecycle_original_commits (
              original_key, owner_module, object_name, edge_id, committed_state,
              intent_json, receipt_digest, committed_at
            ) VALUES (?, 'Execution', 'SandboxParticipant', 'J0', 'Claimed', ?, ?, '2026-12-22T07:06:00.000Z')`
          )
          .run(
            `sp-join:${sbxRow.id}:part_dup`,
            JSON.stringify({ launchId: 'lnch_dup' }),
            'c'.repeat(64)
          );
        nhDup
          .prepare(
            `INSERT INTO sandbox_participants (
              workspace_id, db_generation, sandbox_id, sandbox_incarnation, participant_id,
              agent_id, thread_id, turn_id, run_occurrence_id, turn_occupied,
              principal_id, role, sharing_group, exposure_digest, exposure_version,
              physical_group_id, original_launch_ref, launch_spec_digest,
              original_placement_ref, attempt_id, harness_handle_id, harness_instance_id,
              harness_sequence, state, schema_version
            ) VALUES (?, 1, ?, ?, 'part_dup', 'agent_codex_host', 'thr_a', 'trn_a2', 'att_a2', 1, 'usr_1', 'worker', 'grp_1', ?, '1', 'grp_1', 'lnch_dup', ?, 'worker_backend_sessions:att_a2', 'att_a2', 'hnd_dup', 'hinst_1', 1, 'claimed', 1)`
          )
          .run(workspaceId, allocateEntityId('sbx'), sbxRow.id, 'f'.repeat(64), 'e'.repeat(64));
      } finally {
        nhDup.close();
      }

      await expect(
        listWorkspaceResidentWorkersOffMain(dataRoot, workspaceId)
      ).rejects.toMatchObject({
        code: 'recovery_required',
        status: 409,
      });
    } finally {
      await fixture.close();
    }
  });

  it('lists recoverable checkpoints with Thread visibility filtering and enforces recovery.checkpoint-retry rules (409 on unknown outcome, reconnect-pending, stale; exact replay across expired receipt)', async () => {
    const memberId = allocateEntityId('usr');
    const peerId = allocateEntityId('usr');
    const outsiderId = allocateEntityId('usr');
    const fixture = createStorageFixture([memberId, peerId]);
    roots.push(fixture.dataRoot);
    try {
      seedFixtureUsers(fixture, [memberId, peerId, outsiderId]);
      const historyScope = workspaceHistory(fixture.dataRoot, fixture.workspaceId, CORE_CALLER);
      const scope = { dataRoot: fixture.dataRoot, workspaceId: fixture.workspaceId };
      const sharedThreadId = allocateEntityId('th');
      const privateThreadId = allocateEntityId('th');
      const crashedThreadId = allocateEntityId('th');
      const interruptedTurnId = allocateEntityId('tu');
      const privateTurnId = allocateEntityId('tu');
      const crashedTurnId = allocateEntityId('tu');
      const launchInterrupted = allocateEntityId('launch');
      const launchPrivate = allocateEntityId('launch');
      const launchCrashed = allocateEntityId('launch');

      await createThread(historyScope, {
        id: sharedThreadId,
        owner: { kind: 'workspace', workspaceId: fixture.workspaceId },
        name: 'Shared recovery thread',
        preview: 'Shared recovery thread',
        visibility: 'workspace',
        entryPath: 'conversation',
        createdAt: '2026-12-22T08:00:00.000Z',
        updatedAt: '2026-12-22T08:00:00.000Z',
        status: 'active',
      } as never);
      await createThread(historyScope, {
        id: privateThreadId,
        owner: { kind: 'workspace', workspaceId: fixture.workspaceId },
        name: 'Private recovery thread',
        preview: 'Private recovery thread',
        visibility: 'private',
        privateOwnerUserId: memberId,
        entryPath: 'conversation',
        createdAt: '2026-12-22T08:00:00.000Z',
        updatedAt: '2026-12-22T08:00:00.000Z',
        status: 'active',
      } as never);
      await createThread(historyScope, {
        id: crashedThreadId,
        owner: { kind: 'workspace', workspaceId: fixture.workspaceId },
        name: 'Crashed recovery thread',
        preview: 'Crashed recovery thread',
        visibility: 'workspace',
        entryPath: 'conversation',
        createdAt: '2026-12-22T08:00:00.000Z',
        updatedAt: '2026-12-22T08:00:00.000Z',
        status: 'active',
      } as never);

      const nhPath = serverStoragePath(fixture.dataRoot, 'nanohost');
      mkdirSync(dirname(nhPath), { recursive: true });
      const nh = new Database(nhPath);
      applyServerOwnerJournal(nh, 'nanohost', () => new Database(':memory:'));
      const nhTargetId = 'nh_rec_1';
      const nhEpoch = allocateEntityId('hepoch');
      nh.prepare(
        `INSERT INTO nanohost_runtime_targets (
          target_id, identity_id, deployment_id, connection_generation,
          predecessor_fenced, ready, fresh_empty, physical_epoch, observed_at,
          slot_count, receipt_store_id, lifecycle_state, reattach_pending
        ) VALUES (?, ?, 'dep_rec', 1, 1, 1, 1, ?, '2026-12-22T08:00:00.000Z', 2, ?, 'Online', 0)`
      ).run(nhTargetId, nhTargetId, nhEpoch, 'a'.repeat(64));

      const seedRunningTurnWithAttempt = async (
        tid: string,
        turnId: string,
        launchId: string,
        qId: string,
        attId: string
      ) => {
        const sbxId = allocateEntityId('sbxi');
        const pkgId = `aep_${attId}`;
        const bindRef = `sbind_${sbxId}`;
        await createTurn(historyScope, {
          turn: {
            id: turnId,
            owner: { kind: 'workspace', workspaceId: fixture.workspaceId },
            threadId: tid,
            triggerActor: { kind: 'user', id: memberId },
            error: null,
            agentId: 'agent-default',
            agentProfileId: null,
            configVersion: null,
            startedAt: null,
            completedAt: null,
            durationMs: null,
          },
          preview: `Turn ${turnId}`,
          start: true,
          captureCoverage: { scope: 'server', value: 'off' },
        });
        fixture.core
          .prepare(
            `INSERT INTO scheduler_admission_entries (
              backend_id, input_hash, queue_entry_id, request_id, trigger_actor_json,
              workspace_roots_json, workspace_id, thread_id, turn_id, input_id, input_digest,
              requested_agent_id, enqueued_at, status, schema_version
            ) VALUES ('openshell', ?, ?, ?, ?, '[]', ?, ?, ?, ?, ?, 'agent-default', '2026-12-22T08:00:00.000Z', 'admitted', 1)`
          )
          .run(
            `${qId}${'a'.repeat(64)}`.slice(0, 64),
            qId,
            `req_${qId}`,
            JSON.stringify({ kind: 'user', id: memberId }),
            fixture.workspaceId,
            tid,
            turnId,
            `in_${qId}`,
            'b'.repeat(64)
          );
        fixture.core
          .prepare(
            `INSERT INTO scheduler_execution_attempts (
              attempt_id, queue_entry_id, workspace_id, thread_id, turn_id, launch_id, input_ref,
              binding_ref, phase, disposition, operation_id, created_at, schema_version
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', 'accepted', ?, '2026-12-22T08:00:01.000Z', 1)`
          )
          .run(
            attId,
            qId,
            fixture.workspaceId,
            tid,
            turnId,
            launchId,
            pkgId,
            bindRef,
            `op_${attId}`
          );
        nh.prepare(
          `INSERT INTO sandbox_runtime_records (
            sandbox_runtime_id, runtime_target_id, origin_physical_epoch,
            sandbox_binding_ref, sandbox_integration_binding_ref, sandbox_compatibility_key,
            image_digest, environment_class, max_open_sessions, max_harnesses, max_active_turns,
            lifecycle_state, health_state, drain_state, cleanup_state, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, 'compat_rec', ?, 'default', 2, 2, 1, 'open', 'ready', 'accepting', 'clean', '2026-12-22T08:00:01.000Z', '2026-12-22T08:00:01.000Z')`
        ).run(sbxId, nhTargetId, nhEpoch, bindRef, `sibind_${sbxId}`, `sha256:${'d'.repeat(64)}`);
        nh.prepare(
          `INSERT INTO sandbox_participants (
            workspace_id, db_generation, sandbox_id, sandbox_incarnation, participant_id,
            agent_id, thread_id, turn_id, run_occurrence_id, turn_occupied,
            principal_id, role, sharing_group, exposure_digest, exposure_version,
            physical_group_id, original_launch_ref, launch_spec_digest,
            original_placement_ref, attempt_id, harness_handle_id, harness_instance_id,
            harness_sequence, state, schema_version
          ) VALUES (?, 1, ?, ?, ?, 'agent-default', ?, ?, ?, 1, ?, 'worker', 'grp_1', ?, '1', 'grp_1', ?, ?, ?, ?, ?, 'hinst_rec', 1, 'claimed', 1)`
        ).run(
          fixture.workspaceId,
          sbxId,
          sbxId,
          `part_${attId}`,
          tid,
          turnId,
          attId,
          memberId,
          `sha256:${'e'.repeat(64)}`,
          `ref_${attId}`,
          `sha256:${'f'.repeat(64)}`,
          `worker_backend_sessions:${attId}`,
          attId,
          `hnd_${attId}`
        );
        nh.prepare(
          `INSERT INTO worker_backend_sessions (
            attempt_id, workspace_id, thread_id, turn_id, launch_id,
            backend_kind, backend_session_id, deployment_id, package_snapshot_id,
            runtime_target_id, origin_physical_epoch, sandbox_binding_ref, staging_directory_ref,
            workspace_handoff_state, state, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, 'openshell', ?, 'dep_rec', ?, ?, ?, ?, ?, 'complete', 'launching', '2026-12-22T08:00:01.000Z', '2026-12-22T08:00:01.000Z')`
        ).run(
          attId,
          fixture.workspaceId,
          tid,
          turnId,
          launchId,
          sbxId,
          pkgId,
          nhTargetId,
          nhEpoch,
          bindRef,
          `/tmp/rec/${attId}`
        );
        await beginWorkerCheckpoint(scope, {
          workspaceId: fixture.workspaceId,
          threadId: tid,
          turnId,
          requestId: `req_${qId}`,
          requestInputHash: 'c'.repeat(64),
          now: () => '2026-12-22T08:00:02.000Z',
        });
        await bindWorkerCheckpoint(scope, {
          workspaceId: fixture.workspaceId,
          threadId: tid,
          turnId,
          workerSessionId: launchId,
          now: () => '2026-12-22T08:00:03.000Z',
        });
        return { sbxId };
      };

      const markCleanBackendCloseout = (attId: string, sbxId: string) => {
        nh.prepare(`UPDATE sandbox_participants SET state = 'disposed' WHERE attempt_id = ?`).run(
          attId
        );
        nh.prepare(
          `UPDATE sandbox_runtime_records SET lifecycle_state = 'stopped' WHERE sandbox_runtime_id = ?`
        ).run(sbxId);
        nh.prepare(
          `UPDATE worker_backend_sessions
           SET state = 'cleaned', physical_cleaned_at = '2026-12-22T08:01:30.000Z'
           WHERE attempt_id = ?`
        ).run(attId);
      };

      const intSeed = await seedRunningTurnWithAttempt(
        sharedThreadId,
        interruptedTurnId,
        launchInterrupted,
        'q_rec_int',
        'att_rec_int'
      );
      const privSeed = await seedRunningTurnWithAttempt(
        privateThreadId,
        privateTurnId,
        launchPrivate,
        'q_rec_priv',
        'att_rec_priv'
      );
      const crashSeed = await seedRunningTurnWithAttempt(
        crashedThreadId,
        crashedTurnId,
        launchCrashed,
        'q_rec_crash',
        'att_rec_crash'
      );

      // End crashed Turn with unknown outcome and close its attempt with worker_outcome_unknown.
      await endTurn(historyScope, crashedTurnId, {
        outcome: 'failed',
        error: { code: 'worker_outcome_unknown', message: 'Core restarted while Worker ran.' },
        completedAt: '2026-12-22T08:01:00.000Z',
      });
      fixture.core
        .prepare(
          `UPDATE scheduler_execution_attempts
           SET phase = 'closed', terminal_cause = 'worker_outcome_unknown'
           WHERE attempt_id = 'att_rec_crash'`
        )
        .run();
      markCleanBackendCloseout('att_rec_crash', crashSeed.sbxId);

      const memberCaller = {
        kind: 'user' as const,
        userId: memberId,
        isDeploymentAdministrator: false,
        closed: EMPTY_CLOSED_THREADS,
      };
      const peerCaller = {
        kind: 'user' as const,
        userId: peerId,
        isDeploymentAdministrator: false,
        closed: EMPTY_CLOSED_THREADS,
      };
      const outsiderCaller = {
        kind: 'user' as const,
        userId: outsiderId,
        isDeploymentAdministrator: false,
      };

      // Outsider refused 403 on both list and retry.
      await expect(
        listWorkspaceWorkerRecoveryOffMain(fixture.dataRoot, fixture.workspaceId, outsiderCaller)
      ).rejects.toMatchObject({ code: 'workspace_access_denied', status: 403 });
      await expect(
        retryInterruptedWorkerCheckpointOffMain(fixture.dataRoot, {
          caller: outsiderCaller,
          workspaceId: fixture.workspaceId,
          threadId: sharedThreadId,
          turnId: interruptedTurnId,
          requestId: 'req_outsider_retry',
          timestamp: '2026-12-22T08:02:00.000Z',
        })
      ).rejects.toMatchObject({ code: 'workspace_access_denied', status: 403 });

      // While running (live/adopted attempt) and with only crashed Turn closed, list emits NOTHING.
      expect(
        await listWorkspaceWorkerRecoveryOffMain(
          fixture.dataRoot,
          fixture.workspaceId,
          memberCaller
        )
      ).toEqual([]);
      // Live/adopted open attempt refuses 409 worker_recovery_stale.
      await expect(
        retryInterruptedWorkerCheckpointOffMain(fixture.dataRoot, {
          caller: memberCaller,
          workspaceId: fixture.workspaceId,
          threadId: sharedThreadId,
          turnId: interruptedTurnId,
          requestId: 'req_int_retry_live',
          timestamp: '2026-12-22T08:02:01.000Z',
        })
      ).rejects.toMatchObject({ code: 'worker_recovery_stale', status: 409 });

      // Crashed unknown-outcome Turn ALWAYS refuses retry 409 (recovery_required).
      await expect(
        retryInterruptedWorkerCheckpointOffMain(fixture.dataRoot, {
          caller: memberCaller,
          workspaceId: fixture.workspaceId,
          threadId: crashedThreadId,
          turnId: crashedTurnId,
          requestId: 'req_crash_retry',
          timestamp: '2026-12-22T08:02:01.500Z',
        })
      ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });

      await cancelTurn(historyScope, interruptedTurnId, { outcome: 'interrupted' });
      // Closed Core attempt WITHOUT NanoHost backend closeout still refuses 409 recovery_required and omits row.
      fixture.core
        .prepare(
          `UPDATE scheduler_execution_attempts
           SET phase = 'closed', terminal_cause = 'aborted'
           WHERE attempt_id = 'att_rec_int'`
        )
        .run();
      expect(
        await listWorkspaceWorkerRecoveryOffMain(
          fixture.dataRoot,
          fixture.workspaceId,
          memberCaller
        )
      ).toEqual([]);
      await expect(
        retryInterruptedWorkerCheckpointOffMain(fixture.dataRoot, {
          caller: memberCaller,
          workspaceId: fixture.workspaceId,
          threadId: sharedThreadId,
          turnId: interruptedTurnId,
          requestId: 'req_int_retry_no_backend',
          timestamp: '2026-12-22T08:02:03.000Z',
        })
      ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });

      // Complete backend closeout for shared + private interrupted Turns (protocol stopReason 'aborted').
      await cancelTurn(historyScope, privateTurnId, { outcome: 'interrupted' });
      fixture.core
        .prepare(
          `UPDATE scheduler_execution_attempts
           SET phase = 'closed', terminal_cause = 'aborted'
           WHERE attempt_id = 'att_rec_priv'`
        )
        .run();
      markCleanBackendCloseout('att_rec_int', intSeed.sbxId);
      markCleanBackendCloseout('att_rec_priv', privSeed.sbxId);

      // Peer sees ONLY shared interrupted Turn (never private Thread or crashed Turn); member sees both.
      const peerList = await listWorkspaceWorkerRecoveryOffMain(
        fixture.dataRoot,
        fixture.workspaceId,
        peerCaller
      );
      expect(peerList.map((e) => e.checkpoint.turnId)).toEqual([interruptedTurnId]);
      expect(peerList[0]?.retryEligible).toBe(true);
      const memberListBefore = await listWorkspaceWorkerRecoveryOffMain(
        fixture.dataRoot,
        fixture.workspaceId,
        memberCaller
      );
      expect(memberListBefore.map((e) => e.checkpoint.turnId).sort()).toEqual(
        [interruptedTurnId, privateTurnId].sort()
      );

      // An earlier closed not_accepted backend-busy refusal with NULL operation_id MUST NOT
      // disqualify recovery eligibility across checkpoint or backend closeout owners (review2-n2-a29b30f79 B1).
      fixture.core
        .prepare(
          `INSERT INTO scheduler_execution_attempts (
             attempt_id, queue_entry_id, workspace_id, thread_id, turn_id,
             launch_id, input_ref, binding_ref, operation_id,
             phase, disposition, terminal_cause, created_at, schema_version
           ) VALUES (
             'att_rec_int_busy_0', 'q_rec_int', ?, ?, ?,
             NULL, NULL, NULL, NULL,
             'closed', 'not_accepted', 'backend-busy',
             '2026-12-22T07:59:00.000Z', 1
           )`
        )
        .run(fixture.workspaceId, sharedThreadId, interruptedTurnId);
      expect(
        (
          await listWorkspaceWorkerRecoveryOffMain(
            fixture.dataRoot,
            fixture.workspaceId,
            peerCaller
          )
        ).map((e) => e.checkpoint.turnId)
      ).toEqual([interruptedTurnId]);
      // Conversely, a busy refusal carrying a non-null operation_id MUST fail closed (not excluded).
      fixture.core
        .prepare(
          `UPDATE scheduler_execution_attempts
           SET operation_id = 'op_busy_sent'
           WHERE attempt_id = 'att_rec_int_busy_0'`
        )
        .run();
      expect(
        (
          await listWorkspaceWorkerRecoveryOffMain(
            fixture.dataRoot,
            fixture.workspaceId,
            peerCaller
          )
        ).map((e) => e.checkpoint.turnId)
      ).toEqual([]);
      fixture.core
        .prepare(
          `UPDATE scheduler_execution_attempts
           SET operation_id = NULL
           WHERE attempt_id = 'att_rec_int_busy_0'`
        )
        .run();

      const retryReq = 'req_int_retry_ok';
      const released = await retryInterruptedWorkerCheckpointOffMain(fixture.dataRoot, {
        caller: memberCaller,
        workspaceId: fixture.workspaceId,
        threadId: sharedThreadId,
        turnId: interruptedTurnId,
        requestId: retryReq,
        timestamp: '2026-12-22T08:02:10.000Z',
      });
      expect(released).toEqual({ outcome: 'released_for_retry', turnId: interruptedTurnId });
      // Once released, list no longer projects that Turn.
      expect(
        (
          await listWorkspaceWorkerRecoveryOffMain(
            fixture.dataRoot,
            fixture.workspaceId,
            peerCaller
          )
        ).map((e) => e.checkpoint.turnId)
      ).toEqual([]);
      // Exact replay by same person answers identically WITHOUT reading NanoHost closeout (review2-n2-a29b30f79 B2).
      // Temporarily moving the live nanohost DB aside makes any NanoHost closeout read fail with 503 recovery_required.
      const hiddenNhPath = `${nhPath}.hidden`;
      nh.close();
      renameSync(nhPath, hiddenNhPath);
      try {
        expect(
          await retryInterruptedWorkerCheckpointOffMain(fixture.dataRoot, {
            caller: memberCaller,
            workspaceId: fixture.workspaceId,
            threadId: sharedThreadId,
            turnId: interruptedTurnId,
            requestId: retryReq,
            timestamp: '2026-12-22T08:02:11.000Z',
          })
        ).toEqual(released);
      } finally {
        renameSync(hiddenNhPath, nhPath);
      }
      // Different eligible person using the SAME requestId BEFORE receipt expiry MUST refuse 409 stale (B1).
      await expect(
        retryInterruptedWorkerCheckpointOffMain(fixture.dataRoot, {
          caller: peerCaller,
          workspaceId: fixture.workspaceId,
          threadId: sharedThreadId,
          turnId: interruptedTurnId,
          requestId: retryReq,
          timestamp: '2026-12-22T08:02:11.500Z',
        })
      ).rejects.toMatchObject({ code: 'worker_recovery_stale', status: 409 });
      // Fresh requestId by same person refuses stale 409.
      await expect(
        retryInterruptedWorkerCheckpointOffMain(fixture.dataRoot, {
          caller: memberCaller,
          workspaceId: fixture.workspaceId,
          threadId: sharedThreadId,
          turnId: interruptedTurnId,
          requestId: 'req_int_retry_second',
          timestamp: '2026-12-22T08:02:12.000Z',
        })
      ).rejects.toMatchObject({ code: 'worker_recovery_stale', status: 409 });

      // Expired receipt still replays for original deciding person, and refuses different person (B1).
      fixture.workspace
        .prepare(
          `UPDATE idempotency_requests
           SET created_at = '2020-01-01T00:00:00.000Z', expires_at = '2020-01-08T00:00:00.000Z'
           WHERE request_id = ?`
        )
        .run(retryReq);
      expect(
        await retryInterruptedWorkerCheckpointOffMain(fixture.dataRoot, {
          caller: memberCaller,
          workspaceId: fixture.workspaceId,
          threadId: sharedThreadId,
          turnId: interruptedTurnId,
          requestId: retryReq,
          timestamp: '2026-12-22T08:03:00.000Z',
        })
      ).toEqual(released);
      await expect(
        retryInterruptedWorkerCheckpointOffMain(fixture.dataRoot, {
          caller: peerCaller,
          workspaceId: fixture.workspaceId,
          threadId: sharedThreadId,
          turnId: interruptedTurnId,
          requestId: retryReq,
          timestamp: '2026-12-22T08:03:01.000Z',
        })
      ).rejects.toMatchObject({ code: 'worker_recovery_stale', status: 409 });

      // Disabled user is refused 403 even on replay.
      fixture.core.prepare(`UPDATE users SET status = 'disabled' WHERE id = ?`).run(memberId);
      await expect(
        retryInterruptedWorkerCheckpointOffMain(fixture.dataRoot, {
          caller: memberCaller,
          workspaceId: fixture.workspaceId,
          threadId: sharedThreadId,
          turnId: interruptedTurnId,
          requestId: retryReq,
          timestamp: '2026-12-22T08:03:05.000Z',
        })
      ).rejects.toMatchObject({ code: 'workspace_access_denied', status: 403 });
    } finally {
      await fixture.close();
    }
  });

  it('projects Execution attention rows cleanly (admissions, closing attempts, checkpoints with retry only when eligible) and refuses unauthorized automation.event-admit calls', async () => {
    const memberId = allocateEntityId('usr');
    const fixture = createStorageFixture([memberId]);
    roots.push(fixture.dataRoot);
    try {
      seedFixtureUsers(fixture);
      const historyScope = workspaceHistory(fixture.dataRoot, fixture.workspaceId, CORE_CALLER);
      const scope = { dataRoot: fixture.dataRoot, workspaceId: fixture.workspaceId };
      const threadId = allocateEntityId('th');
      const turnId = allocateEntityId('tu');
      const attemptId = allocateEntityId('attempt');
      const launchId = allocateEntityId('launch');
      await createThread(historyScope, {
        id: threadId,
        owner: { kind: 'workspace', workspaceId: fixture.workspaceId },
        name: 'Attention thread',
        preview: 'Attention thread',
        visibility: 'workspace',
        entryPath: 'conversation',
        createdAt: '2026-12-22T09:00:00.000Z',
        updatedAt: '2026-12-22T09:00:00.000Z',
        status: 'active',
      } as never);
      await createTurn(historyScope, {
        turn: {
          id: turnId,
          owner: { kind: 'workspace', workspaceId: fixture.workspaceId },
          threadId,
          triggerActor: { kind: 'user', id: memberId },
          error: null,
          agentId: 'agent-default',
          agentProfileId: null,
          configVersion: null,
          startedAt: null,
          completedAt: null,
          durationMs: null,
        },
        preview: 'Attention turn',
        start: true,
        captureCoverage: { scope: 'server', value: 'off' },
      });
      fixture.core
        .prepare(
          `INSERT INTO scheduler_admission_entries (
            backend_id, input_hash, queue_entry_id, request_id, trigger_actor_json,
            workspace_roots_json, workspace_id, thread_id, turn_id, input_id, input_digest,
            requested_agent_id, enqueued_at, status, denial_reason, schema_version
          ) VALUES ('openshell', ?, 'q_att_1', 'req_att_1', ?, '[]', ?, ?, ?, 'in_att_1', ?, 'agent-default', '2026-12-22T09:00:00.000Z', 'denied', 'queue-full', 1)`
        )
        .run(
          'a'.repeat(64),
          JSON.stringify({ kind: 'user', id: memberId }),
          fixture.workspaceId,
          threadId,
          turnId,
          'b'.repeat(64)
        );
      const nhPath = serverStoragePath(fixture.dataRoot, 'nanohost');
      mkdirSync(dirname(nhPath), { recursive: true });
      const nh = new Database(nhPath);
      applyServerOwnerJournal(nh, 'nanohost', () => new Database(':memory:'));
      const nhTargetId = 'nh_att_1';
      const nhEpoch = allocateEntityId('hepoch');
      const sbxId = allocateEntityId('sbxi');
      const bindRef = `sbind_${sbxId}`;
      const pkgId = `aep_${attemptId}`;
      nh.prepare(
        `INSERT INTO nanohost_runtime_targets (
          target_id, identity_id, deployment_id, connection_generation,
          predecessor_fenced, ready, fresh_empty, physical_epoch, observed_at,
          slot_count, receipt_store_id, lifecycle_state, reattach_pending
        ) VALUES (?, ?, 'dep_att', 1, 1, 1, 1, ?, '2026-12-22T09:00:00.000Z', 2, ?, 'Online', 0)`
      ).run(nhTargetId, nhTargetId, nhEpoch, 'a'.repeat(64));
      nh.prepare(
        `INSERT INTO sandbox_runtime_records (
          sandbox_runtime_id, runtime_target_id, origin_physical_epoch,
          sandbox_binding_ref, sandbox_integration_binding_ref, sandbox_compatibility_key,
          image_digest, environment_class, max_open_sessions, max_harnesses, max_active_turns,
          lifecycle_state, health_state, drain_state, cleanup_state, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 'compat_att', ?, 'default', 2, 2, 1, 'open', 'ready', 'accepting', 'clean', '2026-12-22T09:00:01.000Z', '2026-12-22T09:00:01.000Z')`
      ).run(sbxId, nhTargetId, nhEpoch, bindRef, `sibind_${sbxId}`, `sha256:${'d'.repeat(64)}`);
      nh.prepare(
        `INSERT INTO sandbox_participants (
          workspace_id, db_generation, sandbox_id, sandbox_incarnation, participant_id,
          agent_id, thread_id, turn_id, run_occurrence_id, turn_occupied,
          principal_id, role, sharing_group, exposure_digest, exposure_version,
          physical_group_id, original_launch_ref, launch_spec_digest,
          original_placement_ref, attempt_id, harness_handle_id, harness_instance_id,
          harness_sequence, state, schema_version
        ) VALUES (?, 1, ?, ?, 'part_att_1', 'agent-default', ?, ?, ?, 1, ?, 'worker', 'grp_1', ?, '1', 'grp_1', 'ref_att_1', ?, ?, ?, 'hnd_att_1', 'hinst_att', 1, 'claimed', 1)`
      ).run(
        fixture.workspaceId,
        sbxId,
        sbxId,
        threadId,
        turnId,
        attemptId,
        memberId,
        `sha256:${'e'.repeat(64)}`,
        `sha256:${'f'.repeat(64)}`,
        `worker_backend_sessions:${attemptId}`,
        attemptId
      );
      nh.prepare(
        `INSERT INTO worker_backend_sessions (
          attempt_id, workspace_id, thread_id, turn_id, launch_id,
          backend_kind, backend_session_id, deployment_id, package_snapshot_id,
          runtime_target_id, origin_physical_epoch, sandbox_binding_ref, staging_directory_ref,
          workspace_handoff_state, state, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 'openshell', ?, 'dep_att', ?, ?, ?, ?, '/tmp/att/1', 'complete', 'cleanup-pending', '2026-12-22T09:00:01.000Z', '2026-12-22T09:00:01.000Z')`
      ).run(
        attemptId,
        fixture.workspaceId,
        threadId,
        turnId,
        launchId,
        sbxId,
        pkgId,
        nhTargetId,
        nhEpoch,
        bindRef
      );

      fixture.core
        .prepare(
          `INSERT INTO scheduler_execution_attempts (
            attempt_id, queue_entry_id, workspace_id, thread_id, turn_id, launch_id, input_ref,
            binding_ref, phase, disposition, operation_id, created_at, schema_version
          ) VALUES (?, 'q_att_1', ?, ?, ?, ?, ?, ?, 'closing', 'unknown', 'op_att_1', '2026-12-22T09:00:01.000Z', 1)`
        )
        .run(attemptId, fixture.workspaceId, threadId, turnId, launchId, pkgId, bindRef);
      await beginWorkerCheckpoint(scope, {
        workspaceId: fixture.workspaceId,
        threadId,
        turnId,
        requestId: 'req_att_1',
        requestInputHash: 'c'.repeat(64),
        now: () => '2026-12-22T09:00:02.000Z',
      });
      await bindWorkerCheckpoint(scope, {
        workspaceId: fixture.workspaceId,
        threadId,
        turnId,
        workerSessionId: launchId,
        now: () => '2026-12-22T09:00:03.000Z',
      });
      await cancelTurn(historyScope, turnId, { outcome: 'interrupted' });

      const attention = createExecutionAttentionSource(fixture.dataRoot);
      const rows = await attention({
        workspaceId: fixture.workspaceId,
        context: {
          caller: {
            kind: 'user',
            userId: memberId,
            isDeploymentAdministrator: false,
            closed: EMPTY_CLOSED_THREADS,
          },
        } as never,
      });
      for (const row of rows) {
        expect(HumanAttentionRowSchema.safeParse(row).success, row.id).toBe(true);
      }
      // While attempt is still closing / backend uncleaned, checkpoint recovery row MUST NOT be emitted yet.
      expect(rows.map((row) => row.id).sort()).toEqual([
        `execution-attempt:${attemptId}`,
        'scheduler-admission:q_att_1',
      ]);

      // Once attempt AND NanoHost backend closeout complete cleanly as aborted, attempt row clears and checkpoint offers retry_from_checkpoint.
      fixture.core
        .prepare(
          `UPDATE scheduler_execution_attempts
           SET phase = 'closed', disposition = 'accepted', terminal_cause = 'aborted'
           WHERE attempt_id = ?`
        )
        .run(attemptId);
      nh.prepare(`UPDATE sandbox_participants SET state = 'disposed' WHERE attempt_id = ?`).run(
        attemptId
      );
      nh.prepare(
        `UPDATE sandbox_runtime_records SET lifecycle_state = 'stopped' WHERE sandbox_runtime_id = ?`
      ).run(sbxId);
      nh.prepare(
        `UPDATE worker_backend_sessions
         SET state = 'cleaned', physical_cleaned_at = '2026-12-22T09:01:00.000Z'
         WHERE attempt_id = ?`
      ).run(attemptId);
      nh.pragma('wal_checkpoint(TRUNCATE)');
      nh.close();
      // Also seed a Goal-owned interrupted checkpoint through owner operations whose closeout is clean: it projects as checkpoint_recovery with inspect-only actions (NO retry_from_checkpoint).
      const goalThreadId = allocateEntityId('th');
      const goalTurnId = allocateEntityId('tu');
      const goalAttemptId = allocateEntityId('attempt');
      const goalLaunchId = allocateEntityId('launch');
      const goalId = 'goal_att_1';
      const goalHostId = 'nh_att_goal';
      const goalDepId = 'dep_att_goal';
      const goalEpoch = allocateEntityId('hepoch');
      const goalStoreId = 'c'.repeat(64);
      const goalStorageRef = allocateEntityId('wst');
      const goalSbxId = allocateEntityId('sbxi');
      const goalBindRef = `sbind_${goalSbxId}`;
      const goalPkgId = `aep_${goalAttemptId}`;
      const goalImageDigest = `sha256:${'d'.repeat(64)}`;
      const goalLayout: WorkerStorageLayout = {
        family: 'openkit-base',
        version: '1',
        uid: 1000,
        gid: 1000,
        workingDirectory: '/workspace',
        platform: { os: 'linux', architecture: 'x86_64' },
        targets: [{ target: '/workspace' }],
      };
      await createThread(historyScope, {
        id: goalThreadId,
        owner: { kind: 'workspace', workspaceId: fixture.workspaceId },
        name: 'Goal attention thread',
        preview: 'Goal attention thread',
        visibility: 'workspace',
        entryPath: 'conversation',
        createdAt: '2026-12-22T09:00:00.000Z',
        updatedAt: '2026-12-22T09:00:00.000Z',
        status: 'active',
      } as never);
      await createTurn(historyScope, {
        turn: {
          id: goalTurnId,
          owner: { kind: 'workspace', workspaceId: fixture.workspaceId },
          threadId: goalThreadId,
          triggerActor: { kind: 'user', id: memberId },
          error: null,
          agentId: 'agent-default',
          agentProfileId: null,
          configVersion: null,
          startedAt: null,
          completedAt: null,
          durationMs: null,
        },
        preview: 'Goal attention turn',
        start: true,
        captureCoverage: { scope: 'server', value: 'off' },
      });
      await mutateNanoHostRuntimeTargetOffMain(fixture.dataRoot, {
        kind: 'allocate',
        targetId: goalHostId,
        identityId: goalHostId,
        deploymentId: goalDepId,
        observedAt: '2026-12-22T09:00:00.000Z',
      });
      await mutateNanoHostRuntimeTargetOffMain(fixture.dataRoot, {
        kind: 'ready',
        targetId: goalHostId,
        identityId: goalHostId,
        deploymentId: goalDepId,
        connectionGeneration: 1,
        predecessorFenced: true,
        ready: true,
        freshEmpty: true,
        physicalEpoch: goalEpoch,
        receiptStoreId: goalStoreId,
        hostSequence: 1,
        slotCount: 1,
        observedAt: '2026-12-22T09:00:01.000Z',
      });
      const goalClaim = await claimWorkerTurnOffMain(fixture.dataRoot, {
        queueEntryId: 'q_att_goal',
        backendId: 'openshell',
        requestId: 'req_att_goal',
        workspaceId: fixture.workspaceId,
        threadId: goalThreadId,
        turnId: goalTurnId,
        inputId: 'in_att_goal',
        inputDigest: 'b'.repeat(64),
        triggerActor: { kind: 'user', id: memberId },
        requestedAgentId: 'agent-default',
        workspaceRoots: [],
        attemptId: goalAttemptId,
        launchId: goalLaunchId,
        packageSnapshotId: goalPkgId,
        othersWaiting: 0,
      });
      expect(goalClaim.status).toBe('claimed');
      const goalContributor = prepareWorkerStorageContributor(
        { storageRef: goalStorageRef, workspaceId: fixture.workspaceId, contributors: [] },
        {
          workspaceId: fixture.workspaceId,
          threadId: goalThreadId,
          responsibleUserId: memberId,
          layout: goalLayout,
          purpose: 'work',
        },
        '2026-12-22T09:00:01.000Z',
        1
      );
      const goalReserved = await mutateWorkerStorageBindingOffMain(fixture.dataRoot, {
        kind: 'create-and-reserve',
        storageRef: goalStorageRef,
        expectedRevision: 1,
        deploymentId: goalDepId,
        runtimeTargetId: goalHostId,
        workspaceId: fixture.workspaceId,
        layout: goalLayout,
        responsibleUserId: memberId,
        threadId: goalThreadId,
        purpose: 'work',
        launchId: goalLaunchId,
        sandboxBindingRef: goalBindRef,
        authorizedContributorRefs: [goalContributor.contributorRef],
        hostStoreId: goalStoreId,
        sandboxAllocation: {
          sandboxRuntimeId: goalSbxId,
          sandboxBindingRef: goalBindRef,
          sandboxIntegrationBindingRef: `sibind_${goalSbxId}`,
          sandboxCompatibilityKey: `compat-v2:${'9'.repeat(64)}`,
          originPhysicalEpoch: goalEpoch,
          imageDigest: goalImageDigest,
          createRequestId: `creq_${goalSbxId}`,
          allocDeadlineAt: '2099-01-01T00:05:00.000Z',
          maxActiveTurns: 1,
        },
        now: '2026-12-22T09:00:01.000Z',
      });
      await mutateWorkerStorageBindingOffMain(fixture.dataRoot, {
        kind: 'activate',
        storageRef: goalStorageRef,
        expectedRevision: goalReserved.revision,
        attachmentGeneration: goalReserved.attachmentGeneration,
        sandboxBindingRef: goalBindRef,
        targets: goalReserved.targets.map((target) => ({ ...target, initialized: true })),
        createOriginPhysicalEpoch: goalEpoch,
      });
      await mutateExecutionSandboxLifecycleOffMain(fixture.dataRoot, {
        kind: 'sandbox-ready',
        sandboxRuntimeId: goalSbxId,
        physicalEpoch: goalEpoch,
        receiptStoreId: goalStoreId,
        createRequestId: `creq_${goalSbxId}`,
      });
      await mutateExecutionSandboxLifecycleOffMain(fixture.dataRoot, {
        kind: 'join-participant',
        sandboxRuntimeId: goalSbxId,
        sandboxBindingRef: goalBindRef,
        workspaceId: fixture.workspaceId,
        threadId: goalThreadId,
        turnId: goalTurnId,
        attemptId: goalAttemptId,
        launchId: goalLaunchId,
        agentId: 'agent-default',
        principalId: memberId,
        adapterId: 'codex',
        adapterVersion: '0.180.0',
        runtimeFamily: 'codex',
        imageDigest: goalImageDigest,
        storageRef: goalStorageRef,
        attachmentGeneration: goalReserved.attachmentGeneration,
        workSlotRef: goalContributor.workSlotRef,
        harnessInstanceId: 'hinst_att_goal',
        harnessHandleId: 'hnd_att_goal',
        participantId: 'part_att_goal',
      });
      await mutateWorkerBackendSessionOffMain(fixture.dataRoot, {
        kind: 'materializing',
        attemptId: goalAttemptId,
        identity: {
          launchId: goalLaunchId,
          backendKind: 'openshell',
          backendSessionId: goalSbxId,
          deploymentId: goalDepId,
          packageSnapshotId: goalPkgId,
          runtimeTargetId: goalHostId,
          stagingDirectoryRef: '/tmp/att/goal',
          transientProviderInstanceId: null,
        },
        backendVersion: '1.0.0',
        backendLineage: { kind: 'reference', imageRef: 'ghcr.io/openkit/worker:v2' },
        lineage: { workspaceId: fixture.workspaceId, threadId: goalThreadId, turnId: goalTurnId },
        sandboxBindingRef: goalBindRef,
        observedAt: '2026-12-22T09:00:01.000Z',
      });
      await mutateWorkerBackendSessionOffMain(fixture.dataRoot, {
        kind: 'handoff',
        attemptId: goalAttemptId,
      });
      await mutateWorkerBackendSessionOffMain(fixture.dataRoot, {
        kind: 'transition',
        attemptId: goalAttemptId,
        fromState: 'materializing',
        toState: 'cleanup-pending',
      });
      await mutateWorkerBackendSessionOffMain(fixture.dataRoot, {
        kind: 'transition',
        attemptId: goalAttemptId,
        fromState: 'cleanup-pending',
        toState: 'physical-cleaned',
        observedAt: '2026-12-22T09:01:00.000Z',
      });
      await mutateWorkerBackendSessionOffMain(fixture.dataRoot, {
        kind: 'retire-orphan',
        attemptId: goalAttemptId,
        observedAt: '2026-12-22T09:01:00.000Z',
      });
      await updateWorkerAttemptOffMain(fixture.dataRoot, {
        kind: 'accept',
        attemptId: goalAttemptId,
        bindingRef: goalBindRef,
        operationId: 'op_att_goal',
        deadline: '2026-12-22T09:30:00.000Z',
      });
      await beginWorkerCheckpoint(scope, {
        workspaceId: fixture.workspaceId,
        threadId: goalThreadId,
        turnId: goalTurnId,
        goalId,
        requestId: 'req_att_goal',
        requestInputHash: 'c'.repeat(64),
        now: () => '2026-12-22T09:00:02.000Z',
      });
      await bindWorkerCheckpoint(scope, {
        workspaceId: fixture.workspaceId,
        threadId: goalThreadId,
        turnId: goalTurnId,
        workerSessionId: goalLaunchId,
        now: () => '2026-12-22T09:00:03.000Z',
      });
      await cancelTurn(historyScope, goalTurnId, { outcome: 'interrupted' });
      const goalColId = allocateEntityId('col');
      controlStoreFor(fixture.workspace).write((tx) => {
        recordUnavailableWorkerFiles(
          tx,
          {
            workspaceId: fixture.workspaceId,
            storageRef: goalStorageRef,
            scopeDigest: goalReserved.scopeDigest,
            attachmentGeneration: goalReserved.attachmentGeneration,
            sandboxId: goalSbxId,
            workSlot: goalContributor.workSlotRef,
            collectionId: goalColId,
            threadId: goalThreadId,
            turnId: goalTurnId,
            launchId: goalLaunchId,
            packageSnapshotId: goalPkgId,
          },
          'host_could_not_read',
          '2026-12-22T09:00:30.000Z'
        );
      });
      await recordSandboxReleaseHandoffOffMain(fixture.dataRoot, {
        sandboxRuntimeId: goalSbxId,
        sandboxBindingRef: goalBindRef,
        workspaceId: fixture.workspaceId,
        threadId: goalThreadId,
        turnId: goalTurnId,
        attemptId: goalAttemptId,
        launchId: goalLaunchId,
        packageSnapshotId: goalPkgId,
        storageRef: goalStorageRef,
        scopeDigest: goalReserved.scopeDigest,
        attachmentGeneration: goalReserved.attachmentGeneration,
        workSlot: goalContributor.workSlotRef,
        collectionId: goalColId,
      });
      const goalStopReqId = `sreq_${goalSbxId}`;
      await mutateExecutionSandboxLifecycleOffMain(fixture.dataRoot, {
        kind: 'begin-stop',
        sandboxRuntimeId: goalSbxId,
        stopRequestId: goalStopReqId,
        stopDeadlineAt: '2099-01-01T00:10:00.000Z',
      });
      await mutateExecutionSandboxLifecycleOffMain(fixture.dataRoot, {
        kind: 'dispose-participant',
        sandboxRuntimeId: goalSbxId,
        participantId: 'part_att_goal',
        closeRef: goalStopReqId,
        proof: {
          kind: 'member-stopped',
          physicalEpoch: goalEpoch,
          receiptStoreId: goalStoreId,
        },
      });
      await updateWorkerAttemptOffMain(fixture.dataRoot, {
        kind: 'close',
        attemptId: goalAttemptId,
        terminalCause: 'aborted',
      });
      await fenceHost(fixture.dataRoot, goalHostId, memberId);
      await mutateExecutionSandboxLifecycleOffMain(fixture.dataRoot, {
        kind: 'complete-stop',
        sandboxRuntimeId: goalSbxId,
        physicalEpoch: goalEpoch,
        receiptStoreId: goalStoreId,
        stopProof: { kind: 'host-fenced' },
      });

      const rowsAfter = await attention({
        workspaceId: fixture.workspaceId,
        context: {
          caller: {
            kind: 'user',
            userId: memberId,
            isDeploymentAdministrator: false,
            closed: EMPTY_CLOSED_THREADS,
          },
        } as never,
      });
      for (const row of rowsAfter) {
        expect(HumanAttentionRowSchema.safeParse(row).success, row.id).toBe(true);
      }
      expect(rowsAfter.some((row) => row.id === `execution-attempt:${attemptId}`)).toBe(false);
      const ckptAfter = rowsAfter.find(
        (row) => row.kind === 'checkpoint_recovery' && row.turnId === turnId
      )!;
      expect(ckptAfter.actions.some((a) => a.kind === 'retry_from_checkpoint')).toBe(true);
      const goalCkptAfter = rowsAfter.find(
        (row) => row.kind === 'checkpoint_recovery' && row.turnId === goalTurnId
      )!;
      expect(goalCkptAfter).toBeDefined();
      expect(goalCkptAfter.actions.map((a) => a.kind)).toEqual(['open_thread']);

      // automation.event-admit refuses non-worker or mismatched lineage callers with 403.
      const extOps = createExternalTriggerOperationImplementations({
        dataRoot: fixture.dataRoot,
        automationStore: {} as never,
        whileAdmitting: (store) => store(0),
        resolveSelection: () => ({ kind: 'refused', reason: 'authority_denied' }),
        beginAutomationTurn: async () => {},
      });
      await expect(
        extOps['automation.event-admit'](
          {
            workspaceId: fixture.workspaceId,
            threadId,
            turnId,
            eventKey: 'evt/1',
            input: 'Handle event 1.',
          },
          {
            kind: 'public',
            caller: { kind: 'user', userId: memberId, isDeploymentAdministrator: false },
          } as never
        )
      ).rejects.toMatchObject({ code: 'external_event_denied', status: 403 });
      await expect(
        extOps['automation.event-admit'](
          {
            workspaceId: fixture.workspaceId,
            threadId,
            turnId,
            eventKey: 'evt/1',
            input: 'Handle event 1.',
          },
          {
            kind: 'worker',
            actor: {
              kind: 'automation',
              id: allocateEntityId('auto'),
              responsibleUserId: memberId,
            },
            lineage: {
              workspaceId: fixture.workspaceId,
              threadId,
              turnId: allocateEntityId('tu'),
              launchId,
              packageSnapshotId: 'aep_other',
            },
          } as never
        )
      ).rejects.toMatchObject({ code: 'external_event_denied', status: 403 });
    } finally {
      await fixture.close();
    }
  });

  it('refuses complete-stop when host_desired_objects has an admitted unknown Sandbox without exact_stop proof (review2-n2-a37c4e5dc A1)', async () => {
    const { dataRoot, nhPath } = createNanoHostFixture();
    const targetId = 'host-a1-proof';
    const deploymentId = 'dep-a1';
    const physicalEpoch = allocateEntityId('hepoch');
    const receiptStoreId = 'c'.repeat(64);
    const workspaceId = allocateEntityId('ws');
    const threadId = allocateEntityId('th');
    const userId = allocateEntityId('usr');
    const launchId = allocateEntityId('launch');
    const sandboxRuntimeId = allocateEntityId('sbxi');
    const sandboxBindingRef = `sbind_${sandboxRuntimeId}`;
    const createRequestId = '1'.repeat(64);
    const stopRequestId = '2'.repeat(64);
    const layout: WorkerStorageLayout = {
      family: 'openkit-base',
      version: '1',
      uid: 1000,
      gid: 1000,
      workingDirectory: '/workspace',
      platform: { os: 'linux', architecture: 'x86_64' },
      targets: [{ target: '/workspace' }],
    };

    const nh = new Database(nhPath);
    nh.prepare(
      `INSERT INTO nanohost_runtime_targets (
         target_id, identity_id, deployment_id, connection_generation,
         predecessor_fenced, ready, fresh_empty, physical_epoch, receipt_store_id,
         observed_at, slot_count, lifecycle_state, reattach_pending
       ) VALUES (?, ?, ?, 1, 1, 1, 1, ?, ?, '2026-12-22T00:00:00.000Z', 1, 'Online', 0)`
    ).run(targetId, targetId, deploymentId, physicalEpoch, receiptStoreId);
    nh.close();

    const storageRef = 'vol_a1_proof';
    const contributor = prepareWorkerStorageContributor(
      { storageRef, workspaceId, contributors: [] },
      { workspaceId, threadId, responsibleUserId: userId, layout, purpose: 'work' },
      '2026-12-22T00:01:00.000Z',
      1
    );
    const reserved = await mutateWorkerStorageBindingOffMain(dataRoot, {
      kind: 'create-and-reserve',
      storageRef,
      expectedRevision: 1,
      deploymentId,
      runtimeTargetId: targetId,
      workspaceId,
      layout,
      responsibleUserId: userId,
      threadId,
      purpose: 'work',
      launchId,
      sandboxBindingRef,
      authorizedContributorRefs: [contributor.contributorRef],
      sandboxAllocation: {
        sandboxRuntimeId,
        sandboxBindingRef,
        sandboxIntegrationBindingRef: `sibind_${sandboxRuntimeId}`,
        sandboxCompatibilityKey: 'compat-a1',
        originPhysicalEpoch: physicalEpoch,
        imageDigest: `sha256:${'d'.repeat(64)}`,
        createRequestId,
        allocDeadlineAt: '2026-12-22T01:00:00.000Z',
        maxActiveTurns: 1,
      },
      now: '2026-12-22T00:01:00.000Z',
    });
    expect(reserved.state).toBe('attached');

    // Admit desired sandbox object in core.sqlite with unknown create outcome (no exact_stop proof).
    const core = new Database(coreDbPath(dataRoot));
    core
      .prepare(
        `INSERT INTO host_desired_objects (
           target_id, object_id, kind, want, spec_json, spec_digest,
           desired_revision, ever_contacted, origin_epoch_id, last_status_json,
           created_at, updated_at, schema_version
         ) VALUES (?, ?, 'sandbox', 'run', ?, ?, 1, 1, ?, ?, '2026-12-22T00:01:01.000Z', '2026-12-22T00:01:01.000Z', 1)`
      )
      .run(
        targetId,
        sandboxRuntimeId,
        JSON.stringify({
          incarnationId: sandboxRuntimeId,
          sandboxId: sandboxRuntimeId,
          createRequestId,
          deleteRequestId: stopRequestId,
        }),
        `sha256:${'e'.repeat(64)}`,
        physicalEpoch,
        JSON.stringify({
          id: sandboxRuntimeId,
          kind: 'sandbox',
          phase: 'unknown',
          reason: 'host_reply_ambiguous',
        })
      );

    // Claiming never-admitted on an admitted Sandbox in allocating refuses worker_storage_fenced.
    await expect(
      mutateExecutionSandboxLifecycleOffMain(dataRoot, {
        kind: 'complete-stop',
        sandboxRuntimeId,
        physicalEpoch,
        receiptStoreId,
        stopProof: { kind: 'never-admitted' },
      })
    ).rejects.toMatchObject({ code: 'worker_storage_fenced' });

    // Transition Sandbox Allocating -> Stopping (S2).
    await mutateExecutionSandboxLifecycleOffMain(dataRoot, {
      kind: 'begin-stop',
      sandboxRuntimeId,
      stopRequestId,
      stopDeadlineAt: '2026-12-22T00:05:00.000Z',
    });

    // complete-stop without want='absent' and exact_stop proof refuses worker_storage_fenced; hold stays intact.
    await expect(
      mutateExecutionSandboxLifecycleOffMain(dataRoot, {
        kind: 'complete-stop',
        sandboxRuntimeId,
        physicalEpoch,
        receiptStoreId,
        stopProof: { kind: 'exact-stop', stopRequestId },
      })
    ).rejects.toMatchObject({ code: 'worker_storage_fenced' });
    expect(await listOpenExecutionSandboxesOffMain(dataRoot)).toHaveLength(1);
    expect((await readWorkerStorageBindingOffMain(dataRoot, reserved.storageRef))?.state).toBe(
      'attached'
    );

    // Advance want='absent' while keeping phase='unknown' (still NO exact_stop proof) -> complete-stop MUST still refuse specifically on missing exact_stop proof!
    core
      .prepare(
        `UPDATE host_desired_objects
         SET want = 'absent',
             updated_at = '2026-12-22T00:01:30.000Z'
         WHERE target_id = ? AND object_id = ?`
      )
      .run(targetId, sandboxRuntimeId); // write-time-exception: fault-injection row has stub spec_json and unknown status without exact_stop proof so desired-object owner rejects withdrawal
    await expect(
      mutateExecutionSandboxLifecycleOffMain(dataRoot, {
        kind: 'complete-stop',
        sandboxRuntimeId,
        physicalEpoch,
        receiptStoreId,
        stopProof: { kind: 'exact-stop', stopRequestId },
      })
    ).rejects.toMatchObject({ code: 'worker_storage_fenced' });
    expect(await listOpenExecutionSandboxesOffMain(dataRoot)).toHaveLength(1);
    expect((await readWorkerStorageBindingOffMain(dataRoot, reserved.storageRef))?.state).toBe(
      'attached'
    );

    // Record want='absent' + exact_stop proof on the same Epoch -> complete-stop commits S12 + V2.
    core
      .prepare(
        `UPDATE host_desired_objects
         SET want = 'absent',
             last_status_json = ?,
             updated_at = '2026-12-22T00:02:00.000Z'
         WHERE target_id = ? AND object_id = ?`
      )
      .run(
        JSON.stringify({
          id: sandboxRuntimeId,
          kind: 'sandbox',
          phase: 'absent',
          proof: {
            kind: 'exact_stop',
            incarnationId: sandboxRuntimeId,
            sandboxId: sandboxRuntimeId,
            originPhysicalEpoch: physicalEpoch,
            observingPhysicalEpoch: physicalEpoch,
            writerObservation: {},
          },
        }),
        targetId,
        sandboxRuntimeId
      );
    core.close();

    const stopped = await mutateExecutionSandboxLifecycleOffMain(dataRoot, {
      kind: 'complete-stop',
      sandboxRuntimeId,
      physicalEpoch,
      receiptStoreId,
      stopProof: { kind: 'exact-stop', stopRequestId },
    });
    expect(stopped.lifecycleState).toBe('stopped');
    expect(await listOpenExecutionSandboxesOffMain(dataRoot)).toHaveLength(0);
    expect((await readWorkerStorageBindingOffMain(dataRoot, reserved.storageRef))?.state).toBe(
      'idle'
    );
  });

  it('selectEffectiveAttemptForTurnInTx skips busy refusals and binds checkpoint to the latest non-busy successor (review2-n2-a37c4e5dc B2)', async () => {
    const memberId = allocateEntityId('usr');
    const fixture = createStorageFixture([memberId]);
    try {
      const historyScope = workspaceHistory(fixture.dataRoot, fixture.workspaceId, CORE_CALLER);
      const threadId = allocateEntityId('th');
      const turnId = allocateEntityId('tu');
      const queueEntryId = `qe_${allocateEntityId('tu')}`;
      const busyAttemptId = allocateEntityId('attempt');
      const predAttemptId = allocateEntityId('attempt');
      const succAttemptId = allocateEntityId('attempt');
      const predLaunchId = allocateEntityId('launch');
      const succLaunchId = allocateEntityId('launch');

      await createThread(historyScope, {
        id: threadId,
        owner: { kind: 'workspace', workspaceId: fixture.workspaceId },
        name: 'B2 successor selection',
        preview: 'B2 successor selection',
        visibility: 'workspace',
        entryPath: 'conversation',
        createdAt: '2026-12-22T03:00:00.000Z',
        updatedAt: '2026-12-22T03:00:00.000Z',
        status: 'active',
      } as never);
      await createTurn(historyScope, {
        turn: {
          id: turnId,
          owner: { kind: 'workspace', workspaceId: fixture.workspaceId },
          threadId,
          triggerActor: { kind: 'user', id: memberId },
          error: null,
          agentId: 'agent_codex_host',
          agentProfileId: null,
          configVersion: null,
          startedAt: null,
          completedAt: null,
          durationMs: null,
        },
        preview: 'B2 turn',
        start: true,
        captureCoverage: { scope: 'server', value: 'off' },
      });

      fixture.core
        .prepare(
          `INSERT INTO scheduler_admission_entries (
             queue_entry_id, backend_id, input_hash, request_id, workspace_id, thread_id, turn_id,
             input_id, input_digest, requested_agent_id, enqueued_at, status, trigger_actor_json,
             workspace_roots_json, schema_version
           ) VALUES (?, 'openshell', ?, 'req_b2', ?, ?, ?, 'in_b2', ?, 'agent_codex_host', '2026-12-22T03:00:01.000Z', 'admitted', ?, '[]', 1)`
        )
        .run(
          queueEntryId,
          'a'.repeat(64),
          fixture.workspaceId,
          threadId,
          turnId,
          'b'.repeat(64),
          JSON.stringify({ kind: 'user', id: memberId })
        );

      // 1. Closed busy refusal (must be skipped).
      fixture.core
        .prepare(
          `INSERT INTO scheduler_execution_attempts (
             schema_version, attempt_id, queue_entry_id, workspace_id, thread_id, turn_id,
             launch_id, input_ref, binding_ref, phase, disposition, operation_id,
             deadline, terminal_cause, created_at
           ) VALUES (1, ?, ?, ?, ?, ?, NULL, 'aep_busy', NULL, 'closed', 'not_accepted', NULL, NULL, 'busy', '2026-12-22T03:00:02.000Z')`
        )
        .run(busyAttemptId, queueEntryId, fixture.workspaceId, threadId, turnId);

      // 2. Closed refused-release predecessor A.
      fixture.core
        .prepare(
          `INSERT INTO scheduler_execution_attempts (
             schema_version, attempt_id, queue_entry_id, workspace_id, thread_id, turn_id,
             launch_id, input_ref, binding_ref, phase, disposition, operation_id,
             deadline, terminal_cause, created_at
           ) VALUES (1, ?, ?, ?, ?, ?, ?, 'aep_pred', 'sbind_pred', 'closed', 'not_accepted', NULL, NULL, 'release_refused', '2026-12-22T03:00:03.000Z')`
        )
        .run(predAttemptId, queueEntryId, fixture.workspaceId, threadId, turnId, predLaunchId);

      // 3. Active successor B.
      fixture.core
        .prepare(
          `INSERT INTO scheduler_execution_attempts (
             schema_version, attempt_id, queue_entry_id, workspace_id, thread_id, turn_id,
             launch_id, input_ref, binding_ref, phase, disposition, operation_id,
             deadline, terminal_cause, created_at
           ) VALUES (1, ?, ?, ?, ?, ?, ?, 'aep_succ', 'sbind_succ', 'open', 'accepted', 'op_succ', '2026-12-22T03:10:00.000Z', NULL, '2026-12-22T03:00:04.000Z')`
        )
        .run(succAttemptId, queueEntryId, fixture.workspaceId, threadId, turnId, succLaunchId);

      const readTx = {
        get: <T>(sql: string, ...params: unknown[]) =>
          fixture.core.prepare(sql).get(...params) as T | undefined,
        all: <T>(sql: string, ...params: unknown[]) =>
          fixture.core.prepare(sql).all(...params) as T[],
      };
      const selected = selectEffectiveAttemptForTurnInTx(readTx, {
        workspaceId: fixture.workspaceId,
        threadId,
        turnId,
      });
      expect(selected.originalAttempt?.attemptId).toBe(predAttemptId);
      expect(selected.effectiveAttempt?.attemptId).toBe(succAttemptId);
      expect(selected.effectiveAttempt?.launchId).toBe(succLaunchId);
      expect(selected.nonBusyAttempts).toHaveLength(2);

      // Checkpoint bind through the real off-Main storage owner binds to succLaunchId and refuses predLaunchId.
      const scope = { dataRoot: fixture.dataRoot, workspaceId: fixture.workspaceId };
      await beginWorkerCheckpoint(scope, {
        workspaceId: fixture.workspaceId,
        threadId,
        turnId,
        requestId: 'req_b2',
        requestInputHash: 'f'.repeat(64),
        iteration: 0,
        now: () => '2026-12-22T03:00:05.000Z',
      });
      await expect(
        bindWorkerCheckpoint(scope, {
          workspaceId: fixture.workspaceId,
          threadId,
          turnId,
          workerSessionId: predLaunchId,
          requestId: 'req_b2',
          iteration: 1,
          now: () => '2026-12-22T03:00:06.000Z',
        })
      ).rejects.toMatchObject({ code: 'worker_checkpoint_conflict', status: 409 });

      const bound = await bindWorkerCheckpoint(scope, {
        workspaceId: fixture.workspaceId,
        threadId,
        turnId,
        workerSessionId: succLaunchId,
        requestId: 'req_b2',
        iteration: 1,
        now: () => '2026-12-22T03:00:07.000Z',
      });
      expect(bound.workerSessionId).toBe(succLaunchId);
      expect(bound.stage).toBe('running_worker');
    } finally {
      await fixture.close();
    }
  });
});

describe('the life of a Sandbox that its Worker joins or that ends before any Worker', () => {
  const EPOCH = allocateEntityId('hepoch');
  const RECEIPT_STORE = 'a'.repeat(64);
  const AT = '2026-12-22T01:00:00.000Z';
  const host = { targetId: 'nh_sbx', identityId: 'nh_sbx', deploymentId: 'dep_sbx' };
  const opened: ReturnType<typeof createStorageFixture>[] = [];

  afterEach(async () => {
    for (const fixture of opened.splice(0)) await fixture.close();
  });

  /** A Sandbox that Core has asked an Online Host to make for one Turn, and the ways to change it. */
  async function askForSandbox() {
    const userId = allocateEntityId('usr');
    const fixture = createStorageFixture([userId]);
    opened.push(fixture);
    const { dataRoot, workspaceId } = fixture;
    createNanoHostDatabase(fixture.core, dataRoot);
    await mutateNanoHostRuntimeTargetOffMain(dataRoot, {
      ...{ kind: 'allocate', ...host, observedAt: AT },
    });
    await mutateNanoHostRuntimeTargetOffMain(dataRoot, {
      ...{ kind: 'ready', ...host, connectionGeneration: 1, predecessorFenced: true, ready: true },
      ...{ freshEmpty: true, physicalEpoch: EPOCH, receiptStoreId: RECEIPT_STORE },
      ...{ hostSequence: 1, slotCount: 1, observedAt: AT },
    });

    const [sandboxRuntimeId, sandboxBindingRef] = [allocateEntityId('sbxi'), 'sbx_bind_1'];
    const [threadId, turnId] = [allocateEntityId('th'), allocateEntityId('tu')];
    const [launchId, attemptId, storageRef] = [
      allocateEntityId('launch'),
      `att_${randomUUID()}`,
      allocateEntityId('wst'),
    ];
    const imageDigest = `sha256:${'b'.repeat(64)}`;
    const layout: WorkerStorageLayout = {
      ...{ family: 'openkit-base', version: '1', uid: 1000, gid: 1000 },
      workingDirectory: '/workspace',
      platform: { architecture: 'x86_64', os: 'linux' },
      targets: [{ target: '/workspace' }],
    };
    const contributor = prepareWorkerStorageContributor(
      { storageRef, workspaceId, contributors: [] },
      { workspaceId, threadId, responsibleUserId: userId, layout, purpose: 'work' },
      AT,
      1
    );
    const reserved = await mutateWorkerStorageBindingOffMain(dataRoot, {
      ...{ kind: 'create-and-reserve', storageRef, expectedRevision: 1, workspaceId, layout },
      ...{ deploymentId: host.deploymentId, runtimeTargetId: host.targetId, threadId, launchId },
      ...{ responsibleUserId: userId, purpose: 'work', sandboxBindingRef },
      authorizedContributorRefs: [contributor.contributorRef],
      hostStoreId: RECEIPT_STORE,
      sandboxAllocation: {
        ...{ sandboxRuntimeId, sandboxBindingRef, imageDigest, originPhysicalEpoch: EPOCH },
        sandboxIntegrationBindingRef: 'sbx_int_1',
        sandboxCompatibilityKey: 'compat_1',
        createRequestId: 'creq_1',
        allocDeadlineAt: '2099-01-01T00:00:00.000Z',
        maxActiveTurns: 1,
      },
    });
    const change = (input: Parameters<typeof mutateExecutionSandboxLifecycleOffMain>[1]) =>
      mutateExecutionSandboxLifecycleOffMain(dataRoot, input);

    return {
      dataRoot,
      stored: async () =>
        (await listOpenExecutionSandboxesOffMain(dataRoot)).map((sandbox) => ({
          state: sandbox.lifecycleState,
          members: sandbox.participants.map((participant) => participant.state),
        })),
      reportReady: () =>
        change({
          ...{ kind: 'sandbox-ready', sandboxRuntimeId, physicalEpoch: EPOCH },
          ...{ receiptStoreId: RECEIPT_STORE, createRequestId: 'creq_1' },
        }),
      stop: () =>
        change({
          ...{ kind: 'begin-stop', sandboxRuntimeId, stopRequestId: 'stop_1' },
          stopDeadlineAt: '2099-01-01T00:00:00.000Z',
        }),
      async joinFirstWorker() {
        await getCoreStorageClient(dataRoot).write(
          coreTarget(dataRoot),
          executionTurnStorageOperations.ops.claimTurn,
          {
            ...{ caller: CORE_CALLER, workspaceId, threadId, turnId, attemptId, launchId },
            queueEntryId: `qe_${randomUUID()}`,
            backendId: 'nanohost',
            requestId: randomUUID(),
            inputId: `in_${randomUUID()}`,
            inputDigest: 'b'.repeat(64),
            triggerActor: { kind: 'user', id: userId },
            requestedAgentId: 'worker-default',
            packageSnapshotId: `pkg_${randomUUID()}`,
            workspaceRoots: [],
            othersWaiting: null,
          }
        );
        await mutateWorkerStorageBindingOffMain(dataRoot, {
          ...{ kind: 'activate', storageRef, expectedRevision: reserved.revision },
          ...{ attachmentGeneration: reserved.attachmentGeneration, sandboxBindingRef },
          targets: reserved.targets.map((target) => ({ ...target, initialized: true })),
          createOriginPhysicalEpoch: EPOCH,
        });
        await change({
          ...{ kind: 'join-participant', sandboxRuntimeId, sandboxBindingRef, workspaceId },
          ...{ threadId, turnId, attemptId, launchId, imageDigest, storageRef },
          ...{ agentId: 'worker-default', principalId: userId, participantId: 'sp_1' },
          ...{ adapterId: 'codex', adapterVersion: '0.180.0', runtimeFamily: 'codex' },
          attachmentGeneration: reserved.attachmentGeneration,
          workSlotRef: contributor.workSlotRef,
          harnessInstanceId: 'hinst_1',
          harnessHandleId: 'hnd_1',
        });
      },
    };
  }

  it('is ready when its Host reports it, and in use once its first Worker joins', async () => {
    const sandbox = await askForSandbox();
    expect(await sandbox.stored()).toEqual([{ state: 'allocating', members: [] }]);

    await sandbox.reportReady();
    // [C-S1]
    expect(await sandbox.stored()).toEqual([{ state: 'open', members: [] }]);

    await sandbox.joinFirstWorker();
    // [C-S4]
    expect(await sandbox.stored()).toEqual([{ state: 'open', members: ['claimed'] }]);
  });

  it('stops when Core gives it up before its Host reports it', async () => {
    const sandbox = await askForSandbox();
    expect(await sandbox.stored()).toEqual([{ state: 'allocating', members: [] }]);

    await sandbox.stop();
    // [C-S2]
    expect(await sandbox.stored()).toEqual([{ state: 'closing', members: [] }]);
  });

  it('stops when Core ends it while it is ready and nobody is in it', async () => {
    const sandbox = await askForSandbox();
    await sandbox.reportReady();
    expect(await sandbox.stored()).toEqual([{ state: 'open', members: [] }]);

    await sandbox.stop();
    // [C-S6]
    expect(await sandbox.stored()).toEqual([{ state: 'closing', members: [] }]);
  });

  it('is lost when the Host of a ready Sandbox becomes unreachable', async () => {
    const sandbox = await askForSandbox();
    await sandbox.reportReady();
    expect(await sandbox.stored()).toEqual([{ state: 'open', members: [] }]);

    await mutateNanoHostRuntimeTargetOffMain(sandbox.dataRoot, {
      ...{ kind: 'lease-expired', targetId: host.targetId, expectedPhysicalEpoch: EPOCH },
      observedAt: '2026-12-22T01:05:00.000Z',
    });
    // [C-S8]
    expect(await sandbox.stored()).toEqual([{ state: 'lost', members: [] }]);
  });
});
