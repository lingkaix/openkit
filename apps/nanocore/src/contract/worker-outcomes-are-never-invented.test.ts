// openkit-test-platform: posix
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  type Core,
  disposeCores,
  MOVABLE_CLOCK,
  ok,
  startCore,
} from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  CANCELLED,
  completeTurn,
  endOfTask,
  eventually,
  type HarnessCommand,
  holdAnswer,
  openWorkers,
  readTask,
  seedWorkers,
  startTask,
  type WorkerSeed,
  type WorkerTurn,
  workerTurn,
} from '../test-support/outside-host.js';
import { released } from '../test-support/worker-files.js';
import { sharedWorkers } from '../test-support/worker-tools.js';

const ANSWER = 'The answer of the Worker';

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

const running = (turn: WorkerTurn) => turn.start();
const answering = async (turn: WorkerTurn) => {
  await turn.start();
  turn.say(ANSWER);
  await turn.finish();
};

const { opened, run, endWithCase } = sharedWorkers(
  () => seed,
  (from) => openWorkers(from, undefined, MOVABLE_CLOCK)
);
/** The owner gives the shared deployment a Task, whose Worker ends with the case. */
const startHere = async () => {
  const { workspaceId, owner } = seed.team;
  const { core, host } = opened();
  const task = await startTask(core, workspaceId, owner);
  endWithCase(task, owner);
  return { core, host, task, owner };
};

/** The answers that a person reads in one Turn. */
const answers = (turn: { items: { type: string; text?: string }[] }) =>
  turn.items.filter(({ type }) => type === 'assistant-message').map(({ text }) => text);

describe('the end that a person sees of a Worker Turn', () => {
  it('stays completed with its answer, also when an interrupt comes too late', async () => {
    // A-FLT-59, A-STO-44
    opened().host.worker = answering;
    const { core, host, task, owner } = await startHere();
    const turn = await endOfTask(core, host, task, owner);
    expect(turn).toMatchObject({ status: 'completed', error: null });
    expect(answers(turn)).toEqual([ANSWER]);

    const late = await core.call('turn.interrupt', { ...task }, owner.session);
    expect(late.status).toBe(409);
    expect(await readTask(core, task, owner)).toEqual(turn);
  });

  it('is a failure when Core cannot read what the Worker left', async () => {
    // A-FLT-59, A-FLT-87
    Object.assign(opened().host, {
      worker: completeTurn,
      exported: (path: string, turn: WorkerTurn) =>
        path.endsWith('events.jsonl') ? Buffer.from('not a transcript\n') : turn.transcript(path),
    });
    const { core, host, task, owner } = await startHere();
    expect(await endOfTask(core, host, task, owner)).toMatchObject({
      status: 'failed',
      error: { code: 'worker_transcript_invalid' },
    });
  });

  it('is not completed when the record of its work did not arrive', async () => {
    // A-FLT-87, A-STO-44
    Object.assign(opened().host, { worker: completeTurn, exported: () => null });
    const { core, host, task, owner } = await startHere();
    expect(await endOfTask(core, host, task, owner)).toMatchObject({
      status: 'failed',
      error: { code: 'worker_transcript_missing' },
    });
  });

  it('names the part that could not be collected, and keeps the answer that arrived', async () => {
    // A-FLT-87, A-STO-44
    opened().host.worker = answering;
    opened().host.collected = (mode) =>
      mode === 'capture' ? { outcome: 'effect_failed' } : undefined;
    const { core, host, task, owner } = await startHere();
    const turn = await endOfTask(core, host, task, owner);
    expect(turn).toMatchObject({
      status: 'failed',
      error: { code: 'workspace_collection_failed' },
    });
    expect(answers(turn)).toEqual([ANSWER]);
  });

  it('stays open while the connection to the Host is broken, and is the real one afterwards', async () => {
    // A-FLT-59, A-FLT-60
    const { workspaceId, owner } = seed.team;
    const { core, host } = await openWorkers(seed, undefined, MOVABLE_CLOCK);
    host.worker = running;
    const task = await startTask(core, workspaceId, owner);
    const worker = await workerTurn(host, task);
    await host.disconnect();
    // Core gives a Host up one minute after its last call.
    await core.passTime(45_000);
    expect(await readTask(core, task, owner)).toMatchObject({ status: 'running', error: null });

    await host.connect();
    worker.say(ANSWER);
    await worker.finish();
    const turn = await endOfTask(core, host, task, owner);
    expect(turn).toMatchObject({ status: 'completed', error: null });
    expect(answers(turn)).toEqual([ANSWER]);
    expect(host.turns).toHaveLength(1);
  });

  it('is an interruption only after the Worker confirmed that it stopped', async () => {
    // A-FLT-59
    const { core, host, task, owner, worker } = await run();
    await eventually('the first report', async () =>
      (await readTask(core, task, owner)).status === 'running' ? true : undefined
    );
    const { status } = await core.call('turn.interrupt', { ...task }, owner.session);
    expect(status).toBe(200);
    await eventually(
      'the interrupt at the Worker',
      async () => host.commands.find(({ operation }) => operation === 'turn.interrupt'),
      host
    );
    expect((await readTask(core, task, owner)).completedAt).toBeNull();

    await worker.finish(CANCELLED);
    expect(await endOfTask(core, host, task, owner)).toMatchObject({ status: 'interrupted' });
  });

  it('is a cancellation without any work when a person stops it before the Worker got its start', async () => {
    // A-FLT-59
    const { asked, letGo } = holdAnswer(opened().host, 'session.open');
    const { core, host, task, owner } = await startHere();
    try {
      await asked;
      ok(await core.call('turn.interrupt', { ...task }, owner.session));
    } finally {
      letGo();
    }
    expect(await endOfTask(core, host, task, owner)).toMatchObject({
      ...{ status: 'cancelled', error: null },
    });
    await released(core, seed);
    expect(host.commands.map(({ operation }) => operation)).not.toContain('turn.start');
    expect(host.turns).toEqual([]);
  });

  it.each([
    ['that it started', 'turn.start'],
    ['what became of an instruction', 'turn.steer'],
  ])(
    'comes in the time that a stop has, also when the Worker never says %s',
    async (_, silentAbout) => {
      // A-FLT-59
      opened().host.worker = running;
      const { asked, letGo } = holdAnswer(opened().host, silentAbout);
      const { core, host, task, owner } = await startHere();
      try {
        if (silentAbout === 'turn.steer') {
          await workerTurn(host, task);
          const instruction = { ...task, input: 'Look at the tests.' };
          // A Worker that is not ready yet refuses. The call that reaches it waits for its answer.
          await eventually('the instruction at the Worker', () => {
            const refused = core.call('task.steer', instruction, owner.session);
            return Promise.race([asked.then(() => true), refused.then(() => undefined)]);
          });
        }
        await asked;
        ok(await core.call('turn.interrupt', { ...task }, owner.session));
        // A stop has 30 seconds.
        await core.passTime(31_000);
        // Nobody knows what this Worker did, so the end names the time that ran out and no confirmed stop.
        expect(await endOfTask(core, host, task, owner)).toMatchObject({
          ...{ status: 'interrupted', error: { code: 'worker_deadline_exceeded' } },
        });
      } finally {
        letGo();
      }
      await released(core, seed);
    }
  );

  it.each([
    ['its start', 'turn.start'],
    ['an instruction', 'turn.steer'],
  ])(
    'comes soon after a person stops a Worker, also when %s was lost on its way to it',
    async (_, operation) => {
      // A-FLT-59
      const { host } = opened();
      host.worker = running;
      let isStopped = false;
      const lost = new Promise<HarnessCommand & { before: number }>((resolve) => {
        host.loses = (command) => {
          if (isStopped || command.operation !== operation) return false;
          resolve({ ...command, before: host.commands.length });
          return true;
        };
      });
      const { core, task, owner } = await startHere();
      try {
        if (operation === 'turn.steer') {
          await workerTurn(host, task);
          const instruction = { ...task, input: 'Look at the tests.' };
          // A Worker that is not ready yet refuses. The call for the lost instruction waits for its result.
          await eventually('the lost instruction', () => {
            const refused = core.call('task.steer', instruction, owner.session);
            return Promise.race([lost.then(() => true), refused.then(() => undefined)]);
          });
        }
        const { before, harnessInstanceId, sequence, body } = await lost;
        ok(await core.call('turn.interrupt', { ...task }, owner.session));
        isStopped = true;
        // A Harness takes a stop only for its own session, and an interrupt only for the Turn that it runs.
        const { launchId, harnessHandleId, leaseId } = body;
        const session = { launchId, harnessHandleId };
        // A Turn that never began has nothing to interrupt, so Core may close its session at once.
        const stops: Record<string, object> = {
          'turn.interrupt': { ...session, leaseId, turnId: task.turnId },
          'session.close': session,
        };
        const later = () => host.commands.slice(before);
        // A stop has 30 seconds, and the clock does not move here. A stop that waits for that end is too late.
        const stop = await vi.waitUntil(() => later().find((command) => stops[command.operation]), {
          timeout: 20_000,
          interval: 50,
        });
        expect(stop).toMatchObject({ harnessInstanceId, body: stops[stop.operation] });
        for (const turn of host.turns) await turn.finish(CANCELLED);
        // A lost start may count as never begun or as unknown. Neither is a failure or a success.
        const { status } = await endOfTask(core, host, task, owner);
        expect(['cancelled', 'interrupted']).toContain(status);
        await released(core, seed);
        // A Harness takes only the next number, and the lost command used none.
        expect(later().map((command) => [command.harnessInstanceId, command.sequence])).toEqual(
          later().map((_command, index) => [harnessInstanceId, sequence + index])
        );
        expect(later().map((command) => command.operation)).not.toContain(operation);
      } finally {
        isStopped = true;
      }
    }
  );

  it.each([
    // The start may take 25 minutes, and the work after it two hours. Here that is five and eight seconds.
    ['never gets ready', 'session.open', { overMs: 20 * 60_000, by: 300 }, 'failed'],
    ['says nothing after its start', null, { overMs: 60 * 60_000, by: 900 }, 'interrupted'],
  ])(
    'comes without a person who stops the Worker, also when it %s',
    async (_, silentAbout, shorterWaits, status) => {
      // A-FLT-41, A-FLT-50, A-FLT-59
      const { workspaceId, owner } = seed.team;
      const { core, host } = await openWorkers(seed, undefined, { shorterWaits });
      host.worker = running;
      const held = silentAbout && holdAnswer(host, silentAbout);
      const task = await startTask(core, workspaceId, owner);
      await (held ? held.asked : workerTurn(host, task));
      expect(await endOfTask(core, host, task, owner)).toMatchObject({
        ...{ status, error: { code: 'worker_deadline_exceeded' } },
      });
      if (held) held.letGo();
      await released(core, seed);
    }
  );
});

/** What the Audit says about the files of one Turn. */
async function filesOf(core: Core, turnId: string) {
  const { workspaceId, owner } = seed.team;
  const { auditEvents } = ok(
    await core.call('audit.workspace-list', { workspaceId }, owner.session)
  );
  return auditEvents.filter(
    (event: { readonly turnId: string | null; readonly action: string }) =>
      event.turnId === turnId && event.action.startsWith('files.capture.')
  ) as {
    readonly action: string;
    readonly outcome: string;
    readonly resource: string | null;
    readonly summary: string;
  }[];
}

describe('the files a Host sends for a Worker', () => {
  it.each([
    ['omits whether those files are still changing', { outcome: 'no_new_head' }],
    ['names that with text', { outcome: 'no_new_head', unstable: 'false' }],
  ])('are not taken when the Host %s', async (_how, report) => {
    Object.assign(opened().host, {
      worker: completeTurn,
      collected: (mode: string) => (mode === 'capture' ? report : undefined),
    });
    const { core, host, task, owner } = await startHere();
    expect(await endOfTask(core, host, task, owner)).toMatchObject({
      status: 'failed',
      error: { code: 'workspace_collection_failed' },
    });
    expect(await filesOf(core, task.turnId)).toEqual([
      expect.objectContaining({
        action: 'files.capture.unavailable',
        outcome: 'failed',
        summary: expect.stringContaining('the Host could not read or send them'),
      }),
    ]);
  });

  it.each([true, false])(
    'finish after a report of no new files, and a later Turn stores files, still changing: %s',
    async (stillChanging) => {
      const { workspaceId, owner } = seed.team;
      const { core, host } = await openWorkers(seed);
      const archive = (mark: number) =>
        Buffer.from(`OPENKIT_ARCHIVE_V1\nfile:report.md\ncontent:${mark}\n`);
      const leave = async (turn: WorkerTurn, mark: number) => {
        host.leave(turn, archive(mark));
        await completeTurn(turn);
      };

      host.worker = (turn) => leave(turn, 1);
      const first = await startTask(core, workspaceId, owner);
      expect((await endOfTask(core, host, first, owner)).status).toBe('completed');

      host.worker = completeTurn;
      host.collected = (mode) =>
        mode === 'capture' ? { outcome: 'no_new_head', unstable: stillChanging } : undefined;
      const second = await startTask(core, workspaceId, owner, first.threadId);
      const ended = await endOfTask(core, host, second, owner);
      expect(ended.status).toBe('completed');
      expect(await filesOf(core, second.turnId)).toContainEqual(
        expect.objectContaining({
          action: 'files.capture.published',
          outcome: 'succeeded',
          summary: expect.stringContaining('no_new_head'),
        })
      );

      host.collected = () => undefined;
      host.worker = (turn) => leave(turn, 3);
      const third = await startTask(core, workspaceId, owner, first.threadId);
      expect((await endOfTask(core, host, third, owner)).status).toBe('completed');
      expect(await filesOf(core, third.turnId)).toContainEqual(
        expect.objectContaining({
          action: 'files.capture.published',
          outcome: 'succeeded',
          summary: expect.not.stringContaining('no_new_head'),
        })
      );

      await core.kill();
      await host.disconnect();
      const again = await startCore({ dataRoot: core.dataRoot, mode: 'server', identified: true });
      await host.connect();
      host.worker = (turn) => leave(turn, 4);
      const fourth = await startTask(again, workspaceId, owner, first.threadId);
      expect((await endOfTask(again, host, fourth, owner)).status).toBe('completed');
      expect(await filesOf(again, fourth.turnId)).toContainEqual(
        expect.objectContaining({
          action: 'files.capture.published',
          outcome: 'succeeded',
          summary: expect.not.stringContaining('no_new_head'),
        })
      );
      await host.disconnect();
      await again.stop();
    },
    240_000
  );
});

describe('a Worker Task after a crash of Core', () => {
  it('is reported as unfinished and never runs a second time, also when a person asks for a retry', async () => {
    // A-FLT-2, A-FLT-59, A-FLT-60
    const { workspaceId, owner, member, outsider } = seed.team;
    const { core, host } = await openWorkers(seed);
    host.worker = running;
    const task = await startTask(core, workspaceId, owner);
    await workerTurn(host, task);
    await core.kill();
    await host.disconnect();

    const next = await startCore({ dataRoot: core.dataRoot, mode: 'server', identified: true });
    host.worker = completeTurn;
    await host.connect();
    const turn = await endOfTask(next, host, task, owner);
    expect(turn.status).not.toBe('completed');
    expect(turn.error).toMatchObject({ code: expect.any(String), message: expect.any(String) });
    expect(answers(turn)).toEqual([]);

    // Nobody knows what the lost Worker did, so no retry can start the same work again.
    for (const person of [owner, member, outsider]) {
      const requestId = crypto.randomUUID();
      const retry = await next.call(
        'recovery.checkpoint-retry',
        { ...task, requestId },
        person.session,
        requestId
      );
      expect(retry.status).toBe(person === outsider ? 403 : 409);
    }
    // Core is done with the lost Worker, and no other one came.
    await released(next, seed);
    expect(host.failure).toBeUndefined();
    expect(host.turns).toHaveLength(1);
    expect(await readTask(next, task, owner)).toEqual(turn);
  });

  it('runs once when no Worker had it before the crash', async () => {
    // A-FLT-60, A-STO-44
    const { workspaceId, owner } = seed.team;
    const { core, host } = await openWorkers(seed);
    await host.disconnect();
    const task = await startTask(core, workspaceId, owner);
    await core.kill();

    const next = await startCore({ dataRoot: core.dataRoot, mode: 'server', identified: true });
    await host.connect();
    expect(await endOfTask(next, host, task, owner)).toMatchObject({ status: 'completed' });
    await released(next, seed);
    expect(host.commands.filter(({ operation }) => operation === 'turn.start')).toHaveLength(1);
    expect(host.turns).toHaveLength(1);
  });
});
