import { randomUUID } from 'node:crypto';
import { allocateEntityId, type Item, PROTOCOL_VERSION, writeRetainedV1 } from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { assertDispatchAllowedByBoard } from '../goals/goal-board-check.js';
import { goalOperations } from '../goals/goal-commands.js';
import { completionSelection } from '../goals/goal-results.js';
import { goalSettleOperations } from '../goals/goal-settle-operations.js';
import { goalTaskOperations } from '../goals/goal-task-operations.js';
import { goalWakeOperations } from '../goals/goal-wake-operations.js';
import { readProjectedGoal, readProjectedGoalGraph } from '../goals/index.js';
import { createGate, getGate, respondGate } from '../history/gate.js';
import { decodeStoredItem, readStoredItem } from '../history/history-events.js';
import { readTurnRow } from '../history/history-records.js';
import { readThreadTimeline } from '../history/thread-timeline.js';
import {
  getItem,
  getTurnEvents,
  listThreadItems,
  workspaceHistory,
} from '../history/work-history.js';
import { endTurn, recordTurn } from '../history/work-history-writes.js';
import { contentMount, storeContentBody } from './content-body.js';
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

    // An unnamed Admin who cannot read restricted Task Thread T_A must NOT see the incomplete completion request at all (Point 33)!
    const adminWithoutTA = userCaller(ADMIN_ID, true, [taskA.threadId]);
    const adminPendingView = await readProjectedGoal(fixture.dataRoot, address, {
      caller: adminWithoutTA,
      outputThreadId: null,
      toModel: false,
    });
    const adminReq = adminPendingView.requests.find((r) => r.requestId === pendingReq!.requestId);
    expect(adminReq).toBeUndefined();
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

  it('Blocker D: restricting upstream Task T_A never emits false upstreamChanged on unchanged B and never revives an older visible acceptance', async () => {
    const env = await setupGoalWithCards();
    const { client, target, address, cardA, cardB, ownerCaller } = env;

    // 1. Accept Card A on Task Thread T_A1.
    const taskA1 = await env.dispatch(cardA);
    const { deliveryItemId: deliveryA1 } = await env.completeAndAccept(
      cardA,
      taskA1,
      'Card A v1 delivery'
    );

    // 2. Start Card B on open Task Thread T_B against that exact A delivery.
    const taskB = await env.dispatch(cardB);

    // 3. Member cannot read T_A1, but still reads Goal and T_B.
    const memberRestrictedToA1 = userCaller(MEMBER_ID, false, [taskA1.threadId]);
    const readWhileRunning = await client.read(target, goalOperations.ops.read, {
      ...address,
      caller: memberRestrictedToA1,
    });
    expect(JSON.stringify(readWhileRunning)).not.toContain(taskA1.threadId);
    expect(JSON.stringify(readWhileRunning)).not.toContain(deliveryA1);
    expect(readWhileRunning.detailsWithheld).toBe(true);
    expect(
      readWhileRunning.cards.find((c) => c.cardId === cardA.cardId)?.acceptedDelivery
    ).toBeNull();
    expect(readWhileRunning.cards.find((c) => c.cardId === cardA.cardId)?.detailsWithheld).toBe(
      true
    );
    expect(readWhileRunning.cards.find((c) => c.cardId === cardB.cardId)?.detailsWithheld).toBe(
      true
    );
    expect(readWhileRunning.board?.cardStates[cardA.cardId]).toMatchObject({
      status: 'blocked',
      blockedReasons: ['waiting_restricted'],
      upstreamChanged: false,
    });
    expect(readWhileRunning.board?.cardStates[cardB.cardId]).toMatchObject({
      status: 'running',
      upstreamChanged: false,
    });
    expect(
      readWhileRunning.board?.issues.some(
        (issue) => issue.code === 'upstream_changed' && issue.cardIds.includes(cardB.cardId)
      )
    ).toBe(false);

    // Single reader projection agrees on cardStates and issues: no false upstreamChanged warning.
    const projectedWhileRunning = await readProjectedGoal(fixture.dataRoot, address, {
      caller: memberRestrictedToA1,
      outputThreadId: null,
      toModel: false,
    });
    expect(projectedWhileRunning.board?.cardStates[cardB.cardId]?.upstreamChanged).toBe(false);
    expect(
      projectedWhileRunning.board?.issues.some(
        (issue) => issue.code === 'upstream_changed' && issue.cardIds.includes(cardB.cardId)
      )
    ).toBe(false);

    // 4. Complete and accept Card B on visible T_B against exact A1: B is done, still no false upstreamChanged.
    const { deliveryItemId: deliveryB } = await env.completeAndAccept(
      cardB,
      taskB,
      'Card B delivery'
    );
    const readAfterBAccepted = await client.read(target, goalOperations.ops.read, {
      ...address,
      caller: memberRestrictedToA1,
    });
    expect(readAfterBAccepted.board?.cardStates[cardB.cardId]).toMatchObject({
      status: 'done',
      blockedReasons: [],
      upstreamChanged: false,
    });
    expect(
      readAfterBAccepted.board?.issues.some(
        (issue) => issue.code === 'upstream_changed' && issue.cardIds.includes(cardB.cardId)
      )
    ).toBe(false);
    expect(
      readAfterBAccepted.cards.find((c) => c.cardId === cardB.cardId)?.acceptedDelivery?.itemId
    ).toBe(deliveryB);
    expect(readAfterBAccepted.cards.find((c) => c.cardId === cardB.cardId)?.detailsWithheld).toBe(
      true
    );

    // 5. Revival & hidden-upstream-change checks:
    //    Dispatch a SECOND attempt T_A2 on Card A (same requirementRevision!) and restrict ONLY T_A2.
    //    Member can still read T_A1 (older visible acceptance) and T_B, but NOT T_A2.
    const taskA2 = await env.dispatch(cardA);
    const memberRestrictedToA2 = userCaller(MEMBER_ID, false, [taskA2.threadId]);

    const readDuringA2 = await client.read(target, goalOperations.ops.read, {
      ...address,
      caller: memberRestrictedToA2,
    });
    expect(JSON.stringify(readDuringA2)).not.toContain(taskA2.threadId);
    // Older visible acceptance T_A1 MUST NOT be revived!
    expect(readDuringA2.cards.find((c) => c.cardId === cardA.cardId)?.acceptedDelivery).toBeNull();
    expect(readDuringA2.cards.find((c) => c.cardId === cardA.cardId)?.detailsWithheld).toBe(true);
    expect(readDuringA2.board?.cardStates[cardA.cardId]).toMatchObject({
      status: 'blocked',
      blockedReasons: ['waiting_restricted'],
      upstreamChanged: false,
    });
    // Derived upstreamChanged signal on B caused by hidden T_A2 MUST be withheld!
    expect(readDuringA2.board?.cardStates[cardB.cardId]?.upstreamChanged).toBe(false);
    expect(
      readDuringA2.board?.issues.some(
        (issue) => issue.code === 'upstream_changed' && issue.cardIds.includes(cardB.cardId)
      )
    ).toBe(false);
    // Graph must also withhold the superseded visible acceptance of A (A is a blocker for B).
    const graphDuringA2 = await readProjectedGoalGraph(
      fixture.dataRoot,
      { ...address, cardId: cardB.cardId },
      { caller: memberRestrictedToA2, outputThreadId: null, toModel: false }
    );
    expect(graphDuringA2.blockers).toContain(cardA.cardId);

    // Complete and accept T_A2: Owner sees B upstreamChanged: true; Member restricted from T_A2
    // must still see neither revived T_A1 nor hidden T_A2 nor derived upstreamChanged on B!
    await env.completeAndAccept(cardA, taskA2, 'Card A v2 secret delivery');

    const ownerAfterA2 = await client.read(target, goalOperations.ops.read, {
      ...address,
      caller: ownerCaller,
    });
    expect(ownerAfterA2.board?.cardStates[cardB.cardId]?.upstreamChanged).toBe(true);
    expect(
      ownerAfterA2.board?.issues.some(
        (issue) => issue.code === 'upstream_changed' && issue.cardIds.includes(cardB.cardId)
      )
    ).toBe(true);

    const memberAfterA2 = await client.read(target, goalOperations.ops.read, {
      ...address,
      caller: memberRestrictedToA2,
    });
    expect(JSON.stringify(memberAfterA2)).not.toContain(taskA2.threadId);
    expect(memberAfterA2.cards.find((c) => c.cardId === cardA.cardId)?.acceptedDelivery).toBeNull();
    expect(memberAfterA2.board?.cardStates[cardA.cardId]).toMatchObject({
      status: 'blocked',
      blockedReasons: ['waiting_restricted'],
      upstreamChanged: false,
    });
    expect(memberAfterA2.board?.cardStates[cardB.cardId]?.upstreamChanged).toBe(false);
    expect(
      memberAfterA2.board?.issues.some(
        (issue) => issue.code === 'upstream_changed' && issue.cardIds.includes(cardB.cardId)
      )
    ).toBe(false);
    // Point 33: detailsWithheld is card-local (never propagated from upstream cardA to cardB).
    expect(memberAfterA2.detailsWithheld).toBe(true);
    expect(memberAfterA2.cards.find((c) => c.cardId === cardA.cardId)?.detailsWithheld).toBe(true);
    expect(
      memberAfterA2.cards.find((c) => c.cardId === cardB.cardId)?.detailsWithheld
    ).toBeUndefined();
    expect(memberAfterA2.board?.cardStates[cardB.cardId]?.blockedReasons).toEqual([
      `waiting_dependency:${cardA.cardId}`,
    ]);
  });

  it('Point 33 (D.1 + D.2 + E-1): redacts hidden reviewer deliveryItemId on link and attempt, and suppresses transitive upstreamChanged across A -> B -> C', async () => {
    const env = await setupGoalWithCards();
    const { client, target, address, cardA, cardB, ownerCaller, ownerActor, goalId } = env;

    // Create card C depending on card B so chain is A -> B -> C.
    const { value: withC } = await client.write(target, goalOperations.ops['goal.card.create'], {
      ...address,
      caller: ownerCaller,
      actor: ownerActor,
      operation: 'goal.card.create',
      requestId: randomUUID(),
      description: 'Card C downstream of B',
      disposition: 'selected',
      dependsOn: [cardB.cardId],
    });
    const cardC = withC.cards.find((c) => c.description === 'Card C downstream of B')!;

    // Accept A1 -> B1 -> C1 visibly.
    const taskA1 = await env.dispatch(cardA);
    const { deliveryItemId: deliveryA1 } = await env.completeAndAccept(cardA, taskA1, 'A1');

    // D.1: Dispatch an open reviewer Task R for deliveryA1, then hide ONLY taskA1 from Member.
    const { value: coordTurnForReview } = await client.write(target, goalWakeOperations.ops.wake, {
      owner: env.owner,
      caller: CORE_CALLER,
      goalId,
      contentRoot: env.contentRoot,
      captureCoverage: { scope: 'server', value: 'off' },
    });
    const reviewerR = (
      await client.write(target, goalTaskOperations.ops.dispatch, {
        ...address,
        caller: ownerCaller,
        coordinatorTurnId: coordTurnForReview!,
        cardId: cardA.cardId,
        cardRevision: cardA.revision,
        intentRevision: 0,
        agentId: WORKER_AGENT_ID,
        role: 'reviewer',
        deliveryItemId: deliveryA1,
        taskThreadId: null,
        cadenceTickAt: null,
        requestId: randomUUID(),
        contentRoot: env.contentRoot,
        name: 'Reviewer for A1',
        text: 'Review A1 delivery.',
        facts: {
          text: 'Review A1 delivery.',
          agentId: WORKER_AGENT_ID,
          agentProfileId: null,
          configVersion: null,
          captureCoverage: { scope: 'server', value: 'off' },
        },
        hasRoom: true,
      })
    ).value;
    await endTurn(
      workspaceHistory(fixture.dataRoot, fixture.workspaceId, CORE_CALLER),
      coordTurnForReview!,
      { outcome: 'completed' }
    );

    const memberHidingA1 = userCaller(MEMBER_ID, false, [taskA1.threadId]);
    const viewWithVisibleReviewer = await readProjectedGoal(fixture.dataRoot, address, {
      caller: memberHidingA1,
      outputThreadId: null,
      toModel: false,
    });
    expect(JSON.stringify(viewWithVisibleReviewer)).not.toContain(deliveryA1);
    const projectedReviewerTask = viewWithVisibleReviewer.tasks.find(
      (t) => t.threadId === reviewerR.threadId
    );
    expect(projectedReviewerTask).toBeDefined();
    expect(projectedReviewerTask?.deliveryItemId).toBeNull();
    expect(projectedReviewerTask?.turns[0]?.attempt?.deliveryItemId).toBeNull();
    expect(
      viewWithVisibleReviewer.cards.find((c) => c.cardId === cardA.cardId)?.detailsWithheld
    ).toBe(true);
    // E-1: cardB waits on cardA via waiting_dependency (not waiting_restricted) with no upstream detailsWithheld.
    expect(viewWithVisibleReviewer.board?.cardStates[cardB.cardId]?.blockedReasons).toEqual([
      `waiting_dependency:${cardA.cardId}`,
    ]);
    expect(
      viewWithVisibleReviewer.cards.find((c) => c.cardId === cardB.cardId)?.detailsWithheld
    ).toBeUndefined();

    // Complete B1 and C1 cleanly against A1 (post a note first so the Goal is due to wake after reviewerR).
    await client.write(target, goalOperations.ops['goal.entry.add'], {
      ...address,
      caller: ownerCaller,
      actor: ownerActor,
      operation: 'goal.entry.add',
      requestId: randomUUID(),
      contentRoot: env.contentRoot,
      entry: {
        kind: 'note',
        goalId,
        cardId: cardB.cardId,
        cardRevision: cardB.revision,
        body: 'Ready to start Card B.',
      },
    });
    const taskB1 = await env.dispatch(cardB);
    await env.completeAndAccept(cardB, taskB1, 'B1');
    const taskC1 = await env.dispatch(cardC);
    await env.completeAndAccept(cardC, taskC1, 'C1');

    // D.2: Start hidden A2 on card A; Member can read A1, B1, C1, but NOT A2.
    const taskA2 = await env.dispatch(cardA);
    const memberHidingA2 = userCaller(MEMBER_ID, false, [taskA2.threadId]);
    const viewChain = await readProjectedGoal(fixture.dataRoot, address, {
      caller: memberHidingA2,
      outputThreadId: null,
      toModel: false,
    });
    expect(JSON.stringify(viewChain)).not.toContain(taskA2.threadId);
    expect(viewChain.board?.cardStates[cardB.cardId]?.upstreamChanged).toBe(false);
    expect(viewChain.board?.cardStates[cardC.cardId]?.upstreamChanged).toBe(false);
    expect(viewChain.board?.issues.some((issue) => issue.code === 'upstream_changed')).toBe(false);
    expect(viewChain.cards.find((c) => c.cardId === cardA.cardId)?.detailsWithheld).toBe(true);
    expect(viewChain.cards.find((c) => c.cardId === cardB.cardId)?.detailsWithheld).toBeUndefined();
    expect(viewChain.cards.find((c) => c.cardId === cardC.cardId)?.detailsWithheld).toBeUndefined();
  });

  it('Blocker B: strips designatedKnowledgePages from new and existing stored goalBoardChange history on every read path', async () => {
    const env = await setupGoalWithCards();
    const { client, target, address, ownerCaller, ownerActor, owner, threadId, goalId } = env;

    // 1. New board write with designatedKnowledgePages must not persist them in goalBoardChange.
    await client.write(target, goalOperations.ops['goal.card.create'], {
      ...address,
      caller: ownerCaller,
      actor: ownerActor,
      operation: 'goal.card.create',
      requestId: randomUUID(),
      description: 'Card with sensitive page',
      disposition: 'selected',
      designatedKnowledgePages: ['sensitive-new-page'],
    });

    const memberCaller = userCaller(MEMBER_ID, false);
    const memberHistory = workspaceHistory(fixture.dataRoot, fixture.workspaceId, memberCaller);
    const itemsAfterWrite = await listThreadItems(memberHistory, threadId);
    const changeItem = itemsAfterWrite.find(
      (item) =>
        item.type === 'status' &&
        item.goalBoardChange?.operations.some(
          (op) => op.op === 'card.create' && op.description === 'Card with sensitive page'
        )
    );
    expect(changeItem).toBeDefined();
    expect(JSON.stringify(changeItem)).not.toContain('designatedKnowledgePages');
    expect(JSON.stringify(changeItem)).not.toContain('sensitive-new-page');

    // 2. Simulate pre-fix existing stored history: rewrite stored item + event JSON directly in SQLite
    //    to contain designatedKnowledgePages on goalBoardChange.operations.
    const itemId = changeItem!.id;
    const turnId = changeItem!.turnId;
    const legacyItem: Item = {
      ...(changeItem as Extract<Item, { type: 'status' }>),
      goalBoardChange: {
        ...(changeItem as Extract<Item, { type: 'status' }>).goalBoardChange!,
        operations: (
          changeItem as Extract<Item, { type: 'status' }>
        ).goalBoardChange!.operations.map((op) =>
          op.op === 'card.create'
            ? { ...op, designatedKnowledgePages: ['sensitive-legacy-page'] }
            : op
        ),
      },
    };
    const legacyItemBody = JSON.stringify(writeRetainedV1(legacyItem));
    const legacyItemContent = storeContentBody(env.contentRoot, owner, legacyItemBody);
    fixture.workspace
      .prepare(
        `UPDATE control_product_entries SET content_json = ? WHERE kind = 'item' AND id = ? AND is_current = 1`
      )
      .run(JSON.stringify({ ...legacyItemContent, status: 'completed' }), itemId);

    const legacyEventRow = fixture.workspace
      .prepare(
        `SELECT id, sequence FROM control_product_entries
         WHERE kind = 'event' AND turn_id = ? AND json_extract(identity_json, '$.type') = 'item-completed'
         LIMIT 1`
      )
      .get(turnId) as { id: string; sequence: number } | undefined;
    expect(legacyEventRow).toBeDefined();
    const legacyEventBody = JSON.stringify(
      writeRetainedV1({
        protocolVersion: PROTOCOL_VERSION,
        event: 'item.completed',
        sequence: legacyEventRow!.sequence,
        requestId: null,
        timestamp: new Date().toISOString(),
        workspaceId: fixture.workspaceId,
        threadId,
        turnId,
        data: { type: 'item-completed', itemId, item: legacyItem },
      })
    );
    const legacyEventContent = storeContentBody(env.contentRoot, owner, legacyEventBody);
    fixture.workspace
      .prepare(
        `UPDATE control_product_entries SET content_json = ? WHERE kind = 'event' AND id = ?`
      )
      .run(JSON.stringify(legacyEventContent), legacyEventRow!.id);

    // Every read path over existing stored history must strip designatedKnowledgePages!
    const rereadItems = await listThreadItems(memberHistory, threadId);
    expect(JSON.stringify(rereadItems)).not.toContain('sensitive-legacy-page');
    expect(JSON.stringify(rereadItems)).not.toContain('designatedKnowledgePages');

    const rereadSingle = await getItem(memberHistory, itemId);
    expect(JSON.stringify(rereadSingle)).not.toContain('sensitive-legacy-page');
    expect(JSON.stringify(rereadSingle)).not.toContain('designatedKnowledgePages');

    const rereadEvents = await getTurnEvents(memberHistory, turnId);
    expect(JSON.stringify(rereadEvents)).not.toContain('sensitive-legacy-page');
    expect(JSON.stringify(rereadEvents)).not.toContain('designatedKnowledgePages');

    const rereadTimeline = await readThreadTimeline(
      memberHistory,
      { workspaceId: fixture.workspaceId, threadId },
      {
        seenItemIds: [],
        decisions: [],
        mayReadArtifacts: true,
        mayReadAudit: true,
        itemsOnTheirWay: { asOf: new Date().toISOString(), itemIds: [] },
      }
    );
    expect(JSON.stringify(rereadTimeline)).not.toContain('sensitive-legacy-page');
    expect(JSON.stringify(rereadTimeline)).not.toContain('designatedKnowledgePages');

    const readTx = readTxOf(fixture.workspace);
    const storedRow = readStoredItem(readTx, itemId)!;
    const decodedDirect = decodeStoredItem(
      { tx: readTx, owner, contentRoot: env.contentRoot },
      storedRow
    );
    expect(JSON.stringify(decodedDirect)).not.toContain('sensitive-legacy-page');
    expect(JSON.stringify(decodedDirect)).not.toContain('designatedKnowledgePages');
    expect(goalId).toBeTruthy();
  });
});
