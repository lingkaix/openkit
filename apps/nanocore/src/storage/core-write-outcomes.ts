/** Closed taxonomy of original durable keys used to correlate writes and lost-ACK readbacks. */
export type CoreWriteOriginalKeyKind =
  | 'receipt'
  | 'business-key'
  | 'revision'
  | 'execution-step'
  | 'host-desired-object'
  | 'host-desired-object-advance'
  | 'transport-occurrence';

/** Immutable original key carried on classified outcomes and lost-ACK readbacks. */
export interface CoreWriteOriginalKey {
  readonly kind: CoreWriteOriginalKeyKind;
  readonly scope: string;
  readonly key: string;
}

/** Stage outcome shape preserved for route outcome classification. */
export interface StageCommitOutcome {
  readonly stage: string;
  readonly disposition: 'committed' | 'proved-not-committed' | 'unknown';
  readonly originalKey: CoreWriteOriginalKey;
}

/** Minimal acknowledgement evidence shape used by classified failure mappers. */
export interface CommandFinalAck {
  readonly decisionState: 'COMMITTED' | 'NOT_COMMITTED' | 'UNKNOWN';
  readonly productWritten: boolean | 'unknown';
  readonly auditWritten: boolean | 'unknown';
  readonly stages: readonly StageCommitOutcome[];
}

/** Closed three-way outcome classification owned by the Database classifier (W9, D1-W9, F258). */
export type CoreWriteOutcomeClass = 'temporary' | 'refused' | 'unknown';

/** Self-clearing pre-start causes that prove `Temporary` under F258 (busy/unavailable/closed/rollback do NOT qualify by name). */
export type ProvedTemporaryCause =
  | 'checkpoint-pressure'
  | 'wal-busy-before-start'
  | 'worker-slot-saturated'
  | 'publication-in-progress';

/** Reasons an outcome stays `Unknown` and requires W8 original-key readback rather than guessing non-commit. */
export type UnknownOutcomeReason =
  | 'post-deciding-error'
  | 'lost-ack'
  | 'worker-exited'
  | 'unproved-rollback'
  | 'partial-stage-unknown'
  | 'unclassified-driver-error';

/**
 * Original-key readback (W8) behind an unknown answer: the value the read returned, a read that was
 * attempted and failed, or no read (keyless command, stopping client). A read with no remaining
 * allowance returns `still-unknown` without touching storage.
 * Each value is final for that answer; no receiver reads the same outcome again.
 */
export type UnknownOutcomeReadback =
  | 'committed'
  | 'proved-not-committed'
  | 'input-conflict'
  | 'still-unknown'
  | 'read-failed'
  | 'not-read';

/**
 * Typed classified outcome returned from Database to receiving owners and route mappers (W9, D1-W9, A12).
 * Refused outcomes explicitly keep `productWritten: false` and `auditWritten` separate, and defer HTTP status
 * selection to each route's closed contract mapper so no caller can smuggle illegal status codes across routes.
 */
export type CoreWriteClassifiedOutcome =
  | {
      readonly outcomeClass: 'temporary';
      readonly provedNotStarted: true;
      readonly selfClearingCause: ProvedTemporaryCause;
      readonly retryableWithinBudget: true;
      readonly detail: string;
    }
  | {
      readonly outcomeClass: 'refused';
      readonly provedNotCommitted: true;
      readonly productWritten: false;
      readonly auditWritten: boolean;
      readonly domainCode: string;
      readonly message: string;
    }
  | {
      readonly outcomeClass: 'unknown';
      readonly reason: UnknownOutcomeReason;
      readonly originalKey: CoreWriteOriginalKey;
      readonly stages: readonly StageCommitOutcome[];
      readonly productWritten: boolean | 'unknown';
      readonly auditWritten: boolean | 'unknown';
      readonly driverCode?: string | undefined;
      /** The one original-key readback (W8) behind this answer; absent only when no entry decided it. */
      readonly readback?: UnknownOutcomeReadback | undefined;
    };

/**
 * Closed set of HTTP/local route families projecting classified outcomes (D1-W9, check §4).
 * `503` for classified Temporary is strictly confined to `objects-exchange`.
 */
export type CoreWriteRouteKind =
  | 'objects-exchange'
  | 'transport-admission'
  | 'effect-import-poll'
  | 'effect-image-result'
  | 'effect-create-result'
  | 'effect-other'
  | 'local-close';

/**
 * Live HTTP response writability facts checked by the route immediately before sending a status (A12).
 * Covers both headers already sent AND stream closed/destroyed before headers (`nanohost-session-dispatch.ts:2461-2467`).
 */
export interface RouteResponseWritability {
  readonly headersSent: boolean;
  readonly streamClosed?: boolean | undefined;
  readonly destroyed?: boolean | undefined;
}

/** Exhaustive route projection produced from `(route, outcome, responseState)` (W9, D1-W9, A12). */
export interface RouteOutcomeProjection {
  readonly route: CoreWriteRouteKind;
  readonly outcomeClass: CoreWriteOutcomeClass;
  readonly canSendStatus: boolean;
  readonly httpStatus: 503 | null;
  readonly action:
    | 'reply-status'
    | 'delegate-route-refusal-mapper'
    | 'reconcile-original-key'
    | 'keep-existing-route-failure'
    | 'already-sent-noop';
  readonly triggerReadback: boolean;
  /** Rejected/failed/unknown outcomes NEVER renew the H1 Host lease. */
  readonly renewHostLease: false;
}

/**
 * Single authoritative consistency builder producing a `CoreWriteClassifiedOutcome` from ACK + stage evidence (A12).
 * Enforces ACK evidence precedence:
 * - Any unknown stage, `productWritten === 'unknown'`, `auditWritten === 'unknown'`, or `decisionState === 'UNKNOWN'`
 *   ALWAYS produces `outcomeClass: 'unknown'` (requires W8 original-key readback).
 * - `temporary` (`provedNotStarted: true`) is permitted ONLY when `decisionState === 'NOT_COMMITTED'`,
 *   `productWritten === false`, `auditWritten === false`, and ZERO stages committed (including `refusal-audit`).
 *   A committed `refusal-audit` can NEVER project a `temporary` / `503` outcome.
 * - Clean refusals preserve both `productWritten: false` and `auditWritten: boolean`.
 */
export function classifyOutcomeFromAckEvidence(input: {
  readonly originalKey: CoreWriteOriginalKey;
  readonly ack: CommandFinalAck | null;
  readonly candidate: CoreWriteClassifiedOutcome;
}): CoreWriteClassifiedOutcome {
  const { ack, candidate, originalKey } = input;
  if (ack === null) {
    if (candidate.outcomeClass === 'unknown') return candidate;
    if (candidate.outcomeClass === 'temporary') return candidate;
    if (
      candidate.outcomeClass === 'refused' &&
      candidate.provedNotCommitted === true &&
      candidate.productWritten === false &&
      candidate.auditWritten === false
    ) {
      return candidate;
    }
    return {
      outcomeClass: 'unknown',
      reason: 'lost-ack',
      originalKey,
      stages: [],
      productWritten: 'unknown',
      auditWritten: 'unknown',
    };
  }
  const hasUnknownStage = ack.stages.some((stage) => stage.disposition === 'unknown');
  const hasAnyCommittedStage = ack.stages.some((stage) => stage.disposition === 'committed');
  const hasCommittedProductStage = ack.stages.some(
    (stage) => stage.disposition === 'committed' && stage.stage !== 'refusal-audit'
  );
  if (
    ack.decisionState === 'UNKNOWN' ||
    ack.productWritten === 'unknown' ||
    ack.auditWritten === 'unknown' ||
    hasUnknownStage ||
    (candidate.outcomeClass !== 'unknown' &&
      (ack.decisionState === 'COMMITTED' ||
        ack.productWritten === true ||
        hasCommittedProductStage))
  ) {
    return {
      outcomeClass: 'unknown',
      reason:
        hasUnknownStage || ack.auditWritten === 'unknown'
          ? 'partial-stage-unknown'
          : 'post-deciding-error',
      originalKey,
      stages: ack.stages,
      productWritten: ack.productWritten,
      auditWritten: ack.auditWritten,
      ...(candidate.outcomeClass === 'unknown' && candidate.driverCode
        ? { driverCode: candidate.driverCode }
        : {}),
    };
  }
  if (candidate.outcomeClass === 'temporary') {
    if (
      ack.auditWritten === true ||
      hasAnyCommittedStage ||
      ack.decisionState !== 'NOT_COMMITTED'
    ) {
      return {
        outcomeClass: 'unknown',
        reason: 'post-deciding-error',
        originalKey,
        stages: ack.stages,
        productWritten: ack.productWritten,
        auditWritten: ack.auditWritten,
      };
    }
    return candidate;
  }
  if (candidate.outcomeClass === 'refused') {
    return {
      outcomeClass: 'refused',
      provedNotCommitted: true,
      productWritten: false,
      auditWritten: ack.auditWritten === true || candidate.auditWritten,
      domainCode: candidate.domainCode,
      message: candidate.message,
    };
  }
  return candidate;
}

/**
 * Exhaustive route-outcome projector enforcing D1-W9 and A12:
 * - If headers were already sent OR the underlying stream is closed/destroyed, never emit a status.
 * - `503` is projected ONLY for `objects-exchange` when `outcomeClass === 'temporary'` (proved not started + self-clearing).
 * - `refused` delegates to each route's own closed refusal mapper (`transport-admission` 401/409/503, `objects-exchange` `privateEffectError`, etc.) so invalid status codes can never bypass route contracts.
 * - `unknown` triggers internal W8 original-key readback with zero new public Unknown status code.
 */
export function projectOutcomeForRoute(
  route: CoreWriteRouteKind,
  outcome: CoreWriteClassifiedOutcome,
  responseState: RouteResponseWritability | boolean = false
): RouteOutcomeProjection {
  const notWritable =
    typeof responseState === 'boolean'
      ? responseState
      : responseState.headersSent ||
        responseState.streamClosed === true ||
        responseState.destroyed === true;

  if (notWritable || route === 'local-close') {
    return {
      route,
      outcomeClass: outcome.outcomeClass,
      canSendStatus: false,
      httpStatus: null,
      action: outcome.outcomeClass === 'unknown' ? 'reconcile-original-key' : 'already-sent-noop',
      triggerReadback: outcome.outcomeClass === 'unknown',
      renewHostLease: false,
    };
  }

  switch (outcome.outcomeClass) {
    case 'temporary':
      if (route === 'objects-exchange') {
        return {
          route,
          outcomeClass: 'temporary',
          canSendStatus: true,
          httpStatus: 503,
          action: 'reply-status',
          triggerReadback: false,
          renewHostLease: false,
        };
      }
      return {
        route,
        outcomeClass: 'temporary',
        canSendStatus: true,
        httpStatus: null,
        action: 'keep-existing-route-failure',
        triggerReadback: false,
        renewHostLease: false,
      };
    case 'refused':
      return {
        route,
        outcomeClass: 'refused',
        canSendStatus: true,
        httpStatus: null,
        action: 'delegate-route-refusal-mapper',
        triggerReadback: false,
        renewHostLease: false,
      };
    case 'unknown':
      return {
        route,
        outcomeClass: 'unknown',
        canSendStatus: false,
        httpStatus: null,
        action: 'reconcile-original-key',
        triggerReadback: true,
        renewHostLease: false,
      };
    default: {
      const exhaustive: never = outcome;
      throw new Error(`Unclassified outcome reached route projector: ${String(exhaustive)}`);
    }
  }
}
