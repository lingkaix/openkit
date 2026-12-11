import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { startRecurringScheduleService } from '../runtime/recurring-schedule-service.js';
import { readScheduledAdmissionText } from '../runtime/scheduler-dispatch-input.js';
import {
  cancelSchedulerAdmissionEntry,
  denySchedulerAdmissionEntry,
  requireSchedulerAdmissionEntry,
  retryDeniedSchedulerAdmissionEntry,
} from '../scheduler-records.js';
import {
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from '../storage/control-store-worker-client.js';
import { type CoreDb, openCoreDb } from '../storage/db.js';
import { applyMigrations } from '../storage/migrate.js';
import { exportRecurringPortableHistory } from '../storage/recurring-portable-history.js';
import { findAcceptedRecurringOccurrenceForQueue } from '../storage/recurring-records.js';
import {
  DEMO_THREAD_ID,
  DEMO_WORKSPACE_ID,
  seedDemoWorkspace,
} from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { createTestStore } from '../test-support/store.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { AutomationMutationError, AutomationStore } from './automation-store.js';

const fixtures: { root: string; db: CoreDb }[] = [];
async function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'recurrence-store-'));
  const db = openCoreDb(root);
  fixtures.push({ root, db });
  applyMigrations(db);
  await seedDemoWorkspace(createTestStore({ dataRoot: root }), ensureLocalUser(db), []);
  let instant = '2026-10-16T00:00:00.000Z';
  const clock = () => instant;
  const store = new AutomationStore(db, clock);
  return {
    root,
    db,
    clock,
    store,
    setTime: (value: string) => {
      instant = value;
    },
  };
}
afterEach(async () => {
  const remaining = fixtures.splice(0);
  for (const { db } of remaining) if (db.sqlite.open) db.sqlite.close();
  await shutdownControlStoreWorkerClient();
  for (const root of new Set(remaining.map((entry) => entry.root)))
    rmSync(root, { recursive: true, force: true });
});
const definition = {
  workspaceId: DEMO_WORKSPACE_ID,
  threadId: DEMO_THREAD_ID,
  name: 'Poll',
  intervalSeconds: 5,
  prompt: 'Inspect status',
};
const payload = {
  backendId: 'backend_test',
  requestedAgentId: 'worker',
  profileRef: 'provider/main',
  modelId: 'model-exact',
  workspaceCwd: null,
  workspaceRoots: [],
};

describe('durable fixed-interval recurrence', () => {
  it('refuses an overflowing fixed interval before it can block another schedule scan', async () => {
    const { store } = await fixture();
    const userId = testEntityId('usr', 'user_creator');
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
    const { db, store } = await fixture();
    const userId = testEntityId('usr', 'user_creator');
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
    expect(store.getAutomation(unsafe.id)).toEqual(retained);
  });

  it('admits a very large representable cadence without an arbitrary interval ceiling', async () => {
    const { store } = await fixture();
    const userId = testEntityId('usr', 'user_creator');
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
    expect(store.getAutomation(created.id).nextScheduledAt).toBe('9948-12-22T12:26:40.000Z');
  });

  it('contains a retained overflowing successor while committing healthy scan work once', async () => {
    const { db, store } = await fixture();
    const userId = testEntityId('usr', 'user_creator');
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
      await store.commitAttempt(candidate.id, candidate.definitionRevision, {
        kind: 'ready',
        payload,
      });
    expect(store.getAutomation(unsafe!.id)).toMatchObject({
      nextScheduledAt: null,
      greatestAccountedScheduledAt: '2026-10-16T00:00:00.000Z',
    });
    expect(await store.collectScanCandidates('2026-10-16T00:00:00.000Z')).toEqual([]);
    expect(await store.collectScanCandidates('2026-10-16T00:00:05.000Z')).toEqual([
      expect.objectContaining({ scheduleId: healthy!.id, scheduledAt: '2026-10-16T00:00:05.000Z' }),
    ]);
    expect(store.listHistory(unsafe!.id).items).toHaveLength(1);
    expect(store.listHistory(unsafe!.id).items[0]).toMatchObject({
      record: { state: 'admission-accepted' },
    });
  });

  it('accounts an expired retained final instant without poisoning the SQL live frontier', async () => {
    const { db, store, setTime } = await fixture();
    const userId = testEntityId('usr', 'user_creator');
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
    expect(store.listHistory(unsafe.id).items).toEqual([
      expect.objectContaining({
        kind: 'expired-range',
        record: expect.objectContaining({
          count: 1,
          firstScheduledAt: '2026-10-16T00:00:00.000Z',
          lastScheduledAt: '2026-10-16T00:00:00.000Z',
        }),
      }),
    ]);
    expect(store.getAutomation(unsafe.id).nextScheduledAt).toBeNull();
  });

  it.each(['pause', 'delete'] as const)(
    'seals a retained overflowing cadence on %s without losing its final instant',
    async (action) => {
      const { db, store } = await fixture();
      const userId = testEntityId('usr', 'user_creator');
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
      expect(store.getAutomation(created.id)).toMatchObject({
        status: action === 'pause' ? 'paused' : 'deleted',
        nextScheduledAt: null,
      });
      expect(store.listHistory(created.id).items).toEqual([
        expect.objectContaining({
          kind: 'occurrence',
          record: expect.objectContaining({
            state: 'cancelled',
            scheduledAt: '2026-10-16T00:00:00.000Z',
          }),
        }),
      ]);
      expect(await store.collectScanCandidates('2026-10-16T00:00:00.000Z')).toEqual([]);
    }
  );

  it('writes v1 paused schedules and preserves identity across a database reopen', async () => {
    const { db, root, clock, store } = await fixture();
    const schedule = await store.createAutomation(testEntityId('usr', 'user_creator'), definition);
    expect(schedule).toMatchObject({
      status: 'paused',
      actor: {
        kind: 'automation',
        id: schedule.id,
        responsibleUserId: testEntityId('usr', 'user_creator'),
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
    db.sqlite.close();
    const reopened = openCoreDb(root);
    fixtures.push({ root, db: reopened });
    expect(new AutomationStore(reopened, clock).getAutomation(schedule.id)).toEqual(schedule);
    expect(
      reopened.sqlite
        .prepare('SELECT record_json FROM recurring_schedules WHERE id = ?')
        .get(schedule.id)
    ).toEqual(retained);
  });
  it('writes v1 occurrences and atomically accepts one deterministic queue row without retry', async () => {
    const { db, store } = await fixture();
    const created = await store.createAutomation(testEntityId('usr', 'user_creator'), definition);
    const active = await store.updateAutomation(testEntityId('usr', 'user_creator'), created.id, {
      expectedRevision: 1,
      status: 'active',
      scheduledAt: '2026-10-16T00:00:00.000Z',
    });
    const [occurrence] = await store.collectScanCandidates('2026-10-16T00:00:00.000Z');
    const accepted = await store.commitAttempt(occurrence!.id, active.revision, {
      kind: 'ready',
      payload,
    });
    expect(accepted?.state).toBe('admission-accepted');
    expect(accepted?.attempts).toHaveLength(1);
    expect(
      db.sqlite.prepare('SELECT schema_version AS schemaVersion FROM recurring_occurrences').get()
    ).toEqual({ schemaVersion: 1 });
    db.sqlite
      .prepare('UPDATE recurring_occurrences SET record_json = ? WHERE id = ?')
      .run(
        JSON.stringify({ ...accepted, annotation: 'Descriptive occurrence annotation.' }),
        occurrence!.id
      );
    const retained = db.sqlite
      .prepare('SELECT record_json FROM recurring_occurrences WHERE id = ?')
      .get(occurrence!.id);
    expect(store.getOccurrence(occurrence!.id)).toEqual(accepted);
    expect(
      db.sqlite.prepare('SELECT count(*) AS n FROM scheduler_admission_entries').get()
    ).toEqual({ n: 1 });
    expect(await store.collectScanCandidates('2026-10-16T00:00:00.000Z')).toEqual([]);
    await store.commitAttempt(occurrence!.id, active.revision, { kind: 'ready', payload });
    expect(
      db.sqlite.prepare('SELECT count(*) AS n FROM scheduler_admission_entries').get()
    ).toEqual({ n: 1 });
    expect(
      db.sqlite
        .prepare('SELECT record_json FROM recurring_occurrences WHERE id = ?')
        .get(occurrence!.id)
    ).toEqual(retained);
  });
});

it.each(['recurring_schedules', 'recurring_occurrences', 'recurring_expired_ranges'] as const)(
  'refuses unknown %s versions before payload decode, scan or mutation',
  async (table) => {
    const { db, store, setTime } = await fixture();
    const userId = testEntityId('usr', 'user_creator');
    const schedule = await store.createAutomation(userId, definition);
    const active = await store.updateAutomation(userId, schedule.id, {
      expectedRevision: 1,
      status: 'active',
      scheduledAt: '2026-10-16T00:00:00.000Z',
    });
    if (table === 'recurring_occurrences')
      await store.collectScanCandidates('2026-10-16T00:00:00.000Z');
    if (table === 'recurring_expired_ranges') {
      setTime('2026-10-16T01:00:00.000Z');
      await store.collectScanCandidates('2026-10-16T01:00:00.000Z');
    }
    const row = db.sqlite.prepare(`SELECT id FROM ${table} LIMIT 1`).get() as { id: string };
    db.sqlite
      .prepare(`UPDATE ${table} SET schema_version = 2, record_json = '{' WHERE id = ?`)
      .run(row.id);
    db.sqlite.exec(`CREATE TRIGGER reject_unsupported_recurring_update BEFORE UPDATE ON ${table}
      BEGIN SELECT RAISE(FAIL, 'Unsupported recurring row reached an UPDATE'); END`);

    if (table === 'recurring_schedules') {
      expect(() => store.getAutomation(row.id)).toThrow('Unsupported retained record format.');
      await expect(
        store.updateAutomation(userId, row.id, {
          expectedRevision: active.revision,
          status: 'paused',
        })
      ).rejects.toThrow('Unsupported retained record format.');
      await expect(store.collectScanCandidates('2026-10-16T00:00:00.000Z')).rejects.toThrow(
        'Unsupported retained record format.'
      );
    } else if (table === 'recurring_occurrences') {
      expect(() => store.getOccurrence(row.id)).toThrow('Unsupported retained record format.');
      await expect(
        store.commitAttempt(row.id, active.revision, { kind: 'ready', payload })
      ).rejects.toThrow('Unsupported retained record format.');
      await expect(store.collectScanCandidates('2026-10-16T00:00:00.000Z')).rejects.toThrow(
        'Unsupported retained record format.'
      );
    } else {
      expect(() => store.listHistory(schedule.id, 128)).toThrow(
        'Unsupported retained record format.'
      );
    }
    expect(() => exportRecurringPortableHistory(db, schedule.workspaceId, null, [])).toThrow(
      'Unsupported retained record format.'
    );
    expect(
      db.sqlite
        .prepare(`SELECT schema_version AS schemaVersion, record_json FROM ${table} WHERE id = ?`)
        .get(row.id)
    ).toEqual({ schemaVersion: 2, record_json: '{' });
    expect(
      db.sqlite.prepare('SELECT count(*) AS n FROM scheduler_admission_entries').get()
    ).toEqual({
      n: 0,
    });
  }
);

it('limits committed outcomes to three and keeps admission-failed terminal at expiry', async () => {
  const { store, setTime } = await fixture();
  const schedule = await store.createAutomation(testEntityId('usr', 'user_creator'), definition);
  await store.updateAutomation(testEntityId('usr', 'user_creator'), schedule.id, {
    expectedRevision: 1,
    status: 'active',
    scheduledAt: '2026-10-16T00:00:00.000Z',
  });
  const [first] = await store.collectScanCandidates('2026-10-16T00:00:00.000Z');
  for (let attempt = 1; attempt <= 3; attempt++) {
    const result = await store.commitAttempt(first!.id, 2, {
      kind: 'failure',
      code: 'authority_denied',
    });
    expect(result?.attempts).toHaveLength(attempt);
    expect(result?.state).toBe(attempt === 3 ? 'admission-failed' : 'pending');
  }
  setTime('2026-10-16T00:10:00.000Z');
  await store.collectScanCandidates('2026-10-16T00:10:00.000Z');
  expect(store.getOccurrence(first!.id).state).toBe('admission-failed');
});

it('expires at the exact deadline and leaves a backward-clock candidate pending without an outcome', async () => {
  const { db, store, setTime } = await fixture();
  const schedule = await store.createAutomation(testEntityId('usr', 'user_creator'), definition);
  await store.updateAutomation(testEntityId('usr', 'user_creator'), schedule.id, {
    expectedRevision: 1,
    status: 'active',
    scheduledAt: '2026-10-16T00:00:00.000Z',
  });
  const [occurrence] = await store.collectScanCandidates('2026-10-16T00:00:00.000Z');
  setTime('2026-10-15T23:59:59.000Z');
  expect(
    (await store.commitAttempt(occurrence!.id, 2, { kind: 'ready', payload }))?.attempts
  ).toEqual([]);
  setTime('2026-10-16T00:10:00.000Z');
  expect(await store.commitAttempt(occurrence!.id, 2, { kind: 'ready', payload })).toMatchObject({
    state: 'expired',
    attempts: [],
    resolvedPayload: null,
  });
  expect(db.sqlite.prepare('SELECT count(*) AS n FROM scheduler_admission_entries').get()).toEqual({
    n: 0,
  });
});

it('rolls back the queue, attempt, frozen payload and acceptance together', async () => {
  const { db, store } = await fixture();
  const schedule = await store.createAutomation(testEntityId('usr', 'user_creator'), definition);
  await store.updateAutomation(testEntityId('usr', 'user_creator'), schedule.id, {
    expectedRevision: 1,
    status: 'active',
    scheduledAt: '2026-10-16T00:00:00.000Z',
  });
  const [occurrence] = await store.collectScanCandidates('2026-10-16T00:00:00.000Z');
  db.sqlite.exec(`CREATE TRIGGER reject_occurrence_acceptance BEFORE UPDATE ON recurring_occurrences
    WHEN NEW.state = 'admission-accepted' BEGIN SELECT RAISE(ABORT, 'injected rollback'); END;`);
  await expect(
    store.commitAttempt(occurrence!.id, 2, { kind: 'ready', payload })
  ).rejects.toMatchObject({
    name: 'ControlStoreWorkerError',
    code: 'constraint',
    commit: 'not-committed',
  });
  expect(store.getOccurrence(occurrence!.id)).toMatchObject({
    state: 'pending',
    attempts: [],
    resolvedPayload: null,
  });
  expect(db.sqlite.prepare('SELECT count(*) AS n FROM scheduler_admission_entries').get()).toEqual({
    n: 0,
  });
  db.sqlite.exec('DROP TRIGGER reject_occurrence_acceptance');
  expect(
    (await store.commitAttempt(occurrence!.id, 2, { kind: 'ready', payload }))?.attempts
  ).toHaveLength(1);
});

it('bounds each schedule to one queued occurrence while allowing a running predecessor', async () => {
  const { db, store, setTime } = await fixture();
  const schedule = await store.createAutomation(testEntityId('usr', 'user_creator'), definition);
  await store.updateAutomation(testEntityId('usr', 'user_creator'), schedule.id, {
    expectedRevision: 1,
    status: 'active',
    scheduledAt: '2026-10-16T00:00:00.000Z',
  });
  const [first] = await store.collectScanCandidates('2026-10-16T00:00:00.000Z');
  const accepted = (await store.commitAttempt(first!.id, 2, { kind: 'ready', payload }))!;
  setTime('2026-10-16T00:00:05.000Z');
  const [second] = await store.collectScanCandidates('2026-10-16T00:00:05.000Z');
  expect(await store.commitAttempt(second!.id, 2, { kind: 'ready', payload })).toMatchObject({
    state: 'pending',
    attempts: [{ code: 'queue_backlog_full' }],
    resolvedPayload: payload,
  });
  db.sqlite
    .prepare("UPDATE scheduler_admission_entries SET status = 'admitted' WHERE queue_entry_id = ?")
    .run(accepted.queueEntryId);
  expect((await store.commitAttempt(second!.id, 2, { kind: 'ready', payload }))?.state).toBe(
    'admission-accepted'
  );
  expect(store.getOccurrence(first!.id).attempts).toHaveLength(1);
});

it('freezes the complete first resolved payload on failure and fences substitution', async () => {
  const { db, store } = await fixture();
  const schedule = await store.createAutomation(testEntityId('usr', 'user_creator'), definition);
  await store.updateAutomation(testEntityId('usr', 'user_creator'), schedule.id, {
    expectedRevision: 1,
    status: 'active',
    scheduledAt: '2026-10-16T00:00:00.000Z',
  });
  const [occurrence] = await store.collectScanCandidates('2026-10-16T00:00:00.000Z');
  expect(
    (
      await store.commitAttempt(occurrence!.id, 2, {
        kind: 'failure',
        code: 'preparation_failed',
        payload,
      })
    )?.resolvedPayload
  ).toEqual(payload);
  const changed = { ...payload, modelId: 'replacement' };
  expect(
    await store.commitAttempt(occurrence!.id, 2, { kind: 'ready', payload: changed })
  ).toMatchObject({
    state: 'recovery_required',
    resolvedPayload: payload,
    attempts: [{ code: 'preparation_failed' }],
  });
  expect(db.sqlite.prepare('SELECT count(*) AS n FROM scheduler_admission_entries').get()).toEqual({
    n: 0,
  });
});

it.each(['queued', 'admitted', 'denied', 'cancelled', 'expired'])(
  'reconciles exact deterministic queue replay in %s without resubmission',
  async (status) => {
    const { db, store } = await fixture();
    const schedule = await store.createAutomation(testEntityId('usr', 'user_creator'), definition);
    await store.updateAutomation(testEntityId('usr', 'user_creator'), schedule.id, {
      expectedRevision: 1,
      status: 'active',
      scheduledAt: '2026-10-16T00:00:00.000Z',
    });
    const [occurrence] = await store.collectScanCandidates('2026-10-16T00:00:00.000Z');
    const accepted = (await store.commitAttempt(occurrence!.id, 2, { kind: 'ready', payload }))!;
    db.sqlite
      .prepare('UPDATE scheduler_admission_entries SET status = ? WHERE queue_entry_id = ?')
      .run(status, accepted.queueEntryId);
    const replay = { ...accepted, state: 'pending', terminalAt: null };
    db.sqlite
      .prepare('UPDATE recurring_occurrences SET state = ?, record_json = ? WHERE id = ?')
      .run('pending', JSON.stringify(replay), replay.id);
    expect(
      await store.commitAttempt(occurrence!.id, 2, { kind: 'failure', code: 'authority_denied' })
    ).toMatchObject({
      state: 'admission-accepted',
      queueEntryId: accepted.queueEntryId,
      turnId: accepted.turnId,
      attempts: accepted.attempts,
    });
    expect(
      db.sqlite.prepare('SELECT count(*) AS n FROM scheduler_admission_entries').get()
    ).toEqual({
      n: 1,
    });
  }
);

it('fences a conflicting deterministic queue row without overwriting it', async () => {
  const { db, store } = await fixture();
  const schedule = await store.createAutomation(testEntityId('usr', 'user_creator'), definition);
  await store.updateAutomation(testEntityId('usr', 'user_creator'), schedule.id, {
    expectedRevision: 1,
    status: 'active',
    scheduledAt: '2026-10-16T00:00:00.000Z',
  });
  const [occurrence] = await store.collectScanCandidates('2026-10-16T00:00:00.000Z');
  const accepted = (await store.commitAttempt(occurrence!.id, 2, { kind: 'ready', payload }))!;
  db.sqlite
    .prepare(
      "UPDATE scheduler_admission_entries SET input_hash = 'contradiction' WHERE queue_entry_id = ?"
    )
    .run(accepted.queueEntryId);
  db.sqlite
    .prepare("UPDATE recurring_occurrences SET state = 'pending', record_json = ? WHERE id = ?")
    .run(JSON.stringify({ ...accepted, state: 'pending', terminalAt: null }), accepted.id);
  expect((await store.commitAttempt(accepted.id, 2, { kind: 'ready', payload }))?.state).toBe(
    'recovery_required'
  );
  expect(db.sqlite.prepare('SELECT input_hash FROM scheduler_admission_entries').get()).toEqual({
    input_hash: 'contradiction',
  });
});

it('seals pause history with the old snapshot, cancels pending work, and rejects a stale scan', async () => {
  const { store, setTime } = await fixture();
  const schedule = await store.createAutomation(testEntityId('usr', 'user_creator'), definition);
  await store.updateAutomation(testEntityId('usr', 'user_creator'), schedule.id, {
    expectedRevision: 1,
    status: 'active',
    scheduledAt: '2026-10-16T00:00:00.000Z',
  });
  const [pending] = await store.collectScanCandidates('2026-10-16T00:00:00.000Z');
  setTime('2026-10-16T01:00:00.000Z');
  const paused = await store.updateAutomation(testEntityId('usr', 'user_other'), schedule.id, {
    expectedRevision: 2,
    status: 'paused',
  });
  expect(paused).toMatchObject({
    status: 'paused',
    nextScheduledAt: null,
    greatestAccountedScheduledAt: '2026-10-16T01:00:00.000Z',
  });
  expect(store.getOccurrence(pending!.id).state).toBe('cancelled');
  const history = store.listHistory(schedule.id, 128).items;
  const range = history.find((entry) => entry.kind === 'expired-range')!;
  expect(range.record).toMatchObject({
    definitionRevision: 2,
    firstScheduledAt: '2026-10-16T00:00:05.000Z',
    lastScheduledAt: '2026-10-16T00:50:00.000Z',
    count: 600,
    snapshot: { prompt: definition.prompt, threadId: definition.threadId },
  });
  expect(
    history.filter((entry) => entry.kind === 'occurrence' && entry.record.state === 'cancelled')
  ).toHaveLength(121);
  expect((await store.commitAttempt(pending!.id, 2, { kind: 'ready', payload }))?.state).toBe(
    'cancelled'
  );
  const edited = await store.updateAutomation(testEntityId('usr', 'user_other'), schedule.id, {
    expectedRevision: paused.revision,
    prompt: 'New input',
    intervalSeconds: 10,
  });
  await expect(
    store.updateAutomation(testEntityId('usr', 'user_other'), schedule.id, {
      expectedRevision: edited.revision,
      status: 'active',
      scheduledAt: '2026-10-16T01:00:00.000Z',
    })
  ).rejects.toThrow('new current-or-future');
  const resumed = await store.updateAutomation(testEntityId('usr', 'user_other'), schedule.id, {
    expectedRevision: edited.revision,
    status: 'active',
    scheduledAt: '2026-10-16T01:00:10.000Z',
  });
  expect(resumed.responsibleUserId).toBe(testEntityId('usr', 'user_creator'));
});

it('writes v1 lossless ranges and serves huge-outage live work without unbounded replay', async () => {
  const { db, store, setTime } = await fixture();
  const schedule = await store.createAutomation(testEntityId('usr', 'user_creator'), definition);
  await store.updateAutomation(testEntityId('usr', 'user_creator'), schedule.id, {
    expectedRevision: 1,
    status: 'active',
    scheduledAt: '2026-10-16T00:00:00.000Z',
  });
  setTime('2036-10-16T00:00:00.000Z');
  const candidates = await store.collectScanCandidates('2036-10-16T00:00:00.000Z');
  expect(candidates).toHaveLength(120);
  expect(candidates[0]!.scheduledAt).toBe('2036-10-15T23:50:05.000Z');
  const history = store.listHistory(schedule.id, 128);
  expect(history.items).toHaveLength(121);
  const range = history.items.find((entry) => entry.kind === 'expired-range')!.record;
  expect(range).toMatchObject({
    firstScheduledAt: '2026-10-16T00:00:00.000Z',
    lastScheduledAt: '2036-10-15T23:50:00.000Z',
    count: 63_123_721,
  });
  expect(
    db.sqlite.prepare('SELECT schema_version AS schemaVersion FROM recurring_expired_ranges').get()
  ).toEqual({ schemaVersion: 1 });
  db.sqlite
    .prepare('UPDATE recurring_expired_ranges SET record_json = ? WHERE id = ?')
    .run(JSON.stringify({ ...range, annotation: 'Descriptive range annotation.' }), range.id);
  const retained = db.sqlite
    .prepare('SELECT record_json FROM recurring_expired_ranges WHERE id = ?')
    .get(range.id);
  expect(
    store.listHistory(schedule.id, 128).items.find((entry) => entry.kind === 'expired-range')
      ?.record
  ).toEqual(range);
  expect(
    db.sqlite.prepare('SELECT record_json FROM recurring_expired_ranges WHERE id = ?').get(range.id)
  ).toEqual(retained);
  expect(store.getAutomation(schedule.id).nextScheduledAt).toBe('2036-10-16T00:00:05.000Z');
});

it('retains accepted admissions on delete and cannot resume the identity tombstone', async () => {
  const { store } = await fixture();
  const schedule = await store.createAutomation(testEntityId('usr', 'user_creator'), definition);
  await store.updateAutomation(testEntityId('usr', 'user_creator'), schedule.id, {
    expectedRevision: 1,
    status: 'active',
    scheduledAt: '2026-10-16T00:00:00.000Z',
  });
  const [occurrence] = await store.collectScanCandidates('2026-10-16T00:00:00.000Z');
  const accepted = await store.commitAttempt(occurrence!.id, 2, { kind: 'ready', payload });
  await store.deleteAutomation(testEntityId('usr', 'user_other'), schedule.id);
  expect(store.getAutomation(schedule.id)).toMatchObject({
    status: 'deleted',
    responsibleUserId: testEntityId('usr', 'user_creator'),
  });
  expect(store.getOccurrence(occurrence!.id)).toEqual(accepted);
  expect(store.listAuthorizedAutomations([definition.workspaceId])).toEqual([
    store.getAutomation(schedule.id),
  ]);
  expect(await store.collectScanCandidates('2026-10-16T00:00:00.000Z')).toEqual([]);
  await expect(
    store.updateAutomation(testEntityId('usr', 'user_creator'), schedule.id, {
      expectedRevision: 3,
      status: 'active',
      scheduledAt: '2026-10-16T00:01:00.000Z',
    })
  ).rejects.toThrow('lifecycle conflicts');
});

it('commits every definition and terminal transition with its Workspace AuditEvent and rolls back audit failure', async () => {
  const { db, store } = await fixture();
  const schedule = await store.createAutomation(testEntityId('usr', 'user_creator'), definition);
  expect(
    db.sqlite.prepare('SELECT action, actor_json, workspace_id FROM audit_events').get()
  ).toMatchObject({
    action: 'recurring.schedule.create',
    actor_json: JSON.stringify({ kind: 'user', id: testEntityId('usr', 'user_creator') }),
    workspace_id: definition.workspaceId,
  });
  await store.updateAutomation(testEntityId('usr', 'user_creator'), schedule.id, {
    expectedRevision: 1,
    status: 'active',
    scheduledAt: '2026-10-16T00:00:00.000Z',
  });
  const [occurrence] = await store.collectScanCandidates('2026-10-16T00:00:00.000Z');
  db.sqlite.exec(`CREATE TRIGGER reject_recurrence_audit BEFORE INSERT ON audit_events
    WHEN NEW.action LIKE 'recurring.occurrence.%' BEGIN SELECT RAISE(ABORT, 'audit rejected'); END;`);
  await expect(
    store.commitAttempt(occurrence!.id, 2, { kind: 'ready', payload })
  ).rejects.toMatchObject({
    name: 'ControlStoreWorkerError',
    code: 'constraint',
    commit: 'not-committed',
  });
  expect(store.getOccurrence(occurrence!.id)).toMatchObject({ state: 'pending', attempts: [] });
  expect(db.sqlite.prepare('SELECT count(*) AS n FROM scheduler_admission_entries').get()).toEqual({
    n: 0,
  });
  db.sqlite.exec('DROP TRIGGER reject_recurrence_audit');
  await store.commitAttempt(occurrence!.id, 2, { kind: 'ready', payload });
  expect(
    db.sqlite
      .prepare(
        `SELECT action, actor_json, turn_id FROM audit_events WHERE action = 'recurring.occurrence.terminal'`
      )
      .get()
  ).toEqual({
    action: 'recurring.occurrence.terminal',
    actor_json: JSON.stringify(schedule.actor),
    turn_id: null,
  });
});

it('does not advance the definition cursor when materialization rolls back', async () => {
  const { db, store } = await fixture();
  const schedule = await store.createAutomation(testEntityId('usr', 'user_creator'), definition);
  const active = await store.updateAutomation(testEntityId('usr', 'user_creator'), schedule.id, {
    expectedRevision: 1,
    status: 'active',
    scheduledAt: '2026-10-16T00:00:00.000Z',
  });
  db.sqlite.exec(`CREATE TRIGGER reject_materialization BEFORE INSERT ON recurring_occurrences
    BEGIN SELECT RAISE(ABORT, 'materialization rejected'); END;`);
  await expect(store.collectScanCandidates('2026-10-16T00:00:00.000Z')).rejects.toMatchObject({
    name: 'ControlStoreWorkerError',
    code: 'constraint',
    commit: 'not-committed',
    message: 'Control database writer operation failed.',
  });
  expect(store.getAutomation(schedule.id)).toEqual(active);
});

it('uses the shared Workspace fence for definition changes and admission', async () => {
  const { store, db } = await fixture();
  const schedule = await store.createAutomation(testEntityId('usr', 'user_creator'), definition);
  await store.updateAutomation(testEntityId('usr', 'user_creator'), schedule.id, {
    expectedRevision: 1,
    status: 'active',
    scheduledAt: '2026-10-16T00:00:00.000Z',
  });
  const [occurrence] = await store.collectScanCandidates('2026-10-16T00:00:00.000Z');
  await getControlStoreWorkerClient().closeWorkspaceMutations(db.dataRoot, definition.workspaceId);
  await expect(store.commitAttempt(occurrence!.id, 2, { kind: 'ready', payload })).rejects.toThrow(
    'fenced'
  );
  await expect(
    store.updateAutomation(testEntityId('usr', 'user_creator'), schedule.id, {
      expectedRevision: 2,
      status: 'paused',
    })
  ).rejects.toThrow('fenced');
  await expect(
    store.deleteAutomation(testEntityId('usr', 'user_creator'), schedule.id)
  ).rejects.toThrow('fenced');
  expect(store.getOccurrence(occurrence!.id)).toMatchObject({ state: 'pending', attempts: [] });
});

it('reopens pending work with its attempt count, immutable payload, and original deadline', async () => {
  const { db, root, store, clock } = await fixture();
  const schedule = await store.createAutomation(testEntityId('usr', 'user_creator'), definition);
  await store.updateAutomation(testEntityId('usr', 'user_creator'), schedule.id, {
    expectedRevision: 1,
    status: 'active',
    scheduledAt: '2026-10-16T00:00:00.000Z',
  });
  const [occurrence] = await store.collectScanCandidates('2026-10-16T00:00:00.000Z');
  await store.commitAttempt(occurrence!.id, 2, {
    kind: 'failure',
    code: 'preparation_failed',
    payload,
  });
  db.sqlite.close();
  const reopened = openCoreDb(root);
  fixtures.push({ root, db: reopened });
  const restarted = new AutomationStore(reopened, clock);
  const [pending] = await restarted.collectScanCandidates('2026-10-16T00:00:00.000Z');
  expect(pending).toMatchObject({
    id: occurrence!.id,
    attempts: [{ number: 1, code: 'preparation_failed' }],
    resolvedPayload: payload,
    deadline: '2026-10-16T00:10:00.000Z',
  });
  expect(
    (await restarted.commitAttempt(pending!.id, 2, { kind: 'ready', payload }))?.attempts
  ).toHaveLength(2);
});

it('orders same-deadline schedules by code units without locale collation', async () => {
  const { store } = await fixture();
  const userId = testEntityId('usr', 'user_creator');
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

it('caps live selection at 128 globally in nominal deadline order', async () => {
  const { store, setTime } = await fixture();
  // Each fixture definition uses the actual native publisher; Main holds no SQL transaction across its acknowledgement.
  const schedules = [];
  for (let index = 0; index < 140; index++) {
    const schedule = await store.createAutomation(testEntityId('usr', 'user_creator'), {
      ...definition,
      intervalSeconds: 3600,
    });
    await store.updateAutomation(testEntityId('usr', 'user_creator'), schedule.id, {
      expectedRevision: 1,
      status: 'active',
      scheduledAt: new Date(Date.parse('2026-10-16T00:00:00.000Z') + index * 1000).toISOString(),
    });
    schedules.push(schedule);
  }
  setTime('2026-10-16T00:02:20.000Z');
  const candidates = await store.collectScanCandidates('2026-10-16T00:02:20.000Z');
  expect(candidates).toHaveLength(128);
  expect(candidates.map((occurrence) => occurrence.scheduleId)).toEqual(
    schedules.slice(0, 128).map((schedule) => schedule.id)
  );
  expect(store.getAutomation(schedules[128]!.id).nextScheduledAt).toBe('2026-10-16T00:02:08.000Z');
});

it('verifies the retained queue input reference against its stored hash before publishing acceptance', async () => {
  const { db, store } = await fixture();
  const schedule = await store.createAutomation(testEntityId('usr', 'user_creator'), definition);
  await store.updateAutomation(testEntityId('usr', 'user_creator'), schedule.id, {
    expectedRevision: 1,
    status: 'active',
    scheduledAt: '2026-10-16T00:00:00.000Z',
  });
  const [occurrence] = await store.collectScanCandidates('2026-10-16T00:00:00.000Z');
  const accepted = (await store.commitAttempt(occurrence!.id, 2, { kind: 'ready', payload }))!;
  expect(findAcceptedRecurringOccurrenceForQueue(db, accepted.queueEntryId!)).toEqual(accepted);
  db.sqlite
    .prepare('UPDATE scheduler_admission_entries SET input_digest = ? WHERE queue_entry_id = ?')
    .run('0'.repeat(64), accepted.queueEntryId);
  expect(() => findAcceptedRecurringOccurrenceForQueue(db, accepted.queueEntryId!)).toThrow(
    'contradicts'
  );
  db.sqlite
    .prepare("UPDATE recurring_occurrences SET state = 'pending', record_json = ? WHERE id = ?")
    .run(JSON.stringify({ ...accepted, state: 'pending', terminalAt: null }), accepted.id);
  expect((await store.commitAttempt(accepted.id, 2, { kind: 'ready', payload }))?.state).toBe(
    'recovery_required'
  );
});

const monthlyDefinition = {
  workspaceId: DEMO_WORKSPACE_ID,
  threadId: DEMO_THREAD_ID,
  name: 'Monthly',
  prompt: 'Inspect status',
  monthlyUtc: { zone: 'UTC' as const, dayOfMonth: 28, hour: 9, minute: 0, second: 0 },
};

describe('monthly UTC recurrence lifecycle', () => {
  it('materializes the monthly nominal instant and advances its exact cursor', async () => {
    const { db, store, clock, setTime } = await fixture();
    setTime('2027-01-28T09:00:00.000Z');
    const paused = await store.createAutomation(
      testEntityId('usr', 'user_creator'),
      monthlyDefinition
    );
    expect(paused.status).toBe('paused');
    expect(await store.collectScanCandidates(clock())).toEqual([]);
    const active = await store.updateAutomation(testEntityId('usr', 'user_creator'), paused.id, {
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
    expect(store.getAutomation(paused.id)).toMatchObject({
      nextScheduledAt: '2027-02-28T09:00:00.000Z',
      greatestAccountedScheduledAt: clock(),
    });
    const secondStore = new AutomationStore(db, clock);
    expect((await secondStore.collectScanCandidates(clock())).map((record) => record.id)).toEqual(
      candidates.map((record) => record.id)
    );
  });
});

it('rejects off-rule monthly resume without mutation and replaces complete paused timing', async () => {
  const { store, setTime } = await fixture();
  setTime('2027-01-01T00:00:00.000Z');
  const original = await store.createAutomation(
    testEntityId('usr', 'user_creator'),
    monthlyDefinition
  );
  for (const scheduledAt of [
    '2027-01-29T09:00:00.000Z',
    '2027-01-28T09:01:00.000Z',
    '2027-01-28T09:00:00.001Z',
    '2027-01-28T09:00:00.0001Z',
  ]) {
    await expect(
      store.updateAutomation(testEntityId('usr', 'user_creator'), original.id, {
        expectedRevision: 1,
        status: 'active',
        scheduledAt,
      })
    ).rejects.toThrow(AutomationMutationError);
    expect(store.getAutomation(original.id)).toEqual(original);
  }
  const fixed = await store.updateAutomation(testEntityId('usr', 'user_creator'), original.id, {
    expectedRevision: 1,
    intervalSeconds: 7,
  });
  expect(fixed.intervalSeconds).toBe(7);
  expect(fixed).not.toHaveProperty('monthlyUtc');
  const monthly = await store.updateAutomation(testEntityId('usr', 'user_creator'), original.id, {
    expectedRevision: 2,
    monthlyUtc: monthlyDefinition.monthlyUtc,
  });
  expect(monthly.monthlyUtc).toEqual(monthlyDefinition.monthlyUtc);
  expect(monthly).not.toHaveProperty('intervalSeconds');
});

it('seals a monthly outage with an exact immutable range and cancels the live instant before editing', async () => {
  const { store, setTime } = await fixture();
  setTime('2020-01-28T09:00:00.000Z');
  const created = await store.createAutomation(
    testEntityId('usr', 'user_creator'),
    monthlyDefinition
  );
  await store.updateAutomation(testEntityId('usr', 'user_creator'), created.id, {
    expectedRevision: 1,
    status: 'active',
    scheduledAt: '2020-01-28T09:00:00.000Z',
  });
  setTime('2027-01-28T09:00:00.000Z');
  const paused = await store.updateAutomation(testEntityId('usr', 'user_creator'), created.id, {
    expectedRevision: 2,
    status: 'paused',
  });
  expect(paused).toMatchObject({
    nextScheduledAt: null,
    greatestAccountedScheduledAt: '2027-01-28T09:00:00.000Z',
  });
  const history = store.listHistory(created.id).items;
  expect(history).toHaveLength(2);
  expect(history[0]).toMatchObject({
    kind: 'occurrence',
    record: {
      state: 'cancelled',
      scheduledAt: '2027-01-28T09:00:00.000Z',
      snapshot: { monthlyUtc: monthlyDefinition.monthlyUtc },
      definitionRevision: 2,
    },
  });
  expect(history[1]).toMatchObject({
    kind: 'expired-range',
    record: {
      count: 84,
      firstScheduledAt: '2020-01-28T09:00:00.000Z',
      lastScheduledAt: '2026-12-28T09:00:00.000Z',
      monthlyUtc: monthlyDefinition.monthlyUtc,
      definitionRevision: 2,
    },
  });
  await store.updateAutomation(testEntityId('usr', 'user_creator'), created.id, {
    expectedRevision: 3,
    monthlyUtc: { ...monthlyDefinition.monthlyUtc, dayOfMonth: 27 },
    prompt: 'New request',
  });
  expect(store.listHistory(created.id).items).toEqual(history);
  await expect(
    store.updateAutomation(testEntityId('usr', 'user_creator'), created.id, {
      expectedRevision: 4,
      status: 'active',
      scheduledAt: '2027-01-27T09:00:00.000Z',
    })
  ).rejects.toThrow(AutomationMutationError);
  await store.deleteAutomation(testEntityId('usr', 'user_creator'), created.id);
  expect(store.getAutomation(created.id).status).toBe('deleted');
  expect(store.listHistory(created.id).items).toEqual(history);
});

it('orders actual fixed and monthly live frontiers before the shared 128 schedule limit', async () => {
  const { store, setTime } = await fixture();
  setTime('2020-01-28T09:00:00.000Z');
  // Publish through the actual native owner without holding Main SQL across its acknowledgements.
  const fixed = await (async () => {
    for (let index = 0; index < 129; index++) {
      const created = await store.createAutomation(
        testEntityId('usr', 'user_creator'),
        monthlyDefinition
      );
      await store.updateAutomation(testEntityId('usr', 'user_creator'), created.id, {
        expectedRevision: 1,
        status: 'active',
        scheduledAt: '2020-01-28T09:00:00.000Z',
      });
    }
    const created = await store.createAutomation(testEntityId('usr', 'user_creator'), {
      ...definition,
      intervalSeconds: 3600,
    });
    await store.updateAutomation(testEntityId('usr', 'user_creator'), created.id, {
      expectedRevision: 1,
      status: 'active',
      scheduledAt: '2027-01-28T08:59:59.000Z',
    });
    return created;
  })();
  setTime('2027-01-28T09:00:00.000Z');
  const selected = await store.collectScanCandidates('2027-01-28T09:00:00.000Z');
  expect(selected).toHaveLength(128);
  expect(selected[0]).toMatchObject({
    scheduleId: fixed.id,
    scheduledAt: '2027-01-28T08:59:59.000Z',
  });
  expect(
    selected.slice(1).every((record) => record.scheduledAt === '2027-01-28T09:00:00.000Z')
  ).toBe(true);
  expect(await store.collectScanCandidates('2027-01-28T09:00:00.000Z')).toHaveLength(128);
});

it('admits Jan 28, Feb 28 and Mar 28 once through the native scanner across a Core restart', async () => {
  const state = await fixture();
  let db = state.db;
  ensureLocalUser(db);
  let files = createTestStore({ dataRoot: state.root });
  const workspace = await files.createWorkspace('Monthly proof');
  const thread = await files.createThread(workspace.id, 'Existing target');
  recordWorkspaceOwnerMembership({
    coreDb: db,
    workspaceId: workspace.id,
    ownerUserId: ensureLocalUser(db),
  });
  state.setTime('2027-01-28T09:00:00.000Z');
  let schedules = state.store;
  const created = await schedules.createAutomation(ensureLocalUser(db), {
    ...monthlyDefinition,
    workspaceId: workspace.id,
    threadId: thread.id,
  });
  const errors = vi.fn();
  const prepare = vi.fn(async () => ({ kind: 'ready' as const, payload }));
  const start = () =>
    startRecurringScheduleService({
      schedules,
      store: files,
      prepare,
      now: state.clock,
      onError: errors,
      setInterval: () => 'timer',
      clearInterval: () => undefined,
    });
  let service = start();
  try {
    await service.runOnce();
    expect(prepare).not.toHaveBeenCalled();
    await schedules.updateAutomation(ensureLocalUser(db), created.id, {
      expectedRevision: 1,
      status: 'active',
      scheduledAt: state.clock(),
    });
    await service.runOnce();
    const january = schedules.listHistory(created.id).items[0]!;
    expect(january.kind).toBe('occurrence');
    if (january.kind !== 'occurrence') throw new Error('Expected individual January occurrence.');
    expect(january.record).toMatchObject({
      state: 'admission-accepted',
      scheduledAt: state.clock(),
      attempts: [{ number: 1, code: 'accepted' }],
      snapshot: {
        monthlyUtc: monthlyDefinition.monthlyUtc,
        actor: created.actor,
        threadId: thread.id,
      },
    });
    expect(files.getTurnById(january.record.turnId!)).toMatchObject({
      status: 'pending',
      threadId: thread.id,
    });
    const januaryEntry = requireSchedulerAdmissionEntry(db, january.record.queueEntryId!);
    expect(januaryEntry).toMatchObject({
      triggerActor: created.actor,
      threadId: thread.id,
      ...payload,
    });
    expect(readScheduledAdmissionText(db, januaryEntry)).toBe(monthlyDefinition.prompt);
    cancelSchedulerAdmissionEntry(db, {
      queueEntryId: january.record.queueEntryId!,
      workspaceId: workspace.id,
    });
    // Settle the cancelled, undispatched Turn before the next monthly admission.
    await files.completeTurn(january.record.turnId!, {
      status: 'cancelled',
      completedAt: state.clock(),
    });
    state.setTime('2027-02-28T08:59:59.999Z');
    await service.runOnce();
    expect(prepare).toHaveBeenCalledTimes(1);
    service.stop();
    await service.runOnce();
    await shutdownControlStoreWorkerClient();
    db.sqlite.close();
    db = openCoreDb(state.root);
    fixtures.push({ root: state.root, db });
    files = createTestStore({ dataRoot: state.root });
    schedules = new AutomationStore(db, state.clock);
    state.setTime('2027-02-28T09:00:00.000Z');
    service = start();
    await service.runOnce();
    const february = schedules.listHistory(created.id).items[0]!;
    if (february.kind !== 'occurrence') throw new Error('Expected individual February occurrence.');
    expect(february.record).toMatchObject({
      state: 'admission-accepted',
      scheduledAt: state.clock(),
      definitionRevision: 2,
      snapshot: { monthlyUtc: monthlyDefinition.monthlyUtc },
    });
    cancelSchedulerAdmissionEntry(db, {
      queueEntryId: february.record.queueEntryId!,
      workspaceId: workspace.id,
    });
    await files.completeTurn(february.record.turnId!, {
      status: 'cancelled',
      completedAt: state.clock(),
    });
    state.setTime('2027-03-28T09:00:00.000Z');
    await service.runOnce();
    await service.runOnce();
    expect(errors).not.toHaveBeenCalled();
    expect(prepare).toHaveBeenCalledTimes(3);
    const history = schedules.listHistory(created.id).items;
    expect(history).toHaveLength(3);
    expect(history.map(({ record }) => record)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          scheduledAt: '2027-01-28T09:00:00.000Z',
          state: 'admission-accepted',
        }),
        expect.objectContaining({
          scheduledAt: '2027-02-28T09:00:00.000Z',
          state: 'admission-accepted',
        }),
        expect.objectContaining({
          scheduledAt: '2027-03-28T09:00:00.000Z',
          state: 'admission-accepted',
        }),
      ])
    );
    expect(
      db.sqlite.prepare('SELECT count(*) AS n FROM scheduler_admission_entries').get()
    ).toEqual({ n: 3 });
    expect(new Set(history.map(({ record }) => record.id)).size).toBe(3);
    expect(schedules.getAutomation(created.id).nextScheduledAt).toBe('2027-04-28T09:00:00.000Z');
    for (const item of history) {
      if (item.kind !== 'occurrence') throw new Error('Expected accepted monthly occurrence.');
      expect(item.record.snapshot).toMatchObject({
        actor: created.actor,
        prompt: monthlyDefinition.prompt,
        monthlyUtc: monthlyDefinition.monthlyUtc,
      });
      expect(files.getTurnById(item.record.turnId!)).toMatchObject({
        status: item.record.scheduledAt === '2027-03-28T09:00:00.000Z' ? 'pending' : 'cancelled',
        threadId: thread.id,
      });
    }
    expect(
      db.sqlite.prepare('SELECT status FROM scheduler_admission_entries ORDER BY enqueued_at').all()
    ).toEqual([{ status: 'cancelled' }, { status: 'cancelled' }, { status: 'queued' }]);
    service.stop();
    await service.runOnce();
    await shutdownControlStoreWorkerClient();
    db.sqlite.close();
    db = openCoreDb(state.root);
    fixtures.push({ root: state.root, db });
    files = createTestStore({ dataRoot: state.root });
    schedules = new AutomationStore(db, state.clock);
    service = start();
    await service.runOnce();
    expect(schedules.listHistory(created.id).items).toEqual(history);
    expect(
      db.sqlite.prepare('SELECT count(*) AS n FROM scheduler_admission_entries').get()
    ).toEqual({ n: 3 });
    expect(prepare).toHaveBeenCalledTimes(3);
    expect(errors).not.toHaveBeenCalled();
  } finally {
    service.stop();
    await service.runOnce();
  }
});

it('rolls back monthly range, cursor and Audit together before retrying the same exact prefix', async () => {
  const { db, store, setTime } = await fixture();
  setTime('2020-01-28T09:00:00.000Z');
  const created = await store.createAutomation(
    testEntityId('usr', 'user_creator'),
    monthlyDefinition
  );
  const active = await store.updateAutomation(testEntityId('usr', 'user_creator'), created.id, {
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
  expect(store.getAutomation(created.id)).toEqual(active);
  expect(store.listHistory(created.id).items).toEqual([]);
  db.sqlite.exec('DROP TRIGGER reject_monthly_range_audit');
  expect(await store.collectScanCandidates('2027-01-28T09:00:00.000Z')).toHaveLength(1);
  expect(store.listHistory(created.id).items).toHaveLength(2);
  const row = store.listHistory(created.id).items.find((item) => item.kind === 'expired-range');
  expect(row).toMatchObject({ record: { count: 84, lastScheduledAt: '2026-12-28T09:00:00.000Z' } });
});

it('fails the SQL frontier closed on contradictory retained core timing', async () => {
  const { db, store, setTime } = await fixture();
  setTime('2027-01-28T09:00:00.000Z');
  const created = await store.createAutomation(
    testEntityId('usr', 'user_creator'),
    monthlyDefinition
  );
  const active = await store.updateAutomation(testEntityId('usr', 'user_creator'), created.id, {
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

it('selects a live monthly instant ahead of more than 128 expired-only fixed prefixes', async () => {
  const { db, store, setTime } = await fixture();
  setTime('2020-01-28T09:00:00.000Z');
  await (async () => {
    for (let index = 0; index < 129; index++) {
      const old = await store.createAutomation(testEntityId('usr', 'user_creator'), {
        ...definition,
        intervalSeconds: 86400,
      });
      await store.updateAutomation(testEntityId('usr', 'user_creator'), old.id, {
        expectedRevision: 1,
        status: 'active',
        scheduledAt: '2020-01-28T09:01:00.000Z',
      });
    }
  })();
  const monthly = await store.createAutomation(
    testEntityId('usr', 'user_creator'),
    monthlyDefinition
  );
  await store.updateAutomation(testEntityId('usr', 'user_creator'), monthly.id, {
    expectedRevision: 1,
    status: 'active',
    scheduledAt: '2027-01-28T09:00:00.000Z',
  });
  setTime('2027-01-28T09:00:00.000Z');
  const selected = await store.collectScanCandidates('2027-01-28T09:00:00.000Z');
  expect(selected).toHaveLength(1);
  expect(selected[0]).toMatchObject({
    scheduleId: monthly.id,
    scheduledAt: '2027-01-28T09:00:00.000Z',
  });
  expect(db.sqlite.prepare('SELECT count(*) AS n FROM recurring_expired_ranges').get()).toEqual({
    n: 128,
  });
});

it('preserves one series waiting slot during explicit retry, including after restart', async () => {
  const { root, db, clock, store, setTime } = await fixture();
  const created = await store.createAutomation(testEntityId('usr', 'user_creator'), definition);
  const active = await store.updateAutomation(testEntityId('usr', 'user_creator'), created.id, {
    expectedRevision: 1,
    status: 'active',
    scheduledAt: clock(),
  });
  const first = (await store.commitAttempt(
    (
      await store.collectScanCandidates(clock())
    )[0]!.id,
    active.revision,
    {
      kind: 'ready',
      payload,
    }
  ))!;
  denySchedulerAdmissionEntry(db, {
    queueEntryId: first.queueEntryId!,
    denialReason: 'authority-denied',
  });
  setTime('2026-10-16T00:00:05.000Z');
  const later = (await store.commitAttempt(
    (
      await store.collectScanCandidates(clock())
    )[0]!.id,
    active.revision,
    {
      kind: 'ready',
      payload,
    }
  ))!;
  const other = await store.createAutomation(testEntityId('usr', 'user_creator'), {
    ...definition,
    name: 'Independent series',
  });
  const otherActive = await store.updateAutomation(testEntityId('usr', 'user_creator'), other.id, {
    expectedRevision: 1,
    status: 'active',
    scheduledAt: clock(),
  });
  const otherDue = (await store.collectScanCandidates(clock())).find(
    (occurrence) => occurrence.scheduleId === other.id
  )!;
  const otherAccepted = (await store.commitAttempt(otherDue.id, otherActive.revision, {
    kind: 'ready',
    payload,
  }))!;
  expect(() =>
    retryDeniedSchedulerAdmissionEntry(db, {
      workspaceId: created.workspaceId,
      queueEntryId: first.queueEntryId!,
    })
  ).toThrow('already has a queued occurrence');
  expect(requireSchedulerAdmissionEntry(db, first.queueEntryId!).status).toBe('denied');
  expect(store.getOccurrence(first.id)).toEqual(first);
  expect(store.getOccurrence(later.id)).toEqual(later);
  db.sqlite.close();
  const reopened = openCoreDb(root);
  fixtures.push({ root, db: reopened });
  const restored = new AutomationStore(reopened, clock);
  expect(() =>
    retryDeniedSchedulerAdmissionEntry(reopened, {
      workspaceId: created.workspaceId,
      queueEntryId: first.queueEntryId!,
    })
  ).toThrow('already has a queued occurrence');
  cancelSchedulerAdmissionEntry(reopened, {
    workspaceId: created.workspaceId,
    queueEntryId: later.queueEntryId!,
  });
  const retried = retryDeniedSchedulerAdmissionEntry(reopened, {
    workspaceId: created.workspaceId,
    queueEntryId: first.queueEntryId!,
  });
  expect(retried).toMatchObject({
    queueEntryId: first.queueEntryId,
    turnId: first.turnId,
    status: 'queued',
  });
  expect(requireSchedulerAdmissionEntry(reopened, otherAccepted.queueEntryId!).status).toBe(
    'queued'
  );
  expect(requireSchedulerAdmissionEntry(reopened, later.queueEntryId!).status).toBe('cancelled');
  expect(restored.getOccurrence(first.id)).toEqual(first);
  expect(restored.getOccurrence(later.id)).toEqual(later);
  expect(restored.getOccurrence(otherAccepted.id)).toEqual(otherAccepted);
  expect(
    reopened.sqlite
      .prepare(`SELECT count(*) AS count FROM recurring_occurrences occurrence
    JOIN scheduler_admission_entries entry ON entry.queue_entry_id = occurrence.queue_entry_id
    WHERE occurrence.schedule_id = ? AND occurrence.state = 'admission-accepted' AND entry.status = 'queued'`)
      .get(created.id)
  ).toEqual({ count: 1 });
});
