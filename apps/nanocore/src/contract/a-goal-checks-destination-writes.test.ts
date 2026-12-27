// openkit-test-platform: posix
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import { disposeCores, ok, startCore, stopCores } from '../test-support/core-process.js';
import { dispatchFor, openGoal } from '../test-support/goal-work.js';
import { restrictThread } from '../test-support/governed-change.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import { seedWorkers, type WorkerSeed } from '../test-support/outside-host.js';
import { copyTeam } from '../test-support/stopped-team.js';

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

it('A-POL-53: a member may read the origin but cannot publish a Goal handoff there', async () => {
  const { workspaceId, dataRoot, owner, member: reader } = await copyTeam();
  const core = await startCore({ dataRoot, mode: 'server', identified: true });
  const member = (name: string, body: object) =>
    core.call(name, { workspaceId, ...body }, reader.session);
  const originThreadId = await restrictThread(core, workspaceId, owner, { readers: [reader] });
  const items = async () => ok(await member('thread.items', { threadId: originThreadId })).items;
  expect(await items()).toHaveLength(0);
  const response = await member('goal.create', { originThreadId, intent: 'Build an itinerary' });
  expect.soft(response.status).toBe(404);
  expect.soft(response.body.code).toBe('not_found');
  expect(await items()).toHaveLength(0);
  ok(await member('goal.create', { intent: 'Build an itinerary' }));
}, 120_000);

it('A-POL-53: a Task reader who can post to the Goal cannot add a note in the Task', async () => {
  const goal = await openGoal(seed, provider, ({ record, results }) =>
    record.tasks.length || results.length ? idle() : dispatchFor(record, 'Draw the map.')
  );
  const {
    cards: [card],
  } = await goal.selectCard('Map');
  const worker = await goal.worker();
  const targetThreadId = worker.lineage.threadId;
  const member = goal.as(seed.team.member);
  const entry = {
    kind: 'note',
    goalId: goal.address.goalId,
    cardId: card.cardId,
    cardRevision: card.revision,
    body: 'Use a large scale.',
  };
  await restrictThread(goal.core(), goal.workspaceId, seed.team.owner, {
    target: targetThreadId,
    readers: [seed.team.owner, seed.team.member],
  });
  const notes = async () =>
    ok(await member('thread.items', { threadId: targetThreadId })).items.filter(
      (item: { goalEntry?: { body: string } }) => item.goalEntry?.body === entry.body
    );
  expect(await notes()).toHaveLength(0);
  const response = await member('goal.entry.add', { ...goal.address, targetThreadId, entry });
  expect.soft(response.status).toBe(404);
  expect.soft(response.body.code).toBe('not_found');
  expect(await notes()).toHaveLength(0);
  ok(await member('goal.entry.add', { ...goal.address, entry }));
}, 120_000);
