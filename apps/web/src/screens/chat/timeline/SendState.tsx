import { timelineCopy } from './copy';

/** Sending is its own state and is never styled as a sent message. */
export function SendPending() {
  return (
    <p role="status" data-send-state="sending" className="ok-send-pending mb-2">
      {timelineCopy.sending}
    </p>
  );
}

import { ChangeStatus } from '../../../app/ChangeStatus';
import type { ChangeSnapshot, sentChanges } from '../../../app/sent-change';
import { messageFailure } from './degraded';

export function SendFailure({
  changes,
  state,
  sources,
  conversationVisible = false,
  onEdit,
  openingError,
}: {
  changes: ReturnType<typeof sentChanges>;
  state?: ChangeSnapshot;
  sources?: readonly string[];
  conversationVisible?: boolean;
  onEdit?: () => void;
  openingError?: string;
}) {
  if (!state) return null;
  const message = state.stopped
    ? timelineCopy.runStopped
    : state.operation === 'task.steer'
      ? (state.reason ?? 'Not delivered')
      : messageFailure(state.code, state.reason);
  return (
    <ChangeStatus
      changes={changes}
      sources={sources}
      allowCheck={conversationVisible}
      state={state}
      openingError={openingError}
      refused={
        <div
          className="mb-2 flex flex-col gap-2"
          data-send-state={
            state.stopped ? 'stopped' : state.code === 'thread_busy' ? 'kept' : 'refused'
          }
          data-request-id={state.requestId}
        >
          <p role="alert" className="text-xs font-medium text-negative-fg">
            {message}
          </p>
          {onEdit && !state.stopped ? (
            <button type="button" className="underline" onClick={onEdit}>
              {timelineCopy.editDraft}
            </button>
          ) : null}
        </div>
      }
    />
  );
}
