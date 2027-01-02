// openkit-test-platform: posix
import { afterAll, beforeAll, expect, it } from 'vitest';
import { type Core, disposeCores, ok } from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  CANCELLED,
  completeTurn,
  endOfTask,
  eventually,
  type OutsideHost,
  openWorkers,
  readTask,
  restart,
  seedWorkers,
  startTask,
  type WorkerScript,
  type WorkerSeed,
  type WorkerTask,
} from '../test-support/outside-host.js';
import * as files from '../test-support/worker-files.js';
import { crash, killWithConversationOnRecord, PATIENCE } from '../test-support/worker-files.js';

/*
 * A Turn and its Sandbox end separately, and each Worker that may have changed files ends with one
 * record of them. The anchors are in docs/core/runtime-model.md (Turn Closeout And Sandbox Release) and
 * A-FLT-50 in docs/core/fault-tolerance.md.
 */

/** One minute as a part of a day, for the clock of a later Core. */
const MINUTES = 1 / 1_440;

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

const heldSandboxes = (core: Core) => files.heldSandboxes(core, seed);
const released = (core: Core) => files.released(core, seed);
const timesTaken = (core: Core) => files.timesTaken(core, seed);
const taskWithFiles = (work?: WorkerScript) => files.taskWithFiles(seed, work);

/** The record that Core did not take the files of this Worker. */
const notTaken = ({ turnId }: WorkerTask) => ({
  ...{ action: 'files.capture.unavailable', outcome: 'failed', turnId },
  hasChanges: false,
});
/** The record that Core took the changed files of the directory with this Worker. */
const taken = ({ turnId }: WorkerTask) => ({
  ...{ action: 'files.capture.published', outcome: 'succeeded', turnId },
  hasChanges: true,
});
const fileRecords = (core: Core) => files.fileRecords(core, seed);
/** The requests to read the directory of a Worker after its work, as the Host carried them out. */
const captures = (host: OutsideHost) => host.collections.filter(({ mode }) => mode === 'capture');
const isStarted = (host: OutsideHost) =>
  host.commands.some(({ operation }) => operation === 'turn.start');

it('records at the stored deadline that a ready Host did not prove the end of a Sandbox, and takes the proof later', async () => {
  const work = await files.filesWithoutStop(seed);
  const { core, host } = work;
  await crash(work);
  // The time that the Host has for its proof passes while Core is away.
  let again = await restart(core, { daysLater: MINUTES * 5 });
  await host.connect();
  const isLost = async () =>
    expect
      .poll(
        async () => (await heldSandboxes(again)).map(({ state }) => state.lifecycleState),
        PATIENCE
      )
      .toEqual(['lost']);
  await isLost();
  await again.kill();
  await host.disconnect();
  again = await restart(core, { daysLater: MINUTES * 5 });
  await host.connect();
  await isLost();

  host.stops = true;
  await released(again);
}, 120_000);

it('records that the files of a lost Worker were not collected, gives the Sandbox back, and collects them with the next Worker of the Thread', async () => {
  const { core, host, task, begin } = await taskWithFiles((turn) => turn.start());
  begin();
  const { workspaceId, owner } = seed.team;
  await killWithConversationOnRecord(core, task);
  await host.disconnect();
  const again = await restart(core);
  await expect
    .poll(async () => (await readTask(again, task, owner)).status, PATIENCE)
    .toBe('interrupted');
  // Nobody proved that the Sandbox ended, so nothing is given up.
  expect(await heldSandboxes(again)).toHaveLength(1);
  expect(await fileRecords(again)).toEqual([]);

  host.worker = completeTurn;
  await host.connect();
  await released(again);
  expect(await fileRecords(again)).toEqual([notTaken(task)]);
  // The record changes nothing about the Turn, and stores no files.
  expect(await readTask(again, task, owner)).toMatchObject({ status: 'interrupted' });
  expect(await timesTaken(again)).toBe(0);

  const next = await startTask(again, workspaceId, owner, task.threadId);
  expect((await endOfTask(again, host, next, owner)).status).toBe('completed');
  // Only the first Worker changed files, and the next one worked in its directory.
  const [lost, later] = host.turns.map(({ place, package: { extensions } }) => [
    place.spec.storage.storageRef,
    extensions.openkit.sessionWorkspace.layout.slots.find(
      ({ kind }: { kind: string }) => kind === 'worktree'
    ).path,
  ]);
  expect(later).toEqual(lost);
  expect(await timesTaken(again)).toBe(1);
  expect(await fileRecords(again)).toContainEqual(taken(next));
}, 120_000);

it('ends a Turn whose Worker never got its start without a collection, although the Host was away', async () => {
  const { core, host } = await openWorkers(seed);
  const { workspaceId, owner } = seed.team;
  // The Harness opens the session and then asks for nothing more.
  host.collected = () => {
    host.harnessAsks = false;
    return undefined;
  };
  const task = await startTask(core, workspaceId, owner);
  await expect
    .poll(async () => (await readTask(core, task, owner)).status, PATIENCE)
    .toBe('running');
  // The session is open, and Core never sent the start.
  const opened = host.commands.find(({ operation }) => operation === 'session.open');
  expect(host.settled).toContain(opened?.operationId);
  expect(isStarted(host)).toBe(false);
  await host.disconnect();
  const { threadId, turnId } = task;
  ok(await core.call('turn.interrupt', { workspaceId, threadId, turnId }, owner.session));
  host.collected = () => undefined;
  await host.connect();
  expect(await endOfTask(core, host, task, owner)).toMatchObject({
    status: 'interrupted',
    error: { code: 'turn_interrupted' },
  });
  await released(core);
  expect([isStarted(host), captures(host), await fileRecords(core)]).toEqual([false, [], []]);

  host.harnessAsks = true;
  const next = await startTask(core, workspaceId, owner, threadId);
  expect((await endOfTask(core, host, next, owner)).status).toBe('completed');
}, 120_000);

it('holds only the directory while the Host gives no answer, until another process of the Host takes its place', async () => {
  const { core, host, task, begin } = await taskWithFiles();
  const { workspaceId, owner } = seed.team;
  host.reads = false;
  const isAskedForFiles = () =>
    host.desiredObjects.some(
      ({ kind, spec }) =>
        kind === 'transfer' && spec.operation === 'collect' && spec.mode === 'capture'
    );
  begin();
  await expect.poll(isAskedForFiles, PATIENCE).toBe(true);
  const held = (await heldSandboxes(core)).map(({ target }) => target);
  expect(held).toEqual([
    expect.objectContaining({ sandboxRuntimeId: expect.stringMatching(/\S/) }),
  ]);
  await crash({ core, host });
  const lastNamed = host.desiredObjects;
  const again = await restart(core);
  await host.connect();
  // The new Core asks the same process again, and nobody proved that its reader ended.
  await expect
    .poll(() => host.desiredObjects !== lastNamed && isAskedForFiles(), PATIENCE)
    .toBe(true);
  expect((await heldSandboxes(again)).map(({ target }) => target)).toEqual(held);
  expect(await fileRecords(again)).toEqual([]);

  // The next Core meets another process of the Host.
  await crash({ core: again, host });
  const last = await restart(core);
  await host.restart();
  await released(last);
  expect(await fileRecords(last)).toEqual([notTaken(task)]);
  host.reads = true;
  host.worker = completeTurn;
  const next = await startTask(last, workspaceId, owner, task.threadId);
  expect((await endOfTask(last, host, next, owner)).status).toBe('completed');
  expect(await timesTaken(last)).toBe(1);
}, 120_000);

it('ends the Turn of a Worker whose Host started again, and brings its files with the next Worker of the Thread', async () => {
  let isAtWork = false;
  const { core, host, task, begin } = await taskWithFiles(async (turn) => {
    await turn.start();
    isAtWork = true;
  });
  const { workspaceId, owner } = seed.team;
  begin();
  // The Worker left its changed file before this.
  await eventually('a Worker at work', async () => isAtWork || undefined, host);
  await host.restart();
  expect(await endOfTask(core, host, task, owner)).toMatchObject({
    status: 'interrupted',
    error: { message: expect.stringContaining('The Host restarted while the Worker was running') },
  });
  await released(core);
  expect(await fileRecords(core)).toEqual([notTaken(task)]);
  host.worker = completeTurn;
  const next = await startTask(core, workspaceId, owner, task.threadId);
  expect((await endOfTask(core, host, next, owner)).status).toBe('completed');
  expect(await timesTaken(core)).toBe(1);
}, 120_000);

/** The Host reads the files and can never send what it found. */
const failsToSend = (host: OutsideHost) => {
  host.collected = (mode) => (mode === 'capture' ? { outcome: 'effect_failed' } : undefined);
};

it.each([
  [
    'an interrupted Turn',
    CANCELLED,
    { status: 'interrupted', code: 'turn_interrupted', reason: 'interrupted by request' },
  ],
  [
    'a Turn whose Worker failed',
    { status: 'failed', stopReason: 'model_error' },
    { status: 'failed', code: 'worker_turn_failed', reason: 'ended with status failed' },
  ],
])(
  'keeps the end of %s when the Host refuses its files, and names both reasons',
  async (_which, end, expected) => {
    const { core, host, task, begin } = await taskWithFiles(async (turn) => {
      await turn.start();
      expect((await turn.finish(end)).status).toBe(200);
    });
    host.collected = (mode) =>
      mode === 'capture'
        ? { outcome: 'recovery_required', cause: 'snapshot_unavailable' }
        : undefined;
    begin();
    const ended = await endOfTask(core, host, task, seed.team.owner);
    expect(ended).toMatchObject({ status: expected.status, error: { code: expected.code } });
    for (const reason of [expected.reason, 'snapshot_unavailable'])
      expect(ended.error?.message).toContain(reason);
    await released(core);
    expect(await fileRecords(core)).toEqual([notTaken(task)]);
  }
);

it('gives the capacity of a Sandbox to a waiting Turn of another Thread when its files cannot be collected, and brings them with the next Worker of the first Thread', async () => {
  const { core, host, task, begin } = await taskWithFiles();
  const { workspaceId, owner } = seed.team;
  failsToSend(host);
  begin();
  // The person reads that the changes are not there yet, and what brings them.
  expect(await endOfTask(core, host, task, owner)).toMatchObject({
    status: 'failed',
    error: {
      code: 'workspace_collection_failed',
      message: expect.stringMatching(/not in the Workspace yet.*next Task of the Thread/),
    },
  });
  expect(await heldSandboxes(core)).toHaveLength(1);

  // The Host still fails, so only the waiting Turn can end the repeats this early.
  let atWork: object | undefined;
  host.worker = async (turn) => {
    atWork = { sandboxes: (await heldSandboxes(core)).length, records: await fileRecords(core) };
    host.collected = () => undefined;
    await completeTurn(turn);
  };
  const other = await startTask(core, workspaceId, owner);
  expect((await endOfTask(core, host, other, owner)).status).toBe('completed');
  expect(atWork).toEqual({ sandboxes: 1, records: [notTaken(task)] });
  await released(core);
  expect(await timesTaken(core)).toBe(0);

  await core.kill();
  await host.disconnect();
  const again = await restart(core);
  await host.connect();
  host.worker = completeTurn;
  const next = await startTask(again, workspaceId, owner, task.threadId);
  expect((await endOfTask(again, host, next, owner)).status).toBe('completed');
  expect(await timesTaken(again)).toBe(1);
  expect(await fileRecords(again)).toContainEqual(taken(next));
}, 120_000);

it('starts the next Task of the same Thread when the files of the one before cannot be collected, and brings them with its Worker', async () => {
  const { core, host, task, begin } = await taskWithFiles();
  const { workspaceId, owner } = seed.team;
  failsToSend(host);
  begin();
  await endOfTask(core, host, task, owner);
  expect(await heldSandboxes(core)).toHaveLength(1);

  let recordsAtWork: object | undefined;
  host.worker = async (turn) => {
    recordsAtWork = await fileRecords(core);
    host.collected = () => undefined;
    await completeTurn(turn);
  };
  const next = await startTask(core, workspaceId, owner, task.threadId);
  expect((await endOfTask(core, host, next, owner)).status).toBe('completed');
  await released(core);
  expect(await timesTaken(core)).toBe(1);
  // Core gave the first files up before the next Worker could end with its own.
  expect(recordsAtWork).toEqual([notTaken(task)]);
  expect(await fileRecords(core)).toEqual([notTaken(task), taken(next)]);
  // The Host lets go of an answer that a later request does not name, so no request may name another state.
  const requests = captures(host);
  const [first] = requests;
  expect(first?.acceptedBase).toBeDefined();
  expect(new Set(requests.map(({ collectionId }) => collectionId)).size).toBe(2);
  for (const { acceptedBase, lastCaptured } of requests)
    expect({ acceptedBase, lastCaptured }).toEqual({
      acceptedBase: first?.acceptedBase,
      lastCaptured: first?.acceptedBase,
    });
}, 120_000);

it('asks the Host for the files only once more when Core starts again after the time for them', async () => {
  const { core, host, task, begin } = await taskWithFiles();
  failsToSend(host);
  begin();
  await endOfTask(core, host, task, seed.team.owner);
  // Core asked and got nothing, and still holds the Sandbox to ask again.
  expect(captures(host).length).toBeGreaterThan(0);
  expect(await heldSandboxes(core)).toHaveLength(1);
  await crash({ core, host });
  const before = captures(host).length;
  // Core repeats a collection for five minutes after the end of the Worker.
  const again = await restart(core, { daysLater: MINUTES * 6 });
  expect(await fileRecords(again)).toEqual([]);
  await host.connect();
  await released(again);
  expect(captures(host).length - before).toBe(1);
  expect(await fileRecords(again)).toEqual([notTaken(task)]);
}, 120_000);

it('stops after one request when the Host reports candidate_too_large and keeps the truthful 256 MiB reason after restart', async () => {
  const { core, host, task, begin } = await taskWithFiles();
  host.collected = (mode) =>
    mode === 'capture' ? { outcome: 'recovery_required', cause: 'candidate_too_large' } : undefined;
  begin();
  const ended = await endOfTask(core, host, task, seed.team.owner);
  expect(ended).toMatchObject({
    status: 'failed',
    error: { code: 'workspace_collection_failed' },
  });
  // The limit, where the changes are now, what helps, and where .gitignore does not help.
  for (const fact of [
    /256 MiB/,
    /stay in the directory/,
    /Remove large files/,
    /\.gitignore/,
    /already has count/,
  ])
    expect(ended.error?.message).toMatch(fact);
  expect(ended.error?.message).not.toMatch(/next Task/i);
  expect(ended.error?.message).not.toContain('candidate_too_large');
  await released(core);
  expect(captures(host)).toHaveLength(1);
  expect(await fileRecords(core)).toEqual([notTaken(task)]);

  await crash({ core, host });
  const again = await restart(core);
  const reread = await readTask(again, task, seed.team.owner);
  expect(reread).toMatchObject({
    status: 'failed',
    error: {
      code: 'workspace_collection_failed',
      message: ended.error?.message,
    },
  });
}, 120_000);

it('refuses to start a Worker with the repository 256 MiB message when baseline reports candidate_too_large', async () => {
  const { core, host } = await openWorkers(seed);
  host.collected = (mode) =>
    mode === 'baseline'
      ? { outcome: 'recovery_required', cause: 'candidate_too_large' }
      : undefined;
  const task = await startTask(core, seed.team.workspaceId, seed.team.owner);
  const ended = await endOfTask(core, host, task, seed.team.owner);
  expect(ended).toMatchObject({
    status: 'failed',
    error: {
      code: 'workspace_collection_failed',
    },
  });
  for (const fact of [/repository/, /256 MiB/, /did not start/, /remove large files/])
    expect(ended.error?.message).toMatch(fact);
  expect(ended.error?.message).not.toContain('.gitignore');
  expect(ended.error?.message).not.toMatch(/next Task/i);
  expect(ended.error?.message).not.toContain('candidate_too_large');
  expect(host.collections.map(({ mode }) => mode)).toContain('baseline');
  expect(isStarted(host)).toBe(false);
  await released(core);
}, 120_000);
