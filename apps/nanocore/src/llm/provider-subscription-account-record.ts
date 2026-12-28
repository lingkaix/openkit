import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { TextDecoder, toUSVString } from 'node:util';
import type { SubscriptionProviderId } from '@openkit/config-schema';
import { isRecord } from '@openkit/protocol';
import type { KnownServerSecret, VaultReferenceInventoryEntry } from '../vault/vault-backend.js';

/** Maximum accepted durable account record size in bytes. */
export const MAX_ACCOUNT_RECORD_BYTES = 16_384;

/** Maximum accepted operator and provider label size in UTF-8 bytes. */
export const MAX_LABEL_BYTES = 256;

/** Maximum accepted sanitized status message size in UTF-8 bytes. */
export const MAX_MESSAGE_BYTES = 1_024;

/** Safe internal Vault reference identifier syntax. */
export const VAULT_REFERENCE_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

/** Durable account lifecycle states. */
export type ProviderSubscriptionAccountStatus =
  | 'logged_out'
  | 'pending'
  | 'logged_in'
  | 'unavailable'
  | 'error';

/** Stable provider and account-slot identity. */
export interface ProviderSubscriptionAccountPair {
  /** Internally supported subscription provider. */
  readonly subscriptionProviderId: SubscriptionProviderId;
  /** Provider-scoped account slot identifier. */
  readonly accountSlotId: string;
}

/** Optional Codex account controls; absence means on, on and off respectively. */
export interface CodexSubscriptionSettings {
  readonly codexAutoUseWeeklyReset?: boolean | undefined;
  readonly codexAutoUseExpiringReset?: boolean | undefined;
  readonly codexUseCredits?: boolean | undefined;
}

/** Exact version-1 durable provider-subscription account record. */
export interface ProviderSubscriptionAccountRecord
  extends ProviderSubscriptionAccountPair,
    CodexSubscriptionSettings {
  /** Durable format discriminator. */
  readonly schemaVersion: 1;
  /** Immutable account creation timestamp. */
  readonly createdAt: string;
  /** Monotonic latest account projection timestamp. */
  readonly updatedAt: string;
  /** Optional operator-supplied display name. */
  readonly displayName?: string;
  /** Optional internal Vault reference binding. */
  readonly vaultReferenceId?: string;
  /** Optional safe provider-derived account label. */
  readonly accountLabel?: string;
  /** Optional safe provider-derived plan label. */
  readonly planLabel?: string;
  /** Sanitized lifecycle projection. */
  readonly status: ProviderSubscriptionAccountStatus;
  /** Required only for unavailable and error projections. */
  readonly message?: string;
}

/** Strict persistence error raised when a durable subscription account file is unsafe or invalid. */
export class ProviderSubscriptionAccountRecordError extends Error {
  public constructor(
    message = 'Provider subscription persistence failed.',
    options?: ErrorOptions
  ) {
    super(message, options);
    this.name = 'ProviderSubscriptionAccountRecordError';
  }
}

/** Returns the exact managed accounts directory for one provider. */
export function subscriptionAccountsDirectory(
  dataRoot: string,
  providerId: SubscriptionProviderId
): string {
  return join(dataRoot, 'server', 'files', 'provider-subscriptions', providerId, 'accounts');
}

/** Returns the exact managed account directory for one provider-slot pair. */
export function subscriptionAccountDirectory(
  dataRoot: string,
  pair: ProviderSubscriptionAccountPair
): string {
  return join(
    subscriptionAccountsDirectory(dataRoot, pair.subscriptionProviderId),
    pair.accountSlotId
  );
}

/** Returns a filesystem stat or null for exact absence without following symlinks. */
export function lstatAccountPathOrNull(path: string): ReturnType<typeof lstatSync> | null {
  try {
    return lstatSync(path);
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') {
      return null;
    }
    throw new ProviderSubscriptionAccountRecordError('Provider subscription persistence failed.', {
      cause: error,
    });
  }
}

/** Rejects a symbolic-link or non-directory component in any present managed ancestor. */
export function assertSafeSubscriptionAccountAncestors(dataRoot: string, target: string): void {
  const relative = target.slice(dataRoot.length + 1).split('/');
  let current = dataRoot;
  for (const component of relative.slice(0, -1)) {
    current = join(current, component);
    const stat = lstatAccountPathOrNull(current);
    if (stat && (!stat.isDirectory() || stat.isSymbolicLink())) {
      throw new ProviderSubscriptionAccountRecordError();
    }
  }
}

/** Checks whether optional Vault inventory pair metadata equals one exact pair. */
export function sameSubscriptionAccountPair(
  candidate: VaultReferenceInventoryEntry['providerSubscriptionAccount'],
  pair: ProviderSubscriptionAccountPair
): boolean {
  return (
    candidate?.subscriptionProviderId === pair.subscriptionProviderId &&
    candidate.accountSlotId === pair.accountSlotId
  );
}

/**
 * Says why the Gateway cannot use an account, from its operational observation and from what a use
 * of each active Vault secret would get, or null when it can.
 *
 * The live `(provider_id, slot_id)` pair on `vault_references` alone selects the credential
 * (S2 §4.7); a missing observation row never grants access and a conflicting pair fails closed.
 */
export function classifyProviderSubscriptionAccountPair(
  record: Pick<
    ProviderSubscriptionAccountRecord,
    'subscriptionProviderId' | 'accountSlotId'
  > | null,
  known: ReadonlyMap<string, KnownServerSecret>,
  pair: ProviderSubscriptionAccountPair
):
  | null
  | 'subscription_account_absent'
  | 'subscription_account_logged_out'
  | 'subscription_account_integrity_unavailable'
  | 'subscription_vault_unavailable' {
  const matches = [...known.values()].filter(({ account }) =>
    sameSubscriptionAccountPair(account, pair)
  );
  if (matches.length > 1) return 'subscription_account_integrity_unavailable';
  if (!record) {
    return matches.length > 0
      ? 'subscription_account_integrity_unavailable'
      : 'subscription_account_absent';
  }
  if (matches.length === 0) return 'subscription_account_logged_out';
  return matches[0]?.refusal === null ? null : 'subscription_account_integrity_unavailable';
}

/**
 * Legacy v1 `account.json` reader retained strictly for stopped one-time a1 conversion.
 * Live runtime and whole-deployment restore read C SQLite `provider_subscription_accounts` instead.
 */
export function readProviderSubscriptionAccountRecordFromDisk(
  dataRoot: string,
  pair: ProviderSubscriptionAccountPair
): ProviderSubscriptionAccountRecord | null {
  const directory = subscriptionAccountDirectory(dataRoot, pair);
  assertSafeSubscriptionAccountAncestors(dataRoot, directory);
  const stat = lstatAccountPathOrNull(directory);
  if (!stat) {
    return null;
  }
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new ProviderSubscriptionAccountRecordError();
  }
  return requireProviderSubscriptionAccountRecordFromDisk(dataRoot, pair);
}

/** Reads and strictly parses one present account directory on disk. */
export function requireProviderSubscriptionAccountRecordFromDisk(
  dataRoot: string,
  pair: ProviderSubscriptionAccountPair
): ProviderSubscriptionAccountRecord {
  const directory = subscriptionAccountDirectory(dataRoot, pair);
  const names = readdirSync(directory).sort();
  if (names.length !== 1 || names[0] !== 'account.json') {
    throw new ProviderSubscriptionAccountRecordError();
  }

  const path = join(directory, 'account.json');
  const stat = lstatAccountPathOrNull(path);
  if (!stat?.isFile() || stat.isSymbolicLink() || stat.size > MAX_ACCOUNT_RECORD_BYTES) {
    throw new ProviderSubscriptionAccountRecordError();
  }
  const bytes = readFileSync(path);
  if (bytes.byteLength > MAX_ACCOUNT_RECORD_BYTES) {
    throw new ProviderSubscriptionAccountRecordError();
  }

  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch (cause) {
    throw new ProviderSubscriptionAccountRecordError('Provider subscription persistence failed.', {
      cause,
    });
  }
  return parseProviderSubscriptionAccountRecord(value, pair);
}

/** Validates one strict version-1 durable subscription account record. */
export function parseProviderSubscriptionAccountRecord(
  value: unknown,
  pair: ProviderSubscriptionAccountPair
): ProviderSubscriptionAccountRecord {
  if (!isRecord(value)) {
    throw new ProviderSubscriptionAccountRecordError();
  }

  const status = value.status;
  if (
    !['logged_out', 'pending', 'logged_in', 'unavailable', 'error'].includes(
      typeof status === 'string' ? status : ''
    )
  ) {
    throw new ProviderSubscriptionAccountRecordError();
  }
  const requiresMessage = status === 'unavailable' || status === 'error';
  const allowed = [
    'accountLabel',
    'accountSlotId',
    'codexAutoUseWeeklyReset',
    'codexAutoUseExpiringReset',
    'codexUseCredits',
    'createdAt',
    'displayName',
    'planLabel',
    'schemaVersion',
    'status',
    'subscriptionProviderId',
    'updatedAt',
    'vaultReferenceId',
    ...(requiresMessage ? ['message'] : []),
  ];
  const required = [
    'accountSlotId',
    'createdAt',
    'schemaVersion',
    'status',
    'subscriptionProviderId',
    'updatedAt',
    ...(requiresMessage ? ['message'] : []),
  ];
  if (!hasOnlyKeys(value, allowed) || !required.every((key) => key in value)) {
    throw new ProviderSubscriptionAccountRecordError();
  }
  if (
    value.schemaVersion !== 1 ||
    value.subscriptionProviderId !== pair.subscriptionProviderId ||
    value.accountSlotId !== pair.accountSlotId ||
    typeof value.createdAt !== 'string' ||
    typeof value.updatedAt !== 'string' ||
    !isCanonicalTimestamp(value.createdAt) ||
    !isCanonicalTimestamp(value.updatedAt) ||
    value.updatedAt < value.createdAt
  ) {
    throw new ProviderSubscriptionAccountRecordError();
  }

  for (const key of [
    'codexAutoUseWeeklyReset',
    'codexAutoUseExpiringReset',
    'codexUseCredits',
  ] as const) {
    if (
      value[key] !== undefined &&
      (pair.subscriptionProviderId !== 'openai-codex' || typeof value[key] !== 'boolean')
    ) {
      throw new ProviderSubscriptionAccountRecordError();
    }
  }
  validateOptionalRecordLabel(value.displayName);
  validateOptionalRecordLabel(value.accountLabel);
  validateOptionalRecordLabel(value.planLabel);
  if (
    value.vaultReferenceId !== undefined &&
    (typeof value.vaultReferenceId !== 'string' ||
      !VAULT_REFERENCE_ID_PATTERN.test(value.vaultReferenceId))
  ) {
    throw new ProviderSubscriptionAccountRecordError();
  }
  if (
    requiresMessage &&
    (typeof value.message !== 'string' ||
      validateRecordLabel(value.message, MAX_MESSAGE_BYTES) !== value.message)
  ) {
    throw new ProviderSubscriptionAccountRecordError();
  }

  return value as unknown as ProviderSubscriptionAccountRecord;
}

function validateOptionalRecordLabel(value: unknown): string | undefined {
  return value === undefined ? undefined : validateRecordLabel(value, MAX_LABEL_BYTES);
}

function validateRecordLabel(value: unknown, maximumBytes: number): string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    toUSVString(value) !== value ||
    Buffer.byteLength(value, 'utf8') > maximumBytes
  ) {
    throw new ProviderSubscriptionAccountRecordError();
  }
  return value;
}

function isCanonicalTimestamp(value: string): boolean {
  try {
    return new Date(value).toISOString() === value && value.endsWith('Z');
  } catch {
    return false;
  }
}

function hasOnlyKeys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  const allowedKeys = new Set(allowed);
  return Object.keys(value).every((key) => allowedKeys.has(key));
}
