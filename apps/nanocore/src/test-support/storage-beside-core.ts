import { ControlStoreBusyError } from '../storage/control-store-errors.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import { untilStored } from '../storage/until-stored.js';

/** As long as a database that a test opens beside Core waits for its turn. */
const WAIT_MS = 5_000;

/**
 * The storage operations of a data root for a test that writes while a Core runs in its own process.
 * Two storages then share one file, which never happens in production: while one reads, the other cannot
 * empty the log and refuses a write before it stores anything. Such a write is sent again.
 */
export function storageBesideCore(
  dataRoot: string
): Pick<ReturnType<typeof getCoreStorageClient>, 'read' | 'write'> {
  const storage = getCoreStorageClient(dataRoot);
  return {
    read: storage.read.bind(storage),
    write: (target, operation, payload, options) =>
      untilStored(
        () => storage.write(target, operation, payload, options),
        (error) => error instanceof ControlStoreBusyError,
        { signal: AbortSignal.timeout(WAIT_MS) }
      ),
  };
}
