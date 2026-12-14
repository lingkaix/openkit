import type { StageCommitOutcome } from './core-write-decision-word.js';
import type { CoreWriteOriginalKey } from './core-write-original-key.js';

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

/** Typed classified outcome returned from Database to receiving owners and route mappers (W9, D1-W9). */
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
      readonly domainCode: string;
      readonly httpStatus: 400 | 401 | 403 | 404 | 409 | 413 | 422;
      readonly auditWritten: boolean;
      readonly message: string;
    }
  | {
      readonly outcomeClass: 'unknown';
      readonly reason: UnknownOutcomeReason;
      readonly originalKey: CoreWriteOriginalKey;
      readonly stages: readonly StageCommitOutcome[];
      readonly driverCode?: string | undefined;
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

/** Exhaustive route projection produced from `(route, outcome, headersAlreadySent)` (W9, D1-W9). */
export interface RouteOutcomeProjection {
  readonly route: CoreWriteRouteKind;
  readonly outcomeClass: CoreWriteOutcomeClass;
  readonly canSendStatus: boolean;
  readonly httpStatus: number | null;
  readonly action:
    | 'reply-status'
    | 'reconcile-original-key'
    | 'keep-existing-route-failure'
    | 'already-sent-noop';
  readonly triggerReadback: boolean;
  /** Rejected/failed/unknown outcomes NEVER renew the H1 Host lease. */
  readonly renewHostLease: false;
}

/**
 * Exhaustive route-outcome projector enforcing D1-W9:
 * - If headers were already sent or the stream is closed, never emit a late status.
 * - `503` is projected ONLY for `objects-exchange` when `outcomeClass === 'temporary'` (proved not started + self-clearing).
 * - Other routes preserve their own contracts without broadcasting `objects/exchange` 503 reconnect semantics.
 * - `refused` preserves its domain HTTP status (409 is never treated as proof of non-commit for unknown writes).
 * - `unknown` triggers internal W8 original-key readback with zero new public Unknown status code.
 */
export function projectOutcomeForRoute(
  route: CoreWriteRouteKind,
  outcome: CoreWriteClassifiedOutcome,
  headersAlreadySent = false
): RouteOutcomeProjection {
  if (headersAlreadySent || route === 'local-close') {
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
        httpStatus: outcome.httpStatus,
        action: 'reply-status',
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
