// openkit-test-platform: posix
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  type Core,
  disposeCores,
  ok,
  startCore,
  stopCaseCores,
} from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  CANCELLED,
  completeTurn,
  endOfTask,
  eventually,
  type OutsideHost,
  openWorkers,
  readTask,
  seedWorkers,
  startTask,
  type WorkerSeed,
  type WorkerTurn,
  workerTurn,
} from '../test-support/outside-host.js';
import { released } from '../test-support/worker-files.js';

afterEach(stopCaseCores);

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
const moment = (ms = 3000) => new Promise((resolve) => setTimeout(resolve, ms));

/** The answers that a person reads in one Turn. */
const answers = (turn: { items: { type: string; text?: string }[] }) =>
  turn.items.filter(({ type }) => type === 'assistant-message').map(({ text }) => text);

describe('the end that a person sees of a Worker Turn', () => {
  it('stays completed with its answer, also when an interrupt comes too late', async () => {
    // A-FLT-59, A-STO-44
    const { workspaceId, owner } = seed.team;
    const { core, host } = await openWorkers(seed);
    host.worker = async (turn) => {
      await turn.start();
      turn.say(ANSWER);
      await turn.finish();
    };
    const task = await startTask(core, workspaceId, owner);
    const turn = await endOfTask(core, host, task, owner);
    expect(turn).toMatchObject({ status: 'completed', error: null });
    expect(answers(turn)).toEqual([ANSWER]);

    const late = await core.call('turn.interrupt', { ...task }, owner.session);
    expect(late.status).toBe(409);
    expect(await readTask(core, task, owner)).toEqual(turn);
  });

  it('is a failure when Core cannot read what the Worker left', async () => {
    // A-FLT-59, A-FLT-87
    const { workspaceId, owner } = seed.team;
    const { core, host } = await openWorkers(seed);
    host.exported = (path, turn) =>
      path.endsWith('events.jsonl') ? Buffer.from('not a transcript\n') : turn.transcript(path);
    const task = await startTask(core, workspaceId, owner);
    expect(await endOfTask(core, host, task, owner)).toMatchObject({
      status: 'failed',
      error: { code: expect.any(String), message: expect.any(String) },
    });
  });

  it.each([
    [
      'the record of its work',
      (host: OutsideHost, asked: () => void) => {
        host.exported = () => {
          asked();
          return null;
        };
      },
    ],
    [
      'the files that it changed',
      (host: OutsideHost, asked: () => void) => {
        host.collected = (mode) => {
          if (mode === 'baseline') return undefined;
          asked();
          return { outcome: 'effect_failed' };
        };
      },
    ],
  ])('is not completed when %s did not arrive', async (_what, lose) => {
    // A-FLT-87, A-STO-44
    const { workspaceId, owner } = seed.team;
    const { core, host } = await openWorkers(seed);
    let missing = 0;
    lose(host, () => {
      missing += 1;
    });
    const task = await startTask(core, workspaceId, owner);
    await eventually('the collection', async () => missing || undefined, host);
    await moment();
    expect((await readTask(core, task, owner)).status).not.toBe('completed');
  });

  it('names the part that could not be collected, and keeps the answer that arrived', async () => {
    // A-FLT-87
    const { workspaceId, owner } = seed.team;
    const { core, host } = await openWorkers(seed);
    host.collected = (mode) => (mode === 'capture' ? { outcome: 'effect_failed' } : undefined);
    host.worker = async (turn) => {
      await turn.start();
      turn.say(ANSWER);
      await turn.finish();
    };
    const task = await startTask(core, workspaceId, owner);
    const turn = await eventually(
      'a report of the missing part',
      async () => {
        const seen = await readTask(core, task, owner);
        return seen.error ? seen : undefined;
      },
      host
    );
    expect(turn.error).toMatchObject({ code: expect.any(String), message: expect.any(String) });
    expect(turn.status).not.toBe('completed');
    expect(answers(turn)).toEqual([ANSWER]);
  });

  it('stays open while the connection to the Host is broken, and is the real one afterwards', async () => {
    // A-FLT-59, A-FLT-60
    const { workspaceId, owner } = seed.team;
    const { core, host } = await openWorkers(seed);
    host.worker = running;
    const task = await startTask(core, workspaceId, owner);
    const worker = await workerTurn(host, task);
    await host.disconnect();
    await moment();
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
    const { workspaceId, owner } = seed.team;
    const { core, host } = await openWorkers(seed);
    host.worker = running;
    const task = await startTask(core, workspaceId, owner);
    const worker = await workerTurn(host, task);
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
    const { workspaceId, owner } = seed.team;
    const { core, host } = await openWorkers(seed);
    const { asked, letGo } = holdAnswer(host, 'session.open');
    const task = await startTask(core, workspaceId, owner);
    await asked;
    ok(await core.call('turn.interrupt', { ...task }, owner.session));
    letGo();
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
      const { workspaceId, owner } = seed.team;
      const { core, host } = await openWorkers(seed);
      host.worker = running;
      const { asked, letGo } = holdAnswer(host, silentAbout);
      const task = await startTask(core, workspaceId, owner);
      if (silentAbout === 'turn.steer') {
        await workerTurn(host, task);
        const instruction = { ...task, input: 'Look at the tests.' };
        await eventually('the instruction at the Worker', async () => {
          const isSent = host.commands.some(({ operation }) => operation === silentAbout);
          // A Worker that is not ready yet refuses, and an instruction under way makes this call wait.
          if (!isSent) void core.call('task.steer', instruction, owner.session).catch(() => {});
          return isSent || undefined;
        });
      }
      await asked;
      ok(await core.call('turn.interrupt', { ...task }, owner.session));
      // Nobody knows what this Worker did, so the end names the time that ran out and no confirmed stop.
      expect(await endOfTask(core, host, task, owner)).toMatchObject({
        ...{ status: 'interrupted', error: { code: 'worker_deadline_exceeded' } },
      });
      letGo();
      await released(core, seed);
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

/** Holds the answer of the Harness to this command until the case lets it go. */
function holdAnswer(host: OutsideHost, operation: string) {
  let letGo = () => {};
  const mayAnswer = new Promise<void>((resolve) => {
    letGo = resolve;
  });
  const asked = new Promise<void>((resolve) => {
    host.answer = async (command) => {
      if (command.operation !== operation) return undefined;
      resolve();
      await mayAnswer;
      return undefined;
    };
  });
  return { asked, letGo: () => letGo() };
}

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
    const { workspaceId, owner } = seed.team;
    const { core, host } = await openWorkers(seed);
    host.collected = (mode) => (mode === 'capture' ? report : undefined);
    const task = await startTask(core, workspaceId, owner);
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
    await host.disconnect();
    await core.stop();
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
    await moment();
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
    await moment();
    expect(host.turns).toHaveLength(1);
  });
});
