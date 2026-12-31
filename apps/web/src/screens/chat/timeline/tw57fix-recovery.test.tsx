import { ApiCallError } from '@openkit/core-client';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DisconnectedBanner } from '../../../app/DisconnectedBanner';
import { deferred } from '../../../test/deferred';
import { useLiveThreadItems } from '../data';
import { client, Harness, ITEM, page, queryOwner, THREAD, TURN, WS } from './__fixtures__/tw57fix';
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
