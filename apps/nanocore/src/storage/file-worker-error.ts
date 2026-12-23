import type { FileWorkerErrorCode } from './file-worker-protocol.js';

/** An answer of the file worker that says what stopped it. */
export class WorkerTaskError extends Error {
  constructor(
    public readonly code: FileWorkerErrorCode,
    message: string,
    options?: ErrorOptions
  ) {
    super(message, options);
    this.name = 'WorkerTaskError';
  }
}
