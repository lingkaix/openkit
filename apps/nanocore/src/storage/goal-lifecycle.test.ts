import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { allocateEntityId, type Item, LifecycleGateError } from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { goalOperations } from '../goals/goal-commands.js';
import { goalReaderOperations } from '../goals/goal-reader.js';
import { StoredGoalV1Schema } from '../goals/goal-retained-v1.js';
import { goalSettleOperations } from '../goals/goal-settle-operations.js';
import { settleGoal, stopGoal } from '../goals/goal-stop.js';
import { createTask, settleTask, stopTask } from '../goals/goal-tasks.js';
import { goalWakeOperations } from '../goals/goal-wake-operations.js';
import { stopAgent } from '../history/agent-stop.js';
import { gateStorageOperations } from '../history/gate.js';
import { selectGateRow } from '../history/gate-records.js';
import { readThreadRow } from '../history/history-records.js';
import { createTurn, endTurn } from '../history/history-turns.js';
import { threadCommandOperations } from '../history/thread-command-operations.js';
import { previewCascadeImpact } from '../history/work-lineage.js';
import { hostsRuntimeTargetStorageOps } from '../hosts/nanohost-lifecycle.js';
import {
  countUnclosedWorkspaceAttemptsInTx,
  readThreadExecutionBarrierInTx,
} from '../runtime/execution-barrier.js';
import {
  executionTurnStorageOperations,
  mutateExecutionSandboxLifecycleOffMain,
} from '../runtime/execution-turn-storage-ops.js';
import { stoppedWorkStorageOperations } from '../runtime/stopped-work-storage.js';
import { workerBackendSessionStorageOps } from '../runtime/worker-backend-session-storage-ops.js';
import {
  prepareWorkerStorageContributor,
  type WorkerStorageLayout,
} from '../runtime/worker-storage-binding-records.js';
import {
  mutateWorkerStorageBindingOffMain,
  readWorkerStorageBindingOffMain,
} from '../runtime/worker-storage-binding-storage-ops.js';
import { workspaceStorageOperations } from '../workspace/workspace-storage-operations.js';
import { contentMount } from './content-body.js';
import { controlStoreFor } from './control-store.js';
import { getCoreStorageClient, shutdownCoreStorageClient } from './core-write-entry.js';
import type { StorageWriteTx } from './core-write-operation-table.js';
import { type GoalFact, goalState, readAgent, readGoal } from './lifecycle-bindings-agents.js';
import {
  readTask,
  type TaskPatch,
  type TaskSettlementEvidence,
} from './lifecycle-bindings-tasks.js';
import { runLifecycleTransition } from './lifecycle-commit-p03.js';
import { CORE_CALLER, EMPTY_CLOSED_THREADS } from './storage-caller.js';
import { fenceHost } from './test-support/fenced-host.js';
import {
  addWorkspace,
  createStorageFixture,
  type StorageFixture,
  seedFixtureUsers,
} from './test-support/storage-fixture.js';
import { seedMaterializedIdleVolume } from './test-support/worker-environment-fixture.js';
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

const writerOf = (tx: StorageWriteTx, workspaceId: string) => ({
  ...{ tx, owner: { kind: 'workspace' as const, workspaceId }, contentRoot: null },
  ...{ now: new Date().toISOString(), requestId: null, generation: 1 },
});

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
  // [C-G2_]
  expect(state()).toBe('Blocked');
  expect(() => transition('G1_', { paused: null }, false)).toThrow(LifecycleGateError);
  expect(state()).toBe('Blocked');
  transition('G1_', { paused: null });
  // [C-G1_]
  expect(state()).toBe('Active');
  const facts = { reason: 'Cancelled', actorId: userId, at };
  transition('G3_', { stopping: { ...facts, target_terminal: 'Cancelled' } });
  // [C-G3_]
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
  // [C-G4_]
  expect(state()).toBe('Stopping');
});

it('a stopped Goal Agent takes no new Turn', async () => {
  const { workspaceId, dataRoot, workspace } = fixture;
  const { goalId, threadId, stop, client, target } = await setup();
  const owner = { kind: 'workspace' as const, workspaceId };
  const store = controlStoreFor(workspace);
  const change = (description: string) =>
    client.write(target, goalOperations.ops['goal.card.create'], {
      ...{ workspaceId, threadId, goalId, caller, actor },
      operation: 'goal.card.create',
      requestId: randomUUID(),
      description,
      disposition: 'selected',
    });
  const wake = () =>
    client.write(target, goalWakeOperations.ops.wake, {
      ...{ owner, goalId, caller: CORE_CALLER },
      contentRoot: contentMount(dataRoot, owner).root,
      captureCoverage: { scope: 'server', value: 'off' },
    });
  const turnCount = () => workspace.prepare('SELECT count(*) FROM control_turns').pluck().get();
  const finish = (turnId: string) =>
    store.write((tx) => endTurn(writerOf(tx, workspaceId), turnId, { outcome: 'completed' }));

  // The same change starts a Turn as long as the Agent is active.
  for (const description of ['Sound the channel', 'Mark the shoals']) {
    await change(description);
    const { value: turnId } = await wake();
    expect(turnId).toEqual(expect.any(String));
    finish(turnId!);
  }

  await change('Draw the chart');
  stop();
  const before = turnCount();
  await expect(wake()).rejects.toMatchObject({ code: 'conflict' });
  const agentKey = { threadId, scopeKey: JSON.stringify([workspaceId, 1, 'goal', goalId]) };
  expect(store.read((tx) => readAgent(tx, agentKey)?.fact)).toMatchObject({
    state: 'Stopped',
    active_turn_id: null,
  });
  expect(turnCount()).toBe(before);
});

it('a stopped Task Agent takes no new Turn, although its Task is active', async () => {
  const { workspaceId, workspace } = fixture;
  const { goalId, threadId, client, target, at } = await setup();
  const owner = { kind: 'workspace' as const, workspaceId };
  const store = controlStoreFor(workspace);
  const { value: board } = await client.write(target, goalOperations.ops['goal.card.create'], {
    ...{ workspaceId, threadId, goalId, caller, actor },
    operation: 'goal.card.create',
    requestId: randomUUID(),
    description: 'Survey the harbor',
    disposition: 'selected',
  });
  const card = board.cards[0]!;
  const { value: taskThread } = await client.write(target, threadCommandOperations.ops.open, {
    ...{ owner, caller, userId },
    contentRoot: fixture.dataRoot,
    actor: { kind: 'user', id: userId },
    authentication: null,
    requestId: randomUUID(),
    name: 'Harbor survey Task',
    visibility: 'workspace',
    conversationId: null,
  });
  const turnIds = [allocateEntityId('tu'), allocateEntityId('tu'), allocateEntityId('tu')];
  const attempt = {
    turnId: turnIds[0]!,
    continuesTurnId: null,
    dependencies: [],
    taskSequence: 1,
    cardRevision: card.revision,
    intentRevision: 0,
    role: 'worker' as const,
    deliveryItemId: null,
    requirementRevision: 0,
    cadenceTickAt: null,
  };
  store.write((tx) =>
    createTask(writerOf(tx, workspaceId), workspaceId, {
      ...{ goalId, cardId: card.cardId, threadId: taskThread.id },
      ...attempt,
      attempts: [attempt],
    })
  );
  const key = { workspaceId, threadId: taskThread.id, taskId: taskThread.id };
  const task = () => store.read((tx) => readTask(tx, key)!.fact);
  const agentKey = { threadId: taskThread.id, scopeKey: task().agentScopeKey };
  const start = (id: string) =>
    store.write((tx) =>
      createTurn(writerOf(tx, workspaceId), readThreadRow(tx, owner, taskThread.id)!, {
        turn: {
          ...{ id, owner, threadId: taskThread.id },
          triggerActor: { kind: 'user', id: userId },
          agentId: 'worker-default',
          error: null,
          configVersion: null,
          startedAt: at,
          completedAt: null,
          durationMs: null,
        },
        preview: 'Survey',
        start: true,
        captureCoverage: null,
      })
    );

  const turnCount = () => workspace.prepare('SELECT count(*) FROM control_turns').pluck().get();

  // The same Turn starts as long as the Agent is active.
  for (const id of turnIds.slice(0, 2)) {
    start(id);
    store.write((tx) => endTurn(writerOf(tx, workspaceId), id, { outcome: 'completed' }));
  }

  store.write((tx) => stopAgent(writerOf(tx, workspaceId), agentKey, at));
  expect(task().state).toBe('Active');
  const before = turnCount();
  expect(() => start(turnIds[2]!)).toThrow(expect.objectContaining({ code: 'conflict' }));
  expect(store.read((tx) => readAgent(tx, agentKey)?.fact)).toMatchObject({
    state: 'Stopped',
    active_turn_id: null,
  });
  expect(turnCount()).toBe(before);
});

it.each(['Completed', 'Cancelled'] as const)(
  'ends a stopped Task as %s, as its stop asked, once nothing works for it',
  async (target) => {
    const { dataRoot, workspaceId, workspace, core } = fixture;
    const { goalId, threadId, client, target: storage } = await setup();
    createNanoHostDatabase(core, dataRoot);
    const owner = { kind: 'workspace' as const, workspaceId };
    const store = controlStoreFor(workspace);
    const { value: board } = await client.write(storage, goalOperations.ops['goal.card.create'], {
      ...{ workspaceId, threadId, goalId, caller, actor },
      operation: 'goal.card.create',
      requestId: randomUUID(),
      description: 'Survey the harbor',
      disposition: 'selected',
    });
    const { value: taskThread } = await client.write(storage, threadCommandOperations.ops.open, {
      ...{ owner, caller, userId },
      contentRoot: fixture.dataRoot,
      actor: { kind: 'user', id: userId },
      authentication: null,
      requestId: randomUUID(),
      name: 'Harbor survey Task',
      visibility: 'workspace',
      conversationId: null,
    });
    const attempt = {
      turnId: allocateEntityId('tu'),
      continuesTurnId: null,
      dependencies: [],
      taskSequence: 1,
      cardRevision: board.cards[0]!.revision,
      intentRevision: 0,
      role: 'worker' as const,
      deliveryItemId: null,
      requirementRevision: 0,
      cadenceTickAt: null,
    };
    store.write((tx) =>
      createTask(writerOf(tx, workspaceId), workspaceId, {
        ...{ goalId, cardId: board.cards[0]!.cardId, threadId: taskThread.id },
        ...attempt,
        attempts: [attempt],
      })
    );
    const key = { workspaceId, threadId: taskThread.id, taskId: taskThread.id };
    const task = () => store.read((tx) => readTask(tx, key)!.fact);
    const person = { kind: 'user' as const, id: userId };

    store.write((tx) =>
      stopTask(writerOf(tx, workspaceId), readTask(tx, key)!, {
        ...{ actor: person, reason: 'Enough is known.', target },
      })
    );
    expect(task()).toMatchObject({ state: 'Stopping', target_terminal: target });

    // Settlement reads what Execution still holds, from Core and from the Hosts.
    const hostDb = new Database(nanohostTarget(dataRoot).dbPath, { fileMustExist: true });
    try {
      controlStoreFor(core).read((coreTx) => {
        controlStoreFor(hostDb).read((nanohostTx) => {
          store.write((tx) => {
            const writer = { ...writerOf(tx, workspaceId), coreTx, nanohostTx, dataRoot };
            settleTask(writer, readTask(tx, key)!, person);
          });
        });
      });
    } finally {
      hostDb.close();
    }
    // [C-K5, C-K7]
    expect(task()).toMatchObject({ state: target, cleanup_unresolved: false, unresolvedIds: [] });
  }
);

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
  // [C-K3]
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
    taskTransition('K5', { ...baseEnd, cleanup_unresolved: false, unresolvedIds: [] })
  ).toThrow(LifecycleGateError);
  expect(() =>
    taskTransition(
      'K5',
      { ...baseEnd, cleanup_unresolved: false, unresolvedIds: [] },
      { kind: 'live', status: 'waiting', unresolvedIds: [] }
    )
  ).toThrow(LifecycleGateError);
  expect(() =>
    taskTransition(
      'K5',
      { ...baseEnd, cleanup_unresolved: true, unresolvedIds: ['sandbox:sb_1'] },
      { kind: 'live', status: 'quarantined', unresolvedIds: ['sandbox:sb_1'] }
    )
  ).toThrow(LifecycleGateError);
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
  // [C-K6]
  expect(store.read((tx) => readTask(tx, key)?.fact)).toMatchObject({
    state: 'Failed',
    cleanup_unresolved: true,
    unresolvedIds: ['sandbox:sb_1'],
  });

  // Separate Task verifies K5 requires matching clean Execution evidence and completes cleanly.
  const completeThread = (
    await client.write(target, threadCommandOperations.ops.open, {
      owner: { kind: 'workspace', workspaceId },
      contentRoot: fixture.dataRoot,
      caller,
      actor: { kind: 'user', id: userId },
      authentication: null,
      userId,
      requestId: randomUUID(),
      name: 'Harbor completion Task',
      visibility: 'workspace',
      conversationId: null,
    })
  ).value;
  const completeKey = { workspaceId, threadId: completeThread.id, taskId: completeThread.id };
  const completeTurnId = allocateEntityId('tu');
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
        threadId: completeThread.id,
        turnId: completeTurnId,
        continuesTurnId: null,
        dependencies: [],
        taskSequence: 2,
        cardRevision: 1,
        intentRevision: 0,
        role: 'worker',
        deliveryItemId: null,
        requirementRevision: 0,
        cadenceTickAt: null,
        attempts: [
          {
            turnId: completeTurnId,
            continuesTurnId: null,
            dependencies: [],
            taskSequence: 2,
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
  const completeTransition = (
    edgeId: 'K3' | 'K5',
    patch: TaskPatch,
    evidence?: TaskSettlementEvidence
  ) =>
    store.write((tx) => {
      const before = readTask(tx, completeKey)!.fact;
      return runLifecycleTransition(tx, {
        object: 'Task',
        ownerModule: 'History',
        edgeId,
        subjectKey: completeKey,
        originalKey: randomUUID(),
        expectedVersion: before.revision,
        committedAt: at,
        ...(evidence ? { evidence } : {}),
        decide: () => ({ authorized: true, patch }),
      });
    });
  completeTransition('K3', { target_terminal: 'Completed' });
  const completeStopping = store.read((tx) => readTask(tx, completeKey)!.fact);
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
      { threadId: completeThread.id, scopeKey: completeStopping.agentScopeKey },
      at
    )
  );
  const completeEnd = { terminalReason: 'Completed.', terminalReceiptKey: `end:${randomUUID()}` };
  expect(() =>
    completeTransition('K5', { ...completeEnd, cleanup_unresolved: false, unresolvedIds: [] })
  ).toThrow(LifecycleGateError);
  expect(() =>
    completeTransition(
      'K5',
      { ...completeEnd, cleanup_unresolved: false, unresolvedIds: [] },
      { kind: 'live', status: 'waiting', unresolvedIds: [] }
    )
  ).toThrow(LifecycleGateError);
  expect(() =>
    completeTransition(
      'K5',
      { ...completeEnd, cleanup_unresolved: true, unresolvedIds: ['sandbox:sb_1'] },
      { kind: 'live', status: 'quarantined', unresolvedIds: ['sandbox:sb_1'] }
    )
  ).toThrow(LifecycleGateError);
  completeTransition(
    'K5',
    { ...completeEnd, cleanup_unresolved: false, unresolvedIds: [] },
    { kind: 'live', status: 'clean', unresolvedIds: [] }
  );
  expect(store.read((tx) => readTask(tx, completeKey)?.fact)).toMatchObject({
    state: 'Completed',
    cleanup_unresolved: false,
    unresolvedIds: [],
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

it('unreadable NanoHost store projects work_state_unknown on authorized goal.read while settle and card.archive fail closed with recovery_required', async () => {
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

it('preserves 256-character Host identity and origin_physical_epoch across two distinct participant occurrence refs before and after late J2/S13 cleanup', async () => {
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

const TEST_STORAGE_LAYOUT: WorkerStorageLayout = {
  family: null,
  version: null,
  platform: { os: 'linux', architecture: 'x86_64' },
  uid: 1000,
  gid: 1000,
  workingDirectory: '/workspace',
  targets: [{ target: '/workspace' }],
};

it('terminal Lost Volume does not block W5 archive, idle backup capture, or cleanupStillHeld while still-held Volume still blocks', async () => {
  seedFixtureUsers(fixture);
  const { dataRoot, workspaceId, core, workspace } = fixture;
  const adminCaller = {
    kind: 'user' as const,
    userId,
    isDeploymentAdministrator: true,
    closed: EMPTY_CLOSED_THREADS,
  };
  const client = getCoreStorageClient(dataRoot);
  const at = '2026-12-29T12:00:00.000Z';
  const later = '2026-12-29T12:15:00.000Z';
  const targetId = 'host-v4-loss';
  const originEpoch = allocateEntityId('hepoch');
  const receiptStoreId = '4'.repeat(64);
  const imageDigest = `sha256:${'4'.repeat(64)}`;
  const layout = TEST_STORAGE_LAYOUT;

  createNanoHostDatabase(core, dataRoot);
  const allocated = (
    await client.write(nanohostTarget(dataRoot), hostsRuntimeTargetStorageOps.mutate, {
      kind: 'allocate',
      targetId,
      identityId: targetId,
      deploymentId: 'dep_v4_loss',
      observedAt: at,
    })
  ).value!;
  await client.write(nanohostTarget(dataRoot), hostsRuntimeTargetStorageOps.mutate, {
    kind: 'ready',
    targetId,
    identityId: targetId,
    deploymentId: 'dep_v4_loss',
    connectionGeneration: allocated.connectionGeneration,
    predecessorFenced: true,
    ready: true,
    freshEmpty: true,
    physicalEpoch: originEpoch,
    receiptStoreId,
    hostSequence: 1,
    slotCount: 4,
    observedAt: at,
  });

  // Workspace 1: create, use, release a pinned Volume to idle, then fence Host (V4 -> terminal unknown).
  const goal1 = await setup();
  const card1 = (
    await client.write(goal1.target, goalOperations.ops['goal.card.create'], {
      workspaceId,
      threadId: goal1.threadId,
      goalId: goal1.goalId,
      caller,
      actor,
      operation: 'goal.card.create',
      requestId: randomUUID(),
      description: 'Volume cleanup Goal card',
      disposition: 'selected',
    })
  ).value.cards[0]!;
  const thread1 = (
    await client.write(goal1.target, threadCommandOperations.ops.open, {
      owner: { kind: 'workspace', workspaceId },
      contentRoot: fixture.dataRoot,
      caller,
      actor: { kind: 'user', id: userId },
      authentication: null,
      userId,
      requestId: randomUUID(),
      name: 'Volume loss Task thread',
      visibility: 'workspace',
      conversationId: null,
    })
  ).value.id;
  const turn1 = allocateEntityId('tu');
  const attempt1 = `att_${randomUUID()}`;
  const launch1 = allocateEntityId('launch');
  const storageRef1 = allocateEntityId('wst');
  const sbxi1 = allocateEntityId('sbxi');
  const sbind1 = `sbind_${sbxi1}`;
  const part1 = allocateEntityId('sp');
  const ws1Store = controlStoreFor(workspace);
  const task1Key = { workspaceId, threadId: thread1, taskId: thread1 };
  ws1Store.write((tx) =>
    createTask(writerOf(tx, workspaceId), workspaceId, {
      goalId: goal1.goalId,
      cardId: card1.cardId,
      threadId: thread1,
      turnId: turn1,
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
          turnId: turn1,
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
    })
  );
  await client.write(coreTarget(dataRoot), executionTurnStorageOperations.ops.claimTurn, {
    caller: CORE_CALLER,
    queueEntryId: `qe_${randomUUID()}`,
    backendId: 'nanohost',
    requestId: randomUUID(),
    workspaceId,
    threadId: thread1,
    turnId: turn1,
    inputId: `in_${randomUUID()}`,
    inputDigest: 'a'.repeat(64),
    triggerActor: { kind: 'user', id: userId },
    requestedAgentId: 'worker-default',
    attemptId: attempt1,
    launchId: launch1,
    packageSnapshotId: `pkg_${randomUUID()}`,
    workspaceRoots: [],
    othersWaiting: null,
  });
  const contrib1 = prepareWorkerStorageContributor(
    { storageRef: storageRef1, workspaceId, contributors: [] },
    { workspaceId, threadId: thread1, responsibleUserId: userId, layout, purpose: 'work' },
    at,
    1
  );
  const res1 = await mutateWorkerStorageBindingOffMain(dataRoot, {
    kind: 'create-and-reserve',
    storageRef: storageRef1,
    expectedRevision: 1,
    deploymentId: 'dep_v4_loss',
    runtimeTargetId: targetId,
    workspaceId,
    layout,
    responsibleUserId: userId,
    threadId: thread1,
    purpose: 'work',
    launchId: launch1,
    sandboxBindingRef: sbind1,
    authorizedContributorRefs: [contrib1.contributorRef],
    hostStoreId: receiptStoreId,
    sandboxAllocation: {
      sandboxRuntimeId: sbxi1,
      originPhysicalEpoch: originEpoch,
      sandboxBindingRef: sbind1,
      sandboxIntegrationBindingRef: `sibind_${sbxi1}`,
      sandboxCompatibilityKey: `compat-v4:${'1'.repeat(64)}`,
      imageDigest,
      environmentClass: 'default',
      maxOpenSessions: 4,
      maxHarnesses: 2,
      maxActiveTurns: 1,
      createRequestId: `creq_${sbxi1}`,
      allocDeadlineAt: '2099-01-01T00:05:00.000Z',
    },
  });
  // Seed a real materialized idle pinned Volume on the same Host so fenceHost applies V4 (idle -> unknown)
  // alongside V3 (attached -> unknown) on storageRef1 after Sandbox stop completion.
  const idleV4Thread = allocateEntityId('th');
  const v4Idle = await seedMaterializedIdleVolume({
    fixture,
    dataRoot,
    workspaceId,
    threadId: idleV4Thread,
    userId,
    targetId,
    deploymentId: 'dep_v4_loss',
    physicalEpoch: originEpoch,
    receiptStoreId,
  });
  await mutateWorkerStorageBindingOffMain(dataRoot, {
    kind: 'activate',
    storageRef: storageRef1,
    expectedRevision: res1.revision,
    attachmentGeneration: res1.attachmentGeneration,
    sandboxBindingRef: sbind1,
    targets: res1.targets.map((target) => ({ ...target, initialized: true })),
    createOriginPhysicalEpoch: originEpoch,
  });
  await mutateExecutionSandboxLifecycleOffMain(dataRoot, {
    kind: 'sandbox-ready',
    sandboxRuntimeId: sbxi1,
    physicalEpoch: originEpoch,
    receiptStoreId,
    createRequestId: `creq_${sbxi1}`,
  });
  await mutateExecutionSandboxLifecycleOffMain(dataRoot, {
    kind: 'join-participant',
    sandboxRuntimeId: sbxi1,
    sandboxBindingRef: sbind1,
    workspaceId,
    threadId: thread1,
    turnId: turn1,
    attemptId: attempt1,
    launchId: launch1,
    agentId: 'worker-default',
    principalId: userId,
    adapterId: 'codex',
    adapterVersion: '0.180.0',
    runtimeFamily: 'codex',
    imageDigest,
    storageRef: storageRef1,
    attachmentGeneration: res1.attachmentGeneration,
    workSlotRef: contrib1.workSlotRef,
    harnessInstanceId: `hinst_${randomUUID()}`,
    harnessHandleId: `hnd_${randomUUID()}`,
    participantId: part1,
  });
  await mutateExecutionSandboxLifecycleOffMain(dataRoot, {
    kind: 'begin-stop',
    sandboxRuntimeId: sbxi1,
    stopRequestId: `sreq_${sbxi1}`,
    stopDeadlineAt: later,
  });
  await mutateExecutionSandboxLifecycleOffMain(dataRoot, {
    kind: 'dispose-participant',
    sandboxRuntimeId: sbxi1,
    participantId: part1,
    closeRef: `sreq_${sbxi1}`,
    proof: { kind: 'member-stopped', physicalEpoch: originEpoch, receiptStoreId },
  });
  await client.write(coreTarget(dataRoot), executionTurnStorageOperations.ops.updateAttempt, {
    caller: CORE_CALLER,
    kind: 'close',
    attemptId: attempt1,
    terminalCause: 'completed',
  });

  // Fence the Host, complete Sandbox stop, and mark the pinned Volume terminal unknown (Lost) with no occupant.
  await fenceHost(dataRoot, targetId, userId);
  await mutateExecutionSandboxLifecycleOffMain(dataRoot, {
    kind: 'complete-stop',
    sandboxRuntimeId: sbxi1,
    physicalEpoch: originEpoch,
    receiptStoreId,
    stopProof: { kind: 'host-fenced' },
  });
  const vol1AfterStop = await readWorkerStorageBindingOffMain(dataRoot, storageRef1);
  if (vol1AfterStop && vol1AfterStop.state !== 'unknown') {
    await mutateWorkerStorageBindingOffMain(dataRoot, {
      kind: 'mark-unknown',
      storageRef: storageRef1,
      expectedRevision: vol1AfterStop.revision,
      attachmentGeneration: vol1AfterStop.attachmentGeneration,
      clearOccupant: true,
      hostLost: true,
      sandboxBindingRef: sbind1,
      deleteLossReason: 'host_fenced',
    });
  }

  // Execution barrier reports clean (cleanupStillHeld cannot stay true solely for a retired V4 Volume).
  const hostDb = new Database(nanohostTarget(dataRoot).dbPath, { fileMustExist: true });
  try {
    const v4Row = hostDb
      .prepare(
        'SELECT state, delete_loss_reason, writer_hold, current_sandbox_binding_ref, current_work_slot_ref FROM worker_storage_bindings WHERE storage_ref = ?'
      )
      .get(v4Idle.storageRef) as {
      state: string;
      delete_loss_reason: string | null;
      writer_hold: number;
      current_sandbox_binding_ref: string | null;
      current_work_slot_ref: string | null;
    };
    expect(v4Row).toEqual({
      state: 'unknown',
      delete_loss_reason: 'host_fenced',
      writer_hold: 0,
      current_sandbox_binding_ref: null,
      current_work_slot_ref: null,
    });
    const volRow = hostDb
      .prepare(
        'SELECT state, delete_loss_reason, writer_hold, current_sandbox_binding_ref FROM worker_storage_bindings WHERE storage_ref = ?'
      )
      .get(storageRef1) as {
      state: string;
      delete_loss_reason: string | null;
      writer_hold: number;
      current_sandbox_binding_ref: string | null;
    };
    // [C-V3]
    expect(volRow).toEqual({
      state: 'unknown',
      delete_loss_reason: 'host_fenced',
      writer_hold: 0,
      current_sandbox_binding_ref: null,
    });
    controlStoreFor(core).read((coreTx) => {
      controlStoreFor(hostDb).read((nanohostTx) => {
        expect(
          readThreadExecutionBarrierInTx(
            { coreTx, nanohostTx, dataRoot },
            { workspaceId, dbGeneration: 1, threadId: thread1, now: later, mode: 'live' }
          )
        ).toEqual({ status: 'clean', hasLiveWork: false, hasHeldClaims: false, unresolvedIds: [] });
      });
    });
  } finally {
    hostDb.close();
  }

  // Hosting census, Goal cleanupStillHeld projection, idle backup capture preflight, and W5 archive all succeed with terminal V4 Lost Volume.
  ws1Store.write((tx) => {
    const beforeTask = readTask(tx, task1Key)!.fact;
    runLifecycleTransition(tx, {
      object: 'Task',
      ownerModule: 'History',
      edgeId: 'K3',
      subjectKey: task1Key,
      originalKey: randomUUID(),
      expectedVersion: beforeTask.revision,
      committedAt: later,
      decide: () => ({ authorized: true, patch: { target_terminal: 'Failed' } }),
    });
    stopAgent(
      writerOf(tx, workspaceId),
      { threadId: thread1, scopeKey: beforeTask.agentScopeKey },
      later
    );
    const stoppingTask = readTask(tx, task1Key)!.fact;
    runLifecycleTransition(tx, {
      object: 'Task',
      ownerModule: 'History',
      edgeId: 'K6',
      subjectKey: task1Key,
      originalKey: randomUUID(),
      expectedVersion: stoppingTask.revision,
      committedAt: later,
      evidence: {
        kind: 'live',
        status: 'quarantined',
        unresolvedIds: [`volume:${storageRef1}`],
      },
      decide: () => ({
        authorized: true,
        patch: {
          terminalReason: 'Host fenced.',
          terminalReceiptKey: `end:${randomUUID()}`,
          cleanup_unresolved: true,
          unresolvedIds: [`volume:${storageRef1}`],
        },
      }),
    });
  });
  goal1.transition('G3_', {
    stopping: {
      reason: 'Host fenced.',
      actorId: userId,
      at: later,
      target_terminal: 'Failed',
    },
  });
  goal1.stop();
  goal1.transition('G6_', {
    disposition: {
      kind: 'failed',
      reason: 'Host fenced.',
      actorId: userId,
      at: later,
      cleanup_unresolved: true,
      unresolvedIds: [`volume:${storageRef1}`],
    },
  });
  const goalView1 = await client.read(goal1.target, goalReaderOperations.ops.read, {
    workspaceId,
    threadId: goal1.threadId,
    goalId: goal1.goalId,
    readableKnowledgePages: null,
    caller: adminCaller,
  });
  expect(goalView1.goal?.disposition?.kind).toBe('failed');
  expect(goalView1.cleanupSummary).toMatchObject({
    unconfirmedWorkerCount: 1,
    cleanupStillHeld: false,
  });
  const census1 = await client.read(
    nanohostTarget(dataRoot),
    workspaceStorageOperations.ops.drainHostingCensusRead,
    { caller: CORE_CALLER, workspaceId, generation: 1 }
  );
  expect(census1.unfinishedHosting).toBe(0);
  const preflight1 = await client.read(
    coreTarget(dataRoot),
    workspaceStorageOperations.ops.backupCapturePreflight,
    { caller: adminCaller, preflight: { dataRoot, workspaceId, purpose: 'backup' } }
  );
  expect(preflight1.omittedVolumes).toContain(v4Idle.storageRef);
  expect(preflight1.omittedVolumes).toContain(storageRef1);

  if (workspace.open) workspace.close();
  const archiveReqId = randomUUID();
  const preview1 = await previewCascadeImpact(
    dataRoot,
    { workspaceId, action: 'workspace.archive' },
    adminCaller
  );
  const w4 = await client.withWorkspaceFreeze(workspaceId, () =>
    client.write(coreTarget(dataRoot), workspaceStorageOperations.ops.lifecycleArchiveCommit, {
      caller: adminCaller,
      modelRole: null,
      confirmCascadeDigest: preview1.confirmationDigest,
      commit: {
        dataRoot,
        workspaceId,
        edgeId: 'W4',
        expectedRegistryRevision: preflight1.registryRevision,
        requestId: archiveReqId,
      },
    })
  );
  const w5 = await client.withWorkspaceFreeze(workspaceId, () =>
    client.write(coreTarget(dataRoot), workspaceStorageOperations.ops.lifecycleArchiveFinish, {
      caller: adminCaller,
      commit: {
        dataRoot,
        workspaceId,
        edgeId: 'W5',
        expectedRegistryRevision: w4.value.registryRevision,
        requestId: archiveReqId,
        evidence: {
          kind: 'drained',
          workspaceId,
          registryRevision: w4.value.registryRevision,
          generation: 1,
          unfinishedWork: 0,
          unfinishedHosting: 0,
          databaseClosed: true,
        },
      },
    })
  );
  expect(w5.value.lifecycleState).toBe('archived');

  // Control: Workspace 2 with a still-held purge-pending Volume MUST block census, idle backup, and W5.
  const ws2 = addWorkspace(fixture, [userId]);
  const target2 = 'host-v4-control';
  const epoch2 = allocateEntityId('hepoch');
  const rstore2 = '9'.repeat(64);
  const alloc2 = (
    await client.write(nanohostTarget(dataRoot), hostsRuntimeTargetStorageOps.mutate, {
      kind: 'allocate',
      targetId: target2,
      identityId: target2,
      deploymentId: 'dep_v4_loss',
      observedAt: later,
    })
  ).value!;
  await client.write(nanohostTarget(dataRoot), hostsRuntimeTargetStorageOps.mutate, {
    kind: 'ready',
    targetId: target2,
    identityId: target2,
    deploymentId: 'dep_v4_loss',
    connectionGeneration: alloc2.connectionGeneration,
    predecessorFenced: true,
    ready: true,
    freshEmpty: true,
    physicalEpoch: epoch2,
    receiptStoreId: rstore2,
    hostSequence: 1,
    slotCount: 4,
    observedAt: later,
  });
  const thread2 = allocateEntityId('th');
  const v2Idle = await seedMaterializedIdleVolume({
    fixture,
    dataRoot,
    workspaceId: ws2,
    threadId: thread2,
    userId,
    targetId: target2,
    deploymentId: 'dep_v4_loss',
    physicalEpoch: epoch2,
    receiptStoreId: rstore2,
  });
  await mutateWorkerStorageBindingOffMain(dataRoot, {
    kind: 'purge-pending',
    storageRef: v2Idle.storageRef,
    expectedRevision: v2Idle.revision,
    deleteRequestId: 'dreq_v4_control',
    deleteDeadlineAt: '2099-01-01T00:05:00.000Z',
    now: later,
  });
  const census2 = await client.read(
    nanohostTarget(dataRoot),
    workspaceStorageOperations.ops.drainHostingCensusRead,
    { caller: CORE_CALLER, workspaceId: ws2, generation: 1 }
  );
  expect(census2.unfinishedHosting).toBeGreaterThan(0);
  await expect(
    client.read(coreTarget(dataRoot), workspaceStorageOperations.ops.backupCapturePreflight, {
      caller: adminCaller,
      preflight: { dataRoot, workspaceId: ws2, purpose: 'backup' },
    })
  ).rejects.toMatchObject({ code: 'workspace_lifecycle_conflict' });
  const preview2 = await previewCascadeImpact(
    dataRoot,
    { workspaceId: ws2, action: 'workspace.archive' },
    adminCaller
  );
  const ws2ArchiveId = randomUUID();
  const ws2W4 = await client.withWorkspaceFreeze(ws2, () =>
    client.write(coreTarget(dataRoot), workspaceStorageOperations.ops.lifecycleArchiveCommit, {
      caller: adminCaller,
      modelRole: null,
      confirmCascadeDigest: preview2.confirmationDigest,
      commit: {
        dataRoot,
        workspaceId: ws2,
        edgeId: 'W4',
        expectedRegistryRevision: 1,
        requestId: ws2ArchiveId,
      },
    })
  );
  await expect(
    client.withWorkspaceFreeze(ws2, () =>
      client.write(coreTarget(dataRoot), workspaceStorageOperations.ops.lifecycleArchiveFinish, {
        caller: adminCaller,
        commit: {
          dataRoot,
          workspaceId: ws2,
          edgeId: 'W5',
          expectedRegistryRevision: ws2W4.value.registryRevision,
          requestId: ws2ArchiveId,
          evidence: {
            kind: 'drained',
            workspaceId: ws2,
            registryRevision: ws2W4.value.registryRevision,
            generation: 1,
            unfinishedWork: 0,
            unfinishedHosting: 0,
            databaseClosed: true,
          },
        },
      })
    )
  ).rejects.toThrow(LifecycleGateError);
});

it('disposed Worker does not wait on a live sibling regardless of Volume creator while pre-join reservation and writer hold still block', async () => {
  seedFixtureUsers(fixture);
  const { dataRoot, workspaceId, core } = fixture;
  const client = getCoreStorageClient(dataRoot);
  const at = '2026-12-29T13:00:00.000Z';
  const targetId = 'host-sibling-iso';
  const originEpoch = allocateEntityId('hepoch');
  const receiptStoreId = '5'.repeat(64);
  const imageDigest = `sha256:${'5'.repeat(64)}`;
  const layout = TEST_STORAGE_LAYOUT;

  createNanoHostDatabase(core, dataRoot);
  const alloc = (
    await client.write(nanohostTarget(dataRoot), hostsRuntimeTargetStorageOps.mutate, {
      kind: 'allocate',
      targetId,
      identityId: targetId,
      deploymentId: 'dep_sib',
      observedAt: at,
    })
  ).value!;
  await client.write(nanohostTarget(dataRoot), hostsRuntimeTargetStorageOps.mutate, {
    kind: 'ready',
    targetId,
    identityId: targetId,
    deploymentId: 'dep_sib',
    connectionGeneration: alloc.connectionGeneration,
    predecessorFenced: true,
    ready: true,
    freshEmpty: true,
    physicalEpoch: originEpoch,
    receiptStoreId,
    hostSequence: 1,
    slotCount: 6,
    observedAt: at,
  });

  const runOrdering = async (disposedIsCreator: boolean) => {
    const threadDisposed = allocateEntityId('th');
    const threadLive = allocateEntityId('th');
    const turnDisposed = allocateEntityId('tu');
    const turnLive = allocateEntityId('tu');
    const attDisposed = `att_${randomUUID()}`;
    const attLive = `att_${randomUUID()}`;
    const launchDisposed = allocateEntityId('launch');
    const launchLive = allocateEntityId('launch');
    const storageRef = allocateEntityId('wst');
    const sbxi = allocateEntityId('sbxi');
    const sbind = `sbind_${sbxi}`;

    for (const [th, tu, att, ln] of [
      [threadDisposed, turnDisposed, attDisposed, launchDisposed],
      [threadLive, turnLive, attLive, launchLive],
    ] as const) {
      await client.write(coreTarget(dataRoot), executionTurnStorageOperations.ops.claimTurn, {
        caller: CORE_CALLER,
        queueEntryId: `qe_${randomUUID()}`,
        backendId: 'nanohost',
        requestId: randomUUID(),
        workspaceId,
        threadId: th,
        turnId: tu,
        inputId: `in_${randomUUID()}`,
        inputDigest: 'b'.repeat(64),
        triggerActor: { kind: 'user', id: userId },
        requestedAgentId: 'worker-default',
        attemptId: att,
        launchId: ln,
        packageSnapshotId: `pkg_${randomUUID()}`,
        workspaceRoots: [],
        othersWaiting: null,
      });
    }

    const creatorThread = disposedIsCreator ? threadDisposed : threadLive;
    const creatorLaunch = disposedIsCreator ? launchDisposed : launchLive;
    const secondThread = disposedIsCreator ? threadLive : threadDisposed;

    const creatorContrib = prepareWorkerStorageContributor(
      { storageRef, workspaceId, contributors: [] },
      { workspaceId, threadId: creatorThread, responsibleUserId: userId, layout, purpose: 'work' },
      at,
      1
    );
    const compatKey = `compat-v2:${(disposedIsCreator ? '3' : '8').repeat(64)}`;
    const reserved = await mutateWorkerStorageBindingOffMain(dataRoot, {
      kind: 'create-and-reserve',
      storageRef,
      expectedRevision: 1,
      deploymentId: 'dep_sib',
      runtimeTargetId: targetId,
      workspaceId,
      layout,
      responsibleUserId: userId,
      threadId: creatorThread,
      purpose: 'work',
      launchId: creatorLaunch,
      sandboxBindingRef: sbind,
      authorizedContributorRefs: [creatorContrib.contributorRef],
      hostStoreId: receiptStoreId,
      sandboxAllocation: {
        sandboxRuntimeId: sbxi,
        originPhysicalEpoch: originEpoch,
        sandboxBindingRef: sbind,
        sandboxIntegrationBindingRef: `sibind_${sbxi}`,
        sandboxCompatibilityKey: compatKey,
        imageDigest,
        environmentClass: 'default',
        maxOpenSessions: 4,
        maxHarnesses: 2,
        maxActiveTurns: 2,
        createRequestId: `creq_${sbxi}`,
        allocDeadlineAt: '2099-01-01T00:05:00.000Z',
      },
    });
    const activated = await mutateWorkerStorageBindingOffMain(dataRoot, {
      kind: 'activate',
      storageRef,
      expectedRevision: reserved.revision,
      attachmentGeneration: reserved.attachmentGeneration,
      sandboxBindingRef: sbind,
      targets: reserved.targets.map((t) => ({ ...t, initialized: true })),
      createOriginPhysicalEpoch: originEpoch,
    });
    const secondContrib = prepareWorkerStorageContributor(
      { storageRef, workspaceId, contributors: activated.contributors },
      { workspaceId, threadId: secondThread, responsibleUserId: userId, layout, purpose: 'work' },
      at,
      activated.attachmentGeneration
    );
    await mutateWorkerStorageBindingOffMain(dataRoot, {
      kind: 'admit-contributor',
      storageRef,
      expectedRevision: activated.revision,
      workspaceId,
      layout,
      responsibleUserId: userId,
      threadId: secondThread,
      purpose: 'work',
      authorizedContributorRefs: [creatorContrib.contributorRef, secondContrib.contributorRef],
    });
    await mutateExecutionSandboxLifecycleOffMain(dataRoot, {
      kind: 'sandbox-ready',
      sandboxRuntimeId: sbxi,
      physicalEpoch: originEpoch,
      receiptStoreId,
      createRequestId: `creq_${sbxi}`,
    });

    const revReadDb = new Database(nanohostTarget(dataRoot).dbPath, { fileMustExist: true });
    let startMembershipRevision = 0;
    try {
      startMembershipRevision = (
        revReadDb
          .prepare(
            'SELECT membership_revision FROM sandbox_runtime_records WHERE sandbox_runtime_id = ?'
          )
          .get(sbxi) as { membership_revision: number }
      ).membership_revision;
    } finally {
      revReadDb.close();
    }

    const partDisposed = allocateEntityId('sp');
    const partLive = allocateEntityId('sp');
    const workSlotDisposed = disposedIsCreator
      ? creatorContrib.workSlotRef
      : secondContrib.workSlotRef;
    const workSlotLive = disposedIsCreator ? secondContrib.workSlotRef : creatorContrib.workSlotRef;

    for (const [idx, [partId, th, tu, att, ln, slot]] of (
      [
        [partDisposed, threadDisposed, turnDisposed, attDisposed, launchDisposed, workSlotDisposed],
        [partLive, threadLive, turnLive, attLive, launchLive, workSlotLive],
      ] as const
    ).entries()) {
      await mutateExecutionSandboxLifecycleOffMain(dataRoot, {
        kind: 'join-participant',
        sandboxRuntimeId: sbxi,
        sandboxBindingRef: sbind,
        workspaceId,
        threadId: th,
        turnId: tu,
        attemptId: att,
        launchId: ln,
        agentId: 'worker-default',
        principalId: userId,
        adapterId: 'codex',
        adapterVersion: '0.180.0',
        runtimeFamily: 'codex',
        imageDigest,
        storageRef,
        attachmentGeneration: activated.attachmentGeneration,
        workSlotRef: slot,
        harnessInstanceId: `hinst_${randomUUID()}`,
        harnessHandleId: `hnd_${randomUUID()}`,
        participantId: partId,
        sharing: {
          expectedMembershipRevision: startMembershipRevision + idx,
          expectedCompatibilityKey: compatKey,
          sharingGroup: `sharing-v1:session:${userId}`,
          exposureDigest: `sha256:${'a'.repeat(64)}`,
          exposureVersion: '2',
          launchSpecDigest: `sha256:${'b'.repeat(64)}`,
        },
      });
    }

    // Exact J1 -> J2 disposal of one member while sibling remains claimed and running.
    await mutateExecutionSandboxLifecycleOffMain(dataRoot, {
      kind: 'close-participant',
      sandboxRuntimeId: sbxi,
      participantId: partDisposed,
      closeRef: `close_${partDisposed}`,
      closeDeadlineAt: '2099-01-01T00:10:00.000Z',
    });
    await mutateExecutionSandboxLifecycleOffMain(dataRoot, {
      kind: 'dispose-participant',
      sandboxRuntimeId: sbxi,
      participantId: partDisposed,
      closeRef: `close_${partDisposed}`,
      proof: { kind: 'member-stopped', physicalEpoch: originEpoch, receiptStoreId },
    });
    await client.write(coreTarget(dataRoot), executionTurnStorageOperations.ops.updateAttempt, {
      caller: CORE_CALLER,
      kind: 'close',
      attemptId: attDisposed,
      terminalCause: 'completed',
    });

    const hostDb = new Database(nanohostTarget(dataRoot).dbPath, { fileMustExist: true });
    try {
      controlStoreFor(core).read((coreTx) => {
        controlStoreFor(hostDb).read((nanohostTx) => {
          expect(
            readThreadExecutionBarrierInTx(
              { coreTx, nanohostTx, dataRoot },
              { workspaceId, dbGeneration: 1, threadId: threadDisposed, now: at, mode: 'live' }
            )
          ).toEqual({
            status: 'clean',
            hasLiveWork: false,
            hasHeldClaims: false,
            unresolvedIds: [],
          });
          expect(
            readThreadExecutionBarrierInTx(
              { coreTx, nanohostTx, dataRoot },
              { workspaceId, dbGeneration: 1, threadId: threadLive, now: at, mode: 'live' }
            ).status
          ).toBe('waiting');
        });
      });
    } finally {
      hostDb.close();
    }
    return { threadDisposed, storageRef, sbxi, partLive };
  };

  const creatorRun = await runOrdering(true);
  await runOrdering(false);

  // Genuine writer_hold and whole-retirement exclusions still block once no sibling remains open.
  await mutateExecutionSandboxLifecycleOffMain(dataRoot, {
    kind: 'begin-stop',
    sandboxRuntimeId: creatorRun.sbxi,
    stopRequestId: `sreq_${creatorRun.sbxi}`,
    stopDeadlineAt: '2099-01-01T00:10:00.000Z',
  });
  await mutateExecutionSandboxLifecycleOffMain(dataRoot, {
    kind: 'dispose-participant',
    sandboxRuntimeId: creatorRun.sbxi,
    participantId: creatorRun.partLive,
    closeRef: `sreq_${creatorRun.sbxi}`,
    proof: { kind: 'member-stopped', physicalEpoch: originEpoch, receiptStoreId },
  });
  const exclusionDb = new Database(nanohostTarget(dataRoot).dbPath, { fileMustExist: true });
  try {
    exclusionDb
      .prepare('UPDATE worker_storage_bindings SET writer_hold = 1 WHERE storage_ref = ?')
      .run(creatorRun.storageRef); // write-time-exception: set writer_hold to verify genuine writer exclusion after disposal
    controlStoreFor(core).read((coreTx) => {
      controlStoreFor(exclusionDb).read((nanohostTx) => {
        expect(
          readThreadExecutionBarrierInTx(
            { coreTx, nanohostTx, dataRoot },
            {
              workspaceId,
              dbGeneration: 1,
              threadId: creatorRun.threadDisposed,
              now: at,
              mode: 'live',
            }
          ).status
        ).toBe('waiting');
      });
    });
    exclusionDb
      .prepare('UPDATE worker_storage_bindings SET writer_hold = 0 WHERE storage_ref = ?')
      .run(creatorRun.storageRef); // write-time-exception: clear writer_hold before testing whole_retirement_pinned exclusion
    exclusionDb
      .prepare(
        'UPDATE sandbox_runtime_records SET whole_retirement_pinned = 1 WHERE sandbox_runtime_id = ?'
      )
      .run(creatorRun.sbxi); // write-time-exception: set whole_retirement_pinned to verify whole-retirement exclusion after disposal
    controlStoreFor(core).read((coreTx) => {
      controlStoreFor(exclusionDb).read((nanohostTx) => {
        expect(
          readThreadExecutionBarrierInTx(
            { coreTx, nanohostTx, dataRoot },
            {
              workspaceId,
              dbGeneration: 1,
              threadId: creatorRun.threadDisposed,
              now: at,
              mode: 'live',
            }
          ).status
        ).toBe('waiting');
      });
    });
  } finally {
    exclusionDb.close();
  }

  // Pre-join reservation control: Volume reserved before any participant joins MUST still block.
  const preThread = allocateEntityId('th');
  const preTurn = allocateEntityId('tu');
  const preAtt = `att_${randomUUID()}`;
  const preLaunch = allocateEntityId('launch');
  const preVol = allocateEntityId('wst');
  const preSbxi = allocateEntityId('sbxi');
  const preSbind = `sbind_${preSbxi}`;
  await client.write(coreTarget(dataRoot), executionTurnStorageOperations.ops.claimTurn, {
    caller: CORE_CALLER,
    queueEntryId: `qe_${randomUUID()}`,
    backendId: 'nanohost',
    requestId: randomUUID(),
    workspaceId,
    threadId: preThread,
    turnId: preTurn,
    inputId: `in_${randomUUID()}`,
    inputDigest: 'c'.repeat(64),
    triggerActor: { kind: 'user', id: userId },
    requestedAgentId: 'worker-default',
    attemptId: preAtt,
    launchId: preLaunch,
    packageSnapshotId: `pkg_${randomUUID()}`,
    workspaceRoots: [],
    othersWaiting: null,
  });
  const preContrib = prepareWorkerStorageContributor(
    { storageRef: preVol, workspaceId, contributors: [] },
    { workspaceId, threadId: preThread, responsibleUserId: userId, layout, purpose: 'work' },
    at,
    1
  );
  await mutateWorkerStorageBindingOffMain(dataRoot, {
    kind: 'create-and-reserve',
    storageRef: preVol,
    expectedRevision: 1,
    deploymentId: 'dep_sib',
    runtimeTargetId: targetId,
    workspaceId,
    layout,
    responsibleUserId: userId,
    threadId: preThread,
    purpose: 'work',
    launchId: preLaunch,
    sandboxBindingRef: preSbind,
    authorizedContributorRefs: [preContrib.contributorRef],
    hostStoreId: receiptStoreId,
    sandboxAllocation: {
      sandboxRuntimeId: preSbxi,
      originPhysicalEpoch: originEpoch,
      sandboxBindingRef: preSbind,
      sandboxIntegrationBindingRef: `sibind_${preSbxi}`,
      sandboxCompatibilityKey: `compat-prejoin:${'4'.repeat(64)}`,
      imageDigest,
      environmentClass: 'default',
      maxOpenSessions: 4,
      maxHarnesses: 2,
      maxActiveTurns: 1,
      createRequestId: `creq_${preSbxi}`,
      allocDeadlineAt: '2099-01-01T00:05:00.000Z',
    },
  });
  await client.write(coreTarget(dataRoot), executionTurnStorageOperations.ops.updateAttempt, {
    caller: CORE_CALLER,
    kind: 'close',
    attemptId: preAtt,
    terminalCause: 'failed',
  });
  const hostDb = new Database(nanohostTarget(dataRoot).dbPath, { fileMustExist: true });
  try {
    controlStoreFor(core).read((coreTx) => {
      controlStoreFor(hostDb).read((nanohostTx) => {
        expect(
          readThreadExecutionBarrierInTx(
            { coreTx, nanohostTx, dataRoot },
            { workspaceId, dbGeneration: 1, threadId: preThread, now: at, mode: 'live' }
          )
        ).toEqual({
          status: 'waiting',
          hasLiveWork: true,
          hasHeldClaims: true,
          unresolvedIds: [],
        });
      });
    });
  } finally {
    hostDb.close();
  }
});

it('preserves accepted card delivery with work_state_unknown when Host or Task proof is unavailable while refusing direct and proposed archive', async () => {
  seedFixtureUsers(fixture);
  const { dataRoot, workspaceId, workspace, core } = fixture;
  const { goalId, threadId, client, target, at } = await setup();
  const owner = { kind: 'workspace' as const, workspaceId };

  const mkCard = async (description: string) =>
    (
      await client.write(target, goalOperations.ops['goal.card.create'], {
        workspaceId,
        threadId,
        goalId,
        caller,
        actor,
        operation: 'goal.card.create',
        requestId: randomUUID(),
        description,
        disposition: 'selected',
      })
    ).value.cards.find((c) => c.description === description)!;

  const cardAcceptedActive = await mkCard('Accepted card with Active Task');
  const cardAcceptedHealthy = await mkCard('Healthy accepted control card');
  const cardUnaffected = await mkCard('Unaffected sibling card');

  const attachAcceptedTask = async (
    card: { cardId: string; revision: number },
    name: string,
    endTask: boolean
  ) => {
    const taskThread = (
      await client.write(target, threadCommandOperations.ops.open, {
        owner,
        contentRoot: dataRoot,
        caller,
        actor: { kind: 'user', id: userId },
        authentication: null,
        userId,
        requestId: randomUUID(),
        name,
        visibility: 'workspace',
        conversationId: null,
      })
    ).value;
    const turnId = allocateEntityId('tu');
    const deliveryItem: Item = {
      id: allocateEntityId('it'),
      owner,
      threadId: taskThread.id,
      turnId,
      createdAt: at,
      completedAt: at,
      type: 'assistant-message',
      status: 'completed',
      text: `Delivery for ${name}`,
    };
    controlStoreFor(workspace).write((tx) => {
      const writer = { tx, owner, contentRoot: null, now: at, requestId: null, generation: 1 };
      createTask(writer, workspaceId, {
        goalId,
        cardId: card.cardId,
        threadId: taskThread.id,
        turnId,
        continuesTurnId: null,
        dependencies: [],
        taskSequence: 1,
        cardRevision: card.revision,
        intentRevision: 0,
        role: 'worker',
        deliveryItemId: null,
        requirementRevision: 0,
        cadenceTickAt: null,
        attempts: [
          {
            turnId,
            continuesTurnId: null,
            dependencies: [],
            taskSequence: 1,
            cardRevision: card.revision,
            intentRevision: 0,
            role: 'worker',
            deliveryItemId: null,
            requirementRevision: 0,
            cadenceTickAt: null,
          },
        ],
      });
      const threadRow = readThreadRow(tx, owner, taskThread.id)!;
      createTurn(writer, threadRow, {
        turn: {
          id: turnId,
          threadId: taskThread.id,
          owner,
          triggerActor: { kind: 'user', id: userId },
          agentId: 'worker-default',
          error: null,
          configVersion: null,
          startedAt: at,
          completedAt: null,
          durationMs: null,
        },
        preview: name,
        start: true,
        captureCoverage: null,
      });
      endTurn(writer, turnId, { outcome: 'completed', items: [deliveryItem] });
      if (endTask) {
        const subject = { workspaceId, threadId: taskThread.id, taskId: taskThread.id };
        const before = readTask(tx, subject)!.fact;
        runLifecycleTransition(tx, {
          object: 'Task',
          ownerModule: 'History',
          edgeId: 'K3',
          subjectKey: subject,
          originalKey: randomUUID(),
          expectedVersion: before.revision,
          committedAt: at,
          decide: () => ({ authorized: true, patch: { target_terminal: 'Completed' } }),
        });
        stopAgent(writer, { threadId: taskThread.id, scopeKey: before.agentScopeKey }, at);
        const stopping = readTask(tx, subject)!.fact;
        runLifecycleTransition(tx, {
          object: 'Task',
          ownerModule: 'History',
          edgeId: 'K5',
          subjectKey: subject,
          originalKey: randomUUID(),
          expectedVersion: stopping.revision,
          committedAt: at,
          evidence: { kind: 'live', status: 'clean', unresolvedIds: [] },
          decide: () => ({
            authorized: true,
            patch: {
              terminalReason: 'completed',
              cleanup_unresolved: false,
              unresolvedIds: [],
              terminalReceiptKey: `rcpt:${taskThread.id}`,
            },
          }),
        });
      }
    });
    const deliveryDigest = `sha256:${sha256CanonicalJson(deliveryItem)}`;
    await client.write(target, goalOperations.ops['goal.entry.add'], {
      workspaceId,
      threadId,
      goalId,
      caller,
      actor,
      operation: 'goal.entry.add',
      requestId: randomUUID(),
      contentRoot: dataRoot,
      entry: {
        goalId,
        kind: 'review',
        cardId: card.cardId,
        cardRevision: card.revision,
        category: null,
        deliveryItemId: deliveryItem.id,
        deliveryDigest,
        outcome: 'accept',
        body: `Accepted ${name}`,
      },
    });
    return taskThread.id;
  };

  const activeTaskThreadId = await attachAcceptedTask(
    cardAcceptedActive,
    'Active accepted Task',
    false
  );
  await attachAcceptedTask(cardAcceptedHealthy, 'Terminal accepted Task', true);

  // Create a pending board-change proposal requesting card.archive on cardAcceptedActive.
  const proposedView = (
    await client.write(target, goalOperations.ops['goal.change.propose'], {
      workspaceId,
      threadId,
      goalId,
      caller,
      actor,
      operation: 'goal.change.propose',
      requestId: randomUUID(),
      summary: 'Propose archive of accepted card',
      applyDirectly: false,
      operations: [
        {
          op: 'card.archive',
          cardId: cardAcceptedActive.cardId,
          expectedRevision: cardAcceptedActive.revision,
          reason: 'Proposed archive',
        },
      ],
    })
  ).value;
  const pendingArchiveReq = proposedView.requests.find(
    (r) => r.operation === 'goal.change.propose' && r.state === 'pending'
  )!;
  expect(pendingArchiveReq).toBeDefined();

  // Control 1: Make NanoHost unavailable after owner registration.
  createNanoHostDatabase(core, dataRoot);
  if (workspace.open) workspace.close();
  if (core.open) core.close();
  await shutdownCoreStorageClient(dataRoot, { drain: true });
  const hostPath = nanohostTarget(dataRoot).dbPath;
  // write-time-exception: simulate unavailable NanoHost store after owner registration.
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    rmSync(`${hostPath}${suffix}`, { force: true });
  }

  const client2 = getCoreStorageClient(dataRoot);
  const readTarget = await workspaceTarget(dataRoot, workspaceId, { access: 'read' });
  const writeTarget = await workspaceTarget(dataRoot, workspaceId, { access: 'write' });
  const viewUnavailableHost = await client2.read(readTarget, goalReaderOperations.ops.read, {
    workspaceId,
    threadId,
    goalId,
    readableKnowledgePages: null,
    caller,
  });
  expect(viewUnavailableHost.board?.cardStates[cardAcceptedActive.cardId]).toMatchObject({
    status: 'done',
    blockedReasons: expect.arrayContaining(['work_state_unknown']),
  });
  expect(viewUnavailableHost.board?.cardStates[cardAcceptedHealthy.cardId]).toMatchObject({
    status: 'done',
    blockedReasons: [],
  });
  expect(viewUnavailableHost.board?.cardStates[cardUnaffected.cardId]).toMatchObject({
    status: 'ready',
    blockedReasons: [],
  });

  // Both direct and proposed card.archive refuse while Host proof is unavailable.
  await expect(
    client2.write(writeTarget, goalOperations.ops['goal.change.propose'], {
      workspaceId,
      threadId,
      goalId,
      caller,
      actor,
      operation: 'goal.change.propose',
      requestId: randomUUID(),
      summary: 'Direct archive under unavailable Host',
      applyDirectly: true,
      operations: [
        {
          op: 'card.archive',
          cardId: cardAcceptedActive.cardId,
          expectedRevision: cardAcceptedActive.revision,
          reason: 'Must refuse',
        },
      ],
    })
  ).rejects.toMatchObject({ code: 'recovery_required' });

  const wsDbPath = writeTarget.dbPath;
  const readGateUpdatedAt = () => {
    const db = new Database(wsDbPath, { fileMustExist: true });
    try {
      return controlStoreFor(db).read(
        (tx) => selectGateRow(tx, pendingArchiveReq.requestId)!.updated_at
      );
    } finally {
      db.close();
    }
  };
  await expect(
    client2.write(writeTarget, gateStorageOperations.ops.respond, {
      approvalRequestId: pendingArchiveReq.requestId,
      workspaceId,
      threadId,
      turnId: pendingArchiveReq.turnId,
      actorId: userId,
      actorAuthority: {
        isDeploymentAdministrator: false,
        policyPermits: true,
        policyVersionId: 'pol_1',
      },
      reader: caller,
      decision: 'granted',
      requestId: randomUUID(),
      expectedUpdatedAt: readGateUpdatedAt(),
      expectedGeneration: 1,
      expectedTurnRevision: 1,
    })
  ).rejects.toMatchObject({ code: 'recovery_required' });

  // Restore NanoHost DB cleanly so Controls 2 & 3 isolate missing and malformed Task proof.
  await shutdownCoreStorageClient(dataRoot, { drain: true });
  const coreReopen = new Database(coreTarget(dataRoot).dbPath, { fileMustExist: true });
  try {
    createNanoHostDatabase(coreReopen, dataRoot);
  } finally {
    coreReopen.close();
  }

  // Control 2: Malformed linked Task record (invalid state) keeps goal.read available and refuses archive.
  const wsEdit = new Database(wsDbPath, { fileMustExist: true });
  let originalTasksJson = '';
  try {
    const row = wsEdit
      .prepare(
        'SELECT task_instances_json AS value FROM control_threads WHERE id = ? AND workspace_id = ?'
      )
      .get(activeTaskThreadId, workspaceId) as { value: string };
    originalTasksJson = row.value;
    const parsed = JSON.parse(originalTasksJson) as Record<string, Record<string, unknown>>;
    parsed[activeTaskThreadId] = { ...parsed[activeTaskThreadId], state: 'invalid' };
    wsEdit
      .prepare(
        'UPDATE control_threads SET task_instances_json = ? WHERE id = ? AND workspace_id = ?'
      )
      .run(JSON.stringify(parsed), activeTaskThreadId, workspaceId); // write-time-exception: corrupt one linked Task state to verify Condition 6 read isolation vs strict mutation refusal
  } finally {
    wsEdit.close();
  }

  const client3 = getCoreStorageClient(dataRoot);
  const viewMalformed = await client3.read(readTarget, goalReaderOperations.ops.read, {
    workspaceId,
    threadId,
    goalId,
    readableKnowledgePages: null,
    caller,
  });
  expect(viewMalformed.board?.cardStates[cardAcceptedActive.cardId]).toMatchObject({
    status: 'done',
    blockedReasons: expect.arrayContaining(['work_state_unknown']),
  });
  expect(viewMalformed.board?.cardStates[cardAcceptedHealthy.cardId]).toMatchObject({
    status: 'done',
    blockedReasons: [],
  });
  expect(viewMalformed.board?.cardStates[cardUnaffected.cardId]).toMatchObject({
    status: 'ready',
    blockedReasons: [],
  });
  await expect(
    client3.write(writeTarget, goalOperations.ops['goal.change.propose'], {
      workspaceId,
      threadId,
      goalId,
      caller,
      actor,
      operation: 'goal.change.propose',
      requestId: randomUUID(),
      summary: 'Direct archive under malformed Task',
      applyDirectly: true,
      operations: [
        {
          op: 'card.archive',
          cardId: cardAcceptedActive.cardId,
          expectedRevision: cardAcceptedActive.revision,
          reason: 'Must refuse malformed Task',
        },
      ],
    })
  ).rejects.toThrow();
  await expect(
    client3.write(writeTarget, gateStorageOperations.ops.respond, {
      approvalRequestId: pendingArchiveReq.requestId,
      workspaceId,
      threadId,
      turnId: pendingArchiveReq.turnId,
      actorId: userId,
      actorAuthority: {
        isDeploymentAdministrator: false,
        policyPermits: true,
        policyVersionId: 'pol_1',
      },
      reader: caller,
      decision: 'granted',
      requestId: randomUUID(),
      expectedUpdatedAt: readGateUpdatedAt(),
      expectedGeneration: 1,
      expectedTurnRevision: 1,
    })
  ).rejects.toThrow();

  // Control 3: Missing linked Task record keeps goal.read available and refuses direct + proposed archive.
  await shutdownCoreStorageClient(dataRoot, { drain: true });
  const wsMissing = new Database(wsDbPath, { fileMustExist: true });
  try {
    const parsed = JSON.parse(originalTasksJson) as Record<string, unknown>;
    delete parsed[activeTaskThreadId];
    wsMissing
      .prepare(
        'UPDATE control_threads SET task_instances_json = ? WHERE id = ? AND workspace_id = ?'
      )
      .run(JSON.stringify(parsed), activeTaskThreadId, workspaceId); // write-time-exception: remove one linked Task record to prove missing Task projects work_state_unknown on accepted card
  } finally {
    wsMissing.close();
  }
  const client4 = getCoreStorageClient(dataRoot);
  const viewMissing = await client4.read(readTarget, goalReaderOperations.ops.read, {
    workspaceId,
    threadId,
    goalId,
    readableKnowledgePages: null,
    caller,
  });
  expect(viewMissing.board?.cardStates[cardAcceptedActive.cardId]).toMatchObject({
    status: 'done',
    blockedReasons: expect.arrayContaining(['work_state_unknown']),
  });
  expect(viewMissing.board?.cardStates[cardAcceptedHealthy.cardId]).toMatchObject({
    status: 'done',
    blockedReasons: [],
  });
  await expect(
    client4.write(writeTarget, goalOperations.ops['goal.change.propose'], {
      workspaceId,
      threadId,
      goalId,
      caller,
      actor,
      operation: 'goal.change.propose',
      requestId: randomUUID(),
      summary: 'Direct archive under missing Task',
      applyDirectly: true,
      operations: [
        {
          op: 'card.archive',
          cardId: cardAcceptedActive.cardId,
          expectedRevision: cardAcceptedActive.revision,
          reason: 'Must refuse missing Task',
        },
      ],
    })
  ).rejects.toMatchObject({ code: 'recovery_required' });
  await expect(
    client4.write(writeTarget, gateStorageOperations.ops.respond, {
      approvalRequestId: pendingArchiveReq.requestId,
      workspaceId,
      threadId,
      turnId: pendingArchiveReq.turnId,
      actorId: userId,
      actorAuthority: {
        isDeploymentAdministrator: false,
        policyPermits: true,
        policyVersionId: 'pol_1',
      },
      reader: caller,
      decision: 'granted',
      requestId: randomUUID(),
      expectedUpdatedAt: readGateUpdatedAt(),
      expectedGeneration: 1,
      expectedTurnRevision: 1,
    })
  ).rejects.toMatchObject({ code: 'recovery_required' });

  // Failed Goal with unresolvedIds and a malformed linked Task still renders goal.read with cleanupStillHeld: true.
  await shutdownCoreStorageClient(dataRoot, { drain: true });
  const wsFailed = new Database(wsDbPath, { fileMustExist: true });
  try {
    const parsedTasks = JSON.parse(originalTasksJson) as Record<string, Record<string, unknown>>;
    parsedTasks[activeTaskThreadId] = { ...parsedTasks[activeTaskThreadId], state: 'invalid' };
    wsFailed
      .prepare(
        'UPDATE control_threads SET task_instances_json = ? WHERE id = ? AND workspace_id = ?'
      )
      .run(JSON.stringify(parsedTasks), activeTaskThreadId, workspaceId); // write-time-exception: corrupt linked Task on failed Goal to verify cleanupSummary read isolation
    const goalRow = wsFailed
      .prepare('SELECT payload_json FROM goals WHERE goal_id = ?')
      .get(goalId) as { payload_json: string };
    const goalPayload = JSON.parse(goalRow.payload_json) as Record<string, unknown>;
    goalPayload.disposition = {
      kind: 'failed',
      reason: 'Worker cleanup unconfirmed',
      actorId: userId,
      at,
      unresolvedIds: ['sandbox:sbxi_example'],
    };
    wsFailed
      .prepare('UPDATE goals SET payload_json = ? WHERE goal_id = ?')
      .run(JSON.stringify(goalPayload), goalId); // write-time-exception: place Goal in failed disposition with unresolvedIds alongside malformed linked Task
  } finally {
    wsFailed.close();
  }
  const client5 = getCoreStorageClient(dataRoot);
  const failedView = await client5.read(readTarget, goalReaderOperations.ops.read, {
    workspaceId,
    threadId,
    goalId,
    readableKnowledgePages: null,
    caller,
  });
  expect(failedView.goal?.disposition?.kind).toBe('failed');
  expect(failedView.cleanupSummary?.cleanupStillHeld).toBe(true);
  expect(failedView.cleanupSummary?.unconfirmedWorkerCount).toBeGreaterThanOrEqual(1);
});

it('resolves unlinked backend sessions to real Sandbox occurrences and refuses missing or stopped session proof on restore', async () => {
  seedFixtureUsers(fixture);
  const { dataRoot, workspaceId, core } = fixture;
  const client = getCoreStorageClient(dataRoot);
  const at = '2026-12-29T14:00:00.000Z';
  const targetId = 'host-unlinked-session';
  const originEpoch = allocateEntityId('hepoch');
  const receiptStoreId = '6'.repeat(64);
  const imageDigest = `sha256:${'6'.repeat(64)}`;
  const layout = TEST_STORAGE_LAYOUT;

  createNanoHostDatabase(core, dataRoot);
  const alloc = (
    await client.write(nanohostTarget(dataRoot), hostsRuntimeTargetStorageOps.mutate, {
      kind: 'allocate',
      targetId,
      identityId: targetId,
      deploymentId: 'dep_unlinked',
      observedAt: at,
    })
  ).value!;
  await client.write(nanohostTarget(dataRoot), hostsRuntimeTargetStorageOps.mutate, {
    kind: 'ready',
    targetId,
    identityId: targetId,
    deploymentId: 'dep_unlinked',
    connectionGeneration: alloc.connectionGeneration,
    predecessorFenced: true,
    ready: true,
    freshEmpty: true,
    physicalEpoch: originEpoch,
    receiptStoreId,
    hostSequence: 1,
    slotCount: 6,
    observedAt: at,
  });

  const makeClosedAttemptWithSession = async (
    sandboxBindingRef: string,
    sessionState: 'materializing' | 'materialized',
    backendSessionId = allocateEntityId('sbxi'),
    runtimeTargetId = targetId
  ) => {
    const threadId = allocateEntityId('th');
    const turnId = allocateEntityId('tu');
    const attemptId = `att_${randomUUID()}`;
    const launchId = allocateEntityId('launch');
    const packageSnapshotId = `pkg_${randomUUID()}`;
    await client.write(coreTarget(dataRoot), executionTurnStorageOperations.ops.claimTurn, {
      caller: CORE_CALLER,
      queueEntryId: `qe_${randomUUID()}`,
      backendId: 'nanohost',
      requestId: randomUUID(),
      workspaceId,
      threadId,
      turnId,
      inputId: `in_${randomUUID()}`,
      inputDigest: 'd'.repeat(64),
      triggerActor: { kind: 'user', id: userId },
      requestedAgentId: 'worker-default',
      attemptId,
      launchId,
      packageSnapshotId,
      workspaceRoots: [],
      othersWaiting: null,
    });
    await client.write(nanohostTarget(dataRoot), workerBackendSessionStorageOps.mutate, {
      kind: 'materializing',
      attemptId,
      identity: {
        launchId,
        backendKind: 'nanohost',
        backendSessionId,
        deploymentId: 'dep_unlinked',
        packageSnapshotId,
        runtimeTargetId,
        stagingDirectoryRef: `stage_${randomUUID()}`,
        transientProviderInstanceId: null,
      },
      backendVersion: '0.2.0',
      backendLineage: { kind: 'reference', imageRef: 'openkit/worker:test' },
      lineage: { workspaceId, threadId, turnId },
      sandboxBindingRef,
      observedAt: at,
    });
    if (sessionState === 'materialized') {
      await client.write(nanohostTarget(dataRoot), workerBackendSessionStorageOps.mutate, {
        kind: 'transition',
        attemptId,
        fromState: 'materializing',
        toState: 'materialized',
        observedAt: at,
      });
    }
    await client.write(coreTarget(dataRoot), executionTurnStorageOperations.ops.updateAttempt, {
      caller: CORE_CALLER,
      kind: 'close',
      attemptId,
      terminalCause: 'host-lost',
    });
    return { threadId, attemptId, launchId, turnId };
  };

  // 1. Pre-join materializing session with no Sandbox row yet: live waits, restore and abandonmentOf refuse.
  const preJoin = await makeClosedAttemptWithSession(
    `sbind_${allocateEntityId('sbxi')}`,
    'materializing'
  );

  // 2. Materialized (non-materializing) session with missing Sandbox row: live refuses/unknown, restore refuses (never emits sbind ref).
  const missingSb = await makeClosedAttemptWithSession(
    `sbind_${allocateEntityId('sbxi')}`,
    'materialized'
  );

  // 3. Running session whose matching Sandbox is stopped: live waits, restore refuses.
  const stoppedTargetId = 'host-unlinked-stopped';
  const stoppedEpoch = allocateEntityId('hepoch');
  const stoppedStoreId = '8'.repeat(64);
  const stoppedAlloc = (
    await client.write(nanohostTarget(dataRoot), hostsRuntimeTargetStorageOps.mutate, {
      kind: 'allocate',
      targetId: stoppedTargetId,
      identityId: stoppedTargetId,
      deploymentId: 'dep_unlinked',
      observedAt: at,
    })
  ).value!;
  await client.write(nanohostTarget(dataRoot), hostsRuntimeTargetStorageOps.mutate, {
    kind: 'ready',
    targetId: stoppedTargetId,
    identityId: stoppedTargetId,
    deploymentId: 'dep_unlinked',
    connectionGeneration: stoppedAlloc.connectionGeneration,
    predecessorFenced: true,
    ready: true,
    freshEmpty: true,
    physicalEpoch: stoppedEpoch,
    receiptStoreId: stoppedStoreId,
    hostSequence: 1,
    slotCount: 4,
    observedAt: at,
  });
  const stoppedSbxi = allocateEntityId('sbxi');
  const stoppedSbind = `sbind_${stoppedSbxi}`;
  const stoppedVol = allocateEntityId('wst');
  const stoppedLaunch = allocateEntityId('launch');
  const stoppedThreadPlaceholder = allocateEntityId('th');
  const stoppedContrib = prepareWorkerStorageContributor(
    { storageRef: stoppedVol, workspaceId, contributors: [] },
    {
      workspaceId,
      threadId: stoppedThreadPlaceholder,
      responsibleUserId: userId,
      layout,
      purpose: 'work',
    },
    at,
    1
  );
  await mutateWorkerStorageBindingOffMain(dataRoot, {
    kind: 'create-and-reserve',
    storageRef: stoppedVol,
    expectedRevision: 1,
    deploymentId: 'dep_unlinked',
    runtimeTargetId: stoppedTargetId,
    workspaceId,
    layout,
    responsibleUserId: userId,
    threadId: stoppedThreadPlaceholder,
    purpose: 'work',
    launchId: stoppedLaunch,
    sandboxBindingRef: stoppedSbind,
    authorizedContributorRefs: [stoppedContrib.contributorRef],
    hostStoreId: stoppedStoreId,
    sandboxAllocation: {
      sandboxRuntimeId: stoppedSbxi,
      originPhysicalEpoch: stoppedEpoch,
      sandboxBindingRef: stoppedSbind,
      sandboxIntegrationBindingRef: `sibind_${stoppedSbxi}`,
      sandboxCompatibilityKey: `compat-stopped:${'1'.repeat(64)}`,
      imageDigest,
      environmentClass: 'default',
      maxOpenSessions: 4,
      maxHarnesses: 2,
      maxActiveTurns: 1,
      createRequestId: `creq_${stoppedSbxi}`,
      allocDeadlineAt: '2099-01-01T00:05:00.000Z',
    },
  });
  const stoppedSess = await makeClosedAttemptWithSession(
    stoppedSbind,
    'materialized',
    stoppedSbxi,
    stoppedTargetId
  );
  await mutateExecutionSandboxLifecycleOffMain(dataRoot, {
    kind: 'sandbox-ready',
    sandboxRuntimeId: stoppedSbxi,
    physicalEpoch: stoppedEpoch,
    receiptStoreId: stoppedStoreId,
    createRequestId: `creq_${stoppedSbxi}`,
  });
  await mutateExecutionSandboxLifecycleOffMain(dataRoot, {
    kind: 'begin-stop',
    sandboxRuntimeId: stoppedSbxi,
    stopRequestId: `sreq_${stoppedSbxi}`,
    stopDeadlineAt: '2099-01-01T00:10:00.000Z',
  });
  await fenceHost(dataRoot, stoppedTargetId, userId);
  await mutateExecutionSandboxLifecycleOffMain(dataRoot, {
    kind: 'complete-stop',
    sandboxRuntimeId: stoppedSbxi,
    physicalEpoch: stoppedEpoch,
    receiptStoreId: stoppedStoreId,
    stopProof: { kind: 'host-fenced' },
  });

  // 4. Running session matching a live/lost Sandbox: restore emits exact sandbox:<sandbox_runtime_id> resolving in DB.
  const liveSbxi = allocateEntityId('sbxi');
  const liveSbind = `sbind_${liveSbxi}`;
  const liveVol = allocateEntityId('wst');
  const liveLaunch = allocateEntityId('launch');
  const liveThreadPlaceholder = allocateEntityId('th');
  const liveContrib = prepareWorkerStorageContributor(
    { storageRef: liveVol, workspaceId, contributors: [] },
    {
      workspaceId,
      threadId: liveThreadPlaceholder,
      responsibleUserId: userId,
      layout,
      purpose: 'work',
    },
    at,
    1
  );
  await mutateWorkerStorageBindingOffMain(dataRoot, {
    kind: 'create-and-reserve',
    storageRef: liveVol,
    expectedRevision: 1,
    deploymentId: 'dep_unlinked',
    runtimeTargetId: targetId,
    workspaceId,
    layout,
    responsibleUserId: userId,
    threadId: liveThreadPlaceholder,
    purpose: 'work',
    launchId: liveLaunch,
    sandboxBindingRef: liveSbind,
    authorizedContributorRefs: [liveContrib.contributorRef],
    hostStoreId: receiptStoreId,
    sandboxAllocation: {
      sandboxRuntimeId: liveSbxi,
      originPhysicalEpoch: originEpoch,
      sandboxBindingRef: liveSbind,
      sandboxIntegrationBindingRef: `sibind_${liveSbxi}`,
      sandboxCompatibilityKey: `compat-live:${'2'.repeat(64)}`,
      imageDigest,
      environmentClass: 'default',
      maxOpenSessions: 4,
      maxHarnesses: 2,
      maxActiveTurns: 1,
      createRequestId: `creq_${liveSbxi}`,
      allocDeadlineAt: '2099-01-01T00:05:00.000Z',
    },
  });
  const liveSess = await makeClosedAttemptWithSession(liveSbind, 'materialized', liveSbxi);

  const hostDb = new Database(nanohostTarget(dataRoot).dbPath, { fileMustExist: true });
  try {
    controlStoreFor(core).read((coreTx) => {
      controlStoreFor(hostDb).read((nanohostTx) => {
        // 1. Pre-join materializing session.
        expect(
          readThreadExecutionBarrierInTx(
            { coreTx, nanohostTx, dataRoot },
            { workspaceId, dbGeneration: 1, threadId: preJoin.threadId, now: at, mode: 'live' }
          )
        ).toEqual({ status: 'waiting', hasLiveWork: true, hasHeldClaims: true, unresolvedIds: [] });
        expect(() =>
          readThreadExecutionBarrierInTx(
            { coreTx, nanohostTx, dataRoot },
            {
              workspaceId,
              dbGeneration: 1,
              threadId: preJoin.threadId,
              now: at,
              mode: 'whole-deployment-restore',
            }
          )
        ).toThrow(expect.objectContaining({ code: 'recovery_required' }));

        // 2. Running session with missing Sandbox.
        expect(() =>
          readThreadExecutionBarrierInTx(
            { coreTx, nanohostTx, dataRoot },
            { workspaceId, dbGeneration: 1, threadId: missingSb.threadId, now: at, mode: 'live' }
          )
        ).toThrow(expect.objectContaining({ code: 'recovery_required' }));
        expect(
          readThreadExecutionBarrierInTx(
            { coreTx, nanohostTx, dataRoot },
            {
              workspaceId,
              dbGeneration: 1,
              threadId: missingSb.threadId,
              now: at,
              mode: 'live',
              onProofUnavailable: 'unknown',
            }
          ).status
        ).toBe('unknown');
        expect(() =>
          readThreadExecutionBarrierInTx(
            { coreTx, nanohostTx, dataRoot },
            {
              workspaceId,
              dbGeneration: 1,
              threadId: missingSb.threadId,
              now: at,
              mode: 'whole-deployment-restore',
            }
          )
        ).toThrow(expect.objectContaining({ code: 'recovery_required' }));

        // 3. Running session matching stopped Sandbox.
        expect(
          readThreadExecutionBarrierInTx(
            { coreTx, nanohostTx, dataRoot },
            { workspaceId, dbGeneration: 1, threadId: stoppedSess.threadId, now: at, mode: 'live' }
          )
        ).toEqual({ status: 'waiting', hasLiveWork: true, hasHeldClaims: true, unresolvedIds: [] });
        expect(() =>
          readThreadExecutionBarrierInTx(
            { coreTx, nanohostTx, dataRoot },
            {
              workspaceId,
              dbGeneration: 1,
              threadId: stoppedSess.threadId,
              now: at,
              mode: 'whole-deployment-restore',
            }
          )
        ).toThrow(expect.objectContaining({ code: 'recovery_required' }));

        // 4. Running session matching live Sandbox emits resolvable sandbox:<sandbox_runtime_id>.
        const restoredLive = readThreadExecutionBarrierInTx(
          { coreTx, nanohostTx, dataRoot },
          {
            workspaceId,
            dbGeneration: 1,
            threadId: liveSess.threadId,
            now: at,
            mode: 'whole-deployment-restore',
          }
        );
        expect(restoredLive.status).toBe('quarantined');
        expect(restoredLive.unresolvedIds).toEqual([`sandbox:${liveSbxi}`]);
        expect(
          hostDb
            .prepare('SELECT 1 FROM sandbox_runtime_records WHERE sandbox_runtime_id = ?')
            .get(restoredLive.unresolvedIds[0]!.slice('sandbox:'.length))
        ).toBeDefined();
      });
    });
  } finally {
    hostDb.close();
  }
  await expect(
    client.write(coreTarget(dataRoot), stoppedWorkStorageOperations.ops.abandon, {
      credential: { userId, kind: 'local' },
      requestId: randomUUID(),
      actor: { kind: 'user', id: userId },
      authentication: null,
      attemptId: preJoin.attemptId,
      expectedRevision: 1,
      scopes: [{ scopeRef: `sandbox:${allocateEntityId('sbxi')}`, missingHandoffRefs: [] }],
      endedTurn: { turnId: preJoin.turnId, status: 'failed', completedAt: at },
    })
  ).rejects.toMatchObject({
    code: 'recovery_required',
  });
});

it('reads Task execution barrier claims via indexed lookups without scanning sandbox_participants or sorting with a temp B-tree', async () => {
  const { dataRoot, workspaceId, core } = fixture;
  const client = getCoreStorageClient(dataRoot);
  const at = '2026-12-29T15:00:00.000Z';
  const targetId = 'host-query-plan';
  const originEpoch = allocateEntityId('hepoch');
  const receiptStoreId = '7'.repeat(64);
  const imageDigest = `sha256:${'7'.repeat(64)}`;
  const layout = TEST_STORAGE_LAYOUT;

  createNanoHostDatabase(core, dataRoot);
  const alloc = (
    await client.write(nanohostTarget(dataRoot), hostsRuntimeTargetStorageOps.mutate, {
      kind: 'allocate',
      targetId,
      identityId: targetId,
      deploymentId: 'dep_plan',
      observedAt: at,
    })
  ).value!;
  await client.write(nanohostTarget(dataRoot), hostsRuntimeTargetStorageOps.mutate, {
    kind: 'ready',
    targetId,
    identityId: targetId,
    deploymentId: 'dep_plan',
    connectionGeneration: alloc.connectionGeneration,
    predecessorFenced: true,
    ready: true,
    freshEmpty: true,
    physicalEpoch: originEpoch,
    receiptStoreId,
    hostSequence: 1,
    slotCount: 4,
    observedAt: at,
  });

  const threadId = allocateEntityId('th');
  const planEntries: Array<{
    readonly sbxi: string;
    readonly storageRef: string;
    readonly revision: number;
    readonly attachmentGeneration: number;
    readonly sbind: string;
  }> = [];
  for (let i = 0; i < 3; i += 1) {
    const turnId = allocateEntityId('tu');
    const attemptId = `att_${randomUUID()}`;
    const launchId = allocateEntityId('launch');
    const storageRef = allocateEntityId('wst');
    const sbxi = allocateEntityId('sbxi');
    const sbind = `sbind_${sbxi}`;
    const partId = allocateEntityId('sp');
    await client.write(coreTarget(dataRoot), executionTurnStorageOperations.ops.claimTurn, {
      caller: CORE_CALLER,
      queueEntryId: `qe_${randomUUID()}`,
      backendId: 'nanohost',
      requestId: randomUUID(),
      workspaceId,
      threadId,
      turnId,
      inputId: `in_${randomUUID()}`,
      inputDigest: 'e'.repeat(64),
      triggerActor: { kind: 'user', id: userId },
      requestedAgentId: 'worker-default',
      attemptId,
      launchId,
      packageSnapshotId: `pkg_${randomUUID()}`,
      workspaceRoots: [],
      othersWaiting: null,
    });
    const contrib = prepareWorkerStorageContributor(
      { storageRef, workspaceId, contributors: [] },
      { workspaceId, threadId, responsibleUserId: userId, layout, purpose: 'work' },
      at,
      1
    );
    const res = await mutateWorkerStorageBindingOffMain(dataRoot, {
      kind: 'create-and-reserve',
      storageRef,
      expectedRevision: 1,
      deploymentId: 'dep_plan',
      runtimeTargetId: targetId,
      workspaceId,
      layout,
      responsibleUserId: userId,
      threadId,
      purpose: 'work',
      launchId,
      sandboxBindingRef: sbind,
      authorizedContributorRefs: [contrib.contributorRef],
      hostStoreId: receiptStoreId,
      sandboxAllocation: {
        sandboxRuntimeId: sbxi,
        originPhysicalEpoch: originEpoch,
        sandboxBindingRef: sbind,
        sandboxIntegrationBindingRef: `sibind_${sbxi}`,
        sandboxCompatibilityKey: `compat-plan-${i}:${'5'.repeat(64)}`,
        imageDigest,
        environmentClass: 'default',
        maxOpenSessions: 4,
        maxHarnesses: 2,
        maxActiveTurns: 1,
        createRequestId: `creq_${sbxi}`,
        allocDeadlineAt: '2099-01-01T00:05:00.000Z',
      },
    });
    const actPlan = await mutateWorkerStorageBindingOffMain(dataRoot, {
      kind: 'activate',
      storageRef,
      expectedRevision: res.revision,
      attachmentGeneration: res.attachmentGeneration,
      sandboxBindingRef: sbind,
      targets: res.targets.map((t) => ({ ...t, initialized: true })),
      createOriginPhysicalEpoch: originEpoch,
    });
    planEntries.push({
      sbxi,
      storageRef,
      revision: actPlan.revision,
      attachmentGeneration: actPlan.attachmentGeneration,
      sbind,
    });
    await mutateExecutionSandboxLifecycleOffMain(dataRoot, {
      kind: 'sandbox-ready',
      sandboxRuntimeId: sbxi,
      physicalEpoch: originEpoch,
      receiptStoreId,
      createRequestId: `creq_${sbxi}`,
    });
    await mutateExecutionSandboxLifecycleOffMain(dataRoot, {
      kind: 'join-participant',
      sandboxRuntimeId: sbxi,
      sandboxBindingRef: sbind,
      workspaceId,
      threadId,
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
      attachmentGeneration: actPlan.attachmentGeneration,
      workSlotRef: contrib.workSlotRef,
      harnessInstanceId: `hinst_${randomUUID()}`,
      harnessHandleId: `hnd_${randomUUID()}`,
      participantId: partId,
    });
    await mutateExecutionSandboxLifecycleOffMain(dataRoot, {
      kind: 'begin-stop',
      sandboxRuntimeId: sbxi,
      stopRequestId: `sreq_${sbxi}`,
      stopDeadlineAt: '2099-01-01T00:10:00.000Z',
    });
    await mutateExecutionSandboxLifecycleOffMain(dataRoot, {
      kind: 'dispose-participant',
      sandboxRuntimeId: sbxi,
      participantId: partId,
      closeRef: `sreq_${sbxi}`,
      proof: { kind: 'member-stopped', physicalEpoch: originEpoch, receiptStoreId },
    });
    await client.write(coreTarget(dataRoot), executionTurnStorageOperations.ops.updateAttempt, {
      caller: CORE_CALLER,
      kind: 'close',
      attemptId,
      terminalCause: 'completed',
    });
  }
  await fenceHost(dataRoot, targetId, userId);
  for (const entry of planEntries) {
    await mutateExecutionSandboxLifecycleOffMain(dataRoot, {
      kind: 'complete-stop',
      sandboxRuntimeId: entry.sbxi,
      physicalEpoch: originEpoch,
      receiptStoreId,
      stopProof: { kind: 'host-fenced' },
    });
    const currentVol = await readWorkerStorageBindingOffMain(dataRoot, entry.storageRef);
    if (currentVol && currentVol.state !== 'unknown') {
      await mutateWorkerStorageBindingOffMain(dataRoot, {
        kind: 'mark-unknown',
        storageRef: entry.storageRef,
        expectedRevision: currentVol.revision,
        attachmentGeneration: currentVol.attachmentGeneration,
        clearOccupant: true,
        hostLost: true,
        sandboxBindingRef: entry.sbind,
        deleteLossReason: 'host_fenced',
      });
    }
  }

  const hostDb = new Database(nanohostTarget(dataRoot).dbPath, { fileMustExist: true });
  try {
    const plans: string[] = [];
    const inspectingHostTx = {
      get: <T = unknown>(sql: string, ...params: unknown[]) => {
        for (const r of hostDb.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as {
          detail: string;
        }[]) {
          plans.push(r.detail);
        }
        return hostDb.prepare(sql).get(...params) as T | undefined;
      },
      all: <T = unknown>(sql: string, ...params: unknown[]) => {
        for (const r of hostDb.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as {
          detail: string;
        }[]) {
          plans.push(r.detail);
        }
        return hostDb.prepare(sql).all(...params) as T[];
      },
    };
    controlStoreFor(core).read((coreTx) => {
      const verdict = readThreadExecutionBarrierInTx(
        { coreTx, nanohostTx: inspectingHostTx, dataRoot },
        { workspaceId, dbGeneration: 1, threadId, now: at, mode: 'live' }
      );
      expect(verdict.status).toBe('clean');
    });
    expect(plans.length).toBeGreaterThan(0);
    expect(plans.filter((line) => line.includes('SCAN sandbox_participants'))).toEqual([]);
    expect(plans.filter((line) => line.includes('SCAN worker_backend_sessions'))).toEqual([]);
    expect(plans.filter((line) => line.includes('SCAN sandbox_runtime_records'))).toEqual([]);
    expect(plans.filter((line) => line.includes('USE TEMP B-TREE'))).toEqual([]);
  } finally {
    hostDb.close();
  }
});
