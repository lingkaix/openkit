import {
  ProviderSubscriptionAccountSlotIdSchema,
  type SubscriptionProviderId,
  SubscriptionProviderIdSchema,
} from '@openkit/config-schema';
import type { ConfigSqlHandle } from '../config/config-spine-contract.js';
import { OperationError } from '../operation-error-core.js';
import type {
  ProviderSubscriptionAccountPair,
  ProviderSubscriptionAccountStatus,
} from './provider-subscription-account-record.js';

/** Operational subscription account observation stored in C SQLite (S2 §4.7; no vault_reference_id copy). */
export interface SubscriptionAccountObservationRow {
  readonly subscriptionProviderId: SubscriptionProviderId;
  readonly accountSlotId: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly status: ProviderSubscriptionAccountStatus;
  readonly accountLabel: string | null;
  readonly planLabel: string | null;
  readonly message: string | null;
}

/** DDL for `provider_subscription_accounts` operational observation table in C (`core.sqlite`). */
export const PROVIDER_SUBSCRIPTION_ACCOUNTS_DDL = `CREATE TABLE IF NOT EXISTS provider_subscription_accounts (
  provider_id TEXT NOT NULL CHECK (provider_id IN ('openai-codex', 'xai')),
  slot_id TEXT NOT NULL CHECK (length(slot_id) > 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('logged_out', 'pending', 'logged_in', 'unavailable', 'error')),
  account_label TEXT,
  plan_label TEXT,
  message TEXT,
  schema_version INTEGER NOT NULL CHECK (schema_version = 1),
  extensions_json TEXT,
  PRIMARY KEY (provider_id, slot_id),
  CHECK ((status IN ('unavailable', 'error') AND message IS NOT NULL AND length(message) > 0)
      OR (status NOT IN ('unavailable', 'error') AND message IS NULL))
)`;

export function ensureProviderSubscriptionAccountsSchema(tx: ConfigSqlHandle): void {
  tx.run(PROVIDER_SUBSCRIPTION_ACCOUNTS_DDL);
}

/**
 * Upserts an operational observation (refresh, login status, error) in C SQLite.
 * Never mints a standing `config_revisions` entry (S2 §4.7).
 */
export function upsertSubscriptionAccountObservationInTx(
  tx: ConfigSqlHandle,
  input: {
    readonly pair: ProviderSubscriptionAccountPair;
    readonly nowIso: string;
    readonly status: ProviderSubscriptionAccountStatus;
    readonly accountLabel?: string | null | undefined;
    readonly planLabel?: string | null | undefined;
    readonly message?: string | null | undefined;
  }
): SubscriptionAccountObservationRow {
  const providerId = SubscriptionProviderIdSchema.parse(input.pair.subscriptionProviderId);
  const slotId = ProviderSubscriptionAccountSlotIdSchema.parse(input.pair.accountSlotId);
  const needsMessage = input.status === 'unavailable' || input.status === 'error';
  if (needsMessage && (!input.message || input.message.length === 0)) {
    throw new OperationError(
      'invalid_request',
      `Subscription account status "${input.status}" requires a safe non-empty message.`,
      400
    );
  }
  if (!needsMessage && input.message !== undefined && input.message !== null) {
    throw new OperationError(
      'invalid_request',
      `Subscription account status "${input.status}" must not carry a message.`,
      400
    );
  }
  const existing = readSubscriptionAccountObservationInTx(tx, {
    subscriptionProviderId: providerId,
    accountSlotId: slotId,
  });
  const createdAt = existing?.createdAt ?? input.nowIso;
  tx.run(
    `INSERT INTO provider_subscription_accounts (
       provider_id, slot_id, created_at, updated_at, status, account_label, plan_label, message, schema_version, extensions_json
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, NULL)
     ON CONFLICT (provider_id, slot_id) DO UPDATE SET
       updated_at = excluded.updated_at,
       status = excluded.status,
       account_label = excluded.account_label,
       plan_label = excluded.plan_label,
       message = excluded.message`,
    providerId,
    slotId,
    createdAt,
    input.nowIso,
    input.status,
    input.accountLabel ?? null,
    input.planLabel ?? null,
    needsMessage ? input.message! : null
  );
  return {
    subscriptionProviderId: providerId,
    accountSlotId: slotId,
    createdAt,
    updatedAt: input.nowIso,
    status: input.status,
    accountLabel: input.accountLabel ?? null,
    planLabel: input.planLabel ?? null,
    message: needsMessage ? input.message! : null,
  };
}

/** Reads one operational subscription account observation from C SQLite. */
export function readSubscriptionAccountObservationInTx(
  tx: ConfigSqlHandle,
  pair: ProviderSubscriptionAccountPair
): SubscriptionAccountObservationRow | null {
  const row = tx.get<Record<string, unknown>>(
    `SELECT * FROM provider_subscription_accounts WHERE provider_id = ? AND slot_id = ?`,
    pair.subscriptionProviderId,
    pair.accountSlotId
  );
  if (!row) return null;
  return {
    subscriptionProviderId: row.provider_id as SubscriptionProviderId,
    accountSlotId: String(row.slot_id),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    status: row.status as ProviderSubscriptionAccountStatus,
    accountLabel: row.account_label === null ? null : String(row.account_label),
    planLabel: row.plan_label === null ? null : String(row.plan_label),
    message: row.message === null ? null : String(row.message),
  };
}

/**
 * Resolves the sole live Vault credential reference for a subscription pair from active Vault
 * references (S2 §4.7): historical revoked references never select it, and a binding conflict
 * (>1 active reference for the same pair) fails closed with `subscription_binding_conflict`.
 */
export function resolveActiveSubscriptionVaultBinding(args: {
  readonly pair: ProviderSubscriptionAccountPair;
  readonly activeReferences: readonly {
    readonly referenceId: string;
    readonly status: 'active' | 'revoked';
    readonly subscriptionProviderId: SubscriptionProviderId | null;
    readonly accountSlotId: string | null;
  }[];
}):
  | { readonly status: 'bound'; readonly referenceId: string }
  | { readonly status: 'unbound' }
  | { readonly status: 'conflict'; readonly referenceIds: readonly string[] } {
  const matches = args.activeReferences.filter(
    (ref) =>
      ref.status === 'active' &&
      ref.subscriptionProviderId === args.pair.subscriptionProviderId &&
      ref.accountSlotId === args.pair.accountSlotId
  );
  if (matches.length === 0) return { status: 'unbound' };
  if (matches.length === 1) return { status: 'bound', referenceId: matches[0]!.referenceId };
  return { status: 'conflict', referenceIds: matches.map((m) => m.referenceId) };
}
