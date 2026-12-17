import { OperationError } from './operation-error-core.js';

export {
  ConvergenceRemovedError,
  OperationError,
  type OperationErrorOptions,
  WorkspaceCaptureAdmissionError,
} from './operation-error-core.js';

import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import type { PiAiFailure } from './llm/pi-ai-failure.js';
import type { ControlCapabilityAdmissionFailure } from './storage/control-store-capability.js';
import { ControlStoreNoSpaceError } from './storage/control-store-config.js';
import { ControlStoreWorkerError } from './storage/control-store-worker-error.js';

/** Fixed public Workspace denial facts shared by existing error subclasses and transport-neutral callers. */
export const WORKSPACE_ACCESS_DENIED = {
  code: 'workspace_access_denied',
  message: 'Workspace access denied.',
  status: 403,
} as const;

/** True when `error` is a SQLite driver error (`SqliteError` with a `SQLITE_*` code), without importing a native driver on Main. */
export function isSqliteError(error: unknown): error is Error & { readonly code: string } {
  if (!(error instanceof Error) || error.name !== 'SqliteError') return false;
  const code = (error as Error & { readonly code?: unknown }).code;
  return typeof code === 'string' && code.startsWith('SQLITE_');
}

/** Whitelists shared HTTP/MCP failure fields; only known native error classes can establish storage contention, never arbitrary thrown objects. */
export function projectOperationError(error: unknown) {
  const storageBusy =
    (error instanceof ControlStoreWorkerError && error.code === 'busy') ||
    (isSqliteError(error) && /^(SQLITE_BUSY|SQLITE_LOCKED)(_|$)/.test(error.code));
  const noSpace =
    error instanceof ControlStoreNoSpaceError ||
    (error instanceof ControlStoreWorkerError &&
      error.code === 'no-space' &&
      error.commit === 'not-committed');
  // A lock refusal does not establish rollback across COMMIT or the worker reply gap.
  // The projection below keeps the fixed sentence and drops the Error object, so the chain is logged first.
  if (noSpace || storageBusy) {
    try {
      logRedactedErrorCause(
        noSpace ? 'operation.storage_no_space' : 'operation.storage_unavailable',
        error
      );
    } catch {
      // Optional diagnostics cannot replace the storage projection.
    }
  }
  const failure = noSpace
    ? new OperationError(
        'operation_storage_no_space',
        'Storage capacity is unavailable. Free storage space before submitting new work.',
        507,
        { cause: error }
      )
    : storageBusy
      ? new OperationError(
          'operation_storage_unavailable',
          'Storage is busy. Inspect the original request outcome before retrying.',
          503,
          { cause: error }
        )
      : error;
  if (!(failure instanceof OperationError)) return undefined;
  return {
    code: failure.code,
    message: failure.message,
    status: failure.status,
    ...(failure.details === undefined ? {} : { details: failure.details }),
    ...(failure.path === undefined ? {} : { path: failure.path }),
  };
}

/**
 * Validation failure that can be returned to UI clients as a typed API error.
 */
export class TurnStartValidationError extends Error {
  /** Protocol API error code. */
  public readonly code: string;
  /** HTTP status for the validation failure. */
  public readonly status: number;

  /**
   * Creates a turn-start validation error.
   *
   * @param code Protocol API error code.
   * @param message User-facing error message.
   * @param status HTTP status code.
   */
  public constructor(code: string, message: string, status = 400, options?: ErrorOptions) {
    super(message, options);
    this.name = 'TurnStartValidationError';
    this.code = code;
    this.status = status;
  }
}

/** Error raised when one idempotency key is reused for different command input. */
export class IdempotencyKeyConflictError extends Error {
  /** Stable protocol API error code. */
  public readonly code = 'idempotency_key_conflict';
  /** HTTP response status. */
  public readonly status = 409;

  /** Creates an idempotency key conflict error. */
  public constructor() {
    super('The requestId was already used for different command input.');
    this.name = 'IdempotencyKeyConflictError';
  }
}

/**
 * Error raised by worker control request validation.
 */
export class WorkerControlGatewayError extends Error {
  /** Stable machine-readable error code. */
  public readonly code: string;
  /** HTTP status that routes should use when projecting this error. */
  public readonly status: number;

  /**
   * Creates a worker control gateway error.
   *
   * @param code Stable error code.
   * @param message Human-readable message.
   * @param status HTTP status.
   */
  public constructor(code: string, message: string, status: number, options?: ErrorOptions) {
    super(message, options);
    this.name = 'WorkerControlGatewayError';
    this.code = code;
    this.status = status;
  }
}

/** One failure projection; the original exception stays private and never supplies classification. */
export class GatewayAttemptFailure extends Error {
  /** Boundary-produced or owner-assigned failure evidence. */
  public readonly failure: PiAiFailure;
  /** Local member checks may advance but are never retried as reached Provider attempts. */
  public readonly beforeDispatch: boolean;
  /** Creates a typed private failure without inventing upstream status. */
  public constructor(failure: PiAiFailure, original?: unknown, beforeDispatch = false) {
    super('Provider attempt failed.', { cause: original });
    this.failure = failure;
    this.beforeDispatch = beforeDispatch;
  }
}

/** Uses the same trusted class boundary as existing operation error projection. */
export function projectControlCapabilityFailure(error: unknown) {
  const failure =
    error instanceof WorkerControlGatewayError ||
    error instanceof TurnStartValidationError ||
    error instanceof OperationError
      ? error
      : undefined;
  if (!failure) return undefined;
  const kind =
    failure instanceof WorkerControlGatewayError
      ? ('mcp' as const)
      : failure instanceof TurnStartValidationError
        ? ('turn' as const)
        : ('operation' as const);
  return { kind, code: failure.code, message: failure.message, status: failure.status };
}
/** Restores the same public owner class; arbitrary native exceptions have no projection. */
export function restoreControlCapabilityFailure(
  value: Exclude<ControlCapabilityAdmissionFailure, { kind: 'unknown' }>
): Error {
  if (value.kind === 'mcp')
    return new WorkerControlGatewayError(value.code, value.message, value.status);
  if (value.kind === 'turn')
    return new TurnStartValidationError(value.code, value.message, value.status);
  if (value.code === 'capability_request_reused')
    return new GatewayAttemptFailure({ kind: 'invalid_request', settled: true });
  return new OperationError(value.code, value.message, value.status);
}
