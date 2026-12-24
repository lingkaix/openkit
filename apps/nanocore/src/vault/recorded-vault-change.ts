import { OperationError } from '../operation-error-core.js';
import {
  isUnknownVaultEnd,
  VaultBackendError,
  VaultChangeUnknownError,
  VaultChangeUnpublishedError,
  VaultUnlockRequiredError,
} from './vault-backend.js';

/** How a change of the Vault ended. `unknown`: its answer is lost, so it may be made or not. */
export type VaultChangeOutcome = 'succeeded' | 'failed' | 'unknown';

/** Writes the one Audit event of a change. `error` is what ended it. */
export type RecordVaultChange = (outcome: VaultChangeOutcome, error?: unknown) => Promise<unknown>;

/** A change of the Vault is made. Only its Audit record may be missing. */
export class VaultChangeUnrecordedError extends OperationError {
  constructor(options: ErrorOptions) {
    super(
      'recovery_required',
      'This change of the Vault was made, but its Audit record may be missing. Do not repeat it before you inspect the inventory.',
      409,
      options
    );
  }
}

/** A change of the Vault failed for certain, and its Audit record may be missing too. */
export class VaultFailureUnrecordedError extends Error {
  constructor(
    /** What ended the change. */
    readonly failure: unknown,
    recordError: unknown
  ) {
    super('A change of the Vault failed, and its Audit record may be missing.', {
      cause: new AggregateError([failure, recordError]),
    });
  }
}

/** A refusal decided before anything changed. */
export const isVaultRefusal = (error: unknown): boolean =>
  error instanceof OperationError && !isUnknownVaultEnd(error);

/**
 * Makes one change of the Vault, decides how it ended and records that once.
 *
 * It is the only place that does so. `change` and everything below it only returns or throws, and
 * undoes itself what it can undo. It never undoes a step whose end is unknown.
 *
 * @throws What ended a failed change; `VaultChangeUnknownError` when nobody knows whether it was
 * made, with both causes when that cannot be recorded; `VaultChangeUnrecordedError` when it was made;
 * `VaultChangeUnpublishedError` when it was made and recorded, and the secret waits for an unlock.
 */
export async function recordVaultChange<T>(
  change: () => Promise<T>,
  record: RecordVaultChange,
  {
    isUnknown = isUnknownVaultEnd,
    isUnrecorded = () => false,
  }: {
    readonly isUnknown?: (error: unknown) => boolean;
    /** What the caller keeps out of the Audit or recorded before, such as a refusal. */
    readonly isUnrecorded?: (error: unknown) => boolean;
  } = {}
): Promise<T> {
  const [end] = await Promise.allSettled([change()]);
  const unpublished =
    end.status === 'rejected' && end.reason instanceof VaultChangeUnpublishedError
      ? end.reason
      : null;
  if (end.status === 'fulfilled' || unpublished) {
    const [recorded] = await Promise.allSettled([record('succeeded')]);
    if (recorded.status === 'rejected')
      throw new VaultChangeUnrecordedError({
        cause: unpublished
          ? new AggregateError([unpublished, recorded.reason])
          : (recorded.reason as unknown),
      });
    if (end.status === 'fulfilled') return end.value;
    throw end.reason;
  }
  // An earlier change of this secret waits for the unlock, so this one was refused before it began.
  const error: unknown =
    end.reason instanceof VaultBackendError && end.reason.code === 'unlock-required'
      ? new VaultUnlockRequiredError({ cause: end.reason })
      : end.reason;
  if (!isUnknown(error)) {
    if (!isUnrecorded(error)) await recordFailure(record, error);
    throw error;
  }
  const [recorded] = await Promise.allSettled([record('unknown', error)]);
  // An error that already says so can also say what the person does next.
  const known = error instanceof VaultChangeUnknownError ? error : null;
  if (recorded.status === 'rejected')
    throw new VaultChangeUnknownError(
      { cause: new AggregateError([error, recorded.reason]) },
      known?.message
    );
  throw known ?? new VaultChangeUnknownError({ cause: error });
}

const recordFailure = (record: RecordVaultChange, failure: unknown): Promise<unknown> =>
  record('failed', failure).catch((recordError: unknown) => {
    throw new VaultFailureUnrecordedError(failure, recordError);
  });
