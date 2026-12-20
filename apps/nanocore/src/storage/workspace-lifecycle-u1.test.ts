import { sandboxFixture } from '../test-support/sandbox-fixture.js';
// openkit-test-platform: posix

import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { zstdDecompressSync } from 'node:zlib';
import { allocateEntityId, deriveEntityId } from '@openkit/protocol';
import {
  type WorkspaceQuarantineRecord,
  WorkspaceSnapshotReportSchema,
} from '@openkit/protocol/retained';
import Database from 'better-sqlite3';
import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Actor } from '../auth/identity.js';
import type { AuthVariables } from '../auth/middleware.js';
import { SimulatedTurnExecutor } from '../lib/simulator.js';
import { FsStore, quickChatWorkspaceIdForUser } from '../lib/store.js';
import { registerOperationJsonRoutes } from '../operation-json-routes.js';
import {
  bindSchedulerExecutionAttemptSession,
  closeSchedulerExecutionAttemptWithFence,
  closeSchedulerExecutionAttemptWithoutEffects,
  createSchedulerExecutionAttempt,
  finalizeSchedulerExecutionAttemptInput,
  markSchedulerExecutionAttemptClosing,
  requireSchedulerExecutionAttempt,
  schedulerExecutionCorrelation,
} from '../runtime/execution-attempt-records.js';
import { commandInputHash } from '../runtime/idempotent-command.js';
import { getNanoHostRuntimeTarget } from '../runtime/nanohost-runtime-target-records.js';
import {
  createWorkerStorageBinding,
  getWorkerStorageBinding,
} from '../runtime/worker-storage-binding-records.js';
import {
  listWorkspaceQuarantineRecords,
  recordWorkspaceQuarantineRecord,
} from '../runtime/workspace-quarantine-records.js';
import { createSchedulerAdmissionEntry } from '../scheduler-records.js';
import {
  mutateAdmittedTestNanoHost,
  openAdmittedTestNanoHost,
  readAdmittedNanoHostNamed,
  reopenAdmittedTestNanoHost,
} from '../test-support/admitted-nanohost.js';
import { createAppWithLocalIdentity } from '../test-support/app.js';
import { createDemoStore, DEMO_THREAD_ID, DEMO_WORKSPACE_ID } from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { testNanoHostReadiness } from '../test-support/nanohost-readiness.js';
import {
  retainPreparedTestNanoHostSubmission,
  submitTestNanoHostWorkerLease,
} from '../test-support/nanohost-worker-lease.js';
import { testVolumeAllocation } from '../test-support/sandbox-volume-fixture.js';
import { schedulerFixtureInput } from '../test-support/scheduler-admissions.js';
import { closeTestCoreDb, createTestCoreDb } from '../test-support/store.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import {
  acceptPlacementTestInvite,
  createPlacementTestInvite,
} from '../test-support/workspace-membership-location.js';
import {
  captureWorkspaceSourceFixture,
  readWorkspaceSourceFixture,
} from '../test-support/workspace-source.js';
import { ensureUserQuickChatWorkspace } from '../workspace-membership.js';
import { FileStorageAdmission } from './artifacts/file-admission.js';
import { commandRequestExpiresAt, commandRequestKey } from './command-request-records.js';
import { shutdownControlStoreWorkerClient } from './control-store-worker-client.js';
import { openWorkspaceDb, openWorkspaceReadDb, readWorkspaceLifecycle } from './db.js';
import { readDataRootLayoutMarker } from './fs-layout.js';
import { applyScopedMigrations } from './migrate.js';
import { transitionAdmittedNanoHostRuntimeTarget } from './nanohost-transport-owner.js';
import { createWorkspaceBackup, WORKSPACE_BACKUP_DATABASE_FORMATS } from './workspace-backup.js';
import {
  commitWorkspaceLifecycle,
  readWorkspaceDrainCensus,
  readWorkspaceLifecycleReceipt,
  runWorkspaceLifecycleExclusive,
} from './workspace-lifecycle.js';

const workspaceId = DEMO_WORKSPACE_ID;
const u1TargetWitness = it;
const u1FixWitness = it;
const fixtures: Array<{ coreDb: ReturnType<typeof createTestCoreDb>; dataRoot: string }> = [];

async function request(
  app: ReturnType<typeof createAppWithLocalIdentity>,
  operation: string,
  input: Record<string, unknown>
) {
  const { requestId, ...body } = input;
  return app.request(`/api/app/operations/${operation}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(requestId ? { 'x-openkit-request-id': String(requestId) } : {}),
    },
    body: JSON.stringify(body),
  });
}

async function fixture(
  installDeletedWorkspaceVolumeSettler?: Parameters<
    typeof createAppWithLocalIdentity
  >[0]['installDeletedWorkspaceVolumeSettler']
) {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-u1-lifecycle-'));
  const store = await createDemoStore({ dataRoot });
  const coreDb = createTestCoreDb(dataRoot);
  fixtures.push({ coreDb, dataRoot });
  const nanoHostStorage = await openAdmittedTestNanoHost(coreDb);
  const ownerId = ensureLocalUser(coreDb);
  recordWorkspaceOwnerMembership({ coreDb, workspaceId, ownerUserId: ownerId });
  const fileAdmission = new FileStorageAdmission(dataRoot, () => 0n);
  const app = createAppWithLocalIdentity({
    mode: 'local',
    dataRoot,
    store,
    coreDb,
    turnExecutor: new SimulatedTurnExecutor({ coreDb }),
    fileAdmission,
    nanoHostStorage,
    ...(installDeletedWorkspaceVolumeSettler ? { installDeletedWorkspaceVolumeSettler } : {}),
    releaseIdentity: { releaseTag: 'v0.1.0-rc.11', sourceCommit: '1'.repeat(40) },
  });
  return { app, coreDb, dataRoot, fileAdmission, ownerId, store };
}

afterEach(async () => {
  await shutdownControlStoreWorkerClient();
  for (const f of fixtures.splice(0)) {
    closeTestCoreDb(f.coreDb);
    rmSync(f.dataRoot, { recursive: true, force: true });
  }
});

function registryFact(coreDb: ReturnType<typeof createTestCoreDb>, id: string) {
  return coreDb.sqlite
    .prepare(
      'SELECT workspace_id, owner_user_id, revision FROM workspace_registry WHERE workspace_id = ?'
    )
    .get(id) as { workspace_id: string; owner_user_id: string; revision: number } | undefined;
}

function lifecycleStateFact(coreDb: ReturnType<typeof createTestCoreDb>, id: string) {
  const columns = coreDb.sqlite
    .prepare('PRAGMA table_info(workspace_registry)')
    .all()
    .map((column) => (column as { name: string }).name);
  if (!columns.includes('lifecycle_state')) return { column: false, state: null };
  const row = coreDb.sqlite
    .prepare('SELECT lifecycle_state FROM workspace_registry WHERE workspace_id = ?')
    .get(id) as { lifecycle_state: string | null } | undefined;
  return { column: true, state: row?.lifecycle_state ?? null };
}

function generationFact(coreDb: ReturnType<typeof createTestCoreDb>, id: string) {
  const columns = coreDb.sqlite
    .prepare('PRAGMA table_info(workspace_registry)')
    .all()
    .map((column) => (column as { name: string }).name);
  if (!columns.includes('active_db_generation')) return { column: false, generation: null };
  const row = coreDb.sqlite
    .prepare('SELECT active_db_generation FROM workspace_registry WHERE workspace_id = ?')
    .get(id) as { active_db_generation: number | null } | undefined;
  return { column: true, generation: row?.active_db_generation ?? null };
}

function workspaceDbPath(f: Awaited<ReturnType<typeof fixture>>, id: string) {
  const generation = generationFact(f.coreDb, id);
  if (generation.column && typeof generation.generation === 'number')
    return join(f.dataRoot, 'workspaces', id, 'db', `ws_${id}.gen_${generation.generation}.sqlite`);
  return join(f.dataRoot, 'workspaces', id, 'db', 'workspace.sqlite');
}

function mainFileThreadIds(f: Awaited<ReturnType<typeof fixture>>, path: string) {
  const copy = join(f.dataRoot, `u1-main-copy-${randomUUID()}.sqlite`);
  copyFileSync(path, copy);
  return fileThreadRecords(copy).map((row) => row.id);
}

function chmodDirectoryTree(path: string, mode: number) {
  chmodSync(path, mode);
  for (const entry of readdirSync(path, { withFileTypes: true }))
    if (entry.isDirectory()) chmodDirectoryTree(join(path, entry.name), mode);
}

function lifecycleAuthority(f: Awaited<ReturnType<typeof fixture>>, id = workspaceId) {
  return {
    registry: registryFact(f.coreDb, id),
    workspace: f.store.getWorkspace(id),
    threads: f.store.listThreads(id),
  };
}

function archiveFiles(compressed: Buffer): Map<string, Buffer> {
  const tar = zstdDecompressSync(compressed);
  const files = new Map<string, Buffer>();
  for (let offset = 0; offset + 512 <= tar.length; ) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const text = (start: number, length: number) =>
      header
        .subarray(start, start + length)
        .toString('utf8')
        .replace(/\0.*$/s, '');
    const name = [text(345, 155), text(0, 100)].filter(Boolean).join('/');
    const size = Number.parseInt(text(124, 12).trim(), 8);
    expect(Number.isSafeInteger(size)).toBe(true);
    const kind = text(156, 1);
    if (kind === '5') {
      expect(size).toBe(0);
      offset += 512;
      continue;
    }
    expect(['', '0']).toContain(kind);
    files.set(name, tar.subarray(offset + 512, offset + 512 + size));
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  return files;
}

function backupThreadRecords(f: Awaited<ReturnType<typeof fixture>>, bytes: Buffer) {
  const path = join(f.dataRoot, `u1-readback-${randomUUID()}.sqlite`);
  writeFileSync(path, bytes, { mode: 0o600 });
  return fileThreadRecords(path);
}

function fileThreadRecords(path: string) {
  const db = new Database(path, { readonly: true, fileMustExist: true });
  try {
    expect(db.pragma('integrity_check', { simple: true })).toBe('ok');
    return db.prepare('SELECT id, record_json FROM control_threads ORDER BY id').all() as Array<{
      id: string;
      record_json: string;
    }>;
  } finally {
    db.close();
  }
}

function expectRegistryStatus(
  coreDb: ReturnType<typeof createTestCoreDb>,
  id: string,
  status: 'active' | 'archiving' | 'archived' | 'restoring' | 'deleted'
) {
  expect(lifecycleStateFact(coreDb, id)).toEqual({ column: true, state: status });
}

async function expectLifecycleResponse(response: Response, state: string) {
  expect(response.status, await response.clone().text()).toBe(200);
  expect(((await response.clone().json()) as { state?: unknown }).state).toBe(state);
}

async function captureBackup(f: Awaited<ReturnType<typeof fixture>>, id = workspaceId) {
  const backupId = allocateEntityId('wsbak');
  const captured = await request(f.app, 'workspace.backup-capture', {
    workspaceId: id,
    backupId,
    purpose: 'backup',
  });
  expect(captured.status, await captured.clone().text()).toBe(200);
  const report = WorkspaceSnapshotReportSchema.parse(await captured.json());
  const download = await request(f.app, 'workspace.backup-download', { workspaceId: id, backupId });
  expect(download.status, await download.clone().text()).toBe(200);
  return { backupId, files: archiveFiles(Buffer.from(await download.arrayBuffer())), report };
}

/**
 * C-W1 F6. goal.create returns while its coordinator Turn can still be live work that
 * capture refuses. Retry only that refusal; any other refusal fails at once.
 */
async function captureUndisposedGoal(
  f: Awaited<ReturnType<typeof fixture>>,
  goal: { threadId: string; goalId: string }
) {
  let refusal: string | null = null;
  const backupId = await vi.waitFor(
    async () => {
      const attemptId = allocateEntityId('wsbak');
      const response = await request(f.app, 'workspace.backup-capture', {
        workspaceId,
        backupId: attemptId,
        purpose: 'backup',
      });
      if (response.status === 200) {
        WorkspaceSnapshotReportSchema.parse(await response.json());
        return attemptId;
      }
      const text = await response.text();
      const body = JSON.parse(text) as {
        code?: string;
        details?: {
          blockers?: Array<{ kind?: string; reason?: string; reference?: { threadId?: string } }>;
        };
      };
      const blockers = body.details?.blockers ?? [];
      const goalStillSettling =
        response.status === 409 &&
        body.code === 'workspace_blocked' &&
        blockers.length > 0 &&
        blockers.every(
          (blocker) =>
            (blocker.kind === 'turn' &&
              blocker.reason === 'active-work' &&
              blocker.reference?.threadId === goal.threadId) ||
            (blocker.kind === 'publication' && blocker.reason === 'pending-publication')
        );
      if (goalStillSettling) throw new Error(text);
      refusal = text;
      return null;
    },
    { timeout: 90_000, interval: 25 }
  );
  if (backupId === null) throw new Error(`capture refused: ${refusal}`);
  expect((await readGoal(f, goal)).goal?.disposition, 'the captured Goal is undisposed').toBe(null);
  const download = await request(f.app, 'workspace.backup-download', { workspaceId, backupId });
  expect(download.status, await download.clone().text()).toBe(200);
  return { backupId };
}

async function archiveWorkspace(
  f: Awaited<ReturnType<typeof fixture>>,
  id = workspaceId,
  deleteAfter?: boolean
) {
  return request(f.app, 'workspace.archive', {
    workspaceId: id,
    ...(deleteAfter === undefined ? {} : { deleteAfter }),
    requestId: randomUUID(),
  });
}

it('W7/W1 (lane-E 01): a normal backup restores the archived Workspace to a fresh generation', async () => {
  const f = await fixture();
  const capturedThread = await f.store.createThread(workspaceId, 'In the backup cut');
  const { backupId } = await captureBackup(f);
  const laterThread = await f.store.createThread(workspaceId, 'After the backup cut');
  await expectLifecycleResponse(await archiveWorkspace(f), 'archived');
  const archived = readWorkspaceLifecycle(f.coreDb.sqlite, workspaceId)!;
  expect(archived).toMatchObject({ state: 'archived', generation: expect.any(Number) });
  const restore = await request(f.app, 'workspace.backup-restore', {
    workspaceId,
    backupId,
    requestId: randomUUID(),
    acknowledgeLostSafety: false,
  });
  expect(restore.status, await restore.clone().text()).toBe(200);
  expect(WorkspaceSnapshotReportSchema.parse(await restore.json())).toMatchObject({
    workspaceId,
    disposition: 'restored',
  });
  expect(readWorkspaceLifecycle(f.coreDb.sqlite, workspaceId)).toMatchObject({
    state: 'active',
    generation: archived.generation! + 1,
  });
  const restoredThreads = f.store.listThreads(workspaceId).map(({ id }) => id);
  expect(restoredThreads).toContain(capturedThread.id);
  expect(restoredThreads).not.toContain(laterThread.id);
});

it('W7/W1: refuses finish without a candidate owned by the original restore request', async () => {
  const f = await fixture();
  await expectLifecycleResponse(await archiveWorkspace(f), 'archived');
  const owner = { coreDb: f.coreDb, workspaceId };
  const archived = readWorkspaceLifecycle(f.coreDb.sqlite, workspaceId)!;
  const predecessor = workspaceDbPath(f, workspaceId);
  const restoring = await runWorkspaceLifecycleExclusive(owner, (freeze) =>
    commitWorkspaceLifecycle(owner, freeze, 'W7', archived)
  );

  const response = await request(f.app, 'workspace.recovery-finish', {
    workspaceId,
    selection: { kind: 'admission', requestId: randomUUID() },
  });
  expect(response.status, await response.clone().text()).toBe(409);
  expect(readWorkspaceLifecycle(f.coreDb.sqlite, workspaceId)).toEqual(restoring);
  expect(workspaceDbPath(f, workspaceId)).toBe(predecessor);
  expect(existsSync(predecessor)).toBe(true);
});

it('W8/V6 (lane-E 04): an idle hostless Volume survives archive and is deleted after W8', async () => {
  const f = await fixture();
  const storage = await openAdmittedTestNanoHost(f.coreDb);
  const target = {
    targetId: 'w8-volume-host',
    identityId: 'w8-volume-host',
    deploymentId: readDataRootLayoutMarker(f.dataRoot).deploymentId,
  };
  await expect(
    transitionAdmittedNanoHostRuntimeTarget(storage.value, {
      ...target,
      kind: 'allocate',
      observedAt: new Date().toISOString(),
    })
  ).resolves.toMatchObject({ state: 'ready', value: { targetId: target.targetId } });
  const volume = await mutateAdmittedTestNanoHost(f.coreDb, (sqlite) =>
    createWorkerStorageBinding(
      { sqlite },
      {
        runtimeTargetId: target.targetId,
        deploymentId: target.deploymentId,
        workspaceId,
        layout: {
          family: 'fixture',
          version: '1',
          uid: 1000,
          gid: 1000,
          workingDirectory: '/workspace',
          platform: { architecture: 'amd64', os: 'linux' },
          targets: [{ target: '/workspace' }],
        },
      }
    )
  );
  const reread = () =>
    readAdmittedNanoHostNamed(f.coreDb, 'nanohost.storage-binding-by-ref', {
      storageRef: volume.storageRef,
    });
  expect(volume).toMatchObject({
    state: 'idle',
    attachmentGeneration: 0,
    targets: [{ initialized: false }],
  });
  await expectLifecycleResponse(await archiveWorkspace(f), 'archived');
  expect(await reread()).toEqual(volume);
  const archived = readWorkspaceLifecycle(f.coreDb.sqlite, workspaceId)!;
  const requestId = randomUUID();
  const receipt = () =>
    readWorkspaceLifecycleReceipt(
      { coreDb: f.coreDb, workspaceId },
      'workspace.lifecycle-delete',
      requestId
    );
  expect(receipt()).toBeUndefined();
  const deleted = await request(f.app, 'workspace.delete', {
    workspaceId,
    requestId,
    expectedRegistryRevision: archived.revision,
    confirmation: `permanently-delete-workspace:${workspaceId}:${archived.revision}`,
  });
  expect(deleted.status, await deleted.clone().text()).toBe(200);
  expect(readWorkspaceLifecycle(f.coreDb.sqlite, workspaceId)?.state).toBe('deleted');
  expect(receipt()).toEqual(expect.any(String));
  // V6 requires no Host erase; a background reaper may publish it after the HTTP reply.
  await vi.waitFor(async () => {
    expect(await reread()).toMatchObject({ storageRef: volume.storageRef, state: 'purged' });
  });
});

it.each(['store-unpinned', 'store-mismatch'] as const)(
  'rr-workspace-move-restore ruling 9: W8 leaves a materialized Volume Lost on %s',
  async (reason) => {
    let settle: ((workspaceId: string, storageRef: string) => Promise<boolean>) | undefined;
    const f = await fixture((installed) => {
      settle = installed;
    });
    const host = await openAdmittedTestNanoHost(f.coreDb);
    const identity = {
      targetId: 'w8-materialized-host',
      identityId: 'w8-materialized-host',
      deploymentId: readDataRootLayoutMarker(f.dataRoot).deploymentId,
    };
    const makeReady = async (epoch: string, storeId: string) => {
      const observedAt = new Date().toISOString();
      const connection = await transitionAdmittedNanoHostRuntimeTarget(host.value, {
        ...identity,
        observedAt,
        kind: 'allocate',
      });
      if (connection.state !== 'ready' || !connection.value)
        throw new Error('Missing fixture connection.');
      expect(
        await transitionAdmittedNanoHostRuntimeTarget(host.value, {
          ...identity,
          observedAt,
          kind: 'ready',
          connectionGeneration: connection.value.connectionGeneration,
          ...testNanoHostReadiness(epoch, 1, storeId),
        })
      ).toMatchObject({ state: 'ready', value: { ready: true, receiptStoreId: storeId } });
    };
    const epoch = 'hepoch_019af584-0000-7abc-8123-456789abcdef';
    const pin = 'a'.repeat(64);
    await makeReady(epoch, pin);
    const now = new Date().toISOString();
    const { sandboxAllocation, sandboxBindingRef } = testVolumeAllocation(epoch, now);
    const actor = { kind: 'user' as const, id: f.ownerId };
    const turn = await f.store.createTurn(
      workspaceId,
      DEMO_THREAD_ID,
      'Materialize one Volume',
      actor
    );
    const attemptId = testEntityId('attempt', 'w8-materialized');
    const launchId = testEntityId('launch', 'w8-materialized');
    const entry = createSchedulerAdmissionEntry(f.coreDb, {
      backendId: 'nanohost',
      queueEntryId: 'w8-materialization',
      workspaceId,
      threadId: turn.threadId,
      turnId: turn.id,
      triggerActor: actor,
      requestedAgentId: 'agent_codex_host',
      inputRef: schedulerFixtureInput(workspaceId, turn.id, 'Materialize one Volume'),
    });
    createSchedulerExecutionAttempt(f.coreDb, { entry, attemptId, preparationInput: {} });
    bindSchedulerExecutionAttemptSession(f.coreDb, { attemptId, launchId });
    finalizeSchedulerExecutionAttemptInput(f.coreDb, {
      attemptId,
      inputRef: 'w8-package',
      bindingRef: sandboxBindingRef,
    });
    const facts = {
      runtimeTargetId: identity.targetId,
      deploymentId: identity.deploymentId,
      workspaceId,
      threadId: DEMO_THREAD_ID,
      launchId,
      responsibleUserId: f.ownerId,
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
    const reserved = sandboxFixture(f.coreDb)('reserveVolume', {
      facts,
      allocation: { ...sandboxAllocation, runtimeTargetId: identity.targetId, timestamp: now },
    });
    const materialized = await host.value.owner.writeStorageAttachment(
      {
        kind: 'activate',
        sandboxBindingRef,
        storageRef: reserved.storageRef,
        attachmentGeneration: reserved.attachmentGeneration,
        expectedRevision: reserved.revision,
        createOriginPhysicalEpoch: epoch,
        targets: reserved.targets.map((target) => ({ ...target, initialized: true })),
      },
      {
        attemptId,
        verifyBeforePost: (sqlite) => {
          const retained = getWorkerStorageBinding({ sqlite }, reserved);
          const target = getNanoHostRuntimeTarget({ sqlite }, identity.targetId);
          return (
            retained?.revision === reserved.revision &&
            retained?.attachmentGeneration === reserved.attachmentGeneration &&
            retained?.currentSandboxBindingRef === sandboxBindingRef &&
            target?.physicalEpoch === epoch &&
            target?.receiptStoreId === pin &&
            target.ready
          );
        },
      }
    );
    expect(materialized).toMatchObject({ hostStoreId: pin });
    const volume = sandboxFixture(f.coreDb)('releaseHistorical', {
      sandboxBindingRef,
      epoch,
      now,
      materialized,
      reason,
    });
    expect(volume).toMatchObject({ state: 'idle', targets: [{ initialized: true }] });
    closeSchedulerExecutionAttemptWithoutEffects(f.coreDb, {
      attemptId,
      noOutstandingEffects: true,
      cause: 'fixture-closed',
    });
    await f.store.completeTurn(turn.id, {
      status: 'completed',
      completedAt: new Date().toISOString(),
    });
    await expectLifecycleResponse(await archiveWorkspace(f), 'archived');
    const archived = readWorkspaceLifecycle(f.coreDb.sqlite, workspaceId)!;
    const requestId = randomUUID();
    const deleted = await request(f.app, 'workspace.delete', {
      workspaceId,
      requestId,
      expectedRegistryRevision: archived.revision,
      confirmation: `permanently-delete-workspace:${workspaceId}:${archived.revision}`,
    });
    expect(deleted.status, await deleted.clone().text()).toBe(200);
    expect(
      readWorkspaceLifecycleReceipt(
        { coreDb: f.coreDb, workspaceId },
        'workspace.lifecycle-delete',
        requestId
      )
    ).toBeDefined();
    const read = () =>
      readAdmittedNanoHostNamed(f.coreDb, 'nanohost.storage-binding-by-ref', {
        storageRef: volume.storageRef,
      });
    await vi.waitFor(async () => {
      expect(await read()).toMatchObject({ state: 'purge-pending' });
    });
    if (!settle) throw new Error('W8 did not install the production Volume settler.');
    await expect(settle(workspaceId, volume.storageRef)).resolves.toBe(true);
    expect(await read()).toMatchObject({
      storageRef: volume.storageRef,
      state: 'unknown',
      purgedAt: null,
      deleteLossReason: reason,
    });
  }
);

async function unarchiveWorkspace(f: Awaited<ReturnType<typeof fixture>>, id = workspaceId) {
  return request(f.app, 'workspace.unarchive', {
    workspaceId: id,
    requestId: randomUUID(),
  });
}

async function createSibling(f: Awaited<ReturnType<typeof fixture>>, name: string) {
  const workspace = await f.store.createWorkspace(name);
  recordWorkspaceOwnerMembership({
    coreDb: f.coreDb,
    ownerUserId: f.ownerId,
    workspaceId: workspace.id,
  });
  return workspace;
}

function operationActorApp(f: Awaited<ReturnType<typeof fixture>>, actor: Actor) {
  const app = new Hono<{ Variables: AuthVariables }>();
  app.use('*', async (context, next) => {
    context.set('actor', actor);
    await next();
  });
  registerOperationJsonRoutes({
    app,
    coreDb: f.coreDb,
    store: f.store,
    requestStore: () => f.store,
    inflightCommands: new WeakMap(),
  });
  return app;
}

function insertActiveMember(f: Awaited<ReturnType<typeof fixture>>, id: string, memberId: string) {
  const timestamp = new Date().toISOString();
  f.coreDb.sqlite
    .prepare(
      "INSERT OR IGNORE INTO users (id, display_name, email, email_verified, created_at, updated_at, kind, status) VALUES (?, ?, ?, 0, ?, ?, 'human', 'active')"
    )
    .run(memberId, 'U1 ordinary member', 'u1-member@example.com', timestamp, timestamp);
  const invite = createPlacementTestInvite(f.coreDb, id, f.ownerId, 'u1-member@example.com');
  expect(invite.inviteeUserId).toBe(memberId);
  expect(acceptPlacementTestInvite(f.coreDb, invite)).toMatchObject({ kind: 'accepted' });
}

function insertLegalHold(f: Awaited<ReturnType<typeof fixture>>, id: string, holdId: string) {
  const db = openWorkspaceDb(f.dataRoot, id);
  try {
    applyScopedMigrations(db);
    db.sqlite
      .prepare(
        `INSERT INTO evidence_bundles (
          evidence_bundle_id, workspace_id, thread_id, goal_id, turn_id,
          launch_id, backend_type, source_kind, summary,
          raw_evidence_refs_json, redacted_evidence_refs_json, content_digests_json,
          retention_class, sensitivity_class, import_status, required_features_json, created_at
        ) VALUES (?, ?, NULL, NULL, NULL, NULL, NULL, 'test', 'Legal hold', '[]', '[]', '[]', 'legal-hold', 'product-safe', 'verified', '[]', ?)`
      )
      .run(holdId, id, new Date().toISOString());
  } finally {
    db.sqlite.close();
  }
}

function captureRecordIds(path: string) {
  const db = new Database(path, { readonly: true, fileMustExist: true });
  try {
    return db
      .prepare('SELECT capture_id, state FROM workspace_capture_records ORDER BY capture_id')
      .all();
  } finally {
    db.close();
  }
}

async function createGoal(
  f: Awaited<ReturnType<typeof fixture>>,
  id = workspaceId,
  intent = 'U1 live Goal'
) {
  const created = await request(f.app, 'goal.create', {
    workspaceId: id,
    intent,
    requestId: randomUUID(),
  });
  expect(created.status, await created.clone().text()).toBe(200);
  const view = (await created.json()) as {
    goal: { goalId: string; threadId: string; changeRevision: number; disposition: unknown };
  };
  expect(view.goal.disposition).toBeNull();
  return view.goal;
}

async function readGoal(
  f: Awaited<ReturnType<typeof fixture>>,
  goal: { workspaceId?: string; threadId: string; goalId: string },
  id = workspaceId
) {
  const response = await request(f.app, 'goal.read', {
    workspaceId: goal.workspaceId ?? id,
    threadId: goal.threadId,
    goalId: goal.goalId,
  });
  expect(response.status, await response.clone().text()).toBe(200);
  return (await response.json()) as {
    goal: { disposition: unknown } | null;
    tasks: Array<{ turns: Array<{ status: string }> }>;
  };
}

async function retainIncarnationLease(
  f: Awaited<ReturnType<typeof fixture>>,
  input: { suffix: string; bindingRef: string; submittedOnly?: true }
) {
  const thread = await f.store.createThread(workspaceId, `U1 drain ${input.suffix}`);
  const turn = await f.store.createTurn(workspaceId, thread.id, `Terminal input ${input.suffix}`, {
    kind: 'user',
    id: f.ownerId,
  });
  await f.store.completeTurn(turn.id, {
    status: 'failed',
    completedAt: new Date().toISOString(),
  });
  const timestamp = new Date().toISOString();
  const now = () => timestamp;
  const entry = createSchedulerAdmissionEntry(f.coreDb, {
    backendId: 'nanohost',
    queueEntryId: `queue_u1_${input.suffix}`,
    triggerActor: { kind: 'user', id: f.ownerId },
    workspaceId,
    threadId: thread.id,
    turnId: turn.id,
    inputRef: schedulerFixtureInput(workspaceId, turn.id, 'U1 drain fixture'),
    requestedAgentId: 'agent_codex_host',
    now,
  });
  const attemptId = testEntityId('attempt', `u1_lease_${input.suffix}`);
  const launchId = testEntityId('launch', `u1_session_${input.suffix}`);
  const packageSnapshotId = `package_u1_${input.suffix}`;
  if (input.submittedOnly) {
    // U1-F4-ORACLE exercises W5 with a submitted attempt and no live Native rows.
    createSchedulerExecutionAttempt(f.coreDb, { entry, attemptId, preparationInput: {}, now });
    bindSchedulerExecutionAttemptSession(f.coreDb, { attemptId, launchId, now });
    finalizeSchedulerExecutionAttemptInput(f.coreDb, {
      attemptId,
      inputRef: packageSnapshotId,
      bindingRef: input.bindingRef,
      now,
    });
    retainPreparedTestNanoHostSubmission(f.coreDb, {
      admission: entry,
      attemptId,
      targetId: `test-target-${turn.id}`,
      generation: '1',
      observedAt: timestamp,
      exclusionRefs: [],
    });
    return { attempt: requireSchedulerExecutionAttempt(f.coreDb, attemptId), thread, turn };
  }
  const attempt = await submitTestNanoHostWorkerLease(
    f.coreDb,
    entry,
    input.bindingRef,
    {
      launchId,
      packageSnapshotId,
      workerControlTokenHash: createHash('sha256').update(`${input.suffix}:control`).digest('hex'),
      workerInferenceTokenHash: createHash('sha256')
        .update(`${input.suffix}:inference`)
        .digest('hex'),
      workerCapabilityTokenHash: createHash('sha256')
        .update(`${input.suffix}:capability`)
        .digest('hex'),
    },
    {
      attemptId,
      exclusionRefs: [],
    }
  );
  return { attempt, thread, turn };
}

async function closeIncarnationLease(
  f: Awaited<ReturnType<typeof fixture>>,
  input: { suffix: string; turnId: string }
) {
  const attemptId = testEntityId('attempt', `u1_lease_${input.suffix}`);
  const closing = markSchedulerExecutionAttemptClosing(f.coreDb, {
    attemptId,
    cause: 'turn-failed',
    outcomeRef: `turn:${input.turnId}:failed`,
  });
  const correlation = schedulerExecutionCorrelation(closing);
  const proof = {
    terminalHandoff: true,
    output: true,
    evidence: true,
    outsideWorkspaceCollection: true,
    integrationDrain: true,
    routesRevoked: true,
  } as const;
  const released = await new SimulatedTurnExecutor({ coreDb: f.coreDb }).release({
    ...correlation,
    proof,
  });
  closeSchedulerExecutionAttemptWithFence(f.coreDb, {
    correlation,
    proof,
    fenceRef: released.fenceRef!,
  });
  const physicalCleanedAt = new Date().toISOString();
  await mutateAdmittedTestNanoHost(f.coreDb, (sqlite) => {
    const result = sqlite
      .prepare(
        'UPDATE worker_backend_sessions SET state = ?, physical_cleaned_at = ? WHERE attempt_id = ?'
      )
      .run('cleaned', physicalCleanedAt, attemptId);
    if (result.changes !== 1)
      throw new Error('U1 fixture is missing its admitted backend session.');
  });
}

describe('U1 Workspace lifecycle contract witnesses', () => {
  it('[C-W4] refuses an archive with a live Sandbox after its Turn ended', async () => {
    const f = await fixture();
    const { attempt, turn } = await retainIncarnationLease(f, {
      suffix: 'r2_terminal_turn',
      bindingRef: 'sandbox_u1_r2_terminal_turn',
    });
    expect(f.store.getTurnById(turn.id).status).toBe('failed');
    const response = await archiveWorkspace(f);
    expect(response.status, await response.clone().text()).toBe(409);
    expect(await response.json()).toMatchObject({
      code: 'workspace_lifecycle_conflict',
      details: { children: expect.arrayContaining([`sandbox:${attempt.attemptId}`]) },
    });
    expectRegistryStatus(f.coreDb, workspaceId, 'active');
  }, 120_000);

  it('[C-W1] reports a blocked Task with a completed length-limited Turn', async () => {
    const f = await fixture();
    const thread = await f.store.createThread(workspaceId, 'U1 blocked Task census');
    const command = 'task.start';
    const requestId = randomUUID();
    const createdAt = new Date().toISOString();
    const scope = { workspaceId, threadId: thread.id, actorId: f.ownerId };
    const requestKey = commandRequestKey(command, requestId, scope);
    const prompt = 'U1 Task exceeds the length limit';
    const turnId = deriveEntityId('tu', { command, requestId, ...scope });
    const turn = await f.store.createTurn(
      workspaceId,
      thread.id,
      prompt,
      { kind: 'user', id: f.ownerId },
      null,
      {
        turnId,
        agentId: 'agent_codex_host',
        executorKind: 'worker',
        commandReceipt: {
          key: requestKey,
          command,
          requestId,
          scope,
          inputHash: commandInputHash({ input: prompt }),
          responseKind: 'turn',
          createdAt,
          expiresAt: commandRequestExpiresAt(createdAt),
        },
      }
    );
    await f.store.createItem({
      id: deriveEntityId('it', ['task-user', turn.id]),
      type: 'user-message',
      owner: turn.owner,
      threadId: turn.threadId,
      turnId: turn.id,
      actor: turn.triggerActor,
      createdAt,
      completedAt: createdAt,
      status: 'completed',
      text: prompt,
    });
    await f.store.completeTurn(
      turn.id,
      { status: 'completed', completedAt: new Date().toISOString() },
      { stopReason: 'length' }
    );
    expect(f.store.getTurnById(turn.id).status).toBe('completed');
    expect(f.store.getTurnEvents(turn.id)).toContainEqual(
      expect.objectContaining({
        event: 'turn.completed',
        data: expect.objectContaining({ stopReason: 'length' }),
      })
    );
    const replay = await request(f.app, command, {
      workspaceId,
      threadId: thread.id,
      input: prompt,
      requestId,
    });
    expect(replay.status, await replay.clone().text()).toBe(202);
    expect(await replay.json()).toMatchObject({
      state: 'blocked',
      turn: { id: turn.id, status: 'completed' },
    });
    const db = openWorkspaceReadDb(f.dataRoot, workspaceId);
    try {
      const agentScopeKey = JSON.stringify([
        workspaceId,
        1,
        'task',
        JSON.stringify([workspaceId, 1, requestKey]),
      ]);
      expect(readWorkspaceDrainCensus(db)).toEqual([`agent:${agentScopeKey}`, `task:${turn.id}`]);
    } finally {
      db.sqlite.close();
    }
  }, 120_000);

  it('[C-W1] refuses a current blocked Task and admits its later completed outcome', async () => {
    const f = await fixture();
    const thread = await f.store.createThread(workspaceId, 'U1 Task continuation');
    const actor = { kind: 'user', id: f.ownerId } as const;
    const blocked = await f.store.createTurn(workspaceId, thread.id, 'Initial Task', actor);
    const admittedAt = new Date().toISOString();
    await f.store.createItem({
      id: deriveEntityId('it', ['task-user', blocked.id]),
      type: 'user-message',
      owner: blocked.owner,
      threadId: thread.id,
      turnId: blocked.id,
      actor,
      createdAt: admittedAt,
      completedAt: admittedAt,
      status: 'completed',
      text: 'Initial Task',
    });
    await f.store.completeTurn(
      blocked.id,
      { status: 'completed', completedAt: new Date().toISOString() },
      { stopReason: 'budget_exhausted' }
    );
    const blockedCapture = await captureBackup(f);
    const refusedArchive = await archiveWorkspace(f);
    expect(refusedArchive.status, await refusedArchive.clone().text()).toBe(409);
    expect(await refusedArchive.json()).toMatchObject({
      details: { children: [`task:${blocked.id}`] },
    });

    const resumed = await f.store.createTurn(workspaceId, thread.id, 'User continuation', actor);
    await f.store.completeTurn(
      resumed.id,
      { status: 'completed', completedAt: new Date().toISOString() },
      { stopReason: 'completed' }
    );
    const completedCapture = await captureBackup(f);
    await expectLifecycleResponse(await archiveWorkspace(f), 'archived');
    const before = generationFact(f.coreDb, workspaceId);
    const restore = (backupId: string) =>
      request(f.app, 'workspace.backup-restore', {
        workspaceId,
        backupId,
        requestId: randomUUID(),
        acknowledgeLostSafety: false,
      });
    const refusedRestore = await restore(blockedCapture.backupId);
    expect(refusedRestore.status, await refusedRestore.clone().text()).toBe(409);
    expectRegistryStatus(f.coreDb, workspaceId, 'archived');
    expect(generationFact(f.coreDb, workspaceId)).toEqual(before);

    const admitted = await restore(completedCapture.backupId);
    expect(admitted.status, await admitted.clone().text()).toBe(200);
    expectRegistryStatus(f.coreDb, workspaceId, 'active');
    expect(generationFact(f.coreDb, workspaceId).generation).toBe(
      (before.generation as number) + 1
    );
    expect(f.store.listThreadTurns(workspaceId, thread.id).map((turn) => turn.id)).toEqual([
      blocked.id,
      resumed.id,
    ]);
  }, 120_000);

  it('[C-W1,W7] a deciding-step restore refusal does not occupy the next restore or its exact replay', async () => {
    const f = await fixture();
    const thread = await f.store.createThread(workspaceId, 'U1 W7 deciding key');
    const actor = { kind: 'user', id: f.ownerId } as const;
    const blocked = await f.store.createTurn(workspaceId, thread.id, 'Blocked Task', actor);
    const admittedAt = new Date().toISOString();
    await f.store.createItem({
      id: deriveEntityId('it', ['task-user', blocked.id]),
      type: 'user-message',
      owner: blocked.owner,
      threadId: thread.id,
      turnId: blocked.id,
      actor,
      createdAt: admittedAt,
      completedAt: admittedAt,
      status: 'completed',
      text: 'Blocked Task',
    });
    await f.store.completeTurn(
      blocked.id,
      { status: 'completed', completedAt: new Date().toISOString() },
      { stopReason: 'budget_exhausted' }
    );
    const refusedCapture = await captureBackup(f);
    const resumed = await f.store.createTurn(workspaceId, thread.id, 'Completed Task', actor);
    await f.store.completeTurn(
      resumed.id,
      { status: 'completed', completedAt: new Date().toISOString() },
      { stopReason: 'completed' }
    );
    const validCapture = await captureBackup(f);
    await expectLifecycleResponse(await archiveWorkspace(f), 'archived');
    const before = generationFact(f.coreDb, workspaceId);
    const restore = (backupId: string, requestId: string) =>
      request(f.app, 'workspace.backup-restore', {
        workspaceId,
        backupId,
        requestId,
        acknowledgeLostSafety: false,
      });

    const refused = await restore(refusedCapture.backupId, randomUUID());
    expect(refused.status, await refused.clone().text()).toBe(409);
    expectRegistryStatus(f.coreDb, workspaceId, 'archived');
    expect(generationFact(f.coreDb, workspaceId)).toEqual(before);

    const validRequestId = randomUUID();
    const admitted = await restore(validCapture.backupId, validRequestId);
    expect(admitted.status, await admitted.clone().text()).toBe(200);
    const admittedBody = await admitted.json();
    expectRegistryStatus(f.coreDb, workspaceId, 'active');
    const restored = generationFact(f.coreDb, workspaceId);
    expect(restored.generation).toBe((before.generation as number) + 1);

    const replay = await restore(validCapture.backupId, validRequestId);
    expect(replay.status, await replay.clone().text()).toBe(200);
    expect(await replay.json()).toEqual(admittedBody);
    expectRegistryStatus(f.coreDb, workspaceId, 'active');
    expect(generationFact(f.coreDb, workspaceId)).toEqual(restored);
  }, 120_000);

  it('[C-W1,W8] carries a quarantine legal hold added after capture into the restored generation', async () => {
    const f = await fixture();
    const captured = await captureBackup(f);
    const timestamp = new Date().toISOString();
    const storageRef = 'evidence/quarantine/u1-retained.bin';
    const retainedPath = join(f.dataRoot, 'workspaces', workspaceId, storageRef);
    mkdirSync(dirname(retainedPath), { recursive: true });
    const bytes = Buffer.from([0, 42, 255]);
    writeFileSync(retainedPath, bytes);
    await shutdownControlStoreWorkerClient();
    const db = openWorkspaceDb(f.dataRoot, workspaceId);
    const hold: WorkspaceQuarantineRecord = {
      id: 'u1_quarantine_hold',
      workspaceId,
      lifecycleRecordIds: [],
      failureKind: 'schema_failure',
      storageRef,
      retentionClass: 'legal-hold',
      requiredHumanDecision: 'Release legal hold.',
      resolution: 'pending',
      createdAt: timestamp,
      updatedAt: timestamp,
      resolvedAt: null,
    };
    try {
      recordWorkspaceQuarantineRecord(db, hold);
    } finally {
      db.sqlite.close();
    }
    await reopenAdmittedTestNanoHost(f.coreDb);
    await expectLifecycleResponse(await archiveWorkspace(f), 'archived');
    const prior = generationFact(f.coreDb, workspaceId).generation;
    const restored = await request(f.app, 'workspace.backup-restore', {
      workspaceId,
      backupId: captured.backupId,
      requestId: randomUUID(),
      acknowledgeLostSafety: false,
    });
    expect(restored.status, await restored.clone().text()).toBe(200);
    expect(generationFact(f.coreDb, workspaceId).generation).toBe((prior as number) + 1);
    const successor = openWorkspaceReadDb(f.dataRoot, workspaceId);
    try {
      expect(listWorkspaceQuarantineRecords(successor, workspaceId)).toEqual([hold]);
    } finally {
      successor.sqlite.close();
    }
    expect(readFileSync(retainedPath)).toEqual(bytes);
    const denied = await archiveWorkspace(f, workspaceId, true);
    expect(denied.status, await denied.clone().text()).toBe(409);
    expect((await denied.json()).code).toBe('workspace_deletion_blocked');
    expectRegistryStatus(f.coreDb, workspaceId, 'active');
  }, 120_000);

  it('[C-L0] live backup of an Active Workspace is a snapshot read and stays available', async () => {
    const f = await fixture();
    const captured = await captureBackup(f);
    const created = await request(f.app, 'thread.create', {
      workspaceId,
      name: 'Post-capture active write',
      visibility: 'workspace',
      requestId: randomUUID(),
    });
    expect(created.status, await created.clone().text()).toBe(200);
    const fresh = (await created.json()) as { id: string };
    const downloadAfterWrite = await request(f.app, 'workspace.backup-download', {
      workspaceId,
      backupId: captured.backupId,
    });
    expect(downloadAfterWrite.status, await downloadAfterWrite.clone().text()).toBe(200);
    const filesAfterWrite = archiveFiles(Buffer.from(await downloadAfterWrite.arrayBuffer()));
    const database = filesAfterWrite.get('db/workspace.sqlite');
    expect(database).toBeDefined();
    const records = backupThreadRecords(f, database!);
    expect(records.map((row) => row.id)).toContain(DEMO_THREAD_ID);
    expect(records.map((row) => row.id)).not.toContain(fresh.id);
    const read = await request(f.app, 'workspace.read', { workspaceId });
    expect(read.status, await read.clone().text()).toBe(200);
    expect(f.store.getThread(workspaceId, fresh.id).name).toBe('Post-capture active write');
  }, 120_000);

  it('[C-L0] identical Workspace blobs use distinct Workspace namespaces without cross-scope deduplication', async () => {
    const f = await fixture();
    const sibling = await createSibling(f, 'U1 scoped blob sibling');
    const content = Buffer.from(
      'U1 scoped immutable bytes: exactly shared, never cross-deduplicated.'
    );
    const digest = createHash('sha256').update(content).digest('hex');
    for (const [id, suffix] of [
      [workspaceId, 'primary'],
      [sibling.id, 'sibling'],
    ] as const) {
      const sourceId = allocateEntityId('ks');
      const timestamp = new Date().toISOString();
      await captureWorkspaceSourceFixture({
        dataRoot: f.dataRoot,
        store: f.store,
        coreDb: f.coreDb,
        userId: f.ownerId,
        content,
        source: {
          id: sourceId,
          workspaceId: id,
          kind: 'document',
          title: `U1 scoped bytes ${suffix}`,
          uri: null,
          contentDigest: `sha256:${digest}`,
          originatingThreadId: null,
          originatingTurnId: null,
          originatingFileId: null,
          capturedAt: timestamp,
          createdAt: timestamp,
          updatedAt: timestamp,
        },
      });
      await captureBackup(f, id);
      const objectPath = join(f.dataRoot, 'server/backups/workspaces', id, 'objects', digest);
      expect(existsSync(objectPath)).toBe(true);
      expect(readFileSync(objectPath)).toEqual(content);
    }
    expect(
      existsSync(join(f.dataRoot, 'server/backups/workspaces', workspaceId, 'objects', digest))
    ).toBe(true);
    expect(
      existsSync(join(f.dataRoot, 'server/backups/workspaces', sibling.id, 'objects', digest))
    ).toBe(true);
    expect(existsSync(join(f.dataRoot, 'server/backups/objects', digest))).toBe(false);
  }, 120_000);

  u1TargetWitness(
    '[C-W4,W5,W6,W8] Active delete is refused, archive drains at the gate, unarchive reopens, and archived delete succeeds',
    async () => {
      const f = await fixture();
      const sibling = await createSibling(f, 'U1 lifecycle sibling control');
      const before = lifecycleAuthority(f);
      const siblingBefore = lifecycleAuthority(f, sibling.id);
      const directDelete = await request(f.app, 'workspace.delete', {
        workspaceId,
        confirmation: `permanently-delete-workspace:${workspaceId}:1`,
        expectedRegistryRevision: 1,
        requestId: randomUUID(),
      });
      const directDeleteText = await directDelete.clone().text();
      expect(directDelete.status, directDeleteText).toBe(409);
      expect(directDeleteText).toContain('workspace.archive');
      expect(directDeleteText).toContain('deleteAfter');
      expect(lifecycleAuthority(f)).toEqual(before);
      const recordEdit = await request(f.app, 'workspace.update', {
        workspaceId,
        status: 'archived',
        requestId: randomUUID(),
      });
      expect(recordEdit.status, await recordEdit.clone().text()).toBe(400);
      expect(lifecycleAuthority(f)).toEqual(before);

      const archived = await archiveWorkspace(f);
      await expectLifecycleResponse(archived, 'archived');
      expectRegistryStatus(f.coreDb, workspaceId, 'archived');
      const blockedWrite = await request(f.app, 'thread.create', {
        workspaceId,
        name: 'Archived write must be fenced',
        visibility: 'workspace',
        requestId: randomUUID(),
      });
      expect(blockedWrite.status).toBe(409);

      const unarchived = await unarchiveWorkspace(f);
      expect(unarchived.status, await unarchived.clone().text()).toBe(200);
      expectRegistryStatus(f.coreDb, workspaceId, 'active');
      const reopenedWrite = await request(f.app, 'thread.create', {
        workspaceId,
        name: 'Unarchived write control',
        visibility: 'workspace',
        requestId: randomUUID(),
      });
      expect(reopenedWrite.status, await reopenedWrite.clone().text()).toBe(200);

      const archivedAgain = await archiveWorkspace(f);
      await expectLifecycleResponse(archivedAgain, 'archived');
      expectRegistryStatus(f.coreDb, workspaceId, 'archived');
      const revision = registryFact(f.coreDb, workspaceId)!.revision;
      const deleted = await request(f.app, 'workspace.delete', {
        workspaceId,
        confirmation: `permanently-delete-workspace:${workspaceId}:${revision}`,
        expectedRegistryRevision: revision,
        requestId: randomUUID(),
      });
      expect(deleted.status, await deleted.clone().text()).toBe(200);
      expectRegistryStatus(f.coreDb, workspaceId, 'deleted');
      expect(lifecycleAuthority(f, sibling.id)).toEqual(siblingBefore);
    },
    120_000
  );

  u1TargetWitness(
    '[C-W4,W5,W8] archive with deleteAfter deletes an empty Active Workspace while deleteAfter false keeps it Archived',
    async () => {
      const f = await fixture();
      const chainedTarget = await createSibling(f, 'U1 chained archive delete');
      const archiveOnly = await createSibling(f, 'U1 archive only control');
      const chained = await archiveWorkspace(f, chainedTarget.id, true);
      await expectLifecycleResponse(chained, 'deleted');
      expectRegistryStatus(f.coreDb, chainedTarget.id, 'deleted');
      const kept = await archiveWorkspace(f, archiveOnly.id, false);
      await expectLifecycleResponse(kept, 'archived');
      expectRegistryStatus(f.coreDb, archiveOnly.id, 'archived');
      expect(f.store.getWorkspace(archiveOnly.id)).toBeDefined();
      const archivedWrite = await request(f.app, 'thread.create', {
        workspaceId: archiveOnly.id,
        name: 'Archived control write',
        visibility: 'workspace',
        requestId: randomUUID(),
      });
      expect(archivedWrite.status).toBe(409);
    },
    120_000
  );

  u1TargetWitness(
    '[C-W7,W1,L0] restore-over starts only from Archived and publishes a fresh generation with the source bytes',
    async () => {
      const f = await fixture();
      const beforeRestore = lifecycleAuthority(f);
      const sourceContent = 'U1 exact restore source bytes\nsecond line\n';
      const sourceId = allocateEntityId('ks');
      const sourceTimestamp = new Date().toISOString();
      const sourceDigest = createHash('sha256').update(sourceContent).digest('hex');
      await captureWorkspaceSourceFixture({
        dataRoot: f.dataRoot,
        store: f.store,
        coreDb: f.coreDb,
        userId: f.ownerId,
        content: sourceContent,
        source: {
          id: sourceId,
          workspaceId,
          kind: 'document',
          title: 'U1 exact restore bytes',
          uri: null,
          contentDigest: `sha256:${sourceDigest}`,
          originatingThreadId: null,
          originatingTurnId: null,
          originatingFileId: null,
          capturedAt: sourceTimestamp,
          createdAt: sourceTimestamp,
          updatedAt: sourceTimestamp,
        },
      });
      const captured = await captureBackup(f);
      const postCapture = await f.store.createThread(
        workspaceId,
        'Post-capture bytes must be replaced'
      );
      const activeRestore = await request(f.app, 'workspace.backup-restore', {
        workspaceId,
        backupId: captured.backupId,
        requestId: randomUUID(),
        acknowledgeLostSafety: false,
      });
      expect(activeRestore.status, await activeRestore.clone().text()).toBe(409);
      expect(f.store.getThread(workspaceId, postCapture.id)).toBeDefined();
      expect(lifecycleAuthority(f).registry).toEqual(beforeRestore.registry);

      const archived = await archiveWorkspace(f);
      await expectLifecycleResponse(archived, 'archived');
      expectRegistryStatus(f.coreDb, workspaceId, 'archived');
      const predecessor = generationFact(f.coreDb, workspaceId);
      expect(predecessor).toEqual({ column: true, generation: expect.any(Number) });
      const restore = await request(f.app, 'workspace.backup-restore', {
        workspaceId,
        backupId: captured.backupId,
        requestId: randomUUID(),
        acknowledgeLostSafety: false,
      });
      expect(restore.status, await restore.clone().text()).toBe(200);
      const successor = generationFact(f.coreDb, workspaceId);
      expect(successor.column).toBe(true);
      expect(successor.generation).toBe((predecessor.generation as number) + 1);
      expectRegistryStatus(f.coreDb, workspaceId, 'active');
      expect(f.store.listThreads(workspaceId).map((thread) => thread.id)).toContain(DEMO_THREAD_ID);
      expect(f.store.listThreads(workspaceId).map((thread) => thread.id)).not.toContain(
        postCapture.id
      );
      const restoredSource = await readWorkspaceSourceFixture({
        dataRoot: f.dataRoot,
        store: f.store,
        coreDb: f.coreDb,
        userId: f.ownerId,
        workspaceId,
        sourceId,
      });
      expect(restoredSource).toEqual({ status: 'ok', value: sourceContent });
      const generationPath = join(
        f.dataRoot,
        'workspaces',
        workspaceId,
        'db',
        `ws_${workspaceId}.gen_${successor.generation}.sqlite`
      );
      expect(existsSync(generationPath)).toBe(true);
      const backupDatabase = captured.files.get('db/workspace.sqlite')!;
      expect(fileThreadRecords(generationPath)).toEqual(backupThreadRecords(f, backupDatabase));
    },
    120_000
  );

  u1TargetWitness(
    '[C-W5] archive checkpoints WAL-only rows before Archived and a checkpoint failure stays Archiving',
    async () => {
      const f = await fixture();
      const positive = await createSibling(f, 'U1 archive WAL positive');
      const negative = await createSibling(f, 'U1 archive WAL negative');
      const positiveDb = workspaceDbPath(f, positive.id);
      const created = await request(f.app, 'thread.create', {
        workspaceId: positive.id,
        name: 'WAL-only archived row',
        visibility: 'workspace',
        requestId: randomUUID(),
      });
      expect(created.status, await created.clone().text()).toBe(200);
      const thread = (await created.json()) as { id: string };
      expect(mainFileThreadIds(f, positiveDb)).not.toContain(thread.id);
      expect(lstatSync(`${positiveDb}-wal`).size).toBeGreaterThan(32);
      const archived = await archiveWorkspace(f, positive.id);
      await expectLifecycleResponse(archived, 'archived');
      expectRegistryStatus(f.coreDb, positive.id, 'archived');
      expect(existsSync(`${positiveDb}-wal`)).toBe(false);
      expect(existsSync(`${positiveDb}-shm`)).toBe(false);
      expect(fileThreadRecords(positiveDb).map((row) => row.id)).toContain(thread.id);

      const negativeDb = workspaceDbPath(f, negative.id);
      const negativeWrite = await request(f.app, 'thread.create', {
        workspaceId: negative.id,
        name: 'Checkpoint failure retained row',
        visibility: 'workspace',
        requestId: randomUUID(),
      });
      expect(negativeWrite.status, await negativeWrite.clone().text()).toBe(200);
      const negativeThread = (await negativeWrite.json()) as { id: string };
      const blockingReader = new Database(negativeDb, { readonly: true, fileMustExist: true });
      try {
        blockingReader.exec('BEGIN');
        blockingReader.prepare('SELECT count(*) FROM control_threads').get();
        const failed = await archiveWorkspace(f, negative.id);
        await expectLifecycleResponse(failed, 'archiving');
        expectRegistryStatus(f.coreDb, negative.id, 'archiving');
        expect(fileThreadRecords(negativeDb).map((row) => row.id)).toContain(negativeThread.id);
      } finally {
        if (blockingReader.inTransaction) blockingReader.exec('COMMIT');
        blockingReader.close();
      }
    },
    120_000
  );

  u1TargetWitness(
    '[C-W8] interrupted deletion resumes reaping from Deleted without a writable reopen or Active regression',
    async () => {
      const f = await fixture();
      const target = await createSibling(f, 'U1 interrupted deletion target');
      const sibling = await createSibling(f, 'U1 interrupted deletion sibling');
      const siblingBefore = lifecycleAuthority(f, sibling.id);
      const archived = await archiveWorkspace(f, target.id);
      await expectLifecycleResponse(archived, 'archived');
      expectRegistryStatus(f.coreDb, target.id, 'archived');
      const revision = registryFact(f.coreDb, target.id)!.revision;
      const targetRoot = join(f.dataRoot, 'workspaces', target.id);
      const parent = join(f.dataRoot, 'workspaces');
      chmodDirectoryTree(targetRoot, 0o555);
      chmodSync(parent, 0o555);
      let deleted: Awaited<ReturnType<typeof request>>;
      try {
        deleted = await request(f.app, 'workspace.delete', {
          workspaceId: target.id,
          confirmation: `permanently-delete-workspace:${target.id}:${revision}`,
          expectedRegistryRevision: revision,
          requestId: randomUUID(),
        });
        expect(deleted.status, await deleted.clone().text()).toBe(200);
        expectRegistryStatus(f.coreDb, target.id, 'deleted');
        await shutdownControlStoreWorkerClient();
      } finally {
        chmodSync(parent, 0o755);
        chmodDirectoryTree(targetRoot, 0o755);
      }

      const targetDb = workspaceDbPath(f, target.id);
      const originalPost = Worker.prototype.postMessage;
      const opens: unknown[] = [];
      const posts = vi.spyOn(Worker.prototype, 'postMessage').mockImplementation(function (
        this: Worker,
        ...args: Parameters<Worker['postMessage']>
      ) {
        const [message] = args as [{ operation?: string; path?: string }];
        if (message?.operation === 'open' && message.path === targetDb) opens.push(message);
        return originalPost.apply(this, args);
      });
      try {
        const nanoHostStorage = await reopenAdmittedTestNanoHost(f.coreDb);
        const restarted = createAppWithLocalIdentity({
          mode: 'local',
          dataRoot: f.dataRoot,
          store: new FsStore({ dataRoot: f.dataRoot }),
          coreDb: f.coreDb,
          turnExecutor: new SimulatedTurnExecutor({ coreDb: f.coreDb }),
          fileAdmission: f.fileAdmission,
          nanoHostStorage,
          releaseIdentity: { releaseTag: 'v0.1.0-rc.11', sourceCommit: '1'.repeat(40) },
        });
        const read = await request(restarted, 'workspace.read', { workspaceId: target.id });
        expect(read.status).not.toBe(200);
        expectRegistryStatus(f.coreDb, target.id, 'deleted');
        expect(lifecycleStateFact(f.coreDb, target.id).state).not.toBe('active');
        expect(existsSync(targetRoot)).toBe(false);
        expect(opens).toEqual([]);
        expect(lifecycleAuthority(f, sibling.id)).toEqual(siblingBefore);
      } finally {
        posts.mockRestore();
      }
    },
    120_000
  );

  u1FixWitness(
    '[C-W8] legal-hold and Personal Workspace delete refused (explicit and chained) (F1)',
    async () => {
      const f = await fixture();
      const legalExplicit = await createSibling(f, 'U1 legal hold explicit');
      const legalChained = await createSibling(f, 'U1 legal hold chained');
      await shutdownControlStoreWorkerClient();
      insertLegalHold(f, legalExplicit.id, 'ev_u1_explicit_hold');
      insertLegalHold(f, legalChained.id, 'ev_u1_chained_hold');
      await reopenAdmittedTestNanoHost(f.coreDb);

      const archived = await archiveWorkspace(f, legalExplicit.id);
      await expectLifecycleResponse(archived, 'archived');
      const explicitRevision = registryFact(f.coreDb, legalExplicit.id)!.revision;
      const explicitDelete = await request(f.app, 'workspace.delete', {
        workspaceId: legalExplicit.id,
        confirmation: `permanently-delete-workspace:${legalExplicit.id}:${explicitRevision}`,
        expectedRegistryRevision: explicitRevision,
        requestId: randomUUID(),
      });
      expect(explicitDelete.status, await explicitDelete.clone().text()).toBe(409);
      expect((await explicitDelete.json()).code).toBe('workspace_deletion_blocked');
      expectRegistryStatus(f.coreDb, legalExplicit.id, 'archived');
      expect(existsSync(join(f.dataRoot, 'workspaces', legalExplicit.id))).toBe(true);

      const chainedLegal = await archiveWorkspace(f, legalChained.id, true);
      expect(chainedLegal.status, await chainedLegal.clone().text()).toBe(409);
      expect(existsSync(join(f.dataRoot, 'workspaces', legalChained.id))).toBe(true);
      expect(lifecycleStateFact(f.coreDb, legalChained.id).state).not.toBe('deleted');

      await ensureUserQuickChatWorkspace({ coreDb: f.coreDb, store: f.store, userId: f.ownerId });
      const personalId = quickChatWorkspaceIdForUser(f.ownerId, f.dataRoot);
      const personalArchive = await archiveWorkspace(f, personalId);
      await expectLifecycleResponse(personalArchive, 'archived');
      const personalRevision = registryFact(f.coreDb, personalId)!.revision;
      const personalDelete = await request(f.app, 'workspace.delete', {
        workspaceId: personalId,
        confirmation: `permanently-delete-workspace:${personalId}:${personalRevision}`,
        expectedRegistryRevision: personalRevision,
        requestId: randomUUID(),
      });
      expect(personalDelete.status, await personalDelete.clone().text()).toBe(409);
      expect(existsSync(join(f.dataRoot, 'workspaces', personalId))).toBe(true);
      const personalReopen = await unarchiveWorkspace(f, personalId);
      await expectLifecycleResponse(personalReopen, 'active');
      const chainedPersonal = await archiveWorkspace(f, personalId, true);
      expect(chainedPersonal.status, await chainedPersonal.clone().text()).toBe(409);
      expect(existsSync(join(f.dataRoot, 'workspaces', personalId))).toBe(true);
      expect(lifecycleStateFact(f.coreDb, personalId).state).not.toBe('deleted');

      const ordinary = await createSibling(f, 'U1 ordinary destructive control');
      const ordinaryDelete = await archiveWorkspace(f, ordinary.id, true);
      await expectLifecycleResponse(ordinaryDelete, 'deleted');
      expect(existsSync(join(f.dataRoot, 'workspaces', ordinary.id))).toBe(false);
    },
    120_000
  );

  u1FixWitness(
    '[C-W4/W6/W9] ordinary member cannot archive, unarchive or chain delete, owner can (F3)',
    async () => {
      const f = await fixture();
      const memberId = testEntityId('usr', 'u1_lifecycle_member');
      const target = await createSibling(f, 'U1 lifecycle authority target');
      const chain = await createSibling(f, 'U1 lifecycle chain authority target');
      insertActiveMember(f, target.id, memberId);
      insertActiveMember(f, chain.id, memberId);
      const memberApp = operationActorApp(f, { kind: 'session', userId: memberId });
      const asMember = (operation: string, input: Record<string, unknown>) =>
        request(memberApp, operation, input);

      const memberArchive = await asMember('workspace.archive', {
        workspaceId: target.id,
        requestId: randomUUID(),
      });
      expect(memberArchive.status, await memberArchive.clone().text()).toBe(403);
      expectRegistryStatus(f.coreDb, target.id, 'active');
      const memberChain = await asMember('workspace.archive', {
        workspaceId: chain.id,
        deleteAfter: true,
        requestId: randomUUID(),
      });
      expect(memberChain.status, await memberChain.clone().text()).toBe(403);
      expectRegistryStatus(f.coreDb, chain.id, 'active');

      const ownerArchive = await archiveWorkspace(f, target.id);
      await expectLifecycleResponse(ownerArchive, 'archived');
      const memberUnarchive = await asMember('workspace.unarchive', {
        workspaceId: target.id,
        requestId: randomUUID(),
      });
      expect(memberUnarchive.status, await memberUnarchive.clone().text()).toBe(403);
      expectRegistryStatus(f.coreDb, target.id, 'archived');
      const ownerUnarchive = await unarchiveWorkspace(f, target.id);
      await expectLifecycleResponse(ownerUnarchive, 'active');

      const cancelling = await createSibling(f, 'U1 archive cancellation authority target');
      insertActiveMember(f, cancelling.id, memberId);
      await request(f.app, 'thread.create', {
        workspaceId: cancelling.id,
        name: 'WAL-only archive cancellation row',
        visibility: 'workspace',
        requestId: randomUUID(),
      });
      const cancellingDb = workspaceDbPath(f, cancelling.id);
      const blockingReader = new Database(cancellingDb, { readonly: true, fileMustExist: true });
      try {
        blockingReader.exec('BEGIN');
        blockingReader.prepare('SELECT count(*) FROM control_threads').get();
        const blockedArchive = await archiveWorkspace(f, cancelling.id);
        await expectLifecycleResponse(blockedArchive, 'archiving');
        const memberCancel = await asMember('workspace.unarchive', {
          workspaceId: cancelling.id,
          requestId: randomUUID(),
        });
        expect(memberCancel.status, await memberCancel.clone().text()).toBe(403);
        expectRegistryStatus(f.coreDb, cancelling.id, 'archiving');
      } finally {
        if (blockingReader.inTransaction) blockingReader.exec('COMMIT');
        blockingReader.close();
      }
      const ownerCancel = await unarchiveWorkspace(f, cancelling.id);
      await expectLifecycleResponse(ownerCancel, 'active');

      const ownerChain = await archiveWorkspace(f, chain.id, true);
      await expectLifecycleResponse(ownerChain, 'deleted');
      expect(existsSync(join(f.dataRoot, 'workspaces', chain.id))).toBe(false);
    },
    120_000
  );

  u1FixWitness(
    '[C-W4] archive with a live Goal ends with the Goal stopped and the Workspace reaching Archived, or archive is refused with 409 and a census; both outcomes pass, a Workspace stuck in Archiving fails (F4)',
    async () => {
      const f = await fixture();
      const goal = await createGoal(f, workspaceId, 'U1 archive drain live Goal');
      const first = await archiveWorkspace(f);
      const firstBody = await first
        .clone()
        .json()
        .catch(() => undefined);
      if (first.status === 409) {
        const text = await first.text();
        expect(text).toMatch(/goal|census|blocker/i);
        expectRegistryStatus(f.coreDb, workspaceId, 'active');
        expect((await readGoal(f, goal)).goal?.disposition).toBeNull();
        return;
      }
      expect(first.status, JSON.stringify(firstBody)).toBe(200);
      let state = (firstBody as { state?: string }).state;
      if (state === 'archiving') {
        const second = await archiveWorkspace(f);
        expect(second.status, await second.clone().text()).toBe(200);
        state = ((await second.json()) as { state: string }).state;
      }
      expect(state).not.toBe('archiving');
      expect(state).toBe('archived');
      expectRegistryStatus(f.coreDb, workspaceId, 'archived');
      const after = await readGoal(f, goal);
      expect(after.goal?.disposition).not.toBeNull();
      for (const status of after.tasks.flatMap((task) => task.turns).map((turn) => turn.status))
        expect(['pending', 'running']).not.toContain(status);
    },
    120_000
  );

  u1FixWitness(
    '[C-W1] restore of a capture that held a now-cancelled Goal never publishes live work (F6)',
    async () => {
      const f = await fixture();
      const goal = await createGoal(f, workspaceId, 'U1 captured then cancelled Goal');
      const captured = await captureUndisposedGoal(f, goal);
      const cancel = await request(f.app, 'goal.cancel', {
        workspaceId,
        threadId: goal.threadId,
        goalId: goal.goalId,
        expectedRevision: goal.changeRevision,
        reason: 'U1 cancellation after capture',
        requestId: randomUUID(),
      });
      expect(cancel.status, await cancel.clone().text()).toBe(200);
      const archived = await archiveWorkspace(f);
      await expectLifecycleResponse(archived, 'archived');
      const restore = await request(f.app, 'workspace.backup-restore', {
        workspaceId,
        backupId: captured.backupId,
        requestId: randomUUID(),
        acknowledgeLostSafety: false,
      });
      expect(restore.status, await restore.clone().text()).toBe(200);
      const restored = await readGoal(f, goal);
      if (restored.goal) expect(restored.goal.disposition).not.toBeNull();
      for (const status of restored.tasks.flatMap((task) => task.turns).map((turn) => turn.status))
        expect(['pending', 'running']).not.toContain(status);
    },
    120_000
  );

  u1FixWitness(
    '[C-W1] replaying a completed restore with the same requestId returns the original result and does not overwrite later work (F7)',
    async () => {
      const f = await fixture();
      const captured = await captureBackup(f);
      const firstArchive = await archiveWorkspace(f);
      await expectLifecycleResponse(firstArchive, 'archived');
      const restoreRequestId = randomUUID();
      const restore = await request(f.app, 'workspace.backup-restore', {
        workspaceId,
        backupId: captured.backupId,
        requestId: restoreRequestId,
        acknowledgeLostSafety: false,
      });
      expect(restore.status, await restore.clone().text()).toBe(200);
      const original = await restore.json();
      expectRegistryStatus(f.coreDb, workspaceId, 'active');
      const laterWrite = await request(f.app, 'thread.create', {
        workspaceId,
        name: 'U1 later work protected from restore replay',
        visibility: 'workspace',
        requestId: randomUUID(),
      });
      expect(laterWrite.status, await laterWrite.clone().text()).toBe(200);
      const later = (await laterWrite.json()) as { id: string };
      const secondArchive = await archiveWorkspace(f);
      await expectLifecycleResponse(secondArchive, 'archived');
      const generationBefore = generationFact(f.coreDb, workspaceId);
      const dbBefore = workspaceDbPath(f, workspaceId);
      expect(fileThreadRecords(dbBefore).map((row) => row.id)).toContain(later.id);

      const replay = await request(f.app, 'workspace.backup-restore', {
        workspaceId,
        backupId: captured.backupId,
        requestId: restoreRequestId,
        acknowledgeLostSafety: false,
      });
      expect(replay.status, await replay.clone().text()).toBe(200);
      expect(await replay.json()).toEqual(original);
      expectRegistryStatus(f.coreDb, workspaceId, 'archived');
      expect(generationFact(f.coreDb, workspaceId)).toEqual(generationBefore);
      expect(fileThreadRecords(dbBefore).map((row) => row.id)).toContain(later.id);
    },
    120_000
  );

  u1FixWitness(
    '[L0] stopped capture of an Archived Workspace writes no row into its DB (F8)',
    async () => {
      const f = await fixture();
      const archived = await archiveWorkspace(f);
      await expectLifecycleResponse(archived, 'archived');
      await shutdownControlStoreWorkerClient();
      const dbPath = workspaceDbPath(f, workspaceId);
      const before = captureRecordIds(dbPath);
      const outputRoot = mkdtempSync(join(tmpdir(), 'openkit-u1-stopped-capture-'));
      mkdirSync(join(outputRoot, 'staging'));
      try {
        const captured = await createWorkspaceBackup({
          source: { kind: 'stopped-data-root', dataRoot: f.dataRoot },
          workspaceId,
          expectedSourceDeploymentId: readDataRootLayoutMarker(f.dataRoot).deploymentId,
          backupId: allocateEntityId('wsbak'),
          purpose: 'backup',
          bundleRoot: join(outputRoot, 'bundle'),
          stagingParent: join(outputRoot, 'staging'),
          admission: new FileStorageAdmission(outputRoot, () => 0n),
          expectedRelease: { version: 'u1-fixture', buildId: 'u1-fixture' },
          supportedDatabaseFormats: WORKSPACE_BACKUP_DATABASE_FORMATS,
        });
        expect(captured.disposition).toBe('sealed');
        expect(captureRecordIds(dbPath)).toEqual(before);
      } finally {
        rmSync(outputRoot, { recursive: true, force: true });
      }
    },
    120_000
  );

  u1TargetWitness(
    '[C-W4,W5,P2] terminal Turns and one closed participant do not prove whole-incarnation quiescence',
    async () => {
      const f = await fixture();
      const closedLease = await retainIncarnationLease(f, {
        suffix: 'closed_member',
        bindingRef: 'sandbox_u1_closed_incarnation',
      });
      await retainIncarnationLease(f, {
        suffix: 'unproved_member',
        bindingRef: 'sandbox_u1_unproved_incarnation',
        submittedOnly: true,
      });
      await closeIncarnationLease(f, {
        suffix: 'closed_member',
        turnId: closedLease.turn.id,
      });
      expect(
        requireSchedulerExecutionAttempt(
          f.coreDb,
          testEntityId('attempt', 'u1_lease_unproved_member')
        ).phase
      ).not.toBe('closed');
      const before = lifecycleAuthority(f);
      const archived = await archiveWorkspace(f);
      await expectLifecycleResponse(archived, 'archiving');
      expectRegistryStatus(f.coreDb, workspaceId, 'archiving');
      expect(f.store.listThreads(workspaceId)).toEqual(before.threads);
      expect(existsSync(join(f.dataRoot, 'workspaces', workspaceId))).toBe(true);
    },
    120_000
  );
});
