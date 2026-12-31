import { ApiCallError } from '@openkit/core-client';
import { allocateEntityId } from '@openkit/protocol';
import { act, cleanup, render, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DisconnectedBanner } from '../../../app/DisconnectedBanner';
import { deferred } from '../../../test/deferred';
import { useLiveThreadItems } from '../data';
import { client, Harness, ITEM, page, queryOwner, THREAD, TURN, WS } from './__fixtures__/tw57fix';
import { timelineFixture } from './tw4fix2-fixture';
import { useRunItemWindow, useTimelineWindow } from './use-timeline-window';
import type { TimelineAnchorRequest } from './window';

const owners: ReturnType<typeof queryOwner>[] = [];
beforeEach(() => {
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  );
});
afterEach(() => {
  cleanup();
  for (const cache of owners.splice(0)) cache.clear();
  vi.unstubAllGlobals();
});

/** Every place at which a reader can open the Timeline. */
const anchors: { [Kind in TimelineAnchorRequest['kind']]: TimelineAnchorRequest & { kind: Kind } } =
  {
    latest: { kind: 'latest' },
    turn: { kind: 'turn', turnId: TURN },
    item: { kind: 'item', itemId: ITEM },
    'approval-request': { kind: 'approval-request', approvalRequestId: 'approval-one' },
    'user-input-request': { kind: 'user-input-request', userInputRequestId: 'question-one' },
    attention: { kind: 'attention', rowId: 'row-one' },
    'catch-up': { kind: 'catch-up' },
  };

function ResyncReader({ anchor }: { anchor: TimelineAnchorRequest }) {
  const runs = useTimelineWindow({
    workspaceId: WS,
    threadId: THREAD,
    anchor,
    enabled: true,
    running: true,
    pending: false,
  });
  const items = useRunItemWindow({
    workspaceId: WS,
    threadId: THREAD,
    turnId: TURN,
    placement: 'narrative',
    enabled: true,
  });
  useLiveThreadItems(WS, THREAD, runs.isSuccess, runs.isSuccess && items.isSuccess);
  const runItem = runs.data?.runs[0]?.narrative[0];
  const stepItem = items.completeItems[0];
  return (
    <>
      <p>
        {runItem?.detail.kind === 'complete' && 'text' in runItem.detail.value
          ? runItem.detail.value.text
          : 'Checking run'}
      </p>
      <p>{stepItem && 'text' in stepItem ? stepItem.text : 'Checking open Item window'}</p>
    </>
  );
}

// Reconnect: cursor expiry requires authoritative snapshots, including in-place
// edits. TB4's dashboard fixture deliberately has items: [], as the contract requires.
describe('TW57FIX bounded resync', () => {
  it.each([
    ...Object.values(anchors).map((anchor) => ['run', anchor.kind] as const),
    ['open Item window', 'latest'] as const,
  ])(
    'recovers a lost edit in the active %s after cursor expiry when the reader came by %s',
    async (target, kind) => {
      const cache = queryOwner();
      owners.push(cache);
      let edited = false;
      const dropped = deferred<IteratorResult<never>>();
      let reads = 0;
      const api = client(
        {
          'thread.timeline': async (input: { view?: string }) =>
            page(
              `${input.view === 'items' ? 'Open Item window' : 'Run'} ${edited ? 'recovered edit' : 'old text'}`,
              input.view === 'items' ? 'items' : 'runs'
            ),
        },
        {
          subscribeTurnEvents: () => ({
            [Symbol.asyncIterator]: () => ({
              next: () => {
                reads += 1;
                return reads === 1 ? dropped.promise : new Promise(() => {});
              },
              return: async () => ({ done: true }),
            }),
          }),
        }
      );
      render(
        <Harness api={api} cache={cache}>
          <DisconnectedBanner />
          <ResyncReader anchor={anchors[kind]} />
        </Harness>
      );
      await screen.findByText('Run old text');
      await screen.findByText('Open Item window old text');
      await waitFor(() => expect(reads).toBeGreaterThan(0));
      edited = true;
      await act(async () => {
        dropped.reject(
          new ApiCallError(410, 'Cursor expired', { code: 'core.stream.cursor_expired' })
        );
        await Promise.resolve();
      });
      await screen.findByText(
        target === 'run' ? 'Run recovered edit' : 'Open Item window recovered edit'
      );
      expect(
        screen.queryByText(target === 'run' ? 'Run old text' : 'Open Item window old text')
      ).not.toBeInTheDocument();
    }
  );
});

it('keeps a late page of steps with the run that requested it', async () => {
  const f = timelineFixture(WS, THREAD);
  const other = allocateEntityId('tu');
  const earlier = deferred<ReturnType<typeof f.page>>();
  const read = vi.fn(async ({ turnId, cursor }: { turnId: string; cursor?: string }) =>
    cursor
      ? earlier.promise
      : f.page([], {
          view: 'items',
          items: [f.detail(f.command(turnId, 'Current step'))],
          beforeCursor: turnId === TURN ? 'earlier' : null,
        })
  );
  const cache = queryOwner();
  owners.push(cache);
  const api = client({ 'thread.timeline': read });
  const { result, rerender } = renderHook(
    (turnId: string) =>
      useRunItemWindow({ workspaceId: WS, threadId: THREAD, turnId, enabled: true }),
    {
      initialProps: TURN as string,
      wrapper: ({ children }) => (
        <Harness api={api} cache={cache}>
          {children}
        </Harness>
      ),
    }
  );
  await waitFor(() => expect(result.current.data?.beforeCursor).toBe('earlier'));
  act(() => result.current.pageEarlier());
  await waitFor(() =>
    expect(read).toHaveBeenCalledWith(expect.objectContaining({ cursor: 'earlier' }))
  );
  rerender(other);
  await waitFor(() => expect(result.current.completeItems[0]?.turnId).toBe(other));
  expect(result.current.paging).toBe(false);
  await act(async () => {
    earlier.resolve(
      f.page([], {
        view: 'items',
        items: [f.detail(f.command(TURN, 'Earlier step'))],
        beforeCursor: 'oldest',
      })
    );
    await earlier.promise;
  });
  rerender(TURN);
  await waitFor(() => expect(result.current.completeItems).toHaveLength(2));
  expect(result.current.data?.beforeCursor).toBe('oldest');
  rerender(other);
  expect(result.current.completeItems.map((item) => item.turnId)).toEqual([other]);
  expect(result.current.data?.beforeCursor).toBeNull();
});
