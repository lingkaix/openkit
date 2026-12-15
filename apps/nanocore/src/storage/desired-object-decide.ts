import type { HostObjectStatus } from '@openkit/worker-protocol';
import type { CoreWriteOriginalKey } from './core-write-original-key.js';

/** Closed set of Core desired Host object kinds (B-P1..B-P5). */
type DesiredObjectKind = 'image' | 'sandbox' | 'storage' | 'transfer';

/** Monotonic desired-object want lattice (`run -> absent -> forget`; `run -> forget` iff `contactLevel === 0`). */
type DesiredObjectWant = 'run' | 'absent' | 'forget';

/** Monotonic exposure level (`0` = never emitted, `1` = emitted in committed Sync, `2` = Host reported). */
type DesiredContactLevel = 0 | 1 | 2;

/** Cross-database handoff kinds started strictly from a committed Core decision (B-P5). */
type DesiredHandoffKind = 'image-prepared' | 'sandbox-runtime' | 'storage-binding';

/**
 * Write-once absorbing step outcome lock, strictly SEPARATE from `want === 'forget'` (B-P2).
 * Once terminal, later Host reports can NEVER displace or overwrite this outcome.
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

/** Separate cross-store handoff coordinate preventing `forget` until handoff completes (B-P2, B-P5). */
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
      readonly handoffKind: DesiredHandoffKind;
      readonly originalKey: string;
      readonly resultDigest: string;
      readonly completedAt: string;
    };

/** Bound Core Sandbox allocation state conserved alongside desired-object want (B-P1, B-P3, I2.4). */
type DesiredAllocationState =
  | 'none'
  | 'open'
  | 'settled-ready'
  | 'closed-cancelled'
  | 'closed-failed'
  | 'released';

/** Explicit durable obligation attached to a desired object (idle Delete, image acquire, allocation, etc.). */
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

/**
 * Refused Host evidence record attached to the object's refusal log ONLY — NEVER written into `lastStatus` (B-P2).
 */
interface DesiredRefusalRecord {
  readonly objectId: string;
  readonly seq: number;
  readonly disposition: 'non-proof' | 'contradictory-final';
  readonly reason: string;
  readonly observedAt: string;
}

/** Authoritative Ready Host context read synchronously inside the deciding Core transaction (B-P3). */
export interface DesiredAuthoritativeReadyContext {
  readonly deploymentId: string;
  readonly identityId: string;
  readonly targetId: string;
  readonly physicalEpoch: string;
  readonly connectionGeneration: number;
  readonly receiptStoreId: string;
  readonly connectionId: string;
}

/** Complete pure snapshot of one Core desired object row and its bound duties for the decide step (B-P1, B-P2). */
export interface DesiredObjectRecordState {
  readonly targetId: string;
  readonly objectId: string;
  readonly kind: DesiredObjectKind;
  readonly want: DesiredObjectWant;
  readonly spec: Readonly<Record<string, unknown>>;
  readonly specDigest: string;
  readonly desiredRevision: number;
  readonly contactLevel: DesiredContactLevel;
  readonly originEpochId: string;
  /** Sandbox incarnation id; `null` for non-sandbox objects. */
  readonly incarnationId: string | null;
  /** Sandbox createRequestId; `null` for non-sandbox objects. */
  readonly createRequestId: string | null;
  readonly stepOutcome: DesiredStepOutcome;
  readonly handoff: DesiredHandoffState;
  readonly allocationState: DesiredAllocationState;
  readonly obligations: readonly DesiredBoundObligation[];
  /** Latest accepted Host status; `null` = no Host status accepted yet. */
  readonly lastStatus: HostObjectStatus | null;
  /** `true` iff durable physical release proof has been committed; `false` otherwise. */
  readonly releaseProved: boolean;
  /** Retained `exact_stop` proof payload; `null` = none retained. */
  readonly retainedExactStopProof: Readonly<Record<string, unknown>> | null;
  /** Physical epoch of the last accepted Host observation; `null` = never observed. */
  readonly lastObservedEpoch: string | null;
  /** Sync sequence of the last accepted Host observation; `null` = never observed. */
  readonly lastObservedSeq: number | null;
  /** Host attempt counter of the last accepted Host observation; `null` = none observed. */
  readonly lastObservedAttempt: number | null;
  /** Desired-set revision at which `want === 'forget'` was emitted in a committed Sync reply; `null` = not yet emitted as Forget. */
  readonly forgetSentRevision: number | null;
  /** Desired-set revision of the latest committed Sync reply that emitted this object; `null` = never emitted. */
  readonly lastSentRevision: number | null;
  /** Complete durable settlement metadata computed solely by `decideDesiredObjectTransition`; `null` = none. */
  readonly settlementMeta: Readonly<Record<string, unknown>> | null;
  readonly refusalRecords: readonly DesiredRefusalRecord[];
  readonly createdAt: string;
  readonly updatedAt: string;
  /** Timestamp when terminal step outcome was locked; `null` = still open. */
  readonly settledAt: string | null;
  /** Timestamp when Host omitted an emitted Forget and closed the row; `null` = still active. */
  readonly forgottenAt: string | null;
}

/** Input state to the single pure desired-object decide step (B-P1, FW table-driven test target). */
export interface DesiredObjectDecisionState {
  readonly targetId: string;
  readonly objectId: string;
  readonly kind: DesiredObjectKind;
  readonly currentRevision: number;
  /** Existing persisted row snapshot; `null` = object does not exist yet. */
  readonly existing: DesiredObjectRecordState | null;
  /** Authoritative Ready facts read in the deciding tx; `null` = no live Ready session. */
  readonly authoritativeReady: DesiredAuthoritativeReadyContext | null;
}

/**
 * Closed event union covering EVERY change reason for a desired object (B-P1..B-P5).
 * Every field is required; absent facts use explicit `T | null` with one documented meaning.
 */
export type DesiredObjectDecideEvent =
  | {
      readonly kind: 'admit';
      readonly originalKey: CoreWriteOriginalKey;
      readonly inputDigest: string;
      readonly spec: Readonly<Record<string, unknown>>;
      readonly specDigest: string;
      readonly initialWant: DesiredObjectWant;
      /** Originating physical Epoch; `null` = none supplied (for `run`, bound from verified authoritativeReady). */
      readonly originEpochId: string | null;
      /** Sandbox incarnation id; `null` for non-sandbox objects. */
      readonly incarnationId: string | null;
      /** Sandbox createRequestId; `null` for non-sandbox objects. */
      readonly createRequestId: string | null;
      /** Entry-pinned Ready session; `null` = no Ready session pinned (refused for `initialWant === 'run'`). */
      readonly pinnedReady: DesiredAuthoritativeReadyContext | null;
      readonly initialObligations: readonly DesiredBoundObligation[];
      readonly admitAllocation: boolean;
      /** Initial validated settlement metadata; `null` = none. */
      readonly initialSettlementMeta: Readonly<Record<string, unknown>> | null;
      readonly observedAt: string;
    }
  | {
      readonly kind: 'withdraw';
      readonly originalKey: CoreWriteOriginalKey;
      readonly inputDigest: string;
      readonly reason:
        | 'advance-want'
        | 'turn-cancel'
        | 'image-abandon'
        | 'withdraw-allocation'
        | 'idle-delete'
        | 'turn-cleanup';
      readonly targetWant: 'absent';
      /** Additional bound obligation (e.g. idle-delete); `null` = none. */
      readonly explicitObligation: DesiredBoundObligation | null;
      /** Allow-listed withdrawal metadata patch; `null` = none. */
      readonly settlementMetaPatch: Readonly<Record<string, unknown>> | null;
      readonly observedAt: string;
    }
  | {
      readonly kind: 'sync-report';
      readonly originalKey: CoreWriteOriginalKey;
      readonly inputDigest: string;
      readonly syncEpoch: string;
      readonly connectionGeneration: number;
      readonly syncSeq: number;
      readonly appliedDesiredRevision: number;
      /** Reported Host status; `null` = object omitted from a complete Host inventory. */
      readonly status: HostObjectStatus | null;
      readonly requiresPreparedImageHandoff: boolean;
      /** Prepared-image Core decision digest; `null` = not applicable. */
      readonly acquisitionDecisionDigest: string | null;
      readonly awaitsAttachedStorageDelete: boolean;
      /** Digest of the validated sandbox idle-delete stop receipt; `null` = none. */
      readonly sandboxStopHandoffDigest: string | null;
      /** Durable outbox projection for a sandbox idle-delete handoff; `null` = none. */
      readonly sandboxStopHandoffProjection: Readonly<Record<string, unknown>> | null;
      /** Authenticated Host observer coordinates; `null` = none. */
      readonly observer: Readonly<Record<string, unknown>> | null;
      /** Sanitized storage.inspect result payload; `null` = not a storage.inspect report. */
      readonly sanitizedStorageResult: Readonly<Record<string, unknown>> | null;
      /** Epoch recorded on any non-proof or contradictory refusal log entry; `null` = none. */
      readonly refusalEpoch: string | null;
      readonly epochReplacementFenceVerified: boolean;
      readonly operatorFenceAttestationVerified: boolean;
      /** Pre-adjudicated contradictory final fault; `null` = none. */
      readonly contradictoryFinal: {
        readonly reason: string;
        readonly failedCheck: string;
        readonly adjudicatedStatus: HostObjectStatus;
      } | null;
      readonly observedAt: string;
    }
  | {
      readonly kind: 'sync-emit';
      readonly syncEpoch: string;
      readonly syncSeq: number;
      /** Revision of the committed Sync response carrying this object (positive integer). */
      readonly sentRevision: number;
      readonly observedAt: string;
    }
  | {
      readonly kind: 'complete-handoff';
      readonly originalKey: CoreWriteOriginalKey;
      readonly inputDigest: string;
      readonly handoffKind: DesiredHandoffKind;
      readonly handoffOriginalKey: string;
      readonly resultDigest: string;
      readonly receiverDecision: 'committed';
      readonly observedAt: string;
    }
  | {
      readonly kind: 'complete-handoff';
      readonly originalKey: CoreWriteOriginalKey;
      readonly inputDigest: string;
      readonly handoffKind: DesiredHandoffKind;
      readonly handoffOriginalKey: string;
      readonly resultDigest: string;
      readonly receiverDecision: 'refused';
      /** Non-empty reason recorded in refusalRecords when the receiver refused the handoff. */
      readonly refusalReason: string;
      readonly observedAt: string;
    }
  | {
      readonly kind: 'record-staged-transfer';
      readonly originalKey: CoreWriteOriginalKey;
      readonly inputDigest: string;
      /** Entry-pinned Ready session; `null` = no Ready session pinned (always refused). */
      readonly pinnedReady: DesiredAuthoritativeReadyContext | null;
      /** Allow-listed transfer staging patch (`stagedExport` / `stagedCollect` only); `null` = no change. */
      readonly settlementMetaPatch: Readonly<Record<string, unknown>> | null;
      readonly observedAt: string;
    }
  | {
      readonly kind: 'qualify-epoch-closure';
      readonly originalKey: CoreWriteOriginalKey;
      readonly inputDigest: string;
      readonly closedEpochId: string;
      readonly closedGeneration: number;
      readonly successorEpochId: string;
      readonly successorGeneration: number;
      readonly observedAt: string;
    };

/** Journal step transition emitted by the decide step for same-tx persistence (B-P1, B-P2). */
export interface DesiredStepTransition {
  readonly obligationId: string;
  readonly obligationKind: DesiredBoundObligation['kind'];
  readonly outcome: Exclude<DesiredStepOutcome, { readonly state: 'open' }>;
  /** Authenticated Host observer coordinates; `null` = not a Host Sync observation. */
  readonly observer: Readonly<Record<string, unknown>> | null;
  /** Sanitized storage.inspect result payload; `null` = not a storage.inspect settlement. */
  readonly sanitizedStorageResult: Readonly<Record<string, unknown>> | null;
}

/** Bound Sandbox allocation transition emitted by the decide step for same-tx persistence (B-P1, B-P3). */
export interface DesiredAllocationTransition {
  readonly createRequestId: string;
  readonly nextState: Exclude<DesiredAllocationState, 'none' | 'open'>;
  readonly observedAt: string;
}

/** Downstream cross-store handoff to start ONLY after the Core transaction commits (B-P5). */
interface DesiredHandoffStart {
  readonly objectId: string;
  readonly handoffKind: DesiredHandoffKind;
  readonly originalKey: string;
  readonly resultDigest: string;
  /** Prepared-image Core decision digest; `null` = not applicable. */
  readonly acquisitionDecisionDigest: string | null;
  readonly projection: Readonly<Record<string, unknown>>;
}

/** Outbox handoff completion decided by `complete-handoff` for same-tx persistence (B-1 / B-5). */
interface DesiredHandoffCompletion {
  readonly handoffId: string;
  readonly handoffKind: DesiredHandoffKind;
  readonly originalKey: string;
  readonly resultDigest: string;
  readonly completedAt: string;
}

/** Post-commit waiter answer delivered strictly from committed results, never from `lastStatus` or Main SQLite (B-P5). */
interface DesiredWaiterAnswer {
  readonly objectId: string;
  readonly obligationId: string | null;
  readonly outcome: Exclude<DesiredStepOutcome, { readonly state: 'open' }>;
  readonly revision: number;
}

/** Closed domain refusal codes returned when an event cannot legally be admitted or applied. */
type DesiredDecideRefusalCode =
  | 'invalid_event_input'
  | 'missing_authoritative_epoch'
  | 'epoch_mismatch'
  | 'connection_mismatch'
  | 'spec_digest_mismatch'
  | 'input_digest_conflict'
  | 'missing_occurrence_id'
  | 'object_not_found'
  | 'already_forgotten'
  | 'handoff_mismatch'
  | 'stale_sent_revision';

/** Complete deterministic output of one call to `decideDesiredObjectTransition` (B-P1..B-P5). */
export interface DesiredObjectDecideOutput {
  readonly disposition: 'mutated' | 'no-change' | 'refused';
  readonly persistenceOp: 'none' | 'insert' | 'update';
  readonly nextRevision: number;
  readonly nextObject: DesiredObjectRecordState | null;
  readonly stepTransitions: readonly DesiredStepTransition[];
  readonly allocationTransitions: readonly DesiredAllocationTransition[];
  readonly handoffsToStart: readonly DesiredHandoffStart[];
  readonly handoffsToComplete: readonly DesiredHandoffCompletion[];
  readonly waiterAnswers: readonly DesiredWaiterAnswer[];
  readonly refusalRecord: DesiredRefusalRecord | null;
  /** Populated iff `disposition === 'refused'`; `null` otherwise. */
  readonly refusalError: {
    readonly code: DesiredDecideRefusalCode;
    readonly reason: string;
  } | null;
}

type RawDesiredObjectDecideOutput = Omit<
  DesiredObjectDecideOutput,
  'persistenceOp' | 'handoffsToStart' | 'handoffsToComplete'
> & {
  readonly handoffsToStart: readonly Omit<
    DesiredHandoffStart,
    'projection' | 'acquisitionDecisionDigest'
  >[];
};

const VALID_SHA256_DIGEST = /^sha256:[0-9a-f]{64}$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function stableEqual(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (left === null || right === null || typeof left !== 'object' || typeof right !== 'object') {
    return false;
  }
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) {
      return false;
    }
    for (let i = 0; i < left.length; i += 1) {
      if (!stableEqual(left[i], right[i])) return false;
    }
    return true;
  }
  const leftObj = left as Record<string, unknown>;
  const rightObj = right as Record<string, unknown>;
  const leftKeys = Object.keys(leftObj).filter((k) => leftObj[k] !== undefined);
  const rightKeys = Object.keys(rightObj).filter((k) => rightObj[k] !== undefined);
  if (leftKeys.length !== rightKeys.length) return false;
  for (const key of leftKeys) {
    if (!Object.hasOwn(rightObj, key)) return false;
    if (!stableEqual(leftObj[key], rightObj[key])) return false;
  }
  return true;
}

function refusedOutput(
  state: DesiredObjectDecisionState,
  code: DesiredDecideRefusalCode,
  reason: string
): DesiredObjectDecideOutput {
  return {
    disposition: 'refused',
    persistenceOp: 'none',
    nextRevision: state.currentRevision,
    nextObject: state.existing,
    stepTransitions: [],
    allocationTransitions: [],
    handoffsToStart: [],
    handoffsToComplete: [],
    waiterAnswers: [],
    refusalRecord: null,
    refusalError: { code, reason },
  };
}

function noChangeOutput(state: DesiredObjectDecisionState): DesiredObjectDecideOutput {
  return {
    disposition: 'no-change',
    persistenceOp: 'none',
    nextRevision: state.currentRevision,
    nextObject: state.existing,
    stepTransitions: [],
    allocationTransitions: [],
    handoffsToStart: [],
    handoffsToComplete: [],
    waiterAnswers: [],
    refusalRecord: null,
    refusalError: null,
  };
}

function closeOpenObligations(
  obligations: readonly DesiredBoundObligation[],
  outcome: Exclude<DesiredStepOutcome, { readonly state: 'open' }>
): {
  readonly nextObligations: readonly DesiredBoundObligation[];
  readonly stepTransitions: readonly DesiredStepTransition[];
} {
  const stepTransitions: DesiredStepTransition[] = [];
  const nextObligations = obligations.map((obligation) => {
    if (!obligation.open) return obligation;
    stepTransitions.push({
      obligationId: obligation.obligationId,
      obligationKind: obligation.kind,
      outcome,
      observer: null,
      sanitizedStorageResult: null,
    });
    return { ...obligation, open: false };
  });
  return { nextObligations, stepTransitions };
}

function buildWaiterAnswers(
  objectId: string,
  revision: number,
  obligations: readonly DesiredBoundObligation[],
  outcome: Exclude<DesiredStepOutcome, { readonly state: 'open' }>
): readonly DesiredWaiterAnswer[] {
  if (obligations.length === 0) {
    return [{ objectId, obligationId: null, outcome, revision }];
  }
  return obligations.map((obligation) => ({
    objectId,
    obligationId: obligation.obligationId,
    outcome,
    revision,
  }));
}

function isValidStorageInspectResult(result: unknown): boolean {
  if (!isPlainObject(result)) return false;
  if (typeof result.storageRef !== 'string' || result.storageRef.length === 0) return false;
  if (typeof result.state !== 'string' || result.state.length === 0) return false;
  if (result.capacity !== undefined && result.capacity !== null) {
    if (!isPlainObject(result.capacity)) return false;
    const avail = result.capacity.availableBytes;
    const total = result.capacity.totalBytes;
    if (
      typeof avail !== 'number' ||
      typeof total !== 'number' ||
      !Number.isFinite(avail) ||
      !Number.isFinite(total) ||
      avail < 0 ||
      total < 0 ||
      avail > total
    ) {
      return false;
    }
  }
  return true;
}

const PURE_RESERVED_INTERNAL_META_KEYS: ReadonlySet<string> = new Set([
  'appliedAdvanceKeys',
  'pendingNativeHandoff',
  'completedNativeHandoff',
  'refusedEvidence',
  'retainedExactStopProof',
  'decidedStepOutcome',
  'releaseProved',
  'forgetSentRevision',
  'lastSentRevision',
]);
const PURE_IMMUTABLE_IDENTITY_META_KEYS: ReadonlySet<string> = new Set([
  'operation',
  'authoredArtifactId',
  'authoredArtifactVersion',
  'authoredContentDigest',
  'inputDigest',
  'requiresNativeImageHandoff',
  'originalExecutionRef',
  'attemptId',
  'createRequestId',
  'targetId',
]);
const PURE_TRANSFER_STAGE_ALLOWED_META_KEYS: ReadonlySet<string> = new Set([
  'stagedExport',
  'stagedCollect',
]);
const PURE_SANDBOX_WITHDRAW_ALLOWED_META_KEYS: ReadonlySet<string> = new Set([
  'stopMode',
  'idleDeleteReceiptRequired',
  'bridgeCloseObligationRegistered',
  'deleteObligationRegistered',
  'deleteRequestId',
]);

function validatePureSettlementMetaPatch(
  existing: DesiredObjectRecordState,
  patch: Readonly<Record<string, unknown>> | null,
  targetWant: 'run' | 'absent'
):
  | { readonly ok: true; readonly hasChange: boolean }
  | { readonly ok: false; readonly reason: string } {
  if (patch === null) {
    return { ok: true, hasChange: false };
  }
  if (!isPlainObject(patch)) {
    return { ok: false, reason: 'settlementMetaPatch must be a plain object or null.' };
  }
  const base: Readonly<Record<string, unknown>> =
    existing.settlementMeta !== null ? existing.settlementMeta : {};
  let hasChange = false;
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) {
      return { ok: false, reason: `settlementMetaPatch key (${key}) cannot be undefined.` };
    }
    if (PURE_RESERVED_INTERNAL_META_KEYS.has(key)) {
      return {
        ok: false,
        reason: `settlementMetaPatch cannot set reserved internal key (${key}).`,
      };
    }
    const hasBase = Object.hasOwn(base, key) && base[key] !== undefined;
    const unchanged = hasBase && stableEqual(base[key], value);
    if (unchanged) continue;
    if (PURE_IMMUTABLE_IDENTITY_META_KEYS.has(key)) {
      return {
        ok: false,
        reason: `Desired object identity key (${key}) cannot be added or modified after initial admission.`,
      };
    }
    if (targetWant === 'run') {
      if (existing.kind !== 'transfer' || !PURE_TRANSFER_STAGE_ALLOWED_META_KEYS.has(key)) {
        return {
          ok: false,
          reason: `Desired object ${existing.kind} Run update cannot add or change metadata key (${key}).`,
        };
      }
    } else if (existing.kind !== 'sandbox' || !PURE_SANDBOX_WITHDRAW_ALLOWED_META_KEYS.has(key)) {
      return {
        ok: false,
        reason: `Desired object ${existing.kind} withdrawal cannot add or change metadata key (${key}).`,
      };
    }
    hasChange = true;
  }
  return { ok: true, hasChange };
}

function computeSettlementMeta(
  baseMeta: Readonly<Record<string, unknown>> | null,
  patch: Readonly<Record<string, unknown>> | null,
  nextObject: DesiredObjectRecordState,
  refusalEpoch: string | null,
  acquisitionDecisionDigest: string | null
): Record<string, unknown> | null {
  const next: Record<string, unknown> = baseMeta !== null ? { ...baseMeta } : {};
  if (patch !== null) {
    for (const [key, value] of Object.entries(patch)) {
      if (value !== undefined) {
        next[key] = value;
      }
    }
  }
  delete next.decidedStepOutcome;
  delete next.releaseProved;
  delete next.retainedExactStopProof;
  delete next.forgetSentRevision;
  delete next.lastSentRevision;
  delete next.pendingNativeHandoff;
  delete next.completedNativeHandoff;
  if (nextObject.stepOutcome.state !== 'open') {
    next.decidedStepOutcome = nextObject.stepOutcome;
  }
  if (nextObject.releaseProved === true) {
    next.releaseProved = true;
  }
  if (nextObject.retainedExactStopProof !== null) {
    next.retainedExactStopProof = nextObject.retainedExactStopProof;
  }
  if (typeof nextObject.forgetSentRevision === 'number') {
    next.forgetSentRevision = nextObject.forgetSentRevision;
  }
  if (typeof nextObject.lastSentRevision === 'number') {
    next.lastSentRevision = nextObject.lastSentRevision;
  }
  if (nextObject.handoff.state === 'pending') {
    const prevPending =
      baseMeta !== null && isPlainObject(baseMeta.pendingNativeHandoff)
        ? baseMeta.pendingNativeHandoff
        : null;
    const digest =
      acquisitionDecisionDigest !== null
        ? acquisitionDecisionDigest
        : prevPending !== null && typeof prevPending.acquisitionDecisionDigest === 'string'
          ? prevPending.acquisitionDecisionDigest
          : null;
    next.pendingNativeHandoff = {
      handoffKind: nextObject.handoff.handoffKind,
      originalKey: nextObject.handoff.originalKey,
      resultDigest: nextObject.handoff.resultDigest,
      ...(digest !== null ? { acquisitionDecisionDigest: digest } : {}),
    };
  } else if (nextObject.handoff.state === 'completed') {
    next.completedNativeHandoff = {
      handoffKind: nextObject.handoff.handoffKind,
      originalKey: nextObject.handoff.originalKey,
      resultDigest: nextObject.handoff.resultDigest,
      completedAt: nextObject.handoff.completedAt,
    };
  }
  if (nextObject.refusalRecords.length > 0) {
    const existingList =
      baseMeta !== null && Array.isArray(baseMeta.refusedEvidence)
        ? (baseMeta.refusedEvidence as Array<{
            readonly seq?: unknown;
            readonly epoch?: unknown;
            readonly reason?: unknown;
          }>)
        : [];
    const latest = nextObject.refusalRecords[nextObject.refusalRecords.length - 1]!;
    const epoch = refusalEpoch !== null ? refusalEpoch : nextObject.originEpochId;
    const already = existingList.some((item) => item.seq === latest.seq && item.epoch === epoch);
    if (!already) {
      next.refusedEvidence = [
        ...existingList.slice(-15),
        { seq: latest.seq, epoch, reason: latest.reason },
      ];
    }
  }
  return Object.keys(next).length > 0 ? next : null;
}

function finalizeDecisionOutput(
  state: DesiredObjectDecisionState,
  event: DesiredObjectDecideEvent,
  raw: RawDesiredObjectDecideOutput
): DesiredObjectDecideOutput {
  if (raw.disposition !== 'mutated' || raw.nextObject === null) {
    return {
      ...raw,
      persistenceOp: 'none',
      handoffsToStart: [],
      handoffsToComplete: [],
      refusalError: raw.refusalError,
    };
  }
  const baseMeta: Readonly<Record<string, unknown>> | null =
    event.kind === 'admit'
      ? event.initialSettlementMeta
      : state.existing !== null
        ? state.existing.settlementMeta
        : null;
  const patch: Readonly<Record<string, unknown>> | null =
    event.kind === 'withdraw' || event.kind === 'record-staged-transfer'
      ? event.settlementMetaPatch
      : null;
  const refusalEpoch: string | null =
    event.kind === 'sync-report'
      ? event.refusalEpoch !== null
        ? event.refusalEpoch
        : raw.nextObject.originEpochId
      : raw.nextObject.originEpochId.length > 0
        ? raw.nextObject.originEpochId
        : null;
  const acquisitionDecisionDigest: string | null =
    event.kind === 'sync-report' ? event.acquisitionDecisionDigest : null;
  const settlementMeta = computeSettlementMeta(
    baseMeta,
    patch,
    raw.nextObject,
    refusalEpoch,
    acquisitionDecisionDigest
  );
  const nextObject: DesiredObjectRecordState = {
    ...raw.nextObject,
    settlementMeta,
  };
  const stepTransitions: DesiredStepTransition[] =
    event.kind === 'sync-report'
      ? raw.stepTransitions.map((transition) => ({
          ...transition,
          observer: event.observer,
          sanitizedStorageResult: event.sanitizedStorageResult,
        }))
      : [...raw.stepTransitions];
  const metaRecord: Readonly<Record<string, unknown>> =
    settlementMeta !== null ? settlementMeta : {};
  const handoffsToStart: DesiredHandoffStart[] = raw.handoffsToStart.map((handoff) => {
    const projection: Record<string, unknown> =
      handoff.handoffKind === 'image-prepared'
        ? {
            operation: metaRecord.operation !== undefined ? metaRecord.operation : null,
            authoredArtifactId:
              metaRecord.authoredArtifactId !== undefined ? metaRecord.authoredArtifactId : null,
            authoredArtifactVersion:
              metaRecord.authoredArtifactVersion !== undefined
                ? metaRecord.authoredArtifactVersion
                : null,
            authoredContentDigest:
              metaRecord.authoredContentDigest !== undefined
                ? metaRecord.authoredContentDigest
                : null,
            inputDigest: metaRecord.inputDigest !== undefined ? metaRecord.inputDigest : null,
            requestId: handoff.originalKey,
            resultDigest: handoff.resultDigest,
            ...(metaRecord.originalExecutionRef !== undefined
              ? { originalExecutionRef: metaRecord.originalExecutionRef }
              : {}),
            ...(acquisitionDecisionDigest !== null ? { acquisitionDecisionDigest } : {}),
          }
        : handoff.handoffKind === 'sandbox-runtime' &&
            event.kind === 'sync-report' &&
            event.sandboxStopHandoffProjection !== null
          ? { ...event.sandboxStopHandoffProjection }
          : {
              originalKey: handoff.originalKey,
              resultDigest: handoff.resultDigest,
            };
    return {
      ...handoff,
      acquisitionDecisionDigest:
        handoff.handoffKind === 'image-prepared' ? acquisitionDecisionDigest : null,
      projection,
    };
  });
  const canonicalHandoffId =
    event.kind === 'complete-handoff'
      ? `${state.targetId}:${state.objectId}:${event.handoffKind}`
      : '';
  const handoffsToComplete: DesiredHandoffCompletion[] =
    event.kind === 'complete-handoff' && event.receiverDecision === 'committed'
      ? [
          {
            handoffId: canonicalHandoffId,
            handoffKind: event.handoffKind,
            originalKey: event.handoffOriginalKey,
            resultDigest: event.resultDigest,
            completedAt: event.observedAt,
          },
        ]
      : [];
  return {
    ...raw,
    persistenceOp: event.kind === 'admit' ? 'insert' : 'update',
    nextObject,
    stepTransitions,
    handoffsToStart,
    handoffsToComplete,
    refusalError: null,
  };
}

/**
 * Single pure, deterministic, zero-I/O desired-object decide step (B-P1, FW table-driven test target).
 * Every change reason builds a frozen `DesiredObjectDecideEvent` and calls this function inside the
 * Core writer transaction.
 */
export function decideDesiredObjectTransition(
  state: DesiredObjectDecisionState,
  event: DesiredObjectDecideEvent
): DesiredObjectDecideOutput {
  return finalizeDecisionOutput(state, event, decideDesiredObjectTransitionCore(state, event));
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
  pinnedReady: DesiredAuthoritativeReadyContext | null
): RawDesiredObjectDecideOutput | null {
  if (!isCompleteReadyContext(state.authoritativeReady) || !isCompleteReadyContext(pinnedReady)) {
    return refusedOutput(
      state,
      'missing_authoritative_epoch',
      'Admitting or updating a Run desired object requires complete authoritative Ready facts and a complete pinned Ready session.'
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
      'Pinned Ready context does not match the current authoritative Ready session.'
    );
  }
  if (pinnedReady.physicalEpoch !== state.authoritativeReady.physicalEpoch) {
    return refusedOutput(
      state,
      'epoch_mismatch',
      `Pinned physicalEpoch ${pinnedReady.physicalEpoch} disagrees with authoritative Epoch ${state.authoritativeReady.physicalEpoch}.`
    );
  }
  return null;
}

function decideDesiredObjectTransitionCore(
  state: DesiredObjectDecisionState,
  event: DesiredObjectDecideEvent
): RawDesiredObjectDecideOutput {
  if (
    state.existing === undefined ||
    state.authoritativeReady === undefined ||
    typeof state.targetId !== 'string' ||
    typeof state.objectId !== 'string' ||
    typeof state.currentRevision !== 'number'
  ) {
    return refusedOutput(
      state,
      'invalid_event_input',
      'Decision state requires explicit closed fields (null when absent, never undefined).'
    );
  }
  if (state.existing !== null) {
    const existing = state.existing;
    if (
      (existing.settlementMeta !== null && !isPlainObject(existing.settlementMeta)) ||
      typeof existing.releaseProved !== 'boolean' ||
      (existing.want !== 'run' && existing.want !== 'absent' && existing.want !== 'forget') ||
      (existing.contactLevel !== 0 && existing.contactLevel !== 1 && existing.contactLevel !== 2) ||
      typeof existing.desiredRevision !== 'number' ||
      typeof existing.originEpochId !== 'string' ||
      !isPlainObject(existing.spec) ||
      typeof existing.specDigest !== 'string' ||
      !isPlainObject(existing.stepOutcome) ||
      !isPlainObject(existing.handoff) ||
      (existing.allocationState !== 'none' &&
        existing.allocationState !== 'open' &&
        existing.allocationState !== 'settled-ready' &&
        existing.allocationState !== 'closed-cancelled' &&
        existing.allocationState !== 'closed-failed' &&
        existing.allocationState !== 'released') ||
      !Array.isArray(existing.obligations) ||
      !Array.isArray(existing.refusalRecords) ||
      typeof existing.createdAt !== 'string' ||
      typeof existing.updatedAt !== 'string' ||
      (existing.forgetSentRevision !== null &&
        (typeof existing.forgetSentRevision !== 'number' ||
          !Number.isSafeInteger(existing.forgetSentRevision))) ||
      (existing.lastSentRevision !== null &&
        (typeof existing.lastSentRevision !== 'number' ||
          !Number.isSafeInteger(existing.lastSentRevision))) ||
      (existing.retainedExactStopProof !== null &&
        !isPlainObject(existing.retainedExactStopProof)) ||
      (existing.incarnationId !== null && typeof existing.incarnationId !== 'string') ||
      (existing.createRequestId !== null && typeof existing.createRequestId !== 'string') ||
      (existing.lastObservedEpoch !== null && typeof existing.lastObservedEpoch !== 'string') ||
      (existing.lastObservedSeq !== null && typeof existing.lastObservedSeq !== 'number') ||
      (existing.lastObservedAttempt !== null && typeof existing.lastObservedAttempt !== 'number') ||
      (existing.lastStatus !== null && !isPlainObject(existing.lastStatus)) ||
      (existing.settledAt !== null && typeof existing.settledAt !== 'string') ||
      (existing.forgottenAt !== null && typeof existing.forgottenAt !== 'string')
    ) {
      return refusedOutput(
        state,
        'invalid_event_input',
        'Existing desired-object decision state requires explicit closed fields (null when absent, never undefined).'
      );
    }
  }
  switch (event.kind) {
    case 'admit': {
      if (
        event.initialWant !== 'run' &&
        event.initialWant !== 'absent' &&
        event.initialWant !== 'forget'
      ) {
        return refusedOutput(
          state,
          'invalid_event_input',
          'admit requires an explicit initialWant (run, absent, or forget).'
        );
      }
      if (
        (event.originEpochId !== null && typeof event.originEpochId !== 'string') ||
        (event.incarnationId !== null && typeof event.incarnationId !== 'string') ||
        (event.createRequestId !== null && typeof event.createRequestId !== 'string') ||
        (event.initialSettlementMeta !== null && !isPlainObject(event.initialSettlementMeta))
      ) {
        return refusedOutput(
          state,
          'invalid_event_input',
          'admit requires explicit closed fields (null when absent, never undefined).'
        );
      }
      const initialWant = event.initialWant;
      if (state.existing !== null) {
        if (state.existing.specDigest !== event.specDigest) {
          return refusedOutput(
            state,
            'spec_digest_mismatch',
            `Desired object ${state.objectId} already exists with a different spec digest.`
          );
        }
        if (initialWant === 'run') {
          const readyRefusal = verifyAuthoritativeReadyPin(state, event.pinnedReady);
          if (readyRefusal) return readyRefusal;
        }
        return noChangeOutput(state);
      }
      if (initialWant === 'run') {
        const readyRefusal = verifyAuthoritativeReadyPin(state, event.pinnedReady);
        if (readyRefusal) return readyRefusal;
      }
      let resolvedOriginEpoch: string;
      if (initialWant === 'run') {
        const authoritativeEpoch = state.authoritativeReady!.physicalEpoch;
        if (event.originEpochId !== null && event.originEpochId !== authoritativeEpoch) {
          return refusedOutput(
            state,
            'epoch_mismatch',
            `Admit originEpochId ${event.originEpochId} disagrees with authoritative Epoch ${authoritativeEpoch}.`
          );
        }
        resolvedOriginEpoch = authoritativeEpoch;
      } else {
        resolvedOriginEpoch = event.originEpochId !== null ? event.originEpochId : '';
      }
      if (state.kind === 'sandbox') {
        if (
          event.incarnationId === null ||
          event.incarnationId.length === 0 ||
          event.createRequestId === null ||
          event.createRequestId.length === 0
        ) {
          return refusedOutput(
            state,
            'missing_occurrence_id',
            'Sandbox admission requires incarnationId and createRequestId.'
          );
        }
        if (
          initialWant === 'run' &&
          typeof event.spec.originPhysicalEpoch === 'string' &&
          state.authoritativeReady &&
          event.spec.originPhysicalEpoch !== state.authoritativeReady.physicalEpoch
        ) {
          return refusedOutput(
            state,
            'epoch_mismatch',
            'Sandbox spec originPhysicalEpoch disagrees with authoritative Ready Epoch.'
          );
        }
      }
      for (const obligation of event.initialObligations) {
        if (obligation.receiptRequired && !obligation.occurrenceId) {
          return refusedOutput(
            state,
            'missing_occurrence_id',
            `Obligation ${obligation.obligationId} requires an occurrenceId.`
          );
        }
      }
      const nextRevision = state.currentRevision + 1;
      const nextObject: DesiredObjectRecordState = {
        targetId: state.targetId,
        objectId: state.objectId,
        kind: state.kind,
        want: initialWant,
        spec: event.spec,
        specDigest: event.specDigest,
        desiredRevision: nextRevision,
        contactLevel: 0,
        originEpochId: resolvedOriginEpoch,
        incarnationId: event.incarnationId,
        createRequestId: event.createRequestId,
        stepOutcome: { state: 'open' },
        handoff: { state: 'none' },
        allocationState: event.admitAllocation ? 'open' : 'none',
        obligations: event.initialObligations.map((obligation) => ({ ...obligation })),
        lastStatus: null,
        releaseProved: false,
        retainedExactStopProof: null,
        lastObservedEpoch: null,
        lastObservedSeq: null,
        lastObservedAttempt: null,
        forgetSentRevision: null,
        lastSentRevision: null,
        settlementMeta: event.initialSettlementMeta,
        refusalRecords: [],
        createdAt: event.observedAt,
        updatedAt: event.observedAt,
        settledAt: null,
        forgottenAt: null,
      };
      return {
        disposition: 'mutated',
        nextRevision,
        nextObject,
        stepTransitions: [],
        allocationTransitions: [],
        handoffsToStart: [],
        waiterAnswers: [],
        refusalRecord: null,
        refusalError: null,
      };
    }

    case 'sync-emit': {
      const existing = state.existing;
      if (!existing) {
        return refusedOutput(
          state,
          'object_not_found',
          `Desired object ${state.objectId} not found.`
        );
      }
      if (
        typeof event.sentRevision !== 'number' ||
        !Number.isSafeInteger(event.sentRevision) ||
        event.sentRevision < 1 ||
        event.sentRevision < existing.desiredRevision
      ) {
        return refusedOutput(
          state,
          'stale_sent_revision',
          `Sync emission revision ${String(event.sentRevision)} is missing, invalid, or older than desiredRevision ${existing.desiredRevision}.`
        );
      }
      const nextContactLevel: DesiredContactLevel =
        existing.contactLevel === 0 ? 1 : existing.contactLevel;
      const shouldRecordForgetSent =
        existing.want === 'forget' &&
        existing.forgottenAt === null &&
        (typeof existing.forgetSentRevision !== 'number' ||
          existing.forgetSentRevision < existing.desiredRevision);
      const shouldRecordLastSent =
        typeof existing.lastSentRevision !== 'number' ||
        existing.lastSentRevision < existing.desiredRevision;
      if (
        nextContactLevel === existing.contactLevel &&
        !shouldRecordForgetSent &&
        !shouldRecordLastSent
      ) {
        return noChangeOutput(state);
      }
      const nextForgetSentRevision = shouldRecordForgetSent
        ? event.sentRevision
        : existing.forgetSentRevision;
      const nextLastSentRevision = shouldRecordLastSent
        ? event.sentRevision
        : existing.lastSentRevision;
      const nextObject: DesiredObjectRecordState = {
        ...existing,
        contactLevel: nextContactLevel,
        forgetSentRevision: nextForgetSentRevision,
        lastSentRevision: nextLastSentRevision,
        updatedAt: event.observedAt,
      };
      return {
        disposition: 'mutated',
        nextRevision: state.currentRevision,
        nextObject,
        stepTransitions: [],
        allocationTransitions: [],
        handoffsToStart: [],
        waiterAnswers: [],
        refusalRecord: null,
        refusalError: null,
      };
    }

    case 'withdraw': {
      const existing = state.existing;
      if (!existing) {
        return refusedOutput(
          state,
          'object_not_found',
          `Desired object ${state.objectId} not found.`
        );
      }
      if (event.explicitObligation === undefined || event.settlementMetaPatch === undefined) {
        return refusedOutput(
          state,
          'invalid_event_input',
          'withdraw requires explicit explicitObligation and settlementMetaPatch (null when absent).'
        );
      }
      const patchCheck = validatePureSettlementMetaPatch(
        existing,
        event.settlementMetaPatch,
        'absent'
      );
      if (!patchCheck.ok) {
        return refusedOutput(state, 'spec_digest_mismatch', patchCheck.reason);
      }
      if (
        event.explicitObligation !== null &&
        event.explicitObligation.receiptRequired &&
        !event.explicitObligation.occurrenceId
      ) {
        return refusedOutput(
          state,
          'missing_occurrence_id',
          `Explicit obligation ${event.explicitObligation.obligationId} requires an occurrenceId.`
        );
      }
      if (existing.want === 'forget') {
        return noChangeOutput(state);
      }
      const mergedObligations =
        event.explicitObligation !== null &&
        !existing.obligations.some(
          (item) => item.obligationId === event.explicitObligation!.obligationId
        )
          ? [...existing.obligations, { ...event.explicitObligation }]
          : existing.obligations;

      // S2: Mark-0 withdrawal (never exposed to Host) settles immediately to `forget` and closes open duties.
      if (existing.contactLevel === 0 && existing.handoff.state !== 'pending') {
        const nextRevision = state.currentRevision + 1;
        const cancelOutcome: Exclude<DesiredStepOutcome, { readonly state: 'open' }> =
          existing.stepOutcome.state === 'open'
            ? {
                state: 'cancelled',
                reason: 'withdrawn before exposure',
                settledAt: event.observedAt,
              }
            : existing.stepOutcome;
        const openBefore = mergedObligations.filter((o) => o.open);
        const { nextObligations, stepTransitions } = closeOpenObligations(
          mergedObligations,
          cancelOutcome
        );
        const allocationTransitions: DesiredAllocationTransition[] =
          existing.allocationState === 'open' && existing.createRequestId
            ? [
                {
                  createRequestId: existing.createRequestId,
                  nextState: 'closed-cancelled',
                  observedAt: event.observedAt,
                },
              ]
            : [];
        const nextObject: DesiredObjectRecordState = {
          ...existing,
          want: 'forget',
          desiredRevision: nextRevision,
          stepOutcome: cancelOutcome,
          allocationState:
            existing.allocationState === 'open' ? 'closed-cancelled' : existing.allocationState,
          obligations: nextObligations,
          releaseProved: true,
          updatedAt: event.observedAt,
          settledAt: existing.settledAt !== null ? existing.settledAt : event.observedAt,
          forgottenAt: null,
        };
        const waiterAnswers =
          existing.stepOutcome.state === 'open'
            ? buildWaiterAnswers(state.objectId, nextRevision, openBefore, cancelOutcome)
            : [];
        return {
          disposition: 'mutated',
          nextRevision,
          nextObject,
          stepTransitions,
          allocationTransitions,
          handoffsToStart: [],
          waiterAnswers,
          refusalRecord: null,
          refusalError: null,
        };
      }

      if (
        existing.want === 'absent' &&
        mergedObligations.length === existing.obligations.length &&
        !patchCheck.hasChange
      ) {
        return noChangeOutput(state);
      }

      // Exposed withdrawal (`contactLevel >= 1`): advance `want -> 'absent'`, bump revision, keep duties OPEN.
      // B-F5: withdrawing from `run` always requires an independent release proof (never reuses prior success).
      const nextRevision =
        existing.want === 'run' ? state.currentRevision + 1 : state.currentRevision;
      const nextObject: DesiredObjectRecordState = {
        ...existing,
        want: 'absent',
        desiredRevision: existing.want === 'run' ? nextRevision : existing.desiredRevision,
        obligations: mergedObligations,
        releaseProved: existing.want === 'run' ? false : existing.releaseProved,
        updatedAt: event.observedAt,
      };
      return {
        disposition: 'mutated',
        nextRevision,
        nextObject,
        stepTransitions: [],
        allocationTransitions: [],
        handoffsToStart: [],
        waiterAnswers: [],
        refusalRecord: null,
        refusalError: null,
      };
    }

    case 'complete-handoff': {
      const existing = state.existing;
      if (!existing) {
        return refusedOutput(
          state,
          'object_not_found',
          `Desired object ${state.objectId} not found.`
        );
      }
      const canonicalHandoffId = `${state.targetId}:${state.objectId}:${event.handoffKind}`;
      const suppliedHandoffId = (event as { readonly handoffId?: unknown }).handoffId;
      if (suppliedHandoffId !== undefined && suppliedHandoffId !== canonicalHandoffId) {
        return refusedOutput(
          state,
          'handoff_mismatch',
          `Completion handoffId ${String(suppliedHandoffId)} does not match expected ${canonicalHandoffId}.`
        );
      }
      if (existing.handoff.state === 'completed') {
        if (
          existing.handoff.handoffKind === event.handoffKind &&
          existing.handoff.originalKey === event.handoffOriginalKey &&
          existing.handoff.resultDigest === event.resultDigest
        ) {
          return noChangeOutput(state);
        }
        return refusedOutput(
          state,
          'handoff_mismatch',
          'Completed handoff identity does not match completion event.'
        );
      }
      if (
        existing.handoff.state !== 'pending' ||
        existing.handoff.handoffKind !== event.handoffKind ||
        existing.handoff.originalKey !== event.handoffOriginalKey ||
        existing.handoff.resultDigest !== event.resultDigest
      ) {
        return refusedOutput(
          state,
          'handoff_mismatch',
          'Pending handoff identity or digest does not match completion event.'
        );
      }

      if (event.receiverDecision === 'refused') {
        if (typeof event.refusalReason !== 'string' || event.refusalReason.length === 0) {
          return refusedOutput(
            state,
            'invalid_event_input',
            'Refused complete-handoff requires a non-empty refusalReason.'
          );
        }
        const refusalRecord: DesiredRefusalRecord = {
          objectId: state.objectId,
          seq: 0,
          disposition: 'non-proof',
          reason: event.refusalReason,
          observedAt: event.observedAt,
        };
        const nextObject: DesiredObjectRecordState = {
          ...existing,
          refusalRecords: [...existing.refusalRecords, refusalRecord],
          updatedAt: event.observedAt,
        };
        return {
          disposition: 'mutated',
          nextRevision: state.currentRevision,
          nextObject,
          stepTransitions: [],
          allocationTransitions: [],
          handoffsToStart: [],
          waiterAnswers: [],
          refusalRecord,
          refusalError: null,
        };
      }

      const completedHandoff: DesiredHandoffState = {
        state: 'completed',
        handoffKind: event.handoffKind,
        originalKey: event.handoffOriginalKey,
        resultDigest: event.resultDigest,
        completedAt: event.observedAt,
      };
      // B-2 / B-F5 (R8): Exposed object in withdrawn/cleanup/failed/unknown context requires an independent
      // release proof before advancing to `forget`. Normal non-withdrawn (`want === 'run'`) success completion
      // forgets only if the object was never withdrawn before completion.
      const hasOpenDuty =
        existing.obligations.some((o) => o.open) || existing.allocationState === 'open';
      const normalSuccessCompleted =
        existing.want === 'run' && existing.stepOutcome.state === 'succeeded';
      const releaseSatisfied =
        existing.contactLevel === 0 || existing.releaseProved === true || normalSuccessCompleted;
      const canForget = !hasOpenDuty && releaseSatisfied;
      const nextRevision =
        canForget && existing.want !== 'forget' ? state.currentRevision + 1 : state.currentRevision;
      const nextObject: DesiredObjectRecordState = {
        ...existing,
        handoff: completedHandoff,
        want: canForget ? 'forget' : existing.want,
        desiredRevision:
          canForget && existing.want !== 'forget' ? nextRevision : existing.desiredRevision,
        // B-2: Forget decision and tombstone row closure are separate; row closes only after Host omission.
        forgottenAt: existing.forgottenAt,
        updatedAt: event.observedAt,
      };
      const waiterAnswers =
        existing.stepOutcome.state !== 'open'
          ? buildWaiterAnswers(
              state.objectId,
              nextRevision,
              existing.obligations,
              existing.stepOutcome
            )
          : [];
      return {
        disposition: 'mutated',
        nextRevision,
        nextObject,
        stepTransitions: [],
        allocationTransitions: [],
        handoffsToStart: [],
        waiterAnswers,
        refusalRecord: null,
        refusalError: null,
      };
    }

    case 'record-staged-transfer': {
      const existing = state.existing;
      if (!existing) {
        return refusedOutput(
          state,
          'object_not_found',
          `Desired object ${state.objectId} not found.`
        );
      }
      const readyRefusal = verifyAuthoritativeReadyPin(state, event.pinnedReady);
      if (readyRefusal) return readyRefusal;
      if (event.settlementMetaPatch === undefined) {
        return refusedOutput(
          state,
          'invalid_event_input',
          'record-staged-transfer requires an explicit settlementMetaPatch (null when absent).'
        );
      }
      const patchCheck = validatePureSettlementMetaPatch(
        existing,
        event.settlementMetaPatch,
        'run'
      );
      if (!patchCheck.ok) {
        return refusedOutput(state, 'spec_digest_mismatch', patchCheck.reason);
      }
      if (existing.want === 'forget') {
        return noChangeOutput(state);
      }
      if (!patchCheck.hasChange) {
        return noChangeOutput(state);
      }
      if (existing.kind !== 'transfer' || existing.want !== 'run' || existing.settledAt !== null) {
        return refusedOutput(
          state,
          'spec_digest_mismatch',
          `Desired object ${state.objectId} (${existing.kind}, want=${existing.want}) cannot accept staged transfer metadata.`
        );
      }
      const nextObject: DesiredObjectRecordState = {
        ...existing,
        updatedAt: event.observedAt,
      };
      return {
        disposition: 'mutated',
        nextRevision: state.currentRevision,
        nextObject,
        stepTransitions: [],
        allocationTransitions: [],
        handoffsToStart: [],
        waiterAnswers: [],
        refusalRecord: null,
        refusalError: null,
      };
    }

    case 'qualify-epoch-closure': {
      const existing = state.existing;
      if (!existing) {
        return refusedOutput(
          state,
          'object_not_found',
          `Desired object ${state.objectId} not found.`
        );
      }
      if (existing.want === 'forget') {
        return noChangeOutput(state);
      }
      if (existing.originEpochId !== event.closedEpochId) {
        return refusedOutput(
          state,
          'epoch_mismatch',
          `Epoch closure for ${event.closedEpochId} does not match object originEpochId ${existing.originEpochId}.`
        );
      }
      if (event.successorEpochId === event.closedEpochId) {
        return refusedOutput(
          state,
          'epoch_mismatch',
          `Epoch closure requires a distinct successor Epoch (got ${event.successorEpochId}).`
        );
      }
      const nextRevision = state.currentRevision + 1;
      const unknownOutcome: Exclude<DesiredStepOutcome, { readonly state: 'open' }> =
        existing.stepOutcome.state === 'open'
          ? {
              state: 'unknown',
              reason: `qualified epoch closure ${event.closedEpochId} -> ${event.successorEpochId}`,
              settledAt: event.observedAt,
            }
          : existing.stepOutcome;
      const openBefore = existing.obligations.filter((o) => o.open);
      const { nextObligations, stepTransitions } = closeOpenObligations(
        existing.obligations,
        unknownOutcome
      );
      const allocationTransitions: DesiredAllocationTransition[] =
        existing.allocationState === 'open' && existing.createRequestId
          ? [
              {
                createRequestId: existing.createRequestId,
                nextState: 'released',
                observedAt: event.observedAt,
              },
            ]
          : [];
      const canForget = existing.handoff.state !== 'pending';
      const nextObject: DesiredObjectRecordState = {
        ...existing,
        want: canForget ? 'forget' : 'absent',
        desiredRevision: nextRevision,
        stepOutcome: unknownOutcome,
        allocationState:
          existing.allocationState === 'open' ? 'released' : existing.allocationState,
        obligations: nextObligations,
        releaseProved: true,
        updatedAt: event.observedAt,
        settledAt: existing.settledAt !== null ? existing.settledAt : event.observedAt,
        forgottenAt: existing.forgottenAt,
      };
      const waiterAnswers =
        existing.stepOutcome.state === 'open'
          ? buildWaiterAnswers(state.objectId, nextRevision, openBefore, unknownOutcome)
          : [];
      return {
        disposition: 'mutated',
        nextRevision,
        nextObject,
        stepTransitions,
        allocationTransitions,
        handoffsToStart: [],
        waiterAnswers,
        refusalRecord: null,
        refusalError: null,
      };
    }

    case 'sync-report': {
      if (
        (event.status !== null && !isPlainObject(event.status)) ||
        typeof event.requiresPreparedImageHandoff !== 'boolean' ||
        (event.acquisitionDecisionDigest !== null &&
          typeof event.acquisitionDecisionDigest !== 'string') ||
        typeof event.awaitsAttachedStorageDelete !== 'boolean' ||
        (event.sandboxStopHandoffDigest !== null &&
          typeof event.sandboxStopHandoffDigest !== 'string') ||
        (event.sandboxStopHandoffProjection !== null &&
          !isPlainObject(event.sandboxStopHandoffProjection)) ||
        (event.observer !== null && !isPlainObject(event.observer)) ||
        (event.sanitizedStorageResult !== null && !isPlainObject(event.sanitizedStorageResult)) ||
        (event.refusalEpoch !== null && typeof event.refusalEpoch !== 'string') ||
        typeof event.epochReplacementFenceVerified !== 'boolean' ||
        typeof event.operatorFenceAttestationVerified !== 'boolean' ||
        (event.contradictoryFinal !== null && !isPlainObject(event.contradictoryFinal))
      ) {
        return refusedOutput(
          state,
          'invalid_event_input',
          'sync-report requires explicit closed fields (null when absent, never undefined).'
        );
      }
      const existing = state.existing;
      if (!existing) {
        return refusedOutput(
          state,
          'object_not_found',
          `Desired object ${state.objectId} not found.`
        );
      }
      // B-2: Tombstone row closure happens ONLY after `want === 'forget'` was actually sent in a
      // committed Sync response (`forgetSentRevision >= desiredRevision`) AND Host applied that
      // sent revision (`appliedDesiredRevision >= forgetSentRevision`) AND Host omits the object.
      // Omission alone NEVER proves release for any non-forget or unsent-forget object.
      if (event.status === null) {
        if (
          existing.want === 'forget' &&
          existing.forgottenAt === null &&
          typeof existing.forgetSentRevision === 'number' &&
          existing.forgetSentRevision >= existing.desiredRevision &&
          event.appliedDesiredRevision >= existing.forgetSentRevision
        ) {
          const nextRevision = state.currentRevision + 1;
          const nextObject: DesiredObjectRecordState = {
            ...existing,
            lastSentRevision: nextRevision,
            forgottenAt: event.observedAt,
            updatedAt: event.observedAt,
          };
          return {
            disposition: 'mutated',
            nextRevision,
            nextObject,
            stepTransitions: [],
            allocationTransitions: [],
            handoffsToStart: [],
            waiterAnswers: [],
            refusalRecord: null,
            refusalError: null,
          };
        }
        return noChangeOutput(state);
      }
      if (existing.want === 'forget') {
        return noChangeOutput(state);
      }
      const status = event.status;
      const attempt = 'attempt' in status ? status.attempt : null;
      const observedCoords = {
        lastObservedEpoch: event.syncEpoch,
        lastObservedSeq: event.syncSeq,
        lastObservedAttempt: attempt,
      };

      const recordNonProof = (reason: string): RawDesiredObjectDecideOutput => {
        const refusalRecord: DesiredRefusalRecord = {
          objectId: state.objectId,
          seq: event.syncSeq,
          disposition: 'non-proof',
          reason,
          observedAt: event.observedAt,
        };
        const nextObject: DesiredObjectRecordState = {
          ...existing,
          contactLevel: Math.max(existing.contactLevel, 1) as DesiredContactLevel,
          refusalRecords: [...existing.refusalRecords, refusalRecord],
          updatedAt: event.observedAt,
        };
        return {
          disposition: 'mutated',
          nextRevision: state.currentRevision,
          nextObject,
          stepTransitions: [],
          allocationTransitions: [],
          handoffsToStart: [],
          waiterAnswers: [],
          refusalRecord,
          refusalError: null,
        };
      };

      const recordContradictoryFinal = (
        reason: string,
        failedCheck: string,
        adjudicatedStatus: HostObjectStatus | null
      ): RawDesiredObjectDecideOutput => {
        const refusalRecord: DesiredRefusalRecord = {
          objectId: state.objectId,
          seq: event.syncSeq,
          disposition: 'contradictory-final',
          reason,
          observedAt: event.observedAt,
        };
        if (existing.stepOutcome.state !== 'open') {
          return noChangeOutput(state);
        }
        const failOutcome: Exclude<DesiredStepOutcome, { readonly state: 'open' }> = {
          state: 'failed',
          owner: 'core',
          reason,
          failedCheck,
          settledAt: event.observedAt,
        };
        const openBefore = existing.obligations.filter((o) => o.open);
        const { nextObligations, stepTransitions } = closeOpenObligations(
          existing.obligations,
          failOutcome
        );
        const allocationTransitions: DesiredAllocationTransition[] =
          existing.allocationState === 'open' && existing.createRequestId
            ? [
                {
                  createRequestId: existing.createRequestId,
                  nextState: 'closed-failed',
                  observedAt: event.observedAt,
                },
              ]
            : [];
        const nextRevision =
          existing.want === 'run' ? state.currentRevision + 1 : state.currentRevision;
        const nextObject: DesiredObjectRecordState = {
          ...existing,
          want: 'absent',
          desiredRevision: existing.want === 'run' ? nextRevision : existing.desiredRevision,
          contactLevel: 2,
          stepOutcome: failOutcome,
          allocationState:
            existing.allocationState === 'open' ? 'closed-failed' : existing.allocationState,
          obligations: nextObligations,
          ...(adjudicatedStatus !== null
            ? { lastStatus: adjudicatedStatus, ...observedCoords }
            : {}),
          releaseProved: false,
          refusalRecords: [...existing.refusalRecords, refusalRecord],
          settledAt: existing.settledAt !== null ? existing.settledAt : event.observedAt,
          forgottenAt: null,
          updatedAt: event.observedAt,
        };
        const waiterAnswers = buildWaiterAnswers(
          state.objectId,
          nextRevision,
          openBefore,
          failOutcome
        );
        return {
          disposition: 'mutated',
          nextRevision,
          nextObject,
          stepTransitions,
          allocationTransitions,
          handoffsToStart: [],
          waiterAnswers,
          refusalRecord,
          refusalError: null,
        };
      };

      const isValidAbsenceProof = (
        proof: Extract<HostObjectStatus, { readonly phase: 'absent' }>['proof']
      ): { readonly ok: true } | { readonly ok: false; readonly reason: string } => {
        if (proof.kind === 'never_started') {
          if (existing.contactLevel >= 2) {
            return { ok: false, reason: 'never_started_after_host_contact' };
          }
          if (event.syncEpoch !== existing.originEpochId) {
            return { ok: false, reason: 'never_started_wrong_epoch' };
          }
          if (
            typeof existing.lastSentRevision !== 'number' ||
            !Number.isSafeInteger(existing.lastSentRevision) ||
            existing.lastSentRevision < existing.desiredRevision
          ) {
            return { ok: false, reason: 'never_started_withdrawal_not_sent' };
          }
          if (event.appliedDesiredRevision < existing.desiredRevision) {
            return { ok: false, reason: 'never_started_before_withdrawal_revision' };
          }
          if (existing.obligations.some((o) => o.open && o.receiptRequired)) {
            return { ok: false, reason: 'never_started_cannot_satisfy_required_receipt' };
          }
          return { ok: true };
        }
        if (proof.kind === 'exact_stop') {
          if (
            state.kind !== 'sandbox' ||
            proof.incarnationId !== existing.incarnationId ||
            typeof existing.spec.sandboxId !== 'string' ||
            proof.sandboxId !== existing.spec.sandboxId ||
            proof.originPhysicalEpoch !== existing.originEpochId ||
            proof.observingPhysicalEpoch !== event.syncEpoch ||
            proof.originPhysicalEpoch !== event.syncEpoch
          ) {
            return { ok: false, reason: 'exact_stop_identity_or_epoch_mismatch' };
          }
          return { ok: true };
        }
        if (proof.kind === 'epoch_replacement') {
          if (
            proof.originPhysicalEpoch !== existing.originEpochId ||
            proof.observingPhysicalEpoch !== event.syncEpoch ||
            proof.observingPhysicalEpoch === proof.originPhysicalEpoch ||
            proof.fenceRef.length === 0
          ) {
            return { ok: false, reason: 'epoch_replacement_mismatch' };
          }
          if (event.epochReplacementFenceVerified !== true) {
            return { ok: false, reason: 'epoch_replacement_fence_not_verified' };
          }
          if (existing.obligations.some((o) => o.open && o.receiptRequired)) {
            return { ok: false, reason: 'epoch_replacement_cannot_satisfy_required_receipt' };
          }
          return { ok: true };
        }
        if (proof.kind === 'operator_fence') {
          if (proof.attestationRef.length === 0) {
            return { ok: false, reason: 'operator_fence_missing_attestation' };
          }
          if (event.operatorFenceAttestationVerified !== true) {
            return { ok: false, reason: 'operator_fence_attestation_not_verified' };
          }
          if (existing.obligations.some((o) => o.open && o.receiptRequired)) {
            return { ok: false, reason: 'operator_fence_cannot_satisfy_required_receipt' };
          }
          return { ok: true };
        }
        return { ok: false, reason: 'unsupported_absent_proof' };
      };

      if (event.contradictoryFinal) {
        return recordContradictoryFinal(
          event.contradictoryFinal.reason,
          event.contradictoryFinal.failedCheck,
          event.contradictoryFinal.adjudicatedStatus
        );
      }

      // I4 / B-P2 / B-2: Outcome lock is absorbing once terminal.
      // Post-settlement absence proof records release evidence without overwriting locked outcome/lastStatus,
      // can start a late idle-delete handoff, and advances `want -> 'forget'` once no duty/handoff blocks.
      if (existing.stepOutcome.state !== 'open') {
        if (status.phase === 'absent' && existing.want === 'absent') {
          const check = isValidAbsenceProof(status.proof);
          if (!check.ok) {
            return recordNonProof(check.reason);
          }
          const openIdleDelete = existing.obligations.find(
            (o) => o.kind === 'idle-delete' && o.open
          );
          if (
            status.proof.kind === 'exact_stop' &&
            openIdleDelete &&
            existing.handoff.state !== 'pending' &&
            event.sandboxStopHandoffDigest !== null
          ) {
            if (openIdleDelete.occurrenceId === null || openIdleDelete.occurrenceId.length === 0) {
              return recordNonProof('missing_idle_delete_occurrence_id');
            }
            const handoffKey = openIdleDelete.occurrenceId;
            const nextHandoff: DesiredHandoffState = {
              state: 'pending',
              handoffKind: 'sandbox-runtime',
              originalKey: handoffKey,
              resultDigest: event.sandboxStopHandoffDigest,
            };
            const allocationTransitions: DesiredAllocationTransition[] =
              existing.allocationState === 'open' && existing.createRequestId
                ? [
                    {
                      createRequestId: existing.createRequestId,
                      nextState: 'released',
                      observedAt: event.observedAt,
                    },
                  ]
                : [];
            const nextObject: DesiredObjectRecordState = {
              ...existing,
              contactLevel: 2,
              allocationState:
                existing.allocationState === 'open' ? 'released' : existing.allocationState,
              handoff: nextHandoff,
              releaseProved: true,
              retainedExactStopProof: status.proof,
              updatedAt: event.observedAt,
            };
            return {
              disposition: 'mutated',
              nextRevision: state.currentRevision,
              nextObject,
              stepTransitions: [],
              allocationTransitions,
              handoffsToStart: [
                {
                  objectId: state.objectId,
                  handoffKind: 'sandbox-runtime',
                  originalKey: handoffKey,
                  resultDigest: event.sandboxStopHandoffDigest,
                },
              ],
              waiterAnswers: [],
              refusalRecord: null,
              refusalError: null,
            };
          }
          const hasOpenDuty =
            existing.obligations.some((o) => o.open) || existing.allocationState === 'open';
          const canForget =
            existing.handoff.state !== 'pending' &&
            !hasOpenDuty &&
            !event.awaitsAttachedStorageDelete;
          if (!canForget && existing.releaseProved === true && status.proof.kind !== 'exact_stop') {
            return noChangeOutput(state);
          }
          const nextRevision = canForget ? state.currentRevision + 1 : state.currentRevision;
          const nextObject: DesiredObjectRecordState = {
            ...existing,
            want: canForget ? 'forget' : existing.want,
            desiredRevision: canForget ? nextRevision : existing.desiredRevision,
            contactLevel: 2,
            releaseProved: true,
            ...(status.proof.kind === 'exact_stop' ? { retainedExactStopProof: status.proof } : {}),
            forgottenAt: existing.forgottenAt,
            updatedAt: event.observedAt,
          };
          return {
            disposition: 'mutated',
            nextRevision,
            nextObject,
            stepTransitions: [],
            allocationTransitions: [],
            handoffsToStart: [],
            waiterAnswers: [],
            refusalRecord: null,
            refusalError: null,
          };
        }
        return noChangeOutput(state);
      }

      if (status.phase === 'absent') {
        if (existing.want !== 'absent') {
          return recordNonProof('absent_reported_while_want_run');
        }
        const proof = status.proof;
        const check = isValidAbsenceProof(proof);
        if (!check.ok) {
          return recordNonProof(check.reason);
        }
        if (proof.kind === 'never_started') {
          const cancelOutcome: Exclude<DesiredStepOutcome, { readonly state: 'open' }> = {
            state: 'cancelled',
            reason: 'never_started',
            settledAt: event.observedAt,
          };
          const openBefore = existing.obligations.filter((o) => o.open);
          const { nextObligations, stepTransitions } = closeOpenObligations(
            existing.obligations,
            cancelOutcome
          );
          const allocationTransitions: DesiredAllocationTransition[] =
            existing.allocationState === 'open' && existing.createRequestId
              ? [
                  {
                    createRequestId: existing.createRequestId,
                    nextState: 'closed-cancelled',
                    observedAt: event.observedAt,
                  },
                ]
              : [];
          const canForget = existing.handoff.state !== 'pending';
          const nextRevision = canForget ? state.currentRevision + 1 : state.currentRevision;
          const nextObject: DesiredObjectRecordState = {
            ...existing,
            want: canForget ? 'forget' : 'absent',
            desiredRevision: canForget ? nextRevision : existing.desiredRevision,
            contactLevel: 2,
            stepOutcome: cancelOutcome,
            allocationState:
              existing.allocationState === 'open' ? 'closed-cancelled' : existing.allocationState,
            obligations: nextObligations,
            lastStatus: status,
            ...observedCoords,
            releaseProved: true,
            settledAt: event.observedAt,
            forgottenAt: null,
            updatedAt: event.observedAt,
          };
          return {
            disposition: 'mutated',
            nextRevision,
            nextObject,
            stepTransitions,
            allocationTransitions,
            handoffsToStart: [],
            waiterAnswers: buildWaiterAnswers(
              state.objectId,
              nextRevision,
              openBefore,
              cancelOutcome
            ),
            refusalRecord: null,
            refusalError: null,
          };
        }
        if (proof.kind === 'exact_stop') {
          const openIdleDelete = existing.obligations.find(
            (o) => o.kind === 'idle-delete' && o.open
          );
          if (openIdleDelete && event.sandboxStopHandoffDigest !== null) {
            if (openIdleDelete.occurrenceId === null || openIdleDelete.occurrenceId.length === 0) {
              return recordNonProof('missing_idle_delete_occurrence_id');
            }
            const handoffKey = openIdleDelete.occurrenceId;
            const stopOutcome: Exclude<DesiredStepOutcome, { readonly state: 'open' }> = {
              state: 'succeeded',
              imageDigest: null,
              settledAt: event.observedAt,
            };
            const nextHandoff: DesiredHandoffState = {
              state: 'pending',
              handoffKind: 'sandbox-runtime',
              originalKey: handoffKey,
              resultDigest: event.sandboxStopHandoffDigest,
            };
            const allocationTransitions: DesiredAllocationTransition[] =
              existing.allocationState === 'open' && existing.createRequestId
                ? [
                    {
                      createRequestId: existing.createRequestId,
                      nextState: 'released',
                      observedAt: event.observedAt,
                    },
                  ]
                : [];
            const nextObject: DesiredObjectRecordState = {
              ...existing,
              contactLevel: 2,
              stepOutcome: stopOutcome,
              allocationState:
                existing.allocationState === 'open' ? 'released' : existing.allocationState,
              handoff: nextHandoff,
              lastStatus: status,
              ...observedCoords,
              releaseProved: true,
              retainedExactStopProof: proof,
              settledAt: event.observedAt,
              forgottenAt: null,
              updatedAt: event.observedAt,
            };
            return {
              disposition: 'mutated',
              nextRevision: state.currentRevision,
              nextObject,
              stepTransitions: [],
              allocationTransitions,
              handoffsToStart: [
                {
                  objectId: state.objectId,
                  handoffKind: 'sandbox-runtime',
                  originalKey: handoffKey,
                  resultDigest: event.sandboxStopHandoffDigest,
                },
              ],
              waiterAnswers: [],
              refusalRecord: null,
              refusalError: null,
            };
          }
          if (event.awaitsAttachedStorageDelete) {
            const nextObject: DesiredObjectRecordState = {
              ...existing,
              contactLevel: 2,
              lastStatus: status,
              ...observedCoords,
              retainedExactStopProof: proof,
              updatedAt: event.observedAt,
            };
            return {
              disposition: 'mutated',
              nextRevision: state.currentRevision,
              nextObject,
              stepTransitions: [],
              allocationTransitions: [],
              handoffsToStart: [],
              waiterAnswers: [],
              refusalRecord: null,
              refusalError: null,
            };
          }
          const stopOutcome: Exclude<DesiredStepOutcome, { readonly state: 'open' }> = {
            state: 'succeeded',
            imageDigest: null,
            settledAt: event.observedAt,
          };
          const openBefore = existing.obligations.filter((o) => o.open);
          const { nextObligations, stepTransitions } = closeOpenObligations(
            existing.obligations,
            stopOutcome
          );
          const allocationTransitions: DesiredAllocationTransition[] =
            existing.allocationState === 'open' && existing.createRequestId
              ? [
                  {
                    createRequestId: existing.createRequestId,
                    nextState: 'released',
                    observedAt: event.observedAt,
                  },
                ]
              : [];
          const canForget = existing.handoff.state !== 'pending';
          const nextRevision = canForget ? state.currentRevision + 1 : state.currentRevision;
          const nextObject: DesiredObjectRecordState = {
            ...existing,
            want: canForget ? 'forget' : 'absent',
            desiredRevision: canForget ? nextRevision : existing.desiredRevision,
            contactLevel: 2,
            stepOutcome: stopOutcome,
            allocationState:
              existing.allocationState === 'open' ? 'released' : existing.allocationState,
            obligations: nextObligations,
            lastStatus: status,
            ...observedCoords,
            releaseProved: true,
            retainedExactStopProof: proof,
            settledAt: event.observedAt,
            forgottenAt: null,
            updatedAt: event.observedAt,
          };
          return {
            disposition: 'mutated',
            nextRevision,
            nextObject,
            stepTransitions,
            allocationTransitions,
            handoffsToStart: [],
            waiterAnswers: buildWaiterAnswers(
              state.objectId,
              nextRevision,
              openBefore,
              stopOutcome
            ),
            refusalRecord: null,
            refusalError: null,
          };
        }
        // epoch_replacement / operator_fence
        const fenceOutcome: Exclude<DesiredStepOutcome, { readonly state: 'open' }> = {
          state: 'unknown',
          reason: proof.kind,
          settledAt: event.observedAt,
        };
        const openBefore = existing.obligations.filter((o) => o.open);
        const { nextObligations, stepTransitions } = closeOpenObligations(
          existing.obligations,
          fenceOutcome
        );
        const allocationTransitions: DesiredAllocationTransition[] =
          existing.allocationState === 'open' && existing.createRequestId
            ? [
                {
                  createRequestId: existing.createRequestId,
                  nextState: 'released',
                  observedAt: event.observedAt,
                },
              ]
            : [];
        const canForget = existing.handoff.state !== 'pending';
        const nextRevision = canForget ? state.currentRevision + 1 : state.currentRevision;
        const nextObject: DesiredObjectRecordState = {
          ...existing,
          want: canForget ? 'forget' : 'absent',
          desiredRevision: canForget ? nextRevision : existing.desiredRevision,
          contactLevel: 2,
          stepOutcome: fenceOutcome,
          allocationState:
            existing.allocationState === 'open' ? 'released' : existing.allocationState,
          obligations: nextObligations,
          lastStatus: status,
          ...observedCoords,
          releaseProved: true,
          settledAt: event.observedAt,
          forgottenAt: null,
          updatedAt: event.observedAt,
        };
        return {
          disposition: 'mutated',
          nextRevision,
          nextObject,
          stepTransitions,
          allocationTransitions,
          handoffsToStart: [],
          waiterAnswers: buildWaiterAnswers(state.objectId, nextRevision, openBefore, fenceOutcome),
          refusalRecord: null,
          refusalError: null,
        };
      }

      if (status.phase === 'unknown') {
        const hasOpenAcquire = existing.obligations.some(
          (o) => o.kind === 'image-acquire' && o.open
        );
        const hasOpenRetirement = existing.obligations.some(
          (o) => o.kind === 'retirement-inspection' && o.open
        );
        if (state.kind === 'image' && hasOpenAcquire) {
          if (existing.contactLevel === 2 && stableEqual(existing.lastStatus, status)) {
            return noChangeOutput(state);
          }
          const nextObject: DesiredObjectRecordState = {
            ...existing,
            contactLevel: 2,
            lastStatus: status,
            ...observedCoords,
            updatedAt: event.observedAt,
          };
          return {
            disposition: 'mutated',
            nextRevision: state.currentRevision,
            nextObject,
            stepTransitions: [],
            allocationTransitions: [],
            handoffsToStart: [],
            waiterAnswers: [],
            refusalRecord: null,
            refusalError: null,
          };
        }
        if (state.kind === 'sandbox') {
          if (existing.contactLevel === 2 && stableEqual(existing.lastStatus, status)) {
            return noChangeOutput(state);
          }
          const nextObject: DesiredObjectRecordState = {
            ...existing,
            contactLevel: 2,
            lastStatus: status,
            ...observedCoords,
            releaseProved: false,
            updatedAt: event.observedAt,
          };
          return {
            disposition: 'mutated',
            nextRevision: state.currentRevision,
            nextObject,
            stepTransitions: [],
            allocationTransitions: [],
            handoffsToStart: [],
            waiterAnswers: [],
            refusalRecord: null,
            refusalError: null,
          };
        }
        const unknownOutcome: Exclude<DesiredStepOutcome, { readonly state: 'open' }> = {
          state: 'unknown',
          reason:
            typeof status.what === 'string' && status.what.length > 0 ? status.what : 'unknown',
          settledAt: event.observedAt,
        };
        if (state.kind === 'storage' && hasOpenRetirement) {
          const { nextObligations, stepTransitions } = closeOpenObligations(
            existing.obligations,
            unknownOutcome
          );
          const nextRevision =
            existing.want === 'run' ? state.currentRevision + 1 : state.currentRevision;
          const nextObject: DesiredObjectRecordState = {
            ...existing,
            want: 'absent',
            desiredRevision: existing.want === 'run' ? nextRevision : existing.desiredRevision,
            contactLevel: 2,
            stepOutcome: unknownOutcome,
            obligations: nextObligations,
            lastStatus: status,
            ...observedCoords,
            releaseProved: false,
            settledAt: event.observedAt,
            forgottenAt: null,
            updatedAt: event.observedAt,
          };
          return {
            disposition: 'mutated',
            nextRevision,
            nextObject,
            stepTransitions,
            allocationTransitions: [],
            handoffsToStart: [],
            waiterAnswers: [],
            refusalRecord: null,
            refusalError: null,
          };
        }
        // B-2 (Q2 / R8): `unknown` NEVER discharges to `forget`; hold at `want: 'absent'` until release proof.
        const openBefore = existing.obligations.filter((o) => o.open);
        const { nextObligations, stepTransitions } = closeOpenObligations(
          existing.obligations,
          unknownOutcome
        );
        const nextRevision =
          existing.want === 'run' ? state.currentRevision + 1 : state.currentRevision;
        const nextObject: DesiredObjectRecordState = {
          ...existing,
          want: 'absent',
          desiredRevision: existing.want === 'run' ? nextRevision : existing.desiredRevision,
          contactLevel: 2,
          stepOutcome: unknownOutcome,
          obligations: nextObligations,
          lastStatus: status,
          ...observedCoords,
          releaseProved: false,
          settledAt: event.observedAt,
          forgottenAt: null,
          updatedAt: event.observedAt,
        };
        return {
          disposition: 'mutated',
          nextRevision,
          nextObject,
          stepTransitions,
          allocationTransitions: [],
          handoffsToStart: [],
          waiterAnswers: buildWaiterAnswers(
            state.objectId,
            nextRevision,
            openBefore,
            unknownOutcome
          ),
          refusalRecord: null,
          refusalError: null,
        };
      }

      if (status.phase === 'succeeded') {
        const normalNonWithdrawn = existing.want === 'run';
        if (state.kind === 'image') {
          const resultObj =
            'result' in status && isPlainObject(status.result) ? status.result : null;
          const digest =
            resultObj && typeof resultObj.digest === 'string' ? resultObj.digest : null;
          if (!digest || !VALID_SHA256_DIGEST.test(digest)) {
            return recordContradictoryFinal('invalid_image_digest', 'image.result.digest', null);
          }
          const successOutcome: Exclude<DesiredStepOutcome, { readonly state: 'open' }> = {
            state: 'succeeded',
            imageDigest: digest,
            settledAt: event.observedAt,
          };
          const openBefore = existing.obligations.filter((o) => o.open);
          const { nextObligations, stepTransitions } = closeOpenObligations(
            existing.obligations,
            successOutcome
          );
          if (event.requiresPreparedImageHandoff) {
            const handoff: DesiredHandoffState = {
              state: 'pending',
              handoffKind: 'image-prepared',
              originalKey: state.objectId,
              resultDigest: digest,
            };
            const nextObject: DesiredObjectRecordState = {
              ...existing,
              contactLevel: 2,
              stepOutcome: successOutcome,
              handoff,
              obligations: nextObligations,
              lastStatus: status,
              ...observedCoords,
              // B-F5: normal success is NEVER a durable release proof; if withdrawn before completion,
              // an independent release proof is required.
              releaseProved: false,
              settledAt: event.observedAt,
              forgottenAt: null,
              updatedAt: event.observedAt,
            };
            return {
              disposition: 'mutated',
              nextRevision: state.currentRevision,
              nextObject,
              stepTransitions,
              allocationTransitions: [],
              handoffsToStart: [
                {
                  objectId: state.objectId,
                  handoffKind: 'image-prepared',
                  originalKey: state.objectId,
                  resultDigest: digest,
                },
              ],
              waiterAnswers: [],
              refusalRecord: null,
              refusalError: null,
            };
          }
          const nextRevision = normalNonWithdrawn
            ? state.currentRevision + 1
            : state.currentRevision;
          const nextObject: DesiredObjectRecordState = {
            ...existing,
            want: normalNonWithdrawn ? 'forget' : existing.want,
            desiredRevision: normalNonWithdrawn ? nextRevision : existing.desiredRevision,
            contactLevel: 2,
            stepOutcome: successOutcome,
            obligations: nextObligations,
            lastStatus: status,
            ...observedCoords,
            releaseProved: false,
            settledAt: event.observedAt,
            forgottenAt: null,
            updatedAt: event.observedAt,
          };
          return {
            disposition: 'mutated',
            nextRevision,
            nextObject,
            stepTransitions,
            allocationTransitions: [],
            handoffsToStart: [],
            waiterAnswers: buildWaiterAnswers(
              state.objectId,
              nextRevision,
              openBefore,
              successOutcome
            ),
            refusalRecord: null,
            refusalError: null,
          };
        }

        if (state.kind === 'transfer') {
          const resultObj =
            'result' in status && isPlainObject(status.result) ? status.result : null;
          if (
            resultObj &&
            resultObj.state === 'exported' &&
            (typeof resultObj.sha256 !== 'string' || !VALID_SHA256_DIGEST.test(resultObj.sha256))
          ) {
            return recordContradictoryFinal(
              'invalid_transfer_sha256',
              'transfer.result.sha256',
              null
            );
          }
        }

        if (state.kind === 'storage' && existing.spec.operation === 'inspect') {
          const resultObj = 'result' in status ? status.result : null;
          if (!isValidStorageInspectResult(resultObj)) {
            return recordContradictoryFinal(
              'invalid_storage_inspect_result',
              'storage.result',
              null
            );
          }
        }

        const successOutcome: Exclude<DesiredStepOutcome, { readonly state: 'open' }> = {
          state: 'succeeded',
          imageDigest: null,
          settledAt: event.observedAt,
        };
        const openBefore = existing.obligations.filter((o) => o.open);
        const { nextObligations, stepTransitions } = closeOpenObligations(
          existing.obligations,
          successOutcome
        );
        if (state.kind === 'sandbox') {
          const allocationTransitions: DesiredAllocationTransition[] =
            existing.allocationState === 'open' && existing.createRequestId
              ? [
                  {
                    createRequestId: existing.createRequestId,
                    nextState: 'settled-ready',
                    observedAt: event.observedAt,
                  },
                ]
              : [];
          const nextObject: DesiredObjectRecordState = {
            ...existing,
            contactLevel: 2,
            stepOutcome: successOutcome,
            allocationState:
              existing.allocationState === 'open' ? 'settled-ready' : existing.allocationState,
            obligations: nextObligations,
            lastStatus: status,
            ...observedCoords,
            releaseProved: false,
            settledAt: event.observedAt,
            forgottenAt: null,
            updatedAt: event.observedAt,
          };
          return {
            disposition: 'mutated',
            nextRevision: state.currentRevision,
            nextObject,
            stepTransitions,
            allocationTransitions,
            handoffsToStart: [],
            waiterAnswers: buildWaiterAnswers(
              state.objectId,
              state.currentRevision,
              openBefore,
              successOutcome
            ),
            refusalRecord: null,
            refusalError: null,
          };
        }

        const nextRevision = normalNonWithdrawn ? state.currentRevision + 1 : state.currentRevision;
        const nextObject: DesiredObjectRecordState = {
          ...existing,
          want: normalNonWithdrawn ? 'forget' : existing.want,
          desiredRevision: normalNonWithdrawn ? nextRevision : existing.desiredRevision,
          contactLevel: 2,
          stepOutcome: successOutcome,
          obligations: nextObligations,
          lastStatus: status,
          ...observedCoords,
          releaseProved: false,
          settledAt: event.observedAt,
          forgottenAt: null,
          updatedAt: event.observedAt,
        };
        return {
          disposition: 'mutated',
          nextRevision,
          nextObject,
          stepTransitions,
          allocationTransitions: [],
          handoffsToStart: [],
          waiterAnswers: buildWaiterAnswers(
            state.objectId,
            nextRevision,
            openBefore,
            successOutcome
          ),
          refusalRecord: null,
          refusalError: null,
        };
      }

      if (status.phase === 'failed') {
        const failOutcome: Exclude<DesiredStepOutcome, { readonly state: 'open' }> = {
          state: 'failed',
          owner: 'host',
          reason:
            'cause' in status && typeof status.cause === 'string' ? status.cause : 'effect_failed',
          failedCheck: null,
          settledAt: event.observedAt,
        };
        const openBefore = existing.obligations.filter((o) => o.open);
        const { nextObligations, stepTransitions } = closeOpenObligations(
          existing.obligations,
          failOutcome
        );
        const allocationTransitions: DesiredAllocationTransition[] =
          existing.allocationState === 'open' && existing.createRequestId
            ? [
                {
                  createRequestId: existing.createRequestId,
                  nextState: 'closed-failed',
                  observedAt: event.observedAt,
                },
              ]
            : [];
        const nextRevision =
          existing.want === 'run' ? state.currentRevision + 1 : state.currentRevision;
        // B-2 (Q3 / R8): Failed prepared image produces its failure handoff, locks `stepOutcome = failed`,
        // sets `want = 'absent'`, and NEVER sets `releaseProved = true` (even after handoff completes).
        const startImageFailureHandoff =
          state.kind === 'image' && event.requiresPreparedImageHandoff;
        const nextHandoff: DesiredHandoffState = startImageFailureHandoff
          ? {
              state: 'pending',
              handoffKind: 'image-prepared',
              originalKey: state.objectId,
              resultDigest: 'failure:effect_failed',
            }
          : existing.handoff;
        const nextObject: DesiredObjectRecordState = {
          ...existing,
          want: 'absent',
          desiredRevision: existing.want === 'run' ? nextRevision : existing.desiredRevision,
          contactLevel: 2,
          stepOutcome: failOutcome,
          handoff: nextHandoff,
          allocationState:
            existing.allocationState === 'open' ? 'closed-failed' : existing.allocationState,
          obligations: nextObligations,
          lastStatus: status,
          ...observedCoords,
          releaseProved: false,
          settledAt: event.observedAt,
          forgottenAt: null,
          updatedAt: event.observedAt,
        };
        return {
          disposition: 'mutated',
          nextRevision,
          nextObject,
          stepTransitions,
          allocationTransitions,
          handoffsToStart: startImageFailureHandoff
            ? [
                {
                  objectId: state.objectId,
                  handoffKind: 'image-prepared',
                  originalKey: state.objectId,
                  resultDigest: 'failure:effect_failed',
                },
              ]
            : [],
          waiterAnswers: startImageFailureHandoff
            ? []
            : buildWaiterAnswers(state.objectId, nextRevision, openBefore, failOutcome),
          refusalRecord: null,
          refusalError: null,
        };
      }

      // Progress status (`queued`, `attempting`, `releasing`, `running`, etc.): S9 no-change if identical.
      if (existing.contactLevel === 2 && stableEqual(existing.lastStatus, status)) {
        return noChangeOutput(state);
      }
      const nextObject: DesiredObjectRecordState = {
        ...existing,
        contactLevel: 2,
        lastStatus: status,
        ...observedCoords,
        updatedAt: event.observedAt,
      };
      return {
        disposition: 'mutated',
        nextRevision: state.currentRevision,
        nextObject,
        stepTransitions: [],
        allocationTransitions: [],
        handoffsToStart: [],
        waiterAnswers: [],
        refusalRecord: null,
        refusalError: null,
      };
    }
  }
}
