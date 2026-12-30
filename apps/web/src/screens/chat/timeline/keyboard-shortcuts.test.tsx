import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Composer } from '../../../primitives';
import { ThreadStream } from '../ThreadStream';
import { THREAD, WS } from './__fixtures__/tw9verify';
import { Harness, queryOwner } from './__fixtures__/tw57fix';
import { timelineCopy } from './copy';
import {
  SHORTCUT_QUESTION_ITEM,
  ShortcutStubObserver,
  settleShortcutTimeline,
  shortcutApi,
  shortcutChord,
} from './shortcut-test-fixture';

const QUESTION_ITEM = SHORTCUT_QUESTION_ITEM;
const originalScrollIntoView = Element.prototype.scrollIntoView;
const owners: ReturnType<typeof queryOwner>[] = [];
let scrolled: Element[] = [];

function cache() {
  const value = queryOwner();
  owners.push(value);
  return value;
}

function renderTimeline(includeComposer = false) {
  return render(
    <Harness api={shortcutApi()} cache={cache()}>
      <ThreadStream workspaceId={WS} threadId={THREAD} mode="task" anchor={{ kind: 'catch-up' }} />
      {includeComposer ? (
        <div data-composer-dock="true">
          <Composer />
        </div>
      ) : null}
    </Harness>
  );
}

describe('timeline keyboard shortcuts', () => {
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

  it('moves focus and scrolls to the next decision', async () => {
    const user = userEvent.setup();
    renderTimeline();
    await settleShortcutTimeline();
    await shortcutChord(user, '1');
    const target = document.getElementById(`timeline-item-${QUESTION_ITEM}`);
    await waitFor(() => expect(document.activeElement).toBe(target));
    expect(target).not.toBeNull();
    expect(scrolled).toContain(target);
  });

  it('moves focus and scrolls to the latest entry', async () => {
    const user = userEvent.setup();
    renderTimeline();
    await settleShortcutTimeline();
    const entries = document.querySelectorAll('[data-timeline-entry]');
    const target = entries.item(entries.length - 1);
    await shortcutChord(user, '2');
    await waitFor(() => expect(document.activeElement).toBe(target));
    expect(scrolled).toContain(target);
  });

  it('moves focus and scrolls to the new-entries divider', async () => {
    const user = userEvent.setup();
    renderTimeline();
    await settleShortcutTimeline();
    const target = document.querySelector('[data-catch-up-divider]');
    expect(target).not.toBeNull();
    await user.click(document.body);
    await shortcutChord(user, '3');
    await waitFor(() => expect(document.activeElement).toBe(target));
    expect(scrolled).toContain(target);
  });

  it('toggles the lens and focuses the selected visible control', async () => {
    const user = userEvent.setup();
    renderTimeline();
    await settleShortcutTimeline();
    expect(document.querySelector('[data-timeline-lens="work"]')).not.toBeNull();
    await shortcutChord(user, '4');
    await waitFor(() =>
      expect(document.querySelector('[data-timeline-lens="full"]')).not.toBeNull()
    );
    const full = screen.getByRole('button', { name: timelineCopy.lensFullName });
    expect(document.activeElement).toBe(full);
    expect(localStorage.getItem('openkit.timeline.lens')).toBe('full');
  });

  it('does nothing inside the composer', async () => {
    const user = userEvent.setup();
    renderTimeline(true);
    await settleShortcutTimeline();
    scrolled = [];
    const composer = screen.getByRole('textbox', { name: 'Message' });
    composer.focus();
    for (const digit of ['1', '2', '3', '4', '5']) await shortcutChord(user, digit);
    expect(document.activeElement).toBe(composer);
    expect(screen.queryByRole('dialog', { name: 'Timeline shortcuts' })).toBeNull();
    expect(document.querySelector('[data-timeline-lens="work"]')).not.toBeNull();
    expect(scrolled).toEqual([]);
  });

  it('opens and closes the help sheet by keyboard and restores focus', async () => {
    const user = userEvent.setup();
    renderTimeline();
    await settleShortcutTimeline();
    const start = screen.getByRole('button', { name: timelineCopy.lensWorkName });
    start.focus();
    await shortcutChord(user, '5');
    const dialog = await screen.findByRole('dialog', { name: 'Timeline shortcuts' });
    expect(dialog).toHaveTextContent('Next decision');
    expect(dialog).toHaveTextContent('Latest entry');
    expect(dialog).toHaveTextContent('New-entries divider');
    expect(dialog).toHaveTextContent('Toggle Summary or All activity');
    expect(dialog).toHaveTextContent('Ctrl+Shift+1');
    expect(dialog).toHaveTextContent('Ctrl+Shift+4');
    expect(dialog).toHaveTextContent('Ctrl+Shift+5');
    await user.keyboard('{Escape}');
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Timeline shortcuts' })).toBeNull()
    );
    await waitFor(() => expect(document.activeElement).toBe(start));
  });

  it('does not steal focus back to the divider on later renders', async () => {
    const user = userEvent.setup();
    renderTimeline(true);
    await settleShortcutTimeline();
    await shortcutChord(user, '3');
    const divider = document.querySelector('[data-catch-up-divider]');
    await waitFor(() => expect(document.activeElement).toBe(divider));
    const composer = screen.getByRole('textbox', { name: 'Message' });
    composer.focus();
    await user.click(screen.getByRole('button', { name: timelineCopy.lensFullName }));
    await waitFor(() =>
      expect(document.querySelector('[data-timeline-lens="full"]')).not.toBeNull()
    );
    expect(document.activeElement).not.toBe(divider);
  });

  it('exposes the shortcut on its visible jump, lens, divider, and help controls', async () => {
    renderTimeline();
    await settleShortcutTimeline();
    expect(screen.getByRole('button', { name: timelineCopy.jumpToLatest })).toHaveAttribute(
      'aria-keyshortcuts',
      'Control+Shift+2'
    );
    expect(screen.getByRole('link', { name: timelineCopy.newSinceHere })).toHaveAttribute(
      'aria-keyshortcuts',
      'Control+Shift+3'
    );
    expect(screen.getByRole('button', { name: timelineCopy.lensWorkName })).toHaveAttribute(
      'aria-keyshortcuts',
      'Control+Shift+4'
    );
    expect(screen.getByRole('button', { name: timelineCopy.shortcutLatestEntry })).toHaveAttribute(
      'aria-keyshortcuts',
      'Control+Shift+2'
    );
    expect(screen.getByRole('button', { name: 'Timeline shortcuts' })).toHaveAttribute(
      'aria-keyshortcuts',
      'Control+Shift+5'
    );
  });

  it('opens the help sheet from its visible control', async () => {
    const user = userEvent.setup();
    renderTimeline();
    await settleShortcutTimeline();
    await user.click(screen.getByRole('button', { name: 'Timeline shortcuts' }));
    expect(await screen.findByRole('dialog', { name: 'Timeline shortcuts' })).toBeVisible();
  });
});
