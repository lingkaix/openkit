import { fireEvent, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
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

const LATER = id('tu', 2);
const laterAnswer = record(4, {
  type: 'assistant-message',
  turnId: LATER,
  text: 'Later completed answer',
});

describe('TWPAB current-source regression oracles', () => {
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
    const member = await within(planList()).findByText('Used a tool');
    expect(member.closest('[data-plan-member]')).toHaveAttribute('data-plan-member', reviewed.id);
    expect(planList().querySelectorAll('[data-plan-member]')).toHaveLength(1);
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
    expect(within(entry).getByRole('button', { name: 'See details' })).toBeVisible();
    expect(
      within(entry).queryByText('Retained technical error, not owner copy.')
    ).not.toBeInTheDocument();
    const latest = document.querySelector<HTMLElement>(`[data-timeline-entry="${LATER}"]`)!;
    expect(within(latest).queryByText(summary)).not.toBeInTheDocument();
  });
});
