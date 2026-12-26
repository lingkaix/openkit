import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import {
  readLastServerAuditTimestampOffMain,
  recordServerAuditEventOnceForResource,
} from '../audit-events.js';
import {
  formatDailySecurityPostureAuditSummary,
  observeSecurityPosture,
  SECURITY_POSTURE_AUDIT_ACTION,
  type SecurityPostureObservationPorts,
} from './security-posture.js';

const DAY_MS = 86_400_000;
const RETRY_AFTER_FAILURE_MS = 3_600_000;
const ACTOR = { kind: 'system', id: 'security-posture', responsibleUserId: null } as const;

const utcDateOf = (nowMs: number) => new Date(nowMs).toISOString().slice(0, 10);
const msUntilNextUtcDay = (nowMs: number) =>
  Math.max(1_000, (Math.floor(nowMs / DAY_MS) + 1) * DAY_MS - nowMs);

/**
 * Records one redacted configuration posture report in Server Audit per UTC day.
 *
 * Idempotency is enforced atomically inside `core.sqlite` on `(action, resource)` so same-day
 * restarts never write a duplicate event and no new SQLite table is required.
 */
export function createDailySecurityPostureReport(input: {
  readonly ports: SecurityPostureObservationPorts;
  readonly shutdown: AbortSignal;
}) {
  const { ports, shutdown } = input;
  let timer: NodeJS.Timeout | undefined;
  let running: Promise<void> | undefined;

  async function runOnce(): Promise<number> {
    if (shutdown.aborted) return DAY_MS;
    const now = new Date();
    const dateUtc = utcDateOf(now.getTime());
    const resource = `security-posture:${dateUtc}`;
    const alreadyRecorded = await readLastServerAuditTimestampOffMain(
      ports.dataRoot,
      SECURITY_POSTURE_AUDIT_ACTION,
      { resource, signal: shutdown }
    );
    if (alreadyRecorded) return msUntilNextUtcDay(Date.now());
    const report = await observeSecurityPosture(ports, { now, signal: shutdown });
    if (shutdown.aborted) return DAY_MS;
    await recordServerAuditEventOnceForResource(ports.dataRoot, {
      action: SECURITY_POSTURE_AUDIT_ACTION,
      category: 'system',
      actor: ACTOR,
      resource,
      outcome: 'succeeded',
      severity: report.overall === 'ok' ? 'info' : 'warning',
      summary: formatDailySecurityPostureAuditSummary(dateUtc, report),
    });
    return msUntilNextUtcDay(Date.now());
  }

  const schedule = () => {
    running = runOnce()
      .catch((error) => {
        if (!shutdown.aborted) logRedactedErrorCause('security_posture_daily_report_failed', error);
        return RETRY_AFTER_FAILURE_MS;
      })
      .then((delayMs) => {
        if (shutdown.aborted) return;
        timer = setTimeout(schedule, delayMs);
        timer.unref();
      });
  };

  return {
    start: schedule,
    stop: async () => {
      clearTimeout(timer);
      await running;
      clearTimeout(timer);
    },
  };
}
