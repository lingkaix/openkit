import { fireEvent, render } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { readTimelineHistory } from './navigation-state';
import { TimelineScroll } from './TimelineScroll';

class StubObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
  takeRecords() {
    return [];
  }
}

function restoredScroll() {
  return (
    <div data-timeline-scroll>
      <TimelineScroll
        topEntryId={null}
        initiallyFollowing={false}
        restoreTop={readTimelineHistory(window.history.state)?.scrollTop ?? null}
        canEarlier={false}
        canLater={false}
        paging={false}
        onEarlier={() => {}}
        onLater={() => {}}
        showJump={false}
        onJump={() => {}}
        newCount={0}
        decisionNew={false}
        updatesHost={null}
        onFollowChange={() => {}}
        onCatchUp={() => {}}
      >
        <article data-timeline-entry="run-1">Restored entry</article>
      </TimelineScroll>
    </div>
  );
}

function visit() {
  const view = render(restoredScroll());
  const scroller = view.container.querySelector<HTMLElement>('[data-timeline-scroll]');
  if (!scroller) throw new Error('Missing timeline scroller.');
  return { scroller, unmount: view.unmount };
}

describe('restored scroll history', () => {
  it('returns to the saved position after an intervening visit with too little history', () => {
    const previous = window.history.state;
    vi.stubGlobal('IntersectionObserver', StubObserver);
    vi.stubGlobal('ResizeObserver', StubObserver);
    const scrollHeight = vi
      .spyOn(HTMLElement.prototype, 'scrollHeight', 'get')
      .mockReturnValue(1200);
    const clientHeight = vi
      .spyOn(HTMLElement.prototype, 'clientHeight', 'get')
      .mockReturnValue(400);
    try {
      window.history.replaceState({}, '');
      const original = visit();
      original.scroller.scrollTop = 500;
      fireEvent.scroll(original.scroller);
      original.unmount();

      scrollHeight.mockReturnValue(598);
      const short = visit();
      expect(short.scroller.scrollTop).toBe(198);
      fireEvent.scroll(short.scroller);
      short.unmount();

      scrollHeight.mockReturnValue(1200);
      const returned = visit();
      expect(returned.scroller.scrollTop).toBe(500);
      returned.unmount();
    } finally {
      window.history.replaceState(previous, '');
      vi.unstubAllGlobals();
      scrollHeight.mockRestore();
      clientHeight.mockRestore();
    }
  });
});
