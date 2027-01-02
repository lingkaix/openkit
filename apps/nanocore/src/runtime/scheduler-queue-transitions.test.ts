import { randomUUID } from 'node:crypto';
import { allocateEntityId } from '@openkit/protocol';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { SchedulerAdmissionStatus } from '../storage/schema/index.js';
import type { StorageCaller } from '../storage/storage-caller.js';
import {
  createWorkspaceFixture,
  type WorkspaceFixture,
} from '../test-support/workspace-fixture.js';
import {
  canTransitionSchedulerAdmission,
  decideSchedulerEnqueue,
  decideSchedulerQueueTransition,
  SCHEDULER_QUEUE_TRANSITIONS,
} from './scheduler-queue-transitions.js';
import type { CoreSchedulerQueueEntry } from './scheduler-records.js';
import {
  cancelSchedulerAdmissionOffMain,
  denySchedulerAdmissionOffMain,
  enqueueSchedulerAdmissionOffMain,
  listQueuedSchedulerAdmissionsOffMain,
  WAITING_TURN_LIMIT,
} from './scheduler-storage-ops.js';

describe('scheduler queue transitions (#990)', () => {
  it('enforces the closed transition table for every status pair', () => {
    const expectedTransitions: Record<
      SchedulerAdmissionStatus,
      readonly SchedulerAdmissionStatus[]
    > = {
      queued: ['admitted', 'denied', 'cancelled', 'expired'],
      admitted: ['expired'],
      denied: ['cancelled'],
      cancelled: [],
      expired: [],
    };
    const statuses: readonly SchedulerAdmissionStatus[] = [
      'queued',
      'admitted',
      'denied',
      'cancelled',
      'expired',
    ];
    for (const from of statuses) {
      for (const to of statuses) {
        expect(canTransitionSchedulerAdmission(from, to), `${from}->${to}`).toBe(
          expectedTransitions[from].includes(to)
        );
      }
    }
    expect(decideSchedulerQueueTransition(null, { action: 'cancel' })).toEqual({
      ok: false,
      code: 'scheduler_admission_not_found',
      check: 'cancel-present',
    });
    expect(
      decideSchedulerQueueTransition(
        { status: 'admitted' },
        { action: 'deny', denialReason: 'queue-full' }
      )
    ).toEqual({
      ok: false,
      code: 'scheduler_admission_conflict',
      check: 'deny-status',
    });
    expect(decideSchedulerQueueTransition({ status: 'cancelled' }, { action: 'admit' })).toEqual({
      ok: false,
      code: 'scheduler_admission_conflict',
      check: 'admit-status',
    });
    expect(decideSchedulerQueueTransition({ status: 'denied' }, { action: 'cancel' })).toEqual({
      ok: true,
      from: 'denied',
      to: 'cancelled',
      denialReason: null,
    });
  });

  it('decides enqueue replay, conflict, and waiting limit without repeat charge', () => {
    const existing = {
      queueEntryId: 'q_1',
      inputHash: 'sha256:aaa',
      status: 'queued',
    } as CoreSchedulerQueueEntry;

    // Exact replay succeeds even at full queue capacity (no repeat charge).
    expect(
      decideSchedulerEnqueue({
        existing,
        queueEntryId: 'q_1',
        inputHash: 'sha256:aaa',
        queuedCount: WAITING_TURN_LIMIT,
        othersWaiting: 0,
        waitingLimit: WAITING_TURN_LIMIT,
      })
    ).toEqual({ kind: 'replay', entry: existing });

    // Changed inputHash or mismatched queueEntryId conflicts.
    expect(
      decideSchedulerEnqueue({
        existing,
        queueEntryId: 'q_1',
        inputHash: 'sha256:bbb',
        queuedCount: 0,
        othersWaiting: 0,
        waitingLimit: WAITING_TURN_LIMIT,
      })
    ).toEqual({ kind: 'refuse', code: 'scheduler_admission_conflict', check: 'enqueue-conflict' });

    // New entry at capacity refuses with scheduler_queue_full.
    expect(
      decideSchedulerEnqueue({
        existing: null,
        queueEntryId: 'q_2',
        inputHash: 'sha256:ccc',
        queuedCount: WAITING_TURN_LIMIT - 2,
        othersWaiting: 2,
        waitingLimit: WAITING_TURN_LIMIT,
      })
    ).toEqual({ kind: 'refuse', code: 'scheduler_queue_full', check: 'queue-bound' });
  });
});

describe('scheduler storage queue operations', () => {
  const USER_ID = 'usr_00000000-0000-7000-8000-000000000001';
  let fixture: WorkspaceFixture;

  beforeEach(async () => {
    fixture = await createWorkspaceFixture([USER_ID]);
  });

  afterEach(() => fixture.close());

  it('keeps waiting identities in insertion order across clock reversal and denial (A-RUN-23)', async () => {
    const caller: StorageCaller = {
      kind: 'user',
      userId: USER_ID,
      isDeploymentAdministrator: false,
    };
    const enqueue = (time: string) =>
      enqueueSchedulerAdmissionOffMain(
        fixture.dataRoot,
        {
          backendId: 'nanohost',
          workspaceId: fixture.workspaceId,
          queueEntryId: `sched_${randomUUID()}`,
          threadId: allocateEntityId('th'),
          turnId: allocateEntityId('tu'),
          inputRef: {
            owner: { kind: 'workspace', workspaceId: fixture.workspaceId },
            inputId: 'in_1',
            digest: 'a'.repeat(64),
          },
          requestedAgentId: 'codex-worker',
          triggerActor: { kind: 'user', id: USER_ID },
          now: () => time,
        },
        caller
      );
    const first = await enqueue('2026-12-27T18:00:03.000Z');
    const middle = await enqueue('2026-12-27T18:00:02.000Z');
    const last = await enqueue('2026-12-27T18:00:01.000Z');
    const waiting = () => listQueuedSchedulerAdmissionsOffMain(fixture.dataRoot);
    expect(await waiting()).toEqual([first, middle, last]);
    const denied = await denySchedulerAdmissionOffMain(fixture.dataRoot, {
      queueEntryId: middle.queueEntryId,
      denialReason: 'authority-denied',
    });
    expect(denied).toMatchObject({
      queueEntryId: middle.queueEntryId,
      status: 'denied',
      denialReason: 'authority-denied',
    });
    expect(await waiting()).toEqual([first, last]);
  });

  it('preserves FIFO order, idempotent replay, conflict refusal, and closed transition errors in SQLite', async () => {
    const q1 = `sched_${randomUUID()}`;
    const q2 = `sched_${randomUUID()}`;
    const turn1 = allocateEntityId('tu');
    const turn2 = allocateEntityId('tu');
    const thread1 = allocateEntityId('th');
    const thread2 = allocateEntityId('th');

    const base = {
      backendId: 'nanohost',
      workspaceId: fixture.workspaceId,
      inputRef: {
        owner: { kind: 'workspace' as const, workspaceId: fixture.workspaceId },
        inputId: 'in_1',
        digest: 'a'.repeat(64),
      },
      requestedAgentId: 'codex-worker',
      triggerActor: { kind: 'user' as const, id: USER_ID },
    };

    const userCaller: StorageCaller = {
      kind: 'user',
      userId: USER_ID,
      isDeploymentAdministrator: false,
    };

    const first = await enqueueSchedulerAdmissionOffMain(
      fixture.dataRoot,
      {
        ...base,
        queueEntryId: q1,
        threadId: thread1,
        turnId: turn1,
        now: () => '2026-12-27T18:00:01.000Z',
      },
      userCaller,
      0
    );
    const replay = await enqueueSchedulerAdmissionOffMain(
      fixture.dataRoot,
      {
        ...base,
        queueEntryId: q1,
        threadId: thread1,
        turnId: turn1,
        now: () => '2026-12-27T18:00:02.000Z',
      },
      userCaller,
      WAITING_TURN_LIMIT
    );
    expect(replay.queueEntryId).toBe(first.queueEntryId);

    // Conflicting enqueue for same turnId with different input refuses.
    await expect(
      enqueueSchedulerAdmissionOffMain(
        fixture.dataRoot,
        {
          ...base,
          queueEntryId: q1,
          threadId: thread1,
          turnId: turn1,
          requestedAgentId: 'other-worker',
          now: () => '2026-12-27T18:00:02.000Z',
        },
        userCaller,
        0
      )
    ).rejects.toMatchObject({ code: 'scheduler_admission_conflict' });

    await enqueueSchedulerAdmissionOffMain(
      fixture.dataRoot,
      {
        ...base,
        queueEntryId: q2,
        threadId: thread2,
        turnId: turn2,
        now: () => '2026-12-27T18:00:03.000Z',
      },
      userCaller,
      0
    );

    // FIFO order matches admission order.
    const queued = await listQueuedSchedulerAdmissionsOffMain(fixture.dataRoot);
    expect(queued.map((e) => e.queueEntryId)).toEqual([q1, q2]);

    // Deny -> Cancel succeeds; second Cancel or Deny after Cancel refuses cleanly.
    const denied = await denySchedulerAdmissionOffMain(fixture.dataRoot, {
      queueEntryId: q1,
      denialReason: 'authority-denied',
    });
    expect(denied.status).toBe('denied');
    const cancelled = await cancelSchedulerAdmissionOffMain(fixture.dataRoot, {
      queueEntryId: q1,
      workspaceId: fixture.workspaceId,
    });
    expect(cancelled.status).toBe('cancelled');
    await expect(
      denySchedulerAdmissionOffMain(fixture.dataRoot, {
        queueEntryId: q1,
        denialReason: 'queue-full',
      })
    ).rejects.toMatchObject({ code: 'scheduler_admission_conflict' });
  });
});

it('A-RUN-23: denial permits cancellation but no second admission, and expiry is terminal', () => {
  expect(SCHEDULER_QUEUE_TRANSITIONS).toEqual({
    queued: ['admitted', 'denied', 'cancelled', 'expired'],
    admitted: ['expired'],
    denied: ['cancelled'],
    cancelled: [],
    expired: [],
  });
});
