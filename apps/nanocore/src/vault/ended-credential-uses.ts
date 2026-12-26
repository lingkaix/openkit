import { isUnknownVaultEnd, VaultChangeUnknownError } from './vault-backend.js';

/**
 * Makes a change that takes a credential, or its earlier material, out of use, and ends the open uses
 * before anybody gets an answer: also when nobody knows whether the change is stored.
 *
 * @param change Stores the change. A definite failure ends nothing and is thrown as it is.
 * @param endUses Closes what still uses the credential. It has to bear a repetition.
 * @param erase Destroys the material of a stored withdrawal. It does not run on a guess, and it does not
 * change the outcome.
 * @throws `VaultChangeUnknownError` when nobody knows whether the change is stored. A step that fails
 * too stays visible beside it.
 */
export async function endUsesAfter<T>(
  change: () => Promise<T>,
  endUses: () => Promise<void>,
  erase?: () => Promise<unknown>
): Promise<T> {
  const [stored] = await Promise.allSettled([change()]);
  if (stored.status === 'rejected' && !isUnknownVaultEnd(stored.reason)) throw stored.reason;
  const [ended] = await Promise.allSettled([
    endUses(),
    stored.status === 'fulfilled' ? erase?.() : undefined,
  ]);
  const failures = [stored, ended].flatMap((step) =>
    step.status === 'rejected' ? [step.reason as unknown] : []
  );
  if (stored.status === 'fulfilled' && failures.length === 0) return stored.value;
  const cause = failures.length === 1 ? failures[0] : new AggregateError(failures);
  // A recorded change says itself what the person does next.
  if (stored.status === 'fulfilled' || cause instanceof VaultChangeUnknownError) throw cause;
  throw new VaultChangeUnknownError(
    { cause },
    stored.reason instanceof VaultChangeUnknownError
      ? stored.reason.message
      : 'OpenKit does not know whether this withdrawal is stored. Send the same request again to make sure of it.'
  );
}
