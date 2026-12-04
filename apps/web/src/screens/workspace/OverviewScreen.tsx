import { ApiCallError, createRequestId, type WorkspaceRecord } from '@openkit/core-client';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { useConnection } from '../../app/core-client';
import { ConversationLoadMore } from '../../app/Sidebar';
import {
  Button,
  Card,
  CountBadge,
  EmptyState,
  Eyebrow,
  Icon,
  type IconName,
  InlineAlert,
  ListRow,
  Page,
  PageHeader,
  Skeleton,
  StatusLight,
  type StatusTone,
} from '../../primitives';
import { outputExceedsInlineOutputCap, utf8ByteLength } from '../../primitives/inline-output';
import { plainApprovalEffect } from '../chat/approval-effect';
import {
  threadPath,
  threadRouteState,
  useConversationNavigation,
  useThreadDashboard,
  useThreadDashboards,
} from '../chat/data';
import { useThreadAudience } from '../chat/timeline/audience';
import { BackLink } from '../chat/timeline/BackLink';
import { fillCopy, timelineCopy } from '../chat/timeline/copy';
import { isDeniedRead } from '../chat/timeline/degraded';
import {
  type AttentionRow,
  attentionDecisionErrorMessage,
  canDecideInline,
  completionLabel,
  inlineAttentionActionLabel,
  isStaleAttentionDecision,
  openHrefForRow,
  sortByWaitingTime,
  useDecideAttention,
  useHumanAttention,
  useMemberWorkspaces,
  useWorkspaceDashboard,
  useWorkspaces,
  type WorkspaceDashboard,
  waitingLabel,
  withoutDeniedReadData,
} from './data';

type ConversationItem = NonNullable<ReturnType<typeof useConversationNavigation>['data']>[number];
type ThreadDashboard = NonNullable<ReturnType<typeof useThreadDashboard>['data']>;
type WorkspaceCompletion = WorkspaceDashboard['recentCompletions'][number];

const ACTIVITY_ICON: Record<ConversationItem['activity'], IconName> = {
  chat: 'chat',
  task: 'agents',
  goal: 'goal',
  unknown: 'info',
};

const ACTIVITY_LABEL: Record<ConversationItem['activity'], string> = {
  chat: 'Chat',
  task: 'Task',
  goal: 'Goal',
  unknown: 'Needs repair',
};

/**
 * Needs you (WP-6, board 07) — decisions and ongoing Tasks and Goals across every
 * Workspace the signed-in user belongs to.
 *
 * Leads with Needs-you attention, then every ongoing Task and Goal from viewer
 * conversation navigation. `attention.list`, `conversation.navigation`, and
 * `workspace.dashboard` each read one Workspace. The screen observes those existing
 * reads for every member Workspace and merges only their rows.
 * Approvals Allow or Deny inline; Goal and Workspace review stay inspect-first. Honors
 * §9.13: skeleton, "You're all caught up", error+retry, and stale counts / disabled
 * actions when disconnected.
 */
export function OverviewScreen() {
  const workspaceDiscovery = useWorkspaces();
  const workspaces = useMemberWorkspaces();
  // The decision mutation and this page stay mounted while member Workspaces arrive
  // or leave. Keyed readers observe the existing per-Workspace queries beside the page.
  const decide = useDecideAttention();
  const { failed: disconnected } = useConnection();
  const memberWorkspaces = workspaces ?? [];
  const readsRef = useRef(new Map<string, WorkspaceOverviewRead>());
  const [readVersion, setReadVersion] = useState(0);
  const refreshReads = useCallback(() => {
    setReadVersion((version) => version + 1);
  }, []);
  const reads = memberWorkspaces.flatMap((workspace) => {
    void readVersion;
    const read = readsRef.current.get(workspace.id);
    return read ? [read] : [];
  });

  return (
    <>
      {memberWorkspaces.map((workspace) => (
        <WorkspaceOverviewReadSlot
          key={workspace.id}
          workspace={workspace}
          readsRef={readsRef}
          onReadChange={refreshReads}
        />
      ))}
      <OverviewBody
        workspaces={memberWorkspaces}
        reads={reads}
        discoveryPending={workspaces === null && !workspaceDiscovery.isError}
        discoveryError={workspaceDiscovery.isError}
        retryDiscovery={() => void workspaceDiscovery.refetch()}
        decide={decide}
        disconnected={disconnected}
      />
    </>
  );
}

type WorkspaceOverviewRead = {
  workspace: WorkspaceRecord;
  attention: ReturnType<typeof useHumanAttention>;
  navigation: ReturnType<typeof useConversationNavigation>;
  workspaceDashboard: ReturnType<typeof useWorkspaceDashboard>;
};

/**
 * The page stays mounted beside one observer per Workspace. Displayed values are that
 * observer's current results. A result's identity refreshes the page; a shared timestamp does not.
 */
function WorkspaceOverviewReadSlot({
  workspace,
  readsRef,
  onReadChange,
}: {
  workspace: WorkspaceRecord;
  readsRef: { current: Map<string, WorkspaceOverviewRead> };
  onReadChange: () => void;
}) {
  const attention = withoutDeniedReadData(useHumanAttention(workspace.id));
  const navigationQuery = withoutDeniedReadData(useConversationNavigation(workspace.id));
  const navigation =
    navigationQuery.isError && isDeniedRead(navigationQuery.error)
      ? { ...navigationQuery, hasNextPage: false }
      : navigationQuery;
  const workspaceDashboard = withoutDeniedReadData(useWorkspaceDashboard(workspace.id));
  readsRef.current.set(workspace.id, { workspace, attention, navigation, workspaceDashboard });
  const revision = readRevision(workspace, attention, navigation, workspaceDashboard);
  const seen = useRef<ReadRevision | null>(null);
  const changed = seen.current === null || !sameRevision(seen.current, revision);
  seen.current = revision;
  useEffect(() => {
    if (changed) onReadChange();
  }, [changed, onReadChange]);
  useEffect(() => {
    const reads = readsRef.current;
    const workspaceId = workspace.id;
    return () => {
      reads.delete(workspaceId);
      onReadChange();
    };
  }, [onReadChange, readsRef, workspace.id]);
  return null;
}

type ReadRevision = {
  workspaceId: string;
  workspaceName: string;
  workspaceKind: WorkspaceRecord['kind'];
  attentionData: unknown;
  attentionError: unknown;
  attentionFetchStatus: string;
  attentionFetching: boolean;
  attentionStatus: string;
  navigationItems: readonly unknown[] | undefined;
  navigationError: unknown;
  navigationFetchStatus: string;
  navigationFetching: boolean;
  navigationHasNextPage: boolean;
  navigationFetchingNextPage: boolean;
  navigationStatus: string;
  dashboardData: unknown;
  dashboardError: unknown;
  dashboardFetchStatus: string;
  dashboardFetching: boolean;
  dashboardStatus: string;
};

function readRevision(
  workspace: WorkspaceRecord,
  attention: WorkspaceOverviewRead['attention'],
  navigation: WorkspaceOverviewRead['navigation'],
  workspaceDashboard: WorkspaceOverviewRead['workspaceDashboard']
): ReadRevision {
  return {
    workspaceId: workspace.id,
    workspaceName: workspace.name,
    workspaceKind: workspace.kind,
    attentionData: attention.data,
    attentionError: attention.error,
    attentionFetchStatus: attention.fetchStatus,
    attentionFetching: attention.isFetching,
    attentionStatus: attention.status,
    navigationItems: navigation.data,
    navigationError: navigation.error,
    navigationFetchStatus: navigation.fetchStatus,
    navigationFetching: navigation.isFetching,
    navigationHasNextPage: navigation.hasNextPage,
    navigationFetchingNextPage: navigation.isFetchingNextPage,
    navigationStatus: navigation.status,
    dashboardData: workspaceDashboard.data,
    dashboardError: workspaceDashboard.error,
    dashboardFetchStatus: workspaceDashboard.fetchStatus,
    dashboardFetching: workspaceDashboard.isFetching,
    dashboardStatus: workspaceDashboard.status,
  };
}

/** Navigation flattens pages into a new array each render; the items themselves stay put. */
function sameItems(
  left: readonly unknown[] | undefined,
  right: readonly unknown[] | undefined
): boolean {
  if (left === right) return true;
  if (!left || !right || left.length !== right.length) return false;
  return left.every((item, index) => item === right[index]);
}

function sameRevision(left: ReadRevision, right: ReadRevision): boolean {
  return (
    left.workspaceId === right.workspaceId &&
    left.workspaceName === right.workspaceName &&
    left.workspaceKind === right.workspaceKind &&
    left.attentionData === right.attentionData &&
    left.attentionError === right.attentionError &&
    left.attentionFetchStatus === right.attentionFetchStatus &&
    left.attentionFetching === right.attentionFetching &&
    left.attentionStatus === right.attentionStatus &&
    sameItems(left.navigationItems, right.navigationItems) &&
    left.navigationError === right.navigationError &&
    left.navigationFetchStatus === right.navigationFetchStatus &&
    left.navigationFetching === right.navigationFetching &&
    left.navigationHasNextPage === right.navigationHasNextPage &&
    left.navigationFetchingNextPage === right.navigationFetchingNextPage &&
    left.navigationStatus === right.navigationStatus &&
    left.dashboardData === right.dashboardData &&
    left.dashboardError === right.dashboardError &&
    left.dashboardFetchStatus === right.dashboardFetchStatus &&
    left.dashboardFetching === right.dashboardFetching &&
    left.dashboardStatus === right.dashboardStatus
  );
}

/** Compares text in descending code-unit order for ISO instants and durable identifiers. */
function compareDescendingText(left: string, right: string): number {
  if (left === right) return 0;
  return left > right ? -1 : 1;
}

/**
 * Applies the navigation contract's active-first, newest-first order across Workspaces.
 * Exact ties inside one Workspace keep the server read's order, which already owns the
 * Thread-id tie-break; only a cross-Workspace tie needs a local deterministic tie-break.
 */
function compareConversationActivity(left: ConversationItem, right: ConversationItem): number {
  const leftWorkspace = left.thread.owner.kind === 'workspace' ? left.thread.owner.workspaceId : '';
  const rightWorkspace =
    right.thread.owner.kind === 'workspace' ? right.thread.owner.workspaceId : '';
  return (
    Number(right.state !== 'idle') - Number(left.state !== 'idle') ||
    compareDescendingText(left.lastActivityAt, right.lastActivityAt) ||
    (leftWorkspace === rightWorkspace
      ? 0
      : compareDescendingText(left.thread.id, right.thread.id) ||
        compareDescendingText(leftWorkspace, rightWorkspace))
  );
}

/** Keeps the existing single-Workspace failure copy and names the owner when several are shown. */
function readErrorMessage(message: string, workspaceName: string, severalWorkspaces: boolean) {
  return severalWorkspaces ? `${message} in ${workspaceName}.` : `${message}.`;
}

/** Merges the per-Workspace read projections while preserving each read's own retry lifecycle. */
function OverviewBody({
  workspaces,
  reads,
  discoveryPending,
  discoveryError,
  retryDiscovery,
  decide,
  disconnected,
}: {
  workspaces: readonly WorkspaceRecord[];
  reads: readonly WorkspaceOverviewRead[];
  discoveryPending: boolean;
  discoveryError: boolean;
  retryDiscovery: () => void;
  decide: ReturnType<typeof useDecideAttention>;
  disconnected: boolean;
}) {
  const severalWorkspaces = workspaces.length > 1;
  const showWelcome =
    !discoveryPending &&
    !discoveryError &&
    !workspaces.some((workspace) => workspace.kind !== 'personal');
  const workspaceById = new Map(workspaces.map((workspace) => [workspace.id, workspace] as const));
  const attentionReadByWorkspace = new Map(
    reads.map((read) => [read.workspace.id, read.attention] as const)
  );
  const attentionRows = sortByWaitingTime(reads.flatMap((read) => read.attention.data ?? []));
  const conversations = reads
    .flatMap((read) => read.navigation.data ?? [])
    .toSorted(compareConversationActivity);
  const audience = useThreadAudience(attentionRows.map((row) => row.workspaceId));

  const work = conversations.filter((item) => item.activity === 'task' || item.activity === 'goal');
  const ongoing = work.filter((item) => item.state === 'working' || item.state === 'needs-you');
  const dashboardRows = work.filter(
    (item) => item.activity === 'task' && (item.state === 'working' || item.state === 'idle')
  );
  const dashboards = useThreadDashboards(
    dashboardRows.map((item) => ({
      workspaceId: item.thread.owner.kind === 'workspace' ? item.thread.owner.workspaceId : null,
      threadId: item.thread.id,
      enabled: item.thread.owner.kind === 'workspace',
      poll: item.state === 'idle' ? ('while-active' as const) : true,
    }))
  );
  // A terminal idle dashboard does not poll, so navigation's activity timestamp is the
  // bounded trigger that rereads it when the thread saw new activity meanwhile. The newer
  // activity stays unresolved until a dashboard read succeeds: the trigger records the
  // observation instant it superseded, and only a newer successful read clears it, so a
  // failed refresh neither counts as seen nor passes the stale cache off as current.
  const idleActivityRef = useRef(
    new Map<string, { activityAt: string; baseline: string | null | undefined }>()
  );
  useEffect(() => {
    dashboardRows.forEach((item, index) => {
      if (item.state !== 'idle' || item.thread.owner.kind !== 'workspace') {
        idleActivityRef.current.delete(item.thread.id);
        return;
      }
      const result = dashboards[index];
      const entry = idleActivityRef.current.get(item.thread.id);
      if (!entry) {
        idleActivityRef.current.set(item.thread.id, {
          activityAt: item.lastActivityAt,
          baseline: undefined,
        });
        return;
      }
      if (entry.activityAt !== item.lastActivityAt) {
        entry.activityAt = item.lastActivityAt;
        entry.baseline = result?.kind === 'observed' ? result.observedAt : null;
        void result?.refetch();
        return;
      }
      if (
        entry.baseline !== undefined &&
        result?.kind === 'observed' &&
        result.observedAt !== entry.baseline
      ) {
        entry.baseline = undefined;
      }
    });
  });
  const rowReads = dashboardRows.map((item, index) =>
    rowDashboardRead(
      dashboards[index],
      idleActivityRef.current.get(item.thread.id)?.baseline !== undefined
    )
  );
  const readByThread = new Map(
    dashboardRows.map((item, index) => [item.thread.id, rowReads[index]!] as const)
  );
  const retryStatusReads = () => {
    dashboards.forEach((result, index) => {
      if (rowReads[index]?.unavailable) void result?.refetch();
    });
  };
  const statusReadUnavailable = rowReads.some((read) => read.unavailable);
  const inProgress = work.filter((item) => {
    if (item.state === 'working') return true;
    if (item.state !== 'idle' || item.activity !== 'task') return false;
    return workRowStatus(item, readByThread.get(item.thread.id)).visible;
  });
  const attentionThreadIds = new Set(
    attentionRows.flatMap((row) => {
      const id = row.threadId ?? ('threadId' in row.source ? row.source.threadId : null);
      return id ? [id] : [];
    })
  );
  const extraNeedsYou = ongoing.filter(
    (item) => item.state === 'needs-you' && !attentionThreadIds.has(item.thread.id)
  );
  const conversationByThread = new Map(conversations.map((item) => [item.thread.id, item]));
  const recentCompletions = reads
    .flatMap((read) =>
      (read.workspaceDashboard.data?.recentCompletions ?? []).map((completion) => ({
        workspaceId: read.workspace.id,
        completion,
      }))
    )
    .toSorted(
      (left, right) =>
        compareDescendingText(left.completion.completedAt, right.completion.completedAt) ||
        compareDescendingText(left.completion.threadId, right.completion.threadId) ||
        compareDescendingText(left.completion.turnId, right.completion.turnId)
    );
  const needsYouCount = attentionRows.length + extraNeedsYou.length;
  const attentionLoading = discoveryPending || reads.some((read) => read.attention.isLoading);
  const navigationLoading = discoveryPending || reads.some((read) => read.navigation.isLoading);
  const workspaceDashboardLoading =
    discoveryPending || reads.some((read) => read.workspaceDashboard.isLoading);
  const attentionErrors = reads.filter((read) => read.attention.isError);
  const navigationErrors = reads.filter((read) => read.navigation.isError);
  const workspaceDashboardErrors = reads.filter((read) => read.workspaceDashboard.isError);
  const caughtUp =
    !discoveryPending &&
    !discoveryError &&
    reads.every((read) => read.attention.isSuccess) &&
    reads.every((read) => read.navigation.isSuccess) &&
    needsYouCount === 0;
  const showAttentionSkeleton =
    attentionLoading && attentionRows.length === 0 && extraNeedsYou.length === 0;

  const decisionWorkspaceId = decide.variables?.row.workspaceId ?? null;
  const decisionRead = reads.find((read) => read.workspace.id === decisionWorkspaceId);
  const currentDecision = Boolean(
    decisionWorkspaceId && workspaces.some((workspace) => workspace.id === decisionWorkspaceId)
  );
  const accessDenied =
    decide.error instanceof ApiCallError && decide.error.code === 'workspace_access_denied';

  const retryDecision = () => {
    if (!currentDecision) return;
    if (isStaleAttentionDecision(decide.error)) {
      decide.reset();
      void decisionRead?.attention.refetch();
      void decisionRead?.navigation.refetch();
      return;
    }
    if (decide.variables) {
      decide.mutate(decide.variables);
    }
  };

  return (
    <Page>
      <PageHeader
        title="Needs you"
        subtitle="Ongoing Tasks and Goals, and anything that needs a decision."
        actions={
          <span className="flex items-center gap-2">
            {showWelcome ? (
              <Link
                to="/first-run"
                className="inline-flex h-7 items-center rounded-full border border-border bg-card px-3 text-xs font-bold text-fg outline-none hover:bg-sunken focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-focus"
              >
                Welcome
              </Link>
            ) : null}
            <CountBadge count={needsYouCount} label="need you" />
            {disconnected ? <StatusLight tone="notice">Counts may be stale</StatusLight> : null}
          </span>
        }
      />

      <section className="flex flex-col gap-2">
        <p className="text-xs text-fg-muted">Longest waiting first</p>

        {currentDecision && decide.isError ? (
          <InlineAlert
            message={attentionDecisionErrorMessage(decide.error)}
            onRetry={disconnected || accessDenied ? undefined : retryDecision}
          />
        ) : null}

        {discoveryError ? (
          <InlineAlert message="Couldn't load workspaces." onRetry={retryDiscovery} />
        ) : null}
        {showAttentionSkeleton ? <Skeleton lines={4} /> : null}
        {attentionErrors.map((read) => (
          <InlineAlert
            key={read.workspace.id}
            message={readErrorMessage(
              "Couldn't load what needs you",
              read.workspace.name,
              severalWorkspaces
            )}
            onRetry={() => void read.attention.refetch()}
          />
        ))}
        {!showAttentionSkeleton && caughtUp ? (
          <EmptyState
            icon="home"
            title="You're all caught up"
            hint="When something needs a decision, it will show up here."
          />
        ) : null}
        {needsYouCount > 0 ? (
          <Card className="p-0 px-4">
            {attentionRows.map((row) => (
              <AttentionListRow
                key={`${row.workspaceId}:${row.id}`}
                row={row}
                workspaceLabel={
                  severalWorkspaces ? workspaceById.get(row.workspaceId)?.name : undefined
                }
                audience={audience}
                conversation={
                  conversationByThread.get(
                    row.threadId ?? ('threadId' in row.source ? (row.source.threadId ?? '') : '')
                  ) ?? null
                }
                disabled={Boolean(
                  disconnected ||
                    (currentDecision &&
                      (decide.isPending ||
                        (decide.isError && decide.variables?.row.id === row.id))) ||
                    attentionReadByWorkspace.get(row.workspaceId)?.isFetching
                )}
                onDecide={(action) => decide.mutate({ row, action, requestId: createRequestId() })}
              />
            ))}
            {extraNeedsYou.map((item) => (
              <ConversationWorkRow
                key={item.thread.id}
                item={item}
                workspaceLabel={
                  severalWorkspaces && item.thread.owner.kind === 'workspace'
                    ? workspaceById.get(item.thread.owner.workspaceId)?.name
                    : undefined
                }
                read={readByThread.get(item.thread.id)}
              />
            ))}
          </Card>
        ) : null}
      </section>

      {navigationLoading || navigationErrors.length > 0 || inProgress.length > 0 ? (
        <section className="flex flex-col gap-2">
          <Eyebrow>In progress</Eyebrow>
          {navigationLoading && inProgress.length === 0 ? <Skeleton lines={4} /> : null}
          {navigationErrors.map((read) => (
            <InlineAlert
              key={read.workspace.id}
              message={readErrorMessage(
                "Couldn't load ongoing work",
                read.workspace.name,
                severalWorkspaces
              )}
              onRetry={() => void read.navigation.refetch()}
            />
          ))}
          {inProgress.length > 0 ? (
            <>
              {statusReadUnavailable ? (
                <InlineAlert message="Couldn't load task status." onRetry={retryStatusReads} />
              ) : null}
              <Card className="p-0 px-4">
                {inProgress.map((item) => (
                  <ConversationWorkRow
                    key={item.thread.id}
                    item={item}
                    workspaceLabel={
                      severalWorkspaces && item.thread.owner.kind === 'workspace'
                        ? workspaceById.get(item.thread.owner.workspaceId)?.name
                        : undefined
                    }
                    read={readByThread.get(item.thread.id)}
                  />
                ))}
              </Card>
            </>
          ) : null}
        </section>
      ) : null}

      {workspaceDashboardLoading ||
      workspaceDashboardErrors.length > 0 ||
      recentCompletions.length > 0 ? (
        <section className="flex flex-col gap-2">
          <Eyebrow>Finished recently</Eyebrow>
          {workspaceDashboardLoading && recentCompletions.length === 0 ? (
            <Skeleton lines={2} />
          ) : null}
          {workspaceDashboardErrors.map((read) => (
            <InlineAlert
              key={read.workspace.id}
              message={readErrorMessage(
                "Couldn't load finished work",
                read.workspace.name,
                severalWorkspaces
              )}
              onRetry={() => void read.workspaceDashboard.refetch()}
            />
          ))}
          {recentCompletions.length > 0 ? (
            <Card className="p-0 px-4">
              {recentCompletions.map(({ workspaceId, completion }) => (
                <CompletionRow
                  key={`${workspaceId}:${completion.threadId}:${completion.turnId}`}
                  workspaceId={workspaceId}
                  workspaceLabel={
                    severalWorkspaces ? workspaceById.get(workspaceId)?.name : undefined
                  }
                  completion={completion}
                  conversation={conversationByThread.get(completion.threadId) ?? null}
                />
              ))}
            </Card>
          ) : null}
        </section>
      ) : null}
      {reads.map((read) => (
        <ConversationLoadMore
          key={read.workspace.id}
          navigation={read.navigation}
          label={severalWorkspaces ? `Load more in ${read.workspace.name}` : undefined}
        />
      ))}
    </Page>
  );
}

function attentionThread(row: AttentionRow): { threadId: string | null; turnId: string | null } {
  if (row.threadId) return { threadId: row.threadId, turnId: row.turnId ?? null };
  if ('threadId' in row.source && typeof row.source.threadId === 'string') {
    const turnId =
      'turnId' in row.source && typeof row.source.turnId === 'string' ? row.source.turnId : null;
    return { threadId: row.source.threadId, turnId };
  }
  return { threadId: null, turnId: null };
}

function AttentionListRow({
  row,
  workspaceLabel,
  conversation,
  audience,
  disabled,
  onDecide,
}: {
  row: AttentionRow;
  workspaceLabel?: string;
  conversation: ConversationItem | null;
  audience: ReturnType<typeof useThreadAudience>;
  disabled: boolean;
  onDecide: (action: AttentionRow['actions'][number]) => void;
}) {
  const openHref = openHrefForRow(row);
  const approval = row.source.type === 'approval' ? row.source : null;
  const dashboard = useThreadDashboard(
    approval?.workspaceId ?? null,
    approval?.threadId ?? '',
    Boolean(approval)
  );
  const request = dashboard.data?.pendingRequests?.find(
    (candidate) => candidate.requestId === approval?.approvalRequestId
  );
  const effect = dashboard.isSuccess && !dashboard.isError ? request?.approvalEffect : undefined;
  const sourceEffectOversized =
    effect?.status === 'available' &&
    (outputExceedsInlineOutputCap(utf8ByteLength(effect.summary)) ||
      outputExceedsInlineOutputCap(utf8ByteLength(effect.detail)));
  const plainEffect =
    effect?.status === 'available' && !sourceEffectOversized ? plainApprovalEffect(effect) : null;
  const effectOversized = Boolean(
    sourceEffectOversized ||
      (plainEffect && outputExceedsInlineOutputCap(utf8ByteLength(plainEffect.detailText)))
  );
  const effectAvailable = Boolean(plainEffect && !effectOversized);
  const decidable = row.actions.filter(
    (action) =>
      canDecideInline(row, action) &&
      (!approval ||
        (request?.state === 'pending' &&
          request.canRespond === true &&
          (action.kind !== 'grant_approval' || effectAvailable)))
  );
  const showOpen =
    openHref &&
    (decidable.length === 0 || row.actions.some((action) => action.kind === 'open_thread'));
  const activity = conversation?.activity;
  const detail = [
    workspaceLabel,
    conversation ? (conversation.thread.name ?? 'Untitled conversation') : null,
    waitingLabel(row.createdAt),
    row.summary,
  ]
    .filter((part): part is string => Boolean(part))
    .join(' · ');

  return (
    <ListRow className="flex-wrap items-start sm:items-center">
      {activity ? <Icon name={ACTIVITY_ICON[activity]} label={ACTIVITY_LABEL[activity]} /> : null}
      <div className="min-w-0 flex-1">
        <h3 className="text-sm font-bold text-fg-strong">{row.title}</h3>
        <BackLink
          workspaceId={row.workspaceId}
          threadId={attentionThread(row).threadId}
          turnId={attentionThread(row).turnId}
          audience={audience.sourceFor(attentionThread(row).threadId)}
        />
        <p className="mt-0.5 text-xs text-fg-muted">{detail}</p>
        {approval &&
          (plainEffect && !effectOversized ? (
            <section aria-label="Complete exact effect">
              <p className="overflow-auto whitespace-pre-wrap break-all">
                {plainEffect.detailText}
              </p>
            </section>
          ) : (
            <p>
              Exact effect unavailable; approval disabled
              {effectOversized
                ? ': The complete effect is over 1 MB.'
                : effect?.status === 'unavailable'
                  ? `: ${effect.reason}`
                  : ': Complete detail has not been loaded.'}
            </p>
          ))}
      </div>
      {conversation ? (
        <StatusLight tone={conversation.state === 'needs-you' ? 'notice' : 'informative'}>
          {statusLabel(conversation.state)}
        </StatusLight>
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        {decidable.map((action) => (
          <Button
            key={action.kind}
            size="sm"
            variant={
              action.kind === 'grant_approval' || action.kind === 'accept_review'
                ? 'accent'
                : 'secondary'
            }
            isDisabled={disabled || action.disabled}
            onPress={() => onDecide(action)}
          >
            {inlineAttentionActionLabel(action)}
          </Button>
        ))}
        {showOpen && openHref ? (
          <Link
            to={openHref}
            state={activity ? threadRouteState(activity) : undefined}
            aria-label={openLabelFor(openHref, activity)}
            className="inline-flex h-7 items-center rounded-full border border-border bg-card px-3 text-xs font-bold text-fg outline-none hover:bg-sunken focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-focus"
          >
            Open
          </Link>
        ) : null}
      </div>
    </ListRow>
  );
}

/** Displays one completed Turn from the Workspace dashboard's bounded recent-completion projection. */
function CompletionRow({
  workspaceId,
  workspaceLabel,
  completion,
  conversation,
}: {
  workspaceId: string;
  workspaceLabel?: string;
  completion: WorkspaceCompletion;
  conversation: ConversationItem | null;
}) {
  const href = threadPath(workspaceId, completion.threadId);
  const activity = conversation?.activity;
  const detail = workspaceLabel
    ? [workspaceLabel, completionLabel(completion.completedAt)]
    : [completionLabel(completion.completedAt)];
  if (completion.artifactCount > 0) {
    detail.push(`${completion.artifactCount} artifact${completion.artifactCount === 1 ? '' : 's'}`);
  }
  if (completion.summary) detail.push(completion.summary);

  return (
    <ListRow className="flex-wrap items-start sm:items-center">
      {activity ? <Icon name={ACTIVITY_ICON[activity]} label={ACTIVITY_LABEL[activity]} /> : null}
      <div className="min-w-0 flex-1">
        <h3 title={completion.title} className="line-clamp-2 text-sm font-bold text-fg-strong">
          {completion.title}
        </h3>
        <p className="mt-0.5 text-xs text-fg-muted">{detail.join(' · ')}</p>
      </div>
      <StatusLight tone="positive">Completed</StatusLight>
      <div className="flex flex-wrap items-center gap-2">
        <Link
          to={href}
          state={activity ? threadRouteState(activity) : undefined}
          aria-label={openLabelFor(href, activity)}
          className="inline-flex h-7 items-center rounded-full border border-border bg-card px-3 text-xs font-bold text-fg outline-none hover:bg-sunken focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-focus"
        >
          Open
        </Link>
      </div>
    </ListRow>
  );
}

/** Displays one current Task or Goal with its mode-specific destination. */
function ConversationWorkRow({
  item,
  workspaceLabel,
  read,
}: {
  item: ConversationItem;
  workspaceLabel?: string;
  read?: ThreadDashboardRead;
}) {
  const threadWorkspaceId =
    item.thread.owner.kind === 'workspace' ? item.thread.owner.workspaceId : null;
  const href = threadWorkspaceId ? threadPath(threadWorkspaceId, item.thread.id) : null;
  const title = item.thread.name ?? ACTIVITY_LABEL[item.activity];
  const status = workRowStatus(item, read);
  if (!status.visible) return null;

  return (
    <ListRow className="flex-wrap items-start sm:items-center">
      <Icon name={ACTIVITY_ICON[item.activity]} label={ACTIVITY_LABEL[item.activity]} />
      <div className="min-w-0 flex-1">
        <h3 title={title} className="line-clamp-2 text-sm font-bold text-fg-strong">
          {title}
        </h3>
        <p className="mt-0.5 text-xs text-fg-muted">
          {[workspaceLabel, ACTIVITY_LABEL[item.activity], status.label, status.detail]
            .filter((part): part is string => Boolean(part))
            .join(' · ')}
        </p>
      </div>
      <StatusLight tone={status.tone}>{status.label}</StatusLight>
      <div className="flex flex-wrap items-center gap-2">
        {href ? (
          <Link
            to={href}
            state={threadRouteState(item.activity)}
            aria-label={openLabelFor(href, item.activity)}
            className="inline-flex h-7 items-center rounded-full border border-border bg-card px-3 text-xs font-bold text-fg outline-none hover:bg-sunken focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-focus"
          >
            Open
          </Link>
        ) : null}
      </div>
    </ListRow>
  );
}

/** Reads the dashboard's current Turn status, using the latest Turn when the Now projection is absent. */
function dashboardTurnStatus(dashboard: ThreadDashboard): string | undefined {
  return dashboard.now?.status ?? dashboard.turns.at(-1)?.status;
}

type ThreadDashboardResult = ReturnType<typeof useThreadDashboards>[number];
type ThreadDashboardRead = { dashboard: ThreadDashboard | undefined; unavailable: boolean };

/** The dashboard of a navigation-listed Thread is admitted only while the read is; 404 is the server's opaque projection of a missing or invisible Thread. */
function isUnadmittedDashboardRead(error: unknown): boolean {
  return isDeniedRead(error) || (error instanceof ApiCallError && error.status === 404);
}

/**
 * Folds one observed dashboard read into the row inputs. Admission refusal drops the
 * projection quietly and a recoverable failure with no usable data is unavailable rather
 * than a pretend successful read. Retained data stays through a recoverable refresh error
 * only while nothing proves it stale: unresolved newer navigation activity means the cached
 * Turn can no longer speak for the thread, so the row is unavailable with retry instead.
 */
function rowDashboardRead(
  result: ThreadDashboardResult | undefined,
  pendingActivity = false
): ThreadDashboardRead {
  if (!result) return { dashboard: undefined, unavailable: false };
  if (result.kind === 'observed') {
    if (isUnadmittedDashboardRead(result.refreshError))
      return { dashboard: undefined, unavailable: false };
    if (pendingActivity && result.refreshError) return { dashboard: undefined, unavailable: true };
    return { dashboard: result.data, unavailable: false };
  }
  if (result.kind === 'failed' && !isUnadmittedDashboardRead(result.error))
    return { dashboard: undefined, unavailable: true };
  return { dashboard: undefined, unavailable: false };
}

/** Projects the current task status already exposed by the Thread dashboard onto one work row. */
function workRowStatus(
  item: ConversationItem,
  read: ThreadDashboardRead | undefined
): { label: string; detail: string | null; tone: StatusTone; visible: boolean } {
  const fallback = {
    label: statusLabel(item.state),
    detail: null,
    tone: item.state === 'needs-you' ? ('notice' as const) : ('informative' as const),
    visible: item.state !== 'idle',
  };
  if (item.activity !== 'task') return fallback;
  if (read?.unavailable) {
    return { label: timelineCopy.statusUnknown, detail: null, tone: 'notice', visible: true };
  }
  const dashboard = read?.dashboard;
  if (!dashboard) return fallback;

  const status = dashboardTurnStatus(dashboard);
  if (status === 'pending') {
    const queuePosition = dashboard.now?.queuePosition ?? null;
    const ahead =
      queuePosition != null && queuePosition > 1
        ? fillCopy(timelineCopy.queueAhead, { count: queuePosition - 1 })
        : null;
    return {
      label: 'Queued',
      detail: ahead ? `${timelineCopy.waitingForWorker} · ${ahead}` : timelineCopy.waitingForWorker,
      tone: 'notice',
      visible: true,
    };
  }
  if (status === 'running') {
    return { label: timelineCopy.statusRunning, detail: null, tone: 'informative', visible: true };
  }
  if (status === 'failed') {
    const turn = dashboard.turns.find((candidate) => candidate.id === dashboard.now?.turnId);
    return {
      label: timelineCopy.statusFailed,
      detail: turn?.error?.presentation?.summary ?? null,
      tone: 'negative',
      visible: true,
    };
  }
  return fallback;
}

/** Labels the current navigation state. */
function statusLabel(state: ConversationItem['state']): string {
  if (state === 'working') return 'Working';
  if (state === 'needs-you') return 'Needs you';
  return 'Idle';
}

/** Gives each contextual destination an accessible link name. */
function openLabelFor(href: string, activity: ConversationItem['activity'] | undefined): string {
  const path = href.split('?')[0] ?? '';
  if (path === '/workspace-changes') return 'Open workspace changes';
  // An Artifact review lives only under a Goal.
  if (/^\/w\/[^/]+\/t\/[^/]+\/artifacts\/[^/]+$/.test(path)) return 'Open goal';
  if (!/^\/w\/[^/]+\/t\/[^/]+$/.test(path)) return 'Open thread';
  if (activity === 'goal') return 'Open goal';
  if (activity === 'task') return 'Open task';
  return 'Open thread';
}
