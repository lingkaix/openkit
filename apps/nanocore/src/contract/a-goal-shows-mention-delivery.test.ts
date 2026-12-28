// openkit-test-platform: posix
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import { disposeCores, ok, stopCores } from '../test-support/core-process.js';
import { dispatchFor, openGoal, patient } from '../test-support/goal-work.js';
import { restrictThread } from '../test-support/governed-change.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  accepted,
  seedWorkers,
  WORKER_AGENT,
  type WorkerSeed,
} from '../test-support/outside-host.js';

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
it('goal-board-to-accepted-result / A-WRK-20: a role mention waits through restart and shows the actual receiver only to its readers', async () => {
  const goal = await openGoal(seed, provider, idle);
  const {
    cards: [card],
  } = await goal.selectCard('Map');
  const mention = { kind: 'card-role', cardId: card.cardId, role: 'reviewer' };
  const body = 'Include a scale on the map.';
  const member = goal.as(seed.team.member);
  const readSender = async () => ok(await member('goal.read', goal.address));
  ok(
    await member('goal.entry.add', {
      ...goal.address,
      entry: {
        goalId: goal.address.goalId,
        kind: 'note',
        cardId: card.cardId,
        cardRevision: card.revision,
        body,
        mentions: [mention, mention],
      },
    })
  );
  const source = (await goal.items(goal.address.threadId)).find(
    (item: { goalEntry?: { body: string } }) => item.goalEntry?.body === body
  );
  const waiting = [{ itemId: source.id, mention, state: 'waiting' }];
  expect((await readSender()).mentionDeliveries).toEqual(waiting);
  await goal.host.disconnect();
  await goal.crash();
  await goal.restart();
  await goal.host.connect();
  expect((await readSender()).mentionDeliveries).toEqual(waiting);
  goal.follow(({ record, results }) =>
    record.tasks.length || results.length
      ? idle()
      : dispatchFor(record, 'Draw the map.', { cardId: card.cardId, cardRevision: card.revision })
  );
  await goal.selectCard('Index');
  const author = await goal.worker();
  goal.follow(idle);
  expect(author.input).not.toContain(body);
  author.say('The map is ready for review.');
  accepted(await author.finish());
  const delivery = await goal.shows(
    'delivered map',
    ({ tasks }) =>
      tasks
        .find((task: { threadId: string }) => task.threadId === author.lineage.threadId)
        ?.turns.at(-1)?.delivery
  );
  expect((await readSender()).mentionDeliveries).toEqual(waiting);
  goal.follow(({ record, results }) =>
    results.length || record.tasks.length > 1
      ? idle()
      : dispatchFor(record, 'Check the map.', {
          cardId: card.cardId,
          cardRevision: card.revision,
          role: 'reviewer',
          deliveryItemId: delivery.itemId,
        })
  );
  await goal.selectCard('Review checklist');
  const worker = await goal.worker([author]);
  expect(worker.input.split(body)).toHaveLength(2);
  expect((await readSender()).mentionDeliveries).toEqual(waiting);
  accepted(await worker.consume(worker.input));
  const received = [
    { itemId: source.id, mention, state: 'received', recipientAgentId: WORKER_AGENT },
  ];
  await expect.poll(async () => (await readSender()).mentionDeliveries, patient).toEqual(received);
  expect((await goal.read()).mentionDeliveries ?? []).toEqual([]);
  await restrictThread(goal.core(), goal.workspaceId, seed.team.owner, {
    target: worker.lineage.threadId,
    readers: [seed.team.owner],
  });
  expect((await readSender()).mentionDeliveries).toEqual([
    { itemId: source.id, mention, state: 'received' },
  ]);
  expect((await goal.read()).mentionDeliveries ?? []).toEqual([]);
}, 180_000);
