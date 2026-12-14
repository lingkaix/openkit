import type Database from 'better-sqlite3';
import type { CoreWriteOwnerRef } from './core-write-command.js';
import type { OpeningGeneration } from './core-write-lifecycle.js';
import type {
  AsyncReadResult,
  BoundedSnapshotReader,
  CoreWriteReadQueryMap,
  CoreWriteReadQueryName,
} from './core-write-reads.js';
import { type AbsoluteMonotonicDeadline, deadlineFromTimeoutMs } from './core-write-time.js';
import type { StorageResult } from './storage-owner.js';

const DEFAULT_SNAPSHOT_READ_TIMEOUT_MS = 10_000;

type NanoHostRead = <Value>(
  dataRoot: string,
  query: (sqlite: Database.Database) => Value
) => StorageResult<'nanohost', Value>;

type NanoHostSnapshotBinding = {
  readonly reader: BoundedSnapshotReader;
  readonly resolveOpening: (dataRoot: string) => CoreWriteOwnerRef | null;
};

let readCurrentOpening: NanoHostRead = () => ({
  state: 'unavailable',
  owner: 'nanohost',
  reason: 'missing',
});

let snapshotBinding: NanoHostSnapshotBinding | null = null;

/** Binds the off-Main bounded WAL snapshot reader (W6, A1) without coupling projections to worker internals. */
export function bindNanoHostSnapshotReader(
  reader: BoundedSnapshotReader,
  resolveOpening: (dataRoot: string) => CoreWriteOwnerRef | null
): () => void {
  const entry: NanoHostSnapshotBinding = { reader, resolveOpening };
  snapshotBinding = entry;
  return () => {
    if (snapshotBinding === entry) {
      snapshotBinding = null;
    }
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
  const binding = snapshotBinding;
  if (!binding) {
    return {
      state: 'unavailable',
      kind: 'not-open',
      reason: 'NanoHost bounded snapshot reader is not bound.',
    };
  }
  const opening = binding.resolveOpening(dataRoot);
  if (!opening) {
    return {
      state: 'unavailable',
      kind: 'not-open',
      reason: 'NanoHost opening is unavailable for the requested data root.',
    };
  }
  return binding.reader.readSnapshot(
    {
      commandClass: 'read',
      databaseKey: opening.databaseKey,
      expectedOpeningGeneration: opening.openingGeneration as OpeningGeneration,
      queryName,
      params,
      deadline: options?.deadline ?? deadlineFromTimeoutMs(DEFAULT_SNAPSHOT_READ_TIMEOUT_MS),
    },
    options?.signal
  );
}

// CORE-WRITE-DELETE-AT-MERGE: superseded by `bindNanoHostSnapshotReader` (W6)
/** Supplies the live opening lookup without making retained projections depend on the Worker client. */
export function bindNanoHostObservationReader(read: NanoHostRead): void {
  readCurrentOpening = read;
}

// CORE-WRITE-DELETE-AT-MERGE: superseded by `readNanoHostObservationAsync` (W6)
/** Resolves each read against the currently acknowledged opening for this Data Root. */
export function readNanoHostObservation<Value>(
  dataRoot: string,
  query: (sqlite: Database.Database) => Value
): StorageResult<'nanohost', Value> {
  return readCurrentOpening(dataRoot, (sqlite) =>
    sqlite.transaction(() => query(sqlite)).deferred()
  );
}
