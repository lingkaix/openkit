import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import type { NanoHostCoreReads } from '../control-kernel-port.js';
import { type CoreDb, serverStoragePath } from '../db.js';

const require = createRequire(import.meta.url);

/**
 * Executes the real `createNanoHostCoreReads(sqlite).readResident(binding)` in a storage
 * worker thread over a read-only NanoHost connection, returning its exact `StorageResult`.
 */
export async function readExecutionDiscoveryResident(
  coreDb: Pick<CoreDb, 'dataRoot'>,
  sandboxBindingRef: string
): Promise<ReturnType<NanoHostCoreReads['readResident']>> {
  const path = serverStoragePath(coreDb.dataRoot, 'nanohost');
  const readsModule =
    process.env.VITEST === 'true'
      ? pathToFileURL(
          join(tmpdir(), 'nanocore-worker', 'dist', 'storage', 'nanohost-core-reads.js')
        ).href
      : new URL('../nanohost-core-reads.js', import.meta.url).href;
  return new Promise((resolve, reject) => {
    const worker = new Worker(
      `
      (async () => {
        const { parentPort, workerData } = require('node:worker_threads');
        const Database = require(workerData.databaseModule);
        const { createNanoHostCoreReads } = await import(workerData.readsModule);
        const sqlite = new Database(workerData.path, { readonly: true, fileMustExist: true });
        try {
          sqlite.pragma('query_only = ON');
          parentPort.postMessage(createNanoHostCoreReads(sqlite).readResident(workerData.binding));
        } finally {
          sqlite.close();
        }
      })().catch((error) => { process.nextTick(() => { throw error; }); });
      `,
      {
        eval: true,
        workerData: {
          path,
          binding: sandboxBindingRef,
          readsModule,
          databaseModule: require.resolve('better-sqlite3'),
        },
      }
    );
    worker.once('message', (result) => {
      void worker.terminate();
      resolve(result as ReturnType<NanoHostCoreReads['readResident']>);
    });
    worker.once('error', (error) => {
      void worker.terminate();
      reject(error);
    });
  });
}
