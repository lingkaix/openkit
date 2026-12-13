import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GOAL_OPERATION_DEFINITIONS, OPERATION_DEFINITIONS } from '@openkit/app-api-schemas';
import { allocateEntityId } from '@openkit/protocol';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  createInMemoryRuntimeConfigSnapshot,
  createRuntimeConfigManager,
} from '../config/runtime-config.js';
import { FsStore } from '../lib/store.js';
import { createConversationService } from '../mode-entry-routes.js';
import { createOperationInvocation } from '../operation-composition.js';
import { OperationError } from '../operation-error.js';
import { admitOperation } from '../operation-resolvers.js';
import { createPendingRequestOperationImplementations } from '../pending-request-operations.js';
import { closeRetrievalServices } from '../retrieval-service.js';
import { applyControlAdmission } from '../storage/control-store-admission.js';
import { getControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import { openCoreDb, openWorkspaceDb, readWorkspaceLifecycle } from '../storage/db.js';
import {
  readDurableOriginalCommitByKey,
  readDurableOriginalCommitByRequestId,
} from '../storage/lifecycle-commit-p03.js';
import { applyMigrations, applyScopedMigrations } from '../storage/migrate.js';
import { transitionAdmittedNanoHostRuntimeTarget } from '../storage/nanohost-transport-owner.js';
import { joinSandboxParticipantInTransaction } from '../storage/sandbox-participant-native.js';
import {
  beginSandboxStopInTransaction,
  completeSandboxStopAtomicInTransaction,
} from '../storage/sandbox-stop-atomic.js';
import {
  mutateAdmittedTestNanoHost,
  openAdmittedTestNanoHost,
  readAdmittedTestNanoHost,
  readStoppedTestNanoHost,
} from '../test-support/admitted-nanohost.js';
import { createTestGatewayConfig } from '../test-support/agent-environment.js';
import { createApp } from '../test-support/app.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { testGoalDomainProposal } from '../test-support/goal-domain.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import {
  createTestHarnessOnReadySandbox,
  testVolumeAllocation,
} from '../test-support/sandbox-volume-fixture.js';
import { admitTestWorkerTurn } from '../test-support/thread-session-report.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { considerGoal, createGoalCoordinator, createGoalTools } from './goal-coordinator.js';
import {
  advanceGoalRevision,
  checkGoalCommandIntent,
  executeGoalOperation,
  listExportableGoalState,
  readGoalView,
} from './goal-owner.js';
import { commandInputHash } from './idempotent-command.js';
import { openNanoHostHarnessHandle } from './nanohost-harness.js';
import {
  admitIfIdle,
  raiseRecordedPendingRequest,
  respondRecordedApproval,
} from './pending-request-flow.js';
import {
  claimOrRefuseGrant,
  type PendingRequestRecord,
  readPendingRequest,
} from './pending-requests.js';

/** Initializes real native owners and closes the worker before deleting the private root. */
function createPersistentStore(dataRoot: string) {
  const coreDb = openCoreDb(dataRoot);
  applyMigrations(coreDb);
  ensureLocalUser(coreDb);
  onTestFinished(async () => {
    await getControlStoreWorkerClient().shutdown();
    coreDb.sqlite.close();
    rmSync(dataRoot, { recursive: true, force: true });
  });
  return new FsStore({ dataRoot });
}

describe('Goal durable owner', () => {
  it('rolls back the Goal Thread with its rejected receipt and retries the same request once', async () => {
    const root = mkdtempSync(join(tmpdir(), 'goal-receipt-rollback-'));
    const store = createPersistentStore(root);
    const workspace = await store.createWorkspace('Goal receipt rollback');
    let db = openWorkspaceDb(root, workspace.id);
    applyScopedMigrations(db);
    const context = {
      actor: { kind: 'local' as const, userId: 'usr_00000000-0000-7000-8000-000000000001' },
    };
    const input = {
      workspaceId: workspace.id,
      requestId: '55555555-5555-4555-8555-555555555555',
      intent: 'Produce a reviewed design',
    };
    const scope = { workspaceId: workspace.id, actorId: context.actor.userId };
    try {
      // Abort the final receipt in the real owner's transaction, after Goal and Thread creation.
      db.sqlite.exec(`
        CREATE TRIGGER reject_goal_receipt BEFORE INSERT ON idempotency_requests
        WHEN NEW.command_name = 'goal.create'
        BEGIN SELECT RAISE(ABORT, 'goal receipt rejected'); END;
      `);
      await expect(
        executeGoalOperation('goal.create', input, context, store, db)
      ).rejects.toMatchObject({
        code: 'constraint',
        commit: 'not-committed',
      });
      expect(db.sqlite.prepare('SELECT goal_id FROM goals').all()).toEqual([]);
      expect(db.sqlite.prepare('SELECT request_id FROM idempotency_requests').all()).toEqual([]);
      expect(store.getCommandRequest('goal.create', input.requestId, scope, db)).toBeNull();
      const inMemory = store.listThreads(workspace.id).map((thread) => thread.id);
      const canonicalFiles = readdirSync(join(root, 'workspaces', workspace.id), {
        recursive: true,
      }).filter((path) => /(?:^|[/\\])thread\.json$/.test(path as string));
      db.sqlite.exec('DROP TRIGGER reject_goal_receipt');
      await getControlStoreWorkerClient().shutdown();
      db.sqlite.close();
      db = openWorkspaceDb(root, workspace.id);
      const reopened = new FsStore({ dataRoot: root });
      expect(db.sqlite.prepare('SELECT goal_id FROM goals').all()).toEqual([]);
      expect(db.sqlite.prepare('SELECT request_id FROM idempotency_requests').all()).toEqual([]);
      expect(reopened.getCommandRequest('goal.create', input.requestId, scope, db)).toBeNull();
      expect({
        inMemory,
        canonicalFiles,
        afterReopen: reopened.listThreads(workspace.id).map((thread) => thread.id),
      }).toEqual({ inMemory: [], canonicalFiles: [], afterReopen: [] });

      const created = await executeGoalOperation('goal.create', input, context, reopened, db);
      expect(created.goal).toMatchObject({ intent: input.intent });
      expect(await executeGoalOperation('goal.create', input, context, reopened, db)).toEqual(
        created
      );
      expect(reopened.listThreads(workspace.id).map((thread) => thread.id)).toEqual([
        created.goal!.threadId,
      ]);
      expect(db.sqlite.prepare('SELECT goal_id FROM goals').all()).toEqual([
        { goal_id: created.goal!.goalId },
      ]);
      expect(db.sqlite.prepare('SELECT request_id FROM idempotency_requests').all()).toEqual([
        { request_id: input.requestId },
      ]);
      expect(reopened.getCommandRequest('goal.create', input.requestId, scope, db)).toMatchObject({
        response: { kind: 'goal', id: created.goal!.goalId },
      });
    } finally {
      db.sqlite.close();
    }
  });

  it('creates intent and cards without work and preserves intent history after revision', async () => {
    const root = mkdtempSync(join(tmpdir(), 'goal-owner-'));
    const store = createPersistentStore(root);
    const ws = await store.createWorkspace('Goal test');
    const db = openWorkspaceDb(root, ws.id);
    applyScopedMigrations(db);
    try {
      const context = {
        actor: { kind: 'local' as const, userId: 'usr_00000000-0000-7000-8000-000000000001' },
      };
      const created = await executeGoalOperation(
        'goal.create',
        {
          workspaceId: ws.id,
          requestId: '11111111-1111-4111-8111-111111111111',
          intent: 'Produce a reviewed design',
        },
        context,
        store,
        db
      );
      expect(created.goal?.activePlanVersionId).toBeNull();
      expect(created.tasks).toEqual([]);
      expect(
        new FsStore({ dataRoot: root }).getThread(ws.id, created.goal!.threadId).visibility
      ).toBe('workspace');
      const replayed = await executeGoalOperation(
        'goal.create',
        {
          workspaceId: ws.id,
          requestId: '11111111-1111-4111-8111-111111111111',
          intent: 'Produce a reviewed design',
        },
        context,
        store,
        db
      );
      expect(replayed.goal?.goalId).toBe(created.goal?.goalId);
      expect(store.listThreads(ws.id)).toHaveLength(1);
      const goal = created.goal!;
      const revised = await executeGoalOperation(
        'goal.intent.revise',
        {
          workspaceId: ws.id,
          threadId: goal.threadId,
          goalId: goal.goalId,
          requestId: '22222222-2222-4222-8222-222222222222',
          expectedRevision: 0,
          intent: 'Produce a reviewed design without deployment',
        },
        context,
        store,
        db
      );
      expect(revised.goal?.intentHistory.map((entry) => entry.intent)).toEqual([
        'Produce a reviewed design',
        'Produce a reviewed design without deployment',
      ]);
      await expect(
        executeGoalOperation(
          'goal.intent.revise',
          {
            workspaceId: ws.id,
            threadId: goal.threadId,
            goalId: goal.goalId,
            requestId: '33333333-3333-4333-8333-333333333333',
            expectedRevision: 0,
            intent: 'stale',
          },
          context,
          store,
          db
        )
      ).rejects.toMatchObject({ code: 'revision_conflict' });
    } finally {
      db.sqlite.close();
    }
  });
  it('creates shared Goal execution in the owner-only personal Workspace', async () => {
    const root = mkdtempSync(join(tmpdir(), 'goal-audience-'));
    const store = createPersistentStore(root);
    const ws = await store.ensureQuickChatWorkspace('usr_00000000-0000-7000-8000-000000000001');
    const db = openWorkspaceDb(root, ws.id);
    applyScopedMigrations(db);
    try {
      const created = await executeGoalOperation(
        'goal.create',
        {
          workspaceId: ws.id,
          requestId: '44444444-4444-4444-8444-444444444444',
          intent: 'Produce a shared design',
        },
        { actor: { kind: 'local', userId: 'usr_00000000-0000-7000-8000-000000000001' } },
        store,
        db
      );
      expect(ws.kind).toBe('personal');
      expect(
        new FsStore({ dataRoot: root }).getThread(ws.id, created.goal!.threadId)
      ).toMatchObject({ visibility: 'workspace', threadSource: 'conversation' });
      expect(db.sqlite.prepare('SELECT * FROM goals').all()).toHaveLength(1);
    } finally {
      db.sqlite.close();
    }
  });
});

// Regressions exercise exact commitments independently of their historical input basis.
describe('Proposed Plan eligibility', () => {
  async function fixture() {
    const root = mkdtempSync(join(tmpdir(), 'goal-plan-'));
    const store = createPersistentStore(root);
    const ws = await store.createWorkspace('Plan eligibility');
    const db = openWorkspaceDb(root, ws.id);
    onTestFinished(() => {
      if (db.sqlite.open) db.sqlite.close();
    });
    applyScopedMigrations(db);
    const human = {
      actor: { kind: 'local' as const, userId: 'usr_00000000-0000-7000-8000-000000000001' },
    };
    let serial = 10;
    const requestId = () => `00000000-0000-4000-8000-${String(serial++).padStart(12, '0')}`;
    const created = await executeGoalOperation(
      'goal.create',
      { workspaceId: ws.id, requestId: requestId(), intent: 'Produce a design' },
      human,
      store,
      db
    );
    const scope = {
      workspaceId: ws.id,
      threadId: created.goal!.threadId,
      goalId: created.goal!.goalId,
    };
    const turn = await store.createTurn(
      ws.id,
      scope.threadId,
      'Coordinate',
      { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' },
      undefined,
      { executorKind: 'coordinator', agentId: 'goal-coordinator' }
    );
    const coordinator = { ...human, coordinatorTurnId: turn.id };
    const cardView = await executeGoalOperation(
      'goal.card.create',
      { ...scope, requestId: requestId(), description: 'Design the schema', priority: 1 },
      human,
      store,
      db
    );
    const card = cardView.cards[0]!;
    async function propose(by: 'human' | 'coordinator' = 'coordinator') {
      const current = await executeGoalOperation('goal.read', scope, human, store, db);
      const view = await executeGoalOperation(
        'goal.plan.propose',
        {
          ...scope,
          requestId: requestId(),
          expectedRevision: current.goal!.changeRevision,
          goalDomain: testGoalDomainProposal(scope.workspaceId, scope.goalId),
          commitment: {
            intentBasis: { revision: 0, intent: 'Produce a design' },
            cards: [
              {
                cardId: card.cardId,
                revision: 0,
                description: card.description,
                priority: card.priority,
              },
            ],
            permittedAdjustments: 'Refine the design without deployment',
            completionEvidence: ['Reviewed design'],
            boundaries: 'No deployment',
          },
        },
        by === 'human' ? human : coordinator,
        store,
        db
      );
      return view.versions.at(-1)!;
    }
    async function resolve(pendingRequestId: string) {
      return executeGoalOperation(
        'goal.plan.approve',
        { ...scope, requestId: requestId(), pendingRequestId, decision: 'granted' },
        human,
        store,
        db
      );
    }
    async function consume(pendingRequestId: string, grantAuthority = () => true) {
      return executeGoalOperation(
        'goal.plan.approve',
        { ...scope, requestId: requestId(), pendingRequestId, decision: 'granted' },
        coordinator,
        store,
        db,
        { grantAuthority }
      );
    }
    return {
      root,
      store,
      db,
      human,
      coordinator,
      scope,
      card,
      requestId,
      propose,
      resolve,
      consume,
    };
  }

  const retainedFamilies = [
    'goals',
    'goal_cards',
    'goal_plan_versions',
    'goal_card_tasks',
  ] as const;
  async function retainedFixture(table: (typeof retainedFamilies)[number]) {
    const f = await fixture();
    if (table === 'goal_plan_versions' || table === 'goal_card_tasks') {
      const plan = await f.propose();
      if (table === 'goal_card_tasks') {
        await f.resolve(plan.pendingRequestId);
        await f.consume(plan.pendingRequestId);
        const task = await f.store.createThread(f.scope.workspaceId, 'Retained Task');
        f.db.sqlite.transaction(() =>
          applyControlAdmission(
            f.db,
            {
              goalTaskCitation: {
                goalId: f.scope.goalId,
                cardId: f.card.cardId,
                planVersionId: plan.planVersionId,
                cardRevision: 0,
                intentRevision: 0,
                withinCurrentIntent: true,
                withinPermittedAdjustments: true,
                rationale: 'Design within the approved commitment.',
              },
              threadId: task.id,
            },
            f.store
          )
        )();
      }
    }
    return f;
  }

  /** Creates one linked Task Turn through the ordinary Store, before physical placement. */
  async function runningChild(status: 'pending' | 'running' = 'running') {
    const f = await retainedFixture('goal_card_tasks');
    const task = readGoalView(f.store, f.db, f.scope.goalId).tasks[0]!;
    const actor = { kind: 'user' as const, id: f.human.actor.userId };
    const agent = {
      id: testEntityId('launch', 'goal-stopping-task'),
      agentId: 'goal-stop-worker',
      threadId: task.threadId,
    };
    let turn = await f.store.createTurn(
      f.scope.workspaceId,
      task.threadId,
      'Run the linked Task',
      actor,
      undefined,
      {
        executorKind: 'worker',
        agentId: agent.agentId,
        status: 'pending',
        agentAdmission: {
          threadId: task.threadId,
          scopeKind: 'task',
          scopeRef: task.threadId,
          originalKey: 'goal-stopping-task',
        },
      }
    );
    if (status === 'running')
      turn = admitTestWorkerTurn(f.store, turn, agent.id, {
        attemptId: testEntityId('attempt', 'goal-task-cancel'),
      });
    expect(turn.status).toBe(status);
    expect(agent.threadId).toBe(turn.threadId);
    return { ...f, task, turn, agent };
  }

  /** Separates the ordinary terminal hint's real J2 readback from a later boot delivery. */
  async function finishStoppedChild(f: Awaited<ReturnType<typeof runningChild>>, at: string) {
    const live = vi.spyOn(getControlStoreWorkerClient(), 'journal');
    try {
      await f.store.completeTurn(f.turn.id, { status: 'cancelled', completedAt: at });
      // Agent-last can decide K7 inside the terminal transaction from an already consumed J2.
      if (
        readDurableOriginalCommitByKey(f.db.sqlite, `task-terminal:${f.task.threadId}`)?.edgeId ===
        'K7'
      )
        return;
      const posted = await vi.waitFor(
        () => {
          const index = live.mock.calls.findIndex(
            ([, input]) =>
              String(input.kind) === 'task-retirement' &&
              'taskId' in input &&
              input.taskId === f.task.threadId
          );
          expect(index).toBeGreaterThanOrEqual(0);
          return live.mock.results[index]!;
        },
        { timeout: 5000 }
      );
      expect(posted.type).toBe('return');
      await posted.value;
    } finally {
      live.mockRestore();
    }
  }

  function stopChild(f: Awaited<ReturnType<typeof runningChild>>, reason: string) {
    const card = listExportableGoalState(f.db).cards.find(
      ({ cardId }) => cardId === f.card.cardId
    )!;
    return executeGoalOperation(
      'goal.card.cancel',
      {
        ...f.scope,
        cardId: card.cardId,
        requestId: f.requestId(),
        expectedRevision: card.revision,
        reason,
      },
      f.human,
      f.store,
      f.db
    );
  }

  function retainedThread(db: ReturnType<typeof openWorkspaceDb>, threadId: string) {
    return db.sqlite.prepare('SELECT * FROM control_threads WHERE id=?').get(threadId) as
      | { agent_scopes_json?: string | null; task_instances_json?: string | null }
      | undefined;
  }

  function readAgentScope(db: ReturnType<typeof openWorkspaceDb>, threadId: string, key: string) {
    return JSON.parse(retainedThread(db, threadId)?.agent_scopes_json ?? '{}')[key] as
      | { state: string; revision: number; active_turn_id: string | null }
      | undefined;
  }

  it('rr-agent-task-stop A2/T3: Task Stop cancels the already-owned Queued Turn before T1', async () => {
    const f = await runningChild('pending');
    try {
      const coreDb = openCoreDb(f.root);
      onTestFinished(() => {
        coreDb.sqlite.close();
      });
      recordWorkspaceOwnerMembership({
        coreDb,
        workspaceId: f.scope.workspaceId,
        ownerUserId: f.human.actor.userId,
      });
      const generation = readWorkspaceLifecycle(coreDb.sqlite, f.scope.workspaceId)?.generation;
      if (!generation) throw new Error('Fixture Workspace generation is unavailable.');
      const key = JSON.stringify([f.scope.workspaceId, generation, 'task', f.task.threadId]);
      expect.soft(readAgentScope(f.db, f.task.threadId, key)).toMatchObject({
        state: 'Active',
        active_turn_id: f.turn.id,
      });
      await stopChild(f, 'Stop the queued Task');
      const cold = openWorkspaceDb(f.root, f.scope.workspaceId);
      try {
        const reopened = new FsStore({ dataRoot: f.root });
        const turn = reopened.getTurnById(f.turn.id);
        expect.soft(turn.status).toBe('cancelled');
        expect.soft(reopened.getTurnLineage(turn)?.launchId).toBeNull();
        expect.soft(readDurableOriginalCommitByRequestId(cold.sqlite, f.turn.id)).toMatchObject({
          edgeId: 'T3',
          committedState: 'Cancelled',
        });
        expect(readAgentScope(cold, f.task.threadId, key)).toMatchObject({
          state: 'Stopped',
          active_turn_id: null,
        });
      } finally {
        cold.sqlite.close();
      }
    } finally {
      f.db.sqlite.close();
    }
  });

  it('G3_/G7_ (lane-D 01): Goal cancellation waits for the child K7 and never wakes a replacement', async () => {
    const f = await runningChild();
    try {
      const member = await taskMember(f);
      const boot = taskBoot(f, member.coreDb);
      const prior = f.coordinator.coordinatorTurnId;
      const at = () => new Date().toISOString();
      // An outstanding effect keeps the child Turn live through the Stop request.
      const call = await f.store.createItem({
        id: allocateEntityId('it'),
        owner: f.turn.owner,
        threadId: f.turn.threadId,
        turnId: f.turn.id,
        type: 'tool-call',
        status: 'in_progress',
        server: 'fixture',
        tool: 'external-effect',
        arguments: null,
        result: null,
        error: null,
        createdAt: at(),
        completedAt: null,
        durationMs: null,
      });
      await f.store.completeTurn(prior, { status: 'completed', completedAt: at() });
      const coordinators = () =>
        f.store
          .listThreadTurns(f.scope.workspaceId, f.scope.threadId)
          .map(({ id, status }) => ({ id, status }));
      const original = [{ id: prior, status: 'completed' }];
      expect(coordinators()).toEqual(original);
      const read = () => readGoalView(f.store, f.db, f.scope.goalId).goal!;
      const task = (db = f.db) =>
        Object.values(JSON.parse(retainedThread(db, f.task.threadId)?.task_instances_json ?? '{}'));
      const wake = () => considerGoal(f.store, f.db, f.scope.goalId);
      const [cancel] = await Promise.allSettled([
        executeGoalOperation(
          'goal.cancel',
          {
            ...f.scope,
            requestId: f.requestId(),
            expectedRevision: read().changeRevision,
            reason: 'Stop the Goal',
          },
          f.human,
          f.store,
          f.db,
          {
            wake: async () => {
              await wake();
            },
          }
        ),
      ]);
      expect
        .soft(cancel.status, cancel.status === 'rejected' ? String(cancel.reason) : '')
        .toBe('fulfilled');
      expect
        .soft(read())
        .toMatchObject({ stopping: { reason: 'Stop the Goal' }, disposition: null });
      expect.soft(coordinators()).toEqual(original);
      await expect(wake()).resolves.toBeNull();
      await f.store.updateItem(call.id, { status: 'completed', completedAt: at(), durationMs: 0 });
      await finishStoppedChild(f, at());
      expect(f.store.getTurnById(f.turn.id).status).toBe('cancelled');
      expect(f.store.getTurnLineage(f.turn)?.launchId).toBe(f.agent.id);
      const scopeKey = JSON.stringify([
        f.scope.workspaceId,
        member.dbGeneration,
        'task',
        f.task.threadId,
      ]);
      expect(readAgentScope(f.db, f.task.threadId, scopeKey)).toMatchObject({
        state: 'Stopped',
        active_turn_id: null,
      });
      expect(member.readJ2()).toBeNull();
      expect(task()).toMatchObject([
        { state: 'Stopping', target_terminal: 'Cancelled', terminalReceiptKey: null },
      ]);
      expect(read()).toMatchObject({ stopping: { reason: 'Stop the Goal' }, disposition: null });
      expect(coordinators()).toEqual(original);

      // Commit the actual Native Stop and deliver its original member receipt through boot.
      member.disposeMember();
      expect(member.memberState()).toBe('disposed');
      const j2 = member.readJ2();
      expect(j2).toMatchObject({ originalKey: member.originalKey, committedState: 'Disposed' });
      expect(JSON.parse(j2!.intentJson)).toMatchObject({
        workspaceId: f.scope.workspaceId,
        dbGeneration: member.dbGeneration,
        participantId: member.participantId,
        taskId: f.task.threadId,
        wholeStopOriginalKey: `stop-complete:${'e'.repeat(64)}`,
      });
      await boot();
      const cold = openWorkspaceDb(f.root, f.scope.workspaceId);
      try {
        const k7Key = `task-terminal:${f.task.threadId}`;
        expect(task(cold)).toMatchObject([{ state: 'Cancelled', terminalReceiptKey: k7Key }]);
        const k7 = readDurableOriginalCommitByKey(cold.sqlite, k7Key);
        expect(k7).toMatchObject({ edgeId: 'K7', committedState: 'Cancelled' });
        const cancelled = readGoalView(f.store, cold, f.scope.goalId).goal;
        expect(cancelled).toMatchObject({
          stopping: null,
          disposition: { kind: 'cancelled', reason: 'Stop the Goal' },
        });
        member.disposeMember();
        await boot();
        await expect(wake()).resolves.toBeNull();
        expect(member.readJ2()).toEqual(j2);
        expect(readDurableOriginalCommitByKey(cold.sqlite, k7Key)).toEqual(k7);
        expect(read()).toEqual(cancelled);
        expect(coordinators()).toEqual(original);
      } finally {
        cold.sqlite.close();
      }
    } finally {
      f.db.sqlite.close();
    }
  });

  it('G4_/G7_ (lane-D 01): ordinary completion of the last coordinator commits Goal cancellation', async () => {
    const f = await fixture();
    try {
      const read = () => readGoalView(f.store, f.db, f.scope.goalId);
      expect(read().tasks).toEqual([]);
      const reason = 'Stop after the coordinator finishes';
      await executeGoalOperation(
        'goal.cancel',
        {
          ...f.scope,
          requestId: f.requestId(),
          expectedRevision: read().goal!.changeRevision,
          reason,
        },
        f.human,
        f.store,
        f.db
      );
      expect(read().goal).toMatchObject({ stopping: { reason }, disposition: null });
      const completed = await f.store.completeTurn(f.coordinator.coordinatorTurnId, {
        status: 'completed',
        completedAt: new Date().toISOString(),
      });
      expect(completed.status).toBe('completed');
      const cold = openWorkspaceDb(f.root, f.scope.workspaceId);
      try {
        expect(readGoalView(f.store, cold, f.scope.goalId).goal).toMatchObject({
          disposition: { kind: 'cancelled', reason },
        });
      } finally {
        cold.sqlite.close();
      }
    } finally {
      f.db.sqlite.close();
    }
  });

  async function taskMember(f: Awaited<ReturnType<typeof runningChild>>) {
    const coreDb = openCoreDb(f.root);
    onTestFinished(() => {
      coreDb.sqlite.close();
    });
    recordWorkspaceOwnerMembership({
      coreDb,
      workspaceId: f.scope.workspaceId,
      ownerUserId: f.human.actor.userId,
    });
    const native = await openAdmittedTestNanoHost(coreDb);
    const at = () => new Date().toISOString();
    const epoch = 'hepoch_019af584-0000-7abc-8123-456789abcdef';
    const host = {
      targetId: 'task-stop-host',
      identityId: 'task-stop-host',
      deploymentId: 'fixture-deployment',
    };
    const admitted = await transitionAdmittedNanoHostRuntimeTarget(native.value, {
      ...host,
      kind: 'allocate',
      observedAt: at(),
    });
    if (admitted.state !== 'ready' || !admitted.value)
      throw new Error('Fixture Host is unavailable.');
    expect(
      await transitionAdmittedNanoHostRuntimeTarget(native.value, {
        ...host,
        kind: 'ready',
        observedAt: at(),
        connectionGeneration: admitted.value.connectionGeneration,
        physicalEpoch: epoch,
        receiptStoreId: 'b'.repeat(64),
        freshEmpty: true,
        predecessorFenced: true,
        ready: true,
      })
    ).toMatchObject({ state: 'ready', value: { ready: true } });
    const sandbox = testVolumeAllocation(epoch, at()).sandboxAllocation;
    const { sandboxRuntimeId, sandboxBindingRef } = sandbox;
    const participantId = testEntityId('sp', 'goal-task-cancel');
    const dbGeneration = readWorkspaceLifecycle(coreDb.sqlite, f.scope.workspaceId)?.generation;
    if (!dbGeneration) throw new Error('Fixture Workspace generation is unavailable.');
    await createTestHarnessOnReadySandbox(coreDb, native.value.owner, {
      adapterId: 'codex',
      adapterVersion: '0.153.4',
      harnessBindingRef: 'task-harness-binding',
      harnessCompatibilityKey: 'e'.repeat(64),
      harnessInstanceId: 'task-harness',
      imageDigest: `sha256:${'a'.repeat(64)}`,
      originPhysicalEpoch: epoch,
      sandboxBindingRef,
      sandboxCompatibilityKey: 'd'.repeat(64),
      sandboxIntegrationBindingRef: 'task-integration',
      sandboxRuntimeId,
      runtimeTargetId: host.targetId,
      timestamp: at(),
    });
    await openNanoHostHarnessHandle(native.value.owner, {
      launchId: f.agent.id,
      bindingCompatibilityKey: 'c'.repeat(64),
      harnessHandleId: 'task-runtime-binding',
      effectiveSetupGeneration: 1,
      harnessInstanceId: 'task-harness',
      workspaceId: f.scope.workspaceId,
      threadId: f.task.threadId,
      timestamp: at(),
    });
    mutateAdmittedTestNanoHost(coreDb, (sqlite) => {
      joinSandboxParticipantInTransaction(sqlite, {
        participantId,
        workspaceId: f.scope.workspaceId,
        dbGeneration,
        sandboxRuntimeId,
        launchId: f.agent.id,
        agentId: f.agent.agentId,
        threadId: f.task.threadId,
        turnId: f.turn.id,
        runOccurrenceId: testEntityId('attempt', 'goal-task-cancel'),
        taskId: f.task.threadId,
        goalId: f.scope.goalId,
        principalId: f.human.actor.userId,
        role: 'worker',
        sharingGroup: 'private-task',
        exposureDigest: 'c'.repeat(64),
        exposureVersion: '1',
        physicalGroupId: 'task-cancel-group',
        originalLaunchRef: 'task-cancel-original',
        launchSpecDigest: 'd'.repeat(64),
        originalPlacementRef: sandboxBindingRef,
        attemptId: testEntityId('attempt', 'goal-task-cancel'),
        harnessHandleId: 'task-runtime-binding',
        harnessInstanceId: 'task-harness',
        harnessSequence: 1,
        timestamp: at(),
      });
    });
    const memberState = () =>
      readAdmittedTestNanoHost(coreDb, (sqlite) =>
        sqlite
          .prepare('SELECT state FROM sandbox_participants WHERE participant_id = ?')
          .pluck()
          .get(participantId)
      );
    const stopRequestId = 'e'.repeat(64);
    const receiptDigest = 'f'.repeat(64);
    const originalKey = `participant-close:${participantId}:J2`;
    const beginMemberStop = (stopDeadlineAt?: string) =>
      mutateAdmittedTestNanoHost(coreDb, (sqlite) => {
        beginSandboxStopInTransaction(sqlite, {
          sandboxRuntimeId,
          stopRequestId,
          ...(stopDeadlineAt ? { stopDeadlineAt } : {}),
          timestamp: at(),
        });
      });
    const disposeMember = () =>
      mutateAdmittedTestNanoHost(coreDb, (sqlite) => {
        beginSandboxStopInTransaction(sqlite, {
          sandboxRuntimeId,
          stopRequestId,
          timestamp: at(),
        });
        completeSandboxStopAtomicInTransaction(sqlite, {
          sandboxRuntimeId,
          sandboxBindingRef,
          originPhysicalEpoch: epoch,
          workspaceCleanupReadbackVerified: true,
          proofKind: 'stopped_ack',
          stopRequestId,
          receiptDigest,
          timestamp: at(),
        });
      });
    const readJ2 = () =>
      readAdmittedTestNanoHost(coreDb, (sqlite) =>
        readDurableOriginalCommitByKey(sqlite, originalKey)
      );
    const sandboxState = () =>
      readAdmittedTestNanoHost(coreDb, (sqlite) =>
        sqlite
          .prepare(
            'SELECT lifecycle_state, stop_deadline_at FROM sandbox_runtime_records WHERE sandbox_runtime_id=?'
          )
          .get(sandboxRuntimeId)
      );
    return {
      memberState,
      sandboxState,
      beginMemberStop,
      disposeMember,
      readJ2,
      coreDb,
      originalKey,
      participantId,
      dbGeneration,
      sandboxRuntimeId,
    };
  }

  it('K3/K7 (lane-D 03): card cancellation stays Stopping until the Task member and Agent settle', async () => {
    const f = await runningChild();
    try {
      const member = await taskMember(f);
      const readCard = () =>
        listExportableGoalState(f.db).cards.find(({ cardId }) => cardId === f.card.cardId);
      const readTask = () =>
        Object.values(
          JSON.parse(retainedThread(f.db, f.task.threadId)?.task_instances_json ?? '{}')
        );
      const agentScope = JSON.stringify([
        f.scope.workspaceId,
        member.dbGeneration,
        'task',
        f.task.threadId,
      ]);
      expect(member.memberState()).toBe('claimed');
      const reason = 'Cancel this contribution';
      await stopChild(f, reason);
      // Give any still-running child its owner-committed terminal Turn before checking the barrier.
      if (f.store.getTurnById(f.turn.id).status === 'running')
        await finishStoppedChild(f, new Date().toISOString());
      expect(f.store.getTurnById(f.turn.id).status).toBe('cancelled');
      expect(readAgentScope(f.db, f.task.threadId, agentScope)).toMatchObject({
        state: 'Stopped',
        active_turn_id: null,
      });
      expect(readTask()).toMatchObject([{ state: 'Stopping', terminalReceiptKey: null }]);
      expect(readCard()).toMatchObject({ cancelled: false, stopping: expect.any(Object) });
      expect(member.readJ2()).toBeNull();
      member.disposeMember();
      expect(member.memberState()).toBe('disposed');
      expect(member.readJ2()).toMatchObject({
        originalKey: member.originalKey,
        committedState: 'Disposed',
      });
      // Native J2 is durable, but History has not consumed it yet.
      expect(readTask()).toMatchObject([{ state: 'Stopping', terminalReceiptKey: null }]);
      expect(readCard()).toMatchObject({ cancelled: false, stopping: expect.any(Object) });
      await taskBoot(f, member.coreDb)();
      expect(readTask()).toMatchObject([{ state: 'Cancelled' }]);
      expect(readCard()).toMatchObject({
        cancelled: true,
        cancellationReason: reason,
        stopping: null,
      });
    } finally {
      f.db.sqlite.close();
    }
  });

  function retainedTaskEffects(f: Awaited<ReturnType<typeof runningChild>>) {
    const cold = openWorkspaceDb(f.root, f.scope.workspaceId);
    try {
      // Include the Task/Goal accounting and durable coordinator inbox, not just the card projection.
      const tables = cold.sqlite
        .prepare(`SELECT name FROM sqlite_schema WHERE type='table' AND (
        name IN ('goals', 'control_threads', 'lifecycle_original_commits') OR
        name GLOB 'goal_*' OR name GLOB 'task_*' OR name GLOB '*budget*' OR name GLOB '*inbox*'
      ) ORDER BY name`)
        .pluck()
        .all() as string[];
      return Object.fromEntries(
        tables.map((name) => [
          name,
          cold.sqlite
            .prepare(`SELECT * FROM "${name.replaceAll('"', '""')}"`)
            .all()
            .map((row) => JSON.stringify(row))
            .sort(),
        ])
      );
    } finally {
      cold.sqlite.close();
    }
  }

  function taskBoot(
    f: Awaited<ReturnType<typeof runningChild>>,
    coreDb: ReturnType<typeof openCoreDb>
  ) {
    const config = createInMemoryRuntimeConfigSnapshot({
      dataRoot: null,
      gatewayConfig: createTestGatewayConfig(),
    });
    const unexpected = () => {
      throw new Error('Task Stop replay must not start model work.');
    };
    return createGoalCoordinator({
      store: new FsStore({ dataRoot: f.root }),
      coreDb,
      openWorkspace: (workspaceId) => openWorkspaceDb(f.root, workspaceId),
      runtimeConfig: () => ({
        ...config,
        openKitConfig: {
          ...config.openKitConfig,
          security: {
            ...config.openKitConfig.security,
            pauseAgentWork: true,
          },
        },
      }),
      llmGatewayDispatcher: { createResponses: unexpected },
      resolveGatewayProvider: unexpected,
      services: () => ({}),
      taskTool: unexpected,
      workerCandidates: () => [],
    }).boot;
  }

  it.each(['Agent last', 'J2 last'] as const)(
    'rr-agent-task-stop K7/J2: %s settles once, including duplicate and cold replay',
    async (last) => {
      const f = await runningChild();
      try {
        const member = await taskMember(f);
        const boot = taskBoot(f, member.coreDb);
        const at = new Date().toISOString();
        // Keep a separate effectful Item open so Stop cannot use T11 and settle the Agent eagerly.
        const call = await f.store.createItem({
          id: allocateEntityId('it'),
          owner: f.turn.owner,
          threadId: f.turn.threadId,
          turnId: f.turn.id,
          type: 'tool-call',
          status: 'in_progress',
          server: 'fixture',
          tool: 'external-effect',
          arguments: null,
          result: null,
          error: null,
          createdAt: at,
          completedAt: null,
          durationMs: null,
        });
        const readCard = () =>
          listExportableGoalState(f.db).cards.find(({ cardId }) => cardId === f.card.cardId);
        const pending = { cancelled: false, stopping: expect.any(Object) };
        const reason = 'Stop after both original owners settle';
        const settleAgent = async () => {
          await f.store.updateItem(call.id, {
            status: 'completed',
            completedAt: at,
            durationMs: 0,
          });
          await finishStoppedChild(f, at);
          expect(f.store.getTurnById(f.turn.id).status).toBe('cancelled');
        };
        const settleMember = async () => {
          member.disposeMember();
          expect(member.memberState()).toBe('disposed');
          const receipt = member.readJ2();
          expect(receipt).toMatchObject({
            originalKey: member.originalKey,
            committedState: 'Disposed',
          });
          expect(JSON.parse(receipt!.intentJson)).toMatchObject({
            workspaceId: f.scope.workspaceId,
            dbGeneration: member.dbGeneration,
            participantId: member.participantId,
            taskId: f.task.threadId,
            runOccurrenceId: testEntityId('attempt', 'goal-task-cancel'),
            wholeStopOriginalKey: `stop-complete:${'e'.repeat(64)}`,
          });
          await boot();
        };
        // Give boot a sealed coordinator so it only has the Task to reconcile.
        await f.store.completeTurn(f.coordinator.coordinatorTurnId, {
          status: 'completed',
          completedAt: at,
        });
        const readTask = () =>
          Object.values(
            JSON.parse(retainedThread(f.db, f.task.threadId)?.task_instances_json ?? '{}')
          );
        await stopChild(f, reason);
        expect.soft(readCard()).toMatchObject(pending);
        await (last === 'Agent last' ? settleMember() : settleAgent());
        expect.soft(readCard()).toMatchObject(pending);
        expect
          .soft(readTask())
          .toMatchObject([{ state: 'Stopping', target_terminal: 'Cancelled' }]);
        await (last === 'Agent last' ? settleAgent() : settleMember());
        expect
          .soft(readCard())
          .toMatchObject({ cancelled: true, cancellationReason: reason, stopping: null });
        expect.soft(readTask()).toMatchObject([{ state: 'Cancelled' }]);
        const once = retainedTaskEffects(f);
        const terminal = (once.lifecycle_original_commits ?? []).filter(
          (row) => JSON.parse(row).edge_id === 'K7'
        );
        expect.soft(terminal).toHaveLength(1);
        const original = member.readJ2();
        // Deliver the same Native result again, rescan its retained original, then reopen cold.
        member.disposeMember();
        await boot();
        expect(retainedTaskEffects(f)).toEqual(once);
        await getControlStoreWorkerClient().shutdown();
        await taskBoot(f, member.coreDb)();
        expect(retainedTaskEffects(f)).toEqual(once);
        // With no Task pending, boot need not re-admit a Native writer to read retained evidence.
        expect(
          readStoppedTestNanoHost(member.coreDb, (sqlite) =>
            readDurableOriginalCommitByKey(sqlite, member.originalKey)
          )
        ).toEqual(original);
      } finally {
        f.db.sqlite.close();
      }
    }
  );

  it('rr-agent-task-stop K6: a deadline with an unisolated original member cannot settle or refund', async () => {
    const f = await runningChild();
    try {
      const member = await taskMember(f);
      const deadline = new Date().toISOString();
      await f.store.completeTurn(f.coordinator.coordinatorTurnId, {
        status: 'completed',
        completedAt: deadline,
      });
      await stopChild(f, 'Stop with one unresolved exposure');
      // Closing ingress is not Lost quarantine. Leave the exact Task-owned occurrence in J1.
      member.beginMemberStop(deadline);
      expect(member.sandboxState()).toMatchObject({
        lifecycle_state: 'closing',
        stop_deadline_at: deadline,
      });
      expect(member.memberState()).toBe('closing');
      expect(member.readJ2()).toBeNull();
      if (f.store.getTurnById(f.turn.id).status === 'running') {
        await f.store.completeTurn(f.turn.id, { status: 'completed', completedAt: deadline });
      }
      const card = () =>
        listExportableGoalState(f.db).cards.find(({ cardId }) => cardId === f.card.cardId);
      const pendingCard = card();
      expect.soft(pendingCard).toMatchObject({ cancelled: false, stopping: expect.any(Object) });
      const key = JSON.stringify([
        f.scope.workspaceId,
        member.dbGeneration,
        'task',
        f.task.threadId,
      ]);
      expect.soft(readAgentScope(f.db, f.task.threadId, key)).toMatchObject({
        state: 'Stopped',
        active_turn_id: null,
      });
      const before = retainedTaskEffects(f);
      await taskBoot(f, member.coreDb)();
      const fact = Object.values(
        JSON.parse(retainedThread(f.db, f.task.threadId)?.task_instances_json ?? '{}')
      );
      expect.soft(fact).toMatchObject([{ state: 'Stopping', target_terminal: 'Cancelled' }]);
      const after = retainedTaskEffects(f);
      expect(card()).toEqual(pendingCard);
      expect(
        (after.lifecycle_original_commits ?? []).filter((row) =>
          ['K5', 'K6', 'K7'].includes(JSON.parse(row).edge_id)
        )
      ).toEqual([]);
      expect(after.goals).toEqual(before.goals);
      for (const table of Object.keys(before).filter((name) => /budget|inbox/.test(name))) {
        expect(after[table]).toEqual(before[table]);
      }
      expect(member.memberState()).toBe('closing');
      expect(member.readJ2()).toBeNull();
    } finally {
      f.db.sqlite.close();
    }
  });

  it('rr-agent-task-stop K6: boot settles the Task after its original member is quarantined', async () => {
    const f = await runningChild();
    try {
      const member = await taskMember(f);
      const { markSandboxStopLostInTransaction } = await import(
        '../storage/sandbox-allocation-native.js'
      );
      const timestamp = new Date().toISOString();
      await f.store.completeTurn(f.coordinator.coordinatorTurnId, {
        status: 'completed',
        completedAt: timestamp,
      });
      await stopChild(f, 'Stop with one isolated member');
      member.beginMemberStop(timestamp);
      mutateAdmittedTestNanoHost(member.coreDb, (sqlite) => {
        markSandboxStopLostInTransaction(sqlite, {
          sandboxRuntimeId: member.sandboxRuntimeId,
          timestamp: new Date().toISOString(),
        });
      });
      if (f.store.getTurnById(f.turn.id).status === 'running') {
        await f.store.completeTurn(f.turn.id, { status: 'completed', completedAt: timestamp });
      }
      const task = () => {
        const raw = retainedThread(f.db, f.task.threadId)?.task_instances_json ?? '{}';
        return JSON.parse(raw)[f.task.threadId];
      };
      const deadline = Date.parse(task().stopObligations.deadlineAt);
      await new Promise((resolve) => setTimeout(resolve, Math.max(0, deadline - Date.now())));
      await taskBoot(f, member.coreDb)();
      expect(task()).toMatchObject({
        state: 'Failed',
        cleanup_unresolved: true,
        unresolvedIds: expect.arrayContaining([member.participantId, member.sandboxRuntimeId]),
      });
      expect(member.sandboxState()).toMatchObject({ lifecycle_state: 'lost' });
      expect(member.readJ2()).toBeNull();
    } finally {
      f.db.sqlite.close();
    }
  });

  it('rr-agent-task-stop A4/L0: private import retains the chat scope that authorized Start reopens', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-agent-chat-import-'));
    const store = createPersistentStore(dataRoot);
    const coreDb = openCoreDb(dataRoot);
    onTestFinished(async () => {
      await closeRetrievalServices();
      coreDb.sqlite.close();
    });
    const ownerUserId = 'usr_00000000-0000-7000-8000-000000000001';
    const requestId = '2d9b29c4-c6bd-4cc0-8a30-41361e07d8f4';
    const source = await store.createWorkspace('Source');
    const sourceThread = await store.createThread(source.id, 'Retained chat');
    const workspaceId = testEntityId('ws', 'imported-agent-scope');
    const threadId = testEntityId('th', 'imported-agent-scope');
    const input = {
      workspace: { ...source, id: workspaceId },
      threads: [
        { ...sourceThread, id: threadId, owner: { kind: 'workspace' as const, workspaceId } },
      ],
      turns: [],
      knowledge: [],
      itemRevisions: [],
      artifacts: [],
      turnEvents: [],
      agentScopes: [{ threadId, scopeKind: 'chat' as const, scopeRef: threadId }],
      notebookInitialization: {
        requestId: '05bbd675-18be-456f-8433-284e18453570',
        producer: { kind: 'user' as const, id: ownerUserId },
        instructionReference: 'agent-scope-import-fixture',
      },
    };
    await store.importWorkspaceSnapshot(input);
    recordWorkspaceOwnerMembership({ coreDb, workspaceId, ownerUserId });
    const generation = readWorkspaceLifecycle(coreDb.sqlite, workspaceId)?.generation;
    if (!generation) throw new Error('Imported Workspace generation is unavailable.');
    const scopeKey = JSON.stringify([workspaceId, generation, 'chat', threadId]);
    const read = () => {
      const db = openWorkspaceDb(dataRoot, workspaceId);
      try {
        return readAgentScope(db, threadId, scopeKey);
      } finally {
        db.sqlite.close();
      }
    };
    const stopped = read();
    expect(stopped).toMatchObject({ state: 'Stopped', active_turn_id: null });
    const restarted = new FsStore({ dataRoot });
    const app = createApp({ store: restarted, coreDb, dataRoot });
    const start = () =>
      app.request('/api/app/operations/agent.start', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-openkit-request-id': requestId },
        body: JSON.stringify({ workspaceId, scopeKey, expectedRevision: stopped!.revision }),
      });
    const result = await start();
    expect(result.ok).toBe(true);
    const active = read();
    expect(active).toMatchObject({
      state: 'Active',
      revision: stopped!.revision + 1,
      active_turn_id: null,
    });
    const replay = await start();
    expect(replay.status).toBe(result.status);
    expect(await replay.text()).toBe(await result.text());
    expect(read()).toEqual(active);
    expect(restarted.listThreadTurns(workspaceId, threadId)).toEqual([]);
  });

  it('G_2 (lane-D 06): a refused Gate persists Denied and never claims an effect or activates a Plan', async () => {
    const f = await fixture();
    try {
      const proposed = await f.propose();
      const id = proposed.pendingRequestId;
      expect(readPendingRequest(f.db.sqlite, id)).toMatchObject({
        state: 'pending',
        claim: 'unclaimed',
      });
      const reason = 'The requested execution is no longer authorized.';
      const decided = claimOrRefuseGrant(
        f.db.sqlite,
        id,
        { kind: 'user', id: f.human.actor.userId },
        new Date().toISOString(),
        () => ({ outcome: 'refuse', reason }),
        f.human.actor
      );
      expect(decided.applied).toBe('refused');
      const cold = openWorkspaceDb(f.root, f.scope.workspaceId);
      try {
        expect(readGoalView(f.store, cold, f.scope.goalId).goal!.activePlanVersionId).toBeNull();
        expect(readPendingRequest(cold.sqlite, id)).toMatchObject({
          state: 'resolved',
          resolution: 'denied',
          claim: 'unclaimed',
          executionCallId: null,
          disposition: 'denied-not-executed',
          dispositionReason: reason,
        });
      } finally {
        cold.sqlite.close();
      }
    } finally {
      f.db.sqlite.close();
    }
  });

  /** Captures the complete native tuple, including receipts and any attempted work publication. */
  function pendingGoalRows(db: ReturnType<typeof openWorkspaceDb>) {
    return Object.fromEntries(
      [
        'goals',
        'goal_cards',
        'goal_plan_versions',
        'goal_card_tasks',
        'pending_requests',
        'idempotency_requests',
        'audit_events',
        'control_threads',
        'control_turns',
        'control_product_entries',
      ].map((table) => [table, db.sqlite.prepare(`SELECT * FROM ${table}`).all()])
    );
  }

  /** Uses the registered public response owner, not the low-level grant or Goal-only writer. */
  function respondPendingGoal(
    store: FsStore,
    input: {
      workspaceId: string;
      threadId: string;
      turnId: string;
      approvalRequestId: string;
      requestId: string;
      decision: 'granted' | 'denied';
    }
  ) {
    const actor = { kind: 'local' as const, userId: 'usr_00000000-0000-7000-8000-000000000001' };
    return createPendingRequestOperationImplementations({
      coreDb: undefined,
      store,
      inflightCommands: new WeakMap(),
      repositoryWorkspaceDb: (workspaceId) => openWorkspaceDb(store.dataRoot, workspaceId),
      checkCommandIntent: checkGoalCommandIntent,
    })['approval.respond'](input, {
      kind: 'public',
      actor,
      actorRef: { kind: 'user', id: actor.userId },
      scope: { kind: 'workspace', workspaceId: input.workspaceId },
    });
  }

  /** Obtains both addressing forms through owners before deliberate SQL fault injection. */
  async function pendingGoalFixture(address: 'coordinator' | 'linked-task') {
    const f = await (address === 'coordinator' ? fixture() : retainedFixture('goal_card_tasks'));
    let pending: PendingRequestRecord;
    if (address === 'coordinator') {
      const plan = await f.propose();
      pending = readPendingRequest(f.db.sqlite, plan.pendingRequestId)!;
    } else {
      const task = readGoalView(f.store, f.db, f.scope.goalId).tasks[0]!;
      const turn = await f.store.createTurn(
        f.scope.workspaceId,
        task.threadId,
        'Review the linked Task',
        { kind: 'user', id: f.human.actor.userId }
      );
      pending = await raiseRecordedPendingRequest(f.store, f.db.sqlite, {
        requestId: `ap_${f.requestId()}`,
        workspaceId: f.scope.workspaceId,
        threadId: task.threadId,
        raisingTurnId: turn.id,
        requestItemId: testEntityId('it', 'goal-linked-task-approval'),
        kind: 'approval',
        requesterKind: 'person',
        responsibleUserId: f.human.actor.userId,
        governedIntent: { action: 'review.apply' },
        approval: { kind: 'permission', title: 'Review Task', description: 'Review this Task.' },
        now: new Date().toISOString(),
      });
    }
    const input = {
      workspaceId: pending.workspaceId,
      threadId: pending.threadId,
      turnId: pending.raisingTurnId,
      approvalRequestId: pending.requestId,
      requestId: f.requestId(),
    };
    return { ...f, pending, input };
  }

  for (const address of ['coordinator', 'linked-task'] as const)
    for (const decision of ['granted', 'denied'] as const) {
      it(`commits ${decision} Pending and addressed ${address} Goal revision with the original receipt and replays without work`, async () => {
        const f = await pendingGoalFixture(address);
        const input = { ...f.input, decision };
        const before = readGoalView(f.store, f.db, f.scope.goalId).goal!;
        const work = pendingGoalRows(f.db);
        // Goal's wake marker and Pending's fact must already agree at the original receipt boundary.
        f.db.sqlite.exec(`
          CREATE TRIGGER require_pending_goal_tuple BEFORE INSERT ON idempotency_requests
          WHEN NEW.command_name = 'approval.respond' AND NEW.request_id = '${input.requestId}'
          BEGIN
            SELECT CASE WHEN NOT EXISTS (
              SELECT 1 FROM pending_requests p JOIN goals g ON g.goal_id = '${before.goalId}'
              WHERE p.request_id = '${f.pending.requestId}' AND p.state = 'resolved'
                AND p.resolution = '${decision}' AND p.claim = 'unclaimed'
                AND json_extract(g.payload_json, '$.changeRevision') = ${before.changeRevision + 1}
            ) THEN RAISE(ABORT, 'Pending Goal tuple missing at receipt') END;
          END;
        `);
        const result = await respondPendingGoal(f.store, input);
        expect(result).toMatchObject({ id: f.pending.requestId, status: decision });
        const advanced = readGoalView(f.store, f.db, f.scope.goalId).goal!;
        expect(advanced).toEqual({
          ...before,
          changeRevision: before.changeRevision + 1,
          updatedAt: expect.any(String),
        });
        expect(readPendingRequest(f.db.sqlite, f.pending.requestId)).toMatchObject({
          state: 'resolved',
          resolution: decision,
          claim: 'unclaimed',
          ...(decision === 'granted' ? { disposition: null } : {}),
          requesterKind: f.pending.requesterKind,
          launchId: f.pending.launchId,
          agentId: f.pending.agentId,
          governedIntent: f.pending.governedIntent,
          decidingActor: { kind: 'user', id: f.human.actor.userId },
          decidingActorContext: f.human.actor,
        });
        expect(f.db.sqlite.prepare('SELECT * FROM control_turns').all()).toEqual(
          work.control_turns
        );
        expect(f.db.sqlite.prepare('SELECT * FROM goal_card_tasks').all()).toEqual(
          work.goal_card_tasks
        );
        expect(
          f.db.sqlite
            .prepare(
              'SELECT command_name,request_id,response_kind,response_id FROM idempotency_requests WHERE request_id=?'
            )
            .get(input.requestId)
        ).toEqual({
          command_name: 'approval.respond',
          request_id: input.requestId,
          response_kind: 'approval',
          response_id: f.pending.requestId,
        });
        const committed = pendingGoalRows(f.db);
        await getControlStoreWorkerClient().shutdown();
        const reopened = new FsStore({ dataRoot: f.root });
        expect(await respondPendingGoal(reopened, input)).toEqual(result);
        expect(pendingGoalRows(f.db)).toEqual(committed);
      });

      it(`rolls back ${decision} Pending and ${address} Goal when the late original receipt fails`, async () => {
        const f = await pendingGoalFixture(address);
        const input = { ...f.input, decision };
        const goal = readGoalView(f.store, f.db, f.scope.goalId).goal!;
        const before = pendingGoalRows(f.db);
        // This fault fires only after BOTH real mutations. A missing advance makes the command succeed,
        // so an early unrelated refusal cannot substitute for the required late rollback witness.
        f.db.sqlite.exec(`
          CREATE TRIGGER reject_pending_goal_receipt BEFORE INSERT ON idempotency_requests
          WHEN NEW.command_name = 'approval.respond' AND NEW.request_id = '${input.requestId}'
            AND EXISTS (
              SELECT 1 FROM pending_requests p JOIN goals g ON g.goal_id = '${goal.goalId}'
              WHERE p.request_id = '${f.pending.requestId}' AND p.state = 'resolved'
                AND p.resolution = '${decision}'
                AND json_extract(g.payload_json, '$.changeRevision') = ${goal.changeRevision + 1}
            )
          BEGIN SELECT RAISE(ABORT, 'late original Pending receipt failure'); END;
        `);
        await expect(respondPendingGoal(f.store, input)).rejects.toMatchObject({
          code: 'constraint',
          commit: 'not-committed',
        });
        expect(pendingGoalRows(f.db)).toEqual(before);
        await getControlStoreWorkerClient().shutdown();
        expect(pendingGoalRows(f.db)).toEqual(before);
        f.db.sqlite.exec('DROP TRIGGER reject_pending_goal_receipt');
        const reopened = new FsStore({ dataRoot: f.root });
        expect(await respondPendingGoal(reopened, input)).toMatchObject({ status: decision });
        expect(readGoalView(reopened, f.db, f.scope.goalId).goal!.changeRevision).toBe(
          goal.changeRevision + 1
        );
      });
    }

  it('OLD-FAIL: command-intent denial records denied-not-executed with its decision', async () => {
    const f = await pendingGoalFixture('coordinator');
    await respondPendingGoal(f.store, { ...f.input, decision: 'denied' });
    // Pending Requests, Execute A Granted Call: "A denial records denied-not-executed
    // without re-evaluation." OLD denyPendingRequest limits this to server-bound calls.
    expect(readPendingRequest(f.db.sqlite, f.pending.requestId)).toMatchObject({
      state: 'resolved',
      resolution: 'denied',
      claim: 'unclaimed',
      disposition: 'denied-not-executed',
    });
  });

  for (const table of ['goals', 'goal_card_tasks'] as const)
    for (const decision of ['granted', 'denied'] as const)
      it(`refuses ${decision} Pending at an unsupported retained ${table} format without partial mutation`, async () => {
        const f = await pendingGoalFixture('linked-task');
        // The person approval has no Goal preview read: this refusal must come from native advancement.
        f.db.sqlite
          .prepare(`UPDATE ${table} SET schema_version=2,payload_json='{' WHERE goal_id=?`)
          .run(f.scope.goalId);
        const before = pendingGoalRows(f.db);
        expect(() => readGoalView(f.store, f.db, f.scope.goalId)).toThrow(
          'Unsupported retained record format.'
        );
        // Pending's worker reports this retained-format fault as a definite SQL refusal.
        await expect(respondPendingGoal(f.store, { ...f.input, decision })).rejects.toMatchObject({
          code: 'sql-failed',
          commit: 'not-committed',
        });
        expect(pendingGoalRows(f.db)).toEqual(before);
        await getControlStoreWorkerClient().shutdown();
        expect(pendingGoalRows(f.db)).toEqual(before);
      });

  it.each(retainedFamilies)(
    'writes %s v1 and preserves descriptive retained content',
    async (table) => {
      const f = await retainedFixture(table);
      const row = f.db.sqlite
        .prepare(
          `SELECT schema_version AS schemaVersion, payload_json FROM ${table} WHERE goal_id=?`
        )
        .get(f.scope.goalId) as { schemaVersion: number; payload_json: string };
      expect(row.schemaVersion).toBe(1);
      expect(listExportableGoalState(f.db).goals).toHaveLength(1);
      const payload = JSON.parse(row.payload_json);
      payload.futureNote = 'retained';
      if (table === 'goals') payload.intentHistory[0].futureNote = 'retained history';
      const annotatedBytes = JSON.stringify(payload);
      f.db.sqlite
        .prepare(`UPDATE ${table} SET payload_json=? WHERE goal_id=?`)
        .run(annotatedBytes, f.scope.goalId);

      const view = readGoalView(f.store, f.db, f.scope.goalId);
      expect(view.goal?.intent).toBe('Produce a design');
      expect(view.cards[0]?.description).toBe('Design the schema');
      if (table === 'goals') {
        advanceGoalRevision(f.db, f.scope.goalId);
        await f.store.updateTurn(f.coordinator.coordinatorTurnId, {
          status: 'completed',
          completedAt: new Date().toISOString(),
        });
        expect((await considerGoal(f.store, f.db, f.scope.goalId))?.agentId).toBe(
          'goal-coordinator'
        );
      } else if (table === 'goal_cards') {
        await executeGoalOperation(
          'goal.card.edit',
          {
            ...f.scope,
            requestId: f.requestId(),
            cardId: f.card.cardId,
            expectedRevision: 0,
            description: 'Design with retained context',
            priority: 2,
          },
          f.human,
          f.store,
          f.db
        );
      } else if (table === 'goal_plan_versions') {
        expect(view.versions[0]?.commitment.boundaries).toBe('No deployment');
      } else {
        expect(view.tasks[0]).toMatchObject({
          cardId: f.card.cardId,
          missing: false,
          admittedAt: null,
        });
      }
      const retained = f.db.sqlite
        .prepare(`SELECT payload_json FROM ${table} WHERE goal_id=?`)
        .get(f.scope.goalId) as { payload_json: string };
      expect(JSON.parse(retained.payload_json).futureNote).toBe('retained');
      if (table === 'goals')
        expect(JSON.parse(retained.payload_json).intentHistory[0].futureNote).toBe(
          'retained history'
        );
      if (table === 'goal_plan_versions' || table === 'goal_card_tasks')
        expect(retained.payload_json).toBe(annotatedBytes);
    }
  );

  it.each(retainedFamilies)(
    'refuses %s version 2 before malformed JSON or overwrite',
    async (table) => {
      const f = await retainedFixture(table);
      f.db.sqlite
        .prepare(`UPDATE ${table} SET schema_version=2, payload_json=? WHERE goal_id=?`)
        .run('{', f.scope.goalId);
      expect(() => readGoalView(f.store, f.db, f.scope.goalId)).toThrow(
        'Unsupported retained record format.'
      );
      expect(() => listExportableGoalState(f.db)).toThrow('Unsupported retained record format.');
      if (table === 'goals') {
        expect(() => advanceGoalRevision(f.db, f.scope.goalId)).toThrow(
          'Unsupported retained record format.'
        );
        await expect(considerGoal(f.store, f.db, f.scope.goalId)).rejects.toThrow(
          'Unsupported retained record format.'
        );
      }
      if (table === 'goal_cards') {
        await expect(
          executeGoalOperation(
            'goal.card.edit',
            {
              ...f.scope,
              requestId: f.requestId(),
              cardId: f.card.cardId,
              expectedRevision: 0,
              description: 'Must not replace retained content',
              priority: 2,
            },
            f.human,
            f.store,
            f.db
          )
        ).rejects.toThrow('Unsupported retained record format.');
      }
      expect(
        f.db.sqlite
          .prepare(
            `SELECT schema_version AS schemaVersion, payload_json FROM ${table} WHERE goal_id=?`
          )
          .get(f.scope.goalId)
      ).toEqual({ schemaVersion: 2, payload_json: '{' });
    }
  );

  for (const edit of ['intent', 'card'] as const)
    for (const timing of ['before-resolution', 'after-grant'] as const)
      it(`${edit} edit ${timing} preserves exact proposed bytes and eligibility`, async () => {
        const f = await fixture();
        try {
          const plan = await f.propose();
          if (timing === 'after-grant') await f.resolve(plan.pendingRequestId);
          const beforeEdit = await executeGoalOperation(
            'goal.read',
            f.scope,
            f.human,
            f.store,
            f.db
          );
          if (edit === 'intent')
            await executeGoalOperation(
              'goal.intent.revise',
              {
                ...f.scope,
                requestId: f.requestId(),
                expectedRevision: 0,
                intent: 'Produce a design without implementation',
              },
              f.human,
              f.store,
              f.db
            );
          else
            await executeGoalOperation(
              'goal.card.edit',
              {
                ...f.scope,
                requestId: f.requestId(),
                cardId: f.card.cardId,
                expectedRevision: 0,
                description: 'Design the schema with examples',
                priority: 2,
              },
              f.human,
              f.store,
              f.db
            );
          const afterEdit = await executeGoalOperation(
            'goal.read',
            f.scope,
            f.human,
            f.store,
            f.db
          );
          expect(afterEdit.goal!.changeRevision).toBe(beforeEdit.goal!.changeRevision + 1);
          if (timing === 'before-resolution') await f.resolve(plan.pendingRequestId);
          const consumeInput = {
            ...f.scope,
            requestId: f.requestId(),
            pendingRequestId: plan.pendingRequestId,
            decision: 'granted' as const,
          };
          const result = await executeGoalOperation(
            'goal.plan.approve',
            consumeInput,
            f.coordinator,
            f.store,
            f.db,
            { grantAuthority: () => true }
          );
          expect(result.goal!.activePlanVersionId).toBe(plan.planVersionId);
          expect(result.versions[0]!.bytes).toBe(plan.bytes);
          expect(result.versions[0]!.digest).toBe(plan.digest);
          expect(result.tasks).toEqual([]);
          if (edit === 'intent')
            expect(result.goal!.intent).toBe('Produce a design without implementation');
          else expect(result.cards[0]!.description).toBe('Design the schema with examples');
          f.db.sqlite.close();
          f.db = openWorkspaceDb(f.root, f.scope.workspaceId);
          applyScopedMigrations(f.db);
          const restarted = new FsStore({ dataRoot: f.root });
          const replayed = await executeGoalOperation(
            'goal.plan.approve',
            consumeInput,
            f.coordinator,
            restarted,
            f.db,
            { grantAuthority: () => true }
          );
          expect(replayed.goal!.activePlanVersionId).toBe(plan.planVersionId);
          expect(replayed.goal!.changeRevision).toBe(result.goal!.changeRevision);
          expect(replayed.versions[0]!.bytes).toBe(plan.bytes);
          expect(
            replayed.requests.find((request) => request.requestId === plan.pendingRequestId)
          ).toMatchObject({
            claim: 'finished',
            disposition: 'approved-executed',
          });
          expect(replayed.tasks).toEqual([]);
        } finally {
          f.db.sqlite.close();
        }
      });
  for (const surface of ['goal-operation', 'shared-approval'] as const)
    it(`refuses changed Plan bytes through ${surface} before recording a grant`, async () => {
      const f = await fixture();
      try {
        const plan = await f.propose();
        f.db.sqlite
          .prepare('UPDATE goal_plan_versions SET payload_json=? WHERE plan_version_id=?')
          .run(JSON.stringify({ ...plan, bytes: `${plan.bytes} ` }), plan.planVersionId);
        const attempt =
          surface === 'goal-operation'
            ? f.resolve(plan.pendingRequestId)
            : respondRecordedApproval({
                coreDb: undefined,
                store: f.store,
                sqlite: f.db.sqlite,
                workspaceId: f.scope.workspaceId,
                threadId: f.scope.threadId,
                approvalRequestId: plan.pendingRequestId,
                decision: 'granted',
                actorId: f.human.actor.userId,
                requestActor: f.human.actor,
                dependencies: {
                  openWorkspace: () => f.db,
                  checkCommandIntent: checkGoalCommandIntent,
                },
              });
        await expect(attempt).rejects.toMatchObject({ code: 'approval_conflict' });
        expect(readPendingRequest(f.db.sqlite, plan.pendingRequestId)).toMatchObject({
          state: 'pending',
          resolution: null,
          claim: 'unclaimed',
        });
      } finally {
        f.db.sqlite.close();
      }
    });
  it('refuses Coordinator self-resolution before any human grant', async () => {
    const f = await fixture();
    try {
      const plan = await f.propose();
      await expect(f.consume(plan.pendingRequestId)).rejects.toMatchObject({
        code: 'coordinator_self_approval_denied',
      });
    } finally {
      f.db.sqlite.close();
    }
  });
  it('supersedes only pending P1 when P2 precedes the P1 response', async () => {
    const f = await fixture();
    try {
      const p1 = await f.propose();
      const p2 = await f.propose();
      await expect(f.resolve(p1.pendingRequestId)).rejects.toMatchObject({
        code: 'request_not_pending',
      });
      const view = await executeGoalOperation('goal.read', f.scope, f.human, f.store, f.db);
      expect(view.requests.find((r) => r.requestId === p1.pendingRequestId)).toMatchObject({
        state: 'ended',
        reason: 'Superseded by a newer Plan proposal.',
      });
      expect(view.goal!.proposedPlanVersionId).toBe(p2.planVersionId);
    } finally {
      f.db.sqlite.close();
    }
  });
  it('retains a granted P1 across a newer proposal and prevents rollback after P2 activation', async () => {
    const f = await fixture();
    try {
      const p1 = await f.propose();
      await f.resolve(p1.pendingRequestId);
      const p2 = await f.propose();
      const active = await f.consume(p1.pendingRequestId);
      expect(active.goal!.activePlanVersionId).toBe(p1.planVersionId);
      expect(active.goal!.proposedPlanVersionId).toBe(p2.planVersionId);
      await f.resolve(p2.pendingRequestId);
      const later = await f.consume(p2.pendingRequestId);
      expect(later.goal!.activePlanVersionId).toBe(p2.planVersionId);
    } finally {
      f.db.sqlite.close();
    }
  });
  it.each(['exact', 'missing', 'contradictory', 'duplicate', 'damaged', 'incomplete-v1'] as const)(
    'consumes a delivered Goal Plan grant only with its exact decision Item (%s)',
    async (publication) => {
      const f = await fixture();
      await f.store.completeTurn(f.coordinator.coordinatorTurnId, {
        status: 'completed',
        completedAt: new Date().toISOString(),
      });
      const plan = await f.propose('human');
      const pendingRequestId = plan.pendingRequestId;
      const granted = await f.resolve(pendingRequestId);
      expect(granted.goal!.activePlanVersionId).toBeNull();

      const pendingServices = {
        openWorkspace: (workspaceId: string) => openWorkspaceDb(f.root, workspaceId),
        requesterAuthority: () => true,
      };
      f.store.startPendingRequestDelivery(pendingServices);
      await admitIfIdle(f.store, pendingServices, f.scope.workspaceId, f.scope.threadId);
      const frozen = readPendingRequest(f.db.sqlite, pendingRequestId)!;
      expect(frozen.delivery).toBe('frozen');
      const turnId = frozen.deliveryTurnId!;
      expect(turnId).not.toBe(frozen.raisingTurnId);
      const decision = f.store
        .getTurnById(turnId)
        .items.find((item) => item.type === 'approval-decision');
      expect(decision).toMatchObject({ approvalRequestId: pendingRequestId, decision: 'granted' });
      await f.store.applyPendingRequestCommand(f.scope.workspaceId, {
        action: 'delivery-prove',
        workspaceId: f.scope.workspaceId,
        turnId,
        now: new Date().toISOString(),
      });
      expect(readPendingRequest(f.db.sqlite, pendingRequestId)?.delivery).toBe('delivered');

      if (publication === 'missing')
        f.db.sqlite
          .prepare("DELETE FROM control_product_entries WHERE kind='item' AND id=?")
          .run(decision!.id);
      if (publication === 'contradictory')
        f.db.sqlite
          .prepare('UPDATE pending_requests SET decided_at=? WHERE request_id=?')
          .run(new Date(Date.parse(frozen.decidedAt!) - 1).toISOString(), pendingRequestId);
      if (publication === 'duplicate')
        await f.store.createItem({
          ...decision!,
          id: testEntityId('it', 'duplicate-goal-plan-decision'),
        });
      if (publication === 'damaged')
        f.db.sqlite
          .prepare(
            `UPDATE control_product_entries
             SET content_json=json_set(content_json,'$.byteLength',json_extract(content_json,'$.byteLength')+1)
             WHERE kind='item' AND id=? AND is_current=1`
          )
          .run(decision!.id);
      if (publication === 'incomplete-v1')
        f.db.sqlite
          .prepare(
            `UPDATE control_product_entries
             SET content_json=json_remove(content_json,'$.byteLength')
             WHERE kind='item' AND id=? AND is_current=1`
          )
          .run(decision!.id);

      const consume = executeGoalOperation(
        'goal.plan.approve',
        { ...f.scope, requestId: f.requestId(), pendingRequestId, decision: 'granted' },
        { ...f.human, coordinatorTurnId: turnId },
        f.store,
        f.db,
        { grantAuthority: () => true }
      );
      if (publication === 'exact') {
        const result = await consume;
        expect(result.goal!.activePlanVersionId).toBe(plan.planVersionId);
        expect(result.versions[0]).toMatchObject({ bytes: plan.bytes, digest: plan.digest });
        expect(result.requests).toMatchObject([
          { requestId: pendingRequestId, claim: 'finished', disposition: 'approved-executed' },
        ]);
        expect(result.tasks).toEqual([]);
      } else {
        const reason =
          'The pending request is contradictory. Read the current Goal and request a new approval.';
        await expect(consume).rejects.toMatchObject({
          code: 'grant_conflict',
          message: reason,
        });
        const result = readGoalView(f.store, f.db, f.scope.goalId);
        expect(result.goal!.activePlanVersionId).toBeNull();
        expect(result.requests).toMatchObject([
          {
            requestId: pendingRequestId,
            claim: 'unclaimed',
            disposition: 'denied-not-executed',
            reason,
          },
        ]);
        expect(result.tasks).toEqual([]);
      }
    }
  );
  it('G1_/G3_/G7_: activates once and replays the terminal cancellation without advancing revision', async () => {
    const f = await fixture();
    try {
      const plan = await f.propose();
      await f.resolve(plan.pendingRequestId);
      await f.consume(plan.pendingRequestId);
      const read = () => readGoalView(f.store, f.db, f.scope.goalId);
      const active = read().goal!;
      expect(active.activePlanVersionId).toBe(plan.planVersionId);
      expect(read().tasks).toEqual([]);
      const coordinator = f.store.getTurnById(f.coordinator.coordinatorTurnId);
      const at = new Date().toISOString();
      // Keep the original coordinator in T12 while this Active Goal accepts Stop.
      const effect = await f.store.createItem({
        id: allocateEntityId('it'),
        owner: coordinator.owner,
        threadId: coordinator.threadId,
        turnId: coordinator.id,
        type: 'tool-call',
        status: 'in_progress',
        server: 'fixture',
        tool: 'external-effect',
        arguments: null,
        result: null,
        error: null,
        createdAt: at,
        completedAt: null,
        durationMs: null,
      });
      const input = {
        ...f.scope,
        requestId: f.requestId(),
        expectedRevision: active.changeRevision,
        reason: 'Stop',
      };
      const cancel = () => executeGoalOperation('goal.cancel', input, f.human, f.store, f.db);
      const stopping = await cancel();
      expect(stopping.goal).toMatchObject({ stopping: { reason: 'Stop' }, disposition: null });
      expect(stopping.goal!.changeRevision).toBeGreaterThan(active.changeRevision);
      expect(await cancel()).toEqual(stopping);
      expect(read().goal).toEqual(stopping.goal);
      await f.store.updateItem(effect.id, { status: 'completed', completedAt: at, durationMs: 0 });
      await f.store.completeTurn(coordinator.id, { status: 'cancelled', completedAt: at });
      const cancelled = read();
      expect(cancelled.goal).toMatchObject({
        stopping: null,
        disposition: { kind: 'cancelled', reason: 'Stop' },
      });
      expect(await cancel()).toEqual(cancelled);
      expect(read()).toEqual(cancelled);
    } finally {
      f.db.sqlite.close();
    }
  });

  it('records cancellation-before-claim as denied-not-executed and never activates', async () => {
    const f = await fixture();
    try {
      const p1 = await f.propose();
      await f.resolve(p1.pendingRequestId);
      const view = await executeGoalOperation('goal.read', f.scope, f.human, f.store, f.db);
      await executeGoalOperation(
        'goal.cancel',
        {
          ...f.scope,
          requestId: f.requestId(),
          expectedRevision: view.goal!.changeRevision,
          reason: 'Stop',
        },
        f.human,
        f.store,
        f.db
      );
      await expect(f.consume(p1.pendingRequestId)).rejects.toMatchObject({
        code: 'grant_conflict',
      });
      const request = f.db.sqlite
        .prepare('SELECT claim,disposition FROM pending_requests WHERE request_id=?')
        .get(p1.pendingRequestId);
      expect(request).toEqual({ claim: 'unclaimed', disposition: 'denied-not-executed' });
    } finally {
      f.db.sqlite.close();
    }
  });
  it('refuses revoked deciding authority before the claim', async () => {
    const f = await fixture();
    try {
      const p1 = await f.propose();
      await f.resolve(p1.pendingRequestId);
      await expect(f.consume(p1.pendingRequestId, () => false)).rejects.toMatchObject({
        code: 'grant_conflict',
      });
      expect(
        f.db.sqlite
          .prepare('SELECT claim,disposition FROM pending_requests WHERE request_id=?')
          .get(p1.pendingRequestId)
      ).toEqual({ claim: 'unclaimed', disposition: 'denied-not-executed' });
    } finally {
      f.db.sqlite.close();
    }
  });
  it('refuses an intent-only prohibition even with an unchanged card, and records exact current citations on later admission', async () => {
    const f = await fixture();
    try {
      const p = await f.propose();
      await f.resolve(p.pendingRequestId);
      await f.consume(p.pendingRequestId);
      const revised = await executeGoalOperation(
        'goal.intent.revise',
        {
          ...f.scope,
          requestId: f.requestId(),
          expectedRevision: 0,
          intent: 'Research only; prohibit implementation',
        },
        f.human,
        f.store,
        f.db
      );
      const thread = await f.store.createThread(f.scope.workspaceId, 'Ordinary Task');
      const input = {
        goalId: f.scope.goalId,
        cardId: f.card.cardId,
        planVersionId: p.planVersionId,
        cardRevision: 0,
        intentRevision: revised.goal!.intentRevision,
        withinCurrentIntent: false,
        withinPermittedAdjustments: true,
        rationale: 'Implementation is now prohibited.',
      };
      expect(() =>
        f.db.sqlite.transaction(() =>
          applyControlAdmission(f.db, { goalTaskCitation: input, threadId: thread.id }, f.store)
        )()
      ).toThrow('not authorized');
      expect(() =>
        f.db.sqlite.transaction(() =>
          applyControlAdmission(
            f.db,
            {
              goalTaskCitation: { ...input, intentRevision: 0, withinCurrentIntent: true },
              threadId: thread.id,
            },
            f.store
          )
        )()
      ).toThrow('changed before reservation');
      f.db.sqlite.transaction(() =>
        applyControlAdmission(
          f.db,
          {
            goalTaskCitation: {
              ...input,
              withinCurrentIntent: true,
              rationale: 'Research the design only.',
            },
            threadId: thread.id,
          },
          f.store
        )
      )();
      const view = await executeGoalOperation('goal.read', f.scope, f.human, f.store, f.db);
      expect(view.tasks[0]).toMatchObject({
        cardRevision: 0,
        planVersionId: p.planVersionId,
        threadId: thread.id,
      });
      expect(view.goal!.disposition).toBeNull();
    } finally {
      f.db.sqlite.close();
    }
  });
  it('admits a current edited card only within permitted adjustments and refuses every cancelled card', async () => {
    const f = await fixture();
    try {
      const plan = await f.propose();
      await f.resolve(plan.pendingRequestId);
      await f.consume(plan.pendingRequestId);
      await executeGoalOperation(
        'goal.card.edit',
        {
          ...f.scope,
          requestId: f.requestId(),
          cardId: f.card.cardId,
          expectedRevision: 0,
          description: 'Design with examples',
          priority: 2,
        },
        f.human,
        f.store,
        f.db
      );
      const task = await f.store.createThread(f.scope.workspaceId, 'Task');
      const admission = {
        goalId: f.scope.goalId,
        cardId: f.card.cardId,
        planVersionId: plan.planVersionId,
        cardRevision: 1,
        intentRevision: 0,
        withinCurrentIntent: true,
        withinPermittedAdjustments: true,
        rationale: 'Examples are within the approved refinement.',
      };
      const reserve = (value: typeof admission) =>
        f.db.sqlite.transaction(() =>
          applyControlAdmission(f.db, { goalTaskCitation: value, threadId: task.id }, f.store)
        )();
      expect(() => reserve({ ...admission, cardRevision: 0 })).toThrow(
        'changed before reservation'
      );
      expect(() => reserve({ ...admission, withinPermittedAdjustments: false })).toThrow(
        'not authorized'
      );
      reserve(admission);
      const linked = await executeGoalOperation('goal.read', f.scope, f.human, f.store, f.db);
      expect(linked.tasks[0]).toMatchObject({ cardRevision: 1, planVersionId: plan.planVersionId });
      await executeGoalOperation(
        'goal.card.cancel',
        {
          ...f.scope,
          requestId: f.requestId(),
          cardId: f.card.cardId,
          expectedRevision: 1,
          reason: 'Stop this contribution',
        },
        f.human,
        f.store,
        f.db
      );
      const another = await f.store.createThread(f.scope.workspaceId, 'Another Task');
      expect(() =>
        f.db.sqlite.transaction(() =>
          applyControlAdmission(
            f.db,
            { goalTaskCitation: { ...admission, cardRevision: 2 }, threadId: another.id },
            f.store
          )
        )()
      ).toThrow('has ended');
      expect(
        (await executeGoalOperation('goal.read', f.scope, f.human, f.store, f.db)).tasks
      ).toHaveLength(1);
    } finally {
      f.db.sqlite.close();
    }
  });
  it('cancels an open Goal with missing Task history without inventing an interrupt or a result', async () => {
    const f = await fixture();
    try {
      const plan = await f.propose();
      await f.resolve(plan.pendingRequestId);
      await f.consume(plan.pendingRequestId);
      const link = {
        goalId: f.scope.goalId,
        cardId: f.card.cardId,
        threadId: 'th_00000000-0000-749e-a37d-2ae7769a39a8',
        planVersionId: plan.planVersionId,
        cardRevision: 0,
        admittedAt: new Date().toISOString(),
      };
      f.db.sqlite
        .prepare(
          'INSERT INTO goal_card_tasks (thread_id,goal_id,card_id,payload_json) VALUES (?,?,?,?)'
        )
        .run(link.threadId, link.goalId, link.cardId, JSON.stringify(link));
      const before = await executeGoalOperation('goal.read', f.scope, f.human, f.store, f.db);
      const interruptedThreadIds: string[] = [];
      const cancelled = await executeGoalOperation(
        'goal.cancel',
        {
          ...f.scope,
          requestId: f.requestId(),
          expectedRevision: before.goal!.changeRevision,
          reason: 'Stop',
        },
        f.human,
        f.store,
        f.db,
        {
          interrupt: (turn) => {
            interruptedThreadIds.push(turn.threadId);
          },
        }
      );
      expect(cancelled.goal).toMatchObject({
        stopping: { reason: 'Stop', target_terminal: 'Cancelled' },
        disposition: null,
      });
      expect(cancelled.tasks[0]).toMatchObject({ admittedAt: null, missing: true, turns: [] });
      expect(interruptedThreadIds).toEqual([f.scope.threadId]);
    } finally {
      f.db.sqlite.close();
    }
  });
  it('cannot consume an unconsumed older grant after a later Plan becomes active', async () => {
    const f = await fixture();
    try {
      const p1 = await f.propose();
      await f.resolve(p1.pendingRequestId);
      const p2 = await f.propose();
      await f.resolve(p2.pendingRequestId);
      await f.consume(p2.pendingRequestId);
      await expect(f.consume(p1.pendingRequestId)).rejects.toMatchObject({
        code: 'grant_conflict',
      });
      const view = await executeGoalOperation('goal.read', f.scope, f.human, f.store, f.db);
      expect(view.goal!.activePlanVersionId).toBe(p2.planVersionId);
    } finally {
      f.db.sqlite.close();
    }
  });
  it('refuses an older grant when the later active Plan record is missing', async () => {
    const f = await fixture();
    try {
      const p1 = await f.propose();
      await f.resolve(p1.pendingRequestId);
      const p2 = await f.propose();
      await f.resolve(p2.pendingRequestId);
      await f.consume(p2.pendingRequestId);
      f.db.sqlite
        .prepare('DELETE FROM goal_plan_versions WHERE plan_version_id=?')
        .run(p2.planVersionId);
      await expect(f.consume(p1.pendingRequestId)).rejects.toMatchObject({
        code: 'grant_conflict',
      });
      const current = await executeGoalOperation('goal.read', f.scope, f.human, f.store, f.db);
      expect(current.goal!.activePlanVersionId).toBe(p2.planVersionId);
      expect(readPendingRequest(f.db.sqlite, p1.pendingRequestId)).toMatchObject({
        claim: 'unclaimed',
        disposition: 'denied-not-executed',
      });
    } finally {
      f.db.sqlite.close();
    }
  });
  it('refuses a Plan grant through completion acceptance without consuming it', async () => {
    const f = await fixture();
    try {
      const plan = await f.propose();
      await f.resolve(plan.pendingRequestId);
      await expect(
        executeGoalOperation(
          'goal.completion.accept',
          {
            ...f.scope,
            requestId: f.requestId(),
            pendingRequestId: plan.pendingRequestId,
            decision: 'granted',
          },
          f.coordinator,
          f.store,
          f.db
        )
      ).rejects.toMatchObject({ code: 'approval_conflict' });
      expect(readPendingRequest(f.db.sqlite, plan.pendingRequestId)).toMatchObject({
        claim: 'unclaimed',
        disposition: null,
      });
      const unchanged = await executeGoalOperation('goal.read', f.scope, f.human, f.store, f.db);
      expect(unchanged.goal).toMatchObject({ activePlanVersionId: null, disposition: null });
      expect((await f.consume(plan.pendingRequestId)).goal!.activePlanVersionId).toBe(
        plan.planVersionId
      );
    } finally {
      f.db.sqlite.close();
    }
  });
  it('refuses a completion grant through Plan approval and leaves the Goal open', async () => {
    const f = await fixture();
    try {
      const plan = await f.propose();
      await f.resolve(plan.pendingRequestId);
      await f.consume(plan.pendingRequestId);
      const raised = await executeGoalOperation(
        'goal.completion.accept',
        {
          ...f.scope,
          requestId: f.requestId(),
          candidate: {
            intentRevision: 0,
            intent: 'Produce a design',
            planVersionId: plan.planVersionId,
            evidence: [],
            unresolvedWork: ['Human review remains'],
            summary: 'Review this exact candidate.',
          },
        },
        f.coordinator,
        f.store,
        f.db
      );
      const request = raised.requests.find((row) => row.operation === 'goal.completion.accept')!;
      await executeGoalOperation(
        'goal.completion.accept',
        {
          ...f.scope,
          requestId: f.requestId(),
          pendingRequestId: request.requestId,
          decision: 'granted',
        },
        f.human,
        f.store,
        f.db
      );
      await expect(f.consume(request.requestId)).rejects.toMatchObject({
        code: 'approval_conflict',
      });
      expect(readPendingRequest(f.db.sqlite, request.requestId)).toMatchObject({
        claim: 'unclaimed',
        disposition: null,
      });
      const unchanged = await executeGoalOperation('goal.read', f.scope, f.human, f.store, f.db);
      expect(unchanged.goal).toMatchObject({
        activePlanVersionId: plan.planVersionId,
        disposition: null,
      });
    } finally {
      f.db.sqlite.close();
    }
  });
  it.each([false, true])(
    'captures evidence and unresolved work, then rechecks current intent before completion (revised=%s)',
    async (revised) => {
      const f = await fixture();
      try {
        const p = await f.propose();
        await f.resolve(p.pendingRequestId);
        await f.consume(p.pendingRequestId);
        const evidence = await f.store.createItem({
          id: testEntityId('it', 'goal-completion-evidence'),
          owner: { kind: 'workspace', workspaceId: f.scope.workspaceId },
          threadId: f.scope.threadId,
          turnId: f.coordinator.coordinatorTurnId,
          type: 'assistant-message',
          text: 'The schema review is retained. Publication is still pending.',
          status: 'completed',
          createdAt: new Date().toISOString(),
          completedAt: new Date().toISOString(),
        });
        const candidate = {
          intentRevision: 0,
          intent: 'Produce a design',
          planVersionId: p.planVersionId,
          evidence: [
            { kind: 'item' as const, id: evidence.id, digest: commandInputHash(evidence) },
          ],
          unresolvedWork: ['Publication remains'],
          summary: 'Review unresolved work explicitly.',
        };
        const raised = await executeGoalOperation(
          'goal.completion.accept',
          { ...f.scope, requestId: f.requestId(), candidate },
          f.coordinator,
          f.store,
          f.db
        );
        const request = raised.requests.find((row) => row.operation === 'goal.completion.accept')!;
        expect(raised.goal!.disposition).toBeNull();
        expect(request.exactIntent.candidate).toEqual(candidate);
        await executeGoalOperation(
          'goal.completion.accept',
          {
            ...f.scope,
            requestId: f.requestId(),
            pendingRequestId: request.requestId,
            decision: 'granted',
          },
          f.human,
          f.store,
          f.db
        );
        if (revised)
          await executeGoalOperation(
            'goal.intent.revise',
            {
              ...f.scope,
              requestId: f.requestId(),
              expectedRevision: 0,
              intent: 'Produce a design and a publication plan',
            },
            f.human,
            f.store,
            f.db
          );
        const completion = executeGoalOperation(
          'goal.completion.accept',
          {
            ...f.scope,
            requestId: f.requestId(),
            pendingRequestId: request.requestId,
            decision: 'granted',
          },
          f.coordinator,
          f.store,
          f.db
        );
        if (revised) {
          await expect(completion).rejects.toMatchObject({ code: 'grant_conflict' });
          expect(
            (await executeGoalOperation('goal.read', f.scope, f.human, f.store, f.db)).goal!
              .disposition
          ).toBeNull();
          expect(readPendingRequest(f.db.sqlite, request.requestId)).toMatchObject({
            disposition: 'denied-not-executed',
            claim: 'unclaimed',
          });
        } else {
          expect((await completion).goal!).toMatchObject({
            disposition: null,
            stopping: {
              target_terminal: 'Completed',
            },
          });
          await f.store.completeTurn(f.coordinator.coordinatorTurnId, {
            status: 'completed',
            completedAt: new Date().toISOString(),
          });
          const settled = await executeGoalOperation('goal.read', f.scope, f.human, f.store, f.db);
          expect(settled.goal!.disposition).toMatchObject({
            kind: 'accepted',
            candidate,
            actorId: f.human.actor.userId,
          });
        }
      } finally {
        f.db.sqlite.close();
      }
    }
  );

  it('returns a committed Plan approval when post-commit wake loses the Turn race', async () => {
    const f = await fixture();
    try {
      const plan = await f.propose();
      const input = {
        ...f.scope,
        requestId: f.requestId(),
        pendingRequestId: plan.pendingRequestId,
        decision: 'granted' as const,
      };
      let wakeCalls = 0;
      const approved = await executeGoalOperation(
        'goal.plan.approve',
        input,
        f.human,
        f.store,
        f.db,
        {
          wake: async () => {
            wakeCalls += 1;
            throw new OperationError(
              'thread_busy',
              'Thread already has a nonterminal Turn. Wait for it to finish or interrupt it before submitting again.',
              409
            );
          },
        }
      );
      expect(wakeCalls).toBe(1);
      expect(
        approved.requests.find((request) => request.requestId === plan.pendingRequestId)
      ).toMatchObject({
        resolution: 'granted',
        claim: 'unclaimed',
        disposition: null,
      });
      const committed = await executeGoalOperation('goal.read', f.scope, f.human, f.store, f.db);
      expect(approved).toEqual(committed);
      const replay = await executeGoalOperation('goal.plan.approve', input, f.human, f.store, f.db);
      expect(replay).toEqual(approved);
    } finally {
      f.db.sqlite.close();
    }
  });

  it('wakes once for the committed grant after the busy Turn ends', async () => {
    const f = await fixture();
    try {
      const plan = await f.propose();
      const input = {
        ...f.scope,
        requestId: f.requestId(),
        pendingRequestId: plan.pendingRequestId,
        decision: 'granted' as const,
      };
      let wakeCalls = 0;
      const wake = async () => {
        wakeCalls += 1;
        if (wakeCalls === 1)
          throw new OperationError(
            'thread_busy',
            'Thread already has a nonterminal Turn. Wait for it to finish or interrupt it before submitting again.',
            409
          );
        await considerGoal(f.store, f.db, f.scope.goalId);
      };
      f.store.startPendingRequestDelivery({
        openWorkspace: (workspaceId) => openWorkspaceDb(f.root, workspaceId),
        goalTerminal: async (turn) => {
          if (turn.threadId === f.scope.threadId) await wake();
        },
      });
      await executeGoalOperation('goal.plan.approve', input, f.human, f.store, f.db, {
        wake,
      }).catch((error: unknown) => {
        if (!(error instanceof OperationError) || error.code !== 'thread_busy') throw error;
      });
      expect(wakeCalls).toBe(1);
      const turnsBeforeTerminal = new Set(
        f.store.listThreadTurns(f.scope.workspaceId, f.scope.threadId).map((turn) => turn.id)
      );
      await f.store.updateTurn(f.coordinator.coordinatorTurnId, {
        status: 'completed',
        completedAt: new Date().toISOString(),
      });
      expect(wakeCalls).toBe(2);
      const admitted = f.store
        .listThreadTurns(f.scope.workspaceId, f.scope.threadId)
        .filter((turn) => !turnsBeforeTerminal.has(turn.id));
      expect(admitted).toHaveLength(1);
      expect(admitted[0]).toMatchObject({ agentId: 'goal-coordinator' });
      expect(readPendingRequest(f.db.sqlite, plan.pendingRequestId)).toMatchObject({
        resolution: 'granted',
        claim: 'unclaimed',
        delivery: 'frozen',
        deliveryTurnId: admitted[0]!.id,
      });
    } finally {
      f.db.sqlite.close();
    }
  });
});

describe('Public Goal command publication', () => {
  it('captures a public Plan proposal for the Coordinator without attributing its caller to the responsible person', async () => {
    const root = mkdtempSync(join(tmpdir(), 'goal-public-plan-'));
    const store = createPersistentStore(root);
    const ws = await store.createWorkspace('Public proposal');
    const db = openWorkspaceDb(root, ws.id);
    applyScopedMigrations(db);
    const person = {
      actor: { kind: 'local' as const, userId: 'usr_00000000-0000-7000-8000-000000000001' },
    };
    const caller = {
      actor: { kind: 'session' as const, userId: 'usr_00000000-0000-7000-8000-000000000099' },
    };
    try {
      const created = await executeGoalOperation(
        'goal.create',
        { workspaceId: ws.id, requestId: '10000000-0000-4000-8000-000000000001', intent: 'Design' },
        person,
        store,
        db
      );
      const goal = created.goal!;
      const scope = { workspaceId: ws.id, threadId: goal.threadId, goalId: goal.goalId };
      const cards = await executeGoalOperation(
        'goal.card.create',
        {
          ...scope,
          requestId: '10000000-0000-4000-8000-000000000002',
          description: 'Review design',
          priority: 0,
        },
        person,
        store,
        db
      );
      const card = cards.cards[0]!;
      const input = {
        ...scope,
        requestId: '10000000-0000-4000-8000-000000000003',
        expectedRevision: cards.goal!.changeRevision,
        goalDomain: testGoalDomainProposal(scope.workspaceId, scope.goalId),
        commitment: {
          intentBasis: { revision: 0, intent: goal.intent },
          cards: [{ cardId: card.cardId, revision: 0, description: card.description, priority: 0 }],
          permittedAdjustments: 'Refine design',
          completionEvidence: ['Review'],
          boundaries: 'No deployment',
        },
      };
      const proposed = await executeGoalOperation('goal.plan.propose', input, caller, store, db);
      const request = readPendingRequest(db.sqlite, proposed.versions[0]!.pendingRequestId)!;
      expect(request.governedIntent?.goalDomain).toMatchObject({
        statement: {
          author: { kind: 'human', id: caller.actor.userId },
          authority: { kind: 'human', userId: caller.actor.userId },
        },
      });
      expect(request).toMatchObject({
        requesterKind: 'coordinator',
        agentId: 'goal-coordinator',
        launchId: null,
        responsibleUserId: 'usr_00000000-0000-7000-8000-000000000001',
        state: 'pending',
      });
      const turn = store.getTurnById(request.raisingTurnId);
      expect(turn).toMatchObject({
        agentId: 'goal-coordinator',
        status: 'completed',
        triggerActor: { kind: 'user', id: caller.actor.userId },
      });
      expect(turn).not.toHaveProperty('launchId');
      expect(store.getTurnLineage(turn)?.launchId).toBeNull();
      const replay = await executeGoalOperation('goal.plan.propose', input, caller, store, db);
      expect(replay.versions).toHaveLength(1);
      expect(store.listThreadTurns(ws.id, goal.threadId)).toHaveLength(1);
      expect(replay.tasks).toEqual([]);
    } finally {
      db.sqlite.close();
    }
  });
  it('publishes one replayable origin handoff and never recreates a missing receipted Goal', async () => {
    const root = mkdtempSync(join(tmpdir(), 'goal-origin-'));
    const store = createPersistentStore(root);
    const ws = await store.createWorkspace('Origin');
    const origin = await store.createThread(ws.id, 'Chat');
    const db = openWorkspaceDb(root, ws.id);
    applyScopedMigrations(db);
    const context = {
      actor: { kind: 'local' as const, userId: 'usr_00000000-0000-7000-8000-000000000001' },
    };
    const input = {
      workspaceId: ws.id,
      requestId: '10000000-0000-4000-8000-000000000004',
      intent: 'Design',
      originThreadId: origin.id,
    };
    try {
      const created = await executeGoalOperation('goal.create', input, context, store, db);
      await executeGoalOperation('goal.create', input, context, store, db);
      expect(store.listThreadTurns(ws.id, origin.id)).toHaveLength(1);
      expect(store.listThreadItems(ws.id, origin.id)).toHaveLength(1);
      const threads = store.listThreads(ws.id).length;
      db.sqlite.prepare('DELETE FROM goals WHERE goal_id=?').run(created.goal!.goalId);
      const absent = await executeGoalOperation('goal.create', input, context, store, db);
      expect(absent.goal).toBeNull();
      expect(store.listThreads(ws.id)).toHaveLength(threads);
      expect(store.listThreadItems(ws.id, origin.id)).toHaveLength(1);
    } finally {
      db.sqlite.close();
    }
  });
});

describe('Coordinator intent authority', () => {
  it('refuses goal.intent.revise for the Coordinator and keeps the person as the recorded actor', async () => {
    expect(GOAL_OPERATION_DEFINITIONS['goal.intent.revise'].credentials).not.toContain(
      'coordinator'
    );
    const root = mkdtempSync(join(tmpdir(), 'goal-coordinator-intent-'));
    const store = createPersistentStore(root);
    const workspace = await store.createWorkspace('Coordinator intent');
    const db = openWorkspaceDb(root, workspace.id);
    applyScopedMigrations(db);
    const person = {
      actor: { kind: 'local' as const, userId: 'usr_00000000-0000-7000-8000-000000000001' },
    };
    const created = await executeGoalOperation(
      'goal.create',
      {
        workspaceId: workspace.id,
        requestId: '11111111-1111-4111-8111-111111111111',
        intent: 'Keep this intent',
      },
      person,
      store,
      db
    );
    const goal = created.goal!;
    const turn = await store.createTurn(
      workspace.id,
      goal.threadId,
      'Coordinate',
      { kind: 'user', id: person.actor.userId },
      undefined,
      { executorKind: 'coordinator', agentId: 'goal-coordinator' }
    );
    const before = structuredClone(goal.intentHistory);
    await expect(
      executeGoalOperation(
        'goal.intent.revise',
        {
          workspaceId: workspace.id,
          threadId: goal.threadId,
          goalId: goal.goalId,
          requestId: '22222222-2222-4222-8222-222222222222',
          expectedRevision: 0,
          intent: 'Coordinator must not replace this',
        },
        { ...person, coordinatorTurnId: turn.id },
        store,
        db
      )
    ).rejects.toMatchObject({ code: 'coordinator_authority_denied', status: 403 });
    const current = await executeGoalOperation(
      'goal.read',
      { workspaceId: workspace.id, threadId: goal.threadId, goalId: goal.goalId },
      person,
      store,
      db
    );
    expect(current.goal?.intent).toBe('Keep this intent');
    expect(current.goal?.intentHistory).toEqual(before);
    const revised = await executeGoalOperation(
      'goal.intent.revise',
      {
        workspaceId: workspace.id,
        threadId: goal.threadId,
        goalId: goal.goalId,
        requestId: '33333333-3333-4333-8333-333333333333',
        expectedRevision: 0,
        intent: 'The person revised this',
      },
      person,
      store,
      db
    );
    expect(revised.goal?.intentHistory.at(-1)).toMatchObject({
      actorId: person.actor.userId,
      intent: 'The person revised this',
    });
    db.sqlite.close();
  });

  it('returns coordinator_authority_denied when the Coordinator invokes goal.intent.revise', async () => {
    const root = mkdtempSync(join(tmpdir(), 'goal-coordinator-admission-'));
    const store = createPersistentStore(root);
    const workspace = await store.createWorkspace('Coordinator admission');
    const db = openWorkspaceDb(root, workspace.id);
    applyScopedMigrations(db);
    const person = {
      actor: { kind: 'local' as const, userId: 'usr_00000000-0000-7000-8000-000000000001' },
    };
    const created = await executeGoalOperation(
      'goal.create',
      {
        workspaceId: workspace.id,
        requestId: '44444444-4444-4444-8444-444444444444',
        intent: 'Keep this intent',
      },
      person,
      store,
      db
    );
    const goal = created.goal!;
    const coreDb = openCoreDb(root);
    onTestFinished(() => coreDb.sqlite.close());
    recordWorkspaceOwnerMembership({
      coreDb,
      workspaceId: workspace.id,
      ownerUserId: person.actor.userId,
    });
    const requestId = '55555555-5555-4555-8555-555555555555';
    const invoke = createOperationInvocation({
      coreDb,
      store,
      inflightCommands: new WeakMap(),
      repositoryWorkspaceDb: (workspaceId) => {
        const opened = openWorkspaceDb(root, workspaceId);
        applyScopedMigrations(opened);
        return opened;
      },
    });
    const coordinator = {
      kind: 'coordinator' as const,
      actor: person.actor,
      workspaceId: workspace.id,
      threadId: goal.threadId,
      goalId: goal.goalId,
      turnId: 'tu_00000000-0000-7000-8000-0000000000aa',
      requestId,
    };
    await expect(
      invoke(
        'goal.intent.revise',
        {
          workspaceId: workspace.id,
          threadId: goal.threadId,
          goalId: goal.goalId,
          requestId,
          expectedRevision: 0,
          intent: 'Coordinator must not replace this',
        },
        coordinator
      )
    ).rejects.toMatchObject({ code: 'coordinator_authority_denied', status: 403 });
    await expect(
      admitOperation(
        OPERATION_DEFINITIONS['goal.intent.revise'],
        {
          workspaceId: workspace.id,
          threadId: goal.threadId,
          goalId: goal.goalId,
          requestId: '77777777-7777-4777-8777-777777777777',
          expectedRevision: 0,
          intent: 'Coordinator must not replace this',
        },
        {
          kind: 'coordinator',
          actor: person.actor,
          workspaceId: workspace.id,
          threadId: goal.threadId,
          goalId: goal.goalId,
          turnId: 'tu_00000000-0000-7000-8000-0000000000aa',
          requestId: '77777777-7777-4777-8777-777777777777',
        },
        { coreDb, store }
      )
    ).rejects.toMatchObject({
      code: 'coordinator_authority_denied',
      message: 'Only a person may revise Goal intent.',
      status: 403,
    });
    const unchanged = await executeGoalOperation(
      'goal.read',
      { workspaceId: workspace.id, threadId: goal.threadId, goalId: goal.goalId },
      person,
      store,
      db
    );
    expect(unchanged.goal?.intent).toBe('Keep this intent');
    db.sqlite.close();
  });

  it('keeps public HTTP and the person mode-entry revision, and omits the Coordinator tool', async () => {
    const root = mkdtempSync(join(tmpdir(), 'goal-person-revise-'));
    const store = createPersistentStore(root);
    const workspace = await store.createWorkspace('Person revision');
    const db = openWorkspaceDb(root, workspace.id);
    applyScopedMigrations(db);
    const person = {
      actor: { kind: 'local' as const, userId: 'usr_00000000-0000-7000-8000-000000000001' },
    };
    const created = await executeGoalOperation(
      'goal.create',
      {
        workspaceId: workspace.id,
        requestId: '99999999-9999-4999-8999-999999999999',
        intent: 'Keep this intent',
      },
      person,
      store,
      db
    );
    const goal = created.goal!;
    const tools = createGoalTools({
      store,
      db,
      actor: person.actor,
      goalId: goal.goalId,
      turnId: 'tu_00000000-0000-7000-8000-0000000000bb',
      services: {},
      invoke: (async () => {
        throw new Error('Coordinator tools must not revise intent.');
      }) as never,
    });
    expect(tools.map((tool) => tool.name)).not.toContain('goal.intent.revise');
    const coreDb = openCoreDb(root);
    onTestFinished(() => coreDb.sqlite.close());
    const snapshot = createInMemoryRuntimeConfigSnapshot({
      dataRoot: null,
      gatewayConfig: createTestGatewayConfig(),
    });
    const submitted = await createConversationService({
      coreDb,
      inflightCommands: new WeakMap(),
      llmGatewayDispatcher: {
        createChatCompletion: async () => {
          throw new Error('Addressed Goal revision must not call a model.');
        },
        createResponses: async () => {
          throw new Error('Addressed Goal revision must not call a model.');
        },
      },
      repositoryWorkspaceDb: (workspaceId) => {
        const opened = openWorkspaceDb(root, workspaceId);
        applyScopedMigrations(opened);
        return opened;
      },
      resolveGatewayProvider: () => {
        throw new Error('Addressed Goal revision must not resolve a provider.');
      },
      runtimeConfig: () => snapshot,
      runtimeConfigManager: createRuntimeConfigManager({
        dataRoot: null,
        initialSnapshot: snapshot,
      }),
      startModeWorkerTurn: async () => {
        throw new Error('Addressed Goal revision must not start a Worker.');
      },
      workerCoordinatorCandidates: () => [],
    }).submit(
      store,
      {
        workspaceId: workspace.id,
        threadId: goal.threadId,
        requestId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        input: 'The person revised this',
        targetRef: `goal-coordinator:${goal.goalId}`,
        artifactRefs: [],
      },
      person.actor
    );
    expect(submitted.status).toBe(202);
    const retained = readGoalView(store, db, goal.goalId).goal;
    expect(retained).toMatchObject({
      intentRevision: 1,
      intent: 'The person revised this',
      responsibleUserId: person.actor.userId,
    });
    expect(retained?.intentHistory.at(-1)).toMatchObject({
      revision: 1,
      actorId: person.actor.userId,
      intent: 'The person revised this',
    });
    db.sqlite.close();
  });

  it('S4P W8 — advances one Goal through its original serialized owner, preserves exact Goal identity and replay outcome, and leaves a sibling Goal unchanged', async () => {
    const root = mkdtempSync(join(tmpdir(), 'openkit-s4p-w8-goal-owner-'));
    const store = createPersistentStore(root);
    const workspace = await store.createWorkspace('S4P W8 Goal isolation');
    const db = openWorkspaceDb(root, workspace.id);
    applyScopedMigrations(db);
    try {
      const person = {
        actor: { kind: 'local' as const, userId: 'usr_00000000-0000-7000-8000-000000000001' },
      };
      const createAInput = {
        workspaceId: workspace.id,
        requestId: '11111111-1111-4111-8111-111111111801',
        intent: 'Goal A initial intent',
      };
      const createdA = await executeGoalOperation('goal.create', createAInput, person, store, db);
      const createdB = await executeGoalOperation(
        'goal.create',
        {
          workspaceId: workspace.id,
          requestId: '11111111-1111-4111-8111-111111111802',
          intent: 'Goal B untouched sibling intent',
        },
        person,
        store,
        db
      );
      const goalA = createdA.goal!;
      const goalB = createdB.goal!;
      expect(goalA.goalId).not.toBe(goalB.goalId);

      // Exact replay of goal.create for A returns the exact original Goal without creating a duplicate.
      const replayedA = await executeGoalOperation('goal.create', createAInput, person, store, db);
      expect(replayedA.goal?.goalId).toBe(goalA.goalId);
      const siblingBefore = readGoalView(store, db, goalB.goalId);

      // Advance Goal A via its original owner (revise intent + card create); replay is idempotent.
      const reviseInput = {
        workspaceId: workspace.id,
        threadId: goalA.threadId,
        goalId: goalA.goalId,
        requestId: '11111111-1111-4111-8111-111111111803',
        expectedRevision: 0,
        intent: 'Goal A revised intent',
      };
      const revised = await executeGoalOperation(
        'goal.intent.revise',
        reviseInput,
        person,
        store,
        db
      );
      expect(revised.goal).toMatchObject({
        goalId: goalA.goalId,
        intentRevision: 1,
        intent: 'Goal A revised intent',
      });
      const revisedReplay = await executeGoalOperation(
        'goal.intent.revise',
        reviseInput,
        person,
        store,
        db
      );
      expect(revisedReplay.goal).toEqual(revised.goal);

      // Stale expectedRevision refuses without mutating Goal A or Goal B.
      await expect(
        executeGoalOperation(
          'goal.intent.revise',
          {
            ...reviseInput,
            requestId: '11111111-1111-4111-8111-111111111804',
            expectedRevision: 0,
            intent: 'Stale revision overwrite',
          },
          person,
          store,
          db
        )
      ).rejects.toThrow();

      expect(readGoalView(store, db, goalA.goalId).goal).toMatchObject({
        goalId: goalA.goalId,
        intentRevision: 1,
        intent: 'Goal A revised intent',
      });
      expect(readGoalView(store, db, goalB.goalId)).toEqual(siblingBefore);
    } finally {
      db.sqlite.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
