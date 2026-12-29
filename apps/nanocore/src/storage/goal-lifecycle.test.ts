import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { allocateEntityId, LifecycleGateError } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { goalOperations } from '../goals/goal-commands.js';
import { goalReaderOperations } from '../goals/goal-reader.js';
import { StoredGoalV1Schema } from '../goals/goal-retained-v1.js';
import { goalSettleOperations } from '../goals/goal-settle-operations.js';
import { settleGoal, stopGoal } from '../goals/goal-stop.js';
import { createTask } from '../goals/goal-tasks.js';
import { stopAgent } from '../history/agent-stop.js';
import { threadCommandOperations } from '../history/thread-command-operations.js';
import { hostsRuntimeTargetStorageOps } from '../hosts/nanohost-lifecycle.js';
import {
  countUnclosedWorkspaceAttemptsInTx,
  readThreadExecutionBarrierInTx,
} from '../runtime/execution-barrier.js';
import {
  executionTurnStorageOperations,
  mutateExecutionSandboxLifecycleOffMain,
} from '../runtime/execution-turn-storage-ops.js';
import { workerBackendSessionStorageOps } from '../runtime/worker-backend-session-storage-ops.js';
import {
  prepareWorkerStorageContributor,
  type WorkerStorageLayout,
} from '../runtime/worker-storage-binding-records.js';
import { mutateWorkerStorageBindingOffMain } from '../runtime/worker-storage-binding-storage-ops.js';
import { controlStoreFor } from './control-store.js';
import { getCoreStorageClient, shutdownCoreStorageClient } from './core-write-entry.js';
import { type GoalFact, goalState, readGoal } from './lifecycle-bindings-agents.js';
import {
  readTask,
  type TaskPatch,
  type TaskSettlementEvidence,
} from './lifecycle-bindings-tasks.js';
import { runLifecycleTransition } from './lifecycle-commit-p03.js';
import { CORE_CALLER, EMPTY_CLOSED_THREADS } from './storage-caller.js';
import { createStorageFixture, type StorageFixture } from './test-support/storage-fixture.js';
import { createNanoHostDatabase } from './user-database.js';
import { coreTarget, nanohostTarget, workspaceTarget } from './workspace-target.js';

const userId = 'usr_00000000-0000-7000-8000-000000000001';
const caller = {
  kind: 'user' as const,
  userId,
  isDeploymentAdministrator: false,
  closed: EMPTY_CLOSED_THREADS,
};
const actor = { kind: 'session' as const, userId };
let fixture: StorageFixture;
beforeEach(() => {
  fixture = createStorageFixture([userId]);
});
afterEach(() => fixture.close());

async function setup(missingChild = false) {
  const { dataRoot, workspaceId, workspace } = fixture;
  const client = getCoreStorageClient(dataRoot);
  const target = await workspaceTarget(dataRoot, workspaceId, { access: 'write' });
  const create = {
    caller,
    actor,
    workspaceId,
    operation: 'goal.create' as const,
    requestId: randomUUID(),
    intent: 'Map the lake.',
  };
  const view = (await client.write(target, goalOperations.ops['goal.create'], create)).value;
  const { goalId, threadId } = view.goal!;
  const subjectKey = { goalId, workspaceId };
  if (missingChild) {
    // A child citation whose Task record is absent. The owner has no operation that leaves one.
    workspace
      .prepare(
        'INSERT INTO goal_card_tasks(thread_id,goal_id,card_id,payload_json) VALUES(?,?,?,?)'
      )
      .run(allocateEntityId('th'), goalId, 'gc_test', '{}');
  }
  const store = controlStoreFor(workspace);
  function stop() {
    store.write((tx) =>
      stopAgent(
        {
          tx,
          owner: { kind: 'workspace', workspaceId },
          contentRoot: null,
          now: at,
          requestId: null,
          generation: 1,
        },
        { threadId, scopeKey: JSON.stringify([workspaceId, 1, 'goal', goalId]) },
        at
      )
    );
  }
  const state = () => store.read((tx) => goalState(readGoal(tx, subjectKey)!));
  const at = new Date().toISOString();
  function transition(
    edgeId: 'G1_' | 'G2_' | 'G3_' | 'G4_' | 'G5_' | 'G6_' | 'G7_',
    next: Partial<GoalFact>,
    policyAllows = true
  ) {
    return store.write((tx) => {
      const before = readGoal(tx, subjectKey)!.goal;
      return runLifecycleTransition(tx, {
        object: 'Goal',
        ownerModule: 'History',
        edgeId,
        subjectKey,
        originalKey: randomUUID(),
        expectedVersion: before.changeRevision,
        committedAt: at,
        evidence: {
          generation: 1,
          policyAllows,
          deadlineAt: new Date(Date.parse(at) + 60000).toISOString(),
        },
        decide: () => ({
          authorized: true,
          patch: { ...before, ...next, changeRevision: before.changeRevision + 1 },
        }),
      });
    });
  }
  return { state, transition, threadId, goalId, stop, client, create, target, at };
}

it('A-STO-30: the Workspace has no separate table of Goal Plan versions', () => {
  const tables = fixture.workspace
    .prepare(
      "SELECT name FROM sqlite_schema WHERE type = 'table' AND name IN ('goals', 'goal_cards', 'goal_card_tasks', 'goal_plan_versions') ORDER BY name"
    )
    .all();
  expect(tables).toEqual([{ name: 'goal_card_tasks' }, { name: 'goal_cards' }, { name: 'goals' }]);
});

it('goal.create checks the same Thread closure before returning a stored receipt', async () => {
  const { threadId, create, client, target } = await setup();
  const restricted = {
    ...caller,
    closed: { threadIds: [threadId], restrictedThreadIds: [], workspaceIds: [] },
  };
  await expect(
    client.write(target, goalOperations.ops['goal.create'], { ...create, caller: restricted })
  ).rejects.toMatchObject({ code: 'not_found' });
  await expect(
    client.read(target, goalOperations.ops.read, {
      threadId,
      workspaceId: fixture.workspaceId,
      caller: restricted,
    })
  ).rejects.toMatchObject({ code: 'not_found' });
});

it('G1_ and G2_ require current Policy to resume or pause; G7_ requires a stopped Coordinator', async () => {
  const { state, transition, at } = await setup();
  const pause = { paused: { reason: 'Away', actorId: userId, at } };
  expect(state()).toBe('Active');
  expect(() => transition('G2_', pause, false)).toThrow(LifecycleGateError);
  expect(state()).toBe('Active');
  transition('G2_', pause);
  expect(state()).toBe('Blocked');
  expect(() => transition('G1_', { paused: null }, false)).toThrow(LifecycleGateError);
  expect(state()).toBe('Blocked');
  transition('G1_', { paused: null });
  expect(state()).toBe('Active');
  const facts = { reason: 'Cancelled', actorId: userId, at };
  transition('G3_', { stopping: { ...facts, target_terminal: 'Cancelled' } });
  expect(state()).toBe('Stopping');
  expect(() => transition('G7_', { disposition: { kind: 'cancelled', ...facts } })).toThrow(
    LifecycleGateError
  );
  expect(state()).toBe('Stopping');
});

it('G4_ and G7_ never treat a missing child record as terminal evidence', async () => {
  const { state, transition, at, stop } = await setup(true);
  const facts = { reason: 'Cancelled', actorId: userId, at };
  transition('G2_', { paused: { reason: 'Away', actorId: userId, at } });
  expect(state()).toBe('Blocked');
  transition('G4_', { stopping: { ...facts, target_terminal: 'Cancelled' } });
  stop();
  expect(() => transition('G7_', { disposition: { kind: 'cancelled', ...facts } })).toThrow(
    LifecycleGateError
  );
  expect(state()).toBe('Stopping');
});

it('K3 refuses cleanup markers before terminal Task settlement and K5/K6/K7 require matching Execution evidence', async () => {
  const { workspaceId, workspace } = fixture;
  const { goalId, threadId, client, target, at } = await setup();
  const withCard = await client.write(target, goalOperations.ops['goal.card.create'], {
    workspaceId,
    threadId,
    goalId,
    caller,
    actor,
    operation: 'goal.card.create',
    requestId: randomUUID(),
    description: 'Survey the harbor',
    disposition: 'selected',
  });
  const cardId = withCard.value.cards[0]!.cardId;
  const taskThread = (
    await client.write(target, threadCommandOperations.ops.open, {
      owner: { kind: 'workspace', workspaceId },
      contentRoot: fixture.dataRoot,
      caller,
      actor: { kind: 'user', id: userId },
      authentication: null,
      userId,
      requestId: randomUUID(),
      name: 'Harbor survey Task',
      visibility: 'workspace',
      conversationId: null,
    })
  ).value;
  const store = controlStoreFor(workspace);
  const key = { workspaceId, threadId: taskThread.id, taskId: taskThread.id };
  const firstTurnId = allocateEntityId('tu');
  store.write((tx) =>
    createTask(
      {
        tx,
        owner: { kind: 'workspace', workspaceId },
        contentRoot: null,
        now: at,
        requestId: null,
        generation: 1,
      },
      workspaceId,
      {
        goalId,
        cardId,
        threadId: taskThread.id,
        turnId: firstTurnId,
        continuesTurnId: null,
        dependencies: [],
        taskSequence: 1,
        cardRevision: 1,
        intentRevision: 0,
        role: 'worker',
        deliveryItemId: null,
        requirementRevision: 0,
        cadenceTickAt: null,
        attempts: [
          {
            turnId: firstTurnId,
            continuesTurnId: null,
            dependencies: [],
            taskSequence: 1,
            cardRevision: 1,
            intentRevision: 0,
            role: 'worker',
            deliveryItemId: null,
            requirementRevision: 0,
            cadenceTickAt: null,
          },
        ],
      }
    )
  );
  const taskTransition = (
    edgeId: 'K3' | 'K5' | 'K6' | 'K7',
    patch: TaskPatch,
    evidence?: TaskSettlementEvidence
  ) =>
    store.write((tx) => {
      const before = readTask(tx, key)!.fact;
      return runLifecycleTransition(tx, {
        object: 'Task',
        ownerModule: 'History',
        edgeId,
        subjectKey: key,
        originalKey: randomUUID(),
        expectedVersion: before.revision,
        committedAt: at,
        ...(evidence ? { evidence } : {}),
        decide: () => ({ authorized: true, patch }),
      });
    });

  // K3 forbids setting cleanup_unresolved or unresolvedIds while entering Stopping.
  expect(() =>
    taskTransition('K3', { target_terminal: 'Cancelled', cleanup_unresolved: true })
  ).toThrow(LifecycleGateError);
  expect(() =>
    taskTransition('K3', { target_terminal: 'Cancelled', unresolvedIds: ['sandbox:sb_1'] })
  ).toThrow(LifecycleGateError);
  expect(store.read((tx) => readTask(tx, key)?.fact)).toMatchObject({
    state: 'Active',
    cleanup_unresolved: false,
    unresolvedIds: [],
  });

  // Valid K3 enters Stopping without cleanup markers; stop the Task Agent before terminal checks.
  taskTransition('K3', { target_terminal: 'Cancelled' });
  const stopping = store.read((tx) => readTask(tx, key)!.fact);
  expect(stopping).toMatchObject({
    state: 'Stopping',
    cleanup_unresolved: false,
    unresolvedIds: [],
  });
  store.write((tx) =>
    stopAgent(
      {
        tx,
        owner: { kind: 'workspace', workspaceId },
        contentRoot: null,
        now: at,
        requestId: null,
        generation: 1,
      },
      { threadId: taskThread.id, scopeKey: stopping.agentScopeKey },
      at
    )
  );

  // K5/K6/K7 refuse absent, waiting, or mismatched settlement evidence; K6 accepts matching quarantined evidence.
  const baseEnd = { terminalReason: 'Cancelled.', terminalReceiptKey: `end:${randomUUID()}` };
  expect(() =>
    taskTransition('K7', { ...baseEnd, cleanup_unresolved: false, unresolvedIds: [] })
  ).toThrow(LifecycleGateError);
  expect(() =>
    taskTransition(
      'K7',
      { ...baseEnd, cleanup_unresolved: false, unresolvedIds: [] },
      { kind: 'live', status: 'waiting', unresolvedIds: [] }
    )
  ).toThrow(LifecycleGateError);
  expect(() =>
    taskTransition(
      'K7',
      { ...baseEnd, cleanup_unresolved: true, unresolvedIds: ['sandbox:sb_1'] },
      { kind: 'live', status: 'quarantined', unresolvedIds: ['sandbox:sb_1'] }
    )
  ).toThrow(LifecycleGateError);
  expect(() =>
    taskTransition(
      'K6',
      { ...baseEnd, cleanup_unresolved: false, unresolvedIds: [] },
      { kind: 'live', status: 'quarantined', unresolvedIds: ['sandbox:sb_1'] }
    )
  ).toThrow(LifecycleGateError);
  taskTransition(
    'K6',
    { ...baseEnd, cleanup_unresolved: true, unresolvedIds: ['sandbox:sb_1'] },
    { kind: 'live', status: 'quarantined', unresolvedIds: ['sandbox:sb_1'] }
  );
  expect(store.read((tx) => readTask(tx, key)?.fact)).toMatchObject({
    state: 'Failed',
    cleanup_unresolved: true,
    unresolvedIds: ['sandbox:sb_1'],
  });
});

it('counts unclosed attempts before NanoHost exists and keeps an uncleaned backend session binding as a held claim with zero participant rows until cleaned', async () => {
  const { dataRoot, workspaceId, core } = fixture;
  const { goalId, threadId, client, target, at } = await setup();
  const withCard = await client.write(target, goalOperations.ops['goal.card.create'], {
    workspaceId,
    threadId,
    goalId,
    caller,
    actor,
    operation: 'goal.card.create',
    requestId: randomUUID(),
    description: 'Bind backend session before participant join',
    disposition: 'selected',
  });
  const cardId = withCard.value.cards[0]!.cardId;
  const taskThread = (
    await client.write(target, threadCommandOperations.ops.open, {
      owner: { kind: 'workspace', workspaceId },
      contentRoot: dataRoot,
      caller,
      actor: { kind: 'user', id: userId },
      authentication: null,
      userId,
      requestId: randomUUID(),
      name: 'Backend session claim Task',
      visibility: 'workspace',
      conversationId: null,
    })
  ).value;
  const turnId = allocateEntityId('tu');
  const attemptId = `att_${randomUUID()}`;
  const launchId = allocateEntityId('launch');
  const packageSnapshotId = `pkg_${randomUUID()}`;

  // Claim an Execution attempt while nanohost.sqlite has never been created.
  const claim = await client.write(
    coreTarget(dataRoot),
    executionTurnStorageOperations.ops.claimTurn,
    {
      caller: CORE_CALLER,
      queueEntryId: `qe_${randomUUID()}`,
      backendId: 'nanohost',
      requestId: randomUUID(),
      workspaceId,
      threadId: taskThread.id,
      turnId,
      inputId: `in_${randomUUID()}`,
      inputDigest: 'a'.repeat(64),
      triggerActor: { kind: 'user', id: userId },
      requestedAgentId: 'worker-default',
      attemptId,
      launchId,
      packageSnapshotId,
      workspaceRoots: [],
      othersWaiting: null,
    }
  );
  expect(claim.value).toMatchObject({ status: 'claimed', attemptId });

  controlStoreFor(core).read((coreTx) => {
    expect(countUnclosedWorkspaceAttemptsInTx(coreTx, workspaceId)).toBe(1);
    expect(
      readThreadExecutionBarrierInTx(
        { coreTx, dataRoot },
        { workspaceId, dbGeneration: 1, threadId: taskThread.id, now: at, mode: 'live' }
      )
    ).toMatchObject({ status: 'waiting', hasLiveWork: true, hasHeldClaims: true });
  });

  // Create NanoHost store cleanly at rest before opening nanohostTarget in the Storage Worker,
  // register a ready Host epoch, and write a materializing backend session with zero participants.
  createNanoHostDatabase(core, dataRoot);
  const hostTargetId = 'rt_claim_test';
  const deploymentId = 'dep_claim_test';
  const physicalEpoch = allocateEntityId('hepoch');
  const allocatedHost = (
    await client.write(nanohostTarget(dataRoot), hostsRuntimeTargetStorageOps.mutate, {
      kind: 'allocate',
      targetId: hostTargetId,
      identityId: 'host_claim_test',
      deploymentId,
      observedAt: at,
    })
  ).value!;
  await client.write(nanohostTarget(dataRoot), hostsRuntimeTargetStorageOps.mutate, {
    kind: 'ready',
    targetId: hostTargetId,
    identityId: 'host_claim_test',
    deploymentId,
    observedAt: at,
    connectionGeneration: allocatedHost.connectionGeneration,
    predecessorFenced: true,
    ready: true,
    freshEmpty: true,
    physicalEpoch,
    receiptStoreId: 'b'.repeat(64),
    hostSequence: 1,
    slotCount: 1,
  });
  await client.write(nanohostTarget(dataRoot), workerBackendSessionStorageOps.mutate, {
    kind: 'materializing',
    attemptId,
    identity: {
      launchId,
      backendKind: 'nanohost',
      backendSessionId: allocateEntityId('sbxi'),
      deploymentId,
      packageSnapshotId,
      runtimeTargetId: hostTargetId,
      stagingDirectoryRef: 'stage-1',
      transientProviderInstanceId: null,
    },
    backendVersion: '0.2.0',
    backendLineage: { kind: 'reference', imageRef: 'openkit/worker:test' },
    lineage: { workspaceId, threadId: taskThread.id, turnId },
    sandboxBindingRef: 'sbx_binding_before_participant_join',
    observedAt: at,
  });

  // Close the Core attempt row; zero unclosed attempts remain, yet the uncleaned backend session
  // binding STILL holds a claim even though no sandbox_participants row exists.
  await client.write(coreTarget(dataRoot), executionTurnStorageOperations.ops.updateAttempt, {
    caller: CORE_CALLER,
    kind: 'close',
    attemptId,
    terminalCause: 'worker_cancelled',
  });
  const readBarrierViaNanoHost = async () => {
    const Database = (await import('better-sqlite3')).default;
    const hostDb = new Database(nanohostTarget(dataRoot).dbPath, { fileMustExist: true });
    try {
      return controlStoreFor(core).read((coreTx) =>
        controlStoreFor(hostDb).read((nanohostTx) => ({
          unclosed: countUnclosedWorkspaceAttemptsInTx(coreTx, workspaceId),
          barrier: readThreadExecutionBarrierInTx(
            { coreTx, nanohostTx, dataRoot },
            { workspaceId, dbGeneration: 1, threadId: taskThread.id, now: at, mode: 'live' }
          ),
        }))
      );
    } finally {
      hostDb.close();
    }
  };
  expect(await readBarrierViaNanoHost()).toMatchObject({
    unclosed: 0,
    barrier: { status: 'waiting', hasLiveWork: true, hasHeldClaims: true },
  });

  // Cleaning the backend session through the Execution owner op clears the claim.
  for (const [fromState, toState] of [
    ['materializing', 'cleanup-pending'],
    ['cleanup-pending', 'physical-cleaned'],
    ['physical-cleaned', 'cleaned'],
  ] as const) {
    await client.write(nanohostTarget(dataRoot), workerBackendSessionStorageOps.mutate, {
      kind: 'transition',
      attemptId,
      fromState,
      toState,
      observedAt: at,
    });
  }
  expect(await readBarrierViaNanoHost()).toEqual({
    unclosed: 0,
    barrier: { status: 'clean', hasLiveWork: false, hasHeldClaims: false, unresolvedIds: [] },
  });
  expect(cardId).toBeTruthy();
});

it('Condition 6: unreadable NanoHost store projects work_state_unknown on authorized goal.read while settle and card.archive fail closed with recovery_required', async () => {
  const { dataRoot, workspaceId, workspace, core } = fixture;
  const { goalId, threadId, client, target, at } = await setup();
  const card1 = (
    await client.write(target, goalOperations.ops['goal.card.create'], {
      workspaceId,
      threadId,
      goalId,
      caller,
      actor,
      operation: 'goal.card.create',
      requestId: randomUUID(),
      description: 'Card with Worker Task',
      disposition: 'selected',
    })
  ).value.cards[0]!;
  const card2 = (
    await client.write(target, goalOperations.ops['goal.card.create'], {
      workspaceId,
      threadId,
      goalId,
      caller,
      actor,
      operation: 'goal.card.create',
      requestId: randomUUID(),
      description: 'Sibling card without Task',
      disposition: 'selected',
    })
  ).value.cards.find((c) => c.cardId !== card1.cardId)!;
  const siblingGoal = (
    await client.write(target, goalOperations.ops['goal.create'], {
      caller,
      actor,
      workspaceId,
      operation: 'goal.create',
      requestId: randomUUID(),
      intent: 'Clean sibling Goal',
    })
  ).value.goal!;

  const taskThread = (
    await client.write(target, threadCommandOperations.ops.open, {
      owner: { kind: 'workspace', workspaceId },
      contentRoot: dataRoot,
      caller,
      actor: { kind: 'user', id: userId },
      authentication: null,
      userId,
      requestId: randomUUID(),
      name: 'Task under unavailable NanoHost',
      visibility: 'workspace',
      conversationId: null,
    })
  ).value;
  const store = controlStoreFor(workspace);
  const taskSubject = { workspaceId, threadId: taskThread.id, taskId: taskThread.id };
  store.write((tx) => {
    const card1TurnId = allocateEntityId('tu');
    createTask(
      {
        tx,
        owner: { kind: 'workspace', workspaceId },
        contentRoot: null,
        now: at,
        requestId: null,
        generation: 1,
      },
      workspaceId,
      {
        goalId,
        cardId: card1.cardId,
        threadId: taskThread.id,
        turnId: card1TurnId,
        continuesTurnId: null,
        dependencies: [],
        taskSequence: 1,
        cardRevision: card1.revision,
        intentRevision: 0,
        role: 'worker',
        deliveryItemId: null,
        requirementRevision: 0,
        cadenceTickAt: null,
        attempts: [
          {
            turnId: card1TurnId,
            continuesTurnId: null,
            dependencies: [],
            taskSequence: 1,
            cardRevision: card1.revision,
            intentRevision: 0,
            role: 'worker',
            deliveryItemId: null,
            requirementRevision: 0,
            cadenceTickAt: null,
          },
        ],
      }
    );
    const beforeTask = readTask(tx, taskSubject)!.fact;
    runLifecycleTransition(tx, {
      object: 'Task',
      ownerModule: 'History',
      edgeId: 'K3',
      subjectKey: taskSubject,
      originalKey: randomUUID(),
      expectedVersion: beforeTask.revision,
      committedAt: at,
      decide: () => ({ authorized: true, patch: { target_terminal: 'Cancelled' } }),
    });
    stopAgent(
      {
        tx,
        owner: { kind: 'workspace', workspaceId },
        contentRoot: null,
        now: at,
        requestId: null,
        generation: 1,
      },
      { threadId: taskThread.id, scopeKey: beforeTask.agentScopeKey },
      at
    );
  });

  // Record NanoHost ownership via the real owner helper, then simulate NanoHost store loss.
  createNanoHostDatabase(core, dataRoot);
  if (workspace.open) workspace.close();
  if (core.open) core.close();
  await shutdownCoreStorageClient(dataRoot, { drain: true });
  const hostPath = nanohostTarget(dataRoot).dbPath;
  // write-time-exception: simulate unavailable NanoHost store after storage.server-owner:nanohost was recorded.
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    rmSync(`${hostPath}${suffix}`, { force: true });
  }

  const freshClient = getCoreStorageClient(dataRoot);
  const readTarget = await workspaceTarget(dataRoot, workspaceId, { access: 'read' });
  const writeTarget = await workspaceTarget(dataRoot, workspaceId, { access: 'write' });

  // Authorized Goal reads never fail on missing Host proof: Card 1 projects work_state_unknown,
  // Card 2 without a Task and Sibling Goal stay cleanly readable.
  const view1 = await freshClient.read(readTarget, goalReaderOperations.ops.read, {
    workspaceId,
    threadId,
    goalId,
    readableKnowledgePages: null,
    caller,
  });
  expect(view1.board?.cardStates[card1.cardId]?.blockedReasons).toContain('work_state_unknown');
  expect(view1.board?.cardStates[card2.cardId]?.blockedReasons ?? []).not.toContain(
    'work_state_unknown'
  );
  const siblingView = await freshClient.read(readTarget, goalReaderOperations.ops.read, {
    workspaceId,
    threadId: siblingGoal.threadId,
    goalId: siblingGoal.goalId,
    readableKnowledgePages: null,
    caller,
  });
  expect(siblingView.goal?.goalId).toBe(siblingGoal.goalId);

  // Mutating card.archive on Card 1 fails closed with recovery_required (never treats unreadable Host as clean).
  await expect(
    freshClient.write(writeTarget, goalOperations.ops['goal.change.propose'], {
      workspaceId,
      threadId,
      goalId,
      caller,
      actor,
      operation: 'goal.change.propose',
      requestId: randomUUID(),
      summary: 'Archive card while NanoHost is unavailable',
      applyDirectly: true,
      operations: [
        {
          op: 'card.archive',
          cardId: card1.cardId,
          expectedRevision: card1.revision,
          reason: 'Must refuse without Host proof.',
        },
      ],
    })
  ).rejects.toMatchObject({ code: 'recovery_required' });

  // Settling Goal 1 fails closed with recovery_required too.
  await expect(
    freshClient.write(writeTarget, goalSettleOperations.ops.settle, {
      owner: { kind: 'workspace', workspaceId },
      caller: CORE_CALLER,
      goalId,
      contentRoot: dataRoot,
    })
  ).rejects.toMatchObject({ code: 'recovery_required' });
});

it('R4 §1.3: preserves 256-character Host identity and origin_physical_epoch across two distinct participant occurrence refs before and after late J2/S13 cleanup', async () => {
  const LONG_HOST_ID = `h_${'a'.repeat(254)}`;
  expect(LONG_HOST_ID).toHaveLength(256);

  const { dataRoot, workspaceId, core, workspace } = fixture;
  const { goalId, threadId } = await setup();
  const client = getCoreStorageClient(dataRoot);
  const writeTarget = await workspaceTarget(dataRoot, workspaceId, { access: 'write' });
  const at = '2026-12-29T12:00:00.000Z';
  const stopDeadlineAt = '2026-12-29T12:01:00.000Z';
  const afterDeadline = '2026-12-29T12:05:00.000Z';
  const originEpoch = allocateEntityId('hepoch');
  const receiptStoreId = 'c'.repeat(64);
  const imageDigest = `sha256:${'a'.repeat(64)}`;
  const layout: WorkerStorageLayout = {
    family: null,
    version: null,
    platform: { os: 'linux', architecture: 'x86_64' },
    uid: 1000,
    gid: 1000,
    workingDirectory: '/workspace',
    targets: [{ target: '/workspace' }],
  };

  const cardView = (
    await client.write(writeTarget, goalOperations.ops['goal.card.create'], {
      caller,
      actor,
      workspaceId,
      threadId,
      goalId,
      operation: 'goal.card.create',
      requestId: randomUUID(),
      description: 'Hold two distinct participant occurrences',
    })
  ).value;
  const cardId = cardView.cards[0]!.cardId;
  const taskThread = (
    await client.write(writeTarget, threadCommandOperations.ops.open, {
      owner: { kind: 'workspace', workspaceId },
      contentRoot: dataRoot,
      caller,
      actor: { kind: 'user', id: userId },
      authentication: null,
      userId,
      requestId: randomUUID(),
      name: 'Long Host task',
      visibility: 'workspace',
      conversationId: null,
    })
  ).value;

  const turn1 = allocateEntityId('tu');
  const turn2 = allocateEntityId('tu');
  controlStoreFor(workspace).write((tx) => {
    createTask(
      {
        tx,
        owner: { kind: 'workspace', workspaceId },
        contentRoot: null,
        now: at,
        requestId: null,
        generation: 1,
      },
      workspaceId,
      {
        goalId,
        cardId,
        threadId: taskThread.id,
        turnId: turn1,
        continuesTurnId: null,
        dependencies: [],
        taskSequence: 1,
        cardRevision: 1,
        intentRevision: 0,
        role: 'worker',
        deliveryItemId: null,
        requirementRevision: 0,
        cadenceTickAt: null,
        attempts: [
          {
            turnId: turn1,
            continuesTurnId: null,
            dependencies: [],
            taskSequence: 1,
            cardRevision: 1,
            intentRevision: 0,
            role: 'worker',
            deliveryItemId: null,
            requirementRevision: 0,
            cadenceTickAt: null,
          },
        ],
      }
    );
  });

  createNanoHostDatabase(core, dataRoot);
  const allocatedLongHost = (
    await client.write(nanohostTarget(dataRoot), hostsRuntimeTargetStorageOps.mutate, {
      kind: 'allocate',
      targetId: LONG_HOST_ID,
      identityId: LONG_HOST_ID,
      deploymentId: 'dep_long_host',
      observedAt: at,
    })
  ).value!;
  await client.write(nanohostTarget(dataRoot), hostsRuntimeTargetStorageOps.mutate, {
    kind: 'ready',
    targetId: LONG_HOST_ID,
    identityId: LONG_HOST_ID,
    deploymentId: 'dep_long_host',
    connectionGeneration: allocatedLongHost.connectionGeneration,
    predecessorFenced: true,
    ready: true,
    freshEmpty: true,
    physicalEpoch: originEpoch,
    receiptStoreId,
    hostSequence: 1,
    slotCount: 4,
    observedAt: at,
  });

  const makeOccurrence = async (turnId: string, index: number) => {
    const attemptId = `att_${randomUUID()}`;
    const launchId = allocateEntityId('launch');
    const packageSnapshotId = `pkg_${randomUUID()}`;
    const storageRef = allocateEntityId('wst');
    const sandboxRuntimeId = allocateEntityId('sbxi');
    const participantId = allocateEntityId('sp');
    const sandboxBindingRef = `sbind_${sandboxRuntimeId}`;
    await client.write(coreTarget(dataRoot), executionTurnStorageOperations.ops.claimTurn, {
      caller: CORE_CALLER,
      queueEntryId: `qe_${randomUUID()}`,
      backendId: 'nanohost',
      requestId: randomUUID(),
      workspaceId,
      threadId: taskThread.id,
      turnId,
      inputId: `in_${randomUUID()}`,
      inputDigest: 'b'.repeat(64),
      triggerActor: { kind: 'user', id: userId },
      requestedAgentId: 'worker-default',
      attemptId,
      launchId,
      packageSnapshotId,
      workspaceRoots: [],
      othersWaiting: null,
    });
    const contributor = prepareWorkerStorageContributor(
      { storageRef, workspaceId, contributors: [] },
      { workspaceId, threadId: taskThread.id, responsibleUserId: userId, layout, purpose: 'work' },
      at,
      1
    );
    const reserved = await mutateWorkerStorageBindingOffMain(dataRoot, {
      kind: 'create-and-reserve',
      storageRef,
      expectedRevision: 1,
      deploymentId: 'dep_long_host',
      runtimeTargetId: LONG_HOST_ID,
      workspaceId,
      layout,
      responsibleUserId: userId,
      threadId: taskThread.id,
      purpose: 'work',
      launchId,
      sandboxBindingRef,
      authorizedContributorRefs: [contributor.contributorRef],
      hostStoreId: receiptStoreId,
      sandboxAllocation: {
        sandboxRuntimeId,
        originPhysicalEpoch: originEpoch,
        sandboxBindingRef,
        sandboxIntegrationBindingRef: `sibind_${sandboxRuntimeId}`,
        sandboxCompatibilityKey: `compat-v2:${String(index).repeat(64)}`,
        imageDigest,
        environmentClass: 'default',
        maxOpenSessions: 4,
        maxHarnesses: 2,
        maxActiveTurns: 1,
        createRequestId: `creq_${sandboxRuntimeId}`,
        allocDeadlineAt: '2099-01-01T00:05:00.000Z',
      },
    });
    await mutateWorkerStorageBindingOffMain(dataRoot, {
      kind: 'activate',
      storageRef,
      expectedRevision: reserved.revision,
      attachmentGeneration: reserved.attachmentGeneration,
      sandboxBindingRef,
      targets: reserved.targets.map((target) => ({ ...target, initialized: true })),
      createOriginPhysicalEpoch: originEpoch,
    });
    await mutateExecutionSandboxLifecycleOffMain(dataRoot, {
      kind: 'sandbox-ready',
      sandboxRuntimeId,
      physicalEpoch: originEpoch,
      receiptStoreId,
      createRequestId: `creq_${sandboxRuntimeId}`,
    });
    await mutateExecutionSandboxLifecycleOffMain(dataRoot, {
      kind: 'join-participant',
      sandboxRuntimeId,
      sandboxBindingRef,
      workspaceId,
      threadId: taskThread.id,
      turnId,
      attemptId,
      launchId,
      agentId: 'worker-default',
      principalId: userId,
      adapterId: 'codex',
      adapterVersion: '0.180.0',
      runtimeFamily: 'codex',
      imageDigest,
      storageRef,
      attachmentGeneration: reserved.attachmentGeneration,
      workSlotRef: contributor.workSlotRef,
      harnessInstanceId: `hinst_${randomUUID()}`,
      harnessHandleId: `hnd_${randomUUID()}`,
      participantId,
    });
    await client.write(nanohostTarget(dataRoot), workerBackendSessionStorageOps.mutate, {
      kind: 'materializing',
      attemptId,
      identity: {
        launchId,
        backendKind: 'nanohost',
        backendSessionId: sandboxRuntimeId,
        deploymentId: 'dep_long_host',
        packageSnapshotId,
        runtimeTargetId: LONG_HOST_ID,
        stagingDirectoryRef: `stage_${index}`,
        transientProviderInstanceId: null,
      },
      backendVersion: '0.2.0',
      backendLineage: { kind: 'reference', imageRef: 'openkit/worker:test' },
      lineage: { workspaceId, threadId: taskThread.id, turnId },
      sandboxBindingRef,
      observedAt: at,
    });
    await mutateExecutionSandboxLifecycleOffMain(dataRoot, {
      kind: 'begin-stop',
      sandboxRuntimeId,
      stopRequestId: `sreq_${sandboxRuntimeId}`,
      stopDeadlineAt,
    });
    await mutateExecutionSandboxLifecycleOffMain(dataRoot, {
      kind: 'mark-lost',
      sandboxRuntimeId,
      reason: 'stop-expired',
    });
    await client.write(coreTarget(dataRoot), executionTurnStorageOperations.ops.updateAttempt, {
      caller: CORE_CALLER,
      kind: 'close',
      attemptId,
      terminalCause: 'host-lost',
    });
    return {
      attemptId,
      sandboxRuntimeId,
      participantId,
      storageRef,
      expectedRef: `participant:${participantId}@${sandboxRuntimeId}`,
    };
  };

  const occ1 = await makeOccurrence(turn1, 1);
  const occ2 = await makeOccurrence(turn2, 2);
  expect(occ1.expectedRef.length).toBeLessThanOrEqual(160);
  expect(occ2.expectedRef.length).toBeLessThanOrEqual(160);
  expect(occ1.expectedRef).not.toBe(occ2.expectedRef);

  const hostDb = new Database(nanohostTarget(dataRoot).dbPath, { fileMustExist: true });
  try {
    let barrierRefs: readonly string[] = [];
    controlStoreFor(core).read((coreTx) => {
      controlStoreFor(hostDb).read((nanohostTx) => {
        const verdict = readThreadExecutionBarrierInTx(
          { coreTx, nanohostTx, dataRoot },
          {
            workspaceId,
            dbGeneration: 1,
            threadId: taskThread.id,
            now: afterDeadline,
            mode: 'live',
          }
        );
        expect(verdict.status).toBe('quarantined');
        expect(verdict.unresolvedIds).toContain(occ1.expectedRef);
        expect(verdict.unresolvedIds).toContain(occ2.expectedRef);
        for (const ref of verdict.unresolvedIds) expect(ref.length).toBeLessThanOrEqual(160);
        barrierRefs = verdict.unresolvedIds;
      });
    });

    // Run the real Goal owner stopGoal (G3/K3) + settleGoal (K6/G6_) past stop_deadline_at.
    controlStoreFor(core).read((coreTx) => {
      controlStoreFor(hostDb).read((nanohostTx) => {
        controlStoreFor(workspace).write((tx) => {
          const writer = {
            tx,
            coreTx,
            nanohostTx,
            dataRoot,
            owner: { kind: 'workspace' as const, workspaceId },
            contentRoot: null,
            now: afterDeadline,
            requestId: null,
            generation: 1,
          };
          stopGoal(writer, readGoal(tx, { workspaceId, goalId })!, {
            originalKey: randomUUID(),
            actor: { kind: 'user', id: userId },
            reason: 'Cancelled by owner',
            target: 'Cancelled',
          });
          settleGoal(writer, readGoal(tx, { workspaceId, goalId })!);
          const storedGoalRow = tx.get<{ payload_json: string }>(
            'SELECT payload_json FROM goals WHERE goal_id = ?',
            goalId
          )!;
          const parsedGoal = StoredGoalV1Schema.parse(JSON.parse(storedGoalRow.payload_json));
          expect(parsedGoal.disposition?.kind).toBe('failed');
          if (parsedGoal.disposition?.kind === 'failed') {
            expect(parsedGoal.disposition.unresolvedIds).toEqual([...barrierRefs]);
          }
        });
      });
    });

    const resolveBothFromHost = () =>
      [occ1.expectedRef, occ2.expectedRef].map((ref) => {
        const match = /^participant:(sp_[^@]+)@(sbxi_.+)$/.exec(ref)!;
        const row = hostDb
          .prepare(
            `SELECT s.runtime_target_id AS targetId, s.origin_physical_epoch AS originEpoch
             FROM sandbox_participants p
             JOIN sandbox_runtime_records s ON s.sandbox_runtime_id = p.sandbox_incarnation
             WHERE p.participant_id = ? AND p.sandbox_incarnation = ?`
          )
          .get(match[1], match[2]) as { targetId: string; originEpoch: string };
        expect(row.targetId).toBe(LONG_HOST_ID);
        expect(row.originEpoch).toBe(originEpoch);
        return row;
      });

    const resolvedBefore = resolveBothFromHost();

    // Late J2 + S13 cleanup under a successor Host epoch disposes both participants and stops
    // both Sandboxes; the stored occurrence refs STILL resolve to the exact 256-char Host ID and
    // the ORIGINAL origin_physical_epoch (never the successor Host epoch).
    for (const occ of [occ1, occ2]) {
      await mutateExecutionSandboxLifecycleOffMain(dataRoot, {
        kind: 'dispose-participant',
        sandboxRuntimeId: occ.sandboxRuntimeId,
        participantId: occ.participantId,
        closeRef: `sreq_${occ.sandboxRuntimeId}`,
        proof: { kind: 'member-stopped', physicalEpoch: originEpoch, receiptStoreId },
      });
    }
    await client.write(nanohostTarget(dataRoot), hostsRuntimeTargetStorageOps.mutate, {
      kind: 'close',
      targetId: LONG_HOST_ID,
      closedGeneration: allocatedLongHost.connectionGeneration,
      authoritativeGeneration: null,
      observedAt: afterDeadline,
    });
    await client.write(nanohostTarget(dataRoot), hostsRuntimeTargetStorageOps.mutate, {
      kind: 'lease-expired',
      targetId: LONG_HOST_ID,
      expectedPhysicalEpoch: originEpoch,
      observedAt: afterDeadline,
    });
    const successorEpoch = allocateEntityId('hepoch');
    const reallocatedLongHost = (
      await client.write(nanohostTarget(dataRoot), hostsRuntimeTargetStorageOps.mutate, {
        kind: 'allocate',
        targetId: LONG_HOST_ID,
        identityId: LONG_HOST_ID,
        deploymentId: 'dep_long_host',
        observedAt: afterDeadline,
      })
    ).value!;
    await client.write(nanohostTarget(dataRoot), hostsRuntimeTargetStorageOps.mutate, {
      kind: 'ready',
      targetId: LONG_HOST_ID,
      identityId: LONG_HOST_ID,
      deploymentId: 'dep_long_host',
      connectionGeneration: reallocatedLongHost.connectionGeneration,
      predecessorFenced: true,
      ready: true,
      freshEmpty: true,
      physicalEpoch: successorEpoch,
      receiptStoreId,
      hostSequence: 2,
      slotCount: 4,
      observedAt: afterDeadline,
    });
    for (const occ of [occ1, occ2]) {
      await mutateExecutionSandboxLifecycleOffMain(dataRoot, {
        kind: 'complete-stop',
        sandboxRuntimeId: occ.sandboxRuntimeId,
        physicalEpoch: successorEpoch,
        receiptStoreId,
        stopProof: {
          kind: 'epoch-replacement',
          successorPhysicalEpoch: successorEpoch,
          highestCarriedGeneration: allocatedLongHost.connectionGeneration,
        },
      });
    }

    expect(resolveBothFromHost()).toEqual(resolvedBefore);
    expect(resolvedBefore.every((row) => row.originEpoch !== successorEpoch)).toBe(true);
    controlStoreFor(core).read((coreTx) => {
      controlStoreFor(hostDb).read((nanohostTx) => {
        expect(
          readThreadExecutionBarrierInTx(
            { coreTx, nanohostTx, dataRoot },
            {
              workspaceId,
              dbGeneration: 1,
              threadId: taskThread.id,
              now: afterDeadline,
              mode: 'live',
            }
          )
        ).toEqual({
          status: 'clean',
          hasLiveWork: false,
          hasHeldClaims: false,
          unresolvedIds: [],
        });
      });
    });
  } finally {
    hostDb.close();
  }
});
