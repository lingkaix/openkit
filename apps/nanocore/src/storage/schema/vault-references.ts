import { sql } from 'drizzle-orm';
import { check, index, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';

/** Durable vault reference ownership scopes. */
export type VaultReferenceOwnerScope = 'server' | 'user' | 'workspace';

/** Durable vault reference lifecycle statuses. */
export type VaultReferenceStatus = 'active' | 'revoked' | 'unbound';

/**
 * Non-secret vault reference metadata.
 */
export const vaultReferences = sqliteTable(
  'vault_references',
  {
    /** Stable vault reference id. */
    referenceId: text('reference_id').primaryKey().notNull(),
    /** Scope that owns this reference metadata. */
    ownerScope: text('owner_scope').$type<VaultReferenceOwnerScope>().notNull(),
    /** Workspace id when the owner scope is workspace. */
    workspaceId: text('workspace_id'),
    /** User id when the owner scope is user. */
    userId: text('user_id'),
    /** Non-secret display label. */
    displayName: text('display_name').notNull(),
    /** Non-secret secret kind, such as provider-api-key or repository-token. */
    secretKind: text('secret_kind').notNull(),
    /** Redacted backend locator, when a backend needs one. */
    backendLocator: text('backend_locator'),
    /** Reference lifecycle status. */
    status: text('status').$type<VaultReferenceStatus>().notNull(),
    /** Current secret material version known to metadata. */
    currentVersion: integer('current_version').notNull(),
    /** Explicit harness provider; all three Login fields are null for ordinary references. */
    loginProvider: text('login_provider').$type<'codex'>(),
    /** Trusted non-secret provider account equality key, never a public account selector. */
    loginAccountId: text('login_account_id'),
    /** Selection restriction on this User-owned refresh family; not revocation or health. */
    loginQuarantined: integer('login_quarantined', { mode: 'boolean' }),
    /** Bounded correlated native quota evidence; NULL means unknown, never permission. */
    loginObservationsJson: text('login_observations_json'),
    /** Retained refresh-family writer; NULL means Core is the writer, never delegated authority. */
    credentialWriterJson: text('credential_writer_json'),
    /** ISO timestamp for reference creation. */
    createdAt: text('created_at').notNull(),
    /** ISO timestamp for latest metadata update. */
    updatedAt: text('updated_at').notNull(),
    fieldsJson: text('fields_json').notNull().default('[{"id":"value","type":"concealed"}]'),
    workersMayHold: integer('workers_may_hold', { mode: 'boolean' }).notNull(),
    peopleMaySee: integer('people_may_see', { mode: 'boolean' }).notNull().default(false),
    destinationsJson: text('destinations_json'),
    expiresAt: text('expires_at'),
    creationRequestJson: text('creation_request_json'),
    createdByJson: text('created_by_json'),
    endedAt: text('ended_at'),
    endedByJson: text('ended_by_json'),
    endedReason: text('ended_reason'),
    subscriptionProviderId: text('subscription_provider_id'),
    subscriptionAccountSlotId: text('subscription_account_slot_id'),
  },
  (table) => [
    check('references_fields_json', sql`json_valid(${table.fieldsJson})`),
    check(
      'references_destinations_json',
      sql`${table.destinationsJson} IS NULL OR json_valid(${table.destinationsJson})`
    ),
    check(
      'references_createdBy_json',
      sql`${table.createdByJson} IS NULL OR json_valid(${table.createdByJson})`
    ),
    check(
      'references_endedBy_json',
      sql`${table.endedByJson} IS NULL OR json_valid(${table.endedByJson})`
    ),
    check(
      'references_ending',
      sql`(${table.endedAt} IS NULL) = (${table.endedByJson} IS NULL) AND (${table.endedAt} IS NULL) = (${table.endedReason} IS NULL)`
    ),
    index('vault_references_writer_idx')
      .on(table.referenceId)
      .where(sql`${table.credentialWriterJson} IS NOT NULL`),
    index('vault_references_owner_idx').on(
      table.ownerScope,
      table.workspaceId,
      table.userId,
      table.status
    ),
  ]
);
