import {
  readOperatorCauseField,
  registerOperatorCauseProjector,
} from '@openkit/protocol/operator-cause-log';
import type { CommandFinalAck } from './core-write-decision-word.js';
import type { CoreWriteOriginalKey } from './core-write-original-key.js';
import {
  type CoreWriteClassifiedOutcome,
  classifyOutcomeFromAckEvidence,
  type ProvedTemporaryCause,
} from './core-write-outcomes.js';
import type { ControlWorkerDomainRefusal, ControlWorkerFailureCode } from './core-write-types.js';

/** A refusal or uncertain result, never a substitute for the original SQL command receipt. */
export class ControlStoreWorkerError extends Error {
  /** Stable code of the wrapped cause when present; public message and HTTP serialization stay unchanged. */
  readonly causeCode?: string | undefined;

  /** Creates a redacted failure; unknown results require original-request inspection. */
  constructor(
    readonly code: ControlWorkerFailureCode,
    readonly commit: 'not-committed' | 'unknown',
    readonly domain?: ControlWorkerDomainRefusal,
    readonly classified?: CoreWriteClassifiedOutcome,
    readonly ack?: CommandFinalAck | null,
    options?: ErrorOptions
  ) {
    super('Control database writer operation failed.', options);
    this.name = 'ControlStoreWorkerError';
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

function domainRefusalMessage(domain: ControlWorkerDomainRefusal | undefined): string | undefined {
  if (!domain) return undefined;
  return 'message' in domain && typeof domain.message === 'string' ? domain.message : domain.code;
}

/**
 * Classifies a client/worker storage failure into a consistent `CoreWriteClassifiedOutcome` (W9, D1-W9, A12).
 * Enforces F258 strictly: `busy`, `unavailable`, connection closed, or rollback NEVER qualify as `temporary`
 * by name alone; `temporary` requires both an explicit `provedNotStartedTemporaryCause` AND ACK evidence with
 * zero committed stages (including `refusal-audit`).
 */
export function classifyControlStoreWorkerFailure(input: {
  readonly originalKey: CoreWriteOriginalKey;
  readonly ack: CommandFinalAck | null;
  readonly error: ControlStoreWorkerError;
  readonly provedNotStartedTemporaryCause?: ProvedTemporaryCause | undefined;
}): CoreWriteClassifiedOutcome {
  const { originalKey, error, provedNotStartedTemporaryCause } = input;
  const ack = input.ack ?? error.ack ?? null;
  const domainMsg = domainRefusalMessage(error.domain);
  if (error.classified) {
    return classifyOutcomeFromAckEvidence({
      originalKey,
      ack,
      candidate: error.classified,
    });
  }
  if (error.commit === 'unknown') {
    return classifyOutcomeFromAckEvidence({
      originalKey,
      ack,
      candidate: {
        outcomeClass: 'unknown',
        reason: ack === null ? 'lost-ack' : 'post-deciding-error',
        originalKey,
        stages: ack?.stages ?? [],
        productWritten: ack?.productWritten ?? 'unknown',
        auditWritten: ack?.auditWritten ?? 'unknown',
        driverCode: error.code,
      },
    });
  }
  if (provedNotStartedTemporaryCause !== undefined) {
    return classifyOutcomeFromAckEvidence({
      originalKey,
      ack,
      candidate: {
        outcomeClass: 'temporary',
        provedNotStarted: true,
        selfClearingCause: provedNotStartedTemporaryCause,
        retryableWithinBudget: true,
        detail: domainMsg ?? `Pre-start temporary condition: ${error.code}`,
      },
    });
  }
  if (error.domain) {
    return classifyOutcomeFromAckEvidence({
      originalKey,
      ack,
      candidate: {
        outcomeClass: 'refused',
        provedNotCommitted: true,
        productWritten: false,
        auditWritten: ack?.auditWritten === true,
        domainCode: error.domain.code,
        message: domainMsg ?? error.domain.code,
      },
    });
  }
  if (
    error.code === 'precondition' ||
    error.code === 'invalid-request' ||
    error.code === 'not-open' ||
    error.code === 'no-space' ||
    error.code === 'busy'
  ) {
    if (ack === null) {
      // Pre-post client refusal before reaching worker: proved not committed, no audit written.
      return {
        outcomeClass: 'refused',
        provedNotCommitted: true,
        productWritten: false,
        auditWritten: false,
        domainCode: error.code,
        message: error.message,
      };
    }
    return classifyOutcomeFromAckEvidence({
      originalKey,
      ack,
      candidate: {
        outcomeClass: 'refused',
        provedNotCommitted: true,
        productWritten: false,
        auditWritten: ack.auditWritten === true,
        domainCode: error.code,
        message: error.message,
      },
    });
  }
  return classifyOutcomeFromAckEvidence({
    originalKey,
    ack,
    candidate: {
      outcomeClass: 'unknown',
      reason: 'unclassified-driver-error',
      originalKey,
      stages: ack?.stages ?? [],
      productWritten: ack?.productWritten ?? 'unknown',
      auditWritten: ack?.auditWritten ?? 'unknown',
      driverCode: error.code,
    },
  });
}
