import { sql } from 'drizzle-orm';
import {
  foreignKey,
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  unique,
  uniqueIndex,
} from 'drizzle-orm/sqlite-core';
import { auditEvents } from './audit-events.js';
import { permissionDecisions } from './permission-decisions.js';

/** Closed origin branch of an immutable Policy revision. */
export type PolicyRevisionOrigin = 'shipped-defaults' | 'admitted-import' | 'publication';

/**
 * Immutable scoped Policy revisions across Core (`server`) and Workspace (`workspace`) SQLite.
 * Normalized child tables hold the complete ordered PolicyDocumentV1 body; no JSON authority payload.
 */
export const policyRevisions = sqliteTable(
  'policy_revisions',
  {
    scopeKind: text('scope_kind').notNull(),
    scopeId: text('scope_id').notNull(),
    revisionId: text('revision_id').notNull(),
    predecessorRevisionId: text('predecessor_revision_id'),
    origin: text('origin').$type<PolicyRevisionOrigin>().notNull(),
    contentDigest: text('content_digest').notNull(),
    documentSchemaVersion: integer('document_schema_version').notNull(),
    requiredFormatVersion: integer('required_format_version').notNull(),
    hasGroupsField: integer('has_groups_field').notNull(),
    sourceIdentity: text('source_identity'),
    sourceFormat: text('source_format'),
    sourceDigest: text('source_digest'),
    sourceReason: text('source_reason'),
    sourceActorKind: text('source_actor_kind'),
    sourceActorId: text('source_actor_id'),
    sourceDecisionId: text('source_decision_id'),
    proposerKind: text('proposer_kind'),
    proposerId: text('proposer_id'),
    rationale: text('rationale'),
    decisionId: text('decision_id').references(() => permissionDecisions.decisionId),
    decidingActorKind: text('deciding_actor_kind'),
    decidingActorId: text('deciding_actor_id'),
    decidingActorResponsibleUserId: text('deciding_actor_responsible_user_id'),
    auditEventId: text('audit_event_id')
      .notNull()
      .references(() => auditEvents.auditEventId),
    publishedAt: text('published_at').notNull(),
    requestKey: text('request_key'),
    originalInputHash: text('original_input_hash'),
    targetGenerationDigest: text('target_generation_digest'),
    candidateArtifactId: text('candidate_artifact_id'),
    candidateArtifactVersion: integer('candidate_artifact_version'),
    candidateContentDigest: text('candidate_content_digest'),
    approvalRequestId: text('approval_request_id'),
    rollbackSourceRevisionId: text('rollback_source_revision_id'),
    extensionsJson: text('extensions_json'),
  },
  (table) => [
    primaryKey({ columns: [table.scopeKind, table.scopeId, table.revisionId] }),
    uniqueIndex('policy_revisions_unique_initial_idx')
      .on(table.scopeKind, table.scopeId)
      .where(sql`${table.predecessorRevisionId} IS NULL`),
    uniqueIndex('policy_revisions_request_key_idx')
      .on(table.scopeKind, table.scopeId, table.requestKey)
      .where(sql`${table.requestKey} IS NOT NULL`),
    uniqueIndex('policy_revisions_decision_idx')
      .on(table.scopeKind, table.scopeId, table.decisionId)
      .where(sql`${table.decisionId} IS NOT NULL`),
    index('policy_revisions_history_idx').on(
      table.scopeKind,
      table.scopeId,
      table.publishedAt,
      table.revisionId
    ),
  ]
);

/** Single mutable head pointer per Policy scope. Time derives from the referenced revision. */
export const policyHeads = sqliteTable(
  'policy_heads',
  {
    scopeKind: text('scope_kind').notNull(),
    scopeId: text('scope_id').notNull(),
    revisionId: text('revision_id').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.scopeKind, table.scopeId] }),
    foreignKey({
      columns: [table.scopeKind, table.scopeId, table.revisionId],
      foreignColumns: [
        policyRevisions.scopeKind,
        policyRevisions.scopeId,
        policyRevisions.revisionId,
      ],
    }),
  ]
);

export const policyRevisionGroups = sqliteTable(
  'policy_revision_groups',
  {
    scopeKind: text('scope_kind').notNull(),
    scopeId: text('scope_id').notNull(),
    revisionId: text('revision_id').notNull(),
    groupOrdinal: integer('group_ordinal').notNull(),
    groupId: text('group_id').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.scopeKind, table.scopeId, table.revisionId, table.groupOrdinal] }),
    unique('policy_revision_groups_id_unique').on(
      table.scopeKind,
      table.scopeId,
      table.revisionId,
      table.groupId
    ),
  ]
);

export const policyRevisionGroupMembers = sqliteTable(
  'policy_revision_group_members',
  {
    scopeKind: text('scope_kind').notNull(),
    scopeId: text('scope_id').notNull(),
    revisionId: text('revision_id').notNull(),
    groupOrdinal: integer('group_ordinal').notNull(),
    memberOrdinal: integer('member_ordinal').notNull(),
    userId: text('user_id').notNull(),
  },
  (table) => [
    primaryKey({
      columns: [
        table.scopeKind,
        table.scopeId,
        table.revisionId,
        table.groupOrdinal,
        table.memberOrdinal,
      ],
    }),
    unique('policy_revision_group_members_user_unique').on(
      table.scopeKind,
      table.scopeId,
      table.revisionId,
      table.groupOrdinal,
      table.userId
    ),
  ]
);

export const policyRevisionStatements = sqliteTable(
  'policy_revision_statements',
  {
    scopeKind: text('scope_kind').notNull(),
    scopeId: text('scope_id').notNull(),
    revisionId: text('revision_id').notNull(),
    statementOrdinal: integer('statement_ordinal').notNull(),
    statementId: text('statement_id').notNull(),
    kind: text('kind').notNull(),
    state: text('state').notNull(),
    authorKind: text('author_kind').notNull(),
    authorId: text('author_id').notNull(),
    authorityKind: text('authority_kind').notNull(),
    authorityUserId: text('authority_user_id'),
    authorityStatementId: text('authority_statement_id'),
    authorityStatementDigest: text('authority_statement_digest'),
    authoredAt: text('authored_at').notNull(),
    lifetimeAnchorOwnerKind: text('lifetime_anchor_owner_kind').notNull(),
    lifetimeAnchorOwnerId: text('lifetime_anchor_owner_id'),
    lifetimeAnchorKind: text('lifetime_anchor_kind').notNull(),
    lifetimeAnchorId: text('lifetime_anchor_id').notNull(),
    lifetimeNotAfter: text('lifetime_not_after'),
    lifetimeUses: integer('lifetime_uses'),
  },
  (table) => [
    primaryKey({
      columns: [table.scopeKind, table.scopeId, table.revisionId, table.statementOrdinal],
    }),
    unique('policy_revision_statements_id_unique').on(
      table.scopeKind,
      table.scopeId,
      table.revisionId,
      table.statementId
    ),
  ]
);

export const policyRevisionStatementSubjects = sqliteTable(
  'policy_revision_statement_subjects',
  {
    scopeKind: text('scope_kind').notNull(),
    scopeId: text('scope_id').notNull(),
    revisionId: text('revision_id').notNull(),
    statementOrdinal: integer('statement_ordinal').notNull(),
    selectorRole: text('selector_role').notNull(),
    itemOrdinal: integer('item_ordinal').notNull(),
    subjectKind: text('subject_kind').notNull(),
    principalId: text('principal_id'),
    groupId: text('group_id'),
    processWorkspaceId: text('process_workspace_id'),
    processThreadId: text('process_thread_id'),
    processTurnId: text('process_turn_id'),
  },
  (table) => [
    primaryKey({
      columns: [
        table.scopeKind,
        table.scopeId,
        table.revisionId,
        table.statementOrdinal,
        table.selectorRole,
        table.itemOrdinal,
      ],
    }),
  ]
);

export const policyRevisionStatementActions = sqliteTable(
  'policy_revision_statement_actions',
  {
    scopeKind: text('scope_kind').notNull(),
    scopeId: text('scope_id').notNull(),
    revisionId: text('revision_id').notNull(),
    statementOrdinal: integer('statement_ordinal').notNull(),
    selectorRole: text('selector_role').notNull(),
    itemOrdinal: integer('item_ordinal').notNull(),
    actionName: text('action_name').notNull(),
  },
  (table) => [
    primaryKey({
      columns: [
        table.scopeKind,
        table.scopeId,
        table.revisionId,
        table.statementOrdinal,
        table.selectorRole,
        table.itemOrdinal,
      ],
    }),
  ]
);

export const policyRevisionStatementResources = sqliteTable(
  'policy_revision_statement_resources',
  {
    scopeKind: text('scope_kind').notNull(),
    scopeId: text('scope_id').notNull(),
    revisionId: text('revision_id').notNull(),
    statementOrdinal: integer('statement_ordinal').notNull(),
    selectorRole: text('selector_role').notNull(),
    itemOrdinal: integer('item_ordinal').notNull(),
    resourceKind: text('resource_kind').notNull(),
    containerOwnerKind: text('container_owner_kind'),
    containerOwnerId: text('container_owner_id'),
    containerKind: text('container_kind'),
    containerId: text('container_id'),
    mcpWorkspaceId: text('mcp_workspace_id'),
    mcpServerId: text('mcp_server_id'),
    mcpToolName: text('mcp_tool_name'),
    extWorkspaceId: text('ext_workspace_id'),
    extActionOrigin: text('ext_action_origin'),
    extConnectionId: text('ext_connection_id'),
    extActionId: text('ext_action_id'),
    extActionVersion: text('ext_action_version'),
    actWorkspaceId: text('act_workspace_id'),
    actSourceKind: text('act_source_kind'),
    actSourceScope: text('act_source_scope'),
    actSourceId: text('act_source_id'),
    actMemberName: text('act_member_name'),
  },
  (table) => [
    primaryKey({
      columns: [
        table.scopeKind,
        table.scopeId,
        table.revisionId,
        table.statementOrdinal,
        table.selectorRole,
        table.itemOrdinal,
      ],
    }),
  ]
);

export const policyRevisionBindings = sqliteTable(
  'policy_revision_bindings',
  {
    scopeKind: text('scope_kind').notNull(),
    scopeId: text('scope_id').notNull(),
    revisionId: text('revision_id').notNull(),
    statementOrdinal: integer('statement_ordinal').notNull(),
    operation: text('operation').notNull(),
    stage: text('stage').notNull(),
    mode: text('mode').notNull(),
    participantKind: text('participant_kind').notNull(),
    participantId: text('participant_id').notNull(),
    participantVersion: text('participant_version').notNull(),
    bindingOrder: integer('binding_order').notNull(),
    timeoutMs: integer('timeout_ms').notNull(),
    failureMode: text('failure_mode').notNull(),
    circuitFailures: integer('circuit_failures').notNull(),
    circuitRecoveryAfterMs: integer('circuit_recovery_after_ms').notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.scopeKind, table.scopeId, table.revisionId, table.statementOrdinal],
    }),
  ]
);

export const policyRevisionPermissions = sqliteTable(
  'policy_revision_permissions',
  {
    scopeKind: text('scope_kind').notNull(),
    scopeId: text('scope_id').notNull(),
    revisionId: text('revision_id').notNull(),
    statementOrdinal: integer('statement_ordinal').notNull(),
    effect: text('effect').notNull(),
    grantKind: text('grant_kind').notNull(),
    grantAgentId: text('grant_agent_id'),
    grantNetworkGrantId: text('grant_network_grant_id'),
    grantHost: text('grant_host'),
    grantPort: integer('grant_port'),
    grantProtocol: text('grant_protocol'),
    grantValidFrom: text('grant_valid_from'),
    grantRepairScope: text('grant_repair_scope'),
    grantRepairUnit: text('grant_repair_unit'),
    grantRepairWindow: text('grant_repair_window'),
    grantRepairLimit: integer('grant_repair_limit'),
  },
  (table) => [
    primaryKey({
      columns: [table.scopeKind, table.scopeId, table.revisionId, table.statementOrdinal],
    }),
  ]
);

export const policyRevisionPermissionValues = sqliteTable(
  'policy_revision_permission_values',
  {
    scopeKind: text('scope_kind').notNull(),
    scopeId: text('scope_id').notNull(),
    revisionId: text('revision_id').notNull(),
    statementOrdinal: integer('statement_ordinal').notNull(),
    valueKind: text('value_kind').notNull(),
    itemOrdinal: integer('item_ordinal').notNull(),
    valueText: text('value_text').notNull(),
  },
  (table) => [
    primaryKey({
      columns: [
        table.scopeKind,
        table.scopeId,
        table.revisionId,
        table.statementOrdinal,
        table.valueKind,
        table.itemOrdinal,
      ],
    }),
  ]
);

export const policyRevisionDelegations = sqliteTable(
  'policy_revision_delegations',
  {
    scopeKind: text('scope_kind').notNull(),
    scopeId: text('scope_id').notNull(),
    revisionId: text('revision_id').notNull(),
    statementOrdinal: integer('statement_ordinal').notNull(),
    delegateKind: text('delegate_kind').notNull(),
    delegateId: text('delegate_id').notNull(),
    purpose: text('purpose').notNull(),
    sourceWorkspaceId: text('source_workspace_id').notNull(),
    sourceGoalId: text('source_goal_id').notNull(),
    sourcePlanVersionId: text('source_plan_version_id').notNull(),
    sourcePlanDigest: text('source_plan_digest').notNull(),
    sourceApprovalRequestId: text('source_approval_request_id').notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.scopeKind, table.scopeId, table.revisionId, table.statementOrdinal],
    }),
  ]
);

export const policyRevisionAgentPrincipals = sqliteTable(
  'policy_revision_agent_principals',
  {
    scopeKind: text('scope_kind').notNull(),
    scopeId: text('scope_id').notNull(),
    revisionId: text('revision_id').notNull(),
    statementOrdinal: integer('statement_ordinal').notNull(),
    agentId: text('agent_id').notNull(),
    creatorKind: text('creator_kind').notNull(),
    creatorId: text('creator_id').notNull(),
    responsibleHumanId: text('responsible_human_id').notNull(),
    responsibilityKind: text('responsibility_kind').notNull(),
    responsibilityId: text('responsibility_id').notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.scopeKind, table.scopeId, table.revisionId, table.statementOrdinal],
    }),
  ]
);
