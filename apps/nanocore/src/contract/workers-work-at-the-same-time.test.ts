// openkit-test-platform: posix
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Core, disposeCores, ok, startCore } from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  COMPLETED,
  completeTurn,
  endOfTask,
  type OutsideHost,
  openWorkers,
  readTask,
  seedWorkers,
  startTask,
  type WorkerSeed,
  type WorkerTask,
  workerTurn,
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

/** Longer than Core needs to start a Worker, also on a busy machine. */
const startOfAWorker = () => new Promise((resolve) => setTimeout(resolve, 15_000));

/** Opens a Host with room for two Workers, whose Workers work until the case lets them end. */
async function openTwoPlaces() {
  const { core, host } = await openWorkers(seed);
  await host.disconnect();
  host.capacity = 2;
  const ends = new Map<string, () => void>();
  host.worker = async (turn) => {
    const mayEnd = new Promise<void>((resolve) => ends.set(turn.lineage.turnId, resolve));
    await turn.start();
    await mayEnd;
    turn.say('The work is done.');
    await turn.finish(COMPLETED);
  };
  await host.connect();
  const { workspaceId, owner } = seed.team;
  return {
    ...{ core, host },
    give: () => startTask(core, workspaceId, owner),
    atWork: (task: WorkerTask) => workerTurn(host, task),
    letEnd: ({ turnId }: WorkerTask) => ends.get(turnId)?.(),
    end: (task: WorkerTask) => endOfTask(core, host, task, owner),
    status: async (task: WorkerTask) => (await readTask(core, task, owner)).status,
    stop: async (task: WorkerTask) => ok(await core.call('turn.interrupt', task, owner.session)),
  };
}

const startedOn = (host: OutsideHost) => host.turns.map(({ lineage }) => lineage.turnId);

describe('a Host with room for two Workers', () => {
  it('has the Workers of two Threads at work at the same time', async () => {
    const { host, give, atWork, letEnd, end, status } = await openTwoPlaces();
    const first = await give();
    await atWork(first);
    const second = await give();
    await atWork(second);
    expect(await status(first)).toBe('running');
    letEnd(second);
    expect(await end(second)).toMatchObject({ status: 'completed', error: null });
    expect(await status(first)).toBe('running');
    letEnd(first);
    expect(await end(first)).toMatchObject({ status: 'completed', error: null });
    expect(host.failure).toBeUndefined();
  });

  it('gives a place that becomes free to the Turn that waits longest, and never has a third Worker', async () => {
    const { host, give, atWork, letEnd, end, status } = await openTwoPlaces();
    const [first, second] = [await give(), await give()];
    await atWork(first);
    await atWork(second);
    const [third, fourth] = [await give(), await give()];
    await startOfAWorker();
    expect(startedOn(host)).toEqual([first.turnId, second.turnId]);

    letEnd(second);
    await atWork(third);
    expect(await status(first)).toBe('running');
    await startOfAWorker();
    expect(startedOn(host)).toEqual([first.turnId, second.turnId, third.turnId]);
    for (const task of [first, third]) letEnd(task);
    await atWork(fourth);
    letEnd(fourth);
    for (const task of [first, second, third, fourth])
      expect(await end(task)).toMatchObject({ status: 'completed', error: null });
    expect(host.failure).toBeUndefined();
  });

  it('keeps a Worker at work while a person stops another one, or a Turn that still waits', async () => {
    const { host, give, atWork, letEnd, end, status, stop } = await openTwoPlaces();
    const [first, second] = [await give(), await give()];
    await atWork(first);
    await atWork(second);
    const waiting = await give();
    const last = await give();
    await stop(waiting);
    expect(['cancelled', 'interrupted']).toContain((await end(waiting)).status);
    await stop(second);
    expect((await end(second)).status).toBe('interrupted');
    await atWork(last);
    expect(await status(first)).toBe('running');
    for (const task of [first, last]) letEnd(task);
    for (const task of [first, last])
      expect(await end(task)).toMatchObject({ status: 'completed', error: null });
    expect(startedOn(host)).toEqual([first.turnId, second.turnId, last.turnId]);
  });

  it('runs what waited, two at a time, after Core was away', async () => {
    const { core, host, give } = await openTwoPlaces();
    host.worker = completeTurn;
    await host.disconnect();
    const tasks = [await give(), await give(), await give()];
    await core.stop();
    const next: Core = await startCore({
      ...{ dataRoot: core.dataRoot, mode: 'server', identified: true },
    });
    await host.connect();
    for (const task of tasks)
      expect(await endOfTask(next, host, task, seed.team.owner)).toMatchObject({
        ...{ status: 'completed', error: null },
      });
    expect(startedOn(host).sort()).toEqual(tasks.map(({ turnId }) => turnId).sort());
  });
});
