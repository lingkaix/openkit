import { hashKey, useMutation, useQueryClient } from '@tanstack/react-query';
import { type ReactNode, useCallback, useMemo, useSyncExternalStore } from 'react';
import { useLocation, useParams } from 'react-router-dom';
import { useCoreClient } from '../../../app/core-client';
import { operationFailure } from '../../../app/operation-failure';
import {
  type SteerController,
  SteerControllerProvider,
  type SteerReplay,
} from '../../../primitives/steer-context';
import {
  chatKeys,
  useConversationTargets,
  useCurrentWorkspaceId,
  useThreadDashboard,
} from '../data';
import { getDisplayedTimeline, subscribeDisplayedTimeline } from './displayed-timeline';
import {
  composerLiveMode,
  receiptCoversRequest,
  type SteerFailureView,
  steerReceiptsFromWindows,
} from './steer';
import { timelineReadAvailable, useTimelineWindow } from './use-timeline-window';
import { anchorFromSearch, timelineKey } from './window';

/**
 * Supplies steer mode and receipt state for the open thread.
 * The screen and stream stay untouched while another lane edits them.
 */
export function SteerProvider({ mode, children }: { mode: 'chat' | 'task'; children: ReactNode }) {
  const { workspaceId: routeWorkspaceId = '', threadId = '' } = useParams();
  const location = useLocation();
  const client = useCoreClient();
  const queryClient = useQueryClient();
  const ownerId = useCurrentWorkspaceId(routeWorkspaceId);
  const dashboard = useThreadDashboard(ownerId, threadId, Boolean(ownerId), true);
  const targets = useConversationTargets(ownerId, threadId);
  const timelineOn = timelineReadAvailable(client);
  const runningTurn = dashboard.data?.turns.findLast((turn) => turn.status === 'running') ?? null;
  const waiting = dashboard.data?.turns.some((turn) => turn.status === 'pending') ?? false;
  const anchor = anchorFromSearch(location.search);
  const key = timelineKey(routeWorkspaceId, threadId, anchor);
  const keyHash = hashKey(key);
  const timeline = useTimelineWindow({
    workspaceId: ownerId,
    threadId,
    anchor,
    enabled: timelineOn && Boolean(ownerId),
    running: Boolean(runningTurn),
    pending: waiting && !runningTurn,
  });
  // The mounted stream owns the window, including an implicit catch-up opening.
  const displayed = useSyncExternalStore(
    subscribeDisplayedTimeline,
    getDisplayedTimeline,
    () => null
  );
  const streamOwnsWindow =
    displayed !== null &&
    displayed.threadId === threadId &&
    (displayed.workspaceId === routeWorkspaceId ||
      (ownerId !== '' && displayed.workspaceId === ownerId));
  // No stream is mounted. Follow the URL's exact key, not every cached anchor.
  const rendered = useSyncExternalStore(
    useCallback(
      (onChange: () => void) =>
        queryClient.getQueryCache().subscribe((event) => {
          if (event.type !== 'added' && event.type !== 'updated' && event.type !== 'removed') {
            return;
          }
          if (event.query.queryHash === keyHash) onChange();
        }),
      [keyHash, queryClient]
    ),
    () => queryClient.getQueryData(key) ?? null,
    () => null
  );
  const current =
    streamOwnsWindow && displayed ? displayed.data : (rendered ?? timeline.data ?? null);
  const receipts = useMemo(() => steerReceiptsFromWindows(current ? [current] : []), [current]);
  const live = composerLiveMode({
    task: mode === 'task',
    runningTurnId: runningTurn?.id ?? null,
    targets: targets.data?.targets,
  });
  const mutation = useMutation({
    mutationKey: ['task', 'steer', ownerId, threadId] as const,
    mutationFn: async (replay: SteerReplay & { checking?: boolean }) => {
      if (!ownerId) throw new Error('Workspace is unavailable.');
      return client.operations['task.steer']({
        workspaceId: ownerId,
        threadId,
        turnId: replay.turnId,
        requestId: replay.requestId,
        input: replay.text,
      });
    },
    onSettled: () => {
      if (!ownerId) return;
      void queryClient.invalidateQueries({
        queryKey: timelineKey(ownerId, threadId),
      });
      void queryClient.invalidateQueries({ queryKey: chatKeys.items(ownerId, threadId) });
      void queryClient.invalidateQueries({ queryKey: chatKeys.dashboard(ownerId, threadId) });
    },
  });
  const recorded = receiptCoversRequest(receipts, mutation.variables?.requestId);
  const outcome = mutation.isError ? operationFailure(mutation.error) : null;
  const failure: SteerFailureView | null =
    mutation.isError && mutation.variables && !recorded
      ? {
          kind:
            outcome?.kind === 'refused' && !mutation.variables.checking
              ? 'not-delivered'
              : 'unknown',
          reason: outcome?.kind === 'refused' ? outcome.reason : null,
          replay: mutation.variables,
        }
      : null;
  const submit = useCallback(
    (replay: SteerReplay) => {
      if (mutation.isPending) return Promise.reject(new Error('A steer attempt is already open.'));
      return mutation.mutateAsync(replay);
    },
    [mutation.isPending, mutation.mutateAsync]
  );
  const replay = useCallback(
    (target: SteerReplay) => {
      if (mutation.isPending) return;
      mutation.mutate({
        ...target,
        checking: failure?.kind === 'unknown' && failure.replay.requestId === target.requestId,
      });
    },
    [failure, mutation.isPending, mutation.mutate]
  );
  const receipt = useCallback((itemId: string) => receipts.get(itemId) ?? null, [receipts]);
  const value: SteerController = {
    live,
    pending: (mutation.isPending || mutation.isSuccess) && !recorded,
    failure,
    submit,
    replay,
    receipt,
  };
  return <SteerControllerProvider value={value}>{children}</SteerControllerProvider>;
}
