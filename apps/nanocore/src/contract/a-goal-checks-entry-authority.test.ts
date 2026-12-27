// openkit-test-platform: posix
import { afterAll, beforeAll, expect, it } from 'vitest';
import { disposeCores, ok } from '../test-support/core-process.js';
import { openGoal, patient, workerDelegation } from '../test-support/goal-work.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import { seedWorkers, type WorkerSeed } from '../test-support/outside-host.js';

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

const idle = () => ({ text: 'Waiting for the next instruction.' });

it.each([
  ['summary', 'withdrawn'],
  ['measurement', 'sibling'],
  ['measurement', 'named'],
  ['summary', 'named'],
] as const)(
  'A-MED-27: Coordinator %s requires a current grant on its card (%s)',
  async (kind, scope) => {
    const goal = await openGoal(seed, provider, idle);
    const {
      cards: [first],
    } = await goal.selectCard('Survey the bay');
    const { cards, goal: original } = await goal.selectCard('Compare maps');
    const other = cards.find((item: { cardId: string }) => item.cardId !== first.cardId);
    const changed = ok(
      await goal.call('goal.intent.revise', {
        ...goal.address,
        intent: original.intent,
        expectedRevision: original.intentRevision,
        delegation:
          scope === 'withdrawn'
            ? null
            : {
                ...workerDelegation(goal.workspaceId, goal.address.goalId),
                rootCardId: scope === 'sibling' ? other.cardId : first.cardId,
              },
      })
    );
    const entry = {
      goalId: goal.address.goalId,
      cardId: first.cardId,
      cardRevision: first.revision,
      body: 'The coast survey covers twelve kilometres.',
      ...(kind === 'summary'
        ? {
            kind,
            requirementRevision: first.requirementRevision,
            taskSequence: 0,
            nodeOrder: 1,
            supersedesItemId: null,
          }
        : { kind, metric: 'Distance', value: 12, unit: 'km' }),
    };
    const replies: unknown[] = [];
    let sent = false;
    goal.follow(({ record, results }) => {
      if (record.goal.changeRevision <= changed.goal.changeRevision) return idle();
      if (!sent && !results.length) {
        sent = true;
        return { toolCalls: [{ name: 'goal_entry_add', arguments: { entry } }] };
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
          body: 'Update the survey record.',
        },
      })
    );
    await expect.poll(() => replies.length, patient).toBe(1);
    goal.follow(idle);
    const recorded = async () =>
      (await goal.items(goal.address.threadId)).filter(
        (item: { goalEntry?: { kind: string } }) => item.goalEntry?.kind === kind
      );
    if (scope !== 'named') {
      expect.soft(await recorded()).toHaveLength(0);
      expect(replies[0]).toMatchObject({ code: 'forbidden' });
      ok(await goal.call('goal.entry.add', { ...goal.address, entry }));
    } else {
      expect(replies[0]).not.toHaveProperty('code');
    }
    expect(await recorded()).toMatchObject([
      { goalEntry: { kind, body: entry.body, cardId: first.cardId } },
    ]);
  },
  120_000
);
