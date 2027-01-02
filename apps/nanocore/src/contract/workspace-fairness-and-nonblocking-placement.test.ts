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
  firstRun,
  openBeforeTheHost,
  openWorkers,
  readTask,
  scheduleWork,
  seedWorkers,
  startTask,
  type WorkerSeed,
  workerTurn,
} from '../test-support/outside-host.js';
import { placementOrder, placementProbe } from '../test-support/placement-probe.js';

async function applySharedTwoWorkers(core: Core, administrator: Person): Promise<void> {
  const current = await readStandingConfig(core, administrator.session, SERVER_RUNTIME_KEY);
  await applyStandingConfig(
    core,
    administrator.session,
    SERVER_RUNTIME_KEY,
    {
      ...current.document,
      nanohost: { ...(current.document?.nanohost ?? {}), maxActiveTurnsPerSandbox: 2 },
    },
    current,
    'Set nanohost.maxActiveTurnsPerSandbox = 2 for shared Sandbox test.'
  );
}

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
    const { workspaceId: wsA, owner, administrator } = seed.team;
    const { core, host } = await openWorkers(seed, undefined, placementProbe);
    await applyOneWorkerPerSandbox(core, administrator);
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

    const beforeRelease = core.output().length;
    releaseBlocker();
    expect((await endOfTask(core, host, blocker, owner)).status).toBe('completed');
    for (const task of [a1, a2, a3, b1, b2]) {
      expect((await endOfTask(core, host, task, owner)).status).toBe('completed');
    }

    await host.disconnect();
    await core.stop();

    // Rotate between eligible Workspaces at the first launch check and give the place to the first Turn through preparation.
    const a = [a1.turnId, a2.turnId, a3.turnId];
    const b = [b1.turnId, b2.turnId];
    const { picked: checks, ready } = placementOrder(core.output().slice(beforeRelease));
    const picked = checks.filter((id) => id !== blocker.turnId);
    expect(picked, 'Missing first history.goal.task.scope read for a waiting Turn').toHaveLength(5);
    expect(ready, 'Expected five execution.worker-checkpoint.begin replies').toHaveLength(5);
    for (const order of [picked, startedOrder]) {
      expect(order.filter((id) => a.includes(id))).toEqual(a);
      expect(order.filter((id) => b.includes(id))).toEqual(b);
    }
    expect(picked.slice(0, 2)).toEqual([a1.turnId, b1.turnId]);
    if (picked.indexOf(b2.turnId) < picked.indexOf(a2.turnId)) {
      expect(startedOrder.indexOf(b1.turnId)).toBeLessThan(startedOrder.indexOf(a1.turnId));
    }
    if (picked.indexOf(a3.turnId) < picked.indexOf(b2.turnId)) {
      expect(startedOrder.indexOf(a2.turnId)).toBeLessThan(startedOrder.indexOf(b1.turnId));
    }
    expect(startedOrder).toEqual(ready);
  }, 180_000);

  for (const restart of [false, true]) {
    const when = restart ? 'after Core restarts' : 'during ordinary work';
    it(`keeps the only place for the older Turn of the same Workspace ${when}`, async () => {
      const { workspaceId, owner, administrator } = seed.team;
      const { core, host } = await openWorkers(seed);
      await applyOneWorkerPerSandbox(core, administrator);
      expect(host.capacity).toBe(1);
      const otherWorkspaceId = ok(
        await core.call('workspace.create', { name: 'Canary Workspace' }, owner.session)
      ).id as string;
      const first = await startTask(core, workspaceId, owner);
      expect((await endOfTask(core, host, first, owner)).status).toBe('completed');

      if (restart) await host.disconnect();
      host.answersStorage = false;
      const older = await startTask(core, workspaceId, owner, first.threadId, 'Reuse storage.');
      const younger = await startTask(core, workspaceId, owner);
      let running = core;
      let canary!: Awaited<ReturnType<typeof startTask>>;
      if (restart) {
        await core.stop();
        running = await startCore({ dataRoot: core.dataRoot, mode: 'server', identified: true });
        await host.connect();
      }
      try {
        await expect.poll(() => host.openStorage, patient).toBeGreaterThan(0);
        await expect
          .poll(async () => (await readTask(running, younger, owner)).status, patient)
          .toBe('pending');
        // Run an unrelated Workspace Turn to completion on the sole Host place while older inspects storage so Core's pump actively evaluates younger and still keeps older ahead of it.
        canary = await startTask(running, otherWorkspaceId, owner, undefined, 'Canary.');
        expect((await endOfTask(running, host, canary, owner)).status).toBe('completed');
        expect(host.turns.map(({ lineage }) => lineage.turnId)).toEqual([
          first.turnId,
          canary.turnId,
        ]);
      } finally {
        host.answersStorage = true;
      }
      for (const task of [older, younger]) {
        expect((await endOfTask(running, host, task, owner)).status).toBe('completed');
      }
      expect(host.turns.map(({ lineage }) => lineage.turnId)).toEqual([
        first.turnId,
        canary.turnId,
        older.turnId,
        younger.turnId,
      ]);
    }, 120_000);
  }

  it('does not let a slow pre-placement storage inspection in one Workspace hold back another Workspace', async () => {
    const { workspaceId: wsA, owner, administrator } = seed.team;
    const { core, host } = await openWorkers(seed);
    await applyOneWorkerPerSandbox(core, administrator);
    const wsB = ok(await core.call('workspace.create', { name: 'Workspace B' }, owner.session))
      .id as string;

    // Give Thread A an existing storage on the Host so the follow-up Turn runs inspectWorkerStorageForReuse.
    const a0 = await startTask(core, wsA, owner);
    expect((await endOfTask(core, host, a0, owner)).status).toBe('completed');

    // Stall storage inspection for Workspace A's follow-up Turn before placed().
    host.answersStorage = false;
    const a1 = await startTask(core, wsA, owner, a0.threadId, 'Reuse Thread A storage.');
    try {
      await expect.poll(() => host.openStorage, patient).toBeGreaterThan(0);

      // Workspace B needs a fresh storage (no reuse inspect) and MUST complete while A1 is still stalled.
      const b1 = await startTask(core, wsB, owner, undefined, 'Fast Workspace B Turn.');
      expect((await endOfTask(core, host, b1, owner)).status).toBe('completed');
      expect((await readTask(core, a1, owner)).status).not.toBe('completed');
    } finally {
      // Unblock storage inspection -> Workspace A's Turn now completes cleanly too.
      host.answersStorage = true;
    }
    expect((await endOfTask(core, host, a1, owner)).status).toBe('completed');
  }, 180_000);

  it('counts yielded Turns and Automation together at the server limit of 20', async () => {
    const { workspaceId, owner, member, administrator } = seed.team;
    const { core, host } = await openBeforeTheHost(seed);
    await applySharedTwoWorkers(core, administrator);
    host.capacity = 2;
    await host.connect();
    const other = ok(await core.call('workspace.create', { name: 'B' }, owner.session)).id;
    const ordinary = host.worker;
    host.worker = (turn) => turn.start();
    await workerTurn(host, await startTask(core, workspaceId, owner));
    const resident = await workerTurn(host, await startTask(core, other, owner));
    host.worker = ordinary;

    // A queued Turn can also report host_places_in_use. First see the Host inspect its image:
    // only then can preparation discover the different person and yield the placement slot.
    const inspections = () => host.inspectedImages.length;
    const waitForSeparatePlace = async () => {
      const before = inspections();
      const task = await startTask(core, workspaceId, member);
      await expect.poll(inspections, patient).toBeGreaterThan(before);
      await expect
        .poll(async () => (await readTask(core, task, member)).startWait?.reason, patient)
        .toBe('host_places_in_use');
      return task;
    };
    for (let i = 0; i < 19; i += 1) await waitForSeparatePlace();
    const join = await startTask(core, other, owner);
    expect((await workerTurn(host, join)).place.spec.sandboxId).toBe(resident.place.spec.sandboxId);
    expect((await endOfTask(core, host, join, owner)).status).toBe('completed');

    // The same server-wide bound as workers-work-at-the-same-time.test.ts, across Workspaces.
    const twentieth = await waitForSeparatePlace();
    const thread = { workspaceId: other, name: 'Next', visibility: 'workspace' };
    const threadId = ok(await core.call('thread.create', thread, owner.session)).id;
    const next = () =>
      core.call('task.start', { workspaceId: other, threadId, input: 'Next' }, owner.session);
    const full = { status: 409, body: { code: 'scheduler_queue_full' } };
    expect(await next()).toMatchObject(full);

    ok(await core.call('turn.interrupt', { ...twentieth }, member.session));
    await endOfTask(core, host, twentieth, member);
    const due = new Date(Date.now() + 1000).toISOString();
    const scheduled = await scheduleWork(core, workspaceId, owner, due);
    await firstRun(core, workspaceId, owner, scheduled);
    expect(await next()).toMatchObject(full);
  }, 300_000);

  it('does not let an ineligible backlog in one Workspace block an eligible shared-Sandbox join in another Workspace', async () => {
    const { workspaceId: wsA, owner, member, administrator } = seed.team;
    const { core, host } = await openBeforeTheHost(seed);
    await applySharedTwoWorkers(core, administrator);
    host.capacity = 2;
    await host.connect();
    const wsB = ok(await core.call('workspace.create', { name: 'Workspace B' }, owner.session))
      .id as string;

    let releaseResidents!: () => void;
    const residentsGate = new Promise<void>((resolve) => {
      releaseResidents = resolve;
    });
    const residentTurnIds = new Set<string>();
    const ordinary = host.worker;
    host.worker = async (turn) => {
      if (residentTurnIds.has(turn.lineage.turnId)) {
        await turn.start();
        await residentsGate;
        turn.say('Resident finished.');
        await turn.finish({ status: 'completed', stopReason: 'completed' });
        return;
      }
      await ordinary(turn);
    };

    const a0 = await startTask(core, wsA, owner, undefined, 'Resident A0.');
    residentTurnIds.add(a0.turnId);
    const a0Worker = await workerTurn(host, a0);
    const b0 = await startTask(core, wsB, owner, undefined, 'Resident B0.');
    residentTurnIds.add(b0.turnId);
    const b0Worker = await workerTurn(host, b0);
    expect(a0Worker.place.spec.sandboxId).not.toBe(b0Worker.place.spec.sandboxId);

    // 1. Start four explicit-fresh Turns A1..A4 in Workspace A on distinct Threads until all four
    //    wait for a separate Host place. Then queue B1 eligible to join B0: B1 MUST join B0 and
    //    complete before either A0 or B0 ends.
    const freshBacklog: Array<{ workspaceId: string; threadId: string; turnId: string }> = [];
    for (let i = 1; i <= 4; i += 1) {
      const threadId = ok(
        await core.call(
          'thread.create',
          { workspaceId: wsA, name: `Fresh A${i}`, visibility: 'workspace' },
          owner.session
        )
      ).id as string;
      const started = ok(
        await core.call(
          'task.start',
          {
            workspaceId: wsA,
            threadId,
            input: `Explicit fresh task A${i}`,
            workerStorageChoice: { kind: 'fresh' },
          },
          owner.session
        )
      );
      freshBacklog.push({ workspaceId: wsA, threadId, turnId: started.turn.id as string });
    }
    for (const waiting of freshBacklog) {
      await expect
        .poll(async () => (await readTask(core, waiting, owner)).startWait?.reason, patient)
        .toBe('host_places_in_use');
    }

    const b1 = await startTask(core, wsB, owner, undefined, 'Eligible join B1.');
    const b1Worker = await workerTurn(host, b1);
    expect(b1Worker.place.spec.sandboxId).toBe(b0Worker.place.spec.sandboxId);
    expect((await endOfTask(core, host, b1, owner)).status).toBe('completed');
    expect((await readTask(core, a0, owner)).completedAt).toBeNull();
    expect((await readTask(core, b0, owner)).completedAt).toBeNull();

    // 2. Mismatch discovered during preparation: four default-storage Turns in Workspace A started
    //    by a different person (`member`) cannot share A0's Sandbox (discovered during preparation)
    //    and wait for a separate Host slot. An eligible B2 join in Workspace B MUST still start in
    //    B0 and complete before either resident ends.
    const mismatchBacklog: Array<{ workspaceId: string; threadId: string; turnId: string }> = [];
    for (let i = 1; i <= 4; i += 1) {
      mismatchBacklog.push(
        await startTask(core, wsA, member, undefined, `Different-person task M${i}`)
      );
    }
    for (const waiting of mismatchBacklog) {
      await expect
        .poll(async () => (await readTask(core, waiting, member)).startWait?.reason, patient)
        .toBe('host_places_in_use');
    }

    const b2 = await startTask(core, wsB, owner, undefined, 'Eligible join B2.');
    const b2Worker = await workerTurn(host, b2);
    expect(b2Worker.place.spec.sandboxId).toBe(b0Worker.place.spec.sandboxId);
    expect((await endOfTask(core, host, b2, owner)).status).toBe('completed');
    expect((await readTask(core, a0, owner)).completedAt).toBeNull();
    expect((await readTask(core, b0, owner)).completedAt).toBeNull();

    releaseResidents();
    expect((await endOfTask(core, host, a0, owner)).status).toBe('completed');
    expect((await endOfTask(core, host, b0, owner)).status).toBe('completed');
    for (const task of freshBacklog) {
      expect((await endOfTask(core, host, task, owner)).status).toBe('completed');
    }
    for (const task of mismatchBacklog) {
      expect((await endOfTask(core, host, task, member)).status).toBe('completed');
    }
  }, 180_000);
});
