import type { AttentionListRow } from '@openkit/app-api-schemas';
import type { TurnOutcomeNotificationEvent } from '@openkit/protocol';
import { useEffect, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { useOptionalCoreClient } from '../../../app/core-client';
import { useNotifyOnCompletion } from '../../../app/notification-prefs';
import { usePersistentNavigation } from '../../../app/persistent-nav';
import { toastQueue } from '../../../primitives/Toast';
import { useCurrentWorkspaceId } from '../../chat/data';
import { watchPageVisibility } from '../../chat/stream-visibility';
import { useHumanAttention } from '../../workspace/data';
import { useThreadAudience } from './audience';
import { isDeniedRead } from './degraded';
import { viewingThreadId } from './navigation-state';
import { timelineNotices } from './notices';
import { attentionRefFromRow, hrefOf, resolve } from './resolve';
import { claimCrossTabToast } from './toast-broadcast';
import {
  armToastLifetime,
  clearAllToastLifetimes,
  clearToastLifetime,
  pauseToastLifetime,
} from './toast-lifetime';
import {
  attentionAgeLabel,
  attentionObjectId,
  classifyAttentionEvent,
  dismissToast,
  getToastSession,
  type PolicyRow,
  type PolicyToast,
  publishToastSession,
  resetToastPolicy,
  stepToastPolicy,
  subscribeToastSession,
} from './toast-policy';

/**
 * Toasts from successive attention reads and the Workspace Turn-outcome stream.
 * A failure toast requires origin.viewerWaitsOn === true (falling back to viewerStartedRun).
 * Null, false, and a missing origin stay in Needs you.
 * An attention row never becomes a handoff toast. That toast comes only from
 * the admitted confirm or selection response in this tab.
 */
export function TimelineToasts() {
  const client = useOptionalCoreClient();
  const workspaceId = useCurrentWorkspaceId();
  const attention = useHumanAttention(workspaceId);
  const [notifyOnCompletion] = useNotifyOnCompletion();
  // A thread name is only needed once a row exists.
  const audience = useThreadAudience((attention.data?.length ?? 0) > 0 ? [workspaceId] : []);
  const phone = !usePersistentNavigation();
  const location = useLocation();
  const navigate = useNavigate();
  const audienceRef = useRef(audience);
  audienceRef.current = audience;
  const shown = useRef(new Map<string, { key: string; message: string }>());
  const [focused, setFocused] = useState(
    () => document.visibilityState === 'visible' && document.hasFocus()
  );
  const [dialogOpen, setDialogOpen] = useState(false);
  const deniedReset = useRef(false);
  const [outcomeRows, setOutcomeRows] = useState<readonly TurnOutcomeNotificationEvent[]>([]);
  const [streamDenied, setStreamDenied] = useState(false);
  const [pageHidden, setPageHidden] = useState(() => document.visibilityState === 'hidden');
  const lastCursor = useRef<number | undefined>(undefined);
  const notifyOnCompletionRef = useRef(notifyOnCompletion);
  notifyOnCompletionRef.current = notifyOnCompletion;

  useEffect(() => {
    return subscribeToastSession(() => {
      for (const entry of shown.current.values()) clearToastLifetime(entry.key);
      shown.current.clear();
      clearAllToastLifetimes();
      toastQueue.clear();
      // No setState here. Sign-out removes Workspace discovery before the
      // admission reset notifies, and a render in that gap refetches it.
    });
  }, []);

  useEffect(() => {
    const update = () => setFocused(document.visibilityState === 'visible' && document.hasFocus());
    document.addEventListener('visibilitychange', update);
    window.addEventListener('focus', update);
    window.addEventListener('blur', update);
    return () => {
      document.removeEventListener('visibilitychange', update);
      window.removeEventListener('focus', update);
      window.removeEventListener('blur', update);
    };
  }, []);

  // A sheet in the URL is handled below. Other dialogs move focus when they open.
  // A document-wide mutation observer reran a query on every editor update and
  // stalled the notebook publish behind SQLite's busy timeout.
  useEffect(() => {
    const update = () => {
      const open = document.querySelector('[role="dialog"]') != null;
      setDialogOpen((current) => (current === open ? current : open));
    };
    update();
    document.addEventListener('focusin', update);
    document.addEventListener('focusout', update);
    return () => {
      document.removeEventListener('focusin', update);
      document.removeEventListener('focusout', update);
    };
  }, []);

  useEffect(
    () =>
      watchPageVisibility({
        onHide: () => setPageHidden(true),
        onShow: () => setPageHidden(false),
      }),
    []
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: another Workspace or session starts anew
  useEffect(() => {
    setOutcomeRows([]);
    lastCursor.current = undefined;
  }, [client, workspaceId]);

  // Over HTTP/1.1 a browser gives all tabs together six connections to one server, so a hidden tab
  // keeps none. It shows no toast either, and reads what it missed when it is shown again.
  useEffect(() => {
    setStreamDenied(false);
    if (!workspaceId || !client || pageHidden) return;
    if (typeof client.core?.subscribeWorkspaceTurnOutcomes !== 'function') return;

    const controller = new AbortController();
    let cancelled = false;

    void (async () => {
      try {
        for await (const frame of client.core.subscribeWorkspaceTurnOutcomes({
          workspaceId,
          since: lastCursor.current,
          signal: controller.signal,
        })) {
          if (cancelled) return;
          lastCursor.current = frame.cursor;
          if (frame.type !== 'turn-outcome') continue;
          if (frame.outcome === 'completed' && !notifyOnCompletionRef.current) continue;
          setOutcomeRows((current) => {
            if (current.some((item) => item.turnId === frame.turnId)) return current;
            const next = [...current, frame];
            return next.length > 50 ? next.slice(next.length - 50) : next;
          });
        }
      } catch (error) {
        if (cancelled || controller.signal.aborted) return;
        if (isDeniedRead(error)) {
          setStreamDenied(true);
          setOutcomeRows([]);
          resetToastPolicy();
        }
      }
    })();

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [client, workspaceId, pageHidden]);

  const sheetOpen = ['decision', 'steps', 'inspect'].some((key) =>
    new URLSearchParams(location.search).has(key)
  );
  const denied = isDeniedRead(attention.error) || streamDenied;
  const admission = (attention.data ?? [])
    .map((row) => {
      const threadId =
        row.threadId ??
        ('threadId' in row.source && typeof row.source.threadId === 'string'
          ? row.source.threadId
          : '');
      const source = threadId ? audience.sourceFor(threadId) : null;
      return `${threadId}:${source?.status ?? 'none'}`;
    })
    .join('|');

  useEffect(() => {
    if (!denied) {
      deniedReset.current = false;
      return;
    }
    if (deniedReset.current) return;
    deniedReset.current = true;
    resetToastPolicy();
  }, [denied]);

  // A denied navigation refetch keeps the attention payload and is not pending.
  // biome-ignore lint/correctness/useExhaustiveDependencies: admission is that audience change, so a visible toast can close
  useEffect(() => {
    if (denied || (attention.data === undefined && outcomeRows.length === 0) || audience.pending)
      return;
    const viewing = viewingThreadId(location.pathname);
    const attentionRows = (attention.data ?? []).map((row) => policyRow(row, audienceRef.current));
    const streamByObjectId = new Map<string, PolicyRow>();
    for (const event of outcomeRows) {
      if (event.outcome === 'completed' && !notifyOnCompletion) continue;
      const objectId =
        event.outcome === 'failed'
          ? `turn-failure:${event.turnId}`
          : `turn-completion:${event.turnId}`;
      streamByObjectId.set(objectId, {
        id: objectId,
        objectId,
        blocking: false,
        threadId: event.threadId,
        threadName: event.threadName?.trim() || timelineNotices.untitledConversation,
        audience: 'open',
        event: event.outcome === 'failed' ? 'failure' : 'completion',
        title: event.summary ? `${event.title} — ${event.summary}` : event.title,
        ageLabel: 'now',
        href: `/w/${encodeURIComponent(event.workspaceId)}/t/${encodeURIComponent(event.threadId)}`,
        viewerWaitsOn: true,
        live: true,
      });
    }
    const rows: PolicyRow[] = [];
    for (const row of attentionRows) {
      if (streamByObjectId.has(row.objectId)) {
        streamByObjectId.delete(row.objectId);
        rows.push({ ...row, live: true });
      } else {
        rows.push(row);
      }
    }
    for (const streamRow of streamByObjectId.values()) {
      rows.push(streamRow);
    }
    const step = stepToastPolicy(getToastSession(), {
      now: Date.now(),
      phone,
      focused,
      sheetOrDialogOpen: sheetOpen || dialogOpen,
      viewingThreadId: viewing,
      attentionLoaded: attention.data !== undefined,
      rows,
      claimObject: (objectId) =>
        objectId.startsWith('turn-failure:') || objectId.startsWith('turn-completion:')
          ? claimCrossTabToast(objectId)
          : true,
    });
    publishToastSession(step.session);
    syncVisibleToasts(step.session.visible, (href) => navigate(href), shown.current);
  }, [
    admission,
    attention.data,
    audience.pending,
    denied,
    dialogOpen,
    focused,
    location.pathname,
    navigate,
    notifyOnCompletion,
    outcomeRows,
    phone,
    sheetOpen,
  ]);

  return null;
}

function policyRow(
  row: AttentionListRow,
  audience: ReturnType<typeof useThreadAudience>
): PolicyRow {
  const threadId =
    row.threadId ??
    ('threadId' in row.source && typeof row.source.threadId === 'string'
      ? row.source.threadId
      : null);
  const source = threadId ? audience.sourceFor(threadId) : null;
  const open = !threadId || source?.status === 'open';
  const threads =
    threadId && source?.status === 'open'
      ? new Map([[threadId, { activity: source.activity, name: source.name }]])
      : undefined;
  const resolved = resolve(attentionRefFromRow(row), threads ? { threads } : {});
  const viewerWaitsOn =
    row.origin?.viewerWaitsOn !== undefined && row.origin.viewerWaitsOn !== null
      ? row.origin.viewerWaitsOn === true
      : row.origin?.viewerStartedRun === true;
  const viewerCaused = row.origin?.viewerCausedHandoff === true;
  const event = open ? classifyAttentionEvent(row, { viewerWaitsOn, viewerCaused }) : 'ignore';
  const rowTurnId =
    row.turnId ??
    ('turnId' in row.source && typeof row.source.turnId === 'string' ? row.source.turnId : null);
  // Canonical objectId shared with the Turn-outcome stream so one failed Turn toasts at most once
  // regardless of whether the stream event or the attention row arrives first (B-3).
  const objectId =
    event === 'failure' && rowTurnId ? `turn-failure:${rowTurnId}` : attentionObjectId(row);
  return {
    id: row.id,
    objectId,
    blocking: row.blocking === true,
    threadId,
    threadName:
      source?.status === 'open'
        ? source.name?.trim() || timelineNotices.untitledConversation
        : null,
    audience: !threadId
      ? 'open'
      : source?.status === 'open'
        ? 'open'
        : source?.status === 'denied'
          ? 'denied'
          : 'unknown',
    event,
    title: row.title,
    ageLabel: attentionAgeLabel(row.ageSeconds),
    href: hrefOf(resolved),
    viewerWaitsOn,
    viewerCaused,
  };
}

function syncVisibleToasts(
  visible: readonly PolicyToast[],
  open: (href: string) => void,
  shown: Map<string, { key: string; message: string }>
) {
  const ids = new Set(visible.map((toast) => toast.id));
  for (const [id, entry] of shown) {
    if (ids.has(id)) continue;
    clearToastLifetime(entry.key);
    toastQueue.close(entry.key);
    shown.delete(id);
  }
  for (const toast of visible) {
    const previous = shown.get(toast.id);
    if (previous?.message === toast.message) continue;
    if (previous) {
      clearToastLifetime(previous.key);
      toastQueue.close(previous.key);
      shown.delete(toast.id);
    }
    let key = '';
    key = toastQueue.add({
      message: toast.message,
      actionLabel: timelineNotices.view,
      onAction: () => open(toast.href),
      onPause: toast.lifetimeMs ? (paused) => pauseToastLifetime(key, paused) : undefined,
      onDismiss: () => {
        clearToastLifetime(key);
        shown.delete(toast.id);
        publishToastSession(dismissToast(getToastSession(), toast.id));
      },
    });
    shown.set(toast.id, { key, message: toast.message });
    if (toast.lifetimeMs) {
      armToastLifetime(key, toast.lifetimeMs, (queueKey) => {
        toastQueue.close(queueKey);
        shown.delete(toast.id);
        publishToastSession(dismissToast(getToastSession(), toast.id));
      });
    }
  }
}
