// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import { sha256Hex } from '@openkit/protocol/digest';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { withWorkerWorkspaceMembership } from './auth/workspace-membership-worker-read.js';
import { createRuntimeConfigManager } from './config/runtime-config.js';
import type { AdmittedOperationContext } from './operation-contract.js';
import { FileStorageAdmission } from './storage/artifacts/file-admission.js';
import { prepareDatabases } from './storage/boot-preparation.js';
import { getCoreStorageClient, shutdownAllCoreStorageClients } from './storage/core-write-entry.js';
import { storageIdempotencyKey } from './storage/core-write-operation-table.js';
import { openCoreDb } from './storage/db.js';
import {
  fileWorkerSyncWorkspaceConfigName,
  shutdownFileWorker,
} from './storage/file-worker-client.js';
import { ensureLayout, workspaceGenerationPath, workspaceLiveDir } from './storage/fs-layout.js';
import type { UserStorageCaller } from './storage/storage-caller.js';
import { workspaceTarget } from './storage/workspace-target.js';
import { workspaceStorageOperations } from './storage-operations/workspace.js';
import { createWorkspaceOperations } from './workspace-operations.js';
import { createWorkspaceOffMain } from './workspace-provisioning.js';

const tempRoots: string[] = [];

async function createTestRoot(): Promise<{
  readonly dataRoot: string;
  readonly seedUser: (userId: string, email: string) => void;
}> {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-ws-update-order-'));
  tempRoots.push(dataRoot);
  ensureLayout(dataRoot);
  await prepareDatabases(dataRoot, { freshInitialization: true });
  return {
    dataRoot,
    seedUser(userId: string, email: string) {
      const coreDb = openCoreDb(dataRoot);
      try {
        const now = Date.now();
        coreDb.sqlite
          .prepare(
            `INSERT INTO users (id, display_name, email, email_verified, kind, status, created_at, updated_at)
             VALUES (?, ?, ?, 1, 'human', 'active', ?, ?)`
          )
          .run(userId, email, email, now, now);
      } finally {
        coreDb.sqlite.close();
      }
    },
  };
}

function makeAdminCaller(userId: string): UserStorageCaller {
  return {
    kind: 'user',
    userId,
    isDeploymentAdministrator: true,
    sessionId: null,
  };
}

function makeAdminContext(
  userId: string,
  workspaceId: string,
  requestId: string
): AdmittedOperationContext {
  const actor = { kind: 'user' as const, id: userId };
  return {
    kind: 'public',
    delivery: 'human',
    actor: {
      userId,
      kind: 'local',
      isDeploymentAdministrator: true,
      roles: ['deployment_administrator'],
    },
    caller: makeAdminCaller(userId),
    actorRef: actor,
    requestId,
    publicRequestId: requestId,
    authentication: { kind: 'session', credentialId: null },
    scope: { kind: 'authorized-workspace-set', workspaceIds: [workspaceId] },
    signal: undefined,
  } as AdmittedOperationContext;
}

async function setupWorkspaceFixture() {
  const { dataRoot, seedUser } = await createTestRoot();
  const adminId = allocateEntityId('usr');
  seedUser(adminId, 'ws-update-a1@example.com');
  const admin = makeAdminCaller(adminId);

  const ws = await createWorkspaceOffMain(dataRoot, {
    caller: admin,
    requestId: randomUUID(),
    name: 'Original Name',
  });
  const wsRoot = workspaceLiveDir(dataRoot, ws.id);
  const configPath = join(wsRoot, 'config', 'workspace.jsonc');
  const originalConfigText = readFileSync(configPath, 'utf8');
  const originalDigest = sha256Hex(originalConfigText);

  const runtimeConfig = createRuntimeConfigManager({ dataRoot });
  const fileAdmission = new FileStorageAdmission(dataRoot, () => 0n);
  const ops = createWorkspaceOperations({ dataRoot, runtimeConfig, fileAdmission });
  const runUpdate = (input: Parameters<NonNullable<(typeof ops)['workspace.update']>>[0]) =>
    withWorkerWorkspaceMembership(
      { dataRoot },
      {
        mode: 'workspace',
        workspaceId: ws.id,
        actor: { kind: 'local', userId: adminId },
      },
      () => ops['workspace.update']!(input, makeAdminContext(adminId, ws.id, input.requestId))
    );
  const readName = async (): Promise<string> => {
    const readTarget = await workspaceTarget(dataRoot, ws.id, { access: 'read' });
    const proj = await getCoreStorageClient(dataRoot).read(
      readTarget,
      workspaceStorageOperations.ops.productProjection,
      {
        dataRoot,
        caller: admin,
        projection: {
          workspaceId: ws.id,
          mode: 'metadata',
          lifecycleState: 'active',
        },
      }
    );
    if (proj.kind !== 'ready') throw new Error('Workspace metadata missing.');
    return proj.metadata.name;
  };
  return {
    dataRoot,
    adminId,
    admin,
    ws,
    wsRoot,
    configPath,
    originalConfigText,
    originalDigest,
    runtimeConfig,
    ops,
    runUpdate,
    readName,
  };
}

/** Ends the receipt of a request as if it was written eight days ago (A-PRT-109): kept or removed. */
async function endReceipt(
  wsRoot: string,
  workspaceId: string,
  requestId: string,
  cut: 'kept' | 'removed'
): Promise<void> {
  await shutdownAllCoreStorageClients();
  const key = storageIdempotencyKey('workspace.update', requestId, { workspaceId });
  const sqlite = new Database(workspaceGenerationPath(wsRoot, workspaceId, 1));
  try {
    const createdMs = Date.now() - 8 * DAY_MS;
    const { changes } =
      cut === 'kept'
        ? sqlite
            .prepare(
              'UPDATE idempotency_requests SET created_at = ?, expires_at = ? WHERE request_key = ?'
            )
            .run(
              new Date(createdMs).toISOString(),
              new Date(createdMs + 7 * DAY_MS).toISOString(),
              key
            )
        : sqlite.prepare('DELETE FROM idempotency_requests WHERE request_key = ?').run(key);
    expect(changes).toBe(1);
  } finally {
    sqlite.close();
  }
}

const DAY_MS = 24 * 60 * 60 * 1000;

afterEach(async () => {
  vi.restoreAllMocks();
  await shutdownAllCoreStorageClients();
  await shutdownFileWorker();
  for (const root of tempRoots.splice(0, tempRoots.length)) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe('workspace.update single-owner name, freeze exclusion, and CAS refusal (review2-n1-4f0842d45)', () => {
  it('A1: keeps workspace.jsonc as single owner across exact-byte authored revert and completed replay', async () => {
    const { dataRoot, ws, configPath, originalConfigText, runUpdate, readName } =
      await setupWorkspaceFixture();

    // 1. Completed rename updates workspace.jsonc and projection.
    const req1 = randomUUID();
    const renamed = await runUpdate({
      workspaceId: ws.id,
      requestId: req1,
      name: 'Discarded Name',
    });
    expect(renamed.name).toBe('Discarded Name');
    expect(JSON.parse(readFileSync(configPath, 'utf8')).workspace.name).toBe('Discarded Name');
    expect(await readName()).toBe('Discarded Name');

    // 2. Stop storage/file workers and put the exact original workspace.jsonc bytes back.
    await shutdownAllCoreStorageClients();
    await shutdownFileWorker();
    writeFileSync(configPath, originalConfigText, 'utf8');

    // 3. Before any retry, projection reads the authored single owner ("Original Name").
    expect(await readName()).toBe('Original Name');

    // 4. Replaying the exact completed request returns 200 projecting the current authored name
    //    and performs ZERO file writes (leaving workspace.jsonc byte-identical to originalConfigText).
    const replayed = await runUpdate({
      workspaceId: ws.id,
      requestId: req1,
      name: 'Discarded Name',
    });
    expect(replayed.name).toBe('Original Name');
    expect(readFileSync(configPath, 'utf8')).toBe(originalConfigText);
    expect(await readName()).toBe('Original Name');

    // 5. Verify control_workspaces.record_json stores no nameConfigProjection shadow copy.
    await shutdownAllCoreStorageClients();
    const wsDbPath = workspaceGenerationPath(workspaceLiveDir(dataRoot, ws.id), ws.id, 1);
    const wsSqlite = new Database(wsDbPath, { readonly: true });
    try {
      const row = wsSqlite
        .prepare('SELECT record_json FROM control_workspaces WHERE id = ?')
        .get(ws.id) as { readonly record_json: string };
      const parsed = JSON.parse(row.record_json) as Record<string, unknown>;
      expect(parsed.nameConfigProjection).toBeUndefined();
      expect(parsed.name).toBeUndefined();
    } finally {
      wsSqlite.close();
    }
  });

  it('refuses an update with unproved file work as recovery_required, for any input and with or without its receipt', async () => {
    const {
      dataRoot,
      admin,
      ws,
      wsRoot,
      configPath,
      originalConfigText,
      originalDigest,
      runtimeConfig,
      runUpdate,
      readName,
    } = await setupWorkspaceFixture();

    // 1. An update that fails before SQLite commits leaves workspace.jsonc untouched.
    await expect(
      runUpdate({
        workspaceId: ws.id,
        requestId: randomUUID(),
        name: 'Uncommitted Name',
        kind: 'personal',
      })
    ).rejects.toMatchObject({ status: 400, code: 'invalid_request' });
    expect(readFileSync(configPath, 'utf8')).toBe(originalConfigText);

    // 2. Core stops after SQLite commits req1 and before the file work: commit without file work.
    const req1 = randomUUID();
    const target = await workspaceTarget(dataRoot, ws.id, { access: 'write' });
    const firstWrite = await getCoreStorageClient(dataRoot).write(
      target,
      workspaceStorageOperations.ops.recordUpdate,
      {
        caller: admin,
        update: {
          dataRoot,
          workspaceId: ws.id,
          requestId: req1,
          updatedAt: new Date().toISOString(),
          name: 'First name',
        },
      }
    );
    expect(readFileSync(configPath, 'utf8')).toBe(originalConfigText);
    expect(firstWrite.value.configSyncCompleted).toBe(false);
    expect(firstWrite.value.baseConfigDigest).toBe(originalDigest);
    expect(await readName()).toBe('Original Name');

    // 3. An immediate retry of req1 refuses and writes no file.
    await expect(
      runUpdate({ workspaceId: ws.id, requestId: req1, name: 'First name' })
    ).rejects.toMatchObject({ status: 409, code: 'recovery_required' });
    expect(readFileSync(configPath, 'utf8')).toBe(originalConfigText);

    // 4. A later rename completes in the file and in the runtime configuration.
    const req2 = randomUUID();
    expect(
      (await runUpdate({ workspaceId: ws.id, requestId: req2, name: 'Later name' })).name
    ).toBe('Later name');
    const laterText = readFileSync(configPath, 'utf8');
    expect(JSON.parse(laterText).workspace.name).toBe('Later name');
    expect(
      runtimeConfig.current().workspaceConfigs.find((e) => e.workspaceId === ws.id)?.config
        .workspace.name
    ).toBe('Later name');

    // 5. req1, the same or changed (A-PRT-106), with its receipt live, kept after expiry, or removed.
    for (const cut of ['live', 'kept', 'removed'] as const) {
      if (cut !== 'live') await endReceipt(wsRoot, ws.id, req1, cut);
      for (const name of ['First name', 'Changed name']) {
        await expect(
          runUpdate({ workspaceId: ws.id, requestId: req1, name }),
          `${cut} ${name}`
        ).rejects.toMatchObject({ status: 409, code: 'recovery_required' });
      }
      expect(readFileSync(configPath, 'utf8')).toBe(laterText);
      expect(await readName()).toBe('Later name');
    }
  });

  it.each(['kept', 'removed'] as const)(
    'refuses a completed rename sent again after its receipt ended (%s) and keeps the later name',
    async (cut) => {
      const { ws, wsRoot, configPath, runUpdate, readName } = await setupWorkspaceFixture();
      const req1 = randomUUID();
      const req2 = randomUUID();
      expect(
        (await runUpdate({ workspaceId: ws.id, requestId: req1, name: 'First name' })).name
      ).toBe('First name');
      expect(
        (await runUpdate({ workspaceId: ws.id, requestId: req2, name: 'Later name' })).name
      ).toBe('Later name');
      const laterText = readFileSync(configPath, 'utf8');

      // Live receipt: the same request answers with the current Workspace; a changed one conflicts.
      expect(
        (await runUpdate({ workspaceId: ws.id, requestId: req1, name: 'First name' })).name
      ).toBe('Later name');
      await expect(
        runUpdate({ workspaceId: ws.id, requestId: req1, name: 'Changed name' })
      ).rejects.toMatchObject({ status: 409, code: 'idempotency_key_conflict' });

      // Ended receipt: Audit proves completion, not the input, so the key is used (A-PRT-103, A-PRT-109).
      await endReceipt(wsRoot, ws.id, req1, cut);
      for (const name of ['First name', 'Changed name']) {
        await expect(
          runUpdate({ workspaceId: ws.id, requestId: req1, name }),
          name
        ).rejects.toMatchObject({ status: 409, code: 'idempotency_key_conflict' });
      }
      expect(readFileSync(configPath, 'utf8')).toBe(laterText);
      expect(await readName()).toBe('Later name');
    }
  );

  it('completes an update without a name in its commit', async () => {
    const { ws, wsRoot, configPath, originalConfigText, runUpdate } = await setupWorkspaceFixture();
    const req = randomUUID();
    await runUpdate({ workspaceId: ws.id, requestId: req, kind: 'research' });
    expect(readFileSync(configPath, 'utf8')).toBe(originalConfigText);

    // A changed input conflicts: no file work can be unproved here.
    await expect(
      runUpdate({ workspaceId: ws.id, requestId: req, kind: 'code' })
    ).rejects.toMatchObject({ status: 409, code: 'idempotency_key_conflict' });
    await runUpdate({ workspaceId: ws.id, requestId: req, kind: 'research' });

    await endReceipt(wsRoot, ws.id, req, 'removed');
    await expect(
      runUpdate({ workspaceId: ws.id, requestId: req, kind: 'research' })
    ).rejects.toMatchObject({ status: 409, code: 'idempotency_key_conflict' });
  });

  it('B1: excludes configuration publication from withWorkspaceFreeze in both directions', async () => {
    const { dataRoot, adminId, ws, configPath, originalConfigText, ops, runUpdate } =
      await setupWorkspaceFixture();
    const client = getCoreStorageClient(dataRoot);

    // 1. Holding withWorkspaceFreeze causes workspace.update to fail closed with 409 workspace_frozen
    //    even after admission has already resolved membership.
    await withWorkerWorkspaceMembership(
      { dataRoot },
      { mode: 'workspace', workspaceId: ws.id, actor: { kind: 'local', userId: adminId } },
      async () => {
        await client.withWorkspaceFreeze(ws.id, async () => {
          const blockedReqId = randomUUID();
          await expect(
            ops['workspace.update']!(
              { workspaceId: ws.id, requestId: blockedReqId, name: 'Blocked By Freeze' },
              makeAdminContext(adminId, ws.id, blockedReqId)
            )
          ).rejects.toMatchObject({ status: 409, code: 'workspace_frozen' });
          expect(readFileSync(configPath, 'utf8')).toBe(originalConfigText);
        });
      }
    );

    // 2. Pausing delivery of recordUpdate's result keeps withWorkspaceFreeze waiting until file
    //    publication and confirmation settle (never overlapping with the held freeze).
    let signalRecordUpdateCommitted!: () => void;
    const recordUpdateCommitted = new Promise<void>((resolve) => {
      signalRecordUpdateCommitted = resolve;
    });
    let releaseRecordUpdateResult!: () => void;
    const allowRecordUpdateReturn = new Promise<void>((resolve) => {
      releaseRecordUpdateResult = resolve;
    });

    const originalWrite = client.write.bind(client);
    vi.spyOn(client, 'write').mockImplementation((async (target, op, payload, opts) => {
      const result = await originalWrite(target, op, payload, opts);
      if (op.op === workspaceStorageOperations.ops.recordUpdate.op) {
        signalRecordUpdateCommitted();
        await allowRecordUpdateReturn;
      }
      return result;
    }) as typeof client.write);

    const updatePromise = runUpdate({
      workspaceId: ws.id,
      requestId: randomUUID(),
      name: 'Serialized Before Freeze',
    });
    await recordUpdateCommitted;

    let freezeEntered = false;
    let nameObservedInsideFreeze: string | null = null;
    const freezePromise = client.withWorkspaceFreeze(ws.id, async () => {
      freezeEntered = true;
      nameObservedInsideFreeze = JSON.parse(readFileSync(configPath, 'utf8')).workspace.name;
    });

    // Give the event loop several ticks: freeze MUST stay queued while update holds enterWorkspace.
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(freezeEntered).toBe(false);
    expect(readFileSync(configPath, 'utf8')).toBe(originalConfigText);

    releaseRecordUpdateResult();
    const [updated] = await Promise.all([updatePromise, freezePromise]);
    expect(updated.name).toBe('Serialized Before Freeze');
    expect(freezeEntered).toBe(true);
    expect(nameObservedInsideFreeze).toBe('Serialized Before Freeze');
  });

  it('B2: refuses 409 recovery_required and preserves new bytes when workspace.jsonc changes between commit and file sync', async () => {
    const { dataRoot, ws, configPath, originalConfigText, originalDigest, runUpdate, readName } =
      await setupWorkspaceFixture();
    const client = getCoreStorageClient(dataRoot);

    // 1. Direct file worker CAS rejects base-changed even when target name equals current name.
    const newlineAppended = `${originalConfigText}\n`;
    writeFileSync(configPath, newlineAppended, 'utf8');
    const sameNameChangedBytes = await fileWorkerSyncWorkspaceConfigName({
      dataRoot,
      workspaceId: ws.id,
      name: 'Original Name',
      expectedBaseDigest: originalDigest,
    });
    expect(sameNameChangedBytes).toEqual({ synced: false, reason: 'base-changed' });
    writeFileSync(configPath, originalConfigText, 'utf8');

    // 2. Append one newline to workspace.jsonc between recordUpdate commit and fileWorkerSyncWorkspaceConfigName.
    let signalCommitted!: () => void;
    const committed = new Promise<void>((resolve) => {
      signalCommitted = resolve;
    });
    let releaseResult!: () => void;
    const allowReturn = new Promise<void>((resolve) => {
      releaseResult = resolve;
    });

    const originalWrite = client.write.bind(client);
    vi.spyOn(client, 'write').mockImplementation((async (target, op, payload, opts) => {
      const result = await originalWrite(target, op, payload, opts);
      if (op.op === workspaceStorageOperations.ops.recordUpdate.op) {
        signalCommitted();
        await allowReturn;
      }
      return result;
    }) as typeof client.write);

    const reqId = randomUUID();
    const pendingUpdate = runUpdate({
      workspaceId: ws.id,
      requestId: reqId,
      name: 'Renamed After Commit',
    });
    await committed;

    writeFileSync(configPath, newlineAppended, 'utf8');
    releaseResult();

    // Must NOT return 200 when no rename happened; must surface 409 recovery_required and keep new bytes.
    await expect(pendingUpdate).rejects.toMatchObject({ status: 409, code: 'recovery_required' });
    expect(readFileSync(configPath, 'utf8')).toBe(newlineAppended);
    expect(await readName()).toBe('Original Name');

    // Retrying that same unconfirmed requestId also refuses 409 recovery_required and keeps new bytes.
    vi.restoreAllMocks();
    await expect(
      runUpdate({ workspaceId: ws.id, requestId: reqId, name: 'Renamed After Commit' })
    ).rejects.toMatchObject({ status: 409, code: 'recovery_required' });
    expect(readFileSync(configPath, 'utf8')).toBe(newlineAppended);
  });
});
