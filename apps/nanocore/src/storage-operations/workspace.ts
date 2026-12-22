import type { SealedStorageOperationBundle } from '../storage/core-write-operation-table.js';
import { workspaceTargetOperations } from '../storage/workspace-target.js';

/** Storage operation bundles that Workspace registers in the storage worker. */
export const workspaceStorageBundles: readonly SealedStorageOperationBundle[] = [
  workspaceTargetOperations,
];
