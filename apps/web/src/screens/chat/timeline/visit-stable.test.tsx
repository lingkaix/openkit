import { ApiCallError } from '@openkit/core-client';
import { ItemSchema } from '@openkit/protocol';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useSendTurn } from '../data';
import { ThreadStream } from '../ThreadStream';
import {
  AT,
  B,
  client,
  dashboard,
  EARLY,
  note,
  page,
  run,
  THREAD,
  TURN,
  USER,
  WS,
} from './__fixtures__/tw9verify';
import { Harness, queryOwner } from './__fixtures__/tw57fix';

const owners: ReturnType<typeof queryOwner>[] = [];
const releases: Array<() => void> = [];

beforeEach(() => {
  viStubObserver();
});

afterEach(() => {
  for (const release of releases.splice(0)) release();
  cleanup();
  for (const cache of owners.splice(0)) cache.clear();
  viUnstub();
});

function viStubObserver() {
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  );
}

function viUnstub() {
  vi.unstubAllGlobals();
}

function ownedCache() {
  const cache = queryOwner();
  owners.push(cache);
  return cache;
}

function renderChat(
  operations: Record<string, unknown>,
  cache: ReturnType<typeof ownedCache>,
  leading?: ReactNode
) {
  render(
    <Harness api={client(operations)} cache={cache} entry={`/w/${WS}/t/${THREAD}`}>
      {leading}
      <ThreadStream workspaceId={WS} threadId={THREAD} mode="chat" anchor={{ kind: 'catch-up' }} />
    </Harness>
  );
}

const dividerName = 'New since you were here';

it('keeps a recorded message separate from a later Worker completion on reload', async () => {
  const actor = { kind: 'user' as const, id: USER };
  const text = 'Keep this note for the next visit.';
  const value = ItemSchema.parse({
    id: B,
    threadId: THREAD,
    turnId: TURN,
    owner: { kind: 'workspace', workspaceId: WS },
    type: 'user-message',
    status: 'completed',
    actor,
    ingress: 'api',
    text,
    createdAt: AT,
    completedAt: AT,
  });
  const first = run(
    [
      {
        id: B,
        turnId: TURN,
        type: 'user-message',
        status: 'completed',
        createdAt: AT,
        completedAt: AT,
        actor,
        placement: 'narrative',
        detail: { kind: 'complete', value },
        steer: null,
      },
    ],
    TURN,
    1
  );
  first.triggerSource = { kind: 'user-input', summary: null };
  first.statistics.itemCounts = { 'user-message': 1 };
  const nextId = 'tu_00000000-0000-7000-8000-000000000009';
  const second = run([note('The Task finished.', EARLY, nextId)], nextId, 2);
  second.agentId = 'agent_codex_host';
  for (const phone of [false, true]) {
    if (phone)
      vi.stubGlobal('matchMedia', (media: string) => ({
        media,
        matches: media.includes('max-width: 799'),
        addEventListener() {},
        removeEventListener() {},
      }));
    for (const mode of ['chat', 'task'] as const) {
      const runs = mode === 'chat' ? [first] : [first, second];
      const api = client({
        'thread.timeline': async () => page(runs),
        'thread.dashboard': async () => ({ ...dashboard(), turns: [runs.at(-1)] }),
      });
      const visit = render(
        <Harness api={api} cache={ownedCache()} entry={`/w/${WS}/t/${THREAD}`}>
          <ThreadStream
            workspaceId={WS}
            threadId={THREAD}
            mode={mode}
            anchor={{ kind: 'latest' }}
          />
        </Harness>
      );
      const entry = await waitFor(() => {
        const row = screen.getByText(text).closest<HTMLElement>('[data-timeline-entry]');
        if (!row) throw new Error('Expected the recorded Turn.');
        expect(row).toHaveTextContent('You');
        return row;
      });
      expect(entry).toHaveTextContent('Message recorded');
      expect(entry).not.toHaveTextContent(/Worker|Agent|Finished|What started this run/);
      expect(within(entry).getByRole('button', { name: 'Inspect' })).toBeVisible();
      if (mode === 'task') {
        const reply = await screen.findByText('The Task finished.');
        expect(reply.closest('[data-timeline-entry]')).toHaveTextContent('Worker · Finished');
      }
      if (phone) {
        const bar = visit.container.querySelector('[data-phone-bar]');
        if (mode === 'chat') expect(bar).not.toHaveTextContent('Finished');
        else expect(bar).toHaveTextContent('Finished');
      }
      visit.unmount();
    }
  }
});

it('keeps the catch-up divider and the Unread mark after a later read clears unread ids', async () => {
  let unread = [B];
  const cache = ownedCache();
  renderChat(
    {
      'thread.timeline': async () => page([run([note('Boundary note B')])]),
      'thread.read-state': async () => ({
        scope: 'window',
        readItemIds: [],
        unreadItemIds: unread,
      }),
      'thread.mark-read': async () => ({ scope: 'thread', acknowledgedCount: 0 }),
    },
    cache
  );
  await screen.findByText('Boundary note B');
  await screen.findByRole('group', { name: dividerName });
  expect(screen.getByText('Unread')).not.toHaveAttribute('aria-hidden', 'true');
  unread = [];
  await act(async () => {
    await cache.invalidateQueries({ queryKey: ['thread-read-state'] });
  });
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Mark read' })).toBeNull());
  expect(screen.getByRole('group', { name: dividerName })).toBeInTheDocument();
  expect(screen.getByText('Unread')).not.toHaveAttribute('aria-hidden', 'true');
  expect(screen.getByText('Unread')).toBeVisible();
});

it('hides Unread marks in place when Mark read is used and keeps the catch-up divider', async () => {
  const cache = ownedCache();
  let unread = [B];
  renderChat(
    {
      'thread.timeline': async () => page([run([note('Boundary note B')])]),
      'thread.read-state': async () => ({
        scope: 'window',
        readItemIds: [],
        unreadItemIds: unread,
      }),
      'thread.mark-read': async () => {
        unread = [];
        return { scope: 'thread', acknowledgedCount: 0 };
      },
    },
    cache
  );
  await screen.findByRole('group', { name: dividerName });
  await userEvent.click(await screen.findByRole('button', { name: 'Mark read' }));
  const mark = screen.getByText('Unread');
  expect(mark).toHaveAttribute('aria-hidden', 'true');
  expect(mark).toHaveStyle({ visibility: 'hidden' });
  expect(screen.getByRole('group', { name: dividerName })).toBeInTheDocument();
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Mark read' })).toBeNull());
  expect(screen.getByText('Unread')).toHaveStyle({ visibility: 'hidden' });
});

it('keeps the Unread mark and catch-up divider while an earlier page is still resolving its read', async () => {
  const cache = ownedCache();
  let hang = false;
  let release = () => {};
  releases.push(() => release());
  let runs = [run([note('Boundary note B')])];
  renderChat(
    {
      'thread.timeline': async () => page(runs),
      'thread.read-state': () => {
        if (!hang) return Promise.resolve({ scope: 'window', readItemIds: [], unreadItemIds: [B] });
        return new Promise((resolve) => {
          release = () => resolve({ scope: 'window', readItemIds: [], unreadItemIds: [] });
        });
      },
    },
    cache
  );
  await screen.findByText('Unread');
  await screen.findByRole('group', { name: dividerName });
  hang = true;
  runs = [run([note('Older context', EARLY), note('Boundary note B')])];
  await act(async () => {
    await cache.invalidateQueries({ queryKey: ['thread-timeline'] });
  });
  await screen.findByText('Older context');
  expect(screen.getByText('Unread')).not.toHaveAttribute('aria-hidden', 'true');
  expect(screen.getByRole('group', { name: dividerName })).toBeInTheDocument();
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 30));
  });
  expect(screen.getByText('Unread')).not.toHaveAttribute('aria-hidden', 'true');
  expect(screen.getByRole('group', { name: dividerName })).toBeInTheDocument();
});

it('focuses a retained catch-up divider after Mark read', async () => {
  const user = userEvent.setup();
  const cache = ownedCache();
  let unread = [B];
  renderChat(
    {
      'thread.timeline': async () => page([run([note('Boundary note B')])]),
      'thread.read-state': async () => ({
        scope: 'window',
        readItemIds: [],
        unreadItemIds: unread,
      }),
      'thread.mark-read': async () => {
        unread = [];
        return { scope: 'thread', acknowledgedCount: 0 };
      },
    },
    cache,
    <button type="button">Outside action</button>
  );
  await screen.findByText('Boundary note B');
  const link = await screen.findByRole('link', { name: dividerName });
  const divider = link.closest('[data-catch-up-divider]');
  expect(divider).not.toBeNull();
  const origin = screen.getByRole('button', { name: 'Outside action' });
  origin.focus();
  await user.keyboard('{Control>}{Shift>}3{/Shift}{/Control}');
  expect(divider).toHaveFocus();

  await user.click(await screen.findByRole('button', { name: 'Mark read' }));
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Mark read' })).toBeNull());
  expect(link).toBeVisible();
  expect(link).toHaveAttribute('aria-keyshortcuts', 'Control+Shift+3');
  expect(screen.queryByRole('button', { name: dividerName })).not.toBeInTheDocument();

  origin.focus();
  await user.keyboard('{Control>}{Shift>}3{/Shift}{/Control}');
  expect(divider).toHaveFocus();
});

it('does not add a catch-up divider after the thread opened without one', async () => {
  const cache = ownedCache();
  let unread: string[] = [];
  renderChat(
    {
      'thread.timeline': async () => page([run([note('Boundary note B')])]),
      'thread.read-state': async () => ({
        scope: 'window',
        readItemIds: [],
        unreadItemIds: unread,
      }),
    },
    cache
  );
  await screen.findByText('Boundary note B');
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Mark read' })).toBeNull());
  expect(screen.queryByRole('group', { name: dividerName })).not.toBeInTheDocument();
  unread = [B];
  await act(async () => {
    await cache.invalidateQueries({ queryKey: ['thread-read-state'] });
  });
  await screen.findByRole('button', { name: 'Mark read' });
  expect(screen.queryByRole('group', { name: dividerName })).not.toBeInTheDocument();
});

it('keeps a populated conversation visible while the first dashboard read is still in flight', async () => {
  const cache = ownedCache();
  let releaseDashboard = () => {};
  const dashboardReady = new Promise<void>((resolve) => {
    releaseDashboard = resolve;
  });
  releases.push(() => releaseDashboard());
  renderChat(
    {
      'thread.timeline': async () => page([run([note('Boundary note B')])]),
      'thread.dashboard': () => dashboardReady.then(() => dashboard()),
    },
    cache
  );
  expect(await screen.findByText('Boundary note B')).toBeVisible();
  expect(screen.queryByText("This conversation hasn't started yet.")).not.toBeInTheDocument();
  await act(async () => {
    releaseDashboard();
  });
  expect(await screen.findByText('What started this run · Worker')).toBeVisible();
  expect(screen.getByText('Boundary note B')).toBeVisible();
  expect(screen.queryByText("This conversation hasn't started yet.")).not.toBeInTheDocument();
});

it('paints a timeline run after the dashboard answers with no turns', async () => {
  const cache = ownedCache();
  renderChat(
    {
      'thread.timeline': async () => page([run([note('Boundary note B')])]),
      'thread.dashboard': async () => emptyDashboard(),
    },
    cache
  );
  await screen.findByText('Boundary note B');
  await waitFor(() => expect(cache.isFetching()).toBe(0));
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Mark read' })).toBeNull());
  expect(screen.getByText('Boundary note B')).toBeVisible();
  expect(document.querySelector('[aria-busy="true"]')).toBeNull();
  expect(screen.queryByText("This conversation hasn't started yet.")).not.toBeInTheDocument();
});

function emptyPage(): ReturnType<typeof page> {
  return { ...page([]), anchor: null, catchUpAnchor: null };
}

function emptyDashboard(): ReturnType<typeof dashboard> {
  return { ...dashboard(), turns: [] };
}

function setOnline(online: boolean) {
  Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => online });
  act(() => {
    window.dispatchEvent(new Event(online ? 'online' : 'offline'));
  });
}

it('shows loading instead of an empty state while a stale empty dashboard catches up, and recovers if that read fails', async () => {
  const cache = ownedCache();
  let timelineData = emptyPage();
  let releaseCatchUp = () => {};
  const catchUpPending = new Promise<ReturnType<typeof dashboard>>((resolve) => {
    releaseCatchUp = () => resolve(dashboard());
  });
  releases.push(() => releaseCatchUp());
  const readDashboard = () =>
    timelineData.runs.length ? catchUpPending : Promise.resolve(emptyDashboard());
  renderChat(
    {
      'thread.timeline': async () => timelineData,
      'thread.dashboard': readDashboard,
    },
    cache
  );
  expect(await screen.findByText("This conversation hasn't started yet.")).toBeVisible();

  timelineData = page([run([note('Boundary note B')])]);
  await act(async () => {
    await cache.invalidateQueries({ queryKey: ['thread-timeline'] });
  });
  await waitFor(() => expect(document.querySelector('[aria-busy="true"]')).not.toBeNull());
  expect(screen.queryByText("This conversation hasn't started yet.")).not.toBeInTheDocument();

  await act(async () => {
    releaseCatchUp();
  });
  expect(await screen.findByText('Boundary note B')).toBeVisible();
  expect(screen.getByText('What started this run · Worker')).toBeVisible();
  expect(screen.queryByText("This conversation hasn't started yet.")).not.toBeInTheDocument();
  expect(document.querySelector('[aria-busy="true"]')).toBeNull();

  cleanup();
  const failCache = ownedCache();
  const failDashboard = vi
    .fn(async () => dashboard())
    .mockResolvedValueOnce(emptyDashboard())
    .mockRejectedValue(new ApiCallError(503, 'busy'));
  renderChat(
    {
      'thread.timeline': async () => page([run([note('Boundary note B')])]),
      'thread.dashboard': failDashboard,
    },
    failCache
  );
  await screen.findByText(/state of this thread cannot be read/i);
  expect(await screen.findByText('Boundary note B')).toBeVisible();
  expect(screen.queryByText("This conversation hasn't started yet.")).not.toBeInTheDocument();
  expect(document.querySelector('[aria-busy="true"]')).toBeNull();
  failDashboard.mockResolvedValue(dashboard());
  await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
  expect(await screen.findByText('What started this run · Worker')).toBeVisible();
  expect(screen.getByText('Boundary note B')).toBeVisible();
  expect(screen.queryByText(/state of this thread cannot be read/i)).toBeNull();
});

it('shows loading until the timeline contains the newly reported run', async () => {
  const cache = ownedCache();
  let dashboardData = emptyDashboard();
  let releaseCatchUp = () => {};
  const catchUpPending = new Promise<ReturnType<typeof page>>((resolve) => {
    releaseCatchUp = () => resolve(page([run([note('Boundary note B')])]));
  });
  releases.push(() => releaseCatchUp());
  const readTimeline = () =>
    dashboardData.turns.length ? catchUpPending : Promise.resolve(emptyPage());
  renderChat(
    {
      'thread.timeline': readTimeline,
      'thread.dashboard': async () => dashboardData,
    },
    cache
  );
  expect(await screen.findByText("This conversation hasn't started yet.")).toBeVisible();

  dashboardData = dashboard();
  await act(async () => {
    await cache.invalidateQueries({ queryKey: ['thread-dashboard'] });
  });
  await waitFor(() => expect(document.querySelector('[aria-busy="true"]')).not.toBeNull());
  expect(screen.queryByText("This conversation hasn't started yet.")).not.toBeInTheDocument();

  await act(async () => {
    releaseCatchUp();
  });
  expect(await screen.findByText('Boundary note B')).toBeVisible();
  expect(screen.queryByText("This conversation hasn't started yet.")).not.toBeInTheDocument();
  expect(document.querySelector('[aria-busy="true"]')).toBeNull();
});

it('recovers a missing timeline through retry or reconnection without claiming the Thread is empty', async () => {
  const retry = async () => {
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('Boundary note B')).toBeVisible();
    expect(screen.queryByText("Couldn't load this thread.")).toBeNull();
    expect(screen.queryByText("This conversation hasn't started yet.")).toBeNull();
    expect(document.querySelector('[aria-busy="true"]')).toBeNull();
  };
  try {
    const failedCache = ownedCache();
    let dashboardData = emptyDashboard();
    const failTimeline = vi
      .fn(async () => page())
      .mockResolvedValueOnce(emptyPage())
      .mockRejectedValue(new ApiCallError(503, 'busy'));
    renderChat(
      {
        'thread.timeline': failTimeline,
        'thread.dashboard': async () => dashboardData,
      },
      failedCache
    );
    expect(await screen.findByText("This conversation hasn't started yet.")).toBeVisible();

    dashboardData = dashboard();
    await act(async () => {
      await failedCache.invalidateQueries({ queryKey: ['thread-dashboard'] });
    });
    expect(await screen.findByText("Couldn't load this thread.")).toBeVisible();
    expect(screen.queryByText("This conversation hasn't started yet.")).not.toBeInTheDocument();
    expect(document.querySelector('[aria-busy="true"]')).toBeNull();
    failTimeline.mockResolvedValue(page());
    await retry();

    cleanup();
    const stillEmptyCache = ownedCache();
    const emptyTimeline = vi.fn(async () => emptyPage());
    renderChat(
      {
        'thread.timeline': emptyTimeline,
        'thread.dashboard': async () => dashboard(),
      },
      stillEmptyCache
    );
    expect(await screen.findByText("Couldn't load this thread.")).toBeVisible();
    expect(screen.queryByText("This conversation hasn't started yet.")).not.toBeInTheDocument();
    expect(document.querySelector('[aria-busy="true"]')).toBeNull();
    emptyTimeline.mockResolvedValue(page());
    await retry();

    cleanup();
    const offlineCache = ownedCache();
    let offlineDashboard = emptyDashboard();
    const offlineTimeline = vi.fn(async () => emptyPage());
    renderChat(
      {
        'thread.timeline': offlineTimeline,
        'thread.dashboard': async () => offlineDashboard,
      },
      offlineCache
    );
    expect(await screen.findByText("This conversation hasn't started yet.")).toBeVisible();
    offlineTimeline.mockClear();
    offlineDashboard = dashboard();
    await act(async () => {
      const refresh = offlineCache.invalidateQueries({ queryKey: ['thread-dashboard'] });
      setOnline(false);
      await refresh;
    });
    expect(await screen.findByText("Couldn't load this thread.")).toBeVisible();
    expect(screen.queryByText("This conversation hasn't started yet.")).not.toBeInTheDocument();
    expect(document.querySelector('[aria-busy="true"]')).toBeNull();
    expect(offlineTimeline).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
    offlineTimeline.mockResolvedValue(page());
    setOnline(true);
    expect(await screen.findByText('Boundary note B')).toBeVisible();
    expect(screen.queryByText("Couldn't load this thread.")).toBeNull();
    expect(screen.queryByText("This conversation hasn't started yet.")).toBeNull();
  } finally {
    setOnline(true);
  }
});

function SendTestMessageButton() {
  const send = useSendTurn();
  return (
    <button
      type="button"
      onClick={() =>
        void send.mutate({
          workspaceId: WS,
          threadId: THREAD,
          draft: {
            input: 'Hello',
            targetRef: 'target',
            artifactRefs: [],
            requestId: 'req_00000000-0000-7000-8000-000000000001',
          },
        })
      }
    >
      Send test message
    </button>
  );
}

it('shows an accepted answer while the dashboard lags without resending the message', async () => {
  const user = userEvent.setup();
  const cache = ownedCache();
  let runs: ReturnType<typeof run>[] = [];
  let dashboardData = emptyDashboard();
  const readTimeline = async () => (runs.length > 0 ? page(runs) : emptyPage());
  const submit = vi.fn(async () => {
    runs = [run([note('Boundary note B')])];
    return {
      outcome: 'answered',
      receivingWorkspaceId: WS,
      receivingThreadId: THREAD,
    };
  });
  renderChat(
    {
      'thread.timeline': readTimeline,
      'thread.dashboard': async () => dashboardData,
      'conversation.submit': submit,
    },
    cache,
    <SendTestMessageButton />
  );
  expect(await screen.findByText("This conversation hasn't started yet.")).toBeVisible();
  await user.click(screen.getByRole('button', { name: 'Send test message' }));
  expect(await screen.findByText('Boundary note B')).toBeVisible();
  expect(screen.queryByText("This conversation hasn't started yet.")).toBeNull();
  dashboardData = dashboard();
  await act(async () => {
    await cache.invalidateQueries({ queryKey: ['thread-dashboard'] });
  });
  expect(await screen.findByText('What started this run · Worker')).toBeVisible();
  expect(screen.getByText('Boundary note B')).toBeVisible();
  // A projection refresh must never repeat an accepted command.
  expect(submit).toHaveBeenCalledTimes(1);
});

it.each(['stale', 'fresh'])('keeps the new run when the %s read settles first', async (first) => {
  const cache = ownedCache();
  let dashboardData = emptyDashboard();
  let releaseStaleRead = () => {};
  const staleReadPending = new Promise<ReturnType<typeof page>>((resolve) => {
    releaseStaleRead = () => resolve(emptyPage());
  });
  let releaseFreshRead = () => {};
  const freshReadPending = new Promise<ReturnType<typeof page>>((resolve) => {
    releaseFreshRead = () => resolve(page([run([note('Boundary note B')])]));
  });
  releases.push(
    () => releaseStaleRead(),
    () => releaseFreshRead()
  );
  const stale = vi.fn(() => staleReadPending);
  const fresh = vi.fn(() => freshReadPending);
  let readTimeline = () => Promise.resolve(emptyPage());
  renderChat(
    {
      'thread.timeline': () => readTimeline(),
      'thread.dashboard': async () => dashboardData,
    },
    cache
  );
  expect(await screen.findByText("This conversation hasn't started yet.")).toBeVisible();

  // Start a timeline read before the Turn exists; keep it in flight while the dashboard learns the Turn.
  readTimeline = stale;
  void cache.invalidateQueries({ queryKey: ['thread-timeline'] });
  await waitFor(() => expect(stale).toHaveBeenCalled());

  readTimeline = fresh;
  dashboardData = dashboard();
  await act(async () => {
    await cache.invalidateQueries({ queryKey: ['thread-dashboard'] });
  });

  // Establish the overlap before choosing the order of the two replies.
  await waitFor(() => expect(fresh).toHaveBeenCalled());
  if (first === 'fresh') {
    await act(async () => {
      releaseFreshRead();
      await freshReadPending;
    });
    expect(await screen.findByText('Boundary note B')).toBeVisible();
  }
  await act(async () => {
    releaseStaleRead();
    await staleReadPending;
  });
  expect(screen.queryByText("Couldn't load this thread.")).not.toBeInTheDocument();
  expect(screen.queryByText("This conversation hasn't started yet.")).not.toBeInTheDocument();
  if (first === 'stale') {
    expect(document.querySelector('[aria-busy="true"]')).not.toBeNull();
    await act(async () => {
      releaseFreshRead();
      await freshReadPending;
    });
  }
  expect(await screen.findByText('Boundary note B')).toBeVisible();
  expect(screen.queryByText("Couldn't load this thread.")).not.toBeInTheDocument();
  expect(screen.queryByText("This conversation hasn't started yet.")).not.toBeInTheDocument();
  expect(document.querySelector('[aria-busy="true"]')).toBeNull();
});
