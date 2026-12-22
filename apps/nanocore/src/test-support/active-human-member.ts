import { admitWorkspaceMemberInWorkspaceDb } from '../auth/workspace-membership-native.js';
import { type CoreDb, readWorkspaceLifecycle } from '../storage/db.js';
import { withTestWorkspaceMembershipWriteTransaction as withWorkspaceMembershipWriteTransaction } from './workspace-membership-tx.js';

/**
 * Records one active human and a non-owner Workspace membership in Workspace DB for a fixture.
 * Product admission still reads that membership row. This does not change Workspace ownership.
 */
export function recordActiveHumanWorkspaceMember(
  coreDb: CoreDb,
  input: {
    readonly userId: string;
    readonly email: string;
    readonly workspaceId: string;
    readonly joinedAt: string;
    readonly nowMs: number;
  }
): void {
  coreDb.sqlite
    .prepare(
      `INSERT INTO users (id, display_name, email, email_verified, created_at, updated_at, kind, status, disabled_at)
       VALUES (?, 'Other', ?, 0, ?, ?, 'human', 'active', NULL)`
    )
    .run(input.userId, input.email, input.nowMs, input.nowMs);
  const fact = readWorkspaceLifecycle(coreDb.sqlite, input.workspaceId);
  if (!fact || fact.generation === null) {
    throw new Error('Fixture Workspace has no active generation for member seeding.');
  }
  withWorkspaceMembershipWriteTransaction(
    coreDb.dataRoot,
    input.workspaceId,
    fact.generation,
    (wsSqlite) =>
      admitWorkspaceMemberInWorkspaceDb(wsSqlite, {
        workspaceId: input.workspaceId,
        userId: input.userId,
        ownerUserId: fact.ownerId,
        invitationId: null,
        nowIso: input.joinedAt,
        allowRejoin: true,
      })
  );
}
