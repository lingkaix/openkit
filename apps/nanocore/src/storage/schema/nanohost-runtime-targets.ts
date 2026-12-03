import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';

/** Mirrors the Native NanoHost baseline for target identity, readiness, capacity and Epoch fencing. */
export const nanohostRuntimeTargets = sqliteTable('nanohost_runtime_targets', {
  /** Stable configured scheduler target id. */
  targetId: text('target_id').primaryKey().notNull(),
  /** Configured NanoHost IntegrationIdentity id. */
  identityId: text('identity_id').notNull(),
  /** Deployment binding for the configured NanoHost. */
  deploymentId: text('deployment_id').notNull(),
  /** Monotonic authoritative transport connection generation. */
  connectionGeneration: integer('connection_generation').notNull(),
  /** Highest transport generation permanently closed to readiness. */
  closedThroughGeneration: integer('closed_through_generation').default(0).notNull(),
  /** Whether the predecessor connection is fenced. */
  predecessorFenced: integer('predecessor_fenced', { mode: 'boolean' }).notNull(),
  /** Whether the current generation reports ready admission. */
  ready: integer('ready', { mode: 'boolean' }).notNull(),
  /** Whether the current generation proved a fresh empty Runtime Epoch. */
  freshEmpty: integer('fresh_empty', { mode: 'boolean' }).notNull(),
  /** Current authenticated physical-incarnation witness; null while non-ready. */
  physicalEpoch: text('physical_epoch'),
  /** Timestamp of the current readiness observation. */
  observedAt: text('observed_at').notNull(),
  /** Configured Sandbox capacity; the Native owner checks the held count at admission. */
  slotCount: integer('slot_count').notNull(),
  /** Last accepted fresh-empty readiness boundary, retained across connection close. */
  lastFreshReadyAt: text('last_fresh_ready_at'),
  /** Retained Vault fence for the original target and Host Epoch. */
  vaultEpochFenceJson: text('vault_epoch_fence_json'),
});
