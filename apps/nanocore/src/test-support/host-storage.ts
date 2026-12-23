import type { WorkerStorageInspector } from '../runtime/worker-storage-bindings.js';
import { readWorkerStorageBindingOffMain } from '../storage/worker-storage-binding-storage-ops.js';

/** The Host has every storage as Core knows it, and nothing uses it. */
export const storageOf =
  (dataRoot: string): WorkerStorageInspector =>
  async ({ binding }) => {
    const stored = await readWorkerStorageBindingOffMain(dataRoot, binding.storageRef);
    return {
      ...{ storageRef: binding.storageRef, state: 'available', attachment: null },
      ...{ layoutDigest: binding.layoutDigest, scopeDigest: binding.scopeDigest },
      targets: (stored?.targets ?? []).filter(({ initialized }) => initialized),
      capacity: { availableBytes: 1_000, totalBytes: 1_000 },
    };
  };
