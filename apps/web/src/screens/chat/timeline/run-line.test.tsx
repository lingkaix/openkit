import type { TimelineRunEntry } from '@openkit/app-api-schemas';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ThreadStream } from '../ThreadStream';
import {
  client,
  dashboard,
  EARLY,
  note,
  page,
  run,
  THREAD,
  TURN,
  USER,
  WS,
} from './__fixtures__/tw9verify';
import { Harness, queryOwner } from './__fixtures__/tw57fix';

const OTHER = 'usr_00000000-0000-7000-8000-000000000018';
const caches: ReturnType<typeof queryOwner>[] = [];

beforeEach(() => {
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  );
});

afterEach(() => {
  cleanup();
  for (const cache of caches.splice(0)) cache.clear();
  vi.unstubAllGlobals();
});

/** Shows one Thread that holds this run, and waits until its message is there. */
async function show(
  entry: TimelineRunEntry,
  options: {
    participants?: readonly unknown[];
    parentGoalName?: string;
    timeline?: (input: { cursor?: string }) => Promise<unknown>;
  } = {}
) {
  const cache = queryOwner();
  caches.push(cache);
  const api = client({
    'thread.timeline': options.timeline ?? (async () => page([entry])),
    'thread.dashboard': async () => ({
      ...dashboard(),
      participants: options.participants ?? [],
      turns: [],
    }),
  });
  render(
    <Harness api={api} cache={cache} entry={`/w/${WS}/t/${THREAD}`}>
      <ThreadStream
        workspaceId={WS}
        threadId={THREAD}
        mode="task"
        anchor={{ kind: 'latest' }}
        parentGoalName={options.parentGoalName}
      />
    </Harness>
  );
  await screen.findByText('The export is ready.');
  await waitFor(() => expect(cache.isFetching()).toBe(0));
  // The first complete read of the Thread can draw the run again.
  return () => {
    const row = screen
      .getByText('The export is ready.')
      .closest<HTMLElement>('[data-timeline-entry]');
    if (!row) throw new Error('The message is not in a run.');
    return row;
  };
}

const recorded = (changes: Partial<TimelineRunEntry> = {}) => ({
  ...run([note('The export is ready.')]),
  ...changes,
});

it.each<{
  who: string;
  says: string;
  run: Partial<TimelineRunEntry>;
  participants?: readonly unknown[];
  parentGoalName?: string;
}>([
  {
    who: 'the reader',
    says: 'Started by You',
    run: { triggerActor: { kind: 'user', id: USER } },
  },
  {
    who: 'another person',
    says: 'Started by Robin',
    run: { triggerActor: { kind: 'user', id: OTHER } },
    participants: [{ kind: 'user', id: OTHER, displayName: 'Robin' }],
  },
  {
    who: 'a named automation',
    says: 'Started by the automation Nightly export',
    run: {
      triggerActor: {
        kind: 'automation',
        id: 'auto_00000000-0000-7000-8000-000000000019',
        responsibleUserId: null,
      },
      triggerSource: { kind: 'automation', summary: null },
    },
    participants: [
      {
        kind: 'automation',
        id: 'auto_00000000-0000-7000-8000-000000000019',
        displayName: 'Nightly export',
      },
    ],
  },
  {
    who: 'an automation without a name',
    says: 'Started by an automation',
    run: {
      triggerActor: {
        kind: 'automation',
        id: 'auto_00000000-0000-7000-8000-000000000019',
        responsibleUserId: null,
      },
      triggerSource: { kind: 'automation', summary: null },
    },
  },
  {
    who: 'a Goal',
    says: 'Started from the Goal Ship the export',
    run: { triggerSource: { kind: 'handoff', summary: null } },
    parentGoalName: 'Ship the export',
  },
  {
    who: 'a Goal without a name',
    says: 'Started from a Goal',
    run: { triggerSource: { kind: 'handoff', summary: null } },
    parentGoalName: '',
  },
])('says that $who started a run that has no message from a person', async (row) => {
  const entry = await show(recorded(row.run), row);
  await waitFor(() => expect(within(entry()).getByText(row.says)).toBeVisible());
  expect(within(entry()).getAllByText(/^Started/)).toHaveLength(1);
});

it('gives no number of steps or time when the record of a run is incomplete', async () => {
  const entry = await show(
    recorded({
      statistics: { ...run([note('')]).statistics, steps: 4, coverage: 'partial' },
    })
  );
  expect(within(entry()).getByRole('button', { name: 'Work' })).toBeVisible();
  expect(entry()).not.toHaveTextContent(/step|Worked for/);
});

it('loads the earlier messages of a run that has no steps, above its later messages', async () => {
  const user = userEvent.setup();
  const reads: Array<{ cursor?: string }> = [];
  const latest = recorded({ narrativeCursor: 'before-this-message' });
  const entry = await show(latest, {
    timeline: async (input) => {
      reads.push(input);
      if (input.cursor !== 'before-this-message') return page([latest]);
      return {
        ...page([latest]),
        view: 'items',
        runs: [],
        items: [note('I start with the dates.', EARLY, TURN)],
      };
    },
  });
  expect(screen.queryByText('I start with the dates.')).not.toBeInTheDocument();
  expect(reads.filter((read) => read.cursor)).toEqual([]);

  await user.click(within(entry()).getByRole('button', { name: 'Load earlier messages' }));
  const earlier = await screen.findByText('I start with the dates.');
  expect(entry()).toContainElement(earlier);
  expect(
    earlier.compareDocumentPosition(screen.getByText('The export is ready.')) &
      Node.DOCUMENT_POSITION_FOLLOWING
  ).toBeTruthy();
  await waitFor(() =>
    expect(screen.queryByRole('button', { name: 'Load earlier messages' })).not.toBeInTheDocument()
  );
  expect(entry()).not.toHaveTextContent(/step/);
});
