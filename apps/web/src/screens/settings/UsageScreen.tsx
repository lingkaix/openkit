import { useSearchParams } from 'react-router-dom';
import { useConnection } from '../../app/core-client';
import {
  ActionButton,
  Card,
  EmptyState,
  InlineAlert,
  ListRow,
  Page,
  PageHeader,
  Skeleton,
  StatusLight,
  Tag,
} from '../../primitives';
import type { ThreadAudience } from '../chat/timeline/audience';
import { BackLink } from '../chat/timeline/BackLink';
import {
  AuditEventRow,
  evidenceStatus,
  PermissionDecisionRow,
  RecordedTime,
  ThreadLink,
  useThreadActivity,
} from './AuditRows';
import {
  type AuditEventDisplayRow,
  type CapabilityUsageCallRow,
  evidenceSelectors,
  type UsageRecordRow,
  useCurrentWorkspaceId,
  useUsageAndAudit,
  useWorkspaces,
} from './data';
import {
  attentionClause,
  attentionSentence,
  filterIsActive,
  isAttention,
  LongList,
  matchesLoadedRow,
} from './LongList';
import { projectSafeValue } from './secret-safe';

/** Live, read-only selected-Workspace usage and governance projection for board 17. */
export function UsageScreen() {
  const [searchParams] = useSearchParams();
  const selectors = evidenceSelectors(searchParams.toString());
  const requestedWorkspaceId = searchParams.get('workspaceId')?.trim() || null;
  const requestedRequestId = searchParams.get('requestId')?.trim() || null;
  const workspaces = useWorkspaces();
  const selectedWorkspaceId = useCurrentWorkspaceId(requestedWorkspaceId);
  const requestedUnauthorized =
    Boolean(requestedWorkspaceId) &&
    workspaces.isSuccess &&
    !workspaces.data.some((candidate) => candidate.id === requestedWorkspaceId);
  const workspaceId = requestedUnauthorized ? null : selectedWorkspaceId;
  const workspace = workspaces.data?.find((candidate) => candidate.id === workspaceId) ?? null;
  const evidence = useUsageAndAudit(workspaceId, selectors);
  const activity = useThreadActivity([
    workspaceId,
    ...(evidence.data?.auditEvents.map((event) => event.workspaceId) ?? []),
  ]);
  const { failed: disconnected } = useConnection();

  if (workspaces.isLoading || evidence.isLoading || activity.pending) {
    return (
      <Page>
        <Skeleton lines={8} />
      </Page>
    );
  }

  if (workspaces.isError) {
    return (
      <Page>
        <UsageHeader />
        <InlineAlert
          message="Couldn't load workspaces."
          onRetry={() => void workspaces.refetch()}
        />
      </Page>
    );
  }

  if (requestedUnauthorized) {
    return (
      <Page>
        <UsageHeader />
        <EmptyState
          icon="usage"
          title="Workspace unavailable"
          hint="You don’t have access to the requested Workspace, or it is no longer available. Select an available Workspace to view its usage and audit records."
        />
      </Page>
    );
  }

  if (!workspace) {
    return (
      <Page>
        <UsageHeader />
        <EmptyState
          icon="usage"
          title="No workspace selected"
          hint="Select or create a Workspace to view its usage and governance evidence."
        />
      </Page>
    );
  }

  return (
    <Page>
      <UsageHeader
        actions={
          <>
            <Tag>{projectSafeValue(workspace.name) as string}</Tag>
            {disconnected ? <StatusLight tone="notice">Status may be stale</StatusLight> : null}
          </>
        }
      />

      {evidence.isError ? (
        <InlineAlert
          message="Couldn't load usage and audit records."
          onRetry={() => void evidence.refetch()}
        />
      ) : evidence.data ? (
        <UsageRecords
          evidence={evidence.data}
          activity={activity}
          workspaceId={workspaceId}
          requestedRequestId={requestedRequestId}
          hasNextPage={evidence.hasNextPage}
          isFetchingNextPage={evidence.isFetchingNextPage}
          fetchNextPage={() => void evidence.fetchNextPage()}
        />
      ) : null}
    </Page>
  );
}

function auditEventSearchTitle(event: AuditEventDisplayRow): string {
  return [event.summary || event.action, event.requestId, event.actionLink?.requestId]
    .filter(Boolean)
    .join(' ');
}

function auditEventAttentionOutcome(event: AuditEventDisplayRow): string {
  if (isAttention(event.outcome)) return event.outcome;
  const linkedStatus = event.actionLink?.call?.status;
  return linkedStatus && isAttention(linkedStatus) ? linkedStatus : event.outcome;
}

/**
 * Renders the selected-Workspace Usage & audit header.
 *
 * @param props Optional Workspace and connection-status chips.
 */
function UsageRecords({
  evidence,
  activity,
  workspaceId,
  requestedRequestId,
  hasNextPage,
  isFetchingNextPage,
  fetchNextPage,
}: {
  evidence: NonNullable<ReturnType<typeof useUsageAndAudit>['data']>;
  activity: ReturnType<typeof useThreadActivity>;
  workspaceId: string | null;
  requestedRequestId: string | null;
  hasNextPage: boolean;
  isFetchingNextPage: boolean;
  fetchNextPage: () => void;
}) {
  const safeRequestedId = requestedRequestId
    ? (projectSafeValue(requestedRequestId) as string)
    : null;
  const empty =
    evidence.capabilityCalls.length === 0 &&
    evidence.usageRecords.length === 0 &&
    evidence.auditEvents.length === 0 &&
    evidence.permissionDecisions.length === 0;
  if (empty) {
    return (
      <>
        {safeRequestedId ? (
          <p className="break-all text-xs text-fg-muted">Opened for request {safeRequestedId}.</p>
        ) : null}
        <EmptyState
          icon="usage"
          title="No usage recorded"
          hint="Capability calls and measured usage for this Workspace will appear here."
        />
        <EmptyState
          icon="usage"
          title="No audit events"
          hint="Workspace audit events will appear here as Core records them."
        />
        <EmptyState
          icon="usage"
          title="No permission decisions"
          hint="Workspace permission decisions will appear here as policy is evaluated."
        />
      </>
    );
  }
  return (
    <>
      <LongList
        key={`${workspaceId ?? ''}:${requestedRequestId ?? ''}`}
        initialQuery={requestedRequestId ?? ''}
        initialOpen={Boolean(requestedRequestId)}
        summary={(filter) => {
          const requestNotice = safeRequestedId ? (
            <p key="requested-id-notice" className="break-all text-xs text-fg-muted">
              {filter.query.trim() === requestedRequestId
                ? `Filtering for request ${safeRequestedId}.`
                : `Opened for request ${safeRequestedId}.`}
            </p>
          ) : null;
          const lines = [
            ...evidence.capabilityCalls
              .filter(
                (call) =>
                  isAttention(call.status) &&
                  matchesLoadedRow(filter, {
                    outcome: call.status,
                    title: call.operation,
                    at: call.startedAt,
                  })
              )
              .map((call) => (
                <p key={call.id}>
                  {attentionSentence(attentionClause(call.status), call.operation, call.startedAt)}
                </p>
              )),
            ...evidence.auditEvents
              .filter((event) => {
                const outcome = auditEventAttentionOutcome(event);
                return (
                  isAttention(outcome) &&
                  matchesLoadedRow(filter, {
                    outcome,
                    title: auditEventSearchTitle(event),
                    at: event.recordedAt,
                  })
                );
              })
              .map((event) => {
                const outcome = auditEventAttentionOutcome(event);
                return (
                  <div key={event.id} className="flex flex-col gap-1">
                    <p>
                      {attentionSentence(
                        attentionClause(outcome),
                        event.summary || event.action,
                        event.recordedAt
                      )}
                    </p>
                    <ThreadLink
                      workspaceId={event.workspaceId}
                      threadId={event.threadId}
                      activity={activity.activityFor(event.threadId)}
                    />
                  </div>
                );
              }),
            ...evidence.permissionDecisions
              .filter(
                (decision) =>
                  isAttention(decision.result) &&
                  matchesLoadedRow(filter, {
                    outcome: decision.result,
                    title: decision.action,
                    at: decision.createdAt,
                  })
              )
              .map((decision) => (
                <p key={decision.decisionId}>
                  {attentionSentence(
                    attentionClause(decision.result),
                    decision.action,
                    decision.createdAt
                  )}
                </p>
              )),
          ];
          const hasLoadedMatch =
            lines.length > 0 ||
            evidence.usageRecords.some((record) =>
              matchesLoadedRow(filter, {
                outcome: 'succeeded',
                title: record.measurement,
                at: record.recordedAt,
              })
            ) ||
            evidence.capabilityCalls.some((call) =>
              matchesLoadedRow(filter, {
                outcome: call.status,
                title: call.operation,
                at: call.startedAt,
              })
            ) ||
            evidence.auditEvents.some((event) =>
              matchesLoadedRow(filter, {
                outcome: auditEventAttentionOutcome(event),
                title: auditEventSearchTitle(event),
                at: event.recordedAt,
              })
            ) ||
            evidence.permissionDecisions.some((decision) =>
              matchesLoadedRow(filter, {
                outcome: decision.result,
                title: decision.action,
                at: decision.createdAt,
              })
            );
          return (
            <>
              {requestNotice}
              {lines.length > 0 ? (
                lines
              ) : filterIsActive(filter) && !hasLoadedMatch ? (
                <p>No matching records found.</p>
              ) : (
                <p>Nothing failed, was denied, or needs a decision.</p>
              )}
            </>
          );
        }}
        records={(filter) => (
          <>
            <UsageSection
              id="usage-records"
              title="Usage"
              empty={evidence.usageRecords.length === 0 && evidence.capabilityCalls.length === 0}
            >
              {evidence.usageRecords
                .filter((record) =>
                  matchesLoadedRow(filter, {
                    outcome: 'succeeded',
                    title: record.measurement,
                    at: record.recordedAt,
                  })
                )
                .map((record) => (
                  <UsageRow
                    key={record.id}
                    record={record}
                    workspaceId={record.workspaceId ?? workspaceId}
                    audience={activity.sourceFor(record.threadId)}
                  />
                ))}
              {evidence.capabilityCalls
                .filter((call) =>
                  matchesLoadedRow(filter, {
                    outcome: call.status,
                    title: call.operation,
                    at: call.startedAt,
                  })
                )
                .map((call) => (
                  <CapabilityCallRow
                    key={call.id}
                    call={call}
                    workspaceId={workspaceId}
                    audience={activity.sourceFor(call.threadId)}
                  />
                ))}
            </UsageSection>
            <UsageSection
              id="workspace-audit-events"
              title="Audit events"
              empty={evidence.auditEvents.length === 0}
              emptyTitle="No audit events"
              emptyHint="Workspace audit events will appear here as Core records them."
            >
              {evidence.auditEvents
                .filter((event) =>
                  matchesLoadedRow(filter, {
                    outcome: auditEventAttentionOutcome(event),
                    title: auditEventSearchTitle(event),
                    at: event.recordedAt,
                  })
                )
                .map((event) => (
                  <AuditEventRow
                    key={event.id}
                    event={event}
                    activity={activity.activityFor(event.threadId)}
                    audience={activity.sourceFor(event.threadId)}
                  />
                ))}
            </UsageSection>
            <UsageSection
              id="permission-decisions"
              title="Permission decisions"
              empty={evidence.permissionDecisions.length === 0}
              emptyTitle="No permission decisions"
              emptyHint="Workspace permission decisions will appear here as policy is evaluated."
            >
              {evidence.permissionDecisions
                .filter((decision) =>
                  matchesLoadedRow(filter, {
                    outcome: decision.result,
                    title: decision.action,
                    at: decision.createdAt,
                  })
                )
                .map((decision) => (
                  <PermissionDecisionRow
                    key={decision.decisionId}
                    decision={decision}
                    workspaceId={workspaceId}
                  />
                ))}
            </UsageSection>
          </>
        )}
      />
      {hasNextPage ? (
        <ActionButton
          isQuiet
          className="justify-start px-3"
          isDisabled={isFetchingNextPage}
          onPress={fetchNextPage}
        >
          Load more
        </ActionButton>
      ) : null}
    </>
  );
}

function UsageSection({
  id,
  title,
  empty,
  emptyTitle,
  emptyHint,
  children,
}: {
  id: string;
  title: string;
  empty?: boolean;
  emptyTitle?: string;
  emptyHint?: string;
  children: React.ReactNode;
}) {
  return (
    <section className="flex flex-col gap-3" aria-labelledby={id}>
      <h2 id={id} className="text-eyebrow font-bold tracking-eyebrow text-fg-muted">
        {title}
      </h2>
      {empty ? (
        <EmptyState icon="usage" title={emptyTitle ?? 'No usage recorded'} hint={emptyHint ?? ''} />
      ) : (
        <Card className="py-0">{children}</Card>
      )}
    </section>
  );
}

function UsageHeader({ actions }: { actions?: React.ReactNode }) {
  return (
    <PageHeader
      eyebrow="Workspace"
      title="Usage & audit"
      subtitle="Read-only capability usage, audit events, and permission decisions for the selected Workspace."
      actions={actions}
    />
  );
}

/**
 * Renders one whitelisted capability-call row.
 *
 * @param props Safe capability-call metadata.
 */
function CapabilityCallRow({
  call,
  workspaceId,
  audience,
}: {
  call: CapabilityUsageCallRow;
  workspaceId: string | null;
  audience: ThreadAudience;
}) {
  const status = evidenceStatus(call.status);
  return (
    <ListRow>
      <div className="min-w-0 flex-1">
        <p className="text-sm font-bold text-fg-strong">{call.operation}</p>
        {call.summary ? <p className="text-xs text-fg-muted">{call.summary}</p> : null}
        <p className="text-xs text-fg-muted">{call.family}</p>
        <BackLink
          workspaceId={workspaceId}
          threadId={call.threadId}
          turnId={call.turnId}
          recordedAt={call.startedAt}
          audience={audience}
        />
        <RecordedTime value={call.startedAt} />
      </div>
      <StatusLight tone={status.tone}>{status.label}</StatusLight>
    </ListRow>
  );
}

/**
 * Renders one whitelisted usage row.
 *
 * @param props Safe metering metadata.
 */
function UsageRow({
  record,
  workspaceId,
  audience,
}: {
  record: UsageRecordRow;
  workspaceId: string | null;
  audience: ThreadAudience;
}) {
  return (
    <ListRow>
      <div className="min-w-0 flex-1">
        <p className="text-sm font-bold text-fg-strong">
          <span>{record.measurement}</span> ·{' '}
          <span>
            {record.quantity} {record.unit}
          </span>
        </p>
        <p className="text-xs text-fg-muted">{record.category}</p>
        {record.category === 'llm' ? (
          <p className="text-xs text-fg-muted">Model: {record.modelId ?? 'Not recorded'}</p>
        ) : null}
        <BackLink
          workspaceId={workspaceId}
          threadId={record.threadId}
          turnId={record.turnId}
          recordedAt={record.recordedAt}
          audience={audience}
        />
        <RecordedTime value={record.recordedAt} />
      </div>
    </ListRow>
  );
}
