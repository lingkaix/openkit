import { appInventoryOperations, kernelOperations } from '../generative-kernel/app-operations.js';
import { definitionOperations } from '../generative-kernel/light-app-operations.js';
import { actionWrites } from '../generative-ui/action.js';
import { presentationReads } from '../generative-ui/presentations.js';
import type { SealedStorageOperationBundle } from '../storage/core-write-operation-table.js';

/** Storage operation bundles that Light Apps registers in the storage worker. */
export const lightAppsStorageBundles: readonly SealedStorageOperationBundle[] = [
  actionWrites,
  definitionOperations,
  appInventoryOperations,
  kernelOperations,
  presentationReads,
];
