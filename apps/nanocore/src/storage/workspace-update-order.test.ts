// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ExistingConfigReadSetSchema } from '@openkit/config-schema/config-identity';
import { allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import { workspaceSettingsKey } from '../config/workspace-config-lookup.js';
import { SOURCE_BUILD_WORKER_IMAGE } from '../diagnostics/release-identity.js';
import { FileStorageAdmission } from '../files/file-admission.js';
import type { AdmittedOperationContext } from '../operation-contract.js';
import { configStorageOperations } from '../storage-operations/config.js';
import { workspaceStorageOperations } from '../storage-operations/workspace.js';
import { openRuntimeConfig } from '../test-support/runtime-config.js';
import { getChannelRefusalShutdownFence } from '../workspace/channel-refusal.js';
import { createWorkspaceOperations } from '../workspace/workspace-operations.js';
import { createWorkspaceOffMain } from '../workspace/workspace-provisioning.js';
import { prepareDatabases } from './boot-preparation.js';
import { getCoreStorageClient, shutdownAllCoreStorageClients } from './core-write-entry.js';
import { storageIdempotencyKey } from './core-write-operation-table.js';
import { openCoreDb } from './db.js';
import { shutdownFileWorker } from './file-worker-client.js';
import { ensureLayout, workspaceGenerationPath, workspaceLiveDir } from './fs-layout.js';
import type { UserStorageCaller } from './storage-caller.js';
import { workspaceTarget } from './workspace-target.js';

const tempRoots: string[] = [];

async function createTestRoot(): Promise<{
  readonly dataRoot: string;
  readonly seedUser: (userId: string, email: string) => void;
}> {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-ws-update-order-'));
  tempRoots.push(dataRoot);
  ensureLayout(dataRoot);
  await prepareDatabases(dataRoot, {
    freshInitialization: true,
    releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
  });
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
    modelRole: null,
    delivery: 'human',
    actor: {
      userId,
      kind: 'local',
    },
    caller: makeAdminCaller(userId),
    actorRef: actor,
    scope: { kind: 'workspace', workspaceId },
  };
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
  const runtimeConfig = await openRuntimeConfig({ dataRoot, mode: 'local' });
  const fileAdmission = new FileStorageAdmission(dataRoot, () => 0n);
  const ops = createWorkspaceOperations({
    dataRoot,
    runtimeConfig,
    fileAdmission,
    releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
  });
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
  it.each(['kept', 'removed'] as const)(
    'refuses a completed rename sent again after its receipt ended (%s) and keeps the later name',
    async (cut) => {
      const { ws, wsRoot, runUpdate, readName } = await setupWorkspaceFixture();
      const req1 = randomUUID();
      const req2 = randomUUID();
      expect(
        (await runUpdate({ workspaceId: ws.id, requestId: req1, name: 'First name' })).name
      ).toBe('First name');
      expect(
        (await runUpdate({ workspaceId: ws.id, requestId: req2, name: 'Later name' })).name
      ).toBe('Later name');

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
      expect(await readName()).toBe('Later name');
    }
  );

  it('blocks before the write and keeps an unconfirmed refusal across older completed requests', async () => {
    const { dataRoot, ws, runUpdate, runtimeConfig } = await setupWorkspaceFixture();
    const workspaceId = ws.id;
    const client = getCoreStorageClient(dataRoot);
    const fence = getChannelRefusalShutdownFence(dataRoot);
    const original = client.write.bind(client);
    const loseReply = () =>
      vi.spyOn(client, 'write').mockImplementationOnce(async (...args) => {
        await original(...args);
        throw new Error('Lost Workspace update reply');
      });
    const off = { workspaceId, requestId: randomUUID(), channels: 'off' } as const;
    const lostOff = loseReply();
    await expect(runUpdate(off)).rejects.toThrow('Refuse Channels again.');
    lostOff.mockRestore();
    expect(fence.hasLiveOnlyRefusal(workspaceId)).toBe(true);
    await runUpdate(off);
    expect(fence.hasLiveOnlyRefusal(workspaceId)).toBe(false);
    expect(runtimeConfig.refusesChannels(workspaceId)).toBe(true);
    const { readSet } = await client.read(
      await workspaceTarget(dataRoot, workspaceId, { access: 'read' }),
      configStorageOperations.ops.readHeadOrRevisionWithGenerationWorkspace,
      { key: workspaceSettingsKey(workspaceId) }
    );
    const on = {
      workspaceId,
      requestId: randomUUID(),
      channels: 'on',
      expectedReadSet: ExistingConfigReadSetSchema.parse(readSet),
    } as const;
    // Lose the reply after the allow commits. Repeating it must install the saved setting.
    const lostOn = loseReply();
    await expect(runUpdate(on)).rejects.toThrow('Lost Workspace update reply');
    lostOn.mockRestore();
    expect(runtimeConfig.refusesChannels(workspaceId)).toBe(true);
    await runUpdate(on);
    expect.soft(runtimeConfig.refusesChannels(workspaceId)).toBe(false);

    let atWrite: { blocked: boolean; held: boolean } | undefined;
    const write = vi.spyOn(client, 'write').mockImplementationOnce(async () => {
      atWrite = {
        blocked: runtimeConfig.refusesChannels(workspaceId),
        held: fence.hasLiveOnlyRefusal(workspaceId),
      };
      throw new Error('Cannot confirm the Workspace update');
    });
    const pending = { ...off, requestId: randomUUID() };
    await expect(runUpdate(pending)).rejects.toThrow('Refuse Channels again.');
    expect(write.mock.calls[0]?.[1].op).toBe(workspaceStorageOperations.ops.recordUpdate.op);
    expect(atWrite).toEqual({ blocked: true, held: true });
    for (const earlier of [on, off]) {
      expect.soft((await runUpdate(earlier)).channels).toBe('off');
      expect.soft(runtimeConfig.refusesChannels(workspaceId)).toBe(true);
      expect.soft(fence.hasLiveOnlyRefusal(workspaceId)).toBe(true);
    }
    await runUpdate(pending);
    expect(fence.hasLiveOnlyRefusal(workspaceId)).toBe(false);
    expect(runtimeConfig.refusesChannels(workspaceId)).toBe(true);
  });

  it('completes an update without a name in its commit', async () => {
    const { ws, wsRoot, runUpdate, readName } = await setupWorkspaceFixture();
    const req = randomUUID();
    await runUpdate({ workspaceId: ws.id, requestId: req, kind: 'research' });
    expect(await readName()).toBe('Original Name');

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
    const { dataRoot, adminId, ws, ops, runUpdate, readName } = await setupWorkspaceFixture();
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
        });
      }
    );
    expect(await readName()).toBe('Original Name');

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
    const freezePromise = client.withWorkspaceFreeze(ws.id, async () => {
      freezeEntered = true;
    });

    // Give the event loop several ticks: freeze MUST stay queued while update holds enterWorkspace.
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(freezeEntered).toBe(false);

    releaseRecordUpdateResult();
    const [updated] = await Promise.all([updatePromise, freezePromise]);
    expect(updated.name).toBe('Serialized Before Freeze');
    expect(freezeEntered).toBe(true);
    expect(await readName()).toBe('Serialized Before Freeze');
  });
});
