import { describe, expect, it } from 'vitest';
import {
  contentAdmitted,
  historyModeForHref,
  readTimelineHistory,
  viewingThreadId,
  writeTimelineHistory,
} from './navigation-state';

describe('navigation restore rules', () => {
  it('admits content only after this mount finishes a successful read', () => {
    expect(
      contentAdmitted({ succeeded: true, fetching: false, updatedAt: 20, mountedAt: 10 })
    ).toBe(true);
    expect(contentAdmitted({ succeeded: true, fetching: true, updatedAt: 20, mountedAt: 10 })).toBe(
      false
    );
    expect(contentAdmitted({ succeeded: true, fetching: false, updatedAt: 5, mountedAt: 10 })).toBe(
      false
    );
    expect(
      contentAdmitted({ succeeded: false, fetching: false, updatedAt: 20, mountedAt: 10 })
    ).toBe(false);
  });

  it('reads the viewed thread under its artifact route and not another surface', () => {
    expect(viewingThreadId('/w/ws/t/th_1')).toBe('th_1');
    expect(viewingThreadId('/w/ws/t/th_1/artifacts/art_1')).toBe('th_1');
    expect(viewingThreadId('/needs-you')).toBeNull();
  });

  it('replaces jumps inside the thread and pushes another surface', () => {
    expect(historyModeForHref('/w/ws/t/th_1', '/w/ws/t/th_1?turn=tu_1')).toBe('replace');
    expect(historyModeForHref('/w/ws/t/th_1', '/workspace/usage')).toBe('push');
  });

  it('stores scroll and expanded runs on the history entry without a URL change', () => {
    const urls: unknown[] = [];
    const history: {
      state: { idx: number; usr: { okSheet: string } };
      replaceState: (state: unknown, title: string, url?: string | URL | null) => void;
    } = {
      state: { idx: 2, usr: { okSheet: 'decision' } },
      replaceState(state, _title, url) {
        this.state = state as typeof this.state;
        urls.push(url);
      },
    };
    writeTimelineHistory(history, { scrollTop: 40 });
    writeTimelineHistory(history, { expandedRunIds: ['tu_1'] });
    expect(readTimelineHistory(history.state)).toEqual({
      scrollTop: 40,
      expandedRunIds: ['tu_1'],
    });
    expect(history.state.usr.okSheet).toBe('decision');
    expect(history.state.idx).toBe(2);
    expect(urls).toEqual([undefined, undefined]);
  });
});
