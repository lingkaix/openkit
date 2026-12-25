// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Core, disposeCores, ok, startCore } from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  endOfTask,
  openWorkers,
  seedWorkers,
  startTask,
  type WorkerSeed,
} from '../test-support/outside-host.js';
import { serverStoragePath } from './fs-layout.js';

/*
 * The Host says that it removed the files of a deleted Workspace, and Core records the end of the
 * deletion. These are two writes. This file shows that the end follows also when Core ends between them.
 */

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

/** The owner archives the Workspace and gets one request that deletes it for good and tells how far it is. */
async function deletionOf(core: Core): Promise<(running: Core) => Promise<string>> {
  const { workspaceId, owner } = seed.team;
  const { session } = owner;
  ok(await core.call('workspace.archive', { workspaceId }, session));
  const { items } = ok(await core.call('workspace.list', {}, session));
  const { registryRevision: expectedRegistryRevision } = items.find(
    ({ workspace }: { workspace: { id: string } }) => workspace.id === workspaceId
  );
  const confirmation = `permanently-delete-workspace:${workspaceId}:${expectedRegistryRevision}`;
  const input = { workspaceId, expectedRegistryRevision, confirmation };
  const requestId = randomUUID();
  return async (running) =>
    ok(await running.call('workspace.delete', input, session, requestId)).deletion.phase;
}

describe('the deletion of a Workspace', () => {
  it('ends when Core kept the answer of the Host and ended before it recorded the end', async () => {
    // A-STO-99, A-STO-101
    const { workspaceId, owner } = seed.team;
    const { core, host } = await openWorkers(seed);
    const task = await startTask(core, workspaceId, owner);
    expect((await endOfTask(core, host, task, owner)).status).toBe('completed');
    const phaseOf = await deletionOf(core);
    await expect.poll(() => phaseOf(core), { timeout: 30_000 }).toBe('cleaned');
    expect(host.storages).toBe(0);
    await core.stop();
    await host.disconnect();
    // What stays when only the first of the two writes happened.
    const db = new Database(serverStoragePath(core.dataRoot, 'nanohost'));
    const { changes } = db
      .prepare(
        `UPDATE worker_storage_bindings SET state = 'purge-pending', purged_at = NULL
         WHERE state = 'purged'`
      )
      .run();
    db.close();
    expect(changes).toBe(1);

    const next = await startCore({ dataRoot: core.dataRoot, mode: 'server', identified: true });
    expect(await phaseOf(next)).toBe('deleted');
    await host.connect();
    await expect.poll(() => phaseOf(next), { timeout: 30_000 }).toBe('cleaned');
  }, 120_000);

  it('ends when the Host also started a new process between the two writes', async () => {
    // A-STO-99, A-STO-101, A-FLT-22
    const { workspaceId, owner } = seed.team;
    const { core, host } = await openWorkers(seed);
    const task = await startTask(core, workspaceId, owner);
    expect((await endOfTask(core, host, task, owner)).status).toBe('completed');
    const phaseOf = await deletionOf(core);
    await expect.poll(() => phaseOf(core), { timeout: 30_000 }).toBe('cleaned');
    expect(host.storages).toBe(0);
    await core.stop();
    await host.disconnect();
    // What stays when only the first of the two writes happened before both processes restarted.
    const db = new Database(serverStoragePath(core.dataRoot, 'nanohost'));
    const { changes } = db
      .prepare(
        `UPDATE worker_storage_bindings SET state = 'purge-pending', purged_at = NULL
         WHERE state = 'purged'`
      )
      .run();
    db.close();
    expect(changes).toBe(1);

    const next = await startCore({ dataRoot: core.dataRoot, mode: 'server', identified: true });
    expect(await phaseOf(next)).toBe('deleted');
    await host.restart();
    await expect.poll(() => phaseOf(next), { timeout: 30_000 }).toBe('cleaned');
  }, 120_000);
});
