import { ApiCallError } from '@openkit/core-client';
import { QueryClient, QueryClientProvider, type QueryKey } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { ObservedState } from './ObservedState';
import { useObservedQuery } from './useObservedQuery';

const KEY = ['observed-owner-test'] as const;

function Probe({
  client,
  queryKey = KEY,
  queryFn,
}: {
  client: QueryClient;
  queryKey?: QueryKey;
  queryFn: () => Promise<unknown>;
}) {
  const [externalError, setExternalError] = useState<Error | null>(null);
  const observed = useObservedQuery(
    { queryKey, queryFn, retry: false },
    { scope: { kind: 'server' }, staleAfterMs: 60_000, externalError }
  );
  return (
    <div>
      <p data-testid="kind">{observed.kind}</p>
      {observed.kind === 'observed' ? (
        <>
          <p data-testid="value">{JSON.stringify(observed.data)}</p>
          <ObservedState
            observedAt={observed.observedAt}
            retained={observed.retained}
            staleAfterMs={60_000}
          />
        </>
      ) : null}
      <button
        type="button"
        onClick={() => {
          void observed.refetch();
        }}
      >
        Refresh
      </button>
      <button type="button" onClick={() => setExternalError(new ApiCallError(403, 'denied'))}>
        Deny externally
      </button>
      <button type="button" onClick={() => setExternalError(null)}>
        Clear external denial
      </button>
      <span data-testid="cache">{JSON.stringify(client.getQueryData(queryKey) ?? null)}</span>
    </div>
  );
}

function renderProbe(queryFn: () => Promise<unknown>, queryClient = new QueryClient()) {
  render(
    <QueryClientProvider client={queryClient}>
      <Probe client={queryClient} queryFn={queryFn} />
    </QueryClientProvider>
  );
  return queryClient;
}

describe('useObservedQuery', () => {
  it('first load stays loading without an observation', () => {
    renderProbe(() => new Promise(() => {}));
    expect(screen.getByTestId('kind')).toHaveTextContent('loading');
    expect(screen.queryByText(/Observed at/)).not.toBeInTheDocument();
  });

  it('success is observed fresh with the exact fetch instant', async () => {
    renderProbe(() => Promise.resolve({ state: 'ready' }));
    expect(await screen.findByTestId('value')).toHaveTextContent('ready');
    expect(screen.getByTestId('kind')).toHaveTextContent('observed');
    expect(screen.getByText('Fresh')).toBeInTheDocument();
    const observedAt = document.querySelector('time')?.getAttribute('dateTime');
    expect(observedAt).toBeTruthy();
  });

  it('success older than the surface threshold renders stale', async () => {
    const client = new QueryClient();
    const observedAt = new Date(Date.now() - 61_000);
    client.setQueryData(KEY, { state: 'ready' }, { updatedAt: observedAt.getTime() });
    render(
      <QueryClientProvider client={client}>
        <Probe client={client} queryFn={() => new Promise(() => {})} />
      </QueryClientProvider>
    );
    expect(await screen.findByText('Stale')).toBeInTheDocument();
    expect(document.querySelector('time')?.getAttribute('dateTime')).toBe(observedAt.toISOString());
  });

  it('refresh 500 with prior data is retained with the original fetch time', async () => {
    const user = userEvent.setup();
    const queryFn = vi.fn().mockResolvedValueOnce({ state: 'ready' });
    renderProbe(queryFn);
    expect(await screen.findByTestId('value')).toHaveTextContent('ready');
    const first = document.querySelector('time')?.getAttribute('dateTime');
    queryFn.mockRejectedValueOnce(new ApiCallError(500, 'failed'));
    await user.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(await screen.findByText('Retained')).toBeInTheDocument();
    expect(screen.getByTestId('value')).toHaveTextContent('ready');
    expect(screen.queryByText('Fresh')).not.toBeInTheDocument();
    expect(document.querySelector('time')?.getAttribute('dateTime')).toBe(first);
  });

  it.each([401, 403])('%i denies and clears cached data', async (status) => {
    const user = userEvent.setup();
    const client = new QueryClient();
    client.setQueryData(KEY, { state: 'secret' });
    const queryFn = vi.fn().mockImplementation(() => new Promise(() => {}));
    render(
      <QueryClientProvider client={client}>
        <Probe client={client} queryFn={queryFn} />
      </QueryClientProvider>
    );
    expect(await screen.findByTestId('value')).toHaveTextContent('secret');
    queryFn.mockRejectedValueOnce(new ApiCallError(status, 'denied'));
    await user.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(screen.getByTestId('kind')).toHaveTextContent('denied'));
    expect(screen.queryByTestId('value')).not.toBeInTheDocument();
    expect(screen.queryByText(/Observed at/)).not.toBeInTheDocument();
    await waitFor(() => expect(client.getQueryData(KEY)).toBeUndefined());
  });

  it('200 then 403 then 500 is failed, never retained', async () => {
    const user = userEvent.setup();
    const queryFn = vi.fn().mockResolvedValueOnce({ state: 'ready' });
    const client = renderProbe(queryFn);
    expect(await screen.findByTestId('value')).toHaveTextContent('ready');
    queryFn.mockRejectedValueOnce(new ApiCallError(403, 'denied'));
    await user.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(screen.getByTestId('kind')).toHaveTextContent('denied'));
    await waitFor(() => expect(client.getQueryData(KEY)).toBeUndefined());
    queryFn.mockRejectedValueOnce(new ApiCallError(500, 'failed'));
    await user.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(screen.getByTestId('kind')).toHaveTextContent('failed'));
    expect(screen.queryByTestId('value')).not.toBeInTheDocument();
    expect(screen.queryByText('Retained')).not.toBeInTheDocument();
  });

  it('200 with an empty list then 500 retains the empty list', async () => {
    const user = userEvent.setup();
    const queryFn = vi.fn().mockResolvedValueOnce([]);
    renderProbe(queryFn);
    expect(await screen.findByTestId('value')).toHaveTextContent('[]');
    queryFn.mockRejectedValueOnce(new ApiCallError(500, 'failed'));
    await user.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(await screen.findByText('Retained')).toBeInTheDocument();
    expect(screen.getByTestId('value')).toHaveTextContent('[]');
  });

  it('external 403 clears cache, so a later 500 is failed rather than retained', async () => {
    const user = userEvent.setup();
    const queryFn = vi.fn().mockResolvedValueOnce({ state: 'ready' });
    const client = renderProbe(queryFn);
    expect(await screen.findByTestId('value')).toHaveTextContent('ready');
    await user.click(screen.getByRole('button', { name: 'Deny externally' }));
    await waitFor(() => expect(screen.getByTestId('kind')).toHaveTextContent('denied'));
    await waitFor(() => expect(client.getQueryData(KEY)).toBeUndefined());
    expect(screen.queryByText('Retained')).not.toBeInTheDocument();
    queryFn.mockRejectedValueOnce(new ApiCallError(500, 'ordinary failure'));
    await user.click(screen.getByRole('button', { name: 'Clear external denial' }));
    await user.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(await screen.findByTestId('kind')).toHaveTextContent('failed');
    expect(screen.queryByText('Retained')).not.toBeInTheDocument();
  });
});
