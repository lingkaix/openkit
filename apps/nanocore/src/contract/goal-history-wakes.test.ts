// openkit-test-platform: posix
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import { disposeCores, ok, stopCores } from '../test-support/core-process.js';
import { dispatchFor, type OpenGoal, openGoal, patient } from '../test-support/goal-work.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import { seedWorkers, type WorkerSeed } from '../test-support/outside-host.js';

let provider: ModelProvider;
let seed: WorkerSeed;

beforeAll(async () => {
  provider = await startModelProvider();
  seed = await seedWorkers(provider);
}, 180_000);

afterEach(async () => {
  provider.settle('lose');
  await stopCores();
});

afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

interface Wake {
  readonly id: string;
  readonly turnId: string;
  readonly goalWakeTick?: { readonly goalId: string; readonly reasons: string[] };
}

async function wakes(goal: OpenGoal, reason?: string): Promise<Wake[]> {
  const items: Wake[] = await goal.items(goal.address.threadId);
  return items.filter(
    ({ goalWakeTick: tick }) =>
      tick?.goalId === goal.address.goalId && (!reason || tick.reasons.includes(reason))
  );
}

async function pause(goal: OpenGoal) {
  const { changeRevision } = (await goal.read()).goal;
  ok(
    await goal.call('goal.pause', {
      ...goal.address,
      expectedRevision: changeRevision,
      reason: 'Review the work before dispatch.',
    })
  );
}

async function resume(goal: OpenGoal) {
  const { changeRevision } = (await goal.read()).goal;
  ok(await goal.call('goal.resume', { ...goal.address, expectedRevision: changeRevision }));
}

it('A-WRK-20: a pause wins against an in-flight dispatch and preserves the child admitted after resume', async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const goal = await openGoal(seed, provider, async ({ record, results }) => {
    if (record.tasks.length || results.length) return { text: 'Waiting.' };
    entered.resolve();
    await release.promise;
    return dispatchFor(record, 'Write the file.');
  });
  await goal.selectCard();
  try {
    await entered.promise;
    await pause(goal);
  } finally {
    release.resolve();
  }
  const assigning = (await wakes(goal)).at(-1)!;
  await expect
    .poll(
      async () => (await goal.turn(goal.address.threadId, assigning.turnId)).completedAt,
      patient
    )
    .toBeTruthy();
  expect((await goal.read()).tasks).toEqual([]);
  expect(goal.host.turns).toHaveLength(0);

  await resume(goal);
  const worker = await goal.worker();
  const { threadId, turnId } = worker.lineage;
  await expect
    .poll(async () => (await goal.turn(threadId, turnId)).status, patient)
    .toBe('running');
  await pause(goal);
  expect((await goal.read()).tasks).toMatchObject([{ threadId }]);
  expect((await goal.turn(threadId, turnId)).status).toBe('running');
  await resume(goal);
  expect((await goal.read()).tasks).toMatchObject([{ threadId }]);
  expect(goal.host.turns.map((turn) => turn.lineage.turnId)).toEqual([turnId]);
}, 150_000);

it('A-WRK-21: the end of the only Worker wakes its Goal once and keeps the exact Turn after restart', async () => {
  const goal = await openGoal(seed, provider, ({ record, results }) =>
    record.tasks.length || results.length
      ? { text: 'Waiting for the file.' }
      : dispatchFor(record, 'Write the file.')
  );
  await goal.selectCard();
  const worker = await goal.worker();
  const { threadId, turnId } = worker.lineage;
  await expect
    .poll(async () => (await goal.turn(threadId, turnId)).status, patient)
    .toBe('running');
  expect(await wakes(goal, 'worker_ended_or_restarted')).toEqual([]);
  await worker.finish();
  await expect
    .poll(async () => (await goal.turn(threadId, turnId)).completedAt, patient)
    .toBeTruthy();
  const matching = () => wakes(goal, 'worker_ended_or_restarted');
  await expect.poll(matching, patient).toHaveLength(1);
  const [wake] = await matching();
  await expect
    .poll(async () => (await goal.turn(goal.address.threadId, wake!.turnId)).status, patient)
    .toBe('completed');
  await goal.crash();
  await goal.restart();
  expect(await matching()).toEqual([wake]);
  expect((await goal.turn(threadId, turnId)).completedAt).toBeTruthy();
  expect((await goal.read()).tasks).toMatchObject([{ threadId }]);
}, 180_000);

it('A-WRK-21: the observed Goal wakes once for its overdue card across restart', async () => {
  const goal = await openGoal(seed, provider, () => ({ text: 'No work to dispatch.' }));
  const dueAt = new Date(Date.now() + 10_000).toISOString();
  const {
    cards: [card],
  } = await goal.selectCard('Review by the deadline', { dueAt });
  const matching = () => wakes(goal, `card_overdue:${card.cardId}`);
  expect(Date.now()).toBeLessThan(Date.parse(dueAt));
  expect(await matching()).toEqual([]);
  await expect.poll(matching, patient).toHaveLength(1);
  const [wake] = await matching();
  const settled = async () => goal.turn(goal.address.threadId, wake!.turnId);
  await expect.poll(async () => (await settled()).status, patient).toBe('completed');
  expect(Date.parse((await settled()).startedAt)).toBeGreaterThanOrEqual(Date.parse(dueAt));
  await goal.crash();
  await goal.restart();
  expect(await matching()).toEqual([wake]);
  expect((await settled()).status).toBe('completed');
}, 120_000);
