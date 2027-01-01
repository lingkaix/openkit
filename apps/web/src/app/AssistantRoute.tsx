import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { EmptyState, InlineAlert } from '../primitives';
import {
  callerQuickChatWorkspace,
  chatKeys,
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
  const client = useCoreClient();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const { search, hash } = useLocation();
  const workspaces = useWorkspaces();
  const summaries = useWorkspaceSummaries();
  const personal = callerQuickChatWorkspace(summaries.data);
  const personalId = personal?.id ?? null;
  const changes = useSentChanges(client);
  const key = changeKey('assistant', personalId);
  const state = changes.get(key);
  const opened = useRef<string | null>(null);
  function open() {
    if (!personalId) return;
    void changes.send({
      key,
      operation: 'thread.create',
      words: 'the Personal Assistant opened',
      input: { workspaceId: personalId, name: 'Assistant' },
      confirmed: () => {
        void queryClient.invalidateQueries({ queryKey: chatKeys.threads(personalId) });
      },
    });
  }
  // biome-ignore lint/correctness/useExhaustiveDependencies: open once per visit to the route
  useEffect(() => {
    if (!personalId) return;
    opened.current = key;
    if (!changes.get(key)) open();
  }, [personalId, key, changes]);
  // Only the route that is open now can consume a confirmed destination.
  useEffect(() => {
    if (!state?.destination || changes.get(key) !== state) return;
    const { receivingWorkspaceId, receivingThreadId } = state.destination;
    changes.dismiss(key);
    navigate(threadPath(receivingWorkspaceId, receivingThreadId) + search + hash, {
      replace: true,
      state: threadRouteState('chat'),
    });
  }, [changes, key, state, navigate, search, hash]);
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
  if (state && state.phase !== 'sending' && state.phase !== 'confirmed')
    return (
      <ChangeStatus
        changes={changes}
        state={state}
        refused={<InlineAlert message="Couldn't open Personal Assistant." onRetry={open} />}
      />
    );
  if (opened.current === key && !state)
    return <InlineAlert message="Personal Assistant is closed." onRetry={open} />;
  if (workspaces.isSuccess && summaries.isSuccess && !personal) {
    return (
      <EmptyState
        icon="chat"
        title="Personal Assistant"
        hint="Your account has no personal Workspace yet."
      />
    );
  }
  return (
    <p role="status" className="px-4 py-6 text-sm text-fg-muted">
      Opening Personal Assistant…
    </p>
  );
}
