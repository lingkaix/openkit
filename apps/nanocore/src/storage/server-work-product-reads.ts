import { join } from 'node:path';
import type { getControlStoreWorkerClient } from './control-store-worker-client.js';
import type { StorageResult } from './core-write-ports.js';
import type { CoreWriteReadQueryMap } from './core-write-reads.js';
import { serverStoragePath } from './fs-layout.js';
import { ServerOwnerAdmissionError } from './migrate.js';
import type { ServerThreadRecords, serverWorkProductQueries } from './server-thread-records.js';
import { serverWorkUnavailable } from './server-work-command.js';
import type { NativeProductScope } from './workspace-file-records.js';

type ProductQueryName =
  | keyof typeof serverWorkProductQueries
  | 'server-work.calls'
  | 'server-work.usage'
  | 'server-work.staged'
  | 'server-work.observation-binding'
  | 'server-work.observation-cutoff';

/** Boot records and named snapshots checked against the admitted owner on every read. */
export interface ServerWorkProducts {
  readonly dataRoot: string;
  readonly records: ServerThreadRecords;
  read<Name extends ProductQueryName>(
    name: Name,
    params: Readonly<CoreWriteReadQueryMap[Name]['params']>
  ): Promise<CoreWriteReadQueryMap[Name]['result']>;
}

/** Loads Server history once for file admission and Store initialization. No handle crosses Main. */
export async function readServerWorkProducts(
  dataRoot: string,
  worker: ReturnType<typeof getControlStoreWorkerClient>
): Promise<StorageResult<'server-work', ServerWorkProducts>> {
  try {
    const records = await worker.readServerWorkSnapshot(dataRoot, 'server-work.thread-records', [
      dataRoot,
    ]);
    if (records.state !== 'ready') return records;
    return {
      state: 'ready',
      value: {
        dataRoot,
        records: records.value,
        async read(name, params) {
          const result = await worker.readServerWorkSnapshot(dataRoot, name, params);
          if (result.state !== 'ready') throw serverWorkUnavailable();
          return result.value;
        },
      },
    };
  } catch (error) {
    return {
      state: 'unavailable',
      owner: 'server-work',
      reason: error instanceof ServerOwnerAdmissionError ? error.reason : 'recovery-required',
    };
  }
}

/** Placement only. Server reads must supply the verified read worker's own connection. */
export function serverWorkProductScope(dataRoot: string): NativeProductScope {
  return {
    path: serverStoragePath(dataRoot, 'server-work'),
    owner: { kind: 'server' },
    contentMount: {
      root: join(dataRoot, 'server', 'evidence', 'backend'),
      mount: 'backend-evidence',
      knowledgeBaseId: null,
    },
  };
}
