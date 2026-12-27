import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { goalOperations } from '../goals/goal-commands.js';
import { goalWakeOperations } from '../goals/goal-wake-operations.js';
import { SERVER_STOPPED } from '../history/core-run-turns.js';
import { workspaceHistory } from '../history/work-history.js';
import { endTurn } from '../history/work-history-writes.js';
import { contentMount } from './content-body.js';
import { getCoreStorageClient } from './core-write-entry.js';
import { CORE_CALLER, EMPTY_CLOSED_THREADS } from './storage-caller.js';
import { createStorageFixture, type StorageFixture } from './test-support/storage-fixture.js';
import { workspaceTarget } from './workspace-target.js';

const USER_ID = 'usr_00000000-0000-7000-8000-000000000091';
const CAPTURE_COVERAGE = { scope: 'server' as const, value: 'off' as const };

describe('goalWakeOperations timed triggers', () => {
  let fixture: StorageFixture;

  beforeEach(() => {
    fixture = createStorageFixture([USER_ID]);
  });

  afterEach(() => {
    fixture.close();
  });

  it('preserves due startAt and dueAt across an unrelated status write and coalesces repeated scans into one wake', async () => {
    const { dataRoot, workspaceId } = fixture;
    const client = getCoreStorageClient(dataRoot);
    const target = await workspaceTarget(dataRoot, workspaceId, { access: 'write' });
    const caller = {
      kind: 'user' as const,
      userId: USER_ID,
      isDeploymentAdministrator: false,
      closed: EMPTY_CLOSED_THREADS,
    };
    const actor = { kind: 'session' as const, userId: USER_ID };
    const owner = { kind: 'workspace' as const, workspaceId };
    const contentRoot = contentMount(dataRoot, owner).root;

    const baseMs = Date.now();
    const dueIso = new Date(baseMs + 1_500).toISOString();

    const { value: created } = await client.write(target, goalOperations.ops['goal.create'], {
      workspaceId,
      caller,
      actor,
      operation: 'goal.create',
      requestId: randomUUID(),
      intent: 'Honor scheduled start and due times',
      settings: {
        maxConcurrentTasks: null,
        approvalPolicy: { boardChanges: 'coordinator-direct' },
        maxReturnsBeforeStop: null,
        reviewCadenceSeconds: null,
      },
    });
    const { goalId, threadId } = created.goal!;
    const address = { workspaceId, threadId, goalId, caller };

    const { value: withStart } = await client.write(
      target,
      goalOperations.ops['goal.card.create'],
      {
        ...address,
        actor,
        operation: 'goal.card.create',
        requestId: randomUUID(),
        description: 'Scheduled start card',
        disposition: 'selected',
        startAt: dueIso,
      }
    );
    const startCard = withStart.cards.find((c) => c.description === 'Scheduled start card')!;

    const { value: withDue } = await client.write(target, goalOperations.ops['goal.card.create'], {
      ...address,
      actor,
      operation: 'goal.card.create',
      requestId: randomUUID(),
      description: 'Due deadline card',
      disposition: 'selected',
      dueAt: dueIso,
    });
    const dueCard = withDue.cards.find((c) => c.description === 'Due deadline card')!;

    // Coordinator considers the Goal before dueIso so changeRevision == consideredRevision.
    const { value: initialTurnId } = await client.write(target, goalWakeOperations.ops.wake, {
      owner,
      caller: CORE_CALLER,
      goalId,
      contentRoot,
      captureCoverage: CAPTURE_COVERAGE,
    });
    expect(initialTurnId).toBeTruthy();
    await endTurn(workspaceHistory(dataRoot, workspaceId, CORE_CALLER), initialTurnId!, {
      outcome: 'completed',
    });

    // Before dueIso neither trigger is due.
    const { value: earlyScan } = await client.write(target, goalWakeOperations.ops.scan, {
      owner,
      caller: CORE_CALLER,
      at: new Date(baseMs + 500).toISOString(),
    });
    expect(earlyScan.hits).toEqual([]);

    // Wait until real wall clock passes dueIso, then post an unrelated status-only measurement.
    const remainingMs = baseMs + 1_750 - Date.now();
    if (remainingMs > 0) await delay(remainingMs);
    await client.write(target, goalOperations.ops['goal.entry.add'], {
      ...address,
      actor,
      operation: 'goal.entry.add',
      requestId: randomUUID(),
      entry: {
        kind: 'measurement',
        goalId,
        cardId: startCard.cardId,
        cardRevision: startCard.revision,
        metric: 'latency_ms',
        value: 42,
        unit: 'ms',
      },
    });

    // Verify status-only measurement kept consideredRevision caught up and moved updatedAt past dueIso.
    const afterMeasurement = await client.read(target, goalOperations.ops.read, address);
    expect(Date.parse(afterMeasurement.goal!.updatedAt)).toBeGreaterThan(Date.parse(dueIso));
    expect(
      await client.read(target, goalWakeOperations.ops.due, {
        owner,
        caller: CORE_CALLER,
        threadId: null,
      })
    ).toEqual([]);

    // Scan after the measurement must still trigger both card_start_due and card_overdue.
    const scan1At = new Date(Date.now() + 250).toISOString();
    const { value: firstScan } = await client.write(target, goalWakeOperations.ops.scan, {
      owner,
      caller: CORE_CALLER,
      at: scan1At,
    });
    expect(firstScan.hits).toHaveLength(1);
    expect(firstScan.hits[0]!.goalId).toBe(goalId);
    expect(firstScan.hits[0]!.reasons).toEqual([
      `card_start_due:${startCard.cardId}`,
      `card_overdue:${dueCard.cardId}`,
    ]);
    const revAfterFirstScan = (await client.read(target, goalOperations.ops.read, address)).goal!
      .changeRevision;

    // A repeated scan before wake coalesces: no second revision bump or extra hit.
    const { value: repeatBeforeWake } = await client.write(target, goalWakeOperations.ops.scan, {
      owner,
      caller: CORE_CALLER,
      at: new Date(Date.now() + 500).toISOString(),
    });
    expect(repeatBeforeWake.hits).toEqual([]);
    expect((await client.read(target, goalOperations.ops.read, address)).goal!.changeRevision).toBe(
      revAfterFirstScan
    );

    // One wake considers the due events (Turn startedAt > dueIso).
    const { value: dueTurnId } = await client.write(target, goalWakeOperations.ops.wake, {
      owner,
      caller: CORE_CALLER,
      goalId,
      contentRoot,
      captureCoverage: CAPTURE_COVERAGE,
      reasons: firstScan.hits[0]!.reasons,
    });
    expect(dueTurnId).toBeTruthy();
    await endTurn(workspaceHistory(dataRoot, workspaceId, CORE_CALLER), dueTurnId!, {
      outcome: 'completed',
    });

    // Further scans after the Coordinator considered the Goal do not wake again.
    const { value: scanAfterWake } = await client.write(target, goalWakeOperations.ops.scan, {
      owner,
      caller: CORE_CALLER,
      at: new Date(Date.now() + 750).toISOString(),
    });
    expect(scanAfterWake.hits).toEqual([]);
    expect(
      await client.read(target, goalWakeOperations.ops.due, {
        owner,
        caller: CORE_CALLER,
        threadId: null,
      })
    ).toEqual([]);
  });

  it('does not treat a server-stopped Coordinator Turn as having considered a due time', async () => {
    const { dataRoot, workspaceId } = fixture;
    const client = getCoreStorageClient(dataRoot);
    const target = await workspaceTarget(dataRoot, workspaceId, { access: 'write' });
    const caller = {
      kind: 'user' as const,
      userId: USER_ID,
      isDeploymentAdministrator: false,
      closed: EMPTY_CLOSED_THREADS,
    };
    const actor = { kind: 'session' as const, userId: USER_ID };
    const owner = { kind: 'workspace' as const, workspaceId };
    const contentRoot = contentMount(dataRoot, owner).root;

    const baseMs = Date.now();
    const dueIso = new Date(baseMs + 500).toISOString();

    const { value: created } = await client.write(target, goalOperations.ops['goal.create'], {
      workspaceId,
      caller,
      actor,
      operation: 'goal.create',
      requestId: randomUUID(),
      intent: 'Recover due time after server stop',
      settings: {
        maxConcurrentTasks: null,
        approvalPolicy: { boardChanges: 'coordinator-direct' },
        maxReturnsBeforeStop: null,
        reviewCadenceSeconds: null,
      },
    });
    const { goalId, threadId } = created.goal!;
    const address = { workspaceId, threadId, goalId, caller };

    const { value: withStart } = await client.write(
      target,
      goalOperations.ops['goal.card.create'],
      {
        ...address,
        actor,
        operation: 'goal.card.create',
        requestId: randomUUID(),
        description: 'Restart card',
        disposition: 'selected',
        startAt: dueIso,
      }
    );
    const card = withStart.cards[0]!;

    // Wait until past dueIso, then start a Coordinator Turn that ends with SERVER_STOPPED.
    const remainingMs = baseMs + 750 - Date.now();
    if (remainingMs > 0) await delay(remainingMs);
    const { value: stoppedTurnId } = await client.write(target, goalWakeOperations.ops.wake, {
      owner,
      caller: CORE_CALLER,
      goalId,
      contentRoot,
      captureCoverage: CAPTURE_COVERAGE,
    });
    await endTurn(workspaceHistory(dataRoot, workspaceId, CORE_CALLER), stoppedTurnId!, {
      outcome: 'failed',
      error: { code: SERVER_STOPPED, message: 'Server stopped.' },
    });

    const { value: scanAfterStop } = await client.write(target, goalWakeOperations.ops.scan, {
      owner,
      caller: CORE_CALLER,
      at: new Date(Date.now() + 250).toISOString(),
    });
    expect(scanAfterStop.hits).toHaveLength(1);
    expect(scanAfterStop.hits[0]!.reasons).toEqual([`card_start_due:${card.cardId}`]);
  });
});
