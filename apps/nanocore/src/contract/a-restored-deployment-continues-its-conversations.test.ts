// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { reviewedRestore } from '../test-support/confirmed-workspace-restore.js';
import {
  type Core,
  copyRoot,
  disposeCores,
  ok,
  openSession,
  type Person,
  runRestoreCommand,
  startCore,
} from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  accepted,
  answerQuestion,
  askingTask,
  completeTurn,
  configureHost,
  endOfTask,
  eventually,
  OutsideHost,
  openWorkers,
  readTask,
  restart,
  seedWorkers,
  startTask,
  type WorkerSeed,
  type WorkerTask,
  workerTurn,
} from '../test-support/outside-host.js';
import { countOpenSandboxes } from '../test-support/worker-secret.js';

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

it('runs the next Task of a conversation whose earlier Task ended before the backup', async () => {
  const { workspaceId, administrator, owner } = seed.team;
  const { core, host } = await openWorkers(seed);
  const earlier = await startTask(core, workspaceId, owner);
  expect((await endOfTask(core, host, earlier, owner)).status).toBe('completed');
  await expect.poll(() => countOpenSandboxes(core, seed), { timeout: 45_000 }).toBe(0);
  const { backupId } = ok(await core.call('backup.create', {}, administrator.session));
  await host.disconnect();
  await core.stop();

  const backupRoot = await copyRoot(join(`${core.dataRoot}.backups`, backupId));
  const dataRoot = join(dirname(backupRoot), 'restored');
  const { code, output } = await runRestoreCommand(
    ...['--backup-root', backupRoot, '--data-root', dataRoot, '--replaces', core.dataRoot]
  );
  expect(code, output).toBe(0);
  const returned = new OutsideHost(await configureHost(dataRoot, seed.place.slots), host);
  const restored = await startCore({ dataRoot, mode: 'server', identified: true });
  await returned.restart();

  const person = await openSession(restored, 'owner');
  // A new conversation works, so the restored deployment and its Host are able to run a Worker.
  for (const threadId of [undefined, earlier.threadId]) {
    const task = await startTask(restored, workspaceId, person, threadId);
    const { status, error } = await endOfTask(restored, returned, task, person);
    expect({ status, error, threadId }).toEqual({ status: 'completed', error: null, threadId });
  }
  await returned.disconnect();
}, 240_000);

/** Time in which work of Core becomes visible. */
const moment = () => new Promise((resolve) => setTimeout(resolve, 3000));

/** The Turns of one Thread that a reader sees, in their order. */
async function turnsOf(core: Core, { workspaceId, threadId }: WorkerTask, reader: Person) {
  const input = { workspaceId, threadId, limit: 100 };
  const { items } = ok(await core.call('thread.items', input, reader.session));
  return [...new Set((items as { turnId: string }[]).map(({ turnId }) => turnId))];
}

/** The Turns that Core gave to a Worker for one Thread. */
const startedIn = (host: OutsideHost, { threadId }: WorkerTask) =>
  host.turns
    .filter(({ lineage }) => lineage.threadId === threadId)
    .map(({ lineage }) => lineage.turnId);

/**
 * A person answers the question of a Worker while work of another Workspace holds the only place on
 * the Host, so the Turn that takes the answer is admitted and has not started.
 */
async function answerThatWaits(core: Core, host: OutsideHost) {
  const { workspaceId, owner } = seed.team;
  const { task, requestId } = await askingTask(core, host, workspaceId, owner);
  await expect.poll(() => countOpenSandboxes(core, seed), { timeout: 45_000 }).toBe(0);
  const other = ok(await core.call('workspace.create', { name: 'Other work' }, owner.session)).id;
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  host.worker = async (turn) => {
    await turn.start();
    await held;
    accepted(await turn.finish());
  };
  const holder = await startTask(core, other, owner);
  await workerTurn(host, holder);
  host.worker = completeTurn;
  ok(await answerQuestion(core, owner, task, requestId, 'Left'));
  const waiting = await eventually('the Turn that takes the answer', async () => {
    const turnId = (await turnsOf(core, task, owner)).at(-1)!;
    return turnId === task.turnId ? undefined : { ...task, turnId };
  });
  await moment();
  expect((await readTask(core, waiting, owner)).startedAt).toBeNull();
  expect(startedIn(host, task)).toEqual([task.turnId]);
  return { asked: task, waiting, holder, release };
}

it('starts no Worker by itself after a restore, and runs the next Task of a person', async () => {
  const { workspaceId, administrator, owner } = seed.team;
  const { core, host } = await openWorkers(seed);
  const { asked, waiting } = await answerThatWaits(core, host);
  const { backupId } = ok(await core.call('backup.create', {}, administrator.session));
  expect((await readTask(core, waiting, owner)).startedAt).toBeNull();
  await host.disconnect();
  await core.stop();

  const backupRoot = await copyRoot(join(`${core.dataRoot}.backups`, backupId));
  const dataRoot = join(dirname(backupRoot), 'restored');
  const { code, output } = await runRestoreCommand(
    ...['--backup-root', backupRoot, '--data-root', dataRoot, '--replaces', core.dataRoot]
  );
  expect(code, output).toBe(0);
  const returned = new OutsideHost(await configureHost(dataRoot, seed.place.slots), host);
  returned.worker = completeTurn;
  const restored = await startCore({ dataRoot, mode: 'server', identified: true });
  await returned.restart();
  const person = await openSession(restored, 'owner');
  await moment();
  // A-STO-32
  const known = [asked.turnId, waiting.turnId];
  expect(await readTask(restored, waiting, person)).toMatchObject({
    status: 'failed',
    startedAt: null,
    error: { code: 'restored_from_snapshot' },
  });
  expect.soft(startedIn(returned, asked)).toEqual([]);
  expect.soft(await turnsOf(restored, asked, person)).toEqual(known);

  const task = await startTask(restored, workspaceId, person, asked.threadId);
  const { status, error } = await endOfTask(restored, returned, task, person);
  expect.soft({ status, error }).toEqual({ status: 'completed', error: null });
  expect.soft(startedIn(returned, asked)).toEqual([task.turnId]);
  expect.soft(await turnsOf(restored, asked, person)).toEqual([...known, task.turnId]);
  await returned.disconnect();
}, 240_000);

/**
 * Archives a Workspace although work of it waits, as a person does who read what that ends. The
 * same request asks again until the archive has finished.
 */
async function archive(core: Core, release: () => void) {
  const { workspaceId, owner } = seed.team;
  const requestId = randomUUID();
  const request = async (input: object) =>
    core.call('workspace.archive', { workspaceId, ...input }, owner.session, requestId);
  const confirmCascadeDigest = (await request({})).body.details.confirmationDigest;
  await request({ confirmCascadeDigest });
  release();
  await expect
    .poll(async () => (await request({ confirmCascadeDigest })).body.state, {
      timeout: 60_000,
      interval: 2000,
    })
    .toBe('archived');
}

describe('a Workspace that comes back from an archive', () => {
  it.each(['opened again', 'restored from a backup'])(
    'starts no Worker by itself after it was %s, and runs the next Task of a person',
    async (how) => {
      const { workspaceId, administrator, owner } = seed.team;
      const { core, host } = await openWorkers(seed);
      const { asked, waiting, holder, release } = await answerThatWaits(core, host);
      const known = [asked.turnId, waiting.turnId];
      await archive(core, release);
      expect((await endOfTask(core, host, holder, owner)).status).toBe('completed');
      const workerTurns = () => host.turns.slice(before).map(({ lineage }) => lineage.turnId);
      const before = host.turns.length;
      if (how === 'opened again')
        ok(await core.call('workspace.unarchive', { workspaceId }, owner.session));
      else {
        const backupId = allocateEntityId('wsbak');
        const capture = { workspaceId, backupId, purpose: 'backup' };
        ok(await core.call('workspace.backup-capture', capture, administrator.session));
        const input = await reviewedRestore(core, workspaceId, backupId, administrator.session);
        const restored = await core.call('workspace.backup-restore', input, administrator.session);
        expect(ok(restored).disposition).toBe('restored');
      }

      await host.disconnect();
      await core.stop();
      const next = await restart(core, { host });
      await moment();
      expect((await readTask(next, waiting, owner)).startedAt).toBeNull();
      expect.soft(workerTurns()).toEqual([]);
      expect.soft(await turnsOf(next, asked, owner)).toEqual(known);

      const task = await startTask(next, workspaceId, owner, asked.threadId);
      const { status, error } = await endOfTask(next, host, task, owner);
      expect.soft({ status, error }).toEqual({ status: 'completed', error: null });
      expect.soft(workerTurns()).toEqual([task.turnId]);
      expect.soft(await turnsOf(next, asked, owner)).toEqual([...known, task.turnId]);
      await host.disconnect();
    },
    240_000
  );
});
