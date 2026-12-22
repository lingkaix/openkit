import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import type {
  WorkspaceInvitationRowData,
  WorkspaceMemberRowData,
} from '../auth/workspace-membership-context.js';
import {
  readWorkspaceInvitationRowsFromSqlite,
  readWorkspaceMembershipRowsFromSqlite,
} from '../auth/workspace-membership-native.js';
import { type CoreDb, readWorkspaceLifecycle } from '../storage/db.js';
import { workspaceGenerationPath } from '../storage/fs-layout.js';
import {
  acceptWorkspaceInvitation,
  createWorkspaceInvitation,
  listRegisteredWorkspaceIds,
  removeWorkspaceMember,
} from '../workspace-sharing.js';
import { workspaceMembershipDecisionFixture } from './resource-policy.js';
import { withTestWorkspaceMembershipWriteTransaction as withWorkspaceMembershipWriteTransaction } from './workspace-membership-tx.js';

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
  if (result.kind !== 'created' || !result.invitation.inviteeUserId)
    throw new Error('Expected the original P04 invitation.');
  return {
    ...result.invitation,
    inviteeUserId: result.invitation.inviteeUserId as `usr_${string}`,
  };
}

/** Attempts precisely this invitation through P04, without creating a synthetic member row. */
export function acceptPlacementTestInvite(
  coreDb: CoreDb,
  invite: ReturnType<typeof createPlacementTestInvite>,
  expectedRevision = invite.revision,
  now?: Date
) {
  if (!invite.inviteeUserId) throw new Error('Expected a targeted P04 invitation.');
  const inviteeUserId = invite.inviteeUserId;
  return coreDb.sqlite
    .transaction(() =>
      acceptWorkspaceInvitation({
        coreDb,
        workspaceId: invite.workspaceId,
        invitationId: invite.invitationId,
        inviteeUserId,
        expectedRevision,
        ...(now ? { now } : {}),
      })
    )
    .immediate();
}

function publishedGeneration(coreDb: CoreDb, workspaceId: string): number | null {
  const selected = readWorkspaceLifecycle(coreDb.sqlite, workspaceId);
  return selected?.generation ?? null;
}

function withOwnerGeneration<T>(
  coreDb: CoreDb,
  workspaceId: string,
  read: (sqlite: Database.Database) => T,
  empty: T
): T {
  const generation = publishedGeneration(coreDb, workspaceId);
  if (generation === null) return empty;
  const path = workspaceGenerationPath(
    join(coreDb.dataRoot, 'workspaces', workspaceId),
    workspaceId,
    generation
  );
  if (!existsSync(path)) return empty;
  const sqlite = new Database(path, { readonly: true, fileMustExist: true });
  try {
    return read(sqlite);
  } finally {
    sqlite.close();
  }
}

/** Reads one Workspace generation's membership rows through the P04 owner. */
export function readOwnerMembershipRows(
  coreDb: CoreDb,
  workspaceId: string
): WorkspaceMemberRowData[] {
  return withOwnerGeneration(
    coreDb,
    workspaceId,
    (sqlite) => readWorkspaceMembershipRowsFromSqlite(sqlite, workspaceId),
    []
  );
}

/** Reads one Workspace generation's invitation rows through the P04 owner. */
export function readOwnerInvitationRows(
  coreDb: CoreDb,
  workspaceId: string
): WorkspaceInvitationRowData[] {
  return withOwnerGeneration(
    coreDb,
    workspaceId,
    (sqlite) => readWorkspaceInvitationRowsFromSqlite(sqlite, workspaceId),
    []
  );
}

/** Reads one member row through the P04 owner. */
export function readOwnerMembershipRow(
  coreDb: CoreDb,
  workspaceId: string,
  userId: string
): WorkspaceMemberRowData | undefined {
  return readOwnerMembershipRows(coreDb, workspaceId).find((row) => row.user_id === userId);
}

function compareRows(
  left: { workspace_id: string; user_id?: string | null; invitation_id?: string | null },
  right: { workspace_id: string; user_id?: string | null; invitation_id?: string | null }
): number {
  if (left.workspace_id !== right.workspace_id) {
    return left.workspace_id < right.workspace_id ? -1 : 1;
  }
  const leftId = left.user_id ?? left.invitation_id ?? '';
  const rightId = right.user_id ?? right.invitation_id ?? '';
  return leftId < rightId ? -1 : leftId > rightId ? 1 : 0;
}

/** Reads every published Workspace's membership rows through the P04 owner. */
export function readAllOwnerMembershipRows(coreDb: CoreDb): WorkspaceMemberRowData[] {
  return listRegisteredWorkspaceIds(coreDb)
    .flatMap((workspaceId) => readOwnerMembershipRows(coreDb, workspaceId))
    .sort(compareRows);
}

/** Reads every published Workspace's invitation rows through the P04 owner. */
export function readAllOwnerInvitationRows(coreDb: CoreDb): WorkspaceInvitationRowData[] {
  return listRegisteredWorkspaceIds(coreDb)
    .flatMap((workspaceId) => readOwnerInvitationRows(coreDb, workspaceId))
    .sort(compareRows);
}

/**
 * Admits one existing canonical user through the P04 invitation owner.
 * An active row is left unchanged. The Workspace owner is admitted by W1.
 */
export function admitPlacementTestMember(
  coreDb: CoreDb,
  workspaceId: string,
  userId: string,
  now = new Date()
): void {
  const ownerId = readWorkspaceLifecycle(coreDb.sqlite, workspaceId)?.ownerId;
  if (!ownerId) throw new Error('Placement membership has no Workspace owner.');
  if (ownerId === userId) return;
  const current = readOwnerMembershipRow(coreDb, workspaceId, userId);
  if (current?.status === 'active') return;
  const email = coreDb.sqlite.prepare('SELECT email FROM users WHERE id = ?').pluck().get(userId);
  if (typeof email !== 'string' || email.length === 0) {
    throw new Error('Placement member has no canonical user.');
  }
  const invite = createPlacementTestInvite(coreDb, workspaceId, ownerId, email, now);
  if (invite.inviteeUserId !== userId) {
    throw new Error('Placement invitation bound a different user.');
  }
  const accepted = acceptPlacementTestInvite(coreDb, invite, invite.revision, now);
  if (accepted.kind !== 'accepted') {
    throw new Error(`Placement member was not admitted (${accepted.kind}).`);
  }
}

/** Tombstones one active non-owner member through the P04 removal owner. */
export function removePlacementTestMember(
  coreDb: CoreDb,
  workspaceId: string,
  userId: string,
  now = new Date()
): void {
  const row = readOwnerMembershipRow(coreDb, workspaceId, userId);
  if (!row || row.status === 'removed') return;
  const ownerId = readWorkspaceLifecycle(coreDb.sqlite, workspaceId)?.ownerId;
  if (!ownerId) throw new Error('Placement membership has no Workspace owner.');
  if (ownerId === userId) {
    throw new Error('Placement removal cannot tombstone the Workspace owner.');
  }
  const result = coreDb.sqlite
    .transaction(() =>
      removeWorkspaceMember({
        coreDb,
        workspaceId,
        authorization: workspaceMembershipDecisionFixture(coreDb, ownerId, workspaceId),
        actorUserId: ownerId,
        memberUserId: userId,
        expectedRevision: row.revision,
        now,
      })
    )
    .immediate();
  if (result.kind !== 'removed') {
    throw new Error(`Placement member was not removed (${result.kind}).`);
  }
}

/** Runs one statement on the selected Workspace generation, where the membership table lives. */
export function runPlacementMembershipSql<T>(
  coreDb: CoreDb,
  workspaceId: string,
  fn: (sqlite: Database.Database) => T
): T {
  const generation = publishedGeneration(coreDb, workspaceId);
  if (generation === null) throw new Error('Placement membership has no published generation.');
  return withWorkspaceMembershipWriteTransaction(coreDb.dataRoot, workspaceId, generation, fn);
}
