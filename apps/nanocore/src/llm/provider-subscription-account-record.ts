import type { SubscriptionProviderId } from '@openkit/config-schema';
import type { KnownServerSecret, VaultReferenceInventoryEntry } from '../vault/vault-backend.js';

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

export class ProviderSubscriptionAccountRecordError extends Error {
  public constructor(
    message = 'Provider subscription persistence failed.',
    options?: ErrorOptions
  ) {
    super(message, options);
    this.name = 'ProviderSubscriptionAccountRecordError';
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
