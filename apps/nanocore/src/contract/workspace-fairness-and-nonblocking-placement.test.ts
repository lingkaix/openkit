// openkit-test-platform: posix
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { disposeCores, ok } from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  endOfTask,
  oneWorkerPerSandbox,
  openWorkers,
  readTask,
  seedWorkers,
  startTask,
  type WorkerSeed,
  workerTurn,
} from '../test-support/outside-host.js';

const patient = { interval: 100, timeout: 30_000 };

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

describe('cross-Workspace fairness and non-blocking placement', () => {
  it('places waiting Turns round-robin by Workspace and FIFO within each Workspace', async () => {
    const { workspaceId: wsA, owner } = seed.team;
    const { core, host } = await openWorkers(seed, oneWorkerPerSandbox);
    const wsB = ok(await core.call('workspace.create', { name: 'Workspace B' }, owner.session))
      .id as string;

    let releaseBlocker!: () => void;
    const blockerGate = new Promise<void>((resolve) => {
      releaseBlocker = resolve;
    });
    let blockerTurnId: string | null = null;
    const startedOrder: string[] = [];
    const ordinary = host.worker;
    host.worker = async (turn) => {
      if (turn.lineage.turnId === blockerTurnId) {
        await turn.start();
        await blockerGate;
        turn.say('Blocker finished.');
        await turn.finish({ status: 'completed', stopReason: 'completed' });
        return;
      }
      startedOrder.push(turn.lineage.turnId);
      await ordinary(turn);
    };

    const blocker = await startTask(core, wsA, owner);
    blockerTurnId = blocker.turnId;
    await workerTurn(host, blocker);

    // Flood Workspace A with 3 waiting Turns, then queue 2 waiting Turns in Workspace B.
    const a1 = await startTask(core, wsA, owner);
    const a2 = await startTask(core, wsA, owner);
    const a3 = await startTask(core, wsA, owner);
    const b1 = await startTask(core, wsB, owner);
    const b2 = await startTask(core, wsB, owner);

    for (const waiting of [a1, a2, a3, b1, b2]) {
      await expect
        .poll(async () => (await readTask(core, waiting, owner)).startWait?.reason, patient)
        .toBe('host_places_in_use');
    }

    releaseBlocker();
    expect((await endOfTask(core, host, blocker, owner)).status).toBe('completed');
    for (const task of [a1, a2, a3, b1, b2]) {
      expect((await endOfTask(core, host, task, owner)).status).toBe('completed');
    }

    // Round-robin by Workspace, FIFO within each Workspace: A1, B1, A2, B2, A3.
    expect(startedOrder).toEqual([a1.turnId, b1.turnId, a2.turnId, b2.turnId, a3.turnId]);
  }, 180_000);

  it('does not let a slow pre-placement storage inspection in one Workspace hold back another Workspace', async () => {
    const { workspaceId: wsA, owner } = seed.team;
    const { core, host } = await openWorkers(seed, oneWorkerPerSandbox);
    const wsB = ok(await core.call('workspace.create', { name: 'Workspace B' }, owner.session))
      .id as string;

    // Give Thread A an existing storage on the Host so the follow-up Turn runs inspectWorkerStorageForReuse.
    const a0 = await startTask(core, wsA, owner);
    expect((await endOfTask(core, host, a0, owner)).status).toBe('completed');

    // Stall storage inspection for Workspace A's follow-up Turn before placed().
    host.answersStorage = false;
    const a1 = await startTask(core, wsA, owner, a0.threadId, 'Reuse Thread A storage.');
    await new Promise((resolve) => setTimeout(resolve, 600));

    // Workspace B needs a fresh storage (no reuse inspect) and MUST complete while A1 is still stalled.
    const b1 = await startTask(core, wsB, owner, undefined, 'Fast Workspace B Turn.');
    expect((await endOfTask(core, host, b1, owner)).status).toBe('completed');
    expect((await readTask(core, a1, owner)).status).not.toBe('completed');

    // Unblock storage inspection -> Workspace A's Turn now completes cleanly too.
    host.answersStorage = true;
    expect((await endOfTask(core, host, a1, owner)).status).toBe('completed');
  }, 180_000);
});
