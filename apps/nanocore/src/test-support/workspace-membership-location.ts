import { allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import type { CoreDb } from '../storage/db.js';
import { acceptWorkspaceInvitation, createWorkspaceInvitation } from '../workspace-sharing.js';
import { workspaceMembershipDecisionFixture } from './resource-policy.js';

/** Observe only this SQLite file, not a fallback membership projection or live writer. */
export function readMembershipLocationRows(
  path: string,
  table: 'workspace_members' | 'workspace_invitations' | 'idempotency_requests'
): Record<string, unknown>[] | undefined {
  const sqlite = new Database(path, { readonly: true, fileMustExist: true });
  try {
    if (!sqlite.prepare('SELECT 1 FROM sqlite_schema WHERE type=? AND name=?').get('table', table))
      return undefined;
    return sqlite.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all() as Record<
      string,
      unknown
    >[];
  } finally {
    sqlite.close();
  }
}

/** Creates a canonical user, but grants no Workspace access. */
export function createPlacementTestAccount(coreDb: CoreDb, userId = allocateEntityId('usr')) {
  const email = `${userId}@example.invalid`;
  const now = Date.now();
  coreDb.sqlite
    .prepare(
      `INSERT INTO users (id, kind, display_name, email, email_verified, created_at, updated_at, status)
     VALUES (?, 'human', 'Membership placement fixture', ?, 0, ?, ?, 'active')`
    )
    .run(userId, email, now, now);
  return { userId, email };
}

/** Seeds original P04 invitation evidence with an explicit owner clock for expiry tests. */
export function createPlacementTestInvite(
  coreDb: CoreDb,
  workspaceId: string,
  ownerId: string,
  inviteeEmail: string,
  now = new Date()
) {
  const result = coreDb.sqlite
    .transaction(() =>
      createWorkspaceInvitation({
        coreDb,
        workspaceId,
        inviterUserId: ownerId,
        inviteeEmail,
        now,
        authorization: workspaceMembershipDecisionFixture(coreDb, ownerId, workspaceId),
      })
    )
    .immediate();
  if (result.kind !== 'created') throw new Error('Expected the original P04 invitation.');
  return result.invitation;
}

/** Attempts precisely this invitation through P04, without creating a synthetic member row. */
export function acceptPlacementTestInvite(
  coreDb: CoreDb,
  invite: ReturnType<typeof createPlacementTestInvite>,
  expectedRevision = invite.revision
) {
  return coreDb.sqlite
    .transaction(() =>
      acceptWorkspaceInvitation({
        coreDb,
        workspaceId: invite.workspaceId,
        invitationId: invite.invitationId,
        inviteeUserId: invite.inviteeUserId,
        expectedRevision,
      })
    )
    .immediate();
}
