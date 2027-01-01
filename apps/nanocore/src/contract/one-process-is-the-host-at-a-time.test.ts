// openkit-test-platform: posix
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
  accepted,
  endOfTask,
  eventually,
  type OutsideHost,
  openBeforeTheHost,
  openWorkers,
  readTask,
  seedWorkers,
  startTask,
  type WorkerSeed,
  workerTurn,
} from '../test-support/outside-host.js';

/*
 * Two processes can hold the credential of one Host: somebody starts it twice, or copies the machine.
 * Core works with one of them at a time (A-FLT-22, A-FLT-24). A connection that still answers keeps its
 * place beside a newer one, and a connection that is dead without a word gives its place to the newer one,
 * because that is how a Host comes back after a lost network. The other process gets no work, and a process
 * that lost its place does not get it back while it still has its old Sandboxes.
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
const refused = /Core did not (accept|admit) the Host/;
/** A Host ends on 409. On 503 it connects again, so a replaced process would never end. */
const replaced = /Core did not accept the Host: 409/;

/** Starts a Task on one process of the Host, and waits until a person sees that its Worker works. */
async function workingTask(core: Core, host: OutsideHost, threadId?: string) {
  const { workspaceId, owner } = seed.team;
  const ordinary = host.worker;
  host.worker = (turn) => turn.start();
  const task = await startTask(core, workspaceId, owner, threadId);
  const worker = await workerTurn(host, task);
  await eventually('the first report', async () =>
    (await readTask(core, task, owner)).status === 'running' ? true : undefined
  );
  host.worker = ordinary;
  return { task, worker };
}

/** Another process tries to be the Host. The one that works notices nothing: a real Host ends with all its work when Core refuses its exchange. */
async function isRefusedBeside(host: OutsideHost, other: OutsideHost) {
  await expect(other.connect()).rejects.toThrow(refused);
  await pause(1000);
  expect(host.failure).toBeUndefined();
}

/** Tries it for longer than Core waits for a silent Host. */
async function isRefusedAgainAndAgain(core: Core, host: OutsideHost, other: OutsideHost) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await isRefusedBeside(host, other);
    await core.passTime(26_000);
    await pause(2_000); // The Host that works reports again.
  }
  await isRefusedBeside(host, other);
}

describe('a Host that connects again before Core sees that its earlier connection is closed', () => {
  it.each([1, 3])(
    'keeps its running Worker after %i refused connections',
    async (times) => {
      // A-FLT-39
      const { workspaceId, owner } = seed.team;
      const { core, host } = await openWorkers(seed);
      const { task, worker } = await workingTask(core, host);
      for (let refusal = 0; refusal < times; refusal += 1) {
        await expect(host.secondConnection().connect()).rejects.toThrow(refused);
        await pause(1000); // Core stores the end of the refused connection first.
      }
      // An operator reads why, and the log does not grow with each call of a refused Host.
      expect(core.output().match(/^nanohost_transport_admission_refused .*$/gm)).toEqual([
        'nanohost_transport_admission_refused reason=host_connected',
      ]);

      // Now the earlier connection is closed too. The Host is there within the time that it has.
      await host.disconnect();
      await expect
        .poll(() => host.connect().then(() => 'accepted', String), {
          timeout: 20_000,
          interval: 500,
        })
        .toBe('accepted');
      worker.say('The work is done.');
      accepted(await worker.finish());
      expect((await endOfTask(core, host, task, owner)).status).toBe('completed');
      const next = await startTask(core, workspaceId, owner, task.threadId);
      expect((await endOfTask(core, host, next, owner)).status).toBe('completed');
    },
    120_000
  );
});

describe('a Host whose connection died without a word to Core', () => {
  it('is back while Core still counts the dead connection as open, and keeps its running Worker', async () => {
    // A-FLT-39
    const { owner } = seed.team;
    seed.needHost();
    const { core, host } = await openBeforeTheHost(seed);
    host.canLoseNetwork = true;
    await host.connect();
    const { task, worker } = await workingTask(core, host);
    await host.loseNetwork();
    await expect
      .poll(() => host.connect().then(() => 'accepted', String), { timeout: 20_000, interval: 500 })
      .toBe('accepted');
    worker.say('The work is done.');
    accepted(await worker.finish());
    expect((await endOfTask(core, host, task, owner)).status).toBe('completed');
  }, 120_000);
});

describe('a second process with the credential of the Host', () => {
  it('gets no place when both come at the same time, and the one with the place works', async () => {
    // A-FLT-22, A-FLT-24
    const { workspaceId, owner } = seed.team;
    seed.needHost();
    const { core, host } = await openBeforeTheHost(seed);
    const processes = [host, host.another()];
    const starts = await Promise.allSettled(processes.map((process) => process.connect()));
    expect(starts.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);

    const working = processes[starts.findIndex(({ status }) => status === 'fulfilled')];
    if (!working) throw new Error('No process has the place.');
    const task = await startTask(core, workspaceId, owner);
    expect((await endOfTask(core, working, task, owner)).status).toBe('completed');
    expect(working.failure).toBeUndefined();
  }, 120_000);

  it('gets no work while the first one works, and does not end the work of it', async () => {
    // A-FLT-22, A-FLT-24
    const { workspaceId, owner } = seed.team;
    const { core, host } = await openWorkers(seed, undefined, MOVABLE_CLOCK);
    const { task, worker } = await workingTask(core, host);
    const second = host.another();

    await isRefusedAgainAndAgain(core, host, second);
    worker.say('The work is done.');
    accepted(await worker.finish());
    expect((await endOfTask(core, host, task, owner)).status).toBe('completed');

    const next = await startTask(core, workspaceId, owner, task.threadId);
    expect((await endOfTask(core, host, next, owner)).status).toBe('completed');
    expect(second.turns).toHaveLength(0);
  }, 240_000);

  it('takes the place of the first one when that is gone, and keeps it when the first one is back', async () => {
    // A-FLT-22, A-FLT-24, A-FLT-41
    const { workspaceId, owner } = seed.team;
    const { core, host: first } = await openWorkers(seed, undefined, MOVABLE_CLOCK);
    const { task: lost } = await workingTask(core, first);
    await first.disconnect();
    const second = first.another();
    await second.connect();
    const end = await endOfTask(core, second, lost, owner);
    expect(end).toMatchObject({
      status: 'interrupted',
      error: { code: 'worker_outcome_unknown' },
    });

    // The first process still has its Sandbox. It gets no place next to the second one, nor in its absence.
    const { task, worker } = await workingTask(core, second, lost.threadId);
    await isRefusedAgainAndAgain(core, second, first);
    await second.disconnect();
    await expect(first.connect()).rejects.toThrow(replaced);
    await second.connect();

    worker.say('The work is done.');
    accepted(await worker.finish());
    expect((await endOfTask(core, second, task, owner)).status).toBe('completed');
    const next = await startTask(core, workspaceId, owner);
    expect((await endOfTask(core, second, next, owner)).status).toBe('completed');
    expect(await readTask(core, lost, owner)).toEqual(end);
    expect(first.turns).toHaveLength(1);
  }, 240_000);

  it('stops naming the old Sandbox to the successor so the next Turn on the same files runs, also after Core restarts', async () => {
    // A-FLT-22, T26
    const { workspaceId, owner } = seed.team;
    const { core, host } = await openWorkers(seed);
    const { task: lost } = await workingTask(core, host);
    const priorSandboxId = host.turns[0]!.place.spec.incarnationId as string;

    host.holdsPriorEpochClaims = true;
    await host.restart();
    const end = await endOfTask(core, host, lost, owner);
    expect(end).toMatchObject({
      status: 'interrupted',
      error: { code: 'worker_outcome_unknown' },
    });

    // Core must stop naming the old Sandbox once S13 settles so the successor frees its place and files.
    await expect
      .poll(() => host.desiredObjects.some(({ id }) => id === priorSandboxId), {
        timeout: 15_000,
        interval: 200,
      })
      .toBe(false);
    const next = await startTask(core, workspaceId, owner, lost.threadId);
    expect((await endOfTask(core, host, next, owner)).status).toBe('completed');

    // After a restart of Core, the old Sandbox stays omitted and another Turn on the same files runs.
    await core.stop();
    await host.disconnect();
    const restarted = await startCore({
      dataRoot: core.dataRoot,
      mode: 'server',
      identified: true,
    });
    await host.connect();
    expect(host.desiredObjects.some(({ id }) => id === priorSandboxId)).toBe(false);
    const afterCoreRestart = await startTask(restarted, workspaceId, owner, lost.threadId);
    expect((await endOfTask(restarted, host, afterCoreRestart, owner)).status).toBe('completed');
    expect(host.failure).toBeUndefined();
  }, 180_000);

  it('refuses a replaced Host process even after its successor loses its lease and becomes unreachable', async () => {
    // A-FLT-22, A-FLT-24
    const { workspaceId, owner, administrator } = seed.team;
    const { core, host: first } = await openWorkers(seed, undefined, MOVABLE_CLOCK);
    const { task: lost } = await workingTask(core, first);
    await first.disconnect();

    const second = first.another();
    await second.connect();
    expect((await endOfTask(core, second, lost, owner)).status).toBe('interrupted');
    const secondTask = await startTask(core, workspaceId, owner, lost.threadId);
    expect((await endOfTask(core, second, secondTask, owner)).status).toBe('completed');

    // Now the successor disappears until its 60 s lease expires and the Host becomes Unreachable.
    await second.disconnect();
    await core.passTime(61_000);
    await expect
      .poll(
        async () =>
          ok(await core.call('nanohost.runtime-target', {}, administrator.session)).physicalEpoch,
        { timeout: 30_000, interval: 100 }
      )
      .toBeNull();

    // The replaced first process must still be refused when it returns on a fresh connection.
    await expect(first.connect()).rejects.toThrow(replaced);

    // A third fresh process succeeds on the same Thread.
    const third = second.another();
    await third.connect();
    const thirdTask = await startTask(core, workspaceId, owner, lost.threadId);
    expect((await endOfTask(core, third, thirdTask, owner)).status).toBe('completed');
    expect(third.failure).toBeUndefined();
  }, 180_000);
});
