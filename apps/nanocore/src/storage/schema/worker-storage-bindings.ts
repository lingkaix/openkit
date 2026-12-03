import { writeRetainedV1 } from '@openkit/protocol';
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

/** Closed lifecycle states for one private retained Worker storage association. */
export type WorkerStorageBindingState =
  | 'idle'
  | 'reserved'
  | 'attached'
  | 'unknown'
  | 'purge-pending'
  | 'purged';

/** Core-owned retained Worker storage associations. */
export const workerStorageBindings = sqliteTable(
  'worker_storage_bindings',
  {
    /** Retained JSON payload format; native DDL versions scalar columns separately. */
    schemaVersion: integer('schema_version').notNull().default(writeRetainedV1({}).schemaVersion),
    /** Opaque association identity shared with one configured NanoHost. */
    storageRef: text('storage_ref').primaryKey().notNull(),
    /** Immutable Sandbox identity shared by every placement of this association. */
    sandboxId: text('sandbox_id').notNull(),
    /** Configured NanoHost RuntimeTarget that owns physical effects. */
    runtimeTargetId: text('runtime_target_id').notNull(),
    /** Configured deployment boundary for the RuntimeTarget. */
    deploymentId: text('deployment_id').notNull(),
    /** Exact owning Workspace. */
    workspaceId: text('workspace_id').notNull(),
    /** Opaque digest of the host-visible scope identity. */
    scopeDigest: text('scope_digest').notNull(),
    /** Canonical digest of the admitted immutable image storage layout. */
    layoutDigest: text('layout_digest').notNull(),
    /** Optional image-declared compatible storage family. */
    layoutFamily: text('layout_family'),
    /** Optional image-declared compatible storage version. */
    layoutVersion: text('layout_version'),
    /** OCI platform operating system. */
    platformOs: text('platform_os').notNull(),
    /** OCI platform architecture. */
    platformArchitecture: text('platform_architecture').notNull(),
    /** Numeric owner uid for retained targets. */
    ownerUid: integer('owner_uid').notNull(),
    /** Numeric owner gid for retained targets. */
    ownerGid: integer('owner_gid').notNull(),
    /** Image working directory used by layout admission. */
    workingDirectory: text('working_directory').notNull(),
    /** Canonical target-to-volume identities and initialization facts. */
    targetsJson: text('targets_json').notNull(),
    /** Association compare-and-set revision. */
    revision: integer('revision').notNull(),
    /** Monotonic attachment generation, including the current reservation. */
    attachmentGeneration: integer('attachment_generation').notNull(),
    /** Current lifecycle and attachment certainty. */
    state: text('state').$type<WorkerStorageBindingState>().notNull(),
    /** Exact Sandbox binding after attachment is proven. */
    currentSandboxBindingRef: text('current_sandbox_binding_ref'),
    /** Creation timestamp. */
    createdAt: text('created_at').notNull(),
    /** Last transition timestamp. */
    updatedAt: text('updated_at').notNull(),
    /** Terminal physical purge timestamp when deletion is proved. */
    purgedAt: text('purged_at'),
  },
  (table) => [
    uniqueIndex('worker_storage_bindings_sandbox_id_idx').on(table.sandboxId),
    index('worker_storage_bindings_workspace_idx').on(table.workspaceId, table.state),
    index('worker_storage_bindings_target_idx').on(table.runtimeTargetId, table.state),
    uniqueIndex('worker_storage_bindings_current_sandbox_idx').on(table.currentSandboxBindingRef),
  ]
);

/** Append-only contributor and work-slot lineage for retained Worker storage. */
export const workerStorageContributors = sqliteTable(
  'worker_storage_contributors',
  {
    /** Stable private contributor record identity. */
    contributorRef: text('contributor_ref').primaryKey().notNull(),
    /** Owning storage association. */
    storageRef: text('storage_ref').notNull(),
    /** Attachment generation that admitted this contributor. */
    attachmentGeneration: integer('attachment_generation').notNull(),
    /** Exact owning Workspace repeated for fail-closed scope reads. */
    workspaceId: text('workspace_id').notNull(),
    /** User responsible for the admitted work. */
    responsibleUserId: text('responsible_user_id').notNull(),
    /** Contributing Thread. */
    threadId: text('thread_id').notNull(),
    /** Optional contributing Goal. */
    goalId: text('goal_id'),
    /** Optional contributing Task. */
    taskId: text('task_id'),
    /** Whether the work contributes output or independently adjudicates named work. */
    purpose: text('purpose').$type<'work' | 'independent-review'>().notNull(),
    /** Stable private mutable slot used by this contributor. */
    workSlotRef: text('work_slot_ref').notNull(),
    /** Creation timestamp. */
    createdAt: text('created_at').notNull(),
  },
  (table) => [
    index('worker_storage_contributors_generation_idx').on(
      table.storageRef,
      table.attachmentGeneration
    ),
    index('worker_storage_contributors_audience_idx').on(
      table.workspaceId,
      table.responsibleUserId,
      table.threadId
    ),
    index('worker_storage_contributors_slot_idx').on(table.storageRef, table.workSlotRef),
  ]
);

/** Exact retained slot participation, independent of the Volume writer and contributor history. */
export const workerStorageParticipants = sqliteTable(
  'worker_storage_participants',
  {
    storageRef: text('storage_ref')
      .notNull()
      .references(() => workerStorageBindings.storageRef, { onDelete: 'restrict' }),
    attachmentGeneration: integer('attachment_generation').notNull(),
    agentSessionId: text('agent_session_id').notNull(),
    workspaceId: text('workspace_id').notNull(),
    threadId: text('thread_id').notNull(),
    workSlotRef: text('work_slot_ref').notNull(),
    contributorRef: text('contributor_ref')
      .notNull()
      .references(() => workerStorageContributors.contributorRef, { onDelete: 'restrict' }),
    admissionAttemptId: text('admission_attempt_id').notNull(),
    releaseProofRef: text('release_proof_ref'),
    createdAt: text('created_at').notNull(),
    schemaVersion: integer('schema_version').notNull().default(writeRetainedV1({}).schemaVersion),
  },
  (table) => [
    primaryKey({ columns: [table.storageRef, table.attachmentGeneration, table.agentSessionId] }),
    uniqueIndex('worker_storage_participants_attempt_idx').on(table.admissionAttemptId),
    uniqueIndex('worker_storage_participants_held_slot_idx')
      .on(table.storageRef, table.workSlotRef)
      .where(sql`${table.releaseProofRef} IS NULL`),
    check('worker_storage_participants_generation_check', sql`${table.attachmentGeneration} >= 1`),
  ]
);
