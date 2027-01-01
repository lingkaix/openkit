import { ApiCallError, type WorkspaceRecord } from '@openkit/core-client';
import { useEffect, useRef, useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { useConnection } from '../../app/core-client';
import { ConversationLoadMore } from '../../app/Sidebar';
import { threadActivityIcon, threadActivityLabel } from '../../app/sidebar/thread-tree';
import {
  Button,
  Card,
  CountBadge,
  EmptyState,
  Eyebrow,
  Icon,
  InlineAlert,
  ListRow,
  Page,
  PageHeader,
  Skeleton,
  StatusLight,
  type StatusTone,
} from '../../primitives';
import {
  type DecisionResult,
  presentConversationNavigation,
  threadPath,
  threadRouteState,
  type useConversationNavigation,
  type useThreadDashboard,
  useThreadDashboards,
} from '../chat/data';
import { useThreadAudience } from '../chat/timeline/audience';
import { BackLink } from '../chat/timeline/BackLink';
import { timelineCopy } from '../chat/timeline/copy';
import { isDeniedRead } from '../chat/timeline/degraded';
import { formatStartWaitText } from '../chat/timeline/now';
import { PhoneSheetFrame } from '../chat/timeline/PhoneChrome';
import { useCorrectedTimelineNow } from '../chat/timeline/time';
import { ArtifactReviewPanel } from '../goal/ArtifactReviewScreen';
import { usePhoneLayout } from '../settings/LongList';
import { useWorkspaceStore } from '../workspace-store';
import {
  type AttentionRow,
  completionLabel,
  isSupportedKnowledgeProposalOwnerScope,
  isWorkspaceKnowledgeProposalSource,
  knowledgeProposalOwnerLabel,
  openHrefForRow,
  sortByWaitingTime,
  useMemberWorkspaces,
  useSubmitKnowledgeProposalDecision,
  useWorkspaceOverviewReads,
  useWorkspaces,
  type WorkspaceDashboard,
  type WorkspaceOverviewObservation,
  waitingLabel,
  withoutDeniedReadData,
} from './data';
import { KnowledgeProposalReview, UnlistedDecisions } from './KnowledgeProposalRow';
import { RequestDecision } from './RequestDecision';

type ConversationItem = NonNullable<ReturnType<typeof useConversationNavigation>['data']>[number];
type ThreadDashboard = NonNullable<ReturnType<typeof useThreadDashboard>['data']>;
type WorkspaceCompletion = WorkspaceDashboard['recentCompletions'][number];

/**
 * Needs you (WP-6, board 07) — decisions and ongoing Tasks and Goals across every
 * Workspace the signed-in user belongs to.
 *
 * Leads with Needs-you attention, then every ongoing Task and Goal from viewer
 * conversation navigation. `attention.list`, `conversation.navigation`, and
 * `workspace.dashboard` each read one Workspace. The screen observes those existing
 * reads for every member Workspace and merges only their rows.
 * Open one exact request or review at a time. Goal and Workspace reviews keep their own links. Honors
 * §9.13: skeleton, "You're all caught up", error+retry, and stale counts / disabled
 * actions when disconnected.
 */
export function OverviewScreen() {
  const workspaceDiscovery = useWorkspaces();
  const workspaces = useMemberWorkspaces();
  const { failed: disconnected } = useConnection();
  const memberWorkspaces = workspaces ?? [];
  const observed = useWorkspaceOverviewReads(memberWorkspaces);
  const observedById = new Map(observed.map((item) => [item.workspaceId, item] as const));
  const reads = memberWorkspaces.flatMap((workspace) => {
    const current = observedById.get(workspace.id);
    return current ? [overviewRead(workspace, current)] : [];
  });
  const waitingForObservers = memberWorkspaces.length > 0 && observed.length === 0;

  return (
    <OverviewBody
      workspaces={memberWorkspaces}
      reads={reads}
      discoveryPending={(workspaces === null && !workspaceDiscovery.isError) || waitingForObservers}
      discoveryError={workspaceDiscovery.isError}
      retryDiscovery={() => void workspaceDiscovery.refetch()}
      disconnected={disconnected}
    />
  );
}

type WorkspaceOverviewRead = {
  workspace: WorkspaceRecord;
  attention: ReturnType<typeof withoutDeniedReadData<WorkspaceOverviewObservation['attention']>>;
  navigation: ReturnType<
    typeof presentConversationNavigation<WorkspaceOverviewObservation['navigation']>
  >;
  workspaceDashboard: ReturnType<
    typeof withoutDeniedReadData<WorkspaceOverviewObservation['dashboard']>
  >;
};

/** Projects one observer snapshot through the same denied-read wrappers as the hooks. */
function overviewRead(
  workspace: WorkspaceRecord,
  current: WorkspaceOverviewObservation
): WorkspaceOverviewRead {
  const attention = withoutDeniedReadData(current.attention);
  const navigationQuery = withoutDeniedReadData(presentConversationNavigation(current.navigation));
  const navigation =
    navigationQuery.isError && isDeniedRead(navigationQuery.error)
      ? { ...navigationQuery, hasNextPage: false }
      : navigationQuery;
  const workspaceDashboard = withoutDeniedReadData(current.dashboard);
  return { workspace, attention, navigation, workspaceDashboard };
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
  disconnected,
}: {
  workspaces: readonly WorkspaceRecord[];
  reads: readonly WorkspaceOverviewRead[];
  discoveryPending: boolean;
  discoveryError: boolean;
  retryDiscovery: () => void;
  disconnected: boolean;
}) {
  const knowledge = useSubmitKnowledgeProposalDecision();
  const phone = usePhoneLayout();
  const [selection, select] = useState<{ key: string; index: number } | null>(null);
  const [outcome, setOutcome] = useState<
    (DecisionResult & { workspaceId: string; key: string }) | null
  >(null);
  const waiting = useRef<HTMLElement>(null);
  const severalWorkspaces = workspaces.length > 1;
  const showWelcome =
    !discoveryPending &&
    !discoveryError &&
    !workspaces.some((workspace) => workspace.kind !== 'personal');
  const workspaceById = new Map(workspaces.map((workspace) => [workspace.id, workspace] as const));
  const created = workspaceById.get(useLocation().state?.createdWorkspaceId);
  const attentionReadByWorkspace = new Map(
    reads.map((read) => [read.workspace.id, read.attention] as const)
  );
  const attentionRows = sortByWaitingTime(reads.flatMap((read) => read.attention.data ?? []));
  const disappeared =
    selection && !attentionRows.some((row) => attentionKey(row) === selection.key);
  useEffect(() => {
    if (!selection || !disappeared) return;
    select(null);
    const targets = waiting.current?.querySelectorAll<HTMLButtonElement>('[data-review-request]');
    const next = targets?.[Math.min(selection.index, targets.length - 1)];
    (next ?? waiting.current)?.focus();
  }, [selection, disappeared]);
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
                Set up OpenKit
              </Link>
            ) : null}
            <CountBadge count={needsYouCount} label="need you" />
            {discoveryError || attentionErrors.length > 0 || navigationErrors.length > 0 ? (
              <StatusLight tone="notice">Count incomplete</StatusLight>
            ) : null}
            {disconnected ? <StatusLight tone="notice">Counts may be stale</StatusLight> : null}
          </span>
        }
      />

      {reads.map(({ workspace }) => (
        <UnlistedDecisions key={workspace.id} decision={knowledge} workspaceId={workspace.id} />
      ))}
      <section
        ref={waiting}
        tabIndex={-1}
        aria-label="Waiting for you"
        className="flex flex-col gap-2"
      >
        {created ? (
          <p role="status" className="wrap-anywhere">
            Created <bdi>{created.name}</bdi>.{' '}
            {phone ? 'Open More, then choose' : 'In the sidebar, choose'} the options next to its
            name to start a Task or Goal.
          </p>
        ) : null}
        {outcome && workspaceById.has(outcome.workspaceId) ? (
          outcome.kind === 'recorded' ? (
            <p role="status">{outcome.message}</p>
          ) : outcome.kind === 'unknown' && selection?.key === outcome.key ? null : (
            <InlineAlert
              message={outcome.message}
              onRetry={
                outcome.kind === 'stale'
                  ? () => void attentionReadByWorkspace.get(outcome.workspaceId)?.refetch()
                  : undefined
              }
            />
          )
        ) : null}
        <p className="text-xs text-fg-muted">Longest waiting first</p>

        {discoveryError ? (
          <InlineAlert message="Couldn't load workspaces." onRetry={retryDiscovery} />
        ) : null}
        {showAttentionSkeleton ? <Skeleton lines={4} /> : null}
        {attentionErrors
          .filter((read) => !knowledge.hasReadRetry(read.workspace.id))
          .map((read) => (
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
            {attentionRows.map((row, index) => (
              <AttentionListRow
                key={attentionKey(row)}
                expanded={selection?.key === attentionKey(row)}
                phone={phone}
                knowledge={knowledge}
                onResult={(result) =>
                  setOutcome({ ...result, key: attentionKey(row), workspaceId: row.workspaceId })
                }
                onRefresh={() => void attentionReadByWorkspace.get(row.workspaceId)?.refetch()}
                onSelect={(expand) => {
                  select(expand ? { key: attentionKey(row), index } : null);
                }}
                row={row}
                workspaceLabel={workspaceById.get(row.workspaceId)?.name}
                audience={audience}
                conversation={
                  conversationByThread.get(
                    row.threadId ?? ('threadId' in row.source ? (row.source.threadId ?? '') : '')
                  ) ?? null
                }
                disabled={Boolean(
                  disconnected ||
                    discoveryError ||
                    !attentionReadByWorkspace.get(row.workspaceId)?.isSuccess
                )}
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

function attentionKey(row: AttentionRow) {
  return JSON.stringify([row.workspaceId, row.id, row.source]);
}

function AttentionListRow({
  expanded,
  phone,
  knowledge,
  onRefresh,
  onResult,
  onSelect,
  row,
  workspaceLabel,
  conversation,
  audience,
  disabled,
}: {
  expanded: boolean;
  phone: boolean;
  knowledge: ReturnType<typeof useSubmitKnowledgeProposalDecision>;
  onRefresh: () => void;
  onResult: (result: DecisionResult) => void;
  onSelect: (expand: boolean) => void;
  row: AttentionRow;
  workspaceLabel?: string;
  conversation: ConversationItem | null;
  audience: ReturnType<typeof useThreadAudience>;
  disabled: boolean;
}) {
  const opener = useRef<HTMLDivElement>(null);
  const navigate = useNavigate();
  const openHref = openHrefForRow(row);
  const request =
    row.source.type === 'approval' ||
    (row.source.type === 'protocol_item' && row.source.itemType === 'user-input-request');
  const isWorkspaceKnowledge =
    row.source.type === 'knowledge' &&
    isWorkspaceKnowledgeProposalSource(row.source, row.workspaceId);
  const isSupportedKnowledge =
    row.source.type === 'knowledge' && isSupportedKnowledgeProposalOwnerScope(row.source);
  const knowledgeOwnerLabel =
    row.source.type === 'knowledge' ? knowledgeProposalOwnerLabel(row.source.ownerScope) : null;
  const review = row.source.type === 'artifact_review' || isSupportedKnowledge;
  const threadId = attentionThread(row).threadId;
  const inspectOnly =
    request && !row.actions.some((action) => action.kind !== 'open_thread' && !action.disabled);
  const canOpen = row.source.workspaceId === row.workspaceId && ((request && !!threadId) || review);
  const close = () => {
    onSelect(false);
    opener.current?.querySelector<HTMLButtonElement>('[data-review-request]')?.focus();
  };
  const panel =
    expanded && row.source.type === 'artifact_review' ? (
      <ArtifactReviewPanel source={row.source} blocked={disabled} />
    ) : expanded && row.source.type === 'knowledge' && isSupportedKnowledge ? (
      <KnowledgeProposalReview
        row={row}
        blocked={disabled}
        decision={knowledge}
        onRecorded={() => onResult({ kind: 'recorded', message: 'Proposal decision recorded.' })}
      />
    ) : null;
  const activity = conversation?.activity;
  const detail = [
    workspaceLabel,
    knowledgeOwnerLabel,
    conversation ? (conversation.thread.name ?? 'Untitled conversation') : null,
    waitingLabel(row.createdAt),
    row.summary,
  ]
    .filter((part): part is string => Boolean(part))
    .join(' · ');

  return (
    <div ref={opener} className="min-w-0">
      <ListRow className="flex-wrap items-start sm:items-center">
        {activity ? (
          <Icon name={threadActivityIcon(activity)} label={threadActivityLabel(activity)} />
        ) : null}
        <div className="min-w-0 flex-1 [overflow-wrap:anywhere]">
          <h3 className="text-sm font-bold text-fg-strong">{row.title}</h3>
          {inspectOnly ? <StatusLight tone="informative">Inspection only</StatusLight> : null}
          <BackLink
            workspaceId={row.workspaceId}
            threadId={attentionThread(row).threadId}
            turnId={attentionThread(row).turnId}
            audience={audience.sourceFor(attentionThread(row).threadId)}
          />
          <p className="mt-0.5 text-xs text-fg-muted">{detail}</p>
        </div>
        {conversation ? (
          <StatusLight tone={conversation.state === 'needs-you' ? 'notice' : 'informative'}>
            {statusLabel(conversation.state)}
          </StatusLight>
        ) : null}
        <div className="flex flex-wrap items-center gap-2">
          {canOpen ? (
            <Button
              variant="secondary"
              size="lg"
              data-review-request=""
              aria-expanded={expanded}
              onPress={() => onSelect(!expanded)}
            >
              {expanded ? 'Collapse' : review ? 'Review' : 'View request'}
            </Button>
          ) : null}
          {isWorkspaceKnowledge && canOpen ? (
            <Button
              variant="secondary"
              isDisabled={disabled}
              onPress={() => {
                useWorkspaceStore.getState().setCurrentWorkspaceId(row.workspaceId);
                navigate('/knowledge');
              }}
            >
              Open in Knowledge
            </Button>
          ) : openHref ? (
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
      {expanded && request && threadId && canOpen ? (
        <RequestDecision
          row={row}
          threadId={threadId}
          phone={phone}
          blocked={disabled}
          label={conversation?.thread.name || workspaceLabel || 'Conversation'}
          onClose={close}
          onRefresh={onRefresh}
          onResult={onResult}
          href={openHref}
        />
      ) : null}
      {canOpen && panel ? (
        phone ? (
          <PhoneSheetFrame mode="full" label="Review" onClose={close}>
            {panel}
          </PhoneSheetFrame>
        ) : (
          panel
        )
      ) : null}
    </div>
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
      {activity ? (
        <Icon name={threadActivityIcon(activity)} label={threadActivityLabel(activity)} />
      ) : null}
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
  const title = item.thread.name ?? threadActivityLabel(item.activity);
  const waitingToStart =
    read?.dashboard?.now?.status === 'pending' && Boolean(read.dashboard.now.startWait);
  const clock = useCorrectedTimelineNow(threadWorkspaceId, item.thread.id, waitingToStart);
  const status = workRowStatus(item, read, clock);
  if (!status.visible) return null;

  return (
    <ListRow className="flex-wrap items-start sm:items-center">
      <Icon name={threadActivityIcon(item.activity)} label={threadActivityLabel(item.activity)} />
      <div className="min-w-0 flex-1">
        <h3 title={title} className="line-clamp-2 text-sm font-bold text-fg-strong">
          {title}
        </h3>
        <p className="mt-0.5 text-xs text-fg-muted">
          {[workspaceLabel, threadActivityLabel(item.activity), status.label, status.detail]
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

/** Current step and Needs-you count already present on one bounded dashboard. */
function runningWatchDetail(dashboard: ThreadDashboard): string | null {
  const step = dashboard.now?.step;
  const stepLabel = step ? (step.title && step.title.length > 0 ? step.title : step.kind) : null;
  const needsYou = needsYouCount(dashboard);
  const countLabel =
    needsYou == null ? null : needsYou === 1 ? '1 needs you' : `${needsYou} need you`;
  const parts = [stepLabel, countLabel].filter((part): part is string => Boolean(part));
  return parts.length > 0 ? parts.join(' · ') : null;
}

/**
 * Counts approvals and questions on the bounded dashboard.
 * A capped attention list is used only when it is complete and work status is absent.
 */
function needsYouCount(dashboard: ThreadDashboard): number | null {
  const work = dashboard.workStatus;
  if (work) return work.pendingApprovalCount + work.pendingQuestionCount;
  const attention = dashboard.attention;
  if (!attention || attention.restricted || attention.more) return null;
  return attention.items.length;
}

/** Projects the current task status already exposed by the Thread dashboard onto one work row. */
function workRowStatus(
  item: ConversationItem,
  read: ThreadDashboardRead | undefined,
  now?: number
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
    if (dashboard.now?.step) {
      return {
        label: timelineCopy.statusRunning,
        detail: runningWatchDetail(dashboard),
        tone: 'informative',
        visible: true,
      };
    }
    const serverMs = dashboard.serverTime ? Date.parse(dashboard.serverTime) : Number.NaN;
    const referenceNow = now ?? (Number.isFinite(serverMs) ? serverMs : Date.now());
    return {
      label: 'Queued',
      detail: formatStartWaitText(dashboard.now?.startWait, referenceNow),
      tone: 'notice',
      visible: true,
    };
  }
  if (status === 'running') {
    return {
      label: timelineCopy.statusRunning,
      detail: runningWatchDetail(dashboard),
      tone: 'informative',
      visible: true,
    };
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
