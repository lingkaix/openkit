import { stoppedWorkStorageOperations } from '../runtime/stopped-work-storage.js';
import { instructionObligationOperations } from '../runtime/turn-steer-obligation-operations.js';
import { workerPlaceStorageOperations } from '../runtime/worker-work-place.js';
import { automationStorageOperations } from '../storage/automation-storage-ops.js';
import type { SealedStorageOperationBundle } from '../storage/core-write-operation-table.js';
import { executionTurnStorageOperations } from '../storage/execution-turn-storage-ops.js';
import { schedulerStorageOperations } from '../storage/scheduler-storage-ops.js';
import { workerBackendSessionStorageOperations } from '../storage/worker-backend-session-storage-ops.js';
import { workerCheckpointStorageOperations } from '../storage/worker-checkpoint-storage-ops.js';
import { workerControlStorageOperations } from '../storage/worker-control-storage-ops.js';
import { workerStorageBindingStorageOperations } from '../storage/worker-storage-binding-storage-ops.js';
import { workspaceWorkInputsStorageOperations } from '../storage/workspace-work-inputs-storage-ops.js';

/** Storage operation bundles that Execution registers in the storage worker. */
export const executionStorageBundles: readonly SealedStorageOperationBundle[] = [
  automationStorageOperations,
  executionTurnStorageOperations,
  instructionObligationOperations,
  schedulerStorageOperations,
  stoppedWorkStorageOperations,
  workerBackendSessionStorageOperations,
  workerCheckpointStorageOperations,
  workerControlStorageOperations,
  workerPlaceStorageOperations,
  workerStorageBindingStorageOperations,
  workspaceWorkInputsStorageOperations,
];
