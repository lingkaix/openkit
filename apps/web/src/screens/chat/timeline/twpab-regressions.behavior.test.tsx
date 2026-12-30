import { ItemSchema } from '@openkit/protocol';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { describe, expect, it } from 'vitest';
import { ThreadStream } from '../ThreadStream';
import {
  dashboard,
  dto,
  id,
  narrativeRun,
  page,
  record,
  renderStream,
  THREAD,
  TURN,
  transport,
  WS,
} from './__fixtures__/interval';
import { useRunItemWindow } from './use-timeline-window';

const LATER = id('tu', 2);
const SAME = `sha256:${'a'.repeat(64)}`;
const TOOL = 'Check publication';
const RETRY = 'Tried 2×, succeeded on the last';
const first = record(2, {
  type: 'tool-call',
  tool: TOOL,
  server: null,
  arguments: null,
  result: null,
  error: 'The first attempt failed.',
  durationMs: 1,
  status: 'failed',
});
const second = record(3, {
  type: 'tool-call',
  tool: TOOL,
  server: null,
  arguments: { publication: 'weekly' },
  result: 'ok',
  error: null,
  durationMs: 1,
});
const olderFirst = ItemSchema.parse({
  ...first,
  arguments: { publication: 'weekly' },
});
const laterAnswer = record(4, {
  type: 'assistant-message',
  turnId: LATER,
  text: 'Later completed answer',
});

/** Prime an earlier page only through the production step-read hook, then leave it behind. */
function EarlierThenCurrent() {
  const [current, setCurrent] = useState(false);
  const old = useRunItemWindow({
    workspaceId: WS,
    threadId: THREAD,
    turnId: TURN,
    placement: 'step',
    cursor: 'older-step-page',
    enabled: !current,
  });
  if (current) return <ThreadStream workspaceId={WS} threadId={THREAD} lens="full" />;
  return (
    <button type="button" disabled={!old.isSuccess} onClick={() => setCurrent(true)}>
      Open current admitted window
    </button>
  );
}

describe('TWPAB current-source regression oracles', () => {
  it('S1: current null digest from the real step read cannot inherit an older window retry', async () => {
    const user = userEvent.setup();
    const current = narrativeRun();
    current.statistics.steps = 2;
    current.statistics.failedStepCount = 1;
    const fixture = transport({
      runs: page([current]),
      pages: { 'older-step-page': page([], [dto(olderFirst, SAME)], 'items') },
      currentItems: page([], [dto(first, null), dto(second, SAME)], 'items'),
    });
    renderStream(fixture.client, <EarlierThenCurrent />);
    const open = screen.getByRole('button', { name: 'Open current admitted window' });
    await waitFor(() => expect(open).toBeEnabled());
    await user.click(open);
    await screen.findByText('Current admitted request');
    await waitFor(() =>
      expect(fixture.reads.some((read) => read.view === 'items' && read.cursor == null)).toBe(true)
    );
    const entry = document.querySelector<HTMLElement>(`[data-timeline-entry="${TURN}"]`)!;
    // Wait for either the real source rows or the erroneous collapsed retry; do not pass before the read paints.
    await waitFor(() =>
      expect(
        within(entry).queryAllByText(TOOL, { exact: true }).length === 2 ||
          within(entry).queryByRole('button', { name: RETRY }) != null
      ).toBe(true)
    );
    expect(within(entry).queryByRole('button', { name: RETRY })).not.toBeInTheDocument();
    expect(within(entry).getAllByText(TOOL, { exact: true })).toHaveLength(2);
  });

  it('S2a: a proved interval member is shown and an out-of-range item is not fabricated', async () => {
    const reviewed = record(5, {
      type: 'tool-call',
      tool: 'Reviewed entry',
      server: null,
      arguments: null,
      result: null,
      error: null,
      durationMs: 1,
    });
    const laterExport = record(6, {
      type: 'tool-call',
      tool: 'Later export',
      server: null,
      arguments: null,
      result: null,
      error: null,
      durationMs: 1,
    });
    const interval = {
      planItemId: id('it', 10),
      planRevision: 1,
      stepId: 'review',
      title: 'Review entries',
      startSequence: 1,
      endSequence: 4,
      steps: 2,
    };
    const fixture = transport({
      runs: page([
        { ...narrativeRun(), planSegments: { segments: [interval], coverage: 'partial' } },
      ]),
      currentItems: page([], [dto(reviewed, null, 2), dto(laterExport, null, 8)], 'items'),
    });
    renderStream(fixture.client);
    await screen.findByText('Current admitted request');
    const planList = () => screen.getByRole('list', { name: 'Plan progress' });
    await within(planList()).findByRole('button', { name: 'Review entries · 2 steps' });
    fireEvent.click(within(planList()).getByRole('button', { name: 'Review entries · 2 steps' }), {
      detail: 0,
      button: 0,
    });
    const member = await within(planList()).findByText('Reviewed entry');
    expect(member.closest('[data-plan-member]')).not.toBeNull();
    expect(planList().querySelectorAll('[data-plan-member]')).toHaveLength(1);
    expect(screen.queryByText('Later export')).not.toBeInTheDocument();
    expect(screen.queryByText('Interval members are unavailable.')).not.toBeInTheDocument();
    expect(within(planList()).getAllByText('Review entries · 2 steps')).toHaveLength(1);
    expect(screen.getByText('These counts are incomplete.')).toBeVisible();
  });

  it('S2b: a historical failed run uses its own owner presentation with a latest-only dashboard', async () => {
    const summary = 'The earlier run could not complete its system operation.';
    const earlier = {
      ...narrativeRun(),
      status: 'failed',
      error: {
        code: 'worker_governance_turn_failed',
        message: 'Retained technical error, not owner copy.',
        presentation: {
          class: 'system',
          summary,
          actions: [
            {
              kind: 'inspect',
              owner: 'turn',
              operation: 'turn.read',
              input: { workspaceId: WS, threadId: THREAD, turnId: TURN },
            },
          ],
        },
      },
    };
    const fixture = transport({
      runs: page([earlier, narrativeRun(LATER, [laterAnswer])]),
      dashboard: dashboard(LATER),
    });
    renderStream(fixture.client);
    await screen.findByText('Later completed answer');
    const text = await screen.findByText(summary);
    const entry = text.closest<HTMLElement>(`[data-timeline-entry="${TURN}"]`)!;
    expect(entry).not.toBeNull();
    const inspect = within(entry).getByRole('link', { name: 'Inspect this run' });
    expect(inspect).toHaveAttribute('href', expect.stringContaining(`turn=${TURN}`));
    expect(text.closest('[data-owner-error="system"]')).not.toBeNull();
    expect(
      within(entry).queryByText('Retained technical error, not owner copy.')
    ).not.toBeInTheDocument();
    const latest = document.querySelector<HTMLElement>(`[data-timeline-entry="${LATER}"]`)!;
    expect(within(latest).queryByText(summary)).not.toBeInTheDocument();
  });
});
