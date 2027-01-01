// openkit-test-platform: posix
import { existsSync } from 'node:fs';
import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type Core,
  disposeCores,
  fixtureRoot,
  MOVABLE_CLOCK,
  ok,
} from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  accepted,
  activateImage,
  applyOneWorkerPerSandbox,
  endOfTask,
  eventually,
  type OutsideHost,
  openWorkers,
  preparationOfTheImage,
  readTask,
  seedWorkers,
  startTask,
  type WorkerSeed,
  workerTurn,
} from '../test-support/outside-host.js';

/*
 * Core counts the time of a silent Host from the last new report that came from it, and not from the
 * last one that it could store. A slow disk says nothing about the Host (A-FLT-39). What needs a
 * record still waits for the disk, and real silence ends the Host at its time also while the disk is
 * slow (A-FLT-41, A-FLT-54).
 */

/**
 * A module for each thread of Core: the storage thread does nothing while this file exists. It first
 * finishes the work in its hand, and tells it late. When the file has a text, the thread stops only
 * after an answer with this text went out, or before a request with it when a "?" stands first.
 */
function stalledStorage(file: string): string {
  const module = `import { readFileSync, writeFileSync } from 'node:fs';
import { parentPort, workerData } from 'node:worker_threads';
if (parentPort && workerData?.dataRoot) {
  const send = parentPort.postMessage.bind(parentPort);
  const sleeper = new Int32Array(new SharedArrayBuffer(4));
  const wish = () => {
    try { return readFileSync(${JSON.stringify(file)}, 'utf8'); } catch { return undefined; }
  };
  const stall = () => {
    if (wish() !== undefined) writeFileSync(${JSON.stringify(`${file}-stands`)}, '');
    while (wish() !== undefined) Atomics.wait(sleeper, 0, 0, 50);
  };
  parentPort.on('message', (request) => {
    const text = wish();
    if (text?.startsWith('?') && JSON.stringify(request).includes(text.slice(1))) stall();
  });
  parentPort.postMessage = (...message) => {
    const text = wish();
    if (text === '') stall();
    send(...message);
    if (text && JSON.stringify(message[0]).includes(text)) setImmediate(stall);
  };
}`;
  return `data:text/javascript,${encodeURIComponent(module)}`;
}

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

/** A Core whose disk a case can stall, with one Task at work and a second one that waits for its place. */
async function workOnASlowDisk(clock?: typeof MOVABLE_CLOCK) {
  const { workspaceId, owner, administrator } = seed.team;
  const disk = join(await fixtureRoot(), 'stalled-disk');
  const { core, host } = await openWorkers(seed, undefined, {
    ...clock,
    env: { NODE_OPTIONS: `--import=${stalledStorage(disk)}` },
  });
  await applyOneWorkerPerSandbox(core, administrator);
  const ordinary = host.worker;
  host.worker = (turn) => turn.start();
  const task = await startTask(core, workspaceId, owner);
  const worker = await workerTurn(host, task);
  await eventually('the first report', async () =>
    (await readTask(core, task, owner)).status === 'running' ? true : undefined
  );
  host.worker = ordinary;
  const waiting = await startTask(core, workspaceId, owner);
  await eventually('the Task that waits for its place', async () => {
    const { startWait } = await readTask(core, waiting, owner);
    return startWait?.reason === 'host_places_in_use' ? true : undefined;
  });
  return {
    ...{ core, host, task, worker, waiting },
    stall: (after = '') => writeFile(disk, after),
    stands: () => existsSync(`${disk}-stands`),
    goOn: () => rm(disk),
  };
}

/** Lets an administrator ask for the Worker image, and waits until the Host fetches it. */
async function fetchingTheImage(core: Core, host: OutsideHost) {
  const { administrator } = seed.team;
  host.answersImages = false;
  const input = await preparationOfTheImage(core, administrator);
  const { workspaceId, turnId } = ok(
    await core.call('worker-environment.prepare', input, administrator.session)
  );
  await eventually('the attempt', async () => (host.openImages > 0 ? true : undefined), host);
  const turn = { workspaceId, threadId: input.administrationThreadId, turnId };
  return () =>
    eventually(
      'the end of the preparation',
      async () => {
        const { preparation } = ok(await core.call('turn.read', turn, administrator.session));
        return preparation && preparation.state !== 'pending' ? preparation : undefined;
      },
      host
    );
}

/** Stops the reports of the Host. It asks for this only between two reports, so the last one has its answer then. */
async function stopReports(host: OutsideHost) {
  await new Promise<void>((resolve) => {
    Object.defineProperty(host, 'reports', {
      configurable: true,
      get: () => {
        resolve();
        return false;
      },
    });
  });
  Object.defineProperty(host, 'reports', { configurable: true, writable: true, value: false });
}

const isGivenUp = async (core: Core) =>
  ok(await core.call('nanohost.runtime-target', {}, seed.team.administrator.session))
    .physicalEpoch === null;

describe('a Host whose reports Core cannot store', () => {
  it('keeps its work and its image when the disk of Core stands still for three minutes', async () => {
    // A-FLT-39, A-FLT-57
    const { workspaceId, owner, administrator } = seed.team;
    const { core, host, task, worker, waiting, stall, goOn } = await workOnASlowDisk();
    const last = await startTask(core, workspaceId, owner);
    const ended = await fetchingTheImage(core, host);
    const fetched = host.fetchedImages;

    await stall();
    await pause(100_000);
    // The Host has the image now, and tells it with each report.
    host.answersImages = true;
    await pause(80_000);
    expect(host.failure).toBeUndefined();
    expect(host.turns).toHaveLength(1);
    expect(host.fetchedImages).toBe(fetched + 1);
    await goOn();

    const { state, result } = await ended();
    expect(state).toBe('resolved');
    // As without a stall: Core asks for the image, and then for what the Host keeps under its digest.
    expect(host.fetchedImages).toBe(fetched + 2);
    expect(await isGivenUp(core)).toBe(false);
    worker.say('The work is done.');
    accepted(await worker.finish());
    expect((await endOfTask(core, host, task, owner)).status).toBe('completed');
    // The Tasks that waited keep their order.
    expect((await endOfTask(core, host, waiting, owner)).status).toBe('completed');
    expect((await endOfTask(core, host, last, owner)).status).toBe('completed');
    expect(host.turns.map(({ lineage }) => lineage.turnId)).toEqual(
      [task, waiting, last].map(({ turnId }) => turnId)
    );
    ok(await activateImage(core, administrator, result));
  }, 400_000);

  it('has its answer in time when the disk stands still between two records of one report', async () => {
    // A-FLT-39, A-FLT-57
    const { administrator } = seed.team;
    const { core, host, stall, goOn } = await workOnASlowDisk();
    const ended = await fetchingTheImage(core, host);

    // Core stores the report with the image, and cannot store what follows from it.
    let stalled = false;
    host.beforeReport = async ({ kind, phase }) => {
      if (stalled || kind !== 'image' || phase !== 'succeeded') return;
      stalled = true;
      await stall('succeeded');
    };
    host.answersImages = true;
    await expect.poll(() => host.unstoredExchanges.length, { timeout: 40_000 }).toBe(1);
    await goOn();
    const waited = [...core.output().matchAll(/storage_unavailable \{[^}]*durationMs: (\d+)/g)];
    expect(waited.length).toBeGreaterThan(0);
    // The Host leaves a connection that gives no answer for 20 seconds.
    for (const [, ms] of waited) expect(Number(ms)).toBeLessThan(18_000);

    const { state, result } = await ended();
    expect(state).toBe('resolved');
    ok(await activateImage(core, administrator, result));
  }, 120_000);

  it.each([
    ['asks for what the Host keeps', '?"kind":"upsert"'],
    ['asks for the inspection of it', '?"operation":"inspect"'],
    ['stores the result', '?complete-prepare'],
  ])(
    'keeps its image when the disk stands still before Core %s',
    async (_step, request) => {
      // A-FLT-39, A-FLT-57, A-FLT-95
      const { administrator } = seed.team;
      const { core, host, stall, stands, goOn } = await workOnASlowDisk();
      const ended = await fetchingTheImage(core, host);
      const fetched = host.fetchedImages;
      const inspected = host.inspectedImages.length;

      // Core stores what the Host did up to here. It cannot store what comes next.
      await stall(request);
      host.answersImages = true;
      await expect.poll(stands, { timeout: 20_000 }).toBe(true);
      // A request of Core waits 15 seconds for the disk.
      await pause(20_000);
      await goOn();

      const { state, result } = await ended();
      expect(state).toBe('resolved');
      // The Host fetches the image, looks it up under its digest and inspects it: each once.
      expect(host.fetchedImages).toBe(fetched + 2);
      expect(host.inspectedImages).toHaveLength(inspected + 1);
      ok(await activateImage(core, administrator, result));
    },
    120_000
  );

  it('is lost after the time for a silent Host, also when it repeats its last report and the disk stands still', async () => {
    // A-FLT-39, A-FLT-41, A-FLT-54
    const { workspaceId, owner } = seed.team;
    const { core, host, task, worker, waiting, stall, goOn } = await workOnASlowDisk(MOVABLE_CLOCK);
    await stopReports(host);
    await stall();
    // If a repeated report counted as a sign of the Host, it would be silent for less than half a minute.
    for (const seconds of [20, 20, 22]) {
      void host.reportAgain().catch(() => {});
      await pause(2_000);
      await core.passTime(seconds * 1000);
    }

    // The next new report comes too late, and Core says so although it could store nothing.
    host.reports = true;
    await expect.poll(() => String(host.failure), { timeout: 5_000 }).toContain('409');
    await goOn();
    expect(core.output()).toMatch(
      /nanohost_object_exchange_refused \{[^}]*status: 409[^}]*reason: '/
    );

    await expect.poll(() => isGivenUp(core), { timeout: 60_000 }).toBe(true);
    const turn = await endOfTask(core, host, task, owner);
    expect(turn).toMatchObject({
      status: 'interrupted',
      error: { code: 'worker_outcome_unknown', message: expect.any(String) },
    });
    expect((await readTask(core, waiting, owner)).completedAt).toBeNull();
    expect(host.turns).toHaveLength(1);

    await host.restart();
    worker.say('The work is done.');
    await worker.finish().catch(() => {});
    expect((await endOfTask(core, host, waiting, owner)).status).toBe('completed');
    const later = await startTask(core, workspaceId, owner);
    expect((await endOfTask(core, host, later, owner)).status).toBe('completed');
    expect(await readTask(core, task, owner)).toEqual(turn);
  }, 300_000);
});
