import { fireEvent, screen, waitFor } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { page, renderStream, run, segment, step, transport } from './__fixtures__/interval';

function members(stepId: string) {
  const segment = document.querySelector<HTMLElement>(`[data-plan-segment="${stepId}"]`);
  if (!segment) throw new Error(`Missing interval ${stepId}`);
  return [...segment.querySelectorAll<HTMLElement>('[data-plan-member]')];
}

/** One virtual click on the live button. React Aria treats detail 0 as a single press. */
function activate(name: string): void {
  fireEvent.click(screen.getByRole('button', { name }), { detail: 0, button: 0 });
}

describe('finished plan intervals use firstPublicationSequence', () => {
  it('shows the admitted steps inside the interval and leaves an outside step out', async () => {
    const first = step(2, 'First call', 3);
    const preview = step(3, 'Previewed step', 5, true);
    const outside = step(4, 'Outside call', 12);
    const fixture = transport({
      runs: page([run([segment('collect', 'Collect quotes', 2, 7, 2)], 'complete')]),
      currentItems: page([], [first, preview, outside], 'items'),
    });
    renderStream(fixture.client);
    await screen.findByText('Current admitted request');
    await screen.findByRole('button', { name: 'Collect quotes · 2 steps' });
    activate('Collect quotes · 2 steps');
    await waitFor(() => expect(members('collect')).toHaveLength(2));
    expect(members('collect').map((node) => node.textContent)).toEqual([
      expect.stringContaining('First call'),
      expect.stringContaining('Previewed step'),
    ]);
    expect(screen.queryByText('Outside call')).not.toBeInTheDocument();
    expect(document.querySelector(`[data-plan-member="${outside.id}"]`)).toBeNull();
    expect(screen.queryByText('Interval members are unavailable.')).not.toBeInTheDocument();
    expect(screen.queryByText('These counts are incomplete.')).not.toBeInTheDocument();
  });

  it('keeps a revised item at its first position', async () => {
    const revised = step(2, 'Revised formatter', 4);
    const shipped = step(3, 'Ship the note', 9);
    const fixture = transport({
      runs: page([
        run(
          [
            segment('format', 'Format notes', 2, 7, 1),
            segment('publish', 'Publish notes', 7, 12, 1),
          ],
          'complete'
        ),
      ]),
      currentItems: page([], [revised, shipped], 'items'),
    });
    renderStream(fixture.client);
    await screen.findByText('Current admitted request');
    await screen.findByRole('button', { name: 'Format notes · 1 steps' });
    activate('Format notes · 1 steps');
    await waitFor(() => expect(members('format')).toHaveLength(1));
    await screen.findByRole('button', { name: 'Publish notes · 1 steps' });
    activate('Publish notes · 1 steps');
    await waitFor(() => expect(members('publish')).toHaveLength(1));
    expect(members('format')[0]).toHaveTextContent('Revised formatter');
    expect(members('publish')[0]).toHaveTextContent('Ship the note');
    expect(members('publish')[0]).not.toHaveTextContent('Revised formatter');
    expect(members('format')[0]).not.toHaveTextContent('Ship the note');
    expect(screen.queryByText('These counts are incomplete.')).not.toBeInTheDocument();
    expect(screen.queryByText('Interval members are unavailable.')).not.toBeInTheDocument();
  });

  it('excludes a null position and keeps the server count with the partial note', async () => {
    const placed = step(2, 'Placed call', 4);
    const unplaced = step(3, 'Unplaced call', null);
    const fixture = transport({
      runs: page([run([segment('place', 'Place calls', 2, 7, 2)], 'complete')]),
      currentItems: page([], [placed, unplaced], 'items'),
    });
    renderStream(fixture.client);
    await screen.findByText('Current admitted request');
    await screen.findByRole('button', { name: 'Place calls · 2 steps' });
    activate('Place calls · 2 steps');
    await waitFor(() => expect(members('place')).toHaveLength(1));
    expect(members('place')[0]).toHaveTextContent('Placed call');
    expect(screen.queryByText('Unplaced call')).not.toBeInTheDocument();
    expect(document.querySelector(`[data-plan-member="${unplaced.id}"]`)).toBeNull();
    expect(screen.getByRole('button', { name: 'Place calls · 2 steps' })).toBeVisible();
    expect(screen.getByText('These counts are incomplete.')).toBeVisible();
    expect(screen.queryByText('Interval members are unavailable.')).not.toBeInTheDocument();
  });

  it('says membership is partial when the interval crosses the loaded step page', async () => {
    const visible = step(2, 'Visible step', 5);
    const runs = page([run([segment('walk', 'Walk the log', 2, 20, 1)], 'complete')]);
    const steps = page([], [visible], 'items', { after: 'later-steps' });
    const later = page([], [visible], 'items');
    const fixture = transport({ runs, currentItems: steps, pages: { 'later-steps': later } });
    renderStream(fixture.client);
    await screen.findByText('Current admitted request');
    await screen.findByRole('button', { name: 'Walk the log · 1 steps' });
    activate('Walk the log · 1 steps');
    await waitFor(() => expect(members('walk')).toHaveLength(1));
    expect(members('walk')[0]).toHaveTextContent('Visible step');
    expect(screen.getByText('These counts are incomplete.')).toBeVisible();
    expect(screen.queryByText('Hidden step')).not.toBeInTheDocument();
    const before = fixture.reads.length;
    activate('Load later');
    await waitFor(() => expect(fixture.reads.length).toBeGreaterThan(before));
    const read = fixture.reads.at(-1);
    expect(read?.cursor).toBe('later-steps');
    expect(read?.view).toBeUndefined();
    expect(screen.queryByText('Hidden step')).not.toBeInTheDocument();
    expect(members('walk')).toHaveLength(1);
  });
});
