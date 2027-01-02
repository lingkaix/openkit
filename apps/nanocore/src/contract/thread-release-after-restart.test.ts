// openkit-test-platform: posix
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  applyStandingConfig,
  type Core,
  disposeCores,
  ok,
  type Person,
  readStandingConfig,
  SERVER_RUNTIME_KEY,
  startCore,
} from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  applyOneWorkerPerSandbox,
  endOfTask,
  type OutsideHost,
  openWorkers,
  readTask,
  seedWorkers,
  startTask,
  type WorkerSeed,
  type WorkerTask,
  workerTurn,
} from '../test-support/outside-host.js';

async function applySharedFourWorkers(core: Core, administrator: Person): Promise<void> {
  const current = await readStandingConfig(core, administrator.session, SERVER_RUNTIME_KEY);
  await applyStandingConfig(
    core,
    administrator.session,
    SERVER_RUNTIME_KEY,
    {
      ...current.document,
      nanohost: { ...(current.document?.nanohost ?? {}), maxActiveTurnsPerSandbox: 4 },
    },
    current,
    'Set nanohost.maxActiveTurnsPerSandbox = 4 for shared Sandbox test.'
  );
}

/** Runs one Worker on a dedicated Sandbox, crashes Core while it runs, and restarts Core with the Host disconnected. */
async function crashWithRunningWorker(options: { stops?: boolean } = {}): Promise<{
  readonly restarted: Core;
  readonly host: OutsideHost;
  readonly first: WorkerTask;
  readonly ordinary: OutsideHost['worker'];
}> {
  const { workspaceId, owner, administrator } = seed.team;
  const { core, host } = await openWorkers(seed);
  await applyOneWorkerPerSandbox(core, administrator);
  const ordinary = host.worker;
  host.worker = (turn) => turn.start();
  if (options.stops !== undefined) host.stops = options.stops;

  const first = await startTask(core, workspaceId, owner);
  await workerTurn(host, first);
  await core.kill();
  await host.disconnect();

  const restarted = await startCore({
    dataRoot: core.dataRoot,
    mode: 'server',
    identified: true,
  });
  return { restarted, host, first, ordinary };
}

/** Opens two Workers in one shared Sandbox and interrupts the first with an unproved close so the Sandbox drains while the sibling runs. */
async function openDrainingSharedSandbox(): Promise<{
  readonly core: Core;
  readonly host: OutsideHost;
  readonly first: WorkerTask;
  readonly sibling: WorkerTask;
  readonly ordinary: OutsideHost['worker'];
  readonly prevAnswer: OutsideHost['answer'];
  readonly releaseSibling: () => void;
}> {
  const { workspaceId, owner, administrator } = seed.team;
  const { core, host } = await openWorkers(seed);
  await applySharedFourWorkers(core, administrator);
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  let releaseSibling!: () => void;
  const siblingGate = new Promise<void>((resolve) => {
    releaseSibling = resolve;
  });
  let firstTurnId: string | null = null;
  let siblingThreadId: string | null = null;
  const ordinary = host.worker;
  host.worker = async (turn) => {
    if (turn.lineage.turnId === firstTurnId) {
      await turn.start();
      await firstGate;
      await turn.finish({ status: 'cancelled', stopReason: 'interrupted' });
      return;
    }
    if (siblingThreadId !== null && turn.lineage.threadId === siblingThreadId) {
      await turn.start();
      await siblingGate;
      turn.say('Sibling finished.');
      await turn.finish({ status: 'completed', stopReason: 'completed' });
      return;
    }
    await ordinary(turn);
  };
  const prevAnswer = host.answer;

  const first = await startTask(core, workspaceId, owner);
  firstTurnId = first.turnId;
  const firstWorker = await workerTurn(host, first);
  const sibling = await startTask(core, workspaceId, owner);
  siblingThreadId = sibling.threadId;
  const siblingWorker = await workerTurn(host, sibling);
  expect(siblingWorker.place.spec.sandboxId).toBe(firstWorker.place.spec.sandboxId);

  host.answer = async (command, innerOrdinary) => {
    if (command.operation === 'turn.interrupt' && command.body.turnId === first.turnId) {
      releaseFirst();
    }
    if (
      command.operation === 'session.close' &&
      String(command.body.launchId) === firstWorker.lineage.launchId
    ) {
      return {
        disposition: 'succeeded',
        body: { state: 'closed', childState: 'unknown', privateState: 'absent' },
      };
    }
    return prevAnswer(command, innerOrdinary);
  };
  ok(await core.call('turn.interrupt', { ...first }, owner.session));
  expect((await endOfTask(core, host, first, owner)).status).toBe('interrupted');

  return { core, host, first, sibling, ordinary, prevAnswer, releaseSibling };
}

/** Waits until the follow-up message is recorded on the Thread while `task.start` is still waiting on Core. */
async function waitUntilFollowUpPending(
  core: Core,
  workspaceId: string,
  threadId: string,
  inputText: string,
  person: Person
): Promise<void> {
  await expect
    .poll(
      async () => {
        const { items } = ok(
          await core.call('thread.items', { workspaceId, threadId, limit: 100 }, person.session)
        );
        return items.some((item: { text?: string }) => item.text === inputText);
      },
      { timeout: 10_000, interval: 50 }
    )
    .toBe(true);
}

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

describe('follow-up message while an earlier Worker still holds a Thread', () => {
  it('waits inside the post-restart Host reconnect grace and starts once the Host reconnects (Group A1)', async () => {
    const { workspaceId, owner } = seed.team;
    const { restarted, host, first, ordinary } = await crashWithRunningWorker();
    host.worker = ordinary;

    // Send the follow-up while the Host is disconnected, confirm Core holds it pending, then reconnect within grace.
    const followUpInput = 'Continue right after Core restart.';
    let settled = false;
    const replyPromise = restarted
      .call(
        'task.start',
        { workspaceId, threadId: first.threadId, input: followUpInput },
        owner.session
      )
      .finally(() => {
        settled = true;
      });
    await waitUntilFollowUpPending(restarted, workspaceId, first.threadId, followUpInput, owner);
    expect(settled).toBe(false);
    await host.connect();
    const reply = await replyPromise;
    expect(reply.status, JSON.stringify(reply.body)).toBe(202);
    const followUp = {
      workspaceId,
      threadId: first.threadId,
      turnId: ok(reply).turn.id as string,
    };
    expect((await endOfTask(restarted, host, followUp, owner)).status).toBe('completed');
  }, 120_000);

  it('refuses immediately with the Host-disconnected message once the Host has been away past the reconnect grace (Group B1)', async () => {
    const { workspaceId, owner } = seed.team;
    const { restarted, first } = await crashWithRunningWorker();

    // Wait past the 15 s post-boot grace (measured with performance.now()) while the Host stays disconnected.
    const graceWaitMs = 16_000;
    await new Promise((resolve) => setTimeout(resolve, graceWaitMs));
    const startedAt = Date.now();
    const reply = await restarted.call(
      'task.start',
      { workspaceId, threadId: first.threadId, input: 'Host stayed away.' },
      owner.session
    );
    expect(Date.now() - startedAt).toBeLessThan(graceWaitMs / 2);
    expect(reply.status).toBe(409);
    expect(reply.body).toMatchObject({
      code: 'recovery_required',
      message: expect.stringMatching(/Host is not connected/i),
    });
  }, 120_000);

  it('refuses with the unconfirmed-stop message when the Host is connected but never proves the earlier stop (Group B2)', async () => {
    const { workspaceId, owner } = seed.team;
    const { restarted, host, first } = await crashWithRunningWorker({ stops: false });
    await host.connect();

    const reply = await restarted.call(
      'task.start',
      { workspaceId, threadId: first.threadId, input: 'Earlier stop is unconfirmed.' },
      owner.session
    );
    expect(reply.status).toBe(409);
    expect(reply.body).toMatchObject({
      code: 'recovery_required',
      message: expect.stringMatching(/could not confirm.*earlier Worker.*ended on the Host/i),
    });

    host.stops = true;
  }, 120_000);

  it('refuses with the cleanup-in-progress message when the Host is connected and a shared Sandbox still finishes sibling cleanup past 20 s (Group A2)', async () => {
    const { workspaceId, owner } = seed.team;
    const { core, host, first, sibling, releaseSibling } = await openDrainingSharedSandbox();

    try {
      const startedAt = Date.now();
      const followUpInput = 'Earlier Sandbox still draining.';
      const replyPromise = core.call(
        'task.start',
        { workspaceId, threadId: first.threadId, input: followUpInput },
        owner.session
      );
      await waitUntilFollowUpPending(core, workspaceId, first.threadId, followUpInput, owner);
      expect((await readTask(core, sibling, owner)).status).toBe('running');
      const reply = await replyPromise;
      expect(Date.now() - startedAt).toBeGreaterThanOrEqual(19_000);
      expect(reply.status).toBe(409);
      expect(reply.body).toMatchObject({
        code: 'recovery_required',
        message: expect.stringMatching(/still finishing cleanup/i),
      });
    } finally {
      releaseSibling();
    }
    expect((await endOfTask(core, host, sibling, owner)).status).toBe('completed');
  }, 120_000);

  it('uses the Host owner disconnect time rather than stale runner readiness samples after an idle period', async () => {
    const { workspaceId, owner } = seed.team;
    const { core, host, first, ordinary, prevAnswer, releaseSibling } =
      await openDrainingSharedSandbox();

    // Stay connected and idle past both post-boot (15 s) and fresh-disconnect (10 s) grace windows.
    await new Promise((resolve) => setTimeout(resolve, 16_000));

    // Disconnect now, confirm Core holds the follow-up pending during fresh-disconnect grace, then reconnect on a new Host epoch.
    await host.disconnect();
    host.answer = prevAnswer;
    host.worker = ordinary;
    releaseSibling();
    const followUpInput = 'Follow-up right after fresh disconnect.';
    let settled = false;
    const replyPromise = core
      .call(
        'task.start',
        { workspaceId, threadId: first.threadId, input: followUpInput },
        owner.session
      )
      .finally(() => {
        settled = true;
      });
    await waitUntilFollowUpPending(core, workspaceId, first.threadId, followUpInput, owner);
    expect(settled).toBe(false);
    await host.restart();
    const reply = await replyPromise;
    expect(reply.status, JSON.stringify(reply.body)).toBe(202);
    const followUp = {
      workspaceId,
      threadId: first.threadId,
      turnId: ok(reply).turn.id as string,
    };
    expect((await endOfTask(core, host, followUp, owner)).status).toBe('completed');
  }, 120_000);
});
