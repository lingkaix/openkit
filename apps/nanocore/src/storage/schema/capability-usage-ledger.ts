import { writeRetainedV1 } from '@openkit/protocol';
import { sql } from 'drizzle-orm';
import {
  check,
  index,
  integer,
  real,
  sqliteTable,
  text,
  uniqueIndex,
} from 'drizzle-orm/sqlite-core';

/** Durable capability call status stored by the shared usage ledger. */
export type CapabilityCallLedgerStatus =
  | 'queued'
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'denied'
  | 'aborted'
  | 'timed-out'
  | 'interrupted'
  | 'unknown';

/** Capability families supported by the shared usage ledger. */
export type CapabilityCallFamily =
  | 'llm'
  | 'mcp'
  | 'knowledge'
  | 'network'
  | 'runtime'
  | 'storage'
  | 'workspace';

/** Durable workspace-scoped capability call rows. */
export const capabilityCalls = sqliteTable(
  'capability_calls',
  {
    /** Independent retained-record format marker. */
    schemaVersion: integer('schema_version').notNull().default(writeRetainedV1({}).schemaVersion),
    /** Stable capability call id. */
    callId: text('call_id').primaryKey().notNull(),
    /** Workspace owner, or null for a Server-owned row in Core. */
    workspaceId: text('workspace_id'),
    /** Thread lineage when available. */
    threadId: text('thread_id'),
    /** Turn lineage when available. */
    turnId: text('turn_id'),
    /** Item lineage when available. */
    itemId: text('item_id'),
    /** Agent lineage when available. */
    agentId: text('agent_id'),
    /** AgentSession lineage when available. */
    launchId: text('launch_id'),
    /** Agent Environment Package snapshot that authorized the call. */
    packageSnapshotId: text('package_snapshot_id'),
    /** Schema snapshot used to validate a schema-bound call. */
    schemaSnapshotId: text('schema_snapshot_id'),
    /** Product-safe runtime origin correlation reference. */
    runtimeOriginRef: text('runtime_origin_ref'),
    /** Product-safe runtime cache-lineage correlation reference. */
    runtimeCacheLineageRef: text('runtime_cache_lineage_ref'),
    /** Request id used for idempotency when available. */
    requestId: text('request_id'),
    /** The original Administration Tool position in this Turn, absent on unrelated calls. */
    stepOrdinal: integer('step_ordinal'),
    /** Private digest of the validated invocation before proposal preparation. */
    invocationInputHash: text('invocation_input_hash'),
    /** Workspace data source ids touched by the call. */
    sourceIdsJson: text('source_ids_json').notNull().default('[]'),
    /** Product capability id. */
    capabilityId: text('capability_id').notNull(),
    /** Capability family. */
    family: text('family').$type<CapabilityCallFamily>().notNull(),
    /** Gateway operation. */
    operation: text('operation').notNull(),
    /** Current durable call status. */
    status: text('status').$type<CapabilityCallLedgerStatus>().notNull(),
    /** Redacted summary. */
    summary: text('summary'),
    /** Redacted provider reference. */
    providerRef: text('provider_ref'),
    /** Redacted service reference. */
    serviceRef: text('service_ref'),
    /** Redaction class applied by the producer. */
    redactionClass: text('redaction_class').notNull(),
    /** Stable error code for terminal failures. */
    errorCode: text('error_code'),
    /** Call start timestamp. */
    startedAt: text('started_at'),
    /** Terminal timestamp. */
    completedAt: text('completed_at'),
    /** Pre-adapter system-prompt digest; present only on gateway-entry llm rows. */
    systemPromptDigest: text('system_prompt_digest'),
    extensionsJson: text('extensions_json'),
  },
  (table) => [
    uniqueIndex('capability_calls_idempotency_idx').on(
      table.workspaceId,
      table.requestId,
      table.family,
      table.operation
    ),
    uniqueIndex('capability_calls_turn_step_idx')
      .on(table.workspaceId, table.turnId, table.stepOrdinal)
      .where(sql`${table.stepOrdinal} IS NOT NULL`),
    check(
      'capability_calls_invocation_check',
      sql`(${table.stepOrdinal} IS NULL AND ${table.invocationInputHash} IS NULL) OR (
        typeof(${table.stepOrdinal}) = 'integer' AND ${table.stepOrdinal} BETWEEN 1 AND 9007199254740991
        AND typeof(${table.invocationInputHash}) = 'text'
        AND length(${table.invocationInputHash}) = 71
        AND length(CAST(${table.invocationInputHash} AS BLOB)) = 71
        AND substr(${table.invocationInputHash}, 1, 7) = 'sha256:'
        AND substr(${table.invocationInputHash}, 8) NOT GLOB '*[^0-9a-f]*'
        AND ${table.schemaVersion} = 1 AND ${table.family} = 'workspace'
        AND ${table.capabilityId} = 'administration.configuration.propose'
        AND ${table.operation} = ${table.capabilityId}
        AND ${table.threadId} IS NOT NULL AND ${table.turnId} IS NOT NULL
        AND ${table.requestId} IS NOT NULL AND ${table.itemId} IS NOT NULL
      )`
    ),
    index('capability_calls_workspace_idx').on(table.workspaceId, table.status, table.startedAt),
    // Current raw accounting and ordered MCP binding reads stay within the exact Turn/family.
    index('capability_calls_turn_family_idx').on(
      table.workspaceId,
      table.threadId,
      table.turnId,
      table.family,
      table.startedAt,
      table.callId
    ),
    check(
      'capability_calls_system_prompt_digest_check',
      sql`${table.systemPromptDigest} IS NULL OR ${table.family} = 'llm'`
    ),
  ]
);

/** Durable workspace-scoped usage rows linked to capability calls. */
export const usageRecords = sqliteTable(
  'usage_records',
  {
    /** Independent retained-record format marker. */
    schemaVersion: integer('schema_version').notNull().default(writeRetainedV1({}).schemaVersion),
    /** Stable usage record id. */
    usageId: text('usage_id').primaryKey().notNull(),
    /** Workspace owner, or null for a Server-owned row in Core. */
    workspaceId: text('workspace_id'),
    /** Thread lineage when available. */
    threadId: text('thread_id'),
    /** Turn lineage when available. */
    turnId: text('turn_id'),
    /** Item lineage when available. */
    itemId: text('item_id'),
    /** Linked capability call id. */
    capabilityCallId: text('capability_call_id'),
    /** Request id when available. */
    requestId: text('request_id'),
    /** Agent lineage when available. */
    agentId: text('agent_id'),
    /** AgentSession lineage when available. */
    launchId: text('launch_id'),
    /** Immutable responsible-user attribution for this measurement. */
    responsibleUserId: text('responsible_user_id'),
    /** Workspace data source ids attributed to this measurement. */
    sourceIdsJson: text('source_ids_json').notNull().default('[]'),
    /** Usage category. */
    category: text('category').notNull(),
    /** Usage unit. */
    unit: text('unit').notNull(),
    /** Measured quantity. */
    quantity: real('quantity').notNull(),
    /** Model id for LLM usage. */
    modelId: text('model_id'),
    /** Resolved provider-native model; null preserves unknown historical facts. */
    providerModel: text('provider_model'),
    /** Provider reference. */
    providerRef: text('provider_ref'),
    /** Measurement source. */
    source: text('source'),
    /** Usage recording timestamp. */
    recordedAt: text('recorded_at').notNull(),
  },
  (table) => [
    index('usage_records_workspace_idx').on(table.workspaceId, table.category, table.recordedAt),
    index('usage_records_capability_call_idx').on(table.capabilityCallId),
  ]
);
