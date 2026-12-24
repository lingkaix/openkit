// openkit-test-platform: posix
import Database from 'better-sqlite3';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { disposeCores } from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import { openWorkers, seedWorkers, type WorkerSeed } from '../test-support/outside-host.js';
import { serverStoragePath } from './fs-layout.js';

/*
 * A Core before v0.2.0-rc.8 could store the record of a new Host under the identity of the old one. The
 * new Host then hears that Core refuses it. Its storage works, so "unavailable" would make it wait for ever.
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

it('refuses the Host for good when its record names another identity', async () => {
  // A-FLT-22
  const { core, host } = await openWorkers(seed);
  await host.disconnect();
  const places = new Database(serverStoragePath(core.dataRoot, 'nanohost'));
  places.pragma('busy_timeout = 5000');
  const { changes } = places
    .prepare(`UPDATE nanohost_runtime_targets SET identity_id = 'old-host'`)
    .run();
  places.close();
  expect(changes).toBe(1);
  await expect(host.connect()).rejects.toThrow(/409 .*nanohost_transport_admission_rejected/);
});
