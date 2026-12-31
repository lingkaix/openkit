// openkit-test-platform: posix
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type Core,
  disposeCores,
  MOVABLE_CLOCK,
  ok,
  startCore,
} from '../test-support/core-process.js';
import { dispatchFor, openGoal, patient } from '../test-support/goal-work.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  endOfTask,
  firstRun,
  type OutsideHost,
  openWorkers,
  scheduleWork,
  seedWorkers,
  startTask,
  type WorkerSeed,
  type WorkerTask,
  type WorkerTurn,
  workerTurn,
} from '../test-support/outside-host.js';

/*
 * Core accepts the final report of a Worker, and then it, or the Host, is lost before the Turn has its
 * end. The report stays the end of the Turn (A-FLT-48, A-FLT-57). Core gets what the Worker left from
 * where it still is, and the Worker never runs again (A-FLT-1, A-FLT-2). What is gone for good is named
 * and not called complete (A-FLT-87).
 */

const ANSWER = 'The harbour is quiet.';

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

/** A Worker that says one answer and reports that it completed its work. */
const answering = async (turn: WorkerTurn) => {
  await turn.start();
  turn.say(ANSWER);
  await turn.finish();
};

const again = (core: Core) =>
  startCore({ dataRoot: core.dataRoot, mode: 'server', identified: true, ...MOVABLE_CLOCK });

const readTurn = async (core: Core, task: WorkerTask) =>
  ok(await core.call('turn.read', { ...task }, seed.team.owner.session));

const answers = (turn: { items: { type: string; text?: string }[] }) =>
  turn.items.filter(({ type }) => type === 'assistant-message').map(({ text }) => text);

/** Keeps the next question for the answer of a Worker open until the case lets it go, with the answer or without. */
function holdTheAnswer(host: OutsideHost) {
  const ordinary = host.exported;
  let asked = () => {};
  const isAsked = new Promise<void>((resolve) => {
    asked = resolve;
  });
  let letGo = (_withAnswer: boolean) => {};
  const isLetGo = new Promise<boolean>((resolve) => {
    letGo = resolve;
  });
  host.exported = async (path, turn) => {
    host.exported = ordinary;
    asked();
    return (await isLetGo) ? ordinary(path, turn) : null;
  };
  return { isAsked, letGo };
}

/** The moments after the report of the Worker at which a case can lose a process. */
const MOMENTS = {
  'nothing of its files is here': (host: OutsideHost, lose: () => Promise<void>) => {
    host.exported = async () => {
      await lose();
      return null;
    };
  },
  'one file of its answer is here': (host: OutsideHost, lose: () => Promise<void>) => {
    host.exported = async (path, turn) => {
      if (!path.endsWith('/items.jsonl')) return turn.transcript(path);
      await lose();
      return null;
    };
  },
  'its answer is here, and its changed files are not': (
    host: OutsideHost,
    lose: () => Promise<void>
  ) => {
    host.beforeChecks = async (mode) => {
      if (mode === 'capture') await lose();
    };
  },
  'everything is here, and the Turn has no end yet': (
    host: OutsideHost,
    lose: () => Promise<void>
  ) => {
    host.answer = async ({ operation }) => {
      if (operation === 'session.close') await lose();
      return undefined;
    };
  },
};
type Moment = keyof typeof MOMENTS;

/** Runs one Task until Core has the report of its Worker, and loses Core at the moment that the case names. */
async function loseCoreAfterTheReport(moment: Moment, count = 1) {
  const { workspaceId, owner } = seed.team;
  const { core, host } = await openWorkers(seed);
  const { exported, beforeChecks, answer } = host;
  let running = core;
  let losses = 0;
  let lost = () => {};
  const isLost = new Promise<void>((resolve) => {
    lost = resolve;
  });
  host.worker = answering;
  MOMENTS[moment](host, async () => {
    losses += 1;
    if (losses === count) Object.assign(host, { exported, beforeChecks, answer });
    await running.kill();
    lost();
  });
  const task = await startTask(core, workspaceId, owner);
  await isLost;
  await host.disconnect();
  return {
    ...{ core, host, task, losses: () => losses },
    /** Starts Core again, and connects its Host when the case did what it has to do before. */
    restart: async (beforeTheHost: (core: Core) => Promise<void> = async () => {}) => {
      running = await again(core);
      await beforeTheHost(running);
      await host.connect();
      return running;
    },
  };
}

async function expectTheReportedEnd(core: Core, host: OutsideHost, task: WorkerTask) {
  const { owner, workspaceId } = seed.team;
  const turn = await endOfTask(core, host, task, owner);
  expect(turn).toMatchObject({ status: 'completed', error: null });
  expect(answers(turn)).toEqual([ANSWER]);
  expect(host.turns).toHaveLength(1);
  // The place and the Thread are free, and the next Turn of the Thread starts from this one.
  const next = await startTask(core, workspaceId, owner, task.threadId);
  expect((await endOfTask(core, host, next, owner)).status).toBe('completed');
}

describe('a Worker that reported its end before Core died', () => {
  it.each(Object.keys(MOMENTS) as Moment[])(
    'has completed its Turn with its answer when %s',
    async (moment) => {
      // A-FLT-1, A-FLT-48, A-FLT-57
      const { host, task, restart } = await loseCoreAfterTheReport(moment);
      await expectTheReportedEnd(await restart(), host, task);
    },
    180_000
  );

  it('has completed its Turn also when the Host comes back later than Core', async () => {
    // A-FLT-48, A-FLT-57
    const { host, task, restart } = await loseCoreAfterTheReport('nothing of its files is here');
    const next = await restart(async (core) => {
      await core.passTime(45_000);
      expect((await readTurn(core, task)).completedAt).toBeNull();
    });
    await expectTheReportedEnd(next, host, task);
  }, 180_000);

  it('has completed its Turn also when Core dies again while it gets the answer', async () => {
    // A-FLT-15, A-FLT-57
    const { host, task, restart, losses } = await loseCoreAfterTheReport(
      'nothing of its files is here',
      2
    );
    await restart();
    await expect.poll(losses, { timeout: 60_000 }).toBe(2);
    await host.disconnect();
    await expectTheReportedEnd(await restart(), host, task);
  }, 240_000);

  it('has completed its Turn also when another Turn already waits for its place', async () => {
    // A-FLT-48, A-FLT-57
    const { workspaceId, owner } = seed.team;
    const { host, task, restart } = await loseCoreAfterTheReport('nothing of its files is here');
    const { isAsked, letGo } = holdTheAnswer(host);
    const core = await restart();
    await isAsked;
    const other = await startTask(core, workspaceId, owner);
    await expect
      .poll(async () => (await readTurn(core, other)).startWait?.reason, patient)
      .toBe('host_places_in_use');
    expect(host.turns).toHaveLength(1);
    letGo(true);
    const turn = await endOfTask(core, host, task, owner);
    expect(turn).toMatchObject({ status: 'completed', error: null });
    expect(answers(turn)).toEqual([ANSWER]);
    expect((await endOfTask(core, host, other, owner)).status).toBe('completed');
  }, 180_000);

  it('has not completed its Turn when its answer is gone with the Host, and the Turn says so', async () => {
    // A-FLT-59, A-FLT-87
    const { owner } = seed.team;
    const { core, host, task } = await loseCoreAfterTheReport('nothing of its files is here');
    const next = await again(core);
    await host.restart();
    const turn = await endOfTask(next, host, task, owner);
    expect(turn).toMatchObject({ status: 'failed', error: { code: 'worker_answer_unavailable' } });
    expect(answers(turn)).toEqual([]);
    expect(host.turns).toHaveLength(1);
  }, 180_000);

  it.each(['a crash', 'an orderly stop'])(
    'has not completed its Turn when the Host never comes back after %s of Core, and the Turn ends',
    async (loss) => {
      // A-FLT-54, A-FLT-59, A-FLT-87
      const { workspaceId, owner } = seed.team;
      const { core, host } = await openWorkers(seed);
      const { isAsked, letGo } = holdTheAnswer(host);
      host.worker = answering;
      const task = await startTask(core, workspaceId, owner);
      await isAsked;
      await (loss === 'a crash' ? core.kill() : core.stop());
      letGo(false);
      await host.disconnect();

      const next = await again(core);
      await next.passTime(61_000);
      const turn = await endOfTask(next, host, task, owner);
      expect(turn).toMatchObject({
        status: 'failed',
        error: { code: 'worker_answer_unavailable' },
      });
      expect(answers(turn)).toEqual([]);
    },
    240_000
  );
});

describe('a Turn that a person stopped before Core died', () => {
  it('is stopped, also when its Worker had reported that it completed the work', async () => {
    // A-FLT-41, A-FLT-77
    const { workspaceId, owner } = seed.team;
    const { core, host } = await openWorkers(seed);
    const isDead = loseCoreAtTheAnswer(host, () => core.kill());
    host.worker = (turn) => turn.start();
    const task = await startTask(core, workspaceId, owner);
    const worker = await workerTurn(host, task);
    ok(await core.call('turn.interrupt', { ...task }, owner.session));
    worker.say(ANSWER);
    await worker.finish();
    await isDead;
    await host.disconnect();

    const next = await again(core);
    await host.connect();
    expect(await endOfTask(next, host, task, owner)).toMatchObject({
      ...{ status: 'interrupted', error: { code: 'turn_interrupted' } },
    });
    expect(host.turns).toHaveLength(1);
  }, 180_000);
});

/** Loses Core when it asks for the answer of the next Worker that reported its end. */
function loseCoreAtTheAnswer(host: OutsideHost, lose: () => Promise<unknown>): Promise<void> {
  const ordinary = host.exported;
  return new Promise((resolve) => {
    host.exported = async () => {
      host.exported = ordinary;
      await lose();
      resolve();
      return null;
    };
  });
}

describe('what waits for the end of a Worker that reported it before Core died', () => {
  it('is a Goal whose Coordinator then sees one completed Task, and gives the work once', async () => {
    // A-FLT-1, A-FLT-57, A-FLT-60
    const seen: string[] = [];
    const goal = await openGoal(seed, provider, (view) => {
      const [task] = view.record.tasks;
      if (task) seen.push(task.turns.map(({ status }: { status: string }) => status).join());
      return task || view.results.length > 0
        ? { text: 'I look at the work.' }
        : dispatchFor(view.record, 'Write the guide.');
    });
    const { host } = goal;
    await goal.selectCard();
    const worker = await goal.worker();
    const isDead = loseCoreAtTheAnswer(host, goal.crash);
    worker.say(ANSWER);
    await worker.finish();
    await isDead;
    await host.disconnect();
    await goal.restart();
    await host.connect();

    const { tasks } = await goal.shows('the end of the Task', (view) =>
      view.tasks[0]?.turns[0]?.completedAt ? view : null
    );
    expect(tasks).toMatchObject([{ turns: [{ status: 'completed' }] }]);
    expect(answers(await goal.turn(worker.lineage.threadId, worker.lineage.turnId))).toEqual([
      ANSWER,
    ]);
    await expect.poll(() => seen.at(-1), patient).toBe('completed');
    expect(host.turns).toHaveLength(1);
  }, 240_000);

  it('is an Automation whose run then counts once', async () => {
    // A-FLT-1, A-FLT-57, A-FLT-60
    const { workspaceId, owner } = seed.team;
    const { core, host } = await openWorkers(seed);
    host.worker = answering;
    const isDead = loseCoreAtTheAnswer(host, () => core.kill());
    const work = await scheduleWork(core, workspaceId, owner, new Date().toISOString());
    const run = await firstRun(core, workspaceId, owner, work);
    await isDead;
    await host.disconnect();
    const next = await again(core);
    await host.connect();

    const turn = await endOfTask(next, host, run, owner);
    expect(turn).toMatchObject({ status: 'completed', error: null });
    expect(answers(turn)).toEqual([ANSWER]);
    const { automationId } = work;
    const { items } = ok(await next.call('automation.history', { automationId }, owner.session));
    expect(items).toHaveLength(1);
    expect(host.turns).toHaveLength(1);
  }, 180_000);
});

describe('a Worker that reported its end before its Host died', () => {
  it('has not completed its Turn, and the Turn does not say that its end is unknown', async () => {
    // A-FLT-59, A-FLT-87
    const { workspaceId, owner } = seed.team;
    const { core, host } = await openWorkers(seed);
    const { isAsked, letGo } = holdTheAnswer(host);
    host.worker = answering;
    const task = await startTask(core, workspaceId, owner);
    await isAsked;
    const restarted = host.restart();
    letGo(false);
    await restarted;
    const turn = await endOfTask(core, host, task, owner);
    expect(turn).toMatchObject({
      status: 'failed',
      error: { code: 'worker_transcript_transfer_failed' },
    });
    expect(answers(turn)).toEqual([]);
  }, 180_000);
});
