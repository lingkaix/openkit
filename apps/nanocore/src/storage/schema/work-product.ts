import { CURRENT_AGENT_SESSION_STATUSES } from '@openkit/protocol';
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

/** Existing product metadata uses its retained v1 decoder, not the release-coupled wire schema. */
function metadata() {
  return {
    schemaVersion: integer('schema_version').notNull(),
    revision: integer('revision').notNull(),
    recordJson: text('record_json').notNull(),
  };
}

/** Workspace system metadata; authored configuration and other families keep their current owners. */
export const controlWorkspaces = sqliteTable(
  'control_workspaces',
  {
    id: text('id').primaryKey().notNull(),
    ...metadata(),
  },
  (table) => [
    check(
      'control_workspaces_metadata_check',
      sql`json_type(${table.recordJson}, '$.status') IS NULL`
    ),
  ]
);

/** Workspace and Server Thread metadata; a Server Thread has no invented Workspace. */
export const controlThreads = sqliteTable(
  'control_threads',
  {
    id: text('id').primaryKey().notNull(),
    workspaceId: text('workspace_id').references(() => controlWorkspaces.id),
    status: text('status').notNull(),
    ...metadata(),
  },
  (table) => [index('control_threads_workspace_idx').on(table.workspaceId, table.id)]
);

/** Existing AgentSession admission facts, including the explicitly NanoHost-specific retained representation. */
export const controlAgentSessions = sqliteTable(
  'control_agent_sessions',
  {
    id: text('id').primaryKey().notNull(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => controlWorkspaces.id),
    threadId: text('thread_id')
      .notNull()
      .references(() => controlThreads.id),
    status: text('status').notNull(),
    ...metadata(),
  },
  (table) => [
    uniqueIndex('control_agent_sessions_current_thread_idx')
      .on(table.threadId)
      // SQLite index DDL requires literals. These values are fixed protocol constants.
      .where(
        sql`${table.threadId} IS NOT NULL AND ${table.status} IN (${sql.raw(
          [...CURRENT_AGENT_SESSION_STATUSES].map((status) => `'${status}'`).join(', ')
        )})`
      ),
  ]
);

/** Turn metadata and native single-flight constraints; payload bytes remain immutable content. */
export const controlTurns = sqliteTable(
  'control_turns',
  {
    id: text('id').primaryKey().notNull(),
    threadId: text('thread_id')
      .notNull()
      .references(() => controlThreads.id),
    agentSessionId: text('agent_session_id').references(() => controlAgentSessions.id),
    /** Immutable native admission order; assigned by the native insertion trigger in the covering transaction. */
    admissionOrder: integer('admission_order').notNull().default(0),
    /** Derived rank among retained admissions of this Thread; not the immutable global key. */
    threadReadOrder: integer('thread_read_order').notNull().default(0),
    status: text('status').notNull(),
    ...metadata(),
  },
  (table) => [
    index('control_turns_thread_idx').on(table.threadId, table.id),
    index('control_turns_thread_read_order_idx').on(table.threadId, table.threadReadOrder),
    uniqueIndex('control_turns_admission_order_idx').on(table.admissionOrder),
    index('control_turns_thread_admission_idx').on(table.threadId, table.admissionOrder),
    check(
      'control_turns_admission_order_check',
      sql`${table.admissionOrder} >= 0 AND ${table.admissionOrder} <= 9007199254740991`
    ),
    check(
      'control_turns_state_check',
      sql`${table.status} IN ('Queued', 'Running', 'Waiting', 'Cancelling', 'Completed', 'Failed', 'Cancelled')`
    ),
    check(
      'control_turns_terminal_reason_check',
      sql`${table.status} <> 'Cancelled' OR (json_type(${table.recordJson}, '$.terminalReason') IS 'text' AND length(json_extract(${table.recordJson}, '$.terminalReason')) > 0)`
    ),
    check(
      'control_turns_metadata_check',
      sql`json_type(${table.recordJson}, '$.status') IS NULL AND json_type(${table.recordJson}, '$.lifecycleState') IS NULL AND json_type(${table.recordJson}, '$.agentSessionId') IS NULL`
    ),
    uniqueIndex('control_turns_active_thread_idx')
      .on(table.threadId)
      .where(sql`${table.status} IN ('Queued', 'Running', 'Waiting', 'Cancelling')`),
    uniqueIndex('control_turns_active_session_idx')
      .on(table.agentSessionId)
      .where(
        sql`${table.status} IN ('Queued', 'Running', 'Waiting', 'Cancelling') AND ${table.agentSessionId} IS NOT NULL`
      ),
  ]
);

/** Ordered immutable Item revisions and event references; neither payloads nor another receipt ledger live here. */
export const controlProductEntries = sqliteTable(
  'control_product_entries',
  {
    kind: text('kind').$type<'item' | 'event'>().notNull(),
    turnId: text('turn_id')
      .notNull()
      .references(() => controlTurns.id),
    sequence: integer('sequence').notNull(),
    id: text('id').notNull(),
    revision: integer('revision').notNull(),
    schemaVersion: integer('schema_version').notNull(),
    contentJson: text('content_json').notNull(),
    identityJson: text('identity_json').notNull(),
    /** Verified derived seek facts; original immutable content remains authoritative. */
    readMetadataJson: text('read_metadata_json'),
    isCurrent: integer('is_current').notNull().default(0),
    turnAdmissionOrder: integer('turn_admission_order').notNull().default(0),
    itemOrder: integer('item_order').notNull().default(0),
  },
  (table) => [
    primaryKey({ columns: [table.kind, table.turnId, table.sequence] }),
    uniqueIndex('control_product_current_idx')
      .on(table.kind, table.id)
      .where(sql`${table.isCurrent}=1`),
    index('control_items_thread_read_idx')
      .on(
        sql`json_extract(${table.identityJson},'$.threadId')`,
        sql`json_extract(${table.identityJson},'$.type')`,
        table.turnAdmissionOrder,
        table.itemOrder
      )
      .where(sql`${table.kind}='item' AND ${table.isCurrent}=1`),
    index('control_items_turn_status_idx')
      .on(
        table.turnId,
        sql`json_extract(${table.identityJson},'$.type')`,
        sql`json_extract(${table.readMetadataJson},'$.status')`,
        table.itemOrder
      )
      .where(sql`${table.kind}='item' AND ${table.isCurrent}=1`),
    index('control_items_request_idx')
      .on(sql`json_extract(${table.readMetadataJson},'$.requestId')`)
      .where(sql`${table.kind}='item' AND ${table.isCurrent}=1`),
    index('control_items_causation_idx')
      .on(sql`json_extract(${table.identityJson},'$.causationId')`)
      .where(sql`${table.kind}='item' AND ${table.isCurrent}=1`),
    index('control_items_thread_actor_idx')
      .on(
        sql`json_extract(${table.identityJson}, '$.threadId')`,
        sql`json_extract(${table.identityJson}, '$.actor.id')`
      )
      .where(sql`${table.kind} = 'item' AND ${table.revision} = 1`),
    index('control_items_turn_type_idx')
      .on(table.turnId, sql`json_extract(${table.identityJson}, '$.type')`, table.sequence)
      .where(sql`${table.kind} = 'item' AND ${table.revision} = 1`),
    uniqueIndex('control_product_entries_revision_idx').on(table.kind, table.id, table.revision),
    check('control_product_entries_kind_check', sql`${table.kind} IN ('item', 'event')`),
    check(
      'control_product_entries_order_check',
      sql`${table.sequence} > 0 AND ${table.revision} > 0`
    ),
  ]
);

/** Workspace-only owner columns. Server Thread storage does not have this projection. */
export const workspaceThreadAgentScopes = sqliteTable('control_threads', {
  id: text('id').primaryKey().notNull(),
  workspaceId: text('workspace_id').notNull(),
  scopesJson: text('agent_scopes_json').notNull(),
  taskInstancesJson: text('task_instances_json').notNull(),
});

/** Immutable Workspace History acceptances. The latest accepted version selects the head. */
export const artifactVersionHeads = sqliteTable(
  'artifact_version_heads',
  {
    artifactId: text('artifact_id').notNull(),
    version: integer('accepted_version_id').notNull(),
    previousVersion: integer('previous_version_id').notNull(),
    contentDigest: text('content_digest').notNull(),
    commandKey: text('command_key').notNull(),
    inputHash: text('input_hash').notNull(),
    threadId: text('thread_id'),
    turnId: text('turn_id'),
    referenceId: text('reference_id'),
  },
  (table) => [
    primaryKey({ columns: [table.artifactId, table.version] }),
    uniqueIndex('artifact_version_heads_command_key').on(table.commandKey),
  ]
);
