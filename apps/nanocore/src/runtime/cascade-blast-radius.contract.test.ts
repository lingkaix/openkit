// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import type { CascadeAffectedSummary } from '@openkit/app-api-schemas';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { disposeCores, ok } from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  askQuestion,
  openWorkers,
  seedWorkers,
  startTask,
  type WorkerSeed,
  workerTurn,
} from '../test-support/outside-host.js';
import { classifyCascadeGuard } from './work-lineage.js';

function runningAffected(): CascadeAffectedSummary {
  return {
    goals: [],
    cards: [],
    tasks: [],
    threads: [
      {
        threadId: 'th_00000000-0000-7000-8000-000000000001',
        name: 'Active work',
        status: 'active',
        running: true,
      },
    ],
    turns: [
      {
        turnId: 'tu_00000000-0000-7000-8000-000000000001',
        threadId: 'th_00000000-0000-7000-8000-000000000001',
        status: 'running',
        agentId: 'codex-default',
        running: true,
      },
    ],
    workers: [
      {
        workerId: 'codex-default',
        threadId: 'th_00000000-0000-7000-8000-000000000001',
        turnId: 'tu_00000000-0000-7000-8000-000000000001',
        role: 'worker',
        running: true,
      },
    ],
    pendingRequests: [],
    totalAffectedCount: 3,
    runningCount: 1,
    hasRunningDescendants: true,
  };
}

describe('classifyCascadeGuard (#978)', () => {
  it('allows idle cascades, requires human confirmation when running, and refuses agents by default', () => {
    const idle: CascadeAffectedSummary = {
      ...runningAffected(),
      turns: [],
      workers: [],
      runningCount: 0,
      hasRunningDescendants: false,
    };
    const running = runningAffected();

    expect(
      classifyCascadeGuard(
        'thread.archive',
        idle,
        { kind: 'public', delivery: 'human', actorKind: 'user' },
        false
      )
    ).toEqual({ allowed: true });

    expect(
      classifyCascadeGuard(
        'thread.archive',
        running,
        { kind: 'public', delivery: 'human', actorKind: 'user' },
        false
      )
    ).toMatchObject({
      allowed: false,
      code: 'cascade_confirmation_required',
      affected: running,
    });

    expect(
      classifyCascadeGuard(
        'thread.archive',
        running,
        { kind: 'public', delivery: 'human', actorKind: 'user' },
        true
      )
    ).toEqual({ allowed: true });

    for (const agentCaller of [
      { kind: 'coordinator' as const, delivery: 'model' as const, actorKind: 'agent' },
      { kind: 'worker' as const, delivery: 'model' as const, actorKind: 'agent' },
      {
        kind: 'public' as const,
        delivery: 'human' as const,
        ingress: 'remote-mcp' as const,
        actorKind: 'user',
      },
    ]) {
      expect(classifyCascadeGuard('goal.card.cancel', running, agentCaller, true)).toMatchObject({
        allowed: false,
        code: 'cascade_blocked_for_agent',
        affected: running,
      });
    }
  });
});

describe('#978 Cascade blast-radius contract', () => {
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

  it('previews exact running descendants, hides other members private threads, refuses unconfirmed running cascades, and reports affected on confirm', async () => {
    const { core, host } = await openWorkers(seed);
    const { workspaceId, owner, member } = seed.team;

    // Create a private thread owned by `member` that `owner` must never see in cascade previews.
    const memberPrivateThread = ok(
      await core.call(
        'thread.create',
        { workspaceId, name: 'Member secret notes', visibility: 'private' },
        member.session
      )
    );

    // Keep the Worker alive with a pending question so we have a live Thread + Turn + Worker + PendingRequest.
    let releaseWorker: (() => void) | null = null;
    const workerHeld = new Promise<void>((resolve) => {
      releaseWorker = resolve;
    });
    host.worker = async (turn) => {
      await turn.start();
      await askQuestion(turn, randomUUID());
      await workerHeld;
      await turn.finish();
    };

    const task = await startTask(core, workspaceId, owner);
    await workerTurn(host, task);

    // Wait until the pending question is visible in cascade preview.
    let threadPreview: Awaited<ReturnType<typeof ok>> | null = null;
    await expect
      .poll(
        async () => {
          threadPreview = ok(
            await core.call(
              'work.cascade-preview',
              { workspaceId, action: 'thread.archive', threadId: task.threadId },
              owner.session
            )
          );
          return threadPreview.affected.pendingRequests.length;
        },
        { timeout: 15_000, interval: 100 }
      )
      .toBe(1);

    expect(threadPreview).toMatchObject({
      workspaceId,
      action: 'thread.archive',
      confirmationRequired: true,
      agentBlockedByDefault: true,
      affected: {
        hasRunningDescendants: true,
        runningCount: 1,
        threads: [expect.objectContaining({ threadId: task.threadId, running: true })],
        turns: [expect.objectContaining({ turnId: task.turnId, running: true })],
        workers: [expect.objectContaining({ turnId: task.turnId, role: 'worker', running: true })],
        pendingRequests: [expect.objectContaining({ threadId: task.threadId })],
      },
    });

    // Turn interrupt preview names the running Turn, Worker, and pending request.
    const turnPreview = ok(
      await core.call(
        'work.cascade-preview',
        { workspaceId, action: 'turn.interrupt', threadId: task.threadId, turnId: task.turnId },
        owner.session
      )
    );
    expect(turnPreview.affected.turns).toHaveLength(1);
    expect(turnPreview.affected.workers).toHaveLength(1);
    expect(turnPreview.affected.pendingRequests).toHaveLength(1);

    // Workspace archive preview includes the running work and NEVER leaks member's private thread.
    const wsPreview = ok(
      await core.call(
        'work.cascade-preview',
        { workspaceId, action: 'workspace.archive' },
        owner.session
      )
    );
    expect(wsPreview.affected.hasRunningDescendants).toBe(true);
    expect(
      wsPreview.affected.threads.some(
        (t: { threadId: string }) => t.threadId === memberPrivateThread.id
      )
    ).toBe(false);

    // Unconfirmed thread.archive with running Turn is refused 409 with exact affected set.
    const archiveReq1 = randomUUID();
    const refusedArchive = await core.call(
      'thread.archive',
      { workspaceId, threadId: task.threadId, requestId: archiveReq1 },
      owner.session,
      archiveReq1
    );
    expect(refusedArchive.status).toBe(409);
    expect(refusedArchive.body.code).toBe('cascade_confirmation_required');
    expect(refusedArchive.body.details.affected.hasRunningDescendants).toBe(true);
    expect(refusedArchive.body.details.affected.turns).toHaveLength(1);

    // Unconfirmed workspace.archive with running Turn is also refused 409.
    const wsReq1 = randomUUID();
    const refusedWsArchive = await core.call(
      'workspace.archive',
      { workspaceId },
      owner.session,
      wsReq1
    );
    expect(refusedWsArchive.status).toBe(409);
    expect(refusedWsArchive.body.code).toBe('cascade_confirmation_required');
    expect(refusedWsArchive.body.details.affected.hasRunningDescendants).toBe(true);

    // Interrupt the running Turn, then archive the Thread and verify `affected` is returned.
    const interruptReq = randomUUID();
    ok(
      await core.call(
        'turn.interrupt',
        { workspaceId, threadId: task.threadId, turnId: task.turnId, requestId: interruptReq },
        owner.session,
        interruptReq
      )
    );
    releaseWorker?.();
    await expect
      .poll(
        async () =>
          ok(
            await core.call(
              'turn.read',
              { workspaceId, threadId: task.threadId, turnId: task.turnId },
              owner.session
            )
          ).completedAt,
        { timeout: 15_000, interval: 100 }
      )
      .toBeTruthy();

    const archiveReq2 = randomUUID();
    const confirmedArchive = ok(
      await core.call(
        'thread.archive',
        {
          workspaceId,
          threadId: task.threadId,
          requestId: archiveReq2,
          confirmRunningCascade: true,
        },
        owner.session,
        archiveReq2
      )
    );
    expect(confirmedArchive.status).toBe('archived');
    expect(confirmedArchive.affected).toMatchObject({
      threads: [expect.objectContaining({ threadId: task.threadId })],
    });

    // Create a Goal and Card, verify cascade preview lists them, then cancel Goal and verify `affected`.
    const goalReq = randomUUID();
    const createdGoal = ok(
      await core.call(
        'goal.create',
        {
          workspaceId,
          intent: 'Ship rc7 blast-radius verification',
          requestId: goalReq,
        },
        owner.session,
        goalReq
      )
    );
    const goalId = createdGoal.goal.goalId;
    const goalThreadId = createdGoal.goal.threadId;

    const cardReq = randomUUID();
    const withCard = ok(
      await core.call(
        'goal.card.create',
        {
          workspaceId,
          threadId: goalThreadId,
          goalId,
          description: 'Verify cascade preview',
          priority: 1,
          requestId: cardReq,
        },
        owner.session,
        cardReq
      )
    );
    const cardId = withCard.cards[0].cardId;

    const goalPreview = ok(
      await core.call(
        'work.cascade-preview',
        { workspaceId, action: 'goal.cancel', threadId: goalThreadId, goalId },
        owner.session
      )
    );
    expect(goalPreview.affected.goals).toEqual([
      expect.objectContaining({ goalId, threadId: goalThreadId }),
    ]);
    expect(goalPreview.affected.cards).toEqual([expect.objectContaining({ cardId, goalId })]);

    const cardPreview = ok(
      await core.call(
        'work.cascade-preview',
        { workspaceId, action: 'goal.card.cancel', threadId: goalThreadId, goalId, cardId },
        owner.session
      )
    );
    expect(cardPreview.affected.cards).toEqual([expect.objectContaining({ cardId, goalId })]);

    const cancelGoalReq = randomUUID();
    const cancelledGoal = ok(
      await core.call(
        'goal.cancel',
        {
          workspaceId,
          threadId: goalThreadId,
          goalId,
          expectedRevision: withCard.goal.changeRevision,
          reason: 'No longer needed',
          requestId: cancelGoalReq,
          confirmRunningCascade: true,
        },
        owner.session,
        cancelGoalReq
      )
    );
    expect(cancelledGoal.affected).toMatchObject({
      goals: [expect.objectContaining({ goalId })],
      cards: [expect.objectContaining({ cardId })],
    });

    // Wait for the cancelled Goal to settle, then archive the Workspace and confirm `affected`.
    await expect
      .poll(
        async () =>
          ok(
            await core.call(
              'goal.read',
              { workspaceId, threadId: goalThreadId, goalId },
              owner.session
            )
          ).goal?.disposition?.kind,
        { timeout: 15_000, interval: 100 }
      )
      .toBe('cancelled');
    // Archive a Workspace with an active Thread and confirm `affected` is returned in the result.
    const secondWs = ok(
      await core.call('workspace.create', { name: 'Archive Preview Check' }, owner.session)
    );
    const secondThread = ok(
      await core.call(
        'thread.create',
        { workspaceId: secondWs.id, name: 'Closing thread', visibility: 'workspace' },
        owner.session
      )
    );
    const archiveWsReqId = randomUUID();
    const archivedWs = ok(
      await core.call(
        'workspace.archive',
        { workspaceId: secondWs.id, confirmRunningCascade: true },
        owner.session,
        archiveWsReqId
      )
    );
    expect(archivedWs.state).toBe('archived');
    expect(archivedWs.affected).toMatchObject({
      hasRunningDescendants: false,
      threads: [expect.objectContaining({ threadId: secondThread.id, name: 'Closing thread' })],
    });
  }, 120_000);
});
