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
import { permissionDecisions } from './permission-decisions.js';

/** Closed work-container anchor kinds with native owner/close checks (S3 §4.3). */
export type WorkPolicyAnchorKind = 'goal' | 'task' | 'thread' | 'light_app_action' | 'turn';

/** Closed effect vocabulary for work-scoped Policy statements (S3 §4.3). */
export type WorkPolicyEffect = 'allow' | 'prohibit' | 'require_approval';

/**
 * Closed granting authority occurrence discriminator for Workspace `work_policy_statements`
 * (SUP-ADMIN-GRANT-OCCURRENCE-1228 / 9004, 9005).
 */
export type WorkPolicyAuthorityKind =
  | 'workspace-membership'
  | 'administrator-access-token'
  | 'administrator-auth-session'
  | 'local-deployment-administrator';

/** Closed closing causes retained on `work_policy_grant_closures` (S3 §4.3). */
export type WorkPolicyClosureCause =
  | 'container_closed'
  | 'cancelled'
  | 'withdrawn'
  | 'uses_exhausted'
  | 'authority_lost'
  | 'expired'
  | 'quarantine_released';

/**
 * Immutable work-scoped Policy statement body keyed by its founding lifecycle Audit ID (S3 §4.3).
 *
 * Lives in W for Workspace work and in U only for admitted personal work (never mirrored).
 */
export const workPolicyStatements = sqliteTable(
  'work_policy_statements',
  {
    grantId: text('grant_id').primaryKey().notNull(),
    schemaVersion: integer('schema_version').notNull().default(1),
    statementId: text('statement_id').notNull(),
    statementDigest: text('statement_digest').notNull(),
    anchorKind: text('anchor_kind').$type<WorkPolicyAnchorKind>().notNull(),
    anchorId: text('anchor_id').notNull(),
    parentGrantId: text('parent_grant_id'),
    authorKind: text('author_kind').notNull(),
    authorId: text('author_id').notNull(),
    responsibleUserId: text('responsible_user_id').notNull(),
    effect: text('effect').$type<WorkPolicyEffect>().notNull(),
    notAfterMs: integer('not_after_ms'),
    maxUses: integer('max_uses'),
    foundingDecisionId: text('founding_decision_id'),
    authorityKind: text('authority_kind')
      .$type<WorkPolicyAuthorityKind>()
      .notNull()
      .default('workspace-membership'),
    membershipId: text('membership_id'),
    authorityRevision: text('authority_revision'),
    credentialId: text('credential_id'),
    authSessionId: text('auth_session_id'),
    deploymentId: text('deployment_id'),
    createdAt: text('created_at').notNull(),
    extensionsJson: text('extensions_json'),
  },
  (table) => [
    index('statements_by_anchor').on(table.anchorKind, table.anchorId, table.grantId),
    index('statements_by_parent')
      .on(table.parentGrantId, table.grantId)
      .where(sql`parent_grant_id IS NOT NULL`),
    check('work_policy_statements_schema_version_check', sql`schema_version = 1`),
    check(
      'work_policy_statements_anchor_kind_check',
      sql`anchor_kind IN ('goal', 'task', 'thread', 'light_app_action', 'turn')`
    ),
    check(
      'work_policy_statements_author_kind_check',
      sql`author_kind IN ('user', 'agent', 'automation', 'integration', 'system')`
    ),
    check(
      'work_policy_statements_effect_check',
      sql`effect IN ('allow', 'prohibit', 'require_approval')`
    ),
    check(
      'work_policy_statements_not_after_check',
      sql`not_after_ms IS NULL OR (typeof(not_after_ms) = 'integer' AND not_after_ms > 0)`
    ),
    check(
      'work_policy_statements_max_uses_check',
      sql`max_uses IS NULL OR (typeof(max_uses) = 'integer' AND max_uses > 0)`
    ),
    check(
      'work_policy_statements_authority_kind_check',
      sql`authority_kind IN ('workspace-membership', 'administrator-access-token', 'administrator-auth-session', 'local-deployment-administrator')`
    ),
    check(
      'work_policy_statements_authority_occurrence_check',
      sql`(authority_kind = 'workspace-membership' AND membership_id IS NOT NULL AND length(membership_id) > 0 AND authority_revision IS NOT NULL AND length(authority_revision) > 0 AND (credential_id IS NULL OR length(credential_id) > 0) AND auth_session_id IS NULL AND deployment_id IS NULL) OR (authority_kind = 'administrator-access-token' AND membership_id IS NULL AND authority_revision IS NULL AND credential_id IS NOT NULL AND credential_id GLOB 'tok_*' AND length(credential_id) > 4 AND auth_session_id IS NULL AND deployment_id IS NULL) OR (authority_kind = 'administrator-auth-session' AND membership_id IS NULL AND authority_revision IS NULL AND credential_id IS NOT NULL AND credential_id GLOB 'tok_*' AND length(credential_id) > 4 AND auth_session_id IS NOT NULL AND auth_session_id GLOB 'auth_*' AND length(auth_session_id) > 5 AND deployment_id IS NULL) OR (authority_kind = 'local-deployment-administrator' AND membership_id IS NULL AND authority_revision IS NULL AND credential_id IS NULL AND auth_session_id IS NULL AND deployment_id IS NOT NULL AND deployment_id GLOB 'dep_*' AND length(deployment_id) > 4)`
    ),
  ]
);

/** Ordered typed subjects of one `work_policy_statements` row (no statement JSON). */
export const workPolicyStatementSubjects = sqliteTable(
  'work_policy_statement_subjects',
  {
    grantId: text('grant_id')
      .notNull()
      .references(() => workPolicyStatements.grantId, { onDelete: 'restrict' }),
    ordinal: integer('ordinal').notNull(),
    subjectKind: text('subject_kind').notNull(),
    subjectId: text('subject_id').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.grantId, table.ordinal] }),
    uniqueIndex('idx_work_policy_stmt_subjects_member').on(
      table.grantId,
      table.subjectKind,
      table.subjectId
    ),
    check(
      'work_policy_stmt_subjects_ordinal_check',
      sql`typeof(ordinal) = 'integer' AND ordinal >= 0`
    ),
  ]
);

/** Ordered typed actions of one `work_policy_statements` row (no statement JSON). */
export const workPolicyStatementActions = sqliteTable(
  'work_policy_statement_actions',
  {
    grantId: text('grant_id')
      .notNull()
      .references(() => workPolicyStatements.grantId, { onDelete: 'restrict' }),
    ordinal: integer('ordinal').notNull(),
    action: text('action').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.grantId, table.ordinal] }),
    uniqueIndex('idx_work_policy_stmt_actions_member').on(table.grantId, table.action),
    check(
      'work_policy_stmt_actions_ordinal_check',
      sql`typeof(ordinal) = 'integer' AND ordinal >= 0`
    ),
  ]
);

/** Ordered typed resources of one `work_policy_statements` row (no statement JSON). */
export const workPolicyStatementResources = sqliteTable(
  'work_policy_statement_resources',
  {
    grantId: text('grant_id')
      .notNull()
      .references(() => workPolicyStatements.grantId, { onDelete: 'restrict' }),
    ordinal: integer('ordinal').notNull(),
    resourceKind: text('resource_kind').notNull(),
    resourceId: text('resource_id').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.grantId, table.ordinal] }),
    uniqueIndex('idx_work_policy_stmt_resources_member').on(
      table.grantId,
      table.resourceKind,
      table.resourceId
    ),
    check(
      'work_policy_stmt_resources_ordinal_check',
      sql`typeof(ordinal) = 'integer' AND ordinal >= 0`
    ),
  ]
);

/**
 * Key-only live membership table for active work grants (S3 §4.3).
 *
 * Holds no operational status, end time, or reason; retained closing links in
 * `work_policy_grant_closures` exclude held or not-yet-deleted rows from live lookup.
 */
export const scopedPolicyGrants = sqliteTable('scoped_policy_grants', {
  grantId: text('grant_id')
    .primaryKey()
    .notNull()
    .references(() => workPolicyStatements.grantId, { onDelete: 'restrict' }),
});

/**
 * Retained closing evidence link indexed by `grant_id` (S3 §4.3).
 *
 * Excludes held or deferred-cleanup rows from live lookup without duplicating the statement.
 */
export const workPolicyGrantClosures = sqliteTable(
  'work_policy_grant_closures',
  {
    grantId: text('grant_id')
      .primaryKey()
      .notNull()
      .references(() => workPolicyStatements.grantId, { onDelete: 'restrict' }),
    auditEventId: text('audit_event_id').notNull(),
    cause: text('cause').$type<WorkPolicyClosureCause>().notNull(),
    actorKind: text('actor_kind'),
    actorId: text('actor_id'),
    responsibleUserId: text('responsible_user_id'),
    effectiveAt: text('effective_at').notNull(),
    recordedAt: text('recorded_at').notNull(),
  },
  (table) => [
    index('idx_work_policy_grant_closures_audit').on(table.auditEventId),
    check(
      'work_policy_grant_closures_cause_check',
      sql`cause IN ('container_closed', 'cancelled', 'withdrawn', 'uses_exhausted', 'authority_lost', 'expired', 'quarantine_released')`
    ),
  ]
);

/**
 * Untruncated `consumedStatements` relation of final allowing decisions (S3 §4.3).
 *
 * Single indexed source of truth for finite-use accounting: `standing_use` and `work_use`
 * enforce dense unique `1..N` consumption under writer exclusion, replacing both balances and
 * full-table `permission_decisions` JSON scans.
 */
export const policyStatementUses = sqliteTable(
  'policy_statement_uses',
  {
    decisionId: text('decision_id')
      .notNull()
      .references(() => permissionDecisions.decisionId, { onDelete: 'restrict' }),
    ordinal: integer('ordinal').notNull(),
    statementId: text('statement_id').notNull(),
    statementDigest: text('statement_digest').notNull(),
    grantId: text('grant_id').references(() => workPolicyStatements.grantId, {
      onDelete: 'restrict',
    }),
    useNo: integer('use_no').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.decisionId, table.ordinal] }),
    uniqueIndex('standing_use')
      .on(table.statementId, table.statementDigest, table.useNo)
      .where(sql`grant_id IS NULL`),
    uniqueIndex('work_use').on(table.grantId, table.useNo).where(sql`grant_id IS NOT NULL`),
    uniqueIndex('idx_policy_statement_uses_decision_standing')
      .on(table.decisionId, table.statementId, table.statementDigest)
      .where(sql`grant_id IS NULL`),
    uniqueIndex('idx_policy_statement_uses_decision_work')
      .on(table.decisionId, table.grantId)
      .where(sql`grant_id IS NOT NULL`),
    check('policy_statement_uses_ordinal_check', sql`typeof(ordinal) = 'integer' AND ordinal >= 0`),
    check('policy_statement_uses_use_no_check', sql`typeof(use_no) = 'integer' AND use_no > 0`),
  ]
);
