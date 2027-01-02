// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { disposeCores, ok } from '../test-support/core-process.js';
import {
  dispatchFor,
  openGoal,
  patient,
  toolResource,
  workerDelegation,
} from '../test-support/goal-work.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import { seedWorkers, type WorkerSeed } from '../test-support/outside-host.js';
import { useTool } from '../test-support/worker-tools.js';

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

it('A-MED-27/A-POL-91: a Worker delegated one card cannot write Goal-wide decisions or replace wider/other-card decisions, while keeping own card decisions, summaries, and measurements', async () => {
  const resources = [toolResource(seed.team.workspaceId, 'work_goal_entry_add')];
  let dispatched = false;
  const goal = await openGoal(
    seed,
    provider,
    ({ record, results }) => {
      if (results.length || dispatched) return idle();
      const cardA = record.cards.find(
        (card: { description: string; disposition: string }) =>
          card.description === 'Chart channel A' && card.disposition === 'selected'
      );
      if (!cardA) return idle();
      dispatched = true;
      return dispatchFor(
        record,
        'Chart channel A',
        { cardId: cardA.cardId, cardRevision: cardA.revision },
        resources
      );
    },
    seed.team.owner,
    { resources }
  );

  const {
    cards: [cardA],
  } = await goal.selectCard('Chart channel A');
  const { cards } = await goal.selectCard('Chart channel B');
  const cardB = cards.find(
    (card: { description: string }) => card.description === 'Chart channel B'
  );

  // Responsible person records a Goal-wide decision, a card-B decision, and a card-A decision.
  ok(
    await goal.call('goal.entry.add', {
      ...goal.address,
      entry: {
        goalId: goal.address.goalId,
        kind: 'decision',
        scope: 'goal',
        cardId: null,
        cardRevision: null,
        body: 'Use metric depths across the whole Goal.',
        rationale: 'Shared standard.',
        replacesItemId: null,
      },
    })
  );
  ok(
    await goal.call('goal.entry.add', {
      ...goal.address,
      entry: {
        goalId: goal.address.goalId,
        kind: 'decision',
        scope: 'card',
        cardId: cardB.cardId,
        cardRevision: cardB.revision,
        body: 'Channel B uses aerial photos.',
        rationale: 'Shallow water.',
        replacesItemId: null,
      },
    })
  );
  ok(
    await goal.call('goal.entry.add', {
      ...goal.address,
      entry: {
        goalId: goal.address.goalId,
        kind: 'decision',
        scope: 'card',
        cardId: cardA.cardId,
        cardRevision: cardA.revision,
        body: 'Channel A starts at noon.',
        rationale: 'High tide.',
        replacesItemId: null,
      },
    })
  );

  const decisions = (await goal.items(goal.address.threadId)).filter(
    (item: { goalEntry?: { kind: string } }) => item.goalEntry?.kind === 'decision'
  );
  const goalDecisionId = decisions.find(
    (item: { goalEntry?: { scope?: string } }) => item.goalEntry?.scope === 'goal'
  )?.id;
  const cardBDecisionId = decisions.find(
    (item: { goalEntry?: { cardId?: string | null } }) => item.goalEntry?.cardId === cardB.cardId
  )?.id;
  const cardADecisionId = decisions.find(
    (item: { goalEntry?: { cardId?: string | null } }) => item.goalEntry?.cardId === cardA.cardId
  )?.id;
  expect(goalDecisionId).toBeTruthy();
  expect(cardBDecisionId).toBeTruthy();
  expect(cardADecisionId).toBeTruthy();

  const worker = await goal.worker();
  const ownRef = {
    goalId: goal.address.goalId,
    cardId: cardA.cardId,
    cardRevision: cardA.revision,
  };

  // 1. Worker cannot write a Goal-wide decision or replace the Goal-wide decision.
  const replaceGoalWide = await useTool(worker, 'work_goal_entry_add', {
    requestId: randomUUID(),
    entry: {
      ...ownRef,
      kind: 'decision',
      scope: 'goal',
      body: 'Switch whole Goal to fathoms.',
      rationale: 'Unauthorized override.',
      replacesItemId: goalDecisionId,
    },
  });
  expect(replaceGoalWide).toMatchObject({ code: 'forbidden' });

  const newGoalWide = await useTool(worker, 'work_goal_entry_add', {
    requestId: randomUUID(),
    entry: {
      ...ownRef,
      kind: 'decision',
      scope: 'goal',
      body: 'Add unauthorized Goal-wide rule.',
      rationale: 'Unauthorized scope.',
      replacesItemId: null,
    },
  });
  expect(newGoalWide).toMatchObject({ code: 'forbidden' });

  // 2. Worker cannot replace another card's decision or the Goal-wide decision even with scope: 'card'.
  const replaceOtherCard = await useTool(worker, 'work_goal_entry_add', {
    requestId: randomUUID(),
    entry: {
      ...ownRef,
      kind: 'decision',
      scope: 'card',
      body: 'Override channel B.',
      rationale: 'Wrong card.',
      replacesItemId: cardBDecisionId,
    },
  });
  expect(replaceOtherCard).toMatchObject({ code: 'forbidden' });

  const replaceGoalFromCardScope = await useTool(worker, 'work_goal_entry_add', {
    requestId: randomUUID(),
    entry: {
      ...ownRef,
      kind: 'decision',
      scope: 'card',
      body: 'Override Goal decision from card scope.',
      rationale: 'Wider target.',
      replacesItemId: goalDecisionId,
    },
  });
  expect(replaceGoalFromCardScope).toMatchObject({ code: 'forbidden' });

  // 3. Positive controls: Worker keeps own card decision replacement, summary, and measurement.
  const replaceOwnCard = await useTool(worker, 'work_goal_entry_add', {
    requestId: randomUUID(),
    entry: {
      ...ownRef,
      kind: 'decision',
      scope: 'card',
      body: 'Channel A starts at 13:00.',
      rationale: 'Adjusted for tide table.',
      replacesItemId: cardADecisionId,
    },
  });
  expect(replaceOwnCard).not.toHaveProperty('code');

  const ownSummary = await useTool(worker, 'work_goal_entry_add', {
    requestId: randomUUID(),
    entry: {
      ...ownRef,
      kind: 'summary',
      requirementRevision: cardA.requirementRevision,
      taskSequence: 1,
      nodeOrder: 1,
      supersedesItemId: null,
      body: 'Channel A depth measurements completed.',
    },
  });
  expect(ownSummary).not.toHaveProperty('code');

  const ownMeasurement = await useTool(worker, 'work_goal_entry_add', {
    requestId: randomUUID(),
    entry: {
      ...ownRef,
      kind: 'measurement',
      metric: 'Depth',
      value: 14,
      unit: 'm',
      body: 'Measured 14 m at channel A.',
    },
  });
  expect(ownMeasurement).not.toHaveProperty('code');

  // Verify persisted items across Goal Thread and Worker Task Thread: unauthorized decisions never landed.
  type DecisionEntry = {
    readonly kind: string;
    readonly body: string;
    readonly scope?: string;
    readonly replacesItemId?: string | null;
  };
  const workerThreadId = (await goal.read()).tasks.find(
    (task: { cardId: string; threadId: string }) => task.cardId === cardA.cardId
  )?.threadId;
  expect(workerThreadId).toBeTruthy();
  const allEntries: DecisionEntry[] = [
    ...(await goal.items(goal.address.threadId)),
    ...(await goal.items(workerThreadId)),
  ]
    .map((item: { goalEntry?: DecisionEntry }) => item.goalEntry)
    .filter((entry: DecisionEntry | undefined): entry is DecisionEntry => entry !== undefined);
  const decisionEntries = allEntries.filter((entry) => entry.kind === 'decision');
  expect(decisionEntries.map((entry) => entry.body)).toContain(
    'Use metric depths across the whole Goal.'
  );
  expect(decisionEntries.map((entry) => entry.body)).toContain('Channel B uses aerial photos.');
  expect(decisionEntries.map((entry) => entry.body)).toContain('Channel A starts at 13:00.');
  expect(decisionEntries.map((entry) => entry.body)).not.toContain('Switch whole Goal to fathoms.');
  expect(decisionEntries.map((entry) => entry.body)).not.toContain(
    'Add unauthorized Goal-wide rule.'
  );
  expect(decisionEntries.map((entry) => entry.body)).not.toContain('Override channel B.');
  expect(decisionEntries.map((entry) => entry.body)).not.toContain(
    'Override Goal decision from card scope.'
  );
  expect(decisionEntries.some((entry) => entry.replacesItemId === goalDecisionId)).toBe(false);
  expect(decisionEntries.some((entry) => entry.replacesItemId === cardBDecisionId)).toBe(false);
  expect(
    decisionEntries.some(
      (entry) => entry.replacesItemId === cardADecisionId && entry.scope === 'card'
    )
  ).toBe(true);
  expect(
    allEntries.some(
      (entry) =>
        entry.kind === 'summary' && entry.body === 'Channel A depth measurements completed.'
    )
  ).toBe(true);
  expect(
    allEntries.some(
      (entry) =>
        entry.kind === 'measurement' &&
        (entry as { metric?: string }).metric === 'Depth' &&
        (entry as { value?: number }).value === 14
    )
  ).toBe(true);
}, 120_000);

it('A-MED-27/A-POL-91: a Coordinator delegated one card subtree cannot write Goal-wide decisions or replace wider/sibling decisions, while keeping card-scoped decisions in its subtree', async () => {
  const goal = await openGoal(seed, provider, idle);
  const {
    cards: [cardA],
  } = await goal.selectCard('Survey reef A');
  const withChild = ok(
    await goal.call('goal.card.create', {
      ...goal.address,
      description: 'Survey reef A north shoal',
      disposition: 'selected',
      parentCardId: cardA.cardId,
    })
  );
  const cardAChild = withChild.cards.find(
    (item: { description: string }) => item.description === 'Survey reef A north shoal'
  );
  const { cards, goal: original } = await goal.selectCard('Survey reef B');
  const cardB = cards.find((item: { description: string }) => item.description === 'Survey reef B');

  ok(
    await goal.call('goal.entry.add', {
      ...goal.address,
      entry: {
        goalId: goal.address.goalId,
        kind: 'decision',
        scope: 'goal',
        cardId: null,
        cardRevision: null,
        body: 'Publish all reef charts in WGS84.',
        rationale: 'Goal standard.',
        replacesItemId: null,
      },
    })
  );
  ok(
    await goal.call('goal.entry.add', {
      ...goal.address,
      entry: {
        goalId: goal.address.goalId,
        kind: 'decision',
        scope: 'card',
        cardId: cardB.cardId,
        cardRevision: cardB.revision,
        body: 'Reef B runs at dawn.',
        rationale: 'Calm sea.',
        replacesItemId: null,
      },
    })
  );
  ok(
    await goal.call('goal.entry.add', {
      ...goal.address,
      entry: {
        goalId: goal.address.goalId,
        kind: 'decision',
        scope: 'card',
        cardId: cardA.cardId,
        cardRevision: cardA.revision,
        body: 'Reef A uses boat 1.',
        rationale: 'Initial allocation.',
        replacesItemId: null,
      },
    })
  );
  ok(
    await goal.call('goal.entry.add', {
      ...goal.address,
      entry: {
        goalId: goal.address.goalId,
        kind: 'decision',
        scope: 'card',
        cardId: cardAChild.cardId,
        cardRevision: cardAChild.revision,
        body: 'Reef A north shoal uses sonar 1.',
        rationale: 'Initial descendant allocation.',
        replacesItemId: null,
      },
    })
  );
  const decisions = (await goal.items(goal.address.threadId)).filter(
    (item: { goalEntry?: { kind: string } }) => item.goalEntry?.kind === 'decision'
  );
  const goalDecisionId = decisions.find(
    (item: { goalEntry?: { scope?: string } }) => item.goalEntry?.scope === 'goal'
  )?.id;
  const cardBDecisionId = decisions.find(
    (item: { goalEntry?: { cardId?: string | null } }) => item.goalEntry?.cardId === cardB.cardId
  )?.id;
  const cardADecisionId = decisions.find(
    (item: { goalEntry?: { cardId?: string | null } }) => item.goalEntry?.cardId === cardA.cardId
  )?.id;
  const cardAChildDecisionId = decisions.find(
    (item: { goalEntry?: { cardId?: string | null } }) =>
      item.goalEntry?.cardId === cardAChild.cardId
  )?.id;

  const narrowed = ok(
    await goal.call('goal.intent.revise', {
      ...goal.address,
      intent: original.intent,
      expectedRevision: original.intentRevision,
      delegation: {
        ...workerDelegation(goal.workspaceId, goal.address.goalId),
        rootCardId: cardA.cardId,
      },
    })
  );

  const attempts = [
    {
      goalId: goal.address.goalId,
      kind: 'decision',
      scope: 'goal',
      cardId: null,
      cardRevision: null,
      body: 'Unauthorized Goal-wide decision.',
      rationale: 'Out of subtree.',
      replacesItemId: goalDecisionId,
    },
    {
      goalId: goal.address.goalId,
      kind: 'decision',
      scope: 'card',
      cardId: cardA.cardId,
      cardRevision: cardA.revision,
      body: 'Unauthorized sibling replacement.',
      rationale: 'Sibling card.',
      replacesItemId: cardBDecisionId,
    },
    {
      goalId: goal.address.goalId,
      kind: 'decision',
      scope: 'card',
      cardId: cardA.cardId,
      cardRevision: cardA.revision,
      body: 'Reef A uses boat 2.',
      rationale: 'Within delegated subtree.',
      replacesItemId: cardADecisionId,
    },
    {
      goalId: goal.address.goalId,
      kind: 'decision',
      scope: 'card',
      cardId: cardAChild.cardId,
      cardRevision: cardAChild.revision,
      body: 'Reef A north shoal uses sonar 2.',
      rationale: 'Descendant inside delegated subtree.',
      replacesItemId: cardAChildDecisionId,
    },
  ];
  const results: unknown[] = [];
  let index = 0;
  goal.follow(({ record, results: toolResults }) => {
    if (record.goal.changeRevision <= narrowed.goal.changeRevision) return idle();
    if (toolResults.length) results.push(toolResults.at(-1));
    if (index < attempts.length) {
      const entry = attempts[index++];
      return { toolCalls: [{ name: 'goal_entry_add', arguments: { entry } }] };
    }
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
        body: 'Review reef decisions.',
      },
    })
  );
  await expect.poll(() => results.length, patient).toBe(4);
  goal.follow(idle);

  expect(results[0]).toMatchObject({ code: 'forbidden' });
  expect(results[1]).toMatchObject({ code: 'forbidden' });
  expect(results[2]).not.toHaveProperty('code');
  expect(results[3]).not.toHaveProperty('code');

  type DecisionEntry = {
    readonly kind: string;
    readonly body: string;
    readonly scope?: string;
    readonly replacesItemId?: string | null;
  };
  const recordedDecisions: DecisionEntry[] = (await goal.items(goal.address.threadId))
    .map((item: { goalEntry?: DecisionEntry }) => item.goalEntry)
    .filter(
      (entry: DecisionEntry | undefined): entry is DecisionEntry => entry?.kind === 'decision'
    );
  expect(recordedDecisions.map((entry) => entry.body)).toContain('Reef A uses boat 2.');
  expect(recordedDecisions.map((entry) => entry.body)).toContain(
    'Reef A north shoal uses sonar 2.'
  );
  expect(recordedDecisions.map((entry) => entry.body)).not.toContain(
    'Unauthorized Goal-wide decision.'
  );
  expect(recordedDecisions.map((entry) => entry.body)).not.toContain(
    'Unauthorized sibling replacement.'
  );
  expect(recordedDecisions.some((entry) => entry.replacesItemId === goalDecisionId)).toBe(false);
  expect(recordedDecisions.some((entry) => entry.replacesItemId === cardBDecisionId)).toBe(false);
  expect(
    recordedDecisions.some(
      (entry) => entry.replacesItemId === cardADecisionId && entry.scope === 'card'
    )
  ).toBe(true);
  expect(
    recordedDecisions.some(
      (entry) => entry.replacesItemId === cardAChildDecisionId && entry.scope === 'card'
    )
  ).toBe(true);
}, 120_000);
