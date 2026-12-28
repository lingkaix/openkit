// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { cp, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import transportRevision from '../hosts/nanohost-transport-revision.json' with { type: 'json' };
import {
  type Core,
  disposeCores,
  fixtureRoot,
  ok,
  startCore,
} from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  completeTurn,
  configureNewHost,
  endOfTask,
  enrollHost,
  type OutsideHost,
  openWorkers,
  readTask,
  seedWorkers,
  startTask,
  type WorkerSeed,
  type WorkerTask,
  workerTurn,
} from '../test-support/outside-host.js';
import { ARCHIVE, fileRecords, heldSandboxes, released } from '../test-support/worker-files.js';

/*
 * Core waits without an end for a Host that does not come back, because it cannot tell a machine that is
 * gone from one that is away (A-FLT-54). An administrator can tell. They read what the end of the Host
 * ends, decide once, and the places are free. Core refuses that for a Host that may still run.
 */

const HOST = 'stand-in-host';
/** Ten minutes without a call of the Host become ten seconds. */
const SHORT_SILENCE = { shorterWaits: { overMs: 5 * 60_000, by: 60 } };

let provider: ModelProvider;
let seed: WorkerSeed;
/** The credential of the Host as the deployments of all cases find it. The decision removes it. */
let credentials: string;

beforeAll(async () => {
  provider = await startModelProvider();
  seed = await seedWorkers(provider);
  credentials = join(await fixtureRoot(), 'credentials');
  await cp(seed.place.slots, credentials, { recursive: true });
});

afterEach(async () => {
  await rm(seed.place.slots, { recursive: true, force: true });
  await cp(credentials, seed.place.slots, { recursive: true });
});

afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

const read = async (core: Core, hostId = HOST) =>
  ok(await core.call('nanohost.fence-read', { hostId }, seed.team.administrator.session));
type View = Awaited<ReturnType<typeof read>>;

const fence = (
  core: Core,
  { hostId, expectedRevision }: View,
  requestId?: string,
  person = seed.team.administrator
) =>
  core.call(
    'nanohost.fence',
    { hostId, expectedRevision, machineCannotRunAgain: true },
    person.session,
    requestId
  );

/** Waits until Core gives this reason, or none, and gives what it says then. */
async function untilRefusalIs(core: Core, code: string | undefined, hostId = HOST): Promise<View> {
  let view: View;
  await expect
    .poll(
      async () => {
        view = await read(core, hostId);
        return view.refusal?.code;
      },
      { timeout: 100_000, interval: 250 }
    )
    .toBe(code);
  return view;
}

/** The records of the decision, the oldest first. */
async function decisions(core: Core) {
  const { auditEvents } = ok(
    await core.call('audit.server-list', { limit: 200 }, seed.team.administrator.session)
  );
  return auditEvents
    .filter(({ action }: { action: string }) => action.startsWith('nanohost.fence'))
    .map(({ action, outcome, errorCode, requestId, actor }: View) => ({
      ...{ action, outcome, errorCode, requestId, person: actor.id },
    }))
    .reverse();
}

/** What a person reads when they go on in the Thread of an earlier Task. */
async function goOn(core: Core, host: OutsideHost, { workspaceId, threadId }: WorkerTask) {
  const { owner } = seed.team;
  const next = await startTask(core, workspaceId, owner, threadId);
  return endOfTask(core, host, next, owner);
}

const refusal = (code: string) => ({ status: 409, body: { code } });

it('names what the decision ends, and frees every place with it', async () => {
  // A-FLT-18, A-FLT-50, A-FLT-54
  const { workspaceId, owner, administrator } = seed.team;
  const { core, host } = await openWorkers(seed, undefined, SHORT_SILENCE);
  await host.disconnect();
  host.canLoseNetwork = true;
  await host.connect();

  // The files of the first Worker wait in the storage of its Thread for the next Task there.
  host.collected = (mode) => (mode === 'capture' ? { outcome: 'effect_failed' } : undefined);
  host.worker = async (turn) => {
    host.leave(turn, ARCHIVE);
    await completeTurn(turn);
  };
  const earlier = await startTask(core, workspaceId, owner);
  expect(await endOfTask(core, host, earlier, owner)).toMatchObject({
    error: { message: expect.stringMatching(/next Task of the Thread brings them, if its Host/) },
  });
  // The second Worker is at work when the machine is lost, and a third Task waits.
  host.worker = async (turn) => {
    host.leave(turn, ARCHIVE);
    await turn.start();
  };
  const lost = await startTask(core, workspaceId, owner);
  await workerTurn(host, lost);
  const waiting = await startTask(core, workspaceId, owner);
  expect((await read(core)).refusal.code).toBe('nanohost_online');
  await host.loseNetwork();

  // Core hears nothing of the loss. It gives the Host up a minute after its last call, and then ends the Turn.
  await expect
    .poll(async () => (await read(core)).state, { timeout: 100_000, interval: 250 })
    .toBe('unreachable');
  expect((await endOfTask(core, host, lost, owner)).status).toBe('interrupted');
  const view = await untilRefusalIs(core, undefined);
  const inThread = ({ threadId, turnId }: WorkerTask) => ({ workspaceId, threadId, turnId });
  const storageOf = ({ threadId }: WorkerTask, workersWithUncollectedFiles: number) =>
    expect.objectContaining({ threadIds: [threadId], workspaceId, workersWithUncollectedFiles });
  expect(view).toMatchObject({
    ...{ hostId: HOST, state: 'unreachable', isConfigured: true, notice: null, refusal: null },
    lastContactAt: expect.any(String),
    ends: {
      turns: { count: 0, items: [] },
      sandboxes: { count: 1, items: [{ filesNotCollected: [inThread(lost)] }] },
      threadStorages: {
        count: 2,
        items: expect.arrayContaining([storageOf(earlier, 1), storageOf(lost, 0)]),
      },
      storagesInRemoval: { count: 0, items: [] },
      transportTokens: 1,
    },
  });
  // Time alone frees nothing, and reading decides nothing.
  expect(await read(core)).toEqual(view);
  expect(await heldSandboxes(core, seed)).toHaveLength(1);

  expect(await fence(core, view, undefined, owner)).toMatchObject({ status: 403 });
  const { expectedRevision } = view;
  const unsaid = { hostId: HOST, expectedRevision, machineCannotRunAgain: false };
  expect(await core.call('nanohost.fence', unsaid, administrator.session)).toMatchObject({
    status: 400,
  });
  expect(await fence(core, { ...view, expectedRevision: view.expectedRevision + 1 })).toMatchObject(
    refusal('revision_conflict')
  );
  expect(await decisions(core)).toEqual([]);

  const requestId = randomUUID();
  const done = ok(await fence(core, view, requestId));
  expect(done).toMatchObject({
    ...{ hostId: HOST, state: 'fenced' },
    ended: { turns: 0, sandboxes: 1, threadStorages: 2, storagesInRemoval: 0, transportTokens: 1 },
  });
  await released(core, seed);
  const notTaken = ({ turnId }: WorkerTask) =>
    expect.objectContaining({ action: 'files.capture.unavailable', turnId });
  expect(await fileRecords(core, seed)).toEqual([notTaken(earlier), notTaken(lost)]);

  // The same request gives the same answer, and nobody can decide it twice.
  expect(ok(await fence(core, view, requestId))).toEqual(done);
  expect(await fence(core, view)).toMatchObject(refusal('nanohost_fenced'));
  const event = { errorCode: null, requestId, person: administrator.userId };
  expect(await decisions(core)).toEqual([
    { ...event, action: 'nanohost.fence-request', outcome: 'unknown' },
    { ...event, action: 'nanohost.fence', outcome: 'succeeded' },
  ]);
  const after = await read(core);
  expect(after).toMatchObject({ state: 'fenced', refusal: { code: 'nanohost_fenced' } });
  expect(after.ends).toMatchObject({ sandboxes: { count: 0 }, threadStorages: { count: 0 } });

  // The credential of the machine is gone here, and Core does not take it from there any more.
  expect(await readdir(seed.place.slots)).toEqual([]);
  await cp(credentials, seed.place.slots, { recursive: true });
  await expect(host.connect()).rejects.toThrow('401');
  const enroll = {
    hostId: HOST,
    targetSlot: 'A',
    expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
  };
  expect(await core.call('nanohost.enroll', enroll, administrator.session)).toMatchObject(
    refusal('nanohost_fenced')
  );

  // What still waits works on the next Host.
  expect((await readTask(core, waiting, owner)).completedAt).toBeNull();
  const { core: next, host: newHost } = await configureNewHost(core, 'new-host');
  await enrollHost(next, administrator);
  await newHost.connect();
  expect((await endOfTask(next, newHost, waiting, owner)).status).toBe('completed');
  // A conversation of the lost Host is not replaced without a word. The earlier Worker had one.
  expect(await goOn(next, newHost, earlier)).toMatchObject({
    status: 'failed',
    error: {
      code: 'recovery_required',
      message: expect.stringMatching(/never comes back.*are lost with it/),
    },
  });
}, 300_000);

it('refuses the decision for a Host that still runs, whatever Core answers to it', async () => {
  // A-FLT-54
  const { workspaceId, owner } = seed.team;
  const { core, host } = await openWorkers(seed, undefined, SHORT_SILENCE);
  const task = await startTask(core, workspaceId, owner);
  expect((await endOfTask(core, host, task, owner)).status).toBe('completed');
  await host.disconnect();
  const view = await untilRefusalIs(core, undefined);

  // It is of another release, so Core refuses it, and it has all that it had.
  host.transportRevision = '5';
  await expect(host.connect()).rejects.toThrow('nanohost_protocol_mismatch');
  expect(await fence(core, view)).toMatchObject(refusal('nanohost_not_silent'));
  const called = await untilRefusalIs(core, undefined);
  expect(called.lastContactAt > view.lastContactAt).toBe(true);
  expect(await fence(core, view)).toMatchObject(refusal('revision_conflict'));

  // It has a connection and did not say yet what it has. Its silence there is no silence of the Host.
  host.transportRevision = String(transportRevision);
  host.reportsReady = false;
  await host.connect();
  await new Promise((resolve) => setTimeout(resolve, 12_000));
  expect(await fence(core, called)).toMatchObject(refusal('nanohost_connected'));
  await host.disconnect();
  await untilRefusalIs(core, 'nanohost_not_silent');

  host.reportsReady = true;
  await host.connect();
  expect(await fence(core, called)).toMatchObject(refusal('nanohost_online'));
  expect(await decisions(core)).toEqual([]);
  const next = await startTask(core, workspaceId, owner, task.threadId);
  expect((await endOfTask(core, host, next, owner)).status).toBe('completed');
}, 300_000);

it('says that a Host without a valid Token can come back with a new one', async () => {
  const { core: first, host: earlier } = await openWorkers(seed);
  await earlier.disconnect();
  const { core: before, host } = await configureNewHost(first, 'new-host');
  await enrollHost(before, seed.team.administrator, 10 * 60_000);
  await host.connect();
  await host.disconnect();
  await before.stop();
  // Twenty minutes later the Token of the Host is not valid any more.
  const core = await startCore({
    ...{ dataRoot: before.dataRoot, mode: 'server', identified: true },
    ...{ ...SHORT_SILENCE, daysLater: 20 / 1_440 },
  });
  await untilRefusalIs(core, undefined, 'new-host');
  await expect(host.connect()).rejects.toThrow('401');
  const view = await read(core, 'new-host');
  expect(view.refusal.code).toBe('nanohost_not_silent');
  expect(view.notice).toMatch(/expired at .*new Token and start openkit-nanohost\.service/);
  expect((await untilRefusalIs(core, undefined, 'new-host')).notice).toBe(view.notice);
}, 240_000);

it('waits also after its Tokens were withdrawn, but not for what that machine calls later', async () => {
  // A-FLT-54: nobody can switch this machine off, so it is likely still at work.
  const { administrator } = seed.team;
  const { core, host } = await openWorkers(seed, undefined, SHORT_SILENCE);
  await host.disconnect();
  const { lastContactAt } = await untilRefusalIs(core, undefined);
  // It calls once more. Core refuses it for its release, and the administrator withdraws its Tokens.
  host.transportRevision = '5';
  await expect(host.connect()).rejects.toThrow('nanohost_protocol_mismatch');
  ok(await core.call('nanohost.decommission', { hostId: HOST }, administrator.session));
  const withdrawn = await read(core);
  expect(withdrawn.refusal?.code).toBe('nanohost_not_silent');
  expect(withdrawn.lastContactAt > lastContactAt).toBe(true);
  expect(withdrawn).toMatchObject({
    notice: expect.stringMatching(/withdrawn at .*may still run/),
    ends: { transportTokens: 0 },
  });
  expect(await fence(core, withdrawn)).toMatchObject(refusal('nanohost_not_silent'));

  // The machine still has its Token and calls without a pause. That cannot hold the decision up for ever.
  await cp(credentials, seed.place.slots, { recursive: true });
  await expect(host.connect()).rejects.toThrow('401');
  // A refused admission closes its connection. Each call needs its own while others are pending.
  const calls: Promise<void>[] = [];
  const isCalling = setInterval(() => {
    const caller = host.secondConnection();
    caller.transportRevision = host.transportRevision;
    calls.push(
      caller
        .connect()
        .catch(() => {})
        .finally(() => caller.disconnect())
    );
  }, 1_000);
  try {
    const silent = await untilRefusalIs(core, undefined);
    await expect(host.connect()).rejects.toThrow('401');
    expect(await read(core)).toEqual(silent);
    expect(silent.lastContactAt).toBe(withdrawn.lastContactAt);
    ok(await fence(core, silent));
  } finally {
    clearInterval(isCalling);
    await Promise.all(calls);
  }
  await core.stop();
  const next = await startCore({ dataRoot: core.dataRoot, mode: 'server', identified: true });
  expect((await read(next)).lastContactAt).not.toBeNull();
}, 240_000);

it('ends an old Host beside the new one, after Core listened long enough for it', async () => {
  // A-FLT-22, A-FLT-54
  const { workspaceId, owner, administrator } = seed.team;
  const { core: before, host: old } = await openWorkers(seed);
  const task = await startTask(before, workspaceId, owner);
  expect((await endOfTask(before, old, task, owner)).status).toBe('completed');
  await old.disconnect();
  const { core, host } = await configureNewHost(before, 'new-host', SHORT_SILENCE);
  old.moveTo(host);
  expect((await read(core)).refusal.code).toBe('nanohost_not_observed');
  await enrollHost(core, administrator);
  await host.connect();
  await expect(old.connect()).rejects.toThrow('nanohost_transport_other_host_configured');
  expect((await read(core)).refusal.code).toBe('nanohost_not_silent');

  const view = await untilRefusalIs(core, undefined);
  expect(view).toMatchObject({ isConfigured: false, ends: { threadStorages: { count: 1 } } });
  host.worker = (turn) => turn.start();
  const running = await startTask(core, workspaceId, owner);
  const worker = await workerTurn(host, running);
  ok(await fence(core, view));
  await expect(old.connect()).rejects.toThrow('401');
  // The new Host and its Worker go on.
  worker.say('The work is done.');
  expect((await worker.finish()).status).toBe(200);
  expect((await endOfTask(core, host, running, owner)).status).toBe('completed');
  expect(await goOn(core, host, task)).toMatchObject({
    status: 'failed',
    error: {
      code: 'recovery_required',
      message: expect.stringMatching(
        /never comes back, so the conversation cannot continue\. Start a new Task/
      ),
    },
  });
  expect((await read(core, 'new-host')).refusal.code).toBe('nanohost_online');
}, 240_000);
