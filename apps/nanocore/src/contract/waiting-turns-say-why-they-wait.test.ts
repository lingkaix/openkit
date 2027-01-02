// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pauseAgentWork } from '../test-support/agent-work-pause.js';
import {
  type Core,
  disposeCores,
  ok,
  type Person,
  startCore,
} from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  accepted,
  applyOneWorkerPerSandbox,
  completeTurn,
  endOfTask,
  openBeforeTheHost,
  openWorkers,
  readTask,
  seedWorkers,
  startTask,
  type WorkerSeed,
  type WorkerTask,
  workerTurn,
} from '../test-support/outside-host.js';
import { killWithConversationOnRecord } from '../test-support/worker-files.js';

let provider: ModelProvider;
let seed: WorkerSeed;

beforeAll(async () => {
  provider = await startModelProvider();
  seed = await seedWorkers(provider);
}, 300_000);

afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

const patient = { timeout: 30_000 };

async function readDashboardNow(core: Core, task: WorkerTask, person: Person) {
  const dashboard = ok(
    await core.call(
      'thread.dashboard',
      { workspaceId: task.workspaceId, threadId: task.threadId },
      person.session
    )
  );
  return dashboard.now;
}

async function readBusyTargetReason(
  core: Core,
  task: WorkerTask,
  person: Person
): Promise<string | null> {
  const catalog = ok(
    await core.call(
      'conversation.targets',
      { workspaceId: task.workspaceId, threadId: task.threadId },
      person.session
    )
  );
  const worker = catalog.targets.find(
    (target: { kind?: string; availability?: string }) =>
      target.kind === 'running-worker' && target.availability === 'busy'
  );
  return worker?.unavailableReason ?? null;
}

describe('waiting Turns say why they wait and since when', () => {
  it('transitions across disconnected Host, pause, and full Host with fixed since and per-Turn wait start', async () => {
    // S-8 startWait, S-9, A-FLT-54
    const { workspaceId, owner, administrator } = seed.team;
    const { core, host } = await openBeforeTheHost(seed);
    await applyOneWorkerPerSandbox(core, administrator);

    // 1. No Host is connected yet -> startWait is no_host_connected.
    const first = await startTask(core, workspaceId, owner);
    await expect
      .poll(async () => (await readTask(core, first, owner)).startWait?.reason, patient)
      .toBe('no_host_connected');
    const firstDisconnected = await readTask(core, first, owner);
    const firstSince = firstDisconnected.startWait.since;
    expect(typeof firstSince).toBe('string');
    expect((await readDashboardNow(core, first, owner)).startWait).toEqual({
      reason: 'no_host_connected',
      since: firstSince,
    });
    expect(await readBusyTargetReason(core, first, owner)).toBe(
      'No execution Host is connected. This Turn starts when a Host connects.'
    );

    // 2. Administrator pauses agent work while Host is still disconnected -> reason changes, since stays identical!
    await pauseAgentWork(core, administrator, true);
    await expect
      .poll(async () => (await readTask(core, first, owner)).startWait?.reason, patient)
      .toBe('agent_work_paused');
    expect((await readTask(core, first, owner)).startWait).toEqual({
      reason: 'agent_work_paused',
      since: firstSince,
    });
    expect((await readDashboardNow(core, first, owner)).startWait).toEqual({
      reason: 'agent_work_paused',
      since: firstSince,
    });
    expect(await readBusyTargetReason(core, first, owner)).toBe(
      'An administrator paused agent work. This Turn starts when the pause ends.'
    );

    // 2b. Unpause while Host is still disconnected -> returns to no_host_connected with the SAME since!
    await pauseAgentWork(core, administrator, false);
    await expect
      .poll(async () => (await readTask(core, first, owner)).startWait?.reason, patient)
      .toBe('no_host_connected');
    expect((await readTask(core, first, owner)).startWait).toEqual({
      reason: 'no_host_connected',
      since: firstSince,
    });

    // 3. Connect 1-slot Host; hold Turn 1 open so Turn 1 leaves startWait and Turn 2 waits on full Host.
    let finishFirst!: () => void;
    const firstHeld = new Promise<void>((resolve) => {
      finishFirst = resolve;
    });
    host.worker = async (turn) => {
      if (turn.lineage.turnId === first.turnId) {
        await turn.start();
        await firstHeld;
        turn.say('The first task is done.');
        accepted(await turn.finish());
        return;
      }
      await completeTurn(turn);
    };
    await host.connect();
    await workerTurn(host, first);

    await expect
      .poll(async () => (await readTask(core, first, owner)).startWait, patient)
      .toBeUndefined();
    expect((await readDashboardNow(core, first, owner)).startWait).toBeUndefined();

    // Cleanup view lists connected Host target with 1 occupied slot, 0 closing, 0 heldUnproved.
    const busyCleanup = ok(
      await core.call('administration.cleanup-read', {}, administrator.session)
    );
    expect(busyCleanup.hostCapacity).toEqual([
      {
        runtimeTargetId: expect.any(String),
        connected: true,
        slotCount: 1,
        occupiedSlots: 1,
        closingSlots: 0,
        heldUnprovedSlots: 0,
      },
    ]);

    // 4. Turn 2 arrives while the single Host place is in use; Turn 3 arrives behind Turn 2 with its OWN since.
    const second = await startTask(core, workspaceId, owner);
    await expect
      .poll(async () => (await readTask(core, second, owner)).startWait?.reason, patient)
      .toBe('host_places_in_use');
    const secondSince = (await readTask(core, second, owner)).startWait.since;
    expect((await readDashboardNow(core, second, owner)).startWait).toEqual({
      reason: 'host_places_in_use',
      since: secondSince,
    });
    expect(await readBusyTargetReason(core, second, owner)).toBe(
      'All places on the execution Host are in use. This Turn starts when a place is free.'
    );

    await expect
      .poll(() => Date.now(), { interval: 1, timeout: 1_000 })
      .toBeGreaterThan(Date.parse(secondSince));
    const third = await startTask(core, workspaceId, owner);
    await expect
      .poll(async () => (await readTask(core, third, owner)).startWait?.reason, patient)
      .toBe('host_places_in_use');
    const thirdSince = (await readTask(core, third, owner)).startWait.since;
    expect(Date.parse(thirdSince)).toBeGreaterThan(Date.parse(secondSince));
    expect((await readDashboardNow(core, third, owner)).startWait).toEqual({
      reason: 'host_places_in_use',
      since: thirdSince,
    });

    // 5. Pause while Turn 2 and Turn 3 wait -> both switch to agent_work_paused keeping their own since.
    await pauseAgentWork(core, administrator, true);
    await expect
      .poll(async () => (await readTask(core, second, owner)).startWait, patient)
      .toEqual({ reason: 'agent_work_paused', since: secondSince });
    await expect
      .poll(async () => (await readTask(core, third, owner)).startWait, patient)
      .toEqual({ reason: 'agent_work_paused', since: thirdSince });

    // Unpause and finish Turn 1 -> Turn 2 and Turn 3 run and finish; hostCapacity shows 0 occupied slots.
    await pauseAgentWork(core, administrator, false);
    finishFirst();
    expect((await endOfTask(core, host, first, owner)).status).toBe('completed');
    expect((await endOfTask(core, host, second, owner)).status).toBe('completed');
    expect((await endOfTask(core, host, third, owner)).status).toBe('completed');
    expect((await readTask(core, second, owner)).startWait).toBeUndefined();
    expect((await readTask(core, third, owner)).startWait).toBeUndefined();

    await expect
      .poll(
        async () =>
          ok(await core.call('administration.cleanup-read', {}, administrator.session))
            .hostCapacity,
        patient
      )
      .toEqual([
        {
          runtimeTargetId: expect.any(String),
          connected: true,
          slotCount: 1,
          occupiedSlots: 0,
          closingSlots: 0,
          heldUnprovedSlots: 0,
        },
      ]);
  }, 240_000);

  it('reports earlier_worker_ending while a Thread waits for its own storage even when the Host has a free place', async () => {
    // S-8 Point 1 & tests: reason 4 must run with a free place on the Host.
    const { workspaceId, owner, administrator } = seed.team;
    const { core: lost, host } = await openWorkers(seed);
    host.capacity = 2;
    await host.disconnect();
    await host.connect();
    host.worker = (turn) => turn.start();
    host.stops = false;

    const first = await startTask(lost, workspaceId, owner);
    await workerTurn(host, first);
    await killWithConversationOnRecord(lost, first);
    await host.disconnect();

    const core = await startCore({ dataRoot: lost.dataRoot, mode: 'server', identified: true });
    await expect
      .poll(async () => (await readTask(core, first, owner)).status, patient)
      .toBe('interrupted');
    await host.connect();

    // Host has 2 slots, only 1 occupied (closing), so 1 slot is FREE!
    const cleanup = ok(await core.call('administration.cleanup-read', {}, administrator.session));
    expect(cleanup.hostCapacity).toEqual([
      {
        runtimeTargetId: expect.any(String),
        connected: true,
        slotCount: 2,
        occupiedSlots: 1,
        closingSlots: 1,
        heldUnprovedSlots: 0,
      },
    ]);

    // Abandon Turn 1's attempt so Thread A accepts Turn 2 while Turn 1's Sandbox still holds Thread A's storage.
    const attempt = cleanup.items.find(
      (item: { source: string; target?: { turnId?: string } }) =>
        item.source === 'execution-attempt' && item.target?.turnId === first.turnId
    );
    expect(attempt?.abandonment).toBeDefined();
    ok(
      await core.call(
        'administration.attempt-abandon',
        {
          attemptId: attempt.target.attemptId,
          expectedRevision: attempt.abandonment.expectedRevision,
          scopes: attempt.abandonment.scopes,
        },
        administrator.session,
        randomUUID()
      )
    );

    host.worker = completeTurn;
    const started = ok(
      await core.call(
        'task.start',
        { workspaceId, threadId: first.threadId, input: 'Continue on this Thread.' },
        owner.session,
        randomUUID()
      )
    );
    const second: WorkerTask = { workspaceId, threadId: first.threadId, turnId: started.turn.id };

    await expect
      .poll(async () => (await readTask(core, second, owner)).startWait?.reason, patient)
      .toBe('earlier_worker_ending');
    const wait = (await readTask(core, second, owner)).startWait;
    expect(wait).toEqual({
      reason: 'earlier_worker_ending',
      since: expect.any(String),
    });
    expect((await readDashboardNow(core, second, owner)).startWait).toEqual(wait);
    expect(await readBusyTargetReason(core, second, owner)).toBe(
      'The earlier Worker of this Thread is still ending. This Turn starts when it has ended.'
    );

    // Allow the earlier Sandbox to finish stopping -> Thread storage releases -> Turn 2 finishes!
    host.stops = true;
    expect((await endOfTask(core, host, second, owner)).status).toBe('completed');
    expect((await readTask(core, second, owner)).startWait).toBeUndefined();
  }, 240_000);
});
