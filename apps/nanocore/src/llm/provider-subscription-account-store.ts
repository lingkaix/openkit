import { type SubscriptionProviderId, SubscriptionProviderIdSchema } from '@openkit/config-schema';
import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import { fileWorkerSubscriptionAccount } from '../storage/file-worker-client.js';
import {
  type ProviderSubscriptionAccountPair,
  type ProviderSubscriptionAccountRecord,
  ProviderSubscriptionAccountRecordError,
} from './provider-subscription-account-record.js';
import {
  changesSubscriptionAccounts,
  type SubscriptionAccountAnswer,
  type SubscriptionAccountStep,
} from './provider-subscription-account-steps.js';

type Use = SubscriptionAccountStep extends infer Step
  ? Step extends unknown
    ? Omit<Step, 'dataRoot'>
    : never
  : never;

const keyOf = ({ subscriptionProviderId, accountSlotId }: ProviderSubscriptionAccountPair) =>
  `${subscriptionProviderId}/${accountSlotId}`;

/** The records of the subscription accounts. The file worker holds the files. */
export class SubscriptionAccountStore {
  readonly #dataRoot: string;
  /** What Core last read or wrote of each account. Null stands for a record that cannot be read. */
  readonly #known = new Map<string, ProviderSubscriptionAccountRecord | null>();
  /** Providers of which Core knows every account. */
  readonly #listed = new Set<SubscriptionProviderId>();

  constructor(dataRoot: string) {
    this.#dataRoot = dataRoot;
  }

  /** Reads every account once, so that `known` can answer. One damaged account hides no other. */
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
   * The record as Core last saw it, for answers that cannot wait. It permits nothing: each use of an
   * account reads the record again.
   *
   * @throws ProviderSubscriptionAccountRecordError when Core has not read the account.
   */
  known(pair: ProviderSubscriptionAccountPair): ProviderSubscriptionAccountRecord | null {
    const record = this.#known.get(keyOf(pair));
    if (record) return record;
    if (record === null || !this.#listed.has(pair.subscriptionProviderId))
      throw new ProviderSubscriptionAccountRecordError();
    return null;
  }

  async slots(providerId: SubscriptionProviderId): Promise<readonly string[]> {
    return (await this.#run({ kind: 'slots', providerId })).slots!;
  }

  /** Reads one record, or null when there is no such account. */
  async read(
    pair: ProviderSubscriptionAccountPair
  ): Promise<ProviderSubscriptionAccountRecord | null> {
    try {
      const [record] = (await this.#run({ kind: 'read', pair })).records!;
      if (record) this.#known.set(keyOf(pair), record);
      else this.#known.delete(keyOf(pair));
      return record ?? null;
    } catch (error) {
      this.#known.set(keyOf(pair), null);
      throw error;
    }
  }

  /** Reads all records of a provider, or fails when one of them cannot be read. */
  async readAll(
    providerId: SubscriptionProviderId
  ): Promise<readonly ProviderSubscriptionAccountRecord[]> {
    return (await this.#run({ kind: 'read-all', providerId })).records!;
  }

  async write(record: ProviderSubscriptionAccountRecord, create: boolean): Promise<void> {
    await this.#change(record, { kind: 'write', record, create });
    this.#known.set(keyOf(record), record);
  }

  async remove(pair: ProviderSubscriptionAccountPair): Promise<void> {
    await this.#change(pair, { kind: 'remove', pair });
    this.#known.delete(keyOf(pair));
  }

  /** After a change that did not come to its end, Core reads the account again before it answers. */
  async #change(pair: ProviderSubscriptionAccountPair, use: Use): Promise<void> {
    try {
      await this.#run(use);
    } catch (error) {
      await this.read(pair).catch(() => undefined);
      throw error;
    }
  }

  async #run(use: Use): Promise<SubscriptionAccountAnswer> {
    const step = { ...use, dataRoot: this.#dataRoot } as SubscriptionAccountStep;
    const run = () => fileWorkerSubscriptionAccount(step);
    // A copy of the whole deployment holds a change with all that belongs to it, or nothing of it.
    const answer = changesSubscriptionAccounts(step)
      ? await getCoreStorageClient(this.#dataRoot).asFileWriter(run)
      : await run();
    if (answer.failed) throw new ProviderSubscriptionAccountRecordError();
    return answer;
  }
}
