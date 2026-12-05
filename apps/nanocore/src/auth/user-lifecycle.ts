import type { CoreDb } from '../storage/db.js';
import { revokeUserAccessTokensInDb } from './access-token-store.js';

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

export { isCanonicalUserActive } from './identity.js';

/** Records the original active user's selected successor inside the Core composition transaction. */
export function setUserPersonalWorkspaceIdInDb(
  core: CoreDb,
  userId: string,
  workspaceId: string
): void {
  if (!core.sqlite.inTransaction)
    throw new Error('Personal Workspace identity requires a caller-owned Core transaction.');
  const changed = core.sqlite
    .prepare("UPDATE users SET personal_workspace_id=? WHERE id=? AND status='active'")
    .run(workspaceId, userId);
  if (changed.changes !== 1)
    throw new Error('Personal Workspace requires an active canonical user.');
}

/**
 * Disables one canonical user inside the caller-owned Core transaction.
 *
 * The mutation preserves the user and historical records while deleting live Better Auth
 * sessions and revoking every active or rotation-grace OpenKit token.
 *
 * @param coreDb Open Core database participating in the outer transaction.
 * @param userId Canonical user id to disable.
 * @param now Disable and revocation timestamp.
 * @returns Current disabled projection and whether this call changed it, or null when missing.
 * @throws Error when called outside a caller-owned Core transaction or storage is inconsistent.
 */
export function disableCanonicalUser(
  coreDb: CoreDb,
  userId: string,
  now = new Date()
): DisableCanonicalUserResult | null {
  if (!coreDb.sqlite.inTransaction) {
    throw new Error('Canonical user disable requires a caller-owned Core transaction.');
  }

  const disabledAt = now.toISOString();
  const changed =
    coreDb.sqlite
      .prepare(
        `UPDATE users
         SET status = 'disabled', disabled_at = ?, updated_at = ?
         WHERE id = ? AND status = 'active'`
      )
      .run(disabledAt, now.getTime(), userId).changes === 1;
  const row = coreDb.sqlite
    .prepare(
      `SELECT id AS userId, status, disabled_at AS disabledAt
       FROM users
       WHERE id = ?`
    )
    .get(userId) as
    | {
        userId: string;
        status: 'active' | 'disabled';
        disabledAt: string | null;
      }
    | undefined;

  if (!row) {
    return null;
  }
  if (row.status !== 'disabled' || !row.disabledAt) {
    throw new Error('Canonical user disable did not produce a disabled user projection.');
  }

  coreDb.sqlite.prepare('DELETE FROM session WHERE user_id = ?').run(userId);
  revokeUserAccessTokensInDb(coreDb, userId, disabledAt);

  return {
    changed,
    user: {
      disabledAt: row.disabledAt,
      status: 'disabled',
      userId: row.userId,
    },
  };
}
