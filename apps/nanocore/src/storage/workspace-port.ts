import type {
  PortHold,
  PortOutcome,
  PortReadBackKey,
  PortRefusal,
  PortResult,
} from '@openkit/protocol';
import type { Actor } from '../auth/identity.js';
import type { AdmittedOperationContext } from '../operation-contract.js';
import type { WorkspaceFrozenAdmission } from './control-store-worker-client.js';
import type { readWorkspaceLifecycle } from './db.js';
import type {
  inspectWorkspaceSnapshot,
  WorkspaceBackupCreateInput,
  WorkspaceBackupCreateResult,
} from './workspace-backup.js';

/** Closed refusal codes returned by P09 `WorkspacePort`. */
export type WorkspaceRefusalCode =
  | 'access_denied'
  | 'lifecycle_conflict'
  | 'deletion_blocked'
  | 'active_deletion_forbidden'
  | 'freeze_lease_required'
  | 'idempotency_conflict'
  | 'workspace_frozen'
  | 'convergence_removed'
  | 'recovery_required';

/** Contract lifecycle transition edge (`W1`–`W9`) owned by `WorkspacePort`. */
export type WorkspaceLifecycleEdge = 'W1' | 'W2' | 'W3' | 'W4' | 'W5' | 'W6' | 'W7' | 'W8' | 'W9';

/** Current durable Workspace lifecycle fact read from Core registry. */
export type WorkspaceLifecycleFact = NonNullable<ReturnType<typeof readWorkspaceLifecycle>>;

/** Idempotent lifecycle command receipt envelope. */
export interface WorkspaceLifecycleReceiptInput {
  readonly command: 'workspace.backup-restore' | 'workspace.lifecycle-delete';
  readonly requestId: string;
  readonly inputHash: string;
  readonly result: string;
}

/** Verified snapshot inspection result returned by `inspectWorkspaceSnapshot`. */
export type WorkspaceSnapshotInspection = Awaited<ReturnType<typeof inspectWorkspaceSnapshot>>;

/**
 * P09 Workspace public port (`apps/nanocore/src/storage/workspace-lifecycle.ts`).
 * Owns Workspace lifecycle admission, physical generation transitions (`W1`–`W9`),
 * deletion-blocker holds, snapshot creation/verification, and restore-over generation gating.
 */
export interface WorkspacePort {
  admitLifecycle(input: {
    readonly workspaceId: string;
    readonly actor: Actor;
    readonly destructive?: boolean;
  }): PortResult<{ readonly admitted: true }, WorkspaceRefusalCode> & {
    readonly holds?: readonly PortHold[];
  };

  readLifecycleReceipt(input: {
    readonly workspaceId: string;
    readonly command: WorkspaceLifecycleReceiptInput['command'];
    readonly requestId: string;
    readonly inputHash?: string;
  }): PortResult<string | undefined, WorkspaceRefusalCode>;

  transitionGeneration(input: {
    readonly workspaceId: string;
    readonly freeze: WorkspaceFrozenAdmission;
    readonly edge: WorkspaceLifecycleEdge;
    readonly expectedFact: WorkspaceLifecycleFact;
    readonly actor?: Actor;
    readonly currentAuthority?: () => void;
    readonly nextGeneration?: number;
    readonly deleteAfter?: boolean;
    readonly receipt?: WorkspaceLifecycleReceiptInput;
  }): Promise<PortOutcome<WorkspaceLifecycleFact, WorkspaceRefusalCode>>;

  createSnapshot(input: {
    readonly workspaceId: string;
    readonly requestId: string;
    readonly backupInput: WorkspaceBackupCreateInput;
  }): Promise<PortOutcome<WorkspaceBackupCreateResult, WorkspaceRefusalCode>>;

  inspectSnapshot(input: {
    readonly workspaceId: string;
    readonly backupId: string;
    readonly context: AdmittedOperationContext;
    readonly freeze?: WorkspaceFrozenAdmission;
  }): Promise<PortOutcome<WorkspaceSnapshotInspection, WorkspaceRefusalCode>>;

  /**
   * Restores a verified snapshot into a fresh physical Workspace generation (`W7` -> `W1`).
   * Currently fail-closed on `ConvergenceRemovedError('B-1')` (`GAP` until Phase R fill).
   */
  restoreSnapshot(input: {
    readonly workspaceId: string;
    readonly backupId: string;
    readonly expectedGeneration: number;
    readonly requestId: string;
    readonly actor: Actor;
  }): Promise<PortOutcome<WorkspaceLifecycleFact, WorkspaceRefusalCode>>;
}

/** Handle-free narrow composition dependencies used to bind P09 `WorkspacePort`. */
export interface WorkspacePortDependencies {
  admitLifecycle(workspaceId: string, actor: Actor, destructive: boolean): void;
  readLifecycleReceipt(
    workspaceId: string,
    command: WorkspaceLifecycleReceiptInput['command'],
    requestId: string,
    inputHash?: string
  ): string | undefined;
  commitLifecycle(input: {
    readonly workspaceId: string;
    readonly freeze: WorkspaceFrozenAdmission;
    readonly edge: WorkspaceLifecycleEdge;
    readonly expectedFact: WorkspaceLifecycleFact;
    readonly actor?: Actor;
    readonly currentAuthority?: () => void;
    readonly nextGeneration?: number;
    readonly deleteAfter?: boolean;
    readonly receipt?: WorkspaceLifecycleReceiptInput;
  }): Promise<WorkspaceLifecycleFact>;
  createSnapshot(backupInput: WorkspaceBackupCreateInput): Promise<WorkspaceBackupCreateResult>;
  inspectSnapshot(input: {
    readonly workspaceId: string;
    readonly backupId: string;
    readonly context: AdmittedOperationContext;
    readonly freeze?: WorkspaceFrozenAdmission;
  }): Promise<WorkspaceSnapshotInspection>;
  restoreSnapshot(input: {
    readonly workspaceId: string;
    readonly backupId: string;
    readonly expectedGeneration: number;
    readonly requestId: string;
    readonly actor: Actor;
  }): Promise<WorkspaceLifecycleFact>;
  classifyFailure(error: unknown): {
    readonly status: 'refused-before-post' | 'unknown-after-post';
    readonly code: WorkspaceRefusalCode;
    readonly message: string;
    readonly holds?: readonly PortHold[];
  };
}

function makeWorkspaceRefusal(
  code: WorkspaceRefusalCode,
  message: string,
  requestId?: string
): PortRefusal<WorkspaceRefusalCode> {
  return {
    code,
    message,
    owner: 'workspace',
    ...(requestId !== undefined ? { requestId } : {}),
  };
}

function makeWorkspaceReadBackKey(
  workspaceId: string,
  operation: string,
  requestId: string
): PortReadBackKey {
  return {
    owner: 'workspace',
    scope: { kind: 'workspace', workspaceId },
    operation,
    requestId,
  };
}

/** Binds P09 `WorkspacePort` to `admitWorkspaceLifecycle`, `commitWorkspaceLifecycle`, and snapshot owners. */
export function bindWorkspacePort(dependencies: WorkspacePortDependencies): WorkspacePort {
  const settle = async <T>(
    workspaceId: string,
    operation: string,
    requestId: string,
    run: () => Promise<T>
  ): Promise<PortOutcome<T, WorkspaceRefusalCode>> => {
    try {
      const value = await run();
      return { status: 'committed', value };
    } catch (error) {
      const classified = dependencies.classifyFailure(error);
      if (classified.status === 'unknown-after-post') {
        return {
          status: 'unknown-after-post',
          readBackKey: makeWorkspaceReadBackKey(workspaceId, operation, requestId),
          reason: classified.message,
        };
      }
      return {
        status: 'refused-before-post',
        refusal: makeWorkspaceRefusal(classified.code, classified.message, requestId),
      };
    }
  };

  return {
    admitLifecycle({ workspaceId, actor, destructive = false }) {
      try {
        dependencies.admitLifecycle(workspaceId, actor, destructive);
        return { ok: true, value: { admitted: true } };
      } catch (error) {
        const classified = dependencies.classifyFailure(error);
        return {
          ok: false,
          refusal: makeWorkspaceRefusal(classified.code, classified.message),
          ...(classified.holds ? { holds: classified.holds } : {}),
        };
      }
    },

    readLifecycleReceipt({ workspaceId, command, requestId, inputHash }) {
      try {
        const value = dependencies.readLifecycleReceipt(workspaceId, command, requestId, inputHash);
        return { ok: true, value };
      } catch (error) {
        const classified = dependencies.classifyFailure(error);
        return {
          ok: false,
          refusal: makeWorkspaceRefusal(classified.code, classified.message, requestId),
        };
      }
    },

    async transitionGeneration(input) {
      if (input.edge === 'W8' && input.expectedFact.state === 'active') {
        return {
          status: 'refused-before-post',
          refusal: makeWorkspaceRefusal(
            'active_deletion_forbidden',
            'Active Workspaces cannot be deleted directly; archive and drain work first.',
            input.receipt?.requestId
          ),
        };
      }
      return settle(
        input.workspaceId,
        `workspace.transition.${input.edge}`,
        input.receipt?.requestId ??
          `${input.workspaceId}:${input.edge}:${input.expectedFact.revision}`,
        () => dependencies.commitLifecycle(input)
      );
    },

    createSnapshot({ workspaceId, requestId, backupInput }) {
      return settle(workspaceId, 'workspace.createSnapshot', requestId, () =>
        dependencies.createSnapshot(backupInput)
      );
    },

    inspectSnapshot(input) {
      return settle(input.workspaceId, 'workspace.inspectSnapshot', input.backupId, () =>
        dependencies.inspectSnapshot(input)
      );
    },

    async restoreSnapshot(input) {
      if (input.expectedGeneration < 0) {
        return {
          status: 'refused-before-post',
          refusal: makeWorkspaceRefusal(
            'lifecycle_conflict',
            'Expected Workspace generation must be non-negative.',
            input.requestId
          ),
        };
      }
      return settle(input.workspaceId, 'workspace.restoreSnapshot', input.requestId, () =>
        dependencies.restoreSnapshot(input)
      );
    },
  };
}
