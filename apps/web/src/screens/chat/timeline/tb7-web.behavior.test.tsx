import type { TimelineRunEntry } from '@openkit/app-api-schemas';
import { allocateEntityId, ItemSchema } from '@openkit/protocol';
import { cleanup, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it } from 'vitest';
import type { ThreadItem } from '../data';
import { Inspector } from './Inspector';
import { RunEntry } from './RunEntry';
import { projectTimeline, type TimelineTurn } from './source';

const owner = { kind: 'workspace' as const, workspaceId: allocateEntityId('ws') };
const threadId = allocateEntityId('th');
const turnId = allocateEntityId('tu');

function item(extra: Record<string, unknown>): ThreadItem {
  return ItemSchema.parse({
    id: allocateEntityId('it'),
    owner,
    threadId,
    turnId,
    status: 'completed',
    createdAt: '2026-11-08T02:00:00.000Z',
    completedAt: '2026-11-08T02:01:00.000Z',
    ...extra,
  }) as ThreadItem;
}

function renderRun(coverage: 'complete' | 'partial') {
  const plan = item({
    type: 'plan',
    title: 'Current plan',
    summary: 'In progress',
    steps: [{ id: 'fix', title: 'Fix formatter', status: 'completed' }],
  });
  const items = [plan];
  const turn: TimelineTurn = {
    id: turnId,
    status: 'completed',
    startedAt: '2026-11-08T02:00:00.000Z',
    completedAt: '2026-11-08T02:05:00.000Z',
  };
  const timeline = projectTimeline({ items, turns: [turn], latestTurnId: turn.id });
  const segments: TimelineRunEntry['planSegments'] = {
    coverage,
    segments: [
      {
        planItemId: plan.id,
        planRevision: 1,
        stepId: 'fix',
        title: 'Fix formatter',
        startSequence: 1,
        endSequence: null,
        steps: 18,
      },
      {
        planItemId: plan.id,
        planRevision: 1,
        stepId: 'notes',
        title: 'Write notes',
        startSequence: 19,
        endSequence: 22,
        steps: 4,
      },
    ],
  };
  render(
    <MemoryRouter>
      <RunEntry
        entry={{ ...timeline.entries[0]!, planSegments: segments }}
        items={items}
        turn={turn}
        expanded
        durationMs={null}
        hiddenIds={new Set()}
        renderItem={() => null}
        inspected={false}
        onInspect={() => {}}
      />
    </MemoryRouter>
  );
}

describe('timeline evidence and plan segments', () => {
  it('opens audit records for this run on the filtered usage page', () => {
    render(
      <MemoryRouter>
        <Inspector turnId={turnId} items={[]} onClose={() => {}} />
      </MemoryRouter>
    );
    expect(screen.getByRole('link', { name: 'Audit records for this run' })).toHaveAttribute(
      'href',
      `/workspace/usage?turnId=${turnId}`
    );
  });

  it('shows recorded segment counts and says when coverage is partial', () => {
    renderRun('partial');
    const list = screen.getByRole('list', { name: 'Plan progress' });
    expect(within(list).getByText('Fix formatter · 18 steps')).toBeInTheDocument();
    expect(within(list).getByText('Write notes · 4 steps')).toBeInTheDocument();
    expect(list.textContent).not.toMatch(/min/);
    expect(screen.getByText('These counts are incomplete.')).toBeInTheDocument();

    cleanup();
    renderRun('complete');
    expect(screen.getByRole('list', { name: 'Plan progress' })).toBeInTheDocument();
    expect(screen.queryByText('These counts are incomplete.')).not.toBeInTheDocument();
  });
});
