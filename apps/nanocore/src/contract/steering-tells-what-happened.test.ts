// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Core, disposeCores, startCore } from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  type HarnessAnswer,
  type OutsideHost,
  openWorkers,
  readTask,
  seedWorkers,
  startTask,
  type WorkerSeed,
  type WorkerTask,
  wordsOf,
  workerTurn,
} from '../test-support/outside-host.js';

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

/** Sends one instruction to the running Turn; a lost connection gives no reply. */
function steer(core: Core, task: WorkerTask, input: string, requestId: string) {
  return core
    .call('task.steer', { ...task, input }, seed.team.owner.session, requestId)
    .catch(() => undefined);
}

/** The instructions that reached the Worker, in their order. */
const delivered = (host: OutsideHost) =>
  host.commands
    .filter(({ operation }) => operation === 'turn.steer')
    .map(({ body }) => wordsOf(body.input));

async function openRunningTask() {
  const { workspaceId, owner } = seed.team;
  const { core, host } = await openWorkers(seed);
  host.worker = (turn) => turn.start();
  const task = await startTask(core, workspaceId, owner);
  await workerTurn(host, task);
  await expect
    .poll(async () => (await readTask(core, task, owner)).status, { timeout: 20_000 })
    .toBe('running');
  return { core, host, task };
}

describe('an instruction to a running Worker', () => {
  it('is reported as the Worker took it, keeps that result, and is delivered once', async () => {
    // A-FLT-59, A-FLT-60
    const { core, host, task } = await openRunningTask();
    const cases: [string, HarnessAnswer | undefined, object][] = [
      ['Accepted words', undefined, { status: 200, body: { delivery: 'accepted' } }],
      [
        'Refused words',
        { disposition: 'refused', body: { reasonCode: 'busy' } },
        { status: 409, body: { code: 'steer_busy' } },
      ],
      [
        'Words with an unknown end',
        { disposition: 'unknown', body: { reasonCode: 'outcome_unknown' } },
        { status: 409, body: { code: 'steer_outcome_unknown' } },
      ],
    ];
    for (const [input, answer, expected] of cases) {
      const requestId = randomUUID();
      host.answer = ({ operation }) => (operation === 'turn.steer' ? answer : undefined);
      expect(await steer(core, task, input, requestId)).toMatchObject(expected);
      expect(await steer(core, task, input, requestId)).toMatchObject(expected);
    }
    expect(delivered(host)).toEqual(cases.map(([input]) => input));
    // The person keeps every instruction in the Thread, whatever became of it.
    const { items } = await readTask(core, task, seed.team.owner);
    expect(items.map(({ text }: { text?: string }) => text)).toEqual(
      expect.arrayContaining(cases.map(([input]) => input))
    );
  });

  it('keeps its result through a crash; one that was on its way needs an inspection and is not sent again', async () => {
    // A-FLT-2, A-FLT-59, A-FLT-60; A-PRT-106: nothing proves what became of the second one.
    const { core, host, task } = await openRunningTask();
    const [accepted, open] = [randomUUID(), randomUUID()];
    expect(await steer(core, task, 'Accepted words', accepted)).toMatchObject({ status: 200 });
    let answer: (value: HarnessAnswer) => void = () => {};
    const never = new Promise<HarnessAnswer>((resolve) => {
      answer = resolve;
    });
    host.answer = ({ operation }) => (operation === 'turn.steer' ? never : undefined);
    const lost = steer(core, task, 'Words on their way', open);
    await expect.poll(() => delivered(host).length).toBe(2);
    await core.kill();
    expect(await lost).toBeUndefined();
    const gone = host.disconnect();
    answer({ disposition: 'unknown', body: { reasonCode: 'outcome_unknown' } });
    await gone;

    const next = await startCore({ dataRoot: core.dataRoot, mode: 'server', identified: true });
    await host.connect();
    expect(await steer(next, task, 'Accepted words', accepted)).toMatchObject({
      status: 200,
      body: { delivery: 'accepted' },
    });
    for (const words of ['Words on their way', 'Other words'])
      expect(await steer(next, task, words, open)).toMatchObject({
        status: 409,
        body: { code: 'recovery_required' },
      });
    // Wait until the restarted Core settles the interrupted Turn and delivers a fresh instruction on the reconnected Host.
    await expect
      .poll(async () => (await readTask(next, task, seed.team.owner)).status, { timeout: 20_000 })
      .toBe('interrupted');
    host.answer = () => undefined;
    const followUp = await startTask(next, seed.team.workspaceId, seed.team.owner);
    await workerTurn(host, followUp);
    expect(await steer(next, followUp, 'Fresh words', randomUUID())).toMatchObject({
      status: 200,
      body: { delivery: 'accepted' },
    });
    expect(host.failure).toBeUndefined();
    expect(delivered(host)).toEqual(['Accepted words', 'Words on their way', 'Fresh words']);
  });
});
