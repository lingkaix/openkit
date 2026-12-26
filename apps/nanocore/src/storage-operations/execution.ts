import { automationStorageOperations } from '../runtime/automation-storage-ops.js';
import { executionTurnStorageOperations } from '../runtime/execution-turn-storage-ops.js';
import { schedulerStorageOperations } from '../runtime/scheduler-storage-ops.js';
import { stoppedWorkStorageOperations } from '../runtime/stopped-work-storage.js';
import { instructionObligationOperations } from '../runtime/turn-steer-obligation-operations.js';
import { workerBackendSessionStorageOperations } from '../runtime/worker-backend-session-storage-ops.js';
import { workerCheckpointStorageOperations } from '../runtime/worker-checkpoint-storage-ops.js';
import { workerControlStorageOperations } from '../runtime/worker-control-storage-ops.js';
import { workerStorageBindingStorageOperations } from '../runtime/worker-storage-binding-storage-ops.js';
import { workerPlaceStorageOperations } from '../runtime/worker-work-place.js';
import { workspaceWorkInputsStorageOperations } from '../runtime/workspace-work-inputs-storage-ops.js';
import type { SealedStorageOperationBundle } from '../storage/core-write-operation-table.js';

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
