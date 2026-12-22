import { parentPort, workerData } from 'node:worker_threads';
import { gateStorageOperations } from './runtime/gate.js';
import { createStorageOperationRegistry } from './storage/core-write-operation-table.js';
import { wireStorageWorker } from './storage/storage-worker.js';

/**
 * Single Entry-owned worker composition point (CLEAN-BASE-1222 one shape, Q-3).
 *
 * Assembles typed owner storage operation bundles imported only through declared module ports into
 * ONE sealed registry and binds it to the generic Database worker dispatcher (`wireStorageWorker`)
 * scoped to the canonical installation `dataRoot` supplied via `workerData`.
 * Database never imports domain modules; owners never register side effects on import.
 */
const storageOperationRegistry = createStorageOperationRegistry([gateStorageOperations]);

const dataRoot =
  workerData !== null &&
  typeof workerData === 'object' &&
  typeof (workerData as { dataRoot?: unknown }).dataRoot === 'string'
    ? (workerData as { dataRoot: string }).dataRoot
    : undefined;

if (parentPort !== null) {
  wireStorageWorker(parentPort, storageOperationRegistry, { dataRoot });
}
