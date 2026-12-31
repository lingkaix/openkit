import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { deferred } from '../../../test/deferred';
import { ThreadScreen } from '../ThreadScreen';
import { AT, client, note, page, run, THREAD, USER, WS } from './__fixtures__/tw9verify';
import { Harness, queryOwner } from './__fixtures__/tw57fix';

const REPLIES = [1, 2, 3].map((number) => ({
  id: `it_00000000-0000-7000-8000-00000000002${number}`,
  turnId: `tu_00000000-0000-7000-8000-00000000002${number}`,
  text: `Reply ${number}`,
}));
const FIRST = REPLIES[0]!;
const SECOND = REPLIES[1]!;
const THIRD = REPLIES[2]!;

const caches: ReturnType<typeof queryOwner>[] = [];
const watched = new Map<Element, Set<(entries: IntersectionObserverEntry[]) => void>>();

beforeEach(() => {
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      private readonly report: (entries: IntersectionObserverEntry[]) => void;
      constructor(report: (entries: IntersectionObserverEntry[]) => void) {
        this.report = report;
      }
      observe(target: Element) {
        watched.set(target, (watched.get(target) ?? new Set()).add(this.report));
      }
      unobserve(target: Element) {
        watched.get(target)?.delete(this.report);
      }
      disconnect() {
        for (const reports of watched.values()) reports.delete(this.report);
      }
    }
  );
});

afterEach(() => {
  cleanup();
  for (const cache of caches.splice(0)) cache.clear();
  watched.clear();
  vi.unstubAllGlobals();
});

/** Tells the page where the body of this reply is. */
function place(text: string, where: 'above' | 'in view' | 'below') {
  act(() => {
    for (const [target, reports] of watched) {
      if (target.textContent?.trim() !== text) continue;
      const visible = where === 'in view';
      for (const report of [...reports])
        report([
          {
            target,
            isIntersecting: visible,
            intersectionRatio: visible ? 1 : 0,
            boundingClientRect: { top: where === 'above' ? -500 : where === 'below' ? 5000 : 0 },
          } as unknown as IntersectionObserverEntry,
        ]);
    }
  });
}

/** Opens a Thread with three replies on its own page. Those in `unread` are not read yet. */
async function open(unread: Set<string>, mark = vi.fn()) {
  const cache = queryOwner();
  caches.push(cache);
  mark.mockImplementation(async (input: { itemIds?: string[] }) => {
    for (const id of input.itemIds ?? [...unread]) unread.delete(id);
    return input.itemIds
      ? { scope: 'window', acknowledgedItemIds: input.itemIds }
      : { scope: 'thread', acknowledgedCount: 1 };
  });
  const api = client({
    'caller.read': async () => ({ userId: USER }),
    'workspace.list': async () => ({
      items: [
        {
          workspace: { id: WS, name: 'Release', kind: 'general' },
          membershipStatus: 'active',
          accessCause: 'membership',
          isOwner: true,
          ownerUserId: USER,
          membershipRevision: 1,
          registryRevision: 1,
        },
      ],
    }),
    'thread.timeline': async () =>
      page(
        REPLIES.map((reply, index) =>
          run([note(reply.text, reply.id, reply.turnId)], reply.turnId, index + 1)
        )
      ),
    'thread.read-state': async ({ itemIds }: { itemIds: string[] }) => ({
      scope: 'window',
      readItemIds: itemIds.filter((id) => !unread.has(id)),
      unreadItemIds: itemIds.filter((id) => unread.has(id)),
    }),
    'thread.mark-read': mark,
    'conversation.navigation': async () => ({
      items: [
        {
          thread: { id: THREAD, name: null },
          activity: 'chat',
          state: 'idle',
          lastActivityAt: AT,
          unreadCount: unread.size,
        },
      ],
      nextCursor: null,
    }),
  });
  render(
    <Harness api={api} cache={cache} entry={`/w/${WS}/t/${THREAD}`}>
      <Routes>
        <Route path="/w/:workspaceId/t/:threadId" element={<ThreadScreen mode="chat" />} />
      </Routes>
    </Harness>
  );
  await screen.findByText(THIRD.text);
  await waitFor(() => expect(cache.isFetching()).toBe(0));
  return { mark, unread };
}

const control = () => screen.queryByRole('button', { name: /new repl(y|ies)$/ });

async function menuItem(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole('button', { name: 'More' }));
  await screen.findByRole('menuitem', { name: 'Rename thread' });
  return screen.queryByRole('menuitem', { name: 'Mark read' });
}

it('counts only the unread replies below the view, and goes to the first of them', async () => {
  const user = userEvent.setup();
  const { mark } = await open(new Set(REPLIES.map((reply) => reply.id)));
  expect(control()).toBeNull();

  place(FIRST.text, 'above');
  expect(control()).toBeNull();
  place(THIRD.text, 'below');
  expect(control()).toHaveAccessibleName('1 new reply');
  place(SECOND.text, 'below');
  expect(control()).toHaveAccessibleName('2 new replies');
  expect(mark).not.toHaveBeenCalled();

  await user.click(control()!);
  expect(document.getElementById(`timeline-item-${SECOND.id}`)).toHaveFocus();
  expect(mark).not.toHaveBeenCalled();

  place(SECOND.text, 'in view');
  await waitFor(() =>
    expect(mark).toHaveBeenCalledWith({
      workspaceId: WS,
      threadId: THREAD,
      itemIds: [SECOND.id],
    })
  );
  await waitFor(() => expect(control()).toHaveAccessibleName('1 new reply'));
  place(THIRD.text, 'in view');
  await waitFor(() => expect(control()).toBeNull());
});

it('offers no control for a reply that is in view, also while its receipt is on the way', async () => {
  const receipt = deferred<unknown>();
  const { mark } = await open(new Set([THIRD.id]));
  mark.mockImplementation(() => receipt.promise);
  place(THIRD.text, 'in view');
  await waitFor(() => expect(mark).toHaveBeenCalledOnce());
  expect(control()).toBeNull();
  expect(screen.queryByRole('button', { name: 'Mark read' })).toBeNull();
  expect(screen.queryByText(/new repl/)).toBeNull();
  await act(async () => receipt.resolve({ scope: 'window', acknowledgedItemIds: [THIRD.id] }));
});

it('marks the whole Thread read from its menu, which offers this only while a reply is unread', async () => {
  const user = userEvent.setup();
  const { mark } = await open(new Set([FIRST.id, THIRD.id]));
  expect(screen.queryByRole('button', { name: 'Mark read' })).toBeNull();
  const item = await menuItem(user);
  expect(item).toBeVisible();
  await user.click(item!);
  await waitFor(() =>
    expect(mark).toHaveBeenCalledWith(
      { workspaceId: WS, threadId: THREAD },
      { requestId: expect.any(String) }
    )
  );
  await waitFor(async () => {
    expect(await menuItem(user)).toBeNull();
    await user.keyboard('{Escape}');
  });
});

it('shows a failed receipt beside the control, and repeats the same request', async () => {
  const user = userEvent.setup();
  const { mark } = await open(new Set([SECOND.id, THIRD.id]));
  place(THIRD.text, 'below');
  mark.mockRejectedValueOnce(new Error('Receipt not saved'));
  place(SECOND.text, 'in view');
  const failure = await screen.findByText('Read state was not saved.');
  expect(failure).toBeVisible();
  expect(control()).toHaveAccessibleName('1 new reply');
  const alert = failure.closest<HTMLElement>('[role="alert"]')!;
  await user.click(within(alert).getByRole('button', { name: 'Try again' }));
  await waitFor(() => expect(mark).toHaveBeenCalledTimes(2));
  expect(mark.mock.calls[1]).toEqual(mark.mock.calls[0]);
  await waitFor(() => expect(screen.queryByText('Read state was not saved.')).toBeNull());
  await waitFor(() => expect(control()).toHaveAccessibleName('1 new reply'));
});
