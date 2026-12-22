import { OperationError } from '../operation-error.js';
import type {
  AsyncReadResult,
  CoreWriteReadQueryMap,
  CoreWriteReadQueryName,
  NanoHostSnapshotQuery,
  NanoHostSnapshotRead,
} from './core-write-reads.js';
import { type AbsoluteMonotonicDeadline, deadlineFromTimeoutMs } from './core-write-time.js';
import type { CoreDb } from './db.js';
import { readNanoHostObservationAsync } from './nanohost-observation-reader.js';
import type { AdmittedNanoHostTransportStorage } from './nanohost-transport-owner.js';
import {
  freezeEntry,
  freezePlainEntryValue,
  type TargetPublicationBarrier,
} from './nanohost-transport-utils.js';

const DEFAULT_OBSERVATION_TIMEOUT_MS = 10_000;

/**
 * Unwraps a typed off-Main `AsyncReadResult<Value>` (W6):
 * - `'value'` -> returns the verified value.
 * - `'proved-absent'` -> returns `null` (never fabricated from `'unavailable'`).
 * - `'unavailable'` -> throws `OperationError('operation_storage_unavailable', ..., 503)`.
 * - `'failed-verification'` -> throws fail-closed verification `OperationError`.
 */
export function unwrapAsyncReadResult<Value>(result: AsyncReadResult<Value>): Value | null {
  switch (result.state) {
    case 'value':
      return result.value;
    case 'proved-absent':
      return null;
    case 'unavailable':
      throw new OperationError(
        'operation_storage_unavailable',
        `NanoHost runtime storage is unavailable (${result.kind}).`,
        503
      );
    case 'failed-verification':
      throw new OperationError(
        'operation_storage_verification_failed',
        result.reason || 'NanoHost runtime storage verification failed.',
        500
      );
    default: {
      const exhaustive: never = result;
      throw new Error(`Unexpected AsyncReadResult state: ${String(exhaustive)}`);
    }
  }
}

/**
 * Executes an async off-Main NanoHost observation via `AdmittedNanoHostOwnerV2` or the bound
 * `BoundedSnapshotReader` (W6, W7). When `waitTargetId` and `publicationBarrier` are supplied,
 * waits for active target publication within the caller's remaining deadline before reading.
 */
export async function requireNanoHostObservationAsync<QueryName extends CoreWriteReadQueryName>(
  coreDb: Pick<CoreDb, 'dataRoot'>,
  queryName: QueryName,
  params: Readonly<CoreWriteReadQueryMap[QueryName]['params']>,
  options?: {
    readonly storage?: AdmittedNanoHostTransportStorage | undefined;
    readonly publicationBarrier?: TargetPublicationBarrier | undefined;
    readonly waitTargetId?: string | undefined;
    readonly deadline?: AbsoluteMonotonicDeadline | undefined;
    readonly signal?: AbortSignal | undefined;
  }
): Promise<CoreWriteReadQueryMap[QueryName]['result'] | null> {
  params = freezePlainEntryValue(params);
  options = freezeEntry(options);
  const { dataRoot } = freezeEntry(coreDb);
  const deadline = options?.deadline ?? deadlineFromTimeoutMs(DEFAULT_OBSERVATION_TIMEOUT_MS);
  const barrier =
    options?.publicationBarrier ??
    options?.storage?.v2?.publicationBarrier ??
    options?.storage?.publicationBarrier;
  if (barrier && options?.waitTargetId) {
    const waited = await barrier.awaitPublished(options.waitTargetId, deadline, options?.signal);
    if (waited.state !== 'published') {
      throw new OperationError(
        'operation_storage_unavailable',
        `NanoHost target publication unavailable (${waited.state}).`,
        503
      );
    }
  }
  const result = options?.storage?.v2
    ? await options.storage.v2.readNanoHostSnapshot(queryName, params, deadline, options?.signal)
    : await readNanoHostObservationAsync(dataRoot, queryName, params, {
        deadline,
        ...(options?.signal ? { signal: options.signal } : {}),
      });
  return unwrapAsyncReadResult(result);
}

/** Require verified named evidence; an unavailable owner is never an absence. */
export async function requireNanoHostSnapshot<Name extends NanoHostSnapshotQuery>(
  core: Pick<CoreDb, 'dataRoot'>,
  name: Name,
  params: Readonly<CoreWriteReadQueryMap[Name]['params']>,
  read?: NanoHostSnapshotRead
): Promise<CoreWriteReadQueryMap[Name]['result']> {
  if (read) {
    const result = await read(name, params);
    if (result.state !== 'ready') {
      throw new OperationError(
        'operation_storage_unavailable',
        'NanoHost runtime storage is unavailable.',
        503
      );
    }
    return result.value;
  }
  const observed = await readNanoHostObservationAsync(core.dataRoot, name, params);
  if (observed.state !== 'value') {
    throw new OperationError(
      'operation_storage_unavailable',
      'NanoHost runtime storage is unavailable.',
      503
    );
  }
  return observed.value;
}
