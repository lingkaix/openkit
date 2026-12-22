/**
 * End-to-end proof of the CLEAN-BASE-1222 shared off-Main storage path against all six
 * CR-STORAGE-INV-1222 invariants (`design-storage-invariants-1222.md`) and all four cut-order
 * checks (`gaps-storage-invariants-1222.md`), proved on `Gate` (Pending -> Approved | Denied).
 *
 * - Block 1: Composed public Hono HTTP JSON routes (`approval.respond`, `question.answer`,
 *   `pending-request.withdraw`) observing Gate and bound parent Turn via public History reads.
 * - Cut-Order Check 1 (Invariant 1): Stale generation 7 held across switch to generation 8
 *   (cold & cached paths, zero mutation to either file), unsupported journal refusal BEFORE
 *   modification, normal drained close without WAL/SHM sidecars, and visible failed-close refusal.
 * - Cut-Order Check 2 (Invariants 3 & 6): Forced abort after audit, async/deferred audit refusal,
 *   early COMMIT / PRAGMA / ATTACH refusal, write-through-read refusal, worker stop between commit
 *   and reply (`unknown`), post-commit reply serialization failure (`unknown`), pre-commit
 *   non-cloneable rollback, and end-to-end monotonic deadlines.
 * - Cut-Order Check 3 (Invariants 2, 4, 5): Mismatched subject rejected before open, zero-row
 *   lifecycle edge rejected, state change via fact write rejected, each required evidence table
 *   removed separately (`idempotency_requests`, `lifecycle_original_commits`), exact replay from
 *   current owner, conflict, expired receipt with prior effect (`recovery_required`), and zero
 *   secrets / response snapshots in receipts or diagnostics.
 * - Cut-Order Check 4 (Before owner rollout): Representative load across all 4 envelope kinds
 *   (`open`, `close`, `write`, `read`), zero SQLite on Main, and p99 <= 20 ms AND p99.9 <= 50 ms.
 */

import { randomUUID } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { MessageChannel, type MessagePort, Worker } from 'node:worker_threads';
import { operationHttpPath, PENDING_REQUEST_OPERATION_DEFINITIONS } from '@openkit/app-api-schemas';
import { allocateEntityId, LifecycleGateError } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { Hono } from 'hono';
import { afterEach, describe, expect, it } from 'vitest';
import type { Actor } from './auth/identity.js';
import { registerAppApiRoute } from './openapi.js';
import { OperationError, projectOperationError } from './operation-error.js';
import { createPendingRequestOperationImplementations } from './pending-request-operations.js';
import {
  createGate,
  expireGate,
  type GateActorAuthority,
  type GateReadCaller,
  getGate,
  listGates,
  readGateLineage,
  readGateParentTurn,
  respondGate,
  workspaceStorageTarget,
} from './runtime/gate.js';
import { ControlStoreBusyError, controlStoreFor } from './storage/control-store.js';
import { ControlStoreWorkerError } from './storage/control-store-worker-error.js';
import {
  CoreStorageClient,
  getCoreStorageClient,
  shutdownAllCoreStorageClients,
} from './storage/core-write-entry.js';
import {
  createStorageOperationRegistry,
  defineOwnerStorageOperations,
  executeRegisteredStorageRead,
  executeRegisteredStorageWrite,
  prepareRegisteredStorageRequest,
  serializeStorageError,
} from './storage/core-write-operation-table.js';
import { coreDbPath, workspaceGenerationPath } from './storage/fs-layout.js';
import { runLifecycleTransition, runObjectFactWrite } from './storage/lifecycle-commit-p03.js';
import { type StorageWorkerReply, wireStorageWorker } from './storage/storage-worker.js';

const WORKSPACE_ID = 'ws_00000000-0000-7000-8000-000000000011';
const OTHER_WORKSPACE_ID = 'ws_00000000-0000-7000-8000-000000000099';
const THREAD_ID = 'th_00000000-0000-7000-8000-000000000011';
const OWNER_USER_ID = 'usr_00000000-0000-7000-8000-000000000001';
const SECOND_MEMBER_USER_ID = 'usr_00000000-0000-7000-8000-000000000002';
const ADMIN_USER_ID = 'usr_00000000-0000-7000-8000-000000000003';
const OUTSIDER_USER_ID = 'usr_00000000-0000-7000-8000-000000000004';

const WORKSPACE_BASELINE_SQL = readFileSync(
  fileURLToPath(new URL('../drizzle/workspace/0000_baseline.sql', import.meta.url)),
  'utf8'
);
const CORE_BASELINE_SQL = readFileSync(
  fileURLToPath(new URL('../drizzle/core/0000_baseline.sql', import.meta.url)),
  'utf8'
);

const tempRoots: string[] = [];

function relativeIso(offsetMs: number, baseMs = Date.now()): string {
  return new Date(baseMs + offsetMs).toISOString();
}

function makeActor(
  userId: string,
  options: { readonly admin?: boolean; readonly kind?: Actor['kind'] } = {}
): Actor {
  if (options.admin) {
    return {
      userId,
      kind: 'token',
      tokenId: 'tok_admin_1',
      tokenScope: 'server-admin',
    };
  }
  return {
    userId,
    kind: options.kind ?? 'session',
    sessionId: `auth_${userId}`,
  };
}

function makeReadCaller(
  actorId: string,
  options: { readonly admin?: boolean; readonly policyPermits?: boolean } = {}
): GateReadCaller {
  return {
    actorId,
    actorAuthority: {
      isDeploymentAdministrator: options.admin === true,
      policyPermits: options.policyPermits !== false,
      policyVersionId: 'pol_v1',
    },
  };
}

const OWNER_CALLER = makeReadCaller(OWNER_USER_ID);
const SECOND_MEMBER_CALLER = makeReadCaller(SECOND_MEMBER_USER_ID);
const OUTSIDER_CALLER = makeReadCaller(OUTSIDER_USER_ID);

function initializeCoreSqlite(
  dataRoot: string,
  workspaceId: string,
  activeGeneration: number
): string {
  const path = coreDbPath(dataRoot);
  mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path);
  try {
    for (const stmt of CORE_BASELINE_SQL.split('--> statement-breakpoint')) {
      const trimmed = stmt.trim();
      if (trimmed.length > 0) db.exec(trimmed);
    }
    const now = relativeIso(0);
    db.prepare(`INSERT INTO users (id, display_name, email) VALUES (?, ?, ?)`).run(
      OWNER_USER_ID,
      'Owner',
      'owner@example.test'
    );
    db.prepare(
      `INSERT INTO workspace_registry (
         workspace_id, owner_user_id, status, lifecycle_state, active_db_generation,
         delete_after, revision, created_at, updated_at
       ) VALUES (?, ?, 'active', 'active', ?, 0, 1, ?, ?)`
    ).run(workspaceId, OWNER_USER_ID, activeGeneration, now, now);
  } finally {
    db.close();
  }
  return path;
}

function initializeWorkspaceSqlite(
  dbPath: string,
  initialTurnIds: readonly string[],
  workspaceId = WORKSPACE_ID
): void {
  mkdirSync(dirname(dbPath), { recursive: true });
  const setupDb = new Database(dbPath);
  try {
    for (const stmt of WORKSPACE_BASELINE_SQL.split('--> statement-breakpoint')) {
      const trimmed = stmt.trim();
      if (trimmed.length > 0) setupDb.exec(trimmed);
    }
    const nowMs = Date.now();
    const now = relativeIso(0, nowMs);
    const turnDeadline = relativeIso(24 * 60 * 60 * 1000, nowMs);
    setupDb
      .prepare(
        `INSERT INTO control_workspaces (id, schema_version, revision, record_json)
         VALUES (?, 1, 1, ?)`
      )
      .run(
        workspaceId,
        JSON.stringify({ id: workspaceId, name: 'Test Workspace', createdAt: now })
      );
    setupDb
      .prepare(
        `INSERT INTO control_threads (id, workspace_id, status, schema_version, revision, record_json)
         VALUES (?, ?, 'active', 1, 1, ?)`
      )
      .run(THREAD_ID, workspaceId, JSON.stringify({ id: THREAD_ID, workspaceId, createdAt: now }));
    for (const turnId of initialTurnIds) {
      setupDb
        .prepare(
          `INSERT INTO control_turns (id, thread_id, status, schema_version, revision, record_json)
           VALUES (?, ?, 'Running', 1, 1, ?)`
        )
        .run(
          turnId,
          THREAD_ID,
          JSON.stringify({
            id: turnId,
            threadId: THREAD_ID,
            startedAt: now,
            deadlineAt: turnDeadline,
          })
        );
    }
    const insertMember = setupDb.prepare(
      `INSERT INTO workspace_members (
         workspace_id, user_id, status, joined_at, created_at, updated_at
       ) VALUES (?, ?, 'active', ?, ?, ?)`
    );
    insertMember.run(workspaceId, OWNER_USER_ID, now, now, now);
    insertMember.run(workspaceId, SECOND_MEMBER_USER_ID, now, now, now);
  } finally {
    setupDb.close();
  }
}

interface PublicGateFixture {
  readonly dataRoot: string;
  readonly dbPath: string;
  readonly generation: number;
  readonly turnId: string;
  readonly target: ReturnType<typeof workspaceStorageTarget>;
  readonly state: {
    policyPermits: boolean;
    policyVersionId: string;
    adminUserIds: Set<string>;
    selectedGeneration: number;
    selectedDbPath: string;
  };
  readonly postOperation: (
    opId: keyof typeof PENDING_REQUEST_OPERATION_DEFINITIONS,
    input: {
      readonly actor: Actor;
      readonly requestId: string;
      readonly body: Record<string, unknown>;
    }
  ) => Promise<{
    readonly status: number;
    readonly cacheControl: string | null;
    readonly json: Record<string, unknown>;
  }>;
  readonly insertFreshRunningTurn: (turnId?: string) => string;
}

function createPublicGateFixture(
  options: { readonly generation?: number; readonly withCore?: boolean } = {}
): PublicGateFixture {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-gate-shape-'));
  tempRoots.push(dataRoot);
  const workspaceRoot = join(dataRoot, 'workspaces', WORKSPACE_ID);
  const generation = options.generation ?? 1;
  const dbPath = workspaceGenerationPath(workspaceRoot, WORKSPACE_ID, generation);
  const turnId = allocateEntityId('tu');
  if (options.withCore !== false) {
    initializeCoreSqlite(dataRoot, WORKSPACE_ID, generation);
  }
  initializeWorkspaceSqlite(dbPath, [turnId]);

  const state = {
    policyPermits: true,
    policyVersionId: 'pol_v1',
    adminUserIds: new Set<string>([ADMIN_USER_ID]),
    selectedGeneration: generation,
    selectedDbPath: dbPath,
  };

  const resolveWorkspaceTarget = (wsId: string) => {
    if (wsId !== WORKSPACE_ID) {
      throw new OperationError('workspace_access_denied', 'Workspace access denied.', 403);
    }
    return workspaceStorageTarget(wsId, state.selectedDbPath, state.selectedGeneration);
  };

  const evaluateActorAuthority = ({ actor }: { readonly actor: Actor }): GateActorAuthority => ({
    isDeploymentAdministrator:
      actor.kind === 'token' &&
      actor.tokenScope === 'server-admin' &&
      state.adminUserIds.has(actor.userId),
    policyPermits: state.policyPermits,
    policyVersionId: state.policyVersionId,
  });

  const implementations = createPendingRequestOperationImplementations({
    dataRoot,
    resolveWorkspaceTarget,
    evaluateActorAuthority,
  });

  type RouteVars = { Variables: { actor: Actor } };
  const app = new Hono<RouteVars>();
  let currentActor: Actor = makeActor(OWNER_USER_ID);
  app.use('*', async (c, next) => {
    c.set('actor', currentActor);
    await next();
  });

  for (const opId of Object.keys(
    PENDING_REQUEST_OPERATION_DEFINITIONS
  ) as (keyof typeof PENDING_REQUEST_OPERATION_DEFINITIONS)[]) {
    const definition = PENDING_REQUEST_OPERATION_DEFINITIONS[opId];
    registerAppApiRoute(app, opId, async (c) => {
      c.res.headers.set('Cache-Control', 'no-store');
      try {
        const rawBody = (await c.req.json()) as Record<string, unknown>;
        const headerRequestId = c.req.header('x-openkit-request-id');
        if (Object.hasOwn(rawBody, 'requestId') && rawBody.requestId !== headerRequestId) {
          throw new OperationError(
            'bound_input_conflict',
            'Request identity conflicts with its header.',
            403
          );
        }
        const parsed = definition.inputSchema.safeParse({
          ...rawBody,
          requestId: headerRequestId,
        });
        if (!parsed.success) {
          throw new OperationError('invalid_request', 'Invalid operation input.', 400);
        }
        const actor = c.get('actor');
        const impl = implementations[opId] as (
          input: unknown,
          ctx: { actor: Actor }
        ) => Promise<unknown>;
        const rawOutput = await impl(parsed.data, { actor });
        const validatedOutput = definition.outputSchema.parse(rawOutput);
        return c.json(validatedOutput, definition.successStatus);
      } catch (error) {
        const projected = projectOperationError(error);
        if (projected) {
          return c.json(
            { error: { code: projected.code, message: projected.message } },
            projected.status as 400
          );
        }
        return c.json({ error: { code: 'internal_error', message: 'Internal error.' } }, 500);
      }
    });
  }

  const target = workspaceStorageTarget(WORKSPACE_ID, dbPath, generation);

  return {
    dataRoot,
    dbPath,
    generation,
    turnId,
    target,
    state,
    postOperation: async (opId, { actor, requestId, body }) => {
      currentActor = actor;
      const response = await app.request(operationHttpPath(opId), {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-openkit-request-id': requestId,
        },
        body: JSON.stringify(body),
      });
      return {
        status: response.status,
        cacheControl: response.headers.get('cache-control'),
        json: (await response.json()) as Record<string, unknown>,
      };
    },
    insertFreshRunningTurn: (newTurnId = allocateEntityId('tu')) => {
      const sqlite = new Database(dbPath);
      try {
        const nowMs = Date.now();
        sqlite
          .prepare(
            `UPDATE control_turns
             SET status = 'Completed', revision = revision + 1
             WHERE thread_id = ? AND status IN ('Queued', 'Running', 'Waiting', 'Cancelling')`
          )
          .run(THREAD_ID);
        sqlite
          .prepare(
            `INSERT INTO control_turns (id, thread_id, status, schema_version, revision, record_json)
             VALUES (?, ?, 'Running', 1, 1, ?)`
          )
          .run(
            newTurnId,
            THREAD_ID,
            JSON.stringify({
              id: newTurnId,
              threadId: THREAD_ID,
              startedAt: relativeIso(0, nowMs),
              deadlineAt: relativeIso(24 * 60 * 60 * 1000, nowMs),
            })
          );
      } finally {
        sqlite.close();
      }
      return newTurnId;
    },
  };
}

afterEach(async () => {
  await shutdownAllCoreStorageClients();
  for (const dir of tempRoots.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Block 1: Composed Public Operation Route & Public Owner Observations
// ---------------------------------------------------------------------------

describe('Gate public operation contract on the one off-Main shape', () => {
  it('commits G_1 with T4/T5 parent transitions, request/decision Items, truthful claim, and terminal immutability', async () => {
    const fixture = createPublicGateFixture();
    const approvalId = allocateEntityId('ar');
    const requestItemId = allocateEntityId('it');
    const nowMs = Date.now();
    const expiresAt = relativeIso(12 * 60 * 60 * 1000, nowMs);

    const created = await createGate(fixture.dataRoot, fixture.target, {
      requestId: approvalId,
      workspaceId: WORKSPACE_ID,
      threadId: THREAD_ID,
      raisingTurnId: fixture.turnId,
      requestItemId,
      kind: 'approval',
      requesterKind: 'person',
      responsibleUserId: OWNER_USER_ID,
      expectedGeneration: fixture.generation,
      expectedTurnRevision: 1,
      toolName: 'workspace.exec',
      approval: {
        kind: 'permission',
        title: 'Approve governed action',
        description: 'Confirm governed tool execution.',
      },
      now: relativeIso(0, nowMs),
      expiresAt,
    });
    expect(created.state).toBe('pending');
    expect(created.claim).toBe('unclaimed');
    expect(created.disposition).toBeNull();
    expect(created.expiresAt).toBe(expiresAt);

    const waitingTurn = await readGateParentTurn(fixture.dataRoot, fixture.target, {
      workspaceId: WORKSPACE_ID,
      threadId: THREAD_ID,
      turnId: fixture.turnId,
      caller: OWNER_CALLER,
    });
    expect(waitingTurn?.status).toBe('Waiting');
    expect(waitingTurn?.revision).toBe(2);
    expect(waitingTurn?.items.map((item) => item.type)).toEqual(['approval-request']);

    const approveRes = await fixture.postOperation('approval.respond', {
      actor: makeActor(OWNER_USER_ID),
      requestId: '11111111-1111-4111-8111-111111111111',
      body: {
        approvalRequestId: approvalId,
        workspaceId: WORKSPACE_ID,
        threadId: THREAD_ID,
        turnId: fixture.turnId,
        decision: 'granted',
      },
    });
    expect(approveRes.status).toBe(200);
    expect(approveRes.cacheControl).toBe('no-store');
    expect(approveRes.json.id).toBe(approvalId);
    expect(approveRes.json.status).toBe('granted');
    expect(approveRes.json.resolvedAt).not.toBeNull();

    const decidedGate = await getGate(fixture.dataRoot, fixture.target, approvalId, OWNER_CALLER);
    expect(decidedGate?.state).toBe('resolved');
    expect(decidedGate?.resolution).toBe('granted');
    expect(decidedGate?.claim).toBe('claimed');
    expect(decidedGate?.disposition).toBeNull();

    const resumedTurn = await readGateParentTurn(fixture.dataRoot, fixture.target, {
      workspaceId: WORKSPACE_ID,
      threadId: THREAD_ID,
      turnId: fixture.turnId,
      caller: OWNER_CALLER,
    });
    expect(resumedTurn?.status).toBe('Queued');
    expect(resumedTurn?.revision).toBe(3);
    expect(resumedTurn?.items.map((item) => item.type)).toEqual([
      'approval-request',
      'approval-decision',
    ]);

    const secondDecision = await fixture.postOperation('approval.respond', {
      actor: makeActor(OWNER_USER_ID),
      requestId: '22222222-2222-4222-8222-222222222222',
      body: {
        approvalRequestId: approvalId,
        workspaceId: WORKSPACE_ID,
        threadId: THREAD_ID,
        turnId: fixture.turnId,
        decision: 'denied',
      },
    });
    expect(secondDecision.status).toBe(409);
    expect((secondDecision.json.error as Record<string, unknown>).code).toBe(
      'pending_request_already_decided'
    );
  });

  it('refuses active ineligible ordinary member, non-member, and policy denial; allows verified deployment admin denial', async () => {
    const fixture = createPublicGateFixture();
    const approvalId = allocateEntityId('ar');

    await createGate(fixture.dataRoot, fixture.target, {
      requestId: approvalId,
      workspaceId: WORKSPACE_ID,
      threadId: THREAD_ID,
      raisingTurnId: fixture.turnId,
      requestItemId: allocateEntityId('it'),
      kind: 'approval',
      requesterKind: 'person',
      responsibleUserId: OWNER_USER_ID,
      expectedGeneration: fixture.generation,
      expectedTurnRevision: 1,
      approval: {
        kind: 'destructive-action',
        title: 'Delete deployment volume',
        description: 'Sensitive owner-only approval.',
      },
    });

    const secondMemberAttempt = await fixture.postOperation('approval.respond', {
      actor: makeActor(SECOND_MEMBER_USER_ID),
      requestId: '33333333-3333-4333-8333-333333333331',
      body: {
        approvalRequestId: approvalId,
        workspaceId: WORKSPACE_ID,
        threadId: THREAD_ID,
        turnId: fixture.turnId,
        decision: 'granted',
      },
    });
    expect(secondMemberAttempt.status).toBe(403);
    expect((secondMemberAttempt.json.error as Record<string, unknown>).code).toBe(
      'workspace_access_denied'
    );

    const outsiderAttempt = await fixture.postOperation('approval.respond', {
      actor: makeActor(OUTSIDER_USER_ID),
      requestId: '33333333-3333-4333-8333-333333333332',
      body: {
        approvalRequestId: approvalId,
        workspaceId: WORKSPACE_ID,
        threadId: THREAD_ID,
        turnId: fixture.turnId,
        decision: 'granted',
      },
    });
    expect(outsiderAttempt.status).toBe(403);

    fixture.state.policyPermits = false;
    const policyDenied = await fixture.postOperation('approval.respond', {
      actor: makeActor(OWNER_USER_ID),
      requestId: '33333333-3333-4333-8333-333333333333',
      body: {
        approvalRequestId: approvalId,
        workspaceId: WORKSPACE_ID,
        threadId: THREAD_ID,
        turnId: fixture.turnId,
        decision: 'granted',
      },
    });
    expect(policyDenied.status).toBe(403);
    fixture.state.policyPermits = true;

    const adminDeny = await fixture.postOperation('approval.respond', {
      actor: makeActor(ADMIN_USER_ID, { admin: true }),
      requestId: '33333333-3333-4333-8333-333333333334',
      body: {
        approvalRequestId: approvalId,
        workspaceId: WORKSPACE_ID,
        threadId: THREAD_ID,
        turnId: fixture.turnId,
        decision: 'denied',
      },
    });
    expect(adminDeny.status).toBe(200);
    expect(adminDeny.json.status).toBe('denied');
    expect(
      (await getGate(fixture.dataRoot, fixture.target, approvalId, OWNER_CALLER))?.disposition
    ).toBe('denied-not-executed');
  });

  it('proves question.answer, pending-request.withdraw, gate.expire, stale version refusal, and expiry refusal', async () => {
    const fixture = createPublicGateFixture();

    const questionId = `pr_${randomUUID()}`;
    await createGate(fixture.dataRoot, fixture.target, {
      requestId: questionId,
      workspaceId: WORKSPACE_ID,
      threadId: THREAD_ID,
      raisingTurnId: fixture.turnId,
      requestItemId: allocateEntityId('it'),
      kind: 'user-input',
      requesterKind: 'worker',
      responsibleUserId: OWNER_USER_ID,
      expectedGeneration: fixture.generation,
      expectedTurnRevision: 1,
      questions: [{ id: 'q1', prompt: 'Proceed?' }],
    });
    const answerRes = await fixture.postOperation('question.answer', {
      actor: makeActor(OWNER_USER_ID),
      requestId: '55555555-5555-4555-8555-555555555551',
      body: {
        userInputRequestId: questionId,
        workspaceId: WORKSPACE_ID,
        threadId: THREAD_ID,
        answers: { q1: ['yes'] },
      },
    });
    expect(answerRes.status).toBe(200);
    expect(answerRes.json).toEqual({
      requestId: questionId,
      workspaceId: WORKSPACE_ID,
      threadId: THREAD_ID,
      state: 'resolved',
      resolution: 'answered',
      ending: null,
    });

    const withdrawTurnId = fixture.insertFreshRunningTurn();
    const withdrawId = allocateEntityId('ar');
    await createGate(fixture.dataRoot, fixture.target, {
      requestId: withdrawId,
      workspaceId: WORKSPACE_ID,
      threadId: THREAD_ID,
      raisingTurnId: withdrawTurnId,
      requestItemId: allocateEntityId('it'),
      kind: 'approval',
      requesterKind: 'person',
      responsibleUserId: OWNER_USER_ID,
      expectedGeneration: fixture.generation,
      expectedTurnRevision: 1,
      approval: {
        kind: 'permission',
        title: 'Withdrawable gate',
        description: 'Withdraw cancels waiting turn.',
      },
    });
    const withdrawRes = await fixture.postOperation('pending-request.withdraw', {
      actor: makeActor(OWNER_USER_ID),
      requestId: '55555555-5555-4555-8555-555555555552',
      body: {
        pendingRequestId: withdrawId,
        workspaceId: WORKSPACE_ID,
        threadId: THREAD_ID,
      },
    });
    expect(withdrawRes.status).toBe(200);
    expect(withdrawRes.json.ending).toBe('withdrawn');

    const expiryTurnId = fixture.insertFreshRunningTurn();
    const expiringId = allocateEntityId('ar');
    const baseMs = Date.now();
    const createdExpiring = await createGate(fixture.dataRoot, fixture.target, {
      requestId: expiringId,
      workspaceId: WORKSPACE_ID,
      threadId: THREAD_ID,
      raisingTurnId: expiryTurnId,
      requestItemId: allocateEntityId('it'),
      kind: 'approval',
      requesterKind: 'person',
      responsibleUserId: OWNER_USER_ID,
      expectedGeneration: fixture.generation,
      expectedTurnRevision: 1,
      approval: {
        kind: 'permission',
        title: 'Expiring gate',
        description: 'Must not approve after expiry.',
      },
      now: relativeIso(-60_000, baseMs),
      expiresAt: relativeIso(60_000, baseMs),
    });

    await expect(
      respondGate(fixture.dataRoot, fixture.target, {
        approvalRequestId: expiringId,
        workspaceId: WORKSPACE_ID,
        threadId: THREAD_ID,
        turnId: expiryTurnId,
        decision: 'granted',
        actorId: OWNER_USER_ID,
        actorAuthority: {
          isDeploymentAdministrator: false,
          policyPermits: true,
          policyVersionId: 'pol_v1',
        },
        requestId: '55555555-5555-4555-8555-555555555553',
        expectedUpdatedAt: '2020-01-01T00:00:00.000Z',
        expectedGeneration: fixture.generation,
        expectedTurnRevision: 2,
        now: relativeIso(0, baseMs),
      })
    ).rejects.toMatchObject({ code: 'pending_request_conflict', status: 409 });

    await expect(
      respondGate(fixture.dataRoot, fixture.target, {
        approvalRequestId: expiringId,
        workspaceId: WORKSPACE_ID,
        threadId: THREAD_ID,
        turnId: expiryTurnId,
        decision: 'granted',
        actorId: OWNER_USER_ID,
        actorAuthority: {
          isDeploymentAdministrator: false,
          policyPermits: true,
          policyVersionId: 'pol_v1',
        },
        requestId: '55555555-5555-4555-8555-555555555555',
        expectedUpdatedAt: createdExpiring.updatedAt,
        expectedGeneration: fixture.generation,
        expectedTurnRevision: 2,
        now: relativeIso(120_000, baseMs),
      })
    ).rejects.toMatchObject({ code: 'pending_request_expired', status: 409 });

    const expired = await expireGate(fixture.dataRoot, fixture.target, {
      pendingRequestId: expiringId,
      workspaceId: WORKSPACE_ID,
      threadId: THREAD_ID,
      expectedUpdatedAt: createdExpiring.updatedAt,
      expectedGeneration: fixture.generation,
      expectedTurnRevision: 2,
      now: relativeIso(120_000, baseMs),
    });
    expect(expired.state).toBe('ended');
    expect(expired.ending).toBe('invalidated');
    const listed = await listGates(
      fixture.dataRoot,
      fixture.target,
      WORKSPACE_ID,
      OWNER_CALLER,
      THREAD_ID
    );
    expect(listed.length).toBe(3);
  });
});

// ---------------------------------------------------------------------------
// Cut-Order Check 1: Selection, Disk Admission & Drained Close (Invariant 1)
// ---------------------------------------------------------------------------

describe('Cut-Order Check 1 — Selection, disk admission, and clean close (Invariant 1)', () => {
  it('refuses a held generation-7 call across a switch to generation 8 on both cold and cached paths with zero change to either file', async () => {
    const fixture = createPublicGateFixture({ generation: 7, withCore: true });
    const approvalId = allocateEntityId('ar');
    const created = await createGate(fixture.dataRoot, fixture.target, {
      requestId: approvalId,
      workspaceId: WORKSPACE_ID,
      threadId: THREAD_ID,
      raisingTurnId: fixture.turnId,
      requestItemId: allocateEntityId('it'),
      kind: 'approval',
      requesterKind: 'person',
      responsibleUserId: OWNER_USER_ID,
      expectedGeneration: 7,
      expectedTurnRevision: 1,
      approval: {
        kind: 'permission',
        title: 'Gen 7 Gate',
        description: 'Must not commit on switch.',
      },
    });

    const dbPathGen8 = workspaceGenerationPath(
      join(fixture.dataRoot, 'workspaces', WORKSPACE_ID),
      WORKSPACE_ID,
      8
    );
    const targetGen8 = workspaceStorageTarget(WORKSPACE_ID, dbPathGen8, 8);
    const client = getCoreStorageClient(fixture.dataRoot);

    let heldWrite!: Promise<unknown>;
    let heldRead!: Promise<unknown>;

    // Hold generation 7, copy intact file to generation 8, start gen-7 calls while held,
    // switch authoritative selection in core.sqlite to generation 8, then release the hold.
    await client.withDatabaseHold(
      fixture.target.dbKey,
      async () => {
        copyFileSync(fixture.dbPath, dbPathGen8);

        heldWrite = respondGate(fixture.dataRoot, fixture.target, {
          approvalRequestId: approvalId,
          workspaceId: WORKSPACE_ID,
          threadId: THREAD_ID,
          turnId: fixture.turnId,
          decision: 'granted',
          actorId: OWNER_USER_ID,
          actorAuthority: {
            isDeploymentAdministrator: false,
            policyPermits: true,
            policyVersionId: 'pol_v1',
          },
          requestId: '66666666-6666-4666-8666-666666666601',
          expectedUpdatedAt: created.updatedAt,
          expectedGeneration: 7,
          expectedTurnRevision: 2,
        }).catch((error: unknown) => error);

        heldRead = getGate(fixture.dataRoot, fixture.target, approvalId, OWNER_CALLER).catch(
          (error: unknown) => error
        );

        await new Promise((r) => setTimeout(r, 25));

        const coreDb = new Database(coreDbPath(fixture.dataRoot));
        try {
          coreDb
            .prepare(
              `UPDATE workspace_registry
               SET active_db_generation = 8, revision = revision + 1
               WHERE workspace_id = ?`
            )
            .run(WORKSPACE_ID);
        } finally {
          coreDb.close();
        }
      },
      { closeAndCheckpoint: true }
    );

    // 1. Both held gen-7 write and read MUST be refused before dispatch (never retargeted).
    expect(await heldWrite).toMatchObject({
      name: 'ControlStoreWorkerError',
      code: 'precondition',
      commit: 'not-committed',
    });
    expect(await heldRead).toMatchObject({
      name: 'ControlStoreWorkerError',
      code: 'precondition',
      commit: 'not-committed',
    });

    // 2. Cold path after switch: gen 7 is NOT open in worker -> still MUST refuse!
    await expect(
      getGate(fixture.dataRoot, fixture.target, approvalId, OWNER_CALLER)
    ).rejects.toMatchObject({
      name: 'ControlStoreWorkerError',
      code: 'precondition',
      commit: 'not-committed',
    });
    await expect(client.openDb(fixture.target)).rejects.toMatchObject({
      name: 'ControlStoreWorkerError',
      code: 'precondition',
      commit: 'not-committed',
    });

    // 3. Cached path: open gen 8 (succeeds and is still pending), then retry gen 7 -> MUST refuse!
    expect((await getGate(fixture.dataRoot, targetGen8, approvalId, OWNER_CALLER))?.state).toBe(
      'pending'
    );
    await expect(
      respondGate(fixture.dataRoot, fixture.target, {
        approvalRequestId: approvalId,
        workspaceId: WORKSPACE_ID,
        threadId: THREAD_ID,
        turnId: fixture.turnId,
        decision: 'granted',
        actorId: OWNER_USER_ID,
        actorAuthority: {
          isDeploymentAdministrator: false,
          policyPermits: true,
          policyVersionId: 'pol_v1',
        },
        requestId: '66666666-6666-4666-8666-666666666602',
        expectedUpdatedAt: created.updatedAt,
        expectedGeneration: 7,
        expectedTurnRevision: 2,
      })
    ).rejects.toMatchObject({
      name: 'ControlStoreWorkerError',
      code: 'precondition',
      commit: 'not-committed',
    });

    // 4. Warm cached handle when core.sqlite advances externally to gen 9 -> warm gen 8 MUST refuse!
    const dbPathGen9 = workspaceGenerationPath(
      join(fixture.dataRoot, 'workspaces', WORKSPACE_ID),
      WORKSPACE_ID,
      9
    );
    copyFileSync(dbPathGen8, dbPathGen9);
    const coreDb = new Database(coreDbPath(fixture.dataRoot));
    try {
      coreDb
        .prepare(
          `UPDATE workspace_registry
           SET active_db_generation = 9, revision = revision + 1
           WHERE workspace_id = ?`
        )
        .run(WORKSPACE_ID);
    } finally {
      coreDb.close();
    }
    await expect(
      getGate(fixture.dataRoot, targetGen8, approvalId, OWNER_CALLER)
    ).rejects.toMatchObject({
      name: 'ControlStoreWorkerError',
      code: 'precondition',
      commit: 'not-committed',
    });

    // 5. Persisted-format verification: BOTH gen 7 and gen 8 files remained untouched ('pending').
    for (const file of [fixture.dbPath, dbPathGen8]) {
      const checkDb = new Database(file, { readonly: true });
      try {
        const row = checkDb
          .prepare(`SELECT state FROM pending_requests WHERE request_id = ?`)
          .get(approvalId) as { state: string };
        expect(row.state).toBe('pending');
      } finally {
        checkDb.close();
      }
    }
  });

  it('refuses unsupported journals before any file modification and verifies clean drained close without WAL/SHM sidecars', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-inv1-admit-'));
    tempRoots.push(dataRoot);
    const wsRoot = join(dataRoot, 'workspaces', WORKSPACE_ID);

    // Case A: Predecessor `schema_migrations` ledger -> refused BEFORE writable open or sidecars.
    const coreAdmitPath = initializeCoreSqlite(dataRoot, WORKSPACE_ID, 1);
    const predecessorPath = workspaceGenerationPath(wsRoot, WORKSPACE_ID, 1);
    initializeWorkspaceSqlite(predecessorPath, [allocateEntityId('tu')]);
    const predDb = new Database(predecessorPath);
    try {
      predDb.exec(`CREATE TABLE schema_migrations (version TEXT PRIMARY KEY)`);
      predDb.exec(`INSERT INTO schema_migrations VALUES ('0001_legacy')`);
    } finally {
      predDb.close();
    }
    const beforePredStat = statSync(predecessorPath);
    const predTarget = workspaceStorageTarget(WORKSPACE_ID, predecessorPath, 1);
    await expect(getCoreStorageClient(dataRoot).openDb(predTarget)).rejects.toMatchObject({
      name: 'ControlStoreWorkerError',
      code: 'migration_failed',
      commit: 'not-committed',
    });
    expect(statSync(predecessorPath).size).toBe(beforePredStat.size);
    expect(statSync(predecessorPath).mtimeMs).toBe(beforePredStat.mtimeMs);
    expect(existsSync(`${predecessorPath}-wal`)).toBe(false);
    expect(existsSync(`${predecessorPath}-shm`)).toBe(false);

    // Case B: Unsupported Drizzle journal timestamp -> refused BEFORE writable open or sidecars.
    const advanceCore = new Database(coreAdmitPath);
    try {
      advanceCore
        .prepare(`UPDATE workspace_registry SET active_db_generation = 2 WHERE workspace_id = ?`)
        .run(WORKSPACE_ID);
    } finally {
      advanceCore.close();
    }
    const unsupportedPath = workspaceGenerationPath(wsRoot, WORKSPACE_ID, 2);
    initializeWorkspaceSqlite(unsupportedPath, [allocateEntityId('tu')]);
    const unsupDb = new Database(unsupportedPath);
    try {
      unsupDb.exec(
        `CREATE TABLE __drizzle_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, hash text NOT NULL, created_at numeric)`
      );
      unsupDb.exec(
        `INSERT INTO __drizzle_migrations (hash, created_at) VALUES ('future-hash', 9999999999999)`
      );
    } finally {
      unsupDb.close();
    }
    const beforeUnsupStat = statSync(unsupportedPath);
    const unsupTarget = workspaceStorageTarget(WORKSPACE_ID, unsupportedPath, 2);
    await expect(getCoreStorageClient(dataRoot).openDb(unsupTarget)).rejects.toMatchObject({
      name: 'ControlStoreWorkerError',
      code: 'migration_unsupported_workspace',
      commit: 'not-committed',
    });
    expect(statSync(unsupportedPath).size).toBe(beforeUnsupStat.size);
    expect(statSync(unsupportedPath).mtimeMs).toBe(beforeUnsupStat.mtimeMs);
    expect(existsSync(`${unsupportedPath}-wal`)).toBe(false);
    expect(existsSync(`${unsupportedPath}-shm`)).toBe(false);

    // Case C: Normal drained close verifies zero WAL/SHM sidecars; pinned external reader causes visible failure!
    const cleanFixture = createPublicGateFixture();
    const approvalId = allocateEntityId('ar');
    await createGate(cleanFixture.dataRoot, cleanFixture.target, {
      requestId: approvalId,
      workspaceId: WORKSPACE_ID,
      threadId: THREAD_ID,
      raisingTurnId: cleanFixture.turnId,
      requestItemId: allocateEntityId('it'),
      kind: 'approval',
      requesterKind: 'person',
      responsibleUserId: OWNER_USER_ID,
      expectedGeneration: 1,
      expectedTurnRevision: 1,
      approval: { kind: 'permission', title: 'Clean close', description: 'Verify zero sidecars.' },
    });

    // Pin the WAL with an external reader transaction -> closeDb MUST fail visibly (not pretend success!).
    const pinner = new Database(cleanFixture.dbPath, { readonly: true });
    try {
      pinner.exec('BEGIN');
      pinner.prepare(`SELECT COUNT(*) FROM pending_requests`).get();
      await expect(
        getCoreStorageClient(cleanFixture.dataRoot).closeDb(cleanFixture.target.dbKey)
      ).rejects.toMatchObject({
        name: 'ControlStoreWorkerError',
        code: 'busy',
        commit: 'not-committed',
      });
      pinner.exec('ROLLBACK');
    } finally {
      pinner.close();
    }

    // Reopen and perform normal drained close -> MUST succeed with zero -wal / -shm sidecars!
    expect(
      (await getGate(cleanFixture.dataRoot, cleanFixture.target, approvalId, OWNER_CALLER))?.state
    ).toBe('pending');
    await getCoreStorageClient(cleanFixture.dataRoot).closeDb(cleanFixture.target.dbKey);
    expect(existsSync(`${cleanFixture.dbPath}-wal`)).toBe(false);
    expect(existsSync(`${cleanFixture.dbPath}-shm`)).toBe(false);

    // Verify committed Gate survived cleanly in the main file alone.
    const mainOnly = new Database(cleanFixture.dbPath, { readonly: true });
    try {
      const row = mainOnly
        .prepare(`SELECT state FROM pending_requests WHERE request_id = ?`)
        .get(approvalId) as { state: string };
      expect(row.state).toBe('pending');
    } finally {
      mainOnly.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Cut-Order Check 2: Confinement & Completion (Invariants 3 & 6)
// ---------------------------------------------------------------------------

describe('Cut-Order Check 2 — Confinement and truthful completion (Invariants 3 & 6)', () => {
  it('rolls back completely on audit failure, rejects deferred/async audit, early COMMIT/PRAGMA/ATTACH, and write-through-read', async () => {
    // 1. Forced failure after audit via SQLite trigger -> complete rollback & safe error projection.
    const fixture = createPublicGateFixture();
    const approvalId = allocateEntityId('ar');
    const created = await createGate(fixture.dataRoot, fixture.target, {
      requestId: approvalId,
      workspaceId: WORKSPACE_ID,
      threadId: THREAD_ID,
      raisingTurnId: fixture.turnId,
      requestItemId: allocateEntityId('it'),
      kind: 'approval',
      requesterKind: 'person',
      responsibleUserId: OWNER_USER_ID,
      expectedGeneration: fixture.generation,
      expectedTurnRevision: 1,
      approval: {
        kind: 'permission',
        title: 'Atomic rollback',
        description: 'Must roll back whole.',
      },
    });

    const triggerDb = new Database(fixture.dbPath);
    try {
      triggerDb.exec(
        `CREATE TRIGGER fail_audit_insert AFTER INSERT ON audit_events
         WHEN NEW.action = 'gate.respond'
         BEGIN SELECT RAISE(ABORT, 'SECRET_SQL_VALUE_12345'); END;`
      );
    } finally {
      triggerDb.close();
    }

    const auditErr = await respondGate(fixture.dataRoot, fixture.target, {
      approvalRequestId: approvalId,
      workspaceId: WORKSPACE_ID,
      threadId: THREAD_ID,
      turnId: fixture.turnId,
      decision: 'granted',
      actorId: OWNER_USER_ID,
      actorAuthority: {
        isDeploymentAdministrator: false,
        policyPermits: true,
        policyVersionId: 'pol_v1',
      },
      requestId: '77777777-7777-4777-8777-777777777771',
      expectedUpdatedAt: created.updatedAt,
      expectedGeneration: fixture.generation,
      expectedTurnRevision: 2,
    }).catch((err: unknown) => err);

    expect(auditErr).toMatchObject({
      name: 'ControlStoreWorkerError',
      code: 'constraint',
      commit: 'not-committed',
    });
    // Invariant 2: raw SQL / trigger text MUST NOT leak across the worker error boundary.
    expect(String(auditErr)).not.toContain('SECRET_SQL_VALUE_12345');

    await shutdownAllCoreStorageClients();
    expect((await getGate(fixture.dataRoot, fixture.target, approvalId, OWNER_CALLER))?.state).toBe(
      'pending'
    );
    const turn = await readGateParentTurn(fixture.dataRoot, fixture.target, {
      workspaceId: WORKSPACE_ID,
      threadId: THREAD_ID,
      turnId: fixture.turnId,
      caller: OWNER_CALLER,
    });
    expect(turn?.status).toBe('Waiting');
    expect(turn?.items.map((i) => i.type)).toEqual(['approval-request']);
    const checkAuditRollback = new Database(fixture.dbPath, { readonly: true });
    try {
      const respondAudits = checkAuditRollback
        .prepare(`SELECT COUNT(*) AS n FROM audit_events WHERE action = 'gate.respond'`)
        .get() as { n: number };
      expect(respondAudits.n).toBe(0);
    } finally {
      checkAuditRollback.close();
    }

    // 2. Direct confinement probes: async/deferred audit, early COMMIT/PRAGMA/ATTACH, write-through-read,
    //    and non-cloneable pre-commit result rollback.
    const probeRoot = mkdtempSync(join(tmpdir(), 'openkit-inv3-probe-'));
    tempRoots.push(probeRoot);
    const probeDbPath = workspaceGenerationPath(
      join(probeRoot, 'workspaces', WORKSPACE_ID),
      WORKSPACE_ID,
      1
    );
    const probeTurnId = allocateEntityId('tu');
    initializeWorkspaceSqlite(probeDbPath, [probeTurnId]);

    let deferredAuditError: unknown;
    let deferredAuditPromise: Promise<void> | undefined;

    const confinementBundle = defineOwnerStorageOperations('History', {
      deferredAudit: {
        kind: 'write',
        op: 'probe.deferred-audit',
        families: ['workspace'],
        lifecycleObjects: ['Gate'],
        validateInput: (p) => p as { readonly workspaceId: string; readonly gateId: string },
        bindSubject: (p) => `workspace:${p.workspaceId}`,
        authorize: () => ({ allowed: true, grant: { ok: true } }),
        validateOutput: (v) => v as { readonly ok: boolean },
        receipt: { mode: 'none' },
        handler: (ctx, input) => {
          const { output } = runObjectFactWrite(ctx.tx, {
            kind: 'create',
            object: 'Gate',
            ownerModule: 'History',
            subjectId: input.gateId,
            originalKey: `probe:create:${input.gateId}`,
            committedState: 'Pending',
            load: () => ({
              versionEvidence: { kind: 'initial', existingRowPresent: false },
              liveAuthority: true,
            }),
            apply: (tx) => {
              const nowIso = relativeIso(0);
              tx.run(
                `INSERT INTO pending_requests (
                   request_id, workspace_id, thread_id, raising_turn_id, request_item_id,
                   kind, requester_kind, responsible_user_id, state, claim, delivery,
                   created_at, updated_at, schema_version
                 ) VALUES (?, ?, ?, ?, ?, 'approval', 'person', ?, 'pending', 'unclaimed', 'undelivered', ?, ?, 1)`,
                input.gateId,
                WORKSPACE_ID,
                THREAD_ID,
                probeTurnId,
                allocateEntityId('it'),
                OWNER_USER_ID,
                nowIso,
                nowIso
              );
              tx.run(
                `INSERT INTO control_workspaces (id, schema_version, revision, record_json)
                 VALUES ('ws_deferred_audit_leak', 1, 1, '{}')`
              );
              return { ok: true };
            },
            // Bypass compile-time RejectAsync to prove runtime synchronous boundary + handle expiry!
            audit: ((tx: typeof ctx.tx) => {
              deferredAuditPromise = (async () => {
                await Promise.resolve();
                try {
                  tx.run(
                    `INSERT INTO control_workspaces (id, schema_version, revision, record_json)
                     VALUES ('ws_escaped_audit_row', 1, 1, '{}')`
                  );
                } catch (err) {
                  deferredAuditError = err;
                }
              })();
              return deferredAuditPromise;
            }) as never,
          });
          return output;
        },
      },
      earlyCommit: {
        kind: 'write',
        op: 'probe.early-commit',
        families: ['workspace'],
        validateInput: (p) => p as { readonly workspaceId: string; readonly sql: string },
        bindSubject: (p) => `workspace:${p.workspaceId}`,
        authorize: () => ({ allowed: true, grant: { ok: true } }),
        validateOutput: (v) => v as { readonly ok: boolean },
        receipt: { mode: 'none' },
        handler: (ctx, input) => {
          ctx.tx.run(
            `INSERT INTO control_workspaces (id, schema_version, revision, record_json)
             VALUES ('ws_early_commit_leak', 1, 1, '{}')`
          );
          ctx.tx.run(input.sql);
          return { ok: true };
        },
      },
      swallowedCommitAttempt: {
        kind: 'write',
        op: 'probe.swallowed-commit',
        families: ['workspace'],
        validateInput: (p) => p as { readonly workspaceId: string },
        bindSubject: (p) => `workspace:${p.workspaceId}`,
        authorize: () => ({ allowed: true, grant: { ok: true } }),
        validateOutput: (v) => v as { readonly ok: boolean },
        receipt: { mode: 'none' },
        handler: (ctx) => {
          ctx.tx.run(
            `INSERT INTO control_workspaces (id, schema_version, revision, record_json)
             VALUES ('ws_swallowed_commit_leak', 1, 1, '{}')`
          );
          try {
            ctx.tx.run('COMMIT');
          } catch {
            // Intentionally swallow to prove transaction poisoning still forces rollback.
          }
          return { ok: true };
        },
      },
      nonCloneableOutput: {
        kind: 'write',
        op: 'probe.non-cloneable',
        families: ['workspace'],
        validateInput: (p) => p as { readonly workspaceId: string },
        bindSubject: (p) => `workspace:${p.workspaceId}`,
        authorize: () => ({ allowed: true, grant: { ok: true } }),
        validateOutput: (v) => v as { readonly fn: () => number },
        receipt: { mode: 'none' },
        handler: (ctx) => {
          ctx.tx.run(
            `INSERT INTO control_workspaces (id, schema_version, revision, record_json)
             VALUES ('ws_noncloneable_leak', 1, 1, '{}')`
          );
          return { fn: () => 42 };
        },
      },
      writeThroughRead: {
        kind: 'read',
        op: 'probe.write-through-read',
        families: ['workspace'],
        validateInput: (p) => p as { readonly workspaceId: string },
        bindSubject: (p) => `workspace:${p.workspaceId}`,
        authorize: () => ({ allowed: true, grant: { ok: true } }),
        validateOutput: (v) => v,
        handler: (ctx) => {
          return ctx.tx.get(
            `INSERT INTO control_workspaces (id, schema_version, revision, record_json)
             VALUES ('ws_read_write_leak', 1, 1, '{}') RETURNING id`
          );
        },
      },
    });

    const registry = createStorageOperationRegistry([confinementBundle]);
    const sqlite = new Database(probeDbPath);
    try {
      // Deferred / async audit -> rejected before commit, escaped tx throws on microtask, 0 rows!
      expect(() =>
        executeRegisteredStorageWrite(
          registry,
          sqlite,
          `workspace:${WORKSPACE_ID}`,
          'workspace',
          1,
          'probe.deferred-audit',
          { workspaceId: WORKSPACE_ID, gateId: allocateEntityId('ar') }
        )
      ).toThrow('Control database callbacks must be synchronous.');
      await deferredAuditPromise;
      expect(deferredAuditError).toMatchObject({
        name: 'ControlStoreWorkerError',
        code: 'precondition',
        commit: 'not-committed',
      });

      // Early COMMIT / ROLLBACK / PRAGMA / ATTACH -> every one rejected & rolled back!
      for (const forbiddenSql of [
        'COMMIT',
        '/* bypass */ COMMIT',
        'ROLLBACK',
        'PRAGMA user_version = 77',
        "ATTACH DATABASE ':memory:' AS rogue",
      ]) {
        expect(() =>
          executeRegisteredStorageWrite(
            registry,
            sqlite,
            `workspace:${WORKSPACE_ID}`,
            'workspace',
            1,
            'probe.early-commit',
            { workspaceId: WORKSPACE_ID, sql: forbiddenSql }
          )
        ).toThrow(ControlStoreWorkerError);
      }

      // Even if a buggy handler catches a forbidden COMMIT error and returns normally,
      // transaction poisoning MUST prevent commit and roll back completely!
      expect(() =>
        executeRegisteredStorageWrite(
          registry,
          sqlite,
          `workspace:${WORKSPACE_ID}`,
          'workspace',
          1,
          'probe.swallowed-commit',
          { workspaceId: WORKSPACE_ID }
        )
      ).toThrow(ControlStoreWorkerError);

      // Write through read -> rejected immediately!
      expect(() =>
        executeRegisteredStorageRead(
          registry,
          sqlite,
          `workspace:${WORKSPACE_ID}`,
          'workspace',
          1,
          'probe.write-through-read',
          { workspaceId: WORKSPACE_ID }
        )
      ).toThrow(ControlStoreWorkerError);

      // Non-cloneable handler output -> rejected BEFORE commit & rolled back!
      expect(() =>
        executeRegisteredStorageWrite(
          registry,
          sqlite,
          `workspace:${WORKSPACE_ID}`,
          'workspace',
          1,
          'probe.non-cloneable',
          { workspaceId: WORKSPACE_ID }
        )
      ).toThrow(ControlStoreWorkerError);

      // Verify ZERO leaked rows from any of the four attacks.
      const leaked = sqlite
        .prepare(
          `SELECT id FROM control_workspaces
           WHERE id IN (
             'ws_deferred_audit_leak', 'ws_escaped_audit_row',
             'ws_early_commit_leak', 'ws_swallowed_commit_leak',
             'ws_read_write_leak', 'ws_noncloneable_leak'
           )`
        )
        .all();
      expect(leaked).toEqual([]);
    } finally {
      sqlite.close();
    }
  });

  it('reports typed unknown when worker stops between commit and reply or reply serialization fails after commit, keeping the original commit intact with no repeat', async () => {
    // Part A: Real SQLite commit inside a worker that exits immediately BEFORE posting reply!
    const stopRoot = mkdtempSync(join(tmpdir(), 'openkit-inv6-stop-'));
    tempRoots.push(stopRoot);
    const stopDbPath = workspaceGenerationPath(
      join(stopRoot, 'workspaces', WORKSPACE_ID),
      WORKSPACE_ID,
      1
    );
    initializeWorkspaceSqlite(stopDbPath, [allocateEntityId('tu')]);

    const probeOp = defineOwnerStorageOperations('History', {
      commitThenDie: {
        kind: 'write',
        op: 'probe.commit-then-die',
        families: ['workspace'],
        validateInput: (p) => p as { readonly workspaceId: string; readonly marker: string },
        bindSubject: (p) => `workspace:${p.workspaceId}`,
        authorize: () => ({ allowed: true, grant: { ok: true } }),
        validateOutput: (v) => v as { readonly ok: boolean },
        receipt: { mode: 'none' },
        handler: () => ({ ok: true }),
      },
    });

    let spawnCount = 0;
    const stopClient = new CoreStorageClient(stopRoot, () => {
      spawnCount += 1;
      return new Worker(
        `import { parentPort } from 'node:worker_threads';
         import Database from 'better-sqlite3';
         parentPort.on('message', (msg) => {
           const db = new Database(msg.dbPath);
           db.prepare("INSERT INTO control_workspaces (id, schema_version, revision, record_json) VALUES (?, 1, 1, '{}')").run(msg.payload.marker);
           db.close();
           process.exit(1);
         });`,
        { eval: true }
      );
    });

    const stopTarget = workspaceStorageTarget(WORKSPACE_ID, stopDbPath, 1);
    await expect(
      stopClient.write(stopTarget, probeOp.ops.commitThenDie, {
        workspaceId: WORKSPACE_ID,
        marker: 'ws_committed_before_worker_exit',
      })
    ).rejects.toMatchObject({
      name: 'ControlStoreWorkerError',
      code: 'unavailable',
      commit: 'unknown',
    });
    // Zero automatic retry / second worker spawn.
    expect(spawnCount).toBe(1);
    // Original commit is intact on disk.
    const verifyStopDb = new Database(stopDbPath, { readonly: true });
    try {
      const row = verifyStopDb
        .prepare(`SELECT id FROM control_workspaces WHERE id = 'ws_committed_before_worker_exit'`)
        .get() as { id: string } | undefined;
      expect(row?.id).toBe('ws_committed_before_worker_exit');
    } finally {
      verifyStopDb.close();
    }
    await stopClient.shutdown();

    // Part B: Post-commit reply serialization failure -> worker catches separately & emits `commit: 'unknown'`,
    // never remapping to not-committed, with the committed row intact!
    const cloneRoot = mkdtempSync(join(tmpdir(), 'openkit-inv6-clone-'));
    tempRoots.push(cloneRoot);
    const cloneDbPath = workspaceGenerationPath(
      join(cloneRoot, 'workspaces', WORKSPACE_ID),
      WORKSPACE_ID,
      1
    );
    initializeCoreSqlite(cloneRoot, WORKSPACE_ID, 1);
    initializeWorkspaceSqlite(cloneDbPath, [allocateEntityId('tu')]);

    let handlerExecutions = 0;
    const cloneBundle = defineOwnerStorageOperations('History', {
      insertMarker: {
        kind: 'write',
        op: 'probe.insert-marker',
        families: ['workspace'],
        validateInput: (p) => p as { readonly workspaceId: string; readonly marker: string },
        bindSubject: (p) => `workspace:${p.workspaceId}`,
        authorize: () => ({ allowed: true, grant: { ok: true } }),
        validateOutput: (v) => v as { readonly marker: string },
        receipt: { mode: 'none' },
        handler: (ctx, input) => {
          handlerExecutions += 1;
          ctx.tx.run(
            `INSERT INTO control_workspaces (id, schema_version, revision, record_json)
             VALUES (?, 1, 1, '{}')`,
            input.marker
          );
          return { marker: input.marker };
        },
      },
    });
    const cloneRegistry = createStorageOperationRegistry([cloneBundle]);
    const channel = new MessageChannel();
    const originalPost = channel.port2.postMessage.bind(channel.port2);
    // Inject a DataCloneError ONLY on the post-commit `ok: true` reply envelope!
    (channel.port2 as MessagePort).postMessage = ((value: unknown, ...rest: unknown[]) => {
      if (value && typeof value === 'object' && (value as { ok?: unknown }).ok === true) {
        const err = new Error('Simulated post-commit DataCloneError');
        err.name = 'DataCloneError';
        throw err;
      }
      return (originalPost as (...args: unknown[]) => void)(value, ...rest);
    }) as MessagePort['postMessage'];

    wireStorageWorker(channel.port2, cloneRegistry, { dataRoot: cloneRoot });

    const reply = await new Promise<StorageWorkerReply>((resolveReply) => {
      channel.port1.once('message', (msg: StorageWorkerReply) => resolveReply(msg));
      channel.port1.postMessage({
        id: 1,
        kind: 'write',
        dbKey: `workspace:${WORKSPACE_ID}`,
        dbPath: cloneDbPath,
        scope: 'workspace',
        generation: 1,
        op: 'probe.insert-marker',
        payload: { workspaceId: WORKSPACE_ID, marker: 'ws_committed_reply_clone_fail' },
      });
    });

    expect(reply.ok).toBe(false);
    if (!reply.ok) {
      expect(reply.error).toMatchObject({
        kind: 'ControlStoreWorkerError',
        code: 'commit-unknown',
        commit: 'unknown',
      });
    }
    expect(handlerExecutions).toBe(1);
    channel.port1.close();
    channel.port2.close();

    // Verify original commit is intact on disk.
    const verifyCloneDb = new Database(cloneDbPath, { readonly: true });
    try {
      const row = verifyCloneDb
        .prepare(`SELECT id FROM control_workspaces WHERE id = 'ws_committed_reply_clone_fail'`)
        .get() as { id: string } | undefined;
      expect(row?.id).toBe('ws_committed_reply_clone_fail');
    } finally {
      verifyCloneDb.close();
    }
  });

  it('enforces one end-to-end deadline from Main submission (queue expiry refuses before SQL; post-dispatch timeout returns unknown)', async () => {
    const fixture = createPublicGateFixture();
    const approvalId1 = allocateEntityId('ar');
    const created1 = await createGate(fixture.dataRoot, fixture.target, {
      requestId: approvalId1,
      workspaceId: WORKSPACE_ID,
      threadId: THREAD_ID,
      raisingTurnId: fixture.turnId,
      requestItemId: allocateEntityId('it'),
      kind: 'approval',
      requesterKind: 'person',
      responsibleUserId: OWNER_USER_ID,
      expectedGeneration: fixture.generation,
      expectedTurnRevision: 1,
      approval: { kind: 'permission', title: 'Lock probe', description: 'Lock timeout test.' },
    });

    const lockDb = new Database(fixture.dbPath);
    try {
      lockDb.exec('BEGIN EXCLUSIVE');
      await expect(
        respondGate(
          fixture.dataRoot,
          fixture.target,
          {
            approvalRequestId: approvalId1,
            workspaceId: WORKSPACE_ID,
            threadId: THREAD_ID,
            turnId: fixture.turnId,
            decision: 'granted',
            actorId: OWNER_USER_ID,
            actorAuthority: {
              isDeploymentAdministrator: false,
              policyPermits: true,
              policyVersionId: 'pol_v1',
            },
            requestId: '88888888-8888-4888-8888-888888888881',
            expectedUpdatedAt: created1.updatedAt,
            expectedGeneration: fixture.generation,
            expectedTurnRevision: 2,
          },
          { timeoutMs: 20 }
        )
      ).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof ControlStoreBusyError ||
          (err instanceof ControlStoreWorkerError && err.commit === 'unknown')
      );
      lockDb.exec('ROLLBACK');
    } finally {
      lockDb.close();
    }
    expect(
      (await getGate(fixture.dataRoot, fixture.target, approvalId1, OWNER_CALLER))?.state
    ).toBe('pending');

    const turn2 = fixture.insertFreshRunningTurn();
    const approvalId2 = allocateEntityId('ar');
    const created2 = await createGate(fixture.dataRoot, fixture.target, {
      requestId: approvalId2,
      workspaceId: WORKSPACE_ID,
      threadId: THREAD_ID,
      raisingTurnId: turn2,
      requestItemId: allocateEntityId('it'),
      kind: 'approval',
      requesterKind: 'person',
      responsibleUserId: OWNER_USER_ID,
      expectedGeneration: fixture.generation,
      expectedTurnRevision: 1,
      approval: {
        kind: 'permission',
        title: 'Queued write',
        description: 'Must expire before start.',
      },
    });

    const locker = new Database(fixture.dbPath);
    locker.exec('BEGIN EXCLUSIVE');
    const releaseTimer = setTimeout(() => {
      try {
        locker.exec('ROLLBACK');
      } finally {
        locker.close();
      }
    }, 160);

    const firstWrite = respondGate(
      fixture.dataRoot,
      fixture.target,
      {
        approvalRequestId: approvalId1,
        workspaceId: WORKSPACE_ID,
        threadId: THREAD_ID,
        turnId: fixture.turnId,
        decision: 'denied',
        actorId: OWNER_USER_ID,
        actorAuthority: {
          isDeploymentAdministrator: false,
          policyPermits: true,
          policyVersionId: 'pol_v1',
        },
        requestId: '88888888-8888-4888-8888-888888888882',
        expectedUpdatedAt: created1.updatedAt,
        expectedGeneration: fixture.generation,
        expectedTurnRevision: 2,
      },
      { timeoutMs: 1_000 }
    );

    const secondWrite = respondGate(
      fixture.dataRoot,
      fixture.target,
      {
        approvalRequestId: approvalId2,
        workspaceId: WORKSPACE_ID,
        threadId: THREAD_ID,
        turnId: turn2,
        decision: 'granted',
        actorId: OWNER_USER_ID,
        actorAuthority: {
          isDeploymentAdministrator: false,
          policyPermits: true,
          policyVersionId: 'pol_v1',
        },
        requestId: '88888888-8888-4888-8888-888888888883',
        expectedUpdatedAt: created2.updatedAt,
        expectedGeneration: fixture.generation,
        expectedTurnRevision: 2,
      },
      { timeoutMs: 20 }
    );

    await expect(secondWrite).rejects.toMatchObject({
      name: 'ControlStoreWorkerError',
      code: 'unavailable',
      commit: 'unknown',
    });

    await firstWrite.catch(() => undefined);
    clearTimeout(releaseTimer);
    await new Promise((r) => setTimeout(r, 40));
    expect(
      (await getGate(fixture.dataRoot, fixture.target, approvalId2, OWNER_CALLER))?.state
    ).toBe('pending');
  });
});

// ---------------------------------------------------------------------------
// Cut-Order Check 3: Registry, Lifecycle & Replay (Invariants 2, 4, 5)
// ---------------------------------------------------------------------------

describe('Cut-Order Check 3 — Registry, lifecycle edges, and mandatory replay evidence (Invariants 2, 4, 5)', () => {
  it('rejects mismatched subject before open, zero-row lifecycle edge, and state change via fact write', () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-inv24-'));
    tempRoots.push(dataRoot);
    const dbPath = workspaceGenerationPath(
      join(dataRoot, 'workspaces', WORKSPACE_ID),
      WORKSPACE_ID,
      1
    );
    const turnId = allocateEntityId('tu');
    initializeWorkspaceSqlite(dbPath, [turnId]);

    const probeBundle = defineOwnerStorageOperations('History', {
      zeroRowEdge: {
        kind: 'write',
        op: 'probe.zero-row-edge',
        families: ['workspace'],
        lifecycleObjects: ['Gate'],
        validateInput: (p) =>
          p as {
            readonly workspaceId: string;
            readonly gateId: string;
            readonly lieChangedRows: boolean;
          },
        bindSubject: (p) => `workspace:${p.workspaceId}`,
        authorize: () => ({ allowed: true, grant: { ok: true } }),
        validateOutput: (v) => v as { readonly ok: boolean },
        receipt: { mode: 'none' },
        handler: (ctx, input) => {
          const { output } = runLifecycleTransition(ctx.tx, {
            object: 'Gate',
            ownerModule: 'History',
            edgeId: 'G_1',
            subjectId: input.gateId,
            originalKey: `probe:zero-row:${input.gateId}`,
            nextState: 'Approved',
            load: () => ({
              row: { id: input.gateId },
              currentState: 'Pending',
              versionEvidence: { kind: 'revision', expected: 1, actual: 1 },
            }),
            authorize: () => true,
            apply: (tx) => {
              const res = tx.run(
                `UPDATE pending_requests SET state = 'resolved' WHERE request_id = 'nonexistent_row'`
              );
              return { output: { ok: true }, changedRows: input.lieChangedRows ? 1 : res.changes };
            },
          });
          return output;
        },
      },
      illegalCreateState: {
        kind: 'write',
        op: 'probe.illegal-create-state',
        families: ['workspace'],
        lifecycleObjects: ['Gate'],
        validateInput: (p) => p as { readonly workspaceId: string; readonly gateId: string },
        bindSubject: (p) => `workspace:${p.workspaceId}`,
        authorize: () => ({ allowed: true, grant: { ok: true } }),
        validateOutput: (v) => v as { readonly ok: boolean },
        receipt: { mode: 'none' },
        handler: (ctx, input) => {
          const { output } = runObjectFactWrite(ctx.tx, {
            kind: 'create',
            object: 'Gate',
            ownerModule: 'History',
            subjectId: input.gateId,
            originalKey: `probe:bad-create:${input.gateId}`,
            committedState: 'Approved',
            load: () => ({
              versionEvidence: { kind: 'initial', existingRowPresent: false },
              liveAuthority: true,
            }),
            apply: (tx) => {
              tx.run(
                `INSERT INTO control_workspaces (id, schema_version, revision, record_json)
                 VALUES ('ws_illegal_create_leak', 1, 1, '{}')`
              );
              return { ok: true };
            },
          });
          return output;
        },
      },
      factStateChange: {
        kind: 'write',
        op: 'probe.fact-state-change',
        families: ['workspace'],
        lifecycleObjects: ['Gate'],
        validateInput: (p) => p as { readonly workspaceId: string; readonly gateId: string },
        bindSubject: (p) => `workspace:${p.workspaceId}`,
        authorize: () => ({ allowed: true, grant: { ok: true } }),
        validateOutput: (v) => v as { readonly ok: boolean },
        receipt: { mode: 'none' },
        handler: (ctx, input) => {
          const { output } = runObjectFactWrite(ctx.tx, {
            kind: 'fact',
            object: 'Gate',
            ownerModule: 'History',
            subjectId: input.gateId,
            originalKey: `probe:fact-state:${input.gateId}`,
            committedState: 'Pending',
            load: () => ({
              currentState: 'Pending',
              versionEvidence: { kind: 'revision', expected: 1, actual: 1 },
              liveAuthority: true,
            }),
            apply: (tx) => {
              // Sneakily tries to change Gate state from Pending -> Approved inside a fact write!
              tx.run(
                `UPDATE pending_requests SET state = 'resolved', resolution = 'granted'
                 WHERE request_id = ?`,
                input.gateId
              );
              return { ok: true };
            },
            readStateAfter: (readTx) => {
              const row = readTx.get<{ state: string; resolution: string | null }>(
                `SELECT state, resolution FROM pending_requests WHERE request_id = ?`,
                input.gateId
              );
              return row?.state === 'resolved' && row.resolution === 'granted'
                ? 'Approved'
                : 'Pending';
            },
          });
          return output;
        },
      },
    });

    const registry = createStorageOperationRegistry([probeBundle]);

    // 1. Mismatched subject rejected BEFORE opening any file!
    expect(() =>
      prepareRegisteredStorageRequest(
        registry,
        'write',
        'probe.zero-row-edge',
        'workspace',
        `workspace:${WORKSPACE_ID}`,
        { workspaceId: OTHER_WORKSPACE_ID, gateId: allocateEntityId('ar'), lieChangedRows: false }
      )
    ).toThrow(ControlStoreWorkerError);

    const sqlite = new Database(dbPath);
    try {
      // Seed one pending Gate directly for the fact-state-change attack.
      const gateId = allocateEntityId('ar');
      const now = relativeIso(0);
      sqlite
        .prepare(
          `INSERT INTO pending_requests (
             request_id, workspace_id, thread_id, raising_turn_id, request_item_id,
             kind, requester_kind, responsible_user_id, state, claim, delivery,
             created_at, updated_at, schema_version
           ) VALUES (?, ?, ?, ?, ?, 'approval', 'person', ?, 'pending', 'unclaimed', 'undelivered', ?, ?, 1)`
        )
        .run(
          gateId,
          WORKSPACE_ID,
          THREAD_ID,
          turnId,
          allocateEntityId('it'),
          OWNER_USER_ID,
          now,
          now
        );

      // 2. Zero-row edge (both honest 0 and lying changedRows=1) -> rejected with LifecycleGateError!
      for (const lieChangedRows of [false, true]) {
        expect(() =>
          executeRegisteredStorageWrite(
            registry,
            sqlite,
            `workspace:${WORKSPACE_ID}`,
            'workspace',
            1,
            'probe.zero-row-edge',
            { workspaceId: WORKSPACE_ID, gateId, lieChangedRows }
          )
        ).toThrow(LifecycleGateError);
      }

      // 3. Creating Gate directly in Approved state via fact write -> rejected!
      expect(() =>
        executeRegisteredStorageWrite(
          registry,
          sqlite,
          `workspace:${WORKSPACE_ID}`,
          'workspace',
          1,
          'probe.illegal-create-state',
          { workspaceId: WORKSPACE_ID, gateId: allocateEntityId('ar') }
        )
      ).toThrow(LifecycleGateError);

      // 4. Mutating Gate Pending -> Approved via fact write -> rejected & rolled back!
      expect(() =>
        executeRegisteredStorageWrite(
          registry,
          sqlite,
          `workspace:${WORKSPACE_ID}`,
          'workspace',
          1,
          'probe.fact-state-change',
          { workspaceId: WORKSPACE_ID, gateId }
        )
      ).toThrow(LifecycleGateError);

      // Verify Gate remained pending and 0 lifecycle_original_commits were written.
      const gateRow = sqlite
        .prepare(`SELECT state FROM pending_requests WHERE request_id = ?`)
        .get(gateId) as { state: string };
      const commits = sqlite
        .prepare(`SELECT COUNT(*) AS count FROM lifecycle_original_commits`)
        .get() as { count: number };
      expect(gateRow.state).toBe('pending');
      expect(commits.count).toBe(0);
    } finally {
      sqlite.close();
    }
  });

  it('refuses and rolls back completely when either idempotency_requests or lifecycle_original_commits is missing (zero silent skips)', async () => {
    // Subcase A: Drop `idempotency_requests` -> receipted write MUST fail closed & leave Gate pending!
    const fixtureNoIdem = createPublicGateFixture();
    const gateA = allocateEntityId('ar');
    const createdA = await createGate(fixtureNoIdem.dataRoot, fixtureNoIdem.target, {
      requestId: gateA,
      workspaceId: WORKSPACE_ID,
      threadId: THREAD_ID,
      raisingTurnId: fixtureNoIdem.turnId,
      requestItemId: allocateEntityId('it'),
      kind: 'approval',
      requesterKind: 'person',
      responsibleUserId: OWNER_USER_ID,
      expectedGeneration: 1,
      expectedTurnRevision: 1,
      approval: { kind: 'permission', title: 'Missing idem table', description: 'Must refuse.' },
    });
    await getCoreStorageClient(fixtureNoIdem.dataRoot).closeDb(fixtureNoIdem.target.dbKey);
    const dropIdemDb = new Database(fixtureNoIdem.dbPath);
    try {
      dropIdemDb.exec(`DROP TABLE idempotency_requests`);
    } finally {
      dropIdemDb.close();
    }

    await expect(
      respondGate(fixtureNoIdem.dataRoot, fixtureNoIdem.target, {
        approvalRequestId: gateA,
        workspaceId: WORKSPACE_ID,
        threadId: THREAD_ID,
        turnId: fixtureNoIdem.turnId,
        decision: 'granted',
        actorId: OWNER_USER_ID,
        actorAuthority: {
          isDeploymentAdministrator: false,
          policyPermits: true,
          policyVersionId: 'pol_v1',
        },
        requestId: '99999999-9999-4999-8999-999999999901',
        expectedUpdatedAt: createdA.updatedAt,
        expectedGeneration: 1,
        expectedTurnRevision: 2,
      })
    ).rejects.toMatchObject({
      name: 'ControlStoreWorkerError',
      code: 'integrity',
      commit: 'not-committed',
    });
    expect(
      (await getGate(fixtureNoIdem.dataRoot, fixtureNoIdem.target, gateA, OWNER_CALLER))?.state
    ).toBe('pending');
    expect(
      (
        await readGateParentTurn(fixtureNoIdem.dataRoot, fixtureNoIdem.target, {
          workspaceId: WORKSPACE_ID,
          threadId: THREAD_ID,
          turnId: fixtureNoIdem.turnId,
          caller: OWNER_CALLER,
        })
      )?.status
    ).toBe('Waiting');

    // Subcase B: Drop `lifecycle_original_commits` -> lifecycle write MUST fail closed & leave Gate pending!
    const fixtureNoOrig = createPublicGateFixture();
    const gateB = allocateEntityId('ar');
    const createdB = await createGate(fixtureNoOrig.dataRoot, fixtureNoOrig.target, {
      requestId: gateB,
      workspaceId: WORKSPACE_ID,
      threadId: THREAD_ID,
      raisingTurnId: fixtureNoOrig.turnId,
      requestItemId: allocateEntityId('it'),
      kind: 'approval',
      requesterKind: 'person',
      responsibleUserId: OWNER_USER_ID,
      expectedGeneration: 1,
      expectedTurnRevision: 1,
      approval: { kind: 'permission', title: 'Missing orig table', description: 'Must refuse.' },
    });
    await getCoreStorageClient(fixtureNoOrig.dataRoot).closeDb(fixtureNoOrig.target.dbKey);
    const dropOrigDb = new Database(fixtureNoOrig.dbPath);
    try {
      dropOrigDb.exec(`DROP TABLE lifecycle_original_commits`);
    } finally {
      dropOrigDb.close();
    }

    await expect(
      respondGate(fixtureNoOrig.dataRoot, fixtureNoOrig.target, {
        approvalRequestId: gateB,
        workspaceId: WORKSPACE_ID,
        threadId: THREAD_ID,
        turnId: fixtureNoOrig.turnId,
        decision: 'granted',
        actorId: OWNER_USER_ID,
        actorAuthority: {
          isDeploymentAdministrator: false,
          policyPermits: true,
          policyVersionId: 'pol_v1',
        },
        requestId: '99999999-9999-4999-8999-999999999902',
        expectedUpdatedAt: createdB.updatedAt,
        expectedGeneration: 1,
        expectedTurnRevision: 2,
      })
    ).rejects.toMatchObject({
      name: 'ControlStoreWorkerError',
      code: 'integrity',
      commit: 'not-committed',
    });
    expect(
      (await getGate(fixtureNoOrig.dataRoot, fixtureNoOrig.target, gateB, OWNER_CALLER))?.state
    ).toBe('pending');
    const checkOrigDb = new Database(fixtureNoOrig.dbPath, { readonly: true });
    try {
      const idemCount = checkOrigDb
        .prepare(`SELECT COUNT(*) AS count FROM idempotency_requests`)
        .get() as { count: number };
      expect(idemCount.count).toBe(0);
    } finally {
      checkOrigDb.close();
    }
  });

  it('projects replay from current owner without response snapshots, enforces revoked replay, conflict, expired receipt with prior effect, and safe diagnostics', async () => {
    const fixture = createPublicGateFixture();
    const approvalId = allocateEntityId('ar');
    const reqId = '44444444-4444-4444-8444-444444444444';

    await createGate(fixture.dataRoot, fixture.target, {
      requestId: approvalId,
      workspaceId: WORKSPACE_ID,
      threadId: THREAD_ID,
      raisingTurnId: fixture.turnId,
      requestItemId: allocateEntityId('it'),
      kind: 'approval',
      requesterKind: 'person',
      responsibleUserId: OWNER_USER_ID,
      expectedGeneration: fixture.generation,
      expectedTurnRevision: 1,
      approval: {
        kind: 'permission',
        title: 'PRIVATE-APPROVAL-TITLE-SECRET',
        description: 'PRIVATE-APPROVAL-DESCRIPTION-SECRET',
      },
    });

    const first = await fixture.postOperation('approval.respond', {
      actor: makeActor(OWNER_USER_ID),
      requestId: reqId,
      body: {
        approvalRequestId: approvalId,
        workspaceId: WORKSPACE_ID,
        threadId: THREAD_ID,
        turnId: fixture.turnId,
        decision: 'granted',
      },
    });
    expect(first.status).toBe(200);

    // Restart worker -> prove restart durability AND verify ZERO response snapshot / secret in idempotency_requests!
    await shutdownAllCoreStorageClients();
    const inspectReceiptDb = new Database(fixture.dbPath, { readonly: true });
    try {
      const row = inspectReceiptDb
        .prepare(
          `SELECT response_json AS responseJson, scope_json AS scopeJson, expires_at AS expiresAt
           FROM idempotency_requests
           WHERE request_id = ?`
        )
        .get(reqId) as { responseJson: string | null; scopeJson: string; expiresAt: string | null };
      expect(row.responseJson).toBeNull();
      expect(row.scopeJson).not.toContain('PRIVATE-APPROVAL');
      expect(row.expiresAt).not.toBeNull();
      expect(Date.parse(row.expiresAt!)).toBeGreaterThan(Date.now() + 6 * 24 * 60 * 60 * 1000);
    } finally {
      inspectReceiptDb.close();
    }

    // Eligible owner exact replay projects current state.
    const eligibleReplay = await fixture.postOperation('approval.respond', {
      actor: makeActor(OWNER_USER_ID),
      requestId: reqId,
      body: {
        approvalRequestId: approvalId,
        workspaceId: WORKSPACE_ID,
        threadId: THREAD_ID,
        turnId: fixture.turnId,
        decision: 'granted',
      },
    });
    expect(eligibleReplay.status).toBe(200);
    expect(eligibleReplay.json).toEqual(first.json);

    // Revoked / ineligible / outsider replay -> 403 with zero data disclosed!
    for (const actor of [makeActor(OUTSIDER_USER_ID), makeActor(SECOND_MEMBER_USER_ID)]) {
      const denied = await fixture.postOperation('approval.respond', {
        actor,
        requestId: reqId,
        body: {
          approvalRequestId: approvalId,
          workspaceId: WORKSPACE_ID,
          threadId: THREAD_ID,
          turnId: fixture.turnId,
          decision: 'granted',
        },
      });
      expect(denied.status).toBe(403);
      expect(JSON.stringify(denied.json)).not.toContain('PRIVATE-APPROVAL');
    }

    // Conflicting decision with same requestId -> 409 idempotency_key_conflict!
    const conflict = await fixture.postOperation('approval.respond', {
      actor: makeActor(OWNER_USER_ID),
      requestId: reqId,
      body: {
        approvalRequestId: approvalId,
        workspaceId: WORKSPACE_ID,
        threadId: THREAD_ID,
        turnId: fixture.turnId,
        decision: 'denied',
      },
    });
    expect(conflict.status).toBe(409);
    expect((conflict.json.error as Record<string, unknown>).code).toBe('idempotency_key_conflict');

    // Expire receipt while prior Gate effect exists -> MUST refuse 409 recovery_required!
    await shutdownAllCoreStorageClients();
    const expireReceiptDb = new Database(fixture.dbPath);
    try {
      expireReceiptDb
        .prepare(
          `UPDATE idempotency_requests SET expires_at = '2020-01-01T00:00:00.000Z' WHERE request_id = ?`
        )
        .run(reqId);
    } finally {
      expireReceiptDb.close();
    }
    const expiredReplay = await fixture.postOperation('approval.respond', {
      actor: makeActor(OWNER_USER_ID),
      requestId: reqId,
      body: {
        approvalRequestId: approvalId,
        workspaceId: WORKSPACE_ID,
        threadId: THREAD_ID,
        turnId: fixture.turnId,
        decision: 'granted',
      },
    });
    expect(expiredReplay.status).toBe(409);
    expect((expiredReplay.json.error as Record<string, unknown>).code).toBe('recovery_required');

    // Safe diagnostics: raw errors with secret text / paths / SQL never escape `serializeStorageError`.
    const leakedRaw = new Error(
      'SELECT * FROM secrets WHERE material = "REDACT_SENTINEL_VALUE_999" at /etc/passwd'
    );
    const serialized = serializeStorageError(leakedRaw, 'gate.respond', {
      owner: 'History',
      check: 'apply',
      stage: 'execute',
    });
    expect(JSON.stringify(serialized)).not.toContain('REDACT_SENTINEL_VALUE_999');
    expect(JSON.stringify(serialized)).not.toContain('/etc/passwd');
    expect(serialized).toMatchObject({
      kind: 'ControlStoreWorkerError',
      code: 'sql-failed',
      commit: 'not-committed',
      diagnostic: { owner: 'History', check: 'apply', stage: 'execute' },
    });
  });
});

// ---------------------------------------------------------------------------
// Cut-Order Check 4: All 4 Envelope Kinds + Main-Loop Latency Budgets
// ---------------------------------------------------------------------------

describe('Cut-Order Check 4 — Representative load across open/close/write/read and latency budgets', () => {
  it('exercises all 4 envelope kinds off-Main with p99 <= 20 ms AND p99.9 <= 50 ms', async () => {
    const fixture = createPublicGateFixture();

    const cycles = 100;
    const workloadPairs: Array<{ readonly threadId: string; readonly turnId: string }> = [];
    const seedDb = new Database(fixture.dbPath);
    try {
      const nowMs = Date.now();
      const now = relativeIso(0, nowMs);
      const deadlineAt = relativeIso(24 * 60 * 60 * 1000, nowMs);
      const insertThread = seedDb.prepare(
        `INSERT INTO control_threads (id, workspace_id, status, schema_version, revision, record_json)
         VALUES (?, ?, 'active', 1, 1, ?)`
      );
      const insertTurn = seedDb.prepare(
        `INSERT INTO control_turns (id, thread_id, status, schema_version, revision, record_json)
         VALUES (?, ?, 'Running', 1, 1, ?)`
      );
      seedDb.transaction(() => {
        for (let i = 0; i < cycles; i += 1) {
          const threadId = allocateEntityId('th');
          const turnId = allocateEntityId('tu');
          insertThread.run(
            threadId,
            WORKSPACE_ID,
            JSON.stringify({ id: threadId, workspaceId: WORKSPACE_ID, createdAt: now })
          );
          insertTurn.run(
            turnId,
            threadId,
            JSON.stringify({ id: turnId, threadId, startedAt: now, deadlineAt })
          );
          workloadPairs.push({ threadId, turnId });
        }
      })();
    } finally {
      seedDb.close();
    }

    const client = getCoreStorageClient(fixture.dataRoot);
    // Warm up the off-Main worker thread with an explicit `open` + `read` before measuring steady-state.
    await client.openDb(fixture.target);
    expect(
      await readGateLineage(fixture.dataRoot, fixture.target, 'ar_missing', OWNER_CALLER)
    ).toBeNull();

    // Exercise all 4 envelope kinds (`open`, `close`, `write`, `read`) across 100 cycles (>500 off-Main ops).
    const monitor = monitorEventLoopDelay({ resolution: 1 });
    monitor.enable();
    try {
      for (let i = 0; i < cycles; i += 1) {
        if (i === 25 || i === 50 || i === 75) {
          await client.closeDb(fixture.target.dbKey);
          await client.openDb(fixture.target);
        }
        const { threadId, turnId } = workloadPairs[i]!;
        const gateId = allocateEntityId('ar');
        const reqId = `99999999-9999-4999-8999-${String(i).padStart(12, '0')}`;

        await createGate(fixture.dataRoot, fixture.target, {
          requestId: gateId,
          workspaceId: WORKSPACE_ID,
          threadId,
          raisingTurnId: turnId,
          requestItemId: allocateEntityId('it'),
          kind: 'approval',
          requesterKind: 'person',
          responsibleUserId: OWNER_USER_ID,
          expectedGeneration: fixture.generation,
          expectedTurnRevision: 1,
          approval: {
            kind: 'permission',
            title: `Workload gate ${i}`,
            description: 'Latency workload sample.',
          },
        });

        const res = await fixture.postOperation('approval.respond', {
          actor: makeActor(OWNER_USER_ID),
          requestId: reqId,
          body: {
            approvalRequestId: gateId,
            workspaceId: WORKSPACE_ID,
            threadId,
            turnId,
            decision: i % 2 === 0 ? 'granted' : 'denied',
          },
        });
        expect(res.status).toBe(200);

        const gate = await getGate(fixture.dataRoot, fixture.target, gateId, OWNER_CALLER);
        expect(gate?.state).toBe('resolved');

        const turn = await readGateParentTurn(fixture.dataRoot, fixture.target, {
          workspaceId: WORKSPACE_ID,
          threadId,
          turnId,
          caller: OWNER_CALLER,
        });
        expect(turn?.status).toBe('Queued');
      }
    } finally {
      monitor.disable();
    }

    const p99Ms = monitor.percentile(99) / 1_000_000;
    const p999Ms = monitor.percentile(99.9) / 1_000_000;
    console.info(
      `[clean-base-1222 latency] samples=${monitor.count} p99=${p99Ms.toFixed(3)}ms p99.9=${p999Ms.toFixed(3)}ms`
    );
    expect(monitor.count).toBeGreaterThanOrEqual(50);
    expect(p99Ms).toBeLessThanOrEqual(20);
    expect(p999Ms).toBeLessThanOrEqual(50);
  });
});

// ---------------------------------------------------------------------------
// Regressions for reclass-087ae12d0.md (A1, A2, A3, A4, A5, A6, B3, B4)
// ---------------------------------------------------------------------------

describe('reclass-087ae12d0 shared-path regressions', () => {
  it('A1: refuses Workspace serving when core.sqlite or workspace_registry selection is absent or deleted', async () => {
    const noCoreRoot = mkdtempSync(join(tmpdir(), 'openkit-a1-nocore-'));
    tempRoots.push(noCoreRoot);
    const wsDir = join(noCoreRoot, 'workspaces', WORKSPACE_ID);
    const gen7Path = workspaceGenerationPath(wsDir, WORKSPACE_ID, 7);
    const turnId = allocateEntityId('tu');
    initializeWorkspaceSqlite(gen7Path, [turnId]);
    const gen7Target = workspaceStorageTarget(WORKSPACE_ID, gen7Path, 7);

    // Cold worker with NO core.sqlite must refuse before mutating gen7.
    await expect(
      createGate(noCoreRoot, gen7Target, {
        requestId: allocateEntityId('ar'),
        workspaceId: WORKSPACE_ID,
        threadId: THREAD_ID,
        raisingTurnId: turnId,
        requestItemId: allocateEntityId('it'),
        kind: 'approval',
        requesterKind: 'person',
        responsibleUserId: OWNER_USER_ID,
        expectedGeneration: 7,
        expectedTurnRevision: 1,
        approval: { kind: 'permission', title: 'No core', description: 'Must refuse.' },
      })
    ).rejects.toMatchObject({
      name: 'ControlStoreWorkerError',
      code: 'precondition',
      commit: 'not-committed',
    });

    const checkNoCore = new Database(gen7Path, { readonly: true });
    try {
      const count = checkNoCore.prepare(`SELECT COUNT(*) AS n FROM pending_requests`).get() as {
        n: number;
      };
      expect(count.n).toBe(0);
    } finally {
      checkNoCore.close();
    }

    // Deleted Workspace in core.sqlite must also stay refused.
    const corePath = initializeCoreSqlite(noCoreRoot, WORKSPACE_ID, 7);
    const delCore = new Database(corePath);
    try {
      delCore
        .prepare(
          `UPDATE workspace_registry SET lifecycle_state = 'deleted', active_db_generation = NULL WHERE workspace_id = ?`
        )
        .run(WORKSPACE_ID);
    } finally {
      delCore.close();
    }
    await expect(
      createGate(noCoreRoot, gen7Target, {
        requestId: allocateEntityId('ar'),
        workspaceId: WORKSPACE_ID,
        threadId: THREAD_ID,
        raisingTurnId: turnId,
        requestItemId: allocateEntityId('it'),
        kind: 'approval',
        requesterKind: 'person',
        responsibleUserId: OWNER_USER_ID,
        expectedGeneration: 7,
        expectedTurnRevision: 1,
        approval: { kind: 'permission', title: 'Deleted ws', description: 'Must refuse.' },
      })
    ).rejects.toMatchObject({
      name: 'ControlStoreWorkerError',
      code: 'precondition',
      commit: 'not-committed',
    });
  });

  it('A2: requires current authority on every registered operation and gates disclosure on gate.get/gate.list', async () => {
    // Part 1: Registering a write or read without an `authorize` decision must fail closed.
    expect(() =>
      defineOwnerStorageOperations('History', {
        noAuthRead: {
          kind: 'read',
          op: 'probe.no-auth-read',
          families: ['workspace'],
          validateInput: (p: unknown) => p as { readonly workspaceId: string },
          bindSubject: (p: { readonly workspaceId: string }) => `workspace:${p.workspaceId}`,
          validateOutput: (v: unknown) => v,
          handler: () => 'leaked',
        } as never,
      })
    ).toThrow(/authorize/i);

    // Part 2: gate.get and gate.list must enforce current caller authority and private Thread boundaries.
    const fixture = createPublicGateFixture();
    const privateThreadId = allocateEntityId('th');
    const privateTurnId = allocateEntityId('tu');
    const seedPrivate = new Database(fixture.dbPath);
    try {
      const now = relativeIso(0);
      const deadlineAt = relativeIso(24 * 60 * 60 * 1000);
      seedPrivate
        .prepare(
          `INSERT INTO control_threads (id, workspace_id, status, schema_version, revision, record_json)
           VALUES (?, ?, 'active', 1, 1, ?)`
        )
        .run(
          privateThreadId,
          WORKSPACE_ID,
          JSON.stringify({
            id: privateThreadId,
            workspaceId: WORKSPACE_ID,
            visibility: 'private',
            privateOwnerUserId: OWNER_USER_ID,
            createdAt: now,
          })
        );
      seedPrivate
        .prepare(
          `INSERT INTO control_turns (id, thread_id, status, schema_version, revision, record_json)
           VALUES (?, ?, 'Running', 1, 1, ?)`
        )
        .run(
          privateTurnId,
          privateThreadId,
          JSON.stringify({
            id: privateTurnId,
            threadId: privateThreadId,
            startedAt: now,
            deadlineAt,
          })
        );
    } finally {
      seedPrivate.close();
    }

    const privateGateId = allocateEntityId('ar');
    await createGate(fixture.dataRoot, fixture.target, {
      requestId: privateGateId,
      workspaceId: WORKSPACE_ID,
      threadId: privateThreadId,
      raisingTurnId: privateTurnId,
      requestItemId: allocateEntityId('it'),
      kind: 'approval',
      requesterKind: 'person',
      responsibleUserId: OWNER_USER_ID,
      expectedGeneration: fixture.generation,
      expectedTurnRevision: 1,
      approval: { kind: 'permission', title: 'Private gate', description: 'Owner private thread.' },
    });

    // Unauthenticated / missing caller input on gate.get must be refused at the registry boundary.
    const rawClient = getCoreStorageClient(fixture.dataRoot);
    await expect(
      rawClient.read(
        fixture.target,
        {
          kind: 'read',
          op: 'gate.get',
          owner: 'History',
          families: ['workspace'],
        } as never,
        { workspaceId: WORKSPACE_ID, requestId: privateGateId } as never
      )
    ).rejects.toThrow();

    // Non-member outsider and policy-denied caller are refused 403 before handler executes.
    await expect(
      getGate(fixture.dataRoot, fixture.target, privateGateId, OUTSIDER_CALLER)
    ).rejects.toMatchObject({ status: 403, code: 'workspace_access_denied' });
    await expect(
      listGates(fixture.dataRoot, fixture.target, WORKSPACE_ID, OUTSIDER_CALLER)
    ).rejects.toMatchObject({ status: 403, code: 'workspace_access_denied' });
    await expect(
      getGate(
        fixture.dataRoot,
        fixture.target,
        privateGateId,
        makeReadCaller(OWNER_USER_ID, { policyPermits: false })
      )
    ).rejects.toMatchObject({ status: 403, code: 'workspace_access_denied' });

    // Private Thread Gate: owner sees it, another active member gets null / omitted from list!
    expect(
      (await getGate(fixture.dataRoot, fixture.target, privateGateId, OWNER_CALLER))?.requestId
    ).toBe(privateGateId);
    expect(
      await getGate(fixture.dataRoot, fixture.target, privateGateId, SECOND_MEMBER_CALLER)
    ).toBeNull();
    const secondMemberList = await listGates(
      fixture.dataRoot,
      fixture.target,
      WORKSPACE_ID,
      SECOND_MEMBER_CALLER
    );
    expect(secondMemberList.some((g) => g.requestId === privateGateId)).toBe(false);

    // Shared Thread Gate with sensitive governedIntent: responsible user sees it; non-decider
    // member gets approved redacted projection (`governedIntent: null`, `answerMap: null`).
    const sharedGateId = allocateEntityId('ar');
    await createGate(fixture.dataRoot, fixture.target, {
      requestId: sharedGateId,
      workspaceId: WORKSPACE_ID,
      threadId: THREAD_ID,
      raisingTurnId: fixture.turnId,
      requestItemId: allocateEntityId('it'),
      kind: 'approval',
      requesterKind: 'person',
      responsibleUserId: OWNER_USER_ID,
      expectedGeneration: fixture.generation,
      expectedTurnRevision: 1,
      governedIntent: { operation: 'resource.grant', secretScope: 'private-detail' },
      approval: { kind: 'permission', title: 'Shared gate', description: 'Shared thread.' },
    });
    const ownerView = await getGate(fixture.dataRoot, fixture.target, sharedGateId, OWNER_CALLER);
    expect(ownerView?.governedIntent).toEqual({
      operation: 'resource.grant',
      secretScope: 'private-detail',
    });
    const memberView = await getGate(
      fixture.dataRoot,
      fixture.target,
      sharedGateId,
      SECOND_MEMBER_CALLER
    );
    expect(memberView?.requestId).toBe(sharedGateId);
    expect(memberView?.governedIntent).toBeNull();
    expect(memberView?.answerMap).toBeNull();

    // Denied `authorize` stops execution BEFORE handler runs (handlerRuns stays 0).
    let handlerRuns = 0;
    const deniedBundle = defineOwnerStorageOperations('History', {
      blockedWrite: {
        kind: 'write',
        op: 'probe.blocked-write',
        families: ['workspace'],
        validateInput: (p: unknown) => p as { readonly workspaceId: string },
        bindSubject: (p: { readonly workspaceId: string }) => `workspace:${p.workspaceId}`,
        authorize: () => ({ allowed: false, refusal: 'workspace_access_denied' }),
        validateOutput: (v: unknown) => v as string,
        receipt: { mode: 'none' },
        handler: () => {
          handlerRuns += 1;
          return 'must-not-run';
        },
      },
    });
    const deniedReg = createStorageOperationRegistry([deniedBundle]);
    const checkDb = new Database(fixture.dbPath);
    try {
      expect(() =>
        executeRegisteredStorageWrite(
          deniedReg,
          checkDb,
          `workspace:${WORKSPACE_ID}`,
          'workspace',
          fixture.generation,
          'probe.blocked-write',
          { workspaceId: WORKSPACE_ID }
        )
      ).toThrow();
      expect(handlerRuns).toBe(0);
    } finally {
      checkDb.close();
    }
  });

  it('A3: never forwards arbitrary free-form error text across serializeStorageError', () => {
    const marker = 'ARBITRARY_SYNTHETIC_MARKER_A3';
    const fakeRefusal = Object.assign(new Error(`Sensitive ${marker}`), {
      code: 'conflict',
      status: 409,
    });
    const serializedFake = serializeStorageError(fakeRefusal, 'gate.respond');
    expect(JSON.stringify(serializedFake)).not.toContain(marker);
    expect(serializedFake.kind).toBe('ControlStoreWorkerError');

    const lifecycleErr = new LifecycleGateError(
      'History',
      'Gate',
      'state_mismatch',
      `Free text ${marker}`,
      'G_1'
    );
    const serializedLifecycle = serializeStorageError(lifecycleErr, 'gate.respond');
    expect(JSON.stringify(serializedLifecycle)).not.toContain(marker);
    expect(serializedLifecycle.kind).toBe('LifecycleGateError');

    const domainErr = new ControlStoreWorkerError('precondition', 'not-committed', {
      operation: 'gate.respond',
      code: 'pending_request_conflict',
      message: `Arbitrary ${marker}`,
      status: 409,
    });
    const serializedDomain = serializeStorageError(domainErr, 'gate.respond');
    expect(JSON.stringify(serializedDomain)).not.toContain(marker);
    expect(serializedDomain).toMatchObject({
      kind: 'OperationRefusal',
      code: 'pending_request_conflict',
      status: 409,
    });
  });

  it('A4: poisons the transaction on any caught SQLite statement failure so partial work cannot commit', () => {
    const root = mkdtempSync(join(tmpdir(), 'openkit-a4-poison-'));
    tempRoots.push(root);
    const dbPath = workspaceGenerationPath(join(root, 'workspaces', WORKSPACE_ID), WORKSPACE_ID, 1);
    initializeWorkspaceSqlite(dbPath, [allocateEntityId('tu')]);

    const probeBundle = defineOwnerStorageOperations('History', {
      swallowSqlError: {
        kind: 'write',
        op: 'probe.swallow-sql-error',
        families: ['workspace'],
        validateInput: (p: unknown) => p as { readonly workspaceId: string },
        bindSubject: (p: { readonly workspaceId: string }) => `workspace:${p.workspaceId}`,
        authorize: () => ({ allowed: true, grant: { ok: true } }),
        validateOutput: (v: unknown) => v as string,
        receipt: { mode: 'none' },
        handler: (ctx) => {
          ctx.tx.run(
            `INSERT INTO control_workspaces (id, schema_version, revision, record_json)
             VALUES ('ws_partial_must_rollback', 1, 1, '{}')`
          );
          try {
            ctx.tx.run(
              `INSERT INTO control_workspaces (id, schema_version, revision, record_json)
               VALUES (NULL, 1, 1, '{}')`
            );
          } catch {
            // Handler catches SQLITE_CONSTRAINT_NOTNULL and attempts to return normally.
          }
          return 'ok';
        },
      },
    });
    const registry = createStorageOperationRegistry([probeBundle]);

    const sqlite = new Database(dbPath);
    try {
      expect(() =>
        executeRegisteredStorageWrite(
          registry,
          sqlite,
          `workspace:${WORKSPACE_ID}`,
          'workspace',
          1,
          'probe.swallow-sql-error',
          { workspaceId: WORKSPACE_ID }
        )
      ).toThrow(ControlStoreWorkerError);

      const leaked = sqlite
        .prepare(`SELECT id FROM control_workspaces WHERE id = 'ws_partial_must_rollback'`)
        .get();
      expect(leaked).toBeUndefined();
    } finally {
      sqlite.close();
    }
  });

  it('A5: refuses lifecycle updates to a different subject row and blocks direct lifecycle state writes outside the runner', () => {
    const root = mkdtempSync(join(tmpdir(), 'openkit-a5-subject-'));
    tempRoots.push(root);
    const dbPath = workspaceGenerationPath(join(root, 'workspaces', WORKSPACE_ID), WORKSPACE_ID, 1);
    const turnId = allocateEntityId('tu');
    initializeWorkspaceSqlite(dbPath, [turnId]);
    const gateA = allocateEntityId('ar');
    const gateB = allocateEntityId('ar');
    const now = relativeIso(0);

    const seed = new Database(dbPath);
    try {
      const insertGate = seed.prepare(
        `INSERT INTO pending_requests (
           request_id, workspace_id, thread_id, raising_turn_id, request_item_id,
           kind, requester_kind, responsible_user_id, state, claim, delivery,
           created_at, updated_at, schema_version
         ) VALUES (?, ?, ?, ?, ?, 'approval', 'person', ?, 'pending', 'unclaimed', 'undelivered', ?, ?, 1)`
      );
      insertGate.run(
        gateA,
        WORKSPACE_ID,
        THREAD_ID,
        turnId,
        allocateEntityId('it'),
        OWNER_USER_ID,
        now,
        now
      );
      insertGate.run(
        gateB,
        WORKSPACE_ID,
        THREAD_ID,
        turnId,
        allocateEntityId('it'),
        OWNER_USER_ID,
        now,
        now
      );
    } finally {
      seed.close();
    }

    const probeBundle = defineOwnerStorageOperations('History', {
      wrongSubjectEdge: {
        kind: 'write',
        op: 'probe.wrong-subject-edge',
        families: ['workspace'],
        lifecycleObjects: ['Gate'],
        validateInput: (p: unknown) =>
          p as { readonly workspaceId: string; readonly gateA: string; readonly gateB: string },
        bindSubject: (p: { readonly workspaceId: string }) => `workspace:${p.workspaceId}`,
        authorize: () => ({ allowed: true, grant: { ok: true } }),
        validateOutput: (v: unknown) => v as string,
        receipt: { mode: 'none' },
        handler: (ctx, input) => {
          runLifecycleTransition(ctx.tx, {
            object: 'Gate',
            ownerModule: 'History',
            edgeId: 'G_1',
            subjectId: input.gateA,
            originalKey: `gate:G_1:${input.gateA}`,
            nextState: 'Approved',
            load: () => ({
              row: { request_id: input.gateA },
              currentState: 'Pending',
              versionEvidence: { kind: 'revision', expected: 1, actual: 1 },
            }),
            authorize: () => true,
            apply: (tx) => {
              const res = tx.run(
                `UPDATE pending_requests SET state = 'resolved', resolution = 'granted'
                 WHERE request_id = ? AND state = 'pending'`,
                input.gateB
              );
              return { output: 'wrong-subject-mutated', changedRows: res.changes };
            },
          });
          return 'ok';
        },
      },
      unrelatedTableEdge: {
        kind: 'write',
        op: 'probe.unrelated-table-edge',
        families: ['workspace'],
        lifecycleObjects: ['Gate'],
        validateInput: (p: unknown) =>
          p as { readonly workspaceId: string; readonly gateA: string },
        bindSubject: (p: { readonly workspaceId: string }) => `workspace:${p.workspaceId}`,
        authorize: () => ({ allowed: true, grant: { ok: true } }),
        validateOutput: (v: unknown) => v as string,
        receipt: { mode: 'none' },
        handler: (ctx, input) => {
          runLifecycleTransition(ctx.tx, {
            object: 'Gate',
            ownerModule: 'History',
            edgeId: 'G_1',
            subjectId: input.gateA,
            originalKey: `gate:G_1:fake:${input.gateA}`,
            nextState: 'Approved',
            load: () => ({
              row: { request_id: input.gateA },
              currentState: 'Pending',
              versionEvidence: { kind: 'revision', expected: 1, actual: 1 },
            }),
            authorize: () => true,
            apply: (tx) => {
              const res = tx.run(
                `INSERT INTO control_workspaces (id, schema_version, revision, record_json)
                 VALUES ('ws_fake_edge_mutation', 1, 1, '{}')`
              );
              return { output: 'unrelated-mutated', changedRows: res.changes };
            },
          });
          return 'ok';
        },
      },
      directStateWrite: {
        kind: 'write',
        op: 'probe.direct-state-write',
        families: ['workspace'],
        validateInput: (p: unknown) =>
          p as { readonly workspaceId: string; readonly gateA: string },
        bindSubject: (p: { readonly workspaceId: string }) => `workspace:${p.workspaceId}`,
        authorize: () => ({ allowed: true, grant: { ok: true } }),
        validateOutput: (v: unknown) => v as string,
        receipt: { mode: 'none' },
        handler: (ctx, input) => {
          ctx.tx.run(
            `UPDATE pending_requests SET state = 'resolved', resolution = 'granted' WHERE request_id = ?`,
            input.gateA
          );
          return 'bypassed';
        },
      },
    });
    const registry = createStorageOperationRegistry([probeBundle]);

    const sqlite = new Database(dbPath);
    try {
      expect(() =>
        executeRegisteredStorageWrite(
          registry,
          sqlite,
          `workspace:${WORKSPACE_ID}`,
          'workspace',
          1,
          'probe.wrong-subject-edge',
          { workspaceId: WORKSPACE_ID, gateA, gateB }
        )
      ).toThrow(LifecycleGateError);

      expect(() =>
        executeRegisteredStorageWrite(
          registry,
          sqlite,
          `workspace:${WORKSPACE_ID}`,
          'workspace',
          1,
          'probe.unrelated-table-edge',
          { workspaceId: WORKSPACE_ID, gateA }
        )
      ).toThrow(LifecycleGateError);

      expect(() =>
        executeRegisteredStorageWrite(
          registry,
          sqlite,
          `workspace:${WORKSPACE_ID}`,
          'workspace',
          1,
          'probe.direct-state-write',
          { workspaceId: WORKSPACE_ID, gateA }
        )
      ).toThrow();

      const rows = sqlite
        .prepare(`SELECT request_id, state FROM pending_requests WHERE request_id IN (?, ?)`)
        .all(gateA, gateB) as Array<{ request_id: string; state: string }>;
      expect(rows).toHaveLength(2);
      for (const row of rows) expect(row.state).toBe('pending');
      const commits = sqlite
        .prepare(`SELECT COUNT(*) AS n FROM lifecycle_original_commits`)
        .get() as { n: number };
      expect(commits.n).toBe(0);
    } finally {
      sqlite.close();
    }
  });

  it('A6: refuses receipts with NULL expiry or mismatched stored command/requestId/scope/responseId', async () => {
    const fixture = createPublicGateFixture();
    const approvalA = allocateEntityId('ar');
    const approvalB = allocateEntityId('ar');
    await createGate(fixture.dataRoot, fixture.target, {
      requestId: approvalA,
      workspaceId: WORKSPACE_ID,
      threadId: THREAD_ID,
      raisingTurnId: fixture.turnId,
      requestItemId: allocateEntityId('it'),
      kind: 'approval',
      requesterKind: 'person',
      responsibleUserId: OWNER_USER_ID,
      expectedGeneration: fixture.generation,
      expectedTurnRevision: 1,
      approval: { kind: 'permission', title: 'Gate A', description: 'A' },
    });
    const reqId = randomUUID();
    const first = await fixture.postOperation('approval.respond', {
      actor: makeActor(OWNER_USER_ID),
      requestId: reqId,
      body: {
        approvalRequestId: approvalA,
        workspaceId: WORKSPACE_ID,
        threadId: THREAD_ID,
        turnId: fixture.turnId,
        decision: 'granted',
      },
    });
    expect(first.status).toBe(200);

    // Part 1: NULL expiry on an old 2010 receipt must be refused (never live indefinitely).
    await shutdownAllCoreStorageClients();
    const tamper1 = new Database(fixture.dbPath);
    try {
      tamper1
        .prepare(
          `UPDATE idempotency_requests SET created_at = '2010-01-01T00:00:00.000Z', expires_at = NULL WHERE request_id = ?`
        )
        .run(reqId);
    } finally {
      tamper1.close();
    }
    const nullExpiryReplay = await fixture.postOperation('approval.respond', {
      actor: makeActor(OWNER_USER_ID),
      requestId: reqId,
      body: {
        approvalRequestId: approvalA,
        workspaceId: WORKSPACE_ID,
        threadId: THREAD_ID,
        turnId: fixture.turnId,
        decision: 'granted',
      },
    });
    expect(nullExpiryReplay.status).toBe(409);
    expect((nullExpiryReplay.json.error as Record<string, unknown>).code).toBe('recovery_required');

    // Part 2: Mismatched stored command_name / response_id with future expiry must be refused.
    await shutdownAllCoreStorageClients();
    const tamper2 = new Database(fixture.dbPath);
    try {
      tamper2
        .prepare(
          `UPDATE idempotency_requests
           SET command_name = 'other.command', response_id = ?, expires_at = ?
           WHERE request_id = ?`
        )
        .run(approvalB, relativeIso(24 * 60 * 60 * 1000), reqId);
    } finally {
      tamper2.close();
    }
    const mismatchedReplay = await fixture.postOperation('approval.respond', {
      actor: makeActor(OWNER_USER_ID),
      requestId: reqId,
      body: {
        approvalRequestId: approvalA,
        workspaceId: WORKSPACE_ID,
        threadId: THREAD_ID,
        turnId: fixture.turnId,
        decision: 'granted',
      },
    });
    expect(mismatchedReplay.status).toBe(409);
    expect((mismatchedReplay.json.error as Record<string, unknown>).code).toBe('recovery_required');
  });

  it('B3: reports failed drain and failed clean close explicitly from shutdown()', async () => {
    const fixture = createPublicGateFixture();
    // Part 1: Held write lock -> drain times out -> write rejects as unknown AND shutdown({ drain: true }) rejects.
    const client1 = new CoreStorageClient(fixture.dataRoot);
    await client1.openDb(fixture.target);
    const lockConn = new Database(fixture.dbPath);
    try {
      lockConn.exec('BEGIN IMMEDIATE');
      const inFlight = client1.write(
        fixture.target,
        {
          kind: 'write',
          op: 'gate.create',
          owner: 'History',
          families: ['workspace'],
        } as never,
        {
          requestId: allocateEntityId('ar'),
          workspaceId: WORKSPACE_ID,
          threadId: THREAD_ID,
          raisingTurnId: fixture.turnId,
          requestItemId: allocateEntityId('it'),
          kind: 'approval',
          requesterKind: 'person',
          responsibleUserId: OWNER_USER_ID,
          expectedGeneration: fixture.generation,
          expectedTurnRevision: 1,
          approval: { kind: 'permission', title: 'Locked', description: 'Held lock.' },
        } as never
      );
      await new Promise((res) => setTimeout(res, 20));
      const [writeResult, shutdownResult] = await Promise.allSettled([
        inFlight,
        client1.shutdown({ drain: true, drainTimeoutMs: 15 }),
      ]);
      expect(writeResult.status).toBe('rejected');
      if (writeResult.status === 'rejected') {
        expect(writeResult.reason).toMatchObject({
          name: 'ControlStoreWorkerError',
          commit: 'unknown',
        });
      }
      expect(shutdownResult.status).toBe('rejected');
      // Shutdown must NOT manually delete WAL/SHM sidecars while the external lock connection is open.
      expect(existsSync(`${fixture.dbPath}-wal`)).toBe(true);
    } finally {
      if (lockConn.inTransaction) lockConn.exec('ROLLBACK');
      lockConn.close();
    }

    // Part 2: Default shutdown() (no drain option) must NOT suppress a failed clean close.
    const client2 = new CoreStorageClient(fixture.dataRoot);
    await client2.openDb(fixture.target);
    const readerConn = new Database(fixture.dbPath, { readonly: true });
    try {
      readerConn.exec('BEGIN');
      readerConn.prepare(`SELECT COUNT(*) FROM control_workspaces`).get();
      await expect(client2.shutdown()).rejects.toThrow(ControlStoreWorkerError);
    } finally {
      if (readerConn.inTransaction) readerConn.exec('ROLLBACK');
      readerConn.close();
    }
  });

  it('B4: reconciles P21, P188 and active module-map operations with storage-worker-entry.ts', async () => {
    const p03Mod = (await import('./storage/lifecycle-commit-p03.js')) as Record<string, unknown>;
    expect('runSingleFileTransaction' in p03Mod).toBe(false);

    const moduleMap = JSON.parse(
      readFileSync(
        fileURLToPath(new URL('../../../docs/core/module-map.json', import.meta.url)),
        'utf8'
      )
    ) as {
      readonly modules: Array<{
        readonly id: string;
        readonly ports: Array<{ readonly id: string; readonly exports: readonly string[] }>;
      }>;
      readonly operations: { readonly entries: Record<string, unknown> };
    };
    const dbMod = moduleMap.modules.find((m) => m.id === 'Database')!;
    const p21 = dbMod.ports.find((p) => p.id === 'P21')!;
    const p188 = dbMod.ports.find((p) => p.id === 'P188')!;
    expect(p21.exports).not.toContain('runSingleFileTransaction');
    expect(p188.exports).not.toContain('StorageReplayAuthorizer');
    expect(p188.exports).toContain('StorageReadTx');
    expect(p188.exports).toContain('StorageWriteTx');
    expect(p188.exports).toContain('StoredIdempotencyReceipt');
    expect(Object.keys(moduleMap.operations.entries).sort()).toEqual([
      'gate.answer',
      'gate.create',
      'gate.expire',
      'gate.get',
      'gate.lineage',
      'gate.list',
      'gate.read-turn',
      'gate.respond',
      'gate.withdraw',
    ]);
  });

  it('Inv4-A1: refuses lifecycle registration and invocation without an enforceable subject guard (Goal/Task/Agent or missing table)', () => {
    // Part 1: Registration fails closed for every lifecycle object without an enforceable binding.
    for (const unguardedObject of ['Goal', 'Task', 'Agent'] as const) {
      expect(() =>
        defineOwnerStorageOperations('History', {
          unguarded: {
            kind: 'write',
            op: `probe.unguarded.${unguardedObject.toLowerCase()}`,
            families: ['workspace'],
            lifecycleObjects: [unguardedObject],
            validateInput: (payload) => payload as { readonly workspaceId: string },
            bindSubject: (payload) => `workspace:${payload.workspaceId}`,
            authorize: () => ({ allowed: true, grant: 'ok' }),
            validateOutput: (value) => value as string,
            receipt: { mode: 'none' },
            handler: () => 'ok',
          },
        })
      ).toThrow(/enforceable subject guard/i);
    }

    // Registration also refuses declaring a lifecycle object owned by a different module.
    expect(() =>
      defineOwnerStorageOperations('History', {
        wrongOwner: {
          kind: 'write',
          op: 'probe.wrong-owner-object',
          families: ['core'],
          lifecycleObjects: ['Workspace'],
          validateInput: (payload) => payload as { readonly key: string },
          bindSubject: (payload) => payload.key,
          authorize: () => ({ allowed: true, grant: 'ok' }),
          validateOutput: (value) => value as string,
          receipt: { mode: 'none' },
          handler: () => 'ok',
        },
      })
    ).toThrow(/cannot declare lifecycle object/i);

    // Part 2: Direct invocation on Goal (unguarded) with wrong bound row B fails closed — mutation
    // count alone must NEVER certify a lifecycle transition or creation/fact write.
    const fixture = createPublicGateFixture();
    const sqlite = new Database(fixture.dbPath);
    try {
      const goalA = `goal_${randomUUID()}`;
      const goalB = `goal_${randomUUID()}`;
      const threadB = allocateEntityId('th');
      const now = new Date().toISOString();
      sqlite
        .prepare(
          `INSERT INTO control_threads (id, workspace_id, status, schema_version, revision, record_json)
           VALUES (?, ?, 'active', 1, 1, ?)`
        )
        .run(
          threadB,
          WORKSPACE_ID,
          JSON.stringify({ id: threadB, workspaceId: WORKSPACE_ID, status: 'active' })
        );
      sqlite
        .prepare(
          `INSERT INTO goals (goal_id, thread_id, payload_json, schema_version) VALUES (?, ?, ?, 1)`
        )
        .run(goalA, THREAD_ID, JSON.stringify({ id: goalA, state: 'Blocked', revision: 1 }));
      sqlite
        .prepare(
          `INSERT INTO goals (goal_id, thread_id, payload_json, schema_version) VALUES (?, ?, ?, 1)`
        )
        .run(goalB, threadB, JSON.stringify({ id: goalB, state: 'Blocked', revision: 1 }));

      const store = controlStoreFor(sqlite);
      // Direct runLifecycleTransition on Goal updating Goal B instead of Goal A must be refused.
      let transitionError: unknown;
      try {
        store.write((tx) =>
          runLifecycleTransition(tx, {
            object: 'Goal',
            ownerModule: 'History',
            edgeId: 'G4_',
            subjectId: goalA,
            originalKey: `stop:${goalA}`,
            nextState: 'Stopping',
            committedAt: now,
            load: () => ({
              row: { id: goalA },
              currentState: 'Blocked',
              versionEvidence: { kind: 'revision', expected: 1, actual: 1 },
            }),
            authorize: () => true,
            apply: (writeTx) => {
              const info = writeTx.run(
                `UPDATE goals SET payload_json = ? WHERE goal_id = ?`,
                JSON.stringify({ id: goalB, state: 'Stopping', revision: 2 }),
                goalB
              );
              return { output: 'done', changedRows: info.changes };
            },
          })
        );
      } catch (err) {
        transitionError = err;
      }
      expect(transitionError).toBeInstanceOf(LifecycleGateError);
      expect((transitionError as LifecycleGateError).code).toBe('object_mismatch');

      // Direct runObjectFactWrite(create) and runObjectFactWrite(fact) on Goal must also fail closed.
      const goalC = `goal_${randomUUID()}`;
      const threadC = allocateEntityId('th');
      sqlite
        .prepare(
          `INSERT INTO control_threads (id, workspace_id, status, schema_version, revision, record_json)
           VALUES (?, ?, 'active', 1, 1, ?)`
        )
        .run(
          threadC,
          WORKSPACE_ID,
          JSON.stringify({ id: threadC, workspaceId: WORKSPACE_ID, status: 'active' })
        );
      expect(() =>
        store.write((tx) =>
          runObjectFactWrite(tx, {
            kind: 'create',
            object: 'Goal',
            ownerModule: 'History',
            subjectId: goalC,
            originalKey: `create:${goalC}`,
            committedState: 'Blocked',
            load: () => ({
              versionEvidence: { kind: 'initial', existingRowPresent: false },
              liveAuthority: true,
            }),
            apply: (writeTx) => {
              writeTx.run(
                `INSERT INTO goals (goal_id, thread_id, payload_json, schema_version) VALUES (?, ?, ?, 1)`,
                goalC,
                threadC,
                JSON.stringify({ id: goalC, state: 'Blocked', revision: 1 })
              );
              return goalC;
            },
          })
        )
      ).toThrow(LifecycleGateError);

      expect(() =>
        store.write((tx) =>
          runObjectFactWrite(tx, {
            kind: 'fact',
            object: 'Goal',
            ownerModule: 'History',
            subjectId: goalA,
            originalKey: `fact:${goalA}`,
            committedState: 'Blocked',
            load: () => ({
              currentState: 'Blocked',
              versionEvidence: { kind: 'revision', expected: 1, actual: 1 },
              liveAuthority: true,
            }),
            apply: (writeTx) => {
              writeTx.run(
                `UPDATE goals SET payload_json = ? WHERE goal_id = ?`,
                JSON.stringify({ id: goalA, state: 'Blocked', revision: 1, note: 'x' }),
                goalA
              );
              return goalA;
            },
            readStateAfter: () => 'Blocked',
          })
        )
      ).toThrow(LifecycleGateError);

      // Neither Goal A nor Goal B changed, Goal C was not inserted, and 0 original commits exist.
      const goalRows = sqlite
        .prepare(`SELECT goal_id, payload_json FROM goals WHERE goal_id IN (?, ?, ?)`)
        .all(goalA, goalB, goalC) as Array<{ goal_id: string; payload_json: string }>;
      expect(goalRows).toHaveLength(2);
      for (const row of goalRows) {
        expect(JSON.parse(row.payload_json).state).toBe('Blocked');
      }
      const commits = sqlite
        .prepare(`SELECT COUNT(*) AS n FROM lifecycle_original_commits`)
        .get() as { n: number };
      expect(commits.n).toBe(0);
    } finally {
      sqlite.close();
    }

    // Part 3: Guarded object invoked against a partial DB missing its guarded table must fail closed.
    const partialDb = new Database(':memory:');
    try {
      partialDb.exec(`
        CREATE TABLE lifecycle_original_commits (
          original_key TEXT PRIMARY KEY NOT NULL,
          owner_module TEXT NOT NULL,
          object_name TEXT NOT NULL,
          edge_id TEXT,
          request_id TEXT,
          committed_state TEXT NOT NULL,
          intent_json TEXT NOT NULL,
          receipt_digest TEXT NOT NULL,
          committed_at TEXT NOT NULL
        );
        CREATE TABLE dummy_rows (id TEXT PRIMARY KEY, val TEXT NOT NULL);
        INSERT INTO dummy_rows (id, val) VALUES ('row_1', 'before');
      `);
      const partialStore = controlStoreFor(partialDb);
      let partialError: unknown;
      try {
        partialStore.write((tx) =>
          runLifecycleTransition(tx, {
            object: 'Gate',
            ownerModule: 'History',
            edgeId: 'G_1',
            subjectId: 'ar_missing_table',
            originalKey: 'decide:ar_missing_table',
            nextState: 'Approved',
            load: () => ({
              row: { id: 'ar_missing_table' },
              currentState: 'Pending',
              versionEvidence: { kind: 'revision', expected: 1, actual: 1 },
            }),
            authorize: () => true,
            apply: (writeTx) => {
              const info = writeTx.run(`UPDATE dummy_rows SET val = 'after' WHERE id = 'row_1'`);
              return { output: 'ok', changedRows: info.changes };
            },
          })
        );
      } catch (err) {
        partialError = err;
      }
      expect(partialError).toBeInstanceOf(LifecycleGateError);
      expect((partialError as LifecycleGateError).code).toBe('object_mismatch');
      expect(
        (
          partialDb.prepare(`SELECT val FROM dummy_rows WHERE id = 'row_1'`).get() as {
            val: string;
          }
        ).val
      ).toBe('before');
      expect(
        (
          partialDb.prepare(`SELECT COUNT(*) AS n FROM lifecycle_original_commits`).get() as {
            n: number;
          }
        ).n
      ).toBe(0);
    } finally {
      partialDb.close();
    }
  });

  it('Inv4-A2: enforces append-only Item logical prior/current revision boundary across create, transition, same-state fact, and terminal immutability', async () => {
    const fixture = createPublicGateFixture();
    const requestId = allocateEntityId('ar');
    const requestItemId = allocateEntityId('it');

    // Legitimate instant-completed request Item creation through gate.create still works!
    await createGate(fixture.dataRoot, fixture.target, {
      requestId,
      workspaceId: WORKSPACE_ID,
      threadId: THREAD_ID,
      raisingTurnId: fixture.turnId,
      requestItemId,
      kind: 'approval',
      requesterKind: 'person',
      responsibleUserId: OWNER_USER_ID,
      expectedGeneration: fixture.generation,
      expectedTurnRevision: 1,
      approval: { kind: 'permission', title: 'Item boundary', description: 'Completed rev 1' },
    });
    await shutdownAllCoreStorageClients();

    const itemOps = defineOwnerStorageOperations('History', {
      rawAppend: {
        kind: 'write',
        op: 'probe.item.raw-append',
        families: ['workspace'],
        lifecycleObjects: ['Item'],
        validateInput: (payload) =>
          payload as {
            readonly workspaceId: string;
            readonly turnId: string;
            readonly itemId: string;
            readonly revision: number;
            readonly status: string;
          },
        bindSubject: (payload) => `workspace:${payload.workspaceId}`,
        authorize: () => ({ allowed: true, grant: 'ok' }),
        validateOutput: (value) => value as number,
        receipt: { mode: 'none' },
        handler: (ctx, payload) => {
          const seqRow = ctx.tx.get<{ readonly maxSeq: number }>(
            `SELECT COALESCE(MAX(sequence), 0) AS maxSeq FROM control_product_entries WHERE kind = 'item' AND turn_id = ?`,
            payload.turnId
          );
          const info = ctx.tx.run(
            `INSERT INTO control_product_entries (
               kind, turn_id, sequence, id, revision, schema_version,
               content_json, identity_json, read_metadata_json
             ) VALUES ('item', ?, ?, ?, ?, 1, ?, ?, ?)`,
            payload.turnId,
            (seqRow?.maxSeq ?? 0) + 1,
            payload.itemId,
            payload.revision,
            JSON.stringify({ type: 'assistant-message', status: payload.status }),
            JSON.stringify({ id: payload.itemId, threadId: THREAD_ID, turnId: payload.turnId }),
            JSON.stringify({ status: payload.status })
          );
          return info.changes;
        },
      },
      createOpenItem: {
        kind: 'write',
        op: 'probe.item.create-open',
        families: ['workspace'],
        lifecycleObjects: ['Item'],
        validateInput: (payload) =>
          payload as {
            readonly workspaceId: string;
            readonly turnId: string;
            readonly itemId: string;
          },
        bindSubject: (payload) => `workspace:${payload.workspaceId}`,
        authorize: () => ({ allowed: true, grant: 'ok' }),
        validateOutput: (value) => value as string,
        receipt: { mode: 'none' },
        handler: (ctx, payload) => {
          runObjectFactWrite(ctx.tx, {
            kind: 'create',
            object: 'Item',
            ownerModule: 'History',
            subjectId: payload.itemId,
            originalKey: `item-create:${payload.itemId}`,
            committedState: 'Open',
            load: (readTx) => ({
              versionEvidence: {
                kind: 'initial',
                existingRowPresent:
                  readTx.get(
                    `SELECT 1 FROM control_product_entries WHERE kind = 'item' AND id = ? LIMIT 1`,
                    payload.itemId
                  ) !== undefined,
              },
              liveAuthority: true,
            }),
            apply: (writeTx) => {
              const seqRow = writeTx.get<{ readonly maxSeq: number }>(
                `SELECT COALESCE(MAX(sequence), 0) AS maxSeq FROM control_product_entries WHERE kind = 'item' AND turn_id = ?`,
                payload.turnId
              );
              writeTx.run(
                `INSERT INTO control_product_entries (
                   kind, turn_id, sequence, id, revision, schema_version,
                   content_json, identity_json, read_metadata_json
                 ) VALUES ('item', ?, ?, ?, 1, 1, ?, ?, ?)`,
                payload.turnId,
                (seqRow?.maxSeq ?? 0) + 1,
                payload.itemId,
                JSON.stringify({ type: 'assistant-message', status: 'in_progress', text: 'v1' }),
                JSON.stringify({ id: payload.itemId, threadId: THREAD_ID, turnId: payload.turnId }),
                JSON.stringify({ status: 'in_progress' })
              );
              return payload.itemId;
            },
          });
          return payload.itemId;
        },
      },
      appendFactRevision: {
        kind: 'write',
        op: 'probe.item.append-fact',
        families: ['workspace'],
        lifecycleObjects: ['Item'],
        validateInput: (payload) =>
          payload as {
            readonly workspaceId: string;
            readonly turnId: string;
            readonly itemId: string;
            readonly currentState: 'Open' | 'Incomplete';
            readonly status: 'in_progress' | 'failed';
            readonly revision: number;
          },
        bindSubject: (payload) => `workspace:${payload.workspaceId}`,
        authorize: () => ({ allowed: true, grant: 'ok' }),
        validateOutput: (value) => value as string,
        receipt: { mode: 'none' },
        handler: (ctx, payload) => {
          runObjectFactWrite(ctx.tx, {
            kind: 'fact',
            object: 'Item',
            ownerModule: 'History',
            subjectId: payload.itemId,
            originalKey: `item-fact:${payload.itemId}:${payload.revision}`,
            committedState: payload.currentState,
            load: (readTx) => {
              const cur = readTx.get<{ readonly revision: number }>(
                `SELECT revision FROM control_product_entries WHERE kind = 'item' AND id = ? AND is_current = 1`,
                payload.itemId
              );
              return {
                currentState: payload.currentState,
                versionEvidence: {
                  kind: 'revision',
                  expected: payload.revision - 1,
                  actual: cur?.revision,
                },
                liveAuthority: true,
              };
            },
            apply: (writeTx) => {
              const seqRow = writeTx.get<{ readonly maxSeq: number }>(
                `SELECT COALESCE(MAX(sequence), 0) AS maxSeq FROM control_product_entries WHERE kind = 'item' AND turn_id = ?`,
                payload.turnId
              );
              writeTx.run(
                `INSERT INTO control_product_entries (
                   kind, turn_id, sequence, id, revision, schema_version,
                   content_json, identity_json, read_metadata_json
                 ) VALUES ('item', ?, ?, ?, ?, 1, ?, ?, ?)`,
                payload.turnId,
                (seqRow?.maxSeq ?? 0) + 1,
                payload.itemId,
                payload.revision,
                JSON.stringify({
                  type: 'assistant-message',
                  status: payload.status,
                  revisionNote: `rev-${payload.revision}`,
                }),
                JSON.stringify({ id: payload.itemId, threadId: THREAD_ID, turnId: payload.turnId }),
                JSON.stringify({ status: payload.status })
              );
              return payload.itemId;
            },
            readStateAfter: () => payload.currentState,
          });
          return payload.itemId;
        },
      },
      transitionItem: {
        kind: 'write',
        op: 'probe.item.transition',
        families: ['workspace'],
        lifecycleObjects: ['Item'],
        validateInput: (payload) =>
          payload as {
            readonly workspaceId: string;
            readonly turnId: string;
            readonly declaredItemId: string;
            readonly targetItemId: string;
            readonly edgeId: 'I1' | 'I2';
            readonly nextState: 'Complete' | 'Incomplete';
            readonly status: 'completed' | 'failed';
            readonly nextRevision: number;
          },
        bindSubject: (payload) => `workspace:${payload.workspaceId}`,
        authorize: () => ({ allowed: true, grant: 'ok' }),
        validateOutput: (value) => value as string,
        receipt: { mode: 'none' },
        handler: (ctx, payload) => {
          runLifecycleTransition(ctx.tx, {
            object: 'Item',
            ownerModule: 'History',
            edgeId: payload.edgeId,
            subjectId: payload.declaredItemId,
            originalKey: `item-edge:${payload.declaredItemId}:${payload.edgeId}:${payload.nextRevision}`,
            nextState: payload.nextState,
            load: (readTx) => {
              const cur = readTx.get<{ readonly revision: number }>(
                `SELECT revision FROM control_product_entries WHERE kind = 'item' AND id = ? AND is_current = 1`,
                payload.declaredItemId
              );
              return {
                row: { id: payload.declaredItemId },
                currentState: 'Open',
                versionEvidence: {
                  kind: 'revision',
                  expected: payload.nextRevision - 1,
                  actual: cur?.revision,
                },
              };
            },
            authorize: () => true,
            apply: (writeTx) => {
              const seqRow = writeTx.get<{ readonly maxSeq: number }>(
                `SELECT COALESCE(MAX(sequence), 0) AS maxSeq FROM control_product_entries WHERE kind = 'item' AND turn_id = ?`,
                payload.turnId
              );
              const info = writeTx.run(
                `INSERT INTO control_product_entries (
                   kind, turn_id, sequence, id, revision, schema_version,
                   content_json, identity_json, read_metadata_json
                 ) VALUES ('item', ?, ?, ?, ?, 1, ?, ?, ?)`,
                payload.turnId,
                (seqRow?.maxSeq ?? 0) + 1,
                payload.targetItemId,
                payload.nextRevision,
                JSON.stringify({ type: 'assistant-message', status: payload.status }),
                JSON.stringify({
                  id: payload.targetItemId,
                  threadId: THREAD_ID,
                  turnId: payload.turnId,
                }),
                JSON.stringify({ status: payload.status })
              );
              return { output: payload.targetItemId, changedRows: info.changes };
            },
          });
          return payload.declaredItemId;
        },
      },
      mutateRawSql: {
        kind: 'write',
        op: 'probe.item.mutate-sql',
        families: ['workspace'],
        lifecycleObjects: ['Item'],
        validateInput: (payload) =>
          payload as {
            readonly workspaceId: string;
            readonly sql: string;
            readonly params: readonly unknown[];
          },
        bindSubject: (payload) => `workspace:${payload.workspaceId}`,
        authorize: () => ({ allowed: true, grant: 'ok' }),
        validateOutput: (value) => value as number,
        receipt: { mode: 'none' },
        handler: (ctx, payload) => ctx.tx.run(payload.sql, ...payload.params).changes,
      },
    });
    const registry = createStorageOperationRegistry([itemOps]);

    const sqlite = new Database(fixture.dbPath);
    try {
      const dbKey = `workspace:${WORKSPACE_ID}`;

      // 1. Reopening the completed request Item via revision 2 (in_progress) MUST be refused.
      expect(() =>
        executeRegisteredStorageWrite(
          registry,
          sqlite,
          dbKey,
          'workspace',
          fixture.generation,
          'probe.item.raw-append',
          {
            workspaceId: WORKSPACE_ID,
            turnId: fixture.turnId,
            itemId: requestItemId,
            revision: 2,
            status: 'in_progress',
          }
        )
      ).toThrow();

      // Overwriting a sealed Complete Item with another completed revision MUST also be refused.
      expect(() =>
        executeRegisteredStorageWrite(
          registry,
          sqlite,
          dbKey,
          'workspace',
          fixture.generation,
          'probe.item.raw-append',
          {
            workspaceId: WORKSPACE_ID,
            turnId: fixture.turnId,
            itemId: requestItemId,
            revision: 2,
            status: 'completed',
          }
        )
      ).toThrow();

      const currentRequestItem = sqlite
        .prepare(
          `SELECT revision, is_current, json_extract(content_json, '$.status') AS status
           FROM control_product_entries WHERE kind = 'item' AND id = ? AND is_current = 1`
        )
        .get(requestItemId) as { revision: number; is_current: number; status: string };
      expect(currentRequestItem).toEqual({ revision: 1, is_current: 1, status: 'completed' });

      // 2. Direct raw INSERT of a fresh Item without runObjectFactWrite(create) MUST be refused.
      const unguardedItemId = allocateEntityId('it');
      expect(() =>
        executeRegisteredStorageWrite(
          registry,
          sqlite,
          dbKey,
          'workspace',
          fixture.generation,
          'probe.item.raw-append',
          {
            workspaceId: WORKSPACE_ID,
            turnId: fixture.turnId,
            itemId: unguardedItemId,
            revision: 1,
            status: 'in_progress',
          }
        )
      ).toThrow();

      // 3. Registered runObjectFactWrite(create, Item, Open) creates rev 1 cleanly!
      const openItemA = allocateEntityId('it');
      const openItemB = allocateEntityId('it');
      executeRegisteredStorageWrite(
        registry,
        sqlite,
        dbKey,
        'workspace',
        fixture.generation,
        'probe.item.create-open',
        { workspaceId: WORKSPACE_ID, turnId: fixture.turnId, itemId: openItemA }
      );
      executeRegisteredStorageWrite(
        registry,
        sqlite,
        dbKey,
        'workspace',
        fixture.generation,
        'probe.item.create-open',
        { workspaceId: WORKSPACE_ID, turnId: fixture.turnId, itemId: openItemB }
      );

      // 4. Same-state Open -> Open revision append works through runObjectFactWrite(fact).
      executeRegisteredStorageWrite(
        registry,
        sqlite,
        dbKey,
        'workspace',
        fixture.generation,
        'probe.item.append-fact',
        {
          workspaceId: WORKSPACE_ID,
          turnId: fixture.turnId,
          itemId: openItemA,
          currentState: 'Open',
          status: 'in_progress',
          revision: 2,
        }
      );

      // 5. Direct closing append without runLifecycleTransition MUST be refused.
      expect(() =>
        executeRegisteredStorageWrite(
          registry,
          sqlite,
          dbKey,
          'workspace',
          fixture.generation,
          'probe.item.raw-append',
          {
            workspaceId: WORKSPACE_ID,
            turnId: fixture.turnId,
            itemId: openItemA,
            revision: 3,
            status: 'completed',
          }
        )
      ).toThrow();

      // 6. Transition declaring subject openItemA while appending completed rev for openItemB MUST fail!
      expect(() =>
        executeRegisteredStorageWrite(
          registry,
          sqlite,
          dbKey,
          'workspace',
          fixture.generation,
          'probe.item.transition',
          {
            workspaceId: WORKSPACE_ID,
            turnId: fixture.turnId,
            declaredItemId: openItemA,
            targetItemId: openItemB,
            edgeId: 'I1',
            nextState: 'Complete',
            status: 'completed',
            nextRevision: 3,
          }
        )
      ).toThrow();

      // 7. Legitimate I1 (Open -> Complete) on openItemA succeeds, preserving append-only revisions 1..3.
      executeRegisteredStorageWrite(
        registry,
        sqlite,
        dbKey,
        'workspace',
        fixture.generation,
        'probe.item.transition',
        {
          workspaceId: WORKSPACE_ID,
          turnId: fixture.turnId,
          declaredItemId: openItemA,
          targetItemId: openItemA,
          edgeId: 'I1',
          nextState: 'Complete',
          status: 'completed',
          nextRevision: 3,
        }
      );
      const itemARevs = sqlite
        .prepare(
          `SELECT revision, is_current, json_extract(content_json, '$.status') AS status
           FROM control_product_entries WHERE kind = 'item' AND id = ? ORDER BY revision ASC`
        )
        .all(openItemA) as Array<{ revision: number; is_current: number; status: string }>;
      expect(itemARevs).toEqual([
        { revision: 1, is_current: 0, status: 'in_progress' },
        { revision: 2, is_current: 0, status: 'in_progress' },
        { revision: 3, is_current: 1, status: 'completed' },
      ]);

      // 8. In-place UPDATE of payload, reverting is_current, and DELETE on Item MUST all fail.
      expect(() =>
        executeRegisteredStorageWrite(
          registry,
          sqlite,
          dbKey,
          'workspace',
          fixture.generation,
          'probe.item.mutate-sql',
          {
            workspaceId: WORKSPACE_ID,
            sql: `UPDATE control_product_entries SET content_json = ? WHERE kind = 'item' AND id = ? AND revision = 3`,
            params: [
              JSON.stringify({ type: 'assistant-message', status: 'in_progress' }),
              openItemA,
            ],
          }
        )
      ).toThrow();
      expect(() =>
        executeRegisteredStorageWrite(
          registry,
          sqlite,
          dbKey,
          'workspace',
          fixture.generation,
          'probe.item.mutate-sql',
          {
            workspaceId: WORKSPACE_ID,
            sql: `UPDATE control_product_entries SET is_current = 0 WHERE kind = 'item' AND id = ? AND revision = 3`,
            params: [openItemA],
          }
        )
      ).toThrow();
      expect(() =>
        executeRegisteredStorageWrite(
          registry,
          sqlite,
          dbKey,
          'workspace',
          fixture.generation,
          'probe.item.mutate-sql',
          {
            workspaceId: WORKSPACE_ID,
            sql: `DELETE FROM control_product_entries WHERE kind = 'item' AND id = ? AND revision = 3`,
            params: [openItemA],
          }
        )
      ).toThrow();

      // 9. Legitimate I2 (Open -> Incomplete) + Incomplete -> Incomplete late-evidence fact works;
      //    reopening Incomplete -> Open MUST fail.
      executeRegisteredStorageWrite(
        registry,
        sqlite,
        dbKey,
        'workspace',
        fixture.generation,
        'probe.item.transition',
        {
          workspaceId: WORKSPACE_ID,
          turnId: fixture.turnId,
          declaredItemId: openItemB,
          targetItemId: openItemB,
          edgeId: 'I2',
          nextState: 'Incomplete',
          status: 'failed',
          nextRevision: 2,
        }
      );
      executeRegisteredStorageWrite(
        registry,
        sqlite,
        dbKey,
        'workspace',
        fixture.generation,
        'probe.item.append-fact',
        {
          workspaceId: WORKSPACE_ID,
          turnId: fixture.turnId,
          itemId: openItemB,
          currentState: 'Incomplete',
          status: 'failed',
          revision: 3,
        }
      );
      expect(() =>
        executeRegisteredStorageWrite(
          registry,
          sqlite,
          dbKey,
          'workspace',
          fixture.generation,
          'probe.item.raw-append',
          {
            workspaceId: WORKSPACE_ID,
            turnId: fixture.turnId,
            itemId: openItemB,
            revision: 4,
            status: 'in_progress',
          }
        )
      ).toThrow();

      // 10. Non-item kind='event' inserts stay unaffected, but UPDATE kind='event' -> 'item' fails.
      const eventId = `evt_${randomUUID()}`;
      executeRegisteredStorageWrite(
        registry,
        sqlite,
        dbKey,
        'workspace',
        fixture.generation,
        'probe.item.mutate-sql',
        {
          workspaceId: WORKSPACE_ID,
          sql: `INSERT INTO control_product_entries (kind, turn_id, sequence, id, revision, schema_version, content_json, identity_json)
                VALUES ('event', ?, 1, ?, 1, 1, '{"kind":"note"}', '{"id":"ev"}')`,
          params: [fixture.turnId, eventId],
        }
      );
      expect(() =>
        executeRegisteredStorageWrite(
          registry,
          sqlite,
          dbKey,
          'workspace',
          fixture.generation,
          'probe.item.mutate-sql',
          {
            workspaceId: WORKSPACE_ID,
            sql: `UPDATE control_product_entries SET kind = 'item' WHERE kind = 'event' AND id = ?`,
            params: [eventId],
          }
        )
      ).toThrow();
    } finally {
      sqlite.close();
    }
  });
});
