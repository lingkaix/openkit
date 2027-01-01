import { type SubscriptionProviderId, SubscriptionProviderIdSchema } from '@openkit/config-schema';
import type { ConfigReadSet } from '@openkit/config-schema/config-identity';
import type { ActorRef } from '@openkit/protocol';
import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import {
  type CodexSubscriptionSettings,
  type ProviderSubscriptionAccountPair,
  ProviderSubscriptionAccountRecordError,
  type ProviderSubscriptionAccountStatus,
} from './provider-subscription-account-record.js';
import {
  createSubscriptionAccountOffMain,
  deleteSubscriptionAccountOffMain,
  readAllSubscriptionAccountsOffMain,
  readSubscriptionAccountOffMain,
  type SubscriptionAccountBindingView,
  type SubscriptionAccountRuntimeRecord,
  subscriptionAccountSlotsOffMain,
  updateSubscriptionStandingOffMain,
  upsertSubscriptionObservationOffMain,
} from './provider-subscription-sql.js';

const keyOf = ({ subscriptionProviderId, accountSlotId }: ProviderSubscriptionAccountPair) =>
  `${subscriptionProviderId}/${accountSlotId}`;

/**
 * Subscription account store backed by C SQLite (`provider_subscription_accounts` operational
 * observations and `subscription/<pair>` standing revisions) through the serialized Storage Worker.
 */
export class SubscriptionAccountStore {
  readonly #dataRoot: string;
  /** Latest read or committed runtime projection per pair. Null marks an unreadable account. */
  readonly #known = new Map<string, SubscriptionAccountRuntimeRecord | null>();
  /** Providers whose slot set has been read into `#known`. */
  readonly #listed = new Set<SubscriptionProviderId>();

  constructor(dataRoot: string) {
    this.#dataRoot = dataRoot;
  }

  /** Reads every account once so synchronous readiness checks can answer off Main. */
  async load(): Promise<void> {
    for (const subscriptionProviderId of SubscriptionProviderIdSchema.options) {
      try {
        for (const accountSlotId of await this.slots(subscriptionProviderId))
          await this.read({ subscriptionProviderId, accountSlotId }).catch(() => undefined);
        this.#listed.add(subscriptionProviderId);
      } catch (error) {
        logRedactedErrorCause('subscription_accounts_unread', error);
      }
    }
  }

  /**
   * The account as Core last saw it, for synchronous readiness checks. It permits nothing: each use
   * of an account reads C SQLite again.
   *
   * @throws ProviderSubscriptionAccountRecordError when Core has not read the account.
   */
  known(pair: ProviderSubscriptionAccountPair): SubscriptionAccountRuntimeRecord | null {
    const record = this.#known.get(keyOf(pair));
    if (record) return record;
    if (record === null || !this.#listed.has(pair.subscriptionProviderId))
      throw new ProviderSubscriptionAccountRecordError();
    return null;
  }

  /** Updates the in-memory readiness projection after an atomic Vault+observation C commit. */
  noteKnown(
    record: SubscriptionAccountRuntimeRecord | null,
    pair?: ProviderSubscriptionAccountPair
  ): void {
    const key = keyOf(record ?? pair!);
    if (record) this.#known.set(key, record);
    else this.#known.delete(key);
  }

  async slots(providerId: SubscriptionProviderId): Promise<readonly string[]> {
    return subscriptionAccountSlotsOffMain(this.#dataRoot, providerId);
  }

  /** Reads one combined runtime record from C SQLite, or null when absent. */
  async read(
    pair: ProviderSubscriptionAccountPair
  ): Promise<SubscriptionAccountRuntimeRecord | null> {
    try {
      const view = await readSubscriptionAccountOffMain(this.#dataRoot, pair);
      if (view?.vaultConflict) this.#known.set(keyOf(pair), null);
      else if (view) this.#known.set(keyOf(pair), view.record);
      else this.#known.delete(keyOf(pair));
      return view?.record ?? null;
    } catch (error) {
      this.#known.set(keyOf(pair), null);
      throw error;
    }
  }

  /** Reads all combined runtime records for one provider, failing closed if any row is corrupt. */
  async readAll(
    providerId: SubscriptionProviderId
  ): Promise<readonly SubscriptionAccountRuntimeRecord[]> {
    const views = await this.readAllWithBindings(providerId);
    return views.map((view) => view.record);
  }

  /** Reads all combined records together with their active `vault_references` pair binding. */
  async readAllWithBindings(
    providerId: SubscriptionProviderId
  ): Promise<readonly SubscriptionAccountBindingView[]> {
    const views = await readAllSubscriptionAccountsOffMain(this.#dataRoot, providerId);
    for (const view of views) {
      this.#known.set(keyOf(view.record), view.vaultConflict ? null : view.record);
    }
    this.#listed.add(providerId);
    return views;
  }

  async create(input: {
    readonly pair: ProviderSubscriptionAccountPair;
    readonly expectedReadSet: ConfigReadSet;
    readonly nowIso: string;
    readonly displayName?: string | undefined;
    readonly actor?: ActorRef | undefined;
  }): Promise<SubscriptionAccountRuntimeRecord> {
    try {
      const created = await createSubscriptionAccountOffMain(this.#dataRoot, {
        subscriptionProviderId: input.pair.subscriptionProviderId,
        accountSlotId: input.pair.accountSlotId,
        expectedReadSet: input.expectedReadSet,
        nowIso: input.nowIso,
        ...(input.displayName !== undefined ? { displayName: input.displayName } : {}),
        ...(input.actor !== undefined ? { actor: input.actor } : {}),
      });
      this.#known.set(keyOf(input.pair), created);
      return created;
    } catch (error) {
      await this.read(input.pair).catch(() => undefined);
      throw error;
    }
  }

  async updateStanding(input: {
    readonly pair: ProviderSubscriptionAccountPair;
    readonly expectedReadSet: SubscriptionAccountRuntimeRecord['readSet'];
    readonly nowIso: string;
    readonly displayName?: string | undefined;
    readonly codexSettings?: CodexSubscriptionSettings | undefined;
    readonly actor?: ActorRef | undefined;
    readonly reason: string;
  }): Promise<SubscriptionAccountRuntimeRecord> {
    try {
      const updated = await updateSubscriptionStandingOffMain(this.#dataRoot, {
        subscriptionProviderId: input.pair.subscriptionProviderId,
        accountSlotId: input.pair.accountSlotId,
        expectedReadSet: input.expectedReadSet,
        nowIso: input.nowIso,
        ...(input.displayName !== undefined ? { displayName: input.displayName } : {}),
        ...(input.codexSettings?.codexAutoUseWeeklyReset !== undefined
          ? { codexAutoUseWeeklyReset: input.codexSettings.codexAutoUseWeeklyReset }
          : {}),
        ...(input.codexSettings?.codexAutoUseExpiringReset !== undefined
          ? { codexAutoUseExpiringReset: input.codexSettings.codexAutoUseExpiringReset }
          : {}),
        ...(input.codexSettings?.codexUseCredits !== undefined
          ? { codexUseCredits: input.codexSettings.codexUseCredits }
          : {}),
        ...(input.actor !== undefined ? { actor: input.actor } : {}),
        reason: input.reason,
      });
      this.#known.set(keyOf(input.pair), updated);
      return updated;
    } catch (error) {
      await this.read(input.pair).catch(() => undefined);
      throw error;
    }
  }

  async upsertObservation(input: {
    readonly pair: ProviderSubscriptionAccountPair;
    readonly nowIso: string;
    readonly status: ProviderSubscriptionAccountStatus;
    readonly accountLabel?: string | null | undefined;
    readonly planLabel?: string | null | undefined;
    readonly message?: string | null | undefined;
  }): Promise<SubscriptionAccountRuntimeRecord> {
    try {
      const updated = await upsertSubscriptionObservationOffMain(this.#dataRoot, {
        subscriptionProviderId: input.pair.subscriptionProviderId,
        accountSlotId: input.pair.accountSlotId,
        nowIso: input.nowIso,
        status: input.status,
        accountLabel: input.accountLabel ?? null,
        planLabel: input.planLabel ?? null,
        message: input.message ?? null,
      });
      this.#known.set(keyOf(input.pair), updated);
      return updated;
    } catch (error) {
      await this.read(input.pair).catch(() => undefined);
      throw error;
    }
  }

  async remove(input: {
    readonly pair: ProviderSubscriptionAccountPair;
    readonly expectedReadSet: SubscriptionAccountRuntimeRecord['readSet'];
    readonly credential: Parameters<typeof deleteSubscriptionAccountOffMain>[1]['credential'];
    readonly authentication?: Parameters<
      typeof deleteSubscriptionAccountOffMain
    >[1]['authentication'];
    readonly requestId?: string | null | undefined;
    readonly nowIso: string;
    readonly actor?: ActorRef | undefined;
  }): Promise<void> {
    try {
      await deleteSubscriptionAccountOffMain(this.#dataRoot, {
        subscriptionProviderId: input.pair.subscriptionProviderId,
        accountSlotId: input.pair.accountSlotId,
        expectedReadSet: input.expectedReadSet,
        credential: input.credential,
        authentication: input.authentication,
        requestId: input.requestId,
        nowIso: input.nowIso,
        ...(input.actor !== undefined ? { actor: input.actor } : {}),
      });
      this.#known.delete(keyOf(input.pair));
    } catch (error) {
      await this.read(input.pair).catch(() => undefined);
      throw error;
    }
  }
}
