import { hashKey, useQueryClient } from '@tanstack/react-query';
import { type ReactNode, useCallback, useEffect, useMemo, useSyncExternalStore } from 'react';
import { useLocation, useParams } from 'react-router-dom';
import { ChangeStatus } from '../../../app/ChangeStatus';
import { useCoreClient } from '../../../app/core-client';
import { changeKey, held, threadHome, useSentChanges } from '../../../app/sent-change';
import {
  type SteerController,
  SteerControllerProvider,
  type SteerNote,
} from '../../../primitives/steer-context';
import {
  conversationViews,
  timelineResult,
  useConversationTargets,
  useCurrentWorkspaceId,
  useThreadDashboard,
} from '../data';
import { getDisplayedTimeline, subscribeDisplayedTimeline } from './displayed-timeline';
import { composerDraftKey } from './draft-undo';
import { composerLiveMode, steerReceiptsFromWindows } from './steer';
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
  const receipt = useCallback((itemId: string) => receipts.get(itemId) ?? null, [receipts]);
  const changes = useSentChanges(client);
  const draftKey = composerDraftKey(ownerId ?? '', threadId);
  const draft = changes.drafts.at(draftKey);
  const sent = changes.get(draftKey);
  const home = threadHome(ownerId ?? '', threadId);
  const snapshots = changes.read();
  useEffect(() => {
    for (const receipt of receipts.values()) {
      const row = snapshots.find((s) => s.home === home && s.requestId === receipt.requestId);
      changes.receipt(
        row?.key ?? draftKey,
        receipt.requestId,
        receipt.state,
        receipt.turnId,
        receipt.reason ?? undefined
      );
    }
  }, [receipts, changes, home, snapshots, draftKey]);
  async function submit(note: SteerNote, original?: string) {
    if (!ownerId || live?.mode !== 'steer' || live.turnId !== note.turnId) return false;
    const key = original ? changeKey('steer-retry', home, original) : draftKey;
    const current = !original || draft.requests.has(original);
    const result = await changes.send({
      key,
      home,
      operation: 'task.steer',
      result: timelineResult(ownerId, threadId),
      words: 'the Worker received your note',
      draft: current ? draft : undefined,
      targets: original && current ? [draftKey] : [],
      input: { workspaceId: ownerId, threadId, turnId: note.turnId, input: note.text },
      related: conversationViews(ownerId, threadId),
    });
    return result?.phase === 'confirmed';
  }
  const value: SteerController = {
    submit,
    retryFor: (original) => {
      const key = changeKey('steer-retry', home, original.requestId);
      const state = changes.get(key);
      const active = live?.mode === 'steer' && live.turnId === original.turnId;
      return {
        send:
          active && !held(state) && state?.phase !== 'confirmed'
            ? (note) => void submit(note, original.requestId)
            : undefined,
        status: state && <ChangeStatus changes={changes} state={state} allowRepeat={active} />,
      };
    },
    look() {
      if (!ownerId) return;
      // A historical receipt has no live send to refresh its timeline windows.
      for (const queryKey of conversationViews(ownerId, threadId))
        void queryClient.invalidateQueries({ queryKey });
    },
    pending: sent?.operation === 'task.steer' && sent.phase === 'sending',
    live,
    receipt,
  };
  return <SteerControllerProvider value={value}>{children}</SteerControllerProvider>;
}
