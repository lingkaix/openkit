// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { existsSync, renameSync } from 'node:fs';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createStoppedWorkOperations } from '../runtime/stopped-work.js';
import { disposeCores, ok, startCore } from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  openWorkers,
  readTask,
  seedWorkers,
  startTask,
  type WorkerSeed,
  workerTurn,
} from '../test-support/outside-host.js';
import { getCoreStorageClient, shutdownAllCoreStorageClients } from './core-write-entry.js';
import { coreDbPath } from './fs-layout.js';
import { nanohostTarget } from './workspace-target.js';

let provider: ModelProvider;
let seed: WorkerSeed;

beforeAll(async () => {
  provider = await startModelProvider();
  seed = await seedWorkers(provider);
});

afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

it('takes the decision, and shows it again, only for a person who administers Core at that moment', async () => {
  // A-FLT-80
  const { workspaceId, owner, administrator } = seed.team;
  const { core: lost, host } = await openWorkers(seed);
  host.worker = (turn) => turn.start();
  host.stops = false;
  const task = await startTask(lost, workspaceId, owner);
  await workerTurn(host, task);
  await lost.kill();
  await host.disconnect();
  const core = await startCore({ dataRoot: lost.dataRoot, mode: 'server', identified: true });
  await expect
    .poll(async () => (await readTask(core, task, owner)).status, { timeout: 30_000 })
    .toBe('interrupted');
  const { items } = ok(await core.call('administration.cleanup-read', {}, administrator.session));
  const { target, abandonment } = items.find(
    ({ source }: { source: string }) => source === 'execution-attempt'
  );
  const { expectedRevision, scopes } = abandonment;
  await core.stop();

  // The request passed its admission, and the authority of the person ends before the decision.
  const { dataRoot } = core;
  await getCoreStorageClient(dataRoot).openDb(nanohostTarget(dataRoot));
  const { operations } = createStoppedWorkOperations(dataRoot, () => null);
  const database = new Database(coreDbPath(dataRoot));
  const [token] = database
    .prepare("SELECT token_id AS id FROM openkit_access_tokens WHERE scope = 'server-admin'")
    .all() as { id: string }[];
  const { userId } = administrator;
  const abandon = (publicRequestId: string) =>
    operations['administration.attempt-abandon'](
      { attemptId: target.attemptId, expectedRevision, scopes },
      {
        kind: 'app-api',
        actor: { kind: 'session', userId, adminTokenId: token!.id },
        actorRef: { kind: 'user', id: userId },
        caller: { kind: 'user', userId, isDeploymentAdministrator: true },
        scope: { kind: 'server' },
        publicRequestId,
        // biome-ignore lint/suspicious/noExplicitAny: Only these members decide.
      } as any
    );
  const setToken = (status: 'active' | 'revoked') =>
    database.prepare('UPDATE openkit_access_tokens SET status = ?').run(status);
  try {
    const requestId = randomUUID();
    setToken('revoked');
    await expect(abandon(requestId)).rejects.toMatchObject({ code: 'forbidden' });
    setToken('active');
    const done = await abandon(requestId);
    expect(await abandon(requestId)).toEqual(done);
    setToken('revoked');
    await expect(abandon(requestId)).rejects.toMatchObject({ code: 'forbidden' });
  } finally {
    database.close();
    await shutdownAllCoreStorageClients();
  }
}, 120_000);

it('reports hostCapacity with closing and heldUnproved slots when readable and omits it when the Host store is unreadable', async () => {
  // A-FLT-54, S-8 hostCapacity
  const { workspaceId, owner, administrator } = seed.team;
  const { core: lost, host } = await openWorkers(seed);
  host.worker = (turn) => turn.start();
  host.stops = false;
  const task = await startTask(lost, workspaceId, owner);
  await workerTurn(host, task);
  await lost.kill();
  await host.disconnect();
  const core = await startCore({ dataRoot: lost.dataRoot, mode: 'server', identified: true });
  await expect
    .poll(async () => (await readTask(core, task, owner)).status, { timeout: 30_000 })
    .toBe('interrupted');
  await core.stop();

  const { dataRoot } = core;
  const adminContext = {
    kind: 'app-api',
    actor: { kind: 'session', userId: administrator.userId },
    actorRef: { kind: 'user', id: administrator.userId },
    caller: { kind: 'user', userId: administrator.userId, isDeploymentAdministrator: true },
    scope: { kind: 'server' },
    publicRequestId: randomUUID(),
    // biome-ignore lint/suspicious/noExplicitAny: Only caller is read by cleanup-read.
  } as any;

  const dbPath = nanohostTarget(dataRoot).dbPath;
  const moved: string[] = [];
  const moveAside = () => {
    for (const suffix of ['', '-wal', '-shm']) {
      const path = `${dbPath}${suffix}`;
      if (existsSync(path)) {
        renameSync(path, `${path}.aside`);
        moved.push(path);
      }
    }
  };
  const restoreAside = () => {
    while (moved.length > 0) {
      const path = moved.pop()!;
      if (existsSync(`${path}.aside`)) renameSync(`${path}.aside`, path);
    }
  };

  try {
    // 1. Host store absent/unreadable -> unavailable Host sources, hostCapacity MUST be absent.
    moveAside();
    const unreadable = await createStoppedWorkOperations(dataRoot, () => null).operations[
      'administration.cleanup-read'
    ]({}, adminContext);
    expect(unreadable.hostCapacity).toBeUndefined();
    expect(unreadable.incomplete).toBe(true);
    await shutdownAllCoreStorageClients();
    restoreAside();

    // 1b. Host store open with the real recovered closing Sandbox -> occupiedSlots = 1, closingSlots = 1, heldUnprovedSlots = 0.
    await getCoreStorageClient(dataRoot).openDb(nanohostTarget(dataRoot));
    const closing = await createStoppedWorkOperations(dataRoot, () => null).operations[
      'administration.cleanup-read'
    ]({}, adminContext);
    expect(closing.hostCapacity).toEqual([
      {
        runtimeTargetId: expect.any(String),
        connected: false,
        slotCount: 1,
        occupiedSlots: 1,
        closingSlots: 1,
        heldUnprovedSlots: 0,
      },
    ]);

    // 2. Host store open with a lost/unproved Sandbox -> heldUnprovedSlots = 1, closingSlots = 0.
    await shutdownAllCoreStorageClients();
    const hostDb = new Database(dbPath);
    try {
      hostDb
        .prepare(
          "UPDATE sandbox_runtime_records SET lifecycle_state = 'lost', cleanup_state = 'unknown'"
        )
        .run();
    } finally {
      hostDb.close();
    }
    await getCoreStorageClient(dataRoot).openDb(nanohostTarget(dataRoot));
    const readable = await createStoppedWorkOperations(dataRoot, () => null).operations[
      'administration.cleanup-read'
    ]({}, adminContext);
    expect(readable.hostCapacity).toEqual([
      {
        runtimeTargetId: expect.any(String),
        connected: false,
        slotCount: 1,
        occupiedSlots: 1,
        closingSlots: 0,
        heldUnprovedSlots: 1,
      },
    ]);

    // 3. Fenced Host still holding an open Sandbox stays in hostCapacity.
    await shutdownAllCoreStorageClients();
    const fencedDb = new Database(dbPath);
    try {
      fencedDb
        .prepare("UPDATE nanohost_runtime_targets SET lifecycle_state = 'Fenced', ready = 0")
        .run();
    } finally {
      fencedDb.close();
    }
    await getCoreStorageClient(dataRoot).openDb(nanohostTarget(dataRoot));
    const fencedHolding = await createStoppedWorkOperations(dataRoot, () => null).operations[
      'administration.cleanup-read'
    ]({}, adminContext);
    expect(fencedHolding.hostCapacity).toEqual([
      {
        runtimeTargetId: expect.any(String),
        connected: false,
        slotCount: 1,
        occupiedSlots: 1,
        closingSlots: 0,
        heldUnprovedSlots: 1,
      },
    ]);

    // 4. Fenced Host holding zero Sandboxes is omitted from hostCapacity.
    await shutdownAllCoreStorageClients();
    const emptyFencedDb = new Database(dbPath);
    try {
      emptyFencedDb
        .prepare(
          "UPDATE sandbox_runtime_records SET lifecycle_state = 'stopped', cleanup_state = 'clean'"
        )
        .run();
    } finally {
      emptyFencedDb.close();
    }
    await getCoreStorageClient(dataRoot).openDb(nanohostTarget(dataRoot));
    const fencedEmpty = await createStoppedWorkOperations(dataRoot, () => null).operations[
      'administration.cleanup-read'
    ]({}, adminContext);
    expect(fencedEmpty.hostCapacity).toEqual([]);
  } finally {
    restoreAside();
    await shutdownAllCoreStorageClients();
  }
}, 120_000);
