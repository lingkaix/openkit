import type { OperationInput } from '@openkit/app-api-schemas';
import { isEntityId } from '@openkit/protocol';
import type { StorageReadTx, StorageWriteTx } from '../storage/core-write-operation-table.js';
import type { CoreDb } from '../storage/db.js';

export interface CanonicalUserLookupRow {
  readonly userId: string;
  readonly displayName: string | null;
  readonly status: 'active' | 'disabled';
}

/** Looks up one unambiguous human user inside a read-only storage transaction. */
export function lookupCanonicalUserInTx(
  tx: StorageReadTx,
  selector: OperationInput<'user.lookup'>['selector']
): CanonicalUserLookupRow | undefined {
  let rows: CanonicalUserLookupRow[];
  if ('targetUserId' in selector) {
    rows = tx.all<CanonicalUserLookupRow>(
      `SELECT id AS userId, CASE WHEN instr(display_name, '@') = 0 THEN display_name END AS displayName, status
       FROM users WHERE kind = 'human' AND id = ? LIMIT 2`,
      selector.targetUserId
    );
  } else if ('email' in selector) {
    rows = tx.all<CanonicalUserLookupRow>(
      `SELECT id AS userId, CASE WHEN instr(display_name, '@') = 0 THEN display_name END AS displayName, status
       FROM users WHERE kind = 'human' AND lower(trim(email)) = ? LIMIT 2`,
      selector.email.trim().toLowerCase()
    );
  } else {
    rows = tx.all<CanonicalUserLookupRow>(
      `SELECT id AS userId, CASE WHEN instr(display_name, '@') = 0 THEN display_name END AS displayName, status
       FROM users WHERE kind = 'human' AND display_name = ? LIMIT 2`,
      selector.displayName
    );
  }
  return rows.length === 1 ? rows[0] : undefined;
}

/** Checks canonical active user status inside a read-only storage transaction. */
export function isCanonicalUserActiveInTx(tx: StorageReadTx, userId: string): boolean {
  if (!isEntityId('usr', userId)) return false;
  const row = tx.get<{ readonly status: 'active' | 'disabled' }>(
    'SELECT status FROM users WHERE id = ?',
    userId
  );
  return row?.status === 'active';
}

/** Records the active user's personal Workspace id inside the owning Core write transaction. */
export function setUserPersonalWorkspaceIdInTx(
  tx: StorageWriteTx,
  userId: string,
  workspaceId: string
): void {
  const changed = tx.run(
    "UPDATE users SET personal_workspace_id = ? WHERE id = ? AND status = 'active'",
    workspaceId,
    userId
  );
  if (changed.changes !== 1) {
    throw new Error('Personal Workspace requires an active canonical user.');
  }
}

/**
 * Checks the single canonical user-status authority.
 *
 * @param coreDb Open Core database handles.
 * @param userId Canonical user id.
 * @returns True only when the canonical user exists and is active.
 */
export function isCanonicalUserActive(coreDb: CoreDb, userId: string): boolean {
  if (!isEntityId('usr', userId)) return false;
  const row = coreDb.sqlite.prepare('SELECT status FROM users WHERE id = ?').get(userId) as
    | { status: 'active' | 'disabled' }
    | undefined;

  return row?.status === 'active';
}
