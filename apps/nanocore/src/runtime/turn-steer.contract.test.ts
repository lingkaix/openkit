// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { allocateEntityId } from '@openkit/protocol';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Core, disposeCores, ok, type Person } from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  accepted,
  CANCELLED,
  endOfTask,
  type HarnessAnswer,
  type OutsideHost,
  openWorkers,
  readTask,
  seedWorkers,
  startTask,
  type WorkerSeed,
  type WorkerTask,
  workerTurn,
} from '../test-support/outside-host.js';

let provider: ModelProvider;
let seed: WorkerSeed;
let core: Core;
let host: OutsideHost;

beforeAll(async () => {
  provider = await startModelProvider();
  seed = await seedWorkers(provider);
  ({ core, host } = await openWorkers(seed));
  host.worker = (turn) => turn.start();
});

afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

const TAKEN = { status: 200, body: { delivery: 'accepted' } };
const refusedAs = (code: string, status = 409) => ({ status, body: { code } });

/** A Task whose Worker runs and does nothing until the case tells it to. */
async function runningTask(): Promise<WorkerTask> {
  const { workspaceId, owner } = seed.team;
  const task = await startTask(core, workspaceId, owner);
  await workerTurn(host, task);
  await expect
    .poll(async () => (await readTask(core, task, owner)).status, { timeout: 20_000 })
    .toBe('running');
  return task;
}

function steer(
  task: WorkerTask,
  input: string,
  requestId: string = randomUUID(),
  person: Person = seed.team.owner
) {
  return core.call('task.steer', { ...task, input }, person.session, requestId);
}

/** The instructions that reached a Worker. */
const delivered = () =>
  host.commands
    .filter(({ operation }) => operation === 'turn.steer')
    .map(({ body }) => body.input as string);

/** Lets the Worker keep one instruction without an answer until the case gives the ordinary one. */
function holdInstruction(text: string): () => void {
  let release: () => void = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  host.answer = ({ operation, body }) => {
    if (operation !== 'turn.steer' || body.input !== text) return undefined;
    const { turnId, inputItemId, inputDigest } = body;
    return held.then(
      (): HarnessAnswer => ({
        disposition: 'succeeded',
        body: { state: 'accepted', turnId, inputItemId, inputDigest },
      })
    );
  };
  return release;
}

/** The running Worker as the composer of the Thread shows it. */
async function runningWorker({ workspaceId, threadId }: WorkerTask, person: Person) {
  const { targets } = ok(
    await core.call('conversation.targets', { workspaceId, threadId }, person.session)
  );
  return targets.find(({ kind }: { kind: string }) => kind === 'running-worker');
}

it('takes an instruction only from a person who sees the Task and may run work in it', async () => {
  const { outsider, owner } = seed.team;
  const task = await runningTask();
  const asked = delivered().length;
  const [hidden, missing] = [
    await steer(task, 'From outside', randomUUID(), outsider),
    await steer({ ...task, turnId: allocateEntityId('tu') }, 'To nobody'),
  ];
  expect([403, 404]).toContain(hidden.status);
  expect(missing.status).toBe(404);
  expect(delivered()).toHaveLength(asked);
  accepted(await (await workerTurn(host, task)).finish());
  await endOfTask(core, host, task, owner);
});

describe('one instruction on its way', () => {
  it('is shared by the same request, keeps every other one out, and gets its result before the Turn ends', async () => {
    const { owner } = seed.team;
    const task = await runningTask();
    expect(await runningWorker(task, owner)).toMatchObject({
      activeTurnId: task.turnId,
      steerAvailability: 'available',
      steerUnavailableReason: null,
    });

    const release = holdInstruction('Look at the tests');
    const requestId = randomUUID();
    const first = steer(task, 'Look at the tests', requestId);
    await expect.poll(delivered).toContain('Look at the tests');
    const repeat = steer(task, 'Look at the tests', requestId);
    expect(await steer(task, 'Look at the docs', requestId)).toMatchObject(
      refusedAs('idempotency_key_conflict')
    );
    expect(await steer(task, 'Look at the docs')).toMatchObject(refusedAs('steer_busy'));
    expect(await runningWorker(task, owner)).toMatchObject({
      steerAvailability: 'busy',
      steerUnavailableReason: 'steer_busy',
    });

    // The Worker ends its Turn while Core still waits for the answer to the instruction.
    const turn = await workerTurn(host, task);
    turn.say('The work is done.');
    accepted(await turn.finish());
    release();
    expect(await first).toMatchObject(TAKEN);
    expect(await repeat).toMatchObject(TAKEN);
    const { status, items } = await endOfTask(core, host, task, owner);
    expect(status).toBe('completed');
    expect(items).toContainEqual(
      expect.objectContaining({ type: 'user-message', text: 'Look at the tests' })
    );
    expect(delivered().filter((text) => text.startsWith('Look at'))).toEqual(['Look at the tests']);

    // The result outlives the Turn, and the ended Turn takes nothing new.
    expect(await steer(task, 'Look at the tests', requestId)).toMatchObject(TAKEN);
    expect(await steer(task, 'Too late')).toMatchObject(refusedAs('steer_target_stale'));
    expect(await runningWorker(task, owner)).toBeUndefined();
  });

  it('is taken back when the Turn is stopped before the Worker fetched it', async () => {
    const { owner } = seed.team;
    const task = await runningTask();
    const { workspaceId, threadId, turnId } = task;
    // A Host that lost its connection fetches no command for a while.
    await host.disconnect();
    const waiting = steer(task, 'Never sent');
    await expect
      .poll(async () => (await runningWorker(task, owner))?.steerAvailability)
      .toBe('busy');
    const stopping = core.call('turn.interrupt', { workspaceId, threadId, turnId }, owner.session);
    expect(await waiting).toMatchObject(refusedAs('steer_target_stale'));
    await host.connect();
    ok(await stopping);
    // The Harness still takes the commands that follow the one that Core took back.
    await expect
      .poll(() => host.commands.some(({ operation }) => operation === 'turn.interrupt'))
      .toBe(true);
    accepted(await (await workerTurn(host, task)).finish(CANCELLED));
    expect((await endOfTask(core, host, task, owner)).status).toBe('interrupted');
    expect(delivered()).not.toContain('Never sent');
  });
});
