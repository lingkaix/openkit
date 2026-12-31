import { canonicalJsonText, compareCodeUnits } from '@openkit/protocol';
import {
  type HostDesiredObject,
  HostDesiredObjectSchema,
  HostImagePresenceResultSchema,
  type HostObjectInventorySchema,
  type HostObjectStatus,
  HostObjectStatusSchema,
  hasValidTransferPath,
  NANOHOST_OBJECT_EXCHANGE_MAX_BYTES,
  NANOHOST_OBJECT_EXCHANGE_MAX_OBJECTS,
  NANOHOST_OBJECTS_PER_SANDBOX_BUDGET,
} from '@openkit/worker-protocol';
import type { z } from 'zod';
import {
  nextStopRepeat,
  type SandboxStopRecord,
  stopCarriage,
} from '../storage/lifecycle-bindings-execution.js';
import {
  type CallerSettlementMeta,
  type ControlNanoHostDesiredObjectsResult,
  checkDesiredObjectStatus,
  initialSettlementMeta,
  type ParsedHostDesiredRevisionRow,
  type ParsedSandboxWithdrawPatch,
  type ParsedStoredOutboxRow,
  type ParsedTransferStagePatch,
  type StoredNanoHostDesiredObject,
  type StoredRefusedEvidenceEntry,
  type StoredSettlementMeta,
  serializeStoredSettlementMeta,
} from './nanohost-desired-objects-codecs.js';

/** Closed set of Core desired Host object kinds. */
type DesiredObjectKind = 'image' | 'sandbox' | 'storage' | 'transfer';

/** Monotonic desired-object want lattice (`run -> absent -> forget`; `run -> forget` iff `contactLevel === 0`). */
type DesiredObjectWant = 'run' | 'absent' | 'forget';

/** Monotonic exposure level (`0` = never emitted, `1` = emitted in committed Sync, `2` = Host reported). */
type DesiredContactLevel = 0 | 1 | 2;

/** Cross-database handoff kinds started strictly from a committed Core decision. */
type DesiredHandoffKind = 'image-prepared' | 'sandbox-runtime' | 'storage-binding';

/**
 * Write-once absorbing step outcome lock, strictly separate from `want === 'forget'`.
 * Derived from real `last_status_json` and `host_native_handoff_outbox` (never mirrored).
 */
export type DesiredStepOutcome =
  | { readonly state: 'open' }
  | {
      readonly state: 'succeeded';
      /** Committed image sha256 digest for image objects; `null` for non-image objects. */
      readonly imageDigest: string | null;
      readonly settledAt: string;
    }
  | {
      readonly state: 'failed';
      readonly owner: 'core' | 'host';
      readonly reason: string;
      /** Named Core schema/evidence check that failed; `null` for Host-reported failures. */
      readonly failedCheck: string | null;
      readonly settledAt: string;
    }
  | {
      readonly state: 'cancelled';
      readonly reason: string;
      readonly settledAt: string;
    }
  | {
      readonly state: 'unknown';
      readonly reason: string;
      readonly settledAt: string;
    };

/** Separate cross-store handoff coordinate loaded strictly from `host_native_handoff_outbox`. */
export type DesiredHandoffState =
  | { readonly state: 'none' }
  | {
      readonly state: 'pending';
      readonly handoffKind: DesiredHandoffKind;
      readonly originalKey: string;
      readonly resultDigest: string;
    }
  | {
      readonly state: 'completed';
      readonly handoffId: string;
      readonly handoffKind: DesiredHandoffKind;
      readonly originalKey: string;
      readonly resultDigest: string;
      readonly completedAt: string;
    };

/** Bound Core Sandbox allocation state conserved alongside desired-object want. */
type DesiredAllocationState =
  | 'none'
  | 'open'
  | 'settled-ready'
  | 'closed-cancelled'
  | 'closed-failed'
  | 'released';

/** Explicit durable obligation attached to a desired object. */
export interface DesiredBoundObligation {
  readonly kind:
    | 'image-acquire'
    | 'sandbox-allocation'
    | 'idle-delete'
    | 'retirement-inspection'
    | 'storage-step'
    | 'transfer-step';
  readonly obligationId: string;
  readonly occurrenceId: string | null;
  readonly open: boolean;
  readonly receiptRequired: boolean;
}

/** Authoritative 7-field Ready Host context read synchronously inside the deciding Core transaction (A-3). */
export interface DesiredAuthoritativeReadyContext {
  readonly deploymentId: string;
  readonly identityId: string;
  readonly targetId: string;
  readonly physicalEpoch: string;
  readonly connectionGeneration: number;
  readonly receiptStoreId: string;
  readonly connectionId: string;
}

/** Complete pure snapshot of one loaded Core desired object row and its bound duties. */
export interface DesiredObjectRecordState {
  readonly targetId: string;
  readonly objectId: string;
  readonly kind: DesiredObjectKind;
  readonly want: DesiredObjectWant;
  readonly spec: Readonly<Record<string, unknown>>;
  readonly specDigest: string;
  readonly desiredRevision: number;
  readonly contactLevel: DesiredContactLevel;
  readonly originEpochId: string | null;
  readonly meta: StoredSettlementMeta;
  readonly stepOutcome: DesiredStepOutcome;
  readonly handoff: DesiredHandoffState;
  readonly allocationState: DesiredAllocationState;
  readonly obligations: readonly DesiredBoundObligation[];
  readonly lastStatus: HostObjectStatus | null;
  readonly lastObservedEpoch: string | null;
  readonly lastObservedSeq: number | null;
  readonly lastObservedAttempt: number | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly settledAt: string | null;
  readonly forgottenAt: string | null;
}

/** Target-level closed input state loaded inside one Core writer transaction for `decideDesiredObjectTransition`. */
export interface DesiredObjectDecisionState {
  readonly targetId: string;
  readonly targetRevision: ParsedHostDesiredRevisionRow;
  readonly activeObjects: readonly DesiredObjectRecordState[];
  readonly subject: DesiredObjectRecordState | null;
  readonly historicalObjectIds: readonly string[];
  readonly pendingOutbox: readonly ParsedStoredOutboxRow[];
  readonly authoritativeReady: DesiredAuthoritativeReadyContext | null;
  /** Dockerfile digests that active desired rows of other targets reference (whole-database blob references). */
  readonly blobDigestsReferencedElsewhere: readonly string[];
  /** Non-stopping reserved Sandbox incarnations (`allocating`/`open`, unpinned) on this target. */
  readonly reservedSandboxIds?: readonly string[] | undefined;
}

/** Per-object fact-table evidence loaded before `apply-sync` decide (zero pre-adjudicated decisions). */
interface DesiredSyncReportFact {
  readonly epochReplacementFenceVerified: boolean;
  readonly operatorFenceAttestationVerified: boolean;
  readonly acquisitionDecisionDigest: string | null;
  readonly storageInspectRefusedReason: string | null;
  readonly sanitizedStorageResult: Readonly<Record<string, unknown>> | null;
  readonly sandboxStopHandoffDigest: string | null;
  readonly sandboxStopHandoffProjection: Readonly<Record<string, unknown>> | null;
}

/** Closed 5-variant event union for the single pure decider (B-R1, B-R2). Zero optional or undefined fields. */
export type DesiredObjectDecideEvent =
  | {
      readonly kind: 'admit';
      readonly replyKind: 'upsert' | 'admit-sandbox-allocation';
      readonly object: HostDesiredObject;
      readonly specDigest: string;
      readonly resolvedOriginEpochId: string | null;
      readonly pinnedReady: DesiredAuthoritativeReadyContext | null;
      readonly callerMeta: CallerSettlementMeta;
      readonly initialObligations: readonly DesiredBoundObligation[];
      readonly admitAllocation: boolean;
      readonly sandboxAllocation: { readonly executionId: string; readonly stepId: string } | null;
      readonly blobInsert: {
        readonly digest: string;
        readonly byteLength: number;
        readonly contentBase64: string;
      } | null;
      readonly observedAt: string;
    }
  | {
      readonly kind: 'abort-allocation';
      readonly attemptId: string;
      readonly createRequestId: string;
      readonly observedAt: string;
    }
  | {
      readonly kind: 'withdraw';
      readonly objectId: string;
      readonly advanceRequestId: string;
      readonly pinnedReady: DesiredAuthoritativeReadyContext | null;
      readonly explicitObligation: DesiredBoundObligation | null;
      readonly sandboxWithdrawPatch: ParsedSandboxWithdrawPatch | null;
      readonly observedAt: string;
    }
  | {
      readonly kind: 'stage-transfer';
      readonly objectId: string;
      readonly advanceRequestId: string;
      readonly pinnedReady: DesiredAuthoritativeReadyContext | null;
      readonly stagePatch: ParsedTransferStagePatch | null;
      readonly observedAt: string;
    }
  | {
      readonly kind: 'apply-sync';
      readonly pinnedReady: DesiredAuthoritativeReadyContext | null;
      readonly inventory: z.output<typeof HostObjectInventorySchema>;
      readonly inventoryDigest: string;
      readonly observer: {
        readonly targetId: string;
        readonly identityId: string;
        readonly deploymentId: string;
        readonly physicalEpoch: string;
        readonly connectionGeneration: number;
        readonly receiptStoreId: string;
      } | null;
      readonly reportFactsByObjectId: Readonly<Record<string, DesiredSyncReportFact>>;
      readonly priorEpochStops?: ReadonlySet<string>;
      /** The Host sent its latest accepted report again, because it may not have the answer. */
      readonly isExactRepeat?: boolean;
      /** What the records of the Sandboxes say about their end. */
      readonly sandboxStops?: ReadonlyMap<string, SandboxStopRecord>;
      readonly hostRepeatsStops?: boolean;
      /** Sandboxes whose order is on record, but has not left Core yet. This answer has to carry it. */
      readonly repeatedStopIds?: ReadonlySet<string>;
      /** When the report arrived. What the Host reported counts from then. */
      readonly observedAt: string;
      /** The clock of the write that stores this decision, when it differs from the arrival. */
      readonly writtenAt?: string;
    }
  | {
      readonly kind: 'complete-handoff';
      readonly objectId: string;
      readonly handoffId: string;
      readonly handoffKind: DesiredHandoffKind;
      readonly originalKey: string;
      readonly resultDigest: string;
      readonly receiverDecision: 'pending' | 'verified' | 'refused';
      readonly refusalReason: string | null;
      readonly idleDeleteClosed: boolean;
      readonly observedAt: string;
    };

/** Journal step transition emitted by the decide step for same-tx persistence. */
export interface DesiredStepTransition {
  readonly obligationId: string;
  readonly obligationKind: DesiredBoundObligation['kind'];
  readonly outcome: Exclude<DesiredStepOutcome, { readonly state: 'open' }>;
  readonly observer: Readonly<Record<string, unknown>> | null;
  readonly sanitizedStorageResult: Readonly<Record<string, unknown>> | null;
}

/** Bound Sandbox allocation transition emitted by the decide step for same-tx persistence. */
export interface DesiredAllocationTransition {
  readonly createRequestId: string;
  readonly nextState: Exclude<DesiredAllocationState, 'none' | 'open'>;
  readonly observedAt: string;
}

type DesiredRevisionWriteOp =
  | { readonly kind: 'none' }
  | {
      readonly kind: 'insert';
      readonly targetId: string;
      readonly revision: number;
      readonly lastSyncEpoch: string | null;
      readonly lastSyncGeneration: number | null;
      readonly lastSyncSeq: number | null;
      readonly lastSyncDigest: string | null;
      readonly lastSentRevision: number | null;
      readonly updatedAt: string;
    }
  | {
      readonly kind: 'update';
      readonly targetId: string;
      readonly revision: number;
      readonly lastSyncEpoch: string | null;
      readonly lastSyncGeneration: number | null;
      readonly lastSyncSeq: number | null;
      readonly lastSyncDigest: string | null;
      readonly lastSentRevision: number | null;
      readonly updatedAt: string;
    };

type DesiredBlobWriteOp =
  | { readonly kind: 'none' }
  | {
      readonly kind: 'insert';
      readonly digest: string;
      readonly byteLength: number;
      readonly contentBase64: string;
      readonly createdAt: string;
    };

type DesiredObjectWriteOp =
  | { readonly kind: 'insert'; readonly record: DesiredObjectRecordState }
  | { readonly kind: 'update'; readonly record: DesiredObjectRecordState };

type DesiredOutboxWriteOp =
  | {
      readonly kind: 'insert';
      readonly handoffId: string;
      readonly targetId: string;
      readonly objectId: string;
      readonly handoffKind: DesiredHandoffKind;
      readonly originalKey: string;
      readonly resultDigest: string;
      readonly projection: Readonly<Record<string, unknown>>;
      readonly createdAt: string;
    }
  | {
      readonly kind: 'complete';
      readonly handoffId: string;
      readonly completedAt: string;
    };

interface DesiredJournalStepOp {
  readonly objectId: string;
  readonly targetId: string;
  readonly kind: DesiredObjectKind;
  readonly spec: Readonly<Record<string, unknown>>;
  readonly meta: StoredSettlementMeta;
  readonly observedAt: string;
  readonly transition: DesiredStepTransition;
}

interface DesiredJournalAllocationOp {
  readonly targetId: string;
  readonly incarnationId: string;
  readonly transition: DesiredAllocationTransition;
}

type DesiredDecideRefusalCode =
  | 'invalid_event_input'
  | 'missing_authoritative_epoch'
  | 'epoch_mismatch'
  | 'connection_mismatch'
  | 'spec_digest_mismatch'
  | 'sync_rejected'
  | 'protocol_fault'
  | 'set_bound_exceeded'
  | 'already_forgotten'
  | 'handoff_mismatch';

/** Exact refusal classification for desired-object set bounds. */
export type DesiredObjectBoundKind = 'object_count' | 'snapshot_bytes' | 'single_object_too_large';

type DesiredWireRefusalCode =
  | 'nanohost_object_set_bound_exceeded'
  | 'nanohost_object_payload_too_large'
  | 'nanohost_object_spec_conflict'
  | 'nanohost_object_sync_rejected'
  | 'nanohost_object_protocol_fault';

type DesiredDecideReply =
  | ControlNanoHostDesiredObjectsResult
  | {
      readonly kind: 'handoff-reconciled';
      readonly revision: number;
      readonly record: StoredNanoHostDesiredObject;
    };

/** Complete deterministic plan returned by one call to `decideDesiredObjectTransition` (B-R2). */
export interface DesiredObjectDecideOutput {
  readonly disposition: 'mutated' | 'no-change' | 'refused';
  readonly nextRevision: number;
  readonly revisionOp: DesiredRevisionWriteOp;
  readonly blobOp: DesiredBlobWriteOp;
  readonly blobPruneDigests: readonly string[];
  readonly objectOps: readonly DesiredObjectWriteOp[];
  readonly outboxOps: readonly DesiredOutboxWriteOp[];
  readonly stepTransitions: readonly DesiredStepTransition[];
  readonly allocationTransitions: readonly DesiredAllocationTransition[];
  readonly journalStepOps: readonly DesiredJournalStepOp[];
  readonly journalAllocationOps: readonly DesiredJournalAllocationOp[];
  readonly reply: DesiredDecideReply | null;
  readonly refusalError: {
    readonly code: DesiredDecideRefusalCode;
    readonly wireCode: DesiredWireRefusalCode;
    readonly httpStatus: 400 | 409 | 413;
    readonly reason: string;
    readonly boundKind?: DesiredObjectBoundKind | undefined;
  } | null;
}

const VALID_SHA256_DIGEST = /^sha256:[0-9a-f]{64}$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stableEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (typeof left !== typeof right || left === null || right === null) return false;
  if (typeof left !== 'object') return false;
  return canonicalJsonText(left) === canonicalJsonText(right);
}

function attemptOfStatus(status: HostObjectStatus): number | null {
  return 'attempt' in status && typeof status.attempt === 'number' ? status.attempt : null;
}

function toStoredRecord(existing: DesiredObjectRecordState): StoredNanoHostDesiredObject {
  return {
    targetId: existing.targetId,
    objectId: existing.objectId,
    kind: existing.kind,
    want: existing.want,
    spec: { ...existing.spec },
    specDigest: existing.specDigest,
    desiredRevision: existing.desiredRevision,
    everContacted: existing.contactLevel >= 1,
    contactLevel: existing.contactLevel,
    hostReported: existing.contactLevel === 2,
    originEpochId: existing.originEpochId,
    settlementMeta: serializeStoredSettlementMeta(existing.meta),
    createdAt: existing.createdAt,
    updatedAt: existing.updatedAt,
    lastObservedEpoch: existing.lastObservedEpoch,
    lastObservedSeq: existing.lastObservedSeq,
    lastObservedAttempt: existing.lastObservedAttempt,
    lastStatus: existing.lastStatus,
    settledAt: existing.settledAt,
    forgottenAt: existing.forgottenAt,
  };
}

function toDesiredWireObject(rec: DesiredObjectRecordState): HostDesiredObject {
  return HostDesiredObjectSchema.parse({
    id: rec.objectId,
    kind: rec.kind,
    want: rec.want,
    spec: rec.spec,
  });
}

/** Compact representation of one active (`forgotten_at IS NULL`) desired object for budget checks. */
export interface DesiredObjectBudgetEntry {
  readonly objectId: string;
  readonly kind: DesiredObjectRecordState['kind'];
  readonly want: DesiredObjectRecordState['want'];
  readonly spec: Readonly<Record<string, unknown>>;
}

/** Deterministic desired-object budget summary for one Host target. */
export interface DesiredObjectBudgetSnapshot {
  readonly activeCount: number;
  readonly reservedSandboxCount: number;
  readonly committedUsage: number;
  readonly remainingFree: number;
}

function transferIncarnationId(entry: DesiredObjectBudgetEntry): string | null {
  if (entry.kind !== 'transfer') return null;
  const { incarnationId, sandboxId } = entry.spec;
  if (
    typeof incarnationId === 'string' &&
    incarnationId.length > 0 &&
    (sandboxId === undefined || sandboxId === incarnationId)
  ) {
    return incarnationId;
  }
  return null;
}

/**
 * Pure single-source desired-object budget computation shared by `execution.volume.mutate` (V1)
 * and `hosts.desired-objects.mutate` (`upsert` / `admit-sandbox-allocation`):
 *
 *   U(D, R) = |D| + Σ_{r ∈ R} [ (1 - s_r) + max(0, (b - 1) - t_r) ]
 *
 * where `D` is all non-forgotten desired objects on the target, `R` is the deduplicated union of
 * reserved non-stopping Sandbox incarnations and active `kind='sandbox', want='run'` objects in `D`,
 * `s_r` is 1 when sandbox object `r` is already in `D`, `t_r` is the count of transfer objects in
 * `D` attributed to exact incarnation `r`, and `b = NANOHOST_OBJECTS_PER_SANDBOX_BUDGET` (4).
 */
export function computeDesiredObjectBudget(
  activeObjects: readonly DesiredObjectBudgetEntry[],
  reservedSandboxIds: readonly string[]
): DesiredObjectBudgetSnapshot {
  const reserved = new Set<string>(reservedSandboxIds);
  const sandboxInDesired = new Set<string>();
  const transferCountByIncarnation = new Map<string, number>();

  for (const entry of activeObjects) {
    if (entry.kind === 'sandbox') {
      sandboxInDesired.add(entry.objectId);
      if (entry.want === 'run') {
        reserved.add(entry.objectId);
      }
    } else if (entry.kind === 'transfer') {
      const inc = transferIncarnationId(entry);
      if (inc !== null) {
        transferCountByIncarnation.set(inc, (transferCountByIncarnation.get(inc) ?? 0) + 1);
      }
    }
  }

  const transferBudget = Math.max(0, NANOHOST_OBJECTS_PER_SANDBOX_BUDGET - 1);
  let unredeemed = 0;
  for (const sandboxId of reserved) {
    const sr = sandboxInDesired.has(sandboxId) ? 1 : 0;
    const tr = transferCountByIncarnation.get(sandboxId) ?? 0;
    unredeemed += 1 - sr + Math.max(0, transferBudget - tr);
  }
  const committedUsage = activeObjects.length + unredeemed;
  return {
    activeCount: activeObjects.length,
    reservedSandboxCount: reserved.size,
    committedUsage,
    remainingFree: Math.max(0, NANOHOST_OBJECT_EXCHANGE_MAX_OBJECTS - committedUsage),
  };
}

/**
 * Checks whether reserving one more Sandbox incarnation fits within the 256-object bound alongside
 * all non-forgotten desired objects and already-reserved Sandbox budgets.
 */
export function desiredObjectBudgetError(
  activeObjects: readonly DesiredObjectBudgetEntry[],
  reservedSandboxIds: readonly string[],
  options?: { readonly addingSandboxId?: string | undefined }
): string | null {
  const nextReserved =
    options?.addingSandboxId !== undefined
      ? [...reservedSandboxIds, options.addingSandboxId]
      : reservedSandboxIds;
  const budget = computeDesiredObjectBudget(activeObjects, nextReserved);
  if (budget.committedUsage > NANOHOST_OBJECT_EXCHANGE_MAX_OBJECTS) {
    return `Host desired-object budget requires ${budget.committedUsage} slots (${budget.activeCount} active objects, ${budget.reservedSandboxCount} reserved Sandbox(es)), exceeding the single-snapshot bound (${NANOHOST_OBJECT_EXCHANGE_MAX_OBJECTS}).`;
  }
  return null;
}

function measureSnapshotBytes(objects: readonly HostDesiredObject[]): number {
  return Buffer.byteLength(
    canonicalJsonText({
      schemaVersion: 1,
      session: {
        physicalEpoch: 'hepoch_00000000-0000-7000-8000-000000000000',
        connectionGeneration: 9007199254740991,
      },
      revision: 9007199254740991,
      objects,
    }),
    'utf8'
  );
}

function checkSnapshotBounds(objects: readonly HostDesiredObject[]): string | null {
  if (objects.length > NANOHOST_OBJECT_EXCHANGE_MAX_OBJECTS) {
    return `Host desired object count (${objects.length}) exceeds the single-snapshot bound (${NANOHOST_OBJECT_EXCHANGE_MAX_OBJECTS}).`;
  }
  const probeBytes = measureSnapshotBytes(objects);
  if (probeBytes > NANOHOST_OBJECT_EXCHANGE_MAX_BYTES) {
    return `Host desired snapshot size (${probeBytes} bytes) exceeds the single-snapshot bound (${NANOHOST_OBJECT_EXCHANGE_MAX_BYTES} bytes).`;
  }
  return null;
}

function refusedOutput(
  state: DesiredObjectDecisionState,
  code: DesiredDecideRefusalCode,
  wireCode: DesiredWireRefusalCode,
  reason: string,
  httpStatus: 400 | 409 | 413 = 409,
  boundKind?: DesiredObjectBoundKind
): DesiredObjectDecideOutput {
  return {
    disposition: 'refused',
    nextRevision: state.targetRevision.revision,
    revisionOp: { kind: 'none' },
    blobOp: { kind: 'none' },
    blobPruneDigests: [],
    objectOps: [],
    outboxOps: [],
    stepTransitions: [],
    allocationTransitions: [],
    journalStepOps: [],
    journalAllocationOps: [],
    reply: null,
    refusalError: {
      code,
      wireCode,
      httpStatus,
      reason,
      ...(boundKind !== undefined ? { boundKind } : {}),
    },
  };
}

function noChangeOutput(
  state: DesiredObjectDecisionState,
  reply: DesiredDecideReply | null
): DesiredObjectDecideOutput {
  return {
    disposition: 'no-change',
    nextRevision: state.targetRevision.revision,
    revisionOp: { kind: 'none' },
    blobOp: { kind: 'none' },
    blobPruneDigests: [],
    objectOps: [],
    outboxOps: [],
    stepTransitions: [],
    allocationTransitions: [],
    journalStepOps: [],
    journalAllocationOps: [],
    reply,
    refusalError: null,
  };
}

function buildRevisionWriteOp(
  targetId: string,
  targetRevision: ParsedHostDesiredRevisionRow,
  nextRevision: number,
  nextLastSync: ParsedHostDesiredRevisionRow['lastSync'],
  updatedAt: string
): DesiredRevisionWriteOp {
  const fields = {
    targetId,
    revision: nextRevision,
    lastSyncEpoch: nextLastSync !== null ? nextLastSync.epoch : null,
    lastSyncGeneration: nextLastSync !== null ? nextLastSync.generation : null,
    lastSyncSeq: nextLastSync !== null ? nextLastSync.seq : null,
    lastSyncDigest: nextLastSync !== null ? nextLastSync.digest : null,
    lastSentRevision: nextLastSync !== null ? nextLastSync.sentRevision : null,
    updatedAt,
  };
  return targetRevision.exists ? { kind: 'update', ...fields } : { kind: 'insert', ...fields };
}

function isCompleteReadyContext(
  ctx: DesiredAuthoritativeReadyContext | null
): ctx is DesiredAuthoritativeReadyContext {
  if (ctx === null || typeof ctx !== 'object') return false;
  return (
    typeof ctx.deploymentId === 'string' &&
    ctx.deploymentId.length > 0 &&
    typeof ctx.identityId === 'string' &&
    ctx.identityId.length > 0 &&
    typeof ctx.targetId === 'string' &&
    ctx.targetId.length > 0 &&
    typeof ctx.physicalEpoch === 'string' &&
    ctx.physicalEpoch.length > 0 &&
    typeof ctx.receiptStoreId === 'string' &&
    ctx.receiptStoreId.length > 0 &&
    typeof ctx.connectionId === 'string' &&
    ctx.connectionId.length > 0 &&
    typeof ctx.connectionGeneration === 'number' &&
    Number.isSafeInteger(ctx.connectionGeneration) &&
    ctx.connectionGeneration >= 1
  );
}

function verifyAuthoritativeReadyPin(
  state: DesiredObjectDecisionState,
  pinnedReady: DesiredAuthoritativeReadyContext | null,
  wireCodeOnFailure: DesiredWireRefusalCode
): DesiredObjectDecideOutput | null {
  if (!isCompleteReadyContext(state.authoritativeReady) || !isCompleteReadyContext(pinnedReady)) {
    return refusedOutput(
      state,
      'missing_authoritative_epoch',
      wireCodeOnFailure,
      'Operation requires complete authoritative Ready facts and a complete pinned Ready session.'
    );
  }
  if (
    pinnedReady.targetId !== state.targetId ||
    state.authoritativeReady.targetId !== state.targetId ||
    pinnedReady.connectionId !== state.authoritativeReady.connectionId ||
    pinnedReady.connectionGeneration !== state.authoritativeReady.connectionGeneration ||
    pinnedReady.deploymentId !== state.authoritativeReady.deploymentId ||
    pinnedReady.identityId !== state.authoritativeReady.identityId ||
    pinnedReady.receiptStoreId !== state.authoritativeReady.receiptStoreId
  ) {
    return refusedOutput(
      state,
      'connection_mismatch',
      wireCodeOnFailure,
      'Pinned Ready context does not match the current authoritative Ready session.'
    );
  }
  if (pinnedReady.physicalEpoch !== state.authoritativeReady.physicalEpoch) {
    return refusedOutput(
      state,
      'epoch_mismatch',
      wireCodeOnFailure,
      `Pinned physicalEpoch ${pinnedReady.physicalEpoch} disagrees with authoritative Epoch ${state.authoritativeReady.physicalEpoch}.`
    );
  }
  return null;
}

function appendRefusalEntry(
  meta: StoredSettlementMeta,
  entry: StoredRefusedEvidenceEntry
): StoredSettlementMeta {
  const already = meta.refusedEvidence.some(
    (item) => item.seq === entry.seq && item.epoch === entry.epoch
  );
  if (already) return meta;
  return {
    ...meta,
    refusedEvidence: [...meta.refusedEvidence.slice(-15), entry],
  };
}

function buildContradictoryFailedStatus(
  status: HostObjectStatus,
  reason: string
): HostObjectStatus {
  const rawAttempt = attemptOfStatus(status);
  const attempt = rawAttempt !== null && rawAttempt >= 1 ? rawAttempt : 1;
  return HostObjectStatusSchema.parse({
    id: status.id,
    kind: status.kind,
    phase: 'failed',
    attempt,
    cause: 'contradictory_final',
    residue: 'unknown',
    detail: { reason, refusedPhase: status.phase },
  });
}

function isValidCreateStorageEvidence(value: unknown): boolean {
  const validKinds = new Set(['not_touched', 'prior_available', 'detached_available', 'unusable']);
  if (typeof value === 'string') return validKinds.has(value);
  return isPlainObject(value) && typeof value.kind === 'string' && validKinds.has(value.kind);
}

/** What ended an object's open work: the one input to obligation discharge (B-R3). */
type DischargeCause =
  | 'local-cancel'
  | 'never_started'
  | 'fence'
  | 'exact_stop'
  | 'succeeded'
  | 'failed'
  | 'unknown'
  | 'contradictory'
  | 'idle-delete-receipt';

/**
 * B-R3: The one rule for which open obligation a cause discharges. A receipt-required obligation
 * closes only by its own receipt (the reported result of a retirement inspection, or the Native
 * idle-delete receipt), or by a local cancel of an object the Host never saw. Failure,
 * contradiction, never_started, a fence or an exact stop never stand in for a receipt.
 */
function obligationDischargedBy(
  obligation: DesiredBoundObligation,
  cause: DischargeCause
): boolean {
  if (!obligation.open) return false;
  if (cause === 'idle-delete-receipt') return obligation.kind === 'idle-delete';
  if (!obligation.receiptRequired || cause === 'local-cancel') return true;
  return (
    obligation.kind === 'retirement-inspection' &&
    (cause === 'succeeded' || cause === 'failed' || cause === 'unknown')
  );
}

/** B-R3: Whether an open obligation still waits for a receipt. */
function hasOpenReceiptObligation(obligations: readonly DesiredBoundObligation[]): boolean {
  return obligations.some((item) => item.open && item.receiptRequired);
}

function dischargeObligations(
  obligations: readonly DesiredBoundObligation[],
  cause: Exclude<DischargeCause, 'idle-delete-receipt'>,
  outcome: Exclude<DesiredStepOutcome, { readonly state: 'open' }>,
  observer: Readonly<Record<string, unknown>> | null,
  sanitizedStorageResult: Readonly<Record<string, unknown>> | null
): {
  readonly nextObligations: readonly DesiredBoundObligation[];
  readonly stepTransitions: readonly DesiredStepTransition[];
} {
  const nextObligations: DesiredBoundObligation[] = [];
  const stepTransitions: DesiredStepTransition[] = [];
  for (const item of obligations) {
    if (obligationDischargedBy(item, cause)) {
      nextObligations.push({ ...item, open: false });
      stepTransitions.push({
        obligationId: item.obligationId,
        obligationKind: item.kind,
        outcome,
        observer,
        sanitizedStorageResult,
      });
    } else {
      nextObligations.push(item);
    }
  }
  return { nextObligations, stepTransitions };
}

type DesiredAbsenceProof = Extract<HostObjectStatus, { readonly phase: 'absent' }>['proof'];

type AbsenceProofVerdict =
  | {
      readonly valid: true;
      readonly cause: 'never_started' | 'fence' | 'exact_stop';
      readonly outcome: Exclude<DesiredStepOutcome, { readonly state: 'open' }>;
      readonly allocation: 'closed-cancelled' | 'released';
    }
  | { readonly valid: false; readonly reason: string };

/**
 * A Sandbox may only have waited in the Host queue. For a finished image or transfer the same
 * Host also uses never_started to confirm withdrawal after a failure that left nothing behind
 * (T17b). A pending image handoff still needs the failed report until the receiver confirms it.
 */
function canReportNeverStarted(record: DesiredObjectRecordState, sessionEpoch: string): boolean {
  const { kind, contactLevel, lastStatus, stepOutcome } = record;
  if (contactLevel < 2) return true;
  if (kind === 'image' || kind === 'transfer') {
    return (
      record.lastObservedEpoch === sessionEpoch &&
      record.handoff.state !== 'pending' &&
      stepOutcome.state === 'failed' &&
      stepOutcome.owner === 'host' &&
      lastStatus?.phase === 'failed' &&
      lastStatus.residue === 'none'
    );
  }
  if (kind !== 'sandbox' || lastStatus === null) return false;
  return (
    lastStatus.phase === 'queued' ||
    (lastStatus.phase === 'failed' && lastStatus.residue === 'none')
  );
}

/**
 * B-R3: The one decider for whether a reported absence proof is valid for this object, this
 * Epoch and its open obligations. Every report path that can release an object calls it.
 */
function judgeAbsenceProof(
  existing: DesiredObjectRecordState,
  proof: DesiredAbsenceProof,
  report: {
    readonly sessionEpoch: string;
    readonly appliedRevision: number;
    readonly fact: DesiredSyncReportFact | null;
    readonly observedAt: string;
  }
): AbsenceProofVerdict {
  const id = existing.objectId;
  const receiptOpen = hasOpenReceiptObligation(existing.obligations);
  if (proof.kind === 'never_started') {
    if (!canReportNeverStarted(existing, report.sessionEpoch)) {
      return {
        valid: false,
        reason: `never_started refused after the Host reported ${id} as ${existing.lastStatus?.phase}.`,
      };
    }
    // checkDesiredObjectStatus already required the Absent stamp for never_started.
    const absentSent = existing.meta.absentSentRevision!;
    if (report.appliedRevision < absentSent) {
      return {
        valid: false,
        reason: `never_started refused because appliedRevision ${report.appliedRevision} does not cover absentSentRevision ${absentSent}.`,
      };
    }
    if (receiptOpen) {
      return {
        valid: false,
        reason: `never_started cannot satisfy the receipt that ${id} still owes.`,
      };
    }
    return {
      valid: true,
      cause: 'never_started',
      outcome: { state: 'cancelled', reason: 'never_started', settledAt: report.observedAt },
      allocation: 'closed-cancelled',
    };
  }
  if (proof.kind === 'exact_stop') {
    return {
      valid: true,
      cause: 'exact_stop',
      outcome: { state: 'succeeded', imageDigest: null, settledAt: report.observedAt },
      allocation: 'released',
    };
  }
  const verified =
    proof.kind === 'epoch_replacement'
      ? report.fact !== null && report.fact.epochReplacementFenceVerified
      : report.fact !== null && report.fact.operatorFenceAttestationVerified;
  if (!verified) {
    return { valid: false, reason: `Host ${proof.kind} proof for ${id} is unverified.` };
  }
  if (receiptOpen) {
    return {
      valid: false,
      reason: `${proof.kind} cannot satisfy the receipt that ${id} still owes.`,
    };
  }
  return {
    valid: true,
    cause: 'fence',
    outcome: { state: 'unknown', reason: proof.kind, settledAt: report.observedAt },
    allocation: 'released',
  };
}

/**
 * B-R3: Retained release evidence of a stored row: an absence proof that `judgeAbsenceProof`
 * accepted when it was recorded, or a retained Sandbox exact stop, or an object the Host never saw.
 */
function retainedReleaseEvidence(record: DesiredObjectRecordState): boolean {
  return (
    record.contactLevel === 0 ||
    (record.lastStatus !== null && record.lastStatus.phase === 'absent') ||
    (record.meta.metaKind === 'sandbox' &&
      (record.meta.retainedExactStopProof !== null || record.meta.neverStarted === true))
  );
}

/**
 * B-R3: A Sandbox whose registered delete covers attached storage, whose stop proof carries no
 * writer observation, and that has no idle-delete receipt to cover it, still waits for the
 * storage delete before Forget.
 */
function awaitsAttachedStorageDelete(record: DesiredObjectRecordState): boolean {
  return (
    record.kind === 'sandbox' &&
    record.meta.metaKind === 'sandbox' &&
    record.meta.deleteObligationRegistered &&
    record.meta.retainedExactStopProof !== null &&
    Object.keys(record.meta.retainedExactStopProof.writerObservation).length === 0 &&
    isPlainObject(record.spec.storage) &&
    !record.obligations.some((item) => item.kind === 'idle-delete')
  );
}

/**
 * B-R3: The one Forget decider, used by every path that can move an object to Forget
 * (withdrawal, Host report, handoff completion). A contacted object needs release evidence
 * (a proof accepted in this report, or retained evidence), no open obligation, no open
 * allocation, no pending handoff and no awaited storage delete. A non-withdrawn
 * run-to-completion object that succeeded is the positive case that needs no release proof.
 */
function canDischargeToForget(
  record: DesiredObjectRecordState,
  hasPendingHandoff: boolean,
  releaseProvedNow: boolean
): boolean {
  if (hasPendingHandoff) return false;
  if (awaitsAttachedStorageDelete(record)) return false;
  if (record.obligations.some((o) => o.open)) return false;
  if (record.allocationState === 'open') return false;
  if (
    record.want === 'run' &&
    (record.kind === 'image' || record.kind === 'storage' || record.kind === 'transfer') &&
    record.lastStatus !== null &&
    record.lastStatus.phase === 'succeeded'
  ) {
    return true;
  }
  return record.want !== 'run' && (releaseProvedNow || retainedReleaseEvidence(record));
}

/**
 * A success that names another request (a storage inspect result for another storageRef) is not
 * evidence about this object at all: a per-object non-proof, not a contradiction. Returns the
 * reason, or `null` when the success is about this object.
 */
function successInapplicable(
  existing: DesiredObjectRecordState,
  status: Extract<HostObjectStatus, { readonly phase: 'succeeded' }>
): string | null {
  if (
    existing.kind === 'storage' &&
    existing.spec.operation === 'inspect' &&
    typeof status.result.storageRef === 'string' &&
    status.result.storageRef !== existing.spec.storageRef
  ) {
    return `Storage inspect ${existing.objectId} result names storageRef ${status.result.storageRef}, not the requested ${String(existing.spec.storageRef)}.`;
  }
  return null;
}

/**
 * The one check whether a reported success is valid evidence for this object and its request
 * (image digest, storage inspect result bound to the requested storageRef, transfer staging).
 * Returns the contradiction, or `null` when the success stands.
 */
function successContradiction(
  existing: DesiredObjectRecordState,
  status: Extract<HostObjectStatus, { readonly phase: 'succeeded' }>,
  fact: DesiredSyncReportFact | null
): { readonly reason: string; readonly failedCheck: string } | null {
  const id = existing.objectId;
  if (existing.kind === 'image') {
    if (existing.spec.operation === 'presence') {
      const answer = HostImagePresenceResultSchema.safeParse(status.result);
      return answer.success && answer.data.digest === existing.spec.imageDigest
        ? null
        : {
            reason: `Archive presence for ${id} does not match its request.`,
            failedCheck: 'image.presence',
          };
    }
    const digest = typeof status.result.digest === 'string' ? status.result.digest : null;
    if (digest === null || !VALID_SHA256_DIGEST.test(digest)) {
      return {
        reason: `Image desired object ${id} reported succeeded without a valid sha256 image digest.`,
        failedCheck: 'image.digest',
      };
    }
    return null;
  }
  if (existing.kind === 'storage') {
    if (existing.spec.operation !== 'inspect') return null;
    if (fact !== null && fact.storageInspectRefusedReason !== null) {
      return { reason: fact.storageInspectRefusedReason, failedCheck: 'storage.inspect' };
    }
    if (fact === null || fact.sanitizedStorageResult === null) {
      return {
        reason: `Storage inspect ${id} reported succeeded with invalid result payload.`,
        failedCheck: 'storage.inspect',
      };
    }
    if (fact.sanitizedStorageResult.storageRef !== existing.spec.storageRef) {
      return {
        reason: `Storage inspect ${id} result names storageRef ${String(fact.sanitizedStorageResult.storageRef)}, not the requested ${String(existing.spec.storageRef)}.`,
        failedCheck: 'storage.inspect.storageRef',
      };
    }
    return null;
  }
  if (existing.kind === 'transfer' && existing.meta.metaKind === 'transfer') {
    const result = status.result;
    const sha = typeof result.sha256 === 'string' ? result.sha256 : null;
    if (existing.spec.operation === 'export' && result.state === 'exported') {
      const staged = existing.meta.stagedExport;
      const validExport =
        staged !== null &&
        sha !== null &&
        VALID_SHA256_DIGEST.test(sha) &&
        staged.byteLength === result.byteLength &&
        staged.sha256 === sha &&
        staged.relativePath !== null &&
        staged.relativePath === existing.spec.relativePath &&
        staged.slot !== null &&
        staged.slot === existing.spec.slot;
      if (!validExport) {
        return {
          reason: `Transfer export ${id} claimed exported without matching staged digest, relativePath and slot.`,
          failedCheck: 'transfer.stagedExport',
        };
      }
      return null;
    }
    if (result.state === 'exported' && (sha === null || !VALID_SHA256_DIGEST.test(sha))) {
      return {
        reason: `Transfer ${id} claimed exported without a valid sha256.`,
        failedCheck: 'transfer.result.sha256',
      };
    }
    if (existing.spec.operation === 'collect' && result.outcome === 'candidate') {
      const staged = existing.meta.stagedCollect;
      const validCollect =
        staged !== null &&
        sha !== null &&
        VALID_SHA256_DIGEST.test(sha) &&
        staged.byteLength === result.byteLength &&
        staged.sha256 === sha;
      if (!validCollect) {
        return {
          reason: `Transfer collect ${id} claimed candidate without matching staged archive digest.`,
          failedCheck: 'transfer.stagedCollect',
        };
      }
    }
  }
  return null;
}

function applySandboxWithdrawPatch(
  meta: StoredSettlementMeta,
  patch: ParsedSandboxWithdrawPatch | null
):
  | { readonly ok: true; readonly meta: StoredSettlementMeta; readonly changed: boolean }
  | {
      readonly ok: false;
      readonly reason: string;
    } {
  if (patch === null) return { ok: true, meta, changed: false };
  if (meta.metaKind !== 'sandbox') {
    return {
      ok: false,
      reason: 'Only Sandbox desired objects accept withdrawal metadata patches.',
    };
  }
  if (meta.idleDeleteReceiptRequired && patch.idleDeleteReceiptRequired === false) {
    return { ok: false, reason: 'Cannot clear registered idleDeleteReceiptRequired obligation.' };
  }
  if (meta.bridgeCloseObligationRegistered && patch.bridgeCloseObligationRegistered === false) {
    return {
      ok: false,
      reason: 'Cannot clear registered bridgeCloseObligationRegistered obligation.',
    };
  }
  if (meta.deleteObligationRegistered && patch.deleteObligationRegistered === false) {
    return { ok: false, reason: 'Cannot clear registered deleteObligationRegistered obligation.' };
  }
  const nextStopMode = patch.stopMode !== null ? patch.stopMode : meta.stopMode;
  const nextIdle = meta.idleDeleteReceiptRequired || patch.idleDeleteReceiptRequired === true;
  const nextBridge =
    meta.bridgeCloseObligationRegistered || patch.bridgeCloseObligationRegistered === true;
  const nextDelete = meta.deleteObligationRegistered || patch.deleteObligationRegistered === true;
  const changed =
    nextStopMode !== meta.stopMode ||
    nextIdle !== meta.idleDeleteReceiptRequired ||
    nextBridge !== meta.bridgeCloseObligationRegistered ||
    nextDelete !== meta.deleteObligationRegistered;
  return {
    ok: true,
    changed,
    meta: {
      ...meta,
      stopMode: nextStopMode,
      idleDeleteReceiptRequired: nextIdle,
      bridgeCloseObligationRegistered: nextBridge,
      deleteObligationRegistered: nextDelete,
    },
  };
}

function validateDecisionInputs(
  state: DesiredObjectDecisionState,
  event: DesiredObjectDecideEvent
): string | null {
  if (!isPlainObject(state) || !isPlainObject(event)) {
    return 'Decision state and event must be plain objects.';
  }
  if (
    typeof state.targetId !== 'string' ||
    state.targetId.length === 0 ||
    !isPlainObject(state.targetRevision) ||
    typeof state.targetRevision.exists !== 'boolean' ||
    typeof state.targetRevision.revision !== 'number' ||
    !Number.isSafeInteger(state.targetRevision.revision) ||
    state.targetRevision.revision < 0 ||
    !Array.isArray(state.activeObjects) ||
    !Array.isArray(state.historicalObjectIds) ||
    !Array.isArray(state.pendingOutbox) ||
    state.subject === undefined ||
    state.authoritativeReady === undefined
  ) {
    return 'Decision state is missing required closed fields.';
  }
  if (typeof event.observedAt !== 'string' || event.observedAt.length === 0) {
    return 'Decision event requires non-empty observedAt.';
  }
  switch (event.kind) {
    case 'admit': {
      if (
        (event.replyKind !== 'upsert' && event.replyKind !== 'admit-sandbox-allocation') ||
        !isPlainObject(event.object) ||
        typeof event.specDigest !== 'string' ||
        event.specDigest.length === 0 ||
        event.resolvedOriginEpochId === undefined ||
        event.pinnedReady === undefined ||
        !isPlainObject(event.callerMeta) ||
        !Array.isArray(event.initialObligations) ||
        typeof event.admitAllocation !== 'boolean' ||
        event.sandboxAllocation === undefined ||
        event.blobInsert === undefined
      ) {
        return 'admit event is missing required closed fields.';
      }
      return null;
    }
    case 'abort-allocation':
      return typeof event.attemptId === 'string' &&
        event.attemptId.length > 0 &&
        typeof event.createRequestId === 'string' &&
        event.createRequestId.length > 0
        ? null
        : 'Allocation abort requires the original attempt and Create request.';
    case 'withdraw': {
      if (
        typeof event.objectId !== 'string' ||
        event.objectId.length === 0 ||
        typeof event.advanceRequestId !== 'string' ||
        event.advanceRequestId.length === 0 ||
        event.pinnedReady === undefined ||
        event.explicitObligation === undefined ||
        event.sandboxWithdrawPatch === undefined
      ) {
        return 'withdraw event is missing required closed fields.';
      }
      return null;
    }
    case 'stage-transfer': {
      if (
        typeof event.objectId !== 'string' ||
        event.objectId.length === 0 ||
        typeof event.advanceRequestId !== 'string' ||
        event.advanceRequestId.length === 0 ||
        event.pinnedReady === undefined ||
        event.stagePatch === undefined
      ) {
        return 'stage-transfer event is missing required closed fields.';
      }
      return null;
    }
    case 'apply-sync': {
      if (
        event.pinnedReady === undefined ||
        !isPlainObject(event.inventory) ||
        typeof event.inventory.appliedRevision !== 'number' ||
        !Number.isSafeInteger(event.inventory.appliedRevision) ||
        event.inventory.appliedRevision < 0 ||
        typeof event.inventory.seq !== 'number' ||
        !Number.isSafeInteger(event.inventory.seq) ||
        event.inventory.seq < 1 ||
        typeof event.inventoryDigest !== 'string' ||
        event.inventoryDigest.length === 0 ||
        event.observer === undefined ||
        !isPlainObject(event.reportFactsByObjectId)
      ) {
        return 'apply-sync event is missing required closed fields.';
      }
      return null;
    }
    case 'complete-handoff': {
      if (
        typeof event.objectId !== 'string' ||
        event.objectId.length === 0 ||
        typeof event.handoffId !== 'string' ||
        event.handoffId.length === 0 ||
        (event.handoffKind !== 'image-prepared' &&
          event.handoffKind !== 'sandbox-runtime' &&
          event.handoffKind !== 'storage-binding') ||
        typeof event.originalKey !== 'string' ||
        event.originalKey.length === 0 ||
        typeof event.resultDigest !== 'string' ||
        event.resultDigest.length === 0 ||
        (event.receiverDecision !== 'pending' &&
          event.receiverDecision !== 'verified' &&
          event.receiverDecision !== 'refused') ||
        event.refusalReason === undefined ||
        typeof event.idleDeleteClosed !== 'boolean'
      ) {
        return 'complete-handoff event is missing required closed fields.';
      }
      return null;
    }
    default:
      return 'Unknown desired-object decision event kind.';
  }
}

function decideWithdrawRecord(
  state: DesiredObjectDecisionState,
  existing: DesiredObjectRecordState,
  explicitObligation: DesiredBoundObligation | null,
  sandboxWithdrawPatch: ParsedSandboxWithdrawPatch | null,
  observedAt: string,
  replyKind: 'upsert' | 'advance-want',
  abortCreateRequestId: string | null
): DesiredObjectDecideOutput {
  // Exact retries replay their receipt before this decision. A new withdrawal cannot regress Forget.
  if (existing.want === 'forget') {
    return refusedOutput(
      state,
      'protocol_fault',
      'nanohost_object_protocol_fault',
      `Desired object ${existing.objectId} cannot regress want from forget to absent.`
    );
  }
  const patchResult = applySandboxWithdrawPatch(existing.meta, sandboxWithdrawPatch);
  if (!patchResult.ok) {
    return refusedOutput(
      state,
      'spec_digest_mismatch',
      'nanohost_object_spec_conflict',
      patchResult.reason
    );
  }
  if (
    explicitObligation !== null &&
    explicitObligation.receiptRequired &&
    (explicitObligation.occurrenceId === null || explicitObligation.occurrenceId.length === 0)
  ) {
    return refusedOutput(
      state,
      'protocol_fault',
      'nanohost_object_protocol_fault',
      `Explicit obligation ${explicitObligation.obligationId} requires an occurrenceId.`
    );
  }
  const mergedObligations =
    explicitObligation !== null &&
    !existing.obligations.some((item) => item.obligationId === explicitObligation.obligationId)
      ? [...existing.obligations, explicitObligation]
      : existing.obligations;

  // S2: Mark-0 withdrawal: the Host never saw the object, so a local cancel discharges its
  // duties and the one Forget decider releases it without a Host proof.
  const cancelOutcome: Exclude<DesiredStepOutcome, { readonly state: 'open' }> =
    existing.stepOutcome.state === 'open'
      ? { state: 'cancelled', reason: 'withdrawn before exposure', settledAt: observedAt }
      : existing.stepOutcome;
  const localCancel = dischargeObligations(
    mergedObligations,
    'local-cancel',
    cancelOutcome,
    null,
    null
  );
  const createRequestIdForCancel =
    existing.kind === 'sandbox' && typeof existing.spec.createRequestId === 'string'
      ? existing.spec.createRequestId
      : null;
  const cancelCandidate: DesiredObjectRecordState = {
    ...existing,
    want: 'absent',
    meta: patchResult.meta,
    stepOutcome: cancelOutcome,
    allocationState:
      existing.allocationState === 'open' ? 'closed-cancelled' : existing.allocationState,
    obligations: localCancel.nextObligations,
    updatedAt: observedAt,
    settledAt: existing.settledAt !== null ? existing.settledAt : observedAt,
    forgottenAt: null,
  };
  if (
    existing.contactLevel === 0 &&
    canDischargeToForget(cancelCandidate, existing.handoff.state === 'pending', false)
  ) {
    const nextRevision = state.targetRevision.revision + 1;
    const stepTransitions = localCancel.stepTransitions;
    const allocationTransitions: DesiredAllocationTransition[] =
      existing.allocationState === 'open' && createRequestIdForCancel !== null
        ? [{ createRequestId: createRequestIdForCancel, nextState: 'closed-cancelled', observedAt }]
        : [];
    const nextRecord: DesiredObjectRecordState = {
      ...cancelCandidate,
      want: 'forget',
      desiredRevision: nextRevision,
    };
    const stored = toStoredRecord(nextRecord);
    return {
      disposition: 'mutated',
      nextRevision,
      revisionOp: buildRevisionWriteOp(
        state.targetId,
        state.targetRevision,
        nextRevision,
        state.targetRevision.lastSync,
        observedAt
      ),
      blobOp: { kind: 'none' },
      blobPruneDigests: [],
      objectOps: [{ kind: 'update', record: nextRecord }],
      outboxOps: [],
      stepTransitions,
      allocationTransitions,
      journalStepOps: stepTransitions.map((transition) => ({
        objectId: nextRecord.objectId,
        targetId: nextRecord.targetId,
        kind: nextRecord.kind,
        spec: nextRecord.spec,
        meta: nextRecord.meta,
        observedAt,
        transition,
      })),
      journalAllocationOps: allocationTransitions.map((transition) => ({
        targetId: nextRecord.targetId,
        incarnationId: nextRecord.objectId,
        transition,
      })),
      reply:
        replyKind === 'upsert'
          ? { kind: 'upsert', revision: nextRevision, record: stored }
          : { kind: 'advance-want', revision: nextRevision, record: stored },
      refusalError: null,
    };
  }

  if (
    abortCreateRequestId === null &&
    existing.want === 'absent' &&
    mergedObligations.length === existing.obligations.length &&
    !patchResult.changed
  ) {
    const record = toStoredRecord(existing);
    return noChangeOutput(
      state,
      replyKind === 'upsert'
        ? { kind: 'upsert', revision: state.targetRevision.revision, record }
        : { kind: 'advance-want', revision: state.targetRevision.revision, record }
    );
  }

  // Aborting the Core allocation cannot discharge an exposed Sandbox's exact Stop.
  const allocationTransitions: DesiredAllocationTransition[] =
    abortCreateRequestId === null
      ? []
      : [{ createRequestId: abortCreateRequestId, nextState: 'closed-failed', observedAt }];
  // Exposed withdrawal (`contactLevel >= 1` or pending handoff): advance `want -> 'absent'`, keep duties open.
  const nextRevision =
    existing.want === 'run' ? state.targetRevision.revision + 1 : state.targetRevision.revision;
  const nextRecord: DesiredObjectRecordState = {
    ...existing,
    want: 'absent',
    desiredRevision: existing.want === 'run' ? nextRevision : existing.desiredRevision,
    meta: patchResult.meta,
    obligations: mergedObligations,
    allocationState: abortCreateRequestId === null ? existing.allocationState : 'closed-failed',
    updatedAt: observedAt,
  };
  const stored = toStoredRecord(nextRecord);
  return {
    disposition: 'mutated',
    nextRevision,
    revisionOp:
      nextRevision > state.targetRevision.revision
        ? buildRevisionWriteOp(
            state.targetId,
            state.targetRevision,
            nextRevision,
            state.targetRevision.lastSync,
            observedAt
          )
        : { kind: 'none' },
    blobOp: { kind: 'none' },
    blobPruneDigests: [],
    objectOps: [{ kind: 'update', record: nextRecord }],
    outboxOps: [],
    stepTransitions: [],
    allocationTransitions,
    journalStepOps: [],
    journalAllocationOps: allocationTransitions.map((transition) => ({
      targetId: nextRecord.targetId,
      incarnationId: nextRecord.objectId,
      transition,
    })),
    reply:
      replyKind === 'upsert'
        ? { kind: 'upsert', revision: nextRevision, record: stored }
        : { kind: 'advance-want', revision: nextRevision, record: stored },
    refusalError: null,
  };
}

/**
 * K5 (A-10): Which immutable settlement field a repeated admission would change, or `null`.
 * A field the caller omits (parsed as null) is not a change; a supplied field must equal
 * the stored one. On Absent the Sandbox withdrawal fields belong to the withdrawal patch instead.
 */
function immutableMetaConflict(
  existing: StoredSettlementMeta,
  caller: CallerSettlementMeta,
  want: DesiredObjectWant
): string | null {
  if (existing.metaKind !== caller.metaKind) return 'metadata kind';
  if (existing.metaKind === 'image-prepared' && caller.metaKind === 'image-prepared') {
    if (
      existing.operation !== caller.operation ||
      existing.authoredArtifactId !== caller.authoredArtifactId ||
      existing.authoredArtifactVersion !== caller.authoredArtifactVersion ||
      existing.authoredContentDigest !== caller.authoredContentDigest ||
      existing.inputDigest !== caller.inputDigest ||
      (caller.requiresNativeImageHandoff !== null &&
        existing.requiresNativeImageHandoff !== caller.requiresNativeImageHandoff)
    ) {
      return 'prepared image identity';
    }
    if (
      caller.originalExecutionRef !== null &&
      !stableEqual(caller.originalExecutionRef, existing.originalExecutionRef)
    ) {
      return 'originalExecutionRef';
    }
    return null;
  }
  if (existing.metaKind === 'sandbox' && caller.metaKind === 'sandbox') {
    if (
      (caller.originalExecutionRef !== null &&
        !stableEqual(caller.originalExecutionRef, existing.originalExecutionRef)) ||
      (caller.attemptId !== null && caller.attemptId !== existing.attemptId) ||
      (caller.createRequestId !== null && caller.createRequestId !== existing.createRequestId)
    ) {
      return 'Sandbox allocation identity';
    }
    if (
      want === 'run' &&
      ((caller.stopMode !== null && caller.stopMode !== existing.stopMode) ||
        (caller.idleDeleteReceiptRequired !== null &&
          caller.idleDeleteReceiptRequired !== existing.idleDeleteReceiptRequired) ||
        (caller.bridgeCloseObligationRegistered !== null &&
          caller.bridgeCloseObligationRegistered !== existing.bridgeCloseObligationRegistered) ||
        (caller.deleteObligationRegistered !== null &&
          caller.deleteObligationRegistered !== existing.deleteObligationRegistered))
    ) {
      return 'Sandbox withdrawal fields on Run';
    }
    return null;
  }
  if (existing.metaKind === 'storage' && caller.metaKind === 'storage') {
    if (
      (caller.retirementInspection !== null &&
        caller.retirementInspection !== existing.retirementInspection) ||
      (caller.writerHold !== null && !stableEqual(caller.writerHold, existing.writerHold))
    ) {
      return 'storage metadata';
    }
    return null;
  }
  if (existing.metaKind === 'transfer' && caller.metaKind === 'transfer') {
    for (const [stored, supplied] of [
      [existing.stagedExport, caller.stagedExport],
      [existing.stagedCollect, caller.stagedCollect],
    ] as const) {
      if (supplied === null) continue;
      if (stored !== null ? !stableEqual(stored, supplied) : want !== 'run') {
        return 'transfer staging';
      }
    }
    return null;
  }
  return null;
}

function decideAdmit(
  state: DesiredObjectDecisionState,
  event: Extract<DesiredObjectDecideEvent, { readonly kind: 'admit' }>
): DesiredObjectDecideOutput {
  const { object, observedAt } = event;
  if (object.want !== 'run' && object.want !== 'absent') {
    return refusedOutput(
      state,
      'invalid_event_input',
      'nanohost_object_protocol_fault',
      `Public admission cannot set want to ${String(object.want)}.`,
      400
    );
  }
  const blobOp: DesiredBlobWriteOp =
    event.blobInsert !== null
      ? {
          kind: 'insert',
          digest: event.blobInsert.digest,
          byteLength: event.blobInsert.byteLength,
          contentBase64: event.blobInsert.contentBase64,
          createdAt: observedAt,
        }
      : { kind: 'none' };

  const existing = state.subject;
  if (existing !== null) {
    if (existing.kind !== object.kind || existing.specDigest !== event.specDigest) {
      return refusedOutput(
        state,
        'spec_digest_mismatch',
        'nanohost_object_spec_conflict',
        `Desired object ${object.id} has an immutable spec and cannot be rewritten.`
      );
    }
    if (
      existing.originEpochId !== null &&
      event.resolvedOriginEpochId !== null &&
      existing.originEpochId !== event.resolvedOriginEpochId
    ) {
      return refusedOutput(
        state,
        'epoch_mismatch',
        'nanohost_object_spec_conflict',
        `Desired object ${object.id} has an immutable origin_epoch_id and cannot be rewritten.`
      );
    }
    // K5 (A-10): a repeated upsert, Run or Absent, must match the stored immutable metadata.
    const metaConflict = immutableMetaConflict(existing.meta, event.callerMeta, object.want);
    if (metaConflict !== null) {
      return refusedOutput(
        state,
        'spec_digest_mismatch',
        'nanohost_object_spec_conflict',
        `Desired object ${object.id} immutable settlement metadata conflicts with existing row (${metaConflict}).`
      );
    }
    if (object.want === 'run') {
      if (existing.want !== 'run' || existing.forgottenAt !== null) {
        return refusedOutput(
          state,
          'spec_digest_mismatch',
          'nanohost_object_spec_conflict',
          `Desired object ${object.id} want (${existing.want}) cannot regress to run.`
        );
      }
      // Allow staging a transfer via upsert on an existing unsettled transfer Run row.
      if (existing.meta.metaKind === 'transfer' && event.callerMeta.metaKind === 'transfer') {
        const wantsStageExport = event.callerMeta.stagedExport !== null;
        const wantsStageCollect = event.callerMeta.stagedCollect !== null;
        if (wantsStageExport && wantsStageCollect) {
          return refusedOutput(
            state,
            'spec_digest_mismatch',
            'nanohost_object_spec_conflict',
            `Transfer desired object ${existing.objectId} cannot set both stagedExport and stagedCollect.`
          );
        }
        if (wantsStageExport || wantsStageCollect) {
          const stagePatch: ParsedTransferStagePatch = wantsStageExport
            ? { kind: 'export', stagedExport: event.callerMeta.stagedExport! }
            : { kind: 'collect', stagedCollect: event.callerMeta.stagedCollect! };
          const stagedResult = decideStageTransfer(state, {
            kind: 'stage-transfer',
            objectId: existing.objectId,
            advanceRequestId: existing.objectId,
            pinnedReady: event.pinnedReady,
            stagePatch,
            observedAt,
          });
          if (stagedResult.disposition === 'refused') return stagedResult;
          const stagedRecord =
            stagedResult.reply !== null &&
            stagedResult.reply.kind === 'advance-want' &&
            stagedResult.reply.record !== null
              ? stagedResult.reply.record
              : toStoredRecord(existing);
          return {
            ...stagedResult,
            reply: {
              kind: 'upsert',
              revision: stagedResult.nextRevision,
              record: stagedRecord,
            },
          };
        }
      }
      const record = toStoredRecord(existing);
      const reply: DesiredDecideReply =
        event.replyKind === 'admit-sandbox-allocation' && event.sandboxAllocation !== null
          ? {
              kind: 'admit-sandbox-allocation',
              revision: state.targetRevision.revision,
              record,
              executionId: event.sandboxAllocation.executionId,
              stepId: event.sandboxAllocation.stepId,
            }
          : { kind: 'upsert', revision: state.targetRevision.revision, record };
      if (blobOp.kind === 'none') {
        return noChangeOutput(state, reply);
      }
      return {
        disposition: 'mutated',
        nextRevision: state.targetRevision.revision,
        revisionOp: { kind: 'none' },
        blobOp,
        blobPruneDigests: [],
        objectOps: [],
        outboxOps: [],
        stepTransitions: [],
        allocationTransitions: [],
        journalStepOps: [],
        journalAllocationOps: [],
        reply,
        refusalError: null,
      };
    }

    // Existing row with object.want === 'absent': delegate to unified withdrawal transition.
    const withdrawPatch = event.callerMeta.metaKind === 'sandbox' ? event.callerMeta : null;
    let explicitIdle: DesiredBoundObligation | null = null;
    for (const o of event.initialObligations) {
      if (o.kind === 'idle-delete') {
        explicitIdle = o;
        break;
      }
    }
    return decideWithdrawRecord(
      state,
      existing,
      explicitIdle,
      withdrawPatch,
      observedAt,
      'upsert',
      null
    );
  }

  // New row admission.
  // NanoHost parses every unfamiliar object, even if its first requested state is absent.
  if (object.kind === 'transfer' && !hasValidTransferPath(object.spec)) {
    return refusedOutput(
      state,
      'invalid_event_input',
      'nanohost_object_protocol_fault',
      'Invalid NanoHost transfer path.'
    );
  }
  const nextRevision = state.targetRevision.revision + 1;
  const resolvedOriginEpochId =
    event.resolvedOriginEpochId !== null
      ? event.resolvedOriginEpochId
      : state.authoritativeReady !== null
        ? state.authoritativeReady.physicalEpoch
        : null;
  if (
    object.want === 'run' &&
    (resolvedOriginEpochId === null || resolvedOriginEpochId.length === 0)
  ) {
    return refusedOutput(
      state,
      'missing_authoritative_epoch',
      'nanohost_object_protocol_fault',
      `Admitting Run desired object ${object.id} requires a non-empty physical Epoch.`
    );
  }
  const newRecord: DesiredObjectRecordState = {
    targetId: state.targetId,
    objectId: object.id,
    kind: object.kind,
    want: object.want,
    spec: object.spec as Readonly<Record<string, unknown>>,
    specDigest: event.specDigest,
    desiredRevision: nextRevision,
    contactLevel: 0,
    originEpochId: resolvedOriginEpochId,
    meta: initialSettlementMeta(event.callerMeta),
    stepOutcome: { state: 'open' },
    handoff: { state: 'none' },
    allocationState: event.admitAllocation ? 'open' : 'none',
    obligations: event.initialObligations,
    lastStatus: null,
    lastObservedEpoch: null,
    lastObservedSeq: null,
    lastObservedAttempt: null,
    createdAt: observedAt,
    updatedAt: observedAt,
    settledAt: null,
    forgottenAt: null,
  };
  const singleWireBytes = measureSnapshotBytes([toDesiredWireObject(newRecord)]);
  if (singleWireBytes > NANOHOST_OBJECT_EXCHANGE_MAX_BYTES) {
    return refusedOutput(
      state,
      'set_bound_exceeded',
      'nanohost_object_payload_too_large',
      `Host desired object ${newRecord.objectId} alone (${singleWireBytes} bytes) exceeds the single-snapshot bound (${NANOHOST_OBJECT_EXCHANGE_MAX_BYTES} bytes).`,
      413,
      'single_object_too_large'
    );
  }
  const reservedSandboxIds = state.reservedSandboxIds ?? [];
  const nextActiveRecords = [...state.activeObjects, newRecord];
  const beforeBudget = computeDesiredObjectBudget(state.activeObjects, reservedSandboxIds);
  const afterBudget = computeDesiredObjectBudget(nextActiveRecords, reservedSandboxIds);
  if (
    nextActiveRecords.length > NANOHOST_OBJECT_EXCHANGE_MAX_OBJECTS ||
    (afterBudget.committedUsage > NANOHOST_OBJECT_EXCHANGE_MAX_OBJECTS &&
      afterBudget.committedUsage > beforeBudget.committedUsage)
  ) {
    return refusedOutput(
      state,
      'set_bound_exceeded',
      'nanohost_object_set_bound_exceeded',
      `Host desired-object budget requires ${afterBudget.committedUsage} slots (${nextActiveRecords.length} active objects, ${afterBudget.reservedSandboxCount} reserved Sandbox(es)), exceeding the single-snapshot bound (${NANOHOST_OBJECT_EXCHANGE_MAX_OBJECTS}).`,
      409,
      'object_count'
    );
  }
  const nextActiveWire = nextActiveRecords
    .sort((left, right) => compareCodeUnits(left.objectId, right.objectId))
    .map(toDesiredWireObject);
  const aggregateBytes = measureSnapshotBytes(nextActiveWire);
  if (aggregateBytes > NANOHOST_OBJECT_EXCHANGE_MAX_BYTES) {
    return refusedOutput(
      state,
      'set_bound_exceeded',
      'nanohost_object_set_bound_exceeded',
      `Host desired snapshot size (${aggregateBytes} bytes) exceeds the single-snapshot bound (${NANOHOST_OBJECT_EXCHANGE_MAX_BYTES} bytes).`,
      409,
      'snapshot_bytes'
    );
  }
  const stored = toStoredRecord(newRecord);
  const reply: DesiredDecideReply =
    event.replyKind === 'admit-sandbox-allocation' && event.sandboxAllocation !== null
      ? {
          kind: 'admit-sandbox-allocation',
          revision: nextRevision,
          record: stored,
          executionId: event.sandboxAllocation.executionId,
          stepId: event.sandboxAllocation.stepId,
        }
      : { kind: 'upsert', revision: nextRevision, record: stored };

  return {
    disposition: 'mutated',
    nextRevision,
    revisionOp: buildRevisionWriteOp(
      state.targetId,
      state.targetRevision,
      nextRevision,
      state.targetRevision.lastSync,
      observedAt
    ),
    blobOp,
    blobPruneDigests: [],
    objectOps: [{ kind: 'insert', record: newRecord }],
    outboxOps: [],
    stepTransitions: [],
    allocationTransitions: [],
    journalStepOps: [],
    journalAllocationOps: [],
    reply,
    refusalError: null,
  };
}

function decideStageTransfer(
  state: DesiredObjectDecisionState,
  event: Extract<DesiredObjectDecideEvent, { readonly kind: 'stage-transfer' }>
): DesiredObjectDecideOutput {
  const existing = state.subject;
  if (existing === null) {
    return noChangeOutput(state, {
      kind: 'advance-want',
      revision: state.targetRevision.revision,
      record: null,
    });
  }
  const pinErr = verifyAuthoritativeReadyPin(
    state,
    event.pinnedReady,
    'nanohost_object_protocol_fault'
  );
  if (pinErr !== null) return pinErr;
  if (existing.want !== 'run' || existing.forgottenAt !== null) {
    return refusedOutput(
      state,
      'spec_digest_mismatch',
      'nanohost_object_spec_conflict',
      `Desired object ${existing.objectId} want (${existing.want}) cannot advance to run.`
    );
  }
  if (event.stagePatch === null) {
    return noChangeOutput(state, {
      kind: 'advance-want',
      revision: state.targetRevision.revision,
      record: toStoredRecord(existing),
    });
  }
  if (existing.kind !== 'transfer' || existing.meta.metaKind !== 'transfer') {
    return refusedOutput(
      state,
      'spec_digest_mismatch',
      'nanohost_object_spec_conflict',
      `Desired object ${existing.objectId} (${existing.kind}) cannot record transfer staging metadata.`
    );
  }
  if (existing.settledAt !== null) {
    return refusedOutput(
      state,
      'spec_digest_mismatch',
      'nanohost_object_spec_conflict',
      `Transfer desired object ${existing.objectId} is already settled and cannot accept staging metadata.`
    );
  }
  let nextMeta: StoredSettlementMeta;
  if (event.stagePatch.kind === 'export') {
    if (existing.meta.stagedExport !== null) {
      if (stableEqual(existing.meta.stagedExport, event.stagePatch.stagedExport)) {
        return noChangeOutput(state, {
          kind: 'advance-want',
          revision: state.targetRevision.revision,
          record: toStoredRecord(existing),
        });
      }
      return refusedOutput(
        state,
        'spec_digest_mismatch',
        'nanohost_object_spec_conflict',
        `Transfer desired object ${existing.objectId} stagedExport metadata is immutable.`
      );
    }
    nextMeta = { ...existing.meta, stagedExport: event.stagePatch.stagedExport };
  } else {
    if (existing.meta.stagedCollect !== null) {
      if (stableEqual(existing.meta.stagedCollect, event.stagePatch.stagedCollect)) {
        return noChangeOutput(state, {
          kind: 'advance-want',
          revision: state.targetRevision.revision,
          record: toStoredRecord(existing),
        });
      }
      return refusedOutput(
        state,
        'spec_digest_mismatch',
        'nanohost_object_spec_conflict',
        `Transfer desired object ${existing.objectId} stagedCollect metadata is immutable.`
      );
    }
    nextMeta = { ...existing.meta, stagedCollect: event.stagePatch.stagedCollect };
  }
  const nextRecord: DesiredObjectRecordState = {
    ...existing,
    meta: nextMeta,
    updatedAt: event.observedAt,
  };
  return {
    disposition: 'mutated',
    nextRevision: state.targetRevision.revision,
    revisionOp: { kind: 'none' },
    blobOp: { kind: 'none' },
    blobPruneDigests: [],
    objectOps: [{ kind: 'update', record: nextRecord }],
    outboxOps: [],
    stepTransitions: [],
    allocationTransitions: [],
    journalStepOps: [],
    journalAllocationOps: [],
    reply: {
      kind: 'advance-want',
      revision: state.targetRevision.revision,
      record: toStoredRecord(nextRecord),
    },
    refusalError: null,
  };
}

function sentRevisions(meta: StoredSettlementMeta): readonly number[] {
  return [meta.runSentRevision, meta.absentSentRevision, meta.forgetSentRevision].filter(
    (revision) => revision !== null
  );
}

/**
 * The revision from which on every answer named this object, or null when the latest one did not.
 * An object that leaves the answer gets a new `desiredRevision`, which no sent revision reaches.
 */
function namedSinceRevision(row: DesiredObjectRecordState): number | null {
  const current = sentRevisions(row.meta).filter((revision) => revision >= row.desiredRevision);
  return current.length > 0 ? Math.min(...current) : null;
}

/**
 * Whether the records prove that the answer with `revision` named a Sandbox. Core leaves a Sandbox
 * out while it is Lost and after its order to end, but does not record which answers did. Where the
 * records do not tell, the answer is no: a missing report then proves nothing.
 */
function wasNamedAt(
  row: DesiredObjectRecordState,
  revision: number,
  lastSentRevision: number,
  lifecycleState: string | undefined
): boolean {
  const { runSentRevision, absentSentRevision } = row.meta;
  const sent = sentRevisions(row.meta);
  if (sent.length === 0 || revision < Math.min(...sent)) return false;
  if (sent.includes(revision)) return true;
  const since = namedSinceRevision(row);
  if (since !== null && revision >= since) return true;
  // An answer with an order puts `desiredRevision` one further, and the next answer reaches it.
  const lastHadOrder =
    row.want === 'absent' && absentSentRevision !== null && row.desiredRevision > lastSentRevision;
  if (lastHadOrder && revision === lastSentRevision) return true;
  // A Sandbox comes back from Lost only after a report of it. Without one, every answer named it
  // from the first on, up to its order to end or up to Lost.
  if (row.contactLevel === 2) return false;
  const wasLost = lifecycleState === 'lost' || lifecycleState === 'stopped';
  return revision <= (absentSentRevision ?? (wasLost ? (runSentRevision ?? 0) : lastSentRevision));
}

/** Whether a report shows that the Host still has this Sandbox or still makes it (S11). */
function showsPresence(status: HostObjectStatus): boolean {
  switch (status.phase) {
    case 'running':
    case 'attempting':
      return true;
    case 'failed':
      return status.residue === 'present';
    case 'unknown':
      return status.what === 'cancel_unjoined' || status.what === 'standing_bridge_lost';
    default:
      return false;
  }
}

function decideApplySync(
  state: DesiredObjectDecisionState,
  event: Extract<DesiredObjectDecideEvent, { readonly kind: 'apply-sync' }>
): DesiredObjectDecideOutput {
  const { inventory, inventoryDigest, observer, observedAt } = event;
  // Whatever waits for the storage between the arrival and this write uses up the time of a stop.
  const writtenAt = event.writtenAt ?? observedAt;
  const isExactRepeat = event.isExactRepeat === true;
  // 1. Verify 7-field authoritative Ready pin, inventory.session, and observer.
  const pinErr = verifyAuthoritativeReadyPin(
    state,
    event.pinnedReady,
    'nanohost_object_sync_rejected'
  );
  if (pinErr !== null) return pinErr;
  const ready = state.authoritativeReady!;
  if (
    inventory.session.physicalEpoch !== ready.physicalEpoch ||
    inventory.session.connectionGeneration !== ready.connectionGeneration ||
    inventory.session.receiptStoreId !== ready.receiptStoreId
  ) {
    return refusedOutput(
      state,
      'connection_mismatch',
      'nanohost_object_sync_rejected',
      `Host Sync inventory session disagrees with the current authoritative Ready session for ${state.targetId}.`
    );
  }
  if (
    observer !== null &&
    (observer.targetId !== state.targetId ||
      observer.identityId !== ready.identityId ||
      observer.deploymentId !== ready.deploymentId ||
      observer.physicalEpoch !== ready.physicalEpoch ||
      observer.connectionGeneration !== ready.connectionGeneration ||
      observer.receiptStoreId !== ready.receiptStoreId)
  ) {
    return refusedOutput(
      state,
      'connection_mismatch',
      'nanohost_object_sync_rejected',
      `Host Sync observer disagrees with the current authoritative Ready session for ${state.targetId}.`
    );
  }

  // 2. Durable lastSync monotonic coordinate checks (A-1).
  const lastSync = state.targetRevision.lastSync;
  if (lastSync !== null) {
    if (inventory.session.connectionGeneration < lastSync.generation) {
      return refusedOutput(
        state,
        'sync_rejected',
        'nanohost_object_sync_rejected',
        'Host inventory carries a stale connection generation.'
      );
    }
    if (
      inventory.session.connectionGeneration === lastSync.generation &&
      inventory.session.physicalEpoch !== lastSync.epoch
    ) {
      return refusedOutput(
        state,
        'sync_rejected',
        'nanohost_object_sync_rejected',
        'Host inventory changed physicalEpoch without advancing connectionGeneration.'
      );
    }
    if (
      inventory.session.physicalEpoch === lastSync.epoch &&
      inventory.session.connectionGeneration === lastSync.generation
    ) {
      if (inventory.seq < lastSync.seq) {
        return refusedOutput(
          state,
          'sync_rejected',
          'nanohost_object_sync_rejected',
          'Host inventory sequence regressed within the current session.'
        );
      }
      if (inventory.seq === lastSync.seq && !isExactRepeat) {
        return refusedOutput(
          state,
          'sync_rejected',
          'nanohost_object_sync_rejected',
          lastSync.digest !== inventoryDigest
            ? 'Host inventory repeated a sequence number with different content.'
            : 'Host inventory repeated an already committed sequence without Half A receipt replay.'
        );
      }
    }
  }

  // 3. Epoch-scoped appliedRevision upper bound (B-R3).
  const currentRevision = state.targetRevision.revision;
  if (inventory.appliedRevision > currentRevision) {
    return refusedOutput(
      state,
      'protocol_fault',
      'nanohost_object_protocol_fault',
      'Host inventory claims an applied desired revision newer than Core.'
    );
  }
  const effectiveSentUpperBound =
    lastSync !== null && lastSync.epoch === inventory.session.physicalEpoch
      ? lastSync.sentRevision
      : 0;
  if (inventory.appliedRevision > effectiveSentUpperBound) {
    return refusedOutput(
      state,
      'protocol_fault',
      'nanohost_object_protocol_fault',
      `Host inventory claims appliedRevision ${inventory.appliedRevision} above Core's Epoch-scoped sent bound ${effectiveSentUpperBound}.`
    );
  }

  // 4. Inventory uniqueness, kind match, and active-object omission checks.
  const reportedById = new Map<string, HostObjectStatus>();
  for (const status of inventory.objects) {
    if (reportedById.has(status.id)) {
      return refusedOutput(
        state,
        'protocol_fault',
        'nanohost_object_protocol_fault',
        `Host inventory reported duplicate status entries for object ${status.id}.`
      );
    }
    reportedById.set(status.id, status);
  }
  const activeById = new Map(state.activeObjects.map((row) => [row.objectId, row]));
  const historicalSet = new Set(state.historicalObjectIds);
  const closableOmittedIds = new Set<string>();
  for (const row of isExactRepeat ? [] : state.activeObjects) {
    const reported = reportedById.get(row.objectId);
    if (reported !== undefined) {
      continue;
    }
    const forgetWasSent =
      row.want === 'forget' &&
      row.meta.forgetSentRevision !== null &&
      row.meta.forgetSentRevision >= row.desiredRevision &&
      row.meta.forgetSentRevision <= inventory.appliedRevision;
    if (forgetWasSent) {
      closableOmittedIds.add(row.objectId);
      continue;
    }
    // The process that replaced the origin of a Sandbox has nothing to report about it.
    if (row.kind === 'sandbox' && row.originEpochId !== inventory.session.physicalEpoch) continue;
    // This process of the Host keeps a Sandbox that it reported, whatever it applied since. Once the
    // end is proved, it may drop the Sandbox as soon as an answer leaves it out.
    const isOwed =
      row.kind === 'sandbox'
        ? (row.lastObservedEpoch === inventory.session.physicalEpoch &&
            !retainedReleaseEvidence(row)) ||
          wasNamedAt(
            row,
            inventory.appliedRevision,
            effectiveSentUpperBound,
            event.sandboxStops?.get(row.objectId)?.lifecycleState
          )
        : Math.min(...sentRevisions(row.meta)) <= inventory.appliedRevision;
    if (isOwed) {
      return refusedOutput(
        state,
        'protocol_fault',
        'nanohost_object_protocol_fault',
        `Host inventory claimed appliedRevision ${inventory.appliedRevision} but omitted desired object ${row.objectId}.`
      );
    }
  }

  // 5. Process all reported objects in one pure pass.
  const workingById = new Map<string, DesiredObjectRecordState>(activeById);
  const mutatedIds = new Set<string>();
  const untrackedObjects: HostObjectStatus[] = [];
  const observedUpdates: Array<{
    readonly record: StoredNanoHostDesiredObject;
    readonly status: HostObjectStatus;
    readonly wasSettled: boolean;
  }> = [];
  const coreSettledObjectIds: string[] = [];
  const outboxOps: DesiredOutboxWriteOp[] = [];
  const startedPendingHandoffs: Array<{
    readonly objectId: string;
    readonly handoffKind: DesiredHandoffKind;
    readonly originalKey: string;
    readonly resultDigest: string;
    readonly acquisitionDecisionDigest: string | null;
  }> = [];
  const perObjectRefusals: Array<{
    readonly objectId: string;
    readonly seq: number;
    readonly disposition: 'non-proof' | 'contradictory-final';
    readonly reason: string;
  }> = [];
  const stepTransitions: DesiredStepTransition[] = [];
  const allocationTransitions: DesiredAllocationTransition[] = [];
  const journalStepOps: DesiredJournalStepOp[] = [];
  const journalAllocationOps: DesiredJournalAllocationOp[] = [];
  const blobPruneDigests: string[] = [];

  const existingPendingOutboxById = new Map<string, ParsedStoredOutboxRow>();
  for (const ob of state.pendingOutbox) {
    existingPendingOutboxById.set(ob.handoffId, ob);
  }

  let nextRevision = currentRevision;
  const bumpRevisionOnce = (): number => {
    if (nextRevision === currentRevision) {
      nextRevision = currentRevision + 1;
    }
    return nextRevision;
  };

  // Every full Sync carried each exposed Run. Its last delivery Epoch can differ from
  // the admission Epoch. A successor cannot safely repeat a non-idempotent build.
  if (lastSync !== null && lastSync.epoch !== ready.physicalEpoch) {
    for (const row of state.activeObjects) {
      if (
        row.kind === 'image' &&
        row.spec.operation === 'build' &&
        row.want === 'run' &&
        row.contactLevel > 0
      ) {
        workingById.set(row.objectId, {
          ...row,
          want: 'absent',
          desiredRevision: bumpRevisionOnce(),
          updatedAt: observedAt,
        });
        mutatedIds.add(row.objectId);
      }
    }
  }

  for (const status of inventory.objects) {
    const existing = workingById.get(status.id);
    if (existing === undefined) {
      if (!historicalSet.has(status.id)) {
        untrackedObjects.push(status);
      }
      continue;
    }
    // Core already took this report in. Only the answer is due.
    if (isExactRepeat) continue;
    const issue = checkDesiredObjectStatus(existing, status, inventory.session.physicalEpoch);
    if (issue?.kind === 'conflict') {
      return refusedOutput(state, 'protocol_fault', 'nanohost_object_protocol_fault', issue.reason);
    }
    // Late reports cannot change a Forget row.
    if (existing.want === 'forget') continue;
    const fact: DesiredSyncReportFact | null = Object.hasOwn(
      event.reportFactsByObjectId,
      existing.objectId
    )
      ? event.reportFactsByObjectId[existing.objectId]!
      : null;

    const observedAttempt = attemptOfStatus(status);
    const recordNonProof = (reason: string): void => {
      const nextMeta = appendRefusalEntry(existing.meta, {
        seq: inventory.seq,
        epoch: inventory.session.physicalEpoch,
        reason,
      });
      if (nextMeta !== existing.meta) {
        workingById.set(existing.objectId, { ...existing, meta: nextMeta, updatedAt: observedAt });
        mutatedIds.add(existing.objectId);
      }
      perObjectRefusals.push({
        objectId: existing.objectId,
        seq: inventory.seq,
        disposition: 'non-proof',
        reason,
      });
    };

    if (issue !== null) {
      recordNonProof(issue.reason);
      continue;
    }
    // Reject attempt regression on the same Epoch as non-proof.
    if (
      existing.lastObservedEpoch === inventory.session.physicalEpoch &&
      existing.lastObservedAttempt !== null &&
      observedAttempt !== null &&
      observedAttempt < existing.lastObservedAttempt
    ) {
      recordNonProof(
        `Host reported regressed attempt ${observedAttempt} < ${existing.lastObservedAttempt} for ${existing.objectId}.`
      );
      continue;
    }

    // Reject reports for objects that were never emitted in any Sync (contactLevel === 0).
    if (existing.contactLevel === 0) {
      recordNonProof(
        `Host reported status ${status.phase} for unemitted desired object ${existing.objectId}.`
      );
      continue;
    }

    const wasSettled = existing.settledAt !== null;
    const observedCoords = {
      lastObservedEpoch: inventory.session.physicalEpoch,
      lastObservedSeq: inventory.seq,
      lastObservedAttempt:
        observedAttempt !== null ? observedAttempt : existing.lastObservedAttempt,
    };
    const observerRecord = observer !== null ? { ...observer } : null;
    const createRequestId =
      existing.kind === 'sandbox' && typeof existing.spec.createRequestId === 'string'
        ? existing.spec.createRequestId
        : null;

    const commitRecord = (
      nextRecord: DesiredObjectRecordState,
      closedSteps: readonly DesiredStepTransition[],
      allocationNext: DesiredAllocationTransition['nextState'] | null,
      reportedStatus: HostObjectStatus
    ): void => {
      workingById.set(existing.objectId, nextRecord);
      mutatedIds.add(existing.objectId);
      for (const st of closedSteps) {
        stepTransitions.push(st);
        journalStepOps.push({
          objectId: nextRecord.objectId,
          targetId: nextRecord.targetId,
          kind: nextRecord.kind,
          spec: nextRecord.spec,
          meta: nextRecord.meta,
          observedAt,
          transition: st,
        });
      }
      let allocationClosed = false;
      if (
        allocationNext !== null &&
        existing.allocationState === 'open' &&
        createRequestId !== null
      ) {
        const at: DesiredAllocationTransition = {
          createRequestId,
          nextState: allocationNext,
          observedAt,
        };
        allocationTransitions.push(at);
        journalAllocationOps.push({
          targetId: nextRecord.targetId,
          incarnationId: nextRecord.objectId,
          transition: at,
        });
        allocationClosed = true;
      }
      if (closedSteps.length > 0 || allocationClosed) {
        coreSettledObjectIds.push(existing.objectId);
      }
      observedUpdates.push({
        record: toStoredRecord(nextRecord),
        status: nextRecord.lastStatus !== null ? nextRecord.lastStatus : reportedStatus,
        wasSettled,
      });
    };

    const nextAllocationState = (
      allocationNext: DesiredAllocationTransition['nextState']
    ): DesiredAllocationState =>
      existing.allocationState === 'open' ? allocationNext : existing.allocationState;

    /** Starts the failure handoff of a prepared image once (B-2): a failed build hands off its failure. */
    const startImageHandoff = (resultDigest: string): DesiredHandoffState | 'refused' => {
      if (existing.kind !== 'image' || existing.meta.metaKind !== 'image-prepared') {
        return existing.handoff;
      }
      const handoffId = `${state.targetId}:${existing.objectId}:image-prepared`;
      if (existingPendingOutboxById.has(handoffId) || existing.handoff.state !== 'none') {
        return existing.handoff;
      }
      const digest = fact !== null ? fact.acquisitionDecisionDigest : null;
      if ((existing.meta.originalExecutionRef !== null) !== (digest !== null)) {
        return 'refused';
      }
      const projection: Record<string, unknown> = {
        operation: existing.meta.operation,
        authoredArtifactId: existing.meta.authoredArtifactId,
        authoredArtifactVersion: existing.meta.authoredArtifactVersion,
        authoredContentDigest: existing.meta.authoredContentDigest,
        inputDigest: existing.meta.inputDigest,
        requestId: existing.objectId,
        resultDigest,
        originalExecutionRef: existing.meta.originalExecutionRef,
        acquisitionDecisionDigest: digest,
      };
      outboxOps.push({
        kind: 'insert',
        handoffId,
        targetId: state.targetId,
        objectId: existing.objectId,
        handoffKind: 'image-prepared',
        originalKey: existing.objectId,
        resultDigest,
        projection,
        createdAt: observedAt,
      });
      startedPendingHandoffs.push({
        objectId: existing.objectId,
        handoffKind: 'image-prepared',
        originalKey: existing.objectId,
        resultDigest,
        acquisitionDecisionDigest: digest,
      });
      return {
        state: 'pending',
        handoffKind: 'image-prepared',
        originalKey: existing.objectId,
        resultDigest,
      };
    };

    const halfPresentRefusal = (): DesiredObjectDecideOutput =>
      refusedOutput(
        state,
        'protocol_fault',
        'nanohost_object_protocol_fault',
        `Prepared image ${existing.objectId} handoff binding pair (originalExecutionRef, acquisitionDecisionDigest) is half-present.`
      );

    /** Class 3 contradictory final: lock this object failed, keep its receipt duty, siblings commit. */
    const recordContradictoryFinal = (reason: string, failedCheck: string): 'ok' | 'refused' => {
      const adjudicated = buildContradictoryFailedStatus(status, reason);
      const failOutcome: Exclude<DesiredStepOutcome, { readonly state: 'open' }> = {
        state: 'failed',
        owner: 'core',
        reason,
        failedCheck,
        settledAt: observedAt,
      };
      const nextHandoff = startImageHandoff('failure:effect_failed');
      if (nextHandoff === 'refused') return 'refused';
      const { nextObligations, stepTransitions: closedSteps } = dischargeObligations(
        existing.obligations,
        'contradictory',
        failOutcome,
        observerRecord,
        null
      );
      // Withdraw Run as for a failed result. Repeated malformed finals would otherwise
      // drive the same Sandbox allocation again on every Sync.
      const nextWant: DesiredObjectWant = existing.want === 'run' ? 'absent' : existing.want;
      const desiredRev = nextWant !== existing.want ? bumpRevisionOnce() : existing.desiredRevision;
      const nextRecord: DesiredObjectRecordState = {
        ...existing,
        want: nextWant,
        desiredRevision: desiredRev,
        contactLevel: 2,
        meta: appendRefusalEntry(existing.meta, {
          seq: inventory.seq,
          epoch: inventory.session.physicalEpoch,
          reason,
        }),
        stepOutcome: failOutcome,
        handoff: nextHandoff,
        allocationState: nextAllocationState('closed-failed'),
        obligations: nextObligations,
        lastStatus: adjudicated,
        ...observedCoords,
        settledAt:
          existing.settledAt !== null
            ? existing.settledAt
            : nextHandoff.state === 'pending'
              ? null
              : observedAt,
        updatedAt: observedAt,
      };
      commitRecord(nextRecord, closedSteps, 'closed-failed', adjudicated);
      perObjectRefusals.push({
        objectId: existing.objectId,
        seq: inventory.seq,
        disposition: 'contradictory-final',
        reason,
      });
      return 'ok';
    };

    if (status.phase === 'absent') {
      const verdict = judgeAbsenceProof(existing, status.proof, {
        sessionEpoch: inventory.session.physicalEpoch,
        appliedRevision: inventory.appliedRevision,
        fact,
        observedAt,
      });
      if (!verdict.valid) {
        recordNonProof(verdict.reason);
        continue;
      }
      const locked = existing.stepOutcome.state !== 'open';
      const nextOutcome = locked ? existing.stepOutcome : verdict.outcome;
      const { nextObligations, stepTransitions: closedSteps } = dischargeObligations(
        existing.obligations,
        verdict.cause,
        locked ? (existing.stepOutcome as typeof verdict.outcome) : verdict.outcome,
        observerRecord,
        null
      );
      let nextMeta = existing.meta;
      let nextHandoff = existing.handoff;
      if (status.proof.kind === 'never_started' && existing.meta.metaKind === 'sandbox')
        nextMeta = { ...existing.meta, neverStarted: true };
      if (status.proof.kind === 'exact_stop' && existing.meta.metaKind === 'sandbox') {
        const proof = status.proof;
        nextMeta = {
          ...existing.meta,
          retainedExactStopProof: {
            kind: 'exact_stop',
            incarnationId: proof.incarnationId,
            sandboxId: proof.sandboxId,
            originPhysicalEpoch: proof.originPhysicalEpoch,
            observingPhysicalEpoch: proof.observingPhysicalEpoch,
            writerObservation: proof.writerObservation,
            resourceSummary:
              'resourceSummary' in proof && isPlainObject(proof.resourceSummary)
                ? proof.resourceSummary
                : null,
          },
        };
        const openIdle = nextObligations.find((o) => o.kind === 'idle-delete' && o.open);
        const deleteRequestId =
          typeof existing.spec.deleteRequestId === 'string' ? existing.spec.deleteRequestId : null;
        const handoffId = `${state.targetId}:${existing.objectId}:sandbox-runtime`;
        if (
          openIdle !== undefined &&
          deleteRequestId !== null &&
          fact !== null &&
          fact.sandboxStopHandoffDigest !== null &&
          fact.sandboxStopHandoffProjection !== null &&
          !existingPendingOutboxById.has(handoffId) &&
          existing.handoff.state === 'none'
        ) {
          outboxOps.push({
            kind: 'insert',
            handoffId,
            targetId: state.targetId,
            objectId: existing.objectId,
            handoffKind: 'sandbox-runtime',
            originalKey: deleteRequestId,
            resultDigest: fact.sandboxStopHandoffDigest,
            projection: fact.sandboxStopHandoffProjection,
            createdAt: observedAt,
          });
          startedPendingHandoffs.push({
            objectId: existing.objectId,
            handoffKind: 'sandbox-runtime',
            originalKey: deleteRequestId,
            resultDigest: fact.sandboxStopHandoffDigest,
            acquisitionDecisionDigest: null,
          });
          nextHandoff = {
            state: 'pending',
            handoffKind: 'sandbox-runtime',
            originalKey: deleteRequestId,
            resultDigest: fact.sandboxStopHandoffDigest,
          };
        }
      }
      const hasPending = nextHandoff.state === 'pending';
      // Bridge close can prove absence before Delete proves the original writer detached.
      // Keep the outcome locked while completing that same exact Stop for Native release.
      const completesWriterObservation =
        existing.lastStatus?.phase === 'absent' &&
        existing.lastStatus.proof.kind === 'exact_stop' &&
        Object.keys(existing.lastStatus.proof.writerObservation).length === 0 &&
        status.proof.kind === 'exact_stop' &&
        status.proof.writerObservation.state === 'detached';
      // A pending prepared image keeps its outcome in the outbox.
      const keepsLockedStatus =
        locked &&
        !completesWriterObservation &&
        !(existing.meta.metaKind === 'image-prepared' && hasPending);
      const candidate: DesiredObjectRecordState = {
        ...existing,
        contactLevel: 2,
        meta: nextMeta,
        stepOutcome: nextOutcome,
        handoff: nextHandoff,
        allocationState: nextAllocationState(verdict.allocation),
        obligations: nextObligations,
        lastStatus: keepsLockedStatus ? existing.lastStatus : status,
        ...observedCoords,
        settledAt:
          existing.settledAt !== null ? existing.settledAt : hasPending ? null : observedAt,
        updatedAt: observedAt,
      };
      const nextWant: DesiredObjectWant = canDischargeToForget(candidate, hasPending, true)
        ? 'forget'
        : existing.want;
      const nextRecord: DesiredObjectRecordState = {
        ...candidate,
        want: nextWant,
        desiredRevision: nextWant !== existing.want ? bumpRevisionOnce() : existing.desiredRevision,
      };
      commitRecord(nextRecord, closedSteps, verdict.allocation, status);
      continue;
    }

    // Terminal outcome already locked: never overwrite `lastStatus` or `stepOutcome` with non-absent reports.
    if (existing.stepOutcome.state !== 'open') {
      continue;
    }

    if (status.phase === 'succeeded') {
      const inapplicable = successInapplicable(existing, status);
      if (inapplicable !== null) {
        recordNonProof(inapplicable);
        continue;
      }
      const contradiction = successContradiction(existing, status, fact);
      if (contradiction !== null) {
        if (
          recordContradictoryFinal(contradiction.reason, contradiction.failedCheck) === 'refused'
        ) {
          return halfPresentRefusal();
        }
        continue;
      }
      // The presence digest identifies the query even when its answer is absent.
      const imageDigest =
        existing.kind === 'image' &&
        existing.spec.operation !== 'presence' &&
        typeof status.result.digest === 'string'
          ? status.result.digest
          : null;
      const successOutcome: Exclude<DesiredStepOutcome, { readonly state: 'open' }> = {
        state: 'succeeded',
        imageDigest,
        settledAt: observedAt,
      };
      const nextHandoff = imageDigest !== null ? startImageHandoff(imageDigest) : existing.handoff;
      if (nextHandoff === 'refused') return halfPresentRefusal();
      const { nextObligations, stepTransitions: closedSteps } = dischargeObligations(
        existing.obligations,
        'succeeded',
        successOutcome,
        observerRecord,
        existing.kind === 'storage' && fact !== null ? fact.sanitizedStorageResult : null
      );
      const hasPending = nextHandoff.state === 'pending';
      const candidate: DesiredObjectRecordState = {
        ...existing,
        contactLevel: 2,
        stepOutcome: successOutcome,
        handoff: nextHandoff,
        obligations: nextObligations,
        lastStatus: status,
        ...observedCoords,
        settledAt: hasPending ? null : observedAt,
        updatedAt: observedAt,
      };
      const nextWant: DesiredObjectWant = canDischargeToForget(candidate, hasPending, false)
        ? 'forget'
        : existing.want;
      commitRecord(
        {
          ...candidate,
          want: nextWant,
          desiredRevision:
            nextWant !== existing.want ? bumpRevisionOnce() : existing.desiredRevision,
        },
        closedSteps,
        null,
        status
      );
      continue;
    }

    if (status.phase === 'failed') {
      // A failed inspection that cannot be the owed retirement receipt is a contradiction:
      // the object locks failed and keeps the receipt it still owes.
      if (
        existing.kind === 'storage' &&
        fact !== null &&
        fact.storageInspectRefusedReason !== null
      ) {
        if (
          recordContradictoryFinal(fact.storageInspectRefusedReason, 'storage.inspect') ===
          'refused'
        ) {
          return halfPresentRefusal();
        }
        continue;
      }
      if (
        existing.kind === 'sandbox' &&
        isPlainObject(status.detail) &&
        status.detail.failureCode === 'effect_failed' &&
        typeof status.detail.outcomeDigest === 'string' &&
        status.detail.storageEvidence !== undefined &&
        !isValidCreateStorageEvidence(status.detail.storageEvidence)
      ) {
        if (
          recordContradictoryFinal(
            `NanoHost Create failure storage evidence for ${existing.objectId} is invalid.`,
            'sandbox.detail.storageEvidence'
          ) === 'refused'
        ) {
          return halfPresentRefusal();
        }
        continue;
      }
      const failOutcome: Exclude<DesiredStepOutcome, { readonly state: 'open' }> = {
        state: 'failed',
        owner: 'host',
        reason: status.cause,
        failedCheck: null,
        settledAt: observedAt,
      };
      const nextHandoff = startImageHandoff('failure:effect_failed');
      if (nextHandoff === 'refused') return halfPresentRefusal();
      const { nextObligations, stepTransitions: closedSteps } = dischargeObligations(
        existing.obligations,
        'failed',
        failOutcome,
        observerRecord,
        null
      );
      // B-2: Failed NEVER discharges to Forget without independent release proof; advance `run -> absent`.
      const nextWant: DesiredObjectWant = existing.want === 'run' ? 'absent' : existing.want;
      const nextRecord: DesiredObjectRecordState = {
        ...existing,
        want: nextWant,
        desiredRevision: nextWant !== existing.want ? bumpRevisionOnce() : existing.desiredRevision,
        contactLevel: 2,
        stepOutcome: failOutcome,
        handoff: nextHandoff,
        allocationState: nextAllocationState('closed-failed'),
        obligations: nextObligations,
        lastStatus: status,
        ...observedCoords,
        settledAt: nextHandoff.state === 'pending' ? null : observedAt,
        updatedAt: observedAt,
      };
      commitRecord(nextRecord, closedSteps, 'closed-failed', status);
      continue;
    }

    if (status.phase === 'unknown') {
      const hasOpenAcquire = existing.obligations.some((o) => o.kind === 'image-acquire' && o.open);
      if ((existing.kind === 'image' && hasOpenAcquire) || existing.kind === 'sandbox') {
        if (existing.contactLevel === 2 && stableEqual(existing.lastStatus, status)) {
          continue;
        }
        commitRecord(
          {
            ...existing,
            contactLevel: 2,
            lastStatus: status,
            ...observedCoords,
            updatedAt: observedAt,
          },
          [],
          null,
          status
        );
        continue;
      }
      const unknownOutcome: Exclude<DesiredStepOutcome, { readonly state: 'open' }> = {
        state: 'unknown',
        reason: status.what.length > 0 ? status.what : 'unknown',
        settledAt: observedAt,
      };
      const { nextObligations, stepTransitions: closedSteps } = dischargeObligations(
        existing.obligations,
        'unknown',
        unknownOutcome,
        observerRecord,
        null
      );
      // B-2: `unknown` NEVER discharges to `forget`; hold at `want: 'absent'`.
      const nextWant: DesiredObjectWant = existing.want === 'run' ? 'absent' : existing.want;
      commitRecord(
        {
          ...existing,
          want: nextWant,
          desiredRevision:
            nextWant !== existing.want ? bumpRevisionOnce() : existing.desiredRevision,
          contactLevel: 2,
          stepOutcome: unknownOutcome,
          obligations: nextObligations,
          lastStatus: status,
          ...observedCoords,
          settledAt: observedAt,
          updatedAt: observedAt,
        },
        closedSteps,
        null,
        status
      );
      continue;
    }

    if (status.phase === 'running') {
      const opensReady = existing.allocationState === 'open' && createRequestId !== null;
      if (existing.contactLevel === 2 && stableEqual(existing.lastStatus, status) && !opensReady) {
        continue;
      }
      commitRecord(
        {
          ...existing,
          contactLevel: 2,
          allocationState: nextAllocationState('settled-ready'),
          lastStatus: status,
          ...observedCoords,
          updatedAt: observedAt,
        },
        [],
        'settled-ready',
        status
      );
      continue;
    }

    // Progress phases (`queued`, `attempting`, `releasing`): raise contactLevel to 2 and record status.
    if (existing.contactLevel === 2 && stableEqual(existing.lastStatus, status)) {
      continue;
    }
    commitRecord(
      {
        ...existing,
        contactLevel: 2,
        lastStatus: status,
        ...observedCoords,
        updatedAt: observedAt,
      },
      [],
      null,
      status
    );
  }

  // T26: the successor releases its receipt-lookup claims on omission, never
  // on a Delete for the old Epoch. Keep the original evidence and all open duties.
  for (const id of event.priorEpochStops ?? []) {
    const row = workingById.get(id);
    if (
      !row ||
      row.kind !== 'sandbox' ||
      !row.originEpochId ||
      row.originEpochId === ready.physicalEpoch
    )
      continue;
    const reported = reportedById.get(id);
    if (
      reported &&
      reported.phase !== 'queued' &&
      reported.phase !== 'failed' &&
      !(reported.phase === 'unknown' && reported.inspection !== 'release_cleanup_failed')
    )
      continue;
    const withdrawn = { ...row, want: 'absent' as const };
    if (!canDischargeToForget(withdrawn, row.handoff.state === 'pending', true)) continue;
    workingById.set(id, {
      ...row,
      want: 'forget',
      desiredRevision: bumpRevisionOnce(),
      settledAt: row.settledAt ?? observedAt,
    });
    closableOmittedIds.add(id);
  }

  // 6. Retain closed rows and bump the revision once for the membership change.
  const closedBuildDigests = new Set<string>();
  for (const objectId of closableOmittedIds) {
    const row = workingById.get(objectId);
    if (row === undefined || row.forgottenAt !== null) continue;
    bumpRevisionOnce();
    const closedRecord: DesiredObjectRecordState = {
      ...row,
      forgottenAt: observedAt,
      updatedAt: observedAt,
    };
    workingById.set(objectId, closedRecord);
    mutatedIds.add(objectId);
    if (
      row.kind === 'image' &&
      row.spec.operation === 'build' &&
      typeof row.spec.dockerfileDigest === 'string'
    ) {
      closedBuildDigests.add(row.spec.dockerfileDigest);
    }
  }
  if (closedBuildDigests.size > 0) {
    // K5 (A-1): a blob stays while any active row of any target references it.
    const stillReferencedDigests = new Set<string>(state.blobDigestsReferencedElsewhere);
    for (const row of workingById.values()) {
      if (
        row.forgottenAt === null &&
        row.kind === 'image' &&
        row.spec.operation === 'build' &&
        typeof row.spec.dockerfileDigest === 'string'
      ) {
        stillReferencedDigests.add(row.spec.dockerfileDigest);
      }
    }
    for (const digest of closedBuildDigests) {
      if (!stillReferencedDigests.has(digest)) {
        blobPruneDigests.push(digest);
      }
    }
  }

  // B-R4: Same physical Epoch with a new connectionGeneration changes the canonical desired-set bytes
  // (session.connectionGeneration is part of canonical_bytes in host_kernel.rs:538-544).
  // Bump revision whenever the reply would reuse an older sent revision so the Host never flags desired_revision_conflict.
  if (
    lastSync !== null &&
    lastSync.epoch === inventory.session.physicalEpoch &&
    lastSync.generation !== inventory.session.connectionGeneration &&
    nextRevision <= lastSync.sentRevision
  ) {
    nextRevision = Math.max(nextRevision, lastSync.sentRevision) + 1;
  }

  // One answer carries an order to end a Sandbox, in Stopping as in Lost. The first one needs the
  // unused right, each later one a recorded repeat (`delete_repeat`). Every other answer leaves the
  // Sandbox out, which ends nothing at the Host. A Lost Sandbox needs S11 before its first order.
  const elapsedStopIds: string[] = [];
  const isLeftOut = (row: DesiredObjectRecordState): boolean => {
    if (row.kind !== 'sandbox' || row.want === 'forget') return false;
    if (row.originEpochId !== null && row.originEpochId !== ready.physicalEpoch) return true;
    if (row.want === 'absent' && event.repeatedStopIds?.has(row.objectId)) return false;
    const record = event.sandboxStops?.get(row.objectId);
    if (record?.lifecycleState === 'lost') return true;
    return (
      row.want === 'absent' &&
      stopCarriage(row.meta.absentSentRevision !== null, record) !== 'unused'
    );
  };
  // The deadline of a stop holds from its first order on, against the clock of the write that marks
  // that order, and later against the write of each next answer. Over without a proved end: S10.
  const isOverdue = (row: DesiredObjectRecordState, record: SandboxStopRecord | undefined) =>
    row.want === 'absent' &&
    record?.lifecycleState === 'closing' &&
    (row.contactLevel === 0 || !retainedReleaseEvidence(row)) &&
    record.stopDeadlineAt !== null &&
    Date.parse(record.stopDeadlineAt) <= Date.parse(writtenAt);
  const stopsToRecord: { readonly objectId: string; readonly order: 'first' | 'again' }[] = [];
  for (const row of [...workingById.values()]) {
    if (row.kind !== 'sandbox' || row.forgottenAt !== null) continue;
    const isNamed = namedSinceRevision(row) !== null;
    if (!isLeftOut(row)) {
      // The Host refuses a revision that it already has with other content.
      const comesBack =
        !isNamed &&
        sentRevisions(row.meta).length > 0 &&
        lastSync !== null &&
        row.desiredRevision <= lastSync.sentRevision;
      if (comesBack) bumpRevisionOnce();
      if (isOverdue(row, event.sandboxStops?.get(row.objectId))) elapsedStopIds.push(row.objectId);
      continue;
    }
    if (isNamed) {
      workingById.set(row.objectId, {
        ...row,
        desiredRevision: bumpRevisionOnce(),
        updatedAt: writtenAt,
      });
      mutatedIds.add(row.objectId);
    }
    const record = event.sandboxStops?.get(row.objectId);
    const carriage = stopCarriage(row.meta.absentSentRevision !== null, record);
    const isExpired =
      carriage === 'carried' && row.originEpochId === ready.physicalEpoch && isOverdue(row, record);
    if (isExpired) elapsedStopIds.push(row.objectId);
    const status = reportedById.get(row.objectId);
    if (
      record === undefined ||
      isExactRepeat ||
      inventory.health.status !== 'healthy' ||
      row.originEpochId !== ready.physicalEpoch ||
      perObjectRefusals.some(({ objectId }) => objectId === row.objectId) ||
      retainedReleaseEvidence(row)
    )
      continue;
    const isLost = isExpired || record.lifecycleState === 'lost';
    // A Lost Sandbox gets an order only while the Host shows that it is there. In Stopping the Host
    // can also have missed the order, or the Sandbox with it.
    const mayNeedOrder = isLost
      ? status !== undefined && showsPresence(status)
      : record.lifecycleState === 'closing' && status?.phase !== 'releasing';
    if (!mayNeedOrder) continue;
    if (carriage === 'unused' && isLost)
      stopsToRecord.push({ objectId: row.objectId, order: 'first' });
    else if (
      carriage === 'carried' &&
      event.hostRepeatsStops === true &&
      nextStopRepeat(record, writtenAt) !== null
    )
      stopsToRecord.push({ objectId: row.objectId, order: 'again' });
  }

  // 7. Build emitted snapshot, stamp first-emission sent revisions and exposure (0 -> 1) in ONE pass.
  const remainingActive = [...workingById.values()]
    .filter((row) => row.forgottenAt === null && !isLeftOut(row))
    .sort((left, right) => compareCodeUnits(left.objectId, right.objectId));
  const emittedWireObjects = remainingActive.map(toDesiredWireObject);
  const boundError = checkSnapshotBounds(emittedWireObjects);
  if (boundError !== null) {
    return refusedOutput(
      state,
      'set_bound_exceeded',
      'nanohost_object_set_bound_exceeded',
      boundError
    );
  }

  const emittedRecords: StoredNanoHostDesiredObject[] = [];
  let storedRevision = nextRevision;
  for (const row of remainingActive) {
    // A Forget sent for an object the Host never saw exposes nothing (contact stays 0).
    const nextContactLevel: DesiredContactLevel =
      row.contactLevel === 0 && row.want !== 'forget' ? 1 : row.contactLevel;
    const nextRunSent =
      row.want === 'run' &&
      (row.meta.runSentRevision === null || row.meta.runSentRevision < row.desiredRevision)
        ? nextRevision
        : row.meta.runSentRevision;
    // Only this one answer carries the order to end a Sandbox. The next one is due to differ, so the
    // desired state is already one revision further. The mark of the first order stays.
    const isStop = row.kind === 'sandbox' && row.want === 'absent';
    if (isStop) storedRevision = nextRevision + 1;
    const nextAbsentSent =
      row.want === 'absent' &&
      (row.meta.absentSentRevision === null ||
        (!isStop && row.meta.absentSentRevision < row.desiredRevision))
        ? nextRevision
        : row.meta.absentSentRevision;
    const nextForgetSent =
      row.want === 'forget' &&
      (row.meta.forgetSentRevision === null || row.meta.forgetSentRevision < row.desiredRevision)
        ? nextRevision
        : row.meta.forgetSentRevision;
    const changedEmission =
      isStop ||
      nextContactLevel !== row.contactLevel ||
      nextRunSent !== row.meta.runSentRevision ||
      nextAbsentSent !== row.meta.absentSentRevision ||
      nextForgetSent !== row.meta.forgetSentRevision;
    if (changedEmission) {
      const updated: DesiredObjectRecordState = {
        ...row,
        contactLevel: nextContactLevel,
        ...(isStop ? { desiredRevision: storedRevision } : {}),
        meta: {
          ...row.meta,
          runSentRevision: nextRunSent,
          absentSentRevision: nextAbsentSent,
          forgetSentRevision: nextForgetSent,
        },
        updatedAt: writtenAt,
      };
      workingById.set(row.objectId, updated);
      mutatedIds.add(row.objectId);
      emittedRecords.push(toStoredRecord(updated));
    } else {
      emittedRecords.push(toStoredRecord(row));
    }
  }

  // Build deduplicated single-update `objectOps` in deterministic order.
  const objectOps: DesiredObjectWriteOp[] = [...mutatedIds]
    .sort(compareCodeUnits)
    .map((id) => ({ kind: 'update', record: workingById.get(id)! }));

  // Surface newly started AND still-pending outbox rows for this target.
  type PendingHandoffReplyItem = NonNullable<
    Extract<
      ControlNanoHostDesiredObjectsResult,
      { readonly kind: 'apply-sync' }
    >['pendingNativeHandoffs']
  >[number];
  const pendingHandoffsOut: PendingHandoffReplyItem[] = [];
  const seenHandoffKeys = new Set<string>();
  for (const h of startedPendingHandoffs) {
    const key = `${h.objectId}\0${h.handoffKind}`;
    if (seenHandoffKeys.has(key)) continue;
    seenHandoffKeys.add(key);
    pendingHandoffsOut.push({
      objectId: h.objectId,
      handoffKind: h.handoffKind,
      originalKey: h.originalKey,
      resultDigest: h.resultDigest,
      ...(h.acquisitionDecisionDigest !== null
        ? { acquisitionDecisionDigest: h.acquisitionDecisionDigest }
        : {}),
    });
  }
  for (const ob of state.pendingOutbox) {
    const key = `${ob.objectId}\0${ob.handoffKind}`;
    if (seenHandoffKeys.has(key)) continue;
    seenHandoffKeys.add(key);
    const digest =
      ob.projection.handoffKind === 'image-prepared'
        ? ob.projection.acquisitionDecisionDigest
        : null;
    pendingHandoffsOut.push({
      objectId: ob.objectId,
      handoffKind: ob.handoffKind,
      originalKey: ob.originalKey,
      resultDigest: ob.resultDigest,
      ...(digest !== null ? { acquisitionDecisionDigest: digest } : {}),
    });
  }

  // Every accepted new Sync ALWAYS persists `host_desired_revisions` (including `last_sent_revision`).
  const nextLastSync = {
    epoch: inventory.session.physicalEpoch,
    generation: inventory.session.connectionGeneration,
    seq: inventory.seq,
    digest: inventoryDigest,
    sentRevision: nextRevision,
  };
  const revisionOp = buildRevisionWriteOp(
    state.targetId,
    state.targetRevision,
    storedRevision,
    nextLastSync,
    writtenAt
  );

  const reply: ControlNanoHostDesiredObjectsResult = {
    kind: 'apply-sync',
    revision: nextRevision,
    objects: emittedWireObjects,
    records: emittedRecords,
    observedUpdates,
    untrackedObjects,
    lastSync: {
      epoch: nextLastSync.epoch,
      generation: nextLastSync.generation,
      seq: nextLastSync.seq,
      digest: nextLastSync.digest,
    },
    coreSettledObjectIds,
    ...(pendingHandoffsOut.length > 0 ? { pendingNativeHandoffs: pendingHandoffsOut } : {}),
    ...(perObjectRefusals.length > 0 ? { perObjectRefusals } : {}),
    ...(isExactRepeat ? { exactCursorReplay: true } : {}),
    ...(stopsToRecord.length > 0 ? { stopsToRecord } : {}),
    ...(elapsedStopIds.length > 0 ? { elapsedStopIds } : {}),
  };

  return {
    disposition: 'mutated',
    nextRevision: storedRevision,
    revisionOp,
    blobOp: { kind: 'none' },
    blobPruneDigests,
    objectOps,
    outboxOps,
    stepTransitions,
    allocationTransitions,
    journalStepOps,
    journalAllocationOps,
    reply,
    refusalError: null,
  };
}

function decideCompleteHandoff(
  state: DesiredObjectDecisionState,
  event: Extract<DesiredObjectDecideEvent, { readonly kind: 'complete-handoff' }>
): DesiredObjectDecideOutput {
  const existing = state.subject;
  if (existing === null) {
    return noChangeOutput(state, null);
  }
  if (existing.handoff.state === 'completed') {
    if (
      existing.handoff.handoffId === event.handoffId &&
      existing.handoff.handoffKind === event.handoffKind &&
      existing.handoff.originalKey === event.originalKey &&
      existing.handoff.resultDigest === event.resultDigest
    ) {
      return noChangeOutput(state, null);
    }
    return refusedOutput(
      state,
      'handoff_mismatch',
      'nanohost_object_protocol_fault',
      `Completed handoff for ${existing.objectId} conflicts with ${event.handoffId}.`
    );
  }
  const pendingOutbox = state.pendingOutbox.find((row) => row.handoffId === event.handoffId);
  if (pendingOutbox === undefined || pendingOutbox.state !== 'pending') {
    if (existing.handoff.state === 'pending') {
      return refusedOutput(
        state,
        'handoff_mismatch',
        'nanohost_object_protocol_fault',
        `Pending handoff for ${existing.objectId} does not match ${event.handoffId}.`
      );
    }
    return noChangeOutput(state, null);
  }
  if (
    pendingOutbox.objectId !== existing.objectId ||
    pendingOutbox.handoffKind !== event.handoffKind ||
    pendingOutbox.originalKey !== event.originalKey ||
    pendingOutbox.resultDigest !== event.resultDigest ||
    (existing.handoff.state === 'pending' &&
      (existing.handoff.handoffKind !== event.handoffKind ||
        existing.handoff.originalKey !== event.originalKey ||
        existing.handoff.resultDigest !== event.resultDigest))
  ) {
    return refusedOutput(
      state,
      'handoff_mismatch',
      'nanohost_object_protocol_fault',
      `Outbox handoff ${event.handoffId} keys disagree with committed outbox row.`
    );
  }
  if (event.receiverDecision === 'pending') {
    return noChangeOutput(state, null);
  }
  if (event.receiverDecision === 'refused') {
    const reason =
      event.refusalReason !== null && event.refusalReason.length > 0
        ? event.refusalReason
        : `Receiver refused handoff ${event.handoffId}.`;
    return refusedOutput(state, 'handoff_mismatch', 'nanohost_object_protocol_fault', reason);
  }

  const remainingOtherPending = state.pendingOutbox.some(
    (row) =>
      row.objectId === existing.objectId &&
      row.handoffId !== event.handoffId &&
      row.state === 'pending'
  );
  const nextObligations = event.idleDeleteClosed
    ? existing.obligations.map((o) =>
        obligationDischargedBy(o, 'idle-delete-receipt') ? { ...o, open: false } : o
      )
    : existing.obligations;
  const completedRecord: DesiredObjectRecordState = {
    ...existing,
    handoff: {
      state: 'completed',
      handoffId: event.handoffId,
      handoffKind: event.handoffKind,
      originalKey: event.originalKey,
      resultDigest: event.resultDigest,
      completedAt: event.observedAt,
    },
    obligations: nextObligations,
    settledAt: existing.settledAt !== null ? existing.settledAt : event.observedAt,
    updatedAt: event.observedAt,
  };
  const forgettable = canDischargeToForget(completedRecord, remainingOtherPending, false);
  const nextWant: DesiredObjectWant = forgettable ? 'forget' : existing.want;
  const nextRevision =
    nextWant !== existing.want ? state.targetRevision.revision + 1 : state.targetRevision.revision;
  const nextRecord: DesiredObjectRecordState = {
    ...completedRecord,
    want: nextWant,
    desiredRevision: nextWant !== existing.want ? nextRevision : existing.desiredRevision,
  };
  return {
    disposition: 'mutated',
    nextRevision,
    revisionOp:
      nextRevision > state.targetRevision.revision
        ? buildRevisionWriteOp(
            state.targetId,
            state.targetRevision,
            nextRevision,
            state.targetRevision.lastSync,
            event.observedAt
          )
        : { kind: 'none' },
    blobOp: { kind: 'none' },
    blobPruneDigests: [],
    objectOps: [{ kind: 'update', record: nextRecord }],
    outboxOps: [{ kind: 'complete', handoffId: event.handoffId, completedAt: event.observedAt }],
    stepTransitions: [],
    allocationTransitions: [],
    journalStepOps: [],
    journalAllocationOps: [],
    reply: {
      kind: 'handoff-reconciled',
      revision: nextRevision,
      record: toStoredRecord(nextRecord),
    },
    refusalError: null,
  };
}

/**
 * Single pure, deterministic, zero-I/O desired-object transaction decider (B-R2).
 * Accepts ONLY closed parsed state + event and returns the complete write plan + reply.
 */
export function decideDesiredObjectTransition(
  state: DesiredObjectDecisionState,
  event: DesiredObjectDecideEvent
): DesiredObjectDecideOutput {
  const inputError = validateDecisionInputs(state, event);
  if (inputError !== null) {
    return {
      disposition: 'refused',
      nextRevision:
        isPlainObject(state) &&
        isPlainObject(state.targetRevision) &&
        typeof state.targetRevision.revision === 'number'
          ? state.targetRevision.revision
          : 0,
      revisionOp: { kind: 'none' },
      blobOp: { kind: 'none' },
      blobPruneDigests: [],
      objectOps: [],
      outboxOps: [],
      stepTransitions: [],
      allocationTransitions: [],
      journalStepOps: [],
      journalAllocationOps: [],
      reply: null,
      refusalError: {
        code: 'invalid_event_input',
        wireCode: 'nanohost_object_protocol_fault',
        httpStatus: 400,
        reason: inputError,
      },
    };
  }
  // Offline cleanup has no pin. A withdrawal begun on a Ready connection keeps that pin.
  if (
    (event.kind === 'admit' && (event.object.want === 'run' || event.pinnedReady !== null)) ||
    (event.kind === 'withdraw' && event.pinnedReady !== null)
  ) {
    const pinErr = verifyAuthoritativeReadyPin(
      state,
      event.pinnedReady,
      'nanohost_object_protocol_fault'
    );
    if (pinErr !== null) return pinErr;
  }
  switch (event.kind) {
    case 'admit':
      return decideAdmit(state, event);
    case 'abort-allocation':
      if (
        state.subject?.kind !== 'sandbox' ||
        state.subject.allocationState !== 'open' ||
        state.subject.spec.attemptId !== event.attemptId ||
        state.subject.spec.createRequestId !== event.createRequestId
      ) {
        return refusedOutput(
          state,
          'protocol_fault',
          'nanohost_object_protocol_fault',
          `Attempt ${event.attemptId} has no matching open Sandbox allocation ${event.createRequestId}.`
        );
      }
      return decideWithdrawRecord(
        state,
        state.subject,
        null,
        null,
        event.observedAt,
        'advance-want',
        event.createRequestId
      );
    case 'withdraw':
      if (state.subject === null) {
        return noChangeOutput(state, {
          kind: 'advance-want',
          revision: state.targetRevision.revision,
          record: null,
        });
      }
      return decideWithdrawRecord(
        state,
        state.subject,
        event.explicitObligation,
        event.sandboxWithdrawPatch,
        event.observedAt,
        'advance-want',
        null
      );
    case 'stage-transfer':
      return decideStageTransfer(state, event);
    case 'apply-sync':
      return decideApplySync(state, event);
    case 'complete-handoff':
      return decideCompleteHandoff(state, event);
  }
}
