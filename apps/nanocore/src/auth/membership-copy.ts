import { WorkspaceInvitationSchema, WorkspaceMemberSchema } from '@openkit/protocol/retained';
import type { StorageWriteTx } from '../storage/control-store.js';
import type { WorkspaceRecords, WorkspaceRestore } from '../storage/workspace-copy.js';
import {
  projectWorkspaceInvitationRow,
  projectWorkspaceMemberRow,
  type WorkspaceInvitationRowData,
  type WorkspaceMemberRowData,
} from './workspace-membership-context.js';

/**
 * Keeps the people that the Workspace has now. A backup never brings back a person who was removed
 * or an invitation that was used or taken back since. When nobody can read who belongs to the
 * Workspace now, only its owner stays. (A-POL-26, A-POL-35)
 */
function keepCurrentPeople({ copy, replaced, ownerUserId, now }: WorkspaceRestore): void {
  const { workspaceId, tx } = copy;
  const live = replaced?.isReadable(people.name) ? replaced.tx : null;
  const invitations =
    live?.all<WorkspaceInvitationRowData>(
      'SELECT * FROM workspace_invitations WHERE workspace_id = ?',
      workspaceId
    ) ?? [];
  const current = JSON.stringify(invitations.map((row) => row.invitation_id));
  tx.run(
    `UPDATE workspace_invitations
     SET status = 'revoked', revoked_at = ?, revision = revision + 1, updated_at = ?
     WHERE status = 'pending' AND invitation_id NOT IN (SELECT value FROM json_each(?))`,
    now,
    now,
    current
  );
  for (const row of invitations) upsert(tx, 'workspace_invitations', ['invitation_id'], row);

  const members = live?.all<WorkspaceMemberRowData>(
    'SELECT * FROM workspace_members WHERE workspace_id = ?',
    workspaceId
  );
  tx.run(
    `UPDATE workspace_members
     SET status = 'removed', removed_at = ?, revision = revision + 1, updated_at = ?
     WHERE status = 'active' AND user_id NOT IN (SELECT value FROM json_each(?))`,
    now,
    now,
    JSON.stringify(members?.map((row) => row.user_id) ?? [ownerUserId])
  );
  for (const row of members ?? [])
    upsert(tx, 'workspace_members', ['workspace_id', 'user_id'], row);
  if (!members)
    tx.run(
      `INSERT INTO workspace_members (workspace_id, user_id, status, joined_at, revision,
         created_at, updated_at) VALUES (?, ?, 'active', ?, 1, ?, ?)
       ON CONFLICT(workspace_id, user_id) DO UPDATE SET status = 'active', removed_at = NULL,
         membership_id = excluded.membership_id, revision = revision + (status <> 'active'),
         updated_at = excluded.updated_at`,
      ...[workspaceId, ownerUserId, now, now, now]
    );
}

/** Writes a current row over the row of the backup. A revision never goes back. */
function upsert(
  tx: StorageWriteTx,
  table: 'workspace_invitations' | 'workspace_members',
  key: readonly string[],
  row: WorkspaceInvitationRowData | WorkspaceMemberRowData
): void {
  const columns = Object.keys(row);
  const changes = columns
    .filter((column) => !key.includes(column))
    .map((column) =>
      column === 'revision'
        ? `revision = MAX(excluded.revision, ${table}.revision)`
        : `${column} = excluded.${column}`
    );
  tx.run(
    `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})
     ON CONFLICT(${key.join(', ')}) DO UPDATE SET ${changes.join(', ')}`,
    ...Object.values(row)
  );
}

/** Who belonged to the Workspace, and who was invited. */
const people: WorkspaceRecords = {
  name: 'members and invitations',
  tables: ['workspace_members', 'workspace_invitations'],
  paths: [],
  restore: keepCurrentPeople,
  restoreWarning: (isReadable) =>
    isReadable(people.name) ? null : 'Its members cannot be read, so only its owner keeps access.',
  verify: (copy) => {
    // Which member owns the Workspace is decided outside a copy.
    for (const row of copy.rows<WorkspaceMemberRowData>('workspace_members'))
      WorkspaceMemberSchema.parse(projectWorkspaceMemberRow(row, ''));
    for (const row of copy.rows<WorkspaceInvitationRowData>('workspace_invitations'))
      WorkspaceInvitationSchema.parse(projectWorkspaceInvitationRow(row, new Date()));
  },
  exports: {
    leftOut: {
      workspace_members: 'Access belongs to the accounts of this deployment.',
      workspace_invitations: 'An invitation is for an account of this deployment.',
    },
  },
};

export const membershipCopy: readonly WorkspaceRecords[] = [people];
