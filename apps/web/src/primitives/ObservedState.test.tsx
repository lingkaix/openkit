import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { ObservedState } from './ObservedState';

describe('ObservedState', () => {
  it('marks a recent observation fresh with its exact instant', () => {
    const observedAt = new Date(Date.now() - 10_000).toISOString();
    render(<ObservedState observedAt={observedAt} staleAfterMs={60_000} />);
    expect(screen.getByText('Fresh')).toBeInTheDocument();
    expect(document.querySelector(`time[datetime="${observedAt}"]`)).toBeInTheDocument();
  });

  it('marks an observation stale after the surface threshold', () => {
    const observedAt = new Date(Date.now() - 61_000).toISOString();
    render(<ObservedState observedAt={observedAt} staleAfterMs={60_000} />);
    expect(screen.getByText('Stale')).toBeInTheDocument();
  });

  it('re-evaluates freshness immediately when a replacement observation arrives', () => {
    const old = new Date(Date.now() - 61_000).toISOString();
    const current = new Date(Date.now() - 1_000).toISOString();
    const { rerender } = render(<ObservedState observedAt={old} staleAfterMs={60_000} />);
    expect(screen.getByText('Stale')).toBeInTheDocument();
    rerender(<ObservedState observedAt={current} staleAfterMs={60_000} />);
    expect(screen.getByText('Fresh')).toBeInTheDocument();
    expect(screen.queryByText('Stale')).not.toBeInTheDocument();
  });

  it('marks a retained observation instead of presenting it as current', () => {
    const observedAt = new Date(Date.now() - 1_000).toISOString();
    render(<ObservedState observedAt={observedAt} staleAfterMs={60_000} retained />);
    expect(screen.getByText('Retained')).toBeInTheDocument();
    expect(screen.queryByText('Fresh')).not.toBeInTheDocument();
  });
});
