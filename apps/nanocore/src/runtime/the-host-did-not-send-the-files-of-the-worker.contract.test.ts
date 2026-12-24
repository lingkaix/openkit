// openkit-test-platform: posix
import { afterAll, beforeAll, expect, it } from 'vitest';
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
 * A Host that answers a collection with something other than the files has not sent them. The
 * person reads that sentence, and the Sandbox stays until the files are stored. Giving the
 * Sandbox back after the time for them, and the next Worker of the Thread, are already proved
 * beside the release of a Worker's files.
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

/** Sandboxes an operator still has to clean. */
const openSandboxes = async (core: Core) => {
  const { items } = ok(
    await core.call('administration.cleanup-read', {}, seed.team.administrator.session)
  );
  return items.filter((item: { readonly source?: string }) => item.source === 'sandbox-runtime');
};

it('says that the Host did not send the files of the Worker, and holds the Sandbox', async () => {
  const { workspaceId, owner } = seed.team;
  const { core, host } = await openWorkers(seed);
  host.collected = (mode) => (mode === 'capture' ? { outcome: 'effect_failed' } : undefined);
  const task = await startTask(
    core,
    workspaceId,
    owner,
    undefined,
    'The Host does not send the files.'
  );
  expect(await endOfTask(core, host, task, owner)).toMatchObject({
    status: 'failed',
    error: {
      code: 'workspace_collection_failed',
      message: expect.stringContaining('The Host did not send the files of the Worker.'),
    },
  });
  expect(await openSandboxes(core)).toHaveLength(1);

  await host.disconnect();
  await core.kill();
}, 120_000);
