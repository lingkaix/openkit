// openkit-test-platform: posix
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  disposeCores,
  fixtureRoot,
  MOVABLE_CLOCK,
  ok,
  startCore,
} from '../test-support/core-process.js';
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

/**
 * A module for each thread of Core: the storage thread works, and its answers wait while this file
 * exists. The file `<file>.answers` tells them at once.
 */
function lateStorageAnswers(file: string): string {
  const module = `import { appendFileSync, existsSync } from 'node:fs';
import { parentPort, workerData } from 'node:worker_threads';
if (parentPort && workerData?.dataRoot) {
  const send = parentPort.postMessage.bind(parentPort);
  const waiting = [];
  const flush = () => {
    if (existsSync(${JSON.stringify(file)})) return setTimeout(flush, 50);
    for (const message of waiting.splice(0)) send(...message);
  };
  parentPort.postMessage = (...message) => {
    if (existsSync(${JSON.stringify(file)}))
      appendFileSync(${JSON.stringify(`${file}.answers`)}, JSON.stringify(message[0]) + '\\n');
    if (waiting.push(message) === 1) flush();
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
    const { core, host } = await openWorkers(seed, undefined, MOVABLE_CLOCK);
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
    await core.passTime(61_000);
    await expect
      .poll(async () => ok(await core.call('turn.read', lost, session)).preparation?.state, {
        timeout: 45_000,
        interval: 100,
      })
      .toBe('recovery-required');

    host.answersImages = true;
    await host.connect();
    const { result } = await prepareImage(core, host, administrator);
    ok(await activateImage(core, administrator, result));
    const task = await startTask(core, workspaceId, owner);
    expect((await endOfTask(core, host, task, owner)).status).toBe('completed');
  }, 180_000);

  it('keeps its one result when Core stored the exchange with it and answered too late', async () => {
    // A-FLT-57, A-FLT-58
    const { workspaceId, owner, administrator } = seed.team;
    const slow = join(await fixtureRoot(), 'slow-disk');
    const { core, host } = await openWorkers(seed, undefined, {
      env: { NODE_OPTIONS: `--import=${lateStorageAnswers(slow)}` },
    });
    const { session } = administrator;
    const imageJobs = () => host.reported.filter((report) => report === 'image succeeded').length;
    await prepareImage(core, host, administrator);
    const undisturbed = imageJobs();
    host.answersImages = false;
    const input = await preparationOfTheImage(core, administrator);
    const accepted = ok(await core.call('worker-environment.prepare', input, session));
    const turn = {
      workspaceId: accepted.workspaceId,
      threadId: input.administrationThreadId,
      turnId: accepted.turnId,
    };
    await eventually('the attempt', async () => (host.openImages > 0 ? true : undefined), host);

    // From the first image result on, Core stores what the Host reports, and does not know it in time.
    let image: string | undefined;
    host.beforeReport = async ({ id, kind, phase }) => {
      if (image || kind !== 'image' || phase !== 'succeeded') return;
      image = id;
      await writeFile(slow, '');
    };
    host.answersImages = true;
    await expect.poll(() => host.unstoredExchanges.length, { timeout: 40_000 }).toBeGreaterThan(0);
    expect(host.unstoredExchanges).toEqual([
      [expect.objectContaining({ id: image, kind: 'image', phase: 'succeeded' })],
    ]);
    const stored = (await readFile(`${slow}.answers`, 'utf8')).split('\n');
    expect(stored.some((answer) => answer.includes(image!) && answer.includes('succeeded'))).toBe(
      true
    );
    await rm(slow);

    const { state, result } = await eventually(
      'the end of the preparation',
      async () => {
        const { preparation } = ok(await core.call('turn.read', turn, session));
        return preparation && preparation.state !== 'pending' ? preparation : undefined;
      },
      host
    );
    expect(state).toBe('resolved');
    // Core asked the Host for no image twice.
    expect(imageJobs()).toBe(2 * undisturbed);
    expect(core.output()).toMatch(
      /nanohost_object_exchange_storage_unavailable \{[^}]*durationMs: 1[45]\d{3}/
    );
    ok(await activateImage(core, administrator, result));
    const task = await startTask(core, workspaceId, owner);
    expect((await endOfTask(core, host, task, owner)).status).toBe('completed');
  }, 120_000);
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
