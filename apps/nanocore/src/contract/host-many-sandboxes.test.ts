// openkit-test-platform: posix
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Core, disposeCores, ok } from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  applyOneWorkerPerSandbox,
  COMPLETED,
  endOfTask,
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

async function writeMaxSandboxes(core: Core, maxSandboxes?: number): Promise<void> {
  const path = join(core.dataRoot, 'config', 'server.jsonc');
  const current = JSON.parse(await readFile(path, 'utf8')) as {
    nanohost?: Record<string, unknown>;
    [key: string]: unknown;
  };
  const nextHost = { ...current.nanohost };
  if (maxSandboxes === undefined) {
    delete nextHost.maxSandboxes;
  } else {
    nextHost.maxSandboxes = maxSandboxes;
  }
  await writeFile(path, JSON.stringify({ ...current, nanohost: nextHost }));
}

describe('many Sandboxes on one NanoHost', () => {
  it('runs more than two Sandboxes concurrently and applies nanohost.maxSandboxes from 1 up with machine-ceiling clamping', async () => {
    const { core, host } = await openWorkers(seed);
    const { workspaceId, owner, administrator } = seed.team;
    await applyOneWorkerPerSandbox(core, administrator);

    await host.disconnect();
    host.capacity = 6;
    const ends = new Map<string, () => void>();
    host.worker = async (turn) => {
      const mayEnd = new Promise<void>((resolve) => ends.set(turn.lineage.turnId, resolve));
      await turn.start();
      await mayEnd;
      turn.say('The work is done.');
      await turn.finish(COMPLETED);
    };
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
    await writeMaxSandboxes(core, 3);
    const reload3 = ok(
      await core.call('runtime.reload', { mode: 'safe', dryRun: false }, administrator.session)
    );
    expect(reload3.plan.requiresRestart).toEqual([]);
    expect(reload3.plan.deferred).toContainEqual(
      expect.objectContaining({ path: 'nanohost.maxSandboxes' })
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
    await writeMaxSandboxes(core, 1);
    ok(await core.call('runtime.reload', { mode: 'safe', dryRun: false }, administrator.session));
    await host.disconnect();
    await host.connect();
    expect(
      ok(await core.call('diagnostics.setup', {}, administrator.session)).runtimeConfig
        .nanoHostSandboxCapacity
    ).toEqual({ desired: 1, effective: 1, machineMax: 6 });

    // Configure nanohost.maxSandboxes = 32 above machine ceiling (6): reload names ceiling and Host clamps to 6.
    await writeMaxSandboxes(core, 32);
    const reloadCapped = ok(
      await core.call('runtime.reload', { mode: 'safe', dryRun: false }, administrator.session)
    );
    expect(reloadCapped.plan.deferred).toContainEqual(
      expect.objectContaining({
        path: 'nanohost.maxSandboxes',
        summary: expect.stringContaining('machine limit of 6'),
      })
    );
    await host.disconnect();
    await host.connect();
    expect(
      ok(await core.call('diagnostics.setup', {}, administrator.session)).runtimeConfig
        .nanoHostSandboxCapacity
    ).toEqual({ desired: 32, effective: 6, machineMax: 6 });

    // Removing nanohost.maxSandboxes restores the Host machine default.
    await writeMaxSandboxes(core, undefined);
    ok(await core.call('runtime.reload', { mode: 'safe', dryRun: false }, administrator.session));
    await host.disconnect();
    await host.connect();
    expect(
      ok(await core.call('diagnostics.setup', {}, administrator.session)).runtimeConfig
        .nanoHostSandboxCapacity
    ).toEqual({ desired: null, effective: 6, machineMax: 6 });
    expect(host.failure).toBeUndefined();
  }, 180_000);

  it('restores the Host machine default through Ready when an explicit startup nanohost.maxSandboxes is cleared via safe reload', async () => {
    const { core, host } = await openWorkers(seed, async (dataRoot) => {
      const path = join(dataRoot, 'config', 'server.jsonc');
      const current = JSON.parse(await readFile(path, 'utf8')) as {
        nanohost?: Record<string, unknown>;
        [key: string]: unknown;
      };
      await writeFile(
        path,
        JSON.stringify({
          ...current,
          nanohost: { ...current.nanohost, maxActiveTurnsPerSandbox: 1, maxSandboxes: 2 },
        })
      );
    });
    const { workspaceId, owner, administrator } = seed.team;

    await host.disconnect();
    host.capacity = 6;
    const ends = new Map<string, () => void>();
    host.worker = async (turn) => {
      const mayEnd = new Promise<void>((resolve) => ends.set(turn.lineage.turnId, resolve));
      await turn.start();
      await mayEnd;
      turn.say('The work is done.');
      await turn.finish(COMPLETED);
    };
    await host.connect();

    // Startup limit 2 is offered at admission and applied at Ready.
    expect(host.lastAdmittedMaxSandboxes).toBe(2);
    expect(
      ok(await core.call('diagnostics.setup', {}, administrator.session)).runtimeConfig
        .nanoHostSandboxCapacity
    ).toEqual({ desired: 2, effective: 2, machineMax: 6 });

    // Clear the explicit startup limit via safe reload without restarting Core, then reconnect.
    await writeMaxSandboxes(core, undefined);
    const reloaded = ok(
      await core.call('runtime.reload', { mode: 'safe', dryRun: false }, administrator.session)
    );
    expect(reloaded.plan.requiresRestart).toEqual([]);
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
