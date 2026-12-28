import { sql } from 'drizzle-orm';
import { check, index, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';

/**
 * Temporary pending text for desktop-agent Channel occurrences.
 *
 * Scoped to the Workspace and original occurrence; excluded from Workspace and deployment backups.
 * Holds no delivery status or queue state: only the Channel history ledger decides delivery,
 * charges, claims, acknowledgment and outcomes.
 */
export const channelMessageSources = sqliteTable(
  'channel_message_sources',
  {
    sourceId: text('source_id').primaryKey().notNull(),
    workspaceId: text('workspace_id').notNull(),
    channelId: text('channel_id').notNull(),
    bindingId: text('binding_id').notNull(),
    generation: integer('generation').notNull(),
    contentDigest: text('content_digest').notNull(),
    bodyText: text('body_text').notNull(),
    createdAt: text('created_at').notNull(),
  },
  (table) => [
    index('idx_channel_message_sources_channel_binding').on(table.channelId, table.bindingId),
    check(
      'channel_message_sources_source_id_check',
      sql`${table.sourceId} GLOB 'sha256:*' AND length(${table.sourceId}) = 71 AND substr(${table.sourceId}, 8) NOT GLOB '*[^0-9a-f]*'`
    ),
    check(
      'channel_message_sources_identity_check',
      sql`length(${table.workspaceId}) > 0 AND length(${table.channelId}) > 0 AND length(${table.bindingId}) > 0 AND length(${table.createdAt}) > 0`
    ),
    check('channel_message_sources_generation_check', sql`${table.generation} >= 1`),
    check(
      'channel_message_sources_digest_check',
      sql`${table.contentDigest} GLOB 'sha256:*' AND length(${table.contentDigest}) = 71 AND substr(${table.contentDigest}, 8) NOT GLOB '*[^0-9a-f]*'`
    ),
    check('channel_message_sources_body_check', sql`typeof(${table.bodyText}) = 'text'`),
  ]
);
