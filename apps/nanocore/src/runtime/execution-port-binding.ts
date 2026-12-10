import {
  cancelSchedulerAdmissionEntry,
  createSchedulerAdmissionEntry,
  findNextDispatchableSchedulerAdmissionEntry,
  SchedulerAdmissionTransitionError,
} from '../scheduler-records.js';
import { ControlStoreWorkerError } from '../storage/control-store-worker-client.js';
import type { CoreDb } from '../storage/db.js';
import {
  type ExecutionBackendPort,
  requireExecutionCredentialReceipts,
} from './execution-backend.js';
import {
  bindExecutionPort,
  type ExecutionPort,
  type ExecutionRefusalCode,
} from './execution-port.js';
import {
  activateWorkerStorageAttachment,
  createWorkerStorageBinding,
  releaseWorkerStorageAttachment,
  reserveWorkerStorageAttachment,
  WorkerStorageBindingError,
} from './worker-storage-binding-records.js';

/** Composition wiring inputs for NanoCore's production P08 `ExecutionPort`. */
export interface ProductionExecutionPortOptions {
  readonly coreDb: CoreDb;
  readonly backend: ExecutionBackendPort;
}

function classifyExecutionError(error: unknown): {
  readonly status: 'refused-before-post' | 'unknown-after-post';
  readonly code: ExecutionRefusalCode;
  readonly message: string;
} {
  if (error instanceof ControlStoreWorkerError) {
    return {
      status: error.commit === 'unknown' ? 'unknown-after-post' : 'refused-before-post',
      code: 'queue_conflict',
      message: error.message,
    };
  }
  if (error instanceof SchedulerAdmissionTransitionError) {
    return { status: 'refused-before-post', code: 'queue_conflict', message: error.message };
  }
  if (error instanceof WorkerStorageBindingError) {
    switch (error.code) {
      case 'authorization_denied':
      case 'cross_workspace_forbidden':
        return { status: 'refused-before-post', code: 'access_denied', message: error.message };
      case 'independent_review_conflict':
        return {
          status: 'refused-before-post',
          code: 'independent_review_conflict',
          message: error.message,
        };
      case 'layout_conflict':
        return {
          status: 'refused-before-post',
          code: 'volume_layout_conflict',
          message: error.message,
        };
      case 'not_found':
        return { status: 'refused-before-post', code: 'not_found', message: error.message };
      case 'occupied':
        return { status: 'refused-before-post', code: 'volume_occupied', message: error.message };
      case 'revision_conflict':
        return {
          status: 'refused-before-post',
          code: 'volume_revision_conflict',
          message: error.message,
        };
      case 'purge_blocked':
      case 'storage_fenced':
        return { status: 'refused-before-post', code: 'volume_fenced', message: error.message };
    }
  }
  return {
    status: 'refused-before-post',
    code: 'invalid_request',
    message: error instanceof Error ? error.message : 'Execution operation failed.',
  };
}

/** Creates the production P08 `ExecutionPort` bound to `ExecutionBackendPort`, scheduler records, and folded `Volumes`. */
export function createProductionExecutionPort(
  options: ProductionExecutionPortOptions
): ExecutionPort {
  return bindExecutionPort({
    admitTurnQueueEntry: async (input) => createSchedulerAdmissionEntry(options.coreDb, input),
    cancelTurnQueueEntry: async (input) => cancelSchedulerAdmissionEntry(options.coreDb, input),
    nextDispatchableTurn: async (unpublished) =>
      findNextDispatchableSchedulerAdmissionEntry(options.coreDb, unpublished),
    submitAttempt: (input) => options.backend.submit(input),
    inspectAttempt: (input) => options.backend.inspect(input),
    cancelAttempt: (input) => options.backend.cancel(input),
    releaseAttempt: (input) => options.backend.release(input),
    verifyCredentialReceipts: (bindings, observation) => {
      requireExecutionCredentialReceipts(bindings, observation.credentialReceipts);
    },
    reserveVolumeAttachment: async (input) => {
      if (input.stage === 'create') {
        return createWorkerStorageBinding(options.coreDb, {
          deploymentId: input.deploymentId,
          runtimeTargetId: input.runtimeTargetId,
          workspaceId: input.workspaceId,
          layout: input.layout,
          ...(input.storageRef !== undefined ? { storageRef: input.storageRef } : {}),
          ...(input.now !== undefined ? { now: input.now } : {}),
        });
      }
      if (input.stage === 'reserve') {
        return reserveWorkerStorageAttachment(options.coreDb, input.selection);
      }
      return activateWorkerStorageAttachment(options.coreDb, {
        storageRef: input.storageRef,
        expectedRevision: input.expectedRevision,
        attachmentGeneration: input.attachmentGeneration,
        sandboxBindingRef: input.sandboxBindingRef,
        targets: input.targets,
        ...(input.createOriginPhysicalEpoch !== undefined
          ? { createOriginPhysicalEpoch: input.createOriginPhysicalEpoch }
          : {}),
        ...(input.now !== undefined ? { now: input.now } : {}),
      });
    },
    releaseVolumeAttachment: async (input) =>
      releaseWorkerStorageAttachment(options.coreDb, {
        storageRef: input.storageRef,
        expectedRevision: input.expectedRevision,
        attachmentGeneration: input.attachmentGeneration,
        cleanupProved: input.cleanupProved,
        ...(input.sandboxBindingRef !== undefined
          ? { sandboxBindingRef: input.sandboxBindingRef }
          : {}),
        ...(input.createOriginPhysicalEpoch !== undefined
          ? { createOriginPhysicalEpoch: input.createOriginPhysicalEpoch }
          : {}),
        ...(input.initializedTargets !== undefined
          ? { initializedTargets: input.initializedTargets }
          : {}),
        ...(input.now !== undefined ? { now: input.now } : {}),
      }),
    classifyFailure: classifyExecutionError,
  });
}
