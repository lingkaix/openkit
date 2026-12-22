import type { AppUpdatePreflightResponse } from '@openkit/app-api-schemas';
import { canonicalJsonText, RequestIdSchema } from '@openkit/protocol';
import { z } from 'zod';
import { hasAppUpdateStartHandoff } from '../audit-events.js';
import { isScopeAdmitted } from '../bootstrap/readiness.js';
import { OperationError } from '../operation-error.js';
import { KernelGrantStepSchema } from '../runtime/execution-step-journal.js';
import { commandInputHash } from '../storage/control-store-input.js';
import { ControlStoreWorkerError } from '../storage/control-store-worker-error.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import {
  defineOwnerStorageOperations,
  StorageOperationRefusalError,
  type StorageReadTx,
} from '../storage/core-write-operation-table.js';
import { projectTurnStatus, TurnStateSchema } from '../storage/retained-work-metadata-v1.js';
import {
  authorizeServerCaller,
  CORE_CALLER,
  parseStorageCaller,
  type StorageCaller,
} from '../storage/storage-caller.js';
import {
  mapWorkerBackendSessionRow,
  type WorkerBackendSessionRow,
  workerBackendSessionSelectSql,
} from '../storage/worker-backend-session-storage-ops.js';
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

const RouteHashSchema = z.string().regex(/^[a-f0-9]{64}$/);
const WorkerRouteBindingSchema = z
  .strictObject({
    version: z.literal(1),
    operationId: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    generation: z.string().regex(/^[1-9][0-9]*$/),
    deadline: z.iso.datetime({ precision: 3 }),
    control: RouteHashSchema,
    inference: RouteHashSchema,
    capability: RouteHashSchema,
    harnessInstanceId: z.string().min(1),
    harnessOperationId: RouteHashSchema,
    harnessSequence: z.number().int().nonnegative().safe(),
  })
  .refine((value) => new Set([value.control, value.inference, value.capability]).size === 3);

const WorkerRecoveryProofSchema = z.object({
  version: z.literal(1),
  sessionCompatibilityKey: z.string().nullable().default(null),
  heartbeatTimeoutMs: z.number().int().positive(),
  heartbeatDeadline: z.iso.datetime(),
  startupDeadline: z.iso.datetime(),
  lastAcceptedHeartbeatAt: z.iso.datetime().nullable(),
  lastWorkerSequence: z.number().int().nonnegative().nullable(),
  recoveryState: z.enum(['awaiting-reconnect', 'needs-evidence']).nullable(),
  recoveryDeadline: z.iso.datetime().nullable(),
  workerProcessKeyHash: z.string().nullable().default(null),
});

interface ClosingAttemptRow {
  readonly attemptId: string;
  readonly workspaceId: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly launchId: string | null;
  readonly inputRef: string | null;
  readonly bindingRef: string | null;
  readonly operationId: string | null;
  readonly deadline: string | null;
  readonly phase: string;
  readonly disposition: string;
  readonly backendId: string | null;
  readonly admissionQueueEntryId: string | null;
  readonly admissionWorkspaceId: string | null;
  readonly admissionThreadId: string | null;
  readonly admissionTurnId: string | null;
}

type BackendSessionWithRecoveryRow = WorkerBackendSessionRow & {
  readonly worker_recovery_json: string | null;
  readonly worker_route_binding_json: string | null;
};

function refuseHoldEvidence(check: string, cause?: unknown): never {
  throw new StorageOperationRefusalError(
    'recovery_required',
    { owner: 'Entry', check, stage: 'read' },
    cause === undefined ? undefined : { cause }
  );
}

/**
 * Classifies one closing NanoHost attempt using Execution's exact session row, lineage, canonical
 * recovery proof, route binding, and completed Core kernel grant. Any contradictory or malformed
 * evidence fails closed instead of suppressing live work.
 */
function isVerifiedNeedsEvidenceHoldInTx(
  coreTx: StorageReadTx,
  ownerTx: StorageReadTx | null,
  attempt: ClosingAttemptRow
): boolean {
  if (!ownerTx) {
    refuseHoldEvidence('nanohost-hold-store-missing');
  }
  const baseSelect = workerBackendSessionSelectSql();
  const row = ownerTx.get<BackendSessionWithRecoveryRow>(
    `${baseSelect.replace(
      'FROM worker_backend_sessions',
      ', worker_recovery_json, worker_route_binding_json FROM worker_backend_sessions'
    )} WHERE attempt_id = ?`,
    attempt.attemptId
  );
  if (!row) {
    if (attempt.deadline !== null) {
      refuseHoldEvidence('nanohost-hold-session-missing');
    }
    return false;
  }

  let session: ReturnType<typeof mapWorkerBackendSessionRow>;
  try {
    session = mapWorkerBackendSessionRow(row);
  } catch (cause) {
    throw new StorageOperationRefusalError(
      'recovery_required',
      { owner: 'Entry', check: 'nanohost-hold-session-row', stage: 'read' },
      { cause }
    );
  }

  if (
    session.attemptId !== attempt.attemptId ||
    session.workspaceId !== attempt.workspaceId ||
    session.threadId !== attempt.threadId ||
    session.turnId !== attempt.turnId ||
    attempt.launchId === null ||
    session.launchId !== attempt.launchId ||
    attempt.inputRef === null ||
    session.packageSnapshotId !== attempt.inputRef ||
    attempt.bindingRef === null ||
    session.sandboxBindingRef !== attempt.bindingRef ||
    session.backendKind !== 'nanohost'
  ) {
    refuseHoldEvidence('nanohost-hold-lineage-mismatch');
  }

  if (row.worker_recovery_json === null) {
    return false;
  }

  let proof: z.output<typeof WorkerRecoveryProofSchema>;
  try {
    const parsedRaw = JSON.parse(row.worker_recovery_json) as unknown;
    if (canonicalJsonText(parsedRaw) !== row.worker_recovery_json) {
      refuseHoldEvidence('nanohost-hold-recovery-noncanonical');
    }
    proof = WorkerRecoveryProofSchema.parse(parsedRaw);
  } catch (cause) {
    if (cause instanceof StorageOperationRefusalError) throw cause;
    throw new StorageOperationRefusalError(
      'recovery_required',
      { owner: 'Entry', check: 'nanohost-hold-recovery-proof', stage: 'read' },
      { cause }
    );
  }

  if (proof.recoveryState !== 'needs-evidence') {
    return false;
  }

  // A needs-evidence exclusion requires the complete submitted Core lease and NanoHost route binding.
  if (
    attempt.operationId === null ||
    attempt.deadline === null ||
    attempt.operationId !==
      commandInputHash({
        attemptId: attempt.attemptId,
        inputRef: attempt.inputRef,
        operation: 'submit',
      }) ||
    typeof row.worker_route_binding_json !== 'string'
  ) {
    refuseHoldEvidence('nanohost-hold-submit-coordinates');
  }

  let routeBinding: z.output<typeof WorkerRouteBindingSchema>;
  try {
    const parsedRoute = JSON.parse(row.worker_route_binding_json) as unknown;
    if (canonicalJsonText(parsedRoute) !== row.worker_route_binding_json) {
      refuseHoldEvidence('nanohost-hold-route-noncanonical');
    }
    routeBinding = WorkerRouteBindingSchema.parse(parsedRoute);
  } catch (cause) {
    if (cause instanceof StorageOperationRefusalError) throw cause;
    throw new StorageOperationRefusalError(
      'recovery_required',
      { owner: 'Entry', check: 'nanohost-hold-route-binding', stage: 'read' },
      { cause }
    );
  }

  if (
    routeBinding.operationId !== attempt.operationId ||
    routeBinding.deadline !== attempt.deadline
  ) {
    refuseHoldEvidence('nanohost-hold-route-mismatch');
  }

  const stepRow = coreTx.get<{ readonly state: string; readonly invocationJson: string }>(
    `SELECT state, invocation_json AS invocationJson
     FROM control_execution_steps
     WHERE execution_id = ? AND invocation_id = ?`,
    attempt.attemptId,
    attempt.operationId
  );
  if (!stepRow || stepRow.state !== 'completed') {
    refuseHoldEvidence('nanohost-hold-kernel-grant-missing');
  }
  let kernelGrant: z.output<typeof KernelGrantStepSchema>;
  try {
    const parsedInvocation = JSON.parse(stepRow.invocationJson) as {
      readonly carriage?: { readonly kernelGrant?: unknown };
    };
    kernelGrant = KernelGrantStepSchema.parse(parsedInvocation?.carriage?.kernelGrant);
  } catch (cause) {
    throw new StorageOperationRefusalError(
      'recovery_required',
      { owner: 'Entry', check: 'nanohost-hold-kernel-grant-shape', stage: 'read' },
      { cause }
    );
  }

  const { grant } = kernelGrant;
  if (
    grant.deadline === null ||
    grant.backendId !== 'nanohost' ||
    grant.attemptId !== attempt.attemptId ||
    grant.turnId !== attempt.turnId ||
    grant.operationId !== attempt.operationId ||
    grant.inputRef !== attempt.inputRef ||
    grant.bindingRef !== attempt.bindingRef ||
    grant.deadline !== attempt.deadline ||
    grant.generation !== routeBinding.generation ||
    grant.execution.owner.kind !== 'server' ||
    grant.execution.executionId !== attempt.attemptId
  ) {
    refuseHoldEvidence('nanohost-hold-kernel-grant-mismatch');
  }

  return true;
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
      const attempts = ctx.tx.all<ClosingAttemptRow>(
        `SELECT attempt.attempt_id AS attemptId,
                attempt.workspace_id AS workspaceId,
                attempt.thread_id AS threadId,
                attempt.turn_id AS turnId,
                attempt.launch_id AS launchId,
                attempt.input_ref AS inputRef,
                attempt.binding_ref AS bindingRef,
                attempt.operation_id AS operationId,
                attempt.deadline AS deadline,
                attempt.phase AS phase,
                attempt.disposition AS disposition,
                admission.backend_id AS backendId,
                admission.queue_entry_id AS admissionQueueEntryId,
                admission.workspace_id AS admissionWorkspaceId,
                admission.thread_id AS admissionThreadId,
                admission.turn_id AS admissionTurnId
         FROM scheduler_execution_attempts AS attempt
         LEFT JOIN scheduler_admission_entries AS admission
           ON admission.queue_entry_id = attempt.queue_entry_id
         WHERE attempt.phase IN ('open', 'closing')
         ORDER BY attempt.attempt_id`
      );

      for (const attempt of attempts) {
        if (
          attempt.admissionQueueEntryId === null ||
          attempt.admissionWorkspaceId !== attempt.workspaceId ||
          attempt.admissionThreadId !== attempt.threadId ||
          attempt.admissionTurnId !== attempt.turnId ||
          attempt.backendId === null
        ) {
          refuseHoldEvidence('attempt-admission-lineage-mismatch');
        }
      }

      const heldAttemptIds = new Set<string>();
      for (const attempt of attempts) {
        if (attempt.backendId !== 'nanohost' || attempt.phase !== 'closing') {
          continue;
        }
        if (isVerifiedNeedsEvidenceHoldInTx(ctx.tx, ctx.ownerTx ?? null, attempt)) {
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
        { workspaceId: workspace.workspaceId, caller, heldTurnIds: coreSnapshot.heldTurnIds },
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
