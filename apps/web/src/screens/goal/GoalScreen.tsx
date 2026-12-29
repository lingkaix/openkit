import { ApiCallError } from '@openkit/core-client';
import {
  GOAL_ATTACHMENT_UNAVAILABLE_MESSAGE,
  type GoalCard,
  type GoalRecord,
  type GoalSettings,
  type GoalView,
} from '@openkit/protocol/retained';
import { useCallback, useEffect, useState } from 'react';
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
  Tag,
  TextAreaField,
  TextField,
} from '../../primitives';
import {
  CascadeImpactList,
  hasCascadePreviewSupport,
  useCascadePreview,
} from '../chat/CascadeImpactList';
import { threadPath, threadRouteState } from '../chat/data';
import type { GoalMentionDelivery } from '../chat/ItemView';
import { ThreadStream } from '../chat/ThreadStream';
import { runStatusLabel, timelineCopy } from '../chat/timeline/copy';
import { GoalNeedsYou } from '../chat/timeline/NeedsYouBar';
import { focusGoalCard } from '../chat/timeline/needs-you';
import { useTimelineSheets } from '../chat/timeline/PhoneChrome';
import { looksLikeIdentifier } from '../chat/timeline/present';
import { selectAgentProfile } from '../chat/timeline/profiles';
import { anchorFromSearch, timelineJump } from '../chat/timeline/window';
import {
  useCreateGoal,
  useCurrentWorkspaceId,
  useGoalCommand,
  useGoalView,
  useGoalViewerAuthority,
  useGoalWorkspaceAgents,
} from './data';
import { GoalCreatePermissionPicker, GoalPermissionSection } from './GoalPermissionPanel';
import { BoardChangeProposalDetails, CompletionAcceptanceDetails } from './GoalProposalDetails';
import {
  activeCoordinatorPermission,
  GOAL_CREATED_WITHOUT_PERMISSION_NOTICE,
  type GoalDelegationProposal,
  permissionStatusBadge,
} from './goal-authority';
import {
  computeProgress,
  descendantCardsOf,
  filterBoardCards,
  formatProgress,
  visibleBoardLabels,
} from './goal-board-view';
import { parseBoardChangeProposal, parseCompletionProposal } from './goal-proposals';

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
  if (goal.stopping) return 'Stopping';
  if (goal.paused !== null) return 'Paused';
  return 'Active';
}

function parseNullablePosInt(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const n = Number(trimmed);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function formatSettingsSummary(settings: GoalSettings): string {
  return [
    `Max concurrent Tasks: ${settings.maxConcurrentTasks === null ? 'unlimited' : settings.maxConcurrentTasks}`,
    `Board change approval policy: ${settings.approvalPolicy.boardChanges}`,
    `Max formal returns before stop: ${settings.maxReturnsBeforeStop === null ? 'unlimited' : settings.maxReturnsBeforeStop}`,
    `Review cadence: ${settings.reviewCadenceSeconds === null ? 'off' : `${settings.reviewCadenceSeconds}s`}`,
  ].join('\n');
}

function formatCardMeta(fields: {
  readonly boardOrder: string | number;
  readonly line: string | null;
  readonly labels: readonly string[];
  readonly disposition: string;
  readonly dispositionReason: string | null;
}): string {
  return [
    `Order: ${fields.boardOrder}`,
    `Line: ${fields.line?.trim() || 'General'}`,
    `Labels: ${fields.labels.length > 0 ? fields.labels.join(', ') : 'none'}`,
    `Disposition: ${fields.disposition}${fields.disposition === 'parked' && fields.dispositionReason ? ` (${fields.dispositionReason})` : ''}`,
  ].join(' · ');
}

/** Shows both the current saved state and the person's kept draft when a concurrent change occurs. */
function DraftConflictNotice({
  label,
  currentText,
  currentDetail,
  draftText,
  draftDetail,
  onUseNewer,
  onKeepDraft,
  onCancel,
}: {
  readonly label: string;
  readonly currentText: string;
  readonly currentDetail?: string;
  readonly draftText: string;
  readonly draftDetail?: string;
  readonly onUseNewer: () => void;
  readonly onKeepDraft: () => void;
  readonly onCancel: () => void;
}) {
  return (
    <section
      aria-label={label}
      className="space-y-3 rounded-ok border border-notice-fg/40 bg-sunken/40 p-3 text-sm"
    >
      <p className="font-medium text-fg-strong">
        This changed while you were editing. Nothing was overwritten and your draft is kept below.
      </p>
      <div className="grid gap-3 md:grid-cols-2">
        <div className="space-y-1 rounded-ok border border-separator bg-card p-2.5">
          <p className="text-xs font-bold text-fg-muted">Current saved version</p>
          <p className="whitespace-pre-wrap text-fg">{currentText}</p>
          {currentDetail ? <p className="text-xs text-fg-muted">{currentDetail}</p> : null}
        </div>
        <div className="space-y-1 rounded-ok border border-separator bg-card p-2.5">
          <p className="text-xs font-bold text-fg-muted">Your unsaved draft</p>
          <p className="whitespace-pre-wrap text-fg">{draftText}</p>
          {draftDetail ? <p className="text-xs text-fg-muted">{draftDetail}</p> : null}
        </div>
      </div>
      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="secondary" onPress={onUseNewer}>
          Use newer version
        </Button>
        <Button size="sm" variant="secondary" onPress={onKeepDraft}>
          Keep my draft on newer version
        </Button>
        <ActionButton isQuiet onPress={onCancel}>
          Cancel
        </ActionButton>
      </div>
    </section>
  );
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

function isRevisionConflictError(error: unknown): boolean {
  return (
    error instanceof ApiCallError &&
    (error.status === 409 || error.code === 'revision_conflict' || error.code === 'conflict')
  );
}

function formatBlockedReason(reason: string): string {
  return reason === 'attachment_unavailable' ? GOAL_ATTACHMENT_UNAVAILABLE_MESSAGE : reason;
}

/** One living-board card: disposition, derived execution status, entries, Tasks, and controls. */
function CardEditor({
  card,
  boardStatus,
  childProgress,
  goal,
  command,
  disabled,
  isResponsible,
  tasks,
  workspaceId,
  onRefresh,
  onConflictChange,
}: {
  card: GoalCard;
  boardStatus: GoalBoardCardStatus | undefined;
  childProgress: string | null;
  goal: GoalRecord;
  command: GoalCommand;
  disabled: boolean;
  isResponsible: boolean;
  tasks: readonly GoalTask[];
  workspaceId: string;
  onRefresh: () => void;
  onConflictChange: (cardId: string, active: boolean) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [cardBaseRevision, setCardBaseRevision] = useState(card.revision);
  const [cardDirty, setCardDirty] = useState(false);
  const [cardConflict, setCardConflict] = useState(false);
  const [description, setDescription] = useState(card.description);
  const [boardOrder, setBoardOrder] = useState(String(card.boardOrder));
  const [line, setLine] = useState(card.line ?? '');
  const [labelsText, setLabelsText] = useState(card.labels.join(', '));
  const [disposition, setDisposition] = useState<'proposed' | 'backlog' | 'selected' | 'parked'>(
    card.disposition === 'cut' ? 'parked' : card.disposition
  );
  const [dispositionReason, setDispositionReason] = useState(card.dispositionReason ?? '');
  const [reason, setReason] = useState('');
  const [cancelBaseRevision, setCancelBaseRevision] = useState<number | null>(null);
  const [cancelOpen, setCancelOpen] = useState(false);
  const [entryKind, setEntryKind] = useState<'note' | 'decision' | 'summary' | 'request-changes'>(
    'note'
  );
  const [entryBody, setEntryBody] = useState('');
  const [entryError, setEntryError] = useState<string | null>(null);
  const [reviewTarget, setReviewTarget] = useState<GoalTask['turns'][number]['delivery']>();
  const sendingEntry = command.isPending;
  const labelsKey = card.labels.join(', ');
  const cardDisposition: 'proposed' | 'backlog' | 'selected' | 'parked' =
    card.disposition === 'cut' ? 'parked' : card.disposition;
  useEffect(() => {
    if (cardDirty) return;
    setCardBaseRevision(card.revision);
    setDescription(card.description);
    setBoardOrder(String(card.boardOrder));
    setLine(card.line ?? '');
    setLabelsText(labelsKey);
    setDisposition(cardDisposition);
    setDispositionReason(card.dispositionReason ?? '');
  }, [
    card.revision,
    card.description,
    card.boardOrder,
    card.line,
    labelsKey,
    cardDisposition,
    card.dispositionReason,
    cardDirty,
  ]);
  const cardHasConflict = cardConflict || (cardDirty && cardBaseRevision !== card.revision);
  function resetCardDraft() {
    setCardDirty(false);
    setCardConflict(false);
    onConflictChange(card.cardId, false);
    setCardBaseRevision(card.revision);
    setDescription(card.description);
    setBoardOrder(String(card.boardOrder));
    setLine(card.line ?? '');
    setLabelsText(card.labels.join(', '));
    setDisposition(cardDisposition);
    setDispositionReason(card.dispositionReason ?? '');
  }
  function editCardField<T>(setter: (value: T) => void, value: T) {
    if (!cardDirty) {
      setCardBaseRevision(card.revision);
      setCardDirty(true);
    }
    setter(value);
  }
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
  const blockedReasons = boardStatus?.blockedReasons ?? [];
  const hasUnavailableAttachment =
    card.upstreamInputs.some((input) => input.kind === 'unavailable') ||
    card.designatedKnowledgePages.includes(GOAL_ATTACHMENT_UNAVAILABLE_MESSAGE);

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
      {hasUnavailableAttachment ? (
        <p className="text-xs text-fg-muted">{GOAL_ATTACHMENT_UNAVAILABLE_MESSAGE}</p>
      ) : null}
      {card.wave ? <p className="text-xs text-fg-muted">Group: {card.wave}</p> : null}
      {childProgress ? <p className="text-xs text-fg-muted">Sub-cards: {childProgress}</p> : null}
      {boardStatus?.upstreamChanged ? <p>Newer input version is available for this card.</p> : null}
      {boardStatus && boardStatus.returnCount > 0 ? (
        <p>Formal returns: {boardStatus.returnCount}</p>
      ) : null}
      {isResponsible &&
      boardStatus?.blockedReasons.some((reason) => reason.startsWith('stagnation_limit:')) ? (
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
      {blockedReasons.length > 0 ? (
        <p>Blocked: {blockedReasons.map(formatBlockedReason).join(', ')}</p>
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
          {isResponsible && !closed && !archived ? (
            <>
              {cardHasConflict ? (
                <DraftConflictNotice
                  label="Card edit conflict"
                  currentText={card.description}
                  currentDetail={formatCardMeta(card)}
                  draftText={description}
                  draftDetail={formatCardMeta({
                    boardOrder,
                    line: line.trim() || null,
                    labels: labelsText
                      .split(',')
                      .map((item) => item.trim())
                      .filter(Boolean),
                    disposition,
                    dispositionReason: disposition === 'parked' ? dispositionReason.trim() : null,
                  })}
                  onUseNewer={resetCardDraft}
                  onKeepDraft={() => {
                    setCardBaseRevision(card.revision);
                    setCardConflict(false);
                    onConflictChange(card.cardId, false);
                  }}
                  onCancel={() => {
                    resetCardDraft();
                    setExpanded(false);
                  }}
                />
              ) : null}
              <TextAreaField
                label="Card description"
                value={description}
                onChange={(value) => editCardField(setDescription, value)}
                isDisabled={disabled}
              />
              <TextField
                label="Board order"
                value={boardOrder}
                onChange={(value) => editCardField(setBoardOrder, value)}
                isDisabled={disabled}
              />
              <TextField
                label="Line"
                value={line}
                onChange={(value) => editCardField(setLine, value)}
                isDisabled={disabled}
              />
              <TextField
                label="Labels (comma-separated)"
                value={labelsText}
                onChange={(value) => editCardField(setLabelsText, value)}
                isDisabled={disabled}
              />
              <label className="block space-y-1 text-sm">
                <span>Disposition</span>
                <select
                  className="block w-full rounded-ok border border-border bg-field px-2 py-1"
                  value={disposition}
                  disabled={disabled}
                  onChange={(event) =>
                    editCardField(
                      setDisposition,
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
                  onChange={(value) => editCardField(setDispositionReason, value)}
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
                  command.mutate(
                    {
                      operation: 'goal.card.edit',
                      input: {
                        ...scope,
                        cardId: card.cardId,
                        expectedRevision: cardBaseRevision,
                        description,
                        boardOrder: Number(boardOrder),
                        line: line.trim() ? line.trim() : null,
                        labels,
                        disposition,
                        dispositionReason:
                          disposition === 'parked' ? dispositionReason.trim() : null,
                      },
                    },
                    {
                      onSuccess: () => {
                        setCardDirty(false);
                        setCardConflict(false);
                        onConflictChange(card.cardId, false);
                      },
                      onError: (err) => {
                        if (isRevisionConflictError(err)) {
                          setCardConflict(true);
                          onConflictChange(card.cardId, true);
                          onRefresh();
                        }
                      },
                    }
                  );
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
                value={isResponsible ? entryKind : 'note'}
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
                {isResponsible ? <option value="decision">Decision</option> : null}
                {isResponsible ? <option value="summary">Summary</option> : null}
                {isResponsible && (delivery || entryKind === 'request-changes') ? (
                  <option value="request-changes">Send back (request changes)</option>
                ) : null}
              </select>
            </label>
            <TextAreaField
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
                const selectedKind = isResponsible ? entryKind : 'note';
                if (selectedKind === 'request-changes') {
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
                  selectedKind === 'note'
                    ? {
                        goalId: goal.goalId,
                        cardId: card.cardId,
                        cardRevision: card.revision,
                        kind: 'note' as const,
                        body,
                      }
                    : selectedKind === 'decision'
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

          {isResponsible ? (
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
          ) : null}

          {isResponsible && !closed ? (
            <div className="space-y-2 border-t border-separator pt-3">
              <TextField
                label="Card cancellation reason"
                value={reason}
                onChange={(value) => {
                  if (!value) setCancelBaseRevision(null);
                  else if (cancelBaseRevision === null) setCancelBaseRevision(card.revision);
                  setReason(value);
                }}
                isDisabled={disabled}
              />
              {supportsPreview ? (
                <Modal
                  isOpen={cancelOpen}
                  onOpenChange={(open) => {
                    if (open && cancelBaseRevision === null) setCancelBaseRevision(card.revision);
                    setCancelOpen(open);
                  }}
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
                                expectedRevision: cancelBaseRevision ?? card.revision,
                                reason,
                                ...(cardPreview.data?.confirmationRequired
                                  ? { confirmCascadeDigest: cardPreview.data.confirmationDigest }
                                  : {}),
                              },
                            },
                            {
                              onSuccess: () => {
                                setCancelOpen(false);
                                setReason('');
                                setCancelBaseRevision(null);
                              },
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
                    command.mutate(
                      {
                        operation: 'goal.card.cancel',
                        input: {
                          ...scope,
                          cardId: card.cardId,
                          expectedRevision: cancelBaseRevision ?? card.revision,
                          reason,
                        },
                      },
                      {
                        onSuccess: () => {
                          setReason('');
                          setCancelBaseRevision(null);
                        },
                      }
                    )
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
  const createGoal = useCreateGoal(workspaceId ?? '', threadId);
  const connection = useConnection();
  const [intent, setIntent] = useState('');
  const [intentBaseRevision, setIntentBaseRevision] = useState<number | null>(null);
  const [intentConflict, setIntentConflict] = useState(false);
  const [description, setDescription] = useState('');
  const [newLine, setNewLine] = useState('');
  const [newLabels, setNewLabels] = useState('');
  const [pauseReason, setPauseReason] = useState('');
  const [pauseBaseRevision, setPauseBaseRevision] = useState<number | null>(null);
  const [reason, setReason] = useState('');
  const [cancelGoalBaseRevision, setCancelGoalBaseRevision] = useState<number | null>(null);
  const [cancelGoalOpen, setCancelGoalOpen] = useState(false);
  const [inspect, setInspect] = useState(false);
  const [showArchived, setShowArchived] = useState(false);
  const [boardQuery, setBoardQuery] = useState('');
  const [selectedLabel, setSelectedLabel] = useState<string | null>(null);
  const [createPermission, setCreatePermission] = useState<{
    readonly enabled: boolean;
    readonly delegation: GoalDelegationProposal | undefined;
    readonly valid: boolean;
  }>({ enabled: false, delegation: undefined, valid: true });
  const [permissionFeedback, setPermissionFeedback] = useState<string | null>(null);
  const [permissionConflict, setPermissionConflict] = useState<string | null>(null);
  const [conflictedCardIds, setConflictedCardIds] = useState<ReadonlySet<string>>(() => new Set());
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsDirty, setSettingsDirty] = useState(false);
  const [settingsBaseRevision, setSettingsBaseRevision] = useState<number | null>(null);
  const [settingsConflict, setSettingsConflict] = useState(false);
  const [maxConcurrent, setMaxConcurrent] = useState('');
  const [boardChangesMode, setBoardChangesMode] =
    useState<GoalSettings['approvalPolicy']['boardChanges']>('structural-only');
  const [maxReturns, setMaxReturns] = useState('');
  const [reviewCadence, setReviewCadence] = useState('');
  const sheets = useTimelineSheets();
  const currentGoal = view.data?.goal ?? null;
  const { userId: viewerUserId, isAdministrator } = useGoalViewerAuthority(
    Boolean(workspaceId),
    Boolean(currentGoal?.stopping || currentGoal?.disposition?.kind === 'failed')
  );
  const isResponsible =
    currentGoal !== null && viewerUserId !== null && viewerUserId === currentGoal.responsibleUserId;
  const workspaceAgents = useGoalWorkspaceAgents(
    workspaceId,
    Boolean(workspaceId) && (currentGoal === null || isResponsible)
  );
  const handleCreatePermissionChange = useCallback(
    (next: {
      readonly enabled: boolean;
      readonly delegation: GoalDelegationProposal | undefined;
      readonly valid: boolean;
    }) => {
      setCreatePermission(next);
    },
    []
  );
  const handleCardConflictChange = useCallback((cardId: string, active: boolean) => {
    setConflictedCardIds((prev) => {
      if (active ? prev.has(cardId) : !prev.has(cardId)) return prev;
      const next = new Set(prev);
      if (active) next.add(cardId);
      else next.delete(cardId);
      return next;
    });
  }, []);
  useEffect(() => {
    if (!currentGoal || settingsDirty) return;
    setSettingsBaseRevision(currentGoal.changeRevision);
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
  }, [currentGoal, settingsDirty]);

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

  const disabled =
    connection.checking || connection.failed || command.isPending || createGoal.isPending;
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
  const handledConflict =
    Boolean(permissionConflict) || intentConflict || settingsConflict || conflictedCardIds.size > 0;
  const error =
    command.error && !(handledConflict && isRevisionConflictError(command.error)) ? (
      <InlineAlert
        message={
          isRevisionConflictError(command.error)
            ? 'This Goal changed meanwhile. Refresh and review the current state before trying again.'
            : command.error instanceof ApiCallError
              ? `Goal command rejected: ${command.error.code ?? command.error.status}.`
              : "Couldn't update this Goal."
        }
        onRetry={
          disabled || !command.variables
            ? undefined
            : isRevisionConflictError(command.error)
              ? () => void view.refetch()
              : () => command.mutate(command.variables!)
        }
      />
    ) : null;
  if (!goal) {
    const createError = createGoal.error ? (
      <InlineAlert
        message={
          createGoal.error instanceof ApiCallError
            ? `Goal command rejected: ${createGoal.error.code ?? createGoal.error.status}.`
            : "Couldn't update this Goal."
        }
        onRetry={
          disabled || !createGoal.variables
            ? undefined
            : () => createGoal.mutate(createGoal.variables!)
        }
      />
    ) : null;
    return (
      <main className="mx-auto max-w-3xl space-y-4 px-6 py-8">
        <h1>Create Goal</h1>
        <TextAreaField
          label="Goal intent"
          value={intent}
          onChange={setIntent}
          isDisabled={disabled}
        />
        <GoalCreatePermissionPicker
          workspaceId={workspaceId}
          agents={workspaceAgents.agents}
          agentsLoading={workspaceAgents.isLoading}
          agentsError={workspaceAgents.isError}
          onRetryAgents={workspaceAgents.refetch}
          disabled={disabled}
          onChange={handleCreatePermissionChange}
        />
        {createError}
        <Button
          isDisabled={disabled || !intent.trim() || !createPermission.valid}
          onPress={() =>
            createGoal.mutate(
              {
                intent,
                ...(createPermission.enabled && createPermission.delegation
                  ? { delegation: createPermission.delegation }
                  : {}),
              },
              {
                onSuccess: (result) => {
                  if (result.view.goal) {
                    void navigate(threadPath(workspaceId, result.view.goal.threadId), {
                      state: result.permissionGrantFailed
                        ? { ...threadRouteState('goal'), permissionGrantFailed: true }
                        : threadRouteState('goal'),
                    });
                  }
                },
              }
            )
          }
        >
          Create Goal
        </Button>
      </main>
    );
  }

  const activeGoal = goal;
  const scope = { workspaceId, threadId: activeGoal.threadId, goalId: activeGoal.goalId };
  const closed = Boolean(activeGoal.disposition);
  const stopping = Boolean(activeGoal.stopping);
  const writesDisabled = disabled || closed || stopping;
  const intentHasConflict =
    intentConflict ||
    (intentBaseRevision !== null && intentBaseRevision !== activeGoal.intentRevision);
  const settingsHasConflict =
    settingsConflict ||
    (settingsDirty &&
      settingsBaseRevision !== null &&
      settingsBaseRevision !== activeGoal.changeRevision);
  const draftSettings: GoalSettings = {
    maxConcurrentTasks: parseNullablePosInt(maxConcurrent),
    approvalPolicy: { boardChanges: boardChangesMode },
    maxReturnsBeforeStop: parseNullablePosInt(maxReturns),
    reviewCadenceSeconds: parseNullablePosInt(reviewCadence),
  };
  function editSettingField<T>(setter: (value: T) => void, value: T) {
    if (!settingsDirty) {
      setSettingsBaseRevision(activeGoal.changeRevision);
      setSettingsDirty(true);
    }
    setter(value);
  }
  function resetSettingsDraft() {
    setSettingsDirty(false);
    setSettingsConflict(false);
    setSettingsBaseRevision(activeGoal.changeRevision);
    setMaxConcurrent(
      activeGoal.settings.maxConcurrentTasks === null
        ? ''
        : String(activeGoal.settings.maxConcurrentTasks)
    );
    setBoardChangesMode(activeGoal.settings.approvalPolicy.boardChanges);
    setMaxReturns(
      activeGoal.settings.maxReturnsBeforeStop === null
        ? ''
        : String(activeGoal.settings.maxReturnsBeforeStop)
    );
    setReviewCadence(
      activeGoal.settings.reviewCadenceSeconds === null
        ? ''
        : String(activeGoal.settings.reviewCadenceSeconds)
    );
  }
  const routePermissionGrantFailed =
    (location.state as { readonly permissionGrantFailed?: boolean } | null)
      ?.permissionGrantFailed === true;
  const permissionInitialNotice =
    routePermissionGrantFailed && !activeCoordinatorPermission(goal) && !permissionFeedback
      ? GOAL_CREATED_WITHOUT_PERMISSION_NOTICE
      : null;
  const mentionDeliveries = (
    data as GoalView & { readonly mentionDeliveries?: readonly GoalMentionDelivery[] }
  ).mentionDeliveries;
  const profile = selectAgentProfile({ entryPath: 'conversation', mode: 'goal' });
  const taskLabels = new Map(
    data.tasks.map((task) => {
      const card = data.cards.find((entry) => entry.cardId === task.cardId);
      return [task.threadId, card ? cardLabel(card) : timelineCopy.linkedTask] as const;
    })
  );
  const cardByThread = new Map(data.tasks.map((task) => [task.threadId, task.cardId] as const));
  const boardCardStates = data.board?.cardStates ?? {};
  const archivedCount = data.cards.filter((card) => card.archived !== null).length;
  const availableLabels = visibleBoardLabels(data.cards, showArchived);
  const activeSelectedLabel =
    selectedLabel &&
    availableLabels.some((label) => label.toLowerCase() === selectedLabel.toLowerCase())
      ? selectedLabel
      : null;
  const unarchivedOrShownCards = data.cards.filter(
    (card) => showArchived || card.archived === null
  );
  const filteredCards = filterBoardCards({
    cards: data.cards,
    query: boardQuery,
    selectedLabel: activeSelectedLabel,
    showArchived,
  });
  const filterActive = boardQuery.trim().length > 0 || activeSelectedLabel !== null;
  const allLineCardsMap = new Map<string, GoalCard[]>();
  for (const card of data.cards) {
    const key = card.line ?? 'General';
    const group = allLineCardsMap.get(key) ?? [];
    group.push(card);
    allLineCardsMap.set(key, group);
  }
  const linesMap = new Map<string, GoalCard[]>();
  for (const card of filteredCards) {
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
          <StatusLight tone={goal.paused ? 'negative' : stopping ? 'notice' : 'neutral'}>
            {goalStatus(goal)}
          </StatusLight>
          <StatusLight tone="neutral">
            {goal.goalMode === 'continuous' ? 'Continuous' : 'Convergent'}
          </StatusLight>
          <StatusLight tone="neutral">{permissionStatusBadge(goal, data.cards)}</StatusLight>
        </div>
        {goal.stopping ? (
          <section
            role="status"
            aria-label="Goal stopping"
            className="space-y-1.5 rounded-ok border border-notice-fg/40 bg-sunken/40 p-3 text-sm"
          >
            <p className="font-medium text-fg-strong">Stopping: {goal.stopping.reason}</p>
            <p className="text-fg">
              Waiting for running work to end before this Goal closes. You can wait here while it
              finishes; this page refreshes automatically. New changes and conversations are closed.
            </p>
            {isAdministrator ? (
              <p className="text-fg">
                If work stays held because a Worker host is disconnected, check{' '}
                <Link className="underline text-accent-fg" to="/settings/server-operations">
                  Cleanup in Server operations
                </Link>
                .
              </p>
            ) : (
              <p className="text-fg">
                If work stays held because a Worker host is disconnected, ask a deployment
                administrator to check Cleanup.
              </p>
            )}
          </section>
        ) : null}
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
          {isResponsible ? (
            <ActionButton isQuiet onPress={() => setSettingsOpen((open) => !open)}>
              {settingsOpen ? 'Hide settings' : 'Goal settings'}
            </ActionButton>
          ) : null}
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
          {isResponsible ? (
            <>
              <p id={EDIT_CONSEQUENCE}>{timelineCopy.goalEditConsequence}</p>
              {intentHasConflict ? (
                <DraftConflictNotice
                  label="Goal intent conflict"
                  currentText={goal.intent}
                  draftText={intent}
                  onUseNewer={() => {
                    setIntent(goal.intent);
                    setIntentBaseRevision(goal.intentRevision);
                    setIntentConflict(false);
                  }}
                  onKeepDraft={() => {
                    setIntentBaseRevision(goal.intentRevision);
                    setIntentConflict(false);
                  }}
                  onCancel={() => {
                    setIntent('');
                    setIntentBaseRevision(null);
                    setIntentConflict(false);
                  }}
                />
              ) : null}
              <TextAreaField
                label="Revised intent"
                value={intent}
                onChange={(value) => {
                  if (!value) {
                    setIntent('');
                    setIntentBaseRevision(null);
                    setIntentConflict(false);
                    return;
                  }
                  if (intentBaseRevision === null) setIntentBaseRevision(goal.intentRevision);
                  setIntent(value);
                }}
                isDisabled={writesDisabled}
              />
              <div className="flex flex-wrap gap-2">
                <Button
                  aria-describedby={EDIT_CONSEQUENCE}
                  isDisabled={writesDisabled || !intent.trim()}
                  onPress={() =>
                    command.mutate(
                      {
                        operation: 'goal.intent.revise',
                        input: {
                          ...scope,
                          expectedRevision: intentBaseRevision ?? goal.intentRevision,
                          intent,
                        },
                      },
                      {
                        onSuccess: () => {
                          setIntent('');
                          setIntentBaseRevision(null);
                          setIntentConflict(false);
                        },
                        onError: (err) => {
                          if (isRevisionConflictError(err)) {
                            setIntentConflict(true);
                            void view.refetch();
                          }
                        },
                      }
                    )
                  }
                >
                  Save intent
                </Button>
                {!closed && !stopping && goal.paused !== null ? (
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
              {!closed && !stopping && goal.paused === null ? (
                <div className="flex flex-wrap items-end gap-2">
                  <TextField
                    label="Pause reason"
                    value={pauseReason}
                    onChange={(value) => {
                      if (!value) setPauseBaseRevision(null);
                      else if (pauseBaseRevision === null)
                        setPauseBaseRevision(goal.changeRevision);
                      setPauseReason(value);
                    }}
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
                            expectedRevision: pauseBaseRevision ?? goal.changeRevision,
                            reason: pauseReason.trim(),
                          },
                        },
                        {
                          onSuccess: () => {
                            setPauseReason('');
                            setPauseBaseRevision(null);
                          },
                        }
                      )
                    }
                  >
                    Pause Goal
                  </Button>
                </div>
              ) : null}
            </>
          ) : null}
        </section>

        {isResponsible && settingsOpen ? (
          <section
            aria-label="Goal settings"
            className="space-y-3 rounded-ok border border-border p-4"
          >
            <h2>Goal settings</h2>
            {settingsHasConflict ? (
              <DraftConflictNotice
                label="Goal settings conflict"
                currentText={formatSettingsSummary(goal.settings)}
                draftText={formatSettingsSummary(draftSettings)}
                onUseNewer={resetSettingsDraft}
                onKeepDraft={() => {
                  setSettingsBaseRevision(goal.changeRevision);
                  setSettingsConflict(false);
                }}
                onCancel={() => {
                  resetSettingsDraft();
                  setSettingsOpen(false);
                }}
              />
            ) : null}
            <TextField
              label="Max concurrent Tasks (blank for unlimited)"
              value={maxConcurrent}
              onChange={(value) => editSettingField(setMaxConcurrent, value)}
              isDisabled={writesDisabled}
            />
            <label className="block space-y-1 text-sm">
              <span>Board change approval policy</span>
              <select
                className="block w-full rounded-ok border border-border bg-field px-2 py-1"
                value={boardChangesMode}
                disabled={writesDisabled}
                onChange={(event) =>
                  editSettingField(
                    setBoardChangesMode,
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
              onChange={(value) => editSettingField(setMaxReturns, value)}
              isDisabled={writesDisabled}
            />
            <TextField
              label="Review cadence in seconds (blank for off)"
              value={reviewCadence}
              onChange={(value) => editSettingField(setReviewCadence, value)}
              isDisabled={writesDisabled}
            />
            <Button
              isDisabled={writesDisabled}
              onPress={() => {
                command.mutate(
                  {
                    operation: 'goal.settings.update',
                    input: {
                      ...scope,
                      expectedRevision: settingsBaseRevision ?? goal.changeRevision,
                      settings: draftSettings,
                    },
                  },
                  {
                    onSuccess: () => {
                      setSettingsDirty(false);
                      setSettingsBaseRevision(null);
                      setSettingsConflict(false);
                    },
                    onError: (err) => {
                      if (isRevisionConflictError(err)) {
                        setSettingsConflict(true);
                        void view.refetch();
                      }
                    },
                  }
                );
              }}
            >
              Save settings
            </Button>
          </section>
        ) : null}

        <GoalPermissionSection
          goal={goal}
          cards={data.cards}
          agents={workspaceAgents.agents}
          agentsLoading={workspaceAgents.isLoading}
          agentsError={workspaceAgents.isError}
          onRetryAgents={workspaceAgents.refetch}
          canManage={isResponsible && !closed && !stopping}
          disabled={writesDisabled}
          feedback={permissionFeedback}
          initialNotice={permissionInitialNotice}
          conflictNotice={permissionConflict}
          onClearFeedback={() => {
            setPermissionFeedback(null);
            setPermissionConflict(null);
          }}
          onRefresh={() => {
            setPermissionConflict(null);
            void view.refetch();
          }}
          onSubmitDelegation={({ expectedRevision, delegation, mode }, callbacks) => {
            setPermissionFeedback(null);
            setPermissionConflict(null);
            command.mutate(
              {
                operation: 'goal.intent.revise',
                input: {
                  ...scope,
                  expectedRevision,
                  intent: goal.intent,
                  delegation,
                },
              },
              {
                onSuccess: () => {
                  callbacks?.onSuccess?.();
                  setPermissionFeedback(
                    mode === 'withdraw'
                      ? 'Coordinator permission taken back. No new Worker runs can start under it.'
                      : mode === 'grant'
                        ? 'Coordinator permission granted.'
                        : 'Coordinator permission updated.'
                  );
                },
                onError: (err) => {
                  if (isRevisionConflictError(err)) {
                    setPermissionConflict(
                      'This Goal changed meanwhile. The page was refreshed — review the current state before trying again.'
                    );
                    void view.refetch();
                  }
                },
              }
            );
          }}
        />

        <section aria-label="Lines" className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2>See Lines</h2>
            {archivedCount > 0 ? (
              <ActionButton isQuiet onPress={() => setShowArchived((show) => !show)}>
                {showArchived ? 'Hide archived cards' : `Show archived cards (${archivedCount})`}
              </ActionButton>
            ) : null}
          </div>
          {data.cards.length > 0 ? (
            <div className="space-y-2 rounded-ok border border-separator bg-sunken/30 p-3">
              <div className="flex flex-wrap items-end gap-2">
                <div className="min-w-48 flex-1">
                  <TextField
                    label="Filter board"
                    placeholder="Title, description, label, group, or line"
                    value={boardQuery}
                    onChange={setBoardQuery}
                  />
                </div>
                {filterActive ? (
                  <ActionButton
                    onPress={() => {
                      setBoardQuery('');
                      setSelectedLabel(null);
                    }}
                  >
                    Clear filter
                  </ActionButton>
                ) : null}
              </div>
              {availableLabels.length > 0 ? (
                <div className="flex flex-wrap items-center gap-1.5 text-xs">
                  <span className="text-fg-muted">Labels:</span>
                  {availableLabels.map((label) => {
                    const active = activeSelectedLabel?.toLowerCase() === label.toLowerCase();
                    return (
                      <ActionButton
                        key={label}
                        isQuiet={!active}
                        aria-pressed={active}
                        onPress={() => setSelectedLabel(active ? null : label)}
                      >
                        <Tag>{label}</Tag>
                      </ActionButton>
                    );
                  })}
                </div>
              ) : null}
              {filterActive ? (
                <p className="text-xs text-fg-muted">
                  Showing {filteredCards.length} of {unarchivedOrShownCards.length} cards
                  {!showArchived && archivedCount > 0 ? ' (archived cards hidden)' : ''}.
                </p>
              ) : null}
            </div>
          ) : null}
          {isResponsible ? (
            <p id={CANCEL_CARD_CONSEQUENCE}>{timelineCopy.cancelCardConsequence}</p>
          ) : null}
          {linesMap.size === 0 ? (
            filterActive ? (
              <p>
                No cards match the current filter.
                {!showArchived && archivedCount > 0
                  ? ' Archived cards are hidden; show archived cards to include them.'
                  : ''}
              </p>
            ) : (
              <p>No active cards on the board yet.</p>
            )
          ) : (
            [...linesMap.entries()].map(([lineName, cards]) => {
              const lineProgress = formatProgress(
                computeProgress(allLineCardsMap.get(lineName) ?? cards, boardCardStates)
              );
              return (
                <div key={lineName} className="space-y-2">
                  <div className="flex flex-wrap items-baseline justify-between gap-2">
                    <h3>{lineName}</h3>
                    <span className="text-xs text-fg-muted">{lineProgress}</span>
                  </div>
                  <ul className="space-y-3">
                    {cards.map((card) => {
                      const descendants = descendantCardsOf(card.cardId, data.cards);
                      const childProgress =
                        descendants.length > 0
                          ? formatProgress(computeProgress(descendants, boardCardStates))
                          : null;
                      return (
                        <CardEditor
                          key={card.cardId}
                          card={card}
                          boardStatus={boardCardStates[card.cardId]}
                          childProgress={childProgress}
                          goal={goal}
                          command={command}
                          disabled={writesDisabled}
                          isResponsible={isResponsible}
                          tasks={data.tasks}
                          workspaceId={workspaceId}
                          onRefresh={() => void view.refetch()}
                          onConflictChange={handleCardConflictChange}
                        />
                      );
                    })}
                  </ul>
                </div>
              );
            })
          )}
          {data.tasks.length === 0 ? <p>No Tasks yet.</p> : null}
          <div className="space-y-2 rounded-ok border border-border p-4">
            <h3>{isResponsible ? 'Add card' : 'Propose card'}</h3>
            <TextAreaField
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
              aria-describedby={isResponsible ? EDIT_CONSEQUENCE : undefined}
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
                      ...(isResponsible ? {} : { disposition: 'proposed' as const }),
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
              {isResponsible ? 'Add card' : 'Propose card'}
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
            <CompletionAcceptanceDetails
              parsed={parseCompletionProposal(goal.disposition.candidate, data.cards)}
              cards={data.cards}
            />
            {goal.disposition.candidate.unresolvedWork.length === 0 ? (
              <>
                <h3>Unresolved work at acceptance</h3>
                <p>None recorded.</p>
              </>
            ) : null}
          </section>
        )}

        <section className="space-y-3">
          <h2>Decisions</h2>
          {data.requests.map((request) => {
            const isBoardChange = request.operation === 'goal.change.propose';
            const actor = plainName(request.decidingActorId);
            const parsedBoardChange = isBoardChange
              ? parseBoardChangeProposal(request.exactIntent, data.cards)
              : null;
            const parsedCompletion = !isBoardChange
              ? parseCompletionProposal(request.exactIntent.candidate, data.cards)
              : null;
            const canApprove = isBoardChange
              ? Boolean(parsedBoardChange?.complete)
              : Boolean(parsedCompletion?.complete);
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
                {parsedBoardChange ? (
                  <BoardChangeProposalDetails parsed={parsedBoardChange} />
                ) : parsedCompletion ? (
                  <CompletionAcceptanceDetails parsed={parsedCompletion} cards={data.cards} />
                ) : null}
                {isResponsible && request.state === 'pending' && (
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
                        isDisabled={writesDisabled || !canApprove}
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

        {isResponsible && !closed && !stopping && (
          <section className="space-y-3">
            <h2>Cancel Goal</h2>
            <p id={CANCEL_CONSEQUENCE}>{timelineCopy.cancelGoalConsequence}</p>
            <TextField
              label="Goal cancellation reason"
              value={reason}
              onChange={(value) => {
                if (!value) setCancelGoalBaseRevision(null);
                else if (cancelGoalBaseRevision === null)
                  setCancelGoalBaseRevision(goal.changeRevision);
                setReason(value);
              }}
              isDisabled={writesDisabled}
            />
            <Modal
              isOpen={cancelGoalOpen}
              onOpenChange={(open) => {
                if (open && cancelGoalBaseRevision === null)
                  setCancelGoalBaseRevision(goal.changeRevision);
                setCancelGoalOpen(open);
              }}
              trigger={
                <Button
                  variant="negative"
                  fillStyle="outline"
                  aria-describedby={CANCEL_CONSEQUENCE}
                  isDisabled={writesDisabled || !reason.trim()}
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
                    isDisabled={writesDisabled || !reason.trim()}
                    onPress={() => {
                      command.mutate(
                        {
                          operation: 'goal.cancel',
                          input: {
                            ...scope,
                            expectedRevision: cancelGoalBaseRevision ?? goal.changeRevision,
                            reason,
                            ...(goalCancelPreview.data?.confirmationRequired
                              ? { confirmCascadeDigest: goalCancelPreview.data.confirmationDigest }
                              : {}),
                          },
                        },
                        {
                          onSuccess: () => {
                            setCancelGoalOpen(false);
                            setReason('');
                            setCancelGoalBaseRevision(null);
                          },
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
        mentionDeliveries={mentionDeliveries}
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
