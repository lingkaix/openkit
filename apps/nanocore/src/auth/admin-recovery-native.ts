import { isEntityId, TimestampSchema, UserIdSchema } from '@openkit/protocol';
import { z } from 'zod';
import { appendAuditEvent, prepareAuditEvent } from '../audit-events.js';
import {
  StorageOperationRefusalError,
  type StorageWriteTx,
} from '../storage/core-write-operation-table.js';
import type { CoreDb } from '../storage/db.js';
import { insertOpenKitAccessTokenRecord } from './access-token-store.js';
import { isCanonicalUserActive, isCanonicalUserActiveInTx } from './canonical-user-records.js';
import { insertOpenKitAccessTokenRecordInTx } from './identity-tx.js';

/** Stopped-operator SQL tuple: material and its output location never cross the wire. */
export const ControlAdminRecoveryInputSchema = z
  .object({
    requestId: z.string().uuid(),
    tokenId: z.string().refine((value): boolean => isEntityId('tok', value)),
    ownerUserId: UserIdSchema,
    tokenHash: z.string().regex(/^sha256:[0-9a-f]{64}$/u),
    issuedAt: TimestampSchema,
    expiresAt: TimestampSchema,
  })
  .strict();

/** Closed hash-only input to the Core writer. */
export type ControlAdminRecoveryInput = z.infer<typeof ControlAdminRecoveryInputSchema>;

/** Safe terminal error surfaced by the local operator executable and native recovery owner. */
export class AdminRecoveryError extends Error {
  /** Stable secret-free error code. */
  public readonly code: string;

  /** Creates one secret-free operator failure. */
  public constructor(code: string, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'AdminRecoveryError';
    this.code = code;
  }
}

/** Exact redacted Audit summary, shared by publication and same-attempt verification. */
export function recoveryAuditSummary(expiresAt: string): string {
  return `Local operator issued one server-admin Token expiring at ${expiresAt}.`;
}

/** Fixed half-state refusal; no SQL diagnostic or bound value may cross the writer. */
export const ADMIN_RECOVERY_REQUIRED = 'Administrator recovery state requires operator inspection.';

/** Creates the fail-closed half-state error for Main and its native tuple. */
export function recoveryRequired(): AdminRecoveryError {
  return new AdminRecoveryError('recovery_required', ADMIN_RECOVERY_REQUIRED);
}

/** Applies the stopped-operator Token and Audit tuple atomically inside a StorageWriteTx. */
export function applyControlAdminRecoveryInTx(
  tx: StorageWriteTx,
  input: ControlAdminRecoveryInput
): string {
  if (
    !isCanonicalUserActiveInTx(tx, input.ownerUserId) ||
    tx.get('SELECT 1 FROM openkit_access_tokens WHERE token_id = ?', input.tokenId) ||
    tx.get('SELECT 1 FROM audit_events WHERE request_id = ?', input.requestId)
  ) {
    throw new StorageOperationRefusalError('recovery_required', {
      owner: 'Identity',
      check: 'admin-recovery-precondition',
      stage: 'execute',
    });
  }
  insertOpenKitAccessTokenRecordInTx(tx, {
    tokenId: input.tokenId,
    tokenHash: input.tokenHash,
    ownerUserId: input.ownerUserId,
    scope: 'server-admin',
    workspaceIds: [],
    issuedAt: input.issuedAt,
    expiresAt: input.expiresAt,
  });
  const issuedAt = new Date(input.issuedAt);
  const event = prepareAuditEvent({
    workspaceId: null,
    action: 'auth.admin-recovery.issue',
    actor: { id: 'openkit-operator', kind: 'system', responsibleUserId: null },
    category: 'system',
    occurredAt: issuedAt,
    outcome: 'succeeded',
    requestId: input.requestId,
    resource: `auth-token:${input.tokenId}`,
    severity: 'info',
    subject: { id: input.ownerUserId, kind: 'user' },
    summary: recoveryAuditSummary(input.expiresAt),
    now: issuedAt,
  });
  appendAuditEvent(tx, event);
  return event.id;
}

/** Applies only the original stopped-operator Token and Audit tuple inside a caller-owned transaction. */
export function applyControlAdminRecovery(
  coreDb: CoreDb,
  input: ControlAdminRecoveryInput
): string {
  if (!coreDb.sqlite.inTransaction) {
    throw recoveryRequired();
  }
  if (
    !isCanonicalUserActive(coreDb, input.ownerUserId) ||
    coreDb.sqlite
      .prepare('SELECT 1 FROM openkit_access_tokens WHERE token_id = ?')
      .get(input.tokenId) ||
    coreDb.sqlite.prepare('SELECT 1 FROM audit_events WHERE request_id = ?').get(input.requestId)
  ) {
    throw recoveryRequired();
  }
  insertOpenKitAccessTokenRecord(coreDb, {
    tokenId: input.tokenId,
    tokenHash: input.tokenHash,
    ownerUserId: input.ownerUserId,
    scope: 'server-admin',
    workspaceIds: [],
    issuedAt: input.issuedAt,
    expiresAt: input.expiresAt,
  });
  const issuedAt = new Date(input.issuedAt);
  const event = prepareAuditEvent({
    workspaceId: null,
    action: 'auth.admin-recovery.issue',
    actor: { id: 'openkit-operator', kind: 'system', responsibleUserId: null },
    category: 'system',
    occurredAt: issuedAt,
    outcome: 'succeeded',
    requestId: input.requestId,
    resource: `auth-token:${input.tokenId}`,
    severity: 'info',
    subject: { id: input.ownerUserId, kind: 'user' },
    summary: recoveryAuditSummary(input.expiresAt),
    now: issuedAt,
  });
  appendAuditEvent(
    {
      run: (sqlText, ...params) => {
        const res = coreDb.sqlite.prepare(sqlText).run(...params);
        return { changes: res.changes, lastInsertRowid: res.lastInsertRowid };
      },
    },
    event
  );
  return event.id;
}
