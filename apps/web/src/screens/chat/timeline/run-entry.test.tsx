import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';
import '../../../styles/timeline.css';
import { longRunFixture } from './fixture';
import { RunEntry } from './RunEntry';
import { projectTimeline } from './source';
import type { NarrativePreview } from './window';

function renderFixture(
  extras?: {
    steps?: ReactNode;
    previews?: readonly NarrativePreview[];
    onShowFullText?: (preview: NarrativePreview) => void;
  },
  fixture = longRunFixture()
) {
  const timeline = projectTimeline({
    items: fixture.items,
    turns: [fixture.turn],
    latestTurnId: fixture.turn.id,
  });
  const entry = timeline.entries[0]!;
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter>
        <div className="ok-timeline">
          <RunEntry
            entry={entry}
            items={fixture.items}
            turn={fixture.turn}
            expanded={false}
            durationMs={3 * 60 * 60 * 1000}
            hiddenIds={new Set()}
            renderItem={(item) => {
              if (item.type === 'assistant-message') return <p className="ok-prose">{item.text}</p>;
              if (item.type === 'user-message')
                return <p className="ok-prose">Check the export dates</p>;
              if (item.type === 'approval-request') return <p>{item.title}</p>;
              return null;
            }}
            steps={extras?.steps}
            inspected={false}
            onInspect={() => {}}
            previews={extras?.previews}
            onShowFullText={extras?.onShowFullText}
          />
        </div>
      </MemoryRouter>
    </QueryClientProvider>
  );
}

describe('run entry presentation', () => {
  it('keeps the request before the work and the progress before the decision, with the steps closed or open', async () => {
    const user = userEvent.setup();
    renderFixture({ steps: <p>The list of steps</p> });
    const request = screen.getByText('Check the export dates');
    const steps = screen.getByRole('button', { name: 'Worked for 3 h · 105 steps · 6 failed' });
    const note = screen.getByText('Fifth note');
    const decision = screen.getByText('Approve the export');
    const expectBefore = (a: HTMLElement, b: HTMLElement) => {
      expect(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    };
    expectBefore(request, steps);
    expectBefore(steps, note);
    expectBefore(note, decision);
    expect(screen.queryByText('The list of steps')).not.toBeInTheDocument();
    steps.focus();
    await user.keyboard('{Enter}');
    const list = screen.getByText('The list of steps');
    expectBefore(steps, list);
    expectBefore(list, note);
    expectBefore(note, decision);
    expect(steps).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(screen.queryByText('The list of steps')).not.toBeInTheDocument();
    expect(decision).toBeVisible();
  });

  it('keeps a preview beside the item it follows', async () => {
    const user = userEvent.setup();
    const fixture = longRunFixture();
    const decision = fixture.items.find((item) => item.type === 'approval-request');
    if (!decision) throw new Error('The fixture is missing a decision.');
    const onShowFullText = vi.fn();
    renderFixture(
      {
        onShowFullText,
        previews: [
          {
            id: 'it-cut',
            type: 'assistant-message',
            field: 'text',
            afterItemId: decision.id,
            text: 'cut head',
            truncated: true,
            placement: 'narrative',
          },
        ],
      },
      fixture
    );
    const decisionText = screen.getByText('Approve the export');
    const preview = screen.getByText('cut head');
    expect(decisionText.compareDocumentPosition(preview) & Node.DOCUMENT_POSITION_FOLLOWING).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING
    );
    await user.click(screen.getByRole('button', { name: 'Show the full text' }));
    expect(onShowFullText).toHaveBeenCalledOnce();
    expect(onShowFullText.mock.calls[0]?.[0].id).toBe('it-cut');
  });

  it('withholds an over-1 MB narrative preview inline', () => {
    const large = 'x'.repeat(1_000_001);
    const fixture = longRunFixture();
    const decision = fixture.items.find((item) => item.type === 'approval-request');
    if (!decision) throw new Error('The fixture is missing a decision.');
    renderFixture(
      {
        previews: [
          {
            id: 'large-preview',
            type: 'assistant-message',
            field: 'text',
            afterItemId: decision.id,
            text: large,
            truncated: false,
            placement: 'narrative',
          },
        ],
      },
      fixture
    );
    expect(screen.getByText('This output is over 1 MB.')).toBeInTheDocument();
    expect(screen.queryByText(large)).not.toBeInTheDocument();
  });

  it('uses the prose measure on notes', () => {
    document.documentElement.style.setProperty('--ok-measure-prose', '72ch');
    renderFixture();
    const note = screen.getByText('Fifth note');
    const probe = document.createElement('div');
    probe.style.maxWidth = '72ch';
    document.body.append(probe);
    const style = getComputedStyle(note);
    expect(style.fontSize).toBe('16px');
    expect(style.lineHeight).toBe('24px');
    expect(style.maxWidth).toBe(getComputedStyle(probe).maxWidth);
    probe.remove();
  });
});
