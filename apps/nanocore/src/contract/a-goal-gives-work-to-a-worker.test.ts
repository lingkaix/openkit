// openkit-test-platform: posix
import { setTimeout } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { disposeCores, ok, removeMember } from '../test-support/core-process.js';
import {
  type CoordinatorView,
  dispatchFor,
  ended,
  handIn,
  type OpenGoal,
  openGoal,
  patient,
  planFirst,
  proposal,
  toolResource,
  whenIdle,
} from '../test-support/goal-work.js';
import { startModelProvider } from '../test-support/model-provider-stub.js';
import {
  accepted,
  CANCELLED,
  completeTurn,
  eventually,
  seedWorkers,
  startTask,
  type WorkerSeed,
  type WorkerTask,
} from '../test-support/outside-host.js';
import { reportOf, SUBMIT, useTool } from '../test-support/worker-tools.js';

/*
 * Contract of `A-FLT-57`, `A-POL-53` and `A-PRT-59` for the work of a Goal: its Coordinator gives
 * bounded Tasks to Workers under the Plan that a person approved, reads what came back, and hands in a
 * result. The Coordinator never has more rights than the responsible person has now, and its Workers
 * never have more than the Plan gives.
 */

let provider: Awaited<ReturnType<typeof startModelProvider>>;
let seed: WorkerSeed;

beforeAll(async () => {
  provider = await startModelProvider();
  seed = await seedWorkers(provider);
}, 300_000);
afterAll(async () => {
  await disposeCores();
  await provider.close();
});

const PLAN = 'goal.plan.approve';
const RESULT = 'goal.completion.accept';
/** The first card gets one Task. The Coordinator then only looks. */
const oneTask = (view: CoordinatorView) =>
  planFirst(view) ??
  (view.record.tasks.length + view.results.length === 0
    ? dispatchFor(view.record, 'Write the guide.')
    : { text: 'Given.' });

describe('the Coordinator of a Goal', () => {
  it('has the work done from the approved Plan to the accepted result', async () => {
    const goal = await openGoal(seed, provider, (view) => {
      const planning = planFirst(view);
      if (planning) return planning;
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
    await goal.decide(PLAN);
    const first = await goal.worker();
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
        planVersionId: record.activePlanVersionId,
        threadId: first.lineage.threadId,
        turns: [{ status: 'completed' }, { status: 'completed' }],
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
  }, 240_000);

  it('gives no work under a Plan, a card or an intent that has changed', async () => {
    const refusals: unknown[] = [];
    let stale: Record<string, unknown>[] = [];
    const goal = await openGoal(seed, provider, (view) => {
      const planning = planFirst(view);
      if (planning) return planning;
      const { record, results } = view;
      // The first active Plan gets a successor before any work.
      if (record.versions.length === 1)
        return results.length === 0
          ? { toolCalls: [{ name: 'goal_plan_propose', arguments: proposal(record) }] }
          : { text: 'A better Plan.' };
      if (record.requests.some(({ state }: { state: string }) => state === 'pending'))
        return { text: 'It waits.' };
      stale = [
        { planVersionId: record.versions[0].planVersionId },
        { cardRevision: record.cards[0].revision + 1 },
        { intentRevision: record.goal.intentRevision + 1 },
      ];
      refusals.splice(0, refusals.length, ...results.map(({ code }) => code));
      const next = stale[results.length];
      return next ? dispatchFor(record, 'Write the guide.', next) : { text: 'All refused.' };
    });
    await goal.decide(PLAN);
    await goal.shows('the second Plan', ({ versions }) => versions.length === 2);
    await goal.decide(PLAN);
    await expect
      .poll(async () => (await goal.items(goal.address.threadId)).at(-1)?.text, patient)
      .toBe('All refused.');
    expect(refusals).toEqual(stale.map(() => 'revision_conflict'));
    expect((await goal.read()).tasks).toEqual([]);
  }, 180_000);

  it('says under which intent it gave each Task, also while the Plan stays the same', async () => {
    let revise = async (): Promise<unknown> => undefined;
    const goal = await openGoal(seed, provider, async (view) => {
      const planning = planFirst(view);
      if (planning) return planning;
      const { record, results } = view;
      if (record.tasks.length > 0 || results.length === 2) return { text: 'Given.' };
      if (results.length === 0) return dispatchFor(record, 'Write the guide.');
      // The same words ask for new work, because the person wants something else now.
      await revise();
      return dispatchFor(record, 'Write the guide.', {
        intentRevision: record.goal.intentRevision + 1,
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
    await goal.decide(PLAN);
    const { goal: record, tasks } = await goal.shows('both Tasks', (view) =>
      view.tasks.length === 2 ? view : null
    );
    const planVersionId = record.activePlanVersionId;
    expect(tasks).toMatchObject([
      { planVersionId, intentRevision: 0 },
      { planVersionId, intentRevision: 1 },
    ]);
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
      'the person approved another Plan',
      async (goal: OpenGoal) => {
        // The Coordinator can still have the Turn in which it gave the work out.
        const proposed = await whenIdle(async () => {
          const { commitment, ...plan } = proposal(await goal.read());
          const other = { ...plan, commitment: { ...commitment, boundaries: 'One short file' } };
          return goal.call('goal.plan.propose', { ...goal.address, ...other });
        });
        ok(proposed);
        await goal.decide(PLAN);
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
      await goal.decide(PLAN);
      const { threadId, turns } = await goal.shows('the Task', ({ tasks }) => tasks[0]);
      await change(goal);
      await goal.host.connect();
      const again = await goal.worker();
      expect(again.lineage.threadId).not.toBe(threadId);
      expect(goal.host.turns).toEqual([again]);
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
      const planning = planFirst(view);
      if (planning) return planning;
      const { record, results } = view;
      refusals.push(...results.slice(-1).flatMap(({ code }) => code ?? []));
      const objective = ['Write the guide.', 'Write the summary.'][
        record.tasks.length + results.length
      ];
      return objective ? dispatchFor(record, objective) : { text: 'Given.' };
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
    await goal.decide(PLAN);
    await expect.poll(() => refusals, patient).toEqual(['scheduler_queue_full']);
    expect((await goal.read()).tasks).toMatchObject([{ turns: [{ status: 'pending' }] }]);
    for (const task of waiting) ok(await goal.call('turn.interrupt', task));
    await goal.host.connect();
    const first = await goal.worker();
    expect(first.input).toContain('Write the guide.');
    accepted(await first.finish());
    expect((await goal.worker([first])).input).toContain('Write the summary.');
    expect(refusals).toHaveLength(1);
  }, 240_000);

  it.each([
    ['the Task waited for a Host', false],
    ['the Host prepared the place', true],
  ])(
    'starts no Worker when the time of the Plan ended while %s',
    async (_when, isPlaced) => {
      let notAfter = '';
      const untilOver = () => setTimeout(Math.max(0, Date.parse(notAfter) - Date.now()));
      const goal = await openGoal(seed, provider, (view) => {
        const { record, results } = view;
        if (record.goal.activePlanVersionId === null) {
          if (record.cards.length > 0 || results.length !== 1)
            return planFirst(view) ?? { text: 'Proposed.' };
          notAfter = new Date(Date.now() + 30_000).toISOString();
          const plan = proposal(results[0], { notAfter });
          return { toolCalls: [{ name: 'goal_plan_propose', arguments: plan }] };
        }
        return record.tasks.length === 0 && results.length === 0
          ? dispatchFor(record, 'Write the guide.')
          : { text: 'Given.' };
      });
      const { host } = goal;
      host.answer = async ({ operation }) => {
        if (operation === 'session.open') await untilOver();
        return undefined;
      };
      if (!isPlaced) await host.disconnect();
      await goal.decide(PLAN);
      const { threadId, turns } = await goal.shows('the Task', ({ tasks }) => tasks[0]);
      const { turnId } = turns[0];
      if (!isPlaced) {
        await untilOver();
        await host.connect();
      }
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
      'with an Agent that the Plan does not name',
      () => ({ agentId: 'agent_other' }),
      (workspaceId: string) => [toolResource(workspaceId)],
    ],
    [
      'with a Tool that the Plan does not name',
      () => ({}),
      (workspaceId: string) => [toolResource(workspaceId), toolResource(workspaceId, 'other')],
    ],
    [
      'when the time of the Plan is over',
      () => ({ notAfter: new Date(Date.now() + 30_000).toISOString() }),
      (workspaceId: string) => [toolResource(workspaceId)],
    ],
  ])(
    'gives no work %s',
    async (_when, planOf, resources) => {
      const refusals: unknown[] = [];
      let planned: { agentId?: string; notAfter?: string } = {};
      const goal = await openGoal(seed, provider, async (view) => {
        const { record, results } = view;
        if (record.goal.activePlanVersionId === null) {
          if (record.cards.length > 0 || results.length !== 1)
            return planFirst(view) ?? { text: 'Proposed.' };
          planned = planOf();
          const plan = proposal(results[0], planned);
          return { toolCalls: [{ name: 'goal_plan_propose', arguments: plan }] };
        }
        refusals.push(...results.slice(refusals.length).map(({ code }) => code));
        if (planned.notAfter) await setTimeout(Date.parse(planned.notAfter) - Date.now());
        return results.length === 0
          ? dispatchFor(record, 'Write the guide.', {}, resources(seed.team.workspaceId))
          : { text: 'Refused.' };
      });
      await goal.decide(PLAN);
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
        const planning = planFirst(view);
        if (planning) return planning;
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
    await goal.decide(PLAN);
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
    let foreign = { threadId: '', artifactId: '' };
    const goal = await openGoal(seed, provider, (view) => {
      const planning = planFirst(view);
      if (planning) return planning;
      const { threadId, artifactId } = foreign;
      answers.splice(0, answers.length, ...view.results.map(({ code }) => code));
      const next = [
        { name: 'thread_items', arguments: { threadId } },
        { name: 'artifact_read', arguments: { artifactId } },
      ][view.results.length];
      return next ? { toolCalls: [next] } : { text: 'Nothing to read.' };
    });
    const { id: threadId } = ok(
      await goal.call('thread.create', { name: 'Other work', visibility: 'workspace' })
    );
    const { artifactId } = ok(
      await goal.call('artifact.import-inline', {
        title: 'Other file',
        mediaType: 'text/plain',
        byteLength: 5,
        contentDigest: 'sha256:486ea46224d1bb4fb680f34f7c9ad96a8f24ec88be73ea8e5a6c65260e9cb8a7',
        contentBase64: Buffer.from('world').toString('base64'),
      })
    );
    foreign = { threadId, artifactId };
    await goal.decide(PLAN);
    await expect
      .poll(async () => (await goal.items(goal.address.threadId)).at(-1)?.text, patient)
      .toBe('Nothing to read.');
    expect(answers).toEqual(['not_found', 'not_found']);
  }, 180_000);

  it.each([
    ['waits for a Host', false],
    ['has a Worker', true],
  ])(
    'gives the same Task when Core crashes and the Task %s',
    async (_state, works) => {
      const given: { threadId: string; turnId: string }[] = [];
      const goal = await openGoal(seed, provider, (view) => {
        const planning = planFirst(view);
        if (planning) return planning;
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
      await goal.decide(PLAN);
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

describe('a Goal that a person cancels while a Worker works', () => {
  it('stops the Worker, and ends when the Worker has ended', async () => {
    const goal = await openGoal(seed, provider, oneTask);
    await goal.decide(PLAN);
    const worker = await goal.worker();
    await expect
      .poll(async () => (await goal.items(goal.address.threadId)).at(-1)?.text, patient)
      .toBe('Given.');
    const { goal: before } = await goal.read();
    const cancelPreview = ok(
      await goal.call('work.cascade-preview', {
        ...goal.address,
        action: 'goal.cancel',
      })
    );
    const { goal: stopping } = ok(
      await goal.call('goal.cancel', {
        ...goal.address,
        reason: 'It is not needed any more.',
        expectedRevision: before.changeRevision,
        ...(cancelPreview.confirmationRequired
          ? { confirmCascadeDigest: cancelPreview.confirmationDigest }
          : {}),
      })
    );
    expect(stopping).toMatchObject({ disposition: null, stopping: { reason: expect.any(String) } });
    // Nothing new starts meanwhile, and the Goal says that it stops as long as the Worker runs.
    const { threadId } = worker.lineage;
    expect(await goal.call('task.start', { threadId, input: 'Go on.' })).toMatchObject({
      status: 409,
      body: { code: 'task_ended' },
    });
    await eventually(
      'the stop of the Worker',
      async () => goal.host.commands.find(({ operation }) => operation === 'turn.interrupt'),
      goal.host
    );
    await worker.finish(CANCELLED);
    expect(await ended(goal, worker)).toMatchObject({ status: 'interrupted' });
    await expect
      .poll(async () => (await goal.read()).goal.disposition, patient)
      .toMatchObject({ kind: 'cancelled', reason: 'It is not needed any more.' });
  }, 240_000);
});
