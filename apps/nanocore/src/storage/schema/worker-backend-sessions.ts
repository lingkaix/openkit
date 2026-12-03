import { writeRetainedV1 } from '@openkit/protocol';
import { sql } from 'drizzle-orm';
import { check, index, integer, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';

/** Durable lifecycle states for one physical worker backend session. */
export type WorkerBackendSessionState =
  | 'materializing'
  | 'materialized'
  | 'launching'
  | 'cleanup-pending'
  | 'cleanup-failed'
  | 'physical-cleaned'
  | 'cleaned';

/** Runtime placements supported by the durable worker backend identity. */
export type WorkerBackendSessionPlacement = 'local' | 'remote';

/** Cross-database publication phase for workspace materialization handles. */
export type WorkerBackendWorkspaceHandoffState = 'pending' | 'complete';

/** Package-scoped physical worker sessions owned by execution attempts. */
export const workerBackendSessions = sqliteTable(
  'worker_backend_sessions',
  {
    /** Retained JSON payload format; native DDL versions scalar columns separately. */
    schemaVersion: integer('schema_version').notNull().default(writeRetainedV1({}).schemaVersion),
    /** execution attempt that exclusively owns this physical session. */
    attemptId: text('attempt_id').primaryKey().notNull(),
    /** Workspace lineage id. */
    workspaceId: text('workspace_id').notNull(),
    /** Thread lineage id. */
    threadId: text('thread_id').notNull(),
    /** Turn lineage id. */
    turnId: text('turn_id').notNull(),
    /** AgentSession lineage id. */
    agentSessionId: text('agent_session_id').notNull(),
    /** Agent environment package snapshot id. */
    packageSnapshotId: text('package_snapshot_id').notNull(),
    /** Physical backend family. */
    backendKind: text('backend_kind').notNull(),
    /** Stable data-root deployment that owns every physical artifact. */
    deploymentId: text('deployment_id').notNull(),
    /** Backend implementation version captured before physical effects. */
    backendVersion: text('backend_version'),
    /** Immutable worker image reference captured from the package. */
    workerImage: text('worker_image'),
    /** Local or remote backend placement. */
    placement: text('placement').$type<WorkerBackendSessionPlacement>(),
    /** Backend-native physical session id. */
    backendSessionId: text('backend_session_id').notNull(),
    /** Data-root-relative directory containing backend-private staging files. */
    stagingDirectoryRef: text('staging_directory_ref').notNull(),
    /** Optional backend-private provider identity owned by the physical session. */
    transientProviderInstanceId: text('transient_provider_instance_id'),
    /** Whether the exact workspace handle set was durably published. */
    workspaceHandoffState: text('workspace_handoff_state')
      .$type<WorkerBackendWorkspaceHandoffState>()
      .notNull(),
    /** Durable physical lifecycle state. */
    state: text('state').$type<WorkerBackendSessionState>().notNull(),
    /** Stable physical cleanup completion time, set exactly once. */
    physicalCleanedAt: text('physical_cleaned_at'),
    /** Creation timestamp. */
    createdAt: text('created_at').notNull(),
    /** Last lifecycle transition timestamp. */
    updatedAt: text('updated_at').notNull(),
    /** Configured RuntimeTarget selected by the final NanoHost cutover. */
    runtimeTargetId: text('runtime_target_id'),
    /** Immutable physical Epoch captured before the first backend effect. */
    originPhysicalEpoch: text('origin_physical_epoch').notNull(),
    /** Exact reference-or-build-result lineage written by the final cutover. */
    backendLineageJson: text('backend_lineage_json'),
    /** Durable scheduler-owned Sandbox binding for the original attempt. */
    sandboxBindingRef: text('sandbox_binding_ref'),
    /** Original worker route binding, encoded by the Native v1 owner. */
    workerRouteBindingJson: text('worker_route_binding_json'),
    /** Original worker recovery record, encoded by the Native v1 owner. */
    workerRecoveryJson: text('worker_recovery_json'),
  },
  (table) => [
    index('worker_backend_sessions_lineage_idx').on(
      table.workspaceId,
      table.threadId,
      table.turnId,
      table.agentSessionId,
      table.packageSnapshotId
    ),
    index('worker_backend_sessions_state_idx').on(table.state, table.updatedAt),
    uniqueIndex('worker_backend_sessions_package_idx').on(table.packageSnapshotId),
    uniqueIndex('worker_backend_sessions_staging_idx').on(table.stagingDirectoryRef),
    uniqueIndex('worker_backend_sessions_backend_session_idx').on(table.backendSessionId),
    uniqueIndex('worker_backend_sessions_sandbox_binding_idx')
      .on(table.sandboxBindingRef)
      .where(sql`${table.sandboxBindingRef} IS NOT NULL`),
    uniqueIndex('worker_backend_sessions_transient_provider_idx')
      .on(table.transientProviderInstanceId)
      .where(sql`${table.transientProviderInstanceId} IS NOT NULL`),
    check(
      'worker_backend_sessions_recovery_v1_check',
      sql`${table.workerRecoveryJson} IS NULL OR (json_valid(${table.workerRecoveryJson}) AND json_extract(${table.workerRecoveryJson}, '$.version') IS 1)`
    ),
    check(
      'worker_backend_sessions_route_binding_v1_check',
      sql`${table.workerRouteBindingJson} IS NULL OR (json_valid(${table.workerRouteBindingJson}) AND json_extract(${table.workerRouteBindingJson}, '$.version') IS 1)`
    ),
  ]
);
