import { ApiCallError } from '@openkit/core-client';
import { useMutationState } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { useLocation, useNavigate, useParams } from 'react-router-dom';
import { usePersistentNavigation } from '../../app/AppShell';
import { useConnection, useCoreClient } from '../../app/core-client';
import {
  ActionButton,
  ActionGroup,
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
  submitCurrentComposerDraft,
  TextField,
} from '../../primitives';
import { useSteerController } from '../../primitives/steer-context';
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
  chatKeys,
  threadPath,
  threadRouteState,
  useArchiveThread,
  useComposerWorkerEnvironments,
  useConversationSubmission,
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
import { classifySendFailure } from './timeline/degraded';
import { composerDraftKey, seededComposerDraft } from './timeline/draft-undo';
import { readStoredLens, writeStoredLens } from './timeline/lens-store';
import { contentAdmitted, historyModeForHref, turnIdFromSearch } from './timeline/navigation-state';
import { useTimelineSheets } from './timeline/PhoneChrome';
import { plainActorName } from './timeline/present';
import { selectAgentProfile } from './timeline/profiles';
import { SendFailure, SendPending } from './timeline/SendState';
import { ShortcutToggleButton } from './timeline/shortcut-controls';
import type { LensName } from './timeline/types';
import {
  anchorFromSearch,
  provisionalOpeningAnchor,
  type TimelineAnchorRequest,
  timelineJump,
  wantsMeasuredOpening,
} from './timeline/window';
import { composerVoice } from './voice';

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
  const taskMentionDeliveries =
    mode === 'task' &&
    parentGoalView.data?.goal?.threadId === parentGoalThreadId &&
    parentGoalView.data.tasks.some((entry) => entry.threadId === threadId)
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
  const submission = useConversationSubmission(workspaceId, threadId);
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
  const unfinishedSubmission = submission?.status === 'pending' || submission?.status === 'error';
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
  const submissionFailureKind =
    submission?.status === 'error'
      ? classifySendFailure(submission.error, submission.variables?.draft.targetRef)
      : undefined;
  const newTurnHeld = useSteerController()?.live != null;
  // Holds the unknown request across the pending Check. The mutation itself is pending
  // then, so its error class cannot keep the freeze. A later unknown error restores it.
  const [exactRetryRequestId, setExactRetryRequestId] = useState<string | null>(null);
  const cancelledRequestId =
    submission?.status === 'error' &&
    submission.variables?.draft.targetRef === 'internal-role:assistant' &&
    submission.error instanceof ApiCallError &&
    submission.error.status === 499 &&
    submission.error.code === 'provider_call_aborted'
      ? submission.variables.draft.requestId
      : undefined;
  useEffect(() => {
    if (
      !submission ||
      !location.state?.submissionRequestId ||
      location.state.submissionRequestId !== submission?.variables?.draft.requestId ||
      submission.status !== 'success' ||
      !submission.data
    )
      return;
    const response = submission.data;
    if (response.receivingThreadId !== threadId || response.receivingWorkspaceId !== workspaceId) {
      navigate(threadPath(response.receivingWorkspaceId, response.receivingThreadId), {
        replace: true,
        state: threadRouteState('task'),
      });
    } else {
      // Consume this navigation intent so a later visit never replays an old handoff.
      navigate(location.pathname, { replace: true, state: null });
    }
  }, [location.pathname, location.state, navigate, submission, threadId, workspaceId]);
  const rename = useRenameThread();
  const archive = useArchiveThread();
  const interrupt = useInterruptTurn();
  const supportsCascadePreview = hasCascadePreviewSupport(client);
  const [archiveConfirmOpen, setArchiveConfirmOpen] = useState(false);
  const renameState = useMutationState({
    filters: { exact: true, mutationKey: chatKeys.renameMutation },
    select: (mutation) => ({
      status: mutation.state.status,
      variables: mutation.state.variables as
        | { workspaceId: string; threadId: string; name: string }
        | undefined,
    }),
  }).findLast(
    (state) => state.variables?.workspaceId === workspaceId && state.variables.threadId === threadId
  );
  const archiveState = useMutationState({
    filters: { exact: true, mutationKey: chatKeys.archiveMutation },
    select: (mutation) => ({
      status: mutation.state.status,
      variables: mutation.state.variables as { workspaceId: string; threadId: string } | undefined,
    }),
  }).findLast(
    (state) => state.variables?.workspaceId === workspaceId && state.variables.threadId === threadId
  );
  const interruptState = useMutationState({
    filters: { exact: true, mutationKey: chatKeys.interruptMutation },
    select: (mutation) => ({
      status: mutation.state.status,
      variables: mutation.state.variables as
        | { workspaceId: string; threadId: string; turnId: string }
        | undefined,
    }),
  }).findLast(
    (state) =>
      state.variables?.workspaceId === workspaceId &&
      state.variables.threadId === threadId &&
      state.variables.turnId === activeTurn?.id
  );
  const { failed: disconnected } = useConnection();
  const acceptsChanges = useWorkspaceAcceptsChanges(workspaceId);
  const panelHost = useRef<HTMLDivElement>(null);
  const phone = !usePersistentNavigation();
  const sheets = useTimelineSheets();
  const [lens, setLens] = useState<LensName>(() =>
    typeof window !== 'undefined' && window.matchMedia?.('(max-width: 799px)')?.matches
      ? 'work'
      : readStoredLens()
  );
  function chooseLens(choice: LensName) {
    if (phone) {
      const turnId = dashboard.data?.turns.at(-1)?.id;
      if (choice === 'full' && turnId) sheets.open('steps', turnId);
      else if (sheets.stepsTurnId) sheets.close();
      return;
    }
    setLens(choice);
    writeStoredLens(choice);
  }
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
  const failedTurn = latestTurn?.status === 'failed' ? latestTurn : undefined;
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
      : submissionFailureKind === 'kept' &&
          (latestTurn?.status === 'running' || latestTurn?.status === 'pending')
        ? timelineCopy.keepDraft
        : targets.isError && !targets.data
          ? "Couldn't load conversation agents."
          : candidateUnavailable
            ? 'The selected candidate is unavailable or has changed.'
            : hasCandidateInput && !unfinishedSubmission && candidate.isFetching
              ? 'Checking the selected candidate.'
              : undefined;

  async function submitConversation(draft: ComposerDraft) {
    if (!acceptsChanges) return;
    const original = submission?.variables?.draft;
    const unknownRetry =
      submissionFailureKind === 'unknown' && original?.requestId === draft.requestId;
    const exactDraft = unknownRetry && original ? original : draft;
    if (unknownRetry) setExactRetryRequestId(exactDraft.requestId);
    const result = send.mutateAsync({
      workspaceId: workspaceId ?? '',
      threadId,
      draft: exactDraft,
    });
    navigate(location.pathname, {
      replace: true,
      state: { submissionRequestId: exactDraft.requestId },
    });
    try {
      await result;
    } finally {
      if (unknownRetry) setExactRetryRequestId(null);
    }
  }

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
              {failedTurn ? <StatusLight tone="negative">Failed</StatusLight> : null}
            </div>
            {activeTurn && (!phone || record) ? (
              <div className="flex items-center gap-2 text-xs text-fg-muted">
                <p id="stop-consequence" className="max-w-sm">
                  {timelineCopy.stopConsequence}
                </p>
                {interruptState?.status === 'pending' ? (
                  <p id="stop-wait" role="status">
                    {timelineCopy.stopping} {timelineCopy.waitForStop}
                  </p>
                ) : null}
                <Button
                  size="sm"
                  variant="negative"
                  fillStyle="outline"
                  isDisabled={!workspaceId || interruptState?.status === 'pending'}
                  aria-describedby={
                    interruptState?.status === 'pending' ? 'stop-wait' : 'stop-consequence'
                  }
                  onPress={() => {
                    interrupt.mutate({
                      workspaceId: workspaceId ?? '',
                      threadId,
                      turnId: activeTurn.id,
                    });
                  }}
                >
                  {timelineCopy.stopRun}
                </Button>
              </div>
            ) : null}
            <div className="ml-auto flex items-center gap-2">
              {phone ? (
                <Menu
                  icon="view"
                  label={`${timelineCopy.lensName}: ${sheets.stepsTurnId ? timelineCopy.lensFull : timelineCopy.lensWork}`}
                  selectedKey={sheets.stepsTurnId ? 'full' : 'work'}
                  items={[
                    { id: 'work', label: timelineCopy.lensWork },
                    { id: 'full', label: timelineCopy.lensFull },
                  ]}
                  onAction={(choice) => chooseLens(choice === 'full' ? 'full' : 'work')}
                />
              ) : (
                <ActionGroup aria-label={timelineCopy.lensName} size="sm">
                  {(['work', 'full'] as const).map((choice) => (
                    <ShortcutToggleButton
                      key={choice}
                      size="sm"
                      aria-label={
                        choice === 'work' ? timelineCopy.lensWorkName : timelineCopy.lensFullName
                      }
                      isSelected={lens === choice}
                      aria-keyshortcuts="Control+Shift+4"
                      data-timeline-lens-choice={choice}
                      onPress={() => chooseLens(choice)}
                    >
                      {choice === 'work' ? timelineCopy.lensWork : timelineCopy.lensFull}
                    </ShortcutToggleButton>
                  ))}
                </ActionGroup>
              )}
            </div>
          </header>
          {renameDraft ? (
            <div className="border-b border-separator bg-layer-1 px-6 py-3">
              <div className="ml-auto flex max-w-xl flex-col gap-2">
                <div className="flex items-end gap-2">
                  <TextField
                    label="Thread name"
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
                    onPress={() => {
                      rename.reset();
                      setRenameDrafts((drafts) => drafts.filter((draft) => draft !== renameDraft));
                      moreButtonRef.current?.focus();
                    }}
                  >
                    Cancel
                  </ActionButton>
                  <Button
                    size="sm"
                    isDisabled={
                      renameState?.status === 'pending' || renameDraft.name.trim().length === 0
                    }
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
                {renameState?.status === 'error' && renameState.variables ? (
                  <InlineAlert
                    message="Couldn't rename this thread."
                    onRetry={() => rename.mutate(renameState.variables!)}
                  />
                ) : null}
              </div>
            </div>
          ) : null}
          {!renameDraft && renameState?.status === 'error' && renameState.variables ? (
            <div className="border-b border-separator px-6 py-3">
              <InlineAlert
                message="Couldn't rename this thread."
                onRetry={() => rename.mutate(renameState.variables!)}
              />
            </div>
          ) : null}
          {archiveState?.status === 'error' && archiveState.variables ? (
            <div className="border-b border-separator px-6 py-3">
              <InlineAlert
                message="Couldn't archive this thread."
                onRetry={() => archive.mutate(archiveState.variables!)}
              />
            </div>
          ) : null}
          {interruptState?.status === 'error' && interruptState.variables ? (
            <div className="border-b border-separator px-6 py-3">
              <InlineAlert
                message={timelineCopy.stopFailed}
                onRetry={() => interrupt.mutate(interruptState.variables!)}
              />
            </div>
          ) : null}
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
                  lens={lens}
                  onLensChange={chooseLens}
                  mode={mode}
                  stopPending={interruptState?.status === 'pending'}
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
                  renderMenu={(inspect, help) => (
                    <Menu
                      triggerRef={moreButtonRef}
                      icon="more"
                      label="More"
                      items={[
                        { id: 'rename', label: 'Rename thread', icon: 'edit' },
                        {
                          id: 'archive',
                          label: 'Archive thread',
                          icon: 'archive',
                          isDisabled:
                            archiveState?.status === 'pending' ||
                            thread.data?.status === 'archived',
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
                          rename.reset();
                          setRenameDrafts((drafts) => [
                            ...drafts.filter(
                              (draft) =>
                                draft.workspaceId !== workspaceId || draft.threadId !== threadId
                            ),
                            { workspaceId, threadId, name: title },
                          ]);
                        } else if (key === 'archive') {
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
              {submission?.status === 'pending' ? <SendPending /> : null}
              {submission?.status === 'error' ? (
                cancelledRequestId ? (
                  <p role="alert" className="mb-2 text-xs font-medium text-negative-fg">
                    {timelineCopy.runStopped}
                  </p>
                ) : (
                  <SendFailure
                    error={submission.error}
                    targetRef={submission.variables?.draft.targetRef}
                    requestId={submission.variables?.draft.requestId}
                    onRetry={
                      submissionFailureKind === 'unknown'
                        ? () => {
                            const draft = submission.variables?.draft;
                            if (draft) void submitConversation(draft);
                          }
                        : newTurnHeld
                          ? undefined
                          : () => {
                              submitCurrentComposerDraft();
                            }
                    }
                    onEdit={() => {
                      document
                        .querySelector<HTMLTextAreaElement>('textarea[name="message"], textarea')
                        ?.focus();
                    }}
                  />
                )
              ) : null}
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
                    submission?.status === 'success'
                      ? {
                          targetRef: submission.variables?.draft.targetRef,
                          logicalModelId: submission.variables?.draft.logicalModelId,
                          ...candidateDraft,
                        }
                      : (seededComposerDraft(submission?.variables?.draft, draftKey) ??
                        candidateDraft)
                  }
                  isSubmitting={submission?.status === 'pending'}
                  lastAdmittedEffort={
                    dashboard.data?.turns.findLast((turn) => turn.reasoningEffort !== undefined)
                      ?.reasoningEffort
                  }
                  cancelledRequestId={cancelledRequestId}
                  frozenRequestId={
                    submissionFailureKind === 'unknown'
                      ? submission?.variables?.draft.requestId
                      : (exactRetryRequestId ?? undefined)
                  }
                  completedRequestId={
                    submission?.status === 'success'
                      ? submission.variables?.draft.requestId
                      : undefined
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
                  phoneRun={
                    phone && activeTurn
                      ? {
                          stop: {
                            label: timelineCopy.stopRun,
                            pending: interruptState?.status === 'pending',
                            consequence: timelineCopy.stopConsequence,
                            waitReason: `${timelineCopy.stopping} ${timelineCopy.waitForStop}`,
                            onStop: () => {
                              interrupt.mutate({
                                workspaceId: workspaceId ?? '',
                                threadId,
                                turnId: activeTurn.id,
                              });
                            },
                          },
                        }
                      : undefined
                  }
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
                isDisabled={!workspaceId || archiveState?.status === 'pending'}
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
