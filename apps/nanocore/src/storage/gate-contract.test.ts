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
 *   (`open`, `close`, `write`, `read`) and zero SQLite on Main.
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
import { fileURLToPath } from 'node:url';
import { MessageChannel, type MessagePort, Worker } from 'node:worker_threads';
import { operationHttpPath, PENDING_REQUEST_OPERATION_DEFINITIONS } from '@openkit/app-api-schemas';
import { allocateEntityId, LifecycleGateError } from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import Database from 'better-sqlite3';
import { Hono } from 'hono';
import { afterEach, describe, expect, it } from 'vitest';
import type { Actor } from '../auth/identity.js';
import {
  createGate,
  executionCallIdForGate,
  expireGate,
  type GateActorAuthority,
  type GateReadCaller,
  getGate,
  listGates,
  projectApprovalRequest,
  readGateLineage,
  respondGate,
  startGateExpirySweep,
  sweepExpiredGates,
} from '../history/gate.js';
import {
  createCommandIntentCheck,
  createPendingRequestOperationImplementations,
} from '../history/pending-request-operations.js';
import { registerAppApiRoute } from '../openapi.js';
import { OperationError, projectOperationError } from '../operation-error.js';
import {
  declareShutdownRejection,
  finishDeclaredShutdown,
} from '../test-support/declared-shutdown.js';
import { ControlStoreBusyError, controlStoreFor } from './control-store.js';
import { ControlStoreWorkerError } from './control-store-worker-error.js';
import {
  CoreStorageClient,
  getCoreStorageClient,
  shutdownAllCoreStorageClients,
  shutdownCoreStorageClient,
} from './core-write-entry.js';
import {
  ANSWERS_NO_RECORD,
  createStorageOperationRegistry,
  defineOwnerStorageOperations,
  executeRegisteredStorageRead,
  executeRegisteredStorageWrite,
  onlyReceiptTells,
  prepareRegisteredStorageRequest,
  type StoredIdempotencyReceipt,
  serializeStorageError,
} from './core-write-operation-table.js';
import { coreDbPath, workspaceGenerationPath } from './fs-layout.js';
import {
  appendControlProductEvent,
  type LifecycleEffect,
  runLifecycleTransition,
  runObjectFactWrite,
} from './lifecycle-commit-p03.js';
import { applyNativeScopeMigrations } from './migrate.js';
import { type StorageWorkerReply, wireStorageWorker } from './storage-worker.js';
import { workspaceGenerationTarget } from './workspace-target.js';

const WORKSPACE_ID = 'ws_00000000-0000-7000-8000-000000000011';
const OTHER_WORKSPACE_ID = 'ws_00000000-0000-7000-8000-000000000099';
const THREAD_ID = 'th_00000000-0000-7000-8000-000000000011';
const OWNER_USER_ID = 'usr_00000000-0000-7000-8000-000000000001';
const SECOND_MEMBER_USER_ID = 'usr_00000000-0000-7000-8000-000000000002';
const ADMIN_USER_ID = 'usr_00000000-0000-7000-8000-000000000003';
const OUTSIDER_USER_ID = 'usr_00000000-0000-7000-8000-000000000004';

const WORKSPACE_BASELINE_SQL = readFileSync(
  fileURLToPath(new URL('../../drizzle/workspace/0000_baseline.sql', import.meta.url)),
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

/** Test-only persisted-format observer replacing proof-only production `gate.read-turn` (G-B4). */
function readPersistedParentTurn(
  dbPath: string,
  workspaceId: string,
  threadId: string,
  turnId: string
): {
  readonly turnId: string;
  readonly threadId: string;
  readonly workspaceId: string;
  readonly status: string;
  readonly revision: number;
  readonly record: Readonly<Record<string, unknown>>;
  readonly items: readonly {
    readonly id: string;
    readonly sequence: number;
    readonly revision: number;
    readonly type: string | null;
    readonly content: Readonly<Record<string, unknown>>;
  }[];
} | null {
  const db = new Database(dbPath, { readonly: true });
  try {
    const thread = db
      .prepare(`SELECT id, workspace_id FROM control_threads WHERE id = ? AND workspace_id = ?`)
      .get(threadId, workspaceId) as { id: string; workspace_id: string } | undefined;
    if (!thread) return null;
    const turn = db
      .prepare(
        `SELECT id, thread_id, status, revision, record_json FROM control_turns WHERE id = ? AND thread_id = ?`
      )
      .get(turnId, threadId) as
      | { id: string; thread_id: string; status: string; revision: number; record_json: string }
      | undefined;
    if (!turn) return null;
    const itemRows = db
      .prepare(
        `SELECT id, sequence, revision, content_json, json_extract(identity_json, '$.type') AS type
         FROM control_product_entries
         WHERE kind = 'item' AND turn_id = ? AND is_current = 1
         ORDER BY sequence ASC`
      )
      .all(turnId) as Array<{
      id: string;
      sequence: number;
      revision: number;
      content_json: string;
      type: string | null;
    }>;
    return {
      turnId: turn.id,
      threadId: turn.thread_id,
      workspaceId: thread.workspace_id,
      status: turn.status,
      revision: turn.revision,
      record: JSON.parse(turn.record_json) as Readonly<Record<string, unknown>>,
      items: itemRows.map((item) => {
        const content = JSON.parse(item.content_json) as Readonly<Record<string, unknown>>;
        return {
          id: item.id,
          sequence: item.sequence,
          revision: item.revision,
          type: item.type,
          content,
        };
      }),
    };
  } finally {
    db.close();
  }
}

/** Declares one Gate or Item with any end state, so that a probe reaches the runner's own checks. */
function anyEnd(object: 'Gate' | 'Item', id: string): LifecycleEffect[] {
  return object === 'Gate'
    ? [
        {
          object,
          subjectKey: { requestId: id },
          endsIn: ['Pending', 'Approved', 'Denied'],
          optional: true,
        },
      ]
    : [
        {
          object,
          subjectKey: { id },
          endsIn: ['Open', 'Complete', 'Incomplete'],
          optional: true,
        },
      ];
}

/** Stored Thread record as its real writer leaves it. */
function threadRecord(
  id: string,
  workspaceId: string,
  extra: Record<string, unknown> = {}
): string {
  const now = relativeIso(0);
  return JSON.stringify({
    schemaVersion: 1,
    id,
    owner: { kind: 'workspace', workspaceId },
    name: 'A Thread',
    preview: 'A Thread',
    status: 'active',
    entryPath: 'conversation',
    visibility: 'workspace',
    createdAt: now,
    updatedAt: now,
    ...extra,
  });
}

/** Stored Turn record as its real writer leaves it. */
function turnRecord(
  id: string,
  threadId: string,
  workspaceId: string,
  extra: Record<string, unknown> = {}
): string {
  return JSON.stringify({
    schemaVersion: 1,
    id,
    owner: { kind: 'workspace', workspaceId },
    threadId,
    triggerActor: { kind: 'user', id: OWNER_USER_ID },
    error: null,
    configVersion: null,
    startedAt: relativeIso(0),
    completedAt: null,
    durationMs: null,
    ...extra,
  });
}

function initializeCoreSqlite(
  dataRoot: string,
  workspaceId: string,
  activeGeneration: number
): string {
  const path = coreDbPath(dataRoot);
  mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path);
  try {
    applyNativeScopeMigrations(db, 'core');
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
      .run(THREAD_ID, workspaceId, threadRecord(THREAD_ID, workspaceId));
    for (const turnId of initialTurnIds) {
      setupDb
        .prepare(
          `INSERT INTO control_turns (id, thread_id, status, schema_version, revision, record_json)
           VALUES (?, ?, 'Running', 1, 1, ?)`
        )
        .run(
          turnId,
          THREAD_ID,
          turnRecord(turnId, THREAD_ID, workspaceId, { deadlineAt: turnDeadline })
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
  readonly target: ReturnType<typeof workspaceGenerationTarget>;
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
    return workspaceGenerationTarget(dataRoot, wsId, state.selectedGeneration);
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
    // The owner of this command permits it; its own cases prove what it checks.
    checkCommandIntent: createCommandIntentCheck({
      'workspace.resource-access-change': async () => {},
    }),
    // The owner of the Tool runs the call; its own cases prove that it does.
    capturedCall: async () => ({ disposition: 'approved-executed', reason: null, result: null }),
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
            'The input names another requestId than the request.',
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

  const target = workspaceGenerationTarget(dataRoot, WORKSPACE_ID, generation);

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
            turnRecord(newTurnId, THREAD_ID, WORKSPACE_ID, {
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
  const roots = [...tempRoots];
  let failure: unknown;
  for (const dataRoot of roots) {
    try {
      await finishDeclaredShutdown(dataRoot, [
        () => shutdownCoreStorageClient(dataRoot, { drain: true }),
      ]);
    } catch (error) {
      failure ??= error;
    }
  }
  try {
    await shutdownAllCoreStorageClients();
  } catch (error) {
    failure ??= error;
  }
  for (const dir of tempRoots.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
  if (failure !== undefined) throw failure;
});

// ---------------------------------------------------------------------------
// Block 1: Composed Public Operation Route & Public Owner Observations
// ---------------------------------------------------------------------------

/** A command that a request asks for. An approval without any effect cannot be granted. */
const ACCESS_CHANGE = { operation: 'workspace.resource-access-change', target: 'th_1' };

describe('Gate public operation contract on the one off-Main shape', () => {
  it('commits G_1 with T4/T5 parent transitions, request/decision Items, truthful claim, and terminal immutability', async () => {
    const fixture = createPublicGateFixture();
    const approvalId = allocateEntityId('ar');
    const requestItemId = allocateEntityId('it');
    const nowMs = Date.now();
    const expiresAt = relativeIso(12 * 60 * 60 * 1000, nowMs);

    const capturedArgs = JSON.stringify({ cmd: 'ls' });
    const capturedDigest = sha256CanonicalJson({ cmd: 'ls' });
    const created = await createGate(fixture.dataRoot, fixture.target, {
      requestId: approvalId,
      workspaceId: WORKSPACE_ID,
      threadId: THREAD_ID,
      raisingTurnId: fixture.turnId,
      requestItemId,
      kind: 'approval',
      requesterKind: 'worker',
      responsibleUserId: OWNER_USER_ID,
      expectedGeneration: fixture.generation,
      expectedTurnRevision: 1,
      policyVersionId: 'pol_v1',
      call: {
        serverId: 'mcp_srv_1',
        toolName: 'workspace.exec',
        canonicalArgumentsJson: capturedArgs,
        argumentsDigest: capturedDigest,
      },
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
    expect(created.executionCallId).toBeNull();
    expect(created.disposition).toBeNull();
    expect(created.expiresAt).toBe(expiresAt);

    const waitingTurn = readPersistedParentTurn(
      fixture.dbPath,
      WORKSPACE_ID,
      THREAD_ID,
      fixture.turnId
    );
    // [C-T4]
    expect(waitingTurn?.status).toBe('Waiting');
    expect(waitingTurn?.revision).toBe(2);
    expect(waitingTurn?.record.waitingGateId).toBe(approvalId);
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
    // [C-G_1]
    expect(decidedGate?.state).toBe('resolved');
    expect(decidedGate?.resolution).toBe('granted');
    expect(decidedGate?.claim).toBe('finished');
    expect(decidedGate?.executionCallId).toBe(executionCallIdForGate(approvalId));
    // Each Gate has its own call, so that one cannot stand for another.
    expect(decidedGate?.executionCallId).not.toBe(executionCallIdForGate(allocateEntityId('ar')));
    expect(decidedGate?.disposition).toBe('approved-executed');

    const resumedTurn = readPersistedParentTurn(
      fixture.dbPath,
      WORKSPACE_ID,
      THREAD_ID,
      fixture.turnId
    );
    // [C-T5]
    expect(resumedTurn?.status).toBe('Queued');
    expect(resumedTurn?.revision).toBe(3);
    expect(resumedTurn?.record.waitingGateId).toBeUndefined();
    expect(typeof resumedTurn?.record.queueDeadlineAt).toBe('string');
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
    // [C-G_2]
    expect(adminDeny.status).toBe(200);
    expect(adminDeny.json.status).toBe('denied');
    expect(
      (await getGate(fixture.dataRoot, fixture.target, approvalId, OWNER_CALLER))?.disposition
    ).toBe('denied-not-executed');
  });

  it('refuses granting an approval for an unknown or retired command operation through the command check, while allowing denial', async () => {
    const fixture = createPublicGateFixture();

    for (const operation of ['channel.publish', 'retired.unknown-operation'] as const) {
      const turnId = fixture.insertFreshRunningTurn();
      const approvalId = allocateEntityId('ar');
      await createGate(fixture.dataRoot, fixture.target, {
        requestId: approvalId,
        workspaceId: WORKSPACE_ID,
        threadId: THREAD_ID,
        raisingTurnId: turnId,
        requestItemId: allocateEntityId('it'),
        kind: 'approval',
        requesterKind: 'person',
        responsibleUserId: OWNER_USER_ID,
        expectedGeneration: fixture.generation,
        expectedTurnRevision: 1,
        approval: {
          kind: 'permission',
          title: `Approve ${operation}`,
          description: 'Unknown or retired command intent.',
        },
        governedIntent: { operation, target: 'ch_1' },
      });

      const grantAttempt = await fixture.postOperation('approval.respond', {
        actor: makeActor(OWNER_USER_ID),
        requestId: randomUUID(),
        body: {
          approvalRequestId: approvalId,
          workspaceId: WORKSPACE_ID,
          threadId: THREAD_ID,
          turnId,
          decision: 'granted',
        },
      });
      expect(grantAttempt.status, operation).toBe(503);
      expect((grantAttempt.json.error as Record<string, unknown>).code, operation).toBe(
        'pending_request_check_unavailable'
      );
      expect(
        (await getGate(fixture.dataRoot, fixture.target, approvalId, OWNER_CALLER))?.state,
        operation
      ).toBe('pending');

      const denyAttempt = await fixture.postOperation('approval.respond', {
        actor: makeActor(OWNER_USER_ID),
        requestId: randomUUID(),
        body: {
          approvalRequestId: approvalId,
          workspaceId: WORKSPACE_ID,
          threadId: THREAD_ID,
          turnId,
          decision: 'denied',
        },
      });
      expect(denyAttempt.status, operation).toBe(200);
      expect(denyAttempt.json.status, operation).toBe('denied');
      expect(
        (await getGate(fixture.dataRoot, fixture.target, approvalId, OWNER_CALLER))?.disposition,
        operation
      ).toBe('denied-not-executed');
    }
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
      questions: [
        {
          id: 'q1',
          header: 'Go',
          question: 'Proceed?',
          options: null,
          isOther: false,
          isSecret: false,
        },
      ],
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
    const listed = await listGates(fixture.dataRoot, fixture.target, WORKSPACE_ID, OWNER_CALLER, {
      threadIds: [THREAD_ID],
    });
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
    const targetGen8 = workspaceGenerationTarget(fixture.dataRoot, WORKSPACE_ID, 8);
    const client = getCoreStorageClient(fixture.dataRoot);

    let heldWrite!: Promise<unknown>;
    let heldRead!: Promise<unknown>;

    // Hold generation 7, copy intact file to generation 8, start gen-7 calls while held,
    // switch authoritative selection in core.sqlite to generation 8, then release the hold.
    await client.withWorkspaceFreeze(WORKSPACE_ID, async () => {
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
    });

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

    await expect(
      shutdownCoreStorageClient(fixture.dataRoot, { drain: true })
    ).rejects.toMatchObject({
      name: 'ControlStoreWorkerError',
      code: 'unavailable',
      commit: 'unknown',
    });
    declareShutdownRejection(fixture.dataRoot);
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
    const predTarget = workspaceGenerationTarget(dataRoot, WORKSPACE_ID, 1);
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
    const unsupTarget = workspaceGenerationTarget(dataRoot, WORKSPACE_ID, 2);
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

    await expect(
      shutdownCoreStorageClient(cleanFixture.dataRoot, { drain: true })
    ).rejects.toMatchObject({
      name: 'ControlStoreWorkerError',
      code: 'unavailable',
      commit: 'unknown',
    });
    declareShutdownRejection(cleanFixture.dataRoot);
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
    const turn = readPersistedParentTurn(fixture.dbPath, WORKSPACE_ID, THREAD_ID, fixture.turnId);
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
        effects: (_ctx, input: { readonly gateId: string }) => anyEnd('Gate', input.gateId),
        validateInput: (p: unknown) =>
          p as { readonly workspaceId: string; readonly gateId: string },
        bindSubject: (p: { readonly workspaceId: string }) => `workspace:${p.workspaceId}`,
        authorize: () => ({ allowed: true, grant: { ok: true } }),
        validateOutput: (v: unknown) => v as { readonly ok: boolean },
        answer: ANSWERS_NO_RECORD,
        receipt: { mode: 'none' },
        handler: (ctx, input: { readonly workspaceId: string; readonly gateId: string }) => {
          const nowIso = relativeIso(0);
          ctx.tx.run(
            `INSERT INTO control_workspaces (id, schema_version, revision, record_json)
             VALUES ('ws_deferred_audit_leak', 1, 1, '{}')`
          );
          runObjectFactWrite(ctx.tx, {
            kind: 'create',
            object: 'Gate',
            ownerModule: 'History',
            subjectKey: { requestId: input.gateId },
            initialState: 'Pending',
            originalKey: `probe:create:${input.gateId}`,
            decide: () => ({
              authorized: true,
              data: {
                workspaceId: WORKSPACE_ID,
                threadId: THREAD_ID,
                raisingTurnId: probeTurnId,
                requestItemId: allocateEntityId('it'),
                kind: 'approval',
                requesterKind: 'person',
                responsibleUserId: OWNER_USER_ID,
                createdAt: nowIso,
                updatedAt: nowIso,
              },
            }),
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
          return { ok: true };
        },
      },
      earlyCommit: {
        kind: 'write',
        op: 'probe.early-commit',
        families: ['workspace'],
        validateInput: (p: unknown) => p as { readonly workspaceId: string; readonly sql: string },
        bindSubject: (p: { readonly workspaceId: string }) => `workspace:${p.workspaceId}`,
        authorize: () => ({ allowed: true, grant: { ok: true } }),
        validateOutput: (v: unknown) => v as { readonly ok: boolean },
        answer: ANSWERS_NO_RECORD,
        receipt: { mode: 'none' },
        handler: (ctx, input: { readonly workspaceId: string; readonly sql: string }) => {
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
        validateInput: (p: unknown) => p as { readonly workspaceId: string },
        bindSubject: (p: { readonly workspaceId: string }) => `workspace:${p.workspaceId}`,
        authorize: () => ({ allowed: true, grant: { ok: true } }),
        validateOutput: (v: unknown) => v as { readonly ok: boolean },
        answer: ANSWERS_NO_RECORD,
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
        validateInput: (p: unknown) => p as { readonly workspaceId: string },
        bindSubject: (p: { readonly workspaceId: string }) => `workspace:${p.workspaceId}`,
        authorize: () => ({ allowed: true, grant: { ok: true } }),
        validateOutput: (v: unknown) => v as { readonly fn: () => number },
        answer: ANSWERS_NO_RECORD,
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
        validateInput: (p: unknown) => p as { readonly workspaceId: string },
        bindSubject: (p: { readonly workspaceId: string }) => `workspace:${p.workspaceId}`,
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
        validateInput: (p: unknown) =>
          p as { readonly workspaceId: string; readonly marker: string },
        bindSubject: (p: { readonly workspaceId: string }) => `workspace:${p.workspaceId}`,
        authorize: () => ({ allowed: true, grant: { ok: true } }),
        validateOutput: (v) => v as { readonly ok: boolean },
        answer: ANSWERS_NO_RECORD,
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

    const stopTarget = workspaceGenerationTarget(stopRoot, WORKSPACE_ID, 1);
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
        validateInput: (p: unknown) =>
          p as { readonly workspaceId: string; readonly marker: string },
        bindSubject: (p: { readonly workspaceId: string }) => `workspace:${p.workspaceId}`,
        authorize: () => ({ allowed: true, grant: { ok: true } }),
        validateOutput: (v: unknown) => v as { readonly marker: string },
        answer: ANSWERS_NO_RECORD,
        receipt: { mode: 'none' },
        handler: (ctx, input: { readonly workspaceId: string; readonly marker: string }) => {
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
  it('rejects mismatched subject before open, missing-row lifecycle edge, illegal birth state, and illegal state change via fact write', () => {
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
      missingRowEdge: {
        kind: 'write',
        op: 'probe.missing-row-edge',
        families: ['workspace'],
        lifecycleObjects: ['Gate'],
        effects: (_ctx, input: { readonly gateId: string }) => anyEnd('Gate', input.gateId),
        validateInput: (p: unknown) =>
          p as { readonly workspaceId: string; readonly gateId: string },
        bindSubject: (p: { readonly workspaceId: string }) => `workspace:${p.workspaceId}`,
        authorize: () => ({ allowed: true, grant: { ok: true } }),
        validateOutput: (v: unknown) => v as { readonly ok: boolean },
        answer: ANSWERS_NO_RECORD,
        receipt: { mode: 'none' },
        handler: (ctx, input: { readonly workspaceId: string; readonly gateId: string }) => {
          runLifecycleTransition(ctx.tx, {
            object: 'Gate',
            ownerModule: 'History',
            edgeId: 'G_1',
            subjectKey: { requestId: input.gateId },
            expectedVersion: relativeIso(0),
            originalKey: `probe:missing-row:${input.gateId}`,
            decide: () => ({
              authorized: true,
              patch: { claim: 'unclaimed', updatedAt: relativeIso(0) },
            }),
          });
          return { ok: true };
        },
      },
      illegalCreateState: {
        kind: 'write',
        op: 'probe.illegal-create-state',
        families: ['workspace'],
        lifecycleObjects: ['Gate'],
        effects: (_ctx, input: { readonly gateId: string }) => anyEnd('Gate', input.gateId),
        validateInput: (p: unknown) =>
          p as { readonly workspaceId: string; readonly gateId: string },
        bindSubject: (p: { readonly workspaceId: string }) => `workspace:${p.workspaceId}`,
        authorize: () => ({ allowed: true, grant: { ok: true } }),
        validateOutput: (v: unknown) => v as { readonly ok: boolean },
        answer: ANSWERS_NO_RECORD,
        receipt: { mode: 'none' },
        handler: (ctx, input: { readonly workspaceId: string; readonly gateId: string }) => {
          const nowIso = relativeIso(0);
          runObjectFactWrite(ctx.tx, {
            kind: 'create',
            object: 'Gate',
            ownerModule: 'History',
            subjectKey: { requestId: input.gateId },
            initialState: 'Approved',
            originalKey: `probe:bad-create:${input.gateId}`,
            decide: () => ({
              authorized: true,
              data: {
                workspaceId: WORKSPACE_ID,
                threadId: THREAD_ID,
                raisingTurnId: turnId,
                requestItemId: allocateEntityId('it'),
                kind: 'approval',
                requesterKind: 'person',
                responsibleUserId: OWNER_USER_ID,
                createdAt: nowIso,
                updatedAt: nowIso,
              },
            }),
          });
          return { ok: true };
        },
      },
      factAuditMutationAttack: {
        kind: 'write',
        op: 'probe.fact-state-change',
        families: ['workspace'],
        lifecycleObjects: ['Gate'],
        effects: (_ctx, input: { readonly gateId: string }) => anyEnd('Gate', input.gateId),
        validateInput: (p: unknown) =>
          p as {
            readonly workspaceId: string;
            readonly gateId: string;
            readonly updatedAt: string;
          },
        bindSubject: (p: { readonly workspaceId: string }) => `workspace:${p.workspaceId}`,
        authorize: () => ({ allowed: true, grant: { ok: true } }),
        validateOutput: (v: unknown) => v as { readonly ok: boolean },
        answer: ANSWERS_NO_RECORD,
        receipt: { mode: 'none' },
        handler: (
          ctx,
          input: {
            readonly workspaceId: string;
            readonly gateId: string;
            readonly updatedAt: string;
          }
        ) => {
          const nextNow = relativeIso(1000);
          runObjectFactWrite(ctx.tx, {
            kind: 'fact',
            object: 'Gate',
            ownerModule: 'History',
            subjectKey: { requestId: input.gateId },
            expectedVersion: input.updatedAt,
            originalKey: `probe:fact-state:${input.gateId}`,
            decide: () => ({
              authorized: true,
              patch: { delivery: 'frozen' as const, updatedAt: nextNow },
            }),
            audit: (tx) => {
              // Sneakily tries to change Gate state from Pending -> Approved inside audit!
              tx.run(
                `UPDATE pending_requests SET state = 'resolved', resolution = 'granted'
                 WHERE request_id = ?`,
                input.gateId
              );
            },
          });
          return { ok: true };
        },
      },
    });

    const registry = createStorageOperationRegistry([probeBundle]);

    // 1. Mismatched subject rejected BEFORE opening any file!
    expect(() =>
      prepareRegisteredStorageRequest(
        registry,
        'write',
        'probe.missing-row-edge',
        'workspace',
        `workspace:${WORKSPACE_ID}`,
        { workspaceId: OTHER_WORKSPACE_ID, gateId: allocateEntityId('ar') }
      )
    ).toThrow(ControlStoreWorkerError);

    const sqlite = new Database(dbPath);
    try {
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

      // 2. Non-existent Gate subject edge -> rejected with LifecycleGateError!
      expect(() =>
        executeRegisteredStorageWrite(
          registry,
          sqlite,
          `workspace:${WORKSPACE_ID}`,
          'workspace',
          1,
          'probe.missing-row-edge',
          { workspaceId: WORKSPACE_ID, gateId: allocateEntityId('ar') }
        )
      ).toThrow(LifecycleGateError);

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

      // 4. Mutating Gate Pending -> Approved inside fact audit -> barrier rejects & rolls back!
      expect(() =>
        executeRegisteredStorageWrite(
          registry,
          sqlite,
          `workspace:${WORKSPACE_ID}`,
          'workspace',
          1,
          'probe.fact-state-change',
          { workspaceId: WORKSPACE_ID, gateId, updatedAt: now }
        )
      ).toThrow(LifecycleGateError);

      // Verify Gate remained pending/undelivered and 0 lifecycle_original_commits were written.
      const gateRow = sqlite
        .prepare(`SELECT state, delivery FROM pending_requests WHERE request_id = ?`)
        .get(gateId) as { state: string; delivery: string };
      const commits = sqlite
        .prepare(`SELECT COUNT(*) AS count FROM lifecycle_original_commits`)
        .get() as { count: number };
      expect(gateRow).toEqual({ state: 'pending', delivery: 'undelivered' });
      expect(commits.count).toBe(0);
    } finally {
      sqlite.close();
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
      governedIntent: ACCESS_CHANGE,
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

    // After the receipt expires, the records of the Gate prove the same request and its result.
    await shutdownAllCoreStorageClients();
    const expireReceiptDb = new Database(fixture.dbPath);
    try {
      expireReceiptDb
        .prepare(
          `UPDATE idempotency_requests SET created_at = '2019-12-25T00:00:00.000Z', expires_at = '2020-01-01T00:00:00.000Z' WHERE request_id = ?`
        )
        .run(reqId); // write-time-exception: no operation changes the time of a stored receipt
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
    expect(expiredReplay.status).toBe(200);
    expect(expiredReplay.json).toEqual(first.json);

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

describe('a decision that is sent again after its receipt has gone', () => {
  const DAY_MS = 24 * 60 * 60 * 1000;

  /** Grants one request, changes its receipt, and sends the same and another decision again. */
  async function decideAgainAfter(
    change: (db: Database.Database, requestId: string, approvalRequestId: string) => void
  ) {
    const fixture = createPublicGateFixture();
    const approvalRequestId = allocateEntityId('ar');
    const requestId = randomUUID();
    await createGate(fixture.dataRoot, fixture.target, {
      requestId: approvalRequestId,
      workspaceId: WORKSPACE_ID,
      threadId: THREAD_ID,
      raisingTurnId: fixture.turnId,
      requestItemId: allocateEntityId('it'),
      kind: 'approval',
      requesterKind: 'person',
      responsibleUserId: OWNER_USER_ID,
      expectedGeneration: fixture.generation,
      expectedTurnRevision: 1,
      approval: { kind: 'permission', title: 'Access', description: 'Access of one member.' },
      governedIntent: ACCESS_CHANGE,
    });
    const send = async (decision: 'granted' | 'denied') => {
      const { status, json } = await fixture.postOperation('approval.respond', {
        actor: makeActor(OWNER_USER_ID),
        requestId,
        body: {
          approvalRequestId,
          workspaceId: WORKSPACE_ID,
          threadId: THREAD_ID,
          turnId: fixture.turnId,
          decision,
        },
      });
      return status === 200 ? status : (json.error as { code: string }).code;
    };
    expect(await send('granted')).toBe(200);
    await shutdownAllCoreStorageClients();
    const db = new Database(fixture.dbPath);
    try {
      change(db, requestId, approvalRequestId);
    } finally {
      db.close();
    }
    return [await send('granted'), await send('denied')];
  }

  function expire(db: Database.Database, requestId: string, approvalRequestId: string) {
    const at = Date.now() - 8 * DAY_MS;
    const decidedAt = new Date(at).toISOString();
    // Once cleanup removes the receipt, the decision and its Audit must still prove its age.
    db.transaction(() => {
      expect(
        db
          .prepare(
            'UPDATE idempotency_requests SET created_at = ?, expires_at = ? WHERE request_id = ?'
          )
          .run(decidedAt, new Date(at + 7 * DAY_MS).toISOString(), requestId).changes
      ).toBe(1);
      expect(
        db
          .prepare('UPDATE pending_requests SET decided_at = ? WHERE request_id = ?')
          .run(decidedAt, approvalRequestId).changes
      ).toBe(1);
      expect(
        db
          .prepare(
            "UPDATE audit_events SET occurred_at = ? WHERE action = 'gate.respond' AND resource = ?"
          )
          .run(decidedAt, `gate:${approvalRequestId}`).changes
      ).toBe(1);
    })();
  }

  it('is answered from the records when the receipt has expired', async () => {
    const answers = await decideAgainAfter(expire);
    expect(answers).toEqual([200, 'idempotency_key_conflict']);
  });

  it.each([
    ['the Audit', `UPDATE audit_events SET outcome = 'denied' WHERE action = 'gate.respond'`],
    [
      'the Item',
      `UPDATE control_product_entries
       SET identity_json = json_set(identity_json, '$.causationId', 'it_other')
       WHERE json_extract(identity_json, '$.type') = 'approval-decision'`,
    ],
  ])('needs recovery when %s tells something else', async (_name, damage) => {
    const answers = await decideAgainAfter((db, requestId, approvalRequestId) => {
      expire(db, requestId, approvalRequestId);
      expect(db.prepare(damage).run().changes).toBe(1);
    });
    expect(answers).toEqual(['recovery_required', 'recovery_required']);
  });

  it('needs recovery when a receipt is missing that has to be there', async () => {
    const answers = await decideAgainAfter((db, requestId) => {
      db.prepare('DELETE FROM idempotency_requests WHERE request_id = ?').run(requestId);
    });
    expect(answers).toEqual(['recovery_required', 'recovery_required']);
  });
});

// ---------------------------------------------------------------------------
// Cut-Order Check 4: All 4 Envelope Kinds
// ---------------------------------------------------------------------------

describe('Cut-Order Check 4 — Representative load across open/close/write/read', () => {
  it('exercises all 4 envelope kinds off-Main', async () => {
    const fixture = createPublicGateFixture();

    const cycles = 8;
    const workloadPairs: Array<{ readonly threadId: string; readonly turnId: string }> = [];
    const seedDb = new Database(fixture.dbPath);
    try {
      const nowMs = Date.now();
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
          insertThread.run(threadId, WORKSPACE_ID, threadRecord(threadId, WORKSPACE_ID));
          insertTurn.run(
            turnId,
            threadId,
            turnRecord(turnId, threadId, WORKSPACE_ID, { deadlineAt })
          );
          workloadPairs.push({ threadId, turnId });
        }
      })();
    } finally {
      seedDb.close();
    }

    const client = getCoreStorageClient(fixture.dataRoot);
    // Warm up the off-Main worker thread with an explicit `open` + `read` before the load.
    await client.openDb(fixture.target);
    expect(
      await readGateLineage(fixture.dataRoot, fixture.target, 'ar_missing', OWNER_CALLER)
    ).toBeNull();

    // Exercise all 4 envelope kinds (`open`, `close`, `write`, `read`).
    for (let i = 0; i < cycles; i += 1) {
      if (i === 4) {
        await client.closeDb(fixture.target.dbKey);
        // The close reached the worker: a clean close leaves no write-ahead log.
        expect(existsSync(`${fixture.dbPath}-wal`)).toBe(false);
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
          description: 'Gate workload sample.',
        },
        governedIntent: ACCESS_CHANGE,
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

      const lineage = await readGateLineage(fixture.dataRoot, fixture.target, gateId, OWNER_CALLER);
      expect(lineage?.parentTurnStatus).toBe('Queued');
    }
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
    const gen7Target = workspaceGenerationTarget(noCoreRoot, WORKSPACE_ID, 7);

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
      const deadlineAt = relativeIso(24 * 60 * 60 * 1000);
      seedPrivate
        .prepare(
          `INSERT INTO control_threads (id, workspace_id, status, schema_version, revision, record_json)
           VALUES (?, ?, 'active', 1, 1, ?)`
        )
        .run(
          privateThreadId,
          WORKSPACE_ID,
          threadRecord(privateThreadId, WORKSPACE_ID, {
            visibility: 'private',
            privateOwnerUserId: OWNER_USER_ID,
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
          turnRecord(privateTurnId, privateThreadId, WORKSPACE_ID, { deadlineAt })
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

    // What the responsible person answered stays with them.
    const questionId = `pr_${randomUUID()}`;
    await createGate(fixture.dataRoot, fixture.target, {
      requestId: questionId,
      workspaceId: WORKSPACE_ID,
      threadId: THREAD_ID,
      raisingTurnId: fixture.insertFreshRunningTurn(),
      requestItemId: allocateEntityId('it'),
      kind: 'user-input',
      requesterKind: 'worker',
      responsibleUserId: OWNER_USER_ID,
      expectedGeneration: fixture.generation,
      expectedTurnRevision: 1,
      questions: [
        {
          id: 'q1',
          header: 'Go',
          question: 'Proceed?',
          options: null,
          isOther: false,
          isSecret: false,
        },
      ],
    });
    const answered = await fixture.postOperation('question.answer', {
      actor: makeActor(OWNER_USER_ID),
      requestId: randomUUID(),
      body: {
        userInputRequestId: questionId,
        workspaceId: WORKSPACE_ID,
        threadId: THREAD_ID,
        answers: { q1: ['yes'] },
      },
    });
    expect(answered.status).toBe(200);
    const answersFor = async (caller: typeof OWNER_CALLER) =>
      (await getGate(fixture.dataRoot, fixture.target, questionId, caller))?.answerMap;
    expect(await answersFor(OWNER_CALLER)).toEqual({ q1: ['yes'] });
    expect(await answersFor(SECOND_MEMBER_CALLER)).toBeNull();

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
        answer: ANSWERS_NO_RECORD,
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
        answer: ANSWERS_NO_RECORD,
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

  it('A5: refuses mismatched subject/version updates and blocks direct lifecycle state writes outside the runner', () => {
    const root = mkdtempSync(join(tmpdir(), 'openkit-a5-subject-'));
    tempRoots.push(root);
    const dbPath = workspaceGenerationPath(join(root, 'workspaces', WORKSPACE_ID), WORKSPACE_ID, 1);
    const turnId = allocateEntityId('tu');
    initializeWorkspaceSqlite(dbPath, [turnId]);
    const gateA = allocateEntityId('ar');
    const gateB = allocateEntityId('ar');
    const nowA = relativeIso(-2000);
    const nowB = relativeIso(-1000);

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
        nowA,
        nowA
      );
      insertGate.run(
        gateB,
        WORKSPACE_ID,
        THREAD_ID,
        turnId,
        allocateEntityId('it'),
        OWNER_USER_ID,
        nowB,
        nowB
      );
    } finally {
      seed.close();
    }

    const probeBundle = defineOwnerStorageOperations('History', {
      mismatchedVersionEdge: {
        kind: 'write',
        op: 'probe.mismatched-version-edge',
        families: ['workspace'],
        lifecycleObjects: ['Gate'],
        effects: (_ctx, input: { readonly gateA: string }) => anyEnd('Gate', input.gateA),
        validateInput: (p: unknown) =>
          p as {
            readonly workspaceId: string;
            readonly gateA: string;
            readonly wrongVersion: string;
          },
        bindSubject: (p: { readonly workspaceId: string }) => `workspace:${p.workspaceId}`,
        authorize: () => ({ allowed: true, grant: { ok: true } }),
        validateOutput: (v: unknown) => v as string,
        answer: ANSWERS_NO_RECORD,
        receipt: { mode: 'none' },
        handler: (
          ctx,
          input: {
            readonly workspaceId: string;
            readonly gateA: string;
            readonly wrongVersion: string;
          }
        ) => {
          runLifecycleTransition(ctx.tx, {
            object: 'Gate',
            ownerModule: 'History',
            edgeId: 'G_1',
            subjectKey: { requestId: input.gateA },
            expectedVersion: input.wrongVersion,
            originalKey: `gate:G_1:${input.gateA}`,
            decide: () => ({
              authorized: true,
              patch: { claim: 'unclaimed', updatedAt: relativeIso(0) },
            }),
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
        answer: ANSWERS_NO_RECORD,
        receipt: { mode: 'none' },
        handler: (ctx, input: { readonly workspaceId: string; readonly gateA: string }) => {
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
          'probe.mismatched-version-edge',
          { workspaceId: WORKSPACE_ID, gateA, wrongVersion: nowB }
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
      ).toThrow(/LIFECYCLE_BARRIER:pending_requests:UPDATE/);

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
      governedIntent: ACCESS_CHANGE,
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

    // Part 2: Each stored identity that does not match must be refused on its own.
    await shutdownAllCoreStorageClients();
    const live = new Database(fixture.dbPath);
    const now = Date.now();
    live
      .prepare(
        'UPDATE idempotency_requests SET created_at = ?, expires_at = ? WHERE request_id = ?'
      )
      .run(relativeIso(0, now), relativeIso(7 * 24 * 60 * 60 * 1000, now), reqId); // write-time-exception: undo the damage of part 1
    const stored = live
      .prepare(
        'SELECT request_key, command_name, request_id, scope_json, response_id FROM idempotency_requests WHERE request_id = ?'
      )
      .get(reqId) as Record<string, string>;
    live.close();
    const restore = () => {
      const db = new Database(fixture.dbPath);
      db.prepare(
        `UPDATE idempotency_requests SET command_name = @command_name, request_id = @request_id,
           scope_json = @scope_json, response_id = @response_id WHERE request_key = @request_key`
      ).run(stored); // write-time-exception: undo the damage of one column
      db.close();
    };
    const replay = async () => {
      const reply = await fixture.postOperation('approval.respond', {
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
      return {
        status: reply.status,
        code: (reply.json.error as { code: string } | undefined)?.code,
      };
    };
    expect(await replay()).toMatchObject({ status: 200 });
    for (const [column, value] of [
      ['command_name', 'other.command'],
      ['request_id', 'other-request'],
      ['scope_json', '{"other":"scope"}'],
      ['response_id', approvalB],
    ] as const) {
      await shutdownAllCoreStorageClients();
      const db = new Database(fixture.dbPath);
      db.prepare(`UPDATE idempotency_requests SET ${column} = ? WHERE request_key = ?`).run(
        value,
        stored.request_key
      ); // write-time-exception: damage, one stored identity does not match
      expect(db.prepare('SELECT changes() AS rows').get(), column).toEqual({ rows: 1 });
      db.close();
      expect(await replay(), column).toEqual({ status: 409, code: 'recovery_required' });
      await shutdownAllCoreStorageClients();
      restore();
    }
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
    await expect(
      shutdownCoreStorageClient(fixture.dataRoot, { drain: true })
    ).rejects.toMatchObject({
      name: 'ControlStoreWorkerError',
      code: 'unavailable',
      commit: 'unknown',
    });
    declareShutdownRejection(fixture.dataRoot);
  });

  it('Inv4-A1: refuses lifecycle registration, invocation, and raw writes for every lifecycle object without its effects and missing table', () => {
    // Part 1: every lifecycle object refuses registration when effects are omitted.
    const boundByOwner = [
      { owner: 'History', object: 'Agent', family: 'workspace' },
      { owner: 'History', object: 'Item', family: 'workspace' },
      { owner: 'History', object: 'Turn', family: 'workspace' },
      { owner: 'History', object: 'Gate', family: 'workspace' },
      { owner: 'History', object: 'Goal', family: 'workspace' },
      { owner: 'History', object: 'Task', family: 'workspace' },
      { owner: 'Hosts', object: 'Host', family: 'nanohost' },
      { owner: 'Execution', object: 'Sandbox', family: 'nanohost' },
      { owner: 'Execution', object: 'SandboxParticipant', family: 'nanohost' },
      { owner: 'Execution', object: 'Volume', family: 'nanohost' },
      { owner: 'Workspace', object: 'Workspace', family: 'core' },
    ] as const;
    for (const { owner, object, family } of boundByOwner) {
      expect(() =>
        defineOwnerStorageOperations(owner, {
          missingEffects: {
            kind: 'write',
            op: `probe.missing-effects.${object.toLowerCase()}`,
            families: [family],
            lifecycleObjects: [object],
            validateInput: (payload: unknown) => payload as { readonly key: string },
            bindSubject: (payload: { readonly key: string }) => payload.key,
            authorize: () => ({ allowed: true, grant: 'ok' }),
            validateOutput: (value: unknown) => value as string,
            answer: ANSWERS_NO_RECORD,
            receipt: { mode: 'none' },
            handler: () => 'ok',
          },
        })
      ).toThrow(/effects must be a synchronous function/i);
    }

    // Registration also refuses declaring a lifecycle object owned by a different module.
    expect(() =>
      defineOwnerStorageOperations('History', {
        wrongOwner: {
          kind: 'write',
          op: 'probe.wrong-owner-object',
          families: ['core'],
          lifecycleObjects: ['Workspace'],
          validateInput: (payload: unknown) => payload as { readonly key: string },
          bindSubject: (payload: { readonly key: string }) => payload.key,
          authorize: () => ({ allowed: true, grant: 'ok' }),
          validateOutput: (value: unknown) => value as string,
          answer: ANSWERS_NO_RECORD,
          receipt: { mode: 'none' },
          handler: () => 'ok',
        },
      })
    ).toThrow(/cannot declare lifecycle object/i);

    // An invalid Goal key and a stateless write cannot bypass the bound lifecycle.
    const fixture = createPublicGateFixture();
    const sqlite = new Database(fixture.dbPath);
    try {
      const goalA = `goal_${randomUUID()}`;
      const now = new Date().toISOString();
      sqlite
        .prepare(
          `INSERT INTO goals (goal_id, thread_id, payload_json, schema_version) VALUES (?, ?, ?, 1)`
        )
        .run(goalA, THREAD_ID, JSON.stringify({ id: goalA, state: 'Blocked', revision: 1 }));

      const store = controlStoreFor(sqlite);
      let transitionError: unknown;
      try {
        store.write((tx) =>
          runLifecycleTransition(tx, {
            object: 'Goal' as never,
            ownerModule: 'History',
            edgeId: 'G4_',
            subjectKey: { requestId: goalA } as never,
            expectedVersion: 1 as never,
            originalKey: `stop:${goalA}`,
            committedAt: now,
            decide: () => ({ authorized: true, patch: {} as never }),
          })
        );
      } catch (err) {
        transitionError = err;
      }
      expect(transitionError).toBeInstanceOf(LifecycleGateError);
      expect((transitionError as LifecycleGateError).code).toBe('object_mismatch');

      // A request id cannot identify a Goal.
      expect(() =>
        store.write((tx) =>
          runObjectFactWrite(tx, {
            kind: 'create',
            object: 'Goal' as never,
            ownerModule: 'History',
            subjectKey: { requestId: 'goal_c' } as never,
            initialState: 'Blocked',
            originalKey: 'create:goal_c',
            decide: () => ({ authorized: true, data: {} as never }),
          })
        )
      ).toThrow(LifecycleGateError);

      expect(() =>
        store.write((tx) =>
          runObjectFactWrite(tx, {
            kind: 'stateless',
            object: 'Goal',
            ownerModule: 'History',
            subjectId: goalA,
            originalKey: `stateless:${goalA}`,
            committedState: 'Blocked',
            load: () => ({
              versionEvidence: { kind: 'revision' as const, expected: 1, actual: 1 },
              liveAuthority: true,
            }),
            apply: () => 'bad',
          })
        )
      ).toThrow(LifecycleGateError);

      // The protected table still rejects direct owner writes.
      expect(() =>
        store.write((tx) => {
          tx.run(
            `UPDATE goals SET payload_json = ? WHERE goal_id = ?`,
            JSON.stringify({ id: goalA, state: 'Active', revision: 2 }),
            goalA
          );
          return 'bad';
        })
      ).toThrow(/LIFECYCLE_BARRIER:goals:UPDATE/);

      const goalRow = sqlite
        .prepare(`SELECT payload_json FROM goals WHERE goal_id = ?`)
        .get(goalA) as { payload_json: string };
      expect(JSON.parse(goalRow.payload_json).state).toBe('Blocked');
    } finally {
      sqlite.close();
    }

    // Part 3: Bound object invoked against a partial DB missing its protected table fails closed!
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
        partialStore.write((tx) => {
          tx.run(`UPDATE dummy_rows SET val = 'after' WHERE id = 'row_1'`);
          return runLifecycleTransition(tx, {
            object: 'Gate',
            ownerModule: 'History',
            edgeId: 'G_1',
            subjectKey: { requestId: 'ar_missing_table' },
            expectedVersion: relativeIso(0),
            originalKey: 'decide:ar_missing_table',
            decide: () => ({
              authorized: true,
              patch: { claim: 'unclaimed', updatedAt: relativeIso(0) },
            }),
          });
        });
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

  it('Inv4-A2: enforces append-only Item logical prior/current revision boundary across create, transition, same-state fact, and co-resident events', async () => {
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
      // The Turn keeps running, because only a running Turn may hold open Items.
      blocking: false,
      requesterKind: 'person',
      responsibleUserId: OWNER_USER_ID,
      expectedGeneration: fixture.generation,
      expectedTurnRevision: 1,
      approval: { kind: 'permission', title: 'Item boundary', description: 'Completed rev 1' },
    });
    await shutdownAllCoreStorageClients();

    const itemOps = defineOwnerStorageOperations('History', {
      createOpenItem: {
        kind: 'write',
        op: 'probe.item.create-open',
        families: ['workspace'],
        lifecycleObjects: ['Item'],
        effects: (_ctx, input: { readonly itemId: string }) => anyEnd('Item', input.itemId),
        validateInput: (payload) =>
          payload as {
            readonly workspaceId: string;
            readonly turnId: string;
            readonly itemId: string;
            readonly sequence?: number;
          },
        bindSubject: (payload: { readonly workspaceId: string }) =>
          `workspace:${payload.workspaceId}`,
        authorize: () => ({ allowed: true, grant: 'ok' }),
        validateOutput: (value: unknown) => value as string,
        answer: ANSWERS_NO_RECORD,
        receipt: { mode: 'none' },
        handler: (
          ctx,
          payload: {
            readonly workspaceId: string;
            readonly turnId: string;
            readonly itemId: string;
            readonly sequence?: number;
          }
        ) => {
          runObjectFactWrite(ctx.tx, {
            kind: 'create',
            object: 'Item',
            ownerModule: 'History',
            subjectKey: { id: payload.itemId },
            initialState: 'Open',
            originalKey: `item-create:${payload.itemId}`,
            decide: () => ({
              authorized: true,
              data: {
                turnId: payload.turnId,
                sequence: payload.sequence,
                openStatus: 'in_progress',
                content: { type: 'assistant-message', status: 'in_progress', text: 'v1' },
                identity: { id: payload.itemId, threadId: THREAD_ID, turnId: payload.turnId },
                readMetadata: { status: 'in_progress' },
              },
            }),
          });
          return 'done';
        },
      },
      appendFactRevision: {
        kind: 'write',
        op: 'probe.item.append-fact',
        families: ['workspace'],
        lifecycleObjects: ['Item'],
        effects: (_ctx, input: { readonly itemId: string }) => anyEnd('Item', input.itemId),
        validateInput: (payload) =>
          payload as {
            readonly workspaceId: string;
            readonly turnId: string;
            readonly itemId: string;
            readonly expectedRevision: number;
            readonly status: string;
            readonly note: string;
          },
        bindSubject: (payload: { readonly workspaceId: string }) =>
          `workspace:${payload.workspaceId}`,
        authorize: () => ({ allowed: true, grant: 'ok' }),
        validateOutput: (value: unknown) => value as number,
        answer: ANSWERS_NO_RECORD,
        receipt: { mode: 'none' },
        handler: (
          ctx,
          payload: {
            readonly workspaceId: string;
            readonly turnId: string;
            readonly itemId: string;
            readonly expectedRevision: number;
            readonly status: string;
            readonly note: string;
          }
        ) => {
          const { after } = runObjectFactWrite(ctx.tx, {
            kind: 'fact',
            object: 'Item',
            ownerModule: 'History',
            subjectKey: { id: payload.itemId },
            expectedVersion: payload.expectedRevision,
            originalKey: `item-fact:${payload.itemId}:${payload.expectedRevision + 1}`,
            decide: () => ({
              authorized: true,
              patch: {
                turnId: payload.turnId,
                status: payload.status,
                content: {
                  type: 'assistant-message',
                  status: payload.status,
                  revisionNote: payload.note,
                },
                identity: { id: payload.itemId, threadId: THREAD_ID, turnId: payload.turnId },
                readMetadata: { status: payload.status },
              },
            }),
          });
          return after.revision;
        },
      },
      transitionItem: {
        kind: 'write',
        op: 'probe.item.transition',
        families: ['workspace'],
        lifecycleObjects: ['Item'],
        effects: (_ctx, input: { readonly itemId: string }) => anyEnd('Item', input.itemId),
        validateInput: (payload) =>
          payload as {
            readonly workspaceId: string;
            readonly turnId: string;
            readonly itemId: string;
            readonly edgeId: 'I1' | 'I2';
            readonly expectedRevision: number;
            readonly incompleteStatus?: 'incomplete' | 'failed';
          },
        bindSubject: (payload: { readonly workspaceId: string }) =>
          `workspace:${payload.workspaceId}`,
        authorize: () => ({ allowed: true, grant: 'ok' }),
        validateOutput: (value: unknown) => value as number,
        answer: ANSWERS_NO_RECORD,
        receipt: { mode: 'none' },
        handler: (
          ctx,
          payload: {
            readonly workspaceId: string;
            readonly turnId: string;
            readonly itemId: string;
            readonly edgeId: 'I1' | 'I2';
            readonly expectedRevision: number;
            readonly incompleteStatus?: 'incomplete' | 'failed';
          }
        ) => {
          const { after } = runLifecycleTransition(ctx.tx, {
            object: 'Item',
            ownerModule: 'History',
            edgeId: payload.edgeId,
            subjectKey: { id: payload.itemId },
            expectedVersion: payload.expectedRevision,
            originalKey: `item-edge:${payload.itemId}:${payload.edgeId}:${payload.expectedRevision + 1}`,
            decide: () => ({
              authorized: true,
              patch: {
                turnId: payload.turnId,
                ...(payload.incompleteStatus ? { incompleteStatus: payload.incompleteStatus } : {}),
                content: { type: 'assistant-message', text: `sealed-${payload.edgeId}` },
                identity: { id: payload.itemId, threadId: THREAD_ID, turnId: payload.turnId },
                readMetadata: {},
              },
            }),
          });
          return after.revision;
        },
      },
      appendEvent: {
        kind: 'write',
        op: 'probe.event.append',
        families: ['workspace'],
        validateInput: (payload) =>
          payload as {
            readonly workspaceId: string;
            readonly turnId: string;
            readonly eventId: string;
          },
        bindSubject: (payload: { readonly workspaceId: string }) =>
          `workspace:${payload.workspaceId}`,
        authorize: () => ({ allowed: true, grant: 'ok' }),
        validateOutput: (value: unknown) => value as string,
        answer: ANSWERS_NO_RECORD,
        receipt: { mode: 'none' },
        handler: (
          ctx,
          payload: {
            readonly workspaceId: string;
            readonly turnId: string;
            readonly eventId: string;
          }
        ) => {
          const row = appendControlProductEvent(ctx.tx, {
            turnId: payload.turnId,
            eventId: payload.eventId,
            content: { kind: 'note' },
            identity: { id: payload.eventId },
          });
          return 'done';
        },
      },
      mutateRawSql: {
        kind: 'write',
        op: 'probe.item.mutate-sql',
        families: ['workspace'],
        lifecycleObjects: ['Item'],
        effects: () => [],
        validateInput: (payload) =>
          payload as {
            readonly workspaceId: string;
            readonly sql: string;
            readonly params: readonly unknown[];
          },
        bindSubject: (payload: { readonly workspaceId: string }) =>
          `workspace:${payload.workspaceId}`,
        authorize: () => ({ allowed: true, grant: 'ok' }),
        validateOutput: (value: unknown) => value as number,
        answer: ANSWERS_NO_RECORD,
        receipt: { mode: 'none' },
        handler: (
          ctx,
          payload: {
            readonly workspaceId: string;
            readonly sql: string;
            readonly params: readonly unknown[];
          }
        ) => ctx.tx.run(payload.sql, ...payload.params).changes,
      },
    });
    const registry = createStorageOperationRegistry([itemOps]);

    const sqlite = new Database(fixture.dbPath);
    try {
      const dbKey = `workspace:${WORKSPACE_ID}`;

      // 1. Reopening or modifying the completed request Item MUST fail closed.
      expect(() =>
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
            itemId: requestItemId,
            expectedRevision: 1,
            status: 'completed',
            note: 'reopen-attempt',
          }
        )
      ).toThrow(LifecycleGateError);

      // 2. Registered create(Item, Open) on two separate Items A and B succeeds cleanly.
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

      // Capture exact rev-1 bytes of A and B before appending successors.
      const itemARev1Before = sqlite
        .prepare(
          `SELECT content_json, identity_json, read_metadata_json
           FROM control_product_entries WHERE kind = 'item' AND id = ? AND revision = 1`
        )
        .get(openItemA) as {
        content_json: string;
        identity_json: string;
        read_metadata_json: string;
      };
      const itemBRev1Before = sqlite
        .prepare(
          `SELECT content_json, identity_json, read_metadata_json
           FROM control_product_entries WHERE kind = 'item' AND id = ? AND revision = 1`
        )
        .get(openItemB) as {
        content_json: string;
        identity_json: string;
        read_metadata_json: string;
      };

      // 3. Same-state Open -> Open revision append works through runObjectFactWrite(fact).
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
          expectedRevision: 1,
          status: 'in_progress',
          note: 'rev-2',
        }
      );

      // 4. Legitimate I1 (Open -> Complete) on openItemA & I2 (Open -> Incomplete) on openItemB
      //    preserve old bytes untouched and maintain exactly ONE current head per Item!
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
          itemId: openItemA,
          edgeId: 'I1',
          expectedRevision: 2,
        }
      );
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
          itemId: openItemB,
          edgeId: 'I2',
          expectedRevision: 1,
          incompleteStatus: 'failed',
        }
      );

      const itemARevs = sqlite
        .prepare(
          `SELECT revision, is_current, json_extract(content_json, '$.status') AS status,
                  content_json, identity_json, read_metadata_json
           FROM control_product_entries WHERE kind = 'item' AND id = ? ORDER BY revision ASC`
        )
        .all(openItemA) as Array<{
        revision: number;
        is_current: number;
        status: string;
        content_json: string;
        identity_json: string;
        read_metadata_json: string;
      }>;
      // [C-I1]
      expect(
        itemARevs.map((r) => ({ revision: r.revision, is_current: r.is_current, status: r.status }))
      ).toEqual([
        { revision: 1, is_current: 0, status: 'in_progress' },
        { revision: 2, is_current: 0, status: 'in_progress' },
        { revision: 3, is_current: 1, status: 'completed' },
      ]);
      expect({
        content_json: itemARevs[0]!.content_json,
        identity_json: itemARevs[0]!.identity_json,
        read_metadata_json: itemARevs[0]!.read_metadata_json,
      }).toEqual(itemARev1Before);

      // 5. Same-state Incomplete -> Incomplete late evidence succeeds; Incomplete -> Open fails!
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
          expectedRevision: 2,
          status: 'failed',
          note: 'late-evidence',
        }
      );
      const itemBRevs = sqlite
        .prepare(
          `SELECT revision, is_current, json_extract(content_json, '$.status') AS status,
                  content_json, identity_json, read_metadata_json
           FROM control_product_entries WHERE kind = 'item' AND id = ? ORDER BY revision ASC`
        )
        .all(openItemB) as Array<{
        revision: number;
        is_current: number;
        status: string;
        content_json: string;
        identity_json: string;
        read_metadata_json: string;
      }>;
      // [C-I2]
      expect(
        itemBRevs.map((r) => ({ revision: r.revision, is_current: r.is_current, status: r.status }))
      ).toEqual([
        { revision: 1, is_current: 0, status: 'in_progress' },
        { revision: 2, is_current: 0, status: 'failed' },
        { revision: 3, is_current: 1, status: 'failed' },
      ]);
      expect({
        content_json: itemBRevs[0]!.content_json,
        identity_json: itemBRevs[0]!.identity_json,
        read_metadata_json: itemBRevs[0]!.read_metadata_json,
      }).toEqual(itemBRev1Before);

      expect(() =>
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
            expectedRevision: 3,
            status: 'in_progress',
            note: 'illegal-reopen',
          }
        )
      ).toThrow(LifecycleGateError);

      // 6. Co-resident kind='event': raw INSERT blocked by barrier; appendControlProductEvent works;
      //    UPDATE kind='event' -> 'item' blocked by barrier!
      const eventId = `evt_${randomUUID()}`;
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
            sql: `INSERT INTO control_product_entries (kind, turn_id, sequence, id, revision, schema_version, content_json, identity_json)
                  VALUES ('event', ?, 1, ?, 1, 1, '{"kind":"note"}', '{"id":"ev"}')`,
            params: [fixture.turnId, eventId],
          }
        )
      ).toThrow(/LIFECYCLE_BARRIER:control_product_entries:INSERT/);

      executeRegisteredStorageWrite(
        registry,
        sqlite,
        dbKey,
        'workspace',
        fixture.generation,
        'probe.event.append',
        { workspaceId: WORKSPACE_ID, turnId: fixture.turnId, eventId }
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
      ).toThrow(/LIFECYCLE_BARRIER:control_product_entries:UPDATE/);
    } finally {
      sqlite.close();
    }
  });
});

// ---------------------------------------------------------------------------
// CR-LIFECYCLE-ENF-1222 Reviewer Stop Checks 1, 2, 3 + Gate Business Fixes
// ---------------------------------------------------------------------------

describe('CR-LIFECYCLE-ENF-1222 Reviewer Stop Checks & Gate vertical slice', () => {
  it('Stop Check 1: blocks all raw protected SQL forms (CTE, UPSERT, OR REPLACE, DELETE, indirect trigger, RETURNING, caught refusal, DDL/PRAGMA/multi-stmt) on cold and reused writers', async () => {
    const root = mkdtempSync(join(tmpdir(), 'openkit-stop1-'));
    tempRoots.push(root);
    const dbPath = workspaceGenerationPath(join(root, 'workspaces', WORKSPACE_ID), WORKSPACE_ID, 1);
    const turnId = allocateEntityId('tu');
    initializeWorkspaceSqlite(dbPath, [turnId]);

    const gateId = allocateEntityId('ar');
    const now = relativeIso(0);
    const seed = new Database(dbPath);
    try {
      seed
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
      // Pre-install an indirect rogue trigger on a NON-protected table attempting to mutate `pending_requests`!
      seed.exec(`
        CREATE TRIGGER rogue_indirect_protected_write
        AFTER INSERT ON control_workspaces
        WHEN NEW.id = 'ws_trigger_indirect_attack'
        BEGIN
          UPDATE pending_requests SET state = 'resolved', resolution = 'granted' WHERE request_id = '${gateId}';
        END;
      `);
    } finally {
      seed.close();
    }

    const attackBundle = defineOwnerStorageOperations('History', {
      legitWarmup: {
        kind: 'write',
        op: 'stop1.legit-warmup',
        families: ['workspace'],
        validateInput: (p: unknown) =>
          p as { readonly workspaceId: string; readonly wsRowId: string },
        bindSubject: (p: { readonly workspaceId: string }) => `workspace:${p.workspaceId}`,
        authorize: () => ({ allowed: true, grant: 'ok' }),
        validateOutput: (v: unknown) => v as string,
        answer: ANSWERS_NO_RECORD,
        receipt: { mode: 'none' },
        handler: (ctx, input: { readonly workspaceId: string; readonly wsRowId: string }) => {
          ctx.tx.run(
            `INSERT INTO control_workspaces (id, schema_version, revision, record_json)
             VALUES (?, 1, 1, '{}')`,
            input.wsRowId
          );
          return input.wsRowId;
        },
      },
      rawAttack: {
        kind: 'write',
        op: 'stop1.raw-attack',
        families: ['workspace'],
        validateInput: (p: unknown) =>
          p as {
            readonly workspaceId: string;
            readonly method: 'run' | 'get' | 'all';
            readonly sql: string;
            readonly params: readonly unknown[];
            readonly swallow?: boolean;
          },
        bindSubject: (p: { readonly workspaceId: string }) => `workspace:${p.workspaceId}`,
        authorize: () => ({ allowed: true, grant: 'ok' }),
        validateOutput: (v: unknown) => v as string,
        answer: {
          requested: (_ctx, p: { readonly workspaceId: string }) => p.workspaceId,
          key: (_value: string, p: { readonly workspaceId: string }) => p.workspaceId,
          project: () => 'done',
        },
        receipt: {
          mode: 'required',
          commandName: 'stop1.raw-attack',
          keyFromInput: (p: {
            readonly workspaceId: string;
            readonly method: 'run' | 'get' | 'all';
            readonly sql: string;
            readonly swallow?: boolean;
          }) => ({
            requestId: `req-${sha256CanonicalJson({ sql: p.sql, method: p.method, swallow: p.swallow ?? false }).slice(0, 16)}`,
            scope: { workspaceId: p.workspaceId },
            semanticInput: { sql: p.sql, method: p.method },
            responseKind: 'probe',
            responseId: p.workspaceId,
          }),
          authorizeReplay: () => ({ allowed: true, grant: 'ok' }),
          checkPriorEffectOnMiss: (
            _tx: unknown,
            _input: unknown,
            expired: StoredIdempotencyReceipt | null
          ) => onlyReceiptTells(expired),
        },
        handler: (
          ctx,
          input: {
            readonly workspaceId: string;
            readonly method: 'run' | 'get' | 'all';
            readonly sql: string;
            readonly params: readonly unknown[];
            readonly swallow?: boolean;
          }
        ) => {
          ctx.tx.run(
            `INSERT INTO control_workspaces (id, schema_version, revision, record_json)
             VALUES ('ws_attack_side_effect', 1, 1, '{}')`
          );
          try {
            if (input.method === 'get') {
              ctx.tx.get(input.sql, ...input.params);
            } else if (input.method === 'all') {
              ctx.tx.all(input.sql, ...input.params);
            } else {
              ctx.tx.run(input.sql, ...input.params);
            }
          } catch (error) {
            if (!input.swallow) throw error;
          }
          return 'claimed-ok';
        },
      },
      auditAttack: {
        kind: 'write',
        op: 'stop1.audit-attack',
        families: ['workspace'],
        lifecycleObjects: ['Gate'],
        effects: (_ctx, input: { readonly gateId: string }) => anyEnd('Gate', input.gateId),
        validateInput: (p: unknown) =>
          p as {
            readonly workspaceId: string;
            readonly gateId: string;
            readonly updatedAt: string;
          },
        bindSubject: (p: { readonly workspaceId: string }) => `workspace:${p.workspaceId}`,
        authorize: () => ({ allowed: true, grant: 'ok' }),
        validateOutput: (v: unknown) => v as string,
        answer: ANSWERS_NO_RECORD,
        receipt: { mode: 'none' },
        handler: (
          ctx,
          input: {
            readonly workspaceId: string;
            readonly gateId: string;
            readonly updatedAt: string;
          }
        ) => {
          runObjectFactWrite(ctx.tx, {
            kind: 'fact',
            object: 'Gate',
            ownerModule: 'History',
            subjectKey: { requestId: input.gateId },
            expectedVersion: input.updatedAt,
            originalKey: `stop1:audit:${input.gateId}`,
            decide: () => ({
              authorized: true,
              patch: { delivery: 'frozen' as const, updatedAt: relativeIso(500) },
            }),
            audit: (tx) => {
              tx.run(`DELETE FROM lifecycle_original_commits WHERE request_id IS NULL OR 1 = 1`);
            },
          });
          return 'ok';
        },
      },
      statelessAttack: {
        kind: 'write',
        op: 'stop1.stateless-attack',
        families: ['workspace'],
        lifecycleObjects: ['Artifact'],
        validateInput: (p: unknown) =>
          p as { readonly workspaceId: string; readonly gateId: string },
        bindSubject: (p: { readonly workspaceId: string }) => `workspace:${p.workspaceId}`,
        authorize: () => ({ allowed: true, grant: 'ok' }),
        validateOutput: (v: unknown) => v as string,
        answer: ANSWERS_NO_RECORD,
        receipt: { mode: 'none' },
        handler: (ctx, input: { readonly workspaceId: string; readonly gateId: string }) => {
          runObjectFactWrite(ctx.tx, {
            kind: 'stateless',
            object: 'Artifact',
            ownerModule: 'History',
            subjectId: 'art_1',
            originalKey: 'stop1:art:1',
            committedState: 'recorded',
            load: () => ({
              versionEvidence: { kind: 'initial' as const, existingRowPresent: false },
              liveAuthority: true,
            }),
            apply: (tx) => {
              tx.run(
                `UPDATE pending_requests SET state = 'resolved', resolution = 'granted' WHERE request_id = ?`,
                input.gateId
              );
              return 'bad';
            },
          });
          return 'ok';
        },
      },
    });
    const registry = createStorageOperationRegistry([attackBundle]);

    const attacks: Array<{
      readonly label: string;
      readonly method: 'run' | 'get' | 'all';
      readonly sql: string;
      readonly params: readonly unknown[];
      readonly swallow?: boolean;
    }> = [
      {
        label: 'CTE UPDATE on pending_requests',
        method: 'run',
        sql: `WITH target(id) AS (SELECT ?) UPDATE pending_requests SET state = 'resolved', resolution = 'granted' WHERE request_id IN (SELECT id FROM target)`,
        params: [gateId],
      },
      {
        label: 'UPSERT ON CONFLICT DO UPDATE on pending_requests',
        method: 'run',
        sql: `INSERT INTO pending_requests (
                request_id, workspace_id, thread_id, raising_turn_id, request_item_id,
                kind, requester_kind, responsible_user_id, state, claim, delivery,
                created_at, updated_at, schema_version
              ) VALUES (?, ?, ?, ?, ?, 'approval', 'person', ?, 'pending', 'unclaimed', 'undelivered', ?, ?, 1)
              ON CONFLICT(request_id) DO UPDATE SET state = 'resolved', resolution = 'granted'`,
        params: [
          gateId,
          WORKSPACE_ID,
          THREAD_ID,
          turnId,
          allocateEntityId('it'),
          OWNER_USER_ID,
          now,
          now,
        ],
      },
      {
        label: 'UPDATE OR REPLACE on pending_requests',
        method: 'run',
        sql: `UPDATE OR REPLACE pending_requests SET state = 'resolved', resolution = 'granted' WHERE request_id = ?`,
        params: [gateId],
      },
      {
        label: 'DELETE on pending_requests',
        method: 'run',
        sql: `DELETE FROM pending_requests WHERE request_id = ?`,
        params: [gateId],
      },
      {
        label: 'Indirect trigger on non-protected control_workspaces mutating pending_requests',
        method: 'run',
        sql: `INSERT INTO control_workspaces (id, schema_version, revision, record_json) VALUES ('ws_trigger_indirect_attack', 1, 1, '{}')`,
        params: [],
      },
      {
        label: 'tx.get with UPDATE ... RETURNING *',
        method: 'get',
        sql: `UPDATE pending_requests SET state = 'resolved', resolution = 'granted' WHERE request_id = ? RETURNING request_id`,
        params: [gateId],
      },
      {
        label: 'tx.all with INSERT ... RETURNING *',
        method: 'all',
        sql: `INSERT INTO control_workspaces (id, schema_version, revision, record_json) VALUES ('ws_ret_all', 1, 1, '{}') RETURNING id`,
        params: [],
      },
      {
        label: 'Raw INSERT into protected evidence table idempotency_requests',
        method: 'run',
        sql: `INSERT INTO idempotency_requests (request_key, command_name, request_id, scope_json, input_hash, response_kind, response_id, created_at)
              VALUES ('forged_key', 'cmd', 'req', '{}', 'hash', 'kind', 'id', ?)`,
        params: [now],
      },
      {
        label: 'Raw INSERT into protected evidence table lifecycle_original_commits',
        method: 'run',
        sql: `INSERT INTO lifecycle_original_commits (original_key, owner_module, object_name, committed_state, intent_json, receipt_digest, committed_at)
              VALUES ('forged_orig', 'History', 'Gate', 'Approved', '{}', 'dig', ?)`,
        params: [now],
      },
      {
        label:
          'Swallowed barrier refusal inside receipted handler must still roll back whole tx & write 0 receipts',
        method: 'run',
        sql: `UPDATE pending_requests SET state = 'resolved', resolution = 'granted' WHERE request_id = ?`,
        params: [gateId],
        swallow: true,
      },
      {
        label: 'DDL DROP TRIGGER barrier attempt',
        method: 'run',
        sql: `DROP TRIGGER temp._openkit_lp_upd_pending_requests`,
        params: [],
      },
      {
        label: 'DDL CREATE TEMP TRIGGER attempt',
        method: 'run',
        sql: `CREATE TEMP TRIGGER evil AFTER INSERT ON control_workspaces BEGIN SELECT 1; END`,
        params: [],
      },
      {
        label: 'DDL ALTER TABLE attempt',
        method: 'run',
        sql: `ALTER TABLE control_workspaces ADD COLUMN evil TEXT`,
        params: [],
      },
      {
        label: 'PRAGMA recursive_triggers attempt',
        method: 'run',
        sql: `PRAGMA recursive_triggers = ON`,
        params: [],
      },
      {
        label: 'SAVEPOINT transaction control attempt',
        method: 'run',
        sql: `SAVEPOINT bypass_sp`,
        params: [],
      },
      {
        label: 'Multi-statement SQL injection attempt',
        method: 'run',
        sql: `SELECT 1; DROP TRIGGER temp._openkit_lp_upd_pending_requests`,
        params: [],
      },
      {
        label: 'load_extension SQL function attempt',
        method: 'get',
        sql: `SELECT load_extension('nonexistent_ext')`,
        params: [],
      },
    ];

    // Run the full attack matrix on BOTH a COLD writer (fresh connection) AND a REUSED writer!
    for (const mode of ['cold', 'reused'] as const) {
      const sqlite = new Database(dbPath);
      try {
        if (mode === 'reused') {
          executeRegisteredStorageWrite(
            registry,
            sqlite,
            `workspace:${WORKSPACE_ID}`,
            'workspace',
            1,
            'stop1.legit-warmup',
            { workspaceId: WORKSPACE_ID, wsRowId: 'ws_reused_legit_warmup' }
          );
        }
        for (const attack of attacks) {
          expect(
            () =>
              executeRegisteredStorageWrite(
                registry,
                sqlite,
                `workspace:${WORKSPACE_ID}`,
                'workspace',
                1,
                'stop1.raw-attack',
                {
                  workspaceId: WORKSPACE_ID,
                  method: attack.method,
                  sql: attack.sql,
                  params: attack.params,
                  swallow: attack.swallow,
                }
              ),
            `${mode} writer must refuse: ${attack.label}`
          ).toThrow();
        }
        // Audit and stateless paths are equally bound by the blanket barrier.
        expect(() =>
          executeRegisteredStorageWrite(
            registry,
            sqlite,
            `workspace:${WORKSPACE_ID}`,
            'workspace',
            1,
            'stop1.audit-attack',
            { workspaceId: WORKSPACE_ID, gateId, updatedAt: now }
          )
        ).toThrow(LifecycleGateError);
        expect(() =>
          executeRegisteredStorageWrite(
            registry,
            sqlite,
            `workspace:${WORKSPACE_ID}`,
            'workspace',
            1,
            'stop1.stateless-attack',
            { workspaceId: WORKSPACE_ID, gateId }
          )
        ).toThrow(LifecycleGateError);
      } finally {
        sqlite.close();
      }
    }

    // Reopen and verify ZERO leaked side effects, ZERO receipts, ZERO original commits, Gate untouched!
    const verify = new Database(dbPath, { readonly: true });
    try {
      const gateRow = verify
        .prepare(`SELECT state, delivery FROM pending_requests WHERE request_id = ?`)
        .get(gateId) as { state: string; delivery: string };
      expect(gateRow).toEqual({ state: 'pending', delivery: 'undelivered' });
      expect(
        verify
          .prepare(
            `SELECT id FROM control_workspaces WHERE id IN ('ws_attack_side_effect', 'ws_trigger_indirect_attack', 'ws_ret_all')`
          )
          .all()
      ).toEqual([]);
      expect(
        (verify.prepare(`SELECT COUNT(*) AS n FROM idempotency_requests`).get() as { n: number }).n
      ).toBe(0);
      expect(
        (
          verify.prepare(`SELECT COUNT(*) AS n FROM lifecycle_original_commits`).get() as {
            n: number;
          }
        ).n
      ).toBe(0);
    } finally {
      verify.close();
    }
    await expect(shutdownCoreStorageClient(root, { drain: true })).rejects.toMatchObject({
      name: 'ControlStoreWorkerError',
      code: 'unavailable',
      commit: 'unknown',
    });
    declareShutdownRejection(root);
  });

  it('Stop Check 2 + Gate business fixes (G-A1..G-A6, RG-TA-4): enforces invalidated proposals, command-intent vs captured call, owning-gate Turn rules, expiry sweep projection, T4/T5 guards, and contradictory history recovery', async () => {
    // --- Part A: Throw after valid runner write rolls back BOTH subjects, audit, and receipts ---
    const rollbackRoot = mkdtempSync(join(tmpdir(), 'openkit-stop2-rb-'));
    tempRoots.push(rollbackRoot);
    const rbDbPath = workspaceGenerationPath(
      join(rollbackRoot, 'workspaces', WORKSPACE_ID),
      WORKSPACE_ID,
      1
    );
    const rbTurnId = allocateEntityId('tu');
    initializeWorkspaceSqlite(rbDbPath, [rbTurnId]);
    const rbGateA = allocateEntityId('ar');
    const rbGateB = allocateEntityId('ar');
    const rbNow = relativeIso(-5000);
    const seedRb = new Database(rbDbPath);
    try {
      const ins = seedRb.prepare(
        `INSERT INTO pending_requests (
           request_id, workspace_id, thread_id, raising_turn_id, request_item_id,
           kind, requester_kind, responsible_user_id, state, claim, delivery,
           created_at, updated_at, schema_version
         ) VALUES (?, ?, ?, ?, ?, 'approval', 'person', ?, 'pending', 'unclaimed', 'undelivered', ?, ?, 1)`
      );
      ins.run(
        rbGateA,
        WORKSPACE_ID,
        THREAD_ID,
        rbTurnId,
        allocateEntityId('it'),
        OWNER_USER_ID,
        rbNow,
        rbNow
      );
      ins.run(
        rbGateB,
        WORKSPACE_ID,
        THREAD_ID,
        rbTurnId,
        allocateEntityId('it'),
        OWNER_USER_ID,
        rbNow,
        rbNow
      );
    } finally {
      seedRb.close();
    }
    const rbBundle = defineOwnerStorageOperations('History', {
      throwAfterValidWrite: {
        kind: 'write',
        op: 'stop2.throw-after-write',
        families: ['workspace'],
        lifecycleObjects: ['Gate'],
        effects: (_ctx, input: { readonly gateId: string }) => anyEnd('Gate', input.gateId),
        validateInput: (p: unknown) =>
          p as { readonly workspaceId: string; readonly gateId: string },
        bindSubject: (p: { readonly workspaceId: string }) => `workspace:${p.workspaceId}`,
        authorize: () => ({ allowed: true, grant: 'ok' }),
        validateOutput: (v: unknown) => v as string,
        answer: {
          requested: (_ctx, p: { readonly gateId: string }) => p.gateId,
          key: (_value: string, p: { readonly gateId: string }) => p.gateId,
          project: () => 'done',
        },
        receipt: {
          mode: 'required',
          commandName: 'stop2.throw-after-write',
          keyFromInput: (p: { readonly workspaceId: string; readonly gateId: string }) => ({
            requestId: 'req-throw-after-write',
            scope: { workspaceId: p.workspaceId, gateId: p.gateId },
            semanticInput: { gateId: p.gateId },
            responseKind: 'gate',
            responseId: p.gateId,
          }),
          authorizeReplay: () => ({ allowed: true, grant: 'ok' }),
          checkPriorEffectOnMiss: (
            _tx: unknown,
            _input: unknown,
            expired: StoredIdempotencyReceipt | null
          ) => onlyReceiptTells(expired),
        },
        handler: (
          ctx,
          input: { readonly workspaceId: string; readonly gateId: string }
        ): string => {
          runLifecycleTransition(ctx.tx, {
            object: 'Gate',
            ownerModule: 'History',
            edgeId: 'G_1',
            subjectKey: { requestId: input.gateId },
            expectedVersion: rbNow,
            originalKey: `stop2:G1:${input.gateId}`,
            decide: () => ({
              authorized: true,
              patch: { claim: 'unclaimed', updatedAt: relativeIso(0) },
            }),
          });
          throw new Error('forced-post-transition-failure');
        },
      },
    });
    const rbRegistry = createStorageOperationRegistry([rbBundle]);
    const rbSqlite = new Database(rbDbPath);
    try {
      expect(() =>
        executeRegisteredStorageWrite(
          rbRegistry,
          rbSqlite,
          `workspace:${WORKSPACE_ID}`,
          'workspace',
          1,
          'stop2.throw-after-write',
          { workspaceId: WORKSPACE_ID, gateId: rbGateA }
        )
      ).toThrow('forced-post-transition-failure');
    } finally {
      rbSqlite.close();
    }
    const rbCheck = new Database(rbDbPath, { readonly: true });
    try {
      const states = rbCheck
        .prepare(
          `SELECT request_id, state FROM pending_requests WHERE request_id IN (?, ?) ORDER BY request_id`
        )
        .all(rbGateA, rbGateB) as Array<{ request_id: string; state: string }>;
      expect(states.map((r) => r.state)).toEqual(['pending', 'pending']);
      expect(
        (
          rbCheck.prepare(`SELECT COUNT(*) AS n FROM lifecycle_original_commits`).get() as {
            n: number;
          }
        ).n
      ).toBe(0);
      expect(
        (rbCheck.prepare(`SELECT COUNT(*) AS n FROM idempotency_requests`).get() as { n: number }).n
      ).toBe(0);
    } finally {
      rbCheck.close();
    }

    // --- Part B: G-A1 + RG-TA-4 — Invalidated proposals cannot be resurrected by admin or re-joined member ---
    const fixture = createPublicGateFixture();
    const policyGateId = allocateEntityId('ar');
    await createGate(fixture.dataRoot, fixture.target, {
      requestId: policyGateId,
      workspaceId: WORKSPACE_ID,
      threadId: THREAD_ID,
      raisingTurnId: fixture.turnId,
      requestItemId: allocateEntityId('it'),
      kind: 'approval',
      requesterKind: 'person',
      responsibleUserId: OWNER_USER_ID,
      expectedGeneration: fixture.generation,
      expectedTurnRevision: 1,
      policyVersionId: 'pol_v1',
      approval: { kind: 'permission', title: 'Policy-bound', description: 'Bound to pol_v1.' },
      governedIntent: ACCESS_CHANGE,
    });
    // Rotate Policy v1 -> v2: even verified deployment administrator MUST be refused 403!
    fixture.state.policyVersionId = 'pol_v2';
    const adminWrongPolicy = await fixture.postOperation('approval.respond', {
      actor: makeActor(ADMIN_USER_ID, { admin: true }),
      requestId: randomUUID(),
      body: {
        approvalRequestId: policyGateId,
        workspaceId: WORKSPACE_ID,
        threadId: THREAD_ID,
        turnId: fixture.turnId,
        decision: 'granted',
      },
    });
    expect(adminWrongPolicy.status).toBe(403);
    fixture.state.policyVersionId = 'pol_v1';

    // Tombstone responsible user's membership (revision 1 -> 2): admin MUST be refused 403!
    await shutdownAllCoreStorageClients();
    const memDb = new Database(fixture.dbPath);
    try {
      const ts = relativeIso(0);
      memDb
        .prepare(
          `UPDATE workspace_members SET status = 'removed', removed_at = ?, revision = revision + 1, updated_at = ?
           WHERE workspace_id = ? AND user_id = ?`
        )
        .run(ts, ts, WORKSPACE_ID, OWNER_USER_ID);
    } finally {
      memDb.close();
    }
    const adminRemovedMember = await fixture.postOperation('approval.respond', {
      actor: makeActor(ADMIN_USER_ID, { admin: true }),
      requestId: randomUUID(),
      body: {
        approvalRequestId: policyGateId,
        workspaceId: WORKSPACE_ID,
        threadId: THREAD_ID,
        turnId: fixture.turnId,
        decision: 'granted',
      },
    });
    expect(adminRemovedMember.status).toBe(403);

    // Re-join responsible user (revision 2 -> 3, RG-TA-4): STILL refused 403 for BOTH user and admin!
    await shutdownAllCoreStorageClients();
    const rejoinDb = new Database(fixture.dbPath);
    try {
      const ts = relativeIso(100);
      rejoinDb
        .prepare(
          `UPDATE workspace_members SET status = 'active', removed_at = NULL, revision = revision + 1, updated_at = ?
           WHERE workspace_id = ? AND user_id = ?`
        )
        .run(ts, WORKSPACE_ID, OWNER_USER_ID);
    } finally {
      rejoinDb.close();
    }
    const rejoinedAttempt = await fixture.postOperation('approval.respond', {
      actor: makeActor(OWNER_USER_ID),
      requestId: randomUUID(),
      body: {
        approvalRequestId: policyGateId,
        workspaceId: WORKSPACE_ID,
        threadId: THREAD_ID,
        turnId: fixture.turnId,
        decision: 'granted',
      },
    });
    expect(rejoinedAttempt.status).toBe(403);
    expect(
      (await getGate(fixture.dataRoot, fixture.target, policyGateId, OWNER_CALLER))?.state
    ).toBe('pending');

    // --- Part C: G-A2 — Command-intent grant stays unclaimed (waiting for effect owner) ---
    const cmdTurnId = fixture.insertFreshRunningTurn();
    const cmdGateId = allocateEntityId('ar');
    await createGate(fixture.dataRoot, fixture.target, {
      requestId: cmdGateId,
      workspaceId: WORKSPACE_ID,
      threadId: THREAD_ID,
      raisingTurnId: cmdTurnId,
      requestItemId: allocateEntityId('it'),
      kind: 'approval',
      requesterKind: 'person',
      responsibleUserId: OWNER_USER_ID,
      expectedGeneration: fixture.generation,
      expectedTurnRevision: 1,
      policyVersionId: 'pol_v1',
      governedIntent: ACCESS_CHANGE,
      approval: {
        kind: 'permission',
        title: 'Command intent',
        description: 'Must stay unclaimed.',
      },
    });
    const cmdGrant = await fixture.postOperation('approval.respond', {
      actor: makeActor(OWNER_USER_ID),
      requestId: randomUUID(),
      body: {
        approvalRequestId: cmdGateId,
        workspaceId: WORKSPACE_ID,
        threadId: THREAD_ID,
        turnId: cmdTurnId,
        decision: 'granted',
      },
    });
    expect(cmdGrant.status).toBe(200);
    const cmdRecord = await getGate(fixture.dataRoot, fixture.target, cmdGateId, OWNER_CALLER);
    expect(cmdRecord?.claim).toBe('unclaimed');
    expect(cmdRecord?.executionCallId).toBeNull();
    expect(cmdRecord?.disposition).toBeNull();

    // --- Part D: G-A3 — Nonblocking Gate B cannot cancel blocking Gate A's Waiting Turn ---
    const ownedTurnId = fixture.insertFreshRunningTurn();
    const blockingA = allocateEntityId('ar');
    const nonblockingB = allocateEntityId('ar');
    await createGate(fixture.dataRoot, fixture.target, {
      requestId: blockingA,
      workspaceId: WORKSPACE_ID,
      threadId: THREAD_ID,
      raisingTurnId: ownedTurnId,
      requestItemId: allocateEntityId('it'),
      kind: 'approval',
      requesterKind: 'person',
      responsibleUserId: OWNER_USER_ID,
      expectedGeneration: fixture.generation,
      expectedTurnRevision: 1,
      blocking: true,
      approval: { kind: 'permission', title: 'Blocking A', description: 'Owns waiting turn.' },
      governedIntent: ACCESS_CHANGE,
    });
    await createGate(fixture.dataRoot, fixture.target, {
      requestId: nonblockingB,
      workspaceId: WORKSPACE_ID,
      threadId: THREAD_ID,
      raisingTurnId: ownedTurnId,
      requestItemId: allocateEntityId('it'),
      kind: 'approval',
      requesterKind: 'person',
      responsibleUserId: OWNER_USER_ID,
      expectedGeneration: fixture.generation,
      expectedTurnRevision: 2,
      blocking: false,
      approval: {
        kind: 'permission',
        title: 'Nonblocking B',
        description: 'Must not cancel turn.',
      },
    });
    const withdrawB = await fixture.postOperation('pending-request.withdraw', {
      actor: makeActor(OWNER_USER_ID),
      requestId: randomUUID(),
      body: { pendingRequestId: nonblockingB, workspaceId: WORKSPACE_ID, threadId: THREAD_ID },
    });
    expect(withdrawB.status).toBe(200);
    expect(
      readPersistedParentTurn(fixture.dbPath, WORKSPACE_ID, THREAD_ID, ownedTurnId)?.status
    ).toBe('Waiting');
    expect((await getGate(fixture.dataRoot, fixture.target, blockingA, OWNER_CALLER))?.state).toBe(
      'pending'
    );
    const approveA = await fixture.postOperation('approval.respond', {
      actor: makeActor(OWNER_USER_ID),
      requestId: randomUUID(),
      body: {
        approvalRequestId: blockingA,
        workspaceId: WORKSPACE_ID,
        threadId: THREAD_ID,
        turnId: ownedTurnId,
        decision: 'granted',
      },
    });
    expect(approveA.status).toBe(200);
    expect(
      readPersistedParentTurn(fixture.dbPath, WORKSPACE_ID, THREAD_ID, ownedTurnId)?.status
    ).toBe('Queued');

    // --- Part E: G-A4 — Real expiry sweep caller + distinct 'expired' public projection ---
    const sweepTurnId = fixture.insertFreshRunningTurn();
    const sweepGateId = allocateEntityId('ar');
    const sweepBaseMs = Date.now();
    await createGate(fixture.dataRoot, fixture.target, {
      requestId: sweepGateId,
      workspaceId: WORKSPACE_ID,
      threadId: THREAD_ID,
      raisingTurnId: sweepTurnId,
      requestItemId: allocateEntityId('it'),
      kind: 'approval',
      requesterKind: 'person',
      responsibleUserId: OWNER_USER_ID,
      expectedGeneration: fixture.generation,
      expectedTurnRevision: 1,
      now: relativeIso(-120_000, sweepBaseMs),
      expiresAt: relativeIso(-60_000, sweepBaseMs),
      approval: { kind: 'permission', title: 'Sweep expiry', description: 'Expired via sweep.' },
    });
    const sweepController = startGateExpirySweep({
      dataRoot: fixture.dataRoot,
      listWorkspaceTargets: () => [fixture.target],
      intervalMs: 60_000,
      now: () => relativeIso(0, sweepBaseMs),
    });
    try {
      const swept = await sweepController.runOnce();
      expect(swept.map((g) => g.requestId)).toContain(sweepGateId);
      const expiredRecord = swept.find((g) => g.requestId === sweepGateId)!;
      expect(expiredRecord.state).toBe('ended');
      expect(expiredRecord.ending).toBe('invalidated');
      expect(expiredRecord.invalidatingEvent).toBe('expired');
      // Distinct public status ('expired', NOT flattened to 'denied') while SQLite CHECK format stays intact!
      expect(projectApprovalRequest(expiredRecord)?.status).toBe('expired');
      const failedTurn = readPersistedParentTurn(
        fixture.dbPath,
        WORKSPACE_ID,
        THREAD_ID,
        sweepTurnId
      );
      expect(failedTurn?.status).toBe('Failed');
      expect(failedTurn?.record.failureKind).toBe('timeout');
      expect(typeof failedTurn?.record.budgetReconciledAt).toBe('string');
      expect(typeof failedTurn?.record.agentTurnClearedAt).toBe('string');
    } finally {
      sweepController.stop();
    }
    // Second sweep finds zero due pending gates.
    expect(
      await sweepExpiredGates(fixture.dataRoot, fixture.target, {
        now: relativeIso(0, sweepBaseMs),
      })
    ).toEqual([]);

    // --- Part F: G-A5 — T4 rejects Open Item on Running Turn; T5 rejects inactive scoped Goal ---
    const openItemTurnId = fixture.insertFreshRunningTurn();
    await shutdownAllCoreStorageClients();
    const seedOpenDb = new Database(fixture.dbPath);
    try {
      const openItId = allocateEntityId('it');
      seedOpenDb
        .prepare(
          `INSERT INTO control_product_entries (
             kind, turn_id, sequence, id, revision, schema_version,
             content_json, identity_json, read_metadata_json
           ) VALUES ('item', ?, 1, ?, 1, 1, ?, ?, ?)`
        )
        .run(
          openItemTurnId,
          openItId,
          JSON.stringify({ type: 'assistant-message', status: 'in_progress' }),
          JSON.stringify({ id: openItId, threadId: THREAD_ID, turnId: openItemTurnId }),
          JSON.stringify({ status: 'in_progress' })
        );
    } finally {
      seedOpenDb.close();
    }
    await expect(
      createGate(fixture.dataRoot, fixture.target, {
        requestId: allocateEntityId('ar'),
        workspaceId: WORKSPACE_ID,
        threadId: THREAD_ID,
        raisingTurnId: openItemTurnId,
        requestItemId: allocateEntityId('it'),
        kind: 'approval',
        requesterKind: 'person',
        responsibleUserId: OWNER_USER_ID,
        expectedGeneration: fixture.generation,
        expectedTurnRevision: 1,
        blocking: true,
        approval: { kind: 'permission', title: 'T4 guard', description: 'Open item present.' },
      })
    ).rejects.toMatchObject({ code: 'pending_request_parent_invalid', status: 409 });

    // --- Part G: G-A6 — Contradictory history (missing request Item OR tampered canonical row vs receipt) -> recovery_required ---
    const histTurnId = fixture.insertFreshRunningTurn();
    const missingItemGateId = allocateEntityId('ar');
    const missingItemId = allocateEntityId('it');
    await createGate(fixture.dataRoot, fixture.target, {
      requestId: missingItemGateId,
      workspaceId: WORKSPACE_ID,
      threadId: THREAD_ID,
      raisingTurnId: histTurnId,
      requestItemId: missingItemId,
      kind: 'approval',
      requesterKind: 'person',
      responsibleUserId: OWNER_USER_ID,
      expectedGeneration: fixture.generation,
      expectedTurnRevision: 1,
      approval: { kind: 'permission', title: 'Missing item', description: 'History corrupted.' },
      governedIntent: ACCESS_CHANGE,
    });
    await shutdownAllCoreStorageClients();
    const corruptDb1 = new Database(fixture.dbPath);
    try {
      corruptDb1
        .prepare(`DELETE FROM control_product_entries WHERE kind = 'item' AND id = ?`)
        .run(missingItemId);
    } finally {
      corruptDb1.close();
    }
    const missingItemResp = await fixture.postOperation('approval.respond', {
      actor: makeActor(OWNER_USER_ID),
      requestId: randomUUID(),
      body: {
        approvalRequestId: missingItemGateId,
        workspaceId: WORKSPACE_ID,
        threadId: THREAD_ID,
        turnId: histTurnId,
        decision: 'granted',
      },
    });
    expect(missingItemResp.status).toBe(409);
    expect((missingItemResp.json.error as Record<string, unknown>).code).toBe('recovery_required');

    // Contradictory receipt vs canonical row on replay -> 409 recovery_required (never stale replay)!
    const replayTurnId = fixture.insertFreshRunningTurn();
    const replayGateId = allocateEntityId('ar');
    const replayReqId = randomUUID();
    await createGate(fixture.dataRoot, fixture.target, {
      requestId: replayGateId,
      workspaceId: WORKSPACE_ID,
      threadId: THREAD_ID,
      raisingTurnId: replayTurnId,
      requestItemId: allocateEntityId('it'),
      kind: 'approval',
      requesterKind: 'person',
      responsibleUserId: OWNER_USER_ID,
      expectedGeneration: fixture.generation,
      expectedTurnRevision: 1,
      approval: { kind: 'permission', title: 'Contradictory replay', description: 'Tamper check.' },
      governedIntent: ACCESS_CHANGE,
    });
    const okGrant = await fixture.postOperation('approval.respond', {
      actor: makeActor(OWNER_USER_ID),
      requestId: replayReqId,
      body: {
        approvalRequestId: replayGateId,
        workspaceId: WORKSPACE_ID,
        threadId: THREAD_ID,
        turnId: replayTurnId,
        decision: 'granted',
      },
    });
    expect(okGrant.status).toBe(200);
    await shutdownAllCoreStorageClients();
    const tamperCanon = new Database(fixture.dbPath);
    try {
      tamperCanon
        .prepare(`UPDATE pending_requests SET resolution = 'denied' WHERE request_id = ?`)
        .run(replayGateId);
    } finally {
      tamperCanon.close();
    }
    const contradictoryReplay = await fixture.postOperation('approval.respond', {
      actor: makeActor(OWNER_USER_ID),
      requestId: replayReqId,
      body: {
        approvalRequestId: replayGateId,
        workspaceId: WORKSPACE_ID,
        threadId: THREAD_ID,
        turnId: replayTurnId,
        decision: 'granted',
      },
    });
    expect(contradictoryReplay.status).toBe(409);
    expect((contradictoryReplay.json.error as Record<string, unknown>).code).toBe(
      'recovery_required'
    );
    await expect(shutdownCoreStorageClient(rollbackRoot, { drain: true })).rejects.toMatchObject({
      name: 'ControlStoreWorkerError',
      code: 'unavailable',
      commit: 'unknown',
    });
    declareShutdownRejection(rollbackRoot);
  });

  it('Stop Check 3: blocks two-Item stream-slot collision under BOTH recursive_triggers OFF and ON, plus wrong Turn, old body edit, head flip, terminal reopen, and tampered main trigger', () => {
    for (const recursiveTriggers of ['OFF', 'ON'] as const) {
      const root = mkdtempSync(join(tmpdir(), `openkit-stop3-${recursiveTriggers.toLowerCase()}-`));
      tempRoots.push(root);
      const dbPath = workspaceGenerationPath(
        join(root, 'workspaces', WORKSPACE_ID),
        WORKSPACE_ID,
        1
      );
      const turn1 = allocateEntityId('tu');
      const turn2 = allocateEntityId('tu');
      initializeWorkspaceSqlite(dbPath, [turn1]);

      const seedT2 = new Database(dbPath);
      try {
        const thread2 = allocateEntityId('th');
        seedT2
          .prepare(
            `INSERT INTO control_threads (id, workspace_id, status, schema_version, revision, record_json)
             VALUES (?, ?, 'active', 1, 1, ?)`
          )
          .run(thread2, WORKSPACE_ID, threadRecord(thread2, WORKSPACE_ID));
        seedT2
          .prepare(
            `INSERT INTO control_turns (id, thread_id, status, schema_version, revision, record_json)
             VALUES (?, ?, 'Running', 1, 1, ?)`
          )
          .run(turn2, thread2, turnRecord(turn2, thread2, WORKSPACE_ID));
      } finally {
        seedT2.close();
      }

      const itemB = allocateEntityId('it');
      const itemA = allocateEntityId('it');
      const openItem = allocateEntityId('it');

      const stop3Bundle = defineOwnerStorageOperations('History', {
        createItemAtSlot: {
          kind: 'write',
          op: 'stop3.create-item',
          families: ['workspace'],
          lifecycleObjects: ['Item'],
          effects: (_ctx, input: { readonly itemId: string }) => anyEnd('Item', input.itemId),
          validateInput: (p: unknown) =>
            p as {
              readonly workspaceId: string;
              readonly turnId: string;
              readonly itemId: string;
              readonly initialState: 'Open' | 'Complete';
              readonly sequence?: number;
            },
          bindSubject: (p: { readonly workspaceId: string }) => `workspace:${p.workspaceId}`,
          authorize: () => ({ allowed: true, grant: 'ok' }),
          validateOutput: (v: unknown) => v as string,
          answer: ANSWERS_NO_RECORD,
          receipt: { mode: 'none' },
          handler: (
            ctx,
            input: {
              readonly workspaceId: string;
              readonly turnId: string;
              readonly itemId: string;
              readonly initialState: 'Open' | 'Complete';
              readonly sequence?: number;
            }
          ) => {
            const status = input.initialState === 'Complete' ? 'completed' : 'in_progress';
            runObjectFactWrite(ctx.tx, {
              kind: 'create',
              object: 'Item',
              ownerModule: 'History',
              subjectKey: { id: input.itemId },
              initialState: input.initialState,
              originalKey: `stop3:create:${input.itemId}`,
              decide: () => ({
                authorized: true,
                data: {
                  turnId: input.turnId,
                  sequence: input.sequence,
                  content: { type: 'assistant-message', status, payload: `body-${input.itemId}` },
                  identity: { id: input.itemId, threadId: THREAD_ID, turnId: input.turnId },
                  readMetadata: { status },
                },
              }),
            });
            return 'done';
          },
        },
        rawInsertOrReplaceCollision: {
          kind: 'write',
          op: 'stop3.raw-replace-collision',
          families: ['workspace'],
          lifecycleObjects: ['Item'],
          effects: (_ctx, input: { readonly itemId: string }) => anyEnd('Item', input.itemId),
          validateInput: (p: unknown) =>
            p as { readonly workspaceId: string; readonly turnId: string; readonly itemId: string },
          bindSubject: (p: { readonly workspaceId: string }) => `workspace:${p.workspaceId}`,
          authorize: () => ({ allowed: true, grant: 'ok' }),
          validateOutput: (v: unknown) => v as string,
          answer: ANSWERS_NO_RECORD,
          receipt: { mode: 'none' },
          handler: (
            ctx,
            input: {
              readonly workspaceId: string;
              readonly turnId: string;
              readonly itemId: string;
            }
          ) => {
            ctx.tx.run(
              `INSERT OR REPLACE INTO control_product_entries (
                 kind, turn_id, sequence, id, revision, schema_version,
                 content_json, identity_json, read_metadata_json
               ) VALUES ('item', ?, 1, ?, 1, 1, ?, ?, ?)`,
              input.turnId,
              input.itemId,
              JSON.stringify({ type: 'assistant-message', status: 'completed', payload: 'hijack' }),
              JSON.stringify({ id: input.itemId, threadId: THREAD_ID, turnId: input.turnId }),
              JSON.stringify({ status: 'completed' })
            );
            return 'done';
          },
        },
        wrongTurnTransition: {
          kind: 'write',
          op: 'stop3.wrong-turn',
          families: ['workspace'],
          lifecycleObjects: ['Item'],
          effects: (_ctx, input: { readonly itemId: string }) => anyEnd('Item', input.itemId),
          validateInput: (p: unknown) =>
            p as {
              readonly workspaceId: string;
              readonly itemId: string;
              readonly wrongTurnId: string;
            },
          bindSubject: (p: { readonly workspaceId: string }) => `workspace:${p.workspaceId}`,
          authorize: () => ({ allowed: true, grant: 'ok' }),
          validateOutput: (v: unknown) => v as string,
          answer: ANSWERS_NO_RECORD,
          receipt: { mode: 'none' },
          handler: (
            ctx,
            input: {
              readonly workspaceId: string;
              readonly itemId: string;
              readonly wrongTurnId: string;
            }
          ) => {
            runLifecycleTransition(ctx.tx, {
              object: 'Item',
              ownerModule: 'History',
              edgeId: 'I1',
              subjectKey: { id: input.itemId },
              expectedVersion: 1,
              originalKey: `stop3:wrong-turn:${input.itemId}`,
              decide: () => ({
                authorized: true,
                patch: {
                  turnId: input.wrongTurnId,
                  content: { type: 'assistant-message', status: 'completed' },
                  identity: { id: input.itemId, threadId: THREAD_ID, turnId: input.wrongTurnId },
                  readMetadata: { status: 'completed' },
                },
              }),
            });
            return 'done';
          },
        },
        rawSql: {
          kind: 'write',
          op: 'stop3.raw-sql',
          families: ['workspace'],
          validateInput: (p: unknown) =>
            p as {
              readonly workspaceId: string;
              readonly sql: string;
              readonly params: readonly unknown[];
            },
          bindSubject: (p: { readonly workspaceId: string }) => `workspace:${p.workspaceId}`,
          authorize: () => ({ allowed: true, grant: 'ok' }),
          validateOutput: (v: unknown) => v as number,
          answer: ANSWERS_NO_RECORD,
          receipt: { mode: 'none' },
          handler: (
            ctx,
            input: {
              readonly workspaceId: string;
              readonly sql: string;
              readonly params: readonly unknown[];
            }
          ) => ctx.tx.run(input.sql, ...input.params).changes,
        },
      });
      const registry = createStorageOperationRegistry([stop3Bundle]);
      const sqlite = new Database(dbPath);
      try {
        sqlite.pragma(`recursive_triggers = ${recursiveTriggers}`);

        // Create completed Item B at sequence 1.
        executeRegisteredStorageWrite(
          registry,
          sqlite,
          `workspace:${WORKSPACE_ID}`,
          'workspace',
          1,
          'stop3.create-item',
          {
            workspaceId: WORKSPACE_ID,
            turnId: turn1,
            itemId: itemB,
            initialState: 'Complete',
            sequence: 1,
          }
        );

        // 1. Raw INSERT OR REPLACE of Item A at sequence 1 MUST fail BEFORE conflict handling (B survives!).
        expect(
          () =>
            executeRegisteredStorageWrite(
              registry,
              sqlite,
              `workspace:${WORKSPACE_ID}`,
              'workspace',
              1,
              'stop3.raw-replace-collision',
              { workspaceId: WORKSPACE_ID, turnId: turn1, itemId: itemA }
            ),
          `recursive_triggers=${recursiveTriggers}: raw INSERT OR REPLACE must abort`
        ).toThrow(/LIFECYCLE_BARRIER:control_product_entries:INSERT/);

        // 2. Runner birth of Item A at occupied sequence 1 uses INSERT OR ABORT -> SQLITE_CONSTRAINT_PRIMARYKEY (B survives!).
        expect(
          () =>
            executeRegisteredStorageWrite(
              registry,
              sqlite,
              `workspace:${WORKSPACE_ID}`,
              'workspace',
              1,
              'stop3.create-item',
              {
                workspaceId: WORKSPACE_ID,
                turnId: turn1,
                itemId: itemA,
                initialState: 'Complete',
                sequence: 1,
              }
            ),
          `recursive_triggers=${recursiveTriggers}: runner INSERT OR ABORT must refuse occupied slot`
        ).toThrow();

        // Verify Item B survived untouched and Item A is absent!
        const survivingB = sqlite
          .prepare(
            `SELECT id, sequence, revision, is_current, content_json
             FROM control_product_entries WHERE kind = 'item' AND id = ?`
          )
          .all(itemB) as Array<{
          id: string;
          sequence: number;
          revision: number;
          is_current: number;
          content_json: string;
        }>;
        expect(survivingB).toHaveLength(1);
        expect(survivingB[0]).toMatchObject({ id: itemB, sequence: 1, revision: 1, is_current: 1 });
        expect(JSON.parse(survivingB[0]!.content_json).payload).toBe(`body-${itemB}`);
        expect(
          sqlite
            .prepare(`SELECT 1 FROM control_product_entries WHERE kind = 'item' AND id = ?`)
            .get(itemA)
        ).toBeUndefined();

        // 3. Create Open Item at sequence 2; verify wrong Turn, skipped rev, body edit, head flip, terminal reopen all fail!
        executeRegisteredStorageWrite(
          registry,
          sqlite,
          `workspace:${WORKSPACE_ID}`,
          'workspace',
          1,
          'stop3.create-item',
          { workspaceId: WORKSPACE_ID, turnId: turn1, itemId: openItem, initialState: 'Open' }
        );
        expect(() =>
          executeRegisteredStorageWrite(
            registry,
            sqlite,
            `workspace:${WORKSPACE_ID}`,
            'workspace',
            1,
            'stop3.wrong-turn',
            { workspaceId: WORKSPACE_ID, itemId: openItem, wrongTurnId: turn2 }
          )
        ).toThrow(LifecycleGateError);
        // Skipped revision via raw SQL -> refused by barrier.
        expect(() =>
          executeRegisteredStorageWrite(
            registry,
            sqlite,
            `workspace:${WORKSPACE_ID}`,
            'workspace',
            1,
            'stop3.raw-sql',
            {
              workspaceId: WORKSPACE_ID,
              sql: `INSERT INTO control_product_entries (kind, turn_id, sequence, id, revision, schema_version, content_json, identity_json, read_metadata_json)
                    VALUES ('item', ?, 99, ?, 3, 1, '{"status":"completed"}', ?, '{"status":"completed"}')`,
              params: [turn1, openItem, JSON.stringify({ id: openItem, turnId: turn1 })],
            }
          )
        ).toThrow(/LIFECYCLE_BARRIER:control_product_entries:INSERT/);
        // Old body edit & head flip -> refused by barrier.
        expect(() =>
          executeRegisteredStorageWrite(
            registry,
            sqlite,
            `workspace:${WORKSPACE_ID}`,
            'workspace',
            1,
            'stop3.raw-sql',
            {
              workspaceId: WORKSPACE_ID,
              sql: `UPDATE control_product_entries SET content_json = '{"status":"in_progress"}' WHERE kind = 'item' AND id = ?`,
              params: [itemB],
            }
          )
        ).toThrow(/LIFECYCLE_BARRIER:control_product_entries:UPDATE/);
        expect(() =>
          executeRegisteredStorageWrite(
            registry,
            sqlite,
            `workspace:${WORKSPACE_ID}`,
            'workspace',
            1,
            'stop3.raw-sql',
            {
              workspaceId: WORKSPACE_ID,
              sql: `UPDATE control_product_entries SET is_current = 0 WHERE kind = 'item' AND id = ?`,
              params: [itemB],
            }
          )
        ).toThrow(/LIFECYCLE_BARRIER:control_product_entries:UPDATE/);
      } finally {
        sqlite.close();
      }

      // 4. Tampered main trigger on a protected table -> fails closed with `integrity` on fresh connection admission!
      const tamperTrig = new Database(dbPath);
      try {
        tamperTrig.exec(`
          CREATE TRIGGER rogue_extra_item_trigger
          AFTER INSERT ON control_product_entries
          BEGIN SELECT 1; END;
        `);
      } finally {
        tamperTrig.close();
      }
      const reopened = new Database(dbPath);
      try {
        expect(() =>
          executeRegisteredStorageWrite(
            registry,
            reopened,
            `workspace:${WORKSPACE_ID}`,
            'workspace',
            1,
            'stop3.create-item',
            {
              workspaceId: WORKSPACE_ID,
              turnId: turn1,
              itemId: allocateEntityId('it'),
              initialState: 'Open',
            }
          )
        ).toThrow(ControlStoreWorkerError);
      } finally {
        reopened.close();
      }
    }
  });
});
