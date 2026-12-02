import { render } from '@testing-library/react';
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

function restoredScroll() {
  return (
    <div data-timeline-scroll>
      <TimelineScroll
        topEntryId={null}
        initiallyFollowing={false}
        restoreTop={500}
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

describe('restored scroll history', () => {
  beforeEach(() => {
    vi.stubGlobal('IntersectionObserver', StubObserver);
    vi.stubGlobal('ResizeObserver', StubObserver);
    window.history.replaceState({ usr: { timeline: { scrollTop: 500, expandedRunIds: [] } } }, '');
  });

  it('does not replace the restoration target with a transient locked position', () => {
    const scrollHeight = vi
      .spyOn(HTMLElement.prototype, 'scrollHeight', 'get')
      .mockReturnValue(598);
    const clientHeight = vi
      .spyOn(HTMLElement.prototype, 'clientHeight', 'get')
      .mockReturnValue(400);
    try {
      render(restoredScroll());
      const scroller = document.querySelector<HTMLElement>('[data-timeline-scroll]');
      expect(scroller).not.toBeNull();
      scroller!.scrollTop = 198;
      scroller!.dispatchEvent(new Event('scroll'));
      expect(
        (window.history.state as { usr: { timeline: { scrollTop: number } } }).usr.timeline
          .scrollTop
      ).toBe(500);
    } finally {
      scrollHeight.mockRestore();
      clientHeight.mockRestore();
    }
  });
});
