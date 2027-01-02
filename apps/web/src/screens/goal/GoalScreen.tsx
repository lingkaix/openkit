import { GOAL_ATTACHMENT_UNAVAILABLE_MESSAGE } from '@openkit/protocol/retained';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { ChangeStatus, DialogHolds, EarlierChanges } from '../../app/ChangeStatus';
import { useConnection, useOptionalCoreClient } from '../../app/core-client';
import { BlockedBy, DraftConflictNotice } from '../../app/DraftConflictNotice';
import { useSurfaceParams } from '../../app/route-params';
import { type ChangeSnapshot, held, threadHome } from '../../app/sent-change';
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
  settingsValues,
  useBoardForms,
  useCreateGoal,
  useCurrentWorkspaceId,
  useGoalChanges,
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
type GoalCommand = ReturnType<typeof useBoardForms>;

function goalStatus(goal: GoalRecord): string {
  if (goal.disposition?.kind === 'accepted') return 'Accepted';
  if (goal.disposition?.kind === 'cancelled') return 'Cancelled';
  if (goal.disposition?.kind === 'failed') return 'Ended';
  if (goal.stopping) return 'Stopping';
  if (goal.paused !== null) return 'Paused';
  return 'Active';
}

function currentGoalLine(goal: GoalRecord, change: ChangeSnapshot) {
  const status = goalStatus(goal);
  const matches =
    (change.operation === 'goal.cancel' && status === 'Cancelled') ||
    (change.operation === 'goal.pause' && status === 'Paused') ||
    (change.operation === 'goal.resume' && status === 'Active') ||
    (change.operation === 'goal.completion.accept' && change.reference && status === 'Accepted');
  return 'The Goal is ' + status.toLowerCase() + ' now.' + (matches ? ' You can leave it.' : '');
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

function isRevisionConflictError(error?: ChangeSnapshot): boolean {
  return error?.phase === 'refused' && error.code === 'revision_conflict';
}

function isGoalClosedError(error?: ChangeSnapshot): boolean {
  return error?.phase === 'refused' && error.code === 'goal_closed';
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
  expanded,
  boardStatus,
  blockedText,
  childProgress,
  goal,
  command,
  notices,
  disabled: pageDisabled,
  isResponsible,
  tasks,
  workspaceId,
  onToggleExpanded,
}: {
  card: GoalCard;
  expanded: boolean;
  boardStatus: GoalBoardCardStatus | undefined;
  blockedText: string;
  childProgress: string | null;
  goal: GoalRecord;
  command: GoalCommand;
  notices: ReadonlyMap<string, React.ReactNode>;
  disabled: boolean;
  isResponsible: boolean;
  tasks: readonly GoalTask[];
  workspaceId: string;
  onToggleExpanded: () => void;
}) {
  const [cancelOpen, setCancelOpen] = useState(false);
  const [entryError, setEntryError] = useState<string | null>(null);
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
  const {
    edit: form,
    cancel: cancellation,
    note,
    resume: continuation,
    archive: archiveForm,
  } = command.card(
    card,
    cardPreview.data?.confirmationRequired ? cardPreview.data.confirmationDigest : undefined
  );
  const reason = cancellation.values.reason;
  const sentReason =
    cancellation.by?.operation === 'goal.card.cancel' ? cancellation.by.verb : undefined;
  const { kind: entryKind, body: entryBody, target: reviewTarget } = note.values;
  type EntryKind = typeof entryKind;
  const disabled = pageDisabled || form.locked;
  const sendingEntry = note.locked;
  const { description, boardOrder, line, labelsText, disposition, dispositionReason } = form.values;
  const editCardField = <K extends keyof typeof form.values>(
    field: K,
    value: (typeof form.values)[K]
  ) => form.edit({ [field]: value } as Partial<typeof form.values>);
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
      {(isResponsible && atReturnLimit) || continuation.phase === 'sent' ? (
        <div className="space-y-2">
          <p>
            Continuing resets the formal return count for this card only. Editing the card does not
            reset it.
          </p>
          <Button
            variant="secondary"
            isDisabled={pageDisabled || !isResponsible || !atReturnLimit || !continuation.send}
            onPress={() => void continuation.send?.()}
          >
            Continue this card
          </Button>
          {notices.get(continuation.key)}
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
          {(isResponsible && !closed && !archived) || form.locked ? (
            <div className="space-y-3" data-held={form.locked}>
              <BlockedBy change={form.by} />
              <DraftConflictNotice
                form={form}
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
                afterCancel={onToggleExpanded}
              />
              <TextAreaField
                label="Card description"
                value={description}
                onChange={(value) => editCardField('description', value)}
                isReadOnly={form.phase === 'sent'}
                isDisabled={disabled && form.phase !== 'sent'}
              />
              <TextField
                label="Board order"
                value={boardOrder}
                onChange={(value) => editCardField('boardOrder', value)}
                isReadOnly={form.phase === 'sent'}
                isDisabled={disabled && form.phase !== 'sent'}
              />
              <TextField
                label="Line"
                value={line}
                onChange={(value) => editCardField('line', value)}
                isReadOnly={form.phase === 'sent'}
                isDisabled={disabled && form.phase !== 'sent'}
              />
              <TextField
                label="Labels (comma-separated)"
                value={labelsText}
                onChange={(value) => editCardField('labelsText', value)}
                isReadOnly={form.phase === 'sent'}
                isDisabled={disabled && form.phase !== 'sent'}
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
                  isReadOnly={form.phase === 'sent'}
                  isDisabled={disabled && form.phase !== 'sent'}
                />
              ) : null}
              <Button
                aria-describedby={EDIT_CONSEQUENCE}
                isDisabled={
                  disabled ||
                  !form.send ||
                  !description.trim() ||
                  !Number.isSafeInteger(Number(boardOrder)) ||
                  (disposition === 'parked' && !dispositionReason.trim())
                }
                onPress={() => void form.send?.()}
              >
                Save card
              </Button>
              {notices.get(form.key)}
            </div>
          ) : null}

          <div data-held={note.locked} className="space-y-2 border-t border-separator pt-3">
            <label className="block space-y-1 text-sm">
              <span>Entry kind</span>
              <select
                className="block w-full rounded-ok border border-border bg-field px-2 py-1"
                value={isResponsible || sendingEntry ? entryKind : 'note'}
                disabled={disabled || sendingEntry}
                onChange={(event) => {
                  setEntryError(null);
                  note.edit({
                    kind: event.target.value as EntryKind,
                    target: event.target.value === 'request-changes' ? delivery : undefined,
                  });
                }}
              >
                <option value="note">Note</option>
                {isResponsible || sendingEntry ? <option value="decision">Decision</option> : null}
                {isResponsible || sendingEntry ? <option value="summary">Summary</option> : null}
                {(isResponsible || sendingEntry) &&
                (delivery || entryKind === 'request-changes') ? (
                  <option value="request-changes">Send back (request changes)</option>
                ) : null}
              </select>
            </label>
            <TextAreaField
              label="Card entry"
              value={entryBody}
              onChange={(value) => {
                setEntryError(null);
                note.edit({ body: value });
              }}
              isReadOnly={note.phase === 'sent'}
              isDisabled={(pageDisabled || sendingEntry) && note.phase !== 'sent'}
            />
            {entryError ? <InlineAlert message={entryError} /> : null}
            <Button
              variant="secondary"
              isDisabled={
                pageDisabled ||
                !note.send ||
                !entryBody.trim() ||
                (!isResponsible && entryKind !== 'note')
              }
              onPress={() => {
                const selectedKind = entryKind;
                if (selectedKind === 'request-changes') {
                  if (
                    !delivery ||
                    delivery.itemId !== reviewTarget?.itemId ||
                    delivery.digest !== reviewTarget.digest
                  ) {
                    setEntryError(
                      'The delivery changed. Review the new result and select Send back again.'
                    );
                    note.edit({ kind: 'note', target: undefined });
                    return;
                  }
                }
                setEntryError(null);
                void note.send?.();
              }}
            >
              Post entry
            </Button>
            {notices.get(note.key)}
          </div>

          {isResponsible ? (
            <div className="flex flex-wrap gap-2 border-t border-separator pt-3">
              {archived ? (
                <Button
                  variant="secondary"
                  isDisabled={pageDisabled || !archiveForm.send}
                  onPress={() => void archiveForm.send?.()}
                >
                  Restore card
                </Button>
              ) : (
                <Button
                  variant="secondary"
                  isDisabled={
                    pageDisabled ||
                    !archiveForm.send ||
                    boardStatus?.status === 'running' ||
                    hasUnknownWorkState
                  }
                  onPress={() => void archiveForm.send?.()}
                >
                  Archive card
                </Button>
              )}
            </div>
          ) : null}

          {(isResponsible && !closed) ||
          cancellation.phase === 'sent' ||
          sentReason !== undefined ? (
            <div
              data-held={cancellation.locked}
              className="space-y-2 border-t border-separator pt-3"
            >
              {sentReason ? <p>{sentReason}</p> : null}
              <TextField
                label="Card cancellation reason"
                value={reason}
                onChange={(value) => {
                  if (value) cancellation.edit({ reason: value });
                  else cancellation.discard();
                }}
                isReadOnly={cancellation.phase === 'sent'}
                isDisabled={(pageDisabled || cancellation.locked) && cancellation.phase !== 'sent'}
              />
              {supportsPreview ? (
                <Modal
                  isOpen={cancelOpen}
                  onOpenChange={(open) => {
                    setCancelOpen(open);
                  }}
                  trigger={
                    <Button
                      variant="negative"
                      fillStyle="outline"
                      aria-describedby={CANCEL_CARD_CONSEQUENCE}
                      isDisabled={pageDisabled || !cancellation.send || !reason.trim()}
                    >
                      Cancel card
                    </Button>
                  }
                >
                  <Dialog title="Cancel card">
                    <DialogHolds changes={command.changes} form={cancellation} />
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
                        isDisabled={pageDisabled || !cancellation.send || !reason.trim()}
                        onPress={() => {
                          void cancellation.send?.().then((result) => {
                            if (isCascadeConfirmationError(result)) void cardPreview.refetch();
                            else setCancelOpen(false);
                          });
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
                  isDisabled={pageDisabled || !cancellation.send || !reason.trim()}
                  onPress={() => void cancellation.send?.()}
                >
                  Cancel card
                </Button>
              )}
              {notices.get(
                cancellation.by?.operation === 'goal.card.cancel'
                  ? cancellation.by.key
                  : cancellation.key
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

function formatGoalCommandError(error: ChangeSnapshot | undefined, isClosed: boolean): string {
  if (isRevisionConflictError(error)) {
    return 'This Goal changed meanwhile. Refresh and review the current state before trying again.';
  }
  if (error?.reason) return error.reason;
  if (isClosed) {
    return 'This Goal is stopping or has ended, so nothing was changed. Refresh to see where it stands.';
  }
  if (error) {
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
  return 'The change was not saved.';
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
  const createGoal = useCreateGoal(workspaceId ?? '', { originThreadId: threadId });
  const connection = useConnection();
  const {
    draft: { intent: initialIntent },
    setIntent: setInitialIntent,
  } = createGoal;
  const [cancelGoalOpen, setCancelGoalOpen] = useState(false);
  const [inspect, setInspect] = useState(false);
  const [showArchived, setShowArchived] = useState(false);
  const [boardQuery, setBoardQuery] = useState('');
  const [selectedLabel, setSelectedLabel] = useState<string | null>(null);
  const [permissionFeedback, setPermissionFeedback] = useState<string | null>(null);
  const [permissionConflict, setPermissionConflict] = useState<string | null>(null);
  const [expandedCardIds, setExpandedCardIds] = useState<ReadonlySet<string>>(() => new Set());
  const [settingsOpen, setSettingsOpen] = useState(false);
  const sheets = useTimelineSheets();
  const matchedData =
    view.data &&
    (!view.data.goal ||
      (view.data.goal.workspaceId === workspaceId && view.data.goal.threadId === threadId))
      ? view.data
      : undefined;
  const currentGoal = matchedData?.goal ?? null;
  const revision = useGoalChanges(workspaceId ?? '', threadId, currentGoal);
  const attention = useTimelineAttention(currentGoal ? workspaceId : null).data ?? [];
  const acceptedHeading = useRef<HTMLHeadingElement>(null);
  const disposition = currentGoal?.disposition;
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
  const command = useBoardForms(workspaceId ?? '', threadId, currentGoal, !isResponsible);
  const acceptedHere =
    disposition?.kind === 'accepted' &&
    command.states.some(
      (s) =>
        s.operation === 'goal.completion.accept' &&
        s.phase === 'confirmed' &&
        s.reference === disposition.pendingRequestId
    );

  const workspaceAgents = useGoalWorkspaceAgents(
    workspaceId,
    Boolean(workspaceId) && (currentGoal === null || isResponsible)
  );
  const toggleCardExpanded = useCallback((cardId: string) => {
    setExpandedCardIds((prev) => {
      const next = new Set(prev);
      if (next.has(cardId)) next.delete(cardId);
      else next.add(cardId);
      return next;
    });
  }, []);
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

  const disabled = connection.checking || connection.failed || createGoal.isPending;
  const { settings, pause, resume, create: newCard, intent: intentForm } = command;
  useEffect(() => {
    if (settings.locked && settings.dirty) setSettingsOpen(true);
  }, [settings.locked, settings.dirty]);
  if (!workspaceId || (!matchedData && (view.isLoading || !view.isError)))
    return (
      <div aria-busy="true">
        <Skeleton lines={5} />
      </div>
    );
  if (view.isError && !matchedData)
    return (
      <InlineAlert
        message="Couldn't load this Goal."
        onRetry={() => void view.refetch({ cancelRefetch: false })}
      />
    );
  const data = matchedData!;
  const goal = data.goal;
  const intent = goal ? intentForm.values.intent : initialIntent;
  const pauseReason = pause.values.reason;
  const cancel = command.cancel(
    goalCancelPreview.data?.confirmationRequired
      ? goalCancelPreview.data.confirmationDigest
      : undefined
  );
  const sentReason = cancel.by?.operation === 'goal.cancel' ? cancel.by.reference : undefined;
  const reason = cancel.values.reason;
  const { maxConcurrent, boardChangesMode, maxReturns, reviewCadence } = settings.values;
  const newCardState = newCard.state;
  const cardAction = held(newCardState)
    ? newCardState?.reference
    : isResponsible
      ? 'Add card'
      : 'Propose card';
  const closed = Boolean(goal?.disposition);
  const stopping = Boolean(goal?.stopping);
  const revisionClosed =
    revision.state?.phase === 'refused' && revision.state.code === 'goal_closed';
  const goalClosedError = revisionClosed || command.states.some(isGoalClosedError);
  const cannotSubmit = disabled || closed || stopping || goalClosedError;

  const { description, line: newLine, labels: newLabels } = newCard.values;
  const newCardBlocked = cannotSubmit || !newCard.send;
  const settingsBlocked = cannotSubmit || settings.locked;
  const cancelBlocked = cannotSubmit || cancel.locked;
  const pauseBlocked = !isResponsible || cannotSubmit || pause.locked;
  const reviseBlocked = !isResponsible || cannotSubmit || held(revision.state) || intentForm.locked;
  const hasCardConflict = data.cards.some((card) => command.card(card).edit.phase === 'check');

  const handledConflict =
    Boolean(permissionConflict) ||
    intentForm.phase === 'check' ||
    settings.phase === 'check' ||
    hasCardConflict;
  const refreshError = view.isError ? (
    <InlineAlert
      message="Couldn't refresh this Goal. Your unsaved changes are still kept below."
      onRetry={disabled ? undefined : () => void view.refetch({ cancelRefetch: false })}
    />
  ) : null;
  const renderNotice = (state: ChangeSnapshot) => {
    if (handledConflict && isRevisionConflictError(state)) return null;
    return (
      <ChangeStatus
        key={state.id}
        changes={command.changes}
        state={state}
        allowRepeat={
          !disabled &&
          !view.isError &&
          (isResponsible ||
            state.operation === 'goal.card.create' ||
            state.operation === 'goal.conversation.link')
        }
        current={state.looked && goal && !view.isError && <p>{currentGoalLine(goal, state)}</p>}
        refused={
          <InlineAlert
            message={formatGoalCommandError(state, goalClosedError)}
            onRetry={
              disabled
                ? undefined
                : isRevisionConflictError(state) || goalClosedError
                  ? () => void view.refetch({ cancelRefetch: false })
                  : cannotSubmit || !goal
                    ? undefined
                    : state.operation === 'goal.conversation.link'
                      ? startConversation
                      : state.operation === 'goal.card.create' &&
                          !newCardBlocked &&
                          description.trim()
                        ? addCard
                        : undefined
            }
          />
        }
      />
    );
  };
  if (!goal) {
    const createLocked = disabled || createGoal.state?.phase === 'confirmed';
    const createError = <ChangeStatus changes={createGoal.changes} state={createGoal.state} />;
    return (
      <main data-held={held(createGoal.state)} className="mx-auto max-w-3xl space-y-4 px-6 py-8">
        <h1>Create Goal</h1>
        <TextAreaField
          label="Goal intent"
          value={intent}
          onChange={setInitialIntent}
          isReadOnly={held(createGoal.state)}
          isDisabled={createLocked && !held(createGoal.state)}
        />
        <GoalCreatePermissionPicker
          value={createGoal.draft.permission}
          agents={workspaceAgents.agents}
          agentsLoading={workspaceAgents.isLoading}
          agentsError={workspaceAgents.isError}
          onRetryAgents={workspaceAgents.refetch}
          disabled={createLocked}
          onChange={createGoal.setPermission}
        />
        {createError}
        <Button isDisabled={createLocked || !createGoal.canCreate} onPress={createGoal.mutate}>
          Create Goal
        </Button>
      </main>
    );
  }

  function startConversation() {
    void command.link.send?.();
  }
  function addCard() {
    void newCard.send?.();
  }
  const draftSettings = settingsValues(settings.values);
  function editSettingField<K extends keyof typeof settings.values>(
    key: K,
    value: (typeof settings.values)[K]
  ) {
    settings.edit({ [key]: value } as Partial<typeof settings.values>);
  }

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
  // Filtered and collapsed cards still need a place to leave their unanswered changes.
  const notices = new Map<string, React.ReactNode>();
  const pageNotices: React.ReactNode[] = [];
  for (const state of command.states) {
    const cardForm =
      state.operation === 'goal.card.edit' ||
      state.operation === 'goal.entry.add' ||
      state.operation === 'goal.card.cancel';
    const inline = cardForm
      ? state.reference &&
        expandedCardIds.has(state.reference) &&
        filteredCards.some((card) => card.cardId === state.reference)
      : state.operation === 'goal.card.create' ||
        state.operation === 'goal.settings.update' ||
        state.operation === 'goal.cancel' ||
        state.operation === 'goal.pause' ||
        state.operation === 'goal.resume';
    if (state.operation === 'goal.intent.revise' && held(state))
      notices.set(state.key, renderNotice(state));
    else if (state.operation === 'goal.settings.update' && state.reference && held(state)) {
      if (filteredCards.some((c) => c.cardId === state.reference))
        notices.set(state.key, renderNotice(state));
      else pageNotices.push(renderNotice(state));
    } else if (inline && held(state)) notices.set(state.key, renderNotice(state));
    else pageNotices.push(renderNotice(state));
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
      <EarlierChanges changes={command.changes} home={command.home} />
      <EarlierChanges changes={revision.changes} home={threadHome(workspaceId, threadId)} />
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
          {isResponsible && !settings.locked ? (
            <ActionButton isQuiet onPress={() => setSettingsOpen((open) => !open)}>
              {settingsOpen ? 'Hide settings' : 'Goal settings'}
            </ActionButton>
          ) : null}
          {!closed ? (
            <ActionButton
              isQuiet
              isDisabled={cannotSubmit || !command.link.send}
              onPress={startConversation}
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
      {pageNotices}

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
        <section
          data-held={intentForm.locked || pause.locked}
          aria-label="Current intent"
          className="space-y-3"
        >
          <h2>Current intent</h2>
          <p>{goal.intent}</p>
          <ChangeStatus
            changes={revision.changes}
            state={revision.state}
            refused={
              revisionClosed ? (
                <InlineAlert
                  message={formatGoalCommandError(undefined, true)}
                  onRetry={() => void view.refetch({ cancelRefetch: false })}
                />
              ) : undefined
            }
            current={<p>Current intent: {goal.intent}</p>}
          />

          {isResponsible || intentForm.locked || pause.locked ? (
            <>
              <p id={EDIT_CONSEQUENCE}>{timelineCopy.goalEditConsequence}</p>
              <DraftConflictNotice
                form={intentForm}
                label="Goal intent conflict"
                currentText={goal.intent}
                draftText={intent}
                onUseNewer={() => intentForm.takeCurrent({ intent: goal.intent })}
              />
              <TextAreaField
                onChange={(intent) => intentForm.edit({ intent })}
                label="Revised intent"
                value={intent}
                isReadOnly={intentForm.phase === 'sent'}
                isDisabled={reviseBlocked && intentForm.phase !== 'sent'}
              />
              <div className="flex flex-wrap gap-2">
                <Button
                  aria-describedby={EDIT_CONSEQUENCE}
                  isDisabled={reviseBlocked || !intent.trim() || !intentForm.send}
                  onPress={() => void intentForm.send?.()}
                >
                  Save intent
                </Button>
                {(
                  held(resume.state) || held(pause.state)
                    ? (held(resume.state) ? resume.state : pause.state)?.operation === 'goal.resume'
                    : !closed && !stopping && goal.paused !== null
                ) ? (
                  <Button
                    variant="secondary"
                    isDisabled={pauseBlocked || !resume.send}
                    onPress={() => void resume.send?.()}
                  >
                    Resume Goal
                  </Button>
                ) : null}
              </div>
              {(
                held(resume.state) || held(pause.state)
                  ? (held(resume.state) ? resume.state : pause.state)?.operation === 'goal.pause'
                  : !closed && !stopping && goal.paused === null
              ) ? (
                <div className="flex flex-wrap items-end gap-2">
                  <TextField
                    label="Pause reason"
                    value={pauseReason}
                    onChange={(value) => {
                      if (value) pause.edit({ reason: value });
                      else pause.discard();
                    }}
                    isReadOnly={pause.phase === 'sent'}
                    isDisabled={pauseBlocked && pause.phase !== 'sent'}
                  />
                  <Button
                    variant="secondary"
                    isDisabled={pauseBlocked || !pause.send || !pauseReason.trim()}
                    onPress={() => void pause.send?.()}
                  >
                    Pause Goal
                  </Button>
                </div>
              ) : null}
              {notices.get(intentForm.key)}
              {notices.get(pause.key)}
              {notices.get(resume.key)}
            </>
          ) : null}
        </section>

        {(isResponsible && settingsOpen) || settings.locked ? (
          <section
            data-held={settings.locked}
            aria-label="Goal settings"
            className="space-y-3 rounded-ok border border-border p-4"
          >
            <h2>Goal settings</h2>
            <BlockedBy change={settings.by} />
            <DraftConflictNotice
              form={settings}
              label="Goal settings conflict"
              currentText={formatSettingsSummary(goal.settings)}
              draftText={formatSettingsSummary(draftSettings)}
              afterCancel={() => setSettingsOpen(false)}
            />
            <TextField
              label="Max concurrent Tasks (blank for unlimited)"
              value={maxConcurrent}
              onChange={(value) => editSettingField('maxConcurrent', value)}
              isDisabled={settingsBlocked && settings.phase !== 'sent'}
              isReadOnly={settings.phase === 'sent'}
            />
            <label className="block space-y-1 text-sm">
              <span>Board change approval policy</span>
              <select
                className="block w-full rounded-ok border border-border bg-field px-2 py-1"
                value={boardChangesMode}
                disabled={settingsBlocked}
                onChange={(event) =>
                  editSettingField(
                    'boardChangesMode',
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
              onChange={(value) => editSettingField('maxReturns', value)}
              isDisabled={settingsBlocked && settings.phase !== 'sent'}
              isReadOnly={settings.phase === 'sent'}
            />
            <TextField
              label="Review cadence in seconds (blank for off)"
              value={reviewCadence}
              onChange={(value) => editSettingField('reviewCadence', value)}
              isDisabled={settingsBlocked && settings.phase !== 'sent'}
              isReadOnly={settings.phase === 'sent'}
            />
            <Button
              isDisabled={settingsBlocked || !settings.send}
              onPress={() => void settings.send?.()}
            >
              Save settings
            </Button>
            {notices.get(settings.key)}
          </section>
        ) : null}

        {revision.editor && (
          <GoalPermissionSection
            form={revision.editor}
            goal={goal}
            cards={data.cards}
            agents={workspaceAgents.agents}
            agentsLoading={workspaceAgents.isLoading}
            agentsError={workspaceAgents.isError}
            onRetryAgents={workspaceAgents.refetch}
            canManage={isResponsible && !closed && !stopping && !goalClosedError}
            disabled={reviseBlocked}
            feedback={permissionFeedback}
            initialNotice={
              revision.creationPermissionRefused &&
              !activeCoordinatorPermission(goal) &&
              !permissionFeedback
                ? GOAL_CREATED_WITHOUT_PERMISSION_NOTICE
                : null
            }
            conflictNotice={permissionConflict}
            onClearFeedback={() => {
              setPermissionFeedback(null);
              setPermissionConflict(null);
            }}
            onRefresh={() => {
              setPermissionConflict(null);
              void view.refetch({ cancelRefetch: false });
            }}
            onSubmitDelegation={(mode) => {
              setPermissionFeedback(null);
              setPermissionConflict(null);
              revision.revise(
                mode,
                () => {
                  setPermissionFeedback(
                    mode === 'withdraw'
                      ? 'Coordinator permission taken back. No new Worker runs can start under it.'
                      : mode === 'grant'
                        ? 'Coordinator permission granted.'
                        : 'Coordinator permission updated.'
                  );
                },
                () => {
                  setPermissionConflict(
                    'This Goal changed meanwhile. The page was refreshed — review the current state before trying again.'
                  );
                  void view.refetch({ cancelRefetch: false });
                }
              );
            }}
          />
        )}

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
                          notices={notices}
                          disabled={cannotSubmit}
                          isResponsible={isResponsible}
                          tasks={data.tasks}
                          workspaceId={workspaceId}
                          onToggleExpanded={() => toggleCardExpanded(card.cardId)}
                        />
                      );
                    })}
                  </ul>
                </div>
              );
            })
          )}
          {data.tasks.length === 0 ? <p>No Tasks yet.</p> : null}
          <div data-held={newCard.locked} className="space-y-2 rounded-ok border border-border p-4">
            <h3>{cardAction}</h3>
            <TextAreaField
              label="New card description"
              value={description}
              onChange={(description) => newCard.edit({ description })}
              isDisabled={newCardBlocked && newCard.phase !== 'sent'}
              isReadOnly={newCard.phase === 'sent'}
            />
            <TextField
              label="Line (optional)"
              value={newLine}
              onChange={(line) => newCard.edit({ line })}
              isDisabled={newCardBlocked && newCard.phase !== 'sent'}
              isReadOnly={newCard.phase === 'sent'}
            />
            <TextField
              label="Labels (optional, comma-separated)"
              value={newLabels}
              onChange={(labels) => newCard.edit({ labels })}
              isDisabled={newCardBlocked && newCard.phase !== 'sent'}
              isReadOnly={newCard.phase === 'sent'}
            />
            <Button
              aria-describedby={isResponsible ? EDIT_CONSEQUENCE : undefined}
              isDisabled={newCardBlocked || !description.trim()}
              onPress={addCard}
            >
              {cardAction}
            </Button>
            {notices.get(newCard.key)}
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
            const board = revision.approval(request.requestId, request.turnId);
            function decide(decision: 'granted' | 'denied') {
              if (isBoardChange) board.decide(decision);
              else void command.complete(request.requestId, decision).send?.();
            }
            return (
              <article
                key={request.requestId}
                className="space-y-2 rounded-ok border border-border p-4"
              >
                <h3>{isBoardChange ? 'Board change proposal' : 'Completion acceptance'}</h3>
                {isBoardChange ? (
                  <ChangeStatus
                    changes={revision.changes}
                    state={isBoardChange ? board.state : undefined}
                    allowRepeat={
                      isResponsible &&
                      request.state === 'pending' &&
                      !cannotSubmit &&
                      canApprove &&
                      !blocksOnUnknownWork
                    }
                  />
                ) : null}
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
                        isDisabled={
                          cannotSubmit ||
                          (isBoardChange
                            ? held(board.state)
                            : !command.complete(request.requestId, 'granted').send) ||
                          !canApprove ||
                          blocksOnUnknownWork
                        }
                        onPress={() => decide('granted')}
                      >
                        {isBoardChange ? 'Approve' : 'Accept completion'}
                      </Button>
                      <Button
                        variant="secondary"
                        aria-describedby={DENY_CONSEQUENCE}
                        isDisabled={
                          cannotSubmit ||
                          (isBoardChange
                            ? held(board.state)
                            : !command.complete(request.requestId, 'granted').send)
                        }
                        onPress={() => decide('denied')}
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

        {((isResponsible && !closed && !stopping) ||
          cancel.phase === 'sent' ||
          sentReason !== undefined) && (
          <section data-held={cancel.locked} className="space-y-3">
            <h2>Cancel Goal</h2>
            {sentReason ? <p>{sentReason}</p> : null}
            <p id={CANCEL_CONSEQUENCE}>{timelineCopy.cancelGoalConsequence}</p>
            <TextField
              label="Goal cancellation reason"
              value={reason}
              onChange={(value) => {
                if (value) cancel.edit({ reason: value });
                else cancel.discard();
              }}
              isReadOnly={cancel.phase === 'sent'}
              isDisabled={cancelBlocked && cancel.phase !== 'sent'}
            />
            <Modal
              isOpen={cancelGoalOpen}
              onOpenChange={(open) => {
                setCancelGoalOpen(open);
              }}
              trigger={
                <Button
                  variant="negative"
                  fillStyle="outline"
                  aria-describedby={CANCEL_CONSEQUENCE}
                  isDisabled={cancelBlocked || !cancel.send || !reason.trim()}
                >
                  Cancel Goal
                </Button>
              }
            >
              <Dialog title="Cancel Goal">
                <DialogHolds changes={command.changes} form={cancel} />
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
                    isDisabled={cancelBlocked || !cancel.send || !reason.trim()}
                    onPress={() => {
                      void cancel.send?.().then((result) => {
                        if (isCascadeConfirmationError(result)) void goalCancelPreview.refetch();
                        else setCancelGoalOpen(false);
                      });
                    }}
                  >
                    {timelineCopy.confirmCancel}
                  </Button>
                </DialogFooter>
              </Dialog>
            </Modal>
            {notices.get(cancel.by?.operation === 'goal.cancel' ? cancel.by.key : cancel.key)}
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
