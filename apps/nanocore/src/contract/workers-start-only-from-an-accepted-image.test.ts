// openkit-test-platform: posix
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { disposeCores, ok, startCore } from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  activateImage,
  endOfTask,
  eventually,
  openWorkers,
  preparationOfTheImage,
  prepareImage,
  seedWorkers,
  startTask,
  type WorkerSeed,
} from '../test-support/outside-host.js';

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

  it('comes to a visible end after a crash in its preparation, and a new one is ready for Workers', async () => {
    // A-FLT-57, A-FLT-58
    const { workspaceId, owner, administrator } = seed.team;
    const { core, host } = await openWorkers(seed);
    const { session } = administrator;
    const input = await preparationOfTheImage(core, administrator);
    const accepted = ok(await core.call('worker-environment.prepare', input, session));
    await core.kill();
    await host.disconnect();

    const next = await startCore({ dataRoot: core.dataRoot, mode: 'server', identified: true });
    await host.connect();
    const interrupted = {
      workspaceId: accepted.workspaceId,
      threadId: input.administrationThreadId,
      turnId: accepted.turnId,
    };
    await eventually(
      'the end of the interrupted preparation',
      async () => {
        const { preparation } = ok(await next.call('turn.read', interrupted, session));
        return preparation && preparation.state !== 'pending' ? preparation : undefined;
      },
      host
    );
    const { result } = await prepareImage(next, host, administrator);
    ok(await activateImage(next, administrator, result));
    const task = await startTask(next, workspaceId, owner);
    expect((await endOfTask(next, host, task, owner)).status).toBe('completed');
  });

  it('is ready for Workers from the same Host process that comes back after Core gave up an earlier attempt', async () => {
    // A-FLT-57, A-FLT-58
    const { workspaceId, owner, administrator } = seed.team;
    const { core, host } = await openWorkers(seed);
    const { session } = administrator;
    host.answersImages = false;
    const input = await preparationOfTheImage(core, administrator);
    const accepted = ok(await core.call('worker-environment.prepare', input, session));
    const lost = {
      workspaceId: accepted.workspaceId,
      threadId: input.administrationThreadId,
      turnId: accepted.turnId,
    };
    await eventually('the attempt', async () => (host.openImages > 0 ? true : undefined), host);
    await host.disconnect();
    await expect
      .poll(async () => ok(await core.call('turn.read', lost, session)).preparation?.state, {
        timeout: 90_000,
        interval: 1000,
      })
      .toBe('recovery-required');

    host.answersImages = true;
    await host.connect();
    const { result } = await prepareImage(core, host, administrator);
    ok(await activateImage(core, administrator, result));
    const task = await startTask(core, workspaceId, owner);
    expect((await endOfTask(core, host, task, owner)).status).toBe('completed');
  }, 180_000);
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
