// openkit-test-platform: posix
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import { disposeCores, ok, stopCores } from '../test-support/core-process.js';
import { openGoal } from '../test-support/goal-work.js';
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
it('goal-board-to-accepted-result: selecting a child cannot put an unadmitted proposal in its start context', async () => {
  const goal = await openGoal(seed, provider, idle);
  const {
    cards: [parent],
  } = await goal.selectCard('Unreviewed outline', { disposition: 'proposed' });
  const child = {
    ...goal.address,
    description: 'Map',
    disposition: 'selected',
    parentCardId: parent.cardId,
  };
  expect(await goal.call('goal.card.create', child)).toMatchObject({
    body: { code: 'invalid_request' },
  });
  expect((await goal.read()).cards).toEqual([parent]);
  ok(
    await goal.call('goal.card.edit', {
      ...goal.address,
      cardId: parent.cardId,
      expectedRevision: parent.revision,
      description: parent.description,
      disposition: 'backlog',
    })
  );
  expect(ok(await goal.call('goal.card.create', child)).cards).toHaveLength(2);
}, 120_000);
