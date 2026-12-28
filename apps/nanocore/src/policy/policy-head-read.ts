import type { RevisionScope } from '../config/index.js';
import type { StorageReadTx } from '../storage/core-write-operation-table.js';
import { StorageOperationRefusalError } from '../storage/storage-operation-refusal.js';

export function scopeKey(scope: RevisionScope): {
  readonly scopeKind: string;
  readonly scopeId: string;
} {
  return scope.kind === 'server'
    ? { scopeKind: 'server', scopeId: 'server' }
    : { scopeKind: 'workspace', scopeId: scope.workspaceId };
}

export function corruptPolicyError(check: string, cause?: unknown): StorageOperationRefusalError {
  return new StorageOperationRefusalError(
    'recovery_required',
    { owner: 'Policy', check, stage: 'validate' },
    cause === undefined ? undefined : { cause }
  );
}

/**
 * Reads the single active head revision ID for `scope` from `policy_heads`.
 * Fails closed when revisions exist in `policy_revisions` for this scope without a head row.
 */
export function readPolicyHeadIdInTx(tx: StorageReadTx, scope: RevisionScope): string | null {
  const { scopeKind, scopeId } = scopeKey(scope);
  const row = tx.get<{ readonly revision_id: string }>(
    `SELECT revision_id FROM policy_heads WHERE scope_kind = ? AND scope_id = ?`,
    scopeKind,
    scopeId
  );
  if (row) return row.revision_id;
  const anyRev = tx.get<{ readonly revision_id: string }>(
    `SELECT revision_id FROM policy_revisions WHERE scope_kind = ? AND scope_id = ? LIMIT 1`,
    scopeKind,
    scopeId
  );
  if (anyRev) {
    throw corruptPolicyError('policy-head-missing-with-revisions');
  }
  return null;
}
