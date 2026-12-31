import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TimelineScroll } from './TimelineScroll';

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
