import { expect, it, onTestFinished, vi } from 'vitest';
import { AutomationStore } from '../lib/automation-store.js';
import { findSchedulerAdmissionForStart } from '../scheduler-records.js';
import {
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from '../storage/control-store-worker-client.js';
import { openCoreDb } from '../storage/db.js';
import { createScheduleFixture, scheduleDependencies } from '../test-support/scheduling.js';
import {
  type RecurringScheduleServiceInput,
  startRecurringScheduleService,
} from './recurring-schedule-service.js';

// Keep ordinary admission and its native owners. A queued Turn stays pending for inspection.
vi.mock('./scheduler-dispatch-loop.js', () => ({
  getSchedulerPreparationClaims: () => new Map(),
  runSchedulerDispatchLoop: vi.fn(async () => ({ startedTurns: [] })),
}));

async function fixture() {
  const f = await createScheduleFixture();
  const schedule = await f.enable();
  const dependencies = scheduleDependencies(f.schedules, f.store);
  const errors = vi.fn();
  const setInterval = vi.fn(() => 1);
  const clearInterval = vi.fn();
  const knowledge = vi.fn();
  const start = (options: Partial<RecurringScheduleServiceInput> = {}) => {
    const service = startRecurringScheduleService({
      ...dependencies,
      snapshot: () => dependencies.snapshot,
      now: f.now,
      setInterval,
      clearInterval,
      onError: errors,
      prepareKnowledgeMaintenance: knowledge,
      ...options,
    });
    onTestFinished(() => service.stop());
    return service;
  };
  const history = async () => (await f.schedules.listHistory(schedule.id)).items;
  const entries = () =>
    f.coreDb.sqlite
      .prepare(
        'SELECT queue_entry_id FROM scheduler_admission_entries WHERE workspace_id=? ORDER BY queue_entry_id'
      )
      .pluck()
      .all(f.workspaceId);
  return { ...f, schedule, errors, start, setInterval, clearInterval, knowledge, history, entries };
}

it('uses one five-second timer, holds Worker and Knowledge work on pause, then admits the exact Turn before maintenance', async () => {
  const f = await fixture();
  let paused = true;
  f.knowledge.mockImplementation(() => {
    expect(f.entries()).toHaveLength(1);
  });
  const service = f.start({ agentWorkPaused: () => paused });
  await service.runOnce();
  expect(f.setInterval).toHaveBeenCalledExactlyOnceWith(expect.any(Function), 5000);
  expect(f.knowledge).not.toHaveBeenCalled();
  expect(await f.history()).toEqual([]);
  paused = false;
  f.coreDb.sqlite.pragma('query_only = ON');
  f.db.sqlite.pragma('query_only = ON');
  await service.runOnce();
  expect(f.errors).not.toHaveBeenCalled();
  expect(f.knowledge).toHaveBeenCalledExactlyOnceWith(f.now());
  const [slot] = await f.history();
  if (slot?.kind !== 'occurrence') throw new Error('Missing slot');
  expect(slot.record.outcome).toEqual({ kind: 'accepted', at: f.now() });
  expect(findSchedulerAdmissionForStart(f.coreDb, slot.record)).toMatchObject({
    status: 'queued',
    turnId: slot.record.turnId,
    triggerActor: f.schedule.actor,
  });
  expect(f.store.getTurnById(slot.record.turnId)).toMatchObject({
    threadId: f.threadId,
    status: 'pending',
  });
  service.stop();
  service.stop();
  expect(f.clearInterval).toHaveBeenCalledExactlyOnceWith(1);
  await service.runOnce();
  expect(f.knowledge).toHaveBeenCalledTimes(1);
});

it.each(['pause', 'stop', 'withdraw authority'] as const)(
  'holds the Workspace through asynchronous membership preparation and honors %s before admission',
  async (change) => {
    const f = await fixture();
    let paused = false;
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const service = f.start({
      agentWorkPaused: () => paused,
      withWorkspaceMembership: async (id, users, run) => {
        entered.resolve();
        await release.promise;
        expect(id).toBe(f.workspaceId);
        expect(users).toContain(f.userId);
        return run();
      },
    });
    const running = service.runOnce();
    try {
      await Promise.race([
        entered.promise,
        running.then(() => {
          throw new Error('Missing preparation');
        }),
      ]);
      expect(service.runOnce()).toBe(running);
      expect(
        (await getControlStoreWorkerClient().tryFreezeWorkspace(f.root, f.workspaceId, () => []))
          .status
      ).toBe('busy');
      if (change === 'pause') paused = true;
      if (change === 'stop') service.stop();
      if (change === 'withdraw authority') {
        const { disableCanonicalUser } = await import('../auth/user-lifecycle.js');
        expect(
          f.coreDb.sqlite.transaction(() => disableCanonicalUser(f.coreDb, f.userId))()?.changed
        ).toBe(true);
      }
    } finally {
      release.resolve();
      await running;
    }
    expect(f.entries()).toEqual([]);
    expect(f.store.listThreadTurns(f.workspaceId, f.threadId)).toEqual([]);
    if (change === 'withdraw authority')
      expect(await f.history()).toMatchObject([
        { record: { outcome: { kind: 'refused', reason: 'authority_denied' } } },
      ]);
  }
);

it('preserves a pre-admission busy refusal across restart, even after the conflicting Turn ends', async () => {
  const f = await fixture();
  const turn = await f.store.createTurn(f.workspaceId, f.threadId, 'Busy', {
    kind: 'user',
    id: f.userId,
  });
  const first = f.start();
  await first.runOnce();
  first.stop();
  const original = await f.history();
  expect(original).toMatchObject([
    { record: { outcome: { kind: 'refused', reason: 'thread_busy' } } },
  ]);
  await f.store.completeTurn(turn.id, {
    status: 'completed',
    completedAt: new Date().toISOString(),
  });
  await shutdownControlStoreWorkerClient();
  const second = f.start({ schedules: new AutomationStore(f.coreDb, f.now) });
  await second.runOnce();
  expect(f.entries()).toEqual([]);
  expect(await f.history()).toEqual(original);
  expect(f.knowledge).toHaveBeenCalledTimes(2);
});

it.each(['Turn', 'outcome'] as const)(
  'reconciles the original queue after an unknown %s reply without resubmission',
  async (point) => {
    const f = await fixture();
    const create = f.store.createTurn.bind(f.store);
    const settle = f.schedules.settle.bind(f.schedules);
    const created = vi.spyOn(f.store, 'createTurn');
    const settled = vi.spyOn(f.schedules, 'settle');
    if (point === 'Turn')
      created.mockImplementationOnce(async (...args) => {
        await create(...args);
        throw new Error('lost Turn reply');
      });
    else
      settled.mockImplementationOnce(async (...args) => {
        await settle(...args);
        throw new Error('lost outcome reply');
      });
    const service = f.start();
    await service.runOnce();
    expect(f.errors).toHaveBeenCalledTimes(1);
    const original = f.entries();
    expect(original).toHaveLength(1);
    expect(f.store.listThreadTurns(f.workspaceId, f.threadId)).toHaveLength(1);
    await service.runOnce();
    expect(f.entries()).toEqual(original);
    expect(created).toHaveBeenCalledTimes(1);
    expect(await f.history()).toMatchObject([
      { record: { queueEntryId: original[0], outcome: { kind: 'accepted' } } },
    ]);
  }
);

it('allows a healthy sibling and maintenance to progress while the selected Workspace is frozen', async () => {
  const f = await fixture();
  const sibling = await f.store.createWorkspace('Sibling');
  const { recordWorkspaceOwnerMembership } = await import(
    '../test-support/workspace-membership.js'
  );
  recordWorkspaceOwnerMembership({
    coreDb: f.coreDb,
    workspaceId: sibling.id,
    ownerUserId: f.userId,
  });
  const target = await f.store.createThread(sibling.id, 'Healthy');
  const healthy = await f.enable({ workspaceId: sibling.id, threadId: target.id });
  const freeze = await getControlStoreWorkerClient().tryFreezeWorkspace(
    f.root,
    f.workspaceId,
    () => []
  );
  if (freeze.status !== 'frozen') throw new Error('Workspace not frozen');
  const service = f.start();
  try {
    await service.runOnce();
    expect(f.entries()).toEqual([]);
    expect(f.errors).toHaveBeenCalledTimes(1);
    expect(f.knowledge).toHaveBeenCalledTimes(1);
    expect((await f.schedules.listHistory(healthy.id)).items).toMatchObject([
      { record: { outcome: { kind: 'accepted' } } },
    ]);
  } finally {
    freeze.release();
  }
  await service.runOnce();
  expect(f.entries()).toHaveLength(1);
});

it('retains one scanner owner across Core handles until a stopped scan actually exits', async () => {
  const f = await fixture();
  const core = openCoreDb(f.root);
  const held = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const first = f.start({
    prepareKnowledgeMaintenance: () => {
      entered.resolve();
      return held.promise;
    },
  });
  const running = first.runOnce();
  const other = () => f.start({ schedules: new AutomationStore(core, f.now) });
  try {
    await Promise.race([
      entered.promise,
      running.then(() => {
        throw new Error('Missing maintenance');
      }),
    ]);
    expect(other).toThrow('Recurring scanner already owns');
    first.stop();
    expect(other).toThrow('Recurring scanner already owns');
    held.resolve();
    await running;
    const next = other();
    await next.runOnce();
    next.stop();
    expect(f.entries()).toHaveLength(1);
  } finally {
    held.resolve();
    await running;
    core.sqlite.close();
  }
});
