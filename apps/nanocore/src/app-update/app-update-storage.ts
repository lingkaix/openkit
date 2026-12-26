import type { AppUpdatePreflightResponse } from '@openkit/app-api-schemas';
import { RequestIdSchema } from '@openkit/protocol';
import { hasAppUpdateStartHandoff } from '../audit-events.js';
import { isScopeAdmitted } from '../bootstrap/readiness.js';
import { projectTurnStatus, TurnStateSchema } from '../history/retained-work-metadata-v1.js';
import { OperationError } from '../operation-error.js';
import { ControlStoreWorkerError } from '../storage/control-store-worker-error.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import {
  defineOwnerStorageOperations,
  StorageOperationRefusalError,
} from '../storage/core-write-operation-table.js';
import {
  authorizeServerCaller,
  CORE_CALLER,
  parseStorageCaller,
  type StorageCaller,
} from '../storage/storage-caller.js';
import { coreTarget, workspaceGenerationTarget } from '../storage/workspace-target.js';

interface CorePreflightPayload {
  readonly caller: StorageCaller;
}

interface WorkspacePreflightWorkspace {
  readonly workspaceId: string;
  readonly lifecycleState: string;
  readonly generation: number | null;
}

interface CorePreflightSnapshot {
  readonly queuedAdmissions: number;
  readonly openAttempts: number;
  readonly closingAttempts: number;
  readonly serverRunningTurns: number;
  readonly serverPendingTurns: number;
  readonly workspaces: readonly WorkspacePreflightWorkspace[];
}

interface WorkspaceTurnsPayload {
  readonly workspaceId: string;
  readonly caller: StorageCaller;
}

interface WorkspaceTurnCounts {
  readonly runningTurns: number;
  readonly pendingTurns: number;
}

interface StartHandoffPayload {
  readonly caller: StorageCaller;
  readonly requestId: string;
}

function countOpenTurnsInTx(tx: {
  readonly all: <Row>(sql: string, ...params: unknown[]) => Row[];
}): WorkspaceTurnCounts {
  const rows = tx.all<{ readonly status: string }>(
    `SELECT status
     FROM control_turns
     WHERE status NOT IN ('Completed', 'Failed', 'Cancelled')`
  );
  let runningTurns = 0;
  let pendingTurns = 0;
  for (const row of rows) {
    const parsedState = TurnStateSchema.safeParse(row.status);
    if (!parsedState.success) {
      throw new StorageOperationRefusalError('recovery_required', {
        owner: 'Entry',
        check: 'control_turns.status',
        stage: 'read',
      });
    }
    const projected = projectTurnStatus(parsedState.data);
    if (projected === 'pending') pendingTurns += 1;
    else if (projected === 'running') runningTurns += 1;
  }
  return { runningTurns, pendingTurns };
}

function invalidRequest(check: string): StorageOperationRefusalError {
  return new StorageOperationRefusalError('invalid_request', {
    owner: 'Entry',
    check,
    stage: 'validate',
  });
}

function assertObject(value: unknown, check: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw invalidRequest(check);
  }
  return value as Record<string, unknown>;
}

/** Sealed App-update storage reads on Core and Workspace databases. */
export const appUpdateStorageOperations = defineOwnerStorageOperations('Entry', {
  readCorePreflight: {
    kind: 'read',
    op: 'app-update.read-core-preflight',
    families: ['core'],
    validateInput: (value: unknown): CorePreflightPayload => {
      const input = assertObject(value, 'app-update.read-core-preflight');
      return { caller: parseStorageCaller(input.caller) };
    },
    bindSubject: () => 'core',
    authorize: (_ctx, payload: CorePreflightPayload) => authorizeServerCaller(payload.caller),
    validateOutput: (value: unknown): CorePreflightSnapshot => value as CorePreflightSnapshot,
    handler: (ctx): CorePreflightSnapshot => {
      const queuedRow = ctx.tx.get<{ readonly count: number }>(
        `SELECT COUNT(*) AS count FROM scheduler_admission_entries WHERE status = 'queued'`
      );
      const workspaces = ctx.tx.all<WorkspacePreflightWorkspace>(
        `SELECT workspace_id AS workspaceId,
                lifecycle_state AS lifecycleState,
                active_db_generation AS generation
         FROM workspace_registry
         WHERE lifecycle_state <> 'deleted'
         ORDER BY workspace_id`
      );
      const attempts = ctx.tx.get<{ readonly open: number; readonly closing: number }>(
        `SELECT COUNT(*) FILTER (WHERE phase = 'open') AS open,
                COUNT(*) FILTER (WHERE phase = 'closing') AS closing
         FROM scheduler_execution_attempts`
      );
      const serverTurns = countOpenTurnsInTx(ctx.tx);

      return {
        queuedAdmissions: queuedRow?.count ?? 0,
        openAttempts: attempts?.open ?? 0,
        closingAttempts: attempts?.closing ?? 0,
        serverRunningTurns: serverTurns.runningTurns,
        serverPendingTurns: serverTurns.pendingTurns,
        workspaces,
      };
    },
  },

  readWorkspaceTurns: {
    kind: 'read',
    op: 'app-update.read-workspace-turns',
    families: ['workspace'],
    validateInput: (value: unknown): WorkspaceTurnsPayload => {
      const input = assertObject(value, 'app-update.read-workspace-turns');
      if (typeof input.workspaceId !== 'string' || input.workspaceId.length === 0) {
        throw invalidRequest('workspaceId');
      }
      return {
        workspaceId: input.workspaceId,
        caller: parseStorageCaller(input.caller),
      };
    },
    bindSubject: (payload: WorkspaceTurnsPayload) => `workspace:${payload.workspaceId}`,
    authorize: (_ctx, payload: WorkspaceTurnsPayload) => authorizeServerCaller(payload.caller),
    validateOutput: (value: unknown): WorkspaceTurnCounts => value as WorkspaceTurnCounts,
    handler: (ctx): WorkspaceTurnCounts => countOpenTurnsInTx(ctx.tx),
  },

  hasStartHandoff: {
    kind: 'read',
    op: 'app-update.has-start-handoff',
    families: ['core'],
    validateInput: (value: unknown): StartHandoffPayload => {
      const input = assertObject(value, 'app-update.has-start-handoff');
      const parsedRequestId = RequestIdSchema.safeParse(input.requestId);
      if (!parsedRequestId.success) {
        throw invalidRequest('requestId');
      }
      return {
        caller: parseStorageCaller(input.caller),
        requestId: parsedRequestId.data,
      };
    },
    bindSubject: () => 'core',
    authorize: (_ctx, payload: StartHandoffPayload) => authorizeServerCaller(payload.caller),
    validateOutput: (value: unknown): boolean => value as boolean,
    handler: (ctx, payload: StartHandoffPayload): boolean =>
      hasAppUpdateStartHandoff(ctx.tx, payload.requestId),
  },
});

const UNAVAILABLE_OBSERVATION_MESSAGE = 'Deployment work observation is unavailable.';

/**
 * Observes content-free active-work counts across Core and every non-deleted
 * Workspace off Main. Fails closed when any Workspace cannot be inspected rather than claiming idle.
 */
export async function observeAppUpdatePreflight(input: {
  readonly dataRoot: string;
  readonly caller?: StorageCaller | undefined;
  readonly inFlightCommands?: (() => number) | undefined;
  readonly now?: (() => number) | undefined;
  readonly signal?: AbortSignal | undefined;
}): Promise<AppUpdatePreflightResponse> {
  const { dataRoot, signal } = input;
  if (!input.inFlightCommands) {
    throw new OperationError('app_update_unavailable', UNAVAILABLE_OBSERVATION_MESSAGE, 503);
  }
  const caller = input.caller ?? CORE_CALLER;
  const now = input.now ?? Date.now;
  const client = getCoreStorageClient(dataRoot);
  try {
    const coreSnapshot = await client.read(
      coreTarget(dataRoot),
      appUpdateStorageOperations.ops.readCorePreflight,
      { caller },
      { signal }
    );

    let runningTurns = coreSnapshot.serverRunningTurns;
    let pendingTurns = coreSnapshot.serverPendingTurns;
    for (const workspace of coreSnapshot.workspaces) {
      if (
        workspace.lifecycleState === 'restoring' ||
        workspace.generation === null ||
        !isScopeAdmitted(dataRoot, 'workspace', workspace.workspaceId)
      ) {
        throw new OperationError('app_update_unavailable', UNAVAILABLE_OBSERVATION_MESSAGE, 503);
      }
      const counts = await client.read(
        workspaceGenerationTarget(dataRoot, workspace.workspaceId, workspace.generation),
        appUpdateStorageOperations.ops.readWorkspaceTurns,
        { workspaceId: workspace.workspaceId, caller },
        { signal }
      );
      runningTurns += counts.runningTurns;
      pendingTurns += counts.pendingTurns;
    }

    const inFlightCommands = input.inFlightCommands();
    if (!Number.isInteger(inFlightCommands) || inFlightCommands < 0) {
      throw new OperationError('app_update_unavailable', UNAVAILABLE_OBSERVATION_MESSAGE, 503);
    }
    const counts = {
      runningTurns,
      pendingTurns,
      queuedAdmissions: coreSnapshot.queuedAdmissions,
      openAttempts: coreSnapshot.openAttempts,
      closingAttempts: coreSnapshot.closingAttempts,
      inFlightCommands,
    };

    return {
      observedAt: new Date(now()).toISOString(),
      workspaceCount: coreSnapshot.workspaces.length,
      counts,
      state: Object.values(counts).every((count) => count === 0) ? 'idle' : 'busy',
    };
  } catch (error) {
    if (error instanceof OperationError) {
      if (
        error.code === 'app_update_unavailable' ||
        error.code === 'forbidden' ||
        error.code === 'invalid_request'
      ) {
        throw error;
      }
      throw new OperationError('app_update_unavailable', UNAVAILABLE_OBSERVATION_MESSAGE, 503, {
        cause: error,
      });
    }
    if (error instanceof StorageOperationRefusalError) {
      if (error.code === 'forbidden' || error.code === 'invalid_request') {
        throw new OperationError(error.code, error.message, error.status, { cause: error });
      }
      throw new OperationError('app_update_unavailable', UNAVAILABLE_OBSERVATION_MESSAGE, 503, {
        cause: error,
      });
    }
    if (error instanceof ControlStoreWorkerError) {
      throw new OperationError('app_update_unavailable', UNAVAILABLE_OBSERVATION_MESSAGE, 503, {
        cause: error,
      });
    }
    throw error;
  }
}

/** Checks off Main whether Core previously recorded a successful start handoff for `requestId`. */
export async function hasAppUpdateStartHandoffOffMain(
  dataRoot: string,
  requestId: string,
  caller: StorageCaller = CORE_CALLER,
  signal?: AbortSignal
): Promise<boolean> {
  try {
    return await getCoreStorageClient(dataRoot).read(
      coreTarget(dataRoot),
      appUpdateStorageOperations.ops.hasStartHandoff,
      { caller, requestId },
      { signal }
    );
  } catch (error) {
    if (error instanceof StorageOperationRefusalError) {
      throw new OperationError(error.code, error.message, error.status, { cause: error });
    }
    if (error instanceof ControlStoreWorkerError) {
      throw new OperationError('app_update_unavailable', UNAVAILABLE_OBSERVATION_MESSAGE, 503, {
        cause: error,
      });
    }
    throw error;
  }
}
