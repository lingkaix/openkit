import type { CoreClient } from '@openkit/core-client';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { ChangeStatus } from '../../app/ChangeStatus';
import { useCoreClient } from '../../app/core-client';
import { changeKey, held, threadHome, useSentChanges } from '../../app/sent-change';
import { ActionButton, InlineAlert } from '../../primitives';
import { chatKeys, navigationPages, type ThreadItem, useConversationNavigation } from './data';
/** Server window for one thread.read-state call. Larger loaded sets are chunked. */
export const READ_STATE_CHUNK = 200;

type WindowReadState = {
  scope: 'window';
  readItemIds: string[];
  unreadItemIds: string[];
};

/**
 * Read membership for the loaded completed messages.
 * Zero IDs issue no request. Each request carries at most READ_STATE_CHUNK ids.
 * Chunks are unioned in first-seen order. A legacy thread-scoped body is refused.
 */
export async function readThreadWindowState(
  client: CoreClient,
  workspaceId: string,
  threadId: string,
  itemIds: readonly string[]
): Promise<WindowReadState> {
  const readItemIds: string[] = [];
  const unreadItemIds: string[] = [];
  const seenRead = new Set<string>();
  const seenUnread = new Set<string>();
  for (let start = 0; start < itemIds.length; start += READ_STATE_CHUNK) {
    const chunk = itemIds.slice(start, start + READ_STATE_CHUNK);
    const page = await client.operations['thread.read-state']({
      workspaceId,
      threadId,
      itemIds: [...chunk],
    });
    if (page.scope !== 'window') throw new Error('thread.read-state returned a thread scope.');
    for (const id of page.readItemIds) {
      if (seenRead.has(id)) continue;
      seenRead.add(id);
      readItemIds.push(id);
    }
    for (const id of page.unreadItemIds) {
      if (seenUnread.has(id)) continue;
      seenUnread.add(id);
      unreadItemIds.push(id);
    }
  }
  return { scope: 'window', readItemIds, unreadItemIds };
}

/** Eligibility key shared by the receipt banner and the timeline unread marks. */
function readStateQueryKey(
  workspaceId: string | null,
  threadId: string,
  viewerUserId: string | null | undefined,
  items: readonly ThreadItem[]
) {
  const completedIds = items
    .filter(
      (item) =>
        item.status === 'completed' &&
        (item.type === 'assistant-message' || item.type === 'user-message')
    )
    .map((item) => item.id);
  return ['thread-read-state', workspaceId, threadId, viewerUserId, completedIds] as const;
}

/** One windowed read for the completed IDs already stored on the query key. */
function useWindowReadState(
  workspaceId: string | null,
  threadId: string,
  viewerUserId: string | null | undefined,
  items: readonly ThreadItem[],
  disabled: boolean
) {
  const client = useCoreClient();
  const queryKey = readStateQueryKey(workspaceId, threadId, viewerUserId, items);
  const itemIds = queryKey[4];
  return useQuery({
    queryKey,
    queryFn: () => readThreadWindowState(client, workspaceId!, threadId, itemIds),
    enabled: Boolean(workspaceId && viewerUserId && !disabled && itemIds.length > 0),
  });
}

/** Receipt unread set. Items before the catch-up anchor stay in the set. */
export function useThreadUnreadIds(
  workspaceId: string | null,
  threadId: string,
  viewerUserId: string | null | undefined,
  items: readonly ThreadItem[],
  disabled: boolean
) {
  const state = useWindowReadState(workspaceId, threadId, viewerUserId, items, disabled);
  const unreadIds = useMemo(
    () => new Set(state.isSuccess && !disabled ? state.data.unreadItemIds : []),
    [disabled, state.data, state.isSuccess]
  );
  return { unreadIds, readSuccess: state.isSuccess, readFailed: state.isError };
}

/** Display callbacks exist only beneath the current authenticated Thread receipt read. */
export const ReadReceiptContext = createContext<{
  markAll?: { run: () => void; pending: boolean };
  below: readonly string[];
  feedback?: ReactNode;
  unreadIds: ReadonlySet<string>;
  displayed?: (itemId: string) => void;
  trackBelow?: (id: string, belowView: boolean) => void;
} | null>(null);

/** Reads User-owned receipt state and batches actual displayed bodies without optimistic unread changes. */
export function ThreadReadReceipts({
  workspaceId,
  threadId,
  viewerUserId,
  items,
  disabled,
  covered,
  threadMenu,
  jumpEarlier,
  onMarkAll,
  children,
}: {
  workspaceId: string | null;
  threadId: string;
  viewerUserId: string | null | undefined;
  items: readonly ThreadItem[];
  disabled: boolean;
  covered?: boolean;
  threadMenu?: boolean;
  jumpEarlier?: () => void;
  onMarkAll?: () => void;
  children: ReactNode;
}) {
  const client = useCoreClient();
  const queryClient = useQueryClient();
  const queryPrefix = useMemo(
    () => ['thread-read-state', workspaceId, threadId, viewerUserId] as const,
    [workspaceId, threadId, viewerUserId]
  );
  // A new completed message requires a fresh eligibility read; streaming token changes do not.
  const state = useWindowReadState(workspaceId, threadId, viewerUserId, items, disabled);
  const navigation = useConversationNavigation(viewerUserId && !disabled ? workspaceId : null);
  const threadUnreadCount = navigation.isSuccess
    ? navigation.data?.find((row) => row.thread.id === threadId)?.unreadCount
    : undefined;
  const exactUnread = typeof threadUnreadCount === 'number' ? threadUnreadCount : null;
  const countLabel =
    exactUnread && exactUnread > 0
      ? exactUnread === 1
        ? '1 new reply'
        : `${exactUnread} new replies`
      : null;
  const pending = useRef(new Set<string>());
  const running = useRef(false);
  const failed = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const changes = useSentChanges(client);
  const key = changeKey('read', workspaceId, threadId);
  const all = changes.get(key);
  const refresh = useCallback(async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: queryPrefix }, { throwOnError: true }),
      queryClient.invalidateQueries(
        { queryKey: chatKeys.navigation(workspaceId!) },
        { throwOnError: true }
      ),
    ]);
  }, [queryClient, queryPrefix, workspaceId]);
  const [displayFailed, setDisplayFailed] = useState(false);
  const mutateAsync = useCallback(
    async ({ itemIds }: { itemIds: string[] }) => {
      try {
        await changes.markDisplayed(workspaceId!, threadId, itemIds);
        setDisplayFailed(false);
        void refresh().catch(() => {});
      } catch (error) {
        setDisplayFailed(true);
        throw error;
      }
    },
    [changes, workspaceId, threadId, refresh]
  );
  function markAll() {
    if (!workspaceId) return;
    void changes.send({
      operation: 'thread.mark-read',
      result: {
        current: (cache) => ({
          all: [
            navigationPages(workspaceId),
            ...cache
              .getQueryCache()
              .findAll({ queryKey: queryPrefix, type: 'active' })
              .map((q) => q.queryKey),
          ] as const,
        }),
      },
      home: threadHome(workspaceId, threadId),
      key,
      words: 'the messages were marked as read',
      input: { workspaceId, threadId },
      confirmed: () => {
        pending.current.clear();
        failed.current = false;
        setDisplayFailed(false);
        onMarkAll?.();
      },
    });
  }
  const flush = useCallback(
    async function flushDisplayed() {
      if (!mounted.current || running.current || failed.current || pending.current.size === 0)
        return;
      const itemIds = [...pending.current].slice(0, 200);
      running.current = true;
      try {
        await mutateAsync({ itemIds });
        for (const id of itemIds) pending.current.delete(id);
      } catch {
        // Keep only displayed identities for the visible Retry action; never substitute all unread Items.
        failed.current = true;
      } finally {
        running.current = false;
      }
      if (!failed.current) void flushDisplayed();
    },
    [mutateAsync]
  );
  const displayed = useCallback(
    (id: string) => {
      pending.current.add(id);
      queueMicrotask(() => void flush());
    },
    [flush]
  );
  const unreadIds = useMemo(
    () => new Set(state.isSuccess && !disabled ? state.data.unreadItemIds : []),
    [disabled, state.data, state.isSuccess]
  );
  // An unread body is not a jump target until its observer places it below the view.
  const [belowView, setBelowView] = useState<ReadonlySet<string>>(new Set());
  const track = useCallback((id: string, isBelow: boolean) => {
    setBelowView((previous) => {
      if (previous.has(id) === isBelow) return previous;
      const next = new Set(previous);
      if (isBelow) next.add(id);
      else next.delete(id);
      return next;
    });
  }, []);
  const canMark =
    viewerUserId &&
    !disabled &&
    (unreadIds.size > 0 || countLabel || (!threadMenu && exactUnread == null));
  const below = belowView.size
    ? items
        .filter((item) => belowView.has(item.id) && unreadIds.has(item.id))
        .map((item) => item.id)
    : [];
  function notice(kind: 'read' | 'save', message: string, retry: () => void) {
    if (!threadMenu) return <InlineAlert message={message} onRetry={retry} />;
    const id = `receipt-${threadId}-${kind}`;
    return (
      <div role="alert" className="flex items-center gap-1 text-sm text-fg-muted">
        <span id={id}>{message}</span>
        <ActionButton isQuiet size="sm" aria-describedby={id} onPress={retry}>
          Try again
        </ActionButton>
      </div>
    );
  }
  const feedback =
    viewerUserId && !disabled && (state.isError || displayFailed || all) ? (
      <>
        {state.isError
          ? notice('read', 'Read state is unavailable.', () => void state.refetch())
          : null}
        <ChangeStatus
          changes={changes}
          state={all}
          current={<p>{countLabel ?? 'No new replies shown.'}</p>}
        />
        {displayFailed
          ? notice('save', 'Read state was not saved.', () => {
              failed.current = false;
              if (pending.current.size > 0) void flush();
            })
          : null}
      </>
    ) : null;
  return (
    <ReadReceiptContext.Provider
      value={{
        unreadIds,
        displayed: covered ? undefined : displayed,
        below,
        feedback: threadMenu ? feedback : null,
        trackBelow: threadMenu ? track : undefined,
        markAll: canMark ? { run: markAll, pending: held(all) } : undefined,
      }}
    >
      {!threadMenu ? feedback : null}
      {!threadMenu && canMark ? (
        <div data-read-dock="bar" className="flex items-center justify-start gap-2">
          <ActionButton
            isQuiet
            size="sm"
            className="self-start"
            isDisabled={held(all)}
            onPress={markAll}
          >
            Mark read
          </ActionButton>
          {countLabel && jumpEarlier ? (
            <ActionButton isQuiet size="sm" onPress={jumpEarlier}>
              {countLabel}
            </ActionButton>
          ) : countLabel ? (
            <p className="text-xs text-fg-muted">{countLabel}</p>
          ) : null}
          {navigation.isSuccess && exactUnread == null ? (
            <span
              aria-hidden
              data-unread="unknown"
              className="inline-block size-1.5 rounded-full bg-fg-muted"
            />
          ) : null}
        </div>
      ) : null}
      {children}
    </ReadReceiptContext.Provider>
  );
}

/** Observes the message body itself; hidden documents and offscreen or merely prefetched content cannot advance a receipt. */
export function useDisplayedMessageBody(itemId: string) {
  const receipt = useContext(ReadReceiptContext);
  const body = useRef<HTMLDivElement>(null);
  const eligible = receipt?.unreadIds.has(itemId) ?? false;
  const displayed = receipt?.displayed;
  const trackBelow = receipt?.trackBelow;
  useEffect(() => {
    const element = body.current;
    if (!element || !eligible || !displayed || typeof IntersectionObserver === 'undefined') return;
    let observed = false;
    const observer = new IntersectionObserver((entries) => {
      if (observed || document.visibilityState !== 'visible') return;
      const entry = entries.findLast((candidate) => candidate.target === element);
      if (!entry) return;
      const visible = entry.isIntersecting && entry.intersectionRatio > 0;
      if (trackBelow) {
        const scroller = element.closest('[data-timeline-scroll]');
        trackBelow(
          itemId,
          !visible &&
            entry.boundingClientRect.top >=
              (scroller?.getBoundingClientRect().bottom ?? window.innerHeight)
        );
      }
      if (!visible) return;
      observed = true;
      observer.disconnect();
      displayed(itemId);
    });
    const refreshVisibleBody = () => {
      if (!observed && document.visibilityState === 'visible') {
        observer.disconnect();
        observer.observe(element);
      }
    };
    observer.observe(element);
    document.addEventListener('visibilitychange', refreshVisibleBody);
    return () => {
      observed = true;
      observer.disconnect();
      trackBelow?.(itemId, false);
      document.removeEventListener('visibilitychange', refreshVisibleBody);
    };
  }, [displayed, eligible, itemId, trackBelow]);
  return body;
}
