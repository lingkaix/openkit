// openkit-test-platform: posix
import { afterAll, beforeAll, expect, it } from 'vitest';
import { disposeCores } from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  configureNewHost,
  endOfTask,
  enrollHost,
  openWorkers,
  seedWorkers,
  startTask,
  type WorkerSeed,
} from '../test-support/outside-host.js';

/*
 * An administrator replaces the machine of the Host: the configuration names a new identity. The old
 * machine may still run and call Core with a credential that is still valid. Core works only with the
 * identity that the configuration names (A-FLT-22), and a call of another one leaves nothing behind.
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

it('refuses the old Host, also when it calls first, and works with the new one', async () => {
  const { workspaceId, owner, administrator } = seed.team;
  const { core: before, host: old } = await openWorkers(seed);
  await old.disconnect();
  const { core, host } = await configureNewHost(before, 'new-host');
  old.moveTo(host);

  await expect(old.connect()).rejects.toThrow('nanohost_transport_other_host_configured');
  await enrollHost(core, administrator);
  await host.connect();
  await expect(old.connect()).rejects.toThrow('nanohost_transport_other_host_configured');

  const task = await startTask(core, workspaceId, owner);
  expect((await endOfTask(core, host, task, owner)).status).toBe('completed');
  expect(old.turns).toHaveLength(0);
}, 120_000);
