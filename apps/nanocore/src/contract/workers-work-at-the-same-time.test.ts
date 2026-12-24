// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  type Core,
  disposeCores,
  ok,
  startCore,
  stopCaseCores,
} from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  COMPLETED,
  completeTurn,
  endOfTask,
  firstRun,
  type OutsideHost,
  openWorkers,
  readTask,
  scheduleWork,
  seedWorkers,
  startTask,
  type WorkerSeed,
  type WorkerTask,
  workerTurn,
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
  it('starts the oldest work first after Core was away, whichever Workspace it is in', async () => {
    const { core, host, atWork, letEnd } = await openTwoPlaces();
    const { workspaceId, owner } = seed.team;
    const other = ok(await core.call('workspace.create', { name: 'Other' }, owner.session)).id;
    await host.disconnect();
    const tasks: WorkerTask[] = [];
    for (const place of [workspaceId, other, workspaceId, other])
      tasks.push(await startTask(core, place, owner));
    await core.stop();
    const next: Core = await startCore({
      ...{ dataRoot: core.dataRoot, mode: 'server', identified: true },
    });
    await host.connect();
    const [first, second, third, fourth] = tasks as [
      WorkerTask,
      WorkerTask,
      WorkerTask,
      WorkerTask,
    ];
    await atWork(first);
    await atWork(second);
    expect(startedOn(host)).toEqual([first.turnId, second.turnId]);
    for (const task of [first, second]) letEnd(task);
    await atWork(third);
    await atWork(fourth);
    for (const task of [third, fourth]) letEnd(task);
    for (const task of tasks)
      expect(await endOfTask(next, host, task, owner)).toMatchObject({ status: 'completed' });
    expect(startedOn(host)).toEqual(tasks.map(({ turnId }) => turnId));
  });

  it('lets 20 Turns wait, and refuses more until one of them has started', async () => {
    const { core, give, atWork, letEnd, status } = await openTwoPlaces();
    const { workspaceId, owner } = seed.team;
    const newThread = async (): Promise<string> => {
      const input = { workspaceId, name: 'More', visibility: 'workspace' };
      return ok(await core.call('thread.create', input, owner.session)).id;
    };
    const ask = (threadId: string, requestId: string = randomUUID()) => {
      const input = { workspaceId, threadId, input: 'Do the work.' };
      return core.call('task.start', input, owner.session, requestId);
    };
    const [first, second] = [await give(), await give()];
    await atWork(first);
    await atWork(second);
    const oldest = await give();
    for (let waiting = 1; waiting < 18; waiting += 1) await give();

    // Two more can wait. Of three requests that come together, one starts nothing now or later.
    const threads = [await newThread(), await newThread(), await newThread()];
    const requests = threads.map((threadId) => ({ threadId, requestId: randomUUID() }));
    const replies = await Promise.all(
      requests.map(({ threadId, requestId }) => ask(threadId, requestId))
    );
    const outcomes = await Promise.all(
      replies.map(async ({ body }, index) => {
        if (!body.turn) return body.code;
        const turnId = body.turn.id;
        const { status, error } = await readTask(
          core,
          { workspaceId, threadId: threads[index]!, turnId },
          owner
        );
        return error?.code ?? status;
      })
    );
    expect(outcomes.filter((outcome) => outcome === 'scheduler_queue_full')).toHaveLength(1);

    const late = await newThread();
    const refused = await ask(late);
    expect([refused.status, refused.body.code]).toEqual([409, 'scheduler_queue_full']);
    const items = await core.call('thread.items', { workspaceId, threadId: late }, owner.session);
    expect(ok(items).items).toEqual([]);
    const accepted = outcomes.findIndex((outcome) => outcome !== 'scheduler_queue_full');
    const { threadId, requestId } = requests[accepted]!;
    expect(ok(await ask(threadId, requestId)).turn.id).toBe(replies[accepted]!.body.turn.id);

    letEnd(first);
    await atWork(oldest);
    expect(await status(second)).toBe('running');
    await expect
      .poll(async () => (await ask(late)).body.turn?.status, { timeout: 30_000 })
      .toBe('pending');
  }, 300_000);

  it('counts scheduled work among the 20 that wait, and admits it when there is room', async () => {
    const { core, give, atWork, letEnd } = await openTwoPlaces();
    const { workspaceId, owner } = seed.team;
    const [first, second] = [await give(), await give()];
    await atWork(first);
    await atWork(second);
    const oldest = await give();
    for (let waiting = 1; waiting < 20; waiting += 1) await give();

    const due = new Date(Date.now() + 1000).toISOString();
    const scheduled = await scheduleWork(core, workspaceId, owner, due);
    await new Promise((resolve) => setTimeout(resolve, 6000));
    const place = { workspaceId, threadId: scheduled.threadId };
    expect(ok(await core.call('thread.items', place, owner.session)).items).toEqual([]);

    letEnd(first);
    await atWork(oldest);
    await firstRun(core, workspaceId, owner, scheduled);
    const thread = { workspaceId, name: 'More', visibility: 'workspace' };
    const threadId = ok(await core.call('thread.create', thread, owner.session)).id;
    const input = { workspaceId, threadId, input: 'Do the work.' };
    expect(await core.call('task.start', input, owner.session)).toMatchObject({
      ...{ status: 409, body: { code: 'scheduler_queue_full' } },
    });
  }, 300_000);
});
