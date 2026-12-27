import { randomUUID } from 'node:crypto';
import { allocateEntityId, type Item } from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { assertDispatchAllowedByBoard } from '../goals/goal-board-check.js';
import { goalOperations } from '../goals/goal-commands.js';
import { completionSelection } from '../goals/goal-results.js';
import { goalSettleOperations } from '../goals/goal-settle-operations.js';
import { goalTaskOperations } from '../goals/goal-task-operations.js';
import { goalWakeOperations } from '../goals/goal-wake-operations.js';
import { createGate, getGate, respondGate } from '../history/gate.js';
import { readTurnRow } from '../history/history-records.js';
import { workspaceHistory } from '../history/work-history.js';
import { endTurn, recordTurn } from '../history/work-history-writes.js';
import { contentMount } from './content-body.js';
import { getCoreStorageClient } from './core-write-entry.js';
import type { StorageReadTx } from './core-write-operation-table.js';
import { readGoal } from './lifecycle-bindings-agents.js';
import { CORE_CALLER, type UserStorageCaller } from './storage-caller.js';
import { createStorageFixture, type StorageFixture } from './test-support/storage-fixture.js';
import { workspaceTarget } from './workspace-target.js';

function readTxOf(db: StorageFixture['workspace']): StorageReadTx {
  return {
    get: <TRow = unknown>(sql: string, ...params: unknown[]) =>
      db.prepare(sql).get(...(params as never[])) as TRow | undefined,
    all: <TRow = unknown>(sql: string, ...params: unknown[]) =>
      db.prepare(sql).all(...(params as never[])) as TRow[],
  };
}

const OWNER_ID = 'usr_00000000-0000-7000-8000-000000000301';
const MEMBER_ID = 'usr_00000000-0000-7000-8000-000000000302';
const ADMIN_ID = 'usr_00000000-0000-7000-8000-000000000303';
const WORKER_AGENT_ID = 'agent_codex_host';

describe('Point 32 Item 3: Goal board projection withholds hidden Task details, completion refs, and upstreamChanged', () => {
  let fixture: StorageFixture;

  beforeEach(() => {
    fixture = createStorageFixture([OWNER_ID, MEMBER_ID, ADMIN_ID]);
  });

  afterEach(() => {
    fixture.close();
  });

  function userCaller(
    userId: string,
    isDeploymentAdministrator: boolean,
    hiddenThreadIds: readonly string[] = []
  ): UserStorageCaller {
    return {
      kind: 'user',
      userId,
      isDeploymentAdministrator,
      closed: {
        workspaceIds: [],
        threadIds: [...hiddenThreadIds],
        restrictedThreadIds: [...hiddenThreadIds],
        restrictedBoundaries: Object.fromEntries(hiddenThreadIds.map((id) => [id, [id]])),
      },
    };
  }

  async function setupGoalWithCards() {
    const { dataRoot, workspaceId } = fixture;
    const ownerCaller = userCaller(OWNER_ID, false);
    const ownerActor = { kind: 'session' as const, userId: OWNER_ID };
    const owner = { kind: 'workspace' as const, workspaceId };
    const client = getCoreStorageClient(dataRoot);
    const target = await workspaceTarget(dataRoot, workspaceId, { access: 'write' });
    const contentRoot = contentMount(dataRoot, owner).root;
    const captureCoverage = { scope: 'server' as const, value: 'off' as const };
    const requestId = randomUUID();
    const workspaceResource = {
      kind: 'container' as const,
      container: { kind: 'workspace' as const, id: workspaceId, owner },
    };

    const { value: created } = await client.write(target, goalOperations.ops['goal.create'], {
      workspaceId,
      caller: ownerCaller,
      actor: ownerActor,
      operation: 'goal.create',
      requestId,
      intent: 'Coordinate restricted tasks safely',
      delegation: {
        rootCardId: null,
        scope: {
          subjects: [{ kind: 'agent', id: WORKER_AGENT_ID }],
          actions: ['turn.run'],
          resources: [workspaceResource],
        },
      },
    });
    const goalId = created.goal!.goalId;
    const threadId = created.goal!.threadId;
    const address = { workspaceId, threadId, goalId };

    const { value: withA } = await client.write(target, goalOperations.ops['goal.card.create'], {
      ...address,
      caller: ownerCaller,
      actor: ownerActor,
      operation: 'goal.card.create',
      requestId: randomUUID(),
      description: 'Card A',
      disposition: 'selected',
    });
    const cardA = withA.cards[0]!;

    const { value: withB } = await client.write(target, goalOperations.ops['goal.card.create'], {
      ...address,
      caller: ownerCaller,
      actor: ownerActor,
      operation: 'goal.card.create',
      requestId: randomUUID(),
      description: 'Card B',
      disposition: 'selected',
      dependsOn: [cardA.cardId],
    });
    const cardB = withB.cards.find((card) => card.cardId !== cardA.cardId)!;

    const dispatch = async (
      card: { cardId: string; revision: number },
      taskThreadId: string | null = null
    ) => {
      const { value: coordTurnId } = await client.write(target, goalWakeOperations.ops.wake, {
        owner,
        caller: CORE_CALLER,
        goalId,
        contentRoot,
        captureCoverage,
      });
      if (!coordTurnId) throw new Error('Expected Coordinator wake.');
      const text = JSON.stringify({
        schemaVersion: 1,
        objective: `Execute ${card.cardId}`,
        acceptanceCriteria: ['Complete cleanly'],
        contextRefs: [{ kind: 'thread', id: threadId }],
        resources: [{ kind: 'policy', resource: workspaceResource, reason: 'Work' }],
        expectedArtifacts: [],
        constraints: { maxContextTokens: 8000, maxWorkerIterations: 1 },
        verification: [{ kind: 'manual', description: 'Check' }],
        reviewPolicy: { required: false, reviewers: ['human'], instructions: 'Review' },
        escalationConditions: [],
        reviewContext: null,
      });
      const { value: task } = await client.write(target, goalTaskOperations.ops.dispatch, {
        ...address,
        caller: ownerCaller,
        coordinatorTurnId: coordTurnId,
        taskThreadId,
        agentId: WORKER_AGENT_ID,
        text,
        cardId: card.cardId,
        cardRevision: card.revision,
        intentRevision: created.goal!.intentRevision,
        requestId: randomUUID(),
        contentRoot,
        name: `Task ${card.cardId}`,
        hasRoom: true,
        role: 'worker',
        deliveryItemId: null,
        cadenceTickAt: null,
        facts: {
          text,
          agentId: WORKER_AGENT_ID,
          agentProfileId: null,
          configVersion: null,
          captureCoverage,
        },
      });
      await endTurn(workspaceHistory(dataRoot, workspaceId, CORE_CALLER), coordTurnId, {
        outcome: 'completed',
      });
      return task;
    };

    const completeAndAccept = async (
      card: { cardId: string; revision: number; requirementRevision: number },
      task: { threadId: string; turnId: string },
      answerText: string
    ) => {
      const coreHistory = workspaceHistory(dataRoot, workspaceId, CORE_CALLER);
      const deliveryItem: Item = {
        id: allocateEntityId('it'),
        owner,
        threadId: task.threadId,
        turnId: task.turnId,
        createdAt: new Date().toISOString(),
        completedAt: new Date().toISOString(),
        type: 'assistant-message',
        status: 'completed',
        text: answerText,
      };
      await recordTurn(coreHistory, task.turnId, {
        start: true,
        items: [deliveryItem],
      });
      await endTurn(coreHistory, task.turnId, { outcome: 'completed' });
      const deliveryDigest = `sha256:${sha256CanonicalJson(deliveryItem)}`;
      await client.write(target, goalOperations.ops['goal.entry.add'], {
        ...address,
        caller: ownerCaller,
        actor: ownerActor,
        operation: 'goal.entry.add',
        requestId: randomUUID(),
        contentRoot,
        entry: {
          goalId,
          kind: 'review',
          cardId: card.cardId,
          cardRevision: card.revision,
          category: null,
          deliveryItemId: deliveryItem.id,
          deliveryDigest,
          outcome: 'accept',
          body: `Accepted ${answerText}`,
        },
      });
      return { deliveryItemId: deliveryItem.id, deliveryDigest };
    };

    return {
      client,
      target,
      owner,
      contentRoot,
      ownerCaller,
      ownerActor,
      address,
      goalId,
      threadId,
      cardA,
      cardB,
      dispatch,
      completeAndAccept,
    };
  }

  it('hides upstreamChanged and emits waiting_restricted for hidden running, pending-question, and accepted Task work while keeping write checks whole', async () => {
    const env = await setupGoalWithCards();
    const { client, target, address, cardA, cardB, ownerCaller } = env;

    // 1. Complete and accept Card A on an open Task Thread.
    const taskA1 = await env.dispatch(cardA);
    await env.completeAndAccept(cardA, taskA1, 'Card A v1 delivery');

    // 2. Dispatch Card B on Task Thread T_B (while running, T_B is restricted for MEMBER_ID).
    const taskB = await env.dispatch(cardB);
    const memberRestrictedToB = userCaller(MEMBER_ID, false, [taskB.threadId]);

    const memberWhileRunning = await client.read(target, goalOperations.ops.read, {
      ...address,
      caller: memberRestrictedToB,
    });
    expect(memberWhileRunning.tasks.map((t) => t.threadId)).not.toContain(taskB.threadId);
    expect(memberWhileRunning.detailsWithheld).toBe(true);
    expect(memberWhileRunning.cards.find((c) => c.cardId === cardB.cardId)?.detailsWithheld).toBe(
      true
    );
    expect(memberWhileRunning.board?.cardStates[cardB.cardId]).toMatchObject({
      status: 'blocked',
      upstreamChanged: false,
    });
    expect(memberWhileRunning.board?.cardStates[cardB.cardId]?.blockedReasons).toContain(
      'waiting_restricted'
    );

    // 3. Start T_B, raise a pending user-input question on T_B, finish T_B's delivery without accepting it,
    //    then revise Card A and accept a new delivery for Card A so Card B's hidden attempt is outdated.
    const coreHistory = workspaceHistory(fixture.dataRoot, fixture.workspaceId, CORE_CALLER);
    await recordTurn(coreHistory, taskB.turnId, { start: true, items: [] });
    const taskBTurnRev = readTurnRow(
      readTxOf(fixture.workspace),
      env.owner,
      taskB.turnId
    )!.revision;
    await createGate(fixture.dataRoot, target, {
      workspaceId: fixture.workspaceId,
      threadId: taskB.threadId,
      raisingTurnId: taskB.turnId,
      requestItemId: allocateEntityId('it'),
      kind: 'user-input',
      requesterKind: 'worker',
      responsibleUserId: OWNER_ID,
      expectedGeneration: target.generation,
      expectedTurnRevision: taskBTurnRev,
      agentId: WORKER_AGENT_ID,
      requestId: allocateEntityId('ar'),
      prompt: 'Need confidential clarification',
      questions: [
        {
          id: 'q1',
          header: 'Clarification',
          question: 'Confidential prompt?',
          options: [{ label: 'Yes', description: 'Confirm' }],
          isOther: false,
          isSecret: false,
        },
      ],
      blocking: false,
    });
    await endTurn(coreHistory, taskB.turnId, { outcome: 'completed' });

    const memberWithHiddenQuestion = await client.read(target, goalOperations.ops.read, {
      ...address,
      caller: memberRestrictedToB,
    });
    expect(memberWithHiddenQuestion.board?.cardStates[cardB.cardId]).toMatchObject({
      status: 'blocked',
      upstreamChanged: false,
    });
    expect(memberWithHiddenQuestion.board?.cardStates[cardB.cardId]?.blockedReasons).toEqual([
      'waiting_restricted',
    ]);
    expect(JSON.stringify(memberWithHiddenQuestion)).not.toContain(taskB.threadId);

    // Revise Card A requirement and accept a newer Card A delivery so T_B is outdated.
    const { value: editedA } = await client.write(target, goalOperations.ops['goal.card.edit'], {
      ...address,
      caller: ownerCaller,
      actor: env.ownerActor,
      operation: 'goal.card.edit',
      requestId: randomUUID(),
      cardId: cardA.cardId,
      expectedRevision: cardA.revision,
      description: 'Card A revised',
    });
    const cardAv2 = editedA.cards.find((c) => c.cardId === cardA.cardId)!;
    const taskA2 = await env.dispatch(cardAv2);
    await env.completeAndAccept(cardAv2, taskA2, 'Card A v2 delivery');

    // Owner sees upstreamChanged: true on Card B; Member who cannot read T_B must NOT see upstreamChanged!
    const ownerView = await client.read(target, goalOperations.ops.read, {
      ...address,
      caller: ownerCaller,
    });
    expect(ownerView.board?.cardStates[cardB.cardId]?.upstreamChanged).toBe(true);
    expect(
      ownerView.board?.issues.some(
        (issue) => issue.code === 'upstream_changed' && issue.cardIds.includes(cardB.cardId)
      )
    ).toBe(true);

    const memberView = await client.read(target, goalOperations.ops.read, {
      ...address,
      caller: memberRestrictedToB,
    });
    expect(memberView.board?.cardStates[cardB.cardId]?.upstreamChanged).toBe(false);
    expect(
      memberView.board?.issues.some(
        (issue) => issue.code === 'upstream_changed' && issue.cardIds.includes(cardB.cardId)
      )
    ).toBe(false);
  });

  it('withholds protected accepted delivery IDs from completion exactIntent and accepted disposition while keeping full completionSelection', async () => {
    const env = await setupGoalWithCards();
    const { client, target, address, cardA, cardB, ownerCaller, ownerActor, goalId, threadId } =
      env;

    // Complete and accept Card A on Task Thread T_A, and cut Card B so Card A is the sole selected card.
    const taskA = await env.dispatch(cardA);
    const { deliveryItemId } = await env.completeAndAccept(cardA, taskA, 'Secret Card A delivery');
    await client.write(target, goalOperations.ops['goal.card.cancel'], {
      ...address,
      caller: ownerCaller,
      actor: ownerActor,
      operation: 'goal.card.cancel',
      requestId: randomUUID(),
      cardId: cardB.cardId,
      expectedRevision: cardB.revision,
      reason: 'Not needed',
      modelRole: null,
    });

    // Propose completion acceptance referencing Card A's delivery (submitted by a running Coordinator Turn).
    const { value: coordTurnId } = await client.write(target, goalWakeOperations.ops.wake, {
      owner: env.owner,
      caller: CORE_CALLER,
      goalId,
      contentRoot: env.contentRoot,
      captureCoverage: { scope: 'server', value: 'off' },
    });
    if (!coordTurnId) throw new Error('Expected Coordinator wake for completion proposal.');
    const { value: proposedView } = await client.write(
      target,
      goalOperations.ops['goal.completion.accept'],
      {
        ...address,
        caller: ownerCaller,
        actor: ownerActor,
        coordinatorTurnId: coordTurnId,
        operation: 'goal.completion.accept',
        requestId: randomUUID(),
        contentRoot: env.contentRoot,
        candidate: {
          intentRevision: 0,
          intent: 'Coordinate restricted tasks safely',
          evidence: [{ kind: 'item', id: deliveryItemId }],
          unresolvedWork: [],
          summary: 'Secret Card A delivery completed the goal.',
        },
      }
    );
    await endTurn(
      workspaceHistory(fixture.dataRoot, fixture.workspaceId, CORE_CALLER),
      coordTurnId,
      {
        outcome: 'completed',
      }
    );
    const pendingReq = proposedView.requests.find((r) => r.operation === 'goal.completion.accept');
    expect(pendingReq).toBeDefined();

    // An unnamed Admin who cannot read restricted Task Thread T_A must NOT see exactIntent for goal.completion.accept!
    const adminWithoutTA = userCaller(ADMIN_ID, true, [taskA.threadId]);
    const adminPendingView = await client.read(target, goalOperations.ops.read, {
      ...address,
      caller: adminWithoutTA,
    });
    const adminReq = adminPendingView.requests.find((r) => r.requestId === pendingReq!.requestId);
    expect(adminReq?.exactIntent).toEqual({});
    expect(adminPendingView.detailsWithheld).toBe(true);
    expect(JSON.stringify(adminPendingView)).not.toContain(deliveryItemId);
    expect(JSON.stringify(adminPendingView)).not.toContain(taskA.threadId);

    // Owner approves the completion request.
    const authority = {
      isDeploymentAdministrator: false,
      policyPermits: true,
      policyVersionId: 'pol_v1',
    };
    const gate = await getGate(fixture.dataRoot, target, pendingReq!.requestId, {
      actorId: OWNER_ID,
      actorAuthority: authority,
    });
    expect(gate).not.toBeNull();
    const expectedTurnRevision = readTurnRow(
      readTxOf(fixture.workspace),
      env.owner,
      pendingReq!.turnId
    )!.revision;
    await respondGate(fixture.dataRoot, target, {
      reader: ownerCaller,
      approvalRequestId: pendingReq!.requestId,
      workspaceId: fixture.workspaceId,
      threadId,
      turnId: pendingReq!.turnId,
      decision: 'granted',
      actorId: OWNER_ID,
      actorAuthority: authority,
      requestId: randomUUID(),
      expectedUpdatedAt: gate!.updatedAt,
      expectedGeneration: target.generation,
      expectedTurnRevision,
    });
    await client.write(target, goalSettleOperations.ops.settle, {
      owner: env.owner,
      caller: CORE_CALLER,
      goalId,
      contentRoot: env.contentRoot,
    });

    // Owner still sees the exact accepted disposition with deliveryItemId.
    const ownerAccepted = await client.read(target, goalOperations.ops.read, {
      ...address,
      caller: ownerCaller,
    });
    expect(ownerAccepted.goal?.disposition?.kind).toBe('accepted');
    if (ownerAccepted.goal?.disposition?.kind === 'accepted') {
      expect(ownerAccepted.goal.disposition.candidate.acceptedCards[0]?.deliveryItemId).toBe(
        deliveryItemId
      );
    }

    // Member and unnamed Admin who cannot read T_A see kind === 'accepted' with the protected detail withheld and detailsWithheld === true.
    const memberWithoutTA = userCaller(MEMBER_ID, false, [taskA.threadId]);
    for (const reader of [memberWithoutTA, adminWithoutTA]) {
      const view = await client.read(target, goalOperations.ops.read, {
        ...address,
        caller: reader,
      });
      const serialized = JSON.stringify(view);
      expect(serialized).not.toContain(deliveryItemId);
      expect(serialized).not.toContain(taskA.threadId);
      expect(view.detailsWithheld).toBe(true);
      expect(view.goal?.disposition?.kind).toBe('accepted');
      if (view.goal?.disposition?.kind === 'accepted') {
        expect(view.goal.disposition.candidate.acceptedCards).toEqual([]);
        expect(view.goal.disposition.candidate.evidence).toEqual([]);
        expect(view.goal.disposition.candidate.unresolvedWork).toEqual([]);
      }
      const cardView = view.cards.find((c) => c.cardId === cardA.cardId);
      expect(cardView?.acceptedDelivery).toBeNull();
      expect(cardView?.detailsWithheld).toBe(true);
    }

    // Write-side completionSelection still sees the full board (including T_A).
    const readTx = readTxOf(fixture.workspace);
    const goalRow = readGoal(readTx, { workspaceId: fixture.workspaceId, goalId })!;
    const fullSelection = completionSelection(readTx, goalRow.goal, env.contentRoot);
    expect(fullSelection.acceptedCards).toHaveLength(1);
    expect(fullSelection.acceptedCards[0]?.deliveryItemId).toBe(deliveryItemId);
    expect(typeof assertDispatchAllowedByBoard).toBe('function');
  });
});
