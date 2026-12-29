// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import { disposeCores, ok, stopCores } from '../test-support/core-process.js';
import {
  dispatchFor,
  type OpenGoal,
  openGoal,
  patient,
  toolResource,
} from '../test-support/goal-work.js';
import { restrictThread } from '../test-support/governed-change.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import { seedWorkers, WORKER_AGENT, type WorkerSeed } from '../test-support/outside-host.js';
import { useTool } from '../test-support/worker-tools.js';
import { shutdownCoreStorageClient } from './core-write-entry.js';
import { withReadOnlySqliteCopy } from './test-support/read-sqlite-copy.js';
import { workspaceTarget } from './workspace-target.js';

let seed: WorkerSeed;
let provider: ModelProvider;
beforeAll(async () => {
  provider = await startModelProvider();
  seed = await seedWorkers(provider);
}, 300_000);
afterEach(async () => {
  provider.settle('lose');
  await stopCores();
});
afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

const tool = 'work_goal_entry_add';

async function drawingMaps() {
  const { owner, workspaceId } = seed.team;
  const resources = [toolResource(workspaceId, tool)];
  const goal = await openGoal(
    seed,
    provider,
    ({ record, results }) =>
      results.length || record.tasks.length
        ? { text: 'Assigned.', hold: true }
        : dispatchFor(record, 'Draw the maps', {}, resources),
    owner,
    { resources }
  );
  const {
    cards: [card],
  } = await goal.selectCard('Draw the maps');
  const worker = await goal.worker();
  await expect.poll(provider.waiting, patient).toBe(1);
  const { threadId, turnId } = worker.lineage;
  async function post(fields: { kind: string; body: string; [key: string]: unknown }) {
    const entry = {
      goalId: goal.address.goalId,
      cardId: card.cardId,
      cardRevision: card.revision,
      ...fields,
    };
    expect(await useTool(worker, tool, { requestId: randomUUID(), entry })).not.toHaveProperty(
      'code'
    );
    const matches = (await goal.items(threadId)).filter(
      (item: { goalEntry?: { body?: string } }) => item.goalEntry?.body === fields.body
    );
    expect(matches).toMatchObject([
      { turnId, goalEntry: { ...entry, author: { kind: 'agent', id: WORKER_AGENT } } },
    ]);
    return matches[0].id as string;
  }
  return { goal, post, threadId };
}

async function completedAnswer(goal: OpenGoal, text: string) {
  const { threadId } = goal.address;
  const last = async () => (await goal.items(threadId)).at(-1);
  await expect
    .poll(last, patient)
    .toMatchObject({ type: 'assistant-message', text, status: 'completed' });
  const { turnId } = await last();
  await expect
    .poll(async () => (await goal.turn(threadId, turnId)).status, patient)
    .toBe('completed');
  return turnId;
}

const mention = {
  kind: 'note',
  body: 'Which route needs a legend?',
  mentions: [{ kind: 'goal-holder' }],
};

it('A-WRK-20: the next work wake delivers a Worker report and mention together once across restart', async () => {
  const { goal, post } = await drawingMaps();
  const decision = {
    kind: 'decision',
    scope: 'card',
    body: 'Use the ferry route.',
    rationale: 'The bridge is closed.',
    replacesItemId: null,
  };
  const reportId = await post(decision);
  const mentionId = await post(mention);
  const batches: unknown[][] = [];
  goal.follow(({ record }) => {
    batches.push(record.deliveredMessages ?? []);
    return { text: `Read batch ${batches.length}` };
  });
  // Both entries are durable while the assigning Turn is still busy.
  await goal.crash();
  await goal.restart();
  const turnId = await completedAnswer(goal, 'Read batch 1');
  const expected = [
    { kind: 'report', id: reportId, body: decision.body },
    { kind: 'mention', id: mentionId, body: mention.body },
  ];
  expect(batches[0]).toHaveLength(2);
  for (const { kind, id, body } of expected) {
    expect(batches[0]).toContainEqual(
      expect.objectContaining({
        occurrenceId: `${kind}:${id}:goal-holder`,
        source: expect.objectContaining({ kind, sourceRef: `item:${id}` }),
        contentText: body,
      })
    );
  }
  expect(await goal.items(goal.address.threadId)).toContainEqual(
    expect.objectContaining({
      turnId,
      goalWakeTick: expect.objectContaining({ goalId: goal.address.goalId }),
    })
  );
  await goal.selectCard('Check the captions');
  await completedAnswer(goal, 'Read batch 2');
  expect(batches.slice(1).flat()).toEqual([]);
}, 180_000);

it('A-WRK-20: a Worker measurement alone starts no Coordinator Turn', async () => {
  const { goal, post } = await drawingMaps();
  // The dispatch can itself schedule work. Drain that and a known board change first.
  await goal.selectCard('Check the index');
  goal.follow(() => ({ text: 'Index noted.' }));
  provider.settle('complete');
  await completedAnswer(goal, 'Index noted.');
  const requests: unknown[] = [];
  goal.follow(({ record }) => {
    requests.push(record.deliveredMessages);
    return { text: 'Read the note.' };
  });
  const wakes = async () =>
    (await goal.items(goal.address.threadId)).filter(
      (item: { goalWakeTick?: unknown }) => item.goalWakeTick
    );
  const before = await wakes();
  expect(before.length).toBeGreaterThan(0);
  await post({
    kind: 'measurement',
    body: 'Coast surveyed.',
    metric: 'Distance',
    value: 12,
    unit: 'km',
  });
  const { goal: current } = await goal.read();
  expect(current.changeRevision).toBeGreaterThan(0);
  expect(current.consideredRevision).toBe(current.changeRevision);
  expect(await wakes()).toEqual(before);
  expect(requests).toHaveLength(0);
  const mentionId = await post(mention);
  await completedAnswer(goal, 'Read the note.');
  expect(requests).toMatchObject([
    [{ occurrenceId: `mention:${mentionId}:goal-holder`, contentText: mention.body }],
  ]);
  expect(await wakes()).toHaveLength(before.length + 1);
}, 180_000);

it('A-MED-27: a person sees the addressed note only with current access and gets no agent receipt', async () => {
  const { goal, post, threadId } = await drawingMaps();
  const { member, owner, workspaceId } = seed.team;
  const note = {
    kind: 'note',
    body: 'Check the coastal route before printing.',
    mentions: [{ kind: 'person', userId: member.userId }],
  };
  const id = await post(note);
  const control = await post(mention);
  const read = () => goal.as(member)('thread.items', { threadId });
  const addressed = expect.objectContaining({ id, goalEntry: expect.objectContaining(note) });
  expect(ok(await read()).items).toContainEqual(addressed);
  await restrictThread(goal.core(), workspaceId, owner, { target: threadId, readers: [owner] });
  const refused = await read();
  expect([403, 404]).toContain(refused.status);
  expect(JSON.stringify(refused.body)).not.toContain(note.body);
  expect(JSON.stringify(refused.body)).not.toContain(id);
  expect(await goal.items(threadId)).toContainEqual(addressed);

  // A person has no agent occurrence ID. Check by source, with a real agent mention as control.
  const { dataRoot } = goal.core();
  await goal.host.disconnect();
  await goal.core().stop();
  try {
    const target = await workspaceTarget(dataRoot, workspaceId, { access: 'read' });
    withReadOnlySqliteCopy(target.dbPath, (db) => {
      const receipts = db.prepare(
        "SELECT occurrence_id FROM agent_deliveries WHERE json_extract(payload_json, '$.source.sourceRef') = ?"
      );
      expect(receipts.all(`item:${control}`)).toEqual([
        { occurrence_id: `mention:${control}:goal-holder` },
      ]);
      expect(receipts.all(`item:${id}`)).toEqual([]);
    });
  } finally {
    await shutdownCoreStorageClient(dataRoot);
  }
}, 180_000);
