import { writeRetainedV1 } from '@openkit/protocol';
import { index, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';

/**
 * Durable idempotent agent delivery receipts (`agent_deliveries`), shared by work mentions,
 * structural reports, and external Channel adapters. Keyed by producer `occurrence_id`.
 */
export const agentDeliveries = sqliteTable(
  'agent_deliveries',
  {
    /** Retained JSON payload format; native DDL versions scalar columns separately. */
    schemaVersion: integer('schema_version').notNull().default(writeRetainedV1({}).schemaVersion),
    occurrenceId: text('occurrence_id').primaryKey(),
    recipientThreadId: text('recipient_thread_id').notNull(),
    state: text('state').notNull(),
    requestDigest: text('request_digest').notNull(),
    payloadJson: text('payload_json').notNull(),
  },
  (table) => [index('agent_deliveries_recipient_state').on(table.recipientThreadId, table.state)]
);
