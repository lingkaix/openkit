// openkit-test-platform: posix
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { shutdownCoreStorageClient } from '../storage/core-write-entry.js';
import { type Core, disposeCores, ok } from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  endOfTask,
  openWorkers,
  seedWorkers,
  startTask,
  type WorkerSeed,
} from '../test-support/outside-host.js';

/*
 * Core stores the package a Worker will read before it asks the Host to start that Worker. A place
 * that cannot hold the package ends the Turn, and no Worker starts (A-FLT-1).
 */
describe('a Worker whose package cannot be stored', () => {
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

  /** Sandboxes an operator still has to clean. */
  const openSandboxes = async (core: Core) => {
    const { items } = ok(
      await core.call('administration.cleanup-read', {}, seed.team.administrator.session)
    );
    return items.filter((item: { readonly source?: string }) => item.source === 'sandbox-runtime');
  };

  it('does not start when the directory of packages is a file', async () => {
    const { workspaceId, owner } = seed.team;
    const { core, host } = await openWorkers(seed);
    // Startup creates this directory. Replacing it afterwards is a disk that will not take the package.
    const launches = join(core.dataRoot, 'workspaces', workspaceId, 'runtime', 'launches');
    rmSync(launches, { recursive: true, force: true });
    writeFileSync(launches, 'not-a-directory');

    const task = await startTask(core, workspaceId, owner);
    expect(await endOfTask(core, host, task, owner)).toMatchObject({
      status: 'failed',
      error: { code: 'worker_package_snapshot_failed' },
    });
    expect(host.commands.filter(({ operation }) => operation === 'turn.start')).toEqual([]);
    expect(host.turns).toEqual([]);
    expect(await openSandboxes(core)).toEqual([]);

    await host.disconnect();
    await core.stop();
    await shutdownCoreStorageClient(core.dataRoot);
  });
});
