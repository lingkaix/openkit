import type { CoreOwnerModuleId } from '@openkit/protocol';
import { ControlStoreWorkerError } from './control-store-worker-error.js';
import { APPROVED_STORAGE_REFUSALS, type ApprovedStorageRefusalCode } from './storage-refusals.js';

/** Closed non-secret diagnostic tuple permitted across the worker boundary (CR-STORAGE-INV-1222 #2). */
export interface StorageErrorDiagnostic {
  readonly owner?: CoreOwnerModuleId | undefined;
  readonly check?: string | undefined;
  readonly stage?: string | undefined;
  /** The nearest steps in the code of Core that led to the error: function, file and line, no text. */
  readonly at?: readonly string[] | undefined;
}

/**
 * Branded refusal thrown by registered off-Main storage handlers (CR-STORAGE-INV-1222 #2, A3).
 *
 * Accepts ONLY a code from `APPROVED_STORAGE_REFUSALS` and binds its public message and HTTP status
 * strictly from that fixed catalog — free-form error text cannot cross the worker boundary.
 */
export class StorageOperationRefusalError extends Error {
  public readonly code: ApprovedStorageRefusalCode;
  public readonly status: number;
  public readonly diagnostic?: StorageErrorDiagnostic | undefined;

  public constructor(
    code: ApprovedStorageRefusalCode,
    diagnostic?: StorageErrorDiagnostic,
    options?: ErrorOptions
  ) {
    const entry = APPROVED_STORAGE_REFUSALS[code];
    if (!entry) {
      throw new ControlStoreWorkerError('invalid-request', 'not-committed');
    }
    super(entry.message, options);
    this.name = 'StorageOperationRefusalError';
    this.code = code;
    this.status = entry.status;
    this.diagnostic = diagnostic;
  }
}
