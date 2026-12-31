import type { ThreadTimelineResponse } from '@openkit/app-api-schemas';
import { ApiCallError, type CoreClient } from '@openkit/core-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CoreClientProvider } from '../../../app/core-client';
import { CatchUpDivider, EarlierMessages } from './CatchUpDivider';
import { timelineCopy } from './copy';
import { NeedsYouBar } from './NeedsYouBar';
import { useTimelineWindow } from './use-timeline-window';
import { anchorFromSearch, type TimelineAnchorRequest } from './window';

const workspaceId = 'ws_earlier';
const threadId = 'th_earlier';
const oldest = { turnId: 'tu_old', itemId: 'it_outside' };

function page(
  runId: string,
  earlierUnread: ThreadTimelineResponse['earlierUnread'] = undefined
): ThreadTimelineResponse {
  return {
    workspaceId,
    threadId,
    view: 'runs',
    runs: [
      {
        id: runId,
        admissionOrder: 1,
        status: 'completed',
        triggerActor: { kind: 'user', id: 'usr_1' },
        agentId: null,
        triggerSource: null,
        startedAt: null,
        completedAt: null,
        durationMs: null,
        error: null,
        long: false,
        narrative: [],
        plan: null,
        noteItemIds: [],
        finalItemId: null,
        narrativeCursor: null,
        statistics: {
          steps: 0,
          failedStepCount: 0,
          failedCommandCount: 0,
          filesChanged: 0,
          messages: 0,
          itemCounts: {},
          coverage: 'complete',
        },
        interruptedBy: { visibility: 'available', actor: null },
        restrictedReferences: false,
      },
    ],
    items: [],
    beforeCursor: null,
    afterCursor: null,
    itemWindow: null,
    anchor: null,
    catchUpAnchor: { turnId: 'tu_here', itemId: 'it_here' },
    earlierUnread,
    digest: { lines: [], coverage: 'complete' },
    restrictedReferences: false,
  } as ThreadTimelineResponse;
}

const earlierLink = 'Earlier new messages · Load';

afterEach(() => {
  cleanup();
  window.history.replaceState(null, '', '/');
});

describe('earlier unread on the catch-up divider', () => {
  it('keeps the honest fallback when the server result is null', () => {
    render(
      <MemoryRouter>
        <EarlierMessages recorded={null} />
      </MemoryRouter>
    );
    expect(screen.queryByRole('link', { name: earlierLink })).not.toBeInTheDocument();
    expect(screen.queryByText(/earlier unread/i)).not.toBeInTheDocument();
  });

  it('shows no earlier-unread text for a proved zero', () => {
    render(
      <MemoryRouter>
        <CatchUpDivider />
        <EarlierMessages recorded={{ count: 0, capped: false, oldest: null }} />
      </MemoryRouter>
    );
    expect(screen.queryByRole('link', { name: earlierLink })).not.toBeInTheDocument();
    expect(screen.getByText(timelineCopy.newSinceHere)).toBeVisible();
  });

  it('fills the reserved line when the count arrives after the divider', () => {
    const view = render(
      <MemoryRouter>
        <CatchUpDivider />
        <EarlierMessages recorded={null} />
      </MemoryRouter>
    );
    expect(screen.queryByRole('link', { name: earlierLink })).not.toBeInTheDocument();
    view.rerender(
      <MemoryRouter>
        <CatchUpDivider />
        <EarlierMessages recorded={{ count: 3, capped: false, oldest }} />
      </MemoryRouter>
    );
    expect(screen.getByRole('link', { name: earlierLink })).toBeVisible();
    expect(screen.getByText(timelineCopy.newSinceHere)).toBeVisible();
  });

  it('jumps to the oldest unread outside the loaded window', async () => {
    const user = userEvent.setup();
    const read = vi.fn(async (input: { anchor?: TimelineAnchorRequest }) => {
      if (input.anchor?.kind === 'item') return page('run-outside');
      return page('run-nearby', { count: 3, capped: false, oldest });
    });
    render(<WindowHarness read={read} />);
    await waitFor(() => expect(screen.getByText('run-nearby')).toBeInTheDocument());
    await user.click(await screen.findByRole('link', { name: earlierLink }));
    await waitFor(() =>
      expect(screen.getByLabelText('Current address')).toHaveTextContent('item=it_outside')
    );
    await waitFor(() => expect(screen.getByText('run-outside')).toBeInTheDocument());
    expect(screen.queryByText('run-nearby')).not.toBeInTheDocument();
    expect(read).toHaveBeenCalledWith(
      expect.objectContaining({ anchor: { kind: 'item', itemId: 'it_outside' } })
    );
  });

  it('keeps the current view when the oldest unread is no longer available', async () => {
    const user = userEvent.setup();
    const read = vi.fn(async (input: { anchor?: TimelineAnchorRequest }) => {
      if (input.anchor?.kind === 'item') {
        throw new ApiCallError(404, 'missing', { code: 'not_found' });
      }
      return page('run-nearby', {
        count: 1,
        capped: false,
        oldest: { turnId: 'tu_old', itemId: 'it_gone' },
      });
    });
    render(<WindowHarness read={read} />);
    await waitFor(() => expect(screen.getByText('run-nearby')).toBeInTheDocument());
    await user.click(await screen.findByRole('link', { name: earlierLink }));
    await waitFor(() =>
      expect(screen.getByText(timelineCopy.requestUnavailable)).toBeInTheDocument()
    );
    expect(screen.getByText('run-nearby')).toBeInTheDocument();
    expect(screen.queryByText('run-outside')).not.toBeInTheDocument();
  });
});

function WindowHarness({
  read,
}: {
  read: (input: { anchor?: TimelineAnchorRequest }) => Promise<ThreadTimelineResponse>;
}) {
  const client = {
    operations: { 'thread.timeline': read },
  } as unknown as CoreClient;
  const query = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return (
    <QueryClientProvider client={query}>
      <CoreClientProvider client={client}>
        <MemoryRouter initialEntries={[`/w/${workspaceId}/t/${threadId}?catchUp=1`]}>
          <AddressedWindow />
        </MemoryRouter>
      </CoreClientProvider>
    </QueryClientProvider>
  );
}

function AddressedWindow() {
  const location = useLocation();
  if (window.location.search !== location.search) {
    window.history.replaceState(null, '', `${location.pathname}${location.search}`);
  }
  const timeline = useTimelineWindow({
    workspaceId,
    threadId,
    anchor: anchorFromSearch(location.search),
    enabled: true,
    running: false,
    pending: false,
  });
  return (
    <>
      <output aria-label="Current address">{location.search}</output>
      <p>{timeline.data?.runs[0]?.id ?? ''}</p>
      <EarlierMessages recorded={timeline.data?.earlierUnread} />
      <NeedsYouBar
        rows={[]}
        threadId={threadId}
        emphasize={false}
        reducedMotion
        unavailable={timeline.data?.requestUnavailable === true}
      />
    </>
  );
}
