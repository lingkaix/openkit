import {
  ProviderSubscriptionAccountSlotIdSchema,
  type SubscriptionProviderId,
  SubscriptionProviderIdSchema,
} from '@openkit/config-schema';
import type { ConfigSqlHandle } from '../config/config-spine-contract.js';
import { OperationError } from '../operation-error-core.js';
import {
  type ProviderSubscriptionAccountPair,
  ProviderSubscriptionAccountRecordError,
  type ProviderSubscriptionAccountStatus,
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

const OBSERVATION_STATUSES = new Set<ProviderSubscriptionAccountStatus>([
  'logged_out',
  'pending',
  'logged_in',
  'unavailable',
  'error',
]);

export function hasTable(tx: ConfigSqlHandle, name: string): boolean {
  return (
    tx.get<{ readonly ok: number }>(
      `SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?`,
      name
    )?.ok === 1
  );
}

function isCanonicalTimestamp(value: string): boolean {
  try {
    return new Date(value).toISOString() === value && value.endsWith('Z');
  } catch {
    return false;
  }
}

function parseObservationRow(row: Record<string, unknown>): SubscriptionAccountObservationRow {
  const providerParsed = SubscriptionProviderIdSchema.safeParse(row.provider_id);
  const slotParsed = ProviderSubscriptionAccountSlotIdSchema.safeParse(row.slot_id);
  const status = row.status as ProviderSubscriptionAccountStatus;
  if (
    !providerParsed.success ||
    !slotParsed.success ||
    !OBSERVATION_STATUSES.has(status) ||
    typeof row.created_at !== 'string' ||
    typeof row.updated_at !== 'string' ||
    !isCanonicalTimestamp(row.created_at) ||
    !isCanonicalTimestamp(row.updated_at) ||
    row.updated_at < row.created_at
  ) {
    throw new ProviderSubscriptionAccountRecordError();
  }
  const needsMessage = status === 'unavailable' || status === 'error';
  const message = row.message === null || row.message === undefined ? null : String(row.message);
  if (needsMessage && (!message || message.length === 0)) {
    throw new ProviderSubscriptionAccountRecordError();
  }
  if (!needsMessage && message !== null) {
    throw new ProviderSubscriptionAccountRecordError();
  }
  const accountLabel =
    row.account_label === null || row.account_label === undefined
      ? null
      : String(row.account_label);
  const planLabel =
    row.plan_label === null || row.plan_label === undefined ? null : String(row.plan_label);
  return {
    subscriptionProviderId: providerParsed.data,
    accountSlotId: slotParsed.data,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    status,
    accountLabel,
    planLabel,
    message,
  };
}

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
    readonly createdAt?: string | undefined;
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
  const createdAt = existing?.createdAt ?? input.createdAt ?? input.nowIso;
  let updatedAt = input.nowIso;
  if (existing && updatedAt < existing.updatedAt) updatedAt = existing.updatedAt;
  if (updatedAt < createdAt) updatedAt = createdAt;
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
    updatedAt,
    input.status,
    input.accountLabel ?? null,
    input.planLabel ?? null,
    needsMessage ? input.message! : null
  );
  return {
    subscriptionProviderId: providerId,
    accountSlotId: slotId,
    createdAt,
    updatedAt,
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
  if (!hasTable(tx, 'provider_subscription_accounts')) return null;
  const row = tx.get<Record<string, unknown>>(
    `SELECT * FROM provider_subscription_accounts WHERE provider_id = ? AND slot_id = ?`,
    pair.subscriptionProviderId,
    pair.accountSlotId
  );
  if (!row) return null;
  return parseObservationRow(row);
}

/** Lists operational subscription account observations from C SQLite, ordered by provider and slot. */
export function listSubscriptionAccountObservationsInTx(
  tx: ConfigSqlHandle,
  providerId?: SubscriptionProviderId
): readonly SubscriptionAccountObservationRow[] {
  if (!hasTable(tx, 'provider_subscription_accounts')) return [];
  const rows = providerId
    ? tx.all<Record<string, unknown>>(
        `SELECT * FROM provider_subscription_accounts WHERE provider_id = ? ORDER BY slot_id ASC`,
        providerId
      )
    : tx.all<Record<string, unknown>>(
        `SELECT * FROM provider_subscription_accounts ORDER BY provider_id ASC, slot_id ASC`
      );
  return rows.map(parseObservationRow);
}

/** Deletes one operational subscription account observation row from C SQLite. */
export function deleteSubscriptionAccountObservationInTx(
  tx: ConfigSqlHandle,
  pair: ProviderSubscriptionAccountPair
): boolean {
  if (!hasTable(tx, 'provider_subscription_accounts')) return false;
  return (
    tx.run(
      `DELETE FROM provider_subscription_accounts WHERE provider_id = ? AND slot_id = ?`,
      pair.subscriptionProviderId,
      pair.accountSlotId
    ).changes === 1
  );
}

/**
 * Reconciles staged `provider_subscription_accounts` observations after whole-deployment Vault
 * restore so no `logged_in` row survives when its Vault credential was ended or revoked.
 */
export function reconcileRestoredSubscriptionObservationsInTx(
  tx: ConfigSqlHandle,
  nowIso: string
): void {
  if (!hasTable(tx, 'provider_subscription_accounts')) return;
  tx.run(
    `UPDATE provider_subscription_accounts
     SET status = 'logged_out',
         message = NULL,
         updated_at = CASE WHEN updated_at < ? THEN ? ELSE updated_at END
     WHERE status = 'logged_in'
       AND NOT EXISTS (
         SELECT 1 FROM vault_references
         WHERE secret_kind = 'provider-subscription-oauth'
           AND status = 'active'
           AND subscription_provider_id = provider_subscription_accounts.provider_id
           AND subscription_account_slot_id = provider_subscription_accounts.slot_id
       )`,
    nowIso,
    nowIso
  );
}
