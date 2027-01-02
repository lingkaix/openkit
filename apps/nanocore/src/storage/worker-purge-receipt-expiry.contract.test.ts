import { randomUUID } from 'node:crypto';
import { allocateEntityId } from '@openkit/protocol';
import type Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { appendAuditEvent, prepareAuditEvent } from '../audit-events.js';
import {
  type PurgeResult,
  workerEnvironmentHistoryStorageOperations,
} from '../worker-environments/worker-environment-storage-ops.js';
import { controlStoreFor, executeRunnerStatement } from './control-store.js';
import {
  createStorageOperationRegistry,
  executeRegisteredStorageRead,
  executeRegisteredStorageWrite,
  executeRunnerIdempotencyReceiptDelete,
  storageIdempotencyKey,
} from './core-write-operation-table.js';
import type { StorageCaller } from './storage-caller.js';
import { StorageOperationRefusalError } from './storage-operation-refusal.js';
import { createStorageFixture, type StorageFixture } from './test-support/storage-fixture.js';

/** Seven-day receipt retention window fixed by docs/core/protocol.md (independent of production constants). */
const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

const registry = createStorageOperationRegistry([workerEnvironmentHistoryStorageOperations]);
const openFixtures: StorageFixture[] = [];

afterEach(async () => {
  vi.useRealTimers();
  while (openFixtures.length > 0) {
    await openFixtures.pop()?.close();
  }
});

function createWorkspaceFixture(memberId: string): {
  readonly db: Database.Database;
  readonly workspaceId: string;
} {
  const fixture = createStorageFixture([memberId]);
  fixture.workspace.pragma('foreign_keys = ON');
  openFixtures.push(fixture);
  return { db: fixture.workspace, workspaceId: fixture.workspaceId };
}

function adminCaller(userId: string): StorageCaller {
  return { kind: 'user', userId, isDeploymentAdministrator: true };
}

function unauthorizedCaller(userId: string): StorageCaller {
  return { kind: 'user', userId, isDeploymentAdministrator: false };
}

function expectRefusal(fn: () => unknown, code: string, status: number): void {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(StorageOperationRefusalError);
  const refusal = caught as StorageOperationRefusalError;
  expect(refusal.code).toBe(code);
  expect(refusal.status).toBe(status);
}

function countPurgeAudits(
  db: Database.Database,
  workspaceId: string,
  requestId: string,
  storageRef: string
): number {
  const row = db
    .prepare(
      `SELECT COUNT(*) AS count
       FROM audit_events
       WHERE workspace_id = ?
         AND action = 'worker_environment.purge.recorded'
         AND request_id = ?
         AND resource = ?`
    )
    .get(workspaceId, requestId, storageRef) as { readonly count: number };
  return row.count;
}

describe('Worker environment purge receipt interval & expiry contracts (A-PRT-103/105/106/109)', () => {
  it('refuses malformed present purge receipt intervals before classifying expiry, including null, invalid dates, equality, reversed, and non-7-day TTL', () => {
    vi.useFakeTimers();
    const baseMs = Date.parse('2026-12-20T10:00:00.000Z');
    vi.setSystemTime(baseMs);

    const actorId = allocateEntityId('usr');
    const { db, workspaceId } = createWorkspaceFixture(actorId);
    const caller = adminCaller(actorId);
    const dbKey = `workspace:${workspaceId}`;
    const scope = 'workspace' as const;

    const recordOne = (storageRef: string, requestId: string) => {
      const semanticInput = { storageRef, expectedRevision: 3, requestId };
      const purgeResult: PurgeResult = {
        outcome: 'purged',
        state: 'purged',
        revision: 4,
        updatedAt: new Date(baseMs).toISOString(),
      };
      const write = executeRegisteredStorageWrite<{
        readonly storageRef: string;
        readonly purgeResult: PurgeResult;
      }>(registry, db, dbKey, scope, undefined, 'history.worker-env.record-purge-receipt', {
        workspaceId,
        caller,
        storageRef,
        requestId,
        purgeResult,
        semanticInput,
      });
      const requestKey = storageIdempotencyKey('worker_environment.purge', requestId, {
        actorId,
        storageRef,
        workspaceId,
      });
      return { requestKey, semanticInput, purgeResult: write.value.purgeResult };
    };

    // Verify a freshly recorded purge receipt fixes its exact 7-day TTL and replays before expiry.
    const validRef = 'vol_valid_7d_ttl';
    const validReqId = randomUUID();
    const validRecorded = recordOne(validRef, validReqId);
    const storedReceipt = db
      .prepare('SELECT created_at, expires_at FROM idempotency_requests WHERE request_key = ?')
      .get(validRecorded.requestKey) as
      | { readonly created_at: string; readonly expires_at: string | null }
      | undefined;
    expect(storedReceipt).toEqual({
      created_at: new Date(baseMs).toISOString(),
      expires_at: new Date(baseMs + SEVEN_DAYS_MS).toISOString(),
    });
    vi.setSystemTime(baseMs + SEVEN_DAYS_MS - 1_000);
    expect(
      executeRegisteredStorageRead(
        registry,
        db,
        dbKey,
        scope,
        undefined,
        'history.worker-env.check-purge-receipt',
        {
          workspaceId,
          caller,
          storageRef: validRef,
          requestId: validReqId,
          semanticInput: validRecorded.semanticInput,
        }
      )
    ).toEqual({ storageRef: validRef, purgeResult: validRecorded.purgeResult });

    const cases: readonly {
      readonly label: string;
      readonly createdAt: string;
      readonly expiresAt: string | null;
      readonly checkAtMs: number;
    }[] = [
      {
        label: 'null expires_at',
        createdAt: new Date(baseMs).toISOString(),
        expiresAt: null,
        checkAtMs: baseMs + 1_000,
      },
      {
        label: 'invalid expires_at date',
        createdAt: new Date(baseMs).toISOString(),
        expiresAt: 'not-a-valid-iso-date',
        checkAtMs: baseMs + SEVEN_DAYS_MS + 1_000,
      },
      {
        label: 'invalid created_at date',
        createdAt: 'not-a-valid-iso-date',
        expiresAt: new Date(baseMs + SEVEN_DAYS_MS).toISOString(),
        checkAtMs: baseMs + SEVEN_DAYS_MS + 1_000,
      },
      {
        label: 'equal created_at and expires_at',
        createdAt: new Date(baseMs).toISOString(),
        expiresAt: new Date(baseMs).toISOString(),
        checkAtMs: baseMs + 1_000,
      },
      {
        label: 'reversed expires_at before created_at',
        createdAt: new Date(baseMs).toISOString(),
        expiresAt: new Date(baseMs - 60_000).toISOString(),
        checkAtMs: baseMs + 1_000,
      },
      {
        label: 'non-7-day TTL (6 days)',
        createdAt: new Date(baseMs).toISOString(),
        expiresAt: new Date(baseMs + 6 * 24 * 60 * 60 * 1000).toISOString(),
        checkAtMs: baseMs + SEVEN_DAYS_MS + 1_000,
      },
      {
        label: 'non-7-day TTL (1 hour)',
        createdAt: new Date(baseMs).toISOString(),
        expiresAt: new Date(baseMs + 3_600_000).toISOString(),
        checkAtMs: baseMs + SEVEN_DAYS_MS + 1_000,
      },
    ];

    for (const c of cases) {
      vi.setSystemTime(baseMs);
      const storageRef = `vol_${c.label.replace(/[^a-z0-9]+/gi, '_')}`;
      const requestId = randomUUID();
      const { requestKey, semanticInput, purgeResult } = recordOne(storageRef, requestId);

      controlStoreFor(db).write((tx) => {
        executeRunnerStatement(
          tx,
          [{ table: 'idempotency_requests', action: 'UPDATE' }],
          `UPDATE idempotency_requests SET created_at = ?, expires_at = ? WHERE request_key = ?`,
          [c.createdAt, c.expiresAt, requestKey]
        );
      });

      vi.setSystemTime(c.checkAtMs);
      expectRefusal(
        () =>
          executeRegisteredStorageRead(
            registry,
            db,
            dbKey,
            scope,
            undefined,
            'history.worker-env.check-purge-receipt',
            { workspaceId, caller, storageRef, requestId, semanticInput }
          ),
        'recovery_required',
        409
      );
      expectRefusal(
        () =>
          executeRegisteredStorageWrite(
            registry,
            db,
            dbKey,
            scope,
            undefined,
            'history.worker-env.record-purge-receipt',
            { workspaceId, caller, storageRef, requestId, purgeResult, semanticInput }
          ),
        'recovery_required',
        409
      );
    }
  });

  it('treats a valid expired purge receipt identically whether retained (even with differing payload) or pruned, letting intact durable proof govern replay and conflict', () => {
    vi.useFakeTimers();
    const t0 = Date.parse('2026-12-20T10:00:00.000Z');
    const tExpiry = t0 + SEVEN_DAYS_MS;
    vi.setSystemTime(t0);

    const actorId = allocateEntityId('usr');
    const { db, workspaceId } = createWorkspaceFixture(actorId);
    const caller = adminCaller(actorId);
    const outsider = unauthorizedCaller(allocateEntityId('usr'));
    const dbKey = `workspace:${workspaceId}`;
    const scope = 'workspace' as const;
    const storageRef = 'vol_expired_parity';
    const requestId = randomUUID();
    const semanticInput = { storageRef, expectedRevision: 5, requestId };
    const changedInput = { storageRef, expectedRevision: 6, requestId };
    const originalResult: PurgeResult = {
      outcome: 'purged',
      state: 'purged',
      revision: 6,
      updatedAt: new Date(t0).toISOString(),
    };

    const recorded = executeRegisteredStorageWrite<{
      readonly storageRef: string;
      readonly purgeResult: PurgeResult;
    }>(registry, db, dbKey, scope, undefined, 'history.worker-env.record-purge-receipt', {
      workspaceId,
      caller,
      storageRef,
      requestId,
      purgeResult: originalResult,
      semanticInput,
    });
    expect(recorded.value).toEqual({ storageRef, purgeResult: originalResult });
    expect(countPurgeAudits(db, workspaceId, requestId, storageRef)).toBe(1);

    const requestKey = storageIdempotencyKey('worker_environment.purge', requestId, {
      actorId,
      storageRef,
      workspaceId,
    });

    // Mutate the receipt's payload/response metadata while keeping its exact valid 7-day interval.
    const differingFacts = JSON.stringify({
      purgeResult: {
        outcome: 'retained',
        state: 'purge-pending',
        revision: 99,
        updatedAt: new Date(t0).toISOString(),
      },
    });
    controlStoreFor(db).write((tx) => {
      executeRunnerStatement(
        tx,
        [{ table: 'idempotency_requests', action: 'UPDATE' }],
        `UPDATE idempotency_requests
         SET input_hash = ?, response_id = ?, response_json = ?
         WHERE request_key = ?`,
        ['f'.repeat(64), 'vol_other_expired_receipt', differingFacts, requestKey]
      );
    });

    // Before expiry (1ms left), live contradiction MUST still refuse recovery_required.
    vi.setSystemTime(tExpiry - 1);
    expectRefusal(
      () =>
        executeRegisteredStorageRead(
          registry,
          db,
          dbKey,
          scope,
          undefined,
          'history.worker-env.check-purge-receipt',
          { workspaceId, caller, storageRef, requestId, semanticInput }
        ),
      'recovery_required',
      409
    );

    // At exact expiry boundary (expiresAtMs === now) AND strictly after expiry, retained valid
    // expired receipt MUST behave identically to pruned: durable decision replays & conflicts.
    for (const checkAt of [tExpiry, tExpiry + 60_000]) {
      vi.setSystemTime(checkAt);
      // Authorization still runs before any replay or conflict disclosure.
      expectRefusal(
        () =>
          executeRegisteredStorageRead(
            registry,
            db,
            dbKey,
            scope,
            undefined,
            'history.worker-env.check-purge-receipt',
            { workspaceId, caller: outsider, storageRef, requestId, semanticInput: changedInput }
          ),
        'workspace_access_denied',
        403
      );
      const checkedRetained = executeRegisteredStorageRead<{
        readonly storageRef: string;
        readonly purgeResult: PurgeResult;
      } | null>(registry, db, dbKey, scope, undefined, 'history.worker-env.check-purge-receipt', {
        workspaceId,
        caller,
        storageRef,
        requestId,
        semanticInput,
      });
      expect(checkedRetained).toEqual({ storageRef, purgeResult: originalResult });

      const replayedRetained = executeRegisteredStorageWrite<{
        readonly storageRef: string;
        readonly purgeResult: PurgeResult;
      }>(registry, db, dbKey, scope, undefined, 'history.worker-env.record-purge-receipt', {
        workspaceId,
        caller,
        storageRef,
        requestId,
        purgeResult: {
          outcome: 'unknown',
          state: 'unknown',
          revision: 999,
          updatedAt: new Date(checkAt).toISOString(),
        },
        semanticInput,
      });
      expect(replayedRetained.replayed).toBe(true);
      expect(replayedRetained.value).toEqual({ storageRef, purgeResult: originalResult });
      expect(countPurgeAudits(db, workspaceId, requestId, storageRef)).toBe(1);

      expectRefusal(
        () =>
          executeRegisteredStorageRead(
            registry,
            db,
            dbKey,
            scope,
            undefined,
            'history.worker-env.check-purge-receipt',
            { workspaceId, caller, storageRef, requestId, semanticInput: changedInput }
          ),
        'idempotency_key_conflict',
        409
      );
      expectRefusal(
        () =>
          executeRegisteredStorageWrite(
            registry,
            db,
            dbKey,
            scope,
            undefined,
            'history.worker-env.record-purge-receipt',
            {
              workspaceId,
              caller,
              storageRef,
              requestId,
              purgeResult: originalResult,
              semanticInput: changedInput,
            }
          ),
        'idempotency_key_conflict',
        409
      );
    }

    // Now prune the expired receipt and confirm identical replay and conflict behavior.
    controlStoreFor(db).write((tx) => {
      executeRunnerIdempotencyReceiptDelete(
        tx,
        `DELETE FROM idempotency_requests WHERE request_key = ?`,
        [requestKey]
      );
    });
    vi.setSystemTime(tExpiry + 120_000);
    const checkedPruned = executeRegisteredStorageRead<{
      readonly storageRef: string;
      readonly purgeResult: PurgeResult;
    } | null>(registry, db, dbKey, scope, undefined, 'history.worker-env.check-purge-receipt', {
      workspaceId,
      caller,
      storageRef,
      requestId,
      semanticInput,
    });
    expect(checkedPruned).toEqual({ storageRef, purgeResult: originalResult });

    const replayedPruned = executeRegisteredStorageWrite<{
      readonly storageRef: string;
      readonly purgeResult: PurgeResult;
    }>(registry, db, dbKey, scope, undefined, 'history.worker-env.record-purge-receipt', {
      workspaceId,
      caller,
      storageRef,
      requestId,
      purgeResult: originalResult,
      semanticInput,
    });
    expect(replayedPruned.replayed).toBe(true);
    expect(replayedPruned.value).toEqual({ storageRef, purgeResult: originalResult });
    expect(countPurgeAudits(db, workspaceId, requestId, storageRef)).toBe(1);

    expectRefusal(
      () =>
        executeRegisteredStorageRead(
          registry,
          db,
          dbKey,
          scope,
          undefined,
          'history.worker-env.check-purge-receipt',
          { workspaceId, caller, storageRef, requestId, semanticInput: changedInput }
        ),
      'idempotency_key_conflict',
      409
    );
  });

  it('keeps refusals on premature loss, missing decision behind a present receipt (live or expired), and incomplete or contradictory durable proof', () => {
    vi.useFakeTimers();
    const t0 = Date.parse('2026-12-20T10:00:00.000Z');
    vi.setSystemTime(t0);

    const actorId = allocateEntityId('usr');
    const { db, workspaceId } = createWorkspaceFixture(actorId);
    const caller = adminCaller(actorId);
    const dbKey = `workspace:${workspaceId}`;
    const scope = 'workspace' as const;

    // 1. Premature loss before 7d expiry (pruned receipt while decision is recent).
    const reqPremature = randomUUID();
    const refPremature = 'vol_premature_loss';
    const inputPremature = {
      storageRef: refPremature,
      expectedRevision: 1,
      requestId: reqPremature,
    };
    const resultPremature: PurgeResult = {
      outcome: 'purged',
      state: 'purged',
      revision: 2,
      updatedAt: new Date(t0).toISOString(),
    };
    executeRegisteredStorageWrite(
      registry,
      db,
      dbKey,
      scope,
      undefined,
      'history.worker-env.record-purge-receipt',
      {
        workspaceId,
        caller,
        storageRef: refPremature,
        requestId: reqPremature,
        purgeResult: resultPremature,
        semanticInput: inputPremature,
      }
    );
    const keyPremature = storageIdempotencyKey('worker_environment.purge', reqPremature, {
      actorId,
      storageRef: refPremature,
      workspaceId,
    });
    controlStoreFor(db).write((tx) => {
      executeRunnerIdempotencyReceiptDelete(
        tx,
        `DELETE FROM idempotency_requests WHERE request_key = ?`,
        [keyPremature]
      );
    });
    vi.setSystemTime(t0 + 60_000);
    expectRefusal(
      () =>
        executeRegisteredStorageRead(
          registry,
          db,
          dbKey,
          scope,
          undefined,
          'history.worker-env.check-purge-receipt',
          {
            workspaceId,
            caller,
            storageRef: refPremature,
            requestId: reqPremature,
            semanticInput: inputPremature,
          }
        ),
      'recovery_required',
      409
    );

    // 2. Orphan present receipt with missing durable decision — both live AND valid-expired MUST refuse.
    for (const expired of [false, true]) {
      vi.setSystemTime(t0);
      const reqOrphan = randomUUID();
      const refOrphan = expired ? 'vol_orphan_expired' : 'vol_orphan_live';
      const inputOrphan = { storageRef: refOrphan, expectedRevision: 1, requestId: reqOrphan };
      const keyOrphan = storageIdempotencyKey('worker_environment.purge', reqOrphan, {
        actorId,
        storageRef: refOrphan,
        workspaceId,
      });
      const createdAt = new Date(t0).toISOString();
      const expiresAt = new Date(t0 + SEVEN_DAYS_MS).toISOString();
      controlStoreFor(db).write((tx) => {
        executeRunnerStatement(
          tx,
          [{ table: 'idempotency_requests', action: 'INSERT' }],
          `INSERT INTO idempotency_requests (
             request_key, command_name, request_id, scope_json, input_hash,
             response_kind, response_id, created_at, expires_at
           ) VALUES (?, 'worker_environment.purge', ?, '{}', ?, 'worker_environment', ?, ?, ?)`,
          [keyOrphan, reqOrphan, 'a'.repeat(64), refOrphan, createdAt, expiresAt]
        );
      });
      vi.setSystemTime(expired ? t0 + SEVEN_DAYS_MS + 60_000 : t0 + 60_000);
      expectRefusal(
        () =>
          executeRegisteredStorageRead(
            registry,
            db,
            dbKey,
            scope,
            undefined,
            'history.worker-env.check-purge-receipt',
            {
              workspaceId,
              caller,
              storageRef: refOrphan,
              requestId: reqOrphan,
              semanticInput: inputOrphan,
            }
          ),
        'recovery_required',
        409
      );
    }

    // 3. Contradictory durable Audit decisions for the same purge request MUST refuse even after expiry.
    vi.setSystemTime(t0);
    const reqContra = randomUUID();
    const refContra = 'vol_contradictory_durable';
    const inputContra = { storageRef: refContra, expectedRevision: 2, requestId: reqContra };
    executeRegisteredStorageWrite(
      registry,
      db,
      dbKey,
      scope,
      undefined,
      'history.worker-env.record-purge-receipt',
      {
        workspaceId,
        caller,
        storageRef: refContra,
        requestId: reqContra,
        purgeResult: {
          outcome: 'purged',
          state: 'purged',
          revision: 3,
          updatedAt: new Date(t0).toISOString(),
        },
        semanticInput: inputContra,
      }
    );
    controlStoreFor(db).write((tx) => {
      appendAuditEvent(
        tx,
        prepareAuditEvent({
          workspaceId,
          requestId: reqContra,
          actor: { kind: 'user', id: actorId },
          category: 'system',
          action: 'worker_environment.purge.recorded',
          resource: refContra,
          outcome: 'unknown',
          summary: 'Contradictory durable purge decision',
          now: new Date(t0 + 1_000),
        }),
        {
          purgeDecision: {
            inputHash: 'b'.repeat(64),
            outcome: 'unknown',
            state: 'unknown',
            revision: 9,
            decidedAt: new Date(t0 + 1_000).toISOString(),
          },
        }
      );
    });
    vi.setSystemTime(t0 + SEVEN_DAYS_MS + 60_000);
    expectRefusal(
      () =>
        executeRegisteredStorageRead(
          registry,
          db,
          dbKey,
          scope,
          undefined,
          'history.worker-env.check-purge-receipt',
          {
            workspaceId,
            caller,
            storageRef: refContra,
            requestId: reqContra,
            semanticInput: inputContra,
          }
        ),
      'recovery_required',
      409
    );

    // 4. Incomplete/corrupt durable proof (null typed columns + non-JSON summary) MUST refuse.
    vi.setSystemTime(t0);
    const reqCorrupt = randomUUID();
    const refCorrupt = 'vol_corrupt_durable';
    const inputCorrupt = { storageRef: refCorrupt, expectedRevision: 2, requestId: reqCorrupt };
    controlStoreFor(db).write((tx) => {
      appendAuditEvent(
        tx,
        prepareAuditEvent({
          workspaceId,
          requestId: reqCorrupt,
          actor: { kind: 'user', id: actorId },
          category: 'system',
          action: 'worker_environment.purge.recorded',
          resource: refCorrupt,
          outcome: 'succeeded',
          summary: 'unparseable-durable-summary',
          now: new Date(t0),
        })
      );
    });
    vi.setSystemTime(t0 + SEVEN_DAYS_MS + 60_000);
    expectRefusal(
      () =>
        executeRegisteredStorageRead(
          registry,
          db,
          dbKey,
          scope,
          undefined,
          'history.worker-env.check-purge-receipt',
          {
            workspaceId,
            caller,
            storageRef: refCorrupt,
            requestId: reqCorrupt,
            semanticInput: inputCorrupt,
          }
        ),
      'recovery_required',
      409
    );
  });

  it('refuses recovery_required on missing or malformed actor_json in a pruned expired purge Audit while preserving per-user separation for a proved different user (A-PRT-104/106/109, 97955e24)', () => {
    vi.useFakeTimers();
    const t0 = Date.parse('2026-12-20T10:00:00.000Z');
    const tAfterExpiry = t0 + SEVEN_DAYS_MS + 60_000;
    vi.setSystemTime(t0);

    const actorA = allocateEntityId('usr');
    const actorB = allocateEntityId('usr');
    const { db, workspaceId } = createWorkspaceFixture(actorA);
    const callerA = adminCaller(actorA);
    const callerB = adminCaller(actorB);
    const dbKey = `workspace:${workspaceId}`;
    const scope = 'workspace' as const;

    // Control 1: Proven different user on the same (workspaceId, storageRef, requestId) after
    // expiry + pruning MUST preserve ordinary per-user separation (returns null for callerA,
    // replays for callerB).
    const reqOtherUser = randomUUID();
    const refOtherUser = 'vol_other_user_separation';
    const inputOtherUser = {
      storageRef: refOtherUser,
      expectedRevision: 1,
      requestId: reqOtherUser,
    };
    const resultOtherUser: PurgeResult = {
      outcome: 'purged',
      state: 'purged',
      revision: 2,
      updatedAt: new Date(t0).toISOString(),
    };
    executeRegisteredStorageWrite(
      registry,
      db,
      dbKey,
      scope,
      undefined,
      'history.worker-env.record-purge-receipt',
      {
        workspaceId,
        caller: callerB,
        storageRef: refOtherUser,
        requestId: reqOtherUser,
        purgeResult: resultOtherUser,
        semanticInput: inputOtherUser,
      }
    );
    const keyOtherUserB = storageIdempotencyKey('worker_environment.purge', reqOtherUser, {
      actorId: actorB,
      storageRef: refOtherUser,
      workspaceId,
    });
    controlStoreFor(db).write((tx) => {
      executeRunnerIdempotencyReceiptDelete(
        tx,
        `DELETE FROM idempotency_requests WHERE request_key = ?`,
        [keyOtherUserB]
      );
    });
    vi.setSystemTime(tAfterExpiry);
    expect(
      executeRegisteredStorageRead(
        registry,
        db,
        dbKey,
        scope,
        undefined,
        'history.worker-env.check-purge-receipt',
        {
          workspaceId,
          caller: callerA,
          storageRef: refOtherUser,
          requestId: reqOtherUser,
          semanticInput: inputOtherUser,
        }
      )
    ).toBeNull();
    expect(
      executeRegisteredStorageRead(
        registry,
        db,
        dbKey,
        scope,
        undefined,
        'history.worker-env.check-purge-receipt',
        {
          workspaceId,
          caller: callerB,
          storageRef: refOtherUser,
          requestId: reqOtherUser,
          semanticInput: inputOtherUser,
        }
      )
    ).toEqual({ storageRef: refOtherUser, purgeResult: resultOtherUser });

    // Control 2: Missing (NULL), non-JSON, or structurally malformed actor_json on an otherwise
    // intact expired purge Audit with pruned receipt MUST refuse recovery_required (never report
    // null / no history or allow a new effect when the owner cannot tell who acted).
    const unreadableVariants: readonly {
      readonly label: string;
      readonly actorJson: string | null;
    }[] = [
      { label: 'null_actor', actorJson: null },
      { label: 'malformed_json_actor', actorJson: '{not-valid-json' },
      { label: 'empty_object_actor', actorJson: '{}' },
      { label: 'missing_id_actor', actorJson: JSON.stringify({ kind: 'user' }) },
    ];

    for (const variant of unreadableVariants) {
      vi.setSystemTime(t0);
      const reqBad = randomUUID();
      const refBad = `vol_${variant.label}`;
      const inputBad = { storageRef: refBad, expectedRevision: 4, requestId: reqBad };
      const resultBad: PurgeResult = {
        outcome: 'purged',
        state: 'purged',
        revision: 5,
        updatedAt: new Date(t0).toISOString(),
      };
      const iso = new Date(t0).toISOString();
      db.prepare(
        `INSERT INTO audit_events (
           audit_event_id, schema_version, workspace_id, request_id, actor_json,
           category, action, resource, outcome, severity, summary, created_at, occurred_at,
           purge_input_hash, purge_outcome, purge_state, purge_revision, purge_decided_at
         ) VALUES (?, 1, ?, ?, ?, 'system', 'worker_environment.purge.recorded', ?, 'succeeded', 'info', ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        allocateEntityId('aud'),
        workspaceId,
        reqBad,
        variant.actorJson,
        refBad,
        `Recorded Worker environment purge (${resultBad.outcome}, ${resultBad.state}, revision ${resultBad.revision}).`,
        iso,
        iso,
        'c'.repeat(64),
        resultBad.outcome,
        resultBad.state,
        resultBad.revision,
        resultBad.updatedAt
      );
      expect(countPurgeAudits(db, workspaceId, reqBad, refBad)).toBe(1);

      vi.setSystemTime(tAfterExpiry);
      expectRefusal(
        () =>
          executeRegisteredStorageRead(
            registry,
            db,
            dbKey,
            scope,
            undefined,
            'history.worker-env.check-purge-receipt',
            {
              workspaceId,
              caller: callerA,
              storageRef: refBad,
              requestId: reqBad,
              semanticInput: inputBad,
            }
          ),
        'recovery_required',
        409
      );
      expectRefusal(
        () =>
          executeRegisteredStorageWrite(
            registry,
            db,
            dbKey,
            scope,
            undefined,
            'history.worker-env.record-purge-receipt',
            {
              workspaceId,
              caller: callerA,
              storageRef: refBad,
              requestId: reqBad,
              purgeResult: resultBad,
              semanticInput: inputBad,
            }
          ),
        'recovery_required',
        409
      );
      expect(countPurgeAudits(db, workspaceId, reqBad, refBad)).toBe(1);
    }
  });
});
