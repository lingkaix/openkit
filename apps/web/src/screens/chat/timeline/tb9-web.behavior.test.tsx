import type { TimelineRunEntry } from '@openkit/app-api-schemas';
import { allocateEntityId } from '@openkit/protocol';
import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it } from 'vitest';
import { Inspector } from './Inspector';

type Usage = NonNullable<TimelineRunEntry['usage']>;
type Fallback = NonNullable<TimelineRunEntry['fallback']>;

const turnId = allocateEntityId('tu');

function renderRun(usage?: Usage | null, fallback?: Fallback | null) {
  render(
    <MemoryRouter>
      <Inspector turnId={turnId} items={[]} usage={usage} fallback={fallback} onClose={() => {}} />
    </MemoryRouter>
  );
}

afterEach(() => {
  cleanup();
});

describe('per-run environment line', () => {
  it('reads partial usage as a lower bound and keeps token metrics separate', () => {
    renderRun(
      {
        coverage: 'partial',
        measurements: [
          {
            category: 'llm',
            unit: 'tokens',
            source: 'llm-gateway-adapter-reported:input',
            quantity: 30,
          },
          {
            category: 'llm',
            unit: 'tokens',
            source: 'llm-gateway-adapter-reported:output',
            quantity: 10,
          },
          {
            category: 'llm',
            unit: 'tokens',
            source: 'llm-gateway-adapter-reported:total',
            quantity: 40,
          },
          {
            category: 'llm',
            unit: 'usd',
            source: 'llm-gateway-adapter-reported:cost_estimate',
            quantity: 0.1 + 0.2,
          },
        ],
      },
      null
    );
    expect(screen.getByText('at least 30 llm input tokens')).toBeInTheDocument();
    expect(screen.getByText('at least 10 llm output tokens')).toBeInTheDocument();
    expect(screen.getByText('at least 40 llm total tokens')).toBeInTheDocument();
    expect(screen.getByText('at least 0.3 llm estimated usd')).toBeInTheDocument();
    expect(screen.queryByText(/\b80\b/)).not.toBeInTheDocument();
    expect(screen.queryByText(/llm-gateway/)).not.toBeInTheDocument();
    expect(screen.queryByText(/provider|model|price/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/fallback/)).not.toBeInTheDocument();
  });

  it('shows complete quantities without a lower-bound prefix', () => {
    renderRun(
      {
        coverage: 'complete',
        measurements: [
          { category: 'llm', unit: 'tokens', source: null, quantity: 4 },
          { category: 'llm', unit: 'tokens', source: null, quantity: 6 },
        ],
      },
      null
    );
    expect(screen.getByText('4 llm tokens')).toBeInTheDocument();
    expect(screen.getByText('6 llm tokens')).toBeInTheDocument();
    expect(screen.queryByText('10 llm tokens')).not.toBeInTheDocument();
    expect(screen.queryByText(/at least/)).not.toBeInTheDocument();
  });

  it('shows a recorded zero and no number when usage is null or absent', () => {
    renderRun(
      {
        coverage: 'complete',
        measurements: [
          {
            category: 'llm',
            unit: 'tokens',
            source: 'llm-gateway-adapter-reported:cache_read',
            quantity: 0,
          },
        ],
      },
      null
    );
    expect(screen.getByText('0 llm cache read tokens')).toBeInTheDocument();
    cleanup();

    renderRun(null, null);
    expect(screen.queryByText(/tokens/)).not.toBeInTheDocument();
    expect(screen.queryByText(/^0 /)).not.toBeInTheDocument();
    cleanup();

    renderRun();
    expect(screen.queryByText(/tokens/)).not.toBeInTheDocument();
  });

  it('names a fallback only when calls used one', () => {
    renderRun(null, { callsWithFallback: 2, coverage: 'complete' });
    expect(screen.getByText('2 calls used a fallback route')).toBeInTheDocument();
    expect(screen.queryByText(/at least/)).not.toBeInTheDocument();
    expect(screen.queryByText(/provider|model/i)).not.toBeInTheDocument();
    cleanup();

    renderRun(null, { callsWithFallback: 2, coverage: 'partial' });
    expect(screen.getByText('at least 2 calls used a fallback route')).toBeInTheDocument();
    cleanup();

    renderRun(null, { callsWithFallback: 0, coverage: 'complete' });
    expect(screen.queryByText(/fallback/)).not.toBeInTheDocument();
    cleanup();

    renderRun(null, null);
    expect(screen.queryByText(/fallback/)).not.toBeInTheDocument();
  });
});
