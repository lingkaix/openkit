import { DrizzleError } from 'drizzle-orm/errors';

/** Safe fields explicitly authored by the failure owner; causal failures remain private. */
export interface OperationErrorOptions extends ErrorOptions {
  readonly details?: unknown;
  readonly path?: string[];
  /** Internal closed storage diagnostic check name (never projected to public callers). */
  readonly storageCheck?: string | undefined;
}

/** The single transport-neutral classified operation failure; status conveys no retry or rollback promise. */
export class OperationError extends Error {
  readonly details: unknown;
  readonly path: string[] | undefined;
  readonly storageCheck: string | undefined;

  constructor(
    readonly code: string,
    message: string,
    readonly status: number,
    options: OperationErrorOptions = {}
  ) {
    super(message, options);
    if (!Number.isInteger(status) || status < 400 || status > 599)
      throw new Error('OperationError requires an error semantic status.');
    this.name = 'OperationError';
    this.details = options.details;
    this.path = options.path;
    this.storageCheck = options.storageCheck;
  }
}

/** Only the authorized pre-effect capture gate may create this retryable refusal. */
export class WorkspaceCaptureAdmissionError extends OperationError {
  constructor(workspaceId: string) {
    super('workspace_frozen', 'Workspace is temporarily frozen.', 409, {
      details: {
        workspaceId,
        operation: 'capture',
        retryable: true,
        blockers: [
          { kind: 'publication', reason: 'frozen', reference: { workspaceId }, actions: [] },
        ],
      },
    });
  }
}

/** True when `error` is a SQLite driver error (`SqliteError` with a `SQLITE_*` code), without importing a native driver on Main. */
export function isSqliteError(error: unknown): error is Error & { readonly code: string } {
  if (!(error instanceof Error) || error.name !== 'SqliteError') return false;
  const code = (error as Error & { readonly code?: unknown }).code;
  return typeof code === 'string' && code.startsWith('SQLITE_');
}

/**
 * True when SQLite says that another connection holds the database. A retry can succeed, and the
 * error says nothing about the condition of the file. Drizzle puts its own error around the one of
 * the driver; no other wrapper is opened, because it can stand for a different failure.
 */
export function isSqliteLockError(error: unknown): boolean {
  const failure = error instanceof DrizzleError ? error.cause : error;
  return isSqliteError(failure) && /^(SQLITE_BUSY|SQLITE_LOCKED)(_|$)/.test(failure.code);
}
