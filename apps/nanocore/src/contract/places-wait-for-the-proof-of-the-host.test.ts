// openkit-test-platform: posix
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  disposeCores,
  MOVABLE_CLOCK,
  ok,
  type Person,
  startCore,
} from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  applyOneWorkerPerSandbox,
  endOfTask,
  openWorkers,
  readTask,
  seedWorkers,
  startTask,
  type WorkerSeed,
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

// The Host of these cases has room for one Worker.
describe('the place of a Worker on the Host', () => {
  it('goes to other work only after the Host proved that the first Worker is gone', async () => {
    // A-FLT-16, A-FLT-28
    const { workspaceId, owner, administrator } = seed.team;
    const { core, host } = await openWorkers(seed);
    await applyOneWorkerPerSandbox(core, administrator);
    host.stops = false;
    const first = await startTask(core, workspaceId, owner);
    await workerTurn(host, first);
    const second = await startTask(core, workspaceId, owner);
    await startOfAWorker();
    expect(host.failure).toBeUndefined();
    expect(host.turns).toHaveLength(1);

    host.stops = true;
    expect((await endOfTask(core, host, second, owner)).status).toBe('completed');
    expect((await readTask(core, first, owner)).status).toBe('completed');
  });

  it('is not given to other work after a crash of Core before the same proof', async () => {
    // A-FLT-16, A-FLT-28
    const { workspaceId, owner } = seed.team;
    const { core, host } = await openWorkers(seed);
    const ordinary = host.worker;
    host.worker = (turn) => turn.start();
    host.stops = false;
    await workerTurn(host, await startTask(core, workspaceId, owner));
    await core.kill();
    await host.disconnect();

    const next = await startCore({ dataRoot: core.dataRoot, mode: 'server', identified: true });
    await host.connect();
    host.worker = ordinary;
    const second = await startTask(next, workspaceId, owner);
    await startOfAWorker();
    expect(host.turns).toHaveLength(1);
    expect(host.failure).toBeUndefined();

    host.stops = true;
    expect((await endOfTask(next, host, second, owner)).status).toBe('completed');
  });

  it('is free for later work after Core stopped and started just when a Worker had ended', async () => {
    // A-SBX-30
    const { workspaceId, owner } = seed.team;
    const { core, host } = await openWorkers(seed);
    const first = await startTask(core, workspaceId, owner);
    expect((await endOfTask(core, host, first, owner)).status).toBe('completed');
    await core.stop();
    await host.disconnect();

    const next = await startCore({ dataRoot: core.dataRoot, mode: 'server', identified: true });
    await host.connect();
    const later = await startTask(next, workspaceId, owner);
    expect((await endOfTask(next, host, later, owner)).status).toBe('completed');
  });

  it('is free when the proof comes after the time for the stop is over, also after a crash of Core', async () => {
    // A-FLT-16, A-FLT-50, A-FLT-53
    const { workspaceId, owner, administrator } = seed.team;
    const { core, host } = await openWorkers(seed);
    const ordinary = host.worker;
    host.worker = (turn) => turn.start();
    host.stops = false;
    const { place } = await workerTurn(host, await startTask(core, workspaceId, owner));
    await core.kill();
    await host.disconnect();

    const next = await startCore({
      dataRoot: core.dataRoot,
      mode: 'server',
      identified: true,
      ...MOVABLE_CLOCK,
    });
    await host.connect();
    host.worker = ordinary;
    const second = await startTask(next, workspaceId, owner);
    const stateOfTheSandbox = async () =>
      ok(await next.call('administration.cleanup-read', {}, administrator.session)).items.find(
        ({ source, target }: { source: string; target?: { sandboxRuntimeId?: string } }) =>
          source === 'sandbox-runtime' && target?.sandboxRuntimeId === place.spec.incarnationId
      )?.state?.lifecycleState;
    await expect.poll(stateOfTheSandbox, { timeout: 30_000 }).toBe('closing');
    // Core asks for a stop for two minutes. After that the Sandbox counts as lost, and its place is taken.
    for (let step = 0; step < 5; step += 1) {
      await next.passTime(26_000);
      // The Host stays connected, so it reports again within the time that Core waits for a silent one.
      await new Promise((resolve) => setTimeout(resolve, 2_000));
    }
    await expect.poll(stateOfTheSandbox, { timeout: 30_000 }).toBe('lost');
    expect(
      ok(await next.call('nanohost.runtime-target', {}, administrator.session)).physicalEpoch
    ).not.toBeNull();
    expect(host.failure).toBeUndefined();
    expect(host.turns).toHaveLength(1);

    host.stops = true;
    expect((await endOfTask(next, host, second, owner)).status).toBe('completed');
  }, 300_000);

  it('is given up after a crash of Core only by an administrator who knows its current state', async () => {
    // A-POL-60, A-POL-65
    const { workspaceId, owner, member, outsider, administrator } = seed.team;
    const { core, host } = await openWorkers(seed);
    host.worker = (turn) => turn.start();
    host.stops = false;
    const task = await startTask(core, workspaceId, owner);
    await workerTurn(host, task);
    await core.kill();
    await host.disconnect();

    const next = await startCore({ dataRoot: core.dataRoot, mode: 'server', identified: true });
    await host.connect();
    const end = await endOfTask(next, host, task, owner);
    const { items } = ok(await next.call('administration.cleanup-read', {}, administrator.session));
    const { attemptId } = items.find(
      ({ target }: { target: { attemptId?: string; turnId?: string } }) =>
        target.attemptId && target.turnId === task.turnId
    ).target;
    const scopes = [{ scopeRef: 'unknown', missingHandoffRefs: [] }];
    const abandonment = { attemptId, expectedRevision: 1_000_000, scopes };
    const abandon = (person: Person) =>
      next.call('administration.attempt-abandon', abandonment, person.session);
    for (const person of [owner, member, outsider])
      expect((await abandon(person)).status).toBe(403);
    // Not even the administrator abandons it from an outdated view.
    expect(await abandon(administrator)).toMatchObject({
      status: 409,
      body: { code: 'revision_conflict' },
    });

    expect(await readTask(next, task, owner)).toEqual(end);
  });
});
