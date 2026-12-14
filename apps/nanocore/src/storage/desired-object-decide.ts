import type { HostObjectStatus } from '@openkit/worker-protocol';
import type { CoreWriteOriginalKey } from './core-write-original-key.js';
import type {
  CoreWriteReceiptDisposition,
  CoreWriteReceiptLookupResult,
} from './core-write-receipts.js';

/** Closed set of Core desired Host object kinds (B-P1..B-P5). */
export type DesiredObjectKind = 'image' | 'sandbox' | 'storage' | 'transfer';

/** Monotonic desired-object want lattice (`run -> absent -> forget`; `run -> forget` iff `contactLevel === 0`). */
export type DesiredObjectWant = 'run' | 'absent' | 'forget';

/** Monotonic exposure level (`0` = never emitted, `1` = emitted in committed Sync, `2` = Host reported). */
export type DesiredContactLevel = 0 | 1 | 2;

/** Cross-database handoff kinds started strictly from a committed Core decision (B-P5). */
export type DesiredHandoffKind = 'image-prepared' | 'sandbox-runtime' | 'storage-binding';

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
export type DesiredAllocationState =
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
export interface DesiredRefusalRecord {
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
  readonly existingReceipt: CoreWriteReceiptLookupResult;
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
      readonly incarnationId?: string | null | undefined;
      readonly createRequestId?: string | null | undefined;
      readonly pinnedReady: DesiredAuthoritativeReadyContext | null;
      readonly initialObligations: readonly DesiredBoundObligation[];
      readonly admitAllocation: boolean;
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
      readonly observedAt: string;
    }
  | {
      readonly kind: 'sync-emit';
      readonly syncEpoch: string;
      readonly syncSeq: number;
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
}

/** Bound Sandbox allocation transition emitted by the decide step for same-tx persistence (B-P1, B-P3). */
export interface DesiredAllocationTransition {
  readonly createRequestId: string;
  readonly nextState: Exclude<DesiredAllocationState, 'none' | 'open'>;
  readonly observedAt: string;
}

/** Deciding receipt row to persist in `idempotency_requests` in the same tx (B-P4, SUP-W1-RECEIPTS-1214). */
export interface DesiredReceiptMutation {
  readonly originalKey: CoreWriteOriginalKey;
  readonly inputDigest: string;
  readonly disposition: CoreWriteReceiptDisposition;
  readonly revision: number;
}

/** Downstream cross-store handoff to start ONLY after the Core transaction commits (B-P5). */
export interface DesiredHandoffStart {
  readonly objectId: string;
  readonly handoffKind: DesiredHandoffKind;
  readonly originalKey: string;
  readonly resultDigest: string;
}

/** Post-commit waiter answer delivered strictly from committed results, never from `lastStatus` or Main SQLite (B-P5). */
export interface DesiredWaiterAnswer {
  readonly objectId: string;
  readonly obligationId: string | null;
  readonly outcome: Exclude<DesiredStepOutcome, { readonly state: 'open' }>;
  readonly revision: number;
}

/** Closed domain refusal codes returned when an event cannot legally be admitted or applied. */
export type DesiredDecideRefusalCode =
  | 'missing_authoritative_epoch'
  | 'epoch_mismatch'
  | 'connection_mismatch'
  | 'spec_digest_mismatch'
  | 'input_digest_conflict'
  | 'missing_occurrence_id'
  | 'object_not_found'
  | 'already_forgotten'
  | 'handoff_mismatch';

/** Complete deterministic output of one call to `decideDesiredObjectTransition` (B-P1..B-P5). */
export interface DesiredObjectDecideOutput {
  readonly disposition: 'mutated' | 'no-change' | 'exact-replay' | 'refused';
  readonly nextRevision: number;
  readonly nextObject: DesiredObjectRecordState | null;
  readonly stepTransitions: readonly DesiredStepTransition[];
  readonly allocationTransitions: readonly DesiredAllocationTransition[];
  readonly receiptsToRecord: readonly DesiredReceiptMutation[];
  readonly handoffsToStart: readonly DesiredHandoffStart[];
  readonly waiterAnswers: readonly DesiredWaiterAnswer[];
  readonly refusalRecord: DesiredRefusalRecord | null;
  readonly refusalError?:
    | {
        readonly code: DesiredDecideRefusalCode;
        readonly reason: string;
      }
    | undefined;
}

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
    nextRevision: state.currentRevision,
    nextObject: state.existing,
    stepTransitions: [],
    allocationTransitions: [],
    receiptsToRecord: [],
    handoffsToStart: [],
    waiterAnswers: [],
    refusalRecord: null,
    refusalError: { code, reason },
  };
}

function noChangeOutput(state: DesiredObjectDecisionState): DesiredObjectDecideOutput {
  return {
    disposition: 'no-change',
    nextRevision: state.currentRevision,
    nextObject: state.existing,
    stepTransitions: [],
    allocationTransitions: [],
    receiptsToRecord: [],
    handoffsToStart: [],
    waiterAnswers: [],
    refusalRecord: null,
  };
}

function exactReplayOutput(state: DesiredObjectDecisionState): DesiredObjectDecideOutput {
  return {
    disposition: 'exact-replay',
    nextRevision: state.currentRevision,
    nextObject: state.existing,
    stepTransitions: [],
    allocationTransitions: [],
    receiptsToRecord: [],
    handoffsToStart: [],
    waiterAnswers: [],
    refusalRecord: null,
  };
}

function makeReceiptMutation(
  event: Exclude<DesiredObjectDecideEvent, { readonly kind: 'sync-emit' }>,
  revision: number,
  disposition: CoreWriteReceiptDisposition = 'product-committed'
): DesiredReceiptMutation {
  return {
    originalKey: event.originalKey,
    inputDigest: event.inputDigest,
    disposition,
    revision,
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

/**
 * Single pure, deterministic, zero-I/O desired-object decide step (B-P1, FW table-driven test target).
 * Every change reason builds a frozen `DesiredObjectDecideEvent` and calls this function inside the
 * Core writer transaction.
 */
export function decideDesiredObjectTransition(
  state: DesiredObjectDecisionState,
  event: DesiredObjectDecideEvent
): DesiredObjectDecideOutput {
  // I6: Keyed events check existing receipt identity/digest independently of mutable row contents.
  if (event.kind !== 'sync-emit') {
    if (state.existingReceipt.status === 'input-conflict') {
      return refusedOutput(
        state,
        'input_digest_conflict',
        `Original key ${event.originalKey.key} already committed with a different input digest.`
      );
    }
    if (state.existingReceipt.status === 'match') {
      return exactReplayOutput(state);
    }
  }

  switch (event.kind) {
    case 'admit': {
      if (state.existing !== null) {
        if (state.existing.specDigest !== event.specDigest) {
          return refusedOutput(
            state,
            'spec_digest_mismatch',
            `Desired object ${state.objectId} already exists with a different spec digest.`
          );
        }
        return noChangeOutput(state);
      }
      if (!state.authoritativeReady || !event.pinnedReady) {
        return refusedOutput(
          state,
          'missing_authoritative_epoch',
          'Admitting a desired object requires an authoritative Ready physical Epoch.'
        );
      }
      if (
        event.pinnedReady.targetId !== state.targetId ||
        state.authoritativeReady.targetId !== state.targetId ||
        event.pinnedReady.connectionId !== state.authoritativeReady.connectionId ||
        event.pinnedReady.connectionGeneration !== state.authoritativeReady.connectionGeneration ||
        event.pinnedReady.deploymentId !== state.authoritativeReady.deploymentId ||
        event.pinnedReady.identityId !== state.authoritativeReady.identityId ||
        event.pinnedReady.receiptStoreId !== state.authoritativeReady.receiptStoreId
      ) {
        return refusedOutput(
          state,
          'connection_mismatch',
          'Pinned Ready context does not match the current authoritative Ready session.'
        );
      }
      if (event.pinnedReady.physicalEpoch !== state.authoritativeReady.physicalEpoch) {
        return refusedOutput(
          state,
          'epoch_mismatch',
          `Pinned physicalEpoch ${event.pinnedReady.physicalEpoch} disagrees with authoritative Epoch ${state.authoritativeReady.physicalEpoch}.`
        );
      }
      if (state.kind === 'sandbox') {
        if (!event.incarnationId || !event.createRequestId) {
          return refusedOutput(
            state,
            'missing_occurrence_id',
            'Sandbox admission requires incarnationId and createRequestId.'
          );
        }
        if (
          typeof event.spec.originPhysicalEpoch === 'string' &&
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
        want: 'run',
        spec: event.spec,
        specDigest: event.specDigest,
        desiredRevision: nextRevision,
        contactLevel: 0,
        originEpochId: state.authoritativeReady.physicalEpoch,
        incarnationId: event.incarnationId ?? null,
        createRequestId: event.createRequestId ?? null,
        stepOutcome: { state: 'open' },
        handoff: { state: 'none' },
        allocationState: event.admitAllocation ? 'open' : 'none',
        obligations: event.initialObligations.map((obligation) => ({ ...obligation })),
        lastStatus: null,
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
        receiptsToRecord: [makeReceiptMutation(event, nextRevision)],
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
      if (existing.contactLevel >= 1) {
        return noChangeOutput(state);
      }
      const nextObject: DesiredObjectRecordState = {
        ...existing,
        contactLevel: 1,
        updatedAt: event.observedAt,
      };
      return {
        disposition: 'mutated',
        nextRevision: state.currentRevision,
        nextObject,
        stepTransitions: [],
        allocationTransitions: [],
        receiptsToRecord: [],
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
          updatedAt: event.observedAt,
          settledAt: existing.settledAt ?? event.observedAt,
          forgottenAt: event.observedAt,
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
          receiptsToRecord: [makeReceiptMutation(event, nextRevision)],
          handoffsToStart: [],
          waiterAnswers,
          refusalRecord: null,
        };
      }

      if (existing.want === 'absent' && mergedObligations.length === existing.obligations.length) {
        return noChangeOutput(state);
      }

      // Exposed withdrawal (`contactLevel >= 1`): advance `want -> 'absent'`, bump revision, keep duties OPEN.
      const nextRevision =
        existing.want === 'run' ? state.currentRevision + 1 : state.currentRevision;
      const nextObject: DesiredObjectRecordState = {
        ...existing,
        want: 'absent',
        desiredRevision: existing.want === 'run' ? nextRevision : existing.desiredRevision,
        obligations: mergedObligations,
        updatedAt: event.observedAt,
      };
      return {
        disposition: 'mutated',
        nextRevision,
        nextObject,
        stepTransitions: [],
        allocationTransitions: [],
        receiptsToRecord: [makeReceiptMutation(event, nextRevision)],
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
          receiptsToRecord: [makeReceiptMutation(event, state.currentRevision)],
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
      const hasOpenDuty =
        existing.obligations.some((o) => o.open) || existing.allocationState === 'open';
      const canForget = !hasOpenDuty;
      const nextRevision =
        canForget && existing.want !== 'forget' ? state.currentRevision + 1 : state.currentRevision;
      const nextObject: DesiredObjectRecordState = {
        ...existing,
        handoff: completedHandoff,
        want: canForget ? 'forget' : existing.want,
        desiredRevision:
          canForget && existing.want !== 'forget' ? nextRevision : existing.desiredRevision,
        forgottenAt: canForget ? (existing.forgottenAt ?? event.observedAt) : existing.forgottenAt,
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
        receiptsToRecord: [makeReceiptMutation(event, nextRevision)],
        handoffsToStart: [],
        waiterAnswers,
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
        updatedAt: event.observedAt,
        settledAt: existing.settledAt ?? event.observedAt,
        forgottenAt: canForget ? event.observedAt : existing.forgottenAt,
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
        receiptsToRecord: [makeReceiptMutation(event, nextRevision)],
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
      if (existing.want === 'forget' || event.status === null) {
        return noChangeOutput(state);
      }
      const status = event.status;

      const recordNonProof = (reason: string): DesiredObjectDecideOutput => {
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
          receiptsToRecord: [makeReceiptMutation(event, state.currentRevision)],
          handoffsToStart: [],
          waiterAnswers: [],
          refusalRecord,
        };
      };

      const recordContradictoryFinal = (
        reason: string,
        failedCheck: string
      ): DesiredObjectDecideOutput => {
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
          refusalRecords: [...existing.refusalRecords, refusalRecord],
          settledAt: existing.settledAt ?? event.observedAt,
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
          receiptsToRecord: [makeReceiptMutation(event, nextRevision)],
          handoffsToStart: [],
          waiterAnswers,
          refusalRecord,
        };
      };

      // I4 / B-P2: Outcome lock is absorbing once terminal. Only post-Absent cleanup may advance want -> forget.
      if (existing.stepOutcome.state !== 'open') {
        if (
          status.phase === 'absent' &&
          existing.want === 'absent' &&
          existing.handoff.state !== 'pending' &&
          existing.obligations.every((o) => !o.open) &&
          existing.allocationState !== 'open'
        ) {
          const proof = status.proof;
          const validAbsent =
            proof.kind === 'never_started'
              ? existing.contactLevel < 2 &&
                event.syncEpoch === existing.originEpochId &&
                event.appliedDesiredRevision >= existing.desiredRevision
              : proof.kind === 'exact_stop' &&
                state.kind === 'sandbox' &&
                proof.incarnationId === existing.incarnationId &&
                proof.sandboxId === (existing.spec.sandboxId ?? existing.incarnationId) &&
                proof.originPhysicalEpoch === existing.originEpochId;
          if (!validAbsent) {
            return recordNonProof('invalid_post_settlement_absence_proof');
          }
          const nextRevision = state.currentRevision + 1;
          const nextObject: DesiredObjectRecordState = {
            ...existing,
            want: 'forget',
            desiredRevision: nextRevision,
            contactLevel: 2,
            forgottenAt: event.observedAt,
            updatedAt: event.observedAt,
          };
          return {
            disposition: 'mutated',
            nextRevision,
            nextObject,
            stepTransitions: [],
            allocationTransitions: [],
            receiptsToRecord: [makeReceiptMutation(event, nextRevision)],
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
        if (proof.kind === 'never_started') {
          if (existing.contactLevel >= 2) {
            return recordNonProof('never_started_after_host_contact');
          }
          if (event.syncEpoch !== existing.originEpochId) {
            return recordNonProof('never_started_wrong_epoch');
          }
          if (event.appliedDesiredRevision < existing.desiredRevision) {
            return recordNonProof('never_started_before_withdrawal_revision');
          }
          if (existing.obligations.some((o) => o.open && o.receiptRequired)) {
            return recordNonProof('never_started_cannot_satisfy_required_receipt');
          }
          const nextRevision = state.currentRevision + 1;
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
          const nextObject: DesiredObjectRecordState = {
            ...existing,
            want: 'forget',
            desiredRevision: nextRevision,
            contactLevel: 2,
            stepOutcome: cancelOutcome,
            allocationState:
              existing.allocationState === 'open' ? 'closed-cancelled' : existing.allocationState,
            obligations: nextObligations,
            lastStatus: status,
            settledAt: event.observedAt,
            forgottenAt: event.observedAt,
            updatedAt: event.observedAt,
          };
          return {
            disposition: 'mutated',
            nextRevision,
            nextObject,
            stepTransitions,
            allocationTransitions,
            receiptsToRecord: [makeReceiptMutation(event, nextRevision)],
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
          if (
            state.kind !== 'sandbox' ||
            proof.incarnationId !== existing.incarnationId ||
            proof.sandboxId !== (existing.spec.sandboxId ?? existing.incarnationId) ||
            proof.originPhysicalEpoch !== existing.originEpochId
          ) {
            return recordNonProof('exact_stop_identity_or_epoch_mismatch');
          }
          const nextRevision = state.currentRevision + 1;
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
          const nextObject: DesiredObjectRecordState = {
            ...existing,
            want: 'forget',
            desiredRevision: nextRevision,
            contactLevel: 2,
            stepOutcome: stopOutcome,
            allocationState:
              existing.allocationState === 'open' ? 'released' : existing.allocationState,
            obligations: nextObligations,
            lastStatus: status,
            settledAt: event.observedAt,
            forgottenAt: event.observedAt,
            updatedAt: event.observedAt,
          };
          return {
            disposition: 'mutated',
            nextRevision,
            nextObject,
            stepTransitions,
            allocationTransitions,
            receiptsToRecord: [makeReceiptMutation(event, nextRevision)],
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
        return recordNonProof('unsupported_absent_proof');
      }

      if (status.phase === 'unknown') {
        const hasOpenAcquire = existing.obligations.some(
          (o) => o.kind === 'image-acquire' && o.open
        );
        if (state.kind === 'image' && hasOpenAcquire) {
          if (existing.contactLevel === 2 && stableEqual(existing.lastStatus, status)) {
            return noChangeOutput(state);
          }
          const nextObject: DesiredObjectRecordState = {
            ...existing,
            contactLevel: 2,
            lastStatus: status,
            updatedAt: event.observedAt,
          };
          return {
            disposition: 'mutated',
            nextRevision: state.currentRevision,
            nextObject,
            stepTransitions: [],
            allocationTransitions: [],
            receiptsToRecord: [makeReceiptMutation(event, state.currentRevision)],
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
          settledAt: event.observedAt,
          updatedAt: event.observedAt,
        };
        return {
          disposition: 'mutated',
          nextRevision,
          nextObject,
          stepTransitions,
          allocationTransitions: [],
          receiptsToRecord: [makeReceiptMutation(event, nextRevision)],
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
              settledAt: event.observedAt,
              updatedAt: event.observedAt,
            };
            return {
              disposition: 'mutated',
              nextRevision: state.currentRevision,
              nextObject,
              stepTransitions,
              allocationTransitions: [],
              receiptsToRecord: [makeReceiptMutation(event, state.currentRevision)],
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
          const nextRevision = state.currentRevision + 1;
          const nextObject: DesiredObjectRecordState = {
            ...existing,
            want: 'forget',
            desiredRevision: nextRevision,
            contactLevel: 2,
            stepOutcome: successOutcome,
            obligations: nextObligations,
            lastStatus: status,
            settledAt: event.observedAt,
            forgottenAt: event.observedAt,
            updatedAt: event.observedAt,
          };
          return {
            disposition: 'mutated',
            nextRevision,
            nextObject,
            stepTransitions,
            allocationTransitions: [],
            receiptsToRecord: [makeReceiptMutation(event, nextRevision)],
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
            settledAt: event.observedAt,
            updatedAt: event.observedAt,
          };
          return {
            disposition: 'mutated',
            nextRevision: state.currentRevision,
            nextObject,
            stepTransitions,
            allocationTransitions,
            receiptsToRecord: [makeReceiptMutation(event, state.currentRevision)],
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

        const nextRevision = state.currentRevision + 1;
        const nextObject: DesiredObjectRecordState = {
          ...existing,
          want: 'forget',
          desiredRevision: nextRevision,
          contactLevel: 2,
          stepOutcome: successOutcome,
          obligations: nextObligations,
          lastStatus: status,
          settledAt: event.observedAt,
          forgottenAt: event.observedAt,
          updatedAt: event.observedAt,
        };
        return {
          disposition: 'mutated',
          nextRevision,
          nextObject,
          stepTransitions,
          allocationTransitions: [],
          receiptsToRecord: [makeReceiptMutation(event, nextRevision)],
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
        const nextObject: DesiredObjectRecordState = {
          ...existing,
          want: 'absent',
          desiredRevision: existing.want === 'run' ? nextRevision : existing.desiredRevision,
          contactLevel: 2,
          stepOutcome: failOutcome,
          allocationState:
            existing.allocationState === 'open' ? 'closed-failed' : existing.allocationState,
          obligations: nextObligations,
          lastStatus: status,
          settledAt: event.observedAt,
          updatedAt: event.observedAt,
        };
        return {
          disposition: 'mutated',
          nextRevision,
          nextObject,
          stepTransitions,
          allocationTransitions,
          receiptsToRecord: [makeReceiptMutation(event, nextRevision)],
          handoffsToStart: [],
          waiterAnswers: buildWaiterAnswers(state.objectId, nextRevision, openBefore, failOutcome),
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
        updatedAt: event.observedAt,
      };
      return {
        disposition: 'mutated',
        nextRevision: state.currentRevision,
        nextObject,
        stepTransitions: [],
        allocationTransitions: [],
        receiptsToRecord: [makeReceiptMutation(event, state.currentRevision)],
        handoffsToStart: [],
        waiterAnswers: [],
        refusalRecord: null,
      };
    }
  }
}
