import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CoreClient } from '@openkit/core-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CoreClientProvider } from '../../app/core-client';
import { leaveChange, lookAgain, repeatLabel, unknownOutcome } from '../../test/sent-change';
import { chatKeys } from './data';
import { READ_STATE_CHUNK, readThreadWindowState } from './ThreadReadReceipts';
import { ThreadStream } from './ThreadStream';
import {
  Harness,
  ITEM,
  message,
  page,
  queryOwner,
  THREAD,
  TURN,
  client as timelineClient,
  WS,
} from './timeline/__fixtures__/tw57fix';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('displayed conversation receipts', () => {
  it('does not attach a read observer to an oversized replacement notice', async () => {
    const observers: Array<{ callback: IntersectionObserverCallback; targets: Set<Element> }> = [];
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        private state: (typeof observers)[number];
        constructor(callback: IntersectionObserverCallback) {
          this.state = { callback, targets: new Set() };
          observers.push(this.state);
        }
        observe(target: Element) {
          this.state.targets.add(target);
        }
        disconnect() {
          this.state.targets.clear();
        }
        unobserve(target: Element) {
          this.state.targets.delete(target);
        }
      }
    );
    const large = 'x'.repeat(1_000_001);
    const read = vi.fn(async () => ({
      scope: 'window',
      readItemIds: [],
      unreadItemIds: ['large'],
    }));
    const mark = vi.fn(async () => ({ scope: 'window' as const, acknowledgedItemIds: ['large'] }));
    const client = {
      core: { meta: async () => ({}) },
      operations: {
        'thread.items': async () => ({
          items: [
            {
              id: 'large',
              owner: { kind: 'workspace', workspaceId: 'workspace' },
              threadId: 'thread',
              turnId: 'turn-large',
              type: 'assistant-message',
              status: 'completed',
              text: large,
            },
          ],
          nextCursor: null,
        }),
        'thread.dashboard': async () => ({ viewerUserId: 'viewer', turns: [], participants: [] }),
        'conversation.navigation': async () => ({ items: [], nextCursor: null }),
        'thread.read-state': read,
        'thread.mark-read': mark,
      },
    } as unknown as CoreClient;
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <CoreClientProvider client={client}>
          <ThreadStream workspaceId="workspace" threadId="thread" />
        </CoreClientProvider>
      </QueryClientProvider>
    );
    await screen.findByText('This output is over 1 MB.');
    await waitFor(() => expect(read).toHaveBeenCalled());
    expect(screen.queryByText(large)).not.toBeInTheDocument();
    const observedNotice = observers.some((observer) =>
      [...observer.targets].some((element) =>
        element.textContent?.includes('This output is over 1 MB.')
      )
    );
    expect(observedNotice).toBe(false);
    act(() => {
      for (const observer of observers) {
        for (const target of observer.targets) {
          observer.callback(
            [{ target, isIntersecting: true, intersectionRatio: 1 } as IntersectionObserverEntry],
            {} as IntersectionObserver
          );
        }
      }
    });
    expect(mark).not.toHaveBeenCalled();
  });

  it('keeps prefetch and hidden or offscreen bodies unread, then records a visible body or explicit Mark read', async () => {
    const observers: Array<{ callback: IntersectionObserverCallback; targets: Set<Element> }> = [];
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        private state: (typeof observers)[number];
        constructor(callback: IntersectionObserverCallback) {
          this.state = { callback, targets: new Set() };
          observers.push(this.state);
        }
        observe(target: Element) {
          this.state.targets.add(target);
        }
        disconnect() {
          this.state.targets.clear();
        }
        unobserve(target: Element) {
          this.state.targets.delete(target);
        }
      }
    );
    let visibility: DocumentVisibilityState = 'visible';
    vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
    const readIds = new Set<string>();
    const state = () => ({
      scope: 'window',
      readItemIds: [...readIds],
      unreadItemIds: ['first', 'second'].filter((id) => !readIds.has(id)),
    });
    const read = vi.fn(async () => state());
    let rejectSave = true;
    const mark = vi.fn(async (input: { itemIds?: string[] }) => {
      if (rejectSave) {
        rejectSave = false;
        throw new Error('Save unavailable');
      }
      for (const id of input.itemIds ?? ['first', 'second']) readIds.add(id);
      return input.itemIds
        ? { scope: 'window' as const, acknowledgedItemIds: input.itemIds }
        : { scope: 'thread' as const, acknowledgedCount: 2 };
    });
    const client = {
      core: { meta: async () => ({}) },
      operations: {
        'thread.items': async () => ({
          items: ['first', 'second'].map((id) => ({
            id,
            owner: { kind: 'workspace', workspaceId: 'workspace' },
            threadId: 'thread',
            turnId: `turn-${id}`,
            type: 'assistant-message',
            status: 'completed',
            text: `${id} reply`,
          })),
          nextCursor: null,
        }),
        'thread.dashboard': async () => ({ viewerUserId: 'viewer', turns: [], participants: [] }),
        'conversation.navigation': async () => ({
          items: [
            {
              thread: { id: 'thread' },
              activity: 'chat' as const,
              state: 'idle' as const,
              lastActivityAt: '2026-01-01T00:00:00.000Z',
              unreadCount: ['first', 'second'].filter((id) => !readIds.has(id)).length,
            },
          ],
          nextCursor: null,
        }),
        'thread.read-state': read,
        'thread.mark-read': mark,
      },
    } as unknown as CoreClient;
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <CoreClientProvider client={client}>
          <ThreadStream workspaceId="workspace" threadId="thread" />
        </CoreClientProvider>
      </QueryClientProvider>
    );
    await screen.findByText('first reply');
    await waitFor(() => expect(read).toHaveBeenCalled());
    expect(mark).not.toHaveBeenCalled();
    await waitFor(() =>
      expect(
        observers.some((observer) =>
          [...observer.targets].some((element) => element.textContent?.trim() === 'first reply')
        )
      ).toBe(true)
    );
    const emitFirst = (intersecting: boolean) =>
      act(() => {
        for (const observer of observers) {
          const target = [...observer.targets].find(
            (element) => element.textContent?.trim() === 'first reply'
          );
          if (target)
            observer.callback(
              [
                {
                  target,
                  isIntersecting: intersecting,
                  intersectionRatio: intersecting ? 1 : 0,
                } as IntersectionObserverEntry,
              ],
              {} as IntersectionObserver
            );
        }
      });
    emitFirst(false);
    visibility = 'hidden';
    emitFirst(true);
    expect(mark).not.toHaveBeenCalled();
    visibility = 'visible';
    act(() => document.dispatchEvent(new Event('visibilitychange')));
    emitFirst(true);
    await waitFor(() =>
      expect(mark).toHaveBeenCalledWith({
        workspaceId: 'workspace',
        threadId: 'thread',
        itemIds: ['first'],
      })
    );
    await screen.findByText('Read state was not saved.');
    expect(readIds.size).toBe(0);
    await userEvent.setup().click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(mark).toHaveBeenCalledTimes(2));
    expect(mark).toHaveBeenLastCalledWith({
      workspaceId: 'workspace',
      threadId: 'thread',
      itemIds: ['first'],
    });
    await waitFor(() => expect(readIds.has('first')).toBe(true));
    expect(readIds.has('second')).toBe(false);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Mark read' })).toBeEnabled());
    const markRead = screen.getByRole('button', { name: 'Mark read' });
    const dock = markRead.closest('[data-read-dock="bar"]');
    expect(dock).not.toBeNull();
    expect(dock).toHaveClass('justify-start');
    expect(markRead.className).toContain('self-start');
    await userEvent.setup().click(markRead);
    await waitFor(() =>
      expect(mark).toHaveBeenCalledWith(
        { workspaceId: 'workspace', threadId: 'thread' },
        { requestId: expect.any(String) }
      )
    );
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Mark read' })).toBeNull());
    queryClient.clear();
  });
  it('keeps a later reply unread when the answer to Mark read was lost', async () => {
    const user = userEvent.setup();
    const replies = ['first'];
    const unread = new Set(replies);
    const read = vi.fn(async () => ({
      scope: 'window',
      readItemIds: replies.filter((id) => !unread.has(id)),
      unreadItemIds: [...unread],
    }));
    const navigation = vi.fn(async () => ({
      items: [
        {
          thread: { id: THREAD },
          activity: 'chat',
          state: 'idle',
          lastActivityAt: '2026-01-01T00:00:00.000Z',
          unreadCount: unread.size,
        },
      ],
      nextCursor: null,
    }));
    const mark = vi
      .fn()
      .mockImplementationOnce(async () => {
        unread.clear();
        throw new TypeError('No response');
      })
      .mockImplementationOnce(async () => {
        unread.clear();
        return { scope: 'thread', acknowledgedCount: 1 };
      });
    const client = {
      core: { meta: async () => ({}) },
      operations: {
        'thread.items': async () => ({
          items: replies.map((id) => ({ ...message(`${id} reply`), id, turnId: `turn-${id}` })),
          nextCursor: null,
        }),
        'thread.dashboard': async () => ({ viewerUserId: 'viewer', turns: [], participants: [] }),
        'conversation.navigation': navigation,
        'thread.read-state': read,
        'thread.mark-read': mark,
      },
    } as unknown as CoreClient;
    const cache = queryOwner();
    render(
      <QueryClientProvider client={cache}>
        <CoreClientProvider client={client}>
          <ThreadStream workspaceId={WS} threadId={THREAD} />
        </CoreClientProvider>
      </QueryClientProvider>
    );
    await screen.findByText('first reply');
    await user.click(await screen.findByRole('button', { name: 'Mark read' }));
    await screen.findByText(unknownOutcome.read);
    expect(mark).toHaveBeenCalledExactlyOnceWith(
      { workspaceId: WS, threadId: THREAD },
      { requestId: expect.any(String) }
    );
    const first = mark.mock.calls[0][1].requestId;
    replies.push('later');
    unread.add('later');
    await act(async () => {
      await cache.invalidateQueries({ queryKey: chatKeys.items(WS, THREAD) });
    });
    await screen.findByText('later reply');
    const reads = read.mock.calls.length;
    const lists = navigation.mock.calls.length;
    const notice = within(screen.getByRole('alert'));
    expect(notice.queryByRole('button', { name: repeatLabel })).toBeNull();
    await lookAgain(user, notice);
    await waitFor(() => {
      expect(read.mock.calls.length).toBeGreaterThan(reads);
      expect(navigation.mock.calls.length).toBeGreaterThan(lists);
    });
    expect(await notice.findByText('1 new reply')).toBeVisible();
    expect(screen.getByText('later reply')).toBeVisible();
    expect(mark).toHaveBeenCalledOnce();
    expect(screen.getByRole('button', { name: 'Mark read' })).toBeDisabled();
    await leaveChange(user, notice);
    expect(mark).toHaveBeenCalledOnce();
    await user.click(screen.getByRole('button', { name: 'Mark read' }));
    await waitFor(() => expect(mark).toHaveBeenCalledTimes(2));
    expect(mark.mock.calls[1][1].requestId).toEqual(expect.any(String));
    expect(mark.mock.calls[1][1].requestId).not.toBe(first);
  });
  it.each([
    {
      label: 'server-owned dashboard',
      threadOwner: { kind: 'server' as const },
      expectUnavailableBanner: false,
    },
    {
      label: 'workspace-owned dashboard',
      threadOwner: { kind: 'workspace' as const, workspaceId: 'workspace' },
      expectUnavailableBanner: true,
    },
  ])(
    'focus admission for $label with empty turns',
    async ({ threadOwner, expectUnavailableBanner }) => {
      const dashboard = vi.fn(async () => ({
        thread: {
          id: 'thread',
          owner: threadOwner,
          name: null,
          preview: 'Thread preview',
          status: 'active' as const,
          entryPath: 'conversation' as const,
          visibility: threadOwner.kind === 'server' ? ('server' as const) : ('workspace' as const),
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
        turns: [],
        participants: [],
        viewerUserId: 'viewer',
      }));
      const client = {
        core: { meta: async () => ({}) },
        operations: {
          'thread.items': async () => ({
            items: [
              {
                id: 'first',
                owner: { kind: 'workspace', workspaceId: 'workspace' },
                threadId: 'thread',
                turnId: 'turn',
                type: 'assistant-message',
                status: 'completed',
                text: 'first reply',
              },
            ],
            nextCursor: null,
          }),
          'thread.dashboard': dashboard,
          'conversation.navigation': async () => ({
            items: [
              {
                thread: { id: 'thread' },
                activity: 'chat' as const,
                state: 'idle' as const,
                lastActivityAt: '2026-01-01T00:00:00.000Z',
                unreadCount: 1,
              },
            ],
            nextCursor: null,
          }),
          'thread.read-state': async () => ({
            scope: 'window',
            readItemIds: [],
            unreadItemIds: ['first'],
          }),
          'thread.mark-read': async () => ({ scope: 'window', acknowledgedItemIds: ['first'] }),
        },
      } as unknown as CoreClient;
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
      });
      render(
        <QueryClientProvider client={queryClient}>
          <CoreClientProvider client={client}>
            <ThreadStream workspaceId="workspace" threadId="thread" focusTurnId="focus-turn" />
          </CoreClientProvider>
        </QueryClientProvider>
      );
      await screen.findByText('first reply');
      await waitFor(() => expect(dashboard).toHaveBeenCalled());
      const unavailableCopy = 'This run is not in this conversation.';
      if (expectUnavailableBanner) {
        expect(await screen.findByText(unavailableCopy)).toBeInTheDocument();
      } else {
        await waitFor(() => expect(screen.queryByText(unavailableCopy)).not.toBeInTheDocument());
      }
      queryClient.clear();
    }
  );
});

function sourceFiles(dir: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'dist') continue;
      found.push(...sourceFiles(path));
    } else if (/\.(ts|tsx)$/.test(entry.name)) found.push(path);
  }
  return found;
}

describe('windowed thread.read-state', () => {
  it('chunks at 200, unions the windows, and issues no request for zero ids', async () => {
    const calls: string[][] = [];
    const client = {
      operations: {
        'thread.read-state': async (input: { itemIds?: string[] }) => {
          const itemIds = input.itemIds ?? [];
          calls.push(itemIds);
          return { scope: 'window' as const, readItemIds: [], unreadItemIds: itemIds };
        },
      },
    } as unknown as CoreClient;
    const ids = Array.from({ length: READ_STATE_CHUNK + 1 }, (_, index) => `it_${index}`);
    const page = await readThreadWindowState(client, 'workspace', 'thread', ids);
    expect(calls).toEqual([ids.slice(0, READ_STATE_CHUNK), ids.slice(READ_STATE_CHUNK)]);
    expect(page).toEqual({ scope: 'window', readItemIds: [], unreadItemIds: ids });
    const idle = vi.fn();
    const emptyClient = {
      operations: { 'thread.read-state': idle },
    } as unknown as CoreClient;
    await expect(readThreadWindowState(emptyClient, 'workspace', 'thread', [])).resolves.toEqual({
      scope: 'window',
      readItemIds: [],
      unreadItemIds: [],
    });
    expect(idle).not.toHaveBeenCalled();
  });

  it('passes itemIds on every Web thread.read-state call', () => {
    const web = join(dirname(fileURLToPath(import.meta.url)), '../../..');
    const calls: string[] = [];
    for (const file of sourceFiles(web)) {
      const source = readFileSync(file, 'utf8');
      const pattern = /operations\[['"]thread\.read-state['"]\]\(/g;
      for (const match of source.matchAll(pattern)) {
        const call = source.slice(match.index ?? 0, source.indexOf(')', match.index ?? 0) + 1);
        calls.push(call);
        expect(call, file).toContain('itemIds');
        expect(call, file).not.toMatch(/itemIds:\s*\[\s*\]/);
      }
    }
    expect(calls.length).toBeGreaterThan(0);
  });
});

function unreadAnswer(preview = false) {
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  vi.stubGlobal('matchMedia', () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      private notify: IntersectionObserverCallback;
      constructor(notify: IntersectionObserverCallback) {
        this.notify = notify;
      }
      observe(target: Element) {
        if (target.textContent?.trim() === 'Answer behind the sheet') {
          this.notify(
            [{ target, isIntersecting: true, intersectionRatio: 1 } as IntersectionObserverEntry],
            this as unknown as IntersectionObserver
          );
        }
      }
      disconnect() {}
      unobserve() {}
    }
  );
  const mark = vi.fn(async () => ({ scope: 'window', acknowledgedItemIds: [ITEM] }));
  const cache = queryOwner();
  const text = 'Answer behind the sheet';
  const answer = page(text);
  if (preview) {
    answer.runs[0]!.narrative[0]!.detail = {
      kind: 'preview',
      field: 'text',
      text: 'Answer',
      truncated: true,
      sizeBytes: text.length,
      side: 'head',
    };
  }
  const api = timelineClient({
    'thread.timeline': async () => answer,
    'conversation.navigation': async () => ({
      items: [{ thread: { id: THREAD }, unreadCount: 1 }],
      nextCursor: null,
    }),
    'thread.item-body': async () => ({
      workspaceId: WS,
      threadId: THREAD,
      turnId: TURN,
      item: message(text),
    }),
    'thread.read-state': async () => ({
      scope: 'window',
      readItemIds: [],
      unreadItemIds: mark.mock.calls.length ? [] : [ITEM],
    }),
    'thread.mark-read': mark,
  });
  const stream = (inspectTurnId: string | null) => (
    <Harness api={api} cache={cache}>
      <ThreadStream
        workspaceId={WS}
        threadId={THREAD}
        mode="task"
        sheets={{
          phone: true,
          inspectTurnId,
          stepsTurnId: null,
          decisionId: null,
          under: null,
          open: vi.fn(),
          close: vi.fn(),
        }}
      />
    </Harness>
  );
  return { stream, cache, mark };
}

it('keeps an answer unread behind phone run details until it is revealed', async () => {
  const { stream, cache, mark } = unreadAnswer();
  const view = render(stream(TURN));
  await screen.findByText('Answer behind the sheet');
  await userEvent.setup().click(await screen.findByRole('button', { name: 'Expand' }));
  await screen.findByRole('button', { name: 'Mark read', hidden: true });
  expect(mark).not.toHaveBeenCalled();
  view.rerender(stream(null));
  await waitFor(() =>
    expect(mark).toHaveBeenCalledWith(expect.objectContaining({ itemIds: [ITEM] }))
  );
  view.unmount();
  cache.clear();
});

it('records the displayed body of a reply expanded from a preview', async () => {
  const { stream, cache, mark } = unreadAnswer(true);
  const view = render(stream(null));
  await screen.findByRole('button', { name: 'Mark read' });
  const expand = await screen.findByRole('button', { name: 'Show the full text' });
  expect(mark).not.toHaveBeenCalled();
  await userEvent.click(expand);
  await screen.findByText('Answer behind the sheet');
  await waitFor(() =>
    expect(mark).toHaveBeenCalledWith(expect.objectContaining({ itemIds: [ITEM] }))
  );
  view.unmount();
  cache.clear();
});
