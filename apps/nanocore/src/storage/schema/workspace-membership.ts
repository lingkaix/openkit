import { sql } from 'drizzle-orm';
import {
  check,
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  uniqueIndex,
} from 'drizzle-orm/sqlite-core';
import { users } from './better-auth/index.js';

/**
 * Minimal workspace lifecycle states.
 */
export type WorkspaceRegistryStatus = 'active' | 'deleting' | 'deleted' | 'retired';

/**
 * Minimal workspace membership lifecycle states.
 */
export type WorkspaceMemberStatus = 'active' | 'removed';

/** Durable invitation lifecycle states. */
export type WorkspaceInvitationStatus = 'pending' | 'accepted' | 'declined' | 'revoked';

/**
 * Registers each workspace and its canonical owner user.
 */
export const workspaceRegistry = sqliteTable(
  'workspace_registry',
  {
    /** Stable workspace id. */
    workspaceId: text('workspace_id').primaryKey(),
    /** Canonical user id that owns the workspace. */
    ownerUserId: text('owner_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    /** Workspace registry status. */
    status: text('status', { enum: ['active', 'deleting', 'deleted', 'retired'] })
      .$type<WorkspaceRegistryStatus>()
      .notNull(),
    /** Core Instance Manager's Workspace lifecycle state. */
    lifecycleState: text('lifecycle_state', {
      enum: ['active', 'archiving', 'archived', 'restoring', 'deleted'],
    })
      .default('active')
      .notNull(),
    /** Selected Workspace database generation. */
    activeDbGeneration: integer('active_db_generation').default(1),
    /** Archive command intent to delete after verified drain. */
    deleteAfter: integer('delete_after', { mode: 'boolean' }).default(false).notNull(),
    /** Positive monotonic compare-and-set revision. */
    revision: integer('revision').default(1).notNull(),
    /** ISO timestamp for workspace registration. */
    createdAt: text('created_at').notNull(),
    /** ISO timestamp for the latest registry update. */
    updatedAt: text('updated_at').notNull(),
  },
  (table) => [
    index('workspace_registry_owner_user_id_idx').on(table.ownerUserId),
    check(
      'workspace_registry_status_check',
      sql`${table.status} IN ('active', 'deleting', 'deleted', 'retired')`
    ),
    check(
      'workspace_lifecycle_state_check',
      sql`${table.lifecycleState} IN ('active', 'archiving', 'archived', 'restoring', 'deleted')`
    ),
    check(
      'workspace_db_generation_check',
      sql`${table.activeDbGeneration} > 0 OR ${table.lifecycleState} IN ('restoring', 'deleted')`
    ),
    check('workspace_delete_after_check', sql`${table.deleteAfter} IN (0, 1)`),
    check(
      'workspace_registry_revision_check',
      sql`typeof(${table.revision}) = 'integer' AND ${table.revision} > 0`
    ),
  ]
);

/** Records authenticated invitations to existing users inside the selected Workspace DB. */
export const workspaceInvitations = sqliteTable(
  'workspace_invitations',
  {
    /** Stable invitation id. */
    invitationId: text('invitation_id').primaryKey(),
    /** Workspace receiving the invited member. */
    workspaceId: text('workspace_id').notNull(),
    /** Existing canonical user invited to the Workspace, or null for an unredeemed link invitation. */
    inviteeUserId: text('invitee_user_id'),
    /** Existing canonical user who created the invitation. */
    inviterUserId: text('inviter_user_id').notNull(),
    /** SHA-256 hex digest of the one-time invitation code when created as a link; raw code is never stored. */
    codeDigest: text('code_digest'),
    /** Durable invitation lifecycle state. */
    status: text('status', { enum: ['pending', 'accepted', 'declined', 'revoked'] })
      .$type<WorkspaceInvitationStatus>()
      .notNull(),
    /** ISO deadline used to project effective expiry. */
    expiresAt: text('expires_at').notNull(),
    /** ISO acceptance timestamp. */
    acceptedAt: text('accepted_at'),
    /** ISO decline timestamp. */
    declinedAt: text('declined_at'),
    /** ISO revocation timestamp. */
    revokedAt: text('revoked_at'),
    /** Positive monotonic compare-and-set revision. */
    revision: integer('revision').default(1).notNull(),
    /** ISO timestamp for invitation creation. */
    createdAt: text('created_at').notNull(),
    /** ISO timestamp for the latest invitation update. */
    updatedAt: text('updated_at').notNull(),
  },
  (table) => [
    index('workspace_invitations_workspace_idx').on(
      table.workspaceId,
      table.status,
      table.createdAt
    ),
    index('workspace_invitations_invitee_idx').on(
      table.inviteeUserId,
      table.status,
      table.expiresAt
    ),
    uniqueIndex('workspace_invitations_pending_idx')
      .on(table.workspaceId, table.inviteeUserId)
      .where(sql`${table.status} = 'pending' AND ${table.inviteeUserId} IS NOT NULL`),
    uniqueIndex('workspace_invitations_code_digest_idx')
      .on(table.codeDigest)
      .where(sql`${table.codeDigest} IS NOT NULL`),
    check(
      'workspace_invitations_status_check',
      sql`${table.status} IN ('pending', 'accepted', 'declined', 'revoked')`
    ),
    check(
      'workspace_invitations_revision_check',
      sql`typeof(${table.revision}) = 'integer' AND ${table.revision} > 0`
    ),
    check(
      'workspace_invitations_target_check',
      sql`${table.inviteeUserId} IS NOT NULL OR (${table.codeDigest} IS NOT NULL AND ${table.status} IN ('pending', 'revoked'))`
    ),
    check(
      'workspace_invitations_terminal_check',
      sql`(
        ${table.status} = 'pending'
        AND ${table.acceptedAt} IS NULL
        AND ${table.declinedAt} IS NULL
        AND ${table.revokedAt} IS NULL
      ) OR (
        ${table.status} = 'accepted'
        AND ${table.acceptedAt} IS NOT NULL
        AND ${table.declinedAt} IS NULL
        AND ${table.revokedAt} IS NULL
      ) OR (
        ${table.status} = 'declined'
        AND ${table.acceptedAt} IS NULL
        AND ${table.declinedAt} IS NOT NULL
        AND ${table.revokedAt} IS NULL
      ) OR (
        ${table.status} = 'revoked'
        AND ${table.acceptedAt} IS NULL
        AND ${table.declinedAt} IS NULL
        AND ${table.revokedAt} IS NOT NULL
      )`
    ),
  ]
);

/**
 * Records the canonical users attached to each workspace inside the selected Workspace DB.
 */
export const workspaceMembers = sqliteTable(
  'workspace_members',
  {
    /** A new identity on each admission, including a return after removal. */
    membershipId: text('membership_id').notNull().default(sql`(lower(hex(randomblob(16))))`),
    /** Workspace id for the membership edge. */
    workspaceId: text('workspace_id').notNull(),
    /** Canonical user id attached to the workspace. */
    userId: text('user_id').notNull(),
    /** Workspace membership status. */
    status: text('status', { enum: ['active', 'removed'] })
      .$type<WorkspaceMemberStatus>()
      .notNull(),
    /** Invitation that most recently admitted this member. */
    invitationId: text('invitation_id').references(() => workspaceInvitations.invitationId, {
      onDelete: 'no action',
    }),
    /** ISO timestamp for the first successful membership admission. */
    joinedAt: text('joined_at').notNull(),
    /** ISO timestamp for membership removal. */
    removedAt: text('removed_at'),
    /** Positive monotonic compare-and-set revision. */
    revision: integer('revision').default(1).notNull(),
    /** ISO timestamp for membership creation. */
    createdAt: text('created_at').notNull(),
    /** ISO timestamp for the latest membership update. */
    updatedAt: text('updated_at').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.userId] }),
    index('workspace_members_user_id_idx').on(table.userId, table.status, table.workspaceId),
    check('workspace_members_status_check', sql`${table.status} IN ('active', 'removed')`),
    check(
      'workspace_members_revision_check',
      sql`typeof(${table.revision}) = 'integer' AND ${table.revision} > 0`
    ),
    check(
      'workspace_members_lifecycle_check',
      sql`(${table.status} = 'active' AND ${table.removedAt} IS NULL) OR (${table.status} = 'removed' AND ${table.removedAt} IS NOT NULL)`
    ),
  ]
);
