import { Link } from 'react-router-dom';
import { ListRow, StatusLight, type StatusTone } from '../../primitives';
import { type ThreadActivity, threadPath, threadRouteState } from '../chat/data';
import type { ThreadAudience } from '../chat/timeline/audience';
import { useThreadAudience } from '../chat/timeline/audience';
import { BackLink, linkClass } from '../chat/timeline/BackLink';
import { hrefOf, resolve } from '../chat/timeline/resolve';
import type {
  AuditActionLinkDisplay,
  AuditEventDisplayRow,
  PermissionDecisionDisplayRow,
} from './data';

/**
 * Reads conversation.navigation for the workspaces on the loaded rows.
 * A client without that operation stays on the chat route and does not invent a Task.
 *
 * @param workspaceIds Workspace ids recorded on the current rows.
 * @returns A lookup that is pending only while a real navigation read is in flight.
 */
export function useThreadActivity(workspaceIds: readonly (string | null | undefined)[]) {
  return useThreadAudience(workspaceIds);
}

const threadLinkClass =
  'inline-flex items-center break-all text-xs font-bold text-accent outline-none hover:underline focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-focus';

/** Activity route for one recorded thread. Pending navigation renders nothing. */
export function ThreadLink({
  workspaceId,
  threadId,
  activity,
}: {
  workspaceId: string | null;
  threadId: string | null;
  activity: ThreadActivity | 'pending';
}) {
  if (!workspaceId || !threadId || activity === 'pending') return null;
  return (
    <Link
      to={threadPath(workspaceId, threadId)}
      state={threadRouteState(activity)}
      className={threadLinkClass}
    >
      {activityLinkName(activity)}
    </Link>
  );
}

function activityLinkName(activity: ThreadActivity): string {
  if (activity === 'task') return 'Open the Task';
  if (activity === 'goal') return 'Open the Goal';
  return 'Open the Assistant';
}

/**
 * Maps producer status values to the fixed Design vocabulary.
 *
 * @param value Capability, audit, or permission status.
 * @returns Plain status label and semantic tone.
 */
export function evidenceStatus(value: string): { label: string; tone: StatusTone } {
  switch (value) {
    case 'queued':
      return { label: 'Queued', tone: 'neutral' };
    case 'running':
      return { label: 'Running', tone: 'informative' };
    case 'succeeded':
      return { label: 'Done', tone: 'positive' };
    case 'allow':
      return { label: 'Approved', tone: 'positive' };
    case 'require_approval':
      return { label: 'Awaiting approval', tone: 'notice' };
    case 'require_escalation':
    case 'defer':
    case 'not_applicable':
      return { label: 'Blocked', tone: 'notice' };
    case 'cancelled':
      return { label: 'Cancelled', tone: 'neutral' };
    case 'denied':
    case 'deny':
      return { label: 'Rejected', tone: 'negative' };
    case 'failed':
      return { label: 'Failed', tone: 'negative' };
    case 'error':
      return { label: 'Error', tone: 'negative' };
  }
  return { label: 'Error', tone: 'negative' };
}

/** Renders one recorded instant, or an explicit unavailable label when the producer omitted it. */
export function RecordedTime({ value }: { value?: string }) {
  return (
    <p className="text-xs text-fg-muted">
      {value ? (
        <time dateTime={value} title={value}>
          {new Date(value).toLocaleString(undefined, { timeZoneName: 'short' })}
        </time>
      ) : (
        'Not recorded'
      )}
    </p>
  );
}

/**
 * Renders one whitelisted audit-event row with its recorded actor and lineage.
 *
 * @param props Safe audit metadata.
 */
export function AuditEventRow({
  event,
  activity = 'unknown',
  audience = { status: 'unknown' },
}: {
  event: AuditEventDisplayRow;
  activity?: ThreadActivity | 'pending';
  /** Audience for the From line. Unknown or pending shows no title. */
  audience?: ThreadAudience;
}) {
  const status = evidenceStatus(event.outcome);
  const linkActivity = activity === 'pending' ? null : activity;
  return (
    <ListRow>
      <div className="min-w-0 flex-1">
        <p className="text-sm font-bold text-fg-strong">{event.action}</p>
        <p className="text-xs text-fg-muted">{event.summary}</p>
        <p className="text-xs text-fg-muted">{event.category}</p>
        <p className="break-all text-xs text-fg-muted">
          {event.actor ? `Actor: ${event.actor.kind} · ${event.actor.id}` : 'Actor not recorded'}
        </p>
        {event.delegatedBy && event.delegatedBy.length > 0 ? (
          <p className="break-all text-xs text-fg-muted">
            {`Delegated by: ${event.delegatedBy.map((entry) => `${entry.kind} · ${entry.id}`).join(' -> ')}`}
          </p>
        ) : null}
        <ThreadLink
          workspaceId={event.workspaceId}
          threadId={event.threadId}
          activity={linkActivity ?? 'pending'}
        />
        <BackLink
          workspaceId={event.workspaceId}
          threadId={event.threadId}
          turnId={event.turnId}
          recordedAt={event.recordedAt}
          audience={audience}
        />
        {event.turnId ? (
          <p className="break-all text-xs text-fg-muted">Turn: {event.turnId}</p>
        ) : null}
        {event.requestId ? (
          <p className="break-all text-xs text-fg-muted">Request: {event.requestId}</p>
        ) : null}
        {event.capabilityCallId ? (
          <p className="break-all text-xs text-fg-muted">Call: {event.capabilityCallId}</p>
        ) : null}
        {event.actionLink ? <ActionLinkSummary link={event.actionLink} /> : null}
        {event.action === 'turn.interrupt' && event.outcome === 'succeeded' ? (
          <p className="text-xs text-fg-muted">
            Stop request accepted. Runtime cleanup is not confirmed by this event.
          </p>
        ) : null}
        {event.recordedAt ? (
          <p className="break-all text-xs text-fg-muted">{event.recordedAt}</p>
        ) : null}
        <RecordedTime value={event.recordedAt} />
      </div>
      <StatusLight tone={status.tone}>{status.label}</StatusLight>
    </ListRow>
  );
}

/** Renders safe, typed Workspace Action facts, strictly separating decision from execution outcome. */
function ActionLinkSummary({ link }: { link: AuditActionLinkDisplay }) {
  const decisionLine = formatActionLinkDecision(link.gate);
  const outcomeLine = formatActionLinkOutcome(link.call, link.operation);
  const incompleteLine = formatActionLinkIncomplete(link.incomplete);
  return (
    <div className="mt-1 flex flex-col gap-0.5 border-s border-separator ps-2 text-xs text-fg-muted">
      {link.pin ? (
        <p className="break-all">
          Action: {link.pin.entryId} · {link.pin.actionId} (version {link.pin.version}, revision{' '}
          {link.pin.bindingRevision})
        </p>
      ) : null}
      {link.targetKeys && link.targetKeys.length > 0 ? (
        <p className="break-all">Target fields: {link.targetKeys.join(', ')}</p>
      ) : null}
      <p className="break-all">Action request: {link.requestId}</p>
      <p className="break-all">Represented person: {link.representedPerson}</p>
      {decisionLine ? <p className="break-all">Decision: {decisionLine}</p> : null}
      {outcomeLine ? <p className="break-all">Outcome: {outcomeLine}</p> : null}
      {link.call?.resultOmittedReason === 'result_too_large' ? (
        <p>The result was too large to keep.</p>
      ) : null}
      {incompleteLine ? <p>{incompleteLine}</p> : null}
    </div>
  );
}

/** True when a linked approval gate is waiting for a decision. */
export function isActionLinkWaitingForApproval(gate: AuditActionLinkDisplay['gate']): boolean {
  return Boolean(gate && !gate.answer && gate.state === 'pending');
}

function formatActionLinkDecision(gate: AuditActionLinkDisplay['gate']): string | null {
  if (!gate) return null;
  if (gate.answer) {
    const actor = `${gate.answer.actor.kind} · ${gate.answer.actor.id}`;
    if (gate.resolution === 'granted') return `Approved by ${actor}.`;
    if (gate.resolution === 'denied') return `Denied by ${actor}.`;
    return `Answered by ${actor}.`;
  }
  if (isActionLinkWaitingForApproval(gate)) return 'Waiting for approval.';
  if (gate.resolution === 'granted') return 'Approved.';
  if (gate.resolution === 'denied') return 'Denied.';
  if (gate.ending) return `Closed without a decision (${gate.ending}).`;
  return null;
}

function formatActionLinkOutcome(
  call: AuditActionLinkDisplay['call'],
  operation: AuditActionLinkDisplay['operation']
): string | null {
  if (!call) return null;
  if (call.status === 'succeeded') {
    if (call.destinationObservation === 'http-202-accepted') {
      return 'Accepted by the outside system. Completion hasn’t been confirmed.';
    }
    if (call.destinationObservationUnavailable) {
      return 'Finished in OpenKit. Outside system observation is unavailable.';
    }
    return operation === 'action.call'
      ? 'Finished in OpenKit. Outside completion isn’t confirmed.'
      : 'Finished in OpenKit.';
  }
  if (call.status === 'queued' || call.status === 'running') return 'In progress.';
  if (call.status === 'denied' || call.status === 'cancelled') return 'Not sent.';
  if (call.status === 'failed' || call.status === 'error') {
    return operation === 'action.call' ? 'The change failed.' : 'The read failed.';
  }
  return 'Outcome unknown.';
}

function formatActionLinkIncomplete(
  incomplete: AuditActionLinkDisplay['incomplete']
): string | null {
  if (incomplete === 'missing') return 'Some linked records are missing.';
  if (incomplete === 'ambiguous') return 'Linked records are ambiguous.';
  if (incomplete === 'unavailable') return 'Some linked details are unavailable.';
  return null;
}

/**
 * Renders one whitelisted permission-decision row.
 *
 * @param props Safe decision metadata, and the Workspace whose decision page it opens. A decision of
 *   the Server has no page.
 */
export function PermissionDecisionRow({
  decision,
  workspaceId = null,
}: {
  decision: PermissionDecisionDisplayRow;
  workspaceId?: string | null;
}) {
  const href = workspaceId
    ? hrefOf(resolve({ kind: 'decision', workspaceId, decisionId: decision.decisionId }))
    : null;
  const status = evidenceStatus(decision.result);
  return (
    <ListRow>
      <div className="min-w-0 flex-1">
        {href ? (
          <Link to={href} className={linkClass}>
            {decision.action}
          </Link>
        ) : (
          <p className="text-sm font-bold text-fg-strong">{decision.action}</p>
        )}
        {decision.createdAt ? (
          <p className="break-all text-xs text-fg-muted">{decision.createdAt}</p>
        ) : null}
        <RecordedTime value={decision.createdAt} />
      </div>
      <StatusLight tone={status.tone}>{status.label}</StatusLight>
    </ListRow>
  );
}
