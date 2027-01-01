import type { CoreClient } from '@openkit/core-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CoreClientProvider } from '../../app/core-client';
import { deferred } from '../../test/deferred';
import { useLiveThreadItems, useThreadDashboard } from './data';
import {
  AT,
  Harness,
  page,
  THREAD as THREAD_ID,
  TURN,
  client as timelineClient,
  WS as WORKSPACE,
} from './timeline/__fixtures__/tw57fix';
import { useTimelineWindow } from './timeline/use-timeline-window';

const WS = 'ws_poll';
const THREAD = 'th_poll';

function dashboard(status: 'completed' | 'running') {
  return {
    serverTime: '2026-11-13T03:00:00.000Z',
    turns: [{ id: 'tu_poll', status }],
  };
}

function client(read: () => Promise<unknown>): CoreClient {
  return {
    core: { meta: async () => ({}) },
    operations: { 'thread.dashboard': read },
  } as unknown as CoreClient;
}

function Probe() {
  useThreadDashboard(WS, THREAD, true, true);
  return null;
}

describe('dashboard poll cadence', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => 'visible',
    });
  });

  it('shows the final answer once when the dashboard skips running and an older read is still in flight', async () => {
    const latest = deferred<ReturnType<typeof page>>();
    const older = deferred<ReturnType<typeof page>>();
    const initial = page('');
    const pending = initial.runs[0]!;
    pending.status = 'pending';
    pending.startedAt = null;
    pending.narrative = [];
    pending.statistics.messages = 0;
    const final = page('Finished');
    final.runs[0]!.status = 'completed';
    final.runs[0]!.completedAt = AT;
    const timeline = vi.fn().mockReturnValueOnce(older.promise).mockResolvedValue(final);
    const read = vi
      .fn()
      .mockResolvedValueOnce({ turns: [{ id: TURN, status: 'pending', items: [] }] })
      .mockResolvedValue({ turns: [{ id: TURN, status: 'completed', items: [] }] });
    const readLatest = vi.fn().mockReturnValueOnce(latest.promise).mockResolvedValue(final);
    const api = timelineClient({
      'thread.timeline': ({ anchor }: { anchor: { kind: string } }) =>
        anchor.kind === 'latest' ? readLatest() : timeline(),
      'thread.dashboard': read,
    });
    const cache = new QueryClient({
      defaultOptions: { queries: { staleTime: 5_000, retry: false } },
    });
    const { result, rerender } = renderHook(
      (showLatest: boolean) => {
        const anchor = showLatest ? { kind: 'latest' as const } : { kind: 'catch-up' as const };
        const state = useThreadDashboard(WORKSPACE, THREAD_ID, true, true);
        const options = {
          workspaceId: WORKSPACE,
          threadId: THREAD_ID,
          enabled: true,
          running: false,
          pending: state.data?.turns[0]?.status === 'pending',
        };
        // The Task controls watch latest even while the stream displays catch-up.
        useTimelineWindow({ ...options, anchor: { kind: 'latest' } });
        const history = useTimelineWindow({ ...options, anchor });
        const live = useLiveThreadItems(
          WORKSPACE,
          THREAD_ID,
          history.isSuccess,
          history.isSuccess,
          anchor
        );
        return { history, live };
      },
      {
        initialProps: false,
        wrapper: ({ children }) => (
          <Harness api={api} cache={cache}>
            {children}
          </Harness>
        ),
      }
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(result.current.live.data?.turns[0]?.status).toBe('pending');
    expect(timeline).toHaveBeenCalledTimes(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(result.current.live.data?.turns[0]?.status).toBe('completed');
    expect(timeline).toHaveBeenCalledTimes(2);
    await act(async () => {
      older.resolve(initial);
      latest.resolve(initial);
      await result.current.live.refetch();
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(timeline).toHaveBeenCalledTimes(2);
    expect(result.current.history.data?.runs[0]?.narrative[0]?.detail).toMatchObject({
      kind: 'complete',
      value: { text: 'Finished' },
    });
    expect(readLatest).toHaveBeenCalledTimes(1);
    rerender(true);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(readLatest).toHaveBeenCalledTimes(2);
    expect(timeline).toHaveBeenCalledTimes(2);
    expect(result.current.history.data?.runs[0]?.narrative[0]?.detail).toMatchObject({
      kind: 'complete',
      value: { text: 'Finished' },
    });
  });

  it('polls an idle thread every 15s, a running thread every 5s, and not while hidden', async () => {
    let status: 'completed' | 'running' = 'completed';
    const read = vi.fn(async () => dashboard(status));
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <CoreClientProvider client={client(read)}>
          <Probe />
        </CoreClientProvider>
      </QueryClientProvider>
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(read).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(14_999);
    });
    expect(read).toHaveBeenCalledTimes(1);

    status = 'running';
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(read).toHaveBeenCalledTimes(2);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(4_999);
    });
    expect(read).toHaveBeenCalledTimes(2);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(read).toHaveBeenCalledTimes(3);

    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => 'hidden',
    });
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    expect(read).toHaveBeenCalledTimes(3);
  });
});
