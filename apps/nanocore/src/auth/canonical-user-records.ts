import { isEntityId } from '@openkit/protocol';
import type { CoreDb } from '../storage/db.js';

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
