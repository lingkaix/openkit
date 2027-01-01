import { type ReactNode, useLayoutEffect } from 'react';
import { Button, InlineAlert } from '../primitives';
import { type ChangeSnapshot, held, type sentChanges } from './sent-change';

/** Only a read may be labelled Look again. An exact repeat is a separate, explicit choice. */
export function ChangeStatus({
  changes,
  state,
  refresh,
  refused,
  current,
  allowRepeat = true,
  afterLeave,
  openingError,
  readError,
  fallback = false,
}: {
  changes: ReturnType<typeof sentChanges>;
  state?: ChangeSnapshot;
  refresh?: () => unknown;
  refused?: ReactNode;
  current?: ReactNode;
  allowRepeat?: boolean;
  afterLeave?: () => void;
  openingError?: string;
  readError?: string;
  fallback?: boolean;
}) {
  const retry = state?.phase === 'confirmed' ? changes.forms.retryRead(state) : undefined;
  useLayoutEffect(() => {
    if (!fallback && state?.home && (held(state) || retry)) return changes.represent(state);
  }, [changes, state, fallback, retry]);
  if (!state || state.phase === 'sending') return null;
  const { key, words, phase, reason } = state;
  if (phase === 'confirmed') {
    if (retry)
      return (
        <InlineAlert
          message={
            readError ??
            (changes.forms.readDenied(state)
              ? "Saved. Couldn't read the latest state. Check your access."
              : "Saved. Couldn't read the latest state.")
          }
          onRetry={() => void retry()}
        />
      );
    return state.opening === 'failed' ? (
      <InlineAlert
        message={openingError ?? 'Saved. Could not open it.'}
        onRetry={() => void changes.open(key)}
      />
    ) : null;
  }
  if (phase === 'refused')
    return refused ?? <InlineAlert message={reason ?? 'The change was refused.'} />;
  const checking = phase === 'checking';
  const repeat = state.repeatable && allowRepeat;
  const message = state.operation === 'conversation.submit';
  const back = !fallback && (message || (state.operation === 'task.steer' && !!state.context));
  return (
    <div
      role="alert"
      className="flex min-w-0 flex-col gap-2 rounded-ok border border-border p-3 text-sm text-fg"
    >
      {checking ? (
        <p>Checking…</p>
      ) : state.checkFailed ? (
        <p>
          {reason
            ? `Couldn't check just now: ${reason}`
            : "Couldn't check just now. Check your access and connection."}
        </p>
      ) : null}
      <p className="font-medium">We don't know if {words}.</p>
      {state.code === 'recovery_required' ? <p>Recovery required</p> : null}
      {message && refresh && state.looked && !checking && repeat ? (
        <p>Check the conversation above. If your message isn't there, send the same again.</p>
      ) : null}
      {current}
      {repeat ? (
        <p className="text-fg-muted">
          Send the same again won't do it twice. If the first one didn't arrive, it may be carried
          out now.
        </p>
      ) : null}
      <div className="flex flex-wrap gap-2">
        {refresh ? (
          <Button
            size="sm"
            variant="secondary"
            isDisabled={checking}
            onPress={() => void changes.look(key, refresh)}
          >
            Look again
          </Button>
        ) : null}
        {repeat ? (
          <Button
            size="sm"
            variant="secondary"
            isDisabled={checking}
            onPress={() => void changes.repeat(key)}
          >
            Send the same again
          </Button>
        ) : null}
        <Button
          size="sm"
          variant="secondary"
          isDisabled={checking}
          onPress={() => {
            if (changes.leave(state)) afterLeave?.();
          }}
        >
          {back ? 'Back to draft' : 'Leave it'}
        </Button>
      </div>
    </div>
  );
}

/** A row can leave the visible list before its command is known. The page still owns Leave. */
export function EarlierChanges({
  changes,
  home,
  forKey,
  refresh,
}: {
  changes: ReturnType<typeof sentChanges>;
  home: string;
  forKey?: string;
  refresh?: () => unknown;
}) {
  return changes
    .unshown(home)
    .filter((state) => !forKey || forKey === state.key)
    .map((state) => (
      <ChangeStatus
        key={state.requestId}
        changes={changes}
        state={state}
        fallback
        allowRepeat={false}
        refresh={refresh}
      />
    ));
}
