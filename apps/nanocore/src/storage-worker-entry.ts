import { parentPort } from 'node:worker_threads';
import { gateStorageOperations } from './runtime/gate.js';
import { createStorageOperationRegistry } from './storage/core-write-operation-table.js';
import { wireStorageWorker } from './storage/storage-worker.js';

/**
 * Single Entry-owned worker composition point (CLEAN-BASE-1222 one shape, Q-3).
 *
 * Assembles typed owner storage operation bundles imported only through declared module ports into
 * ONE sealed registry and binds it to the generic Database worker dispatcher (`wireStorageWorker`).
 * Database never imports domain modules; owners never register side effects on import.
 */
const storageOperationRegistry = createStorageOperationRegistry([gateStorageOperations]);

if (parentPort !== null) {
  wireStorageWorker(parentPort, storageOperationRegistry);
}
