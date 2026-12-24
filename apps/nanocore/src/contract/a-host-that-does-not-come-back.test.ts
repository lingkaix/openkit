// openkit-test-platform: posix
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Core, disposeCores, ok, startCore } from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  endOfTask,
  eventually,
  type OutsideHost,
  openWorkers,
  readTask,
  seedWorkers,
  startTask,
  type WorkerSeed,
  workerTurn,
} from '../test-support/outside-host.js';

/*
 * Core waits 60 seconds for a Host that it does not hear any more. A short loss is only a suspicion
 * (A-FLT-39). After that time the Host is lost: its Turns end as interrupted with an unknown outcome,
 * what waits keeps waiting, and nothing of the lost work counts when the Host is there again
 * (A-FLT-41, A-FLT-54).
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

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Starts a Task and waits until a person sees that its Worker works. */
async function workingTask(core: Core, host: OutsideHost) {
  const { workspaceId, owner } = seed.team;
  const ordinary = host.worker;
  host.worker = (turn) => turn.start();
  const task = await startTask(core, workspaceId, owner);
  const worker = await workerTurn(host, task);
  await eventually('the first report', async () =>
    (await readTask(core, task, owner)).status === 'running' ? true : undefined
  );
  host.worker = ordinary;
  return { task, worker };
}

/** Whether an administrator sees that Core gave the Host up. */
const isGivenUp = async (core: Core) =>
  ok(await core.call('nanohost.runtime-target', {}, seed.team.administrator.session))
    .physicalEpoch === null;

const unfinished = {
  status: 'interrupted',
  error: { code: 'worker_outcome_unknown', message: expect.any(String) },
};

describe('a Task whose Host does not come back', () => {
  it.each([
    ['the same process of the Host', (host: OutsideHost) => host.connect()],
    ['a new process of the Host', (host: OutsideHost) => host.restart()],
  ])(
    'is unfinished after the time for the Host, and stays so when %s connects later',
    async (_, connectAgain) => {
      // A-FLT-39, A-FLT-41, A-FLT-54, A-FLT-59
      const { workspaceId, owner } = seed.team;
      const { core, host } = await openWorkers(seed);
      const { task, worker } = await workingTask(core, host);
      const waiting = await startTask(core, workspaceId, owner);
      await host.disconnect();

      // A short loss decides nothing.
      await pause(30_000);
      expect((await readTask(core, task, owner)).completedAt).toBeNull();
      await pause(20_000);
      const turn = await endOfTask(core, host, task, owner);
      expect(turn).toMatchObject(unfinished);
      expect(await isGivenUp(core)).toBe(true);
      expect((await readTask(core, waiting, owner)).completedAt).toBeNull();

      await connectAgain(host);
      worker.say('The work is done.');
      await worker.finish().catch(() => {});
      expect((await endOfTask(core, host, waiting, owner)).status).toBe('completed');
      expect(await readTask(core, task, owner)).toEqual(turn);
      expect(host.turns).toHaveLength(2);
    },
    240_000
  );

  it.each([
    ['an orderly stop', (core: Core) => core.stop()],
    ['a crash', (core: Core) => core.kill()],
  ])(
    'is unfinished when Core starts again after %s, and Core gives the Host up as it does while it runs',
    async (_, end) => {
      // A-FLT-4, A-FLT-54
      const { workspaceId, owner } = seed.team;
      const { core, host } = await openWorkers(seed);
      const { task } = await workingTask(core, host);
      await end(core);
      await host.disconnect();

      const next = await startCore({ dataRoot: core.dataRoot, mode: 'server', identified: true });
      const turn = await endOfTask(next, host, task, owner);
      expect(turn).toMatchObject(unfinished);
      expect(await isGivenUp(next)).toBe(false);
      await pause(30_000);
      await expect.poll(() => isGivenUp(next), { timeout: 60_000, interval: 500 }).toBe(true);

      await host.restart();
      const later = await startTask(next, workspaceId, owner, task.threadId);
      expect((await endOfTask(next, host, later, owner)).status).toBe('completed');
      expect(await readTask(next, task, owner)).toEqual(turn);
    },
    240_000
  );
});
