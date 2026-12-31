import { ApiCallError } from '@openkit/core-client';
import { GOAL_ATTACHMENT_UNAVAILABLE_MESSAGE } from '@openkit/protocol/retained';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { useConnection, useOptionalCoreClient } from '../../app/core-client';
import { operationFailure } from '../../app/operation-failure';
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
import { threadPath, threadRouteState, useThreadDashboard } from '../chat/data';
import type { GoalMentionDelivery } from '../chat/ItemView';
import { ThreadStream } from '../chat/ThreadStream';
import { runStatusLabel, timelineCopy } from '../chat/timeline/copy';
import { GoalNeedsYou, useTimelineAttention } from '../chat/timeline/NeedsYouBar';
import { focusGoalCard, toNeedsYouRow } from '../chat/timeline/needs-you';
import { useTimelineSheets } from '../chat/timeline/PhoneChrome';
import { looksLikeIdentifier } from '../chat/timeline/present';
import { selectAgentProfile } from '../chat/timeline/profiles';
import { anchorFromSearch, timelineJump } from '../chat/timeline/window';
import {
  type GoalCard,
  type GoalRecord,
  type GoalSettings,
  type GoalView,
  isConfirmedGoalCommandRefusal,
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
  formatGoalTimestamp,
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
type ConflictPhase = 'none' | 'loading' | 'refresh-failed';
type DraftConflictStatus = 'ready' | 'loading' | 'refresh-failed';

interface CardDraft {
  readonly baseRevision: number;
  readonly description: string;
  readonly boardOrder: string;
  readonly line: string;
  readonly labelsText: string;
  readonly disposition: 'proposed' | 'backlog' | 'selected' | 'parked';
  readonly dispositionReason: string;
  readonly conflict: ConflictPhase;
}

function cardDraftFromCard(card: GoalCard): CardDraft {
  return {
    baseRevision: card.revision,
    description: card.description,
    boardOrder: String(card.boardOrder),
    line: card.line ?? '',
    labelsText: card.labels.join(', '),
    disposition: card.disposition === 'cut' ? 'parked' : card.disposition,
    dispositionReason: card.dispositionReason ?? '',
    conflict: 'none',
  };
}

function DraftConflictNotice({
  label,
  status,
  currentText,
  currentDetail,
  draftText,
  draftDetail,
  onUseNewer,
  onKeepDraft,
  onRefresh,
  onCancel,
}: {
  readonly label: string;
  readonly status: DraftConflictStatus;
  readonly currentText: string;
  readonly currentDetail?: string;
  readonly draftText: string;
  readonly draftDetail?: string;
  readonly onUseNewer: () => void;
  readonly onKeepDraft: () => void;
  readonly onRefresh: () => void;
  readonly onCancel: () => void;
}) {
  return (
    <section
      aria-label={label}
      className="space-y-3 rounded-ok border border-notice-fg/40 bg-sunken/40 p-3 text-sm"
    >
      {status === 'loading' ? (
        <p role="status" className="font-medium text-fg-strong">
          This changed while you were editing. Loading the newer version — your draft is kept below.
        </p>
      ) : status === 'refresh-failed' ? (
        <>
          <p role="alert" className="font-medium text-fg-strong">
            This changed while you were editing, but the newer version couldn&apos;t be loaded. Your
            draft is kept below.
          </p>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="secondary" onPress={onRefresh}>
              Refresh
            </Button>
            <ActionButton isQuiet onPress={onCancel}>
              Cancel
            </ActionButton>
          </div>
        </>
      ) : (
        <>
          <p className="font-medium text-fg-strong">
            This changed while you were editing. Nothing was overwritten and your draft is kept
            below.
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
        </>
      )}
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
  return isConfirmedGoalCommandRefusal(error) && error.code === 'revision_conflict';
}

function isGoalClosedError(error: unknown): boolean {
  return isConfirmedGoalCommandRefusal(error) && error.code === 'goal_closed';
}

function formatCleanupActor(
  actorId: string | undefined,
  viewerUserId: string | null,
  responsibleUserId: string,
  participants: readonly {
    readonly kind: string;
    readonly id: string;
    readonly displayName: string;
  }[]
): string | null {
  if (!actorId) return null;
  if (viewerUserId && actorId === viewerUserId) return 'you';
  const named = plainName(
    participants.find((entry) => entry.kind === 'user' && entry.id === actorId)?.displayName
  );
  if (named) return named;
  return actorId === responsibleUserId ? 'the responsible person' : 'a Workspace member';
}

/** One living-board card: disposition, derived execution status, entries, Tasks, and controls. */
function CardEditor({
  card,
  draft,
  expanded,
  boardStatus,
  blockedText,
  childProgress,
  goal,
  command,
  disabled,
  isResponsible,
  tasks,
  workspaceId,
  onToggleExpanded,
  onUpdateDraft,
  onClearDraft,
  onConflictRefresh,
}: {
  card: GoalCard;
  draft: CardDraft | undefined;
  expanded: boolean;
  boardStatus: GoalBoardCardStatus | undefined;
  blockedText: string;
  childProgress: string | null;
  goal: GoalRecord;
  command: GoalCommand;
  disabled: boolean;
  isResponsible: boolean;
  tasks: readonly GoalTask[];
  workspaceId: string;
  onToggleExpanded: () => void;
  onUpdateDraft: (updater: (current: CardDraft) => CardDraft) => void;
  onClearDraft: () => void;
  onConflictRefresh: (cardId: string, expectedRevision: number) => void;
}) {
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
  const activeDraft = draft ?? cardDraftFromCard(card);
  const {
    baseRevision: cardBaseRevision,
    description,
    boardOrder,
    line,
    labelsText,
    disposition,
    dispositionReason,
  } = activeDraft;
  const cardConflictStatus: DraftConflictStatus | null =
    draft && draft.baseRevision !== card.revision
      ? 'ready'
      : draft?.conflict === 'loading'
        ? 'loading'
        : draft?.conflict === 'refresh-failed'
          ? 'refresh-failed'
          : null;
  function editCardField<K extends keyof CardDraft>(field: K, value: CardDraft[K]) {
    onUpdateDraft((current) => ({ ...current, [field]: value }));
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
  const atReturnLimit = blockedReasons.some((reason) => reason.startsWith('stagnation_limit:'));
  const hasUnknownWorkState = blockedReasons.includes('work_state_unknown');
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
          <ActionButton isQuiet onPress={onToggleExpanded}>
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
      {blockedText ? <p>Blocked: {blockedText}</p> : null}
      {boardStatus && boardStatus.returnCount > 0 && !atReturnLimit ? (
        <p>Formal returns: {boardStatus.returnCount}</p>
      ) : null}
      {isResponsible && atReturnLimit ? (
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
              {cardConflictStatus ? (
                <DraftConflictNotice
                  label="Card edit conflict"
                  status={cardConflictStatus}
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
                  onUseNewer={onClearDraft}
                  onKeepDraft={() => {
                    onUpdateDraft((current) => ({
                      ...current,
                      baseRevision: card.revision,
                      conflict: 'none',
                    }));
                  }}
                  onRefresh={() => onConflictRefresh(card.cardId, cardBaseRevision)}
                  onCancel={() => {
                    onClearDraft();
                    if (expanded) onToggleExpanded();
                  }}
                />
              ) : null}
              <TextAreaField
                label="Card description"
                value={description}
                onChange={(value) => editCardField('description', value)}
                isDisabled={disabled}
              />
              <TextField
                label="Board order"
                value={boardOrder}
                onChange={(value) => editCardField('boardOrder', value)}
                isDisabled={disabled}
              />
              <TextField
                label="Line"
                value={line}
                onChange={(value) => editCardField('line', value)}
                isDisabled={disabled}
              />
              <TextField
                label="Labels (comma-separated)"
                value={labelsText}
                onChange={(value) => editCardField('labelsText', value)}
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
                      'disposition',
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
                  onChange={(value) => editCardField('dispositionReason', value)}
                  isDisabled={disabled}
                />
              ) : null}
              <Button
                aria-describedby={EDIT_CONSEQUENCE}
                isDisabled={
                  disabled ||
                  cardConflictStatus !== null ||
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
                        onClearDraft();
                      },
                      onError: (err) => {
                        if (isRevisionConflictError(err)) {
                          onConflictRefresh(card.cardId, cardBaseRevision);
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
                  isDisabled={disabled || boardStatus?.status === 'running' || hasUnknownWorkState}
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
  return (
    <GoalScreenContent
      key={`${workspaceId ?? ''}/${threadId}`}
      workspaceId={workspaceId}
      threadId={threadId}
    />
  );
}

function formatGoalCommandError(error: unknown, isClosed: boolean): string {
  if (isRevisionConflictError(error)) {
    return 'This Goal changed meanwhile. Refresh and review the current state before trying again.';
  }
  const result = operationFailure(error);
  if (result.kind === 'refused' && result.reason) return result.reason;
  if (isClosed) {
    return 'This Goal is stopping or has ended, so nothing was changed. Refresh to see where it stands.';
  }
  if (result.kind === 'refused' && error instanceof ApiCallError) {
    if (error.status === 401 || error.status === 403 || error.code === 'forbidden') {
      return 'The change was not saved. You do not have permission to make this change.';
    }
    if (error.code === 'goal_not_active') {
      return 'The change was not saved. This Goal is paused or no longer active.';
    }
    if (error.code === 'goal_domain_invalid') {
      return 'The change was not saved. Check the delegation scope and try again.';
    }
    if (error.code === 'goal_task_not_allowed') {
      return 'The change was not saved. This card is not ready for that change right now.';
    }
    if (error.code === 'goal_evidence_unavailable') {
      return 'The change was not saved. Required evidence is unavailable right now.';
    }
    if (error.status === 404 || error.code === 'not_found') {
      return 'The change was not saved. This Goal or card is no longer available. Refresh to see where it stands.';
    }
    if (error.status === 400 || error.code === 'invalid_request') {
      return 'The change was not saved. Check the entered details and try again.';
    }
    return 'The change was not saved. Refresh to check the current Goal state before trying again.';
  }
  return 'Could not confirm whether this change was saved. Refresh to check the current Goal state before trying again.';
}

function GoalScreenContent({
  workspaceId,
  threadId,
}: {
  readonly workspaceId: string | null;
  readonly threadId: string;
}) {
  const navigate = useNavigate();
  const location = useLocation();
  const [searchParams, setSearchParams] = useSearchParams();
  const view = useGoalView(workspaceId, threadId);
  const command = useGoalCommand(workspaceId ?? '', threadId);
  const createGoal = useCreateGoal(workspaceId ?? '', threadId);
  const connection = useConnection();
  const [intent, setIntent] = useState('');
  const [intentBaseRevision, setIntentBaseRevision] = useState<number | null>(null);
  const [intentConflict, setIntentConflict] = useState<ConflictPhase>('none');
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
  const [cardDrafts, setCardDrafts] = useState<Readonly<Record<string, CardDraft>>>({});
  const [expandedCardIds, setExpandedCardIds] = useState<ReadonlySet<string>>(() => new Set());
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsDirty, setSettingsDirty] = useState(false);
  const [settingsBaseRevision, setSettingsBaseRevision] = useState<number | null>(null);
  const [settingsConflict, setSettingsConflict] = useState<ConflictPhase>('none');
  const [maxConcurrent, setMaxConcurrent] = useState('');
  const [boardChangesMode, setBoardChangesMode] =
    useState<GoalSettings['approvalPolicy']['boardChanges']>('structural-only');
  const [maxReturns, setMaxReturns] = useState('');
  const [reviewCadence, setReviewCadence] = useState('');
  const sheets = useTimelineSheets();
  const matchedData =
    view.data &&
    (!view.data.goal ||
      (view.data.goal.workspaceId === workspaceId && view.data.goal.threadId === threadId))
      ? view.data
      : undefined;
  const currentGoal = matchedData?.goal ?? null;
  const attention = useTimelineAttention(currentGoal ? workspaceId : null).data ?? [];
  const acceptedHeading = useRef<HTMLHeadingElement>(null);
  const acceptedHere =
    command.isSuccess &&
    command.variables.operation === 'goal.completion.accept' &&
    command.variables.input.decision === 'granted' &&
    currentGoal?.disposition?.kind === 'accepted' &&
    currentGoal.disposition.pendingRequestId === command.variables.input.pendingRequestId;
  const { userId: viewerUserId, isAdministrator } = useGoalViewerAuthority(
    Boolean(workspaceId),
    Boolean(currentGoal?.stopping || currentGoal?.disposition?.kind === 'failed')
  );
  const cleanupDashboard = useThreadDashboard(
    workspaceId,
    threadId,
    Boolean(
      workspaceId &&
        threadId &&
        currentGoal?.disposition?.kind === 'failed' &&
        matchedData?.cleanupSummary?.requestedByActorId
    )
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
  const toggleCardExpanded = useCallback((cardId: string) => {
    setExpandedCardIds((prev) => {
      const next = new Set(prev);
      if (next.has(cardId)) next.delete(cardId);
      else next.add(cardId);
      return next;
    });
  }, []);
  const updateCardDraft = useCallback(
    (card: GoalCard, updater: (current: CardDraft) => CardDraft) => {
      setCardDrafts((prev) => ({
        ...prev,
        [card.cardId]: updater(prev[card.cardId] ?? cardDraftFromCard(card)),
      }));
    },
    []
  );
  const clearCardDraft = useCallback((cardId: string) => {
    setCardDrafts((prev) => {
      if (!(cardId in prev)) return prev;
      const { [cardId]: _removed, ...rest } = prev;
      return rest;
    });
  }, []);
  const refreshCardConflict = useCallback(
    (card: GoalCard, expectedRevision: number) => {
      setCardDrafts((prev) => ({
        ...prev,
        [card.cardId]: {
          ...(prev[card.cardId] ?? cardDraftFromCard(card)),
          baseRevision: prev[card.cardId]?.baseRevision ?? expectedRevision,
          conflict: 'loading',
        },
      }));
      void view.refetch().then((result) => {
        const latestCard = result.data?.cards.find((entry) => entry.cardId === card.cardId);
        const hasNewer =
          result.isSuccess && latestCard !== undefined && latestCard.revision !== expectedRevision;
        setCardDrafts((prev) => {
          const existing = prev[card.cardId];
          if (!existing || existing.conflict !== 'loading') return prev;
          return {
            ...prev,
            [card.cardId]: { ...existing, conflict: hasNewer ? 'none' : 'refresh-failed' },
          };
        });
      });
    },
    [view]
  );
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
    workspaceId && currentGoal
      ? {
          workspaceId,
          action: 'goal.cancel',
          threadId: currentGoal.threadId,
          goalId: currentGoal.goalId,
        }
      : null,
    cancelGoalOpen
  );
  const cardAnchor = searchParams.get('card');
  const linkedCard = matchedData?.cards.find((card) => card.cardId === cardAnchor)?.cardId;
  useEffect(() => {
    if (linkedCard) focusGoalCard(linkedCard);
  }, [linkedCard]);
  useEffect(() => {
    if (acceptedHere) acceptedHeading.current?.focus();
  }, [acceptedHere]);

  const disabled =
    connection.checking || connection.failed || command.isPending || createGoal.isPending;
  if (!workspaceId || (!matchedData && (view.isLoading || !view.isError)))
    return (
      <div aria-busy="true">
        <Skeleton lines={5} />
      </div>
    );
  if (view.isError && !matchedData)
    return <InlineAlert message="Couldn't load this Goal." onRetry={() => void view.refetch()} />;
  const data = matchedData!;
  const goal = data.goal;
  const closed = Boolean(goal?.disposition);
  const stopping = Boolean(goal?.stopping);
  const goalClosedError = isGoalClosedError(command.error);
  const cannotSubmit = disabled || closed || stopping || goalClosedError;
  const writesDisabled = cannotSubmit || command.isUnconfirmed;
  const refreshed = command.unconfirmedAt !== null && view.dataUpdatedAt > command.unconfirmedAt;
  const retryConversation = refreshed && command.variables?.operation === 'goal.conversation.link';
  const intentConflictStatus: DraftConflictStatus | null =
    goal && intentBaseRevision !== null && intentBaseRevision !== goal.intentRevision
      ? 'ready'
      : intentConflict !== 'none'
        ? intentConflict
        : null;
  const settingsConflictStatus: DraftConflictStatus | null =
    goal &&
    settingsDirty &&
    settingsBaseRevision !== null &&
    settingsBaseRevision !== goal.changeRevision
      ? 'ready'
      : settingsConflict !== 'none'
        ? settingsConflict
        : null;
  const hasCardConflict = Object.entries(cardDrafts).some(([cardId, draft]) => {
    const liveCard = data.cards.find((entry) => entry.cardId === cardId);
    return (
      draft.conflict !== 'none' ||
      (liveCard !== undefined && draft.baseRevision !== liveCard.revision)
    );
  });
  const handledConflict =
    Boolean(permissionConflict) ||
    intentConflictStatus !== null ||
    settingsConflictStatus !== null ||
    hasCardConflict;
  const refreshError = view.isError ? (
    <InlineAlert
      message="Couldn't refresh this Goal. Your unsaved changes are still kept below."
      onRetry={disabled ? undefined : () => void view.refetch()}
    />
  ) : null;
  const error = command.isUnconfirmed ? (
    <InlineAlert
      message={
        refreshed
          ? 'Could not confirm whether this change was saved. This page shows the latest Goal state.'
          : formatGoalCommandError(command.error, false)
      }
      onRetry={refreshed && !cannotSubmit ? command.retry : undefined}
      action={
        <>
          {!refreshed && !disabled ? (
            <Button variant="secondary" size="sm" onPress={() => void view.refetch()}>
              Refresh to check
            </Button>
          ) : null}
          <Button
            variant="secondary"
            size="sm"
            isDisabled={command.isPending}
            onPress={command.leaveUnconfirmed}
          >
            Leave unconfirmed
          </Button>
        </>
      }
    />
  ) : command.error && !(handledConflict && isRevisionConflictError(command.error)) ? (
    <InlineAlert
      message={formatGoalCommandError(command.error, goalClosedError)}
      onRetry={
        isRevisionConflictError(command.error) || goalClosedError
          ? disabled
            ? undefined
            : () => void view.refetch()
          : writesDisabled
            ? undefined
            : command.retry
      }
    />
  ) : null;
  if (!goal) {
    const createClosed = isGoalClosedError(createGoal.error);
    const createOutcomeUnknown = Boolean(
      createGoal.error && !isConfirmedGoalCommandRefusal(createGoal.error)
    );
    const createLocked = disabled || createOutcomeUnknown || createGoal.isSuccess;
    const submitCreateGoal = (variables: Parameters<typeof createGoal.mutate>[0]) =>
      createGoal.mutate(variables, {
        onSuccess: (result) => {
          if (result.view.goal) {
            void navigate(threadPath(workspaceId, result.view.goal.threadId), {
              state: result.permissionGrantFailed
                ? { ...threadRouteState('goal'), permissionGrantFailed: true }
                : threadRouteState('goal'),
            });
          }
        },
      });
    const createError = createGoal.error ? (
      <InlineAlert
        message={
          createOutcomeUnknown
            ? 'Could not confirm whether this Goal was created. Try again to check or finish with the same request.'
            : formatGoalCommandError(createGoal.error, createClosed)
        }
        onRetry={
          isRevisionConflictError(createGoal.error) || createClosed
            ? disabled
              ? undefined
              : () => void view.refetch()
            : disabled || !createGoal.variables
              ? undefined
              : () => submitCreateGoal(createGoal.variables!)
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
          isDisabled={createLocked}
        />
        <GoalCreatePermissionPicker
          workspaceId={workspaceId}
          agents={workspaceAgents.agents}
          agentsLoading={workspaceAgents.isLoading}
          agentsError={workspaceAgents.isError}
          onRetryAgents={workspaceAgents.refetch}
          disabled={createLocked}
          onChange={handleCreatePermissionChange}
        />
        {createError}
        <Button
          isDisabled={createLocked || !intent.trim() || !createPermission.valid}
          onPress={() =>
            submitCreateGoal({
              intent,
              ...(createPermission.enabled && createPermission.delegation
                ? { delegation: createPermission.delegation }
                : {}),
            })
          }
        >
          Create Goal
        </Button>
      </main>
    );
  }

  const activeGoal = goal;
  const scope = { workspaceId, threadId: activeGoal.threadId, goalId: activeGoal.goalId };
  const draftSettings: GoalSettings = {
    maxConcurrentTasks: parseNullablePosInt(maxConcurrent),
    approvalPolicy: { boardChanges: boardChangesMode },
    maxReturnsBeforeStop: parseNullablePosInt(maxReturns),
    reviewCadenceSeconds: parseNullablePosInt(reviewCadence),
  };
  function refreshIntentConflict(expectedRevision: number) {
    setIntentBaseRevision((prev) => prev ?? expectedRevision);
    setIntentConflict('loading');
    void view.refetch().then((result) => {
      const hasNewer =
        result.isSuccess &&
        result.data?.goal !== null &&
        result.data?.goal !== undefined &&
        result.data.goal.intentRevision !== expectedRevision;
      setIntentConflict((prev) =>
        prev === 'loading' ? (hasNewer ? 'none' : 'refresh-failed') : prev
      );
    });
  }
  function refreshSettingsConflict(expectedRevision: number) {
    setSettingsDirty(true);
    setSettingsBaseRevision((prev) => prev ?? expectedRevision);
    setSettingsConflict('loading');
    void view.refetch().then((result) => {
      const hasNewer =
        result.isSuccess &&
        result.data?.goal !== null &&
        result.data?.goal !== undefined &&
        result.data.goal.changeRevision !== expectedRevision;
      setSettingsConflict((prev) =>
        prev === 'loading' ? (hasNewer ? 'none' : 'refresh-failed') : prev
      );
    });
  }
  function editSettingField<T>(setter: (value: T) => void, value: T) {
    if (!settingsDirty) {
      setSettingsBaseRevision(activeGoal.changeRevision);
      setSettingsDirty(true);
    }
    setter(value);
  }
  function resetSettingsDraft() {
    setSettingsDirty(false);
    setSettingsConflict('none');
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
  function explainBlock(cardId: string, reason: string): string {
    const separator = reason.indexOf(':');
    const kind = separator < 0 ? reason : reason.slice(0, separator);
    const value = separator < 0 ? '' : reason.slice(separator + 1);
    switch (kind) {
      case 'waiting_dependency': {
        const name = plainName(data.cards.find((card) => card.cardId === value)?.description);
        return name
          ? `Wait for the delivery from “${name}” to be accepted.`
          : 'The required card is unavailable. Check this card’s dependencies.';
      }
      case 'scheduled_start':
        return Number.isFinite(Date.parse(value))
          ? `Work can start from ${formatGoalTimestamp(value)}.`
          : 'The start time is unavailable. Check this card’s schedule.';
      case 'pending_question': {
        const question = attention.find(
          (row) =>
            row.kind === 'question' &&
            row.id === `question:${value}` &&
            row.workspaceId === workspaceId &&
            row.threadId &&
            cardByThread.get(row.threadId) === cardId
        );
        return question?.questionSummary?.text
          ? `Answer “${toNeedsYouRow(question, null).title}” in the linked Task.`
          : 'The question is unavailable here. Check the linked Task.';
      }
      case 'stagnation_limit': {
        const count = boardCardStates[cardId]!.returnCount;
        return `Returned ${count === 1 ? 'once' : `${count} times`}. ${isResponsible ? 'Review the feedback before continuing this card.' : 'The responsible person can continue this card.'}`;
      }
      case 'attachment_unavailable':
        return GOAL_ATTACHMENT_UNAVAILABLE_MESSAGE;
      case 'work_state_unknown':
        return 'State of the work not known';
      case 'goal_stopping':
        return 'Goal is stopping';
      case 'goal_closed':
        return 'Goal has ended';
      case 'goal_paused':
        return 'The Goal is paused.';
      case 'delivery_unreadable':
        return 'The delivery is unavailable.';
      case 'missing_dependency':
      case 'closed_dependency':
        return 'A required card is missing or closed. Check this card’s dependencies.';
      case 'dependency_cycle':
        return 'Cards depend on each other. Check this card’s dependencies.';
      case 'card_archived':
        return 'This card is archived.';
      case 'card_replaced':
        return 'This card was replaced.';
      case 'disposition':
        return 'This card is not selected for work.';
      default:
        return 'The reason is unavailable.';
    }
  }
  const hasAnyUnknownWorkState = Object.values(boardCardStates).some((state) =>
    state.blockedReasons.includes('work_state_unknown')
  );
  const cleanupSummary = goal.disposition?.kind === 'failed' ? data.cleanupSummary : undefined;
  const cleanupActorLabel = cleanupSummary
    ? formatCleanupActor(
        cleanupSummary.requestedByActorId,
        viewerUserId,
        goal.responsibleUserId,
        cleanupDashboard.data?.participants ?? []
      )
    : null;
  const cleanupWhen = cleanupSummary?.requestedAt
    ? ` on ${formatGoalTimestamp(cleanupSummary.requestedAt)}`
    : '';
  const cleanupHeadline = cleanupSummary
    ? cleanupSummary.requestedEnd === 'cancelled'
      ? cleanupActorLabel
        ? `Cancelled by ${cleanupActorLabel}${cleanupWhen}.`
        : `Cancelled${cleanupWhen}.`
      : cleanupSummary.requestedEnd === 'accepted'
        ? cleanupActorLabel
          ? `Completion accepted by ${cleanupActorLabel}${cleanupWhen}.`
          : `Completion accepted${cleanupWhen}.`
        : 'This Goal ended before running work could be confirmed as stopped.'
    : null;
  const cleanupWorkersLabel = cleanupSummary
    ? cleanupSummary.unconfirmedWorkerCount === 1
      ? '1 Worker'
      : `${cleanupSummary.unconfirmedWorkerCount} Workers`
    : null;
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
          <StatusLight
            tone={
              goal.paused
                ? 'negative'
                : stopping || cleanupSummary?.cleanupStillHeld
                  ? 'notice'
                  : 'neutral'
            }
          >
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
        {cleanupSummary && cleanupHeadline && cleanupWorkersLabel ? (
          <section
            role="status"
            aria-label="Goal ended with unconfirmed Worker stop"
            className="space-y-1.5 rounded-ok border border-notice-fg/40 bg-sunken/40 p-3 text-sm"
          >
            <p className="font-medium text-fg-strong">{cleanupHeadline}</p>
            <p className="text-fg">
              {cleanupSummary.cleanupStillHeld
                ? `${cleanupWorkersLabel} could not be confirmed as stopped before this Goal ended.`
                : `${cleanupWorkersLabel} could not be confirmed as stopped when this Goal ended. Stopping has since been confirmed.`}
            </p>
            {cleanupSummary.cleanupStillHeld ? (
              isAdministrator ? (
                <p className="text-fg">
                  Check{' '}
                  <Link className="underline text-accent-fg" to="/settings/server-operations">
                    Cleanup in Server operations
                  </Link>{' '}
                  to finish clearing remaining Worker resources.
                </p>
              ) : (
                <p className="text-fg">Ask a deployment administrator to check Cleanup.</p>
              )
            ) : null}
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
              isDisabled={retryConversation ? cannotSubmit : writesDisabled}
              onPress={
                retryConversation
                  ? command.retry
                  : () =>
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

      {refreshError}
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
              {intentConflictStatus ? (
                <DraftConflictNotice
                  label="Goal intent conflict"
                  status={intentConflictStatus}
                  currentText={goal.intent}
                  draftText={intent}
                  onUseNewer={() => {
                    setIntent(goal.intent);
                    setIntentBaseRevision(goal.intentRevision);
                    setIntentConflict('none');
                  }}
                  onKeepDraft={() => {
                    setIntentBaseRevision(goal.intentRevision);
                    setIntentConflict('none');
                  }}
                  onRefresh={() => refreshIntentConflict(intentBaseRevision ?? goal.intentRevision)}
                  onCancel={() => {
                    setIntent('');
                    setIntentBaseRevision(null);
                    setIntentConflict('none');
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
                    setIntentConflict('none');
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
                  isDisabled={writesDisabled || !intent.trim() || intentConflictStatus !== null}
                  onPress={() => {
                    const expectedRevision = intentBaseRevision ?? goal.intentRevision;
                    command.mutate(
                      {
                        operation: 'goal.intent.revise',
                        input: {
                          ...scope,
                          expectedRevision,
                          intent,
                        },
                      },
                      {
                        onSuccess: () => {
                          setIntent('');
                          setIntentBaseRevision(null);
                          setIntentConflict('none');
                        },
                        onError: (err) => {
                          if (isRevisionConflictError(err)) {
                            refreshIntentConflict(expectedRevision);
                          }
                        },
                      }
                    );
                  }}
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
            {settingsConflictStatus ? (
              <DraftConflictNotice
                label="Goal settings conflict"
                status={settingsConflictStatus}
                currentText={formatSettingsSummary(goal.settings)}
                draftText={formatSettingsSummary(draftSettings)}
                onUseNewer={resetSettingsDraft}
                onKeepDraft={() => {
                  setSettingsBaseRevision(goal.changeRevision);
                  setSettingsConflict('none');
                }}
                onRefresh={() =>
                  refreshSettingsConflict(settingsBaseRevision ?? goal.changeRevision)
                }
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
              isDisabled={writesDisabled || settingsConflictStatus !== null}
              onPress={() => {
                const expectedRevision = settingsBaseRevision ?? goal.changeRevision;
                command.mutate(
                  {
                    operation: 'goal.settings.update',
                    input: {
                      ...scope,
                      expectedRevision,
                      settings: draftSettings,
                    },
                  },
                  {
                    onSuccess: () => {
                      setSettingsDirty(false);
                      setSettingsBaseRevision(null);
                      setSettingsConflict('none');
                    },
                    onError: (err) => {
                      if (isRevisionConflictError(err)) {
                        refreshSettingsConflict(expectedRevision);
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
          canManage={isResponsible && !closed && !stopping && !goalClosedError}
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
                          draft={cardDrafts[card.cardId]}
                          expanded={expandedCardIds.has(card.cardId)}
                          boardStatus={boardCardStates[card.cardId]}
                          blockedText={
                            boardCardStates[card.cardId]?.blockedReasons
                              .map((reason) => explainBlock(card.cardId, reason))
                              .join(' ') ?? ''
                          }
                          childProgress={childProgress}
                          goal={goal}
                          command={command}
                          disabled={writesDisabled}
                          isResponsible={isResponsible}
                          tasks={data.tasks}
                          workspaceId={workspaceId}
                          onToggleExpanded={() => toggleCardExpanded(card.cardId)}
                          onUpdateDraft={(updater) => updateCardDraft(card, updater)}
                          onClearDraft={() => clearCardDraft(card.cardId)}
                          onConflictRefresh={(_cardId, expectedRevision) =>
                            refreshCardConflict(card, expectedRevision)
                          }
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
            <h2 ref={acceptedHeading} tabIndex={-1}>
              Accepted completion
            </h2>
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
            const blocksOnUnknownWork = isBoardChange
              ? Array.isArray(request.exactIntent.operations) &&
                request.exactIntent.operations.some(
                  (op) =>
                    typeof op === 'object' &&
                    op !== null &&
                    (op as { op?: unknown }).op === 'card.archive' &&
                    typeof (op as { cardId?: unknown }).cardId === 'string' &&
                    (boardCardStates[(op as { cardId: string }).cardId]?.blockedReasons.includes(
                      'work_state_unknown'
                    ) ??
                      false)
                )
              : hasAnyUnknownWorkState;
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
                    {blocksOnUnknownWork ? (
                      <p className="text-sm text-fg-muted">
                        {isBoardChange
                          ? 'This board change cannot be approved while the state of linked work is not known.'
                          : 'Completion cannot be accepted while the state of linked work is not known.'}
                      </p>
                    ) : null}
                    <div className="flex flex-wrap gap-2">
                      <Button
                        aria-describedby={isBoardChange ? APPROVE_CONSEQUENCE : ACCEPT_CONSEQUENCE}
                        isDisabled={writesDisabled || !canApprove || blocksOnUnknownWork}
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
        attention={attention}
        threadIds={[goal.threadId, ...data.tasks.map((task) => task.threadId)]}
        taskLabels={taskLabels}
        cardByThread={cardByThread}
        onFocusCard={rememberCard}
      />

      <ThreadStream
        workspaceId={workspaceId}
        threadId={goal.threadId}
        narrativeOnly
        restoreScroll={!acceptedHere}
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
