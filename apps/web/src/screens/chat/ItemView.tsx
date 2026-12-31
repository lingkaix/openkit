import type { ApprovalEffectPreview } from '@openkit/app-api-schemas';
import { responsibleUserIdForActor } from '@openkit/protocol';
import { type ReactNode, useLayoutEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  ActionButton,
  AssistantMessage,
  Button,
  InlineAlert,
  ItemCard,
  UserMessage,
} from '../../primitives';
import {
  capInlineOutput,
  outputExceedsInlineOutputCap,
  utf8ByteLength,
} from '../../primitives/inline-output';
import { useSteerController } from '../../primitives/steer-context';
import { ArtifactReference } from '../artifacts/ArtifactReference';
import { ApprovalDetails } from './ApprovalDetails';
import { availableApprovalEffect } from './approval-effect';
import { AgentHandoff, AssistantTaskHandoffLink } from './assistant-handoff';
import type { ThreadItem } from './data';
import { GenerativePresentationView } from './GenerativePresentationView';
import { useDisplayedMessageBody } from './ThreadReadReceipts';
import { timelineCopy } from './timeline/copy';
import { ApprovalActions, useQuestionForm } from './timeline/decision-sheet';
import { visibleStatusSummary, visibleStatusTitle } from './timeline/present';
import { SteerOutcome } from './timeline/SteerOutcome';
import { contextSummaryCopy } from './timeline/source';
import { TimelineTime } from './timeline/TimelineTime';
import { durationDateTime, formatDuration } from './timeline/time';

export function MessageText({ text }: { text: string }) {
  const paragraph = useRef<HTMLParagraphElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [long, setLong] = useState(false);
  useLayoutEffect(() => {
    const node = paragraph.current;
    if (!node || expanded) return;
    const measure = () =>
      setLong(text.split('\n').length > 12 || node.scrollHeight > node.clientHeight);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [expanded, text]);
  return (
    <>
      <p
        ref={paragraph}
        className={
          expanded ? 'ok-prose whitespace-pre-wrap' : 'ok-prose whitespace-pre-wrap line-clamp-[12]'
        }
      >
        {text}
      </p>
      {long ? (
        <ActionButton
          size="sm"
          isQuiet
          aria-expanded={expanded}
          onPress={() => setExpanded(!expanded)}
        >
          {expanded ? 'Show less' : 'Show more'}
        </ActionButton>
      ) : null}
    </>
  );
}

/** Role mention target carried by `GoalView.mentionDeliveries`. */
export type GoalRoleMention =
  | { readonly kind: 'goal-holder' }
  | {
      readonly kind: 'card-role';
      readonly cardId: string;
      readonly role: 'holder' | 'reviewer';
    };

/** Sender-only delivery outcome projected on `GoalView.mentionDeliveries`. */
export type GoalMentionDelivery =
  | {
      readonly itemId: string;
      readonly mention: GoalRoleMention;
      readonly state: 'waiting' | 'refused' | 'unknown';
    }
  | {
      readonly itemId: string;
      readonly mention: GoalRoleMention;
      readonly state: 'received';
      readonly recipientAgentId?: string;
    };

export interface ItemViewProps {
  details?: ReactNode;
  /** Item projected by the authoritative Thread stream. */
  item: ThreadItem;
  /** Authenticated viewer from the authorized dashboard; absent while loading. */
  viewerUserId?: string | null;
  /** Display names already disclosed by the Thread dashboard. */
  participantNames?: ReadonlyMap<string, string>;
  /** Sender-only role-mention delivery outcomes from GoalView when already loaded. */
  mentionDeliveries?: readonly GoalMentionDelivery[];
  /** Display-name projection for the recorded Item actor or assigned Turn Agent. */
  authorName?: string;
  /** Grant/deny an inline approval; omitted (or read-only) disables the actions. */
  canApprove?: boolean;
  canDeny?: boolean;
  onApprovalDecision?: (
    approvalRequestId: string,
    turnId: string,
    decision: 'granted' | 'denied'
  ) => void;
  /** Title of the exact approval request in this Turn, when present in the loaded stream. */
  approvalRequestTitle?: string;
  /** Matching authoritative outcome closes an approval request. */
  resolvedApproval?: Extract<ThreadItem, { type: 'approval-decision' }>;
  /** Published ending summary when an undecided request ended on a later run. */
  endedApproval?: string;
  /** What Core recorded about the end of the approved call, once it has an end. */
  approvedCallEnd?: string;
  /** Explanation for unavailable approval controls. */
  approvalUnavailableReason?: string;
  /** Complete authorized read-model detail; absence never enables grant. */
  approvalEffect?: ApprovalEffectPreview;
  /** Withdraw under the same current responsible-user predicate. */
  onWithdrawApproval?: (requestId: string) => void;
  /** Whether this request's decision is being submitted or refreshed. */
  approvalPending?: boolean;
  /** Whether this request's decision failed. */
  approvalError?: boolean;
  /** Retry the retained decision command with the same request id. */
  onRetryApproval?: () => void;
  /** When true, decision actions are hidden (e.g. runtime disconnected). */
  readOnly?: boolean;
  /** Submit one complete non-secret answer map for the pending user-input request. */
  onSubmitAnswers?: (userInputRequestId: string, answers: Record<string, [string]>) => void;
  /** Whether this item's answer command is awaiting settlement. */
  answerPending?: boolean;
  /** Whether this item's latest answer command failed. */
  answerError?: boolean;
  answerMessage?: string;
  onWithdrawQuestion?: () => void;
  onRefreshRequest?: () => void;
  /** Retry the exact answer command retained by its mutation owner. */
  onRetryAnswers?: () => void;
  /** Dashboard initiating-request objective for this Item id, when the verified trace supplied one. */
  requestObjective?: string;
  /**
   * Whether this decision's primary button may use the emphasis budget.
   * False keeps the button usable and neutral. Unset keeps today's accent button.
   */
  emphasizePrimary?: boolean;
  /** Which decision is in flight, so pending copy and sibling reasons stay specific. */
  pendingDecision?: 'granted' | 'denied' | 'withdraw';
  /** Stale or unknown state. The control stays visible and explains why it is off. */
  holdReason?: string;
  /** Focus the existing Composer for a text follow-up to a saved output. */
  onFollowUp?: () => void;
  /** Current reason the existing Composer cannot accept input. */
  followUpUnavailableReason?: string;
}

/** Properties for one protocol user-input request's bounded inline form. */
interface UserInputRequestViewProps {
  /** Exact Gate request Item. */
  item: Extract<ThreadItem, { type: 'user-input-request' }>;
  holdReason?: string;
  message?: string;
  onRefresh?: () => void;
  onWithdraw?: () => void;
  /** Whether controls must remain visible but non-interactive. */
  readOnly: boolean;
  /** Whether the current answer submission is pending. */
  pending: boolean;
  /** Whether the current answer submission failed. */
  failed: boolean;
  /** Submit the complete answer map. */
  onSubmit?: (userInputRequestId: string, answers: Record<string, [string]>) => void;
  /** Retry the exact previously submitted answer map. */
  onRetry?: () => void;
  /** Whether Submit may take an emphasis slot. */
  emphasizePrimary?: boolean;
}

/**
 * Renders one non-secret Gate as an accessible complete-map form.
 *
 * Secret-bearing Gates expose their questions without collecting answers because the existing
 * command contract rejects secret response transport.
 */
function UserInputRequestView({
  item,
  readOnly,
  pending,
  failed,
  onSubmit,
  holdReason,
  message,
  onRefresh,
  onWithdraw,
  onRetry,
  emphasizePrimary,
}: UserInputRequestViewProps) {
  const form = useQuestionForm({
    item,
    pending,
    holdReason,
    onSubmit: readOnly ? undefined : onSubmit,
    emphasizePrimary,
  });
  return (
    <div role="status" aria-label="Needs your input">
      <ItemCard decision kind="notice" title="Needs your input">
        <div className="flex flex-col gap-4">
          <div className="flex min-w-0 flex-col gap-3 [overflow-wrap:anywhere]">{form?.body}</div>
          {message ? <p>{message}</p> : null}
          {failed && !message ? (
            <InlineAlert
              message="Couldn't submit answers. Check the request before retrying."
              onRetry={readOnly ? undefined : onRetry}
            />
          ) : null}
          <div className="flex flex-col items-start gap-2">
            {form?.submit}
            {onRefresh ? (
              <Button variant="secondary" onPress={onRefresh}>
                Refresh
              </Button>
            ) : null}
            {onWithdraw ? (
              <Button variant="secondary" isDisabled={pending || !!holdReason} onPress={onWithdraw}>
                Withdraw
              </Button>
            ) : null}
          </div>
        </div>
      </ItemCard>
    </div>
  );
}

/** Explains recorded decisions without fabricating human reasons, client attribution, or recovery time. */
function ApprovalDecisionView({
  item,
  authorName,
  requestTitle,
  callEnd,
}: {
  item: Extract<ThreadItem, { type: 'approval-decision' }>;
  authorName?: string;
  requestTitle?: string;
  callEnd?: string;
}) {
  const system = item.actor.kind === 'system';
  const timestamp = item.completedAt ?? item.createdAt;
  const reason = system
    ? 'Automatically granted by the repository push policy.'
    : 'No reason was recorded.';
  return (
    <ItemCard
      kind={item.decision === 'granted' ? 'positive' : 'neutral'}
      title={item.decision === 'granted' ? 'Approved' : 'Denied'}
      meta={`by ${system ? 'OpenKit system' : (authorName ?? item.actor.id)}`}
    >
      <div className="flex flex-col gap-2">
        <p>Request: {requestTitle ?? item.approvalRequestId}</p>
        {callEnd ? <p>Result: {callEnd}</p> : null}
        <p>{reason}</p>
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-xs">
          <dt className="text-fg-muted">Decision time</dt>
          <dd>
            <time dateTime={timestamp} title={timestamp}>
              {new Date(timestamp).toLocaleString(undefined, { timeZoneName: 'short' })}
            </time>
          </dd>
          <dt className="text-fg-muted">Source</dt>
          <dd>{system ? 'Repository push policy' : 'User decision'}</dd>
          <dt className="text-fg-muted">Client</dt>
          <dd>{system ? 'Not applicable — automatic server action' : 'Not recorded'}</dd>
        </dl>
        <details className="text-xs text-fg-muted">
          <summary className="cursor-pointer">Record identifiers</summary>
          <p>Actor: {item.actor.id}</p>
          <p>Approval: {item.approvalRequestId}</p>
          <p>Cause: {item.causationId}</p>
        </details>
      </div>
    </ItemCard>
  );
}

/**
 * Item view (WP-4) — renders one thread Item with the primitive tier.
 *
 * The Web UI is a visible follower over the item stream, so every product-visible
 * item type (protocol §item model) maps to a calm, legible primitive. Approvals
 * are decidable inline (DESIGN.md §9.1), and human-authored items display only their
 * recorded actor identity with authorized display-name projections. Deep technical detail stays terse here.
 */
function roleMentionKey(mention: GoalRoleMention): string {
  return mention.kind === 'goal-holder'
    ? 'goal-holder'
    : `card-role:${mention.cardId}:${mention.role}`;
}

function roleMentionLabel(mention: GoalRoleMention): string {
  if (mention.kind === 'goal-holder') return 'Coordinator';
  return mention.role === 'holder' ? 'Card holder' : 'Reviewer';
}

function formatMentionDeliveryState(
  delivery: GoalMentionDelivery,
  participantNames?: ReadonlyMap<string, string>
): string {
  switch (delivery.state) {
    case 'waiting':
      return 'Waiting';
    case 'received': {
      if (!delivery.recipientAgentId) return 'Received';
      const resolved =
        participantNames?.get(`agent:${delivery.recipientAgentId}`) ?? delivery.recipientAgentId;
      return `Received by ${resolved}`;
    }
    case 'refused':
      return 'Refused';
    case 'unknown':
      return 'Status unknown';
  }
}

export function ItemView({
  item,
  details,
  viewerUserId,
  participantNames,
  mentionDeliveries,
  authorName,
  onApprovalDecision,
  canApprove = true,
  canDeny = true,
  approvalRequestTitle,
  resolvedApproval,
  endedApproval,
  approvedCallEnd,
  approvalUnavailableReason,
  approvalEffect,
  onWithdrawApproval,
  approvalPending,
  approvalError,
  onRetryApproval,
  readOnly,
  onSubmitAnswers,
  answerPending,
  answerError,
  answerMessage,
  onWithdrawQuestion,
  onRefreshRequest,
  onRetryAnswers,
  requestObjective,
  emphasizePrimary,
  pendingDecision,
  holdReason,
  onFollowUp,
  followUpUnavailableReason,
}: ItemViewProps) {
  const bodyRef = useDisplayedMessageBody(item.id);
  const withholdReceipt = (text: string) => outputExceedsInlineOutputCap(utf8ByteLength(text));
  const steer = useSteerController();
  const steerReceipt = steer?.receipt(item.id) ?? null;
  switch (item.type) {
    case 'user-message': {
      // Core retains exact outcome input for S39 verification; S59 publishes its human decision separately.
      if (item.actor.kind === 'system' && item.actor.id === 'nanocore-pending-request') return null;
      const shown = requestObjective ?? item.text;
      const body = requestObjective
        ? capInlineOutput(utf8ByteLength(requestObjective), <MessageText text={requestObjective} />)
        : item.actor.kind === 'user'
          ? capInlineOutput(utf8ByteLength(item.text), <MessageText text={item.text} />)
          : capInlineOutput(utf8ByteLength(item.text), item.text);
      const receiptRef = withholdReceipt(shown) ? undefined : bodyRef;
      return item.actor.kind === 'user' ? (
        <>
          <UserMessage
            author={authorName ?? timelineCopy.someone}
            isSelf={item.actor.id === viewerUserId}
            time={<TimelineTime iso={item.createdAt} />}
            bodyRef={receiptRef}
          >
            {body}
          </UserMessage>
          {steerReceipt ? <SteerOutcome onReplay={steer?.replay} receipt={steerReceipt} /> : null}
        </>
      ) : (
        <AssistantMessage
          hue="scout"
          initials="AI"
          author={authorName ?? 'Agent'}
          details={details}
          time={<TimelineTime iso={item.createdAt} />}
          bodyRef={receiptRef}
        >
          {body}
        </AssistantMessage>
      );
    }

    case 'assistant-message':
      return (
        <AssistantMessage
          hue="scout"
          initials="AI"
          author={authorName ?? 'Agent'}
          details={details}
          time={<TimelineTime iso={item.createdAt} />}
          bodyRef={item.text && withholdReceipt(item.text) ? undefined : bodyRef}
        >
          {item.text ? (
            capInlineOutput(utf8ByteLength(item.text), item.text)
          ) : (
            <span className="text-fg-muted">…</span>
          )}
        </AssistantMessage>
      );

    case 'context-summary':
      return (
        <ItemCard
          kind="informative"
          title="Continuation summary"
          meta={contextSummaryCopy(item.sourceRange.itemCount)}
        >
          {capInlineOutput(
            utf8ByteLength(item.text),
            <p className="whitespace-pre-wrap">{item.text}</p>
          )}
          <details className="mt-2">
            <summary>Covered history range</summary>
            <p>{item.sourceRange.itemCount} earlier messages are in this range.</p>
          </details>
        </ItemCard>
      );

    case 'reasoning': {
      const meta = item.summary[0] ?? 'Thinking through the task';
      const detailParts =
        item.summary.length > 1 ? [...item.summary, ...item.content] : [...item.content];
      const detailPartKeys = (() => {
        const occurrences = new Map<string, number>();
        return detailParts.map((part) => {
          const ordinal = occurrences.get(part) ?? 0;
          occurrences.set(part, ordinal + 1);
          return ordinal === 0 ? `${item.id}:${part}` : `${item.id}:${part}@${ordinal}`;
        });
      })();
      return (
        <ItemCard kind="neutral" title="Reasoning" meta={meta}>
          {detailParts.length > 0 ? (
            <details className="mt-2">
              <summary>Full reasoning</summary>
              {detailParts.map((part, index) => (
                <p key={detailPartKeys[index]} className="whitespace-pre-wrap">
                  {capInlineOutput(utf8ByteLength(part), part)}
                </p>
              ))}
            </details>
          ) : null}
        </ItemCard>
      );
    }

    case 'artifact-reference':
      return (
        <ArtifactReference
          key={`${item.owner.kind === 'workspace' ? item.owner.workspaceId : 'server'}:${item.id}`}
          item={item}
          onFollowUp={onFollowUp}
          followUpUnavailableReason={followUpUnavailableReason}
        />
      );

    case 'command-execution': {
      const duration =
        item.durationMs != null && item.durationMs >= 1000 ? formatDuration(item.durationMs) : null;
      return (
        <ItemCard
          kind="neutral"
          title={item.command}
          meta={item.exitCode === null ? 'running' : `exit ${item.exitCode}`}
        >
          {duration ? (
            <time dateTime={durationDateTime(item.durationMs ?? 0)}>{duration}</time>
          ) : null}
        </ItemCard>
      );
    }

    case 'approval-request': {
      const { effect: plainEffect, oversized: approvalEffectOversized } =
        availableApprovalEffect(approvalEffect);
      const approvalEffectAvailable = Boolean(plainEffect && !approvalEffectOversized);
      const open = !resolvedApproval && !endedApproval;
      return (
        <div aria-live="polite" className="flex flex-col gap-1">
          {open ? (
            <p className="text-xs text-fg-muted">
              <span className="font-bold text-notice-fg">Needs you</span> ·{' '}
              <TimelineTime iso={item.createdAt} />
            </p>
          ) : null}
          <ItemCard
            decision={open}
            kind="notice"
            title={item.title}
            meta={item.description}
            actions={
              readOnly || !open || approvalUnavailableReason || !onApprovalDecision ? undefined : (
                <ApprovalActions
                  key={approvalEffect?.status === 'available' ? approvalEffect.detail : undefined}
                  effectName={
                    (approvalEffect?.status === 'available' && approvalEffect.summary.trim()) ||
                    item.title
                  }
                  destructive={item.kind === 'destructive-action'}
                  pending={Boolean(approvalPending)}
                  pendingDecision={pendingDecision}
                  holdReason={holdReason}
                  canApprove={approvalEffectAvailable}
                  emphasizePrimary={emphasizePrimary}
                  onApprove={
                    !canApprove
                      ? undefined
                      : () => onApprovalDecision?.(item.approvalRequestId, item.turnId, 'granted')
                  }
                  onDeny={
                    !canDeny
                      ? undefined
                      : () => onApprovalDecision?.(item.approvalRequestId, item.turnId, 'denied')
                  }
                  onWithdraw={
                    onWithdrawApproval
                      ? () => onWithdrawApproval(item.approvalRequestId)
                      : undefined
                  }
                />
              )
            }
          >
            {resolvedApproval ? (
              <p>
                {resolvedApproval.decision === 'granted' ? 'Approved' : 'Denied'}.{' '}
                {approvedCallEnd ?? 'This approval is closed.'}
              </p>
            ) : endedApproval ? (
              <p>{endedApproval}</p>
            ) : approvalUnavailableReason || readOnly ? (
              <p>{approvalUnavailableReason ?? 'Approval actions are unavailable in this view.'}</p>
            ) : null}
            {open &&
              !readOnly &&
              !approvalUnavailableReason &&
              (approvalEffect?.status === 'available' && plainEffect && !approvalEffectOversized ? (
                <ApprovalDetails
                  effect={plainEffect}
                  showSummary={
                    approvalEffect.summary !== item.title &&
                    approvalEffect.summary !== item.description &&
                    approvalEffect.summary !== `${item.title}\n${item.description}`
                  }
                />
              ) : (
                <p>
                  Exact effect unavailable; approval disabled
                  {approvalEffectOversized
                    ? ': The complete effect is over 1 MB.'
                    : approvalEffect?.status === 'unavailable'
                      ? `: ${approvalEffect.reason}`
                      : ': Complete detail has not been loaded.'}
                </p>
              ))}
            {open && plainEffect?.appDetail && authorName ? (
              <p className="ok-meta">Requested by {authorName}</p>
            ) : null}
            {open && approvalPending && pendingDecision !== 'granted' ? (
              <p role="status">{timelineCopy.waitForDecision}</p>
            ) : null}
            {onRefreshRequest && open ? (
              <Button variant="secondary" onPress={onRefreshRequest}>
                Refresh
              </Button>
            ) : null}
            {approvalError && open && !approvalUnavailableReason ? (
              <InlineAlert
                message="Couldn't submit this decision. Check the request before retrying."
                onRetry={readOnly || approvalUnavailableReason ? undefined : onRetryApproval}
              />
            ) : null}
          </ItemCard>
        </div>
      );
    }

    case 'approval-decision':
      return (
        <ApprovalDecisionView
          item={item}
          authorName={authorName}
          requestTitle={approvalRequestTitle}
          callEnd={approvedCallEnd}
        />
      );

    case 'user-input-request':
      return (
        <UserInputRequestView
          item={item}
          readOnly={Boolean(readOnly)}
          holdReason={holdReason}
          message={answerMessage}
          onRefresh={onRefreshRequest}
          onWithdraw={onWithdrawQuestion}
          pending={Boolean(answerPending)}
          failed={Boolean(answerError)}
          onSubmit={onSubmitAnswers}
          onRetry={onRetryAnswers}
          emphasizePrimary={emphasizePrimary}
        />
      );

    case 'user-input-response':
      return (
        <ItemCard
          kind="neutral"
          title={item.actor.id === viewerUserId ? 'You answered' : 'Answered'}
          meta={`by ${authorName ?? item.actor.id}`}
        />
      );

    case 'file-change':
      return (
        <ItemCard kind="neutral" title={item.path} meta={`File change · ${item.changeKind}`} />
      );

    case 'tool-call': {
      const duration =
        item.durationMs != null && item.durationMs >= 1000 ? formatDuration(item.durationMs) : null;
      return (
        <ItemCard kind="informative" title={item.tool} meta={item.server ?? undefined}>
          {duration ? (
            <time dateTime={durationDateTime(item.durationMs ?? 0)}>{duration}</time>
          ) : null}
        </ItemCard>
      );
    }

    case 'agent-handoff':
      return <AgentHandoff item={item} name={authorName} />;

    case 'status': {
      if (item.title === 'Task Mode handoff') return <AssistantTaskHandoffLink item={item} />;
      const entry = item.goalEntry;
      if (entry && entry.kind !== 'unknown' && entry.mentions?.length) {
        const targets = entry.mentions.map((mention) => {
          if (mention.kind === 'goal-holder') return 'Coordinator';
          if (mention.kind === 'card-role')
            return mention.role === 'holder' ? 'Card holder' : 'Reviewer';
          if (mention.userId === viewerUserId) return 'you';
          return participantNames?.get(`user:${mention.userId}`) ?? 'a member';
        });
        const senderUserId = responsibleUserIdForActor(entry.author);
        const canShowDeliveries =
          Boolean(mentionDeliveries?.length) &&
          typeof viewerUserId === 'string' &&
          senderUserId !== null &&
          senderUserId === viewerUserId;
        const seenRoleKeys = new Set<string>();
        const deliveryLines: { readonly key: string; readonly text: string }[] = [];
        if (canShowDeliveries && mentionDeliveries) {
          for (const mention of entry.mentions) {
            if (mention.kind === 'person') continue;
            const key = roleMentionKey(mention);
            if (seenRoleKeys.has(key)) continue;
            seenRoleKeys.add(key);
            const matched = mentionDeliveries.find(
              (delivery) => delivery.itemId === item.id && roleMentionKey(delivery.mention) === key
            );
            if (matched) {
              deliveryLines.push({
                key,
                text: `${roleMentionLabel(mention)}: ${formatMentionDeliveryState(matched, participantNames)}`,
              });
            }
          }
        }
        return (
          <ItemCard
            kind="informative"
            title={`To ${targets.join(', ')}`}
            meta={entry.body ?? item.summary ?? undefined}
          >
            {deliveryLines.length > 0 ? (
              <div className="space-y-0.5 text-xs text-fg-muted">
                {deliveryLines.map((line) => (
                  <p key={line.key}>{line.text}</p>
                ))}
              </div>
            ) : null}
          </ItemCard>
        );
      }
      const title = visibleStatusTitle(item.title);
      const summary = visibleStatusSummary(item.summary);
      const revision = item.knowledgeMaintenanceResult?.notebookRevision;
      const ownerWorkspace = item.owner.kind === 'workspace' ? item.owner.workspaceId : null;
      const revisionLink: ReactNode =
        revision && ownerWorkspace ? (
          <Link
            to={`/knowledge?workspace=${encodeURIComponent(ownerWorkspace)}&revision=${encodeURIComponent(revision)}`}
          >
            Published notebook revision
          </Link>
        ) : null;
      if (title === timelineCopy.runAccepted) {
        return (
          <>
            <p data-voice="fact" data-status="fact" className="ok-voice-fact ok-meta">
              <span>{title}</span>
              {summary ? (
                <>
                  <span> · </span>
                  <span>{capInlineOutput(utf8ByteLength(summary), summary)}</span>
                </>
              ) : null}
            </p>
            {revisionLink}
          </>
        );
      }
      const knownProblem =
        title === timelineCopy.runFailedTitle || title === timelineCopy.runStoppedTitle;
      if (item.level === 'warning' && !knownProblem) {
        return (
          <>
            <p data-voice="fact" data-status="unknown" className="ok-voice-fact ok-meta">
              <span className="text-notice-fg" aria-hidden="true">
                {timelineCopy.unknownMark}
              </span>{' '}
              <span>{title}</span>
              {summary ? (
                <>
                  <span> · </span>
                  <span>{capInlineOutput(utf8ByteLength(summary), summary)}</span>
                </>
              ) : null}
            </p>
            {revisionLink}
          </>
        );
      }
      return (
        <>
          <ItemCard
            kind={item.level === 'info' ? 'informative' : 'neutral'}
            title={title}
            meta={summary ?? undefined}
          />
          {revisionLink}
        </>
      );
    }

    case 'plan':
      return (
        <ItemCard
          kind="informative"
          title={item.title}
          meta={`${item.steps.length} steps${item.summary ? ` · ${item.summary}` : ''}`}
        />
      );

    case 'knowledge-injection':
      return <ItemCard kind="neutral" title="Knowledge added" meta={item.summary} />;

    case 'generative-ui-reference':
      return <GenerativePresentationView item={item} />;

    default:
      return null;
  }
}
