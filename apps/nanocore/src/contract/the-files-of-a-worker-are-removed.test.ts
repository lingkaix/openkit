// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { workerEnvironmentPurgeConfirmation } from '@openkit/app-api-schemas';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type Core,
  disposeCores,
  ok,
  type Person,
  startCore,
} from '../test-support/core-process.js';
import { restrictThread } from '../test-support/governed-change.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  endOfTask,
  type OutsideHost,
  openWorkers,
  seedWorkers,
  startTask,
  WORKER_AGENT,
  type WorkerSeed,
  workerTurn,
} from '../test-support/outside-host.js';
import { sharedWorkers } from '../test-support/worker-tools.js';

/*
 * The files that Workers wrote stay in a storage on the Host. An administrator can remove one storage,
 * and the deletion of a Workspace removes all of them.
 */

let provider: ModelProvider;
let seed: WorkerSeed;
let everybody: Readonly<Record<'administrator' | 'owner' | 'member', Person>>;

beforeAll(async () => {
  provider = await startModelProvider();
  seed = await seedWorkers(provider);
  everybody = seed.team;
});
afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

interface ListedStorage {
  readonly storageRef: string;
  readonly revision: number;
}

/** The storages that one person sees in the Workspace. */
async function seenBy(core: Core, { session }: Person): Promise<ListedStorage[]> {
  const { workspaceId } = seed.team;
  return ok(await core.call('worker-environment.list', { workspaceId }, session)).items;
}

/** These people give Tasks in one new Thread on an open Core and Host, producing one new storage. */
async function storageOn(core: Core, host: OutsideHost, people: readonly Person[]) {
  const { workspaceId, administrator } = seed.team;
  const beforeStorages = host.storages;
  const beforeRefs = new Set((await seenBy(core, administrator)).map((item) => item.storageRef));
  let threadId: string | undefined;
  for (const person of people) {
    const task = await startTask(core, workspaceId, person, threadId);
    expect((await endOfTask(core, host, task, person)).status).toBe('completed');
    threadId = task.threadId;
  }
  expect(host.storages).toBe(beforeStorages + 1);
  const created = (await seenBy(core, administrator)).filter(
    (item) => !beforeRefs.has(item.storageRef)
  );
  expect(created).toHaveLength(1);
  return {
    core,
    host,
    threadId: threadId as string,
    storage: created[0]!,
    beforeStorages,
  };
}

/** These people give Tasks in one Thread on a fresh Core and Host. */
async function storageOf(people: readonly Person[]) {
  const { core, host } = await openWorkers(seed);
  return storageOn(core, host, people);
}

/** Plans Sandboxes for the storage of a Thread that the Host refuses to create, proving each reached the Host. */
async function planInVain(
  {
    core,
    host,
    threadId,
  }: Pick<Awaited<ReturnType<typeof storageOn>>, 'core' | 'host' | 'threadId'>,
  person: Person,
  count: number
) {
  const attempted = new Set<string>();
  const previousMayOpen = host.mayOpenSandbox;
  host.mayOpenSandbox = (sandboxId) => {
    attempted.add(sandboxId);
    return previousMayOpen(sandboxId);
  };
  host.creates = false;
  try {
    for (let planned = 0; planned < count; planned += 1) {
      const task = await startTask(core, seed.team.workspaceId, person, threadId);
      expect((await endOfTask(core, host, task, person)).status).toBe('failed');
    }
  } finally {
    host.creates = true;
    host.mayOpenSandbox = previousMayOpen;
  }
  expect(attempted.size).toBe(count);
}

/** One request of a person to remove a storage. */
function removalOf({ storageRef, revision }: ListedStorage) {
  const { workspaceId } = seed.team;
  const requestId = randomUUID();
  const expectedRevision = revision;
  const confirmation = workerEnvironmentPurgeConfirmation({ storageRef, expectedRevision });
  const input = { workspaceId, storageRef, expectedRevision, confirmation, requestId };
  return (core: Core, { session }: Person) =>
    core.call('worker-environment.purge', input, session, requestId);
}

describe('the storage of a Worker', () => {
  describe('removal by an administrator', () => {
    const { opened } = sharedWorkers(() => seed);

    it.each([
      ['only the administrator worked', ['administrator'], 0],
      ['two people worked, and Sandboxes were never made', ['owner', 'member'], 2],
    ] as const)('can be removed by an administrator when %s', async (_who, people, planned) => {
      // A-FLT-50, A-POL-69, A-STO-81
      const { workspaceId, administrator } = seed.team;
      const { core, host } = opened();
      const work = people.map((name) => everybody[name]);
      const created = await storageOn(core, host, work);
      await planInVain(created, work[0]!, planned);

      const [storage, ...others] = await seenBy(core, administrator);
      expect(others).toEqual([]);
      const { storageRef } = storage!;
      const read = { workspaceId, storageRef };
      const { storage: found } = ok(
        await core.call('worker-environment.status', read, administrator.session)
      );
      expect(found).toMatchObject({ state: 'available', attachment: null });
      expect(found.targets).not.toHaveLength(0);

      const remove = removalOf(storage!);
      for (const _ of ['the request', 'its repeat'])
        expect(ok(await remove(core, administrator))).toMatchObject({
          ...{ outcome: 'purged', environment: null },
        });
      expect(host.storages).toBe(0);
      expect(await seenBy(core, administrator)).toEqual([]);
    });
  });

  describe('access and reuse', () => {
    const { opened, endWithCase } = sharedWorkers(() => seed);

    it('is removed by nobody who is no administrator, also when this person alone worked in it', async () => {
      // A-POL-69
      const { administrator, owner, member } = seed.team;
      const { core, host } = opened();
      const { storage, beforeStorages } = await storageOn(core, host, [owner]);
      for (const person of [owner, member])
        expect((await removalOf(storage)(core, person)).status).toBe(403);
      expect(host.storages).toBe(beforeStorages + 1);
      expect(
        (await seenBy(core, administrator)).find((item) => item.storageRef === storage.storageRef)
      ).toEqual(storage);
    });

    it('stays while a Worker works in it', async () => {
      // A-STO-81
      const { workspaceId, administrator, member } = seed.team;
      const { core, host } = opened();
      const beforeStorages = host.storages;
      const beforeRefs = new Set(
        (await seenBy(core, administrator)).map((item) => item.storageRef)
      );
      host.worker = (turn) => turn.start();
      const task = await startTask(core, workspaceId, member);
      endWithCase(task, member);
      const worker = await workerTurn(host, task);
      const created = (await seenBy(core, administrator)).filter(
        (item) => !beforeRefs.has(item.storageRef)
      );
      expect(created).toHaveLength(1);
      const refused = await removalOf(created[0]!)(core, administrator);
      expect(refused).toMatchObject({ status: 409, body: { code: 'purge_blocked' } });
      expect(host.storages).toBe(beforeStorages + 1);
      worker.say('The work is done.');
      await worker.finish();
      expect((await endOfTask(core, host, task, member)).status).toBe('completed');
    });

    it('is hidden from an administrator who may not read a Thread that used it', async () => {
      // A-POL-30, A-STO-81
      const { workspaceId, administrator, owner, member } = seed.team;
      const { core, host } = opened();
      const { threadId, storage, beforeStorages } = await storageOn(core, host, [owner, member]);
      await restrictThread(core, workspaceId, owner, { target: threadId, readers: [member] });
      expect(
        (await seenBy(core, administrator)).some((item) => item.storageRef === storage.storageRef)
      ).toBe(false);
      const { storageRef } = storage;
      const read = { workspaceId, storageRef };
      for (const reply of [
        await core.call('worker-environment.status', read, administrator.session),
        await removalOf(storage)(core, administrator),
      ])
        expect(reply).toMatchObject({ status: 404, body: { code: 'not_found' } });
      expect(host.storages).toBe(beforeStorages + 1);
    });

    it('is given to no new work of a person who may not read the Thread of that work any more', async () => {
      // A-POL-71, A-STO-99
      const { workspaceId, administrator, owner, member } = seed.team;
      const { core, host } = opened();
      const turnsBefore = host.turns.length;
      const beforeRefs = new Set(
        (await seenBy(core, administrator)).map((item) => item.storageRef)
      );
      const threadOf = async (person: Person, name: string): Promise<string> => {
        const place = { workspaceId, name, visibility: 'workspace' };
        return ok(await core.call('thread.create', place, person.session)).id;
      };
      const closed = await threadOf(owner, 'Closed later');
      const task = await startTask(core, workspaceId, administrator, closed);
      expect((await endOfTask(core, host, task, administrator)).status).toBe('completed');
      const created = (await seenBy(core, administrator)).filter(
        (item) => !beforeRefs.has(item.storageRef)
      );
      expect(created).toHaveLength(1);
      const { storageRef, revision } = created[0]!;
      await restrictThread(core, workspaceId, owner, { target: closed, readers: [member] });
      expect(
        (await seenBy(core, administrator)).some((item) => item.storageRef === storageRef)
      ).toBe(false);

      const threadId = await threadOf(administrator, 'Other work');
      const choice = { kind: 'selected', purpose: 'work', storageRef, expectedRevision: revision };
      const input = { workspaceId, threadId, input: 'Go on there.', workerStorageChoice: choice };
      const { turn } = ok(await core.call('task.start', input, administrator.session));
      const next = { workspaceId, threadId, turnId: turn.id };
      const end = await endOfTask(core, host, next, administrator);
      expect(end).toMatchObject({
        status: 'failed',
        error: { code: 'worker_storage_unavailable' },
      });
      expect(host.turns).toHaveLength(turnsBefore + 1);
    });

    it('is given to no work of a teammate in a shared Thread when it also holds work of a Thread that is closed to that person', async () => {
      // A-POL-71, A-STO-99
      const { workspaceId, administrator, owner, member } = seed.team;
      const { core, host } = opened();
      const turnsBefore = host.turns.length;
      const storagesBefore = host.storages;
      const beforeRefs = new Set(
        (await seenBy(core, administrator)).map((item) => item.storageRef)
      );
      const goOn = async (person: Person, threadId: string) =>
        endOfTask(core, host, await startTask(core, workspaceId, person, threadId), person);
      const place = { workspaceId, name: 'Closed later', visibility: 'workspace' };
      const { id: closed } = ok(await core.call('thread.create', place, owner.session));
      expect((await goOn(owner, closed)).status).toBe('completed');

      // The person who did all the work takes the files along into a shared Thread.
      const created = (await seenBy(core, administrator)).filter(
        (item) => !beforeRefs.has(item.storageRef)
      );
      expect(created).toHaveLength(1);
      const { storageRef, revision } = created[0]!;
      const { id: shared } = ok(
        await core.call('thread.create', { ...place, name: 'Shared' }, owner.session)
      );
      const choice = { kind: 'selected', purpose: 'work', storageRef, expectedRevision: revision };
      const input = { workspaceId, threadId: shared, input: 'Go on.', workerStorageChoice: choice };
      const { turn } = ok(await core.call('task.start', input, owner.session));
      const first = { workspaceId, threadId: shared, turnId: turn.id };
      expect((await endOfTask(core, host, first, owner)).status).toBe('completed');
      expect((await goOn(member, shared)).status).toBe('completed');

      await restrictThread(core, workspaceId, owner, {
        ...{ target: closed, readers: [owner] },
        agent: { agentId: WORKER_AGENT, actions: ['thread.read'] },
      });
      expect(await goOn(member, shared)).toMatchObject({
        status: 'failed',
        error: { code: 'worker_storage_unavailable' },
      });
      expect(host.turns).toHaveLength(turnsBefore + 3);
      expect((await goOn(owner, shared)).status).toBe('completed');
      expect(host.storages).toBe(storagesBefore + 1);
    });

    it('is given to new work only when that person did all the work in it', async () => {
      // A-STO-81
      const { workspaceId, administrator, owner, member } = seed.team;
      const { core, host } = opened();
      const turnsBefore = host.turns.length;
      const {
        threadId: first,
        storage: initialStorage,
        beforeStorages,
      } = await storageOn(core, host, [member]);
      const place = { workspaceId, name: 'Other work', visibility: 'workspace' };
      /** A person begins a Thread in this Thread's storage, or in one that was never there. */
      const beginThere = async (person: Person, change = (ref: string) => ref) => {
        const current = (await seenBy(core, administrator)).find(
          (item) => item.storageRef === initialStorage.storageRef
        );
        expect(current).toBeDefined();
        const workerStorageChoice = {
          ...{ kind: 'selected', purpose: 'work', storageRef: change(current!.storageRef) },
          expectedRevision: current!.revision,
        };
        const { id: threadId } = ok(await core.call('thread.create', place, person.session));
        const input = { workspaceId, threadId, input: 'Go on there.', workerStorageChoice };
        const { turn } = ok(await core.call('task.start', input, person.session));
        return endOfTask(core, host, { workspaceId, threadId, turnId: turn.id }, person);
      };
      const refused = { status: 'failed', error: { code: 'worker_storage_unavailable' } };
      const teammate = await beginThere(administrator);
      expect(teammate).toMatchObject(refused);
      // The answer tells nothing about the work of the other person.
      const nothing = await beginThere(administrator, (ref) =>
        ref.replace(/.{12}$/, '0'.repeat(12))
      );
      const { code, message } = teammate.error;
      expect(nothing.error).toMatchObject({ code, message });
      expect(host.turns).toHaveLength(turnsBefore + 1);
      expect(await beginThere(member)).toMatchObject({ status: 'completed', error: null });

      const more = await startTask(core, workspaceId, owner, first);
      expect((await endOfTask(core, host, more, owner)).status).toBe('completed');
      expect(host.storages).toBe(beforeStorages + 1);
      for (const person of [member, owner]) expect(await beginThere(person)).toMatchObject(refused);
      expect(host.turns).toHaveLength(turnsBefore + 3);
    });
  });
});

describe('the deletion of a Workspace', () => {
  /** The owner archives the Workspace and gets one request that deletes it for good. */
  async function deletionOf(core: Core) {
    const { workspaceId, owner } = seed.team;
    const { session } = owner;
    ok(await core.call('workspace.archive', { workspaceId }, session));
    const { items } = ok(await core.call('workspace.list', {}, session));
    const { registryRevision: expectedRegistryRevision } = items.find(
      ({ workspace }: { workspace: { id: string } }) => workspace.id === workspaceId
    );
    const confirmation = `permanently-delete-workspace:${workspaceId}:${expectedRegistryRevision}`;
    const input = { workspaceId, expectedRegistryRevision, confirmation };
    const requestId = randomUUID();
    return async (running: Core) =>
      ok(await running.call('workspace.delete', input, session, requestId)).deletion.phase;
  }
  const startAgain = ({ dataRoot }: Core) =>
    startCore({ dataRoot, mode: 'server', identified: true });

  it('removes the storages of its Workers, also after a Sandbox that the Host never made', async () => {
    // A-STO-99, A-STO-101
    const opened = await storageOf([seed.team.owner]);
    const { core, host } = opened;
    await planInVain(opened, seed.team.owner, 1);
    const phaseOf = await deletionOf(core);
    await phaseOf(core);
    await expect.poll(() => phaseOf(core), { timeout: 30_000 }).toBe('cleaned');
    expect(host.storages).toBe(0);
  });

  it.each([
    ['is away then', async (core: Core) => core],
    // An earlier version of Core left a storage in the same state.
    [
      'is away until Core started again',
      async (core: Core) => {
        await core.stop();
        return startAgain(core);
      },
    ],
  ])(
    'removes them from a Host that %s',
    async (_when, before) => {
      // A-STO-99, A-STO-101
      const { core, host } = await storageOf([seed.team.owner]);
      await host.disconnect();
      const phaseOf = await deletionOf(core);
      expect(await phaseOf(core)).toBe('deleted');
      const running = await before(core);
      await host.connect();
      await expect.poll(() => phaseOf(running), { timeout: 60_000 }).toBe('cleaned');
      expect(host.storages).toBe(0);
    },
    120_000
  );

  it.each([
    [
      'the connection ends',
      async (core: Core, host: OutsideHost) => {
        await host.disconnect();
        host.reportsRemovals = true;
        await host.connect();
        return core;
      },
    ],
    [
      'the Host ends',
      async (core: Core, host: OutsideHost) => {
        host.reportsRemovals = true;
        await host.restart();
        return core;
      },
    ],
    [
      'Core and the Host end',
      async (core: Core, host: OutsideHost) => {
        await core.kill();
        await host.disconnect();
        host.reportsRemovals = true;
        const next = await startAgain(core);
        await host.restart();
        return next;
      },
    ],
  ])(
    'ends also when %s after the removal and before Core knows of it',
    async (_what, lose) => {
      // A-STO-99, A-STO-101
      const { core, host } = await storageOf([seed.team.owner]);
      host.reportsRemovals = false;
      const phaseOf = await deletionOf(core);
      expect(await phaseOf(core)).toBe('deleted');
      await expect.poll(() => host.storages, { timeout: 30_000 }).toBe(0);
      expect(await phaseOf(core)).toBe('deleted');
      const running = await lose(core, host);
      await expect.poll(() => phaseOf(running), { timeout: 90_000 }).toBe('cleaned');
    },
    180_000
  );
});
