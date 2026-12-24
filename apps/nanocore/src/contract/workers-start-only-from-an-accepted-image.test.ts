// openkit-test-platform: posix
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { disposeCores, stopCaseCores } from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  endOfTask,
  openWorkers,
  prepareImage,
  seedWorkers,
  startTask,
  type WorkerSeed,
} from '../test-support/outside-host.js';

afterEach(stopCaseCores);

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

describe('a prepared Worker image', () => {
  it('is not offered when the Host finds another image than the one that it fetched', async () => {
    // A-PRT-114, A-DOC-17
    const { workspaceId, owner, administrator } = seed.team;
    const { core, host } = await openWorkers(seed);
    const image = host.image;
    host.image = { ...image, digest: `sha256:${'e'.repeat(64)}` };
    const preparation = await prepareImage(core, host, administrator);
    expect(['failed', 'recovery-required']).toContain(preparation.state);
    expect(preparation).not.toHaveProperty('result');

    // The image that the administrator confirmed before stays in use.
    host.image = image;
    const task = await startTask(core, workspaceId, owner);
    expect((await endOfTask(core, host, task, owner)).status).toBe('completed');
  });
});

describe('Worker software that Core does not work with', () => {
  it.each([
    ['names another contract', { contract: 'openkit-worker-v1', adapters: [] }],
    ['names no contract', { adapters: [] }],
  ])(
    'fails its Turn visibly when it %s, and later work gets a new Worker',
    async (_what, report) => {
      // A-EVO-83, A-SBX-48, A-FLT-52
      const { workspaceId, owner } = seed.team;
      const { core, host } = await openWorkers(seed);
      const ordinary = host.report;
      host.report = report;
      const task = await startTask(core, workspaceId, owner);
      expect(await endOfTask(core, host, task, owner)).toMatchObject({
        status: 'failed',
        error: { code: 'worker_release_incompatible', message: expect.any(String) },
      });
      expect(host.turns).toHaveLength(0);

      host.report = ordinary;
      const next = await startTask(core, workspaceId, owner);
      expect((await endOfTask(core, host, next, owner)).status).toBe('completed');
      expect(host.turns).toHaveLength(1);
    }
  );
});
