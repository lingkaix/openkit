import { ApiCallError, createRequestId } from '@openkit/core-client';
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
} from '../../primitives';
import { outputExceedsInlineOutputCap, utf8ByteLength } from '../../primitives/inline-output';
import { plainApprovalEffect } from '../chat/approval-effect';
import {
  threadPath,
  threadRouteState,
  useConversationNavigation,
  useThreadDashboard,
} from '../chat/data';
import { useThreadAudience } from '../chat/timeline/audience';
import { BackLink } from '../chat/timeline/BackLink';
import {
  type AttentionRow,
  attentionDecisionErrorMessage,
  canDecideInline,
  inlineAttentionActionLabel,
  isStaleAttentionDecision,
  openHrefForRow,
  useCurrentWorkspaceId,
  useDecideAttention,
  useHumanAttention,
  waitingLabel,
} from './data';

type ConversationItem = NonNullable<ReturnType<typeof useConversationNavigation>['data']>[number];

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
 * Needs you (WP-6, board 07) — decisions and ongoing Tasks and Goals.
 *
 * Leads with Needs-you attention, then every ongoing Task and Goal from viewer
 * conversation navigation. Approvals Allow or Deny inline; Goal and Workspace
 * review stay inspect-first. Honors §9.13: skeleton, "You're all caught up",
 * error+retry, and stale counts / disabled actions when disconnected.
 */
export function OverviewScreen() {
  const workspaceId = useCurrentWorkspaceId();
  const attention = useHumanAttention(workspaceId);
  const navigation = useConversationNavigation(workspaceId);
  const audience = useThreadAudience([workspaceId]);
  const decide = useDecideAttention();
  const { failed: disconnected } = useConnection();

  const attentionRows = attention.data ?? [];
  const conversations = navigation.data ?? [];
  const ongoing = conversations.filter(
    (item) =>
      (item.activity === 'task' || item.activity === 'goal') &&
      (item.state === 'working' || item.state === 'needs-you')
  );
  const inProgress = ongoing.filter((item) => item.state === 'working');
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
  const needsYouCount = attentionRows.length + extraNeedsYou.length;
  const caughtUp = attention.isSuccess && navigation.isSuccess && needsYouCount === 0;

  const currentDecision = decide.variables?.row.workspaceId === workspaceId;
  const accessDenied =
    decide.error instanceof ApiCallError && decide.error.code === 'workspace_access_denied';

  const retryDecision = () => {
    if (!currentDecision) return;
    if (isStaleAttentionDecision(decide.error)) {
      decide.reset();
      void attention.refetch();
      void navigation.refetch();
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

        {!workspaceId || attention.isLoading ? (
          <Skeleton lines={4} />
        ) : attention.isError ? (
          <InlineAlert
            message="Couldn't load what needs you."
            onRetry={() => void attention.refetch()}
          />
        ) : caughtUp ? (
          <EmptyState
            icon="home"
            title="You're all caught up"
            hint="When something needs a decision, it will show up here."
          />
        ) : needsYouCount > 0 ? (
          <Card className="p-0 px-4">
            {attentionRows.map((row) => (
              <AttentionListRow
                key={row.id}
                row={row}
                audience={audience}
                conversation={
                  conversationByThread.get(
                    row.threadId ?? ('threadId' in row.source ? (row.source.threadId ?? '') : '')
                  ) ?? null
                }
                disabled={
                  disconnected ||
                  (currentDecision &&
                    (decide.isPending ||
                      (decide.isError && decide.variables?.row.id === row.id))) ||
                  attention.isFetching
                }
                onDecide={(action) => decide.mutate({ row, action, requestId: createRequestId() })}
              />
            ))}
            {extraNeedsYou.map((item) => (
              <ConversationWorkRow key={item.thread.id} item={item} />
            ))}
          </Card>
        ) : null}
      </section>

      {navigation.isLoading || navigation.isError || inProgress.length > 0 ? (
        <section className="flex flex-col gap-2">
          <Eyebrow>In progress</Eyebrow>
          {!workspaceId || navigation.isLoading ? (
            <Skeleton lines={4} />
          ) : navigation.isError ? (
            <InlineAlert
              message="Couldn't load ongoing work."
              onRetry={() => void navigation.refetch()}
            />
          ) : (
            <Card className="p-0 px-4">
              {inProgress.map((item) => (
                <ConversationWorkRow key={item.thread.id} item={item} />
              ))}
            </Card>
          )}
        </section>
      ) : null}
      <ConversationLoadMore navigation={navigation} />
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
  conversation,
  audience,
  disabled,
  onDecide,
}: {
  row: AttentionRow;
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
        <p className="mt-0.5 text-xs text-fg-muted">
          {conversation ? `${conversation.thread.name ?? 'Untitled conversation'} · ` : ''}
          {waitingLabel(row.createdAt)}
          {row.summary ? ` · ${row.summary}` : ''}
        </p>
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

/** Displays one current Task or Goal with its mode-specific destination. */
function ConversationWorkRow({ item }: { item: ConversationItem }) {
  const threadWorkspaceId =
    item.thread.owner.kind === 'workspace' ? item.thread.owner.workspaceId : null;
  const href = threadWorkspaceId ? threadPath(threadWorkspaceId, item.thread.id) : null;
  const title = item.thread.name ?? ACTIVITY_LABEL[item.activity];

  return (
    <ListRow className="flex-wrap items-start sm:items-center">
      <Icon name={ACTIVITY_ICON[item.activity]} label={ACTIVITY_LABEL[item.activity]} />
      <div className="min-w-0 flex-1">
        <h3 title={title} className="line-clamp-2 text-sm font-bold text-fg-strong">
          {title}
        </h3>
        <p className="mt-0.5 text-xs text-fg-muted">
          {ACTIVITY_LABEL[item.activity]} · {statusLabel(item.state)}
        </p>
      </div>
      <StatusLight tone={item.state === 'needs-you' ? 'notice' : 'informative'}>
        {statusLabel(item.state)}
      </StatusLight>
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
