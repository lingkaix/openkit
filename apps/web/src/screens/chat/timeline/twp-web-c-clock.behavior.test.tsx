import { ListHumanAttentionResponseSchema } from '@openkit/app-api-schemas';
import { screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ITEM, MINUTE, renderStream, SERVER, THREAD, TURN, WS } from './__fixtures__/clock';

function attention() {
  return ListHumanAttentionResponseSchema.parse({
    items: [
      {
        id: 'note-ready',
        kind: 'agent_readiness',
        workspaceId: WS,
        threadId: THREAD,
        title: 'Review the weekly notes',
        summary: 'The notes are ready to review',
        severity: 'info',
        createdAt: new Date(SERVER - 10 * MINUTE).toISOString(),
        source: {
          type: 'protocol_item',
          itemType: 'status',
          workspaceId: WS,
          threadId: THREAD,
          turnId: TURN,
          itemId: ITEM,
        },
        actions: [],
      },
    ],
  });
}

function renderWithAttention(samples: readonly (string | null)[]) {
  return renderStream(samples, undefined, attention);
}

describe('server clock correction', () => {
  it('keeps a 40-minute command and a 10-minute age when the client clock is ahead', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(SERVER + 5 * MINUTE);
    renderWithAttention([new Date(SERVER).toISOString()]);

    expect(await screen.findByText('Running a command · 40 min')).toBeInTheDocument();
    const age = screen.getByText('10 min ago');
    expect(age.closest('time')).toHaveAttribute(
      'datetime',
      new Date(SERVER - 10 * MINUTE).toISOString()
    );
    expect(screen.queryByText(/45 min/)).not.toBeInTheDocument();
    expect(screen.queryByText(/server clock|corrected|synchronized/i)).not.toBeInTheDocument();
  });

  it('keeps a 40-minute command and a 10-minute age when the client clock is behind', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(SERVER - 5 * MINUTE);
    renderWithAttention([new Date(SERVER).toISOString()]);

    expect(await screen.findByText('Running a command · 40 min')).toBeInTheDocument();
    expect(screen.getByText('10 min ago')).toBeInTheDocument();
    expect(screen.queryByText(/35 min/)).not.toBeInTheDocument();
    expect(screen.queryByText(/5 min ago/)).not.toBeInTheDocument();
  });

  it('keeps the client clock when the dashboard has no server time sample', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(SERVER + 5 * MINUTE);
    renderWithAttention([null]);

    expect(await screen.findByText('Running a command · 45 min')).toBeInTheDocument();
    expect(screen.getByText('15 min ago')).toBeInTheDocument();
    expect(screen.queryByText('Running a command · 40 min')).not.toBeInTheDocument();
    expect(screen.queryByText(/server clock|corrected|synchronized/i)).not.toBeInTheDocument();
  });

  it('follows the fresh sample when a later admitted read has a different server clock', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(SERVER + 5 * MINUTE);
    const view = renderWithAttention([
      new Date(SERVER).toISOString(),
      new Date(SERVER + 5 * MINUTE).toISOString(),
    ]);

    expect(await screen.findByText('Running a command · 40 min')).toBeInTheDocument();
    await view.queryClient.invalidateQueries({ queryKey: ['thread-dashboard', WS, THREAD] });
    expect(await screen.findByText('Running a command · 45 min')).toBeInTheDocument();
    expect(screen.queryByText('Running a command · 40 min')).not.toBeInTheDocument();
    expect(screen.getByText('15 min ago').closest('time')).toHaveAttribute(
      'datetime',
      new Date(SERVER - 10 * MINUTE).toISOString()
    );
  });
});
