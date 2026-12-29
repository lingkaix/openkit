import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, renderHook } from '@testing-library/react';
import { useEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ThreadItem } from '../data';
import { longRunFixture } from './fixture';
import { useCoalescedItems, useCoalescedQueryItems } from './use-timeline-window';

function useRecord<T>(shown: readonly T[], commits: Array<readonly T[]>) {
  useEffect(() => {
    commits.push(shown);
  }, [shown, commits]);
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) =>
    window.setTimeout(() => callback(performance.now()), 16)
  );
  vi.stubGlobal('cancelAnimationFrame', (id: number) => window.clearTimeout(id));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function advance(ms: number) {
  act(() => {
    vi.advanceTimersByTime(ms);
  });
}

const key = ['tq6-coalesce'] as const;

function QueryProbe({ commits }: { commits: Array<readonly string[]> }) {
  const shown = useCoalescedQueryItems<string>(key, true);
  useRecord(shown, commits);
  return <output>{shown.join('|')}</output>;
}

describe('timeline text coalescing', () => {
  it('publishes only the latest offline snapshot after a burst', () => {
    const { items } = longRunFixture();
    const initial = items.slice(0, 1);
    const latest = items.slice(20, 28);
    const commits: Array<readonly ThreadItem[]> = [];
    const { rerender } = renderHook(
      (snapshot: ThreadItem[]) => useRecord(useCoalescedItems(snapshot), commits),
      { initialProps: initial }
    );

    for (let index = 1; index <= 20; index += 1) {
      rerender(items.slice(index, index + 8));
    }
    expect(commits).toEqual([initial]);

    advance(150);
    expect(commits).toEqual([initial, latest]);
  });

  it('renders at most ten live updates in one second and delivers the last item', () => {
    const client = new QueryClient();
    const commits: Array<readonly string[]> = [];
    const view = render(
      <QueryClientProvider client={client}>
        <QueryProbe commits={commits} />
      </QueryClientProvider>
    );
    commits.length = 0;
    for (let index = 0; index < 100; index += 1) {
      client.setQueryData(key, [`update-${index}`]);
      advance(10);
    }

    // useCoalescedQueryItems commits at most ten updates per second.
    const updates = commits.length;
    advance(150);
    expect(view.getByRole('status').textContent).toBe('update-99');
    expect(updates).toBeGreaterThan(0);
    expect(commits.length).toBeLessThanOrEqual(10);
    view.unmount();
    client.clear();
  });
});
