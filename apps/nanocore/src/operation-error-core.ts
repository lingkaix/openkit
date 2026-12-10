/** Safe fields explicitly authored by the failure owner; causal failures remain private. */
export interface OperationErrorOptions extends ErrorOptions {
  readonly details?: unknown;
  readonly path?: string[];
}

/** The single transport-neutral classified operation failure; status conveys no retry or rollback promise. */
export class OperationError extends Error {
  readonly details: unknown;
  readonly path: string[] | undefined;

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
  }
}

/**
 * A mechanism removed by the convergence route; the operation refuses before its first effect.
 * The mechanism ID names the removal ledger row; a clean replacement is a design review, not a revert.
 */
export class ConvergenceRemovedError extends OperationError {
  constructor(readonly mechanism: string) {
    super(
      'convergence_removed',
      `This operation is disabled until its rebuilt design lands (removed mechanism ${mechanism}).`,
      501,
      { details: { mechanism, retryable: false } }
    );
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
