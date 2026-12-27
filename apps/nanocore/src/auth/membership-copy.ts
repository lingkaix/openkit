import { WorkspaceInvitationSchema, WorkspaceMemberSchema } from '@openkit/protocol/retained';
import type { StorageReadTx, StorageWriteTx } from '../storage/control-store.js';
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
         membership_id = excluded.membership_id, revision = revision + 1,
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

/** Read-only snapshot of one Workspace's memberships and invitations for whole-deployment restore. */
export interface RestoreWorkspaceMembershipSnapshot {
  readonly members: readonly WorkspaceMemberRowData[];
  readonly invitations: readonly WorkspaceInvitationRowData[];
}

/** Result counts from reconciling one Workspace's memberships and invitations on restore. */
export interface ReconcileWorkspaceMembershipOnRestoreResult {
  readonly removedWorkspaceMembers: number;
  readonly revokedWorkspaceInvitations: number;
}

/** Reads memberships and invitations of one Workspace from a read-only Workspace DB. */
export function readWorkspaceMembershipForRestoreInTx(
  tx: StorageReadTx,
  workspaceId: string
): RestoreWorkspaceMembershipSnapshot {
  const members = tx.all<WorkspaceMemberRowData>(
    'SELECT * FROM workspace_members WHERE workspace_id = ? ORDER BY user_id',
    workspaceId
  );
  const invitations = tx.all<WorkspaceInvitationRowData>(
    'SELECT * FROM workspace_invitations WHERE workspace_id = ? ORDER BY invitation_id',
    workspaceId
  );
  return { members, invitations };
}

type MembershipRowWithIdentity = WorkspaceMemberRowData & {
  readonly membership_id?: string;
};

function ensureActiveOwnerMemberInTx(
  tx: StorageWriteTx,
  workspaceId: string,
  ownerUserId: string,
  nowIso: string,
  minRevision = 1,
  presentMembershipId?: string
): void {
  const existing = tx.get<MembershipRowWithIdentity>(
    'SELECT * FROM workspace_members WHERE workspace_id = ? AND user_id = ?',
    workspaceId,
    ownerUserId
  );
  if (!existing) {
    if (presentMembershipId) {
      tx.run(
        `INSERT INTO workspace_members (
           membership_id, workspace_id, user_id, status, invitation_id, joined_at, removed_at,
           revision, created_at, updated_at
         ) VALUES (?, ?, ?, 'active', NULL, ?, NULL, ?, ?, ?)`,
        presentMembershipId,
        workspaceId,
        ownerUserId,
        nowIso,
        Math.max(1, minRevision),
        nowIso,
        nowIso
      );
    } else {
      tx.run(
        `INSERT INTO workspace_members (
           workspace_id, user_id, status, invitation_id, joined_at, removed_at, revision,
           created_at, updated_at
         ) VALUES (?, ?, 'active', NULL, ?, NULL, ?, ?, ?)`,
        workspaceId,
        ownerUserId,
        nowIso,
        Math.max(1, minRevision),
        nowIso,
        nowIso
      );
    }
    return;
  }
  if (existing.status !== 'active') {
    tx.run(
      `UPDATE workspace_members
       SET status = 'active', removed_at = NULL,
           membership_id = COALESCE(?, lower(hex(randomblob(16)))),
           revision = ?, updated_at = ?
       WHERE workspace_id = ? AND user_id = ?`,
      presentMembershipId ?? null,
      Math.max(existing.revision + 1, minRevision),
      nowIso,
      workspaceId,
      ownerUserId
    );
    return;
  }
  if (presentMembershipId && existing.membership_id !== presentMembershipId) {
    tx.run(
      `UPDATE workspace_members
       SET membership_id = ?, revision = ?, updated_at = ?
       WHERE workspace_id = ? AND user_id = ?`,
      presentMembershipId,
      Math.max(existing.revision, minRevision) + 1,
      nowIso,
      workspaceId,
      ownerUserId
    );
  }
}

/**
 * Reconciles one staged Workspace's memberships and invitations during whole-deployment restore.
 */
export function reconcileWorkspaceMembershipOnRestoreInTx(
  stagedTx: StorageWriteTx,
  input:
    | {
        readonly mode: 'compare';
        readonly workspaceId: string;
        readonly replaced: RestoreWorkspaceMembershipSnapshot;
        readonly presentOwnerUserId: string;
        readonly activeUserIds: ReadonlySet<string>;
        readonly now: Date;
      }
    | {
        readonly mode: 'deleted';
        readonly workspaceId: string;
        readonly presentOwnerUserId: string;
        readonly activeUserIds: ReadonlySet<string>;
        readonly now: Date;
      }
    | {
        readonly mode: 'unreadable-backup-accepted';
        readonly workspaceId: string;
        readonly presentOwnerUserId: string | null;
        readonly activeUserIds: ReadonlySet<string> | null;
        readonly now: Date;
      }
): ReconcileWorkspaceMembershipOnRestoreResult {
  const nowIso = input.now.toISOString();
  let removedWorkspaceMembers = 0;
  let revokedWorkspaceInvitations = 0;

  if (input.mode === 'unreadable-backup-accepted') {
    if (input.presentOwnerUserId && input.activeUserIds?.has(input.presentOwnerUserId)) {
      ensureActiveOwnerMemberInTx(stagedTx, input.workspaceId, input.presentOwnerUserId, nowIso);
    }
    return { removedWorkspaceMembers, revokedWorkspaceInvitations };
  }

  const stagedInvitations = stagedTx.all<WorkspaceInvitationRowData>(
    'SELECT * FROM workspace_invitations WHERE workspace_id = ? AND status = ?',
    input.workspaceId,
    'pending'
  );
  const stagedMembers = stagedTx.all<WorkspaceMemberRowData>(
    'SELECT * FROM workspace_members WHERE workspace_id = ? AND status = ?',
    input.workspaceId,
    'active'
  );

  if (input.mode === 'deleted') {
    for (const inv of stagedInvitations) {
      stagedTx.run(
        `UPDATE workspace_invitations
         SET status = 'revoked', revoked_at = ?, revision = revision + 1, updated_at = ?
         WHERE invitation_id = ? AND status = 'pending'`,
        nowIso,
        nowIso,
        inv.invitation_id
      );
      revokedWorkspaceInvitations += 1;
    }
    const ownerActive = input.activeUserIds.has(input.presentOwnerUserId);
    for (const member of stagedMembers) {
      if (ownerActive && member.user_id === input.presentOwnerUserId) continue;
      stagedTx.run(
        `UPDATE workspace_members
         SET status = 'removed', removed_at = ?, revision = revision + 1, updated_at = ?
         WHERE workspace_id = ? AND user_id = ? AND status = 'active'`,
        nowIso,
        nowIso,
        input.workspaceId,
        member.user_id
      );
      removedWorkspaceMembers += 1;
    }
    if (ownerActive) {
      ensureActiveOwnerMemberInTx(stagedTx, input.workspaceId, input.presentOwnerUserId, nowIso);
    }
    return { removedWorkspaceMembers, revokedWorkspaceInvitations };
  }

  const replacedInvitationsById = new Map(
    input.replaced.invitations.map((row) => [row.invitation_id, row])
  );
  for (const inv of stagedInvitations) {
    const present = replacedInvitationsById.get(inv.invitation_id);
    const pendingOnBoth =
      present !== undefined &&
      present.status === 'pending' &&
      present.workspace_id === inv.workspace_id &&
      present.invitee_user_id === inv.invitee_user_id &&
      present.code_digest === inv.code_digest &&
      input.activeUserIds.has(inv.inviter_user_id) &&
      (inv.invitee_user_id === null || input.activeUserIds.has(inv.invitee_user_id));
    if (!pendingOnBoth) {
      stagedTx.run(
        `UPDATE workspace_invitations
         SET status = 'revoked', revoked_at = ?, revision = ?, updated_at = ?
         WHERE invitation_id = ? AND status = 'pending'`,
        present?.revoked_at ?? nowIso,
        Math.max(inv.revision, present?.revision ?? 0) + 1,
        nowIso,
        inv.invitation_id
      );
      revokedWorkspaceInvitations += 1;
    }
  }

  const replacedMembersByUser = new Map<string, MembershipRowWithIdentity>(
    input.replaced.members.map((row) => [row.user_id, row as MembershipRowWithIdentity])
  );
  for (const member of stagedMembers as readonly MembershipRowWithIdentity[]) {
    const present = replacedMembersByUser.get(member.user_id);
    const activeOnBoth =
      present?.status === 'active' &&
      (member.user_id === input.presentOwnerUserId || input.activeUserIds.has(member.user_id));
    if (!activeOnBoth) {
      stagedTx.run(
        `UPDATE workspace_members
         SET status = 'removed', removed_at = ?, revision = ?, updated_at = ?
         WHERE workspace_id = ? AND user_id = ? AND status = 'active'`,
        present?.removed_at ?? nowIso,
        Math.max(member.revision, present?.revision ?? 0) + 1,
        nowIso,
        input.workspaceId,
        member.user_id
      );
      removedWorkspaceMembers += 1;
    } else if (present.membership_id && member.membership_id !== present.membership_id) {
      stagedTx.run(
        `UPDATE workspace_members
         SET membership_id = ?, revision = ?, updated_at = ?
         WHERE workspace_id = ? AND user_id = ? AND status = 'active'`,
        present.membership_id,
        Math.max(member.revision, present.revision) + 1,
        nowIso,
        input.workspaceId,
        member.user_id
      );
    }
  }

  const presentOwnerMember = replacedMembersByUser.get(input.presentOwnerUserId);
  if (presentOwnerMember?.status === 'active') {
    ensureActiveOwnerMemberInTx(
      stagedTx,
      input.workspaceId,
      input.presentOwnerUserId,
      nowIso,
      presentOwnerMember.revision,
      presentOwnerMember.membership_id
    );
  }

  return { removedWorkspaceMembers, revokedWorkspaceInvitations };
}
