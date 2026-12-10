import type { PortHold } from '@openkit/protocol';
import type { FsStore } from '../lib/store.js';
import type { OperationInvocationDependencies } from '../operation-composition.js';
import { WORKSPACE_ACCESS_DENIED } from '../operation-error.js';
import {
  ConvergenceRemovedError,
  OperationError,
  WorkspaceCaptureAdmissionError,
} from '../operation-error-core.js';
import { ControlStoreWorkerError } from './control-store-worker-client.js';
import type { CoreDb } from './db.js';
import {
  createWorkspaceBackup,
  inspectWorkspaceSnapshot,
  workspaceSnapshotOperationPolicy,
} from './workspace-backup.js';
import {
  admitWorkspaceLifecycle,
  commitWorkspaceLifecycle,
  readWorkspaceLifecycleReceipt,
} from './workspace-lifecycle.js';
import {
  bindWorkspacePort,
  type WorkspacePort,
  type WorkspaceRefusalCode,
} from './workspace-port.js';

/** Composition wiring inputs for NanoCore's production P09 `WorkspacePort`. */
export interface ProductionWorkspacePortOptions {
  readonly coreDb: CoreDb;
  readonly store?: FsStore;
  readonly snapshotDependencies: OperationInvocationDependencies;
}

function classifyWorkspaceError(error: unknown): {
  readonly status: 'refused-before-post' | 'unknown-after-post';
  readonly code: WorkspaceRefusalCode;
  readonly message: string;
  readonly holds?: readonly PortHold[];
} {
  if (error instanceof ControlStoreWorkerError) {
    return {
      status: error.commit === 'unknown' ? 'unknown-after-post' : 'refused-before-post',
      code: 'recovery_required',
      message: error.message,
    };
  }
  if (error instanceof ConvergenceRemovedError) {
    return {
      status: 'refused-before-post',
      code: 'convergence_removed',
      message: error.message,
    };
  }
  if (error instanceof WorkspaceCaptureAdmissionError) {
    return {
      status: 'refused-before-post',
      code: 'workspace_frozen',
      message: error.message,
    };
  }
  if (error instanceof OperationError) {
    if (error.code === WORKSPACE_ACCESS_DENIED.code || error.status === 403) {
      return { status: 'refused-before-post', code: 'access_denied', message: error.message };
    }
    if (error.code === 'workspace_deletion_blocked') {
      const holdRecordIds =
        typeof error.details === 'object' &&
        error.details !== null &&
        'holdRecordIds' in error.details &&
        Array.isArray((error.details as { readonly holdRecordIds?: unknown }).holdRecordIds)
          ? (error.details as { readonly holdRecordIds: readonly string[] }).holdRecordIds
          : [];
      const holds: PortHold[] = holdRecordIds.map((holdId) => ({
        owner: 'workspace',
        reason: `deletion_hold:${holdId}`,
        exit: 'human',
        exitAction: 'Release retention hold before deleting archived Workspace.',
      }));
      return {
        status: 'refused-before-post',
        code: 'deletion_blocked',
        message: error.message,
        ...(holds.length > 0 ? { holds } : {}),
      };
    }
    if (error.code === 'request-conflict' || error.code === 'idempotency_key_conflict') {
      return {
        status: 'refused-before-post',
        code: 'idempotency_conflict',
        message: error.message,
      };
    }
    if (error.code === 'recovery_required' || error.code === 'recovery-required') {
      return { status: 'refused-before-post', code: 'recovery_required', message: error.message };
    }
    return { status: 'refused-before-post', code: 'lifecycle_conflict', message: error.message };
  }
  return {
    status: 'refused-before-post',
    code: 'lifecycle_conflict',
    message: error instanceof Error ? error.message : 'Workspace lifecycle operation failed.',
  };
}

/** Creates the production P09 `WorkspacePort` bound to `admitWorkspaceLifecycle`, `commitWorkspaceLifecycle`, and snapshot owners. */
export function createProductionWorkspacePort(
  options: ProductionWorkspacePortOptions
): WorkspacePort {
  return bindWorkspacePort({
    admitLifecycle: (workspaceId, actor, destructive) =>
      admitWorkspaceLifecycle(
        {
          coreDb: options.coreDb,
          workspaceId,
          ...(options.store !== undefined ? { store: options.store } : {}),
        },
        actor,
        destructive
      ),
    readLifecycleReceipt: (workspaceId, command, requestId, inputHash) =>
      readWorkspaceLifecycleReceipt(
        { coreDb: options.coreDb, workspaceId },
        command,
        requestId,
        inputHash
      ),
    commitLifecycle: (input) =>
      commitWorkspaceLifecycle(
        {
          coreDb: options.coreDb,
          workspaceId: input.workspaceId,
          ...(options.store !== undefined ? { store: options.store } : {}),
        },
        input.freeze,
        input.edge,
        input.expectedFact,
        {
          ...(input.actor !== undefined ? { actor: input.actor } : {}),
          ...(input.currentAuthority !== undefined
            ? { currentAuthority: input.currentAuthority }
            : {}),
          ...(input.nextGeneration !== undefined ? { generation: input.nextGeneration } : {}),
          ...(input.deleteAfter !== undefined ? { deleteAfter: input.deleteAfter } : {}),
          ...(input.receipt !== undefined ? { receipt: input.receipt } : {}),
        }
      ),
    createSnapshot: (backupInput) => createWorkspaceBackup(backupInput),
    inspectSnapshot: (input) => {
      const owned = workspaceSnapshotOperationPolicy(options.snapshotDependencies, input.context);
      return inspectWorkspaceSnapshot(
        { workspaceId: input.workspaceId, backupId: input.backupId },
        owned,
        input.freeze
      );
    },
    restoreSnapshot: async () => {
      throw new ConvergenceRemovedError('B-1');
    },
    classifyFailure: classifyWorkspaceError,
  });
}
