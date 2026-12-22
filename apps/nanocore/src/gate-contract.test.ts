/**
 * End-to-end proof of the CLEAN-BASE-1222 one shape on `Gate` (Pending -> Approved | Denied).
 *
 * Block 1 exercises the composed public Hono HTTP JSON operation routes (`approval.respond`,
 * `question.answer`, `pending-request.withdraw`) registered via `registerAppApiRoute` and
 * `PENDING_REQUEST_OPERATION_DEFINITIONS`, observing Gate and bound parent Turn state through
 * History's public read operations (`getGate`, `listGates`, `readGateParentTurn`).
 *
 * Block 2 probes the shared off-Main storage transport and single-file transaction invariants
 * (A1 truthful unknown & per-worker isolation, A2 selected file/generation binding & hold-blocked
 * reads, A3 synchronous-only handler enforcement, A6 all-or-nothing rollback, B1 end-to-end
 * monotonic deadlines).
 *
 * Block 3 measures Main-loop event-loop delay across a sustained off-Main Gate workload and
 * enforces both p99 <= 20 ms and p99.9 <= 50 ms.
 */

import { randomUUID } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { operationHttpPath, PENDING_REQUEST_OPERATION_DEFINITIONS } from '@openkit/app-api-schemas';
import { allocateEntityId } from '@openkit/protocol';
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
  getGate,
  listGates,
  readGateLineage,
  readGateParentTurn,
  respondGate,
  workspaceStorageTarget,
} from './runtime/gate.js';
import { ControlStoreBusyError } from './storage/control-store.js';
import { ControlStoreWorkerError } from './storage/control-store-worker-error.js';
import {
  CoreStorageClient,
  getCoreStorageClient,
  shutdownAllCoreStorageClients,
} from './storage/core-write-entry.js';
import {
  createStorageOperationRegistry,
  defineOwnerStorageOperations,
  executeRegisteredStorageWrite,
} from './storage/core-write-operation-table.js';
import { workspaceGenerationPath } from './storage/fs-layout.js';

const WORKSPACE_ID = 'ws_00000000-0000-7000-8000-000000000011';
const THREAD_ID = 'th_00000000-0000-7000-8000-000000000011';
const OWNER_USER_ID = 'usr_00000000-0000-7000-8000-000000000001';
const SECOND_MEMBER_USER_ID = 'usr_00000000-0000-7000-8000-000000000002';
const ADMIN_USER_ID = 'usr_00000000-0000-7000-8000-000000000003';
const OUTSIDER_USER_ID = 'usr_00000000-0000-7000-8000-000000000004';

const WORKSPACE_BASELINE_SQL = readFileSync(
  fileURLToPath(new URL('../drizzle/workspace/0000_baseline.sql', import.meta.url)),
  'utf8'
);

const tempRoots: string[] = [];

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

function initializeWorkspaceSqlite(dbPath: string, initialTurnIds: readonly string[]): void {
  mkdirSync(dirname(dbPath), { recursive: true });
  const setupDb = new Database(dbPath);
  try {
    for (const stmt of WORKSPACE_BASELINE_SQL.split('--> statement-breakpoint')) {
      const trimmed = stmt.trim();
      if (trimmed.length > 0) setupDb.exec(trimmed);
    }
    const now = '2026-12-22T00:00:00.000Z';
    setupDb
      .prepare(
        `INSERT INTO control_workspaces (id, schema_version, revision, record_json)
         VALUES (?, 1, 1, ?)`
      )
      .run(
        WORKSPACE_ID,
        JSON.stringify({ id: WORKSPACE_ID, name: 'Test Workspace', createdAt: now })
      );
    setupDb
      .prepare(
        `INSERT INTO control_threads (id, workspace_id, status, schema_version, revision, record_json)
         VALUES (?, ?, 'active', 1, 1, ?)`
      )
      .run(
        THREAD_ID,
        WORKSPACE_ID,
        JSON.stringify({ id: THREAD_ID, workspaceId: WORKSPACE_ID, createdAt: now })
      );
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
            deadlineAt: '2027-01-01T00:00:00.000Z',
          })
        );
    }
    const insertMember = setupDb.prepare(
      `INSERT INTO workspace_members (
         workspace_id, user_id, status, joined_at, created_at, updated_at
       ) VALUES (?, ?, 'active', ?, ?, ?)`
    );
    insertMember.run(WORKSPACE_ID, OWNER_USER_ID, now, now, now);
    insertMember.run(WORKSPACE_ID, SECOND_MEMBER_USER_ID, now, now, now);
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

function createPublicGateFixture(): PublicGateFixture {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-gate-shape-'));
  tempRoots.push(dataRoot);
  const workspaceRoot = join(dataRoot, 'workspaces', WORKSPACE_ID);
  const generation = 1;
  const dbPath = workspaceGenerationPath(workspaceRoot, WORKSPACE_ID, generation);
  const turnId = allocateEntityId('tu');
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
        // Retire any prior non-terminal turn in the fixture thread before inserting the next Running turn.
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
              startedAt: '2026-12-22T00:00:00.000Z',
              deadlineAt: '2027-01-01T00:00:00.000Z',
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
// Block 1: Composed Public Operation Route & Public Owner Observations (V-9)
// ---------------------------------------------------------------------------

describe('Gate public operation contract on the one off-Main shape', () => {
  it('commits G_1 with T4/T5 parent transitions, request/decision Items, truthful governed claim, and terminal immutability (A-PRT-55/57/58/59, A-STO-10)', async () => {
    const fixture = createPublicGateFixture();
    const approvalId = allocateEntityId('ar');
    const requestItemId = allocateEntityId('it');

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
      now: '2026-12-22T01:00:00.000Z',
      expiresAt: '2026-12-23T00:00:00.000Z',
    });
    expect(created.state).toBe('pending');
    expect(created.claim).toBe('unclaimed');
    expect(created.disposition).toBeNull();
    expect(created.expiresAt).toBe('2026-12-23T00:00:00.000Z');

    // Observe bound parent Turn through public History owner: Running -> Waiting (T4) + request Item.
    const waitingTurn = await readGateParentTurn(fixture.dataRoot, fixture.target, {
      workspaceId: WORKSPACE_ID,
      threadId: THREAD_ID,
      turnId: fixture.turnId,
    });
    expect(waitingTurn?.status).toBe('Waiting');
    expect(waitingTurn?.revision).toBe(2);
    expect(waitingTurn?.items.map((item) => item.type)).toEqual(['approval-request']);

    // Exercise the composed public HTTP JSON route for approval.respond.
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

    // Observe persisted Gate through History owner: governed grant claims execution, NEVER falsely finished.
    const decidedGate = await getGate(fixture.dataRoot, fixture.target, approvalId);
    expect(decidedGate?.state).toBe('resolved');
    expect(decidedGate?.resolution).toBe('granted');
    expect(decidedGate?.claim).toBe('claimed');
    expect(decidedGate?.disposition).toBeNull();

    // Observe bound parent Turn through History owner: Waiting -> Queued (T5) + decision Item in same tx.
    const resumedTurn = await readGateParentTurn(fixture.dataRoot, fixture.target, {
      workspaceId: WORKSPACE_ID,
      threadId: THREAD_ID,
      turnId: fixture.turnId,
    });
    expect(resumedTurn?.status).toBe('Queued');
    expect(resumedTurn?.revision).toBe(3);
    expect(resumedTurn?.items.map((item) => item.type)).toEqual([
      'approval-request',
      'approval-decision',
    ]);

    // Terminal immutability: second decision with a fresh requestId fails closed with 409.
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

  it('refuses active ineligible ordinary member, non-member, and policy denial; allows verified deployment admin denial with non-execution disposition (A-PRT-54/61, A-POL-65)', async () => {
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

    // Active ordinary member (NOT responsible, NOT deployment admin) MUST be refused 403 (A4).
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

    // Never-member outsider MUST be refused 403.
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

    // Live Policy denial refuses even the responsible owner.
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

    // Gate is still Pending and parent Turn is still Waiting.
    expect((await getGate(fixture.dataRoot, fixture.target, approvalId))?.state).toBe('pending');
    expect(
      (
        await readGateParentTurn(fixture.dataRoot, fixture.target, {
          workspaceId: WORKSPACE_ID,
          threadId: THREAD_ID,
          turnId: fixture.turnId,
        })
      )?.status
    ).toBe('Waiting');

    // Current deployment administrator is eligible to decide (denies -> denied-not-executed + T5).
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

    const deniedGate = await getGate(fixture.dataRoot, fixture.target, approvalId);
    expect(deniedGate?.claim).toBe('finished');
    expect(deniedGate?.disposition).toBe('denied-not-executed');
    expect(
      (
        await readGateParentTurn(fixture.dataRoot, fixture.target, {
          workspaceId: WORKSPACE_ID,
          threadId: THREAD_ID,
          turnId: fixture.turnId,
        })
      )?.status
    ).toBe('Queued');
  });

  it('re-checks current authority on every idempotent replay across restart, never disclosing private title/description to ineligible or revoked callers (A-PRT-54/57/102/103/105, A-FLT-57)', async () => {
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
    expect(first.json.title).toBe('PRIVATE-APPROVAL-TITLE-SECRET');

    // Full worker shutdown to prove restart durability (A-FLT-57).
    await shutdownAllCoreStorageClients();

    // Eligible owner exact replay succeeds with identical payload.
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

    // Outsider replay MUST be refused 403 and disclose ZERO private fields (A5).
    const outsiderReplay = await fixture.postOperation('approval.respond', {
      actor: makeActor(OUTSIDER_USER_ID),
      requestId: reqId,
      body: {
        approvalRequestId: approvalId,
        workspaceId: WORKSPACE_ID,
        threadId: THREAD_ID,
        turnId: fixture.turnId,
        decision: 'granted',
      },
    });
    expect(outsiderReplay.status).toBe(403);
    expect(JSON.stringify(outsiderReplay.json)).not.toContain('PRIVATE-APPROVAL');

    // Active ordinary ineligible member replay MUST also be refused 403 (A5).
    const ineligibleReplay = await fixture.postOperation('approval.respond', {
      actor: makeActor(SECOND_MEMBER_USER_ID),
      requestId: reqId,
      body: {
        approvalRequestId: approvalId,
        workspaceId: WORKSPACE_ID,
        threadId: THREAD_ID,
        turnId: fixture.turnId,
        decision: 'granted',
      },
    });
    expect(ineligibleReplay.status).toBe(403);
    expect(JSON.stringify(ineligibleReplay.json)).not.toContain('PRIVATE-APPROVAL');

    // Revoke original owner's membership (using tombstone status='removed') -> replay MUST be refused 403 (A5).
    const revokeDb = new Database(fixture.dbPath);
    try {
      revokeDb
        .prepare(
          `UPDATE workspace_members
           SET status = 'removed', removed_at = '2026-12-22T02:00:00.000Z', revision = revision + 1
           WHERE workspace_id = ? AND user_id = ?`
        )
        .run(WORKSPACE_ID, OWNER_USER_ID);
    } finally {
      revokeDb.close();
    }
    const revokedReplay = await fixture.postOperation('approval.respond', {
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
    expect(revokedReplay.status).toBe(403);
    expect(JSON.stringify(revokedReplay.json)).not.toContain('PRIVATE-APPROVAL');

    // Restore owner membership and verify conflicting decision on same requestId returns 409.
    const restoreDb = new Database(fixture.dbPath);
    try {
      restoreDb
        .prepare(
          `UPDATE workspace_members
           SET status = 'active', removed_at = NULL, revision = revision + 1
           WHERE workspace_id = ? AND user_id = ?`
        )
        .run(WORKSPACE_ID, OWNER_USER_ID);
    } finally {
      restoreDb.close();
    }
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
  });

  it('proves question.answer (G_1+T5), pending-request.withdraw (G_2+T7), gate.expire (G_2+T6), stale version refusal, and expiry refusal (A-PRT-55/56, G_1/G_2)', async () => {
    const fixture = createPublicGateFixture();

    // 1. question.answer (G_1 + T5 Waiting -> Queued) through composed public route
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
    const turnAfterAnswer = await readGateParentTurn(fixture.dataRoot, fixture.target, {
      workspaceId: WORKSPACE_ID,
      threadId: THREAD_ID,
      turnId: fixture.turnId,
    });
    expect(turnAfterAnswer?.status).toBe('Queued');
    expect(turnAfterAnswer?.items.map((item) => item.type)).toEqual([
      'user-input-request',
      'user-input-answer',
    ]);

    // 2. pending-request.withdraw (G_2 + T7 Waiting -> Cancelled) through composed public route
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
    expect(withdrawRes.json).toEqual({
      requestId: withdrawId,
      workspaceId: WORKSPACE_ID,
      threadId: THREAD_ID,
      state: 'ended',
      resolution: 'denied',
      ending: 'withdrawn',
    });
    const turnAfterWithdraw = await readGateParentTurn(fixture.dataRoot, fixture.target, {
      workspaceId: WORKSPACE_ID,
      threadId: THREAD_ID,
      turnId: withdrawTurnId,
    });
    expect(turnAfterWithdraw?.status).toBe('Cancelled');
    expect(turnAfterWithdraw?.record.terminalReason).toBe('gate_withdrawn');

    // 3. Stale expectedUpdatedAt / expectedTurnRevision refusal + expiry refusal + G_2/T6 expiry sweep
    const expiryTurnId = fixture.insertFreshRunningTurn();
    const expiringId = allocateEntityId('ar');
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
      now: '2026-12-22T01:00:00.000Z',
      expiresAt: '2026-12-22T01:05:00.000Z',
    });

    // Stale expectedUpdatedAt MUST fail closed 409 (A4).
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
        now: '2026-12-22T01:02:00.000Z',
      })
    ).rejects.toMatchObject({ code: 'pending_request_conflict', status: 409 });

    // Stale expectedTurnRevision MUST fail closed 409 and roll back Gate update (A4/A6).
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
        requestId: '55555555-5555-4555-8555-555555555554',
        expectedUpdatedAt: createdExpiring.updatedAt,
        expectedGeneration: fixture.generation,
        expectedTurnRevision: 99,
        now: '2026-12-22T01:02:00.000Z',
      })
    ).rejects.toMatchObject({ code: 'pending_request_conflict', status: 409 });

    // Human approval AFTER expiresAt MUST fail closed 409 pending_request_expired (A4).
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
        now: '2026-12-22T01:06:00.000Z',
      })
    ).rejects.toMatchObject({ code: 'pending_request_expired', status: 409 });

    // System expiry sweep closes expired Gate (G_2) and fails Waiting parent Turn (T6).
    const expired = await expireGate(fixture.dataRoot, fixture.target, {
      pendingRequestId: expiringId,
      workspaceId: WORKSPACE_ID,
      threadId: THREAD_ID,
      expectedUpdatedAt: createdExpiring.updatedAt,
      expectedGeneration: fixture.generation,
      expectedTurnRevision: 2,
      now: '2026-12-22T01:06:00.000Z',
    });
    expect(expired.state).toBe('ended');
    expect(expired.ending).toBe('invalidated');
    expect(expired.disposition).toBe('denied-not-executed');
    const turnAfterExpiry = await readGateParentTurn(fixture.dataRoot, fixture.target, {
      workspaceId: WORKSPACE_ID,
      threadId: THREAD_ID,
      turnId: expiryTurnId,
    });
    expect(turnAfterExpiry?.status).toBe('Failed');
    expect(turnAfterExpiry?.record.failureKind).toBe('timeout');

    // Observe all 3 gates via public listGates (expiringId had explicit earlier created_at 01:00Z).
    const listed = await listGates(fixture.dataRoot, fixture.target, WORKSPACE_ID, THREAD_ID);
    expect(listed.map((g) => g.requestId)).toEqual([expiringId, questionId, withdrawId]);
  });
});

// ---------------------------------------------------------------------------
// Block 2: Shared Storage Path & Single-Transaction Probes (A1, A2, A3, A6, B1)
// ---------------------------------------------------------------------------

describe('Shared off-Main storage path boundaries', () => {
  it('A1: rejects unanswered posted writes on shutdown and worker error as typed unknown, isolates per-worker maps, and keeps pre-send refusals not-committed', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-a1-probe-'));
    tempRoots.push(dataRoot);
    const dbPath = join(dataRoot, 'dummy.sqlite');
    const target = workspaceStorageTarget(WORKSPACE_ID, dbPath, 1);

    const probeOp = defineOwnerStorageOperations('History', {
      slow: {
        kind: 'write',
        op: 'probe.slow',
        families: ['workspace'],
        handler: () => ({ ok: true }),
      },
    });

    // 1. Worker receives posted write and delays reply -> shutdown() MUST reject as `unknown`.
    const shutdownClient = new CoreStorageClient(
      dataRoot,
      () =>
        new Worker(
          `import { parentPort } from 'node:worker_threads';
           parentPort.on('message', () => { /* keep unanswered until terminated */ });`,
          { eval: true }
        )
    );
    const inFlightOnShutdown = shutdownClient
      .write(target, probeOp.ops.slow, {})
      .catch((error: unknown) => error);
    await new Promise((r) => setTimeout(r, 15));
    await shutdownClient.shutdown();
    expect(await inFlightOnShutdown).toMatchObject({
      name: 'ControlStoreWorkerError',
      code: 'unavailable',
      commit: 'unknown',
    });

    // Pre-send write after shutdown MUST reject as `not-committed`.
    await expect(shutdownClient.write(target, probeOp.ops.slow, {})).rejects.toMatchObject({
      name: 'ControlStoreWorkerError',
      code: 'unavailable',
      commit: 'not-committed',
    });

    // 2. Worker uncaught error rejects posted write as typed `unknown`, AND old worker exit does NOT
    // disrupt a replacement worker's pending call (per-worker isolation).
    let spawnCount = 0;
    const errorClient = new CoreStorageClient(dataRoot, () => {
      spawnCount += 1;
      if (spawnCount === 1) {
        return new Worker(
          `import { parentPort } from 'node:worker_threads';
           parentPort.on('message', () => {
             setTimeout(() => { throw new Error('simulated worker crash'); }, 15);
           });`,
          { eval: true }
        );
      }
      return new Worker(
        `import { parentPort } from 'node:worker_threads';
         parentPort.on('message', (msg) => {
           setTimeout(() => parentPort.postMessage({ id: msg.id, ok: true, value: { ok: true } }), 40);
         });`,
        { eval: true }
      );
    });

    await expect(errorClient.write(target, probeOp.ops.slow, {})).rejects.toMatchObject({
      name: 'ControlStoreWorkerError',
      code: 'unavailable',
      commit: 'unknown',
    });
    const secondWorkerResult = await errorClient.write(target, probeOp.ops.slow, {});
    expect(secondWorkerResult.value).toEqual({ ok: true });
    await errorClient.shutdown();
  });

  it('A2: binds open/write/read to selected file and generation, refuses mismatches fail-closed, and blocks reads during withDatabaseHold', async () => {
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
      expectedGeneration: 1,
      expectedTurnRevision: 1,
      approval: { kind: 'permission', title: 'Gen A', description: 'Bound to generation 1.' },
    });

    // Copy pending DB A (gen 1) to DB B (gen 2) on disk.
    const dbPathB = workspaceGenerationPath(
      join(fixture.dataRoot, 'workspaces', WORKSPACE_ID),
      WORKSPACE_ID,
      2
    );
    const client = getCoreStorageClient(fixture.dataRoot);

    // Hold + closeAndCheckpoint blocks concurrent reads until hold releases (A2).
    const events: string[] = [];
    let readDuringHold!: Promise<unknown>;
    await client.withDatabaseHold(
      fixture.target.dbKey,
      async () => {
        events.push('hold-entered');
        copyFileSync(fixture.dbPath, dbPathB);
        readDuringHold = getGate(fixture.dataRoot, fixture.target, approvalId).then((res) => {
          events.push('read-completed');
          return res;
        });
        await new Promise((r) => setTimeout(r, 35));
        events.push('hold-exiting');
      },
      { closeAndCheckpoint: true }
    );
    await readDuringHold;
    expect(events).toEqual(['hold-entered', 'hold-exiting', 'read-completed']);

    // Gen 1 is now open in the worker again. Attempting openDb, write, OR read on Gen 2 (path B)
    // with the same dbKey MUST fail closed with precondition / not-committed (never silently use A!).
    const targetB = workspaceStorageTarget(WORKSPACE_ID, dbPathB, 2);
    await expect(client.openDb(targetB)).rejects.toMatchObject({
      name: 'ControlStoreWorkerError',
      code: 'precondition',
      commit: 'not-committed',
    });
    await expect(getGate(fixture.dataRoot, targetB, approvalId)).rejects.toMatchObject({
      name: 'ControlStoreWorkerError',
      code: 'precondition',
      commit: 'not-committed',
    });
    await expect(
      respondGate(fixture.dataRoot, targetB, {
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
        requestId: '66666666-6666-4666-8666-666666666661',
        expectedUpdatedAt: created.updatedAt,
        expectedGeneration: 2,
        expectedTurnRevision: 2,
      })
    ).rejects.toMatchObject({
      name: 'ControlStoreWorkerError',
      code: 'precondition',
      commit: 'not-committed',
    });

    // After explicitly closing Gen 1, Gen 2 opens cleanly and mutates ONLY Gen 2, leaving Gen 1 pending.
    await client.closeDb(fixture.target.dbKey, { checkpoint: true });
    const decidedOnB = await respondGate(fixture.dataRoot, targetB, {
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
      requestId: '66666666-6666-4666-8666-666666666662',
      expectedUpdatedAt: created.updatedAt,
      expectedGeneration: 2,
      expectedTurnRevision: 2,
    });
    expect(decidedOnB.record.state).toBe('resolved');

    // Verify Gen 1 is still pending while Gen 2 is resolved.
    await client.closeDb(targetB.dbKey, { checkpoint: true });
    expect((await getGate(fixture.dataRoot, fixture.target, approvalId))?.state).toBe('pending');
    await client.closeDb(fixture.target.dbKey, { checkpoint: true });
    expect((await getGate(fixture.dataRoot, targetB, approvalId))?.state).toBe('resolved');
  });

  it('A3: rejects an async write handler inside the transaction and rolls back all mutations before commit', () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-a3-probe-'));
    tempRoots.push(dataRoot);
    const dbPath = join(dataRoot, 'a3.sqlite');
    initializeWorkspaceSqlite(dbPath, [allocateEntityId('tu')]);

    const badBundle = defineOwnerStorageOperations('History', {
      asyncDefect: {
        kind: 'write',
        op: 'probe.async-defect',
        families: ['workspace'],
        // Intentionally bypass compile-time SyncValue<T> check to prove runtime fail-closed rollback.
        handler: ((ctx: { sqlite: Database.Database }) => {
          const promise = (async () => {
            ctx.sqlite
              .prepare(
                `INSERT INTO control_workspaces (id, schema_version, revision, record_json)
                 VALUES ('ws_async_leak', 1, 1, '{}')`
              )
              .run();
            await Promise.resolve();
            throw new Error('late async failure');
          })();
          // Suppress Node's unhandledRejection noise after our synchronous gate already rejected it.
          promise.catch(() => undefined);
          return promise as never;
        }) as never,
      },
    });
    const registry = createStorageOperationRegistry([badBundle]);
    const sqlite = new Database(dbPath);
    try {
      expect(() =>
        executeRegisteredStorageWrite(
          registry,
          sqlite,
          'workspace:a3',
          'workspace',
          1,
          'probe.async-defect',
          {}
        )
      ).toThrow('Control database callbacks must be synchronous.');

      const leaked = sqlite
        .prepare(`SELECT COUNT(*) AS count FROM control_workspaces WHERE id = 'ws_async_leak'`)
        .get() as { count: number };
      expect(leaked.count).toBe(0);
    } finally {
      sqlite.close();
    }
  });

  it('A6 rollback: an injected failure inside the deciding transaction rolls back Gate, Turn, Item, original commit, audit, and idempotency atomically', async () => {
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

    // Inject an abort on audit_events AFTER Gate update, decision Item insert, and Turn T5 update.
    const triggerDb = new Database(fixture.dbPath);
    try {
      triggerDb.exec(
        `CREATE TRIGGER fail_audit_insert BEFORE INSERT ON audit_events
         WHEN NEW.action = 'gate.respond'
         BEGIN SELECT RAISE(ABORT, 'injected_audit_failure'); END;`
      );
    } finally {
      triggerDb.close();
    }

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
        requestId: '77777777-7777-4777-8777-777777777771',
        expectedUpdatedAt: created.updatedAt,
        expectedGeneration: fixture.generation,
        expectedTurnRevision: 2,
      })
    ).rejects.toThrow('injected_audit_failure');

    // Restart worker and verify every bound record remained rolled back.
    await shutdownAllCoreStorageClients();
    expect((await getGate(fixture.dataRoot, fixture.target, approvalId))?.state).toBe('pending');
    const turn = await readGateParentTurn(fixture.dataRoot, fixture.target, {
      workspaceId: WORKSPACE_ID,
      threadId: THREAD_ID,
      turnId: fixture.turnId,
    });
    expect(turn?.status).toBe('Waiting');
    expect(turn?.revision).toBe(2);
    expect(turn?.items.map((i) => i.type)).toEqual(['approval-request']);

    // Persisted-format check: 0 lifecycle_original_commits for G_1/T5 and 0 idempotency rows.
    const checkDb = new Database(fixture.dbPath, { readonly: true });
    try {
      const commits = checkDb
        .prepare(
          `SELECT COUNT(*) AS count FROM lifecycle_original_commits WHERE edge_id IN ('G_1', 'T5')`
        )
        .get() as { count: number };
      const idem = checkDb.prepare(`SELECT COUNT(*) AS count FROM idempotency_requests`).get() as {
        count: number;
      };
      expect(commits.count).toBe(0);
      expect(idem.count).toBe(0);
    } finally {
      checkDb.close();
    }
  });

  it('B1: enforces one end-to-end deadline from Main submission (queue expiry refuses before SQL; post-dispatch timeout returns unknown; lock timeout returns ControlStoreBusyError)', async () => {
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

    // 1. Direct lock contention (external EXCLUSIVE lock) with 20 ms budget -> ControlStoreBusyError
    //    and Gate stays pending.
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
    expect((await getGate(fixture.dataRoot, fixture.target, approvalId1))?.state).toBe('pending');

    // 2. Queued behind a 150 ms write: a 20 ms write MUST reject on Main within bounded time as
    //    `unknown` AND be rejected by the worker BEFORE starting SQL so it never commits late!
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

    // Hold an external lock for 160 ms while write #1 waits inside the worker (up to 500 ms),
    // and immediately enqueue write #2 behind it with timeoutMs = 20.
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

    const startedSecond = performance.now();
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
    const elapsedSecondMs = performance.now() - startedSecond;
    expect(elapsedSecondMs).toBeLessThan(120);

    // Wait for write #1 and the worker queue to drain cleanly.
    await firstWrite.catch(() => undefined);
    clearTimeout(releaseTimer);
    await new Promise((r) => setTimeout(r, 40));

    // Crucially: write #2 was refused BEFORE starting SQL on the worker -> Gate 2 MUST still be pending!
    expect((await getGate(fixture.dataRoot, fixture.target, approvalId2))?.state).toBe('pending');
  });
});

// ---------------------------------------------------------------------------
// Block 3: Sustained Off-Main Workload Latency Budget (B5: p99 <= 20ms & p99.9 <= 50ms)
// ---------------------------------------------------------------------------

describe('Main-loop latency budget on sustained off-Main Gate workload', () => {
  it('keeps Main event-loop delay p99 <= 20 ms AND p99.9 <= 50 ms across 500 off-Main Gate operations (B5)', async () => {
    const fixture = createPublicGateFixture();

    // Pre-seed 100 independent active Threads + Running Turns BEFORE enabling the latency monitor
    // so zero Main-thread fixture SQL runs inside the measured window.
    const cycles = 100;
    const workloadPairs: Array<{ readonly threadId: string; readonly turnId: string }> = [];
    const seedDb = new Database(fixture.dbPath);
    try {
      const now = '2026-12-22T00:00:00.000Z';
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
            JSON.stringify({
              id: turnId,
              threadId,
              startedAt: now,
              deadlineAt: '2027-01-01T00:00:00.000Z',
            })
          );
          workloadPairs.push({ threadId, turnId });
        }
      })();
    } finally {
      seedDb.close();
    }

    // Warm up the off-Main worker thread before measuring steady-state Main-loop latency.
    const warmLineage = await readGateLineage(fixture.dataRoot, fixture.target, 'ap_missing');
    expect(warmLineage).toBeNull();

    // 100 cycles * (createGate + public approval.respond [lineage + write] + getGate + readGateParentTurn)
    // = 500 off-Main SQLite operations with zero Main-thread SQLite I/O.
    const monitor = monitorEventLoopDelay({ resolution: 1 });
    monitor.enable();
    try {
      for (let i = 0; i < cycles; i += 1) {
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

        const gate = await getGate(fixture.dataRoot, fixture.target, gateId);
        expect(gate?.state).toBe('resolved');

        const turn = await readGateParentTurn(fixture.dataRoot, fixture.target, {
          workspaceId: WORKSPACE_ID,
          threadId,
          turnId,
        });
        expect(turn?.status).toBe('Queued');
      }
    } finally {
      monitor.disable();
    }

    const p99Ms = monitor.percentile(99) / 1_000_000;
    const p999Ms = monitor.percentile(99.9) / 1_000_000;
    expect(monitor.count).toBeGreaterThanOrEqual(50);
    expect(p99Ms).toBeLessThanOrEqual(20);
    expect(p999Ms).toBeLessThanOrEqual(50);
  });
});
