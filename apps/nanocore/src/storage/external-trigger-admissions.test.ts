import { expect, it } from 'vitest';
import { AutomationStore } from '../lib/automation-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { createScheduleFixture, queueTestOccurrence } from '../test-support/scheduling.js';
import { shutdownControlStoreWorkerClient } from './control-store-worker-client.js';
import { findOccurrence } from './recurring-records.js';

async function poll() {
  const f = await createScheduleFixture();
  const active = await f.enable();
  const [slot] = await f.schedules.collectScanCandidates(f.now());
  const entry = await queueTestOccurrence(f.schedules, f.store, slot!);
  const event = {
    scheduleId: active.id,
    sourceTurnId: entry.turnId,
    queueEntryId: entry.queueEntryId,
    threadId: testEntityId('th', 'case'),
    eventKey: 'mail:1',
    prompt: 'Handle only this event.',
  };
  return { ...f, entry, event };
}

it('keeps the original event, input and reserved target across concurrent delivery and reopen', async () => {
  const f = await poll();
  const [first, second] = await Promise.all([
    f.schedules.event(f.workspaceId, f.event),
    f.schedules.event(f.workspaceId, f.event),
  ]);
  expect(second).toEqual(first);
  expect(first.source).toMatchObject({
    kind: 'event',
    sourceTurnId: f.entry.turnId,
    eventKey: f.event.eventKey,
  });
  expect(first.snapshot).toMatchObject({ threadId: f.event.threadId, prompt: f.event.prompt });
  expect(first.outcome).toBeNull();
  expect(first.queueEntryId).not.toBe(f.entry.queueEntryId);
  await shutdownControlStoreWorkerClient();
  const reopened = new AutomationStore(f.coreDb, f.now);
  const different = { ...f.event, threadId: testEntityId('th', 'another'), prompt: 'Replacement' };
  expect(await reopened.event(f.workspaceId, different)).toEqual(first);
  const another = await reopened.event(f.workspaceId, { ...different, eventKey: 'mail:2' });
  expect(another.id).not.toBe(first.id);
  expect(another.turnId).not.toBe(first.turnId);
  expect(another.requestId).not.toBe(first.requestId);
  expect(
    findOccurrence(f.db, { scheduleId: f.event.scheduleId, eventKey: f.event.eventKey })
  ).toEqual(first);
  expect(
    f.db.sqlite
      .prepare("SELECT count(*) FROM recurring_occurrences WHERE kind='event'")
      .pluck()
      .get()
  ).toBe(2);
});

it('rolls back event key and staged input on a late Workspace Audit refusal before Core publication', async () => {
  const f = await poll();
  const inputs = () =>
    f.db.sqlite.prepare('SELECT turn_id FROM workspace_work_inputs ORDER BY turn_id').all();
  const original = inputs();
  f.db.sqlite.exec(
    "CREATE TRIGGER stop_event BEFORE INSERT ON audit_events WHEN NEW.action='recurring.occurrence.record' BEGIN SELECT RAISE(ABORT,'stop'); END"
  );
  await expect(f.schedules.event(f.workspaceId, f.event)).rejects.toMatchObject({
    commit: 'not-committed',
  });
  expect(inputs()).toEqual(original);
  expect(
    findOccurrence(f.db, { scheduleId: f.event.scheduleId, eventKey: f.event.eventKey })
  ).toBeNull();
  expect(
    f.coreDb.sqlite.prepare('SELECT queue_entry_id FROM scheduler_admission_entries').pluck().all()
  ).toEqual([f.entry.queueEntryId]);
});

it('refuses missing, mismatched or stale poll authority without retaining the event', async () => {
  const f = await poll();
  const sibling = await f.store.createWorkspace('Separate');
  await expect(f.schedules.event(sibling.id, f.event)).rejects.toThrow();
  for (const patch of [
    { queueEntryId: 'absent' },
    { sourceTurnId: testEntityId('tu', 'wrong') },
    { scheduleId: testEntityId('auto', 'wrong') },
    { eventKey: '' },
    { prompt: '' },
  ]) {
    await expect(f.schedules.event(f.workspaceId, { ...f.event, ...patch })).rejects.toThrow();
  }
  await f.schedules.updateAutomation(f.userId, f.event.scheduleId, {
    expectedRevision: 2,
    status: 'paused',
  });
  await expect(f.schedules.event(f.workspaceId, f.event)).rejects.toThrow();
  expect(
    f.db.sqlite
      .prepare("SELECT count(*) FROM recurring_occurrences WHERE kind='event'")
      .pluck()
      .get()
  ).toBe(0);
});

it('refuses a retained event whose original queue identity was replaced', async () => {
  const f = await poll();
  const r = await f.schedules.event(f.workspaceId, f.event);
  f.db.sqlite
    .prepare(
      "UPDATE recurring_occurrences SET record_json=json_set(record_json,'$.requestId',?) WHERE id=?"
    )
    .run(crypto.randomUUID(), r.id);
  expect(() =>
    findOccurrence(f.db, { scheduleId: f.event.scheduleId, eventKey: f.event.eventKey })
  ).toThrow('Inconsistent occurrence identity');
});
