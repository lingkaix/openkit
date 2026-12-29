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
  openWorkers,
  seedWorkers,
  startTask,
  type WorkerSeed,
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

const B1_HOST_AWAY_MESSAGE =
  'The execution Host is not connected, so Core cannot confirm that the earlier Worker of this Thread ended. Wait for the Host to reconnect, or start a new Task.';
const B2_STOP_UNCONFIRMED_MESSAGE =
  'Core could not confirm that the earlier Worker of this Thread ended on the Host. Start a new Task, or ask an administrator to finish cleanup.';
const A2_CLEANUP_IN_PROGRESS_MESSAGE =
  'The earlier Worker of this Thread is still finishing cleanup. Try again in a moment, or start a new Task.';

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
    const { workspaceId, owner, administrator } = seed.team;
    const { core, host } = await openWorkers(seed);
    await applyOneWorkerPerSandbox(core, administrator);
    const ordinary = host.worker;
    host.worker = (turn) => turn.start();

    const first = await startTask(core, workspaceId, owner);
    await workerTurn(host, first);
    await core.kill();
    await host.disconnect();

    const restarted = await startCore({
      dataRoot: core.dataRoot,
      mode: 'server',
      identified: true,
    });
    host.worker = ordinary;

    // Send a follow-up message on the same Thread BEFORE the Host reconnects, then reconnect at 1 s.
    const reconnectTimer = setTimeout(() => {
      void host.connect();
    }, 1_000);
    try {
      const reply = await restarted.call(
        'task.start',
        { workspaceId, threadId: first.threadId, input: 'Continue right after Core restart.' },
        owner.session
      );
      expect(reply.status, JSON.stringify(reply.body)).toBe(202);
      const followUp = {
        workspaceId,
        threadId: first.threadId,
        turnId: ok(reply).turn.id as string,
      };
      expect((await endOfTask(restarted, host, followUp, owner)).status).toBe('completed');
    } finally {
      clearTimeout(reconnectTimer);
    }
  }, 120_000);

  it('refuses immediately with the Host-disconnected message once the Host has been away past the reconnect grace (Group B1)', async () => {
    const { workspaceId, owner, administrator } = seed.team;
    const { core, host } = await openWorkers(seed);
    await applyOneWorkerPerSandbox(core, administrator);
    host.worker = (turn) => turn.start();

    const first = await startTask(core, workspaceId, owner);
    await workerTurn(host, first);
    await core.kill();
    await host.disconnect();

    const restarted = await startCore({
      dataRoot: core.dataRoot,
      mode: 'server',
      identified: true,
    });

    // Wait past the 15 s post-boot grace while the Host stays disconnected.
    await new Promise((resolve) => setTimeout(resolve, 16_000));
    const startedAt = Date.now();
    const reply = await restarted.call(
      'task.start',
      { workspaceId, threadId: first.threadId, input: 'Host stayed away.' },
      owner.session
    );
    expect(Date.now() - startedAt).toBeLessThan(3_000);
    expect(reply.status).toBe(409);
    expect(reply.body).toMatchObject({
      code: 'recovery_required',
      message: B1_HOST_AWAY_MESSAGE,
    });
  }, 120_000);

  it('refuses with the unconfirmed-stop message when the Host is connected but never proves the earlier stop (Group B2)', async () => {
    const { workspaceId, owner, administrator } = seed.team;
    const { core, host } = await openWorkers(seed);
    await applyOneWorkerPerSandbox(core, administrator);
    host.worker = (turn) => turn.start();
    host.stops = false;

    const first = await startTask(core, workspaceId, owner);
    await workerTurn(host, first);
    await core.kill();
    await host.disconnect();

    const restarted = await startCore({
      dataRoot: core.dataRoot,
      mode: 'server',
      identified: true,
    });
    await host.connect();

    const reply = await restarted.call(
      'task.start',
      { workspaceId, threadId: first.threadId, input: 'Earlier stop is unconfirmed.' },
      owner.session
    );
    expect(reply.status).toBe(409);
    expect(reply.body).toMatchObject({
      code: 'recovery_required',
      message: B2_STOP_UNCONFIRMED_MESSAGE,
    });

    host.stops = true;
  }, 120_000);

  it('refuses with the cleanup-in-progress message when the Host is connected and a shared Sandbox still finishes sibling cleanup past 20 s (Group A2)', async () => {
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
    host.worker = async (turn) => {
      await turn.start();
      if (turn.lineage.turnId === firstTurnId) {
        await firstGate;
        await turn.finish({ status: 'cancelled', stopReason: 'interrupted' });
      } else {
        await siblingGate;
        turn.say('Sibling finished.');
        await turn.finish({ status: 'completed', stopReason: 'completed' });
      }
    };
    const prevAnswer = host.answer;

    const first = await startTask(core, workspaceId, owner);
    firstTurnId = first.turnId;
    const firstWorker = await workerTurn(host, first);
    const sibling = await startTask(core, workspaceId, owner);
    const siblingWorker = await workerTurn(host, sibling);
    expect(siblingWorker.place.spec.sandboxId).toBe(firstWorker.place.spec.sandboxId);

    // Override `session.close` by exact launchId so first's stop is unproved -> Sandbox drains while
    // sibling stays active (so first's Turn is terminal while its Sandbox is actively finishing).
    host.answer = async (command, ordinary) => {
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
      return prevAnswer(command, ordinary);
    };
    ok(await core.call('turn.interrupt', { ...first }, owner.session));
    expect((await endOfTask(core, host, first, owner)).status).toBe('interrupted');

    try {
      const reply = await core.call(
        'task.start',
        { workspaceId, threadId: first.threadId, input: 'Earlier Sandbox still draining.' },
        owner.session
      );
      expect(reply.status).toBe(409);
      expect(reply.body).toMatchObject({
        code: 'recovery_required',
        message: A2_CLEANUP_IN_PROGRESS_MESSAGE,
      });
    } finally {
      releaseSibling();
    }
    expect((await endOfTask(core, host, sibling, owner)).status).toBe('completed');
  }, 120_000);

  it('uses the Host owner disconnect time rather than stale runner readiness samples after an idle period', async () => {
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
    const ordinary = host.worker;
    host.worker = async (turn) => {
      if (turn.lineage.turnId === firstTurnId) {
        await turn.start();
        await firstGate;
        await turn.finish({ status: 'cancelled', stopReason: 'interrupted' });
        return;
      }
      if (firstTurnId !== null && turn.lineage.threadId !== first.threadId) {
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
    const siblingWorker = await workerTurn(host, sibling);
    expect(siblingWorker.place.spec.sandboxId).toBe(firstWorker.place.spec.sandboxId);

    // End `first` with an unproved close so `first.threadId` stays held by the draining Sandbox
    // while `sibling` stays quietly active on the connected Host.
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

    // Stay connected and idle past BOTH POST_BOOT_HOST_GRACE_MS (15 s) and
    // FRESH_DISCONNECT_HOST_GRACE_MS (10 s) so any runner-sampled readiness timestamp is stale
    // while the Host itself remains continuously connected.
    await new Promise((resolve) => setTimeout(resolve, 16_000));

    // Disconnect NOW (fresh disconnect) and reconnect 1 s later with a fresh Host epoch so the
    // draining Sandbox settles immediately on reconnect.
    await host.disconnect();
    host.answer = prevAnswer;
    host.worker = ordinary;
    releaseSibling();
    const reconnectTimer = setTimeout(() => {
      void host.restart();
    }, 1_000);
    try {
      const reply = await core.call(
        'task.start',
        { workspaceId, threadId: first.threadId, input: 'Follow-up right after fresh disconnect.' },
        owner.session
      );
      expect(reply.status, JSON.stringify(reply.body)).toBe(202);
      const followUp = {
        workspaceId,
        threadId: first.threadId,
        turnId: ok(reply).turn.id as string,
      };
      expect((await endOfTask(core, host, followUp, owner)).status).toBe('completed');
    } finally {
      clearTimeout(reconnectTimer);
    }
  }, 120_000);
});
