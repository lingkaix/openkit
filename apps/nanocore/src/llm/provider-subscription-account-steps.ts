import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readdirSync,
  rmdirSync,
  unlinkSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import {
  ProviderSubscriptionAccountSlotIdSchema,
  type SubscriptionProviderId,
} from '@openkit/config-schema';
import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import { createDirectoryExclusive, ensureCanonicalDirectory } from '@openkit/storage';
import { writeFileAtomic } from '../storage/canonical-write-capacity.js';
import {
  assertSafeSubscriptionAccountAncestors,
  lstatAccountPathOrNull,
  type ProviderSubscriptionAccountPair,
  type ProviderSubscriptionAccountRecord,
  ProviderSubscriptionAccountRecordError,
  readProviderSubscriptionAccountRecordFromDisk,
  subscriptionAccountDirectory,
  subscriptionAccountsDirectory,
} from './provider-subscription-account-record.js';

/** One use of the files of the subscription accounts, run where files are used. */
export type SubscriptionAccountStep = { readonly dataRoot: string } & (
  | { readonly kind: 'slots'; readonly providerId: SubscriptionProviderId }
  | { readonly kind: 'read'; readonly pair: ProviderSubscriptionAccountPair }
  | { readonly kind: 'read-all'; readonly providerId: SubscriptionProviderId }
  | {
      readonly kind: 'write';
      readonly record: ProviderSubscriptionAccountRecord;
      /** Refuses when the directory of the account exists already. */
      readonly create: boolean;
    }
  | { readonly kind: 'remove'; readonly pair: ProviderSubscriptionAccountPair }
);

/** What a step found. A step that failed says only this; the log of Core has the reason. */
export interface SubscriptionAccountAnswer {
  readonly failed?: true;
  readonly slots?: readonly string[];
  readonly records?: readonly ProviderSubscriptionAccountRecord[];
}

/** Tells whether a step changes files. */
export const changesSubscriptionAccounts = ({ kind }: { readonly kind: string }): boolean =>
  kind === 'write' || kind === 'remove';

/** Runs one step on the thread of the file worker. */
export function runSubscriptionAccountStep(
  step: SubscriptionAccountStep
): SubscriptionAccountAnswer {
  try {
    const { dataRoot } = step;
    switch (step.kind) {
      case 'slots':
        return { slots: slotsOf(dataRoot, step.providerId) };
      case 'read': {
        const record = readProviderSubscriptionAccountRecordFromDisk(dataRoot, step.pair);
        return { records: record ? [record] : [] };
      }
      case 'read-all':
        return {
          records: slotsOf(dataRoot, step.providerId).map((accountSlotId) => {
            if (!ProviderSubscriptionAccountSlotIdSchema.safeParse(accountSlotId).success)
              throw new ProviderSubscriptionAccountRecordError();
            const pair = { accountSlotId, subscriptionProviderId: step.providerId };
            const record = readProviderSubscriptionAccountRecordFromDisk(dataRoot, pair);
            if (!record) throw new ProviderSubscriptionAccountRecordError();
            return record;
          }),
        };
      case 'write':
        write(dataRoot, step.record, step.create);
        return {};
      case 'remove':
        remove(subscriptionAccountDirectory(dataRoot, step.pair));
        return {};
    }
  } catch (error) {
    logRedactedErrorCause('subscription_account_files', error);
    return { failed: true };
  }
}

/** The names of the slots. Each reader of a slot still checks it. */
function slotsOf(dataRoot: string, providerId: SubscriptionProviderId): string[] {
  const directory = subscriptionAccountsDirectory(dataRoot, providerId);
  assertSafeSubscriptionAccountAncestors(dataRoot, directory);
  const stat = lstatAccountPathOrNull(directory);
  if (!stat) return [];
  if (!stat.isDirectory() || stat.isSymbolicLink())
    throw new ProviderSubscriptionAccountRecordError();
  return readdirSync(directory).sort();
}

/** Replaces one record as a whole. A new account that cannot be written leaves no directory. */
function write(dataRoot: string, record: ProviderSubscriptionAccountRecord, create: boolean): void {
  const directory = subscriptionAccountDirectory(dataRoot, record);
  const accounts = dirname(directory);
  for (const managed of [dirname(dirname(accounts)), dirname(accounts), accounts])
    ensureCanonicalDirectory(managed, 0o777);
  const bytes = `${JSON.stringify(record, null, 2)}\n`;
  const path = join(directory, 'account.json');
  if (!create) {
    ensureCanonicalDirectory(directory, 0o777);
    writeFileAtomic(path, bytes);
    return;
  }
  createDirectoryExclusive(directory, 0o777);
  // The open directory keeps its identity, so only the one made here can be removed again.
  const made = openSync(
    directory,
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW
  );
  try {
    writeFileAtomic(path, bytes);
  } catch (error) {
    try {
      assertSafeSubscriptionAccountAncestors(dataRoot, directory);
      const [own, current] = [fstatSync(made), lstatAccountPathOrNull(directory)];
      if (current?.isDirectory() && current.dev === own.dev && current.ino === own.ino)
        rmdirSync(directory);
    } catch (cause) {
      // A directory that holds something stays for the inspection of a person.
      logRedactedErrorCause('subscription_account_residue', cause);
    }
    throw error;
  } finally {
    closeSync(made);
  }
}

function remove(directory: string): void {
  const names = readdirSync(directory);
  if (names.length !== 1 || names[0] !== 'account.json')
    throw new ProviderSubscriptionAccountRecordError();
  unlinkSync(join(directory, 'account.json'));
  rmdirSync(directory);
}
