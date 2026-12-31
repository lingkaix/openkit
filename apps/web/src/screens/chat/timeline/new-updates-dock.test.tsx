import { act, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Route, Routes } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ThreadScreen } from '../ThreadScreen';
import {
  client,
  dashboard,
  note,
  page,
  RECENT,
  run,
  THREAD,
  USER,
  WS,
} from './__fixtures__/tw9verify';
import { Harness, queryOwner } from './__fixtures__/tw57fix';
import { TimelineScroll } from './TimelineScroll';
import { tw8Fixture } from './tw8-verify-fixture';
import { timelineKey } from './window';

class StubObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
  takeRecords() {
    return [];
  }
}

function scroll({
  host,
  count,
  showJump = false,
}: {
  host: HTMLElement | null;
  count: number;
  showJump?: boolean;
}) {
  return (
    <div data-timeline-scroll>
      <button type="button">Inspect</button>
      <TimelineScroll
        topEntryId={null}
        initiallyFollowing={false}
        canEarlier={false}
        canLater={false}
        paging={false}
        onEarlier={() => {}}
        onLater={() => {}}
        showJump={showJump}
        onJump={() => {}}
        newCount={count}
        decisionNew={false}
        updatesHost={host}
        onFollowChange={() => {}}
        onCatchUp={() => {}}
      >
        <p>A note from Ada</p>
      </TimelineScroll>
    </div>
  );
}

describe('new updates dock', () => {
  beforeEach(() => {
    vi.stubGlobal('IntersectionObserver', StubObserver);
  });

  it('keeps the jump and new messages reachable when read state fails', async () => {
    const user = userEvent.setup();
    const cache = queryOwner();
    const runs = [run([note('Earlier answer')])];
    const api = client({
      'caller.read': async () => ({ userId: USER }),
      'workspace.list': async () => tw8Fixture(WS, THREAD).workspaceList,
      'thread.read': async () => dashboard().thread,
      'thread.timeline': async () => page(runs),
      'thread.read-state': async () => {
        throw new Error('Read state unavailable');
      },
    });
    const view = render(
      <Harness api={api} cache={cache}>
        <Routes>
          <Route path="/w/:workspaceId/t/:threadId" element={<ThreadScreen mode="chat" />} />
        </Routes>
      </Harness>
    );
    const earlier = await screen.findByText('Earlier answer');
    const scroller = earlier.closest<HTMLElement>('[data-timeline-scroll]')!;
    Object.defineProperty(scroller, 'scrollHeight', { value: 1000 });
    fireEvent.scroll(scroller, { target: { scrollTop: 100 } });
    expect(await screen.findByText('Read state is unavailable.')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Jump to latest' })).toBeVisible();

    const next = 'tu_00000000-0000-7000-8000-000000000009';
    runs.push(run([note('Newest answer', RECENT, next)], next, 3));
    await act(async () => {
      await cache.refetchQueries({ queryKey: timelineKey(WS, THREAD) });
    });
    const button = await screen.findByRole('button', { name: '↓ 1 new' });
    expect(await screen.findByText('Read state is unavailable.')).toBeVisible();
    expect(
      screen.getByRole('button', { name: 'Try again', description: 'Read state is unavailable.' })
    ).toBeVisible();
    await user.click(button);
    expect(screen.getByText('Newest answer').closest('[data-timeline-entry]')).toHaveFocus();
    view.unmount();
    cache.clear();
  });

  it('shows one control outside the scrolling entries: new updates, else the way to the end', () => {
    const host = document.createElement('div');
    host.setAttribute('data-new-updates-dock', 'bar');
    document.body.appendChild(host);
    const view = render(scroll({ host, count: 3, showJump: true }));
    const pill = screen.getByRole('button', { name: '↓ 3 new' });
    expect(pill.closest('[data-new-updates-dock]')).toBe(host);
    expect(pill.closest('[data-timeline-scroll]')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Jump to latest' })).toBeNull();
    view.rerender(scroll({ host, count: 0, showJump: true }));
    expect(screen.queryByRole('button', { name: /new$/ })).toBeNull();
    const jump = screen.getByRole('button', { name: 'Jump to latest' });
    expect(jump.closest('[data-new-updates-dock]')).toBe(host);
    host.remove();
  });

  it('does not stick the new-updates control over entries when no dock is mounted', () => {
    render(scroll({ host: null, count: 2 }));
    const pill = screen.getByRole('button', { name: '↓ 2 new' });
    expect(pill.className).not.toContain('sticky');
  });
});
