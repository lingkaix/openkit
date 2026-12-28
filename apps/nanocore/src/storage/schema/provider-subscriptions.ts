import { integer, primaryKey, sqliteTable, text } from 'drizzle-orm/sqlite-core';

/**
 * Operational subscription account observations in C (`core.sqlite`, S2 §4.7).
 *
 * Replaces `server/files/provider-subscriptions/<p>/accounts/<s>/account.json`.
 * Standing preferences live in `subscription/<pair>` revisions; credential binding is selected
 * solely by the active `(provider_id, slot_id)` pair on `vault_references` (no `vault_reference_id`
 * copy here). Refreshes update this operational row without minting standing config revisions.
 */
export const providerSubscriptionAccounts = sqliteTable(
  'provider_subscription_accounts',
  {
    providerId: text('provider_id').notNull(),
    slotId: text('slot_id').notNull(),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
    status: text('status').notNull(), // 'logged_out' | 'pending' | 'logged_in' | 'unavailable' | 'error'
    accountLabel: text('account_label'),
    planLabel: text('plan_label'),
    message: text('message'),
    schemaVersion: integer('schema_version').notNull(),
    extensionsJson: text('extensions_json'),
  },
  (table) => [primaryKey({ columns: [table.providerId, table.slotId] })]
);
