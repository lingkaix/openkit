import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type Core,
  disposeCores,
  ok,
  type Person,
  removeMember,
  startCore,
} from '../test-support/core-process.js';
import { dispatchFor, ended, openGoal, toolResource } from '../test-support/goal-work.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  accepted,
  answerQuestion,
  askingTask,
  askQuestion,
  endOfTask,
  eventually,
  type OutsideHost,
  openWorkers,
  readTask,
  seedWorkers,
  startTask,
  toolResult,
  type WorkerSeed,
  type WorkerTask,
  workerTurn,
} from '../test-support/outside-host.js';

let provider: ModelProvider;
let seed: WorkerSeed;

beforeAll(async () => {
  provider = await startModelProvider();
  seed = await seedWorkers(provider);
});

afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

/** Proven negative-evidence wait across a full Core/Coordinator wake window when no positive event marks the absence of an unwanted start. */
const moment = () => new Promise((resolve) => setTimeout(resolve, 3_000));

/** The Turns that Core started for one Thread, in their order. */
const turnsIn = (host: OutsideHost, { threadId }: WorkerTask) =>
  host.turns.filter(({ lineage }) => lineage.threadId === threadId);

/** The newest Turn of a Thread as its reader sees it. */
async function newestTurn(core: Core, { workspaceId, threadId }: WorkerTask, reader: Person) {
  const input = { workspaceId, threadId, limit: 100 };
  const { items } = ok(await core.call('thread.items', input, reader.session));
  return readTask(core, { workspaceId, threadId, turnId: items.at(-1).turnId }, reader);
}

describe('the answer to a question of a Worker', () => {
  it('refuses repeated field IDs before publishing either question', async () => {
    const { workspaceId, owner } = seed.team;
    const { core, host } = await openWorkers(seed);
    host.worker = (turn) => turn.start();
    const task = await startTask(core, workspaceId, owner);
    const worker = await workerTurn(host, task);
    const requestId = randomUUID();
    const field = { id: 'side', header: 'Side', options: null, isOther: false, isSecret: false };
    const ask = (second: string) =>
      worker.tool('openkit-work', 'work_input_request', {
        requestId,
        prompt: 'Choose two sides.',
        questions: [
          { ...field, question: 'Which side for A?' },
          { ...field, id: second, question: 'Which side for B?' },
        ],
      });
    const refused = await ask('side');
    accepted(refused);
    expect(JSON.parse(refused.text).result).toMatchObject({
      isError: true,
      structuredContent: { code: 'invalid_request' },
    });
    const { items } = ok(
      await core.call('thread.items', { workspaceId, threadId: task.threadId }, owner.session)
    );
    expect(items).not.toContainEqual(expect.objectContaining({ type: 'user-input-request' }));
    expect(toolResult(await ask('other'))).toMatchObject({ status: 'pending-input', requestId });
    accepted(await worker.finish());
    await endOfTask(core, host, task, owner);
    host.worker = (turn) => turn.start();
    const answer = (answers: Record<string, string[]>, commandId = randomUUID()) =>
      core.call(
        'question.answer',
        {
          workspaceId,
          threadId: task.threadId,
          userInputRequestId: requestId,
          requestId: commandId,
          answers,
        },
        owner.session,
        commandId
      );
    for (const answers of [
      { side: ['Left'] },
      { side: ['Left'], other: ['Right'], extra: ['Up'] },
      { side: [], other: ['Right'] },
      { side: ['Left', 'Right'], other: ['Right'] },
      { side: [''], other: ['Right'] },
    ]) {
      expect(await answer(answers)).toMatchObject({
        status: 400,
        body: { code: 'invalid_request' },
      });
    }
    const correct = { other: ['Right'], side: ['Left'] };
    const commandId = randomUUID();
    ok(await answer(correct, commandId));
    ok(await answer(correct, commandId));
    const next = await eventually('both answers', async () => turnsIn(host, task)[1], host);
    expect(next.input).toContain('Right');
    expect(next.input).toContain('Left');
    expect(turnsIn(host, task)).toHaveLength(2);
    accepted(await next.finish());
  });

  it('leaves an unanswered Worker question open after an unrelated answer', async () => {
    const { workspaceId, owner } = seed.team;
    const { core, host } = await openWorkers(seed);
    const { task, requestId } = await askingTask(core, host, workspaceId, owner);
    const commandId = randomUUID();
    const refused = await core.call(
      'question.answer',
      {
        workspaceId,
        threadId: task.threadId,
        userInputRequestId: requestId,
        requestId: commandId,
        answers: { other: ['Upwards'] },
      },
      owner.session,
      commandId
    );
    expect(refused).toMatchObject({ status: 400, body: { code: 'invalid_request' } });
    ok(await answerQuestion(core, owner, task, requestId, 'Right'));
    const next = await eventually('the corrected answer', async () => turnsIn(host, task)[1], host);
    expect(next.input).toContain('Right');
    expect(next.input).not.toContain('Upwards');
  });

  it('comes from the responsible person and reaches the next Turn of the same Thread, once', async () => {
    // A-PRT-67, A-FLT-60
    const { workspaceId, owner, member } = seed.team;
    const { core, host } = await openWorkers(seed);
    const asking = await askingTask(core, host, workspaceId, owner);
    const other = await askingTask(core, host, workspaceId, owner);

    // Another member sees the Thread, but the question is not theirs.
    const foreign = await answerQuestion(core, member, asking.task, asking.requestId, 'Up');
    expect(foreign.status).toBe(403);
    await moment();
    expect(host.turns).toHaveLength(2);

    for (let repeat = 0; repeat < 2; repeat++)
      expect(
        (await answerQuestion(core, owner, asking.task, asking.requestId, 'Left, exactly')).status
      ).toBe(200);
    const next = await eventually('the answer', async () => turnsIn(host, asking.task)[1], host);
    expect(next.input).toContain('Left, exactly');
    expect(next.input).toContain(asking.requestId);
    expect(next.input).not.toContain(other.requestId);
    await moment();
    expect(host.turns).toHaveLength(3);
    expect(turnsIn(host, other.task)).toHaveLength(1);
  });

  it('is delivered when it arrives just after another Worker ended', async () => {
    // A-PRT-67
    const { workspaceId, owner } = seed.team;
    const { core, host } = await openWorkers(seed);
    const first = await askingTask(core, host, workspaceId, owner);
    const second = await askingTask(core, host, workspaceId, owner);
    ok(await answerQuestion(core, owner, second.task, second.requestId, 'Right'));
    await eventually(
      'the end of the first delivery',
      async () => {
        if (!turnsIn(host, second.task)[1]) return undefined;
        return (await newestTurn(core, second.task, owner)).completedAt ?? undefined;
      },
      host
    );
    ok(await answerQuestion(core, owner, first.task, first.requestId, 'Left'));
    const next = await eventually('the second answer', async () => turnsIn(host, first.task)[1]);
    expect(next.input).toContain('Left');
  });

  it('leaves the Workspace free for later work', async () => {
    // A-SBX-30, A-PRT-67
    const { workspaceId, owner } = seed.team;
    const { core, host } = await openWorkers(seed);
    const { task, requestId } = await askingTask(core, host, workspaceId, owner);
    ok(await answerQuestion(core, owner, task, requestId, 'Left'));
    const { lineage } = await eventually('the answer', async () => turnsIn(host, task)[1], host);
    const answered = { ...task, turnId: lineage.turnId };
    expect((await endOfTask(core, host, answered, owner)).status).toBe('completed');

    const later = await startTask(core, workspaceId, owner);
    expect((await endOfTask(core, host, later, owner)).status).toBe('completed');
  });

  it('is given back when the Worker of a Goal cannot start, and waits for the next event of the Task', async () => {
    // A-PRT-65, A-PRT-66
    const { workspaceId, owner } = seed.team;
    const resources = [toolResource(workspaceId, 'work_input_request')];
    let coordinatorCalls = 0;
    let coordinatorSaw: unknown;
    const goal = await openGoal(
      seed,
      provider,
      ({ record, results }) => {
        coordinatorCalls += 1;
        coordinatorSaw = record.tasks[0]?.turns;
        return record.tasks.length + results.length === 0
          ? dispatchFor(record, 'Ask before you go on.', {}, resources)
          : { text: 'Waiting.' };
      },
      owner,
      { resources }
    );
    const { host } = goal;
    await goal.selectCard();
    const asking = await goal.worker();
    const { threadId } = asking.lineage;
    const requestId = randomUUID();
    await askQuestion(asking, requestId);
    accepted(await asking.finish());
    await ended(goal, asking);
    const turnsOfTask = async (): Promise<{ readonly turnId: string }[]> =>
      (await goal.read()).tasks[0].turns;

    // The Host makes no Sandbox, so the Turn that carries the answer ends before its Worker starts.
    host.creates = false;
    const task = { workspaceId, threadId, turnId: asking.lineage.turnId };
    ok(await answerQuestion(goal.core(), owner, task, requestId, 'Left, exactly'));
    const refused = await eventually('the refused delivery', async () => {
      const [, delivery] = await turnsOfTask();
      if (!delivery) return undefined;
      const turn = await goal.turn(threadId, delivery.turnId);
      return turn.completedAt ? turn : undefined;
    });
    expect(refused).toMatchObject({ status: 'failed', startedAt: null });
    // The Coordinator may consider that end once. After it nothing happens in the Goal.
    await eventually('the Coordinator saw the refused delivery', async () =>
      Array.isArray(coordinatorSaw) &&
      coordinatorSaw.some(
        (entry: { readonly turnId?: string; readonly status?: string }) =>
          entry.turnId === refused.id && entry.status === 'failed'
      )
        ? true
        : undefined
    );
    const callsAfterTheEnd = coordinatorCalls;
    await moment();
    expect(await turnsOfTask()).toHaveLength(2);
    expect(coordinatorCalls).toBe(callsAfterTheEnd);

    // The person reads the refused Turn, and the Coordinator got the same.
    const { turns } = (await goal.read()).tasks[0];
    expect(turns.at(-1)).toMatchObject({ turnId: refused.id, status: 'failed' });
    expect(refused.error).toMatchObject({ message: expect.any(String) });
    expect(coordinatorSaw).toEqual(turns);

    // No change of the Goal makes its Host work again, so none of them is such an event.
    const revision = async () => ({
      ...goal.address,
      expectedRevision: (await goal.read()).goal.changeRevision,
    });
    const { settings } = (await goal.read()).goal;
    const otherCard = { disposition: 'backlog' };
    const changes = {
      cadence: async () =>
        goal.call('goal.settings.update', {
          ...(await revision()),
          settings: { ...settings, reviewCadenceSeconds: 86_400 },
        }),
      'another card': async () => {
        const { cards } = await goal.selectCard('Write a file later', otherCard);
        const { cardId, revision: expectedRevision } = cards.find(
          (card: { disposition: string }) => card.disposition === 'backlog'
        );
        const description = 'Write a file next week';
        const edit = { cardId, expectedRevision, description, ...otherCard };
        return goal.call('goal.card.edit', { ...goal.address, ...edit });
      },
      pause: async () =>
        goal.call('goal.pause', { ...(await revision()), reason: 'The Host needs a repair.' }),
      resume: async () => goal.call('goal.resume', await revision()),
    };
    for (const [change, make] of Object.entries(changes)) {
      ok(await make());
      await moment();
      expect(await turnsOfTask(), change).toHaveLength(2);
    }

    // The next Turn of the Task takes the answer with it.
    host.creates = true;
    const { turn } = ok(await goal.call('task.start', { threadId, input: 'Go on now.' }));
    const next = await goal.worker([asking]);
    expect(next.lineage.turnId).toBe(turn.id);
    expect(next.input.split('Left, exactly')).toHaveLength(2);
    expect(next.input).toContain(requestId);
    accepted(await next.finish());
    await ended(goal, next);
    await moment();
    expect(await turnsOfTask()).toHaveLength(3);
    expect(turnsIn(host, task)).toHaveLength(2);
  }, 120_000);

  it('waits while other work takes the only place of the Goal, and then reaches its Worker once', async () => {
    // A-PRT-65, A-PRT-67
    const { workspaceId, owner } = seed.team;
    const resources = [toolResource(workspaceId, 'work_input_request')];
    let coordinatorCalls = 0;
    const goal = await openGoal(
      seed,
      provider,
      ({ record, results }) => {
        coordinatorCalls += 1;
        const { tasks, cards } = record;
        const free = cards.find(
          ({ cardId }: { cardId: string }) =>
            !tasks.some((task: { cardId: string }) => task.cardId === cardId)
        );
        if (results.length > 0 || !free) return { text: 'Waiting.' };
        const card = { cardId: free.cardId, cardRevision: free.revision };
        return dispatchFor(record, 'Ask before you go on.', card, resources);
      },
      owner,
      { resources }
    );
    const { host } = goal;
    await goal.selectCard();
    const asking = await goal.worker();
    const { threadId, turnId } = asking.lineage;
    const task = { workspaceId, threadId, turnId };
    const requestId = randomUUID();
    await askQuestion(asking, requestId);
    accepted(await asking.finish());
    await ended(goal, asking);
    /** The Turns of the Task that asked, also one that waits or never reached the Host. */
    const turnsOfTask = async (): Promise<string[]> =>
      (await goal.read()).tasks
        .find((found: { threadId: string }) => found.threadId === threadId)
        .turns.map((turn: { turnId: string }) => turn.turnId);

    // The Goal may have one Task at work, and that is another one.
    await moment();
    const { changeRevision: expectedRevision, settings } = (await goal.read()).goal;
    ok(
      await goal.call('goal.settings.update', {
        ...goal.address,
        expectedRevision,
        settings: { ...settings, maxConcurrentTasks: 1 },
      })
    );
    await goal.selectCard('Write the other file');
    const other = await goal.worker([asking]);
    expect(other.lineage.threadId).not.toBe(threadId);
    await moment();
    const callsBeforeTheAnswer = coordinatorCalls;
    ok(await answerQuestion(goal.core(), owner, task, requestId, 'Left, exactly'));
    await moment();
    expect(turnsIn(host, task)).toHaveLength(1);
    expect(await turnsOfTask()).toEqual([turnId]);
    expect(coordinatorCalls).toBe(callsBeforeTheAnswer);

    accepted(await other.finish());
    await ended(goal, other);
    const next = await eventually('the answer', async () => turnsIn(host, task)[1], host);
    expect(next.input.split('Left, exactly')).toHaveLength(2);
    expect(next.input).toContain(requestId);
    accepted(await next.finish());
    await ended(goal, next);
    await moment();
    expect(turnsIn(host, task)).toHaveLength(2);
    expect(await turnsOfTask()).toEqual([turnId, next.lineage.turnId]);
  }, 120_000);

  it('is not sent again after a crash during its delivery, and is not reported as handled', async () => {
    // A-FLT-2, A-FLT-59, A-FLT-60, A-PRT-67
    const { workspaceId, owner } = seed.team;
    const { core, host } = await openWorkers(seed);
    const { task, requestId } = await askingTask(core, host, workspaceId, owner);
    host.worker = (turn) => turn.start();
    ok(await answerQuestion(core, owner, task, requestId, 'Left'));
    await eventually('the answer', async () => turnsIn(host, task)[1], host);
    await core.kill();
    await host.disconnect();

    const next = await startCore({ dataRoot: core.dataRoot, mode: 'server', identified: true });
    await host.connect();
    const turn = await eventually(
      'reconciled terminal delivery turn',
      async () => {
        const latest = await newestTurn(next, task, owner);
        return latest.completedAt ? latest : undefined;
      },
      host
    );
    expect(host.failure).toBeUndefined();
    expect(turnsIn(host, task)).toHaveLength(2);
    expect(turn.status).not.toBe('completed');
    expect(turn.error).toMatchObject({ code: expect.any(String), message: expect.any(String) });
  });
});

describe('an answer for a person who was removed before its delivery', () => {
  let core: Core;
  let host: OutsideHost;
  let task: WorkerTask;

  beforeAll(async () => {
    const { workspaceId, owner, member } = seed.team;
    ({ core, host } = await openWorkers(seed));
    const asking = await askingTask(core, host, workspaceId, member);
    task = asking.task;

    // Other work holds the only place on the Host, so the answer waits.
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    host.worker = async (turn) => {
      await turn.start();
      await held;
      accepted(await turn.finish());
    };
    const running = await startTask(core, workspaceId, owner);
    await workerTurn(host, running);
    const waiting = await startTask(core, workspaceId, owner);
    ok(await answerQuestion(core, member, task, asking.requestId, 'Left'));
    await removeMember(core, workspaceId, owner, member);
    release();
    await endOfTask(core, host, waiting, owner);
    await eventually(
      'closed-out outcome turn after member removal',
      async () => {
        const latest = await newestTurn(core, task, owner);
        return latest.id !== task.turnId && latest.completedAt ? latest : undefined;
      },
      host
    );
  });

  it('starts no Worker, in the name of that person or of anybody else', () => {
    // A-PRT-70, A-POL-26, A-POL-104
    expect(host.failure).toBeUndefined();
    expect(turnsIn(host, task)).toHaveLength(1);
  });

  it('does not keep the Thread busy for the others', async () => {
    // A-PRT-70
    const { owner } = seed.team;
    expect((await newestTurn(core, task, owner)).completedAt).not.toBeNull();
    const more = await startTask(core, task.workspaceId, owner, task.threadId);
    expect((await endOfTask(core, host, more, owner)).status).toBe('completed');
  });
});
