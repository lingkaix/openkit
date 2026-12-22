// openkit-test-platform: posix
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
  endOfTask,
  eventually,
  type OutsideHost,
  openWorkers,
  readTask,
  seedWorkers,
  startTask,
  type WorkerSeed,
  type WorkerTask,
  type WorkerTurn,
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

/** The Worker asks the person who is responsible for its Turn one question. */
async function ask(turn: WorkerTurn, requestId: string): Promise<void> {
  const reply = await turn.tool('openkit-work', 'work_input_request', {
    requestId,
    prompt: 'Which one?',
    questions: [
      {
        id: 'side',
        header: 'Side',
        question: 'Left or right?',
        options: null,
        isOther: false,
        isSecret: false,
      },
    ],
  });
  accepted(reply);
  expect(reply.text).toContain('pending-input');
}

function answer(core: Core, person: Person, task: WorkerTask, requestId: string, text: string) {
  const { workspaceId, threadId } = task;
  const answers = { side: [text] };
  const input = { workspaceId, threadId, requestId, userInputRequestId: requestId, answers };
  return core.call('question.answer', input, person.session, requestId);
}

/** Starts one Task whose Worker asks a question and ends its Turn. */
async function askingTask(core: Core, host: OutsideHost, person: Person) {
  const requestId = randomUUID();
  const ordinary = host.worker;
  host.worker = async (turn) => {
    await turn.start();
    await ask(turn, requestId);
    accepted(await turn.finish());
  };
  const task = await startTask(core, seed.team.workspaceId, person);
  expect((await endOfTask(core, host, task, person)).status).toBe('completed');
  host.worker = ordinary;
  return { task, requestId };
}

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
  it('comes from the responsible person and reaches the next Turn of the same Thread, once', async () => {
    // A-PRT-67, A-FLT-60
    const { owner, member } = seed.team;
    const { core, host } = await openWorkers(seed);
    const asking = await askingTask(core, host, owner);
    const other = await askingTask(core, host, owner);

    // Another member sees the Thread, but the question is not theirs.
    const foreign = await answer(core, member, asking.task, asking.requestId, 'Up');
    expect(foreign.status).toBe(403);
    await moment();
    expect(host.turns).toHaveLength(2);

    for (let repeat = 0; repeat < 2; repeat++)
      expect(
        (await answer(core, owner, asking.task, asking.requestId, 'Left, exactly')).status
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
    const { owner } = seed.team;
    const { core, host } = await openWorkers(seed);
    const first = await askingTask(core, host, owner);
    const second = await askingTask(core, host, owner);
    ok(await answer(core, owner, second.task, second.requestId, 'Right'));
    await eventually(
      'the end of the first delivery',
      async () => {
        if (!turnsIn(host, second.task)[1]) return undefined;
        return (await newestTurn(core, second.task, owner)).completedAt ?? undefined;
      },
      host
    );
    ok(await answer(core, owner, first.task, first.requestId, 'Left'));
    const next = await eventually('the second answer', async () => turnsIn(host, first.task)[1]);
    expect(next.input).toContain('Left');
  });

  it('leaves the Workspace free for later work', async () => {
    // A-SBX-30, A-PRT-67
    const { workspaceId, owner } = seed.team;
    const { core, host } = await openWorkers(seed);
    const { task, requestId } = await askingTask(core, host, owner);
    ok(await answer(core, owner, task, requestId, 'Left'));
    const { lineage } = await eventually('the answer', async () => turnsIn(host, task)[1], host);
    const answered = { ...task, turnId: lineage.turnId };
    expect((await endOfTask(core, host, answered, owner)).status).toBe('completed');

    const later = await startTask(core, workspaceId, owner);
    expect((await endOfTask(core, host, later, owner)).status).toBe('completed');
  });

  it('is not sent again after a crash during its delivery, and is not reported as handled', async () => {
    // A-FLT-2, A-FLT-59, A-FLT-60, A-PRT-67
    const { owner } = seed.team;
    const { core, host } = await openWorkers(seed);
    const { task, requestId } = await askingTask(core, host, owner);
    host.worker = (turn) => turn.start();
    ok(await answer(core, owner, task, requestId, 'Left'));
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
    const asking = await askingTask(core, host, member);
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
    ok(await answer(core, member, task, asking.requestId, 'Left'));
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
