import { PendingQuestionsSchema } from '@openkit/protocol';
import { type ReactNode, useCallback, useId, useState } from 'react';
import { TextField as AriaTextField, Label, TextArea } from 'react-aria-components';
import { Button, InlineAlert, RadioGroup, Skeleton } from '../../../primitives';
import { outputExceedsInlineOutputCap, utf8ByteLength } from '../../../primitives/inline-output';
import { ApprovalDetails } from '../ApprovalDetails';
import type { PlainApprovalEffect } from '../approval-effect';
import { AssistantHandoffQuestion } from '../assistant-handoff';
import type { DecisionItem, ThreadItem } from '../data';
import { fillCopy, timelineCopy } from './copy';
import { attentionRunClock } from './needs-you';
import { PhoneSheetFrame } from './PhoneChrome';
import { TimelineTime } from './TimelineTime';

type QuestionItem = Extract<ThreadItem, { type: 'user-input-request' }>;

/**
 * Full-height decision.
 * A question is shown once, and its answer field sits under that line.
 * Approve stays off until the exact effect is shown. The commit buttons stay in the bottom band.
 */
export function DecisionSheet({
  inline,
  onOpen,
  item,
  placeholder,
  actor,
  blocking,
  effect,
  inspectEffect,
  effectReason,
  effectSummary,
  pending,
  holdReason,
  more,
  onApprove,
  onDeny,
  onSubmitAnswers,
  onNext,
  onClose,
  failed,
  unavailable,
  onWithdraw,
  onRefresh,
  pendingDecision,
  onRetry,
}: {
  inline?: boolean;
  onOpen?: () => void;
  item: DecisionItem | null;
  placeholder?: {
    title: string;
    createdAt?: string;
    outcome?: string;
    loading: boolean;
    failed: boolean;
    onOpen?: () => void;
  };
  actor: string;
  blocking: boolean;
  effect: PlainApprovalEffect | null;
  inspectEffect?: boolean;
  effectReason?: string;
  effectSummary?: string;
  pending?: boolean;
  holdReason?: string;
  more: number;
  onApprove?: () => void;
  onDeny?: () => void;
  onSubmitAnswers?: (userInputRequestId: string, answers: Record<string, [string]>) => void;
  onNext?: () => void;
  onClose: () => void;
  /** The last command failed. Retry replays its retained variables. */
  failed?: boolean;
  unavailable?: string;
  onRefresh?: () => void;
  onWithdraw?: () => void;
  pendingDecision?: 'granted' | 'denied' | 'withdraw';
  onRetry?: () => void;
}) {
  const question = item?.type === 'user-input-request';
  const form = useQuestionForm({
    item: question ? item : null,
    pending: !!pending,
    holdReason,
    onSubmit: onSubmitAnswers,
  });
  const navigation = { inline, onOpen, blocking, more, onNext, onClose, onRefresh };
  if (!item) return <DecisionRowSheet title="Decision" {...navigation} {...placeholder} />;
  const missing = !effect || outputExceedsInlineOutputCap(utf8ByteLength(effect.text));
  return (
    <DecisionRowSheet
      title={item.type === 'approval-request' ? item.title : item.prompt}
      {...navigation}
      actions={
        <>
          {form?.submit}
          {!question && !unavailable ? (
            <ApprovalActions
              key={effect?.text}
              sheet
              canApprove={!missing}
              pending={!!pending}
              holdReason={holdReason}
              pendingDecision={pendingDecision}
              effectName={effectSummary?.trim() || item.title}
              destructive={item.kind === 'destructive-action'}
              onApprove={onApprove}
              onDeny={onDeny}
              onWithdraw={onWithdraw}
            />
          ) : null}
          {question && onWithdraw ? (
            <Button variant="secondary" isDisabled={!!holdReason || pending} onPress={onWithdraw}>
              Withdraw
            </Button>
          ) : null}
          {failed && onRetry ? (
            <Button variant="secondary" onPress={onRetry}>
              Retry
            </Button>
          ) : null}
          {onRefresh && (unavailable || failed || (!question && missing) || holdReason) ? (
            <Button variant="secondary" onPress={onRefresh}>
              Refresh
            </Button>
          ) : null}
        </>
      }
    >
      <p className="ok-meta">
        <span>{actor}</span> · <TimelineTime iso={item.createdAt} />
      </p>
      <p className="ok-meta">
        {blocking ? timelineCopy.workIsWaiting : timelineCopy.workContinues}
      </p>
      {failed && onRetry ? (
        <InlineAlert
          message={
            question
              ? "We couldn't confirm your answer. Check the request before retrying."
              : "We couldn't confirm your decision. Check the request before retrying."
          }
        />
      ) : null}
      {unavailable ? <p role="status">{unavailable}</p> : null}
      {form?.body}
      {!question && (missing || unavailable || effectSummary !== item.title) ? (
        <p className="text-base font-medium text-fg">{item.title}</p>
      ) : null}
      {!question && missing && effectReason ? <p>{effectReason}</p> : null}
      {!question && !missing && (!unavailable || inspectEffect) ? (
        <ApprovalDetails effect={effect} />
      ) : null}
    </DecisionRowSheet>
  );
}

/**
 * Keep one focus trap mounted while the selected row resolves to an exact Item.
 */
export function DecisionRowSheet({
  inline,
  children,
  actions,
  title,
  createdAt,
  startedAt,
  outcome,
  loading,
  failed,
  onRefresh,
  onOpen,
  blocking,
  more,
  onNext,
  onClose,
}: {
  inline?: boolean;
  children?: ReactNode;
  actions?: ReactNode;
  title: string;
  createdAt?: string;
  /** Recorded run start. Null or absent shows no run clock. */
  startedAt?: string | null;
  outcome?: string;
  loading?: boolean;
  failed?: boolean;
  onRefresh?: () => void;
  onOpen?: () => void;
  blocking: boolean;
  more: number;
  onNext?: () => void;
  onClose: () => void;
}) {
  const runAt = attentionRunClock(startedAt);
  const footer = (
    <div
      data-decision-footer=""
      className="flex min-h-0 max-h-[50dvh] flex-col gap-2 overflow-y-auto pb-3"
    >
      {actions}
      {!children && !outcome && onRefresh && !loading ? (
        <Button onPress={onRefresh}>{failed ? 'Try again' : 'Refresh'}</Button>
      ) : null}
      {onOpen ? (
        <Button variant="secondary" onPress={onOpen}>
          Open conversation
        </Button>
      ) : null}
      {more > 0 && onNext ? (
        <Button variant="secondary" onPress={onNext}>
          {fillCopy(timelineCopy.nextDecision, { count: more })}
        </Button>
      ) : null}
    </div>
  );
  const body = (
    <div data-decision-body="" className="flex flex-col gap-3 [overflow-wrap:anywhere]">
      {children ??
        (outcome ? (
          <p role="status">{outcome}</p>
        ) : (
          <>
            {loading ? (
              <>
                <p role="status">Loading request…</p>
                <Skeleton lines={2} />
              </>
            ) : failed ? (
              <InlineAlert message="Couldn't load this request." />
            ) : (
              <p role="status">Request status is unavailable.</p>
            )}
            <p className="text-base font-medium text-fg">{title}</p>
            {runAt ? <p className="ok-meta">{runAt}</p> : null}
            {createdAt ? (
              <p className="ok-meta">
                <TimelineTime iso={createdAt} />
              </p>
            ) : null}
            <p className="ok-meta">
              {blocking ? timelineCopy.workIsWaiting : timelineCopy.workContinues}
            </p>
          </>
        ))}
    </div>
  );
  if (inline)
    return (
      <section
        aria-label={timelineCopy.decisionSheet}
        className="flex min-w-0 flex-col gap-3 border-t border-separator py-3"
      >
        <Button variant="secondary" onPress={onClose}>
          Close
        </Button>
        {body}
        {footer}
      </section>
    );
  return (
    <PhoneSheetFrame
      label={timelineCopy.decisionSheet}
      mode="full"
      onClose={onClose}
      footer={footer}
    >
      {body}
    </PhoneSheetFrame>
  );
}

function useQuestionAnswers(item: QuestionItem | null) {
  const identity = item
    ? [item.threadId, item.turnId, item.id, item.userInputRequestId].join('/')
    : '';
  const [forItem, setForItem] = useState(identity);
  const [answers, setAnswers] = useState(() => new Map<string, string>());
  if (forItem !== identity) {
    setForItem(identity);
    setAnswers(new Map());
  }
  return {
    answers: forItem === identity ? answers : new Map<string, string>(),
    setAnswers,
  };
}

/** Show retained questions without collecting secrets or combining fields that share an ID. */
function QuestionInspection({ item, reason }: { item: QuestionItem; reason: string }) {
  const seen = new Set<string>();
  const occurrences = new Map<string, number>();
  const prompt = item.prompt.trim();
  const showPrompt = !item.assistantHandoff && prompt.length > 0;
  if (showPrompt) seen.add(prompt);
  return (
    <>
      <p role="status">{reason}</p>
      {showPrompt ? <p className="text-base font-medium text-fg">{item.prompt}</p> : null}
      {item.questions.map((entry) => {
        const occurrence = occurrences.get(entry.id) ?? 0;
        occurrences.set(entry.id, occurrence + 1);
        const text = entry.question.trim();
        const showText = text.length > 0 && !seen.has(text);
        if (showText) seen.add(text);
        return (
          <div key={`${entry.id}:${occurrence}`} className="flex flex-col gap-2">
            {showText ? <p className="text-base font-medium text-fg">{entry.question}</p> : null}
            <p className="font-bold text-fg-strong">{entry.header}</p>
          </div>
        );
      })}
    </>
  );
}

function QuestionBody({
  item,
  pending,
  held,
  state,
  onHandoffReady,
}: {
  item: QuestionItem;
  pending: boolean;
  held: boolean;
  state: ReturnType<typeof useQuestionAnswers>;
  onHandoffReady: (ready: boolean) => void;
}) {
  const seen = new Set<string>();
  const prompt = item.prompt.trim();
  const showPrompt = !item.assistantHandoff && prompt.length > 0 && !seen.has(prompt);
  if (showPrompt) seen.add(prompt);
  return (
    <>
      {showPrompt ? <p className="text-base font-medium text-fg">{item.prompt}</p> : null}
      {item.questions.map((entry) => {
        const text = entry.question.trim();
        const showText = text.length > 0 && !seen.has(text);
        if (showText) seen.add(text);
        return (
          <div key={entry.id} className="flex flex-col gap-2">
            {item.assistantHandoff ? (
              <AssistantHandoffQuestion handoff={item.assistantHandoff} onReady={onHandoffReady} />
            ) : showText ? (
              <p className="text-base font-medium text-fg">{entry.question}</p>
            ) : null}
            {entry.options ? (
              <>
                <RadioGroup
                  aria-label={entry.header}
                  isDisabled={pending || held}
                  value={state.answers.get(entry.id) ?? null}
                  onChange={(value) =>
                    state.setAnswers(new Map(state.answers).set(entry.id, value))
                  }
                  items={entry.options.map((option) => ({
                    id: option.label,
                    label: option.label,
                    content: (
                      <>
                        <span className="font-bold text-fg-strong">{option.label}</span>
                        <span className="text-xs text-fg-muted">{option.description}</span>
                      </>
                    ),
                  }))}
                />
                {entry.isOther ? (
                  <AriaTextField
                    isDisabled={pending || held}
                    value={
                      entry.options.some((option) => option.label === state.answers.get(entry.id))
                        ? ''
                        : (state.answers.get(entry.id) ?? '')
                    }
                    onChange={(value) =>
                      state.setAnswers(new Map(state.answers).set(entry.id, value))
                    }
                    className="flex flex-col gap-1"
                  >
                    <Label className="ok-field-label text-fg-muted">Other</Label>
                    <TextArea
                      rows={3}
                      className="min-h-20 rounded-ok border border-border bg-card px-3 py-2 text-sm text-fg outline-none transition-colors placeholder:text-fg-muted hover:border-border-hover focus:border-accent focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-focus disabled:bg-disabled-bg disabled:text-disabled-fg"
                    />
                  </AriaTextField>
                ) : null}
              </>
            ) : (
              <AriaTextField
                isDisabled={pending || held}
                value={state.answers.get(entry.id) ?? ''}
                onChange={(value) => state.setAnswers(new Map(state.answers).set(entry.id, value))}
                className="flex flex-col gap-1"
              >
                <Label className="ok-field-label text-fg-muted">{entry.header}</Label>
                <TextArea
                  rows={3}
                  className="min-h-20 rounded-ok border border-border bg-card px-3 py-2 text-sm text-fg outline-none transition-colors placeholder:text-fg-muted hover:border-border-hover focus:border-accent focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-focus disabled:bg-disabled-bg disabled:text-disabled-fg"
                />
              </AriaTextField>
            )}
          </div>
        );
      })}
    </>
  );
}

/** The card and the sheet use the same fields, handoff readiness and exact answer map. */
export function useQuestionForm({
  item,
  pending,
  holdReason,
  onSubmit,
  emphasizePrimary,
}: {
  item: QuestionItem | null;
  pending: boolean;
  holdReason?: string;
  onSubmit?: (requestId: string, answers: Record<string, [string]>) => void;
  emphasizePrimary?: boolean;
}) {
  const why = useId();
  const reason =
    item &&
    (item.status !== 'completed' || !PendingQuestionsSchema.safeParse(item.questions).success)
      ? 'This request requires inspection.'
      : item?.questions.some((entry) => entry.isSecret)
        ? "This request asks for a secret. Web can't send secret answers."
        : null;
  const state = useQuestionAnswers(onSubmit && !reason ? item : null);
  const requestId = item?.userInputRequestId;
  const [readyRequestId, setReadyRequestId] = useState<string | undefined>();
  const onHandoffReady = useCallback(
    (ready: boolean) => {
      setReadyRequestId((current) =>
        ready ? requestId : current === requestId ? undefined : current
      );
    },
    [requestId]
  );
  if (!item) return null;
  if (reason) return { body: <QuestionInspection item={item} reason={reason} />, submit: null };
  const complete =
    item.questions.length > 0 &&
    item.questions.every((entry) => Boolean(state.answers.get(entry.id)?.trim()));
  const confirming =
    item.assistantHandoff && [...state.answers.values()].includes('Confirm exact handoff');
  const canSubmit =
    complete &&
    (!confirming || readyRequestId === requestId) &&
    !pending &&
    !holdReason &&
    !!onSubmit;
  return {
    body: (
      <QuestionBody
        item={item}
        pending={pending}
        held={!!holdReason || !onSubmit}
        state={state}
        onHandoffReady={onHandoffReady}
      />
    ),
    submit: onSubmit ? (
      <>
        <p id={why}>
          {holdReason ??
            (pending
              ? timelineCopy.waitForDecision
              : !complete
                ? 'Answer every question first.'
                : timelineCopy.answerConsequence)}
        </p>
        {!complete && !holdReason && !pending ? <p>{timelineCopy.answerConsequence}</p> : null}
        <Button
          isDisabled={!canSubmit}
          aria-describedby={why}
          variant={emphasizePrimary === false ? 'secondary' : 'accent'}
          {...(emphasizePrimary ? { 'data-emphasis': 'true' } : {})}
          onPress={() => {
            if (!canSubmit) return;
            onSubmit(
              item.userInputRequestId,
              Object.fromEntries(
                item.questions.map((entry) => [entry.id, [state.answers.get(entry.id) as string]])
              )
            );
          }}
        >
          {pending ? 'Submitting answers' : 'Submit answers'}
        </Button>
      </>
    ) : null,
  };
}

/** Approving, denying, or withdrawing, with the consequence beside each control. */
export function ApprovalActions({
  sheet,
  effectName,
  destructive,
  pending,
  pendingDecision,
  holdReason,
  canApprove,
  emphasizePrimary,
  onApprove,
  onDeny,
  onWithdraw,
}: {
  sheet?: boolean;
  effectName: string;
  destructive?: boolean;
  pending: boolean;
  pendingDecision?: 'granted' | 'denied' | 'withdraw';
  holdReason?: string;
  canApprove: boolean;
  emphasizePrimary?: boolean;
  onApprove?: () => void;
  onDeny?: () => void;
  onWithdraw?: () => void;
}) {
  const itemId = useId();
  const [confirm, setConfirm] = useState(false);
  const missingId = useId();
  const approveId = `approve-why-${itemId}`;
  const denyId = `deny-why-${itemId}`;
  const waitId = `decision-wait-${itemId}`;
  const approvingId = `approving-${itemId}`;
  const held = Boolean(holdReason);
  if (confirm && (held || pending || !canApprove || !onApprove)) setConfirm(false);
  const described = (id: string, own: boolean) =>
    pending && own && pendingDecision === 'granted' ? approvingId : pending || held ? waitId : id;
  return (
    <div className="flex min-w-0 flex-col gap-2">
      {sheet && !canApprove ? <p id={missingId}>{timelineCopy.exactEffectMissing}</p> : null}
      {pending && pendingDecision === 'granted' ? (
        <p id={approvingId} role="status">
          {timelineCopy.approving}
        </p>
      ) : null}
      {pending ? <p id={waitId}>{timelineCopy.waitForDecision}</p> : null}
      {!pending && held ? <p id={waitId}>{holdReason}</p> : null}
      {confirm && !held && !pending && canApprove && onApprove ? (
        <>
          <p role="status" className="[overflow-wrap:anywhere]">
            Confirm “{effectName}”?{' '}
            {destructive
              ? 'This action cannot be undone.'
              : 'You cannot withdraw this approval. Ending access later cannot undo completed actions, reverse charges or take back information already shared.'}
          </p>
          <Button
            autoFocus
            variant={destructive ? 'negative' : emphasizePrimary === false ? 'secondary' : 'accent'}
            onPress={() => {
              setConfirm(false);
              onApprove();
            }}
          >
            Confirm approval
          </Button>
          <Button variant="secondary" onPress={() => setConfirm(false)}>
            Back
          </Button>
        </>
      ) : (
        <div className={sheet ? 'flex flex-col gap-3' : 'flex flex-wrap items-start gap-4'}>
          {canApprove || sheet ? (
            <div className="flex flex-col gap-1">
              <p id={approveId} className="text-xs text-fg-muted">
                {timelineCopy.approveConsequence}
              </p>
              <Button
                size={sheet ? 'md' : 'sm'}
                isDisabled={!canApprove || !onApprove || pending || held}
                aria-describedby={
                  !canApprove ? missingId : described(approveId, pendingDecision === 'granted')
                }
                variant={emphasizePrimary === false ? 'secondary' : 'accent'}
                {...(emphasizePrimary ? { 'data-emphasis': 'true' } : {})}
                onPress={() => setConfirm(true)}
              >
                Approve
              </Button>
            </div>
          ) : null}
          <div className="flex flex-col gap-1">
            <p id={denyId} className="text-xs text-fg-muted">
              {timelineCopy.denyConsequence}
            </p>
            <Button
              size={sheet ? 'md' : 'sm'}
              variant="secondary"
              fillStyle="outline"
              isDisabled={!onDeny || pending || held}
              aria-describedby={described(denyId, pendingDecision === 'denied')}
              onPress={onDeny}
            >
              Deny
            </Button>
          </div>
          {onWithdraw ? (
            <Button
              size={sheet ? 'md' : 'sm'}
              isDisabled={pending || held}
              aria-describedby={described(denyId, pendingDecision === 'withdraw')}
              onPress={onWithdraw}
            >
              Withdraw
            </Button>
          ) : null}
        </div>
      )}
    </div>
  );
}
