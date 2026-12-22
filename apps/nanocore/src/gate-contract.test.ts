/**
 * End-to-end proof of the CLEAN-BASE-1222 one shape on `Gate` (Pending -> Approved | Denied).
 *
 * Exercises ONLY the public operation implementations (`approval.respond`, `question.answer`,
 * `pending-request.withdraw`) backed by:
 * 1. The single generic off-Main worker transport (`core-write-entry.ts` + `storage-worker.ts`,
 *    4 structural wire kinds, zero per-domain worker message kinds),
 * 2. The single table-driven lifecycle transition runner (`runLifecycleTransition` over
 *    `docs/core/lifecycle-contract.json` + `@openkit/protocol` `verifyLifecycleGate`).
 *
 * Proves:
 * - C-G_1 (Pending -> Approved) and C-G_2 (Pending -> Denied)
 * - A-PRT-54, A-POL-65: live Workspace membership & scope authority enforcement (fail closed)
 * - A-PRT-55, A-PRT-57: terminal immutability (Approved/Denied cannot transition again)
 * - A-PRT-102, A-PRT-103: atomic idempotent replay and conflicting-input 409 refusal
 * - A-FLT-57: restart durability across full worker shutdown and reopen
 * - Standing engineer rule: SQLite executes off the Main thread; Main-loop p99 <= 20 ms
 */

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import type { Actor } from './auth/identity.js';
import { OperationError } from './operation-error.js';
import { createPendingRequestOperationImplementations } from './pending-request-operations.js';
import { createGate, getGate, listGates, workspaceStorageTarget } from './runtime/gate.js';
import { shutdownAllCoreStorageClients } from './storage/core-write-entry.js';

const WORKSPACE_ID = 'ws_00000000-0000-7000-8000-000000000011';
const THREAD_ID = 'th_00000000-0000-7000-8000-000000000011';
const TURN_ID = 'tu_00000000-0000-7000-8000-000000000011';
const ITEM_ID = 'it_00000000-0000-7000-8000-000000000011';
const OWNER_USER_ID = 'usr_00000000-0000-7000-8000-000000000001';
const OUTSIDER_USER_ID = 'usr_00000000-0000-7000-8000-000000000002';

const WORKSPACE_BASELINE_SQL = readFileSync(
  fileURLToPath(new URL('../drizzle/workspace/0000_baseline.sql', import.meta.url)),
  'utf8'
);

const tempRoots: string[] = [];

function makeActor(userId: string): Actor {
  return {
    userId,
    role: 'member',
    authMethod: 'session',
  } as unknown as Actor;
}

function createGateWorkspaceFixture() {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-gate-shape-'));
  tempRoots.push(dataRoot);
  const dbPath = join(dataRoot, 'workspace.sqlite');
  const setupDb = new Database(dbPath);
  for (const stmt of WORKSPACE_BASELINE_SQL.split('--> statement-breakpoint')) {
    const trimmed = stmt.trim();
    if (trimmed.length > 0) setupDb.exec(trimmed);
  }
  const now = '2026-12-22T00:00:00.000Z';
  setupDb
    .prepare(
      `INSERT INTO workspace_members (
         workspace_id, user_id, status, joined_at, created_at, updated_at
       ) VALUES (?, ?, 'active', ?, ?, ?)`
    )
    .run(WORKSPACE_ID, OWNER_USER_ID, now, now, now);
  setupDb.close();

  const target = workspaceStorageTarget(WORKSPACE_ID, dbPath);
  const ops = createPendingRequestOperationImplementations({
    dataRoot,
    resolveWorkspaceTarget: (wsId) => {
      if (wsId !== WORKSPACE_ID) {
        throw new OperationError('workspace_access_denied', 'Workspace access denied.', 403);
      }
      return target;
    },
  });

  return { dataRoot, dbPath, target, ops };
}

afterEach(async () => {
  await shutdownAllCoreStorageClients();
  for (const dir of tempRoots.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('Gate end-to-end proof on the one off-Main write path + lifecycle runner', () => {
  it('commits G_1 (Pending -> Approved) off-Main, persists audit & lifecycle commit, and enforces terminal immutability (A-PRT-55, A-PRT-57)', async () => {
    const { dataRoot, dbPath, target, ops } = createGateWorkspaceFixture();
    const approvalId = 'ap_00000000-0000-7000-8000-000000000001';

    const created = await createGate(dataRoot, target, {
      requestId: approvalId,
      workspaceId: WORKSPACE_ID,
      threadId: THREAD_ID,
      raisingTurnId: TURN_ID,
      requestItemId: ITEM_ID,
      kind: 'approval',
      requesterKind: 'person',
      responsibleUserId: OWNER_USER_ID,
      approval: {
        kind: 'permission',
        title: 'Approve workspace action',
        description: 'Confirm governed action execution.',
      },
    });
    expect(created.state).toBe('pending');
    expect(created.workerThreadExecuted).toBe(true);

    const approved = await ops['approval.respond'](
      {
        approvalRequestId: approvalId,
        workspaceId: WORKSPACE_ID,
        threadId: THREAD_ID,
        turnId: TURN_ID,
        decision: 'granted',
        requestId: 'req-approve-1',
      },
      { actor: makeActor(OWNER_USER_ID) } as never
    );
    expect(approved.id).toBe(approvalId);
    expect(approved.status).toBe('granted');
    expect(approved.resolvedAt).not.toBeNull();

    // Terminal immutability: trying to deny an already Approved Gate fails closed via verifyLifecycleGate.
    await expect(
      ops['approval.respond'](
        {
          approvalRequestId: approvalId,
          workspaceId: WORKSPACE_ID,
          threadId: THREAD_ID,
          turnId: TURN_ID,
          decision: 'denied',
          requestId: 'req-deny-after-approve',
        },
        { actor: makeActor(OWNER_USER_ID) } as never
      )
    ).rejects.toMatchObject({
      code: 'pending_request_already_decided',
      status: 409,
    });

    // Verify durable lifecycle_original_commits + audit_events rows written atomically.
    const checkDb = new Database(dbPath, { readonly: true });
    try {
      const commitRow = checkDb
        .prepare(
          `SELECT owner_module AS ownerModule, object_name AS objectName, edge_id AS edgeId, committed_state AS committedState
           FROM lifecycle_original_commits WHERE edge_id = 'G_1' AND request_id = 'req-approve-1'`
        )
        .get() as Record<string, unknown> | undefined;
      expect(commitRow).toEqual({
        ownerModule: 'History',
        objectName: 'Gate',
        edgeId: 'G_1',
        committedState: 'Approved',
      });
      const auditRow = checkDb
        .prepare(
          `SELECT category, action, outcome FROM audit_events WHERE action = 'gate.respond' AND request_id = ?`
        )
        .get(approvalId) as Record<string, unknown> | undefined;
      expect(auditRow).toEqual({
        category: 'approval',
        action: 'gate.respond',
        outcome: 'succeeded',
      });
    } finally {
      checkDb.close();
    }
  });

  it('enforces live membership authority and scope checks fail-closed before commit (A-POL-65, A-PRT-54)', async () => {
    const { dataRoot, target, ops } = createGateWorkspaceFixture();
    const approvalId = 'ap_00000000-0000-7000-8000-000000000002';

    await createGate(dataRoot, target, {
      requestId: approvalId,
      workspaceId: WORKSPACE_ID,
      threadId: THREAD_ID,
      raisingTurnId: TURN_ID,
      requestItemId: ITEM_ID,
      kind: 'approval',
      requesterKind: 'person',
      responsibleUserId: OWNER_USER_ID,
      approval: {
        kind: 'destructive-action',
        title: 'Delete deployment state',
        description: 'Confirm destructive operation.',
      },
    });

    // Non-member actor is refused with 403 and leaves Gate Pending.
    await expect(
      ops['approval.respond'](
        {
          approvalRequestId: approvalId,
          workspaceId: WORKSPACE_ID,
          threadId: THREAD_ID,
          turnId: TURN_ID,
          decision: 'granted',
          requestId: 'req-outsider',
        },
        { actor: makeActor(OUTSIDER_USER_ID) } as never
      )
    ).rejects.toMatchObject({
      code: 'workspace_access_denied',
      status: 403,
    });

    // Wrong thread scope is refused with 400 and leaves Gate Pending.
    await expect(
      ops['approval.respond'](
        {
          approvalRequestId: approvalId,
          workspaceId: WORKSPACE_ID,
          threadId: 'th_00000000-0000-7000-8000-000000000099',
          turnId: TURN_ID,
          decision: 'granted',
          requestId: 'req-wrong-thread',
        },
        { actor: makeActor(OWNER_USER_ID) } as never
      )
    ).rejects.toMatchObject({
      code: 'invalid_request',
      status: 400,
    });

    const stillPending = await getGate(dataRoot, target, approvalId);
    expect(stillPending?.state).toBe('pending');
  });

  it('enforces atomic idempotency replay and 409 input conflict across worker restart (A-PRT-102, A-PRT-103, A-FLT-57)', async () => {
    const { dataRoot, target, ops } = createGateWorkspaceFixture();
    const approvalId = 'ap_00000000-0000-7000-8000-000000000003';

    await createGate(dataRoot, target, {
      requestId: approvalId,
      workspaceId: WORKSPACE_ID,
      threadId: THREAD_ID,
      raisingTurnId: TURN_ID,
      requestItemId: ITEM_ID,
      kind: 'approval',
      requesterKind: 'person',
      responsibleUserId: OWNER_USER_ID,
      approval: {
        kind: 'permission',
        title: 'Run tool',
        description: 'Confirm tool execution.',
      },
    });

    const first = await ops['approval.respond'](
      {
        approvalRequestId: approvalId,
        workspaceId: WORKSPACE_ID,
        threadId: THREAD_ID,
        turnId: TURN_ID,
        decision: 'denied',
        requestId: 'req-idempotent-1',
      },
      { actor: makeActor(OWNER_USER_ID) } as never
    );
    expect(first.status).toBe('denied');

    // Full worker shutdown to simulate process restart (A-FLT-57).
    await shutdownAllCoreStorageClients();

    // Identical retry replays the exact stored decision without error.
    const replay = await ops['approval.respond'](
      {
        approvalRequestId: approvalId,
        workspaceId: WORKSPACE_ID,
        threadId: THREAD_ID,
        turnId: TURN_ID,
        decision: 'denied',
        requestId: 'req-idempotent-1',
      },
      { actor: makeActor(OWNER_USER_ID) } as never
    );
    expect(replay).toEqual(first);

    // Same requestId with different decision fails closed with 409 idempotency_key_conflict.
    await expect(
      ops['approval.respond'](
        {
          approvalRequestId: approvalId,
          workspaceId: WORKSPACE_ID,
          threadId: THREAD_ID,
          turnId: TURN_ID,
          decision: 'granted',
          requestId: 'req-idempotent-1',
        },
        { actor: makeActor(OWNER_USER_ID) } as never
      )
    ).rejects.toMatchObject({
      code: 'idempotency_key_conflict',
      status: 409,
    });
  });

  it('commits question.answer (G_1) and pending-request.withdraw (G_2) and keeps Main loop p99 <= 20 ms', async () => {
    const { dataRoot, target, ops } = createGateWorkspaceFixture();
    const questionId = 'pr_00000000-0000-7000-8000-000000000004';
    const withdrawId = 'ap_00000000-0000-7000-8000-000000000005';

    const monitor = monitorEventLoopDelay({ resolution: 1 });
    monitor.enable();
    try {
      await createGate(dataRoot, target, {
        requestId: questionId,
        workspaceId: WORKSPACE_ID,
        threadId: THREAD_ID,
        raisingTurnId: TURN_ID,
        requestItemId: ITEM_ID,
        kind: 'user-input',
        requesterKind: 'worker',
        responsibleUserId: OWNER_USER_ID,
        questions: [{ id: 'q1', prompt: 'Proceed?' }],
      });
      await createGate(dataRoot, target, {
        requestId: withdrawId,
        workspaceId: WORKSPACE_ID,
        threadId: THREAD_ID,
        raisingTurnId: TURN_ID,
        requestItemId: ITEM_ID,
        kind: 'approval',
        requesterKind: 'person',
        responsibleUserId: OWNER_USER_ID,
        approval: {
          kind: 'permission',
          title: 'Withdrawable gate',
          description: 'May be withdrawn.',
        },
      });

      const answered = await ops['question.answer'](
        {
          userInputRequestId: questionId,
          workspaceId: WORKSPACE_ID,
          threadId: THREAD_ID,
          answers: { q1: 'yes' },
          requestId: 'req-answer-1',
        },
        { actor: makeActor(OWNER_USER_ID) } as never
      );
      expect(answered).toEqual({
        requestId: questionId,
        workspaceId: WORKSPACE_ID,
        threadId: THREAD_ID,
        state: 'resolved',
        resolution: 'answered',
        ending: null,
      });

      const withdrawn = await ops['pending-request.withdraw'](
        {
          pendingRequestId: withdrawId,
          workspaceId: WORKSPACE_ID,
          threadId: THREAD_ID,
          requestId: 'req-withdraw-1',
        },
        { actor: makeActor(OWNER_USER_ID) } as never
      );
      expect(withdrawn).toEqual({
        requestId: withdrawId,
        workspaceId: WORKSPACE_ID,
        threadId: THREAD_ID,
        state: 'ended',
        resolution: 'denied',
        ending: 'withdrawn',
      });

      const listed = await listGates(dataRoot, target, WORKSPACE_ID, THREAD_ID);
      expect(listed.map((g) => g.requestId)).toEqual([questionId, withdrawId]);
    } finally {
      monitor.disable();
    }
    const p99Ms = monitor.percentile(99) / 1_000_000;
    expect(p99Ms).toBeLessThanOrEqual(20);
  });
});
