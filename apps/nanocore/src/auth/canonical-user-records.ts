import { isEntityId, verifyObjectFactGate } from '@openkit/protocol';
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

/** Removes non-owner membership while preserving the original owner as retained authority. */
export const removeWorkspaceDeletionMembersSql = `UPDATE workspace_members
       SET status = 'removed', removed_at = ?, revision = revision + 1, updated_at = ?
       WHERE workspace_id = ? AND user_id <> ? AND status = 'active'`;

function requireMembershipTransaction(core: CoreDb): void {
  if (!core.sqlite.inTransaction) {
    throw new Error('Workspace membership mutation requires a caller-owned Core transaction.');
  }
}

/** Identity owner writer: activates membership from an accepted invitation. */
export function acceptWorkspaceMemberInDb(
  coreDb: CoreDb,
  workspaceId: string,
  userId: string,
  invitationId: string,
  nowIso: string
): void {
  requireMembershipTransaction(coreDb);
  verifyObjectFactGate({
    ownerModule: 'Identity',
    object: 'Membership',
    originalKey: `${workspaceId}:${userId}`,
    versionEvidence: { kind: 'initial', existingRowPresent: false },
    liveAuthority: true,
  });
  coreDb.sqlite
    .prepare(
      `INSERT INTO workspace_members (
        workspace_id, user_id, status, invitation_id,
        joined_at, removed_at, revision, created_at, updated_at
      ) VALUES (?, ?, 'active', ?, ?, NULL, 1, ?, ?)
      ON CONFLICT(workspace_id, user_id) DO UPDATE SET
        status = 'active',
        invitation_id = excluded.invitation_id,
        removed_at = NULL,
        revision = workspace_members.revision + 1,
        updated_at = excluded.updated_at
      WHERE workspace_members.status = 'removed'`
    )
    .run(workspaceId, userId, invitationId, nowIso, nowIso, nowIso);
}

/** Identity owner writer: grants or restores administrator membership during ownership recovery. */
export function recoverWorkspaceMemberInDb(
  coreDb: CoreDb,
  workspaceId: string,
  userId: string,
  nowIso: string
): void {
  requireMembershipTransaction(coreDb);
  verifyObjectFactGate({
    ownerModule: 'Identity',
    object: 'Membership',
    originalKey: `${workspaceId}:${userId}`,
    versionEvidence: { kind: 'initial', existingRowPresent: false },
    liveAuthority: true,
  });
  coreDb.sqlite
    .prepare(
      `INSERT INTO workspace_members (
        workspace_id, user_id, status, invitation_id,
        joined_at, removed_at, revision, created_at, updated_at
      ) VALUES (?, ?, 'active', NULL, ?, NULL, 1, ?, ?)
      ON CONFLICT(workspace_id, user_id) DO UPDATE SET
        status = 'active',
        invitation_id = CASE
          WHEN workspace_members.status = 'removed' THEN NULL
          ELSE workspace_members.invitation_id
        END,
        removed_at = NULL,
        revision = workspace_members.revision + 1,
        updated_at = excluded.updated_at
      WHERE workspace_members.status = 'removed'`
    )
    .run(workspaceId, userId, nowIso, nowIso, nowIso);
}

/** Identity owner writer: removes non-owner members on Workspace deletion completion. */
export function removeWorkspaceDeletionMembersInDb(
  coreDb: CoreDb,
  workspaceId: string,
  ownerUserId: string,
  nowIso: string
): void {
  requireMembershipTransaction(coreDb);
  verifyObjectFactGate({
    ownerModule: 'Identity',
    object: 'Membership',
    originalKey: `${workspaceId}:deletion`,
    versionEvidence: { kind: 'revision', expected: 1, actual: 1 },
    liveAuthority: true,
  });
  coreDb.sqlite
    .prepare(removeWorkspaceDeletionMembersSql)
    .run(nowIso, nowIso, workspaceId, ownerUserId);
}

/** Identity owner writer: seeds initial membership on the original Core transaction. */
export function insertInitialWorkspaceMember(
  core: CoreDb,
  workspaceId: string,
  userId: string,
  now: string,
  source: 'owner' | 'move'
): void {
  requireMembershipTransaction(core);
  verifyObjectFactGate({
    ownerModule: 'Identity',
    object: 'Membership',
    originalKey: `${workspaceId}:${userId}`,
    versionEvidence: { kind: 'initial', existingRowPresent: false },
    liveAuthority: true,
  });
  const existing = source === 'owner' ? 'ON CONFLICT(workspace_id,user_id) DO NOTHING' : '';
  core.sqlite
    .prepare(
      `INSERT INTO workspace_members (
        workspace_id,user_id,status,invitation_id,joined_at,removed_at,revision,created_at,updated_at
      ) VALUES (?,?,'active',NULL,?,NULL,1,?,?)
      ${existing}`
    )
    .run(workspaceId, userId, now, now, now);
}

/** Identity owner writer: tombstones one active membership row by exact revision. */
export function tombstoneWorkspaceMemberInDb(
  coreDb: CoreDb,
  workspaceId: string,
  memberUserId: string,
  expectedRevision: number,
  nowIso: string
): number {
  requireMembershipTransaction(coreDb);
  verifyObjectFactGate({
    ownerModule: 'Identity',
    object: 'Membership',
    originalKey: `${workspaceId}:${memberUserId}`,
    versionEvidence: { kind: 'revision', expected: expectedRevision, actual: expectedRevision },
    liveAuthority: true,
  });
  const changed = coreDb.sqlite
    .prepare(
      `UPDATE workspace_members
       SET status = 'removed', removed_at = ?, revision = revision + 1, updated_at = ?
       WHERE workspace_id = ? AND user_id = ? AND status = 'active' AND revision = ?`
    )
    .run(nowIso, nowIso, workspaceId, memberUserId, expectedRevision);
  return changed.changes;
}
