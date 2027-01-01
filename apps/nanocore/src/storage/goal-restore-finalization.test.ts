import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type ActorRef, allocateEntityId } from '@openkit/protocol';
import { GoalDispositionSchema, GoalRecordSchema } from '@openkit/protocol/retained';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { appendAuditEvent, prepareAuditEvent } from '../audit-events.js';
import { applyControlBetterAuthInTx } from '../auth/better-auth-native.js';
import { SOURCE_BUILD_WORKER_IMAGE } from '../diagnostics/release-identity.js';
import { goalOperations } from '../goals/goal-commands.js';
import { StoredGoalCardV1Schema, StoredGoalV1Schema } from '../goals/goal-retained-v1.js';
import { settleGoal, stopGoal } from '../goals/goal-stop.js';
import { createTask, stopTask } from '../goals/goal-tasks.js';
import { readProjectedGoal } from '../goals/index.js';
import { stopAgent } from '../history/agent-stop.js';
import { selectGateRow } from '../history/gate-records.js';
import { readThreadRow, readTurnRow } from '../history/history-records.js';
import { createTurn } from '../history/history-turns.js';
import { threadCommandOperations } from '../history/thread-command-operations.js';
import { sealDataRootBackup } from '../workspace/data-root-backup.js';
import { captureDataRoot } from '../workspace/data-root-capture.js';
import { restoreDataRootBackup } from '../workspace/data-root-restore.js';
import { countUnfinishedWorkInTx, settleRestoredWork } from '../workspace/workspace-drain.js';
import { createWorkspaceOffMain } from '../workspace/workspace-provisioning.js';
import { prepareDatabases } from './boot-preparation.js';
import { bindStorageTxOwner, controlStoreFor } from './control-store.js';
import { getCoreStorageClient, shutdownAllCoreStorageClients } from './core-write-entry.js';
import type { StorageWriteTx } from './core-write-operation-table.js';
import { coreDbPath, workspaceGenerationPath } from './fs-layout.js';
import { agentScopeKey, readGoal } from './lifecycle-bindings-agents.js';
import { readTask } from './lifecycle-bindings-tasks.js';
import { runLifecycleTransition } from './lifecycle-commit-p03.js';
import { applyNativeScopeMigrations, withStagedDatabaseWrite } from './migrate.js';
import { EMPTY_CLOSED_THREADS } from './storage-caller.js';
import { createStorageFixture, type StorageFixture } from './test-support/storage-fixture.js';
import { workspaceTarget } from './workspace-target.js';

// A-STO-32, A-POL-77, A-EVO-17, A-FLT-64: Goal restore actor strictness, 0009 migration Gate
// precision + contradictory-row refusal, Goal-boundary early/late G6_ under archive vs restore
// with real completion/cancellation histories, narrow public projection, and isolated restore
// refusal without installation.

const NANOCORE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const WORKSPACE_DRIZZLE_DIR = join(NANOCORE_ROOT, 'drizzle', 'workspace');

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
const extraTmpDirs: string[] = [];

beforeEach(() => {
  fixture = createStorageFixture([ownerId, adminId]);
});

afterEach(async () => {
  await fixture.close();
  while (extraTmpDirs.length > 0) {
    rmSync(extraTmpDirs.pop()!, { recursive: true, force: true });
  }
});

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

  // Public schemas reject internal unresolvedIds and stopping.completion.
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

  // Reject mixed actorId + actor, neither actorId nor actor, and unsupported combinations.
  const invalidStoredCases = [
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
    {
      ...base,
      stopping: { reason: 'restored_from_snapshot', at: AT, target_terminal: 'Failed' },
    },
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
    {
      ...base,
      disposition: { kind: 'failed', reason: 'restored_from_snapshot', at: AT },
    },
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

it('0009 migration closes only genuine pending unclaimed pre-board plan/completion Gates, keeps unrelated rows untouched, and atomically refuses contradictory execution-evidence rows', () => {
  const journal = JSON.parse(
    readFileSync(join(WORKSPACE_DRIZZLE_DIR, 'meta', '_journal.json'), 'utf8')
  ) as { entries: Array<{ tag: string; when: number }> };
  const goalMigrationIdx = journal.entries.findIndex((entry) =>
    entry.tag.endsWith('_goal_board_drop_plan_versions')
  );
  expect(goalMigrationIdx).toBeGreaterThan(0);
  const pre0009Entries = journal.entries.slice(0, goalMigrationIdx);

  function buildPre0009Db() {
    const db = new Database(':memory:');
    db.exec(`
      CREATE TABLE __drizzle_migrations (
        id integer PRIMARY KEY AUTOINCREMENT,
        hash text NOT NULL,
        created_at numeric
      );
    `);
    for (const entry of pre0009Entries) {
      const sql = readFileSync(join(WORKSPACE_DRIZZLE_DIR, `${entry.tag}.sql`), 'utf8');
      for (const stmt of sql.split('--> statement-breakpoint')) {
        const trimmed = stmt.trim();
        if (trimmed) db.exec(trimmed);
      }
      db.prepare('INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)').run(
        createHash('sha256').update(sql).digest('hex'),
        entry.when
      );
    }
    const wsId = allocateEntityId('ws');
    const oldGoalId = 'g_old_plan_goal';
    const currentGoalId = 'g_current_board_goal';
    const oldThreadId = allocateEntityId('th');
    const currentThreadId = allocateEntityId('th');
    db.prepare(
      `INSERT INTO control_workspaces (id, schema_version, revision, record_json) VALUES (?, 1, 1, '{"kind":"general"}')`
    ).run(wsId);
    for (const [tid, name] of [
      [oldThreadId, 'Old plan Goal'],
      [currentThreadId, 'Current board Goal'],
    ] as const) {
      db.prepare(
        `INSERT INTO control_threads (id, workspace_id, status, schema_version, revision, record_json)
         VALUES (?, ?, 'active', 1, 1, ?)`
      ).run(
        tid,
        wsId,
        JSON.stringify({ id: tid, name, visibility: 'workspace', createdAt: AT, updatedAt: AT })
      );
    }
    db.prepare(
      `INSERT INTO goals (goal_id, thread_id, payload_json, schema_version) VALUES (?, ?, ?, 1)`
    ).run(
      oldGoalId,
      oldThreadId,
      JSON.stringify({ ...baseStoredGoal(wsId), goalId: oldGoalId, activePlanVersionId: 'gpv_1' })
    );
    db.prepare(
      `INSERT INTO goals (goal_id, thread_id, payload_json, schema_version) VALUES (?, ?, ?, 1)`
    ).run(
      currentGoalId,
      currentThreadId,
      JSON.stringify({ ...baseStoredGoal(wsId), goalId: currentGoalId })
    );

    const insertGate = db.prepare(
      `INSERT INTO pending_requests (
         request_id, workspace_id, thread_id, raising_turn_id, request_item_id, kind, requester_kind,
         responsible_user_id, state, resolution, claim, execution_call_id, disposition,
         disposition_reason, delivery, server_id, governed_intent_json, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, 'coordinator', ?, ?, ?, ?, ?, ?, ?, 'undelivered', ?, ?, ?, ?)`
    );
    const seedRow = (row: {
      id: string;
      threadId?: string;
      kind?: 'approval' | 'user-input';
      state?: string;
      resolution?: string | null;
      claim?: string;
      executionCallId?: string | null;
      disposition?: string | null;
      dispositionReason?: string | null;
      serverId?: string | null;
      intent: Record<string, unknown> | null;
    }) => {
      insertGate.run(
        row.id,
        wsId,
        row.threadId ?? oldThreadId,
        allocateEntityId('tu'),
        `it_${randomUUID()}`,
        row.kind ?? 'approval',
        ownerId,
        row.state ?? 'pending',
        row.resolution ?? null,
        row.claim ?? 'unclaimed',
        row.executionCallId ?? null,
        row.disposition ?? null,
        row.dispositionReason ?? null,
        row.serverId ?? null,
        row.intent ? JSON.stringify(row.intent) : null,
        AT,
        AT
      );
    };

    // Genuine pending unclaimed pre-board plan approval & completion acceptance.
    seedRow({
      id: 'pr_plan_pending',
      intent: { operation: 'goal.plan.approve', goalId: oldGoalId, planVersionId: 'gpv_1' },
    });
    seedRow({
      id: 'pr_comp_pending',
      intent: { operation: 'goal.completion.accept', goalId: oldGoalId },
    });
    // Non-target controls that MUST stay untouched.
    seedRow({
      id: 'pr_resolved_granted_claimed',
      state: 'resolved',
      resolution: 'granted',
      claim: 'claimed',
      executionCallId: 'call_exec_1',
      intent: { operation: 'goal.plan.approve', goalId: oldGoalId },
    });
    seedRow({
      id: 'pr_resolved_denied',
      state: 'resolved',
      resolution: 'denied',
      claim: 'finished',
      disposition: 'denied-not-executed',
      intent: { operation: 'goal.plan.approve', goalId: oldGoalId },
    });
    seedRow({
      id: 'pr_user_input',
      kind: 'user-input',
      intent: { operation: 'goal.plan.approve', goalId: oldGoalId },
    });
    seedRow({
      id: 'pr_current_goal',
      threadId: currentThreadId,
      intent: { operation: 'goal.completion.accept', goalId: currentGoalId },
    });
    seedRow({
      id: 'pr_mcp_server',
      serverId: 'srv_external',
      intent: { operation: 'goal.plan.approve', goalId: oldGoalId },
    });
    seedRow({
      id: 'pr_different_op',
      intent: { operation: 'goal.change.propose', goalId: oldGoalId },
    });

    return { db, oldGoalId, currentGoalId, seedRow };
  }

  // 1. Clean pre-0009 DB: closes ONLY pr_plan_pending and pr_comp_pending; all 6 controls stay untouched.
  const clean = buildPre0009Db();
  try {
    applyNativeScopeMigrations(clean.db, 'workspace');
    const byId = new Map(
      (
        clean.db
          .prepare(
            'SELECT request_id, state, resolution, claim, disposition, disposition_reason, execution_call_id FROM pending_requests'
          )
          .all() as Array<Record<string, unknown>>
      ).map((r) => [r.request_id as string, r])
    );
    for (const closedId of ['pr_plan_pending', 'pr_comp_pending']) {
      expect(byId.get(closedId)).toMatchObject({
        state: 'ended',
        resolution: 'denied',
        claim: 'finished',
        disposition: 'denied-not-executed',
        disposition_reason: 'goal-cancelled',
      });
    }
    expect(byId.get('pr_resolved_granted_claimed')).toMatchObject({
      state: 'resolved',
      resolution: 'granted',
      claim: 'claimed',
      execution_call_id: 'call_exec_1',
    });
    expect(byId.get('pr_resolved_denied')).toMatchObject({
      state: 'resolved',
      resolution: 'denied',
      claim: 'finished',
    });
    expect(byId.get('pr_user_input')).toMatchObject({ state: 'pending', claim: 'unclaimed' });
    expect(byId.get('pr_current_goal')).toMatchObject({ state: 'pending', claim: 'unclaimed' });
    expect(byId.get('pr_mcp_server')).toMatchObject({ state: 'pending', claim: 'unclaimed' });
    expect(byId.get('pr_different_op')).toMatchObject({ state: 'pending', claim: 'unclaimed' });
    expect(clean.db.prepare('SELECT goal_id FROM goals').pluck().all()).toEqual([
      clean.currentGoalId,
    ]);
  } finally {
    clean.db.close();
  }

  // 2. Contradictory pending pre-board Goal request (claimed + execution_call_id) refuses atomically and preserves original DB.
  const damagedClaimed = buildPre0009Db();
  try {
    damagedClaimed.seedRow({
      id: 'pr_contradictory_claimed',
      state: 'pending',
      claim: 'claimed',
      executionCallId: 'call_contradictory_1',
      intent: { operation: 'goal.plan.approve', goalId: damagedClaimed.oldGoalId },
    });
    expect(() => applyNativeScopeMigrations(damagedClaimed.db, 'workspace')).toThrow();
    // Atomic rollback: old Goal AND contradictory request AND genuine pending requests are all preserved untouched.
    expect(
      damagedClaimed.db.prepare('SELECT goal_id FROM goals ORDER BY goal_id').pluck().all()
    ).toEqual([damagedClaimed.currentGoalId, damagedClaimed.oldGoalId]);
    expect(
      damagedClaimed.db
        .prepare(
          'SELECT state, claim, disposition, execution_call_id FROM pending_requests WHERE request_id = ?'
        )
        .get('pr_contradictory_claimed')
    ).toEqual({
      state: 'pending',
      claim: 'claimed',
      disposition: null,
      execution_call_id: 'call_contradictory_1',
    });
    expect(
      damagedClaimed.db
        .prepare('SELECT state FROM pending_requests WHERE request_id = ?')
        .pluck()
        .get('pr_plan_pending')
    ).toBe('pending');
  } finally {
    damagedClaimed.db.close();
  }

  // 3. Contradictory pending pre-board Goal request (finished + outcome-unknown + execution_call_id) refuses atomically too.
  const damagedUnknown = buildPre0009Db();
  try {
    damagedUnknown.seedRow({
      id: 'pr_contradictory_unknown',
      state: 'pending',
      claim: 'finished',
      disposition: 'outcome-unknown',
      executionCallId: 'call_contradictory_2',
      intent: { operation: 'goal.completion.accept', goalId: damagedUnknown.oldGoalId },
    });
    expect(() => applyNativeScopeMigrations(damagedUnknown.db, 'workspace')).toThrow();
    expect(
      damagedUnknown.db.prepare('SELECT goal_id FROM goals ORDER BY goal_id').pluck().all()
    ).toEqual([damagedUnknown.currentGoalId, damagedUnknown.oldGoalId]);
    expect(
      damagedUnknown.db
        .prepare(
          'SELECT state, claim, disposition, execution_call_id FROM pending_requests WHERE request_id = ?'
        )
        .get('pr_contradictory_unknown')
    ).toEqual({
      state: 'pending',
      claim: 'finished',
      disposition: 'outcome-unknown',
      execution_call_id: 'call_contradictory_2',
    });
  } finally {
    damagedUnknown.db.close();
  }
});

async function setupHumanStoppingGoal(options: {
  readonly historyKind: 'completion' | 'cancellation';
  readonly child?:
    | {
        readonly taskState: 'Failed';
        readonly unresolvedId: string;
      }
    | undefined;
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
    intent:
      options.historyKind === 'completion'
        ? 'Goal with real completion decision'
        : 'Goal with real cancellation decision',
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
    description: 'Card under stop',
    disposition: 'selected',
  });
  const cardId = withCard.value.cards[0]!.cardId;
  const gateRequestId = `pr_${randomUUID()}`;
  const candidate = { ...sampleCandidate(), intent: created.value.goal!.intent };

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

  // Seed ONLY the real decision matching historyKind (no cross-contamination of fake cancellation + fake completion).
  if (options.historyKind === 'completion') {
    const completionIntent = {
      operation: 'goal.completion.accept',
      goalId,
      candidate,
    };
    db.prepare(
      `INSERT INTO pending_requests (
         request_id, workspace_id, thread_id, raising_turn_id, request_item_id, kind, requester_kind,
         responsible_user_id, state, resolution, deciding_actor_kind, deciding_actor_id,
         claim, disposition, delivery, governed_intent_json, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, 'approval', 'person', ?, 'resolved', 'granted', 'user', ?, 'finished', 'approved-executed', 'delivered', ?, ?, ?)`
    ).run(
      gateRequestId,
      workspaceId,
      threadId,
      allocateEntityId('tu'),
      `it_${randomUUID()}`,
      ownerId,
      ownerId,
      JSON.stringify(completionIntent),
      AT,
      AT
    );
  }

  const nextGoal = {
    ...goalPayload,
    stopping: {
      actorId: ownerId,
      reason:
        options.historyKind === 'completion'
          ? 'The result was accepted.'
          : 'Human owner cancelled Goal.',
      at: AT,
      target_terminal: options.historyKind === 'completion' ? 'Completed' : 'Cancelled',
      ...(options.historyKind === 'completion'
        ? {
            completion: {
              candidate,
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

  let taskThreadId: string | null = null;
  if (options.child) {
    taskThreadId = allocateEntityId('th');
    const attemptTurnId = allocateEntityId('tu');
    const scopeKey = agentScopeKey(workspaceId, 1, 'task', taskThreadId);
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
        state: options.child.taskState,
        target_terminal: 'Failed',
        terminalReason: 'restored_from_snapshot',
        cleanup_unresolved: true,
        unresolvedIds: [options.child.unresolvedId],
        terminalReceiptKey: `task-end:${taskThreadId}`,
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
  }

  if (options.historyKind === 'cancellation') {
    // Matches goals/goal-commands.ts:2310 + audit-events.ts:143: bare goalId resource, action 'goal.cancel'.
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
          resource: goalId,
          outcome: 'succeeded',
          summary: 'Recorded a Goal command.',
          now: new Date(AT),
        })
      );
    });
  } else {
    // Ensure workspace handle is cleanly closed/WAL-synced before subsequent reads/writes.
    await runStagedWorkspaceWrite(() => {});
  }

  return { goalId, threadId, gateRequestId, candidate, taskThreadId, caller };
}

it('Goal-boundary early G6_ path (stopGoal) with real completion history omits stopping.completion & unresolvedIds, attributes forced failure to drain actor, and preserves exact completion Gate; clean completion preserves human decider and frozen result', async () => {
  const { dataRoot, workspaceId } = fixture;

  // 1. Clean human completion control: settleRestoredWork finishes G5_ with original human decider and frozen candidate.
  const cleanCompletion = await setupHumanStoppingGoal({ historyKind: 'completion' });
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
  const cleanView = await readProjectedGoal(
    dataRoot,
    { workspaceId, threadId: cleanCompletion.threadId, goalId: cleanCompletion.goalId },
    { caller: cleanCompletion.caller, outputThreadId: null, toModel: false }
  );
  // [C-G5_]
  expect(cleanView.goal?.stopping).toBeNull();
  expect(cleanView.goal?.disposition).toMatchObject({
    kind: 'accepted',
    actorId: ownerId,
    pendingRequestId: cleanCompletion.gateRequestId,
    candidate: cleanCompletion.candidate,
  });
  expect(cleanView.goal?.disposition).not.toHaveProperty('actor');

  // 2. Forced early G6_ failure on a fresh fixture with real completion Gate and terminal cleanup_unresolved child.
  await fixture.close();
  fixture = createStorageFixture([ownerId, adminId]);
  const forced = await setupHumanStoppingGoal({
    historyKind: 'completion',
    child: { taskState: 'Failed', unresolvedId: 'sb_stuck_early_1' },
  });

  // Public goal.read BEFORE finalization omits internal stopping.completion.
  const beforeView = await readProjectedGoal(
    fixture.dataRoot,
    { workspaceId: fixture.workspaceId, threadId: forced.threadId, goalId: forced.goalId },
    { caller: forced.caller, outputThreadId: null, toModel: false }
  );
  expect(beforeView.goal?.stopping).toMatchObject({
    actorId: ownerId,
    target_terminal: 'Completed',
  });
  expect(beforeView.goal?.stopping).not.toHaveProperty('completion');

  await runStagedWorkspaceWrite((tx) => {
    bindStorageTxOwner(tx, {
      ownerModule: 'History',
      scope: 'workspace',
      allowedObjects: ['Goal', 'Task', 'Agent', 'Gate', 'Turn', 'Item'],
    });
    const row = readGoal(tx, { workspaceId: fixture.workspaceId, goalId: forced.goalId })!;
    stopGoal(
      {
        tx,
        owner: { kind: 'workspace', workspaceId: fixture.workspaceId },
        contentRoot: null,
        now: AT,
        requestId: null,
      },
      row,
      {
        actor: RESTORE_SYSTEM_ACTOR,
        reason: 'restored_from_snapshot',
        target: 'Failed',
        originalKey: `workspace-restored:${forced.goalId}`,
      }
    );
    const stored = readGoal(tx, { workspaceId: fixture.workspaceId, goalId: forced.goalId })!.goal;
    expect(stored.stopping).toBeNull();
    expect(stored.disposition).toMatchObject({
      kind: 'failed',
      reason: 'restored_from_snapshot',
      actor: RESTORE_SYSTEM_ACTOR,
      unresolvedIds: ['sb_stuck_early_1'],
    });
    expect(stored.disposition).not.toHaveProperty('actorId');
    // Verify the exact real completion Gate bound to this Goal and candidate survives untouched.
    const gate = tx.get<{
      deciding_actor_kind: string;
      deciding_actor_id: string;
      governed_intent_json: string;
    }>(
      'SELECT deciding_actor_kind, deciding_actor_id, governed_intent_json FROM pending_requests WHERE request_id = ?',
      forced.gateRequestId
    );
    expect(gate?.deciding_actor_kind).toBe('user');
    expect(gate?.deciding_actor_id).toBe(ownerId);
    expect(JSON.parse(gate!.governed_intent_json)).toEqual({
      operation: 'goal.completion.accept',
      goalId: forced.goalId,
      candidate: forced.candidate,
    });
  });

  const afterView = await readProjectedGoal(
    fixture.dataRoot,
    { workspaceId: fixture.workspaceId, threadId: forced.threadId, goalId: forced.goalId },
    { caller: forced.caller, outputThreadId: null, toModel: false }
  );
  expect(afterView.goal?.disposition).toMatchObject({
    kind: 'failed',
    reason: 'restored_from_snapshot',
    actor: RESTORE_SYSTEM_ACTOR,
  });
  expect(afterView.goal?.disposition).not.toHaveProperty('unresolvedIds');
  expect(JSON.stringify(afterView)).not.toContain('sb_stuck_early_1');
});

it('Goal-boundary late G6_ path (settleGoal) preserves real bare-goalId cancellation Audit and distinguishes archive vs authenticated restore reasons; clean cancellation preserves owner actorId', async () => {
  // 1. Clean human cancellation control: settleRestoredWork finishes G7_ with original human owner.
  const cleanCancel = await setupHumanStoppingGoal({ historyKind: 'cancellation' });
  await runStagedWorkspaceWrite((tx) => {
    settleRestoredWork(
      {
        tx,
        owner: { kind: 'workspace', workspaceId: fixture.workspaceId },
        contentRoot: null,
        now: AT,
        requestId: null,
      },
      fixture.workspaceId,
      RESTORE_SYSTEM_ACTOR
    );
  });
  const cleanView = await readProjectedGoal(
    fixture.dataRoot,
    {
      workspaceId: fixture.workspaceId,
      threadId: cleanCancel.threadId,
      goalId: cleanCancel.goalId,
    },
    { caller: cleanCancel.caller, outputThreadId: null, toModel: false }
  );
  expect(cleanView.goal?.stopping).toBeNull();
  expect(cleanView.goal?.disposition).toMatchObject({
    kind: 'cancelled',
    actorId: ownerId,
    reason: 'Human owner cancelled Goal.',
  });
  expect(cleanView.goal?.disposition).not.toHaveProperty('actor');

  // 2. Late G6_ path under BOTH Workspace archive and authenticated Workspace restore with human admin actor.
  for (const [drainReason, unresolvedId] of [
    ['Workspace archived.', 'sb_stuck_late_archive'],
    ['restored_from_snapshot', 'sb_stuck_late_restore'],
  ] as const) {
    await fixture.close();
    fixture = createStorageFixture([ownerId, adminId]);
    const setup = await setupHumanStoppingGoal({
      historyKind: 'cancellation',
      child: { taskState: 'Failed', unresolvedId },
    });

    await runStagedWorkspaceWrite((tx) => {
      bindStorageTxOwner(tx, {
        ownerModule: 'History',
        scope: 'workspace',
        allowedObjects: ['Goal', 'Task', 'Agent', 'Gate', 'Turn', 'Item'],
      });
      const row = readGoal(tx, { workspaceId: fixture.workspaceId, goalId: setup.goalId })!;
      settleGoal(
        {
          tx,
          owner: { kind: 'workspace', workspaceId: fixture.workspaceId },
          contentRoot: null,
          now: AT,
          requestId: null,
        },
        row,
        { actor: ADMIN_ACTOR, reason: drainReason }
      );
      const stored = readGoal(tx, { workspaceId: fixture.workspaceId, goalId: setup.goalId })!.goal;
      expect(stored.stopping).toBeNull();
      expect(stored.disposition).toMatchObject({
        kind: 'failed',
        reason: drainReason,
        actorId: adminId,
        unresolvedIds: [unresolvedId],
      });
      expect(stored.disposition).not.toHaveProperty('actor');
      // Verify the exact bare-goalId goal.cancel Audit event from owner survives untouched.
      const cancelAudit = tx.get<{ actor_id: string; resource: string }>(
        `SELECT json_extract(actor_json, '$.id') AS actor_id, resource FROM audit_events WHERE action = 'goal.cancel' AND resource = ?`,
        setup.goalId
      );
      expect(cancelAudit).toEqual({ actor_id: ownerId, resource: setup.goalId });
    });

    const afterView = await readProjectedGoal(
      fixture.dataRoot,
      { workspaceId: fixture.workspaceId, threadId: setup.threadId, goalId: setup.goalId },
      { caller: setup.caller, outputThreadId: null, toModel: false }
    );
    expect(afterView.goal?.disposition).toMatchObject({
      kind: 'failed',
      reason: drainReason,
      actorId: adminId,
    });
    expect(afterView.goal?.disposition).not.toHaveProperty('unresolvedIds');
    expect(JSON.stringify(afterView)).not.toContain(unresolvedId);
  }
});

async function seedSettledUnresolvedTaskViaOwners(input: {
  readonly dataRoot: string;
  readonly workspaceId: string;
  readonly wsDb: Database.Database;
  readonly unresolvedId: string;
}) {
  const { dataRoot, workspaceId, wsDb, unresolvedId } = input;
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
    intent: 'Goal whose terminal Failed Task keeps historical cleanup_unresolved',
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
    description: 'Card with historical quarantined cleanup',
    disposition: 'selected',
  });
  const cardId = withCard.value.cards[0]!.cardId;
  const taskThread = (
    await client.write(target, threadCommandOperations.ops.open, {
      owner: { kind: 'workspace', workspaceId },
      contentRoot: dataRoot,
      caller,
      actor: { kind: 'user', id: ownerId },
      authentication: null,
      userId: ownerId,
      requestId: randomUUID(),
      name: 'Historical quarantined Task',
      visibility: 'workspace',
      conversationId: null,
    })
  ).value;

  const taskKey = { workspaceId, threadId: taskThread.id, taskId: taskThread.id };
  const store = controlStoreFor(wsDb);
  store.write((tx) => {
    const writer = {
      tx,
      owner: { kind: 'workspace' as const, workspaceId },
      contentRoot: null,
      now: AT,
      requestId: null,
      generation: 1,
    };
    const taskTurnId = allocateEntityId('tu');
    createTask(writer, workspaceId, {
      goalId,
      cardId,
      threadId: taskThread.id,
      turnId: taskTurnId,
      continuesTurnId: null,
      dependencies: [],
      taskSequence: 1,
      cardRevision: 1,
      intentRevision: 1,
      role: 'worker',
      deliveryItemId: null,
      requirementRevision: 0,
      cadenceTickAt: null,
      attempts: [
        {
          turnId: taskTurnId,
          continuesTurnId: null,
          dependencies: [],
          taskSequence: 1,
          cardRevision: 1,
          intentRevision: 1,
          role: 'worker',
          deliveryItemId: null,
          requirementRevision: 0,
          cadenceTickAt: null,
        },
      ],
    });
    const activeTask = readTask(tx, taskKey)!.fact;
    runLifecycleTransition(tx, {
      object: 'Task',
      ownerModule: 'History',
      edgeId: 'K3',
      subjectKey: taskKey,
      originalKey: `task-k3:${taskThread.id}`,
      expectedVersion: activeTask.revision,
      committedAt: AT,
      decide: () => ({ authorized: true, patch: { target_terminal: 'Failed' } }),
    });
    stopAgent(writer, { threadId: taskThread.id, scopeKey: activeTask.agentScopeKey }, AT);
    const stoppingTask = readTask(tx, taskKey)!.fact;
    runLifecycleTransition(tx, {
      object: 'Task',
      ownerModule: 'History',
      edgeId: 'K6',
      subjectKey: taskKey,
      originalKey: `task-k6:${taskThread.id}`,
      expectedVersion: stoppingTask.revision,
      committedAt: AT,
      evidence: { kind: 'live', status: 'quarantined', unresolvedIds: [unresolvedId] },
      decide: () => ({
        authorized: true,
        patch: {
          terminalReason: 'restored_from_snapshot',
          cleanup_unresolved: true,
          unresolvedIds: [unresolvedId],
          terminalReceiptKey: `task-end:${taskThread.id}`,
        },
      }),
    });
    stopAgent(writer, { threadId, scopeKey: agentScopeKey(workspaceId, 1, 'goal', goalId) }, AT);
    const goalRow = readGoal(tx, { workspaceId, goalId })!;
    stopGoal(writer, goalRow, {
      actor: RESTORE_SYSTEM_ACTOR,
      reason: 'restored_from_snapshot',
      target: 'Failed',
      originalKey: `workspace-restored:${goalId}`,
    });
  });

  return { goalId, threadId, cardId, taskThreadId: taskThread.id, taskKey };
}

it('restores a backup whose terminal Failed Task carries historical cleanup_unresolved with zero live unclosed attempts, counts zero unfinished work, and preserves cleanup_unresolved unchanged', async () => {
  // 1. Direct restore-boundary check: terminal Goal + stopped Agents + terminal Failed Task with
  //    historical cleanup_unresolved and zero live unclosed attempts -> countUnfinishedWorkInTx === 0,
  //    settleRestoredWork succeeds, and historical cleanup_unresolved + unresolvedIds survive unchanged.
  const seeded = await seedSettledUnresolvedTaskViaOwners({
    dataRoot: fixture.dataRoot,
    workspaceId: fixture.workspaceId,
    wsDb: fixture.workspace,
    unresolvedId: 'sandbox:sb_isolated_terminal_1',
  });

  await runStagedWorkspaceWrite((tx) => {
    expect(countUnfinishedWorkInTx(tx, fixture.workspaceId)).toBe(0);
    settleRestoredWork(
      {
        tx,
        owner: { kind: 'workspace', workspaceId: fixture.workspaceId },
        contentRoot: null,
        now: AT,
        requestId: null,
      },
      fixture.workspaceId,
      RESTORE_SYSTEM_ACTOR,
      'whole-deployment-restore'
    );
    expect(readTask(tx, seeded.taskKey)?.fact).toMatchObject({
      state: 'Failed',
      cleanup_unresolved: true,
      unresolvedIds: ['sandbox:sb_isolated_terminal_1'],
    });
  });

  // 2. Full restore-boundary proof: capture a sealed whole-deployment backup whose terminal Failed
  //    Task carries historical cleanup_unresolved and zero live unclosed attempts, run
  //    restoreDataRootBackup, and prove restore installs the target root with the historical flag intact.
  const container = mkdtempSync(join(tmpdir(), 'openkit-restore-allow-'));
  const targetParent = mkdtempSync(join(tmpdir(), 'openkit-restore-target-'));
  extraTmpDirs.push(container, targetParent);
  const sourceRoot = join(container, 'source');
  const backupRoot = join(container, 'backup');
  const targetRoot = join(targetParent, 'restored-historical-unresolved');
  await prepareDatabases(sourceRoot, {
    freshInitialization: true,
    releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
  });
  const coreAuthDb = new Database(coreDbPath(sourceRoot));
  controlStoreFor(coreAuthDb).write((tx) => {
    applyControlBetterAuthInTx(
      tx,
      {
        kind: 'human-create',
        requireBootstrap: false,
        record: {
          id: ownerId,
          displayName: 'Owner',
          email: 'owner@example.invalid',
          emailVerified: false,
          image: null,
          createdAt: new Date(AT),
          updatedAt: new Date(AT),
          kind: 'human',
          lastSeenAt: null,
          status: 'active',
          disabledAt: null,
        },
      },
      new Date(AT)
    );
  });
  coreAuthDb.close();
  const createdWs = await createWorkspaceOffMain(sourceRoot, {
    caller: {
      kind: 'user',
      userId: ownerId,
      isDeploymentAdministrator: true,
      closed: EMPTY_CLOSED_THREADS,
    },
    name: 'Restore Boundary',
    requestId: randomUUID(),
  });
  const wsId = createdWs.id;
  await shutdownAllCoreStorageClients();

  const wsFile = workspaceGenerationPath(join(sourceRoot, 'workspaces', wsId), wsId, 1);
  const wsDb = new Database(wsFile, { fileMustExist: true });
  const backupSeeded = await seedSettledUnresolvedTaskViaOwners({
    dataRoot: sourceRoot,
    workspaceId: wsId,
    wsDb,
    unresolvedId: 'sandbox:sb_restore_boundary_1',
  });
  wsDb.close();
  await shutdownAllCoreStorageClients();

  const captured = await captureDataRoot({
    dataRoot: sourceRoot,
    backupRoot,
    earlier: null,
    isHeld: true,
  });
  await sealDataRootBackup({
    backupId: 'drb_00000000-0000-72d0-89a7-67474a8170dd',
    backupRoot,
    captured,
    startedAt: AT,
  });

  await restoreDataRootBackup({ backupRoot, dataRoot: targetRoot, replaces: 'none' });
  expect(existsSync(targetRoot)).toBe(true);
  const restoredWsPath = workspaceGenerationPath(join(targetRoot, 'workspaces', wsId), wsId, 1);
  const restoredWsDb = new Database(restoredWsPath, { fileMustExist: true });
  try {
    controlStoreFor(restoredWsDb).read((tx) => {
      expect(countUnfinishedWorkInTx(tx, wsId)).toBe(0);
      expect(readTask(tx, backupSeeded.taskKey)?.fact).toMatchObject({
        state: 'Failed',
        cleanup_unresolved: true,
        unresolvedIds: ['sandbox:sb_restore_boundary_1'],
      });
    });
  } finally {
    restoredWsDb.close();
  }
});

it('single-workspace-restore refuses an Active or Stopping Goal Task with recovery_required before sanitizing', async () => {
  const caller = {
    kind: 'user' as const,
    userId: ownerId,
    isDeploymentAdministrator: false,
    closed: EMPTY_CLOSED_THREADS,
  };
  const actor = { kind: 'session' as const, userId: ownerId };

  // (a) Active Goal Task in a single-Workspace backup.
  {
    const { dataRoot, workspaceId, workspace } = fixture;
    const client = getCoreStorageClient(dataRoot);
    const target = await workspaceTarget(dataRoot, workspaceId, { access: 'write' });
    const created = await client.write(target, goalOperations.ops['goal.create'], {
      workspaceId,
      caller,
      actor,
      operation: 'goal.create',
      requestId: randomUUID(),
      intent: 'Contradictory active Task on single-Workspace restore',
    });
    const { goalId, threadId } = created.value.goal!;
    const cardId = (
      await client.write(target, goalOperations.ops['goal.card.create'], {
        workspaceId,
        threadId,
        goalId,
        caller,
        actor,
        operation: 'goal.card.create',
        requestId: randomUUID(),
        description: 'Task must not survive single-Workspace idle cut',
        disposition: 'selected',
      })
    ).value.cards[0]!.cardId;
    const taskThread = (
      await client.write(target, threadCommandOperations.ops.open, {
        owner: { kind: 'workspace', workspaceId },
        contentRoot: dataRoot,
        caller,
        actor: { kind: 'user', id: ownerId },
        authentication: null,
        userId: ownerId,
        requestId: randomUUID(),
        name: 'Contradictory Active Task',
        visibility: 'workspace',
        conversationId: null,
      })
    ).value;
    const taskKey = { workspaceId, threadId: taskThread.id, taskId: taskThread.id };
    const activeTurnId = allocateEntityId('tu');
    controlStoreFor(workspace).write((tx) => {
      createTask(
        {
          tx,
          owner: { kind: 'workspace', workspaceId },
          contentRoot: null,
          now: AT,
          requestId: null,
          generation: 1,
        },
        workspaceId,
        {
          goalId,
          cardId,
          threadId: taskThread.id,
          turnId: activeTurnId,
          continuesTurnId: null,
          dependencies: [],
          taskSequence: 1,
          cardRevision: 1,
          intentRevision: 1,
          role: 'worker',
          deliveryItemId: null,
          requirementRevision: 0,
          cadenceTickAt: null,
          attempts: [
            {
              turnId: activeTurnId,
              continuesTurnId: null,
              dependencies: [],
              taskSequence: 1,
              cardRevision: 1,
              intentRevision: 1,
              role: 'worker',
              deliveryItemId: null,
              requirementRevision: 0,
              cadenceTickAt: null,
            },
          ],
        }
      );
    });
    await expect(
      runStagedWorkspaceWrite((tx) => {
        settleRestoredWork(
          {
            tx,
            owner: { kind: 'workspace', workspaceId },
            contentRoot: null,
            now: AT,
            requestId: null,
          },
          workspaceId,
          ADMIN_ACTOR,
          'single-workspace-restore'
        );
      })
    ).rejects.toMatchObject({ code: 'recovery_required' });
    const verifyDb = new Database(wsDbPath(), { fileMustExist: true });
    try {
      expect(controlStoreFor(verifyDb).read((tx) => readTask(tx, taskKey)?.fact.state)).toBe(
        'Active'
      );
    } finally {
      verifyDb.close();
    }
  }

  // (b) Stopping Goal Task in a single-Workspace backup.
  {
    await fixture.close();
    fixture = createStorageFixture([ownerId, adminId]);
    const { dataRoot, workspaceId, workspace } = fixture;
    const client = getCoreStorageClient(dataRoot);
    const target = await workspaceTarget(dataRoot, workspaceId, { access: 'write' });
    const created = await client.write(target, goalOperations.ops['goal.create'], {
      workspaceId,
      caller,
      actor,
      operation: 'goal.create',
      requestId: randomUUID(),
      intent: 'Contradictory stopping Task on single-Workspace restore',
    });
    const { goalId, threadId } = created.value.goal!;
    const cardId = (
      await client.write(target, goalOperations.ops['goal.card.create'], {
        workspaceId,
        threadId,
        goalId,
        caller,
        actor,
        operation: 'goal.card.create',
        requestId: randomUUID(),
        description: 'Stopping Task lacks staged NanoHost proof on single-Workspace restore',
        disposition: 'selected',
      })
    ).value.cards[0]!.cardId;
    const taskThread = (
      await client.write(target, threadCommandOperations.ops.open, {
        owner: { kind: 'workspace', workspaceId },
        contentRoot: dataRoot,
        caller,
        actor: { kind: 'user', id: ownerId },
        authentication: null,
        userId: ownerId,
        requestId: randomUUID(),
        name: 'Contradictory Stopping Task',
        visibility: 'workspace',
        conversationId: null,
      })
    ).value;
    const taskKey = { workspaceId, threadId: taskThread.id, taskId: taskThread.id };
    const stoppingTurnId = allocateEntityId('tu');
    controlStoreFor(workspace).write((tx) => {
      const writer = {
        tx,
        owner: { kind: 'workspace' as const, workspaceId },
        contentRoot: null,
        now: AT,
        requestId: null,
        generation: 1,
      };
      createTask(writer, workspaceId, {
        goalId,
        cardId,
        threadId: taskThread.id,
        turnId: stoppingTurnId,
        continuesTurnId: null,
        dependencies: [],
        taskSequence: 1,
        cardRevision: 1,
        intentRevision: 1,
        role: 'worker',
        deliveryItemId: null,
        requirementRevision: 0,
        cadenceTickAt: null,
        attempts: [
          {
            turnId: stoppingTurnId,
            continuesTurnId: null,
            dependencies: [],
            taskSequence: 1,
            cardRevision: 1,
            intentRevision: 1,
            role: 'worker',
            deliveryItemId: null,
            requirementRevision: 0,
            cadenceTickAt: null,
          },
        ],
      });
      const createdTask = readTask(tx, taskKey)!;
      stopTask(writer, createdTask, {
        actor: { kind: 'user', id: ownerId },
        reason: 'Cancelled before cut',
        target: 'Cancelled',
      });
      expect(readTask(tx, taskKey)?.fact.state).toBe('Stopping');
    });
    await expect(
      runStagedWorkspaceWrite((tx) => {
        settleRestoredWork(
          {
            tx,
            owner: { kind: 'workspace', workspaceId },
            contentRoot: null,
            now: AT,
            requestId: null,
          },
          workspaceId,
          ADMIN_ACTOR,
          'single-workspace-restore'
        );
      })
    ).rejects.toMatchObject({ code: 'recovery_required' });
    const verifyDb = new Database(wsDbPath(), { fileMustExist: true });
    try {
      expect(controlStoreFor(verifyDb).read((tx) => readTask(tx, taskKey)?.fact.state)).toBe(
        'Stopping'
      );
    } finally {
      verifyDb.close();
    }
  }
});

it('single-workspace-restore seals unfinished Turns and pending Gates via W1 when no non-terminal Goal Task exists', async () => {
  const caller = {
    kind: 'user' as const,
    userId: ownerId,
    isDeploymentAdministrator: false,
    closed: EMPTY_CLOSED_THREADS,
  };
  const actor = { kind: 'session' as const, userId: ownerId };
  const { dataRoot, workspaceId, workspace } = fixture;
  const client = getCoreStorageClient(dataRoot);
  const target = await workspaceTarget(dataRoot, workspaceId, { access: 'write' });

  const chatThread = (
    await client.write(target, threadCommandOperations.ops.open, {
      owner: { kind: 'workspace', workspaceId },
      contentRoot: dataRoot,
      caller,
      actor: { kind: 'user', id: ownerId },
      authentication: null,
      userId: ownerId,
      requestId: randomUUID(),
      name: 'Historical unfinished Turn Thread',
      visibility: 'workspace',
      conversationId: null,
    })
  ).value;
  const turnId = allocateEntityId('tu');
  controlStoreFor(workspace).write((tx) => {
    const owner = { kind: 'workspace' as const, workspaceId };
    const row = readThreadRow(tx, owner, chatThread.id)!;
    createTurn({ tx, owner, contentRoot: null, now: AT, requestId: null, generation: 1 }, row, {
      turn: {
        id: turnId,
        threadId: chatThread.id,
        owner,
        triggerActor: { kind: 'user', id: ownerId },
        error: null,
        configVersion: null,
        startedAt: AT,
        completedAt: null,
        durationMs: null,
      },
      preview: 'Unfinished turn in historical backup',
      start: false,
      captureCoverage: null,
    });
  });

  const created = await client.write(target, goalOperations.ops['goal.create'], {
    workspaceId,
    caller,
    actor,
    operation: 'goal.create',
    requestId: randomUUID(),
    intent: 'Open Goal with pending Gate and no non-terminal Task',
  });
  const { goalId, threadId } = created.value.goal!;
  const proposed = await client.write(target, goalOperations.ops['goal.change.propose'], {
    workspaceId,
    threadId,
    goalId,
    caller,
    actor,
    operation: 'goal.change.propose',
    requestId: randomUUID(),
    summary: 'Pending board change in historical backup',
    applyDirectly: false,
    operations: [{ op: 'card.create', description: 'Pending card', disposition: 'selected' }],
  });
  const gateId = proposed.value.requests.find((r) => r.state === 'pending')!.requestId;

  let interruptedTurnIds: string[] = [];
  await runStagedWorkspaceWrite((tx) => {
    interruptedTurnIds = settleRestoredWork(
      {
        tx,
        owner: { kind: 'workspace', workspaceId },
        contentRoot: null,
        now: AT,
        requestId: null,
      },
      workspaceId,
      ADMIN_ACTOR,
      'single-workspace-restore'
    );
  });
  expect(interruptedTurnIds).toEqual([turnId]);

  const verifyDb = new Database(wsDbPath(), { fileMustExist: true });
  try {
    controlStoreFor(verifyDb).read((tx) => {
      expect(countUnfinishedWorkInTx(tx, workspaceId)).toBe(0);
      expect(readTurnRow(tx, { kind: 'workspace', workspaceId }, turnId)).toMatchObject({
        state: 'Failed',
        turn: { error: { code: 'restored_from_snapshot' } },
      });
      expect(selectGateRow(tx, gateId)).toMatchObject({
        state: 'ended',
        invalidating_event: 'workspace-restored',
        disposition_reason: 'workspace-restored',
      });
      expect(readGoal(tx, { workspaceId, goalId })?.goal).toMatchObject({
        stopping: null,
        disposition: {
          kind: 'failed',
          reason: 'restored_from_snapshot',
        },
      });
    });
  } finally {
    verifyDb.close();
  }
});
