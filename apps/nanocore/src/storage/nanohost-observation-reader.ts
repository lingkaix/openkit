import { freezeCallOptions, freezePlainEntryValue } from './core-write-command.js';
import type { AdmittedNanoHostOwnerV2 } from './core-write-ports.js';
import { type AbsoluteMonotonicDeadline, deadlineFromTimeoutMs } from './core-write-ports.js';
import type {
  AsyncReadResult,
  CoreWriteReadQueryMap,
  CoreWriteReadQueryName,
} from './core-write-reads.js';

const DEFAULT_SNAPSHOT_READ_TIMEOUT_MS = 10_000;

type NanoHostSnapshotBinding = (
  dataRoot: string
) => Pick<AdmittedNanoHostOwnerV2, 'readNanoHostSnapshot'> | null;

let snapshotBinding: NanoHostSnapshotBinding | null = null;

/** Binds the off-Main bounded WAL snapshot reader (W6, A1) without coupling projections to worker internals. */
export function bindNanoHostSnapshotReader(binding: NanoHostSnapshotBinding): () => void {
  snapshotBinding = binding;
  return () => {
    if (snapshotBinding === binding) snapshotBinding = null;
  };
}

/**
 * Independent off-Main bounded WAL snapshot read (W6).
 * Never waits on `TargetPublicationBarrier` or a blocked write thread; returns typed `AsyncReadResult`.
 */
export async function readNanoHostObservationAsync<QueryName extends CoreWriteReadQueryName>(
  dataRoot: string,
  queryName: QueryName,
  params: Readonly<CoreWriteReadQueryMap[QueryName]['params']>,
  options?: {
    readonly deadline?: AbsoluteMonotonicDeadline;
    readonly signal?: AbortSignal;
  }
): Promise<AsyncReadResult<CoreWriteReadQueryMap[QueryName]['result']>> {
  params = freezePlainEntryValue(params);
  options = freezeCallOptions(options);
  const binding = snapshotBinding;
  if (!binding) {
    return {
      state: 'unavailable',
      kind: 'not-open',
      reason: 'NanoHost bounded snapshot reader is not bound.',
    };
  }
  const opening = binding(dataRoot);
  if (!opening) {
    return {
      state: 'unavailable',
      kind: 'not-open',
      reason: 'NanoHost opening is unavailable for the requested data root.',
    };
  }
  return opening.readNanoHostSnapshot(
    queryName,
    params,
    options?.deadline ?? deadlineFromTimeoutMs(DEFAULT_SNAPSHOT_READ_TIMEOUT_MS),
    options?.signal
  );
}
