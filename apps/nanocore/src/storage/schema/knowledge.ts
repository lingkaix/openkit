import { sql } from 'drizzle-orm';
import {
  check,
  foreignKey,
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  unique,
  uniqueIndex,
} from 'drizzle-orm/sqlite-core';

const sha256CommitCheck = (column: unknown) =>
  sql`length(${column}) = 64 AND ${column} NOT GLOB '*[^0-9a-f]*'`;

/**
 * Authoritative published notebook head across Workspace (`workspace.sqlite`),
 * User Memory (`user.sqlite`), and Server Knowledge (`server/knowledge/knowledge.sqlite`).
 * Each SHA-256 commit fixes both pages and `schema/scope-schema.yaml` inside the Git tree.
 */
export const notebookHeads = sqliteTable(
  'notebook_heads',
  {
    knowledgeBaseId: text('knowledge_base_id').primaryKey().notNull(),
    notebookCommit: text('notebook_commit').notNull(),
    schemaVersion: integer('schema_version').default(1).notNull(),
  },
  (table) => [
    check('notebook_heads_commit_check', sha256CommitCheck(table.notebookCommit)),
    check('notebook_heads_schema_version_check', sql`${table.schemaVersion} = 1`),
  ]
);

/**
 * Immutable ordered versions of every Knowledge Proposal across all three notebook scopes.
 * Full `ActorRef` JSON is stored in `actor_json`; `kind` is restricted by each scope's baseline.
 */
export const notebookProposals = sqliteTable(
  'notebook_proposals',
  {
    proposalId: text('proposal_id').notNull(),
    versionNumber: integer('version_number').notNull(),
    knowledgeBaseId: text('knowledge_base_id')
      .notNull()
      .references(() => notebookHeads.knowledgeBaseId),
    actorJson: text('actor_json').notNull(),
    requestId: text('request_id').notNull(),
    baseRevision: text('base_revision').notNull(),
    proposedRevision: text('proposed_revision').notNull(),
    kind: text('kind').notNull(),
    schemaVersion: integer('schema_version').default(1).notNull(),
    createdAt: text('created_at').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.proposalId, table.versionNumber] }),
    unique('notebook_proposals_proposed_revision_unique').on(
      table.proposalId,
      table.proposedRevision
    ),
    unique('notebook_proposals_request_unique').on(table.proposalId, table.requestId),
    index('notebook_proposals_kb_created_idx').on(
      table.knowledgeBaseId,
      table.createdAt,
      table.proposalId,
      table.versionNumber
    ),
    check('notebook_proposals_version_check', sql`${table.versionNumber} >= 1`),
    check(
      'notebook_proposals_actor_check',
      sql`json_valid(${table.actorJson}) AND json_type(${table.actorJson}) = 'object'`
    ),
    check('notebook_proposals_base_revision_check', sha256CommitCheck(table.baseRevision)),
    check('notebook_proposals_proposed_revision_check', sha256CommitCheck(table.proposedRevision)),
    check('notebook_proposals_kind_check', sql`${table.kind} IN ('edit', 'forget')`),
    check('notebook_proposals_schema_version_check', sql`${table.schemaVersion} = 1`),
  ]
);

/**
 * Append-only human decisions (`accepted`, `rejected`, `deferred`, `reversed`) bound to an exact
 * Proposal version across all three notebook scopes.
 */
export const notebookDecisions = sqliteTable(
  'notebook_decisions',
  {
    decisionId: text('decision_id').primaryKey().notNull(),
    proposalId: text('proposal_id').notNull(),
    versionNumber: integer('version_number').notNull(),
    actorId: text('actor_id').notNull(),
    requestId: text('request_id').notNull(),
    decision: text('decision').notNull(),
    publishedRevision: text('published_revision'),
    schemaVersion: integer('schema_version').default(1).notNull(),
    decidedAt: text('decided_at').notNull(),
  },
  (table) => [
    foreignKey({
      columns: [table.proposalId, table.versionNumber],
      foreignColumns: [notebookProposals.proposalId, notebookProposals.versionNumber],
    }),
    uniqueIndex('notebook_decisions_terminal_idx')
      .on(table.proposalId)
      .where(sql`${table.decision} IN ('accepted', 'rejected')`),
    uniqueIndex('notebook_decisions_reversed_idx')
      .on(table.proposalId)
      .where(sql`${table.decision} = 'reversed'`),
    index('notebook_decisions_proposal_idx').on(
      table.proposalId,
      table.versionNumber,
      table.decidedAt,
      table.decisionId
    ),
    check('notebook_decisions_actor_check', sql`${table.actorId} GLOB 'usr_?*'`),
    check(
      'notebook_decisions_decision_check',
      sql`${table.decision} IN ('accepted', 'rejected', 'deferred', 'reversed')`
    ),
    check(
      'notebook_decisions_published_revision_check',
      sql`(${table.decision} IN ('accepted', 'reversed') AND length(${table.publishedRevision}) = 64 AND ${table.publishedRevision} NOT GLOB '*[^0-9a-f]*') OR (${table.decision} IN ('rejected', 'deferred') AND ${table.publishedRevision} IS NULL)`
    ),
    check('notebook_decisions_schema_version_check', sql`${table.schemaVersion} = 1`),
  ]
);

/**
 * Forgotten (User Memory, permanent) and masked (Workspace & Server, reversible) notebook pages.
 * Intentionally carries no foreign key to `notebook_heads` so restoring a Workspace backup made
 * before the first notebook still carries over live masks. Excluded from `workspace.export`.
 */
export const notebookSuppressions = sqliteTable(
  'notebook_suppressions',
  {
    suppressionId: text('suppression_id').primaryKey().notNull(),
    knowledgeBaseId: text('knowledge_base_id').notNull(),
    pageId: text('page_id').notNull(),
    kind: text('kind').notNull(),
    lastRevision: text('last_revision').notNull(),
    pageDigest: text('page_digest').notNull(),
    sourceReferencesJson: text('source_references_json').notNull(),
    actorId: text('actor_id').notNull(),
    requestId: text('request_id').notNull(),
    reason: text('reason'),
    createdAt: text('created_at').notNull(),
    liftedAt: text('lifted_at'),
    liftedBy: text('lifted_by'),
    liftedRequestId: text('lifted_request_id'),
    schemaVersion: integer('schema_version').default(1).notNull(),
  },
  (table) => [
    uniqueIndex('notebook_suppressions_active_idx')
      .on(table.knowledgeBaseId, table.pageId)
      .where(sql`${table.liftedAt} IS NULL`),
    uniqueIndex('notebook_suppressions_request_idx').on(
      table.actorId,
      table.requestId,
      table.pageId
    ),
    uniqueIndex('notebook_suppressions_lifted_request_idx')
      .on(table.liftedBy, table.liftedRequestId, table.pageId)
      .where(sql`${table.liftedRequestId} IS NOT NULL`),
    check('notebook_suppressions_kind_check', sql`${table.kind} IN ('forget', 'mask')`),
    check('notebook_suppressions_last_revision_check', sha256CommitCheck(table.lastRevision)),
    check(
      'notebook_suppressions_page_digest_check',
      sql`length(${table.pageDigest}) = 71 AND ${table.pageDigest} GLOB 'sha256:*' AND substr(${table.pageDigest}, 8) NOT GLOB '*[^0-9a-f]*'`
    ),
    check(
      'notebook_suppressions_sources_check',
      sql`json_valid(${table.sourceReferencesJson}) AND json_type(${table.sourceReferencesJson}) = 'array'`
    ),
    check('notebook_suppressions_actor_check', sql`${table.actorId} GLOB 'usr_?*'`),
    check(
      'notebook_suppressions_lifted_by_check',
      sql`${table.liftedBy} IS NULL OR ${table.liftedBy} GLOB 'usr_?*'`
    ),
    check('notebook_suppressions_schema_version_check', sql`${table.schemaVersion} = 1`),
  ]
);
