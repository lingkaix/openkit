// openkit-test-platform: posix

import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { zstdDecompressSync } from 'node:zlib';
import { WorkspaceSnapshotReportSchema } from '@openkit/app-api-schemas';
import { allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SimulatedTurnExecutor } from '../lib/simulator.js';
import { FsStore } from '../lib/store.js';
import {
  closeSchedulerExecutionAttemptWithFence,
  markSchedulerExecutionAttemptClosing,
  requireSchedulerExecutionAttempt,
  schedulerExecutionCorrelation,
} from '../runtime/execution-attempt-records.js';
import { createSchedulerAdmissionEntry } from '../scheduler-records.js';
import {
  mutateAdmittedTestNanoHost,
  openAdmittedTestNanoHost,
  reopenAdmittedTestNanoHost,
} from '../test-support/admitted-nanohost.js';
import { createAppWithLocalIdentity } from '../test-support/app.js';
import { createDemoStore, DEMO_THREAD_ID, DEMO_WORKSPACE_ID } from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { submitTestNanoHostWorkerLease } from '../test-support/nanohost-worker-lease.js';
import { schedulerFixtureInput } from '../test-support/scheduler-admissions.js';
import { closeTestCoreDb, createTestCoreDb } from '../test-support/store.js';
import {
  captureWorkspaceSourceFixture,
  readWorkspaceSourceFixture,
} from '../test-support/workspace-source.js';
import { recordWorkspaceOwnerMembership } from '../workspace-membership.js';
import { FileStorageAdmission } from './artifacts/file-admission.js';
import { shutdownControlStoreWorkerClient } from './control-store-worker-client.js';

const workspaceId = DEMO_WORKSPACE_ID;
const u1TargetWitness = it.fails;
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

async function fixture() {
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

async function retainIncarnationLease(
  f: Awaited<ReturnType<typeof fixture>>,
  input: { suffix: string; bindingRef: string }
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
  const entry = createSchedulerAdmissionEntry(f.coreDb, {
    backendId: 'nanohost',
    queueEntryId: `queue_u1_${input.suffix}`,
    triggerActor: { kind: 'user', id: f.ownerId },
    workspaceId,
    threadId: thread.id,
    turnId: turn.id,
    inputRef: schedulerFixtureInput(workspaceId, turn.id, 'U1 drain fixture'),
    requestedAgentId: 'agent_codex_host',
    now: () => timestamp,
  });
  const attempt = submitTestNanoHostWorkerLease(
    f.coreDb,
    entry,
    input.bindingRef,
    {
      agentSessionId: testEntityId('as', `u1_session_${input.suffix}`),
      packageSnapshotId: `package_u1_${input.suffix}`,
      workerControlTokenHash: createHash('sha256').update(`${input.suffix}:control`).digest('hex'),
      workerInferenceTokenHash: createHash('sha256')
        .update(`${input.suffix}:inference`)
        .digest('hex'),
      workerCapabilityTokenHash: createHash('sha256')
        .update(`${input.suffix}:capability`)
        .digest('hex'),
    },
    {
      attemptId: testEntityId('attempt', `u1_lease_${input.suffix}`),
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
  mutateAdmittedTestNanoHost(f.coreDb, (sqlite) => {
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
