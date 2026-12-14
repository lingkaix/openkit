import {
  type CoreWriteCallOptions,
  getControlStoreWorkerClient,
} from '../storage/control-store-worker-client.js';
import type {
  ControlCoreImageResult,
  ControlCoreJournalInput,
} from '../storage/core-journal-codecs.js';
import { freezeCallOptions, freezeEntry } from '../storage/core-write-ports.js';
import type { CoreWritePerCallContext } from '../storage/core-write-types.js';
import type { CoreDb } from '../storage/db.js';
import { nativeProductScope } from '../storage/workspace-file-records.js';
/** Joins the original Core producer through the existing FIFO until its covering FULL acknowledgement. */
export async function publishCoreJournal(
  db: CoreDb,
  input: ControlCoreJournalInput | ControlCoreImageResult,
  options?: CoreWriteCallOptions,
  context?: CoreWritePerCallContext
): Promise<string | null> {
  // A-P1: Synchronously copy and freeze both input and caller options BEFORE any await.
  const snapshot = freezeEntry(input);
  const frozenOptions = freezeCallOptions(options);
  const frozenContext = context ? freezeEntry(context) : undefined;
  const scope = nativeProductScope(db.dataRoot, { kind: 'server' });
  const database = `core:${scope.path}`;
  const client = getControlStoreWorkerClient();
  return client.runOperation(async () => {
    await client.open({
      database,
      path: scope.path,
      dataRoot: db.dataRoot,
      create: false,
      initialize: 'core',
      productOwner: scope.owner,
      contentMount: scope.contentMount,
    });
    return (await client.coreJournal(database, snapshot, frozenOptions, frozenContext)).result;
  });
}
