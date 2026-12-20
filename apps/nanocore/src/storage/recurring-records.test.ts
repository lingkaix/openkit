import { deriveEntityId } from '@openkit/protocol';
import type { MaterializedWorkspaceRoot } from '@openkit/protocol/retained';
import { describe, expect, it } from 'vitest';
import { testEntityId } from '../test-support/entity-ids.js';
import { schedulerFixtureInput } from '../test-support/scheduler-admissions.js';
import { createScheduleFixture, queueTestOccurrence } from '../test-support/scheduling.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { ControlAutomationScannerSchema } from './automation-scanner-codecs.js';
import {
  CoreSchedulerInputSchema,
  CoreSchedulerWireSchema,
} from './control-store-admission-codecs.js';
import {
  acceptedOccurrence,
  ExpiredOccurrenceRangeSchema,
  readRecurringOccurrence,
  readRecurringSchedule,
  recurringRequestId,
} from './recurring-records.js';

const monthlyUtc = { zone: 'UTC' as const, dayOfMonth: 28, hour: 9, minute: 0, second: 0 };
const actor = {
  kind: 'automation' as const,
  id: testEntityId('auto', 'schedule'),
  responsibleUserId: testEntityId('usr', 'creator'),
};
const range = {
  id: testEntityId('range', 'range'),
  scheduleId: testEntityId('auto', 'schedule'),
  workspaceId: testEntityId('ws', 'workspace'),
  definitionRevision: 2,
  monthlyUtc,
  firstScheduledAt: '2027-01-28T09:00:00.000Z',
  lastScheduledAt: '2027-03-28T09:00:00.000Z',
  count: 3,
  snapshot: { threadId: testEntityId('th', 'thread'), actor, prompt: 'Inspect status', monthlyUtc },
  reason: 'deadline_elapsed',
  createdAt: '2027-04-28T09:00:00.000Z',
  terminalAt: '2027-04-28T09:00:00.000Z',
};

describe('retained recurring timing core', () => {
  it('validates exact monthly bounds, count, actor and old-rule snapshot without expansion', () => {
    expect(ExpiredOccurrenceRangeSchema.parse(range)).toEqual(range);
    for (const patch of [
      { count: 4 },
      { lastScheduledAt: '2027-03-29T09:00:00.000Z' },
      { firstScheduledAt: '2027-04-28T09:00:00.000Z' },
      { snapshot: { ...range.snapshot, monthlyUtc: { ...monthlyUtc, hour: 10 } } },
      { snapshot: { ...range.snapshot, monthlyUtc: undefined } },
      {
        snapshot: { ...range.snapshot, actor: { ...actor, id: testEntityId('auto', 'different') } },
      },
      { intervalSeconds: 5 },
      { requiredFeatures: ['unknown-monthly-semantics'] },
    ])
      expect(ExpiredOccurrenceRangeSchema.safeParse({ ...range, ...patch }).success).toBe(false);
  });

  it('keeps fixed ranges readable and refuses inaccurate fixed-duration coverage', () => {
    const { monthlyUtc: _rule, ...fixedRange } = range;
    const { monthlyUtc: _snapshotRule, ...snapshot } = range.snapshot;
    const fixed = {
      ...fixedRange,
      snapshot,
      intervalSeconds: 5,
      lastScheduledAt: '2027-01-28T09:00:10.000Z',
    };
    expect(ExpiredOccurrenceRangeSchema.parse(fixed)).toEqual(fixed);
    expect(ExpiredOccurrenceRangeSchema.safeParse({ ...fixed, count: 2 }).success).toBe(false);
  });

  it('refuses a monthly cursor that does not match the retained rule while tolerating annotations', () => {
    const schedule = {
      id: actor.id,
      workspaceId: testEntityId('ws', 'workspace'),
      name: 'Monthly',
      threadId: testEntityId('th', 'thread'),
      monthlyUtc,
      responsibleUserId: actor.responsibleUserId,
      actor,
      status: 'active',
      authorization: { userId: actor.responsibleUserId, revision: 2 },
      revision: 2,
      nextScheduledAt: '2027-04-28T09:00:00.000Z',
      greatestAccountedScheduledAt: range.lastScheduledAt,
      prompt: 'Inspect status',
      createdAt: range.createdAt,
      updatedAt: range.createdAt,
      deletedAt: null,
    };
    expect(
      readRecurringSchedule(JSON.stringify({ ...schedule, annotation: 'Descriptive only' }))
    ).toEqual(schedule);
    expect(() =>
      readRecurringSchedule(
        JSON.stringify({ ...schedule, nextScheduledAt: '2027-04-29T09:00:00.000Z' })
      )
    ).toThrow();
    expect(() =>
      readRecurringSchedule(
        JSON.stringify({ ...schedule, monthlyUtc: { ...monthlyUtc, zone: 'unknown' } })
      )
    ).toThrow();
    expect(() =>
      readRecurringSchedule(JSON.stringify({ ...schedule, requiredFeatures: ['future-cadence'] }))
    ).toThrow();
  });
});

const fixedSchedule = {
  id: actor.id,
  workspaceId: range.workspaceId,
  name: 'Every five seconds',
  threadId: range.snapshot.threadId,
  intervalSeconds: 5,
  prompt: 'Inspect status',
  agentId: 'agent_worker',
  profileId: 'profile_default',
  modelId: 'model_default',
  responsibleUserId: actor.responsibleUserId,
  actor,
  status: 'active',
  authorization: { userId: actor.responsibleUserId, revision: 2 },
  revision: 2,
  nextScheduledAt: '2027-05-28T09:00:05.000Z',
  greatestAccountedScheduledAt: '2027-05-28T09:00:00.000Z',
  createdAt: '2027-05-28T09:00:00.000Z',
  updatedAt: '2027-05-28T09:00:00.000Z',
  deletedAt: null,
};

const acceptedScheduledAt = '2027-05-28T09:00:00.000Z';
const acceptedTurnId = deriveEntityId('tu', ['recurring', 1, actor.id, acceptedScheduledAt]);
const acceptedRoots: MaterializedWorkspaceRoot[] = [
  {
    id: 'root',
    sourceKind: 'materialized-dir',
    sourcePath: '/tmp/workspace',
    workerPath: '/tmp/workspace',
    access: 'read-only',
  },
];
describe('retained recurring record readers', () => {
  it('round-trips a complete fixed-interval schedule with its exact authored identity', () => {
    expect(readRecurringSchedule(JSON.stringify(fixedSchedule))).toEqual(fixedSchedule);
    expect(() =>
      readRecurringSchedule(
        JSON.stringify({
          ...fixedSchedule,
          actor: { ...actor, id: 'auto_0190a1b2-0000-7000-8000-000000000099' },
        })
      )
    ).toThrow('contradictory automation identity');
    expect(() =>
      readRecurringSchedule(
        JSON.stringify({ ...fixedSchedule, requiredFeatures: ['future-cadence'] })
      )
    ).toThrow();
  });

  it('accepts only the original generation, slot, payload and actor of a published Turn', async () => {
    const f = await createScheduleFixture();
    await f.enable();
    const [slot] = await f.schedules.collectScanCandidates(f.now());
    const entry = await queueTestOccurrence(f.schedules, f.store, slot!);
    const r = acceptedOccurrence(f.db, entry)!;
    expect(r).toEqual({ ...slot, outcome: { kind: 'accepted', at: f.now() } });
    expect(r.requestId).toBe(recurringRequestId(r.scheduleId, r.scheduledAt));
    expect(r.turnId).toBe(deriveEntityId('tu', ['recurring', 1, r.scheduleId, r.scheduledAt]));
    expect(readRecurringOccurrence(JSON.stringify({ ...r, note: 'optional' }))).toEqual(r);
    for (const patch of [
      { requestId: crypto.randomUUID() },
      { generation: r.generation + 1 },
      { turnId: acceptedTurnId },
      { queueEntryId: 'other' },
      { scheduledAt: '2027-01-01T00:00:00.000Z' },
      { inputDigest: '0'.repeat(64) },
      { snapshot: { ...r.snapshot, prompt: 'Different' } },
      { snapshot: { ...r.snapshot, actor } },
      { outcome: { kind: 'retry' } },
      { requiredFeatures: ['new-semantics'] },
    ])
      expect(() => readRecurringOccurrence(JSON.stringify({ ...r, ...patch }))).toThrow();
    for (const patch of [
      { queueEntryId: 'absent' },
      { threadId: range.snapshot.threadId },
      { triggerActor: actor },
      { requestId: crypto.randomUUID() },
      { turnId: acceptedTurnId },
      { inputHash: 'sha256:' + '0'.repeat(64) },
      { requestedAgentId: 'different' },
      { modelId: 'changed' },
      { profileRef: 'other' },
    ])
      expect(acceptedOccurrence(f.db, { ...entry, ...patch })).toBeNull();
  });
});
describe('scheduler admission wire decoding', () => {
  const createAutomation = {
    workspaceId: range.workspaceId,
    name: 'Monthly',
    threadId: range.snapshot.threadId,
    monthlyUtc,
    prompt: 'Inspect status',
  };
  const schedulerEntry = {
    backendId: 'nanohost',
    queueEntryId: 'queue-wire-1',
    requestId: 'request-wire-1',
    triggerActor: { kind: 'user' as const, id: actor.responsibleUserId },
    serverAdminTokenId: null,
    workspaceCwd: '/tmp/workspace',
    workspaceRoots: acceptedRoots,
    workerStorageChoice: { kind: 'fresh' as const, goalId: null, taskId: null },
    workspaceId: range.workspaceId,
    threadId: range.snapshot.threadId,
    turnId: acceptedTurnId,
    inputRef: schedulerFixtureInput(range.workspaceId, acceptedTurnId, createAutomation.prompt),
    requestedAgentId: 'agent_worker',
    profileRef: 'profile_default',
    modelId: 'model_default',
    reasoningEffort: 'high' as const,
    timestamp: acceptedScheduledAt,
  };

  it('keeps definition mutations in the Workspace scanner and queue transitions in Core', () => {
    const create = { action: 'create', id: actor.id, input: createAutomation };
    for (const mutation of [
      create,
      { action: 'update', id: actor.id, input: { expectedRevision: 2, status: 'paused' } },
      { action: 'delete', id: actor.id },
    ]) {
      const request = {
        action: 'definition',
        userId: actor.responsibleUserId,
        mutation,
        timestamp: acceptedScheduledAt,
      };
      expect(ControlAutomationScannerSchema.safeParse(request).success).toBe(true);
      expect(CoreSchedulerInputSchema.safeParse({ ...request, mode: 'definition' }).success).toBe(
        false
      );
      for (const invalid of [
        { ...request, action: 'unknown' },
        { ...request, mutation: { ...create, action: 'archive' } },
        { ...request, mutation: { action: 'create', id: actor.id } },
      ])
        expect(ControlAutomationScannerSchema.safeParse(invalid).success).toBe(false);
    }
    const entry = { mode: 'create', entry: schedulerEntry };
    expect(CoreSchedulerInputSchema.safeParse(entry).success).toBe(true);
    expect(
      CoreSchedulerInputSchema.safeParse({
        mode: 'deny',
        queueEntryId: schedulerEntry.queueEntryId,
        denialReason: 'invalid-request',
      }).success
    ).toBe(true);
    for (const invalid of [
      { ...entry, mode: 'unknown' },
      { mode: 'recurring-attempt' },
      { ...entry, entry: { ...schedulerEntry, turnId: undefined } },
      { ...entry, entry: { ...schedulerEntry, extra: true } },
    ])
      expect(CoreSchedulerInputSchema.safeParse(invalid).success).toBe(false);
    expect(
      CoreSchedulerWireSchema.safeParse({
        byteLength: Buffer.byteLength(JSON.stringify(entry)),
        turnId: acceptedTurnId,
      }).success
    ).toBe(true);
    for (const invalid of [
      { byteLength: 0, turnId: acceptedTurnId },
      { byteLength: 42 },
      { byteLength: 42, turnId: null, extra: true },
    ])
      expect(CoreSchedulerWireSchema.safeParse(invalid).success).toBe(false);
  });
});

it('keeps stale revisions, slots and expired prefixes local to their original Workspace', async () => {
  const f = await createScheduleFixture();
  const peer = await f.store.createWorkspace('Sibling');
  recordWorkspaceOwnerMembership({ coreDb: f.coreDb, workspaceId: peer.id, ownerUserId: f.userId });
  const target = await f.store.createThread(peer.id, 'Peer');
  const sibling = await f.schedules.createAutomation(f.userId, {
    ...f.definition,
    workspaceId: peer.id,
    threadId: target.id,
  });
  const active = await f.enable();
  f.setTime('2026-10-16T01:00:00.000Z');
  const [r] = await f.schedules.collectScanCandidates(f.now());
  expect(r?.scheduleId).toBe(active.id);
  await expect(
    f.schedules.updateAutomation(f.userId, active.id, { expectedRevision: 1, status: 'paused' })
  ).rejects.toThrow();
  expect((await f.schedules.listHistory(active.id)).items.map((item) => item.kind)).toEqual([
    'occurrence',
    'expired-range',
  ]);
  expect(await f.schedules.getAutomation(sibling.id)).toEqual(sibling);
  expect((await f.schedules.listHistory(sibling.id)).items).toEqual([]);
  expect(await f.schedules.occurrence(peer.id, { queueEntryId: r!.queueEntryId })).toBeNull();
});
