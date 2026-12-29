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
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  accepted,
  answerQuestion,
  askingTask,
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

const moment = () => new Promise((resolve) => setTimeout(resolve, 3000));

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
    await moment();
    expect(host.failure).toBeUndefined();
    expect(turnsIn(host, task)).toHaveLength(2);
    const turn = await newestTurn(next, task, owner);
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
    await moment();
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
