import { expect, it } from 'vitest';
import { testEntityId } from '../test-support/entity-ids.js';
import { createScheduleFixture, queueTestOccurrence } from '../test-support/scheduling.js';
import {
  exportRecurringPortableHistory,
  readRecurringPortableHistory,
} from './recurring-portable-history.js';

async function acceptedHistory() {
  const f = await createScheduleFixture();
  const schedule = await f.enable();
  f.setTime('2026-10-16T01:00:00.000Z');
  const [slot] = await f.schedules.collectScanCandidates(f.now());
  const entry = await queueTestOccurrence(f.schedules, f.store, slot!);
  const references = {
    workspaceId: f.workspaceId,
    threadIds: new Set([f.threadId]),
    turns: new Map(
      f.store.listThreadTurns(f.workspaceId, f.threadId).map((t) => [t.id, t.threadId])
    ),
  };
  const graph = exportRecurringPortableHistory(f.db.sqlite, f.workspaceId, references);
  return { ...f, schedule, slot: slot!, entry, references, graph };
}

it('exports only Workspace schedule history with exact keys and a canonical Turn', async () => {
  const f = await acceptedHistory();
  expect(
    (f.db.sqlite.pragma('table_list') as { name: string }[])
      .map((row) => row.name)
      .filter((name) => name.startsWith('recurring_'))
      .sort()
  ).toEqual(['recurring_occurrences', 'recurring_schedules']);
  expect(f.graph.schedules).toEqual([await f.schedules.getAutomation(f.schedule.id)]);
  expect(f.graph.occurrences).toEqual([{ ...f.slot, outcome: { kind: 'accepted', at: f.now() } }]);
  expect(f.graph.expiredRanges).toEqual([
    expect.objectContaining({
      count: 51,
      firstScheduledAt: '2026-10-16T00:00:00.000Z',
      lastScheduledAt: '2026-10-16T00:50:00.000Z',
    }),
  ]);
  for (const privateValue of [f.root, 'private-backend', 'resolvedPayload'])
    expect(JSON.stringify(f.graph)).not.toContain(privateValue);
  expect(
    readRecurringPortableHistory({ ...f.graph, description: 'optional' }, f.references)
  ).toEqual(f.graph);
  expect(() =>
    readRecurringPortableHistory({ ...f.graph, requiredFeatures: ['future'] })
  ).toThrow();
});

it('refuses a missing canonical Turn, wrong target, unproved outcome or another Workspace', async () => {
  const f = await acceptedHistory();
  for (const patch of [
    { workspaceId: testEntityId('ws', 'elsewhere') },
    { threadIds: new Set() },
    { turns: new Map() },
    { turns: new Map([[f.entry.turnId, testEntityId('th', 'wrong')]]) },
  ])
    expect(() =>
      exportRecurringPortableHistory(f.db.sqlite, f.workspaceId, { ...f.references, ...patch })
    ).toThrow();
  expect(() =>
    readRecurringPortableHistory({ ...f.graph, occurrences: [f.slot] }, f.references)
  ).toThrow();
});

it('rejects duplicate identities, inaccurate range arithmetic, overlapping slots and foreign lineage', async () => {
  const { graph, references } = await acceptedHistory();
  const schedule = graph.schedules[0]!;
  const r = graph.occurrences[0]!;
  const range = graph.expiredRanges[0]!;
  for (const patch of [
    { schedules: [schedule, schedule] },
    { schedules: [] },
    { occurrences: [r, r] },
    { occurrences: [r, { ...r, id: testEntityId('occ', 'other') }] },
    { occurrences: [{ ...r, definitionRevision: schedule.revision + 1 }] },
    {
      occurrences: [
        {
          ...r,
          snapshot: {
            ...r.snapshot,
            actor: { ...r.snapshot.actor, responsibleUserId: testEntityId('usr', 'other') },
          },
        },
      ],
    },
    { expiredRanges: [{ ...range, count: range.count + 1 }] },
    { expiredRanges: [range, { ...range, id: testEntityId('range', 'overlap') }] },
    {
      expiredRanges: [
        { ...range, firstScheduledAt: r.scheduledAt, lastScheduledAt: r.scheduledAt, count: 1 },
      ],
    },
    { schedules: [{ ...schedule, nextScheduledAt: schedule.greatestAccountedScheduledAt }] },
  ])
    expect(() => readRecurringPortableHistory({ ...graph, ...patch }, references)).toThrow();
});

it('joins a refused event with no created child only to its own accepted poll', async () => {
  const f = await acceptedHistory();
  const source = {
    scheduleId: f.schedule.id,
    queueEntryId: f.entry.queueEntryId,
    sourceTurnId: f.entry.turnId,
    eventKey: 'mail-1',
    threadId: testEntityId('th', 'reserved'),
    prompt: 'Handle event',
  };
  const event = await f.schedules.event(f.workspaceId, source);
  await f.schedules.settle(event, { kind: 'refused', reason: 'authority_denied', at: f.now() });
  const graph = exportRecurringPortableHistory(f.db.sqlite, f.workspaceId, f.references);
  const record = graph.occurrences.find((r) => r.source.kind === 'event')!;
  expect(record).toMatchObject({
    source: { eventKey: source.eventKey, sourceTurnId: source.sourceTurnId },
    snapshot: { threadId: source.threadId },
    outcome: { kind: 'refused' },
  });
  expect(() =>
    readRecurringPortableHistory({ ...graph, occurrences: [record] }, f.references)
  ).toThrow();
  const poll = graph.occurrences.find((r) => r.source.kind === 'slot')!;
  for (const patch of [
    { initiatedBy: testEntityId('usr', 'other') },
    { source: { ...record.source, sourceTurnId: testEntityId('tu', 'other') } },
    { outcome: { kind: 'accepted', at: f.now() } },
  ])
    expect(() =>
      readRecurringPortableHistory(
        { ...graph, occurrences: [poll, { ...record, ...patch }] },
        f.references
      )
    ).toThrow();
});

it('retains monthly UTC rules and the exact skipped prefix after editing the paused schedule', async () => {
  const f = await createScheduleFixture();
  const monthlyUtc = { zone: 'UTC' as const, dayOfMonth: 28, hour: 9, minute: 0, second: 0 };
  const { intervalSeconds: _interval, ...definition } = f.definition;
  f.setTime('2027-01-28T09:00:00.000Z');
  const s = await f.schedules.createAutomation(f.userId, { ...definition, monthlyUtc });
  await f.schedules.updateAutomation(f.userId, s.id, {
    expectedRevision: 1,
    status: 'active',
    scheduledAt: f.now(),
  });
  f.setTime('2027-03-28T09:00:00.000Z');
  await f.schedules.updateAutomation(f.userId, s.id, { expectedRevision: 2, status: 'paused' });
  await f.schedules.updateAutomation(f.userId, s.id, { expectedRevision: 3, intervalSeconds: 90 });
  const graph = exportRecurringPortableHistory(f.db.sqlite, f.workspaceId);
  expect(graph.expiredRanges).toEqual([
    expect.objectContaining({
      monthlyUtc,
      count: 3,
      firstScheduledAt: '2027-01-28T09:00:00.000Z',
      lastScheduledAt: f.now(),
      snapshot: expect.objectContaining({ monthlyUtc }),
    }),
  ]);
  expect(graph.schedules[0]).toMatchObject({
    intervalSeconds: 90,
    status: 'paused',
    authorization: null,
  });
  expect(graph.schedules[0]).not.toHaveProperty('monthlyUtc');
});
