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
import { controlTurns } from './work-product.js';

/**
 * Append-only Turn feedback submissions owned by Workspace SQLite (S3 §§4.2, 4.5).
 *
 * Replaces `T/feedback.json` and its in-memory file queue. Each submission is ordered by
 * `(turn_id, ordinal)` and bound to its authenticated original caller request via
 * `UNIQUE(turn_id, request_id)` when `request_id` is present (historical pre-requestId entries
 * keep `request_id IS NULL` and can never prove a legacy retry fresh).
 */
export const turnFeedback = sqliteTable(
  'turn_feedback',
  {
    turnId: text('turn_id')
      .notNull()
      .references(() => controlTurns.id, { onDelete: 'restrict' }),
    ordinal: integer('ordinal').notNull(),
    schemaVersion: integer('schema_version').notNull().default(1),
    requestId: text('request_id'),
    actorKind: text('actor_kind').notNull(),
    actorId: text('actor_id').notNull(),
    responsibleUserId: text('responsible_user_id'),
    submittedAt: text('submitted_at').notNull(),
    rating: text('rating'),
    note: text('note'),
    extensionsJson: text('extensions_json'),
  },
  (table) => [
    primaryKey({ columns: [table.turnId, table.ordinal] }),
    uniqueIndex('idx_turn_feedback_turn_request')
      .on(table.turnId, table.requestId)
      .where(sql`request_id IS NOT NULL`),
    index('idx_turn_feedback_turn_ordinal').on(table.turnId, table.ordinal),
    check('turn_feedback_schema_version_check', sql`schema_version = 1`),
    check('turn_feedback_ordinal_check', sql`typeof(ordinal) = 'integer' AND ordinal >= 0`),
    check('turn_feedback_rating_check', sql`rating IS NULL OR rating IN ('good', 'bad')`),
    check(
      'turn_feedback_actor_kind_check',
      sql`actor_kind IN ('user', 'agent', 'automation', 'integration', 'system')`
    ),
    check(
      'turn_feedback_actor_responsible_check',
      sql`(actor_kind = 'user' AND responsible_user_id IS NULL) OR actor_kind <> 'user'`
    ),
  ]
);
