// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import { OPERATION_METADATA } from '@openkit/protocol/operations';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { goalOperations } from '../goals/goal-commands.js';
import { goalWakeOperations } from '../goals/goal-wake-operations.js';
import { permitsEntry } from '../policy/operation-authorizer.js';
import { contentMount } from '../storage/content-body.js';
import {
  getCoreStorageClient,
  shutdownAllCoreStorageClients,
} from '../storage/core-write-entry.js';
import { CORE_CALLER, EMPTY_CLOSED_THREADS } from '../storage/storage-caller.js';
import { coreTarget, workspaceTarget } from '../storage/workspace-target.js';
import { arrangeConversationPolicy } from '../test-support/conversation-policy.js';
import { disposeCores, ok, seedTeam, startCore } from '../test-support/core-process.js';
import { dispatchFor, openGoal, patient } from '../test-support/goal-work.js';
import { restrictThread } from '../test-support/governed-change.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import { closeAgents, connectAgent, issueToken } from '../test-support/outside-agent.js';
import {
  askQuestion,
  openWorkers,
  seedWorkers,
  startTask,
  WORKER_AGENT,
  type WorkerSeed,
  workerTurn,
} from '../test-support/outside-host.js';
import {
  readCoreWorkspaceRegistryOffMain,
  workspaceStorageOperations,
} from '../workspace/workspace-storage-operations.js';
import { previewCascadeImpact } from './work-lineage.js';

describe('entryClasses cascade caller & confirmation rules', () => {
  it('admits cascade confirmation only for signed-in humans and blocks model callers from workspace archive/delete', () => {
    const digest = `sha256:${'a'.repeat(64)}`;
    for (const operationId of ['goal.cancel', 'goal.card.cancel', 'workspace.archive'] as const) {
      const policyOperation = OPERATION_METADATA[operationId].policyOperation;
      // Signed-in human session and local user may supply a confirmation digest.
      expect(
        permitsEntry({
          operationId,
          policyOperation,
          input: { confirmCascadeDigest: digest },
          modelRole: null,
          actor: { kind: 'session' },
          principal: 'user:usr_1',
          administrator: false,
          delegated: false,
        })
      ).toBe(true);
      expect(
        permitsEntry({
          operationId,
          policyOperation,
          input: { confirmCascadeDigest: digest },
          modelRole: null,
          actor: { kind: 'local' },
          principal: 'user:usr_1',
          administrator: true,
          delegated: false,
        })
      ).toBe(true);

      // User Token and server-admin Token over plain HTTP MUST NOT confirm (A3).
      for (const tokenScope of ['user', 'server-admin'] as const) {
        expect(
          permitsEntry({
            operationId,
            policyOperation,
            input: { confirmCascadeDigest: digest },
            modelRole: null,
            actor: { kind: 'token', tokenScope },
            principal: 'user:usr_1',
            administrator: tokenScope === 'server-admin',
            delegated: tokenScope === 'server-admin',
          })
        ).toBe(false);
      }

      // Every model role (Assistant / remote MCP 'other', 'worker', 'coordinator') MUST NOT confirm (B4).
      for (const modelRole of ['other', 'worker', 'coordinator'] as const) {
        expect(
          permitsEntry({
            operationId,
            policyOperation,
            input: { confirmCascadeDigest: digest },
            modelRole,
            actor: modelRole === 'other' ? { kind: 'session' } : null,
            principal: 'agent:test',
            administrator: false,
            delegated: false,
          })
        ).toBe(false);
      }
    }

    // Model callers are ALWAYS refused on workspace.archive and workspace.delete, even without confirmation.
    for (const operationId of ['workspace.archive', 'workspace.delete'] as const) {
      const policyOperation = OPERATION_METADATA[operationId].policyOperation;
      for (const modelRole of ['other', 'worker', 'coordinator'] as const) {
        expect(
          permitsEntry({
            operationId,
            policyOperation,
            input: {},
            modelRole,
            actor: modelRole === 'other' ? { kind: 'session' } : null,
            principal: 'agent:test',
            administrator: false,
            delegated: false,
          })
        ).toBe(false);
      }
    }

    // A User Token without confirmation is admitted on workspace.archive (idle allowed; running work checked at command).
    expect(
      permitsEntry({
        operationId: 'workspace.archive',
        policyOperation: OPERATION_METADATA['workspace.archive'].policyOperation,
        input: {},
        modelRole: null,
        actor: { kind: 'token', tokenScope: 'user' },
        principal: 'user:usr_1',
        administrator: false,
        delegated: false,
      })
    ).toBe(true);
  });
});

describe('#978 Cascade blast-radius contract', () => {
  let provider: ModelProvider;
  let seed: WorkerSeed;

  beforeAll(async () => {
    provider = await startModelProvider();
    seed = await seedWorkers(provider);
    await arrangeConversationPolicy(seed.team.dataRoot, seed.team.administrator.userId);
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
    let releaseWorker = (): void => undefined;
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

    // B6: thread.archive stops no running Turn and cancels no Goal; preview lists ONLY
    // the Thread itself and the pending requests that `planCloseout` closes out.
    expect(threadPreview).toMatchObject({
      workspaceId,
      action: 'thread.archive',
      confirmationRequired: false,
      affected: {
        hasRunningDescendants: false,
        runningCount: 0,
        goals: [],
        cards: [],
        tasks: [],
        threads: [expect.objectContaining({ threadId: task.threadId, running: false })],
        turns: [],
        workers: [],
        pendingRequests: [expect.objectContaining({ threadId: task.threadId })],
      },
    });

    // Stop (turn.interrupt) ends only its own Turn and has no cascade preview action.
    const stopPreviewRefused = await core.call(
      'work.cascade-preview',
      { workspaceId, action: 'turn.interrupt', threadId: task.threadId, turnId: task.turnId },
      owner.session
    );
    expect(stopPreviewRefused.status).toBe(400);

    // Workspace archive preview includes the running work and NEVER leaks member's private thread.
    // Because member's private thread is idle (no stopping Turn, Worker, Task, card, Goal, or
    // open request), hiddenWorkNotice MUST be absent (N5-A1).
    const wsPreview = ok(
      await core.call(
        'work.cascade-preview',
        { workspaceId, action: 'workspace.archive' },
        owner.session
      )
    );
    expect(wsPreview.affected.hasRunningDescendants).toBe(true);
    expect(wsPreview.affected.workers).toEqual([
      expect.objectContaining({ threadId: task.threadId, turnId: task.turnId, running: true }),
    ]);
    expect(wsPreview.affected.hiddenWorkNotice).toBeUndefined();
    expect(
      wsPreview.affected.threads.some(
        (t: { threadId: string }) => t.threadId === memberPrivateThread.id
      )
    ).toBe(false);

    // Unconfirmed workspace.archive with running Turn is refused 409 in W4 (A4), leaves Workspace active,
    // uses the #1050 wording ("Stop that running work first and archive then"), and matches preview exactly.
    const beforeWsList = ok(await core.call('workspace.list', {}, owner.session)).items;
    const beforeWsEntry = beforeWsList.find(
      (row: { workspace: { id: string } }) => row.workspace.id === workspaceId
    );
    const wsReq1 = randomUUID();
    const refusedWsArchive = await core.call(
      'workspace.archive',
      { workspaceId },
      owner.session,
      wsReq1
    );
    expect(refusedWsArchive.status).toBe(409);
    expect(refusedWsArchive.body.code).toBe('cascade_confirmation_required');
    expect(refusedWsArchive.body.message).toContain(
      'Stop that running work first and archive then'
    );
    expect(refusedWsArchive.body.message).not.toContain('Confirm in OpenKit');
    expect(refusedWsArchive.body.message).not.toContain('Member secret notes');
    expect(refusedWsArchive.body.details.affected).toEqual(wsPreview.affected);
    expect(refusedWsArchive.body.details.confirmationDigest).toBe(wsPreview.confirmationDigest);

    // Workspace MUST remain active with unchanged registryRevision after W4 refusal (A4).
    const afterWsList = ok(await core.call('workspace.list', {}, owner.session)).items;
    const afterWsEntry = afterWsList.find(
      (row: { workspace: { id: string } }) => row.workspace.id === workspaceId
    );
    expect(afterWsEntry.workspace.status).toBe('active');
    expect(afterWsEntry.registryRevision).toBe(beforeWsEntry.registryRevision);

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
    releaseWorker();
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
    // Hold the Coordinator's first model answer so its Turn stays running across preview and cancel.
    const goalReq = randomUUID();
    const expectedGoalId = `g_${goalReq}`;
    const previousAnswer = provider.answer;
    let coordinatorAtModel = (): void => undefined;
    const coordinatorRunning = new Promise<void>((resolve) => {
      coordinatorAtModel = resolve;
    });
    provider.answer = (request) => {
      if (request.raw.includes(expectedGoalId)) {
        coordinatorAtModel();
        return { text: 'Planning goal...', hold: true };
      }
      return previousAnswer(request);
    };
    let goalId: string;
    let goalThreadId: string;
    try {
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
      goalId = createdGoal.goal.goalId;
      goalThreadId = createdGoal.goal.threadId;
      expect(goalId).toBe(expectedGoalId);
      await coordinatorRunning;

      const cardReq = randomUUID();
      const withCard = ok(
        await core.call(
          'goal.card.create',
          {
            workspaceId,
            threadId: goalThreadId,
            goalId,
            description: 'Verify cascade preview',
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
      expect(goalPreview.affected.hasRunningDescendants).toBe(true);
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
            confirmCascadeDigest: goalPreview.confirmationDigest,
          },
          owner.session,
          cancelGoalReq
        )
      );
      expect(cancelledGoal.affected).toMatchObject({
        goals: [expect.objectContaining({ goalId })],
        cards: [expect.objectContaining({ cardId })],
      });
    } finally {
      provider.answer = previousAnswer;
      provider.settle('complete');
    }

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
        { workspaceId: secondWs.id },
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

  it('refuses a User Token confirming with a matching digest over plain HTTP while accepting the same digest from a signed-in session', async () => {
    const { core, host } = await openWorkers(seed);
    const { workspaceId, owner, administrator } = seed.team;

    const { token } = ok(
      await core.call(
        'token.create',
        {
          scope: 'user',
          ownerUserId: owner.userId,
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        },
        administrator.session
      )
    );
    const ownerToken = { authorization: `Bearer ${token as string}` };

    // Idle Workspace archive by a User Token without confirmation is allowed (A3).
    const idleWs = ok(
      await core.call('workspace.create', { name: 'Idle token ws' }, owner.session)
    );
    const idleArchive = ok(
      await core.call('workspace.archive', { workspaceId: idleWs.id }, ownerToken, randomUUID())
    );
    expect(idleArchive.state).toBe('archived');

    // Start running work in `workspaceId` and read the live confirmation digest.
    let releaseWorker = (): void => undefined;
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

    let wsPreview: Awaited<ReturnType<typeof ok>> | null = null;
    await expect
      .poll(
        async () => {
          wsPreview = ok(
            await core.call(
              'work.cascade-preview',
              { workspaceId, action: 'workspace.archive' },
              owner.session
            )
          );
          return (
            wsPreview.affected.hasRunningDescendants &&
            wsPreview.affected.pendingRequests.length === 1
          );
        },
        { timeout: 15_000, interval: 100 }
      )
      .toBe(true);
    const digest = wsPreview!.confirmationDigest as string;
    expect(digest).toMatch(/^sha256:[0-9a-f]{64}$/);

    // 1. User Token without confirmation is refused 409 when running work exists.
    const tokenNoConfirm = await core.call(
      'workspace.archive',
      { workspaceId },
      ownerToken,
      randomUUID()
    );
    expect(tokenNoConfirm.status).toBe(409);
    expect(tokenNoConfirm.body.code).toBe('cascade_confirmation_required');

    // 2. User Token WITH the exact matching digest is STILL refused 403 by entryClasses (human only, A3).
    const tokenWithDigest = await core.call(
      'workspace.archive',
      { workspaceId, confirmCascadeDigest: digest },
      ownerToken,
      randomUUID()
    );
    expect(tokenWithDigest.status).toBe(403);

    releaseWorker();

    // 3. Same A3 proof on goal.cancel: User Token with the exact matching digest is refused 403,
    // while a signed-in human session with that exact SAME digest succeeds!
    // Hold the Coordinator's first model answer so its Turn is running through every check below.
    const createGoalReq = randomUUID();
    const expectedGoalId = `g_${createGoalReq}`;
    const previousAnswer = provider.answer;
    let coordinatorAtModel = (): void => undefined;
    const coordinatorRunning = new Promise<void>((resolve) => {
      coordinatorAtModel = resolve;
    });
    provider.answer = (request) => {
      if (request.raw.includes(expectedGoalId)) {
        coordinatorAtModel();
        return { text: 'Planning goal...', hold: true };
      }
      return previousAnswer(request);
    };
    try {
      const createdGoal = ok(
        await core.call(
          'goal.create',
          {
            workspaceId,
            intent: 'Verify human-only cascade confirmation',
            requestId: createGoalReq,
          },
          owner.session,
          createGoalReq
        )
      );
      const goalId = createdGoal.goal.goalId as string;
      const goalThreadId = createdGoal.goal.threadId as string;
      expect(goalId).toBe(expectedGoalId);
      await coordinatorRunning;
      const goalPreview = ok(
        await core.call(
          'work.cascade-preview',
          { workspaceId, action: 'goal.cancel', threadId: goalThreadId, goalId },
          owner.session
        )
      );
      expect(goalPreview.affected.hasRunningDescendants).toBe(true);
      const goalDigest = goalPreview.confirmationDigest as string;

      const tokenNoConfirmReq = randomUUID();
      const tokenGoalNoConfirm = await core.call(
        'goal.cancel',
        {
          workspaceId,
          threadId: goalThreadId,
          goalId,
          expectedRevision: createdGoal.goal.changeRevision,
          reason: 'Token cancel without confirm',
          requestId: tokenNoConfirmReq,
        },
        ownerToken,
        tokenNoConfirmReq
      );
      expect(tokenGoalNoConfirm.status).toBe(409);
      expect(tokenGoalNoConfirm.body.code).toBe('cascade_confirmation_required');

      const tokenWithDigestReq = randomUUID();
      const tokenGoalWithDigest = await core.call(
        'goal.cancel',
        {
          workspaceId,
          threadId: goalThreadId,
          goalId,
          expectedRevision: createdGoal.goal.changeRevision,
          reason: 'Token forged confirm',
          requestId: tokenWithDigestReq,
          confirmCascadeDigest: goalDigest,
        },
        ownerToken,
        tokenWithDigestReq
      );
      expect(tokenGoalWithDigest.status).toBe(403);

      const sessionCancelReq = randomUUID();
      const sessionGoalWithDigest = ok(
        await core.call(
          'goal.cancel',
          {
            workspaceId,
            threadId: goalThreadId,
            goalId,
            expectedRevision: createdGoal.goal.changeRevision,
            reason: 'Human confirmed cancel',
            requestId: sessionCancelReq,
            confirmCascadeDigest: goalDigest,
          },
          owner.session,
          sessionCancelReq
        )
      );
      expect(sessionGoalWithDigest.affected.hasRunningDescendants).toBe(true);
      expect(sessionGoalWithDigest.affected.goals).toEqual([
        expect.objectContaining({ goalId, threadId: goalThreadId }),
      ]);
    } finally {
      provider.answer = previousAnswer;
      provider.settle('complete');
    }
  }, 120_000);

  it('allows a Goal Coordinator to cancel a card with a running Task on its own Goal without confirmation and refuses a remote MCP agent calling goal.cancel while work runs', async () => {
    let cancelCardNow = false;
    let coordinatorCancelResult: unknown = null;
    const goal = await openGoal(seed, provider, (view) => {
      const { record, results } = view;
      if (record.tasks.length === 0 && results.length === 0) {
        return dispatchFor(record, 'Hold work until cancelled.');
      }
      if (cancelCardNow && results.length === 0) {
        const activeCard = record.cards.find(
          (c: { disposition: string; stopping?: unknown }) =>
            c.disposition === 'selected' && !c.stopping
        );
        if (activeCard) {
          return {
            toolCalls: [
              {
                name: 'goal_card_cancel',
                arguments: {
                  cardId: activeCard.cardId,
                  expectedRevision: activeCard.revision,
                  reason: 'Coordinator cancelling running card inside own Goal.',
                },
              },
            ],
          };
        }
      }
      if (cancelCardNow && results.length > 0) {
        coordinatorCancelResult = results[0];
        return { text: 'Card cancelled.' };
      }
      return { text: 'Waiting on running task.' };
    });

    try {
      // Permit structural board edits explicitly. The separate cascade check still applies.
      const { goal: initial } = await goal.read();
      const configured = ok(
        await goal.call('goal.settings.update', {
          ...goal.address,
          expectedRevision: initial.changeRevision,
          settings: { ...initial.settings, approvalPolicy: { boardChanges: 'coordinator-direct' } },
        })
      );
      expect(configured.goal.settings.approvalPolicy.boardChanges).toBe('coordinator-direct');
      await goal.selectCard();
      // Hold the dispatched Worker alive so the Goal has a running Task.
      const runningWorker = await goal.worker();
      const core = goal.core();
      const { workspaceId, owner, administrator } = seed.team;
      const { goalId, threadId: goalThreadId } = goal.address;
      const before = await goal.read();
      const targetCardId = before.cards[0]!.cardId as string;

      // 1. Remote MCP client (delivery:'model', modelRole:'other') is refused on goal.cancel
      // BOTH without a digest (409 cascade_confirmation_required) AND with a matching digest (403).
      const { token } = await issueToken(core, administrator, owner, {
        scope: 'user',
      });
      const mcpAgent = await connectAgent(core, token);
      const preview = ok(
        await core.call(
          'work.cascade-preview',
          { workspaceId, action: 'goal.cancel', threadId: goalThreadId, goalId },
          owner.session
        )
      );
      expect(preview.affected.hasRunningDescendants).toBe(true);

      const mcpNoDigest = await mcpAgent.call(
        'goal.cancel',
        {
          workspaceId,
          threadId: goalThreadId,
          goalId,
          expectedRevision: before.goal.changeRevision,
          reason: 'Remote MCP cancel without digest',
        },
        randomUUID()
      );
      expect(mcpNoDigest.refused).toBe(true);
      expect(JSON.stringify(mcpNoDigest)).toContain('cascade_confirmation_required');

      const mcpWithDigest = await mcpAgent.call(
        'goal.cancel',
        {
          workspaceId,
          threadId: goalThreadId,
          goalId,
          expectedRevision: before.goal.changeRevision,
          reason: 'Remote MCP forged confirm',
          confirmCascadeDigest: preview.confirmationDigest,
        },
        randomUUID()
      );
      expect(mcpWithDigest.refused).toBe(true);

      // 2. Wake the Goal Coordinator to call goal.card.cancel on its OWN Goal while the Task runs.
      cancelCardNow = true;
      const wakeReq = randomUUID();
      ok(
        await core.call(
          'goal.card.create',
          {
            workspaceId,
            threadId: goalThreadId,
            goalId,
            description: 'Trigger coordinator wake',
            requestId: wakeReq,
          },
          owner.session,
          wakeReq
        )
      );

      await expect.poll(() => coordinatorCancelResult, patient).not.toBeNull();
      expect(coordinatorCancelResult).toMatchObject({
        affected: {
          hasRunningDescendants: true,
          cards: [expect.objectContaining({ cardId: targetCardId })],
        },
      });
      const latest = await goal.read();
      const card = latest.cards.find((c: { cardId: string }) => c.cardId === targetCardId);
      expect(Boolean(card?.stopping || card?.disposition === 'cut')).toBe(true);
      // Release the worker cleanly before teardown.
      await runningWorker.finish().catch(() => {});
    } finally {
      await closeAgents();
    }
  }, 120_000);

  it('enforces stale-digest refusal in-tx for workspace.archive and goal.cancel, and hides private running work while counting only visible items', async () => {
    const { core, host } = await openWorkers(seed);
    const { workspaceId, owner, member } = seed.team;

    // 1. Start a visible running Worker Turn and capture the Workspace archive digest while ONLY it runs.
    let releaseFirst = (): void => undefined;
    const holdFirst = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    host.worker = async (turn) => {
      await turn.start();
      await holdFirst;
      await turn.finish();
    };
    const plainTask = await startTask(core, workspaceId, owner);
    await workerTurn(host, plainTask);

    // Capture the Workspace archive digest while ONLY `plainTask` is running.
    const wsPreviewBefore = ok(
      await core.call(
        'work.cascade-preview',
        { workspaceId, action: 'workspace.archive' },
        owner.session
      )
    );
    expect(wsPreviewBefore.confirmationRequired).toBe(true);
    expect(wsPreviewBefore.affected.runningCount).toBe(1);
    expect(wsPreviewBefore.affected.hiddenWorkNotice).toBeUndefined();

    // 2. Start a SECOND running Turn inside a PRIVATE Thread owned by `member` (A5).
    const secretTitle = 'Top secret quarterly plan';
    const privateThread = ok(
      await core.call(
        'thread.create',
        { workspaceId, name: secretTitle, visibility: 'private' },
        member.session
      )
    );
    // Hold the Assistant response so the private Thread has a real running Turn.
    const previousAnswer = provider.answer;
    provider.answer = () => ({ text: 'Drafting secret plan...', hold: true });
    const targets = ok(
      await core.call(
        'conversation.targets',
        { workspaceId, threadId: privateThread.id },
        member.session
      )
    );
    const assistantTarget = targets.targets.find((t: { kind: string }) => t.kind === 'assistant');
    expect(assistantTarget).toBeDefined();
    const privateSubmit = core.call(
      'conversation.submit',
      {
        workspaceId,
        threadId: privateThread.id,
        targetRef: assistantTarget.targetRef,
        input: 'Draft the secret plan.',
        artifactRefs: [],
      },
      member.session,
      randomUUID()
    );
    // Attach rejection handler immediately so teardown never leaks an unhandled fetch rejection.
    privateSubmit.catch(() => {});
    try {
      // Wait until the Assistant Turn inside the private Thread is actively held in provider.
      await expect
        .poll(() => provider.waiting(), { timeout: 15_000, interval: 100 })
        .toBeGreaterThanOrEqual(1);

      // Verify the private Turn changed the unfiltered confirmationDigest.
      let wsPreviewWithPrivate: Awaited<ReturnType<typeof ok>> | null = null;
      await expect
        .poll(
          async () => {
            wsPreviewWithPrivate = ok(
              await core.call(
                'work.cascade-preview',
                { workspaceId, action: 'workspace.archive' },
                owner.session
              )
            );
            return wsPreviewWithPrivate.confirmationDigest !== wsPreviewBefore.confirmationDigest;
          },
          { timeout: 15_000, interval: 100 }
        )
        .toBe(true);

      // A5 checks on owner's preview:
      // - Private Thread title/id/Turn NEVER appear.
      // - runningCount counts ONLY visible work (1, NOT 2!).
      // - hiddenWorkNotice is present and names no person, title, id, or number.
      expect(JSON.stringify(wsPreviewWithPrivate!.affected)).not.toContain(secretTitle);
      expect(JSON.stringify(wsPreviewWithPrivate!.affected)).not.toContain(privateThread.id);
      expect(wsPreviewWithPrivate!.affected.runningCount).toBe(1);
      expect(wsPreviewWithPrivate!.affected.totalAffectedCount).toBe(
        wsPreviewBefore.affected.totalAffectedCount
      );
      expect(wsPreviewWithPrivate!.affected.hiddenWorkNotice).toBe(
        'Other work that you cannot view will also be stopped.'
      );
      expect(wsPreviewWithPrivate!.confirmationRequired).toBe(true);

      // 3. Stale digest (from before private Turn started) is REFUSED atomically in W4 (A4 + N3),
      // leaving Workspace active and registryRevision unchanged.
      const regBefore = ok(await core.call('workspace.list', {}, owner.session)).items.find(
        (row: { workspace: { id: string } }) => row.workspace.id === workspaceId
      );
      const staleArchive = await core.call(
        'workspace.archive',
        { workspaceId, confirmCascadeDigest: wsPreviewBefore.confirmationDigest },
        owner.session,
        randomUUID()
      );
      expect(staleArchive.status).toBe(409);
      expect(staleArchive.body.code).toBe('cascade_confirmation_required');
      expect(staleArchive.body.message).toContain('1 running item');
      expect(staleArchive.body.message).toContain(
        'Other work that you cannot view will also be stopped.'
      );
      expect(staleArchive.body.message).toContain('Stop that running work first and archive then');
      expect(staleArchive.body.message).not.toContain(secretTitle);
      expect(staleArchive.body.details.affected).toEqual(wsPreviewWithPrivate!.affected);
      expect(staleArchive.body.details.confirmationDigest).toBe(
        wsPreviewWithPrivate!.confirmationDigest
      );
      const regAfterStale = ok(await core.call('workspace.list', {}, owner.session)).items.find(
        (row: { workspace: { id: string } }) => row.workspace.id === workspaceId
      );
      expect(regAfterStale.workspace.status).toBe('active');
      expect(regAfterStale.registryRevision).toBe(regBefore.registryRevision);

      // 4. Stop the visible Worker so ONLY hidden work runs:
      // owner sees runningCount: 0, totalAffectedCount excludes private work,
      // YET confirmationRequired is STILL true and hiddenWorkNotice is shown!
      releaseFirst();
      await expect
        .poll(
          async () =>
            ok(
              await core.call(
                'turn.read',
                { workspaceId, threadId: plainTask.threadId, turnId: plainTask.turnId },
                owner.session
              )
            ).completedAt,
          { timeout: 15_000, interval: 100 }
        )
        .toBeTruthy();

      const onlyHiddenPreview = ok(
        await core.call(
          'work.cascade-preview',
          { workspaceId, action: 'workspace.archive' },
          owner.session
        )
      );
      expect(onlyHiddenPreview.confirmationRequired).toBe(true);
      expect(onlyHiddenPreview.affected.runningCount).toBe(0);
      expect(onlyHiddenPreview.affected.hasRunningDescendants).toBe(true);
      expect(onlyHiddenPreview.affected.hiddenWorkNotice).toBe(
        'Other work that you cannot view will also be stopped.'
      );

      const hiddenOnlyRefusal = await core.call(
        'workspace.archive',
        { workspaceId },
        owner.session,
        randomUUID()
      );
      expect(hiddenOnlyRefusal.status).toBe(409);
      expect(hiddenOnlyRefusal.body.code).toBe('cascade_confirmation_required');
      expect(hiddenOnlyRefusal.body.message).not.toMatch(/\d/);
      expect(hiddenOnlyRefusal.body.message).toContain(
        'Other work that you cannot view will also be stopped.'
      );
      expect(hiddenOnlyRefusal.body.details.affected).toEqual(onlyHiddenPreview.affected);

      // 5. Stale digest on goal.cancel is refused atomically inside the Goal transaction (N3),
      // and idempotent replay of the successful cancel omits `affected`.
      const goalCreateReq = randomUUID();
      const goalCreated = ok(
        await core.call(
          'goal.create',
          { workspaceId, intent: 'Test stale goal digest', requestId: goalCreateReq },
          owner.session,
          goalCreateReq
        )
      );
      const gId = goalCreated.goal.goalId as string;
      const gThreadId = goalCreated.goal.threadId as string;
      const gPreview1 = ok(
        await core.call(
          'work.cascade-preview',
          { workspaceId, action: 'goal.cancel', threadId: gThreadId, goalId: gId },
          owner.session
        )
      );
      // Create a card to change the blast radius after the first preview.
      const cardReq = randomUUID();
      const withCard = ok(
        await core.call(
          'goal.card.create',
          {
            workspaceId,
            threadId: gThreadId,
            goalId: gId,
            description: 'Added after preview',
            requestId: cardReq,
          },
          owner.session,
          cardReq
        )
      );
      // Hold Coordinator running so goal.cancel unconditionally requires confirmation (N5-B3).
      let gPreview2 = ok(
        await core.call(
          'work.cascade-preview',
          { workspaceId, action: 'goal.cancel', threadId: gThreadId, goalId: gId },
          owner.session
        )
      );
      await expect
        .poll(async () => {
          gPreview2 = ok(
            await core.call(
              'work.cascade-preview',
              { workspaceId, action: 'goal.cancel', threadId: gThreadId, goalId: gId },
              owner.session
            )
          );
          return gPreview2.confirmationRequired;
        }, patient)
        .toBe(true);
      expect(gPreview2.confirmationRequired).toBe(true);
      expect(gPreview2.confirmationDigest).not.toBe(gPreview1.confirmationDigest);
      const staleReqId = randomUUID();
      const staleGoalCancel = await core.call(
        'goal.cancel',
        {
          workspaceId,
          threadId: gThreadId,
          goalId: gId,
          expectedRevision: withCard.goal.changeRevision,
          reason: 'Stale digest',
          requestId: staleReqId,
          confirmCascadeDigest: gPreview1.confirmationDigest,
        },
        owner.session,
        staleReqId
      );
      expect(staleGoalCancel.status).toBe(409);
      expect(staleGoalCancel.body.code).toBe('cascade_confirmation_required');
      expect(staleGoalCancel.body.details.confirmationDigest).toBe(gPreview2.confirmationDigest);

      const goalCancelReqId = randomUUID();
      const confirmedGoalCancel = ok(
        await core.call(
          'goal.cancel',
          {
            workspaceId,
            threadId: gThreadId,
            goalId: gId,
            expectedRevision: withCard.goal.changeRevision,
            reason: 'Fresh digest',
            requestId: goalCancelReqId,
            confirmCascadeDigest: gPreview2.confirmationDigest,
          },
          owner.session,
          goalCancelReqId
        )
      );
      expect(confirmedGoalCancel.affected).toEqual(gPreview2.affected);

      // Replay of the exact same goal.cancel requestId omits `affected` (Note C).
      const replayedGoalCancel = ok(
        await core.call(
          'goal.cancel',
          {
            workspaceId,
            threadId: gThreadId,
            goalId: gId,
            expectedRevision: withCard.goal.changeRevision,
            reason: 'Fresh digest',
            requestId: goalCancelReqId,
            confirmCascadeDigest: gPreview2.confirmationDigest,
          },
          owner.session,
          goalCancelReqId
        )
      );
      expect(replayedGoalCancel.affected).toBeUndefined();
    } finally {
      // Release the held assistant cleanly before teardown.
      provider.answer = previousAnswer;
      provider.settle('complete');
      await privateSubmit.catch(() => {});
    }
  }, 120_000);

  it('hides a Goal Task Thread closed by a resource Policy while keeping goal.cancel confirmationRequired, full digest, visible-only counts, and hiddenWorkNotice', async () => {
    const goal = await openGoal(seed, provider, (view) => {
      const { record, results } = view;
      if (record.tasks.length === 0 && results.length === 0) {
        return dispatchFor(record, 'Secret task objective');
      }
      return { text: 'Dispatched.' };
    });

    await goal.selectCard();
    const runningWorker = await goal.worker();
    const core = goal.core();
    const { workspaceId, owner, member } = seed.team;
    const { goalId, threadId: goalThreadId } = goal.address;
    const taskThreadId = runningWorker.lineage.threadId;

    // Wait until the Coordinator Turn finishes so ONLY the Task Worker is running.
    await expect
      .poll(async () => {
        const preview = ok(
          await core.call(
            'work.cascade-preview',
            { workspaceId, action: 'goal.cancel', threadId: goalThreadId, goalId },
            owner.session
          )
        );
        return preview.affected.runningCount;
      }, patient)
      .toBe(1);

    const ownerPreview = ok(
      await core.call(
        'work.cascade-preview',
        { workspaceId, action: 'goal.cancel', threadId: goalThreadId, goalId },
        owner.session
      )
    );
    expect(ownerPreview.affected.tasks).toHaveLength(1);
    expect(ownerPreview.affected.runningCount).toBe(1);
    expect(ownerPreview.affected.hiddenWorkNotice).toBeUndefined();

    // Close the Task Thread to `member` via a real resource Policy (keeping the Goal Thread open).
    await restrictThread(core, workspaceId, owner, { target: taskThreadId, readers: [owner] });

    const memberPreview = ok(
      await core.call(
        'work.cascade-preview',
        { workspaceId, action: 'goal.cancel', threadId: goalThreadId, goalId },
        member.session
      )
    );
    // A5 on goal.cancel: Task Thread is hidden by name/id AND excluded from visible counts,
    // while confirmationRequired is true, confirmationDigest matches the full unfiltered digest,
    // and hiddenWorkNotice is shown.
    expect(JSON.stringify(memberPreview.affected)).not.toContain(taskThreadId);
    expect(JSON.stringify(memberPreview.affected)).not.toContain('Secret task objective');
    expect(memberPreview.affected.tasks).toEqual([]);
    expect(memberPreview.affected.turns).toEqual([]);
    expect(memberPreview.affected.workers).toEqual([]);
    expect(memberPreview.affected.runningCount).toBe(0);
    const visibleMemberCount =
      memberPreview.affected.goals.length +
      memberPreview.affected.cards.length +
      memberPreview.affected.tasks.length +
      memberPreview.affected.threads.length +
      memberPreview.affected.turns.length +
      memberPreview.affected.workers.length +
      memberPreview.affected.pendingRequests.length;
    expect(memberPreview.affected.totalAffectedCount).toBe(visibleMemberCount);
    expect(memberPreview.affected.totalAffectedCount).toBeLessThan(
      ownerPreview.affected.totalAffectedCount
    );
    expect(
      memberPreview.affected.goals.every((entry: { running: boolean }) => entry.running === false)
    ).toBe(true);
    expect(
      memberPreview.affected.cards.every((entry: { running: boolean }) => entry.running === false)
    ).toBe(true);
    expect(memberPreview.affected.hasRunningDescendants).toBe(true);
    expect(memberPreview.confirmationRequired).toBe(true);
    expect(memberPreview.confirmationDigest).toBe(ownerPreview.confirmationDigest);
    expect(memberPreview.affected.hiddenWorkNotice).toBe(
      'Other work that you cannot view will also be stopped.'
    );

    await runningWorker.finish().catch(() => {});
  }, 120_000);

  it('answers a preview of a hidden target like one of a target that does not exist', async () => {
    const { core } = await openWorkers(seed);
    const { workspaceId, owner, member } = seed.team;
    const { goal } = ok(
      await core.call('goal.create', { workspaceId, intent: 'Write one file' }, owner.session)
    );
    const { goalId, threadId } = goal;
    const plain = ok(
      await core.call(
        'thread.create',
        { workspaceId, name: 'No Goal here', visibility: 'workspace' },
        owner.session
      )
    ).id;
    const preview = async (input: object) => {
      const { status, body } = await core.call(
        'work.cascade-preview',
        { workspaceId, ...input },
        member.session
      );
      return { status, body };
    };
    const cancel = { action: 'goal.cancel', threadId, goalId };
    // Positive control: the same request shows the Goal as long as this person may read its Thread.
    expect((await preview(cancel)).body.affected.goals).toMatchObject([{ goalId }]);
    await restrictThread(core, workspaceId, owner, { target: threadId, readers: [owner] });

    const noThread = allocateEntityId('th');
    const hidden = await preview(cancel);
    expect(hidden).toMatchObject({ status: 404, body: { code: 'not_found' } });
    for (const same of [
      { action: 'goal.cancel', threadId: noThread, goalId: 'goal_that_is_not_there' },
      { action: 'goal.cancel', threadId: plain, goalId: 'goal_that_is_not_there' },
      { action: 'goal.cancel', threadId: plain, goalId },
      { action: 'goal.cancel', threadId: plain },
      { action: 'goal.card.cancel', threadId, goalId, cardId: 'card' },
      { action: 'goal.card.cancel', threadId: plain, cardId: 'card' },
      { action: 'thread.archive', threadId },
      { action: 'thread.archive', threadId: noThread },
    ])
      expect(await preview(same), JSON.stringify(same)).toEqual(hidden);
  }, 120_000);

  it('omits hiddenWorkNotice for an idle private Thread and keeps archive confirmationDigest valid when an idle Thread is created in between', async () => {
    // Part 1 (N5-A1): Idle Workspace with an empty private Thread of another member -> NO hiddenWorkNotice
    // in either preview or the successful 200 archive response.
    const { core: idleCore, host: idleHost } = await openWorkers(seed);
    const { workspaceId, owner, member } = seed.team;
    ok(
      await idleCore.call(
        'thread.create',
        { workspaceId, name: 'Idle private thread', visibility: 'private' },
        member.session
      )
    );
    const idlePreview = ok(
      await idleCore.call(
        'work.cascade-preview',
        { workspaceId, action: 'workspace.archive' },
        owner.session
      )
    );
    expect(idlePreview.confirmationRequired).toBe(false);
    expect(idlePreview.affected.hiddenWorkNotice).toBeUndefined();

    const idleArchived = ok(
      await idleCore.call('workspace.archive', { workspaceId }, owner.session, randomUUID())
    );
    expect(idleArchived.affected.hiddenWorkNotice).toBeUndefined();
    await idleHost.disconnect();
    await idleCore.stop();

    // Part 2 (N5-B2): Running Turn -> preview digest -> member creates an idle private Thread in between ->
    // digest stays identical and confirming with the original digest succeeds (200) with NO hiddenWorkNotice.
    const { core } = await openWorkers(seed);
    const openThread = ok(
      await core.call(
        'thread.create',
        { workspaceId, name: 'Active assistant work', visibility: 'private' },
        owner.session
      )
    );
    const previousAnswer = provider.answer;
    provider.answer = () => ({ text: 'Working...', hold: true });
    const targets = ok(
      await core.call(
        'conversation.targets',
        { workspaceId, threadId: openThread.id },
        owner.session
      )
    );
    const assistantTarget = targets.targets.find((t: { kind: string }) => t.kind === 'assistant');
    expect(assistantTarget).toBeDefined();
    const activeSubmit = core.call(
      'conversation.submit',
      {
        workspaceId,
        threadId: openThread.id,
        targetRef: assistantTarget.targetRef,
        input: 'Keep running while we test archive confirmation.',
        artifactRefs: [],
      },
      owner.session,
      randomUUID()
    );
    activeSubmit.catch(() => {});
    try {
      await expect
        .poll(() => provider.waiting(), { timeout: 15_000, interval: 100 })
        .toBeGreaterThanOrEqual(1);

      const previewBeforeIdleThread = ok(
        await core.call(
          'work.cascade-preview',
          { workspaceId, action: 'workspace.archive' },
          owner.session
        )
      );
      expect(previewBeforeIdleThread.confirmationRequired).toBe(true);
      expect(previewBeforeIdleThread.affected.runningCount).toBe(1);
      expect(previewBeforeIdleThread.affected.hiddenWorkNotice).toBeUndefined();

      // Another member opens a brand-new idle private Thread after the preview.
      ok(
        await core.call(
          'thread.create',
          { workspaceId, name: 'New idle private thread', visibility: 'private' },
          member.session
        )
      );

      const previewAfterIdleThread = ok(
        await core.call(
          'work.cascade-preview',
          { workspaceId, action: 'workspace.archive' },
          owner.session
        )
      );
      expect(previewAfterIdleThread.confirmationDigest).toBe(
        previewBeforeIdleThread.confirmationDigest
      );
      expect(previewAfterIdleThread.affected.hiddenWorkNotice).toBeUndefined();

      const archived = ok(
        await core.call(
          'workspace.archive',
          { workspaceId, confirmCascadeDigest: previewBeforeIdleThread.confirmationDigest },
          owner.session,
          randomUUID()
        )
      );
      expect(archived.affected.hiddenWorkNotice).toBeUndefined();
    } finally {
      provider.answer = previousAnswer;
      provider.settle('complete');
      await activeSubmit.catch(() => {});
    }
  }, 120_000);

  it('reports enabled Automations and connected Channels in Workspace cascade preview (active and archived), omits connectedChannelCount under the digest when Channel storage is unavailable without blocking archive, and refuses stale digests', async () => {
    let { core } = await openWorkers(seed);
    const { workspaceId, administrator, owner, member } = seed.team;
    const previewArchive = async () =>
      ok(
        await core.call(
          'work.cascade-preview',
          { workspaceId, action: 'workspace.archive' },
          owner.session
        )
      );
    const previewDelete = async () =>
      ok(
        await core.call(
          'work.cascade-preview',
          { workspaceId, action: 'workspace.delete' },
          owner.session
        )
      );

    const initialArchive = await previewArchive();
    expect(initialArchive.affected.enabledAutomationCount).toBe(0);
    expect(initialArchive.affected.connectedChannelCount).toBe(0);
    const initialDelete = await previewDelete();
    expect(initialDelete.affected.enabledAutomationCount).toBe(0);
    expect(initialDelete.affected.connectedChannelCount).toBe(0);

    // Paused Automations are excluded and leave the review digest unchanged.
    const scheduleThread = ok(
      await core.call(
        'thread.create',
        { workspaceId, name: 'Automation archive check', visibility: 'workspace' },
        owner.session
      )
    );
    const threadPreview = ok(
      await core.call(
        'work.cascade-preview',
        { workspaceId, action: 'thread.archive', threadId: scheduleThread.id },
        owner.session
      )
    );
    expect(threadPreview.affected.enabledAutomationCount).toBeUndefined();
    expect(threadPreview.affected.connectedChannelCount).toBeUndefined();

    const createdAutomation = ok(
      await core.call(
        'automation.create',
        {
          workspaceId,
          threadId: scheduleThread.id,
          name: 'Weekly digest',
          prompt: 'Summarize the week.',
          intervalSeconds: 86_400,
          agentId: WORKER_AGENT,
        },
        owner.session
      )
    );
    const afterPausedAutomation = await previewArchive();
    expect(afterPausedAutomation.affected.enabledAutomationCount).toBe(0);
    expect(afterPausedAutomation.confirmationDigest).toBe(initialArchive.confirmationDigest);

    // Enabling the Automation raises the count to 1 and changes the confirmation digest.
    ok(
      await core.call(
        'automation.update',
        {
          automationId: createdAutomation.id,
          expectedRevision: createdAutomation.revision,
          status: 'active',
          scheduledAt: new Date(Date.now() + 3_600_000).toISOString(),
        },
        owner.session
      )
    );
    const afterEnabledAutomation = await previewArchive();
    expect(afterEnabledAutomation.affected.enabledAutomationCount).toBe(1);
    expect(afterEnabledAutomation.affected.connectedChannelCount).toBe(0);
    expect(afterEnabledAutomation.confirmationDigest).not.toBe(initialArchive.confirmationDigest);

    // An unconfirmed Channel pair proposal is excluded; confirming it raises the count to 1 and changes the digest.
    const grantOwner = await issueToken(core, administrator, owner, {
      scope: 'workspace',
      workspaceIds: [workspaceId],
    });
    const grantMember = await issueToken(core, administrator, member, {
      scope: 'workspace',
      workspaceIds: [workspaceId],
    });
    const proposed = ok(
      await core.call(
        'channel.pair-propose',
        {
          workspaceId,
          grantId: grantOwner.tokenId,
          peerUserId: member.userId,
          sendLimit: 2,
        },
        owner.session
      )
    );
    const accepted = ok(
      await core.call(
        'channel.pair-accept',
        {
          id: proposed.offer.id,
          binding: proposed.offer.binding,
          workspaceId,
          ownerUserId: owner.userId,
          ownerGrantId: grantOwner.tokenId,
          grantId: grantMember.tokenId,
          sendLimit: 2,
        },
        member.session
      )
    );
    const afterUnconfirmedPair = await previewArchive();
    expect(afterUnconfirmedPair.affected.connectedChannelCount).toBe(0);
    expect(afterUnconfirmedPair.confirmationDigest).toBe(afterEnabledAutomation.confirmationDigest);

    ok(
      await core.call(
        'channel.pair-confirm',
        {
          id: accepted.offer.id,
          binding: accepted.offer.binding,
          workspaceId,
          grantId: grantOwner.tokenId,
          peerUserId: member.userId,
          peerGrantId: grantMember.tokenId,
          sendLimit: 2,
        },
        owner.session
      )
    );
    const afterConfirmedPair = await previewArchive();
    expect(afterConfirmedPair.affected.enabledAutomationCount).toBe(1);
    expect(afterConfirmedPair.affected.connectedChannelCount).toBe(1);
    expect(afterConfirmedPair.confirmationDigest).not.toBe(
      afterEnabledAutomation.confirmationDigest
    );
    const deleteAfterConfirmedPair = await previewDelete();
    expect(deleteAfterConfirmedPair.affected.enabledAutomationCount).toBe(1);
    expect(deleteAfterConfirmedPair.affected.connectedChannelCount).toBe(1);

    // Submitting a stale confirmation digest after Automations or Channels changed is refused 409,
    // even when no Turn or Worker is running, and returns the updated summary and digest.
    const staleArchive = await core.call(
      'workspace.archive',
      { workspaceId, confirmCascadeDigest: afterEnabledAutomation.confirmationDigest },
      owner.session,
      randomUUID()
    );
    expect(staleArchive.status).toBe(409);
    expect(staleArchive.body.code).toBe('cascade_confirmation_required');
    expect(staleArchive.body.message).toContain(
      'Workspace Automations or Channels changed since the preview.'
    );
    expect(staleArchive.body.details.confirmationDigest).toBe(
      afterConfirmedPair.confirmationDigest
    );
    expect(staleArchive.body.details.affected).toMatchObject({
      runningCount: 0,
      enabledAutomationCount: 1,
      connectedChannelCount: 1,
    });
    expect(ok(await core.call('workspace.read', { workspaceId }, owner.session)).status).toBe(
      'active'
    );

    // Unreadable Channel set (here valid channels.json with mismatched messages.jsonl, which the
    // single Channel extension owner refuses) must not block archiving or deleting a Workspace:
    // omit connectedChannelCount while keeping enabledAutomationCount, distinguish unavailable
    // state in confirmationDigest from both 0 and N readable Channels, refuse stale digests, and
    // allow archive once confirmed against the updated summary.
    const channelsDir = join(core.dataRoot, 'server', 'extensions', 'channels');
    const channelsHistoryPath = join(channelsDir, 'messages.jsonl');
    await mkdir(channelsDir, { recursive: true });
    const originalHistory = await readFile(channelsHistoryPath, 'utf8');
    const lines = originalHistory.split('\n');
    const mismatchedHeader = { ...JSON.parse(lines[0]!), set: 'mismatched-channel-set' };
    const mismatchedHistory = [JSON.stringify(mismatchedHeader), ...lines.slice(1)].join('\n');
    try {
      await core.stop();
      // write-time-exception: intentional Channel history set mismatch beside valid channels.json to prove single-owner refusal omits connectedChannelCount without blocking archive
      await writeFile(channelsHistoryPath, mismatchedHistory);
      core = await startCore({ dataRoot: core.dataRoot, mode: 'server', identified: true });

      const damagedList = await core.call('channel.list', {}, owner.session);
      expect(damagedList.status).toBe(503);

      const unreadableArchivePreview = await previewArchive();
      expect(unreadableArchivePreview.affected.enabledAutomationCount).toBe(1);
      expect(unreadableArchivePreview.affected.connectedChannelCount).toBeUndefined();
      expect('connectedChannelCount' in unreadableArchivePreview.affected).toBe(false);
      expect(unreadableArchivePreview.confirmationDigest).not.toBe(
        afterConfirmedPair.confirmationDigest
      );
      expect(unreadableArchivePreview.confirmationDigest).not.toBe(
        afterEnabledAutomation.confirmationDigest
      );
      const unreadableDeletePreview = await previewDelete();
      expect(unreadableDeletePreview.affected.enabledAutomationCount).toBe(1);
      expect(unreadableDeletePreview.affected.connectedChannelCount).toBeUndefined();
      expect('connectedChannelCount' in unreadableDeletePreview.affected).toBe(false);
      expect(unreadableDeletePreview.confirmationDigest).not.toBe(
        deleteAfterConfirmedPair.confirmationDigest
      );

      // Submitting a digest reviewed before Channel storage became unavailable is still refused
      // 409 with the updated summary and digest.
      const staleUnreadableArchive = await core.call(
        'workspace.archive',
        { workspaceId, confirmCascadeDigest: afterConfirmedPair.confirmationDigest },
        owner.session,
        randomUUID()
      );
      expect(staleUnreadableArchive.status).toBe(409);
      expect(staleUnreadableArchive.body.code).toBe('cascade_confirmation_required');
      expect(staleUnreadableArchive.body.details.confirmationDigest).toBe(
        unreadableArchivePreview.confirmationDigest
      );
      expect(staleUnreadableArchive.body.details.affected.enabledAutomationCount).toBe(1);
      expect(staleUnreadableArchive.body.details.affected.connectedChannelCount).toBeUndefined();
      expect(ok(await core.call('workspace.read', { workspaceId }, owner.session)).status).toBe(
        'active'
      );

      // Confirming with the unavailable-state digest archives the Workspace instead of blocking it.
      const confirmedArchive = ok(
        await core.call(
          'workspace.archive',
          { workspaceId, confirmCascadeDigest: unreadableArchivePreview.confirmationDigest },
          owner.session,
          randomUUID()
        )
      );
      expect(confirmedArchive.state).toBe('archived');
      expect(confirmedArchive.affected.enabledAutomationCount).toBe(1);
      expect(confirmedArchive.affected.connectedChannelCount).toBeUndefined();

      // Reopen page contract: work.cascade-preview on an ALREADY ARCHIVED Workspace still reports
      // enabled Automations (and omits connectedChannelCount while Channel storage is unavailable).
      expect(ok(await core.call('workspace.read', { workspaceId }, owner.session)).status).toBe(
        'archived'
      );
      const archivedUnreadablePreview = await previewArchive();
      expect(archivedUnreadablePreview.affected.enabledAutomationCount).toBe(1);
      expect(archivedUnreadablePreview.affected.connectedChannelCount).toBeUndefined();
    } finally {
      await core.stop();
      // write-time-exception: restore original Channel history after intentional set-mismatch check
      await writeFile(channelsHistoryPath, originalHistory);
    }

    // With Channel storage valid again, work.cascade-preview on the ALREADY ARCHIVED Workspace
    // reports both enabled Automations and connected Channels for Reopen and Delete.
    core = await startCore({ dataRoot: core.dataRoot, mode: 'server', identified: true });
    const archivedReadablePreview = await previewArchive();
    expect(archivedReadablePreview.affected.enabledAutomationCount).toBe(1);
    expect(archivedReadablePreview.affected.connectedChannelCount).toBe(1);
    const archivedDeletePreview = await previewDelete();
    expect(archivedDeletePreview.affected.enabledAutomationCount).toBe(1);
    expect(archivedDeletePreview.affected.connectedChannelCount).toBe(1);
  }, 120_000);
});

describe('storage-level cascade authority and transaction affected projection', () => {
  it('refuses missing modelRole on W4 archive, goal.cancel, and goal.card.cancel; blocks a foreign-Goal Coordinator; and returns affected directly from Goal write transactions', async () => {
    const team = await seedTeam();
    const { dataRoot, workspaceId, owner } = team;
    const caller = {
      kind: 'user' as const,
      userId: owner.userId,
      isDeploymentAdministrator: true,
      closed: EMPTY_CLOSED_THREADS,
    };
    const actor = { kind: 'session' as const, userId: owner.userId };
    const client = getCoreStorageClient(dataRoot);
    try {
      const wsTarget = await workspaceTarget(dataRoot, workspaceId, { access: 'write' });
      const core = coreTarget(dataRoot);

      // 1. W4 workspace.lifecycle.archive-commit refuses when modelRole is omitted (invalid_request).
      const regBefore = await readCoreWorkspaceRegistryOffMain(dataRoot, {
        kind: 'registry',
        workspaceId,
      });
      if (regBefore.kind !== 'registry' || !regBefore.record) throw new Error('Missing registry');
      await expect(
        client.withWorkspaceFreeze(workspaceId, () =>
          client.write(core, workspaceStorageOperations.ops.lifecycleArchiveCommit, {
            caller,
            commit: {
              dataRoot,
              workspaceId,
              edgeId: 'W4',
              expectedRegistryRevision: regBefore.record!.registryRevision,
              requestId: randomUUID(),
            },
          })
        )
      ).rejects.toMatchObject({ code: 'invalid_request' });

      // 2. Create Goal A and Goal B with a card on Goal B.
      const goalAReq = randomUUID();
      const goalA = (
        await client.write(wsTarget, goalOperations.ops['goal.create'], {
          workspaceId,
          caller,
          actor,
          operation: 'goal.create',
          intent: 'Goal A scope',
          requestId: goalAReq,
        })
      ).value;
      const goalBReq = randomUUID();
      const goalB = (
        await client.write(wsTarget, goalOperations.ops['goal.create'], {
          workspaceId,
          caller,
          actor,
          operation: 'goal.create',
          intent: 'Goal B scope',
          requestId: goalBReq,
        })
      ).value;
      const cardBReq = randomUUID();
      const goalBWithCard = (
        await client.write(wsTarget, goalOperations.ops['goal.card.create'], {
          workspaceId,
          caller,
          actor,
          operation: 'goal.card.create',
          threadId: goalB.goal!.threadId,
          goalId: goalB.goal!.goalId,
          description: 'Goal B card',
          boardOrder: 1,
          requestId: cardBReq,
        })
      ).value;
      const cardB = goalBWithCard.cards[0]!;

      // 3. history.goal.card.cancel and history.goal.cancel refuse when modelRole is omitted.
      await expect(
        client.write(wsTarget, goalOperations.ops['goal.card.cancel'], {
          workspaceId,
          caller,
          actor,
          operation: 'goal.card.cancel',
          threadId: goalB.goal!.threadId,
          goalId: goalB.goal!.goalId,
          cardId: cardB.cardId,
          expectedRevision: cardB.revision,
          reason: 'Missing modelRole',
          requestId: randomUUID(),
        } as never)
      ).rejects.toMatchObject({ code: 'invalid_request' });

      await expect(
        client.write(wsTarget, goalOperations.ops['goal.cancel'], {
          workspaceId,
          caller,
          actor,
          operation: 'goal.cancel',
          threadId: goalA.goal!.threadId,
          goalId: goalA.goal!.goalId,
          expectedRevision: goalA.goal!.changeRevision,
          reason: 'Missing modelRole',
          requestId: randomUUID(),
        } as never)
      ).rejects.toMatchObject({ code: 'invalid_request' });

      // 4. Wake a REAL running Coordinator Turn on Goal A, and prove it is refused (forbidden)
      // when trying to cancel Goal B's card directly at history.goal.card.cancel.
      const goalACoordTurnId = (
        await client.write(wsTarget, goalWakeOperations.ops.wake, {
          owner: { kind: 'workspace', workspaceId },
          caller: CORE_CALLER,
          goalId: goalA.goal!.goalId,
          contentRoot: contentMount(dataRoot, { kind: 'workspace', workspaceId }).root,
          captureCoverage: { scope: 'server', value: 'off' },
        })
      ).value;
      expect(goalACoordTurnId).toBeTruthy();

      await expect(
        client.write(wsTarget, goalOperations.ops['goal.card.cancel'], {
          workspaceId,
          caller,
          actor,
          operation: 'goal.card.cancel',
          threadId: goalB.goal!.threadId,
          goalId: goalB.goal!.goalId,
          cardId: cardB.cardId,
          expectedRevision: cardB.revision,
          reason: 'Foreign Coordinator attempt',
          requestId: randomUUID(),
          modelRole: 'coordinator',
          coordinatorTurnId: goalACoordTurnId!,
        })
      ).rejects.toMatchObject({ code: 'forbidden' });

      // 5. N5-B1: history.goal.card.cancel and history.goal.cancel return `affected` directly from
      // their own write transaction (and omit `affected` on idempotent replay).
      const cardCancelReq = randomUUID();
      const cardCancelWrite = await client.write(wsTarget, goalOperations.ops['goal.card.cancel'], {
        workspaceId,
        caller,
        actor,
        operation: 'goal.card.cancel',
        threadId: goalB.goal!.threadId,
        goalId: goalB.goal!.goalId,
        cardId: cardB.cardId,
        expectedRevision: cardB.revision,
        reason: 'Direct storage card cancel',
        requestId: cardCancelReq,
        modelRole: null,
      });
      expect(cardCancelWrite.replayed).toBe(false);
      expect(cardCancelWrite.value.affected).toMatchObject({
        cards: [{ cardId: cardB.cardId, description: 'Goal B card' }],
      });

      const cardCancelReplay = await client.write(
        wsTarget,
        goalOperations.ops['goal.card.cancel'],
        {
          workspaceId,
          caller,
          actor,
          operation: 'goal.card.cancel',
          threadId: goalB.goal!.threadId,
          goalId: goalB.goal!.goalId,
          cardId: cardB.cardId,
          expectedRevision: cardB.revision,
          reason: 'Direct storage card cancel',
          requestId: cardCancelReq,
          modelRole: null,
        }
      );
      expect(cardCancelReplay.replayed).toBe(true);
      expect(cardCancelReplay.value.affected).toBeUndefined();

      // Goal A currently has its running Coordinator Turn (goalACoordTurnId), so goal.cancel
      // refuses without a digest and returns the exact running Coordinator Turn in `affected` on confirm.
      const goalAPreview = await previewCascadeImpact(
        dataRoot,
        {
          workspaceId,
          action: 'goal.cancel',
          threadId: goalA.goal!.threadId,
          goalId: goalA.goal!.goalId,
        },
        caller
      );
      expect(goalAPreview.confirmationRequired).toBe(true);
      await expect(
        client.write(wsTarget, goalOperations.ops['goal.cancel'], {
          workspaceId,
          caller,
          actor,
          operation: 'goal.cancel',
          threadId: goalA.goal!.threadId,
          goalId: goalA.goal!.goalId,
          expectedRevision: goalA.goal!.changeRevision,
          reason: 'Missing digest while Coordinator runs',
          requestId: randomUUID(),
          modelRole: null,
        })
      ).rejects.toMatchObject({ code: 'cascade_confirmation_required' });

      const goalCancelReq = randomUUID();
      const goalCancelWrite = await client.write(wsTarget, goalOperations.ops['goal.cancel'], {
        workspaceId,
        caller,
        actor,
        operation: 'goal.cancel',
        threadId: goalA.goal!.threadId,
        goalId: goalA.goal!.goalId,
        expectedRevision: goalA.goal!.changeRevision,
        reason: 'Direct storage goal cancel',
        requestId: goalCancelReq,
        modelRole: null,
        confirmCascadeDigest: goalAPreview.confirmationDigest,
      });
      expect(goalCancelWrite.replayed).toBe(false);
      expect(goalCancelWrite.value.affected).toMatchObject({
        goals: [{ goalId: goalA.goal!.goalId, intent: 'Goal A scope' }],
        runningCount: 1,
        hasRunningDescendants: true,
      });
      expect(goalCancelWrite.value.affected?.turns.map((t) => t.turnId)).toContain(
        goalACoordTurnId
      );

      const goalCancelReplay = await client.write(wsTarget, goalOperations.ops['goal.cancel'], {
        workspaceId,
        caller,
        actor,
        operation: 'goal.cancel',
        threadId: goalA.goal!.threadId,
        goalId: goalA.goal!.goalId,
        expectedRevision: goalA.goal!.changeRevision,
        reason: 'Direct storage goal cancel',
        requestId: goalCancelReq,
        modelRole: null,
        confirmCascadeDigest: goalAPreview.confirmationDigest,
      });
      expect(goalCancelReplay.replayed).toBe(true);
      expect(goalCancelReplay.value.affected).toBeUndefined();
    } finally {
      await shutdownAllCoreStorageClients();
    }
  }, 60_000);

  it('tells an administrator Token that cascade confirmation needs a signed-in person while keeping a missing Workspace general', async () => {
    const localTeam = await seedTeam();
    const localCore = await startCore({ dataRoot: localTeam.dataRoot, mode: 'server' });
    const { workspaceId, administrator } = localTeam;
    const issued = ok(
      await localCore.call(
        'token.create',
        {
          scope: 'server-admin',
          workspaceIds: [],
          ownerUserId: administrator.userId,
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        },
        administrator.session
      )
    ) as { token: string };
    const adminToken = { authorization: `Bearer ${issued.token}` };
    const digest = `sha256:${'b'.repeat(64)}`;

    const confirmedByToken = await localCore.call(
      'workspace.archive',
      { workspaceId, confirmCascadeDigest: digest },
      adminToken
    );
    expect(confirmedByToken).toMatchObject({
      status: 403,
      body: {
        code: 'human_session_required',
        message: 'A signed-in person must confirm this in OpenKit.',
      },
    });
    expect(
      ok(await localCore.call('workspace.read', { workspaceId }, administrator.session))
    ).toMatchObject({
      status: 'active',
    });

    const missingWorkspace = await localCore.call(
      'workspace.archive',
      { workspaceId: 'ws_00000000-0000-7000-8000-00000000dead', confirmCascadeDigest: digest },
      adminToken
    );
    expect(missingWorkspace).toMatchObject({
      status: 403,
      body: { code: 'workspace_access_denied' },
    });
  }, 60_000);
});
