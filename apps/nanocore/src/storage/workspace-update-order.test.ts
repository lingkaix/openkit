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
import { leaveChannelRefusalUnresolved } from '../test-support/unresolved-channel-refusal.js';
import { getChannelRefusalShutdownFence } from '../workspace/channel-refusal.js';
import { blockOpenChannelRefusals } from '../workspace/channel-refusal-at-start.js';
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
  return { dataRoot, adminId, admin, ws, wsRoot, ...(await openUpdates(dataRoot, ws, adminId)) };
}

async function openUpdates(dataRoot: string, ws: { id: string }, adminId: string) {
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
        caller: makeAdminCaller(adminId),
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
  return { runtimeConfig, ops, runUpdate, readName };
}

async function reviewedAllow(dataRoot: string, workspaceId: string) {
  const { readSet } = await getCoreStorageClient(dataRoot).read(
    await workspaceTarget(dataRoot, workspaceId, { access: 'read' }),
    configStorageOperations.ops.readHeadOrRevisionWithGenerationWorkspace,
    { key: workspaceSettingsKey(workspaceId) }
  );
  return {
    workspaceId,
    requestId: randomUUID(),
    channels: 'on' as const,
    expectedReadSet: ExistingConfigReadSetSchema.parse(readSet),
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

function loseUpdateReply(dataRoot: string) {
  const client = getCoreStorageClient(dataRoot);
  const original = client.write.bind(client);
  return vi.spyOn(client, 'write').mockImplementationOnce(async (...args) => {
    await original(...args);
    throw new Error('Lost Workspace update reply');
  });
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
    const off = { workspaceId, requestId: randomUUID(), channels: 'off' } as const;
    const lostOff = loseUpdateReply(dataRoot);
    await expect(runUpdate(off)).rejects.toThrow('Refuse Channels again.');
    lostOff.mockRestore();
    expect(fence.hasLiveOnlyRefusal(workspaceId)).toBe(true);
    await runUpdate(off);
    expect(fence.hasLiveOnlyRefusal(workspaceId)).toBe(false);
    expect(runtimeConfig.refusesChannels(workspaceId)).toBe(true);
    const on = await reviewedAllow(dataRoot, workspaceId);
    // Lose the reply after the allow commits. Repeating it must install the saved setting.
    const lostOn = loseUpdateReply(dataRoot);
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

  it('leaves Channels open when storage rejects the request before it can refuse them', async () => {
    const { dataRoot, ws, wsRoot, runUpdate, ops, runtimeConfig } = await setupWorkspaceFixture();
    const workspaceId = ws.id;
    const fence = getChannelRefusalShutdownFence(dataRoot);
    const rejected = async (attempt: Promise<unknown>, code: string) => {
      await expect.soft(attempt).rejects.toMatchObject({
        code,
        message: expect.not.stringContaining('Refuse Channels again.'),
      });
      expect.soft(runtimeConfig.isBlockingChannels(workspaceId)).toBe(false);
      expect.soft(runtimeConfig.refusesChannels(workspaceId)).toBe(false);
      expect.soft(fence.hasLiveOnlyRefusal(workspaceId)).toBe(false);
    };
    const off = { workspaceId, requestId: randomUUID(), channels: 'off' } as const;
    await runUpdate({ workspaceId, requestId: off.requestId, name: 'Renamed' });
    await rejected(runUpdate(off), 'idempotency_key_conflict');
    await endReceipt(wsRoot, workspaceId, off.requestId, 'removed');
    await rejected(runUpdate(off), 'idempotency_key_conflict');
    await rejected(
      runUpdate({ ...off, requestId: randomUUID(), kind: 'personal' }),
      'invalid_request'
    );
    const outsider = allocateEntityId('usr');
    const requestId = randomUUID();
    await rejected(
      Promise.resolve(
        ops['workspace.update']!(
          { ...off, requestId },
          {
            ...makeAdminContext(outsider, workspaceId, requestId),
            caller: { kind: 'user', userId: outsider, isDeploymentAdministrator: false },
          }
        )
      ),
      'workspace_access_denied'
    );
  });

  it('ends a live-only refusal only after a new reviewed permission reaches the running server', async () => {
    const { dataRoot, ws, runUpdate, runtimeConfig } = await setupWorkspaceFixture();
    const workspaceId = ws.id;
    const fence = getChannelRefusalShutdownFence(dataRoot);
    const client = getCoreStorageClient(dataRoot);
    vi.spyOn(client, 'write').mockRejectedValueOnce(new Error('No write confirmation'));
    const off = { workspaceId, requestId: randomUUID(), channels: 'off' } as const;
    await expect(runUpdate(off)).rejects.toThrow('Refuse Channels again.');
    await expect(runUpdate({ ...off, kind: 'personal' })).rejects.toMatchObject({
      code: 'invalid_request',
    });
    expect(runtimeConfig.refusesChannels(workspaceId)).toBe(true);
    expect(fence.hasLiveOnlyRefusal(workspaceId)).toBe(true);
    vi.spyOn(runtimeConfig, 'publishCommittedConfigRevision').mockImplementationOnce(() => {
      throw new Error('Installation failed');
    });
    await expect(runUpdate(await reviewedAllow(dataRoot, workspaceId))).rejects.toThrow(
      'Installation failed'
    );
    expect(runtimeConfig.refusesChannels(workspaceId)).toBe(true);
    expect(fence.hasLiveOnlyRefusal(workspaceId)).toBe(true);
    expect(await runUpdate(await reviewedAllow(dataRoot, workspaceId))).not.toHaveProperty(
      'channels'
    );
    expect(runtimeConfig.refusesChannels(workspaceId)).toBe(false);
    expect(fence.hasLiveOnlyRefusal(workspaceId)).toBe(false);
  });

  it('keeps an open Audit refusal at startup across both older Channel choices', async () => {
    const { dataRoot, ws, adminId, runUpdate } = await setupWorkspaceFixture();
    const workspaceId = ws.id;
    const off = { workspaceId, requestId: randomUUID(), channels: 'off' } as const;
    await runUpdate(off);
    const on = await reviewedAllow(dataRoot, workspaceId);
    await runUpdate(on);
    await shutdownAllCoreStorageClients();
    await leaveChannelRefusalUnresolved(dataRoot, workspaceId);
    const restarted = await openUpdates(dataRoot, ws, adminId);
    const { runtimeConfig } = restarted;
    expect(runtimeConfig.refusesChannels(workspaceId)).toBe(false);
    await blockOpenChannelRefusals(dataRoot, runtimeConfig.blockChannels);
    expect(runtimeConfig.refusesChannels(workspaceId)).toBe(true);
    expect(getChannelRefusalShutdownFence(dataRoot).hasLiveOnlyRefusal(workspaceId)).toBe(false);
    for (const earlier of [on, off]) {
      expect.soft((await restarted.runUpdate(earlier)).channels).toBe('off');
      expect.soft(runtimeConfig.refusesChannels(workspaceId)).toBe(true);
    }
    await expect(restarted.runUpdate({ ...off, name: 'Conflict' })).rejects.toMatchObject({
      code: 'idempotency_key_conflict',
    });
    expect(runtimeConfig.refusesChannels(workspaceId)).toBe(true);
    expect(getChannelRefusalShutdownFence(dataRoot).hasLiveOnlyRefusal(workspaceId)).toBe(false);

    // A later permission closes the Audit refusal, but Core loses the reply before publication.
    const later = await reviewedAllow(dataRoot, workspaceId);
    const lost = loseUpdateReply(dataRoot);
    await expect(restarted.runUpdate(later)).rejects.toThrow('Lost Workspace update reply');
    lost.mockRestore();
    expect(runtimeConfig.refusesChannels(workspaceId)).toBe(true);
    const client = getCoreStorageClient(dataRoot);
    const read = client.read.bind(client);
    const unavailable = vi.spyOn(client, 'read').mockImplementation(async (...args) => {
      if (args[1].op === workspaceStorageOperations.ops.openChannelRefusal.op)
        throw new Error('Audit unavailable');
      return read(...args);
    });
    await expect(restarted.runUpdate(later)).rejects.toThrow('Audit unavailable');
    unavailable.mockRestore();
    expect(runtimeConfig.refusesChannels(workspaceId)).toBe(true);
    expect(await restarted.runUpdate(later)).not.toHaveProperty('channels');
    expect(runtimeConfig.refusesChannels(workspaceId)).toBe(false);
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
