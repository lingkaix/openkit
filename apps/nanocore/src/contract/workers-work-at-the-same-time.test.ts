// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type Core,
  disposeCores,
  MOVABLE_CLOCK,
  ok,
  startCore,
} from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  applyOneWorkerPerSandbox,
  COMPLETED,
  completeTurn,
  endOfTask,
  eventually,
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
import { placementOrder, placementProbe } from '../test-support/placement-probe.js';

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

/** Opens a Host with room for two Workers, whose Workers work until the case lets them end. */
async function openTwoPlaces(clock?: typeof MOVABLE_CLOCK) {
  const { core, host } = await openWorkers(seed, undefined, clock);
  await applyOneWorkerPerSandbox(core, seed.team.administrator);
  await host.disconnect();
  host.capacity = 2;
  const ends = new Map<string, () => void>();
  const working = new Set<string>();
  let mostAtWork = 0;
  host.worker = async (turn) => {
    const mayEnd = new Promise<void>((resolve) => ends.set(turn.lineage.turnId, resolve));
    working.add(turn.lineage.turnId);
    mostAtWork = Math.max(mostAtWork, working.size);
    await turn.start();
    await mayEnd;
    working.delete(turn.lineage.turnId);
    turn.say('The work is done.');
    await turn.finish(COMPLETED);
  };
  await host.connect();
  const { workspaceId, owner } = seed.team;
  return {
    ...{ core, host },
    mostAtWork: () => mostAtWork,
    waitsForAPlace: (task: WorkerTask) =>
      expect
        .poll(async () => (await readTask(core, task, owner)).startWait?.reason, {
          timeout: 30_000,
        })
        .toBe('host_places_in_use'),
    give: () => startTask(core, workspaceId, owner),
    atWork: (task: WorkerTask) => workerTurn(host, task),
    letEnd: ({ turnId }: WorkerTask) => ends.get(turnId)?.(),
    end: (task: WorkerTask) => endOfTask(core, host, task, owner),
    status: async (task: WorkerTask) => (await readTask(core, task, owner)).status,
    stop: async (task: WorkerTask) =>
      ok(await core.call('turn.interrupt', { ...task }, owner.session)),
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
    const { host, give, atWork, letEnd, end, status, waitsForAPlace, mostAtWork } =
      await openTwoPlaces();
    const [first, second] = [await give(), await give()];
    await atWork(first);
    await atWork(second);
    const [third, fourth] = [await give(), await give()];
    await waitsForAPlace(third);
    await waitsForAPlace(fourth);
    // Both places were free. The Host can report these two starts in either order.
    const initial = startedOn(host);
    expect(initial.toSorted()).toEqual([first.turnId, second.turnId].sort());

    letEnd(second);
    await atWork(third);
    expect(await status(first)).toBe('running');
    // One place became free, and the third Turn has it. The fourth and a younger one both wait.
    const fifth = await give();
    await waitsForAPlace(fifth);
    await waitsForAPlace(fourth);
    expect(startedOn(host)).toEqual([...initial, third.turnId]);
    for (const task of [first, third]) letEnd(task);
    await atWork(fourth);
    await atWork(fifth);
    for (const task of [fourth, fifth]) letEnd(task);
    for (const task of [first, second, third, fourth, fifth])
      expect(await end(task)).toMatchObject({ status: 'completed', error: null });
    expect(startedOn(host).slice(0, 3)).toEqual([...initial, third.turnId]);
    expect(startedOn(host).slice(3).sort()).toEqual([fourth.turnId, fifth.turnId].sort());
    expect(mostAtWork()).toBe(2);
    expect(host.failure).toBeUndefined();
  });

  it('keeps a Worker at work while a person stops another one, or a Turn that still waits', async () => {
    const { core, host, give, atWork, letEnd, end, status, stop } =
      await openTwoPlaces(MOVABLE_CLOCK);
    const [first, second] = [await give(), await give()];
    await atWork(first);
    await atWork(second);
    const initial = startedOn(host);
    expect(initial.toSorted()).toEqual([first.turnId, second.turnId].sort());
    const waiting = await give();
    const last = await give();
    await stop(waiting);
    expect(['cancelled', 'interrupted']).toContain((await end(waiting)).status);
    await stop(second);
    await expect
      .poll(
        () =>
          host.commands.some(
            ({ operation, body }) =>
              operation === 'turn.interrupt' && body?.turnId === second.turnId
          ),
        { timeout: 30_000 }
      )
      .toBe(true);
    // This Worker does not end when it is asked to. Core ends it after half a minute.
    await core.passTime(31_000);
    expect((await end(second)).status).toBe('interrupted');
    await atWork(last);
    expect(await status(first)).toBe('running');
    for (const task of [first, last]) letEnd(task);
    for (const task of [first, last])
      expect(await end(task)).toMatchObject({ status: 'completed', error: null });
    expect(startedOn(host)).toEqual([...initial, last.turnId]);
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
  it('starts the oldest waiting Turn of each Workspace before younger ones after Core was away', async () => {
    const places = await openTwoPlaces();
    const { core, host } = places;
    const { workspaceId, owner } = seed.team;
    const other = ok(await core.call('workspace.create', { name: 'Other' }, owner.session)).id;
    await host.disconnect();
    const a1 = await startTask(core, workspaceId, owner);
    const b1 = await startTask(core, other, owner);
    const a2 = await startTask(core, workspaceId, owner);
    const b2 = await startTask(core, other, owner);
    const { picked, firstTwo } = await runAfterRestart(places, [a1, b1, a2, b2]);
    expect(picked.slice(0, 2)).toEqual([a1.turnId, b1.turnId]);
    expect(picked.slice(2).sort()).toEqual([a2.turnId, b2.turnId].sort());
    if (firstTwo.includes(a2.turnId)) expect(firstTwo).toContain(a1.turnId);
    if (firstTwo.includes(b2.turnId)) expect(firstTwo).toContain(b1.turnId);
  });

  it('lets Workspaces take turns after Core restarts and gives both places to ready Turns', async () => {
    const places = await openTwoPlaces();
    const { core, host } = places;
    const { workspaceId, owner } = seed.team;
    const other = ok(await core.call('workspace.create', { name: 'Other' }, owner.session)).id;
    await host.disconnect();
    const eldest = await startTask(core, workspaceId, owner);
    const middle = await startTask(core, workspaceId, owner);
    const youngest = await startTask(core, other, owner);
    const { picked, firstTwo } = await runAfterRestart(places, [eldest, middle, youngest]);
    expect(firstTwo).toContain(eldest.turnId);
    expect(picked, 'First live history.goal.task.scope reads').toEqual([
      eldest.turnId,
      youngest.turnId,
      middle.turnId,
    ]);
  });

  async function runAfterRestart(
    { core, host, atWork, letEnd }: Awaited<ReturnType<typeof openTwoPlaces>>,
    tasks: WorkerTask[]
  ) {
    await core.stop();
    const next = await startCore({
      dataRoot: core.dataRoot,
      mode: 'server',
      identified: true,
      ...placementProbe,
    });
    await expect
      .poll(() => placementOrder(next.output()).picked.sort(), {
        message: 'Expected all offline history.goal.task.scope reads before reconnect',
      })
      .toEqual(tasks.map(({ turnId }) => turnId).sort());
    const beforeConnect = next.output().length;
    await host.connect();
    const firstTwo = await eventually(
      'two Workers at work together',
      async () => (host.turns.length >= 2 ? startedOn(host) : undefined),
      host
    );
    expect(firstTwo).toHaveLength(2);
    const remaining = tasks.filter((task) => !firstTwo.includes(task.turnId));
    expect(remaining).toHaveLength(tasks.length - 2);
    for (const task of tasks) if (firstTwo.includes(task.turnId)) letEnd(task);
    for (const task of remaining) await atWork(task);
    for (const task of remaining) letEnd(task);
    for (const task of tasks)
      expect(await endOfTask(next, host, task, seed.team.owner)).toMatchObject({
        status: 'completed',
      });
    await host.disconnect();
    await next.stop();

    // Selection rotates by Workspace, but a Turn still preparing cannot hold a place for itself.
    const { picked, ready } = placementOrder(next.output().slice(beforeConnect));
    const rest = remaining.map(({ turnId }) => turnId).sort();
    expect(picked, 'Missing live history.goal.task.scope read').toHaveLength(tasks.length);
    expect(ready, 'Missing execution.worker-checkpoint.begin reply').toHaveLength(tasks.length);
    expect(firstTwo.toSorted()).toEqual(ready.slice(0, 2).sort());
    expect(ready.slice(2).sort()).toEqual(rest);
    expect(startedOn(host).slice(2).sort()).toEqual(rest);
    return { picked, firstTwo };
  }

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
