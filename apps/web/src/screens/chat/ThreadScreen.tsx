import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { useLocation, useNavigate, useParams } from 'react-router-dom';
import { usePersistentNavigation } from '../../app/AppShell';
import { ChangeStatus, EarlierChanges } from '../../app/ChangeStatus';
import { useConnection, useCoreClient } from '../../app/core-client';
import { held, threadHome } from '../../app/sent-change';
import {
  ActionButton,
  Button,
  Composer,
  type ComposerDraft,
  Dialog,
  DialogFooter,
  EmptyState,
  Icon,
  InlineAlert,
  Menu,
  Modal,
  Skeleton,
  StatusLight,
  TextField,
} from '../../primitives';
import { StopRunButton } from '../../primitives/StopRunButton';
import { useArtifacts, useArtifactVersion } from '../artifacts/data';
import { type GoalView, useGoalView } from '../goal/data';
import { PartOfGoal } from '../goal/PartOfGoal';
import {
  CascadeImpactList,
  hasCascadePreviewSupport,
  useCascadePreview,
} from './CascadeImpactList';
import { MissingModel } from './ChatStarter';
import {
  conversationDraft,
  refreshActiveTimeline,
  threadPath,
  threadRouteState,
  useArchiveThread,
  useComposerWorkerEnvironments,
  useConversationNavigation,
  useConversationTargets,
  useCurrentWorkspaceId,
  useInterruptTurn,
  useRenameThread,
  useSendTurn,
  useThread,
  useThreadDashboard,
  useWorkspaceAcceptsChanges,
  useWorkspaces,
} from './data';
import type { GoalMentionDelivery } from './ItemView';
import { ThreadStream } from './ThreadStream';
import { timelineCopy } from './timeline/copy';
import { composerDraftKey } from './timeline/draft-undo';
import { contentAdmitted, historyModeForHref, turnIdFromSearch } from './timeline/navigation-state';
import { useTimelineSheets } from './timeline/PhoneChrome';
import { plainActorName } from './timeline/present';
import { selectAgentProfile } from './timeline/profiles';
import { SendFailure, SendPending } from './timeline/SendState';
import {
  anchorFromSearch,
  provisionalOpeningAnchor,
  type TimelineAnchorRequest,
  timelineJump,
  wantsMeasuredOpening,
} from './timeline/window';
import { composerVoice, voiceKey } from './voice';

export interface ThreadScreenProps {
  /** Chat framing or task framing (board 02/03 vs 04). */
  mode: 'chat' | 'task';
}

/** Focuses the one Composer text control owned by this Thread screen. */
function focusComposerMessage(): void {
  const textarea = document.querySelector<HTMLTextAreaElement>(
    'textarea[name="message"], textarea'
  );
  textarea?.focus();
}

/**
 * Thread screen (WP-4) — boards 02/03 (chat) and 04 (task).
 *
 * A centered conversation column with the composer docked at the bottom (DESIGN.md §3.2),
 * an optional inspector for one run of this Thread
 * (board 03, DESIGN.md §3.3; not the global Artifact inventory), and the inline
 * approval-card pattern (board 04) handled per-item. Honors the §9.13 states: skeleton stream,
 * inline send-failure banner, and — when the runtime is unreachable — a disabled
 * composer with a stated reason and read-only approvals (the global banner lives
 * in the shell). Each failed Turn shows its error in the timeline.
 * Details of the run shows the active Turn's supplied
 * trigger actor with authorized participant labels, without deployment or identity inference.
 */
export function ThreadScreen({ mode }: ThreadScreenProps) {
  const navigate = useNavigate();
  const location = useLocation();
  const [updatesHost, setUpdatesHost] = useState<HTMLDivElement | null>(null);
  const [composerDock, setComposerDock] = useState<HTMLDivElement | null>(null);
  useEffect(() => {
    const root = document.documentElement;
    if (!composerDock) {
      root.style.removeProperty('--ok-toast-bottom-offset');
      return;
    }
    const updateOffset = () => {
      const height = Math.ceil(composerDock.getBoundingClientRect().height);
      root.style.setProperty('--ok-toast-bottom-offset', `${height}px`);
    };
    updateOffset();
    if (typeof ResizeObserver === 'undefined') {
      return () => {
        root.style.removeProperty('--ok-toast-bottom-offset');
      };
    }
    const observer = new ResizeObserver(updateOffset);
    observer.observe(composerDock);
    return () => {
      observer.disconnect();
      root.style.removeProperty('--ok-toast-bottom-offset');
    };
  }, [composerDock]);
  const [chromeHost, setChromeHost] = useState<HTMLElement | null>(null);
  const { workspaceId: routeWorkspaceId = '', threadId = '' } = useParams();
  const workspaces = useWorkspaces();
  const workspaceId = useCurrentWorkspaceId(routeWorkspaceId);
  const thread = useThread(workspaceId, threadId);
  // Task Threads with a parent Thread already read that Goal for PartOfGoal; reuse the same query
  // without issuing goal.read on Chat visits.
  const parentGoalThreadId = mode === 'task' ? (thread.data?.parentThreadId ?? '') : '';
  const parentGoalView = useGoalView(workspaceId, parentGoalThreadId);
  const hasParentGoal =
    mode === 'task' &&
    parentGoalView.data?.goal?.threadId === parentGoalThreadId &&
    parentGoalView.data.tasks.some((entry) => entry.threadId === threadId);
  const navigation = useConversationNavigation(hasParentGoal ? workspaceId : null);
  const parentGoalName = hasParentGoal
    ? (navigation.data?.find((row) => row.thread.id === parentGoalThreadId)?.thread.name ?? '')
    : undefined;
  const taskMentionDeliveries = hasParentGoal
    ? (
        parentGoalView.data as GoalView & {
          readonly mentionDeliveries?: readonly GoalMentionDelivery[];
        }
      ).mentionDeliveries
    : undefined;
  const draftKey = composerDraftKey(workspaceId ?? '', threadId);
  const dashboard = useThreadDashboard(workspaceId, threadId, true, true);
  const admissionMount = useRef<{ id: string; at: number; admitted: boolean } | null>(null);
  let admission = admissionMount.current;
  if (admission?.id !== threadId) {
    admission = { id: threadId, at: Date.now(), admitted: false };
    admissionMount.current = admission;
  }
  if (
    contentAdmitted({
      succeeded: dashboard.isSuccess,
      fetching: dashboard.isFetching,
      updatedAt: dashboard.dataUpdatedAt,
      mountedAt: admission.at,
    })
  ) {
    admission.admitted = true;
  }
  // The first successful read of this mount stays visible through later polls.
  const dashboardAdmitted = admission.admitted;
  useEffect(() => {
    if (
      !workspaceId ||
      !threadId ||
      dashboard.isFetching ||
      dashboard.isError ||
      dashboard.isRefetchError ||
      dashboardAdmitted
    ) {
      return;
    }
    void dashboard.refetch();
  }, [
    dashboard.refetch,
    dashboard.isError,
    dashboard.isFetching,
    dashboard.isRefetchError,
    dashboardAdmitted,
    threadId,
    workspaceId,
  ]);
  // Product projection that differs from recovery rewritable: composer liveness follows running only, not pending.
  const activeTurn = dashboard.data?.turns.findLast((turn) => turn.status === 'running');
  const trigger = activeTurn?.triggerActor;
  const triggerName =
    trigger &&
    plainActorName(
      dashboard.data?.participants?.find(
        (actor) => actor.kind === trigger.kind && actor.id === trigger.id
      )?.displayName,
      trigger.kind === 'user' ? 'person' : trigger.kind === 'automation' ? 'automation' : 'agent'
    );
  // Pending is the open Turn that is not running ("waiting"). It keeps today's 5s
  // items poll. A running Turn stays on the event stream. Terminal Turns do not poll.
  const waitingTurn = dashboard.data?.turns.some((turn) => turn.status === 'pending');
  const client = useCoreClient();
  const queryClient = useQueryClient();
  const explicitAnchor = anchorFromSearch(location.search);
  const openingProfile = selectAgentProfile({
    entryPath: thread.data?.entryPath,
    mode,
    loadFailed:
      thread.isError &&
      (thread.data?.entryPath === 'administration' ||
        thread.data?.entryPath === 'knowledge-manager'),
  });
  const openingProfileId =
    openingProfile.state === 'ready'
      ? openingProfile.profile.id
      : mode === 'task'
        ? 'task'
        : 'assistant';
  const [settledAnchor, setSettledAnchor] = useState<TimelineAnchorRequest | null>(null);
  const [openingThread, setOpeningThread] = useState(threadId);
  const jumpedToLatest = useRef(false);
  if (openingThread !== threadId) {
    setOpeningThread(threadId);
    setSettledAnchor(null);
    jumpedToLatest.current = false;
  }
  if (explicitAnchor.kind !== 'latest') jumpedToLatest.current = false;
  const windowAnchor =
    explicitAnchor.kind !== 'latest'
      ? explicitAnchor
      : jumpedToLatest.current
        ? { kind: 'latest' as const }
        : (settledAnchor ?? provisionalOpeningAnchor(openingProfileId, explicitAnchor));
  const measureOpening =
    explicitAnchor.kind === 'latest' &&
    !jumpedToLatest.current &&
    settledAnchor === null &&
    wantsMeasuredOpening(openingProfileId);
  const targets = useConversationTargets(workspaceId, threadId);
  // The skeleton is the first visible paint. Keep the thread mounted so its
  // items observer shares this opening read instead of refetching when the
  // skeleton clears.
  const openingShell =
    workspaces.isLoading || thread.isLoading || dashboard.isLoading || targets.isLoading;
  const workerEnvironments = useComposerWorkerEnvironments(workspaceId, threadId);
  const workspaceArtifacts = useArtifacts(workspaceId);
  const send = useSendTurn();
  const submission = send.changes.get(draftKey);
  const draft = conversationDraft(submission);
  const rename = useRenameThread();
  const archive = useArchiveThread();
  const interrupt = useInterruptTurn();
  const renameState = rename.state(workspaceId ?? '', threadId);
  const archiveState = archive.state(workspaceId ?? '', threadId);
  const interruptState = interrupt.state(workspaceId ?? '', threadId, activeTurn?.id ?? '');
  useEffect(() => {
    if (
      submission?.phase !== 'confirmed' ||
      !location.state?.submissionRequestId ||
      location.state.submissionRequestId !== submission.requestId
    )
      return;
    const received = submission.destination;
    if (
      received &&
      (received.receivingWorkspaceId !== workspaceId || received.receivingThreadId !== threadId)
    ) {
      navigate(threadPath(received.receivingWorkspaceId, received.receivingThreadId), {
        replace: true,
        state: threadRouteState('task'),
      });
    } else navigate(location.pathname, { replace: true, state: null });
  }, [submission, location.state, location.pathname, threadId, workspaceId, navigate]);
  function submitConversation(draft: ComposerDraft) {
    if (!acceptsChanges || !workspaceId) return false;
    const result = send.mutateAsync({ workspaceId, threadId, draft });
    navigate(location.pathname, {
      replace: true,
      state: { submissionRequestId: send.changes.get(draftKey)?.requestId },
    });
    return result;
  }
  // An exact candidate handoff seeds only an unsent input; the existing submission stays immutable.
  const candidateInput = location.state?.candidateInput;
  const hasCandidateInput = candidateInput !== undefined;
  const candidateContextMatches =
    hasCandidateInput &&
    candidateInput?.workspaceId === workspaceId &&
    candidateInput?.threadId === threadId &&
    typeof candidateInput?.artifactId === 'string' &&
    Number.isSafeInteger(candidateInput?.artifactVersion) &&
    candidateInput.artifactVersion > 0 &&
    typeof candidateInput?.contentDigest === 'string' &&
    /^sha256:[a-f0-9]{64}$/.test(candidateInput.contentDigest);
  const unfinishedSubmission = held(submission) || submission?.phase === 'refused';
  const exactCandidate = useArtifactVersion(
    workspaceId ?? '',
    candidateContextMatches ? candidateInput.artifactId : '',
    candidateContextMatches ? candidateInput.artifactVersion : 1,
    candidateContextMatches && !unfinishedSubmission
  );
  // The existing draft and chip consumers read the Artifact projection from this exact response.
  const candidate = { ...exactCandidate, data: exactCandidate.data?.artifact };
  const candidateLoading =
    hasCandidateInput && !unfinishedSubmission && candidateContextMatches && candidate.isPending;
  const candidateUnavailable =
    hasCandidateInput &&
    !unfinishedSubmission &&
    !candidateLoading &&
    (!candidateContextMatches ||
      candidate.isError ||
      candidate.data?.workspaceId !== workspaceId ||
      candidate.data?.id !== candidateInput.artifactId ||
      candidate.data?.status !== 'ready' ||
      candidate.data?.version !== candidateInput.artifactVersion ||
      candidate.data?.contentDigest !== candidateInput.contentDigest);
  const candidateDraft =
    hasCandidateInput && candidateContextMatches && !unfinishedSubmission
      ? {
          artifactRefs: [
            {
              artifactId: candidateInput.artifactId,
              artifactVersion: candidateInput.artifactVersion,
            },
          ],
        }
      : undefined;
  const supportsCascadePreview = hasCascadePreviewSupport(client);
  const [archiveConfirmOpen, setArchiveConfirmOpen] = useState(false);
  const { failed: disconnected } = useConnection();
  const acceptsChanges = useWorkspaceAcceptsChanges(workspaceId);
  const panelHost = useRef<HTMLDivElement>(null);
  const phone = !usePersistentNavigation();
  const sheets = useTimelineSheets();
  const moreButtonRef = useRef<HTMLButtonElement>(null);

  const title = thread.data?.name ?? thread.data?.preview ?? (mode === 'task' ? 'Task' : 'Chat');
  const profile = openingProfile;
  const [renameDrafts, setRenameDrafts] = useState<
    {
      workspaceId: string;
      threadId: string;
      name: string;
    }[]
  >([]);
  const renameDraft = renameDrafts.find(
    (draft) => draft.workspaceId === workspaceId && draft.threadId === threadId
  );
  const latestTurn = dashboard.data?.turns.at(-1);
  const archivePreview = useCascadePreview(
    workspaceId ? { workspaceId, action: 'thread.archive', threadId } : null,
    archiveConfirmOpen
  );
  const isGoalConversation = Boolean(
    targets.data?.targets.some((target) => target.kind === 'goal-coordinator')
  );
  const record =
    thread.data?.entryPath === 'administration' || thread.data?.entryPath === 'knowledge-manager';
  const assistantChat = mode === 'chat' && !isGoalConversation;
  const privateAssistant =
    assistantChat &&
    thread.data?.entryPath === 'conversation' &&
    thread.data.status === 'active' &&
    thread.data.visibility === 'private';
  const missingModel = targets.data?.targets.some(
    (target) =>
      target.kind === 'assistant' &&
      target.availability === 'unavailable' &&
      target.unavailableReason
  );
  const taskDefaultTarget =
    mode === 'task'
      ? (targets.data?.targets.find(
          (target) =>
            target.kind === 'running-worker' &&
            target.threadId === threadId &&
            target.availability === 'available'
        ) ??
        targets.data?.targets.find(
          (target) => target.kind === 'warm-worker' && target.availability === 'available'
        ) ??
        targets.data?.targets.find(
          (target) => target.kind === 'new-task-worker' && target.availability === 'available'
        ))
      : targets.data?.targets.find(
          (target) => target.kind === 'goal-coordinator' && target.availability === 'available'
        );

  const composerDisabledReason = !acceptsChanges
    ? 'This Workspace is archived, read only.'
    : disconnected
      ? 'OpenKit needs a connection.'
      : submission?.code === 'thread_busy' &&
          (latestTurn?.status === 'running' || latestTurn?.status === 'pending')
        ? timelineCopy.keepDraft
        : targets.isError && !targets.data
          ? "Couldn't load conversation agents."
          : candidateUnavailable
            ? 'The selected candidate is unavailable or has changed.'
            : hasCandidateInput && !unfinishedSubmission && candidate.isFetching
              ? 'Checking the selected candidate.'
              : undefined;

  if (workspaces.isError && !openingShell) {
    return (
      <div className="m-6">
        <InlineAlert
          message="Couldn't verify this Workspace."
          onRetry={() => void workspaces.refetch()}
        />
      </div>
    );
  }

  if (!workspaceId) {
    return openingShell ? (
      <Skeleton lines={5} className="m-6" />
    ) : (
      <EmptyState
        icon="error"
        title="Workspace unavailable"
        hint="This Thread does not belong to an available Workspace."
      />
    );
  }

  const stop = activeTurn
    ? {
        turnId: activeTurn.id,
        label: timelineCopy.stopRun,
        pending: held(interruptState),
        offline: disconnected,
        consequence: timelineCopy.stopConsequence,
        waitReason: `${timelineCopy.stopping} ${timelineCopy.waitForStop}`,
        onStop: () => interrupt.mutate({ workspaceId, threadId, turnId: activeTurn.id }),
      }
    : undefined;
  return (
    <>
      {openingShell ? <Skeleton lines={5} className="m-6" /> : null}
      <div
        hidden={openingShell || undefined}
        className="@container/thread relative isolate flex h-full min-h-0 min-w-0 overflow-clip"
        data-thread-view=""
        data-agent-profile={profile.state === 'ready' ? profile.profile.id : 'error'}
      >
        <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
          <header
            ref={setChromeHost}
            className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1 border-b border-separator px-3 py-2 sm:px-6"
          >
            <div className="flex min-w-0 flex-1 items-center gap-2">
              {mode === 'task' ? (
                <span className="shrink-0" title="Task">
                  <Icon name="agents" size="lg" label="Task" />
                </span>
              ) : null}
              <h1 className="min-w-0 truncate text-base font-bold text-fg-strong" title={title}>
                {title}
              </h1>
              {mode === 'task' ? (
                <PartOfGoal
                  workspaceId={workspaceId}
                  threadId={threadId}
                  parentThreadId={thread.data?.parentThreadId}
                />
              ) : null}
              {thread.data?.status === 'archived' ? (
                <StatusLight tone="neutral">Archived</StatusLight>
              ) : null}
              {latestTurn?.status === 'interrupted' ? (
                // Product projection that differs from sealed terminals: the interrupted header chip is interrupted-only.
                <StatusLight tone="neutral">Interrupted</StatusLight>
              ) : null}
            </div>
            {stop && (!phone || record) ? <StopRunButton {...stop} /> : null}
          </header>
          {renameDraft ? (
            <div className="border-b border-separator bg-layer-1 px-6 py-3">
              <div className="ml-auto flex max-w-xl flex-col gap-2">
                <div className="flex items-end gap-2">
                  <TextField
                    label="Thread name"
                    isDisabled={held(renameState)}
                    value={renameDraft.name}
                    onChange={(name) =>
                      setRenameDrafts((drafts) =>
                        drafts.map((draft) => (draft === renameDraft ? { ...draft, name } : draft))
                      )
                    }
                  />
                  <ActionButton
                    size="sm"
                    isQuiet
                    isDisabled={held(renameState)}
                    onPress={() => {
                      if (renameState) rename.changes.dismiss(renameState.key);
                      setRenameDrafts((drafts) => drafts.filter((draft) => draft !== renameDraft));
                      moreButtonRef.current?.focus();
                    }}
                  >
                    Cancel
                  </ActionButton>
                  <Button
                    size="sm"
                    isDisabled={held(renameState) || renameDraft.name.trim().length === 0}
                    onPress={() =>
                      rename.mutate({
                        ...renameDraft,
                        name: renameDraft.name.trim(),
                      })
                    }
                  >
                    Save
                  </Button>
                </div>
              </div>
            </div>
          ) : null}
          <div className="px-6">
            <div className="ml-auto max-w-xl">
              <ChangeStatus
                changes={rename.changes}
                state={renameState}
                refresh={thread.refetch}
                current={<p>Current name: {title}</p>}
              />
            </div>
          </div>
          <ChangeStatus changes={archive.changes} state={archiveState} refresh={thread.refetch} />
          <ChangeStatus
            changes={interrupt.changes}
            state={interruptState}
            refresh={dashboard.refetch}
            refused={
              <InlineAlert
                message={timelineCopy.stopFailed}
                onRetry={disconnected ? undefined : stop?.onStop}
              />
            }
          />
          <EarlierChanges changes={send.changes} home={threadHome(workspaceId, threadId)} />
          <div className="min-h-0 flex-1 overflow-y-auto" data-timeline-scroll>
            <div className="mx-auto w-full max-w-[760px] px-6 pb-4">
              {dashboard.isError && !dashboardAdmitted ? (
                <InlineAlert
                  message={timelineCopy.protectedEntryFailed}
                  onRetry={() => void dashboard.refetch()}
                />
              ) : (
                <ThreadStream
                  workspaceId={workspaceId}
                  threadId={threadId}
                  readOnly={disconnected}
                  mentionDeliveries={taskMentionDeliveries}
                  parentGoalName={parentGoalName}
                  focusTurnId={turnIdFromSearch(new URLSearchParams(location.search))}
                  focusItemId={new URLSearchParams(location.search).get('item')}
                  anchor={windowAnchor}
                  measureOpening={measureOpening}
                  onOpeningSettle={setSettledAnchor}
                  running={Boolean(activeTurn)}
                  pending={Boolean(waitingTurn) && !activeTurn}
                  holdContent={dashboard.data != null && !dashboardAdmitted}
                  onJumpToLatest={() => {
                    jumpedToLatest.current = true;
                    setSettledAnchor({ kind: 'latest' });
                    const target = timelineJump({
                      pathname: location.pathname,
                      search: location.search,
                      jump: { kind: 'latest' },
                    });
                    navigate(
                      { pathname: target.pathname, search: target.search },
                      { replace: true }
                    );
                  }}
                  onJumpToCatchUp={() => {
                    const target = timelineJump({
                      pathname: location.pathname,
                      search: location.search,
                      jump: { kind: 'catch-up' },
                    });
                    navigate(
                      { pathname: target.pathname, search: target.search },
                      { replace: true }
                    );
                  }}
                  onJumpToItem={(itemId) => {
                    const target = timelineJump({
                      pathname: location.pathname,
                      search: location.search,
                      jump: { kind: 'item', itemId },
                    });
                    navigate(
                      { pathname: target.pathname, search: target.search },
                      { replace: true }
                    );
                  }}
                  emptyTitle={record ? 'No work recorded yet.' : undefined}
                  panelHost={panelHost}
                  mode={mode}
                  stopPending={held(interruptState)}
                  onOpen={(href) =>
                    navigate(href, {
                      replace: historyModeForHref(location.pathname, href) === 'replace',
                    })
                  }
                  onFollowUp={record ? undefined : focusComposerMessage}
                  followUpUnavailableReason={composerDisabledReason}
                  sheets={sheets}
                  updatesHost={updatesHost}
                  chromeHost={chromeHost}
                  renderMenu={(inspect, help, markAll) => (
                    <Menu
                      triggerRef={moreButtonRef}
                      icon="more"
                      label="More"
                      items={[
                        {
                          id: 'rename',
                          label: 'Rename thread',
                          icon: 'edit',
                          isDisabled: held(renameState),
                        },
                        ...(markAll
                          ? [{ id: 'read', label: 'Mark read', isDisabled: markAll.pending }]
                          : []),
                        {
                          id: 'archive',
                          label: 'Archive thread',
                          icon: 'archive',
                          isDisabled: held(archiveState) || thread.data?.status === 'archived',
                        },
                        {
                          id: 'inspect',
                          label: 'Details of the run',
                          isDisabled: !latestTurn,
                          description: triggerName
                            ? `Triggered by ${triggerName}${trigger?.kind === 'user' && trigger.id === dashboard.data?.viewerUserId ? ' (You)' : ''}`
                            : undefined,
                        },
                        {
                          id: 'help',
                          label: 'Keyboard help',
                          icon: 'keyboard',
                          shortcut: 'Ctrl+Shift+5',
                        },
                      ]}
                      onAction={(key) => {
                        if (key === 'rename') {
                          if (renameState) rename.changes.dismiss(renameState.key);
                          setRenameDrafts((drafts) => [
                            ...drafts.filter(
                              (draft) =>
                                draft.workspaceId !== workspaceId || draft.threadId !== threadId
                            ),
                            { workspaceId, threadId, name: title },
                          ]);
                        } else if (key === 'read') markAll?.run();
                        else if (key === 'archive') {
                          if (supportsCascadePreview) setArchiveConfirmOpen(true);
                          else archive.mutate({ workspaceId, threadId });
                        } else if (key === 'inspect' && latestTurn)
                          inspect(latestTurn.id, moreButtonRef.current);
                        else if (key === 'help') help();
                      }}
                    />
                  )}
                />
              )}
            </div>
          </div>

          <div ref={setUpdatesHost} data-new-updates-dock="bar" className="flex justify-center" />

          <div ref={setComposerDock} data-composer-dock="true" className="shrink-0 bg-canvas py-1">
            <div className="mx-auto w-full max-w-[760px] px-2 sm:px-6">
              {submission?.phase === 'sending' ? <SendPending /> : null}
              <ChangeStatus
                changes={send.changes}
                state={send.changes.get(voiceKey(workspaceId, threadId))}
                refused={null}
              />
              <SendFailure
                changes={send.changes}
                state={submission}
                refresh={() =>
                  Promise.all([
                    dashboard.refetch({ throwOnError: true }),
                    targets.refetch({ throwOnError: true }),
                    refreshActiveTimeline(queryClient, workspaceId, threadId),
                  ])
                }
                onEdit={focusComposerMessage}
              />
              {hasCandidateInput && unfinishedSubmission ? (
                <p role="status" className="mb-2 text-sm text-fg-muted">
                  {timelineCopy.candidateNotAdded}
                </p>
              ) : null}
              {candidateUnavailable ? (
                <InlineAlert
                  message="The selected candidate is unavailable or has changed. Return to its review and select an available candidate."
                  onRetry={candidateContextMatches ? () => void candidate.refetch() : undefined}
                />
              ) : null}
              {!thread.data ? (
                <InlineAlert
                  message="Couldn't load this thread."
                  onRetry={() => void thread.refetch()}
                />
              ) : record ? (
                <div className="flex flex-wrap items-center justify-center gap-x-3 gap-y-1 py-1 text-sm text-fg-muted">
                  <p>This is a record of work OpenKit did. You can read it, but not reply here.</p>
                  <Button size="sm" variant="secondary" onPress={() => navigate('/new')}>
                    New conversation
                  </Button>
                </div>
              ) : candidateLoading ? (
                <p role="status" className="text-sm text-fg-muted">
                  Checking the selected candidate.
                </p>
              ) : (
                <Composer
                  fileWorkspaceLabel={
                    workspaces.data?.find((workspace) => workspace.id === workspaceId)?.name
                  }
                  key={JSON.stringify([workspaceId, threadId])}
                  placeholder={mode === 'task' ? 'Message the worker…' : 'Message the Assistant…'}
                  draftKey={draftKey}
                  initialDraft={
                    draft ??
                    (submission?.selection
                      ? { ...submission.selection, ...candidateDraft }
                      : candidateDraft)
                  }
                  frozen={held(submission)}
                  isSubmitting={submission?.phase === 'sending'}
                  onDiscard={() => send.changes.dismiss(draftKey)}
                  lastAdmittedEffort={
                    dashboard.data?.turns.findLast((turn) => turn.reasoningEffort !== undefined)
                      ?.reasoningEffort
                  }
                  completedRequestId={
                    submission?.phase === 'confirmed' ? submission.requestId : undefined
                  }
                  targetCatalog={
                    taskDefaultTarget && targets.data
                      ? { ...targets.data, defaultTargetRef: taskDefaultTarget.targetRef }
                      : (targets.data ?? null)
                  }
                  artifacts={(hasCandidateInput && !unfinishedSubmission
                    ? candidateUnavailable
                      ? []
                      : candidate.data
                        ? [candidate.data]
                        : []
                    : (workspaceArtifacts.data ?? [])
                  ).map((artifact) => ({
                    id: artifact.id,
                    version: artifact.version,
                    label: artifact.title,
                  }))}
                  variant={assistantChat ? 'assistant' : undefined}
                  assistantNotice={
                    privateAssistant ? <MissingModel unavailable={!!missingModel} /> : undefined
                  }
                  workerEnvironments={workerEnvironments}
                  disabledReason={composerDisabledReason}
                  voice={composerVoice({
                    client,
                    workspaceId,
                    threadId,
                    catalog:
                      taskDefaultTarget && targets.data
                        ? { ...targets.data, defaultTargetRef: taskDefaultTarget.targetRef }
                        : targets.data,
                  })}
                  onSubmit={submitConversation}
                  phoneRun={phone && stop ? { stop } : undefined}
                />
              )}
            </div>
          </div>
        </div>
        <div ref={panelHost} className="contents" />
      </div>
      {supportsCascadePreview ? (
        <Modal isOpen={archiveConfirmOpen} onOpenChange={setArchiveConfirmOpen}>
          <Dialog title="Archive thread">
            <p>Archive this conversation? Waiting requests in it will close.</p>
            <CascadeImpactList
              action="thread.archive"
              preview={archivePreview.data}
              isLoading={archivePreview.isLoading}
              isError={archivePreview.isError}
              onRetry={() => void archivePreview.refetch()}
            />
            <DialogFooter>
              <Button slot="close" variant="secondary">
                Keep open
              </Button>
              <Button
                variant="negative"
                isDisabled={!workspaceId || held(archiveState)}
                onPress={() => {
                  archive.mutate({
                    workspaceId: workspaceId ?? '',
                    threadId,
                  });
                  setArchiveConfirmOpen(false);
                }}
              >
                Confirm archive
              </Button>
            </DialogFooter>
          </Dialog>
        </Modal>
      ) : null}
    </>
  );
}
