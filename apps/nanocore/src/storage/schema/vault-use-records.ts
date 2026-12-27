import { sql } from 'drizzle-orm';
import { check, index, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';

/** Durable vault use ownership scopes. */
export type VaultUseOwnerScope = 'server' | 'workspace' | 'user';

/** Durable vault use resolution paths. */
export type VaultUseResolvingPath = 'grant' | 'admin' | 'provider' | 'person';

/** Durable vault use outcomes. */
export type VaultUseOutcome = 'succeeded' | 'failed' | 'denied';

/**
 * Non-secret vault use metadata.
 */
export const vaultUseRecords = sqliteTable(
  'vault_use_records',
  {
    /** Stable vault use id. */
    useId: text('use_id').primaryKey().notNull(),
    /** Scope that owns this use record. */
    ownerScope: text('owner_scope').$type<VaultUseOwnerScope>().notNull(),
    /** Workspace id when the owner scope is workspace. */
    workspaceId: text('workspace_id'),
    /** Vault reference used or attempted. */
    vaultReferenceId: text('vault_reference_id').notNull(),
    /** Secret material version resolved when known. */
    materialVersion: integer('material_version'),
    /** Path that triggered resolution. */
    resolvingPath: text('resolving_path').$type<VaultUseResolvingPath>().notNull(),
    /** Vault grant id when grant-based. */
    grantId: text('grant_id'),
    /** launch ID when available. */
    launchId: text('launch_id'),
    /** Capability call id when available. */
    capabilityCallId: text('capability_call_id'),
    /** Resolution outcome. */
    outcome: text('outcome').$type<VaultUseOutcome>().notNull(),
    /** Failure code for failed or denied use. */
    failureCode: text('failure_code'),
    /** Linked audit event id when available. */
    auditEventId: text('audit_event_id'),
    /** ISO timestamp when use was attempted. */
    usedAt: text('used_at').notNull(),
    /** ISO timestamp when emergency withdrawal requested stopping this holder; preserved when holder_ended_at is proved. */
    stopRequestedAt: text('stop_requested_at'),
    consumerWorkspaceId: text('consumer_workspace_id'),
    shareId: text('share_id'),
    field: text('field'),
    injectionPath: text('injection_path'),
    target: text('target'),
    connectionId: text('connection_id'),
    holderKind: text('holder_kind', { enum: ['worker', 'program'] }),
    holderId: text('holder_id'),
    holderPlaceJson: text('holder_place_json'),
    deliveredAt: text('delivered_at'),
    deliveryProofJson: text('delivery_proof_json'),
    valueExpiresAt: text('value_expires_at'),
    holderEndedAt: text('holder_ended_at'),
    holderEndProof: text('holder_end_proof'),
  },
  (table) => [
    check(
      'use_records_resolving_path',
      sql`${table.resolvingPath} IN ('grant', 'admin', 'provider', 'person')`
    ),
    check('use_records_holder_kind', sql`${table.holderKind} IN ('worker', 'program')`),
    check(
      'use_records_stop_request',
      sql`${table.stopRequestedAt} IS NULL OR length(${table.stopRequestedAt}) > 0`
    ),
    check(
      'use_records_holderPlace_json',
      sql`${table.holderPlaceJson} IS NULL OR json_valid(${table.holderPlaceJson})`
    ),
    check(
      'use_records_deliveryProof_json',
      sql`${table.deliveryProofJson} IS NULL OR json_valid(${table.deliveryProofJson})`
    ),
    index('vault_use_records_owner_idx').on(table.ownerScope, table.workspaceId, table.outcome),
    index('vault_use_records_reference_idx').on(
      table.vaultReferenceId,
      table.materialVersion,
      table.outcome
    ),
    index('vault_use_records_actor_idx').on(table.launchId, table.capabilityCallId),
    index('vault_use_records_open_stop_wish_idx')
      .on(table.launchId)
      .where(sql`${table.stopRequestedAt} IS NOT NULL AND ${table.holderEndedAt} IS NULL`),
  ]
);
