import { ListHumanAttentionResponseSchema, type TimelineItem } from '@openkit/app-api-schemas';
import { ItemSchema } from '@openkit/protocol';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Composer } from '../../../primitives';
import { ThreadStream } from '../ThreadStream';
import {
  AT,
  client,
  EARLY,
  Frame,
  note,
  page,
  queryOwner,
  RECENT,
  run,
  THREAD,
  TURN,
  USER,
  WS,
} from './__fixtures__/tw9verify';
import { timelineCopy } from './copy';

const EARLIER_TURN = 'tu_00000000-0000-7000-8000-000000000011';
const QUESTION_ITEM = 'it_00000000-0000-7000-8000-000000000010';
const originalScrollIntoView = Element.prototype.scrollIntoView;
const owners: ReturnType<typeof queryOwner>[] = [];
let scrolled: Element[] = [];

function cache() {
  const value = queryOwner();
  owners.push(value);
  return value;
}

class StubObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

function question(): TimelineItem {
  const value = ItemSchema.parse({
    id: QUESTION_ITEM,
    owner: { kind: 'workspace', workspaceId: WS },
    threadId: THREAD,
    turnId: TURN,
    type: 'user-input-request',
    status: 'completed',
    responsibleUserId: USER,
    userInputRequestId: 'q-open',
    prompt: 'Which date format should the export use?',
    questions: [
      {
        id: 'format',
        header: 'Format',
        question: 'Which date format should the export use?',
        options: null,
        isOther: false,
        isSecret: false,
      },
    ],
    createdAt: AT,
    completedAt: AT,
  });
  return {
    id: value.id,
    turnId: value.turnId,
    type: value.type,
    placement: 'narrative',
    status: value.status,
    createdAt: value.createdAt,
    completedAt: value.completedAt,
    actor: null,
    detail: { kind: 'complete', value },
    steer: null,
  };
}

function decisionRow() {
  return ListHumanAttentionResponseSchema.parse({
    items: [
      {
        id: 'question:q-open',
        kind: 'question',
        workspaceId: WS,
        threadId: THREAD,
        turnId: TURN,
        itemId: QUESTION_ITEM,
        title: 'Which date format should the export use?',
        summary: 'Answer the question on its pending request.',
        severity: 'needs_input',
        createdAt: AT,
        ageSeconds: 30,
        blocking: true,
        questionSummary: null,
        origin: {
          startedBy: { kind: 'user', id: USER },
          startedAt: AT,
          viewerStartedRun: true,
          viewerCausedHandoff: false,
        },
        source: {
          type: 'protocol_item',
          itemType: 'user-input-request',
          workspaceId: WS,
          threadId: THREAD,
          turnId: TURN,
          itemId: QUESTION_ITEM,
        },
        actions: [],
      },
    ],
  }).items[0]!;
}

function shortcutPage() {
  const first = run([note('Earlier note', EARLY, EARLIER_TURN)], EARLIER_TURN, 1);
  const latest = run([note('Latest answer', RECENT, TURN), question()], TURN, 2);
  const value = page([first, latest]);
  value.anchor = { turnId: TURN, itemId: RECENT };
  value.catchUpAnchor = { turnId: EARLIER_TURN, itemId: EARLY };
  return value;
}

function api() {
  const timeline = shortcutPage();
  return client({
    'thread.timeline': async () => timeline,
    'attention.list': async () => ({ items: [decisionRow()] }),
  });
}

function renderTimeline(includeComposer = false) {
  return render(
    <Frame api={api()} cache={cache()}>
      <ThreadStream workspaceId={WS} threadId={THREAD} mode="task" anchor={{ kind: 'catch-up' }} />
      {includeComposer ? (
        <div data-composer-dock="true">
          <Composer />
        </div>
      ) : null}
    </Frame>
  );
}

async function chord(user: ReturnType<typeof userEvent.setup>, digit: string) {
  await user.keyboard(`{Control>}{Shift>}${digit}{/Shift}{/Control}`);
}

async function settle() {
  await screen.findByText('Latest answer');
  await waitFor(() =>
    expect(document.getElementById(`timeline-item-${QUESTION_ITEM}`)).not.toBeNull()
  );
}

describe('timeline keyboard shortcuts', () => {
  beforeEach(() => {
    scrolled = [];
    localStorage.clear();
    vi.stubGlobal('IntersectionObserver', StubObserver);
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
    await settle();
    await chord(user, '1');
    const target = document.getElementById(`timeline-item-${QUESTION_ITEM}`);
    await waitFor(() => expect(document.activeElement).toBe(target));
    expect(target).not.toBeNull();
    expect(scrolled).toContain(target);
  });

  it('moves focus and scrolls to the latest entry', async () => {
    const user = userEvent.setup();
    renderTimeline();
    await settle();
    const entries = document.querySelectorAll('[data-timeline-entry]');
    const target = entries.item(entries.length - 1);
    await chord(user, '2');
    await waitFor(() => expect(document.activeElement).toBe(target));
    expect(scrolled).toContain(target);
  });

  it('moves focus and scrolls to the new-entries divider', async () => {
    const user = userEvent.setup();
    renderTimeline();
    await settle();
    const target = document.querySelector('[data-catch-up-divider]');
    expect(target).not.toBeNull();
    await user.click(document.body);
    await chord(user, '3');
    await waitFor(() => expect(document.activeElement).toBe(target));
    expect(scrolled).toContain(target);
  });

  it('toggles the lens and focuses the selected visible control', async () => {
    const user = userEvent.setup();
    renderTimeline();
    await settle();
    expect(document.querySelector('[data-timeline-lens="work"]')).not.toBeNull();
    await chord(user, '4');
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
    await settle();
    scrolled = [];
    const composer = screen.getByRole('textbox', { name: 'Message' });
    composer.focus();
    for (const digit of ['1', '2', '3', '4', '5']) await chord(user, digit);
    expect(document.activeElement).toBe(composer);
    expect(screen.queryByRole('dialog', { name: 'Timeline shortcuts' })).toBeNull();
    expect(document.querySelector('[data-timeline-lens="work"]')).not.toBeNull();
    expect(scrolled).toEqual([]);
  });

  it('opens and closes the help sheet by keyboard and restores focus', async () => {
    const user = userEvent.setup();
    renderTimeline();
    await settle();
    const start = screen.getByRole('button', { name: timelineCopy.lensWorkName });
    start.focus();
    await chord(user, '5');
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
    await settle();
    await chord(user, '3');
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
    await settle();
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
    await settle();
    await user.click(screen.getByRole('button', { name: 'Timeline shortcuts' }));
    expect(await screen.findByRole('dialog', { name: 'Timeline shortcuts' })).toBeVisible();
  });
});
