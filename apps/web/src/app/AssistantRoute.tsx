import { useInfiniteQuery } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { EmptyState, InlineAlert } from '../primitives';
import {
  callerQuickChatWorkspace,
  conversationNavigationQuery,
  threadPath,
  threadRouteState,
  useWorkspaceSummaries,
  useWorkspaces,
} from '../screens/chat/data';
import { ChangeStatus } from './ChangeStatus';
import { useCoreClient } from './core-client';
import { changeKey, useSentChanges } from './sent-change';

/**
 * `/assistant`: the Personal Assistant (DESIGN.md §3.1).
 *
 * It is the private Assistant Timeline of the caller's personal Workspace: the owned, actively
 * joined `personal` row of `workspace.list`. The documented `thread.create` opener (name
 * `Assistant`) returns that exact Timeline, or creates the first empty Thread; it submits no
 * message and starts no Turn. The route then replaces itself with that Thread's route.
 */
export function AssistantRoute() {
  const workspaces = useWorkspaces();
  const summaries = useWorkspaceSummaries();
  const personal = callerQuickChatWorkspace(summaries.data);
  if (workspaces.isError) {
    return (
      <div className="px-4 py-6">
        <InlineAlert
          message="Couldn't open Personal Assistant."
          onRetry={() => void workspaces.refetch()}
        />
      </div>
    );
  }
  if (workspaces.isSuccess && summaries.isSuccess && !personal) {
    return (
      <EmptyState
        icon="chat"
        title="Personal Assistant"
        hint="Your account has no personal Workspace yet."
      />
    );
  }
  return personal ? <AssistantOpening key={personal.id} personalId={personal.id} /> : <Opening />;
}

function AssistantOpening({ personalId }: { personalId: string }) {
  const client = useCoreClient();
  const navigate = useNavigate();
  const { search, hash } = useLocation();
  // The personal tree can be collapsed. Register its read without starting a second poll.
  const navigation = conversationNavigationQuery(client, personalId);
  useInfiniteQuery({ ...navigation, enabled: false });
  const changes = useSentChanges(client);
  const visit = useId();
  const reference = changeKey('assistant', personalId);
  // Rejoin an unanswered opener. A confirmed destination belongs only to the visit that asked.
  const [key] = useState(
    () =>
      changes
        .read()
        .findLast(
          (s) =>
            s.operation === 'thread.create' && s.reference === reference && s.phase !== 'confirmed'
        )?.key ?? changeKey(reference, visit)
  );
  const state = changes.get(key);
  const opened = useRef<string | null>(null);
  function open() {
    void changes.send({
      key,
      reference,
      operation: 'thread.create',
      words: 'the Personal Assistant opened',
      input: { workspaceId: personalId, name: 'Assistant' },
      result: navigation.queryKey,
    });
  }
  // biome-ignore lint/correctness/useExhaustiveDependencies: open once per visit to the route
  useEffect(() => {
    opened.current = key;
    if (!changes.get(key)) open();
  }, [key, changes]);
  // Only the route that is open now can consume a confirmed destination.
  useEffect(() => {
    if (
      !state?.destination ||
      !state.completionId ||
      state.awaitingRead ||
      changes.get(key) !== state
    )
      return;
    const { receivingWorkspaceId, receivingThreadId } = state.destination;
    changes.dismiss(state);
    navigate(threadPath(receivingWorkspaceId, receivingThreadId) + search + hash, {
      replace: true,
      state: threadRouteState('chat'),
    });
  }, [changes, key, state, navigate, search, hash]);
  if (
    state &&
    state.phase !== 'sending' &&
    (state.phase !== 'confirmed' || state.awaitingRead || state.resurfaced)
  )
    return (
      <ChangeStatus
        changes={changes}
        state={state}
        allowCheck={false}
        readError="The conversation was created, but couldn't be loaded yet."
        deniedReadError="The conversation was created, but couldn't be loaded yet. Check your access."
        refused={<InlineAlert message="Couldn't open Personal Assistant." onRetry={open} />}
      />
    );
  if (opened.current === key && !state)
    return <InlineAlert message="Personal Assistant is closed." onRetry={open} />;
  return <Opening />;
}

function Opening() {
  return (
    <p role="status" className="px-4 py-6 text-sm text-fg-muted">
      Opening Personal Assistant…
    </p>
  );
}
