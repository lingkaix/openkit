import { type ReactNode, useContext, useLayoutEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { useStore } from 'zustand';
import { Button, InlineAlert } from '../primitives';
import { DialogDepth } from '../primitives/Dialog';
import { useSteerController } from '../primitives/steer-context';
import { threadPath } from '../screens/chat/data';
import type { Draft } from './drafts';
import { type ChangeSnapshot, held, needsNotice, type sentChanges } from './sent-change';

export function DraftNotice({ draft }: { draft: Draft }) {
  const steer = useSteerController();
  const state = useStore(draft.store, () => (draft.undo ? undefined : draft.takenBack));
  if (!state) return null;
  if (!state.repeatable && steer)
    return (
      <div role="status">
        Your note may still arrive. Change it to send a new one, or look again.{' '}
        <Button size="sm" variant="secondary" onPress={steer.look}>
          Look again
        </Button>
      </div>
    );
  const what =
    state.brief || state.operation === 'thread.create'
      ? 'request'
      : state.operation === 'task.steer'
        ? 'note'
        : 'message';
  return (
    <p role="status">
      Sending this unchanged repeats the same {what}. Any change makes it a new one.
    </p>
  );
}

/** Only a read may be labelled Look again. An exact repeat is a separate, explicit choice. */
export function ChangeStatus(
  props: Parameters<typeof Status>[0] & { sources?: readonly string[] | 'home' | 'reference' }
) {
  const { changes, state, fallback, sources } = props;
  // Standalone and borrowed controls own their exact source, not the
  // lending page. Grouped controls declare their wider selection.
  function sibling(other: ChangeSnapshot) {
    if (!state || other.id === state.id) return false;
    if (sources === 'home' || sources === 'reference')
      return (
        !!state.home &&
        other.home === state.home &&
        (sources === 'home' || state.reference === other.reference)
      );
    return sources ? sources.includes(other.key) : other.key === state.key;
  }
  return (
    <>
      {state && !fallback && (sources || changes.get(state.key) === state) ? (
        <EarlierChanges changes={changes} home={sibling} />
      ) : null}
      <Status {...props} />
    </>
  );
}

function Status({
  changes,
  state,
  refused,
  current,
  saved,
  allowRepeat = true,
  allowCheck = true,
  onInspect,
  afterLeave,
  openingError,
  readError,
  deniedReadError,
  fallback = false,
}: {
  changes: ReturnType<typeof sentChanges>;
  state?: ChangeSnapshot;
  refused?: ReactNode;
  current?: ReactNode;
  saved?: ReactNode;
  allowRepeat?: boolean;
  allowCheck?: boolean;
  /** Select supplementary details in this view. Result reads still belong to the change. */
  onInspect?: () => void;
  afterLeave?: () => void;
  openingError?: string;
  readError?: string;
  deniedReadError?: string;
  fallback?: boolean;
}) {
  const depth = useContext(DialogDepth);
  const [place] = useState(() => Symbol());
  const notice = state && needsNotice(state);
  useLayoutEffect(() => {
    if (notice && depth >= 0) return changes.represent(state, place, { depth, fallback });
  }, [changes, state, notice, place, fallback, depth]);
  if (
    depth < 0 ||
    !state ||
    state.phase === 'sending' ||
    (notice && !changes.shownHere(state, place))
  )
    return null;
  const { words, phase, reason } = state;
  const outsideBrief =
    fallback &&
    !allowCheck &&
    state.operation === 'thread.create' &&
    state.draftVersion !== undefined;
  if (phase === 'confirmed') {
    const message = state.denied
      ? (deniedReadError ?? "Saved. Couldn't read the latest state. Check your access.")
      : (readError ?? "Saved. Couldn't read the latest state.");
    return (
      <>
        {state.consequence ? <InlineAlert message={state.consequence} /> : null}
        {state.resurfaced && saved ? <p>{saved}</p> : null}
        {state.destination &&
        (state.resurfaced || state.consequence) &&
        (state.operation === 'goal.create' || state.operation === 'thread.create') ? (
          <Link
            className="underline"
            to={threadPath(
              state.destination.receivingWorkspaceId,
              state.destination.receivingThreadId
            )}
          >
            {state.operation === 'goal.create' ? 'Open Goal' : 'Open conversation'}
          </Link>
        ) : null}
        {state.awaitingRead ? (
          state.checkFailed ? (
            <InlineAlert message={message} onRetry={() => void changes.readAgain(state)} />
          ) : (
            <div role="status">
              Saved. Reading the latest state.{' '}
              <Button size="sm" variant="secondary" onPress={() => void changes.readAgain(state)}>
                Read again
              </Button>
            </div>
          )
        ) : !outsideBrief && (state.resurfaced || state.consequence) ? (
          <div role="status">
            {state.resurfaced ? 'The earlier change was saved. ' : null}
            <Button size="sm" variant="secondary" onPress={() => changes.dismiss(state)}>
              Dismiss
            </Button>
          </div>
        ) : null}
        {state.opening === 'failed' ? (
          <InlineAlert
            message={openingError ?? 'Saved. Could not open it.'}
            onRetry={() => void changes.open(state)}
          />
        ) : null}
      </>
    );
  }
  if (phase === 'refused')
    return refused ?? <InlineAlert message={reason ?? 'The change was refused.'} />;
  const checking = phase === 'checking';
  const repeat = state.repeatable && allowRepeat;
  const message = state.operation === 'conversation.submit';
  const back =
    !fallback &&
    (message || (state.operation === 'task.steer' && state.draftVersion !== undefined));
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
      {message && allowCheck && state.canCheck && state.looked && !checking && repeat ? (
        <p>Check the conversation above. If your message isn't there, send the same again.</p>
      ) : null}
      {state.draftVersion !== undefined ? (
        <p>
          {state.operation === 'thread.create' && state.brief
            ? 'If you change it and send again, you can get two tasks.'
            : 'If you change it and send again, both can arrive.'}
        </p>
      ) : state.risk === 'duplicate' ? (
        <p>If the first request arrives, another press could create two.</p>
      ) : state.risk === 'replace' ? (
        <p>The earlier change could still replace a newer one.</p>
      ) : null}
      {current}
      {repeat ? (
        <p className="text-fg-muted">
          Send the same again won't do it twice. If the first one didn't arrive, it may be carried
          out now.
        </p>
      ) : null}
      <div className="flex flex-wrap gap-2">
        {(allowCheck || outsideBrief) && state.canCheck ? (
          <Button
            size="sm"
            variant="secondary"
            isDisabled={checking}
            onPress={() => {
              onInspect?.();
              void changes.readAgain(state);
            }}
          >
            Look again
          </Button>
        ) : null}
        {repeat ? (
          <Button
            size="sm"
            variant="secondary"
            isDisabled={checking}
            onPress={() => void changes.repeat(state)}
          >
            Send the same again
          </Button>
        ) : null}
        {!outsideBrief ? (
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
        ) : null}
      </div>
    </div>
  );
}

/** A row can leave the visible list before its command is known. The page still owns Leave. */
export function EarlierChanges({
  changes,
  home,
  forKey,
  allowCheck,
  saved,
}: {
  changes: ReturnType<typeof sentChanges>;
  home: string | ((state: ChangeSnapshot) => boolean);
  forKey?: string;
  allowCheck?: boolean;
  saved?: (state: ChangeSnapshot) => ReactNode;
}) {
  const depth = useContext(DialogDepth);
  return changes
    .unshown(home, depth)
    .filter((state) => !forKey || forKey === state.key)
    .map((state) => (
      <Status
        key={state.id}
        changes={changes}
        state={state}
        fallback
        allowRepeat={false}
        allowCheck={allowCheck}
        saved={saved?.(state)}
      />
    ));
}

/** A late answer can lock a confirmation that was already open. Only bring
 * the notices that reserve this action into the confirmation. */
export function DialogHolds(
  props: {
    changes: ReturnType<typeof sentChanges>;
  } & ({ form: { key: string; by?: ChangeSnapshot } } | { states: readonly ChangeSnapshot[] })
) {
  const { changes } = props;
  const candidates =
    'states' in props
      ? props.states
      : changes.read().filter((s) => s.key === props.form.key || s === props.form.by);
  return candidates
    .filter((s) => held(s) || s.awaitingRead)
    .map((s) => <Status key={s.id} changes={changes} state={s} />);
}
