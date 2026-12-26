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
