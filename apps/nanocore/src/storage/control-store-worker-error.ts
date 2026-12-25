import {
  readOperatorCauseField,
  registerOperatorCauseProjector,
} from '@openkit/protocol/operator-cause-log';
import type { CommandFinalAck, CoreWriteClassifiedOutcome } from './core-write-outcomes.js';
import type { ControlWorkerDomainRefusal, ControlWorkerFailureCode } from './core-write-types.js';
import type { StorageErrorDiagnostic } from './storage-operation-refusal.js';

/**
 * The storage thread refused a target, because its Workspace was archived, restored or deleted after the
 * target had been resolved.
 */
export const WORKSPACE_SELECTION_CHANGED = 'workspace-selection-changed';

/** A refusal or uncertain result, never a substitute for the original SQL command receipt. */
export class ControlStoreWorkerError extends Error {
  /** Stable code of the wrapped cause when present; public message and HTTP serialization stay unchanged. */
  readonly causeCode?: string | undefined;
  /** Where the storage thread failed. The stack of this error only shows where its answer came in. */
  readonly diagnostic?: StorageErrorDiagnostic | undefined;

  /** Creates a redacted failure; unknown results require original-request inspection. */
  constructor(
    readonly code: ControlWorkerFailureCode,
    readonly commit: 'not-committed' | 'unknown',
    readonly domain?: ControlWorkerDomainRefusal,
    readonly classified?: CoreWriteClassifiedOutcome,
    readonly ack?: CommandFinalAck | null,
    options?: ErrorOptions & { readonly diagnostic?: StorageErrorDiagnostic | undefined }
  ) {
    super('Control database writer operation failed.', options);
    this.name = 'ControlStoreWorkerError';
    if (options?.diagnostic) this.diagnostic = options.diagnostic;
    const cause = options?.cause;
    if (cause !== null && typeof cause === 'object') {
      const desc = Object.getOwnPropertyDescriptor(cause, 'code');
      if (desc && !('get' in desc) && !('set' in desc) && typeof desc.value === 'string') {
        this.causeCode = desc.value;
      }
    }
  }
}

/** Closed codes this owner puts on ControlStoreWorkerError. */
const CONTROL_WORKER_FAILURE_CODES = [
  'invalid-request',
  'not-open',
  'busy',
  'frozen',
  'replaced',
  'precondition',
  'constraint',
  'sql-failed',
  'no-space',
  'unavailable',
  'commit-unknown',
  'migration_missing',
  'migration_failed',
  'migration_unsupported_core',
  'migration_unsupported_user',
  'migration_unsupported_workspace',
  'migration_unsupported_app',
  'owner-missing',
  'owner-unsupported',
  'owner-recovery-required',
  'integrity',
  'snapshot-preparation-failed',
] as const satisfies readonly ControlWorkerFailureCode[];

function assertAllControlCodesListed(
  _listed: Exclude<
    ControlWorkerFailureCode,
    (typeof CONTROL_WORKER_FAILURE_CODES)[number]
  > extends never
    ? true
    : never
): void {}
assertAllControlCodesListed(true);

registerOperatorCauseProjector(ControlStoreWorkerError, (error) => {
  const code = readOperatorCauseField(error, 'code');
  return {
    class: 'ControlStoreWorkerError',
    code:
      typeof code === 'string'
        ? (CONTROL_WORKER_FAILURE_CODES.find((item) => item === code) ?? 'unknown')
        : 'unknown',
    message: 'Control database writer operation failed.',
  };
});
