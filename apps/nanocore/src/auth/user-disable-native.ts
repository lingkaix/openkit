import { isDeepStrictEqual } from 'node:util';
import { writeRetainedV1 } from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import { appendAuditEvent, prepareAuditEvent } from '../audit-events.js';
import {
  IdempotencyKeyConflictError,
  OperationError,
  WORKSPACE_ACCESS_DENIED,
} from '../operation-error.js';
import {
  StorageOperationRefusalError,
  type StorageReadTx,
  type StorageWriteTx,
  storageIdempotencyKey,
} from '../storage/core-write-operation-table.js';
import type { CoreDb } from '../storage/db.js';
import type {
  ControlCoreSharing,
  ControlCoreSharingResult,
} from '../storage/workspace-sharing-codecs.js';
import { isCurrentDeploymentAdministratorInTx, presentControlFacts } from './identity-tx.js';
import { type DisabledCanonicalUser, disableCanonicalUserInTx } from './user-lifecycle.js';

/** Reads a required disabled user projection inside a Core storage transaction. */
export function requireDisabledUserInTx(tx: StorageReadTx, userId: string): DisabledCanonicalUser {
  const row = tx.get<{ userId: string; status: string; disabledAt: string | null }>(
    'SELECT id AS userId, status, disabled_at AS disabledAt FROM users WHERE id = ?',
    userId
  );
  if (!row || row.status !== 'disabled' || !row.disabledAt) {
    throw new StorageOperationRefusalError('recovery_required', {
      owner: 'Identity',
      check: 'requireDisabledUserInTx',
      stage: 'replay',
    });
  }
  return { userId: row.userId, status: 'disabled', disabledAt: row.disabledAt };
}

/** Rejects receipt-miss execution if a prior `user.disable` audit already exists for this request. */
export function checkPriorUserDisableAuditInTx(
  tx: StorageReadTx,
  input: {
    readonly actorId: string;
    readonly requestId: string;
    readonly targetUserId: string;
  }
): void {
  const existing = tx.get<{ id: string }>(
    `SELECT audit_event_id AS id
     FROM audit_events
     WHERE action = 'user.disable' AND request_id = ? AND resource = ?
     LIMIT 1`,
    input.requestId,
    `user:${input.targetUserId}`
  );
  if (existing) {
    throw new StorageOperationRefusalError('recovery_required', {
      owner: 'Identity',
      check: 'checkPriorUserDisableAuditInTx',
      stage: 'prior-effect',
    });
  }
}

/** Disables the target user and writes `user.disable` audit atomically inside a Core write tx. */
export function applyUserDisableInTx(
  tx: StorageWriteTx,
  input: {
    readonly actorId: string;
    readonly requestId: string;
    readonly targetUserId: string;
    readonly now?: Date | undefined;
  }
): DisabledCanonicalUser {
  const now = input.now ?? new Date();
  const result = disableCanonicalUserInTx(tx, input.targetUserId, now);
  if (!result) {
    throw new StorageOperationRefusalError(WORKSPACE_ACCESS_DENIED.code, {
      owner: 'Identity',
      check: 'disableCanonicalUserInTx',
      stage: 'write',
    });
  }
  if (result.changed) {
    appendAuditEvent(
      tx,
      prepareAuditEvent({
        workspaceId: null,
        action: 'user.disable',
        category: 'system',
        actor: { kind: 'user', id: input.actorId },
        subject: { kind: 'user', id: input.targetUserId },
        requestId: input.requestId,
        outcome: 'succeeded',
        resource: `user:${input.targetUserId}`,
        severity: 'info',
        now,
        summary: 'Canonical user disabled.',
      })
    );
  }
  return result.user;
}

/** Applies the canonical User/session/Token/Audit/receipt tuple on CoreDb (cross-lane bridge). */
export function applyControlUserDisable(
  db: CoreDb,
  input: Extract<ControlCoreSharing, { command: 'user.disable' }>
): Extract<ControlCoreSharingResult, { kind: 'user' }> {
  if (db.scope !== 'core' || !db.sqlite.inTransaction) {
    throw new Error('User disable requires an open Core transaction.');
  }
  const txAdapter: StorageWriteTx = {
    get: <T>(sqlText: string, ...params: unknown[]) =>
      db.sqlite.prepare(sqlText).get(...params) as T | undefined,
    all: <T>(sqlText: string, ...params: unknown[]) =>
      db.sqlite.prepare(sqlText).all(...params) as T[],
    run: (sqlText: string, ...params: unknown[]) => {
      const result = db.sqlite.prepare(sqlText).run(...params);
      return { changes: result.changes, lastInsertRowid: result.lastInsertRowid };
    },
  };
  const { receipt, request, targetUserId } = input;
  const actor = presentControlFacts(input.actor);
  const actorId = actor.userId;
  const expectedScope = { coreId: 'server', actorId, targetUserId };
  if (
    receipt.command !== input.command ||
    receipt.requestId !== request.requestId ||
    receipt.responseKind !== 'user' ||
    !isDeepStrictEqual(receipt.scope, expectedScope) ||
    receipt.key !== storageIdempotencyKey(input.command, receipt.requestId, expectedScope) ||
    receipt.inputHash !== sha256CanonicalJson(request) ||
    receipt.expiresAt <= receipt.createdAt
  ) {
    throw new Error('User disable receipt metadata mismatch.');
  }
  if (!isCurrentDeploymentAdministratorInTx(txAdapter, actor)) {
    throw new OperationError(
      'deployment_admin_required',
      'Current deployment administrator authority is required.',
      403
    );
  }
  const prior = db.sqlite
    .prepare(
      `SELECT command_name, request_id, scope_json, input_hash, response_kind, response_id, expires_at
       FROM idempotency_requests
       WHERE request_key = ? AND (expires_at IS NULL OR expires_at > ?)`
    )
    .get(receipt.key, receipt.createdAt) as
    | {
        command_name: string;
        request_id: string;
        scope_json: string;
        input_hash: string;
        response_kind: string;
        response_id: string;
        expires_at: string | null;
      }
    | undefined;
  if (prior) {
    if (prior.input_hash !== receipt.inputHash) throw new IdempotencyKeyConflictError();
    if (
      prior.command_name !== input.command ||
      prior.request_id !== receipt.requestId ||
      !isDeepStrictEqual(JSON.parse(prior.scope_json), expectedScope) ||
      prior.response_kind !== 'user' ||
      prior.response_id !== targetUserId
    ) {
      throw new OperationError(
        'recovery_required',
        'The command outcome cannot be proven from its current durable owners.',
        409
      );
    }
    try {
      return { kind: 'user', value: requireDisabledUserInTx(txAdapter, targetUserId) };
    } catch {
      throw new OperationError(
        'recovery_required',
        'The command outcome cannot be proven from its current durable owners.',
        409
      );
    }
  }
  try {
    checkPriorUserDisableAuditInTx(txAdapter, {
      actorId,
      requestId: request.requestId,
      targetUserId,
    });
  } catch {
    throw new OperationError(
      'recovery_required',
      'The command effect exists without its matching receipt.',
      409
    );
  }
  let disabledUser: DisabledCanonicalUser;
  try {
    disabledUser = applyUserDisableInTx(txAdapter, {
      actorId,
      requestId: request.requestId,
      targetUserId,
    });
  } catch (error) {
    if (
      error instanceof StorageOperationRefusalError &&
      error.code === WORKSPACE_ACCESS_DENIED.code
    ) {
      throw new OperationError(WORKSPACE_ACCESS_DENIED.code, WORKSPACE_ACCESS_DENIED.message, 403);
    }
    throw error;
  }
  db.sqlite
    .prepare(
      `INSERT INTO idempotency_requests (
        request_key, command_name, request_id, scope_json, input_hash,
        response_kind, response_id, response_json, created_at, expires_at, schema_version
      ) VALUES (?, ?, ?, ?, ?, 'user', ?, NULL, ?, ?, ?)`
    )
    .run(
      receipt.key,
      receipt.command,
      receipt.requestId,
      JSON.stringify(expectedScope),
      receipt.inputHash,
      disabledUser.userId,
      receipt.createdAt,
      receipt.expiresAt,
      writeRetainedV1({}).schemaVersion
    );
  return { kind: 'user', value: disabledUser };
}
