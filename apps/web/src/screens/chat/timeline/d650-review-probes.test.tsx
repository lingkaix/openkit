import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Composer } from '../../../primitives';
import { ThreadStream } from '../ThreadStream';
import {
  client,
  dashboard,
  Frame,
  note,
  page,
  queryOwner,
  RECENT,
  run,
  THREAD,
  TURN,
  WS,
} from './__fixtures__/tw9verify';
import { timelineCopy } from './copy';
import {
  ShortcutStubObserver,
  settleShortcutTimeline,
  shortcutApi,
  shortcutChord,
  shortcutDecisionRow,
  shortcutPage,
} from './shortcut-test-fixture';

const originalScrollIntoView = Element.prototype.scrollIntoView;
const owners: ReturnType<typeof queryOwner>[] = [];
let scrolled: Element[] = [];

function cache() {
  const value = queryOwner();
  owners.push(value);
  return value;
}

function deferred<T>() {
  let resolve: (value: T) => void = () => {};
  let reject: (reason?: unknown) => void = () => {};
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function renderTimeline(includeComposer = false) {
  return render(
    <Frame api={shortcutApi()} cache={cache()}>
      <ThreadStream workspaceId={WS} threadId={THREAD} mode="task" anchor={{ kind: 'catch-up' }} />
      {includeComposer ? (
        <div data-composer-dock="true">
          <Composer />
        </div>
      ) : null}
    </Frame>
  );
}

describe('D650 review regressions', () => {
  beforeEach(() => {
    scrolled = [];
    localStorage.clear();
    vi.stubGlobal('IntersectionObserver', ShortcutStubObserver);
    Element.prototype.scrollIntoView = function scrollIntoView() {
      scrolled.push(this);
    };
  });

  afterEach(() => {
    Element.prototype.scrollIntoView = originalScrollIntoView;
    cleanup();
    for (const cacheOwner of owners.splice(0)) cacheOwner.clear();
    localStorage.clear();
    vi.unstubAllGlobals();
  });

  it('leaves composer controls alone while they have keyboard focus', async () => {
    const user = userEvent.setup();
    renderTimeline(true);
    await settleShortcutTimeline();
    const composer = screen.getByRole('textbox', { name: 'Message' });
    await user.type(composer, 'Unsent draft');
    const discard = screen.getByRole('button', { name: 'Discard draft' });
    expect(discard).toBeEnabled();
    discard.focus();
    expect(discard).toHaveFocus();
    for (const digit of ['1', '2', '3', '4', '5']) await shortcutChord(user, digit);
    expect(discard).toHaveFocus();
    expect(document.querySelector('[data-timeline-lens="work"]')).not.toBeNull();
    expect(screen.queryByRole('dialog', { name: 'Timeline shortcuts' })).toBeNull();
  });

  it('leaves focus in the composer when a delayed latest request completes', async () => {
    const user = userEvent.setup();
    const initial = shortcutPage();
    initial.afterCursor = 'after-old-anchor';
    const latest = page([run([note('Returned from latest', RECENT, TURN)], TURN, 2)]);
    const pending = deferred<typeof latest>();
    const read = vi.fn(async (input: { anchor?: { kind?: string }; view?: string }) => {
      if (input.anchor?.kind === 'latest' && input.view !== 'items') return pending.promise;
      return initial;
    });
    render(
      <Frame
        api={client({
          'thread.timeline': read,
          'attention.list': async () => ({ items: [shortcutDecisionRow()] }),
        })}
        cache={cache()}
      >
        <ThreadStream
          workspaceId={WS}
          threadId={THREAD}
          mode="task"
          anchor={{ kind: 'catch-up' }}
        />
        <Composer />
      </Frame>
    );
    await settleShortcutTimeline();
    await shortcutChord(user, '2');
    await waitFor(() =>
      expect(read.mock.calls.some(([input]) => input.anchor?.kind === 'latest')).toBe(true)
    );
    const composer = screen.getByRole('textbox', { name: 'Message' });
    await user.type(composer, 'Keep typing');
    expect(composer).toHaveFocus();
    await act(async () => pending.resolve(latest));
    await screen.findByText('Returned from latest');
    expect(composer).toHaveFocus();
  });

  it('moves focus when a delayed latest request completes while the initiator waits', async () => {
    const user = userEvent.setup();
    const initial = shortcutPage();
    initial.afterCursor = 'after-old-anchor';
    const latest = page([run([note('Returned from latest', RECENT, TURN)], TURN, 2)]);
    const pending = deferred<typeof latest>();
    const read = vi.fn(async (input: { anchor?: { kind?: string }; view?: string }) => {
      if (input.anchor?.kind === 'latest' && input.view !== 'items') return pending.promise;
      return initial;
    });
    render(
      <Frame
        api={client({
          'thread.timeline': read,
          'attention.list': async () => ({ items: [shortcutDecisionRow()] }),
        })}
        cache={cache()}
      >
        <ThreadStream
          workspaceId={WS}
          threadId={THREAD}
          mode="task"
          anchor={{ kind: 'catch-up' }}
        />
      </Frame>
    );
    await settleShortcutTimeline();
    const firstItem = document
      .querySelector('[data-timeline-entry]')
      ?.querySelector<HTMLElement>('[id^="timeline-item-"]');
    expect(firstItem).not.toBeNull();
    firstItem?.focus();
    expect(firstItem).toHaveFocus();
    await shortcutChord(user, '2');
    await waitFor(() =>
      expect(read.mock.calls.some(([input]) => input.anchor?.kind === 'latest')).toBe(true)
    );
    expect(firstItem).toHaveFocus();
    await act(async () => pending.resolve(latest));
    await screen.findByText('Returned from latest');
    expect(firstItem?.isConnected).toBe(false);
    const entries = document.querySelectorAll('[data-timeline-entry]');
    await waitFor(() => expect(document.activeElement).toBe(entries.item(entries.length - 1)));
  });

  it('offers the same latest-focus command visibly when the latest window is already loaded', async () => {
    const user = userEvent.setup();
    render(
      <Frame api={shortcutApi()} cache={cache()}>
        <ThreadStream workspaceId={WS} threadId={THREAD} mode="task" anchor={{ kind: 'latest' }} />
      </Frame>
    );
    await settleShortcutTimeline();
    await shortcutChord(user, '2');
    const entries = document.querySelectorAll('[data-timeline-entry]');
    const target = entries.item(entries.length - 1);
    await waitFor(() => expect(document.activeElement).toBe(target));
    expect(screen.queryByRole('button', { name: timelineCopy.shortcutLatestEntry })).not.toBeNull();
  });

  it('does not advertise a divider jump in a fully read Assistant thread', async () => {
    const user = userEvent.setup();
    const onJumpToCatchUp = vi.fn();
    render(
      <Frame api={shortcutApi()} cache={cache()}>
        <ThreadStream
          workspaceId={WS}
          threadId={THREAD}
          mode="chat"
          anchor={{ kind: 'catch-up' }}
          onJumpToCatchUp={onJumpToCatchUp}
        />
      </Frame>
    );
    await settleShortcutTimeline();
    expect(document.querySelector('[data-catch-up-divider]')).toBeNull();
    const control = screen.queryByRole('button', { name: timelineCopy.newSinceHere });
    if (control) {
      await user.click(control);
      expect(onJumpToCatchUp).not.toHaveBeenCalled();
      expect(document.querySelector('[data-catch-up-divider]')).toBeNull();
    }
    expect(control).toBeNull();
  });

  it('ignores the catch-up divider shortcut in an empty thread', async () => {
    const user = userEvent.setup();
    const empty = { ...page([]), anchor: null, catchUpAnchor: null };
    const errors: unknown[] = [];
    const capture = (event: ErrorEvent) => {
      event.preventDefault();
      errors.push(event.error);
    };
    window.addEventListener('error', capture);
    try {
      render(
        <Frame
          api={client({
            'thread.dashboard': async () => ({ ...dashboard(), turns: [] }),
            'thread.timeline': async () => empty,
          })}
          cache={cache()}
        >
          <ThreadStream
            workspaceId={WS}
            threadId={THREAD}
            mode="task"
            anchor={{ kind: 'latest' }}
          />
        </Frame>
      );
      await screen.findByText(timelineCopy.emptyTaskTitle);
      expect(document.querySelector('[data-timeline-entry]')).toBeNull();
      await shortcutChord(user, '3');
      expect(errors).toEqual([]);
    } finally {
      window.removeEventListener('error', capture);
    }
  });

  it('ignores the catch-up divider shortcut while the empty route is loading', async () => {
    const user = userEvent.setup();
    const empty = { ...page([]), anchor: null, catchUpAnchor: null };
    const pending = deferred<typeof empty>();
    const errors: unknown[] = [];
    const capture = (event: ErrorEvent) => {
      event.preventDefault();
      errors.push(event.error);
    };
    window.addEventListener('error', capture);
    try {
      render(
        <Frame
          api={client({
            'thread.dashboard': async () => ({ ...dashboard(), turns: [] }),
            'thread.timeline': async () => pending.promise,
          })}
          cache={cache()}
        >
          <ThreadStream
            workspaceId={WS}
            threadId={THREAD}
            mode="task"
            anchor={{ kind: 'latest' }}
          />
        </Frame>
      );
      await shortcutChord(user, '3');
      expect(errors).toEqual([]);
      await act(async () => pending.resolve(empty));
      await screen.findByText(timelineCopy.emptyTaskTitle);
      await shortcutChord(user, '3');
      expect(errors).toEqual([]);
    } finally {
      window.removeEventListener('error', capture);
    }
  });

  it('does not open Timeline shortcuts from Shift+Slash outside the timeline', async () => {
    render(
      <Frame api={shortcutApi()} cache={cache()}>
        <button type="button">Outside action</button>
        <ThreadStream
          workspaceId={WS}
          threadId={THREAD}
          mode="task"
          anchor={{ kind: 'catch-up' }}
        />
      </Frame>
    );
    await settleShortcutTimeline();
    const button = screen.getByRole('button', { name: 'Outside action' });
    button.focus();
    button.dispatchEvent(
      new KeyboardEvent('keydown', {
        bubbles: true,
        cancelable: true,
        key: '?',
        code: 'Slash',
        shiftKey: true,
      })
    );
    await act(async () => {});
    expect(button).toHaveFocus();
    expect(screen.queryByRole('dialog', { name: 'Timeline shortcuts' })).toBeNull();
  });
});
