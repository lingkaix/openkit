// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type Core,
  disposeCores,
  ok,
  type Person,
  readStandingConfig,
  SERVER_RUNTIME_KEY,
} from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  applyOneWorkerPerSandbox,
  COMPLETED,
  endOfTask,
  type OutsideHost,
  openBeforeTheHost,
  openWorkers,
  readTask,
  seedWorkers,
  startTask,
  type WorkerSeed,
  type WorkerTask,
  workerTurn,
} from '../test-support/outside-host.js';

/*
 * Concurrent Sandbox capacity on a NanoHost has one setting (`nanohost.maxSandboxes`), works for
 * every value from 1 up, defaults from the Host machine capacity, and clamps values above the
 * machine ceiling without restarting Core (sprint-host Standard 3).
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

async function applyMaxSandboxes(
  core: Core,
  administrator: Person,
  maxSandboxes?: number,
  extraNanoHost?: Readonly<Record<string, unknown>>
): Promise<{
  readonly outcome: string;
  readonly horizons: readonly { readonly fieldPath: string; readonly horizon: string }[];
}> {
  const current = await readStandingConfig(core, administrator.session, SERVER_RUNTIME_KEY);
  const nextHost: Record<string, unknown> = {
    ...((current.document?.nanohost as Record<string, unknown> | undefined) ?? {}),
    ...(extraNanoHost ?? {}),
  };
  if (maxSandboxes === undefined) {
    delete nextHost.maxSandboxes;
  } else {
    nextHost.maxSandboxes = maxSandboxes;
  }
  const nextDocument: Record<string, unknown> = { ...current.document };
  if (Object.keys(nextHost).length === 0) {
    delete nextDocument.nanohost;
  } else {
    nextDocument.nanohost = nextHost;
  }
  const requestId = randomUUID();
  const applied = ok(
    await core.call(
      'config.apply',
      {
        requestId,
        key: SERVER_RUNTIME_KEY,
        expectedReadSet: current.readSet,
        text: JSON.stringify(nextDocument),
        remove: false,
        reason:
          maxSandboxes === undefined
            ? 'Clear nanohost.maxSandboxes for Host capacity test.'
            : `Set nanohost.maxSandboxes = ${maxSandboxes} for Host capacity test.`,
      },
      administrator.session,
      requestId
    )
  );
  expect(applied.outcome).toBe('active');
  return applied;
}

/** Keeps each Worker at work until the case ends it, and returns how to end the Worker of each Turn. */
function holdWorkers(host: OutsideHost): Map<string, () => void> {
  const ends = new Map<string, () => void>();
  host.worker = async (turn) => {
    const mayEnd = new Promise<void>((resolve) => ends.set(turn.lineage.turnId, resolve));
    await turn.start();
    await mayEnd;
    turn.say('The work is done.');
    await turn.finish(COMPLETED);
  };
  return ends;
}

describe('many Sandboxes on one NanoHost', () => {
  it('runs more than two Sandboxes concurrently and applies nanohost.maxSandboxes from 1 up with machine-ceiling clamping', async () => {
    const { core, host } = await openWorkers(seed);
    const { workspaceId, owner, administrator } = seed.team;
    await applyOneWorkerPerSandbox(core, administrator);

    await host.disconnect();
    host.capacity = 6;
    const ends = holdWorkers(host);
    await host.connect();

    const setupDefault = ok(await core.call('diagnostics.setup', {}, administrator.session));
    expect(setupDefault.runtimeConfig.nanoHostSandboxCapacity).toEqual({
      desired: null,
      effective: 6,
      machineMax: 6,
    });

    // Four concurrent Tasks run simultaneously in four separate Sandboxes.
    const four: WorkerTask[] = [
      await startTask(core, workspaceId, owner),
      await startTask(core, workspaceId, owner),
      await startTask(core, workspaceId, owner),
      await startTask(core, workspaceId, owner),
    ];
    for (const task of four) await workerTurn(host, task);
    for (const task of four) {
      expect((await readTask(core, task, owner)).status).toBe('running');
    }
    for (const task of four) ends.get(task.turnId)?.();
    for (const task of four) {
      expect((await endOfTask(core, host, task, owner)).status).toBe('completed');
    }

    // Configure nanohost.maxSandboxes = 3 without restarting Core; reconnect applies it.
    const applied3 = await applyMaxSandboxes(core, administrator, 3);
    expect(applied3.horizons).toContainEqual(
      expect.objectContaining({ fieldPath: 'nanohost', horizon: 'sandbox-quiescence' })
    );
    await host.disconnect();
    await host.connect();

    const setup3 = ok(await core.call('diagnostics.setup', {}, administrator.session));
    expect(setup3.runtimeConfig.nanoHostSandboxCapacity).toEqual({
      desired: 3,
      effective: 3,
      machineMax: 6,
    });

    const beforeBatch3 = host.turns.length;
    const batch3: WorkerTask[] = [
      await startTask(core, workspaceId, owner),
      await startTask(core, workspaceId, owner),
      await startTask(core, workspaceId, owner),
    ];
    for (const task of batch3) await workerTurn(host, task);
    const waiting4th = await startTask(core, workspaceId, owner);
    await new Promise((resolve) => setTimeout(resolve, 4_000));
    expect(host.turns.length).toBe(beforeBatch3 + 3);

    ends.get(batch3[0]!.turnId)?.();
    await workerTurn(host, waiting4th);
    for (const task of [batch3[1]!, batch3[2]!, waiting4th]) ends.get(task.turnId)?.();
    for (const task of [...batch3, waiting4th]) {
      expect((await endOfTask(core, host, task, owner)).status).toBe('completed');
    }

    // Configure nanohost.maxSandboxes = 1 and confirm single-slot concurrency works too.
    await applyMaxSandboxes(core, administrator, 1);
    await host.disconnect();
    await host.connect();
    expect(
      ok(await core.call('diagnostics.setup', {}, administrator.session)).runtimeConfig
        .nanoHostSandboxCapacity
    ).toEqual({ desired: 1, effective: 1, machineMax: 6 });

    // Configure nanohost.maxSandboxes = 32 above machine ceiling (6): Host clamps effective capacity to 6.
    const appliedCapped = await applyMaxSandboxes(core, administrator, 32);
    expect(appliedCapped.horizons).toContainEqual(
      expect.objectContaining({ fieldPath: 'nanohost', horizon: 'sandbox-quiescence' })
    );
    await host.disconnect();
    await host.connect();
    expect(
      ok(await core.call('diagnostics.setup', {}, administrator.session)).runtimeConfig
        .nanoHostSandboxCapacity
    ).toEqual({ desired: 32, effective: 6, machineMax: 6 });

    // Removing nanohost.maxSandboxes restores the Host machine default.
    await applyMaxSandboxes(core, administrator, undefined);
    await host.disconnect();
    await host.connect();
    expect(
      ok(await core.call('diagnostics.setup', {}, administrator.session)).runtimeConfig
        .nanoHostSandboxCapacity
    ).toEqual({ desired: null, effective: 6, machineMax: 6 });
    expect(host.failure).toBeUndefined();
  }, 180_000);

  it('restores the Host machine default through Ready when an explicit startup nanohost.maxSandboxes is cleared via safe reload', async () => {
    const { core, host } = await openBeforeTheHost(seed);
    const { workspaceId, owner, administrator } = seed.team;
    await applyMaxSandboxes(core, administrator, 2, { maxActiveTurnsPerSandbox: 1 });

    host.capacity = 6;
    const ends = holdWorkers(host);
    await host.connect();

    // Startup limit 2 is offered at admission and applied at Ready.
    expect(host.lastAdmittedMaxSandboxes).toBe(2);
    expect(
      ok(await core.call('diagnostics.setup', {}, administrator.session)).runtimeConfig
        .nanoHostSandboxCapacity
    ).toEqual({ desired: 2, effective: 2, machineMax: 6 });

    // Clear the explicit startup limit without restarting Core, then reconnect.
    const cleared = await applyMaxSandboxes(core, administrator, undefined);
    expect(cleared.horizons.every((entry) => entry.horizon !== 'restart-required')).toBe(true);
    await host.disconnect();
    await host.connect();

    // Offer MUST omit maxSandboxes and both Core and Host MUST adopt the machine default (6).
    expect(host.lastAdmittedMaxSandboxes).toBeUndefined();
    expect(
      ok(await core.call('diagnostics.setup', {}, administrator.session)).runtimeConfig
        .nanoHostSandboxCapacity
    ).toEqual({ desired: null, effective: 6, machineMax: 6 });

    // Prove more than the cleared startup limit (2) now run concurrently.
    const four: WorkerTask[] = [
      await startTask(core, workspaceId, owner),
      await startTask(core, workspaceId, owner),
      await startTask(core, workspaceId, owner),
      await startTask(core, workspaceId, owner),
    ];
    for (const task of four) await workerTurn(host, task);
    for (const task of four) ends.get(task.turnId)?.();
    for (const task of four) {
      expect((await endOfTask(core, host, task, owner)).status).toBe('completed');
    }
    expect(host.failure).toBeUndefined();
  }, 120_000);
});

describe('the limit of Workers in one Sandbox', () => {
  /** Opens a Host with this many places, whose Workers work until the case ends them. */
  async function openPlaces(places: number) {
    const { core, host } = await openWorkers(seed);
    const { workspaceId, owner, administrator } = seed.team;
    await host.disconnect();
    host.capacity = places;
    const ends = holdWorkers(host);
    await host.connect();
    return {
      core,
      host,
      setLimit: (maxActiveTurnsPerSandbox: number) =>
        applyMaxSandboxes(core, administrator, undefined, { maxActiveTurnsPerSandbox }),
      start: () => startTask(core, workspaceId, owner),
      sandboxOf: async (task: WorkerTask) =>
        (await workerTurn(host, task)).place.spec.incarnationId,
      complete: async (tasks: readonly WorkerTask[]) => {
        for (const task of tasks) ends.get(task.turnId)?.();
        for (const task of tasks)
          expect((await endOfTask(core, host, task, owner)).status).toBe('completed');
        expect(host.failure).toBeUndefined();
      },
    };
  }

  it('also holds for a Sandbox that runs already when it is lowered, and ends none of its Workers', async () => {
    // Lifecycle contract: a join needs fewer Workers inside than the configured limit, and lowering it evicts nobody.
    const { setLimit, start, sandboxOf, complete } = await openPlaces(3);
    const first = await start();
    const shared = await sandboxOf(first);
    const second = await start();
    expect(await sandboxOf(second)).toBe(shared);

    await setLimit(2);
    const third = await start();
    expect(await sandboxOf(third)).not.toBe(shared);
    await complete([first, second, third]);
  }, 120_000);

  it('lets the next Worker wait when it is lowered and the Host has no other place', async () => {
    const { core, host, setLimit, start, sandboxOf, complete } = await openPlaces(1);
    const first = await start();
    const shared = await sandboxOf(first);
    const second = await start();
    expect(await sandboxOf(second)).toBe(shared);

    await setLimit(2);
    const third = await start();
    await expect
      .poll(async () => (await readTask(core, third, seed.team.owner)).startWait?.reason, {
        timeout: 30_000,
      })
      .toBe('host_places_in_use');
    expect(host.turns).toHaveLength(2);
    await complete([first, second]);
    expect(await sandboxOf(third)).not.toBe(shared);
    await complete([third]);
  }, 120_000);

  it.each([1, 2])(
    'lets a Sandbox that was made for %i take no more when it is raised',
    async (places) => {
      const { setLimit, start, sandboxOf, complete } = await openPlaces(2);
      await setLimit(places);
      const inside = [await start()];
      const sandbox = await sandboxOf(inside[0]!);
      while (inside.length < places) {
        const next = await start();
        expect(await sandboxOf(next)).toBe(sandbox);
        inside.push(next);
      }

      await setLimit(4);
      const next = await start();
      expect(await sandboxOf(next)).not.toBe(sandbox);
      await complete([...inside, next]);
    },
    120_000
  );
});
