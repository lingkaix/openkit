import { randomUUID } from 'node:crypto';
import { allocateEntityId, type Item, PROTOCOL_VERSION, writeRetainedV1 } from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import { GOAL_ATTACHMENT_UNAVAILABLE_MESSAGE } from '@openkit/protocol/retained';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { goalOperations } from '../goals/goal-commands.js';
import { goalTaskOperations } from '../goals/goal-task-operations.js';
import { goalWakeOperations } from '../goals/goal-wake-operations.js';
import {
  isGoalGateApprovable,
  projectGoalGateForReader,
  readProjectedGoal,
  readProjectedGoalGraph,
  readProjectedGoalTaskContext,
} from '../goals/index.js';
import { decodeStoredItem, readStoredItem } from '../history/history-events.js';
import { readThreadTimeline } from '../history/thread-timeline.js';
import {
  getItem,
  getTurn,
  getTurnEvents,
  listThreadItems,
  mayReadItem,
  workspaceHistory,
} from '../history/work-history.js';
import { endTurn, recordTurn } from '../history/work-history-writes.js';
import { contentMount, storeContentBody } from './content-body.js';
import { getCoreStorageClient } from './core-write-entry.js';
import type { StorageReadTx } from './core-write-operation-table.js';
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

describe('Uniform Goal board, Workspace-wide write boundary, and unavailable attachments', () => {
  let fixture: StorageFixture;

  beforeEach(() => {
    fixture = createStorageFixture([OWNER_ID, MEMBER_ID, ADMIN_ID]);
  });

  afterEach(() => {
    fixture.close();
  });

  /** Builds a caller carrying Workspace Policy boundary facts for both open and restricted Threads. */
  function userCaller(
    userId: string,
    isDeploymentAdministrator: boolean,
    options: {
      readonly hiddenThreadIds?: readonly string[];
      readonly restrictedThreadIds?: readonly string[];
    } = {}
  ): UserStorageCaller {
    const hidden = options.hiddenThreadIds ?? [];
    const restricted = [...new Set([...hidden, ...(options.restrictedThreadIds ?? [])])];
    return {
      kind: 'user',
      userId,
      isDeploymentAdministrator,
      closed: {
        workspaceIds: [],
        threadIds: [...hidden],
        restrictedThreadIds: restricted,
        restrictedBoundaries: Object.fromEntries(restricted.map((id) => [id, [id]])),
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
      intent: 'Coordinate shared Workspace work',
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
      taskThreadId: string | null = null,
      caller: UserStorageCaller = ownerCaller,
      opts: { readonly role?: 'worker' | 'reviewer'; readonly deliveryItemId?: string | null } = {}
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
      try {
        const { value: task } = await client.write(target, goalTaskOperations.ops.dispatch, {
          ...address,
          caller,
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
          role: opts.role ?? 'worker',
          deliveryItemId: opts.deliveryItemId ?? null,
          cadenceTickAt: null,
          facts: {
            text,
            agentId: WORKER_AGENT_ID,
            agentProfileId: null,
            configVersion: null,
            captureCoverage,
          },
        });
        return task;
      } finally {
        await endTurn(workspaceHistory(dataRoot, workspaceId, CORE_CALLER), coordTurnId, {
          outcome: 'completed',
        });
      }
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

  it('produces one uniform board for every member and derives nothing when a Task is later narrowed', async () => {
    const { dataRoot } = fixture;
    const { address, cardA, cardB, dispatch, completeAndAccept } = await setupGoalWithCards();

    const taskA1 = await dispatch(cardA);
    const { deliveryItemId: deliveryA1Id } = await completeAndAccept(cardA, taskA1, 'Result A1');

    // Before restriction: owner, member, and admin all receive the exact same GoalView.
    const openOwner = userCaller(OWNER_ID, false);
    const openMember = userCaller(MEMBER_ID, false);
    const openAdmin = userCaller(ADMIN_ID, true);
    const openHistoryItems = await listThreadItems(
      workspaceHistory(dataRoot, fixture.workspaceId, openMember),
      address.threadId
    );
    const handoffItem = openHistoryItems.find(
      (item) => item.type === 'agent-handoff' && item.goalHandoff?.turnId === taskA1.turnId
    );
    const reviewItem = openHistoryItems.find(
      (item) =>
        item.type === 'status' &&
        item.goalEntry?.kind === 'review' &&
        item.goalEntry.deliveryItemId === deliveryA1Id
    );
    expect(handoffItem).toBeDefined();
    expect(reviewItem).toBeDefined();
    const ownerView = await readProjectedGoal(dataRoot, address, {
      caller: openOwner,
      outputThreadId: null,
      toModel: false,
    });
    const memberView = await readProjectedGoal(dataRoot, address, {
      caller: openMember,
      outputThreadId: null,
      toModel: false,
    });
    const adminView = await readProjectedGoal(dataRoot, address, {
      caller: openAdmin,
      outputThreadId: null,
      toModel: false,
    });
    expect(memberView).toEqual(ownerView);
    expect(adminView).toEqual(ownerView);
    expect(ownerView).not.toHaveProperty('detailsWithheld');
    expect(ownerView.cards[0]).not.toHaveProperty('detailsWithheld');
    expect(ownerView.board?.cardStates[cardA.cardId]?.status).toBe('done');

    // A later Policy narrows taskA1 (owner still named in the restriction, member excluded).
    const ownerAfterRestriction = userCaller(OWNER_ID, false, {
      restrictedThreadIds: [taskA1.threadId],
    });
    const memberAfterRestriction = userCaller(MEMBER_ID, false, {
      hiddenThreadIds: [taskA1.threadId],
    });
    const adminAfterRestriction = userCaller(ADMIN_ID, true, {
      hiddenThreadIds: [taskA1.threadId],
    });

    const restrictedOwnerView = await readProjectedGoal(dataRoot, address, {
      caller: ownerAfterRestriction,
      outputThreadId: null,
      toModel: false,
    });
    const restrictedMemberView = await readProjectedGoal(dataRoot, address, {
      caller: memberAfterRestriction,
      outputThreadId: null,
      toModel: false,
    });
    const restrictedAdminView = await readProjectedGoal(dataRoot, address, {
      caller: adminAfterRestriction,
      outputThreadId: null,
      toModel: false,
    });

    // Uniform board for ALL readers — even the owner who is named in the restriction.
    expect(restrictedMemberView).toEqual(restrictedOwnerView);
    expect(restrictedAdminView).toEqual(restrictedOwnerView);
    expect(restrictedOwnerView.tasks).toEqual([]);
    expect(
      restrictedOwnerView.cards.find((c) => c.cardId === cardA.cardId)?.acceptedDelivery
    ).toBeNull();
    expect(restrictedOwnerView.board?.cardStates[cardA.cardId]?.status).not.toBe('done');
    expect(restrictedOwnerView.board?.cardStates[cardB.cardId]?.blockedReasons).toContain(
      `waiting_dependency:${cardA.cardId}`
    );

    // Public Goal history agrees uniformly with goal.read across thread.items, turn.read,
    // thread.timeline, and thread.item-body (hiding both narrowed review and handoff items).
    for (const reader of [ownerAfterRestriction, memberAfterRestriction, adminAfterRestriction]) {
      const historyScope = workspaceHistory(dataRoot, fixture.workspaceId, reader);
      const itemsAfter = await listThreadItems(historyScope, address.threadId);
      expect(JSON.stringify(itemsAfter)).not.toContain(deliveryA1Id);
      expect(JSON.stringify(itemsAfter)).not.toContain(taskA1.turnId);

      const reviewTurn = await getTurn(historyScope, reviewItem!.turnId);
      expect(JSON.stringify(reviewTurn.items)).not.toContain(deliveryA1Id);
      const handoffTurn = await getTurn(historyScope, handoffItem!.turnId);
      expect(JSON.stringify(handoffTurn.items)).not.toContain(taskA1.turnId);

      await expect(getItem(historyScope, reviewItem!.id)).rejects.toThrow();
      await expect(getItem(historyScope, handoffItem!.id)).rejects.toThrow();
      expect(await mayReadItem(historyScope, reviewItem!.id)).toBe(false);
      expect(await mayReadItem(historyScope, handoffItem!.id)).toBe(false);

      const timeline = await readThreadTimeline(
        historyScope,
        { workspaceId: fixture.workspaceId, threadId: address.threadId },
        {
          seenItemIds: [],
          decisions: [],
          mayReadArtifacts: true,
          mayReadAudit: true,
          itemsOnTheirWay: { asOf: new Date().toISOString(), itemIds: [] },
        }
      );
      expect(JSON.stringify(timeline)).not.toContain(deliveryA1Id);
      expect(JSON.stringify(timeline)).not.toContain(taskA1.turnId);
    }
    expect(restrictedOwnerView.board?.cardStates[cardB.cardId]?.blockedReasons).not.toContain(
      'waiting_restricted'
    );
    expect(JSON.stringify(restrictedOwnerView)).not.toContain(taskA1.threadId);

    // Continuing the now-restricted Task is refused at write with the Workspace visibility reason.
    await expect(dispatch(cardA, taskA1.threadId, ownerAfterRestriction)).rejects.toMatchObject({
      code: 'goal_workspace_visibility_required',
    });
  });

  it('refuses linking narrower material at write and projects later-narrowed attachments and requests uniformly', async () => {
    const { dataRoot, workspaceId } = fixture;
    const {
      client,
      target,
      owner,
      contentRoot,
      ownerCaller,
      ownerActor,
      address,
      goalId,
      cardA,
      dispatch,
    } = await setupGoalWithCards();

    // Create an ordinary Workspace note on a second open Goal, then restrict that Thread.
    const { value: secondGoal } = await client.write(target, goalOperations.ops['goal.create'], {
      workspaceId,
      caller: ownerCaller,
      actor: ownerActor,
      operation: 'goal.create',
      requestId: randomUUID(),
      intent: 'Second Goal for source link',
    });
    const sourceThreadId = secondGoal.goal!.threadId;
    await client.write(target, goalOperations.ops['goal.entry.add'], {
      workspaceId,
      threadId: sourceThreadId,
      goalId: secondGoal.goal!.goalId,
      caller: ownerCaller,
      actor: ownerActor,
      operation: 'goal.entry.add',
      requestId: randomUUID(),
      contentRoot,
      entry: {
        goalId: secondGoal.goal!.goalId,
        kind: 'note',
        cardId: null,
        cardRevision: null,
        body: 'Shared source note',
      },
    });
    const sourceItems = await listThreadItems(
      workspaceHistory(dataRoot, workspaceId, CORE_CALLER),
      sourceThreadId
    );
    const sourceItem = sourceItems.find(
      (item) => item.type === 'status' && item.goalEntry?.kind === 'note'
    )!;
    const pin = {
      kind: 'item' as const,
      threadId: sourceThreadId,
      turnId: sourceItem.turnId,
      itemId: sourceItem.id,
      digest: `sha256:${sha256CanonicalJson(sourceItem)}`,
    };

    // 1. Linking while sourceThreadId is restricted is refused EVEN when caller can read it.
    const ownerCanReadRestricted = userCaller(OWNER_ID, false, {
      restrictedThreadIds: [sourceThreadId],
    });
    await expect(
      client.write(target, goalOperations.ops['goal.card.create'], {
        ...address,
        caller: ownerCanReadRestricted,
        actor: ownerActor,
        operation: 'goal.card.create',
        requestId: randomUUID(),
        description: 'Attempt to link restricted note',
        disposition: 'selected',
        upstreamInputs: [pin],
      })
    ).rejects.toMatchObject({
      code: 'goal_workspace_visibility_required',
      message:
        'Goal work is visible to the whole Workspace. Share the selected material, or work in private and share the result.',
    });

    // Linking a restricted originThreadId on goal.create is also refused.
    await expect(
      client.write(target, goalOperations.ops['goal.create'], {
        workspaceId,
        caller: ownerCanReadRestricted,
        actor: ownerActor,
        operation: 'goal.create',
        requestId: randomUUID(),
        intent: 'Cannot link restricted origin',
        originThreadId: sourceThreadId,
      })
    ).rejects.toMatchObject({
      code: 'goal_workspace_visibility_required',
    });

    // An existing restricted Goal refuses new links (conversation link, card input link).
    const ownerOfRestrictedGoal = userCaller(OWNER_ID, false, {
      restrictedThreadIds: [sourceThreadId],
    });
    await expect(
      client.write(target, goalOperations.ops['goal.conversation.link'], {
        workspaceId,
        threadId: sourceThreadId,
        goalId: secondGoal.goal!.goalId,
        caller: ownerOfRestrictedGoal,
        actor: ownerActor,
        operation: 'goal.conversation.link',
        requestId: randomUUID(),
      })
    ).rejects.toMatchObject({
      code: 'goal_workspace_visibility_required',
    });

    // 2. Link while workspace-wide open, then propose a board change citing it, then narrow it later.
    await client.write(target, goalOperations.ops['goal.card.edit'], {
      ...address,
      caller: ownerCaller,
      actor: ownerActor,
      operation: 'goal.card.edit',
      requestId: randomUUID(),
      cardId: cardA.cardId,
      expectedRevision: cardA.revision,
      description: 'Card A with pinned input',
      upstreamInputs: [pin],
    });
    const proposed = await client.write(target, goalOperations.ops['goal.change.propose'], {
      ...address,
      caller: ownerCaller,
      actor: ownerActor,
      operation: 'goal.change.propose',
      requestId: randomUUID(),
      summary: 'Create card citing shared note',
      operations: [
        {
          op: 'card.create',
          description: 'Proposed card with pin',
          disposition: 'selected',
          upstreamInputs: [pin],
        },
      ],
      applyDirectly: false,
    });
    const pendingReq = proposed.value.requests[0]!;

    // Later Policy restricts sourceThreadId: both owner and member see uniform unavailable state.
    const memberRestricted = userCaller(MEMBER_ID, false, {
      hiddenThreadIds: [sourceThreadId],
    });
    const ownerViewAfter = await readProjectedGoal(dataRoot, address, {
      caller: ownerCanReadRestricted,
      outputThreadId: null,
      toModel: false,
    });
    const memberViewAfter = await readProjectedGoal(dataRoot, address, {
      caller: memberRestricted,
      outputThreadId: null,
      toModel: false,
    });
    expect(memberViewAfter).toEqual(ownerViewAfter);
    const projectedCardA = ownerViewAfter.cards.find((c) => c.cardId === cardA.cardId)!;
    expect(projectedCardA.upstreamInputs).toEqual([
      { kind: 'unavailable', message: GOAL_ATTACHMENT_UNAVAILABLE_MESSAGE },
    ]);
    expect(ownerViewAfter.board?.cardStates[cardA.cardId]).toMatchObject({
      status: 'blocked',
      blockedReasons: ['attachment_unavailable'],
    });
    // The pending request is shown to every member with its attachment in unavailable state.
    expect(ownerViewAfter.requests).toHaveLength(1);
    expect(ownerViewAfter.requests[0]!.exactIntent).toMatchObject({
      operations: [
        {
          op: 'card.create',
          upstreamInputs: [{ kind: 'unavailable', message: GOAL_ATTACHMENT_UNAVAILABLE_MESSAGE }],
        },
      ],
    });
    expect(JSON.stringify(ownerViewAfter)).not.toContain(sourceThreadId);
    expect(JSON.stringify(ownerViewAfter)).not.toContain(sourceItem.id);

    // Gate projection returns visible: true + hasUnavailableAttachments: true, and approval is refused.
    const gateProjection = await projectGoalGateForReader(
      dataRoot,
      {
        requestId: pendingReq.requestId,
        workspaceId,
        threadId: address.threadId,
        kind: 'approval',
        serverId: null,
        governedIntent: { operation: 'goal.change.propose', goalId },
      },
      { caller: memberRestricted, outputThreadId: null, toModel: false }
    );
    expect(gateProjection.isGoalGate).toBe(true);
    expect(gateProjection.visible).toBe(true);
    expect(gateProjection.hasUnavailableAttachments).toBe(true);
    expect(JSON.stringify(gateProjection.projectedIntent)).toContain(
      GOAL_ATTACHMENT_UNAVAILABLE_MESSAGE
    );
    expect(JSON.stringify(gateProjection.projectedIntent)).not.toContain(sourceItem.id);

    await expect(
      isGoalGateApprovable(
        dataRoot,
        {
          workspaceId,
          threadId: address.threadId,
          goalId,
          pendingRequestId: pendingReq.requestId,
        },
        ownerCanReadRestricted
      )
    ).rejects.toMatchObject({ code: 'goal_attachment_unavailable' });

    // Dispatching a card whose already-attached input was later narrowed fails with goal_attachment_unavailable.
    await expect(
      dispatch({ cardId: cardA.cardId, revision: 1 }, null, ownerCanReadRestricted)
    ).rejects.toMatchObject({ code: 'goal_attachment_unavailable' });

    // Removing the unavailable pin from cardA still works and unblocks the card.
    await client.write(target, goalOperations.ops['goal.card.edit'], {
      ...address,
      caller: ownerCanReadRestricted,
      actor: ownerActor,
      operation: 'goal.card.edit',
      requestId: randomUUID(),
      cardId: cardA.cardId,
      expectedRevision: 1,
      description: 'Card A cleared',
      upstreamInputs: [],
    });
    const afterClear = await readProjectedGoal(dataRoot, address, {
      caller: ownerCanReadRestricted,
      outputThreadId: null,
      toModel: false,
    });
    expect(afterClear.cards.find((c) => c.cardId === cardA.cardId)?.upstreamInputs).toEqual([]);
    expect(afterClear.board?.cardStates[cardA.cardId]?.status).toBe('ready');

    // Graph agrees with the same single reader under Worker Task scope.
    const workerGraph = await readProjectedGoalGraph(
      dataRoot,
      { ...address, cardId: cardA.cardId },
      {
        caller: ownerCanReadRestricted,
        outputThreadId: address.threadId,
        toModel: true,
        workerTaskScope: { cardId: cardA.cardId, threadId: address.threadId },
      }
    );
    expect(workerGraph.blockers).toEqual([]);

    // Propose a completion citing the open source item, then project it after sourceThreadId is restricted.
    const { value: coordTurnId } = await client.write(target, goalWakeOperations.ops.wake, {
      owner,
      caller: CORE_CALLER,
      goalId,
      contentRoot,
      captureCoverage: { scope: 'server', value: 'off' },
    });
    expect(coordTurnId).toBeTruthy();
    const completionProposed = await client.write(
      target,
      goalOperations.ops['goal.completion.accept'],
      {
        ...address,
        caller: ownerCaller,
        actor: ownerActor,
        coordinatorTurnId: coordTurnId!,
        operation: 'goal.completion.accept',
        requestId: randomUUID(),
        contentRoot,
        candidate: {
          intentRevision: 0,
          intent: 'Coordinate shared Workspace work',
          evidence: [{ kind: 'item', id: sourceItem.id }],
          unresolvedWork: [],
          summary: 'Done',
        },
      }
    );
    await endTurn(workspaceHistory(dataRoot, workspaceId, CORE_CALLER), coordTurnId!, {
      outcome: 'completed',
    });
    const completionReq = completionProposed.value.requests.find(
      (req) => req.operation === 'goal.completion.accept'
    )!;
    const completionProjection = await projectGoalGateForReader(
      dataRoot,
      {
        requestId: completionReq.requestId,
        workspaceId,
        threadId: address.threadId,
        kind: 'approval',
        serverId: null,
        governedIntent: { operation: 'goal.completion.accept', goalId },
      },
      { caller: memberRestricted, outputThreadId: null, toModel: false }
    );
    expect(completionProjection.visible).toBe(true);
    expect(completionProjection.hasUnavailableAttachments).toBe(true);
    expect(completionProjection.projectedIntent).toMatchObject({
      candidate: {
        evidence: [{ kind: 'unavailable', message: GOAL_ATTACHMENT_UNAVAILABLE_MESSAGE }],
      },
    });
  });

  it('strips designatedKnowledgePages from new and existing stored goalBoardChange history on every read path', async () => {
    const env = await setupGoalWithCards();
    const { client, target, address, ownerCaller, ownerActor, owner, threadId, goalId } = env;

    await client.write(target, goalOperations.ops['goal.card.create'], {
      ...address,
      caller: ownerCaller,
      actor: ownerActor,
      operation: 'goal.card.create',
      requestId: randomUUID(),
      description: 'Card with workspace page',
      disposition: 'selected',
      designatedKnowledgePages: ['workspace-guide'],
    });

    const memberCaller = userCaller(MEMBER_ID, false);
    const memberHistory = workspaceHistory(fixture.dataRoot, fixture.workspaceId, memberCaller);
    const itemsAfterWrite = await listThreadItems(memberHistory, threadId);
    const changeItem = itemsAfterWrite.find(
      (item) =>
        item.type === 'status' &&
        item.goalBoardChange?.operations.some(
          (op) => op.op === 'card.create' && op.description === 'Card with workspace page'
        )
    );
    expect(changeItem).toBeDefined();
    expect(JSON.stringify(changeItem)).not.toContain('designatedKnowledgePages');
    expect(JSON.stringify(changeItem)).not.toContain('workspace-guide');

    const itemId = changeItem!.id;
    const turnId = changeItem!.turnId;
    const legacyItem: Item = {
      ...(changeItem as Extract<Item, { type: 'status' }>),
      goalBoardChange: {
        ...(changeItem as Extract<Item, { type: 'status' }>).goalBoardChange!,
        operations: (
          changeItem as Extract<Item, { type: 'status' }>
        ).goalBoardChange!.operations.map((op) =>
          op.op === 'card.create' ? { ...op, designatedKnowledgePages: ['legacy-page-ref'] } : op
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

    const rereadItems = await listThreadItems(memberHistory, threadId);
    expect(JSON.stringify(rereadItems)).not.toContain('legacy-page-ref');
    expect(JSON.stringify(rereadItems)).not.toContain('designatedKnowledgePages');

    const rereadSingle = await getItem(memberHistory, itemId);
    expect(JSON.stringify(rereadSingle)).not.toContain('legacy-page-ref');
    expect(JSON.stringify(rereadSingle)).not.toContain('designatedKnowledgePages');

    const rereadEvents = await getTurnEvents(memberHistory, turnId);
    expect(JSON.stringify(rereadEvents)).not.toContain('legacy-page-ref');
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
    expect(JSON.stringify(rereadTimeline)).not.toContain('legacy-page-ref');
    expect(JSON.stringify(rereadTimeline)).not.toContain('designatedKnowledgePages');

    const readTx = readTxOf(fixture.workspace);
    const storedRow = readStoredItem(readTx, itemId)!;
    const decodedDirect = decodeStoredItem(
      { tx: readTx, owner, contentRoot: env.contentRoot },
      storedRow
    );
    expect(JSON.stringify(decodedDirect)).not.toContain('legacy-page-ref');
    expect(JSON.stringify(decodedDirect)).not.toContain('designatedKnowledgePages');
    expect(goalId).toBeTruthy();
  });

  it('A-WRK-37: narrowing only the Reviewer verdict Thread blocks dependent dispatch, withholds dependency in Worker context, and excludes the card from fresh completion selection', async () => {
    const { dataRoot, workspaceId } = fixture;
    const {
      client,
      target,
      owner,
      contentRoot,
      ownerCaller,
      ownerActor,
      address,
      goalId,
      cardA,
      cardB,
      dispatch,
    } = await setupGoalWithCards();

    // Add Card C also depending on Card A so Card B tests already-started Worker context and Card C tests fresh dispatch.
    const { value: withC } = await client.write(target, goalOperations.ops['goal.card.create'], {
      ...address,
      caller: ownerCaller,
      actor: ownerActor,
      operation: 'goal.card.create',
      requestId: randomUUID(),
      description: 'Card C',
      disposition: 'selected',
      dependsOn: [cardA.cardId],
    });
    const cardC = withC.cards.find(
      (card) => card.cardId !== cardA.cardId && card.cardId !== cardB.cardId
    )!;

    // 1. Card A produces a text-only delivery on open Worker Task W (no artifacts).
    const taskW = await dispatch(cardA);
    const coreHistory = workspaceHistory(dataRoot, workspaceId, CORE_CALLER);
    const deliveryW: Item = {
      id: allocateEntityId('it'),
      owner,
      threadId: taskW.threadId,
      turnId: taskW.turnId,
      createdAt: new Date().toISOString(),
      completedAt: new Date().toISOString(),
      type: 'assistant-message',
      status: 'completed',
      text: 'Open text-only sounding from Worker W.',
    };
    await recordTurn(coreHistory, taskW.turnId, { start: true, items: [deliveryW] });
    await endTurn(coreHistory, taskW.turnId, { outcome: 'completed' });
    const deliveryDigest = `sha256:${sha256CanonicalJson(deliveryW)}`;

    // 2. Reviewer Task R accepts deliveryW inside Reviewer Task R's own Thread.
    const taskR = await dispatch(cardA, null, ownerCaller, {
      role: 'reviewer',
      deliveryItemId: deliveryW.id,
    });
    await recordTurn(coreHistory, taskR.turnId, { start: true, items: [] });
    await client.write(target, goalOperations.ops['goal.entry.add'], {
      ...address,
      caller: ownerCaller,
      actor: ownerActor,
      operation: 'goal.entry.add',
      requestId: randomUUID(),
      contentRoot,
      targetThreadId: taskR.threadId,
      entry: {
        goalId,
        kind: 'review',
        cardId: cardA.cardId,
        cardRevision: cardA.revision,
        category: null,
        deliveryItemId: deliveryW.id,
        deliveryDigest,
        outcome: 'accept',
        body: 'Reviewer R accepted open text delivery.',
      },
    });
    await endTurn(coreHistory, taskR.turnId, { outcome: 'completed' });

    // Start Card B while Reviewer Task R is still open.
    const taskB = await dispatch(cardB);

    // 3. Narrow ONLY Reviewer Task R; keep Worker Task W completely open.
    const ownerAfterNarrowR = userCaller(OWNER_ID, false, {
      restrictedThreadIds: [taskR.threadId],
    });
    const memberAfterNarrowR = userCaller(MEMBER_ID, false, {
      hiddenThreadIds: [taskR.threadId],
    });

    // Board agrees uniformly: A has no available accepted delivery and C is blocked waiting on A.
    const ownerBoard = await readProjectedGoal(dataRoot, address, {
      caller: ownerAfterNarrowR,
      toModel: false,
    });
    const memberBoard = await readProjectedGoal(dataRoot, address, {
      caller: memberAfterNarrowR,
      toModel: false,
    });
    expect(memberBoard).toEqual(ownerBoard);
    expect(ownerBoard.cards.find((c) => c.cardId === cardA.cardId)?.acceptedDelivery).toBeNull();
    expect(ownerBoard.board?.cardStates[cardC.cardId]?.blockedReasons).toContain(
      `waiting_dependency:${cardA.cardId}`
    );

    // Bump changeRevision so Coordinator wakes cleanly for dispatch(cardC), then assert dispatch MUST refuse.
    await client.write(target, goalOperations.ops['goal.entry.add'], {
      ...address,
      caller: ownerAfterNarrowR,
      actor: ownerActor,
      operation: 'goal.entry.add',
      requestId: randomUUID(),
      contentRoot,
      entry: {
        goalId,
        kind: 'note',
        cardId: cardC.cardId,
        cardRevision: cardC.revision,
        body: 'Check whether Card C may start.',
      },
    });
    await expect(dispatch(cardC, null, ownerAfterNarrowR)).rejects.toMatchObject({
      code: 'goal_task_not_allowed',
    });

    // Worker Task context for already-started Card B MUST project A's dependency as unavailable.
    const taskBContext = await readProjectedGoalTaskContext(
      dataRoot,
      { workspaceId, threadId: taskB.threadId, turnId: taskB.turnId },
      { caller: ownerAfterNarrowR }
    );
    expect(taskBContext).not.toBeNull();
    expect(taskBContext!.upstreamInputs).toEqual([
      expect.objectContaining({ kind: 'unavailable', sourceKind: 'item', readable: false }),
    ]);
    expect(JSON.stringify(taskBContext)).not.toContain('Open text-only sounding from Worker W.');

    // Fresh completion selection MUST exclude Card A from acceptedCards and name it in unresolvedWork.
    await client.write(target, goalOperations.ops['goal.entry.add'], {
      ...address,
      caller: ownerAfterNarrowR,
      actor: ownerActor,
      operation: 'goal.entry.add',
      requestId: randomUUID(),
      contentRoot,
      entry: {
        goalId,
        kind: 'note',
        cardId: null,
        cardRevision: null,
        body: 'Wake Coordinator for fresh completion check.',
      },
    });
    const { value: coordTurnId } = await client.write(target, goalWakeOperations.ops.wake, {
      owner,
      caller: CORE_CALLER,
      goalId,
      contentRoot,
      captureCoverage: { scope: 'server', value: 'off' },
    });
    expect(coordTurnId).toBeTruthy();
    try {
      const compReply = await client.write(target, goalOperations.ops['goal.completion.accept'], {
        ...address,
        caller: ownerAfterNarrowR,
        actor: ownerActor,
        coordinatorTurnId: coordTurnId!,
        operation: 'goal.completion.accept',
        requestId: randomUUID(),
        contentRoot,
        candidate: {
          intentRevision: 0,
          intent: 'Coordinate shared Workspace work',
          evidence: [],
          unresolvedWork: [],
          summary: 'Fresh completion check after R narrowed',
        },
      });
      const compReq = compReply.value.requests.find(
        (req) => req.state === 'pending' && req.operation === 'goal.completion.accept'
      );
      expect(compReq).toBeDefined();
      const cand = compReq!.exactIntent.candidate as {
        acceptedCards: unknown[];
        unresolvedWork: string[];
      };
      expect(cand.acceptedCards).toEqual([]);
      expect(cand.unresolvedWork.some((line) => line.includes(cardA.cardId))).toBe(true);
    } finally {
      await endTurn(coreHistory, coordTurnId!, { outcome: 'completed' });
    }
  });
});
