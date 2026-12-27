import { ApiCallError } from '@openkit/core-client';
import {
  type GoalCard,
  GoalCompletionCandidateSchema,
  type GoalRecord,
  type GoalSettings,
  type GoalView,
} from '@openkit/protocol/retained';
import { useEffect, useState } from 'react';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { useConnection, useOptionalCoreClient } from '../../app/core-client';
import { useSurfaceParams } from '../../app/route-params';
import {
  ActionButton,
  Button,
  Dialog,
  DialogFooter,
  InlineAlert,
  Modal,
  Skeleton,
  StatusLight,
  TextField,
} from '../../primitives';
import {
  CascadeImpactList,
  hasCascadePreviewSupport,
  useCascadePreview,
} from '../chat/CascadeImpactList';
import { threadPath, threadRouteState } from '../chat/data';
import { ThreadStream } from '../chat/ThreadStream';
import { runStatusLabel, timelineCopy } from '../chat/timeline/copy';
import { GoalNeedsYou } from '../chat/timeline/NeedsYouBar';
import { focusGoalCard } from '../chat/timeline/needs-you';
import { useTimelineSheets } from '../chat/timeline/PhoneChrome';
import { looksLikeIdentifier } from '../chat/timeline/present';
import { selectAgentProfile } from '../chat/timeline/profiles';
import { anchorFromSearch, timelineJump } from '../chat/timeline/window';
import { useCurrentWorkspaceId, useGoalCommand, useGoalView } from './data';

const EDIT_CONSEQUENCE = 'goal-edit-consequence';
const APPROVE_CONSEQUENCE = 'goal-approve-consequence';
const ACCEPT_CONSEQUENCE = 'goal-accept-consequence';
const DENY_CONSEQUENCE = 'goal-deny-consequence';
const CANCEL_CONSEQUENCE = 'goal-cancel-consequence';
const CANCEL_CARD_CONSEQUENCE = 'goal-cancel-card-consequence';

type GoalTask = GoalView['tasks'][number];
type GoalBoardCardStatus = NonNullable<GoalView['board']>['cardStates'][string];
type GoalCommand = ReturnType<typeof useGoalCommand>;

function goalStatus(goal: GoalRecord): string {
  if (goal.disposition?.kind === 'accepted') return 'Accepted';
  if (goal.disposition?.kind === 'cancelled') return 'Cancelled';
  if (goal.disposition?.kind === 'failed') return 'Ended';
  if (goal.paused !== null) return 'Paused';
  return 'Active';
}

function plainName(value: string | null | undefined): string | null {
  const text = value?.trim();
  if (!text || looksLikeIdentifier(text)) return null;
  return text;
}

function taskState(task: GoalTask): string {
  if (task.missing) return timelineCopy.missingTask;
  if (task.admittedAt == null || task.turns.length === 0) return timelineCopy.goalReserved;
  return runStatusLabel(task.turns[task.turns.length - 1]?.status);
}

function cardLabel(card: GoalCard): string {
  return plainName(card.description) ?? timelineCopy.linkedTask;
}

function dispositionLabel(card: GoalCard): string {
  if (card.replacedBy.length > 0) return 'Replaced';
  switch (card.disposition) {
    case 'proposed':
      return 'Proposed';
    case 'backlog':
      return 'Backlog';
    case 'selected':
      return 'Selected';
    case 'parked':
      return 'Parked';
    case 'cut':
      return 'Cut';
  }
}

function derivedStatusLabel(status: GoalBoardCardStatus['status'] | undefined): string {
  switch (status) {
    case 'ready':
      return 'Ready';
    case 'running':
      return 'Running';
    case 'in_review':
      return 'In review';
    case 'blocked':
      return 'Blocked';
    case 'done':
      return 'Done';
    default:
      return 'Waiting';
  }
}

function isCascadeConfirmationError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === 'cascade_confirmation_required'
  );
}

function delegationLabel(goal: GoalRecord): string {
  if (goal.delegationRevision === null) return 'No active delegation';
  const entry = goal.intentHistory.find((item) => item.revision === goal.delegationRevision);
  if (!entry?.delegation || entry.delegation.state !== 'active') return 'No active delegation';
  const rootCardId = entry.delegation.source.rootCardId;
  return rootCardId === null ? 'Delegated: Whole Goal' : `Delegated: Subtree ${rootCardId}`;
}

/** One living-board card: disposition, derived execution status, entries, Tasks, and controls. */
function CardEditor({
  card,
  boardStatus,
  goal,
  command,
  disabled,
  tasks,
  workspaceId,
}: {
  card: GoalCard;
  boardStatus: GoalBoardCardStatus | undefined;
  goal: GoalRecord;
  command: GoalCommand;
  disabled: boolean;
  tasks: readonly GoalTask[];
  workspaceId: string;
}) {
  const [expanded, setExpanded] = useState(false);
  const [description, setDescription] = useState(card.description);
  const [boardOrder, setBoardOrder] = useState(String(card.boardOrder));
  const [line, setLine] = useState(card.line ?? '');
  const [labelsText, setLabelsText] = useState(card.labels.join(', '));
  const [disposition, setDisposition] = useState<'proposed' | 'backlog' | 'selected' | 'parked'>(
    card.disposition === 'cut' ? 'parked' : card.disposition
  );
  const [dispositionReason, setDispositionReason] = useState(card.dispositionReason ?? '');
  const [reason, setReason] = useState('');
  const [cancelOpen, setCancelOpen] = useState(false);
  const [entryKind, setEntryKind] = useState<'note' | 'decision' | 'summary' | 'request-changes'>(
    'note'
  );
  const [entryBody, setEntryBody] = useState('');
  const [entryError, setEntryError] = useState<string | null>(null);
  const [reviewTarget, setReviewTarget] = useState<GoalTask['turns'][number]['delivery']>();
  const sendingEntry = command.isPending;
  const scope = { workspaceId: goal.workspaceId, threadId: goal.threadId, goalId: goal.goalId };
  const client = useOptionalCoreClient();
  const supportsPreview = hasCascadePreviewSupport(client);
  const cardPreview = useCascadePreview(
    {
      workspaceId: scope.workspaceId,
      action: 'goal.card.cancel',
      threadId: scope.threadId,
      goalId: scope.goalId,
      cardId: card.cardId,
    },
    cancelOpen
  );
  const label = cardLabel(card);
  const linked = tasks.filter((task) => task.cardId === card.cardId);
  // Choose the producing attempt before looking for a result. Never fall back to an older Turn.
  const latest = linked
    .flatMap((task) => task.turns)
    .reduce<GoalTask['turns'][number] | undefined>(
      (prior, turn) =>
        turn.attempt?.role === 'worker' &&
        turn.attempt.taskSequence > (prior?.attempt?.taskSequence ?? 0)
          ? turn
          : prior,
      undefined
    );
  const delivery =
    latest?.attempt?.requirementRevision === card.requirementRevision &&
    !boardStatus?.upstreamChanged
      ? latest.delivery
      : undefined;
  const closed = card.disposition === 'cut' || card.replacedBy.length > 0;
  const archived = card.archived !== null;

  return (
    <li
      id={`goal-card-${card.cardId}`}
      tabIndex={-1}
      aria-label={label}
      className="ok-card rounded-ok-lg border border-separator bg-card p-4 space-y-3 outline-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-focus"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-medium">{label}</h3>
        <div className="flex flex-wrap items-center gap-2">
          <StatusLight tone={closed ? 'neutral' : 'positive'}>{dispositionLabel(card)}</StatusLight>
          <StatusLight tone={boardStatus?.status === 'blocked' ? 'negative' : 'neutral'}>
            {derivedStatusLabel(boardStatus?.status)}
          </StatusLight>
          {archived ? <StatusLight tone="neutral">Archived</StatusLight> : null}
          <ActionButton isQuiet onPress={() => setExpanded((open) => !open)}>
            {expanded ? 'Hide details' : 'Details'}
          </ActionButton>
        </div>
      </div>

      {card.dispositionReason ? <p>{card.dispositionReason}</p> : null}
      {boardStatus?.upstreamChanged ? <p>Newer input version is available for this card.</p> : null}
      {boardStatus && boardStatus.returnCount > 0 ? (
        <p>Formal returns: {boardStatus.returnCount}</p>
      ) : null}
      {boardStatus?.blockedReasons.some((reason) => reason.startsWith('stagnation_limit:')) ? (
        <div className="space-y-2">
          <p>
            Continuing resets the formal return count for this card only. Editing the card does not
            reset it.
          </p>
          <Button
            variant="secondary"
            isDisabled={disabled}
            onPress={() =>
              command.mutate({
                operation: 'goal.settings.update',
                input: {
                  ...scope,
                  expectedRevision: goal.changeRevision,
                  settings: goal.settings,
                  continueCardId: card.cardId,
                },
              })
            }
          >
            Continue this card
          </Button>
        </div>
      ) : null}
      {boardStatus && boardStatus.blockedReasons.length > 0 ? (
        <p>Blocked: {boardStatus.blockedReasons.join(', ')}</p>
      ) : null}
      {card.labels.length > 0 ? <p>Labels: {card.labels.join(', ')}</p> : null}
      {card.acceptedDelivery ? <p>Accepted delivery recorded.</p> : null}

      {linked.length === 0 ? (
        <p>No Task linked</p>
      ) : (
        <ul className="space-y-1">
          {linked.map((task) => (
            <li key={task.threadId} className="flex items-center gap-2">
              <Link to={threadPath(workspaceId, task.threadId)} state={threadRouteState('task')}>
                {label} ({task.role})
              </Link>
              <span>{taskState(task)}</span>
              {task.turns.some((turn) => turn.deliveryUnreadable) ? (
                <span>A delivery cannot be read.</span>
              ) : null}
              {task.turns.length > 0 ? (
                <span>{task.turns.length === 1 ? '1 turn' : `${task.turns.length} turns`}</span>
              ) : null}
            </li>
          ))}
        </ul>
      )}

      {expanded ? (
        <div className="space-y-3 border-t border-separator pt-3">
          {!closed && !archived ? (
            <>
              <TextField
                label="Card description"
                value={description}
                onChange={setDescription}
                isDisabled={disabled}
              />
              <TextField
                label="Board order"
                value={boardOrder}
                onChange={setBoardOrder}
                isDisabled={disabled}
              />
              <TextField label="Line" value={line} onChange={setLine} isDisabled={disabled} />
              <TextField
                label="Labels (comma-separated)"
                value={labelsText}
                onChange={setLabelsText}
                isDisabled={disabled}
              />
              <label className="block space-y-1 text-sm">
                <span>Disposition</span>
                <select
                  className="block w-full rounded-ok border border-border bg-field px-2 py-1"
                  value={disposition}
                  disabled={disabled}
                  onChange={(event) =>
                    setDisposition(
                      event.target.value as 'proposed' | 'backlog' | 'selected' | 'parked'
                    )
                  }
                >
                  <option value="proposed">Proposed</option>
                  <option value="backlog">Backlog</option>
                  <option value="selected">Selected</option>
                  <option value="parked">Parked</option>
                </select>
              </label>
              {disposition === 'parked' ? (
                <TextField
                  label="Park reason"
                  value={dispositionReason}
                  onChange={setDispositionReason}
                  isDisabled={disabled}
                />
              ) : null}
              <Button
                aria-describedby={EDIT_CONSEQUENCE}
                isDisabled={
                  disabled ||
                  !description.trim() ||
                  !Number.isSafeInteger(Number(boardOrder)) ||
                  (disposition === 'parked' && !dispositionReason.trim())
                }
                onPress={() => {
                  const labels = labelsText
                    .split(',')
                    .map((item) => item.trim())
                    .filter(Boolean);
                  command.mutate({
                    operation: 'goal.card.edit',
                    input: {
                      ...scope,
                      cardId: card.cardId,
                      expectedRevision: card.revision,
                      description,
                      boardOrder: Number(boardOrder),
                      line: line.trim() ? line.trim() : null,
                      labels,
                      disposition,
                      dispositionReason: disposition === 'parked' ? dispositionReason.trim() : null,
                    },
                  });
                }}
              >
                Save card
              </Button>
            </>
          ) : null}

          <div className="space-y-2 border-t border-separator pt-3">
            <label className="block space-y-1 text-sm">
              <span>Entry kind</span>
              <select
                className="block w-full rounded-ok border border-border bg-field px-2 py-1"
                value={entryKind}
                disabled={disabled || sendingEntry}
                onChange={(event) => {
                  setEntryError(null);
                  setReviewTarget(event.target.value === 'request-changes' ? delivery : undefined);
                  setEntryKind(
                    event.target.value as 'note' | 'decision' | 'summary' | 'request-changes'
                  );
                }}
              >
                <option value="note">Note</option>
                <option value="decision">Decision</option>
                <option value="summary">Summary</option>
                {delivery || entryKind === 'request-changes' ? (
                  <option value="request-changes">Send back (request changes)</option>
                ) : null}
              </select>
            </label>
            <TextField
              label="Card entry"
              value={entryBody}
              onChange={(value) => {
                setEntryError(null);
                setEntryBody(value);
              }}
              isDisabled={disabled || sendingEntry}
            />
            {entryError ? <InlineAlert message={entryError} /> : null}
            <Button
              variant="secondary"
              isDisabled={disabled || sendingEntry || !entryBody.trim()}
              onPress={() => {
                const body = entryBody.trim();
                if (entryKind === 'request-changes') {
                  if (
                    !delivery ||
                    delivery.itemId !== reviewTarget?.itemId ||
                    delivery.digest !== reviewTarget.digest
                  ) {
                    setEntryError(
                      'The delivery changed. Review the new result and select Send back again.'
                    );
                    setEntryKind('note');
                    return;
                  }
                  setEntryError(null);
                  command.mutate(
                    {
                      operation: 'goal.entry.add',
                      input: {
                        ...scope,
                        entry: {
                          goalId: goal.goalId,
                          cardId: card.cardId,
                          cardRevision: card.revision,
                          kind: 'review',
                          outcome: 'request-changes',
                          category: 'quality',
                          deliveryItemId: delivery.itemId,
                          deliveryDigest: delivery.digest,
                          body,
                        },
                      },
                    },
                    {
                      onSuccess: () => {
                        setEntryBody('');
                        setEntryKind('note');
                        setReviewTarget(undefined);
                      },
                    }
                  );
                  return;
                }
                const entry =
                  entryKind === 'note'
                    ? {
                        goalId: goal.goalId,
                        cardId: card.cardId,
                        cardRevision: card.revision,
                        kind: 'note' as const,
                        body,
                      }
                    : entryKind === 'decision'
                      ? {
                          goalId: goal.goalId,
                          cardId: card.cardId,
                          cardRevision: card.revision,
                          kind: 'decision' as const,
                          scope: 'card' as const,
                          rationale: body,
                          replacesItemId: null,
                          body,
                        }
                      : {
                          goalId: goal.goalId,
                          cardId: card.cardId,
                          cardRevision: card.revision,
                          requirementRevision: card.requirementRevision,
                          nodeOrder: 1,
                          taskSequence: 0,
                          supersedesItemId: null,
                          kind: 'summary' as const,
                          body,
                        };
                command.mutate(
                  { operation: 'goal.entry.add', input: { ...scope, entry } },
                  { onSuccess: () => setEntryBody('') }
                );
              }}
            >
              Post entry
            </Button>
          </div>

          <div className="flex flex-wrap gap-2 border-t border-separator pt-3">
            {archived ? (
              <Button
                variant="secondary"
                isDisabled={disabled}
                onPress={() =>
                  command.mutate({
                    operation: 'goal.change.propose',
                    input: {
                      ...scope,
                      summary: `Restore card ${card.cardId}`,
                      applyDirectly: true,
                      operations: [
                        {
                          op: 'card.restore',
                          cardId: card.cardId,
                          expectedRevision: card.revision,
                        },
                      ],
                    },
                  })
                }
              >
                Restore card
              </Button>
            ) : (
              <Button
                variant="secondary"
                isDisabled={disabled || boardStatus?.status === 'running'}
                onPress={() =>
                  command.mutate({
                    operation: 'goal.change.propose',
                    input: {
                      ...scope,
                      summary: `Archive card ${card.cardId}`,
                      applyDirectly: true,
                      operations: [
                        {
                          op: 'card.archive',
                          cardId: card.cardId,
                          expectedRevision: card.revision,
                          reason: 'Archived from Goal board.',
                        },
                      ],
                    },
                  })
                }
              >
                Archive card
              </Button>
            )}
          </div>

          {!closed ? (
            <div className="space-y-2 border-t border-separator pt-3">
              <TextField
                label="Card cancellation reason"
                value={reason}
                onChange={setReason}
                isDisabled={disabled}
              />
              {supportsPreview ? (
                <Modal
                  isOpen={cancelOpen}
                  onOpenChange={setCancelOpen}
                  trigger={
                    <Button
                      variant="negative"
                      fillStyle="outline"
                      aria-describedby={CANCEL_CARD_CONSEQUENCE}
                      isDisabled={disabled || !reason.trim()}
                    >
                      Cancel card
                    </Button>
                  }
                >
                  <Dialog title="Cancel card">
                    <p>{timelineCopy.cancelCardConsequence}</p>
                    <CascadeImpactList
                      action="goal.card.cancel"
                      preview={cardPreview.data}
                      isLoading={cardPreview.isLoading}
                      isError={cardPreview.isError}
                      onRetry={() => void cardPreview.refetch()}
                    />
                    <DialogFooter>
                      <Button slot="close" variant="secondary">
                        Keep card
                      </Button>
                      <Button
                        variant="negative"
                        isDisabled={disabled || !reason.trim()}
                        onPress={() => {
                          command.mutate(
                            {
                              operation: 'goal.card.cancel',
                              input: {
                                ...scope,
                                cardId: card.cardId,
                                expectedRevision: card.revision,
                                reason,
                                ...(cardPreview.data?.confirmationRequired
                                  ? { confirmCascadeDigest: cardPreview.data.confirmationDigest }
                                  : {}),
                              },
                            },
                            {
                              onSuccess: () => setCancelOpen(false),
                              onError: (error) => {
                                if (isCascadeConfirmationError(error)) {
                                  void cardPreview.refetch();
                                  return;
                                }
                                setCancelOpen(false);
                              },
                            }
                          );
                        }}
                      >
                        Confirm cancel card
                      </Button>
                    </DialogFooter>
                  </Dialog>
                </Modal>
              ) : (
                <Button
                  variant="negative"
                  fillStyle="outline"
                  aria-describedby={CANCEL_CARD_CONSEQUENCE}
                  isDisabled={disabled || !reason.trim()}
                  onPress={() =>
                    command.mutate({
                      operation: 'goal.card.cancel',
                      input: {
                        ...scope,
                        cardId: card.cardId,
                        expectedRevision: card.revision,
                        reason,
                      },
                    })
                  }
                >
                  Cancel card
                </Button>
              )}
            </div>
          ) : null}
        </div>
      ) : null}
    </li>
  );
}

/** One Goal journey: See Lines living board, settings, Needs you decisions, and narrative. */
export function GoalScreen() {
  const { workspaceId: routeWorkspaceId = '', threadId = '' } = useSurfaceParams('thread');
  const workspaceId = useCurrentWorkspaceId(routeWorkspaceId);
  const navigate = useNavigate();
  const location = useLocation();
  const [searchParams, setSearchParams] = useSearchParams();
  const view = useGoalView(workspaceId, threadId);
  const command = useGoalCommand(workspaceId ?? '', threadId);
  const connection = useConnection();
  const [intent, setIntent] = useState('');
  const [description, setDescription] = useState('');
  const [newLine, setNewLine] = useState('');
  const [newLabels, setNewLabels] = useState('');
  const [pauseReason, setPauseReason] = useState('');
  const [reason, setReason] = useState('');
  const [cancelGoalOpen, setCancelGoalOpen] = useState(false);
  const [inspect, setInspect] = useState(false);
  const [showArchived, setShowArchived] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [maxConcurrent, setMaxConcurrent] = useState('');
  const [boardChangesMode, setBoardChangesMode] =
    useState<GoalSettings['approvalPolicy']['boardChanges']>('structural-only');
  const [maxReturns, setMaxReturns] = useState('');
  const [reviewCadence, setReviewCadence] = useState('');
  const sheets = useTimelineSheets();

  const currentGoal = view.data?.goal ?? null;
  useEffect(() => {
    if (!currentGoal) return;
    setMaxConcurrent(
      currentGoal.settings.maxConcurrentTasks === null
        ? ''
        : String(currentGoal.settings.maxConcurrentTasks)
    );
    setBoardChangesMode(currentGoal.settings.approvalPolicy.boardChanges);
    setMaxReturns(
      currentGoal.settings.maxReturnsBeforeStop === null
        ? ''
        : String(currentGoal.settings.maxReturnsBeforeStop)
    );
    setReviewCadence(
      currentGoal.settings.reviewCadenceSeconds === null
        ? ''
        : String(currentGoal.settings.reviewCadenceSeconds)
    );
  }, [currentGoal]);

  const goalCancelPreview = useCascadePreview(
    workspaceId && view.data?.goal
      ? {
          workspaceId,
          action: 'goal.cancel',
          threadId: view.data.goal.threadId,
          goalId: view.data.goal.goalId,
        }
      : null,
    cancelGoalOpen
  );
  const cardAnchor = searchParams.get('card');
  useEffect(() => {
    if (!cardAnchor || !view.data?.cards.some((card) => card.cardId === cardAnchor)) return;
    focusGoalCard(cardAnchor);
  }, [cardAnchor, view.data]);

  const disabled = connection.checking || connection.failed || command.isPending;
  if (!workspaceId || view.isLoading)
    return (
      <div aria-busy="true">
        <Skeleton lines={5} />
      </div>
    );
  if (view.isError)
    return <InlineAlert message="Couldn't load this Goal." onRetry={() => void view.refetch()} />;
  const data = view.data!;
  const goal = data.goal;
  const error = command.error ? (
    <InlineAlert
      message={
        command.error instanceof ApiCallError
          ? `Goal command rejected: ${command.error.code ?? command.error.status}.`
          : "Couldn't update this Goal."
      }
      onRetry={
        disabled || !command.variables ? undefined : () => command.mutate(command.variables!)
      }
    />
  ) : null;
  if (!goal)
    return (
      <main className="mx-auto max-w-3xl space-y-4 px-6 py-8">
        <h1>Create Goal</h1>
        <TextField label="Goal intent" value={intent} onChange={setIntent} isDisabled={disabled} />
        {error}
        <Button
          isDisabled={disabled || !intent.trim()}
          onPress={() =>
            command.mutate(
              {
                operation: 'goal.create',
                input: { workspaceId, intent, originThreadId: threadId },
              },
              {
                onSuccess: (result) => {
                  if (result?.goal)
                    void navigate(threadPath(workspaceId, result.goal.threadId), {
                      state: threadRouteState('goal'),
                    });
                },
              }
            )
          }
        >
          Create Goal
        </Button>
      </main>
    );

  const scope = { workspaceId, threadId: goal.threadId, goalId: goal.goalId };
  const closed = Boolean(goal.disposition);
  const writesDisabled = disabled || closed;
  const profile = selectAgentProfile({ entryPath: 'conversation', mode: 'goal' });
  const taskLabels = new Map(
    data.tasks.map((task) => {
      const card = data.cards.find((entry) => entry.cardId === task.cardId);
      return [task.threadId, card ? cardLabel(card) : timelineCopy.linkedTask] as const;
    })
  );
  const cardByThread = new Map(data.tasks.map((task) => [task.threadId, task.cardId] as const));
  const boardCardStates = data.board?.cardStates ?? {};
  const visibleCards = data.cards.filter((card) => showArchived || card.archived === null);
  const archivedCount = data.cards.filter((card) => card.archived !== null).length;
  const linesMap = new Map<string, GoalCard[]>();
  for (const card of visibleCards) {
    const key = card.line ?? 'General';
    const group = linesMap.get(key) ?? [];
    group.push(card);
    linesMap.set(key, group);
  }
  const conversationThreadIds = data.conversationThreadIds ?? [];

  function rememberCard(cardId: string) {
    const next = new URLSearchParams(searchParams);
    next.set('card', cardId);
    setSearchParams(next, { replace: true });
  }

  return (
    <main
      className="mx-auto max-w-3xl space-y-6 px-6 py-8 pb-24"
      data-agent-profile={profile.state === 'ready' ? profile.profile.id : 'error'}
    >
      <header className="space-y-2">
        <h1>{goal.intent}</h1>
        <div className="flex flex-wrap items-center gap-2">
          <StatusLight tone={goal.paused ? 'negative' : 'neutral'}>{goalStatus(goal)}</StatusLight>
          <StatusLight tone="neutral">
            {goal.goalMode === 'continuous' ? 'Continuous' : 'Convergent'}
          </StatusLight>
          <StatusLight tone="neutral">{delegationLabel(goal)}</StatusLight>
        </div>
        {goal.paused ? <p>Paused: {goal.paused.reason}</p> : null}
        <p>Worker results remain evidence until a person accepts completion.</p>
        <div className="flex flex-wrap items-center gap-2">
          <ActionButton
            isQuiet
            aria-label={timelineCopy.inspectGoal}
            onPress={() => setInspect((open) => !open)}
          >
            {timelineCopy.inspectRun}
          </ActionButton>
          <ActionButton isQuiet onPress={() => setSettingsOpen((open) => !open)}>
            {settingsOpen ? 'Hide settings' : 'Goal settings'}
          </ActionButton>
          {!closed ? (
            <ActionButton
              isQuiet
              isDisabled={writesDisabled}
              onPress={() =>
                command.mutate({
                  operation: 'goal.conversation.link',
                  input: { ...scope },
                })
              }
            >
              Start conversation
            </ActionButton>
          ) : null}
        </div>
        {conversationThreadIds.length > 0 ? (
          <div className="space-y-1">
            <p className="text-sm">Parallel conversations:</p>
            <ul className="flex flex-wrap gap-2">
              {conversationThreadIds.map((convId, index) => (
                <li key={convId}>
                  <Link to={threadPath(workspaceId, convId)} state={threadRouteState('chat')}>
                    Conversation {index + 1}
                  </Link>
                </li>
              ))}
            </ul>
          </div>
        ) : null}
      </header>

      {inspect ? (
        <aside
          aria-label={timelineCopy.inspectorLabel}
          data-surface="inspector"
          className="space-y-2"
        >
          <h2>{timelineCopy.inspectorLabel}</h2>
          <h3>{timelineCopy.identifiersHeading}</h3>
          <p>Goal</p>
          <p className="break-all">{goal.goalId}</p>
          <p>Responsible person</p>
          <p className="break-all">{goal.responsibleUserId}</p>
          {data.cards.map((card) => (
            <div key={card.cardId}>
              <p>Card</p>
              <p className="break-all">{card.cardId}</p>
            </div>
          ))}
          {data.tasks.map((task) => (
            <div key={task.threadId}>
              <p>Task</p>
              <p className="break-all">{task.threadId}</p>
            </div>
          ))}
        </aside>
      ) : null}

      {error}

      {data.board && data.board.issues.length > 0 ? (
        <section aria-label="Board issues" className="space-y-2">
          <h2>Board issues</h2>
          <ul className="space-y-1">
            {data.board.issues.map((issue) => (
              <li key={`${issue.code}:${issue.cardIds.join(',')}:${issue.message}`}>
                <strong>{issue.code}</strong>: {issue.message}
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <section aria-label={timelineCopy.goalBoard} className="space-y-6">
        <section aria-label="Current intent" className="space-y-3">
          <h2>Current intent</h2>
          <p>{goal.intent}</p>
          <p id={EDIT_CONSEQUENCE}>{timelineCopy.goalEditConsequence}</p>
          <TextField
            label="Revised intent"
            value={intent}
            onChange={setIntent}
            isDisabled={writesDisabled}
          />
          <div className="flex flex-wrap gap-2">
            <Button
              aria-describedby={EDIT_CONSEQUENCE}
              isDisabled={writesDisabled || !intent.trim()}
              onPress={() =>
                command.mutate({
                  operation: 'goal.intent.revise',
                  input: { ...scope, expectedRevision: goal.intentRevision, intent },
                })
              }
            >
              Save intent
            </Button>
            {!closed && goal.paused !== null ? (
              <Button
                variant="secondary"
                isDisabled={writesDisabled}
                onPress={() =>
                  command.mutate({
                    operation: 'goal.resume',
                    input: { ...scope, expectedRevision: goal.changeRevision },
                  })
                }
              >
                Resume Goal
              </Button>
            ) : null}
          </div>
          {!closed && goal.paused === null ? (
            <div className="flex flex-wrap items-end gap-2">
              <TextField
                label="Pause reason"
                value={pauseReason}
                onChange={setPauseReason}
                isDisabled={writesDisabled}
              />
              <Button
                variant="secondary"
                isDisabled={writesDisabled || !pauseReason.trim()}
                onPress={() =>
                  command.mutate(
                    {
                      operation: 'goal.pause',
                      input: {
                        ...scope,
                        expectedRevision: goal.changeRevision,
                        reason: pauseReason.trim(),
                      },
                    },
                    { onSuccess: () => setPauseReason('') }
                  )
                }
              >
                Pause Goal
              </Button>
            </div>
          ) : null}
        </section>

        {settingsOpen ? (
          <section
            aria-label="Goal settings"
            className="space-y-3 rounded-ok border border-border p-4"
          >
            <h2>Goal settings</h2>
            <TextField
              label="Max concurrent Tasks (blank for unlimited)"
              value={maxConcurrent}
              onChange={setMaxConcurrent}
              isDisabled={writesDisabled}
            />
            <label className="block space-y-1 text-sm">
              <span>Board change approval policy</span>
              <select
                className="block w-full rounded-ok border border-border bg-field px-2 py-1"
                value={boardChangesMode}
                disabled={writesDisabled}
                onChange={(event) =>
                  setBoardChangesMode(
                    event.target.value as GoalSettings['approvalPolicy']['boardChanges']
                  )
                }
              >
                <option value="always">Always require human approval</option>
                <option value="structural-only">Structural changes require approval</option>
                <option value="coordinator-direct">Coordinator may edit directly</option>
              </select>
            </label>
            <TextField
              label="Max formal returns before stop (blank for unlimited)"
              value={maxReturns}
              onChange={setMaxReturns}
              isDisabled={writesDisabled}
            />
            <TextField
              label="Review cadence in seconds (blank for off)"
              value={reviewCadence}
              onChange={setReviewCadence}
              isDisabled={writesDisabled}
            />
            <Button
              isDisabled={writesDisabled}
              onPress={() => {
                const parseNullablePosInt = (raw: string): number | null => {
                  const trimmed = raw.trim();
                  if (!trimmed) return null;
                  const n = Number(trimmed);
                  return Number.isInteger(n) && n > 0 ? n : null;
                };
                command.mutate({
                  operation: 'goal.settings.update',
                  input: {
                    ...scope,
                    expectedRevision: goal.changeRevision,
                    settings: {
                      maxConcurrentTasks: parseNullablePosInt(maxConcurrent),
                      approvalPolicy: { boardChanges: boardChangesMode },
                      maxReturnsBeforeStop: parseNullablePosInt(maxReturns),
                      reviewCadenceSeconds: parseNullablePosInt(reviewCadence),
                    },
                  },
                });
              }}
            >
              Save settings
            </Button>
          </section>
        ) : null}

        <section aria-label="Lines" className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2>See Lines</h2>
            {archivedCount > 0 ? (
              <ActionButton isQuiet onPress={() => setShowArchived((show) => !show)}>
                {showArchived ? 'Hide archived cards' : `Show archived cards (${archivedCount})`}
              </ActionButton>
            ) : null}
          </div>
          <p id={CANCEL_CARD_CONSEQUENCE}>{timelineCopy.cancelCardConsequence}</p>
          {linesMap.size === 0 ? (
            <p>No active cards on the board yet.</p>
          ) : (
            [...linesMap.entries()].map(([lineName, cards]) => (
              <div key={lineName} className="space-y-2">
                <h3>{lineName}</h3>
                <ul className="space-y-3">
                  {cards.map((card) => (
                    <CardEditor
                      key={`${card.cardId}:${card.revision}`}
                      card={card}
                      boardStatus={boardCardStates[card.cardId]}
                      goal={goal}
                      command={command}
                      disabled={writesDisabled}
                      tasks={data.tasks}
                      workspaceId={workspaceId}
                    />
                  ))}
                </ul>
              </div>
            ))
          )}
          {data.tasks.length === 0 ? <p>No Tasks yet.</p> : null}
          <div className="space-y-2 rounded-ok border border-border p-4">
            <h3>Add card</h3>
            <TextField
              label="New card description"
              value={description}
              onChange={setDescription}
              isDisabled={writesDisabled}
            />
            <TextField
              label="Line (optional)"
              value={newLine}
              onChange={setNewLine}
              isDisabled={writesDisabled}
            />
            <TextField
              label="Labels (optional, comma-separated)"
              value={newLabels}
              onChange={setNewLabels}
              isDisabled={writesDisabled}
            />
            <Button
              aria-describedby={EDIT_CONSEQUENCE}
              isDisabled={writesDisabled || !description.trim()}
              onPress={() => {
                const labels = newLabels
                  .split(',')
                  .map((item) => item.trim())
                  .filter(Boolean);
                command.mutate(
                  {
                    operation: 'goal.card.create',
                    input: {
                      ...scope,
                      description,
                      ...(newLine.trim() ? { line: newLine.trim() } : {}),
                      ...(labels.length > 0 ? { labels } : {}),
                    },
                  },
                  {
                    onSuccess: () => {
                      setDescription('');
                      setNewLine('');
                      setNewLabels('');
                    },
                  }
                );
              }}
            >
              Add card
            </Button>
          </div>
        </section>

        {goal.disposition?.kind === 'accepted' && (
          <section className="space-y-3">
            <h2>Accepted completion</h2>
            <p>
              {plainName(goal.disposition.actorId)
                ? `Accepted by ${plainName(goal.disposition.actorId)}`
                : 'Accepted'}
            </p>
            <p>{goal.disposition.candidate.summary}</p>
            <h3>Unresolved work at acceptance</h3>
            {goal.disposition.candidate.unresolvedWork.length ? (
              <p className="whitespace-pre-wrap">
                {goal.disposition.candidate.unresolvedWork.join('\n')}
              </p>
            ) : (
              <p>None recorded.</p>
            )}
          </section>
        )}

        <section className="space-y-3">
          <h2>Decisions</h2>
          {data.requests.map((request) => {
            const isBoardChange = request.operation === 'goal.change.propose';
            const actor = plainName(request.decidingActorId);
            const candidate = request.exactIntent.candidate;
            const completion = isBoardChange
              ? null
              : GoalCompletionCandidateSchema.safeParse(candidate);
            const boardChangeSummary =
              isBoardChange && typeof request.exactIntent.summary === 'string'
                ? plainName(request.exactIntent.summary)
                : null;
            const boardChangeOps =
              isBoardChange && Array.isArray(request.exactIntent.operations)
                ? request.exactIntent.operations
                : [];
            const summary = isBoardChange
              ? boardChangeSummary
              : candidate &&
                  typeof candidate === 'object' &&
                  'summary' in candidate &&
                  typeof candidate.summary === 'string'
                ? plainName(candidate.summary)
                : null;
            const capturedWork = completion?.success ? completion.data.unresolvedWork : [];
            const capturedEvidence = completion?.success ? completion.data.evidence : [];
            const acceptedCards = completion?.success ? completion.data.acceptedCards : [];
            return (
              <article
                key={request.requestId}
                className="space-y-2 rounded-ok border border-border p-4"
              >
                <h3>{isBoardChange ? 'Board change proposal' : 'Completion acceptance'}</h3>
                {request.state === 'pending' ? <p>{timelineCopy.awaitingDecision}</p> : null}
                {!closed &&
                request.resolution === 'granted' &&
                request.claim === 'unclaimed' &&
                !request.disposition ? (
                  <p>Granted; waiting for the Goal owner to apply this exact decision.</p>
                ) : null}
                {request.disposition ? <p>Decision outcome recorded.</p> : null}
                {actor ? <p>Decision by {actor}</p> : null}
                {summary ? <p>{summary}</p> : null}
                {boardChangeOps.length > 0 ? (
                  <div className="space-y-1 text-xs text-muted">
                    <p>Proposed operations ({boardChangeOps.length}):</p>
                    <ul className="list-disc pl-5 space-y-1">
                      {boardChangeOps.map((rawOp) => {
                        const opObj =
                          rawOp && typeof rawOp === 'object'
                            ? (rawOp as Record<string, unknown>)
                            : {};
                        const opKind = typeof opObj.op === 'string' ? opObj.op : 'change';
                        const details: string[] = [];
                        if (typeof opObj.cardId === 'string') details.push(`card ${opObj.cardId}`);
                        if (typeof opObj.tempId === 'string') details.push(`new ${opObj.tempId}`);
                        if (typeof opObj.description === 'string') {
                          const desc = plainName(opObj.description);
                          if (desc) details.push(desc);
                        }
                        if (typeof opObj.disposition === 'string')
                          details.push(`disposition=${opObj.disposition}`);
                        if (typeof opObj.dispositionReason === 'string') {
                          const r = plainName(opObj.dispositionReason);
                          if (r) details.push(`reason=${r}`);
                        }
                        if (typeof opObj.reason === 'string') {
                          const r = plainName(opObj.reason);
                          if (r) details.push(`reason=${r}`);
                        }
                        if (typeof opObj.parentCardId === 'string')
                          details.push(`parent=${opObj.parentCardId}`);
                        else if (opObj.parentCardId === null) details.push('parent=root');
                        if (Array.isArray(opObj.dependsOn))
                          details.push(
                            `dependsOn=[${opObj.dependsOn.filter((x): x is string => typeof x === 'string').join(', ')}]`
                          );
                        if (Array.isArray(opObj.sources))
                          details.push(`sources=${opObj.sources.length}`);
                        if (Array.isArray(opObj.targets))
                          details.push(`targets=${opObj.targets.length}`);
                        const opKey = `${request.requestId}:${opKind}:${JSON.stringify(opObj)}`;
                        return (
                          <li key={opKey}>
                            <span className="font-mono">{opKind}</span>
                            {details.length > 0 ? `: ${details.join(' · ')}` : ''}
                          </li>
                        );
                      })}
                    </ul>
                  </div>
                ) : null}
                {acceptedCards.length > 0 ? <p>Accepted cards: {acceptedCards.length}</p> : null}
                {capturedWork.map((work) => (
                  <p key={work}>{work}</p>
                ))}
                {capturedEvidence.map((entry) => (
                  <p key={`${entry.kind}:${entry.id}:${entry.digest}`} className="break-all">
                    {entry.kind} {entry.id} {entry.digest}
                  </p>
                ))}
                {request.state === 'pending' && (
                  <>
                    <p id={isBoardChange ? APPROVE_CONSEQUENCE : ACCEPT_CONSEQUENCE}>
                      {isBoardChange
                        ? timelineCopy.approveBoardChangeConsequence
                        : timelineCopy.acceptGoalConsequence}
                    </p>
                    <p id={DENY_CONSEQUENCE}>{timelineCopy.denyConsequence}</p>
                    <div className="flex flex-wrap gap-2">
                      <Button
                        aria-describedby={isBoardChange ? APPROVE_CONSEQUENCE : ACCEPT_CONSEQUENCE}
                        isDisabled={
                          writesDisabled ||
                          (isBoardChange ? boardChangeOps.length === 0 : !completion?.success)
                        }
                        onPress={() =>
                          command.mutate(
                            isBoardChange
                              ? {
                                  operation: 'approval.respond',
                                  input: {
                                    workspaceId: scope.workspaceId,
                                    threadId: scope.threadId,
                                    turnId: request.turnId,
                                    approvalRequestId: request.requestId,
                                    decision: 'granted',
                                  },
                                }
                              : {
                                  operation: 'goal.completion.accept',
                                  input: {
                                    ...scope,
                                    pendingRequestId: request.requestId,
                                    decision: 'granted',
                                  },
                                }
                          )
                        }
                      >
                        {isBoardChange ? 'Approve' : 'Accept completion'}
                      </Button>
                      <Button
                        variant="secondary"
                        aria-describedby={DENY_CONSEQUENCE}
                        isDisabled={writesDisabled}
                        onPress={() =>
                          command.mutate(
                            isBoardChange
                              ? {
                                  operation: 'approval.respond',
                                  input: {
                                    workspaceId: scope.workspaceId,
                                    threadId: scope.threadId,
                                    turnId: request.turnId,
                                    approvalRequestId: request.requestId,
                                    decision: 'denied',
                                  },
                                }
                              : {
                                  operation: 'goal.completion.accept',
                                  input: {
                                    ...scope,
                                    pendingRequestId: request.requestId,
                                    decision: 'denied',
                                  },
                                }
                          )
                        }
                      >
                        {isBoardChange ? 'Reject' : 'Decline'}
                      </Button>
                    </div>
                  </>
                )}
              </article>
            );
          })}
        </section>

        {!closed && (
          <section className="space-y-3">
            <h2>Cancel Goal</h2>
            <p id={CANCEL_CONSEQUENCE}>{timelineCopy.cancelGoalConsequence}</p>
            <TextField
              label="Goal cancellation reason"
              value={reason}
              onChange={setReason}
              isDisabled={disabled}
            />
            <Modal
              isOpen={cancelGoalOpen}
              onOpenChange={setCancelGoalOpen}
              trigger={
                <Button
                  variant="negative"
                  fillStyle="outline"
                  aria-describedby={CANCEL_CONSEQUENCE}
                  isDisabled={disabled || !reason.trim()}
                >
                  Cancel Goal
                </Button>
              }
            >
              <Dialog title="Cancel Goal">
                <p>{timelineCopy.cancelGoalConsequence}</p>
                <CascadeImpactList
                  action="goal.cancel"
                  preview={goalCancelPreview.data}
                  isLoading={goalCancelPreview.isLoading}
                  isError={goalCancelPreview.isError}
                  onRetry={() => void goalCancelPreview.refetch()}
                />
                <DialogFooter>
                  <Button slot="close" variant="secondary">
                    {timelineCopy.keepGoal}
                  </Button>
                  <Button
                    variant="negative"
                    aria-describedby={CANCEL_CONSEQUENCE}
                    isDisabled={disabled || !reason.trim()}
                    onPress={() => {
                      command.mutate(
                        {
                          operation: 'goal.cancel',
                          input: {
                            ...scope,
                            expectedRevision: goal.changeRevision,
                            reason,
                            ...(goalCancelPreview.data?.confirmationRequired
                              ? { confirmCascadeDigest: goalCancelPreview.data.confirmationDigest }
                              : {}),
                          },
                        },
                        {
                          onSuccess: () => setCancelGoalOpen(false),
                          onError: (error) => {
                            if (isCascadeConfirmationError(error)) {
                              void goalCancelPreview.refetch();
                              return;
                            }
                            setCancelGoalOpen(false);
                          },
                        }
                      );
                    }}
                  >
                    {timelineCopy.confirmCancel}
                  </Button>
                </DialogFooter>
              </Dialog>
            </Modal>
          </section>
        )}
      </section>

      <GoalNeedsYou
        workspaceId={workspaceId}
        threadIds={[goal.threadId, ...data.tasks.map((task) => task.threadId)]}
        taskLabels={taskLabels}
        cardByThread={cardByThread}
        onFocusCard={rememberCard}
      />

      <ThreadStream
        workspaceId={workspaceId}
        threadId={goal.threadId}
        narrativeOnly
        mode="goal"
        emptyTitle={timelineCopy.emptyGoalTitle}
        sheets={sheets}
        anchor={anchorFromSearch(location.search)}
        focusItemId={searchParams.get('item')}
        onJumpToItem={(itemId) => {
          const target = timelineJump({
            pathname: location.pathname,
            search: location.search,
            jump: { kind: 'item', itemId },
          });
          navigate({ pathname: target.pathname, search: target.search }, { replace: true });
        }}
      />
    </main>
  );
}
