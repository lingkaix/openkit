// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { allocateEntityId } from '@openkit/protocol';
import { type HostObjectStatus, NANOHOST_OBJECT_EXCHANGE_PATH } from '@openkit/worker-protocol';
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from 'vitest';
import { readSandboxTokenFenceOffMain } from '../runtime/execution-turn-storage-ops.js';
import { shutdownAllCoreStorageClients } from '../storage/core-write-entry.js';
import { reviewedRestore } from '../test-support/confirmed-workspace-restore.js';
import {
  disposeCores,
  MOVABLE_CLOCK,
  ok,
  openSession,
  removeMember,
  startCore,
} from '../test-support/core-process.js';
import {
  type CoordinatorView,
  confirmCascade,
  dispatchFor,
  ended,
  expectGoalNotCancelling,
  handIn,
  type OpenGoal,
  openGoal,
  patient,
  toolResource,
  workerDelegation,
} from '../test-support/goal-work.js';
import { startModelProvider } from '../test-support/model-provider-stub.js';
import {
  accepted,
  CANCELLED,
  completeTurn,
  eventually,
  holdAnswer,
  openWorkers,
  seedWorkers,
  startTask,
  type WorkerSeed,
  type WorkerTask,
  type WorkerTurn,
} from '../test-support/outside-host.js';
import { reportOf, SUBMIT, useTool } from '../test-support/worker-tools.js';

/*
 * Contract of `A-FLT-57`, `A-POL-53` and `A-PRT-59` for the work of a Goal: its Coordinator gives
 * bounded Tasks to Workers under the person's current delegation, reads what came back and hands in
 * a result. Neither a board edit nor a Worker report can grant authority.
 */

let provider: Awaited<ReturnType<typeof startModelProvider>>;
let seed: WorkerSeed;

beforeAll(async () => {
  provider = await startModelProvider();
  seed = await seedWorkers(provider);
}, 300_000);
afterAll(async () => {
  await shutdownAllCoreStorageClients();
  await disposeCores();
  await provider.close();
});

const RESULT = 'goal.completion.accept';
/** The first card gets one Task. The Coordinator then only looks. */
const oneTask = (view: CoordinatorView) =>
  view.record.tasks.length + view.results.length === 0
    ? dispatchFor(view.record, 'Write the guide.')
    : { text: 'Given.' };

async function expiringDelegation() {
  const deployment = await openWorkers(seed, undefined, MOVABLE_CLOCK);
  const { core, host } = deployment;
  host.worker = (turn) => turn.start();
  const expires = core.now() + 30_000;
  return {
    deployment,
    grant: { notAfter: new Date(expires).toISOString() },
    async expire() {
      const remaining = expires - core.now();
      expect(remaining).toBeGreaterThan(0);
      await core.passTime(remaining + 1);
    },
  };
}

describe('the Coordinator of a Goal', () => {
  it('starts under the human delegation alone and preserves the exact accepted result on restore', async () => {
    const goal = await openGoal(seed, provider, (view) => {
      const { record, results } = view;
      const [task] = record.tasks;
      if (!task)
        return results.length === 0
          ? dispatchFor(record, 'Write the guide.')
          : { text: 'I gave the work to a Worker.' };
      const { threadId, turns } = task;
      if (turns.some(({ completedAt }: { completedAt: string | null }) => !completedAt))
        return { text: 'The Worker works.' };
      const [items, second] = results;
      if (!items) return { toolCalls: [{ name: 'thread_items', arguments: { threadId } }] };
      if (turns.length === 1) {
        if (!second) {
          const { artifactId } = items.items.find(
            ({ type }: { type: string }) => type === 'artifact-reference'
          );
          return { toolCalls: [{ name: 'artifact_read', arguments: { artifactId } }] };
        }
        return results.length === 2
          ? dispatchFor(record, `Correct ${second.title}.`, { threadId })
          : { text: 'I asked for a correction.' };
      }
      const answer = items.items.findLast(
        ({ type }: { type: string }) => type === 'assistant-message'
      );
      return second ? { text: 'I handed it in.' } : handIn(record, answer.id);
    });
    await goal.selectCard();
    const first = await goal.worker();
    const launched = await goal.read();
    expect(launched.requests).toEqual([]);
    expect(launched.goal.intentHistory[0].delegation.source).toEqual({
      workspaceId: goal.workspaceId,
      goalId: goal.address.goalId,
      intentRevision: 0,
      commandRequestId: launched.goal.intentHistory[0].commandRequestId,
      rootCardId: null,
    });
    expect(first.input).toContain('Write the guide.');
    goal.host.exported = (path, turn) =>
      path.endsWith('report.md') ? Buffer.from('The guide.') : turn.transcript(path);
    // The Worker has the Tool that its Task names, and no other one.
    accepted(await first.tools('openkit-work'));
    const listed = JSON.parse((await first.tools('openkit-work')).text).result.tools;
    expect(listed.map(({ name }: { name: string }) => name)).toEqual([SUBMIT]);
    expect(
      await useTool(first, 'work_input_request', { requestId: 'ask', questions: [] })
    ).toMatchObject({ code: 'tool_unavailable' });
    expect(await useTool(first, SUBMIT, reportOf(first))).not.toHaveProperty('code');
    first.say('The first guide is written.');
    accepted(await first.finish());

    // The Coordinator reads what came back and sends the next message to the same Worker Thread.
    const second = await goal.worker([first]);
    expect(second.lineage.threadId).toBe(first.lineage.threadId);
    expect(second.input).toContain('Correct Report.');
    second.say('The guide is corrected.');
    accepted(await second.finish());
    await goal.decide(RESULT);

    const {
      goal: record,
      tasks,
      cards,
    } = await goal.shows('the end of the Goal', (view) => (view.goal.disposition ? view : null));
    expect(record.disposition).toMatchObject({ kind: 'accepted' });
    expect(tasks).toMatchObject([
      {
        cardId: cards[0].cardId,
        cardRevision: cards[0].revision,
        intentRevision: 0,
        taskSequence: 2,
        threadId: first.lineage.threadId,
        turns: [
          {
            turnId: first.lineage.turnId,
            status: 'completed',
            attempt: { taskSequence: 1, continuesTurnId: null },
          },
          {
            turnId: second.lineage.turnId,
            status: 'completed',
            attempt: { taskSequence: 2, continuesTurnId: first.lineage.turnId },
          },
        ],
      },
    ]);
    // The Thread of the Goal shows to whom the work went, and the Task belongs to the Goal.
    const { threadId } = first.lineage;
    expect(
      (await goal.items(goal.address.threadId)).filter(
        ({ type }: { type: string }) => type === 'agent-handoff'
      )
    ).toMatchObject([
      { reason: expect.stringContaining(threadId) },
      { reason: expect.stringContaining(threadId) },
    ]);
    expect(ok(await goal.call('thread.read', { threadId }))).toMatchObject({
      parentThreadId: goal.address.threadId,
      visibility: 'workspace',
    });
    // Nobody can give more work to a Goal that has ended.
    expect(await goal.call('task.start', { threadId, input: 'One more thing.' })).toMatchObject({
      status: 409,
      body: { code: 'task_ended' },
    });

    // A-STO-30, A-PRT-81: the Workspace copy must preserve the links, not just the card labels.
    const before = await goal.read();
    const evidence = before.goal.disposition.candidate.evidence[0];
    expect(evidence).toMatchObject({ kind: 'item', digest: expect.any(String) });
    const source = (await goal.items(threadId)).find(
      ({ id }: { id: string }) => id === evidence.id
    );
    expect(source).toMatchObject({ turnId: second.lineage.turnId });
    const handoffs = (await goal.items(goal.address.threadId)).filter(
      ({ type }: { type: string }) => type === 'agent-handoff'
    );
    const admin = goal.as(seed.team.administrator);
    const backupId = 'wsbak_01a29bf6-0000-7000-8000-000000000001';
    expect(
      ok(await admin('workspace.backup-capture', { backupId, purpose: 'backup' })).disposition
    ).toBe('sealed');
    expect(ok(await goal.call('workspace.archive')).state).toBe('archived');
    const restoreChoice = await reviewedRestore(
      goal.core(),
      goal.workspaceId,
      backupId,
      seed.team.administrator.session
    );
    expect(ok(await admin('workspace.backup-restore', restoreChoice)).disposition).toBe('restored');
    await goal.crash();
    await goal.restart();
    const restored = await goal.read();
    expect(restored.cards).toEqual(before.cards);
    expect(restored.tasks).toEqual(before.tasks);
    expect(restored.requests).toEqual(before.requests);
    expect(restored.goal.disposition).toEqual(before.goal.disposition);
    expect(await goal.items(goal.address.threadId)).toEqual(expect.arrayContaining(handoffs));
    expect(await goal.items(threadId)).toContainEqual(source);
  }, 240_000);

  it('A-FLT-57: a Worker proposal cannot start until the responsible person selects it, even with no blockers', async () => {
    const resources = ['work_goal_read', 'work_goal_graph', 'work_goal_card_propose'].map((name) =>
      toolResource(seed.team.workspaceId, name)
    );
    const attempts = new Map<string, unknown>();
    const goal = await openGoal(
      seed,
      provider,
      ({ record, results }) => {
        const card =
          record.cards.find(
            ({ description }: { description: string }) => description === 'Check the index'
          ) ?? record.cards[0];
        if (results.length) {
          attempts.set(card.disposition, results[0]);
          return { text: 'Dispatch checked.' };
        }
        if (record.tasks.some(({ cardId }: { cardId: string }) => cardId === card.cardId))
          return { text: 'Already assigned.' };
        return dispatchFor(
          record,
          card.description,
          { cardId: card.cardId, cardRevision: card.revision },
          resources
        );
      },
      seed.team.owner,
      { resources }
    );
    // The original Worker is still running when the person selects the new card.
    await goal.host.disconnect();
    goal.host.capacity = 2;
    await goal.host.connect();
    const [source] = (await goal.selectCard('Write the guide')).cards;
    const first = await goal.worker();
    expect(await useTool(first, 'work_goal_read', {})).toMatchObject({
      goal: { goalId: goal.address.goalId },
      cards: [{ cardId: source.cardId }],
    });
    expect(await useTool(first, 'work_goal_graph', {})).toMatchObject({
      blockers: [],
      ancestors: [],
      descendants: [],
    });
    const proposal = {
      requestId: randomUUID(),
      description: 'Check the index',
      labels: ['proofreading'],
    };
    const proposed = await useTool(first, 'work_goal_card_propose', proposal);
    expect(proposed).not.toHaveProperty('code');
    const candidate = async () => {
      const { cards } = await goal.read();
      const matches = cards.filter(
        ({ description }: { description: string }) => description === proposal.description
      );
      expect(matches).toHaveLength(1);
      return matches[0];
    };
    const card = await candidate();
    expect(card).toMatchObject({
      disposition: 'proposed',
      labels: ['proofreading'],
      dependsOn: [],
    });
    const expectBlocked = async (stage: string) => {
      await expect
        .poll(() => attempts.get(stage), patient)
        .toMatchObject({ code: 'goal_task_not_allowed' });
      expect((await goal.read()).tasks).toMatchObject([
        { cardId: source.cardId, threadId: first.lineage.threadId },
      ]);
      expect(goal.host.turns).toHaveLength(1);
    };
    // A proposal need not wake the Coordinator. Ask it to consider a separate selected card now.
    await goal.selectCard('Review the board');
    await expectBlocked('proposed');
    const edit = (expectedRevision: number, disposition: string) => ({
      ...goal.address,
      cardId: card.cardId,
      description: proposal.description,
      expectedRevision,
      disposition,
    });
    const admit = edit(card.revision, 'backlog');
    const before = await goal.read();
    const denied = await goal.as(seed.team.member)('goal.card.edit', admit);
    const afterAttempt = await candidate();
    expect({ status: denied.status, disposition: afterAttempt.disposition }).toEqual({
      status: 403,
      disposition: 'proposed',
    });
    expect(afterAttempt).toEqual(card);
    expect((await goal.read()).tasks).toEqual(before.tasks);
    ok(await goal.call('goal.card.edit', admit));
    const admitted = await candidate();
    expect(admitted.disposition).toBe('backlog');
    await expectBlocked('backlog');
    ok(await goal.call('goal.card.edit', edit(admitted.revision, 'selected')));
    const second = await goal.worker([first]);
    expect(second.input).toContain(proposal.description);
    expect((await goal.read()).tasks).toContainEqual(
      expect.objectContaining({ cardId: card.cardId, threadId: second.lineage.threadId })
    );
  }, 180_000);

  it('gives no work under a different card or intent revision', async () => {
    const refusals: unknown[] = [];
    let stale: Record<string, unknown>[] = [];
    const goal = await openGoal(seed, provider, (view) => {
      const { record, results } = view;
      stale = [
        { cardRevision: record.cards[0].revision + 1 },
        { intentRevision: record.goal.intentRevision + 1 },
      ];
      refusals.splice(0, refusals.length, ...results.map(({ code }) => code));
      const next = stale[results.length];
      return next ? dispatchFor(record, 'Write the guide.', next) : { text: 'All refused.' };
    });
    await goal.selectCard();
    await expect
      .poll(async () => (await goal.items(goal.address.threadId)).at(-1)?.text, patient)
      .toBe('All refused.');
    expect(refusals).toEqual(stale.map(() => 'revision_conflict'));
    expect((await goal.read()).tasks).toEqual([]);
  }, 180_000);

  it('A-WRK-16: a second Task on the same card keeps its new intent after the first Task ends', async () => {
    const goal = await openGoal(seed, provider, ({ record, results }) => {
      const { tasks } = record;
      if (results.length || tasks.length > 1) return { text: 'Given.' };
      if (tasks.length && (record.goal.intentRevision !== 1 || !tasks[0].turns[0].completedAt))
        return { text: 'Waiting for direction.' };
      return dispatchFor(record, 'Write the guide.');
    });
    const [card] = (await goal.selectCard()).cards;
    const first = await goal.worker();
    first.say('The original guide.');
    accepted(await first.finish());
    await goal.shows(
      'the first completed attempt',
      ({ tasks }) => tasks[0]?.turns[0]?.status === 'completed'
    );
    ok(
      await goal.call('goal.intent.revise', {
        ...goal.address,
        intent: 'Write one file for new members',
        expectedRevision: 0,
      })
    );
    const second = await goal.worker([first]);
    expect(second.lineage.threadId).not.toBe(first.lineage.threadId);
    const { tasks } = await goal.read();
    expect(tasks).toMatchObject([
      {
        cardId: card.cardId,
        intentRevision: 0,
        taskSequence: 1,
        threadId: first.lineage.threadId,
        turns: [{ status: 'completed', attempt: { intentRevision: 0 } }],
      },
      {
        cardId: card.cardId,
        intentRevision: 1,
        taskSequence: 2,
        threadId: second.lineage.threadId,
        turns: [{ attempt: { intentRevision: 1 } }],
      },
    ]);
  }, 180_000);

  it('keeps the actual intent of each Task when the person directs new work', async () => {
    let revise = async (): Promise<unknown> => undefined;
    const goal = await openGoal(seed, provider, async (view) => {
      const { record, results } = view;
      if (record.cards.length !== 2 || record.tasks.length > 0 || results.length === 2)
        return { text: 'Given.' };
      const [original, revised] = record.cards;
      if (results.length === 0)
        return dispatchFor(record, 'Write the guide.', {
          cardId: original.cardId,
          cardRevision: original.revision,
        });
      // The same words ask for new work, because the person wants something else now.
      await revise();
      return dispatchFor(record, 'Write the guide.', {
        intentRevision: record.goal.intentRevision + 1,
        cardId: revised.cardId,
        cardRevision: revised.revision,
      });
    });
    revise = async () =>
      ok(
        await goal.call('goal.intent.revise', {
          ...goal.address,
          intent: 'Write one file for new members',
          expectedRevision: 0,
        })
      );
    await goal.selectCard('Existing members', { boardOrder: 1 });
    const { cards } = await goal.selectCard('New members', { boardOrder: 2 });
    const { tasks } = await goal.shows('both Tasks', (view) =>
      view.tasks.length === 2 ? view : null
    );
    expect(tasks).toHaveLength(2);
    expect(tasks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ intentRevision: 0, taskSequence: 1, cardId: cards[0].cardId }),
        expect.objectContaining({ intentRevision: 1, taskSequence: 1, cardId: cards[1].cardId }),
      ])
    );
    expect(tasks[1].threadId).not.toBe(tasks[0].threadId);
  }, 180_000);

  it.each([
    [
      'the person changed the intent',
      async (goal: OpenGoal) => {
        const intent = 'Write one file for new members';
        ok(await goal.call('goal.intent.revise', { ...goal.address, intent, expectedRevision: 0 }));
      },
    ],
    [
      'the person withdrew and reissued the delegation',
      async (goal: OpenGoal) => {
        const { intent } = (await goal.read()).goal;
        ok(
          await goal.call('goal.intent.revise', {
            ...goal.address,
            intent,
            expectedRevision: 0,
            delegation: null,
          })
        );
        ok(
          await goal.call('goal.intent.revise', {
            ...goal.address,
            intent,
            expectedRevision: 1,
            delegation: workerDelegation(goal.workspaceId, goal.address.goalId),
          })
        );
      },
    ],
  ])(
    'starts no Worker for a waiting Task after %s, and starts one for the work given again',
    async (_what, change) => {
      const goal = await openGoal(seed, provider, (view) => {
        const { record, results } = view;
        const [first, second] = record.tasks;
        const isRefused = first?.turns[0]?.completedAt && !second && results.length === 0;
        return isRefused ? dispatchFor(record, 'Write the guide.') : oneTask(view);
      });
      await goal.host.disconnect();
      await goal.selectCard();
      const { threadId, turns } = await goal.shows('the Task', ({ tasks }) => tasks[0]);
      await change(goal);
      await goal.host.connect();
      const again = await goal.worker();
      expect(again.lineage.threadId).not.toBe(threadId);
      const replacement = (await goal.read()).tasks.find(
        (task: { threadId: string }) => task.threadId !== threadId
      );
      expect(goal.host.turns.map(({ lineage }) => lineage.turnId)).toEqual([
        replacement.turns[0].turnId,
      ]);
      expect(await goal.turn(threadId, turns[0].turnId)).toMatchObject({
        status: 'failed',
        error: {
          code: 'goal_task_not_allowed',
          message: expect.stringContaining('give the work again'),
        },
      });
    },
    180_000
  );

  it('gives one Task although the queue of the server is full, and the next one when that Task has ended', async () => {
    const refusals: unknown[] = [];
    const goal = await openGoal(seed, provider, (view) => {
      const { record, results } = view;
      refusals.push(...results.slice(-1).flatMap(({ code }) => code ?? []));
      if (record.cards.length !== 2) return { text: 'Waiting for both cards.' };
      const card = record.cards[record.tasks.length + results.length];
      return card
        ? dispatchFor(record, card.description, {
            cardId: card.cardId,
            cardRevision: card.revision,
          })
        : { text: 'Given.' };
    });
    await goal.host.disconnect();
    const waiting: WorkerTask[] = [];
    while (waiting.length < 20)
      waiting.push(await startTask(goal.core(), goal.workspaceId, goal.person));
    const late = ok(await goal.call('thread.create', { name: 'Late', visibility: 'workspace' }));
    expect(
      await goal.call('task.start', { threadId: late.id, input: 'One more thing.' })
    ).toMatchObject({ status: 409, body: { code: 'scheduler_queue_full' } });

    // Both Tasks are asked for in one Turn of the Coordinator. Nothing but the end of the first one
    // tells it later that the second one is still to be given.
    await goal.selectCard('Write the guide.', { boardOrder: 1 });
    const { cards } = await goal.selectCard('Write the summary.', { boardOrder: 2 });
    await expect.poll(() => refusals, patient).toEqual(['scheduler_queue_full']);
    expect((await goal.read()).tasks).toMatchObject([
      { cardId: cards[0].cardId, turns: [{ status: 'pending' }] },
    ]);
    for (const task of waiting) ok(await goal.call('turn.interrupt', task));
    await goal.host.connect();
    const first = await goal.worker();
    expect(first.input).toContain('Write the guide.');
    accepted(await first.finish());
    const second = await goal.worker([first]);
    expect(second.input).toContain('Write the summary.');
    expect((await goal.read()).tasks).toContainEqual(
      expect.objectContaining({ cardId: cards[1].cardId, threadId: second.lineage.threadId })
    );
    expect(refusals).toHaveLength(1);
  }, 240_000);

  it('A-POL-91: withdrawal during Host preparation prevents release until the person delegates again', async () => {
    const goal = await openGoal(seed, provider, oneTask);
    const { host } = goal;
    const release = Promise.withResolvers<void>();
    let preparing = false;
    host.answer = async ({ operation }) => {
      if (operation === 'session.open') {
        preparing = true;
        await release.promise;
      }
      return undefined;
    };
    const { address } = goal;
    const selected = await goal.selectCard();
    const { intent } = selected.goal;
    try {
      await expect.poll(() => preparing, patient).toBe(true);
      const withdrawn = ok(
        await goal.call('goal.intent.revise', {
          ...address,
          intent,
          expectedRevision: 0,
          delegation: null,
        })
      );
      expect(withdrawn.goal.delegationRevision).toBeNull();
    } finally {
      release.resolve();
    }
    const { threadId, turns } = await goal.shows('a refused start', ({ tasks }) =>
      tasks[0]?.turns[0]?.completedAt ? tasks[0] : null
    );
    expect(await goal.turn(threadId, turns[0].turnId)).toMatchObject({
      status: 'failed',
      error: { code: 'goal_task_not_allowed' },
    });
    expect(host.turns).toEqual([]);
    expect(host.commands.map(({ operation }) => operation)).not.toContain('turn.start');
    goal.follow(({ record, results }) =>
      record.goal.intentRevision === 2 && record.tasks.length === 1 && !results.length
        ? dispatchFor(record, 'Write the guide.')
        : { text: 'Checked.' }
    );
    ok(
      await goal.call('goal.intent.revise', {
        ...address,
        intent,
        expectedRevision: 1,
        delegation: workerDelegation(goal.workspaceId, address.goalId),
      })
    );
    const admitted = await goal.worker();
    expect(admitted.lineage.threadId).not.toBe(threadId);
    expect(admitted.input).toContain('Write the guide.');
    const { tasks } = await goal.read();
    const replacement = tasks.find((task: { threadId: string }) => task.threadId !== threadId);
    expect(host.turns.map(({ lineage }) => lineage.turnId)).toEqual([replacement.turns[0].turnId]);
    expect(tasks).toContainEqual(
      expect.objectContaining({
        cardId: selected.cards[0].cardId,
        intentRevision: 2,
        threadId: admitted.lineage.threadId,
      })
    );
  }, 180_000);

  it.each([
    ['the Task waited for a Host', false],
    ['the Host prepared the place', true],
  ])(
    'starts no Worker when the delegation expired while %s',
    async (_when, isPlaced) => {
      const { deployment, grant, expire } = await expiringDelegation();
      const goal = await openGoal(seed, provider, oneTask, seed.team.owner, grant, deployment);
      const { host } = deployment;
      const opening = isPlaced ? holdAnswer(host, 'session.open') : undefined;
      if (!isPlaced) await host.disconnect();
      await goal.selectCard();
      const { threadId, turns } = await goal.shows('the Task', ({ tasks }) => tasks[0]);
      const { turnId } = turns[0];
      try {
        if (opening) await opening.asked;
        await expire();
      } finally {
        opening?.letGo();
      }
      if (!isPlaced) await host.connect();
      await expect
        .poll(async () => (await goal.turn(threadId, turnId)).completedAt, patient)
        .not.toBeNull();
      expect(await goal.turn(threadId, turnId)).toMatchObject({
        status: 'failed',
        error: { code: 'goal_task_not_allowed' },
      });
      expect(host.turns).toEqual([]);
      const opened = host.commands.map(({ operation }) => operation);
      expect(opened.includes('session.open')).toBe(isPlaced);
      expect(opened).not.toContain('turn.start');
    },
    180_000
  );

  it.each([
    [
      'with an Agent that the delegation does not name',
      () => ({ agentId: 'agent_other' }),
      (workspaceId: string) => [toolResource(workspaceId)],
    ],
    [
      'with a Tool that the delegation does not name',
      () => ({}),
      (workspaceId: string) => [toolResource(workspaceId), toolResource(workspaceId, 'other')],
    ],
    [
      'after delegation expiry',
      () => ({ expires: true }),
      (workspaceId: string) => [toolResource(workspaceId)],
    ],
  ])(
    'gives no work %s',
    async (_when, rights, resources) => {
      const refusals: unknown[] = [];
      const grant: { agentId?: string; expires?: boolean } = rights();
      const timed = grant.expires ? await expiringDelegation() : undefined;
      const goal = await openGoal(
        seed,
        provider,
        (view) => {
          const { record, results } = view;
          refusals.push(...results.slice(refusals.length).map(({ code }) => code));
          return results.length === 0
            ? dispatchFor(record, 'Write the guide.', {}, resources(seed.team.workspaceId))
            : { text: 'Refused.' };
        },
        seed.team.owner,
        timed?.grant ?? grant,
        timed?.deployment
      );
      await timed?.expire();
      await goal.selectCard();
      await expect
        .poll(async () => (await goal.items(goal.address.threadId)).at(-1)?.text, patient)
        .toBe('Refused.');
      expect(refusals).toEqual(['goal_task_not_allowed']);
      expect((await goal.read()).tasks).toEqual([]);
    },
    180_000
  );

  it('gives no work for a person who lost the Workspace meanwhile', async () => {
    const { owner, member, workspaceId } = seed.team;
    let lose = async () => {};
    const goal = await openGoal(
      seed,
      provider,
      async (view) => {
        await lose();
        return oneTask(view);
      },
      member
    );
    const asOwner = goal.as(owner);
    let isRemoved = false;
    lose = async () => {
      await removeMember(goal.core(), workspaceId, owner, member);
      isRemoved = true;
    };
    await goal.selectCard();
    await expect
      .poll(
        async () =>
          isRemoved &&
          ok(await asOwner('thread.dashboard', { threadId: goal.address.threadId })).workStatus
            .activeTurnStatus,
        patient
      )
      .toBe('idle');
    expect(ok(await asOwner('goal.read', goal.address)).tasks).toEqual([]);
    expect(goal.host.turns).toEqual([]);
  }, 180_000);

  it('reads the Tasks of its own Goal only', async () => {
    const answers: unknown[] = [];
    let foreign = { threadId: '', artifactId: '', importedId: '' };
    const goal = await openGoal(seed, provider, (view) => {
      const { threadId, artifactId, importedId } = foreign;
      answers.splice(0, answers.length, ...view.results.map(({ code }) => code));
      const next = [
        { name: 'thread_items', arguments: { threadId } },
        { name: 'artifact_read', arguments: { artifactId } },
        { name: 'artifact_read', arguments: { artifactId: importedId } },
      ][view.results.length];
      return next ? { toolCalls: [next] } : { text: 'Nothing to read.' };
    });
    const other = await openGoal(
      seed,
      provider,
      oneTask,
      seed.team.owner,
      {},
      { core: goal.core(), host: goal.host }
    );
    await other.selectCard('Report on another route');
    const worker = await other.worker();
    const { threadId } = worker.lineage;
    expect(await useTool(worker, SUBMIT, reportOf(worker))).not.toHaveProperty('code');
    const { artifactId } = (await other.items(threadId)).find(
      ({ type }: { type: string }) => type === 'artifact-reference'
    );
    expect(artifactId).toEqual(expect.any(String));
    // An imported Workspace file has no Task Thread.
    const { artifactId: importedId } = ok(
      await goal.call('artifact.import-inline', {
        title: 'Other file',
        mediaType: 'text/plain',
        byteLength: 5,
        contentDigest: 'sha256:486ea46224d1bb4fb680f34f7c9ad96a8f24ec88be73ea8e5a6c65260e9cb8a7',
        contentBase64: Buffer.from('world').toString('base64'),
      })
    );
    foreign = { threadId, artifactId, importedId };
    await goal.selectCard();
    await expect
      .poll(async () => (await goal.items(goal.address.threadId)).at(-1)?.text, patient)
      .toBe('Nothing to read.');
    expect(answers).toEqual(['not_found', 'not_found', 'not_found']);
  }, 180_000);

  it.each([
    ['waits for a Host', false],
    ['has a Worker', true],
  ])(
    'gives the same Task when Core crashes and the Task %s',
    async (_state, works) => {
      const given: { threadId: string; turnId: string }[] = [];
      const goal = await openGoal(seed, provider, (view) => {
        const [task] = view.results;
        if (!task)
          return given.length < 2
            ? dispatchFor(view.record, 'Write the guide.')
            : { text: 'Given.' };
        given.push(task);
        // Core stops while the Coordinator still works with the answer.
        return given.length === 1 ? { text: 'Given', hold: true as const } : { text: 'Given.' };
      });
      const { host } = goal;
      if (!works) await host.disconnect();
      await goal.selectCard();
      if (works) await goal.worker();
      await expect.poll(provider.waiting, patient).toBe(1);
      await goal.crash();
      provider.settle('lose');
      if (works) await host.disconnect();
      await goal.restart();
      await expect.poll(() => given.length, patient).toBe(2);
      expect(given[1]).toMatchObject({ threadId: given[0]?.threadId, turnId: given[0]?.turnId });
      host.worker = completeTurn;
      await host.connect();
      // What a lost Worker did is not known, so only the Task that had none runs now.
      const { tasks } = await goal.shows('the end of the Turn', (view) =>
        view.tasks[0]?.turns[0]?.completedAt ? view : null
      );
      expect(tasks).toMatchObject([
        { threadId: given[0]?.threadId, turns: [{ status: works ? 'interrupted' : 'completed' }] },
      ]);
      expect(tasks[0].turns).toHaveLength(1);
      expect(host.turns).toHaveLength(1);
    },
    240_000
  );
});

async function assignedGoal(title: string, deployment?: Awaited<ReturnType<typeof openWorkers>>) {
  const prevAnswer = provider.answer;
  onTestFinished(() => {
    provider.answer = prevAnswer;
  });
  const replies: { threadId: string; turnId: string; code?: string }[] = [];
  let asked = false;
  const goal = await openGoal(
    seed,
    provider,
    ({ record, results }) => {
      if (results.length) {
        replies.push(...results);
        return { text: results[0].code ? 'Refused.' : 'Given.' };
      }
      if (!asked && record.tasks.length === 0) {
        asked = true;
        return dispatchFor(record, title);
      }
      return { text: 'Nothing new.' };
    },
    seed.team.owner,
    {},
    deployment
  );
  const { address, host } = goal;
  const startsBefore = host.turns.length;
  await goal.selectCard(title);
  await expect.poll(() => replies.length, patient).toBeGreaterThan(0);
  expect(replies[0]?.code).toBeUndefined();
  const worker = await goal.worker();
  // A later Turn can see the Task too. Only the Turn that handed it off can confirm it.
  const items = await eventually(
    'the answer after dispatch',
    async () => {
      const entries = await goal.items(address.threadId);
      return entries.some(
        (item: { type: string; status: string; text?: string }) =>
          item.type === 'assistant-message' && item.status === 'completed' && item.text === 'Given.'
      )
        ? entries
        : undefined;
    },
    host
  );
  const handoffs = items.filter(({ type }: { type: string }) => type === 'agent-handoff');
  expect(handoffs).toHaveLength(1);
  expect(items).toContainEqual(
    expect.objectContaining({
      type: 'assistant-message',
      status: 'completed',
      text: 'Given.',
      turnId: handoffs[0].turnId,
    })
  );
  expect(replies).toHaveLength(1);
  const { threadId, turnId } = replies[0]!;
  expect(worker.lineage).toMatchObject({ threadId, turnId });
  expect(host.turns).toHaveLength(startsBefore + 1);
  return { goal, worker };
}

async function cancelWorker(goal: OpenGoal, worker: WorkerTurn, reason: string) {
  const before = (await goal.read()).goal;
  const { goal: stopping } = ok(
    await confirmCascade({
      call: goal.call,
      operation: 'goal.cancel',
      address: goal.address,
      input: { reason, expectedRevision: before.changeRevision },
      unchanged: async () => expectGoalNotCancelling((await goal.read()).goal),
    })
  );
  expect(stopping).toMatchObject({
    disposition: null,
    stopping: { reason, target_terminal: 'Cancelled' },
  });
  await eventually(
    'the stop of the Worker',
    async () =>
      goal.host.commands.find(
        ({ operation, body }) =>
          operation === 'turn.interrupt' && body.turnId === worker.lineage.turnId
      ),
    goal.host
  );
}

async function waitForClosing(goal: OpenGoal, sandboxId: string) {
  await expect
    .poll(
      async () =>
        ok(
          await goal.core().call('administration.cleanup-read', {}, seed.team.administrator.session)
        ).items.find(
          (item: { source: string; target?: { sandboxRuntimeId?: string } }) =>
            item.source === 'sandbox-runtime' && item.target?.sandboxRuntimeId === sandboxId
        )?.state?.lifecycleState,
      patient
    )
    .toBe('closing');
}

describe('a Goal that a person cancels while a Worker works', () => {
  it('stops the Worker, and ends when the Worker has ended', async () => {
    const { goal, worker } = await assignedGoal('Write the file');
    await cancelWorker(goal, worker, 'It is not needed any more.');
    // Nothing new starts meanwhile, and the Goal says that it stops as long as the Worker runs.
    const { threadId } = worker.lineage;
    expect(await goal.call('task.start', { threadId, input: 'Go on.' })).toMatchObject({
      status: 409,
      body: { code: 'task_ended' },
    });
    await worker.finish(CANCELLED);
    expect(await ended(goal, worker)).toMatchObject({ status: 'interrupted' });
    await expect
      .poll(async () => (await goal.read()).goal.disposition, patient)
      .toMatchObject({ kind: 'cancelled', reason: 'It is not needed any more.' });
  }, 240_000);

  it('holds a cancelled Goal in Stopping while its stop is unproved, lets a sibling Goal start work, settles Failed past stop_deadline_at with cleanupSummary and no Host IDs, and clears cleanupStillHeld on later Host proof', async () => {
    // Finding 1 (A) + R4 + T1–T4 + Conditions 1, 3, 8
    const deployment = await openWorkers(seed);
    deployment.host.worker = (turn) => turn.start();
    deployment.host.capacity = 2;
    await deployment.host.restart();
    const { goal, worker: worker1 } = await assignedGoal('Inspect the northern reef', deployment);
    const { host, workspaceId } = goal;
    const sandbox1Id: string = worker1.place.spec.incarnationId;
    const { openParticipants } = await readSandboxTokenFenceOffMain(
      goal.core().dataRoot,
      sandbox1Id
    );
    const participant = openParticipants.find((p) => p.turnId === worker1.lineage.turnId)!;
    // Report the first Sandbox as still releasing while the Host proves the sibling stopped.
    const forward = host.forward.bind(host);
    let releasing: HostObjectStatus | undefined;
    host.forward = (path, body, headers) => {
      if (path !== NANOHOST_OBJECT_EXCHANGE_PATH) return forward(path, body, headers);
      const report = JSON.parse(body) as { objects: HostObjectStatus[] };
      report.objects = report.objects.map((entry) => {
        if (entry.kind === 'sandbox' && entry.phase === 'releasing' && !releasing)
          releasing = entry;
        if (
          entry.phase === 'absent' &&
          entry.proof.kind === 'exact_stop' &&
          entry.proof.incarnationId === sandbox1Id &&
          releasing?.id === entry.id
        )
          return releasing;
        return entry;
      });
      return forward(path, JSON.stringify(report), headers);
    };
    const cancelReason = 'Cancelled while Host stop is unproven.';
    await cancelWorker(goal, worker1, cancelReason);
    await worker1.finish(CANCELLED);
    const admin = goal.as(seed.team.administrator);
    await waitForClosing(goal, sandbox1Id);

    // Before stop_deadline_at, the cancelled Goal stays Stopping (NOT Cancelled, NOT Failed).
    const whileClosingBeforeBound = await goal.read();
    expect(whileClosingBeforeBound.goal.disposition).toBeNull();
    expect(whileClosingBeforeBound.goal.stopping).toMatchObject({
      reason: cancelReason,
      target_terminal: 'Cancelled',
    });
    expect(whileClosingBeforeBound.cleanupSummary).toBeUndefined();

    // No other Goal can block this backup.
    expect(
      await admin('workspace.backup-capture', {
        backupId: allocateEntityId('wsbak'),
        purpose: 'backup',
      })
    ).toMatchObject({ status: 409, body: { code: 'workspace_lifecycle_conflict' } });
    const { goal: sibling, worker: worker2 } = await assignedGoal(
      'Chart the southern reef.',
      deployment
    );
    expect(worker2.input).toContain('Chart the southern reef.');
    expect((await goal.read()).goal).toMatchObject({
      disposition: null,
      stopping: { reason: cancelReason },
    });
    await cancelWorker(sibling, worker2, 'Finish the southern chart.');
    await worker2.finish(CANCELLED);
    await expect
      .poll(async () => (await sibling.read()).goal.disposition?.kind, patient)
      .toBe('cancelled');

    // Disconnect the Host without proving stop, then restart Core past stop_deadline_at (~14m later)
    // so S8 moves Sandbox 1 to Lost past its bound and K6/G6_ settles Goal 1 deterministically.
    const { dataRoot } = goal.core();
    await host.disconnect();
    await goal.core().stop();
    const laterCore = await startCore({
      dataRoot,
      mode: 'server',
      identified: true,
      daysLater: 0.01,
    });
    const laterOwner = await openSession(laterCore, 'owner');
    const laterAdmin = await openSession(laterCore, 'administrator');
    const callOwner = (op: string, input: object = {}) =>
      laterCore.call(op, { workspaceId, ...input }, laterOwner.session);
    const callAdmin = (op: string, input: object = {}) =>
      laterCore.call(op, { workspaceId, ...input }, laterAdmin.session);

    // Past stop_deadline_at, Core settles Goal 1 into Failed (K6/G6_) with cleanupSummary and
    // zero Host/Sandbox/participant IDs in GoalView.
    await expect
      .poll(
        async () => ok(await callOwner('goal.read', goal.address)).goal.disposition?.kind,
        patient
      )
      .toBe('failed');
    const failedView = ok(await callOwner('goal.read', goal.address));
    // [C-G6_, C-G5]
    expect(failedView.goal.disposition).toMatchObject({
      kind: 'failed',
      reason: cancelReason,
    });
    expect(failedView.cleanupSummary).toEqual({
      unconfirmedWorkerCount: 1,
      requestedEnd: 'cancelled',
      requestedByActorId: goal.person.userId,
      requestedAt: expect.any(String),
      cleanupStillHeld: true,
    });
    const remaining = ok(
      await laterCore.call('administration.cleanup-read', {}, laterAdmin.session)
    ).items.filter(({ source }: { source: string }) => source === 'sandbox-runtime');
    expect(remaining).toMatchObject([{ target: { sandboxRuntimeId: sandbox1Id } }]);
    const expectPrivateIdsHidden = (view: unknown) => {
      const text = JSON.stringify(view);
      for (const id of [
        'stand-in-host',
        remaining[0].target.runtimeTargetId,
        sandbox1Id,
        worker1.place.spec.sandboxId,
        participant.participantId,
        worker1.place.spec.storage.storageRef,
      ]) {
        expect(id).toEqual(expect.any(String));
        expect(text).not.toContain(id);
      }
      expect(text).not.toMatch(/sbxi_|sp_|wst_|unresolvedIds/);
    };
    expectPrivateIdsHidden(failedView);
    expect(
      await callAdmin('workspace.backup-capture', {
        backupId: allocateEntityId('wsbak'),
        purpose: 'backup',
      })
    ).toMatchObject({ status: 409, body: { code: 'workspace_lifecycle_conflict' } });

    // Condition 8: a fresh Host Epoch proves Epoch 1 fenced (S13) and clears live claims ->
    // Goal 1 stays Failed with original cancel attribution, while cleanupStillHeld flips to false.
    const nextHost = host.another();
    nextHost.stops = true;
    await nextHost.connect();

    await expect
      .poll(
        async () => ok(await callOwner('goal.read', goal.address)).cleanupSummary?.cleanupStillHeld,
        patient
      )
      .toBe(false);
    const afterLateProof = ok(await callOwner('goal.read', goal.address));
    expect(afterLateProof.goal.disposition).toMatchObject({
      kind: 'failed',
      reason: cancelReason,
    });
    expect(afterLateProof.cleanupSummary).toEqual({
      unconfirmedWorkerCount: 1,
      requestedEnd: 'cancelled',
      requestedByActorId: goal.person.userId,
      requestedAt: failedView.cleanupSummary.requestedAt,
      cleanupStillHeld: false,
    });

    expectPrivateIdsHidden(afterLateProof);
    // The failed Goal no longer holds the backup after proof.
    await expect
      .poll(async () => {
        const reply = await callAdmin('workspace.backup-capture', {
          backupId: allocateEntityId('wsbak'),
          purpose: 'backup',
        });
        return reply.status === 200 ? reply.body?.disposition : reply.body?.code;
      }, patient)
      .toBe('sealed');
  }, 240_000);

  it('ends Cancelled when the Host proves the stop before the deadline', async () => {
    const { goal, worker } = await assignedGoal('Timely Lost recovery');
    const { host } = goal;
    host.stops = false;
    await cancelWorker(goal, worker, 'Stop before deadline.');
    await worker.finish(CANCELLED);
    await waitForClosing(goal, worker.place.spec.incarnationId);
    expect((await goal.read()).goal.disposition).toBeNull();
    host.stops = true;
    await host.restart();
    // [C-G7_]
    await expect
      .poll(async () => (await goal.read()).goal.disposition, patient)
      .toMatchObject({ kind: 'cancelled', reason: 'Stop before deadline.' });
    expect((await goal.read()).cleanupSummary).toBeUndefined();
  }, 240_000);
});
