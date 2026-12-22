import { sql } from 'drizzle-orm';
import { check, index, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';

/** Dormant Workspace Knowledge selection; activation also requires its complete command and migration closure. */
export const knowledgeNotebookHeads = sqliteTable(
  'knowledge_notebook_heads',
  {
    /** Explicit physical Workspace owner, never inferred from a repository path. */
    workspaceId: text('workspace_id').notNull(),
    /** Globally identified Knowledge Base whose Git and schema heads are selected together. */
    knowledgeBaseId: text('knowledge_base_id').primaryKey().notNull(),
    /** Retained v1 tuple; its family decoder checks exact immutable identities and required semantics. */
    recordJson: text('record_json').notNull(),
  },
  (table) => [check('knowledge_notebook_heads_json_check', sql`json_valid(${table.recordJson})`)]
);

/** Dormant immutable Proposal metadata and its existing append-only ordered Review values. */
export const knowledgeNotebookProposals = sqliteTable(
  'knowledge_notebook_proposals',
  {
    /** Exact physical Workspace, checked by the row owner. */
    workspaceId: text('workspace_id').notNull(),
    /** Existing Knowledge Base containing the immutable document and candidate. */
    knowledgeBaseId: text('knowledge_base_id').notNull(),
    /** Original immutable Proposal identity, never a new decision counter. */
    proposalId: text('proposal_id').primaryKey().notNull(),
    /** Retained-v1 compact facts and original document descriptor; never updated. */
    recordJson: text('record_json').notNull(),
    /** Existing retained Review entries in append order, changed only by exact observed-row CAS. */
    reviewsJson: text('reviews_json').notNull(),
  },
  (table) => [
    check('knowledge_notebook_proposals_record_check', sql`json_valid(${table.recordJson})`),
    check(
      'knowledge_notebook_proposals_reviews_check',
      sql`json_valid(${table.reviewsJson}) AND json_type(${table.reviewsJson}) = 'array'`
    ),
  ]
);

/** Authoritative published User Memory notebook head in `user.sqlite` (CR-MEMORY-DECISION-1222). */
export const userMemoryHeads = sqliteTable(
  'user_memory_heads',
  {
    /** Explicit physical User owner, never inferred from a repository path. */
    userId: text('user_id').primaryKey().notNull(),
    /** Globally identified User Memory Knowledge Base. */
    knowledgeBaseId: text('knowledge_base_id').notNull(),
    /** Authoritative published Git commit SHA selected by User SQLite. */
    notebookCommit: text('notebook_commit').notNull(),
    schemaVersion: integer('schema_version').default(1).notNull(),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => [check('user_memory_heads_schema_version_check', sql`${table.schemaVersion} = 1`)]
);

/** Authoritative immutable User Memory Proposal metadata and ordered Reviews in `user.sqlite`. */
export const userMemoryProposals = sqliteTable(
  'user_memory_proposals',
  {
    /** Explicit physical User owner, checked by the row owner. */
    userId: text('user_id').notNull(),
    /** Original immutable Proposal identity (`kp_<64-hex>`). */
    proposalId: text('proposal_id').primaryKey().notNull(),
    /** SHA-256 digest of the immutable Proposal Markdown document bytes. */
    proposalDigest: text('proposal_digest').notNull(),
    /** Immutable Git parent commit SHA of the candidate. */
    baseRevision: text('base_revision').notNull(),
    /** Immutable Git candidate commit SHA. */
    candidateRevision: text('candidate_revision').notNull(),
    /** SHA-256 digest of the sorted candidate changes. */
    contentDigest: text('content_digest').notNull(),
    /** Retained v1 immutable Proposal facts; never updated after creation. */
    recordJson: text('record_json').notNull(),
    /** Append-only ordered retained `MemoryNotebookReview` entries, changed only by exact observed-row CAS. */
    reviewsJson: text('reviews_json').notNull(),
    schemaVersion: integer('schema_version').default(1).notNull(),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => [
    check(
      'user_memory_proposals_record_check',
      sql`json_valid(${table.recordJson}) AND json_type(${table.recordJson}) = 'object'`
    ),
    check(
      'user_memory_proposals_reviews_check',
      sql`json_valid(${table.reviewsJson}) AND json_type(${table.reviewsJson}) = 'array'`
    ),
    check('user_memory_proposals_schema_version_check', sql`${table.schemaVersion} = 1`),
    index('user_memory_proposals_user_idx').on(table.userId, table.createdAt, table.proposalId),
  ]
);
