import {
  canonicalJsonText,
  compareCodeUnits,
  SandboxStoppedWriterObservationSchema,
} from '@openkit/protocol';
import {
  type HostDesiredObject,
  HostDesiredObjectSchema,
  type HostObjectInventorySchema,
  type HostObjectStatus,
  HostObjectStatusSchema,
  NANOHOST_OBJECT_EXCHANGE_MAX_BYTES,
  NANOHOST_OBJECT_EXCHANGE_MAX_OBJECTS,
} from '@openkit/worker-protocol';
import type { z } from 'zod';
import {
  type ControlNanoHostDesiredObjectsResult,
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
 * Derived from real `last_status_json`, `host_native_handoff_outbox`, and `control_execution_steps` (never mirrored).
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
  readonly awaitsAttachedStorageDelete: boolean;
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
      readonly callerMeta: StoredSettlementMeta;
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
      readonly kind: 'withdraw';
      readonly objectId: string;
      readonly advanceRequestId: string;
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
      readonly observedAt: string;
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
      readonly stepTerminalVerified: boolean;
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

type DesiredWireRefusalCode =
  | 'nanohost_object_set_bound_exceeded'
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
    readonly httpStatus: 400 | 409;
    readonly reason: string;
  } | null;
}

const VALID_SHA256_DIGEST = /^sha256:[0-9a-f]{64}$/;
const VALID_HEX_REQUEST_ID = /^[0-9a-f]{64}$/;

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

function checkSnapshotBounds(objects: readonly HostDesiredObject[]): string | null {
  if (objects.length > NANOHOST_OBJECT_EXCHANGE_MAX_OBJECTS) {
    return `Host desired object count (${objects.length}) exceeds the single-snapshot bound (${NANOHOST_OBJECT_EXCHANGE_MAX_OBJECTS}).`;
  }
  const probeBytes = Buffer.byteLength(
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
  httpStatus: 400 | 409 = 409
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
    refusalError: { code, wireCode, httpStatus, reason },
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
  if (isPlainObject(value)) {
    const kind = typeof value.state === 'string' ? value.state : value.kind;
    return typeof kind === 'string' && validKinds.has(kind);
  }
  return false;
}

function closeOpenObligations(
  obligations: readonly DesiredBoundObligation[],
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
    if (item.open) {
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

/**
 * Single unified B-2 / B-R3 Forget discharge predicate used by BOTH `apply-sync` and `complete-handoff`.
 */
function canDischargeToForget(input: {
  readonly kind: DesiredObjectKind;
  readonly want: DesiredObjectWant;
  readonly lastStatus: HostObjectStatus | null;
  readonly obligations: readonly DesiredBoundObligation[];
  readonly hasPendingHandoff: boolean;
  readonly releaseProofVerified: boolean;
  readonly awaitsAttachedStorageDelete: boolean;
}): boolean {
  if (input.hasPendingHandoff) return false;
  if (input.awaitsAttachedStorageDelete) return false;
  if (input.obligations.some((o) => o.open)) return false;
  if (
    input.want === 'run' &&
    (input.kind === 'image' || input.kind === 'storage' || input.kind === 'transfer') &&
    input.lastStatus !== null &&
    input.lastStatus.phase === 'succeeded'
  ) {
    return true;
  }
  return input.releaseProofVerified;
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
    case 'withdraw': {
      if (
        typeof event.objectId !== 'string' ||
        event.objectId.length === 0 ||
        typeof event.advanceRequestId !== 'string' ||
        event.advanceRequestId.length === 0 ||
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
        typeof event.stepTerminalVerified !== 'boolean' ||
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
  replyKind: 'upsert' | 'advance-want'
): DesiredObjectDecideOutput {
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
  if (existing.want === 'forget') {
    const record = toStoredRecord(existing);
    return noChangeOutput(
      state,
      replyKind === 'upsert'
        ? { kind: 'upsert', revision: state.targetRevision.revision, record }
        : { kind: 'advance-want', revision: state.targetRevision.revision, record }
    );
  }
  const mergedObligations =
    explicitObligation !== null &&
    !existing.obligations.some((item) => item.obligationId === explicitObligation.obligationId)
      ? [...existing.obligations, explicitObligation]
      : existing.obligations;

  // S2: Mark-0 withdrawal (never exposed to Host and no pending handoff) settles immediately to `forget` and cancels open duties.
  if (existing.contactLevel === 0 && existing.handoff.state !== 'pending') {
    const nextRevision = state.targetRevision.revision + 1;
    const cancelOutcome: Exclude<DesiredStepOutcome, { readonly state: 'open' }> =
      existing.stepOutcome.state === 'open'
        ? { state: 'cancelled', reason: 'withdrawn before exposure', settledAt: observedAt }
        : existing.stepOutcome;
    const { nextObligations, stepTransitions } = closeOpenObligations(
      mergedObligations,
      cancelOutcome,
      null,
      null
    );
    const createRequestId =
      existing.kind === 'sandbox' && typeof existing.spec.createRequestId === 'string'
        ? existing.spec.createRequestId
        : null;
    const allocationTransitions: DesiredAllocationTransition[] =
      existing.allocationState === 'open' && createRequestId !== null
        ? [{ createRequestId, nextState: 'closed-cancelled', observedAt }]
        : [];
    const nextRecord: DesiredObjectRecordState = {
      ...existing,
      want: 'forget',
      desiredRevision: nextRevision,
      meta: patchResult.meta,
      stepOutcome: cancelOutcome,
      allocationState:
        existing.allocationState === 'open' ? 'closed-cancelled' : existing.allocationState,
      obligations: nextObligations,
      updatedAt: observedAt,
      settledAt: existing.settledAt !== null ? existing.settledAt : observedAt,
      forgottenAt: null,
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

  // Exposed withdrawal (`contactLevel >= 1` or pending handoff): advance `want -> 'absent'`, keep duties open.
  const nextRevision =
    existing.want === 'run' ? state.targetRevision.revision + 1 : state.targetRevision.revision;
  const nextRecord: DesiredObjectRecordState = {
    ...existing,
    want: 'absent',
    desiredRevision: existing.want === 'run' ? nextRevision : existing.desiredRevision,
    meta: patchResult.meta,
    obligations: mergedObligations,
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
    allocationTransitions: [],
    journalStepOps: [],
    journalAllocationOps: [],
    reply:
      replyKind === 'upsert'
        ? { kind: 'upsert', revision: nextRevision, record: stored }
        : { kind: 'advance-want', revision: nextRevision, record: stored },
    refusalError: null,
  };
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
  if (object.want === 'run') {
    const pinErr = verifyAuthoritativeReadyPin(
      state,
      event.pinnedReady,
      'nanohost_object_protocol_fault'
    );
    if (pinErr !== null) return pinErr;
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
    if (object.want === 'run') {
      if (existing.want !== 'run' || existing.forgottenAt !== null) {
        return refusedOutput(
          state,
          'spec_digest_mismatch',
          'nanohost_object_spec_conflict',
          `Desired object ${object.id} want (${existing.want}) cannot regress to run.`
        );
      }
      // Verify caller metadata does not conflict with immutable stored metadata.
      const existingImmutable = {
        ...existing.meta,
        runSentRevision: null,
        absentSentRevision: null,
        forgetSentRevision: null,
        refusedEvidence: [],
      };
      const callerImmutable = {
        ...event.callerMeta,
        runSentRevision: null,
        absentSentRevision: null,
        forgetSentRevision: null,
        refusedEvidence: [],
      };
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
      // Allow re-admitting sandbox with null caller meta when allocation already populated meta, or exact match.
      const isCompatibleSandboxReplay =
        existing.meta.metaKind === 'sandbox' &&
        event.callerMeta.metaKind === 'sandbox' &&
        (event.callerMeta.originalExecutionRef === null ||
          stableEqual(event.callerMeta.originalExecutionRef, existing.meta.originalExecutionRef));
      if (!isCompatibleSandboxReplay && !stableEqual(existingImmutable, callerImmutable)) {
        return refusedOutput(
          state,
          'spec_digest_mismatch',
          'nanohost_object_spec_conflict',
          `Desired object ${object.id} immutable settlement metadata conflicts with existing row.`
        );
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
    const withdrawPatch: ParsedSandboxWithdrawPatch | null =
      event.callerMeta.metaKind === 'sandbox'
        ? {
            stopMode: event.callerMeta.stopMode,
            idleDeleteReceiptRequired: event.callerMeta.idleDeleteReceiptRequired ? true : null,
            bridgeCloseObligationRegistered: event.callerMeta.bridgeCloseObligationRegistered
              ? true
              : null,
            deleteObligationRegistered: event.callerMeta.deleteObligationRegistered ? true : null,
          }
        : null;
    let explicitIdle: DesiredBoundObligation | null = null;
    for (const o of event.initialObligations) {
      if (o.kind === 'idle-delete') {
        explicitIdle = o;
        break;
      }
    }
    return decideWithdrawRecord(state, existing, explicitIdle, withdrawPatch, observedAt, 'upsert');
  }

  // New row admission.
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
    meta: event.callerMeta,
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
  const nextActiveWire = [...state.activeObjects, newRecord]
    .sort((left, right) => compareCodeUnits(left.objectId, right.objectId))
    .map(toDesiredWireObject);
  const boundError = checkSnapshotBounds(nextActiveWire);
  if (boundError !== null) {
    return refusedOutput(
      state,
      'set_bound_exceeded',
      'nanohost_object_set_bound_exceeded',
      boundError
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

function earliestSentRevision(meta: StoredSettlementMeta): number | null {
  let min: number | null = null;
  for (const rev of [meta.runSentRevision, meta.absentSentRevision, meta.forgetSentRevision]) {
    if (rev !== null && (min === null || rev < min)) {
      min = rev;
    }
  }
  return min;
}

function decideApplySync(
  state: DesiredObjectDecisionState,
  event: Extract<DesiredObjectDecideEvent, { readonly kind: 'apply-sync' }>
): DesiredObjectDecideOutput {
  const { inventory, inventoryDigest, observer, observedAt } = event;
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
      if (inventory.seq === lastSync.seq) {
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
  for (const row of state.activeObjects) {
    const reported = reportedById.get(row.objectId);
    if (reported !== undefined) {
      if (reported.kind !== row.kind) {
        return refusedOutput(
          state,
          'protocol_fault',
          'nanohost_object_protocol_fault',
          `Host inventory kind ${reported.kind} disagrees with Core desired object ${row.objectId} (${row.kind}).`
        );
      }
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
    const firstSent = earliestSentRevision(row.meta);
    if (firstSent !== null && firstSent <= inventory.appliedRevision) {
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

  for (const status of inventory.objects) {
    const existing = workingById.get(status.id);
    if (existing === undefined) {
      if (!historicalSet.has(status.id)) {
        untrackedObjects.push(status);
      }
      continue;
    }
    const fact: DesiredSyncReportFact = Object.hasOwn(
      event.reportFactsByObjectId,
      existing.objectId
    )
      ? event.reportFactsByObjectId[existing.objectId]!
      : {
          epochReplacementFenceVerified: false,
          operatorFenceAttestationVerified: false,
          acquisitionDecisionDigest: null,
          storageInspectRefusedReason: null,
          sanitizedStorageResult: null,
          sandboxStopHandoffDigest: null,
          sandboxStopHandoffProjection: null,
          awaitsAttachedStorageDelete: false,
        };

    // Ignore stale per-object sequence reports on the same Epoch.
    if (
      existing.lastObservedEpoch === inventory.session.physicalEpoch &&
      existing.lastObservedSeq !== null &&
      inventory.seq < existing.lastObservedSeq
    ) {
      continue;
    }

    const observedAttempt = attemptOfStatus(status);
    // Reject attempt regression on the same Epoch as non-proof.
    if (
      existing.lastObservedEpoch === inventory.session.physicalEpoch &&
      existing.lastObservedAttempt !== null &&
      observedAttempt !== null &&
      observedAttempt < existing.lastObservedAttempt
    ) {
      const reason = `Host reported regressed attempt ${observedAttempt} < ${existing.lastObservedAttempt} for ${existing.objectId}.`;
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
      continue;
    }

    // Reject reports for objects that were never emitted in any Sync (contactLevel === 0).
    if (existing.contactLevel === 0) {
      const reason = `Host reported status ${status.phase} for unemitted desired object ${existing.objectId}.`;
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
      continue;
    }

    const wasSettled = existing.settledAt !== null;
    const observedCoords = {
      lastObservedEpoch: inventory.session.physicalEpoch,
      lastObservedSeq: inventory.seq,
      lastObservedAttempt:
        observedAttempt !== null ? observedAttempt : existing.lastObservedAttempt,
    };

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

    const recordContradictoryFinal = (reason: string, failedCheck: string): void => {
      const adjudicated = buildContradictoryFailedStatus(status, reason);
      const failOutcome: Exclude<DesiredStepOutcome, { readonly state: 'open' }> = {
        state: 'failed',
        owner: 'core',
        reason,
        failedCheck,
        settledAt: observedAt,
      };
      const { nextObligations, stepTransitions: closedSteps } = closeOpenObligations(
        existing.obligations,
        failOutcome,
        observer !== null ? { ...observer } : null,
        null
      );
      const nextWant: DesiredObjectWant = existing.want === 'run' ? 'absent' : existing.want;
      const desiredRev = nextWant !== existing.want ? bumpRevisionOnce() : existing.desiredRevision;
      const nextMeta = appendRefusalEntry(existing.meta, {
        seq: inventory.seq,
        epoch: inventory.session.physicalEpoch,
        reason,
      });
      const nextRecord: DesiredObjectRecordState = {
        ...existing,
        want: nextWant,
        desiredRevision: desiredRev,
        contactLevel: 2,
        meta: nextMeta,
        stepOutcome: existing.stepOutcome.state === 'open' ? failOutcome : existing.stepOutcome,
        obligations: nextObligations,
        lastStatus: existing.stepOutcome.state === 'open' ? adjudicated : existing.lastStatus,
        ...observedCoords,
        settledAt: existing.settledAt !== null ? existing.settledAt : observedAt,
        updatedAt: observedAt,
      };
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
      if (closedSteps.length > 0) coreSettledObjectIds.push(existing.objectId);
      perObjectRefusals.push({
        objectId: existing.objectId,
        seq: inventory.seq,
        disposition: 'contradictory-final',
        reason,
      });
      observedUpdates.push({
        record: toStoredRecord(nextRecord),
        status: nextRecord.lastStatus !== null ? nextRecord.lastStatus : adjudicated,
        wasSettled,
      });
    };

    // Handle `absent` proofs (including post-failure / post-success release proof).
    if (status.phase === 'absent') {
      const proof = status.proof;
      if (proof.kind === 'never_started') {
        const hasOpenIdleDelete = existing.obligations.some(
          (o) => o.kind === 'idle-delete' && o.open
        );
        const validNeverStarted =
          existing.want !== 'run' &&
          existing.contactLevel < 2 &&
          !hasOpenIdleDelete &&
          existing.meta.absentSentRevision !== null &&
          existing.meta.absentSentRevision >= existing.desiredRevision &&
          inventory.appliedRevision >= existing.meta.absentSentRevision;
        if (!validNeverStarted) {
          recordNonProof(
            hasOpenIdleDelete
              ? `never_started refused while idle-delete obligation is open for ${existing.objectId}.`
              : existing.contactLevel >= 2
                ? `never_started refused after Host already reported ${existing.objectId}.`
                : `never_started refused because appliedRevision ${inventory.appliedRevision} does not cover absentSentRevision ${String(existing.meta.absentSentRevision)}.`
          );
          continue;
        }
        const cancelOutcome: Exclude<DesiredStepOutcome, { readonly state: 'open' }> =
          existing.stepOutcome.state === 'open'
            ? { state: 'cancelled', reason: 'never_started', settledAt: observedAt }
            : existing.stepOutcome;
        const { nextObligations, stepTransitions: closedSteps } = closeOpenObligations(
          existing.obligations.filter((o) => !o.receiptRequired),
          cancelOutcome,
          observer !== null ? { ...observer } : null,
          null
        );
        // Receipt-required obligations (like idle-delete) are NOT discharged by never_started.
        const remainingReceiptObligations = existing.obligations.filter((o) => o.receiptRequired);
        const allObligations = [...nextObligations, ...remainingReceiptObligations];
        const createRequestId =
          existing.kind === 'sandbox' && typeof existing.spec.createRequestId === 'string'
            ? existing.spec.createRequestId
            : null;
        const allocTransitions: DesiredAllocationTransition[] =
          existing.allocationState === 'open' && createRequestId !== null
            ? [{ createRequestId, nextState: 'closed-cancelled', observedAt }]
            : [];
        const hasPending = existing.handoff.state === 'pending';
        const forgettable = canDischargeToForget({
          kind: existing.kind,
          want: existing.want,
          lastStatus: status,
          obligations: allObligations,
          hasPendingHandoff: hasPending,
          releaseProofVerified: true,
          awaitsAttachedStorageDelete: false,
        });
        const nextWant: DesiredObjectWant = forgettable ? 'forget' : existing.want;
        const desiredRev =
          nextWant !== existing.want ? bumpRevisionOnce() : existing.desiredRevision;
        const nextRecord: DesiredObjectRecordState = {
          ...existing,
          want: nextWant,
          desiredRevision: desiredRev,
          contactLevel: 2,
          stepOutcome: cancelOutcome,
          allocationState:
            existing.allocationState === 'open' ? 'closed-cancelled' : existing.allocationState,
          obligations: allObligations,
          lastStatus: existing.stepOutcome.state === 'open' ? status : existing.lastStatus,
          ...observedCoords,
          settledAt:
            existing.settledAt !== null ? existing.settledAt : hasPending ? null : observedAt,
          updatedAt: observedAt,
        };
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
        for (const at of allocTransitions) {
          allocationTransitions.push(at);
          journalAllocationOps.push({
            targetId: nextRecord.targetId,
            incarnationId: nextRecord.objectId,
            transition: at,
          });
        }
        if (closedSteps.length > 0 || allocTransitions.length > 0) {
          coreSettledObjectIds.push(existing.objectId);
        }
        observedUpdates.push({
          record: toStoredRecord(nextRecord),
          status: nextRecord.lastStatus !== null ? nextRecord.lastStatus : status,
          wasSettled,
        });
        continue;
      }

      if (proof.kind === 'exact_stop') {
        if (existing.kind !== 'sandbox' || existing.meta.metaKind !== 'sandbox') {
          return refusedOutput(
            state,
            'protocol_fault',
            'nanohost_object_protocol_fault',
            `Non-sandbox object ${existing.objectId} cannot report exact_stop proof.`
          );
        }
        const spec = existing.spec;
        if (
          proof.incarnationId !== existing.objectId ||
          proof.incarnationId !== spec.incarnationId ||
          proof.sandboxId !== spec.sandboxId ||
          proof.observingPhysicalEpoch !== inventory.session.physicalEpoch ||
          proof.originPhysicalEpoch !== spec.originPhysicalEpoch ||
          (existing.originEpochId !== null &&
            proof.originPhysicalEpoch !== existing.originEpochId) ||
          proof.originPhysicalEpoch !== inventory.session.physicalEpoch
        ) {
          return refusedOutput(
            state,
            'protocol_fault',
            'nanohost_object_protocol_fault',
            `Host Sandbox exact_stop proof (${proof.incarnationId}) conflicts with original incarnation or authenticated readiness for ${existing.objectId}.`
          );
        }
        const hasWriterObservation = Object.keys(proof.writerObservation).length > 0;
        if (hasWriterObservation) {
          const parsedObs = SandboxStoppedWriterObservationSchema.safeParse(
            proof.writerObservation
          );
          if (!parsedObs.success) {
            return refusedOutput(
              state,
              'protocol_fault',
              'nanohost_object_protocol_fault',
              `Host Sandbox ${existing.objectId} exact_stop proof carries an invalid writerObservation.`
            );
          }
          if (
            isPlainObject(spec.storage) &&
            parsedObs.data.state === 'detached' &&
            (parsedObs.data.storageRef !== spec.storage.storageRef ||
              parsedObs.data.scopeDigest !== spec.storage.scopeDigest ||
              parsedObs.data.attachmentGeneration !== spec.storage.attachmentGeneration)
          ) {
            return refusedOutput(
              state,
              'protocol_fault',
              'nanohost_object_protocol_fault',
              `Host Sandbox ${existing.objectId} exact_stop detached writerObservation disagrees with spec.storage.`
            );
          }
        }
        const deleteRequestId =
          typeof spec.deleteRequestId === 'string' ? spec.deleteRequestId : null;
        if (deleteRequestId === null || !VALID_HEX_REQUEST_ID.test(deleteRequestId)) {
          return refusedOutput(
            state,
            'protocol_fault',
            'nanohost_object_protocol_fault',
            `Host Sandbox ${existing.objectId} exact_stop requires a valid 64-hex deleteRequestId.`
          );
        }
        const retainedProof = {
          kind: 'exact_stop' as const,
          incarnationId: proof.incarnationId,
          sandboxId: proof.sandboxId,
          originPhysicalEpoch: proof.originPhysicalEpoch,
          observingPhysicalEpoch: proof.observingPhysicalEpoch,
          writerObservation: proof.writerObservation,
          resourceSummary:
            'resourceSummary' in proof && isPlainObject(proof.resourceSummary)
              ? proof.resourceSummary
              : null,
        };
        const nextMeta: StoredSettlementMeta = {
          ...existing.meta,
          retainedExactStopProof: retainedProof,
        };
        const hasOpenIdleDelete = existing.obligations.some(
          (o) => o.kind === 'idle-delete' && o.open
        );
        let nextHandoff = existing.handoff;
        if (
          hasOpenIdleDelete &&
          fact.sandboxStopHandoffDigest !== null &&
          fact.sandboxStopHandoffProjection !== null
        ) {
          const handoffId = `${state.targetId}:${existing.objectId}:sandbox-runtime`;
          if (!existingPendingOutboxById.has(handoffId) && existing.handoff.state !== 'completed') {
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
        const createRequestId =
          typeof spec.createRequestId === 'string' ? spec.createRequestId : null;
        const allocTransitions: DesiredAllocationTransition[] =
          existing.allocationState === 'open' && createRequestId !== null
            ? [{ createRequestId, nextState: 'released', observedAt }]
            : [];
        const hasPending = nextHandoff.state === 'pending';
        const forgettable = canDischargeToForget({
          kind: existing.kind,
          want: existing.want,
          lastStatus: existing.stepOutcome.state === 'open' ? status : existing.lastStatus,
          obligations: existing.obligations,
          hasPendingHandoff: hasPending,
          releaseProofVerified: true,
          awaitsAttachedStorageDelete: fact.awaitsAttachedStorageDelete,
        });
        const nextWant: DesiredObjectWant = forgettable
          ? 'forget'
          : existing.want === 'run'
            ? 'absent'
            : existing.want;
        const desiredRev =
          nextWant !== existing.want ? bumpRevisionOnce() : existing.desiredRevision;
        const nextOutcome: DesiredStepOutcome =
          existing.stepOutcome.state === 'open'
            ? { state: 'succeeded', imageDigest: null, settledAt: observedAt }
            : existing.stepOutcome;
        const nextRecord: DesiredObjectRecordState = {
          ...existing,
          want: nextWant,
          desiredRevision: desiredRev,
          contactLevel: 2,
          meta: nextMeta,
          stepOutcome: nextOutcome,
          handoff: nextHandoff,
          allocationState:
            existing.allocationState === 'open' ? 'released' : existing.allocationState,
          lastStatus: existing.stepOutcome.state === 'open' ? status : existing.lastStatus,
          ...observedCoords,
          settledAt:
            existing.settledAt !== null ? existing.settledAt : hasPending ? null : observedAt,
          updatedAt: observedAt,
        };
        workingById.set(existing.objectId, nextRecord);
        mutatedIds.add(existing.objectId);
        for (const at of allocTransitions) {
          allocationTransitions.push(at);
          journalAllocationOps.push({
            targetId: nextRecord.targetId,
            incarnationId: nextRecord.objectId,
            transition: at,
          });
        }
        if (allocTransitions.length > 0) coreSettledObjectIds.push(existing.objectId);
        observedUpdates.push({
          record: toStoredRecord(nextRecord),
          status: nextRecord.lastStatus !== null ? nextRecord.lastStatus : status,
          wasSettled,
        });
        continue;
      }

      if (proof.kind === 'epoch_replacement' || proof.kind === 'operator_fence') {
        const verified =
          proof.kind === 'epoch_replacement'
            ? fact.epochReplacementFenceVerified &&
              existing.originEpochId !== null &&
              proof.originPhysicalEpoch === existing.originEpochId &&
              proof.observingPhysicalEpoch === inventory.session.physicalEpoch &&
              proof.observingPhysicalEpoch !== proof.originPhysicalEpoch
            : fact.operatorFenceAttestationVerified;
        if (!verified) {
          recordNonProof(`Host ${proof.kind} proof for ${existing.objectId} is unverified.`);
          continue;
        }
        const fenceOutcome: Exclude<DesiredStepOutcome, { readonly state: 'open' }> =
          existing.stepOutcome.state === 'open'
            ? { state: 'unknown', reason: proof.kind, settledAt: observedAt }
            : existing.stepOutcome;
        const { nextObligations, stepTransitions: closedSteps } = closeOpenObligations(
          existing.obligations,
          fenceOutcome,
          observer !== null ? { ...observer } : null,
          null
        );
        const createRequestId =
          existing.kind === 'sandbox' && typeof existing.spec.createRequestId === 'string'
            ? existing.spec.createRequestId
            : null;
        const allocTransitions: DesiredAllocationTransition[] =
          existing.allocationState === 'open' && createRequestId !== null
            ? [{ createRequestId, nextState: 'released', observedAt }]
            : [];
        const hasPending = existing.handoff.state === 'pending';
        const forgettable = canDischargeToForget({
          kind: existing.kind,
          want: existing.want,
          lastStatus: status,
          obligations: nextObligations,
          hasPendingHandoff: hasPending,
          releaseProofVerified: true,
          awaitsAttachedStorageDelete: false,
        });
        const nextWant: DesiredObjectWant = forgettable
          ? 'forget'
          : existing.want === 'run'
            ? 'absent'
            : existing.want;
        const desiredRev =
          nextWant !== existing.want ? bumpRevisionOnce() : existing.desiredRevision;
        const nextRecord: DesiredObjectRecordState = {
          ...existing,
          want: nextWant,
          desiredRevision: desiredRev,
          contactLevel: 2,
          stepOutcome: fenceOutcome,
          allocationState:
            existing.allocationState === 'open' ? 'released' : existing.allocationState,
          obligations: nextObligations,
          lastStatus: existing.stepOutcome.state === 'open' ? status : existing.lastStatus,
          ...observedCoords,
          settledAt:
            existing.settledAt !== null ? existing.settledAt : hasPending ? null : observedAt,
          updatedAt: observedAt,
        };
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
        for (const at of allocTransitions) {
          allocationTransitions.push(at);
          journalAllocationOps.push({
            targetId: nextRecord.targetId,
            incarnationId: nextRecord.objectId,
            transition: at,
          });
        }
        if (closedSteps.length > 0 || allocTransitions.length > 0) {
          coreSettledObjectIds.push(existing.objectId);
        }
        observedUpdates.push({
          record: toStoredRecord(nextRecord),
          status: nextRecord.lastStatus !== null ? nextRecord.lastStatus : status,
          wasSettled,
        });
        continue;
      }

      recordNonProof(`Unsupported absent proof kind for ${existing.objectId}.`);
      continue;
    }

    // Terminal outcome already locked: never overwrite `lastStatus` or `stepOutcome` with non-absent reports.
    if (existing.stepOutcome.state !== 'open') {
      continue;
    }

    if (status.phase === 'succeeded') {
      if (existing.stepOutcome.state === 'failed') {
        recordNonProof(
          `Desired object ${existing.objectId} is locked in failed state and cannot transition to succeeded.`
        );
        continue;
      }
      if (existing.meta.runSentRevision === null) {
        recordNonProof(
          `Host reported succeeded for ${existing.objectId} whose Run was never emitted.`
        );
        continue;
      }
      if (existing.kind === 'sandbox') {
        recordNonProof(`Standing Sandbox ${existing.objectId} cannot report phase succeeded.`);
        continue;
      }
      if (existing.kind === 'image') {
        const digest =
          'result' in status &&
          isPlainObject(status.result) &&
          typeof status.result.digest === 'string'
            ? status.result.digest
            : null;
        if (digest === null || !VALID_SHA256_DIGEST.test(digest)) {
          recordContradictoryFinal(
            `Image desired object ${existing.objectId} reported succeeded without a valid sha256 image digest.`,
            'image.digest'
          );
          continue;
        }
        const successOutcome: Exclude<DesiredStepOutcome, { readonly state: 'open' }> = {
          state: 'succeeded',
          imageDigest: digest,
          settledAt: observedAt,
        };
        const { nextObligations, stepTransitions: closedSteps } = closeOpenObligations(
          existing.obligations,
          successOutcome,
          observer !== null ? { ...observer } : null,
          null
        );
        const isPrepared = existing.meta.metaKind === 'image-prepared';
        if (isPrepared && existing.meta.metaKind === 'image-prepared') {
          const handoffId = `${state.targetId}:${existing.objectId}:image-prepared`;
          if (!existingPendingOutboxById.has(handoffId) && existing.handoff.state !== 'completed') {
            const hasRef = existing.meta.originalExecutionRef !== null;
            const hasDigest = fact.acquisitionDecisionDigest !== null;
            if (hasRef !== hasDigest) {
              return refusedOutput(
                state,
                'protocol_fault',
                'nanohost_object_protocol_fault',
                `Prepared image ${existing.objectId} handoff binding pair (originalExecutionRef, acquisitionDecisionDigest) is half-present.`
              );
            }
            const projection: Record<string, unknown> =
              existing.meta.originalExecutionRef !== null && fact.acquisitionDecisionDigest !== null
                ? {
                    operation: existing.meta.operation,
                    authoredArtifactId: existing.meta.authoredArtifactId,
                    authoredArtifactVersion: existing.meta.authoredArtifactVersion,
                    authoredContentDigest: existing.meta.authoredContentDigest,
                    inputDigest: existing.meta.inputDigest,
                    requestId: existing.objectId,
                    resultDigest: digest,
                    originalExecutionRef: existing.meta.originalExecutionRef,
                    acquisitionDecisionDigest: fact.acquisitionDecisionDigest,
                  }
                : {
                    operation: existing.meta.operation,
                    authoredArtifactId: existing.meta.authoredArtifactId,
                    authoredArtifactVersion: existing.meta.authoredArtifactVersion,
                    authoredContentDigest: existing.meta.authoredContentDigest,
                    inputDigest: existing.meta.inputDigest,
                    requestId: existing.objectId,
                    resultDigest: digest,
                    originalExecutionRef: null,
                    acquisitionDecisionDigest: null,
                  };
            outboxOps.push({
              kind: 'insert',
              handoffId,
              targetId: state.targetId,
              objectId: existing.objectId,
              handoffKind: 'image-prepared',
              originalKey: existing.objectId,
              resultDigest: digest,
              projection,
              createdAt: observedAt,
            });
            startedPendingHandoffs.push({
              objectId: existing.objectId,
              handoffKind: 'image-prepared',
              originalKey: existing.objectId,
              resultDigest: digest,
              acquisitionDecisionDigest: fact.acquisitionDecisionDigest,
            });
          }
          const nextRecord: DesiredObjectRecordState = {
            ...existing,
            contactLevel: 2,
            stepOutcome: successOutcome,
            handoff: {
              state: 'pending',
              handoffKind: 'image-prepared',
              originalKey: existing.objectId,
              resultDigest: digest,
            },
            obligations: nextObligations,
            lastStatus: status,
            ...observedCoords,
            settledAt: null,
            updatedAt: observedAt,
          };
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
          if (closedSteps.length > 0) coreSettledObjectIds.push(existing.objectId);
          observedUpdates.push({ record: toStoredRecord(nextRecord), status, wasSettled });
          continue;
        }
        const forgettable = canDischargeToForget({
          kind: existing.kind,
          want: existing.want,
          lastStatus: status,
          obligations: nextObligations,
          hasPendingHandoff: false,
          releaseProofVerified: false,
          awaitsAttachedStorageDelete: false,
        });
        const nextWant: DesiredObjectWant = forgettable ? 'forget' : existing.want;
        const desiredRev =
          nextWant !== existing.want ? bumpRevisionOnce() : existing.desiredRevision;
        const nextRecord: DesiredObjectRecordState = {
          ...existing,
          want: nextWant,
          desiredRevision: desiredRev,
          contactLevel: 2,
          stepOutcome: successOutcome,
          obligations: nextObligations,
          lastStatus: status,
          ...observedCoords,
          settledAt: observedAt,
          updatedAt: observedAt,
        };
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
        if (closedSteps.length > 0) coreSettledObjectIds.push(existing.objectId);
        observedUpdates.push({ record: toStoredRecord(nextRecord), status, wasSettled });
        continue;
      }

      if (existing.kind === 'storage') {
        if (existing.spec.operation === 'inspect') {
          if (fact.storageInspectRefusedReason !== null) {
            return refusedOutput(
              state,
              'protocol_fault',
              'nanohost_object_protocol_fault',
              fact.storageInspectRefusedReason
            );
          }
          if (fact.sanitizedStorageResult === null) {
            return refusedOutput(
              state,
              'protocol_fault',
              'nanohost_object_protocol_fault',
              `Storage inspect ${existing.objectId} reported succeeded with invalid result payload.`
            );
          }
        }
        const successOutcome: Exclude<DesiredStepOutcome, { readonly state: 'open' }> = {
          state: 'succeeded',
          imageDigest: null,
          settledAt: observedAt,
        };
        const { nextObligations, stepTransitions: closedSteps } = closeOpenObligations(
          existing.obligations,
          successOutcome,
          observer !== null ? { ...observer } : null,
          fact.sanitizedStorageResult
        );
        const forgettable = canDischargeToForget({
          kind: existing.kind,
          want: existing.want,
          lastStatus: status,
          obligations: nextObligations,
          hasPendingHandoff: false,
          releaseProofVerified: false,
          awaitsAttachedStorageDelete: false,
        });
        const nextWant: DesiredObjectWant = forgettable ? 'forget' : existing.want;
        const desiredRev =
          nextWant !== existing.want ? bumpRevisionOnce() : existing.desiredRevision;
        const nextRecord: DesiredObjectRecordState = {
          ...existing,
          want: nextWant,
          desiredRevision: desiredRev,
          contactLevel: 2,
          stepOutcome: successOutcome,
          obligations: nextObligations,
          lastStatus: status,
          ...observedCoords,
          settledAt: observedAt,
          updatedAt: observedAt,
        };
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
        if (closedSteps.length > 0) coreSettledObjectIds.push(existing.objectId);
        observedUpdates.push({ record: toStoredRecord(nextRecord), status, wasSettled });
        continue;
      }

      if (existing.kind === 'transfer' && existing.meta.metaKind === 'transfer') {
        const resultObj = 'result' in status && isPlainObject(status.result) ? status.result : {};
        if (existing.spec.operation === 'export' && resultObj.state === 'exported') {
          const staged = existing.meta.stagedExport;
          const validExport =
            staged !== null &&
            typeof resultObj.sha256 === 'string' &&
            VALID_SHA256_DIGEST.test(resultObj.sha256) &&
            staged.byteLength === resultObj.byteLength &&
            staged.sha256 === resultObj.sha256 &&
            (staged.relativePath === null || staged.relativePath === existing.spec.relativePath) &&
            (staged.slot === null || staged.slot === existing.spec.slot);
          if (!validExport) {
            recordContradictoryFinal(
              `Transfer export ${existing.objectId} claimed exported without matching staged digest.`,
              'transfer.stagedExport'
            );
            continue;
          }
        } else if (existing.spec.operation === 'collect' && resultObj.outcome === 'candidate') {
          const staged = existing.meta.stagedCollect;
          const validCollect =
            staged !== null &&
            typeof resultObj.sha256 === 'string' &&
            VALID_SHA256_DIGEST.test(resultObj.sha256) &&
            staged.byteLength === resultObj.byteLength &&
            staged.sha256 === resultObj.sha256;
          if (!validCollect) {
            recordContradictoryFinal(
              `Transfer collect ${existing.objectId} claimed candidate without matching staged archive digest.`,
              'transfer.stagedCollect'
            );
            continue;
          }
        }
        const successOutcome: Exclude<DesiredStepOutcome, { readonly state: 'open' }> = {
          state: 'succeeded',
          imageDigest: null,
          settledAt: observedAt,
        };
        const forgettable = canDischargeToForget({
          kind: existing.kind,
          want: existing.want,
          lastStatus: status,
          obligations: existing.obligations,
          hasPendingHandoff: false,
          releaseProofVerified: false,
          awaitsAttachedStorageDelete: false,
        });
        const nextWant: DesiredObjectWant = forgettable ? 'forget' : existing.want;
        const desiredRev =
          nextWant !== existing.want ? bumpRevisionOnce() : existing.desiredRevision;
        const nextRecord: DesiredObjectRecordState = {
          ...existing,
          want: nextWant,
          desiredRevision: desiredRev,
          contactLevel: 2,
          stepOutcome: successOutcome,
          lastStatus: status,
          ...observedCoords,
          settledAt: observedAt,
          updatedAt: observedAt,
        };
        workingById.set(existing.objectId, nextRecord);
        mutatedIds.add(existing.objectId);
        observedUpdates.push({ record: toStoredRecord(nextRecord), status, wasSettled });
        continue;
      }
    }

    if (status.phase === 'failed') {
      if (existing.kind === 'sandbox') {
        const detail = 'detail' in status && isPlainObject(status.detail) ? status.detail : null;
        if (
          detail !== null &&
          detail.failureCode === 'effect_failed' &&
          typeof detail.outcomeDigest === 'string' &&
          detail.storageEvidence !== undefined &&
          !isValidCreateStorageEvidence(detail.storageEvidence)
        ) {
          recordContradictoryFinal(
            `NanoHost Create failure storage evidence for ${existing.objectId} is invalid.`,
            'sandbox.detail.storageEvidence'
          );
          continue;
        }
      }
      const failOutcome: Exclude<DesiredStepOutcome, { readonly state: 'open' }> = {
        state: 'failed',
        owner: 'host',
        reason: status.cause,
        failedCheck: null,
        settledAt: observedAt,
      };
      const { nextObligations, stepTransitions: closedSteps } = closeOpenObligations(
        existing.obligations.filter((o) => !o.receiptRequired),
        failOutcome,
        observer !== null ? { ...observer } : null,
        null
      );
      const allObligations = [
        ...nextObligations,
        ...existing.obligations.filter((o) => o.receiptRequired),
      ];
      const createRequestId =
        existing.kind === 'sandbox' && typeof existing.spec.createRequestId === 'string'
          ? existing.spec.createRequestId
          : null;
      const allocTransitions: DesiredAllocationTransition[] =
        existing.allocationState === 'open' && createRequestId !== null
          ? [{ createRequestId, nextState: 'closed-failed', observedAt }]
          : [];
      let nextHandoff = existing.handoff;
      if (existing.kind === 'image' && existing.meta.metaKind === 'image-prepared') {
        const handoffId = `${state.targetId}:${existing.objectId}:image-prepared`;
        if (!existingPendingOutboxById.has(handoffId) && existing.handoff.state !== 'completed') {
          const hasRef = existing.meta.originalExecutionRef !== null;
          const hasDigest = fact.acquisitionDecisionDigest !== null;
          if (hasRef !== hasDigest) {
            return refusedOutput(
              state,
              'protocol_fault',
              'nanohost_object_protocol_fault',
              `Prepared image ${existing.objectId} failure handoff binding pair (originalExecutionRef, acquisitionDecisionDigest) is half-present.`
            );
          }
          const projection: Record<string, unknown> =
            existing.meta.originalExecutionRef !== null && fact.acquisitionDecisionDigest !== null
              ? {
                  operation: existing.meta.operation,
                  authoredArtifactId: existing.meta.authoredArtifactId,
                  authoredArtifactVersion: existing.meta.authoredArtifactVersion,
                  authoredContentDigest: existing.meta.authoredContentDigest,
                  inputDigest: existing.meta.inputDigest,
                  requestId: existing.objectId,
                  resultDigest: 'failure:effect_failed',
                  originalExecutionRef: existing.meta.originalExecutionRef,
                  acquisitionDecisionDigest: fact.acquisitionDecisionDigest,
                }
              : {
                  operation: existing.meta.operation,
                  authoredArtifactId: existing.meta.authoredArtifactId,
                  authoredArtifactVersion: existing.meta.authoredArtifactVersion,
                  authoredContentDigest: existing.meta.authoredContentDigest,
                  inputDigest: existing.meta.inputDigest,
                  requestId: existing.objectId,
                  resultDigest: 'failure:effect_failed',
                  originalExecutionRef: null,
                  acquisitionDecisionDigest: null,
                };
          outboxOps.push({
            kind: 'insert',
            handoffId,
            targetId: state.targetId,
            objectId: existing.objectId,
            handoffKind: 'image-prepared',
            originalKey: existing.objectId,
            resultDigest: 'failure:effect_failed',
            projection,
            createdAt: observedAt,
          });
          startedPendingHandoffs.push({
            objectId: existing.objectId,
            handoffKind: 'image-prepared',
            originalKey: existing.objectId,
            resultDigest: 'failure:effect_failed',
            acquisitionDecisionDigest: fact.acquisitionDecisionDigest,
          });
        }
        nextHandoff = {
          state: 'pending',
          handoffKind: 'image-prepared',
          originalKey: existing.objectId,
          resultDigest: 'failure:effect_failed',
        };
      }
      // B-2: Failed NEVER discharges to Forget without independent release proof; advance `run -> absent`.
      const nextWant: DesiredObjectWant = existing.want === 'run' ? 'absent' : existing.want;
      const desiredRev = nextWant !== existing.want ? bumpRevisionOnce() : existing.desiredRevision;
      const nextRecord: DesiredObjectRecordState = {
        ...existing,
        want: nextWant,
        desiredRevision: desiredRev,
        contactLevel: 2,
        stepOutcome: failOutcome,
        handoff: nextHandoff,
        allocationState:
          existing.allocationState === 'open' ? 'closed-failed' : existing.allocationState,
        obligations: allObligations,
        lastStatus: status,
        ...observedCoords,
        settledAt: nextHandoff.state === 'pending' ? null : observedAt,
        updatedAt: observedAt,
      };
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
      for (const at of allocTransitions) {
        allocationTransitions.push(at);
        journalAllocationOps.push({
          targetId: nextRecord.targetId,
          incarnationId: nextRecord.objectId,
          transition: at,
        });
      }
      if (closedSteps.length > 0 || allocTransitions.length > 0) {
        coreSettledObjectIds.push(existing.objectId);
      }
      observedUpdates.push({ record: toStoredRecord(nextRecord), status, wasSettled });
      continue;
    }

    if (status.phase === 'unknown') {
      const hasOpenAcquire = existing.obligations.some((o) => o.kind === 'image-acquire' && o.open);
      if ((existing.kind === 'image' && hasOpenAcquire) || existing.kind === 'sandbox') {
        if (existing.contactLevel === 2 && stableEqual(existing.lastStatus, status)) {
          continue;
        }
        const nextRecord: DesiredObjectRecordState = {
          ...existing,
          contactLevel: 2,
          lastStatus: status,
          ...observedCoords,
          updatedAt: observedAt,
        };
        workingById.set(existing.objectId, nextRecord);
        mutatedIds.add(existing.objectId);
        observedUpdates.push({ record: toStoredRecord(nextRecord), status, wasSettled });
        continue;
      }
      const unknownOutcome: Exclude<DesiredStepOutcome, { readonly state: 'open' }> = {
        state: 'unknown',
        reason: status.what.length > 0 ? status.what : 'unknown',
        settledAt: observedAt,
      };
      const { nextObligations, stepTransitions: closedSteps } = closeOpenObligations(
        existing.obligations,
        unknownOutcome,
        observer !== null ? { ...observer } : null,
        null
      );
      // B-2: `unknown` NEVER discharges to `forget`; hold at `want: 'absent'`.
      const nextWant: DesiredObjectWant = existing.want === 'run' ? 'absent' : existing.want;
      const desiredRev = nextWant !== existing.want ? bumpRevisionOnce() : existing.desiredRevision;
      const nextRecord: DesiredObjectRecordState = {
        ...existing,
        want: nextWant,
        desiredRevision: desiredRev,
        contactLevel: 2,
        stepOutcome: unknownOutcome,
        obligations: nextObligations,
        lastStatus: status,
        ...observedCoords,
        settledAt: observedAt,
        updatedAt: observedAt,
      };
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
      if (closedSteps.length > 0) coreSettledObjectIds.push(existing.objectId);
      observedUpdates.push({ record: toStoredRecord(nextRecord), status, wasSettled });
      continue;
    }

    if (status.phase === 'running') {
      if (existing.meta.runSentRevision === null) {
        recordNonProof(
          `Host reported running for ${existing.objectId} whose Run was never emitted.`
        );
        continue;
      }
      if (existing.kind !== 'sandbox') {
        recordNonProof(`Non-sandbox object ${existing.objectId} cannot report phase running.`);
        continue;
      }
      const createRequestId =
        typeof existing.spec.createRequestId === 'string' ? existing.spec.createRequestId : null;
      const allocTransitions: DesiredAllocationTransition[] =
        existing.allocationState === 'open' && createRequestId !== null
          ? [{ createRequestId, nextState: 'settled-ready', observedAt }]
          : [];
      if (
        existing.contactLevel === 2 &&
        stableEqual(existing.lastStatus, status) &&
        allocTransitions.length === 0
      ) {
        continue;
      }
      const nextRecord: DesiredObjectRecordState = {
        ...existing,
        contactLevel: 2,
        allocationState:
          existing.allocationState === 'open' ? 'settled-ready' : existing.allocationState,
        lastStatus: status,
        ...observedCoords,
        updatedAt: observedAt,
      };
      workingById.set(existing.objectId, nextRecord);
      mutatedIds.add(existing.objectId);
      for (const at of allocTransitions) {
        allocationTransitions.push(at);
        journalAllocationOps.push({
          targetId: nextRecord.targetId,
          incarnationId: nextRecord.objectId,
          transition: at,
        });
      }
      observedUpdates.push({ record: toStoredRecord(nextRecord), status, wasSettled });
      continue;
    }

    // Progress phases (`queued`, `attempting`, `releasing`): raise contactLevel to 2 and record status.
    if (existing.contactLevel === 2 && stableEqual(existing.lastStatus, status)) {
      continue;
    }
    const nextRecord: DesiredObjectRecordState = {
      ...existing,
      contactLevel: 2,
      lastStatus: status,
      ...observedCoords,
      updatedAt: observedAt,
    };
    workingById.set(existing.objectId, nextRecord);
    mutatedIds.add(existing.objectId);
    observedUpdates.push({ record: toStoredRecord(nextRecord), status, wasSettled });
  }

  // 6. Close omitted previously-sent `Forget` rows (`forgottenAt = observedAt`) and bump revision when membership changes.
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
    const stillReferencedDigests = new Set<string>();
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

  // 7. Build emitted snapshot, stamp first-emission sent revisions and exposure (0 -> 1) in ONE pass.
  const remainingActive = [...workingById.values()]
    .filter((row) => row.forgottenAt === null)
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
  for (const row of remainingActive) {
    const nextContactLevel: DesiredContactLevel = row.contactLevel === 0 ? 1 : row.contactLevel;
    const nextRunSent =
      row.want === 'run' &&
      (row.meta.runSentRevision === null || row.meta.runSentRevision < row.desiredRevision)
        ? nextRevision
        : row.meta.runSentRevision;
    const nextAbsentSent =
      row.want === 'absent' &&
      (row.meta.absentSentRevision === null || row.meta.absentSentRevision < row.desiredRevision)
        ? nextRevision
        : row.meta.absentSentRevision;
    const nextForgetSent =
      row.want === 'forget' &&
      (row.meta.forgetSentRevision === null || row.meta.forgetSentRevision < row.desiredRevision)
        ? nextRevision
        : row.meta.forgetSentRevision;
    const changedEmission =
      nextContactLevel !== row.contactLevel ||
      nextRunSent !== row.meta.runSentRevision ||
      nextAbsentSent !== row.meta.absentSentRevision ||
      nextForgetSent !== row.meta.forgetSentRevision;
    if (changedEmission) {
      const updated: DesiredObjectRecordState = {
        ...row,
        contactLevel: nextContactLevel,
        meta: {
          ...row.meta,
          runSentRevision: nextRunSent,
          absentSentRevision: nextAbsentSent,
          forgetSentRevision: nextForgetSent,
        },
        updatedAt: observedAt,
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
    nextRevision,
    nextLastSync,
    observedAt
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
  };

  return {
    disposition: 'mutated',
    nextRevision,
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
  if (event.handoffKind === 'image-prepared' && !event.stepTerminalVerified) {
    return refusedOutput(
      state,
      'handoff_mismatch',
      'nanohost_object_protocol_fault',
      `Image handoff ${event.handoffId} cannot complete because the bound Core execution step is not verified terminal.`
    );
  }

  const remainingOtherPending = state.pendingOutbox.some(
    (row) =>
      row.objectId === existing.objectId &&
      row.handoffId !== event.handoffId &&
      row.state === 'pending'
  );
  const nextObligations = event.idleDeleteClosed
    ? existing.obligations.map((o) =>
        o.kind === 'idle-delete' && o.open ? { ...o, open: false } : o
      )
    : existing.obligations;
  const releaseProofVerified =
    (existing.lastStatus !== null && existing.lastStatus.phase === 'absent') ||
    (existing.meta.metaKind === 'sandbox' && existing.meta.retainedExactStopProof !== null);
  const awaitsAttachedStorageDelete =
    existing.meta.metaKind === 'sandbox' &&
    existing.meta.deleteObligationRegistered &&
    existing.meta.retainedExactStopProof !== null &&
    Object.keys(existing.meta.retainedExactStopProof.writerObservation).length === 0 &&
    isPlainObject(existing.spec.storage) &&
    !existing.obligations.some((o) => o.kind === 'idle-delete');
  const forgettable = canDischargeToForget({
    kind: existing.kind,
    want: existing.want,
    lastStatus: existing.lastStatus,
    obligations: nextObligations,
    hasPendingHandoff: remainingOtherPending,
    releaseProofVerified,
    awaitsAttachedStorageDelete,
  });
  const nextWant: DesiredObjectWant = forgettable ? 'forget' : existing.want;
  const nextRevision =
    nextWant !== existing.want ? state.targetRevision.revision + 1 : state.targetRevision.revision;
  const nextRecord: DesiredObjectRecordState = {
    ...existing,
    want: nextWant,
    desiredRevision: nextWant !== existing.want ? nextRevision : existing.desiredRevision,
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
  switch (event.kind) {
    case 'admit':
      return decideAdmit(state, event);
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
        'advance-want'
      );
    case 'stage-transfer':
      return decideStageTransfer(state, event);
    case 'apply-sync':
      return decideApplySync(state, event);
    case 'complete-handoff':
      return decideCompleteHandoff(state, event);
  }
}
