import { ApiCallError } from '@openkit/core-client';
import { redactSecretShapedText } from '../../settings/secret-safe';
import { fillCopy, timelineCopy } from './copy';
import { formatRelativeAge } from './time';

/** Connection postures the timeline banner can show. */
export type ConnectionPosture =
  | 'connected'
  | 'checking'
  | 'reconnecting'
  | 'offline'
  | 'busy'
  | 'out-of-date'
  | 'unreachable';

/** How a failed send is shown. The client does not queue it. A repeat cannot help one that is refused. */
export type SendFailureKind = 'not-sent' | 'unknown' | 'kept' | 'refused';

const ASSISTANT_TARGET_REF = 'internal-role:assistant';

/** Server error class. Unmapped codes stay neutral. */
export type RunErrorClass = 'work' | 'system' | 'needs-you' | 'unknown' | 'unmapped';

const SYSTEM_CODES = new Set([
  'provider_unavailable',
  'quota_exhausted',
  'rate_limited',
  'context_overflow',
  'output_limit',
  'unsupported',
  'worker_governance_turn_failed',
  'worker_start_failed',
  'worker_preparation_failed',
  'worker_governance_restart_recovery',
  'git_fetch_failed',
  'git_fetch_tls_failed',
  'git_fetch_transport_failed',
  'git_fetch_http_refused',
  'sandbox_network_denied',
]);

const NEEDS_YOU_CODES = new Set([
  'auth_rejected',
  'workspace_access_denied',
  'provider_api_key_missing',
]);

const UNKNOWN_CODES = new Set(['delivery_unknown', 'recovery_required', 'unknown']);

const PROVIDER_CODES = new Set(['provider_unavailable', 'quota_exhausted', 'rate_limited']);

const HTTP_MONTHS: Record<string, number> = {
  Jan: 0,
  Feb: 1,
  Mar: 2,
  Apr: 3,
  May: 4,
  Jun: 5,
  Jul: 6,
  Aug: 7,
  Sep: 8,
  Oct: 9,
  Nov: 10,
  Dec: 11,
};
const HTTP_MONTH_PATTERN = Object.keys(HTTP_MONTHS).join('|');
const RFC850_DATE = new RegExp(
  `^(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), (\\d{2})-(${HTTP_MONTH_PATTERN})-(\\d{2}) (\\d{2}):(\\d{2}):(\\d{2}) GMT$`
);
const ASCTIME_DATE = new RegExp(
  `^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) (${HTTP_MONTH_PATTERN}) ( \\d|\\d{2}) (\\d{2}):(\\d{2}):(\\d{2}) (\\d{4})$`
);

/** Returns null for an invalid date and undefined when neither grammar matches. */
function obsoleteHttpDateMs(value: string, now: number): number | null | undefined {
  const rfc850 = RFC850_DATE.exec(value);
  if (rfc850) {
    const current = new Date(now);
    const currentYear = current.getUTCFullYear();
    const year = Math.floor(currentYear / 100) * 100 + Number(rfc850[3]);
    const parts = [
      rfc850[2],
      Number(rfc850[1]),
      Number(rfc850[4]),
      Number(rfc850[5]),
      Number(rfc850[6]),
    ] as const;
    const date = httpUtcMs(year, ...parts);
    if (date == null) return null;
    const fiftyYearsAhead = Date.UTC(
      currentYear + 50,
      current.getUTCMonth(),
      current.getUTCDate(),
      current.getUTCHours(),
      current.getUTCMinutes(),
      current.getUTCSeconds(),
      current.getUTCMilliseconds()
    );
    const fiftyYearsAgo = Date.UTC(
      currentYear - 50,
      current.getUTCMonth(),
      current.getUTCDate(),
      current.getUTCHours(),
      current.getUTCMinutes(),
      current.getUTCSeconds(),
      current.getUTCMilliseconds()
    );
    if (date > fiftyYearsAhead) return httpUtcMs(year - 100, ...parts);
    if (date < fiftyYearsAgo) return httpUtcMs(year + 100, ...parts);
    return date;
  }
  const asctime = ASCTIME_DATE.exec(value);
  if (!asctime) return undefined;
  return httpUtcMs(
    Number(asctime[6]),
    asctime[1],
    Number(asctime[2]),
    Number(asctime[3]),
    Number(asctime[4]),
    Number(asctime[5])
  );
}

function httpUtcMs(
  year: number,
  monthName: string | undefined,
  day: number,
  hour: number,
  minute: number,
  second: number
): number | null {
  const month = monthName ? HTTP_MONTHS[monthName] : undefined;
  if (month == null || hour > 23 || minute > 59 || second > 60) return null;
  const minuteMs = Date.UTC(year, month, day, hour, minute, 0);
  const exact = new Date(minuteMs);
  if (
    exact.getUTCFullYear() !== year ||
    exact.getUTCMonth() !== month ||
    exact.getUTCDate() !== day ||
    exact.getUTCHours() !== hour ||
    exact.getUTCMinutes() !== minute
  ) {
    return null;
  }
  return minuteMs + second * 1000;
}

/** Clock time of the last successful load, as the banner names it. */
export function formatLoadedTime(epochMs: number): string {
  return new Date(epochMs).toLocaleTimeString(undefined, {
    hour: 'numeric',
    minute: '2-digit',
  });
}

/** Offline sentence. The time is the last load this mount admitted. */
export function offlineSentence(loadedAt: number | null): string {
  if (loadedAt == null || loadedAt <= 0) return timelineCopy.offlinePaused;
  return fillCopy(timelineCopy.offlineAt, { time: formatLoadedTime(loadedAt) });
}

/** Seconds to wait before the next reconnect. Base steps are 1, 2, 4 … 30. */
export function backoffDelayMs(attempt: number, random = Math.random()): number {
  const seconds = Math.min(30, 2 ** Math.max(0, attempt));
  const jitter = 0.5 + Math.min(1, Math.max(0, random)) * 0.5;
  return Math.round(seconds * jitter * 1000);
}

/** RFC 9110 delay-seconds: digits only, never scientific notation, hex, or a sign. */
const RETRY_AFTER_DELTA_SECONDS = /^\d+$/;

/** RFC 9110 IMF-fixdate, the preferred HTTP-date form. */
const IMF_FIXDATE = new RegExp(
  `^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), (\\d{2}) (${HTTP_MONTH_PATTERN}) (\\d{4}) (\\d{2}):(\\d{2}):(\\d{2}) GMT$`
);

/** setTimeout delays above this overflow to 1 ms. */
const MAX_TIMER_DELAY_MS = 2_147_483_647;

/** Seconds, a digit delay, or an HTTP-date. Null when the value is not a valid delay. */
function parseRetryAfterValue(value: unknown, now: number): number | null {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 0) return null;
    return Math.ceil(value);
  }
  if (typeof value !== 'string') return null;
  if (RETRY_AFTER_DELTA_SECONDS.test(value)) {
    const seconds = Number(value);
    if (!Number.isFinite(seconds)) return Math.ceil(MAX_TIMER_DELAY_MS / 1000);
    return seconds;
  }
  const obsoleteDate = obsoleteHttpDateMs(value, now);
  const imf = obsoleteDate === undefined ? IMF_FIXDATE.exec(value) : null;
  const date =
    obsoleteDate !== undefined
      ? obsoleteDate
      : imf
        ? httpUtcMs(
            Number(imf[3]),
            imf[2],
            Number(imf[1]),
            Number(imf[4]),
            Number(imf[5]),
            Number(imf[6])
          )
        : null;
  if (date !== null && Number.isFinite(date)) {
    return Math.max(0, Math.ceil((date - now) / 1000));
  }
  return null;
}

/** A delay that would overflow setTimeout stays at the timer maximum. */
export function retryAfterDelayMs(seconds: number): number {
  if (!Number.isFinite(seconds) || seconds <= 0) return 0;
  const ms = seconds * 1000;
  if (!Number.isFinite(ms)) return MAX_TIMER_DELAY_MS;
  return Math.min(Math.floor(ms), MAX_TIMER_DELAY_MS);
}

/**
 * Retry delay from the exact response, then the error body, then 20 seconds.
 * The obsolete HTTP-date forms are explicit because Date.parse reads asctime in
 * local time. RFC 9110 requires recipients to accept all three HTTP-date forms.
 */
export function readRetryAfterSeconds(error: unknown, now = Date.now()): number {
  if (!(error instanceof ApiCallError)) return 20;
  const header = parseRetryAfterValue(error.retryAfter, now);
  if (header !== null) return header;
  if (error.details && typeof error.details === 'object') {
    const value = (error.details as { retryAfter?: unknown }).retryAfter;
    const details = parseRetryAfterValue(value, now);
    if (details !== null) return details;
  }
  return 20;
}

/**
 * The busy label. 504 is the same gateway outage as 503.
 * This is not the retention rule: a 500 or a dropped network stays off this label.
 */
export function isBusyStatus(error: unknown): boolean {
  return (
    error instanceof ApiCallError &&
    (error.status === 429 || error.status === 503 || error.status === 504)
  );
}

/**
 * An ordinary timeline window this mount already admitted stays up through a
 * recoverable refresh. Denial and a missing source do not. The busy label stays narrower.
 *
 * Recoverable is a dropped network (TypeError or HTTP 0), a request timeout (408),
 * a rate limit (429), or any server failure (5xx). 401, 403, and 404 never qualify.
 */
export function retainsAdmittedHistory(error: unknown): boolean {
  if (error instanceof TypeError) return true;
  if (!(error instanceof ApiCallError)) return false;
  const status = error.status;
  return status === 0 || status === 408 || status === 429 || status >= 500;
}

/** True when the stream cursor can no longer be resumed. */
export function isCursorExpired(error: unknown): boolean {
  return (
    error instanceof ApiCallError &&
    (error.status === 410 || error.code === 'core.stream.cursor_expired')
  );
}

/** A denied read. Cached content from it must not stay on screen. */
export function isDeniedRead(error: unknown): boolean {
  return error instanceof ApiCallError && (error.status === 401 || error.status === 403);
}

/**
 * Classifies a send failure. A transport loss is unknown, not a confirmed refusal.
 *
 * @param targetRef Who the message was for. Only for the Assistant does Core always check its Policy
 *   before it stores the message, so only there is an unusable Policy a refusal and not an unknown end.
 */
export function classifySendFailure(error: unknown, targetRef?: string): SendFailureKind {
  if (error instanceof ApiCallError) {
    if (error.code === 'thread_busy') return 'kept';
    if (error.status === 403 && error.code === 'context_permission_denied') return 'refused';
    if (isPolicyUnavailable(error) && targetRef === ASSISTANT_TARGET_REF) return 'refused';
    if (error.status === 0 || error.status === 408 || error.status >= 500) return 'unknown';
    return 'not-sent';
  }
  if (error instanceof TypeError) return 'unknown';
  if (error instanceof Error && /lost|network|fetch|abort|timeout/i.test(error.message)) {
    return 'unknown';
  }
  return 'not-sent';
}

const isPolicyUnavailable = (error: unknown): boolean =>
  error instanceof ApiCallError &&
  error.status === 503 &&
  error.code === 'policy_admission_unavailable';

const WORKER_SETUP_REFUSAL_CODES = new Set([
  'agent_not_ready',
  'task_mode_not_delegated',
  'model_not_supported_by_agent',
]);

/** Closed Core admission refusals that explain why a Worker or model choice cannot start. */
export function isWorkerSetupRefusal(error: unknown): error is ApiCallError {
  return (
    error instanceof ApiCallError &&
    error.code !== null &&
    WORKER_SETUP_REFUSAL_CODES.has(error.code) &&
    error.message.trim().length > 0
  );
}

/** Copy for a send failure. Never describes the failure as a worker report. */
export function sendFailureCopy(kind: SendFailureKind, error: unknown): string {
  if (kind === 'kept') return timelineCopy.keepDraft;
  if (kind === 'unknown') return timelineCopy.sendUnknown;
  if (kind === 'refused')
    return isPolicyUnavailable(error) ? timelineCopy.policyUnusable : timelineCopy.policyRefuses;
  if (isWorkerSetupRefusal(error)) return redactSecretShapedText(error.message.trim());
  return timelineCopy.notSent;
}

/** Maps a Turn error code that exists today. Null and unknown codes stay neutral. */
export function classifyRunError(code: string | null | undefined): {
  class: RunErrorClass;
  text: string;
} {
  if (code && SYSTEM_CODES.has(code)) {
    return {
      class: 'system',
      text: PROVIDER_CODES.has(code)
        ? timelineCopy.providerUnavailable
        : timelineCopy.systemProblem,
    };
  }
  if (code && NEEDS_YOU_CODES.has(code))
    return { class: 'needs-you', text: timelineCopy.needsAccount };
  if (code && UNKNOWN_CODES.has(code))
    return { class: 'unknown', text: timelineCopy.unknownOutcome };
  // TB6: the server does not send an error class. Work-problem codes are not on today's Turn error.
  return { class: 'unmapped', text: timelineCopy.runEndedNeutral };
}

/** "Updated N min ago" after three missed refreshes. Otherwise nothing. */
export function freshnessCopy(
  missedRefreshes: number,
  updatedAt: number,
  now: number
): string | null {
  if (missedRefreshes < 3 || updatedAt <= 0) return null;
  return fillCopy(timelineCopy.updatedAgo, { ago: formatRelativeAge(now - updatedAt) });
}

interface SnapshotItem {
  id: string;
  status?: string;
  text?: string;
}

/**
 * An in-place edit whose Item count did not change.
 * A count change is a different recovery, so this stays false when the lengths differ.
 */
export function lostUpdateSameCount(
  cached: readonly SnapshotItem[],
  embedded: readonly SnapshotItem[]
): boolean {
  if (cached.length === 0 || cached.length !== embedded.length) return false;
  const next = new Map(embedded.map((item) => [item.id, item]));
  if (cached.some((item) => !next.has(item.id))) return false;
  return cached.some((item) => {
    const other = next.get(item.id);
    return other != null && (item.text !== other.text || item.status !== other.status);
  });
}
