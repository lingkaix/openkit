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
      readonly imageDigest?: string | undefined;
      readonly settledAt: string;
    }
  | {
      readonly state: 'failed';
      readonly owner: 'core' | 'host';
      readonly reason: string;
      readonly failedCheck?: string | undefined;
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
  readonly incarnationId: string | null;
  readonly createRequestId: string | null;
  readonly stepOutcome: DesiredStepOutcome;
  readonly handoff: DesiredHandoffState;
  readonly allocationState: DesiredAllocationState;
  readonly obligations: readonly DesiredBoundObligation[];
  readonly lastStatus: HostObjectStatus | null;
  readonly releaseProved?: boolean | undefined;
  readonly retainedExactStopProof?: Readonly<Record<string, unknown>> | null | undefined;
  readonly lastObservedEpoch?: string | null | undefined;
  readonly lastObservedSeq?: number | null | undefined;
  readonly lastObservedAttempt?: number | null | undefined;
  /** B-2: Desired-set revision at which `want === 'forget'` was actually sent to the Host in a committed Sync reply. */
  readonly forgetSentRevision?: number | null | undefined;
  readonly lastSentRevision?: number | null | undefined;
  /** B-1: Complete durable settlement metadata computed solely by `decideDesiredObjectTransition`. */
  readonly settlementMeta?: Readonly<Record<string, unknown>> | null | undefined;
  readonly refusalRecords: readonly DesiredRefusalRecord[];
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly settledAt: string | null;
  readonly forgottenAt: string | null;
}

/** Input state to the single pure desired-object decide step (B-P1, FW table-driven test target). */
export interface DesiredObjectDecisionState {
  readonly targetId: string;
  readonly objectId: string;
  readonly kind: DesiredObjectKind;
  readonly currentRevision: number;
  readonly existing: DesiredObjectRecordState | null;
  readonly authoritativeReady: DesiredAuthoritativeReadyContext | null;
}

/**
 * Closed event union covering EVERY change reason for a desired object (B-P1..B-P5).
 * Every caller entry builds one frozen event and invokes `decideDesiredObjectTransition` inside the writer tx.
 */
export type DesiredObjectDecideEvent =
  | {
      readonly kind: 'admit';
      readonly originalKey: CoreWriteOriginalKey;
      readonly inputDigest: string;
      readonly spec: Readonly<Record<string, unknown>>;
      readonly specDigest: string;
      readonly initialWant?: DesiredObjectWant | undefined;
      readonly originEpochId?: string | null | undefined;
      readonly incarnationId?: string | null | undefined;
      readonly createRequestId?: string | null | undefined;
      readonly pinnedReady: DesiredAuthoritativeReadyContext | null;
      readonly initialObligations: readonly DesiredBoundObligation[];
      readonly admitAllocation: boolean;
      readonly initialSettlementMeta?: Readonly<Record<string, unknown>> | null | undefined;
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
      readonly explicitObligation?: DesiredBoundObligation | null | undefined;
      readonly settlementMetaPatch?: Readonly<Record<string, unknown>> | null | undefined;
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
      readonly status: HostObjectStatus | null;
      readonly requiresPreparedImageHandoff: boolean;
      readonly acquisitionDecisionDigest?: string | undefined;
      readonly awaitsAttachedStorageDelete?: boolean | undefined;
      readonly sandboxStopHandoffDigest?: string | undefined;
      readonly sandboxStopHandoffProjection?: Readonly<Record<string, unknown>> | undefined;
      readonly observer?: Readonly<Record<string, unknown>> | null | undefined;
      readonly sanitizedStorageResult?: Readonly<Record<string, unknown>> | undefined;
      readonly refusalEpoch?: string | null | undefined;
      readonly epochReplacementFenceVerified?: boolean | undefined;
      readonly operatorFenceAttestationVerified?: boolean | undefined;
      readonly contradictoryFinal?:
        | {
            readonly reason: string;
            readonly failedCheck: string;
            readonly adjudicatedStatus: HostObjectStatus;
          }
        | undefined;
      readonly observedAt: string;
    }
  | {
      readonly kind: 'sync-emit';
      readonly syncEpoch: string;
      readonly syncSeq: number;
      /** Revision of the committed Sync response carrying this object (B-2: records sent Forget revision). */
      readonly sentRevision?: number | undefined;
      readonly observedAt: string;
    }
  | {
      readonly kind: 'complete-handoff';
      readonly originalKey: CoreWriteOriginalKey;
      readonly inputDigest: string;
      readonly handoffKind: DesiredHandoffKind;
      readonly handoffOriginalKey: string;
      readonly resultDigest: string;
      readonly receiverDecision: 'committed' | 'refused';
      readonly refusalReason?: string | undefined;
      readonly observedAt: string;
    }
  | {
      readonly kind: 'record-staged-transfer';
      readonly originalKey: CoreWriteOriginalKey;
      readonly inputDigest: string;
      readonly pinnedReady: DesiredAuthoritativeReadyContext | null;
      readonly settlementMetaPatch?: Readonly<Record<string, unknown>> | null | undefined;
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
  readonly observer?: Readonly<Record<string, unknown>> | null | undefined;
  readonly sanitizedStorageResult?: Readonly<Record<string, unknown>> | undefined;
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
  readonly acquisitionDecisionDigest?: string | undefined;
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
  readonly refusalError?:
    | {
        readonly code: DesiredDecideRefusalCode;
        readonly reason: string;
      }
    | undefined;
}

type RawDesiredObjectDecideOutput = Omit<
  DesiredObjectDecideOutput,
  'persistenceOp' | 'handoffsToStart' | 'handoffsToComplete'
> & {
  readonly handoffsToStart: readonly Omit<DesiredHandoffStart, 'projection'>[];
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

function computeSettlementMeta(
  baseMeta: Readonly<Record<string, unknown>> | null | undefined,
  patch: Readonly<Record<string, unknown>> | null | undefined,
  nextObject: DesiredObjectRecordState,
  refusalEpoch: string | null,
  acquisitionDecisionDigest?: string | undefined
): Record<string, unknown> | null {
  const next: Record<string, unknown> = baseMeta ? { ...baseMeta } : {};
  if (patch) {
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
  if (nextObject.retainedExactStopProof) {
    next.retainedExactStopProof = nextObject.retainedExactStopProof;
  }
  if (typeof nextObject.forgetSentRevision === 'number') {
    next.forgetSentRevision = nextObject.forgetSentRevision;
  }
  if (typeof nextObject.lastSentRevision === 'number') {
    next.lastSentRevision = nextObject.lastSentRevision;
  }
  if (nextObject.handoff.state === 'pending') {
    const prevPending = isPlainObject(baseMeta?.pendingNativeHandoff)
      ? baseMeta.pendingNativeHandoff
      : null;
    const digest =
      acquisitionDecisionDigest ??
      (typeof prevPending?.acquisitionDecisionDigest === 'string'
        ? prevPending.acquisitionDecisionDigest
        : undefined);
    next.pendingNativeHandoff = {
      handoffKind: nextObject.handoff.handoffKind,
      originalKey: nextObject.handoff.originalKey,
      resultDigest: nextObject.handoff.resultDigest,
      ...(digest !== undefined ? { acquisitionDecisionDigest: digest } : {}),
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
    const existingList = Array.isArray(baseMeta?.refusedEvidence)
      ? (baseMeta.refusedEvidence as Array<{
          readonly seq?: unknown;
          readonly epoch?: unknown;
          readonly reason?: unknown;
        }>)
      : [];
    const latest = nextObject.refusalRecords[nextObject.refusalRecords.length - 1]!;
    const epoch = refusalEpoch ?? nextObject.originEpochId;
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
    };
  }
  const baseMeta =
    event.kind === 'admit' ? event.initialSettlementMeta : state.existing?.settlementMeta;
  const patch =
    event.kind === 'withdraw' || event.kind === 'record-staged-transfer'
      ? event.settlementMetaPatch
      : undefined;
  const refusalEpoch =
    event.kind === 'sync-report'
      ? (event.refusalEpoch ?? raw.nextObject.originEpochId)
      : raw.nextObject.originEpochId || null;
  const acquisitionDecisionDigest =
    event.kind === 'sync-report' ? event.acquisitionDecisionDigest : undefined;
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
    event.kind === 'sync-report' &&
    (event.observer !== undefined || event.sanitizedStorageResult !== undefined)
      ? raw.stepTransitions.map((transition) => ({
          ...transition,
          ...(event.observer !== undefined ? { observer: event.observer } : {}),
          ...(event.sanitizedStorageResult !== undefined
            ? { sanitizedStorageResult: event.sanitizedStorageResult }
            : {}),
        }))
      : [...raw.stepTransitions];
  const metaRecord = settlementMeta ?? {};
  const handoffsToStart: DesiredHandoffStart[] = raw.handoffsToStart.map((handoff) => {
    const projection: Record<string, unknown> =
      handoff.handoffKind === 'image-prepared'
        ? {
            operation: metaRecord.operation ?? null,
            authoredArtifactId: metaRecord.authoredArtifactId ?? null,
            authoredArtifactVersion: metaRecord.authoredArtifactVersion ?? null,
            authoredContentDigest: metaRecord.authoredContentDigest ?? null,
            inputDigest: metaRecord.inputDigest ?? null,
            requestId: handoff.originalKey,
            resultDigest: handoff.resultDigest,
            ...(metaRecord.originalExecutionRef !== undefined
              ? { originalExecutionRef: metaRecord.originalExecutionRef }
              : {}),
            ...(acquisitionDecisionDigest !== undefined ? { acquisitionDecisionDigest } : {}),
          }
        : handoff.handoffKind === 'sandbox-runtime' &&
            event.kind === 'sync-report' &&
            event.sandboxStopHandoffProjection
          ? { ...event.sandboxStopHandoffProjection }
          : {
              originalKey: handoff.originalKey,
              resultDigest: handoff.resultDigest,
            };
    return {
      ...handoff,
      ...(handoff.handoffKind === 'image-prepared' && acquisitionDecisionDigest !== undefined
        ? { acquisitionDecisionDigest }
        : {}),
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

function verifyAuthoritativeReadyPin(
  state: DesiredObjectDecisionState,
  pinnedReady: DesiredAuthoritativeReadyContext | null
): RawDesiredObjectDecideOutput | null {
  if (!state.authoritativeReady || !pinnedReady) {
    return refusedOutput(
      state,
      'missing_authoritative_epoch',
      'Admitting or updating a Run desired object requires both authoritative Ready facts and a pinned Ready session.'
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
  switch (event.kind) {
    case 'admit': {
      const initialWant = event.initialWant ?? 'run';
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
      const resolvedOriginEpoch =
        event.originEpochId ?? state.authoritativeReady?.physicalEpoch ?? '';
      if (state.kind === 'sandbox') {
        if (!event.incarnationId || !event.createRequestId) {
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
        incarnationId: event.incarnationId ?? null,
        createRequestId: event.createRequestId ?? null,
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
        event.sentRevision !== undefined &&
        (!Number.isSafeInteger(event.sentRevision) || event.sentRevision < existing.desiredRevision)
      ) {
        return refusedOutput(
          state,
          'stale_sent_revision',
          `Sync emission revision ${String(event.sentRevision)} is older than desiredRevision ${existing.desiredRevision}.`
        );
      }
      const nextContactLevel: DesiredContactLevel =
        existing.contactLevel === 0 ? 1 : existing.contactLevel;
      const shouldRecordForgetSent =
        existing.want === 'forget' &&
        existing.forgottenAt === null &&
        event.sentRevision !== undefined &&
        (typeof existing.forgetSentRevision !== 'number' ||
          existing.forgetSentRevision < existing.desiredRevision);
      const shouldRecordLastSent =
        event.sentRevision !== undefined &&
        (typeof existing.lastSentRevision !== 'number' ||
          existing.lastSentRevision < existing.desiredRevision);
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
        ...(nextForgetSentRevision !== undefined
          ? { forgetSentRevision: nextForgetSentRevision }
          : {}),
        ...(nextLastSentRevision !== undefined ? { lastSentRevision: nextLastSentRevision } : {}),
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
      if (
        event.explicitObligation &&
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
        event.explicitObligation &&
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
          settledAt: existing.settledAt ?? event.observedAt,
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
        };
      }

      const hasMetaChange =
        event.settlementMetaPatch !== undefined &&
        event.settlementMetaPatch !== null &&
        Object.entries(event.settlementMetaPatch).some(
          ([key, value]) =>
            value !== undefined && !stableEqual(existing.settlementMeta?.[key], value)
        );
      if (
        existing.want === 'absent' &&
        mergedObligations.length === existing.obligations.length &&
        !hasMetaChange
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
        const refusalRecord: DesiredRefusalRecord = {
          objectId: state.objectId,
          seq: 0,
          disposition: 'non-proof',
          reason: event.refusalReason ?? 'handoff_refused',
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
      if (existing.want === 'forget') {
        return noChangeOutput(state);
      }
      const hasMetaChange =
        event.settlementMetaPatch !== undefined &&
        event.settlementMetaPatch !== null &&
        Object.entries(event.settlementMetaPatch).some(
          ([key, value]) =>
            value !== undefined && !stableEqual(existing.settlementMeta?.[key], value)
        );
      if (!hasMetaChange) {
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
        settledAt: existing.settledAt ?? event.observedAt,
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
      };
    }

    case 'sync-report': {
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
        };
      };

      const recordContradictoryFinal = (
        reason: string,
        failedCheck: string,
        adjudicatedStatus?: HostObjectStatus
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
          ...(adjudicatedStatus ? { lastStatus: adjudicatedStatus, ...observedCoords } : {}),
          releaseProved: false,
          refusalRecords: [...existing.refusalRecords, refusalRecord],
          settledAt: existing.settledAt ?? event.observedAt,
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
            existing.lastSentRevision === null ||
            (typeof existing.lastSentRevision === 'number' &&
              existing.lastSentRevision < existing.desiredRevision)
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
            proof.sandboxId !== (existing.spec.sandboxId ?? existing.incarnationId) ||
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
            event.sandboxStopHandoffDigest
          ) {
            const handoffKey = openIdleDelete.occurrenceId ?? state.objectId;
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
          };
        }
        if (proof.kind === 'exact_stop') {
          const openIdleDelete = existing.obligations.find(
            (o) => o.kind === 'idle-delete' && o.open
          );
          if (openIdleDelete && event.sandboxStopHandoffDigest) {
            const handoffKey = openIdleDelete.occurrenceId ?? state.objectId;
            const stopOutcome: Exclude<DesiredStepOutcome, { readonly state: 'open' }> = {
              state: 'succeeded',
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
            };
          }
          const stopOutcome: Exclude<DesiredStepOutcome, { readonly state: 'open' }> = {
            state: 'succeeded',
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
            return recordContradictoryFinal('invalid_image_digest', 'image.result.digest');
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
            return recordContradictoryFinal('invalid_transfer_sha256', 'transfer.result.sha256');
          }
        }

        if (state.kind === 'storage' && existing.spec.operation === 'inspect') {
          const resultObj = 'result' in status ? status.result : null;
          if (!isValidStorageInspectResult(resultObj)) {
            return recordContradictoryFinal('invalid_storage_inspect_result', 'storage.result');
          }
        }

        const successOutcome: Exclude<DesiredStepOutcome, { readonly state: 'open' }> = {
          state: 'succeeded',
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
        };
      }

      if (status.phase === 'failed') {
        const failOutcome: Exclude<DesiredStepOutcome, { readonly state: 'open' }> = {
          state: 'failed',
          owner: 'host',
          reason:
            'cause' in status && typeof status.cause === 'string' ? status.cause : 'effect_failed',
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
      };
    }
  }
}
