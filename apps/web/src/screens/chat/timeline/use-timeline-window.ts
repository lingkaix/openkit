import type {
  ThreadTimelineResponse,
  TimelineItem,
  TimelineRunEntry,
} from '@openkit/app-api-schemas';
import { ApiCallError, type CoreClient } from '@openkit/core-client';
import {
  type QueryClient,
  useMutation,
  useQueries,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useCoreClient } from '../../../app/core-client';
import { accountGeneration } from '../../account/generation';
import type { ThreadItem } from '../data';
import {
  absorbEdge,
  absorbItemEdge,
  absorbPoll,
  completeDetails,
  cursorInput,
  type HeldItems,
  type HeldTimeline,
  holdFromResponse,
  holdItems,
  level2Input,
  mergeItemPage,
  type NarrativePreview,
  openingInput,
  retainWindowWhileAnchorLoads,
  TEXT_RENDER_INTERVAL_MS,
  type TimelineAnchorRequest,
  timelineKey,
  windowPollMs,
} from './window';

function withDigest(
  held: HeldTimeline,
  page: Pick<ThreadTimelineResponse, 'digest' | 'earlierUnread'>
) {
  return {
    ...held,
    digest: page.digest,
    earlierUnread: page.earlierUnread,
    requestUnavailable: undefined,
  };
}

function keepsCurrentView(anchor: TimelineAnchorRequest): boolean {
  return (
    anchor.kind === 'approval-request' ||
    anchor.kind === 'user-input-request' ||
    anchor.kind === 'item'
  );
}

function admissionKey(workspaceId: string, threadId: string) {
  return ['thread-timeline-admission', workspaceId, threadId] as const;
}

function isThreadRead(anchor: TimelineAnchorRequest): boolean {
  return anchor.kind === 'latest' || anchor.kind === 'catch-up' || anchor.kind === 'turn';
}

function refusesThread(error: unknown): boolean {
  return (
    error instanceof ApiCallError &&
    (error.status === 401 || error.status === 403 || error.status === 404)
  );
}

/** A stored success is not current admission. Ask the Thread again before keeping a view. */
async function admitCurrentThread(
  client: CoreClient,
  queryClient: QueryClient,
  workspaceId: string,
  threadId: string,
  signal: AbortSignal
): Promise<boolean> {
  try {
    await client.operations['thread.timeline'](
      openingInput(workspaceId, threadId, { kind: 'latest' })
    );
    if (!signal.aborted)
      queryClient.setQueryData(admissionKey(workspaceId, threadId), { admitted: true });
    return true;
  } catch (error) {
    if (!signal.aborted && refusesThread(error)) {
      queryClient.setQueryData(admissionKey(workspaceId, threadId), null);
    }
    return false;
  }
}

/** The real client exposes the window read. Test doubles that omit it keep today's item path. */
export function timelineReadAvailable(client: CoreClient): boolean {
  return typeof client.operations['thread.timeline'] === 'function';
}

/**
 * Level-1 window for one thread.
 * Idle polls every 15s, a running or waiting run every 5s, and a hidden tab not at all.
 * `thread.items` stays the live-run fold (TW0); this read is the history window.
 */
export function useTimelineWindow(options: {
  workspaceId: string | null;
  threadId: string;
  anchor: TimelineAnchorRequest;
  enabled: boolean;
  running: boolean;
  pending: boolean;
}) {
  const client = useCoreClient();
  const queryClient = useQueryClient();
  const workspaceId = options.workspaceId ?? '';
  const { threadId, anchor, enabled, running, pending } = options;
  const key = timelineKey(workspaceId, threadId, anchor);
  const [visible, setVisible] = useState(
    () => typeof document === 'undefined' || document.visibilityState !== 'hidden'
  );
  const hiddenOnce = useRef(false);
  const precedingRef = useRef<HeldTimeline | null>(null);
  const scope = `${workspaceId}\0${threadId}`;
  const scopeRef = useRef(scope);
  if (scopeRef.current !== scope) {
    scopeRef.current = scope;
    precedingRef.current = null;
  }
  useEffect(() => {
    const onChange = () => setVisible(document.visibilityState !== 'hidden');
    document.addEventListener('visibilitychange', onChange);
    return () => document.removeEventListener('visibilitychange', onChange);
  }, []);
  useEffect(() => {
    if (!visible) {
      hiddenOnce.current = true;
      return;
    }
    if (!hiddenOnce.current || !enabled) return;
    hiddenOnce.current = false;
    void queryClient.invalidateQueries({ queryKey: key });
  }, [enabled, key, queryClient, visible]);
  const query = useQuery({
    queryKey: key,
    enabled: enabled && Boolean(options.workspaceId),
    queryFn: async ({ signal }) => {
      try {
        const fresh = await client.operations['thread.timeline'](
          openingInput(workspaceId, threadId, anchor)
        );
        signal.throwIfAborted();
        const previous = queryClient.getQueryData<HeldTimeline>(key);
        const held = withDigest(
          previous?.requestUnavailable
            ? holdFromResponse(fresh)
            : previous
              ? absorbPoll(previous, fresh)
              : holdFromResponse(fresh),
          fresh
        );
        queryClient.setQueryData(admissionKey(workspaceId, threadId), { admitted: true });
        return held;
      } catch (error) {
        signal.throwIfAborted();
        if (isThreadRead(anchor) && refusesThread(error)) {
          queryClient.setQueryData(admissionKey(workspaceId, threadId), null);
          precedingRef.current = null;
        } else if (
          keepsCurrentView(anchor) &&
          error instanceof ApiCallError &&
          error.status === 404
        ) {
          const preceding = precedingRef.current;
          const admitted = await admitCurrentThread(
            client,
            queryClient,
            workspaceId,
            threadId,
            signal
          );
          signal.throwIfAborted();
          if (admitted && preceding) {
            return { ...preceding, requestUnavailable: true };
          }
          precedingRef.current = null;
        }
        throw error;
      }
    },
    placeholderData: (previous, previousQuery) =>
      retainWindowWhileAnchorLoads(workspaceId, threadId, previous, previousQuery?.queryKey),
    refetchInterval: () => windowPollMs({ hidden: !visible, running, pending }),
    refetchIntervalInBackground: false,
  });
  useEffect(() => {
    if (
      !query.isSuccess ||
      query.isPlaceholderData ||
      !query.data ||
      query.data.requestUnavailable
    ) {
      return;
    }
    precedingRef.current = query.data;
  }, [query.data, query.isPlaceholderData, query.isSuccess]);

  const page = useMutation({
    mutationKey: key,
    mutationFn: async (edge: 'before' | 'after') => {
      const held = queryClient.getQueryData<HeldTimeline>(key);
      const cursor = edge === 'before' ? held?.beforeCursor : held?.afterCursor;
      if (!cursor) return null;
      const response = await client.operations['thread.timeline'](
        cursorInput(workspaceId, threadId, cursor)
      );
      queryClient.setQueryData<HeldTimeline>(key, (current) =>
        current && (edge === 'before' ? current.beforeCursor : current.afterCursor) === cursor
          ? withDigest(absorbEdge(current, response, edge), response)
          : current
      );
    },
  });

  const pageEarlier = useCallback(() => page.mutate('before'), [page.mutate]);
  const pageLater = useCallback(() => page.mutate('after'), [page.mutate]);
  return { ...query, pageEarlier, pageLater, paging: page.isPending };
}

function itemsKey(
  workspaceId: string,
  threadId: string,
  turnId: string,
  placement: 'all' | 'narrative' | 'step',
  cursor: string | null,
  anchor: TimelineAnchorRequest | null
) {
  return [
    'thread-timeline-items',
    workspaceId,
    threadId,
    turnId,
    placement,
    cursor,
    anchor,
  ] as const;
}

/** A reader can ask for older messages in any run, even when that run has no steps. */
export function useEarlierMessages(
  workspaceId: string | null,
  threadId: string,
  runs: TimelineRunEntry[] | null
) {
  const client = useCoreClient();
  const cache = useQueryClient();
  // Recovery reopens registered item windows. Register only runs the reader requested.
  const [opened, setOpened] = useState<ReadonlySet<string>>(new Set());
  const continuations = (runs ?? []).filter(
    (run) => run.narrativeCursor && workspaceId && opened.has(run.id)
  );
  const earlier = useQueries({
    queries: continuations.map(({ id, narrativeCursor }) => {
      const key = itemsKey(workspaceId!, threadId, id, 'narrative', narrativeCursor, null);
      return {
        queryKey: key,
        enabled: !cache.getQueryData(key),
        queryFn: async () => {
          const held = cache.getQueryData<HeldItems>(key);
          const cursor = held ? held.beforeCursor : narrativeCursor;
          if (!cursor) return held!;
          const page = await client.operations['thread.timeline'](
            cursorInput(workspaceId!, threadId, cursor)
          );
          return held
            ? absorbItemEdge(held, page, 'before')
            : holdItems(page.items, page.beforeCursor, null, page.participants);
        },
      };
    }),
  });
  const byTurn = new Map(continuations.map((run, i) => [run.id, earlier[i]!]));
  return {
    byTurn,
    load: (id: string) => {
      const query = byTurn.get(id);
      if (query) void query.refetch();
      else setOpened((current) => new Set(current).add(id));
    },
    runs:
      runs?.map((run) => {
        const previous = byTurn.get(run.id)?.data;
        if (!previous) return run;
        // Prefer the current snapshot at a page boundary. Streamed bodies win in mergeDisplayedItems.
        const seen = new Set(run.narrative.map((item) => item.id));
        return {
          ...run,
          narrative: mergeItemPage(
            run.narrative,
            previous.items.filter((item) => !seen.has(item.id)),
            'before'
          ),
        };
      }) ?? null,
  };
}

// A bounded Item is a position in the run. Decisions and results need the
// original Item to render their controls. Text and step details open on demand.
export function useTimelineBodies(
  workspaceId: string | null,
  threadId: string,
  rows: TimelineItem[],
  live: readonly ThreadItem[]
) {
  const client = useCoreClient();
  const generation = accountGeneration();
  const bodies = new Map([...completeDetails(rows), ...live].map((item) => [item.id, item]));
  const previews = [
    ...new Map(
      rows
        .filter((row) => row.detail.kind === 'preview' && !bodies.has(row.id))
        .map((row) => [row.id, row])
    ).values(),
  ];
  const reads = useQueries({
    queries: previews.map(({ id, turnId, type, placement, status }) => ({
      queryKey: ['thread-item-body', generation, workspaceId, threadId, turnId, id, status],
      enabled:
        !!workspaceId &&
        placement === 'narrative' &&
        type !== 'user-message' &&
        type !== 'assistant-message',
      gcTime: 0,
      retry: false,
      staleTime: Infinity,
      queryFn: async ({ signal }: { signal: AbortSignal }) => {
        if (!workspaceId) throw new Error('Missing workspace.');
        const body = await client.operations['thread.item-body'](
          {
            workspaceId,
            threadId,
            turnId,
            itemId: id,
          },
          { signal }
        );
        if (
          generation !== accountGeneration() ||
          body.workspaceId !== workspaceId ||
          body.threadId !== threadId ||
          body.turnId !== turnId ||
          body.item.turnId !== turnId ||
          body.item.id !== id ||
          body.item.type !== type
        )
          throw new Error('Item unavailable.');
        return body.item;
      },
    })),
  });
  const byId = new Map(
    previews.map(({ id }, i) => {
      const read = reads[i]!;
      if (read.data) bodies.set(id, read.data);
      return [id, read];
    })
  );
  return {
    resolve(row: TimelineItem): TimelineItem {
      const value = bodies.get(row.id);
      return value && row.detail.kind === 'preview'
        ? { ...row, detail: { kind: 'complete', value } }
        : row;
    },
    preview(row: NarrativePreview) {
      const read = byId.get(row.id);
      return { ...row, loadFailed: read?.isError, loading: read?.isFetching };
    },
    expand(row: NarrativePreview) {
      void byId.get(row.id)?.refetch({ cancelRefetch: false });
    },
  };
}

/** Level-2 pages for one open run. A seed keeps the anchored window and its cursors. */
export function useRunItemWindow(options: {
  workspaceId: string | null;
  threadId: string;
  turnId: string | null;
  enabled: boolean;
  placement?: 'all' | 'narrative' | 'step';
  /** First page is this cursor. Narrative continuation uses the run cursor. */
  cursor?: string | null;
  /** Anchored Level-2 window. Paging continues from its cursors. */
  seed?: HeldItems | null;
  /** Details belong to the opening window that admitted this run and its policy. */
  anchor?: TimelineAnchorRequest;
}) {
  const client = useCoreClient();
  const queryClient = useQueryClient();
  const workspaceId = options.workspaceId ?? '';
  const { threadId, turnId, enabled } = options;
  const placement = options.placement ?? 'step';
  const cursor = options.cursor ?? null;
  const seed = options.seed ?? null;
  const key = itemsKey(
    workspaceId,
    threadId,
    turnId ?? '',
    placement,
    cursor,
    options.anchor ?? null
  );
  const query = useQuery({
    queryKey: key,
    enabled: enabled && Boolean(options.workspaceId && turnId),
    placeholderData: seed ?? undefined,
    queryFn: async () => {
      const cached = queryClient.getQueryData<HeldItems>(key);
      if (cached) return cached;
      if (seed) return seed;
      const page = cursor
        ? await client.operations['thread.timeline'](cursorInput(workspaceId, threadId, cursor))
        : await client.operations['thread.timeline'](
            level2Input(workspaceId, threadId, turnId as string, placement)
          );
      return holdItems(page.items, page.beforeCursor, page.afterCursor, page.participants);
    },
  });
  const page = useMutation({
    mutationKey: key,
    mutationFn: async (edge: 'before' | 'after') => {
      const held = queryClient.getQueryData<HeldItems>(key) ?? seed;
      const edgeCursor = edge === 'before' ? held?.beforeCursor : held?.afterCursor;
      if (!edgeCursor) return null;
      const response = await client.operations['thread.timeline'](
        cursorInput(workspaceId, threadId, edgeCursor)
      );
      queryClient.setQueryData<HeldItems>(key, (current) =>
        current && (edge === 'before' ? current.beforeCursor : current.afterCursor) === edgeCursor
          ? absorbItemEdge(current, response, edge)
          : current
      );
    },
  });
  const loaded = query.data?.items ?? [];
  const previewDetails = loaded.flatMap((item) => (item.detail.kind === 'preview' ? [item] : []));
  const pageEarlier = useCallback(() => page.mutate('before'), [page.mutate]);
  const pageLater = useCallback(() => page.mutate('after'), [page.mutate]);
  return {
    ...query,
    completeItems: completeDetails(loaded),
    pageError: page.isError && page.variables,
    previewDetails,
    pageEarlier,
    pageLater,
    paging: page.isPending,
  };
}

function sameQueryKey(left: readonly unknown[], right: readonly unknown[]): boolean {
  return left.length === right.length && left.every((part, index) => Object.is(part, right[index]));
}

/**
 * One query's data, committed at most ten times a second.
 * The cache may update on every event. This hook is what the timeline renders.
 */
export function useCoalescedQueryItems<T>(
  queryKey: readonly unknown[],
  enabled: boolean
): readonly T[] {
  const queryClient = useQueryClient();
  const keyRef = useRef(queryKey);
  keyRef.current = queryKey;
  const identity = queryKey.map((part) => String(part)).join('\u0000');
  const latest = useRef<readonly T[]>([]);
  const [shown, setShown] = useState<readonly T[]>([]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: identity resubscribes when the query key string changes; the effect reads keyRef.
  useEffect(() => {
    if (!enabled) return;
    let frame = 0;
    let timer = 0;
    let stopped = false;
    let lastFlush = performance.now();
    const flush = () => {
      frame = 0;
      if (stopped) return;
      lastFlush = performance.now();
      const next = latest.current;
      setShown((current) => (current === next ? current : next));
    };
    const schedule = () => {
      if (stopped || frame || timer) return;
      const wait = TEXT_RENDER_INTERVAL_MS - (performance.now() - lastFlush);
      if (wait <= 0) {
        frame = requestAnimationFrame(flush);
        return;
      }
      timer = window.setTimeout(() => {
        timer = 0;
        if (stopped) return;
        frame = requestAnimationFrame(flush);
      }, wait);
    };
    const unsubscribe = queryClient.getQueryCache().subscribe((event) => {
      if (event.type !== 'updated') return;
      if (!sameQueryKey(event.query.queryKey, keyRef.current)) return;
      const next = (event.query.state.data as readonly T[] | undefined) ?? [];
      if (next === latest.current) return;
      latest.current = next;
      schedule();
    });
    return () => {
      stopped = true;
      unsubscribe();
      cancelAnimationFrame(frame);
      window.clearTimeout(timer);
    };
  }, [enabled, identity, queryClient]);
  return shown;
}

/**
 * Live item snapshots at most ten times a second.
 * The stream may emit faster; the timeline paints on this clock.
 */
export function useCoalescedItems(items: readonly ThreadItem[] | undefined): readonly ThreadItem[] {
  const latest = useRef<readonly ThreadItem[]>(items ?? []);
  latest.current = items ?? [];
  const [shown, setShown] = useState<readonly ThreadItem[]>(items ?? []);
  const lastFlush = useRef(0);
  useEffect(() => {
    latest.current = items ?? [];
    let frame = 0;
    let timer = 0;
    let stopped = false;
    const flush = () => {
      frame = 0;
      if (stopped) return;
      lastFlush.current = performance.now();
      const next = latest.current;
      setShown((current) => (current === next ? current : next));
    };
    const elapsed = performance.now() - lastFlush.current;
    const wait = TEXT_RENDER_INTERVAL_MS - elapsed;
    if (wait <= 0) frame = requestAnimationFrame(flush);
    else {
      timer = window.setTimeout(() => {
        timer = 0;
        if (!stopped) frame = requestAnimationFrame(flush);
      }, wait);
    }
    return () => {
      stopped = true;
      cancelAnimationFrame(frame);
      window.clearTimeout(timer);
    };
  }, [items]);
  return shown;
}
