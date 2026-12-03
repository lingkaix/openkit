import { useCallback, useState } from 'react';
import { Button, RadioGroup, TextField } from '../../../primitives';
import {
  capInlineOutput,
  outputExceedsInlineOutputCap,
  utf8ByteLength,
} from '../../../primitives/inline-output';
import { AssistantHandoffQuestion } from '../assistant-handoff';
import type { ThreadItem } from '../data';
import { fillCopy, timelineCopy } from './copy';
import { attentionRunClock } from './needs-you';
import { PhoneSheetFrame } from './PhoneChrome';
import { TimelineTime } from './TimelineTime';

type DecisionItem = Extract<ThreadItem, { type: 'approval-request' | 'user-input-request' }>;
type QuestionItem = Extract<ThreadItem, { type: 'user-input-request' }>;

/**
 * Full-height decision.
 * A question is shown once, and its answer field sits under that line.
 * Approve stays off until the exact effect is shown. The commit buttons stay in the bottom band.
 */
export function DecisionSheet({
  item,
  actor,
  blocking,
  effectText,
  pending,
  holdReason,
  more,
  onApprove,
  onDeny,
  onSubmitAnswers,
  onNext,
  onClose,
  failed,
  onRetry,
}: {
  item: DecisionItem;
  actor: string;
  blocking: boolean;
  effectText: string | null;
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
  onRetry?: () => void;
}) {
  const question = item.type === 'user-input-request';
  const secret = question && item.questions.some((entry) => entry.isSecret);
  const effectOversized =
    !question && effectText !== null && outputExceedsInlineOutputCap(utf8ByteLength(effectText));
  const missing = !question && (!effectText || effectOversized);
  const held = Boolean(holdReason);
  const approveId = `sheet-approve-${item.id}`;
  const denyId = `sheet-deny-${item.id}`;
  const missingId = `sheet-missing-${item.id}`;
  const holdId = `sheet-hold-${item.id}`;
  const handoff = question ? item.assistantHandoff : undefined;
  const requestId = question ? item.userInputRequestId : '';
  const [readyRequestId, setReadyRequestId] = useState<string | null>(null);
  const onHandoffReady = useCallback(
    (ready: boolean) => {
      setReadyRequestId((current) => {
        if (ready) return requestId;
        return current === requestId ? null : current;
      });
    },
    [requestId]
  );
  const answerState = useQuestionAnswers(question ? item : null);
  const confirmsExactHandoff =
    Boolean(handoff) && Object.values(answerState?.answers ?? {}).includes('Confirm exact handoff');
  const handoffReady = !confirmsExactHandoff || readyRequestId === requestId;
  return (
    <PhoneSheetFrame
      label={timelineCopy.decisionSheet}
      mode="full"
      onClose={onClose}
      footer={
        <div data-decision-footer="" className="flex flex-col gap-3">
          <p id={question ? `sheet-answer-${item.id}` : approveId}>
            {question ? timelineCopy.answerConsequence : timelineCopy.approveConsequence}
          </p>
          {!question ? <p id={denyId}>{timelineCopy.denyConsequence}</p> : null}
          {missing ? <p id={missingId}>{timelineCopy.exactEffectMissing}</p> : null}
          {holdReason ? <p id={holdId}>{holdReason}</p> : null}
          {failed && onRetry ? (
            <button type="button" className="text-left underline" onClick={onRetry}>
              Retry
            </button>
          ) : null}
          {question && answerState && !secret ? (
            <QuestionSubmit
              item={item}
              pending={Boolean(pending)}
              held={held}
              holdId={holdId}
              state={answerState}
              confirmationReady={handoffReady}
              onSubmit={onSubmitAnswers}
            />
          ) : null}
          {!question ? (
            <div className="flex gap-2">
              <Button
                variant="negative"
                fillStyle="outline"
                className="flex-1"
                isDisabled={Boolean(pending) || held}
                aria-describedby={held ? holdId : denyId}
                onPress={onDeny}
              >
                Deny
              </Button>
              <Button
                variant="accent"
                className="flex-1"
                isDisabled={missing || Boolean(pending) || held}
                aria-describedby={held ? holdId : missing ? missingId : approveId}
                onPress={onApprove}
              >
                Approve
              </Button>
            </div>
          ) : null}
          {more > 0 && onNext ? (
            <button type="button" className="text-left" onClick={onNext}>
              {fillCopy(timelineCopy.nextDecision, { count: more })}
            </button>
          ) : null}
        </div>
      }
    >
      <div data-decision-body="" className="flex flex-col gap-3">
        {question && answerState ? (
          secret ? (
            <SecretRefusal item={item} />
          ) : (
            <QuestionBody
              item={item}
              pending={Boolean(pending)}
              held={held}
              state={answerState}
              onHandoffReady={onHandoffReady}
            />
          )
        ) : (
          <p className="text-base font-medium text-fg">
            {item.type === 'approval-request' ? item.title : ''}
          </p>
        )}
        <p className="ok-meta">
          <span>{actor}</span>
          <span aria-hidden="true"> · </span>
          <TimelineTime iso={item.createdAt} />
        </p>
        <p className="ok-meta">
          {blocking ? timelineCopy.workIsWaiting : timelineCopy.workContinues}
        </p>
        {!question && effectText ? (
          <section aria-label="Complete exact effect">
            {capInlineOutput(
              utf8ByteLength(effectText),
              <pre className="overflow-auto whitespace-pre-wrap break-all">{effectText}</pre>
            )}
          </section>
        ) : null}
        {!question && !effectText ? <p>{timelineCopy.exactEffectMissing}</p> : null}
      </div>
    </PhoneSheetFrame>
  );
}

/**
 * One attention row whose request item is not in the loaded window.
 * The row's own title is shown. No question text is invented.
 */
export function DecisionRowSheet({
  title,
  createdAt,
  startedAt,
  blocking,
  more,
  onNext,
  onClose,
}: {
  title: string;
  createdAt: string;
  /** Recorded run start. Null or absent shows no run clock. */
  startedAt?: string | null;
  blocking: boolean;
  more: number;
  onNext?: () => void;
  onClose: () => void;
}) {
  const runAt = attentionRunClock(startedAt);
  return (
    <PhoneSheetFrame
      label={timelineCopy.decisionSheet}
      mode="full"
      onClose={onClose}
      footer={
        more > 0 && onNext ? (
          <div data-decision-footer="">
            <button type="button" className="text-left" onClick={onNext}>
              {fillCopy(timelineCopy.nextDecision, { count: more })}
            </button>
          </div>
        ) : undefined
      }
    >
      <div data-decision-body="" className="flex flex-col gap-3">
        <p className="text-base font-medium text-fg">{title}</p>
        {runAt ? <p className="ok-meta">{runAt}</p> : null}
        <p className="ok-meta">
          <TimelineTime iso={createdAt} />
        </p>
        <p className="ok-meta">
          {blocking ? timelineCopy.workIsWaiting : timelineCopy.workContinues}
        </p>
      </div>
    </PhoneSheetFrame>
  );
}

function useQuestionAnswers(item: QuestionItem | null) {
  const [forItem, setForItem] = useState(item?.id ?? '');
  const [answers, setAnswers] = useState<Record<string, string>>({});
  if (!item) return null;
  if (forItem !== item.id) {
    setForItem(item.id);
    setAnswers({});
  }
  return {
    answers: forItem === item.id ? answers : {},
    setAnswers,
  };
}

/** Secret questions stay visible and collect nothing. The command contract rejects secret transport. */
function SecretRefusal({ item }: { item: QuestionItem }) {
  const seen = new Set<string>();
  const prompt = item.prompt.trim();
  const showPrompt = prompt.length > 0;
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
  state: { answers: Record<string, string>; setAnswers: (value: Record<string, string>) => void };
  onHandoffReady: (ready: boolean) => void;
}) {
  const seen = new Set<string>();
  const prompt = item.prompt.trim();
  const showPrompt = prompt.length > 0 && !seen.has(prompt);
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
                  value={state.answers[entry.id] ?? null}
                  onChange={(value) => state.setAnswers({ ...state.answers, [entry.id]: value })}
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
                  <TextField
                    label="Other"
                    isDisabled={pending || held}
                    value={
                      entry.options.some((option) => option.label === state.answers[entry.id])
                        ? ''
                        : (state.answers[entry.id] ?? '')
                    }
                    onChange={(value) => state.setAnswers({ ...state.answers, [entry.id]: value })}
                  />
                ) : null}
              </>
            ) : (
              <TextField
                label={entry.header}
                isDisabled={pending || held}
                value={state.answers[entry.id] ?? ''}
                onChange={(value) => state.setAnswers({ ...state.answers, [entry.id]: value })}
              />
            )}
          </div>
        );
      })}
    </>
  );
}

function QuestionSubmit({
  item,
  pending,
  held,
  holdId,
  state,
  confirmationReady,
  onSubmit,
}: {
  item: QuestionItem;
  pending: boolean;
  held: boolean;
  holdId: string;
  state: { answers: Record<string, string> };
  confirmationReady: boolean;
  onSubmit?: (userInputRequestId: string, answers: Record<string, [string]>) => void;
}) {
  const complete = item.questions.every((entry) => Boolean(state.answers[entry.id]?.trim()));
  const why = `sheet-answer-${item.id}`;
  const canSubmit = complete && confirmationReady;
  return (
    <>
      {!complete && !pending && !held ? (
        <p id={`${why}-wait`}>Answer every question first.</p>
      ) : null}
      <Button
        className="self-start"
        isDisabled={!canSubmit || pending || held || !onSubmit}
        aria-describedby={held ? holdId : !complete || pending ? `${why}-wait` : why}
        onPress={() => {
          if (!onSubmit || !canSubmit || held) return;
          onSubmit(
            item.userInputRequestId,
            Object.fromEntries(
              item.questions.map((entry) => [entry.id, [state.answers[entry.id] as string]])
            )
          );
        }}
      >
        {pending ? 'Submitting answers' : 'Submit answers'}
      </Button>
    </>
  );
}
