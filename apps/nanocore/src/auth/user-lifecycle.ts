import type { StorageWriteTx } from '../storage/core-write-operation-table.js';
import { revokeUserAccessTokensInTx } from './identity-tx.js';

/** Disabled canonical-user projection returned by the lifecycle mutation. */
export interface DisabledCanonicalUser {
  /** Stable canonical user id. */
  userId: string;
  /** Terminal v1 user status. */
  status: 'disabled';
  /** First successful disable timestamp. */
  disabledAt: string;
}

/** Result of one idempotent canonical-user disable mutation. */
export interface DisableCanonicalUserResult {
  /** Whether this call performed the active-to-disabled transition. */
  changed: boolean;
  /** Current disabled user projection. */
  user: DisabledCanonicalUser;
}

/** Disables one canonical user inside an off-Main Core write transaction. */
export function disableCanonicalUserInTx(
  tx: StorageWriteTx,
  userId: string,
  now = new Date()
): DisableCanonicalUserResult | null {
  const disabledAt = now.toISOString();
  const changed =
    tx.run(
      `UPDATE users
       SET status = 'disabled', disabled_at = ?, updated_at = ?
       WHERE id = ? AND status = 'active'`,
      disabledAt,
      now.getTime(),
      userId
    ).changes === 1;
  const row = tx.get<{
    userId: string;
    status: 'active' | 'disabled';
    disabledAt: string | null;
  }>(
    `SELECT id AS userId, status, disabled_at AS disabledAt
     FROM users
     WHERE id = ?`,
    userId
  );

  if (!row) return null;
  if (row.status !== 'disabled' || !row.disabledAt) {
    throw new Error('Canonical user disable did not produce a disabled user projection.');
  }

  tx.run('DELETE FROM session WHERE user_id = ?', userId);
  revokeUserAccessTokensInTx(tx, userId, disabledAt);

  return {
    changed,
    user: {
      disabledAt: row.disabledAt,
      status: 'disabled',
      userId: row.userId,
    },
  };
}
