import { ListHumanAttentionResponseSchema, type TimelineItem } from '@openkit/app-api-schemas';
import { ItemSchema } from '@openkit/protocol';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Composer } from '../../../primitives';
import { ThreadStream } from '../ThreadStream';
import {
  AT,
  client,
  dashboard,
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

function deferred<T>() {
  let resolve: (value: T) => void = () => {};
  let reject: (reason?: unknown) => void = () => {};
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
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

describe('D650 review regressions', () => {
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

  it('leaves composer controls alone while they have keyboard focus', async () => {
    const user = userEvent.setup();
    renderTimeline(true);
    await settle();
    const composer = screen.getByRole('textbox', { name: 'Message' });
    await user.type(composer, 'Unsent draft');
    const discard = screen.getByRole('button', { name: 'Discard draft' });
    expect(discard).toBeEnabled();
    discard.focus();
    expect(discard).toHaveFocus();
    for (const digit of ['1', '2', '3', '4', '5']) await chord(user, digit);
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
          'attention.list': async () => ({ items: [decisionRow()] }),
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
    await settle();
    await chord(user, '2');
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
          'attention.list': async () => ({ items: [decisionRow()] }),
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
    await settle();
    const firstItem = document
      .querySelector('[data-timeline-entry]')
      ?.querySelector<HTMLElement>('[id^="timeline-item-"]');
    expect(firstItem).not.toBeNull();
    firstItem?.focus();
    expect(firstItem).toHaveFocus();
    await chord(user, '2');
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
      <Frame api={api()} cache={cache()}>
        <ThreadStream workspaceId={WS} threadId={THREAD} mode="task" anchor={{ kind: 'latest' }} />
      </Frame>
    );
    await settle();
    await chord(user, '2');
    const entries = document.querySelectorAll('[data-timeline-entry]');
    const target = entries.item(entries.length - 1);
    await waitFor(() => expect(document.activeElement).toBe(target));
    expect(screen.queryByRole('button', { name: timelineCopy.shortcutLatestEntry })).not.toBeNull();
  });

  it('does not advertise a divider jump in a fully read Assistant thread', async () => {
    const user = userEvent.setup();
    const onJumpToCatchUp = vi.fn();
    render(
      <Frame api={api()} cache={cache()}>
        <ThreadStream
          workspaceId={WS}
          threadId={THREAD}
          mode="chat"
          anchor={{ kind: 'catch-up' }}
          onJumpToCatchUp={onJumpToCatchUp}
        />
      </Frame>
    );
    await settle();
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
      await chord(user, '3');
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
      await chord(user, '3');
      expect(errors).toEqual([]);
      await act(async () => pending.resolve(empty));
      await screen.findByText(timelineCopy.emptyTaskTitle);
      await chord(user, '3');
      expect(errors).toEqual([]);
    } finally {
      window.removeEventListener('error', capture);
    }
  });

  it('does not open Timeline shortcuts from Shift+Slash outside the timeline', async () => {
    render(
      <Frame api={api()} cache={cache()}>
        <button type="button">Outside action</button>
        <ThreadStream
          workspaceId={WS}
          threadId={THREAD}
          mode="task"
          anchor={{ kind: 'catch-up' }}
        />
      </Frame>
    );
    await settle();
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
