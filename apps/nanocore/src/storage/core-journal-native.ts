import type Database from 'better-sqlite3';
import { OperationError } from '../operation-error.js';
import type {
  ControlWorkerFinalStatusCommand,
  ExecutionProofReceipt,
} from '../runtime/execution-step-journal.js';
import type { CoreDb } from './db.js';
import type { NanoHostWorkerFinalDecision } from './nanohost-submitted-lease.js';
import type { StorageReceiptLookup } from './storage-owner.js';

/** Verified accepted final proof joining Native and Core receipts. */
export interface NanoHostAcceptedFinalProof {
  readonly grant: NanoHostWorkerFinalDecision['grant'];
  /** Lineage as carried by the accepted canonical terminal event. */
  readonly lineage: ControlWorkerFinalStatusCommand['lineage'];
  readonly sandboxBindingRef: string;
  readonly sequence: number;
  /** Terminal facts verified against both Native records and the original Core intake. */
  readonly terminalData: ControlWorkerFinalStatusCommand['payload']['terminalData'];
  /** Original Core intake fingerprint, which binds the historical route hash and terminal data. */
  readonly fingerprint: string;
  /** Fingerprints held by the two Native sequence receipts. */
  readonly finalFingerprint: string;
  readonly eventFingerprint: string;
  readonly acceptedAt: string;
  readonly eventAcceptedAt: string;
  /** Original physical session placement. The guarded re-read compares it in its own snapshot. */
  readonly session: {
    readonly runtimeTargetId: string;
    readonly deploymentId: string;
    readonly originPhysicalEpoch: string;
    readonly backendSessionId: string;
  };
}

/** The verified commitment handed to guarded closeout reads. */
export type NanoHostAcceptedFinalCommitment = NanoHostAcceptedFinalProof & {
  readonly state: 'settled';
  readonly receipt: Extract<
    StorageReceiptLookup<ExecutionProofReceipt>,
    { state: 'settled' }
  >['receipt'];
};

/** Inspect-only readback of an accepted Native final. */
export type NanoHostAcceptedFinalReadback =
  | NanoHostAcceptedFinalCommitment
  | (NanoHostAcceptedFinalProof & { readonly state: 'native-only'; readonly receipt: null })
  | { readonly state: 'no-native-final' };

/** Close decision consumed by guarded Workspace capture publication. */
export type NanoHostFinalCloseDecision =
  | Extract<NanoHostAcceptedFinalReadback, { readonly state: 'native-only' }>
  | { readonly state: 'absent' };

/**
 * Legacy dual-DB final-status inspector removed with the second storage path; fails closed until
 * test fixtures migrate to the shared off-Main storage operations.
 */
export function inspectAcceptedNanoHostFinalInDb(
  _db: CoreDb,
  _sqlite: Pick<Database.Database, 'prepare'>,
  _attemptId: string
): NanoHostAcceptedFinalReadback {
  throw new OperationError(
    'core_journal_operation_pending',
    'Core journal operation requires migration to the shared storage path.',
    503
  );
}
