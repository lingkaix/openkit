import type { AppUpdatePreflightResponse } from '@openkit/app-api-schemas';
import { RequestIdSchema } from '@openkit/protocol';
import { z } from 'zod';
import { hasAppUpdateStartHandoff } from '../audit-events.js';
import { isScopeAdmitted } from '../bootstrap/readiness.js';
import { OperationError } from '../operation-error.js';
import { ControlStoreWorkerError } from '../storage/control-store-worker-error.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import {
  defineOwnerStorageOperations,
  StorageOperationRefusalError,
} from '../storage/core-write-operation-table.js';
import { projectTurnStatus, TurnStateSchema } from '../storage/retained-work-metadata-v1.js';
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
  readonly heldTurnIds: readonly string[];
  readonly workspaces: readonly WorkspacePreflightWorkspace[];
}

interface WorkspaceTurnsPayload {
  readonly workspaceId: string;
  readonly caller: StorageCaller;
  readonly heldTurnIds: readonly string[];
}

interface WorkspaceTurnCounts {
  readonly runningTurns: number;
  readonly pendingTurns: number;
}

interface StartHandoffPayload {
  readonly caller: StorageCaller;
  readonly requestId: string;
}

const HeldTurnIdsSchema = z.array(z.string().min(1));

function isNeedsEvidenceRecovery(workerRecoveryJson: string | null): boolean {
  if (workerRecoveryJson === null) return false;
  try {
    const parsed = JSON.parse(workerRecoveryJson) as { readonly recoveryState?: unknown };
    return parsed.recoveryState === 'needs-evidence';
  } catch {
    return false;
  }
}

function countOpenTurnsInTx(
  tx: { readonly all: <Row>(sql: string, ...params: unknown[]) => Row[] },
  heldTurnIds: ReadonlySet<string>
): WorkspaceTurnCounts {
  const rows = tx.all<{ readonly id: string; readonly status: string }>(
    `SELECT id, status
     FROM control_turns
     WHERE status NOT IN ('Completed', 'Failed', 'Cancelled')`
  );
  let runningTurns = 0;
  let pendingTurns = 0;
  for (const row of rows) {
    if (heldTurnIds.has(row.id)) continue;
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

/** Sealed App-update storage reads on Core, NanoHost (read-only owner view), and Workspace databases. */
export const appUpdateStorageOperations = defineOwnerStorageOperations('Entry', {
  readCorePreflight: {
    kind: 'read',
    op: 'app-update.read-core-preflight',
    families: ['core'],
    readsOwnerOf: () => ({ scope: 'nanohost' as const }),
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
      const attempts = ctx.tx.all<{
        readonly attemptId: string;
        readonly turnId: string;
        readonly phase: string;
        readonly backendId: string;
      }>(
        `SELECT attempt.attempt_id AS attemptId,
                attempt.turn_id AS turnId,
                attempt.phase AS phase,
                admission.backend_id AS backendId
         FROM scheduler_execution_attempts AS attempt
         JOIN scheduler_admission_entries AS admission
           ON admission.queue_entry_id = attempt.queue_entry_id
          AND admission.workspace_id = attempt.workspace_id
          AND admission.thread_id = attempt.thread_id
          AND admission.turn_id = attempt.turn_id
         WHERE attempt.phase IN ('open', 'closing')
         ORDER BY attempt.attempt_id`
      );

      const heldAttemptIds = new Set<string>();
      for (const attempt of attempts) {
        if (attempt.backendId !== 'nanohost' || attempt.phase !== 'closing' || !ctx.ownerTx) {
          continue;
        }
        const backend = ctx.ownerTx.get<{ readonly workerRecoveryJson: string | null }>(
          `SELECT worker_recovery_json AS workerRecoveryJson
           FROM worker_backend_sessions
           WHERE attempt_id = ?`,
          attempt.attemptId
        );
        if (backend && isNeedsEvidenceRecovery(backend.workerRecoveryJson)) {
          heldAttemptIds.add(attempt.attemptId);
        }
      }

      const heldTurnIds = new Set<string>();
      for (const attempt of attempts) {
        if (heldAttemptIds.has(attempt.attemptId)) {
          heldTurnIds.add(attempt.turnId);
        }
      }
      // Another active attempt for that Turn still blocks maintenance.
      for (const attempt of attempts) {
        if (!heldAttemptIds.has(attempt.attemptId)) {
          heldTurnIds.delete(attempt.turnId);
        }
      }

      let openAttempts = 0;
      let closingAttempts = 0;
      for (const attempt of attempts) {
        if (heldAttemptIds.has(attempt.attemptId)) continue;
        if (attempt.phase === 'open') openAttempts += 1;
        if (attempt.phase === 'closing') closingAttempts += 1;
      }

      const serverTurns = countOpenTurnsInTx(ctx.tx, heldTurnIds);

      return {
        queuedAdmissions: queuedRow?.count ?? 0,
        openAttempts,
        closingAttempts,
        serverRunningTurns: serverTurns.runningTurns,
        serverPendingTurns: serverTurns.pendingTurns,
        heldTurnIds: [...heldTurnIds].sort(),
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
      const parsedHeld = HeldTurnIdsSchema.safeParse(input.heldTurnIds);
      if (!parsedHeld.success) {
        throw invalidRequest('heldTurnIds');
      }
      return {
        workspaceId: input.workspaceId,
        caller: parseStorageCaller(input.caller),
        heldTurnIds: parsedHeld.data,
      };
    },
    bindSubject: (payload: WorkspaceTurnsPayload) => `workspace:${payload.workspaceId}`,
    authorize: (_ctx, payload: WorkspaceTurnsPayload) => authorizeServerCaller(payload.caller),
    validateOutput: (value: unknown): WorkspaceTurnCounts => value as WorkspaceTurnCounts,
    handler: (ctx, payload: WorkspaceTurnsPayload): WorkspaceTurnCounts =>
      countOpenTurnsInTx(ctx.tx, new Set(payload.heldTurnIds)),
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
 * Observes content-free active-work counts across Core, NanoHost holds, and every non-deleted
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
        { workspaceId: workspace.workspaceId, caller, heldTurnIds: coreSnapshot.heldTurnIds },
        { signal }
      );
      runningTurns += counts.runningTurns;
      pendingTurns += counts.pendingTurns;
    }

    const inFlightCommands = Math.max(0, Math.trunc(input.inFlightCommands?.() ?? 0));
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
    if (error instanceof OperationError) throw error;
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
