// openkit-test-platform: posix
import { allocateEntityId } from '@openkit/protocol';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type Core,
  disposeCores,
  ok,
  type Person,
  type Reply,
} from '../test-support/core-process.js';
import { restrictThread } from '../test-support/governed-change.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  endOfTask,
  eventually,
  firstRun,
  openWorkers,
  scheduleWork,
  seedWorkers,
  type WorkerSeed,
} from '../test-support/outside-host.js';

const NO_THREAD = allocateEntityId('th');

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

const inTime = (ms: number) => new Date(Date.now() + ms).toISOString();
const tomorrow = () => inTime(86_400_000);

/** What a caller can tell apart in an answer. */
const told = ({ status, body }: Reply) => ({ status, body });

/** The schedule as one person finds it in the list. */
async function listed(core: Core, automationId: string, { session }: Person) {
  const { items } = ok(await core.call('automation.list', {}, session));
  return items.find(({ id }: { id: string }) => id === automationId);
}

const history = (core: Core, automationId: string, { session }: Person, page: object = {}) =>
  core.call('automation.history', { automationId, ...page }, session);

const pause = (core: Core, automationId: string, { session }: Person, expectedRevision: number) =>
  core.call('automation.update', { automationId, expectedRevision, status: 'paused' }, session);

/** The answers to one person who reads, pauses and changes a schedule. */
async function answers(core: Core, automationId: string, person: Person, revision: number) {
  const change = { automationId, expectedRevision: revision };
  const { session } = person;
  return [
    await history(core, automationId, person),
    await pause(core, automationId, person, revision),
    await pause(core, automationId, person, revision + 7),
    await core.call('automation.update', { ...change, prompt: 'Other words.' }, session),
    await core.call('automation.update', { ...change, threadId: NO_THREAD }, session),
  ].map(told);
}

const remove = (core: Core, automationId: string, { session }: Person) =>
  core.call('automation.delete', { automationId }, session);

async function newThread(core: Core, workspaceId: string, { session }: Person, visibility: string) {
  const input = { workspaceId, name: 'Place of the schedule', visibility };
  return ok(await core.call('thread.create', input, session)).id as string;
}

describe('a schedule', () => {
  it('of a private Thread is unknown to another member, and stays with its owner and an administrator', async () => {
    // A-POL-54
    const { workspaceId, owner, member, administrator } = seed.team;
    const { core } = await openWorkers(seed);
    const place = await newThread(core, workspaceId, owner, 'private');
    const { automationId } = await scheduleWork(core, workspaceId, owner, tomorrow(), place);
    const kept = await listed(core, automationId, owner);
    expect(kept).toMatchObject({ status: 'active', threadId: place });

    const unknown = allocateEntityId('auto');
    expect(await listed(core, automationId, member)).toBeUndefined();
    expect(await answers(core, automationId, member, kept.revision)).toEqual(
      await answers(core, unknown, member, kept.revision)
    );
    expect(told(await remove(core, automationId, member))).toEqual(
      told(await remove(core, unknown, member))
    );
    expect(await listed(core, automationId, owner)).toEqual(kept);
    expect(await listed(core, automationId, administrator)).toEqual(kept);
    ok(await history(core, automationId, administrator));

    // Nobody puts a schedule into the private Thread of another person.
    const mine = await scheduleWork(core, workspaceId, member, tomorrow());
    const definition = { workspaceId, name: 'Mine', prompt: 'Look.', intervalSeconds: 86_400 };
    const into = async (threadId: string) =>
      [
        await core.call('automation.create', { ...definition, threadId }, member.session),
        await core.call(
          'automation.update',
          { automationId: mine.automationId, expectedRevision: 2, threadId },
          member.session
        ),
      ].map(told);
    const refused = await into(place);
    expect(refused.map(({ status }) => status)).toEqual([404, 404]);
    expect(refused).toEqual(await into(NO_THREAD));

    ok(await history(core, automationId, owner));
    expect(ok(await pause(core, automationId, owner, kept.revision)).status).toBe('paused');
    expect((await remove(core, automationId, owner)).status).toBeLessThan(300);
    expect(await listed(core, automationId, owner)).toBeUndefined();
  }, 120_000);

  it('of a shared Thread is paused by every member and deleted by its author', async () => {
    const { workspaceId, owner, member } = seed.team;
    const { core } = await openWorkers(seed);
    const { automationId } = await scheduleWork(core, workspaceId, owner, tomorrow());
    const { revision } = await listed(core, automationId, member);
    ok(await history(core, automationId, member));
    expect(ok(await pause(core, automationId, member, revision)).status).toBe('paused');
    expect((await remove(core, automationId, member)).status).toBe(403);
    expect((await listed(core, automationId, owner))?.status).toBe('paused');
    expect((await remove(core, automationId, owner)).status).toBeLessThan(300);
    expect(await listed(core, automationId, owner)).toBeUndefined();
  }, 120_000);

  it('that moved out of a private Thread shows the runs there only to who reads that Thread', async () => {
    // A-POL-54
    const { workspaceId, owner, member } = seed.team;
    const { core, host } = await openWorkers(seed);
    const from = await newThread(core, workspaceId, owner, 'private');
    const to = await newThread(core, workspaceId, owner, 'workspace');
    const { automationId } = await scheduleWork(core, workspaceId, owner, inTime(1500), from);
    const old = await firstRun(core, workspaceId, owner, { automationId, threadId: from });
    await endOfTask(core, host, old, owner);

    const { revision: expectedRevision } = await listed(core, automationId, owner);
    const move = { automationId, expectedRevision, threadId: to, scheduledAt: inTime(1500) };
    ok(await core.call('automation.update', move, owner.session));
    const turnsSeenBy = async (person: Person, page: object = {}) =>
      ok(await history(core, automationId, person, page)).items.map(
        ({ record }: { record: { turnId: string } }) => record.turnId
      );
    const [next] = await eventually('the run in the shared Thread', async () => {
      const turns = await turnsSeenBy(owner);
      return turns.length === 2 && turns[0] ? turns : undefined;
    });
    const first = ok(await history(core, automationId, owner, { limit: 1 }));
    expect(first.items).toHaveLength(1);
    const rest = { limit: 1, before: first.nextBefore };
    expect(await turnsSeenBy(owner, rest)).toEqual([old.turnId]);
    expect(ok(await history(core, automationId, owner, rest)).nextBefore).toBeNull();
    const seen = await history(core, automationId, member, { limit: 1 });
    expect(ok(seen).items).toHaveLength(1);
    expect(ok(seen).nextBefore).toBeNull();
    expect(await turnsSeenBy(member)).toEqual([next]);
    for (const name of [from, old.turnId]) expect(seen.raw).not.toContain(name);
  }, 180_000);

  it('whose Thread a Policy closes to its author can only be deleted by that author', async () => {
    // A-POL-54
    const { workspaceId, owner, member } = seed.team;
    const { core } = await openWorkers(seed);
    const { automationId, threadId } = await scheduleWork(core, workspaceId, member, tomorrow());
    const { revision } = await listed(core, automationId, member);
    await restrictThread(core, workspaceId, owner, { target: threadId, readers: [owner] });

    expect(await listed(core, automationId, member)).toBeUndefined();
    const unknown = allocateEntityId('auto');
    expect(await answers(core, automationId, member, revision)).toEqual(
      await answers(core, unknown, member, revision)
    );
    // A person whom the Policy names can still stop it.
    expect(ok(await pause(core, automationId, owner, revision)).status).toBe('paused');
    expect((await remove(core, automationId, member)).status).toBeLessThan(300);
    expect(await listed(core, automationId, owner)).toBeUndefined();
  }, 120_000);

  it('whose Thread a Policy closes to its author starts no more runs there', async () => {
    // A-POL-54, A-POL-104
    const { workspaceId, owner, member } = seed.team;
    const { core, host } = await openWorkers(seed);
    const { automationId, threadId } = await scheduleWork(
      core,
      workspaceId,
      member,
      inTime(12_000)
    );
    await restrictThread(core, workspaceId, owner, { target: threadId, readers: [owner] });
    const record = await eventually('the end of the due run', async () => {
      const { items } = ok(await history(core, automationId, owner));
      return items[0] && items[0].record.state !== 'pending' ? items[0].record : undefined;
    });
    expect(host.turns).toEqual([]);
    expect(record).toMatchObject({ state: 'admission-failed', turnId: null });
  }, 180_000);
});
