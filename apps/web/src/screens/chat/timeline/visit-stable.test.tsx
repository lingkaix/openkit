import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ThreadStream } from '../ThreadStream';
import {
  B,
  client,
  dashboard,
  EARLY,
  Frame,
  note,
  page,
  queryOwner,
  run,
  THREAD,
  WS,
} from './__fixtures__/tw9verify';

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
    <Frame api={client(operations)} cache={cache} entry={`/w/${WS}/t/${THREAD}`}>
      {leading}
      <ThreadStream workspaceId={WS} threadId={THREAD} mode="chat" anchor={{ kind: 'catch-up' }} />
    </Frame>
  );
}

const dividerName = 'New since you were here';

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
  await screen.findByText('All replies read');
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
  await screen.findByText('All replies read');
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
  await screen.findByText('All replies read');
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
  await screen.findByText('All replies read');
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
  const readDashboard = vi.fn(async () => ({ ...dashboard(), turns: [] }));
  renderChat(
    {
      'thread.timeline': async () => page([run([note('Boundary note B')])]),
      'thread.dashboard': readDashboard,
    },
    cache
  );
  await waitFor(() => expect(readDashboard.mock.calls.length).toBeGreaterThan(1));
  await waitFor(() => expect(screen.getByText('Boundary note B')).toBeVisible());
  expect(screen.queryByText("This conversation hasn't started yet.")).not.toBeInTheDocument();
});
