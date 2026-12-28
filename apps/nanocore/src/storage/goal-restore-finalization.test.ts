import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { type ActorRef, allocateEntityId } from '@openkit/protocol';
import { GoalDispositionSchema, GoalRecordSchema } from '@openkit/protocol/retained';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { appendAuditEvent, prepareAuditEvent } from '../audit-events.js';
import { goalOperations } from '../goals/goal-commands.js';
import { StoredGoalCardV1Schema, StoredGoalV1Schema } from '../goals/goal-retained-v1.js';
import { settleGoal, stopGoal } from '../goals/goal-stop.js';
import { readProjectedGoal } from '../goals/index.js';
import { settleRestoredWork } from '../workspace/workspace-drain.js';
import { bindStorageTxOwner } from './control-store.js';
import { getCoreStorageClient, shutdownAllCoreStorageClients } from './core-write-entry.js';
import type { StorageWriteTx } from './core-write-operation-table.js';
import { workspaceGenerationPath } from './fs-layout.js';
import { agentScopeKey, readGoal } from './lifecycle-bindings-agents.js';
import { withStagedDatabaseWrite } from './migrate.js';
import { EMPTY_CLOSED_THREADS } from './storage-caller.js';
import { createStorageFixture, type StorageFixture } from './test-support/storage-fixture.js';
import { workspaceTarget } from './workspace-target.js';

// A-STO-32, A-POL-77, A-EVO-17: Goal restore actor strictness, Goal-boundary early/late G6_,
// narrow public projection, and preserved restore-boundary cleanup_unresolved refusal.

const ownerId = 'usr_00000000-0000-7000-8000-000000000001';
const adminId = 'usr_00000000-0000-7000-8000-000000000002';
const AT = '2026-12-28T00:00:00.000Z';
const RESTORE_SYSTEM_ACTOR: ActorRef = {
  kind: 'system',
  id: 'openkit-restore',
  responsibleUserId: null,
};
const ADMIN_ACTOR: ActorRef = { kind: 'user', id: adminId };

let fixture: StorageFixture;
beforeEach(() => {
  fixture = createStorageFixture([ownerId, adminId]);
});
afterEach(() => fixture.close());

function wsDbPath() {
  return workspaceGenerationPath(
    join(fixture.dataRoot, 'workspaces', fixture.workspaceId),
    fixture.workspaceId,
    1
  );
}

async function runStagedWorkspaceWrite(fn: (tx: StorageWriteTx) => void): Promise<void> {
  if (fixture.workspace.open) fixture.workspace.close();
  if (fixture.core.open) fixture.core.close();
  await shutdownAllCoreStorageClients();
  withStagedDatabaseWrite(wsDbPath(), 'workspace', fn);
  // Restore WAL mode so subsequent storage-worker reads via readProjectedGoal succeed cleanly.
  const reopened = new Database(wsDbPath());
  reopened.pragma('journal_mode = WAL');
  reopened.close();
}

function baseStoredGoal(workspaceId: string) {
  return {
    goalId: 'g_11111111-1111-7111-8111-111111111111',
    workspaceId,
    threadId: 'th_11111111-1111-7111-8111-111111111111',
    responsibleUserId: ownerId,
    goalMode: 'convergent' as const,
    intent: 'Ship restored chart',
    intentRevision: 1,
    responsibleActorContext: { userId: ownerId, kind: 'session' as const },
    intentHistory: [
      {
        revision: 1,
        intent: 'Ship restored chart',
        actorId: ownerId,
        at: AT,
        commandRequestId: '11111111-1111-7111-8111-111111111111',
        delegation: null,
      },
    ],
    delegationRevision: null,
    settings: {
      maxConcurrentTasks: null,
      approvalPolicy: { boardChanges: 'structural-only' as const },
      reviewCadenceSeconds: null,
    },
    returnAllowanceChanges: [
      { changeRevision: 1, actorId: ownerId, cardId: null, maxReturnsBeforeStop: null },
    ],
    paused: null,
    completionEvidence: ['Signed chart'],
    lastCadenceTickAt: null,
    stopping: null,
    disposition: null,
    changeRevision: 1,
    consideredRevision: 1,
    createdAt: AT,
    updatedAt: AT,
  };
}

function sampleCandidate() {
  return {
    intentRevision: 1,
    intent: 'Ship restored chart',
    evidence: [],
    acceptedCards: [],
    unresolvedWork: [],
    summary: 'Completed before restore.',
  };
}

it('enforces closed human/system actor rules on StoredGoalV1Schema and public GoalDispositionSchema / GoalStoppingSchema', () => {
  const base = baseStoredGoal(fixture.workspaceId);

  // 1. Accepted human branches + system restore branch + inert passthrough extensions on stored rows.
  expect(
    StoredGoalV1Schema.safeParse({
      ...base,
      stopping: {
        reason: 'restored_from_snapshot',
        actor: RESTORE_SYSTEM_ACTOR,
        at: AT,
        target_terminal: 'Failed',
        xInertNote: 'keep-me',
      },
    }).success
  ).toBe(true);
  const parsedFailedSystem = StoredGoalV1Schema.parse({
    ...base,
    disposition: {
      kind: 'failed',
      reason: 'restored_from_snapshot',
      actor: RESTORE_SYSTEM_ACTOR,
      at: AT,
      unresolvedIds: ['sb_internal_1'],
      xInertTag: 'retained',
    },
  });
  expect((parsedFailedSystem.disposition as Record<string, unknown>).xInertTag).toBe('retained');
  expect(
    StoredGoalV1Schema.safeParse({
      ...base,
      disposition: {
        kind: 'failed',
        reason: 'restored_from_snapshot',
        actorId: adminId,
        at: AT,
        unresolvedIds: ['sb_internal_2'],
      },
    }).success
  ).toBe(true);
  expect(
    GoalDispositionSchema.safeParse({
      kind: 'failed',
      reason: 'restored_from_snapshot',
      actor: RESTORE_SYSTEM_ACTOR,
      at: AT,
    }).success
  ).toBe(true);
  expect(
    GoalRecordSchema.shape.stopping.safeParse({
      reason: 'restored_from_snapshot',
      actor: RESTORE_SYSTEM_ACTOR,
      at: AT,
      target_terminal: 'Failed',
    }).success
  ).toBe(true);

  // 2. Public schemas reject internal unresolvedIds and stopping.completion.
  expect(
    GoalDispositionSchema.safeParse({
      kind: 'failed',
      reason: 'restored_from_snapshot',
      actor: RESTORE_SYSTEM_ACTOR,
      at: AT,
      unresolvedIds: ['sb_internal_1'],
    }).success
  ).toBe(false);
  expect(
    GoalRecordSchema.shape.stopping.safeParse({
      reason: 'Accepted',
      actorId: ownerId,
      at: AT,
      target_terminal: 'Completed',
      completion: {
        candidate: sampleCandidate(),
        pendingRequestId: 'pr_11111111-1111-7111-8111-111111111111',
      },
    }).success
  ).toBe(false);

  // 3. Reject mixed actorId + actor, neither actorId nor actor, and unsupported combinations.
  const invalidStoredCases = [
    // Both actorId and actor on stopping
    {
      ...base,
      stopping: {
        reason: 'restored_from_snapshot',
        actorId: ownerId,
        actor: RESTORE_SYSTEM_ACTOR,
        at: AT,
        target_terminal: 'Failed',
      },
    },
    // Neither actorId nor actor on stopping
    {
      ...base,
      stopping: { reason: 'restored_from_snapshot', at: AT, target_terminal: 'Failed' },
    },
    // System actor on non-restore reason or non-Failed target or with completion
    {
      ...base,
      stopping: {
        reason: 'Workspace archived.',
        actor: RESTORE_SYSTEM_ACTOR,
        at: AT,
        target_terminal: 'Failed',
      },
    },
    {
      ...base,
      stopping: {
        reason: 'restored_from_snapshot',
        actor: RESTORE_SYSTEM_ACTOR,
        at: AT,
        target_terminal: 'Cancelled',
      },
    },
    {
      ...base,
      stopping: {
        reason: 'restored_from_snapshot',
        actor: RESTORE_SYSTEM_ACTOR,
        at: AT,
        target_terminal: 'Failed',
        completion: {
          candidate: sampleCandidate(),
          pendingRequestId: 'pr_11111111-1111-7111-8111-111111111111',
        },
      },
    },
    // Both actorId and actor on failed disposition
    {
      ...base,
      disposition: {
        kind: 'failed',
        reason: 'restored_from_snapshot',
        actorId: adminId,
        actor: RESTORE_SYSTEM_ACTOR,
        at: AT,
      },
    },
    // Neither actorId nor actor on failed disposition
    {
      ...base,
      disposition: { kind: 'failed', reason: 'restored_from_snapshot', at: AT },
    },
    // System actor on accepted or cancelled disposition
    {
      ...base,
      disposition: {
        kind: 'cancelled',
        reason: 'restored_from_snapshot',
        actor: RESTORE_SYSTEM_ACTOR,
        at: AT,
      },
    },
    {
      ...base,
      disposition: {
        kind: 'accepted',
        candidate: sampleCandidate(),
        pendingRequestId: 'pr_11111111-1111-7111-8111-111111111111',
        actor: RESTORE_SYSTEM_ACTOR,
        at: AT,
      },
    },
    // Arbitrary system id, non-null responsibleUserId, or agent/automation kind
    {
      ...base,
      disposition: {
        kind: 'failed',
        reason: 'restored_from_snapshot',
        actor: { kind: 'system', id: 'archive', responsibleUserId: null },
        at: AT,
      },
    },
    {
      ...base,
      disposition: {
        kind: 'failed',
        reason: 'restored_from_snapshot',
        actor: { kind: 'system', id: 'openkit-restore', responsibleUserId: ownerId },
        at: AT,
      },
    },
    {
      ...base,
      disposition: {
        kind: 'failed',
        reason: 'restored_from_snapshot',
        actor: { kind: 'agent', id: 'openkit-restore', responsibleUserId: null },
        at: AT,
      },
    },
    // System actor on paused / intentHistory / returnAllowanceChanges
    {
      ...base,
      paused: { reason: 'Paused', actorId: ownerId, actor: RESTORE_SYSTEM_ACTOR, at: AT },
    },
    {
      ...base,
      intentHistory: [{ ...base.intentHistory[0]!, actor: RESTORE_SYSTEM_ACTOR }],
    },
    {
      ...base,
      returnAllowanceChanges: [{ ...base.returnAllowanceChanges[0]!, actor: RESTORE_SYSTEM_ACTOR }],
    },
  ];
  for (const candidate of invalidStoredCases) {
    expect(StoredGoalV1Schema.safeParse(candidate).success).toBe(false);
  }

  // Card stopping also rejects system actor.
  expect(
    StoredGoalCardV1Schema.safeParse({
      cardId: 'gc_1',
      goalId: base.goalId,
      description: 'Draft section',
      boardOrder: 0,
      revision: 0,
      requirementRevision: 0,
      acceptanceCriteria: [],
      line: null,
      wave: null,
      labels: [],
      archived: null,
      disposition: 'selected',
      dispositionReason: null,
      parentCardId: null,
      dependsOn: [],
      replacedBy: [],
      claimedScopes: [],
      startAt: null,
      dueAt: null,
      dueAtRequired: false,
      upstreamInputs: [],
      inputRevisions: [],
      designatedKnowledgePages: [],
      stopping: { reason: 'Cut', at: AT, actorId: ownerId, actor: RESTORE_SYSTEM_ACTOR },
      createdAt: AT,
      updatedAt: AT,
    }).success
  ).toBe(false);
});

async function setupHumanStoppingGoalWithUnresolvedChild(options: {
  readonly taskState: 'Failed' | 'Stopping';
  readonly targetTerminal: 'Completed' | 'Cancelled';
  readonly unresolvedId: string;
}) {
  const { dataRoot, workspaceId } = fixture;
  const client = getCoreStorageClient(dataRoot);
  const target = await workspaceTarget(dataRoot, workspaceId, { access: 'write' });
  const caller = {
    kind: 'user' as const,
    userId: ownerId,
    isDeploymentAdministrator: false,
    closed: EMPTY_CLOSED_THREADS,
  };
  const actor = { kind: 'session' as const, userId: ownerId };
  const created = await client.write(target, goalOperations.ops['goal.create'], {
    workspaceId,
    caller,
    actor,
    operation: 'goal.create',
    requestId: randomUUID(),
    intent: 'Goal with unresolved child cleanup',
  });
  const { goalId, threadId } = created.value.goal!;
  const withCard = await client.write(target, goalOperations.ops['goal.card.create'], {
    workspaceId,
    threadId,
    goalId,
    caller,
    actor,
    operation: 'goal.card.create',
    requestId: randomUUID(),
    description: 'Card with unresolved sandbox',
    disposition: 'selected',
  });
  const cardId = withCard.value.cards[0]!.cardId;
  const taskThreadId = allocateEntityId('th');
  const gateRequestId = `pr_${randomUUID()}`;
  const attemptTurnId = allocateEntityId('tu');
  const scopeKey = agentScopeKey(workspaceId, 1, 'task', taskThreadId);

  // Seed human stopping state + Coordinator Stopped + prior human Gate & command Audit + child Task row
  // via the direct test-arrangement SQLite handle (fixture.workspace).
  const db = fixture.workspace;
  const rawGoalRow = db.prepare('SELECT payload_json FROM goals WHERE goal_id = ?').get(goalId) as {
    payload_json: string;
  };
  const goalPayload = JSON.parse(rawGoalRow.payload_json) as Record<string, unknown> & {
    changeRevision: number;
  };
  const goalThreadRow = db
    .prepare('SELECT agent_scopes_json FROM control_threads WHERE id = ?')
    .get(threadId) as { agent_scopes_json: string };
  const scopes = JSON.parse(goalThreadRow.agent_scopes_json) as Record<
    string,
    Record<string, unknown>
  >;
  for (const key of Object.keys(scopes)) {
    scopes[key] = { ...scopes[key]!, state: 'Stopped', active_turn_id: null };
  }
  db.prepare('UPDATE control_threads SET agent_scopes_json = ? WHERE id = ?').run(
    JSON.stringify(scopes),
    threadId
  );

  // Seed prior human decision: acceptance Gate (deciding_actor_id = ownerId) and human cancel Audit event.
  db.prepare(
    `INSERT INTO pending_requests (
       request_id, workspace_id, thread_id, raising_turn_id, request_item_id, kind, requester_kind,
       responsible_user_id, state, resolution, deciding_actor_id, claim, disposition,
       delivery, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, 'approval', 'person', ?, 'resolved', 'granted', ?, 'finished', 'approved-executed', 'delivered', ?, ?)`
  ).run(
    gateRequestId,
    workspaceId,
    threadId,
    `tu_${randomUUID()}`,
    `it_${randomUUID()}`,
    ownerId,
    ownerId,
    AT,
    AT
  );
  // Put Goal in human Stopping state (with internal stopping.completion when Completed).
  const nextGoal = {
    ...goalPayload,
    stopping: {
      actorId: ownerId,
      reason:
        options.targetTerminal === 'Completed'
          ? 'The result was accepted.'
          : 'Human cancelled Goal.',
      at: AT,
      target_terminal: options.targetTerminal,
      ...(options.targetTerminal === 'Completed'
        ? {
            completion: {
              candidate: sampleCandidate(),
              pendingRequestId: gateRequestId,
            },
          }
        : {}),
    },
    changeRevision: goalPayload.changeRevision + 1,
    updatedAt: AT,
  };
  db.prepare('UPDATE goals SET payload_json = ? WHERE goal_id = ?').run(
    JSON.stringify(nextGoal),
    goalId
  );

  // Insert child Task Thread (cloned from Goal Thread record_json) with Stopped agent and cleanup_unresolved: true.
  const goalRecordRow = db
    .prepare('SELECT record_json FROM control_threads WHERE id = ?')
    .get(threadId) as { record_json: string };
  const taskRecordJson = JSON.stringify({
    ...(JSON.parse(goalRecordRow.record_json) as Record<string, unknown>),
    id: taskThreadId,
    name: 'Unresolved child task',
    parentThreadId: threadId,
    createdAt: AT,
    updatedAt: AT,
  });
  const taskAgentScopes = {
    [scopeKey]: {
      workspaceId,
      threadId: taskThreadId,
      scopeKey,
      dbGeneration: 1,
      scope_kind: 'task',
      scope_ref: taskThreadId,
      original_key: `agent:${taskThreadId}`,
      state: 'Stopped',
      active_turn_id: null,
      revision: 1,
    },
  };
  const taskInstances = {
    [taskThreadId]: {
      taskId: taskThreadId,
      workspaceId,
      threadId: taskThreadId,
      dbGeneration: 1,
      agentScopeKey: scopeKey,
      originalKey: `task-create:${taskThreadId}`,
      state: options.taskState,
      target_terminal: 'Failed',
      terminalReason: 'restored_from_snapshot',
      cleanup_unresolved: true,
      unresolvedIds: [options.unresolvedId],
      terminalReceiptKey: options.taskState === 'Failed' ? `task-end:${taskThreadId}` : null,
      parent: { kind: 'goal', goalId, cardId },
      revision: 1,
    },
  };
  db.prepare(
    `INSERT INTO control_threads (
       id, workspace_id, status, schema_version, revision, record_json, agent_scopes_json, task_instances_json
     ) VALUES (?, ?, 'active', 1, 1, ?, ?, ?)`
  ).run(
    taskThreadId,
    workspaceId,
    taskRecordJson,
    JSON.stringify(taskAgentScopes),
    JSON.stringify(taskInstances)
  );
  db.prepare(
    `INSERT INTO goal_card_tasks (thread_id, goal_id, card_id, payload_json, schema_version)
     VALUES (?, ?, ?, ?, 1)`
  ).run(
    taskThreadId,
    goalId,
    cardId,
    JSON.stringify({
      goalId,
      cardId,
      threadId: taskThreadId,
      taskSequence: 1,
      cardRevision: 0,
      intentRevision: 1,
      role: 'worker',
      deliveryItemId: null,
      requirementRevision: 0,
      cadenceTickAt: null,
      attempts: [
        {
          turnId: attemptTurnId,
          continuesTurnId: null,
          dependencies: [],
          taskSequence: 1,
          cardRevision: 0,
          intentRevision: 1,
          role: 'worker',
          deliveryItemId: null,
          requirementRevision: 0,
          cadenceTickAt: null,
        },
      ],
    })
  );

  await runStagedWorkspaceWrite((tx) => {
    appendAuditEvent(
      tx,
      prepareAuditEvent({
        workspaceId,
        threadId,
        requestId: randomUUID(),
        actor: { kind: 'user', id: ownerId },
        category: 'command',
        action: 'goal.cancel',
        resource: `goal:${goalId}`,
        outcome: 'succeeded',
        summary: 'Human owner requested stop.',
        now: new Date(AT),
      })
    );
  });

  return { goalId, threadId, gateRequestId, taskThreadId, caller };
}

it('Goal-boundary early G6_ path (stopGoal) attributes forced failure to drain actor, keeps unresolvedIds & stopping.completion out of public reads, and preserves prior human Gate and Audit', async () => {
  const { dataRoot, workspaceId } = fixture;
  const setup = await setupHumanStoppingGoalWithUnresolvedChild({
    taskState: 'Failed',
    targetTerminal: 'Completed',
    unresolvedId: 'sb_stuck_early_1',
  });

  // Public goal.read BEFORE finalization already omits internal stopping.completion!
  const beforeView = await readProjectedGoal(
    dataRoot,
    { workspaceId, threadId: setup.threadId, goalId: setup.goalId },
    { caller: setup.caller, outputThreadId: null, toModel: false }
  );
  expect(beforeView.goal?.stopping).toMatchObject({
    actorId: ownerId,
    target_terminal: 'Completed',
  });
  expect(beforeView.goal?.stopping).not.toHaveProperty('completion');

  // Execute early G6_ path directly via stopGoal with openkit-restore system actor.
  await runStagedWorkspaceWrite((tx) => {
    bindStorageTxOwner(tx, {
      ownerModule: 'History',
      scope: 'workspace',
      allowedObjects: ['Goal', 'Task', 'Agent', 'Gate', 'Turn', 'Item'],
    });
    const row = readGoal(tx, { workspaceId, goalId: setup.goalId })!;
    stopGoal(
      {
        tx,
        owner: { kind: 'workspace', workspaceId },
        contentRoot: null,
        now: AT,
        requestId: null,
      },
      row,
      {
        actor: RESTORE_SYSTEM_ACTOR,
        reason: 'restored_from_snapshot',
        target: 'Failed',
        originalKey: `workspace-restored:${setup.goalId}`,
      }
    );
    // Stored Goal carries closed system actor + internal unresolvedIds; prior human Gate & Audit intact.
    const stored = readGoal(tx, { workspaceId, goalId: setup.goalId })!.goal;
    expect(stored.stopping).toBeNull();
    expect(stored.disposition).toMatchObject({
      kind: 'failed',
      reason: 'restored_from_snapshot',
      actor: RESTORE_SYSTEM_ACTOR,
      unresolvedIds: ['sb_stuck_early_1'],
    });
    expect(stored.disposition).not.toHaveProperty('actorId');
    const gate = tx.get<{ deciding_actor_id: string }>(
      'SELECT deciding_actor_id FROM pending_requests WHERE request_id = ?',
      setup.gateRequestId
    );
    expect(gate?.deciding_actor_id).toBe(ownerId);
    const cancelAudit = tx.get<{ actor_id: string }>(
      `SELECT json_extract(actor_json, '$.id') AS actor_id FROM audit_events WHERE action = 'goal.cancel' AND resource = ?`,
      `goal:${setup.goalId}`
    );
    expect(cancelAudit?.actor_id).toBe(ownerId);
  });

  // Public goal.read omits internal unresolvedIds and never discloses sb_stuck_early_1.
  const afterView = await readProjectedGoal(
    dataRoot,
    { workspaceId, threadId: setup.threadId, goalId: setup.goalId },
    { caller: setup.caller, outputThreadId: null, toModel: false }
  );
  expect(afterView.goal?.disposition).toMatchObject({
    kind: 'failed',
    reason: 'restored_from_snapshot',
    actor: RESTORE_SYSTEM_ACTOR,
  });
  expect(afterView.goal?.disposition).not.toHaveProperty('unresolvedIds');
  expect(JSON.stringify(afterView)).not.toContain('sb_stuck_early_1');

  // Restore-boundary refusal: settleRestoredWork MUST STILL refuse a Workspace with a terminal cleanup_unresolved child Task!
  await expect(
    runStagedWorkspaceWrite((tx) =>
      settleRestoredWork(
        {
          tx,
          owner: { kind: 'workspace', workspaceId },
          contentRoot: null,
          now: AT,
          requestId: null,
        },
        workspaceId,
        RESTORE_SYSTEM_ACTOR
      )
    )
  ).rejects.toThrow();
});

it('Goal-boundary late G6_ path (settleGoal) attributes forced failure to drain actor (human admin or system), keeps unresolvedIds internal, and preserves prior human decisions', async () => {
  const { dataRoot, workspaceId } = fixture;
  const setup = await setupHumanStoppingGoalWithUnresolvedChild({
    taskState: 'Stopping',
    targetTerminal: 'Cancelled',
    unresolvedId: 'sb_stuck_late_2',
  });

  // Execute late G6_ path via settleGoal with authenticated human admin actor.
  await runStagedWorkspaceWrite((tx) => {
    bindStorageTxOwner(tx, {
      ownerModule: 'History',
      scope: 'workspace',
      allowedObjects: ['Goal', 'Task', 'Agent', 'Gate', 'Turn', 'Item'],
    });
    const row = readGoal(tx, { workspaceId, goalId: setup.goalId })!;
    settleGoal(
      {
        tx,
        owner: { kind: 'workspace', workspaceId },
        contentRoot: null,
        now: AT,
        requestId: null,
      },
      row,
      ADMIN_ACTOR
    );
    const stored = readGoal(tx, { workspaceId, goalId: setup.goalId })!.goal;
    expect(stored.stopping).toBeNull();
    expect(stored.disposition).toMatchObject({
      kind: 'failed',
      reason: 'restored_from_snapshot',
      actorId: adminId,
      unresolvedIds: ['sb_stuck_late_2'],
    });
    expect(stored.disposition).not.toHaveProperty('actor');
    const cancelAudit = tx.get<{ actor_id: string }>(
      `SELECT json_extract(actor_json, '$.id') AS actor_id FROM audit_events WHERE action = 'goal.cancel' AND resource = ?`,
      `goal:${setup.goalId}`
    );
    expect(cancelAudit?.actor_id).toBe(ownerId);
  });

  const afterView = await readProjectedGoal(
    dataRoot,
    { workspaceId, threadId: setup.threadId, goalId: setup.goalId },
    { caller: setup.caller, outputThreadId: null, toModel: false }
  );
  expect(afterView.goal?.disposition).toMatchObject({
    kind: 'failed',
    reason: 'restored_from_snapshot',
    actorId: adminId,
  });
  expect(afterView.goal?.disposition).not.toHaveProperty('unresolvedIds');
  expect(JSON.stringify(afterView)).not.toContain('sb_stuck_late_2');
});

it('settleRestoredWork preserves an earlier clean human Stopping decision (target Cancelled) without overwriting actorId with openkit-restore', async () => {
  const { dataRoot, workspaceId } = fixture;
  const client = getCoreStorageClient(dataRoot);
  const target = await workspaceTarget(dataRoot, workspaceId, { access: 'write' });
  const caller = {
    kind: 'user' as const,
    userId: ownerId,
    isDeploymentAdministrator: false,
    closed: EMPTY_CLOSED_THREADS,
  };
  const created = await client.write(target, goalOperations.ops['goal.create'], {
    workspaceId,
    caller,
    actor: { kind: 'session', userId: ownerId },
    operation: 'goal.create',
    requestId: randomUUID(),
    intent: 'Clean human-stopping Goal',
  });
  const { goalId, threadId } = created.value.goal!;

  const db = fixture.workspace;
  const rawGoal = db.prepare('SELECT payload_json FROM goals WHERE goal_id = ?').get(goalId) as {
    payload_json: string;
  };
  const goalPayload = JSON.parse(rawGoal.payload_json) as Record<string, unknown> & {
    changeRevision: number;
  };
  const nextGoal = {
    ...goalPayload,
    stopping: {
      actorId: ownerId,
      reason: 'Owner cancelled cleanly.',
      at: AT,
      target_terminal: 'Cancelled' as const,
    },
    changeRevision: goalPayload.changeRevision + 1,
    updatedAt: AT,
  };
  db.prepare('UPDATE goals SET payload_json = ? WHERE goal_id = ?').run(
    JSON.stringify(nextGoal),
    goalId
  );

  await runStagedWorkspaceWrite((tx) => {
    settleRestoredWork(
      {
        tx,
        owner: { kind: 'workspace', workspaceId },
        contentRoot: null,
        now: AT,
        requestId: null,
      },
      workspaceId,
      RESTORE_SYSTEM_ACTOR
    );
  });

  const afterView = await readProjectedGoal(
    dataRoot,
    { workspaceId, threadId, goalId },
    { caller, outputThreadId: null, toModel: false }
  );
  expect(afterView.goal?.stopping).toBeNull();
  expect(afterView.goal?.disposition).toMatchObject({
    kind: 'cancelled',
    actorId: ownerId,
    reason: 'Owner cancelled cleanly.',
  });
  expect(afterView.goal?.disposition).not.toHaveProperty('actor');
});
