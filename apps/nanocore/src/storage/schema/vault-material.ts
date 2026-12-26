import { sql } from 'drizzle-orm';
import { blob, check, integer, primaryKey, sqliteTable, text } from 'drizzle-orm/sqlite-core';

const sealed = () => ({
  formatVersion: integer('format_version').notNull(),
  nonce: blob('nonce').notNull(),
  ciphertext: blob('ciphertext').notNull(),
  createdAt: text('created_at').notNull(),
});

export const vaultMaterial = sqliteTable(
  'vault_material',
  {
    referenceId: text('reference_id').primaryKey().notNull(),
    materialVersion: integer('material_version').notNull(),
    ...sealed(),
  },
  (table) => [check('positive_material_version', sql`${table.materialVersion} > 0`)]
);

export const vaultKeyCheck = sqliteTable(
  'vault_key_check',
  {
    id: integer('id').primaryKey(),
    ...sealed(),
  },
  (table) => [check('single_key_check', sql`${table.id} = 1`)]
);

export const vaultShares = sqliteTable('vault_shares', {
  shareId: text('share_id').primaryKey().notNull(),
  vaultReferenceId: text('vault_reference_id').notNull(),
  workspaceId: text('workspace_id').notNull(),
  audience: text('audience', { enum: ['own-work', 'workspace'] }).notNull(),
  workersMayHold: integer('workers_may_hold', { mode: 'boolean' }).notNull(),
  membershipId: text('membership_id').notNull(),
  createdAt: text('created_at').notNull(),
  expiresAt: text('expires_at'),
  endedAt: text('ended_at'),
  endedByJson: text('ended_by_json'),
  endedReason: text('ended_reason'),
});

export const vaultRestores = sqliteTable(
  'vault_restores',
  {
    restoreId: text('restore_id').primaryKey().notNull(),
    kind: text('kind', { enum: ['whole', 'workspace'] }).notNull(),
    workspaceId: text('workspace_id'),
    backupId: text('backup_id').notNull(),
    backupStartedAt: text('backup_started_at').notNull(),
    restoredAt: text('restored_at').notNull(),
    unreadableOwnersJson: text('unreadable_owners_json').notNull(),
    confirmedByJson: text('confirmed_by_json'),
    confirmedAt: text('confirmed_at'),
  },
  (table) => [
    check(
      'workspace_restore',
      sql`(${table.kind} = 'workspace') = (${table.workspaceId} IS NOT NULL)`
    ),
  ]
);

export const vaultUnreturnableEpochs = sqliteTable(
  'vault_unreturnable_epochs',
  {
    hostId: text('host_id').notNull(),
    physicalEpoch: text('physical_epoch').notNull(),
    restoreId: text('restore_id').notNull(),
    createdAt: text('created_at').notNull(),
  },
  (table) => [primaryKey({ columns: [table.hostId, table.physicalEpoch] })]
);
