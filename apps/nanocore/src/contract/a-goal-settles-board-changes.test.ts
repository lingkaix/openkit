// openkit-test-platform: posix
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import { disposeCores, ok, stopCores } from '../test-support/core-process.js';
import {
  type CoordinatorView,
  dispatchFor,
  type OpenGoal,
  openGoal,
  patient,
} from '../test-support/goal-work.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import { seedWorkers, type WorkerSeed } from '../test-support/outside-host.js';

let provider: ModelProvider;
let seed: WorkerSeed;
beforeAll(async () => {
  provider = await startModelProvider();
  seed = await seedWorkers(provider);
}, 300_000);
afterEach(async () => {
  await stopCores();
});
afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

const idle = () => ({ text: 'Waiting for instructions.' });
const assign = ({ record, results }: CoordinatorView) =>
  record.tasks.length || results.length ? idle() : dispatchFor(record, 'Draw the map.');
const change = (goal: OpenGoal, operations: object[]) =>
  goal.call('goal.change.propose', {
    ...goal.address,
    summary: 'Revise the map',
    applyDirectly: true,
    operations,
  });

async function drawing() {
  const goal = await openGoal(seed, provider, assign);
  const {
    cards: [source],
  } = await goal.selectCard('Map');
  await goal.worker();
  const basis = { cardId: source.cardId, expectedRevision: source.revision };
  return { goal, source, basis };
}

it('goal-board-to-accepted-result: a cut must rewire dependents before interrupting a live Task', async () => {
  const { goal, source, basis } = await drawing();
  await goal.selectCard('Index', { dependsOn: [source.cardId] });
  const before = await goal.read();
  expect(
    await change(goal, [{ op: 'card.cut', ...basis, reason: 'No longer needed' }])
  ).toMatchObject({ body: { code: 'invalid_request' } });
  const after = await goal.read();
  expect(after.cards).toEqual(before.cards);
  expect(after.tasks).toEqual(before.tasks);
}, 120_000);

it('goal-board-to-accepted-result: after restart a live replacement finishes stopping without becoming a cut', async () => {
  const { goal, source, basis } = await drawing();
  const { cards } = await goal.selectCard('New map');
  const successor = cards.find((card: { cardId: string }) => card.cardId !== source.cardId);
  const replacement = {
    op: 'card.replace',
    sources: [basis],
    replacementCardIds: [successor.cardId],
  };
  const original = (view: { cards: { cardId: string; revision: number; stopping: unknown }[] }) =>
    view.cards.find((card) => card.cardId === source.cardId)!;
  expect(original(ok(await change(goal, [replacement])))).toMatchObject({
    replacedBy: [successor.cardId],
    stopping: expect.anything(),
  });
  await goal.crash();
  await goal.restart();
  // Only the Host can tell that the replaced work has stopped.
  await goal.host.connect();
  await expect.poll(async () => original(await goal.read()).stopping, patient).toBeNull();
  const settled = original(await goal.read());
  expect(settled).toMatchObject({
    disposition: source.disposition,
    replacedBy: [successor.cardId],
  });
  const archived = ok(
    await change(goal, [
      { op: 'card.archive', cardId: source.cardId, expectedRevision: settled.revision },
    ])
  );
  expect(original(archived)).toMatchObject({ archived: expect.anything() });
}, 180_000);
