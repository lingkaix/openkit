import { expect, it } from 'vitest';
import { page, THREAD, WS } from './__fixtures__/tw57fix';
import {
  clearDisplayedTimeline,
  getDisplayedTimeline,
  publishDisplayedTimeline,
  subscribeDisplayedTimeline,
} from './displayed-timeline';
import { holdFromResponse } from './window';

// DESIGN.md §§3.3, 9.12, 10. Receipts follow the window currently on display.
const windows = [
  { phase: 'loading', data: null },
  { phase: 'loaded', data: holdFromResponse(page('Current progress')) },
];

it.each(windows)('preserves the current $phase window through stale cleanup', ({ data }) => {
  const payload = { workspaceId: WS, threadId: THREAD, data };
  let notifications = 0;
  const unsubscribe = subscribeDisplayedTimeline(() => {
    notifications += 1;
  });
  const tickets: ReturnType<typeof publishDisplayedTimeline>[] = [];
  try {
    const previous = publishDisplayedTimeline({
      ...payload,
      data: holdFromResponse(page('Earlier progress')),
    });
    tickets.push(previous);
    const first = publishDisplayedTimeline(payload);
    tickets.push(first);
    const before = getDisplayedTimeline();
    expect(before).toMatchObject(payload);
    const notificationsBefore = notifications;

    // A fresh input object carries exactly the same Workspace, Thread and data reference.
    const second = publishDisplayedTimeline({ ...payload });
    tickets.push(second);
    const after = getDisplayedTimeline();
    const notificationsAfter = notifications;
    expect(after).toMatchObject(payload);

    // These controls must not contribute notifications to the earlier replacement decision.
    clearDisplayedTimeline(previous);
    expect(getDisplayedTimeline()).toEqual(payload);
    clearDisplayedTimeline(first);
    expect(
      getDisplayedTimeline(),
      'An obsolete owner must not clear the newer claim'
    ).toMatchObject(payload);
    clearDisplayedTimeline(second);
    expect(getDisplayedTimeline()).toBeNull();

    expect(
      Object.is(before, after) || notificationsAfter > notificationsBefore,
      'An equivalent displayed payload must keep snapshot identity or notify its replacement'
    ).toBe(true);
  } finally {
    for (const ticket of tickets) clearDisplayedTimeline(ticket);
    unsubscribe();
  }
});
