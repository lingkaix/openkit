// openkit-test-platform: posix
import Database from 'better-sqlite3';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Core, disposeCores, ok } from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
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
import { serverStoragePath } from './fs-layout.js';

/*
 * A Worker starts only after its storage reservation is stored. A disk that refuses that write
 * ends the Turn before the Host is asked to start the Worker. The next Turn of the Thread starts
 * one Worker on the storage the Thread already had, also when the Host has room for another
 * Sandbox (A-FLT-1, A-FLT-11).
 *
 * The refusal is a trigger on a Core that has already admitted its databases. A trigger left in a
 * stopped database is a different schema, and the next start refuses that schema instead.
 */
describe('a reservation that cannot be stored', () => {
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

  /** Changes one database that this running Core has already admitted. */
  const affect = (path: string, sql: string) => {
    const database = new Database(path);
    database.pragma('busy_timeout = 5000');
    try {
      database.exec(sql);
    } finally {
      database.close();
    }
  };

  const started = (host: OutsideHost) =>
    host.commands.filter(({ operation }) => operation === 'turn.start');

  /** Sandboxes an operator still has to clean. */
  const openSandboxes = async (core: Core) => {
    const { items } = ok(
      await core.call('administration.cleanup-read', {}, seed.team.administrator.session)
    );
    return items.filter((item: { readonly source?: string }) => item.source === 'sandbox-runtime');
  };

  const storageOf = (host: OutsideHost, task: WorkerTask) =>
    host.turns.find(({ lineage }) => lineage.turnId === task.turnId)?.place.spec.storage
      .storageRef as string;

  it('fails the Turn when its reservation cannot be stored, then the next one starts', async () => {
    const { workspaceId, owner } = seed.team;
    const { core, host } = await openWorkers(seed);
    const nanohost = serverStoragePath(core.dataRoot, 'nanohost');
    let refused: WorkerTask | undefined;
    affect(
      nanohost,
      `CREATE TRIGGER fail_reservation_insert
       BEFORE INSERT ON worker_storage_bindings
       BEGIN
         SELECT RAISE(ABORT, 'injected_reservation_failure');
       END`
    );
    try {
      refused = await startTask(
        core,
        workspaceId,
        owner,
        undefined,
        'The reservation cannot be stored.'
      );
      expect(await endOfTask(core, host, refused, owner)).toMatchObject({
        status: 'failed',
        error: { code: 'worker_storage_unavailable' },
      });
      expect(started(host)).toEqual([]);
      expect(host.turns).toEqual([]);
      expect(await openSandboxes(core)).toEqual([]);
    } finally {
      affect(nanohost, 'DROP TRIGGER IF EXISTS fail_reservation_insert');
    }

    const next = await startTask(core, workspaceId, owner, refused?.threadId, 'Go on.');
    expect(await endOfTask(core, host, next, owner)).toMatchObject({
      status: 'completed',
      error: null,
    });
    expect(host.turns).toHaveLength(1);
    expect(started(host)).toHaveLength(1);
    expect(await openSandboxes(core)).toEqual([]);

    await host.disconnect();
    await core.stop();
  }, 120_000);

  it('counts the Turn waiting for a separate place after storage refuses its join', async () => {
    const { workspaceId, owner, member } = seed.team;
    const { core, host } = await openBeforeTheHost(seed);
    host.capacity = 1;
    host.worker = (turn) => turn.start();
    await host.connect();
    await workerTurn(host, await startTask(core, workspaceId, owner));

    // The same person can join the resident. Without the write, the Turn needs a new Sandbox.
    const nanohost = serverStoragePath(core.dataRoot, 'nanohost');
    const inspections = () => host.reported.filter((event) => event === 'image succeeded').length;
    const before = inspections();
    affect(
      nanohost,
      `CREATE TRIGGER refuse_join BEFORE INSERT ON sandbox_participants
       BEGIN SELECT RAISE(ABORT, 'no space'); END`
    );
    try {
      const fallback = await startTask(core, workspaceId, owner);
      await expect.poll(inspections, { timeout: 30_000 }).toBeGreaterThan(before);
      await expect
        .poll(async () => (await readTask(core, fallback, owner)).startWait?.reason, {
          timeout: 30_000,
        })
        .toBe('host_places_in_use');
    } finally {
      affect(nanohost, 'DROP TRIGGER refuse_join');
    }

    // The other person cannot share. The fallback leaves 19 of the server's 20 places to wait.
    for (let i = 0; i < 19; i += 1) await startTask(core, workspaceId, member);
    const thread = { workspaceId, name: 'Next', visibility: 'workspace' };
    const threadId = ok(await core.call('thread.create', thread, owner.session)).id;
    const next = await core.call(
      'task.start',
      { workspaceId, threadId, input: 'Next' },
      owner.session
    );
    expect(next).toMatchObject({ status: 409, body: { code: 'scheduler_queue_full' } });
  }, 120_000);

  it('reuses the storage of the Thread when a later reservation cannot be stored', async () => {
    const { workspaceId, owner } = seed.team;
    const { core, host } = await openWorkers(seed);
    await host.disconnect();
    host.capacity = 2;
    await host.connect();
    const first = await startTask(core, workspaceId, owner, undefined, 'Write something.');
    expect(await endOfTask(core, host, first, owner)).toMatchObject({
      status: 'completed',
      error: null,
    });
    const kept = storageOf(host, first);
    expect(kept).toEqual(expect.any(String));
    expect(await openSandboxes(core)).toEqual([]);

    const nanohost = serverStoragePath(core.dataRoot, 'nanohost');
    affect(
      nanohost,
      `CREATE TRIGGER fail_reservation_update
       BEFORE UPDATE ON worker_storage_bindings
       WHEN OLD.state = 'idle' AND NEW.state = 'attached'
       BEGIN
         SELECT RAISE(ABORT, 'injected_reservation_failure');
       END`
    );
    try {
      const lost = await startTask(core, workspaceId, owner, first.threadId, 'Go on.');
      expect(await endOfTask(core, host, lost, owner)).toMatchObject({
        status: 'failed',
        error: { code: 'worker_storage_unavailable' },
      });
      expect(host.turns).toHaveLength(1);
      expect(started(host)).toHaveLength(1);
      expect(await openSandboxes(core)).toEqual([]);
    } finally {
      affect(nanohost, 'DROP TRIGGER IF EXISTS fail_reservation_update');
    }

    const again = await startTask(core, workspaceId, owner, first.threadId, 'Try again.');
    expect(await endOfTask(core, host, again, owner)).toMatchObject({
      status: 'completed',
      error: null,
    });
    expect(host.turns).toHaveLength(2);
    expect(storageOf(host, again)).toBe(kept);
    expect(await openSandboxes(core)).toEqual([]);

    await host.disconnect();
    await core.stop();
  }, 180_000);
});
