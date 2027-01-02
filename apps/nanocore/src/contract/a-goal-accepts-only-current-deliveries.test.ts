// openkit-test-platform: posix
import { createHash, randomUUID } from 'node:crypto';
import { readFile, rename } from 'node:fs/promises';
import { basename, dirname } from 'node:path';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import { workerSessionInputPaths } from '@openkit/worker-protocol';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { disposeCores, ok, walkLiveTree } from '../test-support/core-process.js';
import {
  type CoordinatorView,
  dispatchFor,
  handIn,
  type OpenGoal,
  openGoal,
  patient,
  toolResource,
  workerDelegation,
} from '../test-support/goal-work.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  accepted,
  seedWorkers,
  type WorkerSeed,
  type WorkerTurn,
} from '../test-support/outside-host.js';
import { reportOf, SUBMIT, useTool } from '../test-support/worker-tools.js';

let provider: ModelProvider;
let seed: WorkerSeed;

beforeAll(async () => {
  provider = await startModelProvider();
  seed = await seedWorkers(provider);
}, 300_000);
afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

const idle = () => ({ text: 'Awaiting direction.' });
const result = 'goal.completion.accept';
type Card = { cardId: string; revision: number; requirementRevision: number; description: string };
type Delivery = { cardId: string; deliveryItemId: string; digest: string };

async function waitForRelease(goal: OpenGoal, worker: WorkerTurn) {
  await expect
    .poll(async () => {
      const { items } = ok(
        await goal.core().call('administration.cleanup-read', {}, seed.team.administrator.session)
      );
      return items.some(
        ({ target }: { target: { launchId?: string } }) =>
          target.launchId === worker.lineage.launchId
      );
    }, patient)
    .toBe(false);
}

/** Use one directed wake, not a dispatch loop that could retry a refused attempt. */
async function ask(
  goal: OpenGoal,
  action: (record: CoordinatorView['record']) => ReturnType<typeof dispatchFor>
) {
  const { changeRevision } = (await goal.read()).goal;
  let sent = false;
  const replies: unknown[] = [];
  goal.follow(({ record, results }) => {
    if (record.goal.changeRevision <= changeRevision) return idle();
    if (!sent && !results.length) {
      sent = true;
      return action(record);
    }
    if (sent && results.length) replies.push(results[0]);
    return idle();
  });
  ok(
    await goal.call('goal.entry.add', {
      ...goal.address,
      entry: {
        goalId: goal.address.goalId,
        kind: 'note',
        cardId: null,
        cardRevision: null,
        body: 'Consider the next instruction.',
      },
    })
  );
  await expect.poll(() => replies.length, patient).toBe(1);
  goal.follow(idle);
  return replies[0];
}

async function select(
  goal: OpenGoal,
  description: string,
  dependsOn: string[] = []
): Promise<Card> {
  const { cards } = await goal.selectCard(description, { dependsOn });
  return cards.find((card: Card) => card.description === description);
}

const dispatch = (goal: OpenGoal, card: Card, threadId?: string) =>
  ask(goal, (record) =>
    dispatchFor(record, card.description, {
      cardId: card.cardId,
      cardRevision: card.revision,
      ...(threadId ? { threadId } : {}),
    })
  );

/** The exact text comes from the author, the Item identity from the producing Turn, not the board. */
async function deliver(goal: OpenGoal, card: Card, text: string, previous?: WorkerTurn) {
  const seen = [...goal.host.turns];
  expect(await dispatch(goal, card, previous?.lineage.threadId)).not.toHaveProperty('code');
  const worker = await goal.worker(seen);
  const { threadId, turnId } = worker.lineage;
  if (previous) expect(threadId).toBe(previous.lineage.threadId);
  worker.say(text);
  accepted(await worker.finish());
  await goal.shows('the completed producing Turn', ({ tasks }) =>
    tasks
      .find((task: { threadId: string }) => task.threadId === threadId)
      ?.turns.some(
        (turn: { turnId: string; status: string }) =>
          turn.turnId === turnId && turn.status === 'completed'
      )
  );
  const item = (await goal.items(threadId)).find(
    (entry: { turnId: string; type: string }) =>
      entry.turnId === turnId && entry.type === 'assistant-message'
  );
  expect(item).toMatchObject({ turnId, text });
  const delivery: Delivery = {
    cardId: card.cardId,
    deliveryItemId: item.id,
    digest: `sha256:${sha256CanonicalJson(item)}`,
  };
  return { worker, delivery };
}

function verdict(
  goal: OpenGoal,
  card: Card,
  delivery: Delivery,
  outcome: 'accept' | 'request-changes'
) {
  return {
    kind: 'review',
    goalId: goal.address.goalId,
    cardId: card.cardId,
    cardRevision: card.revision,
    category: 'quality',
    outcome,
    deliveryItemId: delivery.deliveryItemId,
    deliveryDigest: delivery.digest,
    body: outcome === 'accept' ? 'Checked the wording.' : 'Please correct the wording.',
  };
}

function review(
  goal: OpenGoal,
  card: Card,
  delivery: Delivery,
  outcome: 'accept' | 'request-changes',
  requestId = randomUUID()
) {
  return goal.call(
    'goal.entry.add',
    { ...goal.address, entry: verdict(goal, card, delivery, outcome) },
    requestId
  );
}

const mismatch = { status: 409, body: { code: 'revision_conflict' } };

it('A-WRK-20: a late first verdict cannot accept an obsolete delivery even after restoring identical wording', async () => {
  const goal = await openGoal(seed, provider, idle);
  const card = await select(goal, 'Name the guide');
  const old = await deliver(goal, card, 'The coastal guide.');
  const edit = async (expectedRevision: number, description: string) =>
    ok(
      await goal.call('goal.card.edit', {
        ...goal.address,
        cardId: card.cardId,
        description,
        expectedRevision,
      })
    ).cards[0];
  await edit(card.revision, 'Name the inland guide');
  const current = await edit(card.revision + 1, card.description);
  expect(current.requirementRevision).toBe(card.requirementRevision + 2);
  const fresh = await deliver(goal, current, 'The coastal guide.');
  expect(fresh.delivery.deliveryItemId).not.toBe(old.delivery.deliveryItemId);
  expect(await review(goal, current, old.delivery, 'accept')).toMatchObject(mismatch);
  const stale = await goal.read();
  expect(stale.board.cardStates[card.cardId]).toMatchObject({ status: 'ready', returnCount: 0 });
  expect(stale.cards[0].acceptedDelivery).toBeNull();
  ok(await review(goal, current, fresh.delivery, 'accept'));
  expect((await goal.read()).board.cardStates[card.cardId].status).toBe('done');
}, 180_000);

it('A-WRK-15/A-WRK-20: an Agent cannot accept its own delivery through another reviewer Thread but a person can', async () => {
  const tool = 'work_goal_entry_add';
  const resource = toolResource(seed.team.workspaceId, tool);
  const goal = await openGoal(seed, provider, idle, seed.team.owner, {
    resources: [toolResource(seed.team.workspaceId), resource],
  });
  const card = await select(goal, 'Describe the route');
  const { worker, delivery } = await deliver(goal, card, 'Follow the coast.');
  expect(
    await ask(goal, (record) =>
      dispatchFor(
        record,
        'Check the route.',
        {
          cardId: card.cardId,
          cardRevision: card.revision,
          role: 'reviewer',
          deliveryItemId: delivery.deliveryItemId,
        },
        [resource]
      )
    )
  ).not.toHaveProperty('code');
  const reviewer = await goal.worker([worker]);
  expect(reviewer.lineage.threadId).not.toBe(worker.lineage.threadId);
  const target = { goalId: goal.address.goalId, cardId: card.cardId, cardRevision: card.revision };
  const add = (entry: object) =>
    useTool(reviewer, tool, { requestId: randomUUID(), entry: { ...target, ...entry } });
  expect(await add({ kind: 'note', body: 'I read the route.' })).not.toHaveProperty('code');
  const before = await goal.read();
  expect(before.tasks).toContainEqual(
    expect.objectContaining({
      threadId: reviewer.lineage.threadId,
      role: 'reviewer',
      deliveryItemId: delivery.deliveryItemId,
    })
  );
  expect(
    await add({
      kind: 'review',
      category: 'quality',
      outcome: 'accept',
      body: 'Checked the wording.',
      deliveryItemId: delivery.deliveryItemId,
      deliveryDigest: delivery.digest,
    })
  ).toMatchObject({ code: 'forbidden' });
  const after = await goal.read();
  expect(after.cards).toEqual(before.cards);
  expect(after.board.cardStates).toEqual(before.board.cardStates);
  expect(
    (await goal.items(reviewer.lineage.threadId)).filter(
      (item: { goalEntry?: { kind: string } }) => item.goalEntry?.kind === 'review'
    )
  ).toEqual([]);
  ok(await review(goal, card, delivery, 'accept'));
  expect((await goal.read()).board.cardStates[card.cardId].status).toBe('done');
  accepted(await reviewer.finish());
}, 180_000);

it.each([
  ['named card', 'accept', true],
  ['descendant', 'request-changes', true],
  ['sibling', 'accept', false],
  ['withdrawn delegation', 'request-changes', false],
  ['moved descendant', 'accept', false],
] as const)(
  'A-MED-27/A-WRK-20: the current delegation decides a Coordinator verdict on a %s',
  async (scenario, outcome, allowed) => {
    const goal = await openGoal(seed, provider, idle);
    const maps = await select(goal, 'Draw the maps');
    const notes = await select(goal, 'Write the notes');
    const child = (
      await goal.selectCard('Draw the coast', { parentCardId: maps.cardId })
    ).cards.find((card: Card) => card.description === 'Draw the coast') as Card;
    let card = scenario === 'named card' ? maps : scenario === 'sibling' ? notes : child;
    const { delivery } = await deliver(goal, card, 'The coast runs north.');
    const { goal: original } = await goal.read();
    const scope = {
      ...workerDelegation(goal.workspaceId, goal.address.goalId),
      rootCardId: maps.cardId,
    };
    const changed = ok(
      await goal.call('goal.intent.revise', {
        ...goal.address,
        intent: original.intent,
        expectedRevision: original.intentRevision,
        delegation: scenario === 'withdrawn delegation' ? null : scope,
      })
    );
    expect(changed.goal.intentHistory.at(-1).delegation?.source.rootCardId ?? null).toBe(
      scenario === 'withdrawn delegation' ? null : maps.cardId
    );
    if (scenario === 'moved descendant') {
      const moved = ok(
        await goal.call('goal.card.edit', {
          ...goal.address,
          cardId: child.cardId,
          expectedRevision: child.revision,
          description: child.description,
          parentCardId: notes.cardId,
        })
      );
      card = moved.cards.find((item: Card) => item.cardId === child.cardId);
      expect(card).toMatchObject({
        parentCardId: notes.cardId,
        requirementRevision: child.requirementRevision,
      });
      expect(moved.goal.intentHistory).toEqual(changed.goal.intentHistory);
    }

    const before = await goal.read();
    const turns = [...goal.host.turns];
    const entry = verdict(goal, card, delivery, outcome);
    const reply = await ask(goal, () => ({
      toolCalls: [{ name: 'goal_entry_add', arguments: { entry } }],
    }));
    const reviews = async () =>
      (await goal.items(goal.address.threadId)).filter(
        (item: { goalEntry?: { kind: string } }) => item.goalEntry?.kind === 'review'
      );
    if (!allowed) {
      const after = await goal.read();
      expect.soft(await reviews()).toHaveLength(0);
      expect.soft(after.cards).toEqual(before.cards);
      expect.soft(after.board.cardStates).toEqual(before.board.cardStates);
      expect.soft(after.tasks).toEqual(before.tasks);
      expect.soft(goal.host.turns).toEqual(turns);
      expect(reply).toMatchObject({ code: 'forbidden' });
      // The same delivery and verdict remain available to the responsible person.
      ok(await review(goal, card, delivery, outcome));
    }
    expect(await reviews()).toMatchObject([
      { goalEntry: { outcome, deliveryItemId: delivery.deliveryItemId } },
    ]);
    expect((await goal.read()).board.cardStates[card.cardId]).toMatchObject(
      outcome === 'accept' ? { status: 'done', returnCount: 0 } : { returnCount: 1 }
    );
  },
  180_000
);

it('A-WRK-16/A-WRK-18: a file-backed final answer supports review and indirect work; losing it blocks only its chain', async () => {
  const goal = await openGoal(seed, provider, idle);
  const source = await select(goal, 'List the soundings');
  const text = 'Depth in metres.\n'.padEnd(76_980, '7') + '\nFinal depth: 19.25.';
  expect(Buffer.byteLength(text)).toBe(77_000);
  const { delivery, worker } = await deliver(goal, source, text);
  const turn = (view: Awaited<ReturnType<OpenGoal['read']>>) =>
    view.tasks.find((task: { cardId: string }) => task.cardId === source.cardId).turns[0];
  const exact = { itemId: delivery.deliveryItemId, digest: delivery.digest, resultRefs: [] };
  expect(turn(await goal.read())).toMatchObject({ turnId: worker.lineage.turnId, delivery: exact });
  ok(await review(goal, source, delivery, 'accept'));
  const chart = await select(goal, 'Draw the chart', [source.cardId]);
  const drawn = await deliver(goal, chart, 'The last depth is 19.25 metres.');
  const root = workerSessionInputPaths(drawn.worker.lineage.launchId).contextRelativePath;
  const path = `context/${root}/sources/card-inputs/${delivery.deliveryItemId}.md`;
  expect(drawn.worker.place.files.get(path)?.equals(Buffer.from(text))).toBe(true);
  ok(await review(goal, chart, drawn.delivery, 'accept'));
  const guide = await select(goal, 'Write the pilot guide', [chart.cardId]);
  const written = await deliver(goal, guide, 'Consult the chart at the harbour entrance.');
  ok(await review(goal, guide, written.delivery, 'accept'));
  const sibling = await select(goal, 'Name the guide');
  const title = await deliver(goal, sibling, 'Harbour pilot.');
  ok(await review(goal, sibling, title.delivery, 'accept'));
  const before = await goal.read();
  for (const card of [source, chart, guide, sibling])
    expect(before.board.cardStates[card.cardId].status).toBe('done');
  expect(
    before.cards.find((card: Card) => card.cardId === source.cardId).acceptedDelivery
  ).toMatchObject({
    itemId: delivery.deliveryItemId,
    turnId: worker.lineage.turnId,
  });

  // Identify this answer by its authored bytes in the isolated Core, not by a database locator.
  const matches: string[] = [];
  for (const entry of await walkLiveTree(goal.core().dataRoot)) {
    if (
      entry.kind !== 'file' ||
      basename(dirname(entry.path)) !== 'sha256' ||
      !/^[a-f0-9]{64}$/.test(entry.name)
    )
      continue;
    const bytes = await readFile(entry.path);
    if (!bytes.includes(JSON.stringify(text)) || !bytes.includes(delivery.deliveryItemId)) continue;
    // Transcript events can embed the same answer. Only the Item itself is the delivery.
    const item = JSON.parse(bytes.toString('utf8'));
    if (
      item.id === delivery.deliveryItemId &&
      item.type === 'assistant-message' &&
      item.text === text
    )
      matches.push(entry.path);
  }
  expect(matches).toHaveLength(1);
  const file = matches[0]!;
  const aside = `${file}.${randomUUID()}`;
  await rename(file, aside);
  try {
    const broken = await goal.read();
    expect(turn(broken)).toMatchObject({ turnId: worker.lineage.turnId, deliveryUnreadable: true });
    expect(turn(broken)).not.toHaveProperty('delivery');
    expect(broken.board.cardStates[source.cardId]).toMatchObject({
      status: 'blocked',
      blockedReasons: ['delivery_unreadable'],
    });
    for (const card of [chart, guide])
      expect(broken.board.cardStates[card.cardId]).toMatchObject({
        status: 'blocked',
        upstreamChanged: true,
      });
    for (const card of [source, chart, guide])
      expect(
        broken.cards.find((row: Card) => row.cardId === card.cardId).acceptedDelivery
      ).toBeNull();
    expect(broken.board.cardStates[sibling.cardId]).toEqual(
      before.board.cardStates[sibling.cardId]
    );
  } finally {
    await rename(aside, file);
  }
  const restored = await goal.read();
  expect(turn(restored).delivery).toEqual(exact);
  expect(restored.board.cardStates).toEqual(before.board.cardStates);
}, 240_000);

it('A-WRK-16/A-WRK-18: each text dependency reaches its Worker and an edit invalidates the whole chain even after undo', async () => {
  const goal = await openGoal(seed, provider, idle);
  const first = await select(goal, 'Choose the route');
  const route = await deliver(goal, first, 'Use the coastal route at 06:15.');
  ok(await review(goal, first, route.delivery, 'accept'));
  const second = await select(goal, 'Plan stops', [first.cardId]);
  const stops = await deliver(goal, second, 'Stop at Beacon Point at 07:30.');
  ok(await review(goal, second, stops.delivery, 'accept'));
  const third = await select(goal, 'Publish the timetable', [second.cardId]);
  const timetable = await deliver(goal, third, 'The first stop is Beacon Point.');
  ok(await review(goal, third, timetable.delivery, 'accept'));
  const other = await select(goal, 'Name the guide');
  const title = await deliver(goal, other, 'The coast by road.');
  ok(await review(goal, other, title.delivery, 'accept'));
  const current = await goal.read();
  for (const [card, turn, source, text] of [
    [second, stops.worker, route.delivery, 'Use the coastal route at 06:15.'],
    [third, timetable.worker, stops.delivery, 'Stop at Beacon Point at 07:30.'],
  ] as const) {
    const root = workerSessionInputPaths(turn.lineage.launchId).contextRelativePath;
    expect(
      turn.place.files
        .get(`context/${root}/sources/card-inputs/${source.deliveryItemId}.md`)
        ?.toString('utf8')
    ).toBe(text);
    const task = current.tasks.find((task: { cardId: string }) => task.cardId === card.cardId);
    expect(task.turns).toMatchObject([
      {
        turnId: turn.lineage.turnId,
        attempt: {
          dependencies: [source],
          cardRevision: card.revision,
          requirementRevision: card.requirementRevision,
        },
      },
    ]);
  }
  for (const card of [first, second, third, other])
    expect(current.board.cardStates[card.cardId].status).toBe('done');
  const edit = async (expectedRevision: number, description: string) =>
    ok(
      await goal.call('goal.card.edit', {
        ...goal.address,
        cardId: first.cardId,
        description,
        expectedRevision,
      })
    );
  const same = await edit(first.revision, first.description);
  expect(same.cards).toEqual(current.cards);
  expect(same.board.cardStates).toEqual(current.board.cardStates);
  const changed = await edit(first.revision, 'Choose the inland route');
  const restored = await edit(first.revision + 1, first.description);
  for (const [index, view] of [changed, restored].entries()) {
    expect(view.cards.find((card: Card) => card.cardId === first.cardId)).toMatchObject({
      revision: first.revision + index + 1,
      requirementRevision: first.requirementRevision + index + 1,
    });
    for (const { cardId } of [second, third]) {
      expect(view.board.cardStates[cardId]).toMatchObject({
        upstreamChanged: true,
        status: 'blocked',
      });
    }
    expect(view.board.cardStates[other.cardId].status).toBe('done');
    expect(view.tasks).toEqual(current.tasks);
  }
  expect(await dispatch(goal, third)).toMatchObject({ code: 'goal_task_not_allowed' });
  expect(goal.host.turns).toHaveLength(4);

  // Restoring readiness is not the same as restoring acceptance of downstream results.
  const revised = restored.cards.find((card: Card) => card.cardId === first.cardId);
  const replacement = await deliver(goal, revised, 'Use the coastal route at 08:00.');
  ok(await review(goal, revised, replacement.delivery, 'accept'));
  const updated = await goal.read();
  expect(updated.board.cardStates[first.cardId].status).toBe('done');
  expect(updated.board.cardStates[second.cardId]).toMatchObject({
    status: 'ready',
    upstreamChanged: true,
  });
  expect(updated.board.cardStates[third.cardId]).toMatchObject({
    status: 'blocked',
    upstreamChanged: true,
  });
  const newStops = await deliver(goal, second, 'Stop at Beacon Point at 09:15.');
  const root = workerSessionInputPaths(newStops.worker.lineage.launchId).contextRelativePath;
  const sources = `context/${root}/sources/card-inputs/`;
  expect(
    newStops.worker.place.files
      .get(`${sources}${replacement.delivery.deliveryItemId}.md`)
      ?.toString('utf8')
  ).toBe('Use the coastal route at 08:00.');
  expect(newStops.worker.place.files.has(`${sources}${route.delivery.deliveryItemId}.md`)).toBe(
    false
  );
  ok(await review(goal, second, newStops.delivery, 'accept'));
  const after = await goal.read();
  expect(after.board.cardStates[third.cardId]).toMatchObject({
    status: 'ready',
    upstreamChanged: true,
  });
  expect(after.board.cardStates[other.cardId].status).toBe('done');
}, 240_000);

it('A-WRK-16/A-WRK-20: a repeated verdict consumes one return and a same-Thread continuation cannot bypass the human limit', async () => {
  const goal = await openGoal(seed, provider, idle);
  const limit = async (maxReturnsBeforeStop: number) => {
    const { goal: current } = await goal.read();
    ok(
      await goal.call('goal.settings.update', {
        ...goal.address,
        expectedRevision: current.changeRevision,
        settings: { ...current.settings, maxReturnsBeforeStop },
      })
    );
  };
  await limit(2);
  const card = await select(goal, 'Describe the route');
  const first = await deliver(goal, card, 'Draft one.');
  const wrong = { ...first.delivery, digest: `sha256:${'1'.repeat(64)}` };
  expect(await review(goal, card, wrong, 'accept')).toMatchObject(mismatch);
  const state = async () => (await goal.read()).board.cardStates[card.cardId];
  expect(await state()).toMatchObject({ returnCount: 0 });
  const requestId = randomUUID();
  ok(await review(goal, card, first.delivery, 'request-changes', requestId));
  ok(await review(goal, card, first.delivery, 'request-changes', requestId));
  expect(await review(goal, card, first.delivery, 'request-changes')).toMatchObject(mismatch);
  expect(await review(goal, card, first.delivery, 'accept')).toMatchObject(mismatch);
  expect(await state()).toMatchObject({ returnCount: 1, status: 'ready' });
  const next = await deliver(goal, card, 'Draft two.', first.worker);
  expect(await review(goal, card, first.delivery, 'accept')).toMatchObject(mismatch);
  expect(await state()).toMatchObject({ returnCount: 1, status: 'ready' });
  ok(await review(goal, card, next.delivery, 'request-changes'));
  expect(await state()).toMatchObject({ returnCount: 2, status: 'blocked' });
  const { threadId } = first.worker.lineage;
  const before = await goal.read();
  expect(before.tasks).toMatchObject([
    {
      threadId,
      taskSequence: 2,
      turns: [first, next].map(({ worker, delivery }, index) => ({
        turnId: worker.lineage.turnId,
        attempt: {
          taskSequence: index + 1,
          continuesTurnId: index ? first.worker.lineage.turnId : null,
        },
        delivery: { itemId: delivery.deliveryItemId, digest: delivery.digest, resultRefs: [] },
      })),
    },
  ]);
  for (const target of [threadId, undefined]) {
    expect(await dispatch(goal, card, target)).toMatchObject({ code: 'goal_task_not_allowed' });
    expect((await goal.read()).tasks).toEqual(before.tasks);
    expect(goal.host.turns).toHaveLength(2);
  }
  const [revised] = ok(
    await goal.call('goal.card.edit', {
      ...goal.address,
      cardId: card.cardId,
      expectedRevision: card.revision,
      description: 'Describe the coastal route',
    })
  ).cards;
  expect(revised.requirementRevision).toBe(card.requirementRevision + 1);
  expect(await state()).toMatchObject({ returnCount: 2, status: 'blocked' });
  expect(await dispatch(goal, revised)).toMatchObject({ code: 'goal_task_not_allowed' });
  expect(goal.host.turns).toHaveLength(2);
  await limit(3);
  expect(await state()).toMatchObject({ returnCount: 0, status: 'ready' });
  const final = await deliver(goal, revised, 'Follow the coast.', next.worker);
  ok(await review(goal, revised, final.delivery, 'accept'));
  expect(await state()).toMatchObject({ returnCount: 0, status: 'done' });
  expect(goal.host.turns).toHaveLength(3);
}, 240_000);

/** Writes to the Worker of one Thread as a person does in the Web app. */
async function writeTo(goal: OpenGoal, threadId: string, message: object) {
  const { targets } = ok(await goal.call('conversation.targets', { threadId }));
  const { targetRef } = targets.find((target: { targetRef: string }) =>
    target.targetRef.startsWith('running-worker:')
  );
  return goal.call('conversation.submit', { threadId, targetRef, artifactRefs: [], ...message });
}

/** One Turn of a Task as the board shows it, once its delivery is there. */
const delivered = (goal: OpenGoal, { lineage: { threadId, turnId } }: WorkerTurn) =>
  goal.shows('the delivery of one Turn', ({ tasks }) =>
    tasks
      .find((task: { threadId: string }) => task.threadId === threadId)
      ?.turns.find((turn: { turnId: string; delivery?: object }) =>
        turn.turnId === turnId ? turn.delivery : undefined
      )
  );

it('a file that a person sends back and a message to the Worker of a card become its next attempts', async () => {
  const goal = await openGoal(seed, provider, idle);
  const card = await select(goal, 'Describe the lighthouse');
  expect(await dispatch(goal, card)).not.toHaveProperty('code');
  const first = await goal.worker();
  const { artifactId } = await useTool(first, SUBMIT, reportOf(first));
  first.say('Draft one.');
  accepted(await first.finish());
  expect((await delivered(goal, first)).delivery.resultRefs).toMatchObject([{ artifactId }]);
  await waitForRelease(goal, first);

  const { threadId } = first.lineage;
  const { followUpTurnId } = ok(
    await goal.call('artifact.review.decide', {
      ...{ artifactId, artifactVersion: 1, decision: 'needs_refinement' },
      feedback: 'Say how high it is.',
    })
  );
  const second = await goal.worker([first]);
  expect(second.lineage).toMatchObject({ threadId, turnId: followUpTurnId });
  expect(second.input).toContain('Say how high it is.');
  second.say('It is 30 metres high.');
  accepted(await second.finish());
  // The Turn shows the file that came back, but it is its input and not a new result.
  expect((await delivered(goal, second)).delivery.resultRefs).toEqual([]);
  await waitForRelease(goal, second);

  ok(await writeTo(goal, threadId, { input: 'Name its builder too.' }));
  const third = await goal.worker([first, second]);
  expect(third.lineage.threadId).toBe(threadId);
  expect(third.input).toContain('Name its builder too.');
  third.say('Ada built it.');
  accepted(await third.finish());
  await delivered(goal, third);

  const turns = [first, second, third].map(({ lineage }) => lineage.turnId);
  expect((await goal.read()).tasks).toMatchObject([
    {
      ...{ threadId, cardId: card.cardId, taskSequence: 3 },
      turns: turns.map((turnId, index) => ({
        turnId,
        attempt: {
          ...{ role: 'worker', taskSequence: index + 1 },
          continuesTurnId: turns[index - 1] ?? null,
        },
      })),
    },
  ]);
}, 240_000);

it('the results of a card are the files that its Worker delivered, not a file that a person attached', async () => {
  const goal = await openGoal(seed, provider, idle);
  const card = await select(goal, 'Describe the harbour');
  const first = await deliver(goal, card, 'Draft one.');
  ok(await review(goal, card, first.delivery, 'request-changes'));
  await waitForRelease(goal, first.worker);

  const notes = Buffer.from('The harbour is closed in winter.');
  const attached = ok(
    await goal.call('artifact.import-inline', {
      title: 'Notes of the person',
      mediaType: 'text/plain',
      byteLength: notes.byteLength,
      contentDigest: `sha256:${createHash('sha256').update(notes).digest('hex')}`,
      contentBase64: notes.toString('base64'),
    })
  ).artifactId as string;
  const { threadId } = first.worker.lineage;
  ok(
    await writeTo(goal, threadId, {
      input: 'Use my notes.',
      artifactRefs: [{ artifactId: attached, artifactVersion: 1 }],
    })
  );
  const worker = await goal.worker([first.worker]);
  expect(worker.lineage.threadId).toBe(threadId);
  const { artifactId: made } = await useTool(worker, SUBMIT, reportOf(worker));
  worker.say('Draft two.');
  accepted(await worker.finish());

  const { turnId } = worker.lineage;
  const { delivery } = await delivered(goal, worker);
  // The Turn shows both files, so its references alone do not tell which one is a result.
  expect(
    (await goal.items(threadId))
      .filter(
        (item: { turnId: string; type: string }) =>
          item.turnId === turnId && item.type === 'artifact-reference'
      )
      .map(({ artifactId }: { artifactId: string }) => artifactId)
      .sort()
  ).toEqual([attached, made].sort());
  expect(delivery.resultRefs.map(({ artifactId }: { artifactId: string }) => artifactId)).toEqual([
    made,
  ]);
}, 240_000);

it('A-WRK-20: a person can continue one stopped card without changing the limit or releasing its sibling', async () => {
  const goal = await openGoal(seed, provider, idle);
  const update = async (continueCardId?: string) => {
    const { goal: current } = await goal.read();
    return goal.call('goal.settings.update', {
      ...goal.address,
      expectedRevision: current.changeRevision,
      settings: { ...current.settings, maxReturnsBeforeStop: 1 },
      ...(continueCardId ? { continueCardId } : {}),
    });
  };
  ok(await update());
  const maps = await select(goal, 'Draw maps');
  const index = await select(goal, 'Make the index');
  for (const card of [maps, index]) {
    const draft = await deliver(goal, card, `Draft: ${card.description}`);
    ok(await review(goal, card, draft.delivery, 'request-changes'));
  }
  ok(await update());
  const stopped = { status: 'blocked', returnCount: 1 };
  expect((await goal.read()).board.cardStates).toMatchObject({
    [maps.cardId]: stopped,
    [index.cardId]: stopped,
  });
  ok(await update(maps.cardId));
  expect(await goal.read()).toMatchObject({
    goal: { settings: { maxReturnsBeforeStop: 1 } },
    board: {
      cardStates: { [maps.cardId]: { status: 'ready', returnCount: 0 }, [index.cardId]: stopped },
    },
  });
  expect(await dispatch(goal, index)).toMatchObject({ code: 'goal_task_not_allowed' });
  expect(goal.host.turns).toHaveLength(2);
  const next = await deliver(goal, maps, 'Revised map.');
  ok(await review(goal, maps, next.delivery, 'request-changes'));
  expect((await goal.read()).board.cardStates).toMatchObject({
    [maps.cardId]: stopped,
    [index.cardId]: stopped,
  });
}, 240_000);

it('A-WRK-9/A-PRT-59: Core names accepted deliveries and outstanding cards and refuses a stale completion offer', async () => {
  const goal = await openGoal(seed, provider, idle);
  const card = await select(goal, 'Write the guide');
  const { delivery } = await deliver(goal, card, 'A guide to the coast.');
  ok(await review(goal, card, delivery, 'accept'));
  const open = await select(goal, 'Draw the map');
  const offer = async () => {
    expect(await ask(goal, (record) => handIn(record, delivery.deliveryItemId))).not.toHaveProperty(
      'code'
    );
    return goal.shows('a completion decision', ({ requests }) =>
      requests.find(
        (request: { operation: string; state: string }) =>
          request.operation === result && request.state === 'pending'
      )
    );
  };
  const pending = await offer();
  expect(pending.exactIntent.candidate.acceptedCards).toEqual([
    {
      cardId: card.cardId,
      cardRevision: card.revision,
      requirementRevision: card.requirementRevision,
      deliveryItemId: delivery.deliveryItemId,
    },
  ]);
  expect(pending.exactIntent.candidate.unresolvedWork).toEqual([
    expect.stringContaining(open.cardId),
  ]);
  ok(
    await goal.call('goal.card.edit', {
      ...goal.address,
      cardId: card.cardId,
      expectedRevision: card.revision,
      description: 'Write the inland guide',
    })
  );
  const decide = (pendingRequestId: string) =>
    goal.call(result, { ...goal.address, pendingRequestId, decision: 'granted' });
  expect(await decide(pending.requestId)).toMatchObject({
    status: 409,
    body: { code: 'goal_request_stale' },
  });
  expect((await goal.read()).goal.disposition).toBeNull();
  const fresh = await offer();
  expect(fresh.requestId).not.toBe(pending.requestId);
  expect(fresh.exactIntent.candidate.acceptedCards).toEqual([]);
  expect(fresh.exactIntent.candidate.unresolvedWork).toHaveLength(2);
  expect(fresh.exactIntent.candidate.unresolvedWork).toEqual(
    expect.arrayContaining([
      expect.stringContaining(card.cardId),
      expect.stringContaining(open.cardId),
    ])
  );
  const acceptedGoal = ok(await decide(fresh.requestId)).goal;
  expect(acceptedGoal.disposition).toMatchObject({ kind: 'accepted', actorId: goal.person.userId });
  expect(acceptedGoal.disposition.candidate).toEqual(fresh.exactIntent.candidate);
}, 180_000);

it('archives an accepted leaf card with an idle reusable Task (directly and via approved Gate), refuses work while archived, restores cleanly, never blocks Goal finish or cancel, and suppresses no_next_step on non-open Goals', async () => {
  // Finding 2 (A) + B #5 + Condition 4
  const goal = await openGoal(seed, provider, idle);
  const card = await select(goal, 'Chart the northern inlet');
  const { worker, delivery } = await deliver(goal, card, 'Northern inlet chart.');
  const idleTaskThreadId = worker.lineage.threadId;
  ok(await review(goal, card, delivery, 'accept'));

  // Reusable Task remains linked/Active while idle after delivery acceptance.
  const beforeArchive = await goal.read();
  const acceptedCard = beforeArchive.cards.find((c: Card) => c.cardId === card.cardId);
  expect(acceptedCard.archived).toBeNull();
  expect(beforeArchive.tasks).toEqual(
    expect.arrayContaining([expect.objectContaining({ threadId: idleTaskThreadId })])
  );

  await waitForRelease(goal, worker);

  // Direct card.archive succeeds (200) even though the accepted leaf retains its idle reusable Task.
  const archivedView = ok(
    await goal.call('goal.change.propose', {
      ...goal.address,
      summary: 'Archive finished inlet chart',
      applyDirectly: true,
      operations: [
        {
          op: 'card.archive',
          cardId: card.cardId,
          expectedRevision: acceptedCard.revision,
          reason: 'Completed and folded into archive.',
        },
      ],
    })
  );
  const archivedCard = archivedView.cards.find((c: Card) => c.cardId === card.cardId);
  expect(archivedCard.archived).toMatchObject({
    reason: 'Completed and folded into archive.',
    actorId: goal.person.userId,
    at: expect.any(String),
  });
  expect(archivedView.board.cardStates[card.cardId]).toMatchObject({
    status: 'done',
  });

  // Work dispatch (new or reusing the idle Task Thread) is refused while the card is archived.
  const turnsBefore = goal.host.turns.length;
  for (const target of [undefined, idleTaskThreadId]) {
    expect(await dispatch(goal, archivedCard, target)).toMatchObject({
      code: 'card_cancelled',
    });
  }
  expect(goal.host.turns).toHaveLength(turnsBefore);

  // Restoring the archived card clears archive fields cleanly; then archiving via an approved Gate
  // (applyDirectly: false -> gate.respond) also succeeds with the idle reusable Task attached.
  const restoredView = ok(
    await goal.call('goal.change.propose', {
      ...goal.address,
      summary: 'Restore inlet chart',
      applyDirectly: true,
      operations: [
        {
          op: 'card.restore',
          cardId: card.cardId,
          expectedRevision: archivedCard.revision,
        },
      ],
    })
  );
  const restoredCard = restoredView.cards.find((c: Card) => c.cardId === card.cardId);
  expect(restoredCard.archived).toBeNull();

  ok(
    await goal.call('goal.change.propose', {
      ...goal.address,
      summary: 'Archive finished inlet chart via Gate',
      applyDirectly: false,
      operations: [
        {
          op: 'card.archive',
          cardId: card.cardId,
          expectedRevision: restoredCard.revision,
          reason: 'Archived via approved Gate before Goal cancel.',
        },
      ],
    })
  );
  await goal.decide('goal.change.propose');
  const gateArchivedView = await goal.read();
  expect(gateArchivedView.cards.find((c: Card) => c.cardId === card.cardId).archived).toMatchObject(
    {
      reason: 'Archived via approved Gate before Goal cancel.',
    }
  );

  // Condition 4 (cancel) + B #5: the archived accepted leaf with its idle reusable Task never
  // blocks Goal cancellation, and the non-open Goal board marks open cards goal_closed without
  // no_next_step or any ready card.
  const openSibling = await select(goal, 'Measure western shoals');
  const latest = await goal.read();
  const preview = ok(
    await goal.call('work.cascade-preview', { ...goal.address, action: 'goal.cancel' })
  );
  ok(
    await goal.call('goal.cancel', {
      ...goal.address,
      expectedRevision: latest.goal.changeRevision,
      reason: 'Closing Goal with archived leaf.',
      ...(preview.confirmationRequired ? { confirmCascadeDigest: preview.confirmationDigest } : {}),
    })
  );
  await expect
    .poll(async () => (await goal.read()).goal.disposition, patient)
    .toMatchObject({ kind: 'cancelled', reason: 'Closing Goal with archived leaf.' });

  const closedView = await goal.read();
  expect(closedView.board.cardStates[openSibling.cardId]).toMatchObject({
    status: 'blocked',
    blockedReasons: expect.arrayContaining(['goal_closed']),
  });
  expect(
    closedView.board.issues.some((issue: { code: string }) => issue.code === 'no_next_step')
  ).toBe(false);
  for (const state of Object.values(closedView.board.cardStates) as { status: string }[]) {
    expect(state.status).not.toBe('ready');
  }

  // Condition 4 (finish): archiving an accepted leaf with its idle reusable Task also never blocks
  // Goal completion acceptance.
  const finishGoal = await openGoal(seed, provider, idle);
  const finishCard = await select(finishGoal, 'Compile final sounding sheet');
  const { worker: finishWorker, delivery: finishDelivery } = await deliver(
    finishGoal,
    finishCard,
    'Final sounding sheet.'
  );
  ok(await review(finishGoal, finishCard, finishDelivery, 'accept'));
  await waitForRelease(finishGoal, finishWorker);
  const beforeFinishArchive = await finishGoal.read();
  const acceptedFinishCard = beforeFinishArchive.cards.find(
    (c: Card) => c.cardId === finishCard.cardId
  );
  ok(
    await finishGoal.call('goal.change.propose', {
      ...finishGoal.address,
      summary: 'Archive finished sounding sheet',
      applyDirectly: true,
      operations: [
        {
          op: 'card.archive',
          cardId: finishCard.cardId,
          expectedRevision: acceptedFinishCard.revision,
          reason: 'Archived before Goal completion.',
        },
      ],
    })
  );
  expect(
    await ask(finishGoal, (record) => handIn(record, finishDelivery.deliveryItemId))
  ).not.toHaveProperty('code');
  const completionPending = await finishGoal.shows('a completion decision', ({ requests }) =>
    requests.find(
      (request: { operation: string; state: string }) =>
        request.operation === result && request.state === 'pending'
    )
  );
  const acceptedFinish = ok(
    await finishGoal.call(result, {
      ...finishGoal.address,
      pendingRequestId: completionPending.requestId,
      decision: 'granted',
    })
  );
  expect(acceptedFinish.goal.disposition).toMatchObject({
    kind: 'accepted',
    actorId: finishGoal.person.userId,
  });
}, 240_000);
