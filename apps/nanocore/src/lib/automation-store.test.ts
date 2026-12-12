import { describe, expect, it, vi } from 'vitest';
import { publishOccurrence } from '../runtime/recurring-schedule-service.js';
import { readScheduledAdmissionText } from '../runtime/scheduler-dispatch-input.js';
import {
  cancelSchedulerAdmissionEntry,
  requireSchedulerAdmissionEntry,
} from '../scheduler-records.js';
import { shutdownControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import { openCoreDb, openWorkspaceDb } from '../storage/db.js';
import { exportRecurringPortableHistory } from '../storage/recurring-portable-history.js';
import { acceptedOccurrence, findOccurrence } from '../storage/recurring-records.js';
import {
  createScheduleFixture,
  queueTestOccurrence,
  scheduleDependencies,
} from '../test-support/scheduling.js';
import { createTestStore } from '../test-support/store.js';
import { AutomationMutationError, AutomationStore } from './automation-store.js';

async function fixture() {
  const f = await createScheduleFixture();
  const { intervalSeconds: _interval, ...base } = f.definition;
  return {
    ...f,
    store: f.schedules,
    products: f.store,
    clock: f.now,
    definition: { ...base, intervalSeconds: 5 },
    monthlyDefinition: {
      ...base,
      monthlyUtc: { zone: 'UTC' as const, dayOfMonth: 28, hour: 9, minute: 0, second: 0 },
    },
  };
}
describe('durable fixed-interval recurrence', () => {
  it('refuses an overflowing fixed interval before it can block another schedule scan', async () => {
    const { store, userId, definition } = await fixture();
    const healthy = await store.createAutomation(userId, definition);
    await store.updateAutomation(userId, healthy.id, {
      expectedRevision: healthy.revision,
      status: 'active',
      scheduledAt: '2026-10-16T00:00:00.000Z',
    });
    // Scheduler Recurring Event Triggers: calendar overflow is a refusal at admission.
    await expect
      .soft(store.createAutomation(userId, { ...definition, intervalSeconds: 300_000_000_000 }))
      .rejects.toThrow(AutomationMutationError);
    expect(await store.collectScanCandidates('2026-10-16T00:00:00.000Z')).toEqual([
      expect.objectContaining({ scheduleId: healthy.id }),
    ]);
  });

  it('refuses unsafe activation of a retained paused definition without changing it', async () => {
    const { db, store, userId, definition } = await fixture();
    const unsafe = await store.createAutomation(userId, definition);
    // Fault-inject a previously admitted cadence at its owning retained-row seam.
    const retained = { ...unsafe, intervalSeconds: 300_000_000_000 };
    db.sqlite
      .prepare('UPDATE recurring_schedules SET record_json = ? WHERE id = ?')
      .run(JSON.stringify(retained), unsafe.id);
    await expect(
      store.updateAutomation(userId, unsafe.id, {
        expectedRevision: unsafe.revision,
        status: 'active',
        scheduledAt: '2026-10-16T00:00:00.000Z',
      })
    ).rejects.toThrow(AutomationMutationError);
    expect(await store.getAutomation(unsafe.id)).toEqual(retained);
  });

  it('admits a very large representable cadence without an arbitrary interval ceiling', async () => {
    const { store, userId, definition } = await fixture();
    const created = await store.createAutomation(userId, {
      ...definition,
      intervalSeconds: 250_000_000_000,
    });
    const active = await store.updateAutomation(userId, created.id, {
      expectedRevision: created.revision,
      status: 'active',
      scheduledAt: '2026-10-16T00:00:00.000Z',
    });
    expect(active.intervalSeconds).toBe(250_000_000_000);
    const candidates = await store.collectScanCandidates('2026-10-16T00:00:00.000Z');
    expect(candidates).toHaveLength(1);
    expect((await store.getAutomation(created.id)).nextScheduledAt).toBe(
      '9948-12-22T12:26:40.000Z'
    );
  });

  it('contains a retained overflowing successor while committing healthy scan work once', async () => {
    const { db, store, userId, definition } = await fixture();
    const active = await Promise.all(
      [0, 1].map(async () => {
        const created = await store.createAutomation(userId, definition);
        return await store.updateAutomation(userId, created.id, {
          expectedRevision: created.revision,
          status: 'active',
          scheduledAt: '2026-10-16T00:00:00.000Z',
        });
      })
    );
    const [healthy, unsafe] = active;
    db.sqlite
      .prepare('UPDATE recurring_schedules SET record_json = ? WHERE id = ?')
      .run(JSON.stringify({ ...unsafe, intervalSeconds: 300_000_000_000 }), unsafe!.id);
    const candidates = await store.collectScanCandidates('2026-10-16T00:00:00.000Z');
    expect(candidates.map((candidate) => candidate.scheduleId).sort()).toEqual(
      active.map((entry) => entry.id).sort()
    );
    for (const candidate of candidates)
      await store.settle(candidate, {
        kind: 'refused',
        reason: 'thread_busy',
        at: candidate.createdAt,
      });
    expect(await store.getAutomation(unsafe!.id)).toMatchObject({
      nextScheduledAt: null,
      greatestAccountedScheduledAt: '2026-10-16T00:00:00.000Z',
    });
    expect(await store.collectScanCandidates('2026-10-16T00:00:00.000Z')).toEqual([]);
    expect(await store.collectScanCandidates('2026-10-16T00:00:05.000Z')).toEqual([
      expect.objectContaining({ scheduleId: healthy!.id, scheduledAt: '2026-10-16T00:00:05.000Z' }),
    ]);
    expect((await store.listHistory(unsafe!.id)).items).toHaveLength(1);
    expect((await store.listHistory(unsafe!.id)).items[0]).toMatchObject({
      record: { outcome: { kind: 'refused', reason: 'thread_busy' } },
    });
  });

  it('accounts an expired retained final instant without poisoning the SQL live frontier', async () => {
    const { db, store, setTime, userId, definition } = await fixture();
    const unsafe = await store.createAutomation(userId, definition);
    const active = await store.updateAutomation(userId, unsafe.id, {
      expectedRevision: unsafe.revision,
      status: 'active',
      scheduledAt: '2026-10-16T00:00:00.000Z',
    });
    db.sqlite
      .prepare('UPDATE recurring_schedules SET record_json = ? WHERE id = ?')
      .run(JSON.stringify({ ...active, intervalSeconds: 300_000_000_000 }), unsafe.id);
    const healthy = await store.createAutomation(userId, definition);
    await store.updateAutomation(userId, healthy.id, {
      expectedRevision: healthy.revision,
      status: 'active',
      scheduledAt: '2026-10-16T00:20:00.000Z',
    });
    setTime('2026-10-16T00:20:00.000Z');
    expect(await store.collectScanCandidates('2026-10-16T00:20:00.000Z')).toEqual([
      expect.objectContaining({ scheduleId: healthy.id }),
    ]);
    expect((await store.listHistory(unsafe.id)).items).toEqual([
      expect.objectContaining({
        kind: 'expired-range',
        record: expect.objectContaining({
          count: 1,
          firstScheduledAt: '2026-10-16T00:00:00.000Z',
          lastScheduledAt: '2026-10-16T00:00:00.000Z',
        }),
      }),
    ]);
    expect((await store.getAutomation(unsafe.id)).nextScheduledAt).toBeNull();
  });

  it.each(['pause', 'delete'] as const)(
    'seals a retained overflowing cadence on %s without losing its final instant',
    async (action) => {
      const { db, store, userId, definition } = await fixture();
      const created = await store.createAutomation(userId, definition);
      const active = await store.updateAutomation(userId, created.id, {
        expectedRevision: created.revision,
        status: 'active',
        scheduledAt: '2026-10-16T00:00:00.000Z',
      });
      db.sqlite
        .prepare('UPDATE recurring_schedules SET record_json = ? WHERE id = ?')
        .run(JSON.stringify({ ...active, intervalSeconds: 300_000_000_000 }), created.id);
      if (action === 'pause')
        await store.updateAutomation(userId, created.id, {
          expectedRevision: active.revision,
          status: 'paused',
        });
      else await store.deleteAutomation(userId, created.id);
      expect(await store.getAutomation(created.id)).toMatchObject({
        status: action === 'pause' ? 'paused' : 'deleted',
        nextScheduledAt: null,
      });
      expect((await store.listHistory(created.id)).items).toEqual([
        expect.objectContaining({
          kind: 'expired-range',
          record: expect.objectContaining({
            count: 1,
            firstScheduledAt: '2026-10-16T00:00:00.000Z',
          }),
        }),
      ]);
      expect(await store.collectScanCandidates('2026-10-16T00:00:00.000Z')).toEqual([]);
    }
  );

  it('writes v1 paused schedules and preserves identity across a database reopen', async () => {
    const { db, root, clock, store, userId, definition } = await fixture();
    const schedule = await store.createAutomation(userId, definition);
    expect(schedule).toMatchObject({
      status: 'paused',
      actor: {
        kind: 'automation',
        id: schedule.id,
        responsibleUserId: userId,
      },
    });
    expect(
      db.sqlite.prepare('SELECT schema_version AS schemaVersion FROM recurring_schedules').get()
    ).toEqual({ schemaVersion: 1 });
    db.sqlite
      .prepare('UPDATE recurring_schedules SET record_json = ? WHERE id = ?')
      .run(
        JSON.stringify({ ...schedule, annotation: 'Descriptive schedule annotation.' }),
        schedule.id
      );
    const retained = db.sqlite
      .prepare('SELECT record_json FROM recurring_schedules WHERE id = ?')
      .get(schedule.id);
    await shutdownControlStoreWorkerClient();
    const reopened = openWorkspaceDb(root, definition.workspaceId);
    try {
      expect(await new AutomationStore(store.coreDb, clock).getAutomation(schedule.id)).toEqual(
        schedule
      );
      expect(
        reopened.sqlite
          .prepare('SELECT record_json FROM recurring_schedules WHERE id = ?')
          .get(schedule.id)
      ).toEqual(retained);
    } finally {
      reopened.sqlite.close();
    }
  });
});

it('joins a v1 Workspace occurrence to one original queued Turn across replay and logical deletion', async () => {
  const f = await createScheduleFixture();
  const active = await f.enable();
  const [r] = await f.schedules.collectScanCandidates(f.now());
  const entry = await queueTestOccurrence(f.schedules, f.store, r!);
  const accepted = acceptedOccurrence(f.db, entry);
  expect(accepted).toEqual({ ...r, outcome: { kind: 'accepted', at: f.now() } });
  expect(readScheduledAdmissionText(f.coreDb, entry)).toBe(active.prompt);
  expect(
    f.db.sqlite.prepare('SELECT schema_version FROM recurring_occurrences').pluck().get()
  ).toBe(1);
  const original = JSON.stringify({ ...accepted, annotation: 'descriptive addition' });
  f.db.sqlite
    .prepare('UPDATE recurring_occurrences SET record_json=? WHERE id=?')
    .run(original, r!.id);
  expect(acceptedOccurrence(f.db, entry)).toEqual(accepted);
  await f.schedules.deleteAutomation(f.userId, active.id);
  await expect(
    f.schedules.updateAutomation(f.userId, active.id, {
      expectedRevision: 3,
      status: 'active',
      scheduledAt: f.now(),
    })
  ).rejects.toThrow(AutomationMutationError);
  expect(await f.schedules.collectScanCandidates(f.now())).toEqual([]);
  expect(await queueTestOccurrence(f.schedules, f.store, r!)).toEqual(entry);
  expect(
    f.coreDb.sqlite.prepare('SELECT count(*) FROM scheduler_admission_entries').pluck().get()
  ).toBe(1);
  expect(
    f.db.sqlite
      .prepare('SELECT record_json FROM recurring_occurrences WHERE id=?')
      .pluck()
      .get(r!.id)
  ).toBe(original);
});

it.each(['schedule', 'slot', 'range'])(
  'refuses a future %s version without mutating the retained original',
  async (kind) => {
    const f = await createScheduleFixture();
    const active = await f.enable();
    f.setTime('2026-10-16T01:00:00.000Z');
    const [r] = await f.schedules.collectScanCandidates(f.now());
    const table = kind === 'schedule' ? 'recurring_schedules' : 'recurring_occurrences';
    const id =
      kind === 'schedule'
        ? active.id
        : f.db.sqlite
            .prepare('SELECT id FROM recurring_occurrences WHERE kind=?')
            .pluck()
            .get(kind);
    expect(
      f.db.sqlite.prepare(`UPDATE ${table} SET schema_version=2 WHERE id=?`).run(id).changes
    ).toBe(1);
    const row = () => f.db.sqlite.prepare(`SELECT * FROM ${table} WHERE id=?`).get(id);
    const retained = row();
    expect(() => exportRecurringPortableHistory(f.db.sqlite, f.workspaceId)).toThrow(
      'Unsupported retained record format.'
    );
    if (kind === 'schedule') {
      await expect(f.schedules.getAutomation(active.id, f.workspaceId)).rejects.toThrow();
      await expect(
        f.schedules.updateAutomation(f.userId, active.id, { expectedRevision: 2, status: 'paused' })
      ).rejects.toThrow();
    } else {
      await expect(f.schedules.listHistory(active.id)).rejects.toThrow();
      if (kind === 'slot') {
        expect(() => findOccurrence(f.db, r!)).toThrow('Unsupported retained record format.');
        await expect(
          f.schedules.settle(r!, { kind: 'refused', reason: 'thread_busy', at: f.now() })
        ).rejects.toThrow();
      }
    }
    if (kind !== 'range')
      await expect(f.schedules.collectScanCandidates('2026-10-16T02:00:00.000Z')).rejects.toThrow();
    expect(row()).toEqual(retained);
  }
);

it('refuses a queue digest mismatch without replacing the original pending key after lost settlement', async () => {
  const f = await createScheduleFixture();
  await f.enable();
  const [r] = await f.schedules.collectScanCandidates(f.now());
  const entry = await queueTestOccurrence(f.schedules, f.store, r!);
  expect(acceptedOccurrence(f.db, entry)?.id).toBe(r!.id);
  f.coreDb.sqlite
    .prepare('UPDATE scheduler_admission_entries SET input_digest=? WHERE queue_entry_id=?')
    .run('0'.repeat(64), entry.queueEntryId);
  f.db.sqlite
    .prepare(
      "UPDATE recurring_occurrences SET record_json=json_set(record_json,'$.outcome',NULL) WHERE id=?"
    )
    .run(r!.id);
  await expect(
    publishOccurrence(scheduleDependencies(f.schedules, f.store), r!, f.now)
  ).rejects.toThrow();
  expect(findOccurrence(f.db, r!)).toEqual(r);
  expect(f.store.listThreadTurns(f.workspaceId, f.threadId).map((t) => t.id)).toEqual([r!.turnId]);
});
it('writes v1 lossless ranges and serves huge-outage live work without unbounded replay', async () => {
  const { db, store, setTime, userId, definition } = await fixture();
  const schedule = await store.createAutomation(userId, definition);
  await store.updateAutomation(userId, schedule.id, {
    expectedRevision: 1,
    status: 'active',
    scheduledAt: '2026-10-16T00:00:00.000Z',
  });
  setTime('2036-10-16T00:00:00.000Z');
  const candidates = await store.collectScanCandidates('2036-10-16T00:00:00.000Z');
  expect(candidates).toHaveLength(1);
  expect(candidates[0]!.scheduledAt).toBe('2036-10-15T23:50:05.000Z');
  const history = await store.listHistory(schedule.id, 128);
  expect(history.items).toHaveLength(2);
  const range = history.items.find((entry) => entry.kind === 'expired-range')!.record;
  expect(range).toMatchObject({
    firstScheduledAt: '2026-10-16T00:00:00.000Z',
    lastScheduledAt: '2036-10-15T23:50:00.000Z',
    count: 63_123_721,
  });
  expect(
    db.sqlite
      .prepare(
        "SELECT schema_version AS schemaVersion FROM recurring_occurrences WHERE kind='range'"
      )
      .get()
  ).toEqual({ schemaVersion: 1 });
  db.sqlite
    .prepare('UPDATE recurring_occurrences SET record_json = ? WHERE id = ?')
    .run(JSON.stringify({ ...range, annotation: 'Descriptive range annotation.' }), range.id);
  const retained = db.sqlite
    .prepare('SELECT record_json FROM recurring_occurrences WHERE id = ?')
    .get(range.id);
  expect(
    (await store.listHistory(schedule.id, 128)).items.find(
      (entry) => entry.kind === 'expired-range'
    )?.record
  ).toEqual(range);
  expect(
    db.sqlite.prepare('SELECT record_json FROM recurring_occurrences WHERE id = ?').get(range.id)
  ).toEqual(retained);
  expect((await store.getAutomation(schedule.id)).nextScheduledAt).toBe('2036-10-15T23:50:10.000Z');
});

it('orders same-deadline schedules by code units without locale collation', async () => {
  const { store, userId, definition } = await fixture();
  const schedules = [
    await store.createAutomation(userId, definition),
    await store.createAutomation(userId, definition),
  ];
  for (const schedule of schedules.toReversed())
    await store.updateAutomation(userId, schedule.id, {
      expectedRevision: schedule.revision,
      status: 'active',
      scheduledAt: '2026-10-16T00:00:00.000Z',
    });
  // A machine-order path must not consult the host's ICU collation at all.
  const locale = vi.spyOn(String.prototype, 'localeCompare').mockImplementation(() => {
    throw new Error('Schedule ordering consulted host locale.');
  });
  let candidates: Awaited<ReturnType<typeof store.collectScanCandidates>>;
  try {
    candidates = await store.collectScanCandidates('2026-10-16T00:00:00.000Z');
  } finally {
    locale.mockRestore();
  }
  expect(candidates.map((occurrence) => occurrence.scheduleId)).toEqual(
    schedules.map((schedule) => schedule.id).sort()
  );
  expect(candidates.map((occurrence) => occurrence.scheduledAt)).toEqual([
    '2026-10-16T00:00:00.000Z',
    '2026-10-16T00:00:00.000Z',
  ]);
});
describe('monthly UTC recurrence lifecycle', () => {
  it('materializes the monthly nominal instant and advances its exact cursor', async () => {
    const { store, clock, setTime, userId, monthlyDefinition } = await fixture();
    setTime('2027-01-28T09:00:00.000Z');
    const paused = await store.createAutomation(userId, monthlyDefinition);
    expect(paused.status).toBe('paused');
    expect(await store.collectScanCandidates(clock())).toEqual([]);
    const active = await store.updateAutomation(userId, paused.id, {
      expectedRevision: 1,
      status: 'active',
      scheduledAt: clock(),
    });
    const candidates = await store.collectScanCandidates(clock());
    expect(candidates).toHaveLength(1);
    expect(candidates[0]).toMatchObject({
      scheduledAt: clock(),
      snapshot: { monthlyUtc: monthlyDefinition.monthlyUtc },
      definitionRevision: active.revision,
    });
    expect(await store.getAutomation(paused.id)).toMatchObject({
      nextScheduledAt: '2027-02-28T09:00:00.000Z',
      greatestAccountedScheduledAt: clock(),
    });
    const secondStore = new AutomationStore(store.coreDb, clock);
    expect((await secondStore.collectScanCandidates(clock())).map((record) => record.id)).toEqual(
      candidates.map((record) => record.id)
    );
  });
});

it('rejects off-rule monthly resume without mutation and replaces complete paused timing', async () => {
  const { store, setTime, userId, monthlyDefinition } = await fixture();
  setTime('2027-01-01T00:00:00.000Z');
  const original = await store.createAutomation(userId, monthlyDefinition);
  for (const scheduledAt of [
    '2027-01-29T09:00:00.000Z',
    '2027-01-28T09:01:00.000Z',
    '2027-01-28T09:00:00.001Z',
    '2027-01-28T09:00:00.0001Z',
  ]) {
    await expect(
      store.updateAutomation(userId, original.id, {
        expectedRevision: 1,
        status: 'active',
        scheduledAt,
      })
    ).rejects.toThrow(AutomationMutationError);
    expect(await store.getAutomation(original.id)).toEqual(original);
  }
  const fixed = await store.updateAutomation(userId, original.id, {
    expectedRevision: 1,
    intervalSeconds: 7,
  });
  expect(fixed.intervalSeconds).toBe(7);
  expect(fixed).not.toHaveProperty('monthlyUtc');
  const monthly = await store.updateAutomation(userId, original.id, {
    expectedRevision: 2,
    monthlyUtc: monthlyDefinition.monthlyUtc,
  });
  expect(monthly.monthlyUtc).toEqual(monthlyDefinition.monthlyUtc);
  expect(monthly).not.toHaveProperty('intervalSeconds');
});

it('rolls back monthly range, cursor and Audit together before retrying the same exact prefix', async () => {
  const { db, store, setTime, userId, monthlyDefinition } = await fixture();
  setTime('2020-01-28T09:00:00.000Z');
  const created = await store.createAutomation(userId, monthlyDefinition);
  const active = await store.updateAutomation(userId, created.id, {
    expectedRevision: 1,
    status: 'active',
    scheduledAt: '2020-01-28T09:00:00.000Z',
  });
  setTime('2027-01-28T09:00:00.000Z');
  db.sqlite.exec(`CREATE TRIGGER reject_monthly_range_audit BEFORE INSERT ON audit_events
    WHEN NEW.action = 'recurring.expired-range.record' BEGIN SELECT RAISE(ABORT, 'range audit rejected'); END;`);
  await expect(store.collectScanCandidates('2027-01-28T09:00:00.000Z')).rejects.toMatchObject({
    name: 'ControlStoreWorkerError',
    code: 'constraint',
    commit: 'not-committed',
    message: 'Control database writer operation failed.',
  });
  expect(await store.getAutomation(created.id)).toEqual(active);
  expect((await store.listHistory(created.id)).items).toEqual([]);
  db.sqlite.exec('DROP TRIGGER reject_monthly_range_audit');
  expect(await store.collectScanCandidates('2027-01-28T09:00:00.000Z')).toHaveLength(1);
  expect((await store.listHistory(created.id)).items).toHaveLength(2);
  const row = (await store.listHistory(created.id)).items.find(
    (item) => item.kind === 'expired-range'
  );
  expect(row).toMatchObject({ record: { count: 84, lastScheduledAt: '2026-12-28T09:00:00.000Z' } });
});

it('fails the SQL frontier closed on contradictory retained core timing', async () => {
  const { db, store, setTime, userId, monthlyDefinition } = await fixture();
  setTime('2027-01-28T09:00:00.000Z');
  const created = await store.createAutomation(userId, monthlyDefinition);
  const active = await store.updateAutomation(userId, created.id, {
    expectedRevision: 1,
    status: 'active',
    scheduledAt: '2027-01-28T09:00:00.000Z',
  });
  db.sqlite
    .prepare('UPDATE recurring_schedules SET record_json = ? WHERE id = ?')
    .run(JSON.stringify({ ...active, intervalSeconds: 5 }), created.id);
  await expect(store.collectScanCandidates('2027-01-28T09:00:00.000Z')).rejects.toThrow();
  expect(db.sqlite.prepare('SELECT count(*) AS n FROM recurring_occurrences').get()).toEqual({
    n: 0,
  });
});

it('preserves one monthly admission per nominal instant across reopen and cancellation', async () => {
  const f = await fixture();
  const times = [
    '2027-01-28T09:00:00.000Z',
    '2027-02-28T09:00:00.000Z',
    '2027-03-28T09:00:00.000Z',
  ];
  f.setTime(times[0]!);
  const paused = await f.schedules.createAutomation(f.userId, f.monthlyDefinition);
  await f.schedules.updateAutomation(f.userId, paused.id, {
    expectedRevision: 1,
    status: 'active',
    scheduledAt: f.now(),
  });
  let core = f.coreDb;
  let schedules = f.schedules;
  let files = f.products;
  try {
    for (const [i, at] of times.entries()) {
      if (i === 1) {
        await shutdownControlStoreWorkerClient();
        core.sqlite.close();
        core = openCoreDb(f.root);
        files = createTestStore({ dataRoot: f.root });
        schedules = new AutomationStore(core, f.now);
      }
      f.setTime(at);
      const [r] = await schedules.collectScanCandidates(at);
      expect(r).toMatchObject({
        scheduledAt: at,
        definitionRevision: 2,
        snapshot: {
          monthlyUtc: f.monthlyDefinition.monthlyUtc,
          actor: paused.actor,
          threadId: f.threadId,
        },
      });
      const entry = await queueTestOccurrence(schedules, files, r!);
      expect(requireSchedulerAdmissionEntry(core, r!.queueEntryId)).toEqual(entry);
      expect(readScheduledAdmissionText(core, entry)).toBe(f.monthlyDefinition.prompt);
      expect(files.getTurnById(entry.turnId)).toMatchObject({
        threadId: f.threadId,
        status: 'pending',
      });
      expect(await schedules.collectScanCandidates(at)).toEqual([]);
      if (i < 2) {
        cancelSchedulerAdmissionEntry(core, entry);
        await files.completeTurn(entry.turnId, { status: 'cancelled', completedAt: at });
        expect(
          await schedules.collectScanCandidates(
            new Date(Date.parse(times[i + 1]!) - 1).toISOString()
          )
        ).toEqual([]);
      }
    }
    const history = (await schedules.listHistory(paused.id)).items;
    expect(history.map(({ record }) => 'scheduledAt' in record && record.scheduledAt)).toEqual(
      times.toReversed()
    );
    expect(new Set(history.map(({ record }) => record.id)).size).toBe(3);
    expect((await schedules.getAutomation(paused.id)).nextScheduledAt).toBe(
      '2027-04-28T09:00:00.000Z'
    );
  } finally {
    if (core !== f.coreDb) core.sqlite.close();
  }
});

it('visits all outstanding keys through bounded Workspace scans despite a blocked older page', async () => {
  const f = await createScheduleFixture();
  const expected = [];
  for (let i = 0; i < 130; i++) expected.push((await f.enable()).id);
  const keys = new Map<string, string>();
  for (let i = 0; i < 6; i++) {
    const page = await f.schedules.collectScanCandidates(f.now());
    for (const slot of page) {
      if (keys.has(slot.scheduleId)) expect(keys.get(slot.scheduleId)).toBe(slot.id);
      keys.set(slot.scheduleId, slot.id);
    }
  }
  expect([...keys.keys()].sort()).toEqual(expected.sort());
  expect(new Set(keys.values()).size).toBe(expected.length);
}, 60000);
