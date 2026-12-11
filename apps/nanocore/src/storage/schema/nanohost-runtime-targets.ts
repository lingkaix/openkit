import { sql } from 'drizzle-orm';
import { check, integer, primaryKey, sqliteTable, text } from 'drizzle-orm/sqlite-core';

/** Durable configured NanoHost identity, readiness, and fixed-slot declaration. */
const nanohostRuntimeTargets = sqliteTable('nanohost_runtime_targets', {
  /** Stable configured scheduler target id. */
  targetId: text('target_id').primaryKey().notNull(),
  /** Configured NanoHost IntegrationIdentity id. */
  identityId: text('identity_id').notNull(),
  /** Deployment binding for the configured NanoHost. */
  deploymentId: text('deployment_id').notNull(),
  /** Monotonic authoritative transport connection generation. */
  connectionGeneration: integer('connection_generation').notNull(),
  /** Whether the predecessor connection is fenced. */
  predecessorFenced: integer('predecessor_fenced', { mode: 'boolean' }).notNull(),
  /** Whether the current generation reports ready admission. */
  ready: integer('ready', { mode: 'boolean' }).notNull(),
  /** Whether the current generation proved a fresh empty Runtime Epoch. */
  freshEmpty: integer('fresh_empty', { mode: 'boolean' }).notNull(),
  /** Current authenticated physical-incarnation witness; null while non-ready. */
  physicalEpoch: text('physical_epoch'),
  /** First authenticated Host receipt store identity, retained across reconnects. */
  receiptStoreId: text('receipt_store_id'),
  /** Timestamp of the current readiness observation. */
  observedAt: text('observed_at').notNull(),
  /** Fixed V1 worker-slot declaration; scheduler rows own capacity. */
  slotCount: integer('slot_count').notNull(),
  /** Last accepted fresh-empty readiness boundary, retained across connection close. */
  lastFreshReadyAt: text('last_fresh_ready_at'),
  /** Authoritative Host lifecycle state (Online, Unreachable, Fenced). */
  lifecycleState: text('lifecycle_state')
    .$type<'Online' | 'Unreachable' | 'Fenced'>()
    .notNull()
    .default('Unreachable'),
  /** Whether P1 reattach inventory reconciliation is pending after Core boot. */
  reattachPending: integer('reattach_pending', { mode: 'boolean' }).notNull().default(false),
});

/** Native Host closure and successor qualification for one physical Epoch of the target. */
export const nanohostPhysicalEpochs = sqliteTable(
  'nanohost_physical_epochs',
  {
    deploymentId: text('deployment_id').notNull(),
    runtimeTargetId: text('runtime_target_id')
      .notNull()
      .references(() => nanohostRuntimeTargets.targetId, { onDelete: 'cascade' }),
    physicalEpoch: text('physical_epoch').notNull(),
    closedUpToGeneration: integer('closed_up_to_generation').notNull().default(0),
    fencedByEpoch: text('fenced_by_epoch'),
    fenceProofRef: text('fence_proof_ref'),
  },
  (table) => [
    primaryKey({ columns: [table.deploymentId, table.runtimeTargetId, table.physicalEpoch] }),
    check(
      'nanohost_epoch_safe_generation',
      sql`${table.closedUpToGeneration} BETWEEN 0 AND 9007199254740991`
    ),
    check(
      'nanohost_epoch_successor_pair',
      sql`(${table.fencedByEpoch} IS NULL AND ${table.fenceProofRef} IS NULL) OR (${table.fencedByEpoch} IS NOT NULL AND ${table.fencedByEpoch} <> ${table.physicalEpoch} AND ${table.fenceProofRef} IS NOT NULL)`
    ),
  ]
);
