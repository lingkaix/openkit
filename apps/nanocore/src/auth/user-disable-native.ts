import { appendAuditEvent, prepareAuditEvent } from '../audit-events.js';
import { WORKSPACE_ACCESS_DENIED } from '../operation-error.js';
import {
  StorageOperationRefusalError,
  type StorageReadTx,
  type StorageWriteTx,
} from '../storage/core-write-operation-table.js';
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
