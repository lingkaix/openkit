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
    loginVersion: integer('login_version'),
    loginStartedAt: text('login_started_at'),
    verifiedAccount: text('verified_account'),
    sessionExpiresAt: text('session_expires_at'),
    sessionInvalidatedAt: text('session_invalidated_at'),
    ...sealed(),
  },
  (table) => [check('positive_material_version', sql`${table.materialVersion} > 0`)]
);

export const vaultSessionFields = sqliteTable(
  'vault_session_fields',
  {
    referenceId: text('reference_id').notNull(),
    materialVersion: integer('material_version').notNull(),
    fieldId: text('field_id').notNull(),
    required: integer('required', { mode: 'boolean' }).notNull(),
    expiresAt: text('expires_at'),
  },
  (table) => [primaryKey({ columns: [table.referenceId, table.materialVersion, table.fieldId] })]
);

export const vaultKeyCheck = sqliteTable(
  'vault_key_check',
  {
    id: integer('id').primaryKey(),
    ...sealed(),
  },
  (table) => [check('single_key_check', sql`${table.id} = 1`)]
);

export const vaultShares = sqliteTable(
  'vault_shares',
  {
    shareId: text('share_id').primaryKey().notNull(),
    vaultReferenceId: text('vault_reference_id').notNull(),
    workspaceId: text('workspace_id').notNull(),
    audience: text('audience', { enum: ['own-work', 'workspace'] }).notNull(),
    workersMayHold: integer('workers_may_hold', { mode: 'boolean' }).notNull(),
    membershipId: text('membership_id').notNull(),
    createdAt: text('created_at').notNull(),
    expiresAt: text('expires_at'),
    endedAt: text('ended_at'),
    creationRequestJson: text('creation_request_json'),
    endedByJson: text('ended_by_json'),
    endedReason: text('ended_reason'),
  },
  (table) => [
    check(
      'shares_endedBy_json',
      sql`${table.endedByJson} IS NULL OR json_valid(${table.endedByJson})`
    ),
    check(
      'shares_ending',
      sql`(${table.endedAt} IS NULL) = (${table.endedByJson} IS NULL) AND (${table.endedAt} IS NULL) = (${table.endedReason} IS NULL)`
    ),
  ]
);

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
    check('restores_unreadableOwners_json', sql`json_valid(${table.unreadableOwnersJson})`),
    check(
      'restores_confirmedBy_json',
      sql`${table.confirmedByJson} IS NULL OR json_valid(${table.confirmedByJson})`
    ),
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

/** Core only. An all-null request triple identifies the version at the stopped upgrade. */
export const vaultServerRotations = sqliteTable(
  'vault_server_rotations',
  {
    referenceId: text('reference_id').notNull(),
    materialVersion: integer('material_version').notNull(),
    requestKey: text('request_key').unique(),
    inputHash: text('input_hash'),
    createdAt: text('created_at'),
  },
  (table) => [
    primaryKey({ columns: [table.referenceId, table.materialVersion] }),
    check(
      'rotation_version',
      sql`typeof(${table.materialVersion}) = 'integer' AND ${table.materialVersion} BETWEEN 2 AND 9007199254740991`
    ),
    check(
      'rotation_facts',
      sql`(${table.requestKey} IS NULL) = (${table.inputHash} IS NULL) AND (${table.requestKey} IS NULL) = (${table.createdAt} IS NULL)`
    ),
  ]
);
